import { spawn } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { AgentLaunchSpec } from './agent-clients'
import {
  isProcessAlive,
  manifestPathForLogPath,
  readWorkerRunManifest,
  removeManifestForLogPath,
} from './run-manifests'
import type { AgentSpawner, SpawnedAgentExit, SpawnedAgentHandle, WorkerTargetInfo } from './runner'
import { sanitizeTaskKey } from './worktree'

export type WorkerHostKind = 'headless'

const MAX_STDERR_TAIL_BYTES = 16_384
export const DEFAULT_MAX_RUN_LOGS = 50
export const DEFAULT_MAX_RUN_LOG_AGE_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_KILL_GRACE_MS = 5_000

export interface PruneWorkerLogsOptions {
  maxFiles?: number
  maxAgeMs?: number
  nowMs?: number
  activeLogPaths?: ReadonlySet<string> | readonly string[]
  killProcess?: ProcessKillFn
}

export interface ReadWorkerOutputOptions {
  maxLines?: number
}

export interface ReadWorkerOutputResult {
  lines: string[]
  source: 'log'
  error?: string
}

export type ProcessKillFn = (pid: number, signal?: NodeJS.Signals | number) => void
export type WindowsTreeKillFn = (pid: number) => void

export interface TerminateProcessGroupOptions {
  signal?: NodeJS.Signals | number
  killProcess?: ProcessKillFn
  killGraceMs?: number
  platform?: NodeJS.Platform
  terminateWindowsTree?: WindowsTreeKillFn
  isAlive?: () => boolean
}

export interface TerminateProcessGroupResult {
  status: 'sent' | 'esrch'
  cancelEscalation?: () => void
}

export interface StopWorkerOptions {
  killProcess?: ProcessKillFn
  killGraceMs?: number
  platform?: NodeJS.Platform
  terminateWindowsTree?: WindowsTreeKillFn
}

export interface StopWorkerResult {
  stopped: boolean
  message: string
}

export interface HeadlessChildProcess {
  readonly pid?: number | undefined
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown
  once(event: 'error', listener: (err: Error) => void): unknown
  kill?: (signal?: NodeJS.Signals | number) => boolean
  unref?: () => void
}

export type HeadlessSpawnFn = (
  command: string,
  args: readonly string[],
  options: {
    cwd: string
    env: NodeJS.ProcessEnv
    stdio: ['ignore', number, number] | 'ignore'
    detached?: boolean
  },
) => HeadlessChildProcess

export interface HeadlessWorkerProcess {
  readonly id: string
  readonly taskId?: string
  readonly taskKey: string
  readonly runId: string
  readonly logPath: string
  readonly pid?: number
  readonly closed: boolean
  kill(signal?: NodeJS.Signals | number): void
  getOutputTail(maxLines?: number): string[]
  waitForExit(): Promise<SpawnedAgentExit>
}

export interface HeadlessSpawnerOptions {
  repoRoot: string
  env?: NodeJS.ProcessEnv
  spawnHeadless?: HeadlessSpawnFn
  killProcess?: ProcessKillFn
  killGraceMs?: number
  platform?: NodeJS.Platform
  terminateWindowsTree?: WindowsTreeKillFn
  onSpawned?: (info: { spec: AgentLaunchSpec; target: WorkerTargetInfo; pid?: number }) => void
}

export interface HeadlessSpawner {
  readonly spawn: AgentSpawner
  getWorker(targetId: string): HeadlessWorkerProcess | undefined
  getWorkerByTaskId(taskId: string): HeadlessWorkerProcess | undefined
  listWorkers(): HeadlessWorkerProcess[]
  listActiveWorkers(): HeadlessWorkerProcess[]
  readOutput(target: WorkerTargetInfo, maxLines?: number): ReadWorkerOutputResult
  stopTarget(target: WorkerTargetInfo): StopWorkerResult
  stopAll(): void
}

export function buildWorkerLogPath(repoRoot: string, taskKey: string, runId: string): string {
  const safeKey = sanitizeTaskKey(taskKey || 'task')
  const shortRun = runId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'run'
  return join(repoRoot, '.supersonic', 'runs', `${safeKey}-${shortRun}.log`)
}

