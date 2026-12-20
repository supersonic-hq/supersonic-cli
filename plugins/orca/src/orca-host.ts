import { resolve } from 'node:path'
import {
  isPosixAbsolutePath,
  normalizeRemotePosixPath,
  sanitizeTaskKey,
  type EnsureWorktreeOptions,
  type RemoveWorktreeResult,
  type WorktreeHandle,
  type WorktreeProvider,
} from '@supersonic/core'

export type OrcaAgentStatus = 'idle' | 'working' | 'blocked' | 'crashed' | 'done'

export interface OrcaRemoteInfo {
  readonly kind?: string
  readonly host?: string
  readonly user?: string
  readonly port?: number
  readonly platform?: NodeJS.Platform
}

export type OrcaRemoteMcpMode = 'streamable-http' | 'remote-cli' | 'missing'

export interface OrcaMcpServerConfig {
  readonly name: 'supersonic'
  readonly transport: 'streamable-http' | 'stdio'
  readonly url?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly headers?: Record<string, string>
  readonly authSource?: 'host-mcp-manager' | 'remote-cli' | 'none'
}

export interface OrcaRemoteMcpAuthStatus {
  readonly mode: OrcaRemoteMcpMode
  readonly endpoint?: string
  readonly hasHostAuth?: boolean
  readonly remoteSupersonicBin?: string
  readonly headers?: Record<string, string>
  readonly detail?: string
}

export interface OrcaMcpApi {
  resolveRemoteAuth?(input: {
    readonly endpoint: string
    readonly worktreePath: string
    readonly runId: string
    readonly taskKey: string
  }):
    | Promise<OrcaRemoteMcpAuthStatus | null | undefined>
    | OrcaRemoteMcpAuthStatus
    | null
    | undefined
}

export interface OrcaWorkspaceApi {
  readonly root?: string
  readonly remote?: boolean | OrcaRemoteInfo
  readonly sshHost?: string
  readonly host?: string
  readFile?(path: string): Promise<string | null | undefined> | string | null | undefined
}

export interface OrcaWorktreeInfo {
  readonly id: string
  readonly path: string
  readonly branch: string
  readonly repoRoot?: string
  readonly taskKey?: string
  readonly dirty?: boolean
  readonly remote?: boolean | OrcaRemoteInfo
  readonly sshHost?: string
  readonly host?: string
}

export interface OrcaCreateWorktreeInput {
  readonly repoRoot: string
  readonly branch: string
  readonly taskKey: string
  readonly baseRef?: string
  readonly bootstrapCommand?: string
}

export interface OrcaWorktreeEvent {
  readonly worktree: OrcaWorktreeInfo
}

export interface OrcaAgentStatusEvent {
  readonly agentId: string
  readonly worktreeId?: string
  readonly worktreePath?: string
  readonly taskKey?: string
  readonly runId?: string
  readonly status: OrcaAgentStatus
  readonly reason?: string
}

export interface OrcaLaunchAgentInput {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string>
  readonly worktreePath: string
  readonly taskKey: string
  readonly runId: string
  readonly remote?: boolean
  readonly mcpServer?: OrcaMcpServerConfig
}

export interface OrcaLaunchedAgent {
  readonly agentId: string
  readonly pid?: number
  waitForExit?: () => Promise<{ exitCode: number | null; signal?: string | null }>
}

export interface OrcaWorktreesApi {
  list(repoRoot?: string): Promise<readonly OrcaWorktreeInfo[]>
  create(input: OrcaCreateWorktreeInput): Promise<OrcaWorktreeInfo>
  isClean(worktreePath: string): Promise<boolean>
  remove(worktreePath: string): Promise<boolean>
  focus?(worktreePath: string, worktreeId?: string): Promise<void> | void
}

export interface OrcaAgentsApi {
  launch(input: OrcaLaunchAgentInput): Promise<OrcaLaunchedAgent>
}

export type OrcaEventUnsubscribe = () => void

