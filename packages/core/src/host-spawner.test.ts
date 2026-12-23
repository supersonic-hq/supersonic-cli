import { EventEmitter } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentLaunchSpec } from './agent-clients'
import { manifestPathForLogPath, writeWorkerRunManifest } from './run-manifests'
import {
  DEFAULT_MAX_RUN_LOGS,
  DEFAULT_MAX_RUN_LOG_AGE_MS,
  buildWorkerLogPath,
  createHeadlessSpawner,
  pruneWorkerLogs,
  readWorkerLogTail,
  readWorkerOutput,
  stopWorkerTarget,
  type HeadlessChildProcess,
  type HeadlessSpawnFn,
} from './host-spawner'

const tempDirs: string[] = []

function makeTempDir(prefix = 'supersonic-host-spawner-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeLaunchSpec(overrides: Partial<AgentLaunchSpec> = {}): AgentLaunchSpec {
  return {
    agent: 'claude-code',
    permissions: 'auto',
    command: 'claude',
    args: ['--dangerously-skip-permissions', '--print', 'work on ENG-262'],
    cwd: '/tmp/worktree',
    env: {
      SUPERSONIC_TASK_ID: 'task-262',
      SUPERSONIC_TASK_KEY: 'ENG-262',
      SUPERSONIC_RUN_ID: 'run-262-abcdef',
    },
    prompt: 'work on ENG-262',
    mcpConfigured: true,
    ...overrides,
  }
}

