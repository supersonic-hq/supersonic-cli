import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createMcpHandler, createTestServer, DEFAULT_MCP_ENDPOINT } from './msw'

const server = createTestServer(
  createMcpHandler((body) => ({
    echoedMethod: body.method,
  })),
)

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' })
})

afterAll(() => {
  server.close()
})

describe('MSW test harness', () => {
  it('intercepts JSON-RPC POST requests to the default MCP endpoint', async () => {
    const response = await fetch(DEFAULT_MCP_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'ping' }),
    })

    expect(response.ok).toBe(true)
    const json: unknown = await response.json()
    expect(json).toEqual({
      jsonrpc: '2.0',
      id: 42,
      result: { echoedMethod: 'ping' },
    })
  })
})
