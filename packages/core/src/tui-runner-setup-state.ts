import { accessSync, constants, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  OFFICIAL_MCP_CLIENT_SPECS,
  detectAllMcpClients,
  type OfficialMcpClientId,
} from './agent-clients'
import {
  getKnownModelsForAgent,
  getThinkingLevelsForAgent,
  supportsLiveModelDiscovery,
  type AgentModelCatalogResult,
  type AgentModelOption,
} from './agent-models'
import {
  DEFAULT_CONFIG_PERMISSIONS,
  SupersonicLocalConfigSchema,
  mergeWorkspaceConfigs,
  type AgentPermissionMode,
  type CustomAgentTemplate,
  type LoadedWorkspaceConfig,
  type LocalBoardRunnerConfig,
  type LocalRoleRunnerConfig,
  type LocalRunnerConfig,
  type ResolvedRoleRunnerConfig,
  type ResolvedWorkspaceConfig,
  type RoleRunnerConfig,
  type SupersonicLocalConfig,
  type SupersonicLocalConfigInput,
} from './config'
import type { BoardMetadata, BoardSnapshot } from './mcp-client'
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

export type RunnerSetupColumn =
  | 'enabled'
  | 'agent'
  | 'model'
  | 'thinking'
  | 'concurrency'
  | 'worktree'

export interface RunnerSetupRoleDraft {
  role: string
  /** Whether this role is enabled for autonomous claiming; disabling preserves saved settings. */
  enabled: boolean
  /** Selected agent id, or `null` when opted out (`skip`). */
  agent: string | null
  /** Optional configured model override (`undefined` = inherit agent default). */
  model?: string
  /** Optional configured thinking/reasoning effort override (`undefined` = inherit agent default). */
  thinking?: string
  maxConcurrency: number
  worktree: boolean
  /** Whether this role already existed in shared or local config when Runner Setup opened. */
  wasConfigured?: boolean
}

export interface RunnerSetupBoardDraft {
  boardId: string
  boardName: string
  boardKey: string
  enabled: boolean
  /** Optional board-level worktree default from config (`runner.boards.<boardId>.worktree`). */
  worktree?: boolean
  roles: RunnerSetupRoleDraft[]
  usedFallbackRoles: boolean
  /** Whether this board already existed in shared or local config when Runner Setup opened. */
  wasConfigured?: boolean
}

export interface RunnerSetupAgentPickerState {
  boardIndex: number
  roleIndex: number
  selectedIndex: number
  scrollOffset: number
}

export interface RunnerSetupModelPickerState {
  boardIndex: number
  roleIndex: number
  agent: string
  query: string
  selectedIndex: number
  scrollOffset: number
}

export interface RunnerSetupThinkingPickerState {
  boardIndex: number
  roleIndex: number
  agent: string
  selectedIndex: number
  scrollOffset: number
}

export interface RunnerSetupModelPickerItem {
  readonly kind: 'default' | 'option' | 'custom'
  readonly id: string | null
  readonly label: string
  readonly detail?: string
}

export interface RunnerSetupMissingBinaryEntry {
  boardId: string
  boardKey: string
  role: string
  agent: string
  binary: string
}

export interface RunnerSetupMissingBinaryConfirm {
  mode: 'save_and_start' | 'save_only'
  missingAgents: RunnerSetupMissingBinaryEntry[]
}

export interface RunnerSetupRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface RunnerSetupBoardTabHitTarget {
  readonly boardIndex: number
  readonly rect: RunnerSetupRect
}

export interface RunnerSetupRoleRowHitTarget {
  readonly roleIndex: number
  readonly rowRect: RunnerSetupRect
  readonly enabledRect?: RunnerSetupRect
  readonly agentRect?: RunnerSetupRect
  readonly modelRect?: RunnerSetupRect
  readonly thinkingRect?: RunnerSetupRect
  readonly concurrencyRect?: RunnerSetupRect
  readonly concurrencyDecrementRect?: RunnerSetupRect
  readonly concurrencyIncrementRect?: RunnerSetupRect
  readonly worktreeRect?: RunnerSetupRect
}

