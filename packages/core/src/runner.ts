import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { buildAgentLaunchSpec, type AgentLaunchSpec } from './agent-clients'
import type { CustomAgentTemplate, RoleRunnerConfig } from './config'
import { subscribeSep3415Events, type WorkspaceEvent } from './events'
import { McpClient, type ClaimTaskResponse } from './mcp-client'
import type { Osc7501Metadata, Osc7501State } from './terminal'
import { GitWorktreeManager, type WorktreeProvider } from './worktree'

const MAX_STDERR_TAIL_BYTES = 16_384
const MAX_STDERR_LINE_LENGTH = 240

export function redactStderrSecrets(input: string): string {
  return input
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]')
    .replace(/\b(Authorization\s*:\s*)(?:Bearer\s+)?[^\s,;'"`]+/gi, '$1[REDACTED]')
    .replace(
      /\b((?:supersonic|ss|sk|ghp|gho|ghu|ghs|github_pat|xox[baprs]|AIza)[A-Za-z0-9_-]{8,})\b/g,
      '[REDACTED]',
    )
    .replace(
      /\b([A-Za-z0-9_]*(?:token|api[_-]?key|secret|password|auth(?:orization)?)[A-Za-z0-9_]*\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1[REDACTED]',
    )
}

export function extractLastStderrLine(
  raw: string | null | undefined,
  maxLength = MAX_STDERR_LINE_LENGTH,
): string | undefined {
  if (!raw) {
    return undefined
  }
  const lines = raw.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim()
    if (trimmed) {
      const redacted = redactStderrSecrets(trimmed)
      if (redacted.length <= maxLength) {
        return redacted
      }
      return `${redacted.slice(0, Math.max(1, maxLength - 1))}…`
    }
  }
  return undefined
}

export interface WorkerTargetInfo {
  host: 'herdr' | 'rex' | 'standalone'
  target: string
  logPath?: string
  sessionId?: string
}

export interface SpawnedAgentExit {
  exitCode: number | null
  signal?: string | null
  stderr?: string | null
}

export interface SpawnedAgentHandle {
  pid?: number
  target?: WorkerTargetInfo
  waitForExit: () => Promise<SpawnedAgentExit>
}

export type AgentSpawner = (
  spec: AgentLaunchSpec,
) => Promise<SpawnedAgentHandle> | SpawnedAgentHandle

export function defaultAgentSpawner(spec: AgentLaunchSpec): SpawnedAgentHandle {
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: { ...process.env, ...spec.env },
    stdio: ['inherit', 'inherit', 'pipe'],
  })

  let stderrTail = ''
  child.stderr?.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    process.stderr.write(text)
    stderrTail += text
    if (stderrTail.length > MAX_STDERR_TAIL_BYTES) {
      stderrTail = stderrTail.slice(stderrTail.length - MAX_STDERR_TAIL_BYTES)
    }
  })

  return {
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    waitForExit: () =>
      new Promise((resolveExit) => {
        let settled = false
        const finish = (result: SpawnedAgentExit) => {
          if (settled) {
            return
          }
          settled = true
          resolveExit(result)
        }
        child.once('close', (code, sig) => {
          finish({
            exitCode: code,
            signal: sig,
            ...(stderrTail.length > 0 ? { stderr: stderrTail } : {}),
          })
        })
        child.once('error', (err) => {
          const combinedStderr = stderrTail.length > 0 ? stderrTail : err.message
          finish({
            exitCode: 1,
            signal: null,
            ...(combinedStderr ? { stderr: combinedStderr } : {}),
          })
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
  exitCode?: number | null
  lastStderrLine?: string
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
  private readonly pendingClaimsByRole = new Map<string, number>()
  private readonly drainingRoles = new Set<string>()
  private readonly drainAgainRoles = new Set<string>()
  private readonly lastLaunchByTaskId = new Map<string, number>()
  private readonly pausedRoles = new Map<string, RunnerPausedRole>()
  private readonly pendingCompletions = new Set<Promise<void>>()
  private runSignal?: AbortSignal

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
      this.scheduleDrainRole(role)
    }
    return resumed
  }

  async waitForIdle(): Promise<void> {
    while (this.pendingCompletions.size > 0) {
      const snapshot = [...this.pendingCompletions]
      await Promise.allSettled(snapshot)
    }
  }

  private countRoleUsage(role: string): number {
    let active = 0
    for (const slot of this.activeSlots.values()) {
      if (slot.role === role) {
        active += 1
      }
    }
    return active + (this.pendingClaimsByRole.get(role) ?? 0)
  }

  private adjustPendingClaims(role: string, delta: number): void {
    const next = (this.pendingClaimsByRole.get(role) ?? 0) + delta
    if (next <= 0) {
      this.pendingClaimsByRole.delete(role)
    } else {
      this.pendingClaimsByRole.set(role, next)
    }
  }

  private scheduleDrainRole(role: string): void {
    if (!this.options.roles[role] || this.pausedRoles.has(role) || this.runSignal?.aborted) {
      return
    }
    const task = this.drainRole(role)
      .then(() => undefined)
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        this.log(`Queue drain failed for role "${role}": ${msg}`)
      })
      .finally(() => {
        this.pendingCompletions.delete(task)
      })
    this.pendingCompletions.add(task)
  }

  async drainRole(role: string): Promise<number> {
    const roleConfig = this.options.roles[role]
    if (!roleConfig || this.pausedRoles.has(role) || this.runSignal?.aborted) {
      return 0
    }

    if (this.drainingRoles.has(role)) {
      this.drainAgainRoles.add(role)
      return 0
    }

    this.drainingRoles.add(role)
    let totalLaunched = 0

    try {
      do {
        this.drainAgainRoles.delete(role)

        while (
          !this.pausedRoles.has(role) &&
          !this.runSignal?.aborted &&
          this.countRoleUsage(role) < roleConfig.max_concurrency
        ) {
          const runId = randomUUID()
          const currentTime = this.now()
          this.adjustPendingClaims(role, 1)

          let claimed: ClaimTaskResponse
          try {
            claimed = await this.client.claimNext(
              this.options.projectId,
              this.options.boardId,
              role,
              runId,
              this.runSignal,
            )
          } catch (err) {
            this.adjustPendingClaims(role, -1)
            const msg = err instanceof Error ? err.message : String(err)
            this.log(`Skipping drain for role "${role}": claim_next failed (${msg})`)
            break
          }

          if (!claimed.task || claimed.outcome === 'empty' || claimed.outcome === 'blocked') {
            this.adjustPendingClaims(role, -1)
            break
          }

          const taskId = claimed.task.id
          if (this.activeSlots.has(taskId)) {
            this.adjustPendingClaims(role, -1)
            break
          }

          const lastLaunch = this.lastLaunchByTaskId.get(taskId)
          if (lastLaunch !== undefined && currentTime - lastLaunch < this.cooldownMs) {
            this.adjustPendingClaims(role, -1)
            this.log(`Cooldown active for ${taskId}; skipping duplicate launch.`)
            break
          }

          this.lastLaunchByTaskId.set(taskId, currentTime)
          try {
            await this.launchClaimedTask({
              role,
              roleConfig,
              claimed,
              taskId,
              runId,
              startedAt: currentTime,
            })
            totalLaunched += 1
          } finally {
            this.adjustPendingClaims(role, -1)
          }
        }
      } while (
        this.drainAgainRoles.has(role) &&
        !this.pausedRoles.has(role) &&
        !this.runSignal?.aborted
      )
    } finally {
      this.drainAgainRoles.delete(role)
      this.drainingRoles.delete(role)
    }

    return totalLaunched
  }

  async drainAllRoles(): Promise<number> {
    let launched = 0
    for (const role of Object.keys(this.options.roles)) {
      launched += await this.drainRole(role)
    }
    return launched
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

    if (this.countRoleUsage(role) >= roleConfig.max_concurrency) {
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
    this.adjustPendingClaims(role, 1)

    let claimed: ClaimTaskResponse
    try {
      claimed = await this.client.claimTask(
        this.options.projectId,
        this.options.boardId,
        taskId,
        runId,
      )
    } catch (err) {
      this.adjustPendingClaims(role, -1)
      const msg = err instanceof Error ? err.message : String(err)
      this.log(`Skipping ${taskId}: claim_task failed (${msg})`)
      return false
    }

    const fallbackTaskKey =
      typeof payload['task_key'] === 'string' ? payload['task_key'] : taskId.slice(0, 8)
    const fallbackTaskTitle =
      typeof payload['title'] === 'string' ? payload['title'] : fallbackTaskKey

    try {
      await this.launchClaimedTask({
        role,
        roleConfig,
        claimed,
        taskId,
        runId,
        startedAt: currentTime,
        fallbackTaskKey,
        fallbackTaskTitle,
      })
      return true
    } finally {
      this.adjustPendingClaims(role, -1)
    }
  }

  private async launchClaimedTask(params: {
    role: string
    roleConfig: RoleRunnerConfig
    claimed: ClaimTaskResponse
    taskId: string
    runId: string
    startedAt: number
    fallbackTaskKey?: string
    fallbackTaskTitle?: string
  }): Promise<void> {
    const { role, roleConfig, claimed, taskId, runId, startedAt } = params
    const taskKey = claimed.task?.key ?? params.fallbackTaskKey ?? taskId.slice(0, 8)
    const taskTitle = claimed.task?.title ?? params.fallbackTaskTitle ?? taskKey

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
      startedAt,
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
  }

  async run(signal?: AbortSignal, maxFallbackPolls?: number): Promise<void> {
    if (signal) {
      this.runSignal = signal
    } else {
      delete this.runSignal
    }
    if (this.options.updateNotice) {
      this.log(this.options.updateNotice)
    }
    this.notifyStatus('idle')
    try {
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
        onOpen: async () => {
          await this.drainAllRoles()
        },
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
    } finally {
      delete this.runSignal
    }
  }

  private async monitorSlot(slot: RunnerSlot, handle: SpawnedAgentHandle): Promise<void> {
    let shouldDrainNext = false
    try {
      const { exitCode, signal, stderr } = await handle.waitForExit()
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
        const lastStderrLine = extractLastStderrLine(stderr)

        this.pausedRoles.set(slot.role, {
          role: slot.role,
          taskId: slot.taskId,
          taskKey: slot.taskKey,
          runId: slot.runId,
          worktreePath: slot.worktreePath,
          reason,
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(lastStderrLine ? { lastStderrLine } : {}),
        })
        this.notifyStatus('blocked', {
          taskKey: slot.taskKey,
          role: slot.role,
          runId: slot.runId,
          reason,
        })
        const exitDetail =
          reason === 'crash_without_handoff'
            ? `, exit=${exitCode === null ? (signal ?? 'unknown') : String(exitCode)}`
            : ''
        const stderrDetail = lastStderrLine ? ` · stderr: ${lastStderrLine}` : ''
        this.log(
          `Paused role "${slot.role}" (${reason}${exitDetail}) for ${slot.taskKey}${stderrDetail}; preserved pane and worktree at ${slot.worktreePath}.`,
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
      shouldDrainNext = true
    } finally {
      this.activeSlots.delete(slot.taskId)
      this.notifyStateChange()
      if (shouldDrainNext && !this.pausedRoles.has(slot.role)) {
        this.scheduleDrainRole(slot.role)
      }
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
