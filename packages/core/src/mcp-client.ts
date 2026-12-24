import { z } from 'zod'
import { SUPERSONIC_VERSION } from './config'

export const MCP_PROTOCOL_VERSION = '2025-11-25'

export interface McpRequestOptions {
  endpoint: string
  token?: string
  method: string
  params?: Record<string, unknown>
  id?: string | number
  signal?: AbortSignal
  extraHeaders?: Record<string, string>
}

const McpErrorSchema = z.object({
  code: z.number(),
  message: z.string(),
  data: z.unknown().optional(),
})

const McpJsonRpcResponseSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number(), z.null()]),
  result: z.unknown().optional(),
  error: McpErrorSchema.optional(),
})

export type McpJsonRpcResponse = z.infer<typeof McpJsonRpcResponseSchema>

const ToolCallResultSchema = z.object({
  content: z
    .array(
      z.object({
        type: z.string(),
        text: z.string().optional(),
      }),
    )
    .optional(),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
})

export const BoardTaskSummarySchema = z.object({
  id: z.string(),
  key: z.string(),
  title: z.string(),
  status: z.string(),
  board_id: z.string().optional(),
  role: z.string().nullable().optional(),
  assignee_kind: z.string().nullable().optional(),
  assignee_handle: z.string().nullable().optional(),
  assignee_account_id: z.string().nullable().optional(),
  leased: z.boolean().optional(),
  lease_run: z.string().nullable().optional(),
  expires_at: z.string().nullable().optional(),
  claimable: z.boolean().optional(),
  cursor: z.union([z.number(), z.string()]).nullable().optional(),
  due_date: z.string().nullable().optional(),
  checkpoint: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  blockers: z.array(z.string()).default([]),
  prerequisites: z.array(z.string()).default([]),
})

export type BoardTaskSummary = z.infer<typeof BoardTaskSummarySchema>

export const BoardMetadataSchema = z.object({
  id: z.string(),
  name: z.string(),
  key: z.string(),
  archived: z.boolean().optional(),
  workflow_revision: z.string().optional(),
  role_guidance: z.record(z.string(), z.string()).optional(),
  roles: z.array(z.string()).default([]),
  stage_order: z.array(z.string()).default([]),
  statuses: z
    .record(
      z.string(),
      z.object({
        kind: z.string(),
        role: z.string().nullable().optional(),
      }),
    )
    .default({}),
})

export type BoardMetadata = z.infer<typeof BoardMetadataSchema>

export const StageCountsSchema = z.record(z.string(), z.number().int().nonnegative())

export type StageCounts = z.infer<typeof StageCountsSchema>

export const BoardSnapshotSchema = z.object({
  board: z.object({
    id: z.string(),
    name: z.string(),
    key: z.string(),
    archived: z.boolean().optional(),
    roles: z.array(z.string()).default([]),
    stage_order: z.array(z.string()).default([]),
    statuses: z
      .record(
        z.string(),
        z.object({
          kind: z.string(),
          role: z.string().nullable().optional(),
        }),
      )
      .default({}),
  }),
  tasks: z.array(BoardTaskSummarySchema).default([]),
  stage_counts: StageCountsSchema.optional(),
})

export type BoardSnapshot = z.infer<typeof BoardSnapshotSchema>

export const ListTasksResponseSchema = z.object({
  board: BoardSnapshotSchema.shape.board,
  project: z
    .object({
      id: z.string(),
      name: z.string(),
    })
    .optional(),
  items: z.array(BoardTaskSummarySchema).default([]),
  next: z.string().nullable().optional(),
  total: z.number().int().nonnegative().optional(),
  stage_counts: StageCountsSchema.optional(),
})

export type ListTasksResponse = z.infer<typeof ListTasksResponseSchema>

export const ProjectSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  archived: z.boolean().optional(),
})

export type ProjectSummary = z.infer<typeof ProjectSummarySchema>

