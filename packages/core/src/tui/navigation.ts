import type { CockpitWorkspaceView } from '../tui-workspace'
import {
  getActiveBoardStage,
  getCockpitTabs,
  getCompletedStages,
  getSelectedTask,
  getVisibleCompletedStages,
  getVisibleTasks,
  isCompletedStage,
  isStagePageUnloaded,
} from './state'
import {
  INFINITE_SCROLL_THRESHOLD,
  type CockpitAction,
  type CockpitBoardOption,
  type CockpitLayoutHitMap,
  type CockpitScrollPaneHitTarget,
  type CockpitState,
} from './types'
import { getFilteredWorkersViewData } from './workers-state'

export function getPaneMaxScrollOffset(
  hitMap: CockpitLayoutHitMap | null | undefined,
  kind: CockpitScrollPaneHitTarget['kind'],
): number | undefined {
  if (!hitMap) {
    return undefined
  }
  if (kind === 'help_content' && hitMap.helpMaxScrollOffset !== undefined) {
    return hitMap.helpMaxScrollOffset
  }
  const pane = hitMap.panes.find((p) => p.kind === kind)
  return pane?.maxScrollOffset
}

export function clampScrollOffset(next: number, maxScrollOffset: number | undefined): number {
  const floored = Math.max(0, Math.floor(next))
  if (maxScrollOffset === undefined) {
    return floored
  }
  return Math.min(Math.max(0, maxScrollOffset), floored)
}

export function stepScrollOffset(
  current: number,
  delta: number,
  maxScrollOffset: number | undefined,
): number {
  const base = clampScrollOffset(current, maxScrollOffset)
  return clampScrollOffset(base + delta, maxScrollOffset)
}

export function clampTaskNavigation(state: CockpitState, nextIdx: number): CockpitState {
  const count = getVisibleTasks(state).length
  const bounded = Math.max(0, Math.min(Math.max(0, count - 1), nextIdx))
  return {
    ...state,
    selectedTaskIndex: bounded,
    detailScrollOffset: bounded !== state.selectedTaskIndex ? 0 : state.detailScrollOffset,
  }
}

export function openBoardSwitcher(state: CockpitState): {
  state: CockpitState
  action: CockpitAction
} {
  const boards = state.boards ?? []
  if (boards.length <= 1) {
    return {
      state: {
        ...state,
        statusMessage: `Only one active board in this project (${state.snapshot.board.key}).`,
      },
      action: { type: 'none' },
    }
  }
  const currentIdx = Math.max(
    0,
    boards.findIndex((b) => b.id === state.boardId),
  )
  return {
    state: {
      ...state,
      boardSwitcher: {
        selectedIndex: currentIdx,
        scrollOffset: 0,
      },
      statusMessage: 'Select a board (↑/↓ move · Enter switch · Esc cancel)',
    },
    action: { type: 'refresh_board_summaries' },
  }
}

export function handleBoardSwitcherKey(
  state: CockpitState,
  key: string,
): { state: CockpitState; action: CockpitAction } {
  const switcher = state.boardSwitcher
  const boards = state.boards ?? []
  if (!switcher || boards.length === 0) {
    return { state: { ...state, boardSwitcher: null }, action: { type: 'none' } }
  }

  if (key === '\u001b' || key === 'b') {
    return {
      state: {
        ...state,
        boardSwitcher: null,
        statusMessage: 'Closed board switcher.',
      },
      action: { type: 'none' },
    }
  }

  if (key === 'j' || key === '\u001b[B' || key === '\u001bOB') {
    const nextIdx = Math.min(boards.length - 1, switcher.selectedIndex + 1)
    return {
      state: { ...state, boardSwitcher: { ...switcher, selectedIndex: nextIdx } },
      action: { type: 'none' },
    }
  }

  if (key === 'k' || key === '\u001b[A' || key === '\u001bOA') {
    const nextIdx = Math.max(0, switcher.selectedIndex - 1)
    return {
      state: { ...state, boardSwitcher: { ...switcher, selectedIndex: nextIdx } },
      action: { type: 'none' },
    }
  }

  if (key === 'g' || key === '\u001b[H' || key === '\u001bOH' || key === '\u001b[1~') {
    return {
      state: { ...state, boardSwitcher: { ...switcher, selectedIndex: 0 } },
      action: { type: 'none' },
    }
  }

  if (key === 'G' || key === '\u001b[F' || key === '\u001bOF' || key === '\u001b[4~') {
    return {
      state: {
        ...state,
        boardSwitcher: { ...switcher, selectedIndex: Math.max(0, boards.length - 1) },
      },
      action: { type: 'none' },
    }
  }

  if (key === '\r' || key === '\n' || key === ' ') {
    const chosen = boards[Math.max(0, Math.min(boards.length - 1, switcher.selectedIndex))]
    return selectBoardFromSwitcher(state, chosen)
  }

  return { state, action: { type: 'none' } }
}

