import { execFile } from 'node:child_process'
import { createHash, timingSafeEqual } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { SUPERSONIC_VERSION } from './config'

export const GITHUB_REPO = 'supersonic-hq/supersonic-cli'
export const GITHUB_RELEASES_LATEST_URL = `https://github.com/${GITHUB_REPO}/releases/latest`
export const GITHUB_RELEASES_DOWNLOAD_BASE = `https://github.com/${GITHUB_REPO}/releases/download`
export const NPM_PACKAGE_NAME = '@supersonic-hq/cli'
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org'

export const UPDATE_LOCK_STALE_MS = 10 * 60 * 1000
export const UPDATE_CHECK_TIMEOUT_MS = 2_500
export const UPDATE_DOWNLOAD_TIMEOUT_MS = 60_000

export const UPDATE_TEMP_PREFIX = '.supersonic.update.'
export const UPDATE_TEMP_SUFFIX = '.tmp'

export const InstallChannelSchema = z.enum(['standalone', 'npm', 'bun', 'pnpm', 'dev', 'ephemeral'])
export type InstallChannel = z.infer<typeof InstallChannelSchema>

export const PackageManagerSchema = z.enum(['npm', 'bun', 'pnpm'])
export type PackageManager = z.infer<typeof PackageManagerSchema>

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: readonly (number | string)[]
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const RELEASE_TAG_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

export function getErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

export function safeRealpath(targetPath: string, custom?: (p: string) => string): string {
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

export function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return getErrorCode(err) === 'EPERM'
  }
}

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
