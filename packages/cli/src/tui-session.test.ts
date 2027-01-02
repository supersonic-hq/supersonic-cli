import { execFileSync, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  McpClient,
  NO_ENABLED_BOARDS_NOTICE,
  OSC_11_QUERY,
  SupersonicRestClient,
  TUI_THEME_TOKENS,
  buildWorkerLogPath,
  createInitialCockpitState,
  encodeOsc52Clipboard,
  getLastAccessedBoardId,
  listWorkerRunManifests,
  loadWorkspaceConfig,
  manifestPathForLogPath,
  readWorkerRunManifest,
  renderCockpitFrame,
  resolveBoardRunnerRoles,
  resolveEnabledRunnerBoards,
  saveCredential,
  saveLocalConfig,
  saveProjectConfig,
  stripAnsi,
  tuiStateFilePath,
  writeWorkerRunManifest,
  type AgentLaunchSpec,
  type BoardSnapshot,
  type WorktreeProvider,
} from '@supersonic/core'
import { FakeBoard, FakeProject } from '@supersonic/core/testing/fake-board'
import {
  createDefaultListenerRestHandlers,
  createGate,
  createRestHandlers,
  createTestServer,
  McpJsonRpcBodySchema,
} from '@supersonic/core/testing/msw'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  BEGIN_SYNC_OUTPUT,
  END_SYNC_OUTPUT,
  ENTER_ALT_SCREEN,
  HIDE_CURSOR,
  LEAVE_ALT_SCREEN,
  SHOW_CURSOR,
  TAKEOVER_CLEAR_SCREEN_SEQUENCE,
  TERMINAL_MODE_RESET_SEQUENCE,
  createTuiBackgroundSpawner,
  encodeOscWindowTitle,
  readViewportSize,
  runInteractiveTuiSession,
  type BackgroundChildProcess,
  type BackgroundSpawnFn,
  type InteractiveTakeoverFn,
  type TtyWritable,
} from './tui-session'

async function waitUntilCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition')
    }
    await new Promise((r) => setTimeout(r, 10))
  }
}

function assertBalancedOsc8(frame: string): void {
  let i = 0
  let open = false
  while (i < frame.length) {
    if (frame.charCodeAt(i) === 0x1b && frame.charCodeAt(i + 1) === 0x5d) {
      let j = i + 2
      let termLen = 0
      while (j < frame.length) {
        if (frame.charCodeAt(j) === 0x07) {
          termLen = 1
          j += 1
          break
        }
        if (frame.charCodeAt(j) === 0x1b && frame.charCodeAt(j + 1) === 0x5c) {
          termLen = 2
          j += 2
          break
        }
        j += 1
      }
      expect(termLen).toBeGreaterThan(0)
      const seq = frame.slice(i, j)
      if (seq.startsWith('\u001b]8;')) {
        const payload = seq.slice(4, seq.length - termLen)
        const semiIdx = payload.indexOf(';')
        const uri = semiIdx === -1 ? '' : payload.slice(semiIdx + 1)
        open = uri.length > 0
      }
      i = j
      continue
    }
    i += 1
  }
  expect(open).toBe(false)
}

class FakeBackgroundChild extends EventEmitter implements BackgroundChildProcess {
  readonly pid: number

  constructor(pid: number, exitCode: number | null = 0) {
    super()
    this.pid = pid
    queueMicrotask(() => {
      this.emit('exit', exitCode, null)
    })
  }
}

const TEST_SERVER = 'https://tui-session.supersonic.test'
const TEST_MCP = `${TEST_SERVER}/mcp`
const server = createTestServer(
  ...createRestHandlers(createDefaultListenerRestHandlers(), TEST_SERVER),
)
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-tui-session-'))
  tempDirs.push(dir)
  return dir
}

function makeGitTempDir(): string {
  const dir = makeTempDir()
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
  return dir
}

class MockTtyInput extends PassThrough {
  isTTY = true
  isRaw = false
  rawModeCalls: boolean[] = []
  resumeCount = 0
  pauseCount = 0

  setRawMode(mode: boolean): this {
    this.isRaw = mode
    this.rawModeCalls.push(mode)
    return this
  }

  override resume(): this {
    this.resumeCount += 1
    return super.resume()
  }

  override pause(): this {
    this.pauseCount += 1
    return super.pause()
  }
}

class MockTtyOutput extends PassThrough {
  isTTY = true
  columns: number
  rows: number
  chunks: string[] = []

  constructor(columns = 90, rows = 28) {
    super()
    this.columns = columns
    this.rows = rows
    this.on('data', (chunk: Buffer) => {
      this.chunks.push(chunk.toString('utf8'))
    })
  }

  resize(columns: number, rows: number): void {
    this.columns = columns
    this.rows = rows
    this.emit('resize')
  }

  allText(): string {
    return this.chunks.join('')
  }
}

const sampleSnapshot: BoardSnapshot = {
  board: {
    id: 'b-1',
    name: 'Engineering',
    key: 'ENG',
    roles: ['developer', 'reviewer'],
    stage_order: ['Ready', 'In progress'],
    statuses: {
      Ready: { kind: 'claimable', role: null },
      'In progress': { kind: 'working', role: null },
    },
  },
  tasks: [
    {
      id: 't-1',
      key: 'ENG-1',
      title: 'Fix raw keyboard input and terminal teardown',
      status: 'Ready',
      role: 'developer',
      assignee_kind: 'role',
      checkpoint: 'In progress',
      blockers: [],
      prerequisites: [],
    },
  ],
}

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' })
})

