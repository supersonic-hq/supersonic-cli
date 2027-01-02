import { Key, matchesKey } from '@earendil-works/pi-tui'
import { handleRunnerSetupKey } from '../tui-runner-setup'
import type { CockpitWorkspaceView } from '../tui-workspace'
import { handleWorkersKey } from './keys-workers'
import { handleCalendarKey, handleDocsKey } from './keys-workspace'
import {
  clampTaskNavigation,
  getPaneMaxScrollOffset,
  handleBoardSwitcherKey,
  openBoardSwitcher,
  resolveBoardListPaginationAction,
  resolveDetailScrollPaginationAction,
  resolveSwitchTabAction,
  stepScrollOffset,
  switchTab,
  switchWorkspaceView,
  toggleIncludeDoneInAll,
} from './navigation'
import { HELP_ENTRIES } from './render-overlays'
import {
  getCockpitTabs,
  getHumanGatedTasks,
  getSelectedTask,
  getVisibleTasks,
  isHumanGatedTask,
  isWorkersTabActive,
  taskDeepLinkUrl,
} from './state'
import type { CockpitAction, CockpitState, HandleCockpitKeyOptions } from './types'

export function handleCockpitKey(
  state: CockpitState,
  key: string,
  options: HandleCockpitKeyOptions = {},
): { state: CockpitState; action: CockpitAction } {
  const tabs = getCockpitTabs(state.snapshot, state.workers.length)
  const tabCount = Math.max(1, tabs.length)
  const maxCol = tabCount - 1
  const pageSize = Math.max(1, options.pageSize ?? 8)
  const onWorkersTab = isWorkersTabActive(state)

  if (key === '\u0003' || matchesKey(key, Key.ctrl('c'))) {
    return {
      state: {
        ...state,
        confirmStopWorker: null,
        confirmTakeoverWorker: null,
        confirmTakeoverWarning: null,
      },
      action: { type: 'quit' },
    }
  }

  // Native in-TUI Runner Setup screen captures all input when open (unless Help is open)
  if (state.runnerSetup && !state.showHelp) {
    if (
      key === 'T' &&
      !state.runnerSetup.agentPicker &&
      !state.runnerSetup.modelPicker &&
      !state.runnerSetup.thinkingPicker &&
      !state.runnerSetup.confirmMissingBinaries
    ) {
      return { state, action: { type: 'toggle_theme' } }
    }
    const res = handleRunnerSetupKey(
      state.runnerSetup,
      key,
      options.width !== undefined ? { width: options.width } : undefined,
    )
    if (res.action.type === 'save') {
      return {
        state: { ...state, runnerSetup: res.state },
        action: { type: 'runner_setup_save', startRunner: res.action.startRunner },
      }
    }
    if (res.action.type === 'cancel') {
      return {
        state: {
          ...state,
          runnerSetup: null,
          activeView: res.state.returnView,
          statusMessage: 'Runner setup cancelled.',
        },
        action: { type: 'runner_setup_cancel' },
      }
    }
    return {
      state: { ...state, runnerSetup: res.state },
      action: { type: 'none' },
    }
  }

  // Native in-TUI Board Switcher popover captures navigation input when open (unless Help is open)
  if (state.boardSwitcher && !state.showHelp) {
    return handleBoardSwitcherKey(state, key)
  }

  // Inline y/N confirmation prompt for stopping a running headless worker and taking over interactively
  if (state.confirmTakeoverWorker && !state.showHelp) {
    const targetWorker = state.confirmTakeoverWorker
    if (key === 'y' || key === 'Y') {
      return {
        state: {
          ...state,
          confirmTakeoverWorker: null,
          confirmTakeoverWarning: null,
          statusMessage: `Stopping headless run and taking over ${targetWorker.taskKey}…`,
        },
        action: { type: 'takeover_worker', worker: targetWorker, stopRunning: true },
      }
    }
    return {
      state: {
        ...state,
        confirmTakeoverWorker: null,
        confirmTakeoverWarning: null,
        statusMessage: 'Cancelled takeover.',
      },
      action: { type: 'none' },
    }
  }

  // Inline y/N confirmation prompt for stopping a selected worker
  if (state.confirmStopWorker && !state.showHelp) {
    const targetWorker = state.confirmStopWorker
    if (key === 'y' || key === 'Y') {
      return {
        state: {
          ...state,
          confirmStopWorker: null,
          statusMessage: `Stopping worker ${targetWorker.taskKey} (${targetWorker.host}:${targetWorker.target})…`,
        },
        action: { type: 'stop_worker', worker: targetWorker },
      }
    }
    return {
      state: {
        ...state,
        confirmStopWorker: null,
        statusMessage: 'Cancelled worker stop.',
      },
      action: { type: 'none' },
    }
  }

  // When Docs search input is focused, route all keys directly to Docs input handler
  if (state.activeView === 'docs' && state.docs.searchActive && !state.showHelp) {
    return handleDocsKey(state, key, pageSize, options.hitMap)
  }

  if (key === 'q') {
    return { state, action: { type: 'quit' } }
  }

  if (key === '?') {
    return {
      state: { ...state, showHelp: !state.showHelp, helpScrollOffset: 0 },
      action: { type: 'none' },
    }
  }

  if (key === '\u001b') {
    if (state.showHelp) {
      return {
        state: { ...state, showHelp: false, helpScrollOffset: 0 },
        action: { type: 'none' },
      }
    }
    if (state.activeView === 'docs') {
      return handleDocsKey(state, key, pageSize, options.hitMap)
    }
    if (onWorkersTab && state.activeWorkerLog) {
      return {
        state: { ...state, activeWorkerLog: null, statusMessage: 'Closed worker output.' },
        action: { type: 'none' },
      }
    }
    if (onWorkersTab && state.expandedActivityIndex != null) {
      return {
        state: {
          ...state,
          expandedActivityIndex: null,
          statusMessage: 'Collapsed activity entry.',
        },
        action: { type: 'none' },
      }
    }
    if (state.activeView === 'board' && state.showDetail) {
      return {
        state: { ...state, showDetail: false },
        action: { type: 'none' },
      }
    }
    return { state, action: { type: 'none' } }
  }

  if (state.showHelp) {
    const halfPage = Math.max(1, Math.floor(pageSize / 2))
    const helpMaxScroll = getPaneMaxScrollOffset(options.hitMap, 'help_content')
    if (key === 'j' || key === '\u001b[B' || key === '\u001bOB') {
      return {
        state: {
          ...state,
          helpScrollOffset: stepScrollOffset(state.helpScrollOffset, 1, helpMaxScroll),
        },
        action: { type: 'none' },
      }
    }
    if (key === 'k' || key === '\u001b[A' || key === '\u001bOA') {
      return {
        state: {
          ...state,
          helpScrollOffset: stepScrollOffset(state.helpScrollOffset, -1, helpMaxScroll),
        },
        action: { type: 'none' },
      }
    }
    if (key === '\u001b[6~') {
      return {
        state: {
          ...state,
          helpScrollOffset: stepScrollOffset(state.helpScrollOffset, pageSize, helpMaxScroll),
        },
        action: { type: 'none' },
      }
    }
    if (key === '\u001b[5~') {
      return {
        state: {
          ...state,
          helpScrollOffset: stepScrollOffset(state.helpScrollOffset, -pageSize, helpMaxScroll),
        },
        action: { type: 'none' },
      }
    }
    if (key === '\u0004') {
      return {
        state: {
          ...state,
          helpScrollOffset: stepScrollOffset(state.helpScrollOffset, halfPage, helpMaxScroll),
        },
        action: { type: 'none' },
      }
    }
    if (key === '\u0015') {
      return {
        state: {
          ...state,
          helpScrollOffset: stepScrollOffset(state.helpScrollOffset, -halfPage, helpMaxScroll),
        },
        action: { type: 'none' },
      }
    }
    if (key === 'g' || key === '\u001b[H' || key === '\u001bOH' || key === '\u001b[1~') {
      return {
        state: { ...state, helpScrollOffset: 0 },
        action: { type: 'none' },
      }
    }
    if (key === 'G' || key === '\u001b[F' || key === '\u001bOF' || key === '\u001b[4~') {
      return {
        state: {
          ...state,
          helpScrollOffset:
            helpMaxScroll !== undefined ? Math.max(0, helpMaxScroll) : HELP_ENTRIES.length + 2,
        },
        action: { type: 'none' },
      }
    }
    return { state, action: { type: 'none' } }
  }

  // Primary two-level workspace switcher: 1 Board · 2 Docs · 3 Calendar · 4 Workers
  if (key === '1' || key === '2' || key === '3' || key === '4') {
    const viewMap: Record<string, CockpitWorkspaceView> = {
      '1': 'board',
      '2': 'docs',
      '3': 'calendar',
      '4': 'workers',
    }
    const nextView = viewMap[key]!
    return {
      state: switchWorkspaceView(state, nextView),
      action: { type: 'switch_view', view: nextView },
    }
  }

  // Global: Quick toggle Workers workspace ('w')
  if (key === 'w') {
    const nextView: CockpitWorkspaceView = state.activeView === 'workers' ? 'board' : 'workers'
    return {
      state: switchWorkspaceView(state, nextView),
      action: { type: 'switch_view', view: nextView },
    }
  }

  // Global: Open first human-gated task in browser ('O') regardless of current selection
  if (key === 'O') {
    const firstGated = getHumanGatedTasks(state)[0]
    if (!firstGated) {
      return {
        state: { ...state, statusMessage: 'No human-gated tasks require attention.' },
        action: { type: 'none' },
      }
    }
    return {
      state: {
        ...state,
        statusMessage: `Opening human gate ${firstGated.task.key}: ${firstGated.deepLink}`,
      },
      action: { type: 'open_link', url: firstGated.deepLink, task: firstGated.task },
    }
  }

  // Global: Refresh active view immediately
  if (key === 'r') {
    const label =
      state.activeView === 'docs'
        ? 'Refreshing documents…'
        : state.activeView === 'calendar'
          ? 'Refreshing calendar…'
          : 'Refreshing board…'
    return {
      state: { ...state, statusMessage: label },
      action: { type: 'refresh' },
    }
  }

  // Global: Toggle light/dark theme (`T` anywhere, or `t` outside Docs view where `t` toggles sidebar)
  if (key === 'T' || (key === 't' && state.activeView !== 'docs')) {
    return {
      state,
      action: { type: 'toggle_theme' },
    }
  }

  // Global: Immediate in-place reload or update-and-reload when an update is ready/available ('U')
  if (key === 'U') {
    if (state.updateNotice?.kind === 'staged') {
      return {
        state: {
          ...state,
          statusMessage: `Reloading Supersonic v${state.updateNotice.version}…`,
        },
        action: { type: 'reload_update' },
      }
    }
    if (state.updateNotice?.kind === 'available' && state.updateNotice.canSelfUpdate !== false) {
      return {
        state: {
          ...state,
          statusMessage: `Updating Supersonic to v${state.updateNotice.version}…`,
        },
        action: { type: 'reload_update' },
      }
    }
    return { state, action: { type: 'none' } }
  }

  // Global: Configure runner roles in-place
  if (key === 'C') {
    return {
      state: { ...state, statusMessage: 'Opening runner role setup…' },
      action: { type: 'configure_runner' },
    }
  }

  // Global: Toggle autonomous queue runner (launches setup wizard in-place if unconfigured)
  if (key === 'R') {
    if (state.runnerEnabled) {
      return {
        state: {
          ...state,
          runnerEnabled: false,
          statusMessage: 'Stopping autonomous queue runner…',
        },
        action: { type: 'toggle_runner', enabled: false },
      }
    }
    if (!state.runnerConfigured) {
      return {
        state: {
          ...state,
          runnerEnabled: false,
          statusMessage: 'Opening runner role setup…',
        },
        action: { type: 'toggle_runner', enabled: true },
      }
    }
    return {
      state: {
        ...state,
        runnerEnabled: true,
        statusMessage: 'Starting autonomous queue runner…',
      },
      action: { type: 'toggle_runner', enabled: true },
    }
  }

  // Delegate to Docs or Calendar views
  if (state.activeView === 'docs') {
    return handleDocsKey(state, key, pageSize, options.hitMap)
  }

  if (state.activeView === 'calendar') {
    return handleCalendarKey(state, key, pageSize, options.hitMap)
  }

  // Board-only stage sub-bar navigation: left / right / Tab / Shift+Tab / 'a' (All)
  if (state.activeView === 'board') {
    if (key === 'h' || key === '\u001b[D' || key === '\u001bOD') {
      const nextCol = Math.max(0, state.selectedColumnIndex - 1)
      const nextState = switchTab(state, nextCol)
      return { state: nextState, action: resolveSwitchTabAction(nextState) }
    }

    if (key === 'l' || key === '\u001b[C' || key === '\u001bOC') {
      const nextCol = Math.min(maxCol, state.selectedColumnIndex + 1)
      const nextState = switchTab(state, nextCol)
      return { state: nextState, action: resolveSwitchTabAction(nextState) }
    }

    if (key === '\t') {
      const nextCol = (state.selectedColumnIndex + 1) % tabCount
      const nextState = switchTab(state, nextCol)
      return { state: nextState, action: resolveSwitchTabAction(nextState) }
    }

    if (key === '\u001b[Z') {
      const nextCol = (state.selectedColumnIndex - 1 + tabCount) % tabCount
      const nextState = switchTab(state, nextCol)
      return { state: nextState, action: resolveSwitchTabAction(nextState) }
    }

    if (key === 'a') {
      const allIdx = 0
      if (state.selectedColumnIndex === allIdx && state.snapshot.board.stage_order.length > 0) {
        const targetStage = Math.max(
          1,
          Math.min(state.snapshot.board.stage_order.length, state.lastStageColumnIndex),
        )
        const stageName = state.snapshot.board.stage_order[targetStage - 1] ?? 'stage'
        const nextState = {
          ...switchTab(state, targetStage),
          statusMessage: `Switched to ${stageName} stage (press a for All, w for Workers).`,
        }
        return { state: nextState, action: resolveSwitchTabAction(nextState) }
      }
      const nextState = {
        ...switchTab(state, allIdx),
        statusMessage: 'Showing All stages (press d for done, w for Workers).',
      }
      return { state: nextState, action: resolveSwitchTabAction(nextState) }
    }

    if (key === 'd' && state.selectedColumnIndex === 0) {
      return toggleIncludeDoneInAll(state)
    }

    if (key === 'b') {
      return openBoardSwitcher(state)
    }
  }

  // Workers tab controls
  if (onWorkersTab) {
    return handleWorkersKey(state, key, pageSize, options)
  }

  // Task list navigation
  if (key === 'j' || key === '\u001b[B' || key === '\u001bOB') {
    const nextState = clampTaskNavigation(state, state.selectedTaskIndex + 1)
    return {
      state: nextState,
      action: resolveBoardListPaginationAction(nextState, true),
    }
  }

  if (key === 'k' || key === '\u001b[A' || key === '\u001bOA') {
    const nextState = clampTaskNavigation(state, state.selectedTaskIndex - 1)
    return {
      state: nextState,
      action: resolveBoardListPaginationAction(nextState, false),
    }
  }

  if (key === 'g' || key === '\u001b[H' || key === '\u001bOH' || key === '\u001b[1~') {
    const nextState = clampTaskNavigation(state, 0)
    return {
      state: nextState,
      action: resolveBoardListPaginationAction(nextState, false),
    }
  }

  if (key === 'G' || key === '\u001b[F' || key === '\u001bOF' || key === '\u001b[4~') {
    const count = getVisibleTasks(state).length
    const nextState = clampTaskNavigation(state, Math.max(0, count - 1))
    return {
      state: nextState,
      action: resolveBoardListPaginationAction(nextState, true),
    }
  }

  // Detail pane scrolling (non-colliding with task list j/k/arrows)
  if (state.showDetail) {
    const detailHalfPage = Math.max(1, Math.floor(pageSize / 2))
    const detailMaxScroll = getPaneMaxScrollOffset(options.hitMap, 'board_detail')
    if (key === 'J') {
      const nextState: CockpitState = {
        ...state,
        detailScrollOffset: stepScrollOffset(state.detailScrollOffset, 1, detailMaxScroll),
      }
      return {
        state: nextState,
        action: resolveDetailScrollPaginationAction(nextState, detailMaxScroll, true),
      }
    }
    if (key === 'K') {
      return {
        state: {
          ...state,
          detailScrollOffset: stepScrollOffset(state.detailScrollOffset, -1, detailMaxScroll),
        },
        action: { type: 'none' },
      }
    }
    if (key === '\u0004') {
      const nextState: CockpitState = {
        ...state,
        detailScrollOffset: stepScrollOffset(
          state.detailScrollOffset,
          detailHalfPage,
          detailMaxScroll,
        ),
      }
      return {
        state: nextState,
        action: resolveDetailScrollPaginationAction(nextState, detailMaxScroll, true),
      }
    }
    if (key === '\u0015') {
      return {
        state: {
          ...state,
          detailScrollOffset: stepScrollOffset(
            state.detailScrollOffset,
            -detailHalfPage,
            detailMaxScroll,
          ),
        },
        action: { type: 'none' },
      }
    }
    if (key === '\u001b[6~') {
      const nextState: CockpitState = {
        ...state,
        detailScrollOffset: stepScrollOffset(state.detailScrollOffset, pageSize, detailMaxScroll),
      }
      return {
        state: nextState,
        action: resolveDetailScrollPaginationAction(nextState, detailMaxScroll, true),
      }
    }
    if (key === '\u001b[5~') {
      return {
        state: {
          ...state,
          detailScrollOffset: stepScrollOffset(
            state.detailScrollOffset,
            -pageSize,
            detailMaxScroll,
          ),
        },
        action: { type: 'none' },
      }
    }
  }

  if (key === '\u001b[5~') {
    const nextState = clampTaskNavigation(state, state.selectedTaskIndex - pageSize)
    return {
      state: nextState,
      action: resolveBoardListPaginationAction(nextState, false),
    }
  }

  if (key === '\u001b[6~') {
    const nextState = clampTaskNavigation(state, state.selectedTaskIndex + pageSize)
    return {
      state: nextState,
      action: resolveBoardListPaginationAction(nextState, true),
    }
  }

  // Detail pane toggle
  if (key === '\r' || key === '\n' || key === ' ') {
    const nextShowDetail = !state.showDetail
    const nextState: CockpitState = { ...state, showDetail: nextShowDetail, detailScrollOffset: 0 }
    if (nextShowDetail) {
      const selected = getSelectedTask(nextState)
      if (selected) {
        const history = nextState.taskHistory?.[selected.id]
        if (!history || (!history.loaded && !history.loading)) {
          return {
            state: nextState,
            action: { type: 'load_task_history', taskId: selected.id },
          }
        }
      }
    }
    return {
      state: nextState,
      action: { type: 'none' },
    }
  }

  // Open task deep-link in browser (or OSC 8 over SSH)
  if (key === 'o') {
    const selected = getSelectedTask(state) ?? getHumanGatedTasks(state)[0]?.task
    if (!selected) {
      return {
        state: { ...state, statusMessage: 'No task selected to open.' },
        action: { type: 'none' },
      }
    }
    const url = taskDeepLinkUrl(state.serverUrl, state.projectId, state.boardId, selected.id)
    return {
      state: { ...state, statusMessage: `Opening ${selected.key}: ${url}` },
      action: { type: 'open_link', url, task: selected },
    }
  }

  // Launch task in isolated worktree
  if (key === 'x') {
    const selected = getSelectedTask(state)
    if (!selected) {
      return {
        state: { ...state, statusMessage: 'No task selected to launch.' },
        action: { type: 'none' },
      }
    }
    if (isHumanGatedTask(selected, state.snapshot)) {
      const url = taskDeepLinkUrl(state.serverUrl, state.projectId, state.boardId, selected.id)
      return {
        state: {
          ...state,
          statusMessage: `${selected.key} is human-gated. Open in web app: ${url}`,
        },
        action: { type: 'open_link', url, task: selected },
      }
    }
    const stageKind = state.snapshot.board.statuses[selected.status]?.kind
    if (stageKind === 'completed') {
      return {
        state: {
          ...state,
          statusMessage: `${selected.key} is already completed (${selected.status}).`,
        },
        action: { type: 'none' },
      }
    }
    if (state.workers.some((w) => w.taskId === selected.id && w.state === 'working')) {
      return {
        state: {
          ...state,
          statusMessage: `${selected.key} already has an active worker — press 4 or w to inspect.`,
        },
        action: { type: 'none' },
      }
    }
    if (selected.leased === true) {
      const runHint = selected.lease_run ? ` (run ${selected.lease_run.slice(0, 8)})` : ''
      return {
        state: {
          ...state,
          statusMessage: `${selected.key} is already leased${runHint} — wait for handoff or expiry.`,
        },
        action: { type: 'none' },
      }
    }
    if (selected.blockers.length > 0) {
      return {
        state: {
          ...state,
          statusMessage: `${selected.key} is blocked by ${selected.blockers.join(', ')} — finish prerequisites first.`,
        },
        action: { type: 'none' },
      }
    }
    return {
      state: { ...state, statusMessage: `Launching ${selected.key}…` },
      action: { type: 'launch', task: selected },
    }
  }

  return { state, action: { type: 'none' } }
}
