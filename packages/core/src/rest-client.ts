import { z } from 'zod'
import { normalizeServerUrl } from './config'
import {
  BoardListItemSchema,
  BoardMetadataSchema,
  BoardSnapshotSchema,
  BoardTaskSummarySchema,
  ClaimTaskResponseSchema,
  DocumentSnapshotSchema,
  ListEventsResponseSchema,
  ListPagesResponseSchema,
  ListTasksResponseSchema,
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
  type DocumentSnapshot,
  type LinkSearchItem,
  type LinkSearchKind,
  type ListPagesResponse,
  type ListTasksOptions,
  type ListTasksResponse,
  type PageRecord,
  type ProjectSummary,
  type SearchLinksResponse,
  type TaskDetailResponse,
} from './mcp-client'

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
      const errorCode =
        typeof record?.['error'] === 'string' ? record['error'] : `http_${String(response.status)}`
      const errorMessage =
        typeof record?.['message'] === 'string'
          ? record['message']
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
    signalOrOptions?: AbortSignal | ListTasksOptions,
  ): Promise<BoardSnapshot> {
    const options: ListTasksOptions =
      signalOrOptions === undefined
        ? {}
        : 'aborted' in signalOrOptions
          ? { signal: signalOrOptions }
          : signalOrOptions

    let page = await this.listTasksPage(projectId, boardId, options)
    const board = page.board
    const tasks: BoardTaskSummary[] = [...page.items]
    const seenCursors = new Set<string>()

    while (page.next) {
      if (seenCursors.has(page.next)) {
        throw new Error('Pagination cursor loop detected in listTasks')
      }
      seenCursors.add(page.next)
      page = await this.listTasksPage(projectId, boardId, {
        ...options,
        cursor: page.next,
      })
      tasks.push(...page.items)
    }

    return BoardSnapshotSchema.parse({ board, tasks })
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
    signalOrOptions?: AbortSignal | { includeArchived?: boolean; signal?: AbortSignal },
  ): Promise<PageRecord[]> {
    const options =
      signalOrOptions === undefined
        ? {}
        : 'aborted' in signalOrOptions
          ? { signal: signalOrOptions }
          : signalOrOptions

    let page = await this.listPagesPage(projectId, options)
    const items: PageRecord[] = [...page.items]
    const seenCursors = new Set<string>()

    while (page.next) {
      if (seenCursors.has(page.next)) {
        throw new Error('Pagination cursor loop detected in listPages')
      }
      seenCursors.add(page.next)
      page = await this.listPagesPage(projectId, {
        ...options,
        cursor: page.next,
      })
      items.push(...page.items)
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
    kind?: LinkSearchKind,
    signal?: AbortSignal,
  ): Promise<LinkSearchItem[]> {
    let page = await this.searchLinksPage(projectId, query, {
      ...(kind ? { kind } : {}),
      ...(signal ? { signal } : {}),
    })
    const items: LinkSearchItem[] = [...page.items]
    const seenCursors = new Set<string>()

    while (page.next) {
      if (seenCursors.has(page.next)) {
        throw new Error('Pagination cursor loop detected in searchLinks')
      }
      seenCursors.add(page.next)
      page = await this.searchLinksPage(projectId, query, {
        ...(kind ? { kind } : {}),
        cursor: page.next,
        ...(signal ? { signal } : {}),
      })
      items.push(...page.items)
    }

    return items
  }

  async listEvents(projectId: string, signal?: AbortSignal): Promise<CalendarEvent[]> {
    const fetchPage = async (cursor?: string) => {
      const raw = await this.requestJson(
        'GET',
        `/api/v1/projects/${encodeURIComponent(projectId)}/calendar/events`,
        {
          ...(cursor !== undefined ? { query: { cursor } } : {}),
          ...(signal ? { signal } : {}),
        },
      )
      return ListEventsResponseSchema.parse(raw)
    }

    let page = await fetchPage()
    const items: CalendarEvent[] = [...page.items]
    const seenCursors = new Set<string>()

    while (page.next) {
      if (seenCursors.has(page.next)) {
        throw new Error('Pagination cursor loop detected in listEvents')
      }
      seenCursors.add(page.next)
      page = await fetchPage(page.next)
      items.push(...page.items)
    }

    return items
  }
}
