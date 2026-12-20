import { isSshSession } from '@supersonic/core'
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
  machine: z.string().min(1).optional(),
  remoteHost: z.string().min(1).optional(),
  via: z.string().min(1).optional(),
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

export type HerdrRuntimeMode = 'socket' | 'cli' | 'standalone-ssh' | 'unavailable'

export interface HerdrRemoteTarget {
  machine?: string
  remoteHost?: string
  via?: string
}

export interface HerdrRuntimeEnv extends HerdrRemoteTarget {
  binPath?: string
  socketPath?: string
  sessionId?: string
  paneId?: string
  ssh?: boolean
}

export function resolveHerdrEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
): HerdrRuntimeEnv {
  const binPath = env['HERDR_BIN_PATH']?.trim()
  const socketPath = env['HERDR_SOCKET_PATH']?.trim()
  const sessionId = env['HERDR_SESSION_ID']?.trim()
  const paneId = env['HERDR_PANE_ID']?.trim()
  const machine = env['HERDR_MACHINE']?.trim()
  const remoteHost = env['HERDR_REMOTE_HOST']?.trim() || env['HERDR_REMOTE']?.trim()
  const via = env['HERDR_VIA']?.trim()
  const ssh = isSshSession(env)

  return {
    ...(binPath ? { binPath } : {}),
    ...(socketPath ? { socketPath } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(paneId ? { paneId } : {}),
    ...(machine ? { machine } : {}),
    ...(remoteHost ? { remoteHost } : {}),
    ...(via ? { via } : {}),
    ...(ssh ? { ssh: true } : {}),
  }
}

export function resolveHerdrRemoteTarget(
  runtimeEnv: HerdrRuntimeEnv,
  override?: HerdrRemoteTarget,
): HerdrRemoteTarget {
  const machine = override?.machine?.trim() || runtimeEnv.machine?.trim()
  const remoteHost = override?.remoteHost?.trim() || runtimeEnv.remoteHost?.trim()
  const via = override?.via?.trim() || runtimeEnv.via?.trim()

  return {
    ...(machine ? { machine } : {}),
    ...(remoteHost ? { remoteHost } : {}),
    ...(via ? { via } : {}),
  }
}

export function hasRemoteTarget(target: HerdrRemoteTarget): boolean {
  return Boolean(target.machine || target.remoteHost || target.via)
}

export function hasHerdrHostRuntime(runtimeEnv: HerdrRuntimeEnv): boolean {
  return Boolean(runtimeEnv.socketPath || runtimeEnv.binPath)
}

export function isPlainSshFallback(runtimeEnv: HerdrRuntimeEnv): boolean {
  return !hasHerdrHostRuntime(runtimeEnv) && Boolean(runtimeEnv.ssh)
}

export function resolveHerdrRuntimeMode(runtimeEnv: HerdrRuntimeEnv): HerdrRuntimeMode {
  if (runtimeEnv.socketPath) {
    return 'socket'
  }
  if (runtimeEnv.binPath) {
    return 'cli'
  }
  if (runtimeEnv.ssh) {
    return 'standalone-ssh'
  }
  return 'unavailable'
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
