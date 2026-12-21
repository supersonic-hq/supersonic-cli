import { accessSync, constants, statSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import {
  OFFICIAL_MCP_CLIENT_SPECS,
  detectAllMcpClients,
  saveUserConfig,
  type BoardSnapshot,
  type OfficialMcpClientId,
  type RoleRunnerConfig,
  type SupersonicUserConfig,
} from '@supersonic/core'

export type BinaryInstalledChecker = (binary: string) => boolean

export interface DetectedAgentOption {
  id: string
  displayName: string
  binary: string
  installed: boolean
  mcpConfigured: boolean
  isCustom: boolean
  configPath?: string
}

export interface RunnerWizardOptions {
  board: BoardSnapshot['board']
  userConfig: SupersonicUserConfig
  configDir: string
  workspaceDir: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  input: Readable
  output: Writable
  signal?: AbortSignal
  isBinaryInstalled?: BinaryInstalledChecker
}

export type RunnerWizardResult =
  | {
      status: 'saved'
      configPath: string
      config: SupersonicUserConfig
      startRunner: boolean
    }
  | {
      status: 'skipped_all'
      startRunner: false
    }
  | {
      status: 'cancelled'
      startRunner: false
    }

const DEFAULT_FALLBACK_ROLES = ['developer', 'reviewer'] as const

class WizardCancelledError extends Error {
  constructor(message = 'Runner setup cancelled.') {
    super(message)
    this.name = 'WizardCancelledError'
  }
}

export function isTtyStream(stream: Readable | Writable): boolean {
  return 'isTTY' in stream && Boolean((stream as { isTTY?: unknown }).isTTY)
}

export function isInteractiveTty(input: Readable, output: Writable): boolean {
  return isTtyStream(input) && isTtyStream(output)
}

export function isBinaryOnPath(
  binary: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathEnv = platform === 'win32' ? (env['PATH'] ?? env['Path'] ?? '') : (env['PATH'] ?? '')
  if (!pathEnv) {
    return false
  }

  const sep = platform === 'win32' ? ';' : ':'
  const dirs = pathEnv
    .split(sep)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)

  const extensions =
    platform === 'win32'
      ? (env['PATHEXT'] ?? '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .map((ext) => ext.trim())
          .filter((ext) => ext.length > 0)
      : ['']

  for (const dir of dirs) {
    const candidates =
      platform === 'win32'
        ? [
            binary,
            ...extensions.map((ext) => `${binary}${ext.toLowerCase()}`),
            ...extensions.map((ext) => `${binary}${ext.toUpperCase()}`),
          ]
        : [binary]

    for (const name of candidates) {
      const candidatePath = join(dir, name)
      try {
        const stats = statSync(candidatePath)
        if (!stats.isFile()) {
          continue
        }
        if (platform !== 'win32') {
          accessSync(candidatePath, constants.X_OK)
        }
        return true
      } catch {
        // Not present or not executable; keep searching PATH.
      }
    }
  }

  return false
}

export function detectAvailableAgents(options: {
  workspaceDir: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  customTemplates?: SupersonicUserConfig['custom_templates']
  isBinaryInstalled?: BinaryInstalledChecker
}): DetectedAgentOption[] {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const checkInstalled =
    options.isBinaryInstalled ?? ((bin: string) => isBinaryOnPath(bin, env, platform))

  const mcpDetections = detectAllMcpClients({
    workspaceDir: options.workspaceDir,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
  })
  const mcpById = new Map<OfficialMcpClientId, (typeof mcpDetections)[number]>(
    mcpDetections.map((entry) => [entry.clientId, entry]),
  )

  const detected: DetectedAgentOption[] = OFFICIAL_MCP_CLIENT_SPECS.map((spec) => {
    const mcp = mcpById.get(spec.id)
    return {
      id: spec.id,
      displayName: spec.displayName,
      binary: spec.binary,
      installed: checkInstalled(spec.binary),
      mcpConfigured: mcp?.configured ?? false,
      isCustom: false,
      ...(mcp?.configPath ? { configPath: mcp.configPath } : {}),
    }
  })

  const customNames = Object.keys(options.customTemplates ?? {}).toSorted((a, b) =>
    a.localeCompare(b),
  )
  for (const name of customNames) {
    const tpl = options.customTemplates?.[name]
    if (!tpl) {
      continue
    }
    detected.push({
      id: name,
      displayName: `${name} (custom)`,
      binary: tpl.command,
      installed: checkInstalled(tpl.command),
      mcpConfigured: false,
      isCustom: true,
    })
  }

  return detected
}

export function discoverBoardRoles(board: BoardSnapshot['board']): {
  roles: string[]
  usedFallback: boolean
} {
  const seen = new Set<string>()
  const roles: string[] = []

  for (const role of board.roles) {
    const trimmed = role.trim()
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed)
      roles.push(trimmed)
    }
  }

  for (const stage of Object.values(board.statuses)) {
    const stageRole = stage.role?.trim()
    if (stageRole && !seen.has(stageRole)) {
      seen.add(stageRole)
      roles.push(stageRole)
    }
  }

  if (roles.length === 0) {
    return { roles: [...DEFAULT_FALLBACK_ROLES], usedFallback: true }
  }

  return { roles, usedFallback: false }
}

