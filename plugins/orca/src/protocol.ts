import { z } from 'zod'

export const SidebarTaskSummarySchema = z.object({
  id: z.string(),
  key: z.string(),
  title: z.string(),
  status: z.string(),
  role: z.string().nullable().optional(),
  assignee_kind: z.string().nullable().optional(),
  assignee_handle: z.string().nullable().optional(),
  assignee_account_id: z.string().nullable().optional(),
  leased: z.boolean().optional(),
  lease_run: z.string().nullable().optional(),
  checkpoint: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
})

export type SidebarTaskSummary = z.infer<typeof SidebarTaskSummarySchema>

export const SidebarBoardSnapshotSchema = z.object({
  board: z.object({
    id: z.string(),
    name: z.string(),
    key: z.string(),
    roles: z.array(z.string()).default([]),
    stage_order: z.array(z.string()).default([]),
    statuses: z
      .record(
        z.string(),
        z.object({
          kind: z.string(),
          role: z.string().nullable().optional(),
        }),
      )
      .default({}),
  }),
  tasks: z.array(SidebarTaskSummarySchema).default([]),
})

export type SidebarBoardSnapshot = z.infer<typeof SidebarBoardSnapshotSchema>

export const AgentStatusSchema = z.enum(['idle', 'working', 'blocked', 'crashed', 'done'])

export const ConnectionModeSchema = z.enum(['connecting', 'stream', 'poll', 'revoked', 'error'])

export const WorktreeBindingSchema = z.object({
  taskId: z.string().optional(),
  taskKey: z.string(),
  worktreeId: z.string().optional(),
  worktreePath: z.string(),
  branch: z.string(),
  agentId: z.string().optional(),
  agentStatus: AgentStatusSchema,
  runId: z.string().optional(),
  dirty: z.boolean().optional(),
  updatedAt: z.string(),
})

export type WorktreeBinding = z.infer<typeof WorktreeBindingSchema>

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
  worktreePath: z.string(),
  reason: z.enum(['blocked', 'crash_without_handoff', 'exit_without_handoff']),
})

export type PausedRoleSummary = z.infer<typeof PausedRoleSummarySchema>

export const OrcaAlertSchema = z.object({
  id: z.string(),
  severity: z.enum(['info', 'warning', 'error']),
  taskKey: z.string().optional(),
  worktreePath: z.string().optional(),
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
  snapshot: SidebarBoardSnapshotSchema.nullable(),
  humanGated: z.array(HumanGatedSummarySchema),
  worktreeBindings: z.array(WorktreeBindingSchema),
  runner: z.object({
    enabled: z.boolean(),
    activeCount: z.number().int().nonnegative(),
    pausedRoles: z.array(PausedRoleSummarySchema),
  }),
  alerts: z.array(OrcaAlertSchema),
  errorMessage: z.string().nullable(),
  lastUpdatedAt: z.string().nullable(),
})

export type SidebarState = z.infer<typeof SidebarStateSchema>

export const WorkerToSidebarMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('state:snapshot'),
    payload: SidebarStateSchema,
  }),
  z.object({
    type: z.literal('action:result'),
    payload: z.object({
      requestId: z.string().optional(),
      ok: z.boolean(),
      message: z.string(),
    }),
  }),
])

export type WorkerToSidebarMessage = z.infer<typeof WorkerToSidebarMessageSchema>

export const SidebarToWorkerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('sidebar:ready'),
  }),
  z.object({
    type: z.literal('board:refresh'),
  }),
  z.object({
    type: z.literal('task:launch'),
    payload: z.object({
      taskId: z.string().min(1),
      agent: z.string().min(1).optional(),
      inPlace: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('task:open_link'),
    payload: z.object({
      taskId: z.string().min(1),
      url: z.url(),
    }),
  }),
  z.object({
    type: z.literal('runner:toggle'),
    payload: z.object({
      enabled: z.boolean(),
    }),
  }),
  z.object({
    type: z.literal('runner:resume_role'),
    payload: z.object({
      role: z.string().min(1),
    }),
  }),
  z.object({
    type: z.literal('worktree:focus'),
    payload: z.object({
      worktreePath: z.string().min(1),
      worktreeId: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('alert:dismiss'),
    payload: z.object({
      alertId: z.string().min(1),
    }),
  }),
])

export type SidebarToWorkerMessage = z.infer<typeof SidebarToWorkerMessageSchema>

export function parseWorkerMessage(raw: unknown): WorkerToSidebarMessage | null {
  const parsed = WorkerToSidebarMessageSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

export function parseSidebarMessage(raw: unknown): SidebarToWorkerMessage | null {
  const parsed = SidebarToWorkerMessageSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}
