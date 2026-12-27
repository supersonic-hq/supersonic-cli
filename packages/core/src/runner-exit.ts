import type { BoardSnapshot } from './mcp-client'
import {
  DEFAULT_CIRCUIT_BREAKER_BACKOFF_MS,
  DEFAULT_CIRCUIT_BREAKER_MAX_NO_PROGRESS,
  DEFAULT_CIRCUIT_BREAKER_WINDOW_MS,
  boardRoleKey,
  getBoardRoleConfig,
  getBoardRolesMap,
  normalizeCursor,
  resolveConfigDefaultBoardId,
  taskBoardRoleKey,
  taskRoleKey,
  updateBoardStatuses,
  type ActiveSlotObservationKind,
  type ActiveSlotObservationOptions,
  type BoardRoleTarget,
  type RunnerFsmConfig,
  type RunnerPausedRole,
  type RunnerSlot,
  type RunnerState,
  type SlotExitInput,
  type SlotExitResolution,
  type SlotExitTaskObservation,
  type TaskCircuitBreakerEntry,
} from './runner-state'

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
