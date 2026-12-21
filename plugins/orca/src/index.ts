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
  ResumeRoleInputSchema,
  SidebarBoardSnapshotSchema,
  SidebarStateSchema,
  SidebarTaskSummarySchema,
  ToggleRunnerInputSchema,
  WorkspaceBindingSchema,
  parseActionResult,
  parseFocusHumanGatesEvent,
  parseOpenWebResult,
  parseSidebarState,
  type ActionResult,
  type DismissAlertInput,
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
  type ResumeRoleInput,
  type SidebarBoardSnapshot,
  type SidebarState,
  type SidebarTaskSummary,
  type ToggleRunnerInput,
  type WorkspaceBinding,
} from './protocol'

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
