import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import corePackage from '../package.json' with { type: 'json' }

const SemverVersionSchema = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)

export const SUPERSONIC_VERSION: string = SemverVersionSchema.parse(corePackage.version)
export const DEFAULT_SERVER_URL = 'https://gosupersonic.sh'
export const DEFAULT_MCP_ENDPOINT = `${DEFAULT_SERVER_URL}/mcp`
export const PROJECT_CONFIG_DIR = '.supersonic'
export const PROJECT_CONFIG_FILENAME = '.supersonic/config.json'
export const LOCAL_CONFIG_FILENAME = '.supersonic/config.local.json'
export const SUPERSONIC_GITIGNORE_ENTRIES = ['config.local.json', 'runs/', 'worktrees/'] as const
export const DEFAULT_CONFIG_COOLDOWN_MS = 30_000
export const DEFAULT_CONFIG_POST_HANDOFF_GRACE_MS = 20_000
export const DEFAULT_CONFIG_PERMISSIONS = 'auto' as const

export const CustomAgentTemplateSchema = z
  .object({
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    resume: z.array(z.string().min(1)).min(1).optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict()

export type CustomAgentTemplate = z.infer<typeof CustomAgentTemplateSchema>

export const AgentPermissionModeSchema = z.enum(['auto', 'prompt'])

export type AgentPermissionMode = z.infer<typeof AgentPermissionModeSchema>

export const RoleRunnerConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    agent: z.string().min(1).optional(),
    model: z.string().trim().min(1).optional(),
    thinking: z.string().trim().min(1).optional(),
    max_concurrency: z.number().int().positive().optional(),
    worktree: z.boolean().optional(),
  })
  .strict()

export type RoleRunnerConfig = z.infer<typeof RoleRunnerConfigSchema>

export const LocalRoleRunnerConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    agent: z.string().min(1).optional(),
    model: z.string().trim().min(1).nullable().optional(),
    thinking: z.string().trim().min(1).nullable().optional(),
    max_concurrency: z.number().int().positive().optional(),
    worktree: z.boolean().optional(),
  })
  .strict()

export type LocalRoleRunnerConfig = z.infer<typeof LocalRoleRunnerConfigSchema>

export interface ResolvedRoleRunnerConfig {
  agent: string
  model?: string
  thinking?: string
  max_concurrency: number
  worktree: boolean
}

export const BoardRunnerConfigSchema = z
  .object({
    name: z.string().min(1).optional(),
    enabled: z.boolean().optional(),
    worktree: z.boolean().optional(),
    roles: z.record(z.string(), RoleRunnerConfigSchema).optional(),
  })
  .strict()

export type BoardRunnerConfig = z.infer<typeof BoardRunnerConfigSchema>

export const RunnerConfigSchema = z
  .object({
    cooldown_ms: z.number().int().nonnegative().optional(),
    post_handoff_grace_ms: z.number().int().nonnegative().optional(),
    permissions: AgentPermissionModeSchema.optional(),
    max_concurrency: z.number().int().positive().optional(),
    boards: z.record(z.string(), BoardRunnerConfigSchema).optional(),
  })
  .strict()

export type RunnerConfig = z.infer<typeof RunnerConfigSchema>

export const LocalBoardRunnerConfigSchema = z
  .object({
    name: z.string().min(1).optional(),
    enabled: z.boolean().optional(),
    worktree: z.boolean().optional(),
    roles: z.record(z.string(), LocalRoleRunnerConfigSchema.nullable()).optional(),
  })
  .strict()

export type LocalBoardRunnerConfig = z.infer<typeof LocalBoardRunnerConfigSchema>

export const LocalRunnerConfigSchema = z
  .object({
    cooldown_ms: z.number().int().nonnegative().optional(),
    post_handoff_grace_ms: z.number().int().nonnegative().optional(),
    permissions: AgentPermissionModeSchema.optional(),
    max_concurrency: z.number().int().positive().nullable().optional(),
    boards: z.record(z.string(), LocalBoardRunnerConfigSchema.nullable()).optional(),
  })
  .strict()

export type LocalRunnerConfig = z.infer<typeof LocalRunnerConfigSchema>

export const WebOpenerObjectSchema = z
  .object({
    command: z.string().trim().min(1),
    args: z.array(z.string()).default([]),
  })
  .strict()

export type WebOpenerObjectConfig = z.infer<typeof WebOpenerObjectSchema>

