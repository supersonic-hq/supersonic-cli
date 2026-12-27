import { randomUUID } from 'node:crypto'
import { http, HttpResponse, type RequestHandler } from 'msw'
import { z } from 'zod'
import type { WorkspaceEvent } from '../events'
import {
  DEFAULT_LISTENER_TTL_SECONDS,
  computeBoardListenerRoleCounts,
  pruneExpiredBoardListeners,
  type BoardListener,
  type BoardListenerHeartbeatResponse,
  type BoardListenerMode,
  type BoardListenerSource,
  type ListBoardListenersResponse,
  type StopBoardListenerResponse,
} from '../listeners'
import type { BoardMetadata, BoardTaskSummary } from '../mcp-client'
import { serverUrlFromEndpoint } from '../rest-client'
import { DEFAULT_MCP_ENDPOINT, McpJsonRpcBodySchema } from './msw'

export interface FakeBoardStage {
  kind: 'waiting' | 'claimable' | 'working' | 'completed' | 'human'
  role?: string | null
}

export interface FakeBoardTaskInput {
  id: string
  key: string
  title: string
  status: string
  role?: string | null
  assignee_kind?: 'role' | 'human'
  assignee_handle?: string | null
  assignee_account_id?: string | null
  prerequisites?: string[]
  checkpoint?: string | null
  description?: string | null
}

export interface FakeTaskLease {
  leaseId: string
  runId: string
  expiresAt: string
  returnStatus?: string
}

export interface FakeTaskHistoryEntry {
  cursor: number
  action: 'created' | 'claimed' | 'renewed' | 'checkpointed' | 'handed_off' | 'lease_expired'
  status: string
  role: string | null
  assignee_kind: 'role' | 'human'
  run_id: string | null
  checkpoint: string | null
}

export interface FakeBoardTaskRecord {
  id: string
  key: string
  title: string
  status: string
  role: string | null
  assignee_kind: 'role' | 'human'
  assignee_handle: string | null
  assignee_account_id: string | null
  prerequisites: string[]
  checkpoint: string | null
  description: string | null
  cursor: number
  lease: FakeTaskLease | null
  history: FakeTaskHistoryEntry[]
}

export interface FakeBoardOptions {
  endpoint?: string
  projectId?: string
  boardId?: string
  boardName?: string
  boardKey?: string
  roles?: string[]
  stageOrder?: string[]
  statuses?: Record<string, FakeBoardStage>
  tasks?: FakeBoardTaskInput[]
}

export interface FakeToolCallRecord {
  name: string
  args: Record<string, unknown>
}

interface SseSubscriber {
  controller: ReadableStreamDefaultController<Uint8Array>
  eventTypes: Set<string> | null
  boardId?: string
  closed: boolean
}

function parseFakeListenerSource(value: unknown): BoardListenerSource | undefined {
  if (value === 'tui' || value === 'skill' || value === 'stream') {
    return value
  }
  return undefined
}

function parseFakeListenerMode(value: unknown): BoardListenerMode | undefined {
  if (value === 'live' || value === 'poll') {
    return value
  }
  return undefined
}

const DEFAULT_STAGE_ORDER = ['Backlog', 'Ready', 'In progress', 'In review', 'Done']

const DEFAULT_STATUSES: Record<string, FakeBoardStage> = {
  Backlog: { kind: 'waiting', role: null },
  Ready: { kind: 'claimable', role: null },
  'In progress': { kind: 'working', role: null },
  'In review': { kind: 'claimable', role: null },
  Done: { kind: 'completed', role: null },
}

export class FakeBoard {
  readonly endpoint: string
  readonly projectId: string
  readonly boardId: string
  readonly boardName: string
  readonly boardKey: string
  readonly roles: string[]
  readonly stageOrder: string[]
  readonly statuses: Record<string, FakeBoardStage>

  private readonly tasks = new Map<string, FakeBoardTaskRecord>()
  private readonly listeners = new Map<string, BoardListener>()
  private readonly eventLog: WorkspaceEvent[] = []
  private readonly subscribers = new Set<SseSubscriber>()
  private readonly eventListeners = new Set<(event: WorkspaceEvent) => void>()
  private readonly encoder = new TextEncoder()
  readonly toolCalls: FakeToolCallRecord[] = []
  readonly listenerHeartbeats: Array<{
    worker_id: string
    source: BoardListenerSource
    mode: BoardListenerMode
    roles: string[]
    poll_interval_seconds: number | null
    ttl_seconds: number
  }> = []
  readonly listenerStops: string[] = []
  readonly streamRequests: RecordedEventRequest[] = []
  private historySeq = 0
  private eventSeq = 0

  constructor(options: FakeBoardOptions = {}) {
    this.endpoint = options.endpoint ?? DEFAULT_MCP_ENDPOINT
    this.projectId = options.projectId ?? 'p-1'
    this.boardId = options.boardId ?? 'b-1'
    this.boardName = options.boardName ?? 'Engineering'
    this.boardKey = options.boardKey ?? 'ENG'
    this.roles = [...(options.roles ?? ['developer', 'reviewer'])]
    this.stageOrder = [...(options.stageOrder ?? DEFAULT_STAGE_ORDER)]
    this.statuses = { ...(options.statuses ?? DEFAULT_STATUSES) }

    for (const task of options.tasks ?? []) {
      this.addTask(task)
    }
  }

  getBoardMetadata(): BoardMetadata {
    return {
      id: this.boardId,
      name: this.boardName,
      key: this.boardKey,
      roles: [...this.roles],
      stage_order: [...this.stageOrder],
      statuses: { ...this.statuses },
    }
  }

  addTask(input: FakeBoardTaskInput): FakeBoardTaskRecord {
    const cursor = ++this.historySeq
    const record: FakeBoardTaskRecord = {
      id: input.id,
      key: input.key,
      title: input.title,
      status: input.status,
      role: input.role ?? null,
      assignee_kind: input.assignee_kind ?? 'role',
      assignee_handle: input.assignee_handle ?? null,
      assignee_account_id: input.assignee_account_id ?? null,
      prerequisites: [...(input.prerequisites ?? [])],
      checkpoint: input.checkpoint ?? null,
      description: input.description ?? null,
      cursor,
      lease: null,
      history: [
        {
          cursor,
          action: 'created',
          status: input.status,
          role: input.role ?? null,
          assignee_kind: input.assignee_kind ?? 'role',
          run_id: null,
          checkpoint: input.checkpoint ?? null,
        },
      ],
    }
    this.tasks.set(record.id, record)
    return record
  }

  getTask(taskId: string): FakeBoardTaskRecord | undefined {
    return this.tasks.get(taskId)
  }