export interface RunnerSetupHitMap {
  readonly boardTabs: readonly RunnerSetupBoardTabHitTarget[]
  readonly boardEnabledRect?: RunnerSetupRect
  readonly roleRows: readonly RunnerSetupRoleRowHitTarget[]
  readonly permissionsRect?: RunnerSetupRect
  readonly globalConcurrencyRect?: RunnerSetupRect
  readonly globalConcurrencyDecrementRect?: RunnerSetupRect
  readonly globalConcurrencyIncrementRect?: RunnerSetupRect
  readonly agentPickerRows?: readonly {
    readonly choiceIndex: number
    readonly rect: RunnerSetupRect
  }[]
  readonly modelPickerRows?: readonly {
    readonly itemIndex: number
    readonly rect: RunnerSetupRect
  }[]
  readonly thinkingPickerRows?: readonly {
    readonly choiceIndex: number
    readonly rect: RunnerSetupRect
  }[]
}

export interface RunnerSetupState {
  /** Active board ID (mirrors `boards[activeBoardIndex].boardId`). */
  boardId: string
  /** Active board name (mirrors `boards[activeBoardIndex].boardName`). */
  boardName: string
  /** Active board key (mirrors `boards[activeBoardIndex].boardKey`). */
  boardKey: string
  projectName?: string
  /** All active project boards editable in this Runner Setup session. */
  boards: RunnerSetupBoardDraft[]
  /** Currently viewed board tab index (`0..boards.length - 1`). */
  activeBoardIndex: number
  agents: DetectedAgentOption[]
  /** Ordered selector choices: installed+configured -> installed -> skip (null) -> missing */
  agentChoices: Array<string | null>
  /** Active board role drafts (mirrors `boards[activeBoardIndex].roles`). */
  roles: RunnerSetupRoleDraft[]
  /** Whether the workspace root is inside a Git working tree. */
  isGitRepo: boolean
  /** Whether the active board fell back to default roles. */
  usedFallbackRoles: boolean
  permissions: AgentPermissionMode
  /** Optional global concurrency cap across all watched boards (`null` = unlimited). */
  globalMaxConcurrency: number | null
  returnView: CockpitWorkspaceView
  /**
   * Focused row in the active board view:
   * - `-2`: board tab strip (when `boards.length > 1`)
   * - `-1`: per-board Enabled toggle
   * - `0..roles.length - 1`: role rows
   * - `roles.length`: Runner defaults → Permissions
   * - `roles.length + 1`: Runner defaults → Global max concurrency
   */
  focusedRow: number
  focusedCol: RunnerSetupColumn
  scrollOffset: number
  agentPicker: RunnerSetupAgentPickerState | null
  modelPicker: RunnerSetupModelPickerState | null
  thinkingPicker: RunnerSetupThinkingPickerState | null
  modelCatalogs: Record<string, AgentModelCatalogResult>
  validationNotice: string | null
  confirmMissingBinaries: RunnerSetupMissingBinaryConfirm | null
}

export type RunnerSetupAction =
  | { type: 'none' }
  | { type: 'save'; startRunner: boolean }
  | { type: 'cancel' }

export const RUNNER_SETUP_BOARD_TABS_ROW = -2
export const RUNNER_SETUP_BOARD_ENABLED_ROW = -1
export const RUNNER_SETUP_DESKTOP_MIN_WIDTH = 88
export const RUNNER_SETUP_MIN_CONCURRENCY = 1
export const RUNNER_SETUP_MAX_CONCURRENCY = 8
export const RUNNER_SETUP_MAX_GLOBAL_CONCURRENCY = 16
export const NO_ENABLED_BOARDS_NOTICE =
  'No boards enabled yet — toggle at least one board and role ON to start'

const DEFAULT_FALLBACK_ROLES = ['developer', 'reviewer'] as const

type RunnerSetupBoardInput = Pick<
  BoardSnapshot['board'] | BoardMetadata,
  'id' | 'name' | 'key' | 'roles' | 'statuses'
>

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
    ...(options.env ? { env: options.env } : {}),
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

