import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import {
  appendRunnerActivity,
  buildAgentResumeSpec,
  buildWorkerLogPath,
  collapseRecentWorkers,
  emitOsc7501,
  encodeOscWindowTitle,
  evaluateInPlaceTakeoverRecency,
  extractWorkerSessionIdFromLog,
  inferExitedManifestOutcome,
  isManualExitUnclaimedNoOp,
  isProcessAlive,
  launchTaskFromCockpit,
  loadWorkspaceConfig,
  readWorkerOutput,
  rehydrateWorkerRuns,
  resolveWorktreeForBoardRole,
  stopWorkerTarget,
  updateWorkerRunManifest,
  writeWorkerRunManifest,
  type BoardTaskSummary,
  type CockpitWorkerItem,
  type InPlaceRunCandidate,
  type ResolvedWorkspaceConfig,
  type SpawnedAgentHandle,
  type WorkerRunManifest,
} from '@supersonic/core'
import {
  TAKEOVER_CLEAR_SCREEN_SEQUENCE,
  TAKEOVER_STOP_TIMEOUT_MS,
  TERMINAL_MODE_RESET_SEQUENCE,
  buildMultiBoardRoleSlots,
  inferBoardKeyFromTaskKey,
  manifestToCockpitWorkerItem,
  mergeRecentWorkers,
  type InteractiveTakeoverFn,
  type TuiSessionDataController,
  type TuiSessionRunnerController,
  type TuiSessionRuntime,
  type TuiSessionWorkersController,
} from './tui-session-types'

