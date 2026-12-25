import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { buildAgentLaunchSpec, type AgentLaunchSpec } from './agent-clients'
import type { AgentPermissionMode, CustomAgentTemplate, ResolvedRoleRunnerConfig } from './config'
import {
  subscribeSep3415Events,
  type EventFilterArguments,
  type SubscribeEventsOptions,
  type WorkspaceEvent,
} from './events'
import { buildWorkerLogPath, stopWorkerTarget } from './host-spawner'
import type { BoardSnapshot } from './mcp-client'
import { RestApiError, SupersonicRestClient } from './rest-client'
import {
  updateWorkerRunManifest,
  writeWorkerRunManifest,
  type WorkerRunManifest,
  type WorkerRunStatus,
} from './run-manifests'
import {
  DEFAULT_LEASE_EXPIRED_GRACE_MS,
  DEFAULT_POST_HANDOFF_GRACE_MS,
  DEFAULT_RUNNER_COOLDOWN_MS,
  abortDispatch,
  beginRoleDrain,
  boardRoleKey,
  classifyActiveSlotObservation,
  consumePendingRoleRedrain,
  countBoardRoleActiveSlots,
  createInitialRunnerState,
  dropBoardFromState,
  finishRoleDrain,
  getRoundRobinBoardOrder,
  getTrippedCircuitBreakers,
  hasGlobalCapacity,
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
  type ActiveSlotObservationKind,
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

export type {
  BoardRoleTarget,
  RunnerPausedRole,
  RunnerSlot,
  TaskCircuitBreakerEntry,
  WorkerTargetInfo,
}

const MAX_STDERR_TAIL_BYTES = 16_384
const MAX_STDERR_LINE_LENGTH = 240

export const DEFAULT_OBSERVATION_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000]
export const DEFAULT_OBSERVATION_REDRAIN_DELAY_MS = 5_000
export const DEFAULT_POST_HANDOFF_POLL_MS = 15_000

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
  pendingReapKind?: Exclude<ActiveSlotObservationKind, 'active'>
  confirmedObservation?: SlotExitTaskObservation
}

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

function isBoardUnavailableError(err: unknown): boolean {
  if (!(err instanceof RestApiError)) {
    return false
  }
  const code = err.code.toLowerCase()
  if (code === 'board_archived' || code === 'board_not_found') {
    return true
  }
  if (err.status === 404) {
    return true
  }
  if (err.status === 409 && /board.*archived|archived.*board/i.test(`${err.code} ${err.message}`)) {
    return true
  }
  return false
}

