import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  SupersonicRestClient,
  createInitialCockpitState,
  saveProjectConfig,
  stripAnsi,
  writeWorkerRunManifest,
  type CockpitWorkerItem,
  type CockpitWorkerLogView,
} from '@supersonic/core'
import { createRestHandlers } from '../../core/src/testing/msw'
import { runInteractiveTuiSession } from './tui-session'
import {
  computeUpdatedWorkerLogScroll,
  createWorkerStreamManager,
  estimateWorkerStreamPaneWidth,
} from './tui-session-worker-stream'

const TEST_SERVER = 'https://tui-stream-test.gosupersonic.sh'
const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const BOARD_ID = '22222222-2222-4222-8222-222222222222'
const SAMPLE_BOARD = {
  id: BOARD_ID,
  name: 'Engineering',
  key: 'ENG',
  roles: ['developer'],
  stage_order: ['Ready', 'In progress', 'Done'],
  statuses: {
    Ready: { kind: 'claimable' as const, role: null },
    'In progress': { kind: 'working' as const, role: null },
    Done: { kind: 'completed' as const, role: null },
  },
  archived: false,
}

const server = setupServer()
const tempDirs: string[] = []

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' })
})

afterAll(() => {
  server.close()
})

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for TUI stream output')
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-worker-stream-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  server.resetHandlers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

function makeWorker(overrides: Partial<CockpitWorkerItem> = {}): CockpitWorkerItem {
  return {
    taskId: 't-426',
    taskKey: 'ENG-426',
    boardId: 'b-1',
    boardKey: 'ENG',
    role: 'developer',
    agent: 'claude-code',
    runId: 'run-426',
    worktreePath: '/tmp/wt/ENG-426',
    state: 'working',
    host: 'headless',
    target: '/tmp/ENG-426-run-426.log',
    logPath: '/tmp/ENG-426-run-426.log',
    startedAt: Date.now(),
    ...overrides,
  }
}

