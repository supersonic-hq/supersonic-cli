import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'
import {
  DEFAULT_SERVER_URL,
  OFFICIAL_MCP_CLIENTS,
  OFFICIAL_MCP_CLIENT_SPECS,
  PROJECT_CONFIG_FILENAME,
  SupersonicProjectConfigSchema,
  findProjectConfigPath,
  mcpEndpointForServer,
  normalizeServerUrl,
  parseSupersonicProjectConfig,
  resolveGrokHomeDir,
  saveProjectConfig,
  stripJsoncComments,
  type OfficialMcpClientId,
  type SupersonicProjectConfig,
} from '@supersonic/core'
import type { BinaryInstalledChecker } from './runner-wizard'
import { defaultSetupCommandRunner, type SetupCommandRunner } from './setup'

function defaultBinaryInstalledChecker(binary: string): boolean {
  const probe = process.platform === 'win32' ? 'where' : 'which'
  const result = spawnSync(probe, [binary], { stdio: 'ignore' })
  return result.status === 0
}

export const OFFICIAL_SKILLS_REPO = 'supersonic-hq/supersonic-agent-skills'
export const SKILLS_INSTALL_COMMAND: readonly string[] = [
  'npx',
  'skills',
  'add',
  OFFICIAL_SKILLS_REPO,
  '-y',
]

export type AgentSetupScope = 'project' | 'user'
export type AgentSetupMode = 'remote-mcp' | 'cli-only'

export interface AgentClientSetupPlan {
  clientId: OfficialMcpClientId
  displayName: string
  detected: boolean
  mode: AgentSetupMode
  configPath?: string
  action: 'create' | 'update' | 'unchanged' | 'cli-only'
  endpoint?: string
  note?: string
}

export interface SkillsSetupReport {
  repo: string
  command: string[]
  status: 'installed' | 'dry-run' | 'skipped' | 'failed'
  error?: string
}

export interface ProjectConfigSetupReport {
  path: string
  status: 'valid' | 'created' | 'updated' | 'dry-run' | 'missing' | 'invalid'
  config?: SupersonicProjectConfig
  error?: string
}

export interface AgentSetupReport {
  dry_run: boolean
  scope: AgentSetupScope
  mcp_endpoint: string
  clients: AgentClientSetupPlan[]
  skills: SkillsSetupReport
  project_config: ProjectConfigSetupReport
}

export interface AgentSetupOptions {
  args: string[]
  cwd: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  isBinaryInstalled?: BinaryInstalledChecker
  runCommand?: SetupCommandRunner
}

export interface AgentSetupResult {
  exitCode: number
  stdout: string
  stderr: string
}

export const AGENT_SETUP_HELP_TEXT = `Usage:
  supersonic agent setup [claude-code|codex|antigravity|pi|opencode|grok] [options]

Description:
  Detect installed official coding agents, configure native Remote Streamable HTTP
  MCP (https://gosupersonic.sh/mcp) or CLI + Skills mode (default for Pi; opt-in
  via --cli-only for Claude Code, OpenCode, and Grok CLI), install official agent
  skills (supersonic-hq/supersonic-agent-skills), and write or validate
  .supersonic/config.json.

Clients (canonical order):
  claude-code    Claude Code (.mcp.json or ~/.claude.json; supports --cli-only)
  codex          Codex (.codex/config.toml or ~/.codex/config.toml)
  antigravity    Antigravity (.agents/mcp_config.json or ~/.gemini/config/mcp_config.json)
  pi             Pi (CLI + Skills mode by default — zero always-on MCP schema tax)
  opencode       OpenCode (opencode.json or ~/.config/opencode/opencode.json; supports --cli-only)
  grok           Grok CLI (.grok/config.toml or \${GROK_HOME:-~/.grok}/config.toml; supports --cli-only)

Options:
  --cli-only         Use CLI + Skills mode instead of Remote MCP (default for pi; opt-in for claude-code, opencode, grok)
  --scope SCOPE      Where to write client MCP config: project (default) or user
  --project ID       Write/update project_id in .supersonic/config.json
  --board ID         Write/update board_id in .supersonic/config.json
  --server URL       Override Supersonic server URL (default: https://gosupersonic.sh)
  --skip-skills      Skip installing supersonic-hq/supersonic-agent-skills
  --dry-run          Preview all planned changes without writing files or running external commands
  --json             Output machine-readable JSON report
  -h, --help         Show help for agent setup
`

const OPTIONAL_CLI_ONLY_CLIENTS: ReadonlySet<OfficialMcpClientId> = new Set([
  'claude-code',
  'opencode',
  'grok',
])

