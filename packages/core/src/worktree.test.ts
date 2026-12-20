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
})
