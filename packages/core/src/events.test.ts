import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  isSep3415InvalidCursorError,
  listSep3415Events,
  parseSseBuffer,
  pollSep3415Events,
  SEP_3415_EVENT_TYPES,
  StreamTimeoutError,
  subscribeSep3415Events,
  type SubscribeStateChangeInfo,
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
    const ac = new AbortController()

    const res = await subscribeSep3415Events({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      events: ['task.human_gated'],
      signal: ac.signal,
      reconnectMinMs: 5,
      reconnectJitterRatio: 0,
      onOpen: (info) => {
        openedMode = info.mode
      },
      onEvent: (ev) => {
        received.push(ev)
      },
      onStateChange: (info) => {
        if (info.state === 'reconnecting') {
          ac.abort()
        }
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

  it('auto-reconnects with saved cursor after clean SSE EOF and non-revoked event: close', async () => {
    const encoder = new TextEncoder()
    const observedCursors: Array<string | undefined> = []
    let streamCalls = 0

    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        expect(body.method).toBe('events/stream')
        streamCalls += 1
        const cursorParam =
          typeof body.params?.['cursor'] === 'string' ? body.params['cursor'] : undefined
        observedCursors.push(cursorParam)

        if (streamCalls === 1) {
          // Clean EOF after delivering ev-1
          const sse = [
            'event: open',
            'data: {"cursor":"cur-0"}',
            '',
            'event: message',
            'id: cur-1',
            `data: ${JSON.stringify({
              jsonrpc: '2.0',
              method: 'notifications/events/event',
              params: {
                event: 'board.updated',
                eventId: 'ev-1',
                occurredAt: '2026-12-21T08:00:00.000Z',
                payload: { action: 'task.created' },
              },
            })}`,
            '',
            '',
          ].join('\n')
          return new HttpResponse(
            new ReadableStream({
              start(controller) {
                controller.enqueue(encoder.encode(sse))
                controller.close()
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
          )
        }

        if (streamCalls === 2) {
          // Non-revoked event: close (e.g. server_shutdown) after delivering ev-2
          const sse = [
            'event: open',
            'data: {"cursor":"cur-1"}',
            '',
            'event: message',
            'id: cur-2',
            `data: ${JSON.stringify({
              jsonrpc: '2.0',
              method: 'notifications/events/event',
              params: {
                event: 'board.updated',
                eventId: 'ev-2',
                occurredAt: '2026-12-21T08:01:00.000Z',
                payload: { action: 'task.updated' },
              },
            })}`,
            '',
            'event: close',
            'data: {"reason":"server_shutdown"}',
            '',
            '',
          ].join('\n')
          return new HttpResponse(
            new ReadableStream({
              start(controller) {
                controller.enqueue(encoder.encode(sse))
                controller.close()
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
          )
        }

        // Third connection replays ev-2 (deduped) + ev-3
        const sse = [
          'event: open',
          'data: {"cursor":"cur-2"}',
          '',
          'event: message',
          'id: cur-2',
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/events/event',
            params: {
              event: 'board.updated',
              eventId: 'ev-2',
              occurredAt: '2026-12-21T08:01:00.000Z',
              payload: { action: 'task.updated' },
            },
          })}`,
          '',
          'event: message',
          'id: cur-3',
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/events/event',
            params: {
              event: 'board.updated',
              eventId: 'ev-3',
              occurredAt: '2026-12-21T08:02:00.000Z',
              payload: { action: 'task.moved' },
            },
          })}`,
          '',
          '',
        ].join('\n')
        return new HttpResponse(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(sse))
              controller.close()
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
        )
      }),
    )

    const ac = new AbortController()
    const received: WorkspaceEvent[] = []
    const states: SubscribeStateChangeInfo['state'][] = []
    const resyncs: string[] = []

    const res = await subscribeSep3415Events({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      signal: ac.signal,
      reconnectMinMs: 5,
      reconnectMaxMs: 20,
      reconnectJitterRatio: 0,
      onStateChange: (info) => {
        states.push(info.state)
      },
      onResync: (reason) => {
        resyncs.push(reason)
      },
      onEvent: (ev) => {
        received.push(ev)
        if (ev.eventId === 'ev-3') {
          ac.abort()
        }
      },
    })

    expect(streamCalls).toBe(3)
    expect(observedCursors).toEqual([undefined, 'cur-1', 'cur-2'])
    expect(received.map((e) => e.eventId)).toEqual(['ev-1', 'ev-2', 'ev-3'])
    expect(res.cursor).toBe('cur-3')
    expect(res.deliveredCount).toBe(3)
    expect(res.revoked).toBe(false)
    expect(states).toContain('reconnecting')
    expect(resyncs).toEqual(['reconnected', 'reconnected'])
  })

  it('triggers heartbeat watchdog timeout on half-open sockets and reconnects with saved cursor', async () => {
    const encoder = new TextEncoder()
    const observedCursors: Array<string | undefined> = []
    let streamCalls = 0

    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        streamCalls += 1
        observedCursors.push(
          typeof body.params?.['cursor'] === 'string' ? body.params['cursor'] : undefined,
        )

        if (streamCalls === 1) {
          // Send open + ev-1, then hang forever (simulating half-open socket)
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  [
                    'event: open',
                    'data: {"cursor":"cur-0"}',
                    '',
                    'event: message',
                    'id: cur-1',
                    `data: ${JSON.stringify({
                      jsonrpc: '2.0',
                      method: 'notifications/events/event',
                      params: {
                        event: 'board.updated',
                        eventId: 'ev-before-hang',
                        occurredAt: '2026-12-21T08:10:00.000Z',
                        payload: {},
                      },
                    })}`,
                    '',
                    '',
                  ].join('\n'),
                ),
              )
            },
          })
          return new HttpResponse(stream, {
            status: 200,
            headers: {
              'content-type': 'text/event-stream; charset=utf-8',
              'transfer-encoding': 'chunked',
            },
          })
        }

        // Second connection delivers ev-after-hang
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                [
                  'event: open',
                  'data: {"cursor":"cur-1"}',
                  '',
                  'event: message',
                  'id: cur-2',
                  `data: ${JSON.stringify({
                    jsonrpc: '2.0',
                    method: 'notifications/events/event',
                    params: {
                      event: 'board.updated',
                      eventId: 'ev-after-hang',
                      occurredAt: '2026-12-21T08:11:00.000Z',
                      payload: {},
                    },
                  })}`,
                  '',
                  '',
                ].join('\n'),
              ),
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

    const ac = new AbortController()
    const received: WorkspaceEvent[] = []
    const errors: Error[] = []

    const res = await subscribeSep3415Events({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      signal: ac.signal,
      readTimeoutMs: 40,
      reconnectMinMs: 5,
      reconnectMaxMs: 20,
      reconnectJitterRatio: 0,
      onError: (err) => {
        errors.push(err)
      },
      onEvent: (ev) => {
        received.push(ev)
        if (ev.eventId === 'ev-after-hang') {
          ac.abort()
        }
      },
    })

    expect(streamCalls).toBe(2)
    expect(observedCursors).toEqual([undefined, 'cur-1'])
    expect(received.map((e) => e.eventId)).toEqual(['ev-before-hang', 'ev-after-hang'])
    expect(errors.some((e) => e instanceof StreamTimeoutError)).toBe(true)
    expect(res.cursor).toBe('cur-2')
  })

  it('resets the idle watchdog on : heartbeat comments without reconnecting', async () => {
    const encoder = new TextEncoder()
    let streamCalls = 0

    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, () => {
        streamCalls += 1
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('event: open\ndata: {"cursor":"cur-hb-0"}\n\n'))
            let beats = 0
            const interval = setInterval(() => {
              beats += 1
              if (beats <= 4) {
                controller.enqueue(encoder.encode(': heartbeat\n\n'))
              } else {
                clearInterval(interval)
                controller.enqueue(
                  encoder.encode(
                    [
                      'event: message',
                      'id: cur-hb-1',
                      `data: ${JSON.stringify({
                        jsonrpc: '2.0',
                        method: 'notifications/events/event',
                        params: {
                          event: 'board.updated',
                          eventId: 'ev-after-heartbeats',
                          occurredAt: '2026-12-21T08:12:00.000Z',
                          payload: {},
                        },
                      })}`,
                      '',
                      '',
                    ].join('\n'),
                  ),
                )
                controller.close()
              }
            }, 20)
          },
        })
        return new HttpResponse(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        })
      }),
    )

    const ac = new AbortController()
    const received: WorkspaceEvent[] = []
    const errors: Error[] = []

    await subscribeSep3415Events({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      signal: ac.signal,
      readTimeoutMs: 65,
      reconnectMinMs: 5,
      reconnectJitterRatio: 0,
      onError: (err) => {
        errors.push(err)
      },
      onEvent: (ev) => {
        received.push(ev)
        ac.abort()
      },
    })

    expect(streamCalls).toBe(1)
    expect(errors).toEqual([])
    expect(received.map((e) => e.eventId)).toEqual(['ev-after-heartbeats'])
  })

  it('clears cursor, triggers onResync, and reconnects cleanly on invalid_cursor (-32602)', async () => {
    const encoder = new TextEncoder()
    const observedCursors: Array<string | undefined> = []
    let streamCalls = 0

    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        streamCalls += 1
        const cursorParam =
          typeof body.params?.['cursor'] === 'string' ? body.params['cursor'] : undefined
        observedCursors.push(cursorParam)

        if (streamCalls === 1) {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            error: { code: -32_602, message: 'invalid_cursor', data: { error: 'invalid_cursor' } },
          })
        }

        const sse = [
          'event: open',
          'data: {"cursor":"cur-fresh-0"}',
          '',
          'event: message',
          'id: cur-fresh-1',
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/events/event',
            params: {
              event: 'board.updated',
              eventId: 'ev-fresh-1',
              occurredAt: '2026-12-21T08:15:00.000Z',
              payload: {},
            },
          })}`,
          '',
          '',
        ].join('\n')
        return new HttpResponse(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(sse))
              controller.close()
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
        )
      }),
    )

    const ac = new AbortController()
    const resyncReasons: string[] = []
    const received: WorkspaceEvent[] = []
    const errors: Error[] = []

    const res = await subscribeSep3415Events({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      cursor: 'cur-stale',
      signal: ac.signal,
      reconnectMinMs: 5,
      reconnectJitterRatio: 0,
      onError: (err) => {
        errors.push(err)
      },
      onResync: (reason) => {
        resyncReasons.push(reason)
      },
      onEvent: (ev) => {
        received.push(ev)
        ac.abort()
      },
    })

    expect(streamCalls).toBe(2)
    expect(observedCursors).toEqual(['cur-stale', undefined])
    expect(resyncReasons).toEqual(['invalid_cursor'])
    expect(errors.some((e) => isSep3415InvalidCursorError(e))).toBe(true)
    expect(received.map((e) => e.eventId)).toEqual(['ev-fresh-1'])
    expect(res.cursor).toBe('cur-fresh-1')
  })

  it('isolates onEvent callback errors without tearing down the SSE stream', async () => {
    const encoder = new TextEncoder()
    let streamCalls = 0

    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, () => {
        streamCalls += 1
        const sse = [
          'event: open',
          'data: {"cursor":"cur-0"}',
          '',
          'event: message',
          'id: cur-1',
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/events/event',
            params: {
              event: 'board.updated',
              eventId: 'ev-throws',
              occurredAt: '2026-12-21T08:20:00.000Z',
              payload: {},
            },
          })}`,
          '',
          'event: message',
          'id: cur-2',
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/events/event',
            params: {
              event: 'board.updated',
              eventId: 'ev-succeeds',
              occurredAt: '2026-12-21T08:20:01.000Z',
              payload: {},
            },
          })}`,
          '',
          '',
        ].join('\n')
        return new HttpResponse(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(sse))
              controller.close()
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
        )
      }),
    )

    const ac = new AbortController()
    const received: string[] = []
    const errors: string[] = []

    const res = await subscribeSep3415Events({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      signal: ac.signal,
      reconnectMinMs: 5,
      reconnectJitterRatio: 0,
      onError: (err) => {
        errors.push(err.message)
      },
      onEvent: (ev) => {
        received.push(ev.eventId)
        if (ev.eventId === 'ev-throws') {
          throw new Error('transient refresh failure')
        }
        ac.abort()
      },
    })

    expect(streamCalls).toBe(1)
    expect(received).toEqual(['ev-throws', 'ev-succeeds'])
    expect(errors).toEqual(['transient refresh failure'])
    expect(res.deliveredCount).toBe(2)
  })

  it('retries transient poll errors with backoff and periodically upgrades back to events/stream', async () => {
    const encoder = new TextEncoder()
    let streamCalls = 0
    let pollCalls = 0
    const observedStreamCursors: Array<string | undefined> = []

    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          streamCalls += 1
          observedStreamCursors.push(
            typeof body.params?.['cursor'] === 'string' ? body.params['cursor'] : undefined,
          )
          // Fail first 2 stream attempts with HTTP 503 -> triggers poll fallback
          if (streamCalls <= 2) {
            return HttpResponse.json({ error: 'service unavailable' }, { status: 503 })
          }
          // Third stream attempt (upgrade from poll) succeeds!
          const sse = [
            'event: open',
            'data: {"cursor":"cur-poll-1"}',
            '',
            'event: message',
            'id: cur-stream-upgraded',
            `data: ${JSON.stringify({
              jsonrpc: '2.0',
              method: 'notifications/events/event',
              params: {
                event: 'board.updated',
                eventId: 'ev-upgraded',
                occurredAt: '2026-12-21T08:25:00.000Z',
                payload: {},
              },
            })}`,
            '',
            '',
          ].join('\n')
          return new HttpResponse(
            new ReadableStream({
              start(controller) {
                controller.enqueue(encoder.encode(sse))
                controller.close()
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
          )
        }

        pollCalls += 1
        // First poll fails transiently with HTTP 502 -> must retry instead of exiting
        if (pollCalls === 1) {
          return HttpResponse.json({ error: 'bad gateway' }, { status: 502 })
        }
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            cursor: 'cur-poll-1',
            hasMore: false,
            nextPollMs: 5,
            events: [
              {
                event: 'board.updated',
                eventId: 'ev-from-poll',
                occurredAt: '2026-12-21T08:24:00.000Z',
                payload: {},
              },
            ],
          },
        })
      }),
    )

    const ac = new AbortController()
    const received: string[] = []
    const states: SubscribeStateChangeInfo['state'][] = []
    const resyncs: string[] = []

    const res = await subscribeSep3415Events({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      signal: ac.signal,
      maxConsecutiveStreamFailures: 2,
      streamUpgradeIntervalMs: 10,
      fallbackPollMs: 15,
      reconnectMinMs: 5,
      reconnectMaxMs: 20,
      reconnectJitterRatio: 0,
      onStateChange: (info) => {
        states.push(info.state)
      },
      onResync: (reason) => {
        resyncs.push(reason)
      },
      onEvent: (ev) => {
        received.push(ev.eventId)
        if (ev.eventId === 'ev-upgraded') {
          ac.abort()
        }
      },
    })

    expect(streamCalls).toBe(3)
    expect(pollCalls).toBeGreaterThanOrEqual(2)
    expect(observedStreamCursors[2]).toBe('cur-poll-1')
    expect(received).toEqual(['ev-from-poll', 'ev-upgraded'])
    expect(states).toContain('reconnecting')
    expect(states).toContain('poll')
    expect(states).toContain('stream')
    expect(resyncs).toContain('reconnected')
    expect(res.cursor).toBe('cur-stream-upgraded')
  })

  it('forwards presence, worker_id, and roles parameters on events/stream requests', async () => {
    const encoder = new TextEncoder()
    const capturedParams: Record<string, unknown>[] = []

    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.params) {
          capturedParams.push(body.params)
        }
        return new HttpResponse(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('event: open\ndata: {"cursor":"cur-p1"}\n\n'))
              controller.close()
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
        )
      }),
    )

    const ac = new AbortController()
    await subscribeSep3415Events({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      events: ['task.claimable'],
      arguments: { project_id: 'p-1', board_id: 'b-1' },
      presence: false,
      workerId: 'tui:w-123',
      roles: ['developer', 'reviewer'],
      signal: ac.signal,
      onOpen: () => {
        ac.abort()
      },
      onEvent: () => {},
    })

    expect(capturedParams).toHaveLength(1)
    expect(capturedParams[0]).toMatchObject({
      presence: false,
      worker_id: 'tui:w-123',
      roles: ['developer', 'reviewer'],
    })
  })
})
