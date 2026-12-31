import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  SupersonicRestClient,
  createInitialCockpitState,
  handleCockpitKey,
  mergeWorkspaceConfigs,
  type BoardSnapshot,
  type BoardTaskSummary,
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

function makeDoneTasks(count: number, prefix = 'Done item'): BoardTaskSummary[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `done-${String(idx + 1)}`,
    key: `ENG-${String(100 + idx + 1)}`,
    title: `${prefix} ${String(idx + 1)}`,
    status: 'Done',
    role: 'developer',
    assignee_kind: 'role',
    claimable: false,
    leased: false,
    blockers: [],
    prerequisites: [],
  }))
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition')
    }
    await new Promise((r) => setTimeout(r, 10))
  }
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

  it('refreshes visible Done/All-with-Done live, invalidates hidden Done and background boards, and skips redundant fetches on unrelated updates', async () => {
    const dir = makeTempDir()
    const readyTask: BoardTaskSummary = {
      id: 't-ready',
      key: 'ENG-1',
      title: 'Active task',
      status: 'Ready',
      role: 'developer',
      assignee_kind: 'role',
      claimable: true,
      leased: false,
      blockers: [],
      prerequisites: [],
    }

    let serverDoneCount = 9
    let serverDonePrefix = 'Done v1'
    let serverDoneNext: string | null = null
    let doneFetchCount = 0

    server.use(
      ...createRestHandlers(
        {
          listTasks: (_projectId, url) => {
            const stage = url.searchParams.get('stage')
            const stageCounts = { Ready: 1, 'In progress': 0, Done: serverDoneCount }
            if (stage === 'Done') {
              doneFetchCount += 1
              const pageItems = makeDoneTasks(Math.min(10, serverDoneCount), serverDonePrefix)
              return {
                board: SAMPLE_BOARD,
                items: pageItems,
                next: serverDoneNext,
                total: serverDoneCount,
                stage_counts: stageCounts,
              }
            }
            return {
              board: SAMPLE_BOARD,
              items: [readyTask],
              next: null,
              total: 1,
              stage_counts: stageCounts,
            }
          },
        },
        TEST_SERVER,
      ),
    )

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok-test' })
    const initialSnapshot = await client.listTasks('p-1', 'b-1', { includeCompleted: false })
    const { runtime } = createTestRuntime({
      client,
      initialSnapshot,
      boardId: 'b-1',
      cwd: dir,
    })
    const data = createTuiSessionDataController(runtime)

    // 1. Open Done tab (column index 3: All, Ready, In progress, Done) -> loads 9 items, nextCursor: null
    runtime.setState({ ...runtime.getState(), selectedColumnIndex: 3 })
    await data.loadCompletedStagePage('Done', null)
    expect(doneFetchCount).toBe(1)
    expect(runtime.getState().snapshot.tasks.filter((t) => t.status === 'Done')).toHaveLength(9)
    expect(runtime.getState().stagePagination?.['Done']?.nextCursor).toBeNull()

    // Select item index 2 (done-3) to verify selection preservation on live reload
    runtime.setState({ ...runtime.getState(), selectedTaskIndex: 2 })

    // 2. Unrelated active-stage update (stage_counts.Done still 9, affectedStages: ['Ready']) -> no Done refetch
    data.scheduleBoardRefresh({ affectedStages: ['Ready'] })
    await new Promise((r) => setTimeout(r, 40))
    expect(doneFetchCount).toBe(1)
    expect(runtime.getState().stagePagination?.['Done']?.loaded).toBe(true)

    // 3. Active Done tab receives live refresh with stage_counts.Done = 22 -> auto-reloads Done with 10 items + nextCursor
    serverDoneCount = 22
    serverDoneNext = 'done-p2'
    data.scheduleBoardRefresh({ affectedStages: ['In progress', 'Done'] })
    await waitUntil(
      () => doneFetchCount === 2 && runtime.getState().stagePagination?.['Done']?.loaded === true,
    )
    expect(runtime.getState().snapshot.stage_counts?.['Done']).toBe(22)
    expect(runtime.getState().snapshot.tasks.filter((t) => t.status === 'Done')).toHaveLength(10)
    expect(runtime.getState().stagePagination?.['Done']?.nextCursor).toBe('done-p2')
    expect(runtime.getState().selectedTaskIndex).toBe(2)

    // 4. In-place edit inside Done (count still 22, affectedStages: ['Done']) -> refreshes visible Done live
    serverDonePrefix = 'Done edited'
    data.scheduleBoardRefresh({ affectedStages: ['Done'] })
    await waitUntil(
      () =>
        doneFetchCount === 3 &&
        runtime.getState().snapshot.tasks.some((t) => t.title === 'Done edited 1'),
    )

    // 5. Hidden Done tab (switch to Ready, index 1) + stage_counts.Done = 25 -> invalidates without fetching
    runtime.setState({ ...runtime.getState(), selectedColumnIndex: 1 })
    serverDoneCount = 25
    serverDonePrefix = 'Done v3'
    data.scheduleBoardRefresh()
    await waitUntil(() => runtime.getState().snapshot.stage_counts?.['Done'] === 25)
    await new Promise((r) => setTimeout(r, 40))
    expect(doneFetchCount).toBe(3)
    expect(runtime.getState().stagePagination?.['Done']?.loaded).toBe(false)
    expect(runtime.getState().stagePagination?.['Done']?.nextCursor).toBeNull()

    // Switching back to Done (Ready -> In progress -> Done) triggers load_stage_page immediately
    const toInProgress = handleCockpitKey(runtime.getState(), 'l')
    const switchToDone = handleCockpitKey(toInProgress.state, 'l')
    expect(switchToDone.action).toEqual({ type: 'load_stage_page', stage: 'Done' })
    runtime.setState(switchToDone.state)
    await data.loadCompletedStagePage('Done', null)
    expect(doneFetchCount).toBe(4)
    expect(runtime.getState().snapshot.tasks.some((t) => t.title === 'Done v3 1')).toBe(true)

    // 6. All tab with includeDoneInAll: true refreshes live; false invalidates for next `d` toggle
    runtime.setState({
      ...runtime.getState(),
      selectedColumnIndex: 0,
      includeDoneInAll: true,
    })
    serverDoneCount = 26
    serverDonePrefix = 'Done all-live'
    data.scheduleBoardRefresh()
    await waitUntil(
      () =>
        doneFetchCount === 5 &&
        runtime.getState().snapshot.tasks.some((t) => t.title === 'Done all-live 1'),
    )

    // Toggle includeDoneInAll off -> next update invalidates without fetching
    const hideDone = handleCockpitKey(runtime.getState(), 'd')
    runtime.setState(hideDone.state)
    expect(runtime.getState().includeDoneInAll).toBe(false)
    serverDoneCount = 27
    serverDonePrefix = 'Done after-toggle'
    data.scheduleBoardRefresh()
    await waitUntil(() => runtime.getState().snapshot.stage_counts?.['Done'] === 27)
    await new Promise((r) => setTimeout(r, 40))
    expect(doneFetchCount).toBe(5)
    expect(runtime.getState().stagePagination?.['Done']?.loaded).toBe(false)

    // Toggling `d` back on returns load_stage_page for Done
    const showDone = handleCockpitKey(runtime.getState(), 'd')
    expect(showDone.action).toEqual({ type: 'load_stage_page', stage: 'Done' })

    // 7. Background board invalidation updates boardStagePaginationById
    runtime.boardStagePaginationById.set('b-bg', {
      Done: {
        loaded: true,
        loading: false,
        loadingMore: false,
        nextCursor: 'bg-p2',
        error: null,
        total: 12,
      },
    })
    data.invalidateBackgroundBoardCompletedStages('b-bg', { affectedStages: ['Ready'] })
    expect(runtime.boardStagePaginationById.get('b-bg')?.['Done']?.loaded).toBe(true)
    data.invalidateBackgroundBoardCompletedStages('b-bg', { affectedStages: ['Done'] })
    expect(runtime.boardStagePaginationById.get('b-bg')?.['Done']?.loaded).toBe(false)
    expect(runtime.boardStagePaginationById.get('b-bg')?.['Done']?.nextCursor).toBeNull()
  })

  it('re-fetches when a completed stage is invalidated while an initial page fetch is in flight', async () => {
    const dir = makeTempDir()
    const readyTask: BoardTaskSummary = {
      id: 't-ready',
      key: 'ENG-1',
      title: 'Open work',
      status: 'Ready',
      role: 'developer',
      assignee_kind: 'role',
      claimable: true,
      leased: false,
      blockers: [],
      prerequisites: [],
    }

    let doneCalls = 0
    const releaseFirstDoneHolder: { resolve: (() => void) | null } = { resolve: null }
    let serverDoneCount = 9

    server.use(
      ...createRestHandlers(
        {
          listTasks: async (_projectId, url) => {
            const stage = url.searchParams.get('stage')
            if (stage === 'Done') {
              doneCalls += 1
              if (doneCalls === 1) {
                await new Promise<void>((resolve) => {
                  releaseFirstDoneHolder.resolve = resolve
                })
                return {
                  board: SAMPLE_BOARD,
                  items: [
                    {
                      id: 'd-old',
                      key: 'ENG-9',
                      title: 'Old Done',
                      status: 'Done',
                      role: 'developer',
                      assignee_kind: 'role' as const,
                      claimable: false,
                      leased: false,
                      blockers: [],
                      prerequisites: [],
                    },
                  ],
                  next: null,
                  total: 9,
                  stage_counts: { Ready: 1, 'In progress': 0, Done: 9 },
                }
              }
              return {
                board: SAMPLE_BOARD,
                items: [
                  {
                    id: 'd-fresh',
                    key: 'ENG-22',
                    title: 'Fresh Done 22',
                    status: 'Done',
                    role: 'developer',
                    assignee_kind: 'role' as const,
                    claimable: false,
                    leased: false,
                    blockers: [],
                    prerequisites: [],
                  },
                ],
                next: 'done-p2',
                total: 22,
                stage_counts: { Ready: 1, 'In progress': 0, Done: 22 },
              }
            }
            return {
              board: SAMPLE_BOARD,
              items: [readyTask],
              next: null,
              total: 1,
              stage_counts: { Ready: 1, 'In progress': 0, Done: serverDoneCount },
            }
          },
        },
        TEST_SERVER,
      ),
    )

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok-test' })
    const initialSnapshot = await client.listTasks('p-1', 'b-1', { includeCompleted: false })
    const { runtime } = createTestRuntime({
      client,
      initialSnapshot,
      boardId: 'b-1',
      cwd: dir,
    })
    runtime.setState({ ...runtime.getState(), selectedColumnIndex: 3 })
    const data = createTuiSessionDataController(runtime)

    // Start first Done page load (held open)
    const firstLoadPromise = data.loadCompletedStagePage('Done', null)
    await new Promise((r) => setTimeout(r, 20))
    expect(doneCalls).toBe(1)

    // While first Done page is in flight, a live refresh arrives with stage_counts.Done = 22
    serverDoneCount = 22
    data.scheduleBoardRefresh({ affectedStages: ['Done'] })
    await new Promise((r) => setTimeout(r, 30))

    // Release first (now-stale) response -> controller automatically loops and fetches fresh page 1
    releaseFirstDoneHolder.resolve?.()
    await firstLoadPromise

    expect(doneCalls).toBe(2)
    expect(runtime.getState().snapshot.tasks.some((t) => t.id === 'd-fresh')).toBe(true)
    expect(runtime.getState().snapshot.tasks.some((t) => t.id === 'd-old')).toBe(false)
    expect(runtime.getState().stagePagination?.['Done']?.loaded).toBe(true)
    expect(runtime.getState().stagePagination?.['Done']?.nextCursor).toBe('done-p2')
  })
})