describe('host-spawner', () => {
  it('builds sanitized worker log paths under .supersonic/runs/', () => {
    const logPath = buildWorkerLogPath('/repo', 'ENG-262', 'run-1234567890abcdef')
    expect(logPath).toBe(join('/repo', '.supersonic', 'runs', 'ENG-262-run-12345678.log'))
  })

  it('reads log tails safely and handles missing files', () => {
    const dir = makeTempDir()
    expect(readWorkerLogTail(join(dir, 'missing.log'))).toEqual([])

    const logPath = join(dir, 'worker.log')
    writeFileSync(logPath, 'line-1\nline-2\nline-3\nline-4\n', 'utf8')
    expect(readWorkerLogTail(logPath, 2)).toEqual(['line-3', 'line-4'])
    expect(
      readWorkerOutput({ host: 'headless', target: logPath, logPath }, { maxLines: 3 }),
    ).toEqual({
      lines: ['line-2', 'line-3', 'line-4'],
      source: 'log',
    })
  })

  it('spawns detached headless child processes writing to .supersonic/runs/<task>-<run>.log', async () => {
    const repoRoot = makeTempDir()
    let spawnedOpts: {
      command: string
      args: readonly string[]
      cwd: string
      detached?: boolean | undefined
    } | null = null
    let unrefCalled = false
    const fakeChild = new EventEmitter() as HeadlessChildProcess & {
      emit: EventEmitter['emit']
    }
    Object.assign(fakeChild, {
      pid: 4242,
      unref() {
        unrefCalled = true
      },
      kill() {
        return true
      },
    })

    const spawnHeadless: HeadlessSpawnFn = (command, args, opts) => {
      spawnedOpts = { command, args, cwd: opts.cwd, detached: opts.detached }
      return fakeChild
    }

    const spawnedEvents: Array<{ target: string; pid?: number }> = []
    const spawner = createHeadlessSpawner({
      repoRoot,
      spawnHeadless,
      onSpawned: ({ target, pid }) => {
        spawnedEvents.push({ target: target.target, ...(pid !== undefined ? { pid } : {}) })
      },
    })

    const spec = makeLaunchSpec({ cwd: join(repoRoot, '.supersonic', 'worktrees', 'ENG-262') })
    const handle = await spawner.spawn(spec)

    expect(spawnedOpts).toMatchObject({
      command: 'claude',
      args: ['--dangerously-skip-permissions', '--print', 'work on ENG-262'],
      cwd: join(repoRoot, '.supersonic', 'worktrees', 'ENG-262'),
      detached: true,
    })
    expect(unrefCalled).toBe(true)
    expect(handle.pid).toBe(4242)
    expect(handle.target?.host).toBe('headless')
    expect(handle.target?.logPath).toBe(
      join(repoRoot, '.supersonic', 'runs', 'ENG-262-run-262-abcd.log'),
    )
    expect(existsSync(handle.target!.logPath!)).toBe(true)
    expect(spawnedEvents).toHaveLength(1)
    expect(spawner.listActiveWorkers()).toHaveLength(1)
    expect(spawner.getWorkerByTaskId('task-262')?.pid).toBe(4242)

    writeFileSync(handle.target!.logPath!, 'booting...\nerror: fatal failure\n', 'utf8')
    expect(spawner.readOutput(handle.target!, 10).lines).toEqual([
      'booting...',
      'error: fatal failure',
    ])

    fakeChild.emit('exit', 1, null)
    const exit = await handle.waitForExit()
    expect(exit.exitCode).toBe(1)
    expect(exit.stderr).toContain('error: fatal failure')
    expect(spawner.listActiveWorkers()).toHaveLength(0)
    expect(spawner.listWorkers()).toHaveLength(1)
    expect(readFileSync(handle.target!.logPath!, 'utf8')).toContain('booting...')
  })

  it('stops tracked workers via SIGTERM and handles ESRCH and missing PIDs cleanly', async () => {
    const repoRoot = makeTempDir()
    const signals: Array<{ pid: number; signal?: NodeJS.Signals | number }> = []
    const killedSignals: Array<NodeJS.Signals | number | undefined> = []
    const fakeChild = new EventEmitter() as HeadlessChildProcess & {
      emit: EventEmitter['emit']
    }
    Object.assign(fakeChild, {
      pid: 9001,
      kill(sig?: NodeJS.Signals | number) {
        killedSignals.push(sig)
        return true
      },
    })

    const spawner = createHeadlessSpawner({
      repoRoot,
      spawnHeadless: () => fakeChild,
      killProcess: (pid, signal) => {
        signals.push({ pid, ...(signal !== undefined ? { signal } : {}) })
      },
    })

    const handle = await spawner.spawn(makeLaunchSpec())
    const stopRes = spawner.stopTarget(handle.target!)
    expect(stopRes.stopped).toBe(true)
    expect(killedSignals).toEqual(['SIGTERM'])

    fakeChild.emit('exit', 0, 'SIGTERM')
    await handle.waitForExit()
    const alreadyExited = spawner.stopTarget(handle.target!)
    expect(alreadyExited.stopped).toBe(true)
    expect(alreadyExited.message).toContain('already exited')

    expect(stopWorkerTarget({ host: 'headless', target: '/tmp/a.log' }).stopped).toBe(false)

    const esrchRes = stopWorkerTarget(
      { host: 'headless', target: '/tmp/a.log', pid: 7777 },
      {
        killProcess: () => {
          const err = new Error('no such process') as NodeJS.ErrnoException
          err.code = 'ESRCH'
          throw err
        },
      },
    )
    expect(esrchRes.stopped).toBe(true)
    expect(esrchRes.message).toContain('already exited')

    const okRes = stopWorkerTarget(
      { host: 'headless', target: '/tmp/a.log', pid: 8888 },
      {
        killProcess: (pid, signal) => {
          signals.push({ pid, ...(signal !== undefined ? { signal } : {}) })
        },
      },
    )
    expect(okRes.stopped).toBe(true)
    expect(signals).toEqual([{ pid: 8888, signal: 'SIGTERM' }])
  })

  it('spawns a real detached headless node process and captures stdout/stderr to log file', async () => {
    const repoRoot = makeTempDir()
    const spawner = createHeadlessSpawner({ repoRoot })
    const spec = makeLaunchSpec({
      command: process.execPath,
      args: ['-e', 'console.log("hello-stdout"); console.error("hello-stderr")'],
      cwd: repoRoot,
    })

    const handle = await spawner.spawn(spec)
    const exit = await handle.waitForExit()
    expect(exit.exitCode).toBe(0)
    const tail = spawner.readOutput(handle.target!, 20).lines
    expect(tail).toContain('hello-stdout')
    expect(tail).toContain('hello-stderr')
  })

  it('prunes .supersonic/runs/*.log beyond 50 most recent and 7 days old while preserving active worker logs', () => {
    const repoRoot = makeTempDir()
    const runsDir = join(repoRoot, '.supersonic', 'runs')
    mkdirSync(runsDir, { recursive: true })

    const nowMs = Date.parse('2026-12-22T12:00:00.000Z')
    const eightDaysAgoSec = (nowMs - DEFAULT_MAX_RUN_LOG_AGE_MS - 24 * 60 * 60 * 1000) / 1000

    // Create 55 recent logs + 1 old inactive log + 1 old ACTIVE log + 1 non-log file
    for (let i = 0; i < 55; i += 1) {
      const p = join(runsDir, `ENG-${String(i).padStart(3, '0')}.log`)
      writeFileSync(p, `log ${String(i)}\n`)
      const tsSec = (nowMs - i * 1_000) / 1000
      utimesSync(p, tsSec, tsSec)
    }

    const oldInactivePath = join(runsDir, 'ENG-old-inactive.log')
    writeFileSync(oldInactivePath, 'stale\n')
    utimesSync(oldInactivePath, eightDaysAgoSec, eightDaysAgoSec)

    const oldActivePath = join(runsDir, 'ENG-old-active.log')
    writeFileSync(oldActivePath, 'still running\n')
    utimesSync(oldActivePath, eightDaysAgoSec, eightDaysAgoSec)

    const readmePath = join(runsDir, 'notes.txt')
    writeFileSync(readmePath, 'keep me\n')

    const removed = pruneWorkerLogs(repoRoot, {
      nowMs,
      activeLogPaths: [oldActivePath],
    })

    // 55 recent -> 5 over limit (50) + 1 old inactive = 6 removed; oldActivePath & notes.txt preserved
    expect(removed).toBe(6)
    expect(existsSync(oldInactivePath)).toBe(false)
    expect(existsSync(oldActivePath)).toBe(true)
    expect(existsSync(readmePath)).toBe(true)

    const remainingLogs = readdirSync(runsDir).filter((f) => f.endsWith('.log'))
    expect(remainingLogs).toHaveLength(DEFAULT_MAX_RUN_LOGS + 1)
    expect(remainingLogs).toContain('ENG-000.log')
    expect(remainingLogs).toContain('ENG-049.log')
    expect(remainingLogs).not.toContain('ENG-050.log')
    expect(remainingLogs).toContain('ENG-old-active.log')
  })

  it('prunes companion and orphan .json manifests alongside logs while preserving running live-PID manifests', () => {
    const repoRoot = makeTempDir()
    const runsDir = join(repoRoot, '.supersonic', 'runs')
    mkdirSync(runsDir, { recursive: true })

    const nowMs = Date.parse('2026-12-23T12:00:00.000Z')
    const eightDaysAgoSec = (nowMs - DEFAULT_MAX_RUN_LOG_AGE_MS - 24 * 60 * 60 * 1000) / 1000

    const staleLog = buildWorkerLogPath(repoRoot, 'ENG-10', 'run-stale')
    writeFileSync(staleLog, 'old finished log\n')
    const staleManifest = writeWorkerRunManifest(repoRoot, {
      runId: 'run-stale',
      pid: 90001,
      taskId: 't-stale',
      taskKey: 'ENG-10',
      role: 'developer',
      agent: 'claude-code',
      worktreePath: repoRoot,
      logPath: staleLog,
      startedAt: nowMs - 9 * 24 * 60 * 60 * 1000,
      endedAt: nowMs - 8 * 24 * 60 * 60 * 1000,
      exitCode: 0,
      status: 'completed',
      launchMode: 'manual',
      summary: 'Finished',
    })
    utimesSync(staleLog, eightDaysAgoSec, eightDaysAgoSec)
    utimesSync(staleManifest, eightDaysAgoSec, eightDaysAgoSec)

    const liveLog = buildWorkerLogPath(repoRoot, 'ENG-11', 'run-live')
    writeFileSync(liveLog, 'still running\n')
    const liveManifest = writeWorkerRunManifest(repoRoot, {
      runId: 'run-live',
      pid: 90002,
      taskId: 't-live',
      taskKey: 'ENG-11',
      role: 'developer',
      agent: 'claude-code',
      worktreePath: repoRoot,
      logPath: liveLog,
      startedAt: nowMs - 9 * 24 * 60 * 60 * 1000,
      endedAt: null,
      exitCode: null,
      status: 'running',
      launchMode: 'runner',
      summary: null,
    })
    utimesSync(liveLog, eightDaysAgoSec, eightDaysAgoSec)
    utimesSync(liveManifest, eightDaysAgoSec, eightDaysAgoSec)

    const orphanManifest = join(runsDir, 'ENG-orphan-run.json')
    writeFileSync(orphanManifest, '{"stale":true}\n')
    utimesSync(orphanManifest, eightDaysAgoSec, eightDaysAgoSec)

    const removed = pruneWorkerLogs(repoRoot, {
      nowMs,
      killProcess: (pid, sig) => {
        expect(sig).toBe(0)
        if (pid === 90002) {
          return
        }
        throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
      },
    })

    expect(removed).toBe(1)
    expect(existsSync(staleLog)).toBe(false)
    expect(existsSync(manifestPathForLogPath(staleLog))).toBe(false)
    expect(existsSync(orphanManifest)).toBe(false)
    expect(existsSync(liveLog)).toBe(true)
    expect(existsSync(liveManifest)).toBe(true)
  })
})
