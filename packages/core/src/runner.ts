import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { buildAgentLaunchSpec, type AgentLaunchMode, type AgentLaunchSpec } from './agent-clients'
import type { AgentPermissionMode, CustomAgentTemplate, RoleRunnerConfig } from './config'
import { subscribeSep3415Events, type WorkspaceEvent } from './events'
import { SupersonicRestClient } from './rest-client'
import {
  DEFAULT_RUNNER_COOLDOWN_MS,
  DEFAULT_UNCLAIMED_STARTUP_TIMEOUT_MS,
  abortDispatch,
  beginRoleDrain,
  consumePendingRoleRedrain,
  countRoleActiveSlots,
  createInitialRunnerState,
  evaluateInteractiveSlotObservation,
  finishRoleDrain,
  getTrippedCircuitBreakers,
  hasRoleCapacity,
  isTaskClaimable,
  markSlotOperatorStopped,
  resolveSlotExit,
  resumePausedRole,
  tryBeginDispatch,
  updateBoardStatuses,
  updateSlotDetails,
  type RunnerFsmConfig,
  type RunnerPausedRole,
  type RunnerSlot,
  type RunnerState,
  type SlotExitTaskObservation,
  type TaskCircuitBreakerEntry,
  type WorkerTargetInfo,
} from './runner-state'
import type { Osc7501Metadata, Osc7501State } from './terminal'
import { GitWorktreeManager, type WorktreeProvider } from './worktree'

export type { RunnerPausedRole, RunnerSlot, TaskCircuitBreakerEntry, WorkerTargetInfo }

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

export interface SpawnedAgentExit {
  exitCode: number | null
  signal?: string | null
  stderr?: string | null
}

export interface SpawnedAgentHandle {
  pid?: number
  target?: WorkerTargetInfo
  interactive?: boolean
  kill?: (signal?: NodeJS.Signals | number) => void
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

export interface QueueRunnerOptions {
  endpoint: string
  token: string
  projectId: string
  boardId: string
  repoRoot: string
  homeDir?: string
  roles: Record<string, RoleRunnerConfig>
  cooldownMs?: number
  headless?: boolean
  launchMode?: AgentLaunchMode
  permissions?: AgentPermissionMode
  unclaimedStartupTimeoutMs?: number
  interactivePollIntervalMs?: number
  circuitBreakerMaxNoProgress?: number
  circuitBreakerMaxDispatchesInWindow?: number
  circuitBreakerWindowMs?: number
  circuitBreakerBackoffMs?: number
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

const DEFAULT_INTERACTIVE_POLL_INTERVAL_MS = 5_000

interface InteractiveSlotMonitor {
  triggerCheck: () => void
  stop: () => void
}

export class AutonomousQueueRunner {
  private readonly options: QueueRunnerOptions
  private readonly client: SupersonicRestClient
  private readonly worktreeProvider: WorktreeProvider
  private readonly spawner: AgentSpawner
  private readonly now: () => number
  private readonly fsmConfig: RunnerFsmConfig
  private readonly launchMode: AgentLaunchMode
  private readonly permissions: AgentPermissionMode
  private readonly unclaimedStartupTimeoutMs: number
  private readonly interactivePollIntervalMs: number

  private state: RunnerState = createInitialRunnerState()
  private readonly pendingCompletions = new Set<Promise<void>>()
  private readonly interactiveMonitors = new Map<string, InteractiveSlotMonitor>()
  private runSignal?: AbortSignal

