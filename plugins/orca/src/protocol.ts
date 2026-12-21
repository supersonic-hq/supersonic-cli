import { z } from 'zod'

export const SidebarTaskSummarySchema = z.object({
  id: z.string(),
  key: z.string(),
  title: z.string(),
  status: z.string(),
  role: z.string().nullable(),
  assignee_kind: z.string().nullable(),
  assignee_handle: z.string().nullable(),
  assignee_account_id: z.string().nullable(),
  leased: z.boolean(),
  lease_run: z.string().nullable(),
  due_date: z.string().nullable().default(null),
  checkpoint: z.string().nullable(),
  description: z.string().nullable(),
})

export type SidebarTaskSummary = z.infer<typeof SidebarTaskSummarySchema>

export const SidebarTabSchema = z.enum(['board', 'docs', 'calendar'])

export type SidebarTab = z.infer<typeof SidebarTabSchema>

export const SidebarPageRecordSchema = z.object({
  id: z.string(),
  title: z.string(),
  parent_id: z.string().nullable().default(null),
  position: z.number().int(),
  archive_root_id: z.string().nullable().optional(),
})

export type SidebarPageRecord = z.infer<typeof SidebarPageRecordSchema>

export const SidebarDocumentSnapshotSchema = z.object({
  id: z.string(),
  title: z.string(),
  revision: z.number().int().nonnegative(),
  markdown: z.string(),
  parent_id: z.string().nullable().optional(),
})

export type SidebarDocumentSnapshot = z.infer<typeof SidebarDocumentSnapshotSchema>

export const SidebarCalendarEventSchema = z.object({
  id: z.string(),
  title: z.string(),
  starts_at: z.string(),
  ends_at: z.string(),
  document_id: z.string().nullable().default(null),
  task_ids: z.array(z.string()).default([]),
})

export type SidebarCalendarEvent = z.infer<typeof SidebarCalendarEventSchema>

export const SidebarDocsSliceSchema = z.object({
  pages: z.array(SidebarPageRecordSchema).default([]),
  loaded: z.boolean().default(false),
  loading: z.boolean().default(false),
  error: z.string().nullable().default(null),
})

export type SidebarDocsSlice = z.infer<typeof SidebarDocsSliceSchema>

export const SidebarCalendarSliceSchema = z.object({
  events: z.array(SidebarCalendarEventSchema).default([]),
  loaded: z.boolean().default(false),
  loading: z.boolean().default(false),
  error: z.string().nullable().default(null),
})

export type SidebarCalendarSlice = z.infer<typeof SidebarCalendarSliceSchema>

export const SidebarBoardSnapshotSchema = z.object({
  board: z.object({
    id: z.string(),
    name: z.string(),
    key: z.string(),
    roles: z.array(z.string()),
    stage_order: z.array(z.string()),
    statuses: z.record(
      z.string(),
      z.object({
        kind: z.string(),
        role: z.string().nullable(),
      }),
    ),
  }),
  tasks: z.array(SidebarTaskSummarySchema),
})

export type SidebarBoardSnapshot = z.infer<typeof SidebarBoardSnapshotSchema>

/** Real Orca agent states from `agent.status.changed`, plus `idle` before launch. */
export const OrcaAgentStateSchema = z.enum(['idle', 'working', 'blocked', 'waiting', 'done'])

export type OrcaAgentState = z.infer<typeof OrcaAgentStateSchema>

export const ConnectionModeSchema = z.enum(['connecting', 'stream', 'poll', 'revoked', 'error'])

export const OpenWebInSchema = z.enum(['embedded', 'external'])

export type OpenWebIn = z.infer<typeof OpenWebInSchema>

export const WorkspaceBindingSchema = z.object({
  taskId: z.string().nullable(),
  taskKey: z.string(),
  workspaceId: z.string(),
  workspacePath: z.string(),
  branch: z.string(),
  hostId: z.string().nullable(),
  terminalId: z.string().nullable(),
  paneKey: z.string().nullable(),
  sessionId: z.string().nullable(),
  agentState: OrcaAgentStateSchema,
  runId: z.string().nullable(),
  updatedAt: z.string(),
})

export type WorkspaceBinding = z.infer<typeof WorkspaceBindingSchema>

export const HumanGatedSummarySchema = z.object({
  task: SidebarTaskSummarySchema,
  deepLink: z.string(),
})

export type HumanGatedSummary = z.infer<typeof HumanGatedSummarySchema>

export const PausedRoleSummarySchema = z.object({
  role: z.string(),
  taskId: z.string(),
  taskKey: z.string(),
  runId: z.string(),
  workspacePath: z.string(),
  workspaceId: z.string().nullable(),
  reason: z.enum(['blocked', 'waiting', 'crash_without_handoff', 'exit_without_handoff']),
})

export type PausedRoleSummary = z.infer<typeof PausedRoleSummarySchema>

export const OrcaAlertSchema = z.object({
  id: z.string(),
  severity: z.enum(['info', 'warning', 'error']),
  taskKey: z.string().nullable(),
  workspaceId: z.string().nullable(),
  workspacePath: z.string().nullable(),
  title: z.string(),
  detail: z.string(),
  timestamp: z.string(),
})

export type OrcaAlert = z.infer<typeof OrcaAlertSchema>

