import { SUPERSONIC_VERSION } from '@supersonic/core'

export interface OrcaPluginMetadata {
  readonly id: 'supersonic'
  readonly version: string
}

export function getOrcaPluginMetadata(): OrcaPluginMetadata {
  return {
    id: 'supersonic',
    version: SUPERSONIC_VERSION,
  }
}

export {
  PINNED_ORCA_UPSTREAM_SHA,
  validateOrcaPluginManifest,
  type OrcaV2ManifestSummary,
  type ValidateOrcaManifestOptions,
} from './manifest-validator'

export {
  OrcaWorkspaceProvider,
  branchNameForTask,
  extractTaskKeyFromBranch,
  isLocalOrcaWorkspace,
  isWslPath,
  mapCoreAgentToOrcaAgent,
  mapOrcaAgentToCoreAgent,
  type OrcaListedProject,
  type OrcaListedWorkspace,
  type OrcaWorkspaceProviderOptions,
} from './orca-host'

export {
  ActionResultSchema,
  ConnectionModeSchema,
  DismissAlertInputSchema,
  DocumentUpdatedEventSchema,
  FocusHumanGatesEventSchema,
  HumanGatedSummarySchema,
  LaunchTaskInputSchema,
  OpenWebInSchema,
  OpenWebInputSchema,
  OpenWebResultSchema,
  OpenWorkspaceInputSchema,
  OrcaAgentStateSchema,
  OrcaAlertSchema,
  PausedRoleSummarySchema,
  ReadDocumentInputSchema,
  ReadDocumentResultSchema,
  ResumeRoleInputSchema,
  SidebarBoardSnapshotSchema,
  SidebarCalendarEventSchema,
  SidebarCalendarSliceSchema,
  SidebarDocsSliceSchema,
  SidebarDocumentSnapshotSchema,
  SidebarPageRecordSchema,
  SidebarStateSchema,
  SidebarTabSchema,
  SidebarTaskSummarySchema,
  SwitchTabEventSchema,
  ToggleRunnerInputSchema,
  WorkspaceBindingSchema,
  parseActionResult,
  parseDocumentUpdatedEvent,
  parseFocusHumanGatesEvent,
  parseOpenWebResult,
  parseReadDocumentResult,
  parseSidebarState,
  parseSwitchTabEvent,
  type ActionResult,
  type DismissAlertInput,
  type DocumentUpdatedEvent,
  type FocusHumanGatesEvent,
  type HumanGatedSummary,
  type LaunchTaskInput,
  type OpenWebIn,
  type OpenWebInput,
  type OpenWebResult,
  type OpenWorkspaceInput,
  type OrcaAgentState,
  type OrcaAlert,
  type PausedRoleSummary,
  type ReadDocumentInput,
  type ReadDocumentResult,
  type ResumeRoleInput,
  type SidebarBoardSnapshot,
  type SidebarCalendarEvent,
  type SidebarCalendarSlice,
  type SidebarDocsSlice,
  type SidebarDocumentSnapshot,
  type SidebarPageRecord,
  type SidebarState,
  type SidebarTab,
  type SidebarTaskSummary,
  type SwitchTabEvent,
  type ToggleRunnerInput,
  type WorkspaceBinding,
} from './protocol'

export { escapeMarkdownHtml, renderSafeMarkdown } from './markdown-renderer'

export {
  default as activate,
  deactivate,
  OrcaSupersonicWorker,
  type OrcaWorkerOptions,
} from './worker'

export {
  createInitialSidebarUiState,
  createLoadingSidebarState,
  escapeHtml,
  mountSidebarPanel,
  renderSidebarMarkup,
  resolveWebAppUrl,
  type MountedSidebar,
  type SidebarPanelClient,
  type SidebarUiState,
} from './sidebar-view'

export {
  bootstrapSidebar,
  createOrcaFrameClient,
  resolveSidebarClient,
  type OrcaPanelWindow,
} from './sidebar-entry'
