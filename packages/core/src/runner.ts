import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { buildAgentLaunchSpec, type AgentLaunchSpec } from './agent-clients'
import type { AgentPermissionMode, CustomAgentTemplate, ResolvedRoleRunnerConfig } from './config'
import { subscribeSep3415Events, type SubscribeEventsOptions, type WorkspaceEvent } from './events'
import { buildWorkerLogPath } from './host-spawner'
import { RestApiError, SupersonicRestClient } from './rest-client'
import {
  updateWorkerRunManifest,
  writeWorkerRunManifest,
  type WorkerRunManifest,
  type WorkerRunStatus,
} from './run-manifests'
import {
  DEFAULT_RUNNER_COOLDOWN_MS,
  abortDispatch,
  beginRoleDrain,
  consumePendingRoleRedrain,
  countRoleActiveSlots,
  createInitialRunnerState,
  finishRoleDrain,
  getTrippedCircuitBreakers,
  hasRoleCapacity,
  isTaskClaimable,
  markRunnerActive,
  markRunnerStopped,
  markSlotOperatorStopped,
  resolveSlotExit,
  resumePausedRole,
  tryBeginDispatch,
  updateBoardStatuses,
  updateSlotDetails,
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

export type { RunnerPausedRole, RunnerSlot, TaskCircuitBreakerEntry, WorkerTargetInfo }

const MAX_STDERR_TAIL_BYTES = 16_384
const MAX_STDERR_LINE_LENGTH = 240

export const DEFAULT_OBSERVATION_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000]
export const DEFAULT_OBSERVATION_REDRAIN_DELAY_MS = 5_000

function isTransientObservationError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return false
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return false
  }
  if (err instanceof RestApiError) {
    return err.status >= 500 || err.status === 429 || err.status === 408
  }
  return true
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.resolve(false)
  }
  if (ms <= 0) {
    return Promise.resolve(true)
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function redactStderrSecrets(input: string): string {
  return input
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]')
    .replace(/\b(Authorization\s*:\s*)(?:Bearer\s+)?[^\s,;'"`]+/gi, '$1[REDACTED]')
    .replace(
      /\b((?:supersonic|ss|sk|ghp|gho|ghu|ghs|github_pat|xox[baprs]|AIza)[A-Za-z0-9_-]{8,})\b/g,
      '[REDACTED]',
    )
    .replace(
      /\b([A-Za-z0-9_]*(?:token|api[_-]?key|secret|password|auth(?:orization)?)[A-Za-z0-9_]*\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1[REDACTED]',
    )
}

export function extractLastStderrLine(
  raw: string | null | undefined,
  maxLength = MAX_STDERR_LINE_LENGTH,
): string | undefined {
  if (!raw) {
    return undefined
  }
  const lines = raw.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim()
    if (trimmed) {
      const redacted = redactStderrSecrets(trimmed)
      if (redacted.length <= maxLength) {
        return redacted
      }
      return `${redacted.slice(0, Math.max(1, maxLength - 1))}…`
    }
  }
  return undefined
}

export interface SpawnedAgentExit {
  exitCode: number | null
  signal?: string | null
  stderr?: string | null
}

export interface SpawnedAgentHandle {
  pid?: number
  target?: WorkerTargetInfo
  kill?: (signal?: NodeJS.Signals | number) => void
  waitForExit: () => Promise<SpawnedAgentExit>
}

export type AgentSpawner = (
  spec: AgentLaunchSpec,
) => Promise<SpawnedAgentHandle> | SpawnedAgentHandle

export function defaultAgentSpawner(spec: AgentLaunchSpec): SpawnedAgentHandle {
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: { ...process.env, ...spec.env },
    stdio: ['inherit', 'inherit', 'pipe'],
  })

  let stderrTail = ''
  child.stderr?.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    process.stderr.write(text)
    stderrTail += text
    if (stderrTail.length > MAX_STDERR_TAIL_BYTES) {
      stderrTail = stderrTail.slice(stderrTail.length - MAX_STDERR_TAIL_BYTES)
    }
  })

  return {
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    waitForExit: () =>
      new Promise((resolveExit) => {
        let settled = false
        const finish = (result: SpawnedAgentExit) => {
          if (settled) {
            return
          }
          settled = true
          resolveExit(result)
        }
        child.once('close', (code, sig) => {
          finish({
            exitCode: code,
            signal: sig,
            ...(stderrTail.length > 0 ? { stderr: stderrTail } : {}),
          })
        })
        child.once('error', (err) => {
          const combinedStderr = stderrTail.length > 0 ? stderrTail : err.message
          finish({
            exitCode: 1,
            signal: null,
            ...(combinedStderr ? { stderr: combinedStderr } : {}),
          })
        })
      }),
  }
}

