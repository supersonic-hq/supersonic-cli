import { PassThrough } from 'node:stream'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { runMcpStdioBridge } from './mcp-bridge'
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

describe('runMcpStdioBridge', () => {
  it('bridges stdio JSON-RPC to remote /mcp with bearer token and injects run_id', async () => {
    let seenAuth: string | null = null
    let seenRunHeader: string | null = null
    let seenToolArgs: Record<string, unknown> | undefined

    server.use(
      createMcpHandler((body, request) => {
        seenAuth = request.headers.get('authorization')
        seenRunHeader = request.headers.get('x-supersonic-run-id')
        if (body.method === 'tools/call') {
          seenToolArgs = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'])
          return { content: [{ type: 'text', text: '{"ok":true}' }] }
        }
        return { protocolVersion: '2025-03-26' }
      }),
    )

    const input = new PassThrough()
    const output = new PassThrough()
    const chunks: string[] = []
    output.on('data', (chunk: Buffer) => {
      chunks.push(chunk.toString('utf8'))
    })

    const bridgePromise = runMcpStdioBridge({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'sup_secret_token_xyz',
      runId: 'run-bridge-123',
      input,
      output,
    })

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`)
    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'claim_task', arguments: { task_id: 't-1' } },
      })}\n`,
    )
    input.write('not-valid-json\n')
    input.end()

    await bridgePromise

    const lines = chunks.join('').trim().split('\n')
    expect(lines).toHaveLength(3)
    expect(seenAuth).toBe('Bearer sup_secret_token_xyz')
    expect(seenRunHeader).toBe('run-bridge-123')
    expect(seenToolArgs).toEqual({ task_id: 't-1', run_id: 'run-bridge-123' })

    const parsedError = z
      .object({ error: z.object({ code: z.number() }) })
      .parse(JSON.parse(lines[2]!))
    expect(parsedError.error.code).toBe(-32700)
    expect(chunks.join('')).not.toContain('sup_secret_token_xyz')
  })

  it('returns JSON-RPC -32603 when upstream /mcp returns HTTP 500', async () => {
    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, () =>
        HttpResponse.json({ error: 'internal' }, { status: 500 }),
      ),
    )

    const input = new PassThrough()
    const output = new PassThrough()
    const chunks: string[] = []
    output.on('data', (chunk: Buffer) => {
      chunks.push(chunk.toString('utf8'))
    })

    const bridgePromise = runMcpStdioBridge({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      input,
      output,
    })

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'initialize' })}\n`)
    input.end()

    await bridgePromise

    const response = z
      .object({ id: z.number(), error: z.object({ code: z.number(), message: z.string() }) })
      .parse(JSON.parse(chunks.join('').trim()))
    expect(response.id).toBe(7)
    expect(response.error.code).toBe(-32603)
    expect(response.error.message).toContain('500')
  })
})
