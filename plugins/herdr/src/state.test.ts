import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AutonomousQueueRunner,
  McpClient,
  createInitialCockpitState,
  type BoardSnapshot,
  type WorkspaceEvent,
  type WorktreeProvider,
} from '@supersonic/core'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  createMcpHandler,
  createTestServer,
  DEFAULT_MCP_ENDPOINT,
} from '../../../packages/core/src/testing/msw'
import { HerdrHostDriver } from './driver'
import type { HerdrAgentState } from './protocol'
import {
  HerdrCockpitBridge,
  executeHerdrAction,
  loadHerdrSessionState,
  restoreHerdrSession,
  type HerdrBlockedAlert,
} from './state'

const server = createTestServer()

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' })
})

const tempDirs: string[] = []

afterEach(() => {
  server.resetHandlers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

afterAll(() => {
  server.close()
})

function makeTempConfigDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-state-'))
  tempDirs.push(dir)
  return dir
}

function makeMemoryWorktreeProvider(clean = false): WorktreeProvider & { removedPaths: string[] } {
  const removedPaths: string[] = []
  return {
    removedPaths,
    async ensureWorktree(opts) {
      return {
        path: `${opts.repoRoot}/.supersonic/worktrees/${opts.taskKey}`,
        inPlace: Boolean(opts.inPlace),
        created: true,
        bootstrapped: false,
      }
    },
    async isClean() {
      return clean
    },
    async removeWorktree(wtPath) {
      if (!clean) {
        return { removed: false, reason: 'dirty' }
      }
      removedPaths.push(wtPath)
      return { removed: true }
    },
  }
}

function makeSnapshot(): BoardSnapshot {
  return {
    board: {
      id: 'b-1',
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer', 'reviewer'],
      stage_order: ['Ready', 'In progress', 'Human review'],
      statuses: {
        Ready: { kind: 'claimable', role: 'developer' },
        'In progress': { kind: 'working', role: 'developer' },
        'Human review': { kind: 'human', role: null },
      },
    },
    tasks: [
      {
        id: 't-164',
        key: 'ENG-164',
        title: 'Fix Herdr plugin integration',
        status: 'Ready',
        role: 'developer',
        leased: false,
        assignee_kind: 'role',
        assignee_handle: null,
        checkpoint: null,
      },
      {
        id: 't-140',
        key: 'ENG-140',
        title: 'Approve production release',
        status: 'Human review',
        role: null,
        leased: false,
        assignee_kind: 'human',
        assignee_handle: 'victor',
        checkpoint: null,
      },
    ],
  }
}

describe('Herdr session state, cockpit actions, and queue runner safety policy', () => {
  it('executes cockpit open, quick launch in isolated worktree, blocked alert/jump, and browser deep-link for human gates', async () => {
    const configDir = makeTempConfigDir()
    const wt = makeMemoryWorktreeProvider(false)
    const snapshot = makeSnapshot()
    const focusedTerminals: string[] = []
    const openedUrls: string[] = []
    const blockedAlerts: HerdrBlockedAlert[] = []
    const liveTerminals: Array<{
      address: string
      cwd: string
      state: 'live' | 'finished'
      status: HerdrAgentState
      labels: Record<string, string>
    }> = []

    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call') {
          const name = body.params?.['name']
          const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'])
          if (name === 'list_tasks') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    board: snapshot.board,
                    project: { id: 'p-1', name: 'Supersonic' },
                    items: snapshot.tasks,
                    next: null,
                    total: snapshot.tasks.length,
                  }),
                },
              ],
            }
          }
          if (name === 'claim_task') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    outcome: 'claimed',
                    lease_id: 'lease-164',
                    task: { ...snapshot.tasks[0], leased: true, lease_run: String(args['run_id']) },
                  }),
                },
              ],
            }
          }
        }
        return {}
      }),
    )

    const driver = new HerdrHostDriver({
      env: {
        HC_TERMINAL_SOCKET: '/Users/alice/.local/state/herdr-core/default/default.sock',
        SUPERSONIC_REMOTE: '0',
      },
      platform: 'darwin',
      executor: async (bin, args) => {
        if (bin === 'herdr-app' && args[0] === 'do' && args[1] === 'agent.focus') {
          focusedTerminals.push(args[3] ?? '')
          return { stdout: '{}', stderr: '' }
        }
        if (bin === 'hc' && args[0] === 'run') {
          const address = `t${String(liveTerminals.length + 1)}`
          const labels: Record<string, string> = {}
          for (let i = 0; i < args.length; i += 1) {
            if (args[i] === '--label' && args[i + 1]) {
              const pair = args[i + 1]!
              const eq = pair.indexOf('=')
              if (eq !== -1) {
                labels[pair.slice(0, eq)] = pair.slice(eq + 1)
              }
            }
          }
          const terminal = {
            address,
            cwd: '/tmp/repo',
            state: 'live' as const,
            status: 'working' as const,
            labels,
          }
          liveTerminals.push(terminal)
          return { stdout: JSON.stringify(terminal), stderr: '' }
        }
        if (bin === 'hc' && args[0] === 'ls') {
          return {
            stdout: JSON.stringify({ hidden_finished: 0, terminals: liveTerminals }),
            stderr: '',
          }
        }
        if (bin === 'hc' && args[0] === 'get') {
          const match = liveTerminals.find((t) => t.address === args[1])
          return { stdout: JSON.stringify(match ?? liveTerminals[0]), stderr: '' }
        }
        return { stdout: '{}', stderr: '' }
      },
    })

    const bridge = new HerdrCockpitBridge({
      driver,
      configDir,
      onBlockedAlert: (alert) => blockedAlerts.push(alert),
    })
    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })

    const openRes = await executeHerdrAction('open-cockpit', {
      driver,
      bridge,
      place: 'tab',
    })
    expect(openRes).toEqual({
      action: 'open-cockpit',
      terminalAddress: 't1',
      place: 'tab',
    })

    const launchRes = await executeHerdrAction('quick-launch', {
      driver,
      bridge,
      client,
      projectId: 'p-1',
      boardId: 'b-1',
      task: snapshot.tasks[0]!,
      repoRoot: '/tmp/repo',
      worktreeProvider: wt,
    })
    expect(launchRes.action).toBe('quick-launch')
    if (launchRes.action === 'quick-launch') {
      expect(launchRes.terminalAddress).toBe('t2')
      expect(launchRes.worktreePath).toBe('/tmp/repo/.supersonic/worktrees/ENG-164')
      expect(launchRes.runId).toMatch(/^[0-9a-f-]{36}$/)

      bridge.ingestAgentState({
        type: 'agent.state',
        terminalAddress: 't2',
        state: 'blocked',
        runId: launchRes.runId,
        reason: 'Waiting for schema decision',
        occurredAt: '2026-12-20T08:15:00.000Z',
      })
      expect(blockedAlerts).toHaveLength(1)
      expect(blockedAlerts[0]?.taskKey).toBe('ENG-164')

      const cockpit = createInitialCockpitState({
        projectId: 'p-1',
        boardId: 'b-1',
        snapshot,
      })
      const rendered = bridge.renderCockpitWithHerdrOverlay(cockpit)
      expect(rendered).toContain('Herdr Blocked Agent Alerts (1):')
      expect(rendered).toContain('[BLOCKED] ENG-164 (terminal t2')

      const jumpRes = await executeHerdrAction('jump-blocked', { driver, bridge })
      expect(jumpRes).toEqual({
        action: 'jump-blocked',
        focusedAddress: 't2',
        taskKey: 'ENG-164',
      })
      expect(focusedTerminals).toEqual(['t2'])
    }

    const gatesRes = await executeHerdrAction('open-human-gates', {
      driver,
      bridge,
      client,
      projectId: 'p-1',
      boardId: 'b-1',
      openBrowser: (url) => {
        openedUrls.push(url)
      },
    })
    expect(gatesRes).toEqual({
      action: 'open-human-gates',
      openedUrls: ['https://gosupersonic.sh/projects/p-1/tasks/t-140'],
    })
    expect(openedUrls).toEqual(['https://gosupersonic.sh/projects/p-1/tasks/t-140'])

    const toggleRes = await executeHerdrAction('toggle-runner', { driver, bridge })
    expect(toggleRes).toEqual({ action: 'toggle-runner', runnerEnabled: true })

    bridge.recordBinding({
      terminalAddress: 't99',
      taskId: 't-stale',
      taskKey: 'ENG-99',
      role: 'developer',
      runId: 'run-stale',
      worktreePath: '/tmp/repo/.supersonic/worktrees/ENG-99',
      agent: 'codex',
      state: 'working',
    })
    liveTerminals[1] = { ...liveTerminals[1]!, status: 'idle' }

    const restored = await restoreHerdrSession({ driver, configDir })
    expect(restored.shouldRestoreRunner).toBe(true)
    expect(restored.prunedAddresses).toEqual(['t99'])
    expect(restored.restoredBindings).toHaveLength(1)
    expect(restored.restoredBindings[0]?.state).toBe('idle')
    expect(loadHerdrSessionState(configDir).bindings).toHaveLength(1)
  })

  it('integrates hc blocked agent state into AutonomousQueueRunner safety policy (pauses role, preserves terminal and dirty worktree)', async () => {
    const wt = makeMemoryWorktreeProvider(false)
    let currentState: HerdrAgentState = 'working'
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
                    lease_id: 'lease-500',
                    run_id: activeRunId,
                    task: {
                      id: 't-500',
                      key: 'ENG-500',
                      title: 'Blocked in Herdr',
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
                      id: 't-500',
                      key: 'ENG-500',
                      title: 'Blocked in Herdr',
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

    const driver = new HerdrHostDriver({
      env: { HC_SESSION: 'default' },
      platform: 'darwin',
      executor: async (_bin, args) => {
        if (args[0] === 'run') {
          return {
            stdout: JSON.stringify({
              address: 't50',
              cwd: '/tmp/repo/.supersonic/worktrees/ENG-500',
              state: 'live',
              status: 'working',
            }),
            stderr: '',
          }
        }
        return {
          stdout: JSON.stringify({
            address: 't50',
            cwd: '/tmp/repo/.supersonic/worktrees/ENG-500',
            state: 'live',
            status: { state: currentState, app: 'codex' },
            labels: { 'supersonic.run_id': activeRunId },
          }),
          stderr: '',
        }
      },
    })

    const runner = new AutonomousQueueRunner({
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok',
      projectId: 'p-1',
      boardId: 'b-1',
      repoRoot: '/tmp/repo',
      roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
      worktreeProvider: wt,
      spawner: driver.createAgentSpawner({ pollIntervalMs: 5 }),
    })

    const ev: WorkspaceEvent = {
      event: 'task.claimable',
      eventId: 'ev-500',
      occurredAt: '2026-12-20T08:20:00.000Z',
      payload: { task_id: 't-500', task_key: 'ENG-500', board_id: 'b-1', role: 'developer' },
    }

    expect(await runner.handleClaimableEvent(ev)).toBe(true)
    setTimeout(() => {
      currentState = 'blocked'
    }, 10)
    await runner.waitForIdle()

    const paused = runner.getPausedRoles()
    expect(paused).toHaveLength(1)
    expect(paused[0]?.role).toBe('developer')
    expect(paused[0]?.taskKey).toBe('ENG-500')
    expect(wt.removedPaths).toHaveLength(0)
  })

  it('opens human gates in local browser when targeting a remote hc machine from local desktop, and falls back to OSC 8 links on headless SSH', async () => {
    const configDir = makeTempConfigDir()
    const snapshot = makeSnapshot()
    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  board: snapshot.board,
                  project: { id: 'p-1', name: 'Supersonic' },
                  items: snapshot.tasks,
                  next: null,
                  total: snapshot.tasks.length,
                }),
              },
            ],
          }
        }
        return {}
      }),
    )
    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })

    const localUrls: string[] = []
    const localRemoteDriver = new HerdrHostDriver({
      env: {
        HC_TERMINAL_SOCKET: '/Users/alice/.local/state/herdr-core/default/default.sock',
        SUPERSONIC_REMOTE: '0',
      },
      machine: 'dev-server',
      platform: 'darwin',
    })
    const localBridge = new HerdrCockpitBridge({ driver: localRemoteDriver, configDir })
    const localRes = await executeHerdrAction('open-human-gates', {
      driver: localRemoteDriver,
      bridge: localBridge,
      client,
      projectId: 'p-1',
      boardId: 'b-1',
      openBrowser: (url) => {
        localUrls.push(url)
      },
    })
    expect(localRes).toEqual({
      action: 'open-human-gates',
      openedUrls: ['https://gosupersonic.sh/projects/p-1/tasks/t-140'],
    })
    expect(localUrls).toEqual(['https://gosupersonic.sh/projects/p-1/tasks/t-140'])

    const headlessUrls: string[] = []
    const printedLines: string[] = []
    const oscChunks: string[] = []
    const sshDriver = new HerdrHostDriver({
      env: { SSH_TTY: '/dev/pts/1' },
      platform: 'linux',
      oscOutput: { write: (chunk) => oscChunks.push(chunk) },
    })
    const sshBridge = new HerdrCockpitBridge({ driver: sshDriver, configDir })
    const sshRes = await executeHerdrAction('open-human-gates', {
      driver: sshDriver,
      bridge: sshBridge,
      client,
      projectId: 'p-1',
      boardId: 'b-1',
      openBrowser: (url) => {
        headlessUrls.push(url)
      },
      output: { write: (chunk) => printedLines.push(chunk) },
    })
    expect(headlessUrls).toEqual([])
    expect(sshRes.action).toBe('open-human-gates')
    if (sshRes.action === 'open-human-gates') {
      expect(sshRes.openedUrls).toEqual(['https://gosupersonic.sh/projects/p-1/tasks/t-140'])
      expect(sshRes.printedLinks).toHaveLength(1)
      expect(sshRes.printedLinks?.[0]).toContain('\u001b]8;;https://gosupersonic.sh/')
    }
    expect(printedLines.join('')).toContain('https://gosupersonic.sh/projects/p-1/tasks/t-140')

    const restored = await restoreHerdrSession({ driver: sshDriver, configDir })
    expect(restored.restoredBindings).toEqual([])
    sshBridge.recordBinding({
      terminalAddress: 'ssh-term-1',
      taskId: 't-164',
      taskKey: 'ENG-164',
      role: 'developer',
      runId: 'run-ssh-1',
      worktreePath: '/srv/repo/.supersonic/worktrees/ENG-164',
      agent: 'claude-code',
      state: 'working',
    })
    sshBridge.ingestAgentState({
      type: 'agent.state',
      terminalAddress: 'ssh-term-1',
      state: 'blocked',
      runId: 'run-ssh-1',
      reason: 'Need human review',
      occurredAt: '2026-12-20T13:20:00.000Z',
    })
    expect(oscChunks.some((c) => c.includes('7501;state=blocked;task=ENG-164'))).toBe(true)
  })
})
