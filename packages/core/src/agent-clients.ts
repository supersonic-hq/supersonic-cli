import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { z } from 'zod'
import type { AgentPermissionMode, CustomAgentTemplate } from './config'

export type AgentLaunchMode = 'interactive' | 'headless'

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
    `- worktree: ${input.worktreePath}`,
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
  task: TaskPromptInput
  mode?: AgentLaunchMode
  permissions?: AgentPermissionMode
  homeDir?: string
  workspaceDir: string
  supersonicBin?: string
  customTemplates?: Record<string, CustomAgentTemplate>
}

export interface AgentLaunchSpec {
  agent: string
  mode: AgentLaunchMode
  permissions: AgentPermissionMode
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  prompt: string
  autoWiredBridge: boolean
  detectedConfigPath?: string
}

function isOfficialClient(agent: string): agent is OfficialMcpClientId {
  return (OFFICIAL_MCP_CLIENTS as readonly string[]).includes(agent)
}

function expandTemplate(template: string, vars: Record<string, string>): string {
  return template.replaceAll(/\{\{([a-z_]+)\}\}/g, (_match, key: string) => vars[key] ?? '')
}

export function buildAgentLaunchSpec(options: BuildLaunchSpecOptions): AgentLaunchSpec {
  const mode: AgentLaunchMode = options.mode ?? 'interactive'
  const permissions: AgentPermissionMode = options.permissions ?? 'auto'
  const supersonicBin = options.supersonicBin ?? 'supersonic'
  const prompt = buildTaskLaunchPrompt(options.task)
  const bridgeCmd = `${supersonicBin} mcp --run-id ${options.task.runId}`
  const baseEnv: Record<string, string> = {
    SUPERSONIC_RUN_ID: options.task.runId,
    SUPERSONIC_PROJECT_ID: options.task.projectId,
    SUPERSONIC_BOARD_ID: options.task.boardId,
    SUPERSONIC_TASK_ID: options.task.taskId,
    SUPERSONIC_TASK_KEY: options.task.taskKey,
    ...(options.task.role ? { SUPERSONIC_ROLE: options.task.role } : {}),
  }

  if (isOfficialClient(options.agent)) {
    const detection = detectMcpClientConfig(options.agent, {
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      workspaceDir: options.workspaceDir,
    })
    const autoWiredBridge = !detection.configured
    const bridgeConfigJson = JSON.stringify({
      mcpServers: {
        supersonic: {
          command: supersonicBin,
          args: ['mcp', '--run-id', options.task.runId],
        },
      },
    })

    const env: Record<string, string> = {
      ...baseEnv,
      ...(autoWiredBridge ? { SUPERSONIC_MCP_BRIDGE_COMMAND: bridgeCmd } : {}),
    }

    switch (options.agent) {
      case 'claude-code': {
        // Claude Code has no documented session-scoped CLI flag to bypass its
        // interactive folder-trust dialog (even --dangerously-skip-permissions
        // prompts on unseen worktrees), and Supersonic never mutates ~/.claude.json.
        // Use --headless (-p / --print) for zero-prompt Claude worktrees, or rely on
        // OSC 7501 / Workers tab attention surfacing in interactive PTY mode.
        const autoFlags = permissions === 'auto' ? ['--dangerously-skip-permissions'] : []
        const bridgeFlags = autoWiredBridge ? ['--mcp-config', bridgeConfigJson] : []
        const promptFlags = mode === 'headless' ? ['--print', prompt] : [prompt]
        return {
          agent: options.agent,
          mode,
          permissions,
          command: 'claude',
          args: [...autoFlags, ...bridgeFlags, ...promptFlags],
          cwd: options.task.worktreePath,
          env,
          prompt,
          autoWiredBridge,
          ...(detection.configPath ? { detectedConfigPath: detection.configPath } : {}),
        }
      }
      case 'codex': {
        const bridgeFlags = autoWiredBridge
          ? [
              '-c',
              `mcp_servers.supersonic.command=${JSON.stringify(supersonicBin)}`,
              '-c',
              `mcp_servers.supersonic.args=${JSON.stringify(['mcp', '--run-id', options.task.runId])}`,
            ]
          : []
        const trustFlags =
          permissions === 'auto' && mode === 'interactive'
            ? [
                '-c',
                `projects={${JSON.stringify(options.task.worktreePath)}={trust_level="trusted"}}`,
              ]
            : []
        const permissionFlags =
          permissions === 'auto'
            ? ['--dangerously-bypass-approvals-and-sandbox']
            : mode === 'headless'
              ? ['--sandbox', 'workspace-write']
              : ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request']
        const args =
          mode === 'headless'
            ? ['exec', ...permissionFlags, ...bridgeFlags, prompt]
            : [...permissionFlags, ...trustFlags, ...bridgeFlags, prompt]
        return {
          agent: options.agent,
          mode,
          permissions,
          command: 'codex',
          args,
          cwd: options.task.worktreePath,
          env,
          prompt,
          autoWiredBridge,
          ...(detection.configPath ? { detectedConfigPath: detection.configPath } : {}),
        }
      }
      case 'antigravity': {
        const autoFlags =
          permissions === 'auto' ? ['--dangerously-skip-permissions', '--mode', 'auto'] : []
        const trustFlags =
          permissions === 'auto' && mode === 'interactive'
            ? ['--settings', JSON.stringify({ trustedWorkspaces: [options.task.worktreePath] })]
            : []
        const promptFlags =
          mode === 'headless' ? ['--print', prompt] : ['--prompt-interactive', prompt]
        return {
          agent: options.agent,
          mode,
          permissions,
          command: 'agy',
          args: [...autoFlags, ...trustFlags, ...promptFlags],
          cwd: options.task.worktreePath,
          env,
          prompt,
          autoWiredBridge,
          ...(detection.configPath ? { detectedConfigPath: detection.configPath } : {}),
        }
      }
      case 'pi': {
        const autoFlags = permissions === 'auto' ? ['--approve'] : []
        const promptFlags = mode === 'headless' ? ['-p', '--', prompt] : ['--', prompt]
        return {
          agent: options.agent,
          mode,
          permissions,
          command: 'pi',
          args: [...autoFlags, ...promptFlags],
          cwd: options.task.worktreePath,
          env,
          prompt,
          autoWiredBridge,
          ...(detection.configPath ? { detectedConfigPath: detection.configPath } : {}),
        }
      }
      case 'opencode': {
        const autoFlags = permissions === 'auto' ? ['--auto'] : []
        const args =
          mode === 'headless' ? ['run', ...autoFlags, prompt] : [...autoFlags, '--prompt', prompt]
        const opencodeConfig: Record<string, unknown> = {}
        if (autoWiredBridge) {
          opencodeConfig['mcp'] = {
            servers: {
              supersonic: {
                type: 'local',
                command: [supersonicBin, 'mcp', '--run-id', options.task.runId],
              },
            },
          }
        }
        if (permissions === 'auto') {
          opencodeConfig['permissions'] = [{ action: '*', resource: '*', effect: 'allow' }]
        }
        const hasOpencodeConfig = Object.keys(opencodeConfig).length > 0
        return {
          agent: options.agent,
          mode,
          permissions,
          command: 'opencode',
          args,
          cwd: options.task.worktreePath,
          env: {
            ...env,
            ...(hasOpencodeConfig
              ? { OPENCODE_CONFIG_CONTENT: JSON.stringify(opencodeConfig) }
              : {}),
          },
          prompt,
          autoWiredBridge,
          ...(detection.configPath ? { detectedConfigPath: detection.configPath } : {}),
        }
      }
    }
  }

  const custom = options.customTemplates?.[options.agent]
  if (!custom) {
    throw new Error(
      `Unknown agent preset "${options.agent}". Expected one of ${OFFICIAL_MCP_CLIENTS.join(', ')} or a configured custom template.`,
    )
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
    mcp_bridge_cmd: bridgeCmd,
  }

  return {
    agent: options.agent,
    mode,
    permissions,
    command: expandTemplate(custom.command, templateVars),
    args: custom.args.map((arg) => expandTemplate(arg, templateVars)),
    cwd: options.task.worktreePath,
    env: {
      ...baseEnv,
      SUPERSONIC_MCP_BRIDGE_COMMAND: bridgeCmd,
      ...custom.env,
    },
    prompt,
    autoWiredBridge: true,
  }
}

