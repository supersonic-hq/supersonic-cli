import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { McpClient, type BoardSnapshot, type BoardTaskSummary } from './mcp-client'
import { createMcpHandler, createTestServer, DEFAULT_MCP_ENDPOINT } from './testing/msw'
import { formatOsc8Hyperlink, formatTerminalLinkLine } from './terminal'
import {
  SUPERSONIC_JET_GRID_COMPACT,
  SUPERSONIC_JET_GRID_FULL,
  appendRunnerActivity,
  createInitialCockpitState,
  deriveCockpitOsc7501State,
  detectColorDepth,
  getCockpitTabs,
  getHumanGatedTasks,
  getSelectedTask,
  getVisibleTasks,
  handleCockpitKey,
  isWorkersTabActive,
  launchTaskFromCockpit,
  parseCockpitKeys,
  renderCockpit,
  renderHalfBlockPixelArt,
  shouldUseColor,
  stripAnsi,
  taskDeepLinkUrl,
  truncateText,
  updateCockpitSnapshot,
  visibleLength,
  wrapText,
  type ColorDepth,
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

function assertBalancedEscapes(input: string): void {
  let i = 0
  const len = input.length
  let osc8Open = false

  while (i < len) {
    if (input.charCodeAt(i) === 0x1b) {
      expect(i + 1).toBeLessThan(len)
      const next = input.charCodeAt(i + 1)
      if (next === 0x5b) {
        // CSI must terminate with 0x40..0x7e
        let j = i + 2
        let terminated = false
        while (j < len) {
          const c = input.charCodeAt(j)
          j += 1
          if (c >= 0x40 && c <= 0x7e) {
            terminated = true
            break
          }
        }
        expect(terminated).toBe(true)
        i = j
        continue
      }
      if (next === 0x5d) {
        // OSC must terminate with BEL (\u0007) or ST (\u001b\\)
        let j = i + 2
        let terminatorLen = 0
        while (j < len) {
          const c = input.charCodeAt(j)
          if (c === 0x07) {
            terminatorLen = 1
            j += 1
            break
          }
          if (c === 0x1b && j + 1 < len && input.charCodeAt(j + 1) === 0x5c) {
            terminatorLen = 2
            j += 2
            break
          }
          j += 1
        }
        expect(terminatorLen).toBeGreaterThan(0)
        const seq = input.slice(i, j)
        if (seq.startsWith('\u001b]8;')) {
          const payload = seq.slice(4, seq.length - terminatorLen)
          const semiIdx = payload.indexOf(';')
          const uri = semiIdx === -1 ? '' : payload.slice(semiIdx + 1)
          osc8Open = uri.length > 0
        }
        i = j
        continue
      }
      i += 2
      continue
    }
    i += 1
  }

  expect(osc8Open).toBe(false)
}

function assertFitsViewport(rendered: string, width: number, height: number): string[] {
  expect(rendered.endsWith('\n')).toBe(false)
  const lines = rendered.split('\n')
  expect(lines.length).toBe(height)
  for (const line of lines) {
    assertBalancedEscapes(line)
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

    const reconnectingState = { ...state, connectionMode: 'reconnecting' as const }
    const reconnectingPlain = renderCockpit(reconnectingState, {
      width: 100,
      height: 24,
      color: false,
    })
    expect(reconnectingPlain).toContain('◐ reconnecting')
    const reconnectingColor = renderCockpit(reconnectingState, {
      width: 100,
      height: 24,
      color: 'truecolor',
    })
    // Attention Amber (#f4c77b = 244;199;123)
    expect(reconnectingColor).toContain('\u001b[38;2;244;199;123m◐ reconnecting\u001b[0m')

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

    // Stage tabs include All + all stages (Workers is now top-level 4 Workers)
    const tabs = getCockpitTabs(large)
    expect(tabs.map((t) => t.label)).toEqual([
      'All',
      'Backlog',
      'Ready',
      'In progress',
      'In review',
      'Human review',
      'Done',
    ])

    // l moves RIGHT from All (0) -> Backlog (1) -> Ready (2)
    const afterL = handleCockpitKey(state, 'l')
    expect(afterL.action).toEqual({ type: 'none' })
    expect(afterL.state.selectedColumnIndex).toBe(1)
    state = afterL.state

    // h moves LEFT back to All (0), arrow right moves to Backlog (1), then Ready (2)
    state = handleCockpitKey(state, 'h').state
    expect(state.selectedColumnIndex).toBe(0)
    state = handleCockpitKey(state, '\u001b[C').state
    expect(state.selectedColumnIndex).toBe(1)
    state = handleCockpitKey(state, '\u001b[C').state
    expect(state.selectedColumnIndex).toBe(2)

    // 'a' toggles All (0) <-> last stage (Ready = 2); 'w' toggles top-level Workers view
    state = handleCockpitKey(state, 'a').state
    expect(state.selectedColumnIndex).toBe(0)
    expect(getVisibleTasks(state)).toHaveLength(25)

    state = handleCockpitKey(state, 'w').state
    expect(state.activeView).toBe('workers')
    expect(isWorkersTabActive(state)).toBe(true)

    // '1'..'4' switch top-level views directly
    state = handleCockpitKey(state, '2').state
    expect(state.activeView).toBe('docs')
    state = handleCockpitKey(state, '3').state
    expect(state.activeView).toBe('calendar')
    state = handleCockpitKey(state, '4').state
    expect(state.activeView).toBe('workers')

    // 'w' toggles back to Board
    state = handleCockpitKey(state, 'w').state
    expect(state.activeView).toBe('board')

    // Tab wraps across Board stages (0 -> 1 -> ... -> last -> 0); Shift+Tab wraps backward
    const lastStageIdx = tabs.length - 1
    state = handleCockpitKey(state, '\u001b[Z').state
    expect(state.selectedColumnIndex).toBe(lastStageIdx)
    state = handleCockpitKey(state, '\t').state
    expect(state.selectedColumnIndex).toBe(0)

    // Switch back to Ready (2, 18 tasks)
    state = handleCockpitKey(state, 'l').state
    state = handleCockpitKey(state, 'l').state
    expect(state.selectedColumnIndex).toBe(2)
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

    // 'R' does NOT fake Runner: ON when runnerConfigured is false (triggers in-place setup wizard)
    const unconfiguredRunner = handleCockpitKey(state, 'R')
    expect(unconfiguredRunner.state.runnerEnabled).toBe(false)
    expect(unconfiguredRunner.state.statusMessage).toContain('runner role setup')
    expect(unconfiguredRunner.action).toEqual({ type: 'toggle_runner', enabled: true })

    // 'C' opens runner role setup anytime from any tab
    const configureRes = handleCockpitKey(state, 'C')
    expect(configureRes.action).toEqual({ type: 'configure_runner' })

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
    // Select Ready stage (index 2, 18 tasks), scroll down to task 12, and open detail
    state = handleCockpitKey(state, 'l').state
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

    // 2. Medium viewport: 90x28 (bottom drawer, 2-row brand masthead, full badges, zero overflow)
    const medium = renderCockpit(state, {
      width: 90,
      height: 28,
      color: true,
      hyperlink: true,
      interactive: true,
    })
    const mediumLines = assertFitsViewport(medium, 90, 28)
    expect(stripAnsi(medium)).toContain('S U P E R S O N I C')
    expect(stripAnsi(medium)).toContain('Cockpit')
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
    expect(stripAnsi(wide)).toContain('Checkpoint')
    expect(stripAnsi(wide)).toContain('Description')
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

    // 7. Snapshot mode (--once) still ends with a trailing newline, while interactive frames never do
    const snapshot = renderCockpit(state)
    expect(snapshot.endsWith('\n')).toBe(true)
  })

  it('packs 2 vertical pixels per terminal row with transparent background across TrueColor, 256, 16, and NO_COLOR', () => {
    const sampleGrid = ['.H.O.', '..DO.', 'W.M.S']

    // TrueColor: packs 3 pixel rows into 2 terminal rows, preserving leading/empty spaces and restoring default bg (49)
    const tc = renderHalfBlockPixelArt(sampleGrid, 'truecolor')
    expect(tc).toHaveLength(2)
    for (const line of tc) {
      assertBalancedEscapes(line)
      expect(visibleLength(line)).toBe(5)
    }
    expect(stripAnsi(tc[0]!)).toBe(' ▀▄█ ')
    expect(stripAnsi(tc[1]!)).toBe('▀ ▀ ▀')
    // Leading empty space must NOT have any ANSI background painted before it
    expect(tc[0]!.startsWith(' \u001b[')).toBe(true)
    // Exact Supersonic brand RGB values
    expect(tc[0]).toContain('38;2;255;157;112') // H #ff9d70
    expect(tc[0]).toContain('38;2;201;73;34') // D #c94922
    expect(tc[0]).toContain('38;2;245;106;59') // O #f56a3b
    expect(tc[1]).toContain('38;2;243;239;230') // W #f3efe6
    expect(tc[1]).toContain('38;2;192;195;195') // M #c0c3c3
    expect(tc[1]).toContain('38;2;118;128;139') // S #76808b

    // Dual-color top+bottom pixel emits both FG and BG, then restores transparent BG (\u001b[49m) on next single-half pixel
    const dualGrid = ['HO', 'D.']
    const dualTc = renderHalfBlockPixelArt(dualGrid, 'truecolor')
    expect(dualTc).toHaveLength(1)
    assertBalancedEscapes(dualTc[0]!)
    expect(stripAnsi(dualTc[0]!)).toBe('▀▀')
    expect(dualTc[0]).toContain('38;2;255;157;112;48;2;201;73;34')
    expect(dualTc[0]).toContain('\u001b[49;38;2;245;106;59m')
    expect(dualTc[0]!.endsWith('\u001b[0m')).toBe(true)

    // 256-color quantization: uses 38;5; / 48;5; and never 24-bit codes
    const dual256 = renderHalfBlockPixelArt(dualGrid, 'ansi256')
    assertBalancedEscapes(dual256[0]!)
    expect(dual256[0]).toContain('38;5;216;48;5;166')
    expect(dual256[0]).toContain('49;38;5;209')
    expect(dual256[0]).not.toContain('38;2;')
    expect(dual256[0]).not.toContain('48;2;')

    // 16-color quantization: uses standard 16-color SGR codes and never 256/truecolor codes
    const dual16 = renderHalfBlockPixelArt(dualGrid, 'ansi16')
    assertBalancedEscapes(dual16[0]!)
    expect(dual16[0]).toContain('\u001b[33;41m')
    expect(dual16[0]).toContain('\u001b[49;91m')
    expect(dual16[0]).not.toContain('38;2;')
    expect(dual16[0]).not.toContain('38;5;')
    expect(dual16[0]).not.toContain('48;2;')
    expect(dual16[0]).not.toContain('48;5;')

    // NO_COLOR ('none') emits zero ANSI escapes
    const dualNone = renderHalfBlockPixelArt(dualGrid, 'none')
    expect(dualNone).toEqual(['▀▀'])
    expect(renderHalfBlockPixelArt([], 'truecolor')).toEqual([])

    // Official Supersonic jet grids maintain exact rectangular widths and balanced escapes across every color depth
    for (const [grid, expectedRows, expectedCols] of [
      [SUPERSONIC_JET_GRID_FULL, 4, 15],
      [SUPERSONIC_JET_GRID_COMPACT, 3, 13],
    ] as const) {
      for (const depth of ['truecolor', 'ansi256', 'ansi16', 'none'] as ColorDepth[]) {
        const rendered = renderHalfBlockPixelArt(grid, depth)
        expect(rendered).toHaveLength(expectedRows)
        for (const row of rendered) {
          assertBalancedEscapes(row)
          expect(visibleLength(row)).toBe(expectedCols)
          if (depth === 'none') {
            expect(row).not.toContain('\u001b')
          }
        }
      }
    }
  })

  it('renders the Supersonic pixel-art origami jet masthead, official palette, color-depth fallbacks, and NO_COLOR ASCII fallback within strict bounds', () => {
    const large = makeLargeBoardSnapshot()
    let state = createInitialCockpitState({
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      boardId: 'b-large',
      snapshot: large,
      runnerConfigured: true,
    })
    state = handleCockpitKey(state, 'l').state // Backlog (1)
    state = handleCockpitKey(state, 'l').state // Ready (2)
    state = {
      ...state,
      connectionMode: 'stream',
      runnerEnabled: true,
      showDetail: true,
      statusMessage: 'Board refreshed (25 tasks).',
    }

    // 1. Color depth auto-detection across TrueColor, 256-color, 16-color, and NO_COLOR/non-TTY
    expect(detectColorDepth({ env: { NO_COLOR: '1', COLORTERM: 'truecolor' }, isTTY: true })).toBe(
      'none',
    )
    expect(detectColorDepth({ env: { TERM: 'dumb', COLORTERM: 'truecolor' }, isTTY: true })).toBe(
      'none',
    )
    expect(detectColorDepth({ env: { COLORTERM: 'truecolor' }, isTTY: false })).toBe('none')
    expect(detectColorDepth({ env: { COLORTERM: 'truecolor' }, isTTY: true })).toBe('truecolor')
    expect(detectColorDepth({ env: { COLORTERM: '24bit' }, isTTY: true })).toBe('truecolor')
    expect(detectColorDepth({ env: { TERM_PROGRAM: 'ghostty' }, isTTY: true })).toBe('truecolor')
    expect(detectColorDepth({ env: { TERM: 'xterm-256color' }, isTTY: true })).toBe('ansi256')
    expect(detectColorDepth({ env: { TERM_PROGRAM: 'Apple_Terminal' }, isTTY: true })).toBe(
      'ansi256',
    )
    expect(detectColorDepth({ env: { TERM: 'xterm' }, isTTY: true })).toBe('ansi16')

    // 2. Wide & Medium (>= 80 cols, >= 18 rows) render 4-row half-block pixel-art origami jet + centered SUPERSONIC lockup
    for (const [w, h] of [
      [80, 24],
      [90, 28],
      [140, 40],
    ] as const) {
      const rendered = renderCockpit(state, {
        width: w,
        height: h,
        color: 'truecolor',
        interactive: true,
      })
      const lines = assertFitsViewport(rendered, w, h)
      const top0 = stripAnsi(lines[0] ?? '')
      const top1 = stripAnsi(lines[1] ?? '')
      const top2 = stripAnsi(lines[2] ?? '')
      const top3 = stripAnsi(lines[3] ?? '')
      const rule4 = stripAnsi(lines[4] ?? '')

      // 4-row pixel-art origami jet uses Unicode half-blocks (▀/▄/█), preserves leading transparent spaces, never old ASCII/triangle art
      const mastheadPlain = [top0, top1, top2, top3].join('\n')
      expect(mastheadPlain).toMatch(/[▀▄█]/)
      expect(mastheadPlain).not.toContain('◥◣◢██◤')
      expect(mastheadPlain).not.toContain('\\__//>')
      expect(top0.startsWith('    ')).toBe(true) // leading transparent space preserved (never trimmed!)
      expect(top3.startsWith('▀')).toBe(true)
      expect(rule4).toMatch(/^─+$/)

      // Vertically centered wordmark + metadata on rows 1 & 2
      expect(top1).toContain(w >= 88 ? 'S U P E R S O N I C' : 'SUPERSONIC')
      expect(top1).toContain('ENG')
      expect(top2).toContain('● stream')
      expect(top2).toContain('Runner:ON')
      expect(top2).toContain('▲ 3 gates')

      // Official dark-mode brand TrueColor SGR values (both FG and half-block BG + transparent bg reset 49)
      expect(rendered).toContain('\u001b[1;38;2;245;106;59m') // Signal Orange #f56a3b
      expect(rendered).toContain('38;2;255;157;112') // Signal Orange highlight #ff9d70
      expect(rendered).toContain('38;2;201;73;34') // Signal Orange deep #c94922
      expect(rendered).toContain('48;2;245;106;59') // Half-block paired pixel BG
      expect(rendered).toContain('49;') // Transparent terminal background restoration
      expect(rendered).toContain('\u001b[38;2;45;212;191m') // Teal #2dd4bf
      expect(rendered).toContain('\u001b[1;38;2;243;239;230m') // Warm Paper #f3efe6
      expect(rendered).toContain('\u001b[38;2;155;168;184m') // Muted Slate #9ba8b8
      expect(rendered).toContain('\u001b[38;2;244;199;123m') // Attention Amber #f4c77b
      expect(rendered).toContain('\u001b[48;2;53;40;21m') // Attention Amber subtle surface #352815
      expect(rendered).toContain('\u001b[48;2;27;42;61m') // Active row subtle surface #1b2a3d
      expect(stripAnsi(rendered)).toContain('[o] open')
    }

    // 2b. Compact wide/short viewport (80x16) renders 3-row (13x6) pixel-art origami jet
    const compactWide = renderCockpit(state, {
      width: 80,
      height: 16,
      color: 'truecolor',
      interactive: true,
    })
    const compactWideLines = assertFitsViewport(compactWide, 80, 16)
    expect(stripAnsi(compactWideLines[0] ?? '')).toMatch(/[▀▄█]/)
    expect(stripAnsi(compactWideLines[0] ?? '')).toContain('SUPERSONIC')
    expect(stripAnsi(compactWideLines[2] ?? '')).toMatch(/[▀▄█]/)
    expect(stripAnsi(compactWideLines[3] ?? '')).toMatch(/^─+$/)

    // 3. Narrow / phone (< 80 cols) and short splits (< 16 rows): omit jet mark completely and render crisp single-row SUPERSONIC · ENG lockup
    for (const [w, h] of [
      [48, 24],
      [60, 20],
      [79, 22],
      [90, 15],
    ] as const) {
      const narrowSingle = renderCockpit(state, {
        width: w,
        height: h,
        color: 'truecolor',
        interactive: true,
      })
      const lines = assertFitsViewport(narrowSingle, w, h)
      const top0 = stripAnsi(lines[0] ?? '')
      const rule1 = stripAnsi(lines[1] ?? '')
      expect(top0).not.toMatch(/[▀▄█]/)
      expect(top0).not.toContain('//>>')
      expect(top0.startsWith('SUPERSONIC · ENG')).toBe(true)
      expect(top0).toContain('● stream')
      expect(top0).toContain('R:ON')
      expect(top0).toContain('▲3')
      expect(rule1).toMatch(/^─+$/)
      if (h >= 16) {
        expect(stripAnsi(narrowSingle)).toContain('[o]')
      }
    }

    for (const [w, h] of [
      [30, 12],
      [48, 16],
    ] as const) {
      const narrowTight = renderCockpit(state, {
        width: w,
        height: h,
        color: 'truecolor',
        interactive: true,
      })
      const lines = assertFitsViewport(narrowTight, w, h)
      const top0 = stripAnsi(lines[0] ?? '')
      const rule1 = stripAnsi(lines[1] ?? '')
      expect(top0).not.toMatch(/[▀▄█]/)
      expect(top0).not.toContain('//>>')
      expect(top0.startsWith('SUPERSONIC · ENG')).toBe(true)
      expect(top0).toContain('R:ON')
      expect(top0).toContain('▲3')
      expect(rule1).toMatch(/^─+$/)
      if (h >= 16) {
        expect(stripAnsi(narrowTight)).toContain('[o]')
      }
    }

    // Ultra-narrow graceful compaction: SUPERSONIC · KEY -> SUPERSONIC KEY -> KEY
    const longKeyState = createInitialCockpitState({
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      boardId: 'b-long',
      snapshot: {
        ...large,
        board: {
          ...large.board,
          key: 'PLATFORM',
        },
      },
      runnerConfigured: true,
    })
    const longKeyActive = {
      ...longKeyState,
      connectionMode: 'stream' as const,
      runnerEnabled: true,
    }
    const compactKeyFrame = renderCockpit(longKeyActive, {
      width: 30,
      height: 16,
      color: 'truecolor',
      interactive: true,
    })
    const compactKeyLines = assertFitsViewport(compactKeyFrame, 30, 16)
    expect(stripAnsi(compactKeyLines[0] ?? '')).not.toMatch(/[▀▄█]/)
    expect(stripAnsi(compactKeyLines[0] ?? '').startsWith('SUPERSONIC PLATFORM')).toBe(true)

    const veryLongKeyState = {
      ...longKeyActive,
      snapshot: {
        ...large,
        board: {
          ...large.board,
          key: 'INFRASTRUCTUREOPS',
        },
      },
    }
    const tinyKeyFrame = renderCockpit(veryLongKeyState, {
      width: 30,
      height: 16,
      color: 'truecolor',
      interactive: true,
    })
    const tinyKeyLines = assertFitsViewport(tinyKeyFrame, 30, 16)
    expect(stripAnsi(tinyKeyLines[0] ?? '')).not.toMatch(/[▀▄█]/)
    expect(stripAnsi(tinyKeyLines[0] ?? '').startsWith('INFRASTRUCTUREOPS')).toBe(true)

    // Narrow viewport renders passive update badge right-aligned in single-row masthead when space allows
    const narrowUpdateState = {
      ...state,
      updateNotice: { kind: 'staged' as const, version: '0.19.1' },
    }
    for (const [w, h] of [
      [48, 24],
      [60, 20],
    ] as const) {
      const frame = renderCockpit(narrowUpdateState, {
        width: w,
        height: h,
        color: 'truecolor',
        interactive: true,
      })
      const lines = assertFitsViewport(frame, w, h)
      const top0 = stripAnsi(lines[0] ?? '')
      expect(top0).not.toMatch(/[▀▄█]/)
      expect(top0.startsWith('SUPERSONIC · ENG')).toBe(true)
      expect(top0).toContain('↑ v0.19.1')
    }

    // 4. Clean 256-color and 16-color palette fallbacks plus Coral error/revoked treatment
    const revokedState = {
      ...state,
      connectionMode: 'revoked' as const,
      statusMessage: 'Access revoked.',
    }
    const truecolorRevoked = renderCockpit(revokedState, {
      width: 90,
      height: 28,
      color: 'truecolor',
      interactive: true,
    })
    assertFitsViewport(truecolorRevoked, 90, 28)
    expect(truecolorRevoked).toContain('\u001b[1;38;2;248;113;113m') // Coral #f87171

    const ansi256 = renderCockpit(state, {
      width: 90,
      height: 28,
      color: 'ansi256',
      interactive: true,
    })
    const ansi256Lines = assertFitsViewport(ansi256, 90, 28)
    expect(stripAnsi(ansi256Lines[0] ?? '')).toMatch(/[▀▄█]/)
    expect(ansi256).toContain('\u001b[38;5;')
    expect(ansi256).toContain('48;5;')
    expect(ansi256).not.toContain('38;2;')
    expect(ansi256).not.toContain('48;2;')

    const ansi16 = renderCockpit(state, {
      width: 90,
      height: 28,
      color: 'ansi16',
      interactive: true,
    })
    const ansi16Lines = assertFitsViewport(ansi16, 90, 28)
    expect(stripAnsi(ansi16Lines[0] ?? '')).toMatch(/[▀▄█]/)
    expect(ansi16).toContain('\u001b[')
    expect(ansi16).not.toContain('38;2;')
    expect(ansi16).not.toContain('38;5;')
    expect(ansi16).not.toContain('48;2;')
    expect(ansi16).not.toContain('48;5;')

    // 5. NO_COLOR / 'none' uses clean ASCII origami jet fallback at both narrow and wide sizes
    const noColorWide = renderCockpit(state, {
      width: 90,
      height: 28,
      color: 'none',
      interactive: true,
    })
    const noColorWideLines = assertFitsViewport(noColorWide, 90, 28)
    expect(noColorWide).not.toContain('\u001b')
    expect(noColorWide).not.toMatch(/[▀▄█]/)
    expect(noColorWideLines[0]).toContain('\\__//>')
    expect(noColorWideLines[1]).toContain('//===\\/')
    expect(noColorWideLines[0]).toContain('S U P E R S O N I C')

    const noColorNarrow = renderCockpit(state, {
      width: 60,
      height: 20,
      color: 'none',
      interactive: true,
    })
    const noColorNarrowLines = assertFitsViewport(noColorNarrow, 60, 20)
    expect(noColorNarrow).not.toContain('\u001b')
    expect(noColorNarrow).not.toMatch(/[▀▄█]/)
    expect(noColorNarrowLines[0]).not.toContain('//>>')
    expect(noColorNarrowLines[0]?.startsWith('SUPERSONIC · ENG')).toBe(true)

    // 6. All tab + Detail + Help overlay remain strictly bounded across every color depth & viewport
    const allState = { ...handleCockpitKey(state, 'a').state, showDetail: true }
    for (const depth of ['none', 'ansi16', 'ansi256', 'truecolor'] as ColorDepth[]) {
      for (const [w, h] of [
        [30, 12],
        [48, 16],
        [48, 24],
        [60, 20],
        [79, 22],
        [80, 16],
        [80, 24],
        [90, 28],
        [140, 40],
      ] as const) {
        assertFitsViewport(
          renderCockpit(allState, { width: w, height: h, color: depth, interactive: true }),
          w,
          h,
        )
        assertFitsViewport(
          renderCockpit(
            { ...allState, showHelp: true },
            { width: w, height: h, color: depth, interactive: true },
          ),
          w,
          h,
        )
      }
    }
  })

  it('truncates OSC 8 hyperlinks and SGR-styled text without ever leaving unterminated escape sequences', () => {
    const projectUuid = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const taskUuid = '7597ec86-0251-40f3-9e70-6d48c950d5ee'
    const url = taskDeepLinkUrl('https://gosupersonic.sh', projectUuid, 'b-1', taskUuid)
    const sshStatus = `Open in browser: ${formatTerminalLinkLine(url, 'ENG-199')}`

    // Verify direct truncateText at 60, 90, and tight widths (mid-OSC-8 label and right before OSC-8)
    for (const width of [90, 60, 24, 20, 18, 10, 1]) {
      const truncated = truncateText(sshStatus, width)
      assertBalancedEscapes(truncated)
      expect(visibleLength(truncated)).toBeLessThanOrEqual(width)
    }

    // At 60 and 90 cols, the clickable ENG-199 OSC 8 link survives intact while the trailing URL truncates
    for (const width of [60, 90]) {
      const truncated = truncateText(sshStatus, width)
      expect(truncated).toContain(`\u001b]8;;${url}\u001b\\ENG-199\u001b]8;;\u001b\\`)
      expect(stripAnsi(truncated)).toContain('Open in browser: ENG-199 (https://')
      expect(stripAnsi(truncated).endsWith('…')).toBe(true)
    }

    // Truncation inside a long BEL-terminated OSC 8 label closes cleanly with \u001b]8;;\u0007
    const belLink = `Link: \u001b]8;;${url}\u0007${url}\u001b]8;;\u0007`
    const truncatedBel = truncateText(belLink, 40)
    assertBalancedEscapes(truncatedBel)
    expect(visibleLength(truncatedBel)).toBeLessThanOrEqual(40)
    expect(truncatedBel).toContain('\u001b]8;;\u0007')

    // SGR-styled text resets cleanly on truncation
    const styled = '\u001b[1;36mSuper long cyan status message that must truncate\u001b[0m'
    const truncatedStyled = truncateText(styled, 16)
    assertBalancedEscapes(truncatedStyled)
    expect(visibleLength(truncatedStyled)).toBeLessThanOrEqual(16)
    expect(truncatedStyled.endsWith('\u001b[0m')).toBe(true)

    // Interactive cockpit frames at 60x20 and 90x28 with real UUID SSH statusMessage stay balanced
    const state = {
      ...createInitialCockpitState({
        serverUrl: 'https://gosupersonic.sh',
        projectId: projectUuid,
        boardId: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
        snapshot: sampleSnapshot,
      }),
      statusMessage: sshStatus,
    }
    for (const [w, h] of [
      [60, 20],
      [90, 28],
    ] as const) {
      const rendered = renderCockpit(state, {
        width: w,
        height: h,
        color: true,
        hyperlink: true,
        interactive: true,
      })
      assertFitsViewport(rendered, w, h)
      expect(rendered).toContain(`\u001b]8;;${url}\u001b\\ENG-199\u001b]8;;\u001b\\`)
    }

    // Truncating raw formatOsc8Hyperlink(url, url) directly also stays balanced
    const rawOsc = formatOsc8Hyperlink(url, url)
    const truncatedRawOsc = truncateText(rawOsc, 35)
    assertBalancedEscapes(truncatedRawOsc)
    expect(visibleLength(truncatedRawOsc)).toBeLessThanOrEqual(35)
  })

  it('guards renderTabStrip against indicator overflow when activeTab.width + initialInd > width', () => {
    const longStageSnapshot: BoardSnapshot = {
      board: {
        id: 'b-overflow',
        name: 'Board',
        key: 'ENG',
        roles: ['developer'],
        stage_order: [
          'Backlog',
          'Very Long Active Stage Name', // plain active tab = "[Very Long Active Stage Name (1)]" (33 cols)
          'Done',
        ],
        statuses: {
          Backlog: { kind: 'waiting', role: null },
          'Very Long Active Stage Name': { kind: 'working', role: null },
          Done: { kind: 'completed', role: null },
        },
      },
      tasks: [
        {
          id: 't-1',
          key: 'ENG-1',
          title: 'Active task',
          status: 'Very Long Active Stage Name',
          role: 'developer',
          assignee_kind: 'role',
        },
      ],
    }

    const baseState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-overflow',
      snapshot: longStageSnapshot,
    })

    // Active tab width is 33 (index 2 = Long Stage); at width 34..36, activeTab.width <= width,
    // yet activeTab.width + 4 ("‹ " + " ›") = 37 > width!
    for (const width of [30, 33, 34, 35, 36, 37]) {
      const middleActiveState = { ...baseState, selectedColumnIndex: 2 }
      const rendered = renderCockpit(middleActiveState, {
        width,
        height: 16,
        color: true,
        interactive: true,
      })
      const lines = assertFitsViewport(rendered, width, 16)
      const tabLine = stripAnsi(lines[3] ?? '')
      expect(visibleLength(tabLine)).toBeLessThanOrEqual(width)
      expect(tabLine).toContain('‹ ')
      expect(tabLine).toContain(' ›')
    }

    // Also test first tab active with long name (only right indicator " ›")
    const firstLongSnapshot: BoardSnapshot = {
      ...longStageSnapshot,
      board: {
        ...longStageSnapshot.board,
        stage_order: ['Very Long First Stage Name Now', 'Done'],
        statuses: {
          'Very Long First Stage Name Now': { kind: 'claimable', role: null },
          Done: { kind: 'completed', role: null },
        },
      },
    }
    const firstState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-overflow',
      snapshot: firstLongSnapshot,
    })
    // "[Very Long First Stage Name Now (0)]" = 36 cols; width 37 needs "+2" = 38 > 37
    const firstRendered = renderCockpit(firstState, {
      width: 37,
      height: 16,
      color: true,
      interactive: true,
    })
    assertFitsViewport(firstRendered, 37, 16)
  })

  it('preserves selected task identity across board snapshot refreshes and clamps when removed', () => {
    const large = makeLargeBoardSnapshot()
    let state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-large',
      snapshot: large,
    })
    state = handleCockpitKey(state, 'l').state // Backlog (1)
    state = handleCockpitKey(state, 'l').state // Ready (2)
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

  it('renders passive update badges without line overflow across 60/90/140 cols and NO_COLOR', () => {
    const stagedState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
      updateNotice: { kind: 'staged', version: '0.13.0' },
    })
    const availableState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
      updateNotice: { kind: 'available', version: '0.13.0' },
    })

    for (const width of [60, 90, 140]) {
      for (const depth of [
        'truecolor',
        'ansi256',
        'none',
      ] as const satisfies readonly ColorDepth[]) {
        const stagedFrame = renderCockpit(stagedState, {
          width,
          height: 24,
          color: depth,
          interactive: true,
        })
        const stagedLines = stagedFrame.split('\n')
        expect(stagedLines.length).toBeLessThanOrEqual(24)
        for (const line of stagedLines) {
          expect(visibleLength(line)).toBeLessThanOrEqual(width)
          if (depth === 'none') {
            expect(line).toBe(stripAnsi(line))
          }
        }
        expect(stripAnsi(stagedFrame)).toContain('↑ v0.13.0')
        if (width >= 90) {
          expect(stripAnsi(stagedFrame)).toContain('↑ v0.13.0 ready · restart')
        }

        const availFrame = renderCockpit(availableState, {
          width,
          height: 24,
          color: depth,
          interactive: true,
        })
        for (const line of availFrame.split('\n')) {
          expect(visibleLength(line)).toBeLessThanOrEqual(width)
          if (depth === 'none') {
            expect(line).toBe(stripAnsi(line))
          }
        }
        expect(stripAnsi(availFrame)).toContain('↑ v0.13.0')
        if (width >= 90) {
          expect(stripAnsi(availFrame)).toContain('↑ v0.13.0 · supersonic update')
        }
      }
    }

    // Compact 3-row masthead (height 17) and snapshot (--once) mode
    const compactFrame = renderCockpit(stagedState, {
      width: 90,
      height: 17,
      color: 'truecolor',
      interactive: true,
    })
    for (const line of compactFrame.split('\n')) {
      expect(visibleLength(line)).toBeLessThanOrEqual(90)
    }
    expect(stripAnsi(compactFrame)).toContain('↑ v0.13.0 ready · restart')

    const snapshotFrame = renderCockpit(availableState, {
      width: 90,
      color: 'none',
    })
    expect(snapshotFrame).toBe(stripAnsi(snapshotFrame))
    expect(snapshotFrame).toContain('↑ v0.13.0 · supersonic update')
  })

  it('renders the dedicated Workers tab responsively across 60x20, 90x28, 140x40, and NO_COLOR with active workers, paused roles, and scrollable activity log', () => {
    const large = makeLargeBoardSnapshot()
    let state = createInitialCockpitState({
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      boardId: 'b-large',
      snapshot: large,
      runnerConfigured: true,
      roleSlots: [
        { role: 'developer', agent: 'claude-code', active: 1, max: 2 },
        { role: 'reviewer', agent: 'codex', active: 0, max: 1 },
      ],
    })

    state = {
      ...state,
      connectionMode: 'stream',
      runnerEnabled: true,
      workers: [
        {
          taskId: 't-19',
          taskKey: 'ENG-119',
          role: 'developer',
          agent: 'claude-code',
          runId: 'run-12345678-abcd',
          worktreePath: '/repo/.supersonic/worktrees/eng-119',
          state: 'working',
          host: 'herdr',
          target: 'vps/t7',
          startedAt: Date.now() - 45_000,
        },
        {
          taskId: 't-20',
          taskKey: 'ENG-120',
          role: 'developer',
          agent: 'codex',
          runId: 'run-87654321-efgh',
          worktreePath: '/repo/.supersonic/worktrees/eng-120',
          state: 'working',
          host: 'standalone',
          target: '/repo/.supersonic/runs/eng-120-run87654321.log',
          logPath: '/repo/.supersonic/runs/eng-120-run87654321.log',
          startedAt: Date.now() - 15_000,
        },
      ],
      pausedRoles: [
        {
          role: 'reviewer',
          taskId: 't-21',
          taskKey: 'ENG-121',
          runId: 'run-paused-1',
          worktreePath: '/repo/.supersonic/worktrees/eng-121',
          reason: 'blocked',
        },
      ],
    }

    state = appendRunnerActivity(
      state,
      'Claimed ENG-119 (developer · claude-code) → herdr:vps/t7.',
      'success',
      '09:12:01',
    )
    state = appendRunnerActivity(
      state,
      'Paused role "reviewer" (blocked) for ENG-121; preserved worktree.',
      'warn',
      '09:13:15',
    )
    state = appendRunnerActivity(
      state,
      'Claimed ENG-120 (developer · codex) → standalone:.supersonic/runs/eng-120-run87654321.log.',
      'success',
      '09:14:02',
    )

    state = handleCockpitKey(state, 'w').state
    expect(isWorkersTabActive(state)).toBe(true)

    const focusFirst = handleCockpitKey(state, 'f')
    expect(focusFirst.action.type).toBe('focus_worker')
    if (focusFirst.action.type === 'focus_worker') {
      expect(focusFirst.action.worker.taskKey).toBe('ENG-119')
    }

    const downOne = handleCockpitKey(state, 'j').state
    const focusSecond = handleCockpitKey(downOne, '\r')
    expect(focusSecond.action.type).toBe('focus_worker')
    if (focusSecond.action.type === 'focus_worker') {
      expect(focusSecond.action.worker.taskKey).toBe('ENG-120')
    }

    const resumeAction = handleCockpitKey(state, 'u')
    expect(resumeAction.action).toEqual({ type: 'resume_role', role: 'reviewer' })

    const scrolledUp = handleCockpitKey(state, '[', { pageSize: 4 }).state
    expect(scrolledUp.activityLogScroll).toBeGreaterThan(0)
    const scrolledDown = handleCockpitKey(scrolledUp, ']', { pageSize: 4 }).state
    expect(scrolledDown.activityLogScroll).toBe(0)

    for (const [w, h, color] of [
      [60, 20, 'truecolor'],
      [90, 28, 'truecolor'],
      [140, 40, 'truecolor'],
      [90, 28, 'none'],
    ] as const) {
      const rendered = renderCockpit(state, {
        width: w,
        height: h,
        color,
        interactive: true,
      })
      assertFitsViewport(rendered, w, h)
      const plain = stripAnsi(rendered)
      expect(plain).toContain('Workers')
      expect(plain).toContain('Runner')
      expect(plain).toContain('ENG-119')
      expect(plain).toContain('Paused Roles')
      expect(plain).toContain('reviewer')
      expect(plain).toContain('Activity Log')
      if (color === 'none') {
        expect(rendered).not.toContain('\u001b')
      }
    }

    // Verify crash_without_handoff surfaces exitCode & redacted stderr in Paused Roles and Activity Log
    const crashState = appendRunnerActivity(
      {
        ...state,
        pausedRoles: [
          {
            role: 'developer',
            taskId: 't-224',
            taskKey: 'ENG-224',
            runId: 'run-crash-224',
            worktreePath: '/repo/.supersonic/worktrees/ENG-224',
            reason: 'crash_without_handoff',
            exitCode: 2,
            lastStderrLine: 'Error: unexpected argument "run".',
          },
        ],
      },
      'Paused role "developer" (crash_without_handoff, exit=2) for ENG-224 · stderr: Error: unexpected argument "run".',
      undefined,
      '09:15:00',
    )
    expect(crashState.runnerActivity.at(-1)?.level).toBe('error')

    for (const [w, h, color] of [
      [60, 20, 'truecolor'],
      [90, 28, 'truecolor'],
      [140, 40, 'truecolor'],
      [140, 40, 'none'],
    ] as const) {
      const rendered = renderCockpit(crashState, {
        width: w,
        height: h,
        color,
        interactive: true,
      })
      assertFitsViewport(rendered, w, h)
      const plain = stripAnsi(rendered)
      expect(plain).toContain('ENG-224')
      expect(plain).toContain('exit 2')
      if (w >= 140) {
        expect(plain).toContain('Error: unexpected')
      }
    }

    const withLog = {
      ...state,
      activeWorkerLog: {
        taskKey: 'ENG-120',
        logPath: '/repo/.supersonic/runs/eng-120-run87654321.log',
        lines: ['[09:14:03] Starting codex worker...', '[09:14:05] Running bun test...'],
        scroll: 0,
      },
    }
    const logRendered = renderCockpit(withLog, {
      width: 140,
      height: 40,
      color: 'truecolor',
      interactive: true,
    })
    assertFitsViewport(logRendered, 140, 40)
    expect(stripAnsi(logRendered)).toContain('Log · ENG-120')
    expect(stripAnsi(logRendered)).toContain('Running bun test...')

    const afterEsc = handleCockpitKey(withLog, '\u001b').state
    expect(afterEsc.activeWorkerLog).toBeNull()
  })

  it('renders styled Markdown in scrollable task detail pane, supports J/K/^D/^U/PgUp/PgDn, and resets scroll on task or stage switch', () => {
    const longDescription = [
      '## Architecture Decision',
      '',
      'Adopt **@earendil-works/pi-tui** for `TuiAltScreen` differential rendering.',
      '',
      ...Array.from(
        { length: 28 },
        (_, i) => `- Requirement ${String(i + 1)}: verify scrollable detail line ${String(i + 1)}`,
      ),
      '',
      '```ts',
      'const synced = true',
      '```',
      '',
      'See [Supersonic Docs](https://gosupersonic.sh/docs).',
    ].join('\n')

    const mdSnapshot: BoardSnapshot = {
      board: {
        id: 'b-md',
        name: 'Engineering',
        key: 'ENG',
        roles: ['developer'],
        stage_order: ['Ready', 'In progress'],
        statuses: {
          Ready: { kind: 'claimable', role: null },
          'In progress': { kind: 'working', role: null },
        },
      },
      tasks: [
        {
          id: 't-md-1',
          key: 'ENG-214',
          title: 'Adopt pi-tui with Markdown & scrollable details',
          status: 'Ready',
          role: 'developer',
          checkpoint: 'Verified **CSI 2026** and `ScrollView`.',
          description: longDescription,
        },
        {
          id: 't-md-2',
          key: 'ENG-215',
          title: 'Follow-up polish',
          status: 'Ready',
          role: 'developer',
          checkpoint: 'Pending review',
          description: 'Short description.',
        },
      ],
    }

    let state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-md',
      snapshot: mdSnapshot,
    })
    state = handleCockpitKey(state, '\r').state
    expect(state.showDetail).toBe(true)
    expect(state.detailScrollOffset).toBe(0)

    const topRender = renderCockpit(state, {
      width: 140,
      height: 24,
      color: 'truecolor',
      hyperlink: true,
      interactive: true,
    })
    assertFitsViewport(topRender, 140, 24)
    const topPlain = stripAnsi(topRender)
    expect(topPlain).toContain('Detail · ENG-214')
    expect(topPlain).toContain('▼')
    expect(topPlain).toContain('Checkpoint')
    expect(topPlain).toContain('CSI 2026')
    expect(topPlain).not.toContain('**CSI 2026**')
    expect(topPlain).not.toContain('## Architecture Decision')

    // Scroll down via J, Ctrl+D, and PageDown without moving task selection
    state = handleCockpitKey(state, 'J', { pageSize: 10 }).state
    expect(state.detailScrollOffset).toBe(1)
    expect(state.selectedTaskIndex).toBe(0)

    state = handleCockpitKey(state, '\u0004', { pageSize: 10 }).state
    expect(state.detailScrollOffset).toBe(6)

    state = handleCockpitKey(state, '\u001b[6~', { pageSize: 10 }).state
    expect(state.detailScrollOffset).toBe(16)

    const scrolledRender = renderCockpit(state, {
      width: 140,
      height: 24,
      color: 'truecolor',
      hyperlink: true,
      interactive: true,
    })
    assertFitsViewport(scrolledRender, 140, 24)
    const scrolledPlain = stripAnsi(scrolledRender)
    expect(scrolledPlain).toContain('▲')
    expect(scrolledPlain).toContain('Requirement 14')

    // Scroll up via K, Ctrl+U, PageUp
    state = handleCockpitKey(state, 'K', { pageSize: 10 }).state
    expect(state.detailScrollOffset).toBe(15)
    state = handleCockpitKey(state, '\u0015', { pageSize: 10 }).state
    expect(state.detailScrollOffset).toBe(10)
    state = handleCockpitKey(state, '\u001b[5~', { pageSize: 10 }).state
    expect(state.detailScrollOffset).toBe(0)

    // Scroll down then switch task via j -> detailScrollOffset resets to 0
    state = handleCockpitKey(state, '\u0004', { pageSize: 10 }).state
    expect(state.detailScrollOffset).toBeGreaterThan(0)
    state = handleCockpitKey(state, 'j', { pageSize: 10 }).state
    expect(state.selectedTaskIndex).toBe(1)
    expect(state.detailScrollOffset).toBe(0)

    // Scroll down then switch stage via l -> detailScrollOffset resets to 0
    state = handleCockpitKey(state, 'J', { pageSize: 10 }).state
    expect(state.detailScrollOffset).toBe(1)
    state = handleCockpitKey(state, 'l', { pageSize: 10 }).state
    expect(state.detailScrollOffset).toBe(0)

    // NO_COLOR renders clean Markdown with zero ANSI escapes
    const noColor = renderCockpit(
      { ...state, selectedColumnIndex: 0, selectedTaskIndex: 0, detailScrollOffset: 1 },
      { width: 90, height: 28, color: 'none', hyperlink: false, interactive: true },
    )
    assertFitsViewport(noColor, 90, 28)
    expect(noColor).not.toContain('\u001b')
    expect(noColor).toContain('Architecture Decision')
  })
})
