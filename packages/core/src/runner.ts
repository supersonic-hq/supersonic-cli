import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { buildAgentLaunchSpec, type AgentLaunchSpec } from './agent-clients'
import type { CustomAgentTemplate, RoleRunnerConfig } from './config'
import { subscribeSep3415Events, type WorkspaceEvent } from './events'
import { McpClient } from './mcp-client'
import type { Osc7501Metadata, Osc7501State } from './terminal'
import { GitWorktreeManager, type WorktreeProvider } from './worktree'

export interface WorkerTargetInfo {
  host: 'herdr' | 'rex' | 'standalone'
  target: string
  logPath?: string
  sessionId?: string
}

export interface SpawnedAgentHandle {
  pid?: number
  target?: WorkerTargetInfo
  waitForExit: () => Promise<{ exitCode: number | null; signal?: string | null }>
}

export type AgentSpawner = (
  spec: AgentLaunchSpec,
) => Promise<SpawnedAgentHandle> | SpawnedAgentHandle

export function defaultAgentSpawner(spec: AgentLaunchSpec): SpawnedAgentHandle {
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: { ...process.env, ...spec.env },
    stdio: 'inherit',
  })

  return {
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    waitForExit: () =>
      new Promise((resolveExit) => {
        child.once('exit', (code, sig) => {
          resolveExit({ exitCode: code, signal: sig })
        })
        child.once('error', () => {
          resolveExit({ exitCode: 1, signal: null })
        })
      }),
  }
}

export interface RunnerSlot {
  role: string
  agent: string
  taskId: string
  taskKey: string
  runId: string
  worktreePath: string
  inPlace: boolean
  startedAt: number
  target?: WorkerTargetInfo
}

export interface RunnerPausedRole {
  role: string
  taskId: string
  taskKey: string
  runId: string
  worktreePath: string
  reason: 'blocked' | 'crash_without_handoff' | 'exit_without_handoff'
}

export interface QueueRunnerOptions {
  endpoint: string
  token: string
  projectId: string
  boardId: string
  repoRoot: string
  homeDir?: string
  roles: Record<string, RoleRunnerConfig>
  cooldownMs?: number
  worktreeBootstrap?: string
  customTemplates?: Record<string, CustomAgentTemplate>
  supersonicBin?: string
  worktreeProvider?: WorktreeProvider
  spawner?: AgentSpawner
  now?: () => number
  updateNotice?: string
  waitForIdleOnAbort?: boolean
  onLog?: (message: string) => void
  onStateChange?: () => void
  onStatusChange?: (state: Osc7501State, meta?: Osc7501Metadata) => void
}

export class AutonomousQueueRunner {
  private readonly options: QueueRunnerOptions
  private readonly client: McpClient
  private readonly worktreeProvider: WorktreeProvider
  private readonly spawner: AgentSpawner
  private readonly now: () => number
  private readonly cooldownMs: number

  private readonly activeSlots = new Map<string, RunnerSlot>()
  private readonly lastLaunchByTaskId = new Map<string, number>()
  private readonly pausedRoles = new Map<string, RunnerPausedRole>()
  private readonly pendingCompletions = new Set<Promise<void>>()

  constructor(options: QueueRunnerOptions) {
    this.options = options
    this.client = new McpClient({ endpoint: options.endpoint, token: options.token })
    this.worktreeProvider = options.worktreeProvider ?? new GitWorktreeManager()
    this.spawner = options.spawner ?? defaultAgentSpawner
    this.now = options.now ?? (() => Date.now())
    this.cooldownMs = options.cooldownMs ?? 30_000
  }

  getActiveSlots(): RunnerSlot[] {
    return [...this.activeSlots.values()]
  }

  getPausedRoles(): RunnerPausedRole[] {
    return [...this.pausedRoles.values()]
  }

  resumeRole(role: string): boolean {
    const resumed = this.pausedRoles.delete(role)
    if (resumed) {
      this.log(`Resumed role "${role}".`)
      this.notifyStateChange()
    }
    return resumed
  }

  async waitForIdle(): Promise<void> {
    await Promise.allSettled(this.pendingCompletions)
  }