  heartbeatListener(input: {
    worker_id: string
    roles: string[]
    source?: BoardListenerSource
    mode?: BoardListenerMode
    poll_interval_seconds?: number | null
    ttl_seconds?: number
    owner_handle?: string | null
    account_id?: string
    nowMs?: number
  }): BoardListenerHeartbeatResponse {
    const nowMs = input.nowMs ?? Date.now()
    const source: BoardListenerSource = input.source ?? 'skill'
    const mode: BoardListenerMode = input.mode ?? 'live'
    const ttlSeconds = input.ttl_seconds ?? DEFAULT_LISTENER_TTL_SECONDS
    const pollInterval = mode === 'poll' ? (input.poll_interval_seconds ?? 60) : null
    const validRoles = this.roles.filter((r) => input.roles.includes(r))
    if (validRoles.length === 0) {
      throw new Error('roles must be a non-empty subset of board roles')
    }

    const record: BoardListener = {
      worker_id: input.worker_id,
      source,
      mode,
      roles: validRoles,
      poll_interval_seconds: pollInterval,
      account_id: input.account_id ?? 'acc-fake-1',
      owner_handle: input.owner_handle !== undefined ? input.owner_handle : 'victor',
      last_seen_at: new Date(nowMs).toISOString(),
      expires_at: new Date(nowMs + ttlSeconds * 1000).toISOString(),
    }
    this.listeners.set(record.worker_id, record)
    this.listenerHeartbeats.push({
      worker_id: record.worker_id,
      source: record.source,
      mode: record.mode,
      roles: [...record.roles],
      poll_interval_seconds: record.poll_interval_seconds,
      ttl_seconds: ttlSeconds,
    })
    return { board_id: this.boardId, ...record }
  }

  registerImplicitStreamListener(opts: {
    worker_id?: string
    roles?: string[]
    roleFilter?: string
    nowMs?: number
  }): string | null {
    const nowMs = opts.nowMs ?? Date.now()
    const workerId = opts.worker_id ?? `stream:${randomUUID()}`
    const existing = this.listeners.get(workerId)
    if (
      existing &&
      (existing.source === 'tui' || existing.source === 'skill') &&
      Date.parse(existing.expires_at) > nowMs
    ) {
      // Deduplicate with explicit TUI/Skill heartbeat without overwriting roles/source
      return null
    }
    const resolvedRoles = opts.roles
      ? this.roles.filter((r) => opts.roles!.includes(r))
      : opts.roleFilter
        ? this.roles.filter((r) => r === opts.roleFilter)
        : [...this.roles]
    if (resolvedRoles.length === 0) {
      return null
    }
    const record: BoardListener = {
      worker_id: workerId,
      source: 'stream',
      mode: 'live',
      roles: resolvedRoles,
      poll_interval_seconds: null,
      account_id: 'acc-fake-1',
      owner_handle: 'victor',
      last_seen_at: new Date(nowMs).toISOString(),
      expires_at: new Date(nowMs + 90_000).toISOString(),
    }
    this.listeners.set(workerId, record)
    return workerId
  }

  removeImplicitStreamListener(workerId: string | null): void {
    if (!workerId) {
      return
    }
    const existing = this.listeners.get(workerId)
    if (existing?.source === 'stream') {
      this.listeners.delete(workerId)
    }
  }

  stopListener(workerId: string): StopBoardListenerResponse {
    this.listeners.delete(workerId)
    this.listenerStops.push(workerId)
    return { board_id: this.boardId, worker_id: workerId, stopped: true }
  }

  listListeners(nowMs = Date.now()): ListBoardListenersResponse {
    const active = pruneExpiredBoardListeners([...this.listeners.values()], nowMs)
    return {
      board_id: this.boardId,
      as_of: new Date(nowMs).toISOString(),
      role_counts: computeBoardListenerRoleCounts(this.roles, active, nowMs),
      listeners: active,
    }
  }

  getBlockers(taskId: string): string[] {
    const task = this.tasks.get(taskId)
    if (!task) {
      return []
    }
    const blockers: string[] = []
    for (const prereqId of task.prerequisites) {
      const prereq = this.tasks.get(prereqId)
      if (!prereq) {
        blockers.push(prereqId)
        continue
      }
      const meta = this.statuses[prereq.status]
      if (meta?.kind !== 'completed') {
        blockers.push(prereq.key)
      }
    }
    return blockers
  }

  effectiveRoleFor(task: FakeBoardTaskRecord): string | null {
    const statusMeta = this.statuses[task.status]
    return task.role ?? statusMeta?.role ?? null
  }

  isClaimable(taskId: string): boolean {
    const task = this.tasks.get(taskId)
    if (!task) {
      return false
    }
    const statusMeta = this.statuses[task.status]
    if (statusMeta?.kind !== 'claimable') {
      return false
    }
    if (task.lease !== null) {
      return false
    }
    if (task.assignee_kind === 'human') {
      return false
    }
    if (!this.effectiveRoleFor(task)) {
      return false
    }
    return this.getBlockers(taskId).length === 0
  }

  serializeTask(task: FakeBoardTaskRecord): BoardTaskSummary {
    return {
      id: task.id,
      key: task.key,
      title: task.title,
      status: task.status,
      role: task.role,
      assignee_kind: task.assignee_kind,
      assignee_handle: task.assignee_handle,
      assignee_account_id: task.assignee_account_id,
      leased: task.lease !== null,
      lease_run: task.lease?.runId ?? null,
      claimable: this.isClaimable(task.id),
      cursor: task.cursor,
      checkpoint: task.checkpoint,
      description: task.description,
      blockers: this.getBlockers(task.id),
      prerequisites: [...task.prerequisites],
    }
  }

  listTasks(args: Record<string, unknown> = {}): {
    board: BoardMetadata
    items: BoardTaskSummary[]
    next: null
    total: number
    stage_counts: Record<string, number>
  } {
    const includeCompleted = args['include_completed'] === true
    const claimableOnly = args['claimable_only'] === true
    const roleFilter = typeof args['role'] === 'string' ? args['role'] : undefined
    const stageFilter = typeof args['stage'] === 'string' ? args['stage'] : undefined
    const leasedFilter = typeof args['leased'] === 'boolean' ? args['leased'] : undefined
    const assigneeKindFilter =
      typeof args['assignee_kind'] === 'string' ? args['assignee_kind'] : undefined

    const stageCounts: Record<string, number> = {}
    for (const stage of this.stageOrder) {
      stageCounts[stage] = 0
    }
    const items: BoardTaskSummary[] = []
    for (const task of this.tasks.values()) {
      stageCounts[task.status] = (stageCounts[task.status] ?? 0) + 1
      const statusMeta = this.statuses[task.status]
      if (!includeCompleted && statusMeta?.kind === 'completed') {
        continue
      }
      if (claimableOnly && !this.isClaimable(task.id)) {
        continue
      }
      if (roleFilter && this.effectiveRoleFor(task) !== roleFilter) {
        continue
      }
      if (stageFilter && task.status !== stageFilter) {
        continue
      }
      if (leasedFilter !== undefined && (task.lease !== null) !== leasedFilter) {
        continue
      }
      if (assigneeKindFilter && task.assignee_kind !== assigneeKindFilter) {
        continue
      }
      items.push(this.serializeTask(task))
    }

    return {
      board: this.getBoardMetadata(),
      items,
      next: null,
      total: items.length,
      stage_counts: stageCounts,
    }
  }