export interface QueueRunnerOptions {
  endpoint: string
  token: string
  projectId: string
  boardId: string
  repoRoot: string
  homeDir?: string
  roles: Record<string, ResolvedRoleRunnerConfig>
  cooldownMs?: number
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
  updateNotice?: string
  waitForIdleOnAbort?: boolean
  onLog?: (message: string) => void
  onStateChange?: () => void
  onRunFinished?: (manifest: WorkerRunManifest) => void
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
  private readonly fsmConfig: RunnerFsmConfig
  private readonly permissions: AgentPermissionMode

  private state: RunnerState = createInitialRunnerState()
  private readonly pendingCompletions = new Set<Promise<void>>()
  private readonly emittedMcpHints = new Set<string>()
  private runSignal?: AbortSignal

  constructor(options: QueueRunnerOptions) {
    this.options = options
    this.client = new SupersonicRestClient({ serverUrl: options.endpoint, token: options.token })
    this.now = options.now ?? (() => Date.now())
    this.worktreeProvider = options.worktreeProvider ?? new GitWorktreeManager({ now: this.now })
    this.spawner = options.spawner ?? defaultAgentSpawner
    this.permissions = options.permissions ?? 'auto'
    this.fsmConfig = {
      roles: options.roles,
      cooldownMs: options.cooldownMs ?? DEFAULT_RUNNER_COOLDOWN_MS,
      ...(options.circuitBreakerMaxNoProgress !== undefined
        ? { circuitBreakerMaxNoProgress: options.circuitBreakerMaxNoProgress }
        : {}),
      ...(options.circuitBreakerMaxDispatchesInWindow !== undefined
        ? { circuitBreakerMaxDispatchesInWindow: options.circuitBreakerMaxDispatchesInWindow }
        : {}),
      ...(options.circuitBreakerWindowMs !== undefined
        ? { circuitBreakerWindowMs: options.circuitBreakerWindowMs }
        : {}),
      ...(options.circuitBreakerBackoffMs !== undefined
        ? { circuitBreakerBackoffMs: options.circuitBreakerBackoffMs }
        : {}),
    }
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
  }

  markWorkerStopped(taskId: string): boolean {
    const result = markSlotOperatorStopped(this.state, taskId)
    this.state = result.state
    return result.marked
  }

  resumeRole(role: string): boolean {
    const result = resumePausedRole(this.state, role)
    this.state = result.state
    if (result.resumed) {
      this.log(`Resumed role "${role}".`)
      this.notifyStateChange()
      this.scheduleDrainRole(role)
    }
    return result.resumed
  }

  async waitForIdle(): Promise<void> {
    while (this.pendingCompletions.size > 0) {
      await Promise.allSettled(this.pendingCompletions)
    }
  }

