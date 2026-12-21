import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { z } from 'zod'

export const VERSION_MANIFEST_PATHS = [
  'packages/cli/package.json',
  'packages/core/package.json',
  'plugins/orca/orca-plugin.json',
  'plugins/orca/package.json',
  'plugins/herdr/package.json',
  'plugins/rex/package.json',
] as const

export const RELEASABLE_EXACT_PATHS = new Set<string>([
  'tools/build-cli-package.ts',
  'package.json',
  'bun.lock',
])

export const RELEASABLE_PREFIXES = ['packages/', 'plugins/'] as const

export const NPM_PACKAGE_NAME = '@supersonic-hq/cli'

const STRICT_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/
const RELEASE_COMMIT_SUBJECT_RE = /^chore\(release\):\s*v?\d+\.\d+\.\d+\b/i
const SKIP_CI_RE = /\[(?:skip ci|ci skip)\]/i
const BREAKING_SUBJECT_RE = /^[a-zA-Z][a-zA-Z0-9_-]*(?:\([^)]+\))?!:/
const BREAKING_FOOTER_RE = /^BREAKING[ -]CHANGE:/m
const FEAT_SUBJECT_RE = /^feat(?:\([^)]+\))?:/i
const TOP_LEVEL_VERSION_LINE_RE = /^(\s*"version"\s*:\s*)"([^"]+)"/m

const ManifestVersionSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/, 'Manifest version must be strict X.Y.Z semver'),
})

export interface Semver {
  readonly major: number
  readonly minor: number
  readonly patch: number
}

export type BumpLevel = 'major' | 'minor' | 'patch'

export type ReleaseSkipReason =
  | 'release_commit'
  | 'no_releasable_changes'
  | 'tag_already_exists'
  | 'npm_version_already_published'

export type ReleasePlan =
  | {
      readonly shouldRelease: false
      readonly reason: ReleaseSkipReason
      readonly latestTag: string | null
      readonly currentVersion: string
      readonly candidateVersion?: string
      readonly candidateTag?: string
      readonly bumpLevel?: BumpLevel
      readonly releasableFiles: readonly string[]
    }
  | {
      readonly shouldRelease: true
      readonly latestTag: string | null
      readonly currentVersion: string
      readonly nextVersion: string
      readonly nextTag: string
      readonly bumpLevel: BumpLevel
      readonly releasableFiles: readonly string[]
    }

export interface PlanReleaseInput {
  readonly headCommitMessage: string
  readonly latestTag: string | null
  readonly currentPackageVersion: string
  readonly changedFiles: readonly string[]
  readonly commits: readonly string[]
  readonly existingTags: readonly string[]
  readonly isNpmVersionPublished?: (version: string) => boolean
}

export function parseSemver(raw: string): Semver {
  const match = STRICT_SEMVER_RE.exec(raw.trim())
  if (!match) {
    throw new Error(`Invalid strict semver string: "${raw}"`)
  }
  const major = Number.parseInt(match[1] ?? '', 10)
  const minor = Number.parseInt(match[2] ?? '', 10)
  const patch = Number.parseInt(match[3] ?? '', 10)
  return { major, minor, patch }
}

export function formatSemver(version: Semver): string {
  return `${String(version.major)}.${String(version.minor)}.${String(version.patch)}`
}

export function compareSemver(left: Semver | string, right: Semver | string): -1 | 0 | 1 {
  const a = typeof left === 'string' ? parseSemver(left) : left
  const b = typeof right === 'string' ? parseSemver(right) : right
  if (a.major !== b.major) return a.major > b.major ? 1 : -1
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1
  return 0
}

export function bumpSemver(base: Semver | string, level: BumpLevel): string {
  const parsed = typeof base === 'string' ? parseSemver(base) : base
  if (level === 'major') {
    return formatSemver({ major: parsed.major + 1, minor: 0, patch: 0 })
  }
  if (level === 'minor') {
    return formatSemver({ major: parsed.major, minor: parsed.minor + 1, patch: 0 })
  }
  return formatSemver({ major: parsed.major, minor: parsed.minor, patch: parsed.patch + 1 })
}

export function isReleaseCommit(commitMessage: string): boolean {
  const trimmed = commitMessage.trim()
  if (trimmed.length === 0) {
    return false
  }
  const subject = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? ''
  if (RELEASE_COMMIT_SUBJECT_RE.test(subject)) {
    return true
  }
  return SKIP_CI_RE.test(trimmed)
}

export function normalizeRepoPath(filePath: string): string {
  return filePath
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\.\/+/, '')
}

