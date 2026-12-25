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
] as const

export type OfficialMcpClientId = (typeof OFFICIAL_MCP_CLIENTS)[number]

export interface OfficialMcpClientSpec {
  id: OfficialMcpClientId
  displayName: string
  binary: string
  configPaths: (dirs: { homeDir: string; workspaceDir: string }) => string[]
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
] as const

export interface DeclarativeAgentPreset {
  readonly id: OfficialMcpClientId
  readonly command: string
  readonly run: Readonly<Record<AgentPermissionMode, readonly string[]>>
  readonly resume: Readonly<Record<AgentPermissionMode, readonly string[]>>
  readonly modelArgFlag?: string
  readonly modelArgInsertBefore?: string
  readonly env?: Readonly<Partial<Record<AgentPermissionMode, Readonly<Record<string, string>>>>>
}

export const OPENCODE_ALLOW_ALL_PERMISSION_JSON = JSON.stringify({ '*': 'allow' })

export const OFFICIAL_AGENT_PRESETS: Readonly<Record<OfficialMcpClientId, DeclarativeAgentPreset>> =
  {
    'claude-code': {
      id: 'claude-code',
      command: 'claude',
      run: {
        auto: ['--dangerously-skip-permissions', '--print', '{{prompt}}'],
        prompt: ['--print', '{{prompt}}'],
      },
      resume: {
        auto: ['--dangerously-skip-permissions', '--continue'],
        prompt: ['--continue'],
      },
      modelArgFlag: '--model',
      modelArgInsertBefore: '--print',
    },
    codex: {
      id: 'codex',
      command: 'codex',
      run: {
        auto: ['exec', '--dangerously-bypass-approvals-and-sandbox', '{{prompt}}'],
        prompt: ['exec', '--sandbox', 'workspace-write', '{{prompt}}'],
      },
      resume: {
        auto: ['resume', '--last'],
        prompt: ['resume', '--last'],
      },
      modelArgFlag: '--model',
      modelArgInsertBefore: '{{prompt}}',
    },
    antigravity: {
      id: 'antigravity',
      command: 'agy',
      run: {
        auto: ['--dangerously-skip-permissions', '--mode', 'auto', '--print', '{{prompt}}'],
        prompt: ['--print', '{{prompt}}'],
      },
      resume: {
        auto: ['--dangerously-skip-permissions', '--mode', 'auto', '--continue'],
        prompt: ['--continue'],
      },
      modelArgFlag: '--model',
      modelArgInsertBefore: '--print',
    },
    pi: {
      id: 'pi',
      command: 'pi',
      run: {
        auto: ['--approve', '-p', '--', '{{prompt}}'],
        prompt: ['-p', '--', '{{prompt}}'],
      },
      resume: {
        auto: ['--approve', '--continue'],
        prompt: ['--continue'],
      },
      modelArgFlag: '--model',
      modelArgInsertBefore: '-p',
    },
    opencode: {
      id: 'opencode',
      command: 'opencode',
      run: {
        auto: ['run', '{{prompt}}'],
        prompt: ['run', '{{prompt}}'],
      },
      resume: {
        auto: ['--continue'],
        prompt: ['--continue'],
      },
      modelArgFlag: '--model',
      modelArgInsertBefore: '{{prompt}}',
      env: {
        auto: {
          OPENCODE_PERMISSION: OPENCODE_ALLOW_ALL_PERMISSION_JSON,
        },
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
    if (clientId === 'codex') {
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
  dirs: { homeDir?: string; workspaceDir: string },
): McpConfigDetectionResult {
  const spec = OFFICIAL_MCP_CLIENT_SPECS.find((s) => s.id === clientId)!
  const homeDir = dirs.homeDir ?? homedir()

  for (const configPath of spec.configPaths({ homeDir, workspaceDir: dirs.workspaceDir })) {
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

export interface BuildLaunchSpecOptions {
  agent: string
  model?: string
  task: TaskPromptInput
  permissions?: AgentPermissionMode
  homeDir?: string
  workspaceDir: string
  customTemplates?: Record<string, CustomAgentTemplate>
}

export interface AgentLaunchSpec {
  agent: string
  model?: string
  permissions: AgentPermissionMode
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  prompt: string
  mcpConfigured: boolean
  detectedConfigPath?: string
  mcpSetupHint?: string
}

export interface BuildResumeSpecOptions {
  agent: string
  worktreePath: string
  permissions?: AgentPermissionMode
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  customTemplates?: Record<string, CustomAgentTemplate>
  taskContext?: {
    projectId?: string
    boardId?: string
    taskId?: string
    taskKey?: string
    runId?: string
    role?: string | null
  }
}

export interface AgentResumeSpec {
  agent: string
  permissions: AgentPermissionMode
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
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

function buildOfficialRunArgs(
  preset: DeclarativeAgentPreset,
  permissions: AgentPermissionMode,
  templateVars: Record<string, string>,
  model?: string,
): string[] {
  const rawArgs = preset.run[permissions]
  const expanded = rawArgs.map((arg) => expandTemplate(arg, templateVars))
  if (model && preset.modelArgFlag) {
    const insertIdx = preset.modelArgInsertBefore
      ? rawArgs.indexOf(preset.modelArgInsertBefore)
      : -1
    if (insertIdx >= 0) {
      expanded.splice(insertIdx, 0, preset.modelArgFlag, model)
    } else {
      expanded.push(preset.modelArgFlag, model)
    }
  }
  return expanded
}

export function buildAgentLaunchSpec(options: BuildLaunchSpecOptions): AgentLaunchSpec {
  const permissions: AgentPermissionMode = options.permissions ?? 'auto'
  const normalizedModel = options.model?.trim() || undefined
  const prompt = buildTaskLaunchPrompt(options.task)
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
    role: options.task.role ?? '',
    model: normalizedModel ?? '',
  }

  if (isOfficialClient(options.agent)) {
    const preset = OFFICIAL_AGENT_PRESETS[options.agent]
    const detection = detectMcpClientConfig(options.agent, {
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      workspaceDir: options.workspaceDir,
    })
    const presetEnv = preset.env?.[permissions] ?? {}
    const mcpSetupHint = detection.configured
      ? undefined
      : `No Supersonic MCP config detected for ${detection.displayName}. Run "supersonic agent setup ${options.agent}" to configure Remote HTTP /mcp.`

    return {
      agent: options.agent,
      ...(normalizedModel ? { model: normalizedModel } : {}),
      permissions,
      command: preset.command,
      args: buildOfficialRunArgs(preset, permissions, templateVars, normalizedModel),
      cwd: options.task.worktreePath,
      env: {
        ...baseEnv,
        ...presetEnv,
      },
      prompt,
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
  const ctx = options.taskContext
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
    role: ctx?.role ?? '',
  }

  if (isOfficialClient(options.agent)) {
    const preset = OFFICIAL_AGENT_PRESETS[options.agent]
    const presetEnv = preset.env?.[permissions] ?? {}
    return {
      agent: options.agent,
      permissions,
      command: preset.command,
      args: preset.resume[permissions].map((arg) => expandTemplate(arg, templateVars)),
      cwd: options.worktreePath,
      env: {
        ...baseEnv,
        ...presetEnv,
      },
      fallbackToShell: false,
    }
  }

  const custom = options.customTemplates?.[options.agent]
  if (custom?.resume && custom.resume.length > 0) {
    const expanded = custom.resume.map((arg) => expandTemplate(arg, templateVars))
    return {
      agent: options.agent,
      permissions,
      command: expanded[0]!,
      args: expanded.slice(1),
      cwd: options.worktreePath,
      env: {
        ...baseEnv,
        ...custom.env,
      },
      fallbackToShell: false,
    }
  }

  return {
    agent: options.agent,
    permissions,
    command: resolveDefaultShell(options.env, options.platform),
    args: [],
    cwd: options.worktreePath,
    env: {
      ...baseEnv,
      ...custom?.env,
    },
    fallbackToShell: true,
  }
}