  private scheduleDrainRole(role: string): void {
    if (!this.options.roles[role] || this.state.pausedRoles.has(role) || this.isStopped()) {
      return
    }
    const task = this.drainRole(role)
      .then(() => undefined)
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        this.log(`Queue drain failed for role "${role}": ${msg}`)
      })
      .finally(() => {
        this.pendingCompletions.delete(task)
      })
    this.pendingCompletions.add(task)
  }

  async drainRole(role: string): Promise<number> {
    if (this.isStopped()) {
      return 0
    }

    const start = beginRoleDrain(this.state, role, this.fsmConfig)
    this.state = start.state
    if (start.action !== 'start') {
      return 0
    }

    const roleConfig = this.options.roles[role]
    let totalLaunched = 0

    try {
      let keepDraining = true
      while (keepDraining) {
        const consumed = consumePendingRoleRedrain(this.state, role)
        this.state = consumed.state

        if (
          !roleConfig ||
          this.state.pausedRoles.has(role) ||
          this.isStopped() ||
          countRoleActiveSlots(this.state, role) >= roleConfig.max_concurrency
        ) {
          break
        }

        totalLaunched += await this.drainClaimableTasks(role)

        keepDraining =
          this.state.pendingRedrainRoles.has(role) &&
          !this.state.pausedRoles.has(role) &&
          !this.isStopped()
      }
    } finally {
      this.state = finishRoleDrain(this.state, role)
    }

    return totalLaunched
  }

  async drainAllRoles(): Promise<number> {
    if (this.isStopped()) {
      return 0
    }
    return await this.drainClaimableTasks()
  }

  async drainClaimableTasks(roleFilter?: string): Promise<number> {
    if (this.isStopped()) {
      return 0
    }

    if (!hasRoleCapacity(this.state, this.fsmConfig, roleFilter)) {
      return 0
    }

    let snapshot
    try {
      snapshot = await this.client.listTasks(this.options.projectId, this.options.boardId, {
        claimableOnly: true,
        ...(roleFilter ? { role: roleFilter } : {}),
        ...(this.runSignal ? { signal: this.runSignal } : {}),
      })
    } catch {
      return 0
    }

    if (this.isStopped()) {
      return 0
    }

    this.state = updateBoardStatuses(this.state, snapshot.board.statuses)

    let launchedCount = 0
    for (const task of snapshot.tasks) {
      if (this.isStopped()) {
        break
      }
      if (!isTaskClaimable(task, snapshot.board.statuses)) {
        continue
      }
      const statusMeta = snapshot.board.statuses[task.status]
      const role = task.role ?? statusMeta?.role ?? undefined
      if (!role || (roleFilter && role !== roleFilter)) {
        continue
      }
      if (!this.options.roles[role]) {
        continue
      }

      try {
        const launched = await this.dispatchClaimableTask({
          taskId: task.id,
          role,
          taskKey: task.key,
          taskTitle: task.title,
          status: task.status,
          ...(task.cursor !== undefined && task.cursor !== null ? { cursor: task.cursor } : {}),
          ...(task.checkpoint ? { checkpoint: task.checkpoint } : {}),
        })
        if (launched) {
          launchedCount += 1
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        this.log(`Skipping ${task.key}: failed to launch (${msg})`)
      }
    }

    return launchedCount
  }

  async handleWorkspaceEvent(event: WorkspaceEvent): Promise<boolean> {
    if (this.isStopped()) {
      return false
    }
    const payload = event.payload
    const eventBoardId = typeof payload['board_id'] === 'string' ? payload['board_id'] : undefined
    if (eventBoardId && eventBoardId !== this.options.boardId) {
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
    if (eventBoardId && eventBoardId !== this.options.boardId) {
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

    return await this.dispatchClaimableTask({
      taskId,
      role,
      taskKey,
      taskTitle,
      ...(status ? { status } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
      ...(checkpoint ? { checkpoint } : {}),
    })
  }

  private async dispatchClaimableTask(candidate: {
    taskId: string
    role: string
    taskKey: string
    taskTitle: string
    status?: string
    cursor?: number | string | null
    checkpoint?: string | null
  }): Promise<boolean> {
    if (this.isStopped()) {
      return false
    }
    const { taskId, role, taskKey, taskTitle, status, cursor, checkpoint } = candidate
    const runId = randomUUID()
    const currentTime = this.now()

    const decision = tryBeginDispatch(
      this.state,
      {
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
      return false
    }

    const roleConfig = this.options.roles[role]
    if (!roleConfig) {
      this.state = abortDispatch(this.state, taskId)
      return false
    }

    let slot = decision.slot
    let spawned: SpawnedAgentHandle
    try {
      const worktree = await this.worktreeProvider.ensureWorktree({
        repoRoot: this.options.repoRoot,
        taskKey,
        inPlace: !roleConfig.worktree,
        ...(this.options.worktreeBootstrap
          ? { bootstrapCommand: this.options.worktreeBootstrap }
          : {}),
      })
      if (worktree.notice) {
        this.log(`${taskKey}: ${worktree.notice}`)
      }
      if (this.isStopped()) {
        this.state = abortDispatch(this.state, taskId)
        this.notifyStateChange()
        return false
      }
      this.state = updateSlotDetails(this.state, taskId, {
        worktreePath: worktree.path,
        inPlace: worktree.inPlace,
      })
      slot = this.state.activeSlots.get(taskId) ?? {
        ...slot,
        worktreePath: worktree.path,
        inPlace: worktree.inPlace,
      }

      const launchSpec = buildAgentLaunchSpec({
        agent: roleConfig.agent,
        permissions: this.permissions,
        task: {
          projectId: this.options.projectId,
          boardId: this.options.boardId,
          taskId,
          taskKey,
          taskTitle,
          role,
          runId,
          worktreePath: worktree.path,
          ...(checkpoint ? { checkpoint } : {}),
        },
        ...(this.options.homeDir ? { homeDir: this.options.homeDir } : {}),
        workspaceDir: this.options.repoRoot,
        ...(this.options.customTemplates ? { customTemplates: this.options.customTemplates } : {}),
      })

      if (launchSpec.mcpSetupHint && !this.emittedMcpHints.has(roleConfig.agent)) {
        this.emittedMcpHints.add(roleConfig.agent)
        this.log(`Hint: ${launchSpec.mcpSetupHint}`)
      }

      this.notifyStatus('working', { taskKey, role, runId })
      spawned = await this.spawner(launchSpec)
    } catch (err) {
      this.state = abortDispatch(this.state, taskId)
      this.notifyStateChange()
      throw err
    }

    const target = spawned.target
      ? spawned.pid !== undefined && spawned.target.pid === undefined
        ? { ...spawned.target, pid: spawned.pid }
        : spawned.target
      : undefined
    if (target) {
      this.state = updateSlotDetails(this.state, taskId, { target })
    }
    slot = this.state.activeSlots.get(taskId) ?? {
      ...slot,
      ...(target ? { target } : {}),
    }

    this.log(
      `Dispatched ${taskKey} (${role} · ${roleConfig.agent})${slot.target ? ` → ${slot.target.host}:${slot.target.target}` : ''}.`,
    )
    if (existsSync(this.options.repoRoot)) {
      try {
        const logPath =
          slot.target?.logPath ??
          slot.target?.target ??
          buildWorkerLogPath(this.options.repoRoot, taskKey, runId)
        writeWorkerRunManifest(this.options.repoRoot, {
          runId,
          pid: spawned.pid ?? slot.target?.pid ?? null,
          taskId,
          taskKey,
          role,
          agent: roleConfig.agent,
          worktreePath: slot.worktreePath,
          logPath,
          startedAt: slot.startedAt,
          endedAt: null,
          exitCode: null,
          status: 'running',
          launchMode: 'runner',
          summary: null,
          projectId: this.options.projectId,
          boardId: this.options.boardId,
          ...(slot.dispatchedStatus ? { preLaunchStatus: slot.dispatchedStatus } : {}),
          preLaunchCheckpoint: checkpoint ?? null,
        })
      } catch {
        // Best-effort manifest persistence
      }
    }
    this.notifyStateChange()
    const completion = this.monitorSlot(slot, spawned).finally(() => {
      this.pendingCompletions.delete(completion)
    })
    this.pendingCompletions.add(completion)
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
    try {
      const subResult = await subscribeSep3415Events({
        ...this.options.eventStreamOptions,
        endpoint: this.options.endpoint,
        token: this.options.token,
        events: ['task.claimable', 'board.updated', 'task.human_gated'],
        arguments: {
          project_id: this.options.projectId,
          board_id: this.options.boardId,
        },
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
          await this.drainAllRoles()
        },
        onFallbackTick: async () => {
          if (this.isStopped()) {
            return
          }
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
      delete this.runSignal
    }
  }

  private scheduleDeferredDrainRoles(roles: readonly string[]): void {
    const eligibleRoles = roles.filter(
      (role) => Boolean(this.options.roles[role]) && !this.state.pausedRoles.has(role),
    )
    if (eligibleRoles.length === 0 || this.isStopped()) {
      return
    }
    const delayMs = this.options.observationRedrainDelayMs ?? DEFAULT_OBSERVATION_REDRAIN_DELAY_MS
    if (delayMs <= 0) {
      for (const role of eligibleRoles) {
        this.scheduleDrainRole(role)
      }
      return
    }
    const deferred = sleepWithAbort(delayMs, this.runSignal)
      .then((completed) => {
        if (!completed || this.isStopped()) {
          return
        }
        for (const role of eligibleRoles) {
          this.scheduleDrainRole(role)
        }
      })
      .finally(() => {
        this.pendingCompletions.delete(deferred)
      })
    this.pendingCompletions.add(deferred)
  }

  private async fetchTaskObservation(taskId: string): Promise<SlotExitTaskObservation | null> {
    const retryDelays = this.options.observationRetryDelaysMs ?? DEFAULT_OBSERVATION_RETRY_DELAYS_MS
    const observationSignal = this.options.waitForIdleOnAbort === false ? undefined : this.runSignal

    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      if (observationSignal?.aborted) {
        return null
      }
      try {
        const detail = await this.client.readTask(
          this.options.projectId,
          this.options.boardId,
          taskId,
          observationSignal ? { signal: observationSignal } : undefined,
        )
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
      } catch (err) {
        if (!isTransientObservationError(err, observationSignal) || attempt >= retryDelays.length) {
          return null
        }
        const delayMs = retryDelays[attempt] ?? 0
        const slept = await sleepWithAbort(delayMs, observationSignal)
        if (!slept) {
          return null
        }
      }
    }

    return null
  }

  private async monitorSlot(slot: RunnerSlot, handle: SpawnedAgentHandle): Promise<void> {
    const exit = await handle.waitForExit()
    await this.finalizeSlotExit(slot, exit)
  }

  private async finalizeSlotExit(slot: RunnerSlot, exit: SpawnedAgentExit): Promise<void> {
    const { exitCode, signal, stderr } = exit
    const currentSlot = this.state.activeSlots.get(slot.taskId) ?? slot

    let observation: SlotExitTaskObservation | null = null
    if (signal !== 'DETACHED' && !this.state.operatorStoppedTaskIds.has(slot.taskId)) {
      observation = await this.fetchTaskObservation(slot.taskId)
    }

    const lastStderrLine = extractLastStderrLine(stderr)
    const resolution = resolveSlotExit(
      this.state,
      {
        slot: currentSlot,
        exitCode,
        ...(signal !== undefined ? { signal } : {}),
        ...(lastStderrLine ? { lastStderrLine } : {}),
        observation,
      },
      this.fsmConfig,
      this.now(),
    )

    this.state = resolution.state

    if (resolution.outcome !== 'detached') {
      const endedAt = this.now()
      let manifestStatus: Exclude<WorkerRunStatus, 'running'>
      let manifestSummary: string
      switch (resolution.outcome) {
        case 'handoff':
          manifestStatus = 'completed'
          manifestSummary =
            exitCode !== 0
              ? `Handed off${observation?.status ? ` (${observation.status})` : ''} (exited with ${exitCode === null ? (signal ?? 'unknown') : `code ${String(exitCode)}`})`
              : `Handed off${observation?.status ? ` (${observation.status})` : ''}`
          break
        case 'observation_unavailable':
          manifestStatus = 'needs_attention'
          manifestSummary = 'Exited cleanly; post-exit task observation failed after retries'
          break
        case 'task_locked':
          manifestStatus = 'completed'
          manifestSummary = 'Already claimed by another worker'
          break
        case 'operator_stopped':
          manifestStatus = 'stopped'
          manifestSummary = 'Stopped by operator'
          break
        case 'paused':
          manifestStatus =
            resolution.pausedRole?.reason === 'crash_without_handoff' ? 'failed' : 'needs_attention'
          manifestSummary =
            resolution.pausedRole?.reason === 'crash_without_handoff'
              ? `Exited with code ${exitCode === null ? (signal ?? 'unknown') : String(exitCode)}`
              : resolution.pausedRole?.reason === 'blocked'
                ? 'Blocked'
                : 'Exited without handoff'
          break
        case 'task_blocked':
          manifestStatus = 'needs_attention'
          manifestSummary = 'Blocked by prerequisites'
          break
        case 'no_progress':
          manifestStatus = 'needs_attention'
          manifestSummary = `Exited without claiming (${resolution.taskStatus ?? 'claimable'})`
          break
        case 'circuit_breaker_tripped':
          manifestStatus = 'needs_attention'
          manifestSummary = 'Circuit breaker tripped (no progress)'
          break
      }

      const logPath =
        currentSlot.target?.logPath ??
        currentSlot.target?.target ??
        buildWorkerLogPath(this.options.repoRoot, currentSlot.taskKey, currentSlot.runId)

      let finishedManifest: WorkerRunManifest | null = null
      if (existsSync(this.options.repoRoot)) {
        try {
          finishedManifest = updateWorkerRunManifest(
            this.options.repoRoot,
            {
              taskKey: currentSlot.taskKey,
              runId: currentSlot.runId,
              logPath,
            },
            {
              endedAt,
              exitCode,
              status: manifestStatus,
              summary: manifestSummary,
            },
          )
        } catch {
          // Best-effort manifest update
        }
      }
      if (!finishedManifest) {
        finishedManifest = {
          runId: currentSlot.runId,
          pid: currentSlot.target?.pid ?? null,
          taskId: currentSlot.taskId,
          taskKey: currentSlot.taskKey,
          role: currentSlot.role,
          agent: currentSlot.agent,
          worktreePath: currentSlot.worktreePath,
          logPath,
          startedAt: currentSlot.startedAt,
          endedAt,
          exitCode,
          status: manifestStatus,
          launchMode: 'runner',
          summary: manifestSummary,
          projectId: this.options.projectId,
          boardId: this.options.boardId,
        }
      }
      this.options.onRunFinished?.(finishedManifest)
    }

    this.notifyStateChange()

    if (resolution.statusChange) {
      this.notifyStatus(resolution.statusChange.state, resolution.statusChange.meta)
    }

    switch (resolution.outcome) {
      case 'detached':
        break
      case 'operator_stopped':
        this.log(
          `Stopped worker for ${currentSlot.taskKey} (operator request); preserved worktree at ${currentSlot.worktreePath}.`,
        )
        break
      case 'paused': {
        const reason = resolution.pausedRole?.reason ?? 'exit_without_handoff'
        const exitDetail =
          reason === 'crash_without_handoff'
            ? `, exit=${exitCode === null ? (signal ?? 'unknown') : String(exitCode)}`
            : ''
        const stderrDetail = lastStderrLine ? ` · stderr: ${lastStderrLine}` : ''
        this.log(
          `Paused role "${currentSlot.role}" (${reason}${exitDetail}) for ${currentSlot.taskKey}${stderrDetail}; preserved worktree at ${currentSlot.worktreePath}.`,
        )
        break
      }
      case 'observation_unavailable': {
        this.log(
          resolution.warning ??
            `Warning: could not verify post-exit task state for ${currentSlot.taskKey} (${currentSlot.role}) after retries; released slot without pausing role and preserved worktree at ${currentSlot.worktreePath}.`,
        )
        break
      }
      case 'task_locked': {
        const removal = await this.worktreeProvider.removeWorktree(currentSlot.worktreePath, {
          repoRoot: this.options.repoRoot,
          inPlace: currentSlot.inPlace,
        })
        this.log(
          `Task ${currentSlot.taskKey} already claimed by another worker${resolution.otherLeaseRun ? ` (${resolution.otherLeaseRun})` : ''}; cleaned up slot without pausing "${currentSlot.role}"${removal.removed ? ' and removed clean worktree' : ''}.`,
        )
        break
      }
      case 'task_blocked': {
        const removal = await this.worktreeProvider.removeWorktree(currentSlot.worktreePath, {
          repoRoot: this.options.repoRoot,
          inPlace: currentSlot.inPlace,
        })
        const worktreeNote = removal.removed
          ? 'removed clean worktree'
          : `preserved worktree (${removal.reason ?? 'preserved'})`
        this.log(
          `Worker for ${currentSlot.taskKey} exited without claiming (task blocked by prerequisites: ${(resolution.blockers ?? []).join(', ')}); ${worktreeNote}.`,
        )
        break
      }
      case 'no_progress': {
        const removal = await this.worktreeProvider.removeWorktree(currentSlot.worktreePath, {
          repoRoot: this.options.repoRoot,
          inPlace: currentSlot.inPlace,
        })
        const worktreeNote = removal.removed
          ? 'removed clean worktree'
          : `preserved worktree (${removal.reason ?? 'preserved'})`
        this.log(
          `Worker for ${currentSlot.taskKey} exited without claiming or handing off (still unclaimed in "${resolution.taskStatus ?? 'claimable'}" for "${currentSlot.role}"); ${worktreeNote}.`,
        )
        break
      }
      case 'circuit_breaker_tripped': {
        const removal = await this.worktreeProvider.removeWorktree(currentSlot.worktreePath, {
          repoRoot: this.options.repoRoot,
          inPlace: currentSlot.inPlace,
        })
        const worktreeNote = removal.removed
          ? 'removed clean worktree'
          : `preserved worktree (${removal.reason ?? 'preserved'})`
        this.log(
          `${resolution.warning ?? `Warning: circuit breaker tripped for ${currentSlot.taskKey} (${currentSlot.role}).`} (${worktreeNote}).`,
        )
        break
      }
      case 'handoff': {
        if (resolution.warning) {
          this.log(resolution.warning)
        }
        const removal = await this.worktreeProvider.removeWorktree(currentSlot.worktreePath, {
          repoRoot: this.options.repoRoot,
          inPlace: currentSlot.inPlace,
        })
        if (removal.removed) {
          this.log(`Removed clean worktree for ${currentSlot.taskKey} after handoff.`)
        } else {
          this.log(
            `Preserved worktree for ${currentSlot.taskKey} (${removal.reason ?? 'preserved'}) after handoff.`,
          )
        }
        break
      }
    }

    if (!this.isStopped()) {
      if (resolution.outcome === 'observation_unavailable') {
        this.scheduleDeferredDrainRoles(resolution.rolesToDrain)
      } else {
        for (const role of resolution.rolesToDrain) {
          this.scheduleDrainRole(role)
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
