import { execFile, spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { AgentLaunchSpec } from './agent-clients'
import type { AgentSpawner, SpawnedAgentHandle, WorkerTargetInfo } from './runner'
import { isRexTerminal } from './web'
import { sanitizeTaskKey } from './worktree'

const execFileAsync = promisify(execFile)

export type WorkerHostKind = 'herdr' | 'rex' | 'standalone'

export interface HostCommandResult {
  stdout: string
  stderr: string
}

export type HostCommandExecutor = (
  bin: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
) => Promise<HostCommandResult>

export interface StandaloneChildProcess {
  readonly pid?: number | undefined
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown
  once(event: 'error', listener: (err: Error) => void): unknown
  unref?: () => void
}

export type StandaloneSpawnFn = (
  command: string,
  args: readonly string[],
  options: {
    cwd: string
    env: NodeJS.ProcessEnv
    stdio: ['ignore', number, number] | 'ignore'
    detached?: boolean
  },
) => StandaloneChildProcess

export interface HostNativeSpawnerOptions {
  repoRoot: string
  env?: NodeJS.ProcessEnv
  hcBin?: string
  rexBin?: string
  pollIntervalMs?: number
  stopPollingSignal?: AbortSignal
  executor?: HostCommandExecutor
  spawnStandalone?: StandaloneSpawnFn
  onSpawned?: (info: { spec: AgentLaunchSpec; target: WorkerTargetInfo; pid?: number }) => void
}

export interface FocusWorkerResult {
  focused: boolean
  action: 'focused' | 'read_output' | 'tail_log' | 'failed'
  message: string
  logPath?: string
}

export interface FocusWorkerOptions {
  env?: NodeJS.ProcessEnv
  rexBin?: string
  executor?: HostCommandExecutor
}

export interface ReadWorkerOutputOptions {
  maxLines?: number
  env?: NodeJS.ProcessEnv
  hcBin?: string
  rexBin?: string
  executor?: HostCommandExecutor
}

export interface ReadWorkerOutputResult {
  lines: string[]
  source: 'herdr' | 'rex' | 'log'
  error?: string
}

export type ProcessKillFn = (pid: number, signal?: NodeJS.Signals | number) => void

export interface StopWorkerOptions {
  env?: NodeJS.ProcessEnv
  hcBin?: string
  rexBin?: string
  executor?: HostCommandExecutor
  killProcess?: ProcessKillFn
}

export interface StopWorkerResult {
  stopped: boolean
  message: string
}

export async function defaultHostCommandExecutor(
  bin: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<HostCommandResult> {
  const result = await execFileAsync(bin, [...args], {
    env: env ? { ...env } : process.env,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  })
  return {
    stdout: result.stdout,
    stderr: result.stderr,
  }
}

export function hasHerdrRuntimeEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env['HC_TERMINAL_SOCKET']?.trim() ||
    env['HC_SOCKET']?.trim() ||
    env['HC_SESSION']?.trim() ||
    env['HC_BIN']?.trim(),
  )
}

export function detectWorkerHost(env: NodeJS.ProcessEnv = process.env): WorkerHostKind {
  if (hasHerdrRuntimeEnv(env)) {
    return 'herdr'
  }
  if (isRexTerminal(env)) {
    return 'rex'
  }
  return 'standalone'
}

export function buildStandaloneLogPath(repoRoot: string, taskKey: string, runId: string): string {
  const safeKey = sanitizeTaskKey(taskKey || 'task')
  const shortRun = runId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'run'
  return join(repoRoot, '.supersonic', 'runs', `${safeKey}-${shortRun}.log`)
}

/**
 * Builds a valid unique Herdr terminal name matching `hc run --name`
 * (`1-32` characters from `[a-z0-9-_]`), derived from task key + short run ID prefix.
 */
export function buildHerdrWorkerName(taskKey: string, runId: string): string {
  const cleanKey = taskKey
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const shortRun = runId
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 4)

  const baseKey = cleanKey || 'worker'
  if (!shortRun) {
    return baseKey.slice(0, 32)
  }

  const maxKeyLen = Math.max(1, 32 - shortRun.length - 1)
  const trimmedKey = baseKey.slice(0, maxKeyLen).replace(/-+$/g, '') || 'w'
  return `${trimmedKey}-${shortRun}`
}

