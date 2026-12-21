import { z } from 'zod'
import { SUPERSONIC_VERSION } from './config'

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
  role: z.string().nullable().optional(),
  assignee_kind: z.string().nullable().optional(),
  assignee_handle: z.string().nullable().optional(),
  assignee_account_id: z.string().nullable().optional(),
  leased: z.boolean().optional(),
  lease_run: z.string().nullable().optional(),
  checkpoint: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
})

export type BoardTaskSummary = z.infer<typeof BoardTaskSummarySchema>

export const BoardMetadataSchema = z.object({
  id: z.string(),
  name: z.string(),
  key: z.string(),
  archived: z.boolean().optional(),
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

export const BoardSnapshotSchema = z.object({
  board: z.object({
    id: z.string(),
    name: z.string(),
    key: z.string(),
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
})

export type ListTasksResponse = z.infer<typeof ListTasksResponseSchema>

export const ProjectSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
})

export type ProjectSummary = z.infer<typeof ProjectSummarySchema>

export const BoardListItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  key: z.string(),
})

export type BoardListItem = z.infer<typeof BoardListItemSchema>

export const TaskDetailResponseSchema = z.object({
  task: BoardTaskSummarySchema,
})

export type TaskDetailResponse = z.infer<typeof TaskDetailResponseSchema>

export const ClaimTaskResponseSchema = z.object({
  outcome: z.string().optional(),
  lease_id: z.string().optional(),
  run_id: z.string().optional(),
  expires_at: z.string().optional(),
  task: BoardTaskSummarySchema.optional(),
  role_guidance: z.string().nullable().optional(),
})

export type ClaimTaskResponse = z.infer<typeof ClaimTaskResponseSchema>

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
    throw new Error(`MCP HTTP ${String(response.status)}`)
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
    throw new Error(errorText ?? 'MCP tool returned an error')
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
}

export class McpClient {
  readonly endpoint: string
  readonly token: string | undefined
  private nextId = 1

  constructor(options: McpClientOptions) {
    this.endpoint = options.endpoint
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
      ...(signal ? { signal } : {}),
    })
  }

  async initialize(
    clientName = 'supersonic-cli',
    clientVersion = SUPERSONIC_VERSION,
  ): Promise<unknown> {
    return this.request('initialize', {
      protocolVersion: '2025-03-26',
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

  async listBoards(projectId: string, signal?: AbortSignal): Promise<BoardListItem[]> {
    const raw = await this.callTool('list_boards', { project_id: projectId }, signal)
    const schema = z.union([
      z.array(BoardListItemSchema),
      z.object({ boards: z.array(BoardListItemSchema) }),
    ])
    const parsed = schema.parse(raw)
    return Array.isArray(parsed) ? parsed : parsed.boards
  }

  async openBoard(
    projectId: string,
    boardId: string,
    signal?: AbortSignal,
  ): Promise<BoardSnapshot> {
    const firstRaw = await this.callTool(
      'list_tasks',
      { project_id: projectId, board_id: boardId, format: 'full' },
      signal,
    )
    let page = ListTasksResponseSchema.parse(firstRaw)
    const board = page.board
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
          project_id: projectId,
          board_id: boardId,
          format: 'full',
          cursor: page.next,
        },
        signal,
      )
      page = ListTasksResponseSchema.parse(nextRaw)
      tasks.push(...page.items)
    }

    return BoardSnapshotSchema.parse({ board, tasks })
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
      'claim_task',
      { project_id: projectId, board_id: boardId, task_id: taskId, run_id: runId },
      signal,
    )
    return ClaimTaskResponseSchema.parse(raw)
  }
}
