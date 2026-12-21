import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { McpClient, McpRpcError, sendMcpRequest } from './mcp-client'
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
      params: { clientInfo: { name: 'supersonic-cli', version: '0.1.1' } },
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
  it('invokes initialize and tools/call for projects, boards, tasks, and claim_task', async () => {
    server.use(
      createMcpHandler((body) => {
        if (body.method === 'initialize') {
          return { protocolVersion: '2025-03-26' }
        }
        if (body.method === 'tools/call') {
          const toolName = body.params?.['name']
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
                boards: [{ id: 'b-1', name: 'Engineering', key: 'ENG' }],
              },
            }
          }
          if (toolName === 'open_board') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    board: {
                      id: 'b-1',
                      name: 'Engineering',
                      key: 'ENG',
                      roles: ['developer', 'reviewer'],
                      stage_order: ['Backlog', 'Ready', 'In progress', 'Done'],
                      statuses: {
                        Ready: { kind: 'claimable', role: null },
                        'In progress': { kind: 'working', role: null },
                      },
                    },
                    tasks: [
                      {
                        id: 't-1',
                        key: 'ENG-1',
                        title: 'Ship CLI',
                        status: 'Ready',
                        role: 'developer',
                        assignee_kind: 'role',
                      },
                    ],
                  }),
                },
              ],
            }
          }
          if (toolName === 'read_task') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    task: {
                      id: 't-1',
                      key: 'ENG-1',
                      title: 'Ship CLI',
                      status: 'In progress',
                      role: 'developer',
                      checkpoint: 'Halfway done',
                    },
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
                    lease_id: 'lease-1',
                    run_id: 'run-1',
                    task: {
                      id: 't-1',
                      key: 'ENG-1',
                      title: 'Ship CLI',
                      status: 'In progress',
                    },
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

    const detail = await client.readTask('p-1', 'b-1', 't-1')
    expect(detail.task.checkpoint).toBe('Halfway done')

    const claimed = await client.claimTask('p-1', 'b-1', 't-1', 'run-1')
    expect(claimed.lease_id).toBe('lease-1')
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
