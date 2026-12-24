import { execFile, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { findWorkspaceRoot, SUPERSONIC_VERSION } from './config'

export const OFFICIAL_SKILLS_SOURCE = 'supersonic-hq/supersonic-agent-skills'
export const SKILLS_UPSTREAM_COMMIT_URL = `https://api.github.com/repos/${OFFICIAL_SKILLS_SOURCE}/commits/HEAD`
export const PROJECT_SKILLS_LOCK_FILENAME = 'skills-lock.json'
export const GLOBAL_SKILLS_LOCK_FILENAME = '.skill-lock.json'
export const SKILLS_CHECK_TIMEOUT_MS = 2_500

export const SkillScopeSchema = z.enum(['project', 'global'])
export type SkillScope = z.infer<typeof SkillScopeSchema>

export const SkillsUpdateActionSchema = z.enum([
  'up_to_date',
  'check_only',
  'dry_run',
  'updated',
  'not_installed',
  'manual_required',
  'failed',
])
export type SkillsUpdateAction = z.infer<typeof SkillsUpdateActionSchema>

export const SkillsUpdateCommandJsonSchema = z.object({
  source: z.string(),
  scope: SkillScopeSchema,
  action: SkillsUpdateActionSchema,
  updated: z.boolean(),
  update_available: z.boolean(),
  installed: z.boolean(),
  skills: z.array(z.string()),
  installed_commit: z.string().nullable(),
  upstream_commit: z.string().nullable(),
  lock_path: z.string().nullable(),
  command: z.array(z.string()).nullable(),
  fallback_command: z.string(),
  hint: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
})
export type SkillsUpdateCommandJson = z.infer<typeof SkillsUpdateCommandJsonSchema>

export const GlobalSkillsRefreshSummarySchema = z.object({
  installed: z.boolean(),
  action: SkillsUpdateActionSchema,
  updated: z.boolean(),
  update_available: z.boolean(),
  skills: z.array(z.string()),
  installed_commit: z.string().nullable(),
  upstream_commit: z.string().nullable(),
  fallback_command: z.string().nullable().optional(),
  hint: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
})
export type GlobalSkillsRefreshSummary = z.infer<typeof GlobalSkillsRefreshSummarySchema>

export interface InstalledSkillEntry {
  name: string
  commit: string | null
  source: string
  skillPath?: string
}

export interface SkillScopeInstallation {
  scope: SkillScope
  installed: boolean
  rootDir: string | null
  lockPath: string | null
  skillsDir: string | null
  skills: readonly InstalledSkillEntry[]
  commits: readonly string[]
  untrackedSkills: readonly string[]
}

export interface InstalledSkillsSnapshot {
  project: SkillScopeInstallation
  global: SkillScopeInstallation
}

export interface SkillDriftScopeStatus {
  scope: SkillScope
  installed: boolean
  root_dir: string | null
  lock_path: string | null
  skills: string[]
  installed_commit: string | null
  installed_commits: string[]
  upstream_commit: string | null
  outdated: boolean
  drifted_skills: string[]
}

export interface SkillDriftReport {
  source: string
  upstream_commit: string | null
  project: SkillDriftScopeStatus
  global: SkillDriftScopeStatus
  any_outdated: boolean
  error?: string | null
}

export interface PassiveSkillDriftNotice {
  projectOutdated: boolean
  globalOutdated: boolean
  upstreamCommit: string
  projectCommit: string | null
  globalCommit: string | null
}

export interface SkillsCliRunner {
  bin: 'skills' | 'bunx' | 'npx'
  prefixArgs: readonly string[]
}

export interface SkillsCommandResult {
  ok: boolean
  exitCode: number
  stdout: string
  stderr: string
  notFound?: boolean
}

export type SkillsCommandRunner = (
  bin: string,
  args: readonly string[],
  options?: { cwd?: string },
) => Promise<SkillsCommandResult>

export type SkillsBinaryChecker = (binary: string) => boolean

export type SkillsFetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>

const SHA40_RE = /^[0-9a-f]{40}$/i
const SUPERSONIC_SKILL_DIR_RE = /^supersonic(?:$|-)/i

const LockSkillEntrySchema = z
  .object({
    source: z.string().optional(),
    sourceUrl: z.string().optional(),
    commit: z.string().optional(),
    skillPath: z.string().optional(),
  })
  .passthrough()

const LockFileRootSchema = z
  .object({
    skills: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough()

const GitHubCommitResponseSchema = z.object({
  sha: z.string().min(1),
})

export function normalizeSkillsSource(rawSource?: string, rawSourceUrl?: string): string | null {
  const candidates = [rawSource, rawSourceUrl]
  for (const candidate of candidates) {
    if (!candidate) {
      continue
    }
    const trimmed = candidate.trim()
    if (!trimmed) {
      continue
    }
    const githubUrlMatch =
      /^https?:\/\/github\.com\/([^/\s]+\/[^/\s#?]+?)(?:\.git)?(?:\/.*)?$/i.exec(trimmed)
    if (githubUrlMatch) {
      return githubUrlMatch[1]!.toLowerCase()
    }
    const sshMatch = /^git@github\.com:([^/\s]+\/[^/\s]+?)(?:\.git)?$/i.exec(trimmed)
    if (sshMatch) {
      return sshMatch[1]!.toLowerCase()
    }
    if (/^[^/\s]+\/[^/\s]+$/.test(trimmed)) {
      return trimmed.replace(/\.git$/i, '').toLowerCase()
    }
  }
  return null
}

export function normalizeCommitSha(raw: string | undefined | null): string | null {
  if (!raw) {
    return null
  }
  const trimmed = raw.trim().toLowerCase()
  return SHA40_RE.test(trimmed) ? trimmed : null
}

export function shortCommitSha(sha: string | null | undefined): string {
  if (!sha) {
    return 'unknown'
  }
  return sha.slice(0, 7)
}

export function parseSkillsLockEntries(
  content: string,
  sourceFilter: string = OFFICIAL_SKILLS_SOURCE,
): InstalledSkillEntry[] {
  const targetSource = normalizeSkillsSource(sourceFilter) ?? sourceFilter.toLowerCase()
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(content) as unknown
  } catch {
    return []
  }

  const root = LockFileRootSchema.safeParse(parsedJson)
  if (!root.success || !root.data.skills) {
    return []
  }

  const entries: InstalledSkillEntry[] = []
  for (const [skillName, rawEntry] of Object.entries(root.data.skills)) {
    const parsedEntry = LockSkillEntrySchema.safeParse(rawEntry)
    if (!parsedEntry.success) {
      continue
    }
    const normalized = normalizeSkillsSource(parsedEntry.data.source, parsedEntry.data.sourceUrl)
    if (normalized !== targetSource) {
      continue
    }
    const commit = normalizeCommitSha(parsedEntry.data.commit)
    entries.push({
      name: skillName,
      commit,
      source: sourceFilter,
      ...(parsedEntry.data.skillPath ? { skillPath: parsedEntry.data.skillPath } : {}),
    })
  }

  entries.sort((a, b) => a.name.localeCompare(b.name))
  return entries
}

export function findProjectSkillsLockPath(cwd: string): string | null {
  let current = resolve(cwd)
  while (true) {
    const candidate = join(current, PROJECT_SKILLS_LOCK_FILENAME)
    if (existsSync(candidate)) {
      return candidate
    }
    if (existsSync(join(current, '.git'))) {
      return null
    }
    const parent = dirname(current)
    if (parent === current) {
      return null
    }
    current = parent
  }
}

function listSupersonicSkillDirs(skillsDir: string): string[] {
  if (!existsSync(skillsDir)) {
    return []
  }
  let entries: string[]
  try {
    entries = readdirSync(skillsDir)
  } catch {
    return []
  }
  const found: string[] = []
  for (const name of entries) {
    if (!SUPERSONIC_SKILL_DIR_RE.test(name)) {
      continue
    }
    const fullPath = join(skillsDir, name)
    try {
      if (statSync(fullPath).isDirectory()) {
        found.push(name)
      }
    } catch {
      // Ignore broken symlinks or unreadable entries
    }
  }
  found.sort((a, b) => a.localeCompare(b))
  return found
}

export function detectInstalledSkills(options: {
  cwd: string
  homeDir?: string
  source?: string
}): InstalledSkillsSnapshot {
  const source = options.source ?? OFFICIAL_SKILLS_SOURCE
  const home = options.homeDir ?? homedir()

  // Global scope (read-only)
  const globalAgentsDir = join(home, '.agents')
  const globalLockCandidate = join(globalAgentsDir, GLOBAL_SKILLS_LOCK_FILENAME)
  const globalLockPath = existsSync(globalLockCandidate) ? globalLockCandidate : null
  const globalSkillsDirCandidate = join(globalAgentsDir, 'skills')
  const globalSkillsDir = existsSync(globalSkillsDirCandidate) ? globalSkillsDirCandidate : null
  const globalEntries = globalLockPath
    ? (() => {
        try {
          return parseSkillsLockEntries(readFileSync(globalLockPath, 'utf8'), source)
        } catch {
          return []
        }
      })()
    : []
  const globalLockedNames = new Set(globalEntries.map((entry) => entry.name))
  const globalUntracked = globalSkillsDir
    ? listSupersonicSkillDirs(globalSkillsDir).filter((name) => !globalLockedNames.has(name))
    : []
  const globalCommits = [
    ...new Set(
      globalEntries
        .map((entry) => entry.commit)
        .filter((commit): commit is string => commit !== null),
    ),
  ]

  // Project scope (read-only)
  const projectLockPath = findProjectSkillsLockPath(options.cwd)
  const projectRoot = projectLockPath ? dirname(projectLockPath) : findWorkspaceRoot(options.cwd)
  const projectSkillsDirCandidate = join(projectRoot, '.agents', 'skills')
  const isGlobalSkillsDir = resolve(projectSkillsDirCandidate) === resolve(globalSkillsDirCandidate)
  const projectSkillsDir =
    !isGlobalSkillsDir && existsSync(projectSkillsDirCandidate) ? projectSkillsDirCandidate : null
  const projectEntries = projectLockPath
    ? (() => {
        try {
          return parseSkillsLockEntries(readFileSync(projectLockPath, 'utf8'), source)
        } catch {
          return []
        }
      })()
    : []
  const projectLockedNames = new Set(projectEntries.map((entry) => entry.name))
  const projectUntracked = projectSkillsDir
    ? listSupersonicSkillDirs(projectSkillsDir).filter((name) => !projectLockedNames.has(name))
    : []
  const projectCommits = [
    ...new Set(
      projectEntries
        .map((entry) => entry.commit)
        .filter((commit): commit is string => commit !== null),
    ),
  ]

  return {
    project: {
      scope: 'project',
      installed: projectEntries.length > 0 || projectUntracked.length > 0,
      rootDir: projectLockPath || projectUntracked.length > 0 ? projectRoot : null,
      lockPath: projectLockPath,
      skillsDir: projectSkillsDir,
      skills: projectEntries,
      commits: projectCommits,
      untrackedSkills: projectUntracked,
    },
    global: {
      scope: 'global',
      installed: globalEntries.length > 0 || globalUntracked.length > 0,
      rootDir: globalLockPath || globalUntracked.length > 0 ? home : null,
      lockPath: globalLockPath,
      skillsDir: globalSkillsDir,
      skills: globalEntries,
      commits: globalCommits,
      untrackedSkills: globalUntracked,
    },
  }
}

export function evaluateSkillDriftScope(
  installation: SkillScopeInstallation,
  upstreamCommit: string | null,
): SkillDriftScopeStatus {
  const normalizedUpstream = normalizeCommitSha(upstreamCommit)
  const allSkillNames = [
    ...new Set([...installation.skills.map((s) => s.name), ...installation.untrackedSkills]),
  ].toSorted((a, b) => a.localeCompare(b))

  const driftedSkills: string[] = []
  let firstDriftedCommit: string | null = null
  if (normalizedUpstream) {
    for (const entry of installation.skills) {
      if (entry.commit && entry.commit !== normalizedUpstream) {
        driftedSkills.push(entry.name)
        firstDriftedCommit ??= entry.commit
      }
    }
  }

  return {
    scope: installation.scope,
    installed: installation.installed,
    root_dir: installation.rootDir,
    lock_path: installation.lockPath,
    skills: allSkillNames,
    installed_commit: firstDriftedCommit ?? installation.commits[0] ?? null,
    installed_commits: [...installation.commits],
    upstream_commit: normalizedUpstream,
    outdated: driftedSkills.length > 0,
    drifted_skills: driftedSkills,
  }
}

function assertHttpsUrl(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid upstream skills URL: "${rawUrl}"`)
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Refusing insecure upstream skills URL (${parsed.protocol}): HTTPS is required`)
  }
  return parsed
}

export interface DiscoverLatestSkillsCommitOptions {
  fetchImpl?: SkillsFetchLike
  timeoutMs?: number
  upstreamCommitUrl?: string
}

export async function discoverLatestSkillsCommit(
  options: DiscoverLatestSkillsCommitOptions = {},
): Promise<string> {
  const url = options.upstreamCommitUrl ?? SKILLS_UPSTREAM_COMMIT_URL
  assertHttpsUrl(url)
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? SKILLS_CHECK_TIMEOUT_MS
  const signal = AbortSignal.timeout(timeoutMs)

  const response = await fetchFn(url, {
    method: 'GET',
    signal,
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': `supersonic-cli/${SUPERSONIC_VERSION}`,
    },
  })

  if (!response.ok) {
    throw new Error(
      `Failed to query upstream skills commit (${url}): HTTP ${String(response.status)}`,
    )
  }

  const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
  if (contentType.includes('application/json')) {
    const body: unknown = await response.json()
    const parsed = GitHubCommitResponseSchema.parse(body)
    const sha = normalizeCommitSha(parsed.sha)
    if (!sha) {
      throw new Error(`Upstream skills endpoint returned invalid commit SHA: "${parsed.sha}"`)
    }
    return sha
  }

  const rawText = (await response.text()).trim()
  const directSha = normalizeCommitSha(rawText)
  if (directSha) {
    return directSha
  }

  try {
    const parsedJson: unknown = JSON.parse(rawText)
    const parsed = GitHubCommitResponseSchema.parse(parsedJson)
    const sha = normalizeCommitSha(parsed.sha)
    if (sha) {
      return sha
    }
  } catch {
    // Fall through to error
  }

  throw new Error(`Upstream skills endpoint returned invalid commit payload`)
}

export interface CheckSkillDriftOptions {
  cwd: string
  homeDir?: string
  source?: string
  fetchImpl?: SkillsFetchLike
  timeoutMs?: number
  upstreamCommitUrl?: string
  cachedUpstreamCommit?: string | null
  forceFetch?: boolean
  skipNetwork?: boolean
}

export async function checkSkillDrift(options: CheckSkillDriftOptions): Promise<SkillDriftReport> {
  const source = options.source ?? OFFICIAL_SKILLS_SOURCE
  const snapshot = detectInstalledSkills({
    cwd: options.cwd,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    source,
  })

  const hasAnyLockedCommit =
    snapshot.project.commits.length > 0 || snapshot.global.commits.length > 0

  let upstreamCommit: string | null = normalizeCommitSha(options.cachedUpstreamCommit)
  let error: string | null = null

  if (!options.skipNetwork && !upstreamCommit && (hasAnyLockedCommit || options.forceFetch)) {
    try {
      upstreamCommit = await discoverLatestSkillsCommit({
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.upstreamCommitUrl ? { upstreamCommitUrl: options.upstreamCommitUrl } : {}),
      })
    } catch (err) {
      error = err instanceof Error ? err.message : String(err)
    }
  }

  const project = evaluateSkillDriftScope(snapshot.project, upstreamCommit)
  const globalScope = evaluateSkillDriftScope(snapshot.global, upstreamCommit)

  return {
    source,
    upstream_commit: upstreamCommit,
    project,
    global: globalScope,
    any_outdated: project.outdated || globalScope.outdated,
    ...(error ? { error } : {}),
  }
}