function supportsCliOnlyMode(clientId: OfficialMcpClientId): boolean {
  return clientId === 'pi' || OPTIONAL_CLI_ONLY_CLIENTS.has(clientId)
}

function isOfficialClientId(value: string | undefined): value is OfficialMcpClientId {
  return value !== undefined && (OFFICIAL_MCP_CLIENTS as readonly string[]).includes(value)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function resolveClientTargetPath(
  clientId: OfficialMcpClientId,
  scope: AgentSetupScope,
  dirs: { homeDir: string; workspaceDir: string; env?: NodeJS.ProcessEnv },
): string | undefined {
  switch (clientId) {
    case 'claude-code':
      return scope === 'user'
        ? join(dirs.homeDir, '.claude.json')
        : join(dirs.workspaceDir, '.mcp.json')
    case 'codex':
      return scope === 'user'
        ? join(dirs.homeDir, '.codex', 'config.toml')
        : join(dirs.workspaceDir, '.codex', 'config.toml')
    case 'antigravity':
      return scope === 'user'
        ? join(dirs.homeDir, '.gemini', 'config', 'mcp_config.json')
        : join(dirs.workspaceDir, '.agents', 'mcp_config.json')
    case 'opencode':
      return scope === 'user'
        ? join(dirs.homeDir, '.config', 'opencode', 'opencode.json')
        : join(dirs.workspaceDir, 'opencode.json')
    case 'grok':
      return scope === 'user'
        ? join(resolveGrokHomeDir(dirs.homeDir, dirs.env), 'config.toml')
        : join(dirs.workspaceDir, '.grok', 'config.toml')
    case 'pi':
      return undefined
    default:
      return undefined
  }
}

function isClientInstalled(
  clientId: OfficialMcpClientId,
  dirs: { homeDir: string; workspaceDir: string; env?: NodeJS.ProcessEnv },
  isBinaryInstalled: BinaryInstalledChecker,
): boolean {
  const spec = OFFICIAL_MCP_CLIENT_SPECS.find((item) => item.id === clientId)!
  if (isBinaryInstalled(spec.binary)) {
    return true
  }
  const probePaths = spec.configPaths(dirs)
  if (probePaths.some((filePath) => existsSync(filePath))) {
    return true
  }
  switch (clientId) {
    case 'claude-code':
      return existsSync(join(dirs.homeDir, '.claude'))
    case 'codex':
      return existsSync(join(dirs.homeDir, '.codex'))
    case 'antigravity':
      return existsSync(join(dirs.homeDir, '.gemini', 'config'))
    case 'pi':
      return existsSync(join(dirs.homeDir, '.pi'))
    case 'opencode':
      return existsSync(join(dirs.homeDir, '.config', 'opencode'))
    case 'grok':
      return existsSync(resolveGrokHomeDir(dirs.homeDir, dirs.env))
    default:
      return false
  }
}

function planAndWriteJsonMcpConfig(
  filePath: string,
  clientId: 'claude-code' | 'antigravity' | 'opencode',
  mcpEndpoint: string,
  dryRun: boolean,
): 'create' | 'update' | 'unchanged' {
  const existed = existsSync(filePath)
  let root: Record<string, unknown> = {}

  if (existed) {
    const raw = readFileSync(filePath, 'utf8')
    const jsonText = clientId === 'opencode' ? stripJsoncComments(raw) : raw
    const parsed: unknown = JSON.parse(jsonText)
    if (!isPlainRecord(parsed)) {
      throw new Error(`Expected a JSON object in ${filePath}`)
    }
    root = { ...parsed }
  }

  let nextRoot: Record<string, unknown>
  if (clientId === 'opencode') {
    const existingMcp = isPlainRecord(root['mcp']) ? { ...root['mcp'] } : {}
    const desired = { type: 'remote', url: mcpEndpoint, enabled: true }
    const current = isPlainRecord(existingMcp['supersonic']) ? existingMcp['supersonic'] : undefined
    if (
      current &&
      current['type'] === desired.type &&
      current['url'] === desired.url &&
      current['enabled'] === desired.enabled
    ) {
      return 'unchanged'
    }
    existingMcp['supersonic'] = desired
    nextRoot = { ...root, mcp: existingMcp }
  } else {
    const existingServers = isPlainRecord(root['mcpServers']) ? { ...root['mcpServers'] } : {}
    const desired =
      clientId === 'antigravity' ? { serverUrl: mcpEndpoint } : { type: 'http', url: mcpEndpoint }
    const current = isPlainRecord(existingServers['supersonic'])
      ? existingServers['supersonic']
      : undefined
    const matches =
      current !== undefined &&
      Object.entries(desired).every(([key, value]) => current[key] === value)
    if (matches) {
      return 'unchanged'
    }
    existingServers['supersonic'] = desired
    nextRoot = { ...root, mcpServers: existingServers }
  }

  if (!dryRun) {
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, `${JSON.stringify(nextRoot, null, 2)}\n`, 'utf8')
  }

  return existed ? 'update' : 'create'
}

