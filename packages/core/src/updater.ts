import { spawn } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { z } from 'zod'
import { resolveCacheDir, SUPERSONIC_VERSION } from './config'
import {
  GlobalSkillsRefreshSummarySchema,
  detectInstalledSkills,
  discoverLatestSkillsCommit,
  resolvePassiveSkillDriftNotice,
  type PassiveSkillDriftNotice,
} from './skills-updater'
import {
  DEFAULT_NPM_REGISTRY,
  GITHUB_RELEASES_DOWNLOAD_BASE,
  GITHUB_RELEASES_LATEST_URL,
  GITHUB_REPO,
  InstallChannelSchema,
  NPM_PACKAGE_NAME,
  PackageManagerSchema,
  UPDATE_CHECK_TIMEOUT_MS,
  UPDATE_DOWNLOAD_TIMEOUT_MS,
  UPDATE_LOCK_STALE_MS,
  UPDATE_TEMP_PREFIX,
  UPDATE_TEMP_SUFFIX,
  assertHttpsDownloadUrl,
  assertValidReleaseTag,
  cleanupStaleUpdateTempFiles,
  compareSemver,
  computeBufferSha256,
  defaultIsPidAlive,
  defaultPackageManagerCommandRunner,
  discoverLatestVersion,
  getErrorCode,
  getPackageManagerUpgradeSpec,
  isBinaryDirWritable,
  isNewerVersion,
  normalizeVersion,
  parseReleaseTagFromLocation,
  parseSemver,
  parseSha256Sums,
  resolveReleaseAssetName,
  safeRealpath,
  selfUpdateStandaloneBinary,
  upgradeViaPackageManager,
  validateNpmRegistryUrl,
  verifySha256Hex,
  type DiscoverLatestVersionOptions,
  type DiscoveredRelease,
  type FetchLike,
  type InstallChannel,
  type PackageManager,
  type PackageManagerCommandResult,
  type PackageManagerCommandRunner,
  type PackageManagerUpgradeSpec,
  type ParsedSemver,
  type SelfUpdateStandaloneOptions,
  type SelfUpdateStandaloneResult,
} from './updater-release'

export {
  DEFAULT_NPM_REGISTRY,
  GITHUB_RELEASES_DOWNLOAD_BASE,
  GITHUB_RELEASES_LATEST_URL,
  GITHUB_REPO,
  InstallChannelSchema,
  NPM_PACKAGE_NAME,
  PackageManagerSchema,
  UPDATE_CHECK_TIMEOUT_MS,
  UPDATE_DOWNLOAD_TIMEOUT_MS,
  UPDATE_LOCK_STALE_MS,
  UPDATE_TEMP_PREFIX,
  UPDATE_TEMP_SUFFIX,
  assertHttpsDownloadUrl,
  assertValidReleaseTag,
  cleanupStaleUpdateTempFiles,
  compareSemver,
  computeBufferSha256,
  defaultPackageManagerCommandRunner,
  discoverLatestVersion,
  getPackageManagerUpgradeSpec,
  isBinaryDirWritable,
  isNewerVersion,
  normalizeVersion,
  parseReleaseTagFromLocation,
  parseSemver,
  parseSha256Sums,
  resolveReleaseAssetName,
  selfUpdateStandaloneBinary,
  upgradeViaPackageManager,
  validateNpmRegistryUrl,
  verifySha256Hex,
  type DiscoverLatestVersionOptions,
  type DiscoveredRelease,
  type FetchLike,
  type InstallChannel,
  type PackageManager,
  type PackageManagerCommandResult,
  type PackageManagerCommandRunner,
  type PackageManagerUpgradeSpec,
  type ParsedSemver,
  type SelfUpdateStandaloneOptions,
  type SelfUpdateStandaloneResult,
}

export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
export const UPDATE_STATE_FILENAME = 'update-state.json'
export const UPDATE_LOCK_FILENAME = 'update.lock'

export const InstalledPluginTargetSchema = z.enum(['herdr', 'orca', 'rex'])
export type InstalledPluginTarget = z.infer<typeof InstalledPluginTargetSchema>

