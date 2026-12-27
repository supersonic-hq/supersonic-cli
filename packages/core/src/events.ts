import { z } from 'zod'
import { McpRpcError, sendMcpRequest } from './mcp-client'

export const SEP_3415_EVENT_TYPES = [
  'task.claimable',
  'task.updated',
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

const DEFAULT_HEARTBEAT_MS = 15_000
const DEFAULT_MIN_READ_TIMEOUT_MS = 45_000
const DEFAULT_RECONNECT_MIN_MS = 500
const DEFAULT_RECONNECT_MAX_MS = 15_000
const DEFAULT_RECONNECT_JITTER_RATIO = 0.2
const DEFAULT_MAX_CONSECUTIVE_STREAM_FAILURES = 3
const DEFAULT_STREAM_UPGRADE_INTERVAL_MS = 60_000
const MAX_SEEN_EVENT_IDS = 10_000

export class AccessRevokedError extends Error {
  readonly reason: string

  constructor(reason = 'access_revoked') {
    super(`SEP-3415 stream closed: ${reason}`)
    this.name = 'AccessRevokedError'
    this.reason = reason
  }
}

export class StreamTimeoutError extends Error {
  readonly timeoutMs: number

  constructor(timeoutMs: number) {
    super(`SEP-3415 stream read timed out after ${String(timeoutMs)}ms`)
    this.name = 'StreamTimeoutError'
    this.timeoutMs = timeoutMs
  }
}

class StreamUnsupportedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StreamUnsupportedError'
  }
}

