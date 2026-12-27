import {
  buildCalendarAgenda,
  buildDocsTreeNodes,
  createDocsSearchInput,
  getCalendarItemLinks,
  getSelectedCalendarItem,
  getSelectedDocNode,
  getSelectedDocsTargetId,
  type DocsViewState,
} from '../tui-workspace'
import { calendarEventWebUrl, calendarWebUrl, documentWebUrl, documentsWebUrl } from '../web'
import {
  getPaneMaxScrollOffset,
  resolveCalendarPaginationAction,
  resolveDocsSearchPaginationAction,
  stepScrollOffset,
} from './navigation'
import { getAllOrderedTasks, getCalendarTasks, isCompletedStage, taskDeepLinkUrl } from './state'
import type { CockpitAction, CockpitLayoutHitMap, CockpitState } from './types'

export function handleDocsKey(
  state: CockpitState,
  key: string,
  pageSize: number,
  hitMap?: CockpitLayoutHitMap | null,
): { state: CockpitState; action: CockpitAction } {
  const docs = state.docs

  // Interactive `/` search input mode backed by a retained pi-tui Input instance
  if (docs.searchActive) {
    const searchInput = docs.searchInput ?? createDocsSearchInput(docs.searchQuery)
    if (searchInput.getValue() !== docs.searchQuery) {
      searchInput.setValue(docs.searchQuery)
    }

    let submittedQuery: string | null = null
    let escaped = false
    searchInput.onSubmit = (value) => {
      submittedQuery = value
    }
    searchInput.onEscape = () => {
      escaped = true
    }

    searchInput.handleInput(key)

    delete searchInput.onSubmit
    delete searchInput.onEscape

    const nextQuery = searchInput.getValue()

    if (escaped) {
      return {
        state: {
          ...state,
          docs: {
            ...docs,
            searchActive: false,
            searchQuery: nextQuery,
            searchInput,
            ...(nextQuery.trim() === ''
              ? {
                  searchResults: null,
                  searchError: null,
                  searchNextCursor: null,
                  searchLoadingMore: false,
                  searchLoadMoreError: null,
                  selectedSearchIndex: 0,
                }
              : {}),
          },
          statusMessage: 'Closed docs search.',
        },
        action: { type: 'none' },
      }
    }

    if (submittedQuery !== null) {
      const q = (submittedQuery as string).trim()
      if (!q) {
        searchInput.setValue('')
        return {
          state: {
            ...state,
            docs: {
              ...docs,
              searchActive: false,
              searchQuery: '',
              searchInput,
              searchResults: null,
              searchError: null,
              searchNextCursor: null,
              searchLoadingMore: false,
              searchLoadMoreError: null,
              selectedSearchIndex: 0,
            },
            statusMessage: 'Cleared docs search.',
          },
          action: { type: 'none' },
        }
      }
      return {
        state: {
          ...state,
          docs: {
            ...docs,
            searchActive: false,
            searchQuery: nextQuery,
            searchInput,
            searchLoading: true,
            searchError: null,
            searchNextCursor: null,
            searchLoadingMore: false,
            searchLoadMoreError: null,
            selectedSearchIndex: 0,
          },
          statusMessage: `Searching docs for "${q}"…`,
        },
        action: { type: 'search_docs', query: q },
      }
    }

    return {
      state: {
        ...state,
        docs: { ...docs, searchQuery: nextQuery, searchInput },
      },
      action: { type: 'none' },
    }
  }

  // Open `/` search input
  if (key === '/') {
    const searchInput = docs.searchInput ?? createDocsSearchInput(docs.searchQuery)
    if (searchInput.getValue() !== docs.searchQuery) {
      searchInput.setValue(docs.searchQuery)
    }
    return {
      state: {
        ...state,
        docs: { ...docs, searchActive: true, searchInput, narrowMode: 'tree' },
        statusMessage: 'Type search query and press Enter (Esc to cancel).',
      },
      action: { type: 'none' },
    }
  }

  // Toggle distraction-free reader sidebar
  if (key === 't') {
    const nextVisible = !docs.sidebarVisible
    return {
      state: {
        ...state,
        docs: { ...docs, sidebarVisible: nextVisible },
        statusMessage: nextVisible
          ? 'Docs sidebar shown.'
          : 'Distraction-free reader (press t for sidebar).',
      },
      action: { type: 'none' },
    }
  }

  // Esc / Backspace: clear search results or return from narrow reader to tree
  if (key === '\u001b' || key === '\u007f' || key === '\b') {
    if (docs.narrowMode === 'reader') {
      return {
        state: {
          ...state,
          docs: { ...docs, narrowMode: 'tree' },
          statusMessage: 'Returned to page tree.',
        },
        action: { type: 'none' },
      }
    }
    if (docs.searchResults !== null) {
      return {
        state: {
          ...state,
          docs: {
            ...docs,
            searchQuery: '',
            searchResults: null,
            searchError: null,
            searchNextCursor: null,
            searchLoadingMore: false,
            searchLoadMoreError: null,
            selectedSearchIndex: 0,
          },
          statusMessage: 'Cleared docs search filter.',
        },
        action: { type: 'none' },
      }
    }
    return { state, action: { type: 'none' } }
  }

  // Reader scrolling (J/K, Ctrl+D/Ctrl+U, PgUp/PgDn)
  const halfPage = Math.max(1, Math.floor(pageSize / 2))
  const readerMaxScroll = getPaneMaxScrollOffset(hitMap, 'docs_reader')
  if (key === 'J') {
    return {
      state: {
        ...state,
        docs: {
          ...docs,
          readerScrollOffset: stepScrollOffset(docs.readerScrollOffset, 1, readerMaxScroll),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === 'K') {
    return {
      state: {
        ...state,
        docs: {
          ...docs,
          readerScrollOffset: stepScrollOffset(docs.readerScrollOffset, -1, readerMaxScroll),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === '\u0004') {
    return {
      state: {
        ...state,
        docs: {
          ...docs,
          readerScrollOffset: stepScrollOffset(docs.readerScrollOffset, halfPage, readerMaxScroll),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === '\u0015') {
    return {
      state: {
        ...state,
        docs: {
          ...docs,
          readerScrollOffset: stepScrollOffset(docs.readerScrollOffset, -halfPage, readerMaxScroll),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === '\u001b[6~') {
    return {
      state: {
        ...state,
        docs: {
          ...docs,
          readerScrollOffset: stepScrollOffset(docs.readerScrollOffset, pageSize, readerMaxScroll),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === '\u001b[5~') {
    return {
      state: {
        ...state,
        docs: {
          ...docs,
          readerScrollOffset: stepScrollOffset(docs.readerScrollOffset, -pageSize, readerMaxScroll),
        },
      },
      action: { type: 'none' },
    }
  }

  // Open current doc (or documents library) in Supersonic web app
  if (key === 'o') {
    const targetId = docs.activeDocumentId ?? getSelectedDocsTargetId(docs)
    const url = targetId
      ? documentWebUrl(state.serverUrl, state.projectId, targetId)
      : documentsWebUrl(state.serverUrl, state.projectId)
    const label = docs.activeDocument?.title ?? 'Documents'
    return {
      state: { ...state, statusMessage: `Opening ${label}: ${url}` },
      action: { type: 'open_url', url, label },
    }
  }

  // Tree or Search list navigation
  const moveSelection = (delta: number): { state: CockpitState; action: CockpitAction } => {
    if (docs.searchResults !== null) {
      const count = docs.searchResults.length
      if (count === 0) {
        return { state, action: { type: 'none' } }
      }
      const nextIdx = Math.max(0, Math.min(count - 1, docs.selectedSearchIndex + delta))
      const nextDocs: DocsViewState = {
        ...docs,
        selectedSearchIndex: nextIdx,
        readerScrollOffset: nextIdx !== docs.selectedSearchIndex ? 0 : docs.readerScrollOffset,
      }
      const docId = docs.searchResults[nextIdx]?.id
      const nextState: CockpitState =
        docId && docId !== docs.activeDocumentId
          ? {
              ...state,
              docs: { ...nextDocs, activeDocumentId: docId, documentLoading: true },
            }
          : { ...state, docs: nextDocs }
      const loadMoreAction = resolveDocsSearchPaginationAction(nextState, delta > 0)
      if (loadMoreAction) {
        return { state: nextState, action: loadMoreAction }
      }
      if (docId && docId !== docs.activeDocumentId) {
        return {
          state: nextState,
          action: { type: 'load_document', documentId: docId, debounce: true },
        }
      }
      return { state: nextState, action: { type: 'none' } }
    }

    const nodes = buildDocsTreeNodes(docs.pages, docs.collapsedIds)
    if (nodes.length === 0) {
      return { state, action: { type: 'none' } }
    }
    const nextIdx = Math.max(0, Math.min(nodes.length - 1, docs.selectedPageIndex + delta))
    const nextDocs: DocsViewState = {
      ...docs,
      selectedPageIndex: nextIdx,
      readerScrollOffset: nextIdx !== docs.selectedPageIndex ? 0 : docs.readerScrollOffset,
    }
    const docId = nodes[nextIdx]?.page.id
    if (docId && docId !== docs.activeDocumentId) {
      return {
        state: { ...state, docs: { ...nextDocs, activeDocumentId: docId, documentLoading: true } },
        action: { type: 'load_document', documentId: docId, debounce: true },
      }
    }
    return { state: { ...state, docs: nextDocs }, action: { type: 'none' } }
  }

  if (key === 'j' || key === '\u001b[B' || key === '\u001bOB') {
    return moveSelection(1)
  }
  if (key === 'k' || key === '\u001b[A' || key === '\u001bOA') {
    return moveSelection(-1)
  }
  if (key === 'g' || key === '\u001b[H' || key === '\u001bOH' || key === '\u001b[1~') {
    return moveSelection(-10_000)
  }
  if (key === 'G' || key === '\u001b[F' || key === '\u001bOF' || key === '\u001b[4~') {
    return moveSelection(10_000)
  }

  // Collapse / expand folder in page tree (h/l or Left/Right)
  if ((key === 'h' || key === '\u001b[D' || key === '\u001bOD') && docs.searchResults === null) {
    const node = getSelectedDocNode(docs)
    if (!node) {
      return { state, action: { type: 'none' } }
    }
    if (node.hasChildren && !node.collapsed) {
      return {
        state: {
          ...state,
          docs: { ...docs, collapsedIds: [...docs.collapsedIds, node.page.id] },
        },
        action: { type: 'none' },
      }
    }
    if (node.page.parent_id) {
      const nodes = buildDocsTreeNodes(docs.pages, docs.collapsedIds)
      const parentIdx = nodes.findIndex((n) => n.page.id === node.page.parent_id)
      if (parentIdx !== -1) {
        return {
          state: { ...state, docs: { ...docs, selectedPageIndex: parentIdx } },
          action: { type: 'none' },
        }
      }
    }
    return { state, action: { type: 'none' } }
  }

  if ((key === 'l' || key === '\u001b[C' || key === '\u001bOC') && docs.searchResults === null) {
    const node = getSelectedDocNode(docs)
    if (node && node.hasChildren && node.collapsed) {
      return {
        state: {
          ...state,
          docs: {
            ...docs,
            collapsedIds: docs.collapsedIds.filter((id) => id !== node.page.id),
          },
        },
        action: { type: 'none' },
      }
    }
    return { state, action: { type: 'none' } }
  }

  // Enter: open document & switch narrow viewport into reader mode
  if (key === '\r' || key === '\n') {
    const targetId = getSelectedDocsTargetId(docs)
    if (!targetId) {
      return { state, action: { type: 'none' } }
    }
    const needsLoad = docs.activeDocument?.id !== targetId
    return {
      state: {
        ...state,
        docs: {
          ...docs,
          activeDocumentId: targetId,
          narrowMode: 'reader',
          readerScrollOffset: 0,
          ...(needsLoad ? { documentLoading: true, documentError: null } : {}),
        },
      },
      action: needsLoad ? { type: 'load_document', documentId: targetId } : { type: 'none' },
    }
  }

  return { state, action: { type: 'none' } }
}

export function jumpToCalendarLink(
  state: CockpitState,
  linkIndex?: number,
): { state: CockpitState; action: CockpitAction } {
  const calendar = state.calendar
  const calendarTasks = getCalendarTasks(state)
  const selectedItem = getSelectedCalendarItem(calendar, calendarTasks)
  const links = getCalendarItemLinks(selectedItem, state.docs.pages, calendarTasks)
  if (links.length === 0) {
    return {
      state: { ...state, statusMessage: 'Selected event has no linked doc or task.' },
      action: { type: 'none' },
    }
  }
  const requestedIdx = linkIndex ?? calendar.selectedLinkIndex
  const targetIdx = Math.max(0, Math.min(links.length - 1, requestedIdx))
  const target = links[targetIdx]!
  const nextCalendar = { ...calendar, selectedLinkIndex: targetIdx }

  if (target.kind === 'document') {
    const nodes = buildDocsTreeNodes(state.docs.pages, [])
    const nodeIdx = nodes.findIndex((n) => n.page.id === target.id)
    return {
      state: {
        ...state,
        activeView: 'docs',
        calendar: nextCalendar,
        docs: {
          ...state.docs,
          collapsedIds: [],
          ...(nodeIdx !== -1 ? { selectedPageIndex: nodeIdx } : {}),
          activeDocumentId: target.id,
          narrowMode: 'reader',
          readerScrollOffset: 0,
          documentLoading: state.docs.activeDocument?.id !== target.id,
          documentError: null,
        },
        statusMessage: `Opened linked doc: ${target.title}`,
      },
      action: { type: 'load_document', documentId: target.id },
    }
  }

  // Cross-board task jump: if the linked task belongs to another board (or is not on the viewed board),
  // switch `1 Board` to that task's board, persist `last_board_id`, and select the task.
  const onCurrentBoard =
    (!target.boardId || target.boardId === state.boardId) &&
    state.snapshot.tasks.some((t) => t.id === target.id)

  if (!onCurrentBoard) {
    return {
      state: {
        ...state,
        calendar: nextCalendar,
        statusMessage: `Switching to ${target.key}…`,
      },
      action: {
        type: 'jump_calendar_task',
        taskId: target.id,
        ...(target.boardId ? { boardId: target.boardId } : {}),
        taskKey: target.key,
      },
    }
  }

  // Same-board task jump
  const targetTask = state.snapshot.tasks.find((t) => t.id === target.id)
  const nextIncludeDone =
    state.includeDoneInAll ||
    (targetTask ? isCompletedStage(state.snapshot, targetTask.status) : false)
  const orderedTasks = getAllOrderedTasks(state.snapshot, { includeCompleted: nextIncludeDone })
  const taskIdx = orderedTasks.findIndex((t) => t.id === target.id)
  return {
    state: {
      ...state,
      activeView: 'board',
      includeDoneInAll: nextIncludeDone,
      calendar: nextCalendar,
      selectedColumnIndex: 0,
      selectedTaskIndex: taskIdx !== -1 ? taskIdx : 0,
      scrollOffset: 0,
      showDetail: true,
      detailScrollOffset: 0,
      statusMessage: `Jumped to ${target.key} on Board.`,
    },
    action: { type: 'none' },
  }
}

export function handleCalendarKey(
  state: CockpitState,
  key: string,
  pageSize: number,
  hitMap?: CockpitLayoutHitMap | null,
): { state: CockpitState; action: CockpitAction } {
  const calendar = state.calendar
  const calendarTasks = getCalendarTasks(state)
  const model = buildCalendarAgenda(calendar.events, calendarTasks, {
    showPast: calendar.showPast,
    ...(calendar.nowIso ? { nowIso: calendar.nowIso } : {}),
  })
  const count = model.items.length

  if (key === 'a') {
    const nextShowPast = !calendar.showPast
    return {
      state: {
        ...state,
        calendar: {
          ...calendar,
          showPast: nextShowPast,
          selectedItemIndex: 0,
          agendaScrollOffset: 0,
          detailScrollOffset: 0,
          selectedLinkIndex: 0,
        },
        statusMessage: nextShowPast
          ? 'Showing past and upcoming calendar items.'
          : 'Showing upcoming calendar items.',
      },
      action: { type: 'none' },
    }
  }

  const moveItem = (
    nextIdx: number,
    movedDown = false,
  ): { state: CockpitState; action: CockpitAction } => {
    const bounded = Math.max(0, Math.min(Math.max(0, count - 1), nextIdx))
    const nextState: CockpitState = {
      ...state,
      calendar: {
        ...calendar,
        selectedItemIndex: bounded,
        detailScrollOffset:
          bounded !== calendar.selectedItemIndex ? 0 : calendar.detailScrollOffset,
        selectedLinkIndex: bounded !== calendar.selectedItemIndex ? 0 : calendar.selectedLinkIndex,
      },
    }
    return {
      state: nextState,
      action: resolveCalendarPaginationAction(nextState, count, movedDown),
    }
  }

  if (key === 'j' || key === '\u001b[B' || key === '\u001bOB') {
    return moveItem(calendar.selectedItemIndex + 1, true)
  }
  if (key === 'k' || key === '\u001b[A' || key === '\u001bOA') {
    return moveItem(calendar.selectedItemIndex - 1, false)
  }
  if (key === 'g') {
    const selectedItem = getSelectedCalendarItem(calendar, calendarTasks)
    const links = getCalendarItemLinks(selectedItem, state.docs.pages, calendarTasks)
    const target =
      links.length > 0
        ? links[Math.max(0, Math.min(links.length - 1, calendar.selectedLinkIndex))]
        : undefined
    const isCrossBoardTask =
      target?.kind === 'task' &&
      (target.boardId
        ? target.boardId !== state.boardId
        : !state.snapshot.tasks.some((t) => t.id === target.id))
    if (isCrossBoardTask) {
      return jumpToCalendarLink(state)
    }
    return moveItem(0, false)
  }
  if (key === '\u001b[H' || key === '\u001bOH' || key === '\u001b[1~') {
    return moveItem(0, false)
  }
  if (key === 'G' || key === '\u001b[F' || key === '\u001bOF' || key === '\u001b[4~') {
    return moveItem(Math.max(0, count - 1), true)
  }

  // Detail scrolling
  const halfPage = Math.max(1, Math.floor(pageSize / 2))
  const calDetailMaxScroll = getPaneMaxScrollOffset(hitMap, 'calendar_detail')
  if (key === 'J') {
    return {
      state: {
        ...state,
        calendar: {
          ...calendar,
          detailScrollOffset: stepScrollOffset(calendar.detailScrollOffset, 1, calDetailMaxScroll),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === 'K') {
    return {
      state: {
        ...state,
        calendar: {
          ...calendar,
          detailScrollOffset: stepScrollOffset(calendar.detailScrollOffset, -1, calDetailMaxScroll),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === '\u0004') {
    return {
      state: {
        ...state,
        calendar: {
          ...calendar,
          detailScrollOffset: stepScrollOffset(
            calendar.detailScrollOffset,
            halfPage,
            calDetailMaxScroll,
          ),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === '\u0015') {
    return {
      state: {
        ...state,
        calendar: {
          ...calendar,
          detailScrollOffset: stepScrollOffset(
            calendar.detailScrollOffset,
            -halfPage,
            calDetailMaxScroll,
          ),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === '\u001b[6~') {
    return {
      state: {
        ...state,
        calendar: {
          ...calendar,
          detailScrollOffset: stepScrollOffset(
            calendar.detailScrollOffset,
            pageSize,
            calDetailMaxScroll,
          ),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === '\u001b[5~') {
    return {
      state: {
        ...state,
        calendar: {
          ...calendar,
          detailScrollOffset: stepScrollOffset(
            calendar.detailScrollOffset,
            -pageSize,
            calDetailMaxScroll,
          ),
        },
      },
      action: { type: 'none' },
    }
  }

  // Tab cycles linked items on selected event
  if (key === '\t' || key === '\u001b[Z') {
    const selectedItem = getSelectedCalendarItem(calendar, calendarTasks)
    const links = getCalendarItemLinks(selectedItem, state.docs.pages, calendarTasks)
    if (links.length > 1) {
      const delta = key === '\t' ? 1 : -1
      const nextLink = (calendar.selectedLinkIndex + delta + links.length) % links.length
      return {
        state: { ...state, calendar: { ...calendar, selectedLinkIndex: nextLink } },
        action: { type: 'none' },
      }
    }
    return { state, action: { type: 'none' } }
  }

  // Enter / l / →: cross-view jump to linked Doc (2 Docs) or Board Task (1 Board)
  if (key === '\r' || key === '\n' || key === 'l' || key === '\u001b[C' || key === '\u001bOC') {
    return jumpToCalendarLink(state)
  }

  // Open event or task deadline in Supersonic web app
  if (key === 'o') {
    const selectedItem = getSelectedCalendarItem(calendar, calendarTasks)
    if (!selectedItem) {
      const url = calendarWebUrl(state.serverUrl, state.projectId)
      return {
        state: { ...state, statusMessage: `Opening Calendar: ${url}` },
        action: { type: 'open_url', url, label: 'Calendar' },
      }
    }
    if (selectedItem.kind === 'event') {
      const url = calendarEventWebUrl(state.serverUrl, state.projectId, selectedItem.event.id)
      return {
        state: { ...state, statusMessage: `Opening ${selectedItem.event.title}: ${url}` },
        action: { type: 'open_url', url, label: selectedItem.event.title },
      }
    }
    const url = taskDeepLinkUrl(
      state.serverUrl,
      state.projectId,
      state.boardId,
      selectedItem.task.id,
    )
    return {
      state: { ...state, statusMessage: `Opening ${selectedItem.task.key}: ${url}` },
      action: { type: 'open_link', url, task: selectedItem.task },
    }
  }

  return { state, action: { type: 'none' } }
}