  readTask(taskId: string): {
    task: BoardTaskSummary
    board: BoardMetadata
    prerequisites: string[]
    cursor: number
    history: { items: FakeTaskHistoryEntry[]; next: null }
  } {
    const task = this.tasks.get(taskId)
    if (!task) {
      throw new Error(`Task not found: ${taskId}`)
    }
    return {
      task: this.serializeTask(task),
      board: this.getBoardMetadata(),
      prerequisites: [...task.prerequisites],
      cursor: task.cursor,
      history: {
        items: task.history.toReversed(),
        next: null,
      },
    }
  }

  private findWorkingStage(role: string): string {
    for (const [name, meta] of Object.entries(this.statuses)) {
      if (meta.kind === 'working' && meta.role === role) {
        return name
      }
    }
    for (const [name, meta] of Object.entries(this.statuses)) {
      if (meta.kind === 'working' && !meta.role) {
        return name
      }
    }
    return 'In progress'
  }

  claimTask(
    taskId: string,
    runId: string,
  ): {
    outcome: 'claimed' | 'task_locked' | 'task_blocked' | 'not_claimable'
    lease_id?: string
    run_id?: string
    expires_at?: string
    role_guidance?: string | null
    task: BoardTaskSummary
  } {
    const task = this.tasks.get(taskId)
    if (!task) {
      throw new Error(`Task not found: ${taskId}`)
    }
    if (task.lease !== null) {
      return { outcome: 'task_locked', task: this.serializeTask(task) }
    }
    if (this.getBlockers(taskId).length > 0) {
      return { outcome: 'task_blocked', task: this.serializeTask(task) }
    }
    if (!this.isClaimable(taskId)) {
      return { outcome: 'not_claimable', task: this.serializeTask(task) }
    }

    const role = this.effectiveRoleFor(task) ?? 'developer'
    const returnStatus = task.status
    const leaseId = randomUUID()
    const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString()
    task.status = this.findWorkingStage(role)
    task.lease = { leaseId, runId, expiresAt, returnStatus }
    task.cursor = ++this.historySeq
    task.history.push({
      cursor: task.cursor,
      action: 'claimed',
      status: task.status,
      role: task.role,
      assignee_kind: task.assignee_kind,
      run_id: runId,
      checkpoint: task.checkpoint,
    })

    return {
      outcome: 'claimed',
      lease_id: leaseId,
      run_id: runId,
      expires_at: expiresAt,
      role_guidance: null,
      task: this.serializeTask(task),
    }
  }

  claimNext(
    role: string,
    runId: string,
  ): {
    outcome: 'claimed' | 'empty' | 'task_locked' | 'task_blocked' | 'not_claimable'
    lease_id?: string
    run_id?: string
    expires_at?: string
    role_guidance?: string | null
    task: BoardTaskSummary | null
  } {
    for (const task of this.tasks.values()) {
      if (this.isClaimable(task.id) && this.effectiveRoleFor(task) === role) {
        return this.claimTask(task.id, runId)
      }
    }
    return { outcome: 'empty', task: null }
  }

  renewLease(
    taskId: string,
    leaseId: string,
    runId: string,
  ): { outcome: 'renewed'; expires_at: string; task: BoardTaskSummary } {
    const task = this.assertValidLease(taskId, leaseId, runId)
    const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString()
    task.lease = { leaseId, runId, expiresAt }
    return { outcome: 'renewed', expires_at: expiresAt, task: this.serializeTask(task) }
  }

  checkpointTask(
    taskId: string,
    leaseId: string,
    runId: string,
    checkpoint: string,
  ): { outcome: 'checkpointed'; cursor: number; task: BoardTaskSummary } {
    const task = this.assertValidLease(taskId, leaseId, runId)
    task.checkpoint = checkpoint
    task.cursor = ++this.historySeq
    task.history.push({
      cursor: task.cursor,
      action: 'checkpointed',
      status: task.status,
      role: task.role,
      assignee_kind: task.assignee_kind,
      run_id: runId,
      checkpoint,
    })
    return { outcome: 'checkpointed', cursor: task.cursor, task: this.serializeTask(task) }
  }

  handoffTask(input: {
    taskId: string
    leaseId: string
    runId: string
    status: string
    role?: string | null
    assigneeKind?: 'role' | 'human'
    checkpoint: string
  }): { outcome: 'handed_off'; cursor: number; task: BoardTaskSummary } {
    const task = this.assertValidLease(input.taskId, input.leaseId, input.runId)
    const previouslyCompleted = this.statuses[task.status]?.kind === 'completed'

    task.status = input.status
    task.checkpoint = input.checkpoint
    task.lease = null
    if (input.assigneeKind === 'human') {
      task.assignee_kind = 'human'
      task.role = null
    } else {
      task.assignee_kind = 'role'
      if (input.role !== undefined) {
        task.role = input.role
      }
    }
    task.cursor = ++this.historySeq
    task.history.push({
      cursor: task.cursor,
      action: 'handed_off',
      status: task.status,
      role: task.role,
      assignee_kind: task.assignee_kind,
      run_id: input.runId,
      checkpoint: task.checkpoint,
    })

    // Emit SEP-3415 board.updated + task.claimable / task.human_gated immediately (before worker process exits)
    this.emitBoardUpdated(task)
    if (this.isClaimable(task.id)) {
      this.emitTaskClaimable(task)
    } else if (task.assignee_kind === 'human' || this.statuses[task.status]?.kind === 'human') {
      this.emitTaskHumanGated(task)
    }

    const nowCompleted = this.statuses[task.status]?.kind === 'completed'
    if (!previouslyCompleted && nowCompleted) {
      for (const dependent of this.tasks.values()) {
        if (dependent.prerequisites.includes(task.id) && this.isClaimable(dependent.id)) {
          this.emitTaskClaimable(dependent)
        }
      }
    }

    return { outcome: 'handed_off', cursor: task.cursor, task: this.serializeTask(task) }
  }

  expireLease(taskId: string): FakeBoardTaskRecord {
    const task = this.tasks.get(taskId)
    if (!task) {
      throw new Error(`Task ${taskId} not found`)
    }
    const returnStatus = task.lease?.returnStatus
    if (returnStatus && this.statuses[returnStatus]) {
      task.status = returnStatus
    }
    task.lease = null
    task.cursor = ++this.historySeq
    task.history.push({
      cursor: task.cursor,
      action: 'lease_expired',
      status: task.status,
      role: task.role,
      assignee_kind: task.assignee_kind,
      run_id: null,
      checkpoint: task.checkpoint,
    })
    this.emitBoardUpdated(task)
    if (this.isClaimable(task.id)) {
      this.emitTaskClaimable(task)
    }
    return task
  }

