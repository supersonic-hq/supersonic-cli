import { DEFAULT_SERVER_URL, normalizeServerUrl } from '../config'
import type { BoardListener } from '../listeners'
import type { BoardSnapshot, BoardTaskSummary } from '../mcp-client'
import { mergeDedupeById } from '../rest-client'
import {
  createInitialCalendarState,
  createInitialDocsState,
  type CalendarViewState,
  type CockpitWorkspaceView,
  type DocsViewState,
} from '../tui-workspace'
import type { RunnerSetupState } from '../tui-runner-setup'
import { taskWebUrl } from '../web'
import type {
  CockpitBoardOption,
  CockpitRoleConcurrency,
  CockpitState,
  CockpitTab,
  CockpitTabsOptions,
  CockpitUpdateNotice,
  HumanGatedItem,
  PaginationCursorState,
} from './types'

export function taskDeepLinkUrl(
  serverUrl: string,
  projectId: string,
  _boardId: string,
  taskId: string,
): string {
  return taskWebUrl(serverUrl || DEFAULT_SERVER_URL, projectId, taskId)
}

export function isHumanGatedTask(task: BoardTaskSummary, snapshot: BoardSnapshot): boolean {
  if (task.assignee_kind === 'human') {
    return true
  }
  const stageMeta = snapshot.board.statuses[task.status]
  return stageMeta?.kind === 'human'
}

export function getHumanGatedTasks(state: CockpitState): HumanGatedItem[] {
  return state.snapshot.tasks
    .filter((task) => isHumanGatedTask(task, state.snapshot))
    .map((task) => ({
      task,
      deepLink: taskDeepLinkUrl(state.serverUrl, state.projectId, state.boardId, task.id),
    }))
}

export function getColumnTasks(snapshot: BoardSnapshot, stage: string): BoardTaskSummary[] {
  return snapshot.tasks.filter((task) => task.status === stage)
}

export function isCompletedStage(snapshot: BoardSnapshot, stage: string | null): boolean {
  if (!stage) {
    return false
  }
  return snapshot.board.statuses[stage]?.kind === 'completed'
}

export function getCompletedStages(snapshot: BoardSnapshot): string[] {
  return snapshot.board.stage_order.filter((stage) => isCompletedStage(snapshot, stage))
}

export function getStageDisplayCount(
  snapshot: BoardSnapshot,
  stage: string,
  stagePagination?: Record<string, PaginationCursorState>,
): number | null {
  const serverCount = snapshot.stage_counts?.[stage]
  if (serverCount !== undefined) {
    return serverCount
  }
  const loadedCount = getColumnTasks(snapshot, stage).length
  if (isCompletedStage(snapshot, stage)) {
    const pageState = stagePagination?.[stage]
    if (pageState?.loaded) {
      return pageState.total ?? loadedCount
    }
    if (loadedCount > 0) {
      return loadedCount
    }
    return null
  }
  return loadedCount
}

export function getActiveTasksTotalCount(snapshot: BoardSnapshot): number {
  if (snapshot.stage_counts !== undefined) {
    let total = 0
    for (const [stage, count] of Object.entries(snapshot.stage_counts)) {
      if (!isCompletedStage(snapshot, stage)) {
        total += count
      }
    }
    return total
  }
  return snapshot.tasks.filter((task) => !isCompletedStage(snapshot, task.status)).length
}

export function getCompletedTasksTotalCount(
  snapshot: BoardSnapshot,
  stagePagination?: Record<string, PaginationCursorState>,
): number | null {
  const completedStages = getCompletedStages(snapshot)
  if (completedStages.length === 0) {
    return 0
  }
  if (snapshot.stage_counts !== undefined) {
    let total = 0
    for (const stage of completedStages) {
      total += snapshot.stage_counts[stage] ?? 0
    }
    return total
  }
  let total = 0
  for (const stage of completedStages) {
    const stageCount = getStageDisplayCount(snapshot, stage, stagePagination)
    if (stageCount === null) {
      return null
    }
    total += stageCount
  }
  return total
}

export function getAllTabDisplayCount(
  snapshot: BoardSnapshot,
  includeDoneInAll: boolean,
  stagePagination?: Record<string, PaginationCursorState>,
): number {
  const activeTotal = getActiveTasksTotalCount(snapshot)
  if (!includeDoneInAll) {
    return activeTotal
  }
  if (snapshot.stage_counts !== undefined) {
    let total = 0
    for (const count of Object.values(snapshot.stage_counts)) {
      total += count
    }
    return total
  }
  let completedTotal = 0
  for (const stage of getCompletedStages(snapshot)) {
    completedTotal += getStageDisplayCount(snapshot, stage, stagePagination) ?? 0
  }
  return activeTotal + completedTotal
}