export function pruneWorkerLogs(repoRoot: string, options: PruneWorkerLogsOptions = {}): number {
  const runsDir = join(repoRoot, '.supersonic', 'runs')
  if (!existsSync(runsDir)) {
    return 0
  }

  const maxFiles = Math.max(0, options.maxFiles ?? DEFAULT_MAX_RUN_LOGS)
  const maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_MAX_RUN_LOG_AGE_MS)
  const nowMs = options.nowMs ?? Date.now()
  const activeSet = new Set<string>()
  if (options.activeLogPaths) {
    for (const p of options.activeLogPaths) {
      activeSet.add(resolve(p))
    }
  }

  let names: string[]
  try {
    names = readdirSync(runsDir)
  } catch {
    return 0
  }

  const entries: Array<{ path: string; name: string; mtimeMs: number }> = []
  const manifestEntries: Array<{ path: string; name: string; mtimeMs: number }> = []
  for (const name of names) {
    if (!name.endsWith('.log') && !name.endsWith('.json')) {
      continue
    }
    const fullPath = resolve(runsDir, name)
    try {
      const st = statSync(fullPath)
      if (!st.isFile()) {
        continue
      }
      if (name.endsWith('.log')) {
        entries.push({ path: fullPath, name, mtimeMs: st.mtimeMs })
      } else {
        manifestEntries.push({ path: fullPath, name, mtimeMs: st.mtimeMs })
      }
    } catch {
      // Ignore vanished files
    }
  }

  const activeManifestSet = new Set<string>()
  for (const activeLog of activeSet) {
    activeManifestSet.add(resolve(manifestPathForLogPath(activeLog)))
  }

  for (const entry of manifestEntries) {
    const manifest = readWorkerRunManifest(entry.path)
    if (manifest?.status === 'running' && isProcessAlive(manifest.pid, options.killProcess)) {
      activeManifestSet.add(entry.path)
      if (manifest.logPath) {
        activeSet.add(resolve(manifest.logPath))
      }
    }
  }

  entries.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) {
      return b.mtimeMs - a.mtimeMs
    }
    return b.name.localeCompare(a.name)
  })

  let removed = 0
  const removedManifestPaths = new Set<string>()
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!
    if (activeSet.has(entry.path)) {
      continue
    }
    const isTooOld = nowMs - entry.mtimeMs > maxAgeMs
    const isOverLimit = i >= maxFiles
    if (isTooOld || isOverLimit) {
      try {
        rmSync(entry.path, { force: true })
        removed += 1
        if (removeManifestForLogPath(entry.path)) {
          removedManifestPaths.add(resolve(manifestPathForLogPath(entry.path)))
        }
      } catch {
        // Best-effort pruning
      }
    }
  }

  // Also prune stale or over-limit manifest files (including orphans without a .log file)
  const remainingManifests = manifestEntries.filter(
    (entry) => !removedManifestPaths.has(entry.path),
  )
  remainingManifests.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) {
      return b.mtimeMs - a.mtimeMs
    }
    return b.name.localeCompare(a.name)
  })

  for (let i = 0; i < remainingManifests.length; i += 1) {
    const entry = remainingManifests[i]!
    if (activeManifestSet.has(entry.path)) {
      continue
    }
    const isTooOld = nowMs - entry.mtimeMs > maxAgeMs
    const isOverLimit = i >= maxFiles
    if (isTooOld || isOverLimit) {
      try {
        rmSync(entry.path, { force: true })
      } catch {
        // Best-effort pruning
      }
    }
  }

  return removed
}

export function readWorkerLogTail(logPath: string, maxLines = 120): string[] {
  if (!logPath || !existsSync(logPath)) {
    return []
  }
  try {
    const content = readFileSync(logPath, 'utf8')
    const lines = content.replace(/\r\n?/g, '\n').split('\n')
    while (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop()
    }
    if (lines.length <= maxLines) {
      return lines
    }
    return lines.slice(lines.length - maxLines)
  } catch {
    return []
  }
}