export const WebOpenerConfigSchema = z.union([z.string().trim().min(1), WebOpenerObjectSchema])

export type WebOpenerConfig = z.infer<typeof WebOpenerConfigSchema>

export const SupersonicProjectConfigSchema = z
  .object({
    $schema: z.string().min(1).optional(),
    project_id: z.uuid(),
    board_id: z.uuid().optional(),
    worktree_bootstrap: z.string().min(1).optional(),
    server_url: z.url().optional(),
    default_agent: z.string().min(1).optional(),
    custom_templates: z.record(z.string(), CustomAgentTemplateSchema).optional(),
    runner: RunnerConfigSchema.optional(),
  })
  .strict()

export type SupersonicProjectConfig = z.infer<typeof SupersonicProjectConfigSchema>
export type SupersonicProjectConfigInput = z.input<typeof SupersonicProjectConfigSchema>

export const SupersonicLocalConfigSchema = z
  .object({
    $schema: z.string().min(1).optional(),
    board_id: z.uuid().optional(),
    worktree_bootstrap: z.string().min(1).optional(),
    server_url: z.url().optional(),
    default_agent: z.string().min(1).optional(),
    custom_templates: z.record(z.string(), CustomAgentTemplateSchema).optional(),
    runner: LocalRunnerConfigSchema.optional(),
  })
  .strict()

export type SupersonicLocalConfig = z.infer<typeof SupersonicLocalConfigSchema>
export type SupersonicLocalConfigInput = z.input<typeof SupersonicLocalConfigSchema>

export interface ResolvedBoardRunnerConfig {
  name?: string
  enabled: boolean
  worktree?: boolean
  roles: Record<string, RoleRunnerConfig>
}

export interface ResolvedRunnerConfig {
  cooldown_ms: number
  post_handoff_grace_ms: number
  permissions: AgentPermissionMode
  max_concurrency?: number
  boards: Record<string, ResolvedBoardRunnerConfig>
}

export interface ResolvedBoardRunnerTarget {
  boardId: string
  name?: string
  roles: Record<string, ResolvedRoleRunnerConfig>
}

export interface ResolvedEnabledBoardRoleEntry {
  boardId: string
  boardName?: string
  role: string
  config: ResolvedRoleRunnerConfig
}

export interface ResolveWorktreeForBoardRoleOptions {
  /** Whether the workspace root is inside a Git working tree (defaults to `true`). */
  isGitRepo?: boolean
  /** Optional workspace root path for actionable error messages. */
  workspaceRoot?: string
}

export class WorktreeUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorktreeUnavailableError'
  }
}

export interface ResolveBoardRunnerRolesOptions extends ResolveWorktreeForBoardRoleOptions {
  includeDisabled?: boolean
}

export interface ResolveEnabledRunnerBoardsOptions extends ResolveWorktreeForBoardRoleOptions {
  boardIds?: readonly string[]
}

export interface ResolvedWorkspaceConfig {
  project_id?: string
  board_id?: string
  worktree_bootstrap?: string
  server_url?: string
  default_agent?: string
  custom_templates: Record<string, CustomAgentTemplate>
  runner: ResolvedRunnerConfig
}

export interface LoadedWorkspaceConfig {
  rootDir: string
  configPath?: string
  localConfigPath?: string
  shared?: SupersonicProjectConfig
  local?: SupersonicLocalConfig
  config: ResolvedWorkspaceConfig
}

export function parseSupersonicProjectConfig(rawJson: string): SupersonicProjectConfig {
  const parsed: unknown = JSON.parse(rawJson)
  return SupersonicProjectConfigSchema.parse(parsed)
}

export function parseSupersonicLocalConfig(rawJson: string): SupersonicLocalConfig {
  const parsed: unknown = JSON.parse(rawJson)
  return SupersonicLocalConfigSchema.parse(parsed)
}

export function normalizeServerUrl(serverUrl?: string): string {
  const raw = (serverUrl ?? DEFAULT_SERVER_URL).trim()
  return raw.endsWith('/') ? raw.slice(0, -1) : raw
}

export interface McpEndpointOptions {
  readonly?: boolean
}

export function mcpEndpointForServer(serverUrl?: string, options?: McpEndpointOptions): string {
  const normalized = normalizeServerUrl(serverUrl)
  const base = normalized.endsWith('/mcp/readonly')
    ? normalized.slice(0, -'/readonly'.length)
    : normalized.endsWith('/mcp')
      ? normalized
      : `${normalized}/mcp`
  return options?.readonly ? `${base}/readonly` : base
}

