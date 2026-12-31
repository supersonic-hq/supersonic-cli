import type { BoardSnapshot, BoardTaskSummary } from './mcp-client'
import type { Osc7501Metadata, Osc7501State } from './terminal'

export const DEFAULT_BOARD_ID = 'default'
export const DEFAULT_RUNNER_COOLDOWN_MS = 30_000
export const DEFAULT_POST_HANDOFF_GRACE_MS = 20_000
export const DEFAULT_LEASE_EXPIRED_GRACE_MS = 1_000
export const DEFAULT_CIRCUIT_BREAKER_MAX_NO_PROGRESS = 2
export const DEFAULT_CIRCUIT_BREAKER_MAX_DISPATCHES = 3
export const DEFAULT_CIRCUIT_BREAKER_WINDOW_MS = 5 * 60_000
export const DEFAULT_CIRCUIT_BREAKER_BACKOFF_MS = 5 * 60_000

export interface BoardRoleTarget {
  boardId: string
  role: string
}

export interface WorkerTargetInfo {
  host: 'headless'
  target: string
  logPath?: string
  pid?: number
}

export interface RunnerSlot {
  boardId: string
  boardKey?: string
  role: string
  agent: string
  model?: string
  thinking?: string
  taskId: string
  taskKey: string
  runId: string
  sessionId?: string
  worktreePath: string
  inPlace: boolean
  startedAt: number
  dispatchedStatus?: string
  dispatchedCursor?: string
  target?: WorkerTargetInfo
}

export type RunnerPauseReason = 'blocked' | 'crash_without_handoff' | 'exit_without_handoff'

export interface RunnerPausedRole {
  boardId: string
  boardKey?: string
  role: string
  taskId: string
  taskKey: string
  runId: string
  sessionId?: string
  worktreePath: string
  inPlace?: boolean
  startedAt?: number
  reason: RunnerPauseReason
  exitCode?: number | null
  lastStderrLine?: string
  target?: WorkerTargetInfo
}

export type CircuitBreakerReason =
  | 'consecutive_no_progress'
  | 'consecutive_lease_expired'
  | 'dispatch_rate_limit'

export interface TaskCircuitBreakerEntry {
  boardId?: string
  taskId: string
  taskKey: string
  role: string
  consecutiveNoProgress: number
  recentDispatches: number[]
  trippedAt?: number
  backoffUntil?: number
  reason?: CircuitBreakerReason
}

export interface RunnerRoleLimitConfig {
  agent: string
  model?: string
  thinking?: string
  max_concurrency: number
  worktree?: boolean
}

export interface RunnerFsmConfig {
  /**
   * Multi-board role limits keyed by boardId.
   * When omitted, falls back to single-board `roles` under `defaultBoardId ?? DEFAULT_BOARD_ID`.
   */
  boards?: Record<string, Record<string, RunnerRoleLimitConfig>>
  /**
   * Single-board role limits (legacy shorthand when `boards` is omitted).
   */
  roles?: Record<string, RunnerRoleLimitConfig>
  /**
   * Default boardId used when legacy `roles` is supplied without `boards`.
   */
  defaultBoardId?: string
  /**
   * Optional global concurrency cap across all watched boards (positive integer; unset = unlimited).
   */
  globalMaxConcurrency?: number
  cooldownMs: number
  circuitBreakerMaxNoProgress?: number
  circuitBreakerMaxDispatchesInWindow?: number
  circuitBreakerWindowMs?: number
  circuitBreakerBackoffMs?: number
}

export interface RunnerState {
  readonly stopped: boolean
  readonly activeSlots: ReadonlyMap<string, RunnerSlot>
  readonly operatorStoppedTaskIds: ReadonlySet<string>
  readonly drainingRoles: ReadonlySet<string>
  readonly pendingRedrainRoles: ReadonlySet<string>
  readonly pendingRedrainByTaskId: ReadonlyMap<string, ReadonlySet<string>>
  readonly lastLaunchByTaskRole: ReadonlyMap<string, number>
  readonly pausedRoles: ReadonlyMap<string, RunnerPausedRole>
  readonly circuitBreakers: ReadonlyMap<string, TaskCircuitBreakerEntry>
  readonly lastBoardStatusesByBoard: ReadonlyMap<string, BoardSnapshot['board']['statuses']>
  readonly lastBoardStatuses: BoardSnapshot['board']['statuses']
  readonly roundRobinCursor: number
}

