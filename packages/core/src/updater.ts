import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { resolveCacheDir, SUPERSONIC_VERSION } from './config'
import {
  GlobalSkillsRefreshSummarySchema,
  resolvePassiveSkillDriftNotice,
  type PassiveSkillDriftNotice,
} from './skills-updater'
import { SUPERSONIC_OTA_PUBLIC_KEY } from './updater-public-key'
import {
  BINARY_NAME,
  CLI_OTA_BUSY_CODE,
  CLI_OTA_BUSY_MESSAGE,
  GITHUB_RELEASES_DOWNLOAD_BASE,
  GITHUB_RELEASES_LATEST_URL,
  GITHUB_REPO,
  InstallChannelSchema,
  NPM_PACKAGE_NAME,
  PackageManagerSchema,
  STANDALONE_VERIFY_ARGS,
  UPDATE_CHECK_TIMEOUT_MS,
  UPDATE_DOWNLOAD_TIMEOUT_MS,
  applyStandaloneCliUpdate,
  checkCliUpdate,
  compareSemver,
  defaultCliAutoUpdate,
  defaultIsPidAlive,
  defaultPackageManagerCommandRunner,
  formatOtaTempExistsHint,
  formatUnsupportedStandaloneHint,
  formatUnwritableBinaryHint,
  formatWindowsStandaloneHint,
  getPackageManagerUpgradeSpec,
  isBinaryDirWritable,
  isCliOtaBusyError,
  isNewerVersion,
  normalizeVersion,
  parseSemver,
  runPinnedPackageManagerCommand,
  safeRealpath,
  upgradeViaPackageManager,
  type ApplyStandaloneCliUpdateOptions,
  type ApplyStandaloneCliUpdateResult,
  type CheckCliUpdateOptions,
  type CliAutoUpdateImpl,
  type CliAutoUpdateOptions,
  type CliAutoUpdateResult,
  type CliOtaCheckResult,
  type FetchLike,
  type InstallChannel,
  type PackageManager,
  type PackageManagerCommandResult,
  type PackageManagerCommandRunner,
  type PackageManagerUpgradeSpec,
  type ParsedSemver,
} from './updater-release'

export {
  BINARY_NAME,
  CLI_OTA_BUSY_CODE,
  CLI_OTA_BUSY_MESSAGE,
  GITHUB_RELEASES_DOWNLOAD_BASE,
  GITHUB_RELEASES_LATEST_URL,
  GITHUB_REPO,
  InstallChannelSchema,
  NPM_PACKAGE_NAME,
  PackageManagerSchema,
  STANDALONE_VERIFY_ARGS,
  SUPERSONIC_OTA_PUBLIC_KEY,
  UPDATE_CHECK_TIMEOUT_MS,
  UPDATE_DOWNLOAD_TIMEOUT_MS,
  applyStandaloneCliUpdate,
  checkCliUpdate,
  compareSemver,
  defaultCliAutoUpdate,
  defaultPackageManagerCommandRunner,
  formatOtaTempExistsHint,
  formatUnsupportedStandaloneHint,
  formatUnwritableBinaryHint,
  formatWindowsStandaloneHint,
  getPackageManagerUpgradeSpec,
  isBinaryDirWritable,
  isCliOtaBusyError,
  isNewerVersion,
  normalizeVersion,
  parseSemver,
  runPinnedPackageManagerCommand,
  upgradeViaPackageManager,
  type ApplyStandaloneCliUpdateOptions,
  type ApplyStandaloneCliUpdateResult,
  type CheckCliUpdateOptions,
  type CliAutoUpdateImpl,
  type CliAutoUpdateOptions,
  type CliAutoUpdateResult,
  type CliOtaCheckResult,
  type FetchLike,
  type InstallChannel,
  type PackageManager,
  type PackageManagerCommandResult,
  type PackageManagerCommandRunner,
  type PackageManagerUpgradeSpec,
  type ParsedSemver,
}

