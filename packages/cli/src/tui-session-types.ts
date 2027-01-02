import { spawn } from 'node:child_process'
import type { EventEmitter } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import {
  DEFAULT_MAX_RECENT_WORKERS,
  ProcessTerminal,
  StreamTerminal,
  formatOsc8Hyperlink,
  formatTerminalLinkLine,
  type AgentLaunchSpec,
  type AgentModelCatalogResult,
  type AgentSpawner,
  type BinaryInstalledChecker,
  type BoardListItem,
  type BoardMetadata,
  type BoardSnapshot,
  type BoardTaskSummary,
  type CockpitBoardOption,
  type CockpitPausedRoleItem,
  type CockpitRoleConcurrency,
  type CockpitState,
  type CockpitWorkerItem,
  type CompletedStageInvalidationOptions,
  type FetchLike,
  type HeadlessSpawner,
  type InstallChannel,
  type OpenWebUrlResult,
  type PaginationCursorState,
  type ProcessKillFn,
  type ResolvedWorkspaceConfig,
  type SubscribeEventsOptions,
  type SupersonicRestClient,
  type Terminal,
  type TerminalEnvironment,
  type TuiThemePreference,
  type WatchedBoardRunnerConfig,
  type WebOpenerCommandRunner,
  type WorkerRunManifest,
  type WorktreeProvider,
} from '@supersonic/core'

export const ENTER_ALT_SCREEN = '\u001b[?1049h'
export const LEAVE_ALT_SCREEN = '\u001b[?1049l'
export const HIDE_CURSOR = '\u001b[?25l'
export const SHOW_CURSOR = '\u001b[?25h'
export const BEGIN_SYNC_OUTPUT = '\u001b[?2026h'
export const END_SYNC_OUTPUT = '\u001b[?2026l'
export const TAKEOVER_CLEAR_SCREEN_SEQUENCE = '\u001b[2J\u001b[H'
export const TAKEOVER_STOP_TIMEOUT_MS = 2_000
export const TERMINAL_MODE_RESET_SEQUENCE =
  '\u001b[0m\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1015l\u001b[?2004l\u001b[?1004l\u001b[<u\u001b[?1049l\u001b[?25h'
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

export type InteractiveTakeoverFn = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: 'inherit' },
) => BackgroundChildProcess

export interface TuiReloadRequest {
  readonly boardId: string
  readonly runnerEnabled: boolean
  readonly noticeKind: 'staged' | 'available'
  readonly targetVersion?: string
}

export interface TuiSessionExitResult {
  readonly reloaded: boolean
  readonly reloadRequest?: TuiReloadRequest
}

