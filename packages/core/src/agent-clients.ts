import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { z } from 'zod'
import type { AgentPermissionMode, CustomAgentTemplate } from './config'

export const OFFICIAL_MCP_CLIENTS = [
  'claude-code',
  'codex',
  'antigravity',
  'pi',
  'opencode',
  'grok',
] as const

export type OfficialMcpClientId = (typeof OFFICIAL_MCP_CLIENTS)[number]

export function resolveGrokHomeDir(homeDir: string, env?: NodeJS.ProcessEnv): string {
  const grokHome = env?.['GROK_HOME']?.trim()
  return grokHome ? grokHome : join(homeDir, '.grok')
}

export interface OfficialMcpClientSpec {
  id: OfficialMcpClientId
  displayName: string
  binary: string
  configPaths: (dirs: {
    homeDir: string
    workspaceDir: string
    env?: NodeJS.ProcessEnv
  }) => string[]
}

export const OFFICIAL_MCP_CLIENT_SPECS: readonly OfficialMcpClientSpec[] = [
  {
    id: 'claude-code',
    displayName: 'Claude Code',
    binary: 'claude',
    configPaths: ({ homeDir, workspaceDir }) => [
      join(workspaceDir, '.mcp.json'),
      join(homeDir, '.claude.json'),
    ],
  },
  {
    id: 'codex',
    displayName: 'Codex',
    binary: 'codex',
    configPaths: ({ homeDir, workspaceDir }) => [
      join(workspaceDir, '.codex', 'config.toml'),
      join(homeDir, '.codex', 'config.toml'),
    ],
  },
  {
    id: 'antigravity',
    displayName: 'Antigravity',
    binary: 'agy',
    configPaths: ({ homeDir, workspaceDir }) => [
      join(workspaceDir, '.agents', 'mcp_config.json'),
      join(homeDir, '.gemini', 'config', 'mcp_config.json'),
    ],
  },
  {
    id: 'pi',
    displayName: 'Pi',
    binary: 'pi',
    configPaths: ({ homeDir, workspaceDir }) => [
      join(workspaceDir, '.pi', 'mcp.json'),
      join(homeDir, '.pi', 'agent', 'mcp.json'),
    ],
  },
  {
    id: 'opencode',
    displayName: 'OpenCode',
    binary: 'opencode',
    configPaths: ({ homeDir, workspaceDir }) => [
      join(workspaceDir, 'opencode.jsonc'),
      join(workspaceDir, 'opencode.json'),
      join(homeDir, '.config', 'opencode', 'opencode.jsonc'),
      join(homeDir, '.config', 'opencode', 'opencode.json'),
    ],
  },
  {
    id: 'grok',
    displayName: 'Grok CLI',
    binary: 'grok',
    // Strictly checks Grok-owned TOML configs (./.grok/config.toml and ${GROK_HOME:-~/.grok}/config.toml)
    // rather than Grok's lower-priority compat fallbacks (.mcp.json, ~/.claude.json, .cursor/mcp.json),
    // so detection unambiguously reflects Grok-owned configuration.
    configPaths: ({ homeDir, workspaceDir, env }) => [
      join(workspaceDir, '.grok', 'config.toml'),
      join(resolveGrokHomeDir(homeDir, env), 'config.toml'),
    ],
  },
] as const

export type AgentResumeFallbackKind = 'session_picker' | 'seeded_interactive'

export type AgentResumeMode =
  | 'exact_session'
  | 'continue_latest'
  | 'safe_fallback'
  | 'custom_resume'
  | 'shell_fallback'

export type AgentThinkingArgSpec =
  | {
      readonly kind: 'flag'
      readonly flag: string
      readonly insertBefore?: string
    }
  | {
      readonly kind: 'config_override'
      readonly flag: string
      readonly key: string
      readonly insertBefore?: string
    }
  | {
      readonly kind: 'model_suffix'
      readonly separator: string
    }

export interface DeclarativeAgentPreset {
  readonly id: OfficialMcpClientId
  readonly command: string
  readonly supportsDeterministicSessionId: boolean
  readonly run: Readonly<Record<AgentPermissionMode, readonly string[]>>
  readonly resume: Readonly<Record<AgentPermissionMode, readonly string[]>>
  readonly modelArgFlag?: string
  readonly modelArgInsertBefore?: string
  readonly thinkingArg?: AgentThinkingArgSpec
  readonly thinkingLevels?: readonly string[]
  readonly supportsResumeModelAndThinking?: boolean
  readonly resumeArgInsertBefore?: readonly string[]
  readonly resumeBySessionId: Readonly<Record<AgentPermissionMode, readonly string[]>>
  readonly resumeSafeFallbackKind: AgentResumeFallbackKind
  readonly resumeSafeFallback: Readonly<Record<AgentPermissionMode, readonly string[]>>
  readonly env?: Readonly<Partial<Record<AgentPermissionMode, Readonly<Record<string, string>>>>>
}

