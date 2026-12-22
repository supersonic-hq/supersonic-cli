import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildAgentLaunchSpec, type AgentLaunchSpec } from './agent-clients'
import {
  PtyOutputRingBuffer,
  buildEnvWrappedArgv,
  buildWorkerLogPath,
  createUniversalPtySpawner,
  isPosixPtyHelperAvailable,
  readWorkerLogTail,
  readWorkerOutput,
  resolveEffectiveLaunchMode,
  resolvePtyBackend,
  stopWorkerTarget,
  type BunRuntimePtyApi,
  type BunTerminalInit,
  type BunTerminalInstance,
  type HeadlessChildProcess,
  type HeadlessSpawnFn,
} from './pty-spawner'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-pty-spawner-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

function makeSpec(cwd: string, overrides: Partial<AgentLaunchSpec> = {}): AgentLaunchSpec {
  return {
    agent: 'codex',
    mode: 'interactive',
    permissions: 'auto',
    command: 'codex',
    args: ['--sandbox', 'workspace-write', 'Work on ENG-253'],
    cwd,
    env: {
      SUPERSONIC_RUN_ID: 'run-253-abcdef',
      SUPERSONIC_TASK_ID: 'task-253',
      SUPERSONIC_TASK_KEY: 'ENG-253',
      SUPERSONIC_ROLE: 'developer',
    },
    prompt: 'Work on ENG-253',
    autoWiredBridge: false,
    ...overrides,
  }
}

describe('PtyOutputRingBuffer', () => {
  it('appends chunks, trims to maxBytes, and returns normalized line tails', () => {
    const buf = new PtyOutputRingBuffer({ maxBytes: 1024 })
    buf.append('line 1\r\nline 2\rline 3\n')
    expect(buf.getLines()).toEqual(['line 1', 'line 2', 'line 3'])
    expect(buf.getLines(2)).toEqual(['line 2', 'line 3'])
    expect(buf.getRaw()).toBe('line 1\r\nline 2\rline 3\n')

    const large = 'x'.repeat(1500)
    buf.append(large)
    expect(buf.getRaw().length).toBe(1024)

    buf.clear()
    expect(buf.getRaw()).toBe('')
    expect(buf.getLines()).toEqual([])
  })
})

describe('resolvePtyBackend', () => {
  it('selects headless for --headless, headless spec, non-TTY, CI, or Windows', () => {
    expect(resolvePtyBackend({ headless: true, isTty: true, hasBunTerminal: true })).toBe(
      'headless',
    )
    expect(resolvePtyBackend({ specMode: 'headless', isTty: true, hasBunTerminal: true })).toBe(
      'headless',
    )
    expect(resolvePtyBackend({ isTty: false, hasBunTerminal: true })).toBe('headless')
    expect(resolvePtyBackend({ isTty: true, env: { CI: 'true' }, hasBunTerminal: true })).toBe(
      'headless',
    )
    expect(resolvePtyBackend({ isTty: true, platform: 'win32', hasBunTerminal: true })).toBe(
      'headless',
    )
  })

  it('prefers bun-pty under Bun, node-pty under Node POSIX, and falls back to headless', () => {
    expect(
      resolvePtyBackend({
        isTty: true,
        platform: 'darwin',
        env: {},
        hasBunTerminal: true,
        hasPosixHelper: true,
      }),
    ).toBe('bun-pty')

    expect(
      resolvePtyBackend({
        isTty: true,
        platform: 'linux',
        env: {},
        hasBunTerminal: false,
        hasPosixHelper: true,
      }),
    ).toBe('node-pty')

    expect(
      resolvePtyBackend({
        isTty: true,
        platform: 'linux',
        env: {},
        hasBunTerminal: false,
        hasPosixHelper: false,
      }),
    ).toBe('headless')
  })
})