export function selectBoardFromSwitcher(
  state: CockpitState,
  chosen: CockpitBoardOption | undefined,
): { state: CockpitState; action: CockpitAction } {
  if (!chosen) {
    return { state: { ...state, boardSwitcher: null }, action: { type: 'none' } }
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
        state.activeView !== 'board' ? { type: 'switch_view', view: 'board' } : { type: 'none' },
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
  }
}

export function clampWorkerSelection(state: CockpitState, nextIdx: number): CockpitState {
  const filtered = getFilteredWorkersViewData(state)
  const totalSelectable =
    filtered.workers.length + filtered.pausedRoles.length + filtered.recentEntries.length
  const bounded = Math.max(0, Math.min(Math.max(0, totalSelectable - 1), nextIdx))
  return {
    ...state,
    selectedWorkerIndex: bounded,
  }
}

export function clampActivityScroll(
  state: CockpitState,
  delta: number,
  maxScrollOffset?: number,
): CockpitState {
  if (state.activeWorkerLog) {
    const fallbackMax = Math.max(
      0,
      (state.activeWorkerLog.renderedLineCount ?? state.activeWorkerLog.lines.length) - 1,
    )
    const maxScroll = maxScrollOffset !== undefined ? Math.max(0, maxScrollOffset) : fallbackMax
    const nextScroll = Math.max(0, Math.min(maxScroll, state.activeWorkerLog.scroll + delta))
    return {
      ...state,
      activeWorkerLog: {
        ...state.activeWorkerLog,
        scroll: nextScroll,
        followBottom: nextScroll === 0,
      },
    }
  }
  const filteredActivity = getFilteredWorkersViewData(state).runnerActivity
  const maxScroll =
    maxScrollOffset !== undefined
      ? Math.max(0, maxScrollOffset)
      : Math.max(0, filteredActivity.length - 1)
  const nextScroll = Math.max(0, Math.min(maxScroll, state.activityLogScroll + delta))
  return {
    ...state,
    activityLogScroll: nextScroll,
  }
}

export function switchTab(state: CockpitState, nextCol: number): CockpitState {
  const tabs = getCockpitTabs(state.snapshot, state.workers.length)
  const clampedCol = Math.max(0, Math.min(tabs.length - 1, nextCol))
  const targetTab = tabs[clampedCol]
  const nextLastStage =
    targetTab && targetTab.kind === 'stage' ? clampedCol : state.lastStageColumnIndex
  return {
    ...state,
    selectedColumnIndex: clampedCol,
    lastStageColumnIndex: nextLastStage,
    selectedTaskIndex: 0,
    scrollOffset: 0,
    detailScrollOffset: 0,
  }
}

export function resolveSwitchTabAction(nextState: CockpitState): CockpitAction {
  for (const stage of getVisibleCompletedStages(nextState)) {
    if (isStagePageUnloaded(nextState.stagePagination?.[stage])) {
      return { type: 'load_stage_page', stage }
    }
  }
  return { type: 'none' }
}

export function resolveNextCompletedStageForAll(state: CockpitState): CockpitAction {
  for (const stage of getCompletedStages(state.snapshot)) {
    const pageState = state.stagePagination?.[stage]
    if (pageState?.nextCursor && !pageState.loading && !pageState.loadingMore) {
      return { type: 'load_stage_page', stage, cursor: pageState.nextCursor }
    }
    if (isStagePageUnloaded(pageState)) {
      return { type: 'load_stage_page', stage }
    }
  }
  return { type: 'none' }
}

export function toggleIncludeDoneInAll(state: CockpitState): {
  state: CockpitState
  action: CockpitAction
} {
  const previousTaskId = getSelectedTask(state)?.id
  const nextIncludeDone = !state.includeDoneInAll
  const toggledBase: CockpitState = {
    ...state,
    includeDoneInAll: nextIncludeDone,
  }
  const visible = getVisibleTasks(toggledBase)
  let nextTaskIndex = Math.max(
    0,
    Math.min(Math.max(0, visible.length - 1), state.selectedTaskIndex),
  )
  if (previousTaskId) {
    const foundIdx = visible.findIndex((task) => task.id === previousTaskId)
    if (foundIdx !== -1) {
      nextTaskIndex = foundIdx
    }
  }
  const taskChanged = previousTaskId !== undefined && visible[nextTaskIndex]?.id !== previousTaskId
  const nextState: CockpitState = {
    ...toggledBase,
    selectedTaskIndex: nextTaskIndex,
    scrollOffset: Math.max(0, Math.min(state.scrollOffset, nextTaskIndex)),
    detailScrollOffset: taskChanged ? 0 : state.detailScrollOffset,
  }

  if (nextIncludeDone) {
    const firstUnloaded = getCompletedStages(nextState.snapshot).find((stage) =>
      isStagePageUnloaded(nextState.stagePagination?.[stage]),
    )
    if (firstUnloaded) {
      return {
        state: {
          ...nextState,
          statusMessage: `Showing done tasks in All · loading ${firstUnloaded}…`,
        },
        action: { type: 'load_stage_page', stage: firstUnloaded },
      }
    }
    return {
      state: {
        ...nextState,
        statusMessage: 'Showing done tasks in All (press d to hide)',
      },
      action: { type: 'none' },
    }
  }

  return {
    state: {
      ...nextState,
      statusMessage: 'Hiding done tasks in All (press d to show)',
    },
    action: { type: 'none' },
  }
}

