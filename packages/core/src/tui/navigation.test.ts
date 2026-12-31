import { describe, expect, it } from 'vitest'
import type { BoardSnapshot } from '../mcp-client'
import {
  clampActivityScroll,
  clampScrollOffset,
  clampTaskNavigation,
  clampWorkerSelection,
  getPaneMaxScrollOffset,
  handleBoardSwitcherKey,
  openBoardSwitcher,
  resolveBoardListPaginationAction,
  resolveCalendarPaginationAction,
  resolveDetailScrollPaginationAction,
  resolveDocsSearchPaginationAction,
  resolveNextCompletedStageForAll,
  resolveSwitchTabAction,
  stepScrollOffset,
  switchTab,
  switchWorkspaceView,
  toggleIncludeDoneInAll,
} from './navigation'
import { createInitialCockpitState } from './state'

function makeSnapshot(): BoardSnapshot {
  return {
    board: {
      id: 'b1',
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer'],
      stage_order: ['Ready', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        Done: { kind: 'completed', role: null },
      },
      archived: false,
    },
    tasks: Array.from({ length: 8 }, (_, i) => ({
      id: `t${String(i + 1)}`,
      key: `ENG-${String(i + 1)}`,
      title: `Task ${String(i + 1)}`,
      status: 'Ready',
      role: 'developer',
      assignee_kind: 'role' as const,
      leased: false,
      claimable: true,
      blockers: [],
      prerequisites: [],
    })),
  }
}

