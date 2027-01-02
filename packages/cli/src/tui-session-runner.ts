import { join } from 'node:path'
import {
  AutonomousQueueRunner,
  LOCAL_CONFIG_FILENAME,
  NO_ENABLED_BOARDS_NOTICE,
  WorktreeUnavailableError,
  appendRunnerActivity,
  applyModelCatalogToRunnerSetup,
  buildRunnerSetupLocalConfig,
  createRunnerSetupState,
  detectAvailableAgents,
  emitOsc7501,
  getActiveTasksTotalCount,
  getKnownModelsForAgent,
  hydrateRunnerSetupState,
  isTaskClaimable,
  loadWorkspaceConfig,
  probeAgentModels,
  resolveEnabledRunnerBoards,
  saveLocalConfig,
  supportsLiveModelDiscovery,
  type AgentModelCatalogResult,
  type CockpitBoardOption,
  type CockpitPausedRoleItem,
  type CockpitWorkerItem,
  type ResolvedWorkspaceConfig,
  type WatchedBoardRunnerConfig,
} from '@supersonic/core'
import { isInteractiveTty } from './runner-wizard'
import {
  inferBoardKeyFromTaskKey,
  type TuiSessionDataController,
  type TuiSessionRunnerController,
  type TuiSessionRuntime,
} from './tui-session-types'