  async handleClaimableEvent(event: WorkspaceEvent): Promise<boolean> {
    if (event.event !== 'task.claimable') {
      return false
    }

    const payload = event.payload
    const taskId = typeof payload['task_id'] === 'string' ? payload['task_id'] : undefined
    const role = typeof payload['role'] === 'string' ? payload['role'] : undefined
    const eventBoardId = typeof payload['board_id'] === 'string' ? payload['board_id'] : undefined

    if (!taskId || !role) {
      return false
    }
    if (eventBoardId && eventBoardId !== this.options.boardId) {
      return false
    }

    const roleConfig = this.options.roles[role]
    if (!roleConfig) {
      return false
    }

    if (this.pausedRoles.has(role)) {
      this.log(`Role "${role}" is paused; skipping ${taskId} (no retry loop).`)
      return false
    }

    const activeForRole = [...this.activeSlots.values()].filter((s) => s.role === role).length
    if (activeForRole >= roleConfig.max_concurrency) {
      return false
    }

    if (this.activeSlots.has(taskId)) {
      return false
    }

    const lastLaunch = this.lastLaunchByTaskId.get(taskId)
    const currentTime = this.now()
    if (lastLaunch !== undefined && currentTime - lastLaunch < this.cooldownMs) {
      this.log(`Cooldown active for ${taskId}; skipping duplicate launch.`)
      return false
    }

    this.lastLaunchByTaskId.set(taskId, currentTime)
    const runId = randomUUID()

    let claimed
    try {
      claimed = await this.client.claimTask(
        this.options.projectId,
        this.options.boardId,
        taskId,
        runId,
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.log(`Skipping ${taskId}: claim_task failed (${msg})`)
      return false
    }

    const taskKey =
      claimed.task?.key ??
      (typeof payload['task_key'] === 'string' ? payload['task_key'] : taskId.slice(0, 8))
    const taskTitle =
      claimed.task?.title ?? (typeof payload['title'] === 'string' ? payload['title'] : taskKey)

    const worktree = await this.worktreeProvider.ensureWorktree({
      repoRoot: this.options.repoRoot,
      taskKey,
      inPlace: !roleConfig.worktree,
      ...(this.options.worktreeBootstrap
        ? { bootstrapCommand: this.options.worktreeBootstrap }
        : {}),
    })

    const launchSpec = buildAgentLaunchSpec({
      agent: roleConfig.agent,
      task: {
        projectId: this.options.projectId,
        boardId: this.options.boardId,
        taskId,
        taskKey,
        taskTitle,
        role,
        runId,
        worktreePath: worktree.path,
        ...(claimed.task?.checkpoint ? { checkpoint: claimed.task.checkpoint } : {}),
      },
      ...(this.options.homeDir ? { homeDir: this.options.homeDir } : {}),
      workspaceDir: this.options.repoRoot,
      ...(this.options.supersonicBin ? { supersonicBin: this.options.supersonicBin } : {}),
      ...(this.options.customTemplates ? { customTemplates: this.options.customTemplates } : {}),
    })

    const slot: RunnerSlot = {
      role,
      agent: roleConfig.agent,
      taskId,
      taskKey,
      runId,
      worktreePath: worktree.path,
      inPlace: worktree.inPlace,
      startedAt: currentTime,
    }
    this.activeSlots.set(taskId, slot)
    this.notifyStatus('working', { taskKey, role, runId })

    const spawned = await this.spawner(launchSpec)
    if (spawned.target) {
      slot.target = spawned.target
    }
    this.log(
      `Claimed ${taskKey} (${role} · ${roleConfig.agent})${slot.target ? ` → ${slot.target.host}:${slot.target.target}` : ''}.`,
    )
    this.notifyStateChange()
    const completion = this.monitorSlot(slot, spawned).finally(() => {
      this.pendingCompletions.delete(completion)
    })
    this.pendingCompletions.add(completion)
    return true
  }

  async run(signal?: AbortSignal, maxFallbackPolls?: number): Promise<void> {
    if (this.options.updateNotice) {
      this.log(this.options.updateNotice)
    }
    this.notifyStatus('idle')
    await subscribeSep3415Events({
      endpoint: this.options.endpoint,
      token: this.options.token,
      events: ['task.claimable'],
      arguments: {
        project_id: this.options.projectId,
        board_id: this.options.boardId,
      },
      ...(signal ? { signal } : {}),
      ...(maxFallbackPolls !== undefined ? { maxFallbackPolls } : {}),
      onEvent: async (ev) => {
        await this.handleClaimableEvent(ev)
      },
      onRevoked: (reason) => {
        this.notifyStatus('error', { reason })
        this.log(`Runner stopped: ${reason}`)
      },
    })
    if (this.options.waitForIdleOnAbort !== false || !signal?.aborted) {
      await this.waitForIdle()
    }
  }

  private async monitorSlot(slot: RunnerSlot, handle: SpawnedAgentHandle): Promise<void> {
    try {
      const { exitCode, signal } = await handle.waitForExit()
      if (signal === 'DETACHED') {
        return
      }
      let taskStatus: string | undefined
      let stillLeasedByUs = false

      try {
        const detail = await this.client.readTask(
          this.options.projectId,
          this.options.boardId,
          slot.taskId,
        )
        taskStatus = detail.task.status
        stillLeasedByUs = detail.task.lease_run === slot.runId
      } catch {
        stillLeasedByUs = true
      }

      const isBlocked = taskStatus?.toLowerCase() === 'blocked'
      const crashed = exitCode !== 0

      if (isBlocked || crashed || stillLeasedByUs) {
        const reason: RunnerPausedRole['reason'] = isBlocked
          ? 'blocked'
          : crashed
            ? 'crash_without_handoff'
            : 'exit_without_handoff'

        this.pausedRoles.set(slot.role, {
          role: slot.role,
          taskId: slot.taskId,
          taskKey: slot.taskKey,
          runId: slot.runId,
          worktreePath: slot.worktreePath,
          reason,
        })
        this.notifyStatus('blocked', {
          taskKey: slot.taskKey,
          role: slot.role,
          runId: slot.runId,
          reason,
        })
        this.log(
          `Paused role "${slot.role}" (${reason}) for ${slot.taskKey}; preserved pane and worktree at ${slot.worktreePath}.`,
        )
        return
      }

      this.notifyStatus('done', {
        taskKey: slot.taskKey,
        role: slot.role,
        runId: slot.runId,
      })

      const removal = await this.worktreeProvider.removeWorktree(slot.worktreePath, {
        repoRoot: this.options.repoRoot,
        inPlace: slot.inPlace,
      })
      if (removal.removed) {
        this.log(`Removed clean worktree for ${slot.taskKey} after handoff.`)
      } else {
        this.log(
          `Preserved worktree for ${slot.taskKey} (${removal.reason ?? 'preserved'}) after handoff.`,
        )
      }
    } finally {
      this.activeSlots.delete(slot.taskId)
      this.notifyStateChange()
    }
  }

  private log(message: string): void {
    this.options.onLog?.(message)
  }

  private notifyStateChange(): void {
    this.options.onStateChange?.()
  }

  private notifyStatus(state: Osc7501State, meta?: Osc7501Metadata): void {
    this.options.onStatusChange?.(state, meta)
  }
}
