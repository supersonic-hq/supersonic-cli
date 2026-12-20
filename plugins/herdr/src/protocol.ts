import { homedir } from 'node:os'
import { join } from 'node:path'
import { isSshSession } from '@supersonic/core'
import { z } from 'zod'

/**
 * Real OSC 7501 status states reported by `herdr-core` (`hc schema` -> `Status.state`).
 */
export const HERDR_AGENT_STATES = ['idle', 'working', 'done', 'blocked', 'error'] as const

export const HerdrAgentStateSchema = z.enum(HERDR_AGENT_STATES)
export type HerdrAgentState = z.infer<typeof HerdrAgentStateSchema>

/**
 * Real placement values accepted by `herdr-app do terminal.open --place <place>`.
 */
export const HERDR_PLACES = ['tab', 'right', 'down'] as const

export const HerdrPlaceSchema = z.enum(HERDR_PLACES)
export type HerdrPlace = z.infer<typeof HerdrPlaceSchema>

export const HcTerminalLifecycleStateSchema = z.enum(['live', 'finished'])
export type HcTerminalLifecycleState = z.infer<typeof HcTerminalLifecycleStateSchema>

export const HERDR_SUPERSONIC_LABELS = {
  managed: 'supersonic.managed',
  kind: 'supersonic.kind',
  taskId: 'supersonic.task_id',
  taskKey: 'supersonic.task_key',
  runId: 'supersonic.run_id',
  role: 'supersonic.role',
} as const

export const HERDR_APP_LABELS = {
  space: 'herdr.space',
  tab: 'herdr.tab',
} as const

export const HcStatusRecordSchema = z.object({
  state: HerdrAgentStateSchema,
  app: z.string().optional(),
  kind: z.string().nullable().optional(),
  msg: z.string().optional(),
  progress: z.number().int().min(0).max(255).nullable().optional(),
  title: z.string().optional(),
})

export type HcStatusRecord = z.infer<typeof HcStatusRecordSchema>

export const HcTerminalRawSchema = z.object({
  address: z.string().min(1),
  agent: z.string().optional(),
  name: z.string().nullable().optional(),
  cwd: z.string(),
  state: HcTerminalLifecycleStateSchema,
  status: z.union([HerdrAgentStateSchema, HcStatusRecordSchema]).nullable().optional(),
  turn: z.number().int().nonnegative().optional(),
  where: z.string().optional(),
  labels: z.record(z.string(), z.string()).optional(),
  argv: z.array(z.string()).optional(),
  exit_code: z.number().int().nullable().optional(),
  signal: z.number().int().nullable().optional(),
  reason: z.string().nullable().optional(),
  template: z.string().nullable().optional(),
  title: z.string().optional(),
  parent: z.string().nullable().optional(),
  status_ms: z.number().int().nonnegative().nullable().optional(),
  created_ms: z.number().int().nonnegative().optional(),
  finished_ms: z.number().int().nonnegative().nullable().optional(),
})

export type HcTerminalRaw = z.infer<typeof HcTerminalRawSchema>

export interface HcTerminalInfo {
  address: string
  machine?: string
  localId: string
  name?: string
  agent?: string
  cwd: string
  lifecycle: HcTerminalLifecycleState
  status: HerdrAgentState
  reportedStatus?: HerdrAgentState
  statusApp?: string
  statusMessage?: string
  turn: number
  where?: string
  labels: Record<string, string>
  argv?: string[]
  exitCode?: number | null
  signal?: number | null
  reason?: string | null
  template?: string | null
  title?: string
  runId?: string
  taskId?: string
  taskKey?: string
  role?: string
  updatedAt?: string
}

export const HcMachineSummarySchema = z.object({
  name: z.string().min(1),
  state: z.string().min(1).optional(),
  target: z.string().optional(),
  id: z.string().optional(),
  host: z.string().optional(),
  version: z.string().optional(),
  session: z.string().nullable().optional(),
  via: z.boolean().optional(),
  temporary: z.boolean().optional(),
  keeps_running_after_logout: z.boolean().nullable().optional(),
  logout_linger_user: z.string().nullable().optional(),
  why: z.string().nullable().optional(),
})

export type HcMachineView = z.infer<typeof HcMachineSummarySchema>

export const HcListResultSchema = z.object({
  hidden_finished: z.number().int().nonnegative().default(0),
  terminals: z.array(HcTerminalRawSchema),
  machines: z.array(HcMachineSummarySchema).optional(),
})

