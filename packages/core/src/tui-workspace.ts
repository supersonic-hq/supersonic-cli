export {
  WORKSPACE_VIEWS,
  renderWorkspaceSwitcher,
  renderWorkspaceSwitcherWithLayout,
  type CockpitWorkspaceView,
  type WorkspacePalette,
  type WorkspacePaneHitTarget,
  type WorkspaceRect,
  type WorkspaceRowHitTarget,
  type WorkspaceSwitcherRenderResult,
  type WorkspaceViewTabHitTarget,
} from './tui-workspace-shared'

export {
  buildDocsTreeNodes,
  createDocsSearchInput,
  createInitialDocsState,
  getDocsBreadcrumb,
  getSelectedDocNode,
  getSelectedDocsTargetId,
  renderDocsSnapshot,
  renderDocsView,
  renderDocsViewWithLayout,
  type DocsTreeNode,
  type DocsViewState,
} from './tui-workspace-docs'

export {
  buildCalendarAgenda,
  createInitialCalendarState,
  formatCalendarDayLabel,
  getCalendarItemLinks,
  getSelectedCalendarItem,
  renderCalendarSnapshot,
  renderCalendarView,
  renderCalendarViewWithLayout,
  renderMiniMonthGrid,
  toLocalDateKey,
  type CalendarAgendaItem,
  type CalendarAgendaModel,
  type CalendarDayGroup,
  type CalendarLinkTarget,
  type CalendarViewState,
} from './tui-workspace-calendar'
