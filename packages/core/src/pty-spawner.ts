import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { toHeadlessLaunchSpec, type AgentLaunchMode, type AgentLaunchSpec } from './agent-clients'
import type { AgentSpawner, SpawnedAgentExit, SpawnedAgentHandle, WorkerTargetInfo } from './runner'
import { createOsc7501StreamParser, type ParsedOsc7501Event } from './terminal'
import { sanitizeTaskKey } from './worktree'

export type WorkerHostKind = 'pty' | 'headless'
export type PtyBackendKind = 'bun-pty' | 'node-pty' | 'headless'

export interface PtyAttentionState {
  readonly state: 'blocked' | 'error'
  readonly kind?: string
  readonly message?: string
  readonly updatedAt: number
}

export function derivePtyAttentionFromOsc7501(
  event: ParsedOsc7501Event,
  now: number = Date.now(),
): PtyAttentionState | null | undefined {
  if (!event.state) {
    return undefined
  }
  if (event.state === 'blocked' || event.state === 'error') {
    const message =
      event.msg ?? event.reason ?? (event.kind ? `${event.kind} prompt` : 'Waiting for input')
    return {
      state: event.state,
      ...(event.kind ? { kind: event.kind } : {}),
      ...(message ? { message } : {}),
      updatedAt: now,
    }
  }
  return null
}

function isSamePtyAttention(a: PtyAttentionState | null, b: PtyAttentionState | null): boolean {
  if (a === b) {
    return true
  }
  if (!a || !b) {
    return false
  }
  return a.state === b.state && a.kind === b.kind && a.message === b.message
}

export const DEFAULT_PTY_COLS = 120
export const DEFAULT_PTY_ROWS = 36
export const DEFAULT_RING_BUFFER_MAX_BYTES = 256 * 1024
const MAX_STDERR_TAIL_BYTES = 16_384

export interface PtyOutputRingBufferOptions {
  maxBytes?: number
}

export class PtyOutputRingBuffer {
  private readonly maxBytes: number
  private buffer = ''

  constructor(options: PtyOutputRingBufferOptions = {}) {
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_RING_BUFFER_MAX_BYTES)
  }

  append(chunk: string): void {
    if (!chunk) {
      return
    }
    this.buffer += chunk
    if (this.buffer.length > this.maxBytes) {
      this.buffer = this.buffer.slice(this.buffer.length - this.maxBytes)
    }
  }

  getRaw(): string {
    return this.buffer
  }

  getLines(maxLines = 200): string[] {
    if (!this.buffer) {
      return []
    }
    const limit = Math.max(1, maxLines)
    const lines = this.buffer.replace(/\r\n?/g, '\n').split('\n')
    while (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop()
    }
    if (lines.length <= limit) {
      return lines
    }
    return lines.slice(lines.length - limit)
  }

  clear(): void {
    this.buffer = ''
  }
}

export interface PtySession {
  readonly id: string
  readonly taskId?: string
  readonly taskKey: string
  readonly runId: string
  readonly backend: PtyBackendKind
  readonly interactive: boolean
  readonly logPath: string
  readonly pid?: number
  readonly closed: boolean
  write(data: string | Uint8Array): void
  resize(cols: number, rows: number): void
  kill(signal?: NodeJS.Signals | number): void
  onData(listener: (chunk: string) => void): () => void
  getAttentionState?(): PtyAttentionState | null
  onAttentionChange?(listener: (attention: PtyAttentionState | null) => void): () => void
  getRawBuffer(): string
  getOutputTail(maxLines?: number): string[]
  waitForExit(): Promise<SpawnedAgentExit>
}

export interface ReadWorkerOutputOptions {
  maxLines?: number
}

export interface ReadWorkerOutputResult {
  lines: string[]
  source: 'pty' | 'log'
  error?: string
}

export type ProcessKillFn = (pid: number, signal?: NodeJS.Signals | number) => void

