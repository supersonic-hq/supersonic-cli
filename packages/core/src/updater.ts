import { execFile, spawn } from 'node:child_process'
import { createHash, timingSafeEqual } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { resolveCacheDir, SUPERSONIC_VERSION } from './config'
import {
  GlobalSkillsRefreshSummarySchema,
  detectInstalledSkills,
  discoverLatestSkillsCommit,
  resolvePassiveSkillDriftNotice,
  type PassiveSkillDriftNotice,
} from './skills-updater'

export const GITHUB_REPO = 'supersonic-hq/supersonic-cli'
export const GITHUB_RELEASES_LATEST_URL = `https://github.com/${GITHUB_REPO}/releases/latest`
export const GITHUB_RELEASES_DOWNLOAD_BASE = `https://github.com/${GITHUB_REPO}/releases/download`
export const NPM_PACKAGE_NAME = '@supersonic-hq/cli'
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org'

export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
export const UPDATE_LOCK_STALE_MS = 10 * 60 * 1000
export const UPDATE_CHECK_TIMEOUT_MS = 2_500
export const UPDATE_DOWNLOAD_TIMEOUT_MS = 60_000

export const UPDATE_STATE_FILENAME = 'update-state.json'
export const UPDATE_LOCK_FILENAME = 'update.lock'
export const UPDATE_TEMP_PREFIX = '.supersonic.update.'
export const UPDATE_TEMP_SUFFIX = '.tmp'

export const InstallChannelSchema = z.enum(['standalone', 'npm', 'bun', 'pnpm', 'dev', 'ephemeral'])
export type InstallChannel = z.infer<typeof InstallChannelSchema>

export const PackageManagerSchema = z.enum(['npm', 'bun', 'pnpm'])
export type PackageManager = z.infer<typeof PackageManagerSchema>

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

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: readonly (number | string)[]
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const RELEASE_TAG_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

export function assertValidReleaseTag(tag: string): string {
  if (!RELEASE_TAG_RE.test(tag)) {
    throw new Error(`Invalid release tag "${tag}": expected strict semver tag (e.g. v0.13.0)`)
  }
  return tag
}

export function normalizeVersion(raw: string): string | null {
  const trimmed = raw.trim()
  const match = SEMVER_RE.exec(trimmed)
  if (!match) {
    return null
  }
  const major = match[1]!
  const minor = match[2]!
  const patch = match[3]!
  const prerelease = match[4]
  return prerelease ? `${major}.${minor}.${patch}-${prerelease}` : `${major}.${minor}.${patch}`
}

export function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim()
  const match = SEMVER_RE.exec(trimmed)
  if (!match) {
    return null
  }
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null
  }
  const preRaw = match[4]
  const prerelease: (number | string)[] = preRaw
    ? preRaw.split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : []
  return { major, minor, patch, prerelease }
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) {
    throw new Error(`Invalid semver comparison: "${a}" vs "${b}"`)
  }
  if (pa.major !== pb.major) {
    return pa.major - pb.major
  }
  if (pa.minor !== pb.minor) {
    return pa.minor - pb.minor
  }
  if (pa.patch !== pb.patch) {
    return pa.patch - pb.patch
  }
  const aPre = pa.prerelease
  const bPre = pb.prerelease
  if (aPre.length === 0 && bPre.length === 0) {
    return 0
  }
  if (aPre.length === 0) {
    return 1
  }
  if (bPre.length === 0) {
    return -1
  }
  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i++) {
    const ai = aPre[i]
    const bi = bPre[i]
    if (ai === undefined) {
      return -1
    }
    if (bi === undefined) {
      return 1
    }
    if (ai === bi) {
      continue
    }
    if (typeof ai === 'number' && typeof bi === 'number') {
      return ai - bi
    }
    if (typeof ai === 'number') {
      return -1
    }
    if (typeof bi === 'number') {
      return 1
    }
    return ai < bi ? -1 : 1
  }
  return 0
}

export function isNewerVersion(candidate: string | undefined | null, current: string): boolean {
  if (!candidate) {
    return false
  }
  const pa = parseSemver(candidate)
  const pb = parseSemver(current)
  if (!pa || !pb) {
    return false
  }
  return compareSemver(candidate, current) > 0
}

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

function safeRealpath(targetPath: string, custom?: (p: string) => string): string {
  if (custom) {
    try {
      return custom(targetPath)
    } catch {
      return targetPath
    }
  }
  try {
    return realpathSync(targetPath)
  } catch {
    return targetPath
  }
}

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

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return getErrorCode(err) === 'EPERM'
  }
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

