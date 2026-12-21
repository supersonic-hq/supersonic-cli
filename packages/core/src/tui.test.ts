import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { McpClient, type BoardSnapshot, type BoardTaskSummary } from './mcp-client'
import { createMcpHandler, createTestServer, DEFAULT_MCP_ENDPOINT } from './testing/msw'
import {
  createInitialCockpitState,
  deriveCockpitOsc7501State,
  getCockpitTabs,
  getHumanGatedTasks,
  getSelectedTask,
  getVisibleTasks,
  handleCockpitKey,
  launchTaskFromCockpit,
  parseCockpitKeys,
  renderCockpit,
  shouldUseColor,
  stripAnsi,
  taskDeepLinkUrl,
  truncateText,
  updateCockpitSnapshot,
  visibleLength,
  wrapText,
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
      title: 'Implement TUI cockpit with responsive ANSI panels and keyboard navigation',
      status: 'Ready',
      role: 'developer',
      assignee_kind: 'role',
      checkpoint: 'Ready for dev',
      description: 'Full description explaining keyboard input, raw mode, and layout rules.',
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

function makeLargeBoardSnapshot(): BoardSnapshot {
  const tasks: BoardTaskSummary[] = []
  for (let i = 1; i <= 25; i++) {
    tasks.push({
      id: `t-${String(i)}`,
      key: `ENG-${String(100 + i)}`,
      title: `Task ${String(i)}: Implement supercalifragilistic responsive terminal rendering without mid-word wrapping on narrow splits`,
      status: i <= 18 ? 'Ready' : i <= 22 ? 'In progress' : 'Human review',
      role: i <= 22 ? 'developer' : null,
      assignee_kind: i <= 22 ? 'role' : 'human',
      ...(i > 22 ? { assignee_handle: 'victor' } : {}),
      leased: i === 19 || i === 20,
      ...(i === 19 ? { lease_run: 'run-12345678-abcd' } : {}),
      checkpoint: `Checkpoint excerpt for task ${String(i)} describing completed checks and remaining polish.`,
      description: `Detailed specification for task ${String(i)} covering layout breakpoints, scrolling, and terminal restoration.`,
    })
  }
  return {
    board: {
      id: 'b-large',
      name: 'Platform Engineering',
      key: 'ENG',
      roles: ['developer', 'reviewer'],
      stage_order: ['Backlog', 'Ready', 'In progress', 'In review', 'Human review', 'Done'],
      statuses: {
        Backlog: { kind: 'waiting', role: null },
        Ready: { kind: 'claimable', role: null },
        'In progress': { kind: 'working', role: null },
        'In review': { kind: 'claimable', role: 'reviewer' },
        'Human review': { kind: 'human', role: null },
        Done: { kind: 'completed', role: null },
      },
    },
    tasks,
  }
}

function assertFitsViewport(rendered: string, width: number, height: number): string[] {
  const lines = rendered.replace(/\n$/, '').split('\n')
  expect(lines.length).toBeLessThanOrEqual(height)
  for (const line of lines) {
    expect(visibleLength(line)).toBeLessThanOrEqual(width)
  }
  return lines
}

describe('TUI cockpit state, rendering, and keybindings', () => {
  it('parses single-byte keys, multi-byte ANSI sequences, and batched key chunks cleanly', () => {
    expect(parseCockpitKeys('j')).toEqual(['j'])
    expect(parseCockpitKeys('\u001b[A\u001b[B\u001b[C\u001b[D')).toEqual([
      '\u001b[A',
      '\u001b[B',
      '\u001b[C',
      '\u001b[D',
    ])
    expect(parseCockpitKeys('\u001b[Z\u001b[5~\u001b[6~\u001b[H\u001b[F')).toEqual([
      '\u001b[Z',
      '\u001b[5~',
      '\u001b[6~',
      '\u001b[H',
      '\u001b[F',
    ])
    expect(parseCockpitKeys('\u001bOA\u001bOB\u001bOC\u001bOD')).toEqual([
      '\u001bOA',
      '\u001bOB',
      '\u001bOC',
      '\u001bOD',
    ])
    expect(parseCockpitKeys('\r\n\t\u0003\u001b')).toEqual(['\r', '\t', '\u0003', '\u001b'])
    expect(parseCockpitKeys('hljk?q')).toEqual(['h', 'l', 'j', 'k', '?', 'q'])
  })

  it('strips ANSI SGR and OSC 8 sequences accurately and truncates/wraps without overflow', () => {
    const styled =
      '\u001b[1;36mENG-1\u001b[0m \u001b]8;;https://gosupersonic.sh\u001b\\link\u001b]8;;\u001b\\'
    expect(stripAnsi(styled)).toBe('ENG-1 link')
    expect(visibleLength(styled)).toBe(10)

    expect(truncateText('Short title', 20)).toBe('Short title')
    expect(truncateText('A very long task title that needs truncation', 15)).toBe('A very long ta…')
    expect(visibleLength(truncateText('Line1\nLine2\tLine3', 10))).toBeLessThanOrEqual(10)

    const wrapped = wrapText('One two three four five six seven eight nine ten', 12, 2)
    expect(wrapped).toHaveLength(2)
    expect(wrapped[1]?.endsWith('…')).toBe(true)
    for (const line of wrapped) {
      expect(visibleLength(line)).toBeLessThanOrEqual(12)
    }

    expect(shouldUseColor({ env: {}, isTTY: true })).toBe(true)
    expect(shouldUseColor({ env: { NO_COLOR: '1' }, isTTY: true })).toBe(false)
    expect(shouldUseColor({ env: { TERM: 'dumb' }, isTTY: true })).toBe(false)
    expect(shouldUseColor({ env: {}, isTTY: false })).toBe(false)
  })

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
    expect(output).not.toContain('\u001b[')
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

  it('handles every advertised keybinding with zero key collisions', () => {
    const large = makeLargeBoardSnapshot()
    let state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-large',
      snapshot: large,
    })

    // Stage tabs include all stages + All
    const tabs = getCockpitTabs(large)
    expect(tabs.map((t) => t.label)).toEqual([
      'Backlog',
      'Ready',
      'In progress',
      'In review',
      'Human review',
      'Done',
      'All',
    ])

    // l moves RIGHT to Ready (zero collision with launch!)
    const afterL = handleCockpitKey(state, 'l')
    expect(afterL.action).toEqual({ type: 'none' })
    expect(afterL.state.selectedColumnIndex).toBe(1)
    state = afterL.state

    // h moves LEFT back to Backlog, arrow right moves back to Ready
    state = handleCockpitKey(state, 'h').state
    expect(state.selectedColumnIndex).toBe(0)
    state = handleCockpitKey(state, '\u001b[C').state
    expect(state.selectedColumnIndex).toBe(1)

    // Tab cycles forward and wraps from All -> Backlog; Shift+Tab wraps backward
    const allIdx = tabs.length - 1
    state = handleCockpitKey(state, 'a').state
    expect(state.selectedColumnIndex).toBe(allIdx)
    expect(getVisibleTasks(state)).toHaveLength(25)

    state = handleCockpitKey(state, '\t').state
    expect(state.selectedColumnIndex).toBe(0)

    state = handleCockpitKey(state, '\u001b[Z').state
    expect(state.selectedColumnIndex).toBe(allIdx)

    // 'a' toggles back to last stage (Backlog=0 -> switch to Ready=1 first)
    state = handleCockpitKey(state, '\t').state // 0
    state = handleCockpitKey(state, '\u001b[C').state // 1 (Ready, 18 tasks)
    expect(getVisibleTasks(state)).toHaveLength(18)

    // j / k / arrows / PageDown / PageUp / End / Home
    state = handleCockpitKey(state, 'j').state
    expect(state.selectedTaskIndex).toBe(1)
    state = handleCockpitKey(state, '\u001b[B').state
    expect(state.selectedTaskIndex).toBe(2)
    state = handleCockpitKey(state, 'k').state
    expect(state.selectedTaskIndex).toBe(1)
    state = handleCockpitKey(state, '\u001b[A').state
    expect(state.selectedTaskIndex).toBe(0)

    state = handleCockpitKey(state, '\u001b[6~', { pageSize: 5 }).state
    expect(state.selectedTaskIndex).toBe(5)
    state = handleCockpitKey(state, '\u001b[5~', { pageSize: 5 }).state
    expect(state.selectedTaskIndex).toBe(0)
    state = handleCockpitKey(state, '\u001b[F').state
    expect(state.selectedTaskIndex).toBe(17)
    state = handleCockpitKey(state, '\u001b[H').state
    expect(state.selectedTaskIndex).toBe(0)

    // Enter toggles detail, Esc closes detail
    state = handleCockpitKey(state, '\r').state
    expect(state.showDetail).toBe(true)
    state = handleCockpitKey(state, '\u001b').state
    expect(state.showDetail).toBe(false)

    // '?' toggles help overlay; while help is open, navigation/launch are ignored until Esc/?
    state = handleCockpitKey(state, '?').state
    expect(state.showHelp).toBe(true)
    expect(handleCockpitKey(state, 'x').action).toEqual({ type: 'none' })
    state = handleCockpitKey(state, '\u001b').state
    expect(state.showHelp).toBe(false)

    // 'x' launches non-human-gated task
    const launchRes = handleCockpitKey(state, 'x')
    expect(launchRes.action.type).toBe('launch')
    if (launchRes.action.type === 'launch') {
      expect(launchRes.action.task.key).toBe('ENG-101')
    }

    // 'o' opens link
    const openRes = handleCockpitKey(state, 'o')
    expect(openRes.action.type).toBe('open_link')

    // 'r' refreshes board immediately (never toggles runner)
    const refreshRes = handleCockpitKey(state, 'r')
    expect(refreshRes.action).toEqual({ type: 'refresh' })
    expect(refreshRes.state.runnerEnabled).toBe(false)

    // 'R' does NOT fake Runner: ON when runnerConfigured is false
    const unconfiguredRunner = handleCockpitKey(state, 'R')
    expect(unconfiguredRunner.state.runnerEnabled).toBe(false)
    expect(unconfiguredRunner.state.statusMessage).toContain('config.json')
    expect(unconfiguredRunner.action).toEqual({ type: 'toggle_runner', enabled: true })

    // 'R' toggles real runner when runnerConfigured is true
    const configuredState = { ...state, runnerConfigured: true }
    const startRunner = handleCockpitKey(configuredState, 'R')
    expect(startRunner.state.runnerEnabled).toBe(true)
    expect(startRunner.action).toEqual({ type: 'toggle_runner', enabled: true })
    const stopRunner = handleCockpitKey(startRunner.state, 'R')
    expect(stopRunner.state.runnerEnabled).toBe(false)
    expect(stopRunner.action).toEqual({ type: 'toggle_runner', enabled: false })

    // Move to Human review -> 'x' opens web deep-link instead of claiming
    const humanTabIdx = tabs.findIndex((t) => t.label === 'Human review')
    const humanState = { ...state, selectedColumnIndex: humanTabIdx, selectedTaskIndex: 0 }
    const humanLaunch = handleCockpitKey(humanState, 'x')
    expect(humanLaunch.action.type).toBe('open_link')

    // 'q' and Ctrl+C quit cleanly
    expect(handleCockpitKey(state, 'q').action).toEqual({ type: 'quit' })
    expect(handleCockpitKey(state, '\u0003').action).toEqual({ type: 'quit' })
  })

  it('adapts responsively to 60x20 narrow, 90x28 medium, and 140x40 wide viewports with zero line overflow', () => {
    const large = makeLargeBoardSnapshot()
    let state = createInitialCockpitState({
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      boardId: 'b-large',
      snapshot: large,
    })
    // Select Ready stage (index 1, 18 tasks), scroll down to task 12, and open detail
    state = handleCockpitKey(state, 'l').state
    for (let i = 0; i < 11; i++) {
      state = handleCockpitKey(state, 'j').state
    }
    state = { ...state, connectionMode: 'stream', showDetail: true }

    // 1. Narrow split: 60x20 (bottom drawer, windowed tabs, zero overflow)
    const narrow = renderCockpit(state, {
      width: 60,
      height: 20,
      color: true,
      hyperlink: true,
      interactive: true,
    })
    const narrowLines = assertFitsViewport(narrow, 60, 20)
    expect(narrow).toContain('\u001b[')
    expect(stripAnsi(narrow)).toContain('ENG-112')
    expect(stripAnsi(narrow)).toContain('Detail · ENG-112')
    expect(stripAnsi(narrow)).toContain('…')
    // Narrow uses bottom drawer, not side-by-side '│' split
    expect(narrowLines.some((l) => stripAnsi(l).includes(' │ '))).toBe(false)

    // 2. Medium viewport: 90x28 (bottom drawer, full badges, zero overflow)
    const medium = renderCockpit(state, {
      width: 90,
      height: 28,
      color: true,
      hyperlink: true,
      interactive: true,
    })
    const mediumLines = assertFitsViewport(medium, 90, 28)
    expect(stripAnsi(medium)).toContain('Supersonic Cockpit')
    expect(stripAnsi(medium)).toContain('● stream')
    expect(stripAnsi(medium)).toContain('Detail · ENG-112')
    expect(mediumLines.some((l) => stripAnsi(l).includes(' │ '))).toBe(false)

    // 3. Wide viewport: 140x40 (right split detail panel with vertical divider, zero overflow)
    const wide = renderCockpit(state, {
      width: 140,
      height: 40,
      color: true,
      hyperlink: true,
      interactive: true,
    })
    const wideLines = assertFitsViewport(wide, 140, 40)
    expect(wideLines.some((l) => stripAnsi(l).includes(' │ '))).toBe(true)
    expect(stripAnsi(wide)).toContain('Detail · ENG-112')
    expect(stripAnsi(wide)).toContain('Checkpoint:')
    expect(stripAnsi(wide)).toContain('Description:')
    expect(wide).toContain('\u001b]8;;https://gosupersonic.sh/projects/p-1/tasks/t-12\u001b\\')

    // 4. NO_COLOR / color: false produces zero SGR ANSI escape sequences
    const noColor = renderCockpit(state, {
      width: 90,
      height: 28,
      color: false,
      hyperlink: false,
      interactive: true,
    })
    assertFitsViewport(noColor, 90, 28)
    expect(noColor).not.toContain('\u001b')
    expect(noColor).toContain('> ENG-112')

    // 5. Scrolling indicators appear when task list exceeds viewport
    const scrollState = { ...state, showDetail: false }
    const scrolled = renderCockpit(scrollState, {
      width: 60,
      height: 16,
      color: false,
      interactive: true,
    })
    assertFitsViewport(scrolled, 60, 16)
    expect(scrolled).toContain('12/18')
    expect(scrolled).toContain('▲')
    expect(scrolled).toContain('▼')

    // 6. Help overlay fits cleanly at all three sizes
    const helpState = { ...state, showHelp: true }
    for (const [w, h] of [
      [60, 20],
      [90, 28],
      [140, 40],
    ] as const) {
      const helpRendered = renderCockpit(helpState, {
        width: w,
        height: h,
        color: true,
        interactive: true,
      })
      assertFitsViewport(helpRendered, w, h)
      expect(stripAnsi(helpRendered)).toContain('Keyboard Shortcuts')
    }
  })

  it('preserves selected task identity across board snapshot refreshes and clamps when removed', () => {
    const large = makeLargeBoardSnapshot()
    let state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-large',
      snapshot: large,
    })
    state = handleCockpitKey(state, 'l').state // Ready
    state = handleCockpitKey(state, 'j').state // ENG-102 (t-2)
    expect(getSelectedTask(state)?.id).toBe('t-2')

    // Refresh drops t-1, so t-2 moves to index 0 -> selection follows t-2!
    const shifted = updateCockpitSnapshot(state, {
      ...large,
      tasks: large.tasks.filter((t) => t.id !== 't-1'),
    })
    expect(getSelectedTask(shifted)?.id).toBe('t-2')
    expect(shifted.selectedTaskIndex).toBe(0)

    // Refresh removes all Ready tasks -> clamps safely to 0 with undefined selected task
    const emptied = updateCockpitSnapshot(shifted, {
      ...large,
      tasks: large.tasks.filter((t) => t.status !== 'Ready'),
    })
    expect(emptied.selectedTaskIndex).toBe(0)
    expect(getSelectedTask(emptied)).toBeUndefined()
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
