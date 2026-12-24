import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { SUPERSONIC_VERSION } from './config'
import {
  BoardMetadataSchema,
  McpClient,
  McpRpcError,
  McpToolError,
  sendMcpRequest,
} from './mcp-client'
import { createMcpHandler, createTestServer, DEFAULT_MCP_ENDPOINT } from './testing/msw'

const server = createTestServer()

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' })
})

afterEach(() => {
  server.resetHandlers()
})

afterAll(() => {
  server.close()
})

describe('sendMcpRequest', () => {
  it('sends JSON-RPC requests over HTTP with bearer auth via MSW', async () => {
    let receivedAuth: string | null = null
    let receivedMethod = ''

    server.use(
      createMcpHandler((body, request) => {
        receivedAuth = request.headers.get('authorization')
        receivedMethod = body.method
        return { protocolVersion: '2025-11-25', capabilities: { tools: {} } }
      }),
    )

    const result = await sendMcpRequest({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'sup_test_token',
      method: 'initialize',
      params: { clientInfo: { name: 'supersonic-cli', version: SUPERSONIC_VERSION } },
    })

    expect(receivedAuth).toBe('Bearer sup_test_token')
    expect(receivedMethod).toBe('initialize')
    expect(result).toEqual({ protocolVersion: '2025-11-25', capabilities: { tools: {} } })
  })

  it('throws on non-2xx HTTP status', async () => {
    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, () =>
        HttpResponse.json({ error: 'unauthorized' }, { status: 401 }),
      ),
    )

    await expect(
      sendMcpRequest({
        endpoint: DEFAULT_MCP_ENDPOINT,
        method: 'events/list',
      }),
    ).rejects.toThrow('MCP HTTP 401')
  })

  it('throws McpRpcError on JSON-RPC error payloads', async () => {
    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, () =>
        HttpResponse.json({
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32602, message: 'invalid_cursor', data: { error: 'invalid_cursor' } },
        }),
      ),
    )

    await expect(
      sendMcpRequest({
        endpoint: DEFAULT_MCP_ENDPOINT,
        method: 'events/poll',
      }),
    ).rejects.toBeInstanceOf(McpRpcError)
  })
})