export interface OrcaEventsApi {
  on(
    event: 'worktree.created',
    listener: (payload: OrcaWorktreeEvent) => void,
  ): OrcaEventUnsubscribe
  on(
    event: 'worktree.removed',
    listener: (payload: OrcaWorktreeEvent) => void,
  ): OrcaEventUnsubscribe
  on(
    event: 'agent.status.changed',
    listener: (payload: OrcaAgentStatusEvent) => void,
  ): OrcaEventUnsubscribe
}

export interface OrcaMessageBridge {
  send(message: unknown): void
  onMessage(listener: (message: unknown) => void): OrcaEventUnsubscribe
}

export interface OrcaNotificationInput {
  readonly title: string
  readonly body: string
  readonly severity?: 'info' | 'warning' | 'error'
}

export interface OrcaHostApi {
  readonly workspaceRoot: string
  readonly remote?: boolean | OrcaRemoteInfo
  readonly sshHost?: string
  readonly host?: string
  readonly workspace?: OrcaWorkspaceApi
  readonly mcp?: OrcaMcpApi
  readonly api: OrcaMessageBridge
  readonly worktrees: OrcaWorktreesApi
  readonly agents: OrcaAgentsApi
  readonly events: OrcaEventsApi
  readFile?(path: string): Promise<string | null | undefined> | string | null | undefined
  openExternal(url: string): Promise<void> | void
  notify?(input: OrcaNotificationInput): Promise<void> | void
}

export interface OrcaPathOptions {
  readonly remote?: boolean
  readonly platform?: NodeJS.Platform
}

export interface OrcaWorktreeProviderOptions {
  readonly remote?: boolean
  readonly platform?: NodeJS.Platform
}

const REMOTE_URI_SCHEME_RE = /^(?:ssh|orca-ssh|vscode-remote|sftp):\/\//i

export function isRemotePathUri(inputPath: string): boolean {
  return REMOTE_URI_SCHEME_RE.test(inputPath.trim())
}

function hasRemoteMetadata(meta?: {
  readonly remote?: boolean | OrcaRemoteInfo
  readonly sshHost?: string
  readonly host?: string
}): boolean {
  if (!meta) {
    return false
  }
  if (meta.remote === true || (typeof meta.remote === 'object' && meta.remote !== null)) {
    return true
  }
  if (typeof meta.sshHost === 'string' && meta.sshHost.trim().length > 0) {
    return true
  }
  if (typeof meta.host === 'string') {
    const normalized = meta.host.trim().toLowerCase()
    if (normalized.length > 0 && normalized !== 'local') {
      return true
    }
  }
  return false
}

export function isRemoteOrcaHost(
  host: Pick<OrcaHostApi, 'workspaceRoot' | 'remote' | 'sshHost' | 'host' | 'workspace'>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (hasRemoteMetadata(host) || hasRemoteMetadata(host.workspace)) {
    return true
  }
  if (
    isRemotePathUri(host.workspaceRoot) ||
    (host.workspace?.root ? isRemotePathUri(host.workspace.root) : false)
  ) {
    return true
  }
  return platform === 'win32' && isPosixAbsolutePath(host.workspaceRoot)
}

export function isRemoteWorktree(
  worktree: Pick<OrcaWorktreeInfo, 'path' | 'remote' | 'sshHost' | 'host'>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (hasRemoteMetadata(worktree) || isRemotePathUri(worktree.path)) {
    return true
  }
  return platform === 'win32' && isPosixAbsolutePath(worktree.path)
}

export function normalizeOrcaPath(inputPath: string, options: OrcaPathOptions = {}): string {
  const trimmed = inputPath.trim()
  const platform = options.platform ?? process.platform
  const isRemote =
    options.remote === true ||
    isRemotePathUri(trimmed) ||
    (platform === 'win32' && isPosixAbsolutePath(trimmed))

  if (isRemote) {
    if (isRemotePathUri(trimmed)) {
      return trimmed.length > 1 && trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed
    }
    return normalizeRemotePosixPath(trimmed)
  }

  return resolve(trimmed)
}