export function resolveBoardListPaginationAction(
  nextState: CockpitState,
  movedDown: boolean,
): CockpitAction {
  const activeStage = getActiveBoardStage(nextState)
  if (movedDown && activeStage && isCompletedStage(nextState.snapshot, activeStage)) {
    const pageState = nextState.stagePagination?.[activeStage]
    if (pageState && pageState.nextCursor && !pageState.loading && !pageState.loadingMore) {
      const tasks = getVisibleTasks(nextState)
      const remaining = tasks.length - 1 - nextState.selectedTaskIndex
      if (remaining <= INFINITE_SCROLL_THRESHOLD) {
        return { type: 'load_stage_page', stage: activeStage, cursor: pageState.nextCursor }
      }
    }
  } else if (
    movedDown &&
    !activeStage &&
    nextState.selectedColumnIndex === 0 &&
    nextState.includeDoneInAll
  ) {
    const tasks = getVisibleTasks(nextState)
    const remaining = tasks.length - 1 - nextState.selectedTaskIndex
    if (remaining <= INFINITE_SCROLL_THRESHOLD) {
      const nextCompletedAction = resolveNextCompletedStageForAll(nextState)
      if (nextCompletedAction.type !== 'none') {
        return nextCompletedAction
      }
    }
  }
  if (nextState.showDetail) {
    const selected = getSelectedTask(nextState)
    if (selected) {
      const history = nextState.taskHistory?.[selected.id]
      if (!history || (!history.loaded && !history.loading)) {
        return { type: 'load_task_history', taskId: selected.id }
      }
    }
  }
  return { type: 'none' }
}

export function resolveDetailScrollPaginationAction(
  nextState: CockpitState,
  maxScrollOffset: number | undefined,
  movedDown: boolean,
): CockpitAction {
  if (!movedDown || !nextState.showDetail) {
    return { type: 'none' }
  }
  const selected = getSelectedTask(nextState)
  if (!selected) {
    return { type: 'none' }
  }
  const history = nextState.taskHistory?.[selected.id]
  if (!history || !history.nextCursor || history.loading || history.loadingMore) {
    return { type: 'none' }
  }
  if (
    maxScrollOffset !== undefined &&
    maxScrollOffset - nextState.detailScrollOffset <= INFINITE_SCROLL_THRESHOLD
  ) {
    return { type: 'load_task_history', taskId: selected.id, cursor: history.nextCursor }
  }
  return { type: 'none' }
}

export function resolveDocsSearchPaginationAction(
  nextState: CockpitState,
  movedDown: boolean,
): CockpitAction | null {
  if (!movedDown) {
    return null
  }
  const docs = nextState.docs
  if (
    docs.searchResults === null ||
    !docs.searchNextCursor ||
    docs.searchLoading ||
    docs.searchLoadingMore
  ) {
    return null
  }
  const remaining = docs.searchResults.length - 1 - docs.selectedSearchIndex
  if (remaining <= INFINITE_SCROLL_THRESHOLD) {
    const query = docs.searchQuery.trim()
    if (query) {
      return { type: 'load_more_docs_search', query, cursor: docs.searchNextCursor }
    }
  }
  return null
}

export function resolveCalendarPaginationAction(
  nextState: CockpitState,
  itemCount: number,
  movedDown: boolean,
): CockpitAction {
  if (!movedDown) {
    return { type: 'none' }
  }
  const calendar = nextState.calendar
  if (!calendar.nextCursor || calendar.loading || calendar.loadingMore) {
    return { type: 'none' }
  }
  const remaining = itemCount - 1 - calendar.selectedItemIndex
  if (remaining <= INFINITE_SCROLL_THRESHOLD) {
    return { type: 'load_more_calendar', cursor: calendar.nextCursor }
  }
  return { type: 'none' }
}

export function switchWorkspaceView(
  state: CockpitState,
  nextView: CockpitWorkspaceView,
): CockpitState {
  if (state.docs.searchActive && nextView !== 'docs') {
    return {
      ...state,
      activeView: nextView,
      docs: { ...state.docs, searchActive: false },
    }
  }
  return { ...state, activeView: nextView }
}
