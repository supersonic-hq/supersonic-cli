import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import corePackage from '../package.json' with { type: 'json' }

const SemverVersionSchema = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)

export const SUPERSONIC_VERSION: string = SemverVersionSchema.parse(corePackage.version)
export const DEFAULT_SERVER_URL = 'https://gosupersonic.sh'
export const DEFAULT_MCP_ENDPOINT = `${DEFAULT_SERVER_URL}/mcp`
export const PROJECT_CONFIG_FILENAME = '.supersonic.json'

export const SupersonicProjectConfigSchema = z.object({
  project_id: z.uuid(),
  board_id: z.uuid().optional(),
  worktree_bootstrap: z.string().min(1).optional(),
  server_url: z.url().optional(),
})

export type SupersonicProjectConfig = z.infer<typeof SupersonicProjectConfigSchema>

export const CustomAgentTemplateSchema = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  resume: z.array(z.string().min(1)).min(1).optional(),
  env: z.record(z.string(), z.string()).optional(),
})

export type CustomAgentTemplate = z.infer<typeof CustomAgentTemplateSchema>

export const AgentPermissionModeSchema = z.enum(['auto', 'prompt'])

export type AgentPermissionMode = z.infer<typeof AgentPermissionModeSchema>

export const RoleRunnerConfigSchema = z.object({
  agent: z.string().min(1),
  max_concurrency: z.number().int().positive().default(1),
  worktree: z.boolean().default(true),
  permissions: AgentPermissionModeSchema.optional(),
})

export type RoleRunnerConfig = z.infer<typeof RoleRunnerConfigSchema>

export const RunnerUserConfigSchema = z.object({
  cooldown_ms: z.number().int().nonnegative().default(30_000),
  permissions: AgentPermissionModeSchema.default('auto'),
  roles: z.record(z.string(), RoleRunnerConfigSchema).default({}),
})

export type RunnerUserConfig = z.infer<typeof RunnerUserConfigSchema>

export const WebOpenerObjectSchema = z.object({
  command: z.string().trim().min(1),
  args: z.array(z.string()).default([]),
})

export type WebOpenerObjectConfig = z.infer<typeof WebOpenerObjectSchema>

export const WebOpenerConfigSchema = z.union([z.string().trim().min(1), WebOpenerObjectSchema])

export type WebOpenerConfig = z.infer<typeof WebOpenerConfigSchema>

export const SupersonicUserConfigSchema = z.object({
  server_url: z.url().optional(),
  default_agent: z.string().min(1).optional(),
  web_opener: WebOpenerConfigSchema.optional(),
  auto_update: z.boolean().default(true),
  custom_templates: z.record(z.string(), CustomAgentTemplateSchema).default({}),
  runner: RunnerUserConfigSchema.default({ cooldown_ms: 30_000, permissions: 'auto', roles: {} }),
})

export type SupersonicUserConfig = z.infer<typeof SupersonicUserConfigSchema>
export type SupersonicUserConfigInput = z.input<typeof SupersonicUserConfigSchema>

export function parseSupersonicProjectConfig(rawJson: string): SupersonicProjectConfig {
  const parsed: unknown = JSON.parse(rawJson)
  return SupersonicProjectConfigSchema.parse(parsed)
}

export function normalizeServerUrl(serverUrl?: string): string {
  const raw = (serverUrl ?? DEFAULT_SERVER_URL).trim()
  return raw.endsWith('/') ? raw.slice(0, -1) : raw
}

export function mcpEndpointForServer(serverUrl?: string): string {
  const normalized = normalizeServerUrl(serverUrl)
  return normalized.endsWith('/mcp') ? normalized : `${normalized}/mcp`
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

export function loadUserConfig(configDir: string = resolveConfigDir()): SupersonicUserConfig {
  const configPath = join(configDir, 'config.json')
  if (!existsSync(configPath)) {
    return SupersonicUserConfigSchema.parse({})
  }
  const raw = readFileSync(configPath, 'utf8')
  const parsed: unknown = JSON.parse(raw)
  return SupersonicUserConfigSchema.parse(parsed)
}

export function saveUserConfig(
  config: SupersonicUserConfigInput,
  configDir: string = resolveConfigDir(),
): string {
  const validated = SupersonicUserConfigSchema.parse(config)
  mkdirSync(configDir, { recursive: true, mode: 0o700 })
  const configPath = join(configDir, 'config.json')
  writeFileSync(configPath, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
  if (process.platform !== 'win32') {
    chmodSync(configPath, 0o600)
  }
  return configPath
}

export function findProjectConfigPath(startDir: string): string | undefined {
  let current = resolve(startDir)
  for (;;) {
    const candidate = join(current, PROJECT_CONFIG_FILENAME)
    if (existsSync(candidate)) {
      return candidate
    }
    const parent = dirname(current)
    if (parent === current) {
      return undefined
    }
    current = parent
  }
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

  const configPath = findProjectConfigPath(options.cwd)
  if (configPath) {
    const fileConfig = parseSupersonicProjectConfig(readFileSync(configPath, 'utf8'))
    const merged = SupersonicProjectConfigSchema.parse({
      ...fileConfig,
      ...(options.boardId ? { board_id: options.boardId } : {}),
      ...(options.serverUrl ? { server_url: options.serverUrl } : {}),
    })
    return { config: merged, source: 'file', configPath }
  }

  if (options.pickProjectBoard) {
    const picked = SupersonicProjectConfigSchema.parse(await options.pickProjectBoard())
    return { config: picked, source: 'picker' }
  }

  throw new Error(
    `No ${PROJECT_CONFIG_FILENAME} found from ${options.cwd}. Pass --project or run in a workspace with ${PROJECT_CONFIG_FILENAME}.`,
  )
}
