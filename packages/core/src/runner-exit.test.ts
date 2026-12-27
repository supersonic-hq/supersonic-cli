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
  createInitialRunnerState,
  markSlotOperatorStopped,
  tryBeginDispatch,
  type RunnerFsmConfig,
  type RunnerSlot,
} from './runner-state'

const BOARD_STATUSES = {
  Backlog: { kind: 'waiting', role: null },
  Ready: { kind: 'claimable', role: null },
  'In progress': { kind: 'working', role: null },
  'In review': { kind: 'claimable', role: 'reviewer' },
  'Human QA': { kind: 'human', role: null },
  Done: { kind: 'completed', role: null },
}

const DEFAULT_CONFIG: RunnerFsmConfig = {
  roles: {
    developer: { agent: 'codex', max_concurrency: 1, worktree: true },
    reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
  },
  cooldownMs: 30_000,
  circuitBreakerMaxNoProgress: 2,
  circuitBreakerBackoffMs: 60_000,
}

function makeSlot(overrides: Partial<RunnerSlot> = {}): RunnerSlot {
  return {
    boardId: 'default',
    role: 'developer',
    agent: 'codex',
    taskId: 't-1',
    taskKey: 'ENG-1',
    runId: 'run-1',
    worktreePath: '/repo/.supersonic/worktrees/ENG-1',
    inPlace: false,
    startedAt: 1_000,
    dispatchedStatus: 'Ready',
    dispatchedCursor: '10',
    ...overrides,
  }
}

describe('runner-exit observation classification', () => {
  it('detects advancement via cursor change or stage/role/human transitions', () => {
    const slot = makeSlot()
    expect(
      hasTaskAdvanced(
        slot,
        { status: 'Ready', role: 'developer', blockers: [], cursor: '10' },
        BOARD_STATUSES,
      ),
    ).toBe(false)
    expect(
      hasTaskAdvanced(
        slot,
        { status: 'Ready', role: 'developer', blockers: [], cursor: '11' },
        BOARD_STATUSES,
      ),
    ).toBe(true)

    const { dispatchedCursor: _omitted, ...noCursorSlot } = makeSlot()
    expect(
      hasTaskAdvanced(
        noCursorSlot,
        { status: 'Ready', role: 'developer', blockers: [] },
        BOARD_STATUSES,
      ),
    ).toBe(false)
    expect(
      hasTaskAdvanced(
        noCursorSlot,
        { status: 'In review', role: 'reviewer', blockers: [] },
        BOARD_STATUSES,
      ),
    ).toBe(true)
    expect(
      hasTaskAdvanced(
        noCursorSlot,
        { status: 'Ready', role: 'developer', assigneeKind: 'human', blockers: [] },
        BOARD_STATUSES,
      ),
    ).toBe(true)
  })

  it('distinguishes active, confirmed_handoff, and lease_expired observations safely', () => {
    const slot = makeSlot()

    // Freshly spawned worker before claiming (same cursor, same stage, not yet observed own lease)
    expect(
      classifyActiveSlotObservation(
        slot,
        { status: 'Ready', role: 'developer', blockers: [], leased: false, cursor: '10' },
        BOARD_STATUSES,
      ),
    ).toBe('active')
    expect(
      isConfirmedSlotPostHandoff(
        slot,
        { status: 'Ready', role: 'developer', blockers: [], leased: false, cursor: '10' },
        BOARD_STATUSES,
      ),
    ).toBe(false)

    // Still holds our own lease -> always active
    expect(
      classifyActiveSlotObservation(
        slot,
        {
          status: 'In progress',
          role: 'developer',
          blockers: [],
          leased: true,
          leaseRun: 'run-1',
          cursor: '11',
        },
        BOARD_STATUSES,
        { observedOwnLease: true },
      ),
    ).toBe('active')

    // Handed off to reviewer in In review -> confirmed_handoff
    const handoffObs = {
      status: 'In review',
      role: 'reviewer',
      blockers: [],
      leased: false,
      leaseRun: null,
      cursor: '12',
    }
    expect(hasConfirmedHandoff(slot, handoffObs, BOARD_STATUSES)).toBe(true)
    expect(isConfirmedSlotPostHandoff(slot, handoffObs, BOARD_STATUSES)).toBe(true)
    expect(classifyActiveSlotObservation(slot, handoffObs, BOARD_STATUSES)).toBe(
      'confirmed_handoff',
    )

    // Handed off to human stage or completed -> confirmed_handoff
    expect(
      classifyActiveSlotObservation(
        slot,
        { status: 'Human QA', role: null, assigneeKind: 'human', blockers: [], cursor: '12' },
        BOARD_STATUSES,
      ),
    ).toBe('confirmed_handoff')
    expect(
      classifyActiveSlotObservation(
        slot,
        { status: 'Done', role: 'developer', blockers: [], cursor: '12' },
        BOARD_STATUSES,
      ),
    ).toBe('confirmed_handoff')

    // Lease expired back to Ready for same role after cursor advanced -> lease_expired
    const expiredReadyObs = {
      status: 'Ready',
      role: 'developer',
      blockers: [],
      leased: false,
      leaseRun: null,
      cursor: '12',
    }
    expect(hasConfirmedHandoff(slot, expiredReadyObs, BOARD_STATUSES)).toBe(false)
    expect(isConfirmedSlotLeaseExpired(slot, expiredReadyObs, BOARD_STATUSES)).toBe(true)

    // Lease expired while still in working stage after observing own lease -> lease_expired
    expect(
      isConfirmedSlotLeaseExpired(
        slot,
        {
          status: 'In progress',
          role: 'developer',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: '12',
        },
        BOARD_STATUSES,
        { observedOwnLease: true },
      ),
    ).toBe(true)

    // Blocked tasks are never treated as post-handoff or lease-expired
    expect(
      classifyActiveSlotObservation(
        slot,
        { status: 'Blocked', role: 'developer', blockers: ['ENG-0'], cursor: '12' },
        BOARD_STATUSES,
        { observedOwnLease: true },
      ),
    ).toBe('active')
  })
})