describe('cli/tui-session-worker-stream', () => {
  it('incrementally tails NDJSON events, handles partial lines, preserves scroll-pause, and flushes on exit', () => {
    const dir = makeTempDir()
    const logPath = join(dir, 'ENG-426-run-426.log')
    const worker = makeWorker({ target: logPath, logPath })

    writeFileSync(
      logPath,
      `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sess-426' })}\n${JSON.stringify(
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'text', text: 'Checking tests now.' },
              { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'bun test' } },
            ],
          },
        },
      )}\n`,
      'utf8',
    )

    const manager = createWorkerStreamManager({ headlessSpawner: null })
    manager.openActiveStream(worker)

    const firstPoll = manager.pollActiveStream(true)
    expect(firstPoll).not.toBeNull()
    expect(firstPoll?.changed).toBe(true)
    expect(firstPoll?.structured).toBe(true)
    expect(firstPoll?.sessionId).toBe('claude-sess-426')
    expect(firstPoll?.telemetry.activeToolName).toBe('Bash')
    expect(firstPoll?.telemetry.activeToolTarget).toBe('bun test')

    // Write a partial NDJSON line (no trailing newline yet) — must wait cleanly
    const resultLine = JSON.stringify({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'all 42 tests passed' }],
      },
    })
    appendFileSync(logPath, resultLine.slice(0, 20), 'utf8')
    const partialPoll = manager.pollActiveStream(true)
    expect(partialPoll?.changed).toBe(false)

    // Complete the line + append usage/result event
    const usageLine = JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Done.',
      total_cost_usd: 0.09,
      usage: { input_tokens: 9_500, output_tokens: 1_200 },
    })
    appendFileSync(logPath, `${resultLine.slice(20)}\n${usageLine}`, 'utf8')

    const secondPoll = manager.pollActiveStream(true)
    expect(secondPoll?.changed).toBe(true)
    expect(secondPoll?.telemetry.activeToolName).toBeUndefined()
    expect(secondPoll?.telemetry.lastActivity).toBe('✓ Bash bun test')

    // Scroll-pause anchoring when user scrolled up
    const pausedView: CockpitWorkerLogView = {
      taskId: worker.taskId,
      taskKey: worker.taskKey,
      agent: worker.agent,
      logPath,
      lines: firstPoll!.lines,
      events: firstPoll!.events,
      scroll: 2,
      followBottom: false,
      live: true,
    }
    const nextView: CockpitWorkerLogView = {
      ...pausedView,
      lines: secondPoll!.lines,
      events: secondPoll!.events,
    }
    const scrollState = computeUpdatedWorkerLogScroll({
      current: pausedView,
      nextView,
      addedRawLines: secondPoll!.addedRawLines,
      viewportWidth: 120,
    })
    expect(scrollState.followBottom).toBe(false)
    expect(scrollState.scroll).toBeGreaterThanOrEqual(2)
    expect(estimateWorkerStreamPaneWidth(120)).toBeGreaterThan(40)

    // Worker exits: flush parses trailing usageLine without newline
    const exitPoll = manager.pollActiveStream(false)
    expect(exitPoll?.flushedAfterExit).toBe(true)
    expect(exitPoll?.telemetry.tokensIn).toBe(9_500)
    expect(exitPoll?.telemetry.tokensOut).toBe(1_200)
    expect(exitPoll?.telemetry.costUsd).toBeCloseTo(0.09, 4)
    expect(manager.hasFlushedActiveExitedStream()).toBe(true)
  })

  it('tracks live background worker telemetry for active workers and supports custom_templates raw fallback', () => {
    const dir = makeTempDir()
    const codexLog = join(dir, 'ENG-10-run-1.log')
    const customLog = join(dir, 'ENG-11-run-2.log')

    writeFileSync(
      codexLog,
      `${JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-9' })}\n${JSON.stringify(
        {
          type: 'item.started',
          item: { id: 'cmd-1', type: 'command_execution', command: 'bun run typecheck' },
        },
      )}\n`,
      'utf8',
    )
    writeFileSync(customLog, 'Running custom agent step 1\n', 'utf8')

    const codexWorker = makeWorker({
      taskId: 't-10',
      taskKey: 'ENG-10',
      agent: 'codex',
      runId: 'run-1',
      target: codexLog,
      logPath: codexLog,
    })
    const customWorker = makeWorker({
      taskId: 't-11',
      taskKey: 'ENG-11',
      agent: 'my-custom-agent',
      runId: 'run-2',
      target: customLog,
      logPath: customLog,
    })

    const manager = createWorkerStreamManager({ headlessSpawner: null })
    expect(manager.pollWorkersTelemetry([codexWorker, customWorker])).toBe(true)
    expect(manager.getWorkerSessionId('run-1')).toBe('codex-thread-9')
    expect(manager.getWorkerTelemetry('run-1')).toMatchObject({
      activeToolName: 'command_execution',
      activeToolTarget: 'bun run typecheck',
      structured: true,
    })
    expect(manager.getWorkerTelemetry('run-2')).toMatchObject({
      lastActivity: 'Running custom agent step 1',
    })

    // No changes on immediate re-poll
    expect(manager.pollWorkersTelemetry([codexWorker, customWorker])).toBe(false)

    // When a worker finishes, its background telemetry tracker is pruned cleanly
    manager.pollWorkersTelemetry([customWorker])
    expect(manager.getWorkerTelemetry('run-1')).toBeUndefined()
  })

  it('streams live assistant markdown, tool cards, toggles (v/m), scroll-pause, row telemetry, and persists across TUI restart', async () => {
    const dir = makeTempDir()
    saveProjectConfig(dir, { project_id: PROJECT_ID, board_id: BOARD_ID })
    const runsDir = join(dir, '.supersonic', 'runs')
    mkdirSync(runsDir, { recursive: true })

    const activeLogPath = join(runsDir, 'ENG-426-run-live.log')
    const finishedLogPath = join(runsDir, 'ENG-425-run-done.log')

    writeFileSync(
      activeLogPath,
      `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-live-426' })}\n${JSON.stringify(
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'text', text: 'Starting **live stream** verification.' },
              { type: 'tool_use', id: 'tc-1', name: 'Bash', input: { command: 'bun run test' } },
            ],
          },
        },
      )}\n`,
      'utf8',
    )

    writeFileSync(
      finishedLogPath,
      `${JSON.stringify({ type: 'thread.started', thread_id: 'thread-done-425' })}\n${JSON.stringify(
        {
          type: 'item.completed',
          item: { id: 'msg-1', type: 'agent_message', text: 'Finished ENG-425 cleanly.' },
        },
      )}\n${JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 4_200, output_tokens: 800 },
      })}\n`,
      'utf8',
    )

    writeWorkerRunManifest(dir, {
      runId: 'run-live',
      pid: 42_600,
      taskId: 't-426',
      taskKey: 'ENG-426',
      role: 'developer',
      agent: 'claude-code',
      worktreePath: join(dir, '.supersonic', 'worktrees', 'ENG-426'),
      logPath: activeLogPath,
      startedAt: Date.now() - 5_000,
      endedAt: null,
      exitCode: null,
      status: 'running',
      launchMode: 'runner',
      summary: null,
      projectId: PROJECT_ID,
      boardId: BOARD_ID,
    })

    writeWorkerRunManifest(dir, {
      runId: 'run-done',
      pid: 42_500,
      taskId: 't-425',
      taskKey: 'ENG-425',
      role: 'developer',
      agent: 'codex',
      worktreePath: join(dir, '.supersonic', 'worktrees', 'ENG-425'),
      logPath: finishedLogPath,
      startedAt: Date.now() - 30_000,
      endedAt: Date.now() - 10_000,
      exitCode: 0,
      status: 'completed',
      launchMode: 'runner',
      summary: 'Completed',
      projectId: PROJECT_ID,
      boardId: BOARD_ID,
    })

    server.use(
      ...createRestHandlers(
        {
          listTasks: () => ({
            board: SAMPLE_BOARD,
            items: [
              {
                id: 't-426',
                key: 'ENG-426',
                title: 'Stream live assistant messages',
                status: 'In progress',
                role: 'developer',
                assignee_kind: 'role',
                claimable: false,
                leased: true,
                lease_run: 'run-live',
                blockers: [],
                prerequisites: [],
              },
            ],
            next: null,
            total: 1,
          }),
          listBoardListeners: () => ({ listeners: [] }),
        },
        TEST_SERVER,
      ),
      http.post(`${TEST_SERVER}/mcp`, () =>
        HttpResponse.json({ jsonrpc: '2.0', id: 1, result: { events: [], next_cursor: 'c1' } }),
      ),
    )

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok-test' })
    const snapshot = await client.listTasks(PROJECT_ID, BOARD_ID, { includeCompleted: true })

    // Session 1: verify live active tool on row, open `f`, stream new events live, toggle `v` & `m`, then quit (`q`)
    const input1 = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode: () => {},
    })
    let out1 = ''
    const output1 = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 120,
      rows: 28,
    })
    output1.on('data', (chunk: Buffer | string) => {
      out1 += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    })

    const session1 = runInteractiveTuiSession({
      initialState: createInitialCockpitState({
        serverUrl: TEST_SERVER,
        projectId: PROJECT_ID,
        boardId: BOARD_ID,
        snapshot,
        initialView: 'workers',
      }),
      client,
      endpoint: `${TEST_SERVER}/mcp`,
      token: 'tok-test',
      projectId: PROJECT_ID,
      boardId: BOARD_ID,
      cwd: dir,
      configDir: dir,
      cacheDir: dir,
      homeDir: dir,
      env: { NO_COLOR: '1' },
      environment: { isHeadless: false, isSsh: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      theme: 'dark',
      input: input1,
      output: output1,
      killProcess: (pid, signal) => {
        if (pid === 42_600 && signal === 0) {
          return true
        }
        throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
      },
      workerOutputRefreshMs: 50,
      workerTelemetryPollMs: 50,
      rehydratedPollMs: 5_000,
    })

    await waitFor(() => stripAnsi(out1).includes('Bash bun run test'))

    // Press `f` to open live structured stream viewer
    input1.write('f')
    await waitFor(
      () => stripAnsi(out1).includes('live stream') && stripAnsi(out1).includes('running…'),
    )

    // Append a live tool_result + assistant message while viewer is open
    appendFileSync(
      activeLogPath,
      `${JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tc-1',
              content: 'line A\nline B\nline C\nline D\nline E',
            },
          ],
        },
      })}\n${JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'All tests green!' }] },
      })}\n`,
      'utf8',
    )

    await waitFor(() => stripAnsi(out1).includes('All tests green!'))

    // Toggle verbose (`v`) to reveal args & expanded tool lines, then raw (`m`) to see raw NDJSON
    input1.write('v')
    await waitFor(() => stripAnsi(out1).includes('VERBOSE') && stripAnsi(out1).includes('line E'))

    input1.write('m')
    await waitFor(
      () => stripAnsi(out1).includes('RAW') && stripAnsi(out1).includes('"tool_use_id":"tc-1"'),
    )

    // Quit Session 1 cleanly (detached worker remains running)
    input1.write('q')
    await session1

    // Session 2: reopen TUI fresh and verify both running and recently finished worker streams work seamlessly
    const input2 = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode: () => {},
    })
    let out2 = ''
    const output2 = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 120,
      rows: 28,
    })
    output2.on('data', (chunk: Buffer | string) => {
      out2 += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    })

    const session2 = runInteractiveTuiSession({
      initialState: createInitialCockpitState({
        serverUrl: TEST_SERVER,
        projectId: PROJECT_ID,
        boardId: BOARD_ID,
        snapshot,
        initialView: 'workers',
      }),
      client,
      endpoint: `${TEST_SERVER}/mcp`,
      token: 'tok-test',
      projectId: PROJECT_ID,
      boardId: BOARD_ID,
      cwd: dir,
      configDir: dir,
      cacheDir: dir,
      homeDir: dir,
      env: { NO_COLOR: '1' },
      environment: { isHeadless: false, isSsh: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      theme: 'dark',
      input: input2,
      output: output2,
      killProcess: (pid, signal) => {
        if (pid === 42_600 && signal === 0) {
          return true
        }
        throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
      },
      workerOutputRefreshMs: 50,
      workerTelemetryPollMs: 50,
      rehydratedPollMs: 5_000,
    })

    // Move selection down (`j`) to Recently finished ENG-425 and press `f`
    await waitFor(() => stripAnsi(out2).includes('ENG-425'))
    input2.write('j')
    input2.write('f')
    await waitFor(
      () =>
        stripAnsi(out2).includes('Finished ENG-425 cleanly.') && stripAnsi(out2).includes('EXITED'),
    )

    input2.write('q')
    await session2
  })
})