export interface DispatchCandidateInput {
  boardId?: string
  boardKey?: string
  taskId: string
  role: string
  taskKey: string
  runId: string
  repoRoot: string
  status?: string
  cursor?: number | string | null
}

export type DispatchRejectReason =
  | 'runner_stopped'
  | 'unconfigured_role'
  | 'role_paused'
  | 'at_capacity'
  | 'global_at_capacity'
  | 'slot_active'
  | 'cooldown'
  | 'circuit_breaker_open'
  | 'circuit_breaker_tripped'

export type DispatchDecision =
  | {
      accepted: true
      state: RunnerState
      slot: RunnerSlot
    }
  | {
      accepted: false
      state: RunnerState
      reason: DispatchRejectReason
      circuitBreaker?: TaskCircuitBreakerEntry
      warning?: string
      log?: string
    }

export interface SlotExitTaskObservation {
  status?: string
  role?: string | null
  assigneeKind?: string | null
  blockers: string[]
  leased?: boolean
  leaseRun?: string | null
  cursor?: number | string | null
  boardStatuses?: BoardSnapshot['board']['statuses']
}

export interface SlotExitInput {
  slot: RunnerSlot
  exitCode: number | null
  signal?: string | null
  lastStderrLine?: string
  observation: SlotExitTaskObservation | null
  boardDropped?: boolean
  reapedPostHandoff?: boolean
  reapedLeaseExpired?: boolean
  observedOwnLease?: boolean
}

export type ActiveSlotObservationKind = 'active' | 'confirmed_handoff' | 'lease_expired'

export interface ActiveSlotObservationOptions {
  observedOwnLease?: boolean
}

export type SlotExitOutcome =
  | 'detached'
  | 'operator_stopped'
  | 'board_dropped'
  | 'paused'
  | 'observation_unavailable'
  | 'task_locked'
  | 'task_blocked'
  | 'no_progress'
  | 'lease_expired'
  | 'circuit_breaker_tripped'
  | 'handoff'

export interface SlotExitResolution {
  state: RunnerState
  outcome: SlotExitOutcome
  removeWorktree: boolean
  rolesToDrain: string[]
  targetsToDrain: BoardRoleTarget[]
  freedGlobalCapacity: boolean
  statusChange?: {
    state: Osc7501State
    meta?: Osc7501Metadata
  }
  pausedRole?: RunnerPausedRole
  circuitBreaker?: TaskCircuitBreakerEntry
  warning?: string
  otherLeaseRun?: string | null
  blockers?: string[]
  taskStatus?: string
}

export function boardRoleKey(boardId: string, role: string): string {
  return `${boardId}:${role}`
}

export function taskBoardRoleKey(boardId: string, taskId: string, role: string): string {
  return `${boardId}:${taskId}:${role}`
}

export function taskRoleKey(taskId: string, role: string): string {
  return `${taskId}:${role}`
}

export function normalizeCursor(cursor: number | string | null | undefined): string | undefined {
  if (cursor === null || cursor === undefined) {
    return undefined
  }
  const str = String(cursor).trim()
  return str.length > 0 ? str : undefined
}

export function resolveConfigDefaultBoardId(
  config: RunnerFsmConfig,
  explicitBoardId?: string,
): string {
  if (explicitBoardId) {
    return explicitBoardId
  }
  if (config.defaultBoardId) {
    return config.defaultBoardId
  }
  if (config.boards) {
    const ids = Object.keys(config.boards)
    if (ids.length === 1 && ids[0]) {
      return ids[0]
    }
  }
  return DEFAULT_BOARD_ID
}

export function getConfigBoardIds(config: RunnerFsmConfig): string[] {
  if (config.boards) {
    return Object.keys(config.boards)
  }
  if (config.roles && Object.keys(config.roles).length > 0) {
    return [config.defaultBoardId ?? DEFAULT_BOARD_ID]
  }
  return []
}

