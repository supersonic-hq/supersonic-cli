import {
  dedupeById,
  detectStaleCompletedStages,
  encodeOscWindowTitle,
  getActiveBoardStage,
  getAllOrderedTasks,
  getColumnTasks,
  getCompletedStages,
  getSelectedTask,
  getVisibleCompletedStages,
  invalidateStagePagination,
  isCompletedStage,
  isStagePageUnloaded,
  mergeDedupeById,
  reconcileLiveBoardRefresh,
  saveLastAccessedBoardId,
  selectAffectedCachedStages,
  updateCockpitSnapshot,
  type BoardSnapshot,
  type CompletedStageInvalidationOptions,
} from '@supersonic/core'
import {
  type BoardRefreshOptions,
  type TuiSessionDataController,
  type TuiSessionRuntime,
} from './tui-session-types'
import { createTuiSessionWorkspaceDataController } from './tui-session-workspace-data'

export function createTuiSessionDataController(
  runtime: TuiSessionRuntime,
): TuiSessionDataController {
  const {
    client,
    projectId,
    cacheDir,
    controller,
    output,
    useAltScreen,
    activeBoardsList,
    boardSnapshotsById,
    boardMetadataById,
    boardStagePaginationById,
    boardViewTabById,
  } = runtime

  const recordBoardMetadata = (board: BoardSnapshot['board']) => {
    boardMetadataById.set(board.id, {
      id: board.id,
      name: board.name,
      key: board.key,
      roles: [...board.roles],
      stage_order: [...board.stage_order],
      statuses: { ...board.statuses },
    })
  }

  const stageInvalidationGen = new Map<string, number>()
  const bumpStageInvalidationGen = (targetBoardId: string, stage: string) => {
    const key = `${targetBoardId}:${stage}`
    stageInvalidationGen.set(key, (stageInvalidationGen.get(key) ?? 0) + 1)
  }
  const getStageInvalidationGen = (targetBoardId: string, stage: string) =>
    stageInvalidationGen.get(`${targetBoardId}:${stage}`) ?? 0

  const clearCachedStageLoading = (targetBoardId: string, stage: string) => {
    const cached = boardStagePaginationById.get(targetBoardId)
    const page = cached?.[stage]
    if (!cached || !page || (!page.loading && !page.loadingMore)) {
      return
    }
    boardStagePaginationById.set(targetBoardId, {
      ...cached,
      [stage]: {
        ...page,
        loading: false,
        loadingMore: false,
      },
    })
  }

  const invalidateOneBackgroundBoard = (
    targetBoardId: string,
    opts: CompletedStageInvalidationOptions,
  ) => {
    if (targetBoardId === runtime.getCurrentBoardId()) {
      return
    }
    const existing = boardStagePaginationById.get(targetBoardId)
    if (!existing) {
      return
    }
    const matchingStages = selectAffectedCachedStages(existing, opts)
    if (matchingStages.length === 0) {
      return
    }
    const updated = invalidateStagePagination(existing, matchingStages)
    if (updated && updated !== existing) {
      boardStagePaginationById.set(targetBoardId, updated)
    }
    for (const stage of matchingStages) {
      bumpStageInvalidationGen(targetBoardId, stage)
    }
  }

  const invalidateBackgroundBoardCompletedStages = (
    targetBoardId?: string,
    opts: CompletedStageInvalidationOptions = {},
  ) => {
    if (targetBoardId !== undefined) {
      invalidateOneBackgroundBoard(targetBoardId, opts)
      return
    }
    const seen = new Set<string>()
    for (const board of activeBoardsList) {
      seen.add(board.id)
      invalidateOneBackgroundBoard(board.id, opts)
    }
    for (const cachedBoardId of boardStagePaginationById.keys()) {
      if (!seen.has(cachedBoardId)) {
        invalidateOneBackgroundBoard(cachedBoardId, opts)
      }
    }
  }

  const reconcileCachedBoardSnapshot = (
    targetBoardId: string,
    incoming: BoardSnapshot,
    opts: CompletedStageInvalidationOptions & {
      prevSnapshot?: BoardSnapshot
      preserveLoadedCompleted?: boolean
    } = {},
  ): BoardSnapshot => {
    const prevSnap = opts.prevSnapshot ?? boardSnapshotsById.get(targetBoardId)
    const cachedPagination = boardStagePaginationById.get(targetBoardId)
    const stale = detectStaleCompletedStages(prevSnap, incoming, {
      ...(opts.affectedStages ? { affectedStages: opts.affectedStages } : {}),
      ...(opts.fullResync ? { fullResync: opts.fullResync } : {}),
      ...(cachedPagination ? { stagePagination: cachedPagination } : {}),
    })
    if (stale.length > 0) {
      if (cachedPagination) {
        const nextPagination = invalidateStagePagination(cachedPagination, stale)
        if (nextPagination && nextPagination !== cachedPagination) {
          boardStagePaginationById.set(targetBoardId, nextPagination)
        }
      }
      for (const stage of stale) {
        bumpStageInvalidationGen(targetBoardId, stage)
      }
    }
    let effectiveSnap = incoming
    if (opts.preserveLoadedCompleted !== false && prevSnap) {
      const activePagination = boardStagePaginationById.get(targetBoardId)
      const incomingIds = new Set(incoming.tasks.map((t) => t.id))
      const preserved = prevSnap.tasks.filter(
        (t) =>
          !incomingIds.has(t.id) &&
          isCompletedStage(incoming, t.status) &&
          Boolean(activePagination?.[t.status]?.loaded),
      )
      if (preserved.length > 0) {
        effectiveSnap = {
          ...incoming,
          tasks: mergeDedupeById(incoming.tasks, preserved),
        }
      }
    }
    boardSnapshotsById.set(targetBoardId, effectiveSnap)
    recordBoardMetadata(effectiveSnap.board)
    return effectiveSnap
  }

  interface PendingBoardRefresh {
    affectedStages: Set<string>
    fullResync: boolean
    reportStatus: boolean
  }

  interface CarriedBoardInvalidation {
    affectedStages: Set<string>
    fullResync: boolean
  }

  let refreshInFlight = false
  let refreshDirty = false
  const pendingRefreshByBoardId = new Map<string, PendingBoardRefresh>()
  const carriedInvalidationByBoardId = new Map<string, CarriedBoardInvalidation>()

  const recordCarriedInvalidation = (
    targetBoardId: string,
    opts: CompletedStageInvalidationOptions,
  ) => {
    const affected = opts.affectedStages ?? []
    if (!opts.fullResync && affected.length === 0) {
      return
    }
    let carried = carriedInvalidationByBoardId.get(targetBoardId)
    if (!carried) {
      carried = { affectedStages: new Set<string>(), fullResync: false }
      carriedInvalidationByBoardId.set(targetBoardId, carried)
    }
    if (opts.fullResync) {
      carried.fullResync = true
    }
    for (const stage of affected) {
      carried.affectedStages.add(stage)
    }
  }

  const consumeCarriedInvalidation = (
    targetBoardId: string,
  ): CompletedStageInvalidationOptions | undefined => {
    const carried = carriedInvalidationByBoardId.get(targetBoardId)
    if (!carried) {
      return undefined
    }
    carriedInvalidationByBoardId.delete(targetBoardId)
    return {
      ...(carried.affectedStages.size > 0 ? { affectedStages: [...carried.affectedStages] } : {}),
      ...(carried.fullResync ? { fullResync: true } : {}),
    }
  }

  const scheduleBoardRefresh = (opts: BoardRefreshOptions = {}) => {
    if (controller.signal.aborted) {
      return
    }
    const queuedBoardId = runtime.getCurrentBoardId()
    let pending = pendingRefreshByBoardId.get(queuedBoardId)
    if (!pending) {
      pending = {
        affectedStages: new Set<string>(),
        fullResync: false,
        reportStatus: false,
      }
      pendingRefreshByBoardId.set(queuedBoardId, pending)
    }
    if (opts.reportStatus) {
      pending.reportStatus = true
    }
    if (opts.fullResync) {
      pending.fullResync = true
    }
    if (opts.affectedStages) {
      for (const stage of opts.affectedStages) {
        pending.affectedStages.add(stage)
      }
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
          const targetBoardId = runtime.getCurrentBoardId()
          const targetPending = pendingRefreshByBoardId.get(targetBoardId)
          pendingRefreshByBoardId.delete(targetBoardId)

          for (const [otherBoardId, otherPending] of pendingRefreshByBoardId) {
            pendingRefreshByBoardId.delete(otherBoardId)
            if (otherPending.fullResync || otherPending.affectedStages.size > 0) {
              invalidateBackgroundBoardCompletedStages(otherBoardId, {
                ...(otherPending.affectedStages.size > 0
                  ? { affectedStages: [...otherPending.affectedStages] }
                  : {}),
                ...(otherPending.fullResync ? { fullResync: true } : {}),
              })
            }
          }

          if (!targetPending) {
            continue
          }

          const carried = consumeCarriedInvalidation(targetBoardId)
          const shouldReportStatus = targetPending.reportStatus
          const isFullResync = targetPending.fullResync || Boolean(carried?.fullResync)
          const mergedAffected = new Set<string>(targetPending.affectedStages)
          if (carried?.affectedStages) {
            for (const stage of carried.affectedStages) {
              mergedAffected.add(stage)
            }
          }
          const affectedStages = [...mergedAffected]
          try {
            const updated = await client.listTasks(projectId, targetBoardId, {
              includeCompleted: false,
              signal: controller.signal,
            })
            if (controller.signal.aborted) {
              return
            }
            recordBoardMetadata(updated.board)
            if (targetBoardId !== runtime.getCurrentBoardId()) {
              reconcileCachedBoardSnapshot(targetBoardId, updated, {
                affectedStages,
                fullResync: isFullResync,
              })
              runtime.syncWorkersState()
              runtime.redraw()
              continue
            }
            const reconciled = reconcileLiveBoardRefresh(runtime.getState(), updated, {
              affectedStages,
              fullResync: isFullResync,
            })
            for (const stage of reconciled.staleStages) {
              bumpStageInvalidationGen(targetBoardId, stage)
            }
            const nextState = runtime.refreshPassiveUpdateNotice(reconciled.state)
            boardSnapshotsById.set(targetBoardId, nextState.snapshot)
            runtime.setState(
              shouldReportStatus
                ? {
                    ...nextState,
                    statusMessage: `Board refreshed (${String(updated.tasks.length)} ${updated.tasks.length === 1 ? 'task' : 'tasks'}).`,
                  }
                : nextState,
            )
            runtime.syncWorkersState()
            runtime.redraw()
            for (const stage of reconciled.stagesToRefresh) {
              void loadCompletedStagePage(stage, null)
            }
          } catch (err: unknown) {
            if (controller.signal.aborted) {
              return
            }
            const hasInvalidationHints = isFullResync || affectedStages.length > 0
            if (hasInvalidationHints) {
              const invalidationOpts: CompletedStageInvalidationOptions = {
                ...(affectedStages.length > 0 ? { affectedStages } : {}),
                ...(isFullResync ? { fullResync: true } : {}),
              }
              recordCarriedInvalidation(targetBoardId, invalidationOpts)
              if (targetBoardId !== runtime.getCurrentBoardId()) {
                invalidateBackgroundBoardCompletedStages(targetBoardId, invalidationOpts)
                continue
              }
              const currentState = runtime.getState()
              const staleStages = detectStaleCompletedStages(
                undefined,
                currentState.snapshot,
                invalidationOpts,
              )
              const nextPagination =
                staleStages.length > 0
                  ? invalidateStagePagination(currentState.stagePagination, staleStages)
                  : currentState.stagePagination
              for (const stage of staleStages) {
                bumpStageInvalidationGen(targetBoardId, stage)
              }
              const msg = err instanceof Error ? err.message : String(err)
              runtime.setState({
                ...currentState,
                ...(nextPagination !== undefined ? { stagePagination: nextPagination } : {}),
                statusMessage: `Refresh failed: ${msg}`,
              })
              runtime.redraw()
              continue
            }
            if (targetBoardId !== runtime.getCurrentBoardId()) {
              continue
            }
            const msg = err instanceof Error ? err.message : String(err)
            runtime.setState({ ...runtime.getState(), statusMessage: `Refresh failed: ${msg}` })
            runtime.redraw()
          }
        } while ((refreshDirty || pendingRefreshByBoardId.size > 0) && !controller.signal.aborted)
      } finally {
        refreshInFlight = false
      }
    })()
  }

  let summariesRefreshInFlight = false
  const refreshOtherBoardsSnapshots = async (opts: { force?: boolean } = {}) => {
    if (controller.signal.aborted || runtime.isCleanedUp() || summariesRefreshInFlight) {
      return
    }
    const currentBoardId = runtime.getCurrentBoardId()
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
            if (controller.signal.aborted || b.id === runtime.getCurrentBoardId()) {
              return
            }
            reconcileCachedBoardSnapshot(b.id, snap)
          } catch {
            // Best-effort summary fetch for non-active boards
          }
        }),
      )
      if (!controller.signal.aborted && !runtime.isCleanedUp()) {
        runtime.syncWorkersState()
        runtime.redraw()
      }
    } finally {
      summariesRefreshInFlight = false
    }
  }

  const prefetchBoardMetadata = async () => {
    if (controller.signal.aborted || runtime.isCleanedUp()) {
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
            if (b.id !== runtime.getCurrentBoardId()) {
              reconcileCachedBoardSnapshot(b.id, snap)
            } else {
              recordBoardMetadata(snap.board)
            }
          }
        } catch {
          // Best-effort metadata prefetch
        }
      }),
    )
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

    const currentState = runtime.getState()
    const prev = currentState.taskHistory?.[taskId]
    runtime.setState({
      ...currentState,
      taskHistory: {
        ...currentState.taskHistory,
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
    })
    runtime.redraw()

    try {
      const detail = await client.readTask(projectId, runtime.getCurrentBoardId(), taskId, {
        ...(cursor ? { cursor } : {}),
        signal: controller.signal,
      })
      if (controller.signal.aborted) {
        return
      }
      const afterState = runtime.getState()
      const latest = afterState.taskHistory?.[taskId]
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
      runtime.setState({
        ...afterState,
        taskHistory: {
          ...afterState.taskHistory,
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
      })
      runtime.redraw()
    } catch (err: unknown) {
      if (controller.signal.aborted) {
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      const afterState = runtime.getState()
      const latest = afterState.taskHistory?.[taskId]
      runtime.setState({
        ...afterState,
        taskHistory: {
          ...afterState.taskHistory,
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
      })
      runtime.redraw()
    } finally {
      taskHistoryInFlight.delete(flightKey)
    }
  }

  let boardSwitchSeq = 0
  const switchToBoard = async (
    targetBoardId: string,
    opts: { selectTaskId?: string; persistLastBoard?: boolean } = {},
  ) => {
    if (controller.signal.aborted || runtime.isCleanedUp()) {
      return
    }
    const seq = ++boardSwitchSeq
    const prevBoardId = runtime.getCurrentBoardId()
    const prevState = runtime.getState()

    boardSnapshotsById.set(prevBoardId, prevState.snapshot)
    if (prevState.stagePagination) {
      boardStagePaginationById.set(prevBoardId, prevState.stagePagination)
    }
    boardViewTabById.set(prevBoardId, {
      selectedColumnIndex: prevState.selectedColumnIndex,
      lastStageColumnIndex: prevState.lastStageColumnIndex,
      includeDoneInAll: prevState.includeDoneInAll,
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

      const currentState = runtime.getState()
      const cachedBoardListeners =
        currentState.boardListenersByBoardId?.[targetBoardId] ??
        (targetBoardId === prevBoardId ? currentState.boardListeners : undefined)
      const { boardListeners: _prevBoardListeners, ...stateWithoutBoardListeners } = currentState
      const maxCol = snap.board.stage_order.length
      runtime.setState({
        ...stateWithoutBoardListeners,
        ...(cachedBoardListeners !== undefined ? { boardListeners: cachedBoardListeners } : {}),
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
      })
      runtime.syncWorkersState()
      runtime.redraw()
    }

    runtime.setCurrentBoardId(targetBoardId)
    void runtime.refreshBoardListeners?.({ boardIds: [targetBoardId] })
    if (opts.persistLastBoard !== false) {
      try {
        saveLastAccessedBoardId(cacheDir, runtime.getState().serverUrl, projectId, targetBoardId)
      } catch {
        // Best-effort cache write
      }
    }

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
      let fetchedCompleted = false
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
          fetchedCompleted = true
        } catch {
          // Keep active snapshot if completed fetch fails
        }
      }
      const currentStateForTarget = runtime.getState()
      if (
        currentStateForTarget.boardId === targetBoardId &&
        currentStateForTarget.stagePagination
      ) {
        boardStagePaginationById.set(targetBoardId, currentStateForTarget.stagePagination)
      }
      const prevSnapshotForTarget =
        currentStateForTarget.boardId === targetBoardId
          ? currentStateForTarget.snapshot
          : cachedSnap
      const carried = consumeCarriedInvalidation(targetBoardId)
      const effectiveFresh = reconcileCachedBoardSnapshot(targetBoardId, fresh, {
        ...(prevSnapshotForTarget ? { prevSnapshot: prevSnapshotForTarget } : {}),
        ...(!fetchedCompleted && carried ? carried : {}),
        preserveLoadedCompleted: !fetchedCompleted,
      })
      if (fetchedCompleted) {
        const completedStages = getCompletedStages(effectiveFresh)
        if (completedStages.length > 0) {
          const nextPagination = { ...boardStagePaginationById.get(targetBoardId) }
          for (const stage of completedStages) {
            nextPagination[stage] = {
              loaded: true,
              loading: false,
              loadingMore: false,
              nextCursor: null,
              error: null,
              total:
                effectiveFresh.stage_counts?.[stage] ??
                getColumnTasks(effectiveFresh, stage).length,
            }
            bumpStageInvalidationGen(targetBoardId, stage)
          }
          boardStagePaginationById.set(targetBoardId, nextPagination)
        }
      }
      const targetTask = opts.selectTaskId
        ? effectiveFresh.tasks.find((t) => t.id === opts.selectTaskId)
        : undefined
      applyBoardSnapshot(
        effectiveFresh,
        targetTask
          ? `Jumped to ${targetTask.key} on ${effectiveFresh.board.name} (${effectiveFresh.board.key}).`
          : `Switched board to ${effectiveFresh.board.name} (${effectiveFresh.board.key}).`,
        opts.selectTaskId,
      )
      ensureVisibleCompletedStagesLoaded()
      if (useAltScreen) {
        try {
          output.write(encodeOscWindowTitle(runtime.getWindowTitle()))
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
      runtime.setState({
        ...runtime.getState(),
        statusMessage: `Board switch failed: ${msg}`,
      })
      runtime.redraw()
    }
  }

  const jumpToCalendarTask = async (taskId: string, hintedBoardId?: string, taskKey?: string) => {
    if (controller.signal.aborted || runtime.isCleanedUp()) {
      return
    }
    if (hintedBoardId) {
      await switchToBoard(hintedBoardId, { selectTaskId: taskId, persistLastBoard: true })
      return
    }
    for (const [bId, snap] of boardSnapshotsById) {
      if (snap.tasks.some((t) => t.id === taskId)) {
        await switchToBoard(bId, { selectTaskId: taskId, persistLastBoard: true })
        return
      }
    }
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
      runtime.setState({
        ...runtime.getState(),
        statusMessage: `Could not locate linked task ${taskKey ?? taskId.slice(0, 8)} on any active board.`,
      })
      runtime.redraw()
    }
  }

  const stagePageInFlight = new Set<string>()
  const stagePageDirty = new Set<string>()

  const handleInvalidatedStagePage = (
    stage: string,
    cursor: string | null,
    flightKey: string,
  ): 'retry' | 'done' => {
    const currentState = runtime.getState()
    if (!cursor) {
      if (currentState.stagePagination?.[stage]?.loaded) {
        if (currentState.stagePagination[stage].loading) {
          runtime.setState({
            ...currentState,
            stagePagination: {
              ...currentState.stagePagination,
              [stage]: {
                ...currentState.stagePagination[stage],
                loading: false,
              },
            },
          })
          runtime.redraw()
        }
        return 'done'
      }
      if (getVisibleCompletedStages(currentState).includes(stage)) {
        stagePageDirty.add(flightKey)
        return 'retry'
      }
      runtime.setState({
        ...currentState,
        stagePagination: {
          ...currentState.stagePagination,
          [stage]: {
            loaded: false,
            loading: false,
            loadingMore: false,
            nextCursor: null,
            error: null,
          },
        },
      })
      runtime.redraw()
    } else if (currentState.stagePagination?.[stage]?.loadingMore) {
      runtime.setState({
        ...currentState,
        stagePagination: {
          ...currentState.stagePagination,
          [stage]: {
            ...currentState.stagePagination[stage],
            loadingMore: false,
          },
        },
      })
      runtime.redraw()
    }
    return 'done'
  }

  const checkStagePagePostAwait = (
    targetBoardId: string,
    stage: string,
    cursor: string | null,
    flightKey: string,
    startGen: number,
  ): 'proceed' | 'retry' | 'abort' => {
    if (controller.signal.aborted) {
      return 'abort'
    }
    if (targetBoardId !== runtime.getCurrentBoardId()) {
      clearCachedStageLoading(targetBoardId, stage)
      return 'abort'
    }
    if (getStageInvalidationGen(targetBoardId, stage) !== startGen) {
      return handleInvalidatedStagePage(stage, cursor, flightKey) === 'retry' ? 'retry' : 'abort'
    }
    return 'proceed'
  }

  const loadCompletedStagePage = async (stage: string, cursor: string | null = null) => {
    if (controller.signal.aborted) {
      return
    }
    const targetBoardId = runtime.getCurrentBoardId()
    const flightKey = `${targetBoardId}:${stage}:${cursor ?? '__initial__'}`
    if (stagePageInFlight.has(flightKey)) {
      if (!cursor) {
        stagePageDirty.add(flightKey)
      }
      return
    }
    stagePageInFlight.add(flightKey)

    try {
      do {
        if (targetBoardId !== runtime.getCurrentBoardId()) {
          clearCachedStageLoading(targetBoardId, stage)
          return
        }
        stagePageDirty.delete(flightKey)
        const startGen = getStageInvalidationGen(targetBoardId, stage)
        const beforeState = runtime.getState()
        const prevPage = beforeState.stagePagination?.[stage]
        runtime.setState({
          ...beforeState,
          stagePagination: {
            ...beforeState.stagePagination,
            [stage]: {
              loaded: prevPage?.loaded ?? false,
              loading: !cursor,
              loadingMore: Boolean(cursor),
              nextCursor: prevPage?.nextCursor ?? null,
              error: null,
              ...(prevPage?.total !== undefined ? { total: prevPage.total } : {}),
            },
          },
        })
        runtime.redraw()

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

          const guard = checkStagePagePostAwait(targetBoardId, stage, cursor, flightKey, startGen)
          if (guard === 'retry') {
            continue
          }
          if (guard === 'abort') {
            return
          }

          if (!cursor) {
            const carried = carriedInvalidationByBoardId.get(targetBoardId)
            if (carried) {
              carried.affectedStages.delete(stage)
              if (!carried.fullResync && carried.affectedStages.size === 0) {
                carriedInvalidationByBoardId.delete(targetBoardId)
              }
            }
          }

          const stageItems = page.items.filter((task) => task.status === stage)
          const serverFilteredStage = stageItems.length === page.items.length
          const effectiveTotal = serverFilteredStage
            ? page.total
            : !cursor && !page.next
              ? stageItems.length
              : undefined

          const currentState = runtime.getState()
          const nextTasks = cursor
            ? mergeDedupeById(currentState.snapshot.tasks, stageItems)
            : mergeDedupeById(
                currentState.snapshot.tasks.filter((task) => task.status !== stage),
                stageItems,
              )
          const nextStageCounts = page.stage_counts ?? currentState.snapshot.stage_counts

          const updatedState = updateCockpitSnapshot(currentState, {
            board: page.board,
            tasks: nextTasks,
            ...(nextStageCounts !== undefined ? { stage_counts: nextStageCounts } : {}),
          })

          runtime.setState({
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
          })
          boardSnapshotsById.set(targetBoardId, runtime.getState().snapshot)
          runtime.syncWorkersState()
          runtime.redraw()

          const latestState = runtime.getState()
          if (
            !cursor &&
            stageItems.length === 0 &&
            latestState.selectedColumnIndex === 0 &&
            latestState.includeDoneInAll
          ) {
            const nextUnloaded = getCompletedStages(latestState.snapshot).find((s) =>
              isStagePageUnloaded(latestState.stagePagination?.[s]),
            )
            if (nextUnloaded) {
              void loadCompletedStagePage(nextUnloaded, null)
            }
          }
        } catch (err: unknown) {
          const guard = checkStagePagePostAwait(targetBoardId, stage, cursor, flightKey, startGen)
          if (guard === 'retry') {
            continue
          }
          if (guard === 'abort') {
            return
          }
          const msg = err instanceof Error ? err.message : String(err)
          const latestState = runtime.getState()
          const latestPage = latestState.stagePagination?.[stage]
          runtime.setState({
            ...latestState,
            stagePagination: {
              ...latestState.stagePagination,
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
          })
          runtime.redraw()
          return
        }
      } while (stagePageDirty.has(flightKey) && !controller.signal.aborted)
    } finally {
      stagePageInFlight.delete(flightKey)
      stagePageDirty.delete(flightKey)
    }
  }

  const ensureVisibleCompletedStagesLoaded = () => {
    if (controller.signal.aborted || runtime.isCleanedUp()) {
      return
    }
    const currentState = runtime.getState()
    for (const stage of getVisibleCompletedStages(currentState)) {
      if (isStagePageUnloaded(currentState.stagePagination?.[stage])) {
        void loadCompletedStagePage(stage, null)
      }
    }
  }

  const workspaceData = createTuiSessionWorkspaceDataController(runtime)

  const triggerRefresh = () => {
    const state = runtime.getState()
    if (state.activeView === 'docs') {
      if (
        state.docs.searchResults !== null &&
        state.docs.searchLoadMoreError &&
        state.docs.searchNextCursor
      ) {
        void workspaceData.loadMoreDocsSearch(
          state.docs.searchQuery.trim(),
          state.docs.searchNextCursor,
        )
        return
      }
      void workspaceData.refreshDocsPages({ reportStatus: true, reloadActiveDoc: true })
      return
    }
    if (state.activeView === 'calendar') {
      if (state.calendar.loadMoreError && state.calendar.nextCursor) {
        void workspaceData.loadMoreCalendarEvents(state.calendar.nextCursor)
        return
      }
      void workspaceData.refreshCalendarEvents({ reportStatus: true })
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

  return {
    scheduleBoardRefresh,
    invalidateBackgroundBoardCompletedStages,
    ensureVisibleCompletedStagesLoaded,
    refreshOtherBoardsSnapshots,
    prefetchBoardMetadata,
    switchToBoard,
    jumpToCalendarTask,
    loadCompletedStagePage,
    loadTaskHistory,
    ...workspaceData,
    triggerRefresh,
  }
}
