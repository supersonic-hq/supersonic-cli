import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { AgentLaunchSpec } from './agent-clients'
import type { WorkspaceEvent } from './events'
import { McpClient } from './mcp-client'
import {
  AutonomousQueueRunner,
  defaultAgentSpawner,
  extractLastStderrLine,
  redactStderrSecrets,
} from './runner'
import { FakeBoard } from './testing/fake-board'
import { createSupersonicHandlers, createTestServer, DEFAULT_MCP_ENDPOINT } from './testing/msw'
import type { WorktreeProvider } from './worktree'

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

function makeMemoryWorktreeProvider(clean: boolean): WorktreeProvider & { removedPaths: string[] } {
  const removedPaths: string[] = []
  return {
    removedPaths,
    async ensureWorktree(opts) {
      return {
        path: opts.inPlace
          ? opts.repoRoot
          : `${opts.repoRoot}/.supersonic/worktrees/${opts.taskKey}`,
        inPlace: Boolean(opts.inPlace),
        created: !opts.inPlace,
        bootstrapped: false,
      }
    },
    async isClean() {
      return clean
    },
    async removeWorktree(wtPath, opts) {
      if (opts?.inPlace) {
        return { removed: false, reason: 'in_place' }
      }
      if (!clean) {
        return { removed: false, reason: 'dirty' }
      }
      removedPaths.push(wtPath)
      return { removed: true }
    },
  }
}

function claimableEvent(taskId: string, role = 'developer', taskKey?: string): WorkspaceEvent {
  return {
    event: 'task.claimable',
    eventId: `ev-${taskId}`,
    occurredAt: '2026-12-20T08:00:00.000Z',
    payload: {
      task_id: taskId,
      task_key: taskKey ?? `ENG-${taskId}`,
      title: `Task ${taskId}`,
      board_id: 'b-1',
      role,
    },
  }
}