export function resolveConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['SUPERSONIC_CONFIG_DIR']?.trim()
  if (override) {
    return resolve(override)
  }
  const xdg = env['XDG_CONFIG_HOME']?.trim()
  if (xdg) {
    return join(resolve(xdg), 'supersonic')
  }
  return join(homedir(), '.config', 'supersonic')
}

export function resolveCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['SUPERSONIC_CACHE_DIR']?.trim()
  if (override) {
    return resolve(override)
  }
  const xdg = env['XDG_CACHE_HOME']?.trim()
  if (xdg) {
    return join(resolve(xdg), 'supersonic')
  }
  return join(homedir(), '.cache', 'supersonic')
}

export function resolveWebOpenerFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env['SUPERSONIC_WEB_OPENER']?.trim()
  return value || undefined
}

function isRegularFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

function parentRepoRootIfWorktree(dir: string): string | undefined {
  const resolved = resolve(dir)
  const worktreesDir = dirname(resolved)
  if (basename(worktreesDir) !== 'worktrees') {
    return undefined
  }
  const supersonicDir = dirname(worktreesDir)
  if (basename(supersonicDir) !== PROJECT_CONFIG_DIR) {
    return undefined
  }
  return dirname(supersonicDir)
}

export function findProjectConfigPath(startDir: string): string | undefined {
  let current = resolve(startDir)
  for (;;) {
    const candidate = join(current, PROJECT_CONFIG_DIR, 'config.json')
    if (isRegularFile(candidate)) {
      return candidate
    }
    const parent = dirname(current)
    if (parent === current) {
      return undefined
    }
    current = parent
  }
}

export function findLocalConfigPath(startDir: string): string | undefined {
  let current = resolve(startDir)
  for (;;) {
    const candidate = join(current, PROJECT_CONFIG_DIR, 'config.local.json')
    if (isRegularFile(candidate)) {
      return candidate
    }
    const parent = dirname(current)
    if (parent === current) {
      return undefined
    }
    current = parent
  }
}

export function findWorkspaceRoot(startDir: string): string {
  const configPath = findProjectConfigPath(startDir)
  if (configPath) {
    return dirname(dirname(configPath))
  }
  const localPath = findLocalConfigPath(startDir)
  if (localPath) {
    return dirname(dirname(localPath))
  }
  return resolve(startDir)
}

