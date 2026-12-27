import { z } from 'zod'

export const LISTENER_SOURCES = ['tui', 'skill', 'stream'] as const
export type BoardListenerSource = (typeof LISTENER_SOURCES)[number]

export const LISTENER_MODES = ['live', 'poll'] as const
export type BoardListenerMode = (typeof LISTENER_MODES)[number]

export const MIN_LISTENER_TTL_SECONDS = 30
export const MAX_LISTENER_TTL_SECONDS = 4_200
export const DEFAULT_LISTENER_TTL_SECONDS = 120
export const DEFAULT_LISTENER_HEARTBEAT_INTERVAL_MS = 45_000

export const BoardListenerSchema = z.object({
  worker_id: z.string(),
  source: z.enum(LISTENER_SOURCES),
  mode: z.enum(LISTENER_MODES),
  roles: z.array(z.string()),
  poll_interval_seconds: z.number().int().min(1).max(MAX_LISTENER_TTL_SECONDS).nullable(),
  account_id: z.string(),
  owner_handle: z.string().nullable(),
  last_seen_at: z.string(),
  expires_at: z.string(),
})

export type BoardListener = z.infer<typeof BoardListenerSchema>

export const BoardListenerHeartbeatResponseSchema = BoardListenerSchema.extend({
  board_id: z.string(),
})

export type BoardListenerHeartbeatResponse = z.infer<typeof BoardListenerHeartbeatResponseSchema>

export const ListBoardListenersResponseSchema = z.object({
  board_id: z.string(),
  as_of: z.string(),
  role_counts: z.record(z.string(), z.number().int().nonnegative()),
  listeners: z.array(BoardListenerSchema),
})

export type ListBoardListenersResponse = z.infer<typeof ListBoardListenersResponseSchema>

export const StopBoardListenerResponseSchema = z.object({
  board_id: z.string(),
  worker_id: z.string(),
  stopped: z.boolean(),
})

export type StopBoardListenerResponse = z.infer<typeof StopBoardListenerResponseSchema>

export interface HeartbeatBoardListenersInput {
  worker_id: string
  roles: string[]
  source?: BoardListenerSource
  mode?: BoardListenerMode
  poll_interval_seconds?: number | null
  ttl_seconds?: number
}

export function isBoardListenerExpired(
  listener: Pick<BoardListener, 'expires_at'>,
  nowMs = Date.now(),
): boolean {
  const expiresMs = Date.parse(listener.expires_at)
  if (Number.isNaN(expiresMs)) {
    return true
  }
  return expiresMs <= nowMs
}

export function pruneExpiredBoardListeners<T extends Pick<BoardListener, 'expires_at'>>(
  listeners: readonly T[],
  nowMs = Date.now(),
): T[] {
  return listeners.filter((listener) => !isBoardListenerExpired(listener, nowMs))
}

export function computeBoardListenerRoleCounts(
  boardRoles: readonly string[],
  listeners: readonly Pick<BoardListener, 'roles' | 'expires_at'>[],
  nowMs = Date.now(),
): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const role of boardRoles) {
    counts[role] = 0
  }
  for (const listener of pruneExpiredBoardListeners(listeners, nowMs)) {
    const uniqueRoles = new Set(listener.roles)
    for (const role of uniqueRoles) {
      if (role in counts) {
        counts[role] = (counts[role] ?? 0) + 1
      }
    }
  }
  return counts
}

export function getNextListenerExpiryMs(
  listeners: readonly Pick<BoardListener, 'expires_at'>[],
  nowMs = Date.now(),
): number | null {
  let earliestMs: number | null = null
  for (const listener of listeners) {
    const expiresMs = Date.parse(listener.expires_at)
    if (Number.isNaN(expiresMs) || expiresMs <= nowMs) {
      continue
    }
    const delta = expiresMs - nowMs
    if (earliestMs === null || delta < earliestMs) {
      earliestMs = delta
    }
  }
  return earliestMs
}