export function isReleasablePath(filePath: string): boolean {
  const normalized = normalizeRepoPath(filePath)
  if (normalized.length === 0) {
    return false
  }
  if (RELEASABLE_EXACT_PATHS.has(normalized)) {
    return true
  }
  return RELEASABLE_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

export function getReleasableFiles(changedFiles: readonly string[]): string[] {
  return changedFiles
    .map((filePath) => normalizeRepoPath(filePath))
    .filter((filePath) => isReleasablePath(filePath))
}

export function determineCommitBumpLevel(commitMessage: string): BumpLevel {
  const trimmed = commitMessage.trim()
  const subject = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? ''
  if (BREAKING_SUBJECT_RE.test(subject) || BREAKING_FOOTER_RE.test(trimmed)) {
    return 'major'
  }
  if (FEAT_SUBJECT_RE.test(subject)) {
    return 'minor'
  }
  return 'patch'
}

export function determineBumpLevel(commits: readonly string[]): BumpLevel {
  let highest: BumpLevel = 'patch'
  for (const commit of commits) {
    if (isReleaseCommit(commit)) {
      continue
    }
    const level = determineCommitBumpLevel(commit)
    if (level === 'major') {
      return 'major'
    }
    if (level === 'minor') {
      highest = 'minor'
    }
  }
  return highest
}

export function planRelease(input: PlanReleaseInput): ReleasePlan {
  const currentVersion = formatSemver(parseSemver(input.currentPackageVersion))
  const releasableFiles = getReleasableFiles(input.changedFiles)

  if (isReleaseCommit(input.headCommitMessage)) {
    return {
      shouldRelease: false,
      reason: 'release_commit',
      latestTag: input.latestTag,
      currentVersion,
      releasableFiles,
    }
  }

  if (releasableFiles.length === 0) {
    return {
      shouldRelease: false,
      reason: 'no_releasable_changes',
      latestTag: input.latestTag,
      currentVersion,
      releasableFiles,
    }
  }

  const bumpLevel = determineBumpLevel(input.commits)
  const candidateVersion =
    input.latestTag !== null
      ? (() => {
          const bumpedFromTag = bumpSemver(input.latestTag, bumpLevel)
          return compareSemver(bumpedFromTag, currentVersion) >= 0 ? bumpedFromTag : currentVersion
        })()
      : currentVersion
  const candidateTag = `v${candidateVersion}`

  const existingTagSet = new Set(input.existingTags.map((tag) => tag.trim()))
  if (existingTagSet.has(candidateTag)) {
    return {
      shouldRelease: false,
      reason: 'tag_already_exists',
      latestTag: input.latestTag,
      currentVersion,
      candidateVersion,
      candidateTag,
      bumpLevel,
      releasableFiles,
    }
  }

  if (input.isNpmVersionPublished?.(candidateVersion) === true) {
    return {
      shouldRelease: false,
      reason: 'npm_version_already_published',
      latestTag: input.latestTag,
      currentVersion,
      candidateVersion,
      candidateTag,
      bumpLevel,
      releasableFiles,
    }
  }

  return {
    shouldRelease: true,
    latestTag: input.latestTag,
    currentVersion,
    nextVersion: candidateVersion,
    nextTag: candidateTag,
    bumpLevel,
    releasableFiles,
  }
}

export function readManifestVersion(repoRoot: string, relativePath: string): string {
  const absPath = join(repoRoot, relativePath)
  if (!existsSync(absPath)) {
    throw new Error(`Missing version manifest: ${relativePath}`)
  }
  const parsed: unknown = JSON.parse(readFileSync(absPath, 'utf8'))
  return ManifestVersionSchema.parse(parsed).version
}

export function checkManifestVersions(
  repoRoot: string,
  manifestPaths: readonly string[] = VERSION_MANIFEST_PATHS,
): { readonly aligned: boolean; readonly versions: Record<string, string> } {
  const versions: Record<string, string> = {}
  const distinct = new Set<string>()
  for (const relativePath of manifestPaths) {
    const version = readManifestVersion(repoRoot, relativePath)
    versions[relativePath] = version
    distinct.add(version)
  }
  return { aligned: distinct.size === 1, versions }
}

export function syncManifestVersions(
  repoRoot: string,
  targetVersionRaw: string,
  manifestPaths: readonly string[] = VERSION_MANIFEST_PATHS,
): { readonly version: string; readonly updatedFiles: string[] } {
  const targetVersion = formatSemver(parseSemver(targetVersionRaw))
  const updatedFiles: string[] = []

  for (const relativePath of manifestPaths) {
    const absPath = join(repoRoot, relativePath)
    const currentVersion = readManifestVersion(repoRoot, relativePath)
    if (currentVersion === targetVersion) {
      continue
    }

    const raw = readFileSync(absPath, 'utf8')
    if (!TOP_LEVEL_VERSION_LINE_RE.test(raw)) {
      throw new Error(`Unable to locate top-level "version" field in ${relativePath}`)
    }
    const updated = raw.replace(TOP_LEVEL_VERSION_LINE_RE, `$1"${targetVersion}"`)
    const reparsed = ManifestVersionSchema.parse(JSON.parse(updated))
    if (reparsed.version !== targetVersion) {
      throw new Error(
        `Failed to update "version" in ${relativePath}: expected ${targetVersion}, got ${reparsed.version}`,
      )
    }
    writeFileSync(absPath, updated, 'utf8')
    updatedFiles.push(relativePath)
  }

  return { version: targetVersion, updatedFiles }
}

function runGit(repoRoot: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

export function findLatestSemverTag(tags: readonly string[]): string | null {
  const valid = tags
    .map((tag) => tag.trim())
    .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag))
    .toSorted((a, b) => compareSemver(b, a))
  return valid[0] ?? null
}