export interface StopWorkerOptions {
  killProcess?: ProcessKillFn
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

export interface BunTerminalInstance {
  readonly closed?: boolean
  write(data: string | Uint8Array): number | void
  resize(cols: number, rows: number): void
  close(): void
}

export interface BunTerminalInit {
  cols: number
  rows: number
  data?: (terminal: BunTerminalInstance, data: Uint8Array) => void
  exit?: (terminal: BunTerminalInstance, code: number, signal: string | null) => void
}

export interface BunSubprocessLike {
  readonly pid?: number
  readonly exited: Promise<number>
  kill(signal?: NodeJS.Signals | number): void
}

export interface BunRuntimePtyApi {
  createTerminal: (init: BunTerminalInit) => BunTerminalInstance
  spawn: (
    cmd: readonly string[],
    options: {
      cwd: string
      env: Record<string, string | undefined>
      terminal: BunTerminalInstance
    },
  ) => BunSubprocessLike
}

export interface PtyBackendDetectionOptions {
  headless?: boolean
  specMode?: 'interactive' | 'headless'
  isTty?: boolean
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  hasBunTerminal?: boolean
  hasPosixHelper?: boolean
}

export interface UniversalPtySpawnerOptions {
  repoRoot: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  isTty?: boolean
  headless?: boolean
  cols?: number
  rows?: number
  ringBufferMaxBytes?: number
  pythonBin?: string
  bunPtyApi?: BunRuntimePtyApi | null
  hasPosixHelper?: boolean
  spawnHeadless?: HeadlessSpawnFn
  killProcess?: ProcessKillFn
  onSpawned?: (info: { spec: AgentLaunchSpec; target: WorkerTargetInfo; pid?: number }) => void
  onAttentionChange?: (info: { session: PtySession; attention: PtyAttentionState | null }) => void
}

export interface UniversalPtySpawner {
  readonly spawn: AgentSpawner
  resolveLaunchMode(requestedMode?: AgentLaunchMode): AgentLaunchMode
  getSession(targetId: string): PtySession | undefined
  getSessionByTaskId(taskId: string): PtySession | undefined
  listSessions(): PtySession[]
  listActiveSessions(): PtySession[]
  readOutput(target: WorkerTargetInfo, maxLines?: number): ReadWorkerOutputResult
  stopTarget(target: WorkerTargetInfo): StopWorkerResult
  stopAll(): void
}

const POSIX_PTY_HELPER_SCRIPT = [
  'import fcntl, os, pty, select, signal, struct, sys, termios',
  'cols = max(1, int(sys.argv[1]))',
  'rows = max(1, int(sys.argv[2]))',
  'cmd = sys.argv[3:]',
  'pid, master_fd = pty.fork()',
  'if pid == 0:',
  '    try:',
  '        os.execvp(cmd[0], cmd)',
  '    except Exception as exc:',
  '        sys.stderr.write(f"pty exec failed: {exc}\\n")',
  '        os._exit(127)',
  'def set_winsize(fd, c, r):',
  '    try:',
  '        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))',
  '    except OSError:',
  '        pass',
  'set_winsize(master_fd, cols, rows)',
  'def forward_signal(signum, _frame):',
  '    try:',
  '        os.killpg(pid, signum)',
  '    except ProcessLookupError:',
  '        pass',
  '    except OSError:',
  '        try:',
  '            os.kill(pid, signum)',
  '        except OSError:',
  '            pass',
  'signal.signal(signal.SIGTERM, forward_signal)',
  'signal.signal(signal.SIGINT, forward_signal)',
  'signal.signal(signal.SIGHUP, forward_signal)',
  'stdin_fd = 0',
  'stdout_fd = 1',
  'ctrl_fd = 3',
  'stdin_open = True',
  'ctrl_open = True',
  'ctrl_buf = b""',
  'try:',
  '    os.fstat(ctrl_fd)',
  'except OSError:',
  '    ctrl_open = False',
  'while True:',
  '    watch = [master_fd]',
  '    if stdin_open:',
  '        watch.append(stdin_fd)',
  '    if ctrl_open:',
  '        watch.append(ctrl_fd)',
  '    try:',
  '        readable, _, _ = select.select(watch, [], [], 0.1)',
  '    except InterruptedError:',
  '        continue',
  '    except OSError:',
  '        break',
  '    if master_fd in readable:',
  '        try:',
  '            data = os.read(master_fd, 4096)',
  '        except OSError:',
  '            data = b""',
  '        if not data:',
  '            break',
  '        view = memoryview(data)',
  '        while view:',
  '            written = os.write(stdout_fd, view)',
  '            view = view[written:]',
  '    if stdin_open and stdin_fd in readable:',
  '        try:',
  '            inp = os.read(stdin_fd, 4096)',
  '        except OSError:',
  '            inp = b""',
  '        if not inp:',
  '            stdin_open = False',
  '        else:',
  '            try:',
  '                os.write(master_fd, inp)',
  '            except OSError:',
  '                break',
  '    if ctrl_open and ctrl_fd in readable:',
  '        try:',
  '            chunk = os.read(ctrl_fd, 1024)',
  '        except OSError:',
  '            chunk = b""',
  '        if not chunk:',
  '            ctrl_open = False',
  '        else:',
  '            ctrl_buf += chunk',
  '            while b"\\n" in ctrl_buf:',
  '                line, ctrl_buf = ctrl_buf.split(b"\\n", 1)',
  '                parts = line.decode("utf-8", "ignore").strip().split()',
  '                if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():',
  '                    set_winsize(master_fd, max(1, int(parts[0])), max(1, int(parts[1])))',
  '                    try:',
  '                        os.killpg(pid, signal.SIGWINCH)',
  '                    except OSError:',
  '                        pass',
  '    try:',
  '        wpid, status = os.waitpid(pid, os.WNOHANG)',
  '    except ChildProcessError:',
  '        os._exit(0)',
  '    if wpid == pid:',
  '        while True:',
  '            try:',
  '                r2, _, _ = select.select([master_fd], [], [], 0.02)',
  '                if not r2:',
  '                    break',
  '                tail = os.read(master_fd, 4096)',
  '                if not tail:',
  '                    break',
  '                os.write(stdout_fd, tail)',
  '            except OSError:',
  '                break',
  '        if os.WIFEXITED(status):',
  '            os._exit(os.WEXITSTATUS(status))',
  '        if os.WIFSIGNALED(status):',
  '            os._exit(128 + os.WTERMSIG(status))',
  '        os._exit(1)',
  'try:',
  '    _, status = os.waitpid(pid, 0)',
  '    if os.WIFEXITED(status):',
  '        os._exit(os.WEXITSTATUS(status))',
  '    if os.WIFSIGNALED(status):',
  '        os._exit(128 + os.WTERMSIG(status))',
  'except ChildProcessError:',
  '    os._exit(0)',
  'os._exit(1)',
].join('\n')

let cachedPythonAvailable: boolean | undefined

function isBunTerminalCtor(
  value: unknown,
): value is new (init: BunTerminalInit) => BunTerminalInstance {
  return typeof value === 'function'
}

function isBunSpawnFn(value: unknown): value is (
  cmd: readonly string[],
  options: {
    cwd?: string
    env?: Record<string, string | undefined>
    terminal?: BunTerminalInstance
  },
) => BunSubprocessLike {
  return typeof value === 'function'
}

export function getRuntimeBunPtyApi(): BunRuntimePtyApi | null {
  const rawBun: unknown = Reflect.get(globalThis, 'Bun')
  if (!isRecord(rawBun)) {
    return null
  }
  const TerminalCtor = rawBun['Terminal']
  const bunSpawn = rawBun['spawn']
  if (!isBunTerminalCtor(TerminalCtor) || !isBunSpawnFn(bunSpawn)) {
    return null
  }
  return {
    createTerminal: (init) => new TerminalCtor(init),
    spawn: (cmd, options) => bunSpawn(cmd, options),
  }
}

export function isPosixPtyHelperAvailable(
  pythonBin = 'python3',
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'win32') {
    return false
  }
  if (pythonBin === 'python3' && cachedPythonAvailable !== undefined) {
    return cachedPythonAvailable
  }
  const probe = spawnSync(pythonBin, ['-c', 'import pty, fcntl, termios'], {
    stdio: 'ignore',
    timeout: 2_000,
  })
  const ok = !probe.error && probe.status === 0
  if (pythonBin === 'python3') {
    cachedPythonAvailable = ok
  }
  return ok
}