  onEvent(listener: (event: WorkspaceEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  emitBoardUpdated(task: FakeBoardTaskRecord): WorkspaceEvent {
    const seq = ++this.eventSeq
    const cursor = `evt-${String(seq)}`
    const event: WorkspaceEvent = {
      event: 'board.updated',
      eventId: `ev-board-${String(seq)}-${task.id}`,
      occurredAt: new Date().toISOString(),
      cursor,
      payload: {
        project_id: this.projectId,
        task_id: task.id,
        task_key: task.key,
        board_id: this.boardId,
        action: 'task.updated',
        status: task.status,
        role: task.role,
        task_cursor: task.cursor,
      },
    }
    this.eventLog.push(event)
    this.broadcastEvent(event)
    return event
  }

  emitTaskHumanGated(task: FakeBoardTaskRecord): WorkspaceEvent {
    const seq = ++this.eventSeq
    const cursor = `evt-${String(seq)}`
    const event: WorkspaceEvent = {
      event: 'task.human_gated',
      eventId: `ev-human-${String(seq)}-${task.id}`,
      occurredAt: new Date().toISOString(),
      cursor,
      payload: {
        project_id: this.projectId,
        board_id: this.boardId,
        task_id: task.id,
        task_key: task.key,
        title: task.title,
        status: task.status,
        assignee_kind: 'human',
        reason: 'handed_off',
      },
    }
    this.eventLog.push(event)
    this.broadcastEvent(event)
    return event
  }

  emitTaskClaimable(task: FakeBoardTaskRecord): WorkspaceEvent {
    const role = this.effectiveRoleFor(task)
    const seq = ++this.eventSeq
    const cursor = `evt-${String(seq)}`
    const event: WorkspaceEvent = {
      event: 'task.claimable',
      eventId: `ev-${String(seq)}-${task.id}`,
      occurredAt: new Date().toISOString(),
      cursor,
      payload: {
        project_id: this.projectId,
        task_id: task.id,
        task_key: task.key,
        title: task.title,
        board_id: this.boardId,
        status: task.status,
        role,
        task_cursor: task.cursor,
        ...(task.checkpoint ? { checkpoint: task.checkpoint } : {}),
      },
    }
    this.eventLog.push(event)
    this.broadcastEvent(event)
    return event
  }

  getEvents(): readonly WorkspaceEvent[] {
    return this.eventLog
  }

  closeStreams(): void {
    for (const sub of this.subscribers) {
      if (!sub.closed) {
        sub.closed = true
        try {
          sub.controller.close()
        } catch {
          // Stream already closed
        }
      }
    }
    this.subscribers.clear()
  }

  private assertValidLease(taskId: string, leaseId: string, runId: string): FakeBoardTaskRecord {
    const task = this.tasks.get(taskId)
    if (!task) {
      throw new Error(`Task not found: ${taskId}`)
    }
    if (!task.lease || task.lease.leaseId !== leaseId || task.lease.runId !== runId) {
      throw new Error('stale_lease')
    }
    return task
  }

  private broadcastEvent(event: WorkspaceEvent): void {
    for (const listener of this.eventListeners) {
      listener(event)
    }
    const frame = `event: message\nid: ${event.cursor ?? event.eventId}\ndata: ${JSON.stringify(event)}\n\n`
    const encoded = this.encoder.encode(frame)
    for (const sub of this.subscribers) {
      if (sub.closed) {
        this.subscribers.delete(sub)
        continue
      }
      if (sub.eventTypes && !sub.eventTypes.has(event.event)) {
        continue
      }
      if (sub.boardId && event.payload['board_id'] && event.payload['board_id'] !== sub.boardId) {
        continue
      }
      try {
        sub.controller.enqueue(encoded)
      } catch {
        sub.closed = true
        this.subscribers.delete(sub)
      }
    }
  }

  handleToolCall(name: string, args: Record<string, unknown>): unknown {
    this.toolCalls.push({ name, args })
    switch (name) {
      case 'list_tasks':
        return this.listTasks(args)
      case 'read_task':
        return this.readTask(String(args['task_id']))
      case 'open_board':
        return this.getBoardMetadata()
      case 'claim':
        if (typeof args['task_id'] === 'string' && args['task_id'].length > 0) {
          return this.claimTask(args['task_id'], String(args['run_id']))
        }
        return this.claimNext(String(args['role']), String(args['run_id']))
      case 'renew':
        return this.renewLease(
          String(args['task_id']),
          String(args['lease_id']),
          String(args['run_id']),
        )
      case 'checkpoint':
        return this.checkpointTask(
          String(args['task_id']),
          String(args['lease_id']),
          String(args['run_id']),
          typeof args['checkpoint'] === 'string' ? args['checkpoint'] : '',
        )
      case 'handoff':
        return this.handoffTask({
          taskId: String(args['task_id']),
          leaseId: String(args['lease_id']),
          runId: String(args['run_id']),
          status: String(args['status']),
          ...(args['role'] !== undefined
            ? { role: typeof args['role'] === 'string' ? args['role'] : null }
            : {}),
          ...(args['assignee_kind'] === 'human' || args['assignee_kind'] === 'role'
            ? { assigneeKind: args['assignee_kind'] }
            : {}),
          checkpoint: typeof args['checkpoint'] === 'string' ? args['checkpoint'] : '',
        })
      case 'worker_heartbeat': {
        if (args['action'] === 'stop') {
          return this.stopListener(String(args['worker_id']))
        }
        const source = parseFakeListenerSource(args['source'])
        const mode = parseFakeListenerMode(args['mode'])
        const pollInterval =
          typeof args['poll_interval_seconds'] === 'number' ||
          args['poll_interval_seconds'] === null
            ? args['poll_interval_seconds']
            : undefined
        return this.heartbeatListener({
          worker_id: String(args['worker_id']),
          roles: Array.isArray(args['roles']) ? args['roles'].map(String) : [],
          ...(source ? { source } : {}),
          ...(mode ? { mode } : {}),
          ...(pollInterval !== undefined ? { poll_interval_seconds: pollInterval } : {}),
          ...(typeof args['ttl_seconds'] === 'number' ? { ttl_seconds: args['ttl_seconds'] } : {}),
        })
      }
      default:
        throw new Error(`Unsupported fake-board tool: ${name}`)
    }
  }

  createRestHandlers(): RequestHandler[] {
    const baseUrl = serverUrlFromEndpoint(this.endpoint)
    return [
      http.get(`${baseUrl}/api/v1/projects`, () => {
        return HttpResponse.json({
          projects: [{ id: this.projectId, name: 'Fake Project' }],
        })
      }),
      http.get(`${baseUrl}/api/v1/projects/:projectId/boards`, () => {
        return HttpResponse.json({
          boards: [{ id: this.boardId, name: this.boardName, key: this.boardKey }],
        })
      }),
      http.get(`${baseUrl}/api/v1/projects/:projectId/boards/:boardId`, () => {
        return HttpResponse.json(this.getBoardMetadata())
      }),
      http.get(`${baseUrl}/api/v1/projects/:projectId/boards/:boardId/listeners`, () => {
        return HttpResponse.json(this.listListeners())
      }),
      http.post(
        `${baseUrl}/api/v1/projects/:projectId/boards/:boardId/listeners/heartbeat`,
        async ({ request }) => {
          const body = z.record(z.string(), z.unknown()).parse(await request.json())
          const source = parseFakeListenerSource(body['source'])
          const mode = parseFakeListenerMode(body['mode'])
          const pollInterval =
            typeof body['poll_interval_seconds'] === 'number' ||
            body['poll_interval_seconds'] === null
              ? body['poll_interval_seconds']
              : undefined
          try {
            return HttpResponse.json(
              this.heartbeatListener({
                worker_id: String(body['worker_id']),
                roles: Array.isArray(body['roles']) ? body['roles'].map(String) : [],
                ...(source ? { source } : {}),
                ...(mode ? { mode } : {}),
                ...(pollInterval !== undefined ? { poll_interval_seconds: pollInterval } : {}),
                ...(typeof body['ttl_seconds'] === 'number'
                  ? { ttl_seconds: body['ttl_seconds'] }
                  : {}),
              }),
            )
          } catch (err) {
            return HttpResponse.json(
              { error: 'invalid', message: err instanceof Error ? err.message : 'invalid' },
              { status: 422 },
            )
          }
        },
      ),
      http.delete(
        `${baseUrl}/api/v1/projects/:projectId/boards/:boardId/listeners/:workerId`,
        ({ params }) => {
          const workerId = decodeURIComponent(String(params['workerId'] ?? ''))
          return HttpResponse.json(this.stopListener(workerId))
        },
      ),
      http.get(`${baseUrl}/api/v1/projects/:projectId/tasks`, ({ request }) => {
        const url = new URL(request.url)
        const stage = url.searchParams.get('stage') ?? undefined
        const role = url.searchParams.get('role') ?? undefined
        const assigneeKind = url.searchParams.get('assignee_kind') ?? undefined
        const leasedParam = url.searchParams.get('leased')
        const claimableOnlyParam = url.searchParams.get('claimable_only')
        const includeCompletedParam = url.searchParams.get('include_completed')
        const args: Record<string, unknown> = {
          ...(stage ? { stage } : {}),
          ...(role ? { role } : {}),
          ...(assigneeKind ? { assignee_kind: assigneeKind } : {}),
          ...(leasedParam !== null ? { leased: leasedParam === 'true' } : {}),
          ...(claimableOnlyParam !== null ? { claimable_only: claimableOnlyParam === 'true' } : {}),
          ...(includeCompletedParam !== null
            ? { include_completed: includeCompletedParam !== 'false' }
            : {}),
        }
        this.toolCalls.push({ name: 'list_tasks', args })
        return HttpResponse.json(this.listTasks(args))
      }),
      http.get(`${baseUrl}/api/v1/projects/:projectId/tasks/:taskId`, ({ params }) => {
        const taskId = String(params['taskId'] ?? '')
        this.toolCalls.push({ name: 'read_task', args: { task_id: taskId } })
        try {
          return HttpResponse.json(this.readTask(taskId))
        } catch (err) {
          return HttpResponse.json(
            { error: err instanceof Error ? err.message : 'not_found' },
            { status: 404 },
          )
        }
      }),
      http.post(`${baseUrl}/api/v1/projects/:projectId/tasks/claim`, async ({ request }) => {
        const body = z.record(z.string(), z.unknown()).parse(await request.json())
        this.toolCalls.push({ name: 'claim', args: body })
        return HttpResponse.json(this.claimNext(String(body['role']), String(body['run_id'])))
      }),
      http.post(
        `${baseUrl}/api/v1/projects/:projectId/tasks/:taskId/claim`,
        async ({ params, request }) => {
          const body = z.record(z.string(), z.unknown()).parse(await request.json())
          const taskId = String(params['taskId'] ?? '')
          this.toolCalls.push({ name: 'claim', args: { ...body, task_id: taskId } })
          return HttpResponse.json(this.claimTask(taskId, String(body['run_id'])))
        },
      ),
      http.post(
        `${baseUrl}/api/v1/projects/:projectId/tasks/:taskId/renew`,
        async ({ params, request }) => {
          const body = z.record(z.string(), z.unknown()).parse(await request.json())
          const taskId = String(params['taskId'] ?? '')
          this.toolCalls.push({ name: 'renew', args: { ...body, task_id: taskId } })
          try {
            return HttpResponse.json(
              this.renewLease(taskId, String(body['lease_id']), String(body['run_id'])),
            )
          } catch (err) {
            return HttpResponse.json(
              { error: err instanceof Error ? err.message : 'stale_lease' },
              { status: 409 },
            )
          }
        },
      ),
      http.post(
        `${baseUrl}/api/v1/projects/:projectId/tasks/:taskId/checkpoint`,
        async ({ params, request }) => {
          const body = z.record(z.string(), z.unknown()).parse(await request.json())
          const taskId = String(params['taskId'] ?? '')
          this.toolCalls.push({ name: 'checkpoint', args: { ...body, task_id: taskId } })
          try {
            return HttpResponse.json(
              this.checkpointTask(
                taskId,
                String(body['lease_id']),
                String(body['run_id']),
                typeof body['checkpoint'] === 'string' ? body['checkpoint'] : '',
              ),
            )
          } catch (err) {
            return HttpResponse.json(
              { error: err instanceof Error ? err.message : 'stale_lease' },
              { status: 409 },
            )
          }
        },
      ),
      http.post(
        `${baseUrl}/api/v1/projects/:projectId/tasks/:taskId/handoff`,
        async ({ params, request }) => {
          const body = z.record(z.string(), z.unknown()).parse(await request.json())
          const taskId = String(params['taskId'] ?? '')
          this.toolCalls.push({ name: 'handoff', args: { ...body, task_id: taskId } })
          try {
            return HttpResponse.json(
              this.handoffTask({
                taskId,
                leaseId: String(body['lease_id']),
                runId: String(body['run_id']),
                status: String(body['status']),
                ...(body['role'] !== undefined
                  ? { role: typeof body['role'] === 'string' ? body['role'] : null }
                  : {}),
                ...(body['assignee_kind'] === 'human' || body['assignee_kind'] === 'role'
                  ? { assigneeKind: body['assignee_kind'] }
                  : {}),
                checkpoint: typeof body['checkpoint'] === 'string' ? body['checkpoint'] : '',
              }),
            )
          } catch (err) {
            return HttpResponse.json(
              { error: err instanceof Error ? err.message : 'stale_lease' },
              { status: 409 },
            )
          }
        },
      ),
    ]
  }

  createHandlers(): RequestHandler[] {
    return [this.createHandler(), ...this.createRestHandlers()]
  }

  createHandler(): RequestHandler {
    return http.post(this.endpoint, async ({ request }) => {
      const raw: unknown = await request.json()
      const body = McpJsonRpcBodySchema.parse(raw)

      if (body.method === 'events/stream') {
        const params = body.params ?? {}
        const rawEvents = Array.isArray(params['events']) ? params['events'] : undefined
        const eventTypes = rawEvents
          ? new Set(rawEvents.filter((item): item is string => typeof item === 'string'))
          : null
        const parsedFilterArgs = z.record(z.string(), z.unknown()).safeParse(params['arguments'])
        const filterArgs = parsedFilterArgs.success ? parsedFilterArgs.data : undefined
        const boardId =
          typeof filterArgs?.['board_id'] === 'string' ? filterArgs['board_id'] : undefined
        const requestedCursor = typeof params['cursor'] === 'string' ? params['cursor'] : null
        const presenceParam = typeof params['presence'] === 'boolean' ? params['presence'] : true
        const workerIdParam =
          typeof params['worker_id'] === 'string' ? params['worker_id'] : undefined
        const rolesParam = Array.isArray(params['roles'])
          ? params['roles'].filter((item): item is string => typeof item === 'string')
          : undefined
        this.streamRequests.push({
          ...(rawEvents
            ? { events: rawEvents.filter((item): item is string => typeof item === 'string') }
            : {}),
          ...(filterArgs ? { arguments: filterArgs } : {}),
          cursor: requestedCursor,
          presence: presenceParam,
          ...(workerIdParam ? { worker_id: workerIdParam } : {}),
          ...(rolesParam ? { roles: rolesParam } : {}),
        })

        const implicitWorkerId =
          presenceParam && eventTypes?.has('task.claimable')
            ? this.registerImplicitStreamListener({
                ...(workerIdParam ? { worker_id: workerIdParam } : {}),
                ...(rolesParam ? { roles: rolesParam } : {}),
                ...(typeof filterArgs?.['role'] === 'string'
                  ? { roleFilter: filterArgs['role'] }
                  : {}),
              })
            : null

        const currentCursor = `evt-${String(this.eventSeq)}`
        let subscriberRef: SseSubscriber | undefined

        const stream = new ReadableStream<Uint8Array>({
          start: (controller) => {
            const sub: SseSubscriber = {
              controller,
              eventTypes,
              ...(boardId ? { boardId } : {}),
              closed: false,
            }
            subscriberRef = sub
            this.subscribers.add(sub)

            controller.enqueue(
              this.encoder.encode(
                `event: open\ndata: ${JSON.stringify({ cursor: currentCursor })}\n\n`,
              ),
            )

            if (requestedCursor) {
              const idx = this.eventLog.findIndex((ev) => ev.cursor === requestedCursor)
              const replay = idx >= 0 ? this.eventLog.slice(idx + 1) : []
              for (const ev of replay) {
                if (eventTypes && !eventTypes.has(ev.event)) {
                  continue
                }
                if (boardId && ev.payload['board_id'] && ev.payload['board_id'] !== boardId) {
                  continue
                }
                controller.enqueue(
                  this.encoder.encode(
                    `event: message\nid: ${ev.cursor ?? ev.eventId}\ndata: ${JSON.stringify(ev)}\n\n`,
                  ),
                )
              }
            }

            request.signal.addEventListener(
              'abort',
              () => {
                if (!sub.closed) {
                  sub.closed = true
                  this.subscribers.delete(sub)
                  this.removeImplicitStreamListener(implicitWorkerId)
                  try {
                    controller.close()
                  } catch {
                    // Already closed
                  }
                }
              },
              { once: true },
            )
          },
          cancel: () => {
            if (subscriberRef) {
              subscriberRef.closed = true
              this.subscribers.delete(subscriberRef)
            }
            this.removeImplicitStreamListener(implicitWorkerId)
          },
        })

        return new HttpResponse(stream, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
          },
        })
      }

      if (body.method === 'events/poll') {
        const params = body.params ?? {}
        const requestedCursor = typeof params['cursor'] === 'string' ? params['cursor'] : null
        const idx = requestedCursor
          ? this.eventLog.findIndex((ev) => ev.cursor === requestedCursor)
          : -1
        const events = idx >= 0 ? this.eventLog.slice(idx + 1) : []
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            events,
            cursor: `evt-${String(this.eventSeq)}`,
            hasMore: false,
            nextPollMs: 50,
          },
        })
      }