export function getActiveBoardStage(state: CockpitState): string | null {
  const tabs = getCockpitTabs(state.snapshot, state.workers.length, {
    includeDoneInAll: state.includeDoneInAll,
    ...(state.stagePagination ? { stagePagination: state.stagePagination } : {}),
  })
  const clampedCol = Math.max(0, Math.min(tabs.length - 1, state.selectedColumnIndex))
  const activeTab = tabs[clampedCol]
  if (!activeTab || activeTab.kind !== 'stage') {
    return null
  }
  return activeTab.stage
}

export function mergeBoardSnapshotPreservingCompleted(
  state: CockpitState,
  incoming: BoardSnapshot,
): CockpitState {
  const incomingIds = new Set(incoming.tasks.map((task) => task.id))
  const preservedCompleted = state.snapshot.tasks.filter(
    (task) => !incomingIds.has(task.id) && isCompletedStage(incoming, task.status),
  )
  const mergedTasks = mergeDedupeById(incoming.tasks, preservedCompleted)
  const nextStageCounts = incoming.stage_counts ?? state.snapshot.stage_counts
  return updateCockpitSnapshot(state, {
    board: incoming.board,
    tasks: mergedTasks,
    ...(nextStageCounts !== undefined ? { stage_counts: nextStageCounts } : {}),
  })
}

export function getCockpitTabs(
  snapshot: BoardSnapshot,
  _workerCount = 0,
  options?: CockpitTabsOptions,
): CockpitTab[] {
  const includeDoneInAll = options?.includeDoneInAll ?? false
  const stagePagination = options?.stagePagination
  const tabs: CockpitTab[] = [
    {
      id: '__all__',
      label: 'All',
      stage: null,
      kind: 'all',
      count: getAllTabDisplayCount(snapshot, includeDoneInAll, stagePagination),
    },
    ...snapshot.board.stage_order.map((stage) => ({
      id: stage,
      label: stage,
      stage,
      kind: 'stage' as const,
      count: getStageDisplayCount(snapshot, stage, stagePagination),
    })),
  ]
  return tabs
}

export function isWorkersTabActive(state: CockpitState): boolean {
  return state.activeView === 'workers'
}

export function getAllOrderedTasks(
  snapshot: BoardSnapshot,
  options?: { includeCompleted?: boolean },
): BoardTaskSummary[] {
  const includeCompleted = options?.includeCompleted ?? true
  const ordered: BoardTaskSummary[] = []
  const seen = new Set<string>()
  // Active (non-completed) stages first in stage_order
  for (const stage of snapshot.board.stage_order) {
    if (isCompletedStage(snapshot, stage)) {
      continue
    }
    for (const task of snapshot.tasks) {
      if (task.status === stage && !seen.has(task.id)) {
        ordered.push(task)
        seen.add(task.id)
      }
    }
  }
  for (const task of snapshot.tasks) {
    if (!seen.has(task.id) && !isCompletedStage(snapshot, task.status)) {
      ordered.push(task)
      seen.add(task.id)
    }
  }
  if (!includeCompleted) {
    return ordered
  }
  // Completed stages after active stages in stage_order
  for (const stage of snapshot.board.stage_order) {
    if (!isCompletedStage(snapshot, stage)) {
      continue
    }
    for (const task of snapshot.tasks) {
      if (task.status === stage && !seen.has(task.id)) {
        ordered.push(task)
        seen.add(task.id)
      }
    }
  }
  for (const task of snapshot.tasks) {
    if (!seen.has(task.id)) {
      ordered.push(task)
      seen.add(task.id)
    }
  }
  return ordered
}

export function getVisibleTasks(state: CockpitState): BoardTaskSummary[] {
  const tabs = getCockpitTabs(state.snapshot, state.workers.length, {
    includeDoneInAll: state.includeDoneInAll,
    ...(state.stagePagination ? { stagePagination: state.stagePagination } : {}),
  })
  const clampedCol = Math.max(0, Math.min(tabs.length - 1, state.selectedColumnIndex))
  const activeTab = tabs[clampedCol]
  if (!activeTab || activeTab.kind === 'workers') {
    return []
  }
  if (activeTab.kind === 'all' || activeTab.stage === null) {
    return getAllOrderedTasks(state.snapshot, { includeCompleted: state.includeDoneInAll })
  }
  return getColumnTasks(state.snapshot, activeTab.stage)
}

export function getSelectedTask(state: CockpitState): BoardTaskSummary | undefined {
  const tasks = getVisibleTasks(state)
  if (tasks.length === 0) {
    return undefined
  }
  const idx = Math.max(0, Math.min(tasks.length - 1, state.selectedTaskIndex))
  return tasks[idx]
}