export function orcaPathsEqual(
  left: string,
  right: string,
  options: OrcaPathOptions = {},
): boolean {
  const platform = options.platform ?? process.platform
  const isRemote =
    options.remote === true ||
    isRemotePathUri(left) ||
    isRemotePathUri(right) ||
    (platform === 'win32' && (isPosixAbsolutePath(left) || isPosixAbsolutePath(right)))

  return (
    normalizeOrcaPath(left, { remote: isRemote, platform }) ===
    normalizeOrcaPath(right, { remote: isRemote, platform })
  )
}

export function branchNameForTask(taskKey: string): string {
  return `supersonic/${sanitizeTaskKey(taskKey).toLowerCase()}`
}

export function extractTaskKeyFromBranch(branch: string): string | undefined {
  const prefix = 'supersonic/'
  if (!branch.toLowerCase().startsWith(prefix)) {
    return undefined
  }
  const suffix = branch.slice(prefix.length).trim()
  return suffix ? suffix.toUpperCase() : undefined
}

export class OrcaWorktreeProvider implements WorktreeProvider {
  private readonly worktrees: OrcaWorktreesApi
  private readonly remote: boolean
  private readonly platform: NodeJS.Platform

  constructor(worktrees: OrcaWorktreesApi, options: OrcaWorktreeProviderOptions = {}) {
    this.worktrees = worktrees
    this.remote = options.remote ?? false
    this.platform = options.platform ?? process.platform
  }

  async ensureWorktree(options: EnsureWorktreeOptions): Promise<WorktreeHandle> {
    const repoRoot = normalizeOrcaPath(options.repoRoot, {
      remote: this.remote,
      platform: this.platform,
    })
    if (options.inPlace) {
      return {
        path: repoRoot,
        inPlace: true,
        created: false,
        bootstrapped: false,
      }
    }

    const safeKey = sanitizeTaskKey(options.taskKey)
    const branch = branchNameForTask(safeKey)
    const existing = await this.worktrees.list(repoRoot)
    const matched = existing.find(
      (item) =>
        item.branch.toLowerCase() === branch.toLowerCase() ||
        item.taskKey?.toLowerCase() === safeKey.toLowerCase(),
    )

    if (matched) {
      return {
        path: matched.path,
        branch: matched.branch,
        inPlace: false,
        created: false,
        bootstrapped: false,
      }
    }

    const created = await this.worktrees.create({
      repoRoot,
      branch,
      taskKey: safeKey,
      ...(options.baseRef ? { baseRef: options.baseRef } : {}),
      ...(options.bootstrapCommand ? { bootstrapCommand: options.bootstrapCommand } : {}),
    })

    return {
      path: created.path,
      branch: created.branch,
      inPlace: false,
      created: true,
      bootstrapped: Boolean(options.bootstrapCommand),
    }
  }

  async isClean(worktreePath: string): Promise<boolean> {
    return this.worktrees.isClean(worktreePath)
  }

  async removeWorktree(
    worktreePath: string,
    options?: { repoRoot?: string; inPlace?: boolean },
  ): Promise<RemoveWorktreeResult> {
    if (options?.inPlace) {
      return { removed: false, reason: 'in_place' }
    }

    const repoRoot = options?.repoRoot
      ? normalizeOrcaPath(options.repoRoot, {
          remote: this.remote,
          platform: this.platform,
        })
      : undefined
    const existing = await this.worktrees.list(repoRoot)
    const matched = existing.find((item) =>
      orcaPathsEqual(item.path, worktreePath, {
        remote: this.remote || isRemoteWorktree(item, this.platform),
        platform: this.platform,
      }),
    )
    if (!matched) {
      return { removed: false, reason: 'missing' }
    }

    const clean = await this.worktrees.isClean(matched.path)
    if (!clean) {
      return { removed: false, reason: 'dirty' }
    }

    const removed = await this.worktrees.remove(matched.path)
    return removed ? { removed: true } : { removed: false, reason: 'missing' }
  }
}
