import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  SupersonicRestClient,
  createInitialCockpitState,
  mergeWorkspaceConfigs,
  type BoardSnapshot,
  type CockpitState,
} from '@supersonic/core'
import { createRestHandlers, createTestServer } from '@supersonic/core/testing/msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createTuiSessionDataController } from './tui-session-data'
import type { TuiSessionRuntime } from './tui-session-types'

const TEST_SERVER = 'https://tui-session-data.supersonic.test'
const server = createTestServer()
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-session-data-'))
  tempDirs.push(dir)
  return dir
}

const SAMPLE_BOARD: BoardSnapshot['board'] = {
  id: 'b-1',
  key: 'ENG',
  name: 'Engineering',
  roles: ['developer', 'reviewer'],
  stage_order: ['Ready', 'In progress', 'Done'],
  statuses: {
    Ready: { kind: 'claimable', role: null },
    'In progress': { kind: 'working', role: null },
    Done: { kind: 'completed', role: null },
  },
}

function createTestRuntime(params: {
  client: SupersonicRestClient
  initialSnapshot: BoardSnapshot
  boardId: string
  cwd: string
}): { runtime: TuiSessionRuntime; getRedraws: () => number } {
  const controller = new AbortController()
  let state: CockpitState = createInitialCockpitState({
    serverUrl: TEST_SERVER,
    projectId: 'p-1',
    boardId: params.boardId,
    snapshot: params.initialSnapshot,
  })
  let currentBoardId = params.boardId
  let redrawCount = 0

  const activeBoardsList = [
    {
      id: params.initialSnapshot.board.id,
      key: params.initialSnapshot.board.key,
      name: params.initialSnapshot.board.name,
    },
  ]
  const boardKeyById = new Map(activeBoardsList.map((b) => [b.id, b.key]))
  const boardSnapshotsById = new Map<string, BoardSnapshot>([
    [params.boardId, params.initialSnapshot],
  ])
  const boardMetadataById = new Map([
    [
      params.initialSnapshot.board.id,
      {
        id: params.initialSnapshot.board.id,
        name: params.initialSnapshot.board.name,
        key: params.initialSnapshot.board.key,
        roles: [...params.initialSnapshot.board.roles],
        stage_order: [...params.initialSnapshot.board.stage_order],
        statuses: { ...params.initialSnapshot.board.statuses },
      },
    ],
  ])

  const runtime: TuiSessionRuntime = {
    options: {
      initialState: state,
      client: params.client,
      endpoint: `${TEST_SERVER}/mcp`,
      token: 'tok-test',
      projectId: 'p-1',
      boardId: params.boardId,
      cwd: params.cwd,
      configDir: params.cwd,
      env: {},
      environment: {
        isSsh: false,
        isHeadless: false,
        canOpenLocalBrowser: true,
      },
      emitOscStatus: false,
      input: new PassThrough(),
      output: new PassThrough(),
      docLoadDebounceMs: 0,
    },
    client: params.client,
    endpoint: `${TEST_SERVER}/mcp`,
    token: 'tok-test',
    projectId: 'p-1',
    cwd: params.cwd,
    homeDir: undefined,
    worktreeBootstrap: undefined,
    env: {},
    platform: process.platform,
    cacheDir: params.cwd,
    emitOscStatus: false,
    input: new PassThrough(),
    output: new PassThrough(),
    useAltScreen: false,
    isGitRepo: false,
    workspaceRootForGit: params.cwd,
    controller,
    headlessSpawner: null,
    effectiveSpawner: () => ({ waitForExit: async () => ({ exitCode: 0, signal: null }) }),
    activeBoardsList,
    boardKeyById,
    boardSnapshotsById,
    boardMetadataById,
    boardStagePaginationById: new Map(),
    boardViewTabById: new Map(),
    getState: () => state,
    setState: (next) => {
      state = next
    },
    getCurrentBoardId: () => currentBoardId,
    setCurrentBoardId: (nextId) => {
      currentBoardId = nextId
    },
    isCleanedUp: () => false,
    isTakeoverInProgress: () => false,
    setTakeoverInProgress: () => {},
    getWindowTitle: () => `Supersonic · ${state.snapshot.board.name}`,
    loadCurrentWorkspaceConfig: () => mergeWorkspaceConfigs(undefined, undefined),
    collectProjectTasks: () => state.snapshot.tasks,
    refreshPassiveUpdateNotice: (s) => s,
    setLastOscSequence: () => {},
    redraw: () => {
      redrawCount += 1
    },
    syncWorkersState: () => {},
    recordFinishedWorker: () => {},
    suspendTuiForTakeover: () => {},
    resumeTuiAfterTakeover: () => {},
  }

  return { runtime, getRedraws: () => redrawCount }
}

