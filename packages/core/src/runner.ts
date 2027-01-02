import { randomUUID } from 'node:crypto'
import type { AgentPermissionMode, CustomAgentTemplate, ResolvedRoleRunnerConfig } from './config'
import {
  subscribeSep3415Events,
  type EventFilterArguments,
  type SubscribeEventsOptions,
  type WorkspaceEvent,
} from './events'
import { SupersonicRestClient } from './rest-client'
import type { WorkerRunManifest } from './run-manifests'
import {
  drainClaimableAcrossBoards,
  drainSingleBoardClaimableTasks,
  type DispatchSnapshotCandidate,
  type RunnerDrainDeps,
  type WatchedBoardRunnerConfig,
} from './runner-drain'
import { resolveSlotExit } from './runner-exit'
import { RunnerListenerPresenceManager, type ActiveWatchedRolesSnapshot } from './runner-listeners'
import {
  DEFAULT_OBSERVATION_RETRY_DELAYS_MS,
  DEFAULT_POST_HANDOFF_POLL_MS,
  RunnerSlotMonitor,
  fetchSingleTaskObservation,
  fetchTaskObservationWithRetries,
  type SlotMonitorFinalizeOptions,
} from './runner-monitor'
import {
  cleanupAndLogSlotOutcome,
  deriveExitManifestMeta,
  persistFinishedWorkerManifest,
  persistStartedWorkerManifest,
} from './runner-outcome'
import {
  captureSlotSessionIdFromLog,
  defaultAgentSpawner,
  extractLastStderrLine,
  isBoardRemovedEvent,
  launchWorkerForSlot,
  redactStderrSecrets,
  sleepWithAbort,
  type AgentSpawner,
  type SpawnedAgentExit,
  type SpawnedAgentHandle,
} from './runner-spawner'
import {
  abortDispatch,
  beginRoleDrain,
  boardRoleKey,
  buildRunnerFsmConfig,
  consumePendingRoleRedrain,
  countBoardRoleActiveSlots,
  createInitialRunnerState,
  dropBoardFromState,
  finishRoleDrain,
  formatWatchedBoardLabel,
  formatWatchedBoardRoleLabel,
  getTrippedCircuitBreakers,
  hasGlobalCapacity,
  markRunnerActive,
  markRunnerStopped,
  markSlotOperatorStopped,
  resumePausedRole,
  tryBeginDispatch,
  updateBoardStatuses,
  updateSlotDetails,
  type BoardRoleTarget,
  type RunnerFsmConfig,
  type RunnerPausedRole,
  type RunnerSlot,
  type RunnerState,
  type SlotExitTaskObservation,
  type TaskCircuitBreakerEntry,
  type WorkerTargetInfo,
} from './runner-state'
import type { Osc7501Metadata, Osc7501State } from './terminal'
import { GitWorktreeManager, type WorktreeProvider } from './worktree'

export {
  DEFAULT_OBSERVATION_RETRY_DELAYS_MS,
  DEFAULT_POST_HANDOFF_POLL_MS,
  defaultAgentSpawner,
  extractLastStderrLine,
  redactStderrSecrets,
  type AgentSpawner,
  type BoardRoleTarget,
  type RunnerPausedRole,
  type RunnerSlot,
  type SpawnedAgentExit,
  type SpawnedAgentHandle,
  type TaskCircuitBreakerEntry,
  type WatchedBoardRunnerConfig,
  type WorkerTargetInfo,
}

export const DEFAULT_OBSERVATION_REDRAIN_DELAY_MS = 5_000

export interface QueueRunnerOptions {
  endpoint: string
  token: string
  projectId: string
  /**
   * Single-board shorthand (backwards-compatible). Ignored when `boards` is provided.
   */
  boardId?: string
  /**
   * Single-board role map (backwards-compatible). Ignored when `boards` is provided.
   */
  roles?: Record<string, ResolvedRoleRunnerConfig>
  /**
   * Multi-board watched configurations. Each board entry must have at least one enabled role.
   */
  boards?: readonly WatchedBoardRunnerConfig[]
  /**
   * Optional global concurrency cap across all watched boards (positive integer; unset = unlimited).
   */
  globalMaxConcurrency?: number
  repoRoot: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  cooldownMs?: number
  postHandoffGraceMs?: number
  leaseExpiredGraceMs?: number
  postHandoffPollMs?: number
  sessionIdPollMs?: number
  permissions?: AgentPermissionMode
  circuitBreakerMaxNoProgress?: number
  circuitBreakerMaxDispatchesInWindow?: number
  circuitBreakerWindowMs?: number
  circuitBreakerBackoffMs?: number
  observationRetryDelaysMs?: readonly number[]
  observationRedrainDelayMs?: number
  worktreeBootstrap?: string
  customTemplates?: Record<string, CustomAgentTemplate>
  worktreeProvider?: WorktreeProvider
  spawner?: AgentSpawner
  now?: () => number
  workerId?: string
  listenerHeartbeatIntervalMs?: number
  listenerTtlSeconds?: number
  updateNotice?: string
  waitForIdleOnAbort?: boolean
  onLog?: (message: string) => void
  onStateChange?: () => void
  onListenersChanged?: () => void
  onRunFinished?: (manifest: WorkerRunManifest) => void
  onBoardEvent?: (boardId: string, event: WorkspaceEvent) => void
  onBoardDropped?: (boardId: string, reason: string) => void
  onStatusChange?: (state: Osc7501State, meta?: Osc7501Metadata) => void
  eventStreamOptions?: Partial<
    Pick<
      SubscribeEventsOptions,
      | 'heartbeatMs'
      | 'readTimeoutMs'
      | 'reconnectMinMs'
      | 'reconnectMaxMs'
      | 'reconnectJitterRatio'
      | 'maxConsecutiveStreamFailures'
      | 'streamUpgradeIntervalMs'
      | 'fallbackPollMs'
      | 'maxFallbackPolls'
    >
  >
}