export interface ProjectWorkflowStatusInput {
  kind: 'waiting' | 'claimable' | 'working' | 'completed' | 'human'
  role?: string | null
}

export interface ProjectWorkflowInput {
  roles: readonly string[]
  stage_order: readonly string[]
  statuses: Readonly<Record<string, ProjectWorkflowStatusInput>>
}

export const DEFAULT_PROJECT_WORKFLOW: ProjectWorkflowInput = {
  roles: ['developer', 'reviewer'],
  stage_order: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'],
  statuses: {
    Backlog: { kind: 'waiting', role: null },
    Ready: { kind: 'claimable', role: 'developer' },
    'In progress': { kind: 'working', role: 'developer' },
    'In review': { kind: 'claimable', role: 'reviewer' },
    Done: { kind: 'completed', role: null },
  },
}

export const CreateProjectResultSchema = z.object({
  id: z.string(),
  name: z.string(),
})

export type CreateProjectResult = z.infer<typeof CreateProjectResultSchema>

export const BoardListItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  key: z.string(),
  archived: z.boolean().optional(),
})

export type BoardListItem = z.infer<typeof BoardListItemSchema>

export interface BoardListResult {
  boards: BoardListItem[]
  archivedBoards: BoardListItem[]
}

export const TaskHistoryEntrySchema = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  action: z.string(),
  status: z.string().nullable().optional(),
  role: z.string().nullable().optional(),
  checkpoint: z.string().nullable().optional(),
  assignee_kind: z.enum(['role', 'human']).nullable().optional(),
  assignee_handle: z.string().nullable().optional(),
  assignee_account_id: z.string().nullable().optional(),
  run_id: z.string().nullable().optional(),
  credential_id: z.string().nullable().optional(),
  inserted_at: z.string().nullable().optional(),
})

export type TaskHistoryEntry = z.infer<typeof TaskHistoryEntrySchema>

export const TaskHistoryPageSchema = z.object({
  items: z.array(TaskHistoryEntrySchema).default([]),
  next: z.string().nullable().optional(),
})

export type TaskHistoryPage = z.infer<typeof TaskHistoryPageSchema>

export const TaskDetailResponseSchema = z.object({
  task: BoardTaskSummarySchema,
  board: BoardSnapshotSchema.shape.board.optional(),
  prerequisites: z.array(z.string()).optional(),
  history: TaskHistoryPageSchema.optional(),
  cursor: z.union([z.number(), z.string()]).nullable().optional(),
})

export type TaskDetailResponse = z.infer<typeof TaskDetailResponseSchema>

export const ClaimTaskResponseSchema = z.object({
  outcome: z.string().optional(),
  lease_id: z.string().optional(),
  run_id: z.string().optional(),
  expires_at: z.string().optional(),
  task: BoardTaskSummarySchema.nullable().optional(),
  role_guidance: z.string().nullable().optional(),
})

export type ClaimTaskResponse = z.infer<typeof ClaimTaskResponseSchema>

export const PageRecordSchema = z.object({
  id: z.string(),
  title: z.string(),
  parent_id: z.string().nullable().default(null),
  position: z.number().int(),
  archive_root_id: z.string().nullable().optional(),
  location: z.string().optional(),
})

export type PageRecord = z.infer<typeof PageRecordSchema>

export const ListPagesResponseSchema = z.object({
  items: z.array(PageRecordSchema).default([]),
  next: z.string().nullable().optional(),
})

export type ListPagesResponse = z.infer<typeof ListPagesResponseSchema>

export const DocumentSnapshotSchema = z.object({
  id: z.string(),
  title: z.string(),
  revision: z.number().int().nonnegative(),
  markdown: z.string(),
  parent_id: z.string().nullable().optional(),
  archive_root_id: z.string().nullable().optional(),
  position: z.number().int().optional(),
})

export type DocumentSnapshot = z.infer<typeof DocumentSnapshotSchema>

