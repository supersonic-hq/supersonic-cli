import { describe, expect, it } from 'vitest'
import type { BoardSnapshot } from '../mcp-client'
import {
  createInitialCockpitState,
  detectStaleCompletedStages,
  extractAffectedStages,
  getActiveBoardStage,
  getActiveTasksTotalCount,
  getAllOrderedTasks,
  getAllTabDisplayCount,
  getCalendarTasks,
  getCockpitTabs,
  getColumnTasks,
  getCompletedStages,
  getCompletedTasksTotalCount,
  getHumanGatedTasks,
  getSelectedTask,
  getStageDisplayCount,
  getVisibleCompletedStages,
  getVisibleTasks,
  invalidateBackgroundStagePagination,
  invalidateStagePagination,
  isCompletedStage,
  isHumanGatedTask,
  isStagePageUnloaded,
  isWorkersTabActive,
  mergeBoardSnapshotPreservingCompleted,
  reconcileLiveBoardRefresh,
  selectAffectedCachedStages,
  taskDeepLinkUrl,
  updateCockpitSnapshot,
} from './state'

function makeSnapshot(): BoardSnapshot {
  return {
    board: {
      id: 'board-1',
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer', 'reviewer'],
      stage_order: ['Ready', 'In progress', 'Human', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        'In progress': { kind: 'working', role: null },
        Human: { kind: 'human', role: null },
        Done: { kind: 'completed', role: null },
      },
      archived: false,
    },
    tasks: [
      {
        id: 't1',
        key: 'ENG-1',
        title: 'Build feature',
        status: 'Ready',
        role: 'developer',
        assignee_kind: 'role',
        leased: false,
        claimable: true,
        due_date: '2026-06-01',
        blockers: [],
        prerequisites: [],
      },
      {
        id: 't2',
        key: 'ENG-2',
        title: 'Approve release',
        status: 'Human',
        role: null,
        assignee_kind: 'human',
        leased: false,
        claimable: false,
        blockers: [],
        prerequisites: [],
      },
      {
        id: 't3',
        key: 'ENG-3',
        title: 'Shipped task',
        status: 'Done',
        role: 'developer',
        assignee_kind: 'role',
        leased: false,
        claimable: false,
        blockers: [],
        prerequisites: [],
      },
    ],
    stage_counts: { Ready: 1, 'In progress': 0, Human: 1, Done: 4 },
  }
}

