import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  SupersonicRestClient,
  buildWorkerLogPath,
  createInitialCockpitState,
  loadWorkspaceConfig,
  saveProjectConfig,
  writeWorkerRunManifest,
  type BoardSnapshot,
  type CockpitState,
} from '@supersonic/core'
import { createRestHandlers, createTestServer } from '@supersonic/core/testing/msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createTuiSessionDataController } from './tui-session-data'
import { createTuiSessionRunnerController } from './tui-session-runner'
import type { TuiSessionRuntime } from './tui-session-types'
import { createTuiSessionWorkersController } from './tui-session-workers'

const TEST_SERVER = 'https://tui-session-workers.supersonic.test'
const server = createTestServer()
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-session-workers-'))
  tempDirs.push(dir)
  return dir
}

const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const BOARD_ID = '22222222-2222-4222-8222-222222222222'

const SAMPLE_BOARD: BoardSnapshot['board'] = {
  id: BOARD_ID,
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

describe('tui-session-workers', () => {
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

  it('rehydrates live worker manifests, views output, stops workers, and guards manual task launches', async () => {
    const dir = makeTempDir()
    saveProjectConfig(dir, { project_id: PROJECT_ID, board_id: BOARD_ID })

    server.use(
      ...createRestHandlers(
        {
          listTasks: () => ({
            board: SAMPLE_BOARD,
            items: [
              {
                id: 't-1',
                key: 'ENG-1',
                title: 'Running task',
                status: 'In progress',
                role: 'developer',
                assignee_kind: 'role',
                claimable: false,
                leased: true,
                blockers: [],
                prerequisites: [],
              },
              {
                id: 't-done',
                key: 'ENG-2',
                title: 'Done task',
                status: 'Done',
                role: 'developer',
                assignee_kind: 'role',
                claimable: false,
                leased: false,
                blockers: [],
                prerequisites: [],
              },
            ],
            next: null,
            total: 2,
          }),
        },
        TEST_SERVER,
      ),
    )

    const logPath = buildWorkerLogPath(dir, 'ENG-1', 'run-rehyd-1')
    writeWorkerRunManifest(dir, {
      runId: 'run-rehyd-1',
      pid: 99999,
      taskId: 't-1',
      taskKey: 'ENG-1',
      role: 'developer',
      agent: 'claude-code',
      worktreePath: dir,
      logPath,
      startedAt: Date.now() - 5_000,
      endedAt: null,
      exitCode: null,
      status: 'running',
      launchMode: 'manual',
      summary: null,
      projectId: PROJECT_ID,
      boardId: BOARD_ID,
    })
    writeFileSync(logPath, 'line 1\nline 2\n', 'utf8')

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok-test' })
    const initialSnapshot = await client.listTasks(PROJECT_ID, BOARD_ID, {
      includeCompleted: true,
    })

    let alive = true
    const killCalls: Array<{ pid: number; signal?: NodeJS.Signals | number }> = []
    const killProcess = (pid: number, signal?: NodeJS.Signals | number) => {
      killCalls.push({ pid, ...(signal !== undefined ? { signal } : {}) })
      if (signal === 0) {
        if (!alive) {
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
        }
        return true
      }
      alive = false
      return true
    }

    const controller = new AbortController()
    let state: CockpitState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: PROJECT_ID,
      boardId: BOARD_ID,
      snapshot: initialSnapshot,
    })

    let workersRef: ReturnType<typeof createTuiSessionWorkersController> | null = null
    const runtime: TuiSessionRuntime = {
      options: {
        initialState: state,
        client,
        endpoint: `${TEST_SERVER}/mcp`,
        token: 'tok-test',
        projectId: PROJECT_ID,
        boardId: BOARD_ID,
        cwd: dir,
        configDir: dir,
        env: {},
        environment: {
          isSsh: false,
          isHeadless: false,
          canOpenLocalBrowser: true,
        },
        emitOscStatus: false,
        input: new PassThrough(),
        output: new PassThrough(),
        killProcess,
      },
      client,
      endpoint: `${TEST_SERVER}/mcp`,
      token: 'tok-test',
      projectId: PROJECT_ID,
      cwd: dir,
      homeDir: dir,
      worktreeBootstrap: undefined,
      env: {},
      platform: process.platform,
      cacheDir: dir,
      emitOscStatus: false,
      input: new PassThrough(),
      output: new PassThrough(),
      useAltScreen: false,
      isGitRepo: false,
      workspaceRootForGit: dir,
      controller,
      headlessSpawner: null,
      effectiveSpawner: () => ({ waitForExit: async () => ({ exitCode: 0, signal: null }) }),
      activeBoardsList: [
        {
          id: initialSnapshot.board.id,
          key: initialSnapshot.board.key,
          name: initialSnapshot.board.name,
        },
      ],
      boardKeyById: new Map([[initialSnapshot.board.id, initialSnapshot.board.key]]),
      boardSnapshotsById: new Map<string, BoardSnapshot>([[BOARD_ID, initialSnapshot]]),
      boardMetadataById: new Map(),
      boardStagePaginationById: new Map(),
      boardViewTabById: new Map(),
      getState: () => state,
      setState: (next) => {
        state = next
      },
      getCurrentBoardId: () => BOARD_ID,
      setCurrentBoardId: () => {},
      isCleanedUp: () => false,
      isTakeoverInProgress: () => false,
      setTakeoverInProgress: () => {},
      getWindowTitle: () => 'Supersonic · Engineering',
      loadCurrentWorkspaceConfig: () => loadWorkspaceConfig(dir).config,
      collectProjectTasks: () => state.snapshot.tasks,
      refreshPassiveUpdateNotice: (s) => s,
      setLastOscSequence: () => {},
      redraw: () => {},
      syncWorkersState: (cfg) => workersRef?.syncWorkersState(cfg),
      recordFinishedWorker: (m) => workersRef?.recordFinishedWorker(m),
      suspendTuiForTakeover: () => {},
      resumeTuiAfterTakeover: () => {},
    }

    const data = createTuiSessionDataController(runtime)
    const runner = createTuiSessionRunnerController(runtime, data)
    const workers = createTuiSessionWorkersController(runtime, data, runner)
    workersRef = workers

    workers.rehydrateOnStartup()
    workers.syncWorkersState()
    expect(state.workers).toHaveLength(1)
    expect(state.workers[0]?.taskKey).toBe('ENG-1')

    workers.focusWorker(state.workers[0]!)
    await workers.refreshActiveWorkerOutput()
    expect(state.activeWorkerLog?.lines).toEqual(['line 1', 'line 2'])

    const doneTask = initialSnapshot.tasks.find((t) => t.id === 't-done')!
    workers.launchTask(doneTask)
    expect(state.statusMessage).toContain('already completed')

    workers.stopWorker(state.workers[0]!)
    workers.stopWorkerOutputPolling()
    expect(state.workers).toHaveLength(0)
    expect(state.recentWorkers?.some((w) => w.runId === 'run-rehyd-1')).toBe(true)
    expect(killCalls.length).toBeGreaterThan(0)
  })
})
