import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  OFFICIAL_SKILLS_SOURCE,
  SKILLS_UPSTREAM_COMMIT_URL,
  SkillsUpdateCommandJsonSchema,
  buildSkillsCheckArgs,
  buildSkillsUpdateArgs,
  checkSkillDrift,
  detectInstalledSkills,
  discoverLatestSkillsCommit,
  evaluateSkillDriftScope,
  executeSkillsUpdate,
  findProjectSkillsLockPath,
  formatSkillDriftNotice,
  formatSkillsFallbackCommand,
  formatSkillsInstallFallbackCommand,
  normalizeCommitSha,
  normalizeSkillsSource,
  parseSkillsLockEntries,
  resolvePassiveSkillDriftNotice,
  resolveSkillsCliRunner,
  shortCommitSha,
} from './skills-updater'
import { createTestServer } from './testing/msw'

const OLD_COMMIT = '618dec4a65aa31859a5dc5b1aa8ac039c05ea0c6'
const NEW_COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'

const server = createTestServer()
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-skills-updater-'))
  tempDirs.push(dir)
  return dir
}

function writeProjectLock(repoDir: string, commit: string): string {
  const lockPath = join(repoDir, 'skills-lock.json')
  writeFileSync(
    lockPath,
    `${JSON.stringify(
      {
        version: 2,
        skills: {
          supersonic: {
            commit,
            computedHash: 'b4deacb97150ad8abcef34778fd70c5dcb28180f0f72baf7fb3c6713479ee450',
            skillPath: 'skills/supersonic/SKILL.md',
            source: OFFICIAL_SKILLS_SOURCE,
            sourceType: 'github',
          },
          'supersonic-worker': {
            commit,
            computedHash: 'ce10bd480f59fd94e7f9995d5565c0f87b40a1ab39c8773aec4f735feef4a75c',
            skillPath: 'skills/supersonic-worker/SKILL.md',
            source: OFFICIAL_SKILLS_SOURCE,
            sourceType: 'github',
          },
          'unrelated-skill': {
            commit: '1111111111111111111111111111111111111111',
            source: 'other-org/other-skills',
            sourceType: 'github',
          },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  return lockPath
}

function writeGlobalLock(homeDir: string, commit: string): string {
  const agentsDir = join(homeDir, '.agents')
  mkdirSync(join(agentsDir, 'skills', 'supersonic'), { recursive: true })
  writeFileSync(join(agentsDir, 'skills', 'supersonic', 'SKILL.md'), '# Supersonic\n', 'utf8')
  const lockPath = join(agentsDir, '.skill-lock.json')
  writeFileSync(
    lockPath,
    `${JSON.stringify(
      {
        dismissed: {},
        skills: {
          supersonic: {
            commit,
            source: OFFICIAL_SKILLS_SOURCE,
            sourceType: 'github',
            sourceUrl: `https://github.com/${OFFICIAL_SKILLS_SOURCE}.git`,
            skillPath: 'skills/supersonic/SKILL.md',
          },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  return lockPath
}

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' })
})

afterEach(() => {
  server.resetHandlers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

afterAll(() => {
  server.close()
})

describe('skills lockfile parsing and helpers', () => {
  it('normalizes sources, SHAs, and parses project/global lockfiles', () => {
    expect(normalizeSkillsSource('supersonic-hq/supersonic-agent-skills')).toBe(
      'supersonic-hq/supersonic-agent-skills',
    )
    expect(
      normalizeSkillsSource(
        undefined,
        'https://github.com/Supersonic-HQ/supersonic-agent-skills.git',
      ),
    ).toBe('supersonic-hq/supersonic-agent-skills')
    expect(normalizeSkillsSource('git@github.com:supersonic-hq/supersonic-agent-skills.git')).toBe(
      'supersonic-hq/supersonic-agent-skills',
    )
    expect(normalizeSkillsSource('   ')).toBeNull()

    expect(normalizeCommitSha(OLD_COMMIT.toUpperCase())).toBe(OLD_COMMIT)
    expect(normalizeCommitSha('not-a-sha')).toBeNull()
    expect(shortCommitSha(OLD_COMMIT)).toBe('618dec4')
    expect(shortCommitSha(null)).toBe('unknown')

    const parsed = parseSkillsLockEntries(
      JSON.stringify({
        skills: {
          'supersonic-worker': {
            source: 'https://github.com/supersonic-hq/supersonic-agent-skills.git',
            commit: OLD_COMMIT,
          },
          supersonic: {
            source: OFFICIAL_SKILLS_SOURCE,
            commit: OLD_COMMIT,
            skillPath: 'skills/supersonic/SKILL.md',
          },
          other: {
            source: 'vercel-labs/agent-skills',
            commit: NEW_COMMIT,
          },
        },
      }),
    )
    expect(parsed.map((entry) => entry.name)).toEqual(['supersonic', 'supersonic-worker'])
    expect(parseSkillsLockEntries('not-json')).toEqual([])
  })

  it('finds skills-lock.json walking up to git root without crossing parent repo boundaries', () => {
    const outer = makeTempDir()
    writeProjectLock(outer, OLD_COMMIT)

    const inner = join(outer, 'nested-repo')
    const nestedDir = join(inner, 'packages', 'app')
    mkdirSync(join(inner, '.git'), { recursive: true })
    mkdirSync(nestedDir, { recursive: true })

    // Stops at inner .git boundary and does not pick up outer skills-lock.json
    expect(findProjectSkillsLockPath(nestedDir)).toBeNull()

    const innerLock = writeProjectLock(inner, OLD_COMMIT)
    expect(findProjectSkillsLockPath(nestedDir)).toBe(innerLock)
  })

  it('resolves skills CLI runner in preference order and builds pinned CLI commands', () => {
    expect(resolveSkillsCliRunner((bin) => bin === 'skills')).toEqual({
      bin: 'skills',
      prefixArgs: [],
    })
    expect(resolveSkillsCliRunner((bin) => bin === 'bunx' || bin === 'npx')).toEqual({
      bin: 'bunx',
      prefixArgs: ['skills'],
    })
    expect(resolveSkillsCliRunner((bin) => bin === 'npx')).toEqual({
      bin: 'npx',
      prefixArgs: ['skills'],
    })
    expect(resolveSkillsCliRunner(() => false)).toBeNull()

    expect(buildSkillsUpdateArgs('project')).toEqual([
      'update',
      '-p',
      '-y',
      '--source',
      OFFICIAL_SKILLS_SOURCE,
    ])
    expect(buildSkillsUpdateArgs('global')).toEqual([
      'update',
      '-g',
      '-y',
      '--source',
      OFFICIAL_SKILLS_SOURCE,
    ])
    expect(buildSkillsCheckArgs('project')).toEqual([
      'check',
      '-p',
      '--source',
      OFFICIAL_SKILLS_SOURCE,
    ])
    expect(formatSkillsFallbackCommand('project')).toBe(
      'npx skills update -p -y --source supersonic-hq/supersonic-agent-skills',
    )
    expect(formatSkillsFallbackCommand('global')).toBe(
      'npx skills update -g -y --source supersonic-hq/supersonic-agent-skills',
    )
    expect(formatSkillsInstallFallbackCommand('global')).toBe(
      'npx skills add supersonic-hq/supersonic-agent-skills -g -y',
    )
  })
})

describe('discoverLatestSkillsCommit & checkSkillDrift (MSW)', () => {
  it('fetches upstream commit SHA via GitHub API JSON or plain-text SHA and rejects insecure URLs', async () => {
    server.use(http.get(SKILLS_UPSTREAM_COMMIT_URL, () => HttpResponse.json({ sha: NEW_COMMIT })))
    expect(await discoverLatestSkillsCommit()).toBe(NEW_COMMIT)

    server.use(
      http.get(
        SKILLS_UPSTREAM_COMMIT_URL,
        () =>
          new HttpResponse(`${OLD_COMMIT}\n`, {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          }),
      ),
    )
    expect(await discoverLatestSkillsCommit()).toBe(OLD_COMMIT)

    await expect(
      discoverLatestSkillsCommit({ upstreamCommitUrl: 'http://insecure.example.com/commits/HEAD' }),
    ).rejects.toThrow(/HTTPS is required/)
  })

  it('detects project and global skill drift passively without mutating .agents/skills or skills-lock.json', async () => {
    const repoDir = makeTempDir()
    const homeDir = makeTempDir()
    const lockPath = writeProjectLock(repoDir, OLD_COMMIT)
    const skillDir = join(repoDir, '.agents', 'skills', 'supersonic')
    mkdirSync(skillDir, { recursive: true })
    const skillMdPath = join(skillDir, 'SKILL.md')
    writeFileSync(skillMdPath, '# Tracked project skill\n', 'utf8')
    const originalLockContent = readFileSync(lockPath, 'utf8')

    writeGlobalLock(homeDir, NEW_COMMIT)

    server.use(http.get(SKILLS_UPSTREAM_COMMIT_URL, () => HttpResponse.json({ sha: NEW_COMMIT })))

    const report = await checkSkillDrift({ cwd: repoDir, homeDir })
    expect(report.upstream_commit).toBe(NEW_COMMIT)
    expect(report.any_outdated).toBe(true)
    expect(report.project.outdated).toBe(true)
    expect(report.project.drifted_skills).toEqual(['supersonic', 'supersonic-worker'])
    expect(report.global.outdated).toBe(false)

    // Strictly read-only: project lockfile and skill files untouched
    expect(readFileSync(lockPath, 'utf8')).toBe(originalLockContent)
    expect(readFileSync(skillMdPath, 'utf8')).toBe('# Tracked project skill\n')

    // Passive notice formatting
    const projectNotice = resolvePassiveSkillDriftNotice({
      upstreamCommit: NEW_COMMIT,
      cwd: repoDir,
      homeDir,
    })
    expect(projectNotice).not.toBeNull()
    expect(formatSkillDriftNotice(projectNotice!)).toBe(
      'Supersonic skills update available — run supersonic update --skills',
    )

    // Global-only drift notice formatting
    const emptyRepo = makeTempDir()
    mkdirSync(join(emptyRepo, '.git'), { recursive: true })
    const outdatedGlobalHome = makeTempDir()
    writeGlobalLock(outdatedGlobalHome, OLD_COMMIT)
    const globalNotice = resolvePassiveSkillDriftNotice({
      upstreamCommit: NEW_COMMIT,
      cwd: emptyRepo,
      homeDir: outdatedGlobalHome,
    })
    expect(globalNotice).not.toBeNull()
    expect(formatSkillDriftNotice(globalNotice!)).toBe(
      'Supersonic global skills update available — run supersonic update --skills --global',
    )
  })

  it('detects untracked ~/.agents/skills/supersonic* directories and fails open when offline', async () => {
    const repoDir = makeTempDir()
    mkdirSync(join(repoDir, '.git'), { recursive: true })
    const homeDir = makeTempDir()
    mkdirSync(join(homeDir, '.agents', 'skills', 'supersonic'), { recursive: true })
    mkdirSync(join(homeDir, '.agents', 'skills', 'supersonic-init'), { recursive: true })

    const snap = detectInstalledSkills({ cwd: repoDir, homeDir })
    expect(snap.project.installed).toBe(false)
    expect(snap.global.installed).toBe(true)
    expect(snap.global.untrackedSkills).toEqual(['supersonic', 'supersonic-init'])

    const scopeStatus = evaluateSkillDriftScope(snap.global, NEW_COMMIT)
    expect(scopeStatus.installed).toBe(true)
    expect(scopeStatus.skills).toEqual(['supersonic', 'supersonic-init'])
    expect(scopeStatus.outdated).toBe(false)

    // Offline error on locked project fails open without throwing
    writeProjectLock(repoDir, OLD_COMMIT)
    server.use(
      http.get(SKILLS_UPSTREAM_COMMIT_URL, () =>
        HttpResponse.json({ message: 'rate limit' }, { status: 403 }),
      ),
    )
    const offlineReport = await checkSkillDrift({ cwd: repoDir, homeDir })
    expect(offlineReport.upstream_commit).toBeNull()
    expect(offlineReport.project.outdated).toBe(false)
    expect(offlineReport.error).toContain('HTTP 403')
  })

  it('does not misclassify global ~/.agents/skills as untracked project skills when cwd is $HOME', () => {
    const homeDir = makeTempDir()
    writeGlobalLock(homeDir, OLD_COMMIT)
    mkdirSync(join(homeDir, '.agents', 'skills', 'supersonic-worker'), { recursive: true })

    const snapAtHome = detectInstalledSkills({ cwd: homeDir, homeDir })
    expect(snapAtHome.project.installed).toBe(false)
    expect(snapAtHome.project.skillsDir).toBeNull()
    expect(snapAtHome.project.rootDir).toBeNull()
    expect(snapAtHome.project.untrackedSkills).toEqual([])
    expect(snapAtHome.global.installed).toBe(true)
    expect(snapAtHome.global.commits).toEqual([OLD_COMMIT])
    expect(snapAtHome.global.untrackedSkills).toEqual(['supersonic-worker'])

    // Also verify when findWorkspaceRoot(cwd) resolves to homeDir from a nested subdirectory
    const nestedDir = join(homeDir, 'workspace', 'scratch')
    mkdirSync(join(homeDir, '.supersonic'), { recursive: true })
    writeFileSync(
      join(homeDir, '.supersonic', 'config.json'),
      JSON.stringify({ project_id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7' }),
      'utf8',
    )
    mkdirSync(nestedDir, { recursive: true })

    const snapFromNested = detectInstalledSkills({ cwd: nestedDir, homeDir })
    expect(snapFromNested.project.installed).toBe(false)
    expect(snapFromNested.project.skillsDir).toBeNull()
    expect(snapFromNested.global.installed).toBe(true)
  })

  it('reports the first drifted skill commit as installed_commit when lockfile has mixed commits', () => {
    const repoDir = makeTempDir()
    const homeDir = makeTempDir()
    writeFileSync(
      join(repoDir, 'skills-lock.json'),
      `${JSON.stringify(
        {
          version: 2,
          skills: {
            supersonic: {
              commit: NEW_COMMIT,
              source: OFFICIAL_SKILLS_SOURCE,
              sourceType: 'github',
            },
            'supersonic-worker': {
              commit: OLD_COMMIT,
              source: OFFICIAL_SKILLS_SOURCE,
              sourceType: 'github',
            },
          },
        },
        null,
        2,
      )}\n`,
      'utf8',
    )

    const snap = detectInstalledSkills({ cwd: repoDir, homeDir })
    expect(snap.project.commits).toEqual([NEW_COMMIT, OLD_COMMIT])

    const status = evaluateSkillDriftScope(snap.project, NEW_COMMIT)
    expect(status.outdated).toBe(true)
    expect(status.drifted_skills).toEqual(['supersonic-worker'])
    expect(status.installed_commit).toBe(OLD_COMMIT)
    expect(status.upstream_commit).toBe(NEW_COMMIT)
    expect(status.installed_commits).toEqual([NEW_COMMIT, OLD_COMMIT])
  })
})

describe('executeSkillsUpdate', () => {
  it('supports --check, --dry-run, project update, global update, and missing-tool fallback', async () => {
    const repoDir = makeTempDir()
    const homeDir = makeTempDir()
    const lockPath = writeProjectLock(repoDir, OLD_COMMIT)
    const globalLockPath = writeGlobalLock(homeDir, OLD_COMMIT)
    const originalProjectLock = readFileSync(lockPath, 'utf8')

    server.use(http.get(SKILLS_UPSTREAM_COMMIT_URL, () => HttpResponse.json({ sha: NEW_COMMIT })))

    // 1. --check (read-only)
    const checkOutcome = await executeSkillsUpdate({
      scope: 'project',
      cwd: repoDir,
      homeDir,
      checkOnly: true,
    })
    expect(checkOutcome.exitCode).toBe(0)
    expect(SkillsUpdateCommandJsonSchema.parse(checkOutcome.report)).toMatchObject({
      scope: 'project',
      action: 'check_only',
      updated: false,
      update_available: true,
      installed_commit: OLD_COMMIT,
      upstream_commit: NEW_COMMIT,
    })
    expect(readFileSync(lockPath, 'utf8')).toBe(originalProjectLock)

    // 2. --dry-run (never runs external command or mutates files)
    const ranDry: string[] = []
    const dryOutcome = await executeSkillsUpdate({
      scope: 'project',
      cwd: repoDir,
      homeDir,
      dryRun: true,
      isBinaryInstalled: (bin) => bin === 'bunx',
      runCommand: async (bin) => {
        ranDry.push(bin)
        return { ok: true, exitCode: 0, stdout: '', stderr: '' }
      },
    })
    expect(dryOutcome.exitCode).toBe(0)
    expect(dryOutcome.report.action).toBe('dry_run')
    expect(dryOutcome.report.command).toEqual([
      'bunx',
      'skills',
      'update',
      '-p',
      '-y',
      '--source',
      OFFICIAL_SKILLS_SOURCE,
    ])
    expect(ranDry).toHaveLength(0)
    expect(readFileSync(lockPath, 'utf8')).toBe(originalProjectLock)

    // 3. Missing-tool fallback when skills/bunx/npx are unavailable
    const missingOutcome = await executeSkillsUpdate({
      scope: 'project',
      cwd: repoDir,
      homeDir,
      isBinaryInstalled: () => false,
    })
    expect(missingOutcome.exitCode).toBe(1)
    expect(missingOutcome.report.action).toBe('manual_required')
    expect(missingOutcome.report.fallback_command).toBe(
      'npx skills update -p -y --source supersonic-hq/supersonic-agent-skills',
    )
    expect(missingOutcome.report.hint).toContain(missingOutcome.report.fallback_command)

    // 4. Explicit project update runs `skills update -p -y --source ...` in project root
    const calls: Array<{ bin: string; args: readonly string[]; cwd?: string }> = []
    const projectUpdateOutcome = await executeSkillsUpdate({
      scope: 'project',
      cwd: repoDir,
      homeDir,
      isBinaryInstalled: (bin) => bin === 'skills',
      runCommand: async (bin, args, opts) => {
        calls.push({ bin, args, ...(opts?.cwd ? { cwd: opts.cwd } : {}) })
        writeProjectLock(repoDir, NEW_COMMIT)
        return { ok: true, exitCode: 0, stdout: 'updated', stderr: '' }
      },
    })
    expect(projectUpdateOutcome.exitCode).toBe(0)
    expect(projectUpdateOutcome.report).toMatchObject({
      scope: 'project',
      action: 'updated',
      updated: true,
      installed_commit: NEW_COMMIT,
    })
    expect(calls).toEqual([
      {
        bin: 'skills',
        args: ['update', '-p', '-y', '--source', OFFICIAL_SKILLS_SOURCE],
        cwd: repoDir,
      },
    ])

    // 5. Already up-to-date short-circuits without spawning command
    const upToDateCalls: string[] = []
    const upToDateOutcome = await executeSkillsUpdate({
      scope: 'project',
      cwd: repoDir,
      homeDir,
      isBinaryInstalled: () => true,
      runCommand: async (bin) => {
        upToDateCalls.push(bin)
        return { ok: true, exitCode: 0, stdout: '', stderr: '' }
      },
    })
    expect(upToDateOutcome.exitCode).toBe(0)
    expect(upToDateOutcome.report.action).toBe('up_to_date')
    expect(upToDateCalls).toHaveLength(0)

    // 6. Global update runs `-g -y` without touching project lockfile
    const globalCalls: Array<{ bin: string; args: readonly string[] }> = []
    const globalOutcome = await executeSkillsUpdate({
      scope: 'global',
      cwd: repoDir,
      homeDir,
      isBinaryInstalled: (bin) => bin === 'npx',
      runCommand: async (bin, args) => {
        globalCalls.push({ bin, args })
        writeGlobalLock(homeDir, NEW_COMMIT)
        return { ok: true, exitCode: 0, stdout: 'updated global', stderr: '' }
      },
    })
    expect(globalOutcome.exitCode).toBe(0)
    expect(globalOutcome.report).toMatchObject({
      scope: 'global',
      action: 'updated',
      updated: true,
      lock_path: globalLockPath,
      installed_commit: NEW_COMMIT,
    })
    expect(globalCalls).toEqual([
      {
        bin: 'npx',
        args: ['skills', 'update', '-g', '-y', '--source', OFFICIAL_SKILLS_SOURCE],
      },
    ])
  })

  it('handles not_installed and command failure cleanly', async () => {
    const emptyRepo = makeTempDir()
    mkdirSync(join(emptyRepo, '.git'), { recursive: true })
    const emptyHome = makeTempDir()

    const notInstalled = await executeSkillsUpdate({
      scope: 'project',
      cwd: emptyRepo,
      homeDir: emptyHome,
      isBinaryInstalled: () => true,
    })
    expect(notInstalled.exitCode).toBe(0)
    expect(notInstalled.report.action).toBe('not_installed')
    expect(notInstalled.report.hint).toContain(
      'npx skills add supersonic-hq/supersonic-agent-skills',
    )

    // Command failure returns exitCode 1 + error + fallback
    writeProjectLock(emptyRepo, OLD_COMMIT)
    server.use(http.get(SKILLS_UPSTREAM_COMMIT_URL, () => HttpResponse.json({ sha: NEW_COMMIT })))
    const failedOutcome = await executeSkillsUpdate({
      scope: 'project',
      cwd: emptyRepo,
      homeDir: emptyHome,
      isBinaryInstalled: (bin) => bin === 'skills',
      runCommand: async () => ({
        ok: false,
        exitCode: 2,
        stdout: '',
        stderr: 'network unreachable',
      }),
    })
    expect(failedOutcome.exitCode).toBe(1)
    expect(failedOutcome.report.action).toBe('failed')
    expect(failedOutcome.report.error).toContain('network unreachable')
    expect(failedOutcome.report.fallback_command).toContain('skills update -p -y')
  })
})