export function resolvePassiveSkillDriftNotice(params: {
  upstreamCommit?: string | null
  cwd?: string
  homeDir?: string
  source?: string
}): PassiveSkillDriftNotice | null {
  const upstream = normalizeCommitSha(params.upstreamCommit)
  if (!upstream || !params.cwd) {
    return null
  }
  const snapshot = detectInstalledSkills({
    cwd: params.cwd,
    ...(params.homeDir !== undefined ? { homeDir: params.homeDir } : {}),
    ...(params.source !== undefined ? { source: params.source } : {}),
  })
  const project = evaluateSkillDriftScope(snapshot.project, upstream)
  const globalScope = evaluateSkillDriftScope(snapshot.global, upstream)
  if (!project.outdated && !globalScope.outdated) {
    return null
  }
  return {
    projectOutdated: project.outdated,
    globalOutdated: globalScope.outdated,
    upstreamCommit: upstream,
    projectCommit: project.installed_commit,
    globalCommit: globalScope.installed_commit,
  }
}

export function formatSkillDriftNotice(notice: PassiveSkillDriftNotice): string {
  if (notice.projectOutdated) {
    return 'Supersonic skills update available — run supersonic update --skills'
  }
  return 'Supersonic global skills update available — run supersonic update --skills --global'
}