export function createTuiSessionRunnerController(
  runtime: TuiSessionRuntime,
  data: TuiSessionDataController,
): TuiSessionRunnerController {
  const {
    options,
    endpoint,
    token,
    projectId,
    cwd,
    homeDir,
    worktreeBootstrap,
    env,
    platform,
    emitOscStatus,
    input,
    output,
    isGitRepo,
    workspaceRootForGit,
    controller,
    effectiveSpawner,
    activeBoardsList,
    boardKeyById,
    boardSnapshotsById,
    boardMetadataById,
  } = runtime

  let activeRunner: AutonomousQueueRunner | null = null
  const retiredRunners = new Set<AutonomousQueueRunner>()
  let activeRunnerAbort: AbortController | null = null
  const pendingRunnerTasks = new Set<Promise<void>>()

  const resolveWatchedRunnerBoards = (
    cfg: ResolvedWorkspaceConfig,
    activeBoard: { id: string; key: string; name: string } = runtime.getState().snapshot.board,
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
      resolveWatchedRunnerBoards(
        cfg,
        runtime.getState()?.snapshot.board ?? options.initialState.snapshot.board,
      )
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

  const collectActiveRunnerWorkers = () => {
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
          ...(slot.model ? { model: slot.model } : {}),
          ...(slot.thinking ? { thinking: slot.thinking } : {}),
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

    const pausedRoles: CockpitPausedRoleItem[] = (
      activeRunner?.getPausedRoles() ?? runtime.getState().pausedRoles
    ).map((p) => {
      const pBoardKey =
        p.boardKey ??
        (p.boardId ? boardKeyById.get(p.boardId) : undefined) ??
        inferBoardKeyFromTaskKey(p.taskKey)
      return pBoardKey ? { ...p, boardKey: pBoardKey } : p
    })

    return { runnerWorkers, seenTaskIds, pausedRoles }
  }

  const markRunnerWorkerStopped = (taskId: string) => {
    activeRunner?.markWorkerStopped(taskId)
    for (const retired of retiredRunners) {
      retired.markWorkerStopped(taskId)
    }
  }

  const resumeRunnerRole = (role: string, boardId?: string): boolean => {
    return activeRunner?.resumeRole(role, boardId) ?? false
  }

  const stopActiveRunner = () => {
    activeRunner?.stop()
    if (activeRunnerAbort) {
      const abortCtrl = activeRunnerAbort
      activeRunnerAbort = null
      abortCtrl.abort()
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
      watchedBoards = resolveWatchedRunnerBoards(latestConfig, runtime.getState().snapshot.board, {
        throwOnWorktreeError: true,
      })
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      runtime.setState(
        appendRunnerActivity(
          {
            ...runtime.getState(),
            runnerEnabled: false,
            statusMessage: `Runner error: ${msg}`,
          },
          `Runner error: ${msg}`,
          'error',
        ),
      )
      runtime.syncWorkersState(latestConfig)
      runtime.redraw()
      return
    }
    if (watchedBoards.length === 0) {
      const msg =
        'No enabled runner boards or roles available to start. Press C to configure runner roles.'
      runtime.setState(
        appendRunnerActivity(
          {
            ...runtime.getState(),
            runnerConfigured: false,
            runnerEnabled: false,
            statusMessage: msg,
          },
          msg,
          'warn',
        ),
      )
      runtime.syncWorkersState(latestConfig)
      runtime.redraw()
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
      env,
      cooldownMs: latestConfig.runner.cooldown_ms,
      postHandoffGraceMs: latestConfig.runner.post_handoff_grace_ms,
      permissions: latestConfig.runner.permissions,
      ...(worktreeBootstrap ? { worktreeBootstrap } : {}),
      customTemplates: latestConfig.custom_templates,
      ...(options.worktreeProvider ? { worktreeProvider: options.worktreeProvider } : {}),
      ...(options.eventStreamOptions ? { eventStreamOptions: options.eventStreamOptions } : {}),
      spawner: effectiveSpawner,
      waitForIdleOnAbort: false,
      onLog: (msg) => {
        if (controller.signal.aborted) {
          return
        }
        runtime.setState(
          appendRunnerActivity({ ...runtime.getState(), statusMessage: `Runner: ${msg}` }, msg),
        )
        runtime.syncWorkersState(latestConfig)
        runtime.redraw()
      },
      onStateChange: () => {
        if (controller.signal.aborted) {
          return
        }
        runtime.syncWorkersState(latestConfig)
        runtime.redraw()
      },
      onListenersChanged: () => {
        if (controller.signal.aborted || runtime.isCleanedUp()) {
          return
        }
        void runtime.refreshBoardListeners?.({ allBoards: activeBoardsList.length > 1 })
      },
      onRunFinished: (manifest) => {
        if (controller.signal.aborted) {
          return
        }
        runtime.recordFinishedWorker(manifest)
        runtime.syncWorkersState(latestConfig)
        runtime.redraw()
      },
      ...(emitOscStatus
        ? {
            onStatusChange: (status, meta) => {
              if (!runtime.isCleanedUp()) {
                runtime.setLastOscSequence(emitOsc7501(output, status, meta))
              }
            },
          }
        : {}),
    })
    activeRunner = runner

    const startMsg = `Autonomous queue runner started (${roleNames.join(', ')}).`
    runtime.setState(
      appendRunnerActivity(
        {
          ...runtime.getState(),
          runnerConfigured: true,
          runnerEnabled: true,
          statusMessage: startMsg,
        },
        startMsg,
        'success',
      ),
    )
    runtime.syncWorkersState(latestConfig)
    runtime.redraw()

    const task = runner
      .run(runnerAbort.signal)
      .then(() => {
        if (activeRunnerAbort === runnerAbort) {
          activeRunnerAbort = null
          if (!controller.signal.aborted) {
            runtime.setState(
              appendRunnerActivity(
                {
                  ...runtime.getState(),
                  runnerEnabled: false,
                  statusMessage: 'Autonomous queue runner stopped.',
                },
                'Autonomous queue runner stopped.',
                'info',
              ),
            )
            runtime.syncWorkersState()
            runtime.redraw()
          }
        }
      })
      .catch((err: unknown) => {
        if (activeRunnerAbort === runnerAbort) {
          activeRunnerAbort = null
          if (!controller.signal.aborted) {
            const msg = err instanceof Error ? err.message : String(err)
            runtime.setState(
              appendRunnerActivity(
                {
                  ...runtime.getState(),
                  runnerEnabled: false,
                  statusMessage: `Runner error: ${msg}`,
                },
                `Runner error: ${msg}`,
                'error',
              ),
            )
            runtime.syncWorkersState()
            runtime.redraw()
          }
        }
      })
    const trackedTask = task.finally(() => {
      pendingRunnerTasks.delete(trackedTask)
    })
    pendingRunnerTasks.add(trackedTask)
  }

  const openNativeRunnerSetup = (opts?: { initialNotice?: string }) => {
    if (controller.signal.aborted || runtime.isCleanedUp()) {
      return
    }
    if (!isInteractiveTty(input, output)) {
      const localConfigPath = join(cwd, LOCAL_CONFIG_FILENAME)
      runtime.setState({
        ...runtime.getState(),
        runnerEnabled: false,
        statusMessage: `Interactive TTY required for runner setup. Run "supersonic tui --configure-runner" or edit ${localConfigPath}.`,
      })
      runtime.redraw()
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
    const probeableAgents = agents.filter(
      (agent) => agent.installed && supportsLiveModelDiscovery(agent.id),
    )
    const initialModelCatalogs: Record<string, AgentModelCatalogResult> = {}
    for (const agent of probeableAgents) {
      initialModelCatalogs[agent.id] = {
        agent: agent.id,
        models: getKnownModelsForAgent(agent.id),
        status: 'loading',
      }
    }

    const currentState = runtime.getState()
    const setupState = createRunnerSetupState({
      board: currentState.snapshot.board,
      boards: buildRunnerSetupBoards(),
      initialBoardId: runtime.getCurrentBoardId(),
      workspaceConfig: loaded.config,
      agents,
      isGitRepo,
      returnView: currentState.activeView,
      modelCatalogs: initialModelCatalogs,
      ...(opts?.initialNotice ? { initialNotice: opts.initialNotice } : {}),
    })

    runtime.setState({
      ...currentState,
      showHelp: false,
      boardSwitcher: null,
      confirmStopWorker: null,
      confirmTakeoverWorker: null,
      confirmTakeoverWarning: null,
      runnerSetup: setupState,
      statusMessage:
        opts?.initialNotice ??
        'Configure runner roles · [Enter] Save & Start · [s] Save · [Esc] Cancel',
    })
    runtime.redraw()

    const runProbe = options.probeModels ?? probeAgentModels
    for (const agent of probeableAgents) {
      void runProbe(agent.id, { signal: controller.signal, env })
        .then((catalog) => {
          const latestState = runtime.getState()
          if (controller.signal.aborted || runtime.isCleanedUp() || !latestState.runnerSetup) {
            return
          }
          runtime.setState({
            ...latestState,
            runnerSetup: applyModelCatalogToRunnerSetup(latestState.runnerSetup, catalog),
          })
          runtime.redraw()
        })
        .catch(() => {
          // Non-blocking fallback handled inside probeAgentModels
        })
    }

    if (activeBoardsList.some((b) => !boardMetadataById.has(b.id))) {
      void data.prefetchBoardMetadata().then(() => {
        const latestState = runtime.getState()
        if (controller.signal.aborted || runtime.isCleanedUp() || !latestState.runnerSetup) {
          return
        }
        const currentSetup = latestState.runnerSetup
        const latestLoaded = loadWorkspaceConfig(cwd)
        const refreshed = createRunnerSetupState({
          board: latestState.snapshot.board,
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
        runtime.setState({
          ...latestState,
          runnerSetup: hydrateRunnerSetupState(currentSetup, refreshed),
        })
        runtime.redraw()
      })
    }
  }

  const saveNativeRunnerSetup = (startRunner: boolean) => {
    const currentState = runtime.getState()
    const setupState = currentState.runnerSetup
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
      runtime.setState(
        appendRunnerActivity(
          {
            ...currentState,
            runnerSetup: null,
            activeView: startRunner ? 'workers' : setupState.returnView,
            statusMessage: savedMsg,
          },
          savedMsg,
          'success',
        ),
      )
      runtime.syncWorkersState(resolvedConfig)

      if (startRunner) {
        startRunnerWithConfig(resolvedConfig)
        return
      }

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
        runtime.setState(
          appendRunnerActivity(
            {
              ...runtime.getState(),
              runnerEnabled: false,
              runnerConfigured: false,
              statusMessage:
                'Runner paused (no boards enabled); active workers continue to completion.',
            },
            'Runner hot-reloaded with zero enabled boards; active workers unaffected.',
            'info',
          ),
        )
        runtime.syncWorkersState(resolvedConfig)
      }
      runtime.redraw()
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      runtime.setState(
        appendRunnerActivity(
          {
            ...runtime.getState(),
            runnerSetup: {
              ...setupState,
              validationNotice: `Save failed: ${msg}`,
              confirmMissingBinaries: null,
            },
            statusMessage: `Runner setup save failed: ${msg}`,
          },
          `Runner setup save failed: ${msg}`,
          'error',
        ),
      )
      runtime.redraw()
    }
  }

  const triggerRunnerToggle = (requestedEnable: boolean) => {
    if (!requestedEnable || activeRunnerAbort) {
      stopActiveRunner()
      runtime.setState(
        appendRunnerActivity(
          {
            ...runtime.getState(),
            runnerEnabled: false,
            statusMessage: 'Autonomous queue runner stopped.',
          },
          'Autonomous queue runner stopped.',
          'info',
        ),
      )
      runtime.syncWorkersState()
      runtime.redraw()
      return
    }

    const latestConfig = runtime.loadCurrentWorkspaceConfig()
    let watchedBoards: WatchedBoardRunnerConfig[]
    try {
      watchedBoards = resolveWatchedRunnerBoards(latestConfig, runtime.getState().snapshot.board, {
        throwOnWorktreeError: true,
      })
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      runtime.setState(
        appendRunnerActivity(
          {
            ...runtime.getState(),
            runnerEnabled: false,
            statusMessage: `Runner error: ${msg}`,
          },
          `Runner error: ${msg}`,
          'error',
        ),
      )
      runtime.syncWorkersState(latestConfig)
      runtime.redraw()
      return
    }
    if (watchedBoards.length === 0) {
      openNativeRunnerSetup({ initialNotice: NO_ENABLED_BOARDS_NOTICE })
      return
    }

    startRunnerWithConfig(latestConfig)
  }

  return {
    resolveWatchedRunnerBoards,
    buildBoardOptions,
    collectActiveRunnerWorkers,
    markRunnerWorkerStopped,
    resumeRunnerRole,
    stopActiveRunner,
    startRunnerWithConfig,
    openNativeRunnerSetup,
    saveNativeRunnerSetup,
    triggerRunnerToggle,
    getPendingRunnerTasks: () => [...pendingRunnerTasks],
    getActiveWorkerId: () =>
      activeRunner && !activeRunner.isStopped() ? activeRunner.getWorkerId() : null,
  }
}
