import { PassThrough } from 'node:stream'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  SupersonicRestClient,
  createInitialCockpitState,
  detectTerminalEnvironment,
  type BoardListener,
  type BoardSnapshot,
  type CockpitState,
} from '@supersonic/core'
import { createTestServer } from '@supersonic/core/testing/msw'
import { createTuiSessionListenersController } from './tui-session-listeners'
import type { TuiSessionRuntime } from './tui-session-types'

const SERVER_URL = 'https://tui-listeners.supersonic.test'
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
      endpoint: `${SERVER_URL}/mcp`,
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
    endpoint: `${SERVER_URL}/mcp`,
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
  it('fetches board listeners via REST v1 and prunes locally when expires_at elapses', async () => {
    const shortExpiryIso = new Date(Date.now() + 80).toISOString()
    const longExpiryIso = new Date(Date.now() + 60_000).toISOString()

    server.use(
      http.get(
        `${SERVER_URL}/api/v1/projects/${PROJECT_ID}/boards/:boardId/listeners`,
        ({ params }) => {
          const boardId = String(params['boardId'])
          if (boardId === BOARD_A) {
            return HttpResponse.json({
              board_id: BOARD_A,
              as_of: new Date().toISOString(),
              role_counts: { developer: 1, reviewer: 1 },
              listeners: [
                {
                  worker_id: 'skill:short',
                  source: 'skill',
                  mode: 'poll',
                  roles: ['developer'],
                  poll_interval_seconds: 60,
                  account_id: 'acc-1',
                  owner_handle: 'alice',
                  last_seen_at: new Date().toISOString(),
                  expires_at: shortExpiryIso,
                },
                {
                  worker_id: 'tui:long',
                  source: 'tui',
                  mode: 'live',
                  roles: ['reviewer'],
                  poll_interval_seconds: null,
                  account_id: 'acc-2',
                  owner_handle: 'victor',
                  last_seen_at: new Date().toISOString(),
                  expires_at: longExpiryIso,
                },
              ],
            })
          }
          return HttpResponse.json({
            board_id: boardId,
            as_of: new Date().toISOString(),
            role_counts: {},
            listeners: [],
          })
        },
      ),
    )

    const { runtime, getState, getRedraws } = makeRuntime({ listenersPollMs: 0 })
    const ctrl = createTuiSessionListenersController(runtime)

    await ctrl.refreshBoardListeners({ allBoards: true })
    expect(getState().boardListeners?.map((l) => l.worker_id)).toEqual(['skill:short', 'tui:long'])
    expect(getState().boardListenersByBoardId?.[BOARD_B]).toEqual([])
    const redrawsBeforeExpiry = getRedraws()

    // Wait for local expires_at timer to prune 'skill:short' without another network call
    await new Promise((r) => setTimeout(r, 140))
    expect(getState().boardListeners?.map((l) => l.worker_id)).toEqual(['tui:long'])
    expect(getRedraws()).toBeGreaterThan(redrawsBeforeExpiry)

    ctrl.stopListenersPolling()
    runtime.controller.abort()
  })
})