      if (body.method === 'initialize') {
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'supersonic-fake-board', version: '1.0.0' },
          },
        })
      }

      if (body.method === 'tools/call') {
        const name = typeof body.params?.['name'] === 'string' ? body.params['name'] : ''
        const parsedArgs = z.record(z.string(), z.unknown()).safeParse(body.params?.['arguments'])
        const args = parsedArgs.success ? parsedArgs.data : {}
        try {
          const result = this.handleToolCall(name, args)
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(result) }],
              structuredContent: result,
            },
          })
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: message }],
            },
          })
        }
      }

      return HttpResponse.json({
        jsonrpc: '2.0',
        id: body.id,
        error: { code: -32_601, message: `Method not found: ${body.method}` },
      })
    })
  }
}

export interface FakeProjectOptions {
  endpoint?: string
  projectId?: string
  projectName?: string
  boards: readonly FakeBoard[]
  disableStream?: boolean
}

export interface RecordedEventRequest {
  events?: string[]
  arguments?: Record<string, unknown>
  cursor?: string | null
  presence?: boolean
  worker_id?: string
  roles?: string[]
}

export class FakeProject {
  readonly endpoint: string
  readonly projectId: string
  readonly projectName: string
  readonly disableStream: boolean
  readonly streamRequests: RecordedEventRequest[] = []
  readonly pollRequests: RecordedEventRequest[] = []