export type HcListResult = z.infer<typeof HcListResultSchema>

export const HcMachineListResultSchema = z.object({
  machines: z.array(HcMachineSummarySchema),
})

export const HcReadResultSchema = z.object({
  text: z.string(),
  complete: z.boolean(),
  how: z.string(),
  why: z.string().nullable().optional(),
})

export type HcReadResult = z.infer<typeof HcReadResultSchema>

export const HcSendResultSchema = z.object({
  started: z.boolean().nullable().optional(),
  status: z.string().nullable().optional(),
  turn: z.number().int().nonnegative(),
})

export type HcSendResult = z.infer<typeof HcSendResultSchema>

export const HcTemplateSummarySchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  command: z.string().min(1),
})

export type HcTemplateSummary = z.infer<typeof HcTemplateSummarySchema>

export const HcTemplatesListResultSchema = z.object({
  templates: z.array(HcTemplateSummarySchema),
})

export const HerdrAgentStateEventSchema = z.object({
  type: z.literal('agent.state'),
  terminalAddress: z.string().min(1),
  state: HerdrAgentStateSchema,
  machine: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  taskId: z.string().min(1).optional(),
  taskKey: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
  occurredAt: z.string().min(1),
})

export type HerdrAgentStateEvent = z.infer<typeof HerdrAgentStateEventSchema>

