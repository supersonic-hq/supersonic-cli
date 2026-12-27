import { http, HttpResponse, type RequestHandler } from 'msw'
import { setupServer, type SetupServer } from 'msw/node'
import { z } from 'zod'
import { serverUrlFromEndpoint } from '../rest-client'

export const DEFAULT_MCP_ENDPOINT = 'https://gosupersonic.sh/mcp'
export const DEFAULT_REST_BASE_URL = 'https://gosupersonic.sh'

export const McpJsonRpcBodySchema = z.object({
  jsonrpc: z.string(),
  id: z.union([z.string(), z.number()]),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
})

export type McpJsonRpcBody = z.infer<typeof McpJsonRpcBodySchema>

export function createMcpHandler(
  resolver: (body: McpJsonRpcBody, request: Request) => unknown,
  endpoint: string = DEFAULT_MCP_ENDPOINT,
): RequestHandler {
  return http.post(endpoint, async ({ request }) => {
    const raw: unknown = await request.json()
    const body = McpJsonRpcBodySchema.parse(raw)
    const result = await resolver(body, request)
    if (result instanceof Response) {
      return result
    }
    return HttpResponse.json({
      jsonrpc: '2.0',
      id: body.id,
      result,
    })
  })
}

export interface RestV1HandlerMap {
  listProjects?: (request: Request) => unknown
  listBoards?: (projectId: string, request: Request) => unknown
  openBoard?: (projectId: string, boardId: string, request: Request) => unknown
  listTasks?: (projectId: string, url: URL, request: Request) => unknown
  readTask?: (projectId: string, taskId: string, url: URL, request: Request) => unknown
  createTask?: (projectId: string, body: Record<string, unknown>, request: Request) => unknown
  editTask?: (
    projectId: string,
    taskId: string,
    body: Record<string, unknown>,
    request: Request,
  ) => unknown
  setTaskDeadline?: (
    projectId: string,
    taskId: string,
    body: Record<string, unknown>,
    request: Request,
  ) => unknown
  claimNext?: (projectId: string, body: Record<string, unknown>, request: Request) => unknown
  claimTask?: (
    projectId: string,
    taskId: string,
    body: Record<string, unknown>,
    request: Request,
  ) => unknown
  renewLease?: (
    projectId: string,
    taskId: string,
    body: Record<string, unknown>,
    request: Request,
  ) => unknown
  checkpointTask?: (
    projectId: string,
    taskId: string,
    body: Record<string, unknown>,
    request: Request,
  ) => unknown
  handoffTask?: (
    projectId: string,
    taskId: string,
    body: Record<string, unknown>,
    request: Request,
  ) => unknown
  archiveTask?: (
    projectId: string,
    taskId: string,
    body: Record<string, unknown>,
    request: Request,
  ) => unknown
  listPages?: (projectId: string, url: URL, request: Request) => unknown
  createPage?: (projectId: string, body: Record<string, unknown>, request: Request) => unknown
  renamePage?: (
    projectId: string,
    pageId: string,
    body: Record<string, unknown>,
    request: Request,
  ) => unknown
  movePage?: (
    projectId: string,
    pageId: string,
    body: Record<string, unknown>,
    request: Request,
  ) => unknown
  archivePage?: (
    projectId: string,
    pageId: string,
    body: Record<string, unknown>,
    request: Request,
  ) => unknown
  restorePage?: (
    projectId: string,
    pageId: string,
    body: Record<string, unknown>,
    request: Request,
  ) => unknown
  readDocument?: (projectId: string, docId: string, request: Request) => unknown
  readDocumentPassage?: (projectId: string, docId: string, url: URL, request: Request) => unknown
  patchDocumentPassage?: (
    projectId: string,
    docId: string,
    body: Record<string, unknown>,
    request: Request,
  ) => unknown
  listEvents?: (projectId: string, url: URL, request: Request) => unknown
  searchLinks?: (projectId: string, url: URL, request: Request) => unknown
  listBoardListeners?: (projectId: string, boardId: string, request: Request) => unknown
  heartbeatBoardListeners?: (
    projectId: string,
    boardId: string,
    body: Record<string, unknown>,
    request: Request,
  ) => unknown
  stopBoardListener?: (
    projectId: string,
    boardId: string,
    workerId: string,
    request: Request,
  ) => unknown
}

const JsonRecordSchema = z.record(z.string(), z.unknown())

