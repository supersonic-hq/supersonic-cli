import {
  CockpitViewComponent,
  SUPERSONIC_VERSION,
  TUI_UPDATE_POLL_INTERVAL_MS,
  TuiAltScreen,
  appendRunnerActivity,
  checkCliUpdate,
  createHeadlessSpawner,
  deriveCockpitOsc7501State,
  detectColorDepth,
  emitOsc7501,
  encodeOsc7501,
  encodeOscWindowTitle,
  extractAffectedStages,
  handleCockpitKey,
  handleCockpitMouse,
  isAutoUpdateDisabledByEnv,
  isGitRepository,
  isNewerVersion,
  loadCliOtaState,
  loadWorkspaceConfig,
  openWebUrl,
  renderCockpitFrame,
  resolveCacheDir,
  resolvePassiveUpdateNotice,
  resolveTuiTheme,
  resolveTuiThemeAsync,
  subscribeSep3415Events,
  type AgentSpawner,
  type BoardListItem,
  type BoardMetadata,
  type BoardSnapshot,
  type BoardTaskSummary,
  type CockpitAction,
  type CockpitLayoutHitMap,
  type CockpitState,
  type CockpitWorkerItem,
  type HeadlessSpawner,
  type PaginationCursorState,
  type ResolvedWorkspaceConfig,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  type WorkerRunManifest,
} from '@supersonic/core'
import { createTuiSessionDataController } from './tui-session-data'
import {
  createTuiSessionListenersController,
  type TuiSessionListenersController,
} from './tui-session-listeners'
import { createTuiSessionRunnerController } from './tui-session-runner'
import {
  buildMultiBoardRoleSlots,
  createTerminalForSession,
  createTuiBackgroundSpawner,
  formatOpenedStatus,
  formatWorkerExitSummary,
  type InteractiveTuiSessionOptions,
  type TuiReloadRequest,
  type TuiSessionExitResult,
  type TuiSessionRuntime,
  type TuiSessionWorkersController,
} from './tui-session-types'
import { createTuiSessionWorkersController } from './tui-session-workers'

export {
  BEGIN_SYNC_OUTPUT,
  DEFAULT_DOC_LOAD_DEBOUNCE_MS,
  END_SYNC_OUTPUT,
  ENTER_ALT_SCREEN,
  HIDE_CURSOR,
  LEAVE_ALT_SCREEN,
  SHOW_CURSOR,
  TAKEOVER_CLEAR_SCREEN_SEQUENCE,
  TAKEOVER_STOP_TIMEOUT_MS,
  TERMINAL_MODE_RESET_SEQUENCE,
  createTuiBackgroundSpawner,
  readViewportSize,
  type BackgroundChildProcess,
  type BackgroundSpawnFn,
  type InteractiveTakeoverFn,
  type InteractiveTuiSessionOptions,
  type TuiReloadRequest,
  type TuiSessionExitResult,
  type TtyReadable,
  type TtyWritable,
} from './tui-session-types'

export { encodeOscWindowTitle }

