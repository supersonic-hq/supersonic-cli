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

export function hasTaskAdvanced(
  slot: RunnerSlot,
  observation: SlotExitTaskObservation,
  boardStatuses: BoardSnapshot['board']['statuses'],
): boolean {
  const observedCursor = normalizeCursor(observation.cursor)
  if (slot.dispatchedCursor !== undefined && observedCursor !== undefined) {
    return observedCursor !== slot.dispatchedCursor
  }

  const statusMeta = observation.status ? boardStatuses[observation.status] : undefined
  const effectiveRole = observation.role ?? statusMeta?.role ?? undefined
  const isHumanAssigned = observation.assigneeKind === 'human'
  const sameDispatchedStage =
    slot.dispatchedStatus !== undefined && observation.status === slot.dispatchedStatus
  const stillInClaimableStage = statusMeta?.kind === 'claimable'

  const remainedUnclaimed =
    !isHumanAssigned &&
    effectiveRole === slot.role &&
    (sameDispatchedStage || stillInClaimableStage)

  return !remainedUnclaimed
}

function isWorkingStage(
  status: string | undefined,
  boardStatuses: BoardSnapshot['board']['statuses'],
): boolean {
  if (!status) {
    return false
  }
  const statusMeta = boardStatuses[status]
  if (statusMeta) {
    return statusMeta.kind === 'working'
  }
  return status.trim().toLowerCase() === 'in progress'
}

function isSameClaimableStageForSlot(
  slot: RunnerSlot,
  observation: SlotExitTaskObservation,
  boardStatuses: BoardSnapshot['board']['statuses'],
): boolean {
  const statusMeta = observation.status ? boardStatuses[observation.status] : undefined
  const effectiveRole = observation.role ?? statusMeta?.role ?? undefined
  const isHumanAssigned = observation.assigneeKind === 'human' || statusMeta?.kind === 'human'
  if (isHumanAssigned || effectiveRole !== slot.role) {
    return false
  }
  if (
    isWorkingStage(observation.status, boardStatuses) ||
    statusMeta?.kind === 'completed' ||
    observation.status?.toLowerCase() === 'blocked'
  ) {
    return false
  }
  if (slot.dispatchedStatus !== undefined) {
    return (
      observation.status === slot.dispatchedStatus &&
      (statusMeta === undefined || statusMeta.kind === 'claimable')
    )
  }
  return statusMeta?.kind === 'claimable'
}

export function hasConfirmedHandoff(
  slot: RunnerSlot,
  observation: SlotExitTaskObservation,
  boardStatuses: BoardSnapshot['board']['statuses'],
): boolean {
  if (!hasTaskAdvanced(slot, observation, boardStatuses)) {
    return false
  }

  const statusMeta = observation.status ? boardStatuses[observation.status] : undefined
  const effectiveRole = observation.role ?? statusMeta?.role ?? undefined
  const routedToOtherRole = effectiveRole !== undefined && effectiveRole !== slot.role
  const isHumanAssigned = observation.assigneeKind === 'human' || statusMeta?.kind === 'human'

  if (isWorkingStage(observation.status, boardStatuses) && !routedToOtherRole && !isHumanAssigned) {
    return false
  }

  if (statusMeta?.kind === 'completed' || isHumanAssigned || routedToOtherRole) {
    return true
  }

  if (isSameClaimableStageForSlot(slot, observation, boardStatuses)) {
    return false
  }

  if (slot.dispatchedStatus !== undefined && observation.status !== undefined) {
    return observation.status !== slot.dispatchedStatus
  }

  if (slot.dispatchedStatus === undefined && statusMeta !== undefined) {
    return statusMeta.kind !== 'claimable'
  }

  return false
}

/**
 * Returns true only when `observation` proves the task has genuinely transitioned away
 * from `slot`'s pre-launch claimable state AND no longer holds `slot.runId`'s lease
 * (and is not blocked, lease-expired back to the same claimable stage for `slot.role`,
 * or still being worked by the same role).
 *
 * Safety invariant: returns false for a freshly spawned worker that has not yet called
 * `claim` (where status/role/cursor still match the pre-launch state) as well as for any
 * active worker still holding `slot.runId`'s lease.
 */