export function pickDefaultAgentForRole(options: {
  existingRole?: RoleRunnerConfig
  defaultAgent?: string
  agents: readonly DetectedAgentOption[]
}): string | null {
  if (options.existingRole?.agent) {
    return options.existingRole.agent
  }

  if (options.defaultAgent) {
    const configuredDefault = options.agents.find((agent) => agent.id === options.defaultAgent)
    if (
      configuredDefault &&
      (configuredDefault.installed || configuredDefault.mcpConfigured || configuredDefault.isCustom)
    ) {
      return configuredDefault.id
    }
  }

  const installedAndConfigured = options.agents.find(
    (agent) => !agent.isCustom && agent.installed && agent.mcpConfigured,
  )
  if (installedAndConfigured) {
    return installedAndConfigured.id
  }

  const installedOfficial = options.agents.find((agent) => !agent.isCustom && agent.installed)
  if (installedOfficial) {
    return installedOfficial.id
  }

  const mcpConfiguredOfficial = options.agents.find(
    (agent) => !agent.isCustom && agent.mcpConfigured,
  )
  if (mcpConfiguredOfficial) {
    return mcpConfiguredOfficial.id
  }

  if (options.defaultAgent) {
    return options.defaultAgent
  }

  return null
}

function formatAgentStatusBadge(agent: DetectedAgentOption): string {
  if (agent.isCustom) {
    return agent.installed ? '[custom, installed]' : '[custom template]'
  }
  if (agent.installed && agent.mcpConfigured) {
    return '[installed, MCP configured]'
  }
  if (agent.installed) {
    return '[installed, auto-bridge ready]'
  }
  if (agent.mcpConfigured) {
    return '[not on PATH, MCP configured]'
  }
  return '[not found on PATH]'
}

function parseAgentChoice(
  raw: string,
  defaultChoice: string | null,
  agents: readonly DetectedAgentOption[],
): { ok: true; value: string | null } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (trimmed === '') {
    return { ok: true, value: defaultChoice }
  }

  const lower = trimmed.toLowerCase()
  if (lower === '0' || lower === 'skip' || lower === 's' || lower === 'none' || lower === 'n') {
    return { ok: true, value: null }
  }

  if (/^\d+$/.test(trimmed)) {
    const index = Number(trimmed)
    if (index >= 1 && index <= agents.length) {
      return { ok: true, value: agents[index - 1]!.id }
    }
    return {
      ok: false,
      error: `Invalid selection "${trimmed}". Enter 1-${String(agents.length)}, an agent id, or 0/skip.`,
    }
  }

  const matched = agents.find(
    (agent) => agent.id.toLowerCase() === lower || agent.displayName.toLowerCase() === lower,
  )
  if (matched) {
    return { ok: true, value: matched.id }
  }

  return {
    ok: false,
    error: `Unknown agent "${trimmed}". Enter 1-${String(agents.length)}, an agent id (${agents.map((a) => a.id).join(', ')}), or 0/skip.`,
  }
}

function parseConcurrency(
  raw: string,
  defaultValue: number,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (trimmed === '') {
    return { ok: true, value: defaultValue }
  }
  if (/^[1-9]\d*$/.test(trimmed)) {
    return { ok: true, value: Number(trimmed) }
  }
  return {
    ok: false,
    error: `Invalid concurrency "${trimmed}". Enter a positive integer (e.g. 1 or 2).`,
  }
}

function parseYesNo(
  raw: string,
  defaultValue: boolean,
): { ok: true; value: boolean } | { ok: false; error: string } {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === '') {
    return { ok: true, value: defaultValue }
  }
  if (trimmed === 'y' || trimmed === 'yes' || trimmed === 'true') {
    return { ok: true, value: true }
  }
  if (trimmed === 'n' || trimmed === 'no' || trimmed === 'false') {
    return { ok: true, value: false }
  }
  return {
    ok: false,
    error: `Invalid answer "${raw.trim()}". Enter y or n.`,
  }
}

interface PromptSession {
  ask(prompt: string): Promise<string>
  close(): void
}

