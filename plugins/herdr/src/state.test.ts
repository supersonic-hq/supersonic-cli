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
import type { HerdrAgentState, HerdrPaneInfo } from './protocol'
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
        id: 't-134',
        key: 'ENG-134',
        title: 'Implement Herdr plugin adapter',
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
    const focusedPanes: string[] = []
    const openedUrls: string[] = []
    const blockedAlerts: HerdrBlockedAlert[] = []
    const createdPanes: HerdrPaneInfo[] = []

    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call') {
          const name = body.params?.['name']
          const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'])
          if (name === 'open_board') {
            return { content: [{ type: 'text', text: JSON.stringify(snapshot) }] }
          }
          if (name === 'claim_task') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    lease_id: 'lease-134',
                    run_id: String(args['run_id']),
                    task: snapshot.tasks[0],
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
      binPath: '/usr/local/bin/herdr',
      platform: 'darwin',
      executor: async (_bin, args) => {
        if (args[2] === 'open') {
          const id = `pane-${String(createdPanes.length + 1)}`
          const runEnv = args.find((a) => a.startsWith('SUPERSONIC_RUN_ID='))
          const pane: HerdrPaneInfo = {
            paneId: id,
            title: 'Supersonic',
            cwd: '/tmp/repo',
            state: 'working',
            ...(runEnv ? { runId: runEnv.slice('SUPERSONIC_RUN_ID='.length) } : {}),
          }
          createdPanes.push(pane)
          return { stdout: JSON.stringify({ pane }), stderr: '' }
        }
        if (args[2] === 'focus') {
          focusedPanes.push(args[3] ?? '')
          return { stdout: '', stderr: '' }
        }
        if (args[2] === 'list') {
          return { stdout: JSON.stringify({ panes: createdPanes }), stderr: '' }
        }
        return { stdout: '', stderr: '' }
      },
    })

    const bridge = new HerdrCockpitBridge({
      driver,
      configDir,
      onBlockedAlert: (alert) => blockedAlerts.push(alert),
    })
    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })

    // 1. Open cockpit pane
    const openRes = await executeHerdrAction('supersonic-open-cockpit', {
      driver,
      bridge,
      placement: 'tab',
    })
    expect(openRes).toEqual({
      action: 'supersonic-open-cockpit',
      paneId: 'pane-1',
      placement: 'tab',
    })

    // 2. Quick launch task in isolated worktree with per-pane run_id
    const launchRes = await executeHerdrAction('supersonic-quick-launch', {
      driver,
      bridge,
      client,
      projectId: 'p-1',
      boardId: 'b-1',
      task: snapshot.tasks[0]!,
      repoRoot: '/tmp/repo',
      worktreeProvider: wt,
    })
    expect(launchRes.action).toBe('supersonic-quick-launch')
    if (launchRes.action === 'supersonic-quick-launch') {
      expect(launchRes.paneId).toBe('pane-2')
      expect(launchRes.worktreePath).toBe('/tmp/repo/.supersonic/worktrees/ENG-134')
      expect(launchRes.runId).toMatch(/^[0-9a-f-]{36}$/)

      // 3. Ingest Herdr blocked state -> alert + overlay + jump to blocked agent
      bridge.ingestAgentState({
        type: 'agent.state',
        paneId: 'pane-2',
        state: 'blocked',
        runId: launchRes.runId,
        reason: 'Waiting for schema decision',
        occurredAt: '2026-12-20T08:15:00.000Z',
      })
      expect(blockedAlerts).toHaveLength(1)
      expect(blockedAlerts[0]?.taskKey).toBe('ENG-134')

      const cockpit = createInitialCockpitState({
        projectId: 'p-1',
        boardId: 'b-1',
        snapshot,
      })
      const rendered = bridge.renderCockpitWithHerdrOverlay(cockpit)
      expect(rendered).toContain('Herdr Blocked Agent Alerts (1):')
      expect(rendered).toContain('[BLOCKED] ENG-134 (pane pane-2')

      const jumpRes = await executeHerdrAction('supersonic-jump-blocked', { driver, bridge })
      expect(jumpRes).toEqual({
        action: 'supersonic-jump-blocked',
        focusedPaneId: 'pane-2',
        taskKey: 'ENG-134',
      })
      expect(focusedPanes).toEqual(['pane-2'])
    }

    // 4. Open human gates in browser (deep-link only, no static credentials)
    const gatesRes = await executeHerdrAction('supersonic-open-human-gates', {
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
      action: 'supersonic-open-human-gates',
      openedUrls: ['https://gosupersonic.sh/projects/p-1/boards/b-1/tasks/t-140'],
    })
    expect(openedUrls).toEqual(['https://gosupersonic.sh/projects/p-1/boards/b-1/tasks/t-140'])

    // 5. Toggle queue runner and restore session state on Herdr startup
    const toggleRes = await executeHerdrAction('supersonic-toggle-runner', { driver, bridge })
    expect(toggleRes).toEqual({ action: 'supersonic-toggle-runner', runnerEnabled: true })

    // Simulate pane-2 surviving restart in idle state while a stale pane-99 is pruned
    bridge.recordBinding({
      paneId: 'pane-99',
      taskId: 't-stale',
      taskKey: 'ENG-99',
      role: 'developer',
      runId: 'run-stale',
      worktreePath: '/tmp/repo/.supersonic/worktrees/ENG-99',
      agent: 'codex',
      state: 'working',
    })
    createdPanes[1] = { ...createdPanes[1]!, state: 'idle' }

    const restored = await restoreHerdrSession({ driver, configDir })
    expect(restored.shouldRestoreRunner).toBe(true)
    expect(restored.prunedPaneIds).toEqual(['pane-99'])
    expect(restored.restoredBindings).toHaveLength(1)
    expect(restored.restoredBindings[0]?.state).toBe('idle')
    expect(loadHerdrSessionState(configDir).bindings).toHaveLength(1)
  })

  it('integrates Herdr blocked agent state into AutonomousQueueRunner safety policy (pauses role, preserves pane and dirty worktree)', async () => {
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
      binPath: '/usr/local/bin/herdr',
      platform: 'darwin',
      executor: async (_bin, args) => {
        if (args[2] === 'open') {
          return { stdout: JSON.stringify({ paneId: 'pane-runner-1' }), stderr: '' }
        }
        return {
          stdout: JSON.stringify({
            panes: [
              {
                paneId: 'pane-runner-1',
                title: 'Supersonic: ENG-500',
                cwd: '/tmp/repo/.supersonic/worktrees/ENG-500',
                state: currentState,
                runId: activeRunId,
              },
            ],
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

  it('opens human gates in local browser when controlling a remote machine from local Herdr UI, and falls back to OSC 8 links on headless SSH', async () => {
    const configDir = makeTempConfigDir()
    const snapshot = makeSnapshot()
    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call' && body.params?.['name'] === 'open_board') {
          return { content: [{ type: 'text', text: JSON.stringify(snapshot) }] }
        }
        return {}
      }),
    )
    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })

    // 1. Local Herdr UI targeting a remote SSH machine -> still opens local desktop browser
    const localUrls: string[] = []
    const localRemoteDriver = new HerdrHostDriver({
      env: {
        HERDR_BIN_PATH: '/usr/local/bin/herdr',
        HERDR_MACHINE: 'dev-server',
        HERDR_VIA: 'ssh://bastion',
      },
      platform: 'darwin',
    })
    const localBridge = new HerdrCockpitBridge({ driver: localRemoteDriver, configDir })
    const localRes = await executeHerdrAction('supersonic-open-human-gates', {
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
      action: 'supersonic-open-human-gates',
      openedUrls: ['https://gosupersonic.sh/projects/p-1/boards/b-1/tasks/t-140'],
    })
    expect(localUrls).toEqual(['https://gosupersonic.sh/projects/p-1/boards/b-1/tasks/t-140'])

    // 2. Headless plain-SSH host -> skips openBrowser, prints OSC 8 hyperlink + plain URL
    const headlessUrls: string[] = []
    const printedLines: string[] = []
    const oscChunks: string[] = []
    const sshDriver = new HerdrHostDriver({
      env: { SSH_TTY: '/dev/pts/1' },
      platform: 'linux',
      oscOutput: { write: (chunk) => oscChunks.push(chunk) },
    })
    const sshBridge = new HerdrCockpitBridge({ driver: sshDriver, configDir })
    const sshRes = await executeHerdrAction('supersonic-open-human-gates', {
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
    expect(sshRes.action).toBe('supersonic-open-human-gates')
    if (sshRes.action === 'supersonic-open-human-gates') {
      expect(sshRes.openedUrls).toEqual([
        'https://gosupersonic.sh/projects/p-1/boards/b-1/tasks/t-140',
      ])
      expect(sshRes.printedLinks).toHaveLength(1)
      expect(sshRes.printedLinks?.[0]).toContain('\u001b]8;;https://gosupersonic.sh/')
      expect(sshRes.printedLinks?.[0]).toContain('ENG-140: Approve production release')
    }
    expect(printedLines.join('')).toContain(
      'https://gosupersonic.sh/projects/p-1/boards/b-1/tasks/t-140',
    )

    // 3. Plain-SSH restoreHerdrSession & ingestAgentState do not throw and emit OSC 7501
    const restored = await restoreHerdrSession({ driver: sshDriver, configDir })
    expect(restored.restoredBindings).toEqual([])
    sshBridge.recordBinding({
      paneId: 'ssh-pane-1',
      taskId: 't-134',
      taskKey: 'ENG-134',
      role: 'developer',
      runId: 'run-ssh-1',
      worktreePath: '/srv/repo/.supersonic/worktrees/ENG-134',
      agent: 'claude-code',
      state: 'working',
    })
    sshBridge.ingestAgentState({
      type: 'agent.state',
      paneId: 'ssh-pane-1',
      state: 'blocked',
      runId: 'run-ssh-1',
      reason: 'Need human review',
      occurredAt: '2026-12-20T13:20:00.000Z',
    })
    expect(oscChunks.some((c) => c.includes('7501;state=blocked;task=ENG-134'))).toBe(true)
  })
})
