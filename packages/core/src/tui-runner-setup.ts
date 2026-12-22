import { accessSync, constants, statSync } from 'node:fs'
import { join } from 'node:path'
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import {
  OFFICIAL_MCP_CLIENT_SPECS,
  detectAllMcpClients,
  type OfficialMcpClientId,
} from './agent-clients'
import {
  DEFAULT_CONFIG_PERMISSIONS,
  LOCAL_CONFIG_FILENAME,
  SupersonicLocalConfigSchema,
  mergeWorkspaceConfigs,
  resolveBoardRunnerRoles,
  type AgentPermissionMode,
  type CustomAgentTemplate,
  type LoadedWorkspaceConfig,
  type LocalBoardRunnerConfig,
  type LocalRunnerConfig,
  type ResolvedRoleRunnerConfig,
  type ResolvedWorkspaceConfig,
  type RoleRunnerConfig,
  type SupersonicLocalConfig,
  type SupersonicLocalConfigInput,
} from './config'
import type { BoardSnapshot } from './mcp-client'
import type { TuiPalette } from './tui-theme'
import type { CockpitWorkspaceView } from './tui-workspace'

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

export type RunnerSetupColumn = 'agent' | 'concurrency' | 'worktree'

export interface RunnerSetupRoleDraft {
  role: string
  /** Selected agent id, or `null` when opted out (`skip`). */
  agent: string | null
  maxConcurrency: number
  worktree: boolean
}

export interface RunnerSetupAgentPickerState {
  roleIndex: number
  selectedIndex: number
  scrollOffset: number
}

export interface RunnerSetupMissingBinaryEntry {
  role: string
  agent: string
  binary: string
}

export interface RunnerSetupMissingBinaryConfirm {
  mode: 'save_and_start' | 'save_only'
  missingAgents: RunnerSetupMissingBinaryEntry[]
}

export interface RunnerSetupState {
  boardId: string
  boardName: string
  boardKey: string
  projectName?: string
  agents: DetectedAgentOption[]
  /** Ordered selector choices: installed+configured -> installed -> skip (null) -> missing */
  agentChoices: Array<string | null>
  roles: RunnerSetupRoleDraft[]
  usedFallbackRoles: boolean
  permissions: AgentPermissionMode
  returnView: CockpitWorkspaceView
  /** `0..roles.length - 1` for role rows; `roles.length` for Runner defaults (permissions) row */
  focusedRow: number
  focusedCol: RunnerSetupColumn
  scrollOffset: number
  agentPicker: RunnerSetupAgentPickerState | null
  validationNotice: string | null
  confirmMissingBinaries: RunnerSetupMissingBinaryConfirm | null
}

export type RunnerSetupAction =
  | { type: 'none' }
  | { type: 'save'; startRunner: boolean }
  | { type: 'cancel' }

export const RUNNER_SETUP_DESKTOP_MIN_WIDTH = 72
export const RUNNER_SETUP_MIN_CONCURRENCY = 1
export const RUNNER_SETUP_MAX_CONCURRENCY = 8

const DEFAULT_FALLBACK_ROLES = ['developer', 'reviewer'] as const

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

/**
 * Orders per-role selector choices so operators cycle through the best candidates first:
 * 1. Installed + MCP-configured agents (canonical order)
 * 2. Installed agents (canonical order, including Pi CLI+Skills and installed custom templates)
 * 3. `null` (`skip` opt-out)
 * 4. Missing / not-on-PATH agents (MCP-configured missing first, then remaining missing)
 */