function createPromptSession(options: {
  input: Readable
  output: Writable
  signal?: AbortSignal
}): PromptSession {
  const terminal = isTtyStream(options.input)
  const rl = createInterface({
    input: options.input,
    output: options.output,
    terminal,
  })

  const lineQueue: string[] = []
  let waiter: { resolve: (line: string) => void; reject: (err: Error) => void } | null = null
  let cancelled = false
  let closed = false

  const failWaiter = (err: Error) => {
    const active = waiter
    waiter = null
    active?.reject(err)
  }

  const onLine = (line: string) => {
    if (cancelled) {
      return
    }
    if (waiter) {
      const active = waiter
      waiter = null
      active.resolve(line)
      return
    }
    lineQueue.push(line)
  }

  const onSigint = () => {
    cancelled = true
    lineQueue.length = 0
    rl.close()
    failWaiter(new WizardCancelledError('Runner setup cancelled (Ctrl+C).'))
  }

  const onClose = () => {
    closed = true
    if (waiter) {
      failWaiter(
        new WizardCancelledError(
          cancelled ? 'Runner setup cancelled (Ctrl+C).' : 'Input closed before setup completed.',
        ),
      )
    }
  }

  const onAbort = () => {
    cancelled = true
    lineQueue.length = 0
    rl.close()
    failWaiter(new WizardCancelledError('Runner setup cancelled.'))
  }

  rl.on('line', onLine)
  rl.on('SIGINT', onSigint)
  rl.on('close', onClose)
  options.signal?.addEventListener('abort', onAbort, { once: true })

  return {
    ask(prompt: string): Promise<string> {
      if (cancelled || options.signal?.aborted) {
        return Promise.reject(new WizardCancelledError())
      }
      if (lineQueue.length > 0) {
        options.output.write(prompt)
        return Promise.resolve(lineQueue.shift()!)
      }
      if (closed) {
        options.output.write(prompt)
        return Promise.reject(new WizardCancelledError('Input closed before setup completed.'))
      }
      return new Promise<string>((resolveLine, rejectLine) => {
        waiter = { resolve: resolveLine, reject: rejectLine }
        rl.setPrompt(prompt)
        rl.prompt(true)
      })
    },
    close(): void {
      options.signal?.removeEventListener('abort', onAbort)
      rl.off('line', onLine)
      rl.off('SIGINT', onSigint)
      rl.off('close', onClose)
      if (!closed) {
        rl.close()
      }
    },
  }
}

