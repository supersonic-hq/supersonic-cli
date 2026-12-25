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
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_MAX_RUN_LOGS,
  DEFAULT_MAX_RUN_LOG_AGE_MS,
  buildWorkerLogPath,
  createHeadlessSpawner,
  pruneWorkerLogs,
  readWorkerLogTail,
  readWorkerOutput,
  stopWorkerTarget,
  terminateProcessGroup,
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

  it('stops tracked workers via POSIX process-group SIGTERM, falls back to pid on ESRCH/EPERM, and handles missing PIDs cleanly', async () => {
    const repoRoot = makeTempDir()
    const signals: Array<{ pid: number; signal?: NodeJS.Signals | number }> = []
    const fakeChild = new EventEmitter() as HeadlessChildProcess & {
      emit: EventEmitter['emit']
    }
    Object.assign(fakeChild, {
      pid: 9001,
      kill() {
        return true
      },
    })

    const spawner = createHeadlessSpawner({
      repoRoot,
      platform: 'linux',
      killGraceMs: 5_000,
      spawnHeadless: () => fakeChild,
      killProcess: (pid, signal) => {
        signals.push({ pid, ...(signal !== undefined ? { signal } : {}) })
      },
    })

    const handle = await spawner.spawn(makeLaunchSpec())
    const stopRes = spawner.stopTarget(handle.target!)
    expect(stopRes.stopped).toBe(true)
    expect(signals).toEqual([{ pid: -9001, signal: 'SIGTERM' }])

    fakeChild.emit('exit', 0, 'SIGTERM')
    await handle.waitForExit()
    const alreadyExited = spawner.stopTarget(handle.target!)
    expect(alreadyExited.stopped).toBe(true)
    expect(alreadyExited.message).toContain('already exited')

    expect(stopWorkerTarget({ host: 'headless', target: '/tmp/a.log' }).stopped).toBe(false)

    // Both -pid and pid throw ESRCH -> already exited
    const esrchRes = stopWorkerTarget(
      { host: 'headless', target: '/tmp/a.log', pid: 7777 },
      {
        platform: 'linux',
        killProcess: () => {
          const err = new Error('no such process') as NodeJS.ErrnoException
          err.code = 'ESRCH'
          throw err
        },
      },
    )
    expect(esrchRes.stopped).toBe(true)
    expect(esrchRes.message).toContain('already exited')

    // -pid throws EPERM -> falls back cleanly to pid
    const fallbackSignals: Array<{ pid: number; signal?: NodeJS.Signals | number }> = []
    const fallbackRes = stopWorkerTarget(
      { host: 'headless', target: '/tmp/a.log', pid: 8889 },
      {
        platform: 'darwin',
        killGraceMs: 5_000,
        killProcess: (pid, signal) => {
          fallbackSignals.push({ pid, ...(signal !== undefined ? { signal } : {}) })
          if (pid < 0) {
            throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
          }
        },
      },
    )
    expect(fallbackRes.stopped).toBe(true)
    expect(fallbackSignals).toEqual([
      { pid: -8889, signal: 'SIGTERM' },
      { pid: 8889, signal: 'SIGTERM' },
    ])

    // Standard POSIX stopWorkerTarget targets process group -pid
    const okSignals: Array<{ pid: number; signal?: NodeJS.Signals | number }> = []
    const okRes = stopWorkerTarget(
      { host: 'headless', target: '/tmp/a.log', pid: 8888 },
      {
        platform: 'linux',
        killGraceMs: 5_000,
        killProcess: (pid, signal) => {
          okSignals.push({ pid, ...(signal !== undefined ? { signal } : {}) })
        },
      },
    )
    expect(okRes.stopped).toBe(true)
    expect(okSignals).toEqual([{ pid: -8888, signal: 'SIGTERM' }])
  })

  it('escalates SIGTERM to SIGKILL on POSIX when process ignores SIGTERM, and cancels escalation when it exits cleanly', async () => {
    expect(DEFAULT_KILL_GRACE_MS).toBe(5_000)
    const repoRoot = makeTempDir()

    // 1. Tracked worker ignores SIGTERM -> escalates to SIGKILL on -pid after grace timeout
    const stubbornSignals: Array<{ pid: number; signal?: NodeJS.Signals | number }> = []
    const stubbornChild = new EventEmitter() as HeadlessChildProcess & {
      emit: EventEmitter['emit']
    }
    Object.assign(stubbornChild, { pid: 5501 })

    const stubbornSpawner = createHeadlessSpawner({
      repoRoot,
      platform: 'linux',
      killGraceMs: 30,
      spawnHeadless: () => stubbornChild,
      killProcess: (pid, signal) => {
        stubbornSignals.push({ pid, ...(signal !== undefined ? { signal } : {}) })
      },
    })
    const stubbornHandle = await stubbornSpawner.spawn(makeLaunchSpec())
    stubbornHandle.kill?.('SIGTERM')
    expect(stubbornSignals).toEqual([{ pid: -5501, signal: 'SIGTERM' }])

    await new Promise((r) => setTimeout(r, 70))
    expect(stubbornSignals).toEqual([
      { pid: -5501, signal: 'SIGTERM' },
      { pid: -5501, signal: 'SIGKILL' },
    ])
    stubbornChild.emit('exit', null, 'SIGKILL')
    await stubbornHandle.waitForExit()

    // 2. Tracked worker exits before killGraceMs -> escalation cancelled, no SIGKILL sent
    const politeSignals: Array<{ pid: number; signal?: NodeJS.Signals | number }> = []
    const politeChild = new EventEmitter() as HeadlessChildProcess & {
      emit: EventEmitter['emit']
    }
    Object.assign(politeChild, { pid: 5502 })

    const politeSpawner = createHeadlessSpawner({
      repoRoot,
      platform: 'linux',
      killGraceMs: 40,
      spawnHeadless: () => politeChild,
      killProcess: (pid, signal) => {
        politeSignals.push({ pid, ...(signal !== undefined ? { signal } : {}) })
      },
    })
    const politeHandle = await politeSpawner.spawn(makeLaunchSpec())
    politeHandle.kill?.('SIGTERM')
    politeChild.emit('exit', 0, 'SIGTERM')
    await politeHandle.waitForExit()

    await new Promise((r) => setTimeout(r, 70))
    expect(politeSignals).toEqual([{ pid: -5502, signal: 'SIGTERM' }])

    // 3. Untracked stopWorkerTarget escalates SIGTERM -> SIGKILL when liveness probe stays alive
    const untrackedSignals: Array<{ pid: number; signal?: NodeJS.Signals | number }> = []
    stopWorkerTarget(
      { host: 'headless', target: '/tmp/untracked.log', pid: 5503 },
      {
        platform: 'darwin',
        killGraceMs: 30,
        killProcess: (pid, signal) => {
          untrackedSignals.push({ pid, ...(signal !== undefined ? { signal } : {}) })
        },
      },
    )
    await new Promise((r) => setTimeout(r, 70))
    expect(untrackedSignals).toEqual([
      { pid: -5503, signal: 'SIGTERM' },
      { pid: -5503, signal: 0 },
      { pid: -5503, signal: 'SIGKILL' },
    ])

    // 4. Untracked stopWorkerTarget skips SIGKILL when liveness probe returns ESRCH
    const exitedSignals: Array<{ pid: number; signal?: NodeJS.Signals | number }> = []
    stopWorkerTarget(
      { host: 'headless', target: '/tmp/exited.log', pid: 5504 },
      {
        platform: 'linux',
        killGraceMs: 30,
        killProcess: (pid, signal) => {
          exitedSignals.push({ pid, ...(signal !== undefined ? { signal } : {}) })
          if (signal === 0) {
            throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
          }
        },
      },
    )
    await new Promise((r) => setTimeout(r, 70))
    expect(exitedSignals).toEqual([
      { pid: -5504, signal: 'SIGTERM' },
      { pid: -5504, signal: 0 },
      { pid: 5504, signal: 0 },
    ])
  })

  it('terminates full Windows process tree via taskkill hook for both stopWorkerTarget and tracked workers', async () => {
    const repoRoot = makeTempDir()
    const winKilledPids: number[] = []

    const stopRes = stopWorkerTarget(
      { host: 'headless', target: 'C:\\repo\\.supersonic\\runs\\ENG-1.log', pid: 6101 },
      {
        platform: 'win32',
        terminateWindowsTree: (pid) => {
          winKilledPids.push(pid)
        },
      },
    )
    expect(stopRes.stopped).toBe(true)
    expect(stopRes.message).toContain('process tree')

    const fakeChild = new EventEmitter() as HeadlessChildProcess & {
      emit: EventEmitter['emit']
    }
    Object.assign(fakeChild, { pid: 6102 })
    const spawner = createHeadlessSpawner({
      repoRoot,
      platform: 'win32',
      spawnHeadless: () => fakeChild,
      terminateWindowsTree: (pid) => {
        winKilledPids.push(pid)
      },
    })
    const handle = await spawner.spawn(makeLaunchSpec())
    handle.kill?.('SIGTERM')
    expect(winKilledPids).toEqual([6101, 6102])

    // ESRCH on Windows tree terminator reports already exited
    const esrchWin = terminateProcessGroup(6103, {
      platform: 'win32',
      terminateWindowsTree: () => {
        throw Object.assign(new Error('not found'), { code: 'ESRCH' })
      },
    })
    expect(esrchWin.status).toBe('esrch')
  })

  it('kills an entire detached POSIX process group including a SIGTERM-ignoring grandchild server', async () => {
    if (process.platform === 'win32') {
      return
    }
    const repoRoot = makeTempDir()
    const grandchildPidFile = join(repoRoot, 'grandchild.pid')
    const spawner = createHeadlessSpawner({
      repoRoot,
      killGraceMs: 120,
    })

    // Parent ignores SIGTERM and spawns a grandchild that also ignores SIGTERM and writes its PID
    const script = [
      'const fs = require("node:fs");',
      'const { spawn } = require("node:child_process");',
      'process.on("SIGTERM", () => {});',
      'const child = spawn(process.execPath, ["-e", "process.on(\\"SIGTERM\\", () => {}); setInterval(() => {}, 10000);"], { stdio: "ignore" });',
      `fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(child.pid));`,
      'setInterval(() => {}, 10000);',
    ].join('\n')

    const handle = await spawner.spawn(
      makeLaunchSpec({
        command: process.execPath,
        args: ['-e', script],
        cwd: repoRoot,
      }),
    )

    // Wait until grandchild PID file is written
    const deadline = Date.now() + 3_000
    while (!existsSync(grandchildPidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(existsSync(grandchildPidFile)).toBe(true)
    const grandchildPid = Number(readFileSync(grandchildPidFile, 'utf8').trim())
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true)

    // Verify grandchild is alive before kill
    expect(() => process.kill(grandchildPid, 0)).not.toThrow()

    // Trigger SIGTERM -> SIGKILL process-group escalation
    handle.kill?.('SIGTERM')
    const exit = await handle.waitForExit()
    expect(exit.signal).toBe('SIGKILL')

    // Give kernel a brief moment to reap grandchild after group SIGKILL
    const reapDeadline = Date.now() + 2_000
    let grandchildAlive = true
    while (grandchildAlive && Date.now() < reapDeadline) {
      try {
        process.kill(grandchildPid, 0)
        await new Promise((r) => setTimeout(r, 20))
      } catch {
        grandchildAlive = false
      }
    }
    expect(grandchildAlive).toBe(false)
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