export class AutonomousQueueRunner {
  private readonly options: QueueRunnerOptions
  private readonly client: SupersonicRestClient
  private readonly worktreeProvider: WorktreeProvider
  private readonly spawner: AgentSpawner
  private readonly now: () => number
  private readonly workerId: string
  private readonly permissions: AgentPermissionMode
  private readonly watchedBoards = new Map<string, WatchedBoardRunnerConfig>()
  private readonly droppedBoardIds = new Set<string>()
  private readonly initialBoardCount: number

  private fsmConfig: RunnerFsmConfig
  private state: RunnerState = createInitialRunnerState()
  private readonly pendingCompletions = new Set<Promise<void>>()
  private readonly emittedMcpHints = new Set<string>()
  private readonly slotMonitor: RunnerSlotMonitor
  private readonly drainDeps: RunnerDrainDeps
  private readonly listenerPresence: RunnerListenerPresenceManager
  private roundRobinDrainInFlight = false
  private pendingRoundRobinRedrain = false
  private runSignal?: AbortSignal

  constructor(options: QueueRunnerOptions) {
    this.options = options
    this.client = new SupersonicRestClient({ serverUrl: options.endpoint, token: options.token })
    this.now = options.now ?? (() => Date.now())
    this.workerId = options.workerId?.trim() || `tui:${randomUUID()}`
    this.worktreeProvider = options.worktreeProvider ?? new GitWorktreeManager({ now: this.now })
    this.spawner = options.spawner ?? defaultAgentSpawner
    this.permissions = options.permissions ?? 'auto'

    if (options.boards !== undefined) {
      for (const board of options.boards) {
        if (Object.keys(board.roles).length === 0) {
          continue
        }
        this.watchedBoards.set(board.boardId, {
          boardId: board.boardId,
          ...(board.boardKey ? { boardKey: board.boardKey } : {}),
          ...(board.boardName ? { boardName: board.boardName } : {}),
          roles: { ...board.roles },
        })
      }
    } else if (options.boardId) {
      this.watchedBoards.set(options.boardId, {
        boardId: options.boardId,
        roles: { ...options.roles },
      })
    }

    if (this.watchedBoards.size === 0) {
      throw new Error('AutonomousQueueRunner requires at least one enabled board with roles.')
    }

    this.initialBoardCount = this.watchedBoards.size
    this.fsmConfig = this.buildFsmConfig()
    this.slotMonitor = new RunnerSlotMonitor({
      repoRoot: options.repoRoot,
      ...(options.sessionIdPollMs !== undefined
        ? { sessionIdPollMs: options.sessionIdPollMs }
        : {}),
      ...(options.postHandoffPollMs !== undefined
        ? { postHandoffPollMs: options.postHandoffPollMs }
        : {}),
      ...(options.postHandoffGraceMs !== undefined
        ? { postHandoffGraceMs: options.postHandoffGraceMs }
        : {}),
      ...(options.leaseExpiredGraceMs !== undefined
        ? { leaseExpiredGraceMs: options.leaseExpiredGraceMs }
        : {}),
      isStopped: () => this.isStopped(),
      getRunSignal: () => this.runSignal,
      getActiveSlot: (taskId) => this.state.activeSlots.get(taskId),
      isOperatorStopped: (taskId) => this.state.operatorStoppedTaskIds.has(taskId),
      isBoardDropped: (boardId) => this.droppedBoardIds.has(boardId),
      fetchSingleObservation: (boardId, taskId) => this.fetchSingleTaskObservation(boardId, taskId),
      onBoardStatuses: (boardId, statuses) => {
        this.state = updateBoardStatuses(this.state, statuses, boardId)
      },
      getBoardStatuses: (boardId) =>
        this.state.lastBoardStatusesByBoard.get(boardId) ?? this.state.lastBoardStatuses,
      formatRoleLabel: (boardId, role, fallbackBoardKey) =>
        this.formatBoardRoleLabel(boardId, role, fallbackBoardKey),
      log: (message) => this.log(message),
      trackCompletion: (promise) => this.trackCompletion(promise),
      onSlotSessionIdCaptured: (taskId, sessionId) => {
        const active = this.state.activeSlots.get(taskId)
        if (!active || active.sessionId === sessionId) {
          return
        }
        this.state = updateSlotDetails(this.state, taskId, { sessionId })
        this.notifyStateChange()
      },
      onSlotExited: (slot, exit, finalizeOpts) => this.finalizeSlotExit(slot, exit, finalizeOpts),
    })
    this.drainDeps = {
      client: this.client,
      projectId: this.options.projectId,
      watchedBoards: this.watchedBoards,
      getState: () => this.state,
      getFsmConfig: () => this.fsmConfig,
      getRunSignal: () => this.runSignal,
      isStopped: () => this.isStopped(),
      onBoardStatuses: (boardId, statuses) => {
        this.state = updateBoardStatuses(this.state, statuses, boardId)
      },
      onBoardUnavailable: (boardId, reason) => {
        this.dropWatchedBoard(boardId, reason)
      },
      dispatchCandidate: (candidate) => this.dispatchClaimableTask(candidate),
      log: (message) => this.log(message),
    }
    this.listenerPresence = new RunnerListenerPresenceManager({
      client: this.client,
      projectId: this.options.projectId,
      workerId: this.workerId,
      getActiveRolesByBoard: () => this.computeActiveWatchedRolesByBoard(),
      ...(options.listenerHeartbeatIntervalMs !== undefined
        ? { heartbeatIntervalMs: options.listenerHeartbeatIntervalMs }
        : {}),
      ...(options.listenerTtlSeconds !== undefined
        ? { ttlSeconds: options.listenerTtlSeconds }
        : {}),
      onLog: (message) => this.log(message),
      ...(options.onListenersChanged ? { onListenersChanged: options.onListenersChanged } : {}),
    })
  }

