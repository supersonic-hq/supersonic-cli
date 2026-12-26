import { accessSync, constants, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  type TuiMouseEvent,
} from '@earendil-works/pi-tui'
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
import type { BoardMetadata, BoardSnapshot } from './mcp-client'
import {
  TUI_AGENT_PICKER_DIALOG_MAX_WIDTH,
  TUI_RUNNER_SETUP_ENABLED_SPACER_MIN_HEIGHT,
  computeFloatingDialogLayout,
} from './tui-layout'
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

export type RunnerSetupColumn = 'enabled' | 'agent' | 'concurrency' | 'worktree'

export interface RunnerSetupRoleDraft {
  role: string
  /** Whether this role is enabled for autonomous claiming; disabling preserves saved settings. */
  enabled: boolean
  /** Selected agent id, or `null` when opted out (`skip`). */
  agent: string | null
  /** Optional configured model override (preserved on save and displayed inline). */
  model?: string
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
  validationNotice: string | null
  confirmMissingBinaries: RunnerSetupMissingBinaryConfirm | null
}

export type RunnerSetupAction =
  | { type: 'none' }
  | { type: 'save'; startRunner: boolean }
  | { type: 'cancel' }

export const RUNNER_SETUP_BOARD_TABS_ROW = -2
export const RUNNER_SETUP_BOARD_ENABLED_ROW = -1
export const RUNNER_SETUP_DESKTOP_MIN_WIDTH = 72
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

function isBoardDraftActivelyWatched(board: RunnerSetupBoardDraft): boolean {
  return board.enabled && board.roles.some((r) => r.enabled && r.agent !== null)
}