export function getBoardRolesMap(
  config: RunnerFsmConfig,
  boardId: string,
): Record<string, RunnerRoleLimitConfig> | undefined {
  if (config.boards) {
    return config.boards[boardId]
  }
  if (config.roles && boardId === (config.defaultBoardId ?? DEFAULT_BOARD_ID)) {
    return config.roles
  }
  return undefined
}

export function getBoardRoleConfig(
  config: RunnerFsmConfig,
  boardId: string,
  role: string,
): RunnerRoleLimitConfig | undefined {
  return getBoardRolesMap(config, boardId)?.[role]
}

export function getRoundRobinBoardOrder(boardIds: readonly string[], cursor: number): string[] {
  const len = boardIds.length
  if (len <= 1) {
    return [...boardIds]
  }
  const start = ((cursor % len) + len) % len
  return [...boardIds.slice(start), ...boardIds.slice(0, start)]
}

export interface WatchedBoardLabelInfo {
  boardId: string
  boardKey?: string
  boardName?: string
  roles: Record<string, RunnerRoleLimitConfig>
}

export function buildRunnerFsmConfig(
  watchedBoards: ReadonlyMap<string, WatchedBoardLabelInfo>,
  options: {
    globalMaxConcurrency?: number
    cooldownMs?: number
    circuitBreakerMaxNoProgress?: number
    circuitBreakerMaxDispatchesInWindow?: number
    circuitBreakerWindowMs?: number
    circuitBreakerBackoffMs?: number
  },
): RunnerFsmConfig {
  const boards: Record<string, Record<string, RunnerRoleLimitConfig>> = {}
  for (const [bId, cfg] of watchedBoards) {
    boards[bId] = cfg.roles
  }
  const soleBoardId = watchedBoards.size === 1 ? [...watchedBoards.keys()][0] : undefined
  return {
    boards,
    ...(soleBoardId ? { defaultBoardId: soleBoardId } : {}),
    ...(options.globalMaxConcurrency !== undefined
      ? { globalMaxConcurrency: options.globalMaxConcurrency }
      : {}),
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

export function formatWatchedBoardLabel(
  watchedBoards: ReadonlyMap<string, WatchedBoardLabelInfo>,
  boardId: string,
): string {
  const cfg = watchedBoards.get(boardId)
  if (cfg?.boardKey && cfg.boardName) {
    return `${cfg.boardKey} (${cfg.boardName})`
  }
  return cfg?.boardKey ?? cfg?.boardName ?? boardId
}

export function formatWatchedBoardRoleLabel(
  watchedBoards: ReadonlyMap<string, WatchedBoardLabelInfo>,
  initialBoardCount: number,
  boardId: string,
  role: string,
  fallbackBoardKey?: string,
): string {
  if (initialBoardCount <= 1 && watchedBoards.size <= 1) {
    return role
  }
  const cfg = watchedBoards.get(boardId)
  const prefix = cfg?.boardKey ?? fallbackBoardKey ?? cfg?.boardName ?? boardId.slice(0, 8)
  return `${prefix} · ${role}`
}

export function createInitialRunnerState(): RunnerState {
  return {
    stopped: false,
    activeSlots: new Map(),
    operatorStoppedTaskIds: new Set(),
    drainingRoles: new Set(),
    pendingRedrainRoles: new Set(),
    pendingRedrainByTaskId: new Map(),
    lastLaunchByTaskRole: new Map(),
    pausedRoles: new Map(),
    circuitBreakers: new Map(),
    lastBoardStatusesByBoard: new Map(),
    lastBoardStatuses: {},
    roundRobinCursor: 0,
  }
}

export function markRunnerStopped(state: RunnerState): RunnerState {
  if (
    state.stopped &&
    state.pendingRedrainRoles.size === 0 &&
    state.pendingRedrainByTaskId.size === 0
  ) {
    return state
  }
  return {
    ...state,
    stopped: true,
    pendingRedrainRoles: new Set(),
    pendingRedrainByTaskId: new Map(),
  }
}

export function markRunnerActive(state: RunnerState): RunnerState {
  if (!state.stopped) {
    return state
  }
  return {
    ...state,
    stopped: false,
  }
}

export function isTaskClaimable(
  task: Pick<
    BoardTaskSummary,
    'status' | 'claimable' | 'leased' | 'lease_run' | 'assignee_kind' | 'blockers'
  >,
  statuses: BoardSnapshot['board']['statuses'],
): boolean {
  if (typeof task.claimable === 'boolean') {
    return task.claimable
  }
  const statusMeta = statuses[task.status]
  if (statusMeta?.kind !== 'claimable') {
    return false
  }
  if (task.leased || task.lease_run) {
    return false
  }
  if (task.assignee_kind === 'human') {
    return false
  }
  return task.blockers.length === 0
}

export function countTotalActiveSlots(state: RunnerState): number {
  return state.activeSlots.size
}

export function countBoardRoleActiveSlots(
  state: RunnerState,
  boardId: string,
  role: string,
): number {
  let count = 0
  for (const slot of state.activeSlots.values()) {
    if (slot.boardId === boardId && slot.role === role) {
      count += 1
    }
  }
  return count
}

export function countRoleActiveSlots(state: RunnerState, role: string, boardId?: string): number {
  let count = 0
  for (const slot of state.activeSlots.values()) {
    if (slot.role === role && (boardId === undefined || slot.boardId === boardId)) {
      count += 1
    }
  }
  return count
}

export function hasGlobalCapacity(state: RunnerState, config: RunnerFsmConfig): boolean {
  if (state.stopped) {
    return false
  }
  if (config.globalMaxConcurrency === undefined) {
    return true
  }
  return state.activeSlots.size < config.globalMaxConcurrency
}

export function hasRoleCapacity(
  state: RunnerState,
  config: RunnerFsmConfig,
  roleFilter?: string,
  boardIdFilter?: string,
): boolean {
  if (!hasGlobalCapacity(state, config)) {
    return false
  }

  const boardIds = boardIdFilter ? [boardIdFilter] : getConfigBoardIds(config)
  for (const bId of boardIds) {
    const rolesMap = getBoardRolesMap(config, bId)
    if (!rolesMap) {
      continue
    }
    const rolesToCheck = roleFilter
      ? [roleFilter].filter((role) => Boolean(rolesMap[role]))
      : Object.keys(rolesMap)

    for (const role of rolesToCheck) {
      const roleCfg = rolesMap[role]
      if (!roleCfg || state.pausedRoles.has(boardRoleKey(bId, role))) {
        continue
      }
      if (countBoardRoleActiveSlots(state, bId, role) < roleCfg.max_concurrency) {
        return true
      }
    }
  }

  return false
}

export function updateBoardStatuses(
  state: RunnerState,
  statuses: BoardSnapshot['board']['statuses'],
  boardId: string = DEFAULT_BOARD_ID,
): RunnerState {
  const lastBoardStatusesByBoard = new Map(state.lastBoardStatusesByBoard)
  lastBoardStatusesByBoard.set(boardId, statuses)
  return {
    ...state,
    lastBoardStatusesByBoard,
    lastBoardStatuses: statuses,
  }
}

export function dropBoardFromState(state: RunnerState, boardId: string): RunnerState {
  const prefix = `${boardId}:`
  const drainingRoles = new Set([...state.drainingRoles].filter((key) => !key.startsWith(prefix)))
  const pendingRedrainRoles = new Set(
    [...state.pendingRedrainRoles].filter((key) => !key.startsWith(prefix)),
  )
  const pausedRoles = new Map(state.pausedRoles)
  for (const [key, entry] of pausedRoles) {
    if (entry.boardId === boardId || key.startsWith(prefix)) {
      pausedRoles.delete(key)
    }
  }
  const lastBoardStatusesByBoard = new Map(state.lastBoardStatusesByBoard)
  lastBoardStatusesByBoard.delete(boardId)

  const pendingRedrainByTaskId = new Map<string, ReadonlySet<string>>()
  for (const [taskId, deferred] of state.pendingRedrainByTaskId) {
    const remaining = [...deferred].filter((key) => !key.startsWith(prefix))
    if (remaining.length > 0) {
      pendingRedrainByTaskId.set(taskId, new Set(remaining))
    }
  }

  return {
    ...state,
    drainingRoles,
    pendingRedrainRoles,
    pausedRoles,
    lastBoardStatusesByBoard,
    pendingRedrainByTaskId,
  }
}

export function beginRoleDrain(
  state: RunnerState,
  role: string,
  config: RunnerFsmConfig,
  boardId?: string,
): { state: RunnerState; action: 'start' | 'queued_redrain' | 'skip' } {
  if (state.stopped) {
    return { state, action: 'skip' }
  }
  const resolvedBoardId = resolveConfigDefaultBoardId(config, boardId)
  const roleCfg = getBoardRoleConfig(config, resolvedBoardId, role)
  const compositeKey = boardRoleKey(resolvedBoardId, role)
  if (!roleCfg || state.pausedRoles.has(compositeKey)) {
    return { state, action: 'skip' }
  }
  if (state.drainingRoles.has(compositeKey)) {
    const pendingRedrainRoles = new Set(state.pendingRedrainRoles)
    pendingRedrainRoles.add(compositeKey)
    return {
      state: { ...state, pendingRedrainRoles },
      action: 'queued_redrain',
    }
  }
  const drainingRoles = new Set(state.drainingRoles)
  drainingRoles.add(compositeKey)
  return {
    state: { ...state, drainingRoles },
    action: 'start',
  }
}

export function consumePendingRoleRedrain(
  state: RunnerState,
  role: string,
  boardId: string = DEFAULT_BOARD_ID,
): { state: RunnerState; hadPending: boolean } {
  const compositeKey = boardRoleKey(boardId, role)
  if (!state.pendingRedrainRoles.has(compositeKey)) {
    return { state, hadPending: false }
  }
  const pendingRedrainRoles = new Set(state.pendingRedrainRoles)
  pendingRedrainRoles.delete(compositeKey)
  return {
    state: { ...state, pendingRedrainRoles },
    hadPending: true,
  }
}

export function finishRoleDrain(
  state: RunnerState,
  role: string,
  boardId: string = DEFAULT_BOARD_ID,
): RunnerState {
  const compositeKey = boardRoleKey(boardId, role)
  const drainingRoles = new Set(state.drainingRoles)
  drainingRoles.delete(compositeKey)
  const pendingRedrainRoles = new Set(state.pendingRedrainRoles)
  pendingRedrainRoles.delete(compositeKey)
  return {
    ...state,
    drainingRoles,
    pendingRedrainRoles,
  }
}

export function markSlotOperatorStopped(
  state: RunnerState,
  taskId: string,
): { state: RunnerState; marked: boolean } {
  if (!state.activeSlots.has(taskId)) {
    return { state, marked: false }
  }
  const operatorStoppedTaskIds = new Set(state.operatorStoppedTaskIds)
  operatorStoppedTaskIds.add(taskId)
  return {
    state: { ...state, operatorStoppedTaskIds },
    marked: true,
  }
}

export function resumePausedRole(
  state: RunnerState,
  role: string,
  boardId?: string,
): { state: RunnerState; resumed: boolean; resumedTarget?: BoardRoleTarget } {
  const pausedRoles = new Map(state.pausedRoles)
  let targetKey: string | undefined
  let targetEntry: RunnerPausedRole | undefined

  if (boardId !== undefined) {
    const key = boardRoleKey(boardId, role)
    const entry = pausedRoles.get(key)
    if (entry) {
      targetKey = key
      targetEntry = entry
    }
  } else {
    const defaultKey = boardRoleKey(DEFAULT_BOARD_ID, role)
    const defaultEntry = pausedRoles.get(defaultKey)
    if (defaultEntry) {
      targetKey = defaultKey
      targetEntry = defaultEntry
    } else {
      for (const [key, entry] of pausedRoles) {
        if (entry.role === role) {
          targetKey = key
          targetEntry = entry
          break
        }
      }
    }
  }

  if (!targetKey || !targetEntry) {
    return { state, resumed: false }
  }

  pausedRoles.delete(targetKey)
  const circuitBreakers = new Map(state.circuitBreakers)
  for (const [key, entry] of circuitBreakers) {
    if (
      entry.role === targetEntry.role &&
      (!entry.boardId || entry.boardId === targetEntry.boardId)
    ) {
      circuitBreakers.delete(key)
    }
  }
  return {
    state: { ...state, pausedRoles, circuitBreakers },
    resumed: true,
    resumedTarget: { boardId: targetEntry.boardId, role: targetEntry.role },
  }
}

export function getTrippedCircuitBreakers(
  state: RunnerState,
  now?: number,
): TaskCircuitBreakerEntry[] {
  const result: TaskCircuitBreakerEntry[] = []
  for (const entry of state.circuitBreakers.values()) {
    if (entry.trippedAt !== undefined) {
      if (now === undefined || entry.backoffUntil === undefined || now < entry.backoffUntil) {
        result.push(entry)
      }
    }
  }
  return result
}

export function tryBeginDispatch(
  state: RunnerState,
  input: DispatchCandidateInput,
  config: RunnerFsmConfig,
  now: number,
): DispatchDecision {
  if (state.stopped) {
    return { accepted: false, state, reason: 'runner_stopped' }
  }
  const boardId = resolveConfigDefaultBoardId(config, input.boardId)
  const { taskId, role, taskKey, runId, repoRoot, status, boardKey } = input
  const roleConfig = getBoardRoleConfig(config, boardId, role)
  if (!roleConfig) {
    return { accepted: false, state, reason: 'unconfigured_role' }
  }

  const compositeKey = boardRoleKey(boardId, role)
  if (state.pausedRoles.has(compositeKey)) {
    return {
      accepted: false,
      state,
      reason: 'role_paused',
      log: `Role "${role}" is paused; skipping ${taskId} (no retry loop).`,
    }
  }

  if (countBoardRoleActiveSlots(state, boardId, role) >= roleConfig.max_concurrency) {
    return { accepted: false, state, reason: 'at_capacity' }
  }

  if (
    config.globalMaxConcurrency !== undefined &&
    state.activeSlots.size >= config.globalMaxConcurrency
  ) {
    return { accepted: false, state, reason: 'global_at_capacity' }
  }

  const activeSlot = state.activeSlots.get(taskId)
  if (activeSlot) {
    if (activeSlot.role !== role || activeSlot.boardId !== boardId) {
      const pendingRedrainByTaskId = new Map(state.pendingRedrainByTaskId)
      const existing = new Set(pendingRedrainByTaskId.get(taskId) ?? [])
      existing.add(compositeKey)
      pendingRedrainByTaskId.set(taskId, existing)
      return {
        accepted: false,
        state: { ...state, pendingRedrainByTaskId },
        reason: 'slot_active',
      }
    }
    return { accepted: false, state, reason: 'slot_active' }
  }

  const breakerKey = taskRoleKey(taskId, role)
  const cooldownKey = taskBoardRoleKey(boardId, taskId, role)
  const windowMs = config.circuitBreakerWindowMs ?? DEFAULT_CIRCUIT_BREAKER_WINDOW_MS
  const maxDispatches =
    config.circuitBreakerMaxDispatchesInWindow ?? DEFAULT_CIRCUIT_BREAKER_MAX_DISPATCHES
  const backoffMs = config.circuitBreakerBackoffMs ?? DEFAULT_CIRCUIT_BREAKER_BACKOFF_MS

  const existingBreaker = state.circuitBreakers.get(breakerKey)
  let circuitBreakers = state.circuitBreakers
  let activeBreaker = existingBreaker

  if (activeBreaker?.trippedAt !== undefined) {
    if (activeBreaker.backoffUntil !== undefined && now < activeBreaker.backoffUntil) {
      return {
        accepted: false,
        state,
        reason: 'circuit_breaker_open',
        circuitBreaker: activeBreaker,
        log: `Circuit breaker open for ${taskKey} (${role}); backing off until ${new Date(activeBreaker.backoffUntil).toISOString()}.`,
      }
    }
    // Backoff window expired: reset tripped state and prune old timestamps
    activeBreaker = {
      boardId,
      taskId,
      taskKey,
      role,
      consecutiveNoProgress: 0,
      recentDispatches: activeBreaker.recentDispatches.filter((ts) => now - ts < windowMs),
    }
    const nextBreakers = new Map(circuitBreakers)
    nextBreakers.set(breakerKey, activeBreaker)
    circuitBreakers = nextBreakers
  }

  const recentDispatches = (activeBreaker?.recentDispatches ?? []).filter(
    (ts) => now - ts < windowMs,
  )
  if (recentDispatches.length >= maxDispatches) {
    const trippedEntry: TaskCircuitBreakerEntry = {
      boardId,
      taskId,
      taskKey,
      role,
      consecutiveNoProgress: activeBreaker?.consecutiveNoProgress ?? 0,
      recentDispatches,
      trippedAt: now,
      backoffUntil: now + backoffMs,
      reason: 'dispatch_rate_limit',
    }
    const nextBreakers = new Map(circuitBreakers)
    nextBreakers.set(breakerKey, trippedEntry)
    return {
      accepted: false,
      state: { ...state, circuitBreakers: nextBreakers },
      reason: 'circuit_breaker_tripped',
      circuitBreaker: trippedEntry,
      warning: `Warning: circuit breaker tripped for ${taskKey} (${role}) after >${String(maxDispatches)} dispatches within ${String(Math.round(windowMs / 60_000))}m; backing off for ${String(Math.round(backoffMs / 1000))}s.`,
    }
  }

  const lastLaunch = state.lastLaunchByTaskRole.get(cooldownKey)
  if (lastLaunch !== undefined && now - lastLaunch < config.cooldownMs) {
    return {
      accepted: false,
      state: circuitBreakers === state.circuitBreakers ? state : { ...state, circuitBreakers },
      reason: 'cooldown',
      log: `Cooldown active for ${taskId} (${role}); skipping duplicate launch.`,
    }
  }

  const dispatchedCursor = normalizeCursor(input.cursor)
  const slot: RunnerSlot = {
    boardId,
    ...(boardKey ? { boardKey } : {}),
    role,
    agent: roleConfig.agent,
    ...(roleConfig.model ? { model: roleConfig.model } : {}),
    ...(roleConfig.thinking ? { thinking: roleConfig.thinking } : {}),
    taskId,
    taskKey,
    runId,
    worktreePath: repoRoot,
    inPlace: !roleConfig.worktree,
    startedAt: now,
    ...(status ? { dispatchedStatus: status } : {}),
    ...(dispatchedCursor !== undefined ? { dispatchedCursor } : {}),
  }

  const activeSlots = new Map(state.activeSlots)
  activeSlots.set(taskId, slot)

  const lastLaunchByTaskRole = new Map(state.lastLaunchByTaskRole)
  lastLaunchByTaskRole.set(cooldownKey, now)

  const nextBreakers = new Map(circuitBreakers)
  nextBreakers.set(breakerKey, {
    boardId,
    taskId,
    taskKey,
    role,
    consecutiveNoProgress: activeBreaker?.consecutiveNoProgress ?? 0,
    recentDispatches: [...recentDispatches, now],
  })

  const boardIds = getConfigBoardIds(config)
  const boardIdx = boardIds.indexOf(boardId)
  const roundRobinCursor =
    boardIdx >= 0 && boardIds.length > 0 ? (boardIdx + 1) % boardIds.length : state.roundRobinCursor

  return {
    accepted: true,
    state: {
      ...state,
      activeSlots,
      lastLaunchByTaskRole,
      circuitBreakers: nextBreakers,
      roundRobinCursor,
    },
    slot,
  }
}

export function updateSlotDetails(
  state: RunnerState,
  taskId: string,
  patch: Partial<Pick<RunnerSlot, 'worktreePath' | 'inPlace' | 'target' | 'sessionId'>>,
): RunnerState {
  const existing = state.activeSlots.get(taskId)
  if (!existing) {
    return state
  }
  const activeSlots = new Map(state.activeSlots)
  activeSlots.set(taskId, { ...existing, ...patch })
  return { ...state, activeSlots }
}

export function abortDispatch(state: RunnerState, taskId: string): RunnerState {
  const activeSlots = new Map(state.activeSlots)
  activeSlots.delete(taskId)
  const pendingRedrainByTaskId = new Map(state.pendingRedrainByTaskId)
  pendingRedrainByTaskId.delete(taskId)
  return {
    ...state,
    activeSlots,
    pendingRedrainByTaskId,
  }
}
