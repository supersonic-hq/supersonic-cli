import type { BoardSnapshot, BoardTaskSummary } from './mcp-client'
import type { Osc7501Metadata, Osc7501State } from './terminal'

export const DEFAULT_RUNNER_COOLDOWN_MS = 30_000
export const DEFAULT_UNCLAIMED_STARTUP_TIMEOUT_MS = 90_000
export const DEFAULT_CIRCUIT_BREAKER_MAX_NO_PROGRESS = 2
export const DEFAULT_CIRCUIT_BREAKER_MAX_DISPATCHES = 3
export const DEFAULT_CIRCUIT_BREAKER_WINDOW_MS = 5 * 60_000
export const DEFAULT_CIRCUIT_BREAKER_BACKOFF_MS = 5 * 60_000

export interface WorkerTargetInfo {
  host: 'pty' | 'headless'
  target: string
  logPath?: string
  pid?: number
  backend?: 'bun-pty' | 'node-pty' | 'headless'
}

export interface RunnerSlot {
  role: string
  agent: string
  taskId: string
  taskKey: string
  runId: string
  worktreePath: string
  inPlace: boolean
  startedAt: number
  interactive?: boolean
  claimedSeen?: boolean
  dispatchedStatus?: string
  dispatchedCursor?: string
  target?: WorkerTargetInfo
}

export type RunnerPauseReason =
  | 'blocked'
  | 'crash_without_handoff'
  | 'exit_without_handoff'
  | 'unclaimed_timeout'
  | 'lease_expired'

export interface RunnerPausedRole {
  role: string
  taskId: string
  taskKey: string
  runId: string
  worktreePath: string
  reason: RunnerPauseReason
  exitCode?: number | null
  lastStderrLine?: string
  target?: WorkerTargetInfo
  ptyPreserved?: boolean
}

export type CircuitBreakerReason = 'consecutive_no_progress' | 'dispatch_rate_limit'

export interface TaskCircuitBreakerEntry {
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
  roles: Record<string, RunnerRoleLimitConfig>
  cooldownMs: number
  circuitBreakerMaxNoProgress?: number
  circuitBreakerMaxDispatchesInWindow?: number
  circuitBreakerWindowMs?: number
  circuitBreakerBackoffMs?: number
}

export interface RunnerState {
  readonly activeSlots: ReadonlyMap<string, RunnerSlot>
  readonly operatorStoppedTaskIds: ReadonlySet<string>
  readonly drainingRoles: ReadonlySet<string>
  readonly pendingRedrainRoles: ReadonlySet<string>
  readonly pendingRedrainByTaskId: ReadonlyMap<string, ReadonlySet<string>>
  readonly lastLaunchByTaskRole: ReadonlyMap<string, number>
  readonly pausedRoles: ReadonlyMap<string, RunnerPausedRole>
  readonly circuitBreakers: ReadonlyMap<string, TaskCircuitBreakerEntry>
  readonly lastBoardStatuses: BoardSnapshot['board']['statuses']
}

export interface DispatchCandidateInput {
  taskId: string
  role: string
  taskKey: string
  runId: string
  repoRoot: string
  status?: string
  cursor?: number | string | null
}

export type DispatchRejectReason =
  | 'unconfigured_role'
  | 'role_paused'
  | 'at_capacity'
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
}

export type SlotExitOutcome =
  | 'detached'
  | 'operator_stopped'
  | 'paused'
  | 'task_locked'
  | 'task_blocked'
  | 'no_progress'
  | 'circuit_breaker_tripped'
  | 'handoff'

