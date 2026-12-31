import { stopWorkerTarget } from './host-spawner'
import type { BoardSnapshot, TaskDetailResponse } from './mcp-client'
import { RestApiError, type SupersonicRestClient } from './rest-client'
import { classifyActiveSlotObservation } from './runner-exit'
import {
  createSlotSessionIdCapturer,
  isBoardUnavailableError,
  isTransientObservationError,
  sleepWithAbort,
  type SlotSessionIdCapturer,
  type SpawnedAgentExit,
  type SpawnedAgentHandle,
} from './runner-spawner'
import {
  DEFAULT_LEASE_EXPIRED_GRACE_MS,
  DEFAULT_POST_HANDOFF_GRACE_MS,
  type ActiveSlotObservationKind,
  type RunnerSlot,
  type SlotExitTaskObservation,
} from './runner-state'

export const DEFAULT_OBSERVATION_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000]
export const DEFAULT_POST_HANDOFF_POLL_MS = 15_000
export const DEFAULT_SESSION_ID_POLL_MS = 1_000

export function toSlotTaskObservation(detail: TaskDetailResponse): SlotExitTaskObservation {
  const observedCursor = detail.cursor ?? detail.task.cursor
  return {
    status: detail.task.status,
    role: detail.task.role ?? null,
    assigneeKind: detail.task.assignee_kind ?? null,
    blockers: detail.task.blockers,
    ...(detail.task.leased !== undefined ? { leased: detail.task.leased } : {}),
    ...(detail.task.lease_run !== undefined ? { leaseRun: detail.task.lease_run } : {}),
    ...(observedCursor !== undefined ? { cursor: observedCursor } : {}),
    ...(detail.board?.statuses ? { boardStatuses: detail.board.statuses } : {}),
  }
}

export async function fetchSingleTaskObservation(params: {
  client: SupersonicRestClient
  projectId: string
  boardId: string
  taskId: string
  signal?: AbortSignal
  onBoardUnavailable: (boardId: string, reason: string) => void
}): Promise<SlotExitTaskObservation | null> {
  const { client, projectId, boardId, taskId, signal, onBoardUnavailable } = params
  if (signal?.aborted) {
    return null
  }
  try {
    const detail = await client.readTask(
      projectId,
      boardId,
      taskId,
      signal ? { signal } : undefined,
    )
    return toSlotTaskObservation(detail)
  } catch (err) {
    if (isBoardUnavailableError(err)) {
      const reason = err instanceof RestApiError ? err.code : 'board_unavailable'
      onBoardUnavailable(boardId, reason)
    }
    return null
  }
}

export async function fetchTaskObservationWithRetries(params: {
  client: SupersonicRestClient
  projectId: string
  boardId: string
  taskId: string
  retryDelaysMs?: readonly number[]
  signal?: AbortSignal
  onBoardUnavailable: (boardId: string, reason: string) => void
}): Promise<SlotExitTaskObservation | null> {
  const { client, projectId, boardId, taskId, signal, onBoardUnavailable } = params
  const retryDelays = params.retryDelaysMs ?? DEFAULT_OBSERVATION_RETRY_DELAYS_MS

  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    if (signal?.aborted) {
      return null
    }
    try {
      const detail = await client.readTask(
        projectId,
        boardId,
        taskId,
        signal ? { signal } : undefined,
      )
      return toSlotTaskObservation(detail)
    } catch (err) {
      if (isBoardUnavailableError(err)) {
        const reason = err instanceof RestApiError ? err.code : 'board_unavailable'
        onBoardUnavailable(boardId, reason)
        return null
      }
      if (!isTransientObservationError(err, signal) || attempt >= retryDelays.length) {
        return null
      }
      const delayMs = retryDelays[attempt] ?? 0
      const slept = await sleepWithAbort(delayMs, signal)
      if (!slept) {
        return null
      }
    }
  }

  return null
}

export interface SlotMonitorFinalizeOptions {
  preObserved?: SlotExitTaskObservation
  reapedPostHandoff?: boolean
  reapedLeaseExpired?: boolean
  observedOwnLease?: boolean
}