describe('resolveSlotExit state transitions', () => {
  it('handles detached, operator_stopped, board_dropped, and missing observation paths', () => {
    const start = createInitialRunnerState()
    const d1 = tryBeginDispatch(
      start,
      {
        taskId: 't-1',
        role: 'developer',
        taskKey: 'ENG-1',
        runId: 'run-1',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: '10',
      },
      DEFAULT_CONFIG,
      1_000,
    )
    expect(d1.accepted).toBe(true)
    if (!d1.accepted) return

    const detached = resolveSlotExit(
      d1.state,
      { slot: d1.slot, exitCode: null, signal: 'DETACHED', observation: null },
      DEFAULT_CONFIG,
      2_000,
    )
    expect(detached.outcome).toBe('detached')
    expect(detached.state.activeSlots.size).toBe(0)
    expect(detached.removeWorktree).toBe(false)

    const marked = markSlotOperatorStopped(d1.state, 't-1')
    const stopped = resolveSlotExit(
      marked.state,
      { slot: d1.slot, exitCode: 143, signal: 'SIGTERM', observation: null },
      DEFAULT_CONFIG,
      2_000,
    )
    expect(stopped.outcome).toBe('operator_stopped')
    expect(stopped.state.operatorStoppedTaskIds.has('t-1')).toBe(false)

    const dropped = resolveSlotExit(
      d1.state,
      { slot: d1.slot, exitCode: 0, observation: null, boardDropped: true },
      DEFAULT_CONFIG,
      2_000,
    )
    expect(dropped.outcome).toBe('board_dropped')
    expect(dropped.removeWorktree).toBe(false)

    // Missing observation on clean exit -> observation_unavailable without pausing
    const unavailable = resolveSlotExit(
      d1.state,
      { slot: d1.slot, exitCode: 0, observation: null },
      DEFAULT_CONFIG,
      2_000,
    )
    expect(unavailable.outcome).toBe('observation_unavailable')
    expect(unavailable.state.pausedRoles.size).toBe(0)
    expect(unavailable.warning).toContain('could not verify post-exit task state')

    // Missing observation on crash -> paused
    const crashedMissing = resolveSlotExit(
      d1.state,
      { slot: d1.slot, exitCode: 1, lastStderrLine: 'boom', observation: null },
      DEFAULT_CONFIG,
      2_000,
    )
    expect(crashedMissing.outcome).toBe('paused')
    expect(crashedMissing.pausedRole?.reason).toBe('crash_without_handoff')
    expect(crashedMissing.pausedRole?.lastStderrLine).toBe('boom')
  })

  it('tracks consecutive lease-expired hangs and no-op exits into circuit breaker backoff, then clears on handoff', () => {
    let state = createInitialRunnerState()

    // First lease-expired hang: increments counter, clears cooldown for immediate retry
    const d1 = tryBeginDispatch(
      state,
      {
        taskId: 't-1',
        role: 'developer',
        taskKey: 'ENG-1',
        runId: 'run-1',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: '1',
      },
      DEFAULT_CONFIG,
      1_000,
    )
    expect(d1.accepted).toBe(true)
    if (!d1.accepted) return

    const exp1 = resolveSlotExit(
      d1.state,
      {
        slot: d1.slot,
        exitCode: null,
        signal: 'SIGTERM',
        reapedLeaseExpired: true,
        observedOwnLease: true,
        observation: {
          status: 'Ready',
          role: 'developer',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: '2',
          boardStatuses: BOARD_STATUSES,
        },
      },
      DEFAULT_CONFIG,
      5_000,
    )
    expect(exp1.outcome).toBe('lease_expired')
    expect(exp1.circuitBreaker?.consecutiveNoProgress).toBe(1)
    expect(exp1.circuitBreaker?.trippedAt).toBeUndefined()
    state = exp1.state

    // Second lease-expired hang: trips circuit breaker with consecutive_lease_expired
    const d2 = tryBeginDispatch(
      state,
      {
        taskId: 't-1',
        role: 'developer',
        taskKey: 'ENG-1',
        runId: 'run-2',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: '2',
      },
      DEFAULT_CONFIG,
      6_000,
    )
    expect(d2.accepted).toBe(true)
    if (!d2.accepted) return

    const exp2 = resolveSlotExit(
      d2.state,
      {
        slot: d2.slot,
        exitCode: null,
        signal: 'SIGTERM',
        reapedLeaseExpired: true,
        observedOwnLease: true,
        observation: {
          status: 'Ready',
          role: 'developer',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: '3',
          boardStatuses: BOARD_STATUSES,
        },
      },
      DEFAULT_CONFIG,
      10_000,
    )
    expect(exp2.outcome).toBe('lease_expired')
    expect(exp2.circuitBreaker?.reason).toBe('consecutive_lease_expired')
    expect(exp2.circuitBreaker?.trippedAt).toBe(10_000)
    expect(exp2.warning).toContain('consecutive lease-expired hangs')
    state = exp2.state

    // After backoff expires, a genuine handoff clears consecutiveNoProgress and cross-role cooldown
    const d3 = tryBeginDispatch(
      state,
      {
        taskId: 't-1',
        role: 'developer',
        taskKey: 'ENG-1',
        runId: 'run-3',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: '3',
      },
      DEFAULT_CONFIG,
      80_000,
    )
    expect(d3.accepted).toBe(true)
    if (!d3.accepted) return

    // Simulate cross-role task.claimable arriving while developer slot is still active -> deferred redrain
    const deferred = tryBeginDispatch(
      d3.state,
      {
        taskId: 't-1',
        role: 'reviewer',
        taskKey: 'ENG-1',
        runId: 'run-rev',
        repoRoot: '/repo',
        status: 'In review',
        cursor: '4',
      },
      DEFAULT_CONFIG,
      81_000,
    )
    expect(deferred.accepted).toBe(false)

    const handedOff = resolveSlotExit(
      deferred.state,
      {
        slot: d3.slot,
        exitCode: 1,
        lastStderrLine: 'non-fatal cleanup warning',
        observation: {
          status: 'In review',
          role: 'reviewer',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: '4',
          boardStatuses: BOARD_STATUSES,
        },
      },
      DEFAULT_CONFIG,
      82_000,
    )
    expect(handedOff.outcome).toBe('handoff')
    expect(handedOff.removeWorktree).toBe(true)
    expect(handedOff.rolesToDrain[0]).toBe('reviewer')
    expect(handedOff.warning).toContain('exited with code 1 after completing handoff')
    expect(handedOff.state.circuitBreakers.get('t-1:developer')?.consecutiveNoProgress).toBe(0)
  })

  it('handles task_locked, task_blocked, no_progress, and paused outcomes accurately', () => {
    const start = createInitialRunnerState()
    const d1 = tryBeginDispatch(
      start,
      {
        taskId: 't-2',
        role: 'developer',
        taskKey: 'ENG-2',
        runId: 'run-1',
        repoRoot: '/repo',
        status: 'Ready',
        cursor: '5',
      },
      DEFAULT_CONFIG,
      1_000,
    )
    expect(d1.accepted).toBe(true)
    if (!d1.accepted) return

    const locked = resolveSlotExit(
      d1.state,
      {
        slot: d1.slot,
        exitCode: 0,
        observation: {
          status: 'In progress',
          role: 'developer',
          blockers: [],
          leased: true,
          leaseRun: 'other-run',
          cursor: '6',
          boardStatuses: BOARD_STATUSES,
        },
      },
      DEFAULT_CONFIG,
      2_000,
    )
    expect(locked.outcome).toBe('task_locked')
    expect(locked.otherLeaseRun).toBe('other-run')

    const blocked = resolveSlotExit(
      d1.state,
      {
        slot: d1.slot,
        exitCode: 0,
        observation: {
          status: 'Ready',
          role: 'developer',
          blockers: ['ENG-0'],
          leased: false,
          cursor: '5',
          boardStatuses: BOARD_STATUSES,
        },
      },
      DEFAULT_CONFIG,
      2_000,
    )
    expect(blocked.outcome).toBe('task_blocked')
    expect(blocked.blockers).toEqual(['ENG-0'])

    const noProg = resolveSlotExit(
      d1.state,
      {
        slot: d1.slot,
        exitCode: 0,
        observation: {
          status: 'Ready',
          role: 'developer',
          blockers: [],
          leased: false,
          cursor: '5',
          boardStatuses: BOARD_STATUSES,
        },
      },
      DEFAULT_CONFIG,
      2_000,
    )
    expect(noProg.outcome).toBe('no_progress')

    const stillLeased = resolveSlotExit(
      d1.state,
      {
        slot: d1.slot,
        exitCode: 0,
        observation: {
          status: 'In progress',
          role: 'developer',
          blockers: [],
          leased: true,
          leaseRun: 'run-1',
          cursor: '6',
          boardStatuses: BOARD_STATUSES,
        },
      },
      DEFAULT_CONFIG,
      2_000,
    )
    expect(stillLeased.outcome).toBe('paused')
    expect(stillLeased.pausedRole?.reason).toBe('exit_without_handoff')
  })
})
