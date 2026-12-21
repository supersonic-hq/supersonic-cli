import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { SUPERSONIC_VERSION } from './config'
import { BoardMetadataSchema, McpClient, McpRpcError, sendMcpRequest } from './mcp-client'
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
        return { protocolVersion: '2025-03-26', capabilities: { tools: {} } }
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
    expect(result).toEqual({ protocolVersion: '2025-03-26', capabilities: { tools: {} } })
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
  it('invokes initialize and tools/call for projects, boards, list_tasks, read_task, and claim_task using real backend contracts', async () => {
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

    server.use(
      createMcpHandler((body) => {
        if (body.method === 'initialize') {
          return { protocolVersion: '2025-03-26' }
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
          if (toolName === 'list_boards') {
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
          if (toolName === 'claim_task') {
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
    await expect(client.initialize()).resolves.toEqual({ protocolVersion: '2025-03-26' })
    await expect(client.listProjects()).resolves.toEqual([{ id: 'p-1', name: 'Supersonic' }])
    await expect(client.listBoards('p-1')).resolves.toEqual([
      { id: 'b-1', name: 'Engineering', key: 'ENG' },
    ])

    const snapshot = await client.openBoard('p-1', 'b-1')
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

  it('paginates list_tasks next cursors in openBoard until exhausted', async () => {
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
    const snapshot = await client.openBoard('p-1', 'b-1')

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
    await expect(client.openBoard('p-1', 'b-1')).rejects.toThrow(/cursor loop/i)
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
})
