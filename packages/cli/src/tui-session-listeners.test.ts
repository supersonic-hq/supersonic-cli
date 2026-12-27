import { PassThrough } from 'node:stream'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  SupersonicRestClient,
  createInitialCockpitState,
  detectTerminalEnvironment,
  getActiveListenersForBoard,
  type BoardListener,
  type BoardSnapshot,
  type CockpitState,
} from '@supersonic/core'
import { FakeBoard, FakeProject } from '@supersonic/core/testing/fake-board'
import { createGate, createTestServer, waitFor } from '@supersonic/core/testing/msw'
import { createTuiSessionListenersController } from './tui-session-listeners'
import type { TuiSessionRuntime } from './tui-session-types'

const SERVER_URL = 'https://tui-listeners.supersonic.test'
const MCP_ENDPOINT = `${SERVER_URL}/mcp`
const PROJECT_ID = 'p-1'
const BOARD_A = 'b-1'
const BOARD_B = 'b-2'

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

function makeSnapshot(): BoardSnapshot {
  return {
    board: {
      id: BOARD_A,
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer', 'reviewer'],
      stage_order: ['Ready', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        Done: { kind: 'completed', role: null },
      },
    },
    tasks: [],
  }
}

function makeRuntime(opts?: { listenersPollMs?: number; initialListeners?: BoardListener[] }): {
  runtime: TuiSessionRuntime
  getState: () => CockpitState
  getRedraws: () => number
} {
  const controller = new AbortController()
  const client = new SupersonicRestClient({ serverUrl: SERVER_URL, token: 'tok' })
  const initialState = createInitialCockpitState({
    serverUrl: SERVER_URL,
    projectId: PROJECT_ID,
    boardId: BOARD_A,
    snapshot: makeSnapshot(),
    ...(opts?.initialListeners !== undefined ? { boardListeners: opts.initialListeners } : {}),
  })
  let state = initialState
  let currentBoardId = BOARD_A
  let redraws = 0

  const runtime: TuiSessionRuntime = {
    options: {
      initialState,
      client,
      endpoint: MCP_ENDPOINT,
      token: 'tok',
      projectId: PROJECT_ID,
      boardId: BOARD_A,
      cwd: '/tmp',
      configDir: '/tmp',
      env: {},
      environment: detectTerminalEnvironment({ env: {} }),
      emitOscStatus: false,
      input: new PassThrough(),
      output: new PassThrough(),
      ...(opts?.listenersPollMs !== undefined ? { listenersPollMs: opts.listenersPollMs } : {}),
    },
    client,
    endpoint: MCP_ENDPOINT,
    token: 'tok',
    projectId: PROJECT_ID,
    cwd: '/tmp',
    homeDir: undefined,
    worktreeBootstrap: undefined,
    env: {},
    platform: process.platform,
    cacheDir: '/tmp',
    emitOscStatus: false,
    input: new PassThrough(),
    output: new PassThrough(),
    useAltScreen: false,
    isGitRepo: true,
    workspaceRootForGit: '/tmp',
    controller,
    headlessSpawner: null,
    effectiveSpawner: () => ({ waitForExit: async () => ({ exitCode: 0 }) }),
    activeBoardsList: [
      { id: BOARD_A, key: 'ENG', name: 'Engineering' },
      { id: BOARD_B, key: 'CNT', name: 'Content' },
    ],
    boardKeyById: new Map([
      [BOARD_A, 'ENG'],
      [BOARD_B, 'CNT'],
    ]),
    boardSnapshotsById: new Map([[BOARD_A, makeSnapshot()]]),
    boardMetadataById: new Map(),
    boardStagePaginationById: new Map(),
    boardViewTabById: new Map(),
    getState: () => state,
    setState: (next: CockpitState) => {
      state = next
    },
    getCurrentBoardId: () => currentBoardId,
    setCurrentBoardId: (id: string) => {
      currentBoardId = id
    },
    isCleanedUp: () => false,
    isTakeoverInProgress: () => false,
    setTakeoverInProgress: () => {},
    getWindowTitle: () => 'Supersonic',
    loadCurrentWorkspaceConfig: () => {
      throw new Error('unused')
    },
    collectProjectTasks: () => [],
    refreshPassiveUpdateNotice: (s: CockpitState) => s,
    setLastOscSequence: () => {},
    redraw: () => {
      redraws += 1
    },
    syncWorkersState: () => {},
    recordFinishedWorker: () => {},
    suspendTuiForTakeover: () => {},
    resumeTuiAfterTakeover: () => {},
  }

  return { runtime, getState: () => state, getRedraws: () => redraws }
}

