import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { SupersonicRestClient } from './rest-client'
import { RunnerListenerPresenceManager } from './runner-listeners'
import { createTestServer } from './testing/msw'

const SERVER_URL = 'https://runner-listeners.supersonic.test'
const PROJECT_ID = 'p-1'
const BOARD_A = 'b-1'
const BOARD_B = 'b-2'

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

describe('RunnerListenerPresenceManager', () => {
  it('emits startup heartbeat, renews periodically, stops when all roles pause, and deregisters cleanly on stopAll', async () => {
    const heartbeats: Array<{ boardId: string; body: Record<string, unknown> }> = []
    const stops: Array<{ boardId: string; workerId: string }> = []

    server.use(
      http.post(
        `${SERVER_URL}/api/v1/projects/:projectId/boards/:boardId/listeners/heartbeat`,
        async ({ params, request }) => {
          const body = z.record(z.string(), z.unknown()).parse(await request.json())
          const boardId = String(params['boardId'])
          heartbeats.push({ boardId, body })
          return HttpResponse.json({
            board_id: boardId,
            worker_id: String(body['worker_id']),
            source: typeof body['source'] === 'string' ? body['source'] : 'tui',
            mode: typeof body['mode'] === 'string' ? body['mode'] : 'live',
            roles: Array.isArray(body['roles']) ? body['roles'] : [],
            poll_interval_seconds: null,
            account_id: 'acc-1',
            owner_handle: 'victor',
            last_seen_at: '2026-12-27T16:00:00.000Z',
            expires_at: '2026-12-27T16:02:00.000Z',
          })
        },
      ),
      http.delete(
        `${SERVER_URL}/api/v1/projects/:projectId/boards/:boardId/listeners/:workerId`,
        ({ params }) => {
          const boardId = String(params['boardId'])
          const workerId = String(params['workerId'])
          stops.push({ boardId, workerId })
          return HttpResponse.json({ board_id: boardId, worker_id: workerId, stopped: true })
        },
      ),
    )

    let activeRoles = new Map<string, string[]>([
      [BOARD_A, ['developer', 'reviewer']],
      [BOARD_B, ['writer']],
    ])
    let changeNotifications = 0

    const client = new SupersonicRestClient({ serverUrl: SERVER_URL, token: 'tok' })
    const manager = new RunnerListenerPresenceManager({
      client,
      projectId: PROJECT_ID,
      workerId: 'tui:test-worker-1',
      heartbeatIntervalMs: 40,
      ttlSeconds: 120,
      getActiveRolesByBoard: () => ({ rolesByBoard: activeRoles, nextBackoffExpiryMs: null }),
      onListenersChanged: () => {
        changeNotifications += 1
      },
    })

    await manager.start()
    expect(heartbeats).toHaveLength(2)
    expect(heartbeats[0]).toEqual({
      boardId: BOARD_A,
      body: {
        worker_id: 'tui:test-worker-1',
        source: 'tui',
        mode: 'live',
        roles: ['developer', 'reviewer'],
        ttl_seconds: 120,
      },
    })
    expect(changeNotifications).toBe(1)

    // Wait for at least one periodic renewal
    await new Promise((r) => setTimeout(r, 60))
    expect(heartbeats.length).toBeGreaterThanOrEqual(4)

    // Pause all roles on BOARD_B -> should immediately deregister BOARD_B while keeping BOARD_A
    activeRoles = new Map<string, string[]>([
      [BOARD_A, ['reviewer']],
      [BOARD_B, []],
    ])
    await manager.syncNow()
    expect(stops).toEqual([{ boardId: BOARD_B, workerId: 'tui:test-worker-1' }])
    expect(heartbeats.at(-1)).toEqual({
      boardId: BOARD_A,
      body: {
        worker_id: 'tui:test-worker-1',
        source: 'tui',
        mode: 'live',
        roles: ['reviewer'],
        ttl_seconds: 120,
      },
    })

    // Clean shutdown deregisters remaining active board (BOARD_A)
    await manager.stopAll()
    expect(stops).toEqual([
      { boardId: BOARD_B, workerId: 'tui:test-worker-1' },
      { boardId: BOARD_A, workerId: 'tui:test-worker-1' },
    ])
  })

  it('automatically refreshes when a circuit breaker backoff expires before the next heartbeat interval', async () => {
    const heartbeats: Array<{ boardId: string; roles: string[] }> = []

    server.use(
      http.post(
        `${SERVER_URL}/api/v1/projects/:projectId/boards/:boardId/listeners/heartbeat`,
        async ({ params, request }) => {
          const body = z.record(z.string(), z.unknown()).parse(await request.json())
          const roles = Array.isArray(body['roles']) ? body['roles'].map(String) : []
          heartbeats.push({ boardId: String(params['boardId']), roles })
          return HttpResponse.json({
            board_id: String(params['boardId']),
            worker_id: String(body['worker_id']),
            source: 'tui',
            mode: 'live',
            roles,
            poll_interval_seconds: null,
            account_id: 'acc-1',
            owner_handle: 'victor',
            last_seen_at: '2026-12-27T16:00:00.000Z',
            expires_at: '2026-12-27T16:02:00.000Z',
          })
        },
      ),
      http.delete(
        `${SERVER_URL}/api/v1/projects/:projectId/boards/:boardId/listeners/:workerId`,
        ({ params }) =>
          HttpResponse.json({
            board_id: String(params['boardId']),
            worker_id: String(params['workerId']),
            stopped: true,
          }),
      ),
    )

    let backoffUntil = Date.now() + 45
    const client = new SupersonicRestClient({ serverUrl: SERVER_URL, token: 'tok' })
    const manager = new RunnerListenerPresenceManager({
      client,
      projectId: PROJECT_ID,
      workerId: 'tui:cb-worker',
      heartbeatIntervalMs: 10_000,
      getActiveRolesByBoard: () => {
        const remaining = backoffUntil - Date.now()
        if (remaining > 0) {
          return {
            rolesByBoard: new Map([[BOARD_A, ['reviewer']]]),
            nextBackoffExpiryMs: remaining,
          }
        }
        return {
          rolesByBoard: new Map([[BOARD_A, ['developer', 'reviewer']]]),
          nextBackoffExpiryMs: null,
        }
      },
    })

    await manager.start()
    expect(heartbeats).toEqual([{ boardId: BOARD_A, roles: ['reviewer'] }])

    await new Promise((r) => setTimeout(r, 85))
    expect(heartbeats.at(-1)).toEqual({ boardId: BOARD_A, roles: ['developer', 'reviewer'] })

    await manager.stopAll()
  })
})