export const HerdrBindingRecordSchema = z.object({
  terminalAddress: z.string().min(1),
  machine: z.string().min(1).optional(),
  spaceId: z.string().min(1).optional(),
  tabId: z.string().min(1).optional(),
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

export type HerdrRuntimeMode = 'hc' | 'standalone-ssh' | 'unavailable'

export interface HerdrRemoteTarget {
  /** Machine name configured in `hc machine ls` (passed via `hc run --on <machine>`). */
  machine?: string
}

export interface HerdrRuntimeEnv extends HerdrRemoteTarget {
  /** Real `hc` terminal socket (`HC_TERMINAL_SOCKET`). */
  hcTerminalSocket?: string
  /** Real `hc` core socket override (`HC_SOCKET`). */
  hcSocket?: string
  /** Real `hc` session name (`HC_SESSION`). */
  hcSession?: string
  /** Real current `hc` terminal address (`HC_TERMINAL_ID`). */
  hcTerminalId?: string
  /** Real `herdr-app` home directory (`HERDR_APP_HOME`, defaults to `~/.config/herdr-app`). */
  herdrAppHome: string
  /** Path to `herdr-app`'s local control socket (`<herdrAppHome>/herdr-app.sock`). */
  herdrAppSocket: string
  /** Path to the `hc` binary (`HC_BIN` override or `'hc'`). */
  hcBin?: string
  /** Path to the `herdr-app` binary (`HERDR_APP_BIN` override or `'herdr-app'`). */
  herdrAppBin?: string
  ssh?: boolean
}

export function resolveHerdrAppHome(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const configured = env['HERDR_APP_HOME']?.trim()
  if (configured) {
    return configured
  }
  const home = env['HOME']?.trim() || homedir()
  return join(home, '.config', 'herdr-app')
}

export function resolveHerdrEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
): HerdrRuntimeEnv {
  const hcTerminalSocket = env['HC_TERMINAL_SOCKET']?.trim()
  const hcSocket = env['HC_SOCKET']?.trim()
  const hcSession = env['HC_SESSION']?.trim()
  const hcTerminalId = env['HC_TERMINAL_ID']?.trim()
  const hcBin = env['HC_BIN']?.trim()
  const herdrAppBin = env['HERDR_APP_BIN']?.trim()
  const herdrAppHome = resolveHerdrAppHome(env)
  const herdrAppSocket = join(herdrAppHome, 'herdr-app.sock')
  const ssh = isSshSession(env)

  return {
    herdrAppHome,
    herdrAppSocket,
    ...(hcTerminalSocket ? { hcTerminalSocket } : {}),
    ...(hcSocket ? { hcSocket } : {}),
    ...(hcSession ? { hcSession } : {}),
    ...(hcTerminalId ? { hcTerminalId } : {}),
    ...(hcBin ? { hcBin } : {}),
    ...(herdrAppBin ? { herdrAppBin } : {}),
    ...(ssh ? { ssh: true } : {}),
  }
}

export function resolveHerdrRemoteTarget(
  runtimeEnv: HerdrRuntimeEnv,
  override?: HerdrRemoteTarget,
): HerdrRemoteTarget {
  const machine = override?.machine?.trim() || runtimeEnv.machine?.trim()
  return machine ? { machine } : {}
}

export function hasRemoteTarget(target: HerdrRemoteTarget): boolean {
  return Boolean(target.machine?.trim())
}

export function hasHerdrCoreRuntime(runtimeEnv: HerdrRuntimeEnv): boolean {
  return Boolean(
    runtimeEnv.hcTerminalSocket || runtimeEnv.hcSocket || runtimeEnv.hcSession || runtimeEnv.hcBin,
  )
}

export function isPlainSshFallback(runtimeEnv: HerdrRuntimeEnv): boolean {
  return !hasHerdrCoreRuntime(runtimeEnv) && Boolean(runtimeEnv.ssh)
}

export function resolveHerdrRuntimeMode(runtimeEnv: HerdrRuntimeEnv): HerdrRuntimeMode {
  if (hasHerdrCoreRuntime(runtimeEnv)) {
    return 'hc'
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

/**
 * Split a `hc` terminal address such as `"vps/t7"` or `"t7"` into machine + local terminal ID.
 */
export function splitTerminalAddress(address: string): { machine?: string; localId: string } {
  const slashIndex = address.indexOf('/')
  if (slashIndex === -1) {
    return { localId: address }
  }
  const machine = address.slice(0, slashIndex).trim()
  const localId = address.slice(slashIndex + 1).trim()
  return machine ? { machine, localId } : { localId: address }
}

/**
 * Strip a `<machine>/` prefix from a Herdr space/tab ID before writing `herdr.space` / `herdr.tab`
 * labels on that machine's core (per `~/.config/herdr-app/AGENTS.md`).
 */
export function stripMachinePrefix(id: string): string {
  const slashIndex = id.indexOf('/')
  return slashIndex === -1 ? id : id.slice(slashIndex + 1)
}

export function normalizeHcTerminal(raw: HcTerminalRaw): HcTerminalInfo {
  const { machine, localId } = splitTerminalAddress(raw.address)
  const labels = raw.labels ?? {}
  let reportedStatus: HerdrAgentState | undefined
  let statusApp: string | undefined
  let statusMessage: string | undefined

  if (typeof raw.status === 'string') {
    reportedStatus = raw.status
  } else if (raw.status && typeof raw.status === 'object') {
    reportedStatus = raw.status.state
    if (raw.status.app) {
      statusApp = raw.status.app
    }
    if (raw.status.msg) {
      statusMessage = raw.status.msg
    }
  }

  let status: HerdrAgentState
  if (reportedStatus) {
    status = reportedStatus
  } else if (raw.state === 'finished') {
    status = raw.exit_code === 0 && !raw.signal ? 'done' : 'blocked'
  } else {
    status = 'working'
  }

  const timestampMs = raw.status_ms ?? raw.finished_ms ?? raw.created_ms
  const runId = labels[HERDR_SUPERSONIC_LABELS.runId]
  const taskId = labels[HERDR_SUPERSONIC_LABELS.taskId]
  const taskKey = labels[HERDR_SUPERSONIC_LABELS.taskKey]
  const role = labels[HERDR_SUPERSONIC_LABELS.role]

  return {
    address: raw.address,
    ...(machine ? { machine } : {}),
    localId,
    ...(raw.name ? { name: raw.name } : {}),
    ...(raw.agent ? { agent: raw.agent } : {}),
    cwd: raw.cwd,
    lifecycle: raw.state,
    status,
    ...(reportedStatus ? { reportedStatus } : {}),
    ...(statusApp ? { statusApp } : {}),
    ...(statusMessage ? { statusMessage } : {}),
    turn: raw.turn ?? 0,
    ...(raw.where ? { where: raw.where } : {}),
    labels,
    ...(raw.argv ? { argv: raw.argv } : {}),
    ...(raw.exit_code !== undefined ? { exitCode: raw.exit_code } : {}),
    ...(raw.signal !== undefined ? { signal: raw.signal } : {}),
    ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
    ...(raw.template !== undefined ? { template: raw.template } : {}),
    ...(raw.title ? { title: raw.title } : {}),
    ...(runId ? { runId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(taskKey ? { taskKey } : {}),
    ...(role ? { role } : {}),
    ...(timestampMs !== undefined ? { updatedAt: new Date(timestampMs).toISOString() } : {}),
  }
}
