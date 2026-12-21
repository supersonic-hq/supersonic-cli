import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { buildAgentLaunchSpec, type AgentLaunchSpec } from './agent-clients'
import type { CustomAgentTemplate, RoleRunnerConfig } from './config'
import { subscribeSep3415Events, type WorkspaceEvent } from './events'
import { McpClient, type BoardSnapshot } from './mcp-client'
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
  pid?: number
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
  dispatchedStatus?: string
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
  private readonly operatorStoppedTaskIds = new Set<string>()
  private readonly drainingRoles = new Set<string>()
  private readonly drainAgainRoles = new Set<string>()
  private readonly lastLaunchByTaskRole = new Map<string, number>()
  private readonly deferredClaimableRolesByTaskId = new Map<string, Set<string>>()
  private readonly pausedRoles = new Map<string, RunnerPausedRole>()
  private readonly pendingCompletions = new Set<Promise<void>>()
  private lastBoardStatuses: BoardSnapshot['board']['statuses'] = {}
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

  markWorkerStopped(taskId: string): boolean {
    if (!this.activeSlots.has(taskId)) {
      return false
    }
    this.operatorStoppedTaskIds.add(taskId)
    return true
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
      await Promise.allSettled(this.pendingCompletions)
    }
  }

  private cooldownKey(taskId: string, role: string): string {
    return `${taskId}:${role}`
  }

  private countRoleUsage(role: string): number {
    let active = 0
    for (const slot of this.activeSlots.values()) {
      if (slot.role === role) {
        active += 1
      }
    }
    return active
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

        if (
          this.pausedRoles.has(role) ||
          this.runSignal?.aborted ||
          this.countRoleUsage(role) >= roleConfig.max_concurrency
        ) {
          break
        }

        totalLaunched += await this.drainClaimableTasks(role)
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
    return await this.drainClaimableTasks()
  }

  async drainClaimableTasks(roleFilter?: string): Promise<number> {
    if (this.runSignal?.aborted) {
      return 0
    }

    const rolesToCheck = roleFilter
      ? [roleFilter].filter((r) => Boolean(this.options.roles[r]))
      : Object.keys(this.options.roles)

    const hasCapacity = rolesToCheck.some((role) => {
      const cfg = this.options.roles[role]
      if (!cfg || this.pausedRoles.has(role)) {
        return false
      }
      return this.countRoleUsage(role) < cfg.max_concurrency
    })
    if (!hasCapacity) {
      return 0
    }

    let snapshot
    try {
      snapshot = await this.client.openBoard(
        this.options.projectId,
        this.options.boardId,
        this.runSignal,
      )
    } catch {
      return 0
    }

    this.lastBoardStatuses = snapshot.board.statuses

    let launchedCount = 0
    for (const task of snapshot.tasks) {
      if (this.runSignal?.aborted) {
        break
      }
      const statusMeta = snapshot.board.statuses[task.status]
      if (statusMeta?.kind !== 'claimable') {
        continue
      }
      if (task.leased || task.lease_run) {
        continue
      }
      if (task.assignee_kind === 'human') {
        continue
      }
      if (task.blockers.length > 0) {
        continue
      }
      const role = task.role ?? statusMeta.role ?? undefined
      if (!role || (roleFilter && role !== roleFilter)) {
        continue
      }
      if (!this.options.roles[role]) {
        continue
      }

      try {
        const launched = await this.dispatchClaimableTask({
          taskId: task.id,
          role,
          taskKey: task.key,
          taskTitle: task.title,
          status: task.status,
          ...(task.checkpoint ? { checkpoint: task.checkpoint } : {}),
        })
        if (launched) {
          launchedCount += 1
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        this.log(`Skipping ${task.key}: failed to launch (${msg})`)
      }
    }

    return launchedCount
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

    const taskKey =
      typeof payload['task_key'] === 'string' ? payload['task_key'] : taskId.slice(0, 8)
    const taskTitle = typeof payload['title'] === 'string' ? payload['title'] : taskKey
    const checkpoint = typeof payload['checkpoint'] === 'string' ? payload['checkpoint'] : undefined
    const status = typeof payload['status'] === 'string' ? payload['status'] : undefined

    return await this.dispatchClaimableTask({
      taskId,
      role,
      taskKey,
      taskTitle,
      ...(status ? { status } : {}),
      ...(checkpoint ? { checkpoint } : {}),
    })
  }

  private async dispatchClaimableTask(candidate: {
    taskId: string
    role: string
    taskKey: string
    taskTitle: string
    status?: string
    checkpoint?: string | null
  }): Promise<boolean> {
    const { taskId, role, taskKey, taskTitle, status, checkpoint } = candidate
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

    const activeSlot = this.activeSlots.get(taskId)
    if (activeSlot) {
      if (activeSlot.role !== role) {
        let deferred = this.deferredClaimableRolesByTaskId.get(taskId)
        if (!deferred) {
          deferred = new Set<string>()
          this.deferredClaimableRolesByTaskId.set(taskId, deferred)
        }
        deferred.add(role)
      }
      return false
    }

    const cooldownKey = this.cooldownKey(taskId, role)
    const lastLaunch = this.lastLaunchByTaskRole.get(cooldownKey)
    const currentTime = this.now()
    if (lastLaunch !== undefined && currentTime - lastLaunch < this.cooldownMs) {
      this.log(`Cooldown active for ${taskId} (${role}); skipping duplicate launch.`)
      return false
    }

    this.lastLaunchByTaskRole.set(cooldownKey, currentTime)
    const runId = randomUUID()

    const slot: RunnerSlot = {
      role,
      agent: roleConfig.agent,
      taskId,
      taskKey,
      runId,
      worktreePath: this.options.repoRoot,
      inPlace: !roleConfig.worktree,
      startedAt: currentTime,
      ...(status ? { dispatchedStatus: status } : {}),
    }
    this.activeSlots.set(taskId, slot)

    let spawned: SpawnedAgentHandle
    try {
      const worktree = await this.worktreeProvider.ensureWorktree({
        repoRoot: this.options.repoRoot,
        taskKey,
        inPlace: !roleConfig.worktree,
        ...(this.options.worktreeBootstrap
          ? { bootstrapCommand: this.options.worktreeBootstrap }
          : {}),
      })
      slot.worktreePath = worktree.path
      slot.inPlace = worktree.inPlace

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
          ...(checkpoint ? { checkpoint } : {}),
        },
        ...(this.options.homeDir ? { homeDir: this.options.homeDir } : {}),
        workspaceDir: this.options.repoRoot,
        ...(this.options.supersonicBin ? { supersonicBin: this.options.supersonicBin } : {}),
        ...(this.options.customTemplates ? { customTemplates: this.options.customTemplates } : {}),
      })

      this.notifyStatus('working', { taskKey, role, runId })
      spawned = await this.spawner(launchSpec)
    } catch (err) {
      this.activeSlots.delete(taskId)
      this.deferredClaimableRolesByTaskId.delete(taskId)
      this.notifyStateChange()
      throw err
    }

    if (spawned.target) {
      slot.target =
        spawned.pid !== undefined && spawned.target.pid === undefined
          ? { ...spawned.target, pid: spawned.pid }
          : spawned.target
    }
    this.log(
      `Dispatched ${taskKey} (${role} · ${roleConfig.agent})${slot.target ? ` → ${slot.target.host}:${slot.target.target}` : ''}.`,
    )
    this.notifyStateChange()
    const completion = this.monitorSlot(slot, spawned).finally(() => {
      this.pendingCompletions.delete(completion)
    })
    this.pendingCompletions.add(completion)
    return true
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
    let handoffTargetRole: string | undefined
    let leasedByOther = false
    try {
      const { exitCode, signal, stderr } = await handle.waitForExit()
      if (signal === 'DETACHED') {
        return
      }
      if (this.operatorStoppedTaskIds.delete(slot.taskId)) {
        this.notifyStatus('idle', {
          taskKey: slot.taskKey,
          role: slot.role,
          runId: slot.runId,
          reason: 'operator_stopped',
        })
        this.log(
          `Stopped worker for ${slot.taskKey} (operator request); preserved worktree at ${slot.worktreePath}.`,
        )
        return
      }
      let taskStatus: string | undefined
      let taskAssigneeKind: string | null | undefined
      let taskBlockers: string[] = []
      let detailBoardStatuses: BoardSnapshot['board']['statuses'] | undefined
      let stillLeasedByUs = false
      let otherLeaseRun: string | null = null

      try {
        const detail = await this.client.readTask(
          this.options.projectId,
          this.options.boardId,
          slot.taskId,
        )
        taskStatus = detail.task.status
        handoffTargetRole = detail.task.role ?? undefined
        taskAssigneeKind = detail.task.assignee_kind
        taskBlockers = detail.task.blockers
        if (detail.board?.statuses) {
          detailBoardStatuses = detail.board.statuses
          this.lastBoardStatuses = detail.board.statuses
        }
        stillLeasedByUs = detail.task.lease_run === slot.runId
        if (!stillLeasedByUs) {
          if (detail.task.lease_run && detail.task.lease_run !== slot.runId) {
            leasedByOther = true
            otherLeaseRun = detail.task.lease_run
          } else if (detail.task.leased === true) {
            leasedByOther = true
          }
        }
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

      if (leasedByOther) {
        shouldDrainNext = true
        this.notifyStatus('idle', {
          taskKey: slot.taskKey,
          role: slot.role,
          runId: slot.runId,
          reason: 'task_locked',
        })
        const removal = await this.worktreeProvider.removeWorktree(slot.worktreePath, {
          repoRoot: this.options.repoRoot,
          inPlace: slot.inPlace,
        })
        this.log(
          `Task ${slot.taskKey} already claimed by another worker${otherLeaseRun ? ` (${otherLeaseRun})` : ''}; cleaned up slot without pausing "${slot.role}"${removal.removed ? ' and removed clean worktree' : ''}.`,
        )
        return
      }

      const boardStatuses = detailBoardStatuses ?? this.lastBoardStatuses
      const statusMeta = taskStatus ? boardStatuses[taskStatus] : undefined
      const effectiveRole = handoffTargetRole ?? statusMeta?.role ?? undefined
      const isHumanAssigned = taskAssigneeKind === 'human'
      const hasBlockers = taskBlockers.length > 0
      const sameDispatchedStage =
        slot.dispatchedStatus !== undefined && taskStatus === slot.dispatchedStatus
      const stillInClaimableStage = statusMeta?.kind === 'claimable'
      const remainedUnclaimed =
        !isHumanAssigned &&
        effectiveRole === slot.role &&
        (sameDispatchedStage || stillInClaimableStage)

      if (hasBlockers || remainedUnclaimed) {
        this.notifyStatus('idle', {
          taskKey: slot.taskKey,
          role: slot.role,
          runId: slot.runId,
          reason: hasBlockers ? 'task_blocked' : 'exit_without_claim',
        })
        const removal = await this.worktreeProvider.removeWorktree(slot.worktreePath, {
          repoRoot: this.options.repoRoot,
          inPlace: slot.inPlace,
        })
        const worktreeNote = removal.removed
          ? 'removed clean worktree'
          : `preserved worktree (${removal.reason ?? 'preserved'})`
        if (hasBlockers) {
          this.log(
            `Worker for ${slot.taskKey} exited without claiming (task blocked by prerequisites: ${taskBlockers.join(', ')}); ${worktreeNote}.`,
          )
        } else {
          this.log(
            `Worker for ${slot.taskKey} exited without claiming or handing off (still unclaimed in "${taskStatus ?? 'claimable'}" for "${slot.role}"); ${worktreeNote}.`,
          )
        }
        return
      }

      shouldDrainNext = true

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
      this.operatorStoppedTaskIds.delete(slot.taskId)
      const deferredRoles = this.deferredClaimableRolesByTaskId.get(slot.taskId)
      this.deferredClaimableRolesByTaskId.delete(slot.taskId)
      this.activeSlots.delete(slot.taskId)
      this.notifyStateChange()
      if (shouldDrainNext) {
        if (!leasedByOther) {
          if (handoffTargetRole && handoffTargetRole !== slot.role) {
            this.lastLaunchByTaskRole.delete(this.cooldownKey(slot.taskId, handoffTargetRole))
          }
          if (deferredRoles) {
            for (const deferredRole of deferredRoles) {
              if (deferredRole !== slot.role) {
                this.lastLaunchByTaskRole.delete(this.cooldownKey(slot.taskId, deferredRole))
              }
            }
          }
        }

        const rolesToDrain = new Set<string>()
        if (handoffTargetRole && this.options.roles[handoffTargetRole]) {
          rolesToDrain.add(handoffTargetRole)
        }
        if (deferredRoles) {
          for (const deferredRole of deferredRoles) {
            if (this.options.roles[deferredRole]) {
              rolesToDrain.add(deferredRole)
            }
          }
        }
        rolesToDrain.add(slot.role)
        for (const role of Object.keys(this.options.roles)) {
          rolesToDrain.add(role)
        }
        for (const role of rolesToDrain) {
          this.scheduleDrainRole(role)
        }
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
