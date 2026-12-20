import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  OrcaWorktreeProvider,
  branchNameForTask,
  extractTaskKeyFromBranch,
  isRemoteOrcaHost,
  isRemotePathUri,
  isRemoteWorktree,
  normalizeOrcaPath,
  orcaPathsEqual,
  type OrcaCreateWorktreeInput,
  type OrcaWorktreeInfo,
  type OrcaWorktreesApi,
} from './orca-host'

function createFakeOrcaWorktrees(initial: OrcaWorktreeInfo[] = []): {
  api: OrcaWorktreesApi
  createdInputs: OrcaCreateWorktreeInput[]
  removedPaths: string[]
  setClean: (path: string, clean: boolean) => void
} {
  const items = new Map<string, OrcaWorktreeInfo>()
  const cleanByPath = new Map<string, boolean>()
  const createdInputs: OrcaCreateWorktreeInput[] = []
  const removedPaths: string[] = []

  for (const wt of initial) {
    items.set(resolve(wt.path), wt)
    cleanByPath.set(resolve(wt.path), !wt.dirty)
  }

  const api: OrcaWorktreesApi = {
    list: async () => [...items.values()],
    create: async (input) => {
      createdInputs.push(input)
      const created: OrcaWorktreeInfo = {
        id: `wt-${input.taskKey.toLowerCase()}`,
        path: resolve(input.repoRoot, '.orca/worktrees', input.taskKey.toLowerCase()),
        branch: input.branch,
        repoRoot: input.repoRoot,
        taskKey: input.taskKey,
        dirty: false,
      }
      items.set(resolve(created.path), created)
      cleanByPath.set(resolve(created.path), true)
      return created
    },
    isClean: async (worktreePath) => cleanByPath.get(resolve(worktreePath)) ?? true,
    remove: async (worktreePath) => {
      const key = resolve(worktreePath)
      if (!items.has(key)) {
        return false
      }
      items.delete(key)
      removedPaths.push(key)
      return true
    },
  }

  return {
    api,
    createdInputs,
    removedPaths,
    setClean: (path, clean) => {
      cleanByPath.set(resolve(path), clean)
    },
  }
}

