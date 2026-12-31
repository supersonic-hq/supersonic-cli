import type { TuiMouseEvent } from '@earendil-works/pi-tui'
import { handleRunnerSetupMouse } from '../tui-runner-setup'
import {
  buildCalendarAgenda,
  buildDocsTreeNodes,
  getSelectedDocNode,
  type DocsViewState,
} from '../tui-workspace'
import { rectContains } from './hit-map'
import { handleCockpitKey } from './keys'
import { jumpToCalendarLink } from './keys-workspace'
import {
  clampTaskNavigation,
  clampWorkerSelection,
  openBoardSwitcher,
  resolveBoardListPaginationAction,
  resolveCalendarPaginationAction,
  resolveDetailScrollPaginationAction,
  resolveDocsSearchPaginationAction,
  resolveSwitchTabAction,
  switchTab,
  switchWorkspaceView,
  toggleIncludeDoneInAll,
} from './navigation'
import { getCalendarTasks, getHumanGatedTasks } from './state'
import type { CockpitAction, CockpitLayoutHitMap, CockpitMouseResult, CockpitState } from './types'
import { getWorkersFilterBoards, isMultiBoardWorkersFleet } from './workers-state'

export function selectDocsIndex(
  state: CockpitState,
  targetIndex: number,
  opts?: { debounce?: boolean },
): { state: CockpitState; action: CockpitAction } {
  const docs = state.docs
  const loadAction = (documentId: string): CockpitAction =>
    opts?.debounce
      ? { type: 'load_document', documentId, debounce: true }
      : { type: 'load_document', documentId }

  if (docs.searchResults !== null) {
    const count = docs.searchResults.length
    if (count === 0) {
      return { state, action: { type: 'none' } }
    }
    const nextIdx = Math.max(0, Math.min(count - 1, targetIndex))
    const nextDocs: DocsViewState = {
      ...docs,
      selectedSearchIndex: nextIdx,
      readerScrollOffset: nextIdx !== docs.selectedSearchIndex ? 0 : docs.readerScrollOffset,
    }
    const docId = docs.searchResults[nextIdx]?.id
    if (docId && docId !== docs.activeDocumentId) {
      return {
        state: {
          ...state,
          docs: { ...nextDocs, activeDocumentId: docId, documentLoading: true },
        },
        action: loadAction(docId),
      }
    }
    return { state: { ...state, docs: nextDocs }, action: { type: 'none' } }
  }

  const nodes = buildDocsTreeNodes(docs.pages, docs.collapsedIds)
  if (nodes.length === 0) {
    return { state, action: { type: 'none' } }
  }
  const nextIdx = Math.max(0, Math.min(nodes.length - 1, targetIndex))
  const nextDocs: DocsViewState = {
    ...docs,
    selectedPageIndex: nextIdx,
    readerScrollOffset: nextIdx !== docs.selectedPageIndex ? 0 : docs.readerScrollOffset,
  }
  const docId = nodes[nextIdx]?.page.id
  if (docId && docId !== docs.activeDocumentId) {
    return {
      state: {
        ...state,
        docs: { ...nextDocs, activeDocumentId: docId, documentLoading: true },
      },
      action: loadAction(docId),
    }
  }
  return { state: { ...state, docs: nextDocs }, action: { type: 'none' } }
}

export function selectCalendarIndex(state: CockpitState, targetIndex: number): CockpitState {
  const calendar = state.calendar
  const model = buildCalendarAgenda(calendar.events, getCalendarTasks(state), {
    showPast: calendar.showPast,
    ...(calendar.nowIso ? { nowIso: calendar.nowIso } : {}),
  })
  const count = model.items.length
  const bounded = Math.max(0, Math.min(Math.max(0, count - 1), targetIndex))
  return {
    ...state,
    calendar: {
      ...calendar,
      selectedItemIndex: bounded,
      detailScrollOffset: bounded !== calendar.selectedItemIndex ? 0 : calendar.detailScrollOffset,
      selectedLinkIndex: bounded !== calendar.selectedItemIndex ? 0 : calendar.selectedLinkIndex,
    },
  }
}

/**
 * Pure mouse reducer for `@earendil-works/pi-tui` `TuiMouseEvent` events.
 * Only handles `wheel` and left-button `click` events so `TuiAltScreen`'s native
 * drag-to-select clipboard copy and OSC-8 hyperlink clicks remain untouched.
 */
