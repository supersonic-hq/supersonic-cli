import { PassThrough } from 'node:stream'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { injectRunIdIntoMessage, runMcpStdioBridge } from './mcp-bridge'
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

  it('injects run_id only on lease-scoped tools and never on resume_task', async () => {
    for (const toolName of ['claim_next', 'claim_task', 'checkpoint', 'handoff', 'renew']) {
      const injected = injectRunIdIntoMessage(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: toolName, arguments: { task_id: 't-1' } },
        },
        'run-bridge-456',
      )
      const params = z
        .object({ arguments: z.record(z.string(), z.unknown()) })
        .parse(injected['params'])
      expect(params.arguments['run_id']).toBe('run-bridge-456')
    }

    const resumeMessage = injectRunIdIntoMessage(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'resume_task',
          arguments: { project_id: 'p-1', board_id: 'b-1', task_id: 't-1' },
        },
      },
      'run-bridge-456',
    )
    const resumeParams = z
      .object({ arguments: z.record(z.string(), z.unknown()) })
      .parse(resumeMessage['params'])
    expect(resumeParams.arguments).toEqual({
      project_id: 'p-1',
      board_id: 'b-1',
      task_id: 't-1',
    })
    expect('run_id' in resumeParams.arguments).toBe(false)

    // Verify end-to-end through runMcpStdioBridge against a strict /mcp validator
    // matching live SupersonicWeb.McpTools (additionalProperties: false on resume_task).
    const allowedResumeArgs = new Set(['task_id', 'cursor', 'board_id', 'project_id'])
    let seenResumeArgs: Record<string, unknown> | undefined
    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call' && body.params?.['name'] === 'resume_task') {
          const args = z.record(z.string(), z.unknown()).parse(body.params['arguments'])
          seenResumeArgs = args
          for (const key of Object.keys(args)) {
            if (!allowedResumeArgs.has(key)) {
              return {
                isError: true,
                content: [{ type: 'text', text: `unknown argument: ${key}` }],
              }
            }
          }
          return { content: [{ type: 'text', text: '{"task":{"id":"t-1"}}' }] }
        }
        return {}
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
      token: 'tok',
      runId: 'run-bridge-456',
      input,
      output,
    })

    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'resume_task',
          arguments: { project_id: 'p-1', board_id: 'b-1', task_id: 't-1' },
        },
      })}\n`,
    )
    input.end()

    await bridgePromise

    expect(seenResumeArgs).toEqual({
      project_id: 'p-1',
      board_id: 'b-1',
      task_id: 't-1',
    })
    const parsed = z
      .object({
        id: z.number(),
        result: z.object({
          isError: z.boolean().optional(),
          content: z.array(z.object({ type: z.string(), text: z.string() })),
        }),
      })
      .parse(JSON.parse(chunks.join('').trim()))
    expect(parsed.id).toBe(11)
    expect(parsed.result.isError).toBeUndefined()
    expect(parsed.result.content[0]?.text).toBe('{"task":{"id":"t-1"}}')
  })
})
