import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const DEFAULT_WORKTREE_FETCH_THROTTLE_MS = 30_000
const DEFAULT_GIT_FETCH_TIMEOUT_MS = 15_000
const DEFAULT_GIT_PROBE_TIMEOUT_MS = 5_000

/**
 * Non-failing probe that returns `true` when `repoRoot` is inside a Git working tree
 * (including subdirectories and linked Git worktrees), and `false` for non-git directories,
 * bare repositories, missing directories, or when `git` is unavailable.
 */
export function isGitRepository(repoRoot: string): boolean {
  const resolvedRoot = resolve(repoRoot)
  if (!existsSync(resolvedRoot)) {
    return false
  }
  try {
    const stdout = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: resolvedRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: DEFAULT_GIT_PROBE_TIMEOUT_MS,
    })
    return stdout.trim() === 'true'
  } catch {
    return false
  }
}

export interface GitWorktreeManagerOptions {
  fetchThrottleMs?: number
  now?: () => number
}

export interface EnsureWorktreeOptions {
  repoRoot: string
  taskKey: string
  inPlace?: boolean
  baseRef?: string
  bootstrapCommand?: string
}

export interface WorktreeBranchInfo {
  status: 'created' | 'refreshed' | 'reused_unmerged' | 'reused_current'
  ahead: number
  behind: number
  baseRef: string
}

export interface WorktreeHandle {
  path: string
  branch?: string
  inPlace: boolean
  created: boolean
  bootstrapped: boolean
  branchInfo?: WorktreeBranchInfo
  notice?: string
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

async function runGit(cwd: string, args: string[], timeoutMs?: number): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
  })
  return stdout
}

async function runShellHook(cwd: string, command: string): Promise<void> {
  await execFileAsync('sh', ['-c', command], { cwd })
}

export class GitWorktreeManager implements WorktreeProvider {
  private readonly fetchThrottleMs: number
  private readonly now: () => number
  private readonly lastFetchAtByRepo = new Map<string, number>()
  private readonly lastFetchSucceededByRepo = new Map<string, boolean>()
  private readonly inflightFetchByRepo = new Map<string, Promise<boolean>>()
  private readonly isGitRepoByRoot = new Map<string, boolean>()

  constructor(options: GitWorktreeManagerOptions = {}) {
    this.fetchThrottleMs = options.fetchThrottleMs ?? DEFAULT_WORKTREE_FETCH_THROTTLE_MS
    this.now = options.now ?? (() => Date.now())
  }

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

    let insideGitRepo = this.isGitRepoByRoot.get(repoRoot)
    if (insideGitRepo === undefined) {
      insideGitRepo = isGitRepository(repoRoot)
      this.isGitRepoByRoot.set(repoRoot, insideGitRepo)
    }
    if (!insideGitRepo) {
      throw new Error(
        `Workspace is not a Git repository; cannot create an isolated worktree for ${options.taskKey}. Set "worktree": false in .supersonic/config.json or .supersonic/config.local.json, or initialize Git (${repoRoot}).`,
      )
    }

    const safeKey = sanitizeTaskKey(options.taskKey)
    const targetPath = worktreePathForTask(repoRoot, safeKey)
    const branch = `supersonic/${safeKey.toLowerCase()}`
    const baseRef = options.baseRef ?? (await this.resolveDefaultBaseRef(repoRoot))
    const baseLabel = await this.resolveBaseLabel(repoRoot, baseRef)

    if (existsSync(targetPath)) {
      let branchInfo: WorktreeBranchInfo | undefined
      let notice: string | undefined
      if (await this.branchExists(repoRoot, branch)) {
        const counts = await this.getBranchAheadBehind(repoRoot, baseRef, branch)
        if (counts) {
          if (counts.ahead > 0) {
            branchInfo = {
              status: 'reused_unmerged',
              ahead: counts.ahead,
              behind: counts.behind,
              baseRef: baseLabel,
            }
            notice = `Reused existing branch ${branch} (${String(counts.ahead)} ahead, ${String(counts.behind)} behind ${baseLabel})`
          } else {
            branchInfo = {
              status: 'reused_current',
              ahead: 0,
              behind: counts.behind,
              baseRef: baseLabel,
            }
          }
        }
      }
      return {
        path: targetPath,
        branch,
        inPlace: false,
        created: false,
        bootstrapped: false,
        ...(branchInfo ? { branchInfo } : {}),
        ...(notice ? { notice } : {}),
      }
    }

    mkdirSync(dirname(targetPath), { recursive: true })