export function isNpmVersionPublished(
  version: string,
  packageName: string = NPM_PACKAGE_NAME,
): boolean {
  const spec = `${packageName}@${version}`
  const result = spawnSync('npm', ['view', spec, 'version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error) {
    throw new Error(`Failed to run npm view ${spec}: ${result.error.message}`)
  }
  if (result.status === 0) {
    return result.stdout.trim() === version
  }
  const combined = `${result.stdout}\n${result.stderr}`
  if (/E404|404 Not Found|No match found for version/i.test(combined)) {
    return false
  }
  throw new Error(
    `npm view ${spec} failed with exit code ${String(result.status)}: ${combined.trim()}`,
  )
}

export function collectGitReleaseInput(
  repoRoot: string,
  options: { readonly checkNpm?: boolean } = {},
): PlanReleaseInput {
  const headCommitMessage = runGit(repoRoot, ['log', '-1', '--format=%B'])
  const mergedTags = runGit(repoRoot, ['tag', '--merged', 'HEAD', '--list', 'v*'])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const latestTag = findLatestSemverTag(mergedTags)

  const existingTags = runGit(repoRoot, ['tag', '--list', 'v*'])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

  const changedFiles = (
    latestTag !== null
      ? runGit(repoRoot, ['diff', '--name-only', `${latestTag}..HEAD`])
      : runGit(repoRoot, ['ls-files'])
  )
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

  const commits =
    latestTag !== null
      ? runGit(repoRoot, ['log', '--format=%B%x1e', `${latestTag}..HEAD`])
          .split('\u001e')
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0)
      : [headCommitMessage.trim()].filter((entry) => entry.length > 0)

  const currentPackageVersion = readManifestVersion(repoRoot, 'packages/cli/package.json')

  return {
    headCommitMessage,
    latestTag,
    currentPackageVersion,
    changedFiles,
    commits,
    existingTags,
    ...(options.checkNpm === true
      ? { isNpmVersionPublished: (version: string) => isNpmVersionPublished(version) }
      : {}),
  }
}

function defaultRepoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..')
}

export function runReleaseVersionCli(argv: readonly string[], repoRoot: string): number {
  const [command, ...rest] = argv
  if (command === 'plan') {
    const asJson = rest.includes('--json')
    const skipNpmCheck = rest.includes('--skip-npm-check')
    const plan = planRelease(collectGitReleaseInput(repoRoot, { checkNpm: !skipNpmCheck }))
    if (asJson) {
      console.log(JSON.stringify(plan))
    } else if (plan.shouldRelease) {
      console.log(
        `Release ${plan.nextTag} (${plan.bumpLevel} bump from ${plan.latestTag ?? 'untagged'}, current=${plan.currentVersion}, releasableFiles=${String(plan.releasableFiles.length)})`,
      )
    } else {
      console.log(`Skip release: ${plan.reason} (latestTag=${plan.latestTag ?? 'none'})`)
    }
    return 0
  }

  if (command === 'sync') {
    const versionArg = rest[0]
    if (!versionArg) {
      console.error('Usage: bun run tools/release-version.ts sync <version>')
      return 1
    }
    const result = syncManifestVersions(repoRoot, versionArg)
    console.log(
      `Synced version ${result.version} (${String(result.updatedFiles.length)} updated: ${result.updatedFiles.join(', ') || 'none'})`,
    )
    return 0
  }

  if (command === 'check') {
    const status = checkManifestVersions(repoRoot)
    if (!status.aligned) {
      console.error('Version mismatch across manifests:')
      for (const [filePath, version] of Object.entries(status.versions)) {
        console.error(`  ${filePath}: ${version}`)
      }
      return 1
    }
    const version = Object.values(status.versions)[0] ?? ''
    console.log(
      `All ${String(VERSION_MANIFEST_PATHS.length)} manifests are aligned at version ${version}.`,
    )
    return 0
  }

  console.error('Usage: bun run tools/release-version.ts <plan|sync <version>|check>')
  return 1
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1]
  if (!entry) {
    return false
  }
  return import.meta.url === pathToFileURL(resolve(entry)).href
}

if (isExecutedDirectly()) {
  process.exitCode = runReleaseVersionCli(process.argv.slice(2), defaultRepoRoot())
}