export interface RunnerSlotMonitorDeps {
  repoRoot?: string
  sessionIdPollMs?: number
  postHandoffPollMs?: number
  postHandoffGraceMs?: number
  leaseExpiredGraceMs?: number
  isStopped: () => boolean
  getRunSignal: () => AbortSignal | undefined
  getActiveSlot: (taskId: string) => RunnerSlot | undefined
  isOperatorStopped: (taskId: string) => boolean
  isBoardDropped: (boardId: string) => boolean
  fetchSingleObservation: (
    boardId: string,
    taskId: string,
  ) => Promise<SlotExitTaskObservation | null>
  onBoardStatuses: (boardId: string, statuses: BoardSnapshot['board']['statuses']) => void
  getBoardStatuses: (boardId: string) => BoardSnapshot['board']['statuses']
  formatRoleLabel: (boardId: string, role: string, fallbackBoardKey?: string) => string
  log: (message: string) => void
  trackCompletion: (promise: Promise<void>) => void
  onSlotSessionIdCaptured?: (taskId: string, sessionId: string) => void
  onSlotExited: (
    slot: RunnerSlot,
    exit: SpawnedAgentExit,
    options?: SlotMonitorFinalizeOptions,
  ) => Promise<void>
}

interface ActiveSlotMonitor {
  readonly taskId: string
  readonly boardId: string
  readonly runId: string
  readonly handle: SpawnedAgentHandle
  readonly reapedPromise: Promise<void>
  readonly resolveReaped: () => void
  settled: boolean
  reaped: boolean
  checkInFlight: boolean
  pendingRecheck: boolean
  observedOwnLease: boolean
  reapGraceTimer?: ReturnType<typeof setTimeout>
  sessionIdCapturer?: SlotSessionIdCapturer
  sessionIdPollTimer?: ReturnType<typeof setInterval>
  pendingReapKind?: Exclude<ActiveSlotObservationKind, 'active'>
  confirmedObservation?: SlotExitTaskObservation
}

export class RunnerSlotMonitor {
  private readonly deps: RunnerSlotMonitorDeps
  private readonly slotMonitors = new Map<string, ActiveSlotMonitor>()
  private postHandoffPollTimer?: ReturnType<typeof setInterval>

  constructor(deps: RunnerSlotMonitorDeps) {
    this.deps = deps
  }

  private ensurePostHandoffPollTimer(): void {
    if (this.postHandoffPollTimer || this.deps.isStopped() || this.slotMonitors.size === 0) {
      return
    }
    const pollMs = this.deps.postHandoffPollMs ?? DEFAULT_POST_HANDOFF_POLL_MS
    if (pollMs <= 0) {
      return
    }
    this.postHandoffPollTimer = setInterval(() => {
      if (this.deps.isStopped() || this.slotMonitors.size === 0) {
        this.stopPostHandoffPollTimer()
        return
      }
      this.checkActiveSlots()
    }, pollMs)
    if (typeof this.postHandoffPollTimer.unref === 'function') {
      this.postHandoffPollTimer.unref()
    }
  }

  private stopPostHandoffPollTimer(): void {
    if (this.postHandoffPollTimer) {
      clearInterval(this.postHandoffPollTimer)
      delete this.postHandoffPollTimer
    }
  }

  cancelReapTimer(taskId: string): void {
    const monitor = this.slotMonitors.get(taskId)
    if (monitor?.reapGraceTimer) {
      clearTimeout(monitor.reapGraceTimer)
      delete monitor.reapGraceTimer
    }
    if (monitor?.sessionIdPollTimer) {
      clearInterval(monitor.sessionIdPollTimer)
      delete monitor.sessionIdPollTimer
    }
  }

  cancelReapTimersForBoard(boardId: string): void {
    for (const monitor of this.slotMonitors.values()) {
      if (monitor.boardId === boardId) {
        this.cancelReapTimer(monitor.taskId)
      }
    }
  }

  clearAllTimers(): void {
    this.stopPostHandoffPollTimer()
    for (const monitor of this.slotMonitors.values()) {
      if (monitor.reapGraceTimer) {
        clearTimeout(monitor.reapGraceTimer)
        delete monitor.reapGraceTimer
      }
      if (monitor.sessionIdPollTimer) {
        clearInterval(monitor.sessionIdPollTimer)
        delete monitor.sessionIdPollTimer
      }
    }
  }

  private stopSessionIdPolling(monitor: ActiveSlotMonitor): void {
    if (monitor.sessionIdPollTimer) {
      clearInterval(monitor.sessionIdPollTimer)
      delete monitor.sessionIdPollTimer
    }
  }

