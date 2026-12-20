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
  OrcaWorktreeProvider,
  branchNameForTask,
  extractTaskKeyFromBranch,
  isRemoteOrcaHost,
  isRemotePathUri,
  isRemoteWorktree,
  normalizeOrcaPath,
  orcaPathsEqual,
  type OrcaAgentStatus,
  type OrcaAgentStatusEvent,
  type OrcaAgentsApi,
  type OrcaCreateWorktreeInput,
  type OrcaEventUnsubscribe,
  type OrcaEventsApi,
  type OrcaHostApi,
  type OrcaLaunchAgentInput,
  type OrcaLaunchedAgent,
  type OrcaMcpApi,
  type OrcaMcpServerConfig,
  type OrcaMessageBridge,
  type OrcaNotificationInput,
  type OrcaPathOptions,
  type OrcaRemoteInfo,
  type OrcaRemoteMcpAuthStatus,
  type OrcaRemoteMcpMode,
  type OrcaWorkspaceApi,
  type OrcaWorktreeEvent,
  type OrcaWorktreeInfo,
  type OrcaWorktreeProviderOptions,
  type OrcaWorktreesApi,
} from './orca-host'

export {
  AgentStatusSchema,
  ConnectionModeSchema,
  HumanGatedSummarySchema,
  OrcaAlertSchema,
  PausedRoleSummarySchema,
  SidebarStateSchema,
  SidebarToWorkerMessageSchema,
  WorkerToSidebarMessageSchema,
  WorktreeBindingSchema,
  parseSidebarMessage,
  parseWorkerMessage,
  type HumanGatedSummary,
  type OrcaAlert,
  type PausedRoleSummary,
  type SidebarState,
  type SidebarToWorkerMessage,
  type WorkerToSidebarMessage,
  type WorktreeBinding,
} from './protocol'

export { OrcaSupersonicWorker, startOrcaWorker, type OrcaWorkerOptions } from './worker'

export {
  createInitialSidebarUiState,
  createLoadingSidebarState,
  escapeHtml,
  mountSidebarPanel,
  renderSidebarMarkup,
  type MountedSidebar,
  type SidebarBridge,
  type SidebarUiState,
} from './sidebar-view'

export { bootstrapSidebar, resolveSidebarBridge, type OrcaWebviewWindow } from './sidebar-entry'
