import { buildDocsTreeNodes, dedupeById, mergeDedupeById } from '@supersonic/core'
import { DEFAULT_DOC_LOAD_DEBOUNCE_MS, type TuiSessionRuntime } from './tui-session-types'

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

export function createTuiSessionWorkspaceDataController(
  runtime: TuiSessionRuntime,
): TuiSessionWorkspaceDataController {
  const { client, projectId, controller } = runtime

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

  return {
    clearPendingDocLoadTimer,
    loadDocumentById,
    scheduleDebouncedDocumentLoad,
    refreshDocsPages,
    searchDocsByQuery,
    loadMoreDocsSearch,
    refreshCalendarEvents,
    loadMoreCalendarEvents,
  }
}