export const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
export const TUI_UPDATE_POLL_INTERVAL_MS = 30 * 60 * 1000
export const UPDATE_STATE_FILENAME = 'update-state.json'
export const CLI_OTA_CACHE_SUBDIR = 'cli-ota'

export const InstalledPluginTargetSchema = z.enum(['herdr', 'orca', 'rex'])
export type InstalledPluginTarget = z.infer<typeof InstalledPluginTargetSchema>

export const UpdateStateSchema = z.object({
  last_checked_at: z.string().optional(),
  latest_version: z.string().optional(),
  channel: InstallChannelSchema.optional(),
  last_error: z.string().optional(),
  skills_last_checked_at: z.string().optional(),
  skills_latest_commit: z.string().optional(),
  skills_last_error: z.string().optional(),
})
export type UpdateState = z.infer<typeof UpdateStateSchema>

export const CliOtaStateStatusSchema = z.enum([
  'available',
  'current',
  'skipped',
  'manual',
  'updated',
  'deferred',
  'error',
])
export type CliOtaStateStatus = z.infer<typeof CliOtaStateStatusSchema>

export const CliOtaStateSchema = z.object({
  checkedAt: z.number(),
  status: CliOtaStateStatusSchema,
  latestVersion: z.string().optional(),
  reason: z.string().optional(),
})
export type CliOtaState = z.infer<typeof CliOtaStateSchema>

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

function isThirdPartyManagedBinaryPath(normPath: string): boolean {
  return (
    normPath.includes('/cellar/') ||
    normPath.includes('/opt/homebrew/') ||
    normPath.includes('/homebrew/') ||
    normPath.includes('/linuxbrew/') ||
    normPath.includes('/nix/store/') ||
    normPath.includes('/.nix-profile/') ||
    normPath.includes('/nix/var/nix/') ||
    normPath.includes('/etc/profiles/per-user/') ||
    normPath.includes('/opt/local/') ||
    normPath.includes('/snap/') ||
    normPath.includes('/flatpak/') ||
    normPath.includes('/scoop/') ||
    normPath.includes('/.asdf/shims/') ||
    normPath.includes('/.mise/shims/') ||
    normPath.includes('/mise/shims/') ||
    normPath.includes('/.volta/') ||
    normPath.includes('/.proto/shims/')
  )
}

function isThirdPartyManagedJsPath(normPath: string): boolean {
  return (
    normPath.includes('/cellar/') ||
    normPath.includes('/homebrew/opt/') ||
    normPath.includes('/linuxbrew/opt/') ||
    normPath.includes('/nix/store/') ||
    normPath.includes('/.nix-profile/') ||
    normPath.includes('/nix/var/nix/') ||
    normPath.includes('/etc/profiles/per-user/') ||
    normPath.includes('/.volta/') ||
    normPath.includes('/.yarn/') ||
    normPath.includes('/yarn/global/') ||
    normPath.includes('/.asdf/shims/') ||
    normPath.includes('/.mise/shims/') ||
    normPath.includes('/mise/shims/') ||
    normPath.includes('/.proto/shims/') ||
    normPath.includes('/snap/') ||
    normPath.includes('/flatpak/') ||
    normPath.includes('/scoop/')
  )
}

function hasProjectPackageJsonAboveNodeModules(rawPath: string): boolean {
  if (!rawPath) {
    return false
  }
  const normalized = rawPath.replaceAll('\\', '/')
  const idx = normalized.toLowerCase().lastIndexOf('/node_modules/')
  if (idx <= 0) {
    return false
  }
  const parentDir = rawPath.slice(0, idx)
  try {
    return existsSync(join(parentDir, 'package.json'))
  } catch {
    return false
  }
}

function isVerifiedGlobalBunPath(normRaw: string, normResolved: string): boolean {
  const paths = [normRaw, normResolved]
  if (
    paths.some((p) => p.includes('/.bun/install/global/') || p.includes('/bun/install/global/'))
  ) {
    return true
  }
  const isBunBinRaw = normRaw.includes('/.bun/bin/') || normRaw.includes('/bun/bin/')
  if (
    isBunBinRaw &&
    (!normResolved ||
      normResolved.includes('/.bun/') ||
      normResolved.includes('/bun/install/global/'))
  ) {
    return true
  }
  return false
}