function toJsonResponse(value: unknown, status = 200): Response {
  if (value instanceof Response) {
    return value
  }
  return new HttpResponse(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

export function createRestHandlers(
  map: RestV1HandlerMap,
  serverUrlOrEndpoint: string = DEFAULT_REST_BASE_URL,
): RequestHandler[] {
  const baseUrl = serverUrlFromEndpoint(serverUrlOrEndpoint)
  const handlers: RequestHandler[] = []

  if (map.listProjects) {
    const fn = map.listProjects
    handlers.push(
      http.get(`${baseUrl}/api/v1/projects`, async ({ request }) =>
        toJsonResponse(await fn(request)),
      ),
    )
  }
  if (map.listBoards) {
    const fn = map.listBoards
    handlers.push(
      http.get(`${baseUrl}/api/v1/projects/:projectId/boards`, async ({ params, request }) =>
        toJsonResponse(await fn(String(params['projectId'] ?? ''), request)),
      ),
    )
  }
  if (map.openBoard) {
    const fn = map.openBoard
    handlers.push(
      http.get(
        `${baseUrl}/api/v1/projects/:projectId/boards/:boardId`,
        async ({ params, request }) =>
          toJsonResponse(
            await fn(String(params['projectId'] ?? ''), String(params['boardId'] ?? ''), request),
          ),
      ),
    )
  }
  if (map.listTasks) {
    const fn = map.listTasks
    handlers.push(
      http.get(`${baseUrl}/api/v1/projects/:projectId/tasks`, async ({ params, request }) =>
        toJsonResponse(await fn(String(params['projectId'] ?? ''), new URL(request.url), request)),
      ),
    )
  }
  if (map.createTask) {
    const fn = map.createTask
    handlers.push(
      http.post(`${baseUrl}/api/v1/projects/:projectId/tasks`, async ({ params, request }) => {
        const body = JsonRecordSchema.parse(await request.json())
        return toJsonResponse(await fn(String(params['projectId'] ?? ''), body, request), 201)
      }),
    )
  }
  if (map.claimNext) {
    const fn = map.claimNext
    handlers.push(
      http.post(
        `${baseUrl}/api/v1/projects/:projectId/tasks/claim`,
        async ({ params, request }) => {
          const body = JsonRecordSchema.parse(await request.json())
          return toJsonResponse(await fn(String(params['projectId'] ?? ''), body, request))
        },
      ),
    )
  }
  if (map.readTask) {
    const fn = map.readTask
    handlers.push(
      http.get(`${baseUrl}/api/v1/projects/:projectId/tasks/:taskId`, async ({ params, request }) =>
        toJsonResponse(
          await fn(
            String(params['projectId'] ?? ''),
            String(params['taskId'] ?? ''),
            new URL(request.url),
            request,
          ),
        ),
      ),
    )
  }
  if (map.editTask) {
    const fn = map.editTask
    handlers.push(
      http.patch(
        `${baseUrl}/api/v1/projects/:projectId/tasks/:taskId`,
        async ({ params, request }) => {
          const body = JsonRecordSchema.parse(await request.json())
          return toJsonResponse(
            await fn(
              String(params['projectId'] ?? ''),
              String(params['taskId'] ?? ''),
              body,
              request,
            ),
          )
        },
      ),
    )
  }
  if (map.setTaskDeadline) {
    const fn = map.setTaskDeadline
    handlers.push(
      http.put(
        `${baseUrl}/api/v1/projects/:projectId/tasks/:taskId/deadline`,
        async ({ params, request }) => {
          const body = JsonRecordSchema.parse(await request.json())
          return toJsonResponse(
            await fn(
              String(params['projectId'] ?? ''),
              String(params['taskId'] ?? ''),
              body,
              request,
            ),
          )
        },
      ),
    )
  }
  if (map.claimTask) {
    const fn = map.claimTask
    handlers.push(
      http.post(
        `${baseUrl}/api/v1/projects/:projectId/tasks/:taskId/claim`,
        async ({ params, request }) => {
          const body = JsonRecordSchema.parse(await request.json())
          return toJsonResponse(
            await fn(
              String(params['projectId'] ?? ''),
              String(params['taskId'] ?? ''),
              body,
              request,
            ),
          )
        },
      ),
    )
  }
  if (map.renewLease) {
    const fn = map.renewLease
    handlers.push(
      http.post(
        `${baseUrl}/api/v1/projects/:projectId/tasks/:taskId/renew`,
        async ({ params, request }) => {
          const body = JsonRecordSchema.parse(await request.json())
          return toJsonResponse(
            await fn(
              String(params['projectId'] ?? ''),
              String(params['taskId'] ?? ''),
              body,
              request,
            ),
          )
        },
      ),
    )
  }
  if (map.checkpointTask) {
    const fn = map.checkpointTask
    handlers.push(
      http.post(
        `${baseUrl}/api/v1/projects/:projectId/tasks/:taskId/checkpoint`,
        async ({ params, request }) => {
          const body = JsonRecordSchema.parse(await request.json())
          return toJsonResponse(
            await fn(
              String(params['projectId'] ?? ''),
              String(params['taskId'] ?? ''),
              body,
              request,
            ),
          )
        },
      ),
    )
  }
  if (map.handoffTask) {
    const fn = map.handoffTask
    handlers.push(
      http.post(
        `${baseUrl}/api/v1/projects/:projectId/tasks/:taskId/handoff`,
        async ({ params, request }) => {
          const body = JsonRecordSchema.parse(await request.json())
          return toJsonResponse(
            await fn(
              String(params['projectId'] ?? ''),
              String(params['taskId'] ?? ''),
              body,
              request,
            ),
          )
        },
      ),
    )
  }
  if (map.archiveTask) {
    const fn = map.archiveTask
    handlers.push(
      http.post(
        `${baseUrl}/api/v1/projects/:projectId/tasks/:taskId/archive`,
        async ({ params, request }) => {
          const body = JsonRecordSchema.parse(await request.json())
          return toJsonResponse(
            await fn(
              String(params['projectId'] ?? ''),
              String(params['taskId'] ?? ''),
              body,
              request,
            ),
          )
        },
      ),
    )
  }
  if (map.listPages) {
    const fn = map.listPages
    handlers.push(
      http.get(`${baseUrl}/api/v1/projects/:projectId/pages`, async ({ params, request }) =>
        toJsonResponse(await fn(String(params['projectId'] ?? ''), new URL(request.url), request)),
      ),
    )
  }
  if (map.createPage) {
    const fn = map.createPage
    handlers.push(
      http.post(`${baseUrl}/api/v1/projects/:projectId/pages`, async ({ params, request }) => {
        const body = JsonRecordSchema.parse(await request.json())
        return toJsonResponse(await fn(String(params['projectId'] ?? ''), body, request), 201)
      }),
    )
  }
  if (map.renamePage) {
    const fn = map.renamePage
    handlers.push(
      http.put(
        `${baseUrl}/api/v1/projects/:projectId/pages/:pageId/title`,
        async ({ params, request }) => {
          const body = JsonRecordSchema.parse(await request.json())
          return toJsonResponse(
            await fn(
              String(params['projectId'] ?? ''),
              String(params['pageId'] ?? ''),
              body,
              request,
            ),
          )
        },
      ),
    )
  }
  if (map.movePage) {
    const fn = map.movePage
    handlers.push(
      http.put(
        `${baseUrl}/api/v1/projects/:projectId/pages/:pageId/location`,
        async ({ params, request }) => {
          const body = JsonRecordSchema.parse(await request.json())
          return toJsonResponse(
            await fn(
              String(params['projectId'] ?? ''),
              String(params['pageId'] ?? ''),
              body,
              request,
            ),
          )
        },
      ),
    )
  }
  if (map.archivePage) {
    const fn = map.archivePage
    handlers.push(
      http.post(
        `${baseUrl}/api/v1/projects/:projectId/pages/:pageId/archive`,
        async ({ params, request }) => {
          const body = JsonRecordSchema.parse(await request.json())
          return toJsonResponse(
            await fn(
              String(params['projectId'] ?? ''),
              String(params['pageId'] ?? ''),
              body,
              request,
            ),
          )
        },
      ),
    )
  }
  if (map.restorePage) {
    const fn = map.restorePage
    handlers.push(
      http.post(
        `${baseUrl}/api/v1/projects/:projectId/pages/:pageId/restore`,
        async ({ params, request }) => {
          const body = JsonRecordSchema.parse(await request.json())
          return toJsonResponse(
            await fn(
              String(params['projectId'] ?? ''),
              String(params['pageId'] ?? ''),
              body,
              request,
            ),
          )
        },
      ),
    )
  }
  if (map.readDocument) {
    const fn = map.readDocument
    handlers.push(
      http.get(
        `${baseUrl}/api/v1/projects/:projectId/documents/:docId`,
        async ({ params, request }) =>
          toJsonResponse(
            await fn(String(params['projectId'] ?? ''), String(params['docId'] ?? ''), request),
          ),
      ),
    )
  }
  if (map.readDocumentPassage) {
    const fn = map.readDocumentPassage
    handlers.push(
      http.get(
        `${baseUrl}/api/v1/projects/:projectId/documents/:docId/passage`,
        async ({ params, request }) =>
          toJsonResponse(
            await fn(
              String(params['projectId'] ?? ''),
              String(params['docId'] ?? ''),
              new URL(request.url),
              request,
            ),
          ),
      ),
    )
  }
  if (map.patchDocumentPassage) {
    const fn = map.patchDocumentPassage
    handlers.push(
      http.patch(
        `${baseUrl}/api/v1/projects/:projectId/documents/:docId/passage`,
        async ({ params, request }) => {
          const body = JsonRecordSchema.parse(await request.json())
          return toJsonResponse(
            await fn(
              String(params['projectId'] ?? ''),
              String(params['docId'] ?? ''),
              body,
              request,
            ),
          )
        },
      ),
    )
  }
  if (map.listEvents) {
    const fn = map.listEvents
    handlers.push(
      http.get(
        `${baseUrl}/api/v1/projects/:projectId/calendar/events`,
        async ({ params, request }) =>
          toJsonResponse(
            await fn(String(params['projectId'] ?? ''), new URL(request.url), request),
          ),
      ),
    )
  }
  if (map.searchLinks) {
    const fn = map.searchLinks
    handlers.push(
      http.get(`${baseUrl}/api/v1/projects/:projectId/links`, async ({ params, request }) =>
        toJsonResponse(await fn(String(params['projectId'] ?? ''), new URL(request.url), request)),
      ),
    )
  }
  if (map.listBoardListeners) {
    const fn = map.listBoardListeners
    handlers.push(
      http.get(
        `${baseUrl}/api/v1/projects/:projectId/boards/:boardId/listeners`,
        async ({ params, request }) =>
          toJsonResponse(
            await fn(String(params['projectId'] ?? ''), String(params['boardId'] ?? ''), request),
          ),
      ),
    )
  }
  if (map.heartbeatBoardListeners) {
    const fn = map.heartbeatBoardListeners
    handlers.push(
      http.post(
        `${baseUrl}/api/v1/projects/:projectId/boards/:boardId/listeners/heartbeat`,
        async ({ params, request }) => {
          const body = JsonRecordSchema.parse(await request.json())
          return toJsonResponse(
            await fn(
              String(params['projectId'] ?? ''),
              String(params['boardId'] ?? ''),
              body,
              request,
            ),
          )
        },
      ),
    )
  }
  if (map.stopBoardListener) {
    const fn = map.stopBoardListener
    handlers.push(
      http.delete(
        `${baseUrl}/api/v1/projects/:projectId/boards/:boardId/listeners/:workerId`,
        async ({ params, request }) =>
          toJsonResponse(
            await fn(
              String(params['projectId'] ?? ''),
              String(params['boardId'] ?? ''),
              decodeURIComponent(String(params['workerId'] ?? '')),
              request,
            ),
          ),
      ),
    )
  }

  return handlers
}

export function unwrapMcpToolResultForRest(raw: unknown): unknown {
  if (raw instanceof Response) {
    return raw
  }
  const parsed = JsonRecordSchema.safeParse(raw)
  if (!parsed.success) {
    return raw
  }
  const rec = parsed.data
  if (rec['isError'] === true) {
    const content = Array.isArray(rec['content']) ? rec['content'] : []
    const text = content
      .map((item) => {
        const entry = JsonRecordSchema.safeParse(item)
        return entry.success && typeof entry.data['text'] === 'string' ? entry.data['text'] : ''
      })
      .filter(Boolean)
      .join(' ')
    return HttpResponse.json({ error: text || 'error' }, { status: 400 })
  }
  if (rec['structuredContent'] !== undefined) {
    return rec['structuredContent']
  }
  if (Array.isArray(rec['content'])) {
    for (const item of rec['content']) {
      const entry = JsonRecordSchema.safeParse(item)
      if (
        entry.success &&
        entry.data['type'] === 'text' &&
        typeof entry.data['text'] === 'string'
      ) {
        try {
          return JSON.parse(entry.data['text']) as unknown
        } catch {
          return entry.data['text']
        }
      }
    }
  }
  return raw
}

export function createSupersonicHandlers(
  resolver: (body: McpJsonRpcBody, request: Request) => unknown,
  endpoint: string = DEFAULT_MCP_ENDPOINT,
): RequestHandler[] {
  const invokeTool = async (
    name: string,
    args: Record<string, unknown>,
    request: Request,
  ): Promise<unknown> => {
    const raw = await resolver(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      },
      request,
    )
    return unwrapMcpToolResultForRest(raw)
  }

  return [
    createMcpHandler(resolver, endpoint),
    ...createRestHandlers(
      {
        listProjects: (req) => invokeTool('list_projects', {}, req),
        listBoards: (projectId, req) =>
          invokeTool('get_project_context', { project_id: projectId }, req),
        openBoard: (projectId, boardId, req) =>
          invokeTool('open_board', { project_id: projectId, board_id: boardId }, req),
        listTasks: (projectId, url, req) => {
          const args: Record<string, unknown> = {
            project_id: projectId,
            ...(url.searchParams.get('board_id')
              ? { board_id: url.searchParams.get('board_id') }
              : {}),
            ...(url.searchParams.get('stage') ? { stage: url.searchParams.get('stage') } : {}),
            ...(url.searchParams.get('role') ? { role: url.searchParams.get('role') } : {}),
            ...(url.searchParams.get('assignee_kind')
              ? { assignee_kind: url.searchParams.get('assignee_kind') }
              : {}),
            ...(url.searchParams.get('leased') !== null
              ? { leased: url.searchParams.get('leased') === 'true' }
              : {}),
            ...(url.searchParams.get('claimable_only') !== null
              ? { claimable_only: url.searchParams.get('claimable_only') === 'true' }
              : {}),
            ...(url.searchParams.get('include_completed') !== null
              ? { include_completed: url.searchParams.get('include_completed') !== 'false' }
              : {}),
            ...(url.searchParams.get('cursor') ? { cursor: url.searchParams.get('cursor') } : {}),
            ...(url.searchParams.get('format') ? { format: url.searchParams.get('format') } : {}),
          }
          return invokeTool('list_tasks', args, req)
        },
        readTask: (projectId, taskId, url, req) =>
          invokeTool(
            'read_task',
            {
              project_id: projectId,
              task_id: taskId,
              ...(url.searchParams.get('board_id')
                ? { board_id: url.searchParams.get('board_id') }
                : {}),
              ...(url.searchParams.get('cursor') ? { cursor: url.searchParams.get('cursor') } : {}),
            },
            req,
          ),
        listPages: (projectId, url, req) =>
          invokeTool(
            'list_pages',
            {
              project_id: projectId,
              ...(url.searchParams.get('cursor') ? { cursor: url.searchParams.get('cursor') } : {}),
            },
            req,
          ),
        readDocument: (projectId, docId, req) =>
          invokeTool('read_document', { project_id: projectId, document_id: docId }, req),
        searchLinks: (projectId, url, req) =>
          invokeTool(
            'search_links',
            {
              project_id: projectId,
              query: url.searchParams.get('q') ?? '',
              ...(url.searchParams.get('kind') ? { kind: url.searchParams.get('kind') } : {}),
              ...(url.searchParams.get('cursor') ? { cursor: url.searchParams.get('cursor') } : {}),
            },
            req,
          ),
        listEvents: (projectId, url, req) =>
          invokeTool(
            'list_events',
            {
              project_id: projectId,
              ...(url.searchParams.get('cursor') ? { cursor: url.searchParams.get('cursor') } : {}),
            },
            req,
          ),
        ...createDefaultListenerRestHandlers(),
      },
      endpoint,
    ),
  ]
}

export function createDefaultListenerRestHandlers(): Pick<
  RestV1HandlerMap,
  'listBoardListeners' | 'heartbeatBoardListeners' | 'stopBoardListener'
> {
  return {
    listBoardListeners: (_projectId, boardId) => ({
      board_id: boardId,
      as_of: new Date().toISOString(),
      role_counts: {},
      listeners: [],
    }),
    heartbeatBoardListeners: (_projectId, boardId, body) => ({
      board_id: boardId,
      worker_id: typeof body['worker_id'] === 'string' ? body['worker_id'] : 'tui:test',
      source: typeof body['source'] === 'string' ? body['source'] : 'tui',
      mode: typeof body['mode'] === 'string' ? body['mode'] : 'live',
      roles: Array.isArray(body['roles']) ? body['roles'].map(String) : ['developer'],
      poll_interval_seconds:
        typeof body['poll_interval_seconds'] === 'number' ? body['poll_interval_seconds'] : null,
      account_id: 'acc-test',
      owner_handle: 'tester',
      last_seen_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 120_000).toISOString(),
    }),
    stopBoardListener: (_projectId, boardId, workerId) => ({
      board_id: boardId,
      worker_id: workerId,
      stopped: true,
    }),
  }
}

export function createGate(): { promise: Promise<void>; resolve: () => void } {
  let resolveGate: (() => void) | undefined
  const promise = new Promise<void>((res) => {
    resolveGate = res
  })
  return { promise, resolve: () => resolveGate?.() }
}

export async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) {
      return
    }
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out after ${String(timeoutMs)}ms waiting for condition`)
}

export function createTestServer(...handlers: RequestHandler[]): SetupServer {
  return setupServer(...handlers)
}