describe('tui-session-data', () => {
  beforeAll(() => {
    server.listen({ onUnhandledFrame: 'error' })
  })

  afterEach(() => {
    server.resetHandlers()
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  afterAll(() => {
    server.close()
  })

  it('loads docs pages, document bodies, search results, calendar events, and completed stage pagination over MSW', async () => {
    const dir = makeTempDir()
    const readyTask = {
      id: 't-ready',
      key: 'ENG-1',
      title: 'Open work',
      status: 'Ready',
      role: 'developer',
      assignee_kind: 'role' as const,
      claimable: true,
      leased: false,
      blockers: [],
      prerequisites: [],
    }
    const doneTask = {
      id: 't-done',
      key: 'ENG-2',
      title: 'Finished work',
      status: 'Done',
      role: 'developer',
      assignee_kind: 'role' as const,
      claimable: false,
      leased: false,
      blockers: [],
      prerequisites: [],
    }

    server.use(
      ...createRestHandlers(
        {
          listTasks: (_projectId, url) => {
            const stage = url.searchParams.get('stage')
            const includeCompleted = url.searchParams.get('include_completed') === 'true'
            if (stage === 'Done') {
              return { board: SAMPLE_BOARD, items: [doneTask], next: null, total: 1 }
            }
            return {
              board: SAMPLE_BOARD,
              items: includeCompleted ? [readyTask, doneTask] : [readyTask],
              next: null,
              total: includeCompleted ? 2 : 1,
            }
          },
          listPages: () => ({
            items: [
              {
                id: 'doc-1',
                title: 'Architecture',
                parent_id: null,
                position: 1,
                archive_root_id: null,
              },
            ],
            next: null,
          }),
          readDocument: () => ({
            id: 'doc-1',
            title: 'Architecture',
            revision: 3,
            markdown: '# Architecture\n\nDetails.',
            parent_id: null,
            position: 1,
            archive_root_id: null,
          }),
          searchLinks: () => ({
            items: [
              { id: 'doc-1', kind: 'document', title: 'Architecture', path: '/documents/doc-1' },
            ],
            next: null,
          }),
          listEvents: () => ({
            items: [
              {
                id: 'ev-1',
                title: 'Weekly Sync',
                starts_at: '2026-12-28T10:00:00Z',
                ends_at: '2026-12-28T11:00:00Z',
                document_id: 'doc-1',
                task_ids: ['t-ready'],
              },
            ],
            next: null,
          }),
        },
        TEST_SERVER,
      ),
    )

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok-test' })
    const initialSnapshot = await client.listTasks('p-1', 'b-1', { includeCompleted: false })
    const { runtime, getRedraws } = createTestRuntime({
      client,
      initialSnapshot,
      boardId: 'b-1',
      cwd: dir,
    })

    const data = createTuiSessionDataController(runtime)

    await data.refreshDocsPages({ reportStatus: true })
    expect(runtime.getState().docs.pages).toHaveLength(1)
    expect(runtime.getState().docs.activeDocument?.id).toBe('doc-1')

    await data.searchDocsByQuery('Arch')
    expect(runtime.getState().docs.searchResults?.[0]?.id).toBe('doc-1')

    await data.refreshCalendarEvents({ reportStatus: true })
    expect(runtime.getState().calendar.events).toHaveLength(1)

    await data.loadCompletedStagePage('Done', null)
    expect(runtime.getState().snapshot.tasks.some((t) => t.id === 't-done')).toBe(true)
    expect(runtime.getState().stagePagination?.['Done']?.loaded).toBe(true)
    expect(getRedraws()).toBeGreaterThan(0)
  })
})