export function isCiEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  const ci = env['CI']?.trim().toLowerCase()
  return ci === 'true' || ci === '1' || ci === 'yes'
}

export function resolvePtyBackend(options: PtyBackendDetectionOptions = {}): PtyBackendKind {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const isTty = options.isTty ?? (process.stdout.isTTY && process.stdin.isTTY)

  if (
    options.headless ||
    options.specMode === 'headless' ||
    !isTty ||
    platform === 'win32' ||
    isCiEnvironment(env)
  ) {
    return 'headless'
  }

  const hasBun = options.hasBunTerminal ?? getRuntimeBunPtyApi() !== null
  if (hasBun) {
    return 'bun-pty'
  }

  const hasHelper = options.hasPosixHelper ?? isPosixPtyHelperAvailable('python3', platform)
  if (hasHelper) {
    return 'node-pty'
  }

  return 'headless'
}

export function resolveEffectiveLaunchMode(
  options: PtyBackendDetectionOptions = {},
): AgentLaunchMode {
  return resolvePtyBackend(options) === 'headless' ? 'headless' : 'interactive'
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

export function buildWorkerLogPath(repoRoot: string, taskKey: string, runId: string): string {
  const safeKey = sanitizeTaskKey(taskKey || 'task')
  const shortRun = runId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'run'
  return join(repoRoot, '.supersonic', 'runs', `${safeKey}-${shortRun}.log`)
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
  const killFn: ProcessKillFn = options.killProcess ?? process.kill.bind(process)
  try {
    killFn(pid, 'SIGTERM')
    return {
      stopped: true,
      message: `Sent SIGTERM to worker (PID ${String(pid)}).`,
    }
  } catch (err) {
    const code = isRecord(err) && typeof err['code'] === 'string' ? err['code'] : undefined
    if (code === 'ESRCH') {
      return {
        stopped: true,
        message: `Worker (PID ${String(pid)}) already exited.`,
      }
    }
    const msg = err instanceof Error ? err.message : String(err)
    return {
      stopped: false,
      message: `Failed to stop worker (PID ${String(pid)}): ${msg}`,
    }
  }
}

interface LogFileAppender {
  write: (chunk: string) => void
  end: () => void
}

function openLogAppendStream(logPath: string): LogFileAppender {
  mkdirSync(dirname(logPath), { recursive: true })
  const fd = openSync(logPath, 'a')
  let isClosed = false
  return {
    write(chunk: string) {
      if (isClosed || !chunk) {
        return
      }
      try {
        writeSync(fd, chunk, null, 'utf8')
      } catch {
        // Ignore write errors after close
      }
    },
    end() {
      if (isClosed) {
        return
      }
      isClosed = true
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors
      }
    },
  }
}