  private trackCompletion(promise: Promise<void>): void {
    const tracked = promise.finally(() => {
      this.pendingCompletions.delete(tracked)
    })
    this.pendingCompletions.add(tracked)
  }

  private buildFsmConfig(): RunnerFsmConfig {
    return buildRunnerFsmConfig(this.watchedBoards, this.options)
  }

  private formatBoardLabel(boardId: string): string {
    return formatWatchedBoardLabel(this.watchedBoards, boardId)
  }

  private formatBoardRoleLabel(boardId: string, role: string, fallbackBoardKey?: string): string {
    return formatWatchedBoardRoleLabel(
      this.watchedBoards,
      this.initialBoardCount,
      boardId,
      role,
      fallbackBoardKey,
    )
  }

  private resolveTargetBoardId(explicitBoardId?: string): string | undefined {
    if (explicitBoardId) {
      return this.watchedBoards.has(explicitBoardId) ? explicitBoardId : undefined
    }
    if (this.watchedBoards.size === 1) {
      return [...this.watchedBoards.keys()][0]
    }
    return undefined
  }

  getWatchedBoards(): WatchedBoardRunnerConfig[] {
    return [...this.watchedBoards.values()].map((b) => ({
      ...b,
      roles: { ...b.roles },
    }))
  }

  getWorkerId(): string {
    return this.workerId
  }

  private computeActiveWatchedRolesByBoard(): ActiveWatchedRolesSnapshot {
    const currentTime = this.now()
    const tripped = getTrippedCircuitBreakers(this.state, currentTime)
    const rolesByBoard = new Map<string, string[]>()
    let nextBackoffExpiryMs: number | null = null

    for (const [boardId, boardCfg] of this.watchedBoards) {
      const activeRoles: string[] = []
      for (const role of Object.keys(boardCfg.roles)) {
        if (this.state.pausedRoles.has(boardRoleKey(boardId, role))) {
          continue
        }
        const activeBreaker = tripped.find(
          (entry) =>
            entry.role === role &&
            (!entry.boardId || entry.boardId === boardId) &&
            (entry.backoffUntil === undefined || entry.backoffUntil > currentTime),
        )
        if (activeBreaker) {
          if (activeBreaker.backoffUntil !== undefined) {
            const delta = activeBreaker.backoffUntil - currentTime
            if (nextBackoffExpiryMs === null || delta < nextBackoffExpiryMs) {
              nextBackoffExpiryMs = delta
            }
          }
          continue
        }
        activeRoles.push(role)
      }
      rolesByBoard.set(boardId, activeRoles)
    }

    return { rolesByBoard, nextBackoffExpiryMs }
  }

  getDroppedBoardIds(): string[] {
    return [...this.droppedBoardIds]
  }