export const UpdateStateSchema = z.object({
  last_checked_at: z.string().optional(),
  latest_version: z.string().optional(),
  staged_version: z.string().optional(),
  channel: InstallChannelSchema.optional(),
  last_error: z.string().optional(),
  skills_last_checked_at: z.string().optional(),
  skills_latest_commit: z.string().optional(),
  skills_last_error: z.string().optional(),
})
export type UpdateState = z.infer<typeof UpdateStateSchema>

export const UpdateCommandActionSchema = z.enum([
  'up_to_date',
  'check_only',
  'updated',
  'manual_required',
  'dev_skipped',
  'failed',
])
export type UpdateCommandAction = z.infer<typeof UpdateCommandActionSchema>

export const UpdateCommandJsonSchema = z.object({
  current_version: z.string(),
  latest_version: z.string().nullable(),
  update_available: z.boolean(),
  channel: InstallChannelSchema,
  package_manager: PackageManagerSchema.nullable(),
  action: UpdateCommandActionSchema,
  updated: z.boolean(),
  installed_plugins: z.array(InstalledPluginTargetSchema),
  global_skills: GlobalSkillsRefreshSummarySchema.optional(),
  hint: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
})
export type UpdateCommandJson = z.infer<typeof UpdateCommandJsonSchema>

export interface InstallChannelInfo {
  channel: InstallChannel
  packageManager: PackageManager | null
  binaryPath: string | null
}

export interface DetectInstallChannelOptions {
  execPath?: string
  argv1?: string | undefined
  env?: NodeJS.ProcessEnv
  isBunCompiled?: boolean
  resolveRealPath?: (targetPath: string) => string
}

const JS_RUNTIME_BASENAMES = new Set(['node', 'nodejs', 'bun', 'bunx', 'deno'])

function normalizePathForMatch(p: string): string {
  return p.replaceAll('\\', '/').toLowerCase()
}

function isBunfsPath(p: string | undefined): boolean {
  if (!p) {
    return false
  }
  const normalized = p.replaceAll('\\', '/')
  return normalized.startsWith('/$bunfs/') || /^[a-z]:\/~bun\//i.test(normalized)
}

function runtimeBaseName(execPath: string): string {
  const base = basename(execPath.replaceAll('\\', '/')).toLowerCase()
  return base.endsWith('.exe') ? base.slice(0, -4) : base
}

export function detectInstallChannel(
  options: DetectInstallChannelOptions = {},
): InstallChannelInfo {
  const execPath = options.execPath ?? process.execPath
  const argv1 = 'argv1' in options ? options.argv1 : process.argv[1]
  const env = options.env ?? process.env

  const bunCompiled =
    options.isBunCompiled ??
    (isBunfsPath(argv1) ||
      (!JS_RUNTIME_BASENAMES.has(runtimeBaseName(execPath)) &&
        (!argv1 || !/\.(?:[cm]?[jt]sx?)$/i.test(argv1))))

  if (bunCompiled) {
    return {
      channel: 'standalone',
      packageManager: null,
      binaryPath: safeRealpath(execPath, options.resolveRealPath),
    }
  }

  const rawArgv1 = argv1 ?? ''
  const resolvedArgv1 = rawArgv1 ? safeRealpath(rawArgv1, options.resolveRealPath) : ''
  const normRaw = normalizePathForMatch(rawArgv1)
  const normResolved = normalizePathForMatch(resolvedArgv1)

  const combinedPaths = [normRaw, normResolved]

  // Ephemeral npx / bunx / pnpm dlx executions
  if (
    env['npm_command'] === 'exec' ||
    env['npm_lifecycle_event'] === 'npx' ||
    combinedPaths.some(
      (p) =>
        p.includes('/_npx/') ||
        p.includes('/bunx-') ||
        p.includes('/.bun/install/cache/') ||
        p.includes('/pnpm/dlx/') ||
        p.includes('/dlx-'),
    )
  ) {
    return { channel: 'ephemeral', packageManager: null, binaryPath: null }
  }

  // Local workspace / TypeScript source / symlinked repo build
  if (
    !rawArgv1 ||
    /\.(?:mts|cts|tsx|ts)$/i.test(normResolved || normRaw) ||
    ((normResolved.includes('/packages/cli/src/') ||
      normResolved.includes('/packages/cli/dist/')) &&
      !normResolved.includes('/node_modules/'))
  ) {
    return { channel: 'dev', packageManager: null, binaryPath: null }
  }

  // Global / installed JS package manager detection
  if (
    combinedPaths.some(
      (p) => p.includes('/.bun/') || p.includes('/bun/install/global/') || p.includes('/bun/bin/'),
    )
  ) {
    return { channel: 'bun', packageManager: 'bun', binaryPath: null }
  }

  if (
    combinedPaths.some(
      (p) =>
        p.includes('/pnpm/') ||
        p.includes('/.pnpm/') ||
        p.includes('/pnpm-global/') ||
        p.includes('/.local/share/pnpm/'),
    )
  ) {
    return { channel: 'pnpm', packageManager: 'pnpm', binaryPath: null }
  }

  if (combinedPaths.some((p) => p.includes('/node_modules/'))) {
    return { channel: 'npm', packageManager: 'npm', binaryPath: null }
  }

  const execBase = runtimeBaseName(execPath)
  if (execBase === 'bun') {
    return { channel: 'bun', packageManager: 'bun', binaryPath: null }
  }

  return { channel: 'npm', packageManager: 'npm', binaryPath: null }
}