export function buildEnvWrappedArgv(
  env: Readonly<Record<string, string>>,
  command: string,
  args: readonly string[],
): string[] {
  const entries = Object.entries(env).filter(([key]) => key.trim().length > 0)
  if (entries.length === 0) {
    return [command, ...args]
  }
  return ['env', ...entries.map(([key, value]) => `${key}=${value}`), command, ...args]
}

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolveDelay) => {
    if (signal?.aborted) {
      resolveDelay(true)
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolveDelay(false)
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolveDelay(true)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJsonSafe(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function extractHcStatus(raw: Record<string, unknown>): {
  lifecycle: string
  status: string | undefined
  exitCode: number | null
} {
  const lifecycle = typeof raw['state'] === 'string' ? raw['state'] : 'live'
  const exitCode = typeof raw['exit_code'] === 'number' ? raw['exit_code'] : null
  const rawStatus = raw['status']
  let status: string | undefined
  if (typeof rawStatus === 'string') {
    status = rawStatus
  } else if (isRecord(rawStatus)) {
    const st = rawStatus['state']
    if (typeof st === 'string') {
      status = st
    }
  }
  return { lifecycle, status, exitCode }
}

function spawnStandaloneWithLog(
  spec: AgentLaunchSpec,
  options: HostNativeSpawnerOptions,
): SpawnedAgentHandle {
  const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? 'task'
  const runId = spec.env['SUPERSONIC_RUN_ID'] ?? String(Date.now())
  const logPath = buildStandaloneLogPath(options.repoRoot, taskKey, runId)
  const runsDir = join(options.repoRoot, '.supersonic', 'runs')
  mkdirSync(runsDir, { recursive: true })

  const spawnFn: StandaloneSpawnFn = options.spawnStandalone ?? spawn
  const logFd = openSync(logPath, 'a')

  let child: StandaloneChildProcess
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

  const target: WorkerTargetInfo = {
    host: 'standalone',
    target: logPath,
    logPath,
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
  }
  options.onSpawned?.({
    spec,
    target,
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
  })

  const exitPromise = new Promise<{
    exitCode: number | null
    signal?: string | null
    stderr?: string | null
  }>((resolveExit) => {
    child.once('exit', (code, sig) => {
      let stderr: string | undefined
      if (code !== 0 && existsSync(logPath)) {
        try {
          const raw = readFileSync(logPath, 'utf8')
          stderr = raw.length > 16_384 ? raw.slice(raw.length - 16_384) : raw
        } catch {
          // Ignore log read errors on crash exit
        }
      }
      resolveExit({
        exitCode: code,
        signal: sig,
        ...(stderr ? { stderr } : {}),
      })
    })
    child.once('error', (err) => {
      const stderr = err instanceof Error ? err.message : String(err)
      resolveExit({ exitCode: 1, signal: null, ...(stderr ? { stderr } : {}) })
    })
  })

  return {
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    target,
    waitForExit: () => exitPromise,
  }
}

async function spawnInHerdr(
  spec: AgentLaunchSpec,
  options: HostNativeSpawnerOptions,
): Promise<SpawnedAgentHandle> {
  const env = options.env ?? process.env
  const hcBin = options.hcBin?.trim() || env['HC_BIN']?.trim() || 'hc'
  const executor = options.executor ?? defaultHostCommandExecutor
  const pollIntervalMs = options.pollIntervalMs ?? 1_000

  const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
  const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? ''
  const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
  const role = spec.env['SUPERSONIC_ROLE'] ?? ''
  const workerName = buildHerdrWorkerName(taskKey || taskId || 'worker', runId)

  const args: string[] = [
    'run',
    '--bg',
    '--json',
    '--keep',
    '--outlive-parent',
    '--name',
    workerName,
    '--cwd',
    spec.cwd,
    '--label',
    'supersonic.managed=true',
    '--label',
    'supersonic.kind=agent',
  ]
  if (runId) {
    args.push('--label', `supersonic.run_id=${runId}`)
  }
  if (taskId) {
    args.push('--label', `supersonic.task_id=${taskId}`)
  }
  if (taskKey) {
    args.push('--label', `supersonic.task_key=${taskKey}`)
  }
  if (role) {
    args.push('--label', `supersonic.role=${role}`)
  }

  const commandArgv = buildEnvWrappedArgv(spec.env, spec.command, spec.args)
  args.push('--', ...commandArgv)

  const { stdout } = await executor(hcBin, args, env)
  const parsed = parseJsonSafe(stdout)
  const address = typeof parsed?.['address'] === 'string' ? parsed['address'].trim() : ''
  if (!address) {
    throw new Error('hc run did not return a terminal address.')
  }

  const target: WorkerTargetInfo = {
    host: 'herdr',
    target: address,
  }
  options.onSpawned?.({ spec, target })

  return {
    target,
    waitForExit: async () => {
      while (!options.stopPollingSignal?.aborted) {
        const aborted = await delayWithAbort(pollIntervalMs, options.stopPollingSignal)
        if (aborted) {
          return { exitCode: 0, signal: 'DETACHED' }
        }
        try {
          const res = await executor(hcBin, ['get', address, '--json'], env)
          const raw = parseJsonSafe(res.stdout)
          if (!raw) {
            continue
          }
          const { lifecycle, status, exitCode } = extractHcStatus(raw)
          if (status === 'done') {
            return { exitCode: 0, signal: null }
          }
          if (status === 'blocked' || status === 'error') {
            return { exitCode: 1, signal: 'HC_BLOCKED' }
          }
          if (lifecycle === 'finished') {
            return { exitCode: exitCode ?? 0, signal: null }
          }
        } catch {
          return { exitCode: 1, signal: 'HC_TERMINAL_GONE' }
        }
      }
      return { exitCode: 0, signal: 'DETACHED' }
    },
  }
}

async function spawnInRex(
  spec: AgentLaunchSpec,
  options: HostNativeSpawnerOptions,
): Promise<SpawnedAgentHandle> {
  const env = options.env ?? process.env
  const rexBin = options.rexBin?.trim() || 'rex'
  const executor = options.executor ?? defaultHostCommandExecutor
  const pollIntervalMs = options.pollIntervalMs ?? 1_000
  const sessionId = env['REX_SESSION']?.trim()
  const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? 'task'
  const role = spec.env['SUPERSONIC_ROLE'] ?? 'worker'
  const label = `${taskKey} (${role})`
  const commandArgv = buildEnvWrappedArgv(spec.env, spec.command, spec.args)

  const splitPayload: Record<string, unknown> = {
    ...(sessionId ? { session_id: sessionId } : {}),
    direction: 'horizontal',
    side: 'after',
    focus: false,
    layout: {
      block: {
        flavor: 'com.superlogical.terminal.shell',
        label,
        options: {
          command: commandArgv,
          shell: 'none',
          cwd: spec.cwd,
          exit: { on_completion: false },
        },
      },
    },
  }

  const { stdout } = await executor(
    rexBin,
    ['api', 'call', 'session.new_split', JSON.stringify(splitPayload)],
    env,
  )
  const parsed = parseJsonSafe(stdout)
  const blockIds = Array.isArray(parsed?.['block_ids'])
    ? parsed['block_ids'].filter((id): id is string => typeof id === 'string' && id.length > 0)
    : []
  const blockId = blockIds[0]
  if (!blockId) {
    throw new Error('rex api call session.new_split did not return a block_id.')
  }

  const target: WorkerTargetInfo = {
    host: 'rex',
    target: blockId,
    ...(sessionId ? { sessionId } : {}),
  }
  options.onSpawned?.({ spec, target })

  return {
    target,
    waitForExit: async () => {
      while (!options.stopPollingSignal?.aborted) {
        const aborted = await delayWithAbort(pollIntervalMs, options.stopPollingSignal)
        if (aborted) {
          return { exitCode: 0, signal: 'DETACHED' }
        }
        try {
          const listPayload = sessionId ? JSON.stringify({ session_id: sessionId }) : '{}'
          const listRes = await executor(
            rexBin,
            ['api', 'call', 'session.list_blocks', listPayload],
            env,
          )
          const listData = parseJsonSafe(listRes.stdout)
          const blocks: unknown[] = Array.isArray(listData?.['blocks']) ? listData['blocks'] : []
          const stillExists = blocks.some((blk) => isRecord(blk) && blk['block_id'] === blockId)
          if (!stillExists) {
            return { exitCode: 0, signal: null }
          }

          const statusPayload = JSON.stringify({
            block_id: blockId,
            ...(sessionId ? { session_id: sessionId } : {}),
            method: 'program_status',
            params: {},
          })
          const statusRes = await executor(
            rexBin,
            ['api', 'call', 'block.method', statusPayload],
            env,
          ).catch(() => null)
          const statusData = statusRes ? parseJsonSafe(statusRes.stdout) : null
          const records: unknown[] = Array.isArray(statusData?.['records'])
            ? statusData['records']
            : []
          for (const rec of records) {
            if (isRecord(rec)) {
              const st = rec['state']
              if (st === 'done') {
                return { exitCode: 0, signal: null }
              }
              if (st === 'blocked' || st === 'error') {
                return { exitCode: 1, signal: 'REX_BLOCKED' }
              }
            }
          }
        } catch {
          return { exitCode: 1, signal: 'REX_BLOCK_GONE' }
        }
      }
      return { exitCode: 0, signal: 'DETACHED' }
    },
  }
}

export function createHostNativeSpawner(options: HostNativeSpawnerOptions): AgentSpawner {
  const env = options.env ?? process.env
  const host = detectWorkerHost(env)

  return async (spec: AgentLaunchSpec): Promise<SpawnedAgentHandle> => {
    if (host === 'herdr') {
      try {
        return await spawnInHerdr(spec, options)
      } catch {
        return spawnStandaloneWithLog(spec, options)
      }
    }

    if (host === 'rex') {
      try {
        return await spawnInRex(spec, options)
      } catch {
        return spawnStandaloneWithLog(spec, options)
      }
    }

    return spawnStandaloneWithLog(spec, options)
  }
}

export async function focusWorkerTarget(
  target: WorkerTargetInfo,
  options: FocusWorkerOptions = {},
): Promise<FocusWorkerResult> {
  const env = options.env ?? process.env
  const executor = options.executor ?? defaultHostCommandExecutor

  if (target.host === 'standalone') {
    const logPath = target.logPath ?? target.target
    return {
      focused: false,
      action: 'tail_log',
      logPath,
      message: `Viewing log: ${logPath}`,
    }
  }

  if (target.host === 'herdr') {
    return {
      focused: false,
      action: 'read_output',
      message: `Viewing live output: hc:${target.target}`,
    }
  }

  // Rex host
  const rexBin = options.rexBin?.trim() || 'rex'
  const payload: Record<string, unknown> = {
    block_id: target.target,
    ...(target.sessionId ? { session_id: target.sessionId } : {}),
  }
  try {
    await executor(rexBin, ['api', 'call', 'session.focus_block', JSON.stringify(payload)], env)
    return {
      focused: true,
      action: 'focused',
      message: `Focused Rex block ${target.target}.`,
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      focused: false,
      action: 'failed',
      message: `Failed to focus Rex block ${target.target}: ${msg}`,
    }
  }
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

function splitOutputLines(raw: string, maxLines: number): string[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }
  if (lines.length <= maxLines) {
    return lines
  }
  return lines.slice(lines.length - maxLines)
}

export async function readWorkerOutput(
  target: WorkerTargetInfo,
  options: ReadWorkerOutputOptions = {},
): Promise<ReadWorkerOutputResult> {
  const maxLines = Math.max(1, options.maxLines ?? 200)
  const env = options.env ?? process.env
  const executor = options.executor ?? defaultHostCommandExecutor

  if (target.host === 'herdr') {
    const hcBin = options.hcBin?.trim() || env['HC_BIN']?.trim() || 'hc'
    try {
      const { stdout } = await executor(
        hcBin,
        ['read', '--lines', String(maxLines), target.target],
        env,
      )
      return {
        lines: splitOutputLines(stdout, maxLines),
        source: 'herdr',
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        lines: [],
        source: 'herdr',
        error: msg,
      }
    }
  }

  if (target.host === 'rex') {
    if (target.logPath) {
      return {
        lines: readWorkerLogTail(target.logPath, maxLines),
        source: 'rex',
      }
    }
    return {
      lines: [],
      source: 'rex',
    }
  }

  const logPath = target.logPath ?? target.target
  return {
    lines: readWorkerLogTail(logPath, maxLines),
    source: 'log',
  }
}

export async function stopWorkerTarget(
  target: WorkerTargetInfo,
  options: StopWorkerOptions = {},
): Promise<StopWorkerResult> {
  const env = options.env ?? process.env
  const executor = options.executor ?? defaultHostCommandExecutor

  if (target.host === 'herdr') {
    const hcBin = options.hcBin?.trim() || env['HC_BIN']?.trim() || 'hc'
    try {
      await executor(hcBin, ['kill', target.target], env)
      return {
        stopped: true,
        message: `Stopped Herdr worker ${target.target}.`,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        stopped: false,
        message: `Failed to stop Herdr worker ${target.target}: ${msg}`,
      }
    }
  }

  if (target.host === 'rex') {
    const rexBin = options.rexBin?.trim() || 'rex'
    const payload: Record<string, unknown> = {
      block_id: target.target,
      ...(target.sessionId ? { session_id: target.sessionId } : {}),
    }
    try {
      await executor(rexBin, ['api', 'call', 'block.close', JSON.stringify(payload)], env)
      return {
        stopped: true,
        message: `Stopped Rex worker ${target.target}.`,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        stopped: false,
        message: `Failed to stop Rex worker ${target.target}: ${msg}`,
      }
    }
  }

  // Standalone host
  const pid = target.pid
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return {
      stopped: false,
      message: 'Cannot stop standalone worker: process PID is unavailable.',
    }
  }
  const killFn: ProcessKillFn = options.killProcess ?? process.kill.bind(process)
  try {
    killFn(pid, 'SIGTERM')
    return {
      stopped: true,
      message: `Sent SIGTERM to standalone worker (PID ${String(pid)}).`,
    }
  } catch (err) {
    const code = isRecord(err) && typeof err['code'] === 'string' ? err['code'] : undefined
    if (code === 'ESRCH') {
      return {
        stopped: true,
        message: `Standalone worker (PID ${String(pid)}) already exited.`,
      }
    }
    const msg = err instanceof Error ? err.message : String(err)
    return {
      stopped: false,
      message: `Failed to stop standalone worker (PID ${String(pid)}): ${msg}`,
    }
  }
}
