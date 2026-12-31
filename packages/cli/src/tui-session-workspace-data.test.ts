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
import type { TuiSessionRuntime } from './tui-session-types'
import { createTuiSessionWorkspaceDataController } from './tui-session-workspace-data'

const TEST_SERVER = 'https://tui-session-workspace-data.supersonic.test'
const server = createTestServer()
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-session-workspace-data-'))
  tempDirs.push(dir)
  return dir
}

const SAMPLE_BOARD: BoardSnapshot['board'] = {
  id: 'b-1',
  key: 'ENG',
  name: 'Engineering',
  roles: ['developer', 'reviewer'],
  stage_order: ['Ready', 'Done'],
  statuses: {
    Ready: { kind: 'claimable', role: null },
    Done: { kind: 'completed', role: null },
  },
}

function createRuntime(client: SupersonicRestClient, cwd: string): TuiSessionRuntime {
  const controller = new AbortController()
  const initialSnapshot: BoardSnapshot = { board: SAMPLE_BOARD, tasks: [] }
  let state: CockpitState = createInitialCockpitState({
    serverUrl: TEST_SERVER,
    projectId: 'p-1',
    boardId: 'b-1',
    snapshot: initialSnapshot,
  })
  return {
    options: {
      initialState: state,
      client,
      endpoint: `${TEST_SERVER}/mcp`,
      token: 'tok-test',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd,
      configDir: cwd,
      env: {},
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input: new PassThrough(),
      output: new PassThrough(),
      docLoadDebounceMs: 0,
    },
    client,
    endpoint: `${TEST_SERVER}/mcp`,
    token: 'tok-test',
    projectId: 'p-1',
    cwd,
    homeDir: undefined,
    worktreeBootstrap: undefined,
    env: {},
    platform: process.platform,
    cacheDir: cwd,
    emitOscStatus: false,
    input: new PassThrough(),
    output: new PassThrough(),
    useAltScreen: false,
    isGitRepo: false,
    workspaceRootForGit: cwd,
    controller,
    headlessSpawner: null,
    effectiveSpawner: () => ({ waitForExit: async () => ({ exitCode: 0, signal: null }) }),
    activeBoardsList: [{ id: 'b-1', key: 'ENG', name: 'Engineering' }],
    boardKeyById: new Map([['b-1', 'ENG']]),
    boardSnapshotsById: new Map([['b-1', initialSnapshot]]),
    boardMetadataById: new Map(),
    boardStagePaginationById: new Map(),
    boardViewTabById: new Map(),
    getState: () => state,
    setState: (next) => {
      state = next
    },
    getCurrentBoardId: () => 'b-1',
    setCurrentBoardId: () => {},
    isCleanedUp: () => false,
    isTakeoverInProgress: () => false,
    setTakeoverInProgress: () => {},
    getWindowTitle: () => 'Supersonic · Engineering',
    loadCurrentWorkspaceConfig: () => mergeWorkspaceConfigs(undefined, undefined),
    collectProjectTasks: () => [],
    refreshPassiveUpdateNotice: (s) => s,
    setLastOscSequence: () => {},
    redraw: () => {},
    syncWorkersState: () => {},
    recordFinishedWorker: () => {},
    suspendTuiForTakeover: () => {},
    resumeTuiAfterTakeover: () => {},
  }
}

describe('tui-session-workspace-data', () => {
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

  it('refreshes docs pages, paginates docs search, and paginates calendar events over MSW', async () => {
    const dir = makeTempDir()
    server.use(
      ...createRestHandlers(
        {
          listPages: () => ({
            items: [
              { id: 'doc-1', title: 'Spec', parent_id: null, position: 1, archive_root_id: null },
            ],
            next: null,
          }),
          readDocument: (_projectId, docId) => ({
            id: docId,
            title: 'Spec',
            revision: 1,
            markdown: '# Spec',
            parent_id: null,
            position: 1,
            archive_root_id: null,
          }),
          searchLinks: (_projectId, url) =>
            url.searchParams.get('cursor')
              ? {
                  items: [{ id: 'doc-2', kind: 'document', title: 'Guide', path: '/docs/doc-2' }],
                  next: null,
                }
              : {
                  items: [{ id: 'doc-1', kind: 'document', title: 'Spec', path: '/docs/doc-1' }],
                  next: 'search-p2',
                },
          listEvents: (_projectId, url) =>
            url.searchParams.get('cursor')
              ? {
                  items: [
                    {
                      id: 'ev-2',
                      title: 'Retro',
                      starts_at: '2026-12-29T10:00:00Z',
                      ends_at: '2026-12-29T11:00:00Z',
                      document_id: null,
                      task_ids: [],
                    },
                  ],
                  next: null,
                }
              : {
                  items: [
                    {
                      id: 'ev-1',
                      title: 'Standup',
                      starts_at: '2026-12-28T10:00:00Z',
                      ends_at: '2026-12-28T11:00:00Z',
                      document_id: 'doc-1',
                      task_ids: [],
                    },
                  ],
                  next: 'cal-p2',
                },
        },
        TEST_SERVER,
      ),
    )

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok-test' })
    const runtime = createRuntime(client, dir)
    const workspace = createTuiSessionWorkspaceDataController(runtime)

    await workspace.refreshDocsPages({ reportStatus: true })
    expect(runtime.getState().docs.pages).toHaveLength(1)
    expect(runtime.getState().docs.activeDocument?.id).toBe('doc-1')

    await workspace.searchDocsByQuery('Spec')
    expect(runtime.getState().docs.searchNextCursor).toBe('search-p2')
    await workspace.loadMoreDocsSearch('Spec', 'search-p2')
    expect(runtime.getState().docs.searchResults?.map((r) => r.id)).toEqual(['doc-1', 'doc-2'])

    await workspace.refreshCalendarEvents({ reportStatus: true })
    expect(runtime.getState().calendar.nextCursor).toBe('cal-p2')
    await workspace.loadMoreCalendarEvents('cal-p2')
    expect(runtime.getState().calendar.events.map((e) => e.id)).toEqual(['ev-1', 'ev-2'])
  })
})