function isTruthyEnvFlag(value: string | undefined): boolean {
  if (!value) {
    return false
  }
  const normalized = value.trim().toLowerCase()
  return normalized === '1' || normalized === 'true'
}

export function isAutoUpdateDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyEnvFlag(env['SUPERSONIC_NO_AUTO_UPDATE']) || isTruthyEnvFlag(env['CI'])
}

export interface ShouldRunAutoUpdateOptions {
  command?: string | undefined
  args?: readonly string[]
  env?: NodeJS.ProcessEnv
  isStdoutTty?: boolean
  channel: InstallChannel
}

export function shouldRunAutoUpdate(options: ShouldRunAutoUpdateOptions): boolean {
  const { command, args = [], env = process.env, isStdoutTty = false, channel } = options

  if (
    !command ||
    command === 'mcp' ||
    command === 'update' ||
    command === '-h' ||
    command === '--help' ||
    command === '-v' ||
    command === '--version'
  ) {
    return false
  }

  if (
    args.some(
      (arg) =>
        arg === '--json' ||
        arg.startsWith('--json=') ||
        arg === '--print-url' ||
        arg === '-h' ||
        arg === '--help',
    )
  ) {
    return false
  }

  if (isAutoUpdateDisabledByEnv(env)) {
    return false
  }

  if (!isStdoutTty) {
    return false
  }

  if (channel === 'dev' || channel === 'ephemeral') {
    return false
  }

  return true
}

export function updateStateFilePath(cacheDir: string = resolveCacheDir()): string {
  return join(cacheDir, UPDATE_STATE_FILENAME)
}