function planAndWriteTomlMcpConfig(
  filePath: string,
  mcpEndpoint: string,
  dryRun: boolean,
): 'create' | 'update' | 'unchanged' {
  const existed = existsSync(filePath)
  let root: Record<string, unknown> = {}

  if (existed) {
    const raw = readFileSync(filePath, 'utf8')
    const parsed = parseToml(raw)
    if (isPlainRecord(parsed)) {
      root = { ...parsed }
    }
  }

  const existingServers = isPlainRecord(root['mcp_servers']) ? { ...root['mcp_servers'] } : {}
  const current = isPlainRecord(existingServers['supersonic'])
    ? existingServers['supersonic']
    : undefined

  if (current && current['url'] === mcpEndpoint) {
    return 'unchanged'
  }

  existingServers['supersonic'] = {
    ...current,
    url: mcpEndpoint,
  }
  root['mcp_servers'] = existingServers

  const serialized = `${stringifyToml(root).trimEnd()}\n`
  if (!dryRun) {
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, serialized, 'utf8')
  }

  return existed ? 'update' : 'create'
}

function formatTextReport(report: AgentSetupReport): string {
  const lines: string[] = [
    `Supersonic Agent Setup${report.dry_run ? ' (dry-run)' : ''}`,
    `Scope: ${report.scope} | Remote MCP: ${report.mcp_endpoint}`,
    '',
    'Clients:',
  ]

  if (report.clients.length === 0) {
    lines.push(
      '  (none detected — pass an explicit client: claude-code, codex, antigravity, pi, opencode, or grok)',
    )
  } else {
    for (const client of report.clients) {
      const modeLabel =
        client.mode === 'cli-only'
          ? 'CLI + Skills mode (no always-on MCP)'
          : `Remote HTTP MCP -> ${client.configPath ?? ''}`
      const actionLabel = report.dry_run ? `[dry-run: ${client.action}]` : `[${client.action}]`
      lines.push(`  - ${client.displayName} (${client.clientId}): ${actionLabel} ${modeLabel}`)
      if (client.note) {
        lines.push(`      ${client.note}`)
      }
    }
  }

  lines.push('', 'Official Agent Skills:')
  lines.push(
    `  - ${report.skills.repo}: [${report.skills.status}] ${report.skills.command.join(' ')}`,
  )
  if (report.skills.error) {
    lines.push(`      error: ${report.skills.error}`)
  }

  lines.push('', `Project Config (${PROJECT_CONFIG_FILENAME}):`)
  lines.push(`  - ${report.project_config.path}: [${report.project_config.status}]`)
  if (report.project_config.config) {
    lines.push(
      `      project_id=${report.project_config.config.project_id}${report.project_config.config.board_id ? ` board_id=${report.project_config.config.board_id}` : ''}`,
    )
  }
  if (report.project_config.error) {
    lines.push(`      ${report.project_config.error}`)
  }

  lines.push(
    '',
    'Next steps:',
    '  1. Authenticate the CLI if needed: supersonic login',
    '  2. Sign in to Supersonic MCP in your agent client (or use supersonic tasks/docs/boards --json in CLI + Skills mode).',
    '  3. Note: "supersonic mcp" is available as a stdio fallback only for hosts without Remote Streamable HTTP MCP.',
  )

  return `${lines.join('\n')}\n`
}