export const SidebarStateSchema = z.object({
  loading: z.boolean(),
  connectionMode: ConnectionModeSchema,
  serverUrl: z.string(),
  projectId: z.string(),
  boardId: z.string(),
  openWebIn: OpenWebInSchema.default('embedded'),
  focusedWorkspaceId: z.string().nullable(),
  focusedWorkspaceHostId: z.string().nullable(),
  snapshot: SidebarBoardSnapshotSchema.nullable(),
  humanGated: z.array(HumanGatedSummarySchema),
  workspaceBindings: z.array(WorkspaceBindingSchema),
  runner: z.object({
    enabled: z.boolean(),
    activeCount: z.number().int().nonnegative(),
    pausedRoles: z.array(PausedRoleSummarySchema),
  }),
  alerts: z.array(OrcaAlertSchema),
  docs: SidebarDocsSliceSchema.default({
    pages: [],
    loaded: false,
    loading: false,
    error: null,
  }),
  calendar: SidebarCalendarSliceSchema.default({
    events: [],
    loaded: false,
    loading: false,
    error: null,
  }),
  errorMessage: z.string().nullable(),
  lastUpdatedAt: z.string().nullable(),
})

export type SidebarState = z.infer<typeof SidebarStateSchema>

export const ActionResultSchema = z.object({
  ok: z.boolean(),
  message: z.string(),
})

export type ActionResult = z.infer<typeof ActionResultSchema>

export const LaunchTaskInputSchema = z.object({
  taskId: z.string().min(1),
  agent: z.string().min(1).nullable().optional(),
  inPlace: z.boolean().optional(),
})

export type LaunchTaskInput = {
  taskId: string
  agent?: string | null
  inPlace?: boolean
}

export const ToggleRunnerInputSchema = z.object({
  enabled: z.boolean(),
})

export type ToggleRunnerInput = z.infer<typeof ToggleRunnerInputSchema>

export const ResumeRoleInputSchema = z.object({
  role: z.string().min(1),
})

export type ResumeRoleInput = z.infer<typeof ResumeRoleInputSchema>

export const OpenWorkspaceInputSchema = z.object({
  workspaceId: z.string().min(1),
})

export type OpenWorkspaceInput = z.infer<typeof OpenWorkspaceInputSchema>

export const OpenWebInputSchema = z.object({
  url: z.string().min(1).nullable().optional(),
})

export type OpenWebInput = {
  url: string | null
}

export const OpenWebResultSchema = z.object({
  ok: z.boolean(),
  opened: z.boolean(),
  method: z.enum(['web_opener', 'orca', 'external_required', 'rejected']),
  url: z.string(),
  message: z.string(),
  fallbackReason: z.string().nullable(),
})

export type OpenWebResult = z.infer<typeof OpenWebResultSchema>

export const DismissAlertInputSchema = z.object({
  alertId: z.string().min(1),
})

export type DismissAlertInput = z.infer<typeof DismissAlertInputSchema>

export const FocusHumanGatesEventSchema = z.object({
  count: z.number().int().nonnegative(),
  taskKeys: z.array(z.string()),
})

export type FocusHumanGatesEvent = z.infer<typeof FocusHumanGatesEventSchema>

export const ReadDocumentInputSchema = z.object({
  documentId: z.string().min(1),
})

export type ReadDocumentInput = z.infer<typeof ReadDocumentInputSchema>

export const ReadDocumentResultSchema = z.object({
  ok: z.boolean(),
  document: SidebarDocumentSnapshotSchema.nullable(),
  message: z.string().nullable(),
})

export type ReadDocumentResult = z.infer<typeof ReadDocumentResultSchema>

export const SwitchTabEventSchema = z.object({
  tab: SidebarTabSchema,
  documentId: z.string().nullable().optional(),
})

export type SwitchTabEvent = z.infer<typeof SwitchTabEventSchema>

export const DocumentUpdatedEventSchema = z.object({
  documentId: z.string().nullable(),
})

export type DocumentUpdatedEvent = z.infer<typeof DocumentUpdatedEventSchema>

export function parseSidebarState(raw: unknown): SidebarState | null {
  const parsed = SidebarStateSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

export function parseActionResult(raw: unknown): ActionResult | null {
  const parsed = ActionResultSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

export function parseFocusHumanGatesEvent(raw: unknown): FocusHumanGatesEvent | null {
  const parsed = FocusHumanGatesEventSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

export function parseOpenWebResult(raw: unknown): OpenWebResult | null {
  const parsed = OpenWebResultSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

export function parseReadDocumentResult(raw: unknown): ReadDocumentResult | null {
  const parsed = ReadDocumentResultSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

export function parseSwitchTabEvent(raw: unknown): SwitchTabEvent | null {
  const parsed = SwitchTabEventSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

export function parseDocumentUpdatedEvent(raw: unknown): DocumentUpdatedEvent | null {
  const parsed = DocumentUpdatedEventSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

declare module 'orca' {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging requires interface
  interface PluginRequests {
    'supersonic.getState': { output: SidebarState }
    'supersonic.refreshBoard': { output: SidebarState }
    'supersonic.getDocs': { output: SidebarState }
    'supersonic.readDocument': {
      input: { documentId: string }
      output: ReadDocumentResult
    }
    'supersonic.getCalendar': { output: SidebarState }
    'supersonic.launchTask': {
      input: { taskId: string; agent: string | null; inPlace: boolean }
      output: ActionResult
    }
    'supersonic.toggleRunner': {
      input: { enabled: boolean }
      output: ActionResult
    }
    'supersonic.resumeRole': {
      input: { role: string }
      output: ActionResult
    }
    'supersonic.openWorkspace': {
      input: { workspaceId: string }
      output: ActionResult
    }
    'supersonic.openWeb': {
      input: { url: string | null }
      output: OpenWebResult
    }
    'supersonic.dismissAlert': {
      input: { alertId: string }
      output: SidebarState
    }
  }

  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging requires interface
  interface PluginPanelEvents {
    'supersonic.stateChanged': SidebarState
    'supersonic.actionResult': ActionResult
    'supersonic.focusHumanGates': FocusHumanGatesEvent
    'supersonic.switchTab': SwitchTabEvent
    'supersonic.documentUpdated': DocumentUpdatedEvent
  }
}
