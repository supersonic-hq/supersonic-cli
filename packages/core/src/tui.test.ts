import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { McpClient, type BoardSnapshot } from './mcp-client'
import { createMcpHandler, createTestServer, DEFAULT_MCP_ENDPOINT } from './testing/msw'
import {
  createInitialCockpitState,
  deriveCockpitOsc7501State,
  getHumanGatedTasks,
  handleCockpitKey,
  launchTaskFromCockpit,
  renderCockpit,
  taskDeepLinkUrl,
} from './tui'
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

const sampleSnapshot: BoardSnapshot = {
  board: {
    id: 'b-1',
    name: 'Engineering',
    key: 'ENG',
    roles: ['developer', 'reviewer'],
    stage_order: ['Ready', 'In progress', 'Human review'],
    statuses: {
      Ready: { kind: 'claimable', role: null },
      'In progress': { kind: 'working', role: null },
      'Human review': { kind: 'human', role: null },
    },
  },
  tasks: [
    {
      id: 't-1',
      key: 'ENG-1',
      title: 'Implement TUI cockpit',
      status: 'Ready',
      role: 'developer',
      assignee_kind: 'role',
      checkpoint: 'Ready for dev',
    },
    {
      id: 't-2',
      key: 'ENG-2',
      title: 'Approve release key',
      status: 'Human review',
      role: null,
      assignee_kind: 'human',
      assignee_handle: 'victor',
    },
  ],
}

describe('TUI cockpit state, rendering, and keybindings', () => {
  it('renders board columns, human-gated attention list with deep-links, and task detail view', () => {
    let state = createInitialCockpitState({
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
    })

    const gated = getHumanGatedTasks(state)
    expect(gated).toHaveLength(1)
    expect(gated[0]?.deepLink).toBe('https://gosupersonic.sh/projects/p-1/tasks/t-2')
    expect(gated[0]?.deepLink).toBe(taskDeepLinkUrl('https://gosupersonic.sh', 'p-1', 'b-1', 't-2'))
    expect(taskDeepLinkUrl('https://gosupersonic.sh/', 'p/1', 'b-1', 't 2')).toBe(
      'https://gosupersonic.sh/projects/p%2F1/tasks/t%202',
    )

    // Toggle detail view with Enter
    state = handleCockpitKey(state, '\r').state
    expect(state.showDetail).toBe(true)

    const output = renderCockpit(state)
    expect(output).toContain('Human-Gated Attention (1):')
    expect(output).toContain('ENG-2 [@victor] Approve release key')
    expect(output).toContain('https://gosupersonic.sh/projects/p-1/tasks/t-2')
    expect(output).not.toContain('/boards/b-1/tasks/')
    expect(output).toContain('Checkpoint: Ready for dev')

    const hyperlinkOutput = renderCockpit(state, { hyperlink: true })
    expect(hyperlinkOutput).toContain(
      '\u001b]8;;https://gosupersonic.sh/projects/p-1/tasks/t-2\u001b\\https://gosupersonic.sh/projects/p-1/tasks/t-2\u001b]8;;\u001b\\',
    )

    expect(deriveCockpitOsc7501State(state)).toEqual({
      state: 'blocked',
      meta: { taskKey: 'ENG-2', reason: 'human_gated' },
    })

    const revokedState = { ...state, connectionMode: 'revoked' as const }
    expect(deriveCockpitOsc7501State(revokedState)).toEqual({
      state: 'error',
      meta: { reason: 'access_revoked' },
    })

    const workingState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: {
        ...sampleSnapshot,
        tasks: [
          {
            id: 't-3',
            key: 'ENG-3',
            title: 'Active task',
            status: 'In progress',
            role: 'developer',
            assignee_kind: 'role',
            leased: true,
          },
        ],
      },
    })
    expect(deriveCockpitOsc7501State(workingState)).toEqual({
      state: 'working',
      meta: { taskKey: 'ENG-3', role: 'developer' },
    })

    const idleState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: { ...sampleSnapshot, tasks: [sampleSnapshot.tasks[0]!] },
    })
    expect(deriveCockpitOsc7501State(idleState)).toEqual({ state: 'idle' })
  })

  it('handles runner toggle, launch, open link, navigation, and quit keys', () => {
    const initial = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
    })

    const toggled = handleCockpitKey(initial, 'r')
    expect(toggled.action).toEqual({ type: 'toggle_runner', enabled: true })
    expect(toggled.state.runnerEnabled).toBe(true)

    const launchRes = handleCockpitKey(toggled.state, 'l')
    expect(launchRes.action.type).toBe('launch')

    const openRes = handleCockpitKey(toggled.state, 'o')
    expect(openRes.action.type).toBe('open_link')

    // Move to Human review column -> 'l' opens web deep-link instead of claiming
    const col1 = handleCockpitKey(toggled.state, '\u001b[C').state
    const col2 = handleCockpitKey(col1, '\u001b[C').state
    const humanLaunch = handleCockpitKey(col2, 'l')
    expect(humanLaunch.action.type).toBe('open_link')

    const quitRes = handleCockpitKey(col2, 'q')
    expect(quitRes.action).toEqual({ type: 'quit' })
  })

  it('claims task via MSW and launches agent in isolated worktree from cockpit', async () => {
    let claimedTaskId = ''
    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call' && body.params?.['name'] === 'claim_task') {
          const args = z.record(z.string(), z.unknown()).parse(body.params['arguments'])
          claimedTaskId = String(args['task_id'])
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  lease_id: 'lease-99',
                  run_id: args['run_id'],
                  task: {
                    id: 't-1',
                    key: 'ENG-1',
                    title: 'Implement TUI cockpit',
                    status: 'In progress',
                  },
                }),
              },
            ],
          }
        }
        return {}
      }),
    )

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const wtProvider: WorktreeProvider = {
      async ensureWorktree(opts) {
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
    }

    let spawnedCmd = ''
    const result = await launchTaskFromCockpit({
      client,
      projectId: 'p-1',
      boardId: 'b-1',
      task: sampleSnapshot.tasks[0]!,
      agent: 'claude-code',
      repoRoot: '/tmp/repo',
      homeDir: '/tmp/no-home',
      worktreeProvider: wtProvider,
      spawner: (spec) => {
        spawnedCmd = spec.command
        return { waitForExit: async () => ({ exitCode: 0 }) }
      },
    })

    expect(claimedTaskId).toBe('t-1')
    expect(spawnedCmd).toBe('claude')
    expect(result.worktreePath).toBe('/tmp/repo/.supersonic/worktrees/ENG-1')
  })
})