export function loadUpdateState(cacheDir: string = resolveCacheDir()): UpdateState {
  const statePath = updateStateFilePath(cacheDir)
  if (!existsSync(statePath)) {
    return {}
  }
  try {
    const raw = readFileSync(statePath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    const validated = UpdateStateSchema.safeParse(parsed)
    return validated.success ? validated.data : {}
  } catch {
    return {}
  }
}

export function saveUpdateState(
  state: UpdateState,
  cacheDir: string = resolveCacheDir(),
  pid: number = process.pid,
): string {
  const validated = UpdateStateSchema.parse(state)
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
  const statePath = updateStateFilePath(cacheDir)
  const tempPath = join(cacheDir, `.${UPDATE_STATE_FILENAME}.${String(pid)}.tmp`)
  try {
    writeFileSync(tempPath, `${JSON.stringify(validated, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
    if (process.platform !== 'win32') {
      chmodSync(tempPath, 0o600)
    }
    renameSync(tempPath, statePath)
  } catch (err) {
    rmSync(tempPath, { force: true })
    throw err
  }
  return statePath
}

export function isUpdateCheckDue(
  state: UpdateState,
  nowMs: number = Date.now(),
  intervalMs: number = UPDATE_CHECK_INTERVAL_MS,
): boolean {
  if (!state.last_checked_at) {
    return true
  }
  const lastMs = Date.parse(state.last_checked_at)
  if (!Number.isFinite(lastMs)) {
    return true
  }
  return nowMs - lastMs >= intervalMs
}

export function isSkillsCheckDue(
  state: UpdateState,
  nowMs: number = Date.now(),
  intervalMs: number = UPDATE_CHECK_INTERVAL_MS,
): boolean {
  if (!state.skills_last_checked_at) {
    return true
  }
  const lastMs = Date.parse(state.skills_last_checked_at)
  if (!Number.isFinite(lastMs)) {
    return true
  }
  return nowMs - lastMs >= intervalMs
}

const LockFileSchema = z.object({
  pid: z.number().int().positive().optional(),
  created_at: z.string().optional(),
})

export interface UpdateLockHandle {
  lockPath: string
  release: () => void
}

export interface AcquireUpdateLockOptions {
  nowMs?: number
  staleMs?: number
  pid?: number
  isPidAlive?: (pid: number) => boolean
}

function isLockStale(
  lockPath: string,
  nowMs: number,
  staleMs: number,
  currentPid: number,
  isPidAlive: (pid: number) => boolean,
): boolean {
  let createdMs: number | undefined
  let lockPid: number | undefined

  try {
    const raw = readFileSync(lockPath, 'utf8')
    const parsed = LockFileSchema.safeParse(JSON.parse(raw))
    if (parsed.success) {
      lockPid = parsed.data.pid
      if (parsed.data.created_at) {
        const ts = Date.parse(parsed.data.created_at)
        if (Number.isFinite(ts)) {
          createdMs = ts
        }
      }
    }
  } catch {
    // Fall back to mtime check if lock file is unreadable or partially written
  }

  if (createdMs === undefined) {
    try {
      createdMs = statSync(lockPath).mtimeMs
    } catch {
      return false
    }
  }

  if (nowMs - createdMs >= staleMs) {
    return true
  }

  if (lockPid !== undefined && lockPid !== currentPid && !isPidAlive(lockPid)) {
    return true
  }

  return false
}

export function acquireUpdateLock(
  cacheDir: string = resolveCacheDir(),
  options: AcquireUpdateLockOptions = {},
): UpdateLockHandle | null {
  const nowMs = options.nowMs ?? Date.now()
  const staleMs = options.staleMs ?? UPDATE_LOCK_STALE_MS
  const pid = options.pid ?? process.pid
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive

  mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
  const lockPath = join(cacheDir, UPDATE_LOCK_FILENAME)

  const tryCreate = (): UpdateLockHandle | null => {
    let fd: number | undefined
    try {
      fd = openSync(lockPath, 'wx', 0o600)
      const payload = JSON.stringify({
        pid,
        created_at: new Date(nowMs).toISOString(),
      })
      writeSync(fd, `${payload}\n`, null, 'utf8')
      closeSync(fd)
      fd = undefined
      let released = false
      return {
        lockPath,
        release: () => {
          if (released) {
            return
          }
          released = true
          try {
            rmSync(lockPath, { force: true })
          } catch {
            // Best-effort cleanup
          }
        },
      }
    } catch (err) {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          // Ignore close errors
        }
      }
      if (getErrorCode(err) === 'EEXIST') {
        return null
      }
      throw err
    }
  }

  const firstAttempt = tryCreate()
  if (firstAttempt) {
    return firstAttempt
  }

  if (isLockStale(lockPath, nowMs, staleMs, pid, isPidAlive)) {
    try {
      rmSync(lockPath, { force: true })
    } catch {
      return null
    }
    return tryCreate()
  }

  return null
}

export interface DetectInstalledPluginsOptions {
  homeDir?: string
  env?: NodeJS.ProcessEnv
}

export function detectInstalledPlugins(
  options: DetectInstalledPluginsOptions = {},
): InstalledPluginTarget[] {
  const env = options.env ?? process.env
  const home = options.homeDir ?? homedir()
  const xdgConfig = env['XDG_CONFIG_HOME']?.trim()
  const configHome = xdgConfig ? resolve(xdgConfig) : join(home, '.config')
  const xdgData = env['XDG_DATA_HOME']?.trim()
  const dataHome = xdgData ? resolve(xdgData) : join(home, '.local', 'share')
  const herdrOverride = env['HERDR_APP_HOME']?.trim()
  const herdrAppDir = herdrOverride ? resolve(herdrOverride) : join(configHome, 'herdr-app')

  const installed: InstalledPluginTarget[] = []

  const herdrModDir = join(herdrAppDir, 'mods', 'supersonic')
  if (existsSync(herdrModDir)) {
    installed.push('herdr')
  }

  const orcaBundleDir = join(dataHome, 'supersonic', 'plugins', 'orca')
  if (existsSync(orcaBundleDir)) {
    installed.push('orca')
  }

  const rexLuaDir = join(configHome, 'rex', 'plugins', 'supersonic', 'lua')
  if (existsSync(rexLuaDir)) {
    installed.push('rex')
  }

  return installed
}

export function formatPluginRefreshReminder(
  targets: readonly InstalledPluginTarget[],
): string | null {
  if (targets.length === 0) {
    return null
  }
  const cmds = targets.map((t) => `supersonic setup ${t}`).join(' && ')
  const noun = targets.length === 1 ? 'plugin' : 'plugins'
  return `Detected installed host ${noun} (${targets.join(', ')}); refresh if needed: ${cmds}`
}

export interface BackgroundUpdateSpawnSpec {
  command: string
  args: readonly string[]
  env: NodeJS.ProcessEnv
}

export type BackgroundUpdateSpawner = (spec: BackgroundUpdateSpawnSpec) => void

export function defaultBackgroundUpdateSpawner(spec: BackgroundUpdateSpawnSpec): void {
  const child = spawn(spec.command, [...spec.args], {
    detached: true,
    stdio: 'ignore',
    env: spec.env,
    shell: false,
  })
  child.on('error', () => {
    // Fail-open: suppress async ENOENT/EACCES spawn errors so foreground CLI sessions never crash
  })
  child.unref()
}

export interface PassiveUpdateNotice {
  kind: 'staged' | 'available'
  version: string
}

export function resolvePassiveUpdateNotice(params: {
  state: UpdateState
  currentVersion: string
  channel: InstallChannel
}): PassiveUpdateNotice | null {
  const { state, currentVersion, channel } = params
  if (
    channel === 'standalone' &&
    state.staged_version &&
    isNewerVersion(state.staged_version, currentVersion)
  ) {
    return { kind: 'staged', version: state.staged_version }
  }
  if (state.latest_version && isNewerVersion(state.latest_version, currentVersion)) {
    return { kind: 'available', version: state.latest_version }
  }
  return null
}

export function formatRunnerUpdateNotice(
  notice: PassiveUpdateNotice,
  currentVersion: string,
): string {
  if (notice.kind === 'staged') {
    return `Update ready: v${notice.version} staged — restart supersonic tui to apply.`
  }
  return `Update available: v${currentVersion} → v${notice.version} — run "supersonic update" and restart supersonic tui.`
}

export function formatCliUpdateNotice(notice: PassiveUpdateNotice, currentVersion: string): string {
  if (notice.kind === 'staged') {
    return `Update ready: v${notice.version} staged — will apply on next launch.`
  }
  return `Update available: v${currentVersion} → v${notice.version} — run "supersonic update"`
}

export interface ScheduleAutoUpdateOptions {
  command?: string | undefined
  args?: readonly string[]
  cacheDir: string
  cwd?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  isStdoutTty?: boolean
  currentVersion?: string
  execPath?: string
  argv1?: string | undefined
  isBunCompiled?: boolean
  nowMs?: number
  spawnBackground?: BackgroundUpdateSpawner
}

export interface ScheduleAutoUpdateResult {
  allowed: boolean
  channelInfo: InstallChannelInfo
  notice: PassiveUpdateNotice | null
  skillNotice: PassiveSkillDriftNotice | null
  spawned: boolean
}

export function maybeScheduleAutoUpdate(
  options: ScheduleAutoUpdateOptions,
): ScheduleAutoUpdateResult {
  const env = options.env ?? process.env
  const currentVersion = options.currentVersion ?? SUPERSONIC_VERSION
  const execPath = options.execPath ?? process.execPath
  const argv1 = 'argv1' in options ? options.argv1 : process.argv[1]
  const nowMs = options.nowMs ?? Date.now()

  const channelInfo = detectInstallChannel({
    execPath,
    argv1,
    env,
    ...(options.isBunCompiled !== undefined ? { isBunCompiled: options.isBunCompiled } : {}),
  })

  const allowed = shouldRunAutoUpdate({
    command: options.command,
    ...(options.args ? { args: options.args } : {}),
    env,
    ...(options.isStdoutTty !== undefined ? { isStdoutTty: options.isStdoutTty } : {}),
    channel: channelInfo.channel,
  })

  if (!allowed) {
    return {
      allowed: false,
      channelInfo,
      notice: null,
      skillNotice: null,
      spawned: false,
    }
  }

  const state = loadUpdateState(options.cacheDir)
  const notice = resolvePassiveUpdateNotice({
    state,
    currentVersion,
    channel: channelInfo.channel,
  })
  const skillNotice = resolvePassiveSkillDriftNotice({
    upstreamCommit: state.skills_latest_commit ?? null,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
  })

  const hasLockedSkills =
    options.cwd !== undefined || options.homeDir !== undefined
      ? (() => {
          const snap = detectInstalledSkills({
            cwd: options.cwd ?? process.cwd(),
            ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
          })
          return snap.project.commits.length > 0 || snap.global.commits.length > 0
        })()
      : false

  let spawned = false
  if (isUpdateCheckDue(state, nowMs) || (hasLockedSkills && isSkillsCheckDue(state, nowMs))) {
    const spawner = options.spawnBackground ?? defaultBackgroundUpdateSpawner
    const childEnv: NodeJS.ProcessEnv = {
      ...env,
      SUPERSONIC_CACHE_DIR: options.cacheDir,
    }
    const spec: BackgroundUpdateSpawnSpec =
      channelInfo.channel === 'standalone' && channelInfo.binaryPath
        ? {
            command: channelInfo.binaryPath,
            args: ['update', '--background'],
            env: childEnv,
          }
        : argv1
          ? {
              command: execPath,
              args: [argv1, 'update', '--background'],
              env: childEnv,
            }
          : {
              command: execPath,
              args: ['update', '--background'],
              env: childEnv,
            }
    try {
      spawner(spec)
      spawned = true
    } catch {
      // Fail-open: never disrupt user CLI invocation
    }
  }

  return {
    allowed: true,
    channelInfo,
    notice,
    skillNotice,
    spawned,
  }
}

export interface RunBackgroundUpdateOptions {
  cacheDir: string
  cwd?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  arch?: string
  currentVersion?: string
  execPath?: string
  argv1?: string | undefined
  isBunCompiled?: boolean
  nowMs?: number
  pid?: number
  isPidAlive?: (pid: number) => boolean
  fetchImpl?: FetchLike
  githubLatestUrl?: string
  downloadBaseUrl?: string
  skillsUpstreamCommitUrl?: string
  checkTimeoutMs?: number
  downloadTimeoutMs?: number
}

export interface RunBackgroundUpdateResult {
  skipped: boolean
  reason?: string
  latestVersion?: string
  stagedVersion?: string
  skillsLatestCommit?: string
}

export async function runBackgroundUpdateWorker(
  options: RunBackgroundUpdateOptions,
): Promise<RunBackgroundUpdateResult> {
  const env = options.env ?? process.env
  const currentVersion = options.currentVersion ?? SUPERSONIC_VERSION
  const nowMs = options.nowMs ?? Date.now()

  if (isAutoUpdateDisabledByEnv(env)) {
    return { skipped: true, reason: 'disabled' }
  }

  const channelInfo = detectInstallChannel({
    ...(options.execPath !== undefined ? { execPath: options.execPath } : {}),
    ...('argv1' in options ? { argv1: options.argv1 } : {}),
    env,
    ...(options.isBunCompiled !== undefined ? { isBunCompiled: options.isBunCompiled } : {}),
  })

  if (channelInfo.channel === 'dev' || channelInfo.channel === 'ephemeral') {
    return { skipped: true, reason: channelInfo.channel }
  }

  const lock = acquireUpdateLock(options.cacheDir, {
    nowMs,
    ...(options.pid !== undefined ? { pid: options.pid } : {}),
    ...(options.isPidAlive ? { isPidAlive: options.isPidAlive } : {}),
  })
  if (!lock) {
    return { skipped: true, reason: 'locked' }
  }

  try {
    const existing = loadUpdateState(options.cacheDir)
    const cliDue = isUpdateCheckDue(existing, nowMs)
    const hasLockedSkills =
      options.cwd !== undefined || options.homeDir !== undefined
        ? (() => {
            const snap = detectInstalledSkills({
              cwd: options.cwd ?? process.cwd(),
              ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
            })
            return snap.project.commits.length > 0 || snap.global.commits.length > 0
          })()
        : false
    const skillsDue = hasLockedSkills && isSkillsCheckDue(existing, nowMs)

    if (!cliDue && !skillsDue) {
      return { skipped: true, reason: 'cache_fresh' }
    }

    const nextState: UpdateState = { ...existing }
    let cliCheckFailed = false

    if (cliDue) {
      try {
        const discovered = await discoverLatestVersion({
          channel: channelInfo.channel,
          env,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          ...(options.checkTimeoutMs !== undefined ? { timeoutMs: options.checkTimeoutMs } : {}),
          ...(options.githubLatestUrl ? { githubLatestUrl: options.githubLatestUrl } : {}),
        })

        nextState.last_checked_at = new Date(nowMs).toISOString()
        nextState.latest_version = discovered.version
        nextState.channel = channelInfo.channel
        delete nextState.last_error

        if (
          channelInfo.channel === 'standalone' &&
          channelInfo.binaryPath &&
          isNewerVersion(discovered.version, currentVersion)
        ) {
          try {
            const swap = await selfUpdateStandaloneBinary({
              binaryPath: channelInfo.binaryPath,
              tag: discovered.tag,
              ...(options.platform !== undefined ? { platform: options.platform } : {}),
              ...(options.arch !== undefined ? { arch: options.arch } : {}),
              ...(options.pid !== undefined ? { pid: options.pid } : {}),
              nowMs,
              ...(options.isPidAlive ? { isPidAlive: options.isPidAlive } : {}),
              ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
              ...(options.downloadBaseUrl ? { downloadBaseUrl: options.downloadBaseUrl } : {}),
              ...(options.downloadTimeoutMs !== undefined
                ? { timeoutMs: options.downloadTimeoutMs }
                : {}),
            })
            if (swap.status === 'updated') {
              nextState.staged_version = discovered.version
            } else if (swap.status === 'unwritable') {
              delete nextState.staged_version
            }
          } catch (err) {
            nextState.last_error = err instanceof Error ? err.message : String(err)
          }
        }
      } catch (err) {
        cliCheckFailed = true
        const msg = err instanceof Error ? err.message : String(err)
        nextState.last_checked_at = new Date(nowMs).toISOString()
        nextState.channel = channelInfo.channel
        nextState.last_error = msg
      }
    }

    // Passive skills commit drift check (STRICTLY read-only: never mutates project or global skills)
    if (skillsDue) {
      try {
        const latestCommit = await discoverLatestSkillsCommit({
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          ...(options.checkTimeoutMs !== undefined ? { timeoutMs: options.checkTimeoutMs } : {}),
          ...(options.skillsUpstreamCommitUrl
            ? { upstreamCommitUrl: options.skillsUpstreamCommitUrl }
            : {}),
        })
        nextState.skills_last_checked_at = new Date(nowMs).toISOString()
        nextState.skills_latest_commit = latestCommit
        delete nextState.skills_last_error
      } catch (err) {
        nextState.skills_last_checked_at = new Date(nowMs).toISOString()
        nextState.skills_last_error = err instanceof Error ? err.message : String(err)
      }
    }

    saveUpdateState(nextState, options.cacheDir, options.pid)
    return {
      skipped: false,
      ...(cliCheckFailed ? { reason: 'check_failed' } : {}),
      ...(nextState.latest_version ? { latestVersion: nextState.latest_version } : {}),
      ...(nextState.staged_version ? { stagedVersion: nextState.staged_version } : {}),
      ...(nextState.skills_latest_commit
        ? { skillsLatestCommit: nextState.skills_latest_commit }
        : {}),
    }
  } finally {
    lock.release()
  }
}