export function discoverBoardRoles(
  board: Pick<BoardSnapshot['board'], 'roles' | 'statuses'> & {
    id?: string
    name?: string
    key?: string
    stage_order?: string[]
  },
): {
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

export function isBoardDraftActivelyWatched(board: RunnerSetupBoardDraft): boolean {
  return board.enabled && board.roles.some((r) => r.enabled && r.agent !== null)
}

export function syncActiveBoardFields(setup: RunnerSetupState): RunnerSetupState {
  const clampedIdx = Math.max(
    0,
    Math.min(Math.max(0, setup.boards.length - 1), setup.activeBoardIndex),
  )
  const active = setup.boards[clampedIdx]
  if (!active) {
    return setup
  }
  return {
    ...setup,
    activeBoardIndex: clampedIdx,
    boardId: active.boardId,
    boardName: active.boardName,
    boardKey: active.boardKey,
    roles: active.roles,
    usedFallbackRoles: active.usedFallbackRoles,
  }
}

export function updateActiveBoardDraft(
  setup: RunnerSetupState,
  updater: (board: RunnerSetupBoardDraft) => RunnerSetupBoardDraft,
): RunnerSetupState {
  const nextBoards = setup.boards.map((board, idx) =>
    idx === setup.activeBoardIndex ? updater(board) : board,
  )
  return syncActiveBoardFields({
    ...setup,
    boards: nextBoards,
  })
}

export function getMinRow(setup: RunnerSetupState): number {
  return setup.boards.length > 1 ? RUNNER_SETUP_BOARD_TABS_ROW : RUNNER_SETUP_BOARD_ENABLED_ROW
}

export function getPermissionsRow(setup: RunnerSetupState): number {
  return setup.roles.length
}

export function getGlobalConcurrencyRow(setup: RunnerSetupState): number {
  return setup.roles.length + 1
}

export interface CreateRunnerSetupStateOptions {
  /** Current board (used as initial active tab, or sole board when `boards` is omitted). */
  board: RunnerSetupBoardInput
  /** All active project boards for multi-board tabs. When omitted, defaults to `[board]`. */
  boards?: readonly RunnerSetupBoardInput[]
  /** Optional initial active board ID (defaults to `board.id`). */
  initialBoardId?: string
  workspaceConfig: ResolvedWorkspaceConfig
  agents: readonly DetectedAgentOption[]
  /** Whether the workspace root is inside a Git working tree (defaults to `true`). */
  isGitRepo?: boolean
  returnView?: CockpitWorkspaceView
  projectName?: string
  /** Optional inline notice shown on open (e.g. pressing `R` with zero enabled boards). */
  initialNotice?: string | null
  /** Optional pre-populated model catalogs per agent (used by tests or background discovery). */
  modelCatalogs?: Record<string, AgentModelCatalogResult>
}

export function buildInitialModelCatalogs(
  agents: readonly DetectedAgentOption[],
  overrides?: Record<string, AgentModelCatalogResult>,
): Record<string, AgentModelCatalogResult> {
  const catalogs: Record<string, AgentModelCatalogResult> = {}
  for (const agent of agents) {
    const known = getKnownModelsForAgent(agent.id)
    catalogs[agent.id] = {
      agent: agent.id,
      models: known,
      status: supportsLiveModelDiscovery(agent.id) && agent.installed ? 'idle' : 'ready',
    }
  }
  if (overrides) {
    for (const [agentId, result] of Object.entries(overrides)) {
      catalogs[agentId] = result
    }
  }
  return catalogs
}

export function applyModelCatalogToRunnerSetup(
  setup: RunnerSetupState,
  catalog: AgentModelCatalogResult,
): RunnerSetupState {
  const nextCatalogs: Record<string, AgentModelCatalogResult> = {
    ...setup.modelCatalogs,
    [catalog.agent]: catalog,
  }
  let nextModelPicker = setup.modelPicker
  if (nextModelPicker && nextModelPicker.agent === catalog.agent) {
    const nextSetupPreview: RunnerSetupState = { ...setup, modelCatalogs: nextCatalogs }
    const items = buildModelPickerItems(nextSetupPreview, nextModelPicker)
    const clampedIndex = Math.max(
      0,
      Math.min(Math.max(0, items.length - 1), nextModelPicker.selectedIndex),
    )
    nextModelPicker = {
      ...nextModelPicker,
      selectedIndex: clampedIndex,
    }
  }
  return {
    ...setup,
    modelCatalogs: nextCatalogs,
    modelPicker: nextModelPicker,
  }
}

export function getModelOptionsForAgent(
  setup: RunnerSetupState,
  agent: string | null,
  currentModel?: string,
): AgentModelOption[] {
  if (!agent) {
    return []
  }
  const catalog = setup.modelCatalogs[agent]
  const base = catalog ? catalog.models : getKnownModelsForAgent(agent)
  const options: AgentModelOption[] = [...base]
  const trimmedCurrent = currentModel?.trim()
  if (trimmedCurrent && !options.some((opt) => opt.id === trimmedCurrent)) {
    options.push({
      id: trimmedCurrent,
      label: trimmedCurrent,
      detail: 'configured',
      source: 'known',
    })
  }
  return options
}

export function buildModelPickerItems(
  setup: RunnerSetupState,
  picker: RunnerSetupModelPickerState,
): RunnerSetupModelPickerItem[] {
  const roleDraft = setup.boards[picker.boardIndex]?.roles[picker.roleIndex]
  const allOptions = getModelOptionsForAgent(setup, picker.agent, roleDraft?.model)
  const rawQuery = picker.query.trim()
  const lowerQuery = rawQuery.toLowerCase()

  const items: RunnerSetupModelPickerItem[] = []
  if (!rawQuery || '(default)'.includes(lowerQuery) || 'default'.includes(lowerQuery)) {
    items.push({
      kind: 'default',
      id: null,
      label: '(default)',
      detail: 'inherit agent default',
    })
  }

  let exactMatch = false
  for (const opt of allOptions) {
    if (rawQuery && opt.id === rawQuery) {
      exactMatch = true
    }
    const haystack = `${opt.id} ${opt.label ?? ''} ${opt.detail ?? ''}`.toLowerCase()
    if (!lowerQuery || haystack.includes(lowerQuery)) {
      items.push({
        kind: 'option',
        id: opt.id,
        label: opt.label ?? opt.id,
        ...(opt.detail ? { detail: opt.detail } : {}),
      })
    }
  }

  if (rawQuery && !exactMatch) {
    items.push({
      kind: 'custom',
      id: rawQuery,
      label: rawQuery,
      detail: 'use custom model ID',
    })
  }

  return items
}

export function getThinkingChoicesForRole(agent: string | null): Array<string | null> {
  if (!agent) {
    return [null]
  }
  return [null, ...getThinkingLevelsForAgent(agent)]
}

function buildBoardDraft(
  board: RunnerSetupBoardInput,
  workspaceConfig: ResolvedWorkspaceConfig,
  agents: readonly DetectedAgentOption[],
  isGitRepo: boolean,
): RunnerSetupBoardDraft {
  const { roles: discoveredRoles, usedFallback } = discoverBoardRoles(board)
  const existingBoardCfg = workspaceConfig.runner.boards[board.id]
  const hasExistingBoard = Boolean(existingBoardCfg)
  const existingRolesRaw = existingBoardCfg?.roles ?? {}
  const boardWorktree = existingBoardCfg?.worktree

  const roleNames = [...discoveredRoles]
  for (const configuredRole of Object.keys(existingRolesRaw)) {
    if (!roleNames.includes(configuredRole)) {
      roleNames.push(configuredRole)
    }
  }

  const defaultSuggestedAgent = pickDefaultAgentForRole({
    ...(workspaceConfig.default_agent ? { defaultAgent: workspaceConfig.default_agent } : {}),
    agents,
  })

  const roleDrafts: RunnerSetupRoleDraft[] = roleNames.map((role) => {
    const rawRoleCfg = existingRolesRaw[role]
    if (rawRoleCfg) {
      const resolvedAgent =
        rawRoleCfg.agent ?? workspaceConfig.default_agent ?? defaultSuggestedAgent
      const configuredModel = rawRoleCfg.model?.trim() || undefined
      const configuredThinking = rawRoleCfg.thinking?.trim() || undefined
      return {
        role,
        enabled: rawRoleCfg.enabled !== false,
        agent: resolvedAgent,
        ...(configuredModel ? { model: configuredModel } : {}),
        ...(configuredThinking ? { thinking: configuredThinking } : {}),
        maxConcurrency: Math.max(
          RUNNER_SETUP_MIN_CONCURRENCY,
          Math.min(RUNNER_SETUP_MAX_CONCURRENCY, rawRoleCfg.max_concurrency ?? 1),
        ),
        worktree: isGitRepo ? (rawRoleCfg.worktree ?? boardWorktree ?? true) : false,
        wasConfigured: true,
      }
    }

    return {
      role,
      enabled: false,
      agent: defaultSuggestedAgent,
      maxConcurrency: 1,
      worktree: isGitRepo ? (boardWorktree ?? true) : false,
      wasConfigured: false,
    }
  })

  const boardEnabled = hasExistingBoard ? (existingBoardCfg?.enabled ?? true) : false

  return {
    boardId: board.id,
    boardName: board.name,
    boardKey: board.key ?? '',
    enabled: boardEnabled,
    ...(boardWorktree !== undefined ? { worktree: boardWorktree } : {}),
    roles: roleDrafts,
    usedFallbackRoles: usedFallback,
    wasConfigured: hasExistingBoard,
  }
}

export function createRunnerSetupState(options: CreateRunnerSetupStateOptions): RunnerSetupState {
  const { board, workspaceConfig, agents } = options
  const isGitRepo = options.isGitRepo ?? true
  const inputBoards: RunnerSetupBoardInput[] =
    options.boards && options.boards.length > 0 ? [...options.boards] : [board]

  if (!inputBoards.some((b) => b.id === board.id)) {
    inputBoards.unshift(board)
  }

  const boardDrafts = inputBoards.map((b) => buildBoardDraft(b, workspaceConfig, agents, isGitRepo))
  const targetBoardId = options.initialBoardId ?? board.id
  const initialIdx = Math.max(
    0,
    boardDrafts.findIndex((b) => b.boardId === targetBoardId),
  )

  const agentChoices = orderAgentsForSelector(agents)
  for (const bDraft of boardDrafts) {
    for (const draft of bDraft.roles) {
      if (draft.agent !== null && !agentChoices.includes(draft.agent)) {
        agentChoices.push(draft.agent)
      }
    }
  }

  const activeDraft = boardDrafts[initialIdx]!
  const initialFocusedRow = activeDraft.enabled ? 0 : RUNNER_SETUP_BOARD_ENABLED_ROW
  const initialFocusedCol: RunnerSetupColumn = activeDraft.enabled ? 'enabled' : 'enabled'

  return syncActiveBoardFields({
    boardId: activeDraft.boardId,
    boardName: activeDraft.boardName,
    boardKey: activeDraft.boardKey,
    ...(options.projectName ? { projectName: options.projectName } : {}),
    boards: boardDrafts,
    activeBoardIndex: initialIdx,
    agents: [...agents],
    agentChoices,
    roles: activeDraft.roles,
    isGitRepo,
    usedFallbackRoles: activeDraft.usedFallbackRoles,
    permissions: workspaceConfig.runner.permissions,
    globalMaxConcurrency: workspaceConfig.runner.max_concurrency ?? null,
    returnView: options.returnView ?? 'board',
    focusedRow: initialFocusedRow,
    focusedCol: initialFocusedCol,
    scrollOffset: 0,
    agentPicker: null,
    modelPicker: null,
    thinkingPicker: null,
    modelCatalogs: buildInitialModelCatalogs(agents, options.modelCatalogs),
    validationNotice: options.initialNotice ?? null,
    confirmMissingBinaries: null,
  })
}

/**
 * Merges asynchronously fetched board metadata (`refreshed`) into an open Runner Setup
 * state (`currentSetup`), preserving user edits on already-known boards while keeping
 * `focusedRow` (including Permissions / Global max concurrency offsets), `focusedCol`,
 * `scrollOffset`, and `agentPicker` valid when fallback roles are replaced.
 */
export function hydrateRunnerSetupState(
  currentSetup: RunnerSetupState,
  refreshed: RunnerSetupState,
): RunnerSetupState {
  const mergedBoards = refreshed.boards.map((freshBoard) => {
    const prev = currentSetup.boards.find((b) => b.boardId === freshBoard.boardId)
    if (!prev) {
      return freshBoard
    }
    if (!prev.usedFallbackRoles || freshBoard.usedFallbackRoles) {
      return prev
    }
    return {
      ...freshBoard,
      enabled: prev.enabled,
    }
  })

  if (mergedBoards.length === 0) {
    return currentSetup
  }

  const activeIdx = Math.max(
    0,
    mergedBoards.findIndex((b) => b.boardId === currentSetup.boardId),
  )
  const prevActiveBoard = currentSetup.boards.find((b) => b.boardId === currentSetup.boardId)
  const activeBoard = mergedBoards[activeIdx]!
  const prevRolesLen = currentSetup.roles.length
  const nextRolesLen = activeBoard.roles.length
  const activeBoardHydratedFromFallback =
    Boolean(prevActiveBoard?.usedFallbackRoles) && !activeBoard.usedFallbackRoles

  let nextFocusedRow: number
  if (currentSetup.focusedRow === RUNNER_SETUP_BOARD_TABS_ROW) {
    nextFocusedRow =
      mergedBoards.length > 1 ? RUNNER_SETUP_BOARD_TABS_ROW : RUNNER_SETUP_BOARD_ENABLED_ROW
  } else if (currentSetup.focusedRow === RUNNER_SETUP_BOARD_ENABLED_ROW) {
    nextFocusedRow = RUNNER_SETUP_BOARD_ENABLED_ROW
  } else if (currentSetup.focusedRow >= prevRolesLen) {
    const defaultsOffset = currentSetup.focusedRow - prevRolesLen
    nextFocusedRow = Math.min(nextRolesLen + 1, nextRolesLen + defaultsOffset)
  } else if (nextRolesLen === 0) {
    nextFocusedRow = RUNNER_SETUP_BOARD_ENABLED_ROW
  } else {
    nextFocusedRow = Math.min(nextRolesLen - 1, Math.max(0, currentSetup.focusedRow))
  }

  const targetRole =
    nextFocusedRow >= 0 && nextFocusedRow < nextRolesLen
      ? activeBoard.roles[nextFocusedRow]
      : undefined
  const nextFocusedCol: RunnerSetupColumn =
    nextFocusedRow < 0 || nextFocusedRow >= nextRolesLen
      ? 'enabled'
      : targetRole && targetRole.agent === null && currentSetup.focusedCol !== 'enabled'
        ? 'agent'
        : !currentSetup.isGitRepo && currentSetup.focusedCol === 'worktree'
          ? 'concurrency'
          : currentSetup.focusedCol

  const nextAgentChoices = [...currentSetup.agentChoices]
  for (const choice of refreshed.agentChoices) {
    if (!nextAgentChoices.includes(choice)) {
      nextAgentChoices.push(choice)
    }
  }

  const resolveHydratedPickerRoleIndex = (prevRoleIndex: number): number => {
    if (activeBoardHydratedFromFallback) {
      const prevRoleName = currentSetup.roles[prevRoleIndex]?.role
      return prevRoleName ? activeBoard.roles.findIndex((r) => r.role === prevRoleName) : -1
    }
    return Math.min(nextRolesLen - 1, Math.max(0, prevRoleIndex))
  }

  let nextAgentPicker: RunnerSetupAgentPickerState | null = null
  if (currentSetup.agentPicker && nextRolesLen > 0 && nextAgentChoices.length > 0) {
    const picker = currentSetup.agentPicker
    const clampedSelected = Math.min(nextAgentChoices.length - 1, Math.max(0, picker.selectedIndex))
    const clampedScroll = Math.min(
      Math.max(0, nextAgentChoices.length - 1),
      Math.max(0, picker.scrollOffset),
    )
    const matchedRoleIdx = resolveHydratedPickerRoleIndex(picker.roleIndex)
    if (matchedRoleIdx >= 0) {
      nextAgentPicker = {
        ...picker,
        boardIndex: activeIdx,
        roleIndex: matchedRoleIdx,
        selectedIndex: clampedSelected,
        scrollOffset: clampedScroll,
      }
    }
  }

  let nextModelPicker: RunnerSetupModelPickerState | null = null
  if (currentSetup.modelPicker && nextRolesLen > 0) {
    const picker = currentSetup.modelPicker
    const matchedRoleIdx = resolveHydratedPickerRoleIndex(picker.roleIndex)
    const matchedRole = matchedRoleIdx >= 0 ? activeBoard.roles[matchedRoleIdx] : undefined
    if (matchedRole && matchedRole.agent !== null && matchedRole.agent === picker.agent) {
      nextModelPicker = {
        ...picker,
        boardIndex: activeIdx,
        roleIndex: matchedRoleIdx,
      }
    }
  }

  let nextThinkingPicker: RunnerSetupThinkingPickerState | null = null
  if (currentSetup.thinkingPicker && nextRolesLen > 0) {
    const picker = currentSetup.thinkingPicker
    const matchedRoleIdx = resolveHydratedPickerRoleIndex(picker.roleIndex)
    const matchedRole = matchedRoleIdx >= 0 ? activeBoard.roles[matchedRoleIdx] : undefined
    if (matchedRole && matchedRole.agent !== null && matchedRole.agent === picker.agent) {
      const choices = getThinkingChoicesForRole(picker.agent)
      const clampedSelected =
        choices.length > 0 ? Math.min(choices.length - 1, Math.max(0, picker.selectedIndex)) : 0
      const clampedScroll =
        choices.length > 0 ? Math.min(choices.length - 1, Math.max(0, picker.scrollOffset)) : 0
      nextThinkingPicker = {
        ...picker,
        boardIndex: activeIdx,
        roleIndex: matchedRoleIdx,
        selectedIndex: clampedSelected,
        scrollOffset: clampedScroll,
      }
    }
  }

  const nextScrollOffset =
    nextRolesLen === 0
      ? 0
      : Math.min(Math.max(0, nextRolesLen - 1), Math.max(0, currentSetup.scrollOffset))

  return syncActiveBoardFields({
    ...currentSetup,
    boards: mergedBoards,
    activeBoardIndex: activeIdx,
    agentChoices: nextAgentChoices,
    roles: activeBoard.roles,
    usedFallbackRoles: activeBoard.usedFallbackRoles,
    focusedRow: nextFocusedRow,
    focusedCol: nextFocusedCol,
    scrollOffset: nextScrollOffset,
    agentPicker: nextAgentPicker,
    modelPicker: nextModelPicker,
    thinkingPicker: nextThinkingPicker,
    modelCatalogs: {
      ...refreshed.modelCatalogs,
      ...currentSetup.modelCatalogs,
    },
  })
}

export interface BuildRunnerSetupConfigResult {
  localConfig: SupersonicLocalConfig
  resolvedConfig: ResolvedWorkspaceConfig
}

export function buildRunnerSetupLocalConfig(
  setup: RunnerSetupState,
  loaded: LoadedWorkspaceConfig,
): BuildRunnerSetupConfigResult {
  const syncedBoards = setup.boards.map((board, idx) =>
    idx === setup.activeBoardIndex ? { ...board, roles: setup.roles } : board,
  )

  const firstConfiguredAgent = syncedBoards
    .flatMap((b) => b.roles)
    .filter((r) => r.enabled && r.agent !== null)
    .map((r) => r.agent)
    .find((agent): agent is string => Boolean(agent))
  const effectiveDefaultAgent = loaded.config.default_agent ?? firstConfiguredAgent

  const nextLocalBoards: Record<string, LocalBoardRunnerConfig | null> = {
    ...loaded.local?.runner?.boards,
  }

  for (const boardDraft of syncedBoards) {
    const sharedBoard = loaded.shared?.runner?.boards?.[boardDraft.boardId]
    const existingLocalBoard = loaded.local?.runner?.boards?.[boardDraft.boardId]
    const hadAnyBoardConfig =
      sharedBoard !== undefined ||
      (existingLocalBoard !== undefined && existingLocalBoard !== null) ||
      boardDraft.wasConfigured === true

    const hasAnyEnabledRole = boardDraft.roles.some((r) => r.enabled && r.agent !== null)
    const hasAnyConfiguredRole = boardDraft.roles.some(
      (r) => r.wasConfigured || r.enabled || sharedBoard?.roles?.[r.role] !== undefined,
    )

    if (!hadAnyBoardConfig && !boardDraft.enabled && !hasAnyEnabledRole) {
      continue
    }

    const nextLocalBoardRoles: Record<string, LocalRoleRunnerConfig | null> = {
      ...(existingLocalBoard && existingLocalBoard !== null
        ? (existingLocalBoard.roles ?? {})
        : {}),
    }

    const existingLocalBoardWorktree =
      existingLocalBoard && existingLocalBoard !== null ? existingLocalBoard.worktree : undefined
    let nextLocalBoardWorktree: boolean | undefined
    if (!setup.isGitRepo) {
      if (sharedBoard?.worktree === true) {
        nextLocalBoardWorktree = false
      } else if (existingLocalBoardWorktree === false) {
        nextLocalBoardWorktree = false
      }
    } else if (
      existingLocalBoardWorktree !== undefined ||
      (boardDraft.worktree !== undefined && boardDraft.worktree !== sharedBoard?.worktree)
    ) {
      nextLocalBoardWorktree = boardDraft.worktree
    }
    const effectiveBoardWorktree =
      nextLocalBoardWorktree ?? sharedBoard?.worktree ?? setup.isGitRepo

    for (const draft of boardDraft.roles) {
      const sharedRole = sharedBoard?.roles?.[draft.role]
      const existingLocalRole =
        existingLocalBoard && existingLocalBoard !== null
          ? existingLocalBoard.roles?.[draft.role]
          : undefined
      const hadRoleConfig =
        sharedRole !== undefined ||
        (existingLocalRole !== undefined && existingLocalRole !== null) ||
        draft.wasConfigured === true

      if (draft.agent === null) {
        if (sharedRole !== undefined) {
          nextLocalBoardRoles[draft.role] = null
        } else {
          delete nextLocalBoardRoles[draft.role]
        }
        continue
      }

      if (!draft.enabled && !hadRoleConfig && !draft.model?.trim() && !draft.thinking?.trim()) {
        delete nextLocalBoardRoles[draft.role]
        continue
      }

      const sparseRole: LocalRoleRunnerConfig = {}
      if (!draft.enabled) {
        sparseRole.enabled = false
      } else if (sharedRole?.enabled === false) {
        sparseRole.enabled = true
      }

      if (
        draft.agent !== effectiveDefaultAgent ||
        (sharedRole?.agent !== undefined && sharedRole.agent !== draft.agent)
      ) {
        sparseRole.agent = draft.agent
      }
      const draftModel = draft.model?.trim() || undefined
      if (draftModel) {
        if (sharedRole?.model !== draftModel) {
          sparseRole.model = draftModel
        }
      } else if (sharedRole?.model !== undefined) {
        sparseRole.model = null
      }
      const draftThinking = draft.thinking?.trim() || undefined
      if (draftThinking) {
        if (sharedRole?.thinking !== draftThinking) {
          sparseRole.thinking = draftThinking
        }
      } else if (sharedRole?.thinking !== undefined) {
        sparseRole.thinking = null
      }
      if (
        draft.maxConcurrency !== 1 ||
        (sharedRole?.max_concurrency !== undefined &&
          sharedRole.max_concurrency !== draft.maxConcurrency)
      ) {
        sparseRole.max_concurrency = draft.maxConcurrency
      }
      const targetRoleWorktree = setup.isGitRepo ? draft.worktree : false
      const inheritedRoleWorktree = sharedRole?.worktree ?? effectiveBoardWorktree
      if (targetRoleWorktree !== inheritedRoleWorktree) {
        sparseRole.worktree = targetRoleWorktree
      }
      nextLocalBoardRoles[draft.role] = sparseRole
    }

    if (!hadAnyBoardConfig && !boardDraft.enabled && !hasAnyConfiguredRole) {
      continue
    }

    const boardLabel = setup.projectName
      ? `${setup.projectName} / ${boardDraft.boardKey || boardDraft.boardName}`
      : boardDraft.boardKey
        ? `${boardDraft.boardName} / ${boardDraft.boardKey}`
        : boardDraft.boardName

    const nextLocalBoard: LocalBoardRunnerConfig = {
      name: boardLabel,
      enabled: boardDraft.enabled,
      ...(nextLocalBoardWorktree !== undefined ? { worktree: nextLocalBoardWorktree } : {}),
      roles: nextLocalBoardRoles,
    }
    nextLocalBoards[boardDraft.boardId] = nextLocalBoard
  }

  const sharedGlobalCap = loaded.shared?.runner?.max_concurrency
  const globalCapPatch: Pick<LocalRunnerConfig, 'max_concurrency'> =
    setup.globalMaxConcurrency !== null
      ? { max_concurrency: setup.globalMaxConcurrency }
      : sharedGlobalCap !== undefined
        ? { max_concurrency: null }
        : {}

  const nextLocalRunner: LocalRunnerConfig = {
    ...(loaded.local?.runner?.cooldown_ms !== undefined
      ? { cooldown_ms: loaded.local.runner.cooldown_ms }
      : {}),
    ...(loaded.local?.runner?.post_handoff_grace_ms !== undefined
      ? { post_handoff_grace_ms: loaded.local.runner.post_handoff_grace_ms }
      : {}),
    ...(setup.permissions !== DEFAULT_CONFIG_PERMISSIONS ||
    (loaded.shared?.runner?.permissions !== undefined &&
      loaded.shared.runner.permissions !== setup.permissions)
      ? { permissions: setup.permissions }
      : {}),
    ...globalCapPatch,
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
