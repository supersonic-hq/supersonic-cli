import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { SupersonicRestClient } from './rest-client'
import {
  RunnerSlotMonitor,
  fetchSingleTaskObservation,
  fetchTaskObservationWithRetries,
  type SlotMonitorFinalizeOptions,
} from './runner-monitor'
import type { SpawnedAgentExit, SpawnedAgentHandle } from './runner-spawner'
import type { RunnerSlot, SlotExitTaskObservation } from './runner-state'
import { createTestServer } from './testing/msw'

const server = createTestServer()

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' })
})

afterEach(() => {
  server.resetHandlers()
})

afterAll(() => {
  server.close()
})

const BOARD_STATUSES = {
  Ready: { kind: 'claimable', role: null },
  'In progress': { kind: 'working', role: null },
  'In review': { kind: 'claimable', role: 'reviewer' },
  Done: { kind: 'completed', role: null },
}

function makeSlot(overrides: Partial<RunnerSlot> = {}): RunnerSlot {
  return {
    boardId: 'b-1',
    role: 'developer',
    agent: 'codex',
    taskId: 't-1',
    taskKey: 'ENG-1',
    runId: 'run-1',
    worktreePath: '/repo/.supersonic/worktrees/ENG-1',
    inPlace: false,
    startedAt: 1_000,
    dispatchedStatus: 'Ready',
    dispatchedCursor: '1',
    ...overrides,
  }
}

function makeControllableHandle(): {
  handle: SpawnedAgentHandle
  killedSignals: Array<NodeJS.Signals | number | undefined>
  resolveExit: (exit: SpawnedAgentExit) => void
} {
  let resolveExit!: (exit: SpawnedAgentExit) => void
  const exitPromise = new Promise<SpawnedAgentExit>((resolve) => {
    resolveExit = resolve
  })
  const killedSignals: Array<NodeJS.Signals | number | undefined> = []
  return {
    handle: {
      pid: 99999,
      kill: (sig) => {
        killedSignals.push(sig)
      },
      waitForExit: () => exitPromise,
    },
    killedSignals,
    resolveExit,
  }
}

