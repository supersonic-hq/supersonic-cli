import { z } from 'zod'
import { mcpEndpointForServer, normalizeServerUrl } from './config'
import {
  BoardListenerHeartbeatResponseSchema,
  ListBoardListenersResponseSchema,
  StopBoardListenerResponseSchema,
  type BoardListenerHeartbeatResponse,
  type HeartbeatBoardListenersInput,
  type ListBoardListenersResponse,
  type StopBoardListenerResponse,
} from './listeners'
import {
  BoardListItemSchema,
  BoardMetadataSchema,
  BoardSnapshotSchema,
  BoardTaskSummarySchema,
  ClaimTaskResponseSchema,
  DEFAULT_PROJECT_WORKFLOW,
  DocumentSnapshotSchema,
  ListEventsResponseSchema,
  ListPagesResponseSchema,
  ListTasksResponseSchema,
  McpClient,
  PageRecordSchema,
  ProjectSummarySchema,
  SearchLinksResponseSchema,
  TaskDetailResponseSchema,
  type BoardListItem,
  type BoardListResult,
  type BoardMetadata,
  type BoardSnapshot,
  type BoardTaskSummary,
  type CalendarEvent,
  type ClaimTaskResponse,
  type CreateProjectResult,
  type DocumentSnapshot,
  type LinkSearchItem,
  type LinkSearchKind,
  type ListEventsResponse,
  type ListPagesResponse,
  type ListTasksOptions,
  type ListTasksResponse,
  type PageRecord,
  type ProjectSummary,
  type ProjectWorkflowInput,
  type SearchLinksResponse,
  type TaskDetailResponse,
} from './mcp-client'

export const DEFAULT_MAX_PAGES = 50

export function dedupeById<T extends { readonly id: string | number }>(items: readonly T[]): T[] {
  const result: T[] = []
  const indexById = new Map<string, number>()
  for (const item of items) {
    const key = String(item.id)
    const existingIdx = indexById.get(key)
    if (existingIdx !== undefined) {
      result[existingIdx] = item
    } else {
      indexById.set(key, result.length)
      result.push(item)
    }
  }
  return result
}

export function mergeDedupeById<T extends { readonly id: string | number }>(
  existing: readonly T[],
  incoming: readonly T[],
): T[] {
  const result: T[] = []
  const indexById = new Map<string, number>()
  for (const item of existing) {
    const key = String(item.id)
    const existingIdx = indexById.get(key)
    if (existingIdx !== undefined) {
      result[existingIdx] = item
    } else {
      indexById.set(key, result.length)
      result.push(item)
    }
  }
  for (const item of incoming) {
    const key = String(item.id)
    const existingIdx = indexById.get(key)
    if (existingIdx !== undefined) {
      result[existingIdx] = item
    } else {
      indexById.set(key, result.length)
      result.push(item)
    }
  }
  return result
}

function resolveMaxPages(maxPages?: number): number {
  if (maxPages === undefined || !Number.isFinite(maxPages)) {
    return DEFAULT_MAX_PAGES
  }
  return Math.max(1, Math.floor(maxPages))
}

export const DocumentPassageResponseSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  revision: z.number().int().nonnegative(),
  first: z.number().int().positive(),
  last: z.number().int().positive(),
  lines: z.array(z.string()).optional(),
  text: z.string().optional(),
  markdown: z.string().optional(),
  total_lines: z.number().int().nonnegative().optional(),
})

export type DocumentPassageResponse = z.infer<typeof DocumentPassageResponseSchema>

export const TaskMutationResultSchema = z
  .object({
    task: BoardTaskSummarySchema.optional(),
    task_id: z.string().optional(),
    id: z.string().optional(),
    outcome: z.string().optional(),
    lease_id: z.string().optional(),
    expires_at: z.string().optional(),
    archived: z.boolean().optional(),
  })
  .catchall(z.unknown())

export type TaskMutationResult = z.infer<typeof TaskMutationResultSchema>

export const PageArchiveResultSchema = z
  .object({
    id: z.string().optional(),
    archived_ids: z.array(z.string()).optional(),
    restored_ids: z.array(z.string()).optional(),
  })
  .catchall(z.unknown())

export type PageArchiveResult = z.infer<typeof PageArchiveResultSchema>

export interface SupersonicRestClientOptions {
  serverUrl: string
  token?: string
}

export interface ListTasksPageOptions extends ListTasksOptions {
  cursor?: string
  format?: 'full' | 'compact'
}

