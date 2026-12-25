import { spawn } from 'node:child_process'
import type { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import {
  AutonomousQueueRunner,
  CockpitViewComponent,
  DEFAULT_MAX_RECENT_WORKERS,
  LOCAL_CONFIG_FILENAME,
  NO_ENABLED_BOARDS_NOTICE,
  ProcessTerminal,
  SUPERSONIC_VERSION,
  StreamTerminal,
  TuiAltScreen,
  WorktreeUnavailableError,
  appendRunnerActivity,
  buildAgentResumeSpec,
  buildDocsTreeNodes,
  buildRunnerSetupLocalConfig,
  buildWorkerLogPath,
  collapseRecentWorkers,
  createHeadlessSpawner,
  createRunnerSetupState,
  dedupeById,
  deriveCockpitOsc7501State,
  detectAvailableAgents,
  detectColorDepth,
  emitOsc7501,
  encodeOsc7501,
  encodeOscWindowTitle,
  evaluateInPlaceTakeoverRecency,
  formatOsc8Hyperlink,
  formatTerminalLinkLine,
  getActiveBoardStage,
  getActiveTasksTotalCount,
  getAllOrderedTasks,
  getCompletedStages,
  getSelectedTask,
  handleCockpitKey,
  handleCockpitMouse,
  hydrateRunnerSetupState,
  inferExitedManifestOutcome,
  isCompletedStage,
  isGitRepository,
  isManualExitUnclaimedNoOp,
  isProcessAlive,
  isTaskClaimable,
  launchTaskFromCockpit,
  loadUpdateState,
  loadWorkspaceConfig,
  mergeBoardSnapshotPreservingCompleted,
  mergeDedupeById,
  openWebUrl,
  readWorkerOutput,
  rehydrateWorkerRuns,
  renderCockpitFrame,
  resolveCacheDir,
  resolveEnabledRunnerBoards,
  resolvePassiveUpdateNotice,
  resolveTuiTheme,
  resolveTuiThemeAsync,
  resolveWorktreeForBoardRole,
  saveLastAccessedBoardId,
  saveLocalConfig,
  stopWorkerTarget,
  subscribeSep3415Events,
  updateCockpitSnapshot,
  updateWorkerRunManifest,
  writeWorkerRunManifest,
  type AgentLaunchSpec,
  type AgentSpawner,
  type BinaryInstalledChecker,
  type BoardListItem,
  type BoardMetadata,
  type BoardSnapshot,
  type BoardTaskSummary,
  type CockpitAction,
  type CockpitBoardOption,
  type CockpitLayoutHitMap,
  type CockpitRoleConcurrency,
  type CockpitState,
  type CockpitWorkerItem,
  type HeadlessSpawner,
  type InPlaceRunCandidate,
  type InstallChannel,
  type SupersonicRestClient,
  type OpenWebUrlResult,
  type PaginationCursorState,
  type ProcessKillFn,
  type ResolvedWorkspaceConfig,
  type SpawnedAgentHandle,
  type SubscribeEventsOptions,
  type Terminal,
  type TerminalEnvironment,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  type TuiThemePreference,
  type WatchedBoardRunnerConfig,
  type WebOpenerCommandRunner,
  type WorkerRunManifest,
  type WorktreeProvider,
} from '@supersonic/core'
import { isInteractiveTty } from './runner-wizard'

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

export { encodeOscWindowTitle }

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
  rehydratedPollMs?: number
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

function buildMultiBoardRoleSlots(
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
        active,
        max: cfg.max_concurrency,
      })
    }
  }
  return slots
}

function inferBoardKeyFromTaskKey(taskKey: string): string | undefined {
  const match = /^([A-Z][A-Z0-9]{1,9})-\d+$/.exec(taskKey.trim())
  return match?.[1]
}