export async function runRunnerSetupWizard(
  options: RunnerWizardOptions,
): Promise<RunnerWizardResult> {
  const { board, userConfig, configDir, output } = options
  const agents = detectAvailableAgents({
    workspaceDir: options.workspaceDir,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    customTemplates: userConfig.custom_templates,
    ...(options.isBinaryInstalled ? { isBinaryInstalled: options.isBinaryInstalled } : {}),
  })
  const { roles: boardRoles, usedFallback } = discoverBoardRoles(board)

  const writeLine = (line = '') => {
    output.write(`${line}\n`)
  }

  writeLine('')
  writeLine('Supersonic Runner Setup')
  writeLine(
    `Board: ${board.name}${board.key ? ` (${board.key})` : ''} — roles: ${boardRoles.join(', ')}`,
  )
  if (usedFallback) {
    writeLine('Note: board reported no explicit roles; using default roles (developer, reviewer).')
  }
  writeLine('')
  writeLine('Detected coding agents:')
  agents.forEach((agent, index) => {
    const label = `${String(index + 1)}. ${agent.id} (${agent.displayName})`
    writeLine(`  ${label.padEnd(32)} ${formatAgentStatusBadge(agent)}`)
  })
  writeLine('  0. skip                          [opt out for this role]')
  writeLine('')
  writeLine(
    'Configure each role below (press Enter for defaults, choose 0/skip to opt out, or Ctrl+C to cancel).',
  )

  const session = createPromptSession({
    input: options.input,
    output: options.output,
    ...(options.signal ? { signal: options.signal } : {}),
  })

  try {
    const configuredForBoard: Record<string, RoleRunnerConfig> = {}
    let firstConfiguredAgent: string | undefined

    for (const role of boardRoles) {
      const existingRole = userConfig.runner.roles[role]
      const defaultAgentChoice = pickDefaultAgentForRole({
        ...(existingRole ? { existingRole } : {}),
        ...(userConfig.default_agent ? { defaultAgent: userConfig.default_agent } : {}),
        agents,
      })

      writeLine('')
      writeLine(`Role: ${role}`)

      let chosenAgent: string | null
      const defaultDisplay = defaultAgentChoice ?? 'skip'
      for (;;) {
        const answer = await session.ask(
          `  Agent for "${role}" [default: ${defaultDisplay}] (1-${String(agents.length)}, agent id, or 0/skip): `,
        )
        const parsed = parseAgentChoice(answer, defaultAgentChoice, agents)
        if (parsed.ok) {
          chosenAgent = parsed.value
          break
        }
        writeLine(`  ${parsed.error}`)
      }

      if (chosenAgent === null) {
        writeLine(`  Skipping role "${role}".`)
        continue
      }

      const defaultConcurrency = existingRole?.max_concurrency ?? 1
      let maxConcurrency: number
      for (;;) {
        const answer = await session.ask(
          `  Max concurrency for "${role}" [${String(defaultConcurrency)}]: `,
        )
        const parsed = parseConcurrency(answer, defaultConcurrency)
        if (parsed.ok) {
          maxConcurrency = parsed.value
          break
        }
        writeLine(`  ${parsed.error}`)
      }

      const defaultWorktree = existingRole?.worktree ?? true
      const worktreeHint = defaultWorktree ? 'Y/n' : 'y/N'
      let useWorktree: boolean
      for (;;) {
        const answer = await session.ask(
          `  Use isolated Git worktree for "${role}"? [${worktreeHint}]: `,
        )
        const parsed = parseYesNo(answer, defaultWorktree)
        if (parsed.ok) {
          useWorktree = parsed.value
          break
        }
        writeLine(`  ${parsed.error}`)
      }

      configuredForBoard[role] = {
        agent: chosenAgent,
        max_concurrency: maxConcurrency,
        worktree: useWorktree,
      }
      if (!firstConfiguredAgent) {
        firstConfiguredAgent = chosenAgent
      }
    }

    const nextRoles: Record<string, RoleRunnerConfig> = { ...userConfig.runner.roles }
    for (const role of boardRoles) {
      const nextRoleConfig = configuredForBoard[role]
      if (nextRoleConfig) {
        nextRoles[role] = nextRoleConfig
      } else {
        delete nextRoles[role]
      }
    }

    if (Object.keys(configuredForBoard).length === 0) {
      writeLine('')
      writeLine('No roles were enabled; config.json was not modified.')
      writeLine('Run "supersonic tui --configure-runner" anytime to configure runner roles.')
      return { status: 'skipped_all', startRunner: false }
    }

    const nextDefaultAgent = userConfig.default_agent ?? firstConfiguredAgent
    const nextConfig: SupersonicUserConfig = {
      ...(userConfig.server_url ? { server_url: userConfig.server_url } : {}),
      ...(nextDefaultAgent ? { default_agent: nextDefaultAgent } : {}),
      ...(userConfig.web_opener ? { web_opener: userConfig.web_opener } : {}),
      auto_update: userConfig.auto_update,
      custom_templates: userConfig.custom_templates,
      runner: {
        cooldown_ms: userConfig.runner.cooldown_ms,
        roles: nextRoles,
      },
    }

    const configPath = saveUserConfig(nextConfig, configDir)

    writeLine('')
    writeLine(`Saved runner configuration to ${configPath} (0600):`)
    if (nextConfig.default_agent) {
      writeLine(`  default_agent: ${nextConfig.default_agent}`)
    }
    for (const [role, roleCfg] of Object.entries(nextConfig.runner.roles)) {
      writeLine(
        `  ${role}: agent=${roleCfg.agent}, max_concurrency=${String(roleCfg.max_concurrency)}, worktree=${String(roleCfg.worktree)}`,
      )
    }
    writeLine('')

    let startRunner = false
    try {
      for (;;) {
        const answer = await session.ask('Start the queue runner now? [Y/n]: ')
        const parsed = parseYesNo(answer, true)
        if (parsed.ok) {
          startRunner = parsed.value
          break
        }
        writeLine(`  ${parsed.error}`)
      }
    } catch (err) {
      if (err instanceof WizardCancelledError) {
        writeLine('')
        writeLine(
          'Runner configuration saved. Press R in "supersonic tui" or run "supersonic tui --run" whenever you are ready.',
        )
        return { status: 'saved', configPath, config: nextConfig, startRunner: false }
      }
      throw err
    }

    if (!startRunner) {
      writeLine(
        'Runner configuration saved. Press R in "supersonic tui" or run "supersonic tui --run" whenever you are ready.',
      )
    }

    return {
      status: 'saved',
      configPath,
      config: nextConfig,
      startRunner,
    }
  } catch (err) {
    if (err instanceof WizardCancelledError) {
      writeLine('')
      writeLine('Runner setup cancelled; config.json was not modified.')
      return { status: 'cancelled', startRunner: false }
    }
    throw err
  } finally {
    session.close()
  }
}
