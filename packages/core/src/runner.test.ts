import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { AgentLaunchSpec } from './agent-clients'
import type { WorkspaceEvent } from './events'
import {
  AutonomousQueueRunner,
  defaultAgentSpawner,
  extractLastStderrLine,
  redactStderrSecrets,
} from './runner'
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

  it('drains pre-existing claimable tasks on run() startup up to max_concurrency', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    const launchedKeys: string[] = []
    const queue = [
      { id: 't-10', key: 'ENG-10', title: 'Queued 10', status: 'In progress' },
      { id: 't-11', key: 'ENG-11', title: 'Queued 11', status: 'In progress' },
      { id: 't-12', key: 'ENG-12', title: 'Queued 12', status: 'In progress' },
    ]
    const resolvers: Array<() => void> = []

    server.use(
      createMcpHandler((body) => {
        if (body.method === 'events/poll') {
          return { events: [], cursor: '1', hasMore: false }
        }
        if (body.method === 'tools/call') {
          const name = body.params?.['name']
          if (name === 'claim_next') {
            const next = queue.shift()
            if (!next) {
              return {
                content: [{ type: 'text', text: JSON.stringify({ outcome: 'empty' }) }],
              }
            }
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    outcome: 'claimed',
                    lease_id: `lease-${next.id}`,
                    run_id: `run-${next.id}`,
                    task: next,
                  }),
                },
              ],
            }
          }
          if (name === 'read_task') {
            const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'])
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    task: {
                      id: String(args['task_id']),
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
        launchedKeys.push(key)
        return {
          waitForExit: () =>
            new Promise((resolve) => {
              resolvers.push(() => resolve({ exitCode: 0 }))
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
  })

  it('drains queued tasks immediately on resumeRole() after unpausing', async () => {
    const wt = makeMemoryWorktreeProvider(true)
    const launchedKeys: string[] = []
    let queuedForDrain: { id: string; key: string; title: string; status: string } | null = {
      id: 't-20',
      key: 'ENG-20',
      title: 'Waiting after pause',
      status: 'In progress',
    }

    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call') {
          const name = body.params?.['name']
          const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'])
          if (name === 'claim_task') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    lease_id: 'l-crash',
                    run_id: String(args['run_id']),
                    task: {
                      id: 't-19',
                      key: 'ENG-19',
                      title: 'Crashed first',
                      status: 'In progress',
                    },
                  }),
                },
              ],
            }
          }
          if (name === 'claim_next') {
            if (!queuedForDrain) {
              return { content: [{ type: 'text', text: JSON.stringify({ outcome: 'empty' }) }] }
            }
            const task = queuedForDrain
            queuedForDrain = null
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    outcome: 'claimed',
                    lease_id: 'l-20',
                    run_id: String(args['run_id']),
                    task,
                  }),
                },
              ],
            }
          }
          if (name === 'read_task') {
            const taskId = String(args['task_id'])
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
        launchedKeys.push(spec.env['SUPERSONIC_TASK_KEY'] ?? '')
        return {
          waitForExit: async () =>
            calls === 1 ? { exitCode: 2, stderr: 'bad flag\n' } : { exitCode: 0 },
        }
      },
    })

    expect(await runner.handleClaimableEvent(claimableEvent('t-19'))).toBe(true)
    await runner.waitForIdle()
    expect(runner.getPausedRoles()).toHaveLength(1)
    expect(launchedKeys).toEqual(['ENG-19'])

    // Resuming immediately drains ENG-20 via claim_next
    expect(runner.resumeRole('developer')).toBe(true)
    await runner.waitForIdle()
    expect(launchedKeys).toEqual(['ENG-19', 'ENG-20'])
    expect(runner.getPausedRoles()).toHaveLength(0)
  })

  it('surfaces exitCode and redacted last stderr line on crash_without_handoff', async () => {
    const wt = makeMemoryWorktreeProvider(false)
    const logs: string[] = []

    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call') {
          const name = body.params?.['name']
          const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'])
          if (name === 'claim_task') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    lease_id: 'l-err',
                    run_id: String(args['run_id']),
                    task: {
                      id: 't-99',
                      key: 'ENG-99',
                      title: 'Crash with stderr',
                      status: 'In progress',
                    },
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
})