export function isConfirmedSlotPostHandoff(
  slot: RunnerSlot,
  observation: SlotExitTaskObservation,
  boardStatuses: BoardSnapshot['board']['statuses'],
): boolean {
  if (observation.leaseRun === slot.runId) {
    return false
  }

  const taskStatus = observation.status
  const isBlocked = taskStatus?.toLowerCase() === 'blocked'
  const hasBlockers = observation.blockers.length > 0
  if (isBlocked || hasBlockers) {
    return false
  }

  const statusMeta = taskStatus ? boardStatuses[taskStatus] : undefined
  const effectiveRole = observation.role ?? statusMeta?.role ?? undefined
  const routedToOtherRole = effectiveRole !== undefined && effectiveRole !== slot.role
  const isHumanAssigned = observation.assigneeKind === 'human' || statusMeta?.kind === 'human'

  const leasedByOther =
    (Boolean(observation.leaseRun) && observation.leaseRun !== slot.runId) ||
    observation.leased === true
  if (leasedByOther && !routedToOtherRole && !isHumanAssigned) {
    return false
  }

  return hasConfirmedHandoff(slot, observation, boardStatuses)
}

/**
 * Returns true when an active worker has demonstrably lost its lease while hung:
 * - Either `observedOwnLease` was previously observed for `slot.runId`, OR `slot.dispatchedCursor`
 *   advanced since dispatch,
 * - AND the task is no longer leased by `slot.runId`, is not blocked, and did NOT transition to a
 *   confirmed handoff target (it is back in the same claimable stage for `slot.role`—unleased or
 *   leased by another run—or still in a working stage for `slot.role` after we observed our own
 *   lease).
 *
 * Safety invariant: returns false for a freshly spawned worker that has not yet called `claim`
 * (`!observedOwnLease` AND cursor/stage/role still match the pre-launch state).
 */
export function isConfirmedSlotLeaseExpired(
  slot: RunnerSlot,
  observation: SlotExitTaskObservation,
  boardStatuses: BoardSnapshot['board']['statuses'],
  options?: ActiveSlotObservationOptions,
): boolean {
  return (
    classifyActiveSlotObservation(slot, observation, boardStatuses, options) === 'lease_expired'
  )
}

export function classifyActiveSlotObservation(
  slot: RunnerSlot,
  observation: SlotExitTaskObservation,
  boardStatuses: BoardSnapshot['board']['statuses'],
  options?: ActiveSlotObservationOptions,
): ActiveSlotObservationKind {
  if (observation.leaseRun === slot.runId) {
    return 'active'
  }

  const taskStatus = observation.status
  const isBlocked = taskStatus?.toLowerCase() === 'blocked'
  const hasBlockers = observation.blockers.length > 0
  if (isBlocked || hasBlockers) {
    return 'active'
  }

  if (isConfirmedSlotPostHandoff(slot, observation, boardStatuses)) {
    return 'confirmed_handoff'
  }

  const observedOwnLease = Boolean(options?.observedOwnLease)
  const observedCursor = normalizeCursor(observation.cursor)
  const cursorAdvanced =
    slot.dispatchedCursor !== undefined &&
    observedCursor !== undefined &&
    observedCursor !== slot.dispatchedCursor

  if (
    (observedOwnLease || cursorAdvanced) &&
    isSameClaimableStageForSlot(slot, observation, boardStatuses)
  ) {
    return 'lease_expired'
  }

  if (observedOwnLease) {
    const statusMeta = taskStatus ? boardStatuses[taskStatus] : undefined
    const effectiveRole = observation.role ?? statusMeta?.role ?? undefined
    const isHumanAssigned = observation.assigneeKind === 'human' || statusMeta?.kind === 'human'
    if (
      !isHumanAssigned &&
      effectiveRole === slot.role &&
      isWorkingStage(taskStatus, boardStatuses)
    ) {
      return 'lease_expired'
    }
  }

  return 'active'
}

