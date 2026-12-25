import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  GitWorktreeManager,
  isGitRepository,
  isPosixAbsolutePath,
  joinRemotePosixPath,
  normalizeRemotePosixPath,
  remoteWorktreeParentRepoRoot,
  sanitizeTaskKey,
  worktreePathForTask,
} from './worktree'

const tempDirs: string[] = []

function makeGitRepo(defaultBranch?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-wt-'))
  tempDirs.push(dir)
  execFileSync('git', defaultBranch ? ['init', '-b', defaultBranch] : ['init'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@supersonic.local'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Supersonic Test'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# test\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
  return dir
}

function makeRemoteBackedRepos(defaultBranch = 'main'): {
  remoteDir: string
  localRepo: string
  peerRepo: string
} {
  const remoteDir = mkdtempSync(join(tmpdir(), 'supersonic-wt-remote-'))
  tempDirs.push(remoteDir)
  execFileSync('git', ['init', '--bare', '-b', defaultBranch], { cwd: remoteDir })

  const seedDir = makeGitRepo(defaultBranch)
  execFileSync('git', ['remote', 'add', 'origin', remoteDir], { cwd: seedDir })
  execFileSync('git', ['push', '-u', 'origin', defaultBranch], { cwd: seedDir })
  execFileSync('git', ['symbolic-ref', 'HEAD', `refs/heads/${defaultBranch}`], { cwd: remoteDir })

  const localRepo = mkdtempSync(join(tmpdir(), 'supersonic-wt-local-'))
  tempDirs.push(localRepo)
  execFileSync('git', ['clone', remoteDir, localRepo], { cwd: tmpdir() })
  execFileSync('git', ['config', 'user.email', 'test@supersonic.local'], { cwd: localRepo })
  execFileSync('git', ['config', 'user.name', 'Supersonic Test'], { cwd: localRepo })

  const peerRepo = mkdtempSync(join(tmpdir(), 'supersonic-wt-peer-'))
  tempDirs.push(peerRepo)
  execFileSync('git', ['clone', remoteDir, peerRepo], { cwd: tmpdir() })
  execFileSync('git', ['config', 'user.email', 'test@supersonic.local'], { cwd: peerRepo })
  execFileSync('git', ['config', 'user.name', 'Supersonic Test'], { cwd: peerRepo })

  return { remoteDir, localRepo, peerRepo }
}

function commitAndPush(
  repoDir: string,
  filename: string,
  content: string,
  message: string,
): string {
  writeFileSync(join(repoDir, filename), content)
  execFileSync('git', ['add', filename], { cwd: repoDir })
  execFileSync('git', ['commit', '-m', message], { cwd: repoDir })
  execFileSync('git', ['push', 'origin', 'HEAD'], { cwd: repoDir })
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()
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

  it('fetches origin and bases new and stale worktree branches on origin/<default> even when local HEAD is behind (ENG-310)', async () => {
    const { localRepo, peerRepo } = makeRemoteBackedRepos('main')
    const staleLocalHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: localRepo,
      encoding: 'utf8',
    }).trim()

    // Create a stale task branch at old local HEAD before origin advances
    execFileSync('git', ['branch', 'supersonic/eng-311'], { cwd: localRepo })

    // Advance origin/main by 2 commits via peer clone while localRepo HEAD stays stale
    commitAndPush(peerRepo, 'remote1.txt', 'remote 1\n', 'remote commit 1')
    const latestRemoteSha = commitAndPush(peerRepo, 'remote2.txt', 'remote 2\n', 'remote commit 2')
    expect(latestRemoteSha).not.toBe(staleLocalHead)

    let nowMs = 1_000
    const manager = new GitWorktreeManager({ fetchThrottleMs: 30_000, now: () => nowMs })

    // 1) Brand-new branch is based on fetched origin/main (not stale local HEAD)
    const fresh = await manager.ensureWorktree({ repoRoot: localRepo, taskKey: 'ENG-310' })
    expect(fresh.created).toBe(true)
    expect(fresh.branch).toBe('supersonic/eng-310')
    expect(fresh.branchInfo).toEqual({
      status: 'created',
      ahead: 0,
      behind: 0,
      baseRef: 'origin/main',
    })
    const freshHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: fresh.path,
      encoding: 'utf8',
    }).trim()
    expect(freshHead).toBe(latestRemoteSha)
    expect(existsSync(join(fresh.path, 'remote2.txt'))).toBe(true)

    // Ensure --no-track kept supersonic/eng-310 from tracking origin/main as upstream
    let upstream = ''
    try {
      upstream = execFileSync(
        'git',
        ['rev-parse', '--abbrev-ref', 'supersonic/eng-310@{upstream}'],
        { cwd: localRepo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim()
    } catch {
      upstream = ''
    }
    expect(upstream).toBe('')

    // 2) Existing stale 0-ahead branch refreshes onto origin/main
    const refreshed = await manager.ensureWorktree({ repoRoot: localRepo, taskKey: 'ENG-311' })
    expect(refreshed.created).toBe(true)
    expect(refreshed.branchInfo).toEqual({
      status: 'refreshed',
      ahead: 0,
      behind: 2,
      baseRef: 'origin/main',
    })
    const refreshedHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: refreshed.path,
      encoding: 'utf8',
    }).trim()
    expect(refreshedHead).toBe(latestRemoteSha)

    // 3) Throttling: commit pushed within 30s window is NOT re-fetched until throttle expires
    const thirdRemoteSha = commitAndPush(peerRepo, 'remote3.txt', 'remote 3\n', 'remote commit 3')
    nowMs += 5_000
    const throttled = await manager.ensureWorktree({ repoRoot: localRepo, taskKey: 'ENG-312' })
    const throttledHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: throttled.path,
      encoding: 'utf8',
    }).trim()
    expect(throttledHead).toBe(latestRemoteSha)

    // Once throttle window passes, fetch runs again and picks up thirdRemoteSha
    nowMs += 31_000
    const afterThrottle = await manager.ensureWorktree({ repoRoot: localRepo, taskKey: 'ENG-313' })
    const afterThrottleHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: afterThrottle.path,
      encoding: 'utf8',
    }).trim()
    expect(afterThrottleHead).toBe(thirdRemoteSha)

    // 4) Explicit baseRef bypasses origin/<default> resolution
    const explicit = await manager.ensureWorktree({
      repoRoot: localRepo,
      taskKey: 'ENG-314',
      baseRef: 'HEAD',
    })
    const explicitHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: explicit.path,
      encoding: 'utf8',
    }).trim()
    expect(explicitHead).toBe(staleLocalHead)
  })

  it('resolves non-main origin/HEAD default branch (e.g. origin/trunk) and preserves unmerged branches against origin default (ENG-310)', async () => {
    const { localRepo, peerRepo } = makeRemoteBackedRepos('trunk')

    // Create an unmerged task branch off local HEAD with 1 commit ahead
    execFileSync('git', ['checkout', '-b', 'supersonic/eng-320'], { cwd: localRepo })
    writeFileSync(join(localRepo, 'wip.txt'), 'unmerged wip\n')
    execFileSync('git', ['add', 'wip.txt'], { cwd: localRepo })
    execFileSync('git', ['commit', '-m', 'wip commit'], { cwd: localRepo })
    const wipSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: localRepo,
      encoding: 'utf8',
    }).trim()
    execFileSync('git', ['checkout', 'trunk'], { cwd: localRepo })

    // Advance origin/trunk by 1 commit
    const trunkTip = commitAndPush(peerRepo, 'trunk-new.txt', 'trunk advance\n', 'advance trunk')

    const manager = new GitWorktreeManager()

    // Unmerged task branch is preserved intact and reports ahead/behind against origin/trunk
    const unmerged = await manager.ensureWorktree({ repoRoot: localRepo, taskKey: 'ENG-320' })
    expect(unmerged.created).toBe(true)
    expect(unmerged.branchInfo).toEqual({
      status: 'reused_unmerged',
      ahead: 1,
      behind: 1,
      baseRef: 'origin/trunk',
    })
    expect(unmerged.notice).toBe(
      'Reused existing branch supersonic/eng-320 (1 ahead, 1 behind origin/trunk)',
    )
    const unmergedHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: unmerged.path,
      encoding: 'utf8',
    }).trim()
    expect(unmergedHead).toBe(wipSha)

    // Brand-new task branch uses origin/trunk
    const created = await manager.ensureWorktree({ repoRoot: localRepo, taskKey: 'ENG-321' })
    expect(created.branchInfo).toEqual({
      status: 'created',
      ahead: 0,
      behind: 0,
      baseRef: 'origin/trunk',
    })
    const createdHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: created.path,
      encoding: 'utf8',
    }).trim()
    expect(createdHead).toBe(trunkTip)
  })

  it('falls back gracefully to local HEAD when offline / origin unreachable or when no origin remote exists (ENG-310)', async () => {
    // 1) Repo with an unreachable origin remote and no fetched remote-tracking refs
    const offlineRepo = makeGitRepo('main')
    execFileSync('git', ['remote', 'add', 'origin', '/nonexistent/supersonic-offline-remote.git'], {
      cwd: offlineRepo,
    })
    const offlineHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: offlineRepo,
      encoding: 'utf8',
    }).trim()

    const manager = new GitWorktreeManager()
    const handle = await manager.ensureWorktree({ repoRoot: offlineRepo, taskKey: 'ENG-330' })
    expect(handle.created).toBe(true)
    expect(handle.branchInfo).toEqual({
      status: 'created',
      ahead: 0,
      behind: 0,
      baseRef: 'main',
    })
    const wtHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: handle.path,
      encoding: 'utf8',
    }).trim()
    expect(wtHead).toBe(offlineHead)

    // 2) Repo whose remote disappears after clone while local HEAD advances offline -> uses fresher local HEAD
    const { remoteDir, localRepo } = makeRemoteBackedRepos('main')
    rmSync(remoteDir, { recursive: true, force: true })
    writeFileSync(join(localRepo, 'offline-local.txt'), 'local commit\n')
    execFileSync('git', ['add', 'offline-local.txt'], { cwd: localRepo })
    execFileSync('git', ['commit', '-m', 'offline local commit'], { cwd: localRepo })
    const localNewSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: localRepo,
      encoding: 'utf8',
    }).trim()

    const handle2 = await manager.ensureWorktree({ repoRoot: localRepo, taskKey: 'ENG-331' })
    expect(handle2.created).toBe(true)
    const wtHead2 = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: handle2.path,
      encoding: 'utf8',
    }).trim()
    expect(wtHead2).toBe(localNewSha)
    expect(existsSync(join(handle2.path, 'offline-local.txt'))).toBe(true)
  })

  it('auto-detects Git repositories accurately and supports non-git in-place runs without invoking git or bootstrap', async () => {
    const gitRepo = makeGitRepo('main')
    const nestedDir = join(gitRepo, 'docs', 'guides')
    mkdirSync(nestedDir, { recursive: true })

    const manager = new GitWorktreeManager()
    const wt = await manager.ensureWorktree({ repoRoot: gitRepo, taskKey: 'ENG-343' })

    expect(isGitRepository(gitRepo)).toBe(true)
    expect(isGitRepository(nestedDir)).toBe(true)
    expect(isGitRepository(wt.path)).toBe(true)

    const bareRepo = mkdtempSync(join(tmpdir(), 'supersonic-bare-'))
    tempDirs.push(bareRepo)
    execFileSync('git', ['init', '--bare'], { cwd: bareRepo })
    expect(isGitRepository(bareRepo)).toBe(false)

    const nonGitDir = mkdtempSync(join(tmpdir(), 'supersonic-nongit-'))
    tempDirs.push(nonGitDir)
    expect(isGitRepository(nonGitDir)).toBe(false)
    expect(isGitRepository(join(nonGitDir, 'missing-subdir'))).toBe(false)

    // inPlace: true in a non-git directory never invokes git or bootstrapCommand
    const markerFile = join(nonGitDir, '.bootstrap-should-not-run')
    const inPlaceHandle = await manager.ensureWorktree({
      repoRoot: nonGitDir,
      taskKey: 'CNT-10',
      inPlace: true,
      bootstrapCommand: `echo ran > "${markerFile}"`,
    })
    expect(inPlaceHandle).toEqual({
      path: nonGitDir,
      inPlace: true,
      created: false,
      bootstrapped: false,
    })
    expect(existsSync(markerFile)).toBe(false)

    // inPlace: false (or omitted) in a non-git directory fails fast with a clear actionable error
    await expect(
      manager.ensureWorktree({
        repoRoot: nonGitDir,
        taskKey: 'CNT-11',
        inPlace: false,
      }),
    ).rejects.toThrow(/not a Git repository.*"worktree": false/i)
  })
})