export interface InteractiveTuiSessionOptions {
  initialState: CockpitState
  client: Pick<
    SupersonicRestClient,
    'listTasks' | 'readDocument' | 'listPages' | 'searchLinks' | 'listEvents'
  > &
    Partial<
      Pick<
        SupersonicRestClient,
        | 'listTasksPage'
        | 'searchLinksPage'
        | 'listEventsPage'
        | 'readTask'
        | 'openBoard'
        | 'listBoardOptions'
        | 'listBoardListeners'
      >
    >
  endpoint: string
  token: string
  projectId: string
  boardId: string
  scopedBoardIds?: readonly string[]
  watchedBoardMeta?: readonly BoardListItem[]
  cwd: string
  /** Whether the workspace root is inside a Git working tree (auto-detected once when omitted). */
  isGitRepo?: boolean
  configDir: string
  cacheDir?: string
  homeDir?: string
  worktreeBootstrap?: string
  env: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  environment: TerminalEnvironment
  emitOscStatus: boolean
  theme?: TuiThemePreference
  osc11TimeoutMs?: number
  input: TtyReadable
  output: TtyWritable
  autoStartRunner?: boolean
  openRunnerSetup?: boolean
  openRunnerSetupNotice?: string
  openBrowser?: (url: string) => void | Promise<void>
  runOpenerCommand?: WebOpenerCommandRunner
  worktreeProvider?: WorktreeProvider
  spawner?: AgentSpawner
  spawnProcess?: BackgroundSpawnFn
  takeoverProcess?: InteractiveTakeoverFn
  takeoverStopTimeoutMs?: number
  killProcess?: ProcessKillFn
  workerOutputRefreshMs?: number
  workerTelemetryPollMs?: number
  rehydratedPollMs?: number
  listenersPollMs?: number
  docLoadDebounceMs?: number
  isBinaryInstalled?: BinaryInstalledChecker
  probeModels?: (
    agent: string,
    opts?: { signal?: AbortSignal; env?: NodeJS.ProcessEnv },
  ) => Promise<AgentModelCatalogResult>
  signal?: AbortSignal
  signalTarget?: Pick<EventEmitter, 'on' | 'off'>
  onBeforeLoop?: () => void | Promise<void>
  updateChannel?: InstallChannel
  otaStatePath?: string | undefined
  autoUpdateAllowed?: boolean
  currentVersion?: string
  arch?: string
  updatePollMs?: number
  updateFetchImpl?: FetchLike
  updateCheckTimeoutMs?: number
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

export interface TuiSessionRuntime {
  readonly options: InteractiveTuiSessionOptions
  readonly client: InteractiveTuiSessionOptions['client']
  readonly endpoint: string
  readonly token: string
  readonly projectId: string
  readonly cwd: string
  readonly homeDir: string | undefined
  readonly worktreeBootstrap: string | undefined
  readonly env: NodeJS.ProcessEnv
  readonly platform: NodeJS.Platform
  readonly cacheDir: string
  readonly emitOscStatus: boolean
  readonly input: TtyReadable
  readonly output: TtyWritable
  readonly useAltScreen: boolean
  readonly isGitRepo: boolean
  readonly workspaceRootForGit: string
  readonly controller: AbortController
  readonly headlessSpawner: HeadlessSpawner | null
  readonly effectiveSpawner: AgentSpawner
  readonly activeBoardsList: BoardListItem[]
  readonly boardKeyById: Map<string, string>
  readonly boardSnapshotsById: Map<string, BoardSnapshot>
  readonly boardMetadataById: Map<string, BoardMetadata>
  readonly boardStagePaginationById: Map<string, Record<string, PaginationCursorState>>
  readonly boardViewTabById: Map<
    string,
    { selectedColumnIndex: number; lastStageColumnIndex: number; includeDoneInAll: boolean }
  >
  getState(): CockpitState
  setState(next: CockpitState): void
  getCurrentBoardId(): string
  setCurrentBoardId(boardId: string): void
  isCleanedUp(): boolean
  isTakeoverInProgress(): boolean
  setTakeoverInProgress(active: boolean): void
  getWindowTitle(): string
  loadCurrentWorkspaceConfig(): ResolvedWorkspaceConfig
  collectProjectTasks(): BoardTaskSummary[]
  refreshPassiveUpdateNotice(current: CockpitState): CockpitState
  setLastOscSequence(seq: string): void
  redraw(force?: boolean): void
  refreshBoardListeners?(opts?: {
    boardIds?: readonly string[]
    allBoards?: boolean
  }): Promise<void>
  syncWorkersState(configOverride?: ResolvedWorkspaceConfig): void
  recordFinishedWorker(manifest: WorkerRunManifest): void
  suspendTuiForTakeover(): void
  resumeTuiAfterTakeover(): void
}

export interface BoardRefreshOptions extends CompletedStageInvalidationOptions {
  reportStatus?: boolean
}

export interface TuiSessionWorkspaceDataController {
  clearPendingDocLoadTimer(): void
  loadDocumentById(documentId: string, opts?: { silent?: boolean }): Promise<void>
  scheduleDebouncedDocumentLoad(documentId: string): void
  refreshDocsPages(opts?: { reportStatus?: boolean; reloadActiveDoc?: boolean }): Promise<void>
  searchDocsByQuery(query: string): Promise<void>
  loadMoreDocsSearch(query: string, cursor: string): Promise<void>
  refreshCalendarEvents(opts?: { reportStatus?: boolean }): Promise<void>
  loadMoreCalendarEvents(cursor: string): Promise<void>
}

export interface TuiSessionDataController extends TuiSessionWorkspaceDataController {
  scheduleBoardRefresh(opts?: BoardRefreshOptions): void
  invalidateBackgroundBoardCompletedStages(
    boardId?: string,
    opts?: CompletedStageInvalidationOptions,
  ): void
  ensureVisibleCompletedStagesLoaded(): void
  refreshOtherBoardsSnapshots(opts?: { force?: boolean }): Promise<void>
  prefetchBoardMetadata(): Promise<void>
  switchToBoard(
    targetBoardId: string,
    opts?: { selectTaskId?: string; persistLastBoard?: boolean },
  ): Promise<void>
  jumpToCalendarTask(taskId: string, hintedBoardId?: string, taskKey?: string): Promise<void>
  loadCompletedStagePage(stage: string, cursor?: string | null): Promise<void>
  loadTaskHistory(taskId: string, cursor?: string | null): Promise<void>
  triggerRefresh(): void
}

export interface TuiSessionRunnerController {
  resolveWatchedRunnerBoards(
    cfg: ResolvedWorkspaceConfig,
    activeBoard?: { id: string; key: string; name: string },
    opts?: { throwOnWorktreeError?: boolean },
  ): WatchedBoardRunnerConfig[]
  buildBoardOptions(
    cfg: ResolvedWorkspaceConfig,
    watchedBoardsOverride?: readonly WatchedBoardRunnerConfig[],
  ): CockpitBoardOption[]
  collectActiveRunnerWorkers(): {
    runnerWorkers: CockpitWorkerItem[]
    seenTaskIds: Set<string>
    pausedRoles: CockpitPausedRoleItem[]
  }
  markRunnerWorkerStopped(taskId: string): void
  resumeRunnerRole(role: string, boardId?: string): boolean
  stopActiveRunner(): void
  startRunnerWithConfig(latestConfig: ResolvedWorkspaceConfig): void
  openNativeRunnerSetup(opts?: { initialNotice?: string }): void
  saveNativeRunnerSetup(startRunner: boolean): void
  triggerRunnerToggle(requestedEnable: boolean): void
  getPendingRunnerTasks(): Promise<void>[]
  getActiveWorkerId(): string | null
}

export interface TuiSessionWorkersController {
  rehydrateOnStartup(): void
  recordFinishedWorker(manifest: WorkerRunManifest): void
  syncWorkersState(configOverride?: ResolvedWorkspaceConfig): void
  startRehydratedWorkerPolling(): void
  stopRehydratedWorkerPolling(): void
  refreshActiveWorkerOutput(): Promise<void>
  startWorkerOutputPolling(): void
  stopWorkerOutputPolling(): void
  startWorkerTelemetryPolling(): void
  stopWorkerTelemetryPolling(): void
  pollWorkersTelemetryNow(): void
  focusWorker(worker: CockpitWorkerItem): void
  takeoverWorker(worker: CockpitWorkerItem, stopRunning: boolean): Promise<void>
  stopWorker(worker: CockpitWorkerItem): void
  resumeRole(action: { role: string; boardId?: string; boardKey?: string }): void
  launchTask(task: BoardTaskSummary): void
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

export function buildMultiBoardRoleSlots(
  watchedBoards: readonly WatchedBoardRunnerConfig[],
  workers: readonly CockpitWorkerItem[],
): CockpitRoleConcurrency[] {
  const slots: CockpitRoleConcurrency[] = []
  for (const board of watchedBoards) {
    for (const [role, cfg] of Object.entries(board.roles)) {
      const active = workers.filter(
        (w) =>
          w.role === role && w.state === 'working' && (!w.boardId || w.boardId === board.boardId),
      ).length
      slots.push({
        boardId: board.boardId,
        ...(board.boardKey ? { boardKey: board.boardKey } : {}),
        role,
        agent: cfg.agent,
        ...(cfg.model ? { model: cfg.model } : {}),
        ...(cfg.thinking ? { thinking: cfg.thinking } : {}),
        active,
        max: cfg.max_concurrency,
      })
    }
  }
  return slots
}

export function inferBoardKeyFromTaskKey(taskKey: string): string | undefined {
  const match = /^([A-Z][A-Z0-9]{1,9})-\d+$/.exec(taskKey.trim())
  return match?.[1]
}

export function manifestToCockpitWorkerItem(
  manifest: WorkerRunManifest,
  options?: { rehydrated?: boolean; boardKeyById?: ReadonlyMap<string, string> },
): CockpitWorkerItem {
  const state: CockpitWorkerItem['state'] =
    manifest.status === 'running'
      ? 'working'
      : manifest.status === 'completed' || manifest.status === 'stopped'
        ? 'done'
        : 'error'
  const boardKey =
    (manifest.boardId ? options?.boardKeyById?.get(manifest.boardId) : undefined) ??
    inferBoardKeyFromTaskKey(manifest.taskKey)
  return {
    taskId: manifest.taskId,
    taskKey: manifest.taskKey,
    ...(manifest.boardId ? { boardId: manifest.boardId } : {}),
    ...(boardKey ? { boardKey } : {}),
    role: manifest.role,
    agent: manifest.agent,
    ...(manifest.model ? { model: manifest.model } : {}),
    ...(manifest.thinking ? { thinking: manifest.thinking } : {}),
    runId: manifest.runId,
    ...(manifest.sessionId ? { sessionId: manifest.sessionId } : {}),
    worktreePath: manifest.worktreePath,
    ...(manifest.inPlace !== undefined ? { inPlace: manifest.inPlace } : {}),
    state,
    host: 'headless',
    target: manifest.logPath,
    logPath: manifest.logPath,
    ...(manifest.pid !== undefined && manifest.pid !== null ? { pid: manifest.pid } : {}),
    ...(manifest.exitCode !== undefined ? { exitCode: manifest.exitCode } : {}),
    ...(manifest.summary
      ? {
          summary: manifest.summary,
          ...(manifest.status === 'needs_attention' || manifest.status === 'failed'
            ? { attentionReason: manifest.summary }
            : {}),
        }
      : {}),
    startedAt: manifest.startedAt,
    ...(manifest.endedAt !== undefined && manifest.endedAt !== null
      ? { endedAt: manifest.endedAt }
      : {}),
    launchMode: manifest.launchMode,
    runStatus: manifest.status,
    ...(options?.rehydrated ? { rehydrated: true } : {}),
  }
}

export function mergeRecentWorkers(
  existing: readonly CockpitWorkerItem[],
  incoming: readonly CockpitWorkerItem[],
  maxRecent = DEFAULT_MAX_RECENT_WORKERS,
): CockpitWorkerItem[] {
  const byRunId = new Map<string, CockpitWorkerItem>()
  for (const item of existing) {
    byRunId.set(item.runId, item)
  }
  for (const item of incoming) {
    byRunId.set(item.runId, item)
  }
  const merged = [...byRunId.values()]
  merged.sort((a, b) => {
    const aTime = a.endedAt ?? a.startedAt
    const bTime = b.endedAt ?? b.startedAt
    if (bTime !== aTime) {
      return bTime - aTime
    }
    return b.runId.localeCompare(a.runId)
  })
  return merged.slice(0, maxRecent)
}

export function formatWorkerExitSummary(workers: readonly CockpitWorkerItem[]): string {
  if (workers.length === 0) {
    return ''
  }
  const lines = [
    `Stopped claiming new tasks. ${String(workers.length)} detached ${workers.length === 1 ? 'worker remains' : 'workers remain'} running:`,
  ]
  for (const w of workers) {
    const label = [w.role, w.agent, w.model, w.thinking].filter(Boolean).join(' · ')
    lines.push(`  - ${w.taskKey} (${label}) → log ${w.logPath ?? w.target}`)
  }
  return `${lines.join('\n')}\n`
}

export function formatOpenedStatus(
  res: OpenWebUrlResult,
  taskKey: string,
  useHyperlink: boolean,
): string {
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

export function createTerminalForSession(
  input: TtyReadable,
  output: TtyWritable,
  env: NodeJS.ProcessEnv,
): Terminal {
  if (input === process.stdin && output === process.stdout) {
    return new ProcessTerminal()
  }
  return new StreamTerminal(input, output, env)
}
