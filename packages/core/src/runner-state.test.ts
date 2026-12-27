import { describe, expect, it } from 'vitest'
import {
  classifyActiveSlotObservation,
  hasConfirmedHandoff,
  hasTaskAdvanced,
  isConfirmedSlotLeaseExpired,
  isConfirmedSlotPostHandoff,
  resolveSlotExit,
} from './runner-exit'
import {
  DEFAULT_BOARD_ID,
  DEFAULT_LEASE_EXPIRED_GRACE_MS,
  DEFAULT_POST_HANDOFF_GRACE_MS,
  abortDispatch,
  beginRoleDrain,
  boardRoleKey,
  consumePendingRoleRedrain,
  countBoardRoleActiveSlots,
  countRoleActiveSlots,
  countTotalActiveSlots,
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
  normalizeCursor,
  resumePausedRole,
  tryBeginDispatch,
  updateBoardStatuses,
  updateSlotDetails,
  type RunnerFsmConfig,
} from './runner-state'

const BOARD_STATUSES = {
  Backlog: { kind: 'waiting', role: null },
  Ready: { kind: 'claimable', role: null },
  'In progress': { kind: 'working', role: null },
  'In review': { kind: 'claimable', role: null },
  Done: { kind: 'completed', role: null },
}

const DEFAULT_CONFIG: RunnerFsmConfig = {
  roles: {
    developer: { agent: 'codex', max_concurrency: 1, worktree: true },
    reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
  },
  cooldownMs: 30_000,
}