  private readonly boardsById = new Map<string, FakeBoard>()
  private readonly archivedBoardIds = new Set<string>()
  private readonly removedBoardIds = new Set<string>()
  private readonly eventLog: WorkspaceEvent[] = []
  private readonly subscribers = new Set<SseSubscriber>()
  private readonly encoder = new TextEncoder()
  private eventSeq = 0

  constructor(options: FakeProjectOptions) {
    this.endpoint = options.endpoint ?? options.boards[0]?.endpoint ?? DEFAULT_MCP_ENDPOINT
    this.projectId = options.projectId ?? options.boards[0]?.projectId ?? 'p-1'
    this.projectName = options.projectName ?? 'Fake Multi-Board Project'
    this.disableStream = options.disableStream ?? false

    for (const board of options.boards) {
      this.boardsById.set(board.boardId, board)
      board.onEvent((boardEvent) => {
        this.recordAndBroadcast(boardEvent)
      })
    }
  }

  getBoard(boardId: string): FakeBoard | undefined {
    return this.boardsById.get(boardId)
  }

  archiveBoard(boardId: string, options?: { emitEvent?: boolean }): WorkspaceEvent | null {
    if (!this.boardsById.has(boardId)) {
      return null
    }
    this.archivedBoardIds.add(boardId)
    if (options?.emitEvent === false) {
      return null
    }
    return this.recordAndBroadcast({
      event: 'board.updated',
      eventId: `ev-archive-${String(this.eventSeq + 1)}-${boardId}`,
      occurredAt: new Date().toISOString(),
      payload: {
        project_id: this.projectId,
        board_id: boardId,
        action: 'board.archived',
        task_id: null,
      },
    })
  }

  removeBoard(boardId: string, options?: { emitEvent?: boolean }): WorkspaceEvent | null {
    if (!this.boardsById.has(boardId)) {
      return null
    }
    this.removedBoardIds.add(boardId)
    if (options?.emitEvent === false) {
      return null
    }
    return this.recordAndBroadcast({
      event: 'board.updated',
      eventId: `ev-delete-${String(this.eventSeq + 1)}-${boardId}`,
      occurredAt: new Date().toISOString(),
      payload: {
        project_id: this.projectId,
        board_id: boardId,
        action: 'board.deleted',
        task_id: null,
      },
    })
  }