export interface ListTasksDrainOptions extends ListTasksOptions {
  maxPages?: number
}

export interface ListPagesDrainOptions {
  includeArchived?: boolean
  signal?: AbortSignal
  maxPages?: number
}

export interface SearchLinksDrainOptions {
  kind?: LinkSearchKind
  signal?: AbortSignal
  maxPages?: number
}

export interface ListEventsPageOptions {
  cursor?: string
  signal?: AbortSignal
}

export interface ListEventsDrainOptions {
  signal?: AbortSignal
  maxPages?: number
}

export interface CreateTaskInput {
  board_id: string
  title: string
  description?: string
  status?: string
  role?: string | null
  assignee_kind?: 'role' | 'human'
  assignee_handle?: string | null
  assignee_account_id?: string | null
  due_date?: string | null
  run_id?: string
}

export interface EditTaskInput {
  board_id?: string
  title?: string
  description?: string
  status?: string
  role?: string | null
  assignee_kind?: 'role' | 'human'
  assignee_handle?: string | null
  assignee_account_id?: string | null
  run_id?: string
}

export interface RenewLeaseInput {
  board_id?: string
  lease_id: string
  run_id: string
}

export interface CheckpointTaskInput {
  board_id?: string
  lease_id: string
  run_id: string
  checkpoint: string
}

export interface HandoffTaskInput {
  board_id?: string
  lease_id: string
  run_id: string
  status: string
  checkpoint: string
  role?: string | null
  assignee_kind?: 'role' | 'human'
  assignee_handle?: string | null
  assignee_account_id?: string | null
}

export interface ArchiveTaskInput {
  board_id?: string
  run_id?: string
}

export interface CreatePageInput {
  title: string
  parent_id?: string | null
  run_id?: string
}

export interface RenamePageInput {
  base_title: string
  title: string
  run_id?: string
}

export interface MovePageInput {
  base_location: string
  parent_id?: string | null
  before_id?: string | null
  run_id?: string
}

export interface ArchivePageInput {
  confirmed: string[]
  run_id?: string
}

export interface PatchPassageInput {
  base_revision: number
  first: number
  last: number
  replacement: string
  run_id?: string
}

export class RestApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details: Record<string, unknown> | undefined

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'RestApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export function serverUrlFromEndpoint(endpointOrServerUrl?: string): string {
  const normalized = normalizeServerUrl(endpointOrServerUrl)
  if (normalized.endsWith('/mcp/readonly')) {
    return normalized.slice(0, -'/mcp/readonly'.length)
  }
  if (normalized.endsWith('/mcp')) {
    return normalized.slice(0, -'/mcp'.length)
  }
  return normalized
}

const RecordSchema = z.record(z.string(), z.unknown())

