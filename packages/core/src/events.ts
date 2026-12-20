import { z } from 'zod'
import { McpRpcError, sendMcpRequest } from './mcp-client'

export const SEP_3415_EVENT_TYPES = [
  'task.claimable',
  'task.human_gated',
  'board.updated',
  'document.updated',
  'calendar.event_changed',
] as const

export type Sep3415EventType = (typeof SEP_3415_EVENT_TYPES)[number]

export const WorkspaceEventSchema = z.object({
  event: z.enum(SEP_3415_EVENT_TYPES),
  eventId: z.string(),
  occurredAt: z.string(),
  cursor: z.string().optional(),
  payload: z.record(z.string(), z.unknown()).default({}),
})

export type WorkspaceEvent = z.infer<typeof WorkspaceEventSchema>

export const EventsListResponseSchema = z.object({
  deliveryModes: z.array(z.string()).default(['poll', 'stream']),
  events: z
    .array(
      z.object({
        name: z.string(),
        description: z.string().optional(),
        deliveryModes: z.array(z.string()).optional(),
        inputSchema: z.record(z.string(), z.unknown()).optional(),
        payloadSchema: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .default([]),
})

export type EventsListResponse = z.infer<typeof EventsListResponseSchema>

export const EventsPollResponseSchema = z.object({
  events: z.array(WorkspaceEventSchema).default([]),
  cursor: z.string().nullable().optional(),
  hasMore: z.boolean().default(false),
  nextPollMs: z.number().int().nonnegative().optional(),
})

export type EventsPollResponse = z.infer<typeof EventsPollResponseSchema>

const StreamNotificationSchema = z.object({
  jsonrpc: z.literal('2.0').optional(),
  method: z.literal('notifications/events/event').optional(),
  params: WorkspaceEventSchema.optional(),
})

const StreamOpenSchema = z.object({
  cursor: z.string().nullable().optional(),
})

const StreamCloseSchema = z.object({
  reason: z.string().optional(),
})

export class AccessRevokedError extends Error {
  readonly reason: string

  constructor(reason = 'access_revoked') {
    super(`SEP-3415 stream closed: ${reason}`)
    this.name = 'AccessRevokedError'
    this.reason = reason
  }
}

export interface EventFilterArguments {
  project_id?: string
  board_id?: string
  role?: string
  assignee_account_id?: string
  document_id?: string
  [key: string]: unknown
}

export interface EventsPollOptions {
  endpoint: string
  token?: string
  events?: readonly Sep3415EventType[]
  arguments?: EventFilterArguments
  cursor?: string | null
  limit?: number
  signal?: AbortSignal
}

export async function listSep3415Events(
  endpoint: string,
  token?: string,
  signal?: AbortSignal,
): Promise<EventsListResponse> {
  const raw = await sendMcpRequest({
    endpoint,
    ...(token ? { token } : {}),
    method: 'events/list',
    params: {},
    ...(signal ? { signal } : {}),
  })
  return EventsListResponseSchema.parse(raw)
}

export async function pollSep3415Events(options: EventsPollOptions): Promise<EventsPollResponse> {
  const params: Record<string, unknown> = {
    ...(options.events && options.events.length > 0 ? { events: [...options.events] } : {}),
    ...(options.arguments ? { arguments: options.arguments } : {}),
    cursor: options.cursor ?? null,
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
  }

  const raw = await sendMcpRequest({
    endpoint: options.endpoint,
    ...(options.token ? { token: options.token } : {}),
    method: 'events/poll',
    params,
    ...(options.signal ? { signal: options.signal } : {}),
  })
  return EventsPollResponseSchema.parse(raw)
}

export interface ParsedSseFrame {
  event: string
  id?: string
  data: string
}

export function parseSseBuffer(buffer: string): { frames: ParsedSseFrame[]; rest: string } {
  const normalized = buffer.replaceAll('\r\n', '\n')
  const blocks = normalized.split('\n\n')
  const rest = blocks.pop() ?? ''
  const frames: ParsedSseFrame[] = []

  for (const block of blocks) {
    if (!block.trim()) {
      continue
    }
    let eventName = 'message'
    let id: string | undefined
    const dataLines: string[] = []

    for (const line of block.split('\n')) {
      if (line.startsWith(':')) {
        continue
      }
      const colonIdx = line.indexOf(':')
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx)
      let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1)
      if (value.startsWith(' ')) {
        value = value.slice(1)
      }
      if (field === 'event') {
        eventName = value
      } else if (field === 'id') {
        id = value
      } else if (field === 'data') {
        dataLines.push(value)
      }
    }

    if (dataLines.length > 0 || eventName !== 'message') {
      frames.push({
        event: eventName,
        ...(id !== undefined ? { id } : {}),
        data: dataLines.join('\n'),
      })
    }
  }

  return { frames, rest }
}

export interface SubscribeEventsOptions {
  endpoint: string
  token?: string
  events?: readonly Sep3415EventType[]
  arguments?: EventFilterArguments
  cursor?: string | null
  heartbeatMs?: number
  fallbackPollMs?: number
  maxFallbackPolls?: number
  signal?: AbortSignal
  onOpen?: (info: { mode: 'stream' | 'poll'; cursor?: string | null }) => void | Promise<void>
  onEvent: (event: WorkspaceEvent) => void | Promise<void>
  onFallbackTick?: () => void | Promise<void>
  onRevoked?: (reason: string) => void | Promise<void>
  onError?: (error: Error) => void | Promise<void>
}

export interface SubscribeEventsResult {
  mode: 'stream' | 'poll'
  cursor: string | null
  deliveredCount: number
  revoked: boolean
  unsupported?: boolean
}

export function isSep3415UnsupportedError(err: unknown): boolean {
  return err instanceof McpRpcError && err.code === -32_601
}

export function isSep3415ForbiddenError(err: unknown): boolean {
  return err instanceof McpRpcError && err.code === -32_003
}

export async function subscribeSep3415Events(
  options: SubscribeEventsOptions,
): Promise<SubscribeEventsResult> {
  const seenEventIds = new Set<string>()
  let cursor: string | null = options.cursor ?? null
  let deliveredCount = 0

  const deliver = async (ev: WorkspaceEvent) => {
    if (seenEventIds.has(ev.eventId)) {
      return
    }
    seenEventIds.add(ev.eventId)
    if (ev.cursor) {
      cursor = ev.cursor
    }
    deliveredCount += 1
    await options.onEvent(ev)
  }

  try {
    const streamResult = await runSseStream(options, {
      getCursor: () => cursor,
      setCursor: (next) => {
        cursor = next
      },
      deliver,
    })
    return {
      mode: 'stream',
      cursor,
      deliveredCount,
      revoked: streamResult.revoked,
    }
  } catch (err) {
    if (err instanceof AccessRevokedError) {
      if (options.onRevoked) {
        await options.onRevoked(err.reason)
      }
      return {
        mode: 'stream',
        cursor,
        deliveredCount,
        revoked: true,
      }
    }
    if (options.signal?.aborted) {
      return {
        mode: 'stream',
        cursor,
        deliveredCount,
        revoked: false,
      }
    }
    if (options.onError && err instanceof Error) {
      await options.onError(err)
    }
  }

  // Fallback to stateless events/poll
  if (options.onOpen) {
    await options.onOpen({ mode: 'poll', cursor })
  }

  const maxPolls = options.maxFallbackPolls ?? Number.POSITIVE_INFINITY
  let eventsUnsupported = false

  for (let pollIndex = 0; pollIndex < maxPolls; pollIndex++) {
    if (options.signal?.aborted) {
      break
    }

    if (eventsUnsupported) {
      if (options.onFallbackTick) {
        await options.onFallbackTick()
      }
      if (pollIndex + 1 >= maxPolls) {
        break
      }
      await sleepWithSignal(options.fallbackPollMs ?? 5_000, options.signal)
      continue
    }

    let pollRes: EventsPollResponse
    try {
      pollRes = await pollSep3415Events({
        endpoint: options.endpoint,
        ...(options.token ? { token: options.token } : {}),
        ...(options.events ? { events: options.events } : {}),
        ...(options.arguments ? { arguments: options.arguments } : {}),
        cursor,
        ...(options.signal ? { signal: options.signal } : {}),
      })
    } catch (err) {
      if (isSep3415ForbiddenError(err)) {
        if (options.onRevoked) {
          await options.onRevoked('forbidden')
        }
        return {
          mode: 'poll',
          cursor,
          deliveredCount,
          revoked: true,
        }
      }
      if (isSep3415UnsupportedError(err)) {
        eventsUnsupported = true
        if (options.onError && err instanceof Error) {
          await options.onError(err)
        }
        if (!options.onFallbackTick) {
          return {
            mode: 'poll',
            cursor,
            deliveredCount,
            revoked: false,
            unsupported: true,
          }
        }
        await options.onFallbackTick()
        if (pollIndex + 1 >= maxPolls) {
          break
        }
        await sleepWithSignal(options.fallbackPollMs ?? 5_000, options.signal)
        continue
      }
      throw err
    }

    if (pollRes.cursor !== undefined && pollRes.cursor !== null) {
      cursor = pollRes.cursor
    }

    for (const ev of pollRes.events) {
      await deliver(ev)
    }

    if (pollIndex + 1 >= maxPolls) {
      break
    }

    if (!pollRes.hasMore) {
      const waitMs = options.fallbackPollMs ?? pollRes.nextPollMs ?? 2_000
      await sleepWithSignal(waitMs, options.signal)
    }
  }

  return {
    mode: 'poll',
    cursor,
    deliveredCount,
    revoked: false,
    ...(eventsUnsupported ? { unsupported: true } : {}),
  }
}

interface StreamCallbacks {
  getCursor: () => string | null
  setCursor: (cursor: string | null) => void
  deliver: (event: WorkspaceEvent) => Promise<void>
}

async function runSseStream(
  options: SubscribeEventsOptions,
  callbacks: StreamCallbacks,
): Promise<{ revoked: boolean }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
  }
  if (options.token) {
    headers['authorization'] = `Bearer ${options.token}`
  }

  const response = await fetch(options.endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'events/stream',
      params: {
        ...(options.events && options.events.length > 0 ? { events: [...options.events] } : {}),
        ...(options.arguments ? { arguments: options.arguments } : {}),
        ...(callbacks.getCursor() !== null ? { cursor: callbacks.getCursor() } : {}),
        ...(options.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : {}),
      },
    }),
    ...(options.signal ? { signal: options.signal } : {}),
  })

  if (response.status === 401 || response.status === 403) {
    throw new AccessRevokedError(`http_${String(response.status)}`)
  }

  const contentType = response.headers.get('content-type') ?? ''
  if (!response.ok || !contentType.includes('text/event-stream') || !response.body) {
    if (contentType.includes('application/json')) {
      const errBody: unknown = await response.json().catch(() => undefined)
      const rpcErr = z
        .object({
          error: z.object({
            code: z.number(),
            message: z.string(),
            data: z.unknown().optional(),
          }),
        })
        .safeParse(errBody)
      if (rpcErr.success) {
        if (rpcErr.data.error.code === -32_003) {
          throw new AccessRevokedError('forbidden')
        }
        throw new McpRpcError(
          rpcErr.data.error.code,
          rpcErr.data.error.message,
          rpcErr.data.error.data,
        )
      }
    }
    throw new Error(`events/stream unavailable (HTTP ${String(response.status)})`)
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) {
        break
      }
      buffer += decoder.decode(value, { stream: true })
      const parsed = parseSseBuffer(buffer)
      buffer = parsed.rest

      for (const frame of parsed.frames) {
        if (frame.event === 'open') {
          const openPayload = frame.data ? StreamOpenSchema.safeParse(JSON.parse(frame.data)) : null
          if (openPayload?.success && openPayload.data.cursor !== undefined) {
            callbacks.setCursor(openPayload.data.cursor)
          }
          if (options.onOpen) {
            await options.onOpen({ mode: 'stream', cursor: callbacks.getCursor() })
          }
          continue
        }

        if (frame.event === 'close') {
          const closeData = frame.data ? StreamCloseSchema.safeParse(JSON.parse(frame.data)) : null
          const reason = closeData?.success ? (closeData.data.reason ?? 'access_revoked') : 'closed'
          if (reason === 'access_revoked') {
            throw new AccessRevokedError(reason)
          }
          return { revoked: false }
        }

        if (frame.event === 'message' && frame.data) {
          const raw: unknown = JSON.parse(frame.data)
          const direct = WorkspaceEventSchema.safeParse(raw)
          if (direct.success) {
            await callbacks.deliver({
              ...direct.data,
              ...(frame.id && !direct.data.cursor ? { cursor: frame.id } : {}),
            })
            continue
          }
          const notif = StreamNotificationSchema.safeParse(raw)
          if (notif.success && notif.data.params) {
            await callbacks.deliver({
              ...notif.data.params,
              ...(frame.id && !notif.data.params.cursor ? { cursor: frame.id } : {}),
            })
          }
        }
      }
    }
  } finally {
    reader.releaseLock()
  }

  return { revoked: false }
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve()
  }
  return new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolveSleep()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
