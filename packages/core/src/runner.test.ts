import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { AgentLaunchSpec } from './agent-clients'
import type { WorkspaceEvent } from './events'
import { AutonomousQueueRunner } from './runner'
import { createMcpHandler, createTestServer, DEFAULT_MCP_ENDPOINT } from './testing/msw'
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

function claimableEvent(taskId: string, role = 'developer'): WorkspaceEvent {
  return {
    event: 'task.claimable',
    eventId: `ev-${taskId}`,
    occurredAt: '2026-12-20T08:00:00.000Z',
    payload: {
      task_id: taskId,
      task_key: `ENG-${taskId}`,
      title: `Task ${taskId}`,
      board_id: 'b-1',
      role,
    },
  }
}

describe('AutonomousQueueRunner', () => {
  it('claims task, enforces cooldown, and removes worktree after clean handoff when git status is clean', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    const launched: AgentLaunchSpec[] = []
    const statuses: string[] = []
    let nowMs = 1_000

    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call') {
          const name = body.params?.['name']
          if (name === 'claim_task') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    lease_id: 'l-1',
                    run_id: 'r-1',
                    task: { id: 't-1', key: 'ENG-1', title: 'Task 1', status: 'In progress' },
                  }),
                },
              ],
            }
          }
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

    expect(await runner.handleClaimableEvent(claimableEvent('t-1'))).toBe(true)
    await runner.waitForIdle()

    expect(launched).toHaveLength(1)
    expect(wt.removedPaths).toEqual(['/tmp/repo/.supersonic/worktrees/ENG-1'])
    expect(runner.getPausedRoles()).toHaveLength(0)
    expect(statuses).toEqual(['working', 'done'])

    // Duplicate event inside cooldown is ignored
    nowMs += 5_000
    expect(await runner.handleClaimableEvent(claimableEvent('t-1'))).toBe(false)
    expect(launched).toHaveLength(1)
  })

  it('pauses role slot and preserves dirty worktree on crash without handoff (no retry loop)', async () => {
    const wt = makeMemoryWorktreeProvider(false)
    const launched: AgentLaunchSpec[] = []
    let activeRunId = ''

    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call') {
          const name = body.params?.['name']
          const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'])
          if (name === 'claim_task') {
            activeRunId = String(args['run_id'])
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    lease_id: 'l-2',
                    run_id: activeRunId,
                    task: { id: 't-2', key: 'ENG-2', title: 'Crash task', status: 'In progress' },
                  }),
                },
              ],
            }
          }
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
        return { waitForExit: async () => ({ exitCode: 1 }) }
      },
    })

    expect(await runner.handleClaimableEvent(claimableEvent('t-2'))).toBe(true)
    await runner.waitForIdle()

    const paused = runner.getPausedRoles()
    expect(paused).toHaveLength(1)
    expect(paused[0]?.role).toBe('developer')
    expect(paused[0]?.reason).toBe('crash_without_handoff')
    expect(wt.removedPaths).toHaveLength(0)

    // Subsequent task.claimable for paused role is NOT launched (no retry loop)
    expect(await runner.handleClaimableEvent(claimableEvent('t-3'))).toBe(false)
    expect(launched).toHaveLength(1)

    // Explicit resume clears pause
    expect(runner.resumeRole('developer')).toBe(true)
    expect(runner.getPausedRoles()).toHaveLength(0)
  })

  it('pauses role slot when task transitions to blocked even on exit code 0', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call') {
          const name = body.params?.['name']
          if (name === 'claim_task') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    lease_id: 'l-3',
                    run_id: 'r-3',
                    task: { id: 't-4', key: 'ENG-4', title: 'Blocked task', status: 'In progress' },
                  }),
                },
              ],
            }
          }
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

    expect(await runner.handleClaimableEvent(claimableEvent('t-4'))).toBe(true)
    await runner.waitForIdle()
    expect(runner.getPausedRoles()[0]?.reason).toBe('blocked')
    expect(wt.removedPaths).toHaveLength(0)
    expect(blockedStatuses).toEqual(['working', 'blocked'])
  })

  it('emits passive one-line updateNotice at startup without interrupting or restarting runner', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    const logs: string[] = []

    server.use(
      createMcpHandler((body) => {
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
      updateNotice: 'Update ready: v0.13.0 staged — restart supersonic runner to apply.',
      onLog: (msg) => {
        logs.push(msg)
      },
    })

    await runner.run(undefined, 1)
    expect(logs).toContain('Update ready: v0.13.0 staged — restart supersonic runner to apply.')
  })
})