function parseDeferredCompositeRole(deferredKey: string, fallbackBoardId: string): BoardRoleTarget {
  const sepIdx = deferredKey.indexOf(':')
  if (sepIdx > 0 && sepIdx < deferredKey.length - 1) {
    return {
      boardId: deferredKey.slice(0, sepIdx),
      role: deferredKey.slice(sepIdx + 1),
    }
  }
  return { boardId: fallbackBoardId, role: deferredKey }
}

function buildTargetsToDrain(
  config: RunnerFsmConfig,
  slotBoardId: string,
  slotRole: string,
  deferredKeys: readonly string[],
  handoffTargetRole?: string,
): { rolesToDrain: string[]; targetsToDrain: BoardRoleTarget[] } {
  const seenKeys = new Set<string>()
  const targetsToDrain: BoardRoleTarget[] = []
  const rolesToDrain: string[] = []

  const addTarget = (boardId: string, role: string) => {
    if (!getBoardRoleConfig(config, boardId, role)) {
      return
    }
    const key = boardRoleKey(boardId, role)
    if (seenKeys.has(key)) {
      return
    }
    seenKeys.add(key)
    targetsToDrain.push({ boardId, role })
    if (boardId === slotBoardId && !rolesToDrain.includes(role)) {
      rolesToDrain.push(role)
    }
  }

  if (handoffTargetRole) {
    addTarget(slotBoardId, handoffTargetRole)
  }
  for (const deferredKey of deferredKeys) {
    const parsed = parseDeferredCompositeRole(deferredKey, slotBoardId)
    addTarget(parsed.boardId, parsed.role)
  }
  addTarget(slotBoardId, slotRole)

  const boardRolesMap = getBoardRolesMap(config, slotBoardId)
  if (boardRolesMap) {
    for (const configuredRole of Object.keys(boardRolesMap)) {
      addTarget(slotBoardId, configuredRole)
    }
  }

  return { rolesToDrain, targetsToDrain }
}

function releaseSlotFromState(
  state: RunnerState,
  taskId: string,
): { state: RunnerState; deferredKeys: string[] } {
  const operatorStoppedTaskIds = new Set(state.operatorStoppedTaskIds)
  operatorStoppedTaskIds.delete(taskId)

  const deferredSet = state.pendingRedrainByTaskId.get(taskId)
  const deferredKeys = deferredSet ? [...deferredSet] : []
  const pendingRedrainByTaskId = new Map(state.pendingRedrainByTaskId)
  pendingRedrainByTaskId.delete(taskId)

  const activeSlots = new Map(state.activeSlots)
  activeSlots.delete(taskId)

  return {
    state: {
      ...state,
      operatorStoppedTaskIds,
      pendingRedrainByTaskId,
      activeSlots,
    },
    deferredKeys,
  }
}