export interface SlotExitResolution {
  state: RunnerState
  outcome: SlotExitOutcome
  removeWorktree: boolean
  rolesToDrain: string[]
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

export function createInitialRunnerState(): RunnerState {
  return {
    activeSlots: new Map(),
    operatorStoppedTaskIds: new Set(),
    drainingRoles: new Set(),
    pendingRedrainRoles: new Set(),
    pendingRedrainByTaskId: new Map(),
    lastLaunchByTaskRole: new Map(),
    pausedRoles: new Map(),
    circuitBreakers: new Map(),
    lastBoardStatuses: {},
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

export function countRoleActiveSlots(state: RunnerState, role: string): number {
  let count = 0
  for (const slot of state.activeSlots.values()) {
    if (slot.role === role) {
      count += 1
    }
  }
  return count
}

export function hasRoleCapacity(
  state: RunnerState,
  config: RunnerFsmConfig,
  roleFilter?: string,
): boolean {
  const rolesToCheck = roleFilter
    ? [roleFilter].filter((role) => Boolean(config.roles[role]))
    : Object.keys(config.roles)

  return rolesToCheck.some((role) => {
    const roleCfg = config.roles[role]
    if (!roleCfg || state.pausedRoles.has(role)) {
      return false
    }
    return countRoleActiveSlots(state, role) < roleCfg.max_concurrency
  })
}

export function updateBoardStatuses(
  state: RunnerState,
  statuses: BoardSnapshot['board']['statuses'],
): RunnerState {
  return {
    ...state,
    lastBoardStatuses: statuses,
  }
}

export function beginRoleDrain(
  state: RunnerState,
  role: string,
  config: RunnerFsmConfig,
): { state: RunnerState; action: 'start' | 'queued_redrain' | 'skip' } {
  const roleCfg = config.roles[role]
  if (!roleCfg || state.pausedRoles.has(role)) {
    return { state, action: 'skip' }
  }
  if (state.drainingRoles.has(role)) {
    const pendingRedrainRoles = new Set(state.pendingRedrainRoles)
    pendingRedrainRoles.add(role)
    return {
      state: { ...state, pendingRedrainRoles },
      action: 'queued_redrain',
    }
  }
  const drainingRoles = new Set(state.drainingRoles)
  drainingRoles.add(role)
  return {
    state: { ...state, drainingRoles },
    action: 'start',
  }
}

export function consumePendingRoleRedrain(
  state: RunnerState,
  role: string,
): { state: RunnerState; hadPending: boolean } {
  if (!state.pendingRedrainRoles.has(role)) {
    return { state, hadPending: false }
  }
  const pendingRedrainRoles = new Set(state.pendingRedrainRoles)
  pendingRedrainRoles.delete(role)
  return {
    state: { ...state, pendingRedrainRoles },
    hadPending: true,
  }
}

export function finishRoleDrain(state: RunnerState, role: string): RunnerState {
  const drainingRoles = new Set(state.drainingRoles)
  drainingRoles.delete(role)
  const pendingRedrainRoles = new Set(state.pendingRedrainRoles)
  pendingRedrainRoles.delete(role)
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
): { state: RunnerState; resumed: boolean } {
  const pausedRoles = new Map(state.pausedRoles)
  const resumed = pausedRoles.delete(role)
  if (!resumed) {
    return { state, resumed: false }
  }
  const circuitBreakers = new Map(state.circuitBreakers)
  for (const [key, entry] of circuitBreakers) {
    if (entry.role === role) {
      circuitBreakers.delete(key)
    }
  }
  return {
    state: { ...state, pausedRoles, circuitBreakers },
    resumed: true,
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
  const { taskId, role, taskKey, runId, repoRoot, status } = input
  const roleConfig = config.roles[role]
  if (!roleConfig) {
    return { accepted: false, state, reason: 'unconfigured_role' }
  }

  if (state.pausedRoles.has(role)) {
    return {
      accepted: false,
      state,
      reason: 'role_paused',
      log: `Role "${role}" is paused; skipping ${taskId} (no retry loop).`,
    }
  }

  if (countRoleActiveSlots(state, role) >= roleConfig.max_concurrency) {
    return { accepted: false, state, reason: 'at_capacity' }
  }

  const activeSlot = state.activeSlots.get(taskId)
  if (activeSlot) {
    if (activeSlot.role !== role) {
      const pendingRedrainByTaskId = new Map(state.pendingRedrainByTaskId)
      const existing = new Set(pendingRedrainByTaskId.get(taskId) ?? [])
      existing.add(role)
      pendingRedrainByTaskId.set(taskId, existing)
      return {
        accepted: false,
        state: { ...state, pendingRedrainByTaskId },
        reason: 'slot_active',
      }
    }
    return { accepted: false, state, reason: 'slot_active' }
  }

  const key = taskRoleKey(taskId, role)
  const windowMs = config.circuitBreakerWindowMs ?? DEFAULT_CIRCUIT_BREAKER_WINDOW_MS
  const maxDispatches =
    config.circuitBreakerMaxDispatchesInWindow ?? DEFAULT_CIRCUIT_BREAKER_MAX_DISPATCHES
  const backoffMs = config.circuitBreakerBackoffMs ?? DEFAULT_CIRCUIT_BREAKER_BACKOFF_MS

  const existingBreaker = state.circuitBreakers.get(key)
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
      taskId,
      taskKey,
      role,
      consecutiveNoProgress: 0,
      recentDispatches: activeBreaker.recentDispatches.filter((ts) => now - ts < windowMs),
    }
    const nextBreakers = new Map(circuitBreakers)
    nextBreakers.set(key, activeBreaker)
    circuitBreakers = nextBreakers
  }

  const recentDispatches = (activeBreaker?.recentDispatches ?? []).filter(
    (ts) => now - ts < windowMs,
  )
  if (recentDispatches.length >= maxDispatches) {
    const trippedEntry: TaskCircuitBreakerEntry = {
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
    nextBreakers.set(key, trippedEntry)
    return {
      accepted: false,
      state: { ...state, circuitBreakers: nextBreakers },
      reason: 'circuit_breaker_tripped',
      circuitBreaker: trippedEntry,
      warning: `Warning: circuit breaker tripped for ${taskKey} (${role}) after >${String(maxDispatches)} dispatches within ${String(Math.round(windowMs / 60_000))}m; backing off for ${String(Math.round(backoffMs / 1000))}s.`,
    }
  }

  const lastLaunch = state.lastLaunchByTaskRole.get(key)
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
  lastLaunchByTaskRole.set(key, now)

  const nextBreakers = new Map(circuitBreakers)
  nextBreakers.set(key, {
    taskId,
    taskKey,
    role,
    consecutiveNoProgress: activeBreaker?.consecutiveNoProgress ?? 0,
    recentDispatches: [...recentDispatches, now],
  })

  return {
    accepted: true,
    state: {
      ...state,
      activeSlots,
      lastLaunchByTaskRole,
      circuitBreakers: nextBreakers,
    },
    slot,
  }
}

export interface InteractiveSlotCheckInput {
  slot: RunnerSlot
  observation: SlotExitTaskObservation
  unclaimedStartupTimeoutMs?: number
}

export type InteractiveSlotCheckAction = 'continue' | 'handoff' | 'task_locked' | 'paused'

export interface InteractiveSlotCheckResolution {
  state: RunnerState
  action: InteractiveSlotCheckAction
  closePty: boolean
  preserveWorktree: boolean
  rolesToDrain: string[]
  statusChange?: {
    state: Osc7501State
    meta?: Osc7501Metadata
  }
  pausedRole?: RunnerPausedRole
  otherLeaseRun?: string | null
  taskStatus?: string
}

export function updateSlotDetails(
  state: RunnerState,
  taskId: string,
  patch: Partial<
    Pick<RunnerSlot, 'worktreePath' | 'inPlace' | 'target' | 'interactive' | 'claimedSeen'>
  >,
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

function releaseSlotFromState(
  state: RunnerState,
  taskId: string,
): { state: RunnerState; deferredRoles: string[] } {
  const operatorStoppedTaskIds = new Set(state.operatorStoppedTaskIds)
  operatorStoppedTaskIds.delete(taskId)

  const deferredSet = state.pendingRedrainByTaskId.get(taskId)
  const deferredRoles = deferredSet ? [...deferredSet] : []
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
    deferredRoles,
  }
}

export function isCleanInteractiveHandoff(
  slot: RunnerSlot,
  observation: SlotExitTaskObservation,
  boardStatuses: BoardSnapshot['board']['statuses'],
): boolean {
  const statusMeta = observation.status ? boardStatuses[observation.status] : undefined
  if (statusMeta?.kind === 'completed') {
    return true
  }
  if (observation.assigneeKind === 'human') {
    return true
  }
  if (observation.role && observation.role !== slot.role) {
    return true
  }
  if (
    observation.status &&
    slot.dispatchedStatus &&
    observation.status !== slot.dispatchedStatus &&
    statusMeta?.kind !== 'working'
  ) {
    return true
  }
  if (
    !slot.dispatchedStatus &&
    observation.status &&
    statusMeta?.kind !== 'working' &&
    hasTaskAdvanced(slot, observation, boardStatuses)
  ) {
    return true
  }
  return false
}

export function evaluateInteractiveSlotObservation(
  state: RunnerState,
  input: InteractiveSlotCheckInput,
  config: RunnerFsmConfig,
  now: number,
): InteractiveSlotCheckResolution {
  const { slot, observation } = input
  const unclaimedTimeoutMs = input.unclaimedStartupTimeoutMs ?? DEFAULT_UNCLAIMED_STARTUP_TIMEOUT_MS

  let nextState = state
  if (observation.boardStatuses) {
    nextState = updateBoardStatuses(nextState, observation.boardStatuses)
  }

  const boardStatuses = observation.boardStatuses ?? nextState.lastBoardStatuses
  const taskStatus = observation.status
  const handoffTargetRole = observation.role ?? undefined

  const isBlocked = taskStatus?.toLowerCase() === 'blocked'
  const leasedByUs = observation.leaseRun === slot.runId
  const leasedByOther =
    (typeof observation.leaseRun === 'string' &&
      observation.leaseRun.length > 0 &&
      observation.leaseRun !== slot.runId) ||
    (!leasedByUs && observation.leased === true)
  const otherLeaseRun =
    observation.leaseRun && observation.leaseRun !== slot.runId ? observation.leaseRun : null

  const buildRolesToDrain = (deferredRoles: string[]): string[] => {
    const ordered = new Set<string>()
    if (handoffTargetRole && config.roles[handoffTargetRole]) {
      ordered.add(handoffTargetRole)
    }
    for (const deferredRole of deferredRoles) {
      if (config.roles[deferredRole]) {
        ordered.add(deferredRole)
      }
    }
    if (config.roles[slot.role]) {
      ordered.add(slot.role)
    }
    for (const configuredRole of Object.keys(config.roles)) {
      ordered.add(configuredRole)
    }
    return [...ordered]
  }

  const pauseInteractiveRole = (reason: RunnerPauseReason): InteractiveSlotCheckResolution => {
    const pausedRole: RunnerPausedRole = {
      role: slot.role,
      taskId: slot.taskId,
      taskKey: slot.taskKey,
      runId: slot.runId,
      worktreePath: slot.worktreePath,
      reason,
      ptyPreserved: true,
      ...(slot.target ? { target: slot.target } : {}),
    }
    const released = releaseSlotFromState(nextState, slot.taskId)
    const pausedRoles = new Map(released.state.pausedRoles)
    pausedRoles.set(slot.role, pausedRole)

    return {
      state: { ...released.state, pausedRoles },
      action: 'paused',
      closePty: false,
      preserveWorktree: true,
      rolesToDrain: [],
      pausedRole,
      ...(taskStatus !== undefined ? { taskStatus } : {}),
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

  const completeInteractiveHandoff = (): InteractiveSlotCheckResolution => {
    const released = releaseSlotFromState(nextState, slot.taskId)
    nextState = released.state
    const deferredRoles = released.deferredRoles

    const slotKey = taskRoleKey(slot.taskId, slot.role)
    const circuitBreakers = new Map(nextState.circuitBreakers)
    const prevBreaker = circuitBreakers.get(slotKey)
    if (prevBreaker) {
      circuitBreakers.set(slotKey, {
        taskId: prevBreaker.taskId,
        taskKey: prevBreaker.taskKey,
        role: prevBreaker.role,
        consecutiveNoProgress: 0,
        recentDispatches: prevBreaker.recentDispatches,
      })
    }

    const lastLaunchByTaskRole = new Map(nextState.lastLaunchByTaskRole)
    if (handoffTargetRole && handoffTargetRole !== slot.role) {
      lastLaunchByTaskRole.delete(taskRoleKey(slot.taskId, handoffTargetRole))
    }
    for (const deferredRole of deferredRoles) {
      if (deferredRole !== slot.role) {
        lastLaunchByTaskRole.delete(taskRoleKey(slot.taskId, deferredRole))
      }
    }

    return {
      state: {
        ...nextState,
        circuitBreakers,
        lastLaunchByTaskRole,
      },
      action: 'handoff',
      closePty: true,
      preserveWorktree: true,
      rolesToDrain: buildRolesToDrain(deferredRoles),
      ...(taskStatus !== undefined ? { taskStatus } : {}),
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

  if (isBlocked) {
    return pauseInteractiveRole('blocked')
  }

  if (leasedByUs) {
    if (!slot.claimedSeen) {
      nextState = updateSlotDetails(nextState, slot.taskId, { claimedSeen: true })
    }
    return {
      state: nextState,
      action: 'continue',
      closePty: false,
      preserveWorktree: true,
      rolesToDrain: [],
      ...(taskStatus !== undefined ? { taskStatus } : {}),
    }
  }

  if (leasedByOther) {
    if (slot.claimedSeen) {
      // If the task moved to another role and that role already claimed it, we handed off cleanly.
      if (observation.role && observation.role !== slot.role) {
        return completeInteractiveHandoff()
      }
      // Same role re-claimed it after our lease expired.
      return pauseInteractiveRole('lease_expired')
    }
    const released = releaseSlotFromState(nextState, slot.taskId)
    return {
      state: released.state,
      action: 'task_locked',
      closePty: true,
      preserveWorktree: false,
      rolesToDrain: buildRolesToDrain(released.deferredRoles),
      otherLeaseRun,
      ...(taskStatus !== undefined ? { taskStatus } : {}),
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

  // Neither leased by us nor by another worker: check for clean handoff / completion.
  if (isCleanInteractiveHandoff(slot, observation, boardStatuses)) {
    return completeInteractiveHandoff()
  }

  // We previously saw our own lease, and now it is gone without handoff -> lease expiry.
  if (slot.claimedSeen) {
    return pauseInteractiveRole('lease_expired')
  }

  // Never claimed yet: check unclaimed startup grace window (~90s).
  if (now - slot.startedAt >= unclaimedTimeoutMs) {
    return pauseInteractiveRole('unclaimed_timeout')
  }

  return {
    state: nextState,
    action: 'continue',
    closePty: false,
    preserveWorktree: true,
    rolesToDrain: [],
    ...(taskStatus !== undefined ? { taskStatus } : {}),
  }
}

export function resolveSlotExit(
  state: RunnerState,
  input: SlotExitInput,
  config: RunnerFsmConfig,
  now: number,
): SlotExitResolution {
  const { slot, exitCode, signal, lastStderrLine, observation } = input

  if (signal === 'DETACHED') {
    const released = releaseSlotFromState(state, slot.taskId)
    return {
      state: released.state,
      outcome: 'detached',
      removeWorktree: false,
      rolesToDrain: [],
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

  let nextState = state
  if (observation?.boardStatuses) {
    nextState = updateBoardStatuses(nextState, observation.boardStatuses)
  }

  const boardStatuses = observation?.boardStatuses ?? nextState.lastBoardStatuses
  const taskStatus = observation?.status
  const handoffTargetRole = observation?.role ?? undefined
  const taskBlockers = observation?.blockers ?? []

  let stillLeasedByUs = false
  let leasedByOther = false
  let otherLeaseRun: string | null = null

  if (!observation) {
    stillLeasedByUs = true
  } else if (observation.leaseRun === slot.runId) {
    stillLeasedByUs = true
  } else if (observation.leaseRun && observation.leaseRun !== slot.runId) {
    leasedByOther = true
    otherLeaseRun = observation.leaseRun
  } else if (observation.leased === true) {
    leasedByOther = true
  }

  const isBlocked = taskStatus?.toLowerCase() === 'blocked'
  const crashed = exitCode !== 0

  if (isBlocked || crashed || stillLeasedByUs) {
    const reason: RunnerPausedRole['reason'] = isBlocked
      ? 'blocked'
      : crashed
        ? 'crash_without_handoff'
        : 'exit_without_handoff'

    const pausedRole: RunnerPausedRole = {
      role: slot.role,
      taskId: slot.taskId,
      taskKey: slot.taskKey,
      runId: slot.runId,
      worktreePath: slot.worktreePath,
      reason,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(lastStderrLine ? { lastStderrLine } : {}),
      ...(slot.interactive ? { ptyPreserved: true } : {}),
      ...(slot.target ? { target: slot.target } : {}),
    }

    const released = releaseSlotFromState(nextState, slot.taskId)
    const pausedRoles = new Map(released.state.pausedRoles)
    pausedRoles.set(slot.role, pausedRole)

    return {
      state: { ...released.state, pausedRoles },
      outcome: 'paused',
      removeWorktree: false,
      rolesToDrain: [],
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
  const deferredRoles = released.deferredRoles

  const buildRolesToDrain = (): string[] => {
    const ordered = new Set<string>()
    if (handoffTargetRole && config.roles[handoffTargetRole]) {
      ordered.add(handoffTargetRole)
    }
    for (const deferredRole of deferredRoles) {
      if (config.roles[deferredRole]) {
        ordered.add(deferredRole)
      }
    }
    if (config.roles[slot.role]) {
      ordered.add(slot.role)
    }
    for (const configuredRole of Object.keys(config.roles)) {
      ordered.add(configuredRole)
    }
    return [...ordered]
  }

  if (leasedByOther) {
    return {
      state: nextState,
      outcome: 'task_locked',
      removeWorktree: true,
      rolesToDrain: buildRolesToDrain(),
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

  const hasBlockers = taskBlockers.length > 0
  if (hasBlockers) {
    return {
      state: nextState,
      outcome: 'task_blocked',
      removeWorktree: true,
      rolesToDrain: [],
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

  const advanced = observation
    ? slot.interactive
      ? isCleanInteractiveHandoff(slot, observation, boardStatuses)
      : hasTaskAdvanced(slot, observation, boardStatuses)
    : false
  if (!advanced) {
    if (slot.interactive) {
      const reason: RunnerPauseReason = slot.claimedSeen ? 'lease_expired' : 'exit_without_handoff'
      const pausedRole: RunnerPausedRole = {
        role: slot.role,
        taskId: slot.taskId,
        taskKey: slot.taskKey,
        runId: slot.runId,
        worktreePath: slot.worktreePath,
        reason,
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(lastStderrLine ? { lastStderrLine } : {}),
        ptyPreserved: true,
        ...(slot.target ? { target: slot.target } : {}),
      }
      const pausedRoles = new Map(nextState.pausedRoles)
      pausedRoles.set(slot.role, pausedRole)
      return {
        state: { ...nextState, pausedRoles },
        outcome: 'paused',
        removeWorktree: false,
        rolesToDrain: [],
        pausedRole,
        ...(taskStatus !== undefined ? { taskStatus } : {}),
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

    const key = taskRoleKey(slot.taskId, slot.role)
    const windowMs = config.circuitBreakerWindowMs ?? DEFAULT_CIRCUIT_BREAKER_WINDOW_MS
    const maxNoProgress =
      config.circuitBreakerMaxNoProgress ?? DEFAULT_CIRCUIT_BREAKER_MAX_NO_PROGRESS
    const backoffMs = config.circuitBreakerBackoffMs ?? DEFAULT_CIRCUIT_BREAKER_BACKOFF_MS

    const prev = nextState.circuitBreakers.get(key)
    const consecutiveNoProgress = (prev?.consecutiveNoProgress ?? 0) + 1
    const recentDispatches = (prev?.recentDispatches ?? []).filter((ts) => now - ts < windowMs)
    const tripped = consecutiveNoProgress >= maxNoProgress

    const updatedBreaker: TaskCircuitBreakerEntry = {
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
    circuitBreakers.set(key, updatedBreaker)

    return {
      state: { ...nextState, circuitBreakers },
      outcome: tripped ? 'circuit_breaker_tripped' : 'no_progress',
      removeWorktree: true,
      rolesToDrain: [],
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
  const slotKey = taskRoleKey(slot.taskId, slot.role)
  const circuitBreakers = new Map(nextState.circuitBreakers)
  const prevBreaker = circuitBreakers.get(slotKey)
  if (prevBreaker) {
    circuitBreakers.set(slotKey, {
      taskId: prevBreaker.taskId,
      taskKey: prevBreaker.taskKey,
      role: prevBreaker.role,
      consecutiveNoProgress: 0,
      recentDispatches: prevBreaker.recentDispatches,
    })
  }

  // Clear cooldown for cross-role handoff targets & deferred roles so follow-on work dispatches immediately
  const lastLaunchByTaskRole = new Map(nextState.lastLaunchByTaskRole)
  if (handoffTargetRole && handoffTargetRole !== slot.role) {
    lastLaunchByTaskRole.delete(taskRoleKey(slot.taskId, handoffTargetRole))
  }
  for (const deferredRole of deferredRoles) {
    if (deferredRole !== slot.role) {
      lastLaunchByTaskRole.delete(taskRoleKey(slot.taskId, deferredRole))
    }
  }

  return {
    state: {
      ...nextState,
      circuitBreakers,
      lastLaunchByTaskRole,
    },
    outcome: 'handoff',
    removeWorktree: !slot.interactive,
    rolesToDrain: buildRolesToDrain(),
    ...(taskStatus !== undefined ? { taskStatus } : {}),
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
