import { accessSync, constants, statSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import {
  OFFICIAL_MCP_CLIENT_SPECS,
  createTuiPalette,
  detectAllMcpClients,
  detectColorDepth,
  resolveColorDepth,
  resolveTuiTheme,
  saveUserConfig,
  type AgentPermissionMode,
  type BoardSnapshot,
  type ColorDepth,
  type OfficialMcpClientId,
  type RoleRunnerConfig,
  type SupersonicUserConfig,
  type TuiPalette,
  type TuiThemePreference,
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
  theme?: TuiThemePreference
  color?: boolean | ColorDepth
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

function formatAgentStatusBadge(agent: DetectedAgentOption, palette: TuiPalette): string {
  if (agent.isCustom) {
    return agent.installed
      ? palette.teal('[custom, installed]')
      : palette.amber('[custom template]')
  }
  if (agent.installed && agent.mcpConfigured) {
    return palette.boldTeal('[installed, MCP configured]')
  }
  if (agent.installed) {
    return palette.teal('[installed, auto-bridge ready]')
  }
  if (agent.mcpConfigured) {
    return palette.amber('[not on PATH, MCP configured]')
  }
  return palette.coral('[not found on PATH]')
}

function parseAgentChoice(
  raw: string,
  defaultChoice: string | null,
  agents: readonly DetectedAgentOption[],
  allowBack = false,
): { ok: true; value: string | null; back?: true } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (trimmed === '') {
    return { ok: true, value: defaultChoice }
  }

  const lower = trimmed.toLowerCase()
  if (
    allowBack &&
    (lower === 'b' || lower === 'back') &&
    !agents.some((agent) => agent.id.toLowerCase() === lower)
  ) {
    return { ok: true, value: null, back: true }
  }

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

function parsePermissionsChoice(
  raw: string,
  defaultValue: AgentPermissionMode,
): { ok: true; value: AgentPermissionMode } | { ok: false; error: string } {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === '') {
    return { ok: true, value: defaultValue }
  }
  if (trimmed === 'auto' || trimmed === 'a' || trimmed === '1') {
    return { ok: true, value: 'auto' }
  }
  if (trimmed === 'prompt' || trimmed === 'p' || trimmed === '2') {
    return { ok: true, value: 'prompt' }
  }
  return {
    ok: false,
    error: `Invalid permissions mode "${raw.trim()}". Enter auto or prompt.`,
  }
}

type SaveConfirmationChoice = 'save' | 'cancel' | 'edit'

function parseSaveConfirmation(
  raw: string,
): { ok: true; value: SaveConfirmationChoice } | { ok: false; error: string } {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === '' || trimmed === 'y' || trimmed === 'yes') {
    return { ok: true, value: 'save' }
  }
  if (trimmed === 'n' || trimmed === 'no' || trimmed === 'c' || trimmed === 'cancel') {
    return { ok: true, value: 'cancel' }
  }
  if (trimmed === 'e' || trimmed === 'edit' || trimmed === 'b' || trimmed === 'back') {
    return { ok: true, value: 'edit' }
  }
  return {
    ok: false,
    error: `Invalid choice "${raw.trim()}". Enter y to save, n to cancel, or e to edit.`,
  }
}

