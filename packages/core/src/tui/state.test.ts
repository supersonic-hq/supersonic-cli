import { describe, expect, it } from 'vitest'
import type { BoardSnapshot } from '../mcp-client'
import {
  createInitialCockpitState,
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
  getVisibleTasks,
  isCompletedStage,
  isHumanGatedTask,
  isWorkersTabActive,
  mergeBoardSnapshotPreservingCompleted,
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
})
