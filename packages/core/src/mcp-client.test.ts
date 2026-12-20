import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { http, HttpResponse } from 'msw'
import { sendMcpRequest } from './mcp-client'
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
  it('sends JSON-RPC requests and returns result via MSW', async () => {
    let authHeader: string | null = null
    server.use(
      createMcpHandler((body, request) => {
        authHeader = request.headers.get('authorization')
        expect(body.method).toBe('events/list')
        return { eventTypes: ['task.claimable'] }
      }),
    )

    const result = await sendMcpRequest({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'ssk_test_token',
      method: 'events/list',
    })

    expect(authHeader).toBe('Bearer ssk_test_token')
    expect(result).toEqual({ eventTypes: ['task.claimable'] })
  })

  it('throws on JSON-RPC error payload', async () => {
    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, () =>
        HttpResponse.json({
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32601, message: 'Method not found' },
        }),
      ),
    )

    await expect(
      sendMcpRequest({
        endpoint: DEFAULT_MCP_ENDPOINT,
        method: 'unknown/method',
      }),
    ).rejects.toThrow('MCP error -32601: Method not found')
  })

  it('throws on non-2xx HTTP responses', async () => {
    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, () => new HttpResponse('Unauthorized', { status: 401 })),
    )

    await expect(
      sendMcpRequest({
        endpoint: DEFAULT_MCP_ENDPOINT,
        method: 'events/list',
      }),
    ).rejects.toThrow('MCP HTTP 401')
  })
})