describe('RunnerSlotMonitor', () => {
  it('finalizes a normally exiting worker with observedOwnLease tracking', async () => {
    const slot = makeSlot()
    const { handle, resolveExit } = makeControllableHandle()
    const pending = new Set<Promise<void>>()
    const finalized: Array<{
      slot: RunnerSlot
      exit: SpawnedAgentExit
      options?: SlotMonitorFinalizeOptions
    }> = []

    const monitor = new RunnerSlotMonitor({
      postHandoffPollMs: 0,
      postHandoffGraceMs: 20,
      isStopped: () => false,
      getRunSignal: () => undefined,
      getActiveSlot: (id) => (id === slot.taskId ? slot : undefined),
      isOperatorStopped: () => false,
      isBoardDropped: () => false,
      fetchSingleObservation: async () => ({
        status: 'In progress',
        role: 'developer',
        blockers: [],
        leased: true,
        leaseRun: 'run-1',
        cursor: '2',
        boardStatuses: BOARD_STATUSES,
      }),
      onBoardStatuses: () => undefined,
      getBoardStatuses: () => BOARD_STATUSES,
      formatRoleLabel: (_b, role) => role,
      log: () => undefined,
      trackCompletion: (p) => {
        const tracked = p.finally(() => pending.delete(tracked))
        pending.add(tracked)
      },
      onSlotExited: async (s, exit, options) => {
        finalized.push(options ? { slot: s, exit, options } : { slot: s, exit })
      },
    })

    const watchPromise = monitor.monitorSlot(slot, handle)
    monitor.scheduleCheck(slot.taskId)
    await Promise.allSettled(pending)

    resolveExit({ exitCode: 0, signal: null })
    await watchPromise

    expect(finalized).toHaveLength(1)
    expect(finalized[0]?.exit.exitCode).toBe(0)
    expect(finalized[0]?.options?.observedOwnLease).toBe(true)
  })

  it('reaps lingering post-handoff workers after grace period and sends SIGTERM', async () => {
    const slot = makeSlot()
    const { handle, killedSignals } = makeControllableHandle()
    const pending = new Set<Promise<void>>()
    const logs: string[] = []
    const finalized: Array<{
      exit: SpawnedAgentExit
      options?: SlotMonitorFinalizeOptions
    }> = []

    const handoffObs: SlotExitTaskObservation = {
      status: 'In review',
      role: 'reviewer',
      blockers: [],
      leased: false,
      leaseRun: null,
      cursor: '2',
      boardStatuses: BOARD_STATUSES,
    }

    const monitor = new RunnerSlotMonitor({
      postHandoffPollMs: 0,
      postHandoffGraceMs: 10,
      isStopped: () => false,
      getRunSignal: () => undefined,
      getActiveSlot: (id) => (id === slot.taskId ? slot : undefined),
      isOperatorStopped: () => false,
      isBoardDropped: () => false,
      fetchSingleObservation: async () => handoffObs,
      onBoardStatuses: () => undefined,
      getBoardStatuses: () => BOARD_STATUSES,
      formatRoleLabel: (_b, role) => role,
      log: (msg) => logs.push(msg),
      trackCompletion: (p) => {
        const tracked = p.finally(() => pending.delete(tracked))
        pending.add(tracked)
      },
      onSlotExited: async (_s, exit, options) => {
        finalized.push(options ? { exit, options } : { exit })
      },
    })

    const watchPromise = monitor.monitorSlot(slot, handle)
    monitor.checkActiveSlots('b-1')
    await watchPromise
    while (pending.size > 0) {
      await Promise.allSettled(pending)
    }

    expect(killedSignals).toEqual(['SIGTERM'])
    expect(logs.some((l) => l.includes('Reaped lingering post-handoff worker'))).toBe(true)
    expect(finalized).toHaveLength(1)
    expect(finalized[0]?.options?.reapedPostHandoff).toBe(true)
    expect(finalized[0]?.options?.preObserved?.status).toBe('In review')
  })

  it('reaps hung lease-expired workers after observing own lease and marks reapedLeaseExpired', async () => {
    const slot = makeSlot()
    const { handle, killedSignals } = makeControllableHandle()
    const pending = new Set<Promise<void>>()
    const logs: string[] = []
    const finalized: Array<{ options?: SlotMonitorFinalizeOptions }> = []

    let phase: 'leased' | 'expired' = 'leased'
    const monitor = new RunnerSlotMonitor({
      postHandoffPollMs: 0,
      postHandoffGraceMs: 50,
      leaseExpiredGraceMs: 10,
      isStopped: () => false,
      getRunSignal: () => undefined,
      getActiveSlot: (id) => (id === slot.taskId ? slot : undefined),
      isOperatorStopped: () => false,
      isBoardDropped: () => false,
      fetchSingleObservation: async () =>
        phase === 'leased'
          ? {
              status: 'In progress',
              role: 'developer',
              blockers: [],
              leased: true,
              leaseRun: 'run-1',
              cursor: '2',
              boardStatuses: BOARD_STATUSES,
            }
          : {
              status: 'Ready',
              role: 'developer',
              blockers: [],
              leased: false,
              leaseRun: null,
              cursor: '3',
              boardStatuses: BOARD_STATUSES,
            },
      onBoardStatuses: () => undefined,
      getBoardStatuses: () => BOARD_STATUSES,
      formatRoleLabel: (_b, role) => role,
      log: (msg) => logs.push(msg),
      trackCompletion: (p) => {
        const tracked = p.finally(() => pending.delete(tracked))
        pending.add(tracked)
      },
      onSlotExited: async (_s, _exit, options) => {
        finalized.push(options ? { options } : {})
      },
    })

    const watchPromise = monitor.monitorSlot(slot, handle)
    monitor.scheduleCheck(slot.taskId)
    await Promise.allSettled(pending)

    phase = 'expired'
    monitor.scheduleCheck(slot.taskId)
    await watchPromise
    while (pending.size > 0) {
      await Promise.allSettled(pending)
    }

    expect(killedSignals).toEqual(['SIGTERM'])
    expect(logs.some((l) => l.includes('Reaped hung lease-expired worker'))).toBe(true)
    expect(finalized).toHaveLength(1)
    expect(finalized[0]?.options?.reapedLeaseExpired).toBe(true)
    expect(finalized[0]?.options?.observedOwnLease).toBe(true)
  })

  it('cancels reap timers when operator stops or board drops and coalesces concurrent checks', async () => {
    const slot = makeSlot()
    const { handle, resolveExit, killedSignals } = makeControllableHandle()
    const pending = new Set<Promise<void>>()
    let fetchCalls = 0
    let releaseFirstFetch!: () => void
    const firstFetchGate = new Promise<void>((resolve) => {
      releaseFirstFetch = resolve
    })

    const monitor = new RunnerSlotMonitor({
      postHandoffPollMs: 0,
      postHandoffGraceMs: 500,
      isStopped: () => false,
      getRunSignal: () => undefined,
      getActiveSlot: (id) => (id === slot.taskId ? slot : undefined),
      isOperatorStopped: () => false,
      isBoardDropped: () => false,
      fetchSingleObservation: async () => {
        fetchCalls += 1
        if (fetchCalls === 1) {
          await firstFetchGate
          return {
            status: 'In progress',
            role: 'developer',
            blockers: [],
            leased: true,
            leaseRun: 'run-1',
            cursor: '2',
            boardStatuses: BOARD_STATUSES,
          }
        }
        return {
          status: 'In review',
          role: 'reviewer',
          blockers: [],
          leased: false,
          leaseRun: null,
          cursor: '3',
          boardStatuses: BOARD_STATUSES,
        }
      },
      onBoardStatuses: () => undefined,
      getBoardStatuses: () => BOARD_STATUSES,
      formatRoleLabel: (_b, role) => role,
      log: () => undefined,
      trackCompletion: (p) => {
        const tracked = p.finally(() => pending.delete(tracked))
        pending.add(tracked)
      },
      onSlotExited: async () => undefined,
    })

    const watchPromise = monitor.monitorSlot(slot, handle)
    monitor.scheduleCheck(slot.taskId)
    monitor.scheduleCheck(slot.taskId) // coalesced into pendingRecheck
    releaseFirstFetch()
    await Promise.allSettled(pending)
    expect(fetchCalls).toBe(2)

    monitor.cancelReapTimersForBoard('b-1')
    monitor.clearAllTimers()
    resolveExit({ exitCode: 0 })
    await watchPromise
    expect(killedSignals).toEqual([])
  })

  it('retries transient HTTP errors and drops unavailable boards when fetching observations via MSW', async () => {
    const client = new SupersonicRestClient({
      serverUrl: 'https://supersonic.test',
      token: 'test-token',
    })
    let attempts = 0
    server.use(
      http.get('https://supersonic.test/api/v1/projects/p-1/tasks/t-1', () => {
        attempts += 1
        if (attempts === 1) {
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'try again' } },
            { status: 503 },
          )
        }
        return HttpResponse.json({
          cursor: '42',
          task: {
            id: 't-1',
            key: 'ENG-1',
            title: 'Task 1',
            status: 'In review',
            role: 'reviewer',
            assignee_kind: 'role',
            blockers: [],
            leased: false,
            lease_run: null,
          },
          board: {
            id: 'b-1',
            name: 'Engineering',
            key: 'ENG',
            statuses: BOARD_STATUSES,
            roles: ['developer', 'reviewer'],
            stage_order: ['Ready', 'In progress', 'In review', 'Done'],
          },
        })
      }),
    )

    const dropped: Array<{ boardId: string; reason: string }> = []
    const obs = await fetchTaskObservationWithRetries({
      client,
      projectId: 'p-1',
      boardId: 'b-1',
      taskId: 't-1',
      retryDelaysMs: [1],
      onBoardUnavailable: (boardId, reason) => dropped.push({ boardId, reason }),
    })
    expect(attempts).toBe(2)
    expect(obs?.status).toBe('In review')
    expect(obs?.cursor).toBe('42')
    expect(dropped).toEqual([])

    server.use(
      http.get('https://supersonic.test/api/v1/projects/p-1/tasks/t-2', () =>
        HttpResponse.json(
          { error: { code: 'board_archived', message: 'Board archived' } },
          { status: 404 },
        ),
      ),
    )

    const single = await fetchSingleTaskObservation({
      client,
      projectId: 'p-1',
      boardId: 'b-gone',
      taskId: 't-2',
      onBoardUnavailable: (boardId, reason) => dropped.push({ boardId, reason }),
    })
    expect(single).toBeNull()
    expect(dropped).toEqual([{ boardId: 'b-gone', reason: 'board_archived' }])
  })
})