export function createTuiSessionWorkersController(
  runtime: TuiSessionRuntime,
  data: TuiSessionDataController,
  runner: TuiSessionRunnerController,
): TuiSessionWorkersController {
  const {
    options,
    client,
    projectId,
    cwd,
    homeDir,
    worktreeBootstrap,
    env,
    platform,
    emitOscStatus,
    output,
    useAltScreen,
    isGitRepo,
    controller,
    headlessSpawner,
    effectiveSpawner,
    activeBoardsList,
    boardKeyById,
    boardSnapshotsById,
  } = runtime

  const manualWorkers = new Map<string, CockpitWorkerItem>(
    options.initialState.workers.map((w) => [w.taskId, w]),
  )
  const rehydratedWorkers = new Map<
    string,
    { worker: CockpitWorkerItem; manifest: WorkerRunManifest }
  >()
  let recentWorkersList: CockpitWorkerItem[] = [...(options.initialState.recentWorkers ?? [])]
  const manualWorkerHandles = new Map<string, SpawnedAgentHandle>()
  const launchingTaskIds = new Set<string>()
  const operatorStoppedManualTaskIds = new Set<string>()
  let workerOutputTimer: ReturnType<typeof setInterval> | null = null
  let workerOutputRefreshInFlight = false
  let rehydratedPollTimer: ReturnType<typeof setInterval> | null = null
  let rehydratedPollInFlight = false

  const rehydrateOnStartup = () => {
    if (!existsSync(cwd)) {
      return
    }
    try {
      const rehydrated = rehydrateWorkerRuns(cwd, {
        projectId,
        ...(options.scopedBoardIds ? { boardIds: options.scopedBoardIds } : {}),
        snapshot: runtime.getState().snapshot,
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
    const resolvedSessionId =
      worker.sessionId?.trim() || extractWorkerSessionIdFromLog(worker.agent, logPath)
    const effectivePatch = resolvedSessionId ? { ...patch, sessionId: resolvedSessionId } : patch
    if (existsSync(cwd)) {
      try {
        const updated = updateWorkerRunManifest(
          cwd,
          { taskKey: worker.taskKey, runId: worker.runId, logPath },
          effectivePatch,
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
      ...(worker.model ? { model: worker.model } : {}),
      ...(worker.thinking ? { thinking: worker.thinking } : {}),
      worktreePath: worker.worktreePath,
      logPath,
      startedAt: worker.startedAt,
      endedAt: patch.endedAt ?? Date.now(),
      exitCode: patch.exitCode ?? worker.exitCode ?? null,
      status: patch.status ?? worker.runStatus ?? 'completed',
      launchMode: worker.launchMode ?? 'manual',
      summary: patch.summary ?? worker.summary ?? null,
      projectId,
      boardId: worker.boardId ?? runtime.getCurrentBoardId(),
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(worker.inPlace !== undefined ? { inPlace: worker.inPlace } : {}),
    }
    persistWorkerManifest(synthesized)
    return synthesized
  }

  const syncWorkersState = (configOverride?: ResolvedWorkspaceConfig) => {
    const cfg = configOverride ?? runtime.loadCurrentWorkspaceConfig()
    const { runnerWorkers, seenTaskIds, pausedRoles } = runner.collectActiveRunnerWorkers()
    const mergedWorkers = [...runnerWorkers]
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

    const watchedBoards = runner.resolveWatchedRunnerBoards(cfg)
    const roleSlots = buildMultiBoardRoleSlots(watchedBoards, mergedWorkers)

    const currentState = runtime.getState()
    let activeWorkerLog = currentState.activeWorkerLog ?? null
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

    runtime.setState({
      ...currentState,
      boards: runner.buildBoardOptions(cfg, watchedBoards),
      projectTasks: runtime.collectProjectTasks(),
      runnerConfigured: watchedBoards.length > 0,
      globalMaxConcurrency: cfg.runner.max_concurrency ?? null,
      workers: mergedWorkers,
      recentWorkers: recentWorkersList,
      pausedRoles,
      roleSlots,
      localWorkerId: runner.getActiveWorkerId(),
      activeWorkerLog,
    })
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
      runtime.isCleanedUp() ||
      controller.signal.aborted ||
      runtime.isTakeoverInProgress()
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
        const entryBoardId = entry.manifest.boardId ?? runtime.getCurrentBoardId()
        const entrySnapshot = boardSnapshotsById.get(entryBoardId) ?? runtime.getState().snapshot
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
        if (controller.signal.aborted || runtime.isCleanedUp()) {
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
        runtime.setState(
          appendRunnerActivity(
            runtime.getState(),
            `Detached worker for ${entry.worker.taskKey} exited (${inferred.summary}).`,
            level,
            undefined,
            {
              boardId: entryBoardId,
              ...(entry.worker.boardKey ? { boardKey: entry.worker.boardKey } : {}),
            },
          ),
        )
      }
      if (rehydratedWorkers.size === 0) {
        stopRehydratedWorkerPolling()
      }
      syncWorkersState()
      runtime.redraw()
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
      if (rehydratedWorkers.size === 0 || runtime.isCleanedUp() || controller.signal.aborted) {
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
    const view = runtime.getState().activeWorkerLog
    if (
      !view ||
      workerOutputRefreshInFlight ||
      runtime.isCleanedUp() ||
      controller.signal.aborted ||
      runtime.isTakeoverInProgress()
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
      if (controller.signal.aborted || runtime.isCleanedUp()) {
        return
      }
      const state = runtime.getState()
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
      runtime.setState({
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
      })
      runtime.redraw()
    } finally {
      workerOutputRefreshInFlight = false
    }
  }

  const startWorkerOutputPolling = () => {
    stopWorkerOutputPolling()
    const intervalMs = Math.max(50, options.workerOutputRefreshMs ?? 1_000)
    workerOutputTimer = setInterval(() => {
      if (
        !runtime.getState().activeWorkerLog ||
        runtime.isCleanedUp() ||
        controller.signal.aborted
      ) {
        stopWorkerOutputPolling()
        return
      }
      if (runtime.isTakeoverInProgress()) {
        return
      }
      void refreshActiveWorkerOutput()
    }, intervalMs)
    if (typeof workerOutputTimer.unref === 'function') {
      workerOutputTimer.unref()
    }
  }

  const focusWorker = (worker: CockpitWorkerItem) => {
    runtime.setState({
      ...runtime.getState(),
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
    })
    runtime.redraw()
    void refreshActiveWorkerOutput()
    startWorkerOutputPolling()
  }

  const takeoverWorker = async (worker: CockpitWorkerItem, stopRunning: boolean) => {
    if (runtime.isTakeoverInProgress() || runtime.isCleanedUp() || controller.signal.aborted) {
      return
    }

    const initialState = runtime.getState()
    const savedSelectedWorkerIndex = initialState.selectedWorkerIndex
    const hadActiveWorkerLog = Boolean(initialState.activeWorkerLog)
    runtime.setTakeoverInProgress(true)
    stopWorkerOutputPolling()

    if (stopRunning) {
      runner.markRunnerWorkerStopped(worker.taskId)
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

    runtime.suspendTuiForTakeover()

    if (useAltScreen) {
      try {
        output.write(TAKEOVER_CLEAR_SCREEN_SEQUENCE)
      } catch {
        // Ignore clear-screen write errors on virtual streams
      }
    }

    const latestConfig = runtime.loadCurrentWorkspaceConfig()
    const currentState = runtime.getState()
    const additionalRuns: InPlaceRunCandidate[] = [
      ...currentState.workers,
      ...(currentState.recentWorkers ?? []),
    ].map((item) => {
      const status = item.runStatus ?? (item.state === 'working' ? 'running' : undefined)
      return {
        runId: item.runId,
        taskId: item.taskId,
        taskKey: item.taskKey,
        agent: item.agent,
        worktreePath: item.worktreePath,
        ...(item.logPath ? { logPath: item.logPath } : item.target ? { logPath: item.target } : {}),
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
        ...(worker.logPath
          ? { logPath: worker.logPath }
          : worker.target
            ? { logPath: worker.target }
            : {}),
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
      currentState.snapshot.tasks.find((t) => t.id === worker.taskId) ??
      currentState.projectTasks?.find((t) => t.id === worker.taskId)

    const resumeRoleCfg =
      worker.boardId && worker.role
        ? latestConfig.runner.boards[worker.boardId]?.roles[worker.role]
        : undefined
    const resumeRoleMatchesAgent =
      resumeRoleCfg !== undefined &&
      (resumeRoleCfg.agent ?? latestConfig.default_agent) === worker.agent
    const resumeModel =
      worker.model?.trim() ||
      (resumeRoleMatchesAgent ? resumeRoleCfg.model?.trim() || undefined : undefined)
    const resumeThinking =
      worker.thinking?.trim() ||
      (resumeRoleMatchesAgent ? resumeRoleCfg.thinking?.trim() || undefined : undefined)

    const resumeSpec = buildAgentResumeSpec({
      agent: worker.agent,
      ...(resumeModel ? { model: resumeModel } : {}),
      ...(resumeThinking ? { thinking: resumeThinking } : {}),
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
        boardId: worker.boardId ?? runtime.getCurrentBoardId(),
        taskId: worker.taskId,
        taskKey: worker.taskKey,
        ...(matchedTask?.title ? { taskTitle: matchedTask.title } : {}),
        runId: worker.runId,
        role: worker.role,
      },
    })

    if (resumeSpec.warning) {
      runtime.setState(
        appendRunnerActivity(runtime.getState(), resumeSpec.warning, 'warn', undefined, {
          boardId: worker.boardId ?? runtime.getCurrentBoardId(),
          ...(worker.boardKey ? { boardKey: worker.boardKey } : {}),
        }),
      )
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
      output.write(
        `${TERMINAL_MODE_RESET_SEQUENCE}${encodeOscWindowTitle(runtime.getWindowTitle())}`,
      )
    } catch {
      // Ignore restore errors on virtual streams
    }

    runtime.setTakeoverInProgress(false)
    if (runtime.isCleanedUp() || controller.signal.aborted) {
      return
    }

    syncWorkersState()
    const restoredState = runtime.getState()
    const totalSelectable =
      restoredState.workers.length +
      restoredState.pausedRoles.length +
      collapseRecentWorkers(restoredState.recentWorkers).length
    const restoredIndex =
      totalSelectable === 0
        ? 0
        : Math.max(0, Math.min(totalSelectable - 1, savedSelectedWorkerIndex))

    const toastMessage = takeoverError
      ? `Takeover failed for ${worker.taskKey}: ${takeoverError}`
      : `Returned from ${worker.taskKey} takeover`

    runtime.setState(
      appendRunnerActivity(
        {
          ...restoredState,
          activeView: 'workers',
          selectedWorkerIndex: restoredIndex,
          statusMessage: toastMessage,
        },
        toastMessage,
        takeoverError ? 'error' : 'info',
      ),
    )

    runtime.resumeTuiAfterTakeover()
    syncWorkersState()
    startRehydratedWorkerPolling()
    runtime.redraw(true)
    data.triggerRefresh()

    if (hadActiveWorkerLog && runtime.getState().activeWorkerLog) {
      void refreshActiveWorkerOutput()
      startWorkerOutputPolling()
    }
  }

  const stopWorker = (worker: CockpitWorkerItem) => {
    runner.markRunnerWorkerStopped(worker.taskId)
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
        const current = runtime.getState()
        if (
          current.activeWorkerLog &&
          (current.activeWorkerLog.taskId === worker.taskId ||
            current.activeWorkerLog.taskKey === worker.taskKey)
        ) {
          runtime.setState({
            ...current,
            activeWorkerLog: {
              ...current.activeWorkerLog,
              live: false,
            },
          })
        }
      } else {
        operatorStoppedManualTaskIds.delete(worker.taskId)
      }
      const logMsg = res.stopped
        ? `Stopped worker ${worker.taskKey} (${worker.host}:${worker.target}): ${res.message}`
        : res.message
      runtime.setState(
        appendRunnerActivity(
          { ...runtime.getState(), statusMessage: res.message },
          logMsg,
          res.stopped ? 'info' : 'warn',
        ),
      )
      syncWorkersState()
      runtime.redraw()
    }
  }

  const resumeRole = (action: { role: string; boardId?: string; boardKey?: string }) => {
    const state = runtime.getState()
    const role = action.role
    const targetBoardId = action.boardId ?? state.pausedRoles.find((p) => p.role === role)?.boardId
    const targetBoardKey =
      action.boardKey ??
      (targetBoardId ? boardKeyById.get(targetBoardId) : undefined) ??
      state.pausedRoles.find(
        (p) => p.role === role && (!targetBoardId || p.boardId === targetBoardId),
      )?.boardKey
    const resumedInRunner = runner.resumeRunnerRole(role, targetBoardId)
    const nextPaused = state.pausedRoles.filter(
      (p) => !(p.role === role && (!targetBoardId || !p.boardId || p.boardId === targetBoardId)),
    )
    const label =
      targetBoardKey && activeBoardsList.length > 1 ? `${targetBoardKey} · ${role}` : role
    const msg = resumedInRunner ? `Resumed role "${label}".` : `Cleared paused role "${label}".`
    runtime.setState(
      appendRunnerActivity(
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
      ),
    )
    syncWorkersState()
    runtime.redraw()
  }

  const launchTask = (taskToLaunch: BoardTaskSummary) => {
    const state = runtime.getState()
    const stageKind = state.snapshot.board.statuses[taskToLaunch.status]?.kind
    if (stageKind === 'completed') {
      runtime.setState({
        ...state,
        statusMessage: `${taskToLaunch.key} is already completed (${taskToLaunch.status}).`,
      })
      runtime.redraw()
      return
    }
    if (
      launchingTaskIds.has(taskToLaunch.id) ||
      manualWorkers.has(taskToLaunch.id) ||
      state.workers.some((w) => w.taskId === taskToLaunch.id && w.state === 'working')
    ) {
      runtime.setState({
        ...state,
        statusMessage: `${taskToLaunch.key} already has an active worker — press 4 or w to inspect.`,
      })
      runtime.redraw()
      return
    }
    if (taskToLaunch.leased === true) {
      const runHint = taskToLaunch.lease_run ? ` (run ${taskToLaunch.lease_run.slice(0, 8)})` : ''
      runtime.setState({
        ...state,
        statusMessage: `${taskToLaunch.key} is already leased${runHint} — wait for handoff or expiry.`,
      })
      runtime.redraw()
      return
    }
    if (taskToLaunch.blockers.length > 0) {
      runtime.setState({
        ...state,
        statusMessage: `${taskToLaunch.key} is blocked by ${taskToLaunch.blockers.join(', ')} — finish prerequisites first.`,
      })
      runtime.redraw()
      return
    }

    const launchBoardId = runtime.getCurrentBoardId()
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
      runtime.setState(
        appendRunnerActivity(
          { ...state, statusMessage: `Launch failed: ${msg}` },
          `Launch failed (${taskToLaunch.key}): ${msg}`,
          'error',
        ),
      )
      runtime.redraw()
      return
    }
    launchingTaskIds.add(taskToLaunch.id)
    if (emitOscStatus) {
      runtime.setLastOscSequence(
        emitOsc7501(output, 'working', {
          taskKey: taskToLaunch.key,
          ...(taskToLaunch.role ? { role: taskToLaunch.role } : {}),
        }),
      )
    }
    const configuredRole = taskToLaunch.role
      ? latestConfig.runner.boards[launchBoardId]?.roles[taskToLaunch.role]
      : undefined
    const resolvedAgent = configuredRole?.agent ?? latestConfig.default_agent ?? 'claude-code'
    const resolvedModel = configuredRole?.model?.trim() || undefined
    const resolvedThinking = configuredRole?.thinking?.trim() || undefined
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
      ...(resolvedThinking ? { thinking: resolvedThinking } : {}),
      ...(resolvedPermissions ? { permissions: resolvedPermissions } : {}),
      repoRoot: cwd,
      inPlace: !resolvedWorktree,
      ...(homeDir ? { homeDir } : {}),
      ...(worktreeBootstrap ? { worktreeBootstrap } : {}),
      customTemplates: latestConfig.custom_templates,
      ...(options.worktreeProvider ? { worktreeProvider: options.worktreeProvider } : {}),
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
          ...(resolvedModel ? { model: resolvedModel } : {}),
          ...(resolvedThinking ? { thinking: resolvedThinking } : {}),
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
          ...(resolvedModel ? { model: resolvedModel } : {}),
          ...(resolvedThinking ? { thinking: resolvedThinking } : {}),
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
                runtime.redraw()
              }
              return
            }

            const endedAt = Date.now()
            if (exitCode !== 0) {
              const reason = exitCode !== null ? `exit ${String(exitCode)}` : (exitSig ?? 'failed')
              const failedManifest = updatePersistedWorkerManifest(workerEntry, {
                endedAt,
                exitCode,
                status: 'failed',
                summary: reason,
              })
              recordFinishedWorker(failedManifest)
              if (!controller.signal.aborted) {
                const finishMsg = `Worker for ${taskToLaunch.key} exited (${exitCode !== null ? `code ${String(exitCode)}` : (exitSig ?? 'failed')}) — open Workers to view log or press a to take over.`
                runtime.setState(
                  appendRunnerActivity(
                    { ...runtime.getState(), statusMessage: finishMsg },
                    finishMsg,
                    'warn',
                  ),
                )
                syncWorkersState()
                runtime.redraw()
              }
              return
            }

            let observedTask: BoardTaskSummary | undefined
            if (!controller.signal.aborted) {
              try {
                if (client.readTask) {
                  const detail = await client.readTask(projectId, launchBoardId, taskToLaunch.id, {
                    signal: controller.signal,
                  })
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
                runtime.setState(
                  appendRunnerActivity(
                    { ...runtime.getState(), statusMessage: attnMsg },
                    attnMsg,
                    'warn',
                  ),
                )
                syncWorkersState()
                runtime.redraw()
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
              runtime.setState(
                appendRunnerActivity(
                  runtime.getState(),
                  `Worker finished for ${taskToLaunch.key}.`,
                  'info',
                ),
              )
              syncWorkersState()
              runtime.redraw()
            }
          })
        }

        const launchMsg = `Launched ${taskToLaunch.key} (${resolvedAgent}) in ${res.worktreePath} (run ${res.runId.slice(0, 8)})`
        let nextState = appendRunnerActivity(
          { ...runtime.getState(), statusMessage: launchMsg },
          launchMsg,
          'success',
        )
        if (res.worktreeNotice) {
          nextState = appendRunnerActivity(
            nextState,
            `${taskToLaunch.key}: ${res.worktreeNotice}`,
            'info',
          )
        }
        if (res.mcpSetupHint) {
          nextState = appendRunnerActivity(nextState, res.mcpSetupHint, 'warn')
        }
        runtime.setState(nextState)
        syncWorkersState(latestConfig)
        runtime.redraw()
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) {
          return
        }
        const msg = err instanceof Error ? err.message : String(err)
        runtime.setState(
          appendRunnerActivity(
            { ...runtime.getState(), statusMessage: `Launch failed: ${msg}` },
            `Launch failed (${taskToLaunch.key}): ${msg}`,
            'error',
          ),
        )
        runtime.redraw()
      })
      .finally(() => {
        launchingTaskIds.delete(taskToLaunch.id)
      })
    runtime.redraw()
  }

  return {
    rehydrateOnStartup,
    recordFinishedWorker,
    syncWorkersState,
    startRehydratedWorkerPolling,
    stopRehydratedWorkerPolling,
    refreshActiveWorkerOutput,
    startWorkerOutputPolling,
    stopWorkerOutputPolling,
    focusWorker,
    takeoverWorker,
    stopWorker,
    resumeRole,
    launchTask,
  }
}
