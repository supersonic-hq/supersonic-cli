import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  VERSION_MANIFEST_PATHS,
  bumpSemver,
  checkManifestVersions,
  collectGitReleaseInput,
  compareSemver,
  determineBumpLevel,
  findLatestSemverTag,
  getReleasableFiles,
  isReleasablePath,
  isReleaseCommit,
  parseSemver,
  planRelease,
  runReleaseVersionCli,
  syncManifestVersions,
} from './release-version'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-release-version-'))
  tempDirs.push(dir)
  return dir
}

function writeTestManifests(root: string, versions: Partial<Record<string, string>> = {}): void {
  const orcaManifest = {
    $schema:
      'https://raw.githubusercontent.com/stablyai/orca/main/docs/schemas/plugins/orca-plugin.v2.schema.json',
    manifestVersion: 2,
    execution: 'trusted-worker',
    id: 'supersonic',
    name: 'Supersonic',
    version: versions['plugins/orca/orca-plugin.json'] ?? '0.1.2',
    contributes: {
      settings: [{ key: 'defaultAgent', enum: ['claude', 'codex'] }],
    },
  }

  for (const relativePath of VERSION_MANIFEST_PATHS) {
    const absPath = join(root, relativePath)
    mkdirSync(dirname(absPath), { recursive: true })
    if (relativePath === 'plugins/orca/orca-plugin.json') {
      writeFileSync(
        absPath,
        `{\n  "manifestVersion": 2,\n  "id": "supersonic",\n  "version": "${orcaManifest.version}",\n  "enum": ["claude", "codex"]\n}\n`,
        'utf8',
      )
      continue
    }
    const version = versions[relativePath] ?? '0.1.2'
    writeFileSync(
      absPath,
      JSON.stringify({ name: relativePath, version, private: true }, null, 2) + '\n',
      'utf8',
    )
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('semver utilities', () => {
  it('parses, compares, and bumps strict semver versions', () => {
    expect(parseSemver('v0.1.2')).toEqual({ major: 0, minor: 1, patch: 2 })
    expect(parseSemver('1.2.3')).toEqual({ major: 1, minor: 2, patch: 3 })
    expect(() => parseSemver('1.2')).toThrow(/Invalid strict semver/)

    expect(compareSemver('0.1.2', '0.1.1')).toBe(1)
    expect(compareSemver('0.1.1', '0.1.1')).toBe(0)
    expect(compareSemver('0.1.1', '0.2.0')).toBe(-1)

    expect(bumpSemver('v0.1.2', 'patch')).toBe('0.1.3')
    expect(bumpSemver('v0.1.2', 'minor')).toBe('0.2.0')
    expect(bumpSemver('v0.1.2', 'major')).toBe('1.0.0')
  })

  it('finds the highest strict semver v* tag', () => {
    expect(findLatestSemverTag(['v0.1.0', 'v0.1.10', 'v0.1.2', 'vnext'])).toBe('v0.1.10')
    expect(findLatestSemverTag(['not-a-tag'])).toBeNull()
  })
})

describe('release-commit loop guard', () => {
  it('detects chore(release): vX.Y.Z and [skip ci] / [ci skip] commits', () => {
    expect(isReleaseCommit('chore(release): v0.1.2 [skip ci]')).toBe(true)
    expect(isReleaseCommit('chore(release): v1.0.0')).toBe(true)
    expect(isReleaseCommit('chore(release): 0.2.0')).toBe(true)
    expect(isReleaseCommit('docs: update readme [skip ci]')).toBe(true)
    expect(isReleaseCommit('fix(cli): noop\n\nBody with [ci skip]')).toBe(true)
  })

  it('does not flag regular feature, fix, or CI commits', () => {
    expect(isReleaseCommit('fix(cli): print loopback login URL')).toBe(false)
    expect(isReleaseCommit('ci(release): auto-publish workflow')).toBe(false)
    expect(isReleaseCommit('chore(release-ci): tighten workflow concurrency')).toBe(false)
    expect(isReleaseCommit('')).toBe(false)
  })
})

describe('releasable path detection', () => {
  it('matches packages/**, plugins/**, tools/build-cli-package.ts, package.json, and bun.lock', () => {
    expect(isReleasablePath('packages/cli/src/cli.ts')).toBe(true)
    expect(isReleasablePath('packages/core/src/config.ts')).toBe(true)
    expect(isReleasablePath('plugins/herdr/mods/supersonic/main.js')).toBe(true)
    expect(isReleasablePath('plugins/orca/orca-plugin.json')).toBe(true)
    expect(isReleasablePath('plugins/rex/lua/supersonic.lua')).toBe(true)
    expect(isReleasablePath('tools/build-cli-package.ts')).toBe(true)
    expect(isReleasablePath('package.json')).toBe(true)
    expect(isReleasablePath('bun.lock')).toBe(true)
    expect(isReleasablePath('./packages/cli/src/index.ts')).toBe(true)
  })

  it('ignores docs-only, workflow-only, and non-packaging tool files', () => {
    expect(isReleasablePath('README.md')).toBe(false)
    expect(isReleasablePath('AGENTS.md')).toBe(false)
    expect(isReleasablePath('.github/workflows/release.yml')).toBe(false)
    expect(isReleasablePath('.github/workflows/ci.yml')).toBe(false)
    expect(isReleasablePath('docker/plugins-verify.Dockerfile')).toBe(false)
    expect(isReleasablePath('scripts/verify-plugins-docker.sh')).toBe(false)
    expect(isReleasablePath('tools/release-version.ts')).toBe(false)
    expect(getReleasableFiles(['README.md', 'AGENTS.md', '.github/workflows/ci.yml'])).toEqual([])
  })
})

describe('conventional commit bump detection', () => {
  it('classifies patch, minor, and major bumps and selects the highest level', () => {
    expect(determineBumpLevel(['fix(cli): fix login prompt'])).toBe('patch')
    expect(determineBumpLevel(['chore(deps): update zod'])).toBe('patch')
    expect(determineBumpLevel(['fix(cli): bug', 'feat(core): add command'])).toBe('minor')
    expect(determineBumpLevel(['feat(cli)!: remove legacy flag'])).toBe('major')
    expect(
      determineBumpLevel(['fix(core): tighten auth\n\nBREAKING CHANGE: drops v1 token format']),
    ).toBe('major')
    expect(
      determineBumpLevel(['refactor: cleanup\n\nBREAKING-CHANGE: renames exported symbol']),
    ).toBe('major')
  })
})

describe('planRelease', () => {
  it('computes patch, minor, and major bumps from latest v* tag', () => {
    const patchPlan = planRelease({
      headCommitMessage: 'fix(cli): fix loopback login output',
      latestTag: 'v0.1.1',
      currentPackageVersion: '0.1.1',
      changedFiles: ['packages/cli/src/cli.ts'],
      commits: ['fix(cli): fix loopback login output'],
      existingTags: ['v0.1.0', 'v0.1.1'],
      isNpmVersionPublished: () => false,
    })
    expect(patchPlan).toMatchObject({
      shouldRelease: true,
      bumpLevel: 'patch',
      nextVersion: '0.1.2',
      nextTag: 'v0.1.2',
    })

    const minorPlan = planRelease({
      headCommitMessage: 'feat(herdr): add live board refresh',
      latestTag: 'v0.1.1',
      currentPackageVersion: '0.1.1',
      changedFiles: ['plugins/herdr/mods/supersonic/main.js'],
      commits: ['fix(cli): minor polish', 'feat(herdr): add live board refresh'],
      existingTags: ['v0.1.0', 'v0.1.1'],
      isNpmVersionPublished: () => false,
    })
    expect(minorPlan).toMatchObject({
      shouldRelease: true,
      bumpLevel: 'minor',
      nextVersion: '0.2.0',
      nextTag: 'v0.2.0',
    })

    const majorPlan = planRelease({
      headCommitMessage: 'feat(core)!: drop legacy config format',
      latestTag: 'v0.1.1',
      currentPackageVersion: '0.1.1',
      changedFiles: ['packages/core/src/config.ts'],
      commits: ['feat(core)!: drop legacy config format'],
      existingTags: ['v0.1.0', 'v0.1.1'],
      isNpmVersionPublished: () => false,
    })
    expect(majorPlan).toMatchObject({
      shouldRelease: true,
      bumpLevel: 'major',
      nextVersion: '1.0.0',
      nextTag: 'v1.0.0',
    })
  })

  it('skips docs-only and workflow-only commits cleanly', () => {
    const plan = planRelease({
      headCommitMessage: 'docs: document auto-release workflow',
      latestTag: 'v0.1.1',
      currentPackageVersion: '0.1.1',
      changedFiles: ['README.md', 'AGENTS.md', '.github/workflows/release.yml'],
      commits: ['docs: document auto-release workflow'],
      existingTags: ['v0.1.0', 'v0.1.1'],
    })
    expect(plan).toEqual({
      shouldRelease: false,
      reason: 'no_releasable_changes',
      latestTag: 'v0.1.1',
      currentVersion: '0.1.1',
      releasableFiles: [],
    })
  })

  it('skips chore(release) and [skip ci] commits via loop guard', () => {
    const releaseCommitPlan = planRelease({
      headCommitMessage: 'chore(release): v0.1.2 [skip ci]',
      latestTag: 'v0.1.1',
      currentPackageVersion: '0.1.2',
      changedFiles: ['packages/cli/package.json'],
      commits: ['chore(release): v0.1.2 [skip ci]'],
      existingTags: ['v0.1.0', 'v0.1.1'],
    })
    expect(releaseCommitPlan.shouldRelease).toBe(false)
    if (!releaseCommitPlan.shouldRelease) {
      expect(releaseCommitPlan.reason).toBe('release_commit')
    }

    const skipCiPlan = planRelease({
      headCommitMessage: 'fix(cli): hotfix [skip ci]',
      latestTag: 'v0.1.1',
      currentPackageVersion: '0.1.1',
      changedFiles: ['packages/cli/src/cli.ts'],
      commits: ['fix(cli): hotfix [skip ci]'],
      existingTags: ['v0.1.0', 'v0.1.1'],
    })
    expect(skipCiPlan.shouldRelease).toBe(false)
    if (!skipCiPlan.shouldRelease) {
      expect(skipCiPlan.reason).toBe('release_commit')
    }
  })

  it('honors already-bumped package.json versions without going backwards or skipping releases', () => {
    // package.json already bumped to 0.1.2 ahead of v0.1.1 tag with a fix commit -> releases 0.1.2
    const exactAlreadyBumped = planRelease({
      headCommitMessage: 'fix(core,cli): load board snapshot via list_tasks',
      latestTag: 'v0.1.1',
      currentPackageVersion: '0.1.2',
      changedFiles: ['packages/core/src/mcp-client.ts', 'packages/cli/package.json'],
      commits: ['fix(core,cli): load board snapshot via list_tasks'],
      existingTags: ['v0.1.0', 'v0.1.1'],
      isNpmVersionPublished: () => false,
    })
    expect(exactAlreadyBumped).toMatchObject({
      shouldRelease: true,
      nextVersion: '0.1.2',
      nextTag: 'v0.1.2',
    })

    // package.json manually bumped higher (0.3.0) ahead of v0.1.1 -> never lower than package.json
    const higherAlreadyBumped = planRelease({
      headCommitMessage: 'fix(cli): small patch',
      latestTag: 'v0.1.1',
      currentPackageVersion: '0.3.0',
      changedFiles: ['packages/cli/src/cli.ts'],
      commits: ['fix(cli): small patch'],
      existingTags: ['v0.1.0', 'v0.1.1'],
      isNpmVersionPublished: () => false,
    })
    expect(higherAlreadyBumped).toMatchObject({
      shouldRelease: true,
      nextVersion: '0.3.0',
      nextTag: 'v0.3.0',
    })

    // package.json bumped to 0.1.2, but a feat: commit warrants 0.2.0 -> bumps to 0.2.0
    const featExceedsManualBump = planRelease({
      headCommitMessage: 'feat(cli): add new subcommand',
      latestTag: 'v0.1.1',
      currentPackageVersion: '0.1.2',
      changedFiles: ['packages/cli/src/cli.ts'],
      commits: ['feat(cli): add new subcommand'],
      existingTags: ['v0.1.0', 'v0.1.1'],
      isNpmVersionPublished: () => false,
    })
    expect(featExceedsManualBump).toMatchObject({
      shouldRelease: true,
      nextVersion: '0.2.0',
      nextTag: 'v0.2.0',
    })
  })

  it('skips cleanly when candidate tag already exists or npm version is already published', () => {
    const existingTagPlan = planRelease({
      headCommitMessage: 'fix(cli): rerun',
      latestTag: 'v0.1.1',
      currentPackageVersion: '0.1.1',
      changedFiles: ['packages/cli/src/cli.ts'],
      commits: ['fix(cli): rerun'],
      existingTags: ['v0.1.0', 'v0.1.1', 'v0.1.2'],
    })
    expect(existingTagPlan).toMatchObject({
      shouldRelease: false,
      reason: 'tag_already_exists',
      candidateVersion: '0.1.2',
      candidateTag: 'v0.1.2',
    })

    const publishedNpmPlan = planRelease({
      headCommitMessage: 'fix(cli): rerun',
      latestTag: 'v0.1.1',
      currentPackageVersion: '0.1.1',
      changedFiles: ['packages/cli/src/cli.ts'],
      commits: ['fix(cli): rerun'],
      existingTags: ['v0.1.0', 'v0.1.1'],
      isNpmVersionPublished: (version) => version === '0.1.2',
    })
    expect(publishedNpmPlan).toMatchObject({
      shouldRelease: false,
      reason: 'npm_version_already_published',
      candidateVersion: '0.1.2',
      candidateTag: 'v0.1.2',
    })
  })
})

describe('manifest version sync and check', () => {
  it('syncs all managed package and plugin manifests while preserving surrounding JSON formatting', () => {
    const root = makeTempDir()
    writeTestManifests(root, {
      'packages/cli/package.json': '0.1.2',
      'packages/core/package.json': '0.1.2',
      'plugins/orca/orca-plugin.json': '0.1.2',
      'plugins/orca/package.json': '0.1.0',
      'plugins/herdr/package.json': '0.1.0',
      'plugins/rex/package.json': '0.1.0',
    })

    expect(checkManifestVersions(root).aligned).toBe(false)

    const result = syncManifestVersions(root, '0.2.0')
    expect(result.version).toBe('0.2.0')
    expect(result.updatedFiles).toEqual([...VERSION_MANIFEST_PATHS])

    const after = checkManifestVersions(root)
    expect(after.aligned).toBe(true)
    for (const filePath of VERSION_MANIFEST_PATHS) {
      expect(after.versions[filePath]).toBe('0.2.0')
    }

    // Verify single-line array formatting in orca-plugin.json was preserved
    const rawOrca = readFileSync(join(root, 'plugins/orca/orca-plugin.json'), 'utf8')
    expect(rawOrca).toContain('"enum": ["claude", "codex"]')
    expect(rawOrca).toContain('"version": "0.2.0"')

    // Second sync with same version is a no-op
    expect(syncManifestVersions(root, 'v0.2.0').updatedFiles).toEqual([])
  })
})

function runTestGit(cwd: string, args: readonly string[]): void {
  execFileSync('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Bot',
      GIT_AUTHOR_EMAIL: 'test@gosupersonic.sh',
      GIT_COMMITTER_NAME: 'Test Bot',
      GIT_COMMITTER_EMAIL: 'test@gosupersonic.sh',
    },
    stdio: 'ignore',
  })
}

