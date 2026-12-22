import { accessSync, constants, statSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import {
  DEFAULT_CONFIG_PERMISSIONS,
  LOCAL_CONFIG_FILENAME,
  OFFICIAL_MCP_CLIENT_SPECS,
  SupersonicLocalConfigSchema,
  createTuiPalette,
  detectAllMcpClients,
  detectColorDepth,
  loadWorkspaceConfig,
  mergeWorkspaceConfigs,
  resolveBoardRunnerRoles,
  resolveColorDepth,
  resolveTuiTheme,
  saveLocalConfig,
  type AgentPermissionMode,
  type BoardSnapshot,
  type ColorDepth,
  type CustomAgentTemplate,
  type LocalBoardRunnerConfig,
  type LocalRunnerConfig,
  type OfficialMcpClientId,
  type ResolvedRoleRunnerConfig,
  type ResolvedWorkspaceConfig,
  type RoleRunnerConfig,
  type SupersonicLocalConfig,
  type SupersonicLocalConfigInput,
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
  projectName?: string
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
      config: ResolvedWorkspaceConfig
      localConfig: SupersonicLocalConfig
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
  customTemplates?: Record<string, CustomAgentTemplate>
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
  existingRole?: ResolvedRoleRunnerConfig | RoleRunnerConfig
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
    if (agent.id === 'pi') {
      return palette.teal('[installed, CLI+Skills]')
    }
    return palette.amber('[installed — run "supersonic agent setup"]')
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
  const { board, output } = options
  const loaded = loadWorkspaceConfig(options.workspaceDir)
  const workspaceConfig = loaded.config
  const existingBoardRoles: Record<string, ResolvedRoleRunnerConfig> = (() => {
    try {
      return resolveBoardRunnerRoles(workspaceConfig, board.id)
    } catch {
      return {}
    }
  })()
  const palette = resolveWizardPalette(options)
  const agents = detectAvailableAgents({
    workspaceDir: loaded.rootDir,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    customTemplates: workspaceConfig.custom_templates,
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
    const configuredForBoard: Record<string, ResolvedRoleRunnerConfig> = {}
    const skippedInDraft = new Set<string>()
    let nextLocalConfig: SupersonicLocalConfig | null = null
    let nextResolvedConfig: ResolvedWorkspaceConfig | null = null

    for (;;) {
      let roleIndex = 0
      while (roleIndex < boardRoles.length) {
        const role = boardRoles[roleIndex]!
        const draftRole = configuredForBoard[role]
        const existingRole = draftRole ?? existingBoardRoles[role]
        const defaultAgentChoice = skippedInDraft.has(role)
          ? null
          : pickDefaultAgentForRole({
              ...(existingRole ? { existingRole } : {}),
              ...(workspaceConfig.default_agent
                ? { defaultAgent: workspaceConfig.default_agent }
                : {}),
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

      if (Object.keys(configuredForBoard).length === 0) {
        writeLine('')
        writeLine(
          palette.amber(`No roles were enabled; ${LOCAL_CONFIG_FILENAME} was not modified.`),
        )
        writeLine(
          palette.slate(
            'Run "supersonic tui --configure-runner" anytime to configure runner roles.',
          ),
        )
        return { status: 'skipped_all', startRunner: false }
      }

      let chosenPermissions: AgentPermissionMode = workspaceConfig.runner.permissions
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
      const effectiveDefaultAgent = workspaceConfig.default_agent ?? firstConfiguredAgent

      const sharedBoard = loaded.shared?.runner?.boards?.[board.id]
      const existingLocalBoard = loaded.local?.runner?.boards?.[board.id]
      const nextLocalBoardRoles: Record<string, RoleRunnerConfig | null> = {
        ...(existingLocalBoard ? (existingLocalBoard.roles ?? {}) : {}),
      }

      for (const role of boardRoles) {
        const nextRoleConfig = configuredForBoard[role]
        const sharedRole = sharedBoard?.roles?.[role]
        if (nextRoleConfig) {
          const sparseRole: RoleRunnerConfig = {}
          if (
            nextRoleConfig.agent !== effectiveDefaultAgent ||
            (sharedRole?.agent !== undefined && sharedRole.agent !== nextRoleConfig.agent)
          ) {
            sparseRole.agent = nextRoleConfig.agent
          }
          if (
            nextRoleConfig.max_concurrency !== 1 ||
            (sharedRole?.max_concurrency !== undefined &&
              sharedRole.max_concurrency !== nextRoleConfig.max_concurrency)
          ) {
            sparseRole.max_concurrency = nextRoleConfig.max_concurrency
          }
          if (
            !nextRoleConfig.worktree ||
            (sharedRole?.worktree !== undefined && sharedRole.worktree !== nextRoleConfig.worktree)
          ) {
            sparseRole.worktree = nextRoleConfig.worktree
          }
          nextLocalBoardRoles[role] = sparseRole
        } else if (sharedRole !== undefined) {
          nextLocalBoardRoles[role] = null
        } else {
          delete nextLocalBoardRoles[role]
        }
      }

      const boardLabel = options.projectName
        ? `${options.projectName} / ${board.key || board.name}`
        : board.key
          ? `${board.name} / ${board.key}`
          : board.name

      const nextLocalBoard: LocalBoardRunnerConfig = {
        name: boardLabel,
        roles: nextLocalBoardRoles,
      }

      const nextLocalBoards: Record<string, LocalBoardRunnerConfig | null> = {
        ...loaded.local?.runner?.boards,
        [board.id]: nextLocalBoard,
      }

      const nextLocalRunner: LocalRunnerConfig = {
        ...(loaded.local?.runner?.cooldown_ms !== undefined
          ? { cooldown_ms: loaded.local.runner.cooldown_ms }
          : {}),
        ...(chosenPermissions !== DEFAULT_CONFIG_PERMISSIONS ||
        (loaded.shared?.runner?.permissions !== undefined &&
          loaded.shared.runner.permissions !== chosenPermissions)
          ? { permissions: chosenPermissions }
          : {}),
        boards: nextLocalBoards,
      }

      const draftLocalInput: SupersonicLocalConfigInput = {
        ...(loaded.local?.$schema ? { $schema: loaded.local.$schema } : {}),
        ...(loaded.local?.board_id ? { board_id: loaded.local.board_id } : {}),
        ...(loaded.local?.worktree_bootstrap
          ? { worktree_bootstrap: loaded.local.worktree_bootstrap }
          : {}),
        ...(loaded.local?.server_url ? { server_url: loaded.local.server_url } : {}),
        ...(effectiveDefaultAgent && effectiveDefaultAgent !== loaded.shared?.default_agent
          ? { default_agent: effectiveDefaultAgent }
          : {}),
        ...(loaded.local?.custom_templates && Object.keys(loaded.local.custom_templates).length > 0
          ? { custom_templates: loaded.local.custom_templates }
          : {}),
        runner: nextLocalRunner,
      }

      const parsedDraftLocal = SupersonicLocalConfigSchema.parse(draftLocalInput)
      const draftResolvedConfig = mergeWorkspaceConfigs(loaded.shared, parsedDraftLocal)

      const targetConfigPath = join(loaded.rootDir, LOCAL_CONFIG_FILENAME)
      writeLine('')
      writeLine(palette.boldOrange('Review runner configuration'))
      writeLine(divider)
      writeLine(`  ${palette.slate(`Target: ${targetConfigPath} (gitignored)`)}`)
      writeLine(`  ${palette.slate(`Board: ${boardLabel} (${board.id})`)}`)
      if (draftResolvedConfig.default_agent) {
        writeLine(`  ${palette.slate(`default_agent: ${draftResolvedConfig.default_agent}`)}`)
      }
      writeLine(`  ${palette.slate(`permissions: ${draftResolvedConfig.runner.permissions}`)}`)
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
      for (const [otherBoardId, otherBoard] of Object.entries(draftResolvedConfig.runner.boards)) {
        if (otherBoardId === board.id) {
          continue
        }
        const otherRoles = Object.keys(otherBoard.roles)
        if (otherRoles.length > 0) {
          writeLine(
            `  ${palette.slate(`${otherBoard.name ?? otherBoardId} (other board): ${otherRoles.join(', ')}`)}`,
          )
        }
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
        writeLine(
          palette.amber(`Runner setup cancelled; ${LOCAL_CONFIG_FILENAME} was not modified.`),
        )
        return { status: 'cancelled', startRunner: false }
      }

      nextLocalConfig = parsedDraftLocal
      nextResolvedConfig = draftResolvedConfig
      break
    }

    const configPath = saveLocalConfig(loaded.rootDir, nextLocalConfig)
    const resolvedRoles = resolveBoardRunnerRoles(nextResolvedConfig, board.id)

    writeLine('')
    writeLine(palette.boldTeal(`Saved runner configuration to ${configPath}:`))
    if (nextResolvedConfig.default_agent) {
      writeLine(`  ${palette.slate(`default_agent: ${nextResolvedConfig.default_agent}`)}`)
    }
    for (const [role, roleCfg] of Object.entries(resolvedRoles)) {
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
        return {
          status: 'saved',
          configPath,
          config: nextResolvedConfig,
          localConfig: nextLocalConfig,
          startRunner: false,
        }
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
      config: nextResolvedConfig,
      localConfig: nextLocalConfig,
      startRunner,
    }
  } catch (err) {
    if (err instanceof WizardCancelledError) {
      writeLine('')
      writeLine(palette.amber(`Runner setup cancelled; ${LOCAL_CONFIG_FILENAME} was not modified.`))
      return { status: 'cancelled', startRunner: false }
    }
    throw err
  } finally {
    session.close()
  }
}
