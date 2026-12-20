import { execFile } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface EnsureWorktreeOptions {
  repoRoot: string
  taskKey: string
  inPlace?: boolean
  baseRef?: string
  bootstrapCommand?: string
}

export interface WorktreeHandle {
  path: string
  branch?: string
  inPlace: boolean
  created: boolean
  bootstrapped: boolean
}

export interface RemoveWorktreeResult {
  removed: boolean
  reason?: 'dirty' | 'in_place' | 'missing'
}

export interface WorktreeProvider {
  ensureWorktree(options: EnsureWorktreeOptions): Promise<WorktreeHandle>
  isClean(worktreePath: string): Promise<boolean>
  removeWorktree(
    worktreePath: string,
    options?: { repoRoot?: string; inPlace?: boolean },
  ): Promise<RemoveWorktreeResult>
}

export interface WorktreePathOptions {
  remotePosix?: boolean
  platform?: NodeJS.Platform
}

export function isPosixAbsolutePath(inputPath: string): boolean {
  const trimmed = inputPath.trim()
  return trimmed.startsWith('/') && !trimmed.startsWith('//')
}

export function normalizeRemotePosixPath(inputPath: string): string {
  const trimmed = inputPath.trim()
  if (!trimmed) {
    return '.'
  }
  const normalized = posix.normalize(trimmed)
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1)
  }
  return normalized
}

export function joinRemotePosixPath(basePath: string, ...segments: string[]): string {
  const normalizedBase = normalizeRemotePosixPath(basePath)
  const cleanedSegments = segments.map((segment) => segment.replaceAll('\\', '/'))
  return normalizeRemotePosixPath(posix.join(normalizedBase, ...cleanedSegments))
}

export function remoteWorktreeParentRepoRoot(worktreePath: string): string {
  return normalizeRemotePosixPath(
    posix.dirname(posix.dirname(posix.dirname(normalizeRemotePosixPath(worktreePath)))),
  )
}

export function sanitizeTaskKey(taskKey: string): string {
  const cleaned = taskKey.trim().replaceAll(/[^A-Za-z0-9._-]+/g, '-')
  return cleaned || 'task'
}

export function worktreePathForTask(
  repoRoot: string,
  taskKey: string,
  options: WorktreePathOptions = {},
): string {
  const safeKey = sanitizeTaskKey(taskKey)
  const platform = options.platform ?? process.platform
  const useRemotePosix =
    options.remotePosix === true || (platform === 'win32' && isPosixAbsolutePath(repoRoot))

  if (useRemotePosix) {
    return joinRemotePosixPath(repoRoot, '.supersonic', 'worktrees', safeKey)
  }

  return join(resolve(repoRoot), '.supersonic', 'worktrees', safeKey)
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout
}

async function runShellHook(cwd: string, command: string): Promise<void> {
  await execFileAsync('sh', ['-c', command], { cwd })
}

export class GitWorktreeManager implements WorktreeProvider {
  async ensureWorktree(options: EnsureWorktreeOptions): Promise<WorktreeHandle> {
    const repoRoot = resolve(options.repoRoot)
    if (options.inPlace) {
      return {
        path: repoRoot,
        inPlace: true,
        created: false,
        bootstrapped: false,
      }
    }

    const safeKey = sanitizeTaskKey(options.taskKey)
    const targetPath = worktreePathForTask(repoRoot, safeKey)
    const branch = `supersonic/${safeKey.toLowerCase()}`

    if (existsSync(targetPath)) {
      return {
        path: targetPath,
        branch,
        inPlace: false,
        created: false,
        bootstrapped: false,
      }
    }

    mkdirSync(dirname(targetPath), { recursive: true })

    const branchExists = await this.branchExists(repoRoot, branch)
    if (branchExists) {
      await runGit(repoRoot, ['worktree', 'add', targetPath, branch])
    } else {
      const baseRef = options.baseRef ?? 'HEAD'
      await runGit(repoRoot, ['worktree', 'add', '-b', branch, targetPath, baseRef])
    }

    let bootstrapped = false
    if (options.bootstrapCommand) {
      await runShellHook(targetPath, options.bootstrapCommand)
      bootstrapped = true
    }

    return {
      path: targetPath,
      branch,
      inPlace: false,
      created: true,
      bootstrapped,
    }
  }

  async isClean(worktreePath: string): Promise<boolean> {
    const output = await runGit(resolve(worktreePath), ['status', '--porcelain'])
    return output.trim().length === 0
  }

  async removeWorktree(
    worktreePath: string,
    options?: { repoRoot?: string; inPlace?: boolean },
  ): Promise<RemoveWorktreeResult> {
    const resolvedPath = resolve(worktreePath)
    if (options?.inPlace) {
      return { removed: false, reason: 'in_place' }
    }
    if (!existsSync(resolvedPath)) {
      return { removed: false, reason: 'missing' }
    }

    const clean = await this.isClean(resolvedPath)
    if (!clean) {
      return { removed: false, reason: 'dirty' }
    }

    const repoRoot = options?.repoRoot
      ? resolve(options.repoRoot)
      : dirname(dirname(dirname(resolvedPath)))
    await runGit(repoRoot, ['worktree', 'remove', resolvedPath])
    return { removed: true }
  }

  private async branchExists(repoRoot: string, branch: string): Promise<boolean> {
    try {
      await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
      return true
    } catch {
      return false
    }
  }
}