describe('tui/navigation', () => {
  it('clamps scroll offsets, task navigation, worker selection, and activity scroll', () => {
    expect(clampScrollOffset(-5, 10)).toBe(0)
    expect(clampScrollOffset(15, 10)).toBe(10)
    expect(stepScrollOffset(3, 4, 5)).toBe(5)
    expect(
      getPaneMaxScrollOffset(
        {
          width: 80,
          height: 24,
          viewTabs: [],
          stageTabs: [],
          panes: [
            {
              kind: 'board_detail',
              rect: { x: 0, y: 0, width: 40, height: 10 },
              maxScrollOffset: 12,
            },
          ],
        },
        'board_detail',
      ),
    ).toBe(12)

    const base = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
    })
    expect(clampTaskNavigation(base, 100).selectedTaskIndex).toBe(7)
    expect(clampWorkerSelection(base, 5).selectedWorkerIndex).toBe(0)
    expect(clampActivityScroll(base, 5).activityLogScroll).toBe(0)
  })

  it('handles board switcher open/selection, tab switches, Done toggle, and pagination triggers', () => {
    const base = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
      boards: [
        { id: 'b1', name: 'Engineering', key: 'ENG', runnerWatched: true },
        { id: 'b2', name: 'Content', key: 'CNT', runnerWatched: false },
      ],
    })

    const opened = openBoardSwitcher(base)
    expect(opened.state.boardSwitcher?.selectedIndex).toBe(0)
    const moved = handleBoardSwitcherKey(opened.state, 'j')
    expect(moved.state.boardSwitcher?.selectedIndex).toBe(1)
    const confirmed = handleBoardSwitcherKey(moved.state, '\r')
    expect(confirmed.action).toEqual({ type: 'switch_board', boardId: 'b2' })

    const doneTab = switchTab(base, 2)
    expect(resolveSwitchTabAction(doneTab)).toEqual({ type: 'load_stage_page', stage: 'Done' })
    expect(resolveNextCompletedStageForAll(base)).toEqual({
      type: 'load_stage_page',
      stage: 'Done',
    })
    const toggledDone = toggleIncludeDoneInAll(base)
    expect(toggledDone.state.includeDoneInAll).toBe(true)
    expect(toggledDone.action).toEqual({ type: 'load_stage_page', stage: 'Done' })

    const nearEnd = {
      ...base,
      selectedColumnIndex: 2,
      selectedTaskIndex: 0,
      stagePagination: {
        Done: { loaded: true, loading: false, loadingMore: false, nextCursor: 'c2', error: null },
      },
    }
    expect(resolveBoardListPaginationAction(nearEnd, true)).toEqual({
      type: 'load_stage_page',
      stage: 'Done',
      cursor: 'c2',
    })

    const detailNearEnd = {
      ...base,
      showDetail: true,
      detailScrollOffset: 10,
      taskHistory: {
        t1: {
          taskId: 't1',
          items: [],
          nextCursor: 'h2',
          loaded: true,
          loading: false,
          loadingMore: false,
          error: null,
        },
      },
    }
    expect(resolveDetailScrollPaginationAction(detailNearEnd, 10, true)).toEqual({
      type: 'load_task_history',
      taskId: 't1',
      cursor: 'h2',
    })

    const docsSearch = {
      ...base,
      docs: {
        ...base.docs,
        searchQuery: 'spec',
        searchResults: [{ id: 'd1', kind: 'document' as const, title: 'Spec', path: '/docs/d1' }],
        selectedIndex: 0,
        searchNextCursor: 'd2',
        searchLoading: false,
        searchLoadingMore: false,
      },
    }
    expect(resolveDocsSearchPaginationAction(docsSearch, true)).toEqual({
      type: 'load_more_docs_search',
      query: 'spec',
      cursor: 'd2',
    })

    const calState = {
      ...base,
      calendar: {
        ...base.calendar,
        selectedItemIndex: 1,
        nextCursor: 'e2',
        loading: false,
        loadingMore: false,
      },
    }
    expect(resolveCalendarPaginationAction(calState, 2, true)).toEqual({
      type: 'load_more_calendar',
      cursor: 'e2',
    })

    const switched = switchWorkspaceView(
      { ...base, activeView: 'docs', docs: { ...base.docs, searchActive: true } },
      'board',
    )
    expect(switched.activeView).toBe('board')
    expect(switched.docs.searchActive).toBe(false)
  })

  it('reloads unloaded completed stages when switching back to All with includeDoneInAll enabled and returns switch_view from board switcher on current board', () => {
    const multiCompletedSnapshot: BoardSnapshot = {
      board: {
        id: 'b1',
        name: 'Engineering',
        key: 'ENG',
        roles: ['developer'],
        stage_order: ['Ready', 'Done', 'Cancelled'],
        statuses: {
          Ready: { kind: 'claimable', role: null },
          Done: { kind: 'completed', role: null },
          Cancelled: { kind: 'completed', role: null },
        },
        archived: false,
      },
      tasks: makeSnapshot().tasks,
    }
    const base = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: multiCompletedSnapshot,
      boards: [
        { id: 'b1', name: 'Engineering', key: 'ENG', runnerWatched: true },
        { id: 'b2', name: 'Content', key: 'CNT', runnerWatched: false },
      ],
    })

    // On All with includeDoneInAll: false -> does not fetch completed stages
    expect(
      resolveSwitchTabAction({ ...base, selectedColumnIndex: 0, includeDoneInAll: false }),
    ).toEqual({ type: 'none' })

    // On All with includeDoneInAll: true and invalidated Done -> triggers load_stage_page for Done
    const backToAllInvalidated = switchTab(
      {
        ...base,
        selectedColumnIndex: 1,
        includeDoneInAll: true,
        stagePagination: {
          Done: {
            loaded: false,
            loading: false,
            loadingMore: false,
            nextCursor: null,
            error: null,
          },
        },
      },
      0,
    )
    expect(resolveSwitchTabAction(backToAllInvalidated)).toEqual({
      type: 'load_stage_page',
      stage: 'Done',
    })

    // When Done is already loaded on a multi-completed-stage board, loads the next unloaded completed stage
    const nextUnloadedCompleted = switchTab(
      {
        ...base,
        selectedColumnIndex: 1,
        includeDoneInAll: true,
        stagePagination: {
          Done: { loaded: true, loading: false, loadingMore: false, nextCursor: null, error: null },
          Cancelled: {
            loaded: false,
            loading: false,
            loadingMore: false,
            nextCursor: null,
            error: null,
          },
        },
      },
      0,
    )
    expect(resolveSwitchTabAction(nextUnloadedCompleted)).toEqual({
      type: 'load_stage_page',
      stage: 'Cancelled',
    })

    // When all completed stages are already loaded, switching back to All is a no-op
    const allLoaded = switchTab(
      {
        ...base,
        selectedColumnIndex: 1,
        includeDoneInAll: true,
        stagePagination: {
          Done: { loaded: true, loading: false, loadingMore: false, nextCursor: null, error: null },
          Cancelled: {
            loaded: true,
            loading: false,
            loadingMore: false,
            nextCursor: null,
            error: null,
          },
        },
      },
      0,
    )
    expect(resolveSwitchTabAction(allLoaded)).toEqual({ type: 'none' })

    // Selecting current board from board switcher while on a non-board view emits switch_view: board
    const fromWorkers = openBoardSwitcher({ ...base, activeView: 'workers' })
    const returnToBoard = handleBoardSwitcherKey(fromWorkers.state, '\r')
    expect(returnToBoard.state.activeView).toBe('board')
    expect(returnToBoard.action).toEqual({ type: 'switch_view', view: 'board' })

    // Selecting current board while already on board view stays a no-op
    const fromBoard = openBoardSwitcher(base)
    const stayOnBoard = handleBoardSwitcherKey(fromBoard.state, '\r')
    expect(stayOnBoard.action).toEqual({ type: 'none' })
  })
})