  getGlobalMaxConcurrency(): number | undefined {
    return this.options.globalMaxConcurrency
  }

  getActiveSlots(): RunnerSlot[] {
    return [...this.state.activeSlots.values()]
  }

  getPausedRoles(): RunnerPausedRole[] {
    return [...this.state.pausedRoles.values()]
  }

  getTrippedCircuitBreakers(): TaskCircuitBreakerEntry[] {
    return getTrippedCircuitBreakers(this.state, this.now())
  }

  isStopped(): boolean {
    return this.state.stopped || Boolean(this.runSignal?.aborted)
  }

  stop(): void {
    this.state = markRunnerStopped(this.state)
    this.slotMonitor.clearAllTimers()
    this.listenerPresence.pauseTimers()
  }

  markWorkerStopped(taskId: string): boolean {
    this.slotMonitor.cancelReapTimer(taskId)
    const result = markSlotOperatorStopped(this.state, taskId)
    this.state = result.state
    return result.marked
  }

  resumeBoardRole(boardId: string, role: string): boolean {
    return this.resumeRole(role, boardId)
  }

  resumeRole(role: string, boardId?: string): boolean {
    const resolvedBoardId =
      boardId ?? (this.watchedBoards.size === 1 ? [...this.watchedBoards.keys()][0] : undefined)
    const result = resumePausedRole(this.state, role, resolvedBoardId)
    this.state = result.state
    if (result.resumed && result.resumedTarget) {
      const target = result.resumedTarget
      this.log(`Resumed role "${this.formatBoardRoleLabel(target.boardId, target.role)}".`)
      this.notifyStateChange()
      void this.listenerPresence.syncNow()
      if (this.watchedBoards.has(target.boardId)) {
        this.scheduleDrainBoardRole(target.boardId, target.role)
      }
    }
    return result.resumed
  }

  async waitForIdle(): Promise<void> {
    while (this.pendingCompletions.size > 0) {
      await Promise.allSettled(this.pendingCompletions)
    }
  }

  private dropWatchedBoard(boardId: string, reason: string): boolean {
    const existing = this.watchedBoards.get(boardId)
    if (!existing) {
      return false
    }
    const label = this.formatBoardLabel(boardId)
    this.slotMonitor.cancelReapTimersForBoard(boardId)
    this.watchedBoards.delete(boardId)
    this.droppedBoardIds.add(boardId)
    this.fsmConfig = this.buildFsmConfig()
    this.state = dropBoardFromState(this.state, boardId)

    const remainingNote =
      this.watchedBoards.size > 0
        ? `${String(this.watchedBoards.size)} watched ${this.watchedBoards.size === 1 ? 'board remains' : 'boards remain'} active.`
        : 'no watched boards remaining.'
    this.log(`Dropped board ${label} from watch set (${reason}); ${remainingNote}`)
    this.options.onBoardDropped?.(boardId, reason)
    this.notifyStateChange()
    void this.listenerPresence.syncNow()
    return true
  }