export function resolveSlotExit(
  state: RunnerState,
  input: SlotExitInput,
  config: RunnerFsmConfig,
  now: number,
): SlotExitResolution {
  const { slot, exitCode, signal, lastStderrLine, observation } = input
  const slotBoardId = slot.boardId || resolveConfigDefaultBoardId(config)
  const slotCompositeKey = boardRoleKey(slotBoardId, slot.role)
  const hasGlobalCap = config.globalMaxConcurrency !== undefined

  if (signal === 'DETACHED') {
    const released = releaseSlotFromState(state, slot.taskId)
    return {
      state: released.state,
      outcome: 'detached',
      removeWorktree: false,
      rolesToDrain: [],
      targetsToDrain: [],
      freedGlobalCapacity: false,
    }
  }

  const wasOperatorStopped = state.operatorStoppedTaskIds.has(slot.taskId)
  if (wasOperatorStopped) {
    const released = releaseSlotFromState(state, slot.taskId)
    return {
      state: released.state,
      outcome: 'operator_stopped',
      removeWorktree: false,
      rolesToDrain: [],
      targetsToDrain: [],
      freedGlobalCapacity: hasGlobalCap && !released.state.stopped,
      statusChange: {
        state: 'idle',
        meta: {
          taskKey: slot.taskKey,
          role: slot.role,
          runId: slot.runId,
          reason: 'operator_stopped',
        },
      },
    }
  }

  if (input.boardDropped) {
    const released = releaseSlotFromState(state, slot.taskId)
    const drainTargets = released.state.stopped
      ? { rolesToDrain: [], targetsToDrain: [] }
      : buildTargetsToDrain(config, slotBoardId, slot.role, released.deferredKeys)

    return {
      state: released.state,
      outcome: 'board_dropped',
      removeWorktree: false,
      rolesToDrain: drainTargets.rolesToDrain,
      targetsToDrain: drainTargets.targetsToDrain,
      freedGlobalCapacity: hasGlobalCap && !released.state.stopped,
      statusChange: {
        state: 'idle',
        meta: {
          taskKey: slot.taskKey,
          role: slot.role,
          runId: slot.runId,
          reason: 'board_dropped',
        },
      },
    }
  }

  let nextState = state
  if (observation?.boardStatuses) {
    nextState = updateBoardStatuses(nextState, observation.boardStatuses, slotBoardId)
  }

  const boardStatuses =
    observation?.boardStatuses ??
    nextState.lastBoardStatusesByBoard.get(slotBoardId) ??
    nextState.lastBoardStatuses
  const taskStatus = observation?.status
  const handoffTargetRole =
    observation?.role ?? (taskStatus ? boardStatuses[taskStatus]?.role : undefined) ?? undefined
  const taskBlockers = observation?.blockers ?? []
  const crashed = exitCode !== 0

  if (!observation) {
    const released = releaseSlotFromState(nextState, slot.taskId)
    if (crashed) {
      const pausedRole: RunnerPausedRole = {
        boardId: slotBoardId,
        ...(slot.boardKey ? { boardKey: slot.boardKey } : {}),
        role: slot.role,
        taskId: slot.taskId,
        taskKey: slot.taskKey,
        runId: slot.runId,
        ...(slot.sessionId ? { sessionId: slot.sessionId } : {}),
        worktreePath: slot.worktreePath,
        inPlace: slot.inPlace,
        startedAt: slot.startedAt,
        reason: 'crash_without_handoff',
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(lastStderrLine ? { lastStderrLine } : {}),
        ...(slot.target ? { target: slot.target } : {}),
      }
      const pausedRoles = new Map(released.state.pausedRoles)
      pausedRoles.set(slotCompositeKey, pausedRole)

      return {
        state: { ...released.state, pausedRoles },
        outcome: 'paused',
        removeWorktree: false,
        rolesToDrain: [],
        targetsToDrain: [],
        freedGlobalCapacity: hasGlobalCap && !released.state.stopped,
        pausedRole,
        statusChange: {
          state: 'blocked',
          meta: {
            taskKey: slot.taskKey,
            role: slot.role,
            runId: slot.runId,
            reason: 'crash_without_handoff',
          },
        },
      }
    }

    const drainTargets = released.state.stopped
      ? { rolesToDrain: [], targetsToDrain: [] }
      : buildTargetsToDrain(config, slotBoardId, slot.role, released.deferredKeys)

    return {
      state: released.state,
      outcome: 'observation_unavailable',
      removeWorktree: false,
      rolesToDrain: drainTargets.rolesToDrain,
      targetsToDrain: drainTargets.targetsToDrain,
      freedGlobalCapacity: hasGlobalCap && !released.state.stopped,
      warning: slot.inPlace
        ? `Warning: could not verify post-exit task state for ${slot.taskKey} (${slot.role}) after retries; released slot without pausing role.`
        : `Warning: could not verify post-exit task state for ${slot.taskKey} (${slot.role}) after retries; released slot without pausing role and preserved worktree at ${slot.worktreePath}.`,
      statusChange: {
        state: 'idle',
        meta: {
          taskKey: slot.taskKey,
          role: slot.role,
          runId: slot.runId,
          reason: 'observation_unavailable',
        },
      },
    }
  }

  let stillLeasedByUs = false
  let leasedByOther = false
  let otherLeaseRun: string | null = null

  if (observation.leaseRun === slot.runId) {
    stillLeasedByUs = true
  } else if (observation.leaseRun && observation.leaseRun !== slot.runId) {
    leasedByOther = true
    otherLeaseRun = observation.leaseRun
  } else if (observation.leased === true) {
    leasedByOther = true
  }

  const isBlocked = taskStatus?.toLowerCase() === 'blocked'
  const hasBlockers = taskBlockers.length > 0
  const slotClassification = classifyActiveSlotObservation(
    slot,
    observation,
    boardStatuses,
    input.observedOwnLease ? { observedOwnLease: true } : undefined,
  )
  const confirmedHandoff = slotClassification === 'confirmed_handoff'
  const confirmedLeaseExpired =
    Boolean(input.reapedLeaseExpired) || slotClassification === 'lease_expired'

  if (
    confirmedLeaseExpired &&
    !isBlocked &&
    !hasBlockers &&
    !stillLeasedByUs &&
    !confirmedHandoff
  ) {
    const released = releaseSlotFromState(nextState, slot.taskId)
    nextState = released.state
    const deferredKeys = released.deferredKeys
    const drainTargets = nextState.stopped
      ? { rolesToDrain: [], targetsToDrain: [] }
      : buildTargetsToDrain(config, slotBoardId, slot.role, deferredKeys)

    const breakerKey = taskRoleKey(slot.taskId, slot.role)
    const windowMs = config.circuitBreakerWindowMs ?? DEFAULT_CIRCUIT_BREAKER_WINDOW_MS
    const maxNoProgress =
      config.circuitBreakerMaxNoProgress ?? DEFAULT_CIRCUIT_BREAKER_MAX_NO_PROGRESS
    const backoffMs = config.circuitBreakerBackoffMs ?? DEFAULT_CIRCUIT_BREAKER_BACKOFF_MS

    const prev = nextState.circuitBreakers.get(breakerKey)
    const consecutiveNoProgress = (prev?.consecutiveNoProgress ?? 0) + 1
    const recentDispatches = (prev?.recentDispatches ?? []).filter((ts) => now - ts < windowMs)
    const tripped = consecutiveNoProgress >= maxNoProgress

    const updatedBreaker: TaskCircuitBreakerEntry = {
      boardId: slotBoardId,
      taskId: slot.taskId,
      taskKey: slot.taskKey,
      role: slot.role,
      consecutiveNoProgress,
      recentDispatches,
      ...(tripped
        ? {
            trippedAt: now,
            backoffUntil: now + backoffMs,
            reason: 'consecutive_lease_expired' as const,
          }
        : {}),
    }

    const circuitBreakers = new Map(nextState.circuitBreakers)
    circuitBreakers.set(breakerKey, updatedBreaker)

    const lastLaunchByTaskRole = new Map(nextState.lastLaunchByTaskRole)
    if (!tripped) {
      lastLaunchByTaskRole.delete(taskBoardRoleKey(slotBoardId, slot.taskId, slot.role))
    }

    return {
      state: {
        ...nextState,
        circuitBreakers,
        lastLaunchByTaskRole,
      },
      outcome: 'lease_expired',
      removeWorktree: true,
      rolesToDrain: drainTargets.rolesToDrain,
      targetsToDrain: drainTargets.targetsToDrain,
      freedGlobalCapacity: hasGlobalCap && !nextState.stopped,
      circuitBreaker: updatedBreaker,
      ...(taskStatus !== undefined ? { taskStatus } : {}),
      ...(otherLeaseRun !== null ? { otherLeaseRun } : {}),
      ...(tripped
        ? {
            warning: `Warning: circuit breaker tripped for ${slot.taskKey} (${slot.role}) after ${String(consecutiveNoProgress)} consecutive lease-expired hangs; backing off for ${String(Math.round(backoffMs / 1000))}s.`,
          }
        : {}),
      statusChange: {
        state: 'idle',
        meta: {
          taskKey: slot.taskKey,
          role: slot.role,
          runId: slot.runId,
          reason: tripped ? 'circuit_breaker' : 'lease_expired',
        },
      },
    }
  }

  if (isBlocked || stillLeasedByUs || (crashed && !confirmedHandoff)) {
    const reason: RunnerPausedRole['reason'] = isBlocked
      ? 'blocked'
      : crashed
        ? 'crash_without_handoff'
        : 'exit_without_handoff'

    const pausedRole: RunnerPausedRole = {
      boardId: slotBoardId,
      ...(slot.boardKey ? { boardKey: slot.boardKey } : {}),
      role: slot.role,
      taskId: slot.taskId,
      taskKey: slot.taskKey,
      runId: slot.runId,
      ...(slot.sessionId ? { sessionId: slot.sessionId } : {}),
      worktreePath: slot.worktreePath,
      inPlace: slot.inPlace,
      startedAt: slot.startedAt,
      reason,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(lastStderrLine ? { lastStderrLine } : {}),
      ...(slot.target ? { target: slot.target } : {}),
    }

    const released = releaseSlotFromState(nextState, slot.taskId)
    const pausedRoles = new Map(released.state.pausedRoles)
    pausedRoles.set(slotCompositeKey, pausedRole)

    return {
      state: { ...released.state, pausedRoles },
      outcome: 'paused',
      removeWorktree: false,
      rolesToDrain: [],
      targetsToDrain: [],
      freedGlobalCapacity: hasGlobalCap && !released.state.stopped,
      pausedRole,
      statusChange: {
        state: 'blocked',
        meta: {
          taskKey: slot.taskKey,
          role: slot.role,
          runId: slot.runId,
          reason,
        },
      },
    }
  }

  const released = releaseSlotFromState(nextState, slot.taskId)
  nextState = released.state
  const deferredKeys = released.deferredKeys
  const drainTargets = nextState.stopped
    ? { rolesToDrain: [], targetsToDrain: [] }
    : buildTargetsToDrain(config, slotBoardId, slot.role, deferredKeys, handoffTargetRole)

  if (leasedByOther && !confirmedHandoff) {
    return {
      state: nextState,
      outcome: 'task_locked',
      removeWorktree: true,
      rolesToDrain: drainTargets.rolesToDrain,
      targetsToDrain: drainTargets.targetsToDrain,
      freedGlobalCapacity: hasGlobalCap && !nextState.stopped,
      otherLeaseRun,
      statusChange: {
        state: 'idle',
        meta: {
          taskKey: slot.taskKey,
          role: slot.role,
          runId: slot.runId,
          reason: 'task_locked',
        },
      },
    }
  }

  if (hasBlockers) {
    return {
      state: nextState,
      outcome: 'task_blocked',
      removeWorktree: true,
      rolesToDrain: [],
      targetsToDrain: [],
      freedGlobalCapacity: hasGlobalCap && !nextState.stopped,
      blockers: taskBlockers,
      ...(taskStatus !== undefined ? { taskStatus } : {}),
      statusChange: {
        state: 'idle',
        meta: {
          taskKey: slot.taskKey,
          role: slot.role,
          runId: slot.runId,
          reason: 'task_blocked',
        },
      },
    }
  }

  const advanced = hasTaskAdvanced(slot, observation, boardStatuses)
  if (!advanced) {
    const breakerKey = taskRoleKey(slot.taskId, slot.role)
    const windowMs = config.circuitBreakerWindowMs ?? DEFAULT_CIRCUIT_BREAKER_WINDOW_MS
    const maxNoProgress =
      config.circuitBreakerMaxNoProgress ?? DEFAULT_CIRCUIT_BREAKER_MAX_NO_PROGRESS
    const backoffMs = config.circuitBreakerBackoffMs ?? DEFAULT_CIRCUIT_BREAKER_BACKOFF_MS

    const prev = nextState.circuitBreakers.get(breakerKey)
    const consecutiveNoProgress = (prev?.consecutiveNoProgress ?? 0) + 1
    const recentDispatches = (prev?.recentDispatches ?? []).filter((ts) => now - ts < windowMs)
    const tripped = consecutiveNoProgress >= maxNoProgress

    const updatedBreaker: TaskCircuitBreakerEntry = {
      boardId: slotBoardId,
      taskId: slot.taskId,
      taskKey: slot.taskKey,
      role: slot.role,
      consecutiveNoProgress,
      recentDispatches,
      ...(tripped
        ? {
            trippedAt: now,
            backoffUntil: now + backoffMs,
            reason: 'consecutive_no_progress' as const,
          }
        : {}),
    }

    const circuitBreakers = new Map(nextState.circuitBreakers)
    circuitBreakers.set(breakerKey, updatedBreaker)

    return {
      state: { ...nextState, circuitBreakers },
      outcome: tripped ? 'circuit_breaker_tripped' : 'no_progress',
      removeWorktree: true,
      rolesToDrain: [],
      targetsToDrain: [],
      freedGlobalCapacity: hasGlobalCap && !nextState.stopped,
      circuitBreaker: updatedBreaker,
      ...(taskStatus !== undefined ? { taskStatus } : {}),
      ...(tripped
        ? {
            warning: `Warning: circuit breaker tripped for ${slot.taskKey} (${slot.role}) after ${String(consecutiveNoProgress)} consecutive no-op exits without task progress; backing off for ${String(Math.round(backoffMs / 1000))}s.`,
          }
        : {}),
      statusChange: {
        state: 'idle',
        meta: {
          taskKey: slot.taskKey,
          role: slot.role,
          runId: slot.runId,
          reason: tripped ? 'circuit_breaker' : 'exit_without_claim',
        },
      },
    }
  }

  // Genuine handoff: clear consecutive no-progress counter for (taskId, slot.role)
  const breakerKey = taskRoleKey(slot.taskId, slot.role)
  const circuitBreakers = new Map(nextState.circuitBreakers)
  const prevBreaker = circuitBreakers.get(breakerKey)
  if (prevBreaker) {
    circuitBreakers.set(breakerKey, {
      boardId: slotBoardId,
      taskId: prevBreaker.taskId,
      taskKey: prevBreaker.taskKey,
      role: prevBreaker.role,
      consecutiveNoProgress: 0,
      recentDispatches: prevBreaker.recentDispatches,
    })
  }

  // Clear cooldown for cross-role handoff targets & deferred targets so follow-on work dispatches immediately
  const lastLaunchByTaskRole = new Map(nextState.lastLaunchByTaskRole)
  if (handoffTargetRole && handoffTargetRole !== slot.role) {
    lastLaunchByTaskRole.delete(taskBoardRoleKey(slotBoardId, slot.taskId, handoffTargetRole))
  }
  for (const deferredKey of deferredKeys) {
    const parsed = parseDeferredCompositeRole(deferredKey, slotBoardId)
    if (parsed.boardId !== slotBoardId || parsed.role !== slot.role) {
      lastLaunchByTaskRole.delete(taskBoardRoleKey(parsed.boardId, slot.taskId, parsed.role))
    }
  }

  const exitDetail =
    exitCode === null ? `signal ${signal ?? 'unknown'}` : `code ${String(exitCode)}`
  const stderrDetail = lastStderrLine ? ` · stderr: ${lastStderrLine}` : ''
  const handoffWarning =
    crashed && !input.reapedPostHandoff
      ? `Warning: worker for ${slot.taskKey} (${slot.role}) exited with ${exitDetail} after completing handoff${taskStatus ? ` (${taskStatus})` : ''}${stderrDetail}; continuing without pausing role.`
      : undefined

  return {
    state: {
      ...nextState,
      circuitBreakers,
      lastLaunchByTaskRole,
    },
    outcome: 'handoff',
    removeWorktree: true,
    rolesToDrain: drainTargets.rolesToDrain,
    targetsToDrain: drainTargets.targetsToDrain,
    freedGlobalCapacity: hasGlobalCap && !nextState.stopped,
    ...(taskStatus !== undefined ? { taskStatus } : {}),
    ...(handoffWarning ? { warning: handoffWarning } : {}),
    statusChange: {
      state: 'done',
      meta: {
        taskKey: slot.taskKey,
        role: slot.role,
        runId: slot.runId,
      },
    },
  }
}