export function mergeWorkspaceConfigs(
  shared?: SupersonicProjectConfig,
  local?: SupersonicLocalConfig,
): ResolvedWorkspaceConfig {
  const projectId = shared?.project_id
  const boardId = local?.board_id ?? shared?.board_id
  const worktreeBootstrap = local?.worktree_bootstrap ?? shared?.worktree_bootstrap
  const serverUrl = local?.server_url ?? shared?.server_url
  const defaultAgent = local?.default_agent ?? shared?.default_agent

  const customTemplates: Record<string, CustomAgentTemplate> = {
    ...shared?.custom_templates,
    ...local?.custom_templates,
  }

  const mergedBoards: Record<string, ResolvedBoardRunnerConfig> = {}
  const sharedBoards = shared?.runner?.boards ?? {}
  for (const [bId, boardCfg] of Object.entries(sharedBoards)) {
    const roles: Record<string, RoleRunnerConfig> = {}
    for (const [role, roleCfg] of Object.entries(boardCfg.roles ?? {})) {
      roles[role] = { ...roleCfg }
    }
    mergedBoards[bId] = {
      ...(boardCfg.name ? { name: boardCfg.name } : {}),
      enabled: boardCfg.enabled ?? true,
      ...(boardCfg.worktree !== undefined ? { worktree: boardCfg.worktree } : {}),
      roles,
    }
  }

  const localBoards = local?.runner?.boards ?? {}
  for (const [bId, localBoardCfg] of Object.entries(localBoards)) {
    if (localBoardCfg === null) {
      delete mergedBoards[bId]
      continue
    }
    const existing = mergedBoards[bId]
    const roles: Record<string, RoleRunnerConfig> = { ...existing?.roles }
    for (const [role, localRoleCfg] of Object.entries(localBoardCfg.roles ?? {})) {
      if (localRoleCfg === null) {
        delete roles[role]
      } else {
        const mergedRole: RoleRunnerConfig = { ...roles[role] }
        if (localRoleCfg.enabled !== undefined) {
          mergedRole.enabled = localRoleCfg.enabled
        }
        if (localRoleCfg.agent !== undefined) {
          mergedRole.agent = localRoleCfg.agent
        }
        if (localRoleCfg.model === null) {
          delete mergedRole.model
        } else if (localRoleCfg.model !== undefined) {
          mergedRole.model = localRoleCfg.model
        }
        if (localRoleCfg.thinking === null) {
          delete mergedRole.thinking
        } else if (localRoleCfg.thinking !== undefined) {
          mergedRole.thinking = localRoleCfg.thinking
        }
        if (localRoleCfg.max_concurrency !== undefined) {
          mergedRole.max_concurrency = localRoleCfg.max_concurrency
        }
        if (localRoleCfg.worktree !== undefined) {
          mergedRole.worktree = localRoleCfg.worktree
        }
        roles[role] = mergedRole
      }
    }
    const name = localBoardCfg.name ?? existing?.name
    const enabled = localBoardCfg.enabled ?? existing?.enabled ?? true
    const worktree = localBoardCfg.worktree ?? existing?.worktree
    mergedBoards[bId] = {
      ...(name ? { name } : {}),
      enabled,
      ...(worktree !== undefined ? { worktree } : {}),
      roles,
    }
  }

  const localMaxConcurrency = local?.runner?.max_concurrency
  const resolvedMaxConcurrency =
    localMaxConcurrency === null
      ? undefined
      : (localMaxConcurrency ?? shared?.runner?.max_concurrency)

  const runner: ResolvedRunnerConfig = {
    cooldown_ms:
      local?.runner?.cooldown_ms ?? shared?.runner?.cooldown_ms ?? DEFAULT_CONFIG_COOLDOWN_MS,
    post_handoff_grace_ms:
      local?.runner?.post_handoff_grace_ms ??
      shared?.runner?.post_handoff_grace_ms ??
      DEFAULT_CONFIG_POST_HANDOFF_GRACE_MS,
    permissions:
      local?.runner?.permissions ?? shared?.runner?.permissions ?? DEFAULT_CONFIG_PERMISSIONS,
    ...(resolvedMaxConcurrency !== undefined ? { max_concurrency: resolvedMaxConcurrency } : {}),
    boards: mergedBoards,
  }

  return {
    ...(projectId ? { project_id: projectId } : {}),
    ...(boardId ? { board_id: boardId } : {}),
    ...(worktreeBootstrap ? { worktree_bootstrap: worktreeBootstrap } : {}),
    ...(serverUrl ? { server_url: serverUrl } : {}),
    ...(defaultAgent ? { default_agent: defaultAgent } : {}),
    custom_templates: customTemplates,
    runner,
  }
}

/**
 * Resolves the effective `worktree` setting for a board/role pair using the precedence:
 * `role.worktree ?? board.worktree ?? (isGitRepo ? true : false)`.
 *
 * Throws `WorktreeUnavailableError` when `isGitRepo` is `false` and the config
 * explicitly requests `worktree: true` (never silently drops isolation).
 */
export function resolveWorktreeForBoardRole(
  config: ResolvedWorkspaceConfig,
  boardId: string,
  role?: string | null,
  options?: ResolveWorktreeForBoardRoleOptions,
): boolean {
  const isGitRepo = options?.isGitRepo ?? true
  const boardCfg = config.runner.boards[boardId]
  const roleCfg = role ? boardCfg?.roles[role] : undefined
  const resolved = roleCfg?.worktree ?? boardCfg?.worktree ?? isGitRepo

  if (!isGitRepo && resolved) {
    const boardLabel = boardCfg?.name ? `${boardCfg.name} (${boardId})` : boardId
    const rootHint = options?.workspaceRoot ? ` (${options.workspaceRoot})` : ''
    if (roleCfg?.worktree === true && role) {
      throw new WorktreeUnavailableError(
        `Workspace is not a Git repository; runner role "${role}" on board ${boardLabel} explicitly sets "worktree": true. Set "worktree": false in ${PROJECT_CONFIG_FILENAME} or ${LOCAL_CONFIG_FILENAME}, or initialize Git${rootHint}.`,
      )
    }
    throw new WorktreeUnavailableError(
      `Workspace is not a Git repository; board ${boardLabel} explicitly sets "worktree": true. Set "worktree": false in ${PROJECT_CONFIG_FILENAME} or ${LOCAL_CONFIG_FILENAME}, or initialize Git${rootHint}.`,
    )
  }

  return resolved
}