export function orderAgentsForSelector(
  agents: readonly DetectedAgentOption[],
): Array<string | null> {
  const installedConfigured: string[] = []
  const installedOnly: string[] = []
  const missingConfigured: string[] = []
  const missingOnly: string[] = []

  for (const agent of agents) {
    if (agent.installed && agent.mcpConfigured) {
      installedConfigured.push(agent.id)
    } else if (agent.installed) {
      installedOnly.push(agent.id)
    } else if (agent.mcpConfigured) {
      missingConfigured.push(agent.id)
    } else {
      missingOnly.push(agent.id)
    }
  }

  return [...installedConfigured, ...installedOnly, null, ...missingConfigured, ...missingOnly]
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

export interface CreateRunnerSetupStateOptions {
  board: BoardSnapshot['board']
  workspaceConfig: ResolvedWorkspaceConfig
  agents: readonly DetectedAgentOption[]
  returnView?: CockpitWorkspaceView
  projectName?: string
}

export function createRunnerSetupState(options: CreateRunnerSetupStateOptions): RunnerSetupState {
  const { board, workspaceConfig, agents } = options
  const { roles: boardRoles, usedFallback } = discoverBoardRoles(board)

  let existingBoardRoles: Record<string, ResolvedRoleRunnerConfig> = {}
  try {
    existingBoardRoles = resolveBoardRunnerRoles(workspaceConfig, board.id)
  } catch {
    existingBoardRoles = {}
  }

  const hasExistingBoardConfig = Object.keys(existingBoardRoles).length > 0

  const roleDrafts: RunnerSetupRoleDraft[] = boardRoles.map((role) => {
    const existingRole = existingBoardRoles[role]
    if (existingRole) {
      return {
        role,
        agent: existingRole.agent,
        maxConcurrency: Math.max(
          RUNNER_SETUP_MIN_CONCURRENCY,
          Math.min(RUNNER_SETUP_MAX_CONCURRENCY, existingRole.max_concurrency),
        ),
        worktree: existingRole.worktree,
      }
    }

    if (hasExistingBoardConfig) {
      // Board already has explicit roles configured; roles absent from config start as skipped
      // so opening `C` faithfully reflects current config rather than silently enabling skipped roles.
      return {
        role,
        agent: null,
        maxConcurrency: 1,
        worktree: true,
      }
    }

    const defaultAgent = pickDefaultAgentForRole({
      ...(workspaceConfig.default_agent ? { defaultAgent: workspaceConfig.default_agent } : {}),
      agents,
    })
    return {
      role,
      agent: defaultAgent,
      maxConcurrency: 1,
      worktree: true,
    }
  })

  const agentChoices = orderAgentsForSelector(agents)
  // Ensure any existing custom/unknown agent id from config is selectable in the list
  for (const draft of roleDrafts) {
    if (draft.agent !== null && !agentChoices.includes(draft.agent)) {
      agentChoices.push(draft.agent)
    }
  }

  return {
    boardId: board.id,
    boardName: board.name,
    boardKey: board.key ?? '',
    ...(options.projectName ? { projectName: options.projectName } : {}),
    agents: [...agents],
    agentChoices,
    roles: roleDrafts,
    usedFallbackRoles: usedFallback,
    permissions: workspaceConfig.runner.permissions,
    returnView: options.returnView ?? 'board',
    focusedRow: 0,
    focusedCol: 'agent',
    scrollOffset: 0,
    agentPicker: null,
    validationNotice: null,
    confirmMissingBinaries: null,
  }
}

export interface BuildRunnerSetupConfigResult {
  localConfig: SupersonicLocalConfig
  resolvedConfig: ResolvedWorkspaceConfig
}

export function buildRunnerSetupLocalConfig(
  setup: RunnerSetupState,
  loaded: LoadedWorkspaceConfig,
): BuildRunnerSetupConfigResult {
  const configuredForBoard: Record<string, ResolvedRoleRunnerConfig> = {}
  for (const draft of setup.roles) {
    if (draft.agent !== null) {
      configuredForBoard[draft.role] = {
        agent: draft.agent,
        max_concurrency: draft.maxConcurrency,
        worktree: draft.worktree,
      }
    }
  }

  const firstConfiguredAgent = setup.roles
    .map((draft) => draft.agent)
    .find((agent): agent is string => Boolean(agent))
  const effectiveDefaultAgent = loaded.config.default_agent ?? firstConfiguredAgent

  const sharedBoard = loaded.shared?.runner?.boards?.[setup.boardId]
  const existingLocalBoard = loaded.local?.runner?.boards?.[setup.boardId]
  const nextLocalBoardRoles: Record<string, RoleRunnerConfig | null> = {
    ...(existingLocalBoard ? (existingLocalBoard.roles ?? {}) : {}),
  }

  for (const draft of setup.roles) {
    const nextRoleConfig = configuredForBoard[draft.role]
    const sharedRole = sharedBoard?.roles?.[draft.role]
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
      nextLocalBoardRoles[draft.role] = sparseRole
    } else if (sharedRole !== undefined) {
      nextLocalBoardRoles[draft.role] = null
    } else {
      delete nextLocalBoardRoles[draft.role]
    }
  }

  const boardLabel = setup.projectName
    ? `${setup.projectName} / ${setup.boardKey || setup.boardName}`
    : setup.boardKey
      ? `${setup.boardName} / ${setup.boardKey}`
      : setup.boardName

  const nextLocalBoard: LocalBoardRunnerConfig = {
    name: boardLabel,
    roles: nextLocalBoardRoles,
  }

  const nextLocalBoards: Record<string, LocalBoardRunnerConfig | null> = {
    ...loaded.local?.runner?.boards,
    [setup.boardId]: nextLocalBoard,
  }

  const nextLocalRunner: LocalRunnerConfig = {
    ...(loaded.local?.runner?.cooldown_ms !== undefined
      ? { cooldown_ms: loaded.local.runner.cooldown_ms }
      : {}),
    ...(setup.permissions !== DEFAULT_CONFIG_PERMISSIONS ||
    (loaded.shared?.runner?.permissions !== undefined &&
      loaded.shared.runner.permissions !== setup.permissions)
      ? { permissions: setup.permissions }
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

  const localConfig = SupersonicLocalConfigSchema.parse(draftLocalInput)
  const resolvedConfig = mergeWorkspaceConfigs(loaded.shared, localConfig)
  return { localConfig, resolvedConfig }
}

interface FocusStop {
  row: number
  col: RunnerSetupColumn
}

function buildFocusStops(setup: RunnerSetupState): FocusStop[] {
  const stops: FocusStop[] = []
  for (let i = 0; i < setup.roles.length; i++) {
    const role = setup.roles[i]!
    stops.push({ row: i, col: 'agent' })
    if (role.agent !== null) {
      stops.push({ row: i, col: 'concurrency' })
      stops.push({ row: i, col: 'worktree' })
    }
  }
  stops.push({ row: setup.roles.length, col: 'agent' })
  return stops
}

function stepFocusStop(setup: RunnerSetupState, delta: 1 | -1, wrap: boolean): RunnerSetupState {
  const stops = buildFocusStops(setup)
  if (stops.length === 0) {
    return setup
  }
  let idx = stops.findIndex((s) => s.row === setup.focusedRow && s.col === setup.focusedCol)
  if (idx === -1) {
    idx = stops.findIndex((s) => s.row === setup.focusedRow)
  }
  if (idx === -1) {
    idx = 0
  }
  const nextIdx = wrap
    ? (idx + delta + stops.length) % stops.length
    : Math.max(0, Math.min(stops.length - 1, idx + delta))
  const target = stops[nextIdx]!
  return {
    ...setup,
    focusedRow: target.row,
    focusedCol: target.col,
  }
}

function stepFocusRow(setup: RunnerSetupState, delta: 1 | -1): RunnerSetupState {
  const maxRow = setup.roles.length
  const nextRow = Math.max(0, Math.min(maxRow, setup.focusedRow + delta))
  if (nextRow === maxRow) {
    return { ...setup, focusedRow: nextRow, focusedCol: 'agent' }
  }
  const targetRole = setup.roles[nextRow]
  const nextCol: RunnerSetupColumn =
    targetRole && targetRole.agent === null ? 'agent' : setup.focusedCol
  return {
    ...setup,
    focusedRow: nextRow,
    focusedCol: nextCol,
  }
}

function findMissingBinaries(setup: RunnerSetupState): RunnerSetupMissingBinaryEntry[] {
  const missing: RunnerSetupMissingBinaryEntry[] = []
  for (const draft of setup.roles) {
    if (draft.agent === null) {
      continue
    }
    const meta = setup.agents.find((a) => a.id === draft.agent)
    if (meta && !meta.installed) {
      missing.push({ role: draft.role, agent: meta.id, binary: meta.binary })
    }
  }
  return missing
}

function attemptSave(
  setup: RunnerSetupState,
  mode: 'save_and_start' | 'save_only',
): { state: RunnerSetupState; action: RunnerSetupAction } {
  const enabledCount = setup.roles.filter((r) => r.agent !== null).length
  if (enabledCount === 0) {
    return {
      state: {
        ...setup,
        validationNotice:
          'Enable at least one role before saving (use ←/→ or Space to pick an agent).',
        confirmMissingBinaries: null,
      },
      action: { type: 'none' },
    }
  }

  const missingAgents = findMissingBinaries(setup)
  if (missingAgents.length > 0) {
    return {
      state: {
        ...setup,
        validationNotice: null,
        confirmMissingBinaries: {
          mode,
          missingAgents,
        },
      },
      action: { type: 'none' },
    }
  }

  return {
    state: {
      ...setup,
      validationNotice: null,
      confirmMissingBinaries: null,
    },
    action: { type: 'save', startRunner: mode === 'save_and_start' },
  }
}

export interface HandleRunnerSetupKeyOptions {
  width?: number
}

export function handleRunnerSetupKey(
  setup: RunnerSetupState,
  key: string,
  options: HandleRunnerSetupKeyOptions = {},
): { state: RunnerSetupState; action: RunnerSetupAction } {
  const width = options.width ?? 90
  const isDesktop = width >= RUNNER_SETUP_DESKTOP_MIN_WIDTH

  // 1. Missing-binary inline confirmation takes priority
  if (setup.confirmMissingBinaries) {
    const confirm = setup.confirmMissingBinaries
    if (key === 'y' || key === 'Y' || key === '\r' || key === '\n') {
      return {
        state: { ...setup, confirmMissingBinaries: null, validationNotice: null },
        action: { type: 'save', startRunner: confirm.mode === 'save_and_start' },
      }
    }
    if (key === 'n' || key === 'N' || key === '\u001b') {
      return {
        state: { ...setup, confirmMissingBinaries: null },
        action: { type: 'none' },
      }
    }
    return { state: setup, action: { type: 'none' } }
  }

  // 2. Inline scrollable agent picker overlay
  if (setup.agentPicker) {
    const picker = setup.agentPicker
    const choiceCount = setup.agentChoices.length
    if (key === '\u001b') {
      return {
        state: { ...setup, agentPicker: null },
        action: { type: 'none' },
      }
    }
    if (key === 'j' || key === '\u001b[B' || key === '\u001bOB') {
      const nextIdx = choiceCount > 0 ? Math.min(choiceCount - 1, picker.selectedIndex + 1) : 0
      return {
        state: {
          ...setup,
          agentPicker: { ...picker, selectedIndex: nextIdx },
        },
        action: { type: 'none' },
      }
    }
    if (key === 'k' || key === '\u001b[A' || key === '\u001bOA') {
      const nextIdx = Math.max(0, picker.selectedIndex - 1)
      return {
        state: {
          ...setup,
          agentPicker: { ...picker, selectedIndex: nextIdx },
        },
        action: { type: 'none' },
      }
    }
    if (key === '\r' || key === '\n' || key === ' ') {
      const chosen = setup.agentChoices[picker.selectedIndex] ?? null
      const nextRoles = setup.roles.map((r, i) =>
        i === picker.roleIndex ? { ...r, agent: chosen } : r,
      )
      return {
        state: {
          ...setup,
          roles: nextRoles,
          agentPicker: null,
          validationNotice: null,
        },
        action: { type: 'none' },
      }
    }
    return { state: setup, action: { type: 'none' } }
  }

  // 3. Cancel without writing
  if (key === '\u001b') {
    return { state: setup, action: { type: 'cancel' } }
  }

  // 4. Save & Start (Enter) / Save only (s)
  if (key === '\r' || key === '\n') {
    return attemptSave(setup, 'save_and_start')
  }
  if (key === 's' || key === 'S') {
    return attemptSave(setup, 'save_only')
  }

  // 5. Row / Field navigation
  if (key === 'j' || key === '\u001b[B' || key === '\u001bOB') {
    const next = isDesktop ? stepFocusRow(setup, 1) : stepFocusStop(setup, 1, false)
    return { state: next, action: { type: 'none' } }
  }
  if (key === 'k' || key === '\u001b[A' || key === '\u001bOA') {
    const next = isDesktop ? stepFocusRow(setup, -1) : stepFocusStop(setup, -1, false)
    return { state: next, action: { type: 'none' } }
  }
  if (key === '\t') {
    return { state: stepFocusStop(setup, 1, true), action: { type: 'none' } }
  }
  if (key === '\u001b[Z') {
    return { state: stepFocusStop(setup, -1, true), action: { type: 'none' } }
  }

  const onPermissionsRow = setup.focusedRow >= setup.roles.length
  const currentRole = onPermissionsRow ? undefined : setup.roles[setup.focusedRow]

  // 6. Direct concurrency +/- shortcuts on any active role row
  if ((key === '+' || key === '=' || key === '-') && currentRole && currentRole.agent !== null) {
    const delta = key === '-' ? -1 : 1
    const nextConc = Math.max(
      RUNNER_SETUP_MIN_CONCURRENCY,
      Math.min(RUNNER_SETUP_MAX_CONCURRENCY, currentRole.maxConcurrency + delta),
    )
    const nextRoles = setup.roles.map((r, i) =>
      i === setup.focusedRow ? { ...r, maxConcurrency: nextConc } : r,
    )
    return {
      state: { ...setup, roles: nextRoles, validationNotice: null },
      action: { type: 'none' },
    }
  }

  // 7. Value editing: Left/Right (and h/l)
  const isLeft = key === '\u001b[D' || key === '\u001bOD' || key === 'h'
  const isRight = key === '\u001b[C' || key === '\u001bOC' || key === 'l'

  if (isLeft || isRight) {
    if (onPermissionsRow) {
      const nextPerm: AgentPermissionMode = setup.permissions === 'auto' ? 'prompt' : 'auto'
      return {
        state: { ...setup, permissions: nextPerm },
        action: { type: 'none' },
      }
    }

    if (!currentRole) {
      return { state: setup, action: { type: 'none' } }
    }

    if (setup.focusedCol === 'agent') {
      const choices = setup.agentChoices
      if (choices.length === 0) {
        return { state: setup, action: { type: 'none' } }
      }
      const curIdx = choices.indexOf(currentRole.agent)
      const delta = isRight ? 1 : -1
      const nextIdx = curIdx === -1 ? 0 : (curIdx + delta + choices.length) % choices.length
      const nextAgent = choices[nextIdx] ?? null
      const nextRoles = setup.roles.map((r, i) =>
        i === setup.focusedRow ? { ...r, agent: nextAgent } : r,
      )
      return {
        state: {
          ...setup,
          roles: nextRoles,
          focusedCol: nextAgent === null ? 'agent' : setup.focusedCol,
          validationNotice: null,
        },
        action: { type: 'none' },
      }
    }

    if (setup.focusedCol === 'concurrency' && currentRole.agent !== null) {
      const delta = isRight ? 1 : -1
      const nextConc = Math.max(
        RUNNER_SETUP_MIN_CONCURRENCY,
        Math.min(RUNNER_SETUP_MAX_CONCURRENCY, currentRole.maxConcurrency + delta),
      )
      const nextRoles = setup.roles.map((r, i) =>
        i === setup.focusedRow ? { ...r, maxConcurrency: nextConc } : r,
      )
      return {
        state: { ...setup, roles: nextRoles },
        action: { type: 'none' },
      }
    }

    if (setup.focusedCol === 'worktree' && currentRole.agent !== null) {
      const nextRoles = setup.roles.map((r, i) =>
        i === setup.focusedRow ? { ...r, worktree: !r.worktree } : r,
      )
      return {
        state: { ...setup, roles: nextRoles },
        action: { type: 'none' },
      }
    }
  }

  // 8. Space: toggle worktree / permissions, or open inline agent picker on Agent field
  if (key === ' ') {
    if (onPermissionsRow) {
      const nextPerm: AgentPermissionMode = setup.permissions === 'auto' ? 'prompt' : 'auto'
      return {
        state: { ...setup, permissions: nextPerm },
        action: { type: 'none' },
      }
    }

    if (!currentRole) {
      return { state: setup, action: { type: 'none' } }
    }

    if (setup.focusedCol === 'agent') {
      const curIdx = Math.max(0, setup.agentChoices.indexOf(currentRole.agent))
      return {
        state: {
          ...setup,
          agentPicker: {
            roleIndex: setup.focusedRow,
            selectedIndex: curIdx,
            scrollOffset: 0,
          },
        },
        action: { type: 'none' },
      }
    }

    if (setup.focusedCol === 'worktree' && currentRole.agent !== null) {
      const nextRoles = setup.roles.map((r, i) =>
        i === setup.focusedRow ? { ...r, worktree: !r.worktree } : r,
      )
      return {
        state: { ...setup, roles: nextRoles },
        action: { type: 'none' },
      }
    }

    if (setup.focusedCol === 'concurrency' && currentRole.agent !== null) {
      const nextConc =
        currentRole.maxConcurrency >= RUNNER_SETUP_MAX_CONCURRENCY
          ? RUNNER_SETUP_MIN_CONCURRENCY
          : currentRole.maxConcurrency + 1
      const nextRoles = setup.roles.map((r, i) =>
        i === setup.focusedRow ? { ...r, maxConcurrency: nextConc } : r,
      )
      return {
        state: { ...setup, roles: nextRoles },
        action: { type: 'none' },
      }
    }
  }

  return { state: setup, action: { type: 'none' } }
}

// ---------------------------------------------------------------------------
// Width-safe rendering helpers (zero hardcoded padEnd(32) or ─.repeat(56))
// ---------------------------------------------------------------------------

function clampLine(line: string, width: number): string {
  const safeWidth = Math.max(1, Math.floor(width))
  return visibleWidth(line) > safeWidth ? truncateToWidth(line, safeWidth, '…') : line
}

function padVisible(text: string, width: number): string {
  const safeWidth = Math.max(0, Math.floor(width))
  const clipped = visibleWidth(text) > safeWidth ? truncateToWidth(text, safeWidth, '…') : text
  const vis = visibleWidth(clipped)
  return vis < safeWidth ? `${clipped}${' '.repeat(safeWidth - vis)}` : clipped
}

function renderHorizontalRule(width: number, palette: TuiPalette, label?: string): string {
  const safeWidth = Math.max(1, Math.floor(width))
  if (!label) {
    return palette.border('─'.repeat(safeWidth))
  }
  const clippedLabel =
    visibleWidth(label) > Math.max(1, safeWidth - 6)
      ? truncateToWidth(label, Math.max(1, safeWidth - 6), '…')
      : label
  const prefix = `${palette.border('── ')}${palette.boldPaper(clippedLabel)}${palette.border(' ')}`
  const rem = Math.max(0, safeWidth - visibleWidth(prefix))
  return `${prefix}${palette.border('─'.repeat(rem))}`
}

function formatPermissionsLabel(mode: AgentPermissionMode): string {
  return mode === 'auto' ? 'full-auto' : 'prompt'
}

function formatAgentInlineBadge(
  agentId: string | null,
  agents: readonly DetectedAgentOption[],
  palette: TuiPalette,
  compact: boolean,
): string {
  if (agentId === null) {
    return ''
  }
  const meta = agents.find((a) => a.id === agentId)
  if (!meta) {
    return palette.slate('(custom)')
  }
  if (meta.isCustom) {
    return meta.installed
      ? palette.teal(compact ? '✓' : 'custom ✓')
      : palette.amber(compact ? '! missing' : '! not on PATH')
  }
  if (meta.installed && meta.mcpConfigured) {
    return palette.teal(compact ? '(MCP ✓)' : 'MCP ✓')
  }
  if (meta.installed) {
    if (meta.id === 'pi') {
      return palette.teal(compact ? '(CLI ✓)' : 'CLI ✓')
    }
    return palette.amber(compact ? '(no MCP)' : 'installed · no MCP')
  }
  return palette.amber(compact ? '! missing' : '! not on PATH')
}

function formatDetectedAgentsSummary(
  agents: readonly DetectedAgentOption[],
  width: number,
  palette: TuiPalette,
): string {
  const installed = agents.filter((a) => a.installed)
  const missingCount = agents.length - installed.length

  if (installed.length === 0) {
    const text = `Detected: 0 installed · ${String(missingCount)} not on PATH`
    return clampLine(palette.amber(text), width)
  }

  const parts: string[] = []
  for (const agent of installed) {
    parts.push(`${palette.paper(agent.id)} ${palette.teal('✓')}`)
  }
  if (missingCount > 0) {
    const suffix =
      width >= 56 ? `${String(missingCount)} not on PATH` : `${String(missingCount)} missing`
    parts.push(palette.slate(suffix))
  }

  const sep = palette.slate(' · ')
  const prefix = palette.slate('Detected: ')
  const full = `${prefix}${parts.join(sep)}`
  if (visibleWidth(full) <= width) {
    return full
  }

  // Fit as many installed agents as cleanly possible without mid-word breaks
  const compactParts: string[] = []
  let remainingInstalled = installed.length
  for (const agent of installed) {
    const candidate = `${palette.paper(agent.id)} ${palette.teal('✓')}`
    const nextParts = [...compactParts, candidate]
    remainingInstalled -= 1
    const tailParts: string[] = []
    if (remainingInstalled > 0) {
      tailParts.push(palette.slate(`+${String(remainingInstalled)}`))
    }
    if (missingCount > 0) {
      tailParts.push(palette.slate(`${String(missingCount)} missing`))
    }
    const trial = `${prefix}${[...nextParts, ...tailParts].join(sep)}`
    if (visibleWidth(trial) <= width) {
      compactParts.push(candidate)
    } else {
      break
    }
  }

  if (compactParts.length > 0) {
    const omitted = installed.length - compactParts.length
    const tail: string[] = []
    if (omitted > 0) {
      tail.push(palette.slate(`+${String(omitted)}`))
    }
    if (missingCount > 0) {
      tail.push(palette.slate(`${String(missingCount)} missing`))
    }
    return clampLine(`${prefix}${[...compactParts, ...tail].join(sep)}`, width)
  }

  return clampLine(
    `${prefix}${palette.teal(`${String(installed.length)} installed`)}${missingCount > 0 ? `${sep}${palette.slate(`${String(missingCount)} missing`)}` : ''}`,
    width,
  )
}

function renderHeaderLines(setup: RunnerSetupState, width: number, palette: TuiPalette): string[] {
  const boardSuffix = setup.boardKey ? `${setup.boardName} (${setup.boardKey})` : setup.boardName
  const backHintPlain = width >= 48 ? '[Esc] Back' : '[Esc]'
  const backHintStyled = palette.slate(backHintPlain)
  const backWidth = visibleWidth(backHintPlain)

  const titlePrefix = 'Runner Setup · '
  const titleBudget = Math.max(8, width - backWidth - 2)
  const fullTitle = `${titlePrefix}${boardSuffix}`
  const clippedTitle =
    visibleWidth(fullTitle) <= titleBudget
      ? fullTitle
      : truncateToWidth(fullTitle, titleBudget, '…')
  const titleStyled = palette.boldOrange(clippedTitle)
  const gap = Math.max(1, width - visibleWidth(titleStyled) - backWidth)
  const headerLine = clampLine(`${titleStyled}${' '.repeat(gap)}${backHintStyled}`, width)

  const detectedLine = formatDetectedAgentsSummary(setup.agents, width, palette)
  return [headerLine, detectedLine, renderHorizontalRule(width, palette)]
}

function renderAgentPickerOverlay(
  setup: RunnerSetupState,
  width: number,
  height: number,
  palette: TuiPalette,
): string[] {
  const picker = setup.agentPicker
  if (!picker || height <= 0) {
    return []
  }

  const roleName = setup.roles[picker.roleIndex]?.role ?? 'role'
  const innerWidth = Math.max(16, width - 2)
  const listBudget = Math.max(1, height - 2)

  // Window selection around selectedIndex
  let start = picker.scrollOffset
  if (picker.selectedIndex < start) {
    start = picker.selectedIndex
  } else if (picker.selectedIndex >= start + listBudget) {
    start = picker.selectedIndex - listBudget + 1
  }
  start = Math.max(0, Math.min(Math.max(0, setup.agentChoices.length - listBudget), start))

  const title = `Select Agent · ${roleName}`
  const hint = innerWidth >= 46 ? 'Enter pick · Esc back' : 'Enter/Esc'
  const showHint = innerWidth >= visibleWidth(title) + visibleWidth(hint) + 8
  const lines: string[] = []

  if (showHint) {
    const fill = Math.max(1, innerWidth - visibleWidth(title) - visibleWidth(hint) - 6)
    lines.push(
      clampLine(
        `${palette.border('┌─ ')}${palette.boldOrange(title)}${palette.border(` ${'─'.repeat(fill)} `)}${palette.slate(hint)}${palette.border(' ─┐')}`,
        width,
      ),
    )
  } else {
    const clipped = truncateToWidth(title, Math.max(4, innerWidth - 4), '…')
    const fill = Math.max(0, innerWidth - visibleWidth(clipped) - 3)
    lines.push(
      clampLine(
        `${palette.border('┌─ ')}${palette.boldOrange(clipped)}${palette.border(` ${'─'.repeat(fill)}┐`)}`,
        width,
      ),
    )
  }

  for (let i = 0; i < listBudget; i++) {
    const choiceIdx = start + i
    if (choiceIdx >= setup.agentChoices.length) {
      lines.push(`${palette.border('│')}${' '.repeat(innerWidth)}${palette.border('│')}`)
      continue
    }

    const agentId = setup.agentChoices[choiceIdx] ?? null
    const selected = choiceIdx === picker.selectedIndex
    const cursor = selected ? palette.boldOrange('▸ ') : '  '

    let rowContent: string
    if (agentId === null) {
      const label = selected ? palette.boldPaper('skip') : palette.slate('skip')
      const badge = palette.slate('opt-out for this role')
      rowContent = ` ${cursor}${label}  ${badge}`
    } else {
      const meta = setup.agents.find((a) => a.id === agentId)
      const badge = formatAgentInlineBadge(agentId, setup.agents, palette, innerWidth < 52)
      const label = selected ? palette.boldPaper(agentId) : palette.paper(agentId)
      const displaySuffix =
        meta && innerWidth >= 56 && meta.displayName.toLowerCase() !== agentId.toLowerCase()
          ? ` ${palette.slate(`(${meta.displayName})`)}`
          : ''
      rowContent = ` ${cursor}${label}${displaySuffix}${badge ? `  ${badge}` : ''}`
    }

    const fitted = padVisible(rowContent, innerWidth)
    const painted = selected ? palette.paintRowSurface(fitted, innerWidth) : fitted
    lines.push(`${palette.border('│')}${painted}${palette.border('│')}`)
  }

  if (height >= 2) {
    lines.push(palette.border(`└${'─'.repeat(innerWidth)}┘`))
  }

  return lines.slice(0, height)
}

function renderDesktopBody(
  setup: RunnerSetupState,
  width: number,
  height: number,
  palette: TuiPalette,
): string[] {
  if (height <= 0) {
    return []
  }

  const maxRoleLen = setup.roles.reduce((max, r) => Math.max(max, visibleWidth(r.role)), 11)
  const roleColW = Math.min(22, Math.max(14, maxRoleLen + 3))
  const concColW = 13
  const wtColW = 16
  const agentColW = Math.max(20, width - roleColW - concColW - wtColW - 3)

  const headerRow = clampLine(
    `${padVisible(palette.slate('  Role'), roleColW)} ${padVisible(palette.slate('Agent'), agentColW)} ${padVisible(palette.slate('Concurrency'), concColW)} ${padVisible(palette.slate('Worktree'), wtColW)}`,
    width,
  )

  const roleRows: string[] = setup.roles.map((draft, idx) => {
    const isRowFocused = setup.focusedRow === idx
    const isSkipped = draft.agent === null
    const pointer = isRowFocused ? palette.boldOrange('▸ ') : '  '
    const roleLabel = isRowFocused
      ? palette.boldPaper(draft.role)
      : isSkipped
        ? palette.slate(draft.role)
        : palette.paper(draft.role)
    const roleCell = padVisible(`${pointer}${roleLabel}`, roleColW)

    // Agent cell: ◀ agent ▶ + badge
    const agentFocused = isRowFocused && setup.focusedCol === 'agent'
    const agentText = draft.agent ?? 'skip'
    const arrowsLeft = agentFocused ? palette.boldOrange('◀ ') : palette.slate('◀ ')
    const arrowsRight = agentFocused ? palette.boldOrange(' ▶') : palette.slate(' ▶')
    const agentStyled = isSkipped
      ? agentFocused
        ? palette.boldPaper('skip')
        : palette.slate('skip')
      : agentFocused
        ? palette.boldTeal(agentText)
        : palette.paper(agentText)
    const badge = formatAgentInlineBadge(draft.agent, setup.agents, palette, false)
    const agentCell = padVisible(
      `${arrowsLeft}${agentStyled}${arrowsRight}${badge ? ` ${badge}` : ''}`,
      agentColW,
    )

    // Concurrency cell: ◀ 1 ▶
    const concFocused = isRowFocused && setup.focusedCol === 'concurrency' && !isSkipped
    const concCell = isSkipped
      ? padVisible(palette.slate('  —'), concColW)
      : padVisible(
          `${concFocused ? palette.boldOrange('◀ ') : palette.slate('◀ ')}${concFocused ? palette.boldPaper(String(draft.maxConcurrency)) : palette.paper(String(draft.maxConcurrency))}${concFocused ? palette.boldOrange(' ▶') : palette.slate(' ▶')}`,
          concColW,
        )

    // Worktree cell: [✓] Isolated / [ ] Shared
    const wtFocused = isRowFocused && setup.focusedCol === 'worktree' && !isSkipped
    const wtCheck = draft.worktree
      ? wtFocused
        ? palette.boldTeal('[✓]')
        : palette.teal('[✓]')
      : wtFocused
        ? palette.boldAmber('[ ]')
        : palette.slate('[ ]')
    const wtLabel = draft.worktree
      ? wtFocused
        ? palette.boldPaper('Isolated')
        : palette.paper('Isolated')
      : wtFocused
        ? palette.boldPaper('Shared')
        : palette.slate('Shared')
    const wtCell = isSkipped
      ? padVisible(palette.slate('—'), wtColW)
      : padVisible(`${wtCheck} ${wtLabel}`, wtColW)

    const rawLine = clampLine(`${roleCell} ${agentCell} ${concCell} ${wtCell}`, width)
    return isRowFocused ? palette.paintRowSurface(rawLine, width) : padVisible(rawLine, width)
  })

  // Runner defaults row (Permissions)
  const permFocused = setup.focusedRow === setup.roles.length
  const permPointer = permFocused ? palette.boldOrange('▸ ') : '  '
  const permLabel = permFocused ? palette.boldPaper('Permissions') : palette.paper('Permissions')
  const permLeftArrow = permFocused ? palette.boldOrange('◀ ') : palette.slate('◀ ')
  const permRightArrow = permFocused ? palette.boldOrange(' ▶') : palette.slate(' ▶')
  const permVal = formatPermissionsLabel(setup.permissions)
  const permValStyled = permFocused ? palette.boldTeal(permVal) : palette.teal(permVal)
  const permHint = palette.slate('(full-auto | prompt)')
  const permRaw = clampLine(
    `${padVisible(`${permPointer}${permLabel}`, roleColW)} ${permLeftArrow}${permValStyled}${permRightArrow}  ${permHint}`,
    width,
  )
  const permRow = permFocused ? palette.paintRowSurface(permRaw, width) : padVisible(permRaw, width)

  // Window role rows if terminal height is tight
  const fixedChromeLines = 3 // table header + defaults rule + permissions row
  const roleBudget = Math.max(1, height - fixedChromeLines)
  const focusedRoleIdx = Math.min(Math.max(0, setup.roles.length - 1), setup.focusedRow)
  let start = 0
  if (focusedRoleIdx >= roleBudget) {
    start = focusedRoleIdx - roleBudget + 1
  }
  const visibleRoleRows = roleRows.slice(start, start + roleBudget)

  const lines: string[] = [headerRow, ...visibleRoleRows]
  if (lines.length < height - 2) {
    lines.push('')
  }
  if (lines.length < height - 1) {
    lines.push(renderHorizontalRule(width, palette, 'Runner defaults'))
  }
  if (lines.length < height) {
    lines.push(permRow)
  }

  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }
  return lines.slice(0, height)
}

function renderNarrowCardBody(
  setup: RunnerSetupState,
  width: number,
  height: number,
  palette: TuiPalette,
): string[] {
  if (height <= 0) {
    return []
  }

  interface CardLine {
    text: string
    isFocusedLine: boolean
  }

  const allLines: CardLine[] = []

  for (let idx = 0; idx < setup.roles.length; idx++) {
    const draft = setup.roles[idx]!
    const isRoleFocused = setup.focusedRow === idx
    const isSkipped = draft.agent === null

    // Line 1: Role header (▸ developer)
    const rolePrefix = isRoleFocused ? palette.boldOrange('▸ ') : palette.slate('· ')
    const roleName = isRoleFocused
      ? palette.boldPaper(draft.role)
      : isSkipped
        ? palette.slate(draft.role)
        : palette.boldPaper(draft.role)
    allLines.push({
      text: padVisible(clampLine(`${rolePrefix}${roleName}`, width), width),
      isFocusedLine: false,
    })

    // Line 2: Agent selector (Agent: ◀ antigravity ▶ (MCP ✓))
    const agentFocused = isRoleFocused && setup.focusedCol === 'agent'
    const agentText = draft.agent ?? 'skip'
    const aLeft = agentFocused ? palette.boldOrange('◀ ') : palette.slate('◀ ')
    const aRight = agentFocused ? palette.boldOrange(' ▶') : palette.slate(' ▶')
    const aVal = isSkipped
      ? agentFocused
        ? palette.boldPaper('skip')
        : palette.slate('skip')
      : agentFocused
        ? palette.boldTeal(agentText)
        : palette.paper(agentText)
    const badge = formatAgentInlineBadge(draft.agent, setup.agents, palette, true)
    const agentRaw = clampLine(
      `  ${palette.slate('Agent:')} ${aLeft}${aVal}${aRight}${badge ? ` ${badge}` : ''}`,
      width,
    )
    allLines.push({
      text: agentFocused ? palette.paintRowSurface(agentRaw, width) : padVisible(agentRaw, width),
      isFocusedLine: agentFocused,
    })

    // Line 3: Slots + Worktree (only when role is not skipped)
    if (!isSkipped) {
      const concFocused = isRoleFocused && setup.focusedCol === 'concurrency'
      const wtFocused = isRoleFocused && setup.focusedCol === 'worktree'
      const cLeft = concFocused ? palette.boldOrange('◀ ') : palette.slate('◀ ')
      const cRight = concFocused ? palette.boldOrange(' ▶') : palette.slate(' ▶')
      const cVal = concFocused
        ? palette.boldPaper(String(draft.maxConcurrency))
        : palette.paper(String(draft.maxConcurrency))

      const wtBox = draft.worktree
        ? wtFocused
          ? palette.boldTeal('[✓]')
          : palette.teal('[✓]')
        : wtFocused
          ? palette.boldAmber('[ ]')
          : palette.slate('[ ]')
      const wtVal = draft.worktree
        ? wtFocused
          ? palette.boldPaper('On')
          : palette.paper('On')
        : wtFocused
          ? palette.boldPaper('Off')
          : palette.slate('Off')

      const slotsWtRaw = clampLine(
        `  ${palette.slate('Slots:')} ${cLeft}${cVal}${cRight}  ${palette.slate('Worktree:')} ${wtBox} ${wtVal}`,
        width,
      )
      const lineFocused = concFocused || wtFocused
      allLines.push({
        text: lineFocused
          ? palette.paintRowSurface(slotsWtRaw, width)
          : padVisible(slotsWtRaw, width),
        isFocusedLine: lineFocused,
      })
    }

    // Blank spacing between cards when vertical space permits
    if (idx < setup.roles.length - 1) {
      allLines.push({ text: ' '.repeat(width), isFocusedLine: false })
    }
  }

  // Permissions row
  allLines.push({ text: renderHorizontalRule(width, palette), isFocusedLine: false })
  const permFocused = setup.focusedRow === setup.roles.length
  const permPrefix = permFocused ? palette.boldOrange('▸ ') : '  '
  const pLeft = permFocused ? palette.boldOrange('◀ ') : palette.slate('◀ ')
  const pRight = permFocused ? palette.boldOrange(' ▶') : palette.slate(' ▶')
  const pVal = formatPermissionsLabel(setup.permissions)
  const pStyled = permFocused ? palette.boldTeal(pVal) : palette.teal(pVal)
  const permRaw = clampLine(
    `${permPrefix}${palette.slate('Permissions:')} ${pLeft}${pStyled}${pRight}`,
    width,
  )
  allLines.push({
    text: permFocused ? palette.paintRowSurface(permRaw, width) : padVisible(permRaw, width),
    isFocusedLine: permFocused,
  })

  // Scroll window keeping the focused line visible
  const focusedIdx = Math.max(
    0,
    allLines.findIndex((l) => l.isFocusedLine),
  )
  let start = 0
  if (allLines.length > height) {
    // Keep 1 line of context (e.g. role header) above focused line when possible
    const preferredTop = Math.max(0, focusedIdx - 1)
    if (focusedIdx >= height) {
      start = Math.min(allLines.length - height, preferredTop)
    }
  }

  const visible = allLines.slice(start, start + height).map((l) => l.text)
  while (visible.length < height) {
    visible.push(' '.repeat(width))
  }
  return visible.slice(0, height)
}

export function renderRunnerSetupStatusLine(
  setup: RunnerSetupState,
  width: number,
  palette: TuiPalette,
): string {
  const safeWidth = Math.max(1, Math.floor(width))

  if (setup.confirmMissingBinaries) {
    const missingNames = [
      ...new Set(setup.confirmMissingBinaries.missingAgents.map((m) => m.binary)),
    ]
    const namesText = missingNames.join(', ')
    const full = `⚠ Missing on PATH (${namesText}) — save anyway? [y/Enter] Yes  [n/Esc] No`
    const compact = `⚠ ${namesText} not on PATH. Save? [y] Yes [n] No`
    const chosen = visibleWidth(full) <= safeWidth ? full : compact
    const clipped = clampLine(palette.boldAmber(chosen), safeWidth)
    return palette.paintAmberSurface(clipped, safeWidth)
  }

  if (setup.validationNotice) {
    const notice = `⚠ ${setup.validationNotice}`
    const clipped = clampLine(palette.boldAmber(notice), safeWidth)
    return palette.paintAmberSurface(clipped, safeWidth)
  }

  if (setup.agentPicker) {
    const text = 'Pick an agent with ↑/↓ and press Enter or Space · Esc to cancel'
    return clampLine(palette.slate(text), safeWidth)
  }

  const fallbackNote = setup.usedFallbackRoles
    ? safeWidth >= 60
      ? `Default roles (developer, reviewer) · writes ${LOCAL_CONFIG_FILENAME}`
      : `Default roles · ${LOCAL_CONFIG_FILENAME}`
    : safeWidth >= 52
      ? `Writes ${LOCAL_CONFIG_FILENAME} (gitignored)`
      : `Writes ${LOCAL_CONFIG_FILENAME}`
  return clampLine(`${palette.slate('·')} ${palette.slate(fallbackNote)}`, safeWidth)
}

export function renderRunnerSetupKeyHints(
  setup: RunnerSetupState,
  width: number,
  palette: TuiPalette,
): string {
  const safeWidth = Math.max(1, Math.floor(width))

  if (setup.confirmMissingBinaries) {
    const hint = `${palette.boldPaper('[y/Enter]')} ${palette.slate('Save anyway')}  ${palette.boldPaper('[n/Esc]')} ${palette.slate('Back')}`
    return clampLine(hint, safeWidth)
  }

  if (setup.agentPicker) {
    const hint = `${palette.boldPaper('[↑/↓]')} ${palette.slate('Move')}  ${palette.boldPaper('[Enter/Space]')} ${palette.slate('Select')}  ${palette.boldPaper('[Esc]')} ${palette.slate('Back')}`
    return clampLine(hint, safeWidth)
  }

  if (safeWidth >= 78) {
    return clampLine(
      `${palette.boldTeal('[Enter]')} ${palette.paper('Save & Start')}  ${palette.boldPaper('[s]')} ${palette.slate('Save')}  ${palette.boldPaper('[←/→]')} ${palette.slate('Edit')}  ${palette.boldPaper('[Space]')} ${palette.slate('Pick/Toggle')}  ${palette.boldPaper('[Tab]')} ${palette.slate('Col')}  ${palette.boldPaper('[Esc]')} ${palette.slate('Cancel')}`,
      safeWidth,
    )
  }

  if (safeWidth >= 58) {
    return clampLine(
      `${palette.boldTeal('[Enter]')} ${palette.paper('Save & Start')}  ${palette.boldPaper('[s]')} ${palette.slate('Save')}  ${palette.boldPaper('[Space]')} ${palette.slate('Pick')}  ${palette.boldPaper('[Esc]')} ${palette.slate('Cancel')}`,
      safeWidth,
    )
  }

  if (safeWidth >= 52) {
    return clampLine(
      `${palette.boldTeal('[Enter]')} ${palette.paper('Save & Start')}  ${palette.boldPaper('[s]')} ${palette.slate('Save')}  ${palette.boldPaper('[Space]')} ${palette.slate('Pick')}  ${palette.boldPaper('[Esc]')}`,
      safeWidth,
    )
  }

  // Phone SSH (42–51 cols): fits strictly within 42 cols!
  return clampLine(
    `${palette.boldTeal('[Enter]')} ${palette.paper('Save & Start')}  ${palette.boldPaper('[s]')} ${palette.slate('Save')}  ${palette.boldPaper('[Esc]')}`,
    safeWidth,
  )
}

export interface RenderRunnerSetupOptions {
  width: number
  height: number
  palette: TuiPalette
}

export function renderRunnerSetupView(
  setup: RunnerSetupState,
  options: RenderRunnerSetupOptions,
): string[] {
  const safeWidth = Math.max(30, Math.floor(options.width))
  const safeHeight = Math.max(1, Math.floor(options.height))
  const { palette } = options

  const headerLines = renderHeaderLines(setup, safeWidth, palette)
  const contentHeight = Math.max(0, safeHeight - headerLines.length)

  let bodyLines: string[]
  if (setup.agentPicker) {
    bodyLines = renderAgentPickerOverlay(setup, safeWidth, contentHeight, palette)
  } else if (safeWidth >= RUNNER_SETUP_DESKTOP_MIN_WIDTH) {
    bodyLines = renderDesktopBody(setup, safeWidth, contentHeight, palette)
  } else {
    bodyLines = renderNarrowCardBody(setup, safeWidth, contentHeight, palette)
  }

  const combined = [...headerLines, ...bodyLines].map((line) => clampLine(line, safeWidth))
  while (combined.length < safeHeight) {
    combined.push(' '.repeat(safeWidth))
  }
  return combined.slice(0, safeHeight)
}
