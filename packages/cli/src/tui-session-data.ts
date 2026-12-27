import {
  buildDocsTreeNodes,
  dedupeById,
  encodeOscWindowTitle,
  getActiveBoardStage,
  getAllOrderedTasks,
  getCompletedStages,
  getSelectedTask,
  isCompletedStage,
  mergeBoardSnapshotPreservingCompleted,
  mergeDedupeById,
  saveLastAccessedBoardId,
  updateCockpitSnapshot,
  type BoardSnapshot,
} from '@supersonic/core'
import {
  DEFAULT_DOC_LOAD_DEBOUNCE_MS,
  type TuiSessionDataController,
  type TuiSessionRuntime,
} from './tui-session-types'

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

  let refreshInFlight = false
  let refreshDirty = false
  let refreshReportStatus = false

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
          const targetBoardId = runtime.getCurrentBoardId()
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
            if (targetBoardId !== runtime.getCurrentBoardId()) {
              runtime.syncWorkersState()
              runtime.redraw()
              continue
            }
            const nextState = runtime.refreshPassiveUpdateNotice(
              mergeBoardSnapshotPreservingCompleted(runtime.getState(), updated),
            )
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
  const loadCompletedStagePage = async (stage: string, cursor: string | null = null) => {
    if (controller.signal.aborted) {
      return
    }
    const targetBoardId = runtime.getCurrentBoardId()
    const flightKey = `${targetBoardId}:${stage}:${cursor ?? '__initial__'}`
    if (stagePageInFlight.has(flightKey)) {
      return
    }
    stagePageInFlight.add(flightKey)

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
    } finally {
      stagePageInFlight.delete(flightKey)
    }
  }

  let latestDocRequestId = 0
  const docLoadDebounceMs = Math.max(
    0,
    runtime.options.docLoadDebounceMs ?? DEFAULT_DOC_LOAD_DEBOUNCE_MS,
  )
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
      const current = runtime.getState()
      runtime.setState({
        ...current,
        docs: {
          ...current.docs,
          activeDocumentId: documentId,
          documentLoading: true,
          documentError: null,
        },
      })
      runtime.redraw()
    }
    try {
      const doc = await client.readDocument(projectId, documentId, controller.signal)
      if (controller.signal.aborted || reqId !== latestDocRequestId) {
        return
      }
      const current = runtime.getState()
      runtime.setState({
        ...current,
        docs: {
          ...current.docs,
          activeDocument: doc,
          activeDocumentId: doc.id,
          documentLoading: false,
          documentError: null,
        },
      })
      runtime.redraw()
    } catch (err: unknown) {
      if (controller.signal.aborted || reqId !== latestDocRequestId) {
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      const current = runtime.getState()
      runtime.setState({
        ...current,
        docs: {
          ...current.docs,
          documentLoading: false,
          documentError: `Failed to load document: ${msg}`,
        },
        statusMessage: `Doc load failed: ${msg}`,
      })
      runtime.redraw()
    }
  }

  const scheduleDebouncedDocumentLoad = (documentId: string) => {
    clearPendingDocLoadTimer()
    if (controller.signal.aborted || runtime.isCleanedUp()) {
      return
    }
    const current = runtime.getState()
    if (current.docs.activeDocument?.id === documentId && !current.docs.documentError) {
      if (current.docs.documentLoading) {
        runtime.setState({
          ...current,
          docs: {
            ...current.docs,
            activeDocumentId: documentId,
            documentLoading: false,
          },
        })
        runtime.redraw()
      }
      return
    }
    if (docLoadDebounceMs === 0) {
      void loadDocumentById(documentId)
      return
    }
    docLoadDebounceTimer = setTimeout(() => {
      docLoadDebounceTimer = null
      if (controller.signal.aborted || runtime.isCleanedUp()) {
        return
      }
      if (runtime.getState().docs.activeDocumentId !== documentId) {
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
    const initial = runtime.getState()
    if (!initial.docs.loaded) {
      runtime.setState({ ...initial, docs: { ...initial.docs, loading: true, error: null } })
      runtime.redraw()
    }
    try {
      const pages = await client.listPages(projectId, controller.signal)
      if (controller.signal.aborted) {
        return
      }
      const current = runtime.getState()
      const nodes = buildDocsTreeNodes(pages, current.docs.collapsedIds)
      const nextIdx = Math.max(
        0,
        Math.min(Math.max(0, nodes.length - 1), current.docs.selectedPageIndex),
      )
      const fallbackDocId = nodes[nextIdx]?.page.id ?? null
      const targetDocId = current.docs.activeDocumentId ?? fallbackDocId
      runtime.setState({
        ...current,
        docs: {
          ...current.docs,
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
      })
      runtime.redraw()
      const after = runtime.getState()
      if (targetDocId && (opts.reloadActiveDoc || after.docs.activeDocument?.id !== targetDocId)) {
        await loadDocumentById(targetDocId, {
          silent: after.docs.activeDocument?.id === targetDocId,
        })
      }
    } catch (err: unknown) {
      if (controller.signal.aborted) {
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      const current = runtime.getState()
      runtime.setState({
        ...current,
        docs: {
          ...current.docs,
          loading: false,
          error: `Failed to load pages: ${msg}`,
        },
        statusMessage: `Docs refresh failed: ${msg}`,
      })
      runtime.redraw()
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
      const current = runtime.getState()
      runtime.setState({
        ...current,
        docs: {
          ...current.docs,
          searchResults: results,
          searchLoading: false,
          searchError: null,
          searchNextCursor: page.next ?? null,
          searchLoadingMore: false,
          searchLoadMoreError: null,
          selectedSearchIndex: 0,
        },
        statusMessage: `Found ${String(results.length)}${page.next ? '+' : ''} ${results.length === 1 ? 'document' : 'documents'} matching "${query}".`,
      })
      runtime.redraw()
      const first = results[0]
      if (first) {
        await loadDocumentById(first.id)
      }
    } catch (err: unknown) {
      if (controller.signal.aborted || gen !== docsSearchGeneration) {
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      const current = runtime.getState()
      runtime.setState({
        ...current,
        docs: {
          ...current.docs,
          searchResults: [],
          searchLoading: false,
          searchError: `Search failed: ${msg}`,
          searchNextCursor: null,
          searchLoadingMore: false,
          searchLoadMoreError: null,
        },
        statusMessage: `Docs search failed: ${msg}`,
      })
      runtime.redraw()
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

    const before = runtime.getState()
    runtime.setState({
      ...before,
      docs: {
        ...before.docs,
        searchLoadingMore: true,
        searchLoadMoreError: null,
      },
    })
    runtime.redraw()

    try {
      const page = await client.searchLinksPage(projectId, query, {
        kind: 'document',
        cursor,
        signal: controller.signal,
      })
      const current = runtime.getState()
      if (
        controller.signal.aborted ||
        gen !== docsSearchGeneration ||
        current.docs.searchResults === null
      ) {
        return
      }
      const merged = mergeDedupeById(current.docs.searchResults, page.items)
      runtime.setState({
        ...current,
        docs: {
          ...current.docs,
          searchResults: merged,
          searchNextCursor: page.next ?? null,
          searchLoadingMore: false,
          searchLoadMoreError: null,
        },
      })
      runtime.redraw()
    } catch (err: unknown) {
      const current = runtime.getState()
      if (
        controller.signal.aborted ||
        gen !== docsSearchGeneration ||
        current.docs.searchResults === null
      ) {
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      runtime.setState({
        ...current,
        docs: {
          ...current.docs,
          searchLoadingMore: false,
          searchLoadMoreError: msg,
        },
        statusMessage: `Docs search load more failed: ${msg}`,
      })
      runtime.redraw()
    } finally {
      docsSearchPageInFlight.delete(flightKey)
    }
  }

  const calendarPageInFlight = new Set<string>()

  const refreshCalendarEvents = async (opts: { reportStatus?: boolean } = {}) => {
    if (controller.signal.aborted) {
      return
    }
    const before = runtime.getState()
    if (!before.calendar.loaded) {
      runtime.setState({ ...before, calendar: { ...before.calendar, loading: true, error: null } })
      runtime.redraw()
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
      const current = runtime.getState()
      runtime.setState({
        ...current,
        calendar: {
          ...current.calendar,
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
      })
      runtime.redraw()
    } catch (err: unknown) {
      if (controller.signal.aborted) {
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      const current = runtime.getState()
      runtime.setState({
        ...current,
        calendar: {
          ...current.calendar,
          loading: false,
          error: `Failed to load calendar events: ${msg}`,
        },
        statusMessage: `Calendar refresh failed: ${msg}`,
      })
      runtime.redraw()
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
    const before = runtime.getState()
    runtime.setState({
      ...before,
      calendar: {
        ...before.calendar,
        loadingMore: true,
        loadMoreError: null,
      },
    })
    runtime.redraw()

    try {
      const page = await client.listEventsPage(projectId, {
        cursor,
        signal: controller.signal,
      })
      if (controller.signal.aborted) {
        return
      }
      const current = runtime.getState()
      const merged = mergeDedupeById(current.calendar.events, page.items)
      runtime.setState({
        ...current,
        calendar: {
          ...current.calendar,
          events: merged,
          nextCursor: page.next ?? null,
          loadingMore: false,
          loadMoreError: null,
        },
      })
      runtime.redraw()
    } catch (err: unknown) {
      if (controller.signal.aborted) {
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      const current = runtime.getState()
      runtime.setState({
        ...current,
        calendar: {
          ...current.calendar,
          loadingMore: false,
          loadMoreError: msg,
        },
        statusMessage: `Calendar load more failed: ${msg}`,
      })
      runtime.redraw()
    } finally {
      calendarPageInFlight.delete(cursor)
    }
  }

  const triggerRefresh = () => {
    const state = runtime.getState()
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

  return {
    scheduleBoardRefresh,
    refreshOtherBoardsSnapshots,
    prefetchBoardMetadata,
    switchToBoard,
    jumpToCalendarTask,
    loadCompletedStagePage,
    loadTaskHistory,
    clearPendingDocLoadTimer,
    loadDocumentById,
    scheduleDebouncedDocumentLoad,
    refreshDocsPages,
    searchDocsByQuery,
    loadMoreDocsSearch,
    refreshCalendarEvents,
    loadMoreCalendarEvents,
    triggerRefresh,
  }
}