function syncActiveBoardFields(setup: RunnerSetupState): RunnerSetupState {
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

function updateActiveBoardDraft(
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

  // Include any configured roles on this board even if they are not currently in board.roles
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
      return {
        role,
        enabled: rawRoleCfg.enabled !== false,
        agent: resolvedAgent,
        ...(configuredModel ? { model: configuredModel } : {}),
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

  // Opt-in enablement: configured boards preserve their `enabled` flag (default `true`);
  // brand-new or unconfigured boards start OFF (`enabled: false`) so nothing is auto-enabled.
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

  let nextAgentPicker: RunnerSetupAgentPickerState | null = null
  if (currentSetup.agentPicker && nextRolesLen > 0 && nextAgentChoices.length > 0) {
    const picker = currentSetup.agentPicker
    const clampedSelected = Math.min(nextAgentChoices.length - 1, Math.max(0, picker.selectedIndex))
    const clampedScroll = Math.min(
      Math.max(0, nextAgentChoices.length - 1),
      Math.max(0, picker.scrollOffset),
    )
    if (activeBoardHydratedFromFallback) {
      const prevRoleName = currentSetup.roles[picker.roleIndex]?.role
      const matchedRoleIdx = prevRoleName
        ? activeBoard.roles.findIndex((r) => r.role === prevRoleName)
        : -1
      if (matchedRoleIdx >= 0) {
        nextAgentPicker = {
          ...picker,
          boardIndex: activeIdx,
          roleIndex: matchedRoleIdx,
          selectedIndex: clampedSelected,
          scrollOffset: clampedScroll,
        }
      } else {
        nextAgentPicker = null
      }
    } else {
      nextAgentPicker = {
        ...picker,
        boardIndex: activeIdx,
        roleIndex: Math.min(nextRolesLen - 1, Math.max(0, picker.roleIndex)),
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
  // Keep `setup.roles` edits made directly on top-level `setup.roles` (compat for unit tests)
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
      // Untouched unconfigured board — do not pollute config.local.json
      continue
    }

    const nextLocalBoardRoles: Record<string, RoleRunnerConfig | null> = {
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

      if (!draft.enabled && !hadRoleConfig && !draft.model?.trim()) {
        // Untouched unconfigured role stays omitted
        delete nextLocalBoardRoles[draft.role]
        continue
      }

      const sparseRole: RoleRunnerConfig = {}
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
      if (
        draftModel &&
        (sharedRole?.model !== draftModel || existingLocalRole?.model !== undefined)
      ) {
        sparseRole.model = draftModel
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

interface FocusStop {
  row: number
  col: RunnerSetupColumn
}

function getMinRow(setup: RunnerSetupState): number {
  return setup.boards.length > 1 ? RUNNER_SETUP_BOARD_TABS_ROW : RUNNER_SETUP_BOARD_ENABLED_ROW
}

function getPermissionsRow(setup: RunnerSetupState): number {
  return setup.roles.length
}

function getGlobalConcurrencyRow(setup: RunnerSetupState): number {
  return setup.roles.length + 1
}

function buildFocusStops(setup: RunnerSetupState): FocusStop[] {
  const stops: FocusStop[] = []
  if (setup.boards.length > 1) {
    stops.push({ row: RUNNER_SETUP_BOARD_TABS_ROW, col: 'enabled' })
  }
  stops.push({ row: RUNNER_SETUP_BOARD_ENABLED_ROW, col: 'enabled' })
  for (let i = 0; i < setup.roles.length; i++) {
    const role = setup.roles[i]!
    stops.push({ row: i, col: 'enabled' })
    stops.push({ row: i, col: 'agent' })
    if (role.agent !== null) {
      stops.push({ row: i, col: 'concurrency' })
      if (setup.isGitRepo) {
        stops.push({ row: i, col: 'worktree' })
      }
    }
  }
  stops.push({ row: getPermissionsRow(setup), col: 'enabled' })
  stops.push({ row: getGlobalConcurrencyRow(setup), col: 'enabled' })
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
  const minRow = getMinRow(setup)
  const maxRow = getGlobalConcurrencyRow(setup)
  const nextRow = Math.max(minRow, Math.min(maxRow, setup.focusedRow + delta))
  if (nextRow < 0 || nextRow >= setup.roles.length) {
    return { ...setup, focusedRow: nextRow, focusedCol: 'enabled' }
  }
  const targetRole = setup.roles[nextRow]
  const nextCol: RunnerSetupColumn =
    targetRole && targetRole.agent === null && setup.focusedCol !== 'enabled'
      ? 'agent'
      : !setup.isGitRepo && setup.focusedCol === 'worktree'
        ? 'concurrency'
        : setup.focusedCol
  return {
    ...setup,
    focusedRow: nextRow,
    focusedCol: nextCol,
  }
}

function switchBoardTab(setup: RunnerSetupState, nextIndex: number): RunnerSetupState {
  if (setup.boards.length <= 1) {
    return setup
  }
  const bounded = ((nextIndex % setup.boards.length) + setup.boards.length) % setup.boards.length
  if (bounded === setup.activeBoardIndex) {
    return setup
  }
  const targetBoard = setup.boards[bounded]!
  const nextRow =
    setup.focusedRow === RUNNER_SETUP_BOARD_TABS_ROW
      ? RUNNER_SETUP_BOARD_TABS_ROW
      : setup.focusedRow === RUNNER_SETUP_BOARD_ENABLED_ROW
        ? RUNNER_SETUP_BOARD_ENABLED_ROW
        : setup.focusedRow >= setup.roles.length
          ? Math.min(
              targetBoard.roles.length + 1,
              setup.focusedRow - setup.roles.length + targetBoard.roles.length,
            )
          : Math.min(Math.max(0, targetBoard.roles.length - 1), setup.focusedRow)

  const targetRole =
    nextRow >= 0 && nextRow < targetBoard.roles.length ? targetBoard.roles[nextRow] : undefined
  const nextCol: RunnerSetupColumn =
    nextRow < 0 || nextRow >= targetBoard.roles.length
      ? 'enabled'
      : targetRole && targetRole.agent === null && setup.focusedCol !== 'enabled'
        ? 'agent'
        : !setup.isGitRepo && setup.focusedCol === 'worktree'
          ? 'concurrency'
          : setup.focusedCol

  return syncActiveBoardFields({
    ...setup,
    activeBoardIndex: bounded,
    focusedRow: nextRow,
    focusedCol: nextCol,
    agentPicker: null,
  })
}

function findMissingBinaries(setup: RunnerSetupState): RunnerSetupMissingBinaryEntry[] {
  const missing: RunnerSetupMissingBinaryEntry[] = []
  for (const board of setup.boards) {
    if (!board.enabled) {
      continue
    }
    for (const draft of board.roles) {
      if (!draft.enabled || draft.agent === null) {
        continue
      }
      const meta = setup.agents.find((a) => a.id === draft.agent)
      if (meta && !meta.installed) {
        missing.push({
          boardId: board.boardId,
          boardKey: board.boardKey || board.boardName,
          role: draft.role,
          agent: meta.id,
          binary: meta.binary,
        })
      }
    }
  }
  return missing
}

function countEnabledBoardRoles(setup: RunnerSetupState): number {
  let count = 0
  for (const board of setup.boards) {
    if (!board.enabled) {
      continue
    }
    for (const role of board.roles) {
      if (role.enabled && role.agent !== null) {
        count += 1
      }
    }
  }
  return count
}

function hasAnyExistingConfig(setup: RunnerSetupState): boolean {
  return setup.boards.some((b) => b.wasConfigured)
}

function attemptSave(
  setup: RunnerSetupState,
  mode: 'save_and_start' | 'save_only',
): { state: RunnerSetupState; action: RunnerSetupAction } {
  const enabledCount = countEnabledBoardRoles(setup)
  if (enabledCount === 0 && (mode === 'save_and_start' || !hasAnyExistingConfig(setup))) {
    return {
      state: {
        ...setup,
        validationNotice: NO_ENABLED_BOARDS_NOTICE,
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

function adjustGlobalConcurrency(current: number | null, delta: 1 | -1): number | null {
  if (delta > 0) {
    if (current === null) {
      return 1
    }
    return Math.min(RUNNER_SETUP_MAX_GLOBAL_CONCURRENCY, current + 1)
  }
  if (current === null) {
    return null
  }
  if (current <= 1) {
    return null
  }
  return current - 1
}

function cycleGlobalConcurrency(current: number | null): number | null {
  if (current === null) {
    return 1
  }
  if (current >= RUNNER_SETUP_MAX_GLOBAL_CONCURRENCY) {
    return null
  }
  return current + 1
}

function toggleRoleEnabled(setup: RunnerSetupState, roleIdx: number): RunnerSetupState {
  const target = setup.roles[roleIdx]
  if (!target) {
    return setup
  }
  const nextEnabled = !target.enabled
  const fallbackAgent =
    nextEnabled && target.agent === null
      ? (setup.agentChoices.find((choice): choice is string => choice !== null) ?? null)
      : target.agent
  return updateActiveBoardDraft(
    {
      ...setup,
      validationNotice: null,
    },
    (board) => ({
      ...board,
      roles: board.roles.map((r, i) =>
        i === roleIdx ? { ...r, enabled: nextEnabled, agent: fallbackAgent } : r,
      ),
    }),
  )
}

function toggleBoardEnabled(setup: RunnerSetupState): RunnerSetupState {
  return updateActiveBoardDraft(
    {
      ...setup,
      validationNotice: null,
    },
    (board) => ({
      ...board,
      enabled: !board.enabled,
    }),
  )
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
      const nextState = updateActiveBoardDraft(
        {
          ...setup,
          agentPicker: null,
          validationNotice: null,
        },
        (board) => ({
          ...board,
          roles: board.roles.map((r, i) =>
            i === picker.roleIndex
              ? { ...r, agent: chosen, ...(chosen === null ? { enabled: false } : {}) }
              : r,
          ),
        }),
      )
      return { state: nextState, action: { type: 'none' } }
    }
    return { state: setup, action: { type: 'none' } }
  }

  // 3. Cancel without writing
  if (key === '\u001b') {
    return { state: setup, action: { type: 'cancel' } }
  }

  // 4. Direct board tab shortcuts `[` / `]` (and `<` / `>`) when >1 board exists
  if (setup.boards.length > 1) {
    if (key === '[' || key === '<') {
      return { state: switchBoardTab(setup, setup.activeBoardIndex - 1), action: { type: 'none' } }
    }
    if (key === ']' || key === '>') {
      return { state: switchBoardTab(setup, setup.activeBoardIndex + 1), action: { type: 'none' } }
    }
  }

  // 5. Save & Start (Enter) / Save only (s)
  if (key === '\r' || key === '\n') {
    return attemptSave(setup, 'save_and_start')
  }
  if (key === 's' || key === 'S') {
    return attemptSave(setup, 'save_only')
  }

  // 6. Row / Field navigation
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

  const onBoardTabsRow = setup.focusedRow === RUNNER_SETUP_BOARD_TABS_ROW && setup.boards.length > 1
  const onBoardEnabledRow = setup.focusedRow === RUNNER_SETUP_BOARD_ENABLED_ROW
  const onPermissionsRow = setup.focusedRow === getPermissionsRow(setup)
  const onGlobalConcurrencyRow = setup.focusedRow >= getGlobalConcurrencyRow(setup)
  const currentRole =
    setup.focusedRow >= 0 && setup.focusedRow < setup.roles.length
      ? setup.roles[setup.focusedRow]
      : undefined

  // 7. Direct concurrency +/- shortcuts on role rows or Global max concurrency row
  if (key === '+' || key === '=' || key === '-') {
    const delta: 1 | -1 = key === '-' ? -1 : 1
    if (onGlobalConcurrencyRow) {
      return {
        state: {
          ...setup,
          globalMaxConcurrency: adjustGlobalConcurrency(setup.globalMaxConcurrency, delta),
        },
        action: { type: 'none' },
      }
    }
    if (currentRole && currentRole.agent !== null) {
      const nextConc = Math.max(
        RUNNER_SETUP_MIN_CONCURRENCY,
        Math.min(RUNNER_SETUP_MAX_CONCURRENCY, currentRole.maxConcurrency + delta),
      )
      return {
        state: updateActiveBoardDraft({ ...setup, validationNotice: null }, (board) => ({
          ...board,
          roles: board.roles.map((r, i) =>
            i === setup.focusedRow ? { ...r, maxConcurrency: nextConc } : r,
          ),
        })),
        action: { type: 'none' },
      }
    }
  }

  // 8. Value editing: Left/Right (and h/l)
  const isLeft = key === '\u001b[D' || key === '\u001bOD' || key === 'h'
  const isRight = key === '\u001b[C' || key === '\u001bOC' || key === 'l'

  if (isLeft || isRight) {
    const delta: 1 | -1 = isRight ? 1 : -1

    if (onBoardTabsRow) {
      return {
        state: switchBoardTab(setup, setup.activeBoardIndex + delta),
        action: { type: 'none' },
      }
    }

    if (onBoardEnabledRow) {
      return { state: toggleBoardEnabled(setup), action: { type: 'none' } }
    }

    if (onPermissionsRow) {
      const nextPerm: AgentPermissionMode = setup.permissions === 'auto' ? 'prompt' : 'auto'
      return {
        state: { ...setup, permissions: nextPerm },
        action: { type: 'none' },
      }
    }

    if (onGlobalConcurrencyRow) {
      return {
        state: {
          ...setup,
          globalMaxConcurrency: adjustGlobalConcurrency(setup.globalMaxConcurrency, delta),
        },
        action: { type: 'none' },
      }
    }

    if (!currentRole) {
      return { state: setup, action: { type: 'none' } }
    }

    if (setup.focusedCol === 'enabled') {
      return { state: toggleRoleEnabled(setup, setup.focusedRow), action: { type: 'none' } }
    }

    if (setup.focusedCol === 'agent') {
      const choices = setup.agentChoices
      if (choices.length === 0) {
        return { state: setup, action: { type: 'none' } }
      }
      const curIdx = choices.indexOf(currentRole.agent)
      const nextIdx = curIdx === -1 ? 0 : (curIdx + delta + choices.length) % choices.length
      const nextAgent = choices[nextIdx] ?? null
      const nextState = updateActiveBoardDraft(
        {
          ...setup,
          focusedCol: nextAgent === null ? 'agent' : setup.focusedCol,
          validationNotice: null,
        },
        (board) => ({
          ...board,
          roles: board.roles.map((r, i) =>
            i === setup.focusedRow
              ? { ...r, agent: nextAgent, ...(nextAgent === null ? { enabled: false } : {}) }
              : r,
          ),
        }),
      )
      return { state: nextState, action: { type: 'none' } }
    }

    if (setup.focusedCol === 'concurrency' && currentRole.agent !== null) {
      const nextConc = Math.max(
        RUNNER_SETUP_MIN_CONCURRENCY,
        Math.min(RUNNER_SETUP_MAX_CONCURRENCY, currentRole.maxConcurrency + delta),
      )
      return {
        state: updateActiveBoardDraft(setup, (board) => ({
          ...board,
          roles: board.roles.map((r, i) =>
            i === setup.focusedRow ? { ...r, maxConcurrency: nextConc } : r,
          ),
        })),
        action: { type: 'none' },
      }
    }

    if (setup.focusedCol === 'worktree' && currentRole.agent !== null && setup.isGitRepo) {
      return {
        state: updateActiveBoardDraft(setup, (board) => ({
          ...board,
          roles: board.roles.map((r, i) =>
            i === setup.focusedRow ? { ...r, worktree: !r.worktree } : r,
          ),
        })),
        action: { type: 'none' },
      }
    }
  }

  // 9. Space: toggle board/role enabled, worktree, permissions, global cap, or open agent picker
  if (key === ' ') {
    if (onBoardTabsRow) {
      return {
        state: switchBoardTab(setup, setup.activeBoardIndex + 1),
        action: { type: 'none' },
      }
    }

    if (onBoardEnabledRow) {
      return { state: toggleBoardEnabled(setup), action: { type: 'none' } }
    }

    if (onPermissionsRow) {
      const nextPerm: AgentPermissionMode = setup.permissions === 'auto' ? 'prompt' : 'auto'
      return {
        state: { ...setup, permissions: nextPerm },
        action: { type: 'none' },
      }
    }

    if (onGlobalConcurrencyRow) {
      return {
        state: {
          ...setup,
          globalMaxConcurrency: cycleGlobalConcurrency(setup.globalMaxConcurrency),
        },
        action: { type: 'none' },
      }
    }

    if (!currentRole) {
      return { state: setup, action: { type: 'none' } }
    }

    if (setup.focusedCol === 'enabled') {
      return { state: toggleRoleEnabled(setup, setup.focusedRow), action: { type: 'none' } }
    }

    if (setup.focusedCol === 'agent') {
      const curIdx = Math.max(0, setup.agentChoices.indexOf(currentRole.agent))
      return {
        state: {
          ...setup,
          agentPicker: {
            boardIndex: setup.activeBoardIndex,
            roleIndex: setup.focusedRow,
            selectedIndex: curIdx,
            scrollOffset: 0,
          },
        },
        action: { type: 'none' },
      }
    }

    if (setup.focusedCol === 'worktree' && currentRole.agent !== null && setup.isGitRepo) {
      return {
        state: updateActiveBoardDraft(setup, (board) => ({
          ...board,
          roles: board.roles.map((r, i) =>
            i === setup.focusedRow ? { ...r, worktree: !r.worktree } : r,
          ),
        })),
        action: { type: 'none' },
      }
    }

    if (setup.focusedCol === 'concurrency' && currentRole.agent !== null) {
      const nextConc =
        currentRole.maxConcurrency >= RUNNER_SETUP_MAX_CONCURRENCY
          ? RUNNER_SETUP_MIN_CONCURRENCY
          : currentRole.maxConcurrency + 1
      return {
        state: updateActiveBoardDraft(setup, (board) => ({
          ...board,
          roles: board.roles.map((r, i) =>
            i === setup.focusedRow ? { ...r, maxConcurrency: nextConc } : r,
          ),
        })),
        action: { type: 'none' },
      }
    }
  }

  return { state: setup, action: { type: 'none' } }
}

function rectContains(rect: RunnerSetupRect, x: number, y: number): boolean {
  return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height
}

export function handleRunnerSetupMouse(
  setup: RunnerSetupState,
  event: TuiMouseEvent,
  hitMap: RunnerSetupHitMap,
): { state: RunnerSetupState; action: RunnerSetupAction; handled: boolean } {
  if (event.type !== 'click' || event.button !== 'left') {
    return { state: setup, action: { type: 'none' }, handled: false }
  }

  if (setup.confirmMissingBinaries) {
    return { state: setup, action: { type: 'none' }, handled: true }
  }

  if (setup.agentPicker && hitMap.agentPickerRows) {
    const hitChoice = hitMap.agentPickerRows.find((r) => rectContains(r.rect, event.x, event.y))
    if (hitChoice) {
      const chosen = setup.agentChoices[hitChoice.choiceIndex] ?? null
      const nextState = updateActiveBoardDraft(
        {
          ...setup,
          agentPicker: null,
          validationNotice: null,
        },
        (board) => ({
          ...board,
          roles: board.roles.map((r, i) =>
            i === setup.agentPicker!.roleIndex
              ? { ...r, agent: chosen, ...(chosen === null ? { enabled: false } : {}) }
              : r,
          ),
        }),
      )
      return { state: nextState, action: { type: 'none' }, handled: true }
    }
    return {
      state: { ...setup, agentPicker: null },
      action: { type: 'none' },
      handled: true,
    }
  }

  // Board tab strip click
  const hitTab = hitMap.boardTabs.find((t) => rectContains(t.rect, event.x, event.y))
  if (hitTab) {
    return {
      state: switchBoardTab(setup, hitTab.boardIndex),
      action: { type: 'none' },
      handled: true,
    }
  }

  // Per-board enabled toggle click
  if (hitMap.boardEnabledRect && rectContains(hitMap.boardEnabledRect, event.x, event.y)) {
    const next = toggleBoardEnabled({
      ...setup,
      focusedRow: RUNNER_SETUP_BOARD_ENABLED_ROW,
      focusedCol: 'enabled',
    })
    return { state: next, action: { type: 'none' }, handled: true }
  }

  // Role row click
  for (const rowHit of hitMap.roleRows) {
    if (!rectContains(rowHit.rowRect, event.x, event.y)) {
      continue
    }
    const roleDraft = setup.roles[rowHit.roleIndex]
    if (!roleDraft) {
      continue
    }
    if (rowHit.enabledRect && rectContains(rowHit.enabledRect, event.x, event.y)) {
      return {
        state: toggleRoleEnabled(
          { ...setup, focusedRow: rowHit.roleIndex, focusedCol: 'enabled' },
          rowHit.roleIndex,
        ),
        action: { type: 'none' },
        handled: true,
      }
    }
    if (rowHit.agentRect && rectContains(rowHit.agentRect, event.x, event.y)) {
      const curIdx = Math.max(0, setup.agentChoices.indexOf(roleDraft.agent))
      return {
        state: {
          ...setup,
          focusedRow: rowHit.roleIndex,
          focusedCol: 'agent',
          agentPicker: {
            boardIndex: setup.activeBoardIndex,
            roleIndex: rowHit.roleIndex,
            selectedIndex: curIdx,
            scrollOffset: 0,
          },
        },
        action: { type: 'none' },
        handled: true,
      }
    }
    if (roleDraft.agent !== null) {
      const concDelta: 1 | -1 | 0 =
        rowHit.concurrencyDecrementRect &&
        rectContains(rowHit.concurrencyDecrementRect, event.x, event.y)
          ? -1
          : rowHit.concurrencyIncrementRect &&
              rectContains(rowHit.concurrencyIncrementRect, event.x, event.y)
            ? 1
            : 0
      if (concDelta !== 0) {
        const nextConc = Math.max(
          RUNNER_SETUP_MIN_CONCURRENCY,
          Math.min(RUNNER_SETUP_MAX_CONCURRENCY, roleDraft.maxConcurrency + concDelta),
        )
        return {
          state: updateActiveBoardDraft(
            { ...setup, focusedRow: rowHit.roleIndex, focusedCol: 'concurrency' },
            (board) => ({
              ...board,
              roles: board.roles.map((r, i) =>
                i === rowHit.roleIndex ? { ...r, maxConcurrency: nextConc } : r,
              ),
            }),
          ),
          action: { type: 'none' },
          handled: true,
        }
      }
      if (rowHit.concurrencyRect && rectContains(rowHit.concurrencyRect, event.x, event.y)) {
        return {
          state: { ...setup, focusedRow: rowHit.roleIndex, focusedCol: 'concurrency' },
          action: { type: 'none' },
          handled: true,
        }
      }
    }
    if (
      setup.isGitRepo &&
      rowHit.worktreeRect &&
      roleDraft.agent !== null &&
      rectContains(rowHit.worktreeRect, event.x, event.y)
    ) {
      return {
        state: updateActiveBoardDraft(
          { ...setup, focusedRow: rowHit.roleIndex, focusedCol: 'worktree' },
          (board) => ({
            ...board,
            roles: board.roles.map((r, i) =>
              i === rowHit.roleIndex ? { ...r, worktree: !r.worktree } : r,
            ),
          }),
        ),
        action: { type: 'none' },
        handled: true,
      }
    }
    return {
      state: { ...setup, focusedRow: rowHit.roleIndex, focusedCol: 'enabled' },
      action: { type: 'none' },
      handled: true,
    }
  }

  // Permissions row click
  if (hitMap.permissionsRect && rectContains(hitMap.permissionsRect, event.x, event.y)) {
    const nextPerm: AgentPermissionMode = setup.permissions === 'auto' ? 'prompt' : 'auto'
    return {
      state: {
        ...setup,
        focusedRow: getPermissionsRow(setup),
        focusedCol: 'enabled',
        permissions: nextPerm,
      },
      action: { type: 'none' },
      handled: true,
    }
  }

  // Global max concurrency row click
  const globalConcDelta: 1 | -1 | 0 =
    hitMap.globalConcurrencyDecrementRect &&
    rectContains(hitMap.globalConcurrencyDecrementRect, event.x, event.y)
      ? -1
      : hitMap.globalConcurrencyIncrementRect &&
          rectContains(hitMap.globalConcurrencyIncrementRect, event.x, event.y)
        ? 1
        : 0
  if (globalConcDelta !== 0) {
    return {
      state: {
        ...setup,
        focusedRow: getGlobalConcurrencyRow(setup),
        focusedCol: 'enabled',
        globalMaxConcurrency: adjustGlobalConcurrency(setup.globalMaxConcurrency, globalConcDelta),
      },
      action: { type: 'none' },
      handled: true,
    }
  }
  if (
    hitMap.globalConcurrencyRect &&
    rectContains(hitMap.globalConcurrencyRect, event.x, event.y)
  ) {
    return {
      state: {
        ...setup,
        focusedRow: getGlobalConcurrencyRow(setup),
        focusedCol: 'enabled',
      },
      action: { type: 'none' },
      handled: true,
    }
  }

  return { state: setup, action: { type: 'none' }, handled: true }
}

// ---------------------------------------------------------------------------
// Width-safe rendering helpers
// ---------------------------------------------------------------------------

function truncateSafe(text: string, maxWidth: number): string {
  const truncated = truncateToWidth(text, maxWidth, '…')
  return text.includes('\u001b') ? truncated : stripTerminalSequences(truncated)
}

function clampLine(line: string, width: number): string {
  const safeWidth = Math.max(1, Math.floor(width))
  return visibleWidth(line) > safeWidth ? truncateSafe(line, safeWidth) : line
}

function padVisible(text: string, width: number): string {
  const safeWidth = Math.max(0, Math.floor(width))
  const clipped = visibleWidth(text) > safeWidth ? truncateSafe(text, safeWidth) : text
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

function formatGlobalConcurrencyLabel(cap: number | null): string {
  return cap === null ? 'unlimited' : String(cap)
}

function formatAgentInlineBadge(
  agentId: string | null,
  agents: readonly DetectedAgentOption[],
  palette: TuiPalette,
  compact: boolean,
  dimmed = false,
): string {
  if (agentId === null) {
    return ''
  }
  const meta = agents.find((a) => a.id === agentId)
  if (!meta) {
    return palette.slate('(custom)')
  }
  const tone = (text: string, colorFn: (s: string) => string) =>
    dimmed ? palette.slate(text) : colorFn(text)
  if (meta.isCustom) {
    return meta.installed
      ? tone(compact ? '✓' : 'custom ✓', palette.teal)
      : tone(compact ? '! missing' : '! not on PATH', palette.amber)
  }
  if (meta.installed && meta.mcpConfigured) {
    return tone(compact ? '(MCP ✓)' : 'MCP ✓', palette.teal)
  }
  if (meta.installed) {
    if (meta.id === 'pi') {
      return tone(compact ? '(CLI ✓)' : 'CLI ✓', palette.teal)
    }
    return tone(compact ? '(no MCP)' : 'installed · no MCP', palette.amber)
  }
  return tone(compact ? '! missing' : '! not on PATH', palette.amber)
}

function renderAgentSelectorValue(options: {
  agent: string | null
  model?: string | undefined
  agents: readonly DetectedAgentOption[]
  palette: TuiPalette
  maxWidth: number
  focused: boolean
  dimmed: boolean
  compact: boolean
}): string {
  const { agent, agents, palette, maxWidth, focused, dimmed, compact } = options
  const isSkipped = agent === null
  const agentText = agent ?? 'skip'
  const modelText = isSkipped ? undefined : options.model?.trim() || undefined
  const arrowsLeft = focused ? palette.boldOrange('◀ ') : palette.slate('◀ ')
  const arrowsRight = focused ? palette.boldOrange(' ▶') : palette.slate(' ▶')

  const styleAgent = (text: string) =>
    isSkipped
      ? focused
        ? palette.boldPaper(text)
        : palette.slate(text)
      : dimmed
        ? focused
          ? palette.paper(text)
          : palette.slate(text)
        : focused
          ? palette.boldTeal(text)
          : palette.paper(text)

  const styleModel = (text: string) =>
    !dimmed && focused ? palette.paper(text) : palette.slate(text)

  const primaryBadge = formatAgentInlineBadge(agent, agents, palette, compact, dimmed)
  if (!modelText) {
    return `${arrowsLeft}${styleAgent(agentText)}${arrowsRight}${primaryBadge ? ` ${primaryBadge}` : ''}`
  }

  const safeMaxWidth = Math.max(8, Math.floor(maxWidth))
  const arrowWidth = 4 // "◀ " + " ▶"
  const sepPlain = ' · '
  const sepWidth = visibleWidth(sepPlain)
  const agentWidth = visibleWidth(agentText)
  const modelWidth = visibleWidth(modelText)

  const buildWithBadge = (
    badgeStr: string,
    displayAgent: string,
    displayModel?: string,
  ): string => {
    const modelPart = displayModel ? `${palette.slate(sepPlain)}${styleModel(displayModel)}` : ''
    return `${arrowsLeft}${styleAgent(displayAgent)}${modelPart}${arrowsRight}${badgeStr ? ` ${badgeStr}` : ''}`
  }

  const primaryBadgeW = primaryBadge ? 1 + visibleWidth(primaryBadge) : 0
  if (arrowWidth + agentWidth + sepWidth + modelWidth + primaryBadgeW <= safeMaxWidth) {
    return buildWithBadge(primaryBadge, agentText, modelText)
  }

  const modelBudgetWithPrimary = safeMaxWidth - arrowWidth - primaryBadgeW - agentWidth - sepWidth
  if (modelBudgetWithPrimary >= 4) {
    return buildWithBadge(primaryBadge, agentText, truncateSafe(modelText, modelBudgetWithPrimary))
  }

  if (!compact) {
    const compactBadge = formatAgentInlineBadge(agent, agents, palette, true, dimmed)
    const compactBadgeW = compactBadge ? 1 + visibleWidth(compactBadge) : 0
    const modelBudgetWithCompact = safeMaxWidth - arrowWidth - compactBadgeW - agentWidth - sepWidth
    if (modelBudgetWithCompact >= 4) {
      return buildWithBadge(
        compactBadge,
        agentText,
        truncateSafe(modelText, modelBudgetWithCompact),
      )
    }
  }

  const innerBudget = Math.max(1, safeMaxWidth - arrowWidth)
  const modelBudgetNoBadge = innerBudget - agentWidth - sepWidth
  if (modelBudgetNoBadge >= 2) {
    return buildWithBadge('', agentText, truncateSafe(modelText, modelBudgetNoBadge))
  }

  const combined = truncateSafe(`${agentText}${sepPlain}${modelText}`, innerBudget)
  return `${arrowsLeft}${styleAgent(combined)}${arrowsRight}`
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

function renderBoardTabStrip(
  setup: RunnerSetupState,
  width: number,
  palette: TuiPalette,
  y: number,
): { line: string; tabs: RunnerSetupBoardTabHitTarget[] } {
  const isTabRowFocused = setup.focusedRow === RUNNER_SETUP_BOARD_TABS_ROW
  const activeIdx = setup.activeBoardIndex

  const formattedTabs = setup.boards.map((board, idx) => {
    const isActive = idx === activeIdx
    const isWatched = isBoardDraftActivelyWatched(board)
    const label = board.boardKey || board.boardName
    const dotPlain = palette.enabled ? (isWatched ? '●' : '○') : isWatched ? '*' : 'o'
    const plain = `[${dotPlain} ${label}]`
    let styled: string
    if (!palette.enabled) {
      styled = isActive ? `>[${dotPlain} ${label}]<` : plain
    } else if (isActive) {
      const dotStyled = isWatched ? palette.boldTeal('●') : palette.slate('○')
      const bracketStyled = isTabRowFocused ? palette.boldOrange : palette.orange
      styled = `${bracketStyled('[')}${dotStyled} ${palette.underline(palette.boldPaper(label))}${bracketStyled(']')}`
    } else {
      const dotStyled = isWatched ? palette.teal('●') : palette.slate('○')
      styled = `${palette.border('[')}${dotStyled} ${palette.slate(label)}${palette.border(']')}`
    }
    return {
      boardIndex: idx,
      plain: !palette.enabled && isActive ? `>[${dotPlain} ${label}]<` : plain,
      styled,
      width: visibleWidth(!palette.enabled && isActive ? `>[${dotPlain} ${label}]<` : plain),
    }
  })

  const rightHintPlain = width >= 54 ? '[/] boards' : ''
  const rightHintStyled = rightHintPlain ? palette.slate(rightHintPlain) : ''
  const rightHintReserved = rightHintPlain ? visibleWidth(rightHintPlain) + 2 : 0
  const tabsBudget = Math.max(12, width - rightHintReserved)

  const sep = ' '
  const sepW = 1
  const totalWidth =
    formattedTabs.reduce((sum, t) => sum + t.width, 0) +
    Math.max(0, formattedTabs.length - 1) * sepW

  const hitTabs: RunnerSetupBoardTabHitTarget[] = []
  let leftPart: string

  if (totalWidth <= tabsBudget) {
    let cursorX = 0
    for (const tab of formattedTabs) {
      hitTabs.push({
        boardIndex: tab.boardIndex,
        rect: { x: cursorX, y, width: tab.width, height: 1 },
      })
      cursorX += tab.width + sepW
    }
    leftPart = formattedTabs.map((t) => t.styled).join(sep)
  } else {
    // Horizontally scrollable window anchored around activeIdx
    let start = activeIdx
    let end = activeIdx
    const activeTab = formattedTabs[activeIdx]!
    const indW = 2 // "‹ " or " ›"
    let used = activeTab.width

    const canExpand = (candIdx: number): boolean => {
      const cand = formattedTabs[candIdx]
      if (!cand) {
        return false
      }
      const nextStart = Math.min(start, candIdx)
      const nextEnd = Math.max(end, candIdx)
      const leftInd = nextStart > 0 ? indW : 0
      const rightInd = nextEnd < formattedTabs.length - 1 ? indW : 0
      return used + sepW + cand.width + leftInd + rightInd <= tabsBudget
    }

    let progressed = true
    while (progressed) {
      progressed = false
      if (end + 1 < formattedTabs.length && canExpand(end + 1)) {
        end += 1
        used += sepW + formattedTabs[end]!.width
        progressed = true
      }
      if (start - 1 >= 0 && canExpand(start - 1)) {
        start -= 1
        used += sepW + formattedTabs[start]!.width
        progressed = true
      }
    }

    const leftMark = start > 0 ? palette.slate('‹ ') : ''
    const rightMark = end < formattedTabs.length - 1 ? palette.slate(' ›') : ''
    let cursorX = start > 0 ? indW : 0
    for (let i = start; i <= end; i++) {
      const tab = formattedTabs[i]!
      const clampedW = Math.max(1, Math.min(tab.width, tabsBudget - cursorX))
      hitTabs.push({
        boardIndex: tab.boardIndex,
        rect: { x: cursorX, y, width: clampedW, height: 1 },
      })
      cursorX += tab.width + sepW
    }
    leftPart = clampLine(
      `${leftMark}${formattedTabs
        .slice(start, end + 1)
        .map((t) => t.styled)
        .join(sep)}${rightMark}`,
      tabsBudget,
    )
  }

  let fullLine: string
  if (rightHintStyled && visibleWidth(leftPart) + 2 + visibleWidth(rightHintPlain) <= width) {
    const gap = width - visibleWidth(leftPart) - visibleWidth(rightHintPlain)
    fullLine = `${leftPart}${' '.repeat(gap)}${rightHintStyled}`
  } else {
    fullLine = padVisible(leftPart, width)
  }

  return {
    line: isTabRowFocused && palette.enabled ? palette.paintRowSurface(fullLine, width) : fullLine,
    tabs: hitTabs,
  }
}

function renderHeaderLines(
  setup: RunnerSetupState,
  width: number,
  palette: TuiPalette,
  originY: number,
): { lines: string[]; boardTabs: RunnerSetupBoardTabHitTarget[] } {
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

  const lines: string[] = [headerLine]
  let boardTabs: RunnerSetupBoardTabHitTarget[] = []

  // Top board tab strip across all active project boards (only shown when >1 board exists)
  if (setup.boards.length > 1) {
    const tabY = originY + lines.length
    const strip = renderBoardTabStrip(setup, width, palette, tabY)
    lines.push(strip.line)
    boardTabs = strip.tabs
  }

  const detectedLine = formatDetectedAgentsSummary(setup.agents, width, palette)
  lines.push(detectedLine)
  // Omit the full-width bottom header rule while the boxed Agent Picker is open so the
  // dialog's top border never collides directly beneath a horizontal rule.
  if (!setup.agentPicker) {
    lines.push(renderHorizontalRule(width, palette))
  }
  return { lines, boardTabs }
}

function renderAgentPickerOverlay(
  setup: RunnerSetupState,
  width: number,
  height: number,
  palette: TuiPalette,
  originY: number,
  viewportWidth = width,
): { lines: string[]; pickerRows: Array<{ choiceIndex: number; rect: RunnerSetupRect }> } {
  const picker = setup.agentPicker
  if (!picker || height <= 0) {
    return { lines: [], pickerRows: [] }
  }

  const roleName = setup.roles[picker.roleIndex]?.role ?? 'role'
  const layout = computeFloatingDialogLayout({
    containerWidth: width,
    viewportWidth,
    containerHeight: height,
    maxWidth: TUI_AGENT_PICKER_DIALOG_MAX_WIDTH,
    contentRowCount: Math.max(1, setup.agentChoices.length),
    originY,
  })
  const { innerWidth, leftMargin, rightMargin, topMargin, bottomMargin, innerPadY, boxHeight } =
    layout
  const listBudget = Math.max(1, layout.visibleContentRows)
  const leftPad = ' '.repeat(leftMargin)
  const rightPad = ' '.repeat(rightMargin)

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
  const pickerRows: Array<{ choiceIndex: number; rect: RunnerSetupRect }> = []

  for (let i = 0; i < topMargin; i++) {
    lines.push(' '.repeat(width))
  }

  if (showHint) {
    const fill = Math.max(1, innerWidth - visibleWidth(title) - visibleWidth(hint) - 6)
    lines.push(
      clampLine(
        `${leftPad}${palette.border('┌─ ')}${palette.boldOrange(title)}${palette.border(` ${'─'.repeat(fill)} `)}${palette.slate(hint)}${palette.border(' ─┐')}${rightPad}`,
        width,
      ),
    )
  } else {
    const clipped = truncateToWidth(title, Math.max(4, innerWidth - 4), '…')
    const fill = Math.max(0, innerWidth - visibleWidth(clipped) - 3)
    lines.push(
      clampLine(
        `${leftPad}${palette.border('┌─ ')}${palette.boldOrange(clipped)}${palette.border(` ${'─'.repeat(fill)}┐`)}${rightPad}`,
        width,
      ),
    )
  }

  const innerBlankRow = `${leftPad}${palette.border('│')}${' '.repeat(innerWidth)}${palette.border('│')}${rightPad}`
  if (innerPadY > 0) {
    lines.push(innerBlankRow)
  }

  for (let i = 0; i < layout.visibleContentRows; i++) {
    const choiceIdx = start + i
    if (choiceIdx >= setup.agentChoices.length) {
      lines.push(innerBlankRow)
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

    const rowY = originY + lines.length
    pickerRows.push({
      choiceIndex: choiceIdx,
      rect: { x: leftMargin + 1, y: rowY, width: innerWidth, height: 1 },
    })

    const fitted = padVisible(rowContent, innerWidth)
    const painted = selected ? palette.paintRowSurface(fitted, innerWidth) : fitted
    lines.push(`${leftPad}${palette.border('│')}${painted}${palette.border('│')}${rightPad}`)
  }

  if (innerPadY > 0) {
    lines.push(innerBlankRow)
  }

  if (boxHeight >= 2) {
    lines.push(`${leftPad}${palette.border(`└${'─'.repeat(innerWidth)}┘`)}${rightPad}`)
  }

  for (let i = 0; i < bottomMargin; i++) {
    lines.push(' '.repeat(width))
  }

  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }

  return { lines: lines.slice(0, height), pickerRows }
}

function renderBoardEnabledToggleRow(
  setup: RunnerSetupState,
  width: number,
  palette: TuiPalette,
): string {
  const activeBoard = setup.boards[setup.activeBoardIndex]!
  const focused = setup.focusedRow === RUNNER_SETUP_BOARD_ENABLED_ROW
  const pointer = focused ? palette.boldOrange('▸ ') : '  '
  const checkbox = activeBoard.enabled
    ? focused
      ? palette.boldTeal('[x]')
      : palette.teal('[x]')
    : focused
      ? palette.boldAmber('[ ]')
      : palette.slate('[ ]')
  const boardTitle = activeBoard.boardKey
    ? `${activeBoard.boardName} (${activeBoard.boardKey})`
    : activeBoard.boardName
  const labelText = activeBoard.enabled ? `Enabled · ${boardTitle}` : `Disabled · ${boardTitle}`
  const labelStyled = focused
    ? palette.boldPaper(labelText)
    : activeBoard.enabled
      ? palette.boldPaper(labelText)
      : palette.slate(labelText)
  const enabledRoleCount = activeBoard.roles.filter((r) => r.enabled && r.agent !== null).length
  const statusNote = !activeBoard.enabled
    ? palette.slate(width >= 58 ? ' (muted · saved roles preserved)' : ' (muted)')
    : enabledRoleCount === 0
      ? palette.amber(width >= 58 ? ' (toggle a role [x] below)' : ' (no roles on)')
      : palette.teal(
          ` (${String(enabledRoleCount)} ${enabledRoleCount === 1 ? 'role' : 'roles'} on)`,
        )

  const raw = clampLine(`${pointer}${checkbox} ${labelStyled}${statusNote}`, width)
  return focused ? palette.paintRowSurface(raw, width) : padVisible(raw, width)
}

function makeStepperArrowRects(
  leftArrowX: number,
  valueWidth: number,
  y: number,
  lineWidth: number,
): { decrementRect?: RunnerSetupRect; incrementRect?: RunnerSetupRect } {
  const clip = (x: number, w: number): RunnerSetupRect | undefined => {
    const start = Math.max(0, x)
    const end = Math.min(lineWidth, x + w)
    return end > start ? { x: start, y, width: end - start, height: 1 } : undefined
  }
  const decrementRect = clip(leftArrowX, 2) // "◀ "
  const incrementRect = clip(leftArrowX + 2 + valueWidth, 2) // " ▶"
  return {
    ...(decrementRect ? { decrementRect } : {}),
    ...(incrementRect ? { incrementRect } : {}),
  }
}

function renderDesktopBody(
  setup: RunnerSetupState,
  width: number,
  height: number,
  palette: TuiPalette,
  originY: number,
): {
  lines: string[]
  boardEnabledRect?: RunnerSetupRect
  roleRows: RunnerSetupRoleRowHitTarget[]
  permissionsRect?: RunnerSetupRect
  globalConcurrencyRect?: RunnerSetupRect
  globalConcurrencyDecrementRect?: RunnerSetupRect
  globalConcurrencyIncrementRect?: RunnerSetupRect
} {
  if (height <= 0) {
    return { lines: [], roleRows: [] }
  }

  const activeBoard = setup.boards[setup.activeBoardIndex]!
  const boardMuted = !activeBoard.enabled

  const maxRoleLen = setup.roles.reduce((max, r) => Math.max(max, visibleWidth(r.role)), 10)
  const enabledColW = 5 // "[x]  "
  const roleColW = Math.min(20, Math.max(12, maxRoleLen + 2))
  const concColW = 12
  const wtColW = 16
  const agentColW = Math.max(16, width - 2 - enabledColW - roleColW - concColW - wtColW - 3)

  const enabledStartX = 2
  const roleStartX = enabledStartX + enabledColW
  const agentStartX = roleStartX + roleColW + 1
  const concStartX = agentStartX + agentColW + 1
  const wtStartX = concStartX + concColW + 1

  const headerRow = clampLine(
    `  ${padVisible(palette.slate('On'), enabledColW)}${padVisible(palette.slate('Role'), roleColW)} ${padVisible(palette.slate('Agent'), agentColW)} ${padVisible(palette.slate('Concurrency'), concColW)} ${padVisible(palette.slate('Worktree'), wtColW)}`,
    width,
  )

  const roleRowStrings: string[] = setup.roles.map((draft, idx) => {
    const isRowFocused = setup.focusedRow === idx
    const isSkipped = draft.agent === null
    const isDimmed = boardMuted || !draft.enabled || isSkipped
    const pointer = isRowFocused ? palette.boldOrange('▸ ') : '  '

    // Enabled checkbox cell: [x] / [ ]
    const enabledFocused = isRowFocused && setup.focusedCol === 'enabled'
    const enabledBox =
      draft.enabled && !isSkipped
        ? enabledFocused
          ? palette.boldTeal('[x]')
          : boardMuted
            ? palette.slate('[x]')
            : palette.teal('[x]')
        : enabledFocused
          ? palette.boldAmber('[ ]')
          : palette.slate('[ ]')
    const enabledCell = padVisible(enabledBox, enabledColW)

    const roleLabel = isRowFocused
      ? isDimmed
        ? palette.slate(draft.role)
        : palette.boldPaper(draft.role)
      : isDimmed
        ? palette.slate(draft.role)
        : palette.paper(draft.role)
    const roleCell = padVisible(roleLabel, roleColW)

    // Agent cell: ◀ agent [· model] ▶ + badge
    const agentFocused = isRowFocused && setup.focusedCol === 'agent'
    const agentCell = padVisible(
      renderAgentSelectorValue({
        agent: draft.agent,
        model: draft.model,
        agents: setup.agents,
        palette,
        maxWidth: agentColW,
        focused: agentFocused,
        dimmed: isDimmed,
        compact: false,
      }),
      agentColW,
    )

    // Concurrency cell: ◀ 1 ▶
    const concFocused = isRowFocused && setup.focusedCol === 'concurrency' && !isSkipped
    const concCell = isSkipped
      ? padVisible(palette.slate('  —'), concColW)
      : padVisible(
          `${concFocused ? palette.boldOrange('◀ ') : palette.slate('◀ ')}${concFocused ? palette.boldPaper(String(draft.maxConcurrency)) : isDimmed ? palette.slate(String(draft.maxConcurrency)) : palette.paper(String(draft.maxConcurrency))}${concFocused ? palette.boldOrange(' ▶') : palette.slate(' ▶')}`,
          concColW,
        )

    // Worktree cell: [✓] Isolated / [ ] Shared (or disabled [ ] Off (no git) in non-git workspaces)
    const wtFocused =
      setup.isGitRepo && isRowFocused && setup.focusedCol === 'worktree' && !isSkipped
    let wtCell: string
    if (isSkipped) {
      wtCell = padVisible(palette.slate('—'), wtColW)
    } else if (!setup.isGitRepo) {
      wtCell = padVisible(palette.slate('[ ] Off (no git)'), wtColW)
    } else {
      const wtCheck = draft.worktree
        ? wtFocused
          ? palette.boldTeal('[✓]')
          : isDimmed
            ? palette.slate('[✓]')
            : palette.teal('[✓]')
        : wtFocused
          ? palette.boldAmber('[ ]')
          : palette.slate('[ ]')
      const wtLabel = draft.worktree
        ? wtFocused
          ? palette.boldPaper('Isolated')
          : isDimmed
            ? palette.slate('Isolated')
            : palette.paper('Isolated')
        : wtFocused
          ? palette.boldPaper('Shared')
          : palette.slate('Shared')
      wtCell = padVisible(`${wtCheck} ${wtLabel}`, wtColW)
    }

    const rawLine = clampLine(
      `${pointer}${enabledCell}${roleCell} ${agentCell} ${concCell} ${wtCell}`,
      width,
    )
    return isRowFocused ? palette.paintRowSurface(rawLine, width) : padVisible(rawLine, width)
  })

  // Runner defaults rows: Permissions + Global max concurrency
  const defaultsLabelW = Math.min(28, Math.max(25, enabledColW + roleColW + 2))

  const permFocused = setup.focusedRow === getPermissionsRow(setup)
  const permPointer = permFocused ? palette.boldOrange('▸ ') : '  '
  const permLabel = permFocused ? palette.boldPaper('Permissions') : palette.paper('Permissions')
  const permLeftArrow = permFocused ? palette.boldOrange('◀ ') : palette.slate('◀ ')
  const permRightArrow = permFocused ? palette.boldOrange(' ▶') : palette.slate(' ▶')
  const permVal = formatPermissionsLabel(setup.permissions)
  const permValStyled = permFocused ? palette.boldTeal(permVal) : palette.teal(permVal)
  const permHint = palette.slate('(full-auto | prompt)')
  const permRaw = clampLine(
    `${padVisible(`${permPointer}${permLabel}`, defaultsLabelW)} ${permLeftArrow}${permValStyled}${permRightArrow}  ${permHint}`,
    width,
  )
  const permRow = permFocused ? palette.paintRowSurface(permRaw, width) : padVisible(permRaw, width)

  const globalFocused = setup.focusedRow === getGlobalConcurrencyRow(setup)
  const globalPointer = globalFocused ? palette.boldOrange('▸ ') : '  '
  const globalLabel = globalFocused
    ? palette.boldPaper('Global max concurrency')
    : palette.paper('Global max concurrency')
  const globalLeftArrow = globalFocused ? palette.boldOrange('◀ ') : palette.slate('◀ ')
  const globalRightArrow = globalFocused ? palette.boldOrange(' ▶') : palette.slate(' ▶')
  const globalVal = formatGlobalConcurrencyLabel(setup.globalMaxConcurrency)
  const globalValStyled = globalFocused
    ? palette.boldTeal(globalVal)
    : setup.globalMaxConcurrency !== null
      ? palette.teal(globalVal)
      : palette.slate(globalVal)
  const globalHint = palette.slate('(unlimited | 1–16 across boards)')
  const globalRaw = clampLine(
    `${padVisible(`${globalPointer}${globalLabel}`, defaultsLabelW)} ${globalLeftArrow}${globalValStyled}${globalRightArrow}  ${globalHint}`,
    width,
  )
  const globalRow = globalFocused
    ? palette.paintRowSurface(globalRaw, width)
    : padVisible(globalRaw, width)

  // Window role rows if terminal height is tight
  const hasEnabledSpacer = height >= TUI_RUNNER_SETUP_ENABLED_SPACER_MIN_HEIGHT
  const fixedChromeLines = 5 + (hasEnabledSpacer ? 1 : 0) // board enabled + optional spacer + table header + defaults rule + permissions + global concurrency
  const roleBudget = Math.max(1, height - fixedChromeLines)
  const focusedRoleIdx = Math.min(
    Math.max(0, setup.roles.length - 1),
    Math.max(0, setup.focusedRow),
  )
  let start = 0
  if (focusedRoleIdx >= roleBudget) {
    start = focusedRoleIdx - roleBudget + 1
  }
  const visibleRoleRows = roleRowStrings.slice(start, start + roleBudget)

  const lines: string[] = []
  const roleRows: RunnerSetupRoleRowHitTarget[] = []

  const boardEnabledY = originY + lines.length
  lines.push(renderBoardEnabledToggleRow(setup, width, palette))
  const boardEnabledRect: RunnerSetupRect = { x: 0, y: boardEnabledY, width, height: 1 }

  if (hasEnabledSpacer && lines.length < height) {
    lines.push(' '.repeat(width))
  }

  if (lines.length < height) {
    lines.push(headerRow)
  }

  for (let i = 0; i < visibleRoleRows.length && lines.length < height; i++) {
    const roleIndex = start + i
    const draft = setup.roles[roleIndex]!
    const rowY = originY + lines.length
    lines.push(visibleRoleRows[i]!)
    const concArrows =
      draft.agent !== null
        ? makeStepperArrowRects(concStartX, visibleWidth(String(draft.maxConcurrency)), rowY, width)
        : {}
    roleRows.push({
      roleIndex,
      rowRect: { x: 0, y: rowY, width, height: 1 },
      enabledRect: { x: 0, y: rowY, width: enabledStartX + enabledColW + roleColW, height: 1 },
      agentRect: { x: agentStartX, y: rowY, width: agentColW, height: 1 },
      concurrencyRect: { x: concStartX, y: rowY, width: concColW, height: 1 },
      ...(concArrows.decrementRect ? { concurrencyDecrementRect: concArrows.decrementRect } : {}),
      ...(concArrows.incrementRect ? { concurrencyIncrementRect: concArrows.incrementRect } : {}),
      ...(setup.isGitRepo
        ? {
            worktreeRect: { x: wtStartX, y: rowY, width: Math.max(1, width - wtStartX), height: 1 },
          }
        : {}),
    })
  }

  if (lines.length < height - 3) {
    lines.push(' '.repeat(width))
  }
  if (lines.length < height - 2) {
    lines.push(renderHorizontalRule(width, palette, 'Runner defaults'))
  }
  let permissionsRect: RunnerSetupRect | undefined
  if (lines.length < height - 1) {
    const permY = originY + lines.length
    lines.push(permRow)
    permissionsRect = { x: 0, y: permY, width, height: 1 }
  }
  let globalConcurrencyRect: RunnerSetupRect | undefined
  let globalConcurrencyDecrementRect: RunnerSetupRect | undefined
  let globalConcurrencyIncrementRect: RunnerSetupRect | undefined
  if (lines.length < height) {
    const globalY = originY + lines.length
    lines.push(globalRow)
    globalConcurrencyRect = { x: 0, y: globalY, width, height: 1 }
    const globalArrows = makeStepperArrowRects(
      defaultsLabelW + 1,
      visibleWidth(globalVal),
      globalY,
      width,
    )
    globalConcurrencyDecrementRect = globalArrows.decrementRect
    globalConcurrencyIncrementRect = globalArrows.incrementRect
  }

  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }
  return {
    lines: lines.slice(0, height),
    boardEnabledRect,
    roleRows,
    ...(permissionsRect ? { permissionsRect } : {}),
    ...(globalConcurrencyRect ? { globalConcurrencyRect } : {}),
    ...(globalConcurrencyDecrementRect ? { globalConcurrencyDecrementRect } : {}),
    ...(globalConcurrencyIncrementRect ? { globalConcurrencyIncrementRect } : {}),
  }
}

function renderNarrowCardBody(
  setup: RunnerSetupState,
  width: number,
  height: number,
  palette: TuiPalette,
  originY: number,
): {
  lines: string[]
  boardEnabledRect?: RunnerSetupRect
  roleRows: RunnerSetupRoleRowHitTarget[]
  permissionsRect?: RunnerSetupRect
  globalConcurrencyRect?: RunnerSetupRect
  globalConcurrencyDecrementRect?: RunnerSetupRect
  globalConcurrencyIncrementRect?: RunnerSetupRect
} {
  if (height <= 0) {
    return { lines: [], roleRows: [] }
  }

  const activeBoard = setup.boards[setup.activeBoardIndex]!
  const boardMuted = !activeBoard.enabled

  interface CardLine {
    text: string
    isFocusedLine: boolean
    kind?: 'board_enabled' | 'role_enabled' | 'role_agent' | 'role_slots' | 'permissions' | 'global'
    roleIndex?: number
    stepperLeftX?: number
    stepperValueWidth?: number
    worktreeStartX?: number
  }

  const allLines: CardLine[] = []

  // Per-board Enabled toggle card line
  const hasSectionSpacer = height >= TUI_RUNNER_SETUP_ENABLED_SPACER_MIN_HEIGHT
  allLines.push({
    text: renderBoardEnabledToggleRow(setup, width, palette),
    isFocusedLine: setup.focusedRow === RUNNER_SETUP_BOARD_ENABLED_ROW,
    kind: 'board_enabled',
  })
  if (hasSectionSpacer && setup.roles.length > 0) {
    allLines.push({ text: ' '.repeat(width), isFocusedLine: false })
  }

  for (let idx = 0; idx < setup.roles.length; idx++) {
    const draft = setup.roles[idx]!
    const isRoleFocused = setup.focusedRow === idx
    const isSkipped = draft.agent === null
    const isDimmed = boardMuted || !draft.enabled || isSkipped

    // Line 1: Role header + [x] Enabled toggle
    const enabledFocused = isRoleFocused && setup.focusedCol === 'enabled'
    const rolePrefix = isRoleFocused ? palette.boldOrange('▸ ') : palette.slate('· ')
    const enabledBox =
      draft.enabled && !isSkipped
        ? enabledFocused
          ? palette.boldTeal('[x]')
          : boardMuted
            ? palette.slate('[x]')
            : palette.teal('[x]')
        : enabledFocused
          ? palette.boldAmber('[ ]')
          : palette.slate('[ ]')
    const roleName = isRoleFocused
      ? isDimmed
        ? palette.slate(draft.role)
        : palette.boldPaper(draft.role)
      : isDimmed
        ? palette.slate(draft.role)
        : palette.boldPaper(draft.role)
    const headerRaw = clampLine(`${rolePrefix}${enabledBox} ${roleName}`, width)
    allLines.push({
      text: enabledFocused
        ? palette.paintRowSurface(headerRaw, width)
        : padVisible(headerRaw, width),
      isFocusedLine: enabledFocused,
      kind: 'role_enabled',
      roleIndex: idx,
    })

    // Line 2: Agent selector (Agent: ◀ antigravity [· model] ▶ (MCP ✓))
    const agentFocused = isRoleFocused && setup.focusedCol === 'agent'
    const agentPrefix = `  ${palette.slate('Agent:')} `
    const agentSelector = renderAgentSelectorValue({
      agent: draft.agent,
      model: draft.model,
      agents: setup.agents,
      palette,
      maxWidth: Math.max(8, width - visibleWidth(agentPrefix)),
      focused: agentFocused,
      dimmed: isDimmed,
      compact: true,
    })
    const agentRaw = clampLine(`${agentPrefix}${agentSelector}`, width)
    allLines.push({
      text: agentFocused ? palette.paintRowSurface(agentRaw, width) : padVisible(agentRaw, width),
      isFocusedLine: agentFocused,
      kind: 'role_agent',
      roleIndex: idx,
    })

    // Line 3: Slots + Worktree (only when role is not skipped)
    if (!isSkipped) {
      const concFocused = isRoleFocused && setup.focusedCol === 'concurrency'
      const wtFocused = setup.isGitRepo && isRoleFocused && setup.focusedCol === 'worktree'
      const cLeft = concFocused ? palette.boldOrange('◀ ') : palette.slate('◀ ')
      const cRight = concFocused ? palette.boldOrange(' ▶') : palette.slate(' ▶')
      const cValText = String(draft.maxConcurrency)
      const cVal = concFocused
        ? palette.boldPaper(cValText)
        : isDimmed
          ? palette.slate(cValText)
          : palette.paper(cValText)

      let wtSection: string
      if (!setup.isGitRepo) {
        wtSection = palette.slate('[ ] Off (no git)')
      } else {
        const wtBox = draft.worktree
          ? wtFocused
            ? palette.boldTeal('[✓]')
            : isDimmed
              ? palette.slate('[✓]')
              : palette.teal('[✓]')
          : wtFocused
            ? palette.boldAmber('[ ]')
            : palette.slate('[ ]')
        const wtVal = draft.worktree
          ? wtFocused
            ? palette.boldPaper('On')
            : isDimmed
              ? palette.slate('On')
              : palette.paper('On')
          : wtFocused
            ? palette.boldPaper('Off')
            : palette.slate('Off')
        wtSection = `${wtBox} ${wtVal}`
      }

      const slotsPrefix = `  ${palette.slate('Slots:')} `
      const stepperLeftX = visibleWidth(slotsPrefix)
      const stepperValueWidth = visibleWidth(cValText)
      const worktreeStartX = stepperLeftX + 2 + stepperValueWidth + 2 + 2
      const slotsWtRaw = clampLine(
        `${slotsPrefix}${cLeft}${cVal}${cRight}  ${palette.slate('Worktree:')} ${wtSection}`,
        width,
      )
      const lineFocused = concFocused || wtFocused
      allLines.push({
        text: lineFocused
          ? palette.paintRowSurface(slotsWtRaw, width)
          : padVisible(slotsWtRaw, width),
        isFocusedLine: lineFocused,
        kind: 'role_slots',
        roleIndex: idx,
        stepperLeftX,
        stepperValueWidth,
        worktreeStartX,
      })
    }

    if (idx < setup.roles.length - 1) {
      allLines.push({ text: ' '.repeat(width), isFocusedLine: false })
    }
  }

  // Runner defaults: Permissions + Global max concurrency
  if (hasSectionSpacer && allLines.length > 0) {
    allLines.push({ text: ' '.repeat(width), isFocusedLine: false })
  }
  allLines.push({
    text: renderHorizontalRule(width, palette, 'Runner defaults'),
    isFocusedLine: false,
  })
  const permFocused = setup.focusedRow === getPermissionsRow(setup)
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
    kind: 'permissions',
  })

  const globalFocused = setup.focusedRow === getGlobalConcurrencyRow(setup)
  const globalPrefix = globalFocused ? palette.boldOrange('▸ ') : '  '
  const gLeft = globalFocused ? palette.boldOrange('◀ ') : palette.slate('◀ ')
  const gRight = globalFocused ? palette.boldOrange(' ▶') : palette.slate(' ▶')
  const gVal = formatGlobalConcurrencyLabel(setup.globalMaxConcurrency)
  const gStyled = globalFocused
    ? palette.boldTeal(gVal)
    : setup.globalMaxConcurrency !== null
      ? palette.teal(gVal)
      : palette.slate(gVal)
  const gLabel = width >= 46 ? 'Global max:' : 'Global cap:'
  const globalPrefixText = `${globalPrefix}${palette.slate(gLabel)} `
  const globalRaw = clampLine(`${globalPrefixText}${gLeft}${gStyled}${gRight}`, width)
  allLines.push({
    text: globalFocused ? palette.paintRowSurface(globalRaw, width) : padVisible(globalRaw, width),
    isFocusedLine: globalFocused,
    kind: 'global',
    stepperLeftX: visibleWidth(globalPrefixText),
    stepperValueWidth: visibleWidth(gVal),
  })

  // Scroll window keeping the focused line visible
  const focusedIdx = Math.max(
    0,
    allLines.findIndex((l) => l.isFocusedLine),
  )
  let start = 0
  if (allLines.length > height) {
    const preferredTop = Math.max(0, focusedIdx - 1)
    if (focusedIdx >= height) {
      start = Math.min(allLines.length - height, preferredTop)
    }
  }

  const slice = allLines.slice(start, start + height)
  const visible: string[] = []
  let boardEnabledRect: RunnerSetupRect | undefined
  let permissionsRect: RunnerSetupRect | undefined
  let globalConcurrencyRect: RunnerSetupRect | undefined
  let globalConcurrencyDecrementRect: RunnerSetupRect | undefined
  let globalConcurrencyIncrementRect: RunnerSetupRect | undefined
  const roleRows: RunnerSetupRoleRowHitTarget[] = []

  for (let i = 0; i < slice.length; i++) {
    const item = slice[i]!
    const rowY = originY + i
    visible.push(item.text)
    if (item.kind === 'board_enabled') {
      boardEnabledRect = { x: 0, y: rowY, width, height: 1 }
    } else if (item.kind === 'permissions') {
      permissionsRect = { x: 0, y: rowY, width, height: 1 }
    } else if (item.kind === 'global') {
      globalConcurrencyRect = { x: 0, y: rowY, width, height: 1 }
      if (item.stepperLeftX !== undefined && item.stepperValueWidth !== undefined) {
        const arrows = makeStepperArrowRects(item.stepperLeftX, item.stepperValueWidth, rowY, width)
        globalConcurrencyDecrementRect = arrows.decrementRect
        globalConcurrencyIncrementRect = arrows.incrementRect
      }
    } else if (item.roleIndex !== undefined) {
      if (item.kind === 'role_enabled') {
        roleRows.push({
          roleIndex: item.roleIndex,
          rowRect: { x: 0, y: rowY, width, height: 1 },
          enabledRect: { x: 0, y: rowY, width, height: 1 },
        })
      } else if (item.kind === 'role_agent') {
        roleRows.push({
          roleIndex: item.roleIndex,
          rowRect: { x: 0, y: rowY, width, height: 1 },
          agentRect: { x: 0, y: rowY, width, height: 1 },
        })
      } else if (item.kind === 'role_slots') {
        const splitX = item.worktreeStartX ?? Math.floor(width / 2)
        const concWidth = Math.max(1, Math.min(width, splitX))
        const arrows =
          item.stepperLeftX !== undefined && item.stepperValueWidth !== undefined
            ? makeStepperArrowRects(item.stepperLeftX, item.stepperValueWidth, rowY, width)
            : {}
        roleRows.push({
          roleIndex: item.roleIndex,
          rowRect: { x: 0, y: rowY, width, height: 1 },
          concurrencyRect: { x: 0, y: rowY, width: concWidth, height: 1 },
          ...(arrows.decrementRect ? { concurrencyDecrementRect: arrows.decrementRect } : {}),
          ...(arrows.incrementRect ? { concurrencyIncrementRect: arrows.incrementRect } : {}),
          ...(setup.isGitRepo && splitX < width
            ? {
                worktreeRect: { x: splitX, y: rowY, width: width - splitX, height: 1 },
              }
            : {}),
        })
      }
    }
  }

  while (visible.length < height) {
    visible.push(' '.repeat(width))
  }
  return {
    lines: visible.slice(0, height),
    ...(boardEnabledRect ? { boardEnabledRect } : {}),
    roleRows,
    ...(permissionsRect ? { permissionsRect } : {}),
    ...(globalConcurrencyRect ? { globalConcurrencyRect } : {}),
    ...(globalConcurrencyDecrementRect ? { globalConcurrencyDecrementRect } : {}),
    ...(globalConcurrencyIncrementRect ? { globalConcurrencyIncrementRect } : {}),
  }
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

  const enabledBoards = setup.boards.filter(isBoardDraftActivelyWatched).length
  const capSummary =
    setup.globalMaxConcurrency !== null ? ` · max ${String(setup.globalMaxConcurrency)} global` : ''
  const multiNote =
    setup.boards.length > 1
      ? `${String(enabledBoards)}/${String(setup.boards.length)} boards on${capSummary} · `
      : ''

  if (!setup.isGitRepo) {
    const nonGitNote =
      safeWidth >= 72
        ? `${multiNote}Non-git workspace (in-place) · writes ${LOCAL_CONFIG_FILENAME}`
        : safeWidth >= 54
          ? `${multiNote}Non-git (in-place) · ${LOCAL_CONFIG_FILENAME}`
          : `${multiNote}Non-git · in-place`
    return clampLine(`${palette.slate('·')} ${palette.slate(nonGitNote)}`, safeWidth)
  }

  const fallbackNote = setup.usedFallbackRoles
    ? safeWidth >= 60
      ? `${multiNote}Default roles · writes ${LOCAL_CONFIG_FILENAME}`
      : `${multiNote}${LOCAL_CONFIG_FILENAME}`
    : safeWidth >= 56
      ? `${multiNote}Writes ${LOCAL_CONFIG_FILENAME} (gitignored)`
      : `${multiNote}${LOCAL_CONFIG_FILENAME}`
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

  const multiBoardHint =
    setup.boards.length > 1 ? `  ${palette.boldPaper('[/]')} ${palette.slate('Board')}` : ''

  if (safeWidth >= 88) {
    return clampLine(
      `${palette.boldTeal('[Enter]')} ${palette.paper('Save & Start')}  ${palette.boldPaper('[s]')} ${palette.slate('Save')}${multiBoardHint}  ${palette.boldPaper('[Space]')} ${palette.slate('Toggle/Pick')}  ${palette.boldPaper('[←/→]')} ${palette.slate('Edit')}  ${palette.boldPaper('[Tab]')} ${palette.slate('Col')}  ${palette.boldPaper('[Esc]')} ${palette.slate('Cancel')}`,
      safeWidth,
    )
  }

  if (safeWidth >= 66) {
    return clampLine(
      `${palette.boldTeal('[Enter]')} ${palette.paper('Save & Start')}  ${palette.boldPaper('[s]')} ${palette.slate('Save')}${multiBoardHint}  ${palette.boldPaper('[Space]')} ${palette.slate('Toggle')}  ${palette.boldPaper('[Esc]')} ${palette.slate('Cancel')}`,
      safeWidth,
    )
  }

  if (safeWidth >= 54) {
    return clampLine(
      `${palette.boldTeal('[Enter]')} ${palette.paper('Save & Start')}  ${palette.boldPaper('[s]')} ${palette.slate('Save')}  ${palette.boldPaper('[Space]')} ${palette.slate('Toggle')}  ${palette.boldPaper('[Esc]')}`,
      safeWidth,
    )
  }

  return clampLine(
    `${palette.boldTeal('[Enter]')} ${palette.paper('Save & Start')}  ${palette.boldPaper('[s]')} ${palette.slate('Save')}  ${palette.boldPaper('[Esc]')}`,
    safeWidth,
  )
}

export interface RenderRunnerSetupOptions {
  width: number
  viewportWidth?: number
  height: number
  palette: TuiPalette
  originY?: number
}

export function renderRunnerSetupViewWithLayout(
  setup: RunnerSetupState,
  options: RenderRunnerSetupOptions,
): { lines: string[]; hitMap: RunnerSetupHitMap } {
  const safeWidth = Math.max(30, Math.floor(options.width))
  const layoutWidth = Math.max(30, Math.floor(options.viewportWidth ?? safeWidth))
  const safeHeight = Math.max(1, Math.floor(options.height))
  const originY = options.originY ?? 0
  const { palette } = options

  const header = renderHeaderLines(setup, safeWidth, palette, originY)
  const contentOriginY = originY + header.lines.length
  const contentHeight = Math.max(0, safeHeight - header.lines.length)

  let bodyLines: string[]
  let hitMap: RunnerSetupHitMap

  if (setup.agentPicker) {
    const picker = renderAgentPickerOverlay(
      setup,
      safeWidth,
      contentHeight,
      palette,
      contentOriginY,
      layoutWidth,
    )
    bodyLines = picker.lines
    hitMap = {
      boardTabs: header.boardTabs,
      roleRows: [],
      agentPickerRows: picker.pickerRows,
    }
  } else if (layoutWidth >= RUNNER_SETUP_DESKTOP_MIN_WIDTH) {
    const desktop = renderDesktopBody(setup, safeWidth, contentHeight, palette, contentOriginY)
    bodyLines = desktop.lines
    hitMap = {
      boardTabs: header.boardTabs,
      ...(desktop.boardEnabledRect ? { boardEnabledRect: desktop.boardEnabledRect } : {}),
      roleRows: desktop.roleRows,
      ...(desktop.permissionsRect ? { permissionsRect: desktop.permissionsRect } : {}),
      ...(desktop.globalConcurrencyRect
        ? { globalConcurrencyRect: desktop.globalConcurrencyRect }
        : {}),
      ...(desktop.globalConcurrencyDecrementRect
        ? { globalConcurrencyDecrementRect: desktop.globalConcurrencyDecrementRect }
        : {}),
      ...(desktop.globalConcurrencyIncrementRect
        ? { globalConcurrencyIncrementRect: desktop.globalConcurrencyIncrementRect }
        : {}),
    }
  } else {
    const narrow = renderNarrowCardBody(setup, safeWidth, contentHeight, palette, contentOriginY)
    bodyLines = narrow.lines
    hitMap = {
      boardTabs: header.boardTabs,
      ...(narrow.boardEnabledRect ? { boardEnabledRect: narrow.boardEnabledRect } : {}),
      roleRows: narrow.roleRows,
      ...(narrow.permissionsRect ? { permissionsRect: narrow.permissionsRect } : {}),
      ...(narrow.globalConcurrencyRect
        ? { globalConcurrencyRect: narrow.globalConcurrencyRect }
        : {}),
      ...(narrow.globalConcurrencyDecrementRect
        ? { globalConcurrencyDecrementRect: narrow.globalConcurrencyDecrementRect }
        : {}),
      ...(narrow.globalConcurrencyIncrementRect
        ? { globalConcurrencyIncrementRect: narrow.globalConcurrencyIncrementRect }
        : {}),
    }
  }

  const combined = [...header.lines, ...bodyLines].map((line) => clampLine(line, safeWidth))
  while (combined.length < safeHeight) {
    combined.push(' '.repeat(safeWidth))
  }
  return {
    lines: combined.slice(0, safeHeight),
    hitMap,
  }
}

export function renderRunnerSetupView(
  setup: RunnerSetupState,
  options: RenderRunnerSetupOptions,
): string[] {
  return renderRunnerSetupViewWithLayout(setup, options).lines
}
