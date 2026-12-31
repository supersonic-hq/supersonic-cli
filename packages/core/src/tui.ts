export {
  detectColorDepth,
  shouldUseColor,
  type ColorDepth,
  type ColorSupportOptions,
  type PixelColorToken,
} from './tui-theme'

export {
  INFINITE_SCROLL_THRESHOLD,
  type BoardListenerDisplayEntry,
  type CockpitAction,
  type CockpitBoardOption,
  type CockpitBoardSwitcherState,
  type CockpitLayoutHitMap,
  type CockpitMouseResult,
  type CockpitOsc7501Status,
  type CockpitPausedRoleItem,
  type CockpitRect,
  type CockpitRenderOptions,
  type CockpitRenderedFrame,
  type CockpitRoleConcurrency,
  type CockpitRowHitTarget,
  type CockpitRunnerActivityEntry,
  type CockpitScrollPaneHitTarget,
  type CockpitStageTabHitTarget,
  type CockpitState,
  type CockpitTab,
  type CockpitTabsOptions,
  type CockpitUpdateNotice,
  type CockpitViewTabHitTarget,
  type CockpitWorkerItem,
  type CockpitWorkerLogView,
  type CockpitWorkerRowHitTarget,
  type CockpitWorkerTelemetry,
  type CockpitWorkersBoardFilterHitTarget,
  type HandleCockpitKeyOptions,
  type HumanGatedItem,
  type LaunchTaskFromCockpitOptions,
  type LeaseExpiryInfo,
  type PaginationCursorState,
  type RecentWorkerDisplayEntry,
  type TaskHistoryState,
  type WorkerStateBadge,
  type WorkerStateBadgeKind,
  type WorkersFilterBoardOption,
} from './tui/types'

export { parseCockpitKeys, stripAnsi, truncateText, visibleLength, wrapText } from './tui/text'

export {
  createInitialCockpitState,
  detectStaleCompletedStages,
  extractAffectedStages,
  getActiveBoardStage,
  getActiveTasksTotalCount,
  getAllOrderedTasks,
  getAllTabDisplayCount,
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
  type CompletedStageInvalidationOptions,
  type LiveBoardRefreshReconciliation,
} from './tui/state'

export {
  appendRunnerActivity,
  collapseRecentWorkers,
  deriveCockpitOsc7501State,
  formatTaskLeaseStatus,
  formatWorkerStateBadge,
  getLeaseExpiryInfo,
  getWorkersFilterBoards,
  isMultiBoardWorkersFleet,
} from './tui/workers-state'

export { handleCockpitKey } from './tui/keys'
export { handleCockpitMouse } from './tui/mouse'
export { launchTaskFromCockpit } from './tui/launch'

export {
  SUPERSONIC_JET_GRID_COMPACT,
  SUPERSONIC_JET_GRID_COMPACT2,
  SUPERSONIC_JET_GRID_FULL,
  renderHalfBlockPixelArt,
} from './tui/brand'

export {
  formatListenerModeLabel,
  formatListenerSourceLabel,
  getActiveListenersForBoard,
  getFilteredBoardListenerEntries,
  renderBoardListenerRow,
  renderBoardListenersStrip,
} from './tui/render-listeners'

export { renderCockpit, renderCockpitFrame, renderCockpitLines } from './tui/render-frame'

export {
  DEFAULT_MAX_STREAM_EVENTS,
  appendCoalescedStreamEvents,
  buildWorkerStreamBlocks,
  createWorkerStreamTelemetryAccumulator,
  deriveWorkerTelemetry,
  formatCompactTokenCount,
  formatWorkerLiveActivity,
  formatWorkerUsageSummary,
  type WorkerLiveActivityLabel,
  type WorkerStreamBlock,
  type WorkerStreamTelemetryAccumulator,
} from './tui/worker-stream'

export {
  renderWorkerStreamLines,
  renderWorkerStreamPane,
  resetWorkerStreamRenderCache,
  type RenderedWorkerStreamPane,
} from './tui/render-worker-stream'
