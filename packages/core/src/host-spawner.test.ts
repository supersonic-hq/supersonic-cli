import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentLaunchSpec } from './agent-clients'
import {
  buildEnvWrappedArgv,
  buildHerdrWorkerName,
  buildStandaloneLogPath,
  createHostNativeSpawner,
  detectWorkerHost,
  focusWorkerTarget,
  readWorkerLogTail,
  readWorkerOutput,
  stopWorkerTarget,
  type HostCommandExecutor,
  type StandaloneChildProcess,
  type StandaloneSpawnFn,
} from './host-spawner'

const tempDirs: string[] = []

const detachHerdrExecutor: HostCommandExecutor = async (_bin, args) => {
  if (args[0] === 'run') {
    return { stdout: JSON.stringify({ address: 'vps/t9' }), stderr: '' }
  }
  return {
    stdout: JSON.stringify({ address: 'vps/t9', state: 'live', status: 'working' }),
    stderr: '',
  }
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-host-spawner-'))
  tempDirs.push(dir)
  return dir
}

function makeLaunchSpec(cwd: string): AgentLaunchSpec {
  return {
    agent: 'claude-code',
    command: 'claude',
    args: ['--print', 'Work on ENG-212'],
    cwd,
    env: {
      SUPERSONIC_RUN_ID: 'run-12345678-abcd',
      SUPERSONIC_TASK_KEY: 'ENG-212',
      SUPERSONIC_TASK_ID: 'task-uuid-212',
      SUPERSONIC_ROLE: 'developer',
    },
    prompt: 'Work on ENG-212',
    autoWiredBridge: false,
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('host-spawner', () => {
  it('detects Herdr, Rex, and standalone worker hosts accurately', () => {
    expect(detectWorkerHost({ HC_TERMINAL_SOCKET: '/tmp/hc.sock' })).toBe('herdr')
    expect(detectWorkerHost({ HC_SESSION: 'dev' })).toBe('herdr')
    expect(detectWorkerHost({ REX_SESSION: 'sess-1' })).toBe('rex')
    expect(detectWorkerHost({ TERM_PROGRAM: 'rex' })).toBe('rex')
    expect(detectWorkerHost({ TERM: 'xterm-256color' })).toBe('standalone')
    expect(buildEnvWrappedArgv({}, 'claude', ['--print'])).toEqual(['claude', '--print'])
    expect(buildEnvWrappedArgv({ A: '1' }, 'claude', ['--print'])).toEqual([
      'env',
      'A=1',
      'claude',
      '--print',
    ])
  })

  it('spawns workers in Herdr via hc run --bg --json --keep --outlive-parent with Supersonic labels', async () => {
    const repoRoot = makeTempDir()
    const calls: Array<{ bin: string; args: readonly string[] }> = []
    let getCount = 0

    const executor: HostCommandExecutor = async (bin, args) => {
      calls.push({ bin, args })
      if (args[0] === 'run') {
        return { stdout: JSON.stringify({ address: 't7' }), stderr: '' }
      }
      if (args[0] === 'get') {
        getCount += 1
        return {
          stdout: JSON.stringify({
            address: 't7',
            state: getCount >= 2 ? 'finished' : 'live',
            status: getCount >= 2 ? 'done' : 'working',
            exit_code: getCount >= 2 ? 0 : null,
          }),
          stderr: '',
        }
      }
      return { stdout: '{}', stderr: '' }
    }

    const spawnedInfos: Array<{ target: string; host: string }> = []
    const spawner = createHostNativeSpawner({
      repoRoot,
      env: { HC_SESSION: 'main' },
      pollIntervalMs: 5,
      executor,
      onSpawned: ({ target }) => {
        spawnedInfos.push({ target: target.target, host: target.host })
      },
    })

    const handle = await spawner(makeLaunchSpec(repoRoot))
    expect(handle.target).toEqual({ host: 'herdr', target: 't7' })
    expect(spawnedInfos).toEqual([{ host: 'herdr', target: 't7' }])

    const runCall = calls[0]!
    expect(runCall.bin).toBe('hc')
    expect(runCall.args).toContain('--name')
    const nameIdx = runCall.args.indexOf('--name')
    expect(runCall.args[nameIdx + 1]).toBe('eng-212-run1')
    expect(runCall.args).toContain('run')
    expect(runCall.args).toContain('--bg')
    expect(runCall.args).toContain('--keep')
    expect(runCall.args).toContain('--outlive-parent')
    expect(runCall.args).toContain('supersonic.managed=true')
    expect(runCall.args).toContain('supersonic.task_key=ENG-212')
    expect(runCall.args).toContain('supersonic.role=developer')
    expect(runCall.args).toContain('supersonic.run_id=run-12345678-abcd')

    const exit = await handle.waitForExit()
    expect(exit).toEqual({ exitCode: 0, signal: null })
  })

  it('detaches Herdr polling cleanly when stopPollingSignal aborts on TUI quit', async () => {
    const repoRoot = makeTempDir()
    const abort = new AbortController()

    const spawner = createHostNativeSpawner({
      repoRoot,
      env: { HC_SOCKET: '/tmp/hc.sock' },
      pollIntervalMs: 50,
      stopPollingSignal: abort.signal,
      executor: detachHerdrExecutor,
    })

    const handle = await spawner(makeLaunchSpec(repoRoot))
    abort.abort()
    const exit = await handle.waitForExit()
    expect(exit).toEqual({ exitCode: 0, signal: 'DETACHED' })
  })

  it('spawns workers in Rex via rex api call session.new_split and monitors block status', async () => {
    const repoRoot = makeTempDir()
    const calls: Array<{ bin: string; args: readonly string[] }> = []

    const executor: HostCommandExecutor = async (bin, args) => {
      calls.push({ bin, args })
      if (args[2] === 'session.new_split') {
        return { stdout: JSON.stringify({ block_ids: ['blk-42'] }), stderr: '' }
      }
      if (args[2] === 'session.list_blocks') {
        return { stdout: JSON.stringify({ blocks: [{ block_id: 'blk-42' }] }), stderr: '' }
      }
      if (args[2] === 'block.method') {
        return { stdout: JSON.stringify({ records: [{ state: 'done' }] }), stderr: '' }
      }
      return { stdout: '{}', stderr: '' }
    }

    const spawner = createHostNativeSpawner({
      repoRoot,
      env: { REX_SESSION: 'sess-99' },
      pollIntervalMs: 5,
      executor,
    })

    const handle = await spawner(makeLaunchSpec(repoRoot))
    expect(handle.target).toEqual({ host: 'rex', target: 'blk-42', sessionId: 'sess-99' })

    const splitPayload: unknown = JSON.parse(calls[0]!.args[3]!)
    expect(splitPayload).toMatchObject({
      session_id: 'sess-99',
      direction: 'horizontal',
    })

    const exit = await handle.waitForExit()
    expect(exit).toEqual({ exitCode: 0, signal: null })
  })

  it('spawns detached standalone workers writing to .supersonic/runs/<task>-<run>.log', async () => {
    const repoRoot = makeTempDir()
    let unrefCalled = false
    let capturedDetached: boolean | undefined
    let capturedStdio: unknown

    const fakeChild = new EventEmitter() as EventEmitter & StandaloneChildProcess
    Object.defineProperty(fakeChild, 'pid', { value: 4242 })
    fakeChild.unref = () => {
      unrefCalled = true
    }

    const spawnStandalone: StandaloneSpawnFn = (_cmd, _args, opts) => {
      capturedDetached = opts.detached
      capturedStdio = opts.stdio
      queueMicrotask(() => {
        fakeChild.emit('exit', 0, null)
      })
      return fakeChild
    }

    const spawner = createHostNativeSpawner({
      repoRoot,
      env: { TERM: 'xterm-256color' },
      spawnStandalone,
    })

    const handle = await spawner(makeLaunchSpec(repoRoot))
    const expectedLogPath = buildStandaloneLogPath(repoRoot, 'ENG-212', 'run-12345678-abcd')
    expect(handle.pid).toBe(4242)
    expect(handle.target).toEqual({
      host: 'standalone',
      target: expectedLogPath,
      logPath: expectedLogPath,
      pid: 4242,
    })
    expect(unrefCalled).toBe(true)
    expect(capturedDetached).toBe(true)
    expect(Array.isArray(capturedStdio)).toBe(true)
    expect(readFileSync(expectedLogPath, 'utf8')).toBe('')

    const exit = await handle.waitForExit()
    expect(exit).toEqual({ exitCode: 0, signal: null })
  })

  it('never invokes herdr-app focus; returns read_output for Herdr, focuses Rex blocks, and tails standalone logs', async () => {
    const dir = makeTempDir()
    const logPath = join(dir, 'worker.log')
    writeFileSync(logPath, 'line 1\nline 2\nline 3\n')

    expect(readWorkerLogTail(logPath, 2)).toEqual(['line 2', 'line 3'])
    expect(readWorkerLogTail(join(dir, 'missing.log'))).toEqual([])

    const standaloneFocus = await focusWorkerTarget({
      host: 'standalone',
      target: logPath,
      logPath,
    })
    expect(standaloneFocus).toEqual({
      focused: false,
      action: 'tail_log',
      logPath,
      message: `Viewing log: ${logPath}`,
    })

    const herdrCalls: Array<readonly string[]> = []
    const herdrFocus = await focusWorkerTarget(
      { host: 'herdr', target: 't7' },
      {
        executor: async (_bin, args) => {
          herdrCalls.push(args)
          return { stdout: '{}', stderr: '' }
        },
      },
    )
    expect(herdrFocus).toEqual({
      focused: false,
      action: 'read_output',
      message: 'Viewing live output: hc:t7',
    })
    expect(herdrCalls).toEqual([])

    const rexCalls: Array<readonly string[]> = []
    const rexFocus = await focusWorkerTarget(
      { host: 'rex', target: 'blk-42', sessionId: 'sess-1' },
      {
        executor: async (_bin, args) => {
          rexCalls.push(args)
          return { stdout: '{}', stderr: '' }
        },
      },
    )
    expect(rexFocus.focused).toBe(true)
    expect(rexCalls[0]?.slice(0, 3)).toEqual(['api', 'call', 'session.focus_block'])
  })

  it('builds valid unique Herdr --name values within 1-32 [a-z0-9-_] bounds', () => {
    expect(buildHerdrWorkerName('ENG-227', '1323-abcd-ef00')).toBe('eng-227-1323')
    expect(buildHerdrWorkerName('  My Task / #99! ', 'ab12cd34')).toBe('my-task-99-ab12')
    expect(buildHerdrWorkerName('', '9876')).toBe('worker-9876')
    expect(buildHerdrWorkerName('ENG-228', '')).toBe('eng-228')

    const longName = buildHerdrWorkerName(
      'VERY-LONG-PROJECT-KEY-EXCEEDING-THIRTY-TWO-CHARS-12345',
      'f00d-1234',
    )
    expect(longName.length).toBeLessThanOrEqual(32)
    expect(longName.length).toBeGreaterThanOrEqual(1)
    expect(longName).toMatch(/^[a-z0-9-_]{1,32}$/)
    expect(longName.endsWith('-f00d')).toBe(true)
  })

  it('reads worker output host-agnostically via hc read --lines 200, standalone log tail, and Rex fallback', async () => {
    const dir = makeTempDir()
    const logPath = join(dir, 'standalone.log')
    writeFileSync(logPath, 'boot\nstep 1\nstep 2\n')

    const herdrCalls: Array<{ bin: string; args: readonly string[] }> = []
    const herdrOut = await readWorkerOutput(
      { host: 'herdr', target: 'mac-mini/t7' },
      {
        executor: async (bin, args) => {
          herdrCalls.push({ bin, args })
          return { stdout: 'line A\nline B\n', stderr: '' }
        },
      },
    )
    expect(herdrCalls).toEqual([{ bin: 'hc', args: ['read', '--lines', '200', 'mac-mini/t7'] }])
    expect(herdrOut).toEqual({ lines: ['line A', 'line B'], source: 'herdr' })

    const herdrErr = await readWorkerOutput(
      { host: 'herdr', target: 't9' },
      {
        executor: async () => {
          throw new Error('terminal not found')
        },
      },
    )
    expect(herdrErr.lines).toEqual([])
    expect(herdrErr.source).toBe('herdr')
    expect(herdrErr.error).toContain('terminal not found')

    const standaloneOut = await readWorkerOutput({
      host: 'standalone',
      target: logPath,
      logPath,
    })
    expect(standaloneOut).toEqual({ lines: ['boot', 'step 1', 'step 2'], source: 'log' })

    const rexWithLog = await readWorkerOutput({
      host: 'rex',
      target: 'blk-1',
      logPath,
    })
    expect(rexWithLog).toEqual({ lines: ['boot', 'step 1', 'step 2'], source: 'rex' })

    const rexNoLog = await readWorkerOutput({ host: 'rex', target: 'blk-2' })
    expect(rexNoLog).toEqual({ lines: [], source: 'rex' })
  })

  it('stops workers across Herdr (hc kill), Rex (block.close), and standalone (SIGTERM)', async () => {
    const herdrCalls: Array<{ bin: string; args: readonly string[] }> = []
    const herdrStop = await stopWorkerTarget(
      { host: 'herdr', target: 'vps/t4' },
      {
        executor: async (bin, args) => {
          herdrCalls.push({ bin, args })
          return { stdout: '', stderr: '' }
        },
      },
    )
    expect(herdrStop.stopped).toBe(true)
    expect(herdrCalls).toEqual([{ bin: 'hc', args: ['kill', 'vps/t4'] }])

    const rexCalls: Array<{ bin: string; args: readonly string[] }> = []
    const rexStop = await stopWorkerTarget(
      { host: 'rex', target: 'blk-99', sessionId: 'sess-7' },
      {
        executor: async (bin, args) => {
          rexCalls.push({ bin, args })
          return { stdout: '{}', stderr: '' }
        },
      },
    )
    expect(rexStop.stopped).toBe(true)
    expect(rexCalls).toEqual([
      {
        bin: 'rex',
        args: [
          'api',
          'call',
          'block.close',
          JSON.stringify({ block_id: 'blk-99', session_id: 'sess-7' }),
        ],
      },
    ])

    const killed: Array<{ pid: number; signal: NodeJS.Signals | number | undefined }> = []
    const standaloneStop = await stopWorkerTarget(
      { host: 'standalone', target: '/tmp/w.log', pid: 12345 },
      {
        killProcess: (pid, signal) => {
          killed.push({ pid, signal })
        },
      },
    )
    expect(standaloneStop.stopped).toBe(true)
    expect(killed).toEqual([{ pid: 12345, signal: 'SIGTERM' }])

    const alreadyExited = await stopWorkerTarget(
      { host: 'standalone', target: '/tmp/w.log', pid: 99999 },
      {
        killProcess: () => {
          const err = new Error('No such process') as NodeJS.ErrnoException
          err.code = 'ESRCH'
          throw err
        },
      },
    )
    expect(alreadyExited.stopped).toBe(true)
    expect(alreadyExited.message).toContain('already exited')

    const missingPid = await stopWorkerTarget({ host: 'standalone', target: '/tmp/w.log' })
    expect(missingPid.stopped).toBe(false)
    expect(missingPid.message).toContain('PID is unavailable')
  })
})