export function readWorkerOutput(
  target: WorkerTargetInfo,
  options: ReadWorkerOutputOptions = {},
): ReadWorkerOutputResult {
  const maxLines = Math.max(1, options.maxLines ?? 200)
  const logPath = target.logPath ?? target.target
  return {
    lines: readWorkerLogTail(logPath, maxLines),
    source: 'log',
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getErrnoCode(err: unknown): string | undefined {
  return isRecord(err) && typeof err['code'] === 'string' ? err['code'] : undefined
}

function sendPosixProcessGroupSignal(
  pid: number,
  signal: NodeJS.Signals | number,
  killFn: ProcessKillFn,
): 'sent' | 'esrch' {
  try {
    killFn(-pid, signal)
    return 'sent'
  } catch (groupErr) {
    const groupCode = getErrnoCode(groupErr)
    if (groupCode !== 'ESRCH' && groupCode !== 'EPERM') {
      throw groupErr
    }
    try {
      killFn(pid, signal)
      return 'sent'
    } catch (pidErr) {
      if (getErrnoCode(pidErr) === 'ESRCH') {
        return 'esrch'
      }
      throw pidErr
    }
  }
}

function isPosixProcessOrGroupAlive(pid: number, killFn: ProcessKillFn): boolean {
  try {
    killFn(-pid, 0)
    return true
  } catch (groupErr) {
    const groupCode = getErrnoCode(groupErr)
    if (groupCode !== 'ESRCH' && groupCode !== 'EPERM') {
      return false
    }
    try {
      killFn(pid, 0)
      return true
    } catch (pidErr) {
      return getErrnoCode(pidErr) === 'EPERM'
    }
  }
}

function defaultTerminateWindowsTree(pid: number, killFn: ProcessKillFn): void {
  const fallbackKill = () => {
    try {
      killFn(pid, 'SIGKILL')
    } catch {
      // Ignore ESRCH or already-exited process
    }
  }
  try {
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    killer.once('error', fallbackKill)
    try {
      killer.unref()
    } catch {
      // Ignore unref errors
    }
  } catch {
    fallbackKill()
  }
}

export function terminateProcessGroup(
  pid: number,
  options: TerminateProcessGroupOptions = {},
): TerminateProcessGroupResult {
  const signal = options.signal ?? 'SIGTERM'
  const platform = options.platform ?? process.platform
  const killFn: ProcessKillFn = options.killProcess ?? process.kill.bind(process)
  const killGraceMs = Math.max(0, options.killGraceMs ?? DEFAULT_KILL_GRACE_MS)

  if (platform === 'win32') {
    if (options.isAlive && !options.isAlive()) {
      return { status: 'esrch' }
    }
    try {
      if (options.terminateWindowsTree) {
        options.terminateWindowsTree(pid)
      } else {
        defaultTerminateWindowsTree(pid, killFn)
      }
      return { status: 'sent' }
    } catch (err) {
      if (getErrnoCode(err) === 'ESRCH') {
        return { status: 'esrch' }
      }
      throw err
    }
  }

  const outcome = sendPosixProcessGroupSignal(pid, signal, killFn)
  if (outcome === 'esrch') {
    return { status: 'esrch' }
  }

  if (signal === 'SIGKILL' || signal === 9 || signal === 0) {
    return { status: 'sent' }
  }

  let cleared = false
  const timer = setTimeout(() => {
    if (cleared) {
      return
    }
    const stillAlive = options.isAlive ? options.isAlive() : isPosixProcessOrGroupAlive(pid, killFn)
    if (!stillAlive) {
      return
    }
    try {
      sendPosixProcessGroupSignal(pid, 'SIGKILL', killFn)
    } catch {
      // Best-effort SIGKILL escalation
    }
  }, killGraceMs)
  if (typeof timer.unref === 'function') {
    timer.unref()
  }

  return {
    status: 'sent',
    cancelEscalation: () => {
      cleared = true
      clearTimeout(timer)
    },
  }
}

export function stopWorkerTarget(
  target: WorkerTargetInfo,
  options: StopWorkerOptions = {},
): StopWorkerResult {
  const pid = target.pid
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return {
      stopped: false,
      message: 'Cannot stop worker: process PID is unavailable.',
    }
  }
  const platform = options.platform ?? process.platform
  try {
    const result = terminateProcessGroup(pid, {
      signal: 'SIGTERM',
      ...(options.killProcess ? { killProcess: options.killProcess } : {}),
      ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
      platform,
      ...(options.terminateWindowsTree
        ? { terminateWindowsTree: options.terminateWindowsTree }
        : {}),
    })
    if (result.status === 'esrch') {
      return {
        stopped: true,
        message: `Worker (PID ${String(pid)}) already exited.`,
      }
    }
    return {
      stopped: true,
      message:
        platform === 'win32'
          ? `Terminated worker process tree (PID ${String(pid)}).`
          : `Sent SIGTERM to worker process group (PID ${String(pid)}).`,
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      stopped: false,
      message: `Failed to stop worker (PID ${String(pid)}): ${msg}`,
    }
  }
}

function spawnDetachedHeadlessWorker(
  spec: AgentLaunchSpec,
  options: HeadlessSpawnerOptions,
  logPath: string,
  workerId: string,
): { worker: HeadlessWorkerProcess; handle: SpawnedAgentHandle } {
  const taskId = spec.env['SUPERSONIC_TASK_ID']
  const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? 'task'
  const runId = spec.env['SUPERSONIC_RUN_ID'] ?? workerId
  mkdirSync(dirname(logPath), { recursive: true })

  const spawnFn: HeadlessSpawnFn = options.spawnHeadless ?? spawn
  const logFd = openSync(logPath, 'a')

  let child: HeadlessChildProcess
  try {
    child = spawnFn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: { ...(options.env ?? process.env), ...spec.env },
      stdio: ['ignore', logFd, logFd],
      detached: true,
    })
  } finally {
    try {
      closeSync(logFd)
    } catch {
      // Ignore fd close errors
    }
  }

  try {
    child.unref?.()
  } catch {
    // Ignore unref errors on mock children
  }

  let closed = false
  let cancelEscalation: (() => void) | undefined
  const killFn: ProcessKillFn = options.killProcess ?? process.kill.bind(process)

  const exitPromise = new Promise<SpawnedAgentExit>((resolveExit) => {
    let settled = false
    const finish = (result: SpawnedAgentExit) => {
      if (settled) {
        return
      }
      settled = true
      closed = true
      cancelEscalation?.()
      cancelEscalation = undefined
      resolveExit(result)
    }

    child.once('exit', (code, sig) => {
      let stderr: string | undefined
      if (code !== 0 && existsSync(logPath)) {
        try {
          const raw = readFileSync(logPath, 'utf8')
          stderr =
            raw.length > MAX_STDERR_TAIL_BYTES ? raw.slice(raw.length - MAX_STDERR_TAIL_BYTES) : raw
        } catch {
          // Ignore log read errors on crash exit
        }
      }
      finish({
        exitCode: code,
        signal: sig,
        ...(stderr ? { stderr } : {}),
      })
    })
    child.once('error', (err) => {
      const stderr = err instanceof Error ? err.message : String(err)
      finish({ exitCode: 1, signal: null, ...(stderr ? { stderr } : {}) })
    })
  })

  const kill = (signal: NodeJS.Signals | number = 'SIGTERM') => {
    if (closed) {
      return
    }
    if (child.pid !== undefined && Number.isInteger(child.pid) && child.pid > 0) {
      cancelEscalation?.()
      cancelEscalation = undefined
      try {
        const result = terminateProcessGroup(child.pid, {
          signal,
          killProcess: killFn,
          ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
          ...(options.platform ? { platform: options.platform } : {}),
          ...(options.terminateWindowsTree
            ? { terminateWindowsTree: options.terminateWindowsTree }
            : {}),
          isAlive: () => !closed,
        })
        cancelEscalation = result.cancelEscalation
        return
      } catch {
        // Fall through to child.kill fallback below
      }
    }
    if (typeof child.kill === 'function') {
      try {
        child.kill(signal)
      } catch {
        // Ignore ESRCH or already-exited child
      }
    }
  }

  const target: WorkerTargetInfo = {
    host: 'headless',
    target: logPath,
    logPath,
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
  }

  const worker: HeadlessWorkerProcess = {
    id: workerId,
    ...(taskId ? { taskId } : {}),
    taskKey,
    runId,
    logPath,
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    get closed() {
      return closed
    },
    kill,
    getOutputTail(maxLines = 200) {
      return readWorkerLogTail(logPath, maxLines)
    },
    waitForExit: () => exitPromise,
  }

  const handle: SpawnedAgentHandle = {
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    target,
    kill,
    waitForExit: () => exitPromise,
  }

  return { worker, handle }
}