export const LinkSearchKindSchema = z.enum(['all', 'document', 'task'])

export type LinkSearchKind = z.infer<typeof LinkSearchKindSchema>

export const LinkSearchItemSchema = z.object({
  kind: z.enum(['document', 'task', 'event']),
  id: z.string(),
  title: z.string(),
  path: z.string(),
  key: z.string().optional(),
  status: z.string().optional(),
})

export type LinkSearchItem = z.infer<typeof LinkSearchItemSchema>

export const SearchLinksResponseSchema = z.object({
  items: z.array(LinkSearchItemSchema).default([]),
  next: z.string().nullable().optional(),
})

export type SearchLinksResponse = z.infer<typeof SearchLinksResponseSchema>

export const CalendarEventSchema = z.object({
  id: z.string(),
  title: z.string(),
  starts_at: z.string(),
  ends_at: z.string(),
  document_id: z.string().nullable().default(null),
  task_ids: z.array(z.string()).default([]),
})

export type CalendarEvent = z.infer<typeof CalendarEventSchema>

export const ListEventsResponseSchema = z.object({
  items: z.array(CalendarEventSchema).default([]),
  next: z.string().nullable().optional(),
})

export type ListEventsResponse = z.infer<typeof ListEventsResponseSchema>

export class McpRpcError extends Error {
  readonly code: number
  readonly data: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(`MCP error ${String(code)}: ${message}`)
    this.name = 'McpRpcError'
    this.code = code
    this.data = data
  }
}

export class McpToolError extends Error {
  readonly code: string
  readonly details?: Record<string, unknown>
  readonly status?: number

  constructor(
    code: string,
    message: string,
    options?: { details?: Record<string, unknown>; status?: number },
  ) {
    super(message)
    this.name = 'McpToolError'
    this.code = code
    if (options?.details !== undefined) {
      this.details = options.details
    }
    if (options?.status !== undefined) {
      this.status = options.status
    }
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractExtraDetails(obj: Record<string, unknown>): Record<string, unknown> | undefined {
  const extra: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (key !== 'error' && key !== 'message') {
      extra[key] = value
    }
  }
  return Object.keys(extra).length > 0 ? extra : undefined
}

function buildMcpToolError(structuredContent: unknown, errorText?: string): McpToolError {
  let obj: Record<string, unknown> | undefined
  if (isPlainRecord(structuredContent)) {
    obj = structuredContent
  } else if (errorText && errorText.trim().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(errorText)
      if (isPlainRecord(parsed)) {
        obj = parsed
      }
    } catch {
      // Fall back to plain-text parsing
    }
  }

  if (obj) {
    const code =
      typeof obj['error'] === 'string' && obj['error'].trim().length > 0
        ? obj['error'].trim()
        : 'mcp_tool_error'
    const message =
      typeof obj['message'] === 'string' && obj['message'].trim().length > 0
        ? obj['message']
        : (errorText ?? code)
    const details = extractExtraDetails(obj)
    return new McpToolError(code, message, details ? { details } : undefined)
  }

  if (errorText) {
    const trimmed = errorText.trim()
    if (/^[a-z][a-z0-9_]*$/.test(trimmed)) {
      return new McpToolError(trimmed, trimmed)
    }
    const prefixed = /^([a-z][a-z0-9_]*):\s*(.+)$/s.exec(trimmed)
    if (prefixed) {
      return new McpToolError(prefixed[1]!, prefixed[2]!)
    }
    return new McpToolError('mcp_tool_error', errorText)
  }

  return new McpToolError('mcp_tool_error', 'MCP tool returned an error')
}