describe('AutonomousQueueRunner', () => {
  it('dispatches task without pre-claiming, enforces cooldown, and removes worktree after clean handoff when git status is clean', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    const launched: AgentLaunchSpec[] = []
    const statuses: string[] = []
    const calledTools: string[] = []
    let nowMs = 1_000

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'tools/call') {
          const name = typeof body.params?.['name'] === 'string' ? body.params['name'] : ''
          calledTools.push(name)
          if (name === 'read_task') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    task: {
                      id: 't-1',
                      key: 'ENG-1',
                      title: 'Task 1',
                      status: 'In review',
                      leased: false,
                      lease_run: null,
                    },
                  }),
                },
              ],
            }
          }
        }
        return {}
      }),
    )

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
      cooldownMs: 30_000,
      worktreeProvider: wt,
      now: () => nowMs,
      spawner: (spec) => {
        launched.push(spec)
        return { waitForExit: async () => ({ exitCode: 0 }) }
      },
      onStatusChange: (status) => {
        statuses.push(status)
      },
    })

    expect(await runner.handleClaimableEvent(claimableEvent('t-1', 'developer', 'ENG-1'))).toBe(
      true,
    )
    await runner.waitForIdle()

    expect(calledTools).not.toContain('claim_task')
    expect(calledTools).not.toContain('claim_next')
    expect(launched).toHaveLength(1)
    expect(launched[0]?.prompt).toContain('`claim`')
    expect(launched[0]?.prompt).toContain('t-1')
    expect(launched[0]?.prompt).toContain(launched[0]?.env['SUPERSONIC_RUN_ID'] ?? '')
    expect(launched[0]?.prompt).toContain('task_locked')
    expect(launched[0]?.env['SUPERSONIC_LEASE_ID']).toBeUndefined()
    expect(wt.removedPaths).toEqual(['/tmp/repo/.supersonic/worktrees/ENG-1'])
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(statuses).toEqual(['working', 'done'])

    // Duplicate event inside cooldown is ignored
    nowMs += 5_000
    expect(await runner.handleClaimableEvent(claimableEvent('t-1', 'developer', 'ENG-1'))).toBe(
      false,
    )
    expect(launched).toHaveLength(1)
  })

  it('treats competing task_locked race (leased by another run_id) as clean no-op without pausing role', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    const statuses: string[] = []
    const logs: string[] = []

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'tools/call' && body.params?.['name'] === 'read_task') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  task: {
                    id: 't-race',
                    key: 'ENG-99',
                    title: 'Contested task',
                    status: 'In progress',
                    leased: true,
                    lease_run: 'other-runner-run-id',
                  },
                }),
              },
            ],
          }
        }
        return {}
      }),
    )

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
      worktreeProvider: wt,
      spawner: () => ({ waitForExit: async () => ({ exitCode: 0 }) }),
      onStatusChange: (status) => {
        statuses.push(status)
      },
      onLog: (msg) => {
        logs.push(msg)
      },
    })

    expect(await runner.handleClaimableEvent(claimableEvent('t-race', 'developer', 'ENG-99'))).toBe(
      true,
    )
    await runner.waitForIdle()

    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(runner.getActiveSlots()).toHaveLength(0)
    expect(wt.removedPaths).toEqual(['/tmp/repo/.supersonic/worktrees/ENG-99'])
    expect(statuses).toEqual(['working', 'idle'])
    expect(logs.some((line) => line.includes('other-runner-run-id'))).toBe(true)
  })

  it('pauses role with exit_without_handoff and preserves worktree when child exits 0 while still leased by slot.runId', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    let activeRunId = ''

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'tools/call' && body.params?.['name'] === 'read_task') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  task: {
                    id: 't-abandoned',
                    key: 'ENG-77',
                    title: 'Abandoned lease task',
                    status: 'In progress',
                    leased: true,
                    lease_run: activeRunId,
                  },
                }),
              },
            ],
          }
        }
        return {}
      }),
    )

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'claude-code', max_concurrency: 1, worktree: true } },
      worktreeProvider: wt,
      spawner: (spec) => {
        activeRunId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        return { waitForExit: async () => ({ exitCode: 0 }) }
      },
    })

    expect(
      await runner.handleClaimableEvent(claimableEvent('t-abandoned', 'developer', 'ENG-77')),
    ).toBe(true)
    await runner.waitForIdle()

    const paused = runner.getPausedRoles()
    expect(paused).toHaveLength(1)
    expect(paused[0]?.role).toBe('developer')
    expect(paused[0]?.reason).toBe('exit_without_handoff')
    expect(wt.removedPaths).toHaveLength(0)
  })

  it('pauses role slot and preserves dirty worktree on crash without handoff (no retry loop)', async () => {
    const wt = makeMemoryWorktreeProvider(false)
    const launched: AgentLaunchSpec[] = []
    let activeRunId = ''

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'tools/call') {
          const name = body.params?.['name']
          if (name === 'read_task') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    task: {
                      id: 't-2',
                      key: 'ENG-2',
                      title: 'Crash task',
                      status: 'In progress',
                      leased: true,
                      lease_run: activeRunId,
                    },
                  }),
                },
              ],
            }
          }
        }
        return {}
      }),
    )

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'claude-code', max_concurrency: 1, worktree: true } },
      worktreeProvider: wt,
      spawner: (spec) => {
        launched.push(spec)
        activeRunId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        return { waitForExit: async () => ({ exitCode: 1 }) }
      },
    })

    expect(await runner.handleClaimableEvent(claimableEvent('t-2', 'developer', 'ENG-2'))).toBe(
      true,
    )
    await runner.waitForIdle()

    const paused = runner.getPausedRoles()
    expect(paused).toHaveLength(1)
    expect(paused[0]?.role).toBe('developer')
    expect(paused[0]?.reason).toBe('crash_without_handoff')
    expect(wt.removedPaths).toHaveLength(0)

    // Subsequent task.claimable for paused role is NOT launched (no retry loop)
    expect(await runner.handleClaimableEvent(claimableEvent('t-3', 'developer', 'ENG-3'))).toBe(
      false,
    )
    expect(launched).toHaveLength(1)

    // Explicit resume clears pause
    expect(runner.resumeRole('developer')).toBe(true)
    expect(runner.getPausedRoles()).toHaveLength(0)
  })

  it('pauses role slot when task transitions to blocked even on exit code 0', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'tools/call') {
          const name = body.params?.['name']
          if (name === 'read_task') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    task: {
                      id: 't-4',
                      key: 'ENG-4',
                      title: 'Blocked task',
                      status: 'blocked',
                      lease_run: null,
                    },
                  }),
                },
              ],
            }
          }
        }
        return {}
      }),
    )

    const blockedStatuses: string[] = []
    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
      worktreeProvider: wt,
      spawner: () => ({ waitForExit: async () => ({ exitCode: 0 }) }),
      onStatusChange: (status) => {
        blockedStatuses.push(status)
      },
    })

    expect(await runner.handleClaimableEvent(claimableEvent('t-4', 'developer', 'ENG-4'))).toBe(
      true,
    )
    await runner.waitForIdle()
    expect(runner.getPausedRoles()[0]?.reason).toBe('blocked')
    expect(wt.removedPaths).toHaveLength(0)
    expect(blockedStatuses).toEqual(['working', 'blocked'])
  })

  it('drains claimable tasks via list_tasks without pre-claiming, respecting max_concurrency and skipping leased or human-gated tasks', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    const calledTools: string[] = []
    const launchedKeys: string[] = []
    const completedIds = new Set<string>()

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'tools/call') {
          const name = typeof body.params?.['name'] === 'string' ? body.params['name'] : ''
          calledTools.push(name)
          if (name === 'list_tasks') {
            return {
              board: {
                id: 'b-1',
                name: 'Engineering',
                key: 'ENG',
                roles: ['developer', 'reviewer'],
                stage_order: ['Ready', 'In progress', 'In review', 'Done'],
                statuses: {
                  Ready: { kind: 'claimable', role: null },
                  'In progress': { kind: 'working', role: null },
                  'In review': { kind: 'claimable', role: 'reviewer' },
                  Done: { kind: 'completed', role: null },
                },
              },
              items: [
                {
                  id: 't-human',
                  key: 'ENG-10',
                  title: 'Human approval',
                  status: 'Ready',
                  role: 'developer',
                  assignee_kind: 'human',
                  leased: false,
                },
                {
                  id: 't-leased',
                  key: 'ENG-11',
                  title: 'Already leased',
                  status: 'Ready',
                  role: 'developer',
                  assignee_kind: 'role',
                  leased: true,
                  lease_run: 'someone-else',
                },
                {
                  id: 't-a',
                  key: 'ENG-12',
                  title: 'First claimable',
                  status: completedIds.has('t-a') ? 'In review' : 'Ready',
                  role: completedIds.has('t-a') ? 'reviewer' : 'developer',
                  assignee_kind: 'role',
                  leased: false,
                },
                {
                  id: 't-b',
                  key: 'ENG-13',
                  title: 'Second claimable',
                  status: completedIds.has('t-b') ? 'In review' : 'Ready',
                  role: completedIds.has('t-b') ? 'reviewer' : 'developer',
                  assignee_kind: 'role',
                  leased: false,
                },
              ],
              next: null,
              total: 4,
            }
          }
          if (name === 'read_task') {
            const rawArgs = body.params?.['arguments']
            const taskId =
              typeof rawArgs === 'object' &&
              rawArgs !== null &&
              'task_id' in rawArgs &&
              typeof rawArgs.task_id === 'string'
                ? rawArgs.task_id
                : ''
            return {
              task: {
                id: taskId,
                key: taskId === 't-a' ? 'ENG-12' : 'ENG-13',
                title: 'Done',
                status: 'In review',
                leased: false,
                lease_run: null,
              },
            }
          }
        }
        if (body.method === 'events/poll') {
          return { events: [], cursor: '1', hasMore: false }
        }
        return {}
      }),
    )

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
      worktreeProvider: wt,
      spawner: (spec) => {
        const key = spec.env['SUPERSONIC_TASK_KEY'] ?? ''
        const id = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        launchedKeys.push(key)
        return {
          waitForExit: async () => {
            completedIds.add(id)
            return { exitCode: 0 }
          },
        }
      },
    })

    await runner.run(undefined, 1)

    expect(calledTools).not.toContain('claim_task')
    expect(calledTools).not.toContain('claim_next')
    // Startup drain launches ENG-12 (max_concurrency=1), then slot completion drains ENG-13
    expect(launchedKeys).toEqual(['ENG-12', 'ENG-13'])
    expect(wt.removedPaths).toEqual([
      '/tmp/repo/.supersonic/worktrees/ENG-12',
      '/tmp/repo/.supersonic/worktrees/ENG-13',
    ])
  })

  it('emits passive one-line updateNotice at startup without interrupting or restarting runner', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    const logs: string[] = []

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'events/poll') {
          return { events: [], next_cursor: '1', has_more: false }
        }
        return {}
      }),
    )

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
      worktreeProvider: wt,
      updateNotice: 'Update ready: v0.13.0 staged — restart supersonic tui to apply.',
      onLog: (msg) => {
        logs.push(msg)
      },
    })

    await runner.run(undefined, 1)
    expect(logs).toContain('Update ready: v0.13.0 staged — restart supersonic tui to apply.')
  })

  it('drains pre-existing claimable tasks on run() startup up to max_concurrency without pre-claiming', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    const calledTools: string[] = []
    const launchedKeys: string[] = []
    const completedIds = new Set<string>()
    const resolvers: Array<() => void> = []

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'events/poll') {
          return { events: [], cursor: '1', hasMore: false }
        }
        if (body.method === 'tools/call') {
          const name = typeof body.params?.['name'] === 'string' ? body.params['name'] : ''
          calledTools.push(name)
          if (name === 'list_tasks') {
            return {
              board: {
                id: 'b-1',
                name: 'Engineering',
                key: 'ENG',
                roles: ['developer'],
                stage_order: ['Ready', 'In progress', 'In review', 'Done'],
                statuses: {
                  Ready: { kind: 'claimable', role: null },
                  'In progress': { kind: 'working', role: null },
                  'In review': { kind: 'claimable', role: 'reviewer' },
                  Done: { kind: 'completed', role: null },
                },
              },
              items: [
                {
                  id: 't-10',
                  key: 'ENG-10',
                  title: 'Queued 10',
                  status: completedIds.has('t-10') ? 'In review' : 'Ready',
                  role: 'developer',
                  leased: false,
                },
                {
                  id: 't-11',
                  key: 'ENG-11',
                  title: 'Queued 11',
                  status: completedIds.has('t-11') ? 'In review' : 'Ready',
                  role: 'developer',
                  leased: false,
                },
                {
                  id: 't-12',
                  key: 'ENG-12',
                  title: 'Queued 12',
                  status: completedIds.has('t-12') ? 'In review' : 'Ready',
                  role: 'developer',
                  leased: false,
                },
              ],
              next: null,
              total: 3,
            }
          }
          if (name === 'read_task') {
            const rawArgs = body.params?.['arguments']
            const taskId =
              typeof rawArgs === 'object' &&
              rawArgs !== null &&
              'task_id' in rawArgs &&
              typeof rawArgs.task_id === 'string'
                ? rawArgs.task_id
                : ''
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    task: {
                      id: taskId,
                      key: 'ENG-DONE',
                      title: 'Done',
                      status: 'In review',
                      lease_run: null,
                    },
                  }),
                },
              ],
            }
          }
        }
        return {}
      }),
    )

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'antigravity', max_concurrency: 2, worktree: true } },
      worktreeProvider: wt,
      spawner: (spec) => {
        const key = spec.env['SUPERSONIC_TASK_KEY'] ?? ''
        const id = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        launchedKeys.push(key)
        return {
          waitForExit: () =>
            new Promise((resolve) => {
              resolvers.push(() => {
                completedIds.add(id)
                resolve({ exitCode: 0 })
              })
            }),
        }
      },
    })

    const runPromise = runner.run(undefined, 1)

    // Wait briefly for startup drain to launch up to max_concurrency = 2
    await new Promise((r) => setTimeout(r, 30))
    expect(launchedKeys).toEqual(['ENG-10', 'ENG-11'])
    expect(runner.getActiveSlots()).toHaveLength(2)

    // Completing the first worker triggers monitorSlot() drain for ENG-12
    resolvers.shift()?.()
    await new Promise((r) => setTimeout(r, 30))
    expect(launchedKeys).toEqual(['ENG-10', 'ENG-11', 'ENG-12'])

    // Complete remaining workers
    while (resolvers.length > 0) {
      resolvers.shift()?.()
    }
    await runPromise
    expect(runner.getActiveSlots()).toHaveLength(0)
    expect(calledTools).not.toContain('claim_task')
    expect(calledTools).not.toContain('claim_next')
  })

  it('drains queued tasks immediately on resumeRole() after unpausing without pre-claiming', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    const calledTools: string[] = []
    const launchedKeys: string[] = []
    let eng20Completed = false

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'tools/call') {
          const name = typeof body.params?.['name'] === 'string' ? body.params['name'] : ''
          calledTools.push(name)
          if (name === 'list_tasks') {
            return {
              board: {
                id: 'b-1',
                name: 'Engineering',
                key: 'ENG',
                roles: ['developer'],
                stage_order: ['Ready', 'In progress', 'In review', 'Done'],
                statuses: {
                  Ready: { kind: 'claimable', role: null },
                  'In progress': { kind: 'working', role: null },
                  'In review': { kind: 'claimable', role: 'reviewer' },
                  Done: { kind: 'completed', role: null },
                },
              },
              items: eng20Completed
                ? []
                : [
                    {
                      id: 't-20',
                      key: 'ENG-20',
                      title: 'Waiting after pause',
                      status: 'Ready',
                      role: 'developer',
                      leased: false,
                    },
                  ],
              next: null,
              total: eng20Completed ? 0 : 1,
            }
          }
          if (name === 'read_task') {
            const rawArgs = body.params?.['arguments']
            const taskId =
              typeof rawArgs === 'object' &&
              rawArgs !== null &&
              'task_id' in rawArgs &&
              typeof rawArgs.task_id === 'string'
                ? rawArgs.task_id
                : ''
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    task: {
                      id: taskId,
                      key: taskId === 't-19' ? 'ENG-19' : 'ENG-20',
                      title: 'Task',
                      status: taskId === 't-19' ? 'In progress' : 'In review',
                      lease_run: null,
                    },
                  }),
                },
              ],
            }
          }
        }
        return {}
      }),
    )

    let calls = 0
    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'pi', max_concurrency: 1, worktree: true } },
      worktreeProvider: wt,
      spawner: (spec) => {
        calls += 1
        const key = spec.env['SUPERSONIC_TASK_KEY'] ?? ''
        launchedKeys.push(key)
        return {
          waitForExit: async () => {
            if (calls === 1) {
              return { exitCode: 2, stderr: 'bad flag\n' }
            }
            eng20Completed = true
            return { exitCode: 0 }
          },
        }
      },
    })

    expect(await runner.handleClaimableEvent(claimableEvent('t-19', 'developer', 'ENG-19'))).toBe(
      true,
    )
    await runner.waitForIdle()
    expect(runner.getPausedRoles()).toHaveLength(1)
    expect(launchedKeys).toEqual(['ENG-19'])

    // Resuming immediately drains ENG-20 via list_tasks without pre-claiming
    expect(runner.resumeRole('developer')).toBe(true)
    await runner.waitForIdle()
    expect(launchedKeys).toEqual(['ENG-19', 'ENG-20'])
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(calledTools).not.toContain('claim_task')
    expect(calledTools).not.toContain('claim_next')
  })

  it('surfaces exitCode and redacted last stderr line on crash_without_handoff', async () => {
    const wt = makeMemoryWorktreeProvider(false)
    const logs: string[] = []

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'tools/call') {
          const name = typeof body.params?.['name'] === 'string' ? body.params['name'] : ''
          if (name === 'read_task') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    task: {
                      id: 't-99',
                      key: 'ENG-99',
                      title: 'Crash with stderr',
                      status: 'In progress',
                      lease_run: null,
                    },
                  }),
                },
              ],
            }
          }
        }
        return {}
      }),
    )

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'antigravity', max_concurrency: 1, worktree: true } },
      worktreeProvider: wt,
      spawner: () => ({
        waitForExit: async () => ({
          exitCode: 2,
          stderr:
            'starting...\nError: unexpected argument "run" with Bearer supersecret123456 and SUPERSONIC_API_KEY=supersonic_live_secret999\n\n',
        }),
      }),
      onLog: (msg) => {
        logs.push(msg)
      },
    })

    expect(await runner.handleClaimableEvent(claimableEvent('t-99'))).toBe(true)
    await runner.waitForIdle()

    const paused = runner.getPausedRoles()
    expect(paused).toHaveLength(1)
    expect(paused[0]?.reason).toBe('crash_without_handoff')
    expect(paused[0]?.exitCode).toBe(2)
    expect(paused[0]?.lastStderrLine).toContain('Error: unexpected argument "run"')
    expect(paused[0]?.lastStderrLine).toContain('Bearer [REDACTED]')
    expect(paused[0]?.lastStderrLine).not.toContain('supersecret123456')
    expect(paused[0]?.lastStderrLine).not.toContain('supersonic_live_secret999')

    const pauseLog = logs.find((l) => l.includes('Paused role "developer"'))
    expect(pauseLog).toContain('exit=2')
    expect(pauseLog).toContain('stderr: Error: unexpected argument "run"')
    expect(pauseLog).not.toContain('supersecret123456')
  })

  it('redacts secrets and extracts bounded last stderr line, and defaultAgentSpawner captures child stderr', async () => {
    expect(redactStderrSecrets('Authorization: Bearer tok_abcdef123456')).toBe(
      'Authorization: [REDACTED]',
    )
    expect(redactStderrSecrets('failed with token=my_secret_value_99')).toBe(
      'failed with token=[REDACTED]',
    )
    expect(extractLastStderrLine('line 1\n  line 2  \n\n')).toBe('line 2')
    expect(extractLastStderrLine('   \n\n')).toBeUndefined()

    const handle = defaultAgentSpawner({
      agent: 'custom',
      mode: 'headless',
      permissions: 'auto',
      command: process.execPath,
      args: ['-e', 'console.error("first line"); console.error("fatal boom"); process.exit(2)'],
      cwd: process.cwd(),
      env: {},
      prompt: '',
      autoWiredBridge: false,
    })
    const result = await handle.waitForExit()
    expect(result.exitCode).toBe(2)
    expect(extractLastStderrLine(result.stderr)).toBe('fatal boom')
  })

  it('drains handoff target role on slot exit when task.claimable arrived while previous role was still exiting', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    const launched: Array<{ role: string; key: string }> = []
    let nowMs = 1_000
    let taskStatus = 'In progress'
    let taskRole = 'developer'
    let resolveDevExit: (() => void) | undefined

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'tools/call') {
          const name = typeof body.params?.['name'] === 'string' ? body.params['name'] : ''
          if (name === 'read_task') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    task: {
                      id: 't-228',
                      key: 'ENG-228',
                      title: 'Cross-role handoff task',
                      status: taskStatus,
                      role: taskRole,
                      leased: false,
                      lease_run: null,
                    },
                  }),
                },
              ],
            }
          }
          if (name === 'list_tasks') {
            return {
              board: {
                id: 'b-1',
                name: 'Engineering',
                key: 'ENG',
                roles: ['developer', 'reviewer'],
                stage_order: ['Ready', 'In progress', 'In review', 'Done'],
                statuses: {
                  Ready: { kind: 'claimable', role: null },
                  'In progress': { kind: 'working', role: null },
                  'In review': { kind: 'claimable', role: null },
                  Done: { kind: 'completed', role: null },
                },
              },
              items: [
                {
                  id: 't-228',
                  key: 'ENG-228',
                  title: 'Cross-role handoff task',
                  status: taskStatus,
                  role: taskRole,
                  assignee_kind: 'role',
                  leased: false,
                  lease_run: null,
                },
              ],
              next: null,
              total: 1,
            }
          }
        }
        return {}
      }),
    )

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      repoRoot: '/tmp/repo',
      roles: {
        developer: { agent: 'codex', max_concurrency: 1, worktree: true },
        reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
      },
      cooldownMs: 30_000,
      worktreeProvider: wt,
      now: () => nowMs,
      spawner: (spec) => {
        const role = /^- role: (.+)$/m.exec(spec.prompt)?.[1] ?? ''
        const key = spec.env['SUPERSONIC_TASK_KEY'] ?? ''
        launched.push({ role, key })
        if (role === 'developer') {
          return {
            waitForExit: () =>
              new Promise((resolve) => {
                resolveDevExit = () => resolve({ exitCode: 0 })
              }),
          }
        }
        return {
          waitForExit: async () => {
            taskStatus = 'Done'
            return { exitCode: 0 }
          },
        }
      },
    })

    // 1. Developer starts working on ENG-228
    expect(await runner.handleClaimableEvent(claimableEvent('t-228', 'developer', 'ENG-228'))).toBe(
      true,
    )
    expect(launched).toEqual([{ role: 'developer', key: 'ENG-228' }])

    // 2. Developer calls handoff() to reviewer while its process is still shutting down;
    //    SSE task.claimable for reviewer arrives immediately and is dropped by activeSlots.has(taskId)
    taskStatus = 'In review'
    taskRole = 'reviewer'
    expect(await runner.handleClaimableEvent(claimableEvent('t-228', 'reviewer', 'ENG-228'))).toBe(
      false,
    )

    // 3. Developer exits cleanly after cooldown window — reviewer must be drained automatically
    nowMs += 35_000
    resolveDevExit?.()
    await runner.waitForIdle()

    expect(launched).toEqual([
      { role: 'developer', key: 'ENG-228' },
      { role: 'reviewer', key: 'ENG-228' },
    ])
    expect(runner.getActiveSlots()).toHaveLength(0)
    expect(runner.getPausedRoles()).toHaveLength(0)
  })

  it('scopes launch cooldown per task+role and clears target cooldown on clean cross-role handoff (< cooldownMs)', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    const launched: Array<{ role: string; key: string; at: number }> = []
    let nowMs = 1_000
    let taskStatus = 'In progress'
    let taskRole = 'developer'
    let turn = 0

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'tools/call') {
          const name = typeof body.params?.['name'] === 'string' ? body.params['name'] : ''
          if (name === 'read_task') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    task: {
                      id: 't-fast',
                      key: 'ENG-237',
                      title: 'Fast handoff task',
                      status: taskStatus,
                      role: taskRole,
                      leased: false,
                      lease_run: null,
                    },
                  }),
                },
              ],
            }
          }
          if (name === 'list_tasks') {
            return {
              board: {
                id: 'b-1',
                name: 'Engineering',
                key: 'ENG',
                roles: ['developer', 'reviewer'],
                stage_order: ['Ready', 'In progress', 'In review', 'Done'],
                statuses: {
                  Ready: { kind: 'claimable', role: null },
                  'In progress': { kind: 'working', role: null },
                  'In review': { kind: 'claimable', role: null },
                  Done: { kind: 'completed', role: null },
                },
              },
              items: [
                {
                  id: 't-fast',
                  key: 'ENG-237',
                  title: 'Fast handoff task',
                  status: taskStatus,
                  role: taskRole,
                  assignee_kind: 'role',
                  leased: false,
                  lease_run: null,
                },
              ],
              next: null,
              total: 1,
            }
          }
        }
        return {}
      }),
    )

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      repoRoot: '/tmp/repo',
      roles: {
        developer: { agent: 'codex', max_concurrency: 1, worktree: true },
        reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
      },
      cooldownMs: 30_000,
      worktreeProvider: wt,
      now: () => nowMs,
      spawner: (spec) => {
        turn += 1
        const currentTurn = turn
        const role = /^- role: (.+)$/m.exec(spec.prompt)?.[1] ?? ''
        const key = spec.env['SUPERSONIC_TASK_KEY'] ?? ''
        launched.push({ role, key, at: nowMs })
        return {
          waitForExit: async () => {
            if (currentTurn === 1) {
              // Fast developer -> reviewer handoff in 5s (< 30s cooldown)
              nowMs += 5_000
              taskStatus = 'In review'
              taskRole = 'reviewer'
            } else if (currentTurn === 2) {
              // Fast reviewer -> developer handoff in 5s (only 10s since developer's first launch)
              nowMs += 5_000
              taskStatus = 'Ready'
              taskRole = 'developer'
            } else {
              nowMs += 5_000
              taskStatus = 'Done'
            }
            return { exitCode: 0 }
          },
        }
      },
    })

    expect(
      await runner.handleClaimableEvent(claimableEvent('t-fast', 'developer', 'ENG-237')),
    ).toBe(true)
    await runner.waitForIdle()

    expect(launched).toEqual([
      { role: 'developer', key: 'ENG-237', at: 1_000 },
      { role: 'reviewer', key: 'ENG-237', at: 6_000 },
      { role: 'developer', key: 'ENG-237', at: 11_000 },
    ])

    // Duplicate event for the same role inside cooldown is still throttled
    nowMs += 2_000
    expect(
      await runner.handleClaimableEvent(claimableEvent('t-fast', 'developer', 'ENG-237')),
    ).toBe(false)
    expect(launched).toHaveLength(3)
  })

  it('drains newly unblocked dependent task in another configured role on slot exit', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    const launched: Array<{ role: string; key: string }> = []
    let prereqDone = false
    let depDone = false

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'tools/call') {
          const name = typeof body.params?.['name'] === 'string' ? body.params['name'] : ''
          if (name === 'read_task') {
            const rawArgs = body.params?.['arguments']
            const taskId =
              typeof rawArgs === 'object' &&
              rawArgs !== null &&
              'task_id' in rawArgs &&
              typeof rawArgs.task_id === 'string'
                ? rawArgs.task_id
                : ''
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    task: {
                      id: taskId,
                      key: taskId === 't-pre' ? 'ENG-300' : 'ENG-301',
                      title: 'Task',
                      status: 'Done',
                      role: taskId === 't-pre' ? 'developer' : 'reviewer',
                      leased: false,
                      lease_run: null,
                    },
                  }),
                },
              ],
            }
          }
          if (name === 'list_tasks') {
            return {
              board: {
                id: 'b-1',
                name: 'Engineering',
                key: 'ENG',
                roles: ['developer', 'reviewer'],
                stage_order: ['Ready', 'In progress', 'In review', 'Done'],
                statuses: {
                  Ready: { kind: 'claimable', role: null },
                  'In progress': { kind: 'working', role: null },
                  'In review': { kind: 'claimable', role: null },
                  Done: { kind: 'completed', role: null },
                },
              },
              items: prereqDone
                ? [
                    {
                      id: 't-dep',
                      key: 'ENG-301',
                      title: 'Unblocked dependent',
                      status: depDone ? 'Done' : 'In review',
                      role: 'reviewer',
                      assignee_kind: 'role',
                      leased: false,
                      lease_run: null,
                    },
                  ]
                : [],
              next: null,
              total: prereqDone ? 1 : 0,
            }
          }
        }
        return {}
      }),
    )

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      repoRoot: '/tmp/repo',
      roles: {
        developer: { agent: 'codex', max_concurrency: 1, worktree: true },
        reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
      },
      worktreeProvider: wt,
      spawner: (spec) => {
        const role = /^- role: (.+)$/m.exec(spec.prompt)?.[1] ?? ''
        const key = spec.env['SUPERSONIC_TASK_KEY'] ?? ''
        launched.push({ role, key })
        return {
          waitForExit: async () => {
            if (key === 'ENG-300') {
              prereqDone = true
            } else {
              depDone = true
            }
            return { exitCode: 0 }
          },
        }
      },
    })

    expect(await runner.handleClaimableEvent(claimableEvent('t-pre', 'developer', 'ENG-300'))).toBe(
      true,
    )
    await runner.waitForIdle()

    expect(launched).toEqual([
      { role: 'developer', key: 'ENG-300' },
      { role: 'reviewer', key: 'ENG-301' },
    ])
  })

  it('skips tasks with non-empty blockers in drainClaimableTasks and dispatches once unblocked', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    const launchedKeys: string[] = []
    let blocked = true
    let done = false

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'tools/call') {
          const name = typeof body.params?.['name'] === 'string' ? body.params['name'] : ''
          if (name === 'list_tasks') {
            return {
              board: {
                id: 'b-1',
                name: 'Engineering',
                key: 'ENG',
                roles: ['developer'],
                stage_order: ['Ready', 'In progress', 'Done'],
                statuses: {
                  Ready: { kind: 'claimable', role: null },
                  'In progress': { kind: 'working', role: null },
                  Done: { kind: 'completed', role: null },
                },
              },
              items: [
                {
                  id: 't-blocked',
                  key: 'ENG-233',
                  title: 'Blocked by prerequisite',
                  status: done ? 'Done' : 'Ready',
                  role: 'developer',
                  assignee_kind: 'role',
                  leased: false,
                  lease_run: null,
                  blockers: blocked ? ['ENG-232'] : [],
                  prerequisites: ['ENG-232'],
                },
              ],
              next: null,
              total: 1,
            }
          }
          if (name === 'read_task') {
            return {
              board: {
                id: 'b-1',
                name: 'Engineering',
                key: 'ENG',
                roles: ['developer'],
                stage_order: ['Ready', 'In progress', 'Done'],
                statuses: {
                  Ready: { kind: 'claimable', role: null },
                  'In progress': { kind: 'working', role: null },
                  Done: { kind: 'completed', role: null },
                },
              },
              task: {
                id: 't-blocked',
                key: 'ENG-233',
                title: 'Blocked by prerequisite',
                status: done ? 'Done' : 'Ready',
                role: 'developer',
                assignee_kind: 'role',
                leased: false,
                lease_run: null,
                blockers: blocked ? ['ENG-232'] : [],
                prerequisites: ['ENG-232'],
              },
            }
          }
        }
        return {}
      }),
    )

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
      worktreeProvider: wt,
      spawner: (spec) => {
        launchedKeys.push(spec.env['SUPERSONIC_TASK_KEY'] ?? '')
        return {
          waitForExit: async () => {
            done = true
            return { exitCode: 0 }
          },
        }
      },
    })

    // While blockers is non-empty, drainClaimableTasks must not dispatch ENG-233
    expect(await runner.drainClaimableTasks('developer')).toBe(0)
    await runner.waitForIdle()
    expect(launchedKeys).toEqual([])

    // Once blockers clears, drainClaimableTasks dispatches ENG-233
    blocked = false
    expect(await runner.drainClaimableTasks('developer')).toBe(1)
    await runner.waitForIdle()
    expect(launchedKeys).toEqual(['ENG-233'])
  })

  it('does not misreport an unclaimed exit on a blocked or unchanged task as a handoff or spin-loop', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    const launchedKeys: string[] = []
    const logs: string[] = []
    const statuses: Array<{ state: string; reason?: string }> = []
    let nowMs = 1_000
    let listTasksCalls = 0

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'tools/call') {
          const name = typeof body.params?.['name'] === 'string' ? body.params['name'] : ''
          if (name === 'list_tasks') {
            listTasksCalls += 1
            return {
              board: {
                id: 'b-1',
                name: 'Engineering',
                key: 'ENG',
                roles: ['developer'],
                stage_order: ['Ready', 'In progress', 'Done'],
                statuses: {
                  Ready: { kind: 'claimable', role: null },
                  'In progress': { kind: 'working', role: null },
                  Done: { kind: 'completed', role: null },
                },
              },
              items: [
                {
                  id: 't-noop',
                  key: 'ENG-235',
                  title: 'Unclaimed no-op task',
                  status: 'Ready',
                  role: 'developer',
                  assignee_kind: 'role',
                  leased: false,
                  lease_run: null,
                  blockers: [],
                  prerequisites: [],
                },
              ],
              next: null,
              total: 1,
            }
          }
          if (name === 'read_task') {
            return {
              board: {
                id: 'b-1',
                name: 'Engineering',
                key: 'ENG',
                roles: ['developer'],
                stage_order: ['Ready', 'In progress', 'Done'],
                statuses: {
                  Ready: { kind: 'claimable', role: null },
                  'In progress': { kind: 'working', role: null },
                  Done: { kind: 'completed', role: null },
                },
              },
              task: {
                id: 't-noop',
                key: 'ENG-235',
                title: 'Unclaimed no-op task',
                status: 'Ready',
                role: 'developer',
                assignee_kind: 'role',
                leased: false,
                lease_run: null,
                blockers: [],
                prerequisites: [],
              },
            }
          }
        }
        return {}
      }),
    )

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
      cooldownMs: 30_000,
      worktreeProvider: wt,
      now: () => nowMs,
      spawner: (spec) => {
        launchedKeys.push(spec.env['SUPERSONIC_TASK_KEY'] ?? '')
        return {
          waitForExit: async () => {
            // Advance past cooldown so any blind re-drain would spin-loop
            nowMs += 35_000
            return { exitCode: 0 }
          },
        }
      },
      onLog: (msg) => {
        logs.push(msg)
      },
      onStatusChange: (state, meta) => {
        statuses.push({ state, ...(meta?.reason ? { reason: meta.reason } : {}) })
      },
    })

    expect(
      await runner.handleClaimableEvent(claimableEvent('t-noop', 'developer', 'ENG-235')),
    ).toBe(true)
    await runner.waitForIdle()

    expect(launchedKeys).toEqual(['ENG-235'])
    expect(listTasksCalls).toBe(0)
    expect(wt.removedPaths).toEqual(['/tmp/repo/.supersonic/worktrees/ENG-235'])
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(logs.some((line) => line.includes('after handoff'))).toBe(false)
    expect(logs.some((line) => line.includes('exited without claiming or handing off'))).toBe(true)
    expect(statuses).toEqual([
      { state: 'working' },
      { state: 'idle', reason: 'exit_without_claim' },
    ])
  })

  it('logs prerequisite block cleanly and does not spin-loop when a dispatched task has blockers on exit 0', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    const launchedKeys: string[] = []
    const logs: string[] = []
    const statuses: Array<{ state: string; reason?: string }> = []
    let nowMs = 1_000

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'tools/call' && body.params?.['name'] === 'read_task') {
          return {
            board: {
              id: 'b-1',
              name: 'Engineering',
              key: 'ENG',
              roles: ['developer'],
              stage_order: ['Ready', 'In progress', 'Done'],
              statuses: {
                Ready: { kind: 'claimable', role: null },
                'In progress': { kind: 'working', role: null },
                Done: { kind: 'completed', role: null },
              },
            },
            task: {
              id: 't-blk-exit',
              key: 'ENG-236',
              title: 'Blocked task dispatched via event',
              status: 'Ready',
              role: 'developer',
              assignee_kind: 'role',
              leased: false,
              lease_run: null,
              blockers: ['ENG-232'],
              prerequisites: ['ENG-232'],
            },
          }
        }
        return {}
      }),
    )

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
      cooldownMs: 30_000,
      worktreeProvider: wt,
      now: () => nowMs,
      spawner: (spec) => {
        launchedKeys.push(spec.env['SUPERSONIC_TASK_KEY'] ?? '')
        return {
          waitForExit: async () => {
            nowMs += 35_000
            return { exitCode: 0 }
          },
        }
      },
      onLog: (msg) => {
        logs.push(msg)
      },
      onStatusChange: (state, meta) => {
        statuses.push({ state, ...(meta?.reason ? { reason: meta.reason } : {}) })
      },
    })

    expect(
      await runner.handleClaimableEvent(claimableEvent('t-blk-exit', 'developer', 'ENG-236')),
    ).toBe(true)
    await runner.waitForIdle()

    expect(launchedKeys).toEqual(['ENG-236'])
    expect(wt.removedPaths).toEqual(['/tmp/repo/.supersonic/worktrees/ENG-236'])
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(logs.some((line) => line.includes('after handoff'))).toBe(false)
    expect(logs.some((line) => line.includes('task blocked by prerequisites'))).toBe(true)
    expect(statuses).toEqual([{ state: 'working' }, { state: 'idle', reason: 'task_blocked' }])
  })
})