function asRecord(value: unknown): Record<string, unknown> | undefined {
  const parsed = RecordSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

export class SupersonicRestClient {
  readonly serverUrl: string
  readonly token: string | undefined

  constructor(options: SupersonicRestClientOptions) {
    this.serverUrl = serverUrlFromEndpoint(options.serverUrl)
    this.token = options.token
  }

  private async requestJson(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    options?: {
      query?: Record<string, string | number | boolean | undefined>
      body?: unknown
      signal?: AbortSignal
    },
  ): Promise<unknown> {
    const url = new URL(`${this.serverUrl}${path}`)
    if (options?.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined) {
          url.searchParams.set(key, String(value))
        }
      }
    }

    const headers: Record<string, string> = {
      accept: 'application/json',
    }
    if (this.token) {
      headers['authorization'] = `Bearer ${this.token}`
    }
    if (options?.body !== undefined) {
      headers['content-type'] = 'application/json'
    }

    const response = await fetch(url.toString(), {
      method,
      headers,
      ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    })

    const rawText = await response.text()
    let parsedBody: unknown
    if (rawText.trim().length > 0) {
      try {
        parsedBody = JSON.parse(rawText) as unknown
      } catch {
        parsedBody = rawText
      }
    }

    if (!response.ok) {
      const record = asRecord(parsedBody)
      const nestedError = asRecord(record?.['error'])
      const errorCode =
        typeof record?.['error'] === 'string'
          ? record['error']
          : typeof nestedError?.['code'] === 'string'
            ? nestedError['code']
            : `http_${String(response.status)}`
      const errorMessage =
        typeof record?.['message'] === 'string'
          ? record['message']
          : typeof nestedError?.['message'] === 'string'
            ? nestedError['message']
            : typeof record?.['detail'] === 'string'
              ? record['detail']
              : `HTTP ${String(response.status)}: ${errorCode}`
      throw new RestApiError(response.status, errorCode, errorMessage, record)
    }

    return parsedBody
  }

  async listProjects(signal?: AbortSignal): Promise<ProjectSummary[]> {
    const raw = await this.requestJson('GET', '/api/v1/projects', signal ? { signal } : {})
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
    const mcp = new McpClient({
      endpoint: mcpEndpointForServer(this.serverUrl),
      ...(this.token ? { token: this.token } : {}),
    })
    return await mcp.createProject(name, workflow, signal)
  }

  async listBoardOptions(projectId: string, signal?: AbortSignal): Promise<BoardListResult> {
    const raw = await this.requestJson(
      'GET',
      `/api/v1/projects/${encodeURIComponent(projectId)}/boards`,
      signal ? { signal } : {},
    )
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

  async openBoard(
    projectId: string,
    boardId: string,
    signal?: AbortSignal,
  ): Promise<BoardMetadata> {
    const raw = await this.requestJson(
      'GET',
      `/api/v1/projects/${encodeURIComponent(projectId)}/boards/${encodeURIComponent(boardId)}`,
      signal ? { signal } : {},
    )
    return BoardMetadataSchema.parse(raw)
  }

  async listTasksPage(
    projectId: string,
    boardId: string,
    options: ListTasksPageOptions = {},
  ): Promise<ListTasksResponse> {
    const raw = await this.requestJson(
      'GET',
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks`,
      {
        query: {
          board_id: boardId,
          format: options.format ?? 'full',
          ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
          ...(options.stage !== undefined ? { stage: options.stage } : {}),
          ...(options.role !== undefined ? { role: options.role } : {}),
          ...(options.assigneeKind !== undefined ? { assignee_kind: options.assigneeKind } : {}),
          ...(options.leased !== undefined ? { leased: options.leased } : {}),
          ...(options.claimableOnly !== undefined ? { claimable_only: options.claimableOnly } : {}),
          ...(options.includeCompleted !== undefined
            ? { include_completed: options.includeCompleted }
            : {}),
        },
        ...(options.signal ? { signal: options.signal } : {}),
      },
    )
    return ListTasksResponseSchema.parse(raw)
  }

  async listTasks(
    projectId: string,
    boardId: string,
    signalOrOptions?: AbortSignal | ListTasksDrainOptions,
  ): Promise<BoardSnapshot> {
    const options: ListTasksDrainOptions =
      signalOrOptions === undefined
        ? {}
        : 'aborted' in signalOrOptions
          ? { signal: signalOrOptions }
          : signalOrOptions
    const maxPages = resolveMaxPages(options.maxPages)

    let page = await this.listTasksPage(projectId, boardId, options)
    const board = page.board
    let stageCounts = page.stage_counts
    let tasks: BoardTaskSummary[] = dedupeById(page.items)
    const seenCursors = new Set<string>()
    let pagesFetched = 1

    while (page.next && pagesFetched < maxPages) {
      if (seenCursors.has(page.next)) {
        throw new Error('Pagination cursor loop detected in listTasks')
      }
      seenCursors.add(page.next)
      page = await this.listTasksPage(projectId, boardId, {
        ...options,
        cursor: page.next,
      })
      if (page.stage_counts !== undefined) {
        stageCounts = page.stage_counts
      }
      pagesFetched += 1
      tasks = mergeDedupeById(tasks, page.items)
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
    signalOrOptions?: AbortSignal | { cursor?: string; signal?: AbortSignal },
  ): Promise<TaskDetailResponse> {
    const options =
      signalOrOptions === undefined
        ? {}
        : 'aborted' in signalOrOptions
          ? { signal: signalOrOptions }
          : signalOrOptions

    const raw = await this.requestJson(
      'GET',
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`,
      {
        query: {
          board_id: boardId,
          ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
        },
        ...(options.signal ? { signal: options.signal } : {}),
      },
    )
    return TaskDetailResponseSchema.parse(raw)
  }

  async createTask(
    projectId: string,
    input: CreateTaskInput,
    signal?: AbortSignal,
  ): Promise<TaskMutationResult> {
    const raw = await this.requestJson(
      'POST',
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks`,
      {
        body: input,
        ...(signal ? { signal } : {}),
      },
    )
    return TaskMutationResultSchema.parse(raw)
  }

  async editTask(
    projectId: string,
    taskId: string,
    input: EditTaskInput,
    signal?: AbortSignal,
  ): Promise<TaskMutationResult> {
    const raw = await this.requestJson(
      'PATCH',
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`,
      {
        body: input,
        ...(signal ? { signal } : {}),
      },
    )
    return TaskMutationResultSchema.parse(raw)
  }

  async setTaskDeadline(
    projectId: string,
    taskId: string,
    input: { board_id?: string; due_date: string | null },
    signal?: AbortSignal,
  ): Promise<TaskMutationResult> {
    const raw = await this.requestJson(
      'PUT',
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/deadline`,
      {
        body: input,
        ...(signal ? { signal } : {}),
      },
    )
    return TaskMutationResultSchema.parse(raw)
  }

  async claimTask(
    projectId: string,
    boardId: string,
    taskId: string,
    runId: string,
    signal?: AbortSignal,
  ): Promise<ClaimTaskResponse> {
    const raw = await this.requestJson(
      'POST',
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/claim`,
      {
        body: { board_id: boardId, run_id: runId },
        ...(signal ? { signal } : {}),
      },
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
    const raw = await this.requestJson(
      'POST',
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/claim`,
      {
        body: { board_id: boardId, role, run_id: runId },
        ...(signal ? { signal } : {}),
      },
    )
    return ClaimTaskResponseSchema.parse(raw)
  }

  async renewLease(
    projectId: string,
    taskId: string,
    input: RenewLeaseInput,
    signal?: AbortSignal,
  ): Promise<TaskMutationResult> {
    const raw = await this.requestJson(
      'POST',
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/renew`,
      {
        body: input,
        ...(signal ? { signal } : {}),
      },
    )
    return TaskMutationResultSchema.parse(raw)
  }

  async checkpointTask(
    projectId: string,
    taskId: string,
    input: CheckpointTaskInput,
    signal?: AbortSignal,
  ): Promise<TaskMutationResult> {
    const raw = await this.requestJson(
      'POST',
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/checkpoint`,
      {
        body: input,
        ...(signal ? { signal } : {}),
      },
    )
    return TaskMutationResultSchema.parse(raw)
  }

  async handoffTask(
    projectId: string,
    taskId: string,
    input: HandoffTaskInput,
    signal?: AbortSignal,
  ): Promise<TaskMutationResult> {
    const raw = await this.requestJson(
      'POST',
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/handoff`,
      {
        body: input,
        ...(signal ? { signal } : {}),
      },
    )
    return TaskMutationResultSchema.parse(raw)
  }

  async archiveTask(
    projectId: string,
    taskId: string,
    input: ArchiveTaskInput = {},
    signal?: AbortSignal,
  ): Promise<TaskMutationResult> {
    const raw = await this.requestJson(
      'POST',
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/archive`,
      {
        body: input,
        ...(signal ? { signal } : {}),
      },
    )
    return TaskMutationResultSchema.parse(raw)
  }

  async listPagesPage(
    projectId: string,
    options: { cursor?: string; includeArchived?: boolean; signal?: AbortSignal } = {},
  ): Promise<ListPagesResponse> {
    const raw = await this.requestJson(
      'GET',
      `/api/v1/projects/${encodeURIComponent(projectId)}/pages`,
      {
        query: {
          ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
          ...(options.includeArchived !== undefined
            ? { include_archived: options.includeArchived }
            : {}),
        },
        ...(options.signal ? { signal: options.signal } : {}),
      },
    )
    return ListPagesResponseSchema.parse(raw)
  }

  async listPages(
    projectId: string,
    signalOrOptions?: AbortSignal | ListPagesDrainOptions,
  ): Promise<PageRecord[]> {
    const options: ListPagesDrainOptions =
      signalOrOptions === undefined
        ? {}
        : 'aborted' in signalOrOptions
          ? { signal: signalOrOptions }
          : signalOrOptions
    const maxPages = resolveMaxPages(options.maxPages)

    let page = await this.listPagesPage(projectId, options)
    let items: PageRecord[] = dedupeById(page.items)
    const seenCursors = new Set<string>()
    let pagesFetched = 1

    while (page.next && pagesFetched < maxPages) {
      if (seenCursors.has(page.next)) {
        throw new Error('Pagination cursor loop detected in listPages')
      }
      seenCursors.add(page.next)
      page = await this.listPagesPage(projectId, {
        ...options,
        cursor: page.next,
      })
      pagesFetched += 1
      items = mergeDedupeById(items, page.items)
    }

    return items
  }

  async createPage(
    projectId: string,
    input: CreatePageInput,
    signal?: AbortSignal,
  ): Promise<PageRecord> {
    const raw = await this.requestJson(
      'POST',
      `/api/v1/projects/${encodeURIComponent(projectId)}/pages`,
      {
        body: input,
        ...(signal ? { signal } : {}),
      },
    )
    return PageRecordSchema.parse(raw)
  }

  async renamePage(
    projectId: string,
    pageId: string,
    input: RenamePageInput,
    signal?: AbortSignal,
  ): Promise<PageRecord> {
    const raw = await this.requestJson(
      'PUT',
      `/api/v1/projects/${encodeURIComponent(projectId)}/pages/${encodeURIComponent(pageId)}/title`,
      {
        body: input,
        ...(signal ? { signal } : {}),
      },
    )
    return PageRecordSchema.parse(raw)
  }

  async movePage(
    projectId: string,
    pageId: string,
    input: MovePageInput,
    signal?: AbortSignal,
  ): Promise<PageRecord> {
    const raw = await this.requestJson(
      'PUT',
      `/api/v1/projects/${encodeURIComponent(projectId)}/pages/${encodeURIComponent(pageId)}/location`,
      {
        body: input,
        ...(signal ? { signal } : {}),
      },
    )
    return PageRecordSchema.parse(raw)
  }

  async archivePage(
    projectId: string,
    pageId: string,
    input: ArchivePageInput,
    signal?: AbortSignal,
  ): Promise<PageArchiveResult> {
    const raw = await this.requestJson(
      'POST',
      `/api/v1/projects/${encodeURIComponent(projectId)}/pages/${encodeURIComponent(pageId)}/archive`,
      {
        body: input,
        ...(signal ? { signal } : {}),
      },
    )
    return PageArchiveResultSchema.parse(raw)
  }

  async restorePage(
    projectId: string,
    pageId: string,
    input: { run_id?: string } = {},
    signal?: AbortSignal,
  ): Promise<PageArchiveResult> {
    const raw = await this.requestJson(
      'POST',
      `/api/v1/projects/${encodeURIComponent(projectId)}/pages/${encodeURIComponent(pageId)}/restore`,
      {
        body: input,
        ...(signal ? { signal } : {}),
      },
    )
    return PageArchiveResultSchema.parse(raw)
  }

  async readDocument(
    projectId: string,
    documentId: string,
    signal?: AbortSignal,
  ): Promise<DocumentSnapshot> {
    const raw = await this.requestJson(
      'GET',
      `/api/v1/projects/${encodeURIComponent(projectId)}/documents/${encodeURIComponent(documentId)}`,
      signal ? { signal } : {},
    )
    return DocumentSnapshotSchema.parse(raw)
  }

  async readDocumentPassage(
    projectId: string,
    documentId: string,
    first: number,
    last: number,
    signal?: AbortSignal,
  ): Promise<DocumentPassageResponse> {
    const raw = await this.requestJson(
      'GET',
      `/api/v1/projects/${encodeURIComponent(projectId)}/documents/${encodeURIComponent(documentId)}/passage`,
      {
        query: { first, last },
        ...(signal ? { signal } : {}),
      },
    )
    return DocumentPassageResponseSchema.parse(raw)
  }

  async patchDocumentPassage(
    projectId: string,
    documentId: string,
    input: PatchPassageInput,
    signal?: AbortSignal,
  ): Promise<DocumentSnapshot> {
    const raw = await this.requestJson(
      'PATCH',
      `/api/v1/projects/${encodeURIComponent(projectId)}/documents/${encodeURIComponent(documentId)}/passage`,
      {
        body: input,
        ...(signal ? { signal } : {}),
      },
    )
    return DocumentSnapshotSchema.parse(raw)
  }

  async searchLinksPage(
    projectId: string,
    query: string,
    options: { kind?: LinkSearchKind; cursor?: string; signal?: AbortSignal } = {},
  ): Promise<SearchLinksResponse> {
    const raw = await this.requestJson(
      'GET',
      `/api/v1/projects/${encodeURIComponent(projectId)}/links`,
      {
        query: {
          q: query,
          ...(options.kind !== undefined ? { kind: options.kind } : {}),
          ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
        },
        ...(options.signal ? { signal: options.signal } : {}),
      },
    )
    return SearchLinksResponseSchema.parse(raw)
  }

  async searchLinks(
    projectId: string,
    query: string,
    kindOrOptions?: LinkSearchKind | SearchLinksDrainOptions,
    signal?: AbortSignal,
  ): Promise<LinkSearchItem[]> {
    const options: SearchLinksDrainOptions =
      typeof kindOrOptions === 'string'
        ? { kind: kindOrOptions, ...(signal ? { signal } : {}) }
        : {
            ...kindOrOptions,
            ...(signal && !kindOrOptions?.signal ? { signal } : {}),
          }
    const maxPages = resolveMaxPages(options.maxPages)

    let page = await this.searchLinksPage(projectId, query, {
      ...(options.kind ? { kind: options.kind } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    let items: LinkSearchItem[] = dedupeById(page.items)
    const seenCursors = new Set<string>()
    let pagesFetched = 1

    while (page.next && pagesFetched < maxPages) {
      if (seenCursors.has(page.next)) {
        throw new Error('Pagination cursor loop detected in searchLinks')
      }
      seenCursors.add(page.next)
      page = await this.searchLinksPage(projectId, query, {
        ...(options.kind ? { kind: options.kind } : {}),
        cursor: page.next,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      pagesFetched += 1
      items = mergeDedupeById(items, page.items)
    }

    return items
  }

  async listEventsPage(
    projectId: string,
    options: ListEventsPageOptions = {},
  ): Promise<ListEventsResponse> {
    const raw = await this.requestJson(
      'GET',
      `/api/v1/projects/${encodeURIComponent(projectId)}/calendar/events`,
      {
        ...(options.cursor !== undefined ? { query: { cursor: options.cursor } } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      },
    )
    return ListEventsResponseSchema.parse(raw)
  }

  async listEvents(
    projectId: string,
    signalOrOptions?: AbortSignal | ListEventsDrainOptions,
  ): Promise<CalendarEvent[]> {
    const options: ListEventsDrainOptions =
      signalOrOptions === undefined
        ? {}
        : 'aborted' in signalOrOptions
          ? { signal: signalOrOptions }
          : signalOrOptions
    const maxPages = resolveMaxPages(options.maxPages)

    let page = await this.listEventsPage(
      projectId,
      options.signal ? { signal: options.signal } : {},
    )
    let items: CalendarEvent[] = dedupeById(page.items)
    const seenCursors = new Set<string>()
    let pagesFetched = 1

    while (page.next && pagesFetched < maxPages) {
      if (seenCursors.has(page.next)) {
        throw new Error('Pagination cursor loop detected in listEvents')
      }
      seenCursors.add(page.next)
      page = await this.listEventsPage(projectId, {
        cursor: page.next,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      pagesFetched += 1
      items = mergeDedupeById(items, page.items)
    }

    return items
  }

  async listBoardListeners(
    projectId: string,
    boardId: string,
    signal?: AbortSignal,
  ): Promise<ListBoardListenersResponse> {
    const raw = await this.requestJson(
      'GET',
      `/api/v1/projects/${encodeURIComponent(projectId)}/boards/${encodeURIComponent(boardId)}/listeners`,
      signal ? { signal } : {},
    )
    return ListBoardListenersResponseSchema.parse(raw)
  }

  async heartbeatBoardListeners(
    projectId: string,
    boardId: string,
    input: HeartbeatBoardListenersInput,
    signal?: AbortSignal,
  ): Promise<BoardListenerHeartbeatResponse> {
    const raw = await this.requestJson(
      'POST',
      `/api/v1/projects/${encodeURIComponent(projectId)}/boards/${encodeURIComponent(boardId)}/listeners/heartbeat`,
      {
        body: input,
        ...(signal ? { signal } : {}),
      },
    )
    return BoardListenerHeartbeatResponseSchema.parse(raw)
  }

  async stopBoardListener(
    projectId: string,
    boardId: string,
    workerId: string,
    signal?: AbortSignal,
  ): Promise<StopBoardListenerResponse> {
    const raw = await this.requestJson(
      'DELETE',
      `/api/v1/projects/${encodeURIComponent(projectId)}/boards/${encodeURIComponent(boardId)}/listeners/${encodeURIComponent(workerId)}`,
      signal ? { signal } : {},
    )
    return StopBoardListenerResponseSchema.parse(raw)
  }
}