describe('OrcaWorktreeProvider', () => {
  it('formats and extracts Supersonic task branch names', () => {
    expect(branchNameForTask('ENG-135')).toBe('supersonic/eng-135')
    expect(extractTaskKeyFromBranch('supersonic/eng-135')).toBe('ENG-135')
    expect(extractTaskKeyFromBranch('main')).toBeUndefined()
  })

  it('delegates worktree creation to Orca native worktree API and reuses existing worktrees', async () => {
    const fake = createFakeOrcaWorktrees()
    const provider = new OrcaWorktreeProvider(fake.api)

    const first = await provider.ensureWorktree({
      repoRoot: '/tmp/demo-repo',
      taskKey: 'ENG-135',
      baseRef: 'main',
      bootstrapCommand: 'bun install',
    })

    expect(first.created).toBe(true)
    expect(first.inPlace).toBe(false)
    expect(first.bootstrapped).toBe(true)
    expect(first.branch).toBe('supersonic/eng-135')
    expect(fake.createdInputs).toHaveLength(1)

    const second = await provider.ensureWorktree({
      repoRoot: '/tmp/demo-repo',
      taskKey: 'ENG-135',
    })

    expect(second.created).toBe(false)
    expect(second.path).toBe(first.path)
    expect(fake.createdInputs).toHaveLength(1)
  })

  it('supports in-place opt-out without calling Orca worktree creation', async () => {
    const fake = createFakeOrcaWorktrees()
    const provider = new OrcaWorktreeProvider(fake.api)

    const handle = await provider.ensureWorktree({
      repoRoot: '/tmp/demo-repo',
      taskKey: 'ENG-135',
      inPlace: true,
    })

    expect(handle).toEqual({
      path: resolve('/tmp/demo-repo'),
      inPlace: true,
      created: false,
      bootstrapped: false,
    })
    expect(fake.createdInputs).toHaveLength(0)

    const removeInPlace = await provider.removeWorktree(handle.path, { inPlace: true })
    expect(removeInPlace).toEqual({ removed: false, reason: 'in_place' })
  })

  it('preserves dirty worktrees and removes clean worktrees safely', async () => {
    const existingPath = '/tmp/demo-repo/.orca/worktrees/eng-135'
    const fake = createFakeOrcaWorktrees([
      {
        id: 'wt-1',
        path: existingPath,
        branch: 'supersonic/eng-135',
        taskKey: 'ENG-135',
        dirty: true,
      },
    ])
    const provider = new OrcaWorktreeProvider(fake.api)

    expect(await provider.isClean(existingPath)).toBe(false)
    expect(await provider.removeWorktree(existingPath)).toEqual({
      removed: false,
      reason: 'dirty',
    })

    fake.setClean(existingPath, true)
    expect(await provider.removeWorktree(existingPath)).toEqual({ removed: true })
    expect(await provider.removeWorktree(existingPath)).toEqual({
      removed: false,
      reason: 'missing',
    })
  })

  it('detects remote SSH hosts and preserves remote POSIX paths verbatim across OSes', async () => {
    expect(isRemotePathUri('ssh://dev@linux-box/srv/repo')).toBe(true)
    expect(isRemotePathUri('/srv/repo')).toBe(false)

    expect(
      isRemoteOrcaHost({ workspaceRoot: '/srv/repo', remote: { kind: 'ssh', host: 'devbox' } }),
    ).toBe(true)
    expect(isRemoteOrcaHost({ workspaceRoot: '/srv/repo', sshHost: 'devbox' })).toBe(true)
    expect(isRemoteOrcaHost({ workspaceRoot: '/srv/repo', host: 'devbox' })).toBe(true)
    expect(isRemoteOrcaHost({ workspaceRoot: '/srv/repo', host: 'local' }, 'darwin')).toBe(false)
    expect(isRemoteOrcaHost({ workspaceRoot: '/srv/repo' }, 'win32')).toBe(true)
    expect(isRemoteWorktree({ path: '/srv/repo/.orca/worktrees/eng-160', sshHost: 'devbox' })).toBe(
      true,
    )

    expect(normalizeOrcaPath('/srv/repos/app/', { remote: true, platform: 'win32' })).toBe(
      '/srv/repos/app',
    )
    expect(normalizeOrcaPath('ssh://dev@box/srv/repos/app/', { platform: 'win32' })).toBe(
      'ssh://dev@box/srv/repos/app',
    )
    expect(
      orcaPathsEqual(
        '/srv/repos/app/.orca/worktrees/eng-160/',
        '/srv/repos/app/.orca/worktrees/eng-160',
        { remote: true, platform: 'win32' },
      ),
    ).toBe(true)

    const listedRoots: Array<string | undefined> = []
    const createdInputs: OrcaCreateWorktreeInput[] = []
    const checkedCleanPaths: string[] = []
    const removedPaths: string[] = []
    const remoteItems = new Map<string, OrcaWorktreeInfo>()

    const remoteApi: OrcaWorktreesApi = {
      list: async (repoRoot) => {
        listedRoots.push(repoRoot)
        return [...remoteItems.values()]
      },
      create: async (input) => {
        createdInputs.push(input)
        const wt: OrcaWorktreeInfo = {
          id: `remote-${input.taskKey.toLowerCase()}`,
          path: `${input.repoRoot}/.orca/worktrees/${input.taskKey.toLowerCase()}`,
          branch: input.branch,
          repoRoot: input.repoRoot,
          taskKey: input.taskKey,
          remote: { kind: 'ssh', host: 'linux-dev' },
        }
        remoteItems.set(wt.path, wt)
        return wt
      },
      isClean: async (worktreePath) => {
        checkedCleanPaths.push(worktreePath)
        return true
      },
      remove: async (worktreePath) => {
        removedPaths.push(worktreePath)
        return remoteItems.delete(worktreePath)
      },
    }

    // Simulate Windows Orca desktop connected to a Linux SSH host
    const provider = new OrcaWorktreeProvider(remoteApi, { remote: true, platform: 'win32' })

    const inPlace = await provider.ensureWorktree({
      repoRoot: '/srv/repos/supersonic/',
      taskKey: 'ENG-160',
      inPlace: true,
    })
    expect(inPlace.path).toBe('/srv/repos/supersonic')

    const created = await provider.ensureWorktree({
      repoRoot: '/srv/repos/supersonic',
      taskKey: 'ENG-160',
    })
    expect(created.path).toBe('/srv/repos/supersonic/.orca/worktrees/eng-160')
    expect(listedRoots[0]).toBe('/srv/repos/supersonic')
    expect(createdInputs[0]?.repoRoot).toBe('/srv/repos/supersonic')

    const clean = await provider.isClean('/srv/repos/supersonic/.orca/worktrees/eng-160')
    expect(clean).toBe(true)
    expect(checkedCleanPaths[0]).toBe('/srv/repos/supersonic/.orca/worktrees/eng-160')

    const removal = await provider.removeWorktree(
      '/srv/repos/supersonic/.orca/worktrees/eng-160/',
      { repoRoot: '/srv/repos/supersonic/' },
    )
    expect(removal).toEqual({ removed: true })
    expect(removedPaths).toEqual(['/srv/repos/supersonic/.orca/worktrees/eng-160'])
    expect(listedRoots[1]).toBe('/srv/repos/supersonic')
  })
})