  private recordAndBroadcast(rawEvent: WorkspaceEvent): WorkspaceEvent {
    const seq = ++this.eventSeq
    const cursor = `proj-evt-${String(seq)}`
    const event: WorkspaceEvent = {
      ...rawEvent,
      cursor,
      eventId: rawEvent.eventId || `proj-ev-${String(seq)}`,
    }
    this.eventLog.push(event)
    const frame = `event: message\nid: ${cursor}\ndata: ${JSON.stringify(event)}\n\n`
    const encoded = this.encoder.encode(frame)

    for (const sub of this.subscribers) {
      if (sub.closed) {
        this.subscribers.delete(sub)
        continue
      }
      if (sub.eventTypes && !sub.eventTypes.has(event.event)) {
        continue
      }
      if (sub.boardId && event.payload['board_id'] && event.payload['board_id'] !== sub.boardId) {
        continue
      }
      try {
        sub.controller.enqueue(encoded)
      } catch {
        sub.closed = true
        this.subscribers.delete(sub)
      }
    }
    return event
  }

  closeStreams(): void {
    for (const sub of this.subscribers) {
      if (!sub.closed) {
        sub.closed = true
        try {
          sub.controller.close()
        } catch {
          // Already closed
        }
      }
    }
    this.subscribers.clear()
  }

  private resolveBoardOrError(
    boardId: string | null | undefined,
    taskId?: string,
  ): { ok: true; board: FakeBoard } | { ok: false; status: number; code: string; message: string } {
    let targetId = boardId ?? undefined
    if (!targetId && taskId) {
      for (const [bId, board] of this.boardsById) {
        if (board.getTask(taskId)) {
          targetId = bId
          break
        }
      }
    }
    if (!targetId) {
      return { ok: false, status: 400, code: 'board_required', message: 'board_id is required' }
    }
    if (this.removedBoardIds.has(targetId) || !this.boardsById.has(targetId)) {
      return {
        ok: false,
        status: 404,
        code: 'board_not_found',
        message: `Board ${targetId} not found`,
      }
    }
    if (this.archivedBoardIds.has(targetId)) {
      return {
        ok: false,
        status: 409,
        code: 'board_archived',
        message: `Board ${targetId} is archived`,
      }
    }
    return { ok: true, board: this.boardsById.get(targetId)! }
  }