function isBoardRemovedEvent(event: WorkspaceEvent): boolean {
  if (event.event !== 'board.updated') {
    return false
  }
  if (event.payload['archived'] === true) {
    return true
  }
  const action =
    typeof event.payload['action'] === 'string' ? event.payload['action'].trim().toLowerCase() : ''
  return (
    action === 'board.archived' ||
    action === 'board.deleted' ||
    action === 'board_archived' ||
    action === 'board_deleted' ||
    action === 'archived' ||
    action === 'deleted'
  )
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
    kill: (signal: NodeJS.Signals | number = 'SIGTERM') => {
      try {
        child.kill(signal)
      } catch {
        // Ignore ESRCH or already-exited child
      }
    },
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

export interface WatchedBoardRunnerConfig {
  boardId: string
  boardKey?: string
  boardName?: string
  roles: Record<string, ResolvedRoleRunnerConfig>
}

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
  cooldownMs?: number
  postHandoffGraceMs?: number
  leaseExpiredGraceMs?: number
  postHandoffPollMs?: number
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
  private readonly permissions: AgentPermissionMode
  private readonly watchedBoards = new Map<string, WatchedBoardRunnerConfig>()
  private readonly droppedBoardIds = new Set<string>()
  private readonly initialBoardCount: number

  private fsmConfig: RunnerFsmConfig
  private state: RunnerState = createInitialRunnerState()
  private readonly pendingCompletions = new Set<Promise<void>>()
  private readonly slotMonitors = new Map<string, ActiveSlotMonitor>()
  private readonly emittedMcpHints = new Set<string>()
  private postHandoffPollTimer?: ReturnType<typeof setInterval>
  private roundRobinDrainInFlight = false
  private pendingRoundRobinRedrain = false
  private runSignal?: AbortSignal

  constructor(options: QueueRunnerOptions) {
    this.options = options
    this.client = new SupersonicRestClient({ serverUrl: options.endpoint, token: options.token })
    this.now = options.now ?? (() => Date.now())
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
  }

  private buildFsmConfig(): RunnerFsmConfig {
    const boards: Record<string, Record<string, ResolvedRoleRunnerConfig>> = {}
    for (const [bId, cfg] of this.watchedBoards) {
      boards[bId] = cfg.roles
    }
    const soleBoardId =
      this.watchedBoards.size === 1 ? [...this.watchedBoards.keys()][0] : undefined
    return {
      boards,
      ...(soleBoardId ? { defaultBoardId: soleBoardId } : {}),
      ...(this.options.globalMaxConcurrency !== undefined
        ? { globalMaxConcurrency: this.options.globalMaxConcurrency }
        : {}),
      cooldownMs: this.options.cooldownMs ?? DEFAULT_RUNNER_COOLDOWN_MS,
      ...(this.options.circuitBreakerMaxNoProgress !== undefined
        ? { circuitBreakerMaxNoProgress: this.options.circuitBreakerMaxNoProgress }
        : {}),
      ...(this.options.circuitBreakerMaxDispatchesInWindow !== undefined
        ? { circuitBreakerMaxDispatchesInWindow: this.options.circuitBreakerMaxDispatchesInWindow }
        : {}),
      ...(this.options.circuitBreakerWindowMs !== undefined
        ? { circuitBreakerWindowMs: this.options.circuitBreakerWindowMs }
        : {}),
      ...(this.options.circuitBreakerBackoffMs !== undefined
        ? { circuitBreakerBackoffMs: this.options.circuitBreakerBackoffMs }
        : {}),
    }
  }

  private formatBoardLabel(boardId: string): string {
    const cfg = this.watchedBoards.get(boardId)
    if (cfg?.boardKey && cfg.boardName) {
      return `${cfg.boardKey} (${cfg.boardName})`
    }
    return cfg?.boardKey ?? cfg?.boardName ?? boardId
  }

  private formatBoardRoleLabel(boardId: string, role: string, fallbackBoardKey?: string): string {
    if (this.initialBoardCount <= 1 && this.watchedBoards.size <= 1) {
      return role
    }
    const cfg = this.watchedBoards.get(boardId)
    const prefix = cfg?.boardKey ?? fallbackBoardKey ?? cfg?.boardName ?? boardId.slice(0, 8)
    return `${prefix} · ${role}`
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
    this.clearPostHandoffTimers()
  }

  markWorkerStopped(taskId: string): boolean {
    this.cancelSlotReapTimer(taskId)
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
    for (const monitor of this.slotMonitors.values()) {
      if (monitor.boardId === boardId) {
        this.cancelSlotReapTimer(monitor.taskId)
      }
    }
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
      .finally(() => {
        this.pendingCompletions.delete(task)
      })
    this.pendingCompletions.add(task)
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
      .finally(() => {
        this.pendingCompletions.delete(task)
      })
    this.pendingCompletions.add(task)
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
    if (this.isStopped() || this.watchedBoards.size === 0) {
      return 0
    }

    if (boardIdFilter) {
      if (!this.watchedBoards.has(boardIdFilter)) {
        return 0
      }
      return await this.drainBoardClaimableTasks(boardIdFilter, roleFilter)
    }

    if (this.watchedBoards.size === 1) {
      const soleBoardId = [...this.watchedBoards.keys()][0]!
      return await this.drainBoardClaimableTasks(soleBoardId, roleFilter)
    }

    if (!hasRoleCapacity(this.state, this.fsmConfig, roleFilter)) {
      return 0
    }

    // No global concurrency cap: each watched board has independent capacity.
    // Still iterate in round-robin order for fairness.
    if (this.fsmConfig.globalMaxConcurrency === undefined) {
      const order = getRoundRobinBoardOrder(
        [...this.watchedBoards.keys()],
        this.state.roundRobinCursor,
      )
      let totalLaunched = 0
      for (const bId of order) {
        if (this.isStopped()) {
          break
        }
        if (!this.watchedBoards.has(bId)) {
          continue
        }
        totalLaunched += await this.drainBoardClaimableTasks(bId, roleFilter)
      }
      return totalLaunched
    }

    // Global concurrency cap is active: dispatch at most 1 task per board per pass
    // rotating from roundRobinCursor so no busy board can starve others.
    const snapshotCache = new Map<string, BoardSnapshot | null>()
    let totalLaunched = 0

    while (!this.isStopped() && hasGlobalCapacity(this.state, this.fsmConfig)) {
      let launchedInPass = 0
      const order = getRoundRobinBoardOrder(
        [...this.watchedBoards.keys()],
        this.state.roundRobinCursor,
      )

      for (const bId of order) {
        if (this.isStopped() || !hasGlobalCapacity(this.state, this.fsmConfig)) {
          break
        }
        if (!this.watchedBoards.has(bId)) {
          continue
        }
        if (!hasRoleCapacity(this.state, this.fsmConfig, roleFilter, bId)) {
          continue
        }

        let snapshot = snapshotCache.get(bId)
        if (snapshot === undefined) {
          snapshot = await this.fetchClaimableSnapshotForBoard(bId, roleFilter)
          snapshotCache.set(bId, snapshot)
        }
        if (!snapshot || !this.watchedBoards.has(bId)) {
          continue
        }

        const launched = await this.dispatchFromSnapshot(bId, snapshot, roleFilter, 1)
        if (launched > 0) {
          launchedInPass += launched
          totalLaunched += launched
        }
      }

      if (launchedInPass === 0) {
        break
      }
    }

    return totalLaunched
  }

  private async fetchClaimableSnapshotForBoard(
    boardId: string,
    roleFilter?: string,
  ): Promise<BoardSnapshot | null> {
    if (this.isStopped() || !this.watchedBoards.has(boardId)) {
      return null
    }
    let snapshot: BoardSnapshot
    try {
      snapshot = await this.client.listTasks(this.options.projectId, boardId, {
        claimableOnly: true,
        ...(roleFilter ? { role: roleFilter } : {}),
        ...(this.runSignal ? { signal: this.runSignal } : {}),
      })
    } catch (err) {
      if (isBoardUnavailableError(err)) {
        const reason = err instanceof RestApiError ? err.code : 'board_unavailable'
        this.dropWatchedBoard(boardId, reason)
      }
      return null
    }

    if (this.isStopped()) {
      return null
    }

    if (snapshot.board.archived === true) {
      this.dropWatchedBoard(boardId, 'board_archived')
      return null
    }

    const existing = this.watchedBoards.get(boardId)
    if (existing) {
      if (!existing.boardKey && snapshot.board.key) {
        existing.boardKey = snapshot.board.key
      }
      if (!existing.boardName && snapshot.board.name) {
        existing.boardName = snapshot.board.name
      }
    }

    this.state = updateBoardStatuses(this.state, snapshot.board.statuses, boardId)
    return snapshot
  }

  private async dispatchFromSnapshot(
    boardId: string,
    snapshot: BoardSnapshot,
    roleFilter?: string,
    maxToLaunch = Number.POSITIVE_INFINITY,
  ): Promise<number> {
    const boardCfg = this.watchedBoards.get(boardId)
    if (!boardCfg) {
      return 0
    }

    let launchedCount = 0
    for (const task of snapshot.tasks) {
      if (
        this.isStopped() ||
        launchedCount >= maxToLaunch ||
        !hasGlobalCapacity(this.state, this.fsmConfig)
      ) {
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
      if (!boardCfg.roles[role]) {
        continue
      }

      try {
        const launched = await this.dispatchClaimableTask({
          boardId,
          ...(boardCfg.boardKey ? { boardKey: boardCfg.boardKey } : {}),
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

  private async drainBoardClaimableTasks(boardId: string, roleFilter?: string): Promise<number> {
    if (this.isStopped() || !this.watchedBoards.has(boardId)) {
      return 0
    }
    if (!hasRoleCapacity(this.state, this.fsmConfig, roleFilter, boardId)) {
      return 0
    }

    const snapshot = await this.fetchClaimableSnapshotForBoard(boardId, roleFilter)
    if (!snapshot) {
      return 0
    }

    return await this.dispatchFromSnapshot(boardId, snapshot, roleFilter)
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
          this.schedulePostHandoffCheck(taskId)
        }
      } else {
        this.checkActiveSlotsPostHandoff(targetBoardId)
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
        this.schedulePostHandoffCheck(taskId)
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
      this.schedulePostHandoffCheck(taskId)
    }
    return dispatched
  }

  private async dispatchClaimableTask(candidate: {
    boardId: string
    boardKey?: string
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
        ...(roleConfig.model ? { model: roleConfig.model } : {}),
        permissions: this.permissions,
        task: {
          projectId: this.options.projectId,
          boardId,
          taskId,
          taskKey,
          taskTitle,
          role,
          runId,
          worktreePath: worktree.path,
          inPlace: worktree.inPlace,
          ...(checkpoint ? { checkpoint } : {}),
        },
        ...(this.options.homeDir ? { homeDir: this.options.homeDir } : {}),
        workspaceDir: this.options.repoRoot,
        ...(this.options.customTemplates ? { customTemplates: this.options.customTemplates } : {}),
      })

      if (launchSpec.sessionId) {
        this.state = updateSlotDetails(this.state, taskId, {
          sessionId: launchSpec.sessionId,
        })
        slot = this.state.activeSlots.get(taskId) ?? {
          ...slot,
          sessionId: launchSpec.sessionId,
        }
      }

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

    const roleLabel = this.formatBoardRoleLabel(boardId, role)
    const agentLabel = roleConfig.model
      ? `${roleConfig.agent} · ${roleConfig.model}`
      : roleConfig.agent
    this.log(
      `Dispatched ${taskKey} (${roleLabel} · ${agentLabel})${slot.target ? ` → ${slot.target.host}:${slot.target.target}` : ''}.`,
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
          boardId,
          ...(slot.dispatchedStatus ? { preLaunchStatus: slot.dispatchedStatus } : {}),
          preLaunchCheckpoint: checkpoint ?? null,
          ...(slot.sessionId ? { sessionId: slot.sessionId } : {}),
          inPlace: slot.inPlace,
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

    const watchedIds = [...this.watchedBoards.keys()]
    const eventArguments: EventFilterArguments =
      watchedIds.length === 1
        ? { project_id: this.options.projectId, board_id: watchedIds[0]! }
        : { project_id: this.options.projectId }

    try {
      const subResult = await subscribeSep3415Events({
        ...this.options.eventStreamOptions,
        endpoint: this.options.endpoint,
        token: this.options.token,
        events: ['task.claimable', 'board.updated', 'task.human_gated'],
        arguments: eventArguments,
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
          this.checkActiveSlotsPostHandoff()
          await this.drainAllRoles()
        },
        onFallbackTick: async () => {
          if (this.isStopped()) {
            return
          }
          this.checkActiveSlotsPostHandoff()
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
    const deferred = sleepWithAbort(delayMs, this.runSignal)
      .then((completed) => {
        if (!completed || this.isStopped()) {
          return
        }
        triggerDrains()
      })
      .finally(() => {
        this.pendingCompletions.delete(deferred)
      })
    this.pendingCompletions.add(deferred)
  }

  private async fetchTaskObservation(
    boardId: string,
    taskId: string,
  ): Promise<SlotExitTaskObservation | null> {
    const retryDelays = this.options.observationRetryDelaysMs ?? DEFAULT_OBSERVATION_RETRY_DELAYS_MS
    const observationSignal = this.options.waitForIdleOnAbort === false ? undefined : this.runSignal

    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      if (observationSignal?.aborted) {
        return null
      }
      try {
        const detail = await this.client.readTask(
          this.options.projectId,
          boardId,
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
        if (isBoardUnavailableError(err)) {
          const reason = err instanceof RestApiError ? err.code : 'board_unavailable'
          this.dropWatchedBoard(boardId, reason)
          return null
        }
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

  private async fetchSingleTaskObservation(
    boardId: string,
    taskId: string,
  ): Promise<SlotExitTaskObservation | null> {
    const observationSignal = this.options.waitForIdleOnAbort === false ? undefined : this.runSignal
    if (observationSignal?.aborted) {
      return null
    }
    try {
      const detail = await this.client.readTask(
        this.options.projectId,
        boardId,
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
      if (isBoardUnavailableError(err)) {
        const reason = err instanceof RestApiError ? err.code : 'board_unavailable'
        this.dropWatchedBoard(boardId, reason)
      }
      return null
    }
  }

  private ensurePostHandoffPollTimer(): void {
    if (this.postHandoffPollTimer || this.isStopped() || this.slotMonitors.size === 0) {
      return
    }
    const pollMs = this.options.postHandoffPollMs ?? DEFAULT_POST_HANDOFF_POLL_MS
    if (pollMs <= 0) {
      return
    }
    this.postHandoffPollTimer = setInterval(() => {
      if (this.isStopped() || this.slotMonitors.size === 0) {
        this.stopPostHandoffPollTimer()
        return
      }
      this.checkActiveSlotsPostHandoff()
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

  private cancelSlotReapTimer(taskId: string): void {
    const monitor = this.slotMonitors.get(taskId)
    if (monitor?.reapGraceTimer) {
      clearTimeout(monitor.reapGraceTimer)
      delete monitor.reapGraceTimer
    }
  }

  private clearPostHandoffTimers(): void {
    this.stopPostHandoffPollTimer()
    for (const monitor of this.slotMonitors.values()) {
      if (monitor.reapGraceTimer) {
        clearTimeout(monitor.reapGraceTimer)
        delete monitor.reapGraceTimer
      }
    }
  }

  private checkActiveSlotsPostHandoff(boardIdFilter?: string): void {
    if (this.isStopped()) {
      return
    }
    for (const monitor of this.slotMonitors.values()) {
      if (boardIdFilter && monitor.boardId !== boardIdFilter) {
        continue
      }
      if (!monitor.settled && !monitor.reaped && !monitor.reapGraceTimer) {
        this.schedulePostHandoffCheck(monitor.taskId)
      }
    }
  }

  private schedulePostHandoffCheck(taskId: string): void {
    if (this.isStopped()) {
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
    const check = this.runPostHandoffCheck(monitor)
      .catch(() => undefined)
      .finally(() => {
        this.pendingCompletions.delete(check)
      })
    this.pendingCompletions.add(check)
  }

  private async runPostHandoffCheck(monitor: ActiveSlotMonitor): Promise<void> {
    if (monitor.settled || monitor.reaped || monitor.reapGraceTimer || this.isStopped()) {
      return
    }
    const slot = this.state.activeSlots.get(monitor.taskId)
    if (
      !slot ||
      slot.runId !== monitor.runId ||
      this.state.operatorStoppedTaskIds.has(monitor.taskId) ||
      this.droppedBoardIds.has(slot.boardId)
    ) {
      return
    }

    monitor.checkInFlight = true
    let observation: SlotExitTaskObservation | null = null
    try {
      observation = await this.fetchSingleTaskObservation(slot.boardId, slot.taskId)
    } finally {
      monitor.checkInFlight = false
    }

    if (monitor.settled || monitor.reaped || monitor.reapGraceTimer || this.isStopped()) {
      return
    }
    const currentSlot = this.state.activeSlots.get(monitor.taskId)
    if (
      !currentSlot ||
      currentSlot.runId !== monitor.runId ||
      this.state.operatorStoppedTaskIds.has(monitor.taskId) ||
      this.droppedBoardIds.has(currentSlot.boardId)
    ) {
      return
    }

    if (observation) {
      if (observation.leaseRun === currentSlot.runId) {
        monitor.observedOwnLease = true
      }
      if (observation.boardStatuses) {
        this.state = updateBoardStatuses(this.state, observation.boardStatuses, currentSlot.boardId)
      }
      const boardStatuses =
        observation.boardStatuses ??
        this.state.lastBoardStatusesByBoard.get(currentSlot.boardId) ??
        this.state.lastBoardStatuses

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
        this.armPostHandoffReapTimer(monitor, classification)
        return
      }
    }

    if (monitor.pendingRecheck) {
      monitor.pendingRecheck = false
      await this.runPostHandoffCheck(monitor)
    }
  }

  private armPostHandoffReapTimer(
    monitor: ActiveSlotMonitor,
    reapKind: Exclude<ActiveSlotObservationKind, 'active'>,
  ): void {
    if (monitor.settled || monitor.reaped || monitor.reapGraceTimer || this.isStopped()) {
      return
    }
    const postHandoffGraceMs = Math.max(
      0,
      this.options.postHandoffGraceMs ?? DEFAULT_POST_HANDOFF_GRACE_MS,
    )
    const graceMs =
      reapKind === 'lease_expired'
        ? Math.max(
            0,
            this.options.leaseExpiredGraceMs ??
              Math.min(postHandoffGraceMs, DEFAULT_LEASE_EXPIRED_GRACE_MS),
          )
        : postHandoffGraceMs
    const timer = setTimeout(() => {
      delete monitor.reapGraceTimer
      const reapTask = this.reapLingeringPostHandoffSlot(monitor, reapKind)
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err)
          this.log(
            `${reapKind === 'lease_expired' ? 'Lease-expired' : 'Post-handoff'} reap failed for ${monitor.taskId}: ${msg}`,
          )
        })
        .finally(() => {
          this.pendingCompletions.delete(reapTask)
        })
      this.pendingCompletions.add(reapTask)
    }, graceMs)
    if (typeof timer.unref === 'function') {
      timer.unref()
    }
    monitor.reapGraceTimer = timer
  }

  private async reapLingeringPostHandoffSlot(
    monitor: ActiveSlotMonitor,
    expectedKind: Exclude<ActiveSlotObservationKind, 'active'>,
  ): Promise<void> {
    if (monitor.settled || monitor.reaped || this.isStopped()) {
      return
    }
    const slotBeforeRead = this.state.activeSlots.get(monitor.taskId)
    if (
      !slotBeforeRead ||
      slotBeforeRead.runId !== monitor.runId ||
      this.state.operatorStoppedTaskIds.has(monitor.taskId) ||
      this.droppedBoardIds.has(slotBeforeRead.boardId)
    ) {
      return
    }

    const freshObs = await this.fetchSingleTaskObservation(
      slotBeforeRead.boardId,
      slotBeforeRead.taskId,
    )

    if (monitor.settled || monitor.reaped || this.isStopped()) {
      return
    }
    const currentSlot = this.state.activeSlots.get(monitor.taskId)
    if (
      !currentSlot ||
      currentSlot.runId !== monitor.runId ||
      this.state.operatorStoppedTaskIds.has(monitor.taskId) ||
      this.droppedBoardIds.has(currentSlot.boardId)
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
        this.state = updateBoardStatuses(this.state, freshObs.boardStatuses, currentSlot.boardId)
      }
      const boardStatuses =
        freshObs.boardStatuses ??
        this.state.lastBoardStatusesByBoard.get(currentSlot.boardId) ??
        this.state.lastBoardStatuses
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
      const roleLabel = this.formatBoardRoleLabel(
        currentSlot.boardId,
        currentSlot.role,
        currentSlot.boardKey,
      )
      if (effectiveKind === 'lease_expired') {
        this.log(
          `Reaped hung lease-expired worker for ${currentSlot.taskKey} (${roleLabel}); freeing slot.`,
        )
      } else {
        this.log(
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

      const postHandoffGraceMs = Math.max(
        0,
        this.options.postHandoffGraceMs ?? DEFAULT_POST_HANDOFF_GRACE_MS,
      )
      const effectiveGraceMs =
        effectiveKind === 'lease_expired'
          ? Math.max(
              0,
              this.options.leaseExpiredGraceMs ??
                Math.min(postHandoffGraceMs, DEFAULT_LEASE_EXPIRED_GRACE_MS),
            )
          : postHandoffGraceMs
      const briefExitWaitMs = Math.min(50, effectiveGraceMs)
      let exit: SpawnedAgentExit = { exitCode: null, signal: 'SIGTERM' }
      if (briefExitWaitMs > 0) {
        const maybeExited = await Promise.race<SpawnedAgentExit | null>([
          monitor.handle.waitForExit().catch(() => null),
          sleepWithAbort(briefExitWaitMs, this.runSignal).then(() => null),
        ])
        if (maybeExited) {
          exit = maybeExited
        }
      }

      await this.finalizeSlotExit(currentSlot, exit, {
        preObserved: effectiveObs,
        ...(effectiveKind === 'confirmed_handoff' ? { reapedPostHandoff: true } : {}),
        ...(effectiveKind === 'lease_expired' ? { reapedLeaseExpired: true } : {}),
        ...(monitor.observedOwnLease ? { observedOwnLease: true } : {}),
      })
    } finally {
      monitor.resolveReaped()
    }
  }

  private async monitorSlot(slot: RunnerSlot, handle: SpawnedAgentHandle): Promise<void> {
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

    const raceResult = await Promise.race<
      { kind: 'exited'; exit: SpawnedAgentExit } | { kind: 'reaped' }
    >([
      handle.waitForExit().then((exit) => ({ kind: 'exited' as const, exit })),
      reapedPromise.then(() => ({ kind: 'reaped' as const })),
    ])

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

    monitor.settled = true
    await this.finalizeSlotExit(
      slot,
      raceResult.exit,
      monitor.observedOwnLease ? { observedOwnLease: true } : undefined,
    )
  }

  private async finalizeSlotExit(
    slot: RunnerSlot,
    exit: SpawnedAgentExit,
    options?: {
      preObserved?: SlotExitTaskObservation
      reapedPostHandoff?: boolean
      reapedLeaseExpired?: boolean
      observedOwnLease?: boolean
    },
  ): Promise<void> {
    const { exitCode, signal, stderr } = exit
    const currentSlot = this.state.activeSlots.get(slot.taskId) ?? slot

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

    if (resolution.outcome !== 'detached') {
      const endedAt = this.now()
      let manifestStatus: Exclude<WorkerRunStatus, 'running'>
      let manifestSummary: string
      switch (resolution.outcome) {
        case 'handoff':
          manifestStatus = 'completed'
          manifestSummary = options?.reapedPostHandoff
            ? `Handed off${observation?.status ? ` (${observation.status})` : ''} (reaped lingering worker)`
            : exitCode !== 0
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
        case 'board_dropped':
          manifestStatus = 'stopped'
          manifestSummary = 'Board archived or removed while worker was running'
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
        case 'lease_expired':
          manifestStatus = 'needs_attention'
          manifestSummary = options?.reapedLeaseExpired
            ? 'Lease expired while worker hung; reaped process group'
            : 'Lease expired before handoff'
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
          boardId: currentSlot.boardId,
          ...(currentSlot.sessionId ? { sessionId: currentSlot.sessionId } : {}),
          inPlace: currentSlot.inPlace,
        }
      }
      this.options.onRunFinished?.(finishedManifest)
    }

    this.notifyStateChange()

    if (resolution.statusChange) {
      this.notifyStatus(resolution.statusChange.state, resolution.statusChange.meta)
    }

    const roleLabel = this.formatBoardRoleLabel(
      currentSlot.boardId,
      currentSlot.role,
      currentSlot.boardKey,
    )

    switch (resolution.outcome) {
      case 'detached':
        break
      case 'operator_stopped':
        this.log(
          currentSlot.inPlace
            ? `Stopped worker for ${currentSlot.taskKey} (operator request).`
            : `Stopped worker for ${currentSlot.taskKey} (operator request); preserved worktree at ${currentSlot.worktreePath}.`,
        )
        break
      case 'board_dropped': {
        const exitDetail =
          exitCode === null ? `signal ${signal ?? 'unknown'}` : `code ${String(exitCode)}`
        this.log(
          currentSlot.inPlace
            ? `Worker for ${currentSlot.taskKey} (${roleLabel}) exited (${exitDetail}) after board was dropped; released slot without pausing.`
            : `Worker for ${currentSlot.taskKey} (${roleLabel}) exited (${exitDetail}) after board was dropped; released slot without pausing and preserved worktree at ${currentSlot.worktreePath}.`,
        )
        break
      }
      case 'paused': {
        const reason = resolution.pausedRole?.reason ?? 'exit_without_handoff'
        const exitDetail =
          reason === 'crash_without_handoff'
            ? `, exit=${exitCode === null ? (signal ?? 'unknown') : String(exitCode)}`
            : ''
        const stderrDetail = lastStderrLine ? ` · stderr: ${lastStderrLine}` : ''
        this.log(
          currentSlot.inPlace
            ? `Paused role "${roleLabel}" (${reason}${exitDetail}) for ${currentSlot.taskKey}${stderrDetail}.`
            : `Paused role "${roleLabel}" (${reason}${exitDetail}) for ${currentSlot.taskKey}${stderrDetail}; preserved worktree at ${currentSlot.worktreePath}.`,
        )
        break
      }
      case 'observation_unavailable': {
        this.log(
          resolution.warning ??
            (currentSlot.inPlace
              ? `Warning: could not verify post-exit task state for ${currentSlot.taskKey} (${roleLabel}) after retries; released slot without pausing role.`
              : `Warning: could not verify post-exit task state for ${currentSlot.taskKey} (${roleLabel}) after retries; released slot without pausing role and preserved worktree at ${currentSlot.worktreePath}.`),
        )
        break
      }
      case 'task_locked': {
        const removal = await this.worktreeProvider.removeWorktree(currentSlot.worktreePath, {
          repoRoot: this.options.repoRoot,
          inPlace: currentSlot.inPlace,
        })
        this.log(
          `Task ${currentSlot.taskKey} already claimed by another worker${resolution.otherLeaseRun ? ` (${resolution.otherLeaseRun})` : ''}; cleaned up slot without pausing "${roleLabel}"${removal.removed ? ' and removed clean worktree' : ''}.`,
        )
        break
      }
      case 'task_blocked': {
        const removal = await this.worktreeProvider.removeWorktree(currentSlot.worktreePath, {
          repoRoot: this.options.repoRoot,
          inPlace: currentSlot.inPlace,
        })
        const worktreeSuffix =
          currentSlot.inPlace || removal.reason === 'in_place'
            ? ''
            : `; ${removal.removed ? 'removed clean worktree' : `preserved worktree (${removal.reason ?? 'preserved'})`}`
        this.log(
          `Worker for ${currentSlot.taskKey} exited without claiming (task blocked by prerequisites: ${(resolution.blockers ?? []).join(', ')})${worktreeSuffix}.`,
        )
        break
      }
      case 'no_progress': {
        const removal = await this.worktreeProvider.removeWorktree(currentSlot.worktreePath, {
          repoRoot: this.options.repoRoot,
          inPlace: currentSlot.inPlace,
        })
        const worktreeSuffix =
          currentSlot.inPlace || removal.reason === 'in_place'
            ? ''
            : `; ${removal.removed ? 'removed clean worktree' : `preserved worktree (${removal.reason ?? 'preserved'})`}`
        this.log(
          `Worker for ${currentSlot.taskKey} exited without claiming or handing off (still unclaimed in "${resolution.taskStatus ?? 'claimable'}" for "${roleLabel}")${worktreeSuffix}.`,
        )
        break
      }
      case 'lease_expired': {
        if (resolution.warning) {
          this.log(resolution.warning)
        }
        const removal = await this.worktreeProvider.removeWorktree(currentSlot.worktreePath, {
          repoRoot: this.options.repoRoot,
          inPlace: currentSlot.inPlace,
        })
        const worktreeSuffix =
          currentSlot.inPlace || removal.reason === 'in_place'
            ? ''
            : `; ${removal.removed ? 'removed clean worktree' : `preserved worktree (${removal.reason ?? 'preserved'})`}`
        this.log(
          `Lease expired for ${currentSlot.taskKey} (${roleLabel})${resolution.circuitBreaker?.trippedAt ? ' (circuit breaker tripped)' : ''}${worktreeSuffix}.`,
        )
        break
      }
      case 'circuit_breaker_tripped': {
        const removal = await this.worktreeProvider.removeWorktree(currentSlot.worktreePath, {
          repoRoot: this.options.repoRoot,
          inPlace: currentSlot.inPlace,
        })
        const baseWarning =
          resolution.warning ??
          `Warning: circuit breaker tripped for ${currentSlot.taskKey} (${roleLabel}).`
        if (currentSlot.inPlace || removal.reason === 'in_place') {
          this.log(baseWarning)
        } else {
          const worktreeNote = removal.removed
            ? 'removed clean worktree'
            : `preserved worktree (${removal.reason ?? 'preserved'})`
          this.log(`${baseWarning} (${worktreeNote}).`)
        }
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
        if (currentSlot.inPlace || removal.reason === 'in_place') {
          const stageNote = observation?.status ? ` (${observation.status})` : ''
          this.log(`Completed handoff for ${currentSlot.taskKey}${stageNote}.`)
        } else if (removal.removed) {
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