export async function runAgentSetupCommand(options: AgentSetupOptions): Promise<AgentSetupResult> {
  const jsonHint = options.args.includes('--json')

  const fail = (code: string, message: string): AgentSetupResult => {
    if (jsonHint) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${JSON.stringify({ error: { code, message } }, null, 2)}\n`,
      }
    }
    return { exitCode: 1, stdout: '', stderr: `${message}\n` }
  }

  try {
    const args = options.args
    if (args.includes('-h') || args.includes('--help')) {
      return { exitCode: 0, stdout: AGENT_SETUP_HELP_TEXT, stderr: '' }
    }

    let dryRun = false
    let jsonMode = false
    let cliOnly = false
    let skipSkills = false
    let scope: AgentSetupScope = 'project'
    let projectIdArg: string | undefined
    let boardIdArg: string | undefined
    let serverUrlArg: string | undefined
    const positionals: string[] = []

    for (let i = 0; i < args.length; i += 1) {
      const token = args[i]!
      if (token === '--dry-run') {
        dryRun = true
      } else if (token === '--json') {
        jsonMode = true
      } else if (token === '--cli-only') {
        cliOnly = true
      } else if (token === '--skip-skills') {
        skipSkills = true
      } else if (token === '--scope') {
        const next = args[i + 1]
        if (next !== 'project' && next !== 'user') {
          return fail('invalid_scope', `Invalid --scope "${next ?? ''}". Expected project or user.`)
        }
        scope = next
        i += 1
      } else if (token === '--project') {
        const next = args[i + 1]
        if (!next) {
          return fail('missing_flag_value', 'Missing value for --project')
        }
        projectIdArg = next
        i += 1
      } else if (token === '--board') {
        const next = args[i + 1]
        if (!next) {
          return fail('missing_flag_value', 'Missing value for --board')
        }
        boardIdArg = next
        i += 1
      } else if (token === '--server') {
        const next = args[i + 1]
        if (!next) {
          return fail('missing_flag_value', 'Missing value for --server')
        }
        serverUrlArg = next
        i += 1
      } else if (token.startsWith('-')) {
        return fail('unknown_flag', `Unknown option "${token}" for "supersonic agent setup".`)
      } else {
        positionals.push(token)
      }
    }

    const explicitClient = positionals[0]
    if (positionals.length > 1) {
      return fail(
        'too_many_args',
        'Expected at most one client name: claude-code, codex, antigravity, pi, opencode, or grok.',
      )
    }
    if (explicitClient !== undefined && !isOfficialClientId(explicitClient)) {
      return fail(
        'unknown_client',
        `Unknown agent client "${explicitClient}". Supported clients: ${OFFICIAL_MCP_CLIENTS.join(', ')}.`,
      )
    }

    if (cliOnly && explicitClient !== undefined && !supportsCliOnlyMode(explicitClient)) {
      return fail(
        'cli_only_unsupported',
        `--cli-only is supported for pi (default), claude-code, opencode, and grok—not ${explicitClient}.`,
      )
    }

    const homeDir = options.homeDir ?? homedir()
    const effectiveEnv = options.env ?? (options.homeDir === undefined ? process.env : undefined)
    const isBinaryInstalled = options.isBinaryInstalled ?? defaultBinaryInstalledChecker
    const runCommand = options.runCommand ?? defaultSetupCommandRunner
    const dirs = {
      homeDir,
      workspaceDir: options.cwd,
      ...(effectiveEnv ? { env: effectiveEnv } : {}),
    }

    const serverUrl = normalizeServerUrl(serverUrlArg ?? DEFAULT_SERVER_URL)
    const mcpEndpoint = mcpEndpointForServer(serverUrl)

    const targetClients: OfficialMcpClientId[] = explicitClient
      ? [explicitClient]
      : OFFICIAL_MCP_CLIENTS.filter((clientId) =>
          isClientInstalled(clientId, dirs, isBinaryInstalled),
        )

    const clientReports: AgentClientSetupPlan[] = []
    for (const clientId of targetClients) {
      const spec = OFFICIAL_MCP_CLIENT_SPECS.find((item) => item.id === clientId)!
      const detected = isClientInstalled(clientId, dirs, isBinaryInstalled)

      const useCliOnly = clientId === 'pi' || (cliOnly && OPTIONAL_CLI_ONLY_CLIENTS.has(clientId))

      if (useCliOnly) {
        clientReports.push({
          clientId,
          displayName: spec.displayName,
          detected,
          mode: 'cli-only',
          action: 'cli-only',
          note: 'Use "supersonic tasks|docs|boards|search --json" with official skills (zero always-on MCP token overhead).',
        })
        continue
      }

      const configPath = resolveClientTargetPath(clientId, scope, dirs)!
      const action =
        clientId === 'codex' || clientId === 'grok'
          ? planAndWriteTomlMcpConfig(configPath, mcpEndpoint, dryRun)
          : planAndWriteJsonMcpConfig(configPath, clientId, mcpEndpoint, dryRun)

      clientReports.push({
        clientId,
        displayName: spec.displayName,
        detected,
        mode: 'remote-mcp',
        configPath,
        action,
        endpoint: mcpEndpoint,
      })
    }

    let skillsReport: SkillsSetupReport
    if (skipSkills) {
      skillsReport = {
        repo: OFFICIAL_SKILLS_REPO,
        command: [...SKILLS_INSTALL_COMMAND],
        status: 'skipped',
      }
    } else if (dryRun) {
      skillsReport = {
        repo: OFFICIAL_SKILLS_REPO,
        command: [...SKILLS_INSTALL_COMMAND],
        status: 'dry-run',
      }
    } else {
      const result = await runCommand(SKILLS_INSTALL_COMMAND[0]!, SKILLS_INSTALL_COMMAND.slice(1))
      if (result.ok) {
        skillsReport = {
          repo: OFFICIAL_SKILLS_REPO,
          command: [...SKILLS_INSTALL_COMMAND],
          status: 'installed',
        }
      } else {
        skillsReport = {
          repo: OFFICIAL_SKILLS_REPO,
          command: [...SKILLS_INSTALL_COMMAND],
          status: 'failed',
          error: (result.stderr || result.stdout || `exit code ${String(result.exitCode)}`).trim(),
        }
      }
    }

    const existingConfigPath = findProjectConfigPath(options.cwd)
    const targetRepoRoot = existingConfigPath ? dirname(dirname(existingConfigPath)) : options.cwd
    const targetConfigPath = existingConfigPath ?? join(options.cwd, PROJECT_CONFIG_FILENAME)
    let projectConfigReport: ProjectConfigSetupReport

    if (projectIdArg !== undefined) {
      let existingData: Partial<SupersonicProjectConfig> = {}
      if (existingConfigPath) {
        try {
          existingData = parseSupersonicProjectConfig(readFileSync(existingConfigPath, 'utf8'))
        } catch {
          existingData = {}
        }
      }
      const nextConfig = SupersonicProjectConfigSchema.parse({
        ...existingData,
        project_id: projectIdArg,
        ...(boardIdArg !== undefined ? { board_id: boardIdArg } : {}),
        ...(serverUrlArg !== undefined ? { server_url: serverUrl } : {}),
      })
      if (dryRun) {
        projectConfigReport = {
          path: targetConfigPath,
          status: 'dry-run',
          config: nextConfig,
        }
      } else {
        const savedPath = saveProjectConfig(targetRepoRoot, nextConfig)
        projectConfigReport = {
          path: savedPath,
          status: existingConfigPath ? 'updated' : 'created',
          config: nextConfig,
        }
      }
    } else if (existingConfigPath) {
      try {
        const parsed = parseSupersonicProjectConfig(readFileSync(existingConfigPath, 'utf8'))
        if (boardIdArg !== undefined) {
          const nextConfig = SupersonicProjectConfigSchema.parse({
            ...parsed,
            board_id: boardIdArg,
            ...(serverUrlArg !== undefined ? { server_url: serverUrl } : {}),
          })
          if (dryRun) {
            projectConfigReport = {
              path: existingConfigPath,
              status: 'dry-run',
              config: nextConfig,
            }
          } else {
            const savedPath = saveProjectConfig(targetRepoRoot, nextConfig)
            projectConfigReport = {
              path: savedPath,
              status: 'updated',
              config: nextConfig,
            }
          }
        } else {
          projectConfigReport = {
            path: existingConfigPath,
            status: 'valid',
            config: parsed,
          }
        }
      } catch (err) {
        projectConfigReport = {
          path: existingConfigPath,
          status: 'invalid',
          error: err instanceof Error ? err.message : String(err),
        }
      }
    } else {
      projectConfigReport = {
        path: targetConfigPath,
        status: 'missing',
        error: `No ${PROJECT_CONFIG_FILENAME} found. Pass --project <uuid> [--board <uuid>] to write one, or run "supersonic projects list" after "supersonic login".`,
      }
    }

    const report: AgentSetupReport = {
      dry_run: dryRun,
      scope,
      mcp_endpoint: mcpEndpoint,
      clients: clientReports,
      skills: skillsReport,
      project_config: projectConfigReport,
    }

    const hasFailure = skillsReport.status === 'failed' || projectConfigReport.status === 'invalid'

    return {
      exitCode: hasFailure ? 1 : 0,
      stdout: jsonMode ? `${JSON.stringify(report, null, 2)}\n` : formatTextReport(report),
      stderr: '',
    }
  } catch (err) {
    return fail('agent_setup_error', err instanceof Error ? err.message : String(err))
  }
}