afterEach(() => {
  server.resetHandlers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

afterAll(() => {
  server.close()
})

describe('runInteractiveTuiSession', () => {
  it('reads viewport defaults when output has no columns/rows', () => {
    const plain = new PassThrough() as TtyWritable
    expect(readViewportSize(plain)).toEqual({ width: 90, height: 28 })

    const tty = new MockTtyOutput(140, 40)
    expect(readViewportSize(tty)).toEqual({ width: 140, height: 40 })
  })

  it('enables raw mode, alternate screen, hidden cursor, handles resize, and restores cleanly on q and Ctrl+C', async () => {
    const configDir = makeTempDir()
    const repoDir = makeTempDir()
    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          result: { events: [], cursor: 'c-1', hasMore: false },
        })
      }),
    )

    for (const quitKey of ['q', '\u0003']) {
      const input = new MockTtyInput()
      const output = new MockTtyOutput(60, 20)
      const signalTarget = new EventEmitter()
      const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
      const initialState = createInitialCockpitState({
        serverUrl: TEST_SERVER,
        projectId: 'p-1',
        boardId: 'b-1',
        snapshot: sampleSnapshot,
      })

      const sessionPromise = runInteractiveTuiSession({
        initialState,
        client,
        endpoint: TEST_MCP,
        token: 'tok',
        projectId: 'p-1',
        boardId: 'b-1',
        cwd: repoDir,
        configDir,
        env: {},
        environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
        emitOscStatus: false,
        input,
        output,
        openBrowser: () => {},
        signalTarget,
      })

      await new Promise((r) => setTimeout(r, 20))
      expect(input.rawModeCalls).toEqual([true])
      expect(input.isRaw).toBe(true)
      expect(input.resumeCount).toBeGreaterThanOrEqual(1)

      // Open detail pane -> differential redraw wrapped in CSI 2026 without \x1b[2J full wipe
      const countBeforeDetail = output.chunks.length
      input.write('\r')
      await new Promise((r) => setTimeout(r, 20))
      const detailChunks = output.chunks.slice(countBeforeDetail).join('')
      expect(detailChunks).toContain(BEGIN_SYNC_OUTPUT)
      expect(detailChunks).toContain(END_SYNC_OUTPUT)
      expect(detailChunks).not.toContain('\u001b[2J')

      // Resize from narrow 60x20 to wide 140x40 -> triggers side-by-side redraw
      const countBeforeResize = output.chunks.length
      output.resize(140, 40)
      await new Promise((r) => setTimeout(r, 20))
      expect(output.chunks.length).toBeGreaterThan(countBeforeResize)
      const resizeOutput = output.chunks.slice(countBeforeResize).join('')
      expect(resizeOutput).toContain(BEGIN_SYNC_OUTPUT)
      expect(resizeOutput).toContain(END_SYNC_OUTPUT)
      const latestFrame = stripAnsi(resizeOutput)
      expect(latestFrame).toContain(' │ ')
      expect(latestFrame).toContain('Detail · ENG-1')

      input.write(quitKey)
      await sessionPromise

      expect(input.rawModeCalls).toEqual([true, false])
      expect(input.isRaw).toBe(false)
      const fullOutput = output.allText()
      expect(fullOutput).toContain(ENTER_ALT_SCREEN)
      expect(fullOutput).toContain(HIDE_CURSOR)
      expect(fullOutput).toContain(LEAVE_ALT_SCREEN)
      expect(fullOutput).toContain(SHOW_CURSOR)
      expect(signalTarget.listenerCount('SIGINT')).toBe(0)
      expect(signalTarget.listenerCount('SIGTERM')).toBe(0)
      expect(output.listenerCount('resize')).toBe(0)
    }
  })

  it('guarantees terminal restoration on SIGINT, SIGTERM, and thrown errors', async () => {
    const configDir = makeTempDir()
    const repoDir = makeTempDir()
    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          result: { events: [], cursor: 'c-1', hasMore: false },
        })
      }),
    )

    // 1. SIGINT & SIGTERM
    for (const sig of ['SIGINT', 'SIGTERM'] as const) {
      const input = new MockTtyInput()
      const output = new MockTtyOutput(90, 28)
      const signalTarget = new EventEmitter()
      const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
      const initialState = createInitialCockpitState({
        serverUrl: TEST_SERVER,
        projectId: 'p-1',
        boardId: 'b-1',
        snapshot: sampleSnapshot,
      })

      const p = runInteractiveTuiSession({
        initialState,
        client,
        endpoint: TEST_MCP,
        token: 'tok',
        projectId: 'p-1',
        boardId: 'b-1',
        cwd: repoDir,
        configDir,
        env: {},
        environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
        emitOscStatus: false,
        input,
        output,
        openBrowser: () => {},
        signalTarget,
      })

      await new Promise((r) => setTimeout(r, 20))
      signalTarget.emit(sig)
      await p

      expect(input.rawModeCalls).toEqual([true, false])
      expect(output.allText()).toContain(LEAVE_ALT_SCREEN)
      expect(output.allText()).toContain(SHOW_CURSOR)
    }

    // 2. Thrown error inside session still restores raw mode, cursor, and alt screen
    const input = new MockTtyInput()
    const output = new MockTtyOutput(90, 28)
    const signalTarget = new EventEmitter()
    const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
    })

    await expect(
      runInteractiveTuiSession({
        initialState,
        client,
        endpoint: TEST_MCP,
        token: 'tok',
        projectId: 'p-1',
        boardId: 'b-1',
        cwd: repoDir,
        configDir,
        env: {},
        environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
        emitOscStatus: false,
        input,
        output,
        openBrowser: () => {},
        signalTarget,
        onBeforeLoop: () => {
          throw new Error('simulated terminal failure')
        },
      }),
    ).rejects.toThrow('simulated terminal failure')

    expect(input.rawModeCalls).toEqual([true, false])
    expect(output.allText()).toContain(ENTER_ALT_SCREEN)
    expect(output.allText()).toContain(HIDE_CURSOR)
    expect(output.allText()).toContain(LEAVE_ALT_SCREEN)
    expect(output.allText()).toContain(SHOW_CURSOR)
    expect(signalTarget.listenerCount('SIGINT')).toBe(0)
  })

  it('refreshes board via openBoard on r, refuses fake Runner: ON when unconfigured, and toggles real runner when configured', async () => {
    const configDir = makeTempDir()
    const repoDir = makeGitTempDir()
    let openBoardCount = 0
    let runnerEventStreams = 0

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          const rawEvents = body.params?.['events']
          if (
            Array.isArray(rawEvents) &&
            rawEvents.includes('task.claimable') &&
            !rawEvents.includes('document.updated')
          ) {
            runnerEventStreams += 1
          }
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        if (body.method === 'events/poll') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: { events: [], cursor: 'c-1', hasMore: false },
          })
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          openBoardCount += 1
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    board: sampleSnapshot.board,
                    items: [
                      ...sampleSnapshot.tasks,
                      {
                        id: 't-2',
                        key: 'ENG-2',
                        title: 'Freshly refreshed task',
                        status: 'Ready',
                        role: 'developer',
                        assignee_kind: 'role',
                      },
                    ],
                    next: null,
                    total: 2,
                  }),
                },
              ],
            },
          })
        }
        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
      }),
    )

    const input = new MockTtyInput()
    const output = new MockTtyOutput(100, 28)
    const signalTarget = new EventEmitter()
    const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
    })

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: { NO_COLOR: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      openBrowser: () => {},
      signalTarget,
    })

    await new Promise((r) => setTimeout(r, 25))

    // 1. Press 'r' to immediately refresh board via openBoard()
    input.write('r')
    await new Promise((r) => setTimeout(r, 35))
    expect(openBoardCount).toBeGreaterThanOrEqual(1)
    expect(output.allText()).toContain('ENG-2')
    expect(output.allText()).toContain('Board refreshed (2 tasks).')

    // 2. Press 'R' while runner.roles is empty -> suspends TUI & runs in-place role wizard!
    // In this test, input is a TTY without pre-queued wizard answers, so let's verify non-TTY fallback
    // or configure via wizard; here we verify that pressing 'R' on unconfigured runner never fakes Runner:ON
    // when input closes or is non-interactive.
    const origIsTty = input.isTTY
    input.isTTY = false
    input.write('R')
    await new Promise((r) => setTimeout(r, 25))
    input.isTTY = origIsTty
    const textAfterUnconfigured = output.allText()
    expect(textAfterUnconfigured).toContain('--configure-runner')
    expect(textAfterUnconfigured).not.toContain('Runner:ON')
    expect(runnerEventStreams).toBe(0)

    // 3. Configure runner.boards['b-1'] on disk and press 'R' -> starts real AutonomousQueueRunner!
    saveLocalConfig(repoDir, {
      runner: {
        cooldown_ms: 30_000,
        boards: {
          'b-1': {
            roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
          },
        },
      },
    })
    input.write('R')
    await new Promise((r) => setTimeout(r, 40))
    expect(runnerEventStreams).toBeGreaterThanOrEqual(1)
    expect(output.allText()).toContain('Runner:ON')
    expect(output.allText()).toContain('Autonomous queue runner started (developer).')

    // 4. Press 'R' again -> stops real runner cleanly
    input.write('R')
    await new Promise((r) => setTimeout(r, 25))
    expect(output.allText()).toContain('Autonomous queue runner stopped.')

    input.write('q')
    await sessionPromise

    // NO_COLOR=1 kept SGR color/style sequences out (only neutral 0m line resets and cursor/alt-screen controls)
    const esc = '\u001b'
    const full = output.allText()
    const hasColorOrStyleSgr = full
      .split(`${esc}[`)
      .slice(1)
      .some((part) => /^[0-9;]*m/.test(part) && !/^0?m/.test(part))
    expect(hasColorOrStyleSgr).toBe(false)
  })

  it('keeps SSH o and human-gated x OSC 8 links balanced and bounded at 60x20 and 90x28 with real UUID URLs', async () => {
    const configDir = makeTempDir()
    const repoDir = makeTempDir()
    const projectUuid = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const boardUuid = 'c4a60829-f2ef-41bc-a26e-80e4ba66c873'
    const taskUuid = '7597ec86-0251-40f3-9e70-6d48c950d5ee'
    const humanTaskUuid = '9a0b1c2d-3e4f-5a6b-7c8d-9e0f1a2b3c4d'

    const sshSnapshot: BoardSnapshot = {
      board: {
        id: boardUuid,
        name: 'Engineering',
        key: 'ENG',
        roles: ['developer'],
        stage_order: ['Ready', 'Human review'],
        statuses: {
          Ready: { kind: 'claimable', role: null },
          'Human review': { kind: 'human', role: null },
        },
      },
      tasks: [
        {
          id: taskUuid,
          key: 'ENG-199',
          title: 'TUI overhaul task',
          status: 'Ready',
          role: 'developer',
          assignee_kind: 'role',
          blockers: [],
          prerequisites: [],
        },
        {
          id: humanTaskUuid,
          key: 'ENG-200',
          title: 'Human approval gate',
          status: 'Human review',
          role: null,
          assignee_kind: 'human',
          assignee_handle: 'victor',
          blockers: [],
          prerequisites: [],
        },
      ],
    }

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          result: { events: [], cursor: 'c-1', hasMore: false },
        })
      }),
    )

    for (const [cols, rows] of [
      [60, 20],
      [90, 28],
    ] as const) {
      const input = new MockTtyInput()
      const output = new MockTtyOutput(cols, rows)
      const signalTarget = new EventEmitter()
      const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
      const initialState = createInitialCockpitState({
        serverUrl: 'https://gosupersonic.sh',
        projectId: projectUuid,
        boardId: boardUuid,
        snapshot: sshSnapshot,
      })

      const sessionPromise = runInteractiveTuiSession({
        initialState,
        client,
        endpoint: TEST_MCP,
        token: 'tok',
        projectId: projectUuid,
        boardId: boardUuid,
        cwd: repoDir,
        configDir,
        env: { SSH_CONNECTION: '10.0.0.1 50000 10.0.0.2 22' },
        environment: {
          isSsh: true,
          isHeadless: true,
          canOpenLocalBrowser: false,
          reason: 'ssh',
        },
        emitOscStatus: false,
        input,
        output,
        openBrowser: () => {
          throw new Error('should not call openBrowser over SSH')
        },
        signalTarget,
      })

      await new Promise((r) => setTimeout(r, 20))

      // 1. Press 'o' over SSH on ENG-199 -> emits OSC 52 clipboard write + balanced OSC 8 hyperlink
      const countBeforeOpen = output.chunks.length
      input.write('o')
      await new Promise((r) => setTimeout(r, 25))
      const afterOpenStream = output.chunks.slice(countBeforeOpen).join('')
      const expectedUrl1 = `https://gosupersonic.sh/projects/${projectUuid}/tasks/${taskUuid}`
      expect(afterOpenStream).toContain(encodeOsc52Clipboard(expectedUrl1))
      expect(afterOpenStream).toContain(`\u001b]8;;${expectedUrl1}\u001b\\`)
      assertBalancedOsc8(afterOpenStream)
      expect(afterOpenStream).not.toContain('\u001b[2J')

      // 2. Switch to Human review tab (All=0, Ready=1, Human review=2) and press 'x' on human-gated ENG-200
      const countBeforeHuman = output.chunks.length
      input.write('llx')
      await new Promise((r) => setTimeout(r, 25))
      const afterHumanStream = output.chunks.slice(countBeforeHuman).join('')
      const expectedUrl2 = `https://gosupersonic.sh/projects/${projectUuid}/tasks/${humanTaskUuid}`
      expect(afterHumanStream).toContain(encodeOsc52Clipboard(expectedUrl2))
      expect(afterHumanStream).toContain(`\u001b]8;;${expectedUrl2}\u001b\\`)
      assertBalancedOsc8(afterHumanStream)
      expect(afterHumanStream).not.toContain('\u001b[2J')

      input.write('q')
      await sessionPromise
    }
  })

  it('spawns background AutonomousQueueRunner agents with stdio: ignore (never inherit) inside raw-mode TUI', async () => {
    // 1. Direct unit test of createTuiBackgroundSpawner
    const observedOptions: Array<{ cwd: string; env: NodeJS.ProcessEnv; stdio: string }> = []
    const fakeSpawn: BackgroundSpawnFn = (_cmd, _args, opts) => {
      observedOptions.push(opts)
      return new FakeBackgroundChild(4242, 0)
    }

    const bgSpawner = createTuiBackgroundSpawner(fakeSpawn)
    const handle = await bgSpawner({
      agent: 'codex',
      permissions: 'auto',
      command: 'codex',
      args: ['exec', '--dangerously-bypass-approvals-and-sandbox', 'hello'],
      cwd: '/tmp/worktree',
      env: { SUPERSONIC_RUN_ID: 'run-1' },
      prompt: 'hello',
      mcpConfigured: true,
    })
    expect(handle.pid).toBe(4242)
    expect(await handle.waitForExit()).toEqual({ exitCode: 0, signal: null })
    expect(observedOptions).toHaveLength(1)
    expect(observedOptions[0]?.stdio).toBe('ignore')

    // Real process spawned via createTuiBackgroundSpawner() does not leak stdout/stderr
    const realHandle = await createTuiBackgroundSpawner()({
      agent: 'custom',
      permissions: 'auto',
      command: process.execPath,
      args: ['-e', 'process.stdout.write("NOISE"); process.stderr.write("ERR");'],
      cwd: tmpdir(),
      env: {},
      prompt: '',
      mcpConfigured: true,
    })
    expect(await realHandle.waitForExit()).toEqual({ exitCode: 0, signal: null })

    // 2. End-to-end inside runInteractiveTuiSession with options.spawner omitted
    const configDir = makeTempDir()
    const repoDir = makeGitTempDir()
    saveLocalConfig(repoDir, {
      runner: {
        cooldown_ms: 30_000,
        boards: {
          'b-1': {
            roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
          },
        },
      },
    })

    let deliveredClaimable = false
    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        if (body.method === 'events/poll') {
          const rawEvents = body.params?.['events']
          const isRunnerPoll =
            Array.isArray(rawEvents) &&
            rawEvents.includes('task.claimable') &&
            !rawEvents.includes('document.updated')
          if (isRunnerPoll && !deliveredClaimable) {
            deliveredClaimable = true
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                events: [
                  {
                    event: 'task.claimable',
                    eventId: 'ev-bg-1',
                    occurredAt: '2026-12-21T06:00:00Z',
                    payload: {
                      task_id: 't-1',
                      task_key: 'ENG-1',
                      title: 'Fix raw keyboard input',
                      role: 'developer',
                      board_id: 'b-1',
                    },
                  },
                ],
                cursor: 'c-2',
                hasMore: false,
              },
            })
          }
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: { events: [], cursor: 'c-2', hasMore: false },
          })
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'claim_task') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    lease_id: 'lease-bg-1',
                    run_id: 'run-bg-1',
                    task: {
                      id: 't-1',
                      key: 'ENG-1',
                      title: 'Fix raw keyboard input',
                      status: 'In progress',
                    },
                  }),
                },
              ],
            },
          })
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'read_task') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    task: {
                      id: 't-1',
                      key: 'ENG-1',
                      title: 'Fix raw keyboard input',
                      status: 'In review',
                      leased: false,
                    },
                  }),
                },
              ],
            },
          })
        }
        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
      }),
    )

    const runnerSpawnCalls: Array<{ command: string; stdio: string }> = []
    const spySpawn: BackgroundSpawnFn = (cmd, _args, opts) => {
      runnerSpawnCalls.push({ command: cmd, stdio: opts.stdio })
      return new FakeBackgroundChild(9001, 0)
    }

    const wtProvider: WorktreeProvider = {
      async ensureWorktree(opts) {
        return {
          path: join(repoDir, '.supersonic', 'worktrees', opts.taskKey),
          inPlace: false,
          created: true,
          bootstrapped: false,
        }
      },
      async isClean() {
        return true
      },
      async removeWorktree() {
        return { removed: true }
      },
    }

    const input = new MockTtyInput()
    const output = new MockTtyOutput(90, 28)
    const signalTarget = new EventEmitter()
    const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
    })

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: {},
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      openBrowser: () => {},
      worktreeProvider: wtProvider,
      spawnProcess: spySpawn,
      signalTarget,
    })

    await new Promise((r) => setTimeout(r, 20))
    input.write('R')
    // Wait for runner poll -> claim_task -> spySpawn
    for (let attempt = 0; attempt < 40 && runnerSpawnCalls.length === 0; attempt++) {
      await new Promise((r) => setTimeout(r, 25))
    }

    expect(runnerSpawnCalls.length).toBeGreaterThanOrEqual(1)
    expect(runnerSpawnCalls[0]?.stdio).toBe('ignore')
    expect(runnerSpawnCalls[0]?.stdio).not.toBe('inherit')

    input.write('q')
    await sessionPromise
  })

  it('routes interactive TUI o key through shared openWebUrl (Orca, web_opener, Rex, and fallback)', async () => {
    const configDir = makeTempDir()
    const repoDir = makeTempDir()
    const expectedUrl = `${TEST_SERVER}/projects/p-1/tasks/t-1`

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          result: { events: [], cursor: 'c-1', hasMore: false },
        })
      }),
    )

    // 1. Inside Orca -> invokes `orca open-url --url <url>` and keeps bounded alt-screen frame
    const orcaCalls: Array<{ command: string; args: readonly string[] }> = []
    const input1 = new MockTtyInput()
    const output1 = new MockTtyOutput(90, 28)
    const signalTarget1 = new EventEmitter()
    const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
    })

    const session1 = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: { TERM_PROGRAM: 'Orca' },
      platform: 'darwin',
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input: input1,
      output: output1,
      runOpenerCommand: async (command, args) => {
        orcaCalls.push({ command, args })
        return { exitCode: 0 }
      },
      signalTarget: signalTarget1,
    })

    await new Promise((r) => setTimeout(r, 20))
    const beforeOpen1 = output1.chunks.length
    input1.write('o')
    await new Promise((r) => setTimeout(r, 25))
    expect(orcaCalls).toEqual([{ command: 'orca', args: ['open-url', '--url', expectedUrl] }])
    const stream1 = output1.chunks.slice(beforeOpen1).join('')
    expect(stream1).toContain(BEGIN_SYNC_OUTPUT)
    expect(stream1).not.toContain('\u001b[2J')
    expect(stripAnsi(stream1)).toContain('Opened ENG-1 in Orca browser')

    input1.write('q')
    await session1

    // 2. Inside Rex over SSH -> invokes `rex open <url>`; if it fails, falls back to OSC 52 + balanced OSC 8
    const rexCalls: Array<{ command: string; args: readonly string[] }> = []
    const input2 = new MockTtyInput()
    const output2 = new MockTtyOutput(60, 20)
    const signalTarget2 = new EventEmitter()

    const session2 = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: { SSH_CONNECTION: '10.0.0.1 1234 10.0.0.2 22', REX_BLOCK: 'blk-2' },
      platform: 'linux',
      environment: { isSsh: true, isHeadless: true, canOpenLocalBrowser: false, reason: 'ssh' },
      emitOscStatus: false,
      input: input2,
      output: output2,
      runOpenerCommand: async (command, args) => {
        rexCalls.push({ command, args })
        return { exitCode: 1 }
      },
      signalTarget: signalTarget2,
    })

    await new Promise((r) => setTimeout(r, 20))
    const beforeOpen2 = output2.chunks.length
    input2.write('o')
    await new Promise((r) => setTimeout(r, 25))
    expect(rexCalls).toEqual([{ command: 'rex', args: ['open', expectedUrl] }])
    const stream2 = output2.chunks.slice(beforeOpen2).join('')
    expect(stream2).toContain(encodeOsc52Clipboard(expectedUrl))
    expect(stream2).toContain(`\u001b]8;;${expectedUrl}\u001b\\`)
    assertBalancedOsc8(stream2)
    expect(stream2).not.toContain('\u001b[2J')

    input2.write('q')
    await session2
  })

  it('opens native in-TUI Runner Setup on R (unconfigured) and C without tui.stop(), supports live resize, saves config, and starts runner on Enter', async () => {
    const configDir = makeTempDir()
    const repoDir = makeTempDir()

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          result: { events: [], cursor: 'c-1', hasMore: false },
        })
      }),
    )

    const input = new MockTtyInput()
    const output = new MockTtyOutput(90, 28)
    const signalTarget = new EventEmitter()
    const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
    const initialState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
    })

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: { NO_COLOR: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      isBinaryInstalled: (bin) => bin === 'codex',
      signalTarget,
    })

    await new Promise((r) => setTimeout(r, 25))
    // 1. Press 'R' while unconfigured -> opens native in-TUI Runner Setup with ZERO tui.stop()
    input.write('R')
    await new Promise((r) => setTimeout(r, 25))
    expect(output.allText()).toContain('Runner Setup')
    expect(output.allText()).toContain('Detected: codex')
    expect(input.rawModeCalls).toEqual([true])
    expect(output.allText()).not.toContain(LEAVE_ALT_SCREEN)

    // 2. Live resize to 42x24 phone SSH switches to stacked cards cleanly without tearing down TUI
    output.columns = 42
    output.rows = 24
    output.emit('resize')
    await new Promise((r) => setTimeout(r, 25))
    expect(output.allText()).toContain('Agent:')
    expect(output.allText()).toContain('Slots:')
    expect(input.rawModeCalls).toEqual([true])

    // Resize back to desktop 90x28, explicitly enable board + developer (leave reviewer OFF), press Enter (Save & Start)
    output.columns = 90
    output.rows = 28
    output.emit('resize')
    await new Promise((r) => setTimeout(r, 20))
    input.write(' ') // enable board
    await new Promise((r) => setTimeout(r, 15))
    input.write('j') // move to developer
    await new Promise((r) => setTimeout(r, 15))
    input.write(' ') // enable developer
    await new Promise((r) => setTimeout(r, 15))
    input.write('\r')
    await new Promise((r) => setTimeout(r, 50))

    expect(output.allText()).toContain('Runner:ON')
    expect(output.allText()).toContain('Active Workers')
    expect(input.rawModeCalls).toEqual([true])

    const savedRoles = resolveBoardRunnerRoles(loadWorkspaceConfig(repoDir).config, 'b-1')
    expect(savedRoles).toEqual({
      developer: { agent: 'codex', max_concurrency: 1, worktree: true },
    })

    // 3. Press 'C' to re-open Runner Setup in-place, then 'Esc' to cancel without modifying config
    input.write('C')
    await new Promise((r) => setTimeout(r, 20))
    expect(input.rawModeCalls).toEqual([true])
    input.write('\u001b')
    await new Promise((r) => setTimeout(r, 20))
    expect(output.allText()).toContain('Runner setup cancelled.')

    input.write('q')
    await sessionPromise
    expect(input.rawModeCalls).toEqual([true, false])
  })

  it('tracks live workers in Workers tab, leaves in-flight workers alive on quit, and prints exit summary', async () => {
    const configDir = makeTempDir()
    const repoDir = makeTempDir()

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'claim_task') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    task: {
                      id: 't-1',
                      key: 'ENG-1',
                      title: 'Implement interactive TUI session',
                      status: 'In progress',
                      role: 'developer',
                    },
                  }),
                },
              ],
            },
          })
        }
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          result: { events: [], cursor: 'c-1', hasMore: false },
        })
      }),
    )

    const input = new MockTtyInput()
    const output = new MockTtyOutput(110, 30)
    const signalTarget = new EventEmitter()
    const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
    const initialState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
    })

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: { NO_COLOR: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      worktreeProvider: {
        ensureWorktree: async () => ({
          path: repoDir,
          inPlace: true,
          created: false,
          bootstrapped: false,
        }),
        isClean: async () => true,
        removeWorktree: async () => ({ removed: false, reason: 'in_place' }),
      },
      spawner: () => ({
        target: { host: 'headless', target: '.supersonic/runs/ENG-1-run1.log' },
        waitForExit: () => new Promise(() => {}),
      }),
      signalTarget,
    })

    await new Promise((r) => setTimeout(r, 20))
    // Launch ENG-1 with 'x', switch to Workers tab with 'w', then quit with 'q'
    input.write('x')
    await new Promise((r) => setTimeout(r, 40))
    input.write('w')
    await new Promise((r) => setTimeout(r, 20))
    expect(output.allText()).toContain('ENG-1')
    expect(output.allText()).toContain('ENG-1-run1')

    input.write('q')
    await sessionPromise
    expect(output.allText()).toContain(
      'Stopped claiming new tasks. 1 detached worker remains running:',
    )
    expect(output.allText()).toContain(
      'ENG-1 (developer · claude-code) → log .supersonic/runs/ENG-1-run1.log',
    )
  })

  it('displays accurate live connectionMode transitions (connecting -> stream -> reconnecting -> stream) and refreshes after reconnect', async () => {
    const configDir = makeTempDir()
    const repoDir = makeTempDir()
    const encoder = new TextEncoder()
    let streamCalls = 0
    let listTasksCalls = 0

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          streamCalls += 1
          if (streamCalls === 1) {
            // Open stream then close cleanly (EOF) to trigger reconnecting state
            const stream = new ReadableStream({
              start(controller) {
                controller.enqueue(encoder.encode('event: open\ndata: {"cursor":"cur-1"}\n\n'))
                setTimeout(() => {
                  controller.close()
                }, 20)
              },
            })
            return new HttpResponse(stream, {
              status: 200,
              headers: { 'content-type': 'text/event-stream; charset=utf-8' },
            })
          }

          // Second stream stays open until aborted
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('event: open\ndata: {"cursor":"cur-1"}\n\n'))
              request.signal.addEventListener(
                'abort',
                () => {
                  try {
                    controller.close()
                  } catch {
                    // Already closed
                  }
                },
                { once: true },
              )
            },
          })
          return new HttpResponse(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          })
        }

        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          listTasksCalls += 1
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    board: sampleSnapshot.board,
                    items: [
                      ...sampleSnapshot.tasks,
                      {
                        id: 't-reconnected',
                        key: 'ENG-99',
                        title: 'Synced after SSE reconnect',
                        status: 'Ready',
                        role: 'developer',
                        assignee_kind: 'role',
                      },
                    ],
                    next: null,
                    total: 2,
                  }),
                },
              ],
            },
          })
        }

        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
      }),
    )

    const input = new MockTtyInput()
    const output = new MockTtyOutput(110, 28)
    const signalTarget = new EventEmitter()
    const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
    })

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: { COLORTERM: 'truecolor' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      openBrowser: () => {},
      signalTarget,
      eventStreamOptions: {
        reconnectMinMs: 25,
        reconnectMaxMs: 50,
        reconnectJitterRatio: 0,
      },
    })

    // Wait for initial open -> EOF -> reconnecting -> reconnect open -> post-reconnect snapshot refresh
    await new Promise((r) => setTimeout(r, 120))

    input.write('q')
    await sessionPromise

    const renderedPlain = stripAnsi(output.allText())
    expect(renderedPlain).toContain('○ sync')
    expect(renderedPlain).toContain('● stream')
    expect(renderedPlain).toContain('◐ reconnecting')
    expect(renderedPlain).toContain('ENG-99')
    // Attention Amber ANSI for reconnecting badge
    expect(output.allText()).toContain('\u001b[38;2;244;199;123m◐ reconnecting\u001b[0m')
    expect(streamCalls).toBe(2)
    expect(listTasksCalls).toBeGreaterThanOrEqual(1)
  })

  it('coalesces rapid burst SSE refreshes without out-of-order overwrites and survives transient openBoard errors', async () => {
    const configDir = makeTempDir()
    const repoDir = makeTempDir()
    const encoder = new TextEncoder()
    let inFlightOpenBoards = 0
    let maxConcurrentOpenBoards = 0
    let openBoardCallCount = 0
    let streamCalls = 0
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          streamCalls += 1
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              streamController = controller
              controller.enqueue(encoder.encode('event: open\ndata: {"cursor":"cur-burst-0"}\n\n'))
              request.signal.addEventListener(
                'abort',
                () => {
                  try {
                    controller.close()
                  } catch {
                    // Already closed
                  }
                },
                { once: true },
              )
            },
          })
          return new HttpResponse(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          })
        }

        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          openBoardCallCount += 1
          const callNum = openBoardCallCount
          inFlightOpenBoards += 1
          maxConcurrentOpenBoards = Math.max(maxConcurrentOpenBoards, inFlightOpenBoards)

          // First fetch takes 35ms (while burst arrives), second fails transiently, third succeeds with latest state
          await new Promise((r) => setTimeout(r, callNum === 1 ? 35 : 10))
          inFlightOpenBoards -= 1

          if (callNum === 2) {
            return HttpResponse.json({ error: 'transient 502' }, { status: 502 })
          }

          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    board: sampleSnapshot.board,
                    items: [
                      ...sampleSnapshot.tasks,
                      {
                        id: `t-v${String(callNum)}`,
                        key: `ENG-10${String(callNum)}`,
                        title: `Snapshot version ${String(callNum)}`,
                        status: 'Ready',
                        role: 'developer',
                        assignee_kind: 'role',
                      },
                    ],
                    next: null,
                    total: 2,
                  }),
                },
              ],
            },
          })
        }

        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
      }),
    )

    const input = new MockTtyInput()
    const output = new MockTtyOutput(110, 28)
    const signalTarget = new EventEmitter()
    const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
    })

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: { NO_COLOR: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      openBrowser: () => {},
      signalTarget,
    })

    await new Promise((r) => setTimeout(r, 25))

    // Emit a burst of 5 rapid SSE events on the same connection
    const pushEvent = (id: string) => {
      streamController?.enqueue(
        encoder.encode(
          [
            'event: message',
            `id: cur-${id}`,
            `data: ${JSON.stringify({
              jsonrpc: '2.0',
              method: 'notifications/events/event',
              params: {
                event: 'board.updated',
                eventId: `ev-burst-${id}`,
                occurredAt: '2026-12-21T08:30:00.000Z',
                payload: { seq: id },
              },
            })}`,
            '',
            '',
          ].join('\n'),
        ),
      )
    }

    pushEvent('1')
    pushEvent('2')
    pushEvent('3')
    pushEvent('4')
    pushEvent('5')

    // Wait for call #1 (succeeds) + coalesced call #2 (502 error) to finish
    await new Promise((r) => setTimeout(r, 90))

    // Stream must STILL be alive (single connection) after the 502 error in call #2!
    // Emit one more event -> triggers call #3 which succeeds with ENG-103.
    pushEvent('6')
    await new Promise((r) => setTimeout(r, 45))

    input.write('q')
    await sessionPromise

    expect(streamCalls).toBe(1)
    expect(maxConcurrentOpenBoards).toBe(1)
    // 5 burst events coalesced into 2 fetches (in-flight + 1 dirty rerun), plus 1 fetch for event #6 = 3 total
    expect(openBoardCallCount).toBe(3)
    const latestTaskFrame =
      output.chunks
        .map((c) => stripAnsi(c))
        .filter((text) => text.includes('ENG-10'))
        .at(-1) ?? ''
    expect(latestTaskFrame).toContain('ENG-103')
    expect(latestTaskFrame).not.toContain('ENG-101')
  })

  it('emits OSC 52 + OSC 8 on remote Herdr (hc) session without calling openBrowser and scrolls detail without \\x1b[2J', async () => {
    const configDir = makeTempDir()
    const repoDir = makeTempDir()

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          result: { events: [], cursor: 'c-1', hasMore: false },
        })
      }),
    )

    const longSnapshot: BoardSnapshot = {
      ...sampleSnapshot,
      tasks: [
        {
          ...sampleSnapshot.tasks[0]!,
          description: Array.from(
            { length: 24 },
            (_, i) => `- Bullet ${String(i + 1)}: **details**`,
          ).join('\n'),
        },
      ],
    }

    const input = new MockTtyInput()
    const output = new MockTtyOutput(120, 24)
    const signalTarget = new EventEmitter()
    const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: longSnapshot,
    })

    let browserCalled = false
    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: { HC_TERMINAL_SOCKET: '/Users/kelly/.local/state/herdr-core/default/default.sock' },
      platform: 'darwin',
      environment: {
        isSsh: false,
        isHeadless: true,
        canOpenLocalBrowser: false,
        reason: 'remote_herdr',
      },
      emitOscStatus: false,
      input,
      output,
      openBrowser: () => {
        browserCalled = true
      },
      signalTarget,
    })

    await new Promise((r) => setTimeout(r, 20))

    // Open detail & scroll down via J and Ctrl+D -> zero \x1b[2J screen wipes
    const beforeScroll = output.chunks.length
    input.write('\r')
    input.write('J')
    input.write('\u0004')
    await new Promise((r) => setTimeout(r, 25))
    const scrollStream = output.chunks.slice(beforeScroll).join('')
    expect(scrollStream).toContain(BEGIN_SYNC_OUTPUT)
    expect(scrollStream).toContain(END_SYNC_OUTPUT)
    expect(scrollStream).not.toContain('\u001b[2J')

    // Press 'o' in remote Herdr -> OSC 52 clipboard write + OSC 8 link, never opens local browser
    const beforeOpen = output.chunks.length
    input.write('o')
    await new Promise((r) => setTimeout(r, 25))
    const openStream = output.chunks.slice(beforeOpen).join('')
    const expectedUrl = `${TEST_SERVER}/projects/p-1/tasks/t-1`
    expect(browserCalled).toBe(false)
    expect(openStream).toContain(encodeOsc52Clipboard(expectedUrl))
    expect(openStream).toContain(`\u001b]8;;${expectedUrl}\u001b\\`)
    expect(stripAnsi(openStream)).toContain('Copied ENG-1 URL to clipboard')

    input.write('q')
    await sessionPromise
  })

  it('switches to 2 Docs & 3 Calendar, searches docs, opens web URLs, and auto-refreshes on document.updated and calendar.event_changed', async () => {
    const configDir = makeTempDir()
    const repoDir = makeTempDir()
    const encoder = new TextEncoder()
    const streamCtrl: { current: ReadableStreamDefaultController<Uint8Array> | null } = {
      current: null,
    }
    let docRevision = 1
    let eventCount = 1
    const openedUrls: string[] = []
    let subscribedEvents: unknown = null

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          subscribedEvents = body.params?.['events']
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              streamCtrl.current = controller
              controller.enqueue(encoder.encode('event: open\ndata: {"cursor":"cur-ws-0"}\n\n'))
              request.signal.addEventListener(
                'abort',
                () => {
                  try {
                    controller.close()
                  } catch {
                    // Already closed
                  }
                },
                { once: true },
              )
            },
          })
          return new HttpResponse(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          })
        }

        if (body.method === 'tools/call') {
          const name = body.params?.['name']
          if (name === 'list_pages') {
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                structuredContent: {
                  items: [{ id: 'doc-1', title: 'Architecture', parent_id: null, position: 0 }],
                  next: null,
                },
              },
            })
          }
          if (name === 'read_document') {
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                structuredContent: {
                  id: 'doc-1',
                  title: 'Architecture',
                  revision: docRevision,
                  markdown: `# Architecture rev ${String(docRevision)}\n\nLive prose.`,
                },
              },
            })
          }
          if (name === 'search_workspace') {
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                structuredContent: {
                  items: [
                    {
                      kind: 'document',
                      id: 'doc-1',
                      title: 'Architecture',
                      path: '/documents/doc-1',
                    },
                  ],
                  next: null,
                },
              },
            })
          }
          if (name === 'list_events') {
            const items = [
              {
                id: 'ev-1',
                title: 'Release Sync',
                starts_at: '2099-12-22T15:00:00Z',
                ends_at: '2099-12-22T16:00:00Z',
                document_id: 'doc-1',
                task_ids: ['t-1'],
              },
              ...(eventCount > 1
                ? [
                    {
                      id: 'ev-2',
                      title: 'Post-Launch Retro',
                      starts_at: '2099-12-23T15:00:00Z',
                      ends_at: '2099-12-23T16:00:00Z',
                      document_id: null,
                      task_ids: [],
                    },
                  ]
                : []),
            ]
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              result: { structuredContent: { items, next: null } },
            })
          }
          if (name === 'list_tasks') {
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                structuredContent: {
                  board: sampleSnapshot.board,
                  items: sampleSnapshot.tasks,
                  next: null,
                  total: sampleSnapshot.tasks.length,
                },
              },
            })
          }
        }
        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
      }),
    )

    const input = new MockTtyInput()
    const output = new MockTtyOutput(130, 32)
    const signalTarget = new EventEmitter()
    const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
    })

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: { NO_COLOR: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      openBrowser: (url) => {
        openedUrls.push(url)
      },
      signalTarget,
    })

    await new Promise((r) => setTimeout(r, 25))
    expect(subscribedEvents).toEqual([
      'board.updated',
      'task.claimable',
      'task.human_gated',
      'document.updated',
      'calendar.event_changed',
    ])

    // Switch to 2 Docs -> loads pages & doc-1
    input.write('2')
    await new Promise((r) => setTimeout(r, 35))
    expect(stripAnsi(output.allText())).toContain('Architecture rev 1')

    // Emit document.updated -> auto-refreshes open doc to rev 2
    docRevision = 2
    streamCtrl.current?.enqueue(
      encoder.encode(
        `event: message\nid: cur-doc-2\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/events/event',
          params: {
            event: 'document.updated',
            eventId: 'ev-doc-2',
            occurredAt: '2026-12-21T10:00:00Z',
            payload: { document_id: 'doc-1' },
          },
        })}\n\n`,
      ),
    )
    await new Promise((r) => setTimeout(r, 35))
    expect(stripAnsi(output.allText())).toContain('Architecture rev 2')

    // Open doc in web via 'o'
    input.write('o')
    await new Promise((r) => setTimeout(r, 20))
    expect(openedUrls).toContain(`${TEST_SERVER}/projects/p-1/documents/doc-1`)

    // Switch to 3 Calendar -> loads events
    input.write('3')
    await new Promise((r) => setTimeout(r, 35))
    expect(stripAnsi(output.allText())).toContain('Release Sync')

    // Emit calendar.event_changed -> auto-refreshes events
    eventCount = 2
    streamCtrl.current?.enqueue(
      encoder.encode(
        `event: message\nid: cur-cal-2\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/events/event',
          params: {
            event: 'calendar.event_changed',
            eventId: 'ev-cal-2',
            occurredAt: '2026-12-21T10:01:00Z',
            payload: { event_id: 'ev-2' },
          },
        })}\n\n`,
      ),
    )
    await new Promise((r) => setTimeout(r, 35))
    expect(stripAnsi(output.allText())).toContain('Post-Launch Retro')

    input.write('q')
    await sessionPromise
  })

  it('handles SGR wheel scrolling and SGR click navigation end-to-end in runInteractiveTuiSession', async () => {
    const configDir = makeTempDir()
    const repoDir = makeTempDir()
    let listPagesCalls = 0

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        if (body.method === 'tools/call') {
          const name = body.params?.['name']
          if (name === 'list_pages') {
            listPagesCalls += 1
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                structuredContent: {
                  items: [{ id: 'doc-1', title: 'Mouse Spec', parent_id: null, position: 0 }],
                  next: null,
                },
              },
            })
          }
          if (name === 'read_document') {
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                structuredContent: {
                  document: {
                    id: 'doc-1',
                    title: 'Mouse Spec',
                    revision: 1,
                    markdown: '# Mouse Spec\n\nWheel and tap navigation works.',
                  },
                },
              },
            })
          }
        }
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          result: { events: [], cursor: 'c-1', hasMore: false },
        })
      }),
    )

    const multiTaskSnapshot: BoardSnapshot = {
      ...sampleSnapshot,
      tasks: [
        ...sampleSnapshot.tasks,
        {
          id: 't-2',
          key: 'ENG-2',
          title: 'Second task for mouse test',
          status: 'Ready',
          role: 'developer',
          assignee_kind: 'role',
          description: Array.from({ length: 20 }, (_, i) => `- Detail item ${String(i + 1)}`).join(
            '\n',
          ),
          blockers: [],
          prerequisites: [],
        },
      ],
    }

    const input = new MockTtyInput()
    const output = new MockTtyOutput(120, 26)
    const signalTarget = new EventEmitter()
    const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: multiTaskSnapshot,
    })

    // Compute exact deterministic coordinates from renderCockpitFrame
    const initialFrame = renderCockpitFrame(initialState, {
      width: 120,
      height: 26,
      color: 'none',
      interactive: true,
    })
    const boardList = initialFrame.hitMap.panes.find((p) => p.kind === 'board_list')!
    const docsTab = initialFrame.hitMap.viewTabs.find((t) => t.view === 'docs')!

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: { NO_COLOR: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      openBrowser: () => {},
      signalTarget,
    })

    await new Promise((r) => setTimeout(r, 25))

    // 1. SGR wheel down on Board task list moves selection from ENG-1 (index 0) to ENG-2 (index 1)
    const listCol = boardList.rect.x + 5
    const listRow = boardList.rect.y + 2
    input.write(`\u001b[<65;${String(listCol + 1)};${String(listRow + 1)}M`)
    await new Promise((r) => setTimeout(r, 25))
    expect(stripAnsi(output.allText())).toContain('> ENG-2')

    // 2. SGR click on already-selected ENG-2 row opens task detail pane
    const row2 = boardList.rows!.find((r) => r.index === 1)!
    input.write(`\u001b[<0;${String(listCol + 1)};${String(row2.y + 1)}M`)
    input.write(`\u001b[<0;${String(listCol + 1)};${String(row2.y + 1)}m`)
    await new Promise((r) => setTimeout(r, 25))
    expect(stripAnsi(output.allText())).toContain('Detail · ENG-2')

    // 3. SGR click on "2 Docs" top view tab switches view and triggers lazy list_pages + read_document
    input.write(`\u001b[<0;${String(docsTab.rect.x + 2)};${String(docsTab.rect.y + 1)}M`)
    input.write(`\u001b[<0;${String(docsTab.rect.x + 2)};${String(docsTab.rect.y + 1)}m`)
    await new Promise((r) => setTimeout(r, 45))
    expect(listPagesCalls).toBe(1)
    expect(stripAnsi(output.allText())).toContain('Mouse Spec')

    // 4. Open Help via '?' then click outside Help modal (row 1, col 2) to dismiss
    input.write('?')
    await new Promise((r) => setTimeout(r, 20))
    expect(stripAnsi(output.allText())).toContain('Keyboard Shortcuts')
    input.write('\u001b[<0;2;1M')
    input.write('\u001b[<0;2;1m')
    await new Promise((r) => setTimeout(r, 25))
    expect(stripAnsi(output.chunks.at(-1) ?? '')).not.toContain('Keyboard Shortcuts')

    input.write('q')
    await sessionPromise
  })

  it('opens live inline worker output via hc read --lines 200 on Enter, auto-refreshes, attaches via a with TUI suspend/resume, and stops via X with y/N confirmation across hosts', async () => {
    const configDir = makeTempDir()
    const repoDir = makeTempDir()

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(sampleSnapshot) }],
            },
          })
        }
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          result: { events: [], cursor: 'c-1', hasMore: false },
        })
      }),
    )

    const killedPids: Array<{ pid: number; signal: NodeJS.Signals | number | undefined }> = []

    const input = new MockTtyInput()
    const output = new MockTtyOutput(140, 40)
    const signalTarget = new EventEmitter()
    const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
    const baseState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
      initialView: 'workers',
    })
    const worker1LogPath = join(repoDir, '.supersonic', 'runs', 'ENG-228.log')
    const worker2LogPath = join(repoDir, '.supersonic', 'runs', 'ENG-230.log')
    mkdirSync(join(repoDir, '.supersonic', 'runs'), { recursive: true })
    writeFileSync(worker1LogPath, 'Initial worker line 1\nLive refreshed line 2\n', 'utf8')
    writeFileSync(worker2LogPath, 'Headless line 1\n', 'utf8')

    const initialState = {
      ...baseState,
      workers: [
        {
          taskId: 't-worker-1',
          taskKey: 'ENG-228',
          role: 'developer',
          agent: 'claude-code',
          runId: 'run-hl-1',
          worktreePath: join(repoDir, '.supersonic', 'worktrees', 'ENG-228'),
          state: 'working' as const,
          host: 'headless' as const,
          target: worker1LogPath,
          logPath: worker1LogPath,
          pid: 44444,
          startedAt: Date.now(),
        },
        {
          taskId: 't-worker-2',
          taskKey: 'ENG-230',
          role: 'developer',
          agent: 'opencode',
          runId: 'run-hl-2',
          worktreePath: join(repoDir, '.supersonic', 'worktrees', 'ENG-230'),
          state: 'working' as const,
          host: 'headless' as const,
          target: worker2LogPath,
          logPath: worker2LogPath,
          pid: 55555,
          startedAt: Date.now(),
        },
      ],
    }

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: {},
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      workerOutputRefreshMs: 50,
      killProcess: (pid, sig) => {
        killedPids.push({ pid, signal: sig })
      },
      signalTarget,
    })

    await new Promise((r) => setTimeout(r, 20))

    // 1. Press 'f' on headless worker -> opens live inline log and refreshes from log file
    input.write('f')
    await new Promise((r) => setTimeout(r, 90))
    expect(stripAnsi(output.allText())).toContain('Worker Output · ENG-228')
    expect(stripAnsi(output.allText())).toContain('Live refreshed line 2')

    // Esc closes live output viewer
    input.write('\u001b')
    await new Promise((r) => setTimeout(r, 20))

    // 2. Press 'X' then 'n' -> cancels stop without killing PID 44444
    input.write('X')
    await new Promise((r) => setTimeout(r, 15))
    expect(stripAnsi(output.allText())).toContain('Stop worker ENG-228')
    input.write('n')
    await new Promise((r) => setTimeout(r, 15))
    expect(killedPids).toEqual([])

    // 3. Press 'X' then 'y' -> sends SIGTERM to process group -44444 on POSIX
    const pid44444 = process.platform === 'win32' ? 44444 : -44444
    const pid55555 = process.platform === 'win32' ? 55555 : -55555
    input.write('X')
    await new Promise((r) => setTimeout(r, 15))
    input.write('y')
    await new Promise((r) => setTimeout(r, 25))
    expect(killedPids).toEqual([{ pid: pid44444, signal: 'SIGTERM' }])

    // 4. After first worker is removed, index 0 is now ENG-230 -> 'X' + 'y' sends SIGTERM to process group -55555
    input.write('X')
    await new Promise((r) => setTimeout(r, 15))
    input.write('y')
    await new Promise((r) => setTimeout(r, 25))
    expect(killedPids).toEqual([
      { pid: pid44444, signal: 'SIGTERM' },
      { pid: pid55555, signal: 'SIGTERM' },
    ])

    input.write('q')
    await sessionPromise
  })

  it('handles real SGR wheel and SGR click sequences against the compiled supersonic CLI binary in a real PTY', async () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
    const binaryPath = join(repoRoot, 'dist/supersonic')
    if (!existsSync(binaryPath)) {
      execFileSync(
        'bun',
        ['build', 'packages/cli/src/index.ts', '--compile', '--outfile', binaryPath],
        { cwd: repoRoot, stdio: 'pipe' },
      )
    }

    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const projectId = '11111111-1111-4111-8111-111111111111'
    const boardId = '22222222-2222-4222-8222-222222222222'

    // Start a real local HTTP mock server supporting REST v1 + /mcp (bypassing MSW for the child process)
    const mockHttpServer = createServer((req, res) => {
      if (req.method === 'GET' && req.url?.startsWith('/api/v1/')) {
        const url = new URL(req.url, 'http://127.0.0.1')
        res.writeHead(200, { 'content-type': 'application/json' })
        if (url.pathname === '/api/v1/projects') {
          res.end(JSON.stringify({ projects: [{ id: projectId, name: 'PTY Demo' }] }))
          return
        }
        if (url.pathname === `/api/v1/projects/${projectId}/boards`) {
          res.end(
            JSON.stringify({
              boards: [{ id: boardId, name: 'Engineering', key: 'ENG', roles: ['developer'] }],
            }),
          )
          return
        }
        if (url.pathname === `/api/v1/projects/${projectId}/tasks`) {
          res.end(
            JSON.stringify({
              board: sampleSnapshot.board,
              items: [
                {
                  id: 't-1',
                  key: 'ENG-1',
                  title: 'First PTY task',
                  status: 'Ready',
                  role: 'developer',
                  assignee_kind: 'role',
                },
                {
                  id: 't-2',
                  key: 'ENG-2',
                  title: 'Second PTY task',
                  status: 'Ready',
                  role: 'developer',
                  assignee_kind: 'role',
                },
              ],
              next: null,
              total: 2,
            }),
          )
          return
        }
        if (url.pathname === `/api/v1/projects/${projectId}/pages`) {
          res.end(
            JSON.stringify({
              items: [{ id: 'doc-pty', title: 'PTY Architecture', parent_id: null, position: 0 }],
              next: null,
            }),
          )
          return
        }
        if (url.pathname.startsWith(`/api/v1/projects/${projectId}/documents/`)) {
          res.end(
            JSON.stringify({
              id: 'doc-pty',
              title: 'PTY Architecture',
              revision: 1,
              markdown: '# PTY Architecture\n\nVerified real PTY SGR mouse interaction.',
            }),
          )
          return
        }
        res.end(JSON.stringify({ items: [], next: null }))
        return
      }

      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
      })
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let body: {
          id?: unknown
          method?: string
          params?: Record<string, unknown> | undefined
        } = {}
        try {
          const parsed = McpJsonRpcBodySchema.safeParse(JSON.parse(raw))
          if (parsed.success) {
            body = parsed.data
          }
        } catch {
          // ignore
        }

        if (body.method === 'events/stream') {
          res.writeHead(501, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'fallback' }))
          return
        }

        if (body.method === 'events/poll') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { events: [], cursor: 'c-pty-1', hasMore: false },
            }),
          )
          return
        }

        if (body.method === 'tools/call') {
          const name = body.params?.['name']
          if (name === 'list_projects') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  structuredContent: {
                    projects: [{ id: projectId, name: 'PTY Demo' }],
                  },
                },
              }),
            )
            return
          }
          if (name === 'get_project_context') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  structuredContent: {
                    boards: [
                      {
                        id: boardId,
                        name: 'Engineering',
                        key: 'ENG',
                        roles: ['developer'],
                      },
                    ],
                  },
                },
              }),
            )
            return
          }
          if (name === 'list_tasks') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  structuredContent: {
                    board: sampleSnapshot.board,
                    items: [
                      {
                        id: 't-1',
                        key: 'ENG-1',
                        title: 'First PTY task',
                        status: 'Ready',
                        role: 'developer',
                        assignee_kind: 'role',
                      },
                      {
                        id: 't-2',
                        key: 'ENG-2',
                        title: 'Second PTY task',
                        status: 'Ready',
                        role: 'developer',
                        assignee_kind: 'role',
                      },
                    ],
                    next: null,
                    total: 2,
                  },
                },
              }),
            )
            return
          }
          if (name === 'list_pages') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  structuredContent: {
                    items: [
                      { id: 'doc-pty', title: 'PTY Architecture', parent_id: null, position: 0 },
                    ],
                    next: null,
                  },
                },
              }),
            )
            return
          }
          if (name === 'read_document') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  structuredContent: {
                    document: {
                      id: 'doc-pty',
                      title: 'PTY Architecture',
                      revision: 1,
                      markdown: '# PTY Architecture\n\nVerified real PTY SGR mouse interaction.',
                    },
                  },
                },
              }),
            )
            return
          }
        }

        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
      })
    })

    await new Promise<void>((resolveListen) => {
      mockHttpServer.listen(0, '127.0.0.1', () => {
        resolveListen()
      })
    })

    try {
      const addr = mockHttpServer.address()
      if (!addr || typeof addr === 'string') {
        throw new Error('Failed to bind local mock HTTP server')
      }
      const serverUrl = `http://127.0.0.1:${String(addr.port)}`

      saveProjectConfig(workspaceDir, { project_id: projectId, board_id: boardId })
      saveCredential(
        {
          kind: 'api_key',
          server_url: serverUrl,
          access_token: 'ss_test_pty_token',
          token_type: 'Bearer',
          created_at: new Date().toISOString(),
        },
        configDir,
      )

      // Compute exact hit coordinates for 100x24 NO_COLOR frame
      const ptyInitialState = createInitialCockpitState({
        serverUrl,
        projectId,
        boardId,
        snapshot: {
          board: sampleSnapshot.board,
          tasks: [
            {
              id: 't-1',
              key: 'ENG-1',
              title: 'First PTY task',
              status: 'Ready',
              role: 'developer',
              assignee_kind: 'role',
              blockers: [],
              prerequisites: [],
            },
            {
              id: 't-2',
              key: 'ENG-2',
              title: 'Second PTY task',
              status: 'Ready',
              role: 'developer',
              assignee_kind: 'role',
              blockers: [],
              prerequisites: [],
            },
          ],
        },
      })
      const ptyFrame = renderCockpitFrame(ptyInitialState, {
        width: 100,
        height: 24,
        color: 'none',
        interactive: true,
      })
      const listPane = ptyFrame.hitMap.panes.find((p) => p.kind === 'board_list')!
      const docsTab = ptyFrame.hitMap.viewTabs.find((t) => t.view === 'docs')!

      const wheelDownSeq = `\u001b[<65;${String(listPane.rect.x + 6)};${String(listPane.rect.y + 3)}M`
      const docsClickDown = `\u001b[<0;${String(docsTab.rect.x + 2)};${String(docsTab.rect.y + 1)}M`
      const docsClickUp = `\u001b[<0;${String(docsTab.rect.x + 2)};${String(docsTab.rect.y + 1)}m`

      const pythonDriver = `
import fcntl, os, pty, select, struct, subprocess, sys, termios, time

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 100, 0, 0))
env = os.environ.copy()
env["NO_COLOR"] = "1"
env["SUPERSONIC_CONFIG_DIR"] = sys.argv[2]
env["SUPERSONIC_SERVER_URL"] = sys.argv[3]
env["SUPERSONIC_DISABLE_AUTO_UPDATE"] = "1"
env["SUPERSONIC_NO_AUTO_UPDATE"] = "1"

proc = subprocess.Popen(
    [sys.argv[1], "tui"],
    cwd=sys.argv[4],
    stdin=slave,
    stdout=slave,
    stderr=slave,
    env=env,
    close_fds=True,
)
os.close(slave)

buf = bytearray()

def drain_until(needle, timeout=6.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                chunk = os.read(master, 8192)
                if not chunk:
                    break
                buf.extend(chunk)
                if needle.encode("utf-8") in buf:
                    return True
            except OSError:
                break
    return needle.encode("utf-8") in buf

ok1 = drain_until("First PTY task", 6.0)
os.write(master, sys.argv[5].encode("utf-8"))
ok2 = drain_until("> ENG-2", 4.0)
os.write(master, sys.argv[6].encode("utf-8"))
time.sleep(0.03)
os.write(master, sys.argv[7].encode("utf-8"))
ok3 = drain_until("PTY Architecture", 4.0)
os.write(master, b"q")
exit_deadline = time.monotonic() + 5.0
while proc.poll() is None and time.monotonic() < exit_deadline:
    r, _, _ = select.select([master], [], [], 0.05)
    if r:
        try:
            chunk = os.read(master, 8192)
            if chunk:
                buf.extend(chunk)
        except OSError:
            break
if proc.poll() is None:
    proc.kill()
proc.wait(timeout=2)
os.close(master)
sys.stdout.buffer.write(buf)
sys.exit(0 if (ok1 and ok2 and ok3 and proc.returncode == 0) else 1)
`

      const ptyOutput = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolveRun, rejectRun) => {
          const child = spawn(
            'python3',
            [
              '-c',
              pythonDriver,
              binaryPath,
              configDir,
              serverUrl,
              workspaceDir,
              wheelDownSeq,
              docsClickDown,
              docsClickUp,
            ],
            { stdio: ['ignore', 'pipe', 'pipe'] },
          )
          let out = ''
          let err = ''
          child.stdout.on('data', (d: Buffer) => {
            out += d.toString('utf8')
          })
          child.stderr.on('data', (d: Buffer) => {
            err += d.toString('utf8')
          })
          child.once('error', rejectRun)
          child.once('exit', (code) => {
            resolveRun({ code, stdout: out, stderr: err })
          })
        },
      )

      const plain = stripAnsi(ptyOutput.stdout)
      expect(ptyOutput.stderr).toBe('')
      expect(ptyOutput.code).toBe(0)
      expect(plain).toContain('First PTY task')
      expect(plain).toContain('> ENG-2')
      expect(plain).toContain('PTY Architecture')
    } finally {
      await new Promise<void>((resolveClose) => {
        mockHttpServer.close(() => {
          resolveClose()
        })
      })
    }
  }, 20_000)

  it('resolves role-configured agent on x launch and prevents duplicate launches in the same worktree', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'supersonic-tui-role-agent-cfg-'))
    const repoDir = mkdtempSync(join(tmpdir(), 'supersonic-tui-role-agent-repo-'))
    tempDirs.push(configDir, repoDir)

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
      }),
    )

    // Configure default_agent=claude-code, but reviewer role uses codex with a per-role model
    saveLocalConfig(repoDir, {
      default_agent: 'claude-code',
      runner: {
        cooldown_ms: 1_000,
        boards: {
          'b-1': {
            roles: {
              developer: { agent: 'claude-code', max_concurrency: 1 },
              reviewer: { agent: 'codex', model: 'gpt-5.4', max_concurrency: 1 },
            },
          },
        },
      },
    })

    const reviewerSnapshot: BoardSnapshot = {
      board: {
        id: 'b-1',
        name: 'Engineering',
        key: 'ENG',
        roles: ['developer', 'reviewer'],
        stage_order: ['Ready', 'In review', 'Done'],
        statuses: {
          Ready: { kind: 'claimable', role: null },
          'In review': { kind: 'claimable', role: null },
          Done: { kind: 'completed', role: null },
        },
      },
      tasks: [
        {
          id: 't-rev-1',
          key: 'ENG-246',
          title: 'Review TUI fixes',
          status: 'In review',
          role: 'reviewer',
          assignee_kind: 'role',
          leased: false,
          blockers: [],
          prerequisites: [],
        },
      ],
    }

    const spawnedSpecs: AgentLaunchSpec[] = []
    let releaseWorker!: () => void
    const workerDone = new Promise<{ exitCode: number | null; signal?: string | null }>(
      (resolveExit) => {
        releaseWorker = () => resolveExit({ exitCode: 0, signal: null })
      },
    )

    const input = new MockTtyInput()
    const output = new MockTtyOutput(100, 26)
    const signalTarget = new EventEmitter()
    const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: reviewerSnapshot,
    })

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: { NO_COLOR: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      worktreeProvider: {
        ensureWorktree: async ({ taskKey }) => {
          await new Promise((r) => setTimeout(r, 25))
          return {
            path: join(repoDir, '.supersonic', 'worktrees', taskKey),
            branch: `supersonic/${taskKey}`,
            created: true,
            inPlace: false,
            bootstrapped: false,
          }
        },
        removeWorktree: async () => ({ removed: true, dirty: false }),
        isClean: async () => true,
      },
      spawner: (spec) => {
        spawnedSpecs.push(spec)
        return {
          pid: 4242,
          waitForExit: () => workerDone,
        }
      },
      signalTarget,
      eventStreamOptions: {
        maxConsecutiveStreamFailures: 1,
        fallbackPollMs: 5_000,
        maxFallbackPolls: 0,
      },
    })

    await new Promise((r) => setTimeout(r, 20))

    // Press x twice rapidly while launch is in-flight, and once more after worker is active
    input.write('x')
    input.write('x')
    await new Promise((r) => setTimeout(r, 60))
    input.write('x')
    await new Promise((r) => setTimeout(r, 20))

    releaseWorker()
    await new Promise((r) => setTimeout(r, 20))
    input.write('q')
    await sessionPromise

    expect(spawnedSpecs).toHaveLength(1)
    expect(spawnedSpecs[0]?.command).toBe('codex')
    expect(spawnedSpecs[0]?.model).toBe('gpt-5.4')
    expect(spawnedSpecs[0]?.args.slice(0, 5)).toEqual([
      'exec',
      '--json',
      '--dangerously-bypass-approvals-and-sandbox',
      '--model',
      'gpt-5.4',
    ])
    const renderedAll = stripAnsi(output.chunks.join(''))
    expect(renderedAll).toContain('already has an active worker')
  })

  it('coalesces rapid docs_tree wheel events into a single readDocument MCP request, loads immediately on Enter, and cancels pending timers on teardown', async () => {
    const repoDir = makeTempDir()
    const configDir = makeTempDir()

    const pages = [
      { id: 'd-1', title: 'Overview', parent_id: null, position: 0 },
      { id: 'd-2', title: 'Architecture', parent_id: null, position: 1 },
      { id: 'd-3', title: 'API Contract', parent_id: null, position: 2 },
      { id: 'd-4', title: 'Runbook', parent_id: null, position: 3 },
      { id: 'd-5', title: 'Release Checklist', parent_id: null, position: 4 },
    ]
    const docBodies: Record<
      string,
      { id: string; title: string; revision: number; markdown: string }
    > = {
      'd-1': { id: 'd-1', title: 'Overview', revision: 1, markdown: '# Overview\n\nDoc one body.' },
      'd-2': {
        id: 'd-2',
        title: 'Architecture',
        revision: 2,
        markdown: '# Architecture\n\nDoc two body.',
      },
      'd-3': {
        id: 'd-3',
        title: 'API Contract',
        revision: 3,
        markdown: '# API Contract\n\nDoc three body.',
      },
      'd-4': { id: 'd-4', title: 'Runbook', revision: 4, markdown: '# Runbook\n\nDoc four body.' },
      'd-5': {
        id: 'd-5',
        title: 'Release Checklist',
        revision: 5,
        markdown: '# Release Checklist\n\nDoc five settled body.',
      },
    }

    const readDocumentCalls: string[] = []

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'unsupported' }, { status: 404 })
        }
        if (body.method === 'tools/call') {
          const toolName = body.params?.['name']
          const rawArgs = body.params?.['arguments']
          const args =
            typeof rawArgs === 'object' && rawArgs !== null
              ? Object.entries(rawArgs)
              : ([] as Array<[string, unknown]>)
          if (toolName === 'list_pages') {
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                content: [{ type: 'text', text: JSON.stringify({ pages }) }],
              },
            })
          }
          if (toolName === 'read_document') {
            const docIdEntry = args.find(([k]) => k === 'document_id')?.[1]
            const docId = typeof docIdEntry === 'string' ? docIdEntry : ''
            readDocumentCalls.push(docId)
            const doc = docBodies[docId] ?? docBodies['d-1']!
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(doc) }],
              },
            })
          }
        }
        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
      }),
    )

    const input = new MockTtyInput()
    const output = new MockTtyOutput(140, 28)
    const signalTarget = new EventEmitter()
    const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
      initialView: 'docs',
      docs: {
        loaded: true,
        pages,
        selectedPageIndex: 0,
        activeDocumentId: 'd-1',
        activeDocument: docBodies['d-1']!,
      },
    })

    // Determine exact coordinates inside docs_tree pane
    const initialFrame = renderCockpitFrame(initialState, {
      width: 140,
      height: 28,
      color: 'none',
    })
    const treePane = initialFrame.hitMap.panes.find((p) => p.kind === 'docs_tree')!
    expect(treePane).toBeDefined()
    const wheelCol = treePane.rect.x + 3 // 1-based col = x + 1
    const wheelRow = treePane.rect.y + 3 // 1-based row = y + 1
    const wheelDownSeq = `\u001b[<65;${String(wheelCol)};${String(wheelRow)}M`
    const wheelUpSeq = `\u001b[<64;${String(wheelCol)};${String(wheelRow)}M`

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: { NO_COLOR: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      openBrowser: () => {},
      signalTarget,
      docLoadDebounceMs: 135,
      eventStreamOptions: { fallbackPollMs: 60_000, maxFallbackPolls: 0 },
    })

    await new Promise((r) => setTimeout(r, 30))
    expect(readDocumentCalls).toEqual([])

    // 1. Rapid consecutive wheel-down notches over docs_tree: d-1 -> d-2 -> d-3 -> d-4 -> d-5
    for (let i = 0; i < 4; i++) {
      input.write(wheelDownSeq)
      await new Promise((r) => setTimeout(r, 15))
    }

    // Before the 135ms debounce settles, zero intermediate readDocument calls should have fired
    expect(readDocumentCalls).toEqual([])

    // Once the debounce window settles, exactly ONE readDocument fires for the settled page (d-5)
    await new Promise((r) => setTimeout(r, 180))
    expect(readDocumentCalls).toEqual(['d-5'])
    expect(stripAnsi(output.allText())).toContain('Doc five settled body.')

    // 2. Move selection up to d-4 via keyboard (debounced) then press Enter immediately -> loads right away
    input.write('k')
    await new Promise((r) => setTimeout(r, 15))
    expect(readDocumentCalls).toEqual(['d-5'])

    input.write('\r')
    await new Promise((r) => setTimeout(r, 40))
    expect(readDocumentCalls).toEqual(['d-5', 'd-4'])
    expect(stripAnsi(output.allText())).toContain('Doc four body.')

    // Ensure the superseded debounce timer does not fire a duplicate request for d-4
    await new Promise((r) => setTimeout(r, 160))
    expect(readDocumentCalls).toEqual(['d-5', 'd-4'])

    // 3. Trigger another debounced wheel-up to d-3 and quit immediately -> teardown cancels pending timer
    input.write(wheelUpSeq)
    await new Promise((r) => setTimeout(r, 15))
    input.write('q')
    await sessionPromise

    await new Promise((r) => setTimeout(r, 180))
    expect(readDocumentCalls).toEqual(['d-5', 'd-4'])
  })

  it('supports native stdio:inherit interactive takeover (a) on running and preserved failed workers, $SHELL fallback, and quitting without killing detached workers', async () => {
    const configDir = makeTempDir()
    const repoDir = makeTempDir()
    saveLocalConfig(repoDir, {
      custom_templates: {
        'run-only-custom': {
          command: 'custom-bin',
          args: ['--prompt', '{{prompt}}'],
        },
      },
      runner: {
        cooldown_ms: 30_000,
        permissions: 'auto',
        boards: {
          'b-1': {
            roles: {
              developer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
            },
          },
        },
      },
    })

    let listTasksCalls = 0
    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          listTasksCalls += 1
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(sampleSnapshot) }],
            },
          })
        }
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          result: { events: [], cursor: 'c-takeover', hasMore: false },
        })
      }),
    )

    const killedPids: Array<{ pid: number; signal: NodeJS.Signals | number | undefined }> = []
    const takeoverCalls: Array<{
      command: string
      args: readonly string[]
      cwd: string
      stdio: string
    }> = []

    const takeoverFn: InteractiveTakeoverFn = (command, args, opts) => {
      takeoverCalls.push({ command, args, cwd: opts.cwd, stdio: opts.stdio })
      const child = new EventEmitter() as EventEmitter & BackgroundChildProcess
      setTimeout(() => {
        child.emit('exit', 0, null)
      }, 15)
      return child
    }

    const input = new MockTtyInput()
    const output = new MockTtyOutput(120, 36)
    const signalTarget = new EventEmitter()
    const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
    const baseState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
      initialView: 'workers',
    })
    const wtRunning = join(repoDir, '.supersonic', 'worktrees', 'ENG-262')
    const wtFailed = join(repoDir, '.supersonic', 'worktrees', 'ENG-263')
    const wtCustom = join(repoDir, '.supersonic', 'worktrees', 'ENG-264')
    const wtDetached = join(repoDir, '.supersonic', 'worktrees', 'ENG-265')

    const initialState = {
      ...baseState,
      workers: [
        {
          taskId: 't-running',
          taskKey: 'ENG-262',
          role: 'developer',
          agent: 'claude-code',
          runId: 'run-262',
          worktreePath: wtRunning,
          state: 'working' as const,
          host: 'headless' as const,
          target: join(repoDir, '.supersonic', 'runs', 'ENG-262.log'),
          logPath: join(repoDir, '.supersonic', 'runs', 'ENG-262.log'),
          pid: 70001,
          startedAt: Date.now(),
        },
        {
          taskId: 't-failed',
          taskKey: 'ENG-263',
          role: 'developer',
          agent: 'codex',
          runId: 'run-263',
          worktreePath: wtFailed,
          state: 'error' as const,
          host: 'headless' as const,
          target: join(repoDir, '.supersonic', 'runs', 'ENG-263.log'),
          logPath: join(repoDir, '.supersonic', 'runs', 'ENG-263.log'),
          exitCode: 1,
          attentionReason: 'crash_without_handoff',
          startedAt: Date.now(),
        },
        {
          taskId: 't-custom',
          taskKey: 'ENG-264',
          role: 'developer',
          agent: 'run-only-custom',
          runId: 'run-264',
          worktreePath: wtCustom,
          state: 'done' as const,
          host: 'headless' as const,
          target: join(repoDir, '.supersonic', 'runs', 'ENG-264.log'),
          logPath: join(repoDir, '.supersonic', 'runs', 'ENG-264.log'),
          startedAt: Date.now(),
        },
        {
          taskId: 't-detached',
          taskKey: 'ENG-265',
          role: 'developer',
          agent: 'pi',
          runId: 'run-265',
          worktreePath: wtDetached,
          state: 'working' as const,
          host: 'headless' as const,
          target: join(repoDir, '.supersonic', 'runs', 'ENG-265.log'),
          logPath: join(repoDir, '.supersonic', 'runs', 'ENG-265.log'),
          pid: 70002,
          startedAt: Date.now(),
        },
      ],
    }

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: { SHELL: '/bin/zsh' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      takeoverProcess: takeoverFn,
      takeoverStopTimeoutMs: 25,
      killProcess: (pid, sig) => {
        killedPids.push({ pid, signal: sig })
      },
      signalTarget,
    })

    await new Promise((r) => setTimeout(r, 30))

    // 1. Running worker (index 0): 'a' prompts confirmation, 'n' cancels cleanly
    input.write('a')
    await new Promise((r) => setTimeout(r, 20))
    expect(stripAnsi(output.allText())).toContain('Stop headless run and take over')
    input.write('n')
    await new Promise((r) => setTimeout(r, 20))
    expect(killedPids).toEqual([])
    expect(takeoverCalls).toEqual([])

    // 2. Running worker (index 0): 'a' then 'y' sends SIGTERM, spawns claude --continue with stdio:'inherit', restores TUI & shows toast
    const preTakeoverLen = output.allText().length
    input.write('a')
    await new Promise((r) => setTimeout(r, 15))
    input.write('y')
    await new Promise((r) => setTimeout(r, 90))

    expect(killedPids).toEqual([
      { pid: process.platform === 'win32' ? 70001 : -70001, signal: 'SIGTERM' },
    ])
    expect(takeoverCalls[0]).toEqual({
      command: 'claude',
      args: ['--dangerously-skip-permissions', '--continue'],
      cwd: wtRunning,
      stdio: 'inherit',
    })
    const takeoverChunk = output.allText().slice(preTakeoverLen)
    expect(takeoverChunk).toContain(TAKEOVER_CLEAR_SCREEN_SEQUENCE)
    expect(takeoverChunk).toContain(TERMINAL_MODE_RESET_SEQUENCE)
    expect(takeoverChunk).toContain(encodeOscWindowTitle('Supersonic · Engineering'))
    expect(stripAnsi(takeoverChunk)).toContain('Returned from ENG-262 takeover')
    expect(listTasksCalls).toBeGreaterThanOrEqual(1)

    // 3. Preserved failed worker (now at index 0 after ENG-262 stopped): Enter immediately takes over with codex resume --last
    const preFailedLen = output.allText().length
    input.write('\r')
    await new Promise((r) => setTimeout(r, 60))
    expect(takeoverCalls[1]).toEqual({
      command: 'codex',
      args: ['resume', '--last'],
      cwd: wtFailed,
      stdio: 'inherit',
    })
    expect(stripAnsi(output.allText().slice(preFailedLen))).toContain(
      'Returned from ENG-263 takeover',
    )

    // 4. Custom template without resume override (index 1): 'a' falls back to $SHELL (/bin/zsh) in worktreePath
    input.write('j')
    await new Promise((r) => setTimeout(r, 15))
    input.write('a')
    await new Promise((r) => setTimeout(r, 60))
    expect(takeoverCalls[2]).toEqual({
      command: '/bin/zsh',
      args: [],
      cwd: wtCustom,
      stdio: 'inherit',
    })

    // 5. Quitting TUI ('q') exits immediately WITHOUT killing detached headless worker ENG-265 (PID 70002)
    input.write('q')
    await sessionPromise
    expect(killedPids).toEqual([
      { pid: process.platform === 'win32' ? 70001 : -70001, signal: 'SIGTERM' },
    ])
    expect(output.allText()).toContain('1 detached worker remains running')
    expect(output.allText()).toContain('ENG-265')
  })

  it('uses include_completed=false on live board.updated refresh, lazy-loads Done with single-flight + id dedupe + retry, and infinite-scrolls Docs search, Calendar, and Task history', async () => {
    const repoDir = makeTempDir()
    const configDir = makeTempDir()
    const input = new MockTtyInput()
    const output = new MockTtyOutput(100, 26)
    const signalTarget = new EventEmitter()

    const board = {
      id: 'b-1',
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer', 'reviewer'],
      stage_order: ['Ready', 'In progress', 'Done'],
      statuses: {
        Ready: { kind: 'claimable' as const, role: null },
        'In progress': { kind: 'working' as const, role: null },
        Done: { kind: 'completed' as const, role: null },
      },
    }

    const activeTasks = [
      {
        id: 't-active-1',
        key: 'ENG-1',
        title: 'Active task 1',
        status: 'Ready',
        role: 'developer',
        assignee_kind: 'role' as const,
        leased: false,
        blockers: [] as string[],
        prerequisites: [] as string[],
      },
    ]

    const donePage1 = Array.from({ length: 8 }, (_, idx) => ({
      id: `done-${String(idx + 1)}`,
      key: `ENG-${String(200 + idx + 1)}`,
      title: `Done item ${String(idx + 1)} v1`,
      status: 'Done',
      role: 'developer',
      assignee_kind: 'role' as const,
      leased: false,
      blockers: [] as string[],
      prerequisites: [] as string[],
    }))

    const donePage2 = [
      // Overlapping boundary item with updated title to verify cross-page id dedupe
      {
        id: 'done-8',
        key: 'ENG-208',
        title: 'Done item 8 v2',
        status: 'Done',
        role: 'developer',
        assignee_kind: 'role' as const,
        leased: false,
        blockers: [] as string[],
        prerequisites: [] as string[],
      },
      {
        id: 'done-9',
        key: 'ENG-209',
        title: 'Done item 9',
        status: 'Done',
        role: 'developer',
        assignee_kind: 'role' as const,
        leased: false,
        blockers: [] as string[],
        prerequisites: [] as string[],
      },
    ]

    const taskRequests: Array<{
      includeCompleted: string | null
      stage: string | null
      cursor: string | null
    }> = []
    let donePage2Attempts = 0
    const releaseDonePage2Holder: { resolve: (() => void) | null } = { resolve: null }
    let donePage2CallsWhilePending = 0

    const docsSearchRequests: Array<{ q: string | null; cursor: string | null }> = []
    const eventRequests: Array<{ cursor: string | null }> = []
    const readTaskRequests: Array<{ taskId: string; cursor: string | null }> = []
    let emittedBoardUpdated = false

    server.use(
      // SEP-3415 SSE stream emitting one board.updated event
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          const encoder = new TextEncoder()
          const stream = new ReadableStream<Uint8Array>({
            start(streamCtrl) {
              streamCtrl.enqueue(encoder.encode('event: open\ndata: {"cursor":"cur-0"}\n\n'))
              if (!emittedBoardUpdated) {
                emittedBoardUpdated = true
                streamCtrl.enqueue(
                  encoder.encode(
                    [
                      'event: message',
                      'id: cur-1',
                      `data: ${JSON.stringify({
                        jsonrpc: '2.0',
                        method: 'notifications/events/event',
                        params: {
                          event: 'board.updated',
                          eventId: 'ev-board-1',
                          occurredAt: '2026-12-22T01:00:00Z',
                          payload: { board_id: 'b-1' },
                        },
                      })}`,
                      '',
                      '',
                    ].join('\n'),
                  ),
                )
              }
              request.signal.addEventListener(
                'abort',
                () => {
                  try {
                    streamCtrl.close()
                  } catch {
                    // Already closed
                  }
                },
                { once: true },
              )
            },
          })
          return new HttpResponse(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          })
        }
        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
      }),
      ...createRestHandlers(
        {
          listTasks: async (_projectId, url) => {
            const includeCompleted = url.searchParams.get('include_completed')
            const stage = url.searchParams.get('stage')
            const cursor = url.searchParams.get('cursor')
            taskRequests.push({ includeCompleted, stage, cursor })

            if (stage === 'Done') {
              if (!cursor) {
                return { board, items: donePage1, next: 'done-cursor-2', total: 9 }
              }
              if (cursor === 'done-cursor-2') {
                donePage2Attempts += 1
                if (donePage2Attempts === 1) {
                  // First attempt fails to test non-destructive retry hint
                  return HttpResponse.json(
                    { error: 'temporary_error', message: 'upstream timeout' },
                    { status: 503 },
                  )
                }
                donePage2CallsWhilePending += 1
                await new Promise<void>((resolvePending) => {
                  releaseDonePage2Holder.resolve = resolvePending
                })
                return { board, items: donePage2, next: null, total: 9 }
              }
            }

            return { board, items: activeTasks, next: null }
          },
          readTask: (_projectId, taskId, url) => {
            const cursor = url.searchParams.get('cursor')
            readTaskRequests.push({ taskId, cursor })
            if (!cursor) {
              return {
                task: activeTasks[0]!,
                board,
                history: {
                  items: Array.from({ length: 14 }, (_, idx) => ({
                    id: idx + 1,
                    action: 'checkpoint',
                    status: 'In progress',
                    role: 'developer',
                    checkpoint: `History line ${String(idx + 1)}`,
                    inserted_at: '2026-12-22T01:00:00Z',
                  })),
                  next: 'hist-cursor-2',
                },
                cursor: 14,
              }
            }
            return {
              task: activeTasks[0]!,
              board,
              history: {
                items: [
                  {
                    id: 14,
                    action: 'checkpoint',
                    status: 'In progress',
                    role: 'developer',
                    checkpoint: 'History line 14 updated',
                    inserted_at: '2026-12-22T01:01:00Z',
                  },
                  {
                    id: 15,
                    action: 'handoff',
                    status: 'In review',
                    role: 'reviewer',
                    checkpoint: 'History page 2 entry 15',
                    inserted_at: '2026-12-22T01:02:00Z',
                  },
                ],
                next: null,
              },
              cursor: 15,
            }
          },
          listPages: () => ({
            items: [{ id: 'doc-1', title: 'Architecture', parent_id: null, position: 0 }],
            next: null,
          }),
          readDocument: (_projectId, documentId) => ({
            id: documentId,
            title: `Doc ${documentId}`,
            revision: 1,
            markdown: `# ${documentId}\n\nBody text.`,
          }),
          searchLinks: (_projectId, url) => {
            const q = url.searchParams.get('q')
            const cursor = url.searchParams.get('cursor')
            docsSearchRequests.push({ q, cursor })
            if (!cursor) {
              return {
                items: Array.from({ length: 7 }, (_, idx) => ({
                  kind: 'document' as const,
                  id: `doc-s-${String(idx + 1)}`,
                  title: `Search Result ${String(idx + 1)}`,
                  path: `/docs/s-${String(idx + 1)}`,
                })),
                next: 'search-cursor-2',
              }
            }
            return {
              items: [
                {
                  kind: 'document' as const,
                  id: 'doc-s-7',
                  title: 'Search Result 7 Updated',
                  path: '/docs/s-7',
                },
                {
                  kind: 'document' as const,
                  id: 'doc-s-8',
                  title: 'Search Result Page2 Item8',
                  path: '/docs/s-8',
                },
              ],
              next: null,
            }
          },
          listEvents: (_projectId, url) => {
            const cursor = url.searchParams.get('cursor')
            eventRequests.push({ cursor })
            if (!cursor) {
              return {
                items: Array.from({ length: 7 }, (_, idx) => ({
                  id: `ev-${String(idx + 1)}`,
                  title: `Calendar Event ${String(idx + 1)}`,
                  starts_at: `2099-06-${String(10 + idx).padStart(2, '0')}T10:00:00Z`,
                  ends_at: `2099-06-${String(10 + idx).padStart(2, '0')}T11:00:00Z`,
                  document_id: null,
                  task_ids: [],
                })),
                next: 'cal-cursor-2',
              }
            }
            return {
              items: [
                {
                  id: 'ev-7',
                  title: 'Calendar Event 7 Updated',
                  starts_at: '2099-06-16T10:00:00Z',
                  ends_at: '2099-06-16T11:00:00Z',
                  document_id: null,
                  task_ids: [],
                },
                {
                  id: 'ev-8',
                  title: 'Calendar Page2 Event 8',
                  starts_at: '2099-06-17T10:00:00Z',
                  ends_at: '2099-06-17T11:00:00Z',
                  document_id: null,
                  task_ids: [],
                },
              ],
              next: null,
            }
          },
        },
        TEST_SERVER,
      ),
    )

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok' })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: { board, tasks: activeTasks },
    })

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: {},
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      docLoadDebounceMs: 0,
      input,
      output,
      signalTarget,
      eventStreamOptions: {
        fallbackPollMs: 15,
        maxFallbackPolls: 3,
      },
    })

    // 1. Wait for live board.updated refresh -> must send include_completed=false and never touch Done
    await new Promise((r) => setTimeout(r, 80))
    const liveRefreshes = taskRequests.filter((r) => r.stage === null)
    expect(liveRefreshes.length).toBeGreaterThanOrEqual(1)
    expect(liveRefreshes.every((r) => r.includeCompleted === 'false')).toBe(true)
    expect(taskRequests.filter((r) => r.stage === 'Done')).toHaveLength(0)

    // 2. Open Task detail on ENG-1 -> loads page 1 of history, scroll down -> loads page 2 via cursor
    input.write('\r')
    await new Promise((r) => setTimeout(r, 40))
    expect(readTaskRequests).toEqual([{ taskId: 't-active-1', cursor: null }])

    // Page down inside task detail to view page 1 history & trigger history page 2
    input.write('\u001b[6~')
    await new Promise((r) => setTimeout(r, 40))
    expect(stripAnsi(output.allText())).toContain('History')
    input.write('\u001b[6~')
    await new Promise((r) => setTimeout(r, 60))
    expect(readTaskRequests).toEqual([
      { taskId: 't-active-1', cursor: null },
      { taskId: 't-active-1', cursor: 'hist-cursor-2' },
    ])
    input.write('\u001b[6~')
    await new Promise((r) => setTimeout(r, 40))
    expect(stripAnsi(output.allText())).toContain('History page 2 entry 15')

    // Close detail pane
    input.write('\u001b')
    await new Promise((r) => setTimeout(r, 20))

    // 3. Switch to Done tab (All -> Ready -> In progress -> Done) -> fetches page 1 immediately
    input.write('lll')
    await new Promise((r) => setTimeout(r, 50))
    expect(taskRequests.filter((r) => r.stage === 'Done' && r.cursor === null)).toHaveLength(1)
    expect(stripAnsi(output.allText())).toContain('Done item 1 v1')

    // Scroll to bottom (G) -> triggers done-cursor-2 (attempt 1 fails -> non-destructive retry hint)
    input.write('G')
    await new Promise((r) => setTimeout(r, 50))
    expect(donePage2Attempts).toBe(1)
    expect(stripAnsi(output.allText())).toContain('Failed to load more')

    // Retry via rapid scroll burst (j, j, j) -> single-flight guard fires only 1 in-flight request!
    input.write('jjj')
    await new Promise((r) => setTimeout(r, 40))
    expect(donePage2CallsWhilePending).toBe(1)
    expect(stripAnsi(output.allText())).toContain('Loading more…')

    // Release page 2 -> appends Done item 9 and updates Done item 8 v2 without duplicate
    releaseDonePage2Holder.resolve?.()
    await new Promise((r) => setTimeout(r, 50))
    const afterDonePage2 = stripAnsi(output.allText())
    expect(afterDonePage2).toContain('Done item 9')
    expect(afterDonePage2).toContain('Done item 8 v2')

    // 4. Switch to Docs (2), run `/` search -> renders page 1 immediately, scroll near bottom -> appends page 2
    input.write('2')
    await new Promise((r) => setTimeout(r, 50))
    input.write('/arch\r')
    await new Promise((r) => setTimeout(r, 60))
    expect(docsSearchRequests).toEqual([{ q: 'arch', cursor: null }])
    expect(stripAnsi(output.allText())).toContain('Search Result 1')

    // Scroll to bottom of search results (G) -> fetches search-cursor-2
    input.write('G')
    await new Promise((r) => setTimeout(r, 60))
    expect(docsSearchRequests).toEqual([
      { q: 'arch', cursor: null },
      { q: 'arch', cursor: 'search-cursor-2' },
    ])
    expect(stripAnsi(output.allText())).toContain('Search Result Page2 Item8')

    // 5. Switch to Calendar (3) -> fetches page 1 immediately via listEventsPage, scroll near bottom -> appends page 2
    input.write('3')
    await new Promise((r) => setTimeout(r, 60))
    expect(eventRequests).toEqual([{ cursor: null }])
    expect(stripAnsi(output.allText())).toContain('Calendar Event 1')

    input.write('G')
    await new Promise((r) => setTimeout(r, 60))
    expect(eventRequests).toEqual([{ cursor: null }, { cursor: 'cal-cursor-2' }])
    // Selection stays pinned on event 7 (deduped in-place to "Updated"), then j moves to event 8
    expect(stripAnsi(output.allText())).toContain('Calendar Event 7 Updated')
    input.write('j')
    await new Promise((r) => setTimeout(r, 40))
    expect(stripAnsi(output.allText())).toContain('Calendar Page2 Event 8')

    // Quit cleanly
    input.write('q')
    await sessionPromise
  })

  it('displays server stage_counts on frame 1, isolates Done from All after visiting Done, and toggles Done via d with shared cache & infinite scroll (ENG-260)', async () => {
    const tmpDir = makeTempDir()
    const repoDir = join(tmpDir, 'repo')
    const configDir = join(tmpDir, 'config')
    mkdirSync(repoDir, { recursive: true })
    mkdirSync(configDir, { recursive: true })

    const board = {
      id: 'b-260',
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer', 'reviewer'],
      stage_order: ['Backlog', 'Ready', 'In progress', 'Done'],
      statuses: {
        Backlog: { kind: 'waiting', role: null },
        Ready: { kind: 'claimable', role: null },
        'In progress': { kind: 'working', role: null },
        Done: { kind: 'completed', role: null },
      },
    }

    const activeTasks = [
      {
        id: 't-act-1',
        key: 'ENG-261',
        title: 'First active task',
        status: 'Ready',
        role: 'developer',
        assignee_kind: 'role',
        blockers: [],
        prerequisites: [],
      },
      {
        id: 't-act-2',
        key: 'ENG-262',
        title: 'Second active task',
        status: 'In progress',
        role: 'developer',
        assignee_kind: 'role',
        blockers: [],
        prerequisites: [],
      },
    ]

    const donePage1 = Array.from({ length: 6 }, (_, i) => ({
      id: `t-done-${String(i + 1)}`,
      key: `ENG-${String(250 - i)}`,
      title: `Completed item ${String(i + 1)}`,
      status: 'Done',
      role: 'reviewer',
      assignee_kind: 'role',
      blockers: [],
      prerequisites: [],
    }))

    const donePage2 = [
      {
        id: 't-done-7',
        key: 'ENG-244',
        title: 'Completed item 7 from page 2',
        status: 'Done',
        role: 'reviewer',
        assignee_kind: 'role',
        blockers: [],
        prerequisites: [],
      },
    ]

    const stageCounts = { Backlog: 0, Ready: 1, 'In progress': 1, Done: 250 }
    const requestedDoneCursors: Array<string | null> = []

    server.use(
      http.get(`${TEST_SERVER}/api/v1/projects/p-1/tasks`, ({ request }) => {
        const url = new URL(request.url)
        const stage = url.searchParams.get('stage')
        const cursor = url.searchParams.get('cursor')
        if (stage === 'Done') {
          requestedDoneCursors.push(cursor)
          if (!cursor) {
            return HttpResponse.json({
              board,
              items: donePage1,
              next: 'done-p2',
              total: 250,
              stage_counts: stageCounts,
            })
          }
          if (cursor === 'done-p2') {
            return HttpResponse.json({
              board,
              items: donePage2,
              next: null,
              total: 250,
              stage_counts: stageCounts,
            })
          }
        }
        return HttpResponse.json({
          board,
          items: activeTasks,
          next: null,
          total: activeTasks.length,
          stage_counts: stageCounts,
        })
      }),
      http.post(`${TEST_SERVER}/mcp`, () => {
        return new HttpResponse(null, { status: 405 })
      }),
    )

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok' })
    const initialSnapshot = await client.listTasks('p-1', 'b-260', { includeCompleted: false })
    expect(initialSnapshot.stage_counts).toEqual(stageCounts)

    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-260',
      snapshot: initialSnapshot,
    })

    const input = new MockTtyInput()
    const output = new MockTtyOutput(120, 36)
    const signalTarget = new EventEmitter()

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-260',
      cwd: repoDir,
      configDir,
      env: {},
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      signalTarget,
    })

    await new Promise((r) => setTimeout(r, 40))

    // 1. Frame 1 shows All 2 and Done 250 with d show done hint
    const frame1Plain = stripAnsi(output.allText())
    expect(frame1Plain).toContain('All 2')
    expect(frame1Plain).toContain('Done 250')
    expect(frame1Plain).toContain('d show done')

    // 2. Visit Done tab (Shift+Tab wraps from All -> Done) -> fetches Done page 1
    input.write('\u001b[Z')
    await new Promise((r) => setTimeout(r, 60))
    expect(requestedDoneCursors).toEqual([null])

    // 3. Return to All tab (Tab wraps Done -> All) -> Done tasks must NOT leak into All
    const preBackToAll = output.allText().length
    input.write('\t')
    await new Promise((r) => setTimeout(r, 40))
    const backToAllPlain = stripAnsi(output.allText().slice(preBackToAll))
    expect(backToAllPlain).toContain('All 2')
    expect(backToAllPlain).not.toContain('ENG-250')

    // 4. Press 'd' on All -> reuses shared Done cache (no duplicate page-1 fetch!), shows All 252 + Done · 250
    const preToggleOn = output.allText().length
    input.write('d')
    await new Promise((r) => setTimeout(r, 50))
    expect(requestedDoneCursors).toEqual([null])
    const toggleOnPlain = stripAnsi(output.allText().slice(preToggleOn))
    expect(toggleOnPlain).toContain('All 252')
    expect(toggleOnPlain).toContain('d hide done')
    expect(toggleOnPlain).toContain('Done · 250')
    expect(toggleOnPlain).toContain('ENG-250')

    // 5. Press 'G' to jump near bottom -> infinite-scrolls Done page 2 seamlessly in All
    const preScroll = output.allText().length
    input.write('G')
    await new Promise((r) => setTimeout(r, 60))
    expect(requestedDoneCursors).toEqual([null, 'done-p2'])
    const scrollPlain = stripAnsi(output.allText().slice(preScroll))
    expect(scrollPlain).toContain('ENG-244')

    // 6. Press 'd' again -> hides Done tasks and returns to All 2
    const preToggleOff = output.allText().length
    input.write('d')
    await new Promise((r) => setTimeout(r, 40))
    const toggleOffPlain = stripAnsi(output.allText().slice(preToggleOff))
    expect(toggleOffPlain).toContain('All 2')
    expect(toggleOffPlain).toContain('d show done')

    input.write('q')
    await sessionPromise
  })

  it('auto-detects light theme via OSC 11 probe and toggles theme live with t', async () => {
    const configDir = makeTempDir()
    const repoDir = makeTempDir()
    const input = new MockTtyInput()
    const output = new MockTtyOutput(90, 24)
    const origWrite = output.write.bind(output)
    let respondedToOsc11 = false
    output.write = ((chunk: string | Uint8Array) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      if (!respondedToOsc11 && text.includes(OSC_11_QUERY)) {
        respondedToOsc11 = true
        setTimeout(() => {
          input.emit('data', Buffer.from('\u001b]11;rgb:f6f6/f3f3/ecec\u0007'))
        }, 1)
      }
      return origWrite(chunk)
    }) as typeof output.write

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          result: { events: [], cursor: 'c-1', hasMore: false },
        })
      }),
    )

    const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
    })

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: { COLORTERM: 'truecolor' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      theme: 'auto',
      osc11TimeoutMs: 50,
      input,
      output,
      signalTarget: new EventEmitter(),
    })

    await new Promise((r) => setTimeout(r, 40))
    expect(respondedToOsc11).toBe(true)
    // Light theme tokens rendered after OSC 11 probe
    expect(output.allText()).toContain(`38;2;${TUI_THEME_TOKENS.light.orange.rgb}m`)

    // Press 't' to toggle to dark theme live
    const preToggle = output.allText().length
    input.write('t')
    await new Promise((r) => setTimeout(r, 30))
    const afterToggle = output.allText().slice(preToggle)
    expect(afterToggle).toContain(`38;2;${TUI_THEME_TOKENS.dark.orange.rgb}m`)
    expect(stripAnsi(afterToggle)).toContain('Switched theme to dark.')

    input.write('q')
    await sessionPromise
  })

  it('passes include_completed=true when toggling d in All so Done rows render (not only tab counts), and eliminates Docs initial empty-state flash (ENG-276)', async () => {
    const configDir = makeTempDir()
    const repoDir = makeTempDir()
    const input = new MockTtyInput()
    const output = new MockTtyOutput(120, 36)

    const boardWithDone = {
      id: 'b-1',
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer', 'reviewer'],
      stage_order: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'],
      statuses: {
        Backlog: { kind: 'waiting' as const, role: null },
        Ready: { kind: 'claimable' as const, role: null },
        'In progress': { kind: 'working' as const, role: null },
        'In review': { kind: 'claimable' as const, role: null },
        Done: { kind: 'completed' as const, role: null },
      },
    }

    const activeTasks = [
      {
        id: 't-act-1',
        key: 'ENG-101',
        title: 'Verify plugin integration',
        status: 'Ready',
        role: 'developer',
        assignee_kind: 'role' as const,
        blockers: [],
        prerequisites: [],
      },
      {
        id: 't-act-2',
        key: 'ENG-102',
        title: 'Approve release checklist',
        status: 'In review',
        role: null,
        assignee_kind: 'human' as const,
        assignee_handle: 'victor',
        blockers: [],
        prerequisites: [],
      },
    ]
    const doneTasks = [
      {
        id: 't-done-1',
        key: 'ENG-99',
        title: 'Ship v0.33.0 release',
        status: 'Done',
        role: 'developer',
        assignee_kind: 'role' as const,
        blockers: [],
        prerequisites: [],
      },
      {
        id: 't-done-2',
        key: 'ENG-98',
        title: 'Harden OAuth callback',
        status: 'Done',
        role: 'developer',
        assignee_kind: 'role' as const,
        blockers: [],
        prerequisites: [],
      },
    ]
    const stageCounts = {
      Backlog: 0,
      Ready: 1,
      'In progress': 0,
      'In review': 1,
      Done: 2,
    }

    const receivedTaskQueries: Array<{ stage: string | null; includeCompleted: string | null }> = []
    let resolvePagesLoad!: () => void
    const pagesGate = new Promise<void>((done) => {
      resolvePagesLoad = done
    })

    server.use(
      http.get(`${TEST_SERVER}/api/v1/projects/p-1/tasks`, ({ request }) => {
        const url = new URL(request.url)
        const stage = url.searchParams.get('stage')
        const includeCompleted = url.searchParams.get('include_completed')
        receivedTaskQueries.push({ stage, includeCompleted })

        // Enforce include_completed=true strictly (matching FakeBoard / backend semantics)
        const includeDone = includeCompleted === 'true'
        const pool = includeDone ? [...activeTasks, ...doneTasks] : activeTasks
        const items = stage ? pool.filter((t) => t.status === stage) : pool
        return HttpResponse.json({
          board: boardWithDone,
          items,
          next: null,
          total: items.length,
          stage_counts: stageCounts,
        })
      }),
      http.get(`${TEST_SERVER}/api/v1/projects/p-1/pages`, async () => {
        await pagesGate
        return HttpResponse.json({
          items: [
            {
              id: 'doc-1',
              title: 'Architecture Overview',
              parent_id: null,
              position: 0,
              archive_root_id: null,
              location: 'root:0',
            },
          ],
          next: null,
        })
      }),
      http.get(`${TEST_SERVER}/api/v1/projects/p-1/documents/doc-1`, () =>
        HttpResponse.json({
          id: 'doc-1',
          title: 'Architecture Overview',
          parent_id: null,
          archive_root_id: null,
          position: 0,
          revision: 1,
          markdown: '# Architecture Overview\n\nReal-time coordination.',
        }),
      ),
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          result: { events: [], cursor: 'c-276', hasMore: false },
        })
      }),
    )

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok' })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: {
        board: boardWithDone,
        tasks: activeTasks,
        stage_counts: stageCounts,
      },
    })

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: { COLORTERM: 'truecolor' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      docLoadDebounceMs: 0,
      input,
      output,
      signalTarget: new EventEmitter(),
    })

    await new Promise((r) => setTimeout(r, 30))

    // 1. Press 'd' on All -> must send stage=Done&include_completed=true and render Done rows + 1/4 header
    const preDoneIdx = output.allText().length
    input.write('d')
    await new Promise((r) => setTimeout(r, 60))

    expect(receivedTaskQueries).toContainEqual({ stage: 'Done', includeCompleted: 'true' })
    const afterDonePlain = stripAnsi(output.allText().slice(preDoneIdx))
    expect(afterDonePlain).toContain('All · 1/4')
    expect(afterDonePlain).toContain('d hide done')
    expect(afterDonePlain).toContain('Done · 2')
    expect(afterDonePlain).toContain('ENG-99')
    expect(afterDonePlain).toContain('ENG-98')

    // 2. Press '2' to open Docs while listPages is still pending -> must NEVER flash "No documents yet"
    const preDocsIdx = output.allText().length
    input.write('2')
    await new Promise((r) => setTimeout(r, 30))

    const whileLoadingPlain = stripAnsi(output.allText().slice(preDocsIdx))
    expect(whileLoadingPlain).toContain('Loading pages…')
    expect(whileLoadingPlain).not.toContain('No documents yet')
    expect(whileLoadingPlain).not.toContain('No documents in this project yet')

    // 3. Resolve listPages -> Architecture Overview renders cleanly
    const preLoadedIdx = output.allText().length
    resolvePagesLoad()
    await new Promise((r) => setTimeout(r, 60))

    const afterLoadedPlain = stripAnsi(output.allText().slice(preLoadedIdx))
    expect(afterLoadedPlain).toContain('Architecture Overview')
    expect(afterLoadedPlain).not.toContain('No documents yet')

    input.write('q')
    await sessionPromise
  })

  it('runs native in-TUI Runner Setup in a real PTY for --configure-runner, R (unconfigured), and C with live resize and zero scrollback teardown', async () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
    const binaryPath = join(repoRoot, 'dist/supersonic')
    execFileSync(
      'bun',
      ['build', 'packages/cli/src/index.ts', '--compile', '--outfile', binaryPath],
      { cwd: repoRoot, stdio: 'pipe' },
    )

    const homeDir = makeTempDir()
    const configDir = join(homeDir, '.config', 'supersonic')
    const cacheDir = join(homeDir, '.cache', 'supersonic')
    const binDir = join(homeDir, 'bin')
    const workspaceDir = makeTempDir()
    mkdirSync(configDir, { recursive: true })
    mkdirSync(cacheDir, { recursive: true })
    mkdirSync(binDir, { recursive: true })

    // Create deterministic fake executable 'agy' on isolated PATH
    const agyStub = join(binDir, 'agy')
    writeFileSync(agyStub, '#!/bin/sh\nexit 0\n', { mode: 0o755 })

    const projectId = '11111111-1111-4111-8111-111111111111'
    const boardId = '22222222-2222-4222-8222-222222222222'
    const ptyBoard: BoardSnapshot['board'] = {
      id: boardId,
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer', 'reviewer'],
      stage_order: ['Ready', 'In progress', 'In review', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: 'developer' },
        'In progress': { kind: 'working', role: null },
        'In review': { kind: 'claimable', role: 'reviewer' },
        Done: { kind: 'completed', role: null },
      },
    }

    const mockHttpServer = createServer((req, res) => {
      if (req.method === 'GET' && req.url?.startsWith('/api/v1/')) {
        const url = new URL(req.url, 'http://127.0.0.1')
        res.writeHead(200, { 'content-type': 'application/json' })
        if (url.pathname === '/api/v1/projects') {
          res.end(JSON.stringify({ projects: [{ id: projectId, name: 'PTY Demo' }] }))
          return
        }
        if (url.pathname === `/api/v1/projects/${projectId}/boards`) {
          res.end(JSON.stringify({ boards: [ptyBoard] }))
          return
        }
        if (url.pathname === `/api/v1/projects/${projectId}/tasks`) {
          res.end(JSON.stringify({ board: ptyBoard, items: [], next: null, total: 0 }))
          return
        }
        res.end(JSON.stringify({ items: [], next: null }))
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let body: { id?: unknown; method?: string } = {}
        try {
          const parsed = McpJsonRpcBodySchema.safeParse(JSON.parse(raw))
          if (parsed.success) {
            body = parsed.data
          }
        } catch {
          // ignore
        }
        if (body.method === 'events/stream') {
          res.writeHead(501, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'fallback' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { events: [], cursor: 'c-pty-1', hasMore: false },
          }),
        )
      })
    })

    await new Promise<void>((resolveListen) => {
      mockHttpServer.listen(0, '127.0.0.1', () => resolveListen())
    })

    try {
      const addr = mockHttpServer.address()
      if (!addr || typeof addr === 'string') {
        throw new Error('Failed to bind local mock HTTP server')
      }
      const serverUrl = `http://127.0.0.1:${String(addr.port)}`
      saveProjectConfig(workspaceDir, { project_id: projectId, board_id: boardId })
      saveCredential(
        {
          kind: 'api_key',
          server_url: serverUrl,
          access_token: 'ss_test_pty_runner_setup',
          token_type: 'Bearer',
          created_at: new Date().toISOString(),
        },
        configDir,
      )

      const runPtyDriver = async (args: string[], stepsJson: string): Promise<string> => {
        const py = `
import fcntl, json, os, pty, re, select, signal, struct, subprocess, sys, termios, time

ANSI_RE = re.compile(r'\\x1b\\[[0-9;?]*[ -/]*[@-~]|\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)')

master, slave = pty.openpty()
def set_size(rows, cols):
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))

set_size(36, 120)
proc = subprocess.Popen(
    sys.argv[1:],
    stdin=slave,
    stdout=slave,
    stderr=slave,
    cwd=os.environ['PTY_CWD'],
    close_fds=True,
    start_new_session=True,
)
os.close(slave)

chunks = []
def drain(duration):
    deadline = time.time() + duration
    while time.time() < deadline:
        r, _, _ = select.select([master], [], [], max(0.01, deadline - time.time()))
        if not r:
            continue
        try:
            data = os.read(master, 8192)
            if not data:
                break
            chunks.append(data)
        except OSError:
            break

def drain_until(token, timeout):
    deadline = time.time() + timeout
    while time.time() < deadline:
        plain = ANSI_RE.sub('', b''.join(chunks).decode('utf-8', 'ignore'))
        if token in plain:
            return
        r, _, _ = select.select([master], [], [], min(0.05, max(0.01, deadline - time.time())))
        if not r:
            continue
        try:
            data = os.read(master, 8192)
            if not data:
                break
            chunks.append(data)
        except OSError:
            break

steps = json.loads(os.environ['PTY_STEPS'])
for step in steps:
    if 'waitFor' in step:
        drain_until(step['waitFor'], step.get('timeout', 4.0))
    elif 'wait' in step:
        drain(step['wait'])
    elif 'resize' in step:
        rows, cols = step['resize']
        set_size(rows, cols)
        try:
            os.killpg(proc.pid, signal.SIGWINCH)
        except OSError:
            pass
    elif 'send' in step:
        os.write(master, step['send'].encode('utf-8'))

drain(0.35)
try:
    proc.wait(timeout=3)
except subprocess.TimeoutExpired:
    proc.terminate()
    proc.wait(timeout=2)
os.close(master)
sys.stdout.buffer.write(b''.join(chunks))
`
        return await new Promise<string>((resolveOut, rejectOut) => {
          const child = spawn('python3', ['-c', py, binaryPath, ...args], {
            env: {
              ...process.env,
              HOME: homeDir,
              XDG_CONFIG_HOME: join(homeDir, '.config'),
              XDG_CACHE_HOME: join(homeDir, '.cache'),
              SUPERSONIC_CACHE_DIR: cacheDir,
              SUPERSONIC_NO_AUTO_UPDATE: '1',
              PATH: `${binDir}:/usr/bin:/bin`,
              TERM: 'xterm-256color',
              COLORTERM: 'truecolor',
              PTY_CWD: workspaceDir,
              PTY_STEPS: stepsJson,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          const out: Buffer[] = []
          const err: Buffer[] = []
          child.stdout.on('data', (d: Buffer) => out.push(d))
          child.stderr.on('data', (d: Buffer) => err.push(d))
          child.on('error', rejectOut)
          child.on('close', (code) => {
            if (code !== 0) {
              rejectOut(
                new Error(
                  `PTY driver failed (${String(code)}): ${Buffer.concat(err).toString('utf8')}`,
                ),
              )
              return
            }
            resolveOut(Buffer.concat(out).toString('utf8'))
          })
        })
      }

      // Scenario A: `supersonic tui --configure-runner` with live resize 120x36 -> 52x24 -> 42x24, explicit enable, and `s` save
      const outConfigure = await runPtyDriver(
        ['tui', '--configure-runner', '--theme', 'dark'],
        JSON.stringify([
          { waitFor: 'Runner Setup', timeout: 5.0 },
          { wait: 0.08 },
          { send: ' ' }, // enable board
          { wait: 0.08 },
          { send: 'j' }, // row 0 (developer)
          { wait: 0.08 },
          { send: ' ' }, // enable developer
          { wait: 0.08 },
          { send: 'j' }, // row 1 (reviewer)
          { wait: 0.08 },
          { send: ' ' }, // enable reviewer
          { wait: 0.08 },
          { resize: [24, 52] },
          { wait: 0.2 },
          { resize: [24, 42] },
          { wait: 0.2 },
          { send: 's' },
          { wait: 0.25 },
          { send: 'q' },
        ]),
      )

      const plainConfigure = stripAnsi(outConfigure)
      expect(plainConfigure).toContain('Runner Setup')
      expect(plainConfigure).toContain('Detected:')
      expect(plainConfigure).toContain('antigravity')
      expect(plainConfigure).toContain('Agent:')
      expect(plainConfigure).toContain('Slots:')
      expect(plainConfigure).not.toContain('Supersonic Runner Setup')
      // Alt-screen entered once and left once on final quit (never torn down mid-session)
      expect(outConfigure.split(ENTER_ALT_SCREEN).length - 1).toBe(1)
      expect(outConfigure.split(LEAVE_ALT_SCREEN).length - 1).toBe(1)
      expect(resolveBoardRunnerRoles(loadWorkspaceConfig(workspaceDir).config, boardId)).toEqual({
        developer: { agent: 'antigravity', max_concurrency: 1, worktree: true },
        reviewer: { agent: 'antigravity', max_concurrency: 1, worktree: true },
      })

      // Scenario B: remove config.local.json, launch `supersonic tui`, press `R` (unconfigured -> nothing auto-enabled + notice) -> Esc -> `C` -> enable board & role -> Enter (Save & Start)
      rmSync(join(workspaceDir, '.supersonic', 'config.local.json'), { force: true })
      const outKeys = await runPtyDriver(
        ['tui', '--theme', 'light'],
        JSON.stringify([
          { waitFor: 'Engineering', timeout: 5.0 },
          { wait: 0.08 },
          { send: 'R' },
          { waitFor: 'No boards enabled yet', timeout: 4.0 },
          { wait: 0.08 },
          { send: '\u001b' },
          { wait: 0.2 },
          { send: 'C' },
          { wait: 0.25 },
          { send: ' ' }, // enable board
          { wait: 0.08 },
          { send: 'j' }, // developer
          { wait: 0.08 },
          { send: ' ' }, // enable developer
          { wait: 0.08 },
          { send: '\r' },
          { wait: 0.3 },
          { send: 'q' },
        ]),
      )
      const plainKeys = stripAnsi(outKeys)
      expect(plainKeys).toContain('Runner Setup')
      expect(plainKeys).toContain('No boards enabled yet')
      expect(plainKeys).toContain('Runner setup cancelled.')
      expect(plainKeys).toContain('Runner:ON')
      expect(plainKeys).not.toContain('Supersonic Runner Setup')
      expect(outKeys.split(ENTER_ALT_SCREEN).length - 1).toBe(1)
      expect(outKeys.split(LEAVE_ALT_SCREEN).length - 1).toBe(1)
    } finally {
      await new Promise<void>((resolveClose) => mockHttpServer.close(() => resolveClose()))
    }
  }, 20_000)

  it('rehydrates live & exited detached worker manifests on TUI reopen, supports log/stop/takeover, and flags manual x exit-0 unclaimed runs as Needs attention (ENG-298)', async () => {
    const repoDir = makeTempDir()
    const configDir = makeTempDir()
    const runsDir = join(repoDir, '.supersonic', 'runs')
    mkdirSync(runsDir, { recursive: true })
    const wtAlive = join(repoDir, '.supersonic', 'worktrees', 'ENG-501')
    const wtExited = join(repoDir, '.supersonic', 'worktrees', 'ENG-502')
    const wtManual = join(repoDir, '.supersonic', 'worktrees', 'ENG-503')
    mkdirSync(wtAlive, { recursive: true })
    mkdirSync(wtExited, { recursive: true })
    mkdirSync(wtManual, { recursive: true })

    const aliveLog = buildWorkerLogPath(repoDir, 'ENG-501', 'run-alive-501')
    writeFileSync(aliveLog, 'alive worker line 1\nalive worker line 2\n', 'utf8')
    writeWorkerRunManifest(repoDir, {
      runId: 'run-alive-501',
      pid: 88501,
      taskId: 't-501',
      taskKey: 'ENG-501',
      role: 'developer',
      agent: 'claude-code',
      worktreePath: wtAlive,
      logPath: aliveLog,
      startedAt: Date.now() - 30_000,
      endedAt: null,
      exitCode: null,
      status: 'running',
      launchMode: 'runner',
      summary: null,
      projectId: 'p-1',
      boardId: 'b-1',
      preLaunchStatus: 'Ready',
      preLaunchCheckpoint: null,
    })

    const exitedLog = buildWorkerLogPath(repoDir, 'ENG-502', 'run-exited-502')
    writeFileSync(exitedLog, 'finished worker output line\n', 'utf8')
    writeWorkerRunManifest(repoDir, {
      runId: 'run-exited-502',
      pid: 88502,
      taskId: 't-502',
      taskKey: 'ENG-502',
      role: 'developer',
      agent: 'codex',
      worktreePath: wtExited,
      logPath: exitedLog,
      startedAt: Date.now() - 60_000,
      endedAt: null,
      exitCode: null,
      status: 'running',
      launchMode: 'manual',
      summary: null,
      projectId: 'p-1',
      boardId: 'b-1',
      preLaunchStatus: 'Ready',
      preLaunchCheckpoint: null,
    })

    const snapshot: BoardSnapshot = {
      board: {
        id: 'b-1',
        key: 'ENG',
        name: 'Engineering',
        stage_order: ['Ready', 'In progress', 'In review', 'Done'],
        statuses: {
          Ready: { kind: 'claimable', role: null },
          'In progress': { kind: 'working', role: null },
          'In review': { kind: 'claimable', role: 'reviewer' },
          Done: { kind: 'completed', role: null },
        },
        roles: ['developer', 'reviewer'],
      },
      tasks: [
        {
          id: 't-503',
          key: 'ENG-503',
          title: 'Unclaimed manual exit test',
          status: 'Ready',
          role: 'developer',
          assignee_kind: 'role',
          claimable: true,
          leased: false,
          lease_run: null,
          checkpoint: null,
          blockers: [],
          prerequisites: [],
        },
        {
          id: 't-501',
          key: 'ENG-501',
          title: 'Still running detached task',
          status: 'In progress',
          role: 'developer',
          assignee_kind: 'role',
          claimable: false,
          leased: true,
          lease_run: 'run-alive-501',
          checkpoint: null,
          blockers: [],
          prerequisites: [],
        },
        {
          id: 't-502',
          key: 'ENG-502',
          title: 'Exited while closed task',
          status: 'In review',
          role: 'reviewer',
          assignee_kind: 'role',
          claimable: true,
          leased: false,
          lease_run: null,
          checkpoint: 'PR opened',
          blockers: [],
          prerequisites: [],
        },
      ],
    }

    server.use(
      ...createRestHandlers(
        {
          listTasks: () => snapshot,
          readTask: (_projectId, taskId) => {
            const found = snapshot.tasks.find((t) => t.id === taskId) ?? snapshot.tasks[0]!
            return { task: found, board: snapshot.board }
          },
        },
        TEST_SERVER,
      ),
      http.post(TEST_MCP, async () =>
        HttpResponse.json({
          jsonrpc: '2.0',
          id: 1,
          result: { events: [], cursor: 'c-298', hasMore: false },
        }),
      ),
    )

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok' })
    const alivePids = new Set<number>([88501])
    const killSignals: Array<{ pid: number; signal: NodeJS.Signals | number | undefined }> = []

    const input = new MockTtyInput()
    const output = new MockTtyOutput(120, 32)
    const signalTarget = new EventEmitter()

    const spawnedManualChildren: FakeBackgroundChild[] = []
    const customSpawner = (spec: AgentLaunchSpec) => {
      const logPath = buildWorkerLogPath(
        repoDir,
        spec.env['SUPERSONIC_TASK_KEY'] ?? 'ENG-503',
        spec.env['SUPERSONIC_RUN_ID'] ?? 'run-503',
      )
      mkdirSync(dirname(logPath), { recursive: true })
      writeFileSync(logPath, 'manual worker silent exit log line\n', 'utf8')
      const child = new FakeBackgroundChild(88503)
      spawnedManualChildren.push(child)
      return {
        pid: child.pid,
        target: { host: 'headless' as const, target: logPath, logPath, pid: child.pid },
        waitForExit: () =>
          new Promise<{ exitCode: number | null; signal?: string | null }>((resolveExit) => {
            child.once('exit', (code, sig) => resolveExit({ exitCode: code, signal: sig }))
          }),
      }
    }

    const worktreeProvider: WorktreeProvider = {
      ensureWorktree: async () => ({
        path: wtManual,
        branch: 'supersonic/eng-503',
        created: false,
        inPlace: false,
        bootstrapped: false,
      }),
      isClean: async () => true,
      removeWorktree: async () => ({ removed: false, reason: 'in_place' }),
    }

    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot,
      initialView: 'workers',
    })

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: {},
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      spawner: customSpawner,
      worktreeProvider,
      workerOutputRefreshMs: 50,
      rehydratedPollMs: 50,
      killProcess: (pid, sig) => {
        if (sig === 0) {
          if (!alivePids.has(pid)) {
            throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
          }
          return
        }
        killSignals.push({ pid, signal: sig })
        alivePids.delete(pid)
      },
      signalTarget,
    })

    await new Promise((r) => setTimeout(r, 40))

    // 1. Rehydrated alive worker (ENG-501) is in Active Workers; exited worker (ENG-502) transitioned to Recently finished
    const initialPlain = stripAnsi(output.allText())
    expect(initialPlain).toContain('ENG-501')
    expect(initialPlain).not.toContain('No active workers')
    expect(initialPlain).toContain('Recently finished')
    expect(initialPlain).toContain('ENG-502')
    expect(readWorkerRunManifest(manifestPathForLogPath(exitedLog))?.status).toBe('completed')

    // 2. View live log of rehydrated worker (Enter), then Esc, then navigate to Recently finished ENG-502 and press `l`
    input.write('\r')
    await new Promise((r) => setTimeout(r, 80))
    expect(stripAnsi(output.allText())).toContain('alive worker line 2')

    input.write('\u001b')
    await new Promise((r) => setTimeout(r, 30))
    input.write('j')
    await new Promise((r) => setTimeout(r, 20))
    input.write('l')
    await new Promise((r) => setTimeout(r, 80))
    expect(stripAnsi(output.allText())).toContain('finished worker output line')

    // 3. Close log, select ENG-501 (top), stop it via s -> y -> transitions manifest to stopped
    input.write('\u001b')
    await new Promise((r) => setTimeout(r, 20))
    input.write('k')
    await new Promise((r) => setTimeout(r, 20))
    input.write('s')
    await new Promise((r) => setTimeout(r, 20))
    input.write('y')
    await new Promise((r) => setTimeout(r, 40))
    expect(killSignals).toContainEqual({
      pid: process.platform === 'win32' ? 88501 : -88501,
      signal: 'SIGTERM',
    })
    expect(readWorkerRunManifest(manifestPathForLogPath(aliveLog))?.status).toBe('stopped')

    // 4. Switch to Board (1), manually launch ENG-503 with `x`, then exit with code 0 while task remains untouched in Ready
    input.write('1')
    await new Promise((r) => setTimeout(r, 30))
    input.write('x')
    await new Promise((r) => setTimeout(r, 60))
    expect(spawnedManualChildren).toHaveLength(1)

    const preExitLen = output.allText().length
    spawnedManualChildren[0]!.emit('exit', 0, null)
    await new Promise((r) => setTimeout(r, 80))

    const postExitPlain = stripAnsi(output.allText().slice(preExitLen))
    expect(postExitPlain).toContain('needs attention')
    expect(postExitPlain).not.toContain('Worker finished for ENG-503')

    const manifests = listWorkerRunManifests(repoDir, { projectId: 'p-1', boardId: 'b-1' })
    const manualManifest = manifests.find((m) => m.manifest.taskKey === 'ENG-503')?.manifest
    expect(manualManifest?.status).toBe('needs_attention')
    expect(manualManifest?.exitCode).toBe(0)
    expect(manualManifest?.launchMode).toBe('manual')

    // Switch back to Workers (4) and open ENG-503 log from Recently finished via Enter
    input.write('4')
    await new Promise((r) => setTimeout(r, 30))
    const workersPlain = stripAnsi(output.allText().slice(preExitLen))
    expect(workersPlain).toContain('Recently finished')
    expect(workersPlain).toContain('ENG-503')
    expect(workersPlain).toContain('Needs attention')

    input.write('\r')
    await new Promise((r) => setTimeout(r, 80))
    expect(stripAnsi(output.allText().slice(preExitLen))).toContain(
      'manual worker silent exit log line',
    )

    input.write('q')
    await sessionPromise
  })

  it('keeps Runner OFF (R:OFF) with zero zombie dispatches when an in-flight worker hands off after toggling R off (ENG-314)', async () => {
    const configDir = makeTempDir()
    const repoDir = makeGitTempDir()
    const board = new FakeBoard({
      endpoint: TEST_MCP,
      projectId: 'p-1',
      boardId: 'b-1',
      roles: ['developer', 'reviewer'],
      tasks: [
        {
          id: 't-312',
          key: 'ENG-312',
          title: 'Active task when operator toggles Runner OFF',
          status: 'Ready',
          role: 'developer',
        },
        {
          id: 't-313',
          key: 'ENG-313',
          title: 'Queued task that must stay unclaimed while R:OFF',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    saveLocalConfig(repoDir, {
      runner: {
        cooldown_ms: 30_000,
        boards: {
          'b-1': {
            roles: {
              developer: { agent: 'codex', max_concurrency: 1, worktree: true },
              reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
            },
          },
        },
      },
    })

    const removedWorktrees: string[] = []
    const worktreeProvider: WorktreeProvider = {
      async ensureWorktree(opts) {
        return {
          path: join(repoDir, '.supersonic', 'worktrees', opts.taskKey),
          inPlace: false,
          created: true,
          bootstrapped: false,
        }
      },
      async isClean() {
        return true
      },
      async removeWorktree(wtPath) {
        removedWorktrees.push(wtPath)
        return { removed: true }
      },
    }

    const spawned: Array<{
      spec: AgentLaunchSpec
      exit: (code: number) => void
    }> = []

    const input = new MockTtyInput()
    const output = new MockTtyOutput(120, 32)
    const signalTarget = new EventEmitter()
    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok' })
    const workerClient = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
    const initialSnap = board.listTasks({ include_completed: false })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: {
        board: initialSnap.board,
        tasks: initialSnap.items,
        stage_counts: initialSnap.stage_counts,
      },
      initialView: 'workers',
    })

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: { NO_COLOR: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      autoStartRunner: true,
      input,
      output,
      worktreeProvider,
      spawner: (spec) => {
        let resolveExit!: (res: { exitCode: number | null; signal?: string | null }) => void
        const waitPromise = new Promise<{ exitCode: number | null; signal?: string | null }>(
          (res) => {
            resolveExit = res
          },
        )
        const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? 'task'
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? 'run'
        const logPath = buildWorkerLogPath(repoDir, taskKey, runId)
        spawned.push({
          spec,
          exit: (code) => resolveExit({ exitCode: code, signal: null }),
        })
        return {
          pid: 51_000 + spawned.length,
          target: { host: 'headless', target: logPath, logPath },
          waitForExit: () => waitPromise,
        }
      },
      eventStreamOptions: {
        reconnectMinMs: 10,
        reconnectMaxMs: 25,
        reconnectJitterRatio: 0,
      },
      signalTarget,
    })

    // 1. Wait for runner to dispatch ENG-312 (developer)
    const waitDeadline = Date.now() + 2_000
    while (spawned.length < 1 && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.spec.env['SUPERSONIC_TASK_KEY']).toBe('ENG-312')

    const runId = spawned[0]!.spec.env['SUPERSONIC_RUN_ID']!
    const claim = await workerClient.claimTask('p-1', 'b-1', 't-312', runId)
    expect(claim.outcome).toBe('claimed')

    // 2. Toggle Runner OFF with 'R' while ENG-312 is still running
    const beforeStopLen = output.allText().length
    input.write('R')
    await new Promise((r) => setTimeout(r, 40))
    const afterStopPlain = stripAnsi(output.allText().slice(beforeStopLen))
    expect(afterStopPlain).toContain('Autonomous queue runner stopped.')
    expect(afterStopPlain).toContain('Runner:OFF')

    // 3. In-flight ENG-312 hands off to reviewer and exits cleanly
    await workerClient.callTool('handoff', {
      project_id: 'p-1',
      board_id: 'b-1',
      task_id: 't-312',
      lease_id: claim.lease_id!,
      run_id: runId,
      status: 'In review',
      role: 'reviewer',
      checkpoint: 'Ready for review',
    })
    const beforeExitLen = output.allText().length
    spawned[0]!.exit(0)

    const cleanupDeadline = Date.now() + 2_000
    while (removedWorktrees.length < 1 && Date.now() < cleanupDeadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    // Give any would-be zombie drain time to fire
    await new Promise((r) => setTimeout(r, 80))

    // Worktree cleaned up, ZERO new workers spawned (neither ENG-313 dev nor ENG-312 reviewer), Runner stays OFF
    expect(removedWorktrees).toEqual([join(repoDir, '.supersonic', 'worktrees', 'ENG-312')])
    expect(spawned).toHaveLength(1)

    const afterExitPlain = stripAnsi(output.allText().slice(beforeExitLen))
    expect(afterExitPlain).toContain('Removed clean worktree for ENG-312 after handoff.')
    expect(afterExitPlain).not.toContain('Runner:ON')
    expect(afterExitPlain).not.toContain('Dispatched ENG-313')
    expect(afterExitPlain).not.toContain('Dispatched ENG-312 (reviewer')

    input.write('q')
    board.closeStreams()
    await sessionPromise
  })

  it('starts runner on another enabled board (autoStartRunner and R) when default boardId is disabled and guards empty watchedBoards (ENG-317)', async () => {
    const configDir = makeTempDir()
    const repoDir = makeTempDir()
    const projectId = 'p-multi'
    const engBoardId = 'b-eng'
    const cntBoardId = 'b-cnt'

    const engBoard = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId: engBoardId,
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer'],
      tasks: [
        {
          id: 't-eng-1',
          key: 'ENG-1',
          title: 'Disabled board task',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    const cntBoard = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId: cntBoardId,
      boardName: 'Content',
      boardKey: 'CNT',
      roles: ['writer'],
      tasks: [
        {
          id: 't-cnt-1',
          key: 'CNT-1',
          title: 'Enabled other board task',
          status: 'Ready',
          role: 'writer',
        },
      ],
    })
    const project = new FakeProject({
      endpoint: TEST_MCP,
      projectId,
      boards: [engBoard, cntBoard],
    })
    server.use(...project.createHandlers())

    // Default board (ENG) is disabled; another board (CNT) is enabled
    saveLocalConfig(repoDir, {
      runner: {
        cooldown_ms: 1_000,
        boards: {
          [engBoardId]: {
            name: 'Engineering',
            enabled: false,
            roles: {
              developer: { agent: 'codex', max_concurrency: 1, worktree: false },
            },
          },
          [cntBoardId]: {
            name: 'Content',
            enabled: true,
            roles: {
              writer: { agent: 'opencode', max_concurrency: 1, worktree: false },
            },
          },
        },
      },
    })

    const memoryWt: WorktreeProvider = {
      async ensureWorktree(opts) {
        return {
          path: opts.repoRoot,
          inPlace: true,
          created: false,
          bootstrapped: false,
        }
      },
      async isClean() {
        return true
      },
      async removeWorktree() {
        return { removed: false, reason: 'in_place' }
      },
    }

    const spawnedSpecs: AgentLaunchSpec[] = []
    const input = new MockTtyInput()
    const output = new MockTtyOutput(120, 32)
    const signalTarget = new EventEmitter()
    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok' })
    const initialSnap = engBoard.listTasks({ include_completed: false })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId,
      boardId: engBoardId,
      snapshot: {
        board: initialSnap.board,
        tasks: initialSnap.items,
        stage_counts: initialSnap.stage_counts,
      },
      initialView: 'workers',
    })

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId,
      boardId: engBoardId,
      scopedBoardIds: [engBoardId, cntBoardId],
      watchedBoardMeta: [
        { id: engBoardId, key: 'ENG', name: 'Engineering' },
        { id: cntBoardId, key: 'CNT', name: 'Content' },
      ],
      cwd: repoDir,
      configDir,
      env: { NO_COLOR: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      autoStartRunner: true,
      input,
      output,
      worktreeProvider: memoryWt,
      spawner: (spec) => {
        spawnedSpecs.push(spec)
        return { waitForExit: async () => ({ exitCode: 0 }) }
      },
      eventStreamOptions: {
        reconnectMinMs: 10,
        reconnectMaxMs: 25,
        reconnectJitterRatio: 0,
      },
      signalTarget,
    })

    const deadline = Date.now() + 2_000
    while (spawnedSpecs.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }

    // Runner started automatically on CNT without opening Runner Setup, and never dispatched ENG!
    expect(spawnedSpecs.map((s) => s.env['SUPERSONIC_TASK_ID'])).toEqual(['t-cnt-1'])
    const plain = stripAnsi(output.allText())
    expect(plain).toContain('Autonomous queue runner started')
    expect(plain).not.toContain('Configure runner roles')

    // Toggling R off and back on also restarts runner on CNT rather than opening Runner Setup
    input.write('R')
    await new Promise((r) => setTimeout(r, 30))
    const beforeRestartLen = output.allText().length
    input.write('R')
    await new Promise((r) => setTimeout(r, 50))
    const restartPlain = stripAnsi(output.allText().slice(beforeRestartLen))
    expect(restartPlain).toContain('Autonomous queue runner started')
    expect(restartPlain).not.toContain('Configure runner roles')

    input.write('q')
    project.closeStreams()
    await sessionPromise

    // Also verify watchedBoardMeta filtering out all enabled boards never throws synchronously
    // (opens Runner Setup cleanly, and saving & starting with empty watchedBoardMeta hits the guard without throwing)
    const inputEmpty = new MockTtyInput()
    const outputEmpty = new MockTtyOutput(120, 32)
    const emptyPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId,
      boardId: engBoardId,
      watchedBoardMeta: [],
      cwd: repoDir,
      configDir,
      env: { NO_COLOR: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      autoStartRunner: true,
      input: inputEmpty,
      output: outputEmpty,
      isBinaryInstalled: () => true,
      worktreeProvider: memoryWt,
      spawner: () => ({ waitForExit: async () => ({ exitCode: 0 }) }),
      eventStreamOptions: {
        reconnectMinMs: 10,
        reconnectMaxMs: 25,
        reconnectJitterRatio: 0,
      },
      signalTarget: new EventEmitter(),
    })
    await new Promise((r) => setTimeout(r, 40))
    expect(stripAnsi(outputEmpty.allText())).toContain('[Enter] Save & Start')
    // Explicitly enable ENG board in Runner Setup, then press Enter to invoke saveNativeRunnerSetup(true) -> startRunnerWithConfig([])
    inputEmpty.write(' ')
    await new Promise((r) => setTimeout(r, 15))
    inputEmpty.write('\r')
    await new Promise((r) => setTimeout(r, 40))
    expect(stripAnsi(outputEmpty.allText())).toContain(
      'No enabled runner boards or roles available to start.',
    )
    inputEmpty.write('q')
    project.closeStreams()
    await expect(emptyPromise).resolves.toEqual({ reloaded: false })
  })

  it('switches viewed boards via b and board pill without interrupting multi-board workers, persists last_board_id to cacheDir, and jumps cross-board from 3 Calendar (ENG-318)', async () => {
    const repoDir = makeTempDir()
    const configDir = makeTempDir()
    const cacheDir = makeTempDir()
    const projectId = '11111111-1111-4111-8111-111111111111'
    const engBoardId = '22222222-2222-4222-8222-222222222222'
    const cntBoardId = '33333333-3333-4333-8333-333333333333'

    saveProjectConfig(repoDir, {
      project_id: projectId,
      board_id: engBoardId,
      server_url: TEST_SERVER,
    })
    saveLocalConfig(repoDir, {
      runner: {
        max_concurrency: 2,
        boards: {
          [engBoardId]: {
            name: 'Engineering',
            enabled: true,
            roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: false } },
          },
          [cntBoardId]: {
            name: 'Content',
            enabled: true,
            roles: { writer: { agent: 'claude-code', max_concurrency: 1, worktree: false } },
          },
        },
      },
    })

    const engBoard = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId: engBoardId,
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer'],
      stageOrder: ['Ready', 'In progress', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: 'developer' },
        'In progress': { kind: 'working', role: null },
        Done: { kind: 'completed', role: null },
      },
      tasks: [
        {
          id: 't-eng-1',
          key: 'ENG-1',
          title: 'Long running backend job',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    const cntBoard = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId: cntBoardId,
      boardName: 'Content',
      boardKey: 'CNT',
      roles: ['writer'],
      stageOrder: ['Drafting', 'Writing', 'Published'],
      statuses: {
        Drafting: { kind: 'claimable', role: 'writer' },
        Writing: { kind: 'working', role: null },
        Published: { kind: 'completed', role: null },
      },
      tasks: [
        {
          id: 't-cnt-1',
          key: 'CNT-1',
          title: 'Write release blog post',
          status: 'Drafting',
          role: 'writer',
        },
      ],
    })
    const project = new FakeProject({
      endpoint: TEST_MCP,
      projectId,
      boards: [engBoard, cntBoard],
    })

    // Add calendar event linking CNT-1 across boards
    server.use(
      ...project.createHandlers(),
      http.get(`${TEST_SERVER}/api/v1/projects/:projectId/calendar/events`, () => {
        return HttpResponse.json({
          items: [
            {
              id: 'ev-launch',
              title: 'Launch Blog Review',
              starts_at: '2099-12-25T10:00:00Z',
              ends_at: '2099-12-25T11:00:00Z',
              document_id: null,
              task_ids: ['t-cnt-1'],
            },
          ],
          next: null,
        })
      }),
      http.get(`${TEST_SERVER}/api/v1/projects/:projectId/pages`, () => {
        return HttpResponse.json({ items: [], next: null })
      }),
    )

    let releaseEngWorker!: () => void
    const engWorkerExit = new Promise<{ exitCode: number }>((resolveExit) => {
      releaseEngWorker = () => resolveExit({ exitCode: 0 })
    })
    const spawnedKeys: string[] = []
    let engWorkerKilled = false

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok' })
    const initialSnapshot = await client.listTasks(projectId, engBoardId, {
      includeCompleted: false,
    })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId,
      boardId: engBoardId,
      snapshot: initialSnapshot,
      runnerConfigured: true,
    })

    const memoryWt: WorktreeProvider = {
      ensureWorktree: async ({ repoRoot }) => ({
        path: repoRoot,
        inPlace: true,
        created: false,
        bootstrapped: false,
      }),
      isClean: async () => true,
      removeWorktree: async () => ({ removed: false, reason: 'in_place' as const }),
    }

    const input = new MockTtyInput()
    const output = new MockTtyOutput(120, 32)
    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId,
      boardId: engBoardId,
      watchedBoardMeta: [
        { id: engBoardId, key: 'ENG', name: 'Engineering' },
        { id: cntBoardId, key: 'CNT', name: 'Content' },
      ],
      cwd: repoDir,
      configDir,
      cacheDir,
      env: { NO_COLOR: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      autoStartRunner: true,
      input,
      output,
      isBinaryInstalled: () => true,
      worktreeProvider: memoryWt,
      spawner: (spec) => {
        const key = spec.env['SUPERSONIC_TASK_KEY'] ?? ''
        spawnedKeys.push(key)
        if (key === 'ENG-1') {
          return {
            pid: 99001,
            kill: () => {
              engWorkerKilled = true
            },
            waitForExit: () => engWorkerExit,
          }
        }
        // Complete CNT-1 immediately so ENG-1 stays actively running while switching boards
        return {
          pid: 99002,
          waitForExit: async () => {
            const runId = spec.env['SUPERSONIC_RUN_ID'] ?? 'run-cnt'
            const claimed = cntBoard.claimTask('t-cnt-1', runId)
            if (claimed.lease_id) {
              cntBoard.handoffTask({
                taskId: 't-cnt-1',
                leaseId: claimed.lease_id,
                runId,
                status: 'Published',
                checkpoint: 'Published post',
              })
            }
            return { exitCode: 0 }
          },
        }
      },
      eventStreamOptions: {
        reconnectMinMs: 10,
        reconnectMaxMs: 25,
        reconnectJitterRatio: 0,
      },
      signalTarget: new EventEmitter(),
    })

    // Wait for both boards' initial dispatch (ENG-1 stays running)
    for (let i = 0; i < 40 && !spawnedKeys.includes('ENG-1'); i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(spawnedKeys).toContain('ENG-1')

    // 1. Press 'b' to open compact Board Switcher, move down to CNT, press Enter -> switches 1 Board to CNT
    input.write('b')
    await new Promise((r) => setTimeout(r, 35))
    expect(stripAnsi(output.allText())).toContain('Switch Board')
    expect(stripAnsi(output.allText())).toContain('Content')

    input.write('j')
    await new Promise((r) => setTimeout(r, 15))
    input.write('\r')
    await new Promise((r) => setTimeout(r, 60))

    const afterSwitchPlain = stripAnsi(output.allText())
    expect(afterSwitchPlain).toContain('Content · CNT')
    expect(afterSwitchPlain).toContain('Drafting')
    // Switching viewed board never interrupted or killed the running ENG-1 worker!
    expect(engWorkerKilled).toBe(false)
    // Persisted last_board_id in cacheDir/tui-state.json without writing untracked files into .supersonic/
    expect(getLastAccessedBoardId(cacheDir, TEST_SERVER, projectId)).toBe(cntBoardId)
    expect(existsSync(tuiStateFilePath(cacheDir))).toBe(true)
    expect(existsSync(join(repoDir, '.supersonic', 'tui-state.json'))).toBe(false)

    // 2. Switch back to ENG via 'b' -> 'k' -> Enter, then jump cross-board from 3 Calendar (`g`) to CNT-1!
    input.write('b')
    await new Promise((r) => setTimeout(r, 25))
    input.write('k')
    await new Promise((r) => setTimeout(r, 15))
    input.write('\r')
    await new Promise((r) => setTimeout(r, 60))
    expect(getLastAccessedBoardId(cacheDir, TEST_SERVER, projectId)).toBe(engBoardId)

    // Switch to 3 Calendar -> press 'g' on Launch Blog Review linked to CNT-1
    input.write('3')
    await new Promise((r) => setTimeout(r, 60))
    expect(stripAnsi(output.allText())).toContain('Launch Blog Review')
    input.write('g')
    await new Promise((r) => setTimeout(r, 80))

    const afterCalJump = stripAnsi(output.allText())
    expect(afterCalJump).toContain('Jumped to CNT-1 on Content (CNT)')
    expect(getLastAccessedBoardId(cacheDir, TEST_SERVER, projectId)).toBe(cntBoardId)

    // Cleanly release worker & exit
    releaseEngWorker()
    await new Promise((r) => setTimeout(r, 25))
    input.write('q')
    project.closeStreams()
    await sessionPromise
  })

  it('rehydrates multi-board runs in 4 Workers, filters by board, resumes targeted (board, role) on u, hot-reloads C without killing active workers, and leaves R unconfigured OFF (ENG-318)', async () => {
    const repoDir = makeTempDir()
    const configDir = makeTempDir()
    const cacheDir = makeTempDir()
    const projectId = '11111111-1111-4111-8111-111111111111'
    const engBoardId = '22222222-2222-4222-8222-222222222222'
    const cntBoardId = '33333333-3333-4333-8333-333333333333'

    // Write finished worker run manifests for BOTH boards before startup
    const runsDir = join(repoDir, '.supersonic', 'runs')
    mkdirSync(runsDir, { recursive: true })
    const engLog = buildWorkerLogPath(repoDir, 'ENG-90', 'run-hist-eng')
    const cntLog = buildWorkerLogPath(repoDir, 'CNT-91', 'run-hist-cnt')
    writeFileSync(engLog, 'eng done\n', 'utf8')
    writeFileSync(cntLog, 'cnt done\n', 'utf8')
    writeWorkerRunManifest(repoDir, {
      runId: 'run-hist-eng',
      pid: 91001,
      taskId: 't-hist-eng',
      taskKey: 'ENG-90',
      role: 'developer',
      agent: 'codex',
      worktreePath: repoDir,
      logPath: engLog,
      startedAt: Date.now() - 60_000,
      endedAt: Date.now() - 50_000,
      exitCode: 0,
      status: 'completed',
      launchMode: 'runner',
      summary: 'Finished (Done)',
      projectId,
      boardId: engBoardId,
    })
    writeWorkerRunManifest(repoDir, {
      runId: 'run-hist-cnt',
      pid: 91002,
      taskId: 't-hist-cnt',
      taskKey: 'CNT-91',
      role: 'writer',
      agent: 'claude-code',
      worktreePath: repoDir,
      logPath: cntLog,
      startedAt: Date.now() - 40_000,
      endedAt: Date.now() - 30_000,
      exitCode: 0,
      status: 'completed',
      launchMode: 'runner',
      summary: 'Finished (Published)',
      projectId,
      boardId: cntBoardId,
    })

    saveProjectConfig(repoDir, {
      project_id: projectId,
      board_id: engBoardId,
      server_url: TEST_SERVER,
    })
    // Start with ZERO enabled boards to verify pressing R opens Runner Setup with nothing auto-enabled + notice
    const engBoard = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId: engBoardId,
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer'],
      stageOrder: ['Ready', 'In progress', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: 'developer' },
        'In progress': { kind: 'working', role: null },
        Done: { kind: 'completed', role: null },
      },
      tasks: [
        {
          id: 't-eng-crash',
          key: 'ENG-101',
          title: 'Crash test task',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    const cntBoard = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId: cntBoardId,
      boardName: 'Content',
      boardKey: 'CNT',
      roles: ['developer'],
      stageOrder: ['Ready', 'In progress', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: 'developer' },
        'In progress': { kind: 'working', role: null },
        Done: { kind: 'completed', role: null },
      },
      tasks: [
        {
          id: 't-cnt-long',
          key: 'CNT-201',
          title: 'Active content task',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    const project = new FakeProject({
      endpoint: TEST_MCP,
      projectId,
      boards: [engBoard, cntBoard],
    })
    server.use(...project.createHandlers())

    let releaseCntWorker!: () => void
    const cntWorkerExit = new Promise<{ exitCode: number }>((resolveExit) => {
      releaseCntWorker = () => resolveExit({ exitCode: 0 })
    })
    let cntWorkerKilled = false
    let engSpawnCount = 0

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok' })
    const initialSnapshot = await client.listTasks(projectId, engBoardId, {
      includeCompleted: false,
    })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId,
      boardId: engBoardId,
      snapshot: initialSnapshot,
      initialView: 'workers',
      runnerConfigured: false,
    })

    const memoryWt: WorktreeProvider = {
      ensureWorktree: async ({ repoRoot }) => ({
        path: repoRoot,
        inPlace: true,
        created: false,
        bootstrapped: false,
      }),
      isClean: async () => true,
      removeWorktree: async () => ({ removed: false, reason: 'in_place' as const }),
    }

    const input = new MockTtyInput()
    const output = new MockTtyOutput(130, 34)
    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId,
      boardId: engBoardId,
      watchedBoardMeta: [
        { id: engBoardId, key: 'ENG', name: 'Engineering' },
        { id: cntBoardId, key: 'CNT', name: 'Content' },
      ],
      cwd: repoDir,
      configDir,
      cacheDir,
      env: { NO_COLOR: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      isBinaryInstalled: (bin) => bin === 'codex',
      worktreeProvider: memoryWt,
      spawner: (spec) => {
        const key = spec.env['SUPERSONIC_TASK_KEY'] ?? ''
        if (key === 'ENG-101') {
          engSpawnCount += 1
          if (engSpawnCount === 1) {
            // Crash after claiming so (ENG, developer) pauses!
            return {
              pid: 98101,
              waitForExit: async () => {
                const runId = spec.env['SUPERSONIC_RUN_ID'] ?? 'run-e-crash'
                engBoard.claimTask('t-eng-crash', runId)
                return { exitCode: 1, stderr: 'boom' }
              },
            }
          }
          // Second spawn (after 'u' resume) succeeds cleanly
          return {
            pid: 98102,
            waitForExit: async () => {
              const runId = spec.env['SUPERSONIC_RUN_ID'] ?? 'run-e-ok'
              const task = engBoard.getTask('t-eng-crash')
              if (task?.lease) {
                engBoard.handoffTask({
                  taskId: 't-eng-crash',
                  leaseId: task.lease.leaseId,
                  runId: task.lease.runId,
                  status: 'Done',
                  checkpoint: 'Recovered',
                })
              } else {
                const c = engBoard.claimTask('t-eng-crash', runId)
                if (c.lease_id) {
                  engBoard.handoffTask({
                    taskId: 't-eng-crash',
                    leaseId: c.lease_id,
                    runId,
                    status: 'Done',
                    checkpoint: 'Recovered',
                  })
                }
              }
              return { exitCode: 0 }
            },
          }
        }
        return {
          pid: 98201,
          kill: () => {
            cntWorkerKilled = true
          },
          waitForExit: () => cntWorkerExit,
        }
      },
      eventStreamOptions: {
        reconnectMinMs: 10,
        reconnectMaxMs: 25,
        reconnectJitterRatio: 0,
      },
      signalTarget: new EventEmitter(),
    })

    await new Promise((r) => setTimeout(r, 40))
    // Recently finished runs from BOTH ENG-90 and CNT-91 are rehydrated in 4 Workers!
    const startupPlain = stripAnsi(output.allText())
    expect(startupPlain).toContain('ENG-90')
    expect(startupPlain).toContain('CNT-91')

    // 1. Pressing R with zero enabled boards opens Runner Setup with nothing auto-enabled + inline notice
    input.write('R')
    await new Promise((r) => setTimeout(r, 40))
    expect(stripAnsi(output.allText())).toContain(NO_ENABLED_BOARDS_NOTICE)
    expect(stripAnsi(output.allText())).toContain('[ ] Disabled · Engineering (ENG)')

    // Pressing Enter immediately still refuses to start
    input.write('\r')
    await new Promise((r) => setTimeout(r, 20))
    expect(stripAnsi(output.allText())).not.toContain('Runner:ON')

    // Enable ENG board + developer, switch tab ']' to CNT, enable CNT board + developer, set global cap = 2, Save & Start (Enter)
    input.write(' ') // enable ENG board
    await new Promise((r) => setTimeout(r, 15))
    input.write('j') // developer
    await new Promise((r) => setTimeout(r, 15))
    input.write(' ') // enable ENG developer
    await new Promise((r) => setTimeout(r, 15))
    input.write(']') // switch to CNT tab
    await new Promise((r) => setTimeout(r, 25))
    input.write('k') // board enabled row
    await new Promise((r) => setTimeout(r, 15))
    input.write(' ') // enable CNT board
    await new Promise((r) => setTimeout(r, 15))
    input.write('j') // CNT developer
    await new Promise((r) => setTimeout(r, 15))
    input.write(' ') // enable CNT developer
    await new Promise((r) => setTimeout(r, 15))
    input.write('j') // Permissions
    await new Promise((r) => setTimeout(r, 15))
    input.write('j') // Global max concurrency
    await new Promise((r) => setTimeout(r, 15))
    input.write('+') // unlimited -> 1
    await new Promise((r) => setTimeout(r, 15))
    input.write('+') // 1 -> 2
    await new Promise((r) => setTimeout(r, 15))
    input.write('\r') // Save & Start!

    // Wait for ENG-101 to pause and CNT-201 to run
    for (let i = 0; i < 40 && !stripAnsi(output.allText()).includes('Paused Roles'); i++) {
      await new Promise((r) => setTimeout(r, 30))
    }

    const fleetPlain = stripAnsi(output.allText())
    expect(fleetPlain).toContain('Runner:ON')
    expect(fleetPlain).toContain('/2 global')
    expect(fleetPlain).toContain('ENG · developer')
    expect(fleetPlain).toContain('CNT · developer')
    expect(fleetPlain).toContain('CNT-201')
    expect(fleetPlain).toContain('Paused Roles')

    // 2. Press 'u' to resume (ENG, developer) cleanly
    input.write('u')
    await new Promise((r) => setTimeout(r, 80))
    expect(stripAnsi(output.allText())).toContain('Resumed role "ENG · developer"')

    // 3. Open Runner Setup ('C'), disable ENG board, press 's' (Save only) -> hot-reloads runner WITHOUT killing active CNT-201 worker!
    input.write('C')
    await new Promise((r) => setTimeout(r, 40))
    input.write('k') // move to ENG board enabled row (-1)
    await new Promise((r) => setTimeout(r, 15))
    input.write(' ') // disable ENG board (preserves developer config)
    await new Promise((r) => setTimeout(r, 15))
    input.write('s') // Save & live hot-reload!
    await new Promise((r) => setTimeout(r, 60))

    expect(cntWorkerKilled).toBe(false)
    const reloadedCfg = loadWorkspaceConfig(repoDir).config
    expect(reloadedCfg.runner.max_concurrency).toBe(2)
    expect(reloadedCfg.runner.boards[engBoardId]?.enabled).toBe(false)
    // Saved ENG developer role settings preserved despite board disabled!
    expect(reloadedCfg.runner.boards[engBoardId]?.roles['developer']).toBeDefined()
    expect(Object.keys(resolveEnabledRunnerBoards(reloadedCfg))).toEqual([cntBoardId])

    releaseCntWorker()
    await new Promise((r) => setTimeout(r, 25))
    input.write('q')
    project.closeStreams()
    await sessionPromise
  })

  it('preserves Global max concurrency focus when Runner Setup asynchronously hydrates a board with more roles', async () => {
    const repoDir = makeTempDir()
    const configDir = makeTempDir()
    const cacheDir = makeTempDir()
    const projectId = '11111111-1111-4111-8111-111111111111'
    const engBoardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const cntBoardId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

    saveProjectConfig(repoDir, {
      project_id: projectId,
      board_id: engBoardId,
      server_url: TEST_SERVER,
    })
    saveLocalConfig(repoDir, {
      runner: {
        boards: {
          [engBoardId]: {
            enabled: true,
            roles: {
              developer: { enabled: true, agent: 'codex', max_concurrency: 1, worktree: false },
            },
          },
        },
      },
    })

    const engBoard = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId: engBoardId,
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer'],
      stageOrder: ['Ready', 'In progress', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: 'developer' },
        'In progress': { kind: 'working', role: null },
        Done: { kind: 'completed', role: null },
      },
      tasks: [],
    })
    const cntBoard = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId: cntBoardId,
      boardName: 'Content',
      boardKey: 'CNT',
      roles: ['writer', 'editor', 'designer', 'publisher'],
      stageOrder: ['Ready', 'In progress', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: 'writer' },
        'In progress': { kind: 'working', role: null },
        Done: { kind: 'completed', role: null },
      },
      tasks: [],
    })
    const project = new FakeProject({
      endpoint: TEST_MCP,
      projectId,
      boards: [engBoard, cntBoard],
    })

    let releaseCntBoardMeta!: () => void
    const cntBoardMetaGate = new Promise<void>((resolveGate) => {
      releaseCntBoardMeta = resolveGate
    })

    server.use(
      http.get(`${TEST_SERVER}/api/v1/projects/${projectId}/boards/${cntBoardId}`, async () => {
        await cntBoardMetaGate
        return HttpResponse.json({
          id: cntBoardId,
          name: 'Content',
          key: 'CNT',
          roles: ['writer', 'editor', 'designer', 'publisher'],
          stage_order: ['Ready', 'In progress', 'Done'],
          statuses: {
            Ready: { kind: 'claimable', role: 'writer' },
            'In progress': { kind: 'working', role: null },
            Done: { kind: 'completed', role: null },
          },
        })
      }),
      ...project.createHandlers(),
    )

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok' })
    const initialSnapshot = await client.listTasks(projectId, engBoardId, {
      includeCompleted: false,
    })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId,
      boardId: engBoardId,
      snapshot: initialSnapshot,
      runnerConfigured: false,
    })

    const input = new MockTtyInput()
    const output = new MockTtyOutput(120, 32)
    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId,
      boardId: engBoardId,
      watchedBoardMeta: [
        { id: engBoardId, key: 'ENG', name: 'Engineering' },
        { id: cntBoardId, key: 'CNT', name: 'Content' },
      ],
      cwd: repoDir,
      configDir,
      cacheDir,
      env: { NO_COLOR: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      isBinaryInstalled: (bin) => bin === 'codex',
      eventStreamOptions: {
        reconnectMinMs: 10,
        reconnectMaxMs: 25,
        reconnectJitterRatio: 0,
      },
      signalTarget: new EventEmitter(),
    })

    await new Promise((r) => setTimeout(r, 40))

    // Open Runner Setup while CNT board metadata is still pending (shows 2 fallback roles)
    input.write('C')
    await new Promise((r) => setTimeout(r, 30))

    // Switch to CNT tab and navigate down to Global max concurrency:
    // ENG starts enabled (focusedRow 0) -> switch to CNT keeps focusedRow 0 ->
    // reviewer (1) -> Permissions (2) -> Global max concurrency (3)
    input.write(']')
    await new Promise((r) => setTimeout(r, 20))
    input.write('j') // 1 (reviewer)
    input.write('j') // 2 (Permissions)
    input.write('j') // 3 (Global max concurrency)
    await new Promise((r) => setTimeout(r, 25))

    // Now release CNT board metadata with 4 real roles (['writer', 'editor', 'designer', 'publisher'])
    releaseCntBoardMeta()
    for (let i = 0; i < 30 && !stripAnsi(output.allText()).includes('publisher'); i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(stripAnsi(output.allText())).toContain('publisher')

    // Pressing '+' MUST still adjust Global max concurrency (now at row 5), NOT mutate a role row!
    input.write('+') // unlimited -> 1
    await new Promise((r) => setTimeout(r, 20))
    input.write('s') // Save only
    await new Promise((r) => setTimeout(r, 50))

    const savedCfg = loadWorkspaceConfig(repoDir).config
    expect(savedCfg.runner.max_concurrency).toBe(1)

    input.write('q')
    project.closeStreams()
    await sessionPromise
  })

  it('honors board-level worktree: false and non-git auto-detection on manual x launch, and fails fast on explicit worktree: true in non-git workspaces (ENG-343)', async () => {
    // 1. Mixed Git repo with board-level worktree: false -> manual 'x' runs in-place without git worktree add or bootstrap
    const configDir1 = makeTempDir()
    const gitRepoDir = makeGitTempDir()
    execFileSync('git', ['config', 'user.email', 'test@supersonic.local'], { cwd: gitRepoDir })
    execFileSync('git', ['config', 'user.name', 'Supersonic Test'], { cwd: gitRepoDir })
    writeFileSync(join(gitRepoDir, 'README.md'), '# mixed repo\n')
    execFileSync('git', ['add', 'README.md'], { cwd: gitRepoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: gitRepoDir, stdio: 'ignore' })

    const cntBoardId = 'b-cnt-manual'
    saveLocalConfig(gitRepoDir, {
      default_agent: 'claude-code',
      runner: {
        boards: {
          [cntBoardId]: {
            name: 'Content / CNT',
            worktree: false,
            roles: {
              writer: { agent: 'pi' },
            },
          },
        },
      },
    })

    const cntSnapshot: BoardSnapshot = {
      board: {
        id: cntBoardId,
        name: 'Content',
        key: 'CNT',
        roles: ['writer'],
        stage_order: ['Ready', 'In progress', 'Done'],
        statuses: {
          Ready: { kind: 'claimable', role: 'writer' },
          'In progress': { kind: 'working', role: null },
          Done: { kind: 'completed', role: null },
        },
      },
      tasks: [
        {
          id: 't-cnt-1',
          key: 'CNT-1',
          title: 'Write changelog post',
          status: 'Ready',
          role: 'writer',
          assignee_kind: 'role',
          claimable: true,
          leased: false,
          blockers: [],
          prerequisites: [],
        },
      ],
    }

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        if (body.method === 'events/poll') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: { events: [], cursor: 'c-1', hasMore: false },
          })
        }
        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
      }),
    )

    const gitBootstrapMarker = join(gitRepoDir, '.bootstrap-should-not-run')
    const gitSpecs: AgentLaunchSpec[] = []
    const input1 = new MockTtyInput()
    const output1 = new MockTtyOutput(100, 28)
    const client1 = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok' })
    const session1 = runInteractiveTuiSession({
      initialState: createInitialCockpitState({
        serverUrl: TEST_SERVER,
        projectId: 'p-1',
        boardId: cntBoardId,
        snapshot: cntSnapshot,
      }),
      client: client1,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: cntBoardId,
      cwd: gitRepoDir,
      configDir: configDir1,
      worktreeBootstrap: `echo ran > "${gitBootstrapMarker}"`,
      env: { NO_COLOR: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input: input1,
      output: output1,
      spawner: (spec) => {
        gitSpecs.push(spec)
        return { waitForExit: () => new Promise(() => {}) }
      },
      signalTarget: new EventEmitter(),
    })

    await new Promise((r) => setTimeout(r, 30))
    input1.write('x')
    for (let i = 0; i < 30 && gitSpecs.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20))
    }

    expect(gitSpecs).toHaveLength(1)
    expect(gitSpecs[0]?.agent).toBe('pi')
    expect(gitSpecs[0]?.cwd).toBe(gitRepoDir)
    expect(gitSpecs[0]?.prompt).toContain(`- workspace: ${gitRepoDir} (in-place)`)
    expect(gitSpecs[0]?.prompt).not.toContain('- worktree:')
    expect(existsSync(gitBootstrapMarker)).toBe(false)
    expect(existsSync(join(gitRepoDir, '.supersonic', 'worktrees', 'CNT-1'))).toBe(false)

    input1.write('q')
    await session1

    // 2. Non-git workspace: manual 'x' with unset worktree auto-detects in-place (real GitWorktreeManager)
    const configDir2 = makeTempDir()
    const nonGitDir = makeTempDir()
    const nonGitBootstrapMarker = join(nonGitDir, '.bootstrap-should-not-run')
    const nonGitSpecs: AgentLaunchSpec[] = []
    const input2 = new MockTtyInput()
    const output2 = new MockTtyOutput(100, 28)
    const session2 = runInteractiveTuiSession({
      initialState: createInitialCockpitState({
        serverUrl: TEST_SERVER,
        projectId: 'p-1',
        boardId: cntBoardId,
        snapshot: cntSnapshot,
      }),
      client: client1,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: cntBoardId,
      cwd: nonGitDir,
      configDir: configDir2,
      worktreeBootstrap: `echo ran > "${nonGitBootstrapMarker}"`,
      env: { NO_COLOR: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input: input2,
      output: output2,
      spawner: (spec) => {
        nonGitSpecs.push(spec)
        return { waitForExit: () => new Promise(() => {}) }
      },
      signalTarget: new EventEmitter(),
    })

    await new Promise((r) => setTimeout(r, 30))
    input2.write('x')
    for (let i = 0; i < 30 && nonGitSpecs.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20))
    }

    expect(nonGitSpecs).toHaveLength(1)
    expect(nonGitSpecs[0]?.cwd).toBe(nonGitDir)
    expect(nonGitSpecs[0]?.prompt).toContain(`- workspace: ${nonGitDir} (in-place)`)
    expect(existsSync(nonGitBootstrapMarker)).toBe(false)

    input2.write('q')
    await session2

    // 3. Non-git workspace with explicit worktree: true fails fast on both 'x' launch and 'R' runner start
    const configDir3 = makeTempDir()
    const badNonGitDir = makeTempDir()
    saveLocalConfig(badNonGitDir, {
      runner: {
        boards: {
          [cntBoardId]: {
            name: 'Content / CNT',
            roles: {
              writer: { agent: 'pi', worktree: true },
            },
          },
        },
      },
    })
    const badSpecs: AgentLaunchSpec[] = []
    const input3 = new MockTtyInput()
    const output3 = new MockTtyOutput(120, 28)
    const session3 = runInteractiveTuiSession({
      initialState: createInitialCockpitState({
        serverUrl: TEST_SERVER,
        projectId: 'p-1',
        boardId: cntBoardId,
        snapshot: cntSnapshot,
      }),
      client: client1,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: cntBoardId,
      cwd: badNonGitDir,
      configDir: configDir3,
      env: { NO_COLOR: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input: input3,
      output: output3,
      spawner: (spec) => {
        badSpecs.push(spec)
        return { waitForExit: () => new Promise(() => {}) }
      },
      signalTarget: new EventEmitter(),
    })

    await new Promise((r) => setTimeout(r, 30))
    input3.write('x')
    await new Promise((r) => setTimeout(r, 40))
    expect(badSpecs).toHaveLength(0)
    expect(stripAnsi(output3.allText())).toContain('not a Git repository')

    input3.write('R')
    await new Promise((r) => setTimeout(r, 40))
    expect(badSpecs).toHaveLength(0)
    expect(stripAnsi(output3.allText())).toContain('Runner error:')
    expect(stripAnsi(output3.allText())).not.toContain('Runner:ON')

    input3.write('q')
    await session3
  })

  it('enforces safe interactive takeover (a) for in-place runs via deterministic session IDs, manifest recency guard, safe fallbacks, and untouched isolated worktrees (ENG-345)', async () => {
    const configDir = makeTempDir()
    const repoDir = makeTempDir()
    const isolatedWorktree = join(repoDir, '.supersonic', 'worktrees', 'ENG-411')
    mkdirSync(isolatedWorktree, { recursive: true })
    mkdirSync(join(repoDir, '.supersonic', 'runs'), { recursive: true })

    saveLocalConfig(repoDir, {
      runner: {
        cooldown_ms: 30_000,
        permissions: 'auto',
        boards: {
          'b-1': {
            roles: {
              developer: { agent: 'claude-code', max_concurrency: 2, worktree: false },
            },
          },
        },
      },
    })

    const snapshot: BoardSnapshot = {
      board: {
        id: 'b-1',
        key: 'ENG',
        name: 'Engineering',
        stage_order: ['Ready', 'In progress', 'Done'],
        statuses: {
          Ready: { kind: 'claimable', role: null },
          'In progress': { kind: 'working', role: null },
          Done: { kind: 'completed', role: null },
        },
        roles: ['developer'],
      },
      tasks: [
        {
          id: 't-401',
          key: 'ENG-401',
          title: 'Claude older in-place',
          status: 'In progress',
          role: 'developer',
          assignee_kind: 'role',
          claimable: false,
          leased: false,
          lease_run: null,
          checkpoint: null,
          blockers: [],
          prerequisites: [],
        },
        {
          id: 't-403',
          key: 'ENG-403',
          title: 'Pi older in-place',
          status: 'In progress',
          role: 'developer',
          assignee_kind: 'role',
          claimable: false,
          leased: false,
          lease_run: null,
          checkpoint: null,
          blockers: [],
          prerequisites: [],
        },
        {
          id: 't-405',
          key: 'ENG-405',
          title: 'Codex latest in-place',
          status: 'In progress',
          role: 'developer',
          assignee_kind: 'role',
          claimable: false,
          leased: false,
          lease_run: null,
          checkpoint: null,
          blockers: [],
          prerequisites: [],
        },
        {
          id: 't-406',
          key: 'ENG-406',
          title: 'Codex superseded in-place',
          status: 'In progress',
          role: 'developer',
          assignee_kind: 'role',
          claimable: false,
          leased: false,
          lease_run: null,
          checkpoint: null,
          blockers: [],
          prerequisites: [],
        },
        {
          id: 't-407',
          key: 'ENG-407',
          title: 'Antigravity superseded in-place',
          status: 'In progress',
          role: 'developer',
          assignee_kind: 'role',
          claimable: false,
          leased: false,
          lease_run: null,
          checkpoint: null,
          blockers: [],
          prerequisites: [],
        },
        {
          id: 't-409',
          key: 'ENG-409',
          title: 'OpenCode superseded in-place',
          status: 'In progress',
          role: 'developer',
          assignee_kind: 'role',
          claimable: false,
          leased: false,
          lease_run: null,
          checkpoint: null,
          blockers: [],
          prerequisites: [],
        },
        {
          id: 't-411',
          key: 'ENG-411',
          title: 'Codex isolated worktree',
          status: 'In progress',
          role: 'developer',
          assignee_kind: 'role',
          claimable: false,
          leased: false,
          lease_run: null,
          checkpoint: null,
          blockers: [],
          prerequisites: [],
        },
      ],
    }

    const claudeOldSession = '550e8400-e29b-41d4-a716-446655440401'
    const claudeNewSession = '550e8400-e29b-41d4-a716-446655440402'
    const piOldSession = '550e8400-e29b-41d4-a716-446655440403'
    const piNewSession = '550e8400-e29b-41d4-a716-446655440404'

    const persistDone = (overrides: {
      runId: string
      taskId: string
      taskKey: string
      agent: string
      worktreePath: string
      startedAt: number
      endedAt: number
      sessionId?: string
      inPlace: boolean
    }) => {
      const logPath = buildWorkerLogPath(repoDir, overrides.taskKey, overrides.runId)
      writeFileSync(logPath, `log for ${overrides.taskKey}\n`, 'utf8')
      writeWorkerRunManifest(repoDir, {
        runId: overrides.runId,
        pid: null,
        taskId: overrides.taskId,
        taskKey: overrides.taskKey,
        role: 'developer',
        agent: overrides.agent,
        worktreePath: overrides.worktreePath,
        logPath,
        startedAt: overrides.startedAt,
        endedAt: overrides.endedAt,
        exitCode: 0,
        status: 'completed',
        launchMode: 'runner',
        summary: 'Finished',
        projectId: 'p-1',
        boardId: 'b-1',
        ...(overrides.sessionId ? { sessionId: overrides.sessionId } : {}),
        inPlace: overrides.inPlace,
      })
    }

    // Newer runs on disk that supersede older in-place runs in repoDir
    persistDone({
      runId: claudeOldSession,
      taskId: 't-401',
      taskKey: 'ENG-401',
      agent: 'claude-code',
      worktreePath: repoDir,
      startedAt: 1_700_000_001_000,
      endedAt: 1_700_000_002_000,
      sessionId: claudeOldSession,
      inPlace: true,
    })
    persistDone({
      runId: claudeNewSession,
      taskId: 't-402',
      taskKey: 'ENG-402',
      agent: 'claude-code',
      worktreePath: repoDir,
      startedAt: 1_700_000_010_000,
      endedAt: 1_700_000_011_000,
      sessionId: claudeNewSession,
      inPlace: true,
    })
    persistDone({
      runId: piOldSession,
      taskId: 't-403',
      taskKey: 'ENG-403',
      agent: 'pi',
      worktreePath: repoDir,
      startedAt: 1_700_000_003_000,
      endedAt: 1_700_000_004_000,
      sessionId: piOldSession,
      inPlace: true,
    })
    persistDone({
      runId: piNewSession,
      taskId: 't-404',
      taskKey: 'ENG-404',
      agent: 'pi',
      worktreePath: repoDir,
      startedAt: 1_700_000_012_000,
      endedAt: 1_700_000_013_000,
      sessionId: piNewSession,
      inPlace: true,
    })
    // Codex: ENG-406 older in-place, ENG-405 newer in-place, ENG-411 isolated worktree
    persistDone({
      runId: 'run-406-old',
      taskId: 't-406',
      taskKey: 'ENG-406',
      agent: 'codex',
      worktreePath: repoDir,
      startedAt: 1_700_000_020_000,
      endedAt: 1_700_000_021_000,
      inPlace: true,
    })
    persistDone({
      runId: 'run-405-latest',
      taskId: 't-405',
      taskKey: 'ENG-405',
      agent: 'codex',
      worktreePath: repoDir,
      startedAt: 1_700_000_030_000,
      endedAt: 1_700_000_031_000,
      inPlace: true,
    })
    persistDone({
      runId: 'run-411-isolated',
      taskId: 't-411',
      taskKey: 'ENG-411',
      agent: 'codex',
      worktreePath: isolatedWorktree,
      startedAt: 1_700_000_005_000,
      endedAt: 1_700_000_006_000,
      inPlace: false,
    })
    // Antigravity: ENG-407 older in-place, ENG-408 newer in-place
    persistDone({
      runId: 'run-407-old',
      taskId: 't-407',
      taskKey: 'ENG-407',
      agent: 'antigravity',
      worktreePath: repoDir,
      startedAt: 1_700_000_040_000,
      endedAt: 1_700_000_041_000,
      inPlace: true,
    })
    persistDone({
      runId: 'run-408-new',
      taskId: 't-408',
      taskKey: 'ENG-408',
      agent: 'antigravity',
      worktreePath: repoDir,
      startedAt: 1_700_000_050_000,
      endedAt: 1_700_000_051_000,
      inPlace: true,
    })
    // OpenCode: ENG-409 older in-place, ENG-410 newer in-place
    persistDone({
      runId: 'run-409-old',
      taskId: 't-409',
      taskKey: 'ENG-409',
      agent: 'opencode',
      worktreePath: repoDir,
      startedAt: 1_700_000_060_000,
      endedAt: 1_700_000_061_000,
      inPlace: true,
    })
    persistDone({
      runId: 'run-410-new',
      taskId: 't-410',
      taskKey: 'ENG-410',
      agent: 'opencode',
      worktreePath: repoDir,
      startedAt: 1_700_000_070_000,
      endedAt: 1_700_000_071_000,
      inPlace: true,
    })

    server.use(
      ...createRestHandlers({ listTasks: () => snapshot }, TEST_SERVER),
      http.post(TEST_MCP, async () =>
        HttpResponse.json({
          jsonrpc: '2.0',
          id: 1,
          result: { events: [], cursor: 'c-345', hasMore: false },
        }),
      ),
    )

    const takeoverCalls: Array<{
      command: string
      args: readonly string[]
      cwd: string
      env: NodeJS.ProcessEnv
    }> = []
    const takeoverFn: InteractiveTakeoverFn = (command, args, opts) => {
      takeoverCalls.push({ command, args, cwd: opts.cwd, env: opts.env })
      const child = new EventEmitter() as EventEmitter & BackgroundChildProcess
      setTimeout(() => {
        child.emit('exit', 0, null)
      }, 10)
      return child
    }

    const baseState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot,
      initialView: 'workers',
    })

    // Place the 7 target workers in deterministic order in workers list so we can step through with 'j' + 'a'
    const initialState = {
      ...baseState,
      workers: [
        {
          taskId: 't-401',
          taskKey: 'ENG-401',
          role: 'developer',
          agent: 'claude-code',
          runId: claudeOldSession,
          sessionId: claudeOldSession,
          worktreePath: repoDir,
          inPlace: true,
          state: 'done' as const,
          host: 'headless' as const,
          target: buildWorkerLogPath(repoDir, 'ENG-401', claudeOldSession),
          startedAt: 1_700_000_001_000,
          endedAt: 1_700_000_002_000,
          runStatus: 'completed' as const,
        },
        {
          taskId: 't-403',
          taskKey: 'ENG-403',
          role: 'developer',
          agent: 'pi',
          runId: piOldSession,
          sessionId: piOldSession,
          worktreePath: repoDir,
          inPlace: true,
          state: 'done' as const,
          host: 'headless' as const,
          target: buildWorkerLogPath(repoDir, 'ENG-403', piOldSession),
          startedAt: 1_700_000_003_000,
          endedAt: 1_700_000_004_000,
          runStatus: 'completed' as const,
        },
        {
          taskId: 't-405',
          taskKey: 'ENG-405',
          role: 'developer',
          agent: 'codex',
          runId: 'run-405-latest',
          worktreePath: repoDir,
          inPlace: true,
          state: 'done' as const,
          host: 'headless' as const,
          target: buildWorkerLogPath(repoDir, 'ENG-405', 'run-405-latest'),
          startedAt: 1_700_000_030_000,
          endedAt: 1_700_000_031_000,
          runStatus: 'completed' as const,
        },
        {
          taskId: 't-406',
          taskKey: 'ENG-406',
          role: 'developer',
          agent: 'codex',
          runId: 'run-406-old',
          worktreePath: repoDir,
          inPlace: true,
          state: 'done' as const,
          host: 'headless' as const,
          target: buildWorkerLogPath(repoDir, 'ENG-406', 'run-406-old'),
          startedAt: 1_700_000_020_000,
          endedAt: 1_700_000_021_000,
          runStatus: 'completed' as const,
        },
        {
          taskId: 't-407',
          taskKey: 'ENG-407',
          role: 'developer',
          agent: 'antigravity',
          runId: 'run-407-old',
          worktreePath: repoDir,
          inPlace: true,
          state: 'done' as const,
          host: 'headless' as const,
          target: buildWorkerLogPath(repoDir, 'ENG-407', 'run-407-old'),
          startedAt: 1_700_000_040_000,
          endedAt: 1_700_000_041_000,
          runStatus: 'completed' as const,
        },
        {
          taskId: 't-409',
          taskKey: 'ENG-409',
          role: 'developer',
          agent: 'opencode',
          runId: 'run-409-old',
          worktreePath: repoDir,
          inPlace: true,
          state: 'done' as const,
          host: 'headless' as const,
          target: buildWorkerLogPath(repoDir, 'ENG-409', 'run-409-old'),
          startedAt: 1_700_000_060_000,
          endedAt: 1_700_000_061_000,
          runStatus: 'completed' as const,
        },
        {
          taskId: 't-411',
          taskKey: 'ENG-411',
          role: 'developer',
          agent: 'codex',
          runId: 'run-411-isolated',
          worktreePath: isolatedWorktree,
          inPlace: false,
          state: 'done' as const,
          host: 'headless' as const,
          target: buildWorkerLogPath(repoDir, 'ENG-411', 'run-411-isolated'),
          startedAt: 1_700_000_005_000,
          endedAt: 1_700_000_006_000,
          runStatus: 'completed' as const,
        },
      ],
    }

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok' })
    const input = new MockTtyInput()
    const output = new MockTtyOutput(120, 36)
    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: { NO_COLOR: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      takeoverProcess: takeoverFn,
      signalTarget: new EventEmitter(),
    })

    const waitForTakeoverCount = async (expected: number) => {
      for (let i = 0; i < 40 && takeoverCalls.length < expected; i += 1) {
        await new Promise((r) => setTimeout(r, 15))
      }
      await new Promise((r) => setTimeout(r, 25))
    }

    await new Promise((r) => setTimeout(r, 30))

    // 1. ENG-401 (older in-place Claude Code with persisted sessionId) -> exact --resume <uuid> (no warning)
    const before1 = output.allText().length
    input.write('a')
    await waitForTakeoverCount(1)
    expect(takeoverCalls[0]).toMatchObject({
      command: 'claude',
      args: ['--dangerously-skip-permissions', '--resume', claudeOldSession],
      cwd: repoDir,
    })
    expect(stripAnsi(output.allText().slice(before1))).not.toContain('Warning:')

    // 2. ENG-403 (older in-place Pi with persisted sessionId) -> exact --session <uuid> (no warning)
    const before2 = output.allText().length
    input.write('j')
    await new Promise((r) => setTimeout(r, 15))
    input.write('a')
    await waitForTakeoverCount(2)
    expect(takeoverCalls[1]).toMatchObject({
      command: 'pi',
      args: ['--approve', '--session', piOldSession],
      cwd: repoDir,
    })
    expect(stripAnsi(output.allText().slice(before2))).not.toContain('Warning:')

    // 3. ENG-405 (latest in-place Codex without sessionId) -> allows codex resume --last (no warning)
    const before3 = output.allText().length
    input.write('j')
    await new Promise((r) => setTimeout(r, 15))
    input.write('a')
    await waitForTakeoverCount(3)
    expect(takeoverCalls[2]).toMatchObject({
      command: 'codex',
      args: ['resume', '--last'],
      cwd: repoDir,
    })
    expect(stripAnsi(output.allText().slice(before3))).not.toContain('Warning:')

    // 4. ENG-406 (superseded in-place Codex) -> warning banner + activity log, launches `codex resume` picker (NOT --last)
    const before4 = output.allText().length
    input.write('j')
    await new Promise((r) => setTimeout(r, 15))
    input.write('a')
    await waitForTakeoverCount(4)
    expect(takeoverCalls[3]).toMatchObject({
      command: 'codex',
      args: ['resume'],
      cwd: repoDir,
    })
    const out4 = stripAnsi(output.allText().slice(before4))
    expect(out4).toContain('Warning: In-place Codex run for ENG-406 was superseded by ENG-405')
    expect(out4).toContain('session picker')

    // 5. ENG-407 (superseded in-place Antigravity) -> warning + fresh --prompt-interactive seeded with read_task
    const before5 = output.allText().length
    input.write('j')
    await new Promise((r) => setTimeout(r, 15))
    input.write('a')
    await waitForTakeoverCount(5)
    expect(takeoverCalls[4]?.command).toBe('agy')
    expect(takeoverCalls[4]?.args.slice(0, 4)).toEqual([
      '--dangerously-skip-permissions',
      '--mode',
      'auto',
      '--prompt-interactive',
    ])
    expect(takeoverCalls[4]?.args[4]).toContain('read_task')
    expect(takeoverCalls[4]?.args[4]).toContain('t-407')
    expect(takeoverCalls[4]?.args[4]).toContain('ENG-408')
    const out5 = stripAnsi(output.allText().slice(before5))
    expect(out5).toContain(
      'Warning: In-place Antigravity run for ENG-407 was superseded by ENG-408',
    )

    // 6. ENG-409 (superseded in-place OpenCode) -> warning + fresh --prompt seeded with read_task
    const before6 = output.allText().length
    input.write('j')
    await new Promise((r) => setTimeout(r, 15))
    input.write('a')
    await waitForTakeoverCount(6)
    expect(takeoverCalls[5]?.command).toBe('opencode')
    expect(takeoverCalls[5]?.args[0]).toBe('--prompt')
    expect(takeoverCalls[5]?.args[1]).toContain('read_task')
    expect(takeoverCalls[5]?.args[1]).toContain('t-409')
    expect(takeoverCalls[5]?.args[1]).toContain('ENG-410')
    expect(stripAnsi(output.allText().slice(before6))).toContain(
      'Warning: In-place OpenCode run for ENG-409 was superseded by ENG-410',
    )

    // 7. ENG-411 (isolated worktree Codex) -> unaffected, still uses codex resume --last directly with no warning
    const before7 = output.allText().length
    input.write('j')
    await new Promise((r) => setTimeout(r, 15))
    input.write('a')
    await waitForTakeoverCount(7)
    expect(takeoverCalls[6]).toMatchObject({
      command: 'codex',
      args: ['resume', '--last'],
      cwd: isolatedWorktree,
    })
    expect(stripAnsi(output.allText().slice(before7))).not.toContain('Warning:')

    input.write('q')
    await sessionPromise
  })

  it('stays silent in browse-only TUI while displaying remote listeners, and heartbeats/deregisters cleanly when runner is active (ENG-388)', async () => {
    const repoDir = makeTempDir()
    const configDir = makeTempDir()
    const projectId = '11111111-1111-4111-8111-111111111111'
    const boardId = '22222222-2222-4222-8222-222222222222'
    const board = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId,
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer', 'reviewer'],
      tasks: [],
    })
    // Seed a remote /supersonic-worker Skill listener + an events/stream listener
    board.heartbeatListener({
      worker_id: 'skill:remote-1',
      source: 'skill',
      mode: 'poll',
      poll_interval_seconds: 300,
      roles: ['reviewer'],
      owner_handle: 'alice',
      ttl_seconds: 600,
    })
    board.heartbeatListener({
      worker_id: 'stream:remote-2',
      source: 'stream',
      mode: 'live',
      roles: ['developer'],
      owner_handle: 'bob',
      ttl_seconds: 120,
    })

    server.use(...board.createHandlers())

    // Save local runner config so R can start the runner on demand
    saveProjectConfig(repoDir, { project_id: projectId, board_id: boardId })
    saveLocalConfig(repoDir, {
      runner: {
        boards: {
          [boardId]: {
            enabled: true,
            roles: {
              developer: { agent: 'codex', max_concurrency: 1, worktree: false },
            },
          },
        },
      },
    })

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok' })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId,
      boardId,
      snapshot: {
        board: board.getBoardMetadata(),
        tasks: [],
      },
      runnerConfigured: true,
    })

    const input = new MockTtyInput()
    const output = new MockTtyOutput(120, 32)
    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId,
      boardId,
      cwd: repoDir,
      configDir,
      env: { COLORTERM: 'truecolor' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      listenersPollMs: 0,
      input,
      output,
      spawner: () => ({ waitForExit: async () => ({ exitCode: 0 }) }),
      signalTarget: new EventEmitter(),
    })

    // Wait for browse-only startup fetch + SSE stream open
    await waitUntilCondition(() => board.streamRequests.length >= 1)
    await waitUntilCondition(() => stripAnsi(output.allText()).includes('developer 1'))

    // 1. Browse-only silence: ZERO tui heartbeats sent and events/stream opted out (`presence: false`)
    expect(board.streamRequests[0]?.presence).toBe(false)
    expect(board.listenerHeartbeats.filter((h) => h.source === 'tui')).toHaveLength(0)
    expect(board.listListeners().listeners.map((l) => l.worker_id)).toEqual([
      'skill:remote-1',
      'stream:remote-2',
    ])

    // Board (1) header shows remote listeners
    const boardPlain = stripAnsi(output.allText())
    expect(boardPlain).toContain('Listeners')
    expect(boardPlain).toContain('developer 1')
    expect(boardPlain).toContain('reviewer 1')

    // Switch to Workers (4) -> shows remote Skill + Stream listeners
    const beforeWorkers = output.allText().length
    input.write('4')
    await waitUntilCondition(() =>
      stripAnsi(output.allText().slice(beforeWorkers)).includes('Board listeners'),
    )
    const workersPlain = stripAnsi(output.allText().slice(beforeWorkers))
    expect(workersPlain).toContain('Skill')
    expect(workersPlain).toContain('Poll · 5m')
    expect(workersPlain).toContain('@alice')
    expect(workersPlain).toContain('Stream')
    expect(workersPlain).toContain('@bob')

    // 2. Press R to toggle runner ON -> emits explicit TUI heartbeat and renders TUI (local)
    const beforeRun = output.allText().length
    input.write('R')
    await waitUntilCondition(
      () => board.listenerHeartbeats.filter((h) => h.source === 'tui').length >= 1,
    )
    await waitUntilCondition(() =>
      stripAnsi(output.allText().slice(beforeRun)).includes('TUI (local)'),
    )

    const tuiHeartbeat = board.listenerHeartbeats.find((h) => h.source === 'tui')
    expect(tuiHeartbeat).toMatchObject({
      source: 'tui',
      mode: 'live',
      roles: ['developer'],
      ttl_seconds: 120,
    })
    expect(board.listListeners().role_counts).toEqual({ developer: 2, reviewer: 1 })

    // 3. Quit TUI -> runner deregisters its TUI listener cleanly, leaving only remote listeners
    input.write('q')
    await sessionPromise

    expect(board.listenerStops).toContain(tuiHeartbeat!.worker_id)
    expect(board.listListeners().listeners.map((l) => l.worker_id)).toEqual([
      'skill:remote-1',
      'stream:remote-2',
    ])
  })

  it('clears stale listeners on board switch, refreshes listeners on Calendar jump, and refreshes on SSE resync (ENG-388)', async () => {
    const repoDir = makeTempDir()
    const configDir = makeTempDir()
    const projectId = '11111111-1111-4111-8111-111111111111'
    const boardAId = '22222222-2222-4222-8222-222222222222'
    const boardBId = '33333333-3333-4333-8333-333333333333'

    const boardA = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId: boardAId,
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer', 'reviewer'],
      tasks: [
        {
          id: 'task-eng-1',
          key: 'ENG-1',
          title: 'Calendar linked task',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    const boardB = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId: boardBId,
      boardName: 'Content',
      boardKey: 'CNT',
      roles: ['writer'],
      tasks: [],
    })

    boardA.heartbeatListener({
      worker_id: 'skill:eng-1',
      source: 'skill',
      mode: 'live',
      roles: ['developer'],
      owner_handle: 'alice',
      ttl_seconds: 600,
    })
    boardB.heartbeatListener({
      worker_id: 'skill:cnt-1',
      source: 'skill',
      mode: 'live',
      roles: ['writer'],
      owner_handle: 'bob',
      ttl_seconds: 600,
    })

    const project = new FakeProject({
      endpoint: TEST_MCP,
      projectId,
      boards: [boardA, boardB],
    })

    const boardBListenersGate = createGate()
    let boardBListenersRequested = 0
    let boardAListenersRequested = 0

    server.use(
      http.get(
        `${TEST_SERVER}/api/v1/projects/${projectId}/boards/${boardBId}/listeners`,
        async () => {
          boardBListenersRequested += 1
          if (boardBListenersRequested === 1) {
            await boardBListenersGate.promise
          }
          return HttpResponse.json(boardB.listListeners())
        },
      ),
      http.get(`${TEST_SERVER}/api/v1/projects/${projectId}/boards/${boardAId}/listeners`, () => {
        boardAListenersRequested += 1
        return HttpResponse.json(boardA.listListeners())
      }),
      http.get(`${TEST_SERVER}/api/v1/projects/${projectId}/calendar/events`, () =>
        HttpResponse.json({
          items: [
            {
              id: 'ev-1',
              title: 'Ship ENG-1',
              starts_at: '2099-12-28T10:00:00.000Z',
              ends_at: '2099-12-28T11:00:00.000Z',
              document_id: null,
              task_ids: ['task-eng-1'],
            },
          ],
          next: null,
        }),
      ),
      http.get(`${TEST_SERVER}/api/v1/projects/${projectId}/pages`, () =>
        HttpResponse.json({ items: [], next: null }),
      ),
      ...project.createHandlers(),
    )

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok' })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId,
      boardId: boardAId,
      snapshot: {
        board: boardA.getBoardMetadata(),
        tasks: boardA.listTasks().items,
      },
    })

    const input = new MockTtyInput()
    const output = new MockTtyOutput(120, 32)
    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId,
      boardId: boardAId,
      watchedBoardMeta: [
        { id: boardAId, key: 'ENG', name: 'Engineering' },
        { id: boardBId, key: 'CNT', name: 'Content' },
      ],
      cwd: repoDir,
      configDir,
      env: { COLORTERM: 'truecolor' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      listenersPollMs: 0,
      eventStreamOptions: { reconnectMinMs: 20, reconnectMaxMs: 40 },
      input,
      output,
      spawner: () => ({ waitForExit: async () => ({ exitCode: 0 }) }),
      signalTarget: new EventEmitter(),
    })

    await waitUntilCondition(() => stripAnsi(output.allText()).includes('developer 1'))
    expect(boardAListenersRequested).toBeGreaterThanOrEqual(1)

    // 1. Switch to Board B via switcher (`b`, Down, Enter) while Board B listeners fetch is held
    const beforeSwitch = output.allText().length
    input.write('b')
    await waitUntilCondition(() =>
      stripAnsi(output.allText().slice(beforeSwitch)).includes('Content'),
    )
    const afterPicker = output.allText().length
    input.write('\u001b[B\r')
    await waitUntilCondition(() => boardBListenersRequested >= 1)
    await waitUntilCondition(() =>
      stripAnsi(output.allText().slice(afterPicker)).includes('Switched board to Content'),
    )
    // While Board B listeners are still loading, Board A's `developer 1` MUST NOT leak onto Board B
    const switchedMidFlight = stripAnsi(output.allText().slice(afterPicker))
    const contentFrameStart = switchedMidFlight.lastIndexOf('Content · CNT')
    expect(contentFrameStart).toBeGreaterThanOrEqual(0)
    expect(switchedMidFlight.slice(contentFrameStart)).not.toContain('developer 1')

    // Release Board B listeners -> displays Board B's writer listener
    const beforeBoardBReady = output.allText().length
    boardBListenersGate.resolve()
    await waitUntilCondition(() =>
      stripAnsi(output.allText().slice(beforeBoardBReady)).includes('writer 1'),
    )

    // 2. Switch to Calendar (`3`) and press `g` to jump to ENG-1 on Board A -> triggers listener refresh for Board A
    const boardACountBeforeJump = boardAListenersRequested
    boardA.heartbeatListener({
      worker_id: 'skill:eng-2',
      source: 'skill',
      mode: 'live',
      roles: ['reviewer'],
      owner_handle: 'carol',
      ttl_seconds: 600,
    })
    const beforeCalendar = output.allText().length
    input.write('3')
    await waitUntilCondition(() =>
      stripAnsi(output.allText().slice(beforeCalendar)).includes('Ship ENG-1'),
    )
    const beforeJump = output.allText().length
    input.write('g')
    await waitUntilCondition(() => boardAListenersRequested > boardACountBeforeJump)
    await waitUntilCondition(() =>
      stripAnsi(output.allText().slice(beforeJump)).includes('reviewer 1'),
    )

    // 3. Drop SSE stream to force reconnect + onResync -> fetches updated listeners on Board A
    const boardACountBeforeResync = boardAListenersRequested
    boardA.heartbeatListener({
      worker_id: 'skill:eng-3',
      source: 'skill',
      mode: 'live',
      roles: ['developer'],
      owner_handle: 'dave',
      ttl_seconds: 600,
    })
    const beforeResync = output.allText().length
    project.closeStreams()
    await waitUntilCondition(() => boardAListenersRequested > boardACountBeforeResync)
    await waitUntilCondition(() =>
      stripAnsi(output.allText().slice(beforeResync)).includes('developer 2'),
    )

    input.write('q')
    await sessionPromise
  })

  it('awaits prior retired runner stopAll() deregistration when quitting immediately after runner reconfigure (ENG-388)', async () => {
    const repoDir = makeTempDir()
    const configDir = makeTempDir()
    const projectId = '11111111-1111-4111-8111-111111111111'
    const boardId = '22222222-2222-4222-8222-222222222222'
    const board = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId,
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer', 'reviewer'],
      tasks: [],
    })

    saveProjectConfig(repoDir, { project_id: projectId, board_id: boardId })
    saveLocalConfig(repoDir, {
      runner: {
        boards: {
          [boardId]: {
            enabled: true,
            roles: {
              developer: { agent: 'codex', max_concurrency: 1, worktree: false },
            },
          },
        },
      },
    })

    let firstWorkerId: string | null = null
    const firstStopGate = createGate()
    let firstStopStarted = false
    let firstStopFinished = false

    server.use(
      http.delete(
        `${TEST_SERVER}/api/v1/projects/${projectId}/boards/${boardId}/listeners/:workerId`,
        async ({ params }) => {
          const workerId = decodeURIComponent(String(params['workerId'] ?? ''))
          if (firstWorkerId && workerId === firstWorkerId && !firstStopFinished) {
            firstStopStarted = true
            await firstStopGate.promise
            firstStopFinished = true
          }
          return HttpResponse.json(board.stopListener(workerId))
        },
      ),
      ...board.createHandlers(),
    )

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok' })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId,
      boardId,
      snapshot: {
        board: board.getBoardMetadata(),
        tasks: [],
      },
      runnerConfigured: true,
    })

    const input = new MockTtyInput()
    const output = new MockTtyOutput(120, 32)
    let sessionSettled = false
    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId,
      boardId,
      cwd: repoDir,
      configDir,
      env: { COLORTERM: 'truecolor' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      autoStartRunner: true,
      listenersPollMs: 0,
      isBinaryInstalled: () => true,
      input,
      output,
      spawner: () => ({ waitForExit: async () => ({ exitCode: 0 }) }),
      signalTarget: new EventEmitter(),
    }).finally(() => {
      sessionSettled = true
    })

    // 1. Wait for runner 1 to register its heartbeat
    await waitUntilCondition(() => board.listenerHeartbeats.length >= 1)
    firstWorkerId = board.listenerHeartbeats[0]!.worker_id

    // 2. Open runner setup (`C`) and press Enter (Save & Start) -> retires runner 1 and starts runner 2
    const beforeSetup = output.allText().length
    input.write('C')
    await waitUntilCondition(() =>
      stripAnsi(output.allText().slice(beforeSetup)).includes('Runner Setup'),
    )
    input.write('\r')

    await waitUntilCondition(() => firstStopStarted)
    await waitUntilCondition(() =>
      board.listenerHeartbeats.some((h) => h.worker_id !== firstWorkerId),
    )
    const secondWorkerId = board.listenerHeartbeats.find(
      (h) => h.worker_id !== firstWorkerId,
    )!.worker_id

    // 3. Immediately press `q` while runner 1's DELETE is still pending
    input.write('q')
    await waitUntilCondition(() => board.listenerStops.includes(secondWorkerId))
    // Session MUST still be waiting on runner 1's stopAll() before exiting
    expect(sessionSettled).toBe(false)

    // Release runner 1's DELETE -> session finishes with BOTH workers cleanly deregistered
    firstStopGate.resolve()
    await sessionPromise

    expect(firstStopFinished).toBe(true)
    expect(board.listenerStops).toContain(firstWorkerId)
    expect(board.listenerStops).toContain(secondWorkerId)
    expect(board.listListeners().listeners).toHaveLength(0)
  })

  it('refreshes visible Done/All-with-Done and invalidates hidden Done on live SSE board.updated events without redundant fetches (ENG-407)', async () => {
    const repoDir = makeTempDir()
    const configDir = makeTempDir()
    const input = new MockTtyInput()
    const output = new MockTtyOutput(100, 26)
    const signalTarget = new EventEmitter()

    const board = {
      id: 'b-1',
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer', 'reviewer'],
      stage_order: ['Ready', 'In progress', 'Done'],
      statuses: {
        Ready: { kind: 'claimable' as const, role: null },
        'In progress': { kind: 'working' as const, role: null },
        Done: { kind: 'completed' as const, role: null },
      },
    }

    const activeTasks = [
      {
        id: 't-active-1',
        key: 'ENG-1',
        title: 'Active task 1',
        status: 'Ready',
        role: 'developer',
        assignee_kind: 'role' as const,
        leased: false,
        blockers: [] as string[],
        prerequisites: [] as string[],
      },
    ]

    const buildDonePageItems = (start: number, count: number, label: string) =>
      Array.from({ length: count }, (_, idx) => ({
        id: `done-${String(start + idx)}`,
        key: `${board.key}-${String(200 + start + idx)}`,
        title: `${label} ${String(start + idx)}`,
        status: 'Done',
        role: 'developer',
        assignee_kind: 'role' as const,
        leased: false,
        blockers: [] as string[],
        prerequisites: [] as string[],
      }))

    let serverDoneTotal = 9
    let serverDonePage1 = buildDonePageItems(1, 9, 'Done initial')
    let serverDoneNext: string | null = null
    let serverDonePage2 = buildDonePageItems(11, 10, 'Done page2')
    const doneRequests: Array<{ cursor: string | null }> = []
    let activeRefreshes = 0

    let pushSseEvent: ((ev: { eventId: string; payload: Record<string, unknown> }) => void) | null =
      null

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          const encoder = new TextEncoder()
          const stream = new ReadableStream<Uint8Array>({
            start(streamCtrl) {
              streamCtrl.enqueue(encoder.encode('event: open\ndata: {"cursor":"cur-0"}\n\n'))
              let cursorIdx = 0
              pushSseEvent = ({ eventId, payload }) => {
                cursorIdx += 1
                streamCtrl.enqueue(
                  encoder.encode(
                    [
                      'event: message',
                      `id: cur-${String(cursorIdx)}`,
                      `data: ${JSON.stringify({
                        jsonrpc: '2.0',
                        method: 'notifications/events/event',
                        params: {
                          event: 'board.updated',
                          eventId,
                          occurredAt: '2026-12-31T04:00:00Z',
                          payload,
                        },
                      })}`,
                      '',
                      '',
                    ].join('\n'),
                  ),
                )
              }
              request.signal.addEventListener(
                'abort',
                () => {
                  try {
                    streamCtrl.close()
                  } catch {
                    // Already closed
                  }
                },
                { once: true },
              )
            },
          })
          return new HttpResponse(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          })
        }
        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
      }),
      ...createRestHandlers(
        {
          listTasks: (_projectId, url) => {
            const stage = url.searchParams.get('stage')
            const cursor = url.searchParams.get('cursor')
            const stageCounts = { Ready: 1, 'In progress': 0, Done: serverDoneTotal }
            if (stage === 'Done') {
              doneRequests.push({ cursor })
              if (cursor === 'done-p2') {
                return {
                  board,
                  items: serverDonePage2,
                  next: null,
                  total: serverDoneTotal,
                  stage_counts: stageCounts,
                }
              }
              return {
                board,
                items: serverDonePage1,
                next: serverDoneNext,
                total: serverDoneTotal,
                stage_counts: stageCounts,
              }
            }
            activeRefreshes += 1
            return {
              board,
              items: activeTasks,
              next: null,
              total: activeTasks.length,
              stage_counts: stageCounts,
            }
          },
        },
        TEST_SERVER,
      ),
    )

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok' })
    const initialState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: {
        board,
        tasks: activeTasks,
        stage_counts: { Ready: 1, 'In progress': 0, Done: 9 },
      },
    })

    const sessionPromise = runInteractiveTuiSession({
      initialState,
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd: repoDir,
      configDir,
      env: {},
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      listenersPollMs: 0,
      input,
      output,
      signalTarget,
    })

    await waitUntilCondition(() => pushSseEvent !== null)

    // 1. Switch to Done tab (All -> Ready -> In progress -> Done) -> loads 9 items, nextCursor: null
    input.write('lll')
    await waitUntilCondition(() => doneRequests.length === 1)
    await waitUntilCondition(() => stripAnsi(output.allText()).includes('Done initial 1'))

    // 2. Emit unrelated active-stage board.updated (Ready only, Done count stays 9) -> NO extra Done fetch
    const refreshesBeforeUnrelated = activeRefreshes
    pushSseEvent!({
      eventId: 'ev-ready-only',
      payload: { board_id: 'b-1', affected_stages: ['Ready'] },
    })
    await waitUntilCondition(() => activeRefreshes > refreshesBeforeUnrelated)
    await new Promise((r) => setTimeout(r, 40))
    expect(doneRequests).toHaveLength(1)

    // 3. Emit live board.updated with stage_counts.Done = 22 while Done tab is active -> reloads Done + regains nextCursor
    serverDoneTotal = 22
    serverDonePage1 = buildDonePageItems(1, 10, 'Done live22')
    serverDoneNext = 'done-p2'
    const markBeforeLive22 = output.allText().length
    pushSseEvent!({
      eventId: 'ev-done-22',
      payload: { board_id: 'b-1', affected_stages: ['In progress', 'Done'] },
    })
    await waitUntilCondition(() => doneRequests.length === 2)
    await waitUntilCondition(() => {
      const text = stripAnsi(output.allText().slice(markBeforeLive22))
      return text.includes('Done live22 1') && text.includes('1/10+')
    })

    // Scrolling to bottom (G) triggers infinite scroll via regained nextCursor ('done-p2')
    const markBeforePage2 = output.allText().length
    input.write('G')
    await waitUntilCondition(
      () => doneRequests.length === 3 && doneRequests[2]?.cursor === 'done-p2',
    )
    await waitUntilCondition(() =>
      stripAnsi(output.allText().slice(markBeforePage2)).includes('Done page2 11'),
    )

    // 4. Switch away to Ready (`hh`), emit board.updated with Done = 25 -> ZERO Done fetches while hidden
    input.write('hh')
    await new Promise((r) => setTimeout(r, 20))
    serverDoneTotal = 25
    serverDonePage1 = buildDonePageItems(1, 10, 'Done hidden25')
    serverDoneNext = 'done-p2'
    const refreshesBeforeHidden = activeRefreshes
    pushSseEvent!({
      eventId: 'ev-done-25',
      payload: { board_id: 'b-1', affected_stages: ['Done'] },
    })
    await waitUntilCondition(() => activeRefreshes > refreshesBeforeHidden)
    await new Promise((r) => setTimeout(r, 40))
    expect(doneRequests).toHaveLength(3)

    // Switching back to Done (`ll`) immediately fetches fresh page 1 instead of stale cached items
    const markBeforeReturn = output.allText().length
    input.write('ll')
    await waitUntilCondition(() => doneRequests.length === 4 && doneRequests[3]?.cursor === null)
    await waitUntilCondition(() =>
      stripAnsi(output.allText().slice(markBeforeReturn)).includes('Done hidden25 1'),
    )

    // 5. Switch to All (`a`), toggle `d` on (includeDoneInAll: true) -> live update refreshes Done immediately
    input.write('ad')
    await new Promise((r) => setTimeout(r, 30))
    serverDoneTotal = 26
    serverDonePage1 = buildDonePageItems(1, 10, 'Done all-visible26')
    const markBeforeAllVisible = output.allText().length
    pushSseEvent!({
      eventId: 'ev-done-26',
      payload: { board_id: 'b-1', affected_stages: ['Done'] },
    })
    await waitUntilCondition(() => doneRequests.length === 5)
    await waitUntilCondition(() =>
      stripAnsi(output.allText().slice(markBeforeAllVisible)).includes('Done all-visible26 1'),
    )

    // 6. Toggle `d` off (includeDoneInAll: false) -> live update invalidates without fetching, then `d` on fetches fresh
    input.write('d')
    await new Promise((r) => setTimeout(r, 20))
    serverDoneTotal = 27
    serverDonePage1 = buildDonePageItems(1, 10, 'Done all-toggle27')
    const refreshesBeforeToggleOff = activeRefreshes
    pushSseEvent!({
      eventId: 'ev-done-27',
      payload: { board_id: 'b-1', affected_stages: ['Done'] },
    })
    await waitUntilCondition(() => activeRefreshes > refreshesBeforeToggleOff)
    await new Promise((r) => setTimeout(r, 40))
    expect(doneRequests).toHaveLength(5)

    const markBeforeToggleOn = output.allText().length
    input.write('d')
    await waitUntilCondition(() => doneRequests.length === 6)
    await waitUntilCondition(() =>
      stripAnsi(output.allText().slice(markBeforeToggleOn)).includes('Done all-toggle27 1'),
    )

    // 7. All (includeDoneInAll: true) -> switch to Ready (`l`) -> live invalidation -> switch back to All (`h`) reloads Done
    input.write('l')
    await new Promise((r) => setTimeout(r, 20))
    serverDoneTotal = 28
    serverDonePage1 = buildDonePageItems(1, 10, 'Done all-return28')
    const refreshesBeforeAllReturn = activeRefreshes
    pushSseEvent!({
      eventId: 'ev-done-28',
      payload: { board_id: 'b-1', affected_stages: ['Done'] },
    })
    await waitUntilCondition(() => activeRefreshes > refreshesBeforeAllReturn)
    await new Promise((r) => setTimeout(r, 40))
    expect(doneRequests).toHaveLength(6)

    const markBeforeBackToAll = output.allText().length
    input.write('h')
    await waitUntilCondition(() => doneRequests.length === 7 && doneRequests[6]?.cursor === null)
    await waitUntilCondition(() =>
      stripAnsi(output.allText().slice(markBeforeBackToAll)).includes('Done all-return28 1'),
    )

    input.write('q')
    await sessionPromise
  })

  it('re-invokes background update checks periodically while TUI stays open (respecting 4h TTL & opt-outs) and live-refreshes staged badge', async () => {
    const cwd = makeTempDir()
    const cacheDir = makeTempDir()
    const otaStatePath = join(cacheDir, 'cli-ota', 'install-1', 'result.json')
    mkdirSync(dirname(otaStatePath), { recursive: true })
    writeFileSync(
      otaStatePath,
      JSON.stringify({ checkedAt: Date.now(), status: 'current', latestVersion: '0.54.0' }),
    )

    let npmChecks = 0
    let publishNewVersion = false
    server.use(
      http.post(TEST_MCP, () => new HttpResponse(null, { status: 405 })),
      http.get(`${TEST_SERVER}/api/v1/projects/p-1/boards/b-1/tasks`, () =>
        HttpResponse.json({
          board: sampleSnapshot.board,
          items: sampleSnapshot.tasks,
          next: null,
          total: sampleSnapshot.tasks.length,
        }),
      ),
      http.get('https://registry.npmjs.org/@supersonic-hq%2Fcli/latest', () => {
        npmChecks += 1
        return HttpResponse.json({
          name: '@supersonic-hq/cli',
          version: publishNewVersion ? '0.55.0' : '0.54.0',
        })
      }),
    )

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok' })
    const input = new MockTtyInput()
    const output = new MockTtyOutput(120, 30)

    const sessionPromise = runInteractiveTuiSession({
      initialState: createInitialCockpitState({
        serverUrl: TEST_SERVER,
        projectId: 'p-1',
        boardId: 'b-1',
        snapshot: sampleSnapshot,
      }),
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd,
      configDir: cacheDir,
      cacheDir,
      env: {},
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      updateChannel: 'npm',
      otaStatePath,
      autoUpdateAllowed: true,
      currentVersion: '0.54.0',
      updatePollMs: 25,
      eventStreamOptions: { maxFallbackPolls: 0, fallbackPollMs: 60_000 },
    })

    // Initially current -> periodic check sees 0.54.0, no update badge
    await waitUntilCondition(() => npmChecks >= 1)
    expect(stripAnsi(output.allText())).not.toContain('v0.55.0')

    // New release publishes while TUI is open -> badge shows `↑ v0.55.0 · U update`
    publishNewVersion = true
    await waitUntilCondition(() => stripAnsi(output.allText()).includes('↑ v0.55.0 · U update'))

    // If cli-ota result.json later transitions to status: 'updated' -> badge upgrades to `↑ v0.55.0 ready · U reload`
    writeFileSync(
      otaStatePath,
      JSON.stringify({ checkedAt: Date.now(), status: 'updated', latestVersion: '0.55.0' }),
    )
    await waitUntilCondition(() =>
      stripAnsi(output.allText()).includes('↑ v0.55.0 ready · U reload'),
    )

    // Pressing U immediately reloads without confirmation!
    input.write('U')
    const exitResult = await sessionPromise
    expect(exitResult).toEqual({
      reloaded: true,
      reloadRequest: {
        boardId: 'b-1',
        runnerEnabled: false,
        noticeKind: 'staged',
        targetVersion: '0.55.0',
      },
    })

    // Verify periodic timer was cleared cleanly on reload
    const checksAtExit = npmChecks
    await new Promise((r) => setTimeout(r, 70))
    expect(npmChecks).toBe(checksAtExit)

    // Pending-while-open: pressing U while noticeKind is 'available' returns noticeKind: 'available'
    const availInput = new MockTtyInput()
    const availOutput = new MockTtyOutput(120, 30)
    const availPromise = runInteractiveTuiSession({
      initialState: createInitialCockpitState({
        serverUrl: TEST_SERVER,
        projectId: 'p-1',
        boardId: 'b-1',
        snapshot: sampleSnapshot,
        updateNotice: { kind: 'available', version: '0.55.0' },
      }),
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd,
      configDir: cacheDir,
      cacheDir,
      env: {},
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input: availInput,
      output: availOutput,
      updateChannel: 'npm',
      autoUpdateAllowed: true,
      currentVersion: '0.54.0',
      eventStreamOptions: { maxFallbackPolls: 0, fallbackPollMs: 60_000 },
    })
    await waitUntilCondition(() =>
      stripAnsi(availOutput.allText()).includes('↑ v0.55.0 · U update'),
    )
    availInput.write('U')
    const availExit = await availPromise
    expect(availExit).toEqual({
      reloaded: true,
      reloadRequest: {
        boardId: 'b-1',
        runnerEnabled: false,
        noticeKind: 'available',
        targetVersion: '0.55.0',
      },
    })

    // Opt-out via SUPERSONIC_NO_AUTO_UPDATE=1 suppresses periodic checks
    const checksBeforeOptOut = npmChecks
    const optOutInput = new MockTtyInput()
    const optOutOutput = new MockTtyOutput(120, 30)
    const optOutPromise = runInteractiveTuiSession({
      initialState: createInitialCockpitState({
        serverUrl: TEST_SERVER,
        projectId: 'p-1',
        boardId: 'b-1',
        snapshot: sampleSnapshot,
      }),
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd,
      configDir: cacheDir,
      cacheDir,
      env: { SUPERSONIC_NO_AUTO_UPDATE: '1' },
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input: optOutInput,
      output: optOutOutput,
      updateChannel: 'npm',
      otaStatePath,
      autoUpdateAllowed: true,
      currentVersion: '0.54.0',
      updatePollMs: 20,
      eventStreamOptions: { maxFallbackPolls: 0, fallbackPollMs: 60_000 },
    })
    await new Promise((r) => setTimeout(r, 60))
    optOutInput.write('q')
    const optOutExit = await optOutPromise
    expect(optOutExit).toEqual({ reloaded: false })
    expect(npmChecks).toBe(checksBeforeOptOut)
  })

  it('handles one-key U reload cleanly: ignored in modals or unstaged, preserves detached headless workers & runner ON state', async () => {
    const cwd = makeGitTempDir()
    const cacheDir = makeTempDir()
    saveLocalConfig(cwd, {
      runner: {
        boards: {
          'b-1': {
            enabled: true,
            roles: {
              developer: { agent: 'codex', max_concurrency: 1 },
            },
          },
        },
      },
    })

    const fakeBoard = new FakeBoard({
      endpoint: TEST_MCP,
      projectId: 'p-1',
      boardId: 'b-1',
      roles: ['developer'],
      tasks: [
        {
          id: 't-1',
          key: 'ENG-1',
          title: 'Active task during reload',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...fakeBoard.createHandlers())

    const client = new SupersonicRestClient({ serverUrl: TEST_SERVER, token: 'tok' })
    const input = new MockTtyInput()
    const output = new MockTtyOutput(120, 30)
    const killedPids: number[] = []
    let workerStarted = false
    const workerExitGate = createGate()

    const initialSnap = fakeBoard.listTasks({ include_completed: false })
    const sessionPromise = runInteractiveTuiSession({
      initialState: createInitialCockpitState({
        serverUrl: TEST_SERVER,
        projectId: 'p-1',
        boardId: 'b-1',
        snapshot: {
          board: initialSnap.board,
          tasks: initialSnap.items,
          stage_counts: initialSnap.stage_counts,
        },
        runnerConfigured: true,
        updateNotice: { kind: 'staged', version: '0.55.0' },
      }),
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd,
      configDir: cacheDir,
      cacheDir,
      env: {},
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      autoStartRunner: true,
      killProcess: (pid) => {
        killedPids.push(pid)
        return true
      },
      spawner: () => {
        workerStarted = true
        return {
          pid: 55123,
          waitForExit: async () => {
            await workerExitGate.promise
            return { exitCode: 0, signal: null }
          },
        }
      },
      worktreeProvider: {
        ensureWorktree: async ({ taskKey }) => ({
          path: join(cwd, '.supersonic', 'worktrees', taskKey),
          inPlace: false,
          created: true,
          bootstrapped: false,
        }),
        isClean: async () => true,
        removeWorktree: async () => ({ removed: true }),
      },
      eventStreamOptions: { maxFallbackPolls: 0, fallbackPollMs: 60_000 },
    })

    // Wait for runner to dispatch the worker
    await waitUntilCondition(() => workerStarted)

    // Opening Help (?) and pressing U must NOT trigger reload
    input.write('?')
    await waitUntilCondition(() => stripAnsi(output.allText()).includes('Refresh / reload update'))
    input.write('U')
    await new Promise((r) => setTimeout(r, 30))

    // Close Help (Esc), then press U in normal view -> immediate reload preserving runner ON state
    input.write('\u001b')
    await new Promise((r) => setTimeout(r, 20))
    input.write('U')

    const result = await sessionPromise
    expect(result).toEqual({
      reloaded: true,
      reloadRequest: {
        boardId: 'b-1',
        runnerEnabled: true,
        noticeKind: 'staged',
        targetVersion: '0.55.0',
      },
    })
    // Terminal raw mode and alt screen cleanly torn down
    expect(input.rawModeCalls[input.rawModeCalls.length - 1]).toBe(false)
    expect(output.allText()).toContain(LEAVE_ALT_SCREEN)
    // Detached headless runner worker MUST remain running (never killed!)
    expect(killedPids).toEqual([])

    workerExitGate.resolve()
  })

  it('ignores U reload while interactive takeover (a) is in progress and allows U after returning', async () => {
    const cwd = makeTempDir()
    const cacheDir = makeTempDir()
    const takeoverGate = createGate()
    let takeoverStarted = false
    let stopSignalSent = false

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(sampleSnapshot) }],
            },
          })
        }
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          result: { events: [], cursor: 'c-takeover-u', hasMore: false },
        })
      }),
    )

    const input = new MockTtyInput()
    const output = new MockTtyOutput(120, 30)
    const childReceivedInput: string[] = []
    // Mirror stdio: 'inherit' where the interactive child reads stdin while TUI is suspended
    const onChildInput = (chunk: Buffer) => {
      childReceivedInput.push(chunk.toString('utf8'))
    }
    const takeoverFn: InteractiveTakeoverFn = () => {
      takeoverStarted = true
      const child = new EventEmitter() as EventEmitter & BackgroundChildProcess
      input.on('data', onChildInput)
      input.resume()
      void takeoverGate.promise.then(() => {
        input.off('data', onChildInput)
        child.emit('exit', 0, null)
      })
      return child
    }

    const client = new McpClient({ endpoint: TEST_MCP, token: 'tok' })
    const baseState = createInitialCockpitState({
      serverUrl: TEST_SERVER,
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
      initialView: 'workers',
      updateNotice: { kind: 'staged', version: '0.55.0' },
    })

    let sessionSettled = false
    const sessionPromise = runInteractiveTuiSession({
      initialState: {
        ...baseState,
        workers: [
          {
            taskId: 't-running',
            taskKey: 'ENG-451',
            role: 'developer',
            agent: 'codex',
            runId: 'run-451',
            worktreePath: join(cwd, '.supersonic', 'worktrees', 'ENG-451'),
            state: 'working',
            host: 'headless',
            target: join(cwd, '.supersonic', 'runs', 'ENG-451.log'),
            logPath: join(cwd, '.supersonic', 'runs', 'ENG-451.log'),
            pid: 70451,
            startedAt: Date.now(),
          },
        ],
      },
      client,
      endpoint: TEST_MCP,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      cwd,
      configDir: cacheDir,
      cacheDir,
      env: {},
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
      emitOscStatus: false,
      input,
      output,
      takeoverProcess: takeoverFn,
      takeoverStopTimeoutMs: 80,
      killProcess: () => {
        stopSignalSent = true
        return true
      },
      eventStreamOptions: { maxFallbackPolls: 0, fallbackPollMs: 60_000 },
    }).then((res) => {
      sessionSettled = true
      return res
    })

    await new Promise((r) => setTimeout(r, 30))

    // 1. Trigger takeover on running worker (`a` -> confirm prompt -> `y`):
    //    During the stop grace window, takeoverInProgress is true while TUI still listens -> U is ignored
    input.write('a')
    await waitUntilCondition(() =>
      stripAnsi(output.allText()).includes('Stop headless run and take over'),
    )
    input.write('y')
    await waitUntilCondition(() => stopSignalSent)
    input.write('U')
    expect(sessionSettled).toBe(false)

    // 2. Once suspended into the interactive child, U goes to the child and does NOT reload TUI
    await waitUntilCondition(() => takeoverStarted)
    input.write('U')
    await waitUntilCondition(() => childReceivedInput.join('').includes('U'))
    await new Promise((r) => setTimeout(r, 40))
    expect(sessionSettled).toBe(false)

    // 3. Finish takeover and confirm TUI returns without reloading, then U reloads cleanly
    takeoverGate.resolve()
    await waitUntilCondition(() => stripAnsi(output.allText()).includes('Returned from ENG-451'))
    expect(sessionSettled).toBe(false)

    input.write('U')
    const exitResult = await sessionPromise
    expect(exitResult).toEqual({
      reloaded: true,
      reloadRequest: {
        boardId: 'b-1',
        runnerEnabled: false,
        noticeKind: 'staged',
        targetVersion: '0.55.0',
      },
    })
  })
})
