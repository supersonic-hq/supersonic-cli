import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { subscribeSep3415Events, type WorkspaceEvent } from '../events'
import { McpClient } from '../mcp-client'
import { FakeBoard, FakeProject } from './fake-board'
import { createTestServer, DEFAULT_MCP_ENDPOINT } from './msw'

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

describe('FakeBoard MSW harness', () => {
  it('models prerequisites, blockers, claimable_only filtering, lease lifecycle, cursors, and SSE emission', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-1',
          key: 'ENG-1',
          title: 'Prerequisite task',
          status: 'Ready',
          role: 'developer',
        },
        {
          id: 't-2',
          key: 'ENG-2',
          title: 'Dependent task',
          status: 'Ready',
          role: 'developer',
          prerequisites: ['t-1'],
        },
      ],
    })

    server.use(board.createHandler())
    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })

    // claimable_only returns only ENG-1 (ENG-2 is blocked by ENG-1)
    const claimableSnap = await client.listTasks('p-1', 'b-1', { claimableOnly: true })
    expect(claimableSnap.tasks.map((t) => t.key)).toEqual(['ENG-1'])
    expect(claimableSnap.tasks[0]?.claimable).toBe(true)

    const allSnap = await client.listTasks('p-1', 'b-1')
    expect(
      allSnap.tasks.map((t) => ({ key: t.key, claimable: t.claimable, blockers: t.blockers })),
    ).toEqual([
      { key: 'ENG-1', claimable: true, blockers: [] },
      { key: 'ENG-2', claimable: false, blockers: ['ENG-1'] },
    ])

    // Claiming blocked task returns task_blocked
    const blockedClaim = await client.claimTask('p-1', 'b-1', 't-2', 'run-blocked')
    expect(blockedClaim.outcome).toBe('task_blocked')

    // Subscribe to live SEP-3415 SSE stream
    const receivedEvents: WorkspaceEvent[] = []
    const controller = new AbortController()
    let resolveOpened!: () => void
    const opened = new Promise<void>((resolve) => {
      resolveOpened = resolve
    })
    let resolveUnblocked!: () => void
    const unblocked = new Promise<void>((resolve) => {
      resolveUnblocked = resolve
    })

    const subPromise = subscribeSep3415Events({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      events: ['task.claimable'],
      arguments: { project_id: 'p-1', board_id: 'b-1' },
      signal: controller.signal,
      onOpen: () => {
        resolveOpened()
      },
      onEvent: (ev) => {
        receivedEvents.push(ev)
        if (ev.payload['task_id'] === 't-2') {
          resolveUnblocked()
        }
      },
    })

    await opened

    // Claim ENG-1, verify concurrent claim gets task_locked, renew, checkpoint, and handoff to Done
    const claimed = await client.claimTask('p-1', 'b-1', 't-1', 'run-1')
    expect(claimed.outcome).toBe('claimed')
    expect(claimed.lease_id).toBeTruthy()
    const leaseId = claimed.lease_id!

    const locked = await client.claimTask('p-1', 'b-1', 't-1', 'run-2')
    expect(locked.outcome).toBe('task_locked')

    await client.callTool('renew', {
      project_id: 'p-1',
      board_id: 'b-1',
      task_id: 't-1',
      lease_id: leaseId,
      run_id: 'run-1',
    })

    const beforeCheckpoint = await client.readTask('p-1', 'b-1', 't-1')
    await client.callTool('checkpoint', {
      project_id: 'p-1',
      board_id: 'b-1',
      task_id: 't-1',
      lease_id: leaseId,
      run_id: 'run-1',
      checkpoint: 'Implemented feature',
    })
    const afterCheckpoint = await client.readTask('p-1', 'b-1', 't-1')
    expect(Number(afterCheckpoint.cursor)).toBeGreaterThan(Number(beforeCheckpoint.cursor))

    await client.callTool('handoff', {
      project_id: 'p-1',
      board_id: 'b-1',
      task_id: 't-1',
      lease_id: leaseId,
      run_id: 'run-1',
      status: 'Done',
      role: 'developer',
      checkpoint: 'Completed',
    })

    // Completing ENG-1 immediately unblocks ENG-2 and emits task.claimable over SSE
    await unblocked
    expect(receivedEvents.some((ev) => ev.payload['task_id'] === 't-2')).toBe(true)

    const postDoneClaimable = await client.listTasks('p-1', 'b-1', { claimableOnly: true })
    expect(postDoneClaimable.tasks.map((t) => t.key)).toEqual(['ENG-2'])

    controller.abort()
    board.closeStreams()
    await subPromise
  })

  it('supports multi-board FakeProject SSE routing, board_id filtering, and mid-session board archiving', async () => {
    const eng = new FakeBoard({
      projectId: 'p-multi',
      boardId: 'b-eng',
      boardKey: 'ENG',
      tasks: [{ id: 't-1', key: 'ENG-1', title: 'ENG', status: 'Ready', role: 'developer' }],
    })
    const cnt = new FakeBoard({
      projectId: 'p-multi',
      boardId: 'b-cnt',
      boardKey: 'CNT',
      tasks: [{ id: 't-2', key: 'CNT-1', title: 'CNT', status: 'Ready', role: 'writer' }],
    })
    const project = new FakeProject({ projectId: 'p-multi', boards: [eng, cnt] })
    server.use(...project.createHandlers())

    const received: WorkspaceEvent[] = []
    const controller = new AbortController()
    let resolveOpened!: () => void
    const opened = new Promise<void>((resolve) => {
      resolveOpened = resolve
    })
    let resolveArchived!: () => void
    const archived = new Promise<void>((resolve) => {
      resolveArchived = resolve
    })

    const subPromise = subscribeSep3415Events({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      events: ['task.claimable', 'board.updated'],
      arguments: { project_id: 'p-multi' },
      signal: controller.signal,
      onOpen: () => {
        resolveOpened()
      },
      onEvent: (ev) => {
        received.push(ev)
        if (ev.event === 'board.updated' && ev.payload['action'] === 'board.archived') {
          resolveArchived()
        }
      },
    })

    await opened
    eng.emitTaskClaimable(eng.getTask('t-1')!)
    cnt.emitTaskClaimable(cnt.getTask('t-2')!)
    project.archiveBoard('b-cnt')
    await archived

    expect(received.some((e) => e.payload['board_id'] === 'b-eng')).toBe(true)
    expect(received.some((e) => e.payload['board_id'] === 'b-cnt')).toBe(true)
    expect(project.streamRequests).toHaveLength(1)
    expect(project.streamRequests[0]?.arguments).toEqual({ project_id: 'p-multi' })

    controller.abort()
    project.closeStreams()
    await subPromise
  })
})