function isVerifiedGlobalPnpmPath(
  normRaw: string,
  normResolved: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const paths = [normRaw, normResolved]
  if (
    paths.some(
      (p) =>
        p.includes('/pnpm/global/') ||
        p.includes('/pnpm-global/') ||
        p.includes('/.local/share/pnpm/global/') ||
        p.includes('/library/pnpm/global/') ||
        p.includes('/appdata/local/pnpm/global/'),
    )
  ) {
    return true
  }
  const pnpmHome = env['PNPM_HOME']?.trim()
  if (pnpmHome) {
    const normHome = normalizePathForMatch(pnpmHome).replace(/\/+$/, '')
    if (normHome && paths.some((p) => p.startsWith(`${normHome}/`))) {
      return true
    }
  }
  return false
}

function isVerifiedGlobalNpmPath(
  rawArgv1: string,
  resolvedArgv1: string,
  normRaw: string,
  normResolved: string,
  execPath: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const paths = [normRaw, normResolved]
  const rawCandidates = [rawArgv1, resolvedArgv1]

  const isGlobalPrefixMatch = (p: string): boolean => {
    if (p.includes('/lib/node_modules/')) {
      return true
    }
    if (p.includes('/appdata/roaming/npm/node_modules/') || p.includes('/npm/node_modules/')) {
      return true
    }
    const npmPrefix = (env['npm_config_prefix'] ?? env['NPM_CONFIG_PREFIX'])?.trim()
    if (npmPrefix) {
      const normPrefix = normalizePathForMatch(npmPrefix).replace(/\/+$/, '')
      if (
        normPrefix &&
        (p.startsWith(`${normPrefix}/lib/node_modules/`) ||
          p.startsWith(`${normPrefix}/node_modules/`))
      ) {
        return true
      }
    }
    // Windows Node installation prefix (e.g. C:/Program Files/nodejs/node_modules/...)
    const execDir = normalizePathForMatch(dirname(execPath)).replace(/\/+$/, '')
    if (execDir && p.startsWith(`${execDir}/node_modules/`)) {
      return true
    }
    return false
  }

  if (!paths.some(isGlobalPrefixMatch)) {
    return false
  }

  // Guard against project directories that happen to be named `lib` or `npm`
  if (rawCandidates.some((candidate) => hasProjectPackageJsonAboveNodeModules(candidate))) {
    return false
  }

  return true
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
    const resolvedExec = safeRealpath(execPath, options.resolveRealPath)
    const normExec = normalizePathForMatch(execPath)
    const normResolvedExec = normalizePathForMatch(resolvedExec)
    if (
      isThirdPartyManagedBinaryPath(normExec) ||
      isThirdPartyManagedBinaryPath(normResolvedExec)
    ) {
      return { channel: 'unknown', packageManager: null, binaryPath: null }
    }
    return {
      channel: 'standalone',
      packageManager: null,
      binaryPath: resolvedExec,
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

  // Reject third-party package managers & shims (Homebrew Cellar, Nix, Volta, Yarn, asdf/mise shims)
  if (combinedPaths.some((p) => isThirdPartyManagedJsPath(p))) {
    return { channel: 'unknown', packageManager: null, binaryPath: null }
  }

  // Verified global JS package manager detection only — never guess or fall back to npm
  if (isVerifiedGlobalBunPath(normRaw, normResolved)) {
    return { channel: 'bun', packageManager: 'bun', binaryPath: null }
  }

  if (isVerifiedGlobalPnpmPath(normRaw, normResolved, env)) {
    return { channel: 'pnpm', packageManager: 'pnpm', binaryPath: null }
  }

  if (isVerifiedGlobalNpmPath(rawArgv1, resolvedArgv1, normRaw, normResolved, execPath, env)) {
    return { channel: 'npm', packageManager: 'npm', binaryPath: null }
  }

  return { channel: 'unknown', packageManager: null, binaryPath: null }
}

function isTruthyEnvFlag(value: string | undefined): boolean {
  if (!value) {
    return false
  }
  const normalized = value.trim().toLowerCase()
  return normalized === '1' || normalized === 'true'
}

function isCliOtaEnvEnabled(value: string | undefined): boolean {
  const trimmed = value?.trim()
  return Boolean(trimmed) && !/^(0|false)$/i.test(trimmed!)
}

export function isAutoUpdateDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    isTruthyEnvFlag(env['SUPERSONIC_NO_AUTO_UPDATE']) ||
    isCliOtaEnvEnabled(env['CLI_OTA_DISABLE']) ||
    isCliOtaEnvEnabled(env['CI'])
  )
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
        arg === '--help' ||
        arg === '-v' ||
        arg === '--version',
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

  if (channel === 'dev' || channel === 'ephemeral' || channel === 'unknown') {
    return false
  }

  return true
}