describe('runner-state pure FSM', () => {
  it('trusts server-computed claimable boolean and falls back safely when omitted', () => {
    expect(
      isTaskClaimable(
        {
          status: 'Ready',
          claimable: true,
          leased: false,
          lease_run: null,
          assignee_kind: 'role',
          blockers: [],
        },
        BOARD_STATUSES,
      ),
    ).toBe(true)

    expect(
      isTaskClaimable(
        {
          status: 'Ready',
          claimable: false,
          leased: false,
          lease_run: null,
          assignee_kind: 'role',
          blockers: [],
        },
        BOARD_STATUSES,
      ),
    ).toBe(false)

    // Fallback when claimable is undefined
    expect(
      isTaskClaimable(
        {
          status: 'Ready',
          leased: false,
          lease_run: null,
          assignee_kind: 'role',
          blockers: [],
        },
        BOARD_STATUSES,
      ),
    ).toBe(true)

    expect(
      isTaskClaimable(
        {
          status: 'Ready',
          leased: false,
          lease_run: null,
          assignee_kind: 'human',
          blockers: [],
        },
        BOARD_STATUSES,
      ),
    ).toBe(false)

    expect(
      isTaskClaimable(
        {
          status: 'Ready',
          leased: false,
          lease_run: null,
          assignee_kind: 'role',
          blockers: ['ENG-1'],
        },
        BOARD_STATUSES,
      ),
    ).toBe(false)

    expect(
      isTaskClaimable(
        {
          status: 'In progress',
          leased: false,
          lease_run: null,
          assignee_kind: 'role',
          blockers: [],
        },
        BOARD_STATUSES,
      ),
    ).toBe(false)
  })

  it('tracks re-entrant role draining and pending redrain flags purely', () => {
    let state = createInitialRunnerState()

    const first = beginRoleDrain(state, 'developer', DEFAULT_CONFIG)
    expect(first.action).toBe('start')
    state = first.state

    const second = beginRoleDrain(state, 'developer', DEFAULT_CONFIG)
    expect(second.action).toBe('queued_redrain')
    state = second.state

    const consumed = consumePendingRoleRedrain(state, 'developer')
    expect(consumed.hadPending).toBe(true)
    state = consumed.state

    const consumedAgain = consumePendingRoleRedrain(state, 'developer')
    expect(consumedAgain.hadPending).toBe(false)

    state = finishRoleDrain(state, 'developer')
    expect(state.drainingRoles.has(boardRoleKey(DEFAULT_BOARD_ID, 'developer'))).toBe(false)

    const unknown = beginRoleDrain(state, 'unknown', DEFAULT_CONFIG)
    expect(unknown.action).toBe('skip')
  })

  it('records pendingRedrain when task.claimable arrives for a different role while slot is active, and drains it on exit', () => {
    let state = updateBoardStatuses(createInitialRunnerState(), BOARD_STATUSES)

    const dispatched = tryBeginDispatch(
      state,
      {
        taskId: 't-1',
        role: 'developer',
        taskKey: 'ENG-1',
        runId: 'run-dev-1',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 10,
      },
      DEFAULT_CONFIG,
      1_000,
    )
    expect(dispatched.accepted).toBe(true)
    if (!dispatched.accepted) {
      throw new Error('expected dispatch accepted')
    }
    state = dispatched.state
    expect(countRoleActiveSlots(state, 'developer')).toBe(1)
    expect(hasRoleCapacity(state, DEFAULT_CONFIG, 'developer')).toBe(false)
    expect(hasRoleCapacity(state, DEFAULT_CONFIG, 'reviewer')).toBe(true)

    // Handoff SSE event arrives for reviewer BEFORE developer process exits
    const deferredAttempt = tryBeginDispatch(
      state,
      {
        taskId: 't-1',
        role: 'reviewer',
        taskKey: 'ENG-1',
        runId: 'run-rev-ignored',
        repoRoot: '/repo',
        status: 'In review',
        cursor: 12,
      },
      DEFAULT_CONFIG,
      2_000,
    )
    expect(deferredAttempt.accepted).toBe(false)
    if (deferredAttempt.accepted) {
      throw new Error('expected active slot rejection')
    }
    expect(deferredAttempt.reason).toBe('slot_active')
    state = deferredAttempt.state
    expect(
      state.pendingRedrainByTaskId.get('t-1')?.has(boardRoleKey(DEFAULT_BOARD_ID, 'reviewer')),
    ).toBe(true)

    // Developer exits after handoff (cursor advanced 10 -> 12)
    const exitRes = resolveSlotExit(
      state,
      {
        slot: dispatched.slot,
        exitCode: 0,
        observation: {
          status: 'In review',
          role: 'reviewer',
          assigneeKind: 'role',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: 12,
        },
      },
      DEFAULT_CONFIG,
      3_000,
    )

    expect(exitRes.outcome).toBe('handoff')
    expect(exitRes.removeWorktree).toBe(true)
    expect(exitRes.rolesToDrain[0]).toBe('reviewer')
    expect(exitRes.state.activeSlots.size).toBe(0)
    expect(exitRes.state.pendingRedrainByTaskId.size).toBe(0)
  })

  it('uses cursor-based handoff detection when cursor is present and detects no-op exits accurately', () => {
    const slot = {
      boardId: DEFAULT_BOARD_ID,
      role: 'developer',
      agent: 'codex',
      taskId: 't-1',
      taskKey: 'ENG-1',
      runId: 'run-1',
      worktreePath: '/repo/.wt/ENG-1',
      inPlace: false,
      startedAt: 1_000,
      dispatchedStatus: 'Ready',
      dispatchedCursor: '42',
    }

    // Same cursor -> no progress
    expect(
      hasTaskAdvanced(
        slot,
        { status: 'Ready', role: 'developer', assigneeKind: 'role', blockers: [], cursor: 42 },
        BOARD_STATUSES,
      ),
    ).toBe(false)

    // Advanced cursor -> progress even if status/role returned to Ready/developer
    expect(
      hasTaskAdvanced(
        slot,
        { status: 'Ready', role: 'developer', assigneeKind: 'role', blockers: [], cursor: 45 },
        BOARD_STATUSES,
      ),
    ).toBe(true)

    expect(normalizeCursor(null)).toBeUndefined()
    expect(normalizeCursor('  ')).toBeUndefined()
    expect(normalizeCursor(123)).toBe('123')
  })

  it('trips per-(taskId, role) circuit breaker after 2 consecutive no-op exits and recovers after backoff', () => {
    const cfg: RunnerFsmConfig = {
      ...DEFAULT_CONFIG,
      cooldownMs: 1_000,
      circuitBreakerBackoffMs: 60_000,
    }
    let state = updateBoardStatuses(createInitialRunnerState(), BOARD_STATUSES)

    // Dispatch 1 -> exits 0 without advancing cursor
    const d1 = tryBeginDispatch(
      state,
      {
        taskId: 't-loop',
        role: 'developer',
        taskKey: 'ENG-9',
        runId: 'run-1',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 100,
      },
      cfg,
      10_000,
    )
    expect(d1.accepted).toBe(true)
    if (!d1.accepted) {
      throw new Error('expected d1 accepted')
    }
    state = d1.state

    const e1 = resolveSlotExit(
      state,
      {
        slot: d1.slot,
        exitCode: 0,
        observation: {
          status: 'Ready',
          role: 'developer',
          assigneeKind: 'role',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: 100,
        },
      },
      cfg,
      11_000,
    )
    expect(e1.outcome).toBe('no_progress')
    expect(e1.rolesToDrain).toEqual([])
    expect(e1.circuitBreaker?.consecutiveNoProgress).toBe(1)
    expect(e1.circuitBreaker?.trippedAt).toBeUndefined()
    state = e1.state

    // Dispatch 2 (after cooldown) -> exits 0 without advancing cursor again -> trips breaker!
    const d2 = tryBeginDispatch(
      state,
      {
        taskId: 't-loop',
        role: 'developer',
        taskKey: 'ENG-9',
        runId: 'run-2',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 100,
      },
      cfg,
      15_000,
    )
    expect(d2.accepted).toBe(true)
    if (!d2.accepted) {
      throw new Error('expected d2 accepted')
    }
    state = d2.state

    const e2 = resolveSlotExit(
      state,
      {
        slot: d2.slot,
        exitCode: 0,
        observation: {
          status: 'Ready',
          role: 'developer',
          assigneeKind: 'role',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: 100,
        },
      },
      cfg,
      16_000,
    )
    expect(e2.outcome).toBe('circuit_breaker_tripped')
    expect(e2.warning).toContain('Warning: circuit breaker tripped')
    expect(e2.warning).toContain('ENG-9')
    expect(e2.rolesToDrain).toEqual([])
    state = e2.state
    expect(getTrippedCircuitBreakers(state, 20_000)).toHaveLength(1)

    // Dispatch 3 while breaker is open -> blocked!
    const d3 = tryBeginDispatch(
      state,
      {
        taskId: 't-loop',
        role: 'developer',
        taskKey: 'ENG-9',
        runId: 'run-3',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 100,
      },
      cfg,
      30_000,
    )
    expect(d3.accepted).toBe(false)
    if (d3.accepted) {
      throw new Error('expected circuit breaker open')
    }
    expect(d3.reason).toBe('circuit_breaker_open')

    // After backoff expires (16_000 + 60_000 = 76_000), dispatch is allowed again
    const d4 = tryBeginDispatch(
      state,
      {
        taskId: 't-loop',
        role: 'developer',
        taskKey: 'ENG-9',
        runId: 'run-4',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 100,
      },
      cfg,
      80_000,
    )
    expect(d4.accepted).toBe(true)
  })

  it('trips circuit breaker when >3 dispatches occur within 5 minutes for the same (taskId, role)', () => {
    const cfg: RunnerFsmConfig = {
      ...DEFAULT_CONFIG,
      cooldownMs: 1_000,
      circuitBreakerWindowMs: 300_000,
      circuitBreakerMaxDispatchesInWindow: 3,
      circuitBreakerBackoffMs: 120_000,
    }
    let state = updateBoardStatuses(createInitialRunnerState(), BOARD_STATUSES)

    for (let i = 1; i <= 3; i += 1) {
      const t = i * 10_000
      const d = tryBeginDispatch(
        state,
        {
          taskId: 't-flappy',
          role: 'developer',
          taskKey: 'ENG-77',
          runId: `run-${String(i)}`,
          repoRoot: '/repo',
          status: 'Ready',
          cursor: i,
        },
        cfg,
        t,
      )
      expect(d.accepted).toBe(true)
      if (!d.accepted) {
        throw new Error('expected accepted')
      }
      const exit = resolveSlotExit(
        d.state,
        {
          slot: d.slot,
          exitCode: 0,
          observation: {
            status: 'In review',
            role: 'reviewer',
            assigneeKind: 'role',
            blockers: [],
            leased: false,
            leaseRun: null,
            cursor: i + 100,
          },
        },
        cfg,
        t + 1_000,
      )
      expect(exit.outcome).toBe('handoff')
      state = exit.state
    }

    // 4th dispatch within 5 minutes trips rate-limit circuit breaker
    const d4 = tryBeginDispatch(
      state,
      {
        taskId: 't-flappy',
        role: 'developer',
        taskKey: 'ENG-77',
        runId: 'run-4',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 200,
      },
      cfg,
      40_000,
    )
    expect(d4.accepted).toBe(false)
    if (d4.accepted) {
      throw new Error('expected circuit breaker tripped')
    }
    expect(d4.reason).toBe('circuit_breaker_tripped')
    expect(d4.warning).toContain('Warning: circuit breaker tripped')
    expect(d4.circuitBreaker?.reason).toBe('dispatch_rate_limit')
  })

  it('handles operator stop, detached exit, abortDispatch, updateSlotDetails, and resumePausedRole', () => {
    let state = createInitialRunnerState()
    const d = tryBeginDispatch(
      state,
      {
        taskId: 't-op',
        role: 'developer',
        taskKey: 'ENG-5',
        runId: 'run-op',
        repoRoot: '/repo',
      },
      DEFAULT_CONFIG,
      1_000,
    )
    expect(d.accepted).toBe(true)
    if (!d.accepted) {
      throw new Error('expected accepted')
    }
    state = updateSlotDetails(d.state, 't-op', { worktreePath: '/repo/.wt/ENG-5', inPlace: false })
    expect(state.activeSlots.get('t-op')?.worktreePath).toBe('/repo/.wt/ENG-5')

    const stopped = markSlotOperatorStopped(state, 't-op')
    expect(stopped.marked).toBe(true)
    const opExit = resolveSlotExit(
      stopped.state,
      { slot: state.activeSlots.get('t-op')!, exitCode: 1, observation: null },
      DEFAULT_CONFIG,
      2_000,
    )
    expect(opExit.outcome).toBe('operator_stopped')
    expect(opExit.state.activeSlots.size).toBe(0)

    // Crash pauses role, resumePausedRole unpauses it
    const d2 = tryBeginDispatch(
      opExit.state,
      {
        taskId: 't-crash',
        role: 'developer',
        taskKey: 'ENG-6',
        runId: 'run-crash',
        repoRoot: '/repo',
      },
      DEFAULT_CONFIG,
      50_000,
    )
    expect(d2.accepted).toBe(true)
    if (!d2.accepted) {
      throw new Error('expected accepted')
    }
    const crashExit = resolveSlotExit(
      d2.state,
      { slot: d2.slot, exitCode: 2, lastStderrLine: 'boom', observation: null },
      DEFAULT_CONFIG,
      51_000,
    )
    expect(crashExit.outcome).toBe('paused')
    expect(crashExit.pausedRole?.reason).toBe('crash_without_handoff')
    expect(crashExit.state.pausedRoles.has(boardRoleKey(DEFAULT_BOARD_ID, 'developer'))).toBe(true)

    const resumed = resumePausedRole(crashExit.state, 'developer')
    expect(resumed.resumed).toBe(true)
    expect(resumed.state.pausedRoles.size).toBe(0)

    // Detached and abortDispatch
    const d3 = tryBeginDispatch(
      resumed.state,
      {
        taskId: 't-det',
        role: 'reviewer',
        taskKey: 'ENG-7',
        runId: 'run-det',
        repoRoot: '/repo',
      },
      DEFAULT_CONFIG,
      60_000,
    )
    expect(d3.accepted).toBe(true)
    if (!d3.accepted) {
      throw new Error('expected accepted')
    }
    const detached = resolveSlotExit(
      d3.state,
      { slot: d3.slot, exitCode: 0, signal: 'DETACHED', observation: null },
      DEFAULT_CONFIG,
      61_000,
    )
    expect(detached.outcome).toBe('detached')

    const d4 = tryBeginDispatch(
      detached.state,
      {
        taskId: 't-abort',
        role: 'reviewer',
        taskKey: 'ENG-8',
        runId: 'run-abort',
        repoRoot: '/repo',
      },
      DEFAULT_CONFIG,
      100_000,
    )
    expect(d4.accepted).toBe(true)
    if (!d4.accepted) {
      throw new Error('expected accepted')
    }
    const aborted = abortDispatch(d4.state, 't-abort')
    expect(aborted.activeSlots.size).toBe(0)
  })

  it('releases slot without pausing role on observation_unavailable when exitCode is 0, but still pauses on non-zero exit', () => {
    let state = updateBoardStatuses(createInitialRunnerState(), BOARD_STATUSES)

    const d1 = tryBeginDispatch(
      state,
      {
        taskId: 't-obs-0',
        role: 'developer',
        taskKey: 'ENG-306',
        runId: 'run-obs-0',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 10,
      },
      DEFAULT_CONFIG,
      1_000,
    )
    expect(d1.accepted).toBe(true)
    if (!d1.accepted) {
      throw new Error('expected dispatch accepted')
    }
    state = d1.state

    // Clean exit (exitCode 0) with null observation -> do NOT pause role, preserve worktree, return roles to drain
    const obsUnavailable = resolveSlotExit(
      state,
      {
        slot: d1.slot,
        exitCode: 0,
        observation: null,
      },
      DEFAULT_CONFIG,
      2_000,
    )
    expect(obsUnavailable.outcome).toBe('observation_unavailable')
    expect(obsUnavailable.removeWorktree).toBe(false)
    expect(obsUnavailable.state.activeSlots.size).toBe(0)
    expect(obsUnavailable.state.pausedRoles.size).toBe(0)
    expect(obsUnavailable.rolesToDrain).toContain('developer')
    expect(obsUnavailable.rolesToDrain).toContain('reviewer')
    expect(obsUnavailable.warning).toContain('could not verify post-exit task state')
    expect(obsUnavailable.statusChange?.meta?.reason).toBe('observation_unavailable')

    // Non-zero exit with null observation -> still pauses role with crash_without_handoff
    const d2 = tryBeginDispatch(
      obsUnavailable.state,
      {
        taskId: 't-obs-1',
        role: 'developer',
        taskKey: 'ENG-307',
        runId: 'run-obs-1',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 20,
      },
      DEFAULT_CONFIG,
      40_000,
    )
    expect(d2.accepted).toBe(true)
    if (!d2.accepted) {
      throw new Error('expected dispatch accepted')
    }

    const crashNoObs = resolveSlotExit(
      d2.state,
      {
        slot: d2.slot,
        exitCode: 1,
        lastStderrLine: 'unexpected EOF',
        observation: null,
      },
      DEFAULT_CONFIG,
      41_000,
    )
    expect(crashNoObs.outcome).toBe('paused')
    expect(crashNoObs.pausedRole?.reason).toBe('crash_without_handoff')
    expect(crashNoObs.state.pausedRoles.has(boardRoleKey(DEFAULT_BOARD_ID, 'developer'))).toBe(true)
  })

  it('honors confirmed handoffs on non-zero exit with a warning, while still pausing when non-zero exit has no handoff', () => {
    const statusesWithHuman = {
      ...BOARD_STATUSES,
      'Waiting for human': { kind: 'human' as const, role: null },
    }
    let state = updateBoardStatuses(createInitialRunnerState(), statusesWithHuman)

    // 1) Non-zero exit AFTER handoff to reviewer in In review -> resolves as handoff with warning
    const d1 = tryBeginDispatch(
      state,
      {
        taskId: 't-ho-1',
        role: 'developer',
        taskKey: 'ENG-310',
        runId: 'run-ho-1',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 10,
      },
      DEFAULT_CONFIG,
      1_000,
    )
    expect(d1.accepted).toBe(true)
    if (!d1.accepted) {
      throw new Error('expected dispatch accepted')
    }

    const handoffCrash = resolveSlotExit(
      d1.state,
      {
        slot: d1.slot,
        exitCode: 1,
        lastStderrLine: 'telemetry flush error',
        observation: {
          status: 'In review',
          role: 'reviewer',
          assigneeKind: 'role',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: 12,
        },
      },
      DEFAULT_CONFIG,
      2_000,
    )
    expect(handoffCrash.outcome).toBe('handoff')
    expect(handoffCrash.removeWorktree).toBe(true)
    expect(handoffCrash.state.pausedRoles.size).toBe(0)
    expect(handoffCrash.rolesToDrain[0]).toBe('reviewer')
    expect(handoffCrash.warning).toContain('exited with code 1 after completing handoff')
    expect(handoffCrash.warning).toContain('telemetry flush error')
    expect(handoffCrash.statusChange?.state).toBe('done')

    // 2) Non-zero exit AFTER handoff to Done or human -> also resolves as handoff
    const d2 = tryBeginDispatch(
      handoffCrash.state,
      {
        taskId: 't-ho-2',
        role: 'developer',
        taskKey: 'ENG-311',
        runId: 'run-ho-2',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 20,
      },
      DEFAULT_CONFIG,
      5_000,
    )
    expect(d2.accepted).toBe(true)
    if (!d2.accepted) {
      throw new Error('expected dispatch accepted')
    }

    const humanHandoffCrash = resolveSlotExit(
      d2.state,
      {
        slot: d2.slot,
        exitCode: null,
        signal: 'SIGTERM',
        observation: {
          status: 'Waiting for human',
          role: null,
          assigneeKind: 'human',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: 22,
        },
      },
      DEFAULT_CONFIG,
      6_000,
    )
    expect(humanHandoffCrash.outcome).toBe('handoff')
    expect(humanHandoffCrash.state.pausedRoles.size).toBe(0)
    expect(humanHandoffCrash.warning).toContain('signal SIGTERM')

    // 3) Non-zero exit WITHOUT handoff (still unclaimed in Ready, same cursor) -> pauses role
    const d3 = tryBeginDispatch(
      humanHandoffCrash.state,
      {
        taskId: 't-no-ho',
        role: 'developer',
        taskKey: 'ENG-312',
        runId: 'run-no-ho',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 30,
      },
      DEFAULT_CONFIG,
      10_000,
    )
    expect(d3.accepted).toBe(true)
    if (!d3.accepted) {
      throw new Error('expected dispatch accepted')
    }

    const noHandoffCrash = resolveSlotExit(
      d3.state,
      {
        slot: d3.slot,
        exitCode: 1,
        observation: {
          status: 'Ready',
          role: 'developer',
          assigneeKind: 'role',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: 30,
        },
      },
      DEFAULT_CONFIG,
      11_000,
    )
    expect(noHandoffCrash.outcome).toBe('paused')
    expect(noHandoffCrash.pausedRole?.reason).toBe('crash_without_handoff')
    expect(noHandoffCrash.state.pausedRoles.has(boardRoleKey(DEFAULT_BOARD_ID, 'developer'))).toBe(
      true,
    )

    // 4) Non-zero exit while still in working stage (even if lease expired & cursor changed from claim) -> NOT confirmed handoff
    expect(
      hasConfirmedHandoff(
        d3.slot,
        {
          status: 'In progress',
          role: 'developer',
          assigneeKind: 'role',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: 31,
        },
        statusesWithHuman,
      ),
    ).toBe(false)
  })

  it('enforces sticky stopped lifecycle: blocks dispatch/drain and emits empty rolesToDrain while cleaning up exiting slots (ENG-314)', () => {
    let state = updateBoardStatuses(createInitialRunnerState(), BOARD_STATUSES)

    const d1 = tryBeginDispatch(
      state,
      {
        taskId: 't-312',
        role: 'developer',
        taskKey: 'ENG-312',
        runId: 'run-312',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 10,
      },
      DEFAULT_CONFIG,
      1_000,
    )
    expect(d1.accepted).toBe(true)
    if (!d1.accepted) {
      throw new Error('expected dispatch accepted')
    }
    state = d1.state

    // Cross-role claimable arrives while ENG-312 is still active -> queued in pendingRedrainByTaskId
    const deferred = tryBeginDispatch(
      state,
      {
        taskId: 't-312',
        role: 'reviewer',
        taskKey: 'ENG-312',
        runId: 'run-rev',
        repoRoot: '/repo',
        status: 'In review',
        cursor: 11,
      },
      DEFAULT_CONFIG,
      2_000,
    )
    expect(deferred.accepted).toBe(false)
    state = deferred.state
    expect(
      state.pendingRedrainByTaskId.get('t-312')?.has(boardRoleKey(DEFAULT_BOARD_ID, 'reviewer')),
    ).toBe(true)

    // Runner stops while ENG-312 is still in flight
    state = markRunnerStopped(state)
    expect(state.stopped).toBe(true)
    expect(state.pendingRedrainByTaskId.size).toBe(0)
    expect(hasRoleCapacity(state, DEFAULT_CONFIG)).toBe(false)
    expect(beginRoleDrain(state, 'developer', DEFAULT_CONFIG).action).toBe('skip')

    const blockedDispatch = tryBeginDispatch(
      state,
      {
        taskId: 't-313',
        role: 'reviewer',
        taskKey: 'ENG-313',
        runId: 'run-313',
        repoRoot: '/repo',
        status: 'In review',
        cursor: 12,
      },
      DEFAULT_CONFIG,
      3_000,
    )
    expect(blockedDispatch.accepted).toBe(false)
    if (!blockedDispatch.accepted) {
      expect(blockedDispatch.reason).toBe('runner_stopped')
    }

    // In-flight ENG-312 finishes and hands off -> cleans up slot & worktree, returns ZERO rolesToDrain
    const handoffExit = resolveSlotExit(
      state,
      {
        slot: d1.slot,
        exitCode: 0,
        observation: {
          status: 'In review',
          role: 'reviewer',
          assigneeKind: 'role',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: 15,
        },
      },
      DEFAULT_CONFIG,
      4_000,
    )
    expect(handoffExit.outcome).toBe('handoff')
    expect(handoffExit.removeWorktree).toBe(true)
    expect(handoffExit.state.activeSlots.size).toBe(0)
    expect(handoffExit.rolesToDrain).toEqual([])
    expect(handoffExit.state.stopped).toBe(true)

    // Observation unavailable while stopped also returns ZERO rolesToDrain
    const reActivated = markRunnerActive(handoffExit.state)
    expect(reActivated.stopped).toBe(false)
    const d2 = tryBeginDispatch(
      reActivated,
      {
        taskId: 't-314',
        role: 'developer',
        taskKey: 'ENG-314',
        runId: 'run-314',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 20,
      },
      DEFAULT_CONFIG,
      5_000,
    )
    expect(d2.accepted).toBe(true)
    if (!d2.accepted) {
      throw new Error('expected dispatch accepted')
    }
    const obsUnavailableExit = resolveSlotExit(
      markRunnerStopped(d2.state),
      {
        slot: d2.slot,
        exitCode: 0,
        observation: null,
      },
      DEFAULT_CONFIG,
      6_000,
    )
    expect(obsUnavailableExit.outcome).toBe('observation_unavailable')
    expect(obsUnavailableExit.rolesToDrain).toEqual([])
  })

  it('isolates active slots, paused roles, draining, cooldowns, and targeted resume by composite (boardId, role) and enforces global concurrency with round-robin cursor rotation', () => {
    const multiConfig: RunnerFsmConfig = {
      boards: {
        'b-eng': {
          developer: { agent: 'codex', max_concurrency: 2, worktree: true },
          reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
        },
        'b-cnt': {
          developer: { agent: 'opencode', max_concurrency: 2, worktree: false },
        },
      },
      globalMaxConcurrency: 2,
      cooldownMs: 30_000,
    }

    let state = updateBoardStatuses(createInitialRunnerState(), BOARD_STATUSES, 'b-eng')
    state = updateBoardStatuses(state, BOARD_STATUSES, 'b-cnt')

    expect(getRoundRobinBoardOrder(['b-eng', 'b-cnt'], state.roundRobinCursor)).toEqual([
      'b-eng',
      'b-cnt',
    ])

    // Dispatch on (b-eng, developer) -> cursor rotates to b-cnt (index 1)
    const d1 = tryBeginDispatch(
      state,
      {
        boardId: 'b-eng',
        boardKey: 'ENG',
        taskId: 't-eng-1',
        role: 'developer',
        taskKey: 'ENG-1',
        runId: 'run-eng-1',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 1,
      },
      multiConfig,
      1_000,
    )
    expect(d1.accepted).toBe(true)
    if (!d1.accepted) {
      throw new Error('expected d1 accepted')
    }
    state = d1.state
    expect(state.roundRobinCursor).toBe(1)
    expect(getRoundRobinBoardOrder(['b-eng', 'b-cnt'], state.roundRobinCursor)).toEqual([
      'b-cnt',
      'b-eng',
    ])
    expect(countBoardRoleActiveSlots(state, 'b-eng', 'developer')).toBe(1)
    expect(countBoardRoleActiveSlots(state, 'b-cnt', 'developer')).toBe(0)
    expect(countTotalActiveSlots(state)).toBe(1)
    expect(hasGlobalCapacity(state, multiConfig)).toBe(true)

    // Dispatch on (b-cnt, developer) -> hits global cap (2/2), cursor rotates back to b-eng (index 0)
    const d2 = tryBeginDispatch(
      state,
      {
        boardId: 'b-cnt',
        boardKey: 'CNT',
        taskId: 't-cnt-1',
        role: 'developer',
        taskKey: 'CNT-1',
        runId: 'run-cnt-1',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 1,
      },
      multiConfig,
      1_100,
    )
    expect(d2.accepted).toBe(true)
    if (!d2.accepted) {
      throw new Error('expected d2 accepted')
    }
    state = d2.state
    expect(state.roundRobinCursor).toBe(0)
    expect(countTotalActiveSlots(state)).toBe(2)
    expect(hasGlobalCapacity(state, multiConfig)).toBe(false)
    expect(hasRoleCapacity(state, multiConfig)).toBe(false)

    // 3rd dispatch rejected due to global_at_capacity even though per-role limit is 2
    const d3 = tryBeginDispatch(
      state,
      {
        boardId: 'b-eng',
        boardKey: 'ENG',
        taskId: 't-eng-2',
        role: 'developer',
        taskKey: 'ENG-2',
        runId: 'run-eng-2',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 1,
      },
      multiConfig,
      1_200,
    )
    expect(d3.accepted).toBe(false)
    if (!d3.accepted) {
      expect(d3.reason).toBe('global_at_capacity')
    }

    // Crash on (b-eng, developer) pauses ONLY (b-eng, developer) and sets freedGlobalCapacity: true
    const crashEng = resolveSlotExit(
      state,
      {
        slot: d1.slot,
        exitCode: 1,
        lastStderrLine: 'eng failure',
        observation: null,
      },
      multiConfig,
      2_000,
    )
    expect(crashEng.outcome).toBe('paused')
    expect(crashEng.freedGlobalCapacity).toBe(true)
    expect(crashEng.pausedRole?.boardId).toBe('b-eng')
    state = crashEng.state
    expect(state.pausedRoles.has(boardRoleKey('b-eng', 'developer'))).toBe(true)
    expect(state.pausedRoles.has(boardRoleKey('b-cnt', 'developer'))).toBe(false)
    expect(hasRoleCapacity(state, multiConfig, 'developer', 'b-eng')).toBe(false)
    expect(hasRoleCapacity(state, multiConfig, 'developer', 'b-cnt')).toBe(true)
    expect(hasRoleCapacity(state, multiConfig, 'reviewer', 'b-eng')).toBe(true)

    // (b-cnt, developer) can still dispatch another task while (b-eng, developer) is paused!
    const dCnt2 = tryBeginDispatch(
      state,
      {
        boardId: 'b-cnt',
        boardKey: 'CNT',
        taskId: 't-cnt-2',
        role: 'developer',
        taskKey: 'CNT-2',
        runId: 'run-cnt-2',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 1,
      },
      multiConfig,
      2_500,
    )
    expect(dCnt2.accepted).toBe(true)
    if (!dCnt2.accepted) {
      throw new Error('expected CNT dispatch accepted while ENG paused')
    }
    state = dCnt2.state

    // Crash (b-cnt, developer) too so both boards' developer roles are paused
    const crashCnt = resolveSlotExit(
      state,
      {
        slot: dCnt2.slot,
        exitCode: 1,
        observation: null,
      },
      multiConfig,
      3_000,
    )
    state = crashCnt.state
    expect(state.pausedRoles.size).toBe(2)

    // Targeted resume of (b-eng, developer) leaves (b-cnt, developer) paused!
    const resumedEng = resumePausedRole(state, 'developer', 'b-eng')
    expect(resumedEng.resumed).toBe(true)
    expect(resumedEng.resumedTarget).toEqual({ boardId: 'b-eng', role: 'developer' })
    state = resumedEng.state
    expect(state.pausedRoles.has(boardRoleKey('b-eng', 'developer'))).toBe(false)
    expect(state.pausedRoles.has(boardRoleKey('b-cnt', 'developer'))).toBe(true)

    // dropBoardFromState cleans up b-cnt paused/draining/status state without disturbing b-eng
    const drainEng = beginRoleDrain(state, 'developer', multiConfig, 'b-eng')
    state = drainEng.state
    state = dropBoardFromState(state, 'b-cnt')
    expect(state.pausedRoles.has(boardRoleKey('b-cnt', 'developer'))).toBe(false)
    expect(state.drainingRoles.has(boardRoleKey('b-eng', 'developer'))).toBe(true)
    expect(state.lastBoardStatusesByBoard.has('b-cnt')).toBe(false)
    expect(state.lastBoardStatusesByBoard.has('b-eng')).toBe(true)
  })

  it('releases in-flight slot cleanly without ghost pausedRole or blocked OSC when boardDropped is true', () => {
    const configWithGlobalCap: RunnerFsmConfig = {
      boards: {
        'b-eng': { developer: { agent: 'codex', max_concurrency: 1, worktree: false } },
        'b-cnt': { writer: { agent: 'opencode', max_concurrency: 1, worktree: false } },
      },
      globalMaxConcurrency: 1,
      cooldownMs: 1_000,
    }

    let state = createInitialRunnerState()
    const dispatched = tryBeginDispatch(
      state,
      {
        boardId: 'b-cnt',
        boardKey: 'CNT',
        taskId: 't-cnt-inflight',
        role: 'writer',
        taskKey: 'CNT-1',
        runId: 'run-cnt-1',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 1,
      },
      configWithGlobalCap,
      1_000,
    )
    expect(dispatched.accepted).toBe(true)
    if (!dispatched.accepted) {
      throw new Error('expected dispatch accepted')
    }
    state = dispatched.state

    // Drop b-cnt from FSM state & config while slot is still active
    state = dropBoardFromState(state, 'b-cnt')
    const survivingConfig: RunnerFsmConfig = {
      boards: {
        'b-eng': { developer: { agent: 'codex', max_concurrency: 1, worktree: false } },
      },
      globalMaxConcurrency: 1,
      cooldownMs: 1_000,
    }

    // Worker exits non-zero (e.g., 409 board_archived on handoff) with observation: null and boardDropped: true
    const nonZeroRes = resolveSlotExit(
      state,
      {
        slot: dispatched.slot,
        exitCode: 1,
        observation: null,
        boardDropped: true,
      },
      survivingConfig,
      2_000,
    )
    expect(nonZeroRes.outcome).toBe('board_dropped')
    expect(nonZeroRes.pausedRole).toBeUndefined()
    expect(nonZeroRes.state.pausedRoles.size).toBe(0)
    expect(nonZeroRes.state.activeSlots.size).toBe(0)
    expect(nonZeroRes.removeWorktree).toBe(false)
    expect(nonZeroRes.freedGlobalCapacity).toBe(true)
    expect(nonZeroRes.statusChange?.state).toBe('idle')
    expect(nonZeroRes.warning).toBeUndefined()

    // Also verify exit 0 on a dropped board resolves cleanly without misleading retry warning
    const zeroRes = resolveSlotExit(
      state,
      {
        slot: dispatched.slot,
        exitCode: 0,
        observation: null,
        boardDropped: true,
      },
      survivingConfig,
      2_000,
    )
    expect(zeroRes.outcome).toBe('board_dropped')
    expect(zeroRes.state.pausedRoles.size).toBe(0)
    expect(zeroRes.statusChange?.state).toBe('idle')
    expect(zeroRes.warning).toBeUndefined()
  })

  it('confirms post-handoff state strictly and finalizes reaped slots cleanly without pausing roles (ENG-354)', () => {
    expect(DEFAULT_POST_HANDOFF_GRACE_MS).toBe(20_000)

    const statusesWithHumanAndLocked = {
      ...BOARD_STATUSES,
      'Waiting for human': { kind: 'human' as const, role: null },
      'Review queue': { kind: 'claimable' as const, role: 'reviewer' },
    }
    let state = updateBoardStatuses(createInitialRunnerState(), statusesWithHumanAndLocked)

    const dispatched = tryBeginDispatch(
      state,
      {
        taskId: 't-354',
        role: 'developer',
        taskKey: 'ENG-354',
        runId: 'run-dev-354',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 100,
      },
      DEFAULT_CONFIG,
      1_000,
    )
    expect(dispatched.accepted).toBe(true)
    if (!dispatched.accepted) {
      throw new Error('expected dispatch accepted')
    }
    state = dispatched.state
    const slot = dispatched.slot

    // 1. Freshly launched worker that hasn't called claim yet -> NEVER post-handoff
    expect(
      isConfirmedSlotPostHandoff(
        slot,
        {
          status: 'Ready',
          role: 'developer',
          assigneeKind: 'role',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: 100,
        },
        statusesWithHumanAndLocked,
      ),
    ).toBe(false)

    // 2. Actively working (still leased by this run) -> NEVER post-handoff
    expect(
      isConfirmedSlotPostHandoff(
        slot,
        {
          status: 'In progress',
          role: 'developer',
          assigneeKind: 'role',
          blockers: [],
          leased: true,
          leaseRun: 'run-dev-354',
          cursor: 101,
        },
        statusesWithHumanAndLocked,
      ),
    ).toBe(false)

    // 3. Task locked by another developer run -> NOT post-handoff
    expect(
      isConfirmedSlotPostHandoff(
        slot,
        {
          status: 'In progress',
          role: 'developer',
          assigneeKind: 'role',
          blockers: [],
          leased: true,
          leaseRun: 'other-dev-run',
          cursor: 101,
        },
        statusesWithHumanAndLocked,
      ),
    ).toBe(false)

    // 4. Blocked task -> NOT post-handoff
    expect(
      isConfirmedSlotPostHandoff(
        slot,
        {
          status: 'Blocked',
          role: 'developer',
          assigneeKind: 'role',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: 102,
        },
        statusesWithHumanAndLocked,
      ),
    ).toBe(false)

    // 5. Handed off to Reviewer (explicit role) -> confirmed post-handoff
    expect(
      isConfirmedSlotPostHandoff(
        slot,
        {
          status: 'In review',
          role: 'reviewer',
          assigneeKind: 'role',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: 102,
        },
        statusesWithHumanAndLocked,
      ),
    ).toBe(true)

    // 6. Handed off to role-locked stage (role: null, stage locked to reviewer) -> confirmed post-handoff
    expect(
      isConfirmedSlotPostHandoff(
        slot,
        {
          status: 'Review queue',
          role: null,
          assigneeKind: 'role',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: 102,
        },
        statusesWithHumanAndLocked,
      ),
    ).toBe(true)

    // 7. Handed off to human review -> confirmed post-handoff
    expect(
      isConfirmedSlotPostHandoff(
        slot,
        {
          status: 'Waiting for human',
          role: null,
          assigneeKind: 'human',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: 102,
        },
        statusesWithHumanAndLocked,
      ),
    ).toBe(true)

    // 8. Handed off to Done (completed stage) -> confirmed post-handoff
    expect(
      isConfirmedSlotPostHandoff(
        slot,
        {
          status: 'Done',
          role: 'developer',
          assigneeKind: 'role',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: 102,
        },
        statusesWithHumanAndLocked,
      ),
    ).toBe(true)

    // 9. Reaped slot exit resolves as clean handoff, removes worktree, clears reviewer cooldown,
    //    drains reviewer first, never pauses role, and omits noisy crash warning
    const resolved = resolveSlotExit(
      state,
      {
        slot,
        exitCode: null,
        signal: 'SIGTERM',
        reapedPostHandoff: true,
        observation: {
          status: 'Review queue',
          role: null,
          assigneeKind: 'role',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: 102,
        },
      },
      DEFAULT_CONFIG,
      5_000,
    )
    expect(resolved.outcome).toBe('handoff')
    expect(resolved.removeWorktree).toBe(true)
    expect(resolved.pausedRole).toBeUndefined()
    expect(resolved.state.pausedRoles.size).toBe(0)
    expect(resolved.warning).toBeUndefined()
    expect(resolved.rolesToDrain[0]).toBe('reviewer')
  })

  it('distinguishes lease_expired from confirmed_handoff with and without dispatchedCursor and tracks circuit breaker across repeated hangs (ENG-357)', () => {
    expect(DEFAULT_LEASE_EXPIRED_GRACE_MS).toBe(1_000)

    const statusesWithHuman = {
      ...BOARD_STATUSES,
      'Waiting for human': { kind: 'human' as const, role: null },
    }
    const cfg: RunnerFsmConfig = {
      ...DEFAULT_CONFIG,
      cooldownMs: 30_000,
      circuitBreakerMaxNoProgress: 2,
      circuitBreakerBackoffMs: 60_000,
    }
    let state = updateBoardStatuses(createInitialRunnerState(), statusesWithHuman)

    // --- Part A: Dispatch WITHOUT dispatchedCursor ---
    const noCursorDispatch = tryBeginDispatch(
      state,
      {
        taskId: 't-no-cursor',
        role: 'developer',
        taskKey: 'ENG-357A',
        runId: 'run-nc-1',
        repoRoot: '/repo',
        status: 'Ready',
      },
      cfg,
      1_000,
    )
    expect(noCursorDispatch.accepted).toBe(true)
    if (!noCursorDispatch.accepted) {
      throw new Error('expected noCursorDispatch accepted')
    }
    const ncSlot = noCursorDispatch.slot
    expect(ncSlot.dispatchedCursor).toBeUndefined()

    const backInReadyUnleased = {
      status: 'Ready',
      role: 'developer',
      assigneeKind: 'role',
      blockers: [],
      leased: false,
      leaseRun: null,
      cursor: 50,
    }

    // Safety invariant: freshly launched worker (!observedOwnLease, no dispatchedCursor) -> active (NEVER reaped)
    expect(
      classifyActiveSlotObservation(ncSlot, backInReadyUnleased, statusesWithHuman, {
        observedOwnLease: false,
      }),
    ).toBe('active')
    expect(
      isConfirmedSlotLeaseExpired(ncSlot, backInReadyUnleased, statusesWithHuman, {
        observedOwnLease: false,
      }),
    ).toBe(false)
    expect(isConfirmedSlotPostHandoff(ncSlot, backInReadyUnleased, statusesWithHuman)).toBe(false)

    // Actively holding own lease -> active (NEVER reaped)
    expect(
      classifyActiveSlotObservation(
        ncSlot,
        {
          status: 'In progress',
          role: 'developer',
          assigneeKind: 'role',
          blockers: [],
          leased: true,
          leaseRun: 'run-nc-1',
          cursor: 51,
        },
        statusesWithHuman,
        { observedOwnLease: true },
      ),
    ).toBe('active')

    // After observing own lease, task returns to Ready for same role -> lease_expired (NOT confirmed_handoff!)
    expect(
      classifyActiveSlotObservation(ncSlot, backInReadyUnleased, statusesWithHuman, {
        observedOwnLease: true,
      }),
    ).toBe('lease_expired')
    expect(
      isConfirmedSlotLeaseExpired(ncSlot, backInReadyUnleased, statusesWithHuman, {
        observedOwnLease: true,
      }),
    ).toBe(true)
    expect(isConfirmedSlotPostHandoff(ncSlot, backInReadyUnleased, statusesWithHuman)).toBe(false)

    // If lease expired AND another run immediately grabbed it in working stage after we observed own lease -> lease_expired
    expect(
      classifyActiveSlotObservation(
        ncSlot,
        {
          status: 'In progress',
          role: 'developer',
          assigneeKind: 'role',
          blockers: [],
          leased: true,
          leaseRun: 'run-other',
          cursor: 52,
        },
        statusesWithHuman,
        { observedOwnLease: true },
      ),
    ).toBe('lease_expired')

    // Contrast: if we NEVER observed our own lease and another run claimed first -> active (let worker exit task_locked)
    expect(
      classifyActiveSlotObservation(
        ncSlot,
        {
          status: 'In progress',
          role: 'developer',
          assigneeKind: 'role',
          blockers: [],
          leased: true,
          leaseRun: 'run-other',
          cursor: 52,
        },
        statusesWithHuman,
        { observedOwnLease: false },
      ),
    ).toBe('active')

    // First lease_expired exit (no cursor, observedOwnLease: true) increments circuit breaker to 1,
    // does NOT trip yet, clears cooldown so first retry can immediately re-dispatch, does NOT pause role
    const ncExit1 = resolveSlotExit(
      noCursorDispatch.state,
      {
        slot: ncSlot,
        exitCode: null,
        signal: 'SIGTERM',
        reapedLeaseExpired: true,
        observedOwnLease: true,
        observation: backInReadyUnleased,
      },
      cfg,
      2_000,
    )
    expect(ncExit1.outcome).toBe('lease_expired')
    expect(ncExit1.removeWorktree).toBe(true)
    expect(ncExit1.pausedRole).toBeUndefined()
    expect(ncExit1.state.pausedRoles.size).toBe(0)
    expect(ncExit1.circuitBreaker?.consecutiveNoProgress).toBe(1)
    expect(ncExit1.circuitBreaker?.trippedAt).toBeUndefined()
    expect(ncExit1.warning).toBeUndefined()
    expect(ncExit1.rolesToDrain).toContain('developer')
    expect(ncExit1.statusChange?.meta?.reason).toBe('lease_expired')

    // Immediate first retry within cooldownMs is ACCEPTED because lease_expired cleared cooldown
    const ncRetry1 = tryBeginDispatch(
      ncExit1.state,
      {
        taskId: 't-no-cursor',
        role: 'developer',
        taskKey: 'ENG-357A',
        runId: 'run-nc-2',
        repoRoot: '/repo',
        status: 'Ready',
      },
      cfg,
      2_500,
    )
    expect(ncRetry1.accepted).toBe(true)
    if (!ncRetry1.accepted) {
      throw new Error('expected immediate first retry accepted')
    }
    state = abortDispatch(ncRetry1.state, 't-no-cursor')

    // --- Part B: Dispatch WITH dispatchedCursor ---
    const withCursorDispatch = tryBeginDispatch(
      state,
      {
        taskId: 't-with-cursor',
        role: 'developer',
        taskKey: 'ENG-357B',
        runId: 'run-wc-1',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 100,
      },
      cfg,
      10_000,
    )
    expect(withCursorDispatch.accepted).toBe(true)
    if (!withCursorDispatch.accepted) {
      throw new Error('expected withCursorDispatch accepted')
    }
    const wcSlot1 = withCursorDispatch.slot

    // Unchanged cursor + !observedOwnLease -> active (never reaped!)
    expect(
      classifyActiveSlotObservation(
        wcSlot1,
        {
          status: 'Ready',
          role: 'developer',
          assigneeKind: 'role',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: 100,
        },
        statusesWithHuman,
        { observedOwnLease: false },
      ),
    ).toBe('active')

    // Cursor advanced (100 -> 102) AND task back in Ready for developer -> lease_expired, NEVER confirmed_handoff!
    const cursorExpiredObs = {
      status: 'Ready',
      role: 'developer',
      assigneeKind: 'role',
      blockers: [],
      leased: false,
      leaseRun: null,
      cursor: 102,
    }
    expect(hasConfirmedHandoff(wcSlot1, cursorExpiredObs, statusesWithHuman)).toBe(false)
    expect(isConfirmedSlotPostHandoff(wcSlot1, cursorExpiredObs, statusesWithHuman)).toBe(false)
    expect(
      classifyActiveSlotObservation(wcSlot1, cursorExpiredObs, statusesWithHuman, {
        observedOwnLease: false,
      }),
    ).toBe('lease_expired')

    // Genuine handoffs with cursor advanced STILL classify as confirmed_handoff:
    // (a) Different role (reviewer in In review), (b) Human review, (c) Done, (d) Different non-working stage (Backlog)
    for (const genuineObs of [
      {
        status: 'In review',
        role: 'reviewer',
        assigneeKind: 'role',
        blockers: [],
        leased: false,
        leaseRun: null,
        cursor: 102,
      },
      {
        status: 'Waiting for human',
        role: null,
        assigneeKind: 'human',
        blockers: [],
        leased: false,
        leaseRun: null,
        cursor: 102,
      },
      {
        status: 'Done',
        role: 'developer',
        assigneeKind: 'role',
        blockers: [],
        leased: false,
        leaseRun: null,
        cursor: 102,
      },
      {
        status: 'Backlog',
        role: 'developer',
        assigneeKind: 'role',
        blockers: [],
        leased: false,
        leaseRun: null,
        cursor: 102,
      },
    ]) {
      expect(classifyActiveSlotObservation(wcSlot1, genuineObs, statusesWithHuman)).toBe(
        'confirmed_handoff',
      )
      expect(isConfirmedSlotPostHandoff(wcSlot1, genuineObs, statusesWithHuman)).toBe(true)
    }

    // 1st lease-expired hang with cursor -> outcome: lease_expired, consecutiveNoProgress: 1
    const wcExit1 = resolveSlotExit(
      withCursorDispatch.state,
      {
        slot: wcSlot1,
        exitCode: null,
        signal: 'SIGTERM',
        reapedLeaseExpired: true,
        observation: cursorExpiredObs,
      },
      cfg,
      11_000,
    )
    expect(wcExit1.outcome).toBe('lease_expired')
    expect(wcExit1.circuitBreaker?.consecutiveNoProgress).toBe(1)
    expect(wcExit1.circuitBreaker?.trippedAt).toBeUndefined()

    // 2nd dispatch (immediate retry) -> hangs and expires lease again -> trips circuit breaker!
    const wcDispatch2 = tryBeginDispatch(
      wcExit1.state,
      {
        taskId: 't-with-cursor',
        role: 'developer',
        taskKey: 'ENG-357B',
        runId: 'run-wc-2',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 102,
      },
      cfg,
      11_500,
    )
    expect(wcDispatch2.accepted).toBe(true)
    if (!wcDispatch2.accepted) {
      throw new Error('expected wcDispatch2 accepted')
    }

    const wcExit2 = resolveSlotExit(
      wcDispatch2.state,
      {
        slot: wcDispatch2.slot,
        exitCode: null,
        signal: 'SIGTERM',
        reapedLeaseExpired: true,
        observedOwnLease: true,
        observation: { ...cursorExpiredObs, cursor: 104 },
      },
      cfg,
      12_000,
    )
    expect(wcExit2.outcome).toBe('lease_expired')
    expect(wcExit2.circuitBreaker?.consecutiveNoProgress).toBe(2)
    expect(wcExit2.circuitBreaker?.trippedAt).toBe(12_000)
    expect(wcExit2.circuitBreaker?.backoffUntil).toBe(72_000)
    expect(wcExit2.circuitBreaker?.reason).toBe('consecutive_lease_expired')
    expect(wcExit2.warning).toContain('consecutive lease-expired hangs')
    expect(wcExit2.statusChange?.meta?.reason).toBe('circuit_breaker')
    expect(getTrippedCircuitBreakers(wcExit2.state, 20_000)).toHaveLength(1)

    // 3rd dispatch while breaker is open -> rejected with circuit_breaker_open!
    const wcDispatch3 = tryBeginDispatch(
      wcExit2.state,
      {
        taskId: 't-with-cursor',
        role: 'developer',
        taskKey: 'ENG-357B',
        runId: 'run-wc-3',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 104,
      },
      cfg,
      20_000,
    )
    expect(wcDispatch3.accepted).toBe(false)
    if (wcDispatch3.accepted) {
      throw new Error('expected circuit_breaker_open')
    }
    expect(wcDispatch3.reason).toBe('circuit_breaker_open')

    // After backoff expires, a genuine handoff clears consecutiveNoProgress without tripping breaker
    const wcDispatch4 = tryBeginDispatch(
      wcExit2.state,
      {
        taskId: 't-with-cursor',
        role: 'developer',
        taskKey: 'ENG-357B',
        runId: 'run-wc-4',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: 104,
      },
      cfg,
      80_000,
    )
    expect(wcDispatch4.accepted).toBe(true)
    if (!wcDispatch4.accepted) {
      throw new Error('expected dispatch accepted after backoff')
    }
    const genuineHandoffExit = resolveSlotExit(
      wcDispatch4.state,
      {
        slot: wcDispatch4.slot,
        exitCode: 0,
        observation: {
          status: 'In review',
          role: 'reviewer',
          assigneeKind: 'role',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: 106,
        },
      },
      cfg,
      81_000,
    )
    expect(genuineHandoffExit.outcome).toBe('handoff')
    expect(getTrippedCircuitBreakers(genuineHandoffExit.state, 82_000)).toHaveLength(0)
    expect(
      genuineHandoffExit.state.circuitBreakers.get('t-with-cursor:developer')
        ?.consecutiveNoProgress,
    ).toBe(0)
  })
})
