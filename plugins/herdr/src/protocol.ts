import { z } from 'zod'

export const HERDR_AGENT_STATES = ['working', 'blocked', 'idle', 'done'] as const

export const HerdrAgentStateSchema = z.enum(HERDR_AGENT_STATES)
export type HerdrAgentState = z.infer<typeof HerdrAgentStateSchema>

export const HERDR_PANE_PLACEMENTS = ['split', 'tab', 'popup'] as const

export const HerdrPanePlacementSchema = z.enum(HERDR_PANE_PLACEMENTS)
export type HerdrPanePlacement = z.infer<typeof HerdrPanePlacementSchema>

export const HerdrPaneInfoSchema = z.object({
  paneId: z.string().min(1),
  title: z.string().min(1),
  cwd: z.string().min(1),
  state: HerdrAgentStateSchema,
  placement: HerdrPanePlacementSchema.optional(),
  runId: z.string().min(1).optional(),
  taskId: z.string().min(1).optional(),
  taskKey: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
  worktreePath: z.string().min(1).optional(),
  updatedAt: z.string().min(1).optional(),
})

export type HerdrPaneInfo = z.infer<typeof HerdrPaneInfoSchema>

export const HerdrAgentStateEventSchema = z.object({
  type: z.literal('agent.state'),
  paneId: z.string().min(1),
  state: HerdrAgentStateSchema,
  runId: z.string().min(1).optional(),
  taskId: z.string().min(1).optional(),
  taskKey: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
  occurredAt: z.string().min(1),
})

export type HerdrAgentStateEvent = z.infer<typeof HerdrAgentStateEventSchema>

export const HerdrBindingRecordSchema = z.object({
  paneId: z.string().min(1),
  taskId: z.string().min(1),
  taskKey: z.string().min(1),
  role: z.string().min(1).nullable(),
  runId: z.string().min(1),
  worktreePath: z.string().min(1),
  agent: z.string().min(1),
  state: HerdrAgentStateSchema,
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
})

export type HerdrBindingRecord = z.infer<typeof HerdrBindingRecordSchema>

export const HerdrSessionStateSchema = z.object({
  runnerEnabled: z.boolean(),
  bindings: z.array(HerdrBindingRecordSchema),
  updatedAt: z.string().min(1),
})

export type HerdrSessionState = z.infer<typeof HerdrSessionStateSchema>

export const HerdrSocketResponseSchema = z.object({
  id: z.string().min(1).optional(),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().min(1).optional(),
})

export type HerdrSocketResponse = z.infer<typeof HerdrSocketResponseSchema>

export interface HerdrRuntimeEnv {
  binPath?: string
  socketPath?: string
  sessionId?: string
  paneId?: string
}

export function resolveHerdrEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
): HerdrRuntimeEnv {
  const binPath = env['HERDR_BIN_PATH']?.trim()
  const socketPath = env['HERDR_SOCKET_PATH']?.trim()
  const sessionId = env['HERDR_SESSION_ID']?.trim()
  const paneId = env['HERDR_PANE_ID']?.trim()

  return {
    ...(binPath ? { binPath } : {}),
    ...(socketPath ? { socketPath } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(paneId ? { paneId } : {}),
  }
}

export function normalizeHerdrAgentState(raw: string): HerdrAgentState {
  const normalized = raw.trim().toLowerCase()
  const parsed = HerdrAgentStateSchema.safeParse(normalized)
  if (!parsed.success) {
    throw new Error(
      `Unsupported Herdr agent state "${raw}". Expected one of: ${HERDR_AGENT_STATES.join(', ')}.`,
    )
  }
  return parsed.data
}
