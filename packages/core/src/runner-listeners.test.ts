import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { SupersonicRestClient } from './rest-client'
import { RunnerListenerPresenceManager } from './runner-listeners'
import { FakeBoard, FakeProject } from './testing/fake-board'
import { createGate, createTestServer, waitFor } from './testing/msw'

const HeartbeatBodySchema = z.object({
  worker_id: z.string(),
  roles: z.array(z.string()),
})

const SERVER_URL = 'https://runner-listeners.supersonic.test'
const MCP_ENDPOINT = `${SERVER_URL}/mcp`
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
    const boardA = new FakeBoard({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boardId: BOARD_A,
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer', 'reviewer'],
    })
    const boardB = new FakeBoard({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boardId: BOARD_B,
      boardName: 'Content',
      boardKey: 'CNT',
      roles: ['writer'],
    })
    const project = new FakeProject({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boards: [boardA, boardB],
    })
    server.use(...project.createHandlers())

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
    expect(boardA.listenerHeartbeats).toHaveLength(1)
    expect(boardB.listenerHeartbeats).toHaveLength(1)
    expect(boardA.listenerHeartbeats[0]).toEqual({
      worker_id: 'tui:test-worker-1',
      source: 'tui',
      mode: 'live',
      roles: ['developer', 'reviewer'],
      poll_interval_seconds: null,
      ttl_seconds: 120,
    })
    expect(boardA.listListeners().role_counts).toEqual({ developer: 1, reviewer: 1 })
    expect(boardB.listListeners().role_counts).toEqual({ writer: 1 })
    expect(changeNotifications).toBe(1)

    // Wait deterministically for at least one periodic renewal on both boards
    await waitFor(
      () => boardA.listenerHeartbeats.length >= 2 && boardB.listenerHeartbeats.length >= 2,
    )
    expect(boardA.listListeners().listeners).toHaveLength(1)
    expect(boardB.listListeners().listeners).toHaveLength(1)

    // Pause all roles on BOARD_B -> immediately deregisters BOARD_B while keeping BOARD_A
    activeRoles = new Map<string, string[]>([
      [BOARD_A, ['reviewer']],
      [BOARD_B, []],
    ])
    await manager.syncNow()
    expect(boardB.listenerStops).toEqual(['tui:test-worker-1'])
    expect(boardB.listListeners().listeners).toHaveLength(0)
    expect(boardA.listListeners().listeners[0]?.roles).toEqual(['reviewer'])

    // Clean shutdown deregisters remaining active board (BOARD_A)
    await manager.stopAll()
    expect(boardA.listenerStops).toEqual(['tui:test-worker-1'])
    expect(boardA.listListeners().listeners).toHaveLength(0)
  })

  it('automatically refreshes when a circuit breaker backoff expires before the next heartbeat interval', async () => {
    const boardA = new FakeBoard({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boardId: BOARD_A,
      roles: ['developer', 'reviewer'],
    })
    server.use(...boardA.createHandlers())

    let backoffActive = true
    const client = new SupersonicRestClient({ serverUrl: SERVER_URL, token: 'tok' })
    const manager = new RunnerListenerPresenceManager({
      client,
      projectId: PROJECT_ID,
      workerId: 'tui:cb-worker',
      heartbeatIntervalMs: 30_000,
      getActiveRolesByBoard: () => {
        if (backoffActive) {
          return {
            rolesByBoard: new Map([[BOARD_A, ['reviewer']]]),
            nextBackoffExpiryMs: 30,
          }
        }
        return {
          rolesByBoard: new Map([[BOARD_A, ['developer', 'reviewer']]]),
          nextBackoffExpiryMs: null,
        }
      },
    })

    await manager.start()
    expect(boardA.listListeners().listeners[0]?.roles).toEqual(['reviewer'])

    // Release backoff; the scheduled backoff timer re-syncs without waiting for the 30s interval
    backoffActive = false
    await waitFor(
      () => boardA.listListeners().listeners[0]?.roles.join(',') === 'developer,reviewer',
    )

    await manager.stopAll()
    expect(boardA.listListeners().listeners).toHaveLength(0)
  })

  it('sends DELETE for attemptedBoards whose earlier heartbeat failed client-side when all roles pause', async () => {
    const boardA = new FakeBoard({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boardId: BOARD_A,
      roles: ['developer'],
    })
    const logs: string[] = []
    let failHeartbeat = true

    server.use(
      http.post(
        `${SERVER_URL}/api/v1/projects/${PROJECT_ID}/boards/${BOARD_A}/listeners/heartbeat`,
        async ({ request }) => {
          const body = HeartbeatBodySchema.parse(await request.json())
          if (failHeartbeat) {
            // Simulate server committing the heartbeat while client sees a 500/timeout
            boardA.heartbeatListener({
              worker_id: body.worker_id,
              source: 'tui',
              mode: 'live',
              roles: body.roles,
              ttl_seconds: 120,
            })
            return HttpResponse.json({ error: 'gateway_timeout' }, { status: 504 })
          }
          return HttpResponse.json(
            boardA.heartbeatListener({
              worker_id: body.worker_id,
              source: 'tui',
              mode: 'live',
              roles: body.roles,
              ttl_seconds: 120,
            }),
          )
        },
      ),
      ...boardA.createHandlers(),
    )

    let activeRoles = new Map<string, string[]>([[BOARD_A, ['developer']]])
    const client = new SupersonicRestClient({ serverUrl: SERVER_URL, token: 'tok' })
    const manager = new RunnerListenerPresenceManager({
      client,
      projectId: PROJECT_ID,
      workerId: 'tui:attempted-worker',
      heartbeatIntervalMs: 30_000,
      getActiveRolesByBoard: () => ({ rolesByBoard: activeRoles, nextBackoffExpiryMs: null }),
      onLog: (msg) => logs.push(msg),
    })

    await manager.start()
    expect(logs.some((l) => l.includes('Listener heartbeat failed'))).toBe(true)
    expect(boardA.listListeners().listeners).toHaveLength(1)

    // Pausing all roles must still send DELETE because BOARD_A is tracked in attemptedBoards
    activeRoles = new Map<string, string[]>([[BOARD_A, []]])
    await manager.syncNow()
    expect(boardA.listenerStops).toEqual(['tui:attempted-worker'])
    expect(boardA.listListeners().listeners).toHaveLength(0)

    // Recovery after heartbeat error succeeds
    failHeartbeat = false
    activeRoles = new Map<string, string[]>([[BOARD_A, ['developer']]])
    await manager.syncNow()
    expect(boardA.listListeners().listeners).toHaveLength(1)

    await manager.stopAll()
  })

  it('aborts in-flight heartbeats cleanly on pauseTimers, logs non-abort stop errors, and bounds stopAll with stopTimeoutMs', async () => {
    const boardA = new FakeBoard({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boardId: BOARD_A,
      roles: ['developer'],
    })
    const logs: string[] = []
    const blockedHeartbeatGate = createGate()
    const heartbeatStartedGate = createGate()
    let blockNextHeartbeat = true
    let hangDelete = false
    let deleteAborted = false

    server.use(
      http.post(
        `${SERVER_URL}/api/v1/projects/${PROJECT_ID}/boards/${BOARD_A}/listeners/heartbeat`,
        async ({ request }) => {
          if (blockNextHeartbeat) {
            blockNextHeartbeat = false
            heartbeatStartedGate.resolve()
            request.signal.addEventListener('abort', () => blockedHeartbeatGate.resolve(), {
              once: true,
            })
            await blockedHeartbeatGate.promise
            return HttpResponse.json({ error: 'aborted' }, { status: 499 })
          }
          const body = HeartbeatBodySchema.parse(await request.json())
          return HttpResponse.json(
            boardA.heartbeatListener({
              worker_id: body.worker_id,
              source: 'tui',
              mode: 'live',
              roles: body.roles,
              ttl_seconds: 120,
            }),
          )
        },
      ),
      http.delete(
        `${SERVER_URL}/api/v1/projects/${PROJECT_ID}/boards/${BOARD_A}/listeners/:workerId`,
        async ({ request }) => {
          if (hangDelete) {
            await new Promise<void>((resolve) => {
              request.signal.addEventListener(
                'abort',
                () => {
                  deleteAborted = true
                  resolve()
                },
                { once: true },
              )
            })
            return HttpResponse.json({ error: 'aborted' }, { status: 499 })
          }
          return HttpResponse.json({ error: 'server_error' }, { status: 500 })
        },
      ),
    )

    let activeRoles = new Map<string, string[]>([[BOARD_A, ['developer']]])
    const client = new SupersonicRestClient({ serverUrl: SERVER_URL, token: 'tok' })
    const manager = new RunnerListenerPresenceManager({
      client,
      projectId: PROJECT_ID,
      workerId: 'tui:timeout-worker',
      heartbeatIntervalMs: 30_000,
      stopTimeoutMs: 100,
      getActiveRolesByBoard: () => ({ rolesByBoard: activeRoles, nextBackoffExpiryMs: null }),
      onLog: (msg) => logs.push(msg),
    })

    // 1. pauseTimers aborts an in-flight heartbeat without logging a spurious error
    const firstStart = manager.start()
    await heartbeatStartedGate.promise
    manager.pauseTimers()
    blockedHeartbeatGate.resolve()
    await firstStart
    expect(logs).toEqual([])

    // 2. Restart cleanly, then verify non-abort DELETE 500 logs via onLog
    await manager.stopAll()
    logs.length = 0
    await manager.start()
    activeRoles = new Map<string, string[]>([[BOARD_A, []]])
    await manager.syncNow()
    expect(logs.some((l) => l.includes('Listener stop failed'))).toBe(true)

    // 3. Verify stopAll enforces stopTimeoutMs on a hanging DELETE
    activeRoles = new Map<string, string[]>([[BOARD_A, ['developer']]])
    await manager.syncNow()
    logs.length = 0
    hangDelete = true

    const startedAt = Date.now()
    await manager.stopAll()
    expect(deleteAborted).toBe(true)
    expect(Date.now() - startedAt).toBeLessThan(2_000)
    expect(logs).toEqual([])
  })

  it('retains attemptedBoards and completes shutdown DELETE when stopAll aborts an in-flight pause-all DELETE', async () => {
    const boardA = new FakeBoard({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boardId: BOARD_A,
      roles: ['developer'],
    })
    const logs: string[] = []
    const firstDeleteEntered = createGate()
    let deleteAttempts = 0
    let firstDeleteAborted = false

    server.use(
      http.delete(
        `${SERVER_URL}/api/v1/projects/${PROJECT_ID}/boards/${BOARD_A}/listeners/:workerId`,
        async ({ params, request }) => {
          deleteAttempts += 1
          if (deleteAttempts === 1) {
            firstDeleteEntered.resolve()
            await new Promise<void>((resolve) => {
              if (request.signal.aborted) {
                firstDeleteAborted = true
                resolve()
                return
              }
              request.signal.addEventListener(
                'abort',
                () => {
                  firstDeleteAborted = true
                  resolve()
                },
                { once: true },
              )
            })
            return HttpResponse.json({ error: 'aborted' }, { status: 499 })
          }
          return HttpResponse.json(boardA.stopListener(String(params['workerId'] ?? '')))
        },
      ),
      ...boardA.createHandlers(),
    )

    let activeRoles = new Map<string, string[]>([[BOARD_A, ['developer']]])
    const client = new SupersonicRestClient({ serverUrl: SERVER_URL, token: 'tok' })
    const manager = new RunnerListenerPresenceManager({
      client,
      projectId: PROJECT_ID,
      workerId: 'tui:abort-race-worker',
      heartbeatIntervalMs: 30_000,
      getActiveRolesByBoard: () => ({ rolesByBoard: activeRoles, nextBackoffExpiryMs: null }),
      onLog: (msg) => logs.push(msg),
    })

    await manager.start()
    expect(boardA.listListeners().listeners).toHaveLength(1)

    // Pause all roles -> starts in-flight DELETE, then immediately call stopAll() to abort it
    activeRoles = new Map<string, string[]>([[BOARD_A, []]])
    const pauseSync = manager.syncNow()
    await firstDeleteEntered.promise

    await manager.stopAll()
    await pauseSync

    expect(firstDeleteAborted).toBe(true)
    expect(deleteAttempts).toBe(2)
    expect(boardA.listenerStops).toEqual(['tui:abort-race-worker'])
    expect(boardA.listListeners().listeners).toHaveLength(0)
    expect(logs).toEqual([])
  })

  it('retries pause-all DELETE after transient 5xx failures but stops retrying on permanent 404', async () => {
    const boardA = new FakeBoard({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boardId: BOARD_A,
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer'],
    })
    const boardB = new FakeBoard({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boardId: BOARD_B,
      boardName: 'Content',
      boardKey: 'CNT',
      roles: ['writer'],
    })
    const project = new FakeProject({
      endpoint: MCP_ENDPOINT,
      projectId: PROJECT_ID,
      boards: [boardA, boardB],
    })

    const logs: string[] = []
    let boardADeleteCount = 0
    let boardBDeleteCount = 0

    server.use(
      http.delete(
        `${SERVER_URL}/api/v1/projects/${PROJECT_ID}/boards/${BOARD_A}/listeners/:workerId`,
        ({ params }) => {
          boardADeleteCount += 1
          if (boardADeleteCount === 1) {
            return HttpResponse.json({ error: 'service_unavailable' }, { status: 503 })
          }
          return HttpResponse.json(boardA.stopListener(String(params['workerId'] ?? '')))
        },
      ),
      http.delete(
        `${SERVER_URL}/api/v1/projects/${PROJECT_ID}/boards/${BOARD_B}/listeners/:workerId`,
        () => {
          boardBDeleteCount += 1
          return HttpResponse.json({ error: 'not_found' }, { status: 404 })
        },
      ),
      ...project.createHandlers(),
    )

    let activeRoles = new Map<string, string[]>([
      [BOARD_A, ['developer']],
      [BOARD_B, ['writer']],
    ])
    const client = new SupersonicRestClient({ serverUrl: SERVER_URL, token: 'tok' })
    const manager = new RunnerListenerPresenceManager({
      client,
      projectId: PROJECT_ID,
      workerId: 'tui:retry-worker',
      heartbeatIntervalMs: 30_000,
      getActiveRolesByBoard: () => ({ rolesByBoard: activeRoles, nextBackoffExpiryMs: null }),
      onLog: (msg) => logs.push(msg),
    })

    await manager.start()
    expect(boardA.listListeners().listeners).toHaveLength(1)
    expect(boardB.listListeners().listeners).toHaveLength(1)

    // Pause all roles on both boards: BOARD_A hits transient 503, BOARD_B hits permanent 404
    activeRoles = new Map<string, string[]>([
      [BOARD_A, []],
      [BOARD_B, []],
    ])
    await manager.syncNow()
    expect(boardADeleteCount).toBe(1)
    expect(boardBDeleteCount).toBe(1)
    expect(boardA.listListeners().listeners).toHaveLength(1)
    expect(logs.filter((l) => l.includes('Listener stop failed'))).toHaveLength(2)

    // Next sync retries BOARD_A (clearing it cleanly) but does not spin on permanently-404 BOARD_B
    await manager.syncNow()
    expect(boardADeleteCount).toBe(2)
    expect(boardBDeleteCount).toBe(1)
    expect(boardA.listenerStops).toEqual(['tui:retry-worker'])
    expect(boardA.listListeners().listeners).toHaveLength(0)

    // Shutdown does not resend DELETE for already-cleared boards
    await manager.stopAll()
    expect(boardADeleteCount).toBe(2)
    expect(boardBDeleteCount).toBe(1)
  })
})