export function updateCockpitSnapshot(state: CockpitState, snapshot: BoardSnapshot): CockpitState {
  const previousTaskId = getSelectedTask(state)?.id
  const tabs = getCockpitTabs(snapshot, state.workers.length)
  const nextCol = Math.max(0, Math.min(tabs.length - 1, state.selectedColumnIndex))
  const maxStageCol = snapshot.board.stage_order.length
  const nextLastStage = Math.max(0, Math.min(maxStageCol, state.lastStageColumnIndex))

  const nextBase: CockpitState = {
    ...state,
    snapshot,
    selectedColumnIndex: nextCol,
    lastStageColumnIndex: nextLastStage,
  }

  const visible = getVisibleTasks(nextBase)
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

  const nextSelectedTaskId = visible[nextTaskIndex]?.id
  const taskChanged = previousTaskId !== undefined && nextSelectedTaskId !== previousTaskId

  return {
    ...nextBase,
    selectedTaskIndex: nextTaskIndex,
    scrollOffset: Math.max(0, Math.min(state.scrollOffset, nextTaskIndex)),
    detailScrollOffset: taskChanged ? 0 : state.detailScrollOffset,
  }
}

export function createInitialCockpitState(params: {
  serverUrl?: string
  projectId: string
  boardId: string
  boards?: CockpitBoardOption[]
  projectTasks?: BoardTaskSummary[]
  snapshot: BoardSnapshot
  initialView?: CockpitWorkspaceView
  docs?: Partial<DocsViewState>
  calendar?: Partial<CalendarViewState>
  runnerConfigured?: boolean
  globalMaxConcurrency?: number | null
  roleSlots?: CockpitRoleConcurrency[]
  boardListeners?: BoardListener[]
  boardListenersByBoardId?: Record<string, BoardListener[]>
  localWorkerId?: string | null
  updateNotice?: CockpitUpdateNotice | null
  runnerSetup?: RunnerSetupState | null
}): CockpitState {
  return {
    serverUrl: normalizeServerUrl(params.serverUrl ?? DEFAULT_SERVER_URL),
    projectId: params.projectId,
    boardId: params.boardId,
    ...(params.boards ? { boards: params.boards } : {}),
    boardSwitcher: null,
    ...(params.projectTasks ? { projectTasks: params.projectTasks } : {}),
    activeView: params.initialView ?? 'board',
    snapshot: params.snapshot,
    includeDoneInAll: false,
    stagePagination: {},
    taskHistory: {},
    docs: createInitialDocsState(params.docs),
    calendar: createInitialCalendarState(params.calendar),
    selectedColumnIndex: 0,
    lastStageColumnIndex: params.snapshot.board.stage_order.length > 0 ? 1 : 0,
    selectedTaskIndex: 0,
    scrollOffset: 0,
    detailScrollOffset: 0,
    showDetail: false,
    showHelp: false,
    helpScrollOffset: 0,
    runnerEnabled: false,
    runnerConfigured: params.runnerConfigured ?? false,
    ...(params.globalMaxConcurrency !== undefined
      ? { globalMaxConcurrency: params.globalMaxConcurrency }
      : {}),
    workersBoardFilter: null,
    connectionMode: 'connecting',
    statusMessage: 'Ready · Press ? for keyboard shortcuts',
    ...(params.updateNotice !== undefined ? { updateNotice: params.updateNotice } : {}),
    workers: [],
    recentWorkers: [],
    pausedRoles: [],
    roleSlots: params.roleSlots ?? [],
    ...(params.boardListeners !== undefined ? { boardListeners: params.boardListeners } : {}),
    ...(params.boardListenersByBoardId !== undefined
      ? { boardListenersByBoardId: params.boardListenersByBoardId }
      : {}),
    ...(params.localWorkerId !== undefined ? { localWorkerId: params.localWorkerId } : {}),
    runnerActivity: [],
    selectedWorkerIndex: 0,
    activityLogScroll: 0,
    expandedActivityIndex: null,
    activeWorkerLog: null,
    confirmStopWorker: null,
    confirmTakeoverWorker: null,
    confirmTakeoverWarning: null,
    runnerSetup: params.runnerSetup ?? null,
  }
}

export function getCalendarTasks(state: CockpitState): BoardTaskSummary[] {
  const byId = new Map<string, BoardTaskSummary>()
  for (const task of state.projectTasks ?? []) {
    byId.set(task.id, task)
  }
  for (const task of state.snapshot.tasks) {
    byId.set(task.id, task.board_id ? task : { ...task, board_id: state.boardId })
  }
  return [...byId.values()]
}