describe('createUniversalPtySpawner', () => {
  it('spawns via Bun.Terminal, tees output to ring buffer and log file, and supports write/resize/kill', async () => {
    const repoRoot = makeTempDir()
    const writes: Array<string | Uint8Array> = []
    const resizes: Array<{ cols: number; rows: number }> = []
    const killed: Array<NodeJS.Signals | number | undefined> = []
    let terminalInit: BunTerminalInit | undefined
    let resolveExited!: (code: number) => void
    let closed = false

    const fakeBunApi: BunRuntimePtyApi = {
      createTerminal(init) {
        terminalInit = init
        const term: BunTerminalInstance = {
          get closed() {
            return closed
          },
          write(data) {
            writes.push(data)
            return typeof data === 'string' ? data.length : data.byteLength
          },
          resize(cols, rows) {
            resizes.push({ cols, rows })
          },
          close() {
            closed = true
          },
        }
        return term
      },
      spawn(_cmd, _opts) {
        return {
          pid: 4242,
          exited: new Promise<number>((res) => {
            resolveExited = res
          }),
          kill(sig) {
            killed.push(sig)
          },
        }
      },
    }

    const spawner = createUniversalPtySpawner({
      repoRoot,
      isTty: true,
      platform: 'darwin',
      env: {},
      bunPtyApi: fakeBunApi,
    })

    const spec = makeSpec(repoRoot)
    const handle = await spawner.spawn(spec)
    expect(handle.interactive).toBe(true)
    expect(handle.pid).toBe(4242)
    expect(handle.target?.host).toBe('pty')
    expect(handle.target?.backend).toBe('bun-pty')

    const session = spawner.getSession(handle.target!.target)
    expect(session).toBeDefined()
    expect(spawner.getSessionByTaskId('task-253')).toBe(session)

    const liveChunks: string[] = []
    const unsub = session!.onData((chunk) => liveChunks.push(chunk))

    const encoder = new TextEncoder()
    terminalInit?.data?.(
      { write: () => 0, resize: () => undefined, close: () => undefined },
      encoder.encode('Agent booted\r\nClaiming ENG-253...\r\n'),
    )

    expect(liveChunks.join('')).toContain('Agent booted')
    expect(spawner.readOutput(handle.target!, 10)).toEqual({
      lines: ['Agent booted', 'Claiming ENG-253...'],
      source: 'pty',
    })

    session!.write('hello\n')
    session!.resize(140, 40)
    expect(writes).toEqual(['hello\n'])
    expect(resizes).toEqual([{ cols: 140, rows: 40 }])

    const stopRes = spawner.stopTarget(handle.target!)
    expect(stopRes.stopped).toBe(true)
    expect(killed).toEqual(['SIGTERM'])

    unsub()
    resolveExited(0)
    const exit = await handle.waitForExit()
    expect(exit.exitCode).toBe(0)
    expect(session!.closed).toBe(true)

    // Verify tee to .supersonic/runs/<task>-<run>.log
    const expectedLogPath = buildWorkerLogPath(repoRoot, 'ENG-253', 'run-253-abcdef')
    expect(existsSync(expectedLogPath)).toBe(true)
    const logContent = readFileSync(expectedLogPath, 'utf8')
    expect(logContent).toContain('Agent booted')
    expect(logContent).toContain('Claiming ENG-253...')
  })

  it('spawns a real POSIX PTY via the Node.js helper when Bun.Terminal is unavailable', async () => {
    if (process.platform === 'win32' || !isPosixPtyHelperAvailable()) {
      return
    }
    const repoRoot = makeTempDir()
    const spawner = createUniversalPtySpawner({
      repoRoot,
      isTty: true,
      platform: process.platform,
      env: { ...process.env, CI: '' },
      bunPtyApi: null,
      hasPosixHelper: true,
      cols: 96,
      rows: 28,
    })

    const spec = makeSpec(repoRoot, {
      command: 'python3',
      args: [
        '-c',
        'import os, sys; sz = os.get_terminal_size(); print(f"PTY={sys.stdout.isatty()} {sz.columns}x{sz.lines}")',
      ],
    })

    const handle = await spawner.spawn(spec)
    expect(handle.interactive).toBe(true)
    expect(handle.target?.host).toBe('pty')
    expect(handle.target?.backend).toBe('node-pty')

    const exit = await handle.waitForExit()
    expect(exit.exitCode).toBe(0)

    const session = spawner.getSession(handle.target!.target)!
    const output = session.getOutputTail(20).join('\n')
    expect(output).toContain('PTY=True 96x28')

    // Verify log file was teed
    const logLines = readWorkerLogTail(session.logPath, 20)
    expect(logLines.join('\n')).toContain('PTY=True 96x28')
  })

  it('falls back to headless subprocess when headless=true or non-TTY and writes log file', async () => {
    const repoRoot = makeTempDir()
    const mockChild = new EventEmitter() as EventEmitter & HeadlessChildProcess
    Object.defineProperty(mockChild, 'pid', { value: 9001 })
    mockChild.unref = () => undefined

    const spawnCalls: Array<{ cmd: string; args: readonly string[] }> = []
    const spawnHeadless: HeadlessSpawnFn = (cmd, args) => {
      spawnCalls.push({ cmd, args })
      return mockChild
    }

    const spawner = createUniversalPtySpawner({
      repoRoot,
      headless: true,
      spawnHeadless,
    })

    const spec = makeSpec(repoRoot, { mode: 'headless', args: ['exec', 'Work on ENG-253'] })
    const handle = await spawner.spawn(spec)
    expect(handle.interactive).toBe(false)
    expect(handle.target?.host).toBe('headless')
    expect(handle.target?.backend).toBe('headless')
    expect(handle.pid).toBe(9001)
    expect(spawnCalls).toHaveLength(1)

    const logPath = handle.target!.logPath!
    writeFileSync(logPath, 'line 1\nline 2\nline 3\n', 'utf8')
    expect(spawner.readOutput(handle.target!, 2)).toEqual({
      lines: ['line 2', 'line 3'],
      source: 'log',
    })

    mockChild.emit('exit', 0, null)
    const exit = await handle.waitForExit()
    expect(exit.exitCode).toBe(0)
  })

  it('converts interactive specs to verified headless one-shot flags on automatic CI/non-TTY and PTY-error fallback', async () => {
    const repoRoot = makeTempDir()
    const spawnCalls: Array<{ cmd: string; args: readonly string[] }> = []
    const onSpawnedSpecs: AgentLaunchSpec[] = []

    const children: Array<EventEmitter & HeadlessChildProcess> = []
    const spawnHeadless: HeadlessSpawnFn = (cmd, args) => {
      spawnCalls.push({ cmd, args })
      const child = new EventEmitter() as EventEmitter & HeadlessChildProcess
      Object.defineProperty(child, 'pid', { value: 9100 + spawnCalls.length })
      child.unref = () => undefined
      children.push(child)
      return child
    }

    // 1. Automatic fallback due to CI=true
    const ciSpawner = createUniversalPtySpawner({
      repoRoot,
      isTty: true,
      platform: 'linux',
      env: { CI: 'true' },
      bunPtyApi: null,
      hasPosixHelper: true,
      spawnHeadless,
      onSpawned: ({ spec }) => onSpawnedSpecs.push(spec),
    })

    expect(ciSpawner.resolveLaunchMode()).toBe('headless')
    expect(
      resolveEffectiveLaunchMode({ isTty: true, env: { CI: 'true' }, hasBunTerminal: true }),
    ).toBe('headless')

    const agyInteractiveSpec = buildAgentLaunchSpec({
      agent: 'antigravity',
      mode: 'interactive',
      permissions: 'auto',
      task: {
        projectId: 'p-1',
        boardId: 'b-1',
        taskId: 't-1',
        taskKey: 'ENG-253',
        taskTitle: 'Test fallback',
        role: 'developer',
        runId: 'run-ci-fallback',
        worktreePath: repoRoot,
      },
      homeDir: repoRoot,
      workspaceDir: repoRoot,
    })
    expect(agyInteractiveSpec.args).toContain('--prompt-interactive')

    const ciHandle = await ciSpawner.spawn(agyInteractiveSpec)
    expect(ciHandle.interactive).toBe(false)
    expect(ciHandle.target?.host).toBe('headless')
    expect(spawnCalls[0]?.cmd).toBe('agy')
    expect(spawnCalls[0]?.args).toContain('--print')
    expect(spawnCalls[0]?.args).not.toContain('--prompt-interactive')
    expect(onSpawnedSpecs[0]?.mode).toBe('headless')
    expect(onSpawnedSpecs[0]?.args).toContain('--print')
    children[0]?.emit('exit', 0, null)
    await ciHandle.waitForExit()

    // 2. Runtime PTY spawn failure fallback
    const failingBunApi: BunRuntimePtyApi = {
      createTerminal() {
        throw new Error('PTY allocation failed')
      },
      spawn() {
        throw new Error('should not be reached')
      },
    }
    const errSpawner = createUniversalPtySpawner({
      repoRoot,
      isTty: true,
      platform: 'darwin',
      env: {},
      bunPtyApi: failingBunApi,
      spawnHeadless,
      onSpawned: ({ spec }) => onSpawnedSpecs.push(spec),
    })

    expect(errSpawner.resolveLaunchMode()).toBe('interactive')

    const codexInteractiveSpec = buildAgentLaunchSpec({
      agent: 'codex',
      mode: 'interactive',
      permissions: 'prompt',
      task: {
        projectId: 'p-1',
        boardId: 'b-1',
        taskId: 't-2',
        taskKey: 'ENG-254',
        taskTitle: 'Test runtime fallback',
        role: 'developer',
        runId: 'run-err-fallback',
        worktreePath: repoRoot,
      },
      homeDir: repoRoot,
      workspaceDir: repoRoot,
    })
    expect(codexInteractiveSpec.args).toContain('--ask-for-approval')

    const errHandle = await errSpawner.spawn(codexInteractiveSpec)
    expect(errHandle.interactive).toBe(false)
    expect(errHandle.target?.host).toBe('headless')
    expect(spawnCalls[1]?.cmd).toBe('codex')
    expect(spawnCalls[1]?.args[0]).toBe('exec')
    expect(spawnCalls[1]?.args).not.toContain('--ask-for-approval')
    expect(onSpawnedSpecs[1]?.mode).toBe('headless')
    expect(onSpawnedSpecs[1]?.args[0]).toBe('exec')
    children[1]?.emit('exit', 0, null)
    await errHandle.waitForExit()
  })

  it('readWorkerOutput, stopWorkerTarget, and buildEnvWrappedArgv behave cleanly', () => {
    const repoRoot = makeTempDir()
    const logPath = buildWorkerLogPath(repoRoot, 'ENG-99', 'run-12345678')
    expect(buildEnvWrappedArgv({ FOO: 'bar' }, 'codex', ['--help'])).toEqual([
      'env',
      'FOO=bar',
      'codex',
      '--help',
    ])
    expect(buildEnvWrappedArgv({}, 'codex', ['--help'])).toEqual(['codex', '--help'])

    expect(readWorkerOutput({ host: 'headless', target: logPath, logPath }).lines).toEqual([])

    const killed: Array<{ pid: number; sig: NodeJS.Signals | number | undefined }> = []
    const ok = stopWorkerTarget(
      { host: 'headless', target: logPath, pid: 555 },
      {
        killProcess: (pid, sig) => {
          killed.push({ pid, sig })
        },
      },
    )
    expect(ok.stopped).toBe(true)
    expect(killed).toEqual([{ pid: 555, sig: 'SIGTERM' }])

    const esrch = stopWorkerTarget(
      { host: 'headless', target: logPath, pid: 556 },
      {
        killProcess: () => {
          const err = new Error('No such process') as NodeJS.ErrnoException
          err.code = 'ESRCH'
          throw err
        },
      },
    )
    expect(esrch.stopped).toBe(true)

    const missingPid = stopWorkerTarget({ host: 'headless', target: logPath })
    expect(missingPid.stopped).toBe(false)
  })

  it('tracks OSC 7501 state=blocked attention state and clears on state=working or exit', async () => {
    const repoRoot = makeTempDir()
    let terminalInit: BunTerminalInit | undefined
    let resolveExited!: (code: number) => void

    const fakeBunApi: BunRuntimePtyApi = {
      createTerminal(init) {
        terminalInit = init
        return {
          write: () => 0,
          resize: () => undefined,
          close: () => undefined,
        }
      },
      spawn() {
        return {
          pid: 5151,
          exited: new Promise<number>((res) => {
            resolveExited = res
          }),
          kill: () => undefined,
        }
      },
    }

    const spawnerEvents: Array<{ sessionId: string; state: string | null; message?: string }> = []
    const spawner = createUniversalPtySpawner({
      repoRoot,
      isTty: true,
      platform: 'darwin',
      env: {},
      bunPtyApi: fakeBunApi,
      onAttentionChange({ session, attention }) {
        spawnerEvents.push({
          sessionId: session.id,
          state: attention?.state ?? null,
          ...(attention?.message ? { message: attention.message } : {}),
        })
      },
    })

    const handle = await spawner.spawn(makeSpec(repoRoot))
    const session = spawner.getSession(handle.target!.target)!
    const sessionEvents: Array<string | null> = []
    const unsub = session.onAttentionChange?.((a) => sessionEvents.push(a?.message ?? null))

    const encoder = new TextEncoder()
    const send = (text: string) =>
      terminalInit?.data?.(
        { write: () => 0, resize: () => undefined, close: () => undefined },
        encoder.encode(text),
      )

    // Split OSC 7501 blocked prompt across chunks
    send('Do you trust this folder?\r\n\u001b]7501;state=blocked:kind=permission:')
    expect(session.getAttentionState?.()).toBeNull()
    send('msg="Trust this folder?"\u0007')
    expect(session.getAttentionState?.()).toMatchObject({
      state: 'blocked',
      kind: 'permission',
      message: 'Trust this folder?',
    })

    // Title-only OSC 7501 does NOT clear blocked state
    send('\u001b]7501;title=Antigravity\u0007')
    expect(session.getAttentionState?.()?.message).toBe('Trust this folder?')

    // Resuming working clears attention
    send('\u001b]7501;state=working\u0007')
    expect(session.getAttentionState?.()).toBeNull()

    // Another blocked prompt is cleared when process exits
    send('\u001b]7501;state=blocked:msg="Approve bash?"\u0007')
    expect(session.getAttentionState?.()?.message).toBe('Approve bash?')
    resolveExited(0)
    await handle.waitForExit()
    expect(session.getAttentionState?.()).toBeNull()

    unsub?.()
    expect(sessionEvents).toEqual(['Trust this folder?', null, 'Approve bash?', null])
    expect(spawnerEvents).toEqual([
      { sessionId: session.id, state: 'blocked', message: 'Trust this folder?' },
      { sessionId: session.id, state: null },
      { sessionId: session.id, state: 'blocked', message: 'Approve bash?' },
      { sessionId: session.id, state: null },
    ])
  })
})
