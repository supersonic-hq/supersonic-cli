import {
  dedupeById,
  detectStaleCompletedStages,
  encodeOscWindowTitle,
  getActiveBoardStage,
  getAllOrderedTasks,
  getCompletedStages,
  getSelectedTask,
  getVisibleCompletedStages,
  invalidateBackgroundStagePagination,
  invalidateStagePagination,
  isCompletedStage,
  mergeDedupeById,
  reconcileLiveBoardRefresh,
  saveLastAccessedBoardId,
  updateCockpitSnapshot,
  type BoardSnapshot,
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

  const invalidateBackgroundBoardCompletedStages = (
    targetBoardId: string,
    opts: { affectedStages?: readonly string[]; fullResync?: boolean } = {},
  ) => {
    if (targetBoardId === runtime.getCurrentBoardId()) {
      return
    }
    const existing = boardStagePaginationById.get(targetBoardId)
    const updated = invalidateBackgroundStagePagination(existing, opts)
    if (updated && updated !== existing) {
      boardStagePaginationById.set(targetBoardId, updated)
      for (const stage of Object.keys(updated)) {
        if (existing?.[stage]?.loaded && !updated[stage]?.loaded) {
          bumpStageInvalidationGen(targetBoardId, stage)
        }
      }
    }
  }

  let refreshInFlight = false
  let refreshDirty = false
  let refreshReportStatus = false
  let refreshFullResync = false
  const pendingAffectedStages = new Set<string>()

  const scheduleBoardRefresh = (opts: BoardRefreshOptions = {}) => {
    if (controller.signal.aborted) {
      return
    }
    if (opts.reportStatus) {
      refreshReportStatus = true
    }
    if (opts.fullResync) {
      refreshFullResync = true
    }
    if (opts.affectedStages) {
      for (const stage of opts.affectedStages) {
        pendingAffectedStages.add(stage)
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
          const shouldReportStatus = refreshReportStatus
          refreshReportStatus = false
          const isFullResync = refreshFullResync
          refreshFullResync = false
          const affectedStages = [...pendingAffectedStages]
          pendingAffectedStages.clear()
          const targetBoardId = runtime.getCurrentBoardId()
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
              const prevCachedSnap = boardSnapshotsById.get(targetBoardId)
              const cachedPagination = boardStagePaginationById.get(targetBoardId)
              const stale = detectStaleCompletedStages(prevCachedSnap, updated, {
                affectedStages,
                fullResync: isFullResync,
                ...(cachedPagination ? { stagePagination: cachedPagination } : {}),
              })
              boardSnapshotsById.set(targetBoardId, updated)
              if (stale.length > 0) {
                invalidateBackgroundBoardCompletedStages(targetBoardId, { affectedStages: stale })
              }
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
            const msg = err instanceof Error ? err.message : String(err)
            runtime.setState({ ...runtime.getState(), statusMessage: `Refresh failed: ${msg}` })
            runtime.redraw()
          }
        } while (refreshDirty && !controller.signal.aborted)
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
            if (controller.signal.aborted) {
              return
            }
            const prevSnap = boardSnapshotsById.get(b.id)
            const cachedPagination = boardStagePaginationById.get(b.id)
            const stale = detectStaleCompletedStages(
              prevSnap,
              snap,
              cachedPagination ? { stagePagination: cachedPagination } : undefined,
            )
            boardSnapshotsById.set(b.id, snap)
            recordBoardMetadata(snap.board)
            if (stale.length > 0) {
              invalidateBackgroundBoardCompletedStages(b.id, { affectedStages: stale })
            }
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
            boardSnapshotsById.set(b.id, snap)
            recordBoardMetadata(snap.board)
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
      const savedPagination = boardStagePaginationById.get(targetBoardId)
      const stale = detectStaleCompletedStages(
        cachedSnap,
        fresh,
        savedPagination ? { stagePagination: savedPagination } : undefined,
      )
      if (stale.length > 0 && savedPagination) {
        const nextPagination = invalidateStagePagination(savedPagination, stale)
        if (nextPagination) {
          boardStagePaginationById.set(targetBoardId, nextPagination)
        }
        for (const stage of stale) {
          bumpStageInvalidationGen(targetBoardId, stage)
        }
      }
      let effectiveFresh = fresh
      if (!fetchedCompleted && cachedSnap) {
        const activePagination = boardStagePaginationById.get(targetBoardId)
        const freshIds = new Set(fresh.tasks.map((t) => t.id))
        const preserved = cachedSnap.tasks.filter(
          (t) =>
            !freshIds.has(t.id) &&
            isCompletedStage(fresh, t.status) &&
            Boolean(activePagination?.[t.status]?.loaded),
        )
        if (preserved.length > 0) {
          effectiveFresh = { ...fresh, tasks: mergeDedupeById(fresh.tasks, preserved) }
        }
      }
      boardSnapshotsById.set(targetBoardId, effectiveFresh)
      recordBoardMetadata(effectiveFresh.board)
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

          if (controller.signal.aborted || targetBoardId !== runtime.getCurrentBoardId()) {
            return
          }

          if (getStageInvalidationGen(targetBoardId, stage) !== startGen) {
            const currentState = runtime.getState()
            if (!cursor) {
              if (getVisibleCompletedStages(currentState).includes(stage)) {
                stagePageDirty.add(flightKey)
                continue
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
            return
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
            const nextUnloaded = getCompletedStages(latestState.snapshot).find((s) => {
              const ps = latestState.stagePagination?.[s]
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
      const pageState = currentState.stagePagination?.[stage]
      if (!pageState || (!pageState.loaded && !pageState.loading)) {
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
