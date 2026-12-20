import { resolve } from 'node:path'
import {
  sanitizeTaskKey,
  type EnsureWorktreeOptions,
  type RemoveWorktreeResult,
  type WorktreeHandle,
  type WorktreeProvider,
} from '@supersonic/core'

export type OrcaAgentStatus = 'idle' | 'working' | 'blocked' | 'crashed' | 'done'

export interface OrcaWorktreeInfo {
  readonly id: string
  readonly path: string
  readonly branch: string
  readonly repoRoot?: string
  readonly taskKey?: string
  readonly dirty?: boolean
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
  readonly api: OrcaMessageBridge
  readonly worktrees: OrcaWorktreesApi
  readonly agents: OrcaAgentsApi
  readonly events: OrcaEventsApi
  openExternal(url: string): Promise<void> | void
  notify?(input: OrcaNotificationInput): Promise<void> | void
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

  constructor(worktrees: OrcaWorktreesApi) {
    this.worktrees = worktrees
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

    const existing = await this.worktrees.list(options?.repoRoot)
    const matched = existing.find((item) => resolve(item.path) === resolve(worktreePath))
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