export function validateNpmRegistryUrl(rawRegistry?: string): string {
  const candidate = (rawRegistry ?? DEFAULT_NPM_REGISTRY).trim()
  if (!candidate) {
    return DEFAULT_NPM_REGISTRY
  }
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error(`Invalid npm registry URL: "${candidate}"`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(
      `Unsupported npm registry protocol "${parsed.protocol}": only http: and https: are allowed`,
    )
  }
  return parsed.toString().replace(/\/+$/, '')
}

export function assertHttpsDownloadUrl(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid download URL: "${rawUrl}"`)
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Refusing insecure download URL (${parsed.protocol}): HTTPS is required`)
  }
  return parsed
}

export function parseReleaseTagFromLocation(
  location: string,
): { tag: string; version: string } | null {
  const match = /\/releases\/tag\/(v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:[/?#]|$)/.exec(location)
  if (!match) {
    return null
  }
  const rawTag = match[1]!
  const version = normalizeVersion(rawTag)
  if (!version) {
    return null
  }
  return {
    tag: rawTag.startsWith('v') ? rawTag : `v${version}`,
    version,
  }
}

export interface DiscoveredRelease {
  version: string
  tag: string
  source: 'github' | 'npm'
}

export interface DiscoverLatestVersionOptions {
  channel: InstallChannel
  env?: NodeJS.ProcessEnv
  fetchImpl?: FetchLike
  timeoutMs?: number
  githubLatestUrl?: string
}

const NpmLatestResponseSchema = z.object({
  version: z.string().min(1),
})

export async function discoverLatestVersion(
  options: DiscoverLatestVersionOptions,
): Promise<DiscoveredRelease> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? UPDATE_CHECK_TIMEOUT_MS
  const signal = AbortSignal.timeout(timeoutMs)

  if (options.channel === 'standalone') {
    const latestUrl = options.githubLatestUrl ?? GITHUB_RELEASES_LATEST_URL
    assertHttpsDownloadUrl(latestUrl)
    const response = await fetchFn(latestUrl, {
      method: 'HEAD',
      redirect: 'manual',
      signal,
      headers: {
        'user-agent': `supersonic-cli/${SUPERSONIC_VERSION}`,
      },
    })

    const location = response.headers.get('location') ?? response.url
    if (
      (response.status >= 300 && response.status < 400 && location) ||
      (response.ok && location)
    ) {
      const parsed = parseReleaseTagFromLocation(location)
      if (parsed) {
        return {
          version: parsed.version,
          tag: parsed.tag,
          source: 'github',
        }
      }
    }

    throw new Error(
      `Failed to resolve latest GitHub Release tag (HTTP ${String(response.status)}${location ? `, location: ${location}` : ''})`,
    )
  }

  const env = options.env ?? process.env
  const rawRegistry = env['npm_config_registry'] ?? env['NPM_CONFIG_REGISTRY']
  const registry = validateNpmRegistryUrl(rawRegistry)
  const url = `${registry}/${NPM_PACKAGE_NAME}/latest`
  const response = await fetchFn(url, {
    method: 'GET',
    signal,
    headers: {
      accept: 'application/json',
      'user-agent': `supersonic-cli/${SUPERSONIC_VERSION}`,
    },
  })

  if (!response.ok) {
    throw new Error(`Failed to query npm registry (${url}): HTTP ${String(response.status)}`)
  }

  const body: unknown = await response.json()
  const parsed = NpmLatestResponseSchema.parse(body)
  const normalized = normalizeVersion(parsed.version)
  if (!normalized) {
    throw new Error(`npm registry returned invalid semver version: "${parsed.version}"`)
  }

  return {
    version: normalized,
    tag: `v${normalized}`,
    source: 'npm',
  }
}

export function resolveReleaseAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (platform === 'darwin' && arch === 'arm64') {
    return 'supersonic-darwin-arm64'
  }
  if (platform === 'darwin' && arch === 'x64') {
    return 'supersonic-darwin-x64'
  }
  if (platform === 'linux' && arch === 'arm64') {
    return 'supersonic-linux-arm64'
  }
  if (platform === 'linux' && arch === 'x64') {
    return 'supersonic-linux-x64'
  }
  return null
}

export function parseSha256Sums(content: string): Map<string, string> {
  const checksums = new Map<string, string>()
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) {
      continue
    }
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line)
    if (!match) {
      continue
    }
    const hash = match[1]!.toLowerCase()
    const filename = basename(match[2]!.trim())
    checksums.set(filename, hash)
  }
  return checksums
}

export function computeBufferSha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex').toLowerCase()
}

export function verifySha256Hex(actualHex: string, expectedHex: string): boolean {
  const actual = actualHex.trim().toLowerCase()
  const expected = expectedHex.trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(actual) || !/^[0-9a-f]{64}$/.test(expected)) {
    return false
  }
  return timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'))
}