export const OPENCODE_ALLOW_ALL_PERMISSION_JSON = JSON.stringify({ '*': 'allow' })

const SUPERSONIC_SESSION_UUID_NAMESPACE = Buffer.from('7f1e8e4c7b654e92a8a05d9b6f0f5c01', 'hex')

const RFC4122_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export const OFFICIAL_AGENT_PRESETS: Readonly<Record<OfficialMcpClientId, DeclarativeAgentPreset>> =
  {
    'claude-code': {
      id: 'claude-code',
      command: 'claude',
      supportsDeterministicSessionId: true,
      run: {
        auto: [
          '--dangerously-skip-permissions',
          '--session-id',
          '{{session_id}}',
          '--output-format',
          'stream-json',
          '--verbose',
          '--print',
          '{{prompt}}',
        ],
        prompt: [
          '--session-id',
          '{{session_id}}',
          '--output-format',
          'stream-json',
          '--verbose',
          '--print',
          '{{prompt}}',
        ],
      },
      resume: {
        auto: ['--dangerously-skip-permissions', '--continue'],
        prompt: ['--continue'],
      },
      modelArgFlag: '--model',
      modelArgInsertBefore: '--print',
      thinkingArg: { kind: 'flag', flag: '--effort', insertBefore: '--print' },
      thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
      supportsResumeModelAndThinking: true,
      resumeArgInsertBefore: ['--continue', '--resume'],
      resumeBySessionId: {
        auto: ['--dangerously-skip-permissions', '--resume', '{{session_id}}'],
        prompt: ['--resume', '{{session_id}}'],
      },
      resumeSafeFallbackKind: 'session_picker',
      resumeSafeFallback: {
        auto: ['--dangerously-skip-permissions', '--resume'],
        prompt: ['--resume'],
      },
    },
    codex: {
      id: 'codex',
      command: 'codex',
      supportsDeterministicSessionId: false,
      run: {
        auto: ['exec', '--json', '--dangerously-bypass-approvals-and-sandbox', '{{prompt}}'],
        prompt: ['exec', '--json', '--sandbox', 'workspace-write', '{{prompt}}'],
      },
      resume: {
        auto: ['resume', '--last'],
        prompt: ['resume', '--last'],
      },
      modelArgFlag: '--model',
      modelArgInsertBefore: '{{prompt}}',
      thinkingArg: {
        kind: 'config_override',
        flag: '-c',
        key: 'model_reasoning_effort',
        insertBefore: '{{prompt}}',
      },
      thinkingLevels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      supportsResumeModelAndThinking: true,
      resumeArgInsertBefore: ['--last', '{{session_id}}'],
      resumeBySessionId: {
        auto: ['resume', '{{session_id}}'],
        prompt: ['resume', '{{session_id}}'],
      },
      resumeSafeFallbackKind: 'session_picker',
      resumeSafeFallback: {
        auto: ['resume'],
        prompt: ['resume'],
      },
    },
    antigravity: {
      id: 'antigravity',
      command: 'agy',
      supportsDeterministicSessionId: false,
      run: {
        auto: [
          '--dangerously-skip-permissions',
          '--mode',
          'auto',
          '--output-format',
          'stream-json',
          '--print',
          '{{prompt}}',
        ],
        prompt: ['--output-format', 'stream-json', '--print', '{{prompt}}'],
      },
      resume: {
        auto: ['--dangerously-skip-permissions', '--mode', 'auto', '--continue'],
        prompt: ['--continue'],
      },
      modelArgFlag: '--model',
      modelArgInsertBefore: '--print',
      thinkingArg: { kind: 'flag', flag: '--effort', insertBefore: '--print' },
      thinkingLevels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      supportsResumeModelAndThinking: true,
      resumeArgInsertBefore: ['--continue', '--resume', '--prompt-interactive'],
      resumeBySessionId: {
        auto: ['--dangerously-skip-permissions', '--mode', 'auto', '--resume', '{{session_id}}'],
        prompt: ['--resume', '{{session_id}}'],
      },
      resumeSafeFallbackKind: 'seeded_interactive',
      resumeSafeFallback: {
        auto: [
          '--dangerously-skip-permissions',
          '--mode',
          'auto',
          '--prompt-interactive',
          '{{takeover_prompt}}',
        ],
        prompt: ['--prompt-interactive', '{{takeover_prompt}}'],
      },
    },
    pi: {
      id: 'pi',
      command: 'pi',
      supportsDeterministicSessionId: true,
      run: {
        auto: [
          '--approve',
          '--session-id',
          '{{session_id}}',
          '--mode',
          'json',
          '-p',
          '--',
          '{{prompt}}',
        ],
        prompt: ['--session-id', '{{session_id}}', '--mode', 'json', '-p', '--', '{{prompt}}'],
      },
      resume: {
        auto: ['--approve', '--continue'],
        prompt: ['--continue'],
      },
      modelArgFlag: '--model',
      modelArgInsertBefore: '-p',
      thinkingArg: { kind: 'flag', flag: '--thinking', insertBefore: '-p' },
      thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      supportsResumeModelAndThinking: true,
      resumeArgInsertBefore: ['--continue', '--session', '--resume'],
      resumeBySessionId: {
        auto: ['--approve', '--session', '{{session_id}}'],
        prompt: ['--session', '{{session_id}}'],
      },
      resumeSafeFallbackKind: 'session_picker',
      resumeSafeFallback: {
        auto: ['--approve', '--resume'],
        prompt: ['--resume'],
      },
    },
    opencode: {
      id: 'opencode',
      command: 'opencode',
      supportsDeterministicSessionId: false,
      run: {
        auto: ['run', '--format', 'json', '{{prompt}}'],
        prompt: ['run', '--format', 'json', '{{prompt}}'],
      },
      resume: {
        auto: ['--continue'],
        prompt: ['--continue'],
      },
      modelArgFlag: '--model',
      modelArgInsertBefore: '{{prompt}}',
      thinkingArg: { kind: 'model_suffix', separator: '#' },
      thinkingLevels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      supportsResumeModelAndThinking: false,
      resumeBySessionId: {
        auto: ['--session', '{{session_id}}'],
        prompt: ['--session', '{{session_id}}'],
      },
      resumeSafeFallbackKind: 'seeded_interactive',
      resumeSafeFallback: {
        auto: ['--prompt', '{{takeover_prompt}}'],
        prompt: ['--prompt', '{{takeover_prompt}}'],
      },
      env: {
        auto: {
          OPENCODE_PERMISSION: OPENCODE_ALLOW_ALL_PERMISSION_JSON,
        },
      },
    },
    grok: {
      id: 'grok',
      command: 'grok',
      supportsDeterministicSessionId: true,
      run: {
        auto: [
          '--always-approve',
          '--session-id',
          '{{session_id}}',
          '--output-format',
          'stream-json',
          '-p',
          '{{prompt}}',
        ],
        prompt: [
          '--session-id',
          '{{session_id}}',
          '--output-format',
          'stream-json',
          '-p',
          '{{prompt}}',
        ],
      },
      resume: {
        auto: ['--always-approve', '--continue'],
        prompt: ['--continue'],
      },
      modelArgFlag: '--model',
      modelArgInsertBefore: '-p',
      thinkingArg: { kind: 'flag', flag: '--reasoning-effort', insertBefore: '-p' },
      thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
      supportsResumeModelAndThinking: true,
      resumeArgInsertBefore: ['--continue', '--resume', '{{takeover_prompt}}'],
      resumeBySessionId: {
        auto: ['--always-approve', '--resume', '{{session_id}}'],
        prompt: ['--resume', '{{session_id}}'],
      },
      resumeSafeFallbackKind: 'seeded_interactive',
      resumeSafeFallback: {
        auto: ['--always-approve', '{{takeover_prompt}}'],
        prompt: ['{{takeover_prompt}}'],
      },
    },
  } as const

