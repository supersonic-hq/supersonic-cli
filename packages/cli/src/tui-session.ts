import { spawn } from 'node:child_process'
import type { EventEmitter } from 'node:events'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import {
  AutonomousQueueRunner,
  CockpitViewComponent,
  ProcessTerminal,
  SUPERSONIC_VERSION,
  StreamTerminal,
  TuiAltScreen,
  appendRunnerActivity,
  buildDocsTreeNodes,
  createAttachedOscTitleSanitizer,
  createOsc7501StreamParser,
  createUniversalPtySpawner,
  dedupeById,
  deriveCockpitOsc7501State,
  derivePtyAttentionFromOsc7501,
  detectColorDepth,
  emitOsc7501,
  encodeOsc7501,
  encodeOsc7501Title,
  encodeOscWindowTitle,
  formatOsc8Hyperlink,
  formatTerminalLinkLine,
  getActiveBoardStage,
  getCompletedStages,
  getSelectedTask,
  handleCockpitKey,
  handleCockpitMouse,
  isCompletedStage,
  launchTaskFromCockpit,
  loadUpdateState,
  loadUserConfig,
  mergeBoardSnapshotPreservingCompleted,
  mergeDedupeById,
  openWebUrl,
  readWorkerOutput,
  renderCockpitFrame,
  resolvePassiveUpdateNotice,
  resolveTuiTheme,
  stopWorkerTarget,
  subscribeSep3415Events,
  updateCockpitSnapshot,
  type AgentLaunchMode,
  type AgentLaunchSpec,
  type AgentSpawner,
  type CockpitAction,
  type CockpitLayoutHitMap,
  type CockpitRoleConcurrency,
  type CockpitState,
  type CockpitWorkerItem,
  type InstallChannel,
  type SupersonicRestClient,
  type OpenWebUrlResult,
  type ProcessKillFn,
  type PtyAttentionState,
  type PtySession,
  type SubscribeEventsOptions,
  type SupersonicUserConfig,
  type Terminal,
  type TerminalEnvironment,
  type UniversalPtySpawner,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  type TuiThemePreference,
  type WebOpenerCommandRunner,
  type WorktreeProvider,
} from '@supersonic/core'
import {
  isInteractiveTty,
  runRunnerSetupWizard,
  type BinaryInstalledChecker,
} from './runner-wizard'

export const ENTER_ALT_SCREEN = '\u001b[?1049h'
export const LEAVE_ALT_SCREEN = '\u001b[?1049l'
export const HIDE_CURSOR = '\u001b[?25l'
export const SHOW_CURSOR = '\u001b[?25h'
export const BEGIN_SYNC_OUTPUT = '\u001b[?2026h'
export const END_SYNC_OUTPUT = '\u001b[?2026l'
export const CTRL_Q = '\u0011'
export const CTRL_CLOSE_BRACKET = '\u001d'
export const ATTACH_ALT_SCREEN_SEQUENCE = `${ENTER_ALT_SCREEN}\u001b[2J\u001b[H`
export const ATTACH_RESIZE_NUDGE_DELAY_MS = 40
export const TERMINAL_MODE_RESET_SEQUENCE =
  '\u001b[0m\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1015l\u001b[?2004l\u001b[?1004l\u001b[<u\u001b[?1049l\u001b[?25h'
export const DEFAULT_DOC_LOAD_DEBOUNCE_MS = 135

export { encodeOscWindowTitle }

const KITTY_DETACH_CSI_U_BODY_RE = /^(?:113|81|17|93|29)(?::[0-9]+)?;5(?::[0-9]+)?u/

export function isDetachKeySequence(chunk: string | Uint8Array): boolean {
  const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
  if (text.includes(CTRL_Q) || text.includes(CTRL_CLOSE_BRACKET)) {
    return true
  }
  // Kitty keyboard protocol CSI-u encoding for Ctrl+Q (113/'q', 81/'Q', 17/0x11)
  // and Ctrl+] (93/']', 29/0x1d) with Ctrl modifier 5
  let searchFrom = 0
  while (searchFrom < text.length) {
    const escIdx = text.indexOf('\u001b[', searchFrom)
    if (escIdx === -1) {
      return false
    }
    if (KITTY_DETACH_CSI_U_BODY_RE.test(text.slice(escIdx + 2))) {
      return true
    }
    searchFrom = escIdx + 2
  }
  return false
}

export type TtyReadable = Readable & {
  isTTY?: boolean
  isRaw?: boolean
  setRawMode?: (mode: boolean) => unknown
  resume?: () => unknown
  pause?: () => unknown
}

export type TtyWritable = Writable & {
  isTTY?: boolean
  columns?: number
  rows?: number
}

export interface BackgroundChildProcess {
  readonly pid?: number | undefined
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown
  once(event: 'error', listener: (err: Error) => void): unknown
}

export type BackgroundSpawnFn = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: 'ignore' },
) => BackgroundChildProcess

export type InteractiveAttachFn = (
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; stdio: 'inherit' },
) => BackgroundChildProcess

export interface InteractiveTuiSessionOptions {
  initialState: CockpitState
  client: Pick<
    SupersonicRestClient,
    'listTasks' | 'readDocument' | 'listPages' | 'searchLinks' | 'listEvents'
  > &
    Partial<
      Pick<
        SupersonicRestClient,
        'listTasksPage' | 'searchLinksPage' | 'listEventsPage' | 'readTask'
      >
    >
  endpoint: string
  token: string
  projectId: string
  boardId: string
  cwd: string
  configDir: string
  homeDir?: string
  worktreeBootstrap?: string
  env: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  environment: TerminalEnvironment
  emitOscStatus: boolean
  theme?: TuiThemePreference
  input: TtyReadable
  output: TtyWritable
  autoStartRunner?: boolean
  headless?: boolean
  openBrowser?: (url: string) => void | Promise<void>
  runOpenerCommand?: WebOpenerCommandRunner
  worktreeProvider?: WorktreeProvider
  spawner?: AgentSpawner
  getPtySession?: (worker: CockpitWorkerItem) => PtySession | undefined
  spawnProcess?: BackgroundSpawnFn
  attachProcess?: InteractiveAttachFn
  killProcess?: ProcessKillFn
  workerOutputRefreshMs?: number
  docLoadDebounceMs?: number
  isBinaryInstalled?: BinaryInstalledChecker
  signal?: AbortSignal
  signalTarget?: Pick<EventEmitter, 'on' | 'off'>
  onBeforeLoop?: () => void | Promise<void>
  updateChannel?: InstallChannel
  autoUpdateAllowed?: boolean
  currentVersion?: string
  eventStreamOptions?: Partial<
    Pick<
      SubscribeEventsOptions,
      | 'heartbeatMs'
      | 'readTimeoutMs'
      | 'reconnectMinMs'
      | 'reconnectMaxMs'
      | 'reconnectJitterRatio'
      | 'maxConsecutiveStreamFailures'
      | 'streamUpgradeIntervalMs'
      | 'fallbackPollMs'
      | 'maxFallbackPolls'
    >
  >
}

export function createTuiBackgroundSpawner(spawnFn: BackgroundSpawnFn = spawn): AgentSpawner {
  return (spec: AgentLaunchSpec) => {
    const child = spawnFn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      stdio: 'ignore',
    })

    const exitPromise = new Promise<{ exitCode: number | null; signal?: string | null }>(
      (resolveExit) => {
        child.once('exit', (code, sig) => {
          resolveExit({ exitCode: code, signal: sig })
        })
        child.once('error', () => {
          resolveExit({ exitCode: 1, signal: null })
        })
      },
    )

    return {
      ...(child.pid !== undefined ? { pid: child.pid } : {}),
      waitForExit: () => exitPromise,
    }
  }
}

export function readViewportSize(output: TtyWritable): { width: number; height: number } {
  const width =
    typeof output.columns === 'number' && Number.isFinite(output.columns) && output.columns > 0
      ? output.columns
      : 90
  const height =
    typeof output.rows === 'number' && Number.isFinite(output.rows) && output.rows > 0
      ? output.rows
      : 28
  return { width, height }
}

function buildRoleSlots(
  config: SupersonicUserConfig,
  workers: readonly CockpitWorkerItem[],
): CockpitRoleConcurrency[] {
  return Object.entries(config.runner.roles).map(([role, cfg]) => ({
    role,
    agent: cfg.agent,
    active: workers.filter((w) => w.role === role && w.state === 'working').length,
    max: cfg.max_concurrency,
  }))
}

function formatWorkerExitSummary(workers: readonly CockpitWorkerItem[]): string {
  if (workers.length === 0) {
    return ''
  }
  const lines = [
    `Stopped claiming new tasks. ${String(workers.length)} in-flight ${workers.length === 1 ? 'worker remains' : 'workers remain'} running:`,
  ]
  for (const w of workers) {
    const targetDesc = w.host === 'pty' ? `PTY ${w.target}` : `log ${w.logPath ?? w.target}`
    lines.push(`  - ${w.taskKey} (${w.role} · ${w.agent}) → ${targetDesc}`)
  }
  return `${lines.join('\n')}\n`
}

function createTerminalForSession(
  input: TtyReadable,
  output: TtyWritable,
  env: NodeJS.ProcessEnv,
): Terminal {
  if (input === process.stdin && output === process.stdout) {
    return new ProcessTerminal()
  }
  return new StreamTerminal(input, output, env)
}