describe('tui-session-listeners', () => {
  it('fetches board listeners from FakeBoard via REST v1 and prunes locally when expires_at elapses', async () => {
    let fakeNow = Date.parse('2026-12-27T16:00:00.000Z')
    const now = () => fakeNow

    const boardA = new FakeBoard({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boardId: BOARD_A,
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer', 'reviewer'],
      now,
    })
    const boardB = new FakeBoard({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boardId: BOARD_B,
      boardName: 'Content',
      boardKey: 'CNT',
      roles: ['writer'],
      now,
    })

    // Seed short-lived (40ms) and long-lived (60s) listeners against the deterministic clock
    boardA.heartbeatListener({
      worker_id: 'skill:short',
      source: 'skill',
      mode: 'poll',
      poll_interval_seconds: 60,
      roles: ['developer'],
      owner_handle: 'alice',
      ttl_seconds: 0.04,
      nowMs: fakeNow,
    })
    boardA.heartbeatListener({
      worker_id: 'tui:long',
      source: 'tui',
      mode: 'live',
      roles: ['reviewer'],
      owner_handle: 'victor',
      ttl_seconds: 60,
      nowMs: fakeNow,
    })

    const project = new FakeProject({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boards: [boardA, boardB],
    })
    server.use(...project.createHandlers())

    const { runtime, getState, getRedraws } = makeRuntime({ listenersPollMs: 0 })
    const ctrl = createTuiSessionListenersController(runtime, { now })

    await ctrl.refreshBoardListeners({ allBoards: true })
    expect(getState().boardListeners?.map((l) => l.worker_id)).toEqual(['skill:short', 'tui:long'])
    expect(getState().boardListenersByBoardId?.[BOARD_B]).toEqual([])
    const redrawsBeforeExpiry = getRedraws()

    // Advance deterministic clock past skill:short's expires_at; local timer prunes without another fetch
    fakeNow += 100
    await waitFor(
      () =>
        getState()
          .boardListeners?.map((l) => l.worker_id)
          .join(',') === 'tui:long',
    )
    expect(getRedraws()).toBeGreaterThan(redrawsBeforeExpiry)

    ctrl.stopListenersPolling()
    runtime.controller.abort()
  })

  it('coalesces overlapping refreshBoardListeners calls instead of dropping concurrent refreshes', async () => {
    const boardA = new FakeBoard({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boardId: BOARD_A,
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer', 'reviewer'],
    })
    const boardB = new FakeBoard({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boardId: BOARD_B,
      boardName: 'Content',
      boardKey: 'CNT',
      roles: ['writer'],
    })
    boardA.heartbeatListener({
      worker_id: 'tui:initial',
      source: 'tui',
      mode: 'live',
      roles: ['developer'],
      ttl_seconds: 120,
    })

    const firstFetchRelease = createGate()
    const firstFetchEntered = createGate()
    let boardARequests = 0

    const project = new FakeProject({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boards: [boardA, boardB],
    })

    server.use(
      http.get(
        `${SERVER_URL}/api/v1/projects/${PROJECT_ID}/boards/${BOARD_A}/listeners`,
        async () => {
          boardARequests += 1
          if (boardARequests === 1) {
            firstFetchEntered.resolve()
            await firstFetchRelease.promise
          }
          return HttpResponse.json(boardA.listListeners())
        },
      ),
      ...project.createHandlers(),
    )

    const { runtime, getState } = makeRuntime({ listenersPollMs: 0 })
    const ctrl = createTuiSessionListenersController(runtime)

    // Kick off first fetch (Board A only) and wait until it is in flight
    const p1 = ctrl.refreshBoardListeners({ boardIds: [BOARD_A] })
    await firstFetchEntered.promise

    // While p1 is in flight, mutate listeners on both boards and trigger overlapping refreshes
    boardA.heartbeatListener({
      worker_id: 'skill:new-a',
      source: 'skill',
      mode: 'live',
      roles: ['reviewer'],
      ttl_seconds: 120,
    })
    boardB.heartbeatListener({
      worker_id: 'tui:new-b',
      source: 'tui',
      mode: 'live',
      roles: ['writer'],
      ttl_seconds: 120,
    })

    const p2 = ctrl.refreshBoardListeners({ boardIds: [BOARD_B] })
    const p3 = ctrl.refreshBoardListeners({ allBoards: true })

    firstFetchRelease.resolve()
    await Promise.all([p1, p2, p3])

    expect(boardARequests).toBe(2)
    expect(getState().boardListeners?.map((l) => l.worker_id)).toEqual([
      'tui:initial',
      'skill:new-a',
    ])
    expect(getState().boardListenersByBoardId?.[BOARD_B]?.map((l) => l.worker_id)).toEqual([
      'tui:new-b',
    ])

    ctrl.stopListenersPolling()
    runtime.controller.abort()
  })

  it('keeps working when one board returns an error and supports periodic polling start/stop', async () => {
    const boardA = new FakeBoard({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boardId: BOARD_A,
      roles: ['developer'],
    })
    boardA.heartbeatListener({
      worker_id: 'tui:a-1',
      source: 'tui',
      mode: 'live',
      roles: ['developer'],
      ttl_seconds: 120,
    })

    let pollCount = 0
    server.use(
      http.get(`${SERVER_URL}/api/v1/projects/${PROJECT_ID}/boards/${BOARD_A}/listeners`, () => {
        pollCount += 1
        return HttpResponse.json(boardA.listListeners())
      }),
      http.get(`${SERVER_URL}/api/v1/projects/${PROJECT_ID}/boards/${BOARD_B}/listeners`, () =>
        HttpResponse.json({ error: 'internal_error' }, { status: 500 }),
      ),
    )

    const { runtime, getState } = makeRuntime({ listenersPollMs: 50 })
    const ctrl = createTuiSessionListenersController(runtime)

    await ctrl.refreshBoardListeners({ allBoards: true })
    expect(getState().boardListeners?.map((l) => l.worker_id)).toEqual(['tui:a-1'])

    const countBeforePoll = pollCount
    ctrl.startListenersPolling()
    await waitFor(() => pollCount > countBeforePoll)

    ctrl.stopListenersPolling()
    runtime.controller.abort()
  })

  it('keeps boardListeners omitted on an uncached board when another board expires or refreshes', async () => {
    let fakeNow = Date.parse('2026-12-27T16:00:00.000Z')
    const now = () => fakeNow

    const boardA = new FakeBoard({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boardId: BOARD_A,
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer', 'reviewer'],
      now,
    })
    const boardB = new FakeBoard({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boardId: BOARD_B,
      boardName: 'Content',
      boardKey: 'CNT',
      roles: ['writer'],
      now,
    })

    boardA.heartbeatListener({
      worker_id: 'skill:short-a',
      source: 'skill',
      mode: 'poll',
      poll_interval_seconds: 60,
      roles: ['developer'],
      ttl_seconds: 0.04,
      nowMs: fakeNow,
    })

    let failBoardB = true
    server.use(
      http.get(`${SERVER_URL}/api/v1/projects/${PROJECT_ID}/boards/${BOARD_A}/listeners`, () =>
        HttpResponse.json(boardA.listListeners()),
      ),
      http.get(`${SERVER_URL}/api/v1/projects/${PROJECT_ID}/boards/${BOARD_B}/listeners`, () => {
        if (failBoardB) {
          return HttpResponse.json({ error: 'internal_error' }, { status: 500 })
        }
        return HttpResponse.json(boardB.listListeners())
      }),
    )

    const { runtime, getState } = makeRuntime({ listenersPollMs: 0 })
    const ctrl = createTuiSessionListenersController(runtime, { now })

    // Fetch Board A only (Board B remains uncached)
    await ctrl.refreshBoardListeners({ boardIds: [BOARD_A] })
    expect(getState().boardListeners?.map((l) => l.worker_id)).toEqual(['skill:short-a'])

    // Simulate switchToBoard(BOARD_B) where Board B is uncached so boardListeners is omitted
    runtime.setCurrentBoardId(BOARD_B)
    const { boardListeners: _omitted, ...stateWithoutBoardListeners } = runtime.getState()
    runtime.setState({
      ...stateWithoutBoardListeners,
      boardId: BOARD_B,
    })
    expect(getState().boardListeners).toBeUndefined()
    expect(getActiveListenersForBoard(getState(), fakeNow)).toBeNull()

    // Advance deterministic clock past Board A's expiry so applyListenersToState fires from expiryTimer
    fakeNow += 100
    await waitFor(() => getState().boardListenersByBoardId?.[BOARD_A]?.length === 0)
    expect(getState().boardListeners).toBeUndefined()
    expect(getActiveListenersForBoard(getState(), fakeNow)).toBeNull()

    // A refresh where Board A succeeds while uncached Board B fails must still leave boardListeners omitted
    await ctrl.refreshBoardListeners({ allBoards: true })
    expect(getState().boardListeners).toBeUndefined()
    expect(getActiveListenersForBoard(getState(), fakeNow)).toBeNull()

    // Once Board B actually fetches (even empty), boardListeners becomes []
    failBoardB = false
    await ctrl.refreshBoardListeners({ boardIds: [BOARD_B] })
    expect(getState().boardListeners).toEqual([])
    expect(getActiveListenersForBoard(getState(), fakeNow)).toEqual([])

    ctrl.stopListenersPolling()
    runtime.controller.abort()
  })
})