export async function runInteractiveTuiSession(
  options: InteractiveTuiSessionOptions,
): Promise<TuiSessionExitResult> {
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

  const collectProjectTasks = (): BoardTaskSummary[] => {
    const byId = new Map<string, BoardTaskSummary>()
    for (const [bId, snap] of boardSnapshotsById) {
      for (const task of snap.tasks) {
        byId.set(task.id, task.board_id ? task : { ...task, board_id: bId })
      }
    }
    return [...byId.values()]
  }

  let state: CockpitState = options.initialState
  let lastOscSequence = ''
  let takeoverInProgress = false
  let tuiRunning = false
  let cleanedUp = false
  let reloadRequest: TuiReloadRequest | null = null
  let updatePollTimer: ReturnType<typeof setInterval> | null = null
  let updateCheckInFlight = false
  let remainingWorkersOnExit: CockpitWorkerItem[] = []
  let resolveSessionLoop: (() => void) | null = null
  let rejectSessionLoop: ((err: Error) => void) | null = null

  const getWindowTitle = () => `Supersonic · ${state.snapshot.board.name}`
  const terminal = createTerminalForSession(input, output, env)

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

  const refreshPassiveUpdateNotice = (current: CockpitState): CockpitState => {
    if (!options.autoUpdateAllowed || !options.updateChannel) {
      return current
    }
    const otaState = loadCliOtaState(options.otaStatePath)
    const fromStatePath = resolvePassiveUpdateNotice({
      otaState,
      currentVersion: options.currentVersion ?? SUPERSONIC_VERSION,
      channel: options.updateChannel,
      platform,
    })
    const nextNotice =
      fromStatePath ?? (current.updateNotice?.kind === 'available' ? current.updateNotice : null)
    if (
      current.updateNotice?.kind === nextNotice?.kind &&
      current.updateNotice?.version === nextNotice?.version &&
      current.updateNotice?.canSelfUpdate === nextNotice?.canSelfUpdate
    ) {
      return current
    }
    return {
      ...current,
      updateNotice: nextNotice,
    }
  }

  const stopPeriodicUpdateChecks = () => {
    if (updatePollTimer !== null) {
      clearInterval(updatePollTimer)
      updatePollTimer = null
    }
  }

  const runPeriodicUpdateCheckTick = () => {
    if (controller.signal.aborted || cleanedUp || takeoverInProgress || updateCheckInFlight) {
      return
    }
    if (
      !options.autoUpdateAllowed ||
      !options.updateChannel ||
      options.updateChannel === 'dev' ||
      options.updateChannel === 'ephemeral' ||
      options.updateChannel === 'unknown' ||
      isAutoUpdateDisabledByEnv(env) ||
      !isOutputTty
    ) {
      return
    }

    const refreshed = refreshPassiveUpdateNotice(state)
    if (refreshed !== state) {
      state = refreshed
      redraw()
    }
    if (state.updateNotice?.kind === 'staged') {
      return
    }

    updateCheckInFlight = true
    const currentVersion = options.currentVersion ?? SUPERSONIC_VERSION
    const updateChannel = options.updateChannel
    void checkCliUpdate({
      channel: updateChannel,
      currentVersion,
      platform,
      ...(options.arch !== undefined ? { arch: options.arch } : {}),
      ...(options.updateFetchImpl ? { fetchImpl: options.updateFetchImpl } : {}),
      ...(options.updateCheckTimeoutMs !== undefined
        ? { timeoutMs: options.updateCheckTimeoutMs }
        : {}),
    })
      .then((check) => {
        if (controller.signal.aborted || cleanedUp) {
          return
        }
        const fromDisk = refreshPassiveUpdateNotice(state)
        if (fromDisk !== state) {
          state = fromDisk
          redraw()
        }
        if (state.updateNotice?.kind === 'staged') {
          return
        }
        if (
          check.status !== 'current' &&
          check.status !== 'skipped' &&
          check.latestVersion &&
          isNewerVersion(check.latestVersion, currentVersion)
        ) {
          const canSelfUpdate = !(updateChannel === 'standalone' && platform === 'win32')
          const nextNotice = {
            kind: 'available' as const,
            version: check.latestVersion,
            ...(canSelfUpdate ? {} : { canSelfUpdate: false }),
          }
          if (
            state.updateNotice?.kind !== nextNotice.kind ||
            state.updateNotice?.version !== nextNotice.version ||
            state.updateNotice?.canSelfUpdate !== nextNotice.canSelfUpdate
          ) {
            state = { ...state, updateNotice: nextNotice }
            redraw()
          }
        }
      })
      .catch(() => {
        // Fail-open periodic update discovery while TUI stays open
      })
      .finally(() => {
        updateCheckInFlight = false
      })
  }

  const startPeriodicUpdateChecks = () => {
    stopPeriodicUpdateChecks()
    if (
      !options.autoUpdateAllowed ||
      !options.updateChannel ||
      options.updateChannel === 'dev' ||
      options.updateChannel === 'ephemeral' ||
      options.updateChannel === 'unknown' ||
      isAutoUpdateDisabledByEnv(env) ||
      !isOutputTty
    ) {
      return
    }
    const intervalMs = options.updatePollMs ?? TUI_UPDATE_POLL_INTERVAL_MS
    if (intervalMs <= 0) {
      return
    }
    updatePollTimer = setInterval(runPeriodicUpdateCheckTick, intervalMs)
    if (typeof updatePollTimer.unref === 'function') {
      updatePollTimer.unref()
    }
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
          statusMessage: formatOpenedStatus(res, taskKey, useHyperlink),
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

  const redraw = (force = false) => {
    if (cleanedUp || takeoverInProgress || !tuiRunning) {
      return
    }
    tui.renderNow(force)
    syncOsc7501()
  }

  let workersController: TuiSessionWorkersController | null = null
  let listenersController: TuiSessionListenersController | null = null
  let viewComponentRef: CockpitViewComponent | null = null

  const runtime: TuiSessionRuntime = {
    options,
    client,
    endpoint,
    token,
    projectId,
    cwd,
    homeDir,
    worktreeBootstrap,
    env,
    platform,
    cacheDir,
    emitOscStatus,
    input,
    output,
    useAltScreen,
    isGitRepo,
    workspaceRootForGit,
    controller,
    headlessSpawner,
    effectiveSpawner,
    activeBoardsList,
    boardKeyById,
    boardSnapshotsById,
    boardMetadataById,
    boardStagePaginationById,
    boardViewTabById,
    getState: () => state,
    setState: (next) => {
      state = next
    },
    getCurrentBoardId: () => currentBoardId,
    setCurrentBoardId: (nextId) => {
      currentBoardId = nextId
    },
    isCleanedUp: () => cleanedUp,
    isTakeoverInProgress: () => takeoverInProgress,
    setTakeoverInProgress: (active) => {
      takeoverInProgress = active
    },
    getWindowTitle,
    loadCurrentWorkspaceConfig,
    collectProjectTasks,
    refreshPassiveUpdateNotice,
    setLastOscSequence: (seq) => {
      lastOscSequence = seq
    },
    redraw,
    refreshBoardListeners: (opts) =>
      listenersController?.refreshBoardListeners(opts) ?? Promise.resolve(),
    syncWorkersState: (configOverride) => {
      workersController?.syncWorkersState(configOverride)
    },
    recordFinishedWorker: (manifest: WorkerRunManifest) => {
      workersController?.recordFinishedWorker(manifest)
    },
    suspendTuiForTakeover: () => {
      if (tuiRunning) {
        tuiRunning = false
        tui.stop({ preserveScreen: true })
      }
    },
    resumeTuiAfterTakeover: () => {
      if (viewComponentRef) {
        viewComponentRef.invalidate()
        tui.start()
        tui.setFocus(viewComponentRef)
        tuiRunning = true
      }
    },
  }

  const data = createTuiSessionDataController(runtime)
  const listeners = createTuiSessionListenersController(runtime)
  listenersController = listeners
  const runner = createTuiSessionRunnerController(runtime, data)
  const workers = createTuiSessionWorkersController(runtime, data, runner)
  workersController = workers

  const initialWorkspaceConfig = loadCurrentWorkspaceConfig()
  const initialWatchedBoards = runner.resolveWatchedRunnerBoards(
    initialWorkspaceConfig,
    options.initialState.snapshot.board,
  )
  state = {
    ...options.initialState,
    boards: runner.buildBoardOptions(initialWorkspaceConfig, initialWatchedBoards),
    projectTasks: collectProjectTasks(),
    runnerConfigured: initialWatchedBoards.length > 0,
    globalMaxConcurrency: initialWorkspaceConfig.runner.max_concurrency ?? null,
    roleSlots: buildMultiBoardRoleSlots(initialWatchedBoards, options.initialState.workers),
  }

  workers.rehydrateOnStartup()

  const applyCockpitAction = (action: CockpitAction) => {
    if (action.type === 'quit') {
      data.clearPendingDocLoadTimer()
      if (emitOscStatus) {
        emitOsc7501(output, 'done')
      }
      controller.abort()
      resolveSessionLoop?.()
      return
    }

    if (action.type === 'reload_update') {
      reloadRequest = {
        boardId: currentBoardId,
        runnerEnabled: state.runnerEnabled,
        noticeKind: state.updateNotice?.kind ?? 'staged',
        ...(state.updateNotice?.version ? { targetVersion: state.updateNotice.version } : {}),
      }
      data.clearPendingDocLoadTimer()
      controller.abort()
      resolveSessionLoop?.()
      return
    }

    if (action.type === 'refresh') {
      redraw()
      data.triggerRefresh()
      void listeners.refreshBoardListeners({
        allBoards: state.activeView === 'workers' && activeBoardsList.length > 1,
      })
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
        data.clearPendingDocLoadTimer()
      }
      if (action.view === 'docs' && !state.docs.loaded && !state.docs.loading) {
        void data.refreshDocsPages()
        return
      }
      redraw()
      if (action.view === 'board') {
        data.ensureVisibleCompletedStagesLoaded()
      } else if (action.view === 'calendar') {
        if (!state.calendar.loaded && !state.calendar.loading) {
          void data.refreshCalendarEvents()
        }
        if (!state.docs.loaded && !state.docs.loading) {
          void data.refreshDocsPages()
        }
        if (activeBoardsList.length > 1) {
          void data.refreshOtherBoardsSnapshots()
        }
      } else if (action.view === 'workers') {
        void listeners.refreshBoardListeners({ allBoards: activeBoardsList.length > 1 })
      }
      return
    }

    if (action.type === 'switch_board') {
      redraw()
      void data.switchToBoard(action.boardId, {
        ...(action.selectTaskId ? { selectTaskId: action.selectTaskId } : {}),
        persistLastBoard: true,
      })
      return
    }

    if (action.type === 'refresh_board_summaries') {
      redraw()
      void data.refreshOtherBoardsSnapshots({ force: true })
      return
    }

    if (action.type === 'jump_calendar_task') {
      redraw()
      void data.jumpToCalendarTask(action.taskId, action.boardId, action.taskKey)
      return
    }

    if (action.type === 'load_document') {
      redraw()
      if (action.debounce) {
        data.scheduleDebouncedDocumentLoad(action.documentId)
      } else {
        data.clearPendingDocLoadTimer()
        void data.loadDocumentById(action.documentId)
      }
      return
    }

    if (action.type === 'search_docs') {
      redraw()
      void data.searchDocsByQuery(action.query)
      return
    }

    if (action.type === 'load_stage_page') {
      redraw()
      void data.loadCompletedStagePage(action.stage, action.cursor ?? null)
      if (!action.cursor) {
        data.ensureVisibleCompletedStagesLoaded()
      }
      return
    }

    if (action.type === 'load_more_docs_search') {
      redraw()
      void data.loadMoreDocsSearch(action.query, action.cursor)
      if (
        state.docs.activeDocumentId &&
        state.docs.activeDocument?.id !== state.docs.activeDocumentId
      ) {
        data.scheduleDebouncedDocumentLoad(state.docs.activeDocumentId)
      }
      return
    }

    if (action.type === 'load_more_calendar') {
      redraw()
      void data.loadMoreCalendarEvents(action.cursor)
      return
    }

    if (action.type === 'load_task_history') {
      redraw()
      void data.loadTaskHistory(action.taskId, action.cursor ?? null)
      return
    }

    if (action.type === 'open_url') {
      openTaskUrl(action.url, action.label)
      redraw()
      return
    }

    if (action.type === 'toggle_runner') {
      runner.triggerRunnerToggle(action.enabled)
      return
    }

    if (action.type === 'configure_runner') {
      runner.openNativeRunnerSetup()
      return
    }

    if (action.type === 'runner_setup_save') {
      runner.saveNativeRunnerSetup(action.startRunner)
      return
    }

    if (action.type === 'runner_setup_cancel') {
      redraw()
      return
    }

    if (action.type === 'focus_worker') {
      workers.focusWorker(action.worker)
      return
    }

    if (action.type === 'takeover_worker') {
      void workers.takeoverWorker(action.worker, action.stopRunning)
      return
    }

    if (action.type === 'stop_worker') {
      workers.stopWorker(action.worker)
      return
    }

    if (action.type === 'resume_role') {
      workers.resumeRole(action)
      return
    }

    if (action.type === 'open_link') {
      const { url, task } = action
      openTaskUrl(url, task.key)
      redraw()
      return
    }

    if (action.type === 'launch') {
      workers.launchTask(action.task)
      return
    }

    redraw()
  }

  const commitCockpitTransition = (next: { state: CockpitState; action: CockpitAction }) => {
    const prevView = state.activeView
    state = next.state
    if (!state.activeWorkerLog) {
      workers.stopWorkerOutputPolling()
    }
    applyCockpitAction(next.action)
    if (
      prevView !== 'board' &&
      state.activeView === 'board' &&
      next.action.type !== 'switch_board' &&
      next.action.type !== 'switch_view'
    ) {
      data.ensureVisibleCompletedStagesLoaded()
    }
  }

  const handleKey = (key: string, hitMap: CockpitLayoutHitMap | null) => {
    if (takeoverInProgress || cleanedUp) {
      return
    }
    const pageSize = Math.max(1, terminal.rows - 8)
    commitCockpitTransition(
      handleCockpitKey(state, key, { pageSize, width: terminal.columns, hitMap }),
    )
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
    commitCockpitTransition(next)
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
  viewComponentRef = viewComponent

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
    stopPeriodicUpdateChecks()
    data.clearPendingDocLoadTimer()
    listeners.stopListenersPolling()
    workers.stopWorkerOutputPolling()
    workers.stopWorkerTelemetryPolling()
    workers.stopRehydratedWorkerPolling()
    remainingWorkersOnExit = state.workers.filter((w) => w.state === 'working')
    runner.stopActiveRunner()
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

    if (reloadRequest === null && remainingWorkersOnExit.length > 0) {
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
    workers.syncWorkersState()
    workers.pollWorkersTelemetryNow()
    workers.startRehydratedWorkerPolling()
    listeners.startListenersPolling()
    startPeriodicUpdateChecks()
    void listeners.refreshBoardListeners({
      allBoards: state.activeView === 'workers' && activeBoardsList.length > 1,
    })
    redraw(true)

    if (options.onBeforeLoop) {
      await options.onBeforeLoop()
    }

    if (options.openRunnerSetup) {
      if (activeBoardsList.length > 1) {
        await data.prefetchBoardMetadata()
      }
      runner.openNativeRunnerSetup(
        options.openRunnerSetupNotice
          ? { initialNotice: options.openRunnerSetupNotice }
          : undefined,
      )
    } else if (options.autoStartRunner) {
      runner.triggerRunnerToggle(true)
    }

    if (state.activeView === 'docs' && !state.docs.loaded) {
      void data.refreshDocsPages()
    } else if (state.activeView === 'calendar' && !state.calendar.loaded) {
      void data.refreshCalendarEvents()
      if (!state.docs.loaded) {
        void data.refreshDocsPages()
      }
      if (activeBoardsList.length > 1) {
        void data.refreshOtherBoardsSnapshots()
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
      presence: false,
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
        data.scheduleBoardRefresh({ fullResync: true })
        data.invalidateBackgroundBoardCompletedStages(undefined, { fullResync: true })
        void listeners.refreshBoardListeners({
          allBoards: state.activeView === 'workers' && activeBoardsList.length > 1,
        })
        if (state.docs.loaded) {
          void data.refreshDocsPages({ reloadActiveDoc: true })
        }
        if (state.calendar.loaded) {
          void data.refreshCalendarEvents()
        }
      },
      onEvent: (ev) => {
        if (ev.event === 'document.updated') {
          if (state.docs.loaded || state.activeView === 'docs') {
            void data.refreshDocsPages({ reloadActiveDoc: true })
          }
          return
        }
        if (ev.event === 'calendar.event_changed') {
          if (state.calendar.loaded || state.activeView === 'calendar') {
            void data.refreshCalendarEvents()
          }
          data.scheduleBoardRefresh()
          return
        }
        const evBoardId =
          typeof ev.payload['board_id'] === 'string' ? ev.payload['board_id'] : undefined
        const hasAffectedStagesField = Array.isArray(ev.payload['affected_stages'])
        const affectedStages = extractAffectedStages(ev.payload)
        const backgroundOpts = {
          ...(affectedStages.length > 0 ? { affectedStages } : {}),
          ...(!hasAffectedStagesField && ev.event === 'board.updated' ? { fullResync: true } : {}),
        }
        if (!evBoardId || evBoardId === currentBoardId) {
          data.scheduleBoardRefresh(affectedStages.length > 0 ? { affectedStages } : {})
          if (!evBoardId) {
            data.invalidateBackgroundBoardCompletedStages(undefined, backgroundOpts)
          }
        } else {
          data.invalidateBackgroundBoardCompletedStages(evBoardId, backgroundOpts)
          if (state.boardSwitcher || state.activeView === 'calendar') {
            void data.refreshOtherBoardsSnapshots({ force: true })
          }
        }
      },
      onFallbackTick: () => {
        data.scheduleBoardRefresh()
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
    pending.push(...runner.getPendingRunnerTasks())
    if (pending.length > 0) {
      await Promise.allSettled(pending)
    }
  }

  return reloadRequest ? { reloaded: true, reloadRequest } : { reloaded: false }
}
