import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { buildAgentResumeSpec, type AgentLaunchSpec } from './agent-clients'
import type { WorkspaceEvent } from './events'
import { buildWorkerLogPath, createHeadlessSpawner } from './host-spawner'
import { McpClient } from './mcp-client'
import { listWorkerRunManifests, type WorkerRunManifest } from './run-manifests'
import {
  AutonomousQueueRunner,
  defaultAgentSpawner,
  extractLastStderrLine,
  redactStderrSecrets,
} from './runner'
import { FakeBoard, FakeProject } from './testing/fake-board'
import {
  createSupersonicHandlers,
  createTestServer,
  DEFAULT_MCP_ENDPOINT,
  McpJsonRpcBodySchema,
} from './testing/msw'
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

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${String(timeoutMs)}ms waiting for condition`)
    }
    await new Promise((r) => setTimeout(r, 10))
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
      permissions: 'auto',
      command: process.execPath,
      args: ['-e', 'console.error("first line"); console.error("fatal boom"); process.exit(2)'],
      cwd: process.cwd(),
      env: {},
      prompt: '',
      mcpConfigured: true,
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
        target: {
          host: 'headless' as const,
          target: `/tmp/repo/.supersonic/runs/${taskKey}-${runId.slice(0, 8)}.log`,
          logPath: `/tmp/repo/.supersonic/runs/${taskKey}-${runId.slice(0, 8)}.log`,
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

  it('headless-first lifecycle: claim -> handoff -> exit removes clean worktree and drains next role', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-hl-1',
          key: 'ENG-262',
          title: 'Headless-first runner',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(true)
    const { handles, spawner } = createFakeInteractiveSpawner()
    const statuses: string[] = []
    const logs: string[] = []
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
      worktreeProvider: wt,
      spawner,
      onLog: (msg) => logs.push(msg),
      onStatusChange: (s) => statuses.push(s),
    })

    expect(await runner.drainAllRoles()).toBe(1)
    expect(handles).toHaveLength(1)
    expect(handles[0]?.spec.command).toBe('claude')
    expect(handles[0]?.spec.args).toContain('--print')
    expect(runner.getActiveSlots()).toHaveLength(1)

    const runId = handles[0]!.spec.env['SUPERSONIC_RUN_ID']!
    const claimRes = await workerClient.claimTask(board.projectId, board.boardId, 't-hl-1', runId)
    expect(claimRes.outcome).toBe('claimed')

    await workerClient.callTool('handoff', {
      project_id: board.projectId,
      board_id: board.boardId,
      task_id: 't-hl-1',
      lease_id: claimRes.lease_id!,
      run_id: runId,
      status: 'In review',
      role: 'reviewer',
      checkpoint: 'PR opened and verified',
    })

    // Exit-driven FSM: slot remains active until the headless process exits
    expect(runner.getActiveSlots()).toHaveLength(1)
    handles[0]!.exit(0)
    await waitFor(() => handles.length >= 2)

    expect(wt.removedPaths).toEqual(['/tmp/repo/.supersonic/worktrees/ENG-262'])
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(statuses).toContain('done')
    expect(handles).toHaveLength(2)
    expect(handles[1]!.spec.command).toBe('codex')
    expect(handles[1]!.spec.args[0]).toBe('exec')
    expect(handles[1]!.spec.env['SUPERSONIC_ROLE']).toBe('reviewer')

    // Complete reviewer handoff so waitForIdle settles
    const revRunId = handles[1]!.spec.env['SUPERSONIC_RUN_ID']!
    const revClaim = await workerClient.claimTask(
      board.projectId,
      board.boardId,
      't-hl-1',
      revRunId,
    )
    await workerClient.callTool('handoff', {
      project_id: board.projectId,
      board_id: board.boardId,
      task_id: 't-hl-1',
      lease_id: revClaim.lease_id!,
      run_id: revRunId,
      status: 'Done',
      checkpoint: 'Approved',
    })
    handles[1]!.exit(0)
    await runner.waitForIdle()
    expect(runner.getActiveSlots()).toHaveLength(0)
  })

  it('preserves dirty worktree on handoff and preserves worktree + pauses role on crash without handoff', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-dirty',
          key: 'ENG-263',
          title: 'Dirty worktree handoff',
          status: 'Ready',
          role: 'developer',
        },
        {
          id: 't-crash',
          key: 'ENG-264',
          title: 'Crashing headless task',
          status: 'Ready',
          role: 'reviewer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const dirtyWt = makeMemoryWorktreeProvider(false)
    const { handles, spawner } = createFakeInteractiveSpawner()
    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo',
      roles: {
        developer: { agent: 'pi', max_concurrency: 1, worktree: true },
        reviewer: { agent: 'antigravity', max_concurrency: 1, worktree: true },
      },
      worktreeProvider: dirtyWt,
      spawner,
    })

    expect(await runner.drainAllRoles()).toBe(2)
    expect(handles).toHaveLength(2)

    const devHandle = handles.find((h) => h.spec.env['SUPERSONIC_TASK_KEY'] === 'ENG-263')!
    const revHandle = handles.find((h) => h.spec.env['SUPERSONIC_TASK_KEY'] === 'ENG-264')!

    const devRunId = devHandle.spec.env['SUPERSONIC_RUN_ID']!
    const devClaim = await workerClient.claimTask(
      board.projectId,
      board.boardId,
      't-dirty',
      devRunId,
    )
    await workerClient.callTool('handoff', {
      project_id: board.projectId,
      board_id: board.boardId,
      task_id: 't-dirty',
      lease_id: devClaim.lease_id!,
      run_id: devRunId,
      status: 'Done',
      checkpoint: 'Handed off with dirty files',
    })
    devHandle.exit(0)

    const revRunId = revHandle.spec.env['SUPERSONIC_RUN_ID']!
    await workerClient.claimTask(board.projectId, board.boardId, 't-crash', revRunId)
    revHandle.exit(1, 'Error: segmentation fault')

    await runner.waitForIdle()

    // Dirty worktree is preserved even on handoff; crashed worktree is preserved and role paused
    expect(dirtyWt.removedPaths).toEqual([])
    const paused = runner.getPausedRoles()
    expect(paused).toHaveLength(1)
    expect(paused[0]?.role).toBe('reviewer')
    expect(paused[0]?.reason).toBe('crash_without_handoff')
    expect(paused[0]?.lastStderrLine).toContain('segmentation fault')
  })

  it('deduplicates MCP setup hints per (agent, session) and logs worktree branch reuse notices (ENG-299)', async () => {
    const board = new FakeBoard({
      tasks: [
        { id: 't-1', key: 'ENG-310', title: 'First task', status: 'Ready', role: 'developer' },
        { id: 't-2', key: 'ENG-311', title: 'Second task', status: 'Ready', role: 'developer' },
      ],
    })
    server.use(...board.createHandlers())

    const logs: string[] = []
    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/nonexistent-repo-for-mcp-hint',
      homeDir: '/tmp/nonexistent-home-for-mcp-hint',
      roles: { developer: { agent: 'claude-code', max_concurrency: 2, worktree: true } },
      worktreeProvider: {
        async ensureWorktree(opts) {
          return {
            path: `/tmp/wt/${opts.taskKey}`,
            branch: `supersonic/${opts.taskKey.toLowerCase()}`,
            inPlace: false,
            created: true,
            bootstrapped: false,
            ...(opts.taskKey === 'ENG-310'
              ? { notice: 'Reused existing branch supersonic/eng-310 (2 ahead, 1 behind main)' }
              : {}),
          }
        },
        async isClean() {
          return true
        },
        async removeWorktree() {
          return { removed: true }
        },
      },
      spawner: () => ({
        waitForExit: async () => ({ exitCode: 0, signal: 'DETACHED' }),
      }),
      onLog: (msg) => logs.push(msg),
    })

    expect(await runner.drainAllRoles()).toBe(2)
    await runner.waitForIdle()

    // MCP setup hint emitted only once for claude-code across both dispatches
    const hintLogs = logs.filter((l) => l.includes('No Supersonic MCP config detected'))
    expect(hintLogs).toHaveLength(1)

    // Worktree branch reuse notice is surfaced in runner activity logs
    expect(logs).toContain(
      'ENG-310: Reused existing branch supersonic/eng-310 (2 ahead, 1 behind main)',
    )
  })

  it('retries transient 502/network errors on post-exit readTask and completes handoff without pausing role (ENG-310)', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-306',
          key: 'ENG-306',
          title: 'Task exiting during deploy 502 window',
          status: 'Ready',
          role: 'developer',
        },
        {
          id: 't-307',
          key: 'ENG-307',
          title: 'Next queued developer task',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })

    let readAttempts = 0
    server.use(
      http.get('https://gosupersonic.sh/api/v1/projects/:projectId/tasks/:taskId', ({ params }) => {
        const taskId = String(params['taskId'] ?? '')
        if (taskId === 't-306') {
          readAttempts += 1
          if (readAttempts === 1) {
            return new HttpResponse('<html>502 Bad Gateway</html>', { status: 502 })
          }
          if (readAttempts === 2) {
            return HttpResponse.error()
          }
        }
        return HttpResponse.json(board.readTask(taskId))
      }),
      ...board.createHandlers(),
    )

    const wt = makeMemoryWorktreeProvider(true)
    const { handles, spawner } = createFakeInteractiveSpawner()
    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const logs: string[] = []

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
      observationRetryDelaysMs: [5, 10, 15],
      worktreeProvider: wt,
      spawner,
      onLog: (msg) => logs.push(msg),
    })

    expect(await runner.drainAllRoles()).toBe(1)
    expect(handles).toHaveLength(1)

    const runId = handles[0]!.spec.env['SUPERSONIC_RUN_ID']!
    const claim = await workerClient.claimTask(board.projectId, board.boardId, 't-306', runId)
    await workerClient.callTool('handoff', {
      project_id: board.projectId,
      board_id: board.boardId,
      task_id: 't-306',
      lease_id: claim.lease_id!,
      run_id: runId,
      status: 'In review',
      role: 'reviewer',
      checkpoint: 'Ready for review',
    })

    // Worker exits during transient 502 + network error window -> retries succeed on 3rd attempt
    handles[0]!.exit(0)
    await waitFor(() => handles.length >= 3)

    expect(readAttempts).toBe(3)
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(wt.removedPaths).toContain('/tmp/repo/.supersonic/worktrees/ENG-306')

    // Both reviewer (ENG-306) and next developer task (ENG-307) get dispatched without stalling!
    const dispatchedPairs = handles.map(
      (h) => `${h.spec.env['SUPERSONIC_TASK_KEY'] ?? ''}:${h.spec.env['SUPERSONIC_ROLE'] ?? ''}`,
    )
    expect(dispatchedPairs).toContain('ENG-306:reviewer')
    expect(dispatchedPairs).toContain('ENG-307:developer')

    // Complete remaining workers cleanly so waitForIdle settles
    for (const h of handles.slice(1)) {
      const hTaskId = h.spec.env['SUPERSONIC_TASK_ID']!
      const hRunId = h.spec.env['SUPERSONIC_RUN_ID']!
      const hClaim = await workerClient.claimTask(board.projectId, board.boardId, hTaskId, hRunId)
      await workerClient.callTool('handoff', {
        project_id: board.projectId,
        board_id: board.boardId,
        task_id: hTaskId,
        lease_id: hClaim.lease_id!,
        run_id: hRunId,
        status: 'Done',
        checkpoint: 'Completed',
      })
      h.exit(0)
    }
    await runner.waitForIdle()
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(runner.getActiveSlots()).toHaveLength(0)
  })

  it('does not permanently pause role when post-exit observation fails across all retries on exitCode 0 and re-drains once recovered (ENG-310)', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-outage-1',
          key: 'ENG-306',
          title: 'First task',
          status: 'Ready',
          role: 'developer',
        },
        {
          id: 't-outage-2',
          key: 'ENG-307',
          title: 'Queued task waiting for developer',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })

    let outageActive = true
    let readAttempts = 0
    server.use(
      http.get('https://gosupersonic.sh/api/v1/projects/:projectId/tasks/:taskId', ({ params }) => {
        const taskId = String(params['taskId'] ?? '')
        if (taskId === 't-outage-1' && outageActive) {
          readAttempts += 1
          return new HttpResponse('Bad Gateway', { status: 502 })
        }
        return HttpResponse.json(board.readTask(taskId))
      }),
      ...board.createHandlers(),
    )

    const wt = makeMemoryWorktreeProvider(true)
    const { handles, spawner } = createFakeInteractiveSpawner()
    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const logs: string[] = []
    const finishedManifests: Array<{ taskKey: string; status: string }> = []

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
      observationRetryDelaysMs: [5, 10, 15],
      observationRedrainDelayMs: 30,
      worktreeProvider: wt,
      spawner,
      onLog: (msg) => logs.push(msg),
      onRunFinished: (m) => finishedManifests.push({ taskKey: m.taskKey, status: m.status }),
    })

    expect(await runner.drainAllRoles()).toBe(1)
    const runId = handles[0]!.spec.env['SUPERSONIC_RUN_ID']!
    const claim = await workerClient.claimTask(board.projectId, board.boardId, 't-outage-1', runId)
    await workerClient.callTool('handoff', {
      project_id: board.projectId,
      board_id: board.boardId,
      task_id: 't-outage-1',
      lease_id: claim.lease_id!,
      run_id: runId,
      status: 'In review',
      role: 'reviewer',
      checkpoint: 'Done',
    })

    // Worker exits cleanly while API stays 502 past all 4 attempts
    handles[0]!.exit(0)
    await waitFor(() => handles.length >= 2)

    expect(readAttempts).toBe(4)
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(wt.removedPaths).toEqual([])
    expect(
      logs.some((line) => line.includes('could not verify post-exit task state for ENG-306')),
    ).toBe(true)
    expect(finishedManifests[0]).toEqual({ taskKey: 'ENG-306', status: 'needs_attention' })

    // Deferred re-drain picks up ENG-307 automatically because developer was NOT paused!
    expect(handles).toHaveLength(2)
    expect(handles[1]!.spec.env['SUPERSONIC_TASK_KEY']).toBe('ENG-307')

    outageActive = false
    const run2 = handles[1]!.spec.env['SUPERSONIC_RUN_ID']!
    const claim2 = await workerClient.claimTask(board.projectId, board.boardId, 't-outage-2', run2)
    await workerClient.callTool('handoff', {
      project_id: board.projectId,
      board_id: board.boardId,
      task_id: 't-outage-2',
      lease_id: claim2.lease_id!,
      run_id: run2,
      status: 'Done',
      checkpoint: 'Finished',
    })
    handles[1]!.exit(0)
    await runner.waitForIdle()
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(runner.getActiveSlots()).toHaveLength(0)
  })

  it('treats non-zero exit after confirmed handoff as handoff with warning, while non-zero exit without handoff still pauses role (ENG-310)', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-nz-ho',
          key: 'ENG-310',
          title: 'Exits 1 after handoff',
          status: 'Ready',
          role: 'developer',
        },
        {
          id: 't-nz-crash',
          key: 'ENG-311',
          title: 'Crashes without handoff',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(true)
    const { handles, spawner } = createFakeInteractiveSpawner()
    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const logs: string[] = []
    const statuses: string[] = []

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
      worktreeProvider: wt,
      spawner,
      onLog: (msg) => logs.push(msg),
      onStatusChange: (s) => statuses.push(s),
    })

    expect(await runner.drainAllRoles()).toBe(1)
    expect(handles).toHaveLength(1)
    const devRun1 = handles[0]!.spec.env['SUPERSONIC_RUN_ID']!
    const claim1 = await workerClient.claimTask(board.projectId, board.boardId, 't-nz-ho', devRun1)
    await workerClient.callTool('handoff', {
      project_id: board.projectId,
      board_id: board.boardId,
      task_id: 't-nz-ho',
      lease_id: claim1.lease_id!,
      run_id: devRun1,
      status: 'In review',
      role: 'reviewer',
      checkpoint: 'PR opened',
    })

    // Worker exits non-zero AFTER handoff succeeded -> resolves as handoff with warning, drains reviewer & next dev task
    handles[0]!.exit(1, 'post-handoff cleanup error')
    await waitFor(() => handles.length >= 3)

    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(wt.removedPaths).toContain('/tmp/repo/.supersonic/worktrees/ENG-310')
    expect(statuses).toContain('done')
    expect(
      logs.some(
        (line) =>
          line.includes('exited with code 1 after completing handoff') &&
          line.includes('ENG-310') &&
          line.includes('post-handoff cleanup error'),
      ),
    ).toBe(true)

    const revHandle = handles.find(
      (h) =>
        h.spec.env['SUPERSONIC_TASK_KEY'] === 'ENG-310' &&
        h.spec.env['SUPERSONIC_ROLE'] === 'reviewer',
    )
    const dev2Handle = handles.find(
      (h) =>
        h.spec.env['SUPERSONIC_TASK_KEY'] === 'ENG-311' &&
        h.spec.env['SUPERSONIC_ROLE'] === 'developer',
    )
    expect(revHandle).toBeDefined()
    expect(dev2Handle).toBeDefined()

    // Reviewer finishes ENG-310 normally
    const revRun = revHandle!.spec.env['SUPERSONIC_RUN_ID']!
    const revClaim = await workerClient.claimTask(board.projectId, board.boardId, 't-nz-ho', revRun)
    await workerClient.callTool('handoff', {
      project_id: board.projectId,
      board_id: board.boardId,
      task_id: 't-nz-ho',
      lease_id: revClaim.lease_id!,
      run_id: revRun,
      status: 'Done',
      checkpoint: 'LGTM',
    })
    revHandle!.exit(0)

    // Second developer task claims and crashes WITHOUT handing off -> pauses developer as expected
    const devRun2 = dev2Handle!.spec.env['SUPERSONIC_RUN_ID']!
    await workerClient.claimTask(board.projectId, board.boardId, 't-nz-crash', devRun2)
    dev2Handle!.exit(1, 'fatal crash before handoff')

    await runner.waitForIdle()

    const paused = runner.getPausedRoles()
    expect(paused).toHaveLength(1)
    expect(paused[0]?.role).toBe('developer')
    expect(paused[0]?.taskKey).toBe('ENG-311')
    expect(paused[0]?.reason).toBe('crash_without_handoff')
    expect(paused[0]?.lastStderrLine).toContain('fatal crash before handoff')
  })

  it('aborts post-exit observation retries immediately when runSignal aborts (ENG-310)', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-abort',
          key: 'ENG-315',
          title: 'Abort during retry backoff',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })

    let readAttempts = 0
    server.use(
      http.get('https://gosupersonic.sh/api/v1/projects/:projectId/tasks/:taskId', () => {
        readAttempts += 1
        return new HttpResponse('Service Unavailable', { status: 503 })
      }),
      ...board.createHandlers(),
    )

    const wt = makeMemoryWorktreeProvider(true)
    const { handles, spawner } = createFakeInteractiveSpawner()
    const controller = new AbortController()

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
      observationRetryDelaysMs: [10_000, 20_000],
      observationRedrainDelayMs: 10_000,
      worktreeProvider: wt,
      spawner,
    })

    const runPromise = runner.run(controller.signal)
    await waitFor(() => handles.length >= 1)
    expect(handles).toHaveLength(1)

    const startMs = Date.now()
    handles[0]!.exit(0)
    await waitFor(() => readAttempts >= 1)
    controller.abort()
    board.closeStreams()
    await runPromise

    // Aborted immediately instead of waiting 10s+ retry backoff
    expect(Date.now() - startMs).toBeLessThan(2_000)
    expect(readAttempts).toBe(1)
  })

  it('prevents zombie task dispatch when waitForIdleOnAbort is false and an in-flight worker finishes after runner stop (ENG-314)', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-312',
          key: 'ENG-312',
          title: 'In-flight worker when Runner OFF',
          status: 'Ready',
          role: 'developer',
        },
        {
          id: 't-313',
          key: 'ENG-313',
          title: 'Queued task that must not dispatch while Runner OFF',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(true)
    const { handles, spawner } = createFakeInteractiveSpawner()
    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const logs: string[] = []
    const finishedManifests: Array<{ taskKey: string; status: string; summary: string | null }> = []
    const controller = new AbortController()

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
      waitForIdleOnAbort: false,
      worktreeProvider: wt,
      spawner,
      onLog: (msg) => logs.push(msg),
      onRunFinished: (m) =>
        finishedManifests.push({
          taskKey: m.taskKey,
          status: m.status,
          summary: m.summary ?? null,
        }),
    })

    const runPromise = runner.run(controller.signal)
    await waitFor(() => handles.length === 1)
    expect(handles[0]!.spec.env['SUPERSONIC_TASK_KEY']).toBe('ENG-312')
    expect(runner.getActiveSlots()).toHaveLength(1)

    // Worker claims ENG-312 while runner is active
    const runId = handles[0]!.spec.env['SUPERSONIC_RUN_ID']!
    const claim = await workerClient.claimTask(board.projectId, board.boardId, 't-312', runId)
    expect(claim.outcome).toBe('claimed')

    // Operator stops runner (R:OFF) while ENG-312 is still in flight -> run() returns immediately
    controller.abort()
    board.closeStreams()
    await runPromise

    expect(runner.isStopped()).toBe(true)
    expect(runner.getActiveSlots()).toHaveLength(1)

    // Later, ENG-312 hands off to reviewer and exits cleanly while runner is OFF
    await workerClient.callTool('handoff', {
      project_id: board.projectId,
      board_id: board.boardId,
      task_id: 't-312',
      lease_id: claim.lease_id!,
      run_id: runId,
      status: 'In review',
      role: 'reviewer',
      checkpoint: 'PR opened and verified',
    })
    handles[0]!.exit(0)
    await runner.waitForIdle()

    // Worktree & slot cleaned up and manifest completed, with ZERO zombie dispatches!
    expect(runner.getActiveSlots()).toHaveLength(0)
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(wt.removedPaths).toEqual(['/tmp/repo/.supersonic/worktrees/ENG-312'])
    expect(finishedManifests).toEqual([
      { taskKey: 'ENG-312', status: 'completed', summary: 'Handed off (In review)' },
    ])
    expect(logs.some((line) => line.includes('Removed clean worktree for ENG-312'))).toBe(true)
    expect(handles).toHaveLength(1)

    // Subsequent drain / event calls on the stopped runner must also be strict no-ops
    expect(await runner.drainAllRoles()).toBe(0)
    expect(await runner.drainRole('developer')).toBe(0)
    expect(await runner.drainClaimableTasks('reviewer')).toBe(0)
    expect(await runner.handleWorkspaceEvent(claimableEvent('t-313', 'developer', 'ENG-313'))).toBe(
      false,
    )
    expect(await runner.handleClaimableEvent(claimableEvent('t-312', 'reviewer', 'ENG-312'))).toBe(
      false,
    )
    expect(handles).toHaveLength(1)
  })

  it('recovers from transient 502, SSE drop, and invalid_cursor via onError/onResync and dispatches newly Ready task without waiting for active worker exit (ENG-314)', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-312',
          key: 'ENG-312',
          title: 'Long-running worker',
          status: 'Ready',
          role: 'developer',
        },
        {
          id: 't-314',
          key: 'ENG-314',
          title: 'Task moved Backlog -> Ready during deploy outage',
          status: 'Backlog',
          role: 'developer',
        },
      ],
    })

    const encoder = new TextEncoder()
    let streamAttempts = 0
    let closeFirstStream: (() => void) | undefined
    let promotedDuringOutage = false
    let fourthStreamOpened = false

    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.clone().json())

        if (body.method === 'events/stream') {
          streamAttempts += 1
          if (streamAttempts === 1) {
            const stream = new ReadableStream<Uint8Array>({
              start(ctrl) {
                closeFirstStream = () => ctrl.close()
                ctrl.enqueue(encoder.encode('event: open\ndata: {"cursor":"evt-1"}\n\n'))
              },
            })
            return new HttpResponse(stream, {
              status: 200,
              headers: { 'content-type': 'text/event-stream; charset=utf-8' },
            })
          }
          if (streamAttempts === 2) {
            // Simulate backend deploy 502 Bad Gateway; promote ENG-314 while stream is down
            if (!promotedDuringOutage) {
              promotedDuringOutage = true
              const task314 = board.getTask('t-314')
              if (task314) {
                task314.status = 'Ready'
              }
            }
            return new HttpResponse('<html>502 Bad Gateway</html>', {
              status: 502,
              headers: { 'content-type': 'text/html' },
            })
          }
          if (streamAttempts === 3) {
            // Simulate invalid_cursor after deploy restart
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              error: {
                code: -32_602,
                message: 'invalid_cursor',
                data: { error: 'invalid_cursor' },
              },
            })
          }
          // 4th attempt: open fresh stream cleanly without replaying the missed Backlog -> Ready transition
          const stream = new ReadableStream<Uint8Array>({
            start(ctrl) {
              fourthStreamOpened = true
              ctrl.enqueue(encoder.encode('event: open\ndata: {"cursor":"evt-fresh"}\n\n'))
              request.signal.addEventListener(
                'abort',
                () => {
                  try {
                    ctrl.close()
                  } catch {
                    // Already closed
                  }
                },
                { once: true },
              )
            },
          })
          return new HttpResponse(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          })
        }

        return undefined
      }),
      ...board.createHandlers(),
    )

    const wt = makeMemoryWorktreeProvider(true)
    const { handles, spawner } = createFakeInteractiveSpawner()
    const logs: string[] = []
    const controller = new AbortController()

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo',
      roles: {
        developer: { agent: 'codex', max_concurrency: 2, worktree: true },
      },
      waitForIdleOnAbort: false,
      eventStreamOptions: {
        reconnectMinMs: 10,
        reconnectMaxMs: 25,
        reconnectJitterRatio: 0,
      },
      worktreeProvider: wt,
      spawner,
      onLog: (msg) => logs.push(msg),
    })

    const runPromise = runner.run(controller.signal)
    await waitFor(() => handles.length === 1)
    expect(handles[0]!.spec.env['SUPERSONIC_TASK_KEY']).toBe('ENG-312')

    // Drop the active SSE stream while ENG-312 remains running (never exits!)
    closeFirstStream?.()

    // Runner must recover from 502 + invalid_cursor, log via onError, resync via onResync,
    // and dispatch ENG-314 WITHOUT waiting for ENG-312 to exit!
    await waitFor(() => handles.length === 2 && fourthStreamOpened, 3_000)

    expect(streamAttempts).toBeGreaterThanOrEqual(4)
    expect(handles.map((h) => h.spec.env['SUPERSONIC_TASK_KEY'])).toEqual(['ENG-312', 'ENG-314'])
    expect(runner.isStopped()).toBe(false)
    expect(logs.some((line) => line.includes('Event stream error') && line.includes('502'))).toBe(
      true,
    )
    expect(
      logs.some((line) => line.includes('Event stream error') && line.includes('invalid_cursor')),
    ).toBe(true)
    expect(logs.some((line) => line.includes('Event stream resynced'))).toBe(true)

    controller.abort()
    board.closeStreams()
    await runPromise
    expect(runner.isStopped()).toBe(true)
  })

  it('stays alive via onFallbackTick instead of silently stopping when events/* returns -32601 unsupported (ENG-314)', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-320',
          key: 'ENG-320',
          title: 'Claimable after unsupported fallback tick',
          status: 'Backlog',
          role: 'developer',
        },
      ],
    })

    let unsupportedCalls = 0
    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.clone().json())

        if (body.method === 'events/stream' || body.method === 'events/poll') {
          unsupportedCalls += 1
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            error: { code: -32_601, message: 'Method not found' },
          })
        }
        return undefined
      }),
      ...board.createHandlers(),
    )

    const wt = makeMemoryWorktreeProvider(true)
    const { handles, spawner } = createFakeInteractiveSpawner()
    const logs: string[] = []
    const controller = new AbortController()
    let runExited = false

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo',
      roles: {
        developer: { agent: 'codex', max_concurrency: 1, worktree: true },
      },
      waitForIdleOnAbort: false,
      eventStreamOptions: {
        fallbackPollMs: 15,
      },
      worktreeProvider: wt,
      spawner,
      onLog: (msg) => logs.push(msg),
    })

    const runPromise = runner.run(controller.signal).finally(() => {
      runExited = true
    })

    await waitFor(() => unsupportedCalls >= 2)
    // Runner must NOT have silently exited on -32601!
    expect(runExited).toBe(false)
    expect(runner.isStopped()).toBe(false)
    expect(logs.some((line) => line.includes('Event stream error'))).toBe(true)

    // Promote ENG-320 to Ready -> onFallbackTick drains and dispatches it
    const task320 = board.getTask('t-320')
    if (task320) {
      task320.status = 'Ready'
    }
    await waitFor(() => handles.length === 1, 2_000)
    expect(handles[0]!.spec.env['SUPERSONIC_TASK_KEY']).toBe('ENG-320')

    controller.abort()
    await runPromise
    expect(runExited).toBe(true)
  })

  it('aborts in-flight dispatch cleanly without spawning when stopped during ensureWorktree (ENG-314)', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-race-stop',
          key: 'ENG-321',
          title: 'Stop during worktree prep',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    let releaseWorktree!: () => void
    let ensureStarted = false
    const { handles, spawner } = createFakeInteractiveSpawner()

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo',
      roles: {
        developer: { agent: 'codex', max_concurrency: 1, worktree: true },
      },
      worktreeProvider: {
        async ensureWorktree(opts) {
          ensureStarted = true
          await new Promise<void>((resolve) => {
            releaseWorktree = resolve
          })
          return {
            path: `/tmp/repo/.supersonic/worktrees/${opts.taskKey}`,
            inPlace: false,
            created: true,
            bootstrapped: false,
          }
        },
        async isClean() {
          return true
        },
        async removeWorktree() {
          return { removed: true }
        },
      },
      spawner,
    })

    const drainPromise = runner.drainAllRoles()
    await waitFor(() => ensureStarted)
    runner.stop()
    releaseWorktree()

    expect(await drainPromise).toBe(0)
    expect(handles).toHaveLength(0)
    expect(runner.getActiveSlots()).toHaveLength(0)
  })
})

describe('AutonomousQueueRunner multi-board stateful FakeProject lifecycle (ENG-317)', () => {
  it('opens a single project-scoped SSE stream omitting board_id when watching >1 board, routes events by payload.board_id, and honors per-role worktree settings', async () => {
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const engBoard = new FakeBoard({
      projectId,
      boardId: 'b-eng',
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer', 'reviewer'],
      tasks: [
        { id: 't-eng-1', key: 'ENG-1', title: 'Build runner', status: 'Ready', role: 'developer' },
      ],
    })
    const cntBoard = new FakeBoard({
      projectId,
      boardId: 'b-cnt',
      boardName: 'Content',
      boardKey: 'CNT',
      roles: ['writer'],
      tasks: [
        { id: 't-cnt-1', key: 'CNT-1', title: 'Draft post', status: 'Ready', role: 'writer' },
      ],
    })
    const unwatchedBoard = new FakeBoard({
      projectId,
      boardId: 'b-ops',
      boardName: 'Ops',
      boardKey: 'OPS',
      roles: ['operator'],
      tasks: [
        {
          id: 't-ops-1',
          key: 'OPS-1',
          title: 'Ignored ops task',
          status: 'Ready',
          role: 'operator',
        },
      ],
    })

    const project = new FakeProject({
      projectId,
      boards: [engBoard, cntBoard, unwatchedBoard],
    })
    server.use(...project.createHandlers())

    const wt = makeMemoryWorktreeProvider(true)
    const launched: AgentLaunchSpec[] = []
    const logs: string[] = []
    const mcpClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const controller = new AbortController()

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId,
      boards: [
        {
          boardId: 'b-eng',
          boardKey: 'ENG',
          boardName: 'Engineering',
          roles: {
            developer: { agent: 'codex', max_concurrency: 1, worktree: true },
            reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
          },
        },
        {
          boardId: 'b-cnt',
          boardKey: 'CNT',
          boardName: 'Content',
          roles: {
            writer: { agent: 'opencode', max_concurrency: 1, worktree: false },
          },
        },
      ],
      repoRoot: '/tmp/shared-repo',
      cooldownMs: 1_000,
      worktreeProvider: wt,
      onLog: (msg) => {
        logs.push(msg)
      },
      spawner: (spec) => {
        launched.push(spec)
        const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        const boardId = spec.prompt.includes('b-cnt') ? 'b-cnt' : 'b-eng'
        return {
          waitForExit: async () => {
            const claim = await mcpClient.claimTask(projectId, boardId, taskId, runId)
            if (claim.outcome === 'claimed' && claim.lease_id) {
              await mcpClient.callTool('handoff', {
                project_id: projectId,
                board_id: boardId,
                task_id: taskId,
                lease_id: claim.lease_id,
                run_id: runId,
                status: 'Done',
                role: boardId === 'b-cnt' ? 'writer' : 'developer',
                checkpoint: `Done ${taskId}`,
              })
            }
            return { exitCode: 0 }
          },
        }
      },
    })

    const runPromise = runner.run(controller.signal)

    // Initial drain dispatches both ENG-1 (worktree: true) and CNT-1 (worktree: false)
    await waitFor(() => launched.length >= 2)
    await waitFor(
      () =>
        engBoard.getTask('t-eng-1')?.status === 'Done' &&
        cntBoard.getTask('t-cnt-1')?.status === 'Done',
    )

    // Single project-scoped SSE subscription omitting board_id
    expect(project.streamRequests).toHaveLength(1)
    expect(project.streamRequests[0]?.arguments).toEqual({ project_id: projectId })

    // Live SSE task.claimable on ENG, CNT, and unwatched OPS + task.human_gated on CNT
    const eng2 = engBoard.addTask({
      id: 't-eng-2',
      key: 'ENG-2',
      title: 'Live SSE eng task',
      status: 'Ready',
      role: 'developer',
    })
    const cnt2 = cntBoard.addTask({
      id: 't-cnt-2',
      key: 'CNT-2',
      title: 'Live SSE cnt task',
      status: 'Ready',
      role: 'writer',
    })
    const cntHuman = cntBoard.addTask({
      id: 't-cnt-human',
      key: 'CNT-3',
      title: 'Human approval required',
      status: 'Ready',
      assignee_kind: 'human',
      role: null,
    })

    unwatchedBoard.emitTaskClaimable(unwatchedBoard.getTask('t-ops-1')!)
    cntBoard.emitTaskHumanGated(cntHuman)
    engBoard.emitTaskClaimable(eng2)
    cntBoard.emitTaskClaimable(cnt2)

    await waitFor(
      () =>
        engBoard.getTask('t-eng-2')?.status === 'Done' &&
        cntBoard.getTask('t-cnt-2')?.status === 'Done',
    )

    controller.abort()
    project.closeStreams()
    await runPromise

    // Only ENG and CNT tasks launched — never unwatched OPS or human-gated CNT-3
    const launchedTaskIds = launched.map((s) => s.env['SUPERSONIC_TASK_ID'])
    expect(launchedTaskIds).toContain('t-eng-1')
    expect(launchedTaskIds).toContain('t-cnt-1')
    expect(launchedTaskIds).toContain('t-eng-2')
    expect(launchedTaskIds).toContain('t-cnt-2')
    expect(launchedTaskIds).not.toContain('t-ops-1')
    expect(launchedTaskIds).not.toContain('t-cnt-human')

    // ENG developer used isolated worktree; CNT writer ran in-place in shared repoRoot
    const engSpec = launched.find((s) => s.env['SUPERSONIC_TASK_ID'] === 't-eng-1')
    const cntSpec = launched.find((s) => s.env['SUPERSONIC_TASK_ID'] === 't-cnt-1')
    expect(engSpec?.cwd).toBe('/tmp/shared-repo/.supersonic/worktrees/ENG-1')
    expect(cntSpec?.cwd).toBe('/tmp/shared-repo')
    expect(engSpec?.prompt).toContain('b-eng')
    expect(cntSpec?.prompt).toContain('b-cnt')

    // Human-gated event was logged and never claimed
    expect(logs.some((line) => line.includes('Human-gated') && line.includes('CNT-3'))).toBe(true)
    expect(cntBoard.getTask('t-cnt-human')?.lease).toBeNull()
  })

  it('uses board_id filter when narrowed to 1 board and supports project-scoped events/poll fallback across multiple boards', async () => {
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const engBoard = new FakeBoard({
      projectId,
      boardId: 'b-eng',
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer'],
      tasks: [
        { id: 't-eng-p1', key: 'ENG-10', title: 'Poll ENG', status: 'Ready', role: 'developer' },
      ],
    })
    const cntBoard = new FakeBoard({
      projectId,
      boardId: 'b-cnt',
      boardName: 'Content',
      boardKey: 'CNT',
      roles: ['writer'],
      tasks: [
        { id: 't-cnt-p1', key: 'CNT-10', title: 'Poll CNT', status: 'Ready', role: 'writer' },
      ],
    })

    // 1) Narrowed to 1 board -> passes board_id filter
    const singleProject = new FakeProject({ projectId, boards: [engBoard, cntBoard] })
    server.use(...singleProject.createHandlers())
    const singleAbort = new AbortController()
    const singleRunner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId,
      boards: [
        {
          boardId: 'b-eng',
          boardKey: 'ENG',
          roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: false } },
        },
      ],
      repoRoot: '/tmp/repo',
      worktreeProvider: makeMemoryWorktreeProvider(true),
      spawner: () => ({ waitForExit: async () => ({ exitCode: 0 }) }),
    })
    const singleRun = singleRunner.run(singleAbort.signal)
    await waitFor(() => singleProject.streamRequests.length === 1)
    expect(singleProject.streamRequests[0]?.arguments).toEqual({
      project_id: projectId,
      board_id: 'b-eng',
    })
    singleAbort.abort()
    singleProject.closeStreams()
    await singleRun

    // 2) Multi-board with events/stream disabled -> falls back cleanly to project-scoped events/poll
    const pollProject = new FakeProject({
      projectId,
      boards: [
        new FakeBoard({
          projectId,
          boardId: 'b-eng',
          boardKey: 'ENG',
          roles: ['developer'],
          tasks: [
            { id: 't-p-eng', key: 'ENG-11', title: 'Poll ENG', status: 'Ready', role: 'developer' },
          ],
        }),
        new FakeBoard({
          projectId,
          boardId: 'b-cnt',
          boardKey: 'CNT',
          roles: ['writer'],
          tasks: [
            { id: 't-p-cnt', key: 'CNT-11', title: 'Poll CNT', status: 'Ready', role: 'writer' },
          ],
        }),
      ],
      disableStream: true,
    })
    server.use(...pollProject.createHandlers())

    const pollLaunched: string[] = []
    const pollRunner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId,
      boards: [
        {
          boardId: 'b-eng',
          boardKey: 'ENG',
          roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: false } },
        },
        {
          boardId: 'b-cnt',
          boardKey: 'CNT',
          roles: { writer: { agent: 'opencode', max_concurrency: 1, worktree: false } },
        },
      ],
      repoRoot: '/tmp/repo',
      worktreeProvider: makeMemoryWorktreeProvider(true),
      eventStreamOptions: { fallbackPollMs: 10 },
      spawner: (spec) => {
        pollLaunched.push(spec.env['SUPERSONIC_TASK_ID'] ?? '')
        return { waitForExit: async () => ({ exitCode: 0 }) }
      },
    })

    await pollRunner.run(undefined, 1)
    expect(pollProject.pollRequests.length).toBeGreaterThanOrEqual(1)
    expect(pollProject.pollRequests[0]?.arguments).toEqual({ project_id: projectId })
    expect(pollLaunched).toContain('t-p-eng')
    expect(pollLaunched).toContain('t-p-cnt')
  })

  it('isolates crashes and pauses per (boardId, role) and supports targeted resumeBoardRole without affecting other boards', async () => {
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const engBoard = new FakeBoard({
      projectId,
      boardId: 'b-eng',
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer', 'reviewer'],
      tasks: [
        {
          id: 't-eng-crash',
          key: 'ENG-1',
          title: 'Crash ENG dev',
          status: 'Ready',
          role: 'developer',
        },
        {
          id: 't-eng-next',
          key: 'ENG-2',
          title: 'Queued ENG dev',
          status: 'Ready',
          role: 'developer',
        },
        {
          id: 't-eng-rev',
          key: 'ENG-3',
          title: 'ENG review',
          status: 'In review',
          role: 'reviewer',
        },
      ],
    })
    const cntBoard = new FakeBoard({
      projectId,
      boardId: 'b-cnt',
      boardName: 'Content',
      boardKey: 'CNT',
      roles: ['developer'],
      tasks: [
        { id: 't-cnt-1', key: 'CNT-1', title: 'CNT dev ok', status: 'Ready', role: 'developer' },
      ],
    })

    const project = new FakeProject({ projectId, boards: [engBoard, cntBoard] })
    server.use(...project.createHandlers())

    const mcpClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const launched: string[] = []
    let crashCntNext = false

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId,
      boards: [
        {
          boardId: 'b-eng',
          boardKey: 'ENG',
          roles: {
            developer: { agent: 'codex', max_concurrency: 1, worktree: true },
            reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
          },
        },
        {
          boardId: 'b-cnt',
          boardKey: 'CNT',
          roles: {
            developer: { agent: 'opencode', max_concurrency: 1, worktree: false },
          },
        },
      ],
      repoRoot: '/tmp/repo',
      cooldownMs: 1_000,
      worktreeProvider: makeMemoryWorktreeProvider(true),
      spawner: (spec) => {
        const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        launched.push(taskId)
        return {
          waitForExit: async () => {
            if (taskId === 't-eng-crash') {
              await mcpClient.claimTask(projectId, 'b-eng', taskId, runId)
              return { exitCode: 1, stderr: 'ENG dev crashed' }
            }
            if (taskId === 't-cnt-crash' && crashCntNext) {
              await mcpClient.claimTask(projectId, 'b-cnt', taskId, runId)
              return { exitCode: 1, stderr: 'CNT dev crashed' }
            }
            const boardId = taskId.startsWith('t-cnt') ? 'b-cnt' : 'b-eng'
            const claim = await mcpClient.claimTask(projectId, boardId, taskId, runId)
            if (claim.outcome === 'claimed' && claim.lease_id) {
              await mcpClient.callTool('handoff', {
                project_id: projectId,
                board_id: boardId,
                task_id: taskId,
                lease_id: claim.lease_id,
                run_id: runId,
                status: 'Done',
                role: taskId === 't-eng-rev' ? 'reviewer' : 'developer',
                checkpoint: `Finished ${taskId}`,
              })
            }
            return { exitCode: 0 }
          },
        }
      },
    })

    await runner.drainAllRoles()
    await runner.waitForIdle()

    // (b-eng, developer) paused, while (b-eng, reviewer) and (b-cnt, developer) completed cleanly!
    expect(runner.getPausedRoles()).toHaveLength(1)
    expect(runner.getPausedRoles()[0]).toMatchObject({
      boardId: 'b-eng',
      role: 'developer',
      reason: 'crash_without_handoff',
    })
    expect(engBoard.getTask('t-eng-rev')?.status).toBe('Done')
    expect(cntBoard.getTask('t-cnt-1')?.status).toBe('Done')
    expect(launched).not.toContain('t-eng-next')

    // Now also crash (b-cnt, developer) so BOTH boards have paused developer roles
    crashCntNext = true
    const cntCrash = cntBoard.addTask({
      id: 't-cnt-crash',
      key: 'CNT-2',
      title: 'Crash CNT dev',
      status: 'Ready',
      role: 'developer',
    })
    await runner.handleClaimableEvent(cntBoard.emitTaskClaimable(cntCrash))
    await runner.waitForIdle()
    expect(runner.getPausedRoles()).toHaveLength(2)

    // Add a queued task on CNT too so we prove targeted ENG resume does NOT drain CNT
    cntBoard.addTask({
      id: 't-cnt-queued',
      key: 'CNT-3',
      title: 'Queued CNT dev',
      status: 'Ready',
      role: 'developer',
    })

    // Resume ONLY (b-eng, developer)
    expect(runner.resumeBoardRole('b-eng', 'developer')).toBe(true)
    await runner.waitForIdle()

    // ENG-2 ran and completed; CNT-3 did NOT run because (b-cnt, developer) is still paused
    expect(engBoard.getTask('t-eng-next')?.status).toBe('Done')
    expect(cntBoard.getTask('t-cnt-queued')?.status).toBe('Ready')
    expect(runner.getPausedRoles()).toHaveLength(1)
    expect(runner.getPausedRoles()[0]?.boardId).toBe('b-cnt')

    // Now resume (b-cnt, developer) -> CNT-3 runs and completes!
    expect(runner.resumeBoardRole('b-cnt', 'developer')).toBe(true)
    await runner.waitForIdle()
    expect(cntBoard.getTask('t-cnt-queued')?.status).toBe('Done')
    expect(runner.getPausedRoles()).toHaveLength(0)
  })

  it('enforces global runner.max_concurrency with round-robin fairness across boards and frees capacity on pause', async () => {
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const engBoard = new FakeBoard({
      projectId,
      boardId: 'b-eng',
      boardKey: 'ENG',
      roles: ['developer'],
      tasks: [
        { id: 't-eng-1', key: 'ENG-1', title: 'ENG 1', status: 'Ready', role: 'developer' },
        { id: 't-eng-2', key: 'ENG-2', title: 'ENG 2', status: 'Ready', role: 'developer' },
      ],
    })
    const cntBoard = new FakeBoard({
      projectId,
      boardId: 'b-cnt',
      boardKey: 'CNT',
      roles: ['writer'],
      tasks: [
        { id: 't-cnt-1', key: 'CNT-1', title: 'CNT 1', status: 'Ready', role: 'writer' },
        { id: 't-cnt-2', key: 'CNT-2', title: 'CNT 2', status: 'Ready', role: 'writer' },
      ],
    })
    const opsBoard = new FakeBoard({
      projectId,
      boardId: 'b-ops',
      boardKey: 'OPS',
      roles: ['operator'],
      tasks: [
        { id: 't-ops-1', key: 'OPS-1', title: 'OPS 1', status: 'Ready', role: 'operator' },
        { id: 't-ops-2', key: 'OPS-2', title: 'OPS 2', status: 'Ready', role: 'operator' },
      ],
    })

    const project = new FakeProject({ projectId, boards: [engBoard, cntBoard, opsBoard] })
    server.use(...project.createHandlers())

    const mcpClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const dispatchOrder: string[] = []
    let maxConcurrentSeen = 0
    let activeNow = 0

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId,
      boards: [
        {
          boardId: 'b-eng',
          boardKey: 'ENG',
          roles: { developer: { agent: 'codex', max_concurrency: 2, worktree: false } },
        },
        {
          boardId: 'b-cnt',
          boardKey: 'CNT',
          roles: { writer: { agent: 'opencode', max_concurrency: 2, worktree: false } },
        },
        {
          boardId: 'b-ops',
          boardKey: 'OPS',
          roles: { operator: { agent: 'pi', max_concurrency: 2, worktree: false } },
        },
      ],
      globalMaxConcurrency: 1,
      repoRoot: '/tmp/repo',
      cooldownMs: 1_000,
      worktreeProvider: makeMemoryWorktreeProvider(true),
      spawner: (spec) => {
        const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        const boardId = taskId.startsWith('t-eng')
          ? 'b-eng'
          : taskId.startsWith('t-cnt')
            ? 'b-cnt'
            : 'b-ops'
        const role = boardId === 'b-eng' ? 'developer' : boardId === 'b-cnt' ? 'writer' : 'operator'
        dispatchOrder.push(boardId)
        activeNow += 1
        maxConcurrentSeen = Math.max(maxConcurrentSeen, activeNow)

        return {
          waitForExit: async () => {
            await new Promise((r) => setTimeout(r, 15))
            const claim = await mcpClient.claimTask(projectId, boardId, taskId, runId)
            if (claim.outcome === 'claimed' && claim.lease_id) {
              await mcpClient.callTool('handoff', {
                project_id: projectId,
                board_id: boardId,
                task_id: taskId,
                lease_id: claim.lease_id,
                run_id: runId,
                status: 'Done',
                role,
                checkpoint: `Completed ${taskId}`,
              })
            }
            activeNow -= 1
            return { exitCode: 0 }
          },
        }
      },
    })

    await runner.drainAllRoles()
    await runner.waitForIdle()

    // Never exceeded global cap of 1, and rotated fairly across all 3 boards!
    expect(maxConcurrentSeen).toBe(1)
    expect(dispatchOrder).toEqual(['b-eng', 'b-cnt', 'b-ops', 'b-eng', 'b-cnt', 'b-ops'])
  })

  it('drops archived or removed boards mid-session (via SSE board.updated and REST 409/404) without disturbing other boards', async () => {
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const engBoard = new FakeBoard({
      projectId,
      boardId: 'b-eng',
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer'],
      tasks: [],
    })
    const cntBoard = new FakeBoard({
      projectId,
      boardId: 'b-cnt',
      boardName: 'Content',
      boardKey: 'CNT',
      roles: ['writer'],
      tasks: [],
    })
    const opsBoard = new FakeBoard({
      projectId,
      boardId: 'b-ops',
      boardName: 'Ops',
      boardKey: 'OPS',
      roles: ['operator'],
      tasks: [],
    })

    const project = new FakeProject({ projectId, boards: [engBoard, cntBoard, opsBoard] })
    server.use(...project.createHandlers())

    const mcpClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const logs: string[] = []
    const dropped: Array<{ boardId: string; reason: string }> = []
    const controller = new AbortController()

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId,
      boards: [
        {
          boardId: 'b-eng',
          boardKey: 'ENG',
          boardName: 'Engineering',
          roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: false } },
        },
        {
          boardId: 'b-cnt',
          boardKey: 'CNT',
          boardName: 'Content',
          roles: { writer: { agent: 'opencode', max_concurrency: 1, worktree: false } },
        },
        {
          boardId: 'b-ops',
          boardKey: 'OPS',
          boardName: 'Ops',
          roles: { operator: { agent: 'pi', max_concurrency: 1, worktree: false } },
        },
      ],
      repoRoot: '/tmp/repo',
      cooldownMs: 1_000,
      worktreeProvider: makeMemoryWorktreeProvider(true),
      onLog: (msg) => {
        logs.push(msg)
      },
      onBoardDropped: (boardId, reason) => {
        dropped.push({ boardId, reason })
      },
      spawner: (spec) => {
        const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        return {
          waitForExit: async () => {
            const claim = await mcpClient.claimTask(projectId, 'b-eng', taskId, runId)
            if (claim.outcome === 'claimed' && claim.lease_id) {
              await mcpClient.callTool('handoff', {
                project_id: projectId,
                board_id: 'b-eng',
                task_id: taskId,
                lease_id: claim.lease_id,
                run_id: runId,
                status: 'Done',
                role: 'developer',
                checkpoint: 'Completed on surviving board',
              })
            }
            return { exitCode: 0 }
          },
        }
      },
    })

    const runPromise = runner.run(controller.signal)
    await waitFor(() => project.streamRequests.length === 1)

    // 1) Archive CNT via live board.updated SSE event -> dropped immediately
    project.archiveBoard('b-cnt', { emitEvent: true })
    await waitFor(() => dropped.some((d) => d.boardId === 'b-cnt'))
    expect(runner.getDroppedBoardIds()).toContain('b-cnt')
    expect(runner.getWatchedBoards().map((b) => b.boardId)).toEqual(['b-eng', 'b-ops'])

    // 2) Silently remove OPS (no SSE event) -> next drain gets 404 board_not_found and drops OPS gracefully
    project.removeBoard('b-ops', { emitEvent: false })
    await runner.drainAllRoles()
    expect(runner.getDroppedBoardIds()).toEqual(['b-cnt', 'b-ops'])
    expect(runner.getWatchedBoards().map((b) => b.boardId)).toEqual(['b-eng'])
    expect(logs.some((line) => line.includes('Dropped board CNT'))).toBe(true)
    expect(logs.some((line) => line.includes('Dropped board OPS'))).toBe(true)

    // 3) Surviving ENG board continues dispatching live claimable tasks cleanly!
    const engTask = engBoard.addTask({
      id: 't-eng-survivor',
      key: 'ENG-99',
      title: 'Surviving board task',
      status: 'Ready',
      role: 'developer',
    })
    engBoard.emitTaskClaimable(engTask)
    await waitFor(() => engBoard.getTask('t-eng-survivor')?.status === 'Done')

    controller.abort()
    project.closeStreams()
    await runPromise
  })

  it('releases in-flight worker slot cleanly without ghost paused role or blocked OSC when its board is archived mid-session and drains remaining boards', async () => {
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const cntBoard = new FakeBoard({
      projectId,
      boardId: 'b-cnt',
      boardName: 'Content',
      boardKey: 'CNT',
      roles: ['writer'],
      tasks: [
        {
          id: 't-cnt-inflight',
          key: 'CNT-1',
          title: 'In-flight task on board that gets archived',
          status: 'Ready',
          role: 'writer',
        },
      ],
    })
    const engBoard = new FakeBoard({
      projectId,
      boardId: 'b-eng',
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer'],
      tasks: [
        {
          id: 't-eng-waiting',
          key: 'ENG-1',
          title: 'Waiting task blocked by global cap 1',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })

    const project = new FakeProject({ projectId, boards: [cntBoard, engBoard] })
    server.use(...project.createHandlers())

    const mcpClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const logs: string[] = []
    const statuses: string[] = []
    const dropped: Array<{ boardId: string; reason: string }> = []
    let resolveCntWorker!: (exit: { exitCode: number | null; stderr?: string }) => void
    const cntWorkerExit = new Promise<{ exitCode: number | null; stderr?: string }>((resolve) => {
      resolveCntWorker = resolve
    })
    const launchedTaskIds: string[] = []

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId,
      boards: [
        {
          boardId: 'b-cnt',
          boardKey: 'CNT',
          boardName: 'Content',
          roles: { writer: { agent: 'opencode', max_concurrency: 1, worktree: false } },
        },
        {
          boardId: 'b-eng',
          boardKey: 'ENG',
          boardName: 'Engineering',
          roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: false } },
        },
      ],
      globalMaxConcurrency: 1,
      repoRoot: '/tmp/repo',
      cooldownMs: 1_000,
      observationRetryDelaysMs: [10],
      worktreeProvider: makeMemoryWorktreeProvider(true),
      onLog: (msg) => {
        logs.push(msg)
      },
      onStatusChange: (status) => {
        statuses.push(status)
      },
      onBoardDropped: (boardId, reason) => {
        dropped.push({ boardId, reason })
      },
      spawner: (spec) => {
        const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        launchedTaskIds.push(taskId)
        if (taskId === 't-cnt-inflight') {
          return {
            waitForExit: async () => {
              await mcpClient.claimTask(projectId, 'b-cnt', taskId, runId)
              return await cntWorkerExit
            },
          }
        }
        return {
          waitForExit: async () => {
            const claim = await mcpClient.claimTask(projectId, 'b-eng', taskId, runId)
            if (claim.outcome === 'claimed' && claim.lease_id) {
              await mcpClient.callTool('handoff', {
                project_id: projectId,
                board_id: 'b-eng',
                task_id: taskId,
                lease_id: claim.lease_id,
                run_id: runId,
                status: 'Done',
                role: 'developer',
                checkpoint: 'Finished after CNT board dropped',
              })
            }
            return { exitCode: 0 }
          },
        }
      },
    })

    // 1) Drain dispatches CNT-1 and fills globalMaxConcurrency: 1; ENG-1 must wait
    await runner.drainAllRoles()
    expect(launchedTaskIds).toEqual(['t-cnt-inflight'])
    expect(runner.getActiveSlots()).toHaveLength(1)
    await waitFor(() => cntBoard.getTask('t-cnt-inflight')?.lease !== null)

    // 2) Archive b-cnt silently while worker is in-flight (so fetchTaskObservation hits 409 board_archived)
    project.archiveBoard('b-cnt', { emitEvent: false })

    // 3) Worker exits non-zero (e.g. handoff rejected with 409 board_archived)
    resolveCntWorker({ exitCode: 1, stderr: 'board_archived' })
    await runner.waitForIdle()

    // 4) Dropped cleanly: zero ghost paused roles, never emitted OSC 'blocked', no misleading retry warning,
    //    and freed global capacity automatically drained surviving ENG board!
    expect(dropped.some((d) => d.boardId === 'b-cnt')).toBe(true)
    expect(runner.getDroppedBoardIds()).toContain('b-cnt')
    expect(runner.getWatchedBoards().map((b) => b.boardId)).toEqual(['b-eng'])
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(statuses).not.toContain('blocked')
    expect(logs.some((line) => line.includes('after board was dropped'))).toBe(true)
    expect(logs.some((line) => line.includes('could not verify post-exit task state'))).toBe(false)
    expect(launchedTaskIds).toEqual(['t-cnt-inflight', 't-eng-waiting'])
    expect(engBoard.getTask('t-eng-waiting')?.status).toBe('Done')
  })

  it('forwards per-role model from role config into buildAgentLaunchSpec alongside deterministic --session-id and omits --model when unset', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    const launched: AgentLaunchSpec[] = []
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
                      id: 't-1',
                      key: 'CNT-1',
                      title: 'Draft post',
                      status: 'Done',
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
      roles: {
        writer: { agent: 'pi', model: 'grok-4', max_concurrency: 1, worktree: false },
        editor: { agent: 'claude-code', max_concurrency: 1, worktree: false },
      },
      worktreeProvider: wt,
      onLog: (msg) => {
        logs.push(msg)
      },
      spawner: (spec) => {
        launched.push(spec)
        return { waitForExit: async () => ({ exitCode: 0 }) }
      },
    })

    expect(await runner.handleClaimableEvent(claimableEvent('t-w', 'writer', 'CNT-1'))).toBe(true)
    expect(await runner.handleClaimableEvent(claimableEvent('t-e', 'editor', 'CNT-2'))).toBe(true)
    await runner.waitForIdle()

    expect(launched).toHaveLength(2)
    const piRunId = launched[0]!.env['SUPERSONIC_RUN_ID']!
    expect(launched[0]?.command).toBe('pi')
    expect(launched[0]?.model).toBe('grok-4')
    expect(launched[0]?.sessionId).toBe(piRunId)
    expect(launched[0]?.args.slice(0, 9)).toEqual([
      '--approve',
      '--session-id',
      piRunId,
      '--mode',
      'json',
      '--model',
      'grok-4',
      '-p',
      '--',
    ])
    expect(logs.some((line) => line.includes('pi · grok-4'))).toBe(true)

    const claudeRunId = launched[1]!.env['SUPERSONIC_RUN_ID']!
    expect(launched[1]?.command).toBe('claude')
    expect(launched[1]?.model).toBeUndefined()
    expect(launched[1]?.sessionId).toBe(claudeRunId)
    expect(launched[1]?.args).not.toContain('--model')
    expect(launched[1]?.args.slice(0, 7)).toEqual([
      '--dangerously-skip-permissions',
      '--session-id',
      claudeRunId,
      '--output-format',
      'stream-json',
      '--verbose',
      '--print',
    ])
  })

  it('persists deterministic sessionId and inPlace on in-place worker manifests and paused roles (ENG-345)', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'supersonic-runner-inplace-'))
    try {
      const board = new FakeBoard({
        tasks: [
          {
            id: 't-claude-ip',
            key: 'CNT-101',
            title: 'In-place Claude draft',
            status: 'Ready',
            role: 'writer',
          },
          {
            id: 't-codex-ip',
            key: 'CNT-102',
            title: 'In-place Codex review',
            status: 'Ready',
            role: 'editor',
          },
        ],
      })
      server.use(...board.createHandlers())

      const wt = makeMemoryWorktreeProvider(true)
      const handles: Array<{
        spec: AgentLaunchSpec
        exit: (exitCode: number | null, stderr?: string) => void
      }> = []
      const spawner = (spec: AgentLaunchSpec) => {
        let resolveExit!: (res: { exitCode: number | null; stderr?: string }) => void
        const waitForExit = new Promise<{ exitCode: number | null; stderr?: string }>((r) => {
          resolveExit = r
        })
        handles.push({
          spec,
          exit: (exitCode, stderr) =>
            resolveExit({ exitCode, ...(stderr !== undefined ? { stderr } : {}) }),
        })
        return { waitForExit: () => waitForExit }
      }
      const finishedManifests: WorkerRunManifest[] = []

      const runner = new AutonomousQueueRunner({
        endpoint: DEFAULT_MCP_ENDPOINT,
        token: 'tok',
        projectId: board.projectId,
        boardId: board.boardId,
        repoRoot: repoDir,
        roles: {
          writer: { agent: 'claude-code', max_concurrency: 1, worktree: false },
          editor: { agent: 'codex', max_concurrency: 1, worktree: false },
        },
        worktreeProvider: wt,
        spawner,
        onRunFinished: (m) => finishedManifests.push(m),
      })

      expect(await runner.drainAllRoles()).toBe(2)
      expect(handles).toHaveLength(2)

      const claudeHandle = handles.find((h) => h.spec.agent === 'claude-code')!
      const codexHandle = handles.find((h) => h.spec.agent === 'codex')!

      // Claude Code receives deterministic --session-id matching its runId UUID
      const claudeRunId = claudeHandle.spec.env['SUPERSONIC_RUN_ID']!
      expect(claudeHandle.spec.sessionId).toBe(claudeRunId)
      expect(claudeHandle.spec.args).toContain('--session-id')
      expect(claudeHandle.spec.args).toContain(claudeRunId)
      expect(claudeHandle.spec.cwd).toBe(repoDir)

      // Codex has no caller-supplied creation sessionId
      expect(codexHandle.spec.sessionId).toBeUndefined()
      expect(codexHandle.spec.cwd).toBe(repoDir)

      // Disk manifests record sessionId and inPlace: true
      const diskManifests = listWorkerRunManifests(repoDir)
      const claudeDisk = diskManifests.find((m) => m.manifest.taskKey === 'CNT-101')?.manifest
      const codexDisk = diskManifests.find((m) => m.manifest.taskKey === 'CNT-102')?.manifest
      expect(claudeDisk?.sessionId).toBe(claudeRunId)
      expect(claudeDisk?.inPlace).toBe(true)
      expect(codexDisk?.sessionId).toBeUndefined()
      expect(codexDisk?.inPlace).toBe(true)

      // Crash Claude worker without handoff -> pausedRole preserves sessionId and inPlace: true
      const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
      await workerClient.claimTask(board.projectId, board.boardId, 't-claude-ip', claudeRunId)
      claudeHandle.exit(1, 'claude crash')

      // Finish Codex worker cleanly
      const codexRunId = codexHandle.spec.env['SUPERSONIC_RUN_ID']!
      const codexClaim = await workerClient.claimTask(
        board.projectId,
        board.boardId,
        't-codex-ip',
        codexRunId,
      )
      await workerClient.callTool('handoff', {
        project_id: board.projectId,
        board_id: board.boardId,
        task_id: 't-codex-ip',
        lease_id: codexClaim.lease_id!,
        run_id: codexRunId,
        status: 'Done',
        checkpoint: 'Edited',
      })
      codexHandle.exit(0)
      await runner.waitForIdle()

      const paused = runner.getPausedRoles()
      expect(paused).toHaveLength(1)
      expect(paused[0]?.taskKey).toBe('CNT-101')
      expect(paused[0]?.sessionId).toBe(claudeRunId)
      expect(paused[0]?.inPlace).toBe(true)
      expect(finishedManifests.find((m) => m.taskKey === 'CNT-101')?.sessionId).toBe(claudeRunId)
      expect(finishedManifests.find((m) => m.taskKey === 'CNT-101')?.inPlace).toBe(true)
      expect(finishedManifests.find((m) => m.taskKey === 'CNT-102')?.inPlace).toBe(true)
    } finally {
      rmSync(repoDir, { recursive: true, force: true })
    }
  })

  it('emits domain-neutral workspace prompt and omits noisy worktree preservation logs for in-place runs (ENG-343)', async () => {
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const boardId = 'b-cnt-inplace'
    const board = new FakeBoard({
      endpoint: DEFAULT_MCP_ENDPOINT,
      projectId,
      boardId,
      boardKey: 'CNT',
      boardName: 'Content',
      roles: ['writer'],
      tasks: [
        {
          id: 't-cnt-1',
          key: 'CNT-1',
          title: 'Write release notes',
          status: 'Ready',
          role: 'writer',
        },
        {
          id: 't-cnt-2',
          key: 'CNT-2',
          title: 'Unclaimed no-op draft',
          status: 'Ready',
          role: 'writer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(false)
    const launchedSpecs: AgentLaunchSpec[] = []
    const logs: string[] = []
    const mcpClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId,
      boardId,
      roles: {
        writer: { agent: 'claude-code', max_concurrency: 2, worktree: false },
      },
      repoRoot: '/tmp/content-workspace',
      cooldownMs: 1_000,
      worktreeProvider: wt,
      onLog: (msg) => {
        logs.push(msg)
      },
      spawner: (spec) => {
        launchedSpecs.push(spec)
        const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        return {
          waitForExit: async () => {
            if (taskId === 't-cnt-1') {
              const claim = await mcpClient.claimTask(projectId, boardId, taskId, runId)
              if (claim.outcome === 'claimed' && claim.lease_id) {
                await mcpClient.callTool('handoff', {
                  project_id: projectId,
                  board_id: boardId,
                  task_id: taskId,
                  lease_id: claim.lease_id,
                  run_id: runId,
                  status: 'Done',
                  role: 'writer',
                  checkpoint: 'Published release notes',
                })
              }
            }
            return { exitCode: 0 }
          },
        }
      },
    })

    await runner.drainAllRoles()
    await runner.waitForIdle()

    expect(launchedSpecs).toHaveLength(2)
    for (const spec of launchedSpecs) {
      expect(spec.prompt).toContain('- workspace: /tmp/content-workspace (in-place)')
      expect(spec.prompt).not.toContain('- worktree:')
    }

    // Clean handoff and unclaimed logs with zero noisy "(in_place)" worktree messages
    expect(logs.some((line) => line.includes('Completed handoff for CNT-1 (Done).'))).toBe(true)
    expect(
      logs.some((line) => /preserved worktree/i.test(line) || line.includes('(in_place)')),
    ).toBe(false)
  })
})

describe('AutonomousQueueRunner post-handoff zombie worker reaper (ENG-354)', () => {
  it('reaps a lingering developer worker after handoff to Reviewer, cleans worktree, and dispatches Reviewer immediately', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-reap-rev',
          key: 'ENG-354',
          title: 'Fix post-handoff deadlock',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(true)
    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const dispatches: string[] = []
    const killedRoles: Array<{ role: string; signal: NodeJS.Signals | number | undefined }> = []
    const finishedManifests: Array<{ role: string; status: string; summary: string | null }> = []
    const logs: string[] = []
    const controller = new AbortController()
    let resolveReviewerDone!: () => void
    const reviewerDone = new Promise<void>((resolve) => {
      resolveReviewerDone = resolve
    })

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo-reap-rev',
      roles: {
        developer: { agent: 'codex', max_concurrency: 1, worktree: true },
        reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
      },
      cooldownMs: 30_000,
      postHandoffGraceMs: 40,
      postHandoffPollMs: 0,
      worktreeProvider: wt,
      onLog: (msg) => {
        logs.push(msg)
      },
      onRunFinished: (manifest) => {
        finishedManifests.push({
          role: manifest.role,
          status: manifest.status,
          summary: manifest.summary ?? null,
        })
      },
      spawner: (spec) => {
        const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? ''
        const role = spec.prompt.match(/- role:\s*(\S+)/)?.[1] ?? ''
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        dispatches.push(`${taskKey}:${role}`)

        if (role === 'developer') {
          // Developer claims and hands off to reviewer, then HANGS indefinitely (e.g. leftover preview server)
          const hungExit = new Promise<{ exitCode: number | null; signal?: string | null }>(() => {
            // Never resolves on its own even if SIGTERM is ignored
          })
          void (async () => {
            const claimed = await workerClient.claimTask(
              board.projectId,
              board.boardId,
              taskId,
              runId,
            )
            expect(claimed.outcome).toBe('claimed')
            await workerClient.callTool('handoff', {
              project_id: board.projectId,
              board_id: board.boardId,
              task_id: taskId,
              lease_id: claimed.lease_id!,
              run_id: runId,
              status: 'In review',
              role: 'reviewer',
              checkpoint: 'PR opened, lingering dev server still running',
            })
          })()
          return {
            pid: 41001,
            kill: (sig) => {
              killedRoles.push({ role, signal: sig })
            },
            waitForExit: () => hungExit,
          }
        }

        // Reviewer claims and completes Done cleanly
        return {
          pid: 41002,
          waitForExit: async () => {
            const claimed = await workerClient.claimTask(
              board.projectId,
              board.boardId,
              taskId,
              runId,
            )
            expect(claimed.outcome).toBe('claimed')
            await workerClient.callTool('handoff', {
              project_id: board.projectId,
              board_id: board.boardId,
              task_id: taskId,
              lease_id: claimed.lease_id!,
              run_id: runId,
              status: 'Done',
              role: 'reviewer',
              checkpoint: 'LGTM',
            })
            resolveReviewerDone()
            return { exitCode: 0 }
          },
        }
      },
    })

    const runPromise = runner.run(controller.signal)
    await reviewerDone
    await runner.waitForIdle()
    controller.abort()
    board.closeStreams()
    await runPromise

    expect(dispatches).toEqual(['ENG-354:developer', 'ENG-354:reviewer'])
    expect(killedRoles).toEqual([{ role: 'developer', signal: 'SIGTERM' }])
    expect(
      logs.some((line) =>
        line.includes(
          'Reaped lingering post-handoff worker for ENG-354 (developer); freeing slot.',
        ),
      ),
    ).toBe(true)
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(runner.getActiveSlots()).toHaveLength(0)
    expect(finishedManifests[0]).toMatchObject({
      role: 'developer',
      status: 'completed',
    })
    expect(wt.removedPaths).toContain('/tmp/repo-reap-rev/.supersonic/worktrees/ENG-354')
    expect(board.getTask('t-reap-rev')?.status).toBe('Done')
  })

  it('reaps lingering workers after handoff to Human review and Done (including periodic fallback without SSE), freeing concurrency without pausing', async () => {
    const board = new FakeBoard({
      statuses: {
        Backlog: { kind: 'waiting', role: null },
        Ready: { kind: 'claimable', role: null },
        'In progress': { kind: 'working', role: null },
        'Waiting for human': { kind: 'human', role: null },
        Done: { kind: 'completed', role: null },
      },
      stageOrder: ['Backlog', 'Ready', 'In progress', 'Waiting for human', 'Done'],
      tasks: [
        {
          id: 't-human',
          key: 'ENG-355',
          title: 'Hand off to human review then hang',
          status: 'Ready',
          role: 'developer',
        },
        {
          id: 't-done',
          key: 'ENG-356',
          title: 'Hand off to Done then hang',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(true)
    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const dispatches: string[] = []
    const killedTasks: string[] = []
    const logs: string[] = []
    const controller = new AbortController()
    let resolveBothReaped!: () => void
    const bothReaped = new Promise<void>((resolve) => {
      resolveBothReaped = resolve
    })

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo-reap-human-done',
      roles: {
        developer: { agent: 'codex', max_concurrency: 1, worktree: true },
      },
      cooldownMs: 30_000,
      postHandoffGraceMs: 35,
      postHandoffPollMs: 25,
      worktreeProvider: wt,
      onLog: (msg) => {
        logs.push(msg)
      },
      onRunFinished: (manifest) => {
        if (manifest.taskKey === 'ENG-356' && manifest.status === 'completed') {
          resolveBothReaped()
        }
      },
      spawner: (spec) => {
        const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? ''
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        dispatches.push(taskKey)

        let resolveExit!: (exit: { exitCode: number | null; signal?: string | null }) => void
        const exitPromise = new Promise<{ exitCode: number | null; signal?: string | null }>(
          (resolve) => {
            resolveExit = resolve
          },
        )

        void (async () => {
          const claimed = await workerClient.claimTask(
            board.projectId,
            board.boardId,
            taskId,
            runId,
          )
          expect(claimed.outcome).toBe('claimed')
          if (taskId === 't-human') {
            await workerClient.callTool('handoff', {
              project_id: board.projectId,
              board_id: board.boardId,
              task_id: taskId,
              lease_id: claimed.lease_id!,
              run_id: runId,
              status: 'Waiting for human',
              assignee_kind: 'human',
              checkpoint: 'Needs human approval',
            })
          } else {
            await workerClient.callTool('handoff', {
              project_id: board.projectId,
              board_id: board.boardId,
              task_id: taskId,
              lease_id: claimed.lease_id!,
              run_id: runId,
              status: 'Done',
              role: 'developer',
              checkpoint: 'All done',
            })
          }
        })()

        return {
          pid: taskId === 't-human' ? 42001 : 42002,
          kill: () => {
            killedTasks.push(taskKey)
            resolveExit({ exitCode: null, signal: 'SIGTERM' })
          },
          waitForExit: () => exitPromise,
        }
      },
    })

    // First test via live SSE stream (covers task.human_gated + freeing max_concurrency: 1 for ENG-356)
    const runPromise = runner.run(controller.signal)
    await bothReaped
    await runner.waitForIdle()
    controller.abort()
    board.closeStreams()
    await runPromise

    expect(dispatches).toEqual(['ENG-355', 'ENG-356'])
    expect(killedTasks).toEqual(['ENG-355', 'ENG-356'])
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(runner.getActiveSlots()).toHaveLength(0)
    expect(wt.removedPaths).toEqual([
      '/tmp/repo-reap-human-done/.supersonic/worktrees/ENG-355',
      '/tmp/repo-reap-human-done/.supersonic/worktrees/ENG-356',
    ])
    expect(logs.filter((l) => l.includes('Reaped lingering post-handoff worker'))).toHaveLength(2)

    // Now test pure periodic fallback check (no SSE subscription at all) when task moves to Done
    const board2 = new FakeBoard({
      tasks: [
        {
          id: 't-poll-done',
          key: 'ENG-357',
          title: 'Completed without SSE event delivery',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board2.createHandlers())
    const wt2 = makeMemoryWorktreeProvider(true)
    let pollKilled = false
    const pollRunner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board2.projectId,
      boardId: board2.boardId,
      repoRoot: '/tmp/repo-reap-poll',
      roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
      postHandoffGraceMs: 25,
      postHandoffPollMs: 20,
      worktreeProvider: wt2,
      spawner: (spec) => {
        const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        void (async () => {
          const claimed = await workerClient.claimTask(
            board2.projectId,
            board2.boardId,
            taskId,
            runId,
          )
          await workerClient.callTool('handoff', {
            project_id: board2.projectId,
            board_id: board2.boardId,
            task_id: taskId,
            lease_id: claimed.lease_id!,
            run_id: runId,
            status: 'Done',
            role: 'developer',
            checkpoint: 'Completed silently',
          })
        })()
        return {
          pid: 42003,
          kill: () => {
            pollKilled = true
          },
          waitForExit: () => new Promise(() => {}),
        }
      },
    })

    expect(await pollRunner.drainAllRoles()).toBe(1)
    await pollRunner.waitForIdle()
    expect(pollKilled).toBe(true)
    expect(pollRunner.getPausedRoles()).toHaveLength(0)
    expect(pollRunner.getActiveSlots()).toHaveLength(0)
    expect(wt2.removedPaths).toEqual(['/tmp/repo-reap-poll/.supersonic/worktrees/ENG-357'])
  })

  it('never reaps a freshly launched worker that has not yet called claim when unrelated board.updated or duplicate task.claimable arrives', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-fresh',
          key: 'ENG-358',
          title: 'Slow startup worker',
          status: 'Ready',
          role: 'developer',
        },
        {
          id: 't-other',
          key: 'ENG-359',
          title: 'Unrelated task',
          status: 'Backlog',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(true)
    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    let killCount = 0
    let resolveSpawned!: () => void
    const spawnedPromise = new Promise<void>((resolve) => {
      resolveSpawned = resolve
    })
    let allowProceed!: () => void
    const proceedPromise = new Promise<void>((resolve) => {
      allowProceed = resolve
    })

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo-fresh',
      roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
      postHandoffGraceMs: 25,
      postHandoffPollMs: 20,
      worktreeProvider: wt,
      spawner: (spec) => {
        const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        resolveSpawned()
        return {
          pid: 43001,
          kill: () => {
            killCount += 1
          },
          waitForExit: async () => {
            await proceedPromise
            const claimed = await workerClient.claimTask(
              board.projectId,
              board.boardId,
              taskId,
              runId,
            )
            expect(claimed.outcome).toBe('claimed')
            await workerClient.callTool('handoff', {
              project_id: board.projectId,
              board_id: board.boardId,
              task_id: taskId,
              lease_id: claimed.lease_id!,
              run_id: runId,
              status: 'Done',
              role: 'developer',
              checkpoint: 'Finished after slow boot',
            })
            return { exitCode: 0 }
          },
        }
      },
    })

    expect(await runner.drainAllRoles()).toBe(1)
    await spawnedPromise

    // Fire duplicate task.claimable AND board.updated while worker hasn't called claim yet
    const freshTask = board.getTask('t-fresh')!
    const otherTask = board.getTask('t-other')!
    await runner.handleWorkspaceEvent(board.emitTaskClaimable(freshTask))
    await runner.handleWorkspaceEvent(board.emitBoardUpdated(freshTask))
    await runner.handleWorkspaceEvent(board.emitBoardUpdated(otherTask))

    // Wait well past postHandoffGraceMs + postHandoffPollMs — worker MUST stay alive and active
    await new Promise((r) => setTimeout(r, 100))
    expect(killCount).toBe(0)
    expect(runner.getActiveSlots()).toHaveLength(1)

    // Now let the worker claim, hand off, and exit cleanly
    allowProceed()
    await runner.waitForIdle()
    expect(killCount).toBe(0)
    expect(board.getTask('t-fresh')?.status).toBe('Done')
    expect(runner.getPausedRoles()).toHaveLength(0)
  })

  it('cancels the post-handoff grace timer cleanly without killing when worker exits naturally during the grace window', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-natural',
          key: 'ENG-360',
          title: 'Exits cleanly during grace window',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(true)
    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const dispatches: string[] = []
    const logs: string[] = []
    let devKillCount = 0
    const controller = new AbortController()
    let resolveReviewerDone!: () => void
    const reviewerDone = new Promise<void>((resolve) => {
      resolveReviewerDone = resolve
    })

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo-natural',
      roles: {
        developer: { agent: 'codex', max_concurrency: 1, worktree: true },
        reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
      },
      postHandoffGraceMs: 120,
      postHandoffPollMs: 0,
      worktreeProvider: wt,
      onLog: (msg) => {
        logs.push(msg)
      },
      spawner: (spec) => {
        const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? ''
        const role = spec.prompt.match(/- role:\s*(\S+)/)?.[1] ?? ''
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        dispatches.push(`${taskKey}:${role}`)

        return {
          pid: role === 'developer' ? 44001 : 44002,
          kill: () => {
            if (role === 'developer') {
              devKillCount += 1
            }
          },
          waitForExit: async () => {
            const claimed = await workerClient.claimTask(
              board.projectId,
              board.boardId,
              taskId,
              runId,
            )
            expect(claimed.outcome).toBe('claimed')
            if (role === 'developer') {
              await workerClient.callTool('handoff', {
                project_id: board.projectId,
                board_id: board.boardId,
                task_id: taskId,
                lease_id: claimed.lease_id!,
                run_id: runId,
                status: 'In review',
                role: 'reviewer',
                checkpoint: 'Ready for review',
              })
              // Exit naturally well before 120ms grace window expires
              await new Promise((r) => setTimeout(r, 25))
              return { exitCode: 0 }
            }
            await workerClient.callTool('handoff', {
              project_id: board.projectId,
              board_id: board.boardId,
              task_id: taskId,
              lease_id: claimed.lease_id!,
              run_id: runId,
              status: 'Done',
              role: 'reviewer',
              checkpoint: 'Approved',
            })
            resolveReviewerDone()
            return { exitCode: 0 }
          },
        }
      },
    })

    const runPromise = runner.run(controller.signal)
    await reviewerDone
    // Wait past the original 120ms grace window to ensure cancelled timer never fires late
    await new Promise((r) => setTimeout(r, 160))
    controller.abort()
    board.closeStreams()
    await runPromise

    expect(dispatches).toEqual(['ENG-360:developer', 'ENG-360:reviewer'])
    expect(devKillCount).toBe(0)
    expect(logs.some((line) => line.includes('Reaped lingering post-handoff worker'))).toBe(false)
    expect(board.getTask('t-natural')?.status).toBe('Done')
  })
})

describe('AutonomousQueueRunner lease-expired hung worker reaper & circuit breaker (ENG-357)', () => {
  it('reaps hung lease-expired worker via process-group kill without dispatchedCursor, preserves dirty worktree, marks needs_attention, and re-dispatches first retry', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'supersonic-eng357-nocursor-'))
    try {
      const board = new FakeBoard({
        tasks: [
          {
            id: 't-hang-nocursor',
            key: 'ENG-357',
            title: 'Stuck Playwright script without dispatchedCursor',
            status: 'Ready',
            role: 'developer',
          },
        ],
      })
      server.use(...board.createHandlers())

      // Dirty worktree provider: uncommitted changes must NEVER be deleted
      const wt = makeMemoryWorktreeProvider(false)
      const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
      const killCalls: Array<{ pid: number; signal: NodeJS.Signals | number | undefined }> = []
      const finishedManifests: WorkerRunManifest[] = []
      const logs: string[] = []
      let spawnCount = 0
      let firstRunId = ''
      let resolveFirstClaimed!: () => void
      const firstClaimed = new Promise<void>((resolve) => {
        resolveFirstClaimed = resolve
      })
      let resolveRetryCompleted!: () => void
      const retryCompleted = new Promise<void>((resolve) => {
        resolveRetryCompleted = resolve
      })

      const headlessSpawner = createHeadlessSpawner({
        repoRoot,
        platform: 'linux',
        killGraceMs: 25,
        killProcess: (pid, sig) => {
          killCalls.push({ pid, signal: sig })
        },
        spawnHeadless: (_cmd, _args, opts) => {
          spawnCount += 1
          const attempt = spawnCount
          const pid = 51_000 + attempt
          const taskId = opts.env['SUPERSONIC_TASK_ID'] ?? ''
          const runId = opts.env['SUPERSONIC_RUN_ID'] ?? ''
          const child = Object.assign(new EventEmitter(), { pid })

          if (attempt === 1) {
            firstRunId = runId
            // Worker 1 claims the task and hangs forever (ignoring SIGTERM, requiring process-group teardown)
            void (async () => {
              const claimed = await workerClient.claimTask(
                board.projectId,
                board.boardId,
                taskId,
                runId,
              )
              expect(claimed.outcome).toBe('claimed')
              resolveFirstClaimed()
            })()
          } else {
            // Retry 1 runs on the preserved worktree, claims, hands off to Done, and exits 0 cleanly
            void (async () => {
              const claimed = await workerClient.claimTask(
                board.projectId,
                board.boardId,
                taskId,
                runId,
              )
              expect(claimed.outcome).toBe('claimed')
              await workerClient.callTool('handoff', {
                project_id: board.projectId,
                board_id: board.boardId,
                task_id: taskId,
                lease_id: claimed.lease_id!,
                run_id: runId,
                status: 'Done',
                role: 'developer',
                checkpoint: 'Recovered on preserved worktree',
              })
              child.emit('exit', 0, null)
              resolveRetryCompleted()
            })()
          }

          return child
        },
      })

      const runner = new AutonomousQueueRunner({
        endpoint: DEFAULT_MCP_ENDPOINT,
        token: 'tok',
        projectId: board.projectId,
        boardId: board.boardId,
        repoRoot,
        roles: {
          developer: { agent: 'codex', max_concurrency: 1, worktree: true },
        },
        cooldownMs: 30_000,
        postHandoffGraceMs: 30,
        leaseExpiredGraceMs: 25,
        postHandoffPollMs: 15,
        worktreeProvider: wt,
        spawner: headlessSpawner.spawn,
        onLog: (msg) => {
          logs.push(msg)
        },
        onRunFinished: (manifest) => {
          finishedManifests.push(manifest)
        },
      })

      // Dispatch via task.claimable WITHOUT task_cursor -> slot.dispatchedCursor is absent!
      const dispatched = await runner.handleWorkspaceEvent({
        event: 'task.claimable',
        eventId: 'ev-nocursor-1',
        occurredAt: new Date().toISOString(),
        payload: {
          project_id: board.projectId,
          board_id: board.boardId,
          task_id: 't-hang-nocursor',
          task_key: 'ENG-357',
          title: 'Stuck Playwright script without dispatchedCursor',
          status: 'Ready',
          role: 'developer',
        },
      })
      expect(dispatched).toBe(true)
      expect(runner.getActiveSlots()[0]?.dispatchedCursor).toBeUndefined()

      await firstClaimed
      // Wait for at least one active-slot poll to observe our own lease (observedOwnLease = true)
      await waitFor(() =>
        board.toolCalls.some(
          (call) => call.name === 'read_task' && call.args['task_id'] === 't-hang-nocursor',
        ),
      )
      await new Promise((r) => setTimeout(r, 30))
      expect(killCalls).toHaveLength(0)

      // Now expire the lease on the server (returns task to Ready for developer, unleased)
      board.expireLease('t-hang-nocursor')
      expect(board.getTask('t-hang-nocursor')?.status).toBe('Ready')
      expect(board.getTask('t-hang-nocursor')?.lease).toBeNull()

      // First worker must be reaped via full process-group teardown (-pid), dirty worktree preserved,
      // manifest marked needs_attention, and first retry immediately re-dispatched and completed!
      await retryCompleted
      await runner.waitForIdle()
      // Give SIGKILL escalation timer (25ms) a moment to confirm full process-group escalation
      await new Promise((r) => setTimeout(r, 40))

      expect(spawnCount).toBe(2)
      expect(killCalls.some((c) => c.pid === -51_001 && c.signal === 'SIGTERM')).toBe(true)
      expect(killCalls.some((c) => c.pid === -51_001 && c.signal === 'SIGKILL')).toBe(true)
      expect(wt.removedPaths).toEqual([])
      expect(runner.getPausedRoles()).toHaveLength(0)
      expect(runner.getActiveSlots()).toHaveLength(0)
      expect(runner.getTrippedCircuitBreakers()).toHaveLength(0)

      const firstManifest = finishedManifests.find((m) => m.runId === firstRunId)
      expect(firstManifest).toMatchObject({
        taskKey: 'ENG-357',
        status: 'needs_attention',
        summary: 'Lease expired while worker hung; reaped process group',
      })
      expect(finishedManifests[1]).toMatchObject({
        taskKey: 'ENG-357',
        status: 'completed',
      })
      expect(
        logs.some((line) =>
          line.includes('Reaped hung lease-expired worker for ENG-357 (developer); freeing slot.'),
        ),
      ).toBe(true)
      expect(logs.some((line) => line.includes('preserved worktree (dirty)'))).toBe(true)
      expect(board.getTask('t-hang-nocursor')?.status).toBe('Done')
    } finally {
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  it('classifies lease expiry WITH dispatchedCursor as lease_expired / needs_attention (never handoff) and trips circuit breaker backoff after repeated consecutive hangs', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-hang-cursor',
          key: 'ENG-358',
          title: 'Deterministic hang with dispatchedCursor',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(false)
    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const killedPids: number[] = []
    const finishedManifests: WorkerRunManifest[] = []
    const logs: string[] = []
    let spawnCount = 0
    const controller = new AbortController()

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo-hang-cursor',
      roles: {
        developer: { agent: 'codex', max_concurrency: 1, worktree: true },
      },
      cooldownMs: 30_000,
      postHandoffGraceMs: 25,
      leaseExpiredGraceMs: 20,
      postHandoffPollMs: 0,
      circuitBreakerMaxNoProgress: 2,
      circuitBreakerBackoffMs: 60_000,
      worktreeProvider: wt,
      onLog: (msg) => {
        logs.push(msg)
      },
      onRunFinished: (manifest) => {
        finishedManifests.push(manifest)
      },
      spawner: (spec) => {
        spawnCount += 1
        const pid = 52_000 + spawnCount
        const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''

        // Every attempt claims, hangs, and has its lease expired back to Ready
        void (async () => {
          const claimed = await workerClient.claimTask(
            board.projectId,
            board.boardId,
            taskId,
            runId,
          )
          expect(claimed.outcome).toBe('claimed')
          await new Promise((r) => setTimeout(r, 20))
          board.expireLease(taskId)
        })()

        return {
          pid,
          kill: () => {
            killedPids.push(pid)
          },
          waitForExit: () => new Promise(() => {}),
        }
      },
    })

    const runPromise = runner.run(controller.signal)

    // Wait for 2 consecutive lease-expired hangs to be reaped and trip the circuit breaker
    await waitFor(
      () => finishedManifests.length >= 2 && runner.getTrippedCircuitBreakers().length === 1,
    )
    // Wait briefly to confirm no 3rd dispatch happens while breaker is open
    await new Promise((r) => setTimeout(r, 80))

    controller.abort()
    board.closeStreams()
    await runPromise

    expect(spawnCount).toBe(2)
    expect(killedPids).toEqual([52_001, 52_002])
    expect(wt.removedPaths).toEqual([])
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(runner.getActiveSlots()).toHaveLength(0)

    expect(finishedManifests).toHaveLength(2)
    for (const manifest of finishedManifests) {
      expect(manifest.status).toBe('needs_attention')
      expect(manifest.summary).toBe('Lease expired while worker hung; reaped process group')
      expect(manifest.summary).not.toContain('Handed off')
    }

    const tripped = runner.getTrippedCircuitBreakers()
    expect(tripped).toHaveLength(1)
    expect(tripped[0]).toMatchObject({
      taskId: 't-hang-cursor',
      taskKey: 'ENG-358',
      role: 'developer',
      consecutiveNoProgress: 2,
      reason: 'consecutive_lease_expired',
    })
    expect(
      logs.some((line) =>
        line.includes(
          'Warning: circuit breaker tripped for ENG-358 (developer) after 2 consecutive lease-expired hangs',
        ),
      ),
    ).toBe(true)
    expect(logs.some((line) => line.includes('Circuit breaker open for ENG-358 (developer)'))).toBe(
      true,
    )
  })

  it('never reaps a freshly launched worker without dispatchedCursor that has not yet claimed when duplicate task.claimable or board.updated events arrive', async () => {
    const board = new FakeBoard({
      tasks: [
        {
          id: 't-fresh-nocursor',
          key: 'ENG-359',
          title: 'Slow startup worker without dispatchedCursor',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(true)
    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    let killCount = 0
    let allowClaim!: () => void
    const claimGate = new Promise<void>((resolve) => {
      allowClaim = resolve
    })

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      repoRoot: '/tmp/repo-fresh-nocursor',
      roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
      postHandoffGraceMs: 20,
      leaseExpiredGraceMs: 15,
      postHandoffPollMs: 15,
      worktreeProvider: wt,
      spawner: (spec) => {
        const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        return {
          pid: 53_001,
          kill: () => {
            killCount += 1
          },
          waitForExit: async () => {
            await claimGate
            const claimed = await workerClient.claimTask(
              board.projectId,
              board.boardId,
              taskId,
              runId,
            )
            expect(claimed.outcome).toBe('claimed')
            await workerClient.callTool('handoff', {
              project_id: board.projectId,
              board_id: board.boardId,
              task_id: taskId,
              lease_id: claimed.lease_id!,
              run_id: runId,
              status: 'Done',
              role: 'developer',
              checkpoint: 'Completed after slow start',
            })
            return { exitCode: 0 }
          },
        }
      },
    })

    const dispatched = await runner.handleWorkspaceEvent({
      event: 'task.claimable',
      eventId: 'ev-fresh-nc-1',
      occurredAt: new Date().toISOString(),
      payload: {
        project_id: board.projectId,
        board_id: board.boardId,
        task_id: 't-fresh-nocursor',
        task_key: 'ENG-359',
        title: 'Slow startup worker without dispatchedCursor',
        status: 'Ready',
        role: 'developer',
      },
    })
    expect(dispatched).toBe(true)

    const task = board.getTask('t-fresh-nocursor')!
    await runner.handleWorkspaceEvent(board.emitTaskClaimable(task))
    await runner.handleWorkspaceEvent(board.emitBoardUpdated(task))

    // Wait across several poll + grace cycles: worker has NOT claimed yet -> MUST NOT be reaped!
    await new Promise((r) => setTimeout(r, 90))
    expect(killCount).toBe(0)
    expect(runner.getActiveSlots()).toHaveLength(1)

    allowClaim()
    await runner.waitForIdle()
    expect(killCount).toBe(0)
    expect(runner.getTrippedCircuitBreakers()).toHaveLength(0)
    expect(board.getTask('t-fresh-nocursor')?.status).toBe('Done')
  })

  it('keeps genuine post-handoff to another role, Human review, or Done finalized as completed without incrementing the circuit breaker', async () => {
    const board = new FakeBoard({
      statuses: {
        Backlog: { kind: 'waiting', role: null },
        Ready: { kind: 'claimable', role: null },
        'In progress': { kind: 'working', role: null },
        'In review': { kind: 'claimable', role: null },
        'Waiting for human': { kind: 'human', role: null },
        Done: { kind: 'completed', role: null },
      },
      stageOrder: ['Backlog', 'Ready', 'In progress', 'In review', 'Waiting for human', 'Done'],
      tasks: [
        {
          id: 't-gen-rev',
          key: 'ENG-361',
          title: 'Genuine handoff to reviewer then Done',
          status: 'Ready',
          role: 'developer',
        },
        {
          id: 't-gen-human',
          key: 'ENG-362',
          title: 'Genuine handoff to human review',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    server.use(...board.createHandlers())

    const wt = makeMemoryWorktreeProvider(true)
    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const finishedManifests: WorkerRunManifest[] = []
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
      repoRoot: '/tmp/repo-genuine-handoffs',
      roles: {
        developer: { agent: 'codex', max_concurrency: 1, worktree: true },
        reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
      },
      postHandoffGraceMs: 25,
      leaseExpiredGraceMs: 20,
      postHandoffPollMs: 15,
      circuitBreakerMaxNoProgress: 2,
      worktreeProvider: wt,
      onRunFinished: (manifest) => {
        finishedManifests.push(manifest)
        if (finishedManifests.length >= 3) {
          resolveAllDone()
        }
      },
      spawner: (spec) => {
        const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        const role = spec.prompt.match(/- role:\s*(\S+)/)?.[1] ?? ''
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        // Every worker claims, hands off cleanly, and lingers so the post-handoff reaper finalizes it
        void (async () => {
          const claimed = await workerClient.claimTask(
            board.projectId,
            board.boardId,
            taskId,
            runId,
          )
          expect(claimed.outcome).toBe('claimed')
          if (taskId === 't-gen-rev' && role === 'developer') {
            await workerClient.callTool('handoff', {
              project_id: board.projectId,
              board_id: board.boardId,
              task_id: taskId,
              lease_id: claimed.lease_id!,
              run_id: runId,
              status: 'In review',
              role: 'reviewer',
              checkpoint: 'Ready for review',
            })
          } else if (taskId === 't-gen-rev' && role === 'reviewer') {
            await workerClient.callTool('handoff', {
              project_id: board.projectId,
              board_id: board.boardId,
              task_id: taskId,
              lease_id: claimed.lease_id!,
              run_id: runId,
              status: 'Done',
              role: 'reviewer',
              checkpoint: 'Approved',
            })
          } else {
            await workerClient.callTool('handoff', {
              project_id: board.projectId,
              board_id: board.boardId,
              task_id: taskId,
              lease_id: claimed.lease_id!,
              run_id: runId,
              status: 'Waiting for human',
              assignee_kind: 'human',
              checkpoint: 'Waiting for human sign-off',
            })
          }
        })()
        return {
          pid: 54_000 + finishedManifests.length,
          kill: () => {},
          waitForExit: () => new Promise(() => {}),
        }
      },
    })

    const runPromise = runner.run(controller.signal)
    await allDone
    await runner.waitForIdle()
    controller.abort()
    board.closeStreams()
    await runPromise

    expect(finishedManifests).toHaveLength(3)
    for (const m of finishedManifests) {
      expect(m.status).toBe('completed')
      expect(m.summary).toContain('Handed off')
    }
    expect(runner.getTrippedCircuitBreakers()).toHaveLength(0)
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(board.getTask('t-gen-rev')?.status).toBe('Done')
    expect(board.getTask('t-gen-human')?.status).toBe('Waiting for human')
  })

  it('manages board role-listener presence lifecycle: startup heartbeat, periodic renewal, pause/resume/circuit-breaker/reconfig updates, deduplication, and clean shutdown deregister (ENG-388)', async () => {
    const board = new FakeBoard({
      roles: ['developer', 'reviewer'],
      tasks: [],
    })
    server.use(...board.createHandlers())

    const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const controller = new AbortController()

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      roles: {
        developer: { agent: 'codex', max_concurrency: 1, worktree: false },
        reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: false },
      },
      repoRoot: '/tmp/repo-listeners',
      cooldownMs: 10,
      listenerHeartbeatIntervalMs: 45,
      listenerTtlSeconds: 120,
      circuitBreakerMaxNoProgress: 1,
      circuitBreakerBackoffMs: 90,
      worktreeProvider: makeMemoryWorktreeProvider(true),
      spawner: (spec) => {
        const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        return {
          waitForExit: async () => {
            if (taskId === 't-crash-dev' || taskId === 't-crash-rev') {
              await workerClient.claimTask(board.projectId, board.boardId, taskId, runId)
              return { exitCode: 1, stderr: 'fatal crash' }
            }
            // No-op exit without claiming/advancing -> trips circuit breaker (maxNoProgress=1)
            return { exitCode: 0 }
          },
        }
      },
    })

    const workerId = runner.getWorkerId()
    expect(workerId).toMatch(/^tui:[0-9a-f-]{36}$/i)

    const runPromise = runner.run(controller.signal)

    // 1. Startup heartbeat & events/stream coordination (no duplicate implicit stream listener)
    await waitFor(() => board.listenerHeartbeats.length >= 1 && board.streamRequests.length >= 1)
    expect(board.streamRequests[0]?.presence).toBe(false)
    expect(board.streamRequests[0]?.worker_id).toBe(workerId)
    expect(board.listenerHeartbeats[0]).toEqual({
      worker_id: workerId,
      source: 'tui',
      mode: 'live',
      roles: ['developer', 'reviewer'],
      poll_interval_seconds: null,
      ttl_seconds: 120,
    })
    expect(board.listListeners().listeners).toHaveLength(1)
    expect(board.listListeners().role_counts).toEqual({ developer: 1, reviewer: 1 })

    // 2. Periodic renewal fires without duplicating listeners
    const initialCount = board.listenerHeartbeats.length
    await waitFor(() => board.listenerHeartbeats.length > initialCount)
    expect(board.listListeners().listeners).toHaveLength(1)

    // 3. Pause `developer` via crash without handoff -> immediately drops developer, keeping reviewer
    const crashDev = board.addTask({
      id: 't-crash-dev',
      key: 'ENG-301',
      title: 'Crash dev',
      status: 'Ready',
      role: 'developer',
    })
    board.emitTaskClaimable(crashDev)
    await waitFor(() => {
      const active = board.listListeners().listeners
      return active.length === 1 && active[0]?.roles.join(',') === 'reviewer'
    })
    expect(board.listListeners().role_counts).toEqual({ developer: 0, reviewer: 1 })

    // 4. Pause `reviewer` too -> 0 active roles left -> immediately stops listener on board
    const crashRev = board.addTask({
      id: 't-crash-rev',
      key: 'ENG-302',
      title: 'Crash rev',
      status: 'In review',
      role: 'reviewer',
    })
    board.emitTaskClaimable(crashRev)
    await waitFor(() => board.listListeners().listeners.length === 0)
    expect(board.listenerStops).toContain(workerId)

    // 5. Resume `developer` -> immediately restores heartbeat for developer only
    expect(runner.resumeRole('developer')).toBe(true)
    await waitFor(() => {
      const active = board.listListeners().listeners
      return active.length === 1 && active[0]?.roles.join(',') === 'developer'
    })

    // 6. Circuit breaker trips on `developer` (no-op exit) -> immediately stops listener while backed off,
    //    then automatically restores once circuitBreakerBackoffMs (90ms) elapses!
    const noopDev = board.addTask({
      id: 't-noop-dev',
      key: 'ENG-303',
      title: 'Noop dev',
      status: 'Ready',
      role: 'developer',
    })
    board.emitTaskClaimable(noopDev)
    await waitFor(() => board.listListeners().listeners.length === 0)
    await waitFor(() => {
      const active = board.listListeners().listeners
      return active.length === 1 && active[0]?.roles.join(',') === 'developer'
    })

    // 7. Clean shutdown deregisters runner 1 cleanly
    const stopsBeforeShutdown = board.listenerStops.length
    controller.abort()
    board.closeStreams()
    await runPromise

    expect(board.listenerStops.length).toBeGreaterThan(stopsBeforeShutdown)
    expect(board.listListeners().listeners).toHaveLength(0)

    // 8. Reconfigured runner starts with updated watched roles and deregisters cleanly on exit
    const controller2 = new AbortController()
    const runner2 = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: board.projectId,
      boardId: board.boardId,
      roles: {
        reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: false },
      },
      repoRoot: '/tmp/repo-listeners',
      cooldownMs: 10,
      listenerHeartbeatIntervalMs: 45,
      listenerTtlSeconds: 120,
      worktreeProvider: makeMemoryWorktreeProvider(true),
      spawner: () => ({ waitForExit: async () => ({ exitCode: 0 }) }),
    })
    const runPromise2 = runner2.run(controller2.signal)
    await waitFor(() => {
      const active = board.listListeners().listeners
      return active.length === 1 && active[0]?.roles.join(',') === 'reviewer'
    })
    controller2.abort()
    board.closeStreams()
    await runPromise2
    expect(board.listListeners().listeners).toHaveLength(0)
  })

  it('propagates per-role model and thinking through dispatch, active slots, launch specs, persisted worker manifests, and multi-step FakeBoard handoffs (ENG-406)', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'supersonic-runner-model-thinking-'))
    try {
      const board = new FakeBoard({
        roles: ['developer', 'reviewer'],
        tasks: [
          {
            id: 't-model-406',
            key: 'ENG-406',
            title: 'Propagate model and thinking end-to-end',
            status: 'Ready',
            role: 'developer',
          },
        ],
      })
      server.use(...board.createHandlers())

      const wt = makeMemoryWorktreeProvider(true)
      const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
      const launchedSpecs: AgentLaunchSpec[] = []
      const observedActiveSlots: Array<{
        role: string
        agent: string
        model?: string
        thinking?: string
      }> = []
      const observedRunningManifests: WorkerRunManifest[] = []
      const finishedManifests: WorkerRunManifest[] = []
      const logs: string[] = []
      const controller = new AbortController()
      let resolveAllDone!: () => void
      const allDone = new Promise<void>((resolve) => {
        resolveAllDone = resolve
      })

      let runnerRef: AutonomousQueueRunner | null = null
      const runner = new AutonomousQueueRunner({
        endpoint: DEFAULT_MCP_ENDPOINT,
        token: 'tok',
        projectId: board.projectId,
        boardId: board.boardId,
        repoRoot,
        roles: {
          developer: {
            agent: 'codex',
            model: 'gpt-6.1-sol',
            thinking: 'high',
            max_concurrency: 1,
            worktree: true,
          },
          reviewer: {
            agent: 'claude-code',
            model: 'opus',
            thinking: 'xhigh',
            max_concurrency: 1,
            worktree: true,
          },
        },
        cooldownMs: 30_000,
        worktreeProvider: wt,
        onLog: (msg) => {
          logs.push(msg)
        },
        onRunFinished: (manifest) => {
          finishedManifests.push(manifest)
          if (finishedManifests.length >= 2) {
            resolveAllDone()
          }
        },
        spawner: (spec) => {
          launchedSpecs.push(spec)
          const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
          const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
          const role = spec.prompt.match(/- role:\s*(\S+)/)?.[1] ?? ''
          return {
            pid: 60_000 + launchedSpecs.length,
            waitForExit: async () => {
              // Allow runner to register active slot & persist running manifest before finishing
              await waitFor(() =>
                Boolean(runnerRef?.getActiveSlots().some((slot) => slot.runId === runId)),
              )
              const activeSlot = runnerRef?.getActiveSlots().find((slot) => slot.runId === runId)
              if (activeSlot) {
                observedActiveSlots.push({
                  role: activeSlot.role,
                  agent: activeSlot.agent,
                  ...(activeSlot.model ? { model: activeSlot.model } : {}),
                  ...(activeSlot.thinking ? { thinking: activeSlot.thinking } : {}),
                })
              }
              await waitFor(() =>
                listWorkerRunManifests(repoRoot).some(
                  (entry) => entry.manifest.runId === runId && entry.manifest.status === 'running',
                ),
              )
              const runningManifest = listWorkerRunManifests(repoRoot).find(
                (entry) => entry.manifest.runId === runId,
              )?.manifest
              if (runningManifest) {
                observedRunningManifests.push(runningManifest)
              }

              const claimed = await workerClient.claimTask(
                board.projectId,
                board.boardId,
                taskId,
                runId,
              )
              expect(claimed.outcome).toBe('claimed')

              if (role === 'developer') {
                await workerClient.callTool('handoff', {
                  project_id: board.projectId,
                  board_id: board.boardId,
                  task_id: taskId,
                  lease_id: claimed.lease_id!,
                  run_id: runId,
                  status: 'In review',
                  role: 'reviewer',
                  checkpoint: 'Implemented with codex high',
                })
              } else {
                await workerClient.callTool('handoff', {
                  project_id: board.projectId,
                  board_id: board.boardId,
                  task_id: taskId,
                  lease_id: claimed.lease_id!,
                  run_id: runId,
                  status: 'Done',
                  role: 'reviewer',
                  checkpoint: 'Reviewed with claude-code xhigh',
                })
              }
              return { exitCode: 0 }
            },
          }
        },
      })
      runnerRef = runner

      const runPromise = runner.run(controller.signal)
      await allDone
      await runner.waitForIdle()
      controller.abort()
      board.closeStreams()
      await runPromise

      // 1. Launch specs carry exact upstream CLI flags for both roles
      expect(launchedSpecs).toHaveLength(2)
      expect(launchedSpecs[0]?.command).toBe('codex')
      expect(launchedSpecs[0]?.args).toContain('--model')
      expect(launchedSpecs[0]?.args).toContain('gpt-6.1-sol')
      expect(launchedSpecs[0]?.args).toContain('-c')
      expect(launchedSpecs[0]?.args).toContain('model_reasoning_effort=high')

      expect(launchedSpecs[1]?.command).toBe('claude')
      expect(launchedSpecs[1]?.args).toContain('--model')
      expect(launchedSpecs[1]?.args).toContain('opus')
      expect(launchedSpecs[1]?.args).toContain('--effort')
      expect(launchedSpecs[1]?.args).toContain('xhigh')

      // 2. Active slots & dispatch logs carried model + thinking
      expect(observedActiveSlots).toEqual([
        { role: 'developer', agent: 'codex', model: 'gpt-6.1-sol', thinking: 'high' },
        { role: 'reviewer', agent: 'claude-code', model: 'opus', thinking: 'xhigh' },
      ])
      expect(logs.some((line) => line.includes('codex · gpt-6.1-sol · high'))).toBe(true)
      expect(logs.some((line) => line.includes('claude-code · opus · xhigh'))).toBe(true)

      // 3. Running and finished persisted manifests preserve model + thinking
      expect(observedRunningManifests).toHaveLength(2)
      expect(observedRunningManifests[0]).toMatchObject({
        role: 'developer',
        agent: 'codex',
        model: 'gpt-6.1-sol',
        thinking: 'high',
        status: 'running',
      })
      expect(observedRunningManifests[1]).toMatchObject({
        role: 'reviewer',
        agent: 'claude-code',
        model: 'opus',
        thinking: 'xhigh',
        status: 'running',
      })

      expect(finishedManifests).toHaveLength(2)
      expect(finishedManifests[0]).toMatchObject({
        role: 'developer',
        agent: 'codex',
        model: 'gpt-6.1-sol',
        thinking: 'high',
        status: 'completed',
      })
      expect(finishedManifests[1]).toMatchObject({
        role: 'reviewer',
        agent: 'claude-code',
        model: 'opus',
        thinking: 'xhigh',
        status: 'completed',
      })

      const diskManifests = listWorkerRunManifests(repoRoot).map((entry) => entry.manifest)
      expect(diskManifests.find((m) => m.role === 'developer')).toMatchObject({
        agent: 'codex',
        model: 'gpt-6.1-sol',
        thinking: 'high',
        status: 'completed',
      })
      expect(diskManifests.find((m) => m.role === 'reviewer')).toMatchObject({
        agent: 'claude-code',
        model: 'opus',
        thinking: 'xhigh',
        status: 'completed',
      })
      expect(board.getTask('t-model-406')?.status).toBe('Done')
      expect(runner.getActiveSlots()).toHaveLength(0)
      expect(runner.getPausedRoles()).toHaveLength(0)
    } finally {
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  it('captures real session_id from detached NDJSON logs into active slot state and persisted manifests for codex, antigravity, and opencode (ENG-425)', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'supersonic-runner-eng425-'))
    try {
      const board = new FakeBoard({
        projectId: 'p-425',
        boardId: 'b-425',
        roles: ['developer', 'reviewer'],
        tasks: [
          {
            id: 't-codex-425',
            key: 'ENG-425',
            title: 'Capture real session_id from NDJSON stream',
            status: 'Ready',
            role: 'developer',
          },
          {
            id: 't-agy-425',
            key: 'ENG-426',
            title: 'Antigravity conversation_id capture',
            status: 'Ready',
            role: 'reviewer',
          },
        ],
      })
      server.use(...board.createHandlers())

      const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
      const observedLiveSlotSessionIds: Record<string, string[]> = {}
      const finishedManifests: WorkerRunManifest[] = []

      const runner = new AutonomousQueueRunner({
        endpoint: DEFAULT_MCP_ENDPOINT,
        token: 'tok',
        projectId: 'p-425',
        boards: [
          {
            boardId: 'b-425',
            boardKey: 'ENG',
            boardName: 'Engineering',
            roles: {
              developer: { agent: 'codex', max_concurrency: 1, worktree: false },
              reviewer: { agent: 'antigravity', max_concurrency: 1, worktree: false },
            },
          },
        ],
        repoRoot,
        sessionIdPollMs: 15,
        cooldownMs: 0,
        worktreeProvider: makeMemoryWorktreeProvider(true),
        onStateChange: () => {
          for (const slot of runner.getActiveSlots()) {
            if (slot.sessionId) {
              observedLiveSlotSessionIds[slot.taskKey] ??= []
              if (!observedLiveSlotSessionIds[slot.taskKey]!.includes(slot.sessionId)) {
                observedLiveSlotSessionIds[slot.taskKey]!.push(slot.sessionId)
              }
            }
          }
        },
        onRunFinished: (manifest) => {
          finishedManifests.push(manifest)
        },
        spawner: (spec) => {
          const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? 'task'
          const runId = spec.env['SUPERSONIC_RUN_ID'] ?? 'run'
          const logPath = buildWorkerLogPath(repoRoot, taskKey, runId)
          mkdirSync(join(repoRoot, '.supersonic', 'runs'), { recursive: true })
          writeFileSync(logPath, '', 'utf8')

          return {
            pid: spec.agent === 'codex' ? 50001 : 50002,
            target: { host: 'headless', target: logPath, logPath },
            waitForExit: async () => {
              // Emit real NDJSON session event after launch (simulating detached agent startup)
              await new Promise((r) => setTimeout(r, 25))
              if (spec.agent === 'codex') {
                writeFileSync(
                  logPath,
                  [
                    JSON.stringify({
                      type: 'thread.started',
                      thread_id: '0199a213-81c0-7800-8aa1-codex425',
                    }),
                    JSON.stringify({
                      type: 'item.completed',
                      item: { id: 'm1', type: 'agent_message', text: 'Done.' },
                    }),
                  ].join('\n') + '\n',
                  'utf8',
                )
              } else {
                writeFileSync(
                  logPath,
                  `${JSON.stringify({ event: 'init', conversation_id: 'agy-conv-426-live' })}\n`,
                  'utf8',
                )
              }

              // Give the live sessionId poller a tick to capture while active
              await new Promise((r) => setTimeout(r, 45))

              const taskId = spec.env['SUPERSONIC_TASK_ID']!
              const claimed = await workerClient.claimTask('p-425', 'b-425', taskId, runId)
              if (claimed.lease_id) {
                await workerClient.callTool('handoff', {
                  project_id: 'p-425',
                  board_id: 'b-425',
                  task_id: taskId,
                  lease_id: claimed.lease_id,
                  run_id: runId,
                  status: 'Done',
                  role: spec.env['SUPERSONIC_ROLE'] ?? 'developer',
                  checkpoint: 'Completed with NDJSON session capture',
                })
              }
              return { exitCode: 0 }
            },
          }
        },
      })

      const launched = await runner.drainAllRoles()
      expect(launched).toBe(2)
      await runner.waitForIdle()

      // Live slot state captured real session IDs while workers were active
      expect(observedLiveSlotSessionIds['ENG-425']).toEqual(['0199a213-81c0-7800-8aa1-codex425'])
      expect(observedLiveSlotSessionIds['ENG-426']).toEqual(['agy-conv-426-live'])

      // Persisted manifests carry the exact real session IDs for resumeBySessionId takeover
      const diskManifests = listWorkerRunManifests(repoRoot).map((e) => e.manifest)
      const codexManifest = diskManifests.find((m) => m.taskKey === 'ENG-425')
      const agyManifest = diskManifests.find((m) => m.taskKey === 'ENG-426')
      expect(codexManifest?.sessionId).toBe('0199a213-81c0-7800-8aa1-codex425')
      expect(agyManifest?.sessionId).toBe('agy-conv-426-live')
      expect(finishedManifests.find((m) => m.taskKey === 'ENG-425')?.sessionId).toBe(
        '0199a213-81c0-7800-8aa1-codex425',
      )
      expect(finishedManifests.find((m) => m.taskKey === 'ENG-426')?.sessionId).toBe(
        'agy-conv-426-live',
      )

      // Interactive takeover immediately upgrades to exact resumeBySessionId
      const codexResume = buildAgentResumeSpec({
        agent: 'codex',
        worktreePath: repoRoot,
        ...(codexManifest?.sessionId ? { sessionId: codexManifest.sessionId } : {}),
      })
      expect(codexResume.mode).toBe('exact_session')
      expect(codexResume.args).toEqual(['resume', '0199a213-81c0-7800-8aa1-codex425'])

      const agyResume = buildAgentResumeSpec({
        agent: 'antigravity',
        worktreePath: repoRoot,
        permissions: 'auto',
        ...(agyManifest?.sessionId ? { sessionId: agyManifest.sessionId } : {}),
      })
      expect(agyResume.mode).toBe('exact_session')
      expect(agyResume.args).toEqual([
        '--dangerously-skip-permissions',
        '--mode',
        'auto',
        '--resume',
        'agy-conv-426-live',
      ])
    } finally {
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  it('runs a stateful Grok CLI worker lifecycle with deterministic --session-id, --model, --reasoning-effort, stream-json NDJSON capture, and exact takeover resume (ENG-449)', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'supersonic-runner-eng449-'))
    try {
      const board = new FakeBoard({
        projectId: 'p-449',
        boardId: 'b-449',
        roles: ['developer'],
        tasks: [
          {
            id: 't-grok-449',
            key: 'ENG-449',
            title: 'Grok CLI first-class runner lifecycle',
            status: 'Ready',
            role: 'developer',
          },
        ],
      })
      server.use(...board.createHandlers())

      const workerClient = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
      const spawnedSpecs: Array<{ command: string; args: string[]; sessionId?: string }> = []
      const finishedManifests: WorkerRunManifest[] = []

      const runner = new AutonomousQueueRunner({
        endpoint: DEFAULT_MCP_ENDPOINT,
        token: 'tok',
        projectId: 'p-449',
        boards: [
          {
            boardId: 'b-449',
            boardKey: 'ENG',
            boardName: 'Engineering',
            roles: {
              developer: {
                agent: 'grok',
                model: 'grok-4.7',
                thinking: 'high',
                max_concurrency: 1,
                worktree: false,
              },
            },
          },
        ],
        repoRoot,
        sessionIdPollMs: 15,
        cooldownMs: 0,
        worktreeProvider: makeMemoryWorktreeProvider(true),
        onRunFinished: (manifest) => {
          finishedManifests.push(manifest)
        },
        spawner: (spec) => {
          spawnedSpecs.push({
            command: spec.command,
            args: [...spec.args],
            ...(spec.sessionId ? { sessionId: spec.sessionId } : {}),
          })
          const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? 'ENG-449'
          const runId = spec.env['SUPERSONIC_RUN_ID'] ?? 'run'
          const logPath = buildWorkerLogPath(repoRoot, taskKey, runId)
          mkdirSync(join(repoRoot, '.supersonic', 'runs'), { recursive: true })
          writeFileSync(
            logPath,
            [
              JSON.stringify({
                type: 'system',
                subtype: 'init',
                session_id: spec.sessionId,
                model: 'grok-4.7',
              }),
              JSON.stringify({
                type: 'assistant',
                message: {
                  role: 'assistant',
                  content: [{ type: 'text', text: 'Working on ENG-449.' }],
                },
                session_id: spec.sessionId,
              }),
              JSON.stringify({
                type: 'result',
                subtype: 'success',
                is_error: false,
                result: 'Completed ENG-449.',
                session_id: spec.sessionId,
                usage: { inputTokens: 1200, outputTokens: 80 },
              }),
            ].join('\n') + '\n',
            'utf8',
          )

          return {
            pid: 50449,
            target: { host: 'headless', target: logPath, logPath },
            waitForExit: async () => {
              const taskId = spec.env['SUPERSONIC_TASK_ID']!
              const claimed = await workerClient.claimTask('p-449', 'b-449', taskId, runId)
              if (claimed.lease_id) {
                await workerClient.callTool('handoff', {
                  project_id: 'p-449',
                  board_id: 'b-449',
                  task_id: taskId,
                  lease_id: claimed.lease_id,
                  run_id: runId,
                  status: 'Done',
                  role: 'developer',
                  checkpoint: 'Completed Grok CLI stateful lifecycle',
                })
              }
              return { exitCode: 0 }
            },
          }
        },
      })

      const launched = await runner.drainAllRoles()
      expect(launched).toBe(1)
      await runner.waitForIdle()

      expect(spawnedSpecs).toHaveLength(1)
      const launchedSpec = spawnedSpecs[0]!
      expect(launchedSpec.command).toBe('grok')
      expect(launchedSpec.sessionId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      )
      expect(launchedSpec.args.slice(0, 10)).toEqual([
        '--always-approve',
        '--session-id',
        launchedSpec.sessionId,
        '--output-format',
        'stream-json',
        '--model',
        'grok-4.7',
        '--reasoning-effort',
        'high',
        '-p',
      ])

      const manifest = finishedManifests[0]
      expect(manifest?.agent).toBe('grok')
      expect(manifest?.sessionId).toBe(launchedSpec.sessionId)
      expect(manifest?.status).toBe('completed')

      const resume = buildAgentResumeSpec({
        agent: 'grok',
        model: 'grok-4.7',
        thinking: 'high',
        worktreePath: repoRoot,
        permissions: 'auto',
        ...(manifest?.sessionId ? { sessionId: manifest.sessionId } : {}),
      })
      expect(resume.mode).toBe('exact_session')
      expect(resume.args).toEqual([
        '--always-approve',
        '--model',
        'grok-4.7',
        '--reasoning-effort',
        'high',
        '--resume',
        launchedSpec.sessionId,
      ])
    } finally {
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })
})
