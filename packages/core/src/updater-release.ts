import { execFile } from 'node:child_process'
import { accessSync, constants as fsConstants, realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import {
  applyUpdate,
  autoUpdate,
  checkUpdate,
  type AutoUpdateOptions as CliOtaAutoUpdateOptions,
  type AutoUpdateResult as CliOtaAutoUpdateResult,
  type InstallChannel as CliOtaInstallChannel,
  type UpdateResult as CliOtaUpdateResult,
} from 'cli-ota'
import { z } from 'zod'
import { SUPERSONIC_OTA_PUBLIC_KEY } from './updater-public-key'

export const GITHUB_REPO = 'supersonic-hq/supersonic-cli'
export const GITHUB_RELEASES_LATEST_URL = `https://github.com/${GITHUB_REPO}/releases/latest`
export const GITHUB_RELEASES_DOWNLOAD_BASE = `https://github.com/${GITHUB_REPO}/releases/download`
export const NPM_PACKAGE_NAME = '@supersonic-hq/cli'
export const BINARY_NAME = 'supersonic'

export const UPDATE_CHECK_TIMEOUT_MS = 2_500
export const UPDATE_DOWNLOAD_TIMEOUT_MS = 60_000
export const STANDALONE_VERIFY_ARGS = ['--version'] as const
export const CLI_OTA_BUSY_CODE = 'CLI_OTA_BUSY'
export const CLI_OTA_BUSY_MESSAGE = 'An update is being installed. Please retry this command.'

export const InstallChannelSchema = z.enum([
  'standalone',
  'npm',
  'bun',
  'pnpm',
  'dev',
  'ephemeral',
  'unknown',
]) satisfies z.ZodType<CliOtaInstallChannel>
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

export type CliOtaCheckResult = CliOtaUpdateResult
export type CliAutoUpdateOptions = CliOtaAutoUpdateOptions
export type CliAutoUpdateResult = CliOtaAutoUpdateResult
export type CliAutoUpdateImpl = (
  options: CliOtaAutoUpdateOptions,
) => Promise<CliOtaAutoUpdateResult>

export { autoUpdate as defaultCliAutoUpdate }

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function getErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

export function isCliOtaBusyError(err: unknown): boolean {
  return getErrorCode(err) === CLI_OTA_BUSY_CODE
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

export function isBinaryDirWritable(binaryPath: string): boolean {
  const parentDir = dirname(safeRealpath(resolve(binaryPath)))
  try {
    accessSync(parentDir, fsConstants.W_OK | fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export function formatUnwritableBinaryHint(
  binaryPath: string,
  latestVersion?: string,
  asset?: string,
): string {
  const targetPath = safeRealpath(resolve(binaryPath))
  const binDir = dirname(targetPath)
  if (latestVersion && asset) {
    const assetUrl = `${GITHUB_RELEASES_DOWNLOAD_BASE}/v${latestVersion}/${asset}`
    return `Cannot write to ${binDir}. Update manually with elevated permissions (e.g. curl -fsSL ${assetUrl} -o /tmp/${asset} && sudo install -m 755 /tmp/${asset} ${targetPath}) or move supersonic to ~/.local/bin.`
  }
  return `Cannot write to ${binDir}. Update manually with elevated permissions (sudo) or move supersonic to ~/.local/bin.`
}

export function formatOtaTempExistsHint(tempPath: string): string {
  return `Found leftover OTA staging file ${tempPath} from an interrupted update. Inspect and remove it manually (rm ${tempPath}) before retrying "supersonic update".`
}

export function formatUnsupportedStandaloneHint(platform: string, arch: string): string {
  return `No prebuilt standalone binary is published for ${platform}/${arch}. Install via npm/bun: npm install -g ${NPM_PACKAGE_NAME}@latest`
}

export function formatWindowsStandaloneHint(latestVersion?: string, asset?: string): string {
  if (latestVersion && asset) {
    const assetUrl = `${GITHUB_RELEASES_DOWNLOAD_BASE}/v${latestVersion}/${asset}`
    return `Windows standalone binaries cannot be replaced in place while running. Download ${asset} manually from ${assetUrl} and replace supersonic.exe.`
  }
  return `Windows standalone binaries cannot be replaced in place while running. Download the latest release from https://github.com/${GITHUB_REPO}/releases/latest and replace supersonic.exe.`
}

export interface CheckCliUpdateOptions {
  channel: InstallChannel
  currentVersion: string
  platform?: NodeJS.Platform
  arch?: string
  fetchImpl?: FetchLike
  timeoutMs?: number
}

export async function checkCliUpdate(options: CheckCliUpdateOptions): Promise<CliOtaCheckResult> {
  return await checkUpdate({
    repo: GITHUB_REPO,
    packageName: NPM_PACKAGE_NAME,
    binaryName: BINARY_NAME,
    currentVersion: options.currentVersion,
    channel: options.channel,
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.arch !== undefined ? { arch: options.arch } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  })
}

export interface ApplyStandaloneCliUpdateOptions {
  binaryPath: string
  currentVersion: string
  platform?: NodeJS.Platform
  arch?: string
  fetchImpl?: FetchLike
  checkTimeoutMs?: number
  downloadTimeoutMs?: number
  knownLatestVersion?: string
  knownAsset?: string
  verifyArgs?: readonly string[] | false
  publicKey?: string | undefined
}

export type ApplyStandaloneCliUpdateResult =
  | { status: 'updated'; binaryPath: string; latestVersion: string; asset: string }
  | { status: 'current'; latestVersion: string }
  | {
      status: 'unwritable'
      binaryPath: string
      latestVersion?: string
      asset?: string
      hint: string
    }
  | {
      status: 'ota_temp_exists'
      binaryPath: string
      tempPath: string
      latestVersion?: string
      asset?: string
      hint: string
    }
  | {
      status: 'manual'
      latestVersion?: string
      asset?: string
      hint: string
    }
  | {
      status: 'unsupported_platform'
      platform: string
      arch: string
      hint: string
    }

function isSupportedPosixStandalone(platform: string, arch: string): boolean {
  return (platform === 'darwin' || platform === 'linux') && (arch === 'arm64' || arch === 'x64')
}

export async function applyStandaloneCliUpdate(
  options: ApplyStandaloneCliUpdateOptions,
): Promise<ApplyStandaloneCliUpdateResult> {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch

  if (platform === 'win32') {
    if (arch !== 'x64') {
      return {
        status: 'unsupported_platform',
        platform,
        arch,
        hint: formatUnsupportedStandaloneHint(platform, arch),
      }
    }
    const check = await checkCliUpdate({
      channel: 'standalone',
      currentVersion: options.currentVersion,
      platform,
      arch,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.checkTimeoutMs !== undefined ? { timeoutMs: options.checkTimeoutMs } : {}),
    })
    if (check.status === 'current' && check.latestVersion) {
      return { status: 'current', latestVersion: check.latestVersion }
    }
    return {
      status: 'manual',
      ...(check.latestVersion ? { latestVersion: check.latestVersion } : {}),
      ...(check.asset ? { asset: check.asset } : {}),
      hint: formatWindowsStandaloneHint(check.latestVersion, check.asset),
    }
  }

  if (!isSupportedPosixStandalone(platform, arch)) {
    return {
      status: 'unsupported_platform',
      platform,
      arch,
      hint: formatUnsupportedStandaloneHint(platform, arch),
    }
  }

  const targetPath = safeRealpath(resolve(options.binaryPath))

  if (!isBinaryDirWritable(targetPath)) {
    let latestVersion = options.knownLatestVersion
    let asset = options.knownAsset
    if (!latestVersion) {
      const check = await checkCliUpdate({
        channel: 'standalone',
        currentVersion: options.currentVersion,
        platform,
        arch,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.checkTimeoutMs !== undefined ? { timeoutMs: options.checkTimeoutMs } : {}),
      })
      if (check.status === 'current' && check.latestVersion) {
        return { status: 'current', latestVersion: check.latestVersion }
      }
      if (check.status === 'skipped') {
        return {
          status: 'unsupported_platform',
          platform,
          arch,
          hint: formatUnsupportedStandaloneHint(platform, arch),
        }
      }
      latestVersion = check.latestVersion
      asset = check.asset
    }
    return {
      status: 'unwritable',
      binaryPath: targetPath,
      ...(latestVersion ? { latestVersion } : {}),
      ...(asset ? { asset } : {}),
      hint: formatUnwritableBinaryHint(targetPath, latestVersion, asset),
    }
  }

  const effectivePublicKey = 'publicKey' in options ? options.publicKey : SUPERSONIC_OTA_PUBLIC_KEY
  const effectiveVerifyArgs =
    options.verifyArgs === false ? undefined : (options.verifyArgs ?? STANDALONE_VERIFY_ARGS)

  try {
    const result = await applyUpdate({
      repo: GITHUB_REPO,
      packageName: NPM_PACKAGE_NAME,
      binaryName: BINARY_NAME,
      currentVersion: options.currentVersion,
      channel: 'standalone',
      binaryPath: targetPath,
      platform,
      arch,
      canApply: () => true,
      ...(effectiveVerifyArgs ? { verifyArgs: [...effectiveVerifyArgs] } : {}),
      ...(effectivePublicKey ? { publicKey: effectivePublicKey } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.downloadTimeoutMs !== undefined ? { timeoutMs: options.downloadTimeoutMs } : {}),
    })

    if (result.status === 'updated' && result.latestVersion) {
      return {
        status: 'updated',
        binaryPath: targetPath,
        latestVersion: result.latestVersion,
        asset: result.asset ?? `${BINARY_NAME}-${platform}-${arch}`,
      }
    }
    if (result.status === 'current' && result.latestVersion) {
      return {
        status: 'current',
        latestVersion: result.latestVersion,
      }
    }
    if (result.status === 'skipped') {
      return {
        status: 'unsupported_platform',
        platform,
        arch,
        hint: formatUnsupportedStandaloneHint(platform, arch),
      }
    }
    return {
      status: 'manual',
      ...(result.latestVersion ? { latestVersion: result.latestVersion } : {}),
      ...(result.asset ? { asset: result.asset } : {}),
      hint:
        result.reason ?? formatUnwritableBinaryHint(targetPath, result.latestVersion, result.asset),
    }
  } catch (err) {
    const code = getErrorCode(err)
    if (code === 'EEXIST') {
      // Honor cli-ota's safety contract: never auto-delete an existing <binaryPath>.ota.tmp
      const tempPath = `${targetPath}.ota.tmp`
      let latestVersion = options.knownLatestVersion
      let asset = options.knownAsset
      if (!latestVersion) {
        try {
          const check = await checkCliUpdate({
            channel: 'standalone',
            currentVersion: options.currentVersion,
            platform,
            arch,
            ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
            ...(options.checkTimeoutMs !== undefined ? { timeoutMs: options.checkTimeoutMs } : {}),
          })
          latestVersion = check.latestVersion
          asset = check.asset
        } catch {
          // Best-effort version lookup on EEXIST
        }
      }
      return {
        status: 'ota_temp_exists',
        binaryPath: targetPath,
        tempPath,
        ...(latestVersion ? { latestVersion } : {}),
        ...(asset ? { asset } : {}),
        hint: formatOtaTempExistsHint(tempPath),
      }
    }
    if (code === 'EACCES' || code === 'EROFS' || code === 'EPERM') {
      let latestVersion = options.knownLatestVersion
      let asset = options.knownAsset
      if (!latestVersion) {
        try {
          const check = await checkCliUpdate({
            channel: 'standalone',
            currentVersion: options.currentVersion,
            platform,
            arch,
            ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
            ...(options.checkTimeoutMs !== undefined ? { timeoutMs: options.checkTimeoutMs } : {}),
          })
          latestVersion = check.latestVersion
          asset = check.asset
        } catch {
          // Best-effort version lookup on permission/read-only error
        }
      }
      return {
        status: 'unwritable',
        binaryPath: targetPath,
        ...(latestVersion ? { latestVersion } : {}),
        ...(asset ? { asset } : {}),
        hint: formatUnwritableBinaryHint(targetPath, latestVersion, asset),
      }
    }
    throw err
  }
}

export interface PackageManagerUpgradeSpec {
  bin: string
  args: readonly string[]
  displayCommand: string
}

export function getPackageManagerUpgradeSpec(
  pm: PackageManager,
  version: string = 'latest',
): PackageManagerUpgradeSpec {
  const pkgSpec = `${NPM_PACKAGE_NAME}@${version}`
  if (pm === 'bun') {
    return {
      bin: 'bun',
      args: ['add', '-g', pkgSpec],
      displayCommand: `bun add -g ${pkgSpec}`,
    }
  }
  if (pm === 'pnpm') {
    return {
      bin: 'pnpm',
      args: ['add', '-g', pkgSpec],
      displayCommand: `pnpm add -g ${pkgSpec}`,
    }
  }
  return {
    bin: 'npm',
    args: ['install', '-g', pkgSpec],
    displayCommand: `npm install -g ${pkgSpec}`,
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
    execFile(
      bin,
      [...args],
      { encoding: 'utf8', shell: false, timeout: UPDATE_DOWNLOAD_TIMEOUT_MS },
      (err, stdout, stderr) => {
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
      },
    )
  })
}

export async function runPinnedPackageManagerCommand(
  command: readonly string[],
  runCommand: PackageManagerCommandRunner = defaultPackageManagerCommandRunner,
): Promise<{
  ok: boolean
  spec: PackageManagerUpgradeSpec
  exitCode: number
  stdout: string
  stderr: string
  notFound?: boolean
}> {
  const [bin, ...args] = command
  if (!bin) {
    throw new Error('Cannot execute empty package manager upgrade command')
  }
  const spec: PackageManagerUpgradeSpec = {
    bin,
    args,
    displayCommand: command.join(' '),
  }
  const result = await runCommand(spec.bin, spec.args)
  return {
    ok: result.ok,
    spec,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    ...(result.notFound !== undefined ? { notFound: result.notFound } : {}),
  }
}

export async function upgradeViaPackageManager(
  pm: PackageManager,
  runCommand: PackageManagerCommandRunner = defaultPackageManagerCommandRunner,
  version: string = 'latest',
): Promise<{
  ok: boolean
  spec: PackageManagerUpgradeSpec
  exitCode: number
  stdout: string
  stderr: string
  notFound?: boolean
}> {
  const spec = getPackageManagerUpgradeSpec(pm, version)
  return await runPinnedPackageManagerCommand([spec.bin, ...spec.args], runCommand)
}