export interface McpConfigDetectionResult {
  clientId: OfficialMcpClientId
  displayName: string
  configured: boolean
  configPath?: string
  transport?: string
}

export function stripJsoncComments(raw: string): string {
  let result = ''
  let inString = false
  let escaped = false
  let i = 0

  while (i < raw.length) {
    const ch = raw[i]!
    const next = raw[i + 1]

    if (inString) {
      result += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      i += 1
      continue
    }

    if (ch === '"') {
      inString = true
      result += ch
      i += 1
      continue
    }

    if (ch === '/' && next === '/') {
      i += 2
      while (i < raw.length && raw[i] !== '\n') {
        i += 1
      }
      continue
    }

    if (ch === '/' && next === '*') {
      i += 2
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) {
        i += 1
      }
      i += 2
      continue
    }

    result += ch
    i += 1
  }

  return result.replaceAll(/,\s*([}\]])/g, '$1')
}

const RecordSchema = z.record(z.string(), z.unknown())

function asRecord(value: unknown): Record<string, unknown> | undefined {
  const parsed = RecordSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

function detectEntryInFile(
  clientId: OfficialMcpClientId,
  filePath: string,
): { found: boolean; transport?: string } {
  if (!existsSync(filePath)) {
    return { found: false }
  }

  const raw = readFileSync(filePath, 'utf8')
  try {
    if (clientId === 'codex' || clientId === 'grok') {
      const parsed = asRecord(parseToml(raw))
      const servers = asRecord(parsed?.['mcp_servers'])
      const entry = asRecord(servers?.['supersonic'])
      if (!entry) {
        return { found: false }
      }
      const transport = typeof entry['url'] === 'string' ? 'http' : 'stdio'
      return { found: true, transport }
    }

    const jsonText = clientId === 'opencode' ? stripJsoncComments(raw) : raw
    const parsed = asRecord(JSON.parse(jsonText) as unknown)
    if (!parsed) {
      return { found: false }
    }

    if (clientId === 'opencode') {
      const mcp = asRecord(parsed['mcp'])
      const servers = asRecord(mcp?.['servers'])
      const entry = asRecord(servers?.['supersonic']) ?? asRecord(mcp?.['supersonic'])
      if (!entry) {
        return { found: false }
      }
      const typeVal = entry['type']
      if (typeVal === 'remote' || typeof entry['url'] === 'string') {
        return { found: true, transport: 'remote' }
      }
      return { found: true, transport: typeof typeVal === 'string' ? typeVal : 'stdio' }
    }

    const mcpServers = asRecord(parsed['mcpServers'])
    const entry = asRecord(mcpServers?.['supersonic'])
    if (!entry) {
      return { found: false }
    }

    if (clientId === 'antigravity') {
      if (typeof entry['serverUrl'] === 'string' || typeof entry['url'] === 'string') {
        return { found: true, transport: 'http' }
      }
      return { found: true, transport: 'stdio' }
    }

    if (clientId === 'claude-code') {
      const typeVal = entry['type']
      if (typeVal === 'http' || typeof entry['url'] === 'string') {
        return { found: true, transport: 'http' }
      }
      return { found: true, transport: typeof typeVal === 'string' ? typeVal : 'stdio' }
    }

    // Pi (.pi/mcp.json, ~/.pi/agent/mcp.json)
    const transport =
      typeof entry['url'] === 'string' || entry['type'] === 'http' ? 'http' : 'stdio'
    return { found: true, transport }
  } catch {
    return { found: false }
  }
}

export function detectMcpClientConfig(
  clientId: OfficialMcpClientId,
  dirs: { homeDir?: string; workspaceDir: string; env?: NodeJS.ProcessEnv },
): McpConfigDetectionResult {
  const spec = OFFICIAL_MCP_CLIENT_SPECS.find((s) => s.id === clientId)!
  const homeDir = dirs.homeDir ?? homedir()
  const env = dirs.env ?? (dirs.homeDir === undefined ? process.env : undefined)

  for (const configPath of spec.configPaths({
    homeDir,
    workspaceDir: dirs.workspaceDir,
    ...(env ? { env } : {}),
  })) {
    const detected = detectEntryInFile(clientId, configPath)
    if (detected.found) {
      return {
        clientId,
        displayName: spec.displayName,
        configured: true,
        configPath,
        ...(detected.transport ? { transport: detected.transport } : {}),
      }
    }
  }

  return {
    clientId,
    displayName: spec.displayName,
    configured: false,
  }
}

export function detectAllMcpClients(dirs: {
  homeDir?: string
  workspaceDir: string
  env?: NodeJS.ProcessEnv
}): McpConfigDetectionResult[] {
  return OFFICIAL_MCP_CLIENTS.map((id) => detectMcpClientConfig(id, dirs))
}

export interface TaskPromptInput {
  projectId: string
  boardId: string
  taskId: string
  taskKey: string
  taskTitle: string
  role?: string | null
  runId: string
  worktreePath: string
  inPlace?: boolean
  checkpoint?: string | null
}

export function buildTaskLaunchPrompt(input: TaskPromptInput): string {
  const lines = [
    `Use the official Supersonic agent skill to work on task ${input.taskKey}: ${input.taskTitle}.`,
    '',
    'Task context (never log or copy credentials):',
    `- project_id: ${input.projectId}`,
    `- board_id: ${input.boardId}`,
    `- task_id: ${input.taskId}`,
    `- run_id: ${input.runId}`,
    ...(input.role ? [`- role: ${input.role}`] : []),
    input.inPlace
      ? `- workspace: ${input.worktreePath} (in-place)`
      : `- worktree: ${input.worktreePath}`,
    ...(input.checkpoint ? [`- latest_checkpoint: ${input.checkpoint}`] : []),
    '',
    'First, claim this task yourself via Supersonic MCP (`claim`) with `project_id`, `board_id`, `task_id`, and `run_id` using your own MCP credential so you receive your own `lease_id` natively.',
    'If `claim` returns `task_locked` (another worker already claimed it), exit cleanly (exit code 0) without mutating the task.',
    'After claiming, read the task via Supersonic MCP (`read_task`), renew the lease proactively (`renew`), record verification in `checkpoint`, and call `handoff` when done.',
  ]
  return lines.join('\n')
}

export interface TaskTakeoverPromptInput {
  projectId?: string
  boardId?: string
  taskId?: string
  taskKey?: string
  taskTitle?: string
  role?: string | null
  runId?: string
  worktreePath: string
  supersededBy?: { taskKey: string; runId: string } | null
}

export function buildTaskTakeoverPrompt(input: TaskTakeoverPromptInput): string {
  const taskHeading = input.taskKey
    ? input.taskTitle
      ? `${input.taskKey}: ${input.taskTitle}`
      : input.taskKey
    : (input.taskId ?? 'the selected Supersonic task')
  const supersededNote = input.supersededBy
    ? `A newer in-place run (${input.supersededBy.taskKey}) ran in this workspace after this worker, so this is a fresh interactive takeover session to avoid attaching to the wrong transcript.`
    : 'A newer in-place run superseded this directory’s latest session, so this is a fresh interactive takeover session to avoid attaching to the wrong transcript.'

  const lines = [
    `Interactive takeover for Supersonic task ${taskHeading}.`,
    supersededNote,
    '',
    'Task context (never log or copy credentials):',
    ...(input.projectId ? [`- project_id: ${input.projectId}`] : []),
    ...(input.boardId ? [`- board_id: ${input.boardId}`] : []),
    ...(input.taskId ? [`- task_id: ${input.taskId}`] : []),
    ...(input.runId ? [`- previous_run_id: ${input.runId}`] : []),
    ...(input.role ? [`- role: ${input.role}`] : []),
    `- workspace: ${input.worktreePath}`,
    '',
    'Start by calling `read_task` via Supersonic MCP with `project_id`, `board_id`, `task_id`, and `mode: "resume"` to load the latest task details, checkpoint, and role guidance, then continue interactively with the operator.',
  ]
  return lines.join('\n')
}

function deriveUuidV5(name: string): string {
  const hash = createHash('sha1')
    .update(SUPERSONIC_SESSION_UUID_NAMESPACE)
    .update(name, 'utf8')
    .digest()
  const bytes = Uint8Array.from(hash.subarray(0, 16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x50
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Buffer.from(bytes).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function deriveDeterministicSessionId(agent: string, runId: string): string | undefined {
  if (!isOfficialClient(agent)) {
    return undefined
  }
  const preset = OFFICIAL_AGENT_PRESETS[agent]
  if (!preset.supportsDeterministicSessionId) {
    return undefined
  }
  const trimmed = runId.trim()
  if (RFC4122_UUID_REGEX.test(trimmed)) {
    return trimmed.toLowerCase()
  }
  return deriveUuidV5(`${agent}:${trimmed}`)
}

export interface BuildLaunchSpecOptions {
  agent: string
  model?: string
  thinking?: string
  task: TaskPromptInput
  permissions?: AgentPermissionMode
  homeDir?: string
  env?: NodeJS.ProcessEnv
  workspaceDir: string
  customTemplates?: Record<string, CustomAgentTemplate>
}

export interface AgentLaunchSpec {
  agent: string
  model?: string
  thinking?: string
  permissions: AgentPermissionMode
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  prompt: string
  sessionId?: string
  mcpConfigured: boolean
  detectedConfigPath?: string
  mcpSetupHint?: string
}

export interface BuildResumeSpecOptions {
  agent: string
  model?: string
  thinking?: string
  worktreePath: string
  permissions?: AgentPermissionMode
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  customTemplates?: Record<string, CustomAgentTemplate>
  sessionId?: string | null
  safeFallback?: boolean
  supersededBy?: { taskKey: string; runId: string } | null
  taskContext?: {
    projectId?: string
    boardId?: string
    taskId?: string
    taskKey?: string
    taskTitle?: string
    runId?: string
    role?: string | null
  }
}

export interface AgentResumeSpec {
  agent: string
  model?: string
  thinking?: string
  permissions: AgentPermissionMode
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  mode: AgentResumeMode
  sessionId?: string
  fallbackKind?: AgentResumeFallbackKind
  warning?: string
  fallbackToShell: boolean
}

function isOfficialClient(agent: string): agent is OfficialMcpClientId {
  return (OFFICIAL_MCP_CLIENTS as readonly string[]).includes(agent)
}

function expandTemplate(template: string, vars: Record<string, string>): string {
  return template.replaceAll(/\{\{([a-z_]+)\}\}/g, (_match, key: string) => vars[key] ?? '')
}

function resolveDefaultShell(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const fromEnv = env['SHELL']?.trim()
  if (fromEnv) {
    return fromEnv
  }
  return platform === 'win32' ? env['COMSPEC']?.trim() || 'cmd' : '/bin/sh'
}

function buildModelAndThinkingFlags(
  preset: DeclarativeAgentPreset,
  model?: string,
  thinking?: string,
): { modelFlags: string[]; thinkingFlags: string[] } {
  const modelFlags: string[] = []
  const thinkingFlags: string[] = []

  const thinkingArg = preset.thinkingArg
  if (model && preset.modelArgFlag) {
    const modelValue =
      thinking && thinkingArg?.kind === 'model_suffix' && !model.includes(thinkingArg.separator)
        ? `${model}${thinkingArg.separator}${thinking}`
        : model
    modelFlags.push(preset.modelArgFlag, modelValue)
  }

  if (thinking && thinkingArg) {
    if (thinkingArg.kind === 'flag') {
      thinkingFlags.push(thinkingArg.flag, thinking)
    } else if (thinkingArg.kind === 'config_override') {
      thinkingFlags.push(thinkingArg.flag, `${thinkingArg.key}=${thinking}`)
    }
  }

  return { modelFlags, thinkingFlags }
}

function insertArgsBeforeAnchor(
  rawArgs: readonly string[],
  expanded: string[],
  argsToInsert: readonly string[],
  anchors: readonly string[],
): void {
  if (argsToInsert.length === 0) {
    return
  }
  let insertIdx = -1
  for (const anchor of anchors) {
    const idx = rawArgs.indexOf(anchor)
    if (idx >= 0) {
      insertIdx = idx
      break
    }
  }
  if (insertIdx >= 0) {
    const offset = expanded.length - rawArgs.length
    expanded.splice(insertIdx + offset, 0, ...argsToInsert)
  } else {
    expanded.push(...argsToInsert)
  }
}

function buildOfficialRunArgs(
  preset: DeclarativeAgentPreset,
  permissions: AgentPermissionMode,
  templateVars: Record<string, string>,
  model?: string,
  thinking?: string,
): string[] {
  const rawArgs = preset.run[permissions]
  const expanded = rawArgs.map((arg) => expandTemplate(arg, templateVars))
  const { modelFlags, thinkingFlags } = buildModelAndThinkingFlags(preset, model, thinking)

  if (modelFlags.length > 0) {
    insertArgsBeforeAnchor(
      rawArgs,
      expanded,
      modelFlags,
      preset.modelArgInsertBefore ? [preset.modelArgInsertBefore] : [],
    )
  }
  if (thinkingFlags.length > 0) {
    const thinkingAnchor =
      preset.thinkingArg && preset.thinkingArg.kind !== 'model_suffix'
        ? preset.thinkingArg.insertBefore
        : undefined
    insertArgsBeforeAnchor(rawArgs, expanded, thinkingFlags, thinkingAnchor ? [thinkingAnchor] : [])
  }
  return expanded
}

function buildOfficialResumeArgs(
  preset: DeclarativeAgentPreset,
  rawArgs: readonly string[],
  templateVars: Record<string, string>,
  model?: string,
  thinking?: string,
): string[] {
  const expanded = rawArgs.map((arg) => expandTemplate(arg, templateVars))
  if (!preset.supportsResumeModelAndThinking) {
    return expanded
  }
  const { modelFlags, thinkingFlags } = buildModelAndThinkingFlags(preset, model, thinking)
  const combined = [...modelFlags, ...thinkingFlags]
  if (combined.length > 0) {
    insertArgsBeforeAnchor(rawArgs, expanded, combined, preset.resumeArgInsertBefore ?? [])
  }
  return expanded
}

export function buildAgentLaunchSpec(options: BuildLaunchSpecOptions): AgentLaunchSpec {
  const permissions: AgentPermissionMode = options.permissions ?? 'auto'
  const normalizedModel = options.model?.trim() || undefined
  const normalizedThinking = options.thinking?.trim() || undefined
  const prompt = buildTaskLaunchPrompt(options.task)
  const sessionId = deriveDeterministicSessionId(options.agent, options.task.runId)
  const baseEnv: Record<string, string> = {
    SUPERSONIC_RUN_ID: options.task.runId,
    SUPERSONIC_PROJECT_ID: options.task.projectId,
    SUPERSONIC_BOARD_ID: options.task.boardId,
    SUPERSONIC_TASK_ID: options.task.taskId,
    SUPERSONIC_TASK_KEY: options.task.taskKey,
    ...(options.task.role ? { SUPERSONIC_ROLE: options.task.role } : {}),
  }

  const templateVars: Record<string, string> = {
    prompt,
    cwd: options.task.worktreePath,
    task_key: options.task.taskKey,
    task_id: options.task.taskId,
    project_id: options.task.projectId,
    board_id: options.task.boardId,
    run_id: options.task.runId,
    session_id: sessionId ?? '',
    role: options.task.role ?? '',
    model: normalizedModel ?? '',
    thinking: normalizedThinking ?? '',
  }

  if (isOfficialClient(options.agent)) {
    const preset = OFFICIAL_AGENT_PRESETS[options.agent]
    const detection = detectMcpClientConfig(options.agent, {
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      workspaceDir: options.workspaceDir,
      ...(options.env ? { env: options.env } : {}),
    })
    const presetEnv = preset.env?.[permissions] ?? {}
    const mcpSetupHint = detection.configured
      ? undefined
      : `No Supersonic MCP config detected for ${detection.displayName}. Run "supersonic agent setup ${options.agent}" to configure Remote HTTP /mcp.`

    return {
      agent: options.agent,
      ...(normalizedModel ? { model: normalizedModel } : {}),
      ...(normalizedThinking ? { thinking: normalizedThinking } : {}),
      permissions,
      command: preset.command,
      args: buildOfficialRunArgs(
        preset,
        permissions,
        templateVars,
        normalizedModel,
        normalizedThinking,
      ),
      cwd: options.task.worktreePath,
      env: {
        ...baseEnv,
        ...presetEnv,
      },
      prompt,
      ...(sessionId ? { sessionId } : {}),
      mcpConfigured: detection.configured,
      ...(detection.configPath ? { detectedConfigPath: detection.configPath } : {}),
      ...(mcpSetupHint ? { mcpSetupHint } : {}),
    }
  }

  const custom = options.customTemplates?.[options.agent]
  if (!custom) {
    throw new Error(
      `Unknown agent preset "${options.agent}". Expected one of ${OFFICIAL_MCP_CLIENTS.join(', ')} or a configured custom template.`,
    )
  }

  return {
    agent: options.agent,
    ...(normalizedModel ? { model: normalizedModel } : {}),
    ...(normalizedThinking ? { thinking: normalizedThinking } : {}),
    permissions,
    command: expandTemplate(custom.command, templateVars),
    args: custom.args.map((arg) => expandTemplate(arg, templateVars)),
    cwd: options.task.worktreePath,
    env: {
      ...baseEnv,
      ...custom.env,
    },
    prompt,
    mcpConfigured: true,
  }
}

export function buildAgentResumeSpec(options: BuildResumeSpecOptions): AgentResumeSpec {
  const permissions: AgentPermissionMode = options.permissions ?? 'auto'
  const normalizedModel = options.model?.trim() || undefined
  const normalizedThinking = options.thinking?.trim() || undefined
  const ctx = options.taskContext
  const normalizedSessionId = options.sessionId?.trim() || undefined
  const takeoverPrompt = buildTaskTakeoverPrompt({
    ...(ctx?.projectId ? { projectId: ctx.projectId } : {}),
    ...(ctx?.boardId ? { boardId: ctx.boardId } : {}),
    ...(ctx?.taskId ? { taskId: ctx.taskId } : {}),
    ...(ctx?.taskKey ? { taskKey: ctx.taskKey } : {}),
    ...(ctx?.taskTitle ? { taskTitle: ctx.taskTitle } : {}),
    ...(ctx?.runId ? { runId: ctx.runId } : {}),
    ...(ctx?.role !== undefined ? { role: ctx.role } : {}),
    worktreePath: options.worktreePath,
    ...(options.supersededBy ? { supersededBy: options.supersededBy } : {}),
  })
  const baseEnv: Record<string, string> = {
    ...(ctx?.runId ? { SUPERSONIC_RUN_ID: ctx.runId } : {}),
    ...(ctx?.projectId ? { SUPERSONIC_PROJECT_ID: ctx.projectId } : {}),
    ...(ctx?.boardId ? { SUPERSONIC_BOARD_ID: ctx.boardId } : {}),
    ...(ctx?.taskId ? { SUPERSONIC_TASK_ID: ctx.taskId } : {}),
    ...(ctx?.taskKey ? { SUPERSONIC_TASK_KEY: ctx.taskKey } : {}),
    ...(ctx?.role ? { SUPERSONIC_ROLE: ctx.role } : {}),
  }

  const templateVars: Record<string, string> = {
    cwd: options.worktreePath,
    task_key: ctx?.taskKey ?? '',
    task_id: ctx?.taskId ?? '',
    project_id: ctx?.projectId ?? '',
    board_id: ctx?.boardId ?? '',
    run_id: ctx?.runId ?? '',
    session_id: normalizedSessionId ?? '',
    takeover_prompt: takeoverPrompt,
    role: ctx?.role ?? '',
    model: normalizedModel ?? '',
    thinking: normalizedThinking ?? '',
  }

  if (isOfficialClient(options.agent)) {
    const preset = OFFICIAL_AGENT_PRESETS[options.agent]
    const spec = OFFICIAL_MCP_CLIENT_SPECS.find((s) => s.id === options.agent)!
    const presetEnv = preset.env?.[permissions] ?? {}

    if (normalizedSessionId) {
      return {
        agent: options.agent,
        ...(normalizedModel ? { model: normalizedModel } : {}),
        ...(normalizedThinking ? { thinking: normalizedThinking } : {}),
        permissions,
        command: preset.command,
        args: buildOfficialResumeArgs(
          preset,
          preset.resumeBySessionId[permissions],
          templateVars,
          normalizedModel,
          normalizedThinking,
        ),
        cwd: options.worktreePath,
        env: {
          ...baseEnv,
          ...presetEnv,
        },
        mode: 'exact_session',
        sessionId: normalizedSessionId,
        fallbackToShell: false,
      }
    }

    if (options.safeFallback || options.supersededBy) {
      const taskLabel = ctx?.taskKey ?? ctx?.taskId ?? 'this task'
      const supersededDetail = options.supersededBy
        ? `was superseded by ${options.supersededBy.taskKey} in ${options.worktreePath}`
        : `was superseded by a newer run in ${options.worktreePath}`
      const actionDetail =
        preset.resumeSafeFallbackKind === 'session_picker'
          ? 'opening interactive session picker instead of silently resuming the newer run'
          : 'starting a fresh interactive session seeded with read_task context instead of silently resuming the newer run'
      const warning = `In-place ${spec.displayName} run for ${taskLabel} ${supersededDetail}; ${actionDetail}.`
      return {
        agent: options.agent,
        ...(normalizedModel ? { model: normalizedModel } : {}),
        ...(normalizedThinking ? { thinking: normalizedThinking } : {}),
        permissions,
        command: preset.command,
        args: buildOfficialResumeArgs(
          preset,
          preset.resumeSafeFallback[permissions],
          templateVars,
          normalizedModel,
          normalizedThinking,
        ),
        cwd: options.worktreePath,
        env: {
          ...baseEnv,
          ...presetEnv,
        },
        mode: 'safe_fallback',
        fallbackKind: preset.resumeSafeFallbackKind,
        warning,
        fallbackToShell: false,
      }
    }

    return {
      agent: options.agent,
      ...(normalizedModel ? { model: normalizedModel } : {}),
      ...(normalizedThinking ? { thinking: normalizedThinking } : {}),
      permissions,
      command: preset.command,
      args: buildOfficialResumeArgs(
        preset,
        preset.resume[permissions],
        templateVars,
        normalizedModel,
        normalizedThinking,
      ),
      cwd: options.worktreePath,
      env: {
        ...baseEnv,
        ...presetEnv,
      },
      mode: 'continue_latest',
      fallbackToShell: false,
    }
  }

  const custom = options.customTemplates?.[options.agent]
  if (custom?.resume && custom.resume.length > 0) {
    const expanded = custom.resume.map((arg) => expandTemplate(arg, templateVars))
    return {
      agent: options.agent,
      ...(normalizedModel ? { model: normalizedModel } : {}),
      ...(normalizedThinking ? { thinking: normalizedThinking } : {}),
      permissions,
      command: expanded[0]!,
      args: expanded.slice(1),
      cwd: options.worktreePath,
      env: {
        ...baseEnv,
        ...custom.env,
      },
      mode: 'custom_resume',
      fallbackToShell: false,
    }
  }

  return {
    agent: options.agent,
    ...(normalizedModel ? { model: normalizedModel } : {}),
    ...(normalizedThinking ? { thinking: normalizedThinking } : {}),
    permissions,
    command: resolveDefaultShell(options.env, options.platform),
    args: [],
    cwd: options.worktreePath,
    env: {
      ...baseEnv,
      ...custom?.env,
    },
    mode: 'shell_fallback',
    fallbackToShell: true,
  }
}
