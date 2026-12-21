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
  createHostNativeSpawner,
  deriveCockpitOsc7501State,
  detectColorDepth,
  emitOsc7501,
  encodeOsc7501,
  focusWorkerTarget,
  formatOsc8Hyperlink,
  formatTerminalLinkLine,
  handleCockpitKey,
  handleCockpitMouse,
  launchTaskFromCockpit,
  loadUpdateState,
  loadUserConfig,
  openWebUrl,
  readWorkerOutput,
  renderCockpitFrame,
  resolvePassiveUpdateNotice,
  resolveTuiTheme,
  stopWorkerTarget,
  subscribeSep3415Events,
  updateCockpitSnapshot,
  type AgentLaunchSpec,
  type AgentSpawner,
  type CockpitAction,
  type CockpitLayoutHitMap,
  type CockpitRoleConcurrency,
  type CockpitState,
  type CockpitWorkerItem,
  type HostCommandExecutor,
  type InstallChannel,
  type SupersonicRestClient,
  type OpenWebUrlResult,
  type ProcessKillFn,
  type SubscribeEventsOptions,
  type SupersonicUserConfig,
  type Terminal,
  type TerminalEnvironment,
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
export const DEFAULT_DOC_LOAD_DEBOUNCE_MS = 135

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
  openBrowser?: (url: string) => void | Promise<void>
  runOpenerCommand?: WebOpenerCommandRunner
  worktreeProvider?: WorktreeProvider
  spawner?: AgentSpawner
  spawnProcess?: BackgroundSpawnFn
  attachProcess?: InteractiveAttachFn
  hostExecutor?: HostCommandExecutor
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
    const targetDesc =
      w.host === 'herdr'
        ? `Herdr pane ${w.target}`
        : w.host === 'rex'
          ? `Rex block ${w.target}`
          : `log ${w.logPath ?? w.target}`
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
  const effectiveSpawner: AgentSpawner =
    spawner ??
    (options.spawnProcess
      ? createTuiBackgroundSpawner(options.spawnProcess)
      : createHostNativeSpawner({
          repoRoot: cwd,
          env,
          stopPollingSignal: controller.signal,
          ...(options.hostExecutor ? { executor: options.hostExecutor } : {}),
        }))

  const isRawCapable = Boolean(input.isTTY && typeof input.setRawMode === 'function')
  const isOutputTty = Boolean(output.isTTY)
  const useAltScreen = isRawCapable || isOutputTty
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
  const launchingTaskIds = new Set<string>()
  const operatorStoppedManualTaskIds = new Set<string>()
  let refreshInFlight = false
  let refreshDirty = false
  let refreshReportStatus = false
  let wizardInProgress = false
  let attachInProgress = false
  let workerOutputTimer: ReturnType<typeof setInterval> | null = null
  let workerOutputRefreshInFlight = false
  let tuiRunning = false
  let cleanedUp = false
  let remainingWorkersOnExit: CockpitWorkerItem[] = []
  let resolveSessionLoop: (() => void) | null = null
  let rejectSessionLoop: ((err: Error) => void) | null = null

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
        host: slot.target?.host ?? 'standalone',
        target: slot.target?.target ?? slot.worktreePath,
        ...(slot.target?.logPath ? { logPath: slot.target.logPath } : {}),
        ...(slot.target?.sessionId ? { sessionId: slot.target.sessionId } : {}),
        ...(slot.target?.pid !== undefined ? { pid: slot.target.pid } : {}),
        startedAt: slot.startedAt,
      }),
    )

    const seenTaskIds = new Set(runnerWorkers.map((w) => w.taskId))
    const mergedWorkers = [...runnerWorkers]
    for (const mw of manualWorkers.values()) {
      if (!seenTaskIds.has(mw.taskId)) {
        mergedWorkers.push(mw)
      }
    }

    const pausedRoles = activeRunner?.getPausedRoles() ?? state.pausedRoles
    const roleSlots = buildRoleSlots(cfg, mergedWorkers)

    let activeWorkerLog = state.activeWorkerLog ?? null
    if (activeWorkerLog) {
      const isLive = mergedWorkers.some(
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
      workers: mergedWorkers,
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
    const host = view.host ?? 'standalone'
    const target = view.target ?? view.logPath

    try {
      const result = await readWorkerOutput(
        {
          host,
          target,
          ...(view.logPath ? { logPath: view.logPath } : {}),
          ...(view.sessionId ? { sessionId: view.sessionId } : {}),
        },
        {
          maxLines: 200,
          env,
          ...(options.hostExecutor ? { executor: options.hostExecutor } : {}),
        },
      )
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

  const attachToHerdrWorker = async (worker: CockpitWorkerItem) => {
    if (attachInProgress || wizardInProgress || cleanedUp || controller.signal.aborted) {
      return
    }
    attachInProgress = true
    if (tuiRunning) {
      tuiRunning = false
      tui.stop({ preserveScreen: true })
    }

    const hcBin = env['HC_BIN']?.trim() || 'hc'
    const attachFn: InteractiveAttachFn = options.attachProcess ?? spawn
    let attachError: string | null = null

    try {
      output.write(
        `Attaching to hc:${worker.target} (${worker.taskKey}) — press Ctrl+\\ to return to Supersonic TUI\n`,
      )
      await new Promise<void>((resolveAttach) => {
        const child = attachFn(hcBin, ['attach', worker.target], {
          env: { ...env },
          stdio: 'inherit',
        })
        child.once('exit', () => {
          resolveAttach()
        })
        child.once('error', (err) => {
          attachError = err instanceof Error ? err.message : String(err)
          resolveAttach()
        })
      })
    } catch (err) {
      attachError = err instanceof Error ? err.message : String(err)
    } finally {
      attachInProgress = false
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

    const statusMsg = attachError
      ? `Attach failed (${worker.taskKey}): ${attachError}`
      : `Returned from hc:${worker.target} (${worker.taskKey}).`
    state = appendRunnerActivity(
      { ...state, statusMessage: statusMsg },
      statusMsg,
      attachError ? 'warn' : 'info',
    )
    syncWorkersState()
    redraw(true)
    scheduleBoardRefresh()
    if (state.activeWorkerLog) {
      void refreshActiveWorkerOutput()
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
            const updated = await client.listTasks(projectId, boardId, controller.signal)
            if (controller.signal.aborted) {
              return
            }
            const nextState = refreshPassiveUpdateNotice(updateCockpitSnapshot(state, updated))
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

  const triggerRefresh = () => {
    if (state.activeView === 'docs') {
      void refreshDocsPages({ reportStatus: true, reloadActiveDoc: true })
      return
    }
    if (state.activeView === 'calendar') {
      void refreshCalendarEvents({ reportStatus: true })
      scheduleBoardRefresh()
      return
    }
    scheduleBoardRefresh({ reportStatus: true })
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

  const searchDocsByQuery = async (query: string) => {
    if (controller.signal.aborted) {
      return
    }
    try {
      const results = await client.searchLinks(projectId, query, 'document', controller.signal)
      if (controller.signal.aborted) {
        return
      }
      state = {
        ...state,
        docs: {
          ...state.docs,
          searchResults: results,
          searchLoading: false,
          searchError: null,
          selectedSearchIndex: 0,
        },
        statusMessage: `Found ${String(results.length)} ${results.length === 1 ? 'document' : 'documents'} matching "${query}".`,
      }
      redraw()
      const first = results[0]
      if (first) {
        await loadDocumentById(first.id)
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
          searchResults: [],
          searchLoading: false,
          searchError: `Search failed: ${msg}`,
        },
        statusMessage: `Docs search failed: ${msg}`,
      }
      redraw()
    }
  }

  const refreshCalendarEvents = async (opts: { reportStatus?: boolean } = {}) => {
    if (controller.signal.aborted) {
      return
    }
    if (!state.calendar.loaded) {
      state = { ...state, calendar: { ...state.calendar, loading: true, error: null } }
      redraw()
    }
    try {
      const events = await client.listEvents(projectId, controller.signal)
      if (controller.signal.aborted) {
        return
      }
      state = {
        ...state,
        calendar: {
          ...state.calendar,
          events,
          loaded: true,
          loading: false,
          error: null,
        },
        ...(opts.reportStatus
          ? {
              statusMessage: `Calendar refreshed (${String(events.length)} ${events.length === 1 ? 'event' : 'events'}).`,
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
      ...(worktreeBootstrap ? { worktreeBootstrap } : {}),
      customTemplates: latestConfig.custom_templates,
      ...(worktreeProvider ? { worktreeProvider } : {}),
      spawner: effectiveSpawner,
      waitForIdleOnAbort: false,
      onLog: (msg) => {
        if (controller.signal.aborted) {
          return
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

  const applyCockpitAction = (action: CockpitAction) => {
    if (action.type === 'quit') {
      clearPendingDocLoadTimer()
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
          ...(worker.sessionId ? { sessionId: worker.sessionId } : {}),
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
      const worker = action.worker
      if (worker.host === 'herdr') {
        void attachToHerdrWorker(worker)
        return
      }
      if (worker.host === 'rex') {
        void focusWorkerTarget(
          {
            host: 'rex',
            target: worker.target,
            ...(worker.sessionId ? { sessionId: worker.sessionId } : {}),
          },
          {
            env,
            ...(options.hostExecutor ? { executor: options.hostExecutor } : {}),
          },
        )
          .then((res) => {
            if (controller.signal.aborted) {
              return
            }
            state = appendRunnerActivity(
              { ...state, statusMessage: res.message },
              res.message,
              res.focused ? 'info' : 'warn',
            )
            redraw()
          })
          .catch((err: unknown) => {
            if (controller.signal.aborted) {
              return
            }
            const msg = err instanceof Error ? err.message : String(err)
            state = { ...state, statusMessage: `Rex focus failed: ${msg}` }
            redraw()
          })
        redraw()
        return
      }
      state = {
        ...state,
        statusMessage: 'Live output is shown inline (press Enter); press X to stop.',
      }
      redraw()
      return
    }

    if (action.type === 'stop_worker') {
      const worker = action.worker
      activeRunner?.markWorkerStopped(worker.taskId)
      if (manualWorkers.has(worker.taskId)) {
        operatorStoppedManualTaskIds.add(worker.taskId)
      }
      void stopWorkerTarget(
        {
          host: worker.host,
          target: worker.target,
          ...(worker.logPath ? { logPath: worker.logPath } : {}),
          ...(worker.sessionId ? { sessionId: worker.sessionId } : {}),
          ...(worker.pid !== undefined ? { pid: worker.pid } : {}),
        },
        {
          env,
          ...(options.hostExecutor ? { executor: options.hostExecutor } : {}),
          ...(options.killProcess ? { killProcess: options.killProcess } : {}),
        },
      )
        .then((res) => {
          if (controller.signal.aborted) {
            return
          }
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
        })
        .catch((err: unknown) => {
          operatorStoppedManualTaskIds.delete(worker.taskId)
          if (controller.signal.aborted) {
            return
          }
          const msg = err instanceof Error ? err.message : String(err)
          state = appendRunnerActivity(
            { ...state, statusMessage: `Stop failed: ${msg}` },
            `Failed to stop worker ${worker.taskKey}: ${msg}`,
            'warn',
          )
          redraw()
        })
      redraw()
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
      const roleAgent = taskToLaunch.role
        ? latestConfig.runner.roles[taskToLaunch.role]?.agent
        : undefined
      const resolvedAgent = roleAgent ?? latestConfig.default_agent ?? 'claude-code'
      void launchTaskFromCockpit({
        client,
        projectId,
        boardId,
        task: taskToLaunch,
        agent: resolvedAgent,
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
            host: res.target?.host ?? 'standalone',
            target: res.target?.target ?? res.worktreePath,
            ...(res.target?.logPath ? { logPath: res.target.logPath } : {}),
            ...(res.target?.sessionId ? { sessionId: res.target.sessionId } : {}),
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
    remainingWorkersOnExit = state.workers.filter((w) => w.state === 'working')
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