  createHandlers(): RequestHandler[] {
    const baseUrl = serverUrlFromEndpoint(this.endpoint)
    return [
      http.post(this.endpoint, async ({ request }) => {
        const raw: unknown = await request.json()
        const body = McpJsonRpcBodySchema.parse(raw)

        if (body.method === 'events/stream') {
          const params = body.params ?? {}
          const rawEvents = Array.isArray(params['events'])
            ? params['events'].filter((item): item is string => typeof item === 'string')
            : undefined
          const parsedFilterArgs = z.record(z.string(), z.unknown()).safeParse(params['arguments'])
          const filterArgs = parsedFilterArgs.success ? parsedFilterArgs.data : undefined
          const requestedCursor = typeof params['cursor'] === 'string' ? params['cursor'] : null
          const presenceParam = typeof params['presence'] === 'boolean' ? params['presence'] : true
          const workerIdParam =
            typeof params['worker_id'] === 'string' ? params['worker_id'] : undefined
          const rolesParam = Array.isArray(params['roles'])
            ? params['roles'].filter((item): item is string => typeof item === 'string')
            : undefined
          this.streamRequests.push({
            ...(rawEvents ? { events: rawEvents } : {}),
            ...(filterArgs ? { arguments: filterArgs } : {}),
            cursor: requestedCursor,
            presence: presenceParam,
            ...(workerIdParam ? { worker_id: workerIdParam } : {}),
            ...(rolesParam ? { roles: rolesParam } : {}),
          })

          if (this.disableStream) {
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              error: { code: -32_601, message: 'events/stream unsupported' },
            })
          }

          const eventTypes = rawEvents ? new Set(rawEvents) : null
          const boardId =
            typeof filterArgs?.['board_id'] === 'string' ? filterArgs['board_id'] : undefined
          const currentCursor = `proj-evt-${String(this.eventSeq)}`
          let subscriberRef: SseSubscriber | undefined

          const stream = new ReadableStream<Uint8Array>({
            start: (controller) => {
              const sub: SseSubscriber = {
                controller,
                eventTypes,
                ...(boardId ? { boardId } : {}),
                closed: false,
              }
              subscriberRef = sub
              this.subscribers.add(sub)
              controller.enqueue(
                this.encoder.encode(
                  `event: open\ndata: ${JSON.stringify({ cursor: currentCursor })}\n\n`,
                ),
              )
              if (requestedCursor) {
                const idx = this.eventLog.findIndex((ev) => ev.cursor === requestedCursor)
                const replay = idx >= 0 ? this.eventLog.slice(idx + 1) : []
                for (const ev of replay) {
                  if (eventTypes && !eventTypes.has(ev.event)) {
                    continue
                  }
                  if (boardId && ev.payload['board_id'] && ev.payload['board_id'] !== boardId) {
                    continue
                  }
                  controller.enqueue(
                    this.encoder.encode(
                      `event: message\nid: ${ev.cursor ?? ev.eventId}\ndata: ${JSON.stringify(ev)}\n\n`,
                    ),
                  )
                }
              }
              request.signal.addEventListener(
                'abort',
                () => {
                  if (!sub.closed) {
                    sub.closed = true
                    this.subscribers.delete(sub)
                    try {
                      controller.close()
                    } catch {
                      // Already closed
                    }
                  }
                },
                { once: true },
              )
            },
            cancel: () => {
              if (subscriberRef) {
                subscriberRef.closed = true
                this.subscribers.delete(subscriberRef)
              }
            },
          })

          return new HttpResponse(stream, {
            status: 200,
            headers: {
              'content-type': 'text/event-stream',
              'cache-control': 'no-cache',
            },
          })
        }

        if (body.method === 'events/poll') {
          const params = body.params ?? {}
          const rawEvents = Array.isArray(params['events'])
            ? params['events'].filter((item): item is string => typeof item === 'string')
            : undefined
          const parsedFilterArgs = z.record(z.string(), z.unknown()).safeParse(params['arguments'])
          const filterArgs = parsedFilterArgs.success ? parsedFilterArgs.data : undefined
          const requestedCursor = typeof params['cursor'] === 'string' ? params['cursor'] : null
          this.pollRequests.push({
            ...(rawEvents ? { events: rawEvents } : {}),
            ...(filterArgs ? { arguments: filterArgs } : {}),
            cursor: requestedCursor,
          })

          const eventTypes = rawEvents ? new Set(rawEvents) : null
          const boardId =
            typeof filterArgs?.['board_id'] === 'string' ? filterArgs['board_id'] : undefined
          const idx = requestedCursor
            ? this.eventLog.findIndex((ev) => ev.cursor === requestedCursor)
            : -1
          const slice = idx >= 0 ? this.eventLog.slice(idx + 1) : this.eventLog
          const events = slice.filter((ev) => {
            if (eventTypes && !eventTypes.has(ev.event)) {
              return false
            }
            if (boardId && ev.payload['board_id'] && ev.payload['board_id'] !== boardId) {
              return false
            }
            return true
          })

          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              events,
              cursor: `proj-evt-${String(this.eventSeq)}`,
              hasMore: false,
              nextPollMs: 30,
            },
          })
        }

        if (body.method === 'initialize') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'supersonic-fake-project', version: '1.0.0' },
            },
          })
        }

        if (body.method === 'tools/call') {
          const name = typeof body.params?.['name'] === 'string' ? body.params['name'] : ''
          const parsedArgs = z.record(z.string(), z.unknown()).safeParse(body.params?.['arguments'])
          const args = parsedArgs.success ? parsedArgs.data : {}
          const boardId = typeof args['board_id'] === 'string' ? args['board_id'] : undefined
          const taskId = typeof args['task_id'] === 'string' ? args['task_id'] : undefined
          const resolved = this.resolveBoardOrError(boardId, taskId)
          if (!resolved.ok) {
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                isError: true,
                content: [{ type: 'text', text: resolved.message }],
              },
            })
          }
          try {
            const result = resolved.board.handleToolCall(name, args)
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(result) }],
                structuredContent: result,
              },
            })
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err)
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                isError: true,
                content: [{ type: 'text', text: message }],
              },
            })
          }
        }

        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32_601, message: `Method not found: ${body.method}` },
        })
      }),

      http.get(`${baseUrl}/api/v1/projects`, () => {
        return HttpResponse.json({
          projects: [{ id: this.projectId, name: this.projectName }],
        })
      }),

      http.get(`${baseUrl}/api/v1/projects/:projectId/boards`, () => {
        const boards = [...this.boardsById.values()]
          .filter(
            (b) => !this.archivedBoardIds.has(b.boardId) && !this.removedBoardIds.has(b.boardId),
          )
          .map((b) => ({ id: b.boardId, name: b.boardName, key: b.boardKey }))
        const archivedBoards = [...this.boardsById.values()]
          .filter(
            (b) => this.archivedBoardIds.has(b.boardId) && !this.removedBoardIds.has(b.boardId),
          )
          .map((b) => ({ id: b.boardId, name: b.boardName, key: b.boardKey, archived: true }))
        return HttpResponse.json({
          boards,
          archived_boards: archivedBoards,
        })
      }),

      http.get(`${baseUrl}/api/v1/projects/:projectId/boards/:boardId`, ({ params }) => {
        const resolved = this.resolveBoardOrError(String(params['boardId'] ?? ''))
        if (!resolved.ok) {
          return HttpResponse.json(
            { error: { code: resolved.code, message: resolved.message } },
            { status: resolved.status },
          )
        }
        return HttpResponse.json(resolved.board.getBoardMetadata())
      }),

      http.get(`${baseUrl}/api/v1/projects/:projectId/boards/:boardId/listeners`, ({ params }) => {
        const resolved = this.resolveBoardOrError(String(params['boardId'] ?? ''))
        if (!resolved.ok) {
          return HttpResponse.json(
            { error: { code: resolved.code, message: resolved.message } },
            { status: resolved.status },
          )
        }
        return HttpResponse.json(resolved.board.listListeners())
      }),

      http.post(
        `${baseUrl}/api/v1/projects/:projectId/boards/:boardId/listeners/heartbeat`,
        async ({ params, request }) => {
          const resolved = this.resolveBoardOrError(String(params['boardId'] ?? ''))
          if (!resolved.ok) {
            return HttpResponse.json(
              { error: { code: resolved.code, message: resolved.message } },
              { status: resolved.status },
            )
          }
          const body = z.record(z.string(), z.unknown()).parse(await request.json())
          const source = parseFakeListenerSource(body['source'])
          const mode = parseFakeListenerMode(body['mode'])
          const pollInterval =
            typeof body['poll_interval_seconds'] === 'number' ||
            body['poll_interval_seconds'] === null
              ? body['poll_interval_seconds']
              : undefined
          try {
            return HttpResponse.json(
              resolved.board.heartbeatListener({
                worker_id: String(body['worker_id']),
                roles: Array.isArray(body['roles']) ? body['roles'].map(String) : [],
                ...(source ? { source } : {}),
                ...(mode ? { mode } : {}),
                ...(pollInterval !== undefined ? { poll_interval_seconds: pollInterval } : {}),
                ...(typeof body['ttl_seconds'] === 'number'
                  ? { ttl_seconds: body['ttl_seconds'] }
                  : {}),
              }),
            )
          } catch (err) {
            return HttpResponse.json(
              { error: 'invalid', message: err instanceof Error ? err.message : 'invalid' },
              { status: 422 },
            )
          }
        },
      ),

      http.delete(
        `${baseUrl}/api/v1/projects/:projectId/boards/:boardId/listeners/:workerId`,
        ({ params }) => {
          const resolved = this.resolveBoardOrError(String(params['boardId'] ?? ''))
          if (!resolved.ok) {
            return HttpResponse.json(
              { error: { code: resolved.code, message: resolved.message } },
              { status: resolved.status },
            )
          }
          const workerId = decodeURIComponent(String(params['workerId'] ?? ''))
          return HttpResponse.json(resolved.board.stopListener(workerId))
        },
      ),

      http.get(`${baseUrl}/api/v1/projects/:projectId/tasks`, ({ request }) => {
        const url = new URL(request.url)
        const resolved = this.resolveBoardOrError(url.searchParams.get('board_id'))
        if (!resolved.ok) {
          return HttpResponse.json(
            { error: { code: resolved.code, message: resolved.message } },
            { status: resolved.status },
          )
        }
        const stage = url.searchParams.get('stage') ?? undefined
        const role = url.searchParams.get('role') ?? undefined
        const assigneeKind = url.searchParams.get('assignee_kind') ?? undefined
        const leasedParam = url.searchParams.get('leased')
        const claimableOnlyParam = url.searchParams.get('claimable_only')
        const includeCompletedParam = url.searchParams.get('include_completed')
        const args: Record<string, unknown> = {
          ...(stage ? { stage } : {}),
          ...(role ? { role } : {}),
          ...(assigneeKind ? { assignee_kind: assigneeKind } : {}),
          ...(leasedParam !== null ? { leased: leasedParam === 'true' } : {}),
          ...(claimableOnlyParam !== null ? { claimable_only: claimableOnlyParam === 'true' } : {}),
          ...(includeCompletedParam !== null
            ? { include_completed: includeCompletedParam !== 'false' }
            : {}),
        }
        resolved.board.toolCalls.push({ name: 'list_tasks', args })
        return HttpResponse.json(resolved.board.listTasks(args))
      }),

      http.get(`${baseUrl}/api/v1/projects/:projectId/tasks/:taskId`, ({ params, request }) => {
        const url = new URL(request.url)
        const taskId = String(params['taskId'] ?? '')
        const resolved = this.resolveBoardOrError(url.searchParams.get('board_id'), taskId)
        if (!resolved.ok) {
          return HttpResponse.json(
            { error: { code: resolved.code, message: resolved.message } },
            { status: resolved.status },
          )
        }
        resolved.board.toolCalls.push({ name: 'read_task', args: { task_id: taskId } })
        try {
          return HttpResponse.json(resolved.board.readTask(taskId))
        } catch (err) {
          return HttpResponse.json(
            {
              error: {
                code: 'not_found',
                message: err instanceof Error ? err.message : 'not_found',
              },
            },
            { status: 404 },
          )
        }
      }),
    ]
  }
}
