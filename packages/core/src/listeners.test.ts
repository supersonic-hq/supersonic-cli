import { describe, expect, it } from 'vitest'
import {
  BoardListenerHeartbeatResponseSchema,
  BoardListenerSchema,
  DEFAULT_LISTENER_HEARTBEAT_INTERVAL_MS,
  DEFAULT_LISTENER_TTL_SECONDS,
  ListBoardListenersResponseSchema,
  MAX_LISTENER_TTL_SECONDS,
  MIN_LISTENER_TTL_SECONDS,
  StopBoardListenerResponseSchema,
  computeBoardListenerRoleCounts,
  getNextListenerExpiryMs,
  isBoardListenerExpired,
  pruneExpiredBoardListeners,
  type BoardListener,
} from './listeners'

function makeListener(overrides: Partial<BoardListener> = {}): BoardListener {
  return {
    worker_id: 'tui:w-1',
    source: 'tui',
    mode: 'live',
    roles: ['developer'],
    poll_interval_seconds: null,
    account_id: 'acc-1',
    owner_handle: 'victor',
    last_seen_at: '2026-12-27T16:00:00.000Z',
    expires_at: '2026-12-27T16:02:00.000Z',
    ...overrides,
  }
}

describe('listeners schemas and expiry helpers', () => {
  it('validates REST v1 listener payloads and exposes TTL constants', () => {
    expect(MIN_LISTENER_TTL_SECONDS).toBe(30)
    expect(MAX_LISTENER_TTL_SECONDS).toBe(4200)
    expect(DEFAULT_LISTENER_TTL_SECONDS).toBe(120)
    expect(DEFAULT_LISTENER_HEARTBEAT_INTERVAL_MS).toBe(45_000)

    const listener = makeListener({
      source: 'skill',
      mode: 'poll',
      poll_interval_seconds: 300,
    })
    expect(BoardListenerSchema.parse(listener)).toEqual(listener)

    const hb = BoardListenerHeartbeatResponseSchema.parse({
      board_id: 'b-1',
      ...listener,
    })
    expect(hb.board_id).toBe('b-1')

    const list = ListBoardListenersResponseSchema.parse({
      board_id: 'b-1',
      as_of: '2026-12-27T16:00:05.000Z',
      role_counts: { developer: 1, reviewer: 0 },
      listeners: [listener],
    })
    expect(list.listeners).toHaveLength(1)

    const stop = StopBoardListenerResponseSchema.parse({
      board_id: 'b-1',
      worker_id: 'tui:w-1',
      stopped: true,
    })
    expect(stop.stopped).toBe(true)
  })

  it('prunes expired listeners locally, computes per-role counts, and finds next expiry', () => {
    const nowMs = Date.parse('2026-12-27T16:01:00.000Z')
    const activeDev = makeListener({
      worker_id: 'tui:w-1',
      roles: ['developer', 'reviewer'],
      expires_at: '2026-12-27T16:02:00.000Z',
    })
    const activeSkill = makeListener({
      worker_id: 'skill:w-2',
      source: 'skill',
      roles: ['developer', 'unknown_role'],
      expires_at: '2026-12-27T16:01:30.000Z',
    })
    const expiredAtBoundary = makeListener({
      worker_id: 'stream:w-3',
      source: 'stream',
      roles: ['reviewer'],
      expires_at: '2026-12-27T16:01:00.000Z',
    })
    const invalidExpiry = makeListener({
      worker_id: 'stream:w-4',
      expires_at: 'not-a-date',
    })

    expect(isBoardListenerExpired(activeDev, nowMs)).toBe(false)
    expect(isBoardListenerExpired(expiredAtBoundary, nowMs)).toBe(true)
    expect(isBoardListenerExpired(invalidExpiry, nowMs)).toBe(true)

    const pruned = pruneExpiredBoardListeners(
      [activeDev, activeSkill, expiredAtBoundary, invalidExpiry],
      nowMs,
    )
    expect(pruned.map((l) => l.worker_id)).toEqual(['tui:w-1', 'skill:w-2'])

    const counts = computeBoardListenerRoleCounts(
      ['developer', 'reviewer', 'qa'],
      [activeDev, activeSkill, expiredAtBoundary],
      nowMs,
    )
    expect(counts).toEqual({ developer: 2, reviewer: 1, qa: 0 })

    expect(
      getNextListenerExpiryMs([activeDev, activeSkill, expiredAtBoundary, invalidExpiry], nowMs),
    ).toBe(30_000)
    expect(getNextListenerExpiryMs([expiredAtBoundary, invalidExpiry], nowMs)).toBeNull()
  })
})
