import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  McpClient,
  createInitialCockpitState,
  saveUserConfig,
  stripAnsi,
  type BoardSnapshot,
} from '@supersonic/core'
import { createTestServer, McpJsonRpcBodySchema } from '@supersonic/core/testing/msw'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  ENTER_ALT_SCREEN,
  HIDE_CURSOR,
  LEAVE_ALT_SCREEN,
  SHOW_CURSOR,
  readViewportSize,
  runInteractiveTuiSession,
  type TtyWritable,
} from './tui-session'

const TEST_SERVER = 'https://tui-session.supersonic.test'
const TEST_MCP = `${TEST_SERVER}/mcp`
const server = createTestServer()
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-tui-session-'))
  tempDirs.push(dir)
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

      // Open detail pane and resize from narrow 60x20 to wide 140x40 -> triggers side-by-side redraw
      input.write('\r')
      await new Promise((r) => setTimeout(r, 15))
      const countBeforeResize = output.chunks.length
      output.resize(140, 40)
      await new Promise((r) => setTimeout(r, 15))
      expect(output.chunks.length).toBeGreaterThan(countBeforeResize)
      const latestFrame = stripAnsi(output.chunks[output.chunks.length - 1] ?? '')
      expect(latestFrame).toContain(' │ ')
      expect(latestFrame).toContain('Detail · ENG-1')

      input.write(quitKey)
      await sessionPromise

      expect(input.rawModeCalls).toEqual([true, false])
      expect(input.isRaw).toBe(false)
      const fullOutput = output.allText()
      expect(fullOutput).toContain(`${ENTER_ALT_SCREEN}${HIDE_CURSOR}`)
      expect(fullOutput).toContain(`${SHOW_CURSOR}${LEAVE_ALT_SCREEN}`)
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
      expect(output.allText()).toContain(`${SHOW_CURSOR}${LEAVE_ALT_SCREEN}`)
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
    expect(output.allText()).toContain(`${ENTER_ALT_SCREEN}${HIDE_CURSOR}`)
    expect(output.allText()).toContain(`${SHOW_CURSOR}${LEAVE_ALT_SCREEN}`)
    expect(signalTarget.listenerCount('SIGINT')).toBe(0)
  })

  it('refreshes board via openBoard on r, refuses fake Runner: ON when unconfigured, and toggles real runner when configured', async () => {
    const configDir = makeTempDir()
    const repoDir = makeTempDir()
    let openBoardCount = 0
    let runnerEventStreams = 0

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          const rawEvents = body.params?.['events']
          if (
            Array.isArray(rawEvents) &&
            rawEvents.length === 1 &&
            rawEvents[0] === 'task.claimable'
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

    // 2. Press 'R' while runner.roles is empty -> never fakes Runner:ON
    input.write('R')
    await new Promise((r) => setTimeout(r, 25))
    const textAfterUnconfigured = output.allText()
    expect(textAfterUnconfigured).toContain('Runner unconfigured')
    expect(textAfterUnconfigured).toContain('config.json')
    expect(textAfterUnconfigured).not.toContain('Runner:ON')
    expect(runnerEventStreams).toBe(0)

    // 3. Configure runner.roles on disk and press 'R' -> starts real AutonomousQueueRunner!
    saveUserConfig(
      {
        custom_templates: {},
        runner: {
          cooldown_ms: 30_000,
          roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
        },
      },
      configDir,
    )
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

    // NO_COLOR=1 kept SGR color sequences out (only control sequences like alt screen / cursor / clear)
    const esc = '\u001b'
    const full = output.allText()
    const hasSgr = full
      .split(`${esc}[`)
      .slice(1)
      .some((part) => /^[0-9;]*m/.test(part))
    expect(hasSgr).toBe(false)
  })
})
