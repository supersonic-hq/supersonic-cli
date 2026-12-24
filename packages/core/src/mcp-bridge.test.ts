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
        return { protocolVersion: '2025-11-25' }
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
        params: { name: 'claim', arguments: { task_id: 't-1' } },
      })}\n`,
    )
    input.write('not-valid-json\n')
    input.end()

    await bridgePromise

    const lines = chunks.join('').trim().split('\n')
    expect(lines).toHaveLength(3)
    expect(seenAuth).toBe('Bearer sup_secret_token_xyz')
    expect(seenRunHeader).toBeNull()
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
    for (const toolName of ['claim', 'checkpoint', 'handoff', 'renew']) {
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

  it('cleanly forwards SEP-2640 skills methods, server/discover, and negotiated mcp-protocol-version headers without mangling payloads', async () => {
    const rawSkillMarkdown =
      '---\nname: supersonic\ndescription: "Use for every project request"\n---\n\n# Work in Supersonic\n\n```bash\nsupersonic tasks list --json\n```\n'
    const digest = `sha256:${'a'.repeat(64)}`
    const seenRequests: Array<{
      method: string
      protocolVersionHeader: string | null
      params: Record<string, unknown> | undefined
    }> = []

    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, async ({ request }) => {
        const raw: unknown = await request.json()
        const body = z
          .object({
            jsonrpc: z.literal('2.0'),
            id: z.union([z.string(), z.number()]).optional(),
            method: z.string(),
            params: z.record(z.string(), z.unknown()).optional(),
          })
          .parse(raw)

        seenRequests.push({
          method: body.method,
          protocolVersionHeader: request.headers.get('mcp-protocol-version'),
          params: body.params,
        })

        if (body.method === 'server/discover') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2026-07-28',
              capabilities: {
                resources: {},
                extensions: {
                  'io.modelcontextprotocol/skills': { directoryRead: true },
                },
              },
            },
          })
        }

        if (body.method === 'initialize') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2026-07-28',
              capabilities: {
                tools: {},
                resources: {},
                extensions: {
                  'io.modelcontextprotocol/skills': { directoryRead: true },
                },
              },
              serverInfo: { name: 'supersonic-tasks', version: '0.1.0' },
            },
          })
        }

        if (body.method === 'notifications/initialized') {
          return new HttpResponse(null, { status: 202 })
        }

        if (body.method === 'skills/list') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              resultType: 'complete',
              ttlMs: 300_000,
              cacheScope: 'public',
              skills: [
                {
                  uri: 'skill://supersonic/SKILL.md',
                  frontmatter: {
                    name: 'supersonic',
                    description: 'Use for every project request',
                  },
                  resources: [
                    {
                      uri: 'skill://supersonic/SKILL.md',
                      digest,
                      size: Buffer.byteLength(rawSkillMarkdown, 'utf8'),
                    },
                  ],
                },
              ],
            },
          })
        }

        if (body.method === 'skills/get') {
          if (body.params?.['uri'] === 'skill://missing/SKILL.md') {
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              error: { code: -32602, message: 'Unknown skill URI' },
            })
          }
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              resultType: 'complete',
              ttlMs: 300_000,
              cacheScope: 'public',
              skill: {
                uri: 'skill://supersonic/SKILL.md',
                frontmatter: { name: 'supersonic' },
                resources: [
                  {
                    uri: 'skill://supersonic/SKILL.md',
                    digest,
                    size: Buffer.byteLength(rawSkillMarkdown, 'utf8'),
                  },
                ],
              },
            },
          })
        }

        if (body.method === 'resources/read') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              contents: [
                {
                  uri: 'skill://supersonic/SKILL.md',
                  mimeType: 'text/markdown',
                  text: rawSkillMarkdown,
                },
              ],
            },
          })
        }

        if (body.method === 'resources/directory/read') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              resultType: 'complete',
              ttlMs: 300_000,
              cacheScope: 'public',
              entries: [
                {
                  uri: 'skill://supersonic/references/queued-work.md',
                  name: 'queued-work.md',
                  mimeType: 'text/markdown',
                },
              ],
            },
          })
        }

        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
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
      token: 'sup_skills_bridge_token',
      runId: 'run-should-not-inject-on-skills',
      input,
      output,
    })

    const messages = [
      { jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2026-07-28', capabilities: {} },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 3, method: 'skills/list', params: { cursor: 'cur-1' } },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'skills/get',
        params: { uri: 'skill://supersonic/SKILL.md' },
      },
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'skills/get',
        params: { uri: 'skill://missing/SKILL.md' },
      },
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'resources/read',
        params: { uri: 'skill://supersonic/SKILL.md' },
      },
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'resources/directory/read',
        params: { uri: 'skill://supersonic/references' },
      },
      { jsonrpc: '2.0', id: 8, method: 'server/discover' },
    ]

    for (const msg of messages) {
      input.write(`${JSON.stringify(msg)}\n`)
    }
    input.end()

    await bridgePromise

    // 9 outbound requests, 8 responses (notification emits no line)
    expect(seenRequests.map((r) => r.method)).toEqual([
      'server/discover',
      'initialize',
      'notifications/initialized',
      'skills/list',
      'skills/get',
      'skills/get',
      'resources/read',
      'resources/directory/read',
      'server/discover',
    ])

    // Before initialize: no mcp-protocol-version header; initialize omits header; all subsequent requests forward negotiated 2026-07-28
    expect(seenRequests[0]?.protocolVersionHeader).toBeNull()
    expect(seenRequests[1]?.protocolVersionHeader).toBeNull()
    for (const req of seenRequests.slice(2)) {
      expect(req.protocolVersionHeader).toBe('2026-07-28')
    }

    // Params forwarded intact with zero run_id injection
    expect(seenRequests[3]?.params).toEqual({ cursor: 'cur-1' })
    expect(seenRequests[4]?.params).toEqual({ uri: 'skill://supersonic/SKILL.md' })
    expect(seenRequests[6]?.params).toEqual({ uri: 'skill://supersonic/SKILL.md' })
    expect(seenRequests[7]?.params).toEqual({ uri: 'skill://supersonic/references' })

    const lines = chunks.join('').trim().split('\n')
    expect(lines).toHaveLength(8)

    const parsedResponses = lines.map((line) =>
      z.record(z.string(), z.unknown()).parse(JSON.parse(line)),
    )
    // skills/list payload preserved verbatim
    expect(parsedResponses[2]).toMatchObject({
      jsonrpc: '2.0',
      id: 3,
      result: {
        resultType: 'complete',
        ttlMs: 300_000,
        cacheScope: 'public',
      },
    })
    // skills/get -32602 JSON-RPC error preserved verbatim
    expect(parsedResponses[4]).toEqual({
      jsonrpc: '2.0',
      id: 5,
      error: { code: -32602, message: 'Unknown skill URI' },
    })
    // resources/read exact raw bytes preserved byte-for-byte
    const readRes = z
      .object({
        id: z.literal(6),
        result: z.object({
          contents: z.array(z.object({ uri: z.string(), mimeType: z.string(), text: z.string() })),
        }),
      })
      .parse(parsedResponses[5])
    expect(readRes.result.contents[0]?.text).toBe(rawSkillMarkdown)

    // resources/directory/read payload preserved verbatim
    expect(parsedResponses[6]).toMatchObject({
      jsonrpc: '2.0',
      id: 7,
      result: {
        resultType: 'complete',
        ttlMs: 300_000,
        cacheScope: 'public',
        entries: [
          {
            uri: 'skill://supersonic/references/queued-work.md',
            name: 'queued-work.md',
            mimeType: 'text/markdown',
          },
        ],
      },
    })
  })
})