function resolveWizardPalette(options: RunnerWizardOptions): TuiPalette {
  const env = options.env ?? process.env
  const isTTY = isTtyStream(options.output)
  const depth =
    options.color !== undefined
      ? resolveColorDepth(options.color)
      : detectColorDepth({ env, isTTY })
  const theme = resolveTuiTheme({ theme: options.theme, env })
  return createTuiPalette(depth, theme)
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
  const palette = resolveWizardPalette(options)
  const agents = detectAvailableAgents({
    workspaceDir: options.workspaceDir,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    customTemplates: userConfig.custom_templates,
    ...(options.isBinaryInstalled ? { isBinaryInstalled: options.isBinaryInstalled } : {}),
  })
  const { roles: boardRoles, usedFallback } = discoverBoardRoles(board)
  const divider = palette.border('─'.repeat(56))

  const writeLine = (line = '') => {
    output.write(`${line}\n`)
  }

  writeLine('')
  writeLine(palette.boldOrange('Supersonic Runner Setup'))
  writeLine(divider)
  writeLine(
    `${palette.boldPaper(`Board: ${board.name}${board.key ? ` (${board.key})` : ''}`)} ${palette.border('—')} ${palette.slate(`roles: ${boardRoles.join(', ')}`)}`,
  )
  if (usedFallback) {
    writeLine(
      palette.amber(
        'Note: board reported no explicit roles; using default roles (developer, reviewer).',
      ),
    )
  }
  writeLine('')
  writeLine(palette.boldPaper('Detected coding agents:'))
  agents.forEach((agent, index) => {
    const label = `${String(index + 1)}. ${agent.id} (${agent.displayName})`
    writeLine(`  ${palette.paper(label.padEnd(32))} ${formatAgentStatusBadge(agent, palette)}`)
  })
  writeLine(`  ${palette.slate('0. skip'.padEnd(32))} ${palette.slate('[opt out for this role]')}`)
  writeLine('')
  writeLine(
    palette.slate(
      'Configure each role below (press Enter for defaults, 0/skip to opt out, b/back for previous role, or Ctrl+C to cancel).',
    ),
  )

  const session = createPromptSession({
    input: options.input,
    output: options.output,
    ...(options.signal ? { signal: options.signal } : {}),
  })

  try {
    const configuredForBoard: Record<string, RoleRunnerConfig> = {}
    const skippedInDraft = new Set<string>()
    let nextConfig: SupersonicUserConfig | null = null

    for (;;) {
      let roleIndex = 0
      while (roleIndex < boardRoles.length) {
        const role = boardRoles[roleIndex]!
        const draftRole = configuredForBoard[role]
        const existingRole = draftRole ?? userConfig.runner.roles[role]
        const defaultAgentChoice = skippedInDraft.has(role)
          ? null
          : pickDefaultAgentForRole({
              ...(existingRole ? { existingRole } : {}),
              ...(userConfig.default_agent ? { defaultAgent: userConfig.default_agent } : {}),
              agents,
            })

        writeLine('')
        writeLine(
          `${palette.boldOrange(`Role: ${role}`)} ${palette.slate(`(${String(roleIndex + 1)}/${String(boardRoles.length)})`)}`,
        )

        const allowBack = roleIndex > 0
        const defaultDisplay = defaultAgentChoice ?? 'skip'
        const backHint = allowBack ? ', or b/back' : ''
        let chosenAgent: string | null = null
        let navigatedBack = false

        for (;;) {
          const answer = await session.ask(
            `  ${palette.paper(`Agent for "${role}"`)} ${palette.teal(`[default: ${defaultDisplay}]`)} ${palette.slate(`(1-${String(agents.length)}, agent id, 0/skip${backHint}):`)} `,
          )
          const parsed = parseAgentChoice(answer, defaultAgentChoice, agents, allowBack)
          if (!parsed.ok) {
            writeLine(`  ${palette.coral(parsed.error)}`)
            continue
          }
          if (parsed.back) {
            navigatedBack = true
            break
          }

          const candidateAgent = parsed.value
          if (candidateAgent !== null) {
            const selectedAgent = agents.find((agent) => agent.id === candidateAgent)
            if (selectedAgent && !selectedAgent.installed) {
              writeLine(
                `  ${palette.boldAmber('Warning:')} ${palette.amber(`binary "${selectedAgent.binary}" (${selectedAgent.displayName}) was not found on PATH.`)}`,
              )
              writeLine(
                `  ${palette.slate(`Install "${selectedAgent.binary}" or add it to PATH before running tasks, or choose another agent.`)}`,
              )
              let proceedAnyway = false
              for (;;) {
                const confirmAnswer = await session.ask(
                  `  ${palette.amber(`Use "${selectedAgent.id}" anyway? [y/N]:`)} `,
                )
                const confirmParsed = parseYesNo(confirmAnswer, false)
                if (confirmParsed.ok) {
                  proceedAnyway = confirmParsed.value
                  break
                }
                writeLine(`  ${palette.coral(confirmParsed.error)}`)
              }
              if (!proceedAnyway) {
                continue
              }
            }
          }

          chosenAgent = candidateAgent
          break
        }

        if (navigatedBack) {
          roleIndex = Math.max(0, roleIndex - 1)
          continue
        }

        if (chosenAgent === null) {
          delete configuredForBoard[role]
          skippedInDraft.add(role)
          writeLine(`  ${palette.slate(`Skipping role "${role}".`)}`)
          roleIndex += 1
          continue
        }

        const defaultConcurrency = existingRole?.max_concurrency ?? 1
        let maxConcurrency: number
        for (;;) {
          const answer = await session.ask(
            `  ${palette.paper(`Max concurrency for "${role}"`)} ${palette.teal(`[${String(defaultConcurrency)}]:`)} `,
          )
          const parsed = parseConcurrency(answer, defaultConcurrency)
          if (parsed.ok) {
            maxConcurrency = parsed.value
            break
          }
          writeLine(`  ${palette.coral(parsed.error)}`)
        }

        const defaultWorktree = existingRole?.worktree ?? true
        const worktreeHint = defaultWorktree ? 'Y/n' : 'y/N'
        let useWorktree: boolean
        for (;;) {
          const answer = await session.ask(
            `  ${palette.paper(`Use isolated Git worktree for "${role}"?`)} ${palette.teal(`[${worktreeHint}]:`)} `,
          )
          const parsed = parseYesNo(answer, defaultWorktree)
          if (parsed.ok) {
            useWorktree = parsed.value
            break
          }
          writeLine(`  ${palette.coral(parsed.error)}`)
        }

        skippedInDraft.delete(role)
        configuredForBoard[role] = {
          agent: chosenAgent,
          max_concurrency: maxConcurrency,
          worktree: useWorktree,
        }
        roleIndex += 1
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
        writeLine(palette.amber('No roles were enabled; config.json was not modified.'))
        writeLine(
          palette.slate(
            'Run "supersonic tui --configure-runner" anytime to configure runner roles.',
          ),
        )
        return { status: 'skipped_all', startRunner: false }
      }

      let chosenPermissions: AgentPermissionMode = userConfig.runner.permissions
      writeLine('')
      for (;;) {
        const answer = await session.ask(
          `  ${palette.paper('Interactive permissions mode')} ${palette.teal(`[default: ${chosenPermissions}]`)} ${palette.slate('(auto/prompt):')} `,
        )
        const parsed = parsePermissionsChoice(answer, chosenPermissions)
        if (parsed.ok) {
          chosenPermissions = parsed.value
          break
        }
        writeLine(`  ${palette.coral(parsed.error)}`)
      }

      const firstConfiguredAgent = boardRoles
        .map((role) => configuredForBoard[role]?.agent)
        .find((agent): agent is string => Boolean(agent))
      const nextDefaultAgent = userConfig.default_agent ?? firstConfiguredAgent
      const draftConfig: SupersonicUserConfig = {
        ...(userConfig.server_url ? { server_url: userConfig.server_url } : {}),
        ...(nextDefaultAgent ? { default_agent: nextDefaultAgent } : {}),
        ...(userConfig.web_opener ? { web_opener: userConfig.web_opener } : {}),
        auto_update: userConfig.auto_update,
        custom_templates: userConfig.custom_templates,
        runner: {
          cooldown_ms: userConfig.runner.cooldown_ms,
          permissions: chosenPermissions,
          roles: nextRoles,
        },
      }

      const targetConfigPath = join(configDir, 'config.json')
      writeLine('')
      writeLine(palette.boldOrange('Review runner configuration'))
      writeLine(divider)
      writeLine(`  ${palette.slate(`Target: ${targetConfigPath} (0600)`)}`)
      if (draftConfig.default_agent) {
        writeLine(`  ${palette.slate(`default_agent: ${draftConfig.default_agent}`)}`)
      }
      writeLine(`  ${palette.slate(`permissions: ${draftConfig.runner.permissions}`)}`)
      for (const role of boardRoles) {
        const roleCfg = configuredForBoard[role]
        if (!roleCfg) {
          writeLine(`  ${palette.slate(`${role}: skipped`)}`)
          continue
        }
        const agentMeta = agents.find((agent) => agent.id === roleCfg.agent)
        const missingBadge =
          agentMeta && !agentMeta.installed
            ? ` ${palette.amber(`[${agentMeta.binary} not on PATH]`)}`
            : ''
        writeLine(
          `  ${palette.boldPaper(role)}: ${palette.teal(`agent=${roleCfg.agent}`)}, ${palette.paper(`max_concurrency=${String(roleCfg.max_concurrency)}`)}, ${palette.paper(`worktree=${String(roleCfg.worktree)}`)}${missingBadge}`,
        )
      }
      for (const [role, roleCfg] of Object.entries(nextRoles)) {
        if (boardRoles.includes(role)) {
          continue
        }
        writeLine(
          `  ${palette.slate(`${role} (other board): agent=${roleCfg.agent}, max_concurrency=${String(roleCfg.max_concurrency)}, worktree=${String(roleCfg.worktree)}`)}`,
        )
      }
      writeLine('')

      let saveDecision: SaveConfirmationChoice
      for (;;) {
        const answer = await session.ask(`${palette.boldPaper('Save & apply? [Y/n/e(dit)]:')} `)
        const parsed = parseSaveConfirmation(answer)
        if (parsed.ok) {
          saveDecision = parsed.value
          break
        }
        writeLine(`  ${palette.coral(parsed.error)}`)
      }

      if (saveDecision === 'edit') {
        writeLine(
          palette.slate('Re-editing role configuration (press Enter to keep current values).'),
        )
        continue
      }

      if (saveDecision === 'cancel') {
        writeLine('')
        writeLine(palette.amber('Runner setup cancelled; config.json was not modified.'))
        return { status: 'cancelled', startRunner: false }
      }

      nextConfig = draftConfig
      break
    }

    const configPath = saveUserConfig(nextConfig, configDir)

    writeLine('')
    writeLine(palette.boldTeal(`Saved runner configuration to ${configPath} (0600):`))
    if (nextConfig.default_agent) {
      writeLine(`  ${palette.slate(`default_agent: ${nextConfig.default_agent}`)}`)
    }
    for (const [role, roleCfg] of Object.entries(nextConfig.runner.roles)) {
      writeLine(
        `  ${palette.paper(`${role}: agent=${roleCfg.agent}, max_concurrency=${String(roleCfg.max_concurrency)}, worktree=${String(roleCfg.worktree)}`)}`,
      )
    }
    writeLine('')

    let startRunner = false
    try {
      for (;;) {
        const answer = await session.ask(
          `${palette.boldPaper('Start the queue runner now? [Y/n]:')} `,
        )
        const parsed = parseYesNo(answer, true)
        if (parsed.ok) {
          startRunner = parsed.value
          break
        }
        writeLine(`  ${palette.coral(parsed.error)}`)
      }
    } catch (err) {
      if (err instanceof WizardCancelledError) {
        writeLine('')
        writeLine(
          palette.slate(
            'Runner configuration saved. Press R in "supersonic tui" or run "supersonic tui --run" whenever you are ready.',
          ),
        )
        return { status: 'saved', configPath, config: nextConfig, startRunner: false }
      }
      throw err
    }

    if (!startRunner) {
      writeLine(
        palette.slate(
          'Runner configuration saved. Press R in "supersonic tui" or run "supersonic tui --run" whenever you are ready.',
        ),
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
      writeLine(palette.amber('Runner setup cancelled; config.json was not modified.'))
      return { status: 'cancelled', startRunner: false }
    }
    throw err
  } finally {
    session.close()
  }
}