export function resolveBoardRunnerRoles(
  config: ResolvedWorkspaceConfig,
  boardId: string,
  options?: ResolveBoardRunnerRolesOptions,
): Record<string, ResolvedRoleRunnerConfig> {
  const boardCfg = config.runner.boards[boardId]
  if (!boardCfg) {
    return {}
  }
  const includeDisabled = options?.includeDisabled === true
  if (!includeDisabled && !boardCfg.enabled) {
    return {}
  }

  const resolved: Record<string, ResolvedRoleRunnerConfig> = {}
  for (const [role, roleCfg] of Object.entries(boardCfg.roles)) {
    if (!includeDisabled && roleCfg.enabled === false) {
      continue
    }
    const agent = roleCfg.agent ?? config.default_agent
    if (!agent) {
      throw new Error(
        `Runner role "${role}" on board ${boardId} has no "agent" configured and no "default_agent" is set in ${PROJECT_CONFIG_FILENAME} or ${LOCAL_CONFIG_FILENAME}.`,
      )
    }
    const normalizedModel = roleCfg.model?.trim()
    const normalizedThinking = roleCfg.thinking?.trim()
    resolved[role] = {
      agent,
      ...(normalizedModel ? { model: normalizedModel } : {}),
      ...(normalizedThinking ? { thinking: normalizedThinking } : {}),
      max_concurrency: roleCfg.max_concurrency ?? 1,
      worktree: resolveWorktreeForBoardRole(config, boardId, role, options),
    }
  }
  return resolved
}

