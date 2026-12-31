import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  SupersonicRestClient,
  buildWorkerLogPath,
  createInitialCockpitState,
  loadWorkspaceConfig,
  saveLocalConfig,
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

  it('guards interactive takeover model/thinking config fallback on matching agent identity', async () => {
    const dir = makeTempDir()
    saveProjectConfig(dir, { project_id: PROJECT_ID, board_id: BOARD_ID })
    saveLocalConfig(dir, {
      default_agent: 'claude-code',
      runner: {
        boards: {
          [BOARD_ID]: {
            roles: {
              developer: {
                agent: 'claude-code',
                model: 'opus',
                thinking: 'ultracode',
              },
            },
          },
        },
      },
    })

    server.use(
      ...createRestHandlers(
        {
          listTasks: () => ({
            board: SAMPLE_BOARD,
            items: [
              {
                id: 't-takeover',
                key: 'ENG-406',
                title: 'Takeover agent mismatch test',
                status: 'In progress',
                role: 'developer',
                assignee_kind: 'role',
                claimable: false,
                leased: false,
                blockers: [],
                prerequisites: [],
              },
            ],
            next: null,
            total: 1,
          }),
        },
        TEST_SERVER,
      ),
    )

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok-test' })
    const initialSnapshot = await client.listTasks(PROJECT_ID, BOARD_ID, {
      includeCompleted: true,
    })

    const takeoverCalls: Array<{ command: string; args: readonly string[] }> = []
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
        takeoverProcess: (command, args) => {
          takeoverCalls.push({ command, args })
          const child = new EventEmitter()
          queueMicrotask(() => {
            child.emit('exit', 0, null)
          })
          return child
        },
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

    // 1. Mismatched role agent (worker=pi without manifest model/thinking, role config=claude-code opus/ultracode)
    await workers.takeoverWorker(
      {
        taskId: 't-takeover',
        taskKey: 'ENG-406',
        boardId: BOARD_ID,
        boardKey: 'ENG',
        role: 'developer',
        agent: 'pi',
        runId: 'run-pi-old',
        worktreePath: dir,
        inPlace: true,
        state: 'done',
        host: 'headless',
        target: buildWorkerLogPath(dir, 'ENG-406', 'run-pi-old'),
        startedAt: Date.now() - 10_000,
        endedAt: Date.now() - 5_000,
        runStatus: 'completed',
      },
      false,
    )
    expect(takeoverCalls).toHaveLength(1)
    expect(takeoverCalls[0]?.command).toBe('pi')
    expect(takeoverCalls[0]?.args).not.toContain('--model')
    expect(takeoverCalls[0]?.args).not.toContain('opus')
    expect(takeoverCalls[0]?.args).not.toContain('--thinking')
    expect(takeoverCalls[0]?.args).not.toContain('ultracode')

    // 2. Worker manifest explicitly recorded model & thinking -> preserved even when role switched to claude-code
    await workers.takeoverWorker(
      {
        taskId: 't-takeover',
        taskKey: 'ENG-406',
        boardId: BOARD_ID,
        boardKey: 'ENG',
        role: 'developer',
        agent: 'pi',
        model: 'openai-codex/gpt-6.1-sol',
        thinking: 'low',
        runId: 'run-pi-recorded',
        worktreePath: dir,
        inPlace: true,
        state: 'done',
        host: 'headless',
        target: buildWorkerLogPath(dir, 'ENG-406', 'run-pi-recorded'),
        startedAt: Date.now() - 8_000,
        endedAt: Date.now() - 3_000,
        runStatus: 'completed',
      },
      false,
    )
    expect(takeoverCalls).toHaveLength(2)
    expect(takeoverCalls[1]?.command).toBe('pi')
    expect(takeoverCalls[1]?.args).toContain('--model')
    expect(takeoverCalls[1]?.args).toContain('openai-codex/gpt-6.1-sol')
    expect(takeoverCalls[1]?.args).toContain('--thinking')
    expect(takeoverCalls[1]?.args).toContain('low')

    // 3. Matching role agent (via default_agent: pi) -> falls back to role config model/thinking
    saveLocalConfig(dir, {
      default_agent: 'pi',
      runner: {
        boards: {
          [BOARD_ID]: {
            roles: {
              developer: {
                model: 'openai-codex/gpt-6.1-sol',
                thinking: 'high',
              },
            },
          },
        },
      },
    })
    await workers.takeoverWorker(
      {
        taskId: 't-takeover',
        taskKey: 'ENG-406',
        boardId: BOARD_ID,
        boardKey: 'ENG',
        role: 'developer',
        agent: 'pi',
        runId: 'run-pi-matching',
        worktreePath: dir,
        inPlace: true,
        state: 'done',
        host: 'headless',
        target: buildWorkerLogPath(dir, 'ENG-406', 'run-pi-matching'),
        startedAt: Date.now() - 6_000,
        endedAt: Date.now() - 1_000,
        runStatus: 'completed',
      },
      false,
    )
    expect(takeoverCalls).toHaveLength(3)
    expect(takeoverCalls[2]?.command).toBe('pi')
    expect(takeoverCalls[2]?.args).toContain('--model')
    expect(takeoverCalls[2]?.args).toContain('openai-codex/gpt-6.1-sol')
    expect(takeoverCalls[2]?.args).toContain('--thinking')
    expect(takeoverCalls[2]?.args).toContain('high')

    workers.stopRehydratedWorkerPolling()
    workers.stopWorkerOutputPolling()
  })
})