export async function sendMcpRequest(options: McpRequestOptions): Promise<unknown> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
    ...options.extraHeaders,
  }

  if (options.token) {
    headers['authorization'] = `Bearer ${options.token}`
  }

  const response = await fetch(options.endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: options.id ?? 1,
      method: options.method,
      params: options.params ?? {},
    }),
    ...(options.signal ? { signal: options.signal } : {}),
  })

  if (!response.ok) {
    let code = `http_${String(response.status)}`
    let bodyMessage: string | undefined
    let details: Record<string, unknown> | undefined
    try {
      const rawBody: unknown = await response.json()
      if (isPlainRecord(rawBody)) {
        if (typeof rawBody['error'] === 'string' && rawBody['error'].trim().length > 0) {
          code = rawBody['error'].trim()
        }
        if (typeof rawBody['message'] === 'string' && rawBody['message'].trim().length > 0) {
          bodyMessage = rawBody['message']
        }
        details = extractExtraDetails(rawBody)
      }
    } catch {
      // Ignore non-JSON error responses
    }
    const message = bodyMessage
      ? `MCP HTTP ${String(response.status)}: ${bodyMessage}`
      : `MCP HTTP ${String(response.status)}`
    throw new McpToolError(code, message, {
      status: response.status,
      ...(details ? { details } : {}),
    })
  }

  const raw: unknown = await response.json()
  const payload = McpJsonRpcResponseSchema.parse(raw)
  if (payload.error) {
    throw new McpRpcError(payload.error.code, payload.error.message, payload.error.data)
  }

  return payload.result
}

function unwrapToolResult(raw: unknown): unknown {
  const parsed = ToolCallResultSchema.safeParse(raw)
  if (!parsed.success) {
    return raw
  }

  const { structuredContent, content, isError } = parsed.data
  if (isError) {
    const errorText = content?.find((item) => item.type === 'text' && item.text)?.text
    throw buildMcpToolError(structuredContent, errorText)
  }

  if (structuredContent !== undefined) {
    return structuredContent
  }

  const firstText = content?.find((item) => item.type === 'text' && item.text)?.text
  if (firstText !== undefined) {
    try {
      return JSON.parse(firstText) as unknown
    } catch {
      return firstText
    }
  }

  return raw
}

export interface McpClientOptions {
  endpoint: string
  token?: string
  readonly?: boolean
}

export interface ListTasksOptions {
  signal?: AbortSignal
  claimableOnly?: boolean
  role?: string
  stage?: string
  leased?: boolean
  assigneeKind?: 'role' | 'human'
  includeCompleted?: boolean
}

export class McpClient {
  readonly endpoint: string
  readonly token: string | undefined
  readonly readonly: boolean
  private nextId = 1

  constructor(options: McpClientOptions) {
    this.readonly = options.readonly === true
    const normalizedEndpoint = options.endpoint.replace(/\/+$/, '')
    this.endpoint =
      this.readonly && normalizedEndpoint.endsWith('/mcp')
        ? `${normalizedEndpoint}/readonly`
        : options.endpoint
    this.token = options.token
  }

  async request(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const id = this.nextId++
    return sendMcpRequest({
      endpoint: this.endpoint,
      ...(this.token ? { token: this.token } : {}),
      method,
      ...(params ? { params } : {}),
      id,
      ...(this.readonly ? { extraHeaders: { 'x-mcp-readonly': 'true' } } : {}),
      ...(signal ? { signal } : {}),
    })
  }