function manifestToCockpitWorkerItem(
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

function mergeRecentWorkers(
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

function formatWorkerExitSummary(workers: readonly CockpitWorkerItem[]): string {
  if (workers.length === 0) {
    return ''
  }
  const lines = [
    `Stopped claiming new tasks. ${String(workers.length)} detached ${workers.length === 1 ? 'worker remains' : 'workers remain'} running:`,
  ]
  for (const w of workers) {
    lines.push(`  - ${w.taskKey} (${w.role} · ${w.agent}) → log ${w.logPath ?? w.target}`)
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
  const cacheDir = options.cacheDir ?? resolveCacheDir(env)

  const signalTarget = options.signalTarget ?? process
  const controller = new AbortController()
  const isRawCapable = Boolean(input.isTTY && typeof input.setRawMode === 'function')
  const isOutputTty = Boolean(output.isTTY)
  const useAltScreen = isRawCapable || isOutputTty
  const headlessSpawner: HeadlessSpawner | null =
    !spawner && !options.spawnProcess
      ? createHeadlessSpawner({
          repoRoot: cwd,
          env,
          ...(options.killProcess ? { killProcess: options.killProcess } : {}),
        })
      : null
  const effectiveSpawner: AgentSpawner =
    spawner ??
    (options.spawnProcess
      ? createTuiBackgroundSpawner(options.spawnProcess)
      : headlessSpawner!.spawn)

  const colorDepth = detectColorDepth({ env, isTTY: useAltScreen })
  const shouldProbeOsc11 =
    (input === process.stdin && output === process.stdout) || options.osc11TimeoutMs !== undefined
  let resolvedTheme = shouldProbeOsc11
    ? await resolveTuiThemeAsync({
        theme: options.theme,
        env,
        input,
        output,
        ...(options.osc11TimeoutMs !== undefined ? { timeoutMs: options.osc11TimeoutMs } : {}),
      })
    : resolveTuiTheme({ theme: options.theme, env })
  const useHyperlink = environment.isHeadless || isOutputTty

  let currentBoardId = boardId
  const initialBoardMeta: BoardListItem = {
    id: options.initialState.snapshot.board.id,
    key: options.initialState.snapshot.board.key,
    name: options.initialState.snapshot.board.name,
  }
  const activeBoardsList: BoardListItem[] = []
  const activeBoardIdsSeen = new Set<string>()
  for (const b of options.watchedBoardMeta ?? []) {
    if (!activeBoardIdsSeen.has(b.id)) {
      activeBoardIdsSeen.add(b.id)
      activeBoardsList.push({ id: b.id, key: b.key, name: b.name })
    }
  }
  if (!activeBoardIdsSeen.has(initialBoardMeta.id)) {
    activeBoardIdsSeen.add(initialBoardMeta.id)
    activeBoardsList.unshift(initialBoardMeta)
  }

  const boardKeyById = new Map<string, string>()
  for (const b of activeBoardsList) {
    boardKeyById.set(b.id, b.key)
  }

  const boardSnapshotsById = new Map<string, BoardSnapshot>([
    [boardId, options.initialState.snapshot],
  ])
  const boardMetadataById = new Map<string, BoardMetadata>([
    [
      options.initialState.snapshot.board.id,
      {
        id: options.initialState.snapshot.board.id,
        name: options.initialState.snapshot.board.name,
        key: options.initialState.snapshot.board.key,
        roles: [...options.initialState.snapshot.board.roles],
        stage_order: [...options.initialState.snapshot.board.stage_order],
        statuses: { ...options.initialState.snapshot.board.statuses },
      },
    ],
  ])
  const boardStagePaginationById = new Map<string, Record<string, PaginationCursorState>>()
  const boardViewTabById = new Map<
    string,
    { selectedColumnIndex: number; lastStageColumnIndex: number; includeDoneInAll: boolean }
  >()

  const initialLoadedWorkspace = loadWorkspaceConfig(cwd)
  const workspaceRootForGit = initialLoadedWorkspace.rootDir
  const isGitRepo = options.isGitRepo ?? isGitRepository(workspaceRootForGit)
  const loadCurrentWorkspaceConfig = (): ResolvedWorkspaceConfig => loadWorkspaceConfig(cwd).config
  const resolveWatchedRunnerBoards = (
    cfg: ResolvedWorkspaceConfig,
    activeBoard: { id: string; key: string; name: string } = state.snapshot.board,
    opts?: { throwOnWorktreeError?: boolean },
  ): WatchedBoardRunnerConfig[] => {
    const candidateIds = options.scopedBoardIds
      ? [...new Set(options.scopedBoardIds)]
      : Object.keys(cfg.runner.boards)

    const allowedBoardIds = options.watchedBoardMeta
      ? new Set(options.watchedBoardMeta.map((board) => board.id))
      : null
    const metaById = new Map<string, { key: string; name: string }>()
    for (const board of activeBoardsList) {
      metaById.set(board.id, { key: board.key, name: board.name })
    }
    if (!metaById.has(activeBoard.id)) {
      metaById.set(activeBoard.id, {
        key: activeBoard.key,
        name: activeBoard.name,
      })
    }

    const watchedBoards: WatchedBoardRunnerConfig[] = []
    for (const candidateId of candidateIds) {
      if (allowedBoardIds && !allowedBoardIds.has(candidateId)) {
        continue
      }
      let enabledForBoard: ReturnType<typeof resolveEnabledRunnerBoards>
      try {
        enabledForBoard = resolveEnabledRunnerBoards(cfg, {
          boardIds: [candidateId],
          isGitRepo,
          workspaceRoot: workspaceRootForGit,
        })
      } catch (err) {
        if (opts?.throwOnWorktreeError && err instanceof WorktreeUnavailableError) {
          throw err
        }
        continue
      }
      const target = enabledForBoard[candidateId]
      if (!target) {
        continue
      }
      const meta = metaById.get(target.boardId)
      watchedBoards.push({
        boardId: target.boardId,
        ...(meta?.key ? { boardKey: meta.key } : {}),
        ...((meta?.name ?? target.name) ? { boardName: meta?.name ?? target.name } : {}),
        roles: target.roles,
      })
    }
    return watchedBoards
  }

  const buildBoardOptions = (
    cfg: ResolvedWorkspaceConfig,
    watchedBoardsOverride?: readonly WatchedBoardRunnerConfig[],
  ): CockpitBoardOption[] => {
    const watched =
      watchedBoardsOverride ??
      resolveWatchedRunnerBoards(cfg, state?.snapshot.board ?? options.initialState.snapshot.board)
    const watchedIds = new Set(watched.map((b) => b.boardId))
    return activeBoardsList.map((board) => {
      const snap = boardSnapshotsById.get(board.id)
      const activeCount = snap ? getActiveTasksTotalCount(snap) : undefined
      const claimableCount = snap
        ? snap.tasks.filter((task) => isTaskClaimable(task, snap.board.statuses)).length
        : undefined
      return {
        id: board.id,
        key: board.key,
        name: board.name,
        ...(activeCount !== undefined ? { activeCount } : {}),
        ...(claimableCount !== undefined ? { claimableCount } : {}),
        runnerWatched: watchedIds.has(board.id),
      }
    })
  }

  const collectProjectTasks = (): BoardTaskSummary[] => {
    const byId = new Map<string, BoardTaskSummary>()
    for (const [bId, snap] of boardSnapshotsById) {
      for (const task of snap.tasks) {
        byId.set(task.id, task.board_id ? task : { ...task, board_id: bId })
      }
    }
    return [...byId.values()]
  }

  const initialWorkspaceConfig = loadCurrentWorkspaceConfig()
  const initialWatchedBoards = resolveWatchedRunnerBoards(
    initialWorkspaceConfig,
    options.initialState.snapshot.board,
  )
  let state: CockpitState = {
    ...options.initialState,
    boards: buildBoardOptions(initialWorkspaceConfig, initialWatchedBoards),
    projectTasks: collectProjectTasks(),
    runnerConfigured: initialWatchedBoards.length > 0,
    globalMaxConcurrency: initialWorkspaceConfig.runner.max_concurrency ?? null,
    roleSlots: buildMultiBoardRoleSlots(initialWatchedBoards, options.initialState.workers),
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
  const retiredRunners = new Set<AutonomousQueueRunner>()
  let activeRunnerAbort: AbortController | null = null
  let activeRunnerTask: Promise<void> | null = null
  const manualWorkers = new Map<string, CockpitWorkerItem>(
    options.initialState.workers.map((w) => [w.taskId, w]),
  )
  const rehydratedWorkers = new Map<
    string,
    { worker: CockpitWorkerItem; manifest: WorkerRunManifest }
  >()
  let recentWorkersList: CockpitWorkerItem[] = [...(options.initialState.recentWorkers ?? [])]

  if (existsSync(cwd)) {
    try {
      const rehydrated = rehydrateWorkerRuns(cwd, {
        projectId,
        ...(options.scopedBoardIds ? { boardIds: options.scopedBoardIds } : {}),
        snapshot: state.snapshot,
        snapshotsByBoardId: boardSnapshotsById,
        ...(options.killProcess ? { killProcess: options.killProcess } : {}),
      })
      for (const manifest of rehydrated.active) {
        if (!manualWorkers.has(manifest.taskId)) {
          rehydratedWorkers.set(manifest.taskId, {
            worker: manifestToCockpitWorkerItem(manifest, {
              rehydrated: true,
              boardKeyById,
            }),
            manifest,
          })
        }
      }
      if (rehydrated.recent.length > 0) {
        recentWorkersList = mergeRecentWorkers(
          recentWorkersList,
          rehydrated.recent.map((m) => manifestToCockpitWorkerItem(m, { boardKeyById })),
        )
      }
    } catch {
      // Best-effort manifest rehydration on startup
    }
  }

  const recordFinishedWorker = (manifest: WorkerRunManifest) => {
    recentWorkersList = mergeRecentWorkers(recentWorkersList, [
      manifestToCockpitWorkerItem(manifest, { boardKeyById }),
    ])
  }

  const persistWorkerManifest = (manifest: WorkerRunManifest) => {
    if (!existsSync(cwd)) {
      return
    }
    try {
      writeWorkerRunManifest(cwd, manifest)
    } catch {
      // Best-effort manifest persistence
    }
  }

  const updatePersistedWorkerManifest = (
    worker: CockpitWorkerItem,
    patch: Partial<Pick<WorkerRunManifest, 'endedAt' | 'exitCode' | 'status' | 'summary'>>,
  ): WorkerRunManifest => {
    const logPath = worker.logPath ?? worker.target
    if (existsSync(cwd)) {
      try {
        const updated = updateWorkerRunManifest(
          cwd,
          { taskKey: worker.taskKey, runId: worker.runId, logPath },
          patch,
        )
        if (updated) {
          return updated
        }
      } catch {
        // Fall through to synthesized manifest
      }
    }
    const synthesized: WorkerRunManifest = {
      runId: worker.runId,
      pid: worker.pid ?? null,
      taskId: worker.taskId,
      taskKey: worker.taskKey,
      role: worker.role,
      agent: worker.agent,
      worktreePath: worker.worktreePath,
      logPath,
      startedAt: worker.startedAt,
      endedAt: patch.endedAt ?? Date.now(),
      exitCode: patch.exitCode ?? worker.exitCode ?? null,
      status: patch.status ?? worker.runStatus ?? 'completed',
      launchMode: worker.launchMode ?? 'manual',
      summary: patch.summary ?? worker.summary ?? null,
      projectId,
      boardId: worker.boardId ?? currentBoardId,
      ...(worker.sessionId ? { sessionId: worker.sessionId } : {}),
      ...(worker.inPlace !== undefined ? { inPlace: worker.inPlace } : {}),
    }
    persistWorkerManifest(synthesized)
    return synthesized
  }

  const manualWorkerHandles = new Map<string, SpawnedAgentHandle>()
  const launchingTaskIds = new Set<string>()
  const operatorStoppedManualTaskIds = new Set<string>()
  let refreshInFlight = false
  let refreshDirty = false
  let refreshReportStatus = false
  let takeoverInProgress = false
  let workerOutputTimer: ReturnType<typeof setInterval> | null = null
  let workerOutputRefreshInFlight = false
  let rehydratedPollTimer: ReturnType<typeof setInterval> | null = null
  let rehydratedPollInFlight = false
  let tuiRunning = false
  let cleanedUp = false
  let remainingWorkersOnExit: CockpitWorkerItem[] = []
  let resolveSessionLoop: (() => void) | null = null
  let rejectSessionLoop: ((err: Error) => void) | null = null

  const getWindowTitle = () => `Supersonic · ${state.snapshot.board.name}`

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
    void openWebUrl(url, {
      env,
      platform,
      environment,
      isTty: useHyperlink,
      label: taskKey,
      oscOutput: terminal,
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

  const markRunnerWorkerStopped = (taskId: string) => {
    activeRunner?.markWorkerStopped(taskId)
    for (const retired of retiredRunners) {
      retired.markWorkerStopped(taskId)
    }
  }

  const syncWorkersState = (configOverride?: ResolvedWorkspaceConfig) => {
    const cfg = configOverride ?? loadCurrentWorkspaceConfig()
    const runnerWorkers: CockpitWorkerItem[] = []
    const seenTaskIds = new Set<string>()
    const collectRunnerSlots = (runner: AutonomousQueueRunner | null) => {
      if (!runner) {
        return
      }
      for (const slot of runner.getActiveSlots()) {
        if (seenTaskIds.has(slot.taskId)) {
          continue
        }
        seenTaskIds.add(slot.taskId)
        const slotBoardKey =
          slot.boardKey ?? boardKeyById.get(slot.boardId) ?? inferBoardKeyFromTaskKey(slot.taskKey)
        runnerWorkers.push({
          taskId: slot.taskId,
          taskKey: slot.taskKey,
          boardId: slot.boardId,
          ...(slotBoardKey ? { boardKey: slotBoardKey } : {}),
          role: slot.role,
          agent: slot.agent,
          runId: slot.runId,
          ...(slot.sessionId ? { sessionId: slot.sessionId } : {}),
          worktreePath: slot.worktreePath,
          inPlace: slot.inPlace,
          state: 'working',
          host: 'headless',
          target: slot.target?.target ?? slot.worktreePath,
          ...(slot.target?.logPath ? { logPath: slot.target.logPath } : {}),
          ...(slot.target?.pid !== undefined ? { pid: slot.target.pid } : {}),
          startedAt: slot.startedAt,
        })
      }
    }
    collectRunnerSlots(activeRunner)
    for (const retired of retiredRunners) {
      const slots = retired.getActiveSlots()
      if (slots.length === 0) {
        retiredRunners.delete(retired)
      } else {
        collectRunnerSlots(retired)
      }
    }

    const mergedWorkers = [...runnerWorkers]
    const pausedRoles = (activeRunner?.getPausedRoles() ?? state.pausedRoles).map((p) => {
      const pBoardKey =
        p.boardKey ??
        (p.boardId ? boardKeyById.get(p.boardId) : undefined) ??
        inferBoardKeyFromTaskKey(p.taskKey)
      return pBoardKey ? { ...p, boardKey: pBoardKey } : p
    })
    for (const mw of manualWorkers.values()) {
      if (!seenTaskIds.has(mw.taskId)) {
        seenTaskIds.add(mw.taskId)
        mergedWorkers.push(mw)
      }
    }
    for (const entry of rehydratedWorkers.values()) {
      if (!seenTaskIds.has(entry.worker.taskId)) {
        seenTaskIds.add(entry.worker.taskId)
        mergedWorkers.push(entry.worker)
      }
    }

    const watchedBoards = resolveWatchedRunnerBoards(cfg)
    const roleSlots = buildMultiBoardRoleSlots(watchedBoards, mergedWorkers)

    let activeWorkerLog = state.activeWorkerLog ?? null
    if (activeWorkerLog) {
      const isLive = mergedWorkers.some(
        (w) =>
          w.state === 'working' &&
          ((activeWorkerLog?.taskId ? w.taskId === activeWorkerLog.taskId : false) ||
            w.taskKey === activeWorkerLog?.taskKey),
      )
      activeWorkerLog = {
        ...activeWorkerLog,
        live: isLive,
      }
    }

    state = {
      ...state,
      boards: buildBoardOptions(cfg, watchedBoards),
      projectTasks: collectProjectTasks(),
      runnerConfigured: watchedBoards.length > 0,
      globalMaxConcurrency: cfg.runner.max_concurrency ?? null,
      workers: mergedWorkers,
      recentWorkers: recentWorkersList,
      pausedRoles,
      roleSlots,
      activeWorkerLog,
    }
  }

  const refreshPassiveUpdateNotice = (current: CockpitState): CockpitState => {
    if (!options.autoUpdateAllowed || !options.updateChannel) {
      return current
    }
    const cached = loadUpdateState(cacheDir)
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
    if (cleanedUp || takeoverInProgress || !tuiRunning) {
      return
    }
    tui.renderNow(force)
    syncOsc7501()
  }

  const stopRehydratedWorkerPolling = () => {
    if (rehydratedPollTimer !== null) {
      clearInterval(rehydratedPollTimer)
      rehydratedPollTimer = null
    }
  }

  const checkRehydratedWorkersLiveness = async () => {
    if (
      rehydratedPollInFlight ||
      rehydratedWorkers.size === 0 ||
      cleanedUp ||
      controller.signal.aborted ||
      takeoverInProgress
    ) {
      return
    }
    rehydratedPollInFlight = true
    try {
      const exitedEntries: Array<{ worker: CockpitWorkerItem; manifest: WorkerRunManifest }> = []
      for (const entry of rehydratedWorkers.values()) {
        if (!isProcessAlive(entry.worker.pid, options.killProcess)) {
          exitedEntries.push(entry)
        }
      }
      if (exitedEntries.length === 0) {
        return
      }
      for (const entry of exitedEntries) {
        rehydratedWorkers.delete(entry.worker.taskId)
        const entryBoardId = entry.manifest.boardId ?? currentBoardId
        const entrySnapshot = boardSnapshotsById.get(entryBoardId) ?? state.snapshot
        let observedTask: BoardTaskSummary | undefined = entrySnapshot.tasks.find(
          (t) => t.id === entry.worker.taskId,
        )
        try {
          if (client.readTask) {
            const detail = await client.readTask(projectId, entryBoardId, entry.worker.taskId, {
              signal: controller.signal,
            })
            observedTask = detail.task
          }
        } catch {
          // Fall back to cached snapshot task
        }
        if (controller.signal.aborted || cleanedUp) {
          return
        }
        const inferred = inferExitedManifestOutcome(
          entry.manifest,
          observedTask,
          entrySnapshot.board.statuses,
        )
        const updatedManifest = updatePersistedWorkerManifest(entry.worker, {
          endedAt: Date.now(),
          status: inferred.status,
          summary: inferred.summary,
        })
        recordFinishedWorker(updatedManifest)
        const level =
          inferred.status === 'needs_attention' || inferred.status === 'failed' ? 'warn' : 'info'
        state = appendRunnerActivity(
          state,
          `Detached worker for ${entry.worker.taskKey} exited (${inferred.summary}).`,
          level,
          undefined,
          {
            boardId: entryBoardId,
            ...(entry.worker.boardKey ? { boardKey: entry.worker.boardKey } : {}),
          },
        )
      }
      if (rehydratedWorkers.size === 0) {
        stopRehydratedWorkerPolling()
      }
      syncWorkersState()
      redraw()
    } finally {
      rehydratedPollInFlight = false
    }
  }

  const startRehydratedWorkerPolling = () => {
    stopRehydratedWorkerPolling()
    if (rehydratedWorkers.size === 0) {
      return
    }
    const intervalMs = Math.max(50, options.rehydratedPollMs ?? 2_000)
    rehydratedPollTimer = setInterval(() => {
      if (rehydratedWorkers.size === 0 || cleanedUp || controller.signal.aborted) {
        stopRehydratedWorkerPolling()
        return
      }
      void checkRehydratedWorkersLiveness()
    }, intervalMs)
    if (typeof rehydratedPollTimer.unref === 'function') {
      rehydratedPollTimer.unref()
    }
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
      takeoverInProgress
    ) {
      return
    }
    workerOutputRefreshInFlight = true
    const targetKey = view.taskKey
    const targetId = view.taskId
    const target = view.target ?? view.logPath

    try {
      const targetInfo = {
        host: 'headless' as const,
        target,
        ...(view.logPath ? { logPath: view.logPath } : {}),
      }
      const result = headlessSpawner
        ? headlessSpawner.readOutput(targetInfo, 200)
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
          w.state === 'working' &&
          ((current.taskId ? w.taskId === current.taskId : false) || w.taskKey === current.taskKey),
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
      if (takeoverInProgress) {
        return
      }
      void refreshActiveWorkerOutput()
    }, intervalMs)
    if (typeof workerOutputTimer.unref === 'function') {
      workerOutputTimer.unref()
    }
  }

  const stopActiveRunner = () => {
    activeRunner?.stop()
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
          const targetBoardId = currentBoardId
          try {
            const updated = await client.listTasks(projectId, targetBoardId, {
              includeCompleted: false,
              signal: controller.signal,
            })
            if (controller.signal.aborted) {
              return
            }
            boardSnapshotsById.set(targetBoardId, updated)
            boardMetadataById.set(updated.board.id, {
              id: updated.board.id,
              name: updated.board.name,
              key: updated.board.key,
              roles: [...updated.board.roles],
              stage_order: [...updated.board.stage_order],
              statuses: { ...updated.board.statuses },
            })
            if (targetBoardId !== currentBoardId) {
              syncWorkersState()
              redraw()
              continue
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

  let summariesRefreshInFlight = false
  const refreshOtherBoardsSnapshots = async (opts: { force?: boolean } = {}) => {
    if (controller.signal.aborted || cleanedUp || summariesRefreshInFlight) {
      return
    }
    const targets = activeBoardsList.filter(
      (b) => b.id !== currentBoardId && (opts.force || !boardSnapshotsById.has(b.id)),
    )
    if (targets.length === 0) {
      return
    }
    summariesRefreshInFlight = true
    try {
      await Promise.allSettled(
        targets.map(async (b) => {
          try {
            const snap = await client.listTasks(projectId, b.id, {
              includeCompleted: false,
              signal: controller.signal,
            })
            if (controller.signal.aborted) {
              return
            }
            boardSnapshotsById.set(b.id, snap)
            boardMetadataById.set(snap.board.id, {
              id: snap.board.id,
              name: snap.board.name,
              key: snap.board.key,
              roles: [...snap.board.roles],
              stage_order: [...snap.board.stage_order],
              statuses: { ...snap.board.statuses },
            })
          } catch {
            // Best-effort summary fetch for non-active boards
          }
        }),
      )
      if (!controller.signal.aborted && !cleanedUp) {
        syncWorkersState()
        redraw()
      }
    } finally {
      summariesRefreshInFlight = false
    }
  }

  const prefetchBoardMetadata = async () => {
    if (controller.signal.aborted || cleanedUp) {
      return
    }
    const missing = activeBoardsList.filter((b) => !boardMetadataById.has(b.id))
    if (missing.length === 0) {
      return
    }
    await Promise.allSettled(
      missing.map(async (b) => {
        try {
          if (client.openBoard) {
            const meta = await client.openBoard(projectId, b.id, controller.signal)
            if (!controller.signal.aborted) {
              boardMetadataById.set(meta.id, meta)
            }
            return
          }
          const snap = await client.listTasks(projectId, b.id, {
            includeCompleted: false,
            signal: controller.signal,
          })
          if (!controller.signal.aborted) {
            boardSnapshotsById.set(b.id, snap)
            boardMetadataById.set(snap.board.id, {
              id: snap.board.id,
              name: snap.board.name,
              key: snap.board.key,
              roles: [...snap.board.roles],
              stage_order: [...snap.board.stage_order],
              statuses: { ...snap.board.statuses },
            })
          }
        } catch {
          // Best-effort metadata prefetch
        }
      }),
    )
  }

  let boardSwitchSeq = 0
  const switchToBoard = async (
    targetBoardId: string,
    opts: { selectTaskId?: string; persistLastBoard?: boolean } = {},
  ) => {
    if (controller.signal.aborted || cleanedUp) {
      return
    }
    const seq = ++boardSwitchSeq

    // Preserve current board's pagination & stage tab before switching
    if (state.stagePagination) {
      boardStagePaginationById.set(currentBoardId, state.stagePagination)
    }
    boardViewTabById.set(currentBoardId, {
      selectedColumnIndex: state.selectedColumnIndex,
      lastStageColumnIndex: state.lastStageColumnIndex,
      includeDoneInAll: state.includeDoneInAll,
    })

    const applyBoardSnapshot = (snap: BoardSnapshot, statusText: string, selectTaskId?: string) => {
      const savedPagination = boardStagePaginationById.get(targetBoardId) ?? {}
      const savedTabs = boardViewTabById.get(targetBoardId)
      let nextIncludeDone = savedTabs?.includeDoneInAll ?? false
      let nextSelectedCol = savedTabs?.selectedColumnIndex ?? 0
      let nextLastStageCol =
        savedTabs?.lastStageColumnIndex ?? (snap.board.stage_order.length > 0 ? 1 : 0)
      let nextSelectedTaskIdx = 0
      let nextShowDetail = false

      if (selectTaskId) {
        const targetTask = snap.tasks.find((t) => t.id === selectTaskId)
        if (targetTask && isCompletedStage(snap, targetTask.status)) {
          nextIncludeDone = true
        }
        nextSelectedCol = 0
        const ordered = getAllOrderedTasks(snap, { includeCompleted: nextIncludeDone })
        const foundIdx = ordered.findIndex((t) => t.id === selectTaskId)
        nextSelectedTaskIdx = foundIdx !== -1 ? foundIdx : 0
        nextShowDetail = foundIdx !== -1
      }

      const maxCol = snap.board.stage_order.length
      state = {
        ...state,
        boardId: targetBoardId,
        activeView: 'board',
        boardSwitcher: null,
        snapshot: snap,
        stagePagination: savedPagination,
        includeDoneInAll: nextIncludeDone,
        selectedColumnIndex: Math.max(0, Math.min(maxCol, nextSelectedCol)),
        lastStageColumnIndex: Math.max(0, Math.min(maxCol, nextLastStageCol)),
        selectedTaskIndex: nextSelectedTaskIdx,
        scrollOffset: 0,
        detailScrollOffset: 0,
        showDetail: nextShowDetail,
        statusMessage: statusText,
      }
      syncWorkersState()
      redraw()
    }

    currentBoardId = targetBoardId
    if (opts.persistLastBoard !== false) {
      try {
        saveLastAccessedBoardId(cacheDir, state.serverUrl, projectId, targetBoardId)
      } catch {
        // Best-effort cache write
      }
    }

    // Apply cached snapshot immediately if available for instant perceived switch
    const cachedSnap = boardSnapshotsById.get(targetBoardId)
    if (cachedSnap) {
      applyBoardSnapshot(
        cachedSnap,
        opts.selectTaskId
          ? `Switched to ${cachedSnap.board.name} (${cachedSnap.board.key}).`
          : `Switched board to ${cachedSnap.board.name} (${cachedSnap.board.key}).`,
        opts.selectTaskId,
      )
    }

    try {
      let fresh = await client.listTasks(projectId, targetBoardId, {
        includeCompleted: false,
        signal: controller.signal,
      })
      if (controller.signal.aborted || seq !== boardSwitchSeq) {
        return
      }
      if (opts.selectTaskId && !fresh.tasks.some((t) => t.id === opts.selectTaskId)) {
        try {
          const withCompleted = await client.listTasks(projectId, targetBoardId, {
            includeCompleted: true,
            signal: controller.signal,
          })
          if (controller.signal.aborted || seq !== boardSwitchSeq) {
            return
          }
          fresh = withCompleted
        } catch {
          // Keep active snapshot if completed fetch fails
        }
      }
      boardSnapshotsById.set(targetBoardId, fresh)
      boardMetadataById.set(fresh.board.id, {
        id: fresh.board.id,
        name: fresh.board.name,
        key: fresh.board.key,
        roles: [...fresh.board.roles],
        stage_order: [...fresh.board.stage_order],
        statuses: { ...fresh.board.statuses },
      })
      const targetTask = opts.selectTaskId
        ? fresh.tasks.find((t) => t.id === opts.selectTaskId)
        : undefined
      applyBoardSnapshot(
        fresh,
        targetTask
          ? `Jumped to ${targetTask.key} on ${fresh.board.name} (${fresh.board.key}).`
          : `Switched board to ${fresh.board.name} (${fresh.board.key}).`,
        opts.selectTaskId,
      )
      if (useAltScreen) {
        try {
          output.write(encodeOscWindowTitle(getWindowTitle()))
        } catch {
          // Ignore window title write errors
        }
      }
      if (targetTask) {
        void loadTaskHistory(targetTask.id, null)
      }
    } catch (err: unknown) {
      if (controller.signal.aborted || seq !== boardSwitchSeq) {
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      state = {
        ...state,
        statusMessage: `Board switch failed: ${msg}`,
      }
      redraw()
    }
  }

  const jumpToCalendarTask = async (taskId: string, hintedBoardId?: string, taskKey?: string) => {
    if (controller.signal.aborted || cleanedUp) {
      return
    }
    if (hintedBoardId) {
      await switchToBoard(hintedBoardId, { selectTaskId: taskId, persistLastBoard: true })
      return
    }
    // Check cached snapshots first
    for (const [bId, snap] of boardSnapshotsById) {
      if (snap.tasks.some((t) => t.id === taskId)) {
        await switchToBoard(bId, { selectTaskId: taskId, persistLastBoard: true })
        return
      }
    }
    // Probe remaining active boards to locate the task's board
    for (const b of activeBoardsList) {
      if (controller.signal.aborted) {
        return
      }
      if (client.readTask) {
        try {
          const detail = await client.readTask(projectId, b.id, taskId, {
            signal: controller.signal,
          })
          const ownerBoardId = detail.board?.id ?? detail.task.board_id ?? b.id
          await switchToBoard(ownerBoardId, { selectTaskId: taskId, persistLastBoard: true })
          return
        } catch {
          // Not on this board; keep searching
        }
      } else {
        try {
          const snap = await client.listTasks(projectId, b.id, {
            includeCompleted: true,
            signal: controller.signal,
          })
          boardSnapshotsById.set(b.id, snap)
          if (snap.tasks.some((t) => t.id === taskId)) {
            await switchToBoard(b.id, { selectTaskId: taskId, persistLastBoard: true })
            return
          }
        } catch {
          // Continue probing other boards
        }
      }
    }
    if (!controller.signal.aborted) {
      state = {
        ...state,
        statusMessage: `Could not locate linked task ${taskKey ?? taskId.slice(0, 8)} on any active board.`,
      }
      redraw()
    }
  }

  const stagePageInFlight = new Set<string>()
  const loadCompletedStagePage = async (stage: string, cursor: string | null = null) => {
    if (controller.signal.aborted) {
      return
    }
    const targetBoardId = currentBoardId
    const flightKey = `${targetBoardId}:${stage}:${cursor ?? '__initial__'}`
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
        ? await client.listTasksPage(projectId, targetBoardId, {
            stage,
            includeCompleted: true,
            ...(cursor ? { cursor } : {}),
            signal: controller.signal,
          })
        : await client
            .listTasks(projectId, targetBoardId, {
              stage,
              includeCompleted: true,
              signal: controller.signal,
            })
            .then((snap) => ({
              board: snap.board,
              items: snap.tasks,
              next: null as string | null,
              total: snap.tasks.length,
              stage_counts: snap.stage_counts,
            }))

      if (controller.signal.aborted || targetBoardId !== currentBoardId) {
        return
      }

      const stageItems = page.items.filter((task) => task.status === stage)
      const serverFilteredStage = stageItems.length === page.items.length
      const effectiveTotal = serverFilteredStage
        ? page.total
        : !cursor && !page.next
          ? stageItems.length
          : undefined

      const nextTasks = cursor
        ? mergeDedupeById(state.snapshot.tasks, stageItems)
        : mergeDedupeById(
            state.snapshot.tasks.filter((task) => task.status !== stage),
            stageItems,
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
            ...(effectiveTotal !== undefined ? { total: effectiveTotal } : {}),
          },
        },
      }
      syncWorkersState()
      redraw()

      // When All + includeDoneInAll is active and this completed stage returned 0 items,
      // automatically chain-load the next unloaded completed stage (for multi-completed-stage boards).
      if (
        !cursor &&
        stageItems.length === 0 &&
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
      const detail = await client.readTask(projectId, currentBoardId, taskId, {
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

  const startRunnerWithConfig = (latestConfig: ResolvedWorkspaceConfig) => {
    if (activeRunner) {
      activeRunner.stop()
      if (activeRunner.getActiveSlots().length > 0) {
        retiredRunners.add(activeRunner)
      }
    }
    if (activeRunnerAbort) {
      const prevAbort = activeRunnerAbort
      activeRunnerAbort = null
      prevAbort.abort()
    }
    let watchedBoards: WatchedBoardRunnerConfig[]
    try {
      watchedBoards = resolveWatchedRunnerBoards(latestConfig, state.snapshot.board, {
        throwOnWorktreeError: true,
      })
    } catch (err: unknown) {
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
      syncWorkersState(latestConfig)
      redraw()
      return
    }
    if (watchedBoards.length === 0) {
      const msg =
        'No enabled runner boards or roles available to start. Press C to configure runner roles.'
      state = appendRunnerActivity(
        {
          ...state,
          runnerConfigured: false,
          runnerEnabled: false,
          statusMessage: msg,
        },
        msg,
        'warn',
      )
      syncWorkersState(latestConfig)
      redraw()
      return
    }

    const roleNames =
      watchedBoards.length <= 1
        ? Object.keys(watchedBoards[0]?.roles ?? {})
        : watchedBoards.flatMap((b) =>
            Object.keys(b.roles).map((role) => `${b.boardKey ?? b.boardId.slice(0, 8)} · ${role}`),
          )
    const runnerAbort = new AbortController()
    activeRunnerAbort = runnerAbort
    const runner = new AutonomousQueueRunner({
      endpoint,
      token,
      projectId,
      boards: watchedBoards,
      ...(latestConfig.runner.max_concurrency !== undefined
        ? { globalMaxConcurrency: latestConfig.runner.max_concurrency }
        : {}),
      repoRoot: cwd,
      ...(homeDir ? { homeDir } : {}),
      cooldownMs: latestConfig.runner.cooldown_ms,
      postHandoffGraceMs: latestConfig.runner.post_handoff_grace_ms,
      permissions: latestConfig.runner.permissions,
      ...(worktreeBootstrap ? { worktreeBootstrap } : {}),
      customTemplates: latestConfig.custom_templates,
      ...(worktreeProvider ? { worktreeProvider } : {}),
      ...(options.eventStreamOptions ? { eventStreamOptions: options.eventStreamOptions } : {}),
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
      onRunFinished: (manifest) => {
        if (controller.signal.aborted) {
          return
        }
        recordFinishedWorker(manifest)
        syncWorkersState(latestConfig)
        redraw()
      },
      ...(emitOscStatus
        ? {
            onStatusChange: (status, meta) => {
              if (!cleanedUp) {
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

  const openNativeRunnerSetup = (opts?: { initialNotice?: string }) => {
    if (controller.signal.aborted || cleanedUp) {
      return
    }
    if (!isInteractiveTty(input, output)) {
      const localConfigPath = join(cwd, LOCAL_CONFIG_FILENAME)
      state = {
        ...state,
        runnerEnabled: false,
        statusMessage: `Interactive TTY required for runner setup. Run "supersonic tui --configure-runner" or edit ${localConfigPath}.`,
      }
      redraw()
      return
    }

    const buildRunnerSetupBoards = () =>
      activeBoardsList.map((b) => {
        const cachedMeta = boardMetadataById.get(b.id)
        if (cachedMeta) {
          return cachedMeta
        }
        const cachedSnap = boardSnapshotsById.get(b.id)
        if (cachedSnap) {
          return cachedSnap.board
        }
        return {
          id: b.id,
          name: b.name,
          key: b.key,
          roles: [],
          statuses: {},
        }
      })

    const loaded = loadWorkspaceConfig(cwd)
    const agents = detectAvailableAgents({
      workspaceDir: loaded.rootDir,
      ...(homeDir ? { homeDir } : {}),
      env,
      platform,
      customTemplates: loaded.config.custom_templates,
      ...(options.isBinaryInstalled ? { isBinaryInstalled: options.isBinaryInstalled } : {}),
    })
    const setupState = createRunnerSetupState({
      board: state.snapshot.board,
      boards: buildRunnerSetupBoards(),
      initialBoardId: currentBoardId,
      workspaceConfig: loaded.config,
      agents,
      isGitRepo,
      returnView: state.activeView,
      ...(opts?.initialNotice ? { initialNotice: opts.initialNotice } : {}),
    })

    state = {
      ...state,
      showHelp: false,
      boardSwitcher: null,
      confirmStopWorker: null,
      confirmTakeoverWorker: null,
      confirmTakeoverWarning: null,
      runnerSetup: setupState,
      statusMessage:
        opts?.initialNotice ??
        'Configure runner roles · [Enter] Save & Start · [s] Save · [Esc] Cancel',
    }
    redraw()

    // Background-hydrate roles for any other active boards whose metadata isn't cached yet
    if (activeBoardsList.some((b) => !boardMetadataById.has(b.id))) {
      void prefetchBoardMetadata().then(() => {
        if (controller.signal.aborted || cleanedUp || !state.runnerSetup) {
          return
        }
        const currentSetup = state.runnerSetup
        const latestLoaded = loadWorkspaceConfig(cwd)
        const refreshed = createRunnerSetupState({
          board: state.snapshot.board,
          boards: buildRunnerSetupBoards(),
          initialBoardId: currentSetup.boardId,
          workspaceConfig: latestLoaded.config,
          agents: currentSetup.agents,
          isGitRepo,
          returnView: currentSetup.returnView,
          ...(currentSetup.validationNotice
            ? { initialNotice: currentSetup.validationNotice }
            : {}),
        })
        // Preserve any edits the user already made while merging discovered roles for untouched boards
        // and keeping defaults-row focus / role focus / agentPicker indices aligned with hydrated roles.
        state = {
          ...state,
          runnerSetup: hydrateRunnerSetupState(currentSetup, refreshed),
        }
        redraw()
      })
    }
  }

  const saveNativeRunnerSetup = (startRunner: boolean) => {
    const setupState = state.runnerSetup
    if (!setupState) {
      return
    }
    try {
      const loaded = loadWorkspaceConfig(cwd)
      const { localConfig, resolvedConfig } = buildRunnerSetupLocalConfig(setupState, loaded)
      saveLocalConfig(loaded.rootDir, localConfig)
      const nextWatchedBoards = resolveWatchedRunnerBoards(resolvedConfig)
      const savedLabels =
        nextWatchedBoards.length <= 1
          ? Object.keys(nextWatchedBoards[0]?.roles ?? {})
          : nextWatchedBoards.flatMap((b) =>
              Object.keys(b.roles).map(
                (role) => `${b.boardKey ?? b.boardId.slice(0, 8)} · ${role}`,
              ),
            )
      const savedMsg =
        savedLabels.length > 0
          ? `Saved runner roles (${savedLabels.join(', ')}).`
          : 'Saved runner config (all boards disabled).'

      const runnerWasRunning = Boolean(activeRunnerAbort)
      state = appendRunnerActivity(
        {
          ...state,
          runnerSetup: null,
          activeView: startRunner ? 'workers' : setupState.returnView,
          statusMessage: savedMsg,
        },
        savedMsg,
        'success',
      )
      syncWorkersState(resolvedConfig)

      if (startRunner) {
        startRunnerWithConfig(resolvedConfig)
        return
      }

      // Live hot-reload when saving while the runner is already active, without killing unrelated active workers
      if (runnerWasRunning) {
        if (nextWatchedBoards.length > 0) {
          startRunnerWithConfig(resolvedConfig)
          return
        }
        if (activeRunner) {
          activeRunner.stop()
          if (activeRunner.getActiveSlots().length > 0) {
            retiredRunners.add(activeRunner)
          }
        }
        stopActiveRunner()
        state = appendRunnerActivity(
          {
            ...state,
            runnerEnabled: false,
            runnerConfigured: false,
            statusMessage:
              'Runner paused (no boards enabled); active workers continue to completion.',
          },
          'Runner hot-reloaded with zero enabled boards; active workers unaffected.',
          'info',
        )
        syncWorkersState(resolvedConfig)
      }
      redraw()
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      state = appendRunnerActivity(
        {
          ...state,
          runnerSetup: {
            ...setupState,
            validationNotice: `Save failed: ${msg}`,
            confirmMissingBinaries: null,
          },
          statusMessage: `Runner setup save failed: ${msg}`,
        },
        `Runner setup save failed: ${msg}`,
        'error',
      )
      redraw()
    }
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

    const latestConfig = loadCurrentWorkspaceConfig()
    let watchedBoards: WatchedBoardRunnerConfig[]
    try {
      watchedBoards = resolveWatchedRunnerBoards(latestConfig, state.snapshot.board, {
        throwOnWorktreeError: true,
      })
    } catch (err: unknown) {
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
      syncWorkersState(latestConfig)
      redraw()
      return
    }
    if (watchedBoards.length === 0) {
      openNativeRunnerSetup({ initialNotice: NO_ENABLED_BOARDS_NOTICE })
      return
    }

    startRunnerWithConfig(latestConfig)
  }

  const takeoverWorker = async (worker: CockpitWorkerItem, stopRunning: boolean) => {
    if (takeoverInProgress || cleanedUp || controller.signal.aborted) {
      return
    }

    const savedSelectedWorkerIndex = state.selectedWorkerIndex
    const hadActiveWorkerLog = Boolean(state.activeWorkerLog)
    takeoverInProgress = true
    stopWorkerOutputPolling()

    if (stopRunning) {
      markRunnerWorkerStopped(worker.taskId)
      if (manualWorkers.has(worker.taskId)) {
        operatorStoppedManualTaskIds.add(worker.taskId)
      }
      const targetInfo = {
        host: 'headless' as const,
        target: worker.target,
        ...(worker.logPath ? { logPath: worker.logPath } : {}),
        ...(worker.pid !== undefined ? { pid: worker.pid } : {}),
      }
      const trackedWorker =
        headlessSpawner?.getWorkerByTaskId(worker.taskId) ??
        headlessSpawner?.getWorker(worker.target)
      const trackedManualHandle = manualWorkerHandles.get(worker.taskId)

      if (headlessSpawner) {
        headlessSpawner.stopTarget(targetInfo)
      } else if (trackedManualHandle?.kill) {
        trackedManualHandle.kill('SIGTERM')
      } else {
        stopWorkerTarget(
          targetInfo,
          options.killProcess ? { killProcess: options.killProcess } : undefined,
        )
      }

      const waitPromise = trackedWorker?.waitForExit() ?? trackedManualHandle?.waitForExit()
      if (waitPromise) {
        const stopTimeoutMs = Math.max(0, options.takeoverStopTimeoutMs ?? TAKEOVER_STOP_TIMEOUT_MS)
        await Promise.race([
          waitPromise.catch(() => undefined),
          new Promise<void>((resolveWait) => {
            const timer = setTimeout(resolveWait, stopTimeoutMs)
            if (typeof timer.unref === 'function') {
              timer.unref()
            }
          }),
        ])
      }
      manualWorkers.delete(worker.taskId)
      manualWorkerHandles.delete(worker.taskId)
      if (rehydratedWorkers.delete(worker.taskId)) {
        const stoppedManifest = updatePersistedWorkerManifest(worker, {
          endedAt: Date.now(),
          status: 'stopped',
          summary: 'Stopped for interactive takeover',
        })
        recordFinishedWorker(stoppedManifest)
      }
    }

    if (tuiRunning) {
      tuiRunning = false
      tui.stop({ preserveScreen: true })
    }

    if (useAltScreen) {
      try {
        output.write(TAKEOVER_CLEAR_SCREEN_SEQUENCE)
      } catch {
        // Ignore clear-screen write errors on virtual streams
      }
    }

    const latestConfig = loadCurrentWorkspaceConfig()
    const additionalRuns: InPlaceRunCandidate[] = [
      ...state.workers,
      ...(state.recentWorkers ?? []),
    ].map((item) => {
      const status = item.runStatus ?? (item.state === 'working' ? 'running' : undefined)
      return {
        runId: item.runId,
        taskId: item.taskId,
        taskKey: item.taskKey,
        agent: item.agent,
        worktreePath: item.worktreePath,
        startedAt: item.startedAt,
        ...(item.endedAt !== undefined ? { endedAt: item.endedAt } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(item.pid !== undefined ? { pid: item.pid } : {}),
        ...(item.sessionId ? { sessionId: item.sessionId } : {}),
        ...(item.inPlace !== undefined ? { inPlace: item.inPlace } : {}),
      }
    })

    const targetStatus = worker.runStatus ?? (worker.state === 'working' ? 'running' : undefined)
    const recency = evaluateInPlaceTakeoverRecency(
      cwd,
      {
        runId: worker.runId,
        agent: worker.agent,
        worktreePath: worker.worktreePath,
        startedAt: worker.startedAt,
        ...(worker.endedAt !== undefined ? { endedAt: worker.endedAt } : {}),
        ...(targetStatus !== undefined ? { status: targetStatus } : {}),
        ...(worker.sessionId ? { sessionId: worker.sessionId } : {}),
        ...(worker.inPlace !== undefined ? { inPlace: worker.inPlace } : {}),
      },
      {
        additionalRuns,
        ...(options.killProcess ? { killProcess: options.killProcess } : {}),
      },
    )

    const matchedTask =
      state.snapshot.tasks.find((t) => t.id === worker.taskId) ??
      state.projectTasks?.find((t) => t.id === worker.taskId)

    const resumeSpec = buildAgentResumeSpec({
      agent: worker.agent,
      worktreePath: worker.worktreePath,
      permissions: latestConfig.runner.permissions,
      env,
      platform,
      customTemplates: latestConfig.custom_templates,
      ...(recency.sessionId ? { sessionId: recency.sessionId } : {}),
      safeFallback: !recency.isLatest,
      ...(recency.supersededBy
        ? {
            supersededBy: {
              taskKey: recency.supersededBy.taskKey,
              runId: recency.supersededBy.runId,
            },
          }
        : {}),
      taskContext: {
        projectId,
        boardId: worker.boardId ?? currentBoardId,
        taskId: worker.taskId,
        taskKey: worker.taskKey,
        ...(matchedTask?.title ? { taskTitle: matchedTask.title } : {}),
        runId: worker.runId,
        role: worker.role,
      },
    })

    if (resumeSpec.warning) {
      state = appendRunnerActivity(state, resumeSpec.warning, 'warn', undefined, {
        boardId: worker.boardId ?? currentBoardId,
        ...(worker.boardKey ? { boardKey: worker.boardKey } : {}),
      })
      try {
        output.write(`Warning: ${resumeSpec.warning}\n`)
      } catch {
        // Ignore banner write errors on virtual streams
      }
    }

    const spawnTakeover: InteractiveTakeoverFn = options.takeoverProcess ?? spawn
    let takeoverError: string | null = null

    try {
      await new Promise<void>((resolveTakeover) => {
        let settled = false
        const finish = () => {
          if (settled) {
            return
          }
          settled = true
          resolveTakeover()
        }

        const child = spawnTakeover(resumeSpec.command, resumeSpec.args, {
          cwd: resumeSpec.cwd,
          env: { ...env, ...resumeSpec.env },
          stdio: 'inherit',
        })
        child.once('exit', () => {
          finish()
        })
        child.once('error', (err) => {
          takeoverError = err instanceof Error ? err.message : String(err)
          finish()
        })
      })
    } catch (err) {
      takeoverError = err instanceof Error ? err.message : String(err)
    }

    try {
      output.write(`${TERMINAL_MODE_RESET_SEQUENCE}${encodeOscWindowTitle(getWindowTitle())}`)
    } catch {
      // Ignore restore errors on virtual streams
    }

    takeoverInProgress = false
    if (cleanedUp || controller.signal.aborted) {
      return
    }

    syncWorkersState()
    const totalSelectable =
      state.workers.length +
      state.pausedRoles.length +
      collapseRecentWorkers(state.recentWorkers).length
    const restoredIndex =
      totalSelectable === 0
        ? 0
        : Math.max(0, Math.min(totalSelectable - 1, savedSelectedWorkerIndex))

    const toastMessage = takeoverError
      ? `Takeover failed for ${worker.taskKey}: ${takeoverError}`
      : `Returned from ${worker.taskKey} takeover`

    state = appendRunnerActivity(
      {
        ...state,
        activeView: 'workers',
        selectedWorkerIndex: restoredIndex,
        statusMessage: toastMessage,
      },
      toastMessage,
      takeoverError ? 'error' : 'info',
    )

    viewComponent.invalidate()
    tui.start()
    tui.setFocus(viewComponent)
    tuiRunning = true
    syncWorkersState()
    startRehydratedWorkerPolling()
    redraw(true)
    triggerRefresh()

    if (hadActiveWorkerLog && state.activeWorkerLog) {
      void refreshActiveWorkerOutput()
      startWorkerOutputPolling()
    }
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

    if (action.type === 'toggle_theme') {
      resolvedTheme = resolvedTheme === 'dark' ? 'light' : 'dark'
      state = { ...state, statusMessage: `Switched theme to ${resolvedTheme}.` }
      viewComponent.invalidate()
      redraw(true)
      return
    }

    if (action.type === 'switch_view') {
      if (action.view !== 'docs') {
        clearPendingDocLoadTimer()
      }
      if (action.view === 'docs' && !state.docs.loaded && !state.docs.loading) {
        void refreshDocsPages()
        return
      }
      redraw()
      if (action.view === 'calendar') {
        if (!state.calendar.loaded && !state.calendar.loading) {
          void refreshCalendarEvents()
        }
        if (!state.docs.loaded && !state.docs.loading) {
          void refreshDocsPages()
        }
        if (activeBoardsList.length > 1) {
          void refreshOtherBoardsSnapshots()
        }
      }
      return
    }

    if (action.type === 'switch_board') {
      redraw()
      void switchToBoard(action.boardId, {
        ...(action.selectTaskId ? { selectTaskId: action.selectTaskId } : {}),
        persistLastBoard: true,
      })
      return
    }

    if (action.type === 'refresh_board_summaries') {
      redraw()
      void refreshOtherBoardsSnapshots({ force: true })
      return
    }

    if (action.type === 'jump_calendar_task') {
      redraw()
      void jumpToCalendarTask(action.taskId, action.boardId, action.taskKey)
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
      openNativeRunnerSetup()
      return
    }

    if (action.type === 'runner_setup_save') {
      saveNativeRunnerSetup(action.startRunner)
      return
    }

    if (action.type === 'runner_setup_cancel') {
      redraw()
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

    if (action.type === 'takeover_worker') {
      void takeoverWorker(action.worker, action.stopRunning)
      return
    }

    if (action.type === 'stop_worker') {
      const worker = action.worker
      markRunnerWorkerStopped(worker.taskId)
      if (manualWorkers.has(worker.taskId)) {
        operatorStoppedManualTaskIds.add(worker.taskId)
      }
      const targetInfo = {
        host: 'headless' as const,
        target: worker.target,
        ...(worker.logPath ? { logPath: worker.logPath } : {}),
        ...(worker.pid !== undefined ? { pid: worker.pid } : {}),
      }
      const res = headlessSpawner
        ? headlessSpawner.stopTarget(targetInfo)
        : stopWorkerTarget(
            targetInfo,
            options.killProcess ? { killProcess: options.killProcess } : undefined,
          )
      if (!controller.signal.aborted) {
        if (res.stopped) {
          manualWorkers.delete(worker.taskId)
          manualWorkerHandles.delete(worker.taskId)
          rehydratedWorkers.delete(worker.taskId)
          const stoppedManifest = updatePersistedWorkerManifest(worker, {
            endedAt: Date.now(),
            status: 'stopped',
            summary: 'Stopped by operator',
          })
          recordFinishedWorker(stoppedManifest)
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
      const targetBoardId =
        action.boardId ?? state.pausedRoles.find((p) => p.role === role)?.boardId
      const targetBoardKey =
        action.boardKey ??
        (targetBoardId ? boardKeyById.get(targetBoardId) : undefined) ??
        state.pausedRoles.find(
          (p) => p.role === role && (!targetBoardId || p.boardId === targetBoardId),
        )?.boardKey
      const resumedInRunner = activeRunner?.resumeRole(role, targetBoardId) ?? false
      const nextPaused = state.pausedRoles.filter(
        (p) => !(p.role === role && (!targetBoardId || !p.boardId || p.boardId === targetBoardId)),
      )
      const label =
        targetBoardKey && activeBoardsList.length > 1 ? `${targetBoardKey} · ${role}` : role
      const msg = resumedInRunner ? `Resumed role "${label}".` : `Cleared paused role "${label}".`
      state = appendRunnerActivity(
        {
          ...state,
          pausedRoles: nextPaused,
          statusMessage: msg,
        },
        msg,
        'success',
        undefined,
        {
          ...(targetBoardId ? { boardId: targetBoardId } : {}),
          ...(targetBoardKey ? { boardKey: targetBoardKey } : {}),
        },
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

      const launchBoardId = currentBoardId
      const launchBoardKey =
        boardKeyById.get(launchBoardId) ??
        state.snapshot.board.key ??
        inferBoardKeyFromTaskKey(taskToLaunch.key)
      const latestLoaded = loadWorkspaceConfig(cwd)
      const latestConfig = latestLoaded.config
      let resolvedWorktree: boolean
      try {
        resolvedWorktree = resolveWorktreeForBoardRole(
          latestConfig,
          launchBoardId,
          taskToLaunch.role,
          { isGitRepo, workspaceRoot: latestLoaded.rootDir },
        )
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        state = appendRunnerActivity(
          { ...state, statusMessage: `Launch failed: ${msg}` },
          `Launch failed (${taskToLaunch.key}): ${msg}`,
          'error',
        )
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
      const configuredRole = taskToLaunch.role
        ? latestConfig.runner.boards[launchBoardId]?.roles[taskToLaunch.role]
        : undefined
      const resolvedAgent = configuredRole?.agent ?? latestConfig.default_agent ?? 'claude-code'
      const resolvedModel = configuredRole?.model?.trim() || undefined
      const resolvedPermissions = latestConfig.runner.permissions
      const preLaunchStatus = taskToLaunch.status
      const preLaunchStageKind = state.snapshot.board.statuses[preLaunchStatus]?.kind
      const preLaunchClaimable = taskToLaunch.claimable
      const preLaunchCheckpoint = taskToLaunch.checkpoint ?? null
      const preLaunchRole = taskToLaunch.role ?? null
      const preLaunchAssigneeKind = taskToLaunch.assignee_kind ?? null
      void launchTaskFromCockpit({
        client,
        projectId,
        boardId: launchBoardId,
        task: taskToLaunch,
        agent: resolvedAgent,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(resolvedPermissions ? { permissions: resolvedPermissions } : {}),
        repoRoot: cwd,
        inPlace: !resolvedWorktree,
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
          const logPath =
            res.target?.logPath ??
            res.target?.target ??
            buildWorkerLogPath(cwd, taskToLaunch.key, res.runId)
          const startedAt = Date.now()
          const workerEntry: CockpitWorkerItem = {
            taskId: taskToLaunch.id,
            taskKey: taskToLaunch.key,
            boardId: launchBoardId,
            ...(launchBoardKey ? { boardKey: launchBoardKey } : {}),
            role: taskToLaunch.role ?? 'worker',
            agent: resolvedAgent,
            runId: res.runId,
            ...(res.sessionId ? { sessionId: res.sessionId } : {}),
            worktreePath: res.worktreePath,
            inPlace: res.inPlace,
            state: 'working',
            host: 'headless',
            target: res.target?.target ?? logPath,
            logPath,
            ...(workerPid !== undefined ? { pid: workerPid } : {}),
            startedAt,
            launchMode: 'manual',
            runStatus: 'running',
          }
          manualWorkers.set(taskToLaunch.id, workerEntry)

          persistWorkerManifest({
            runId: res.runId,
            pid: workerPid ?? null,
            taskId: taskToLaunch.id,
            taskKey: taskToLaunch.key,
            role: workerEntry.role,
            agent: resolvedAgent,
            worktreePath: res.worktreePath,
            logPath,
            startedAt,
            endedAt: null,
            exitCode: null,
            status: 'running',
            launchMode: 'manual',
            summary: null,
            projectId,
            boardId: launchBoardId,
            preLaunchStatus,
            preLaunchCheckpoint,
            ...(res.sessionId ? { sessionId: res.sessionId } : {}),
            inPlace: res.inPlace,
          })

          if (res.handle) {
            manualWorkerHandles.set(taskToLaunch.id, res.handle)
            void res.handle.waitForExit().then(async ({ exitCode, signal: exitSig }) => {
              manualWorkerHandles.delete(taskToLaunch.id)
              if (exitSig === 'DETACHED') {
                return
              }
              const wasOperatorStopped = operatorStoppedManualTaskIds.delete(taskToLaunch.id)
              manualWorkers.delete(taskToLaunch.id)

              if (wasOperatorStopped) {
                if (!controller.signal.aborted) {
                  syncWorkersState()
                  redraw()
                }
                return
              }

              const endedAt = Date.now()
              if (exitCode !== 0) {
                const reason =
                  exitCode !== null ? `exit ${String(exitCode)}` : (exitSig ?? 'failed')
                const failedManifest = updatePersistedWorkerManifest(workerEntry, {
                  endedAt,
                  exitCode,
                  status: 'failed',
                  summary: reason,
                })
                recordFinishedWorker(failedManifest)
                if (!controller.signal.aborted) {
                  const finishMsg = `Worker for ${taskToLaunch.key} exited (${exitCode !== null ? `code ${String(exitCode)}` : (exitSig ?? 'failed')}) — open Workers to view log or press a to take over.`
                  state = appendRunnerActivity(
                    { ...state, statusMessage: finishMsg },
                    finishMsg,
                    'warn',
                  )
                  syncWorkersState()
                  redraw()
                }
                return
              }

              // Manual `x` exit-0 post-exit verification: re-read task from board
              let observedTask: BoardTaskSummary | undefined
              if (!controller.signal.aborted) {
                try {
                  if (client.readTask) {
                    const detail = await client.readTask(
                      projectId,
                      launchBoardId,
                      taskToLaunch.id,
                      {
                        signal: controller.signal,
                      },
                    )
                    observedTask = detail.task
                  } else {
                    const refreshed = await client.listTasks(projectId, launchBoardId, {
                      includeCompleted: true,
                      signal: controller.signal,
                    })
                    observedTask = refreshed.tasks.find((t) => t.id === taskToLaunch.id)
                  }
                } catch {
                  // Ignore network failures during post-exit verification
                }
              }

              const unclaimedNoOp =
                observedTask !== undefined &&
                isManualExitUnclaimedNoOp({
                  preLaunchStatus,
                  preLaunchStageKind,
                  preLaunchClaimable,
                  preLaunchCheckpoint,
                  preLaunchRole,
                  preLaunchAssigneeKind,
                  observedTask,
                })

              if (observedTask !== undefined && unclaimedNoOp) {
                const summary = `Exited 0 without claiming (still in ${observedTask.status})`
                const attentionManifest = updatePersistedWorkerManifest(workerEntry, {
                  endedAt,
                  exitCode: 0,
                  status: 'needs_attention',
                  summary,
                })
                recordFinishedWorker(attentionManifest)
                if (!controller.signal.aborted) {
                  const attnMsg = `${taskToLaunch.key} needs attention: exited 0 without claiming (still in ${observedTask.status}) — view log in Workers.`
                  state = appendRunnerActivity(
                    { ...state, statusMessage: attnMsg },
                    attnMsg,
                    'warn',
                  )
                  syncWorkersState()
                  redraw()
                }
                return
              }

              const summary = observedTask ? `Finished (${observedTask.status})` : 'Worker finished'
              const completedManifest = updatePersistedWorkerManifest(workerEntry, {
                endedAt,
                exitCode: 0,
                status: 'completed',
                summary,
              })
              recordFinishedWorker(completedManifest)
              if (!controller.signal.aborted) {
                state = appendRunnerActivity(
                  state,
                  `Worker finished for ${taskToLaunch.key}.`,
                  'info',
                )
                syncWorkersState()
                redraw()
              }
            })
          }

          const launchMsg = `Launched ${taskToLaunch.key} (${resolvedAgent}) in ${res.worktreePath} (run ${res.runId.slice(0, 8)})`
          state = appendRunnerActivity({ ...state, statusMessage: launchMsg }, launchMsg, 'success')
          if (res.worktreeNotice) {
            state = appendRunnerActivity(
              state,
              `${taskToLaunch.key}: ${res.worktreeNotice}`,
              'info',
            )
          }
          if (res.mcpSetupHint) {
            state = appendRunnerActivity(state, res.mcpSetupHint, 'warn')
          }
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
    if (takeoverInProgress || cleanedUp) {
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
    if (takeoverInProgress || cleanedUp || !hitMap) {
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
    stopRehydratedWorkerPolling()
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
    syncWorkersState()
    startRehydratedWorkerPolling()
    redraw(true)

    if (options.onBeforeLoop) {
      await options.onBeforeLoop()
    }

    if (options.openRunnerSetup) {
      if (activeBoardsList.length > 1) {
        await prefetchBoardMetadata()
      }
      openNativeRunnerSetup(
        options.openRunnerSetupNotice
          ? { initialNotice: options.openRunnerSetupNotice }
          : undefined,
      )
    } else if (options.autoStartRunner) {
      triggerRunnerToggle(true)
    }

    if (state.activeView === 'docs' && !state.docs.loaded) {
      void refreshDocsPages()
    } else if (state.activeView === 'calendar' && !state.calendar.loaded) {
      void refreshCalendarEvents()
      if (!state.docs.loaded) {
        void refreshDocsPages()
      }
      if (activeBoardsList.length > 1) {
        void refreshOtherBoardsSnapshots()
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
      arguments:
        activeBoardsList.length > 1
          ? { project_id: projectId }
          : { project_id: projectId, board_id: currentBoardId },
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
        const evBoardId =
          typeof ev.payload['board_id'] === 'string' ? ev.payload['board_id'] : undefined
        if (!evBoardId || evBoardId === currentBoardId) {
          scheduleBoardRefresh()
        } else if (state.boardSwitcher || state.activeView === 'calendar') {
          void refreshOtherBoardsSnapshots({ force: true })
        }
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
