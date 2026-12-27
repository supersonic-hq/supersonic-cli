import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  NO_ENABLED_BOARDS_NOTICE,
  SupersonicRestClient,
  createInitialCockpitState,
  loadWorkspaceConfig,
  saveProjectConfig,
  type BoardSnapshot,
  type CockpitState,
} from '@supersonic/core'
import { createRestHandlers, createTestServer } from '@supersonic/core/testing/msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createTuiSessionDataController } from './tui-session-data'
import { createTuiSessionRunnerController } from './tui-session-runner'
import type { TuiSessionRuntime, TtyReadable, TtyWritable } from './tui-session-types'

const TEST_SERVER = 'https://tui-session-runner.supersonic.test'
const server = createTestServer()
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-session-runner-'))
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

describe('tui-session-runner', () => {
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

  it('opens native Runner Setup when toggled with zero enabled boards, saves local config, and builds board options', async () => {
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
                title: 'Implement feature',
                status: 'Ready',
                role: 'developer',
                assignee_kind: 'role',
                claimable: true,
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
      includeCompleted: false,
    })

    const input = new PassThrough() as TtyReadable
    input.isTTY = true
    const output = new PassThrough() as TtyWritable
    output.isTTY = true
    const controller = new AbortController()
    let state: CockpitState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: PROJECT_ID,
      boardId: BOARD_ID,
      snapshot: initialSnapshot,
    })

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
        input,
        output,
        isBinaryInstalled: (bin) => bin === 'claude',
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
      input,
      output,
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
      boardMetadataById: new Map([
        [
          initialSnapshot.board.id,
          {
            id: initialSnapshot.board.id,
            name: initialSnapshot.board.name,
            key: initialSnapshot.board.key,
            roles: [...initialSnapshot.board.roles],
            stage_order: [...initialSnapshot.board.stage_order],
            statuses: { ...initialSnapshot.board.statuses },
          },
        ],
      ]),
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
      syncWorkersState: () => {},
      recordFinishedWorker: () => {},
      suspendTuiForTakeover: () => {},
      resumeTuiAfterTakeover: () => {},
    }

    const data = createTuiSessionDataController(runtime)
    const runner = createTuiSessionRunnerController(runtime, data)

    runner.triggerRunnerToggle(true)
    expect(state.runnerSetup).not.toBeNull()
    expect(state.runnerSetup?.validationNotice).toBe(NO_ENABLED_BOARDS_NOTICE)

    const setup = state.runnerSetup!
    state = {
      ...state,
      runnerSetup: {
        ...setup,
        boards: setup.boards.map((b) => ({
          ...b,
          enabled: true,
          roles: b.roles.map((r) =>
            r.role === 'developer' ? { ...r, enabled: true, agent: 'claude-code' } : r,
          ),
        })),
        roles: setup.roles.map((r) =>
          r.role === 'developer' ? { ...r, enabled: true, agent: 'claude-code' } : r,
        ),
      },
    }
    runner.saveNativeRunnerSetup(false)
    expect(state.runnerSetup).toBeNull()

    const reloaded = loadWorkspaceConfig(dir).config
    const watched = runner.resolveWatchedRunnerBoards(reloaded)
    expect(watched).toHaveLength(1)
    expect(watched[0]?.boardId).toBe(BOARD_ID)
    expect(runner.buildBoardOptions(reloaded)[0]?.runnerWatched).toBe(true)
  })
})