export function isBinaryDirWritable(binaryPath: string): boolean {
  const parentDir = dirname(safeRealpath(resolve(binaryPath)))
  try {
    accessSync(parentDir, fsConstants.W_OK | fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export function cleanupStaleUpdateTempFiles(
  binDir: string,
  options: {
    nowMs?: number
    staleMs?: number
    currentPid?: number
    isPidAlive?: (pid: number) => boolean
  } = {},
): number {
  const nowMs = options.nowMs ?? Date.now()
  const staleMs = options.staleMs ?? UPDATE_LOCK_STALE_MS
  const currentPid = options.currentPid ?? process.pid
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive

  let removed = 0
  let entries: string[]
  try {
    entries = readdirSync(binDir)
  } catch {
    return 0
  }

  for (const name of entries) {
    const match = /^\.supersonic\.update\.(\d+)\.tmp$/.exec(name)
    if (!match) {
      continue
    }
    const filePid = Number(match[1])
    if (filePid === currentPid) {
      continue
    }
    const fullPath = join(binDir, name)
    let shouldDelete = false
    try {
      const st = statSync(fullPath)
      if (nowMs - st.mtimeMs >= staleMs) {
        shouldDelete = true
      } else if (Number.isSafeInteger(filePid) && !isPidAlive(filePid)) {
        shouldDelete = true
      }
    } catch {
      continue
    }
    if (shouldDelete) {
      try {
        rmSync(fullPath, { force: true })
        removed += 1
      } catch {
        // Best-effort cleanup
      }
    }
  }

  return removed
}

export interface SelfUpdateStandaloneOptions {
  binaryPath: string
  tag: string
  platform?: NodeJS.Platform
  arch?: string
  pid?: number
  nowMs?: number
  isPidAlive?: (pid: number) => boolean
  fetchImpl?: FetchLike
  downloadBaseUrl?: string
  timeoutMs?: number
}

export type SelfUpdateStandaloneResult =
  | { status: 'updated'; binaryPath: string; assetName: string; sha256: string }
  | { status: 'unwritable'; binaryPath: string; hint: string }
  | { status: 'unsupported_platform'; platform: string; arch: string; hint: string }

export async function selfUpdateStandaloneBinary(
  options: SelfUpdateStandaloneOptions,
): Promise<SelfUpdateStandaloneResult> {
  const tag = assertValidReleaseTag(options.tag)
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const assetName = resolveReleaseAssetName(platform, arch)
  if (!assetName) {
    return {
      status: 'unsupported_platform',
      platform,
      arch,
      hint: `No prebuilt standalone binary is published for ${platform}/${arch}. Install via npm/bun: npm install -g ${NPM_PACKAGE_NAME}@latest`,
    }
  }

  const targetPath = safeRealpath(resolve(options.binaryPath))
  const binDir = dirname(targetPath)

  if (!isBinaryDirWritable(targetPath)) {
    const base = (options.downloadBaseUrl ?? GITHUB_RELEASES_DOWNLOAD_BASE).replace(/\/+$/, '')
    const assetUrl = `${base}/${tag}/${assetName}`
    return {
      status: 'unwritable',
      binaryPath: targetPath,
      hint: `Cannot write to ${binDir}. Update manually with elevated permissions (e.g. curl -fsSL ${assetUrl} -o /tmp/${assetName} && sudo install -m 755 /tmp/${assetName} ${targetPath}) or move supersonic to ~/.local/bin.`,
    }
  }

  const pid = options.pid ?? process.pid
  cleanupStaleUpdateTempFiles(binDir, {
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    currentPid: pid,
    ...(options.isPidAlive ? { isPidAlive: options.isPidAlive } : {}),
  })

  const base = (options.downloadBaseUrl ?? GITHUB_RELEASES_DOWNLOAD_BASE).replace(/\/+$/, '')
  const sumsUrl = `${base}/${tag}/SHA256SUMS.txt`
  const assetUrl = `${base}/${tag}/${assetName}`
  assertHttpsDownloadUrl(sumsUrl)
  assertHttpsDownloadUrl(assetUrl)

  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? UPDATE_DOWNLOAD_TIMEOUT_MS

  // 1. Download & parse SHA256SUMS.txt (enforce HTTPS on post-redirect URL)
  const sumsResponse = await fetchFn(sumsUrl, {
    method: 'GET',
    signal: AbortSignal.timeout(Math.min(timeoutMs, 15_000)),
    headers: { 'user-agent': `supersonic-cli/${SUPERSONIC_VERSION}` },
  })
  if (sumsResponse.url) {
    assertHttpsDownloadUrl(sumsResponse.url)
  }
  if (!sumsResponse.ok) {
    throw new Error(
      `Failed to download SHA256SUMS.txt (${sumsUrl}): HTTP ${String(sumsResponse.status)}`,
    )
  }
  const sumsText = await sumsResponse.text()
  const checksums = parseSha256Sums(sumsText)
  const expectedSha256 = checksums.get(assetName)
  if (!expectedSha256) {
    throw new Error(`SHA256SUMS.txt for ${tag} does not contain an entry for ${assetName}`)
  }

  // 2. Download binary & strictly verify SHA-256 in memory BEFORE touching disk
  const binResponse = await fetchFn(assetUrl, {
    method: 'GET',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'user-agent': `supersonic-cli/${SUPERSONIC_VERSION}` },
  })
  if (binResponse.url) {
    assertHttpsDownloadUrl(binResponse.url)
  }
  if (!binResponse.ok) {
    throw new Error(
      `Failed to download ${assetName} (${assetUrl}): HTTP ${String(binResponse.status)}`,
    )
  }
  const bytes = new Uint8Array(await binResponse.arrayBuffer())
  if (bytes.byteLength === 0) {
    throw new Error(`Downloaded ${assetName} is empty (0 bytes)`)
  }

  const actualSha256 = computeBufferSha256(bytes)
  if (!verifySha256Hex(actualSha256, expectedSha256)) {
    throw new Error(
      `SHA-256 checksum mismatch for ${assetName}: expected ${expectedSha256}, got ${actualSha256}`,
    )
  }

  // 3. Create temp file exclusively (O_EXCL, mode 0o600) in same dir to avoid EXDEV, then chmod 0o755 & rename
  const tempPath = join(binDir, `${UPDATE_TEMP_PREFIX}${String(pid)}${UPDATE_TEMP_SUFFIX}`)
  try {
    writeFileSync(tempPath, bytes, { mode: 0o600, flag: 'wx' })
    if (platform !== 'win32' && process.platform !== 'win32') {
      chmodSync(tempPath, 0o755)
    }
    renameSync(tempPath, targetPath)

    return {
      status: 'updated',
      binaryPath: targetPath,
      assetName,
      sha256: actualSha256,
    }
  } catch (err) {
    if (getErrorCode(err) !== 'EEXIST') {
      rmSync(tempPath, { force: true })
    }
    throw err
  }
}

export interface PackageManagerUpgradeSpec {
  bin: string
  args: readonly string[]
  displayCommand: string
}

export function getPackageManagerUpgradeSpec(pm: PackageManager): PackageManagerUpgradeSpec {
  if (pm === 'bun') {
    return {
      bin: 'bun',
      args: ['add', '-g', `${NPM_PACKAGE_NAME}@latest`],
      displayCommand: `bun add -g ${NPM_PACKAGE_NAME}@latest`,
    }
  }
  if (pm === 'pnpm') {
    return {
      bin: 'pnpm',
      args: ['add', '-g', `${NPM_PACKAGE_NAME}@latest`],
      displayCommand: `pnpm add -g ${NPM_PACKAGE_NAME}@latest`,
    }
  }
  return {
    bin: 'npm',
    args: ['install', '-g', `${NPM_PACKAGE_NAME}@latest`],
    displayCommand: `npm install -g ${NPM_PACKAGE_NAME}@latest`,
  }
}

export interface PackageManagerCommandResult {
  ok: boolean
  exitCode: number
  stdout: string
  stderr: string
  notFound?: boolean
}

export type PackageManagerCommandRunner = (
  bin: string,
  args: readonly string[],
) => Promise<PackageManagerCommandResult>

export function defaultPackageManagerCommandRunner(
  bin: string,
  args: readonly string[],
): Promise<PackageManagerCommandResult> {
  return new Promise((resolveCmd) => {
    execFile(bin, [...args], { encoding: 'utf8', shell: false }, (err, stdout, stderr) => {
      if (!err) {
        resolveCmd({ ok: true, exitCode: 0, stdout, stderr })
        return
      }
      const code: unknown = 'code' in err ? err.code : undefined
      if (code === 'ENOENT') {
        resolveCmd({ ok: false, notFound: true, exitCode: 127, stdout, stderr })
        return
      }
      const exitCode = typeof code === 'number' ? code : 1
      resolveCmd({
        ok: false,
        exitCode,
        stdout,
        stderr: stderr || err.message,
      })
    })
  })
}

export async function upgradeViaPackageManager(
  pm: PackageManager,
  runCommand: PackageManagerCommandRunner = defaultPackageManagerCommandRunner,
): Promise<{
  ok: boolean
  spec: PackageManagerUpgradeSpec
  exitCode: number
  stdout: string
  stderr: string
}> {
  const spec = getPackageManagerUpgradeSpec(pm)
  const result = await runCommand(spec.bin, spec.args)
  return {
    ok: result.ok,
    spec,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  }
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