describe('AutonomousQueueRunner stateful FakeBoard lifecycle', () => {
  it('completes developer -> handoff -> delayed exit -> reviewer -> changes requested -> delayed exit -> developer -> Done -> dependent unblocked', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-1',
          key: 'ENG-1',
          title: 'Core feature',
          status: 'Ready',
          role: 'developer',
        },
        {
          id: 't-2',
          key: 'ENG-2',
          title: 'Follow-up dependent task',
          status: 'Ready',
          role: 'developer',
          prerequisites: ['t-1'],
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(true)
    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const dispatches: string[] = []
    let devTurnsOnTask1 = 0
    const controller = new AbortController()
    let resolveAllDone!: () => void
    const allDone = new Promise<void>((resolve) => {
      resolveAllDone = resolve
    })

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo',
      roles: {
        developer: { agent: 'codex', max_concurrency: 1, worktree: true },
        reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
      },
      cooldownMs: 30_000,
      worktreeProvider: wt,
      spawner: (spec) => {
        const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? ''
        const role = spec.prompt.match(/- role:\s*(\S+)/)?.[1] ?? ''
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        dispatches.push(`${taskKey}:${role}`)

        return {
          waitForExit: async () => {
            const claimed = await workerClient.claimTask(
              board.projectId,
              board.boardId,
              taskId,
              runId,
            )
            expect(claimed.outcome).toBe('claimed')
            const leaseId = claimed.lease_id!

            if (taskId === 't-1' && role === 'developer') {
              devTurnsOnTask1 += 1
              if (devTurnsOnTask1 === 1) {
                // Hand off to reviewer: FakeBoard emits SSE task.claimable BEFORE worker exits
                await workerClient.callTool('handoff', {
                  project_id: board.projectId,
                  board_id: board.boardId,
                  task_id: taskId,
                  lease_id: leaseId,
                  run_id: runId,
                  status: 'In review',
                  role: 'reviewer',
                  checkpoint: 'Ready for review',
                })
                await new Promise((r) => setTimeout(r, 15))
                return { exitCode: 0 }
              }
              // Second developer turn: finish ENG-1 -> unblocks ENG-2
              await workerClient.callTool('handoff', {
                project_id: board.projectId,
                board_id: board.boardId,
                task_id: taskId,
                lease_id: leaseId,
                run_id: runId,
                status: 'Done',
                role: 'developer',
                checkpoint: 'Addressed review feedback',
              })
              await new Promise((r) => setTimeout(r, 15))
              return { exitCode: 0 }
            }

            if (taskId === 't-1' && role === 'reviewer') {
              // Request changes: hand back to developer, delayed exit
              await workerClient.callTool('handoff', {
                project_id: board.projectId,
                board_id: board.boardId,
                task_id: taskId,
                lease_id: leaseId,
                run_id: runId,
                status: 'Ready',
                role: 'developer',
                checkpoint: 'Changes requested',
              })
              await new Promise((r) => setTimeout(r, 15))
              return { exitCode: 0 }
            }

            if (taskId === 't-2' && role === 'developer') {
              await workerClient.callTool('handoff', {
                project_id: board.projectId,
                board_id: board.boardId,
                task_id: taskId,
                lease_id: leaseId,
                run_id: runId,
                status: 'Done',
                role: 'developer',
                checkpoint: 'Dependent completed',
              })
              resolveAllDone()
              return { exitCode: 0 }
            }

            return { exitCode: 1 }
          },
        }
      },
    })

    const runPromise = runner.run(controller.signal)
    await allDone
    controller.abort()
    board.closeStreams()
    await runPromise

    expect(dispatches).toEqual([
      'ENG-1:developer',
      'ENG-1:reviewer',
      'ENG-1:developer',
      'ENG-2:developer',
    ])
    expect(board.getTask('t-1')?.status).toBe('Done')
    expect(board.getTask('t-2')?.status).toBe('Done')
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(runner.getTrippedCircuitBreakers()).toHaveLength(0)
    expect(
      board.toolCalls.some(
        (call) => call.name === 'list_tasks' && call.args['claimable_only'] === true,
      ),
    ).toBe(true)
  })

  it('never dispatches blocked tasks during claimable_only drain', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-prereq',
          key: 'ENG-10',
          title: 'Waiting prerequisite',
          status: 'Backlog',
          role: 'developer',
        },
        {
          id: 't-blocked',
          key: 'ENG-11',
          title: 'Blocked dependent',
          status: 'Ready',
          role: 'developer',
          prerequisites: ['t-prereq'],
        },
      ],
    })
    server.use(...board.createHandlers())

    const launched: string[] = []
    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'codex', max_concurrency: 2, worktree: true } },
      worktreeProvider: makeMemoryWorktreeProvider(true),
      spawner: (spec) => {
        launched.push(spec.env['SUPERSONIC_TASK_KEY'] ?? '')
        return { waitForExit: async () => ({ exitCode: 0 }) }
      },
    })

    expect(await runner.drainAllRoles()).toBe(0)
    await runner.waitForIdle()
    expect(launched).toEqual([])
    expect(
      board.toolCalls.some(
        (call) => call.name === 'list_tasks' && call.args['claimable_only'] === true,
      ),
    ).toBe(true)
  })

  it('trips per-(taskId, role) circuit breaker on repeated no-op exit 0 instead of spinning', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-noop',
          key: 'ENG-20',
          title: 'Task where worker exits without claiming',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(true)
    const logs: string[] = []
    let launchCount = 0
    let nowMs = 10_000

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
      cooldownMs: 1_000,
      circuitBreakerBackoffMs: 300_000,
      worktreeProvider: wt,
      now: () => nowMs,
      spawner: () => {
        launchCount += 1
        return {
          waitForExit: async () => ({ exitCode: 0 }),
        }
      },
      onLog: (msg) => {
        logs.push(msg)
      },
    })

    // First no-op exit: does not claim or advance cursor
    expect(await runner.drainAllRoles()).toBe(1)
    await runner.waitForIdle()
    expect(launchCount).toBe(1)
    expect(logs.some((line) => line.includes('after handoff'))).toBe(false)
    expect(runner.getTrippedCircuitBreakers()).toHaveLength(0)

    // Second no-op exit after cooldown: trips circuit breaker with TUI warning
    nowMs += 5_000
    expect(await runner.drainAllRoles()).toBe(1)
    await runner.waitForIdle()
    expect(launchCount).toBe(2)
    expect(runner.getTrippedCircuitBreakers()).toHaveLength(1)
    expect(logs.some((line) => line.includes('Warning: circuit breaker tripped'))).toBe(true)
    expect(logs.some((line) => line.includes('after handoff'))).toBe(false)

    // Third attempt while breaker is open: refused without spawning
    nowMs += 5_000
    expect(await runner.drainAllRoles()).toBe(0)
    await runner.waitForIdle()
    expect(launchCount).toBe(2)
  })

  it('handles concurrent claim race (task_locked) cleanly without pausing role or tripping circuit breaker', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-race',
          key: 'ENG-30',
          title: 'Contested task',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(true)
    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const logs: string[] = []
    let claimOutcome = ''

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
      worktreeProvider: wt,
      spawner: (spec) => {
        const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        return {
          waitForExit: async () => {
            // Simulate another worker winning the claim race first
            board.claimTask(taskId, 'external-winner-run')
            const res = await workerClient.claimTask(board.projectId, board.boardId, taskId, runId)
            claimOutcome = res.outcome ?? ''
            return { exitCode: 0 }
          },
        }
      },
      onLog: (msg) => {
        logs.push(msg)
      },
    })

    expect(await runner.drainAllRoles()).toBe(1)
    await runner.waitForIdle()

    expect(claimOutcome).toBe('task_locked')
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(runner.getTrippedCircuitBreakers()).toHaveLength(0)
    expect(wt.removedPaths).toEqual(['/tmp/repo/.supersonic/worktrees/ENG-30'])
    expect(logs.some((line) => line.includes('external-winner-run'))).toBe(true)
  })
})