describe('tui/state', () => {
  it('computes tabs, stage counts, completed separation, and human-gated items', () => {
    const snapshot = makeSnapshot()
    const state = createInitialCockpitState({
      projectId: 'proj-1',
      boardId: 'board-1',
      snapshot,
      serverUrl: 'https://gosupersonic.sh',
    })

    expect(isWorkersTabActive(state)).toBe(false)
    expect(isCompletedStage(snapshot, 'Done')).toBe(true)
    expect(getCompletedStages(snapshot)).toEqual(['Done'])
    expect(getStageDisplayCount(snapshot, 'Done')).toBe(4)
    expect(getActiveTasksTotalCount(snapshot)).toBe(2)
    expect(getCompletedTasksTotalCount(snapshot)).toBe(4)
    expect(getAllTabDisplayCount(snapshot, false)).toBe(2)
    expect(getAllTabDisplayCount(snapshot, true)).toBe(6)
    expect(getActiveBoardStage(state)).toBeNull()
    expect(getColumnTasks(snapshot, 'Ready')).toHaveLength(1)

    const tabs = getCockpitTabs(snapshot, 0)
    expect(tabs.map((t) => t.id)).toEqual(['__all__', 'Ready', 'In progress', 'Human', 'Done'])
    expect(isHumanGatedTask(snapshot.tasks[1]!, snapshot)).toBe(true)
    expect(getHumanGatedTasks(state)).toHaveLength(1)
    expect(taskDeepLinkUrl('https://gosupersonic.sh', 'proj-1', 'board-1', 't2')).toBe(
      'https://gosupersonic.sh/projects/proj-1/tasks/t2',
    )
    expect(getAllOrderedTasks(snapshot, { includeCompleted: false }).map((t) => t.id)).toEqual([
      't1',
      't2',
    ])
    expect(getVisibleTasks(state).map((t) => t.id)).toEqual(['t1', 't2'])
    expect(getSelectedTask(state)?.id).toBe('t1')
    expect(getCalendarTasks(state).map((t) => t.id)).toEqual(['t1', 't2', 't3'])
  })

  it('preserves selected task identity across snapshot updates and preserves completed tasks on merge', () => {
    const snapshot = makeSnapshot()
    const twoReady: BoardSnapshot = {
      ...snapshot,
      tasks: [
        snapshot.tasks[0]!,
        { ...snapshot.tasks[0]!, id: 't1b', key: 'ENG-1B', title: 'Second ready' },
        snapshot.tasks[2]!,
      ],
    }
    const state = createInitialCockpitState({
      projectId: 'proj-1',
      boardId: 'board-1',
      snapshot: twoReady,
    })
    const selectedSecond = { ...state, selectedTaskIndex: 1 }
    const reordered: BoardSnapshot = {
      ...twoReady,
      tasks: [twoReady.tasks[1]!, twoReady.tasks[0]!],
    }
    const updated = updateCockpitSnapshot(selectedSecond, reordered)
    expect(updated.selectedTaskIndex).toBe(0)
    expect(getSelectedTask(updated)?.id).toBe('t1b')

    const merged = mergeBoardSnapshotPreservingCompleted(state, reordered)
    expect(merged.snapshot.tasks.map((t) => t.id)).toContain('t3')
  })

  it('extracts affected_stages and detects stale completed stages on count diffs, affected_stages, wildcards, and resyncs', () => {
    expect(extractAffectedStages(undefined)).toEqual([])
    expect(extractAffectedStages({ affected_stages: 'Done' })).toEqual([])
    expect(
      extractAffectedStages({ affected_stages: ['Ready', '', 42, 'Done', 'Ready', '*'] }),
    ).toEqual(['Ready', 'Done', '*'])

    const prev = makeSnapshot()
    const unchangedActiveUpdate: BoardSnapshot = {
      ...prev,
      tasks: prev.tasks.filter((t) => t.status !== 'Done'),
      stage_counts: { Ready: 2, 'In progress': 0, Human: 1, Done: 4 },
    }
    expect(
      detectStaleCompletedStages(prev, unchangedActiveUpdate, {
        affectedStages: ['Ready'],
      }),
    ).toEqual([])

    const doneCountIncreased: BoardSnapshot = {
      ...unchangedActiveUpdate,
      stage_counts: { Ready: 1, 'In progress': 0, Human: 1, Done: 22 },
    }
    expect(detectStaleCompletedStages(prev, doneCountIncreased)).toEqual(['Done'])

    // Omitted zero-count key in stage_counts is treated as 0
    const doneDroppedToOmittedZero: BoardSnapshot = {
      ...unchangedActiveUpdate,
      stage_counts: { Ready: 1, 'In progress': 0, Human: 1 },
    }
    expect(detectStaleCompletedStages(prev, doneDroppedToOmittedZero)).toEqual(['Done'])

    // In-place edit inside Done with unchanged total count still detected via affectedStages
    expect(
      detectStaleCompletedStages(prev, unchangedActiveUpdate, {
        affectedStages: ['Done'],
      }),
    ).toEqual(['Done'])

    // Wildcard affected_stages or fullResync invalidates all completed stages
    expect(
      detectStaleCompletedStages(prev, unchangedActiveUpdate, {
        affectedStages: ['*'],
      }),
    ).toEqual(['Done'])
    expect(
      detectStaleCompletedStages(prev, unchangedActiveUpdate, {
        fullResync: true,
      }),
    ).toEqual(['Done'])

    // Prev snapshot without stage_counts detects mismatch against loaded pagination total
    const prevNoCounts: BoardSnapshot = { board: prev.board, tasks: prev.tasks }
    expect(
      detectStaleCompletedStages(prevNoCounts, doneCountIncreased, {
        stagePagination: {
          Done: {
            loaded: true,
            loading: false,
            loadingMore: false,
            nextCursor: null,
            error: null,
            total: 9,
          },
        },
      }),
    ).toEqual(['Done'])
    expect(
      detectStaleCompletedStages(prevNoCounts, unchangedActiveUpdate, {
        stagePagination: {
          Done: {
            loaded: true,
            loading: false,
            loadingMore: false,
            nextCursor: null,
            error: null,
            total: 4,
          },
        },
      }),
    ).toEqual([])
  })

  it('reconciles visible vs hidden completed stages and background board pagination invalidation', () => {
    const snapshot = makeSnapshot()
    const baseState = createInitialCockpitState({
      projectId: 'proj-1',
      boardId: 'board-1',
      snapshot,
      serverUrl: 'https://gosupersonic.sh',
    })
    const loadedPagination = {
      Done: {
        loaded: true,
        loading: false,
        loadingMore: false,
        nextCursor: 'cursor-2',
        error: null,
        total: 4,
      },
    }

    // Active Done tab (index 4: All, Ready, In progress, Human, Done) -> visible
    const onDoneTab = {
      ...baseState,
      selectedColumnIndex: 4,
      stagePagination: loadedPagination,
    }
    expect(getVisibleCompletedStages(onDoneTab)).toEqual(['Done'])
    expect(getVisibleCompletedStages({ ...onDoneTab, activeView: 'workers' })).toEqual([])

    const incoming22: BoardSnapshot = {
      board: snapshot.board,
      tasks: snapshot.tasks.filter((t) => t.status !== 'Done'),
      stage_counts: { Ready: 1, 'In progress': 0, Human: 1, Done: 22 },
    }

    const visibleRes = reconcileLiveBoardRefresh(onDoneTab, incoming22)
    expect(visibleRes.staleStages).toEqual(['Done'])
    expect(visibleRes.stagesToRefresh).toEqual(['Done'])
    expect(visibleRes.state.snapshot.stage_counts?.['Done']).toBe(22)
    expect(visibleRes.state.stagePagination?.['Done']).toEqual({
      loaded: false,
      loading: false,
      loadingMore: false,
      nextCursor: null,
      error: null,
    })

    // Hidden Done tab (user on Ready tab, index 1) -> invalidated, no immediate refresh
    const onReadyTab = {
      ...baseState,
      selectedColumnIndex: 1,
      stagePagination: loadedPagination,
    }
    expect(getVisibleCompletedStages(onReadyTab)).toEqual([])
    const hiddenRes = reconcileLiveBoardRefresh(onReadyTab, incoming22)
    expect(hiddenRes.staleStages).toEqual(['Done'])
    expect(hiddenRes.stagesToRefresh).toEqual([])
    expect(hiddenRes.state.stagePagination?.['Done']?.loaded).toBe(false)
    expect(hiddenRes.state.stagePagination?.['Done']?.nextCursor).toBeNull()

    // All tab with includeDoneInAll: true -> refreshes; false -> invalidates only
    const allWithDone = {
      ...baseState,
      selectedColumnIndex: 0,
      includeDoneInAll: true,
      stagePagination: loadedPagination,
    }
    expect(getVisibleCompletedStages(allWithDone)).toEqual(['Done'])
    expect(reconcileLiveBoardRefresh(allWithDone, incoming22).stagesToRefresh).toEqual(['Done'])

    const allWithoutDone = { ...allWithDone, includeDoneInAll: false }
    expect(getVisibleCompletedStages(allWithoutDone)).toEqual([])
    const allHiddenRes = reconcileLiveBoardRefresh(allWithoutDone, incoming22)
    expect(allHiddenRes.stagesToRefresh).toEqual([])
    expect(allHiddenRes.state.stagePagination?.['Done']?.loaded).toBe(false)

    // Unrelated active-stage update -> preserves stagePagination reference untouched
    const incomingSameDone: BoardSnapshot = {
      board: snapshot.board,
      tasks: snapshot.tasks.filter((t) => t.status !== 'Done'),
      stage_counts: { Ready: 2, 'In progress': 0, Human: 1, Done: 4 },
    }
    const unrelatedRes = reconcileLiveBoardRefresh(onDoneTab, incomingSameDone, {
      affectedStages: ['Ready'],
    })
    expect(unrelatedRes.staleStages).toEqual([])
    expect(unrelatedRes.stagesToRefresh).toEqual([])
    expect(unrelatedRes.state.stagePagination).toBe(loadedPagination)

    // invalidateStagePagination & invalidateBackgroundStagePagination helpers
    expect(invalidateStagePagination(loadedPagination, [])).toBe(loadedPagination)
    expect(
      invalidateBackgroundStagePagination(loadedPagination, { affectedStages: ['Ready'] }),
    ).toBe(loadedPagination)
    const bgInvalidated = invalidateBackgroundStagePagination(loadedPagination, {
      affectedStages: ['Done'],
    })
    expect(bgInvalidated?.['Done']?.loaded).toBe(false)
    expect(bgInvalidated?.['Done']?.nextCursor).toBeNull()
    const bgWildcard = invalidateBackgroundStagePagination(loadedPagination, {
      affectedStages: ['*'],
    })
    expect(bgWildcard?.['Done']?.loaded).toBe(false)
    const bgResync = invalidateBackgroundStagePagination(loadedPagination, { fullResync: true })
    expect(bgResync?.['Done']?.loaded).toBe(false)

    // selectAffectedCachedStages & isStagePageUnloaded helpers
    expect(selectAffectedCachedStages(undefined, { fullResync: true })).toEqual([])
    expect(selectAffectedCachedStages({}, { fullResync: true })).toEqual([])
    expect(selectAffectedCachedStages(loadedPagination, { affectedStages: ['Ready'] })).toEqual([])
    expect(selectAffectedCachedStages(loadedPagination, { affectedStages: ['Done'] })).toEqual([
      'Done',
    ])
    expect(selectAffectedCachedStages(loadedPagination, { affectedStages: ['*'] })).toEqual([
      'Done',
    ])
    expect(selectAffectedCachedStages(loadedPagination, { fullResync: true })).toEqual(['Done'])
    expect(isStagePageUnloaded(undefined)).toBe(true)
    expect(isStagePageUnloaded(loadedPagination.Done)).toBe(false)
    expect(
      isStagePageUnloaded({
        loaded: false,
        loading: true,
        loadingMore: false,
        nextCursor: null,
        error: null,
      }),
    ).toBe(false)
    expect(
      isStagePageUnloaded({
        loaded: false,
        loading: false,
        loadingMore: false,
        nextCursor: null,
        error: null,
      }),
    ).toBe(true)
  })
})