function spawnHeadlessSession(
  spec: AgentLaunchSpec,
  options: UniversalPtySpawnerOptions,
  logPath: string,
  sessionId: string,
): { session: PtySession; handle: SpawnedAgentHandle } {
  const taskId = spec.env['SUPERSONIC_TASK_ID']
  const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? 'task'
  const runId = spec.env['SUPERSONIC_RUN_ID'] ?? sessionId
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
  const killFn: ProcessKillFn = options.killProcess ?? process.kill.bind(process)

  const exitPromise = new Promise<SpawnedAgentExit>((resolveExit) => {
    let settled = false
    const finish = (result: SpawnedAgentExit) => {
      if (settled) {
        return
      }
      settled = true
      closed = true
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
    if (typeof child.kill === 'function') {
      try {
        child.kill(signal)
        return
      } catch {
        // Fall through to process.kill
      }
    }
    if (child.pid !== undefined && child.pid > 0) {
      try {
        killFn(child.pid, signal)
      } catch {
        // Ignore ESRCH
      }
    }
  }

  const target: WorkerTargetInfo = {
    host: 'headless',
    target: logPath,
    logPath,
    backend: 'headless',
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
  }

  const session: PtySession = {
    id: sessionId,
    ...(taskId ? { taskId } : {}),
    taskKey,
    runId,
    backend: 'headless',
    interactive: false,
    logPath,
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    get closed() {
      return closed
    },
    write() {
      // Headless subprocesses do not accept interactive stdin
    },
    resize() {
      // Headless subprocesses have no PTY window size
    },
    kill,
    onData() {
      return () => undefined
    },
    getRawBuffer() {
      return existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
    },
    getOutputTail(maxLines = 200) {
      return readWorkerLogTail(logPath, maxLines)
    },
    waitForExit: () => exitPromise,
  }

  const handle: SpawnedAgentHandle = {
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    target,
    interactive: false,
    kill,
    waitForExit: () => exitPromise,
  }

  return { session, handle }
}

function spawnBunPtySession(
  spec: AgentLaunchSpec,
  options: UniversalPtySpawnerOptions,
  bunApi: BunRuntimePtyApi,
  logPath: string,
  sessionId: string,
): { session: PtySession; handle: SpawnedAgentHandle } {
  const taskId = spec.env['SUPERSONIC_TASK_ID']
  const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? 'task'
  const runId = spec.env['SUPERSONIC_RUN_ID'] ?? sessionId
  const ringBuffer = new PtyOutputRingBuffer(
    options.ringBufferMaxBytes !== undefined ? { maxBytes: options.ringBufferMaxBytes } : undefined,
  )
  const logStream = openLogAppendStream(logPath)
  const decoder = new TextDecoder()
  const listeners = new Set<(chunk: string) => void>()
  const attentionListeners = new Set<(attention: PtyAttentionState | null) => void>()
  let attentionState: PtyAttentionState | null = null
  let sessionRef: PtySession | null = null

  const updateAttention = (next: PtyAttentionState | null) => {
    if (isSamePtyAttention(attentionState, next)) {
      return
    }
    attentionState = next
    for (const listener of attentionListeners) {
      try {
        listener(next)
      } catch {
        // Isolate subscriber errors
      }
    }
    if (sessionRef) {
      options.onAttentionChange?.({ session: sessionRef, attention: next })
    }
  }

  const oscParser = createOsc7501StreamParser((event) => {
    const derived = derivePtyAttentionFromOsc7501(event)
    if (derived !== undefined) {
      updateAttention(derived)
    }
  })

  let closed = false
  let resolveExit!: (exit: SpawnedAgentExit) => void
  let settled = false
  const exitPromise = new Promise<SpawnedAgentExit>((res) => {
    resolveExit = res
  })

  const emitChunk = (chunk: string) => {
    if (!chunk) {
      return
    }
    ringBuffer.append(chunk)
    oscParser.feed(chunk)
    try {
      logStream.write(chunk)
    } catch {
      // Ignore write-after-end on shutdown
    }
    for (const listener of listeners) {
      try {
        listener(chunk)
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  const finish = (exitCode: number | null, signal: string | null) => {
    if (settled) {
      return
    }
    settled = true
    closed = true
    const tail = decoder.decode()
    if (tail) {
      emitChunk(tail)
    }
    oscParser.flush()
    updateAttention(null)
    try {
      logStream.end()
    } catch {
      // Ignore stream close errors
    }
    try {
      terminal.close()
    } catch {
      // Ignore terminal close errors
    }
    const raw = ringBuffer.getRaw()
    const stderr =
      exitCode !== 0 && raw.length > 0
        ? raw.length > MAX_STDERR_TAIL_BYTES
          ? raw.slice(raw.length - MAX_STDERR_TAIL_BYTES)
          : raw
        : undefined
    resolveExit({
      exitCode,
      signal,
      ...(stderr ? { stderr } : {}),
    })
  }

  const terminal = bunApi.createTerminal({
    cols: options.cols ?? DEFAULT_PTY_COLS,
    rows: options.rows ?? DEFAULT_PTY_ROWS,
    data(_term, bytes) {
      emitChunk(decoder.decode(bytes, { stream: true }))
    },
    exit(_term, code, signal) {
      finish(code, signal)
    },
  })

  const env: Record<string, string | undefined> = {
    ...(options.env ?? process.env),
    TERM: (options.env ?? process.env)['TERM'] || 'xterm-256color',
    ...spec.env,
  }

  const proc = bunApi.spawn([spec.command, ...spec.args], {
    cwd: spec.cwd,
    env,
    terminal,
  })

  void proc.exited
    .then((code) => {
      finish(code, null)
    })
    .catch(() => {
      finish(1, null)
    })

  const kill = (signal: NodeJS.Signals | number = 'SIGTERM') => {
    if (closed) {
      return
    }
    try {
      proc.kill(signal)
    } catch {
      // Ignore kill errors on exited process
    }
    try {
      terminal.close()
    } catch {
      // Ignore close errors
    }
  }

  const target: WorkerTargetInfo = {
    host: 'pty',
    target: sessionId,
    logPath,
    backend: 'bun-pty',
    ...(proc.pid !== undefined ? { pid: proc.pid } : {}),
  }

  const session: PtySession = {
    id: sessionId,
    ...(taskId ? { taskId } : {}),
    taskKey,
    runId,
    backend: 'bun-pty',
    interactive: true,
    logPath,
    ...(proc.pid !== undefined ? { pid: proc.pid } : {}),
    get closed() {
      return closed
    },
    write(data) {
      if (!closed) {
        terminal.write(data)
      }
    },
    resize(cols, rows) {
      if (!closed) {
        terminal.resize(Math.max(1, Math.floor(cols)), Math.max(1, Math.floor(rows)))
      }
    },
    kill,
    onData(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getAttentionState: () => attentionState,
    onAttentionChange(listener) {
      attentionListeners.add(listener)
      return () => {
        attentionListeners.delete(listener)
      }
    },
    getRawBuffer: () => ringBuffer.getRaw(),
    getOutputTail: (maxLines = 200) => ringBuffer.getLines(maxLines),
    waitForExit: () => exitPromise,
  }
  sessionRef = session

  const handle: SpawnedAgentHandle = {
    ...(proc.pid !== undefined ? { pid: proc.pid } : {}),
    target,
    interactive: true,
    kill,
    waitForExit: () => exitPromise,
  }

  return { session, handle }
}

function spawnNodePosixPtySession(
  spec: AgentLaunchSpec,
  options: UniversalPtySpawnerOptions,
  logPath: string,
  sessionId: string,
): { session: PtySession; handle: SpawnedAgentHandle } {
  const taskId = spec.env['SUPERSONIC_TASK_ID']
  const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? 'task'
  const runId = spec.env['SUPERSONIC_RUN_ID'] ?? sessionId
  const cols = Math.max(1, Math.floor(options.cols ?? DEFAULT_PTY_COLS))
  const rows = Math.max(1, Math.floor(options.rows ?? DEFAULT_PTY_ROWS))
  const pythonBin = options.pythonBin ?? 'python3'
  const ringBuffer = new PtyOutputRingBuffer(
    options.ringBufferMaxBytes !== undefined ? { maxBytes: options.ringBufferMaxBytes } : undefined,
  )
  const logStream = openLogAppendStream(logPath)
  const listeners = new Set<(chunk: string) => void>()
  const attentionListeners = new Set<(attention: PtyAttentionState | null) => void>()
  let attentionState: PtyAttentionState | null = null
  let sessionRef: PtySession | null = null

  const updateAttention = (next: PtyAttentionState | null) => {
    if (isSamePtyAttention(attentionState, next)) {
      return
    }
    attentionState = next
    for (const listener of attentionListeners) {
      try {
        listener(next)
      } catch {
        // Isolate subscriber errors
      }
    }
    if (sessionRef) {
      options.onAttentionChange?.({ session: sessionRef, attention: next })
    }
  }

  const oscParser = createOsc7501StreamParser((event) => {
    const derived = derivePtyAttentionFromOsc7501(event)
    if (derived !== undefined) {
      updateAttention(derived)
    }
  })

  const env: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    TERM: (options.env ?? process.env)['TERM'] || 'xterm-256color',
    ...spec.env,
  }

  const child = spawn(
    pythonBin,
    ['-u', '-c', POSIX_PTY_HELPER_SCRIPT, String(cols), String(rows), spec.command, ...spec.args],
    {
      cwd: spec.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    },
  )

  const ctrlStream = child.stdio[3]
  const emitChunk = (chunk: string) => {
    if (!chunk) {
      return
    }
    ringBuffer.append(chunk)
    oscParser.feed(chunk)
    try {
      logStream.write(chunk)
    } catch {
      // Ignore write-after-end
    }
    for (const listener of listeners) {
      try {
        listener(chunk)
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  let helperStderr = ''
  child.stdout?.on('data', (chunk: Buffer | string) => {
    emitChunk(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
  })
  child.stderr?.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    helperStderr += text
    if (helperStderr.length > MAX_STDERR_TAIL_BYTES) {
      helperStderr = helperStderr.slice(helperStderr.length - MAX_STDERR_TAIL_BYTES)
    }
    emitChunk(text)
  })

  let closed = false
  const exitPromise = new Promise<SpawnedAgentExit>((resolveExit) => {
    let settled = false
    const finish = (code: number | null, sig: string | null, errMessage?: string) => {
      if (settled) {
        return
      }
      settled = true
      closed = true
      oscParser.flush()
      updateAttention(null)
      try {
        logStream.end()
      } catch {
        // Ignore stream close errors
      }
      const raw = ringBuffer.getRaw()
      const stderr =
        errMessage ??
        (code !== 0
          ? helperStderr ||
            (raw.length > MAX_STDERR_TAIL_BYTES
              ? raw.slice(raw.length - MAX_STDERR_TAIL_BYTES)
              : raw)
          : undefined)
      resolveExit({
        exitCode: code,
        signal: sig,
        ...(stderr ? { stderr } : {}),
      })
    }

    child.once('close', (code, sig) => {
      finish(code, sig)
    })
    child.once('error', (err) => {
      finish(1, null, err instanceof Error ? err.message : String(err))
    })
  })

  const kill = (signal: NodeJS.Signals | number = 'SIGTERM') => {
    if (closed) {
      return
    }
    try {
      child.kill(signal)
    } catch {
      // Ignore kill errors
    }
  }

  const target: WorkerTargetInfo = {
    host: 'pty',
    target: sessionId,
    logPath,
    backend: 'node-pty',
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
  }

  const session: PtySession = {
    id: sessionId,
    ...(taskId ? { taskId } : {}),
    taskKey,
    runId,
    backend: 'node-pty',
    interactive: true,
    logPath,
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    get closed() {
      return closed
    },
    write(data) {
      if (!closed && child.stdin && !child.stdin.destroyed) {
        child.stdin.write(data)
      }
    },
    resize(nextCols, nextRows) {
      if (
        !closed &&
        ctrlStream &&
        'write' in ctrlStream &&
        typeof ctrlStream.write === 'function' &&
        !ctrlStream.destroyed
      ) {
        ctrlStream.write(
          `${String(Math.max(1, Math.floor(nextCols)))} ${String(Math.max(1, Math.floor(nextRows)))}\n`,
        )
      }
    },
    kill,
    onData(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getAttentionState: () => attentionState,
    onAttentionChange(listener) {
      attentionListeners.add(listener)
      return () => {
        attentionListeners.delete(listener)
      }
    },
    getRawBuffer: () => ringBuffer.getRaw(),
    getOutputTail: (maxLines = 200) => ringBuffer.getLines(maxLines),
    waitForExit: () => exitPromise,
  }
  sessionRef = session

  const handle: SpawnedAgentHandle = {
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    target,
    interactive: true,
    kill,
    waitForExit: () => exitPromise,
  }

  return { session, handle }
}

export function createUniversalPtySpawner(
  options: UniversalPtySpawnerOptions,
): UniversalPtySpawner {
  const sessions = new Map<string, PtySession>()
  const sessionsByTaskId = new Map<string, PtySession>()
  const bunApi = options.bunPtyApi !== undefined ? options.bunPtyApi : getRuntimeBunPtyApi()

  const resolveBackendForMode = (specMode?: AgentLaunchMode): PtyBackendKind =>
    resolvePtyBackend({
      ...(options.headless !== undefined ? { headless: options.headless } : {}),
      ...(specMode !== undefined ? { specMode } : {}),
      ...(options.isTty !== undefined ? { isTty: options.isTty } : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      hasBunTerminal: bunApi !== null,
      ...(options.hasPosixHelper !== undefined ? { hasPosixHelper: options.hasPosixHelper } : {}),
    })

  const spawnAgent: AgentSpawner = async (spec: AgentLaunchSpec): Promise<SpawnedAgentHandle> => {
    const taskId = spec.env['SUPERSONIC_TASK_ID']
    const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? 'task'
    const runId = spec.env['SUPERSONIC_RUN_ID'] ?? String(Date.now())
    const logPath = buildWorkerLogPath(options.repoRoot, taskKey, runId)
    const shortRun = runId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) || 'run'
    const sessionId = `${sanitizeTaskKey(taskKey)}-${shortRun}`

    const backend = resolveBackendForMode(spec.mode)

    let effectiveSpec = spec
    let created: { session: PtySession; handle: SpawnedAgentHandle }
    if (backend === 'bun-pty' && bunApi) {
      try {
        created = spawnBunPtySession(spec, options, bunApi, logPath, sessionId)
      } catch {
        effectiveSpec = toHeadlessLaunchSpec(spec)
        created = spawnHeadlessSession(effectiveSpec, options, logPath, sessionId)
      }
    } else if (backend === 'node-pty') {
      try {
        created = spawnNodePosixPtySession(spec, options, logPath, sessionId)
      } catch {
        effectiveSpec = toHeadlessLaunchSpec(spec)
        created = spawnHeadlessSession(effectiveSpec, options, logPath, sessionId)
      }
    } else {
      effectiveSpec = toHeadlessLaunchSpec(spec)
      created = spawnHeadlessSession(effectiveSpec, options, logPath, sessionId)
    }

    sessions.set(created.session.id, created.session)
    if (taskId) {
      sessionsByTaskId.set(taskId, created.session)
    }

    if (created.handle.target) {
      options.onSpawned?.({
        spec: effectiveSpec,
        target: created.handle.target,
        ...(created.handle.pid !== undefined ? { pid: created.handle.pid } : {}),
      })
    }

    return created.handle
  }

  return {
    spawn: spawnAgent,
    resolveLaunchMode: (requestedMode?: AgentLaunchMode) =>
      resolveBackendForMode(requestedMode) === 'headless' ? 'headless' : 'interactive',
    getSession: (targetId) => sessions.get(targetId),
    getSessionByTaskId: (taskId) => sessionsByTaskId.get(taskId),
    listSessions: () => [...sessions.values()],
    listActiveSessions: () => [...sessions.values()].filter((s) => !s.closed),
    readOutput: (target, maxLines = 200) => {
      const session = sessions.get(target.target)
      if (session && session.interactive) {
        return {
          lines: session.getOutputTail(maxLines),
          source: 'pty',
        }
      }
      return readWorkerOutput(target, { maxLines })
    },
    stopTarget: (target) => {
      const session = sessions.get(target.target)
      if (session) {
        if (session.closed) {
          return {
            stopped: true,
            message: `Worker ${session.id} already exited.`,
          }
        }
        session.kill('SIGTERM')
        return {
          stopped: true,
          message: `Stopped PTY worker ${session.id}.`,
        }
      }
      return stopWorkerTarget(
        target,
        options.killProcess ? { killProcess: options.killProcess } : undefined,
      )
    },
    stopAll: () => {
      for (const session of sessions.values()) {
        if (!session.closed) {
          session.kill('SIGTERM')
        }
      }
    },
  }
}
