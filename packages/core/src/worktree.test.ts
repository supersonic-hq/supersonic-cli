import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  GitWorktreeManager,
  isPosixAbsolutePath,
  joinRemotePosixPath,
  normalizeRemotePosixPath,
  remoteWorktreeParentRepoRoot,
  sanitizeTaskKey,
  worktreePathForTask,
} from './worktree'

const tempDirs: string[] = []

function makeGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-wt-'))
  tempDirs.push(dir)
  execFileSync('git', ['init'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@supersonic.local'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Supersonic Test'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# test\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('GitWorktreeManager', () => {
  it('creates isolated worktree, runs bootstrap hook, preserves dirty worktree, and removes when clean', async () => {
    const repo = makeGitRepo()
    const manager = new GitWorktreeManager()

    const handle = await manager.ensureWorktree({
      repoRoot: repo,
      taskKey: 'ENG-133',
      bootstrapCommand: 'echo bootstrapped > .bootstrap-marker',
    })

    expect(handle.created).toBe(true)
    expect(handle.bootstrapped).toBe(true)
    expect(handle.path).toBe(worktreePathForTask(repo, 'ENG-133'))
    expect(readFileSync(join(handle.path, '.bootstrap-marker'), 'utf8').trim()).toBe('bootstrapped')

    // Re-ensuring reuses the existing worktree
    const reused = await manager.ensureWorktree({ repoRoot: repo, taskKey: 'ENG-133' })
    expect(reused.created).toBe(false)

    // Untracked bootstrap marker makes worktree dirty -> removal refused
    expect(await manager.isClean(handle.path)).toBe(false)
    const dirtyRemoval = await manager.removeWorktree(handle.path, { repoRoot: repo })
    expect(dirtyRemoval).toEqual({ removed: false, reason: 'dirty' })
    expect(existsSync(handle.path)).toBe(true)

    // Clean the untracked file -> removal succeeds
    rmSync(join(handle.path, '.bootstrap-marker'))
    expect(await manager.isClean(handle.path)).toBe(true)
    const cleanRemoval = await manager.removeWorktree(handle.path, { repoRoot: repo })
    expect(cleanRemoval).toEqual({ removed: true })
    expect(existsSync(handle.path)).toBe(false)
  })

  it('supports in-place opt-out and never deletes repoRoot', async () => {
    const repo = makeGitRepo()
    const manager = new GitWorktreeManager()

    const handle = await manager.ensureWorktree({
      repoRoot: repo,
      taskKey: 'ENG-99',
      inPlace: true,
    })

    expect(handle.inPlace).toBe(true)
    expect(handle.path).toBe(repo)

    const result = await manager.removeWorktree(handle.path, { repoRoot: repo, inPlace: true })
    expect(result).toEqual({ removed: false, reason: 'in_place' })
    expect(existsSync(repo)).toBe(true)
    expect(sanitizeTaskKey('ENG/133 special')).toBe('ENG-133-special')
  })

  it('preserves remote POSIX worktree paths across OS platforms without Windows path corruption', () => {
    expect(isPosixAbsolutePath('/home/dev/supersonic')).toBe(true)
    expect(isPosixAbsolutePath('C:\\Users\\dev\\repo')).toBe(false)
    expect(isPosixAbsolutePath('//server/share')).toBe(false)

    expect(normalizeRemotePosixPath('/home/dev/supersonic///')).toBe('/home/dev/supersonic')
    expect(normalizeRemotePosixPath('/home/dev/a/../supersonic/')).toBe('/home/dev/supersonic')
    expect(normalizeRemotePosixPath('~/repos/supersonic/')).toBe('~/repos/supersonic')
    expect(normalizeRemotePosixPath('   ')).toBe('.')

    expect(joinRemotePosixPath('/home/dev/supersonic/', '.supersonic\\worktrees', 'ENG-158')).toBe(
      '/home/dev/supersonic/.supersonic/worktrees/ENG-158',
    )

    expect(worktreePathForTask('/home/dev/supersonic/', 'ENG-158', { remotePosix: true })).toBe(
      '/home/dev/supersonic/.supersonic/worktrees/ENG-158',
    )
    expect(worktreePathForTask('/srv/work/repo', 'ENG/158', { platform: 'win32' })).toBe(
      '/srv/work/repo/.supersonic/worktrees/ENG-158',
    )
    expect(remoteWorktreeParentRepoRoot('/home/dev/supersonic/.supersonic/worktrees/ENG-158')).toBe(
      '/home/dev/supersonic',
    )
  })

  it('refreshes an existing stale branch with 0 commits ahead onto latest base before creating worktree', async () => {
    const repo = makeGitRepo()
    const manager = new GitWorktreeManager()
    const baseBranch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim()

    // Create branch supersonic/eng-299 at initial commit, then advance base by 2 commits
    execFileSync('git', ['branch', 'supersonic/eng-299'], { cwd: repo })
    writeFileSync(join(repo, 'base1.txt'), 'commit 1\n')
    execFileSync('git', ['add', 'base1.txt'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'base commit 1'], { cwd: repo })
    writeFileSync(join(repo, 'base2.txt'), 'commit 2\n')
    execFileSync('git', ['add', 'base2.txt'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'base commit 2'], { cwd: repo })
    const latestBaseSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim()

    const handle = await manager.ensureWorktree({ repoRoot: repo, taskKey: 'ENG-299' })
    expect(handle.created).toBe(true)
    expect(handle.branch).toBe('supersonic/eng-299')
    expect(handle.branchInfo).toEqual({
      status: 'refreshed',
      ahead: 0,
      behind: 2,
      baseRef: baseBranch,
    })
    expect(handle.notice).toContain('Refreshed stale branch supersonic/eng-299')

    const worktreeHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: handle.path,
      encoding: 'utf8',
    }).trim()
    expect(worktreeHead).toBe(latestBaseSha)
    expect(existsSync(join(handle.path, 'base2.txt'))).toBe(true)
  })

  it('refreshes an already-merged branch (0 commits ahead) onto latest base', async () => {
    const repo = makeGitRepo()
    const manager = new GitWorktreeManager()
    const baseBranch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim()

    // Branch off, make a commit, merge it back into base, then advance base further
    execFileSync('git', ['checkout', '-b', 'supersonic/eng-301'], { cwd: repo })
    writeFileSync(join(repo, 'feature.txt'), 'merged work\n')
    execFileSync('git', ['add', 'feature.txt'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'feature commit'], { cwd: repo })
    execFileSync('git', ['checkout', baseBranch], { cwd: repo })
    execFileSync('git', ['merge', '--no-ff', 'supersonic/eng-301', '-m', 'merge feature'], {
      cwd: repo,
    })
    writeFileSync(join(repo, 'after-merge.txt'), 'newer base\n')
    execFileSync('git', ['add', 'after-merge.txt'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'post-merge base commit'], { cwd: repo })
    const latestBaseSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim()

    const handle = await manager.ensureWorktree({ repoRoot: repo, taskKey: 'ENG-301' })
    expect(handle.created).toBe(true)
    expect(handle.branchInfo?.status).toBe('refreshed')
    expect(handle.branchInfo?.ahead).toBe(0)
    expect(handle.branchInfo?.behind).toBeGreaterThan(0)

    const worktreeHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: handle.path,
      encoding: 'utf8',
    }).trim()
    expect(worktreeHead).toBe(latestBaseSha)
    expect(existsSync(join(handle.path, 'after-merge.txt'))).toBe(true)
  })

  it('preserves unmerged commits on an existing task branch and reports ahead/behind notice', async () => {
    const repo = makeGitRepo()
    const manager = new GitWorktreeManager()
    const baseBranch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim()

    // Create unmerged commits on supersonic/eng-302
    execFileSync('git', ['checkout', '-b', 'supersonic/eng-302'], { cwd: repo })
    writeFileSync(join(repo, 'wip1.txt'), 'wip 1\n')
    execFileSync('git', ['add', 'wip1.txt'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'wip 1'], { cwd: repo })
    writeFileSync(join(repo, 'wip2.txt'), 'wip 2\n')
    execFileSync('git', ['add', 'wip2.txt'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'wip 2'], { cwd: repo })
    const unmergedSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim()

    // Switch back to base and advance by 1 commit
    execFileSync('git', ['checkout', baseBranch], { cwd: repo })
    writeFileSync(join(repo, 'main-advance.txt'), 'base\n')
    execFileSync('git', ['add', 'main-advance.txt'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'advance base'], { cwd: repo })

    const handle = await manager.ensureWorktree({ repoRoot: repo, taskKey: 'ENG-302' })
    expect(handle.created).toBe(true)
    expect(handle.branchInfo).toEqual({
      status: 'reused_unmerged',
      ahead: 2,
      behind: 1,
      baseRef: baseBranch,
    })
    expect(handle.notice).toBe(
      `Reused existing branch supersonic/eng-302 (2 ahead, 1 behind ${baseBranch})`,
    )

    const worktreeHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: handle.path,
      encoding: 'utf8',
    }).trim()
    expect(worktreeHead).toBe(unmergedSha)
    expect(existsSync(join(handle.path, 'wip2.txt'))).toBe(true)

    // Re-ensuring existing worktree also surfaces the ahead/behind notice without modifying it
    const reused = await manager.ensureWorktree({ repoRoot: repo, taskKey: 'ENG-302' })
    expect(reused.created).toBe(false)
    expect(reused.notice).toBe(
      `Reused existing branch supersonic/eng-302 (2 ahead, 1 behind ${baseBranch})`,
    )
  })
})