describe('git integration via collectGitReleaseInput and CLI', () => {
  it('plans docs-only skip, minor bump, sync+check, and release-commit loop guard in a real git repo', () => {
    const repo = makeTempDir()
    runTestGit(repo, ['init', '-b', 'main'])
    writeTestManifests(repo, {
      'packages/cli/package.json': '0.1.1',
      'packages/core/package.json': '0.1.1',
      'plugins/orca/orca-plugin.json': '0.1.1',
      'plugins/orca/package.json': '0.1.1',
      'plugins/herdr/package.json': '0.1.1',
      'plugins/rex/package.json': '0.1.1',
    })
    mkdirSync(join(repo, 'packages', 'cli', 'src'), { recursive: true })
    writeFileSync(join(repo, 'packages', 'cli', 'src', 'cli.ts'), 'export const x = 1\n', 'utf8')
    writeFileSync(join(repo, 'README.md'), '# Test\n', 'utf8')
    runTestGit(repo, ['add', '-A'])
    runTestGit(repo, ['commit', '-m', 'chore: initial release'])
    runTestGit(repo, ['tag', 'v0.1.1'])

    // 1. Docs-only change after v0.1.1 -> no_releasable_changes
    writeFileSync(join(repo, 'README.md'), '# Updated docs\n', 'utf8')
    runTestGit(repo, ['add', 'README.md'])
    runTestGit(repo, ['commit', '-m', 'docs: update readme'])
    const docsPlan = planRelease(collectGitReleaseInput(repo, { checkNpm: false }))
    expect(docsPlan).toMatchObject({
      shouldRelease: false,
      reason: 'no_releasable_changes',
      latestTag: 'v0.1.1',
    })

    // 2. Feature commit touching packages/cli -> minor bump to 0.2.0
    writeFileSync(join(repo, 'packages', 'cli', 'src', 'cli.ts'), 'export const x = 2\n', 'utf8')
    runTestGit(repo, ['add', 'packages/cli/src/cli.ts'])
    runTestGit(repo, ['commit', '-m', 'feat(cli): add auto-release command'])
    const featPlan = planRelease(collectGitReleaseInput(repo, { checkNpm: false }))
    expect(featPlan).toMatchObject({
      shouldRelease: true,
      latestTag: 'v0.1.1',
      bumpLevel: 'minor',
      nextVersion: '0.2.0',
      nextTag: 'v0.2.0',
    })

    // 3. Sync + check via CLI, commit release commit -> loop guard skips
    expect(runReleaseVersionCli(['sync', '0.2.0'], repo)).toBe(0)
    expect(runReleaseVersionCli(['check'], repo)).toBe(0)
    runTestGit(repo, ['add', '-A'])
    runTestGit(repo, ['commit', '-m', 'chore(release): v0.2.0 [skip ci]'])
    const afterReleasePlan = planRelease(collectGitReleaseInput(repo, { checkNpm: false }))
    expect(afterReleasePlan).toMatchObject({
      shouldRelease: false,
      reason: 'release_commit',
    })
  })
})