export function defaultSkillsBinaryChecker(binary: string): boolean {
  const probe = process.platform === 'win32' ? 'where' : 'which'
  const result = spawnSync(probe, [binary], { stdio: 'ignore' })
  return result.status === 0
}

export function resolveSkillsCliRunner(
  isBinaryInstalled: SkillsBinaryChecker = defaultSkillsBinaryChecker,
): SkillsCliRunner | null {
  if (isBinaryInstalled('skills')) {
    return { bin: 'skills', prefixArgs: [] }
  }
  if (isBinaryInstalled('bunx')) {
    return { bin: 'bunx', prefixArgs: ['skills'] }
  }
  if (isBinaryInstalled('npx')) {
    return { bin: 'npx', prefixArgs: ['skills'] }
  }
  return null
}

export function buildSkillsUpdateArgs(
  scope: SkillScope,
  source: string = OFFICIAL_SKILLS_SOURCE,
): string[] {
  return ['update', scope === 'project' ? '-p' : '-g', '-y', '--source', source]
}

export function buildSkillsCheckArgs(
  scope: SkillScope,
  source: string = OFFICIAL_SKILLS_SOURCE,
): string[] {
  return ['check', scope === 'project' ? '-p' : '-g', '--source', source]
}

export function formatSkillsFallbackCommand(
  scope: SkillScope,
  source: string = OFFICIAL_SKILLS_SOURCE,
): string {
  return `npx skills ${buildSkillsUpdateArgs(scope, source).join(' ')}`
}