  constructor(options: QueueRunnerOptions) {
    this.options = options
    this.client = new SupersonicRestClient({ serverUrl: options.endpoint, token: options.token })
    this.worktreeProvider = options.worktreeProvider ?? new GitWorktreeManager()
    this.spawner = options.spawner ?? defaultAgentSpawner
    this.now = options.now ?? (() => Date.now())
    this.launchMode = options.launchMode ?? (options.headless ? 'headless' : 'interactive')
    this.permissions = options.permissions ?? 'auto'
    this.unclaimedStartupTimeoutMs =
      options.unclaimedStartupTimeoutMs ?? DEFAULT_UNCLAIMED_STARTUP_TIMEOUT_MS
    this.interactivePollIntervalMs = Math.max(
      10,
      options.interactivePollIntervalMs ?? DEFAULT_INTERACTIVE_POLL_INTERVAL_MS,
    )
    this.fsmConfig = {
      roles: options.roles,
      cooldownMs: options.cooldownMs ?? DEFAULT_RUNNER_COOLDOWN_MS,
      ...(options.circuitBreakerMaxNoProgress !== undefined
        ? { circuitBreakerMaxNoProgress: options.circuitBreakerMaxNoProgress }
        : {}),
      ...(options.circuitBreakerMaxDispatchesInWindow !== undefined
        ? { circuitBreakerMaxDispatchesInWindow: options.circuitBreakerMaxDispatchesInWindow }
        : {}),
      ...(options.circuitBreakerWindowMs !== undefined
        ? { circuitBreakerWindowMs: options.circuitBreakerWindowMs }
        : {}),
      ...(options.circuitBreakerBackoffMs !== undefined
        ? { circuitBreakerBackoffMs: options.circuitBreakerBackoffMs }
        : {}),
    }
  }

  getActiveSlots(): RunnerSlot[] {
    return [...this.state.activeSlots.values()]
  }

  getPausedRoles(): RunnerPausedRole[] {
    return [...this.state.pausedRoles.values()]
  }

  getTrippedCircuitBreakers(): TaskCircuitBreakerEntry[] {
    return getTrippedCircuitBreakers(this.state, this.now())
  }

  markWorkerStopped(taskId: string): boolean {
    const result = markSlotOperatorStopped(this.state, taskId)
    this.state = result.state
    return result.marked
  }

  resumeRole(role: string): boolean {
    const result = resumePausedRole(this.state, role)
    this.state = result.state
    if (result.resumed) {
      this.log(`Resumed role "${role}".`)
      this.notifyStateChange()
      this.scheduleDrainRole(role)
    }
    return result.resumed
  }

  async waitForIdle(): Promise<void> {
    while (this.pendingCompletions.size > 0) {
      await Promise.allSettled(this.pendingCompletions)
    }
  }