class InvalidCursorError extends Error {
  constructor(message = 'invalid_cursor') {
    super(message)
    this.name = 'InvalidCursorError'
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

export type EventStreamConnectionState = 'stream' | 'poll' | 'reconnecting' | 'revoked'

export interface SubscribeStateChangeInfo {
  state: EventStreamConnectionState
  cursor: string | null
  attempt?: number
  retryInMs?: number
  reason?: string
}

export interface SubscribeEventsOptions {
  endpoint: string
  token?: string
  events?: readonly Sep3415EventType[]
  arguments?: EventFilterArguments
  cursor?: string | null
  heartbeatMs?: number
  /**
   * Optional SEP-3415 listener presence flag (`presence` on `events/stream`).
   * Set to `false` for browse-only streams or runners managing explicit heartbeats.
   */
  presence?: boolean
  /**
   * Optional stable non-secret `worker_id` forwarded on `events/stream` for server-side deduplication.
   */
  workerId?: string
  /**
   * Optional watched role list forwarded on `events/stream`.
   */
  roles?: readonly string[]
  readTimeoutMs?: number
  reconnectMinMs?: number
  reconnectMaxMs?: number
  reconnectJitterRatio?: number
  maxConsecutiveStreamFailures?: number
  streamUpgradeIntervalMs?: number
  fallbackPollMs?: number
  maxFallbackPolls?: number
  signal?: AbortSignal
  onOpen?: (info: { mode: 'stream' | 'poll'; cursor?: string | null }) => void | Promise<void>
  onStateChange?: (info: SubscribeStateChangeInfo) => void | Promise<void>
  onResync?: (reason: 'invalid_cursor' | 'reconnected') => void | Promise<void>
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
  if (err instanceof McpRpcError && err.code === -32_003) {
    return true
  }
  if (err instanceof Error && /^MCP HTTP (401|403)$/.test(err.message)) {
    return true
  }
  return false
}

export function isSep3415InvalidCursorError(err: unknown): boolean {
  if (err instanceof InvalidCursorError) {
    return true
  }
  if (!(err instanceof McpRpcError) || err.code !== -32_602) {
    return false
  }
  const lowerMsg = err.message.toLowerCase()
  if (lowerMsg.includes('invalid_cursor') || lowerMsg.includes('cursor')) {
    return true
  }
  if (typeof err.data === 'object' && err.data !== null && 'error' in err.data) {
    const dataErr = (err.data as { error?: unknown }).error
    if (typeof dataErr === 'string' && dataErr.toLowerCase().includes('cursor')) {
      return true
    }
  }
  return false
}

function computeBackoffMs(
  attempt: number,
  minMs: number,
  maxMs: number,
  jitterRatio: number,
): number {
  const safeMin = Math.max(0, minMs)
  const safeMax = Math.max(safeMin, maxMs)
  const exp = Math.min(safeMax, safeMin * 2 ** Math.max(0, Math.min(attempt - 1, 10)))
  if (jitterRatio <= 0 || exp <= 0) {
    return Math.round(exp)
  }
  const jitter = exp * jitterRatio * (Math.random() * 2 - 1)
  return Math.max(0, Math.min(safeMax, Math.round(exp + jitter)))
}

export async function subscribeSep3415Events(
  options: SubscribeEventsOptions,
): Promise<SubscribeEventsResult> {
  const seenEventIds = new Set<string>()
  let cursor: string | null = options.cursor ?? null
  let deliveredCount = 0
  let lastMode: 'stream' | 'poll' = 'stream'
  let hasOpenedStreamOnce = false

  const readTimeoutMs =
    options.readTimeoutMs ??
    Math.max(DEFAULT_MIN_READ_TIMEOUT_MS, (options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS) * 3)
  const reconnectMinMs = options.reconnectMinMs ?? DEFAULT_RECONNECT_MIN_MS
  const reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS
  const reconnectJitterRatio = options.reconnectJitterRatio ?? DEFAULT_RECONNECT_JITTER_RATIO
  const maxConsecutiveStreamFailures = Math.max(
    1,
    options.maxConsecutiveStreamFailures ?? DEFAULT_MAX_CONSECUTIVE_STREAM_FAILURES,
  )
  const streamUpgradeIntervalMs =
    options.streamUpgradeIntervalMs ?? DEFAULT_STREAM_UPGRADE_INTERVAL_MS

  const reportError = async (err: unknown) => {
    if (options.signal?.aborted || !options.onError) {
      return
    }
    const error = err instanceof Error ? err : new Error(String(err))
    try {
      await options.onError(error)
    } catch {
      // Never let onError handler crash the event loop
    }
  }

  const notifyStateChange = async (info: SubscribeStateChangeInfo) => {
    if (options.signal?.aborted && info.state !== 'revoked') {
      return
    }
    if (!options.onStateChange) {
      return
    }
    try {
      await options.onStateChange(info)
    } catch (err) {
      await reportError(err)
    }
  }

  const notifyOpen = async (mode: 'stream' | 'poll') => {
    if (options.signal?.aborted) {
      return
    }
    lastMode = mode
    if (options.onOpen) {
      try {
        await options.onOpen({ mode, cursor })
      } catch (err) {
        await reportError(err)
      }
    }
    await notifyStateChange({ state: mode, cursor })
  }

  const triggerResync = async (reason: 'invalid_cursor' | 'reconnected') => {
    if (options.signal?.aborted) {
      return
    }
    const cb =
      options.onResync ?? (reason === 'invalid_cursor' ? options.onFallbackTick : undefined)
    if (!cb) {
      return
    }
    try {
      await cb(reason)
    } catch (err) {
      await reportError(err)
    }
  }

  const deliver = async (ev: WorkspaceEvent) => {
    if (seenEventIds.has(ev.eventId)) {
      return
    }
    seenEventIds.add(ev.eventId)
    if (seenEventIds.size > MAX_SEEN_EVENT_IDS) {
      const oldest = seenEventIds.values().next().value
      if (oldest !== undefined) {
        seenEventIds.delete(oldest)
      }
    }
    if (ev.cursor) {
      cursor = ev.cursor
    }
    deliveredCount += 1
    try {
      await options.onEvent(ev)
    } catch (err) {
      await reportError(err)
    }
  }

  const handleRevoked = async (
    mode: 'stream' | 'poll',
    reason: string,
  ): Promise<SubscribeEventsResult> => {
    await notifyStateChange({ state: 'revoked', cursor, reason })
    if (options.onRevoked) {
      try {
        await options.onRevoked(reason)
      } catch {
        // Ignore onRevoked errors on terminal revocation
      }
    }
    return {
      mode,
      cursor,
      deliveredCount,
      revoked: true,
    }
  }

  if (options.signal?.aborted) {
    return {
      mode: 'stream',
      cursor,
      deliveredCount: 0,
      revoked: false,
    }
  }

  let streamPermanentlyUnsupported = false
  let consecutiveStreamFailures = 0
  let streamReconnectAttempt = 0

  while (!options.signal?.aborted) {
    // Phase 1: Try SEP-3415 SSE events/stream unless permanently unsupported
    if (!streamPermanentlyUnsupported) {
      const attemptStartedAt = Date.now()
      const deliveredBeforeAttempt = deliveredCount
      let openedThisAttempt = false

      try {
        const streamResult = await runSseStream(options, {
          readTimeoutMs,
          getCursor: () => cursor,
          setCursor: (next) => {
            cursor = next
          },
          onStreamOpen: async () => {
            const isReconnect = hasOpenedStreamOnce
            hasOpenedStreamOnce = true
            openedThisAttempt = true
            consecutiveStreamFailures = 0
            await notifyOpen('stream')
            if (isReconnect) {
              await triggerResync('reconnected')
            }
          },
          deliver,
        })

        if (options.signal?.aborted) {
          return {
            mode: 'stream',
            cursor,
            deliveredCount,
            revoked: false,
          }
        }

        if (streamResult.revoked) {
          return await handleRevoked('stream', streamResult.closedReason ?? 'access_revoked')
        }

        // Clean EOF or non-revoked event: close -> reconnect with saved cursor!
        const stayedOpenMs = Date.now() - attemptStartedAt
        if (
          openedThisAttempt &&
          (deliveredCount > deliveredBeforeAttempt || stayedOpenMs >= reconnectMinMs)
        ) {
          streamReconnectAttempt = 1
        } else {
          streamReconnectAttempt += 1
        }

        const retryInMs = computeBackoffMs(
          streamReconnectAttempt,
          reconnectMinMs,
          reconnectMaxMs,
          reconnectJitterRatio,
        )
        await notifyStateChange({
          state: 'reconnecting',
          cursor,
          attempt: streamReconnectAttempt,
          retryInMs,
          reason: streamResult.closedReason ?? 'eof',
        })
        await sleepWithSignal(retryInMs, options.signal)
        continue
      } catch (err) {
        if (err instanceof AccessRevokedError) {
          return await handleRevoked('stream', err.reason)
        }
        if (options.signal?.aborted) {
          return {
            mode: 'stream',
            cursor,
            deliveredCount,
            revoked: false,
          }
        }
        if (
          isSep3415InvalidCursorError(err) ||
          (err instanceof McpRpcError && err.code === -32_602 && cursor !== null)
        ) {
          cursor = null
          consecutiveStreamFailures = 0
          streamReconnectAttempt = 0
          await reportError(err)
          await notifyStateChange({
            state: 'reconnecting',
            cursor: null,
            attempt: 1,
            retryInMs: 0,
            reason: 'invalid_cursor',
          })
          await triggerResync('invalid_cursor')
          continue
        }
        if (err instanceof StreamUnsupportedError || isSep3415UnsupportedError(err)) {
          streamPermanentlyUnsupported = true
          await reportError(err)
          // Fall through immediately to events/poll
        } else {
          consecutiveStreamFailures += 1
          streamReconnectAttempt += 1
          await reportError(err)

          if (consecutiveStreamFailures < maxConsecutiveStreamFailures) {
            const retryInMs = computeBackoffMs(
              streamReconnectAttempt,
              reconnectMinMs,
              reconnectMaxMs,
              reconnectJitterRatio,
            )
            await notifyStateChange({
              state: 'reconnecting',
              cursor,
              attempt: streamReconnectAttempt,
              retryInMs,
              reason: err instanceof Error ? err.message : String(err),
            })
            await sleepWithSignal(retryInMs, options.signal)
            continue
          }
          // Repeated stream failures -> fall back to events/poll and periodically try upgrading back
        }
      }
    }

    // Phase 2: Resilient events/poll fallback
    const pollResult = await runPollLoop(options, {
      getCursor: () => cursor,
      setCursor: (next) => {
        cursor = next
      },
      canUpgradeToStream: !streamPermanentlyUnsupported,
      streamUpgradeIntervalMs,
      reconnectMinMs,
      reconnectMaxMs,
      reconnectJitterRatio,
      notifyOpen: () => notifyOpen('poll'),
      notifyStateChange,
      triggerResync,
      deliver,
      reportError,
    })

    if (pollResult.revoked) {
      return await handleRevoked('poll', pollResult.revokedReason ?? 'forbidden')
    }

    if (pollResult.upgradeToStream && !options.signal?.aborted) {
      consecutiveStreamFailures = 0
      streamReconnectAttempt = 0
      continue
    }

    return {
      mode: 'poll',
      cursor,
      deliveredCount,
      revoked: false,
      ...(pollResult.unsupported ? { unsupported: true } : {}),
    }
  }

  return {
    mode: lastMode,
    cursor,
    deliveredCount,
    revoked: false,
  }
}

interface PollLoopCallbacks {
  getCursor: () => string | null
  setCursor: (cursor: string | null) => void
  canUpgradeToStream: boolean
  streamUpgradeIntervalMs: number
  reconnectMinMs: number
  reconnectMaxMs: number
  reconnectJitterRatio: number
  notifyOpen: () => Promise<void>
  notifyStateChange: (info: SubscribeStateChangeInfo) => Promise<void>
  triggerResync: (reason: 'invalid_cursor' | 'reconnected') => Promise<void>
  deliver: (event: WorkspaceEvent) => Promise<void>
  reportError: (err: unknown) => Promise<void>
}

interface PollLoopResult {
  revoked: boolean
  revokedReason?: string
  unsupported?: boolean
  upgradeToStream?: boolean
}

async function runPollLoop(
  options: SubscribeEventsOptions,
  callbacks: PollLoopCallbacks,
): Promise<PollLoopResult> {
  await callbacks.notifyOpen()

  const maxPolls = options.maxFallbackPolls ?? Number.POSITIVE_INFINITY
  const enteredPollAt = Date.now()
  let eventsUnsupported = false
  let completedPolls = 0
  let pollErrorAttempt = 0
  let pollInErrorState = false

  while (completedPolls < maxPolls && !options.signal?.aborted) {
    if (
      callbacks.canUpgradeToStream &&
      !eventsUnsupported &&
      completedPolls > 0 &&
      Date.now() - enteredPollAt >= callbacks.streamUpgradeIntervalMs
    ) {
      return { revoked: false, upgradeToStream: true }
    }

    if (eventsUnsupported) {
      if (options.onFallbackTick) {
        try {
          await options.onFallbackTick()
        } catch (err) {
          await callbacks.reportError(err)
        }
      }
      completedPolls += 1
      if (completedPolls >= maxPolls) {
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
        cursor: callbacks.getCursor(),
        ...(options.signal ? { signal: options.signal } : {}),
      })
    } catch (err) {
      if (options.signal?.aborted) {
        break
      }
      if (isSep3415ForbiddenError(err)) {
        const reason =
          err instanceof Error && err.message === 'MCP HTTP 401' ? 'http_401' : 'forbidden'
        return { revoked: true, revokedReason: reason }
      }
      if (isSep3415UnsupportedError(err)) {
        eventsUnsupported = true
        await callbacks.reportError(err)
        if (!options.onFallbackTick) {
          return { revoked: false, unsupported: true }
        }
        try {
          await options.onFallbackTick()
        } catch (tickErr) {
          await callbacks.reportError(tickErr)
        }
        completedPolls += 1
        if (completedPolls >= maxPolls) {
          break
        }
        await sleepWithSignal(options.fallbackPollMs ?? 5_000, options.signal)
        continue
      }
      if (
        isSep3415InvalidCursorError(err) ||
        (err instanceof McpRpcError && err.code === -32_602 && callbacks.getCursor() !== null)
      ) {
        callbacks.setCursor(null)
        pollErrorAttempt = 0
        await callbacks.reportError(err)
        await callbacks.triggerResync('invalid_cursor')
        continue
      }

      // Transient poll error: backoff and retry without exiting permanently
      pollErrorAttempt += 1
      pollInErrorState = true
      await callbacks.reportError(err)
      const retryInMs = computeBackoffMs(
        pollErrorAttempt,
        callbacks.reconnectMinMs,
        callbacks.reconnectMaxMs,
        callbacks.reconnectJitterRatio,
      )
      await callbacks.notifyStateChange({
        state: 'reconnecting',
        cursor: callbacks.getCursor(),
        attempt: pollErrorAttempt,
        retryInMs,
        reason: err instanceof Error ? err.message : String(err),
      })
      await sleepWithSignal(retryInMs, options.signal)
      continue
    }

    if (pollInErrorState) {
      pollInErrorState = false
      pollErrorAttempt = 0
      await callbacks.notifyOpen()
      await callbacks.triggerResync('reconnected')
    } else {
      pollErrorAttempt = 0
    }

    if (pollRes.cursor !== undefined && pollRes.cursor !== null) {
      callbacks.setCursor(pollRes.cursor)
    }

    for (const ev of pollRes.events) {
      await callbacks.deliver(ev)
    }

    completedPolls += 1
    if (completedPolls >= maxPolls) {
      break
    }

    if (!pollRes.hasMore) {
      const waitMs = options.fallbackPollMs ?? pollRes.nextPollMs ?? 2_000
      await sleepWithSignal(waitMs, options.signal)
    }
  }

  return {
    revoked: false,
    ...(eventsUnsupported ? { unsupported: true } : {}),
  }
}

interface StreamCallbacks {
  readTimeoutMs: number
  getCursor: () => string | null
  setCursor: (cursor: string | null) => void
  onStreamOpen: () => Promise<void>
  deliver: (event: WorkspaceEvent) => Promise<void>
}

async function runSseStream(
  options: SubscribeEventsOptions,
  callbacks: StreamCallbacks,
): Promise<{ revoked: boolean; closedReason?: string }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
  }
  if (options.token) {
    headers['authorization'] = `Bearer ${options.token}`
  }

  const attemptController = new AbortController()
  const onParentAbort = () => {
    attemptController.abort()
  }
  if (options.signal) {
    if (options.signal.aborted) {
      attemptController.abort()
    } else {
      options.signal.addEventListener('abort', onParentAbort, { once: true })
    }
  }

  let connectTimer: ReturnType<typeof setTimeout> | undefined
  let connectTimedOut = false

  try {
    let response: Response
    try {
      if (callbacks.readTimeoutMs > 0 && Number.isFinite(callbacks.readTimeoutMs)) {
        connectTimer = setTimeout(() => {
          connectTimedOut = true
          attemptController.abort()
        }, callbacks.readTimeoutMs)
      }

      response = await fetch(options.endpoint, {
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
            ...(options.presence !== undefined ? { presence: options.presence } : {}),
            ...(options.workerId !== undefined ? { worker_id: options.workerId } : {}),
            ...(options.roles && options.roles.length > 0 ? { roles: [...options.roles] } : {}),
          },
        }),
        signal: attemptController.signal,
      })
    } catch (err) {
      if (connectTimedOut && !options.signal?.aborted) {
        throw new StreamTimeoutError(callbacks.readTimeoutMs)
      }
      throw err
    } finally {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer)
        connectTimer = undefined
      }
    }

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
      if (
        response.status === 405 ||
        response.status === 501 ||
        (response.ok && !contentType.includes('text/event-stream'))
      ) {
        throw new StreamUnsupportedError(
          `events/stream unsupported (HTTP ${String(response.status)})`,
        )
      }
      throw new Error(`events/stream unavailable (HTTP ${String(response.status)})`)
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    try {
      for (;;) {
        const { value, done } = await readChunkWithTimeout(
          reader,
          callbacks.readTimeoutMs,
          attemptController,
          options.signal,
        )
        if (done) {
          break
        }
        // Any bytes received (including `: heartbeat` comment frames) reset the watchdog
        // because each loop iteration arms a fresh readChunkWithTimeout timer.
        buffer += decoder.decode(value, { stream: true })
        const parsed = parseSseBuffer(buffer)
        buffer = parsed.rest

        for (const frame of parsed.frames) {
          if (frame.event === 'open') {
            const openPayload = frame.data
              ? StreamOpenSchema.safeParse(JSON.parse(frame.data))
              : null
            if (openPayload?.success && openPayload.data.cursor !== undefined) {
              callbacks.setCursor(openPayload.data.cursor)
            }
            await callbacks.onStreamOpen()
            continue
          }

          if (frame.event === 'close') {
            const closeData = frame.data
              ? StreamCloseSchema.safeParse(JSON.parse(frame.data))
              : null
            const reason = closeData?.success
              ? (closeData.data.reason ?? 'access_revoked')
              : 'closed'
            if (reason === 'access_revoked') {
              throw new AccessRevokedError(reason)
            }
            if (reason === 'invalid_cursor') {
              throw new InvalidCursorError(reason)
            }
            return { revoked: false, closedReason: reason }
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

    return { revoked: false, closedReason: 'eof' }
  } finally {
    options.signal?.removeEventListener('abort', onParentAbort)
  }
}

async function readChunkWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
  attemptController: AbortController,
  parentSignal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (timeoutMs <= 0 || !Number.isFinite(timeoutMs)) {
    return await reader.read()
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      reject(new StreamTimeoutError(timeoutMs))
      attemptController.abort()
      void reader.cancel().catch(() => {})
    }, timeoutMs)
  })

  try {
    const result = await Promise.race([reader.read(), timeoutPromise])
    if (timedOut && !parentSignal?.aborted) {
      throw new StreamTimeoutError(timeoutMs)
    }
    return result
  } catch (err) {
    if (timedOut && !parentSignal?.aborted) {
      throw new StreamTimeoutError(timeoutMs)
    }
    throw err
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve()
  }
  return new Promise((resolveSleep) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolveSleep()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolveSleep()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