export function formatSkillsInstallFallbackCommand(
  scope: SkillScope,
  source: string = OFFICIAL_SKILLS_SOURCE,
): string {
  return scope === 'global' ? `npx skills add ${source} -g -y` : `npx skills add ${source} -p -y`
}

export function defaultSkillsCommandRunner(
  bin: string,
  args: readonly string[],
  options?: { cwd?: string },
): Promise<SkillsCommandResult> {
  return new Promise((resolveCmd) => {
    execFile(
      bin,
      [...args],
      {
        encoding: 'utf8',
        shell: false,
        ...(options?.cwd ? { cwd: options.cwd } : {}),
      },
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

export interface RunSkillsUpdateOptions {
  scope: SkillScope
  cwd: string
  homeDir?: string
  source?: string
  checkOnly?: boolean
  dryRun?: boolean
  fetchImpl?: SkillsFetchLike
  timeoutMs?: number
  upstreamCommitUrl?: string
  isBinaryInstalled?: SkillsBinaryChecker
  runCommand?: SkillsCommandRunner
}

export interface RunSkillsUpdateOutcome {
  exitCode: number
  report: SkillsUpdateCommandJson
}

export async function executeSkillsUpdate(
  options: RunSkillsUpdateOptions,
): Promise<RunSkillsUpdateOutcome> {
  const source = options.source ?? OFFICIAL_SKILLS_SOURCE
  const fallbackCommand = formatSkillsFallbackCommand(options.scope, source)

  const drift = await checkSkillDrift({
    cwd: options.cwd,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    source,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.upstreamCommitUrl ? { upstreamCommitUrl: options.upstreamCommitUrl } : {}),
    forceFetch: Boolean(options.checkOnly),
  })

  const scopeStatus = options.scope === 'project' ? drift.project : drift.global
  const runner = resolveSkillsCliRunner(options.isBinaryInstalled)
  const updateArgs = buildSkillsUpdateArgs(options.scope, source)
  const plannedCommand = runner ? [runner.bin, ...runner.prefixArgs, ...updateArgs] : null

  if (!scopeStatus.installed) {
    const installHint = `No Supersonic skills installed in ${options.scope} scope. Install with: ${formatSkillsInstallFallbackCommand(options.scope, source)}`
    return {
      exitCode: 0,
      report: SkillsUpdateCommandJsonSchema.parse({
        source,
        scope: options.scope,
        action: 'not_installed',
        updated: false,
        update_available: false,
        installed: false,
        skills: [],
        installed_commit: null,
        upstream_commit: drift.upstream_commit,
        lock_path: scopeStatus.lock_path,
        command: null,
        fallback_command: fallbackCommand,
        hint: installHint,
      }),
    }
  }

  if (options.checkOnly) {
    if (drift.error && !drift.upstream_commit) {
      return {
        exitCode: 1,
        report: SkillsUpdateCommandJsonSchema.parse({
          source,
          scope: options.scope,
          action: 'failed',
          updated: false,
          update_available: false,
          installed: true,
          skills: scopeStatus.skills,
          installed_commit: scopeStatus.installed_commit,
          upstream_commit: null,
          lock_path: scopeStatus.lock_path,
          command: null,
          fallback_command: fallbackCommand,
          error: drift.error,
        }),
      }
    }

    const action: SkillsUpdateAction = scopeStatus.outdated ? 'check_only' : 'up_to_date'
    const hint = scopeStatus.outdated
      ? `Run "supersonic update --skills${options.scope === 'global' ? ' --global' : ''}" to update.`
      : null

    return {
      exitCode: 0,
      report: SkillsUpdateCommandJsonSchema.parse({
        source,
        scope: options.scope,
        action,
        updated: false,
        update_available: scopeStatus.outdated,
        installed: true,
        skills: scopeStatus.skills,
        installed_commit: scopeStatus.installed_commit,
        upstream_commit: drift.upstream_commit,
        lock_path: scopeStatus.lock_path,
        command: null,
        fallback_command: fallbackCommand,
        ...(hint ? { hint } : {}),
      }),
    }
  }

  if (options.dryRun) {
    const hint = plannedCommand
      ? `Dry run: would execute "${plannedCommand.join(' ')}" without modifying files.`
      : `Dry run: skills/bunx/npx not found on PATH. Run manually: ${fallbackCommand}`
    return {
      exitCode: 0,
      report: SkillsUpdateCommandJsonSchema.parse({
        source,
        scope: options.scope,
        action: 'dry_run',
        updated: false,
        update_available: scopeStatus.outdated,
        installed: true,
        skills: scopeStatus.skills,
        installed_commit: scopeStatus.installed_commit,
        upstream_commit: drift.upstream_commit,
        lock_path: scopeStatus.lock_path,
        command: plannedCommand,
        fallback_command: fallbackCommand,
        hint,
      }),
    }
  }

  const hasUntrackedOrUnknownCommit =
    scopeStatus.installed_commit === null || scopeStatus.installed_commits.length === 0
  if (drift.upstream_commit && !scopeStatus.outdated && !hasUntrackedOrUnknownCommit) {
    return {
      exitCode: 0,
      report: SkillsUpdateCommandJsonSchema.parse({
        source,
        scope: options.scope,
        action: 'up_to_date',
        updated: false,
        update_available: false,
        installed: true,
        skills: scopeStatus.skills,
        installed_commit: scopeStatus.installed_commit,
        upstream_commit: drift.upstream_commit,
        lock_path: scopeStatus.lock_path,
        command: null,
        fallback_command: fallbackCommand,
      }),
    }
  }

  if (!runner || !plannedCommand) {
    return {
      exitCode: 1,
      report: SkillsUpdateCommandJsonSchema.parse({
        source,
        scope: options.scope,
        action: 'manual_required',
        updated: false,
        update_available: scopeStatus.outdated || hasUntrackedOrUnknownCommit,
        installed: true,
        skills: scopeStatus.skills,
        installed_commit: scopeStatus.installed_commit,
        upstream_commit: drift.upstream_commit,
        lock_path: scopeStatus.lock_path,
        command: null,
        fallback_command: fallbackCommand,
        hint: `Could not find skills, bunx, or npx on PATH. Run manually: ${fallbackCommand}`,
      }),
    }
  }

  const runCommand = options.runCommand ?? defaultSkillsCommandRunner
  const targetCwd =
    options.scope === 'project' ? (scopeStatus.root_dir ?? options.cwd) : options.cwd
  const cmdResult = await runCommand(runner.bin, [...runner.prefixArgs, ...updateArgs], {
    cwd: targetCwd,
  })

  if (!cmdResult.ok) {
    if (cmdResult.notFound) {
      return {
        exitCode: 1,
        report: SkillsUpdateCommandJsonSchema.parse({
          source,
          scope: options.scope,
          action: 'manual_required',
          updated: false,
          update_available: scopeStatus.outdated || hasUntrackedOrUnknownCommit,
          installed: true,
          skills: scopeStatus.skills,
          installed_commit: scopeStatus.installed_commit,
          upstream_commit: drift.upstream_commit,
          lock_path: scopeStatus.lock_path,
          command: plannedCommand,
          fallback_command: fallbackCommand,
          hint: `Could not execute ${runner.bin}. Run manually: ${fallbackCommand}`,
        }),
      }
    }

    const errText = (
      cmdResult.stderr ||
      cmdResult.stdout ||
      `exit code ${String(cmdResult.exitCode)}`
    ).trim()
    return {
      exitCode: 1,
      report: SkillsUpdateCommandJsonSchema.parse({
        source,
        scope: options.scope,
        action: 'failed',
        updated: false,
        update_available: scopeStatus.outdated || hasUntrackedOrUnknownCommit,
        installed: true,
        skills: scopeStatus.skills,
        installed_commit: scopeStatus.installed_commit,
        upstream_commit: drift.upstream_commit,
        lock_path: scopeStatus.lock_path,
        command: plannedCommand,
        fallback_command: fallbackCommand,
        hint: `Run manually: ${fallbackCommand}`,
        error: errText,
      }),
    }
  }

  // Re-read local lockfile after successful update to report the latest commit
  const postSnapshot = detectInstalledSkills({
    cwd: options.cwd,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    source,
  })
  const postScope = options.scope === 'project' ? postSnapshot.project : postSnapshot.global
  const postSkills = [
    ...new Set([...postScope.skills.map((s) => s.name), ...postScope.untrackedSkills]),
  ].toSorted((a, b) => a.localeCompare(b))

  return {
    exitCode: 0,
    report: SkillsUpdateCommandJsonSchema.parse({
      source,
      scope: options.scope,
      action: 'updated',
      updated: true,
      update_available: false,
      installed: postScope.installed,
      skills: postSkills.length > 0 ? postSkills : scopeStatus.skills,
      installed_commit:
        postScope.commits[0] ?? drift.upstream_commit ?? scopeStatus.installed_commit,
      upstream_commit: drift.upstream_commit,
      lock_path: postScope.lockPath ?? scopeStatus.lock_path,
      command: plannedCommand,
      fallback_command: fallbackCommand,
    }),
  }
}