  private scheduleDrainBoardRole(boardId: string, role: string): void {
    const boardCfg = this.watchedBoards.get(boardId)
    if (
      !boardCfg?.roles[role] ||
      this.state.pausedRoles.has(boardRoleKey(boardId, role)) ||
      this.isStopped()
    ) {
      return
    }
    const task = this.drainRole(role, boardId)
      .then(() => undefined)
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        this.log(
          `Queue drain failed for role "${this.formatBoardRoleLabel(boardId, role)}": ${msg}`,
        )
      })
    this.trackCompletion(task)
  }

  private scheduleRoundRobinDrain(): void {
    if (this.isStopped() || this.watchedBoards.size === 0) {
      return
    }
    if (this.roundRobinDrainInFlight) {
      this.pendingRoundRobinRedrain = true
      return
    }
    const task = this.drainAllRoles()
      .then(() => undefined)
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        this.log(`Multi-board queue drain failed: ${msg}`)
      })
    this.trackCompletion(task)
  }

  async drainRole(role: string, boardId?: string): Promise<number> {
    if (this.isStopped()) {
      return 0
    }
    const resolvedBoardId = this.resolveTargetBoardId(boardId)
    if (!resolvedBoardId) {
      return 0
    }

    const start = beginRoleDrain(this.state, role, this.fsmConfig, resolvedBoardId)
    this.state = start.state
    if (start.action !== 'start') {
      return 0
    }

    const compositeKey = boardRoleKey(resolvedBoardId, role)
    let totalLaunched = 0

    try {
      let keepDraining = true
      while (keepDraining) {
        const consumed = consumePendingRoleRedrain(this.state, role, resolvedBoardId)
        this.state = consumed.state

        const roleConfig = this.watchedBoards.get(resolvedBoardId)?.roles[role]
        if (
          !roleConfig ||
          this.state.pausedRoles.has(compositeKey) ||
          this.isStopped() ||
          !hasGlobalCapacity(this.state, this.fsmConfig) ||
          countBoardRoleActiveSlots(this.state, resolvedBoardId, role) >= roleConfig.max_concurrency
        ) {
          break
        }

        totalLaunched += await this.drainBoardClaimableTasks(resolvedBoardId, role)

        keepDraining =
          this.state.pendingRedrainRoles.has(compositeKey) &&
          !this.state.pausedRoles.has(compositeKey) &&
          !this.isStopped() &&
          hasGlobalCapacity(this.state, this.fsmConfig)
      }
    } finally {
      this.state = finishRoleDrain(this.state, role, resolvedBoardId)
    }

    return totalLaunched
  }

  async drainAllRoles(): Promise<number> {
    if (this.isStopped() || this.watchedBoards.size === 0) {
      return 0
    }
    if (this.roundRobinDrainInFlight) {
      this.pendingRoundRobinRedrain = true
      return 0
    }

    this.roundRobinDrainInFlight = true
    let totalLaunched = 0
    try {
      do {
        this.pendingRoundRobinRedrain = false
        totalLaunched += await this.drainClaimableTasks()
      } while (
        this.pendingRoundRobinRedrain &&
        !this.isStopped() &&
        this.watchedBoards.size > 0 &&
        hasGlobalCapacity(this.state, this.fsmConfig)
      )
    } finally {
      this.roundRobinDrainInFlight = false
      this.pendingRoundRobinRedrain = false
    }

    return totalLaunched
  }

  async drainClaimableTasks(roleFilter?: string, boardIdFilter?: string): Promise<number> {
    return await drainClaimableAcrossBoards(this.drainDeps, roleFilter, boardIdFilter)
  }

  private async drainBoardClaimableTasks(boardId: string, roleFilter?: string): Promise<number> {
    return await drainSingleBoardClaimableTasks(this.drainDeps, boardId, roleFilter)
  }

  async handleWorkspaceEvent(event: WorkspaceEvent): Promise<boolean> {
    if (this.isStopped()) {
      return false
    }
    const payload = event.payload
    const eventBoardId = typeof payload['board_id'] === 'string' ? payload['board_id'] : undefined
    const targetBoardId = this.resolveTargetBoardId(eventBoardId)

    if (!targetBoardId) {
      return false
    }

    if (event.event === 'board.updated') {
      if (isBoardRemovedEvent(event)) {
        const action = typeof payload['action'] === 'string' ? payload['action'] : 'board_archived'
        this.dropWatchedBoard(targetBoardId, action)
        return false
      }
      this.options.onBoardEvent?.(targetBoardId, event)
      const taskId = typeof payload['task_id'] === 'string' ? payload['task_id'] : undefined
      if (taskId) {
        if (this.state.activeSlots.has(taskId)) {
          this.slotMonitor.scheduleCheck(taskId)
        }
      } else {
        this.slotMonitor.checkActiveSlots(targetBoardId)
      }
      return false
    }

    if (event.event === 'task.human_gated') {
      const taskId = typeof payload['task_id'] === 'string' ? payload['task_id'] : undefined
      const taskKey =
        typeof payload['task_key'] === 'string'
          ? payload['task_key']
          : taskId
            ? taskId.slice(0, 8)
            : 'task'
      const status = typeof payload['status'] === 'string' ? payload['status'] : 'human-gated'
      const boardCfg = this.watchedBoards.get(targetBoardId)
      const boardPrefix =
        this.initialBoardCount > 1 && boardCfg?.boardKey ? `${boardCfg.boardKey} · ` : ''
      this.log(`Human-gated ${boardPrefix}${taskKey} (${status}); waiting for a human in web app.`)
      this.options.onBoardEvent?.(targetBoardId, event)
      if (taskId && this.state.activeSlots.has(taskId)) {
        this.slotMonitor.scheduleCheck(taskId)
      }
      return false
    }

    if (event.event === 'task.claimable') {
      return await this.handleClaimableEvent(event)
    }

    return false
  }

  async handleClaimableEvent(event: WorkspaceEvent): Promise<boolean> {
    if (this.isStopped() || event.event !== 'task.claimable') {
      return false
    }

    const payload = event.payload
    const taskId = typeof payload['task_id'] === 'string' ? payload['task_id'] : undefined
    const role = typeof payload['role'] === 'string' ? payload['role'] : undefined
    const eventBoardId = typeof payload['board_id'] === 'string' ? payload['board_id'] : undefined

    if (!taskId || !role) {
      return false
    }

    const targetBoardId = this.resolveTargetBoardId(eventBoardId)
    if (!targetBoardId) {
      return false
    }

    const boardCfg = this.watchedBoards.get(targetBoardId)
    if (!boardCfg) {
      return false
    }

    const taskKey =
      typeof payload['task_key'] === 'string' ? payload['task_key'] : taskId.slice(0, 8)
    const taskTitle = typeof payload['title'] === 'string' ? payload['title'] : taskKey
    const checkpoint = typeof payload['checkpoint'] === 'string' ? payload['checkpoint'] : undefined
    const status = typeof payload['status'] === 'string' ? payload['status'] : undefined
    const rawTaskCursor = payload['task_cursor']
    const cursor =
      typeof rawTaskCursor === 'string' || typeof rawTaskCursor === 'number'
        ? rawTaskCursor
        : undefined

    const dispatched = await this.dispatchClaimableTask({
      boardId: targetBoardId,
      ...(boardCfg.boardKey ? { boardKey: boardCfg.boardKey } : {}),
      taskId,
      role,
      taskKey,
      taskTitle,
      ...(status ? { status } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
      ...(checkpoint ? { checkpoint } : {}),
    })
    if (!dispatched && this.state.activeSlots.has(taskId)) {
      this.slotMonitor.scheduleCheck(taskId)
    }
    return dispatched
  }

  private async dispatchClaimableTask(candidate: DispatchSnapshotCandidate): Promise<boolean> {
    if (this.isStopped()) {
      return false
    }
    const { boardId, boardKey, taskId, role, taskKey, taskTitle, status, cursor, checkpoint } =
      candidate
    const runId = randomUUID()
    const currentTime = this.now()

    const decision = tryBeginDispatch(
      this.state,
      {
        boardId,
        ...(boardKey ? { boardKey } : {}),
        taskId,
        role,
        taskKey,
        runId,
        repoRoot: this.options.repoRoot,
        ...(status ? { status } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
      },
      this.fsmConfig,
      currentTime,
    )
    this.state = decision.state

    if (!decision.accepted) {
      if (decision.warning) {
        this.log(decision.warning)
        this.notifyStateChange()
      } else if (decision.log) {
        this.log(decision.log)
      }
      if (decision.reason === 'circuit_breaker_tripped') {
        void this.listenerPresence.syncNow()
      }
      return false
    }

    const roleConfig = this.watchedBoards.get(boardId)?.roles[role]
    if (!roleConfig) {
      this.state = abortDispatch(this.state, taskId)
      return false
    }

    let slot = decision.slot
    let spawned: SpawnedAgentHandle
    try {
      const launched = await launchWorkerForSlot({
        projectId: this.options.projectId,
        repoRoot: this.options.repoRoot,
        ...(this.options.homeDir ? { homeDir: this.options.homeDir } : {}),
        ...(this.options.env ? { env: this.options.env } : {}),
        ...(this.options.worktreeBootstrap
          ? { worktreeBootstrap: this.options.worktreeBootstrap }
          : {}),
        ...(this.options.customTemplates ? { customTemplates: this.options.customTemplates } : {}),
        permissions: this.permissions,
        roleConfig,
        slot,
        taskTitle,
        ...(checkpoint !== undefined ? { checkpoint } : {}),
        worktreeProvider: this.worktreeProvider,
        spawner: this.spawner,
        isStopped: () => this.isStopped(),
        emittedMcpHints: this.emittedMcpHints,
        onSlotPatched: (patch) => {
          this.state = updateSlotDetails(this.state, taskId, patch)
          slot = this.state.activeSlots.get(taskId) ?? { ...slot, ...patch }
          return slot
        },
        onWorking: () => this.notifyStatus('working', { taskKey, role, runId }),
        log: (message) => this.log(message),
      })
      if (launched.aborted || !launched.spawned) {
        this.state = abortDispatch(this.state, taskId)
        this.notifyStateChange()
        return false
      }
      slot = launched.slot
      spawned = launched.spawned
    } catch (err) {
      this.state = abortDispatch(this.state, taskId)
      this.notifyStateChange()
      throw err
    }

    const roleLabel = this.formatBoardRoleLabel(boardId, role)
    const agentLabel = [roleConfig.agent, roleConfig.model, roleConfig.thinking]
      .filter((part): part is string => Boolean(part))
      .join(' · ')
    this.log(
      `Dispatched ${taskKey} (${roleLabel} · ${agentLabel})${slot.target ? ` → ${slot.target.host}:${slot.target.target}` : ''}.`,
    )
    persistStartedWorkerManifest({
      repoRoot: this.options.repoRoot,
      projectId: this.options.projectId,
      slot,
      ...(spawned.pid !== undefined ? { pid: spawned.pid } : {}),
      ...(checkpoint !== undefined ? { checkpoint } : {}),
    })
    this.notifyStateChange()
    this.trackCompletion(this.slotMonitor.monitorSlot(slot, spawned))
    return true
  }

  async run(signal?: AbortSignal, maxFallbackPolls?: number): Promise<void> {
    if (signal?.aborted) {
      this.stop()
      return
    }
    this.state = markRunnerActive(this.state)
    const onSignalAbort = () => {
      this.stop()
    }
    if (signal) {
      this.runSignal = signal
      signal.addEventListener('abort', onSignalAbort, { once: true })
    } else {
      delete this.runSignal
    }
    if (this.options.updateNotice) {
      this.log(this.options.updateNotice)
    }
    this.notifyStatus('idle')
    let hasOpened = false
    let lastOpenMode: 'stream' | 'poll' | null = null

    const watchedIds = [...this.watchedBoards.keys()]
    const eventArguments: EventFilterArguments =
      watchedIds.length === 1
        ? { project_id: this.options.projectId, board_id: watchedIds[0]! }
        : { project_id: this.options.projectId }

    try {
      void this.listenerPresence.start()
      const subResult = await subscribeSep3415Events({
        ...this.options.eventStreamOptions,
        endpoint: this.options.endpoint,
        token: this.options.token,
        events: ['task.claimable', 'board.updated', 'task.human_gated'],
        arguments: eventArguments,
        presence: false,
        workerId: this.workerId,
        ...(signal ? { signal } : {}),
        ...(maxFallbackPolls !== undefined ? { maxFallbackPolls } : {}),
        onOpen: async ({ mode }) => {
          if (this.isStopped()) {
            return
          }
          const shouldDrain = !hasOpened || mode !== lastOpenMode
          hasOpened = true
          lastOpenMode = mode
          if (shouldDrain) {
            await this.drainAllRoles()
          }
        },
        onResync: async (reason) => {
          if (this.isStopped()) {
            return
          }
          this.log(`Event stream resynced (${reason}); draining claimable tasks.`)
          this.slotMonitor.checkActiveSlots()
          await this.drainAllRoles()
        },
        onFallbackTick: async () => {
          if (this.isStopped()) {
            return
          }
          this.slotMonitor.checkActiveSlots()
          await this.drainAllRoles()
        },
        onError: (err) => {
          if (this.isStopped()) {
            return
          }
          this.log(`Event stream error (retrying): ${err.message}`)
        },
        onEvent: async (ev) => {
          await this.handleWorkspaceEvent(ev)
        },
        onRevoked: (reason) => {
          this.stop()
          this.notifyStatus('error', { reason })
          this.log(`Runner stopped: ${reason}`)
        },
      })
      if (
        this.options.waitForIdleOnAbort !== false ||
        (!signal?.aborted && !subResult.revoked && !this.state.stopped)
      ) {
        await this.waitForIdle()
      }
    } finally {
      signal?.removeEventListener('abort', onSignalAbort)
      this.stop()
      await this.listenerPresence.stopAll()
      delete this.runSignal
    }
  }

  private scheduleDeferredDrainTargets(
    targets: readonly BoardRoleTarget[],
    includeRoundRobin: boolean,
  ): void {
    const eligibleTargets = targets.filter(
      (target) =>
        Boolean(this.watchedBoards.get(target.boardId)?.roles[target.role]) &&
        !this.state.pausedRoles.has(boardRoleKey(target.boardId, target.role)),
    )
    if ((eligibleTargets.length === 0 && !includeRoundRobin) || this.isStopped()) {
      return
    }
    const delayMs = this.options.observationRedrainDelayMs ?? DEFAULT_OBSERVATION_REDRAIN_DELAY_MS
    const triggerDrains = () => {
      if (includeRoundRobin) {
        this.scheduleRoundRobinDrain()
        return
      }
      for (const target of eligibleTargets) {
        this.scheduleDrainBoardRole(target.boardId, target.role)
      }
    }
    if (delayMs <= 0) {
      triggerDrains()
      return
    }
    const deferred = sleepWithAbort(delayMs, this.runSignal).then((completed) => {
      if (!completed || this.isStopped()) {
        return
      }
      triggerDrains()
    })
    this.trackCompletion(deferred)
  }

  private async fetchTaskObservation(
    boardId: string,
    taskId: string,
  ): Promise<SlotExitTaskObservation | null> {
    const observationSignal = this.options.waitForIdleOnAbort === false ? undefined : this.runSignal
    return await fetchTaskObservationWithRetries({
      client: this.client,
      projectId: this.options.projectId,
      boardId,
      taskId,
      ...(this.options.observationRetryDelaysMs !== undefined
        ? { retryDelaysMs: this.options.observationRetryDelaysMs }
        : {}),
      ...(observationSignal ? { signal: observationSignal } : {}),
      onBoardUnavailable: (id, reason) => this.dropWatchedBoard(id, reason),
    })
  }

  private async fetchSingleTaskObservation(
    boardId: string,
    taskId: string,
  ): Promise<SlotExitTaskObservation | null> {
    const observationSignal = this.options.waitForIdleOnAbort === false ? undefined : this.runSignal
    return await fetchSingleTaskObservation({
      client: this.client,
      projectId: this.options.projectId,
      boardId,
      taskId,
      ...(observationSignal ? { signal: observationSignal } : {}),
      onBoardUnavailable: (id, reason) => this.dropWatchedBoard(id, reason),
    })
  }

  private async finalizeSlotExit(
    slot: RunnerSlot,
    exit: SpawnedAgentExit,
    options?: SlotMonitorFinalizeOptions,
  ): Promise<void> {
    const { exitCode, signal, stderr } = exit
    let currentSlot = this.state.activeSlots.get(slot.taskId) ?? slot
    const capturedSessionId = captureSlotSessionIdFromLog({
      repoRoot: this.options.repoRoot,
      slot: currentSlot,
    })
    if (capturedSessionId && capturedSessionId !== currentSlot.sessionId) {
      this.state = updateSlotDetails(this.state, currentSlot.taskId, {
        sessionId: capturedSessionId,
      })
      currentSlot = this.state.activeSlots.get(currentSlot.taskId) ?? {
        ...currentSlot,
        sessionId: capturedSessionId,
      }
    }

    let observation: SlotExitTaskObservation | null = options?.preObserved ?? null
    if (
      !observation &&
      signal !== 'DETACHED' &&
      !this.state.operatorStoppedTaskIds.has(slot.taskId) &&
      !this.droppedBoardIds.has(currentSlot.boardId)
    ) {
      observation = await this.fetchTaskObservation(currentSlot.boardId, slot.taskId)
    }
    const boardDropped = this.droppedBoardIds.has(currentSlot.boardId)

    const lastStderrLine = extractLastStderrLine(stderr)
    const resolution = resolveSlotExit(
      this.state,
      {
        slot: currentSlot,
        exitCode,
        ...(signal !== undefined ? { signal } : {}),
        ...(lastStderrLine ? { lastStderrLine } : {}),
        observation,
        ...(boardDropped ? { boardDropped: true } : {}),
        ...(options?.reapedPostHandoff ? { reapedPostHandoff: true } : {}),
        ...(options?.reapedLeaseExpired ? { reapedLeaseExpired: true } : {}),
        ...(options?.observedOwnLease ? { observedOwnLease: true } : {}),
      },
      this.fsmConfig,
      this.now(),
    )

    this.state = resolution.state

    const manifestMeta = deriveExitManifestMeta({
      resolution,
      exitCode,
      ...(signal !== undefined ? { signal } : {}),
      observation,
      ...(options?.reapedPostHandoff ? { reapedPostHandoff: true } : {}),
      ...(options?.reapedLeaseExpired ? { reapedLeaseExpired: true } : {}),
    })
    if (manifestMeta) {
      const finishedManifest = persistFinishedWorkerManifest({
        repoRoot: this.options.repoRoot,
        projectId: this.options.projectId,
        slot: currentSlot,
        endedAt: this.now(),
        exitCode,
        meta: manifestMeta,
      })
      this.options.onRunFinished?.(finishedManifest)
    }

    this.notifyStateChange()

    if (
      resolution.outcome === 'paused' ||
      resolution.outcome === 'circuit_breaker_tripped' ||
      resolution.circuitBreaker?.trippedAt !== undefined
    ) {
      void this.listenerPresence.syncNow()
    }

    if (resolution.statusChange) {
      this.notifyStatus(resolution.statusChange.state, resolution.statusChange.meta)
    }

    const roleLabel = this.formatBoardRoleLabel(
      currentSlot.boardId,
      currentSlot.role,
      currentSlot.boardKey,
    )
    await cleanupAndLogSlotOutcome({
      repoRoot: this.options.repoRoot,
      slot: currentSlot,
      roleLabel,
      resolution,
      exitCode,
      ...(signal !== undefined ? { signal } : {}),
      ...(lastStderrLine ? { lastStderrLine } : {}),
      observation,
      worktreeProvider: this.worktreeProvider,
      log: (message) => this.log(message),
    })

    if (!this.isStopped()) {
      const useRoundRobin =
        resolution.freedGlobalCapacity &&
        (this.watchedBoards.size > 1 ||
          (this.watchedBoards.size === 1 && !this.watchedBoards.has(currentSlot.boardId)))
      if (resolution.outcome === 'observation_unavailable') {
        this.scheduleDeferredDrainTargets(resolution.targetsToDrain, useRoundRobin)
      } else if (useRoundRobin) {
        this.scheduleRoundRobinDrain()
      } else {
        for (const target of resolution.targetsToDrain) {
          this.scheduleDrainBoardRole(target.boardId, target.role)
        }
      }
    }
  }

  private log(message: string): void {
    this.options.onLog?.(message)
  }

  private notifyStateChange(): void {
    this.options.onStateChange?.()
  }

  private notifyStatus(state: Osc7501State, meta?: Osc7501Metadata): void {
    this.options.onStatusChange?.(state, meta)
  }
}
