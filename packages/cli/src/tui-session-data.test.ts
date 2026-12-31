import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  SupersonicRestClient,
  createInitialCockpitState,
  getSelectedTask,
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
  extraBoards?: ReadonlyArray<{ id: string; key: string; name: string }>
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
    ...(params.extraBoards ?? []),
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

  it('reloads invalidated completed stages when switching tabs back to All with includeDoneInAll enabled', async () => {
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
    let serverDoneCount = 3
    let serverDonePrefix = 'Done initial'
    let doneFetches = 0

    server.use(
      ...createRestHandlers(
        {
          listTasks: (_projectId, url) => {
            const stage = url.searchParams.get('stage')
            const stageCounts = { Ready: 1, 'In progress': 0, Done: serverDoneCount }
            if (stage === 'Done') {
              doneFetches += 1
              return {
                board: SAMPLE_BOARD,
                items: makeDoneTasks(serverDoneCount, serverDonePrefix),
                next: null,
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

    // Enable includeDoneInAll on All tab and load initial Done items
    const enabled = handleCockpitKey(runtime.getState(), 'd')
    expect(enabled.action).toEqual({ type: 'load_stage_page', stage: 'Done' })
    runtime.setState(enabled.state)
    await data.loadCompletedStagePage('Done', null)
    expect(doneFetches).toBe(1)

    // Switch to Ready tab -> live update invalidates Done without fetching
    const toReady = handleCockpitKey(runtime.getState(), 'l')
    runtime.setState(toReady.state)
    serverDoneCount = 5
    serverDonePrefix = 'Done fresh'
    data.scheduleBoardRefresh({ affectedStages: ['Done'] })
    await waitUntil(() => runtime.getState().snapshot.stage_counts?.['Done'] === 5)
    expect(doneFetches).toBe(1)
    expect(runtime.getState().stagePagination?.['Done']?.loaded).toBe(false)

    // Switch back to All (`h`) -> emits load_stage_page for Done and loads updated items
    const backToAll = handleCockpitKey(runtime.getState(), 'h')
    expect(backToAll.state.selectedColumnIndex).toBe(0)
    expect(backToAll.state.includeDoneInAll).toBe(true)
    expect(backToAll.action).toEqual({ type: 'load_stage_page', stage: 'Done' })
    runtime.setState(backToAll.state)
    await data.loadCompletedStagePage('Done', null)

    expect(doneFetches).toBe(2)
    expect(runtime.getState().snapshot.tasks.filter((t) => t.status === 'Done')).toHaveLength(5)
    expect(runtime.getState().snapshot.tasks.some((t) => t.title === 'Done fresh 5')).toBe(true)
  })

  it('preserves non-stale cached completed tasks across background board refreshes and off-board scheduleBoardRefresh', async () => {
    const dir = makeTempDir()
    const boardB: BoardSnapshot['board'] = {
      id: 'b-2',
      key: 'CNT',
      name: 'Content',
      roles: ['writer'],
      stage_order: ['Ready', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        Done: { kind: 'completed', role: null },
      },
    }
    const readyA: BoardTaskSummary = {
      id: 'a-ready',
      key: 'ENG-1',
      title: 'Board A ready',
      status: 'Ready',
      role: 'developer',
      assignee_kind: 'role',
      claimable: true,
      leased: false,
      blockers: [],
      prerequisites: [],
    }
    const readyB: BoardTaskSummary = {
      id: 'b-ready',
      key: 'CNT-1',
      title: 'Board B ready',
      status: 'Ready',
      role: 'writer',
      assignee_kind: 'role',
      claimable: true,
      leased: false,
      blockers: [],
      prerequisites: [],
    }

    let boardADoneCount = 3
    let boardADonePrefix = 'Board A done'
    let boardADoneFetches = 0
    let holdNextBoardAActiveFetch = false
    const releaseHeldBoardAFetch: { resolve: (() => void) | null } = { resolve: null }

    server.use(
      ...createRestHandlers(
        {
          listTasks: async (_projectId, url) => {
            const bId = url.searchParams.get('board_id')
            const stage = url.searchParams.get('stage')
            if (bId === 'b-2') {
              return {
                board: boardB,
                items: [readyB],
                next: null,
                total: 1,
                stage_counts: { Ready: 1, Done: 0 },
              }
            }
            const countsA = { Ready: 1, 'In progress': 0, Done: boardADoneCount }
            if (stage === 'Done') {
              boardADoneFetches += 1
              return {
                board: SAMPLE_BOARD,
                items: makeDoneTasks(boardADoneCount, boardADonePrefix),
                next: null,
                total: boardADoneCount,
                stage_counts: countsA,
              }
            }
            if (holdNextBoardAActiveFetch) {
              holdNextBoardAActiveFetch = false
              await new Promise<void>((resolve) => {
                releaseHeldBoardAFetch.resolve = resolve
              })
            }
            return {
              board: SAMPLE_BOARD,
              items: [readyA],
              next: null,
              total: 1,
              stage_counts: countsA,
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
      extraBoards: [{ id: 'b-2', key: 'CNT', name: 'Content' }],
    })
    const data = createTuiSessionDataController(runtime)

    // 1. Load Done on board A (3 items, loaded: true)
    runtime.setState({ ...runtime.getState(), selectedColumnIndex: 3 })
    await data.loadCompletedStagePage('Done', null)
    expect(boardADoneFetches).toBe(1)
    expect(runtime.getState().snapshot.tasks.filter((t) => t.status === 'Done')).toHaveLength(3)

    // 2. Start a board A active refresh that resolves AFTER switching to board B (off-board branch of scheduleBoardRefresh)
    holdNextBoardAActiveFetch = true
    data.scheduleBoardRefresh()
    await waitUntil(() => releaseHeldBoardAFetch.resolve !== null)
    await data.switchToBoard('b-2', { persistLastBoard: false })
    expect(runtime.getCurrentBoardId()).toBe('b-2')
    releaseHeldBoardAFetch.resolve?.()
    await new Promise((r) => setTimeout(r, 30))

    // Board A's cached snapshot MUST preserve its 3 loaded Done tasks while Done count is unchanged
    expect(
      runtime.boardSnapshotsById.get('b-1')?.tasks.filter((t) => t.status === 'Done'),
    ).toHaveLength(3)
    expect(runtime.boardStagePaginationById.get('b-1')?.['Done']?.loaded).toBe(true)

    // 3. Trigger refreshOtherBoardsSnapshots({ force: true }) while on board B with board A's Done count still 3
    await data.refreshOtherBoardsSnapshots({ force: true })
    expect(
      runtime.boardSnapshotsById.get('b-1')?.tasks.filter((t) => t.status === 'Done'),
    ).toHaveLength(3)
    expect(runtime.boardStagePaginationById.get('b-1')?.['Done']?.loaded).toBe(true)

    // 4. Switch back to board A -> cached Done tasks remain intact without needing a refetch
    await data.switchToBoard('b-1', { persistLastBoard: false })
    expect(runtime.getState().snapshot.tasks.filter((t) => t.status === 'Done')).toHaveLength(3)
    expect(runtime.getState().stagePagination?.['Done']?.loaded).toBe(true)
    expect(boardADoneFetches).toBe(1)

    // 5. Switch to board B, change board A's Done count to 5, refreshOtherBoardsSnapshots -> invalidates and reloads on switch back
    await data.switchToBoard('b-2', { persistLastBoard: false })
    boardADoneCount = 5
    boardADonePrefix = 'Board A refreshed'
    await data.refreshOtherBoardsSnapshots({ force: true })
    expect(runtime.boardStagePaginationById.get('b-1')?.['Done']?.loaded).toBe(false)
    expect(
      runtime.boardSnapshotsById.get('b-1')?.tasks.filter((t) => t.status === 'Done'),
    ).toHaveLength(0)

    await data.switchToBoard('b-1', { persistLastBoard: false })
    await waitUntil(
      () =>
        boardADoneFetches === 2 &&
        runtime.getState().snapshot.tasks.filter((t) => t.status === 'Done').length === 5,
    )
    expect(runtime.getState().snapshot.tasks.some((t) => t.title === 'Board A refreshed 5')).toBe(
      true,
    )
  })

  it('clears cached loading state and guards catch on board switch during in-flight loadCompletedStagePage', async () => {
    const dir = makeTempDir()
    const boardB: BoardSnapshot['board'] = {
      id: 'b-2',
      key: 'CNT',
      name: 'Content',
      roles: ['writer'],
      stage_order: ['Ready', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        Done: { kind: 'completed', role: null },
      },
    }
    const readyA: BoardTaskSummary = {
      id: 'a-ready',
      key: 'ENG-1',
      title: 'Board A ready',
      status: 'Ready',
      role: 'developer',
      assignee_kind: 'role',
      claimable: true,
      leased: false,
      blockers: [],
      prerequisites: [],
    }
    const readyB: BoardTaskSummary = {
      id: 'b-ready',
      key: 'CNT-1',
      title: 'Board B ready',
      status: 'Ready',
      role: 'writer',
      assignee_kind: 'role',
      claimable: true,
      leased: false,
      blockers: [],
      prerequisites: [],
    }

    let boardADoneCalls = 0
    const releaseDone1: { resolve: (() => void) | null } = { resolve: null }
    const releaseDoneError: { resolve: (() => void) | null } = { resolve: null }
    let failNextBoardADone = false

    server.use(
      ...createRestHandlers(
        {
          listTasks: async (_projectId, url) => {
            const bId = url.searchParams.get('board_id')
            const stage = url.searchParams.get('stage')
            if (bId === 'b-2') {
              return {
                board: boardB,
                items: [readyB],
                next: null,
                total: 1,
                stage_counts: { Ready: 1, Done: 0 },
              }
            }
            if (stage === 'Done') {
              boardADoneCalls += 1
              if (boardADoneCalls === 1) {
                await new Promise<void>((resolve) => {
                  releaseDone1.resolve = resolve
                })
                return {
                  board: SAMPLE_BOARD,
                  items: makeDoneTasks(2, 'Aborted board A done'),
                  next: null,
                  total: 2,
                  stage_counts: { Ready: 1, 'In progress': 0, Done: 2 },
                }
              }
              if (failNextBoardADone) {
                failNextBoardADone = false
                await new Promise<void>((resolve) => {
                  releaseDoneError.resolve = resolve
                })
                throw new Error('simulated transient 500')
              }
              return {
                board: SAMPLE_BOARD,
                items: makeDoneTasks(2, 'Recovered board A done'),
                next: null,
                total: 2,
                stage_counts: { Ready: 1, 'In progress': 0, Done: 2 },
              }
            }
            return {
              board: SAMPLE_BOARD,
              items: [readyA],
              next: null,
              total: 1,
              stage_counts: { Ready: 1, 'In progress': 0, Done: 2 },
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
      extraBoards: [{ id: 'b-2', key: 'CNT', name: 'Content' }],
    })
    const data = createTuiSessionDataController(runtime)

    // 1. Success path during board switch: start Done load on board A, switch to board B before it settles
    runtime.setState({ ...runtime.getState(), selectedColumnIndex: 3 })
    const firstLoad = data.loadCompletedStagePage('Done', null)
    await waitUntil(() => releaseDone1.resolve !== null)
    expect(runtime.getState().stagePagination?.['Done']?.loading).toBe(true)

    await data.switchToBoard('b-2', { persistLastBoard: false })
    expect(runtime.getCurrentBoardId()).toBe('b-2')
    expect(runtime.boardStagePaginationById.get('b-1')?.['Done']?.loading).toBe(true)

    // Resolve board A's in-flight request while board B is active -> clears cached loading flag cleanly
    releaseDone1.resolve?.()
    await firstLoad
    expect(runtime.boardStagePaginationById.get('b-1')?.['Done']?.loading).toBe(false)
    expect(runtime.boardStagePaginationById.get('b-1')?.['Done']?.loadingMore).toBe(false)
    expect(runtime.boardStagePaginationById.get('b-1')?.['Done']?.loaded).toBe(false)
    expect(runtime.getState().boardId).toBe('b-2')

    // Switching back to board A auto-loads Done (not permanently stuck with loading: true)
    await data.switchToBoard('b-1', { persistLastBoard: false })
    await waitUntil(
      () =>
        boardADoneCalls === 2 &&
        runtime.getState().stagePagination?.['Done']?.loaded === true &&
        runtime.getState().snapshot.tasks.some((t) => t.title === 'Recovered board A done 1'),
    )

    // 2. Error path during board switch: start failing Done load on board A, switch to board B before rejection
    failNextBoardADone = true
    runtime.setState({
      ...runtime.getState(),
      stagePagination: {
        Done: { loaded: false, loading: false, loadingMore: false, nextCursor: null, error: null },
      },
    })
    const failingLoad = data.loadCompletedStagePage('Done', null)
    await waitUntil(() => releaseDoneError.resolve !== null)

    await data.switchToBoard('b-2', { persistLastBoard: false })
    const boardBStatusBeforeError = runtime.getState().statusMessage
    releaseDoneError.resolve?.()
    await failingLoad

    // Active board B must NOT be polluted by board A's error, and board A's loading flag must be cleared
    expect(runtime.getState().boardId).toBe('b-2')
    expect(runtime.getState().statusMessage).toBe(boardBStatusBeforeError)
    expect(runtime.getState().stagePagination?.['Done']).toBeUndefined()
    expect(runtime.boardStagePaginationById.get('b-1')?.['Done']?.loading).toBe(false)
    expect(runtime.boardStagePaginationById.get('b-1')?.['Done']?.loadingMore).toBe(false)

    // Switching back to board A triggers a clean reload once server recovers
    await data.switchToBoard('b-1', { persistLastBoard: false })
    await waitUntil(
      () => boardADoneCalls === 4 && runtime.getState().stagePagination?.['Done']?.loaded === true,
    )
    expect(
      runtime.getState().snapshot.tasks.some((t) => t.title === 'Recovered board A done 2'),
    ).toBe(true)
  })

  it('guards loadCompletedStagePage catch against stale cursor rejections and retries or clears invalidated page-1 errors', async () => {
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

    let phase: 'initial' | 'stale-cursor-race' | 'visible-p1-error' | 'hidden-p1-error' = 'initial'
    let serverDoneCount = 20
    let donePage1Calls = 0
    const releaseStaleCursorError: { resolve: (() => void) | null } = { resolve: null }
    const releaseFreshPage1: { resolve: (() => void) | null } = { resolve: null }
    const releaseVisibleP1Error: { resolve: (() => void) | null } = { resolve: null }
    const releaseHiddenP1Error: { resolve: (() => void) | null } = { resolve: null }

    server.use(
      ...createRestHandlers(
        {
          listTasks: async (_projectId, url) => {
            const stage = url.searchParams.get('stage')
            const cursor = url.searchParams.get('cursor')
            const counts = { Ready: 1, 'In progress': 0, Done: serverDoneCount }
            if (stage === 'Done') {
              if (cursor === 'old-p2') {
                await new Promise<void>((resolve) => {
                  releaseStaleCursorError.resolve = resolve
                })
                throw new Error('stale cursor 500')
              }
              donePage1Calls += 1
              if (phase === 'initial') {
                return {
                  board: SAMPLE_BOARD,
                  items: makeDoneTasks(10, 'Initial done'),
                  next: 'old-p2',
                  total: serverDoneCount,
                  stage_counts: counts,
                }
              }
              if (phase === 'stale-cursor-race') {
                await new Promise<void>((resolve) => {
                  releaseFreshPage1.resolve = resolve
                })
                return {
                  board: SAMPLE_BOARD,
                  items: makeDoneTasks(10, 'Fresh after stale cursor'),
                  next: 'fresh-p2',
                  total: serverDoneCount,
                  stage_counts: counts,
                }
              }
              if (phase === 'visible-p1-error') {
                if (releaseVisibleP1Error.resolve === null) {
                  await new Promise<void>((resolve) => {
                    releaseVisibleP1Error.resolve = resolve
                  })
                  throw new Error('invalidated visible p1 500')
                }
                return {
                  board: SAMPLE_BOARD,
                  items: makeDoneTasks(10, 'Retried visible done'),
                  next: null,
                  total: serverDoneCount,
                  stage_counts: counts,
                }
              }
              if (phase === 'hidden-p1-error') {
                await new Promise<void>((resolve) => {
                  releaseHiddenP1Error.resolve = resolve
                })
                throw new Error('invalidated hidden p1 500')
              }
            }
            return {
              board: SAMPLE_BOARD,
              items: [readyTask],
              next: null,
              total: 1,
              stage_counts: counts,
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

    // 1. Load initial Done page 1 with nextCursor: 'old-p2'
    runtime.setState({ ...runtime.getState(), selectedColumnIndex: 3 })
    await data.loadCompletedStagePage('Done', null)
    expect(runtime.getState().stagePagination?.['Done']?.nextCursor).toBe('old-p2')

    // 2. Start infinite-scroll page 2 ('old-p2'), then invalidate via live refresh starting fresh page 1
    phase = 'stale-cursor-race'
    const staleCursorLoad = data.loadCompletedStagePage('Done', 'old-p2')
    await waitUntil(() => releaseStaleCursorError.resolve !== null)

    serverDoneCount = 22
    data.scheduleBoardRefresh({ affectedStages: ['Done'] })
    await waitUntil(() => releaseFreshPage1.resolve !== null)
    expect(runtime.getState().stagePagination?.['Done']?.loading).toBe(true)
    expect(runtime.getState().stagePagination?.['Done']?.nextCursor).toBeNull()

    // Reject the stale cursor request while fresh page 1 is still loading
    releaseStaleCursorError.resolve?.()
    await staleCursorLoad

    // Must NOT clobber loading, resurrect 'old-p2', or write stale errors
    expect(runtime.getState().stagePagination?.['Done']?.loading).toBe(true)
    expect(runtime.getState().stagePagination?.['Done']?.loadingMore).toBe(false)
    expect(runtime.getState().stagePagination?.['Done']?.nextCursor).toBeNull()
    expect(runtime.getState().stagePagination?.['Done']?.error).toBeNull()
    expect(runtime.getState().statusMessage).not.toContain('stale cursor 500')

    // Fresh page 1 completes cleanly
    releaseFreshPage1.resolve?.()
    await waitUntil(() => runtime.getState().stagePagination?.['Done']?.loaded === true)
    expect(runtime.getState().stagePagination?.['Done']?.nextCursor).toBe('fresh-p2')
    expect(runtime.getState().stagePagination?.['Done']?.error).toBeNull()
    expect(
      runtime.getState().snapshot.tasks.some((t) => t.title === 'Fresh after stale cursor 1'),
    ).toBe(true)

    // 3. Invalidated !cursor error retries once when Done is visible
    phase = 'visible-p1-error'
    const callsBeforeVisibleRetry = donePage1Calls
    const visibleP1Load = data.loadCompletedStagePage('Done', null)
    await waitUntil(() => releaseVisibleP1Error.resolve !== null)

    serverDoneCount = 23
    data.scheduleBoardRefresh({ affectedStages: ['Done'] })
    await waitUntil(() => runtime.getState().snapshot.stage_counts?.['Done'] === 23)

    releaseVisibleP1Error.resolve?.()
    await visibleP1Load
    expect(donePage1Calls).toBe(callsBeforeVisibleRetry + 2)
    expect(runtime.getState().stagePagination?.['Done']?.loaded).toBe(true)
    expect(runtime.getState().stagePagination?.['Done']?.error).toBeNull()
    expect(
      runtime.getState().snapshot.tasks.some((t) => t.title === 'Retried visible done 1'),
    ).toBe(true)

    // 4. Invalidated !cursor error clears loading cleanly without error when Done is hidden
    phase = 'hidden-p1-error'
    const callsBeforeHidden = donePage1Calls
    const hiddenP1Load = data.loadCompletedStagePage('Done', null)
    await waitUntil(() => releaseHiddenP1Error.resolve !== null)

    // Switch away to Ready tab, then invalidate Done
    runtime.setState({ ...runtime.getState(), selectedColumnIndex: 1, statusMessage: 'On Ready' })
    serverDoneCount = 24
    data.scheduleBoardRefresh({ affectedStages: ['Done'] })
    await waitUntil(() => runtime.getState().snapshot.stage_counts?.['Done'] === 24)

    releaseHiddenP1Error.resolve?.()
    await hiddenP1Load
    expect(donePage1Calls).toBe(callsBeforeHidden + 1)
    expect(runtime.getState().stagePagination?.['Done']).toEqual({
      loaded: false,
      loading: false,
      loadingMore: false,
      nextCursor: null,
      error: null,
    })
    expect(runtime.getState().statusMessage).toBe('On Ready')
  })

  it('preserves completed tasks loaded during an in-flight switchToBoard refresh', async () => {
    const dir = makeTempDir()
    const boardB: BoardSnapshot['board'] = {
      id: 'b-2',
      key: 'CNT',
      name: 'Content',
      roles: ['writer'],
      stage_order: ['Ready', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        Done: { kind: 'completed', role: null },
      },
    }
    const readyA: BoardTaskSummary = {
      id: 'a-ready',
      key: 'ENG-1',
      title: 'Board A ready',
      status: 'Ready',
      role: 'developer',
      assignee_kind: 'role',
      claimable: true,
      leased: false,
      blockers: [],
      prerequisites: [],
    }
    const readyB: BoardTaskSummary = {
      id: 'b-ready',
      key: 'CNT-1',
      title: 'Board B ready',
      status: 'Ready',
      role: 'writer',
      assignee_kind: 'role',
      claimable: true,
      leased: false,
      blockers: [],
      prerequisites: [],
    }

    let holdBoardASwitchFetch = false
    const releaseBoardASwitchFetch: { resolve: (() => void) | null } = { resolve: null }

    server.use(
      ...createRestHandlers(
        {
          listTasks: async (_projectId, url) => {
            const bId = url.searchParams.get('board_id')
            const stage = url.searchParams.get('stage')
            if (bId === 'b-2') {
              return {
                board: boardB,
                items: [readyB],
                next: null,
                total: 1,
                stage_counts: { Ready: 1, Done: 0 },
              }
            }
            const countsA = { Ready: 1, 'In progress': 0, Done: 3 }
            if (stage === 'Done') {
              return {
                board: SAMPLE_BOARD,
                items: makeDoneTasks(3, 'Loaded mid-switch'),
                next: null,
                total: 3,
                stage_counts: countsA,
              }
            }
            if (holdBoardASwitchFetch) {
              holdBoardASwitchFetch = false
              await new Promise<void>((resolve) => {
                releaseBoardASwitchFetch.resolve = resolve
              })
            }
            return {
              board: SAMPLE_BOARD,
              items: [readyA],
              next: null,
              total: 1,
              stage_counts: countsA,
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
      extraBoards: [{ id: 'b-2', key: 'CNT', name: 'Content' }],
    })
    const data = createTuiSessionDataController(runtime)

    // Switch to board B first (board A's cachedSnap has 0 Done tasks, Done not yet loaded)
    await data.switchToBoard('b-2', { persistLastBoard: false })
    expect(runtime.getCurrentBoardId()).toBe('b-2')

    // Start switching back to board A, holding board A's listTasks({ includeCompleted: false })
    holdBoardASwitchFetch = true
    const switchPromise = data.switchToBoard('b-1', { persistLastBoard: false })
    await waitUntil(() => releaseBoardASwitchFetch.resolve !== null)
    expect(runtime.getState().boardId).toBe('b-1')

    // While switchToBoard's listTasks is awaiting, load Done tasks on board A
    runtime.setState({ ...runtime.getState(), selectedColumnIndex: 3 })
    await data.loadCompletedStagePage('Done', null)
    expect(runtime.getState().stagePagination?.['Done']?.loaded).toBe(true)
    expect(runtime.getState().snapshot.tasks.filter((t) => t.status === 'Done')).toHaveLength(3)

    // Now release switchToBoard's listTasks({ includeCompleted: false }) (Done count still 3)
    releaseBoardASwitchFetch.resolve?.()
    await switchPromise

    // Newly loaded Done tasks must be preserved alongside loaded: true
    expect(runtime.getState().stagePagination?.['Done']?.loaded).toBe(true)
    expect(runtime.getState().snapshot.tasks.filter((t) => t.status === 'Done')).toHaveLength(3)
    expect(runtime.getState().snapshot.tasks.some((t) => t.title === 'Loaded mid-switch 1')).toBe(
      true,
    )
  })

  it('bumps invalidation generation on background invalidation even while an initial load is in flight', async () => {
    const dir = makeTempDir()
    const boardB: BoardSnapshot['board'] = {
      id: 'b-2',
      key: 'CNT',
      name: 'Content',
      roles: ['writer'],
      stage_order: ['Ready', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        Done: { kind: 'completed', role: null },
      },
    }
    const readyA: BoardTaskSummary = {
      id: 'a-ready',
      key: 'ENG-1',
      title: 'Board A ready',
      status: 'Ready',
      role: 'developer',
      assignee_kind: 'role',
      claimable: true,
      leased: false,
      blockers: [],
      prerequisites: [],
    }
    const readyB: BoardTaskSummary = {
      id: 'b-ready',
      key: 'CNT-1',
      title: 'Board B ready',
      status: 'Ready',
      role: 'writer',
      assignee_kind: 'role',
      claimable: true,
      leased: false,
      blockers: [],
      prerequisites: [],
    }

    let boardADoneCalls = 0
    const releaseFirstDone: { resolve: (() => void) | null } = { resolve: null }

    server.use(
      ...createRestHandlers(
        {
          listTasks: async (_projectId, url) => {
            const bId = url.searchParams.get('board_id')
            const stage = url.searchParams.get('stage')
            if (bId === 'b-2') {
              return {
                board: boardB,
                items: [readyB],
                next: null,
                total: 1,
                stage_counts: { Ready: 1, Done: 0 },
              }
            }
            const countsA = { Ready: 1, 'In progress': 0, Done: 2 }
            if (stage === 'Done') {
              boardADoneCalls += 1
              if (boardADoneCalls === 1) {
                await new Promise<void>((resolve) => {
                  releaseFirstDone.resolve = resolve
                })
                return {
                  board: SAMPLE_BOARD,
                  items: makeDoneTasks(2, 'Stale pre-invalidation done'),
                  next: null,
                  total: 2,
                  stage_counts: countsA,
                }
              }
              return {
                board: SAMPLE_BOARD,
                items: makeDoneTasks(2, 'Fresh post-invalidation done'),
                next: null,
                total: 2,
                stage_counts: countsA,
              }
            }
            return {
              board: SAMPLE_BOARD,
              items: [readyA],
              next: null,
              total: 1,
              stage_counts: countsA,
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
      extraBoards: [{ id: 'b-2', key: 'CNT', name: 'Content' }],
    })
    const data = createTuiSessionDataController(runtime)

    // 1. Start initial Done load on board A (loaded: false, loading: true)
    runtime.setState({ ...runtime.getState(), selectedColumnIndex: 3 })
    const firstDoneLoad = data.loadCompletedStagePage('Done', null)
    await waitUntil(() => releaseFirstDone.resolve !== null)
    expect(runtime.getState().stagePagination?.['Done']?.loaded).toBe(false)
    expect(runtime.getState().stagePagination?.['Done']?.loading).toBe(true)

    // 2. Switch to board B while board A's initial Done load is still in flight
    await data.switchToBoard('b-2', { persistLastBoard: false })
    expect(runtime.boardStagePaginationById.get('b-1')?.['Done']?.loading).toBe(true)

    // 3. Background invalidation arrives for board A (in-place edit in Done; count unchanged)
    data.invalidateBackgroundBoardCompletedStages('b-1', { affectedStages: ['Done'] })

    // 4. Switch back to board A BEFORE the stale initial request settles
    await data.switchToBoard('b-1', { persistLastBoard: false })
    expect(runtime.getCurrentBoardId()).toBe('b-1')

    // 5. Release the pre-invalidation response -> must detect gen mismatch and refetch instead of committing stale items
    releaseFirstDone.resolve?.()
    await firstDoneLoad

    expect(boardADoneCalls).toBe(2)
    expect(runtime.getState().stagePagination?.['Done']?.loaded).toBe(true)
    expect(
      runtime.getState().snapshot.tasks.some((t) => t.title === 'Fresh post-invalidation done 1'),
    ).toBe(true)
    expect(
      runtime.getState().snapshot.tasks.some((t) => t.title === 'Stale pre-invalidation done 1'),
    ).toBe(false)
  })

  it('scopes queued refresh invalidations by boardId across board switches', async () => {
    const dir = makeTempDir()
    const boardB: BoardSnapshot['board'] = {
      id: 'b-2',
      key: 'CNT',
      name: 'Content',
      roles: ['writer'],
      stage_order: ['Ready', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        Done: { kind: 'completed', role: null },
      },
    }
    const readyA: BoardTaskSummary = {
      id: 'a-ready',
      key: 'ENG-1',
      title: 'Board A ready',
      status: 'Ready',
      role: 'developer',
      assignee_kind: 'role',
      claimable: true,
      leased: false,
      blockers: [],
      prerequisites: [],
    }
    const readyB: BoardTaskSummary = {
      id: 'b-ready',
      key: 'CNT-1',
      title: 'Board B ready',
      status: 'Ready',
      role: 'writer',
      assignee_kind: 'role',
      claimable: true,
      leased: false,
      blockers: [],
      prerequisites: [],
    }

    let holdBoardAActiveFetch = false
    const releaseBoardAActiveFetch: { resolve: (() => void) | null } = { resolve: null }
    let boardBActiveFetches = 0
    let boardBDoneFetches = 0

    server.use(
      ...createRestHandlers(
        {
          listTasks: async (_projectId, url) => {
            const bId = url.searchParams.get('board_id')
            const stage = url.searchParams.get('stage')
            if (bId === 'b-2') {
              const countsB = { Ready: 1, Done: 2 }
              if (stage === 'Done') {
                boardBDoneFetches += 1
                return {
                  board: boardB,
                  items: makeDoneTasks(2, 'Board B done'),
                  next: null,
                  total: 2,
                  stage_counts: countsB,
                }
              }
              boardBActiveFetches += 1
              return {
                board: boardB,
                items: [readyB],
                next: null,
                total: 1,
                stage_counts: countsB,
              }
            }
            const countsA = { Ready: 1, 'In progress': 0, Done: 2 }
            if (stage === 'Done') {
              return {
                board: SAMPLE_BOARD,
                items: makeDoneTasks(2, 'Board A done'),
                next: 'a-p2',
                total: 2,
                stage_counts: countsA,
              }
            }
            if (holdBoardAActiveFetch) {
              holdBoardAActiveFetch = false
              await new Promise<void>((resolve) => {
                releaseBoardAActiveFetch.resolve = resolve
              })
            }
            return {
              board: SAMPLE_BOARD,
              items: [readyA],
              next: null,
              total: 1,
              stage_counts: countsA,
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
      extraBoards: [{ id: 'b-2', key: 'CNT', name: 'Content' }],
    })
    const data = createTuiSessionDataController(runtime)

    // 1. Load Done on both board B and board A
    await data.switchToBoard('b-2', { persistLastBoard: false })
    runtime.setState({ ...runtime.getState(), selectedColumnIndex: 2 })
    await data.loadCompletedStagePage('Done', null)
    expect(boardBDoneFetches).toBe(1)

    await data.switchToBoard('b-1', { persistLastBoard: false })
    runtime.setState({ ...runtime.getState(), selectedColumnIndex: 3 })
    await data.loadCompletedStagePage('Done', null)
    expect(runtime.getState().stagePagination?.['Done']?.loaded).toBe(true)

    // 2. Start an in-flight refresh on board A, queue affectedStages: ['Done'] for board A, then switch to board B
    holdBoardAActiveFetch = true
    data.scheduleBoardRefresh()
    await waitUntil(() => releaseBoardAActiveFetch.resolve !== null)
    data.scheduleBoardRefresh({ affectedStages: ['Done'] })

    await data.switchToBoard('b-2', { persistLastBoard: false })
    expect(runtime.getCurrentBoardId()).toBe('b-2')
    expect(runtime.getState().selectedColumnIndex).toBe(2)
    expect(runtime.getState().stagePagination?.['Done']?.loaded).toBe(true)

    // Queue an active-stage refresh for board B while board A's refresh is still in flight
    const bActiveBefore = boardBActiveFetches
    data.scheduleBoardRefresh({ affectedStages: ['Ready'] })

    // Release board A's in-flight refresh -> loop applies only board B's ['Ready'] to B and invalidates A's Done in background
    releaseBoardAActiveFetch.resolve?.()
    await waitUntil(() => boardBActiveFetches === bActiveBefore + 1)
    await new Promise((r) => setTimeout(r, 30))

    // Board B's Done MUST NOT be spuriously refetched or invalidated
    expect(boardBDoneFetches).toBe(1)
    expect(runtime.getState().stagePagination?.['Done']?.loaded).toBe(true)
    // Board A's queued affectedStages: ['Done'] MUST have invalidated board A in background cache
    expect(runtime.boardStagePaginationById.get('b-1')?.['Done']?.loaded).toBe(false)
    expect(runtime.boardStagePaginationById.get('b-1')?.['Done']?.nextCursor).toBeNull()
  })

  it('invalidates cached completed stages and carries invalidation hints across transient scheduleBoardRefresh failures', async () => {
    const dir = makeTempDir()
    const boardB: BoardSnapshot['board'] = {
      id: 'b-2',
      key: 'CNT',
      name: 'Content',
      roles: ['writer'],
      stage_order: ['Ready', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        Done: { kind: 'completed', role: null },
      },
    }
    const readyA: BoardTaskSummary = {
      id: 'a-ready',
      key: 'ENG-1',
      title: 'Board A ready',
      status: 'Ready',
      role: 'developer',
      assignee_kind: 'role',
      claimable: true,
      leased: false,
      blockers: [],
      prerequisites: [],
    }
    const readyB: BoardTaskSummary = {
      id: 'b-ready',
      key: 'CNT-1',
      title: 'Board B ready',
      status: 'Ready',
      role: 'writer',
      assignee_kind: 'role',
      claimable: true,
      leased: false,
      blockers: [],
      prerequisites: [],
    }

    let serverDonePrefix = 'Done v1'
    let failNextActiveFetch = false
    let holdAndFailActiveFetch = false
    const releaseHeldFail: { resolve: (() => void) | null } = { resolve: null }
    let activeFetchCount = 0
    let doneFetchCount = 0

    server.use(
      ...createRestHandlers(
        {
          listTasks: async (_projectId, url) => {
            const bId = url.searchParams.get('board_id')
            const stage = url.searchParams.get('stage')
            if (bId === 'b-2') {
              return {
                board: boardB,
                items: [readyB],
                next: null,
                total: 1,
                stage_counts: { Ready: 1, Done: 0 },
              }
            }
            const countsA = { Ready: 1, 'In progress': 0, Done: 3 }
            if (stage === 'Done') {
              doneFetchCount += 1
              return {
                board: SAMPLE_BOARD,
                items: makeDoneTasks(3, serverDonePrefix),
                next: 'done-p2',
                total: 3,
                stage_counts: countsA,
              }
            }
            activeFetchCount += 1
            if (holdAndFailActiveFetch) {
              holdAndFailActiveFetch = false
              await new Promise<void>((resolve) => {
                releaseHeldFail.resolve = resolve
              })
              throw new Error('simulated 503 after switch')
            }
            if (failNextActiveFetch) {
              failNextActiveFetch = false
              throw new Error('simulated 503 transient failure')
            }
            return {
              board: SAMPLE_BOARD,
              items: [readyA],
              next: null,
              total: 1,
              stage_counts: countsA,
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
      extraBoards: [{ id: 'b-2', key: 'CNT', name: 'Content' }],
    })
    const data = createTuiSessionDataController(runtime)

    // 1. Open Done tab and load initial items (count = 3, nextCursor = 'done-p2')
    runtime.setState({ ...runtime.getState(), selectedColumnIndex: 3 })
    await data.loadCompletedStagePage('Done', null)
    expect(doneFetchCount).toBe(1)
    expect(runtime.getState().stagePagination?.['Done']?.loaded).toBe(true)
    expect(runtime.getState().stagePagination?.['Done']?.nextCursor).toBe('done-p2')

    // 2. Same-count in-place Done edit arrives, but listTasks fails transiently (503)
    serverDonePrefix = 'Done edited v2'
    failNextActiveFetch = true
    const activeBeforeFail = activeFetchCount
    data.scheduleBoardRefresh({ affectedStages: ['Done'] })
    await waitUntil(() => runtime.getState().statusMessage.includes('Refresh failed:'))
    // Wait briefly to ensure NO immediate retry loop fires
    await new Promise((r) => setTimeout(r, 40))
    expect(activeFetchCount).toBe(activeBeforeFail + 1)
    expect(doneFetchCount).toBe(1)
    // Cached Done pagination MUST be invalidated immediately even though listTasks failed
    expect(runtime.getState().stagePagination?.['Done']?.loaded).toBe(false)
    expect(runtime.getState().stagePagination?.['Done']?.nextCursor).toBeNull()

    // 3. Subsequent fallback tick (no affectedStages, unchanged stage_counts) consumes carried hint and reloads visible Done
    data.scheduleBoardRefresh()
    await waitUntil(
      () =>
        doneFetchCount === 2 &&
        runtime.getState().stagePagination?.['Done']?.loaded === true &&
        runtime.getState().snapshot.tasks.some((t) => t.title === 'Done edited v2 1'),
    )

    // 4. fullResync transient failure invalidates Done so tab switching recovers immediately
    serverDonePrefix = 'Done resync v3'
    failNextActiveFetch = true
    data.scheduleBoardRefresh({ fullResync: true })
    await waitUntil(
      () =>
        runtime.getState().statusMessage.includes('Refresh failed:') &&
        runtime.getState().stagePagination?.['Done']?.loaded === false,
    )
    const toReady = handleCockpitKey(runtime.getState(), 'h')
    const backToDone = handleCockpitKey(toReady.state, 'l')
    expect(backToDone.action).toEqual({ type: 'load_stage_page', stage: 'Done' })
    runtime.setState(backToDone.state)
    await data.loadCompletedStagePage('Done', null)
    expect(doneFetchCount).toBe(3)
    expect(runtime.getState().snapshot.tasks.some((t) => t.title === 'Done resync v3 1')).toBe(true)

    // 5. Switched-away transient failure invalidates the background board's cached pagination without polluting active board
    holdAndFailActiveFetch = true
    data.scheduleBoardRefresh({ affectedStages: ['Done'] })
    await waitUntil(() => releaseHeldFail.resolve !== null)
    await data.switchToBoard('b-2', { persistLastBoard: false })
    const boardBStatus = runtime.getState().statusMessage
    expect(runtime.boardStagePaginationById.get('b-1')?.['Done']?.loaded).toBe(true)

    releaseHeldFail.resolve?.()
    await waitUntil(() => runtime.boardStagePaginationById.get('b-1')?.['Done']?.loaded === false)
    expect(runtime.boardStagePaginationById.get('b-1')?.['Done']?.nextCursor).toBeNull()
    expect(runtime.getState().boardId).toBe('b-2')
    expect(runtime.getState().statusMessage).toBe(boardBStatus)
  })

  it('preserves page-2+ jumped completed tasks and avoids redundant stage fetches after switchToBoard fetchedCompleted', async () => {
    const dir = makeTempDir()
    const boardB: BoardSnapshot['board'] = {
      id: 'b-2',
      key: 'CNT',
      name: 'Content',
      roles: ['writer'],
      stage_order: ['Ready', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        Done: { kind: 'completed', role: null },
      },
    }
    const readyA: BoardTaskSummary = {
      id: 'a-ready',
      key: 'ENG-1',
      title: 'Board A ready',
      status: 'Ready',
      role: 'developer',
      assignee_kind: 'role',
      claimable: true,
      leased: false,
      blockers: [],
      prerequisites: [],
    }
    const readyB: BoardTaskSummary = {
      id: 'b-ready',
      key: 'CNT-1',
      title: 'Board B ready',
      status: 'Ready',
      role: 'writer',
      assignee_kind: 'role',
      claimable: true,
      leased: false,
      blockers: [],
      prerequisites: [],
    }

    let boardBDoneTotal = 15
    let boardBDonePrefix = 'Board B done'
    let boardBDoneStagePageCalls = 0

    server.use(
      ...createRestHandlers(
        {
          listTasks: (_projectId, url) => {
            const bId = url.searchParams.get('board_id')
            const stage = url.searchParams.get('stage')
            const cursor = url.searchParams.get('cursor')
            const includeCompleted = url.searchParams.get('include_completed') === 'true'
            if (bId === 'b-1') {
              return {
                board: SAMPLE_BOARD,
                items: [readyA],
                next: null,
                total: 1,
                stage_counts: { Ready: 1, 'In progress': 0, Done: 0 },
              }
            }
            const allDone = makeDoneTasks(boardBDoneTotal, boardBDonePrefix)
            const countsB = { Ready: 1, Done: boardBDoneTotal }
            if (stage === 'Done') {
              boardBDoneStagePageCalls += 1
              return {
                board: boardB,
                items: allDone.slice(0, 10),
                next: allDone.length > 10 ? 'done-p2' : null,
                total: allDone.length,
                stage_counts: countsB,
              }
            }
            if (includeCompleted) {
              if (cursor === 'all-p2') {
                return {
                  board: boardB,
                  items: allDone.slice(10),
                  next: null,
                  total: 1 + allDone.length,
                  stage_counts: countsB,
                }
              }
              return {
                board: boardB,
                items: [readyB, ...allDone.slice(0, 10)],
                next: 'all-p2',
                total: 1 + allDone.length,
                stage_counts: countsB,
              }
            }
            return {
              board: boardB,
              items: [readyB],
              next: null,
              total: 1,
              stage_counts: countsB,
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
      extraBoards: [{ id: 'b-2', key: 'CNT', name: 'Content' }],
    })
    const data = createTuiSessionDataController(runtime)

    // Jump to a page-2+ completed task (done-14) on board B
    await data.switchToBoard('b-2', { selectTaskId: 'done-14', persistLastBoard: false })
    await new Promise((r) => setTimeout(r, 40))

    // Must NOT fire a redundant page-1 loadCompletedStagePage that would evict done-14 and lose selection
    expect(boardBDoneStagePageCalls).toBe(0)
    expect(runtime.getState().boardId).toBe('b-2')
    expect(runtime.getState().selectedColumnIndex).toBe(0)
    expect(runtime.getState().includeDoneInAll).toBe(true)
    expect(runtime.getState().showDetail).toBe(true)
    expect(runtime.getState().snapshot.tasks.filter((t) => t.status === 'Done')).toHaveLength(15)
    expect(getSelectedTask(runtime.getState())?.id).toBe('done-14')
    expect(runtime.getState().stagePagination?.['Done']).toEqual({
      loaded: true,
      loading: false,
      loadingMore: false,
      nextCursor: null,
      error: null,
      total: 15,
    })

    // Future live updates to Done still invalidate and reload accurately
    boardBDoneTotal = 16
    boardBDonePrefix = 'Board B done live'
    data.scheduleBoardRefresh({ affectedStages: ['Done'] })
    await waitUntil(
      () =>
        boardBDoneStagePageCalls === 1 &&
        runtime.getState().stagePagination?.['Done']?.loaded === true &&
        runtime.getState().snapshot.tasks.some((t) => t.title === 'Board B done live 1'),
    )
    expect(runtime.getState().stagePagination?.['Done']?.nextCursor).toBe('done-p2')
  })
})