    let branchInfo: WorktreeBranchInfo | undefined
    let notice: string | undefined
    const branchExists = await this.branchExists(repoRoot, branch)
    if (branchExists) {
      const counts = await this.getBranchAheadBehind(repoRoot, baseRef, branch)
      const checkedOutElsewhere = await this.isBranchCheckedOut(repoRoot, branch)
      if (counts !== null && counts.ahead === 0 && !checkedOutElsewhere) {
        if (counts.behind > 0) {
          await runGit(repoRoot, ['branch', '-f', branch, baseRef])
          branchInfo = {
            status: 'refreshed',
            ahead: 0,
            behind: counts.behind,
            baseRef: baseLabel,
          }
          notice = `Refreshed stale branch ${branch} to ${baseLabel} (was ${String(counts.behind)} behind, 0 ahead)`
        } else {
          branchInfo = {
            status: 'reused_current',
            ahead: 0,
            behind: 0,
            baseRef: baseLabel,
          }
        }
      } else if (counts !== null && counts.ahead > 0) {
        branchInfo = {
          status: 'reused_unmerged',
          ahead: counts.ahead,
          behind: counts.behind,
          baseRef: baseLabel,
        }
        notice = `Reused existing branch ${branch} (${String(counts.ahead)} ahead, ${String(counts.behind)} behind ${baseLabel})`
      }
      await runGit(repoRoot, ['worktree', 'add', targetPath, branch])
    } else {
      await runGit(repoRoot, ['worktree', 'add', '--no-track', '-b', branch, targetPath, baseRef])
      branchInfo = {
        status: 'created',
        ahead: 0,
        behind: 0,
        baseRef: baseLabel,
      }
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
      ...(branchInfo ? { branchInfo } : {}),
      ...(notice ? { notice } : {}),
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

  private async resolveDefaultBaseRef(repoRoot: string): Promise<string> {
    if (!(await this.hasOriginRemote(repoRoot))) {
      return 'HEAD'
    }

    const fetched = await this.fetchOriginThrottled(repoRoot)
    const remoteRef = await this.resolveOriginDefaultRef(repoRoot)
    if (!remoteRef) {
      return 'HEAD'
    }

    if (fetched) {
      return remoteRef
    }

    // Offline / fetch failed: still prefer a previously-fetched remote tracking ref
    // if local HEAD is strictly behind it; otherwise fall back gracefully to local HEAD.
    const headCounts = await this.getRefAheadBehind(repoRoot, remoteRef, 'HEAD')
    if (headCounts !== null && headCounts.ahead === 0 && headCounts.behind > 0) {
      return remoteRef
    }
    return 'HEAD'
  }

  private async hasOriginRemote(repoRoot: string): Promise<boolean> {
    try {
      const url = (await runGit(repoRoot, ['remote', 'get-url', 'origin'])).trim()
      return url.length > 0
    } catch {
      return false
    }
  }

  private async fetchOriginThrottled(repoRoot: string): Promise<boolean> {
    const inflight = this.inflightFetchByRepo.get(repoRoot)
    if (inflight) {
      return await inflight
    }

    const nowMs = this.now()
    const lastFetchAt = this.lastFetchAtByRepo.get(repoRoot)
    if (
      lastFetchAt !== undefined &&
      this.fetchThrottleMs > 0 &&
      nowMs - lastFetchAt < this.fetchThrottleMs
    ) {
      return this.lastFetchSucceededByRepo.get(repoRoot) ?? false
    }

    const fetchPromise = (async (): Promise<boolean> => {
      let succeeded = false
      try {
        await runGit(repoRoot, ['fetch', '--quiet', 'origin'], DEFAULT_GIT_FETCH_TIMEOUT_MS)
        succeeded = true
      } catch {
        succeeded = false
      } finally {
        this.lastFetchAtByRepo.set(repoRoot, this.now())
        this.lastFetchSucceededByRepo.set(repoRoot, succeeded)
        this.inflightFetchByRepo.delete(repoRoot)
      }
      return succeeded
    })()

    this.inflightFetchByRepo.set(repoRoot, fetchPromise)
    return await fetchPromise
  }

  private async resolveOriginDefaultRef(repoRoot: string): Promise<string | null> {
    try {
      const headRef = (
        await runGit(repoRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
      ).trim()
      if (headRef && (await this.commitRefExists(repoRoot, headRef))) {
        return headRef
      }
    } catch {
      // origin/HEAD not set; try common default branch tracking refs below
    }

    for (const candidate of ['origin/main', 'origin/master']) {
      if (await this.commitRefExists(repoRoot, `refs/remotes/${candidate}`)) {
        return candidate
      }
    }

    return null
  }

  private async commitRefExists(repoRoot: string, ref: string): Promise<boolean> {
    try {
      await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
      return true
    } catch {
      return false
    }
  }

  private async branchExists(repoRoot: string, branch: string): Promise<boolean> {
    try {
      await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
      return true
    } catch {
      return false
    }
  }

  private async resolveBaseLabel(repoRoot: string, baseRef: string): Promise<string> {
    if (baseRef !== 'HEAD') {
      return baseRef
    }
    try {
      const short = (await runGit(repoRoot, ['symbolic-ref', '--short', 'HEAD'])).trim()
      return short || 'HEAD'
    } catch {
      return 'HEAD'
    }
  }

  private async isBranchCheckedOut(repoRoot: string, branch: string): Promise<boolean> {
    try {
      const output = await runGit(repoRoot, ['worktree', 'list', '--porcelain'])
      const targetRef = `branch refs/heads/${branch}`
      return output.split(/\r?\n/).some((line) => line.trim() === targetRef)
    } catch {
      return false
    }
  }

  private async getBranchAheadBehind(
    repoRoot: string,
    baseRef: string,
    branch: string,
  ): Promise<{ ahead: number; behind: number } | null> {
    return await this.getRefAheadBehind(repoRoot, baseRef, `refs/heads/${branch}`)
  }

  private async getRefAheadBehind(
    repoRoot: string,
    baseRef: string,
    targetRef: string,
  ): Promise<{ ahead: number; behind: number } | null> {
    try {
      const output = await runGit(repoRoot, [
        'rev-list',
        '--left-right',
        '--count',
        `${baseRef}...${targetRef}`,
      ])
      const parts = output.trim().split(/\s+/)
      if (parts.length !== 2) {
        return null
      }
      const behind = Number.parseInt(parts[0]!, 10)
      const ahead = Number.parseInt(parts[1]!, 10)
      if (Number.isNaN(behind) || Number.isNaN(ahead)) {
        return null
      }
      return { ahead, behind }
    } catch {
      return null
    }
  }
}