describe('McpClient', () => {
  it('invokes initialize and tools/call for projects, boards, list_tasks, read_task, and claim using real backend contracts', async () => {
    const calledTools: Array<{ name: string; args: Record<string, unknown> }> = []
    const boardMeta = {
      id: 'b-1',
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer', 'reviewer'],
      stage_order: ['Backlog', 'Ready', 'In progress', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        'In progress': { kind: 'working', role: null },
      },
    }

    let seenInitProtocolVersion: unknown
    server.use(
      createMcpHandler((body) => {
        if (body.method === 'initialize') {
          seenInitProtocolVersion = body.params?.['protocolVersion']
          return { protocolVersion: '2025-11-25' }
        }
        if (body.method === 'tools/call') {
          const toolName = z.string().parse(body.params?.['name'])
          const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'] ?? {})
          calledTools.push({ name: toolName, args })
          if (toolName === 'list_projects') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({ projects: [{ id: 'p-1', name: 'Supersonic' }] }),
                },
              ],
            }
          }
          if (toolName === 'get_project_context') {
            return {
              structuredContent: {
                project_id: 'p-1',
                boards: [{ id: 'b-1', name: 'Engineering', key: 'ENG' }],
                archived_boards: [],
              },
            }
          }
          if (toolName === 'open_board') {
            // Real backend open_board returns flat board metadata with no board wrapper or tasks
            return {
              structuredContent: {
                ...boardMeta,
                archived: false,
                role_guidance: { developer: 'Ship cleanly.' },
              },
            }
          }
          if (toolName === 'list_tasks') {
            return {
              structuredContent: {
                board: boardMeta,
                project: {
                  id: 'p-1',
                  name: 'Supersonic',
                  roles: boardMeta.roles,
                  stage_order: boardMeta.stage_order,
                  statuses: boardMeta.statuses,
                },
                items: [
                  {
                    id: 't-1',
                    board_id: 'b-1',
                    number: 1,
                    key: 'ENG-1',
                    title: 'Ship CLI',
                    description: 'Build and ship the CLI',
                    status: 'Ready',
                    role: 'developer',
                    assignee_kind: 'role',
                    assignee_account_id: null,
                    assignee_handle: null,
                    leased: false,
                    lease_run: null,
                    checkpoint: null,
                    blockers: [],
                    prerequisites: [],
                  },
                ],
                next: null,
                total: 1,
              },
            }
          }
          if (toolName === 'read_task') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    archived: false,
                    board: { ...boardMeta, archived: false },
                    task: {
                      id: 't-1',
                      key: 'ENG-1',
                      title: 'Ship CLI',
                      status: 'In progress',
                      role: 'developer',
                      assignee_kind: 'role',
                      leased: true,
                      lease_run: 'run-1',
                      checkpoint: 'Halfway done',
                    },
                    prerequisites: [],
                    prerequisite_tasks: [],
                    has_unfinished_dependents: false,
                    history: { items: [], next: null },
                    cursor: 42,
                  }),
                },
              ],
            }
          }
          if (toolName === 'claim') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    outcome: 'claimed',
                    lease_id: 'lease-1',
                    task: {
                      id: 't-1',
                      key: 'ENG-1',
                      title: 'Ship CLI',
                      status: 'In progress',
                      leased: true,
                      lease_run: 'run-1',
                    },
                    role_guidance: 'Ship cleanly.',
                  }),
                },
              ],
            }
          }
        }
        return {}
      }),
    )

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    await expect(client.initialize()).resolves.toEqual({ protocolVersion: '2025-11-25' })
    expect(seenInitProtocolVersion).toBe('2025-11-25')
    await expect(client.listProjects()).resolves.toEqual([{ id: 'p-1', name: 'Supersonic' }])
    await expect(client.listBoards('p-1')).resolves.toEqual([
      { id: 'b-1', name: 'Engineering', key: 'ENG' },
    ])

    const snapshot = await client.listTasks('p-1', 'b-1')
    expect(snapshot.board.key).toBe('ENG')
    expect(snapshot.tasks).toHaveLength(1)
    expect(snapshot.tasks[0]?.key).toBe('ENG-1')
    expect(calledTools.filter((call) => call.name === 'open_board')).toHaveLength(0)
    expect(calledTools.find((call) => call.name === 'list_tasks')?.args).toEqual({
      project_id: 'p-1',
      board_id: 'b-1',
      format: 'full',
    })

    const flatBoard = BoardMetadataSchema.parse(
      await client.callTool('open_board', { project_id: 'p-1', board_id: 'b-1' }),
    )
    expect(flatBoard.id).toBe('b-1')
    expect(flatBoard.archived).toBe(false)

    const detail = await client.readTask('p-1', 'b-1', 't-1')
    expect(detail.task.checkpoint).toBe('Halfway done')

    const claimed = await client.claimTask('p-1', 'b-1', 't-1', 'run-1')
    expect(claimed.outcome).toBe('claimed')
    expect(claimed.lease_id).toBe('lease-1')
    expect(claimed.role_guidance).toBe('Ship cleanly.')
  })

  it('partitions active and archived boards in listBoardOptions for object and array responses', async () => {
    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call' && body.params?.['name'] === 'get_project_context') {
          const rawArgs = body.params['arguments']
          const projectId =
            rawArgs && typeof rawArgs === 'object' && 'project_id' in rawArgs
              ? rawArgs.project_id
              : undefined
          if (projectId === 'p-obj') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    project_id: 'p-obj',
                    boards: [
                      { id: 'b-active', name: 'Engineering', key: 'ENG', archived: false },
                      { id: 'b-flag-arch', name: 'Inline Archived', key: 'INL', archived: true },
                    ],
                    archived_boards: [{ id: 'b-arch', name: 'Legacy', key: 'LEG', archived: true }],
                  }),
                },
              ],
            }
          }
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify([
                  { id: 'b-arr-active', name: 'Core', key: 'COR' },
                  { id: 'b-arr-arch', name: 'Old', key: 'OLD', archived: true },
                ]),
              },
            ],
          }
        }
        return {}
      }),
    )

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const objResult = await client.listBoardOptions('p-obj')
    expect(objResult.boards.map((b) => b.id)).toEqual(['b-active'])
    expect(objResult.archivedBoards.map((b) => b.id)).toEqual(['b-arch', 'b-flag-arch'])

    const arrResult = await client.listBoardOptions('p-arr')
    expect(arrResult.boards.map((b) => b.id)).toEqual(['b-arr-active'])
    expect(arrResult.archivedBoards.map((b) => b.id)).toEqual(['b-arr-arch'])
  })

  it('paginates list_tasks next cursors in listTasks until exhausted', async () => {
    const seenCursors: Array<string | undefined> = []
    const boardMeta = {
      id: 'b-1',
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer'],
      stage_order: ['Ready', 'In progress', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        'In progress': { kind: 'working', role: null },
        Done: { kind: 'completed', role: null },
      },
    }

    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          const args = z.record(z.string(), z.unknown()).parse(body.params['arguments'])
          expect(args['format']).toBe('full')
          const cursor = typeof args['cursor'] === 'string' ? args['cursor'] : undefined
          seenCursors.push(cursor)

          if (cursor === undefined) {
            return {
              structuredContent: {
                board: boardMeta,
                project: { id: 'p-1', name: 'Supersonic' },
                items: [
                  {
                    id: 't-1',
                    key: 'ENG-1',
                    title: 'Page 1 task',
                    status: 'Ready',
                    role: 'developer',
                    assignee_kind: 'role',
                  },
                ],
                next: 'cursor-page-2',
                total: 2,
              },
            }
          }

          if (cursor === 'cursor-page-2') {
            return {
              structuredContent: {
                board: boardMeta,
                project: { id: 'p-1', name: 'Supersonic' },
                items: [
                  {
                    id: 't-2',
                    key: 'ENG-2',
                    title: 'Page 2 task',
                    status: 'In progress',
                    role: 'developer',
                    assignee_kind: 'role',
                    leased: true,
                    lease_run: 'run-2',
                  },
                ],
                next: null,
                total: 2,
              },
            }
          }
        }
        return {}
      }),
    )

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const snapshot = await client.listTasks('p-1', 'b-1')

    expect(seenCursors).toEqual([undefined, 'cursor-page-2'])
    expect(snapshot.board.id).toBe('b-1')
    expect(snapshot.tasks.map((task) => task.key)).toEqual(['ENG-1', 'ENG-2'])
  })

  it('guards against repeated list_tasks pagination cursors', async () => {
    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          return {
            structuredContent: {
              board: {
                id: 'b-1',
                name: 'Engineering',
                key: 'ENG',
                roles: ['developer'],
                stage_order: ['Ready'],
                statuses: { Ready: { kind: 'claimable', role: null } },
              },
              items: [],
              next: 'stuck-cursor',
              total: 0,
            },
          }
        }
        return {}
      }),
    )

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    await expect(client.listTasks('p-1', 'b-1')).rejects.toThrow(/cursor loop/i)
  })

  it('throws when a tool returns isError: true', async () => {
    server.use(
      createMcpHandler(() => ({
        isError: true,
        content: [{ type: 'text', text: 'Task is human-gated' }],
      })),
    )

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT })
    await expect(client.claimTask('p-1', 'b-1', 't-1', 'run-1')).rejects.toThrow(
      'Task is human-gated',
    )
  })

  it('implements listPages, readDocument, searchLinks, and listEvents with cursor pagination and due_date', async () => {
    const seenPageCursors: Array<string | undefined> = []
    const seenEventCursors: Array<string | undefined> = []
    const seenSearchCalls: Array<{ query: unknown; kind: unknown; cursor: unknown }> = []

    server.use(
      createMcpHandler((body) => {
        if (body.method !== 'tools/call') {
          return {}
        }
        const name = body.params?.['name']
        const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'] ?? {})

        if (name === 'list_pages') {
          const cursor = typeof args['cursor'] === 'string' ? args['cursor'] : undefined
          seenPageCursors.push(cursor)
          if (!cursor) {
            return {
              structuredContent: {
                items: [
                  {
                    id: 'doc-1',
                    title: 'Architecture',
                    parent_id: null,
                    position: 0,
                    archive_root_id: null,
                    location: 'root:0',
                  },
                ],
                next: 'pages-2',
              },
            }
          }
          return {
            structuredContent: {
              items: [
                {
                  id: 'doc-2',
                  title: 'ADR-001',
                  parent_id: 'doc-1',
                  position: 0,
                  archive_root_id: null,
                  location: 'doc-1:0',
                },
              ],
              next: null,
            },
          }
        }

        if (name === 'read_document') {
          return {
            structuredContent: {
              id: String(args['document_id']),
              title: 'Architecture',
              parent_id: null,
              archive_root_id: null,
              position: 0,
              revision: 4,
              markdown: '# Architecture\n\nDetails here.',
            },
          }
        }

        if (name === 'search_workspace') {
          seenSearchCalls.push({
            query: args['query'],
            kind: args['kind'],
            cursor: args['cursor'],
          })
          return {
            structuredContent: {
              items: [
                {
                  kind: 'document',
                  id: 'doc-1',
                  title: 'Architecture',
                  path: '/documents/doc-1',
                },
              ],
              next: null,
            },
          }
        }

        if (name === 'manage_events') {
          const cursor = typeof args['cursor'] === 'string' ? args['cursor'] : undefined
          seenEventCursors.push(cursor)
          if (!cursor) {
            return {
              structuredContent: {
                items: [
                  {
                    id: 'ev-1',
                    title: 'Design Review',
                    starts_at: '2026-12-21T15:00:00Z',
                    ends_at: '2026-12-21T16:00:00Z',
                    document_id: 'doc-1',
                    task_ids: ['t-1'],
                  },
                ],
                next: 'events-2',
              },
            }
          }
          return {
            structuredContent: {
              items: [
                {
                  id: 'ev-2',
                  title: 'Release Sync',
                  starts_at: '2026-12-22T17:00:00Z',
                  ends_at: '2026-12-22T17:30:00Z',
                  document_id: null,
                  task_ids: [],
                },
              ],
              next: null,
            },
          }
        }

        if (name === 'list_tasks') {
          return {
            structuredContent: {
              board: {
                id: 'b-1',
                name: 'Engineering',
                key: 'ENG',
                roles: ['developer'],
                stage_order: ['Ready'],
                statuses: { Ready: { kind: 'claimable', role: null } },
              },
              items: [
                {
                  id: 't-1',
                  key: 'ENG-1',
                  title: 'Due soon',
                  status: 'Ready',
                  due_date: '2026-12-22',
                },
              ],
              next: null,
              total: 1,
            },
          }
        }

        return {}
      }),
    )

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const pages = await client.listPages('p-1')
    expect(seenPageCursors).toEqual([undefined, 'pages-2'])
    expect(pages.map((p) => p.id)).toEqual(['doc-1', 'doc-2'])
    expect(pages[1]?.parent_id).toBe('doc-1')

    const doc = await client.readDocument('p-1', 'doc-1')
    expect(doc.revision).toBe(4)
    expect(doc.markdown).toContain('# Architecture')

    const links = await client.searchLinks('p-1', 'arch', 'document')
    expect(seenSearchCalls).toEqual([{ query: 'arch', kind: 'document', cursor: undefined }])
    expect(links).toEqual([
      { kind: 'document', id: 'doc-1', title: 'Architecture', path: '/documents/doc-1' },
    ])

    const events = await client.listEvents('p-1')
    expect(seenEventCursors).toEqual([undefined, 'events-2'])
    expect(events.map((e) => e.id)).toEqual(['ev-1', 'ev-2'])
    expect(events[0]?.document_id).toBe('doc-1')
    expect(events[0]?.task_ids).toEqual(['t-1'])

    const snapshot = await client.listTasks('p-1', 'b-1')
    expect(snapshot.tasks[0]?.due_date).toBe('2026-12-22')
  })

  it('guards against pagination cursor loops in listPages, searchLinks, and listEvents', async () => {
    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call') {
          return { structuredContent: { items: [], next: 'same-cursor' } }
        }
        return {}
      }),
    )

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    await expect(client.listPages('p-1')).rejects.toThrow(/cursor loop/i)
    await expect(client.searchLinks('p-1', 'q', 'document')).rejects.toThrow(/cursor loop/i)
    await expect(client.listEvents('p-1')).rejects.toThrow(/cursor loop/i)
  })

  it('preserves blockers and prerequisites in listTasks() and readTask()', async () => {
    const boardMeta = {
      id: 'b-1',
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer', 'reviewer'],
      stage_order: ['Ready', 'In progress', 'In review', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        'In progress': { kind: 'working', role: null },
        'In review': { kind: 'claimable', role: null },
        Done: { kind: 'completed', role: null },
      },
    }

    server.use(
      createMcpHandler((body) => {
        if (body.method !== 'tools/call') {
          return {}
        }
        const name = body.params?.['name']
        if (name === 'list_tasks') {
          return {
            structuredContent: {
              board: boardMeta,
              project: { id: 'p-1', name: 'Supersonic' },
              items: [
                {
                  id: 't-blocked',
                  key: 'ENG-233',
                  title: 'Blocked task',
                  status: 'Ready',
                  role: 'developer',
                  assignee_kind: 'role',
                  leased: false,
                  lease_run: null,
                  blockers: ['ENG-232'],
                  prerequisites: ['ENG-231', 'ENG-232'],
                },
                {
                  id: 't-ready',
                  key: 'ENG-234',
                  title: 'Ready task without explicit blockers field',
                  status: 'Ready',
                  role: 'developer',
                  assignee_kind: 'role',
                  leased: false,
                  lease_run: null,
                },
              ],
              next: null,
              total: 2,
            },
          }
        }
        if (name === 'read_task') {
          return {
            structuredContent: {
              board: boardMeta,
              task: {
                id: 't-blocked',
                key: 'ENG-233',
                title: 'Blocked task',
                status: 'Ready',
                role: 'developer',
                assignee_kind: 'role',
                leased: false,
                lease_run: null,
                blockers: ['ENG-232'],
                prerequisites: ['ENG-231', 'ENG-232'],
              },
              prerequisites: ['ENG-231', 'ENG-232'],
            },
          }
        }
        return {}
      }),
    )

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const snapshot = await client.listTasks('p-1', 'b-1')
    expect(snapshot.tasks).toHaveLength(2)
    expect(snapshot.tasks[0]?.blockers).toEqual(['ENG-232'])
    expect(snapshot.tasks[0]?.prerequisites).toEqual(['ENG-231', 'ENG-232'])
    expect(snapshot.tasks[1]?.blockers).toEqual([])
    expect(snapshot.tasks[1]?.prerequisites).toEqual([])

    const detail = await client.readTask('p-1', 'b-1', 't-blocked')
    expect(detail.task.blockers).toEqual(['ENG-232'])
    expect(detail.task.prerequisites).toEqual(['ENG-231', 'ENG-232'])
  })

  it('forwards claimable_only and role filters on listTasks and preserves claimable and cursor fields', async () => {
    const receivedArgs: Array<Record<string, unknown>> = []
    const boardMeta = {
      id: 'b-1',
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer', 'reviewer'],
      stage_order: ['Ready', 'In progress', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        'In progress': { kind: 'working', role: null },
        Done: { kind: 'completed', role: null },
      },
    }

    server.use(
      createMcpHandler((body) => {
        if (body.method !== 'tools/call') {
          return {}
        }
        const name = body.params?.['name']
        const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'] ?? {})
        if (name === 'list_tasks') {
          receivedArgs.push(args)
          return {
            structuredContent: {
              board: boardMeta,
              items: [
                {
                  id: 't-claimable',
                  key: 'ENG-240',
                  title: 'Ready task',
                  status: 'Ready',
                  role: 'developer',
                  assignee_kind: 'role',
                  leased: false,
                  lease_run: null,
                  claimable: true,
                  cursor: 42,
                },
              ],
              next: null,
            },
          }
        }
        if (name === 'read_task') {
          return {
            structuredContent: {
              board: boardMeta,
              cursor: 43,
              task: {
                id: 't-claimable',
                key: 'ENG-240',
                title: 'Ready task',
                status: 'In review',
                role: 'reviewer',
                assignee_kind: 'role',
                leased: false,
                lease_run: null,
                claimable: true,
              },
            },
          }
        }
        return {}
      }),
    )

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const snapshot = await client.listTasks('p-1', 'b-1', {
      claimableOnly: true,
      role: 'developer',
    })
    expect(receivedArgs).toEqual([
      {
        project_id: 'p-1',
        board_id: 'b-1',
        format: 'full',
        claimable_only: true,
        role: 'developer',
      },
    ])
    expect(snapshot.tasks[0]?.claimable).toBe(true)
    expect(snapshot.tasks[0]?.cursor).toBe(42)

    const detail = await client.readTask('p-1', 'b-1', 't-claimable')
    expect(detail.cursor).toBe(43)
    expect(detail.task.claimable).toBe(true)
  })

  it('parses and preserves optional stage_counts on listTasks() responses', async () => {
    server.use(
      createMcpHandler((body) => {
        const params = body.params as { name?: string } | undefined
        if (params?.name === 'list_tasks') {
          return {
            structuredContent: {
              board: {
                id: 'b-1',
                name: 'Eng',
                key: 'ENG',
                roles: ['developer'],
                stage_order: ['Ready', 'Done'],
                statuses: {
                  Ready: { kind: 'claimable', role: null },
                  Done: { kind: 'completed', role: null },
                },
              },
              items: [
                {
                  id: 't-1',
                  key: 'ENG-1',
                  title: 'Active task',
                  status: 'Ready',
                  role: 'developer',
                },
              ],
              next: null,
              total: 1,
              stage_counts: { Ready: 1, Done: 250 },
            },
          }
        }
        return {}
      }),
    )

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const snapshot = await client.listTasks('p-1', 'b-1', { includeCompleted: false })
    expect(snapshot.stage_counts).toEqual({ Ready: 1, Done: 250 })
    expect(snapshot.tasks).toHaveLength(1)
  })

  it('creates a project with default workflow via create_project MCP tool', async () => {
    let seenArgs: Record<string, unknown> | undefined
    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call' && body.params?.['name'] === 'create_project') {
          const rawArgs = body.params['arguments']
          seenArgs =
            rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
              ? { ...rawArgs }
              : undefined
          return {
            structuredContent: {
              id: 'proj-created-1',
              name: typeof seenArgs?.['name'] === 'string' ? seenArgs['name'] : '',
            },
          }
        }
        return {}
      }),
    )

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const created = await client.createProject('Supersonic CLI')
    expect(created).toEqual({ id: 'proj-created-1', name: 'Supersonic CLI' })
    expect(seenArgs?.['name']).toBe('Supersonic CLI')
    expect(seenArgs?.['workflow']).toBeDefined()
    await expect(client.createProject('   ')).rejects.toThrow(/must not be empty/)
  })

  it('routes readonly clients to /mcp/readonly with X-MCP-Readonly header and extracts rich McpToolError details', async () => {
    let seenUrl = ''
    let seenReadonlyHeader: string | null = null

    server.use(
      createMcpHandler((body, request) => {
        seenUrl = request.url
        seenReadonlyHeader = request.headers.get('x-mcp-readonly')
        if (body.method === 'tools/call' && body.params?.['name'] === 'archive_task') {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error: 'readonly_mode',
                  message: 'This MCP connection is read-only; write tools are disabled.',
                }),
              },
            ],
            structuredContent: {
              error: 'readonly_mode',
              message: 'This MCP connection is read-only; write tools are disabled.',
            },
          }
        }
        return {
          isError: true,
          content: [{ type: 'text', text: 'run_id_required: supply a stable session ID' }],
        }
      }, `${DEFAULT_MCP_ENDPOINT}/readonly`),
    )

    const client = new McpClient({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      readonly: true,
    })
    expect(client.endpoint).toBe(`${DEFAULT_MCP_ENDPOINT}/readonly`)

    await expect(client.callTool('archive_task', { task_id: 't-1' })).rejects.toMatchObject({
      name: 'McpToolError',
      code: 'readonly_mode',
      message: 'This MCP connection is read-only; write tools are disabled.',
    })
    expect(seenUrl).toBe(`${DEFAULT_MCP_ENDPOINT}/readonly`)
    expect(seenReadonlyHeader).toBe('true')

    try {
      await client.callTool('renew', { task_id: 't-1' })
      expect.unreachable('expected renew to fail')
    } catch (err) {
      expect(err).toBeInstanceOf(McpToolError)
      if (err instanceof McpToolError) {
        expect(err.code).toBe('run_id_required')
        expect(err.message).toContain('supply a stable session ID')
      }
    }
  })
})
