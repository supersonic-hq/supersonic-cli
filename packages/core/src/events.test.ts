import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  listSep3415Events,
  parseSseBuffer,
  pollSep3415Events,
  SEP_3415_EVENT_TYPES,
  subscribeSep3415Events,
  type WorkspaceEvent,
} from './events'
import {
  createMcpHandler,
  createTestServer,
  DEFAULT_MCP_ENDPOINT,
  McpJsonRpcBodySchema,
} from './testing/msw'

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

describe('SEP-3415 events/list and events/poll', () => {
  it('lists and polls all 5 v1 event types via MSW', async () => {
    server.use(
      createMcpHandler((body) => {
        if (body.method === 'events/list') {
          return {
            deliveryModes: ['poll', 'stream'],
            events: SEP_3415_EVENT_TYPES.map((name) => ({
              name,
              deliveryModes: ['poll', 'stream'],
            })),
          }
        }
        if (body.method === 'events/poll') {
          return {
            cursor: 'cur-2',
            hasMore: false,
            nextPollMs: 1000,
            events: [
              {
                event: 'task.claimable',
                eventId: 'ev-1',
                occurredAt: '2026-12-20T08:00:00.000Z',
                cursor: 'cur-2',
                payload: { task_id: 't-1', role: 'developer' },
              },
            ],
          }
        }
        return {}
      }),
    )

    const listed = await listSep3415Events(DEFAULT_MCP_ENDPOINT, 'tok')
    expect(listed.events.map((e) => e.name)).toEqual([...SEP_3415_EVENT_TYPES])

    const polled = await pollSep3415Events({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      events: ['task.claimable'],
      arguments: { project_id: 'p-1', board_id: 'b-1', role: 'developer' },
      cursor: null,
    })
    expect(polled.cursor).toBe('cur-2')
    expect(polled.events).toHaveLength(1)
    expect(polled.events[0]?.eventId).toBe('ev-1')
  })
})

describe('SEP-3415 events/stream with deduplication, revocation, and poll fallback', () => {
  it('parses SSE frames and skips heartbeat comments', () => {
    const parsed = parseSseBuffer(
      ': heartbeat\n\nevent: open\ndata: {"cursor":"c1"}\n\nevent: message\nid: c2\ndata: {"a":1}\n\npartial',
    )
    expect(parsed.frames).toHaveLength(2)
    expect(parsed.frames[0]?.event).toBe('open')
    expect(parsed.frames[1]?.id).toBe('c2')
    expect(parsed.rest).toBe('partial')
  })

  it('streams live events via events/stream and deduplicates duplicate eventIds', async () => {
    const encoder = new TextEncoder()
    const ssePayload = [
      'event: open',
      'data: {"cursor":"cur-0"}',
      '',
      ': heartbeat',
      '',
      'event: message',
      'id: cur-1',
      `data: ${JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/events/event',
        params: {
          event: 'task.human_gated',
          eventId: 'ev-dup',
          occurredAt: '2026-12-20T08:01:00.000Z',
          payload: { task_id: 't-2' },
        },
      })}`,
      '',
      'event: message',
      'id: cur-1',
      `data: ${JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/events/event',
        params: {
          event: 'task.human_gated',
          eventId: 'ev-dup',
          occurredAt: '2026-12-20T08:01:00.000Z',
          payload: { task_id: 't-2' },
        },
      })}`,
      '',
      '',
    ].join('\n')

    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, () => {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(ssePayload))
            controller.close()
          },
        })
        return new HttpResponse(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        })
      }),
    )

    const received: WorkspaceEvent[] = []
    let openedMode: string | undefined

    const res = await subscribeSep3415Events({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      events: ['task.human_gated'],
      onOpen: (info) => {
        openedMode = info.mode
      },
      onEvent: (ev) => {
        received.push(ev)
      },
    })

    expect(openedMode).toBe('stream')
    expect(res.mode).toBe('stream')
    expect(res.cursor).toBe('cur-1')
    expect(res.deliveredCount).toBe(1)
    expect(received).toHaveLength(1)
  })

  it('stops immediately on event: close access_revoked without falling back to poll', async () => {
    const encoder = new TextEncoder()
    let pollCalled = false

    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/poll') {
          pollCalled = true
          return HttpResponse.json({ jsonrpc: '2.0', id: 1, result: { events: [] } })
        }
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode('event: close\ndata: {"reason":"access_revoked"}\n\n'),
            )
            controller.close()
          },
        })
        return new HttpResponse(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        })
      }),
    )

    let revokedReason = ''
    const res = await subscribeSep3415Events({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      onEvent: () => {},
      onRevoked: (reason) => {
        revokedReason = reason
      },
    })

    expect(res.revoked).toBe(true)
    expect(revokedReason).toBe('access_revoked')
    expect(pollCalled).toBe(false)
  })

  it('falls back to events/poll when events/stream returns non-SSE HTTP 501', async () => {
    let pollCalls = 0
    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'not implemented' }, { status: 501 })
        }
        pollCalls += 1
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            cursor: `cur-${String(pollCalls)}`,
            hasMore: false,
            nextPollMs: 1,
            events: [
              {
                event: 'board.updated',
                eventId: `ev-${String(pollCalls)}`,
                occurredAt: '2026-12-20T08:02:00.000Z',
                payload: { action: 'task.created' },
              },
            ],
          },
        })
      }),
    )

    const received: WorkspaceEvent[] = []
    const res = await subscribeSep3415Events({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      events: ['board.updated'],
      fallbackPollMs: 1,
      maxFallbackPolls: 2,
      onEvent: (ev) => {
        received.push(ev)
      },
    })

    expect(res.mode).toBe('poll')
    expect(res.deliveredCount).toBe(2)
    expect(received.map((e) => e.eventId)).toEqual(['ev-1', 'ev-2'])
  })

  it('stops immediately on JSON-RPC -32003 forbidden from events/stream without polling', async () => {
    let pollCalled = false
    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/poll') {
          pollCalled = true
        }
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32_003, message: 'Forbidden', data: { error: 'forbidden' } },
        })
      }),
    )

    let revokedReason = ''
    const res = await subscribeSep3415Events({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      onEvent: () => {},
      onRevoked: (reason) => {
        revokedReason = reason
      },
    })

    expect(res.revoked).toBe(true)
    expect(revokedReason).toBe('forbidden')
    expect(pollCalled).toBe(false)
  })

  it('gracefully degrades to onFallbackTick when an older server returns -32601 for events/*', async () => {
    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32_601, message: 'Method not found' },
        })
      }),
    )

    let fallbackTicks = 0
    const res = await subscribeSep3415Events({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      fallbackPollMs: 1,
      maxFallbackPolls: 2,
      onEvent: () => {},
      onFallbackTick: () => {
        fallbackTicks += 1
      },
    })

    expect(res.mode).toBe('poll')
    expect(res.revoked).toBe(false)
    expect(res.unsupported).toBe(true)
    expect(fallbackTicks).toBe(2)
  })
})