export function resolveOtaCacheDir(cacheDir: string = resolveCacheDir()): string {
  return join(cacheDir, CLI_OTA_CACHE_SUBDIR)
}

export function loadCliOtaState(statePath: string | undefined): CliOtaState | null {
  if (!statePath || !existsSync(statePath)) {
    return null
  }
  try {
    const raw = readFileSync(statePath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    const validated = CliOtaStateSchema.safeParse(parsed)
    return validated.success ? validated.data : null
  } catch {
    return null
  }
}

export function isCliOtaCommitInProgress(
  statePathOrDir: string | undefined,
  isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
): boolean {
  if (!statePathOrDir) {
    return false
  }
  const installDir = statePathOrDir.endsWith('.json') ? dirname(statePathOrDir) : statePathOrDir
  const workerDir = join(installDir, 'worker')
  let entries: string[]
  try {
    entries = readdirSync(workerDir)
  } catch {
    return false
  }
  for (const name of entries) {
    if (!name.startsWith('commit-')) {
      continue
    }
    const parts = name.split('-')
    const workerPid = Number(parts[1])
    const managerPid = parts[2] ? Number(parts[2]) : NaN
    const workerAlive = Number.isSafeInteger(workerPid) && workerPid > 0 && isPidAlive(workerPid)
    const managerAlive =
      Number.isSafeInteger(managerPid) && managerPid > 0 && isPidAlive(managerPid)
    if (workerAlive || managerAlive) {
      return true
    }
  }
  return false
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

export interface PassiveUpdateNotice {
  kind: 'staged' | 'available'
  version: string
  canSelfUpdate?: boolean
}

export function resolvePassiveUpdateNotice(params: {
  otaState: CliOtaState | null | undefined
  currentVersion: string
  channel: InstallChannel
  platform?: NodeJS.Platform
}): PassiveUpdateNotice | null {
  const { otaState, currentVersion, channel, platform = process.platform } = params
  if (channel === 'dev' || channel === 'ephemeral' || channel === 'unknown') {
    return null
  }
  if (!otaState?.latestVersion || !isNewerVersion(otaState.latestVersion, currentVersion)) {
    return null
  }
  if (otaState.status === 'updated') {
    return { kind: 'staged', version: otaState.latestVersion }
  }
  if (
    otaState.status === 'available' ||
    otaState.status === 'manual' ||
    otaState.status === 'deferred'
  ) {
    const canSelfUpdate = !(channel === 'standalone' && platform === 'win32')
    return {
      kind: 'available',
      version: otaState.latestVersion,
      ...(canSelfUpdate ? {} : { canSelfUpdate: false }),
    }
  }
  return null
}

export function formatRunnerUpdateNotice(
  notice: PassiveUpdateNotice,
  currentVersion: string,
): string {
  if (notice.kind === 'staged') {
    return `Update ready: v${notice.version} installed — restart supersonic tui to apply.`
  }
  return `Update available: v${currentVersion} → v${notice.version} — run "supersonic update" and restart supersonic tui.`
}

export function formatCliUpdateNotice(notice: PassiveUpdateNotice, currentVersion: string): string {
  if (notice.kind === 'staged') {
    return `Update ready: v${notice.version} installed — will apply on next launch (or press U in supersonic tui).`
  }
  return `Update available: v${currentVersion} → v${notice.version} — run "supersonic update"`
}

export interface EnterCliAutoUpdateOptions {
  command?: string | undefined
  args?: readonly string[]
  cacheDir: string
  cwd?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  arch?: string
  isStdoutTty?: boolean
  currentVersion?: string
  execPath?: string
  argv1?: string | undefined
  isBunCompiled?: boolean
  intervalMs?: number
  publicKey?: string | undefined
  verifyArgs?: readonly string[]
  fetchImpl?: FetchLike
  autoUpdateImpl?: CliAutoUpdateImpl
}

export interface EnterCliAutoUpdateResult {
  allowed: boolean
  channelInfo: InstallChannelInfo
  autoUpdateResult: CliAutoUpdateResult
  statePath: string | undefined
  notice: PassiveUpdateNotice | null
  skillNotice: PassiveSkillDriftNotice | null
}

export async function enterCliAutoUpdate(
  options: EnterCliAutoUpdateOptions,
): Promise<EnterCliAutoUpdateResult> {
  const env = options.env ?? process.env
  const currentVersion = options.currentVersion ?? SUPERSONIC_VERSION
  const execPath = options.execPath ?? process.execPath
  const argv1 = 'argv1' in options ? options.argv1 : process.argv[1]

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

  const isGlobalManager =
    channelInfo.channel === 'npm' || channelInfo.channel === 'bun' || channelInfo.channel === 'pnpm'
  const otaCacheDir = resolveOtaCacheDir(options.cacheDir)

  const effectivePublicKey = 'publicKey' in options ? options.publicKey : SUPERSONIC_OTA_PUBLIC_KEY
  const autoOptions: CliAutoUpdateOptions = {
    repo: GITHUB_REPO,
    packageName: NPM_PACKAGE_NAME,
    binaryName: BINARY_NAME,
    currentVersion,
    channel: channelInfo.channel,
    enabled: allowed,
    intervalMs: options.intervalMs ?? UPDATE_CHECK_INTERVAL_MS,
    cacheDir: otaCacheDir,
    ...(channelInfo.channel === 'standalone' && channelInfo.binaryPath
      ? { binaryPath: channelInfo.binaryPath }
      : {}),
    ...(channelInfo.channel === 'standalone'
      ? { verifyArgs: [...(options.verifyArgs ?? STANDALONE_VERIFY_ARGS)] }
      : {}),
    ...(isGlobalManager ? { allowPackageManager: true } : {}),
    ...(effectivePublicKey ? { publicKey: effectivePublicKey } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.arch !== undefined ? { arch: options.arch } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  }

  const autoUpdateFn = options.autoUpdateImpl ?? defaultCliAutoUpdate
  const autoUpdateResult = await autoUpdateFn(autoOptions)

  if (!allowed) {
    return {
      allowed: false,
      channelInfo,
      autoUpdateResult,
      statePath: autoUpdateResult.statePath,
      notice: null,
      skillNotice: null,
    }
  }

  const otaState = loadCliOtaState(autoUpdateResult.statePath)
  const notice = resolvePassiveUpdateNotice({
    otaState,
    currentVersion,
    channel: channelInfo.channel,
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
  })
  const skillState = loadUpdateState(options.cacheDir)
  const skillNotice = resolvePassiveSkillDriftNotice({
    upstreamCommit: skillState.skills_latest_commit ?? null,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
  })

  return {
    allowed: true,
    channelInfo,
    autoUpdateResult,
    statePath: autoUpdateResult.statePath,
    notice,
    skillNotice,
  }
}