export function resolveEnabledRunnerBoards(
  config: ResolvedWorkspaceConfig,
  options?: ResolveEnabledRunnerBoardsOptions,
): Record<string, ResolvedBoardRunnerTarget> {
  const candidateIds = options?.boardIds
    ? [...new Set(options.boardIds)]
    : Object.keys(config.runner.boards)

  const worktreeOpts: ResolveBoardRunnerRolesOptions = {
    ...(options?.isGitRepo !== undefined ? { isGitRepo: options.isGitRepo } : {}),
    ...(options?.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
  }

  const resolved: Record<string, ResolvedBoardRunnerTarget> = {}
  for (const boardId of candidateIds) {
    const boardCfg = config.runner.boards[boardId]
    if (!boardCfg || !boardCfg.enabled) {
      continue
    }
    const roles = resolveBoardRunnerRoles(config, boardId, worktreeOpts)
    if (Object.keys(roles).length === 0) {
      continue
    }
    resolved[boardId] = {
      boardId,
      ...(boardCfg.name ? { name: boardCfg.name } : {}),
      roles,
    }
  }
  return resolved
}

export function resolveEnabledBoardRoles(
  config: ResolvedWorkspaceConfig,
  options?: ResolveEnabledRunnerBoardsOptions,
): ResolvedEnabledBoardRoleEntry[] {
  const boards = resolveEnabledRunnerBoards(config, options)
  const entries: ResolvedEnabledBoardRoleEntry[] = []
  for (const board of Object.values(boards)) {
    for (const [role, roleCfg] of Object.entries(board.roles)) {
      entries.push({
        boardId: board.boardId,
        ...(board.name ? { boardName: board.name } : {}),
        role,
        config: roleCfg,
      })
    }
  }
  return entries
}

export function loadWorkspaceConfig(startDir: string): LoadedWorkspaceConfig {
  const configPath = findProjectConfigPath(startDir)
  let rootDir: string
  let localConfigPath: string | undefined

  if (configPath) {
    rootDir = dirname(dirname(configPath))
    const directLocal = join(rootDir, PROJECT_CONFIG_DIR, 'config.local.json')
    if (isRegularFile(directLocal)) {
      localConfigPath = directLocal
    } else {
      const parentRepo = parentRepoRootIfWorktree(rootDir)
      if (parentRepo) {
        const parentLocal = join(parentRepo, PROJECT_CONFIG_DIR, 'config.local.json')
        if (isRegularFile(parentLocal)) {
          localConfigPath = parentLocal
        }
      }
    }
  } else {
    localConfigPath = findLocalConfigPath(startDir)
    rootDir = localConfigPath ? dirname(dirname(localConfigPath)) : resolve(startDir)
  }

  const shared = configPath
    ? parseSupersonicProjectConfig(readFileSync(configPath, 'utf8'))
    : undefined
  const local = localConfigPath
    ? parseSupersonicLocalConfig(readFileSync(localConfigPath, 'utf8'))
    : undefined

  return {
    rootDir,
    ...(configPath ? { configPath } : {}),
    ...(localConfigPath ? { localConfigPath } : {}),
    ...(shared ? { shared } : {}),
    ...(local ? { local } : {}),
    config: mergeWorkspaceConfigs(shared, local),
  }
}

export function ensureSupersonicGitignore(repoRoot: string): string {
  const supersonicDir = join(resolve(repoRoot), PROJECT_CONFIG_DIR)
  mkdirSync(supersonicDir, { recursive: true })
  const gitignorePath = join(supersonicDir, '.gitignore')

  if (!existsSync(gitignorePath)) {
    writeFileSync(gitignorePath, `${SUPERSONIC_GITIGNORE_ENTRIES.join('\n')}\n`, 'utf8')
    return gitignorePath
  }

  const existingRaw = readFileSync(gitignorePath, 'utf8')
  const existingLines = new Set(
    existingRaw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
  )
  const missing = SUPERSONIC_GITIGNORE_ENTRIES.filter((entry) => !existingLines.has(entry))
  if (missing.length > 0) {
    const prefix =
      existingRaw.length > 0 && !existingRaw.endsWith('\n') ? `${existingRaw}\n` : existingRaw
    writeFileSync(gitignorePath, `${prefix}${missing.join('\n')}\n`, 'utf8')
  }

  return gitignorePath
}

export function saveProjectConfig(repoRoot: string, config: SupersonicProjectConfigInput): string {
  const validated = SupersonicProjectConfigSchema.parse(config)
  ensureSupersonicGitignore(repoRoot)
  const configPath = join(resolve(repoRoot), PROJECT_CONFIG_DIR, 'config.json')
  writeFileSync(configPath, `${JSON.stringify(validated, null, 2)}\n`, 'utf8')
  return configPath
}

export function saveLocalConfig(repoRoot: string, config: SupersonicLocalConfigInput): string {
  const validated = SupersonicLocalConfigSchema.parse(config)
  ensureSupersonicGitignore(repoRoot)
  const configPath = join(resolve(repoRoot), PROJECT_CONFIG_DIR, 'config.local.json')
  writeFileSync(configPath, `${JSON.stringify(validated, null, 2)}\n`, 'utf8')
  return configPath
}

export interface ResolvedProjectContext {
  config: SupersonicProjectConfig
  source: 'file' | 'picker' | 'override'
  configPath?: string
}

export interface ResolveProjectOptions {
  cwd: string
  projectId?: string
  boardId?: string
  serverUrl?: string
  pickProjectBoard?: () => Promise<SupersonicProjectConfig>
}

export async function resolveProjectContext(
  options: ResolveProjectOptions,
): Promise<ResolvedProjectContext> {
  if (options.projectId) {
    const config = SupersonicProjectConfigSchema.parse({
      project_id: options.projectId,
      ...(options.boardId ? { board_id: options.boardId } : {}),
      ...(options.serverUrl ? { server_url: options.serverUrl } : {}),
    })
    return { config, source: 'override' }
  }

  const loaded = loadWorkspaceConfig(options.cwd)
  if (loaded.configPath && loaded.shared) {
    const merged = SupersonicProjectConfigSchema.parse({
      ...loaded.shared,
      ...(loaded.config.board_id ? { board_id: loaded.config.board_id } : {}),
      ...(loaded.config.worktree_bootstrap
        ? { worktree_bootstrap: loaded.config.worktree_bootstrap }
        : {}),
      ...(loaded.config.server_url ? { server_url: loaded.config.server_url } : {}),
      ...(loaded.config.default_agent ? { default_agent: loaded.config.default_agent } : {}),
      ...(Object.keys(loaded.config.custom_templates).length > 0
        ? { custom_templates: loaded.config.custom_templates }
        : {}),
      ...(options.boardId ? { board_id: options.boardId } : {}),
      ...(options.serverUrl ? { server_url: options.serverUrl } : {}),
    })
    return { config: merged, source: 'file', configPath: loaded.configPath }
  }

  if (options.pickProjectBoard) {
    const picked = SupersonicProjectConfigSchema.parse(await options.pickProjectBoard())
    return { config: picked, source: 'picker' }
  }

  throw new Error(
    `No ${PROJECT_CONFIG_FILENAME} found from ${options.cwd}. Pass --project or run in a workspace with ${PROJECT_CONFIG_FILENAME}.`,
  )
}