export function handleCockpitMouse(
  state: CockpitState,
  event: TuiMouseEvent,
  layout: CockpitLayoutHitMap,
): CockpitMouseResult {
  if (event.type === 'wheel') {
    const rawDelta = event.wheelDelta ?? 0
    if (rawDelta === 0) {
      return { state, action: { type: 'none' }, handled: false }
    }
    const direction = Math.sign(rawDelta)
    const textDelta = direction * Math.max(1, Math.abs(Math.trunc(rawDelta)))
    const listStep = direction * Math.min(3, Math.max(1, Math.abs(Math.trunc(rawDelta))))

    if (state.showHelp) {
      const maxOffset = layout.helpMaxScrollOffset ?? 0
      const nextOffset = Math.max(0, Math.min(maxOffset, state.helpScrollOffset + textDelta))
      return {
        state: { ...state, helpScrollOffset: nextOffset },
        action: { type: 'none' },
        handled: true,
      }
    }

    if (state.boardSwitcher) {
      const boards = state.boards ?? []
      if (boards.length > 0) {
        const nextIdx = Math.max(
          0,
          Math.min(boards.length - 1, state.boardSwitcher.selectedIndex + listStep),
        )
        return {
          state: { ...state, boardSwitcher: { ...state.boardSwitcher, selectedIndex: nextIdx } },
          action: { type: 'none' },
          handled: true,
        }
      }
      return { state, action: { type: 'none' }, handled: true }
    }

    const hitPane = layout.panes.find((pane) => rectContains(pane.rect, event.x, event.y))
    if (!hitPane) {
      return { state, action: { type: 'none' }, handled: false }
    }

    switch (hitPane.kind) {
      case 'board_list': {
        const nextState = clampTaskNavigation(state, state.selectedTaskIndex + listStep)
        return {
          state: nextState,
          action: resolveBoardListPaginationAction(nextState, listStep > 0),
          handled: true,
        }
      }
      case 'board_detail': {
        const maxOffset = hitPane.maxScrollOffset ?? 0
        const nextOffset = Math.max(0, Math.min(maxOffset, state.detailScrollOffset + textDelta))
        const nextState: CockpitState = { ...state, detailScrollOffset: nextOffset }
        return {
          state: nextState,
          action: resolveDetailScrollPaginationAction(nextState, maxOffset, textDelta > 0),
          handled: true,
        }
      }
      case 'docs_tree': {
        const currentIdx =
          state.docs.searchResults !== null
            ? state.docs.selectedSearchIndex
            : state.docs.selectedPageIndex
        const moved = selectDocsIndex(state, currentIdx + listStep, { debounce: true })
        const loadMoreAction = resolveDocsSearchPaginationAction(moved.state, listStep > 0)
        return {
          state: moved.state,
          action: loadMoreAction ?? moved.action,
          handled: true,
        }
      }
      case 'docs_reader': {
        const maxOffset = hitPane.maxScrollOffset ?? 0
        const nextOffset = Math.max(
          0,
          Math.min(maxOffset, state.docs.readerScrollOffset + textDelta),
        )
        return {
          state: {
            ...state,
            docs: { ...state.docs, readerScrollOffset: nextOffset },
          },
          action: { type: 'none' },
          handled: true,
        }
      }
      case 'calendar_agenda': {
        const model = buildCalendarAgenda(state.calendar.events, getCalendarTasks(state), {
          showPast: state.calendar.showPast,
          ...(state.calendar.nowIso ? { nowIso: state.calendar.nowIso } : {}),
        })
        const nextState = selectCalendarIndex(state, state.calendar.selectedItemIndex + listStep)
        return {
          state: nextState,
          action: resolveCalendarPaginationAction(nextState, model.items.length, listStep > 0),
          handled: true,
        }
      }
      case 'calendar_detail': {
        const maxOffset = hitPane.maxScrollOffset ?? 0
        const nextOffset = Math.max(
          0,
          Math.min(maxOffset, state.calendar.detailScrollOffset + textDelta),
        )
        return {
          state: {
            ...state,
            calendar: { ...state.calendar, detailScrollOffset: nextOffset },
          },
          action: { type: 'none' },
          handled: true,
        }
      }
      case 'workers_list':
        return {
          state: clampWorkerSelection(state, state.selectedWorkerIndex + listStep),
          action: { type: 'none' },
          handled: true,
        }
      case 'workers_log': {
        // Activity / Worker log scroll=0 is bottom (live tail); wheel up (textDelta < 0) increases scroll.
        const maxOffset = hitPane.maxScrollOffset ?? 0
        if (state.activeWorkerLog) {
          const nextScroll = Math.max(
            0,
            Math.min(maxOffset, state.activeWorkerLog.scroll - textDelta),
          )
          return {
            state: {
              ...state,
              activeWorkerLog: {
                ...state.activeWorkerLog,
                scroll: nextScroll,
                followBottom: nextScroll === 0,
              },
            },
            action: { type: 'none' },
            handled: true,
          }
        }
        const nextScroll = Math.max(0, Math.min(maxOffset, state.activityLogScroll - textDelta))
        return {
          state: { ...state, activityLogScroll: nextScroll },
          action: { type: 'none' },
          handled: true,
        }
      }
      case 'help_content': {
        const maxOffset = hitPane.maxScrollOffset ?? layout.helpMaxScrollOffset ?? 0
        const nextOffset = Math.max(0, Math.min(maxOffset, state.helpScrollOffset + textDelta))
        return {
          state: { ...state, helpScrollOffset: nextOffset },
          action: { type: 'none' },
          handled: true,
        }
      }
    }
  }

  if (event.type !== 'click' || event.button !== 'left') {
    return { state, action: { type: 'none' }, handled: false }
  }

  // Help overlay: tapping outside the modal box closes Help; tapping inside does not dismiss
  if (state.showHelp) {
    if (layout.helpBox && !rectContains(layout.helpBox, event.x, event.y)) {
      return {
        state: { ...state, showHelp: false, helpScrollOffset: 0 },
        action: { type: 'none' },
        handled: true,
      }
    }
    return { state, action: { type: 'none' }, handled: false }
  }

  // Native Runner Setup screen: delegate clicks to Runner Setup hit map and absorb clicks outside
  if (state.runnerSetup) {
    if (layout.runnerSetupHitMap) {
      const res = handleRunnerSetupMouse(state.runnerSetup, event, layout.runnerSetupHitMap)
      return {
        state: { ...state, runnerSetup: res.state },
        action:
          res.action.type === 'save'
            ? { type: 'runner_setup_save', startRunner: res.action.startRunner }
            : res.action.type === 'cancel'
              ? { type: 'runner_setup_cancel' }
              : { type: 'none' },
        handled: true,
      }
    }
    return { state, action: { type: 'none' }, handled: true }
  }

  // Native Board Switcher popover: click row to switch board, click outside to close
  if (state.boardSwitcher) {
    const boards = state.boards ?? []
    if (layout.boardSwitcherRows) {
      const hitRow = layout.boardSwitcherRows.find((r) => r.y === event.y)
      if (
        hitRow &&
        layout.boardSwitcherBox &&
        rectContains(layout.boardSwitcherBox, event.x, event.y)
      ) {
        const chosen = boards[hitRow.index]
        if (!chosen) {
          return {
            state: { ...state, boardSwitcher: null },
            action: { type: 'none' },
            handled: true,
          }
        }
        if (chosen.id === state.boardId) {
          return {
            state: {
              ...state,
              activeView: 'board',
              boardSwitcher: null,
              statusMessage: `Viewing ${chosen.name} (${chosen.key}).`,
            },
            action:
              state.activeView !== 'board'
                ? { type: 'switch_view', view: 'board' }
                : { type: 'none' },
            handled: true,
          }
        }
        return {
          state: {
            ...state,
            activeView: 'board',
            boardSwitcher: null,
            statusMessage: `Switching board to ${chosen.name} (${chosen.key})…`,
          },
          action: { type: 'switch_board', boardId: chosen.id },
          handled: true,
        }
      }
    }
    if (layout.boardSwitcherBox && !rectContains(layout.boardSwitcherBox, event.x, event.y)) {
      return {
        state: { ...state, boardSwitcher: null, statusMessage: 'Closed board switcher.' },
        action: { type: 'none' },
        handled: true,
      }
    }
    return { state, action: { type: 'none' }, handled: true }
  }

  // Click active board pill in Masthead to open Board Switcher (multi-board projects)
  if (layout.boardPillRect && rectContains(layout.boardPillRect, event.x, event.y)) {
    const opened = openBoardSwitcher(state)
    return { ...opened, handled: true }
  }

  // Interactive takeover confirmation: clicking confirm stops running headless worker and takes over;
  // clicking outside cancels cleanly.
  let clearedConfirmStop = false
  if (state.confirmTakeoverWorker) {
    const targetWorker = state.confirmTakeoverWorker
    if (layout.confirmTakeoverRect && rectContains(layout.confirmTakeoverRect, event.x, event.y)) {
      return {
        state: {
          ...state,
          confirmTakeoverWorker: null,
          confirmTakeoverWarning: null,
          statusMessage: `Stopping headless run and taking over ${targetWorker.taskKey}…`,
        },
        action: { type: 'takeover_worker', worker: targetWorker, stopRunning: true },
        handled: true,
      }
    }
    state = {
      ...state,
      confirmTakeoverWorker: null,
      confirmTakeoverWarning: null,
      statusMessage: 'Cancelled takeover.',
    }
    clearedConfirmStop = true
  }

  // Destructive worker-stop confirmation: only clicking the explicit confirm affordance confirms;
  // any click outside cancels confirmation before processing tab/pane navigation.
  if (state.confirmStopWorker) {
    const targetWorker = state.confirmStopWorker
    if (layout.confirmStopRect && rectContains(layout.confirmStopRect, event.x, event.y)) {
      return {
        state: {
          ...state,
          confirmStopWorker: null,
          statusMessage: `Stopping worker ${targetWorker.taskKey} (${targetWorker.host}:${targetWorker.target})…`,
        },
        action: { type: 'stop_worker', worker: targetWorker },
        handled: true,
      }
    }
    state = {
      ...state,
      confirmStopWorker: null,
      statusMessage: 'Cancelled worker stop.',
    }
    clearedConfirmStop = true
  }

  const unhandled = (): CockpitMouseResult => ({
    state,
    action: { type: 'none' },
    handled: clearedConfirmStop,
  })

  // Top workspace switcher tabs (1 Board · 2 Docs · 3 Calendar · 4 Workers)
  const hitViewTab = layout.viewTabs.find((tab) => rectContains(tab.rect, event.x, event.y))
  if (hitViewTab) {
    if (hitViewTab.view === state.activeView) {
      return { state, action: { type: 'none' }, handled: true }
    }
    return {
      state: switchWorkspaceView(state, hitViewTab.view),
      action: { type: 'switch_view', view: hitViewTab.view },
      handled: true,
    }
  }

  // Board stage sub-bar tabs, inline Done toggle, & Human Gate banner
  if (state.activeView === 'board') {
    const hitStageTab = layout.stageTabs.find((tab) => rectContains(tab.rect, event.x, event.y))
    if (hitStageTab) {
      const nextState = switchTab(state, hitStageTab.columnIndex)
      return {
        state: nextState,
        action: resolveSwitchTabAction(nextState),
        handled: true,
      }
    }
    if (
      state.selectedColumnIndex === 0 &&
      ((layout.doneToggleRect && rectContains(layout.doneToggleRect, event.x, event.y)) ||
        (layout.emptyDoneToggleRect && rectContains(layout.emptyDoneToggleRect, event.x, event.y)))
    ) {
      const toggled = toggleIncludeDoneInAll(state)
      return {
        ...toggled,
        handled: true,
      }
    }
    if (layout.humanGateBanner && rectContains(layout.humanGateBanner, event.x, event.y)) {
      const firstGated = getHumanGatedTasks(state)[0]
      if (!firstGated) {
        return { state, action: { type: 'none' }, handled: false }
      }
      return {
        state: {
          ...state,
          statusMessage: `Opening human gate ${firstGated.task.key}: ${firstGated.deepLink}`,
        },
        action: { type: 'open_link', url: firstGated.deepLink, task: firstGated.task },
        handled: true,
      }
    }
  }

  // Workers board filter strip pills (`All` vs individual watched board)
  if (state.activeView === 'workers' && layout.workersBoardFilterTabs) {
    const hitFilter = layout.workersBoardFilterTabs.find((t) =>
      rectContains(t.rect, event.x, event.y),
    )
    if (hitFilter) {
      const nextBoard = hitFilter.boardId
        ? getWorkersFilterBoards(state).find((b) => b.id === hitFilter.boardId)
        : null
      return {
        state: {
          ...state,
          workersBoardFilter: hitFilter.boardId,
          selectedWorkerIndex: 0,
          activityLogScroll: 0,
          expandedActivityIndex: null,
          statusMessage: nextBoard
            ? `Workers filter: ${nextBoard.key} (${nextBoard.name})`
            : 'Workers filter: All boards',
        },
        action: { type: 'none' },
        handled: true,
      }
    }
  }

  // Pane row hit-testing
  const hitPane = layout.panes.find((pane) => rectContains(pane.rect, event.x, event.y))
  if (!hitPane) {
    return unhandled()
  }

  const isDoubleClick = (event.clickCount ?? 1) >= 2

  if (hitPane.kind === 'board_list' && hitPane.rows) {
    const row = hitPane.rows.find((r) => r.y === event.y)
    if (!row) {
      return unhandled()
    }
    const alreadySelected = row.index === state.selectedTaskIndex
    const selectedState = clampTaskNavigation(state, row.index)
    if (alreadySelected || isDoubleClick) {
      const activated = handleCockpitKey(selectedState, '\r', { hitMap: layout })
      return { ...activated, handled: true }
    }
    return { state: selectedState, action: { type: 'none' }, handled: true }
  }

  if (hitPane.kind === 'docs_tree' && hitPane.rows) {
    const row = hitPane.rows.find((r) => r.y === event.y)
    if (!row) {
      return unhandled()
    }
    const isSearch = state.docs.searchResults !== null
    const alreadySelected = isSearch
      ? row.index === state.docs.selectedSearchIndex
      : row.index === state.docs.selectedPageIndex
    if (!alreadySelected && !isDoubleClick) {
      const selected = selectDocsIndex(state, row.index)
      return { ...selected, handled: true }
    }

    const selected = selectDocsIndex(state, row.index)
    if (!isSearch) {
      const node = getSelectedDocNode(selected.state.docs)
      if (node && node.hasChildren) {
        const nextCollapsed = node.collapsed
          ? selected.state.docs.collapsedIds.filter((id) => id !== node.page.id)
          : [...selected.state.docs.collapsedIds, node.page.id]
        return {
          state: {
            ...selected.state,
            docs: { ...selected.state.docs, collapsedIds: nextCollapsed },
          },
          action: selected.action,
          handled: true,
        }
      }
    }

    const activated = handleCockpitKey(selected.state, '\r', { hitMap: layout })
    return {
      state: activated.state,
      action: activated.action.type !== 'none' ? activated.action : selected.action,
      handled: true,
    }
  }

  if (hitPane.kind === 'calendar_agenda' && hitPane.rows) {
    const row = hitPane.rows.find((r) => r.y === event.y)
    if (!row) {
      return unhandled()
    }
    const alreadySelected = row.index === state.calendar.selectedItemIndex
    const selectedState = selectCalendarIndex(state, row.index)
    if (alreadySelected || isDoubleClick) {
      const activated = handleCockpitKey(selectedState, '\r', { hitMap: layout })
      return { ...activated, handled: true }
    }
    return { state: selectedState, action: { type: 'none' }, handled: true }
  }

  if (hitPane.kind === 'calendar_detail' && hitPane.rows) {
    const row = hitPane.rows.find((r) => r.y === event.y)
    if (!row) {
      return { state, action: { type: 'none' }, handled: false }
    }
    const jumped = jumpToCalendarLink(state, row.index)
    return { ...jumped, handled: true }
  }

  if (hitPane.kind === 'workers_list' && hitPane.workerRows) {
    const row = hitPane.workerRows.find((r) => r.y === event.y)
    if (!row) {
      return unhandled()
    }
    // Single tap on [u] resume affordance immediately resumes that paused (board, role)
    if (
      row.kind === 'paused' &&
      row.role &&
      row.resumeRect &&
      rectContains(row.resumeRect, event.x, event.y)
    ) {
      const selectedState = clampWorkerSelection(state, row.index)
      const label =
        isMultiBoardWorkersFleet(state) && row.boardKey ? `${row.boardKey} · ${row.role}` : row.role
      return {
        state: {
          ...selectedState,
          statusMessage: `Resuming role "${label}"…`,
        },
        action: {
          type: 'resume_role',
          role: row.role,
          ...(row.boardId ? { boardId: row.boardId } : {}),
          ...(row.boardKey ? { boardKey: row.boardKey } : {}),
        },
        handled: true,
      }
    }
    const alreadySelected = row.index === state.selectedWorkerIndex
    const selectedState = clampWorkerSelection(state, row.index)
    if (alreadySelected || isDoubleClick) {
      const activated = handleCockpitKey(selectedState, '\r', { hitMap: layout })
      return { ...activated, handled: true }
    }
    return { state: selectedState, action: { type: 'none' }, handled: true }
  }

  if (hitPane.kind === 'workers_log' && !state.activeWorkerLog && hitPane.rows) {
    const row = hitPane.rows.find((r) => r.y === event.y)
    if (!row) {
      return unhandled()
    }
    const nextExpanded = state.expandedActivityIndex === row.index ? null : row.index
    return {
      state: {
        ...state,
        expandedActivityIndex: nextExpanded,
        statusMessage:
          nextExpanded !== null
            ? 'Expanded activity entry (J/K prev/next · e/Esc collapse).'
            : 'Collapsed activity entry.',
      },
      action: { type: 'none' },
      handled: true,
    }
  }

  return unhandled()
}