  private scheduleDrainRole(role: string): void {
    if (!this.options.roles[role] || this.state.pausedRoles.has(role) || this.runSignal?.aborted) {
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
    if (this.runSignal?.aborted) {
      return 0
    }

    const start = beginRoleDrain(this.state, role, this.fsmConfig)
    this.state = start.state
    if (start.action !== 'start') {
      return 0
    }

    const roleConfig = this.options.roles[role]
    let totalLaunched = 0

    try {
      let keepDraining = true
      while (keepDraining) {
        const consumed = consumePendingRoleRedrain(this.state, role)
        this.state = consumed.state

        if (
          !roleConfig ||
          this.state.pausedRoles.has(role) ||
          this.runSignal?.aborted ||
          countRoleActiveSlots(this.state, role) >= roleConfig.max_concurrency
        ) {
          break
        }

        totalLaunched += await this.drainClaimableTasks(role)

        keepDraining =
          this.state.pendingRedrainRoles.has(role) &&
          !this.state.pausedRoles.has(role) &&
          !this.runSignal?.aborted
      }
    } finally {
      this.state = finishRoleDrain(this.state, role)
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

    if (!hasRoleCapacity(this.state, this.fsmConfig, roleFilter)) {
      return 0
    }

    let snapshot
    try {
      snapshot = await this.client.listTasks(this.options.projectId, this.options.boardId, {
        claimableOnly: true,
        ...(roleFilter ? { role: roleFilter } : {}),
        ...(this.runSignal ? { signal: this.runSignal } : {}),
      })
    } catch {
      return 0
    }

    this.state = updateBoardStatuses(this.state, snapshot.board.statuses)

    let launchedCount = 0
    for (const task of snapshot.tasks) {
      if (this.runSignal?.aborted) {
        break
      }
      if (!isTaskClaimable(task, snapshot.board.statuses)) {
        continue
      }
      const statusMeta = snapshot.board.statuses[task.status]
      const role = task.role ?? statusMeta?.role ?? undefined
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
          ...(task.cursor !== undefined && task.cursor !== null ? { cursor: task.cursor } : {}),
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

  async handleWorkspaceEvent(event: WorkspaceEvent): Promise<boolean> {
    const payload = event.payload
    const eventBoardId = typeof payload['board_id'] === 'string' ? payload['board_id'] : undefined
    if (eventBoardId && eventBoardId !== this.options.boardId) {
      return false
    }

    if (
      event.event === 'board.updated' ||
      event.event === 'task.updated' ||
      event.event === 'task.human_gated'
    ) {
      const taskId = typeof payload['task_id'] === 'string' ? payload['task_id'] : undefined
      if (taskId) {
        const monitor = this.interactiveMonitors.get(taskId)
        if (monitor) {
          monitor.triggerCheck()
          return true
        }
      } else if (this.interactiveMonitors.size > 0) {
        for (const monitor of this.interactiveMonitors.values()) {
          monitor.triggerCheck()
        }
        return true
      }
      return false
    }

    if (event.event === 'task.claimable') {
      const taskId = typeof payload['task_id'] === 'string' ? payload['task_id'] : undefined
      if (taskId) {
        const monitor = this.interactiveMonitors.get(taskId)
        if (monitor) {
          monitor.triggerCheck()
        }
      }
      return await this.handleClaimableEvent(event)
    }

    return false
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
    const rawTaskCursor = payload['task_cursor']
    const cursor =
      typeof rawTaskCursor === 'string' || typeof rawTaskCursor === 'number'
        ? rawTaskCursor
        : undefined

    return await this.dispatchClaimableTask({
      taskId,
      role,
      taskKey,
      taskTitle,
      ...(status ? { status } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
      ...(checkpoint ? { checkpoint } : {}),
    })
  }

  private async dispatchClaimableTask(candidate: {
    taskId: string
    role: string
    taskKey: string
    taskTitle: string
    status?: string
    cursor?: number | string | null
    checkpoint?: string | null
  }): Promise<boolean> {
    const { taskId, role, taskKey, taskTitle, status, cursor, checkpoint } = candidate
    const runId = randomUUID()
    const currentTime = this.now()

    const decision = tryBeginDispatch(
      this.state,
      {
        taskId,
        role,
        taskKey,
        runId,
        repoRoot: this.options.repoRoot,
        ...(status ? { status } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
      },
      this.fsmConfig,
      currentTime,
    )
    this.state = decision.state

    if (!decision.accepted) {
      if (decision.warning) {
        this.log(decision.warning)
        this.notifyStateChange()
      } else if (decision.log) {
        this.log(decision.log)
      }
      return false
    }

    const roleConfig = this.options.roles[role]
    if (!roleConfig) {
      this.state = abortDispatch(this.state, taskId)
      return false
    }

    let slot = decision.slot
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
      this.state = updateSlotDetails(this.state, taskId, {
        worktreePath: worktree.path,
        inPlace: worktree.inPlace,
      })
      slot = this.state.activeSlots.get(taskId) ?? {
        ...slot,
        worktreePath: worktree.path,
        inPlace: worktree.inPlace,
      }

      const launchSpec = buildAgentLaunchSpec({
        agent: roleConfig.agent,
        mode: this.launchMode,
        permissions: roleConfig.permissions ?? this.permissions,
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
      this.state = abortDispatch(this.state, taskId)
      this.notifyStateChange()
      throw err
    }

    const isInteractive = Boolean(spawned.interactive)
    const target = spawned.target
      ? spawned.pid !== undefined && spawned.target.pid === undefined
        ? { ...spawned.target, pid: spawned.pid }
        : spawned.target
      : undefined
    this.state = updateSlotDetails(this.state, taskId, {
      interactive: isInteractive,
      ...(target ? { target } : {}),
    })
    slot = this.state.activeSlots.get(taskId) ?? {
      ...slot,
      interactive: isInteractive,
      ...(target ? { target } : {}),
    }

    this.log(
      `Dispatched ${taskKey} (${role} · ${roleConfig.agent})${slot.target ? ` → ${slot.target.host}:${slot.target.target}` : ''}.`,
    )
    this.notifyStateChange()
    const completion = (
      isInteractive ? this.monitorInteractiveSlot(slot, spawned) : this.monitorSlot(slot, spawned)
    ).finally(() => {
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
        events: ['task.claimable', 'board.updated', 'task.human_gated'],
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
          await this.handleWorkspaceEvent(ev)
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
      for (const monitor of this.interactiveMonitors.values()) {
        monitor.stop()
      }
      this.interactiveMonitors.clear()
      delete this.runSignal
    }
  }

  private async fetchTaskObservation(taskId: string): Promise<SlotExitTaskObservation | null> {
    try {
      const detail = await this.client.readTask(
        this.options.projectId,
        this.options.boardId,
        taskId,
      )
      const observedCursor = detail.cursor ?? detail.task.cursor
      return {
        status: detail.task.status,
        role: detail.task.role ?? null,
        assigneeKind: detail.task.assignee_kind ?? null,
        blockers: detail.task.blockers,
        ...(detail.task.leased !== undefined ? { leased: detail.task.leased } : {}),
        ...(detail.task.lease_run !== undefined ? { leaseRun: detail.task.lease_run } : {}),
        ...(observedCursor !== undefined ? { cursor: observedCursor } : {}),
        ...(detail.board?.statuses ? { boardStatuses: detail.board.statuses } : {}),
      }
    } catch {
      return null
    }
  }

  private async monitorInteractiveSlot(
    slot: RunnerSlot,
    handle: SpawnedAgentHandle,
  ): Promise<void> {
    await new Promise<void>((resolveMonitor) => {
      let settled = false
      let checkInFlight = false
      let checkPending = false
      let pollTimer: ReturnType<typeof setInterval> | null = null
      let startupTimer: ReturnType<typeof setTimeout> | null = null

      const cleanup = () => {
        if (pollTimer !== null) {
          clearInterval(pollTimer)
          pollTimer = null
        }
        if (startupTimer !== null) {
          clearTimeout(startupTimer)
          startupTimer = null
        }
        this.interactiveMonitors.delete(slot.taskId)
      }

      const finish = () => {
        if (settled) {
          return
        }
        settled = true
        cleanup()
        resolveMonitor()
      }

      const runCheck = async () => {
        if (settled) {
          return
        }
        if (checkInFlight) {
          checkPending = true
          return
        }
        checkInFlight = true
        try {
          do {
            checkPending = false
            if (settled) {
              break
            }
            const currentSlot = this.state.activeSlots.get(slot.taskId)
            if (!currentSlot) {
              finish()
              break
            }
            if (this.state.operatorStoppedTaskIds.has(slot.taskId)) {
              break
            }

            const observation = await this.fetchTaskObservation(slot.taskId)
            if (settled || !observation) {
              continue
            }

            const latestSlot = this.state.activeSlots.get(slot.taskId) ?? currentSlot
            const resolution = evaluateInteractiveSlotObservation(
              this.state,
              {
                slot: latestSlot,
                observation,
                unclaimedStartupTimeoutMs: this.unclaimedStartupTimeoutMs,
              },
              this.fsmConfig,
              this.now(),
            )
            this.state = resolution.state

            if (resolution.action === 'continue') {
              continue
            }

            this.notifyStateChange()
            if (resolution.statusChange) {
              this.notifyStatus(resolution.statusChange.state, resolution.statusChange.meta)
            }

            if (resolution.action === 'handoff') {
              if (resolution.closePty) {
                try {
                  handle.kill?.('SIGTERM')
                } catch {
                  // Ignore PTY close errors
                }
              }
              this.log(
                `Completed interactive handoff for ${latestSlot.taskKey}; closed idle PTY and preserved worktree at ${latestSlot.worktreePath}.`,
              )
              for (const role of resolution.rolesToDrain) {
                this.scheduleDrainRole(role)
              }
              finish()
              break
            }

            if (resolution.action === 'task_locked') {
              if (resolution.closePty) {
                try {
                  handle.kill?.('SIGTERM')
                } catch {
                  // Ignore PTY close errors
                }
              }
              const removal = await this.worktreeProvider.removeWorktree(latestSlot.worktreePath, {
                repoRoot: this.options.repoRoot,
                inPlace: latestSlot.inPlace,
              })
              this.log(
                `Task ${latestSlot.taskKey} already claimed by another worker${resolution.otherLeaseRun ? ` (${resolution.otherLeaseRun})` : ''}; closed idle PTY without pausing "${latestSlot.role}"${removal.removed ? ' and removed clean worktree' : ''}.`,
              )
              for (const role of resolution.rolesToDrain) {
                this.scheduleDrainRole(role)
              }
              finish()
              break
            }

            if (resolution.action === 'paused') {
              // NEVER auto-close the PTY on failure/stuck paths; preserve PTY + worktree.
              const reason = resolution.pausedRole?.reason ?? 'blocked'
              this.log(
                `Paused role "${latestSlot.role}" (${reason}) for ${latestSlot.taskKey}; preserved PTY and worktree at ${latestSlot.worktreePath}.`,
              )
              finish()
              break
            }
          } while (checkPending)
        } finally {
          checkInFlight = false
        }
      }

      const triggerCheck = () => {
        if (!settled) {
          void runCheck()
        }
      }

      this.interactiveMonitors.set(slot.taskId, {
        triggerCheck,
        stop: finish,
      })

      pollTimer = setInterval(triggerCheck, this.interactivePollIntervalMs)
      startupTimer = setTimeout(triggerCheck, this.unclaimedStartupTimeoutMs)

      void handle.waitForExit().then(async (exit) => {
        if (settled) {
          return
        }
        settled = true
        cleanup()
        await this.finalizeSlotExit(slot, exit)
        resolveMonitor()
      })
    })
  }

  private async monitorSlot(slot: RunnerSlot, handle: SpawnedAgentHandle): Promise<void> {
    const exit = await handle.waitForExit()
    await this.finalizeSlotExit(slot, exit)
  }

  private async finalizeSlotExit(slot: RunnerSlot, exit: SpawnedAgentExit): Promise<void> {
    const { exitCode, signal, stderr } = exit
    const currentSlot = this.state.activeSlots.get(slot.taskId) ?? slot

    let observation: SlotExitTaskObservation | null = null
    if (signal !== 'DETACHED' && !this.state.operatorStoppedTaskIds.has(slot.taskId)) {
      observation = await this.fetchTaskObservation(slot.taskId)
    }

    const lastStderrLine = extractLastStderrLine(stderr)
    const resolution = resolveSlotExit(
      this.state,
      {
        slot: currentSlot,
        exitCode,
        ...(signal !== undefined ? { signal } : {}),
        ...(lastStderrLine ? { lastStderrLine } : {}),
        observation,
      },
      this.fsmConfig,
      this.now(),
    )

    this.state = resolution.state
    this.notifyStateChange()

    if (resolution.statusChange) {
      this.notifyStatus(resolution.statusChange.state, resolution.statusChange.meta)
    }

    switch (resolution.outcome) {
      case 'detached':
        break
      case 'operator_stopped':
        this.log(
          `Stopped worker for ${currentSlot.taskKey} (operator request); preserved worktree at ${currentSlot.worktreePath}.`,
        )
        break
      case 'paused': {
        const reason = resolution.pausedRole?.reason ?? 'exit_without_handoff'
        const exitDetail =
          reason === 'crash_without_handoff'
            ? `, exit=${exitCode === null ? (signal ?? 'unknown') : String(exitCode)}`
            : ''
        const stderrDetail = lastStderrLine ? ` · stderr: ${lastStderrLine}` : ''
        this.log(
          `Paused role "${currentSlot.role}" (${reason}${exitDetail}) for ${currentSlot.taskKey}${stderrDetail}; preserved pane and worktree at ${currentSlot.worktreePath}.`,
        )
        break
      }
      case 'task_locked': {
        const removal = await this.worktreeProvider.removeWorktree(currentSlot.worktreePath, {
          repoRoot: this.options.repoRoot,
          inPlace: currentSlot.inPlace,
        })
        this.log(
          `Task ${currentSlot.taskKey} already claimed by another worker${resolution.otherLeaseRun ? ` (${resolution.otherLeaseRun})` : ''}; cleaned up slot without pausing "${currentSlot.role}"${removal.removed ? ' and removed clean worktree' : ''}.`,
        )
        break
      }
      case 'task_blocked': {
        const removal = await this.worktreeProvider.removeWorktree(currentSlot.worktreePath, {
          repoRoot: this.options.repoRoot,
          inPlace: currentSlot.inPlace,
        })
        const worktreeNote = removal.removed
          ? 'removed clean worktree'
          : `preserved worktree (${removal.reason ?? 'preserved'})`
        this.log(
          `Worker for ${currentSlot.taskKey} exited without claiming (task blocked by prerequisites: ${(resolution.blockers ?? []).join(', ')}); ${worktreeNote}.`,
        )
        break
      }
      case 'no_progress': {
        const removal = await this.worktreeProvider.removeWorktree(currentSlot.worktreePath, {
          repoRoot: this.options.repoRoot,
          inPlace: currentSlot.inPlace,
        })
        const worktreeNote = removal.removed
          ? 'removed clean worktree'
          : `preserved worktree (${removal.reason ?? 'preserved'})`
        this.log(
          `Worker for ${currentSlot.taskKey} exited without claiming or handing off (still unclaimed in "${resolution.taskStatus ?? 'claimable'}" for "${currentSlot.role}"); ${worktreeNote}.`,
        )
        break
      }
      case 'circuit_breaker_tripped': {
        const removal = await this.worktreeProvider.removeWorktree(currentSlot.worktreePath, {
          repoRoot: this.options.repoRoot,
          inPlace: currentSlot.inPlace,
        })
        const worktreeNote = removal.removed
          ? 'removed clean worktree'
          : `preserved worktree (${removal.reason ?? 'preserved'})`
        this.log(
          `${resolution.warning ?? `Warning: circuit breaker tripped for ${currentSlot.taskKey} (${currentSlot.role}).`} (${worktreeNote}).`,
        )
        break
      }
      case 'handoff': {
        if (!resolution.removeWorktree) {
          this.log(
            `Preserved worktree for ${currentSlot.taskKey} at ${currentSlot.worktreePath} after interactive handoff.`,
          )
          break
        }
        const removal = await this.worktreeProvider.removeWorktree(currentSlot.worktreePath, {
          repoRoot: this.options.repoRoot,
          inPlace: currentSlot.inPlace,
        })
        if (removal.removed) {
          this.log(`Removed clean worktree for ${currentSlot.taskKey} after handoff.`)
        } else {
          this.log(
            `Preserved worktree for ${currentSlot.taskKey} (${removal.reason ?? 'preserved'}) after handoff.`,
          )
        }
        break
      }
    }

    for (const role of resolution.rolesToDrain) {
      this.scheduleDrainRole(role)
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