export async function runInteractiveTuiSession(
  options: InteractiveTuiSessionOptions,
): Promise<void> {
  const {
    client,
    endpoint,
    token,
    projectId,
    boardId,
    cwd,
    configDir,
    homeDir,
    worktreeBootstrap,
    env,
    platform = process.platform,
    environment,
    emitOscStatus,
    input,
    output,
    openBrowser,
    runOpenerCommand,
    worktreeProvider,
    spawner,
    signal,
  } = options

  const signalTarget = options.signalTarget ?? process
  const controller = new AbortController()
  const isRawCapable = Boolean(input.isTTY && typeof input.setRawMode === 'function')
  const isOutputTty = Boolean(output.isTTY)
  const useAltScreen = isRawCapable || isOutputTty
  const ptySpawner: UniversalPtySpawner | null =
    !spawner && !options.spawnProcess
      ? createUniversalPtySpawner({
          repoRoot: cwd,
          env,
          platform,
          isTty: useAltScreen,
          headless: Boolean(options.headless),
          ...(options.killProcess ? { killProcess: options.killProcess } : {}),
          onAttentionChange: ({ session, attention }) => {
            if (controller.signal.aborted || cleanedUp) {
              return
            }
            const key = session.taskId ?? session.id
            if (attention) {
              workerAttentionByKey.set(key, attention)
            } else {
              workerAttentionByKey.delete(key)
            }
            syncWorkersState()
            redraw()
          },
        })
      : null
  const effectiveSpawner: AgentSpawner =
    spawner ??
    (options.spawnProcess ? createTuiBackgroundSpawner(options.spawnProcess) : ptySpawner!.spawn)
  const effectiveLaunchMode: AgentLaunchMode = options.headless
    ? 'headless'
    : ptySpawner
      ? ptySpawner.resolveLaunchMode()
      : useAltScreen
        ? 'interactive'
        : 'headless'

  const colorDepth = detectColorDepth({ env, isTTY: useAltScreen })
  const resolvedTheme = resolveTuiTheme({ theme: options.theme, env })
  const useHyperlink = environment.isHeadless || isOutputTty

  const initialUserConfig = loadUserConfig(configDir)
  let state: CockpitState = {
    ...options.initialState,
    runnerConfigured: Object.keys(initialUserConfig.runner.roles).length > 0,
    roleSlots: buildRoleSlots(initialUserConfig, options.initialState.workers),
  }

  let lastOscSequence = ''
  const syncOsc7501 = () => {
    if (!emitOscStatus) {
      return
    }
    const derived = deriveCockpitOsc7501State(state)
    const seq = encodeOsc7501(derived.state, derived.meta)
    if (seq !== lastOscSequence) {
      lastOscSequence = seq
      output.write(seq)
    }
  }

  let activeRunner: AutonomousQueueRunner | null = null
  let activeRunnerAbort: AbortController | null = null
  let activeRunnerTask: Promise<void> | null = null
  const manualWorkers = new Map<string, CockpitWorkerItem>(
    options.initialState.workers.map((w) => [w.taskId, w]),
  )
  const workerAttentionByKey = new Map<string, PtyAttentionState>()
  const workerAttentionUnsubs = new Map<string, { session: PtySession; unsub: () => void }>()
  const launchingTaskIds = new Set<string>()
  const operatorStoppedManualTaskIds = new Set<string>()
  const handedOffTaskKeys = new Set<string>()
  let refreshInFlight = false
  let refreshDirty = false
  let refreshReportStatus = false
  let wizardInProgress = false
  let attachInProgress = false
  let workerOutputTimer: ReturnType<typeof setInterval> | null = null
  let workerOutputUnsubscribe: (() => void) | null = null
  let workerOutputFlushTimer: ReturnType<typeof setTimeout> | null = null
  let workerOutputRefreshInFlight = false
  let tuiRunning = false
  let cleanedUp = false
  let remainingWorkersOnExit: CockpitWorkerItem[] = []
  let stoppedPtyCountOnExit = 0
  let resolveSessionLoop: (() => void) | null = null
  let rejectSessionLoop: ((err: Error) => void) | null = null

  const defaultWindowTitle = `Supersonic · ${state.snapshot.board.name}`

  const resolvePtySessionForWorker = (worker: {
    taskId?: string
    target?: string
    host?: 'pty' | 'headless'
  }): PtySession | undefined => {
    if (worker.host !== 'pty') {
      return undefined
    }
    if (options.getPtySession && worker.taskId && worker.target) {
      const matched = state.workers.find(
        (w) => w.taskId === worker.taskId || w.target === worker.target,
      )
      if (matched) {
        const injected = options.getPtySession(matched)
        if (injected) {
          return injected
        }
      }
    }
    if (worker.target) {
      const byTarget = ptySpawner?.getSession(worker.target)
      if (byTarget) {
        return byTarget
      }
    }
    if (worker.taskId) {
      return ptySpawner?.getSessionByTaskId(worker.taskId)
    }
    return undefined
  }

  const terminal = createTerminalForSession(input, output, env)

  const formatOpenedStatus = (res: OpenWebUrlResult, taskKey: string): string => {
    if (!res.opened) {
      if (res.copiedToClipboard) {
        const clickable = useHyperlink ? formatOsc8Hyperlink(res.url, 'Cmd+Click to open') : res.url
        return `Copied ${taskKey} URL to clipboard · ${clickable}`
      }
      const linkText = useHyperlink
        ? formatTerminalLinkLine(res.url, taskKey)
        : `${taskKey} (${res.url})`
      return `Open in browser: ${linkText}`
    }
    if (res.method === 'orca') {
      return `Opened ${taskKey} in Orca browser: ${res.url}`
    }
    if (res.method === 'rex') {
      return `Opened ${taskKey} via Rex: ${res.url}`
    }
    if (res.method === 'web_opener' && res.command) {
      return `Opened ${taskKey} via ${res.command}: ${res.url}`
    }
    return `Opened ${taskKey}: ${res.url}`
  }

  const openTaskUrl = (url: string, taskKey: string) => {
    const latestConfig = loadUserConfig(configDir)
    void openWebUrl(url, {
      env,
      platform,
      environment,
      isTty: useHyperlink,
      label: taskKey,
      oscOutput: terminal,
      ...(latestConfig.web_opener ? { webOpener: latestConfig.web_opener } : {}),
      ...(runOpenerCommand ? { runCommand: runOpenerCommand } : {}),
      ...(openBrowser ? { openSystemBrowser: openBrowser } : {}),
    })
      .then((res) => {
        if (controller.signal.aborted) {
          return
        }
        state = {
          ...state,
          statusMessage: formatOpenedStatus(res, taskKey),
        }
        redraw()
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) {
          return
        }
        const msg = err instanceof Error ? err.message : String(err)
        state = { ...state, statusMessage: `Open failed: ${msg}` }
        redraw()
      })
  }

  const tui = new TuiAltScreen(terminal, false, undefined, {
    mouse: true,
    wheelScrollLines: 'auto',
    openUrl: (url) => {
      openTaskUrl(url, 'link')
    },
  })

  const applyPtyAttentionToWorker = (worker: CockpitWorkerItem): CockpitWorkerItem => {
    if (worker.host !== 'pty' || worker.state === 'done') {
      return worker
    }
    const session = resolvePtySessionForWorker(worker)
    const attention =
      session?.getAttentionState?.() ??
      workerAttentionByKey.get(worker.taskId) ??
      workerAttentionByKey.get(worker.target)
    if (!attention) {
      return worker
    }
    return {
      ...worker,
      state: attention.state,
      attentionReason:
        attention.message ?? (attention.kind ? `${attention.kind} prompt` : 'Waiting for input'),
    }
  }

  const syncPtyAttentionSubscriptions = (workers: readonly CockpitWorkerItem[]) => {
    const activeKeys = new Set<string>()
    for (const w of workers) {
      if (w.host !== 'pty' || w.state === 'done') {
        continue
      }
      const session = resolvePtySessionForWorker(w)
      if (!session || session.closed) {
        continue
      }
      const key = w.taskId
      activeKeys.add(key)
      const existing = workerAttentionUnsubs.get(key)
      if (existing && existing.session === session) {
        continue
      }
      if (existing) {
        existing.unsub()
        workerAttentionUnsubs.delete(key)
      }

      if (typeof session.onAttentionChange === 'function') {
        const current = session.getAttentionState?.() ?? null
        if (current) {
          workerAttentionByKey.set(key, current)
        } else {
          workerAttentionByKey.delete(key)
        }
        const unsub = session.onAttentionChange((next) => {
          if (controller.signal.aborted || cleanedUp) {
            return
          }
          if (next) {
            workerAttentionByKey.set(key, next)
          } else {
            workerAttentionByKey.delete(key)
          }
          syncWorkersState()
          redraw()
        })
        workerAttentionUnsubs.set(key, { session, unsub })
      } else {
        let lastAttention: PtyAttentionState | null = null
        const parser = createOsc7501StreamParser((event) => {
          const derived = derivePtyAttentionFromOsc7501(event)
          if (derived === undefined) {
            return
          }
          const same =
            lastAttention === derived ||
            (lastAttention !== null &&
              derived !== null &&
              lastAttention.state === derived.state &&
              lastAttention.kind === derived.kind &&
              lastAttention.message === derived.message)
          if (same) {
            return
          }
          lastAttention = derived
          if (derived) {
            workerAttentionByKey.set(key, derived)
          } else {
            workerAttentionByKey.delete(key)
          }
          if (!controller.signal.aborted && !cleanedUp) {
            syncWorkersState()
            redraw()
          }
        })
        const initialRaw = session.getRawBuffer()
        if (initialRaw) {
          parser.feed(initialRaw)
        }
        const unsub = session.onData((chunk) => {
          parser.feed(chunk)
        })
        workerAttentionUnsubs.set(key, { session, unsub })
      }
    }

    for (const [key, entry] of workerAttentionUnsubs.entries()) {
      if (!activeKeys.has(key)) {
        entry.unsub()
        workerAttentionUnsubs.delete(key)
        workerAttentionByKey.delete(key)
      }
    }
  }

  const syncWorkersState = (configOverride?: SupersonicUserConfig) => {
    const cfg = configOverride ?? loadUserConfig(configDir)
    const runnerWorkers: CockpitWorkerItem[] = (activeRunner?.getActiveSlots() ?? []).map(
      (slot) => ({
        taskId: slot.taskId,
        taskKey: slot.taskKey,
        role: slot.role,
        agent: slot.agent,
        runId: slot.runId,
        worktreePath: slot.worktreePath,
        state: 'working',
        host: slot.target?.host ?? 'headless',
        target: slot.target?.target ?? slot.worktreePath,
        ...(slot.target?.logPath ? { logPath: slot.target.logPath } : {}),
        ...(slot.target?.backend ? { backend: slot.target.backend } : {}),
        ...(slot.target?.pid !== undefined ? { pid: slot.target.pid } : {}),
        ...(slot.interactive !== undefined ? { claimedSeen: Boolean(slot.claimedSeen) } : {}),
        startedAt: slot.startedAt,
      }),
    )

    const seenTaskIds = new Set(runnerWorkers.map((w) => w.taskId))
    const mergedWorkers = [...runnerWorkers]
    const pausedRoles = activeRunner?.getPausedRoles() ?? state.pausedRoles
    for (const paused of pausedRoles) {
      if (paused.ptyPreserved && paused.target?.host === 'pty' && !seenTaskIds.has(paused.taskId)) {
        seenTaskIds.add(paused.taskId)
        mergedWorkers.push({
          taskId: paused.taskId,
          taskKey: paused.taskKey,
          role: paused.role,
          agent: cfg.runner.roles[paused.role]?.agent ?? cfg.default_agent ?? 'agent',
          runId: paused.runId,
          worktreePath: paused.worktreePath,
          state: 'blocked',
          host: 'pty',
          target: paused.target.target,
          ...(paused.target.logPath ? { logPath: paused.target.logPath } : {}),
          ...(paused.target.backend ? { backend: paused.target.backend } : {}),
          ...(paused.target.pid !== undefined ? { pid: paused.target.pid } : {}),
          ...(paused.exitCode !== undefined ? { exitCode: paused.exitCode } : {}),
          attentionReason: paused.reason,
          startedAt: Date.now(),
        })
      }
    }
    for (const mw of manualWorkers.values()) {
      if (!seenTaskIds.has(mw.taskId)) {
        mergedWorkers.push(mw)
      }
    }

    syncPtyAttentionSubscriptions(mergedWorkers)
    const workersWithAttention = mergedWorkers.map((w) => applyPtyAttentionToWorker(w))

    const roleSlots = buildRoleSlots(cfg, workersWithAttention)

    let activeWorkerLog = state.activeWorkerLog ?? null
    if (activeWorkerLog) {
      const isLive = workersWithAttention.some(
        (w) =>
          (activeWorkerLog?.taskId ? w.taskId === activeWorkerLog.taskId : false) ||
          w.taskKey === activeWorkerLog?.taskKey,
      )
      activeWorkerLog = {
        ...activeWorkerLog,
        live: isLive,
      }
    }

    state = {
      ...state,
      runnerConfigured: Object.keys(cfg.runner.roles).length > 0,
      workers: workersWithAttention,
      pausedRoles,
      roleSlots,
      activeWorkerLog,
    }
  }

  const refreshPassiveUpdateNotice = (current: CockpitState): CockpitState => {
    if (!options.autoUpdateAllowed || !options.updateChannel) {
      return current
    }
    const cached = loadUpdateState(configDir)
    const nextNotice = resolvePassiveUpdateNotice({
      state: cached,
      currentVersion: options.currentVersion ?? SUPERSONIC_VERSION,
      channel: options.updateChannel,
    })
    if (
      current.updateNotice?.kind === nextNotice?.kind &&
      current.updateNotice?.version === nextNotice?.version
    ) {
      return current
    }
    return {
      ...current,
      updateNotice: nextNotice,
    }
  }

  const redraw = (force = false) => {
    if (cleanedUp || wizardInProgress || attachInProgress || !tuiRunning) {
      return
    }
    tui.renderNow(force)
    syncOsc7501()
  }

  const stopWorkerOutputPolling = () => {
    if (workerOutputTimer !== null) {
      clearInterval(workerOutputTimer)
      workerOutputTimer = null
    }
    if (workerOutputFlushTimer !== null) {
      clearTimeout(workerOutputFlushTimer)
      workerOutputFlushTimer = null
    }
    if (workerOutputUnsubscribe !== null) {
      workerOutputUnsubscribe()
      workerOutputUnsubscribe = null
    }
  }

  const refreshActiveWorkerOutput = async () => {
    const view = state.activeWorkerLog
    if (
      !view ||
      workerOutputRefreshInFlight ||
      cleanedUp ||
      controller.signal.aborted ||
      attachInProgress ||
      wizardInProgress
    ) {
      return
    }
    workerOutputRefreshInFlight = true
    const targetKey = view.taskKey
    const targetId = view.taskId
    const host = view.host ?? 'headless'
    const target = view.target ?? view.logPath

    try {
      const ptySession = resolvePtySessionForWorker({
        ...(targetId ? { taskId: targetId } : {}),
        target,
        host,
      })
      const targetInfo = {
        host,
        target,
        ...(view.logPath ? { logPath: view.logPath } : {}),
      }
      const result = ptySession
        ? { lines: ptySession.getOutputTail(200), source: 'pty' as const }
        : ptySpawner
          ? ptySpawner.readOutput(targetInfo, 200)
          : readWorkerOutput(targetInfo, { maxLines: 200 })
      if (controller.signal.aborted || cleanedUp) {
        return
      }
      const current = state.activeWorkerLog
      if (
        !current ||
        current.taskKey !== targetKey ||
        (targetId !== undefined && current.taskId !== targetId)
      ) {
        return
      }
      const isLive = state.workers.some(
        (w) =>
          (current.taskId ? w.taskId === current.taskId : false) || w.taskKey === current.taskKey,
      )
      const followBottom = current.followBottom ?? current.scroll === 0
      let nextScroll = 0
      if (!followBottom && result.lines.length > 0) {
        const added = Math.max(0, result.lines.length - current.lines.length)
        const maxScroll = Math.max(0, result.lines.length - 1)
        nextScroll = Math.max(1, Math.min(maxScroll, current.scroll + added))
      }
      state = {
        ...state,
        activeWorkerLog: {
          ...current,
          lines: result.lines,
          scroll: nextScroll,
          followBottom,
          live: isLive,
          loading: false,
          error: result.error ?? null,
        },
      }
      redraw()
    } finally {
      workerOutputRefreshInFlight = false
    }
  }

  const startWorkerOutputPolling = () => {
    stopWorkerOutputPolling()
    const currentView = state.activeWorkerLog
    if (currentView) {
      const ptySession = resolvePtySessionForWorker({
        ...(currentView.taskId ? { taskId: currentView.taskId } : {}),
        ...(currentView.target ? { target: currentView.target } : {}),
        ...(currentView.host ? { host: currentView.host } : {}),
      })
      if (ptySession && !ptySession.closed) {
        workerOutputUnsubscribe = ptySession.onData(() => {
          if (
            workerOutputFlushTimer !== null ||
            cleanedUp ||
            controller.signal.aborted ||
            attachInProgress ||
            wizardInProgress
          ) {
            return
          }
          workerOutputFlushTimer = setTimeout(() => {
            workerOutputFlushTimer = null
            void refreshActiveWorkerOutput()
          }, 50)
          if (typeof workerOutputFlushTimer.unref === 'function') {
            workerOutputFlushTimer.unref()
          }
        })
      }
    }
    const intervalMs = Math.max(50, options.workerOutputRefreshMs ?? 1_000)
    workerOutputTimer = setInterval(() => {
      if (!state.activeWorkerLog || cleanedUp || controller.signal.aborted) {
        stopWorkerOutputPolling()
        return
      }
      if (attachInProgress || wizardInProgress) {
        return
      }
      void refreshActiveWorkerOutput()
    }, intervalMs)
    if (typeof workerOutputTimer.unref === 'function') {
      workerOutputTimer.unref()
    }
  }

  const stopActiveRunner = () => {
    if (activeRunnerAbort) {
      const abortCtrl = activeRunnerAbort
      activeRunnerAbort = null
      abortCtrl.abort()
    }
  }

  const scheduleBoardRefresh = (opts: { reportStatus?: boolean } = {}) => {
    if (controller.signal.aborted) {
      return
    }
    if (opts.reportStatus) {
      refreshReportStatus = true
    }
    if (refreshInFlight) {
      refreshDirty = true
      return
    }
    refreshInFlight = true
    void (async () => {
      try {
        do {
          refreshDirty = false
          const shouldReportStatus = refreshReportStatus
          refreshReportStatus = false
          try {
            const updated = await client.listTasks(projectId, boardId, {
              includeCompleted: false,
              signal: controller.signal,
            })
            if (controller.signal.aborted) {
              return
            }
            const nextState = refreshPassiveUpdateNotice(
              mergeBoardSnapshotPreservingCompleted(state, updated),
            )
            state = shouldReportStatus
              ? {
                  ...nextState,
                  statusMessage: `Board refreshed (${String(updated.tasks.length)} ${updated.tasks.length === 1 ? 'task' : 'tasks'}).`,
                }
              : nextState
            syncWorkersState()
            redraw()
          } catch (err: unknown) {
            if (controller.signal.aborted) {
              return
            }
            const msg = err instanceof Error ? err.message : String(err)
            state = { ...state, statusMessage: `Refresh failed: ${msg}` }
            redraw()
          }
        } while (refreshDirty && !controller.signal.aborted)
      } finally {
        refreshInFlight = false
      }
    })()
  }

  const stagePageInFlight = new Set<string>()
  const loadCompletedStagePage = async (stage: string, cursor: string | null = null) => {
    if (controller.signal.aborted) {
      return
    }
    const flightKey = `${stage}:${cursor ?? '__initial__'}`
    if (stagePageInFlight.has(flightKey)) {
      return
    }
    stagePageInFlight.add(flightKey)

    const prevPage = state.stagePagination?.[stage]
    state = {
      ...state,
      stagePagination: {
        ...state.stagePagination,
        [stage]: {
          loaded: prevPage?.loaded ?? false,
          loading: !cursor,
          loadingMore: Boolean(cursor),
          nextCursor: prevPage?.nextCursor ?? null,
          error: null,
          ...(prevPage?.total !== undefined ? { total: prevPage.total } : {}),
        },
      },
    }
    redraw()

    try {
      const page = client.listTasksPage
        ? await client.listTasksPage(projectId, boardId, {
            stage,
            ...(cursor ? { cursor } : {}),
            signal: controller.signal,
          })
        : await client
            .listTasks(projectId, boardId, { stage, signal: controller.signal })
            .then((snap) => ({
              board: snap.board,
              items: snap.tasks,
              next: null as string | null,
              total: snap.tasks.length,
              stage_counts: snap.stage_counts,
            }))

      if (controller.signal.aborted) {
        return
      }

      const nextTasks = cursor
        ? mergeDedupeById(state.snapshot.tasks, page.items)
        : mergeDedupeById(
            state.snapshot.tasks.filter((task) => task.status !== stage),
            page.items,
          )
      const nextStageCounts = page.stage_counts ?? state.snapshot.stage_counts

      const updatedState = updateCockpitSnapshot(state, {
        board: page.board,
        tasks: nextTasks,
        ...(nextStageCounts !== undefined ? { stage_counts: nextStageCounts } : {}),
      })

      state = {
        ...updatedState,
        stagePagination: {
          ...updatedState.stagePagination,
          [stage]: {
            loaded: true,
            loading: false,
            loadingMore: false,
            nextCursor: page.next ?? null,
            error: null,
            ...(page.total !== undefined ? { total: page.total } : {}),
          },
        },
      }
      syncWorkersState()
      redraw()

      // When All + includeDoneInAll is active and this completed stage returned 0 items,
      // automatically chain-load the next unloaded completed stage (for multi-completed-stage boards).
      if (
        !cursor &&
        page.items.length === 0 &&
        state.selectedColumnIndex === 0 &&
        state.includeDoneInAll
      ) {
        const nextUnloaded = getCompletedStages(state.snapshot).find((s) => {
          const ps = state.stagePagination?.[s]
          return !ps || (!ps.loaded && !ps.loading)
        })
        if (nextUnloaded) {
          void loadCompletedStagePage(nextUnloaded, null)
        }
      }
    } catch (err: unknown) {
      if (controller.signal.aborted) {
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      const latestPage = state.stagePagination?.[stage]
      state = {
        ...state,
        stagePagination: {
          ...state.stagePagination,
          [stage]: {
            loaded: latestPage?.loaded ?? Boolean(cursor),
            loading: false,
            loadingMore: false,
            nextCursor: latestPage?.nextCursor ?? cursor,
            error: `Failed to load ${stage}: ${msg}`,
            ...(latestPage?.total !== undefined ? { total: latestPage.total } : {}),
          },
        },
        statusMessage: `Failed to load ${stage}: ${msg}`,
      }
      redraw()
    } finally {
      stagePageInFlight.delete(flightKey)
    }
  }

  const taskHistoryInFlight = new Set<string>()
  const loadTaskHistory = async (taskId: string, cursor: string | null = null) => {
    if (controller.signal.aborted || !client.readTask) {
      return
    }
    const flightKey = `${taskId}:${cursor ?? '__initial__'}`
    if (taskHistoryInFlight.has(flightKey)) {
      return
    }
    taskHistoryInFlight.add(flightKey)

    const prev = state.taskHistory?.[taskId]
    state = {
      ...state,
      taskHistory: {
        ...state.taskHistory,
        [taskId]: {
          taskId,
          items: prev?.items ?? [],
          nextCursor: prev?.nextCursor ?? null,
          loaded: prev?.loaded ?? false,
          loading: !cursor,
          loadingMore: Boolean(cursor),
          error: null,
        },
      },
    }
    redraw()

    try {
      const detail = await client.readTask(projectId, boardId, taskId, {
        ...(cursor ? { cursor } : {}),
        signal: controller.signal,
      })
      if (controller.signal.aborted) {
        return
      }
      const latest = state.taskHistory?.[taskId]
      const incomingItems = detail.history?.items ?? []
      const toKeyedHistory = (
        entries: readonly (typeof incomingItems)[number][],
      ): Array<{ id: string; entry: (typeof incomingItems)[number] }> =>
        entries.map((entry, idx) => ({
          id:
            entry.id !== undefined
              ? String(entry.id)
              : `${entry.action}:${entry.inserted_at ?? ''}:${entry.status ?? ''}:${String(idx)}`,
          entry,
        }))
      const mergedItems = cursor
        ? mergeDedupeById(toKeyedHistory(latest?.items ?? []), toKeyedHistory(incomingItems)).map(
            (x) => x.entry,
          )
        : dedupeById(toKeyedHistory(incomingItems)).map((x) => x.entry)
      state = {
        ...state,
        taskHistory: {
          ...state.taskHistory,
          [taskId]: {
            taskId,
            items: mergedItems,
            nextCursor: detail.history?.next ?? null,
            loaded: true,
            loading: false,
            loadingMore: false,
            error: null,
          },
        },
      }
      redraw()
    } catch (err: unknown) {
      if (controller.signal.aborted) {
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      const latest = state.taskHistory?.[taskId]
      state = {
        ...state,
        taskHistory: {
          ...state.taskHistory,
          [taskId]: {
            taskId,
            items: latest?.items ?? [],
            nextCursor: latest?.nextCursor ?? cursor,
            loaded: latest?.loaded ?? Boolean(cursor),
            loading: false,
            loadingMore: false,
            error: msg,
          },
        },
        statusMessage: `Task history load failed: ${msg}`,
      }
      redraw()
    } finally {
      taskHistoryInFlight.delete(flightKey)
    }
  }

  const triggerRefresh = () => {
    if (state.activeView === 'docs') {
      if (
        state.docs.searchResults !== null &&
        state.docs.searchLoadMoreError &&
        state.docs.searchNextCursor
      ) {
        void loadMoreDocsSearch(state.docs.searchQuery.trim(), state.docs.searchNextCursor)
        return
      }
      void refreshDocsPages({ reportStatus: true, reloadActiveDoc: true })
      return
    }
    if (state.activeView === 'calendar') {
      if (state.calendar.loadMoreError && state.calendar.nextCursor) {
        void loadMoreCalendarEvents(state.calendar.nextCursor)
        return
      }
      void refreshCalendarEvents({ reportStatus: true })
      scheduleBoardRefresh()
      return
    }
    scheduleBoardRefresh({ reportStatus: true })
    const activeStage = getActiveBoardStage(state)
    if (activeStage && isCompletedStage(state.snapshot, activeStage)) {
      const pageState = state.stagePagination?.[activeStage]
      if (pageState?.error && pageState.nextCursor) {
        void loadCompletedStagePage(activeStage, pageState.nextCursor)
      } else {
        void loadCompletedStagePage(activeStage, null)
      }
    } else if (state.selectedColumnIndex === 0 && state.includeDoneInAll) {
      for (const completedStage of getCompletedStages(state.snapshot)) {
        const pageState = state.stagePagination?.[completedStage]
        if (pageState?.error && pageState.nextCursor) {
          void loadCompletedStagePage(completedStage, pageState.nextCursor)
        } else if (pageState?.loaded || pageState?.error) {
          void loadCompletedStagePage(completedStage, null)
        }
      }
    }
    if (state.showDetail) {
      const selected = getSelectedTask(state)
      if (selected) {
        const hist = state.taskHistory?.[selected.id]
        if (hist?.error && hist.nextCursor) {
          void loadTaskHistory(selected.id, hist.nextCursor)
        } else if (!hist || hist.error) {
          void loadTaskHistory(selected.id, null)
        }
      }
    }
  }

  let latestDocRequestId = 0
  const docLoadDebounceMs = Math.max(0, options.docLoadDebounceMs ?? DEFAULT_DOC_LOAD_DEBOUNCE_MS)
  let docLoadDebounceTimer: ReturnType<typeof setTimeout> | null = null
  const clearPendingDocLoadTimer = () => {
    if (docLoadDebounceTimer !== null) {
      clearTimeout(docLoadDebounceTimer)
      docLoadDebounceTimer = null
    }
  }

  const loadDocumentById = async (documentId: string, opts: { silent?: boolean } = {}) => {
    clearPendingDocLoadTimer()
    if (controller.signal.aborted) {
      return
    }
    const reqId = ++latestDocRequestId
    if (!opts.silent) {
      state = {
        ...state,
        docs: {
          ...state.docs,
          activeDocumentId: documentId,
          documentLoading: true,
          documentError: null,
        },
      }
      redraw()
    }
    try {
      const doc = await client.readDocument(projectId, documentId, controller.signal)
      if (controller.signal.aborted || reqId !== latestDocRequestId) {
        return
      }
      state = {
        ...state,
        docs: {
          ...state.docs,
          activeDocument: doc,
          activeDocumentId: doc.id,
          documentLoading: false,
          documentError: null,
        },
      }
      redraw()
    } catch (err: unknown) {
      if (controller.signal.aborted || reqId !== latestDocRequestId) {
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      state = {
        ...state,
        docs: {
          ...state.docs,
          documentLoading: false,
          documentError: `Failed to load document: ${msg}`,
        },
        statusMessage: `Doc load failed: ${msg}`,
      }
      redraw()
    }
  }

  const scheduleDebouncedDocumentLoad = (documentId: string) => {
    clearPendingDocLoadTimer()
    if (controller.signal.aborted || cleanedUp) {
      return
    }
    if (state.docs.activeDocument?.id === documentId && !state.docs.documentError) {
      if (state.docs.documentLoading) {
        state = {
          ...state,
          docs: {
            ...state.docs,
            activeDocumentId: documentId,
            documentLoading: false,
          },
        }
        redraw()
      }
      return
    }
    if (docLoadDebounceMs === 0) {
      void loadDocumentById(documentId)
      return
    }
    docLoadDebounceTimer = setTimeout(() => {
      docLoadDebounceTimer = null
      if (controller.signal.aborted || cleanedUp) {
        return
      }
      if (state.docs.activeDocumentId !== documentId) {
        return
      }
      void loadDocumentById(documentId)
    }, docLoadDebounceMs)
  }

  const refreshDocsPages = async (
    opts: { reportStatus?: boolean; reloadActiveDoc?: boolean } = {},
  ) => {
    if (controller.signal.aborted) {
      return
    }
    if (!state.docs.loaded) {
      state = { ...state, docs: { ...state.docs, loading: true, error: null } }
      redraw()
    }
    try {
      const pages = await client.listPages(projectId, controller.signal)
      if (controller.signal.aborted) {
        return
      }
      const nodes = buildDocsTreeNodes(pages, state.docs.collapsedIds)
      const nextIdx = Math.max(
        0,
        Math.min(Math.max(0, nodes.length - 1), state.docs.selectedPageIndex),
      )
      const fallbackDocId = nodes[nextIdx]?.page.id ?? null
      const targetDocId = state.docs.activeDocumentId ?? fallbackDocId
      state = {
        ...state,
        docs: {
          ...state.docs,
          pages,
          loaded: true,
          loading: false,
          error: null,
          selectedPageIndex: nextIdx,
          activeDocumentId: targetDocId,
        },
        ...(opts.reportStatus
          ? {
              statusMessage: `Documents refreshed (${String(pages.length)} ${pages.length === 1 ? 'page' : 'pages'}).`,
            }
          : {}),
      }
      redraw()
      if (targetDocId && (opts.reloadActiveDoc || state.docs.activeDocument?.id !== targetDocId)) {
        await loadDocumentById(targetDocId, {
          silent: state.docs.activeDocument?.id === targetDocId,
        })
      }
    } catch (err: unknown) {
      if (controller.signal.aborted) {
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      state = {
        ...state,
        docs: {
          ...state.docs,
          loading: false,
          error: `Failed to load pages: ${msg}`,
        },
        statusMessage: `Docs refresh failed: ${msg}`,
      }
      redraw()
    }
  }

  let docsSearchGeneration = 0
  const docsSearchPageInFlight = new Set<string>()

  const searchDocsByQuery = async (query: string) => {
    if (controller.signal.aborted) {
      return
    }
    const gen = ++docsSearchGeneration
    docsSearchPageInFlight.clear()
    try {
      const page = client.searchLinksPage
        ? await client.searchLinksPage(projectId, query, {
            kind: 'document',
            signal: controller.signal,
          })
        : await client
            .searchLinks(projectId, query, 'document', controller.signal)
            .then((items) => ({ items, next: null as string | null }))
      if (controller.signal.aborted || gen !== docsSearchGeneration) {
        return
      }
      const results = dedupeById(page.items)
      state = {
        ...state,
        docs: {
          ...state.docs,
          searchResults: results,
          searchLoading: false,
          searchError: null,
          searchNextCursor: page.next ?? null,
          searchLoadingMore: false,
          searchLoadMoreError: null,
          selectedSearchIndex: 0,
        },
        statusMessage: `Found ${String(results.length)}${page.next ? '+' : ''} ${results.length === 1 ? 'document' : 'documents'} matching "${query}".`,
      }
      redraw()
      const first = results[0]
      if (first) {
        await loadDocumentById(first.id)
      }
    } catch (err: unknown) {
      if (controller.signal.aborted || gen !== docsSearchGeneration) {
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      state = {
        ...state,
        docs: {
          ...state.docs,
          searchResults: [],
          searchLoading: false,
          searchError: `Search failed: ${msg}`,
          searchNextCursor: null,
          searchLoadingMore: false,
          searchLoadMoreError: null,
        },
        statusMessage: `Docs search failed: ${msg}`,
      }
      redraw()
    }
  }

  const loadMoreDocsSearch = async (query: string, cursor: string) => {
    if (controller.signal.aborted || !client.searchLinksPage) {
      return
    }
    const flightKey = `${query}:${cursor}`
    if (docsSearchPageInFlight.has(flightKey)) {
      return
    }
    docsSearchPageInFlight.add(flightKey)
    const gen = docsSearchGeneration

    state = {
      ...state,
      docs: {
        ...state.docs,
        searchLoadingMore: true,
        searchLoadMoreError: null,
      },
    }
    redraw()

    try {
      const page = await client.searchLinksPage(projectId, query, {
        kind: 'document',
        cursor,
        signal: controller.signal,
      })
      if (
        controller.signal.aborted ||
        gen !== docsSearchGeneration ||
        state.docs.searchResults === null
      ) {
        return
      }
      const merged = mergeDedupeById(state.docs.searchResults, page.items)
      state = {
        ...state,
        docs: {
          ...state.docs,
          searchResults: merged,
          searchNextCursor: page.next ?? null,
          searchLoadingMore: false,
          searchLoadMoreError: null,
        },
      }
      redraw()
    } catch (err: unknown) {
      if (
        controller.signal.aborted ||
        gen !== docsSearchGeneration ||
        state.docs.searchResults === null
      ) {
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      state = {
        ...state,
        docs: {
          ...state.docs,
          searchLoadingMore: false,
          searchLoadMoreError: msg,
        },
        statusMessage: `Docs search load more failed: ${msg}`,
      }
      redraw()
    } finally {
      docsSearchPageInFlight.delete(flightKey)
    }
  }

  const calendarPageInFlight = new Set<string>()

  const refreshCalendarEvents = async (opts: { reportStatus?: boolean } = {}) => {
    if (controller.signal.aborted) {
      return
    }
    if (!state.calendar.loaded) {
      state = { ...state, calendar: { ...state.calendar, loading: true, error: null } }
      redraw()
    }
    try {
      const page = client.listEventsPage
        ? await client.listEventsPage(projectId, { signal: controller.signal })
        : await client
            .listEvents(projectId, controller.signal)
            .then((items) => ({ items, next: null as string | null }))
      if (controller.signal.aborted) {
        return
      }
      const events = dedupeById(page.items)
      calendarPageInFlight.clear()
      state = {
        ...state,
        calendar: {
          ...state.calendar,
          events,
          loaded: true,
          loading: false,
          error: null,
          nextCursor: page.next ?? null,
          loadingMore: false,
          loadMoreError: null,
        },
        ...(opts.reportStatus
          ? {
              statusMessage: `Calendar refreshed (${String(events.length)}${page.next ? '+' : ''} ${events.length === 1 ? 'event' : 'events'}).`,
            }
          : {}),
      }
      redraw()
    } catch (err: unknown) {
      if (controller.signal.aborted) {
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      state = {
        ...state,
        calendar: {
          ...state.calendar,
          loading: false,
          error: `Failed to load calendar events: ${msg}`,
        },
        statusMessage: `Calendar refresh failed: ${msg}`,
      }
      redraw()
    }
  }

  const loadMoreCalendarEvents = async (cursor: string) => {
    if (controller.signal.aborted || !client.listEventsPage) {
      return
    }
    if (calendarPageInFlight.has(cursor)) {
      return
    }
    calendarPageInFlight.add(cursor)
    state = {
      ...state,
      calendar: {
        ...state.calendar,
        loadingMore: true,
        loadMoreError: null,
      },
    }
    redraw()

    try {
      const page = await client.listEventsPage(projectId, {
        cursor,
        signal: controller.signal,
      })
      if (controller.signal.aborted) {
        return
      }
      const merged = mergeDedupeById(state.calendar.events, page.items)
      state = {
        ...state,
        calendar: {
          ...state.calendar,
          events: merged,
          nextCursor: page.next ?? null,
          loadingMore: false,
          loadMoreError: null,
        },
      }
      redraw()
    } catch (err: unknown) {
      if (controller.signal.aborted) {
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      state = {
        ...state,
        calendar: {
          ...state.calendar,
          loadingMore: false,
          loadMoreError: msg,
        },
        statusMessage: `Calendar load more failed: ${msg}`,
      }
      redraw()
    } finally {
      calendarPageInFlight.delete(cursor)
    }
  }

  const startRunnerWithConfig = (latestConfig: SupersonicUserConfig) => {
    const roleNames = Object.keys(latestConfig.runner.roles)
    const runnerAbort = new AbortController()
    activeRunnerAbort = runnerAbort
    const runner = new AutonomousQueueRunner({
      endpoint,
      token,
      projectId,
      boardId,
      repoRoot: cwd,
      ...(homeDir ? { homeDir } : {}),
      roles: latestConfig.runner.roles,
      cooldownMs: latestConfig.runner.cooldown_ms,
      permissions: latestConfig.runner.permissions,
      headless: effectiveLaunchMode === 'headless',
      launchMode: effectiveLaunchMode,
      ...(worktreeBootstrap ? { worktreeBootstrap } : {}),
      customTemplates: latestConfig.custom_templates,
      ...(worktreeProvider ? { worktreeProvider } : {}),
      spawner: effectiveSpawner,
      waitForIdleOnAbort: false,
      onLog: (msg) => {
        if (controller.signal.aborted) {
          return
        }
        const handoffMatch = /^Completed interactive handoff for ([^;]+);/.exec(msg)
        if (handoffMatch?.[1]) {
          handedOffTaskKeys.add(handoffMatch[1].trim())
        }
        state = appendRunnerActivity({ ...state, statusMessage: `Runner: ${msg}` }, msg)
        syncWorkersState(latestConfig)
        redraw()
      },
      onStateChange: () => {
        if (controller.signal.aborted) {
          return
        }
        syncWorkersState(latestConfig)
        redraw()
      },
      ...(emitOscStatus
        ? {
            onStatusChange: (status, meta) => {
              if (!cleanedUp && !wizardInProgress) {
                lastOscSequence = emitOsc7501(output, status, meta)
              }
            },
          }
        : {}),
    })
    activeRunner = runner

    const startMsg = `Autonomous queue runner started (${roleNames.join(', ')}).`
    state = appendRunnerActivity(
      {
        ...state,
        runnerConfigured: true,
        runnerEnabled: true,
        statusMessage: startMsg,
      },
      startMsg,
      'success',
    )
    syncWorkersState(latestConfig)
    redraw()

    const task = runner
      .run(runnerAbort.signal)
      .then(() => {
        if (activeRunnerAbort === runnerAbort) {
          activeRunnerAbort = null
          if (!controller.signal.aborted) {
            state = appendRunnerActivity(
              {
                ...state,
                runnerEnabled: false,
                statusMessage: 'Autonomous queue runner stopped.',
              },
              'Autonomous queue runner stopped.',
              'info',
            )
            syncWorkersState()
            redraw()
          }
        }
      })
      .catch((err: unknown) => {
        if (activeRunnerAbort === runnerAbort) {
          activeRunnerAbort = null
          if (!controller.signal.aborted) {
            const msg = err instanceof Error ? err.message : String(err)
            state = appendRunnerActivity(
              {
                ...state,
                runnerEnabled: false,
                statusMessage: `Runner error: ${msg}`,
              },
              `Runner error: ${msg}`,
              'error',
            )
            syncWorkersState()
            redraw()
          }
        }
      })
    activeRunnerTask = task
  }

  const runWizardInPlace = async () => {
    if (wizardInProgress || controller.signal.aborted) {
      return
    }
    if (!isInteractiveTty(input, output)) {
      const configPath = join(configDir, 'config.json')
      state = {
        ...state,
        runnerEnabled: false,
        statusMessage: `Interactive TTY required for wizard. Run "supersonic tui --configure-runner" or edit ${configPath}.`,
      }
      redraw()
      return
    }

    wizardInProgress = true
    if (tuiRunning) {
      tuiRunning = false
      tui.stop({ preserveScreen: true })
    }

    let wizardResult: Awaited<ReturnType<typeof runRunnerSetupWizard>> | null = null
    let wizardError: string | null = null

    try {
      const latestConfig = loadUserConfig(configDir)
      wizardResult = await runRunnerSetupWizard({
        board: state.snapshot.board,
        userConfig: latestConfig,
        configDir,
        workspaceDir: cwd,
        ...(homeDir ? { homeDir } : {}),
        env,
        platform,
        theme: resolvedTheme,
        input,
        output,
        signal: controller.signal,
        ...(options.isBinaryInstalled ? { isBinaryInstalled: options.isBinaryInstalled } : {}),
      })
    } catch (err) {
      wizardError = err instanceof Error ? err.message : String(err)
    } finally {
      wizardInProgress = false
      if (!cleanedUp && !controller.signal.aborted) {
        viewComponent.invalidate()
        tui.start()
        tui.setFocus(viewComponent)
        tuiRunning = true
      }
    }

    if (cleanedUp || controller.signal.aborted) {
      return
    }

    if (wizardError) {
      state = appendRunnerActivity(
        {
          ...state,
          statusMessage: `Runner setup failed: ${wizardError}`,
        },
        `Runner setup failed: ${wizardError}`,
        'error',
      )
      redraw(true)
      return
    }

    if (wizardResult?.status === 'saved') {
      syncWorkersState(wizardResult.config)
      const savedMsg = `Saved runner roles (${Object.keys(wizardResult.config.runner.roles).join(', ')}).`
      state = appendRunnerActivity({ ...state, statusMessage: savedMsg }, savedMsg, 'success')
      if (wizardResult.startRunner) {
        if (activeRunnerAbort) {
          stopActiveRunner()
        }
        startRunnerWithConfig(wizardResult.config)
        return
      }
    } else if (wizardResult?.status === 'cancelled') {
      state = { ...state, statusMessage: 'Runner setup cancelled.' }
    } else if (wizardResult?.status === 'skipped_all') {
      state = { ...state, statusMessage: 'No runner roles enabled.' }
    }

    redraw(true)
  }

  const triggerRunnerToggle = (requestedEnable: boolean) => {
    if (!requestedEnable || activeRunnerAbort) {
      stopActiveRunner()
      state = appendRunnerActivity(
        {
          ...state,
          runnerEnabled: false,
          statusMessage: 'Autonomous queue runner stopped.',
        },
        'Autonomous queue runner stopped.',
        'info',
      )
      syncWorkersState()
      redraw()
      return
    }

    const latestConfig = loadUserConfig(configDir)
    const roleNames = Object.keys(latestConfig.runner.roles)
    if (roleNames.length === 0) {
      void runWizardInPlace()
      return
    }

    startRunnerWithConfig(latestConfig)
  }

  const attachToPtyWorker = async (worker: CockpitWorkerItem) => {
    if (attachInProgress || wizardInProgress || cleanedUp || controller.signal.aborted) {
      return
    }
    const session = options.getPtySession?.(worker) ?? resolvePtySessionForWorker(worker)
    if (!session || session.closed) {
      state = {
        ...state,
        statusMessage: `${worker.taskKey} PTY session is no longer active — press f to view log output.`,
      }
      redraw()
      return
    }

    const savedSelectedWorkerIndex = state.selectedWorkerIndex
    const hadActiveWorkerLog = Boolean(state.activeWorkerLog)
    attachInProgress = true
    stopWorkerOutputPolling()

    if (tuiRunning) {
      tuiRunning = false
      tui.stop({ preserveScreen: true })
    }

    const attachedTitle = `${worker.taskKey} · ^Q detach`
    const pinnedTitleSeq = `${encodeOscWindowTitle(attachedTitle)}${encodeOsc7501Title(attachedTitle)}`
    const titleSanitizer = createAttachedOscTitleSanitizer(attachedTitle)
    output.write(`${ATTACH_ALT_SCREEN_SEQUENCE}${pinnedTitleSeq}`)

    const cachedRaw = session.getRawBuffer()
    if (cachedRaw.trim().length === 0) {
      output.write(
        `\r\nSupersonic · Attached to ${worker.taskKey} (${worker.agent}) — press Ctrl+Q to detach\r\n`,
      )
    } else {
      const sanitizedCached = `${titleSanitizer.feed(cachedRaw)}${titleSanitizer.flush()}`
      if (sanitizedCached) {
        output.write(sanitizedCached)
      }
      output.write(pinnedTitleSeq)
    }

    if (isRawCapable) {
      try {
        input.setRawMode?.(true)
      } catch {
        // Ignore raw mode errors on virtual streams
      }
    }
    input.resume?.()

    type AttachExitReason =
      | { kind: 'detached' }
      | { kind: 'handed_off' }
      | { kind: 'exited'; exitCode: number | null; signal?: string | null }
      | { kind: 'aborted' }

    const exitReason = await new Promise<AttachExitReason>((resolveAttach) => {
      let settled = false
      let lastCols = 0
      let lastRows = 0
      let nudgeTimer: ReturnType<typeof setTimeout> | null = null

      const clearNudgeTimer = () => {
        if (nudgeTimer !== null) {
          clearTimeout(nudgeTimer)
          nudgeTimer = null
        }
      }

      const finish = (reason: AttachExitReason) => {
        if (settled) {
          return
        }
        settled = true
        clearNudgeTimer()
        unsubscribeData()
        input.off('data', onAttachedInput)
        output.off('resize', onAttachedResize)
        if (output === process.stdout) {
          signalTarget.off('SIGWINCH', onAttachedResize)
        }
        controller.signal.removeEventListener('abort', onSessionAbort)
        resolveAttach(reason)
      }

      const unsubscribeData = session.onData((chunk) => {
        if (settled) {
          return
        }
        try {
          const sanitized = titleSanitizer.feed(chunk)
          if (sanitized) {
            output.write(sanitized)
          }
        } catch {
          // Ignore output stream errors during attach
        }
      })

      const onAttachedInput = (chunk: Buffer | string) => {
        if (settled) {
          return
        }
        if (isDetachKeySequence(chunk)) {
          finish({ kind: 'detached' })
          return
        }
        session.write(typeof chunk === 'string' ? chunk : new Uint8Array(chunk))
      }

      const onAttachedResize = () => {
        if (settled) {
          return
        }
        clearNudgeTimer()
        const { width: nextCols, height: nextRows } = readViewportSize(output)
        if (nextCols === lastCols && nextRows === lastRows) {
          return
        }
        lastCols = nextCols
        lastRows = nextRows
        session.resize(nextCols, nextRows)
      }

      const onSessionAbort = () => {
        finish({ kind: 'aborted' })
      }

      input.on('data', onAttachedInput)
      output.on('resize', onAttachedResize)
      if (output === process.stdout) {
        signalTarget.on('SIGWINCH', onAttachedResize)
      }
      controller.signal.addEventListener('abort', onSessionAbort, { once: true })

      // Delayed SIGWINCH resize nudge (cols - 1 -> cols) so the kernel does not coalesce
      // both signals before the attached agent redraws a crisp full frame
      const { width: initialCols, height: initialRows } = readViewportSize(output)
      const nudgeCols = initialCols > 1 ? initialCols - 1 : 1
      lastCols = nudgeCols
      lastRows = initialRows
      session.resize(nudgeCols, initialRows)
      nudgeTimer = setTimeout(() => {
        nudgeTimer = null
        if (settled || session.closed) {
          return
        }
        const { width: restoreCols, height: restoreRows } = readViewportSize(output)
        lastCols = restoreCols
        lastRows = restoreRows
        session.resize(restoreCols, restoreRows)
      }, ATTACH_RESIZE_NUDGE_DELAY_MS)
      if (typeof nudgeTimer.unref === 'function') {
        nudgeTimer.unref()
      }

      void session
        .waitForExit()
        .then((exit) => {
          if (handedOffTaskKeys.has(worker.taskKey) || exit.signal === 'HANDOFF') {
            finish({ kind: 'handed_off' })
          } else {
            finish({
              kind: 'exited',
              exitCode: exit.exitCode,
              ...(exit.signal !== undefined ? { signal: exit.signal } : {}),
            })
          }
        })
        .catch(() => {
          finish({ kind: 'exited', exitCode: 1, signal: null })
        })
    })

    // Cleanly reset terminal modes & restore Supersonic window title before returning to pi-tui
    try {
      const trailing = titleSanitizer.flush()
      if (trailing) {
        output.write(trailing)
      }
      output.write(
        `${TERMINAL_MODE_RESET_SEQUENCE}${encodeOscWindowTitle(defaultWindowTitle)}${encodeOsc7501Title(defaultWindowTitle)}`,
      )
    } catch {
      // Ignore write errors during restore
    }
    if (isRawCapable) {
      try {
        input.setRawMode?.(false)
      } catch {
        // Ignore raw mode reset errors on virtual streams
      }
    }

    attachInProgress = false
    if (cleanedUp || controller.signal.aborted || exitReason.kind === 'aborted') {
      return
    }

    syncWorkersState()
    const totalSelectable = state.workers.length + state.pausedRoles.length
    const restoredIndex =
      totalSelectable === 0
        ? 0
        : Math.max(0, Math.min(totalSelectable - 1, savedSelectedWorkerIndex))

    let toastMessage: string
    if (exitReason.kind === 'detached') {
      toastMessage = `Detached from ${worker.taskKey} — still running in background`
    } else if (exitReason.kind === 'handed_off') {
      toastMessage = `${worker.taskKey} handed off — returned to Supersonic`
    } else if (exitReason.exitCode !== null) {
      toastMessage = `${worker.taskKey} exited (code ${String(exitReason.exitCode)}) — returned to Supersonic`
    } else if (exitReason.signal) {
      toastMessage = `${worker.taskKey} exited (signal ${exitReason.signal}) — returned to Supersonic`
    } else {
      toastMessage = `${worker.taskKey} exited — returned to Supersonic`
    }

    state = {
      ...state,
      activeView: 'workers',
      selectedWorkerIndex: restoredIndex,
      statusMessage: toastMessage,
    }

    viewComponent.invalidate()
    tui.start()
    tui.setFocus(viewComponent)
    tuiRunning = true
    syncWorkersState()
    redraw(true)

    if (hadActiveWorkerLog && state.activeWorkerLog) {
      void refreshActiveWorkerOutput()
      startWorkerOutputPolling()
    }
  }

  const applyCockpitAction = (action: CockpitAction) => {
    if (action.type === 'quit') {
      clearPendingDocLoadTimer()
      if (action.stopActivePtys) {
        const activePtyWorkers = state.workers.filter((w) => w.host === 'pty' && w.state !== 'done')
        stoppedPtyCountOnExit = activePtyWorkers.length
        for (const w of activePtyWorkers) {
          activeRunner?.markWorkerStopped(w.taskId)
          if (manualWorkers.has(w.taskId)) {
            operatorStoppedManualTaskIds.add(w.taskId)
            manualWorkers.delete(w.taskId)
          }
          const injectedSession = options.getPtySession?.(w)
          if (injectedSession && !injectedSession.closed) {
            injectedSession.kill('SIGTERM')
          }
        }
        ptySpawner?.stopAll()
      }
      if (emitOscStatus) {
        emitOsc7501(output, 'done')
      }
      controller.abort()
      resolveSessionLoop?.()
      return
    }

    if (action.type === 'refresh') {
      redraw()
      triggerRefresh()
      return
    }

    if (action.type === 'switch_view') {
      if (action.view !== 'docs') {
        clearPendingDocLoadTimer()
      }
      redraw()
      if (action.view === 'docs' && !state.docs.loaded && !state.docs.loading) {
        void refreshDocsPages()
      } else if (action.view === 'calendar') {
        if (!state.calendar.loaded && !state.calendar.loading) {
          void refreshCalendarEvents()
        }
        if (!state.docs.loaded && !state.docs.loading) {
          void refreshDocsPages()
        }
      }
      return
    }

    if (action.type === 'load_document') {
      redraw()
      if (action.debounce) {
        scheduleDebouncedDocumentLoad(action.documentId)
      } else {
        clearPendingDocLoadTimer()
        void loadDocumentById(action.documentId)
      }
      return
    }

    if (action.type === 'search_docs') {
      redraw()
      void searchDocsByQuery(action.query)
      return
    }

    if (action.type === 'load_stage_page') {
      redraw()
      void loadCompletedStagePage(action.stage, action.cursor ?? null)
      return
    }

    if (action.type === 'load_more_docs_search') {
      redraw()
      void loadMoreDocsSearch(action.query, action.cursor)
      if (
        state.docs.activeDocumentId &&
        state.docs.activeDocument?.id !== state.docs.activeDocumentId
      ) {
        scheduleDebouncedDocumentLoad(state.docs.activeDocumentId)
      }
      return
    }

    if (action.type === 'load_more_calendar') {
      redraw()
      void loadMoreCalendarEvents(action.cursor)
      return
    }

    if (action.type === 'load_task_history') {
      redraw()
      void loadTaskHistory(action.taskId, action.cursor ?? null)
      return
    }

    if (action.type === 'open_url') {
      openTaskUrl(action.url, action.label)
      redraw()
      return
    }

    if (action.type === 'toggle_runner') {
      triggerRunnerToggle(action.enabled)
      return
    }

    if (action.type === 'configure_runner') {
      void runWizardInPlace()
      return
    }

    if (action.type === 'focus_worker') {
      const worker = action.worker
      state = {
        ...state,
        activeWorkerLog: {
          taskId: worker.taskId,
          taskKey: worker.taskKey,
          host: worker.host,
          target: worker.target,
          logPath: worker.logPath ?? worker.target,
          lines: [],
          scroll: 0,
          followBottom: true,
          live: worker.state === 'working',
          loading: true,
          error: null,
        },
        statusMessage: `Viewing output for ${worker.taskKey} (${worker.host}:${worker.target}).`,
      }
      redraw()
      void refreshActiveWorkerOutput()
      startWorkerOutputPolling()
      return
    }

    if (action.type === 'attach_worker') {
      void attachToPtyWorker(action.worker)
      return
    }

    if (action.type === 'stop_worker') {
      const worker = action.worker
      activeRunner?.markWorkerStopped(worker.taskId)
      if (manualWorkers.has(worker.taskId)) {
        operatorStoppedManualTaskIds.add(worker.taskId)
      }
      const targetInfo = {
        host: worker.host,
        target: worker.target,
        ...(worker.logPath ? { logPath: worker.logPath } : {}),
        ...(worker.pid !== undefined ? { pid: worker.pid } : {}),
      }
      const res = ptySpawner
        ? ptySpawner.stopTarget(targetInfo)
        : stopWorkerTarget(
            targetInfo,
            options.killProcess ? { killProcess: options.killProcess } : undefined,
          )
      if (!controller.signal.aborted) {
        if (res.stopped) {
          manualWorkers.delete(worker.taskId)
          if (
            state.activeWorkerLog &&
            (state.activeWorkerLog.taskId === worker.taskId ||
              state.activeWorkerLog.taskKey === worker.taskKey)
          ) {
            state = {
              ...state,
              activeWorkerLog: {
                ...state.activeWorkerLog,
                live: false,
              },
            }
          }
        } else {
          operatorStoppedManualTaskIds.delete(worker.taskId)
        }
        const logMsg = res.stopped
          ? `Stopped worker ${worker.taskKey} (${worker.host}:${worker.target}): ${res.message}`
          : res.message
        state = appendRunnerActivity(
          { ...state, statusMessage: res.message },
          logMsg,
          res.stopped ? 'info' : 'warn',
        )
        syncWorkersState()
        redraw()
      }
      return
    }

    if (action.type === 'resume_role') {
      const role = action.role
      const resumedInRunner = activeRunner?.resumeRole(role) ?? false
      const nextPaused = state.pausedRoles.filter((p) => p.role !== role)
      const msg = resumedInRunner ? `Resumed role "${role}".` : `Cleared paused role "${role}".`
      state = appendRunnerActivity(
        {
          ...state,
          pausedRoles: nextPaused,
          statusMessage: msg,
        },
        msg,
        'success',
      )
      syncWorkersState()
      redraw()
      return
    }

    if (action.type === 'open_link') {
      const { url, task } = action
      openTaskUrl(url, task.key)
      redraw()
      return
    }

    if (action.type === 'launch') {
      const taskToLaunch = action.task
      const stageKind = state.snapshot.board.statuses[taskToLaunch.status]?.kind
      if (stageKind === 'completed') {
        state = {
          ...state,
          statusMessage: `${taskToLaunch.key} is already completed (${taskToLaunch.status}).`,
        }
        redraw()
        return
      }
      if (
        launchingTaskIds.has(taskToLaunch.id) ||
        manualWorkers.has(taskToLaunch.id) ||
        state.workers.some((w) => w.taskId === taskToLaunch.id && w.state === 'working')
      ) {
        state = {
          ...state,
          statusMessage: `${taskToLaunch.key} already has an active worker — press 4 or w to inspect.`,
        }
        redraw()
        return
      }
      if (taskToLaunch.leased === true) {
        const runHint = taskToLaunch.lease_run ? ` (run ${taskToLaunch.lease_run.slice(0, 8)})` : ''
        state = {
          ...state,
          statusMessage: `${taskToLaunch.key} is already leased${runHint} — wait for handoff or expiry.`,
        }
        redraw()
        return
      }
      if (taskToLaunch.blockers.length > 0) {
        state = {
          ...state,
          statusMessage: `${taskToLaunch.key} is blocked by ${taskToLaunch.blockers.join(', ')} — finish prerequisites first.`,
        }
        redraw()
        return
      }

      launchingTaskIds.add(taskToLaunch.id)
      if (emitOscStatus) {
        lastOscSequence = emitOsc7501(output, 'working', {
          taskKey: taskToLaunch.key,
          ...(taskToLaunch.role ? { role: taskToLaunch.role } : {}),
        })
      }
      const latestConfig = loadUserConfig(configDir)
      const roleConfig = taskToLaunch.role
        ? latestConfig.runner.roles[taskToLaunch.role]
        : undefined
      const roleAgent = roleConfig?.agent
      const resolvedAgent = roleAgent ?? latestConfig.default_agent ?? 'claude-code'
      const resolvedPermissions = roleConfig?.permissions ?? latestConfig.runner.permissions
      void launchTaskFromCockpit({
        client,
        projectId,
        boardId,
        task: taskToLaunch,
        agent: resolvedAgent,
        mode: effectiveLaunchMode,
        ...(resolvedPermissions ? { permissions: resolvedPermissions } : {}),
        repoRoot: cwd,
        ...(homeDir ? { homeDir } : {}),
        ...(worktreeBootstrap ? { worktreeBootstrap } : {}),
        customTemplates: latestConfig.custom_templates,
        ...(worktreeProvider ? { worktreeProvider } : {}),
        spawner: effectiveSpawner,
      })
        .then((res) => {
          if (controller.signal.aborted) {
            return
          }
          const workerPid = res.target?.pid ?? res.handle?.pid
          const workerEntry: CockpitWorkerItem = {
            taskId: taskToLaunch.id,
            taskKey: taskToLaunch.key,
            role: taskToLaunch.role ?? 'worker',
            agent: resolvedAgent,
            runId: res.runId,
            worktreePath: res.worktreePath,
            state: 'working',
            host: res.target?.host ?? 'headless',
            target: res.target?.target ?? res.worktreePath,
            ...(res.target?.logPath ? { logPath: res.target.logPath } : {}),
            ...(res.target?.backend ? { backend: res.target.backend } : {}),
            ...(workerPid !== undefined ? { pid: workerPid } : {}),
            startedAt: Date.now(),
          }
          manualWorkers.set(taskToLaunch.id, workerEntry)

          if (res.handle) {
            void res.handle.waitForExit().then(({ signal: exitSig }) => {
              if (exitSig === 'DETACHED') {
                return
              }
              const wasOperatorStopped = operatorStoppedManualTaskIds.delete(taskToLaunch.id)
              manualWorkers.delete(taskToLaunch.id)
              if (!controller.signal.aborted) {
                if (!wasOperatorStopped) {
                  state = appendRunnerActivity(
                    state,
                    `Worker finished for ${taskToLaunch.key}.`,
                    'info',
                  )
                }
                syncWorkersState()
                redraw()
              }
            })
          }

          const launchMsg = `Launched ${taskToLaunch.key} (${resolvedAgent}) in ${res.worktreePath} (run ${res.runId.slice(0, 8)})`
          state = appendRunnerActivity({ ...state, statusMessage: launchMsg }, launchMsg, 'success')
          syncWorkersState(latestConfig)
          redraw()
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) {
            return
          }
          const msg = err instanceof Error ? err.message : String(err)
          state = appendRunnerActivity(
            { ...state, statusMessage: `Launch failed: ${msg}` },
            `Launch failed (${taskToLaunch.key}): ${msg}`,
            'error',
          )
          redraw()
        })
        .finally(() => {
          launchingTaskIds.delete(taskToLaunch.id)
        })
      redraw()
      return
    }

    redraw()
  }

  const handleKey = (key: string, hitMap: CockpitLayoutHitMap | null) => {
    if (wizardInProgress || attachInProgress || cleanedUp) {
      return
    }
    const pageSize = Math.max(1, terminal.rows - 8)
    const next = handleCockpitKey(state, key, { pageSize, width: terminal.columns, hitMap })
    state = next.state
    if (!state.activeWorkerLog && workerOutputTimer !== null) {
      stopWorkerOutputPolling()
    }
    applyCockpitAction(next.action)
  }

  const handleMouse = (
    event: TuiMouseEvent,
    hitMap: CockpitLayoutHitMap | null,
  ): TuiMouseEventResult | undefined => {
    if (wizardInProgress || attachInProgress || cleanedUp || !hitMap) {
      return undefined
    }
    const next = handleCockpitMouse(state, event, hitMap)
    if (!next.handled) {
      return undefined
    }
    state = next.state
    if (!state.activeWorkerLog && workerOutputTimer !== null) {
      stopWorkerOutputPolling()
    }
    applyCockpitAction(next.action)
    return { handled: true }
  }

  const viewComponent = new CockpitViewComponent({
    getState: () => state,
    getHeight: () => terminal.rows,
    isTextInputActive: () =>
      state.activeView === 'docs' && state.docs.searchActive && !state.showHelp,
    getSearchInput: () => state.docs.searchInput ?? null,
    renderFrame: (width, height, renderOpts) =>
      renderCockpitFrame(state, {
        width,
        height,
        color: colorDepth,
        theme: resolvedTheme,
        hyperlink: useHyperlink,
        interactive: true,
        focused: renderOpts?.focused ?? true,
      }),
    onKey: handleKey,
    onMouse: handleMouse,
  })

  tui.setLayoutRoot(viewComponent)
  tui.setFocus(viewComponent)

  const onExternalAbort = () => {
    controller.abort()
  }
  const onTerminateSignal = () => {
    controller.abort()
  }
  const onInputError = (err: Error) => {
    rejectSessionLoop?.(err)
    controller.abort()
  }

  const cleanup = () => {
    if (cleanedUp) {
      return
    }
    cleanedUp = true
    clearPendingDocLoadTimer()
    stopWorkerOutputPolling()
    for (const entry of workerAttentionUnsubs.values()) {
      entry.unsub()
    }
    workerAttentionUnsubs.clear()
    workerAttentionByKey.clear()
    const activePtysRemaining = state.workers.filter((w) => w.host === 'pty' && w.state !== 'done')
    if (stoppedPtyCountOnExit === 0 && activePtysRemaining.length > 0) {
      stoppedPtyCountOnExit = activePtysRemaining.length
      for (const w of activePtysRemaining) {
        const injectedSession = options.getPtySession?.(w)
        if (injectedSession && !injectedSession.closed) {
          injectedSession.kill('SIGTERM')
        }
      }
      ptySpawner?.stopAll()
    }
    remainingWorkersOnExit = state.workers.filter((w) => w.state === 'working' && w.host !== 'pty')
    stopActiveRunner()
    controller.abort()
    signal?.removeEventListener('abort', onExternalAbort)
    signalTarget.off('SIGINT', onTerminateSignal)
    signalTarget.off('SIGTERM', onTerminateSignal)
    input.off('error', onInputError)

    if (tuiRunning) {
      tuiRunning = false
      try {
        tui.stop({ preserveScreen: true })
      } catch {
        // Ignore write errors during terminal teardown
      }
    }

    if (stoppedPtyCountOnExit > 0) {
      try {
        const noun = stoppedPtyCountOnExit === 1 ? 'worker' : 'workers'
        output.write(
          `Stopped ${String(stoppedPtyCountOnExit)} interactive PTY ${noun}; Git worktrees preserved.\n`,
        )
      } catch {
        // Ignore write errors during terminal teardown
      }
    }

    if (remainingWorkersOnExit.length > 0) {
      try {
        output.write(formatWorkerExitSummary(remainingWorkersOnExit))
      } catch {
        // Ignore write errors during terminal teardown
      }
    }
  }

  let eventsTask: Promise<unknown> | null = null

  try {
    signal?.addEventListener('abort', onExternalAbort, { once: true })
    signalTarget.on('SIGINT', onTerminateSignal)
    signalTarget.on('SIGTERM', onTerminateSignal)
    input.once('error', onInputError)

    tui.start()
    tui.setFocus(viewComponent)
    tuiRunning = true
    syncWorkersState()
    redraw(true)

    if (options.onBeforeLoop) {
      await options.onBeforeLoop()
    }

    if (options.autoStartRunner) {
      triggerRunnerToggle(true)
    }

    if (state.activeView === 'docs' && !state.docs.loaded) {
      void refreshDocsPages()
    } else if (state.activeView === 'calendar' && !state.calendar.loaded) {
      void refreshCalendarEvents()
      if (!state.docs.loaded) {
        void refreshDocsPages()
      }
    }

    eventsTask = subscribeSep3415Events({
      ...options.eventStreamOptions,
      endpoint,
      token,
      events: [
        'board.updated',
        'task.claimable',
        'task.human_gated',
        'document.updated',
        'calendar.event_changed',
      ],
      arguments: { project_id: projectId, board_id: boardId },
      signal: controller.signal,
      onOpen: ({ mode }) => {
        if (controller.signal.aborted) {
          return
        }
        state = { ...state, connectionMode: mode }
        redraw()
      },
      onStateChange: ({ state: nextMode }) => {
        if (controller.signal.aborted) {
          return
        }
        if (nextMode === 'reconnecting' && state.connectionMode !== 'reconnecting') {
          state = { ...state, connectionMode: 'reconnecting' }
          redraw()
        } else if (
          (nextMode === 'stream' || nextMode === 'poll') &&
          state.connectionMode !== nextMode
        ) {
          state = { ...state, connectionMode: nextMode }
          redraw()
        }
      },
      onResync: () => {
        scheduleBoardRefresh()
        if (state.docs.loaded) {
          void refreshDocsPages({ reloadActiveDoc: true })
        }
        if (state.calendar.loaded) {
          void refreshCalendarEvents()
        }
      },
      onEvent: (ev) => {
        if (ev.event === 'document.updated') {
          if (state.docs.loaded || state.activeView === 'docs') {
            void refreshDocsPages({ reloadActiveDoc: true })
          }
          return
        }
        if (ev.event === 'calendar.event_changed') {
          if (state.calendar.loaded || state.activeView === 'calendar') {
            void refreshCalendarEvents()
          }
          scheduleBoardRefresh()
          return
        }
        scheduleBoardRefresh()
      },
      onFallbackTick: () => {
        scheduleBoardRefresh()
      },
      onRevoked: () => {
        state = appendRunnerActivity(
          { ...state, connectionMode: 'revoked', statusMessage: 'Access revoked.' },
          'Access revoked.',
          'error',
        )
        redraw()
        controller.abort()
      },
    }).catch(() => {})

    await new Promise<void>((resolveLoop, rejectLoop) => {
      resolveSessionLoop = resolveLoop
      rejectSessionLoop = rejectLoop

      if (controller.signal.aborted) {
        resolveLoop()
        return
      }

      controller.signal.addEventListener(
        'abort',
        () => {
          resolveLoop()
        },
        { once: true },
      )
    })
  } finally {
    cleanup()
    const pending: Promise<unknown>[] = []
    if (eventsTask) {
      pending.push(eventsTask)
    }
    if (activeRunnerTask) {
      pending.push(activeRunnerTask)
    }
    if (pending.length > 0) {
      await Promise.allSettled(pending)
    }
  }
}