export function createHeadlessSpawner(options: HeadlessSpawnerOptions): HeadlessSpawner {
  const workers = new Map<string, HeadlessWorkerProcess>()
  const workersByTaskId = new Map<string, HeadlessWorkerProcess>()
  let workerSeq = 0

  try {
    pruneWorkerLogs(
      options.repoRoot,
      options.killProcess ? { killProcess: options.killProcess } : undefined,
    )
  } catch {
    // Best-effort startup log pruning
  }

  const spawnWorker: AgentSpawner = (spec: AgentLaunchSpec) => {
    workerSeq += 1
    const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? 'task'
    const runId = spec.env['SUPERSONIC_RUN_ID'] ?? `run-${String(workerSeq)}`
    const safeKey = sanitizeTaskKey(taskKey)
    const shortRun = runId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) || String(workerSeq)
    const workerId = `${safeKey}-${shortRun}-${String(workerSeq)}`
    const logPath = buildWorkerLogPath(options.repoRoot, taskKey, runId)

    const { worker, handle } = spawnDetachedHeadlessWorker(spec, options, logPath, workerId)
    workers.set(logPath, worker)
    workers.set(workerId, worker)
    if (worker.taskId) {
      workersByTaskId.set(worker.taskId, worker)
    }

    try {
      const activePaths = [...new Set(workers.values())]
        .filter((w) => !w.closed)
        .map((w) => w.logPath)
      activePaths.push(logPath)
      pruneWorkerLogs(options.repoRoot, {
        activeLogPaths: activePaths,
        ...(options.killProcess ? { killProcess: options.killProcess } : {}),
      })
    } catch {
      // Best-effort spawn log pruning
    }

    const target = handle.target ?? {
      host: 'headless' as const,
      target: logPath,
      logPath,
      ...(handle.pid !== undefined ? { pid: handle.pid } : {}),
    }

    options.onSpawned?.({
      spec,
      target,
      ...(handle.pid !== undefined ? { pid: handle.pid } : {}),
    })

    return handle
  }

  const uniqueWorkers = (): HeadlessWorkerProcess[] => [...new Set(workers.values())]

  return {
    spawn: spawnWorker,
    getWorker(targetId: string) {
      return workers.get(targetId)
    },
    getWorkerByTaskId(taskId: string) {
      return workersByTaskId.get(taskId)
    },
    listWorkers() {
      return uniqueWorkers()
    },
    listActiveWorkers() {
      return uniqueWorkers().filter((w) => !w.closed)
    },
    readOutput(target: WorkerTargetInfo, maxLines = 200): ReadWorkerOutputResult {
      return readWorkerOutput(target, { maxLines })
    },
    stopTarget(target: WorkerTargetInfo): StopWorkerResult {
      const worker =
        workers.get(target.target) ?? (target.logPath ? workers.get(target.logPath) : undefined)
      if (worker) {
        if (worker.closed) {
          return {
            stopped: true,
            message: `Worker ${worker.taskKey} already exited.`,
          }
        }
        worker.kill('SIGTERM')
        return {
          stopped: true,
          message: `Sent SIGTERM to worker ${worker.taskKey}${worker.pid !== undefined ? ` (PID ${String(worker.pid)})` : ''}.`,
        }
      }
      return stopWorkerTarget(target, {
        ...(options.killProcess ? { killProcess: options.killProcess } : {}),
        ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
        ...(options.platform ? { platform: options.platform } : {}),
        ...(options.terminateWindowsTree
          ? { terminateWindowsTree: options.terminateWindowsTree }
          : {}),
      })
    },
    stopAll() {
      for (const worker of uniqueWorkers()) {
        if (!worker.closed) {
          worker.kill('SIGTERM')
        }
      }
    },
  }
}