  async initialize(
    clientName = 'supersonic-cli',
    clientVersion = SUPERSONIC_VERSION,
  ): Promise<unknown> {
    return this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: clientName, version: clientVersion },
    })
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    const result = await this.request('tools/call', { name, arguments: args }, signal)
    return unwrapToolResult(result)
  }

  async listProjects(signal?: AbortSignal): Promise<ProjectSummary[]> {
    const raw = await this.callTool('list_projects', {}, signal)
    const schema = z.union([
      z.array(ProjectSummarySchema),
      z.object({ projects: z.array(ProjectSummarySchema) }),
    ])
    const parsed = schema.parse(raw)
    return Array.isArray(parsed) ? parsed : parsed.projects
  }

  async createProject(
    name: string,
    workflow: ProjectWorkflowInput = DEFAULT_PROJECT_WORKFLOW,
    signal?: AbortSignal,
  ): Promise<CreateProjectResult> {
    const trimmed = name.trim()
    if (!trimmed) {
      throw new Error('Project name must not be empty.')
    }
    const raw = await this.callTool(
      'create_project',
      {
        name: trimmed,
        workflow: {
          roles: [...workflow.roles],
          stage_order: [...workflow.stage_order],
          statuses: { ...workflow.statuses },
        },
      },
      signal,
    )
    return CreateProjectResultSchema.parse(raw)
  }

  async listBoardOptions(projectId: string, signal?: AbortSignal): Promise<BoardListResult> {
    const raw = await this.callTool('get_project_context', { project_id: projectId }, signal)
    const schema = z.union([
      z.array(BoardListItemSchema),
      z.object({
        boards: z.array(BoardListItemSchema),
        archived_boards: z.array(BoardListItemSchema).optional(),
      }),
    ])
    const parsed = schema.parse(raw)
    if (Array.isArray(parsed)) {
      return {
        boards: parsed.filter((board) => !board.archived),
        archivedBoards: parsed.filter((board) => board.archived === true),
      }
    }
    const active: BoardListItem[] = []
    const archived: BoardListItem[] = [...(parsed.archived_boards ?? [])]
    for (const board of parsed.boards) {
      if (board.archived === true) {
        archived.push(board)
      } else {
        active.push(board)
      }
    }
    return { boards: active, archivedBoards: archived }
  }

  async listBoards(projectId: string, signal?: AbortSignal): Promise<BoardListItem[]> {
    const result = await this.listBoardOptions(projectId, signal)
    return result.boards
  }

  async listTasks(
    projectId: string,
    boardId: string,
    signalOrOptions?: AbortSignal | ListTasksOptions,
  ): Promise<BoardSnapshot> {
    const options: ListTasksOptions =
      signalOrOptions === undefined
        ? {}
        : 'aborted' in signalOrOptions
          ? { signal: signalOrOptions }
          : signalOrOptions

    const baseArgs: Record<string, unknown> = {
      project_id: projectId,
      board_id: boardId,
      format: 'full',
      ...(options.claimableOnly !== undefined ? { claimable_only: options.claimableOnly } : {}),
      ...(options.role !== undefined ? { role: options.role } : {}),
      ...(options.stage !== undefined ? { stage: options.stage } : {}),
      ...(options.leased !== undefined ? { leased: options.leased } : {}),
      ...(options.assigneeKind !== undefined ? { assignee_kind: options.assigneeKind } : {}),
      ...(options.includeCompleted !== undefined
        ? { include_completed: options.includeCompleted }
        : {}),
    }

    const firstRaw = await this.callTool('list_tasks', baseArgs, options.signal)
    let page = ListTasksResponseSchema.parse(firstRaw)
    const board = page.board
    let stageCounts = page.stage_counts
    const tasks: BoardTaskSummary[] = [...page.items]
    const seenCursors = new Set<string>()

    while (page.next) {
      if (seenCursors.has(page.next)) {
        throw new Error('Pagination cursor loop detected in list_tasks')
      }
      seenCursors.add(page.next)
      const nextRaw = await this.callTool(
        'list_tasks',
        {
          ...baseArgs,
          cursor: page.next,
        },
        options.signal,
      )
      page = ListTasksResponseSchema.parse(nextRaw)
      if (page.stage_counts !== undefined) {
        stageCounts = page.stage_counts
      }
      tasks.push(...page.items)
    }

    return BoardSnapshotSchema.parse({
      board,
      tasks,
      ...(stageCounts !== undefined ? { stage_counts: stageCounts } : {}),
    })
  }

  async readTask(
    projectId: string,
    boardId: string,
    taskId: string,
    signal?: AbortSignal,
  ): Promise<TaskDetailResponse> {
    const raw = await this.callTool(
      'read_task',
      { project_id: projectId, board_id: boardId, task_id: taskId },
      signal,
    )
    return TaskDetailResponseSchema.parse(raw)
  }

  async claimTask(
    projectId: string,
    boardId: string,
    taskId: string,
    runId: string,
    signal?: AbortSignal,
  ): Promise<ClaimTaskResponse> {
    const raw = await this.callTool(
      'claim',
      { project_id: projectId, board_id: boardId, task_id: taskId, run_id: runId },
      signal,
    )
    return ClaimTaskResponseSchema.parse(raw)
  }

  async claimNext(
    projectId: string,
    boardId: string,
    role: string,
    runId: string,
    signal?: AbortSignal,
  ): Promise<ClaimTaskResponse> {
    const raw = await this.callTool(
      'claim',
      { project_id: projectId, board_id: boardId, role, run_id: runId },
      signal,
    )
    return ClaimTaskResponseSchema.parse(raw)
  }

  async listPages(projectId: string, signal?: AbortSignal): Promise<PageRecord[]> {
    const firstRaw = await this.callTool('list_pages', { project_id: projectId }, signal)
    let page = ListPagesResponseSchema.parse(firstRaw)
    const items: PageRecord[] = [...page.items]
    const seenCursors = new Set<string>()

    while (page.next) {
      if (seenCursors.has(page.next)) {
        throw new Error('Pagination cursor loop detected in list_pages')
      }
      seenCursors.add(page.next)
      const nextRaw = await this.callTool(
        'list_pages',
        { project_id: projectId, cursor: page.next },
        signal,
      )
      page = ListPagesResponseSchema.parse(nextRaw)
      items.push(...page.items)
    }

    return items
  }

  async readDocument(
    projectId: string,
    documentId: string,
    signal?: AbortSignal,
  ): Promise<DocumentSnapshot> {
    const raw = await this.callTool(
      'read_document',
      { project_id: projectId, document_id: documentId },
      signal,
    )
    return DocumentSnapshotSchema.parse(raw)
  }

  async searchLinks(
    projectId: string,
    query: string,
    kind?: LinkSearchKind,
    signal?: AbortSignal,
  ): Promise<LinkSearchItem[]> {
    const baseArgs: Record<string, unknown> = {
      project_id: projectId,
      query,
      ...(kind ? { kind } : {}),
    }
    const firstRaw = await this.callTool('search_workspace', baseArgs, signal)
    let page = SearchLinksResponseSchema.parse(firstRaw)
    const items: LinkSearchItem[] = [...page.items]
    const seenCursors = new Set<string>()

    while (page.next) {
      if (seenCursors.has(page.next)) {
        throw new Error('Pagination cursor loop detected in search_workspace')
      }
      seenCursors.add(page.next)
      const nextRaw = await this.callTool(
        'search_workspace',
        { ...baseArgs, cursor: page.next },
        signal,
      )
      page = SearchLinksResponseSchema.parse(nextRaw)
      items.push(...page.items)
    }

    return items
  }

  async listEvents(projectId: string, signal?: AbortSignal): Promise<CalendarEvent[]> {
    const firstRaw = await this.callTool(
      'manage_events',
      { action: 'list', project_id: projectId },
      signal,
    )
    let page = ListEventsResponseSchema.parse(firstRaw)
    const items: CalendarEvent[] = [...page.items]
    const seenCursors = new Set<string>()

    while (page.next) {
      if (seenCursors.has(page.next)) {
        throw new Error('Pagination cursor loop detected in manage_events')
      }
      seenCursors.add(page.next)
      const nextRaw = await this.callTool(
        'manage_events',
        { action: 'list', project_id: projectId, cursor: page.next },
        signal,
      )
      page = ListEventsResponseSchema.parse(nextRaw)
      items.push(...page.items)
    }

    return items
  }
}