  private pollSessionIdForMonitor(monitor: ActiveSlotMonitor, flushPartial = false): void {
    const capturer = monitor.sessionIdCapturer
    if (!capturer) {
      return
    }
    capturer.poll()
    if (flushPartial && !capturer.sessionId) {
      capturer.flush()
    }
    if (capturer.sessionId) {
      this.stopSessionIdPolling(monitor)
    }
  }

  private startSessionIdPolling(monitor: ActiveSlotMonitor, slot: RunnerSlot): void {
    const repoRoot = this.deps.repoRoot
    const logPath = slot.target?.logPath ?? slot.target?.target
    if (!repoRoot || !logPath || slot.sessionId) {
      return
    }
    const capturer = createSlotSessionIdCapturer({
      repoRoot,
      agent: slot.agent,
      taskKey: slot.taskKey,
      runId: slot.runId,
      logPath,
      onCaptured: (sessionId) => {
        this.deps.onSlotSessionIdCaptured?.(slot.taskId, sessionId)
      },
    })
    if (!capturer) {
      return
    }
    monitor.sessionIdCapturer = capturer
    this.pollSessionIdForMonitor(monitor)
    if (capturer.sessionId || this.deps.isStopped()) {
      return
    }
    const pollMs = this.deps.sessionIdPollMs ?? DEFAULT_SESSION_ID_POLL_MS
    if (pollMs <= 0) {
      return
    }
    const timer = setInterval(() => {
      if (monitor.settled || monitor.reaped || this.deps.isStopped()) {
        this.stopSessionIdPolling(monitor)
        return
      }
      this.pollSessionIdForMonitor(monitor)
    }, pollMs)
    if (typeof timer.unref === 'function') {
      timer.unref()
    }
    monitor.sessionIdPollTimer = timer
  }

  checkActiveSlots(boardIdFilter?: string): void {
    if (this.deps.isStopped()) {
      return
    }
    for (const monitor of this.slotMonitors.values()) {
      if (boardIdFilter && monitor.boardId !== boardIdFilter) {
        continue
      }
      if (!monitor.settled && !monitor.reaped && !monitor.reapGraceTimer) {
        this.scheduleCheck(monitor.taskId)
      }
    }
  }

  scheduleCheck(taskId: string): void {
    if (this.deps.isStopped()) {
      return
    }
    const monitor = this.slotMonitors.get(taskId)
    if (!monitor || monitor.settled || monitor.reaped || monitor.reapGraceTimer) {
      return
    }
    if (monitor.checkInFlight) {
      monitor.pendingRecheck = true
      return
    }
    const check = this.runCheck(monitor).catch(() => undefined)
    this.deps.trackCompletion(check)
  }

  private async runCheck(monitor: ActiveSlotMonitor): Promise<void> {
    if (monitor.settled || monitor.reaped || monitor.reapGraceTimer || this.deps.isStopped()) {
      return
    }
    const slot = this.deps.getActiveSlot(monitor.taskId)
    if (
      !slot ||
      slot.runId !== monitor.runId ||
      this.deps.isOperatorStopped(monitor.taskId) ||
      this.deps.isBoardDropped(slot.boardId)
    ) {
      return
    }

    monitor.checkInFlight = true
    let observation: SlotExitTaskObservation | null = null
    try {
      observation = await this.deps.fetchSingleObservation(slot.boardId, slot.taskId)
    } finally {
      monitor.checkInFlight = false
    }

    if (monitor.settled || monitor.reaped || monitor.reapGraceTimer || this.deps.isStopped()) {
      return
    }
    const currentSlot = this.deps.getActiveSlot(monitor.taskId)
    if (
      !currentSlot ||
      currentSlot.runId !== monitor.runId ||
      this.deps.isOperatorStopped(monitor.taskId) ||
      this.deps.isBoardDropped(currentSlot.boardId)
    ) {
      return
    }

    if (observation) {
      if (observation.leaseRun === currentSlot.runId) {
        monitor.observedOwnLease = true
      }
      if (observation.boardStatuses) {
        this.deps.onBoardStatuses(currentSlot.boardId, observation.boardStatuses)
      }
      const boardStatuses =
        observation.boardStatuses ?? this.deps.getBoardStatuses(currentSlot.boardId)

      const classification = classifyActiveSlotObservation(
        currentSlot,
        observation,
        boardStatuses,
        { observedOwnLease: monitor.observedOwnLease },
      )
      if (classification === 'confirmed_handoff' || classification === 'lease_expired') {
        monitor.pendingRecheck = false
        monitor.confirmedObservation = observation
        monitor.pendingReapKind = classification
        this.armReapTimer(monitor, classification)
        return
      }
    }

    if (monitor.pendingRecheck) {
      monitor.pendingRecheck = false
      await this.runCheck(monitor)
    }
  }

