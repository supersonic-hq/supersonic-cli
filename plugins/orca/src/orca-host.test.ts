import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  OrcaWorktreeProvider,
  branchNameForTask,
  extractTaskKeyFromBranch,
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
})