function insertBeforePrompt(
  args: readonly string[],
  prompt: string,
  flag: string,
  anchor?: string,
): string[] {
  const next = [...args]
  if (anchor !== undefined) {
    const anchorIdx = next.lastIndexOf(anchor)
    if (anchorIdx !== -1) {
      next.splice(anchorIdx, 0, flag)
      return next
    }
  }
  const promptIdx = next.lastIndexOf(prompt)
  if (promptIdx !== -1) {
    next.splice(promptIdx, 0, flag)
    return next
  }
  next.push(flag)
  return next
}

export function toHeadlessLaunchSpec(spec: AgentLaunchSpec): AgentLaunchSpec {
  if (spec.mode === 'headless') {
    return spec
  }

  if (!isOfficialClient(spec.agent)) {
    return { ...spec, mode: 'headless' }
  }

  const officialSpec = OFFICIAL_MCP_CLIENT_SPECS.find((entry) => entry.id === spec.agent)
  if (!officialSpec || spec.command !== officialSpec.binary) {
    return { ...spec, mode: 'headless' }
  }

  let nextArgs: string[]
  switch (spec.agent) {
    case 'claude-code':
      nextArgs = spec.args.includes('--print')
        ? [...spec.args]
        : insertBeforePrompt(spec.args, spec.prompt, '--print')
      break
    case 'codex': {
      const filtered: string[] = []
      for (let i = 0; i < spec.args.length; i += 1) {
        if (spec.args[i] === '--ask-for-approval') {
          i += 1
          continue
        }
        if (spec.args[i] === '-c' && spec.args[i + 1]?.startsWith('projects=')) {
          i += 1
          continue
        }
        filtered.push(spec.args[i]!)
      }
      nextArgs = filtered[0] === 'exec' ? filtered : ['exec', ...filtered]
      break
    }
    case 'antigravity': {
      const stripped: string[] = []
      for (let i = 0; i < spec.args.length; i += 1) {
        if (spec.args[i] === '--settings' && i + 1 < spec.args.length) {
          i += 1
          continue
        }
        stripped.push(spec.args[i]!)
      }
      const idx = stripped.indexOf('--prompt-interactive')
      if (idx !== -1) {
        nextArgs = [...stripped]
        nextArgs[idx] = '--print'
      } else if (stripped.includes('--print')) {
        nextArgs = [...stripped]
      } else {
        nextArgs = insertBeforePrompt(stripped, spec.prompt, '--print')
      }
      break
    }
    case 'pi':
      nextArgs = spec.args.includes('-p')
        ? [...spec.args]
        : insertBeforePrompt(spec.args, spec.prompt, '-p', '--')
      break
    case 'opencode': {
      if (spec.args[0] === 'run') {
        nextArgs = [...spec.args]
      } else {
        const idx = spec.args.indexOf('--prompt')
        if (idx !== -1) {
          nextArgs = ['run', ...spec.args.slice(0, idx), ...spec.args.slice(idx + 1)]
        } else {
          nextArgs = ['run', ...spec.args]
        }
      }
      break
    }
  }

  return {
    ...spec,
    mode: 'headless',
    args: nextArgs,
  }
}