describe('AutonomousQueueRunner interactive PTY lifecycle (stateful FakeBoard + fake PTY)', () => {
  interface FakePtyHandle {
    readonly spec: AgentLaunchSpec
    readonly killedSignals: Array<NodeJS.Signals | number | undefined>
    exit: (exitCode: number | null, stderr?: string) => void
  }

  function createFakeInteractiveSpawner() {
    const handles: FakePtyHandle[] = []
    const spawner = (spec: AgentLaunchSpec) => {
      let resolveExit!: (exit: {
        exitCode: number | null
        signal?: string | null
        stderr?: string | null
      }) => void
      const exitPromise = new Promise<{
        exitCode: number | null
        signal?: string | null
        stderr?: string | null
      }>((res) => {
        resolveExit = res
      })
      const killedSignals: Array<NodeJS.Signals | number | undefined> = []
      const fake: FakePtyHandle = {
        spec,
        killedSignals,
        exit: (exitCode, stderr) => {
          resolveExit({ exitCode, signal: null, ...(stderr ? { stderr } : {}) })
        },
      }
      handles.push(fake)
      const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? 'task'
      const runId = spec.env['SUPERSONIC_RUN_ID'] ?? 'run'
      return {
        pid: 10_000 + handles.length,
        interactive: spec.mode === 'interactive',
        target: {
          host: spec.mode === 'interactive' ? ('pty' as const) : ('headless' as const),
          target: `${taskKey}-${runId.slice(0, 8)}`,
          logPath: `/tmp/repo/.supersonic/runs/${taskKey}-${runId.slice(0, 8)}.log`,
          backend: spec.mode === 'interactive' ? ('bun-pty' as const) : ('headless' as const),
        },
        kill: (sig?: NodeJS.Signals | number) => {
          killedSignals.push(sig)
          resolveExit({ exitCode: 0, signal: typeof sig === 'string' ? sig : 'SIGTERM' })
        },
        waitForExit: () => exitPromise,
      }
    }
    return { handles, spawner }
  }

  it('claim -> handoff frees concurrency slot immediately, auto-closes idle PTY, preserves worktree, and drains next role', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-pty-1',
          key: 'ENG-253',
          title: 'Universal PTY spawner',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(true)
    const { handles, spawner } = createFakeInteractiveSpawner()
    const statuses: string[] = []
    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo',
      roles: {
        developer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
        reviewer: { agent: 'codex', max_concurrency: 1, worktree: true },
      },
      interactivePollIntervalMs: 60_000,
      unclaimedStartupTimeoutMs: 90_000,
      worktreeProvider: wt,
      spawner,
      onStatusChange: (s) => statuses.push(s),
    })

    expect(await runner.drainAllRoles()).toBe(1)
    expect(handles).toHaveLength(1)
    expect(handles[0]?.spec.mode).toBe('interactive')
    expect(runner.getActiveSlots()).toHaveLength(1)

    const runId = handles[0]!.spec.env['SUPERSONIC_RUN_ID']!

    // 1. Agent claims task -> board.updated notifies runner -> PTY stays alive
    const claimRes = await workerClient.claimTask(board.projectId, board.boardId, 't-pty-1', runId)
    expect(claimRes.outcome).toBe('claimed')
    const claimEvt = board.emitBoardUpdated(board.getTask('t-pty-1')!)
    await runner.handleWorkspaceEvent(claimEvt)
    // Wait a tick for async readTask confirmation
    await new Promise((r) => setTimeout(r, 25))
    expect(handles[0]!.killedSignals).toEqual([])
    expect(runner.getActiveSlots()).toHaveLength(1)

    // 2. Agent hands off to reviewer in In review (PTY process itself stays idle/open!)
    await workerClient.callTool('handoff', {
      project_id: board.projectId,
      board_id: board.boardId,
      task_id: 't-pty-1',
      lease_id: claimRes.lease_id!,
      run_id: runId,
      status: 'In review',
      role: 'reviewer',
      checkpoint: 'PR opened and verified',
    })

    // Deliver the board.updated event to the runner
    const boardEvents = board.getEvents().filter((e) => e.event === 'board.updated')
    const lastBoardEvt = boardEvents[boardEvents.length - 1]!
    await runner.handleWorkspaceEvent(lastBoardEvt)

    // Wait for developer slot completion + reviewer drain
    await new Promise((r) => setTimeout(r, 50))

    // Developer PTY was auto-closed, slot freed, worktree preserved, and reviewer was dispatched!
    expect(handles[0]!.killedSignals).toEqual(['SIGTERM'])
    expect(wt.removedPaths).toEqual([])
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(statuses).toContain('done')
    expect(handles).toHaveLength(2)
    expect(handles[1]!.spec.env['SUPERSONIC_ROLE']).toBe('reviewer')

    // Complete reviewer handoff so waitForIdle settles
    const revRunId = handles[1]!.spec.env['SUPERSONIC_RUN_ID']!
    const revClaim = await workerClient.claimTask(
      board.projectId,
      board.boardId,
      't-pty-1',
      revRunId,
    )
    await workerClient.callTool('handoff', {
      project_id: board.projectId,
      board_id: board.boardId,
      task_id: 't-pty-1',
      lease_id: revClaim.lease_id!,
      run_id: revRunId,
      status: 'Done',
      checkpoint: 'Approved',
    })
    const doneEvts = board.getEvents().filter((e) => e.event === 'board.updated')
    await runner.handleWorkspaceEvent(doneEvts[doneEvts.length - 1]!)
    await runner.waitForIdle()
    expect(wt.removedPaths).toEqual([])
  })

  it('unclaimed ~90s startup timeout preserves PTY and worktree and pauses role', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-timeout',
          key: 'ENG-254',
          title: 'Stuck startup task',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(true)
    const { handles, spawner } = createFakeInteractiveSpawner()
    const statuses: Array<{ state: string; reason?: string }> = []
    let nowMs = 1_000

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'claude-code', max_concurrency: 1, worktree: true } },
      unclaimedStartupTimeoutMs: 40,
      interactivePollIntervalMs: 60_000,
      worktreeProvider: wt,
      spawner,
      now: () => nowMs,
      onStatusChange: (state, meta) =>
        statuses.push({ state, ...(meta?.reason ? { reason: meta.reason } : {}) }),
    })

    expect(await runner.drainAllRoles()).toBe(1)
    expect(handles).toHaveLength(1)

    // Advance logical clock past the 90s/configured startup window without claiming
    nowMs += 90_000
    await runner.waitForIdle()

    // PTY MUST NOT be auto-closed; worktree MUST be preserved; role MUST be paused!
    expect(handles[0]!.killedSignals).toEqual([])
    expect(wt.removedPaths).toEqual([])
    expect(runner.getActiveSlots()).toHaveLength(0)
    const paused = runner.getPausedRoles()
    expect(paused).toHaveLength(1)
    expect(paused[0]?.reason).toBe('unclaimed_timeout')
    expect(paused[0]?.ptyPreserved).toBe(true)
    expect(paused[0]?.worktreePath).toBe('/tmp/repo/.supersonic/worktrees/ENG-254')
    expect(statuses).toContainEqual({ state: 'blocked', reason: 'unclaimed_timeout' })
  })

  it('lease expiry preserves PTY and worktree and pauses role', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-expire',
          key: 'ENG-255',
          title: 'Lease expiry task',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(true)
    const { handles, spawner } = createFakeInteractiveSpawner()
    const statuses: Array<{ state: string; reason?: string }> = []
    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
      interactivePollIntervalMs: 60_000,
      unclaimedStartupTimeoutMs: 90_000,
      worktreeProvider: wt,
      spawner,
      onStatusChange: (state, meta) =>
        statuses.push({ state, ...(meta?.reason ? { reason: meta.reason } : {}) }),
    })

    expect(await runner.drainAllRoles()).toBe(1)
    const runId = handles[0]!.spec.env['SUPERSONIC_RUN_ID']!

    // 1. Agent claims task -> runner observes lease_run === runId (claimedSeen = true)
    await workerClient.claimTask(board.projectId, board.boardId, 't-expire', runId)
    await runner.handleWorkspaceEvent(board.emitBoardUpdated(board.getTask('t-expire')!))
    await new Promise((r) => setTimeout(r, 25))
    expect(runner.getPausedRoles()).toHaveLength(0)

    // 2. Lease expires without handoff (task remains in "In progress" with leased: false)
    board.expireLease('t-expire')
    const evts = board.getEvents().filter((e) => e.event === 'board.updated')
    await runner.handleWorkspaceEvent(evts[evts.length - 1]!)
    await runner.waitForIdle()

    // PTY MUST NOT be auto-closed; worktree preserved; role paused with lease_expired!
    expect(handles[0]!.killedSignals).toEqual([])
    expect(wt.removedPaths).toEqual([])
    const paused = runner.getPausedRoles()
    expect(paused).toHaveLength(1)
    expect(paused[0]?.reason).toBe('lease_expired')
    expect(paused[0]?.ptyPreserved).toBe(true)
    expect(statuses).toContainEqual({ state: 'blocked', reason: 'lease_expired' })
  })

  it('crash without handoff preserves PTY state and worktree and pauses role', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-crash',
          key: 'ENG-256',
          title: 'Crashing interactive task',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(true)
    const { handles, spawner } = createFakeInteractiveSpawner()
    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'antigravity', max_concurrency: 1, worktree: true } },
      interactivePollIntervalMs: 60_000,
      unclaimedStartupTimeoutMs: 90_000,
      worktreeProvider: wt,
      spawner,
    })

    expect(await runner.drainAllRoles()).toBe(1)
    const runId = handles[0]!.spec.env['SUPERSONIC_RUN_ID']!
    await workerClient.claimTask(board.projectId, board.boardId, 't-crash', runId)

    // Interactive PTY crashes with exitCode 1 without calling handoff
    handles[0]!.exit(1, 'Error: segmentation fault')
    await runner.waitForIdle()

    expect(handles[0]!.killedSignals).toEqual([])
    expect(wt.removedPaths).toEqual([])
    const paused = runner.getPausedRoles()
    expect(paused).toHaveLength(1)
    expect(paused[0]?.reason).toBe('crash_without_handoff')
    expect(paused[0]?.ptyPreserved).toBe(true)
    expect(paused[0]?.lastStderrLine).toContain('segmentation fault')
  })

  it('headless fallback uses exit-driven lifecycle and removes clean worktree on handoff', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-headless',
          key: 'ENG-257',
          title: 'Headless fallback task',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(true)
    const { handles, spawner } = createFakeInteractiveSpawner()
    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo',
      headless: true,
      roles: { developer: { agent: 'pi', max_concurrency: 1, worktree: true } },
      worktreeProvider: wt,
      spawner,
    })

    expect(await runner.drainAllRoles()).toBe(1)
    expect(handles).toHaveLength(1)
    expect(handles[0]!.spec.mode).toBe('headless')
    expect(handles[0]!.spec.args).toContain('-p')

    const runId = handles[0]!.spec.env['SUPERSONIC_RUN_ID']!
    const claimRes = await workerClient.claimTask(
      board.projectId,
      board.boardId,
      't-headless',
      runId,
    )
    await workerClient.callTool('handoff', {
      project_id: board.projectId,
      board_id: board.boardId,
      task_id: 't-headless',
      lease_id: claimRes.lease_id!,
      run_id: runId,
      status: 'Done',
      checkpoint: 'Headless run completed',
    })

    // Exit-driven: slot stays active until headless process exits
    expect(runner.getActiveSlots()).toHaveLength(1)
    handles[0]!.exit(0)
    await runner.waitForIdle()

    expect(runner.getActiveSlots()).toHaveLength(0)
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(wt.removedPaths).toEqual(['/tmp/repo/.supersonic/worktrees/ENG-257'])
  })
})