  private resolveGraceMs(reapKind: Exclude<ActiveSlotObservationKind, 'active'>): number {
    const postHandoffGraceMs = Math.max(
      0,
      this.deps.postHandoffGraceMs ?? DEFAULT_POST_HANDOFF_GRACE_MS,
    )
    if (reapKind === 'lease_expired') {
      return Math.max(
        0,
        this.deps.leaseExpiredGraceMs ??
          Math.min(postHandoffGraceMs, DEFAULT_LEASE_EXPIRED_GRACE_MS),
      )
    }
    return postHandoffGraceMs
  }

  private armReapTimer(
    monitor: ActiveSlotMonitor,
    reapKind: Exclude<ActiveSlotObservationKind, 'active'>,
  ): void {
    if (monitor.settled || monitor.reaped || monitor.reapGraceTimer || this.deps.isStopped()) {
      return
    }
    const graceMs = this.resolveGraceMs(reapKind)
    const timer = setTimeout(() => {
      delete monitor.reapGraceTimer
      const reapTask = this.reapLingeringSlot(monitor, reapKind).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        this.deps.log(
          `${reapKind === 'lease_expired' ? 'Lease-expired' : 'Post-handoff'} reap failed for ${monitor.taskId}: ${msg}`,
        )
      })
      this.deps.trackCompletion(reapTask)
    }, graceMs)
    if (typeof timer.unref === 'function') {
      timer.unref()
    }
    monitor.reapGraceTimer = timer
  }

  private async reapLingeringSlot(
    monitor: ActiveSlotMonitor,
    expectedKind: Exclude<ActiveSlotObservationKind, 'active'>,
  ): Promise<void> {
    if (monitor.settled || monitor.reaped || this.deps.isStopped()) {
      return
    }
    const slotBeforeRead = this.deps.getActiveSlot(monitor.taskId)
    if (
      !slotBeforeRead ||
      slotBeforeRead.runId !== monitor.runId ||
      this.deps.isOperatorStopped(monitor.taskId) ||
      this.deps.isBoardDropped(slotBeforeRead.boardId)
    ) {
      return
    }

    const freshObs = await this.deps.fetchSingleObservation(
      slotBeforeRead.boardId,
      slotBeforeRead.taskId,
    )

    if (monitor.settled || monitor.reaped || this.deps.isStopped()) {
      return
    }
    const currentSlot = this.deps.getActiveSlot(monitor.taskId)
    if (
      !currentSlot ||
      currentSlot.runId !== monitor.runId ||
      this.deps.isOperatorStopped(monitor.taskId) ||
      this.deps.isBoardDropped(currentSlot.boardId)
    ) {
      return
    }

    let effectiveObs: SlotExitTaskObservation | undefined
    let effectiveKind: Exclude<ActiveSlotObservationKind, 'active'> = expectedKind
    if (freshObs) {
      if (freshObs.leaseRun === currentSlot.runId) {
        monitor.observedOwnLease = true
      }
      if (freshObs.boardStatuses) {
        this.deps.onBoardStatuses(currentSlot.boardId, freshObs.boardStatuses)
      }
      const boardStatuses =
        freshObs.boardStatuses ?? this.deps.getBoardStatuses(currentSlot.boardId)
      const freshKind = classifyActiveSlotObservation(currentSlot, freshObs, boardStatuses, {
        observedOwnLease: monitor.observedOwnLease,
      })
      if (freshKind === 'active') {
        delete monitor.pendingReapKind
        return
      }
      effectiveKind = freshKind
      effectiveObs = freshObs
    } else {
      effectiveObs = monitor.confirmedObservation
    }

    if (!effectiveObs) {
      delete monitor.pendingReapKind
      return
    }

    monitor.reaped = true
    monitor.settled = true
    this.pollSessionIdForMonitor(monitor, true)
    this.stopSessionIdPolling(monitor)
    if (monitor.reapGraceTimer) {
      clearTimeout(monitor.reapGraceTimer)
      delete monitor.reapGraceTimer
    }
    if (this.slotMonitors.get(monitor.taskId) === monitor) {
      this.slotMonitors.delete(monitor.taskId)
    }
    if (this.slotMonitors.size === 0) {
      this.stopPostHandoffPollTimer()
    }

    try {
      const roleLabel = this.deps.formatRoleLabel(
        currentSlot.boardId,
        currentSlot.role,
        currentSlot.boardKey,
      )
      if (effectiveKind === 'lease_expired') {
        this.deps.log(
          `Reaped hung lease-expired worker for ${currentSlot.taskKey} (${roleLabel}); freeing slot.`,
        )
      } else {
        this.deps.log(
          `Reaped lingering post-handoff worker for ${currentSlot.taskKey} (${roleLabel}); freeing slot.`,
        )
      }

      if (typeof monitor.handle.kill === 'function') {
        try {
          monitor.handle.kill('SIGTERM')
        } catch {
          // Best-effort process-group teardown
        }
      } else if (currentSlot.target?.pid !== undefined) {
        stopWorkerTarget(currentSlot.target)
      }

      const effectiveGraceMs = this.resolveGraceMs(effectiveKind)
      const briefExitWaitMs = Math.min(50, effectiveGraceMs)
      let exit: SpawnedAgentExit = { exitCode: null, signal: 'SIGTERM' }
      if (briefExitWaitMs > 0) {
        const maybeExited = await Promise.race<SpawnedAgentExit | null>([
          monitor.handle.waitForExit().catch(() => null),
          sleepWithAbort(briefExitWaitMs, this.deps.getRunSignal()).then(() => null),
        ])
        if (maybeExited) {
          exit = maybeExited
        }
      }

      await this.deps.onSlotExited(currentSlot, exit, {
        preObserved: effectiveObs,
        ...(effectiveKind === 'confirmed_handoff' ? { reapedPostHandoff: true } : {}),
        ...(effectiveKind === 'lease_expired' ? { reapedLeaseExpired: true } : {}),
        ...(monitor.observedOwnLease ? { observedOwnLease: true } : {}),
      })
    } finally {
      monitor.resolveReaped()
    }
  }

  async monitorSlot(slot: RunnerSlot, handle: SpawnedAgentHandle): Promise<void> {
    let resolveReaped!: () => void
    const reapedPromise = new Promise<void>((resolve) => {
      resolveReaped = resolve
    })
    const monitor: ActiveSlotMonitor = {
      taskId: slot.taskId,
      boardId: slot.boardId,
      runId: slot.runId,
      handle,
      reapedPromise,
      resolveReaped,
      settled: false,
      reaped: false,
      checkInFlight: false,
      pendingRecheck: false,
      observedOwnLease: false,
    }
    this.slotMonitors.set(slot.taskId, monitor)
    this.ensurePostHandoffPollTimer()
    this.startSessionIdPolling(monitor, slot)

    const raceResult = await Promise.race<
      { kind: 'exited'; exit: SpawnedAgentExit } | { kind: 'reaped' }
    >([
      handle.waitForExit().then((exit) => ({ kind: 'exited' as const, exit })),
      reapedPromise.then(() => ({ kind: 'reaped' as const })),
    ])

    this.stopSessionIdPolling(monitor)
    if (monitor.reapGraceTimer) {
      clearTimeout(monitor.reapGraceTimer)
      delete monitor.reapGraceTimer
    }
    if (this.slotMonitors.get(slot.taskId) === monitor) {
      this.slotMonitors.delete(slot.taskId)
    }
    if (this.slotMonitors.size === 0) {
      this.stopPostHandoffPollTimer()
    }

    if (raceResult.kind === 'reaped' || monitor.settled) {
      void handle.waitForExit().catch(() => undefined)
      return
    }

    this.pollSessionIdForMonitor(monitor, true)
    monitor.settled = true
    await this.deps.onSlotExited(
      slot,
      raceResult.exit,
      monitor.observedOwnLease ? { observedOwnLease: true } : undefined,
    )
  }
}
