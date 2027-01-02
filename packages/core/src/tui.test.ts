import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CURSOR_MARKER, Markdown, visibleWidth } from '@earendil-works/pi-tui'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { McpClient, type BoardSnapshot, type BoardTaskSummary } from './mcp-client'
import { createMcpHandler, createTestServer, DEFAULT_MCP_ENDPOINT } from './testing/msw'
import { formatOsc8Hyperlink, formatTerminalLinkLine } from './terminal'
import { getSharedMarkdownScrollPane, resetSharedMarkdownScrollPanes } from './tui-components'
import {
  INFINITE_SCROLL_THRESHOLD,
  SUPERSONIC_JET_GRID_COMPACT,
  SUPERSONIC_JET_GRID_FULL,
  appendRunnerActivity,
  collapseRecentWorkers,
  createInitialCockpitState,
  deriveCockpitOsc7501State,
  detectColorDepth,
  formatTaskLeaseStatus,
  formatWorkerStateBadge,
  getCockpitTabs,
  getHumanGatedTasks,
  getLeaseExpiryInfo,
  getSelectedTask,
  getVisibleTasks,
  handleCockpitKey,
  handleCockpitMouse,
  isWorkersTabActive,
  launchTaskFromCockpit,
  mergeBoardSnapshotPreservingCompleted,
  parseCockpitKeys,
  renderCockpit,
  renderCockpitFrame,
  renderHalfBlockPixelArt,
  shouldUseColor,
  stripAnsi,
  taskDeepLinkUrl,
  truncateText,
  updateCockpitSnapshot,
  visibleLength,
  wrapText,
  type CockpitBoardOption,
  type CockpitState,
  type CockpitWorkerItem,
  type ColorDepth,
} from './tui'
import type { TuiMouseEvent } from './tui-components'
import type { WorktreeProvider } from './worktree'

function makeRecentWorkerFixture(
  taskKey: string,
  role: string,
  runId: string,
  endedAt: number,
  summary = 'Finished (In review)',
): CockpitWorkerItem {
  return {
    taskId: `t-${taskKey}-${runId}`,
    taskKey,
    role,
    agent: role === 'reviewer' ? 'codex' : 'claude-code',
    runId,
    worktreePath: `/repo/.supersonic/worktrees/${taskKey}`,
    state: 'done',
    host: 'headless',
    target: `/repo/.supersonic/runs/${taskKey}-${runId}.log`,
    logPath: `/repo/.supersonic/runs/${taskKey}-${runId}.log`,
    exitCode: 0,
    startedAt: endedAt - 60_000,
    endedAt,
    launchMode: 'runner',
    runStatus: 'completed',
    summary,
  }
}

function makeTestMouseEvent(
  overrides: Partial<TuiMouseEvent> & { type: TuiMouseEvent['type'] },
): TuiMouseEvent {
  return {
    button: overrides.type === 'wheel' ? 'none' : 'left',
    x: 0,
    y: 0,
    screenX: overrides.x ?? 0,
    screenY: overrides.y ?? 0,
    width: 140,
    height: 30,
    shift: false,
    alt: false,
    ctrl: false,
    ...overrides,
  }
}

function makeTestClickEvent(x: number, y: number, clickCount = 1): TuiMouseEvent {
  return {
    type: 'click',
    button: 'left',
    x,
    y,
    screenX: x,
    screenY: y,
    width: 110,
    height: 28,
    shift: false,
    alt: false,
    ctrl: false,
    clickCount,
  }
}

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
      blockers: [],
      prerequisites: [],
    },
    {
      id: 't-2',
      key: 'ENG-2',
      title: 'Approve release key',
      status: 'Human review',
      role: null,
      assignee_kind: 'human',
      assignee_handle: 'victor',
      blockers: [],
      prerequisites: [],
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
      blockers: [],
      prerequisites: [],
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

function makeBoardSwitcherClick(x: number, y: number, width = 100, height = 28) {
  return {
    type: 'click' as const,
    button: 'left' as const,
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
  }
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
            blockers: [],
            prerequisites: [],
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

    // 2. Wide & Medium (>= 80 cols, >= 28 rows) render 4-row half-block pixel-art origami jet + centered SUPERSONIC lockup
    for (const [w, h] of [
      [90, 28],
      [120, 36],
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
      const expectedRuleRe = w >= 100 ? /^ ─+ $/ : /^─+$/
      expect(top0.startsWith(w >= 100 ? '     ' : '    ')).toBe(true) // leading transparent space preserved (plus 1-col outer margin on >= 100)
      expect(top3.startsWith(w >= 100 ? ' ▀' : '▀')).toBe(true)
      expect(rule4).toMatch(expectedRuleRe)

      // Vertically centered bold-italic wordmark + metadata on rows 1 & 2 with right-aligned board badge
      const expectedWordmark = w >= 88 ? 'S U P E R S O N I C' : 'SUPERSONIC'
      expect(top1).toContain(expectedWordmark)
      expect(lines[1]).toContain(`\u001b[1;3;38;2;243;239;230m${expectedWordmark}\u001b[0m`)
      expect(top1).toContain('ENG')
      expect(top1.trimEnd().endsWith('ENG')).toBe(true)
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
      expect(stripAnsi(rendered)).toContain('[O] open gate')
    }

    // 2b. Compact wide/standard viewports (80x24, 90x24, 80x16; height <= 26) render 2-row (9x4) pixel-art origami jet
    for (const [w, h] of [
      [80, 16],
      [80, 24],
      [90, 24],
    ] as const) {
      const compactWide = renderCockpit(state, {
        width: w,
        height: h,
        color: 'truecolor',
        interactive: true,
      })
      const compactWideLines = assertFitsViewport(compactWide, w, h)
      const expectedCompactWordmark = w >= 88 ? 'S U P E R S O N I C' : 'SUPERSONIC'
      expect(stripAnsi(compactWideLines[0] ?? '')).toMatch(/[▀▄█]/)
      expect(stripAnsi(compactWideLines[0] ?? '')).toContain(expectedCompactWordmark)
      expect(compactWideLines[0]).toContain(
        `\u001b[1;3;38;2;243;239;230m${expectedCompactWordmark}\u001b[0m`,
      )
      expect(
        stripAnsi(compactWideLines[0] ?? '')
          .trimEnd()
          .endsWith('ENG'),
      ).toBe(true)
      expect(stripAnsi(compactWideLines[1] ?? '')).toMatch(/[▀▄█]/)
      expect(stripAnsi(compactWideLines[1] ?? '')).toContain('● stream')
      expect(stripAnsi(compactWideLines[2] ?? '')).toMatch(/^─+$/)
    }

    // 2c. Intermediate height (80x27) renders 3-row (13x6) pixel-art origami jet
    const compact3Wide = renderCockpit(state, {
      width: 80,
      height: 27,
      color: 'truecolor',
      interactive: true,
    })
    const compact3Lines = assertFitsViewport(compact3Wide, 80, 27)
    expect(stripAnsi(compact3Lines[0] ?? '')).toMatch(/[▀▄█]/)
    expect(compact3Lines[0]).toContain('\u001b[1;3;38;2;243;239;230mSUPERSONIC\u001b[0m')
    expect(
      stripAnsi(compact3Lines[0] ?? '')
        .trimEnd()
        .endsWith('ENG'),
    ).toBe(true)
    expect(stripAnsi(compact3Lines[2] ?? '')).toMatch(/[▀▄█]/)
    expect(stripAnsi(compact3Lines[3] ?? '')).toMatch(/^─+$/)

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
      expect(lines[0]).toContain('\u001b[1;3;38;2;243;239;230mSUPERSONIC\u001b[0m')
      expect(top0.startsWith('SUPERSONIC · ENG')).toBe(true)
      expect(top0).toContain('● stream')
      expect(top0).toContain('R:ON')
      expect(top0).toContain('▲3')
      expect(top0.endsWith('▲3')).toBe(true)
      expect(rule1).toMatch(/^─+$/)
      if (h >= 16) {
        expect(stripAnsi(narrowSingle)).toContain('[O]')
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
        expect(stripAnsi(narrowTight)).toContain('[O]')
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
    expect(compactKeyLines[0]).toContain('\u001b[1;3;38;2;243;239;230mSUPERSONIC\u001b[0m')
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
    expect(ansi256Lines[1]).toContain('\u001b[1;3;38;5;255mS U P E R S O N I C\u001b[0m')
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
    expect(ansi16Lines[1]).toContain('\u001b[1;3;39mS U P E R S O N I C\u001b[0m')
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

    // 6. Inactive stage tab counts use slate (WCAG AA) instead of border in dark & light themes
    const darkWide = renderCockpit(state, {
      width: 90,
      height: 28,
      color: 'truecolor',
      theme: 'dark',
      interactive: true,
    })
    expect(darkWide).toContain(
      '\u001b[38;2;155;168;184mIn progress\u001b[0m \u001b[38;2;155;168;184m4\u001b[0m',
    )
    expect(darkWide).not.toContain('\u001b[38;2;58;72;89m4\u001b[0m')

    // 7. Light theme renders cleanly across 60, 90, and 140 columns with WCAG AA light tokens
    for (const [w, h] of [
      [60, 20],
      [90, 28],
      [140, 40],
    ] as const) {
      const lightFrame = renderCockpit(state, {
        width: w,
        height: h,
        color: 'truecolor',
        theme: 'light',
        interactive: true,
      })
      const lightLines = assertFitsViewport(lightFrame, w, h)
      const expectedLightWordmark = w >= 88 ? 'S U P E R S O N I C' : 'SUPERSONIC'
      expect(lightFrame).toContain(`\u001b[1;3;38;2;17;34;58m${expectedLightWordmark}\u001b[0m`)
      expect(stripAnsi(lightLines[w >= 80 ? 1 : 0] ?? '')).toContain(expectedLightWordmark)
      expect(lightFrame).toContain('\u001b[1;38;2;17;34;58m') // Light Deep Navy #11223a
      expect(lightFrame).toContain('\u001b[38;2;70;86;107m') // Light Slate #46566b
      expect(lightFrame).toContain('\u001b[1;38;2;173;54;23m') // Light Deep Orange #ad3617
      expect(lightFrame).toContain('\u001b[38;2;15;118;110m') // Light Teal #0f766e
      expect(lightFrame).not.toContain('38;2;243;239;230') // No dark warm-paper foreground
    }

    const lightWide = renderCockpit(state, {
      width: 90,
      height: 28,
      color: 'truecolor',
      theme: 'light',
      interactive: true,
    })
    expect(lightWide).toContain(
      '\u001b[38;2;70;86;107mIn progress\u001b[0m \u001b[38;2;70;86;107m4\u001b[0m',
    )
    expect(lightWide).toContain('38;2;232;74;27') // Light origami jet Signal Orange #e84a1b
    expect(lightWide).toContain('\u001b[48;2;239;234;224m') // Light selection row #efeae0
    expect(lightWide).toContain('\u001b[48;2;248;234;210m') // Light amber banner #f8ead2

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
          blockers: [],
          prerequisites: [],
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

  it('launches agent in isolated worktree from cockpit without pre-claiming task', async () => {
    const preClaimCalls: string[] = []
    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call') {
          const name = typeof body.params?.['name'] === 'string' ? body.params['name'] : ''
          if (name === 'claim') {
            preClaimCalls.push(name)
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

    let spawnedSpec: { command: string; prompt: string; env: Record<string, string> } | undefined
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
        spawnedSpec = { command: spec.command, prompt: spec.prompt, env: spec.env }
        return { waitForExit: async () => ({ exitCode: 0 }) }
      },
    })

    expect(preClaimCalls).toEqual([])
    expect(spawnedSpec?.command).toBe('claude')
    expect(spawnedSpec?.prompt).toContain('`claim`')
    expect(spawnedSpec?.prompt).toContain('t-1')
    expect(spawnedSpec?.prompt).toContain(result.runId)
    expect(spawnedSpec?.prompt).toContain('task_locked')
    expect(spawnedSpec?.env['SUPERSONIC_LEASE_ID']).toBeUndefined()
    expect(result.worktreePath).toBe('/tmp/repo/.supersonic/worktrees/ENG-1')

    // Forwarding permissions through launchTaskFromCockpit (always headless)
    let headlessSpec: { permissions: string; args: string[] } | undefined
    await launchTaskFromCockpit({
      client,
      projectId: 'p-1',
      boardId: 'b-1',
      task: sampleSnapshot.tasks[0]!,
      agent: 'claude-code',
      permissions: 'prompt',
      repoRoot: '/tmp/repo',
      homeDir: '/tmp/no-home',
      worktreeProvider: wtProvider,
      spawner: (spec) => {
        headlessSpec = { permissions: spec.permissions, args: spec.args }
        return { waitForExit: async () => ({ exitCode: 0 }) }
      },
    })
    expect(headlessSpec?.permissions).toBe('prompt')
    expect(headlessSpec?.args).toContain('--print')
    expect(headlessSpec?.args).not.toContain('--dangerously-skip-permissions')
    expect(headlessSpec?.args).not.toContain('--model')

    // Forwarding per-role model through launchTaskFromCockpit alongside deterministic --session-id
    let modelSpec:
      | { command: string; model?: string; sessionId?: string; args: string[] }
      | undefined
    const modelLaunch = await launchTaskFromCockpit({
      client,
      projectId: 'p-1',
      boardId: 'b-1',
      task: sampleSnapshot.tasks[0]!,
      agent: 'pi',
      model: 'grok-4',
      permissions: 'auto',
      repoRoot: '/tmp/repo',
      homeDir: '/tmp/no-home',
      worktreeProvider: wtProvider,
      spawner: (spec) => {
        modelSpec = {
          command: spec.command,
          ...(spec.model ? { model: spec.model } : {}),
          ...(spec.sessionId ? { sessionId: spec.sessionId } : {}),
          args: spec.args,
        }
        return { waitForExit: async () => ({ exitCode: 0 }) }
      },
    })
    expect(modelSpec?.command).toBe('pi')
    expect(modelSpec?.model).toBe('grok-4')
    expect(modelSpec?.sessionId).toBe(modelLaunch.runId)
    expect(modelSpec?.args.slice(0, 9)).toEqual([
      '--approve',
      '--session-id',
      modelLaunch.runId,
      '--mode',
      'json',
      '--model',
      'grok-4',
      '-p',
      '--',
    ])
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
          expect(stripAnsi(stagedFrame)).toContain('↑ v0.13.0 ready · U reload')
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
          expect(stripAnsi(availFrame)).toContain('↑ v0.13.0 · U update')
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
    expect(stripAnsi(compactFrame)).toContain('↑ v0.13.0 ready · U reload')

    const snapshotFrame = renderCockpit(availableState, {
      width: 90,
      color: 'none',
    })
    expect(snapshotFrame).toBe(stripAnsi(snapshotFrame))
    expect(snapshotFrame).toContain('↑ v0.13.0 · U update')

    const manualFrame = renderCockpit(
      {
        ...availableState,
        updateNotice: { kind: 'available', version: '0.13.0', canSelfUpdate: false },
      },
      {
        width: 90,
        color: 'none',
      },
    )
    expect(manualFrame).toContain('↑ v0.13.0 · supersonic update')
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
          host: 'headless',
          target: '/repo/.supersonic/runs/eng-119-run12345678.log',
          logPath: '/repo/.supersonic/runs/eng-119-run12345678.log',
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
          host: 'headless',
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
        taskId: 't-120',
        taskKey: 'ENG-120',
        host: 'headless' as const,
        target: '/repo/.supersonic/runs/eng-120-run87654321.log',
        logPath: '/repo/.supersonic/runs/eng-120-run87654321.log',
        lines: ['[09:14:03] Starting codex worker...', '[09:14:05] Running bun test...'],
        scroll: 0,
        followBottom: true,
        live: true,
      },
    }
    const logRendered = renderCockpit(withLog, {
      width: 140,
      height: 40,
      color: 'truecolor',
      interactive: true,
    })
    assertFitsViewport(logRendered, 140, 40)
    expect(stripAnsi(logRendered)).toContain('Worker Output · ENG-120')
    expect(stripAnsi(logRendered)).toContain('LIVE')
    expect(stripAnsi(logRendered)).toContain('Running bun test...')

    // Phone/narrow layout (< 80 cols) takes over main viewport with Esc back hint
    const narrowLogRendered = renderCockpit(withLog, {
      width: 60,
      height: 20,
      color: 'none',
      interactive: true,
    })
    assertFitsViewport(narrowLogRendered, 60, 20)
    const narrowPlain = stripAnsi(narrowLogRendered)
    expect(narrowPlain).toContain('Worker Output · ENG-120')
    expect(narrowPlain).toContain('Running bun test...')
    expect(narrowPlain).toContain('Esc back')

    // Smart bottom-follow: scrolling up pauses auto-follow; G resumes bottom-follow
    const withManyLines = {
      ...withLog,
      activeWorkerLog: {
        ...withLog.activeWorkerLog,
        lines: Array.from({ length: 40 }, (_, i) => `output line ${String(i + 1)}`),
      },
    }
    const logScrolledUp = handleCockpitKey(withManyLines, '[', { pageSize: 10 }).state
    expect(logScrolledUp.activeWorkerLog?.scroll).toBeGreaterThan(0)
    expect(logScrolledUp.activeWorkerLog?.followBottom).toBe(false)
    const pausedRendered = renderCockpit(logScrolledUp, {
      width: 140,
      height: 40,
      color: 'truecolor',
      interactive: true,
    })
    assertFitsViewport(pausedRendered, 140, 40)
    expect(stripAnsi(pausedRendered)).toContain('paused')

    const resumedBottom = handleCockpitKey(logScrolledUp, 'G').state
    expect(resumedBottom.activeWorkerLog?.scroll).toBe(0)
    expect(resumedBottom.activeWorkerLog?.followBottom).toBe(true)

    // Interactive takeover (`a`) on running headless worker: prompts y/N, cancels on n, confirms on y
    const promptTakeover = handleCockpitKey({ ...state, selectedWorkerIndex: 0 }, 'a')
    expect(promptTakeover.action.type).toBe('none')
    expect(promptTakeover.state.confirmTakeoverWorker?.taskKey).toBe('ENG-119')
    expect(promptTakeover.state.statusMessage).toContain(
      'Stop headless run and take over interactively in .supersonic/worktrees/eng-119? [y/N]',
    )

    const cancelledTakeover = handleCockpitKey(promptTakeover.state, 'n')
    expect(cancelledTakeover.action.type).toBe('none')
    expect(cancelledTakeover.state.confirmTakeoverWorker).toBeNull()

    const confirmedTakeover = handleCockpitKey(promptTakeover.state, 'y')
    expect(confirmedTakeover.action.type).toBe('takeover_worker')
    expect(confirmedTakeover.state.confirmTakeoverWorker).toBeNull()
    if (confirmedTakeover.action.type === 'takeover_worker') {
      expect(confirmedTakeover.action.worker.taskKey).toBe('ENG-119')
      expect(confirmedTakeover.action.stopRunning).toBe(true)
    }

    // Confirmed stop (`X`): prompts y/N, cancels on n/Esc, emits stop_worker on y
    const promptStop = handleCockpitKey({ ...state, selectedWorkerIndex: 0 }, 'X')
    expect(promptStop.action.type).toBe('none')
    expect(promptStop.state.confirmStopWorker?.taskKey).toBe('ENG-119')
    expect(promptStop.state.statusMessage).toContain('Stop worker ENG-119')

    const cancelledStop = handleCockpitKey(promptStop.state, 'n')
    expect(cancelledStop.action.type).toBe('none')
    expect(cancelledStop.state.confirmStopWorker).toBeNull()

    const confirmedStop = handleCockpitKey(promptStop.state, 'y')
    expect(confirmedStop.action.type).toBe('stop_worker')
    expect(confirmedStop.state.confirmStopWorker).toBeNull()
    if (confirmedStop.action.type === 'stop_worker') {
      expect(confirmedStop.action.worker.taskKey).toBe('ENG-119')
    }

    const afterEsc = handleCockpitKey(withLog, '\u001b').state
    expect(afterEsc.activeWorkerLog).toBeNull()
  })

  it('unifies Workers output and Activity Log scrolling (J/K/^D/^U/[/]/PgUp/PgDn/G) and adapts narrow j/k/arrows', () => {
    const baseWorkersState: CockpitState = {
      ...createInitialCockpitState({
        snapshot: sampleSnapshot,
        projectId: 'p-1',
        boardId: 'b-1',
        serverUrl: 'https://gosupersonic.sh',
        initialView: 'workers',
        runnerConfigured: true,
      }),
      runnerEnabled: true,
      workers: [
        {
          taskId: 't-245-1',
          taskKey: 'ENG-245',
          role: 'developer',
          agent: 'codex',
          runId: 'run-245-1',
          worktreePath: '/repo/.supersonic/worktrees/eng-245',
          state: 'working' as const,
          host: 'headless' as const,
          target: '/repo/.supersonic/runs/eng-245.log',
          startedAt: Date.now() - 30_000,
        },
        {
          taskId: 't-245-2',
          taskKey: 'ENG-246',
          role: 'developer',
          agent: 'claude-code',
          runId: 'run-245-2',
          worktreePath: '/repo/.supersonic/worktrees/eng-246',
          state: 'working' as const,
          host: 'headless' as const,
          target: '/repo/.supersonic/runs/eng-246.log',
          startedAt: Date.now() - 15_000,
        },
      ],
      runnerActivity: Array.from({ length: 30 }, (_, i) => ({
        timestamp: `10:00:${String(i).padStart(2, '0')}`,
        level: 'info' as const,
        message: `Activity entry ${String(i + 1)}`,
      })),
    }

    // 1. runnerActivity scrolling (no activeWorkerLog open): K/J (1 line), ^U/^D (half-page), [/]/PgUp/PgDn, G
    let act = baseWorkersState
    expect(act.activityLogScroll).toBe(0)
    act = handleCockpitKey(act, 'K', { pageSize: 10, width: 140 }).state
    expect(act.activityLogScroll).toBe(1)
    act = handleCockpitKey(act, 'J', { pageSize: 10, width: 140 }).state
    expect(act.activityLogScroll).toBe(0)

    act = handleCockpitKey(act, '\u0015', { pageSize: 10, width: 140 }).state // Ctrl+U (+5)
    expect(act.activityLogScroll).toBe(5)
    act = handleCockpitKey(act, '\u0004', { pageSize: 10, width: 140 }).state // Ctrl+D (-5)
    expect(act.activityLogScroll).toBe(0)

    act = handleCockpitKey(act, '[', { pageSize: 10, width: 140 }).state
    expect(act.activityLogScroll).toBe(5)
    act = handleCockpitKey(act, '\u001b[5~', { pageSize: 10, width: 140 }).state // PgUp (+5)
    expect(act.activityLogScroll).toBe(10)
    act = handleCockpitKey(act, ']', { pageSize: 10, width: 140 }).state
    expect(act.activityLogScroll).toBe(5)
    act = handleCockpitKey(act, '\u001b[6~', { pageSize: 10, width: 140 }).state // PgDn (-5)
    expect(act.activityLogScroll).toBe(0)

    act = handleCockpitKey(act, '\u0015', { pageSize: 10, width: 140 }).state
    expect(act.activityLogScroll).toBe(5)
    act = handleCockpitKey(act, 'G', { pageSize: 10, width: 140 }).state
    expect(act.activityLogScroll).toBe(0)

    // 2. activeWorkerLog scrolling + followBottom toggling across J/K/^D/^U/[/]/PgUp/PgDn/G
    const withWorkerLog: CockpitState = {
      ...baseWorkersState,
      selectedWorkerIndex: 0,
      activeWorkerLog: {
        taskId: 't-245-1',
        taskKey: 'ENG-245',
        host: 'headless' as const,
        target: '/repo/.supersonic/runs/eng-245.log',
        logPath: '/repo/.supersonic/runs/eng-245.log',
        lines: Array.from({ length: 40 }, (_, i) => `worker log line ${String(i + 1)}`),
        scroll: 0,
        followBottom: true,
        live: true,
      },
    }

    let logState = withWorkerLog
    logState = handleCockpitKey(logState, 'K', { pageSize: 10, width: 140 }).state
    expect(logState.activeWorkerLog?.scroll).toBe(1)
    expect(logState.activeWorkerLog?.followBottom).toBe(false)
    logState = handleCockpitKey(logState, 'J', { pageSize: 10, width: 140 }).state
    expect(logState.activeWorkerLog?.scroll).toBe(0)
    expect(logState.activeWorkerLog?.followBottom).toBe(true)

    logState = handleCockpitKey(logState, '\u0015', { pageSize: 10, width: 140 }).state // Ctrl+U
    expect(logState.activeWorkerLog?.scroll).toBe(5)
    expect(logState.activeWorkerLog?.followBottom).toBe(false)
    logState = handleCockpitKey(logState, '\u0004', { pageSize: 10, width: 140 }).state // Ctrl+D
    expect(logState.activeWorkerLog?.scroll).toBe(0)
    expect(logState.activeWorkerLog?.followBottom).toBe(true)

    logState = handleCockpitKey(logState, '[', { pageSize: 10, width: 140 }).state
    expect(logState.activeWorkerLog?.scroll).toBe(5)
    logState = handleCockpitKey(logState, '\u001b[5~', { pageSize: 10, width: 140 }).state // PgUp
    expect(logState.activeWorkerLog?.scroll).toBe(10)
    logState = handleCockpitKey(logState, ']', { pageSize: 10, width: 140 }).state
    expect(logState.activeWorkerLog?.scroll).toBe(5)
    logState = handleCockpitKey(logState, '\u001b[6~', { pageSize: 10, width: 140 }).state // PgDn
    expect(logState.activeWorkerLog?.scroll).toBe(0)
    expect(logState.activeWorkerLog?.followBottom).toBe(true)

    logState = handleCockpitKey(logState, '\u0015', { pageSize: 10, width: 140 }).state
    expect(logState.activeWorkerLog?.followBottom).toBe(false)
    logState = handleCockpitKey(logState, 'G', { pageSize: 10, width: 140 }).state
    expect(logState.activeWorkerLog?.scroll).toBe(0)
    expect(logState.activeWorkerLog?.followBottom).toBe(true)

    // 3. Narrow viewports (< 80 cols): j/k/↑/↓ and g/G scroll activeWorkerLog without mutating selectedWorkerIndex
    let narrow = withWorkerLog
    narrow = handleCockpitKey(narrow, 'k', { pageSize: 10, width: 60 }).state
    expect(narrow.activeWorkerLog?.scroll).toBe(1)
    expect(narrow.activeWorkerLog?.followBottom).toBe(false)
    expect(narrow.selectedWorkerIndex).toBe(0)

    narrow = handleCockpitKey(narrow, '\u001b[A', { pageSize: 10, width: 79 }).state // ↑
    expect(narrow.activeWorkerLog?.scroll).toBe(2)
    expect(narrow.selectedWorkerIndex).toBe(0)

    narrow = handleCockpitKey(narrow, 'j', { pageSize: 10, width: 60 }).state
    expect(narrow.activeWorkerLog?.scroll).toBe(1)
    expect(narrow.selectedWorkerIndex).toBe(0)

    narrow = handleCockpitKey(narrow, '\u001b[B', { pageSize: 10, width: 60 }).state // ↓
    expect(narrow.activeWorkerLog?.scroll).toBe(0)
    expect(narrow.activeWorkerLog?.followBottom).toBe(true)
    expect(narrow.selectedWorkerIndex).toBe(0)

    narrow = handleCockpitKey(narrow, 'g', { pageSize: 10, width: 60 }).state
    expect(narrow.activeWorkerLog?.scroll).toBe(39)
    expect(narrow.activeWorkerLog?.followBottom).toBe(false)
    expect(narrow.selectedWorkerIndex).toBe(0)

    narrow = handleCockpitKey(narrow, 'G', { pageSize: 10, width: 60 }).state
    expect(narrow.activeWorkerLog?.scroll).toBe(0)
    expect(narrow.activeWorkerLog?.followBottom).toBe(true)
    expect(narrow.selectedWorkerIndex).toBe(0)

    // 4. Wide/medium viewports (>= 80 cols): j/k/↑/↓ select workers while J/K/^D/^U scroll activeWorkerLog
    let wide = withWorkerLog
    wide = handleCockpitKey(wide, 'j', { pageSize: 10, width: 80 }).state
    expect(wide.selectedWorkerIndex).toBe(1)
    expect(wide.activeWorkerLog?.scroll).toBe(0)
    wide = handleCockpitKey(wide, 'k', { pageSize: 10, width: 140 }).state
    expect(wide.selectedWorkerIndex).toBe(0)
    expect(wide.activeWorkerLog?.scroll).toBe(0)
    wide = handleCockpitKey(wide, 'K', { pageSize: 10, width: 80 }).state
    expect(wide.selectedWorkerIndex).toBe(0)
    expect(wide.activeWorkerLog?.scroll).toBe(1)

    // 5. Key hints bar & Help overlay reflect unified scrolling controls across 60, 90, 140 cols & NO_COLOR
    const narrowHints = stripAnsi(
      renderCockpit(withWorkerLog, { width: 60, height: 20, color: 'none', interactive: true }),
    )
    assertFitsViewport(
      renderCockpit(withWorkerLog, { width: 60, height: 20, color: 'none', interactive: true }),
      60,
      20,
    )
    expect(narrowHints).toContain('jk/^D/^U scroll')
    expect(narrowHints).toContain('s stop')

    const mediumHints = stripAnsi(
      renderCockpit(withWorkerLog, {
        width: 90,
        height: 28,
        color: 'truecolor',
        interactive: true,
      }),
    )
    assertFitsViewport(
      renderCockpit(withWorkerLog, {
        width: 90,
        height: 28,
        color: 'truecolor',
        interactive: true,
      }),
      90,
      28,
    )
    expect(mediumHints).toContain('J/K/^D/^U scroll')
    expect(mediumHints).toContain('s stop')

    const wideListHints = stripAnsi(
      renderCockpit(baseWorkersState, {
        width: 140,
        height: 40,
        color: 'truecolor',
        interactive: true,
      }),
    )
    assertFitsViewport(
      renderCockpit(baseWorkersState, {
        width: 140,
        height: 40,
        color: 'truecolor',
        interactive: true,
      }),
      140,
      40,
    )
    expect(wideListHints).toContain('J/K/^D/^U scroll')
    expect(wideListHints).toContain('s stop')

    const helpRendered = stripAnsi(
      renderCockpit(
        { ...baseWorkersState, showHelp: true },
        { width: 90, height: 28, color: 'none', interactive: true },
      ),
    )
    expect(helpRendered).toContain('Scroll detail / log pane')
    expect(helpRendered).toContain('Move / scroll narrow log')
    expect(helpRendered).toContain('Take over worker')
    expect(helpRendered).not.toContain('Ctrl+Q')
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
          blockers: [],
          prerequisites: [],
        },
        {
          id: 't-md-2',
          key: 'ENG-215',
          title: 'Follow-up polish',
          status: 'Ready',
          role: 'developer',
          checkpoint: 'Pending review',
          description: 'Short description.',
          blockers: [],
          prerequisites: [],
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
    expect(scrolledPlain).toContain('Requirement 12')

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
      { ...state, selectedColumnIndex: 0, selectedTaskIndex: 0, detailScrollOffset: 3 },
      { width: 90, height: 28, color: 'none', hyperlink: false, interactive: true },
    )
    assertFitsViewport(noColor, 90, 28)
    expect(noColor).not.toContain('\u001b')
    expect(noColor).toContain('Architecture Decision')
  })

  it('handles mouse wheel scrolling on lists vs text panes with split-pane (x, y) hit-testing and list step clamping', () => {
    const longDesc = Array.from({ length: 30 }, (_, i) => `- Line ${String(i + 1)} detail`).join(
      '\n',
    )
    const largeSnap = makeLargeBoardSnapshot()
    const richSnap: BoardSnapshot = {
      ...largeSnap,
      tasks: largeSnap.tasks.map((t, idx) =>
        idx === 0 ? { ...t, description: longDesc, checkpoint: 'Checkpoint note' } : t,
      ),
    }

    let state = {
      ...createInitialCockpitState({
        projectId: 'p-1',
        boardId: 'b-1',
        snapshot: richSnap,
      }),
      showDetail: true,
    }

    // Wide split: left = board_list, right = board_detail
    const frame = renderCockpitFrame(state, { width: 140, height: 30, color: true })
    const listPane = frame.hitMap.panes.find((p) => p.kind === 'board_list')!
    const detailPane = frame.hitMap.panes.find((p) => p.kind === 'board_detail')!
    expect(listPane).toBeDefined()
    expect(detailPane).toBeDefined()
    expect(detailPane.rect.x).toBeGreaterThan(listPane.rect.width)
    expect(detailPane.maxScrollOffset).toBeGreaterThan(5)

    // Wheel over RIGHT detail pane scrolls detail by full wheelDelta without moving task selection
    const detailWheel = handleCockpitMouse(
      state,
      makeTestMouseEvent({
        type: 'wheel',
        x: detailPane.rect.x + 2,
        y: detailPane.rect.y + 3,
        wheelDelta: 5,
      }),
      frame.hitMap,
    )
    expect(detailWheel.handled).toBe(true)
    expect(detailWheel.state.detailScrollOffset).toBe(5)
    expect(detailWheel.state.selectedTaskIndex).toBe(0)

    // Wheel over LEFT list pane clamps huge fling wheelDelta=12 to max step 3
    const listWheel = handleCockpitMouse(
      detailWheel.state,
      makeTestMouseEvent({
        type: 'wheel',
        x: listPane.rect.x + 2,
        y: listPane.rect.y + 2,
        wheelDelta: 12,
      }),
      frame.hitMap,
    )
    expect(listWheel.handled).toBe(true)
    expect(listWheel.state.selectedTaskIndex).toBe(3)
    expect(listWheel.state.detailScrollOffset).toBe(0) // reset on task change

    // Non-wheel/click events (press, drag, release, move, right-click) are not handled
    for (const ev of [
      makeTestMouseEvent({ type: 'press', x: listPane.rect.x + 1, y: listPane.rect.y + 1 }),
      makeTestMouseEvent({ type: 'drag', x: listPane.rect.x + 2, y: listPane.rect.y + 1 }),
      makeTestMouseEvent({ type: 'release', x: listPane.rect.x + 2, y: listPane.rect.y + 1 }),
      makeTestMouseEvent({ type: 'move', x: listPane.rect.x + 2, y: listPane.rect.y + 1 }),
      makeTestMouseEvent({
        type: 'click',
        button: 'right',
        x: listPane.rect.x + 1,
        y: listPane.rect.y + 1,
      }),
    ]) {
      const ignored = handleCockpitMouse(state, ev, frame.hitMap)
      expect(ignored.handled).toBe(false)
      expect(ignored.state).toBe(state)
    }

    // Docs view: wide split wheel on tree vs reader + narrow phone wheel
    const docsPages = [
      { id: 'd-1', title: 'Folder', parent_id: null, position: 0 },
      { id: 'd-2', title: 'Child A', parent_id: 'd-1', position: 0 },
      { id: 'd-3', title: 'Child B', parent_id: 'd-1', position: 1 },
      { id: 'd-4', title: 'Child C', parent_id: 'd-1', position: 2 },
      { id: 'd-5', title: 'Child D', parent_id: 'd-1', position: 3 },
    ]
    let docsState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: richSnap,
      initialView: 'docs',
      docs: {
        loaded: true,
        pages: docsPages,
        activeDocumentId: 'd-1',
        activeDocument: {
          id: 'd-1',
          title: 'Folder',
          revision: 1,
          markdown: Array.from({ length: 40 }, (_, i) => `- Doc paragraph ${String(i + 1)}`).join(
            '\n',
          ),
        },
      },
    })
    const docsFrame = renderCockpitFrame(docsState, { width: 140, height: 24, color: true })
    const treePane = docsFrame.hitMap.panes.find((p) => p.kind === 'docs_tree')!
    const readerPane = docsFrame.hitMap.panes.find((p) => p.kind === 'docs_reader')!
    expect(treePane).toBeDefined()
    expect(readerPane).toBeDefined()

    const readerScroll = handleCockpitMouse(
      docsState,
      makeTestMouseEvent({
        type: 'wheel',
        x: readerPane.rect.x + 3,
        y: readerPane.rect.y + 3,
        wheelDelta: 6,
      }),
      docsFrame.hitMap,
    )
    expect(readerScroll.handled).toBe(true)
    expect(readerScroll.state.docs.readerScrollOffset).toBe(6)

    const treeScroll = handleCockpitMouse(
      docsState,
      makeTestMouseEvent({
        type: 'wheel',
        x: treePane.rect.x + 2,
        y: treePane.rect.y + 2,
        wheelDelta: 10,
      }),
      docsFrame.hitMap,
    )
    expect(treeScroll.handled).toBe(true)
    expect(treeScroll.state.docs.selectedPageIndex).toBe(3) // clamped to max 3
    expect(treeScroll.action).toEqual({
      type: 'load_document',
      documentId: 'd-4',
      debounce: true,
    })

    // Keyboard navigation in docs_tree also marks preview load_document as debounced,
    // while explicit Enter loads immediately without debounce.
    const keyNav = handleCockpitKey(docsState, 'j')
    expect(keyNav.action).toEqual({
      type: 'load_document',
      documentId: 'd-2',
      debounce: true,
    })
    const enterOpen = handleCockpitKey(keyNav.state, '\r')
    expect(enterOpen.action).toEqual({
      type: 'load_document',
      documentId: 'd-2',
    })

    // Calendar view: wheel on agenda vs detail pane
    const calState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: richSnap,
      initialView: 'calendar',
      calendar: {
        loaded: true,
        nowIso: '2026-12-21T09:00:00Z',
        events: Array.from({ length: 6 }, (_, i) => ({
          id: `ev-${String(i + 1)}`,
          title: `Event ${String(i + 1)}`,
          starts_at: `2026-12-${String(21 + i)}T10:00:00Z`,
          ends_at: `2026-12-${String(21 + i)}T11:00:00Z`,
          document_id: 'd-1',
          task_ids: ['t-1', 't-2', 't-3', 't-4', 't-5'],
        })),
      },
      docs: { loaded: true, pages: docsPages },
    })
    const calFrame = renderCockpitFrame(calState, { width: 100, height: 14, color: true })
    const agendaPane = calFrame.hitMap.panes.find((p) => p.kind === 'calendar_agenda')!
    const calDetailPane = calFrame.hitMap.panes.find((p) => p.kind === 'calendar_detail')!
    expect(agendaPane).toBeDefined()
    expect(calDetailPane).toBeDefined()

    const agendaWheel = handleCockpitMouse(
      calState,
      makeTestMouseEvent({
        type: 'wheel',
        x: agendaPane.rect.x + 2,
        y: agendaPane.rect.y + 2,
        wheelDelta: 8,
      }),
      calFrame.hitMap,
    )
    expect(agendaWheel.handled).toBe(true)
    expect(agendaWheel.state.calendar.selectedItemIndex).toBe(3)

    const calDetailWheel = handleCockpitMouse(
      calState,
      makeTestMouseEvent({
        type: 'wheel',
        x: calDetailPane.rect.x + 2,
        y: calDetailPane.rect.y + 2,
        wheelDelta: 2,
      }),
      calFrame.hitMap,
    )
    expect(calDetailWheel.handled).toBe(true)
    expect(calDetailWheel.state.calendar.detailScrollOffset).toBeGreaterThan(0)

    // Workers view: wheel on workers list vs activity log (up scrolls older, down scrolls live)
    const workersState = {
      ...createInitialCockpitState({
        projectId: 'p-1',
        boardId: 'b-1',
        snapshot: richSnap,
        initialView: 'workers',
      }),
      workers: Array.from({ length: 5 }, (_, i) => ({
        taskId: `t-${String(i + 1)}`,
        taskKey: `ENG-${String(i + 1)}`,
        role: 'developer',
        agent: 'claude-code',
        runId: `run-${String(i + 1)}`,
        worktreePath: `/tmp/wt-${String(i + 1)}`,
        state: 'working' as const,
        host: 'headless' as const,
        target: `/tmp/log-${String(i + 1)}`,
        startedAt: Date.now(),
      })),
      runnerActivity: Array.from({ length: 25 }, (_, i) => ({
        timestamp: '10:00:00',
        level: 'info' as const,
        message: `Activity entry ${String(i + 1)}`,
      })),
    }
    const workersFrame = renderCockpitFrame(workersState, { width: 140, height: 22, color: true })
    const workersListPane = workersFrame.hitMap.panes.find((p) => p.kind === 'workers_list')!
    const workersLogPane = workersFrame.hitMap.panes.find((p) => p.kind === 'workers_log')!
    expect(workersListPane).toBeDefined()
    expect(workersLogPane).toBeDefined()

    const workerWheel = handleCockpitMouse(
      workersState,
      makeTestMouseEvent({
        type: 'wheel',
        x: workersListPane.rect.x + 2,
        y: workersListPane.rect.y + 2,
        wheelDelta: 5,
      }),
      workersFrame.hitMap,
    )
    expect(workerWheel.state.selectedWorkerIndex).toBe(3)

    // Wheel UP (wheelDelta < 0) on activity log scrolls UP into older history (scroll increases)
    const logUp = handleCockpitMouse(
      workersState,
      makeTestMouseEvent({
        type: 'wheel',
        x: workersLogPane.rect.x + 2,
        y: workersLogPane.rect.y + 2,
        wheelDelta: -4,
      }),
      workersFrame.hitMap,
    )
    expect(logUp.state.activityLogScroll).toBe(4)
    // Wheel DOWN (wheelDelta > 0) scrolls back toward live tail (scroll decreases)
    const logDown = handleCockpitMouse(
      logUp.state,
      makeTestMouseEvent({
        type: 'wheel',
        x: workersLogPane.rect.x + 2,
        y: workersLogPane.rect.y + 2,
        wheelDelta: 2,
      }),
      workersFrame.hitMap,
    )
    expect(logDown.state.activityLogScroll).toBe(2)

    // Phone viewport (48x24): narrow single-pane scrolling works cleanly
    docsState = { ...docsState, docs: { ...docsState.docs, narrowMode: 'reader' } }
    const phoneFrame = renderCockpitFrame(docsState, { width: 48, height: 24, color: true })
    const phoneReader = phoneFrame.hitMap.panes.find((p) => p.kind === 'docs_reader')!
    const phoneWheel = handleCockpitMouse(
      docsState,
      makeTestMouseEvent({
        type: 'wheel',
        x: 10,
        y: phoneReader.rect.y + 2,
        width: 48,
        height: 24,
        wheelDelta: 4,
      }),
      phoneFrame.hitMap,
    )
    expect(phoneWheel.handled).toBe(true)
    expect(phoneWheel.state.docs.readerScrollOffset).toBe(4)
  })

  it('supports scrollable Help overlay (keyboard + wheel) and outside-Help tap dismiss while preserving inside clicks', () => {
    let state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
    })

    // Open Help on a short phone viewport (48x14) where Help entries overflow
    state = handleCockpitKey(state, '?').state
    expect(state.showHelp).toBe(true)
    expect(state.helpScrollOffset).toBe(0)

    const frame = renderCockpitFrame(state, { width: 48, height: 14, color: true })
    expect(frame.hitMap.helpBox).toBeDefined()
    expect(frame.hitMap.helpMaxScrollOffset).toBeGreaterThan(0)
    expect(stripAnsi(frame.lines.join('\n'))).toContain('▼')

    // Keyboard j/k/PgDn/PgUp scroll Help
    state = handleCockpitKey(state, 'j', { pageSize: 4 }).state
    expect(state.helpScrollOffset).toBe(1)
    state = handleCockpitKey(state, '\u001b[6~', { pageSize: 4 }).state
    expect(state.helpScrollOffset).toBe(5)
    state = handleCockpitKey(state, 'k', { pageSize: 4 }).state
    expect(state.helpScrollOffset).toBe(4)
    state = handleCockpitKey(state, '\u001b[5~', { pageSize: 4 }).state
    expect(state.helpScrollOffset).toBe(0)

    // Mouse wheel scrolls Help and clamps to helpMaxScrollOffset
    const wheelRes = handleCockpitMouse(
      state,
      {
        type: 'wheel',
        button: 'none',
        x: 10,
        y: frame.hitMap.helpBox!.y + 2,
        screenX: 10,
        screenY: frame.hitMap.helpBox!.y + 2,
        width: 48,
        height: 14,
        shift: false,
        alt: false,
        ctrl: false,
        wheelDelta: 99,
      },
      frame.hitMap,
    )
    expect(wheelRes.handled).toBe(true)
    expect(wheelRes.state.helpScrollOffset).toBe(frame.hitMap.helpMaxScrollOffset)

    // Clicking INSIDE Help modal box does NOT dismiss
    const insideClick = handleCockpitMouse(
      wheelRes.state,
      {
        type: 'click',
        button: 'left',
        x: 10,
        y: frame.hitMap.helpBox!.y + 1,
        screenX: 10,
        screenY: frame.hitMap.helpBox!.y + 1,
        width: 48,
        height: 14,
        shift: false,
        alt: false,
        ctrl: false,
        clickCount: 1,
      },
      frame.hitMap,
    )
    expect(insideClick.handled).toBe(false)
    expect(insideClick.state.showHelp).toBe(true)

    // Clicking OUTSIDE Help modal box (e.g. masthead y=0) closes Help and resets helpScrollOffset
    const outsideClick = handleCockpitMouse(
      wheelRes.state,
      {
        type: 'click',
        button: 'left',
        x: 5,
        y: 0,
        screenX: 5,
        screenY: 0,
        width: 48,
        height: 14,
        shift: false,
        alt: false,
        ctrl: false,
        clickCount: 1,
      },
      frame.hitMap,
    )
    expect(outsideClick.handled).toBe(true)
    expect(outsideClick.state.showHelp).toBe(false)
    expect(outsideClick.state.helpScrollOffset).toBe(0)
  })

  it('handles tap/click on view tabs, stage tabs, list rows (select vs tap-again/double-click), Docs folders, and [u] resume', () => {
    let state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
    })
    const boardFrame = renderCockpitFrame(state, { width: 110, height: 28, color: true })

    // 1. Click stage tab "In review"
    const reviewTab = boardFrame.hitMap.stageTabs.find((t) => t.columnIndex === 2)!
    const stageClick = handleCockpitMouse(
      state,
      makeTestClickEvent(reviewTab.rect.x + 1, reviewTab.rect.y),
      boardFrame.hitMap,
    )
    expect(stageClick.handled).toBe(true)
    expect(stageClick.state.selectedColumnIndex).toBe(2)

    // 2. Click unselected task row (index 1) -> selects without opening detail
    const boardList = boardFrame.hitMap.panes.find((p) => p.kind === 'board_list')!
    const secondRow = boardList.rows!.find((r) => r.index === 1)!
    const firstTap = handleCockpitMouse(
      state,
      makeTestClickEvent(boardList.rect.x + 4, secondRow.y, 1),
      boardFrame.hitMap,
    )
    expect(firstTap.handled).toBe(true)
    expect(firstTap.state.selectedTaskIndex).toBe(1)
    expect(firstTap.state.showDetail).toBe(false)

    // 3. Tap again on already-selected row -> opens detail (Enter)
    const secondTap = handleCockpitMouse(
      firstTap.state,
      makeTestClickEvent(boardList.rect.x + 4, secondRow.y, 1),
      boardFrame.hitMap,
    )
    expect(secondTap.handled).toBe(true)
    expect(secondTap.state.showDetail).toBe(true)

    // 4. Double-click on unselected row -> selects AND triggers Enter (toggles detail)
    const firstRow = boardList.rows!.find((r) => r.index === 0)!
    const dblClick = handleCockpitMouse(
      state,
      makeTestClickEvent(boardList.rect.x + 4, firstRow.y, 2),
      boardFrame.hitMap,
    )
    expect(dblClick.state.showDetail).toBe(true)

    // 5. Click top view tab "2 Docs" -> switches view
    const docsTab = boardFrame.hitMap.viewTabs.find((t) => t.view === 'docs')!
    const viewClick = handleCockpitMouse(
      state,
      makeTestClickEvent(docsTab.rect.x + 1, docsTab.rect.y),
      boardFrame.hitMap,
    )
    expect(viewClick.handled).toBe(true)
    expect(viewClick.state.activeView).toBe('docs')
    expect(viewClick.action).toEqual({ type: 'switch_view', view: 'docs' })

    // 6. Docs tree: tap-again on folder toggles collapse; tap-again on leaf opens narrow reader
    const docsPages = [
      { id: 'd-folder', title: 'Specs', parent_id: null, position: 0 },
      { id: 'd-leaf', title: 'Auth Spec', parent_id: 'd-folder', position: 0 },
    ]
    const narrowDocs = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
      initialView: 'docs',
      docs: {
        loaded: true,
        pages: docsPages,
        selectedPageIndex: 0,
        narrowMode: 'tree',
      },
    })
    const narrowDocsFrame = renderCockpitFrame(narrowDocs, { width: 60, height: 20, color: true })
    const treePane = narrowDocsFrame.hitMap.panes.find((p) => p.kind === 'docs_tree')!
    // Tap already-selected folder (index 0) -> collapses folder
    const folderRow = treePane.rows!.find((r) => r.index === 0)!
    const collapseTap = handleCockpitMouse(
      narrowDocs,
      makeTestClickEvent(5, folderRow.y, 1),
      narrowDocsFrame.hitMap,
    )
    expect(collapseTap.state.docs.collapsedIds).toContain('d-folder')

    // Double-click leaf (index 1) -> selects and switches narrowMode to 'reader'
    const leafRow = treePane.rows!.find((r) => r.index === 1)!
    const openReaderTap = handleCockpitMouse(
      narrowDocs,
      makeTestClickEvent(5, leafRow.y, 2),
      narrowDocsFrame.hitMap,
    )
    expect(openReaderTap.state.docs.narrowMode).toBe('reader')
    expect(openReaderTap.action).toEqual({ type: 'load_document', documentId: 'd-leaf' })

    // 7. Workers view: single tap on [u] resume immediately resumes paused role
    const workersState = {
      ...createInitialCockpitState({
        projectId: 'p-1',
        boardId: 'b-1',
        snapshot: sampleSnapshot,
        initialView: 'workers',
      }),
      pausedRoles: [
        {
          role: 'developer',
          taskId: 't-1',
          taskKey: 'ENG-1',
          runId: 'run-1',
          reason: 'crash_without_handoff' as const,
          worktreePath: '/tmp/wt',
          pausedAt: Date.now(),
        },
      ],
    }
    const workersFrame = renderCockpitFrame(workersState, { width: 110, height: 24, color: true })
    const wPane = workersFrame.hitMap.panes.find((p) => p.kind === 'workers_list')!
    const pausedRow = wPane.workerRows!.find((r) => r.kind === 'paused')!
    expect(pausedRow.resumeRect).toBeDefined()
    const resumeTap = handleCockpitMouse(
      workersState,
      makeTestClickEvent(pausedRow.resumeRect!.x + 1, pausedRow.resumeRect!.y, 1),
      workersFrame.hitMap,
    )
    expect(resumeTap.handled).toBe(true)
    expect(resumeTap.action).toEqual({ type: 'resume_role', role: 'developer' })
  })

  it('mouse wheel on workers_log pauses and resumes followBottom in both wide and narrow (< 80) viewports', () => {
    const baseWorkers = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
      initialView: 'workers',
    })
    const workerLogState = {
      ...baseWorkers,
      activeWorkerLog: {
        taskId: 't-herdr',
        taskKey: 'ENG-228',
        host: 'headless' as const,
        target: '.supersonic/runs/eng-240.log',
        logPath: '.supersonic/runs/eng-240.log',
        lines: Array.from({ length: 40 }, (_, i) => `output line ${String(i + 1)}`),
        scroll: 0,
        followBottom: true,
        live: true,
        loading: false,
        error: null,
      },
    }

    // 1. Wide desktop viewport (>= 110 cols)
    const wideFrame = renderCockpitFrame(workerLogState, { width: 120, height: 20, color: 'none' })
    const wideLogPane = wideFrame.hitMap.panes.find((p) => p.kind === 'workers_log')
    expect(wideLogPane).toBeDefined()
    expect(wideLogPane!.maxScrollOffset).toBeGreaterThan(0)

    const wideWheelUp = handleCockpitMouse(
      workerLogState,
      makeTestMouseEvent({
        type: 'wheel',
        wheelDelta: -3,
        x: wideLogPane!.rect.x + 2,
        y: wideLogPane!.rect.y + 2,
        width: 120,
        height: 20,
      }),
      wideFrame.hitMap,
    )
    expect(wideWheelUp.handled).toBe(true)
    expect(wideWheelUp.state.activeWorkerLog?.scroll).toBeGreaterThan(0)
    expect(wideWheelUp.state.activeWorkerLog?.followBottom).toBe(false)

    const wideWheelDown = handleCockpitMouse(
      wideWheelUp.state,
      makeTestMouseEvent({
        type: 'wheel',
        wheelDelta: 3,
        x: wideLogPane!.rect.x + 2,
        y: wideLogPane!.rect.y + 2,
        width: 120,
        height: 20,
      }),
      wideFrame.hitMap,
    )
    expect(wideWheelDown.handled).toBe(true)
    expect(wideWheelDown.state.activeWorkerLog?.scroll).toBe(0)
    expect(wideWheelDown.state.activeWorkerLog?.followBottom).toBe(true)

    // 2. Narrow / phone viewport (< 80 cols) full-viewport takeover registers workers_log hit target
    const narrowFrame = renderCockpitFrame(workerLogState, { width: 60, height: 18, color: 'none' })
    const narrowLogPane = narrowFrame.hitMap.panes.find((p) => p.kind === 'workers_log')
    expect(narrowLogPane).toBeDefined()
    expect(narrowLogPane!.rect.width).toBe(60)
    expect(narrowLogPane!.maxScrollOffset).toBeGreaterThan(0)

    const narrowWheelUp = handleCockpitMouse(
      workerLogState,
      makeTestMouseEvent({
        type: 'wheel',
        wheelDelta: -3,
        x: narrowLogPane!.rect.x + 2,
        y: narrowLogPane!.rect.y + 2,
        width: 60,
        height: 18,
      }),
      narrowFrame.hitMap,
    )
    expect(narrowWheelUp.handled).toBe(true)
    expect(narrowWheelUp.state.activeWorkerLog?.scroll).toBeGreaterThan(0)
    expect(narrowWheelUp.state.activeWorkerLog?.followBottom).toBe(false)

    const narrowPausedFrame = renderCockpitFrame(narrowWheelUp.state, {
      width: 60,
      height: 18,
      color: 'none',
    })
    expect(narrowPausedFrame.lines.join('\n')).toContain('paused · G ↓')

    const narrowWheelDown = handleCockpitMouse(
      narrowWheelUp.state,
      makeTestMouseEvent({
        type: 'wheel',
        wheelDelta: 3,
        x: narrowLogPane!.rect.x + 2,
        y: narrowLogPane!.rect.y + 2,
        width: 60,
        height: 18,
      }),
      narrowFrame.hitMap,
    )
    expect(narrowWheelDown.handled).toBe(true)
    expect(narrowWheelDown.state.activeWorkerLog?.scroll).toBe(0)
    expect(narrowWheelDown.state.activeWorkerLog?.followBottom).toBe(true)
  })

  it('preserves footer integrity, pins ? help / q quit at 48..140 cols, compacts 80x24 masthead, and scrolls Paused Roles with aligned wide divider (ENG-244)', () => {
    const large = makeLargeBoardSnapshot()
    const baseState = createInitialCockpitState({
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

    const detailState: CockpitState = {
      ...handleCockpitKey(handleCockpitKey(baseState, 'l').state, 'l').state,
      connectionMode: 'stream',
      runnerEnabled: true,
      showDetail: true,
      statusMessage: 'Board refreshed (25 tasks).',
    }

    // 1. Stacked Board+Detail never clips footer across height = 10..15 and falls back to detail-only with ← Esc when bodyHeight < 6
    for (const width of [36, 48, 80, 90] as const) {
      for (const height of [10, 11, 12, 13, 14, 15] as const) {
        const frame = renderCockpitFrame(detailState, {
          width,
          height,
          color: 'truecolor',
        })
        const lines = assertFitsViewport(frame.lines.join('\n'), width, height)
        const plainLines = lines.map(stripAnsi)

        // Status toast is always intact (never clipped)
        const toastLine = height >= 12 ? plainLines[height - 2]! : plainLines[height - 1]!
        expect(toastLine).toContain('Board refreshed')

        // Key-hints bar is intact at height >= 12 with pinned q quit
        if (height >= 12) {
          const hintsLine = plainLines[height - 1]!
          expect(hintsLine).toContain('q quit')
          expect(hintsLine).toContain('? help')
        }

        // At height 10..12, bodyHeight is 4..5 (< 6) -> detail-only fallback with ← Esc back cue
        if (height <= 12) {
          const bodyPlain = plainLines.slice(4, height - (height >= 12 ? 3 : 2)).join('\n')
          expect(bodyPlain).toContain('Detail ·')
          expect(bodyPlain).toContain('← Esc')
          expect(frame.hitMap.panes.map((p) => p.kind)).toEqual(['board_detail'])
        } else {
          // At height 13..15, bodyHeight >= 6 -> stacked list + detail panes fit cleanly
          expect(frame.hitMap.panes.map((p) => p.kind)).toEqual(['board_list', 'board_detail'])
        }
      }
    }

    // 2. Deterministic matrix across all canonical viewports: exact frame height, zero overflow, intact footer, pinned ? help & q quit
    const viewStates: ReadonlyArray<{ name: string; state: CockpitState }> = [
      { name: 'board', state: { ...detailState, activeView: 'board', showDetail: false } },
      { name: 'board+detail', state: { ...detailState, activeView: 'board', showDetail: true } },
      { name: 'docs', state: { ...detailState, activeView: 'docs', showDetail: false } },
      { name: 'calendar', state: { ...detailState, activeView: 'calendar', showDetail: false } },
      { name: 'workers', state: { ...detailState, activeView: 'workers', showDetail: false } },
      {
        name: 'workers+output',
        state: {
          ...detailState,
          activeView: 'workers',
          showDetail: false,
          activeWorkerLog: {
            taskId: 't-19',
            taskKey: 'ENG-119',
            logPath: '/tmp/run.log',
            lines: ['line 1', 'line 2'],
            scroll: 0,
            followBottom: true,
            loading: false,
            live: true,
          },
        },
      },
    ]

    const canonicalViewports: ReadonlyArray<readonly [number, number]> = [
      [36, 12],
      [48, 12],
      [48, 16],
      [60, 20],
      [80, 24],
      [90, 28],
      [120, 36],
      [140, 40],
    ]

    for (const [w, h] of canonicalViewports) {
      for (const { state: viewState } of viewStates) {
        for (const color of ['truecolor', 'none'] as const) {
          const rendered = renderCockpit(viewState, {
            width: w,
            height: h,
            color,
            interactive: true,
          })
          const lines = assertFitsViewport(rendered, w, h)
          const plainLines = lines.map(stripAnsi)

          // Footer rule + status toast + key hints bar are all intact
          expect(plainLines[h - 3]).toMatch(w >= 100 ? /^ ─+ $/ : /^─+$/)
          expect(plainLines[h - 2]).toContain('Board refreshed')
          expect(plainLines[h - 1]).toContain('q quit')
          expect(plainLines[h - 1]).toContain('? help')
        }
      }
    }

    // 3. 80x24 & 90x24 reclaim vertical space via compact 2-row masthead while >= 28 keeps 4-row origami jet
    const frame80x24 = renderCockpitFrame(detailState, {
      width: 80,
      height: 24,
      color: 'truecolor',
    })
    const plain80x24 = frame80x24.lines.map(stripAnsi)
    expect(plain80x24[2]).toMatch(/^─+$/) // 2-row masthead followed by rule on row index 2
    const detailPane80x24 = frame80x24.hitMap.panes.find((p) => p.kind === 'board_detail')
    expect(detailPane80x24).toBeDefined()
    // Reclaimed 2 rows yield at least 6 total detail pane rows (1 header + 5 Markdown body lines)
    expect(detailPane80x24!.rect.height).toBeGreaterThanOrEqual(6)

    const frame90x28 = renderCockpitFrame(detailState, {
      width: 90,
      height: 28,
      color: 'truecolor',
    })
    expect(stripAnsi(frame90x28.lines[4] ?? '')).toMatch(/^─+$/) // 4-row masthead followed by rule on row index 4

    // 4. Workers Paused Roles vertical scroll windowing (5+ paused roles) & aligned wide-mode ─┤ junction
    const pausedRoles = Array.from({ length: 6 }, (_, idx) => ({
      role: `role-${String(idx + 1)}`,
      taskId: `t-p-${String(idx + 1)}`,
      taskKey: `ENG-20${String(idx + 1)}`,
      runId: `run-p-${String(idx + 1)}`,
      worktreePath: `/repo/.supersonic/worktrees/eng-20${String(idx + 1)}`,
      reason: 'crash_without_handoff' as const,
      pausedAt: Date.now() - idx * 60_000,
    }))
    const workersWithManyPaused: CockpitState = {
      ...detailState,
      activeView: 'workers',
      showDetail: false,
      workers: [
        {
          taskId: 't-1',
          taskKey: 'ENG-101',
          role: 'developer',
          agent: 'claude-code',
          runId: 'run-1',
          worktreePath: '/repo/.supersonic/worktrees/eng-101',
          state: 'working',
          host: 'headless',
          target: '/repo/.supersonic/runs/eng-101-run-1.log',
          startedAt: Date.now() - 10_000,
        },
      ],
      pausedRoles,
      selectedWorkerIndex: 0,
    }

    // Verify every paused role (index 1..6) is visible in-viewport when selected across short & wide viewports
    for (const [w, h] of [
      [48, 16],
      [60, 20],
      [80, 24],
      [120, 36],
      [140, 40],
    ] as const) {
      for (let pausedIdx = 0; pausedIdx < pausedRoles.length; pausedIdx++) {
        const selectedState: CockpitState = {
          ...workersWithManyPaused,
          selectedWorkerIndex: workersWithManyPaused.workers.length + pausedIdx,
        }
        const frame = renderCockpitFrame(selectedState, {
          width: w,
          height: h,
          color: 'truecolor',
        })
        const lines = assertFitsViewport(frame.lines.join('\n'), w, h)
        const plain = lines.map(stripAnsi).join('\n')
        const targetRole = pausedRoles[pausedIdx]!.role
        expect(plain).toContain(targetRole)

        const listPane = frame.hitMap.panes.find((p) => p.kind === 'workers_list')
        expect(
          listPane?.workerRows?.some((row) => row.kind === 'paused' && row.role === targetRole),
        ).toBe(true)
      }
    }

    // Verify wide-mode Paused Roles divider emits ─┤ aligned directly under ─┬─ and │
    for (const [w, h] of [
      [120, 36],
      [140, 40],
    ] as const) {
      const wideFrame = renderCockpitFrame(workersWithManyPaused, {
        width: w,
        height: h,
        color: 'truecolor',
      })
      const plainLines = assertFitsViewport(wideFrame.lines.join('\n'), w, h).map(stripAnsi)
      const topRuleLine = plainLines.find((line) => line.includes('Active Workers'))
      const pausedRuleLine = plainLines.find((line) => line.includes('Paused Roles'))
      expect(topRuleLine).toBeDefined()
      expect(pausedRuleLine).toBeDefined()

      const topJunctionCol = topRuleLine!.indexOf('┬')
      const pausedJunctionCol = pausedRuleLine!.indexOf('┤')
      expect(topJunctionCol).toBeGreaterThan(0)
      expect(pausedJunctionCol).toBe(topJunctionCol)
      expect(pausedRuleLine!.slice(pausedJunctionCol - 1, pausedJunctionCol + 2)).toBe('─┤ ')
    }
  })

  it('opens the advertised human-gated task on O or clicking the Human Gate banner while o keeps opening the selected task', () => {
    const snapshot = sampleSnapshot
    const state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot,
    })

    // First task selected is ENG-1 (non-gated Ready task); ENG-2 is human-gated
    expect(getSelectedTask(state)?.key).toBe('ENG-1')

    // 'o' still opens the selected task (ENG-1)
    const openSelected = handleCockpitKey(state, 'o')
    expect(openSelected.action.type).toBe('open_link')
    if (openSelected.action.type === 'open_link') {
      expect(openSelected.action.task.key).toBe('ENG-1')
    }

    // 'O' opens the first human-gated task (ENG-2) regardless of selection
    const openGate = handleCockpitKey(state, 'O')
    expect(openGate.action.type).toBe('open_link')
    if (openGate.action.type === 'open_link') {
      expect(openGate.action.task.key).toBe('ENG-2')
      expect(openGate.action.url).toContain('/tasks/t-2')
    }

    // Clicking the Human Gate banner hit-target opens ENG-2 regardless of selection
    const frame = renderCockpitFrame(state, { width: 100, height: 24, color: 'truecolor' })
    expect(frame.hitMap.humanGateBanner).toBeDefined()
    expect(stripAnsi(frame.lines[frame.hitMap.humanGateBanner!.y] ?? '')).toContain('[O] open gate')

    const clickedGate = handleCockpitMouse(
      state,
      makeTestMouseEvent({
        type: 'click',
        button: 'left',
        x: frame.hitMap.humanGateBanner!.x + 4,
        y: frame.hitMap.humanGateBanner!.y,
        width: 100,
        height: 24,
      }),
      frame.hitMap,
    )
    expect(clickedGate.handled).toBe(true)
    expect(clickedGate.action.type).toBe('open_link')
    if (clickedGate.action.type === 'open_link') {
      expect(clickedGate.action.task.key).toBe('ENG-2')
    }

    // 'O' with no human-gated tasks produces a clear status message and no-op action
    const noGateSnapshot: BoardSnapshot = {
      ...snapshot,
      tasks: snapshot.tasks.filter((t) => t.key !== 'ENG-2'),
    }
    const noGateState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: noGateSnapshot,
    })
    const noGateRes = handleCockpitKey(noGateState, 'O')
    expect(noGateRes.action.type).toBe('none')
    expect(noGateRes.state.statusMessage).toContain('No human-gated tasks')
  })

  it('displays a quiet blocked badge on Board rows and Due, Blockers, and Prerequisites metadata in Detail', () => {
    const blockedSnapshot: BoardSnapshot = {
      board: {
        id: 'b-blk',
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
      tasks: [
        {
          id: 't-blk-1',
          key: 'ENG-301',
          title: 'Wait for upstream schema migration',
          status: 'Ready',
          role: 'developer',
          due_date: '2026-12-31',
          checkpoint: 'Waiting on ENG-300.',
          description: 'Dependent task.',
          blockers: ['ENG-300'],
          prerequisites: ['ENG-299', 'ENG-300'],
        },
      ],
    }

    const state = {
      ...createInitialCockpitState({
        projectId: 'p-1',
        boardId: 'b-blk',
        snapshot: blockedSnapshot,
      }),
      showDetail: true,
    }

    for (const width of [60, 90, 140]) {
      for (const color of ['truecolor', 'none'] as const) {
        const rendered = renderCockpit(state, {
          width,
          height: 26,
          color,
          interactive: true,
        })
        assertFitsViewport(rendered, width, 26)
        const plain = stripAnsi(rendered)
        expect(plain).toContain('blocked')
        expect(plain).toContain('Due: 2026-12-31')
        expect(plain).toContain('Blockers: ENG-300')
        expect(plain).toContain('Prerequisites: ENG-299, ENG-300')
      }
    }
  })

  it('guards manual x launch against completed, active-worker, leased, and blocked tasks', () => {
    const guardedSnapshot: BoardSnapshot = {
      board: {
        id: 'b-guard',
        name: 'Engineering',
        key: 'ENG',
        roles: ['developer', 'reviewer'],
        stage_order: ['Ready', 'In progress', 'Done'],
        statuses: {
          Ready: { kind: 'claimable', role: null },
          'In progress': { kind: 'working', role: null },
          Done: { kind: 'completed', role: null },
        },
      },
      tasks: [
        {
          id: 't-ok',
          key: 'ENG-401',
          title: 'Eligible ready task',
          status: 'Ready',
          role: 'developer',
          leased: false,
          blockers: [],
          prerequisites: [],
        },
        {
          id: 't-blocked',
          key: 'ENG-402',
          title: 'Blocked ready task',
          status: 'Ready',
          role: 'developer',
          leased: false,
          blockers: ['ENG-401'],
          prerequisites: ['ENG-401'],
        },
        {
          id: 't-leased',
          key: 'ENG-403',
          title: 'Already leased task',
          status: 'In progress',
          role: 'developer',
          leased: true,
          lease_run: 'run-abcdef1234',
          blockers: [],
          prerequisites: [],
        },
        {
          id: 't-done',
          key: 'ENG-404',
          title: 'Completed task',
          status: 'Done',
          role: 'developer',
          leased: false,
          blockers: [],
          prerequisites: [],
        },
      ],
    }

    const baseState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-guard',
      snapshot: guardedSnapshot,
    })

    // Eligible task launches cleanly
    const okRes = handleCockpitKey({ ...baseState, selectedTaskIndex: 0 }, 'x')
    expect(okRes.action.type).toBe('launch')

    // Active worker in state.workers refuses duplicate launch
    const withActiveWorker: CockpitState = {
      ...baseState,
      selectedTaskIndex: 0,
      workers: [
        {
          taskId: 't-ok',
          taskKey: 'ENG-401',
          role: 'developer',
          agent: 'claude-code',
          runId: 'run-1',
          worktreePath: '/tmp/wt/ENG-401',
          state: 'working',
          host: 'headless',
          target: '/tmp/wt/ENG-401',
          startedAt: Date.now(),
        },
      ],
    }
    const activeWorkerRes = handleCockpitKey(withActiveWorker, 'x')
    expect(activeWorkerRes.action.type).toBe('none')
    expect(activeWorkerRes.state.statusMessage).toContain('already has an active worker')

    // Blocked task refuses launch
    const blockedRes = handleCockpitKey({ ...baseState, selectedTaskIndex: 1 }, 'x')
    expect(blockedRes.action.type).toBe('none')
    expect(blockedRes.state.statusMessage).toContain('blocked by ENG-401')

    // Already-leased task refuses launch
    const leasedRes = handleCockpitKey({ ...baseState, selectedTaskIndex: 2 }, 'x')
    expect(leasedRes.action.type).toBe('none')
    expect(leasedRes.state.statusMessage).toContain('already leased')
    expect(leasedRes.state.statusMessage).toContain('run-abcd')

    // Completed task refuses launch (visible in All once includeDoneInAll is enabled)
    const doneRes = handleCockpitKey(
      { ...baseState, includeDoneInAll: true, selectedTaskIndex: 3 },
      'x',
    )
    expect(doneRes.action.type).toBe('none')
    expect(doneRes.state.statusMessage).toContain('already completed')
  })

  it('derives OSC 7501 error/blocked/working states from pausedRoles and local workers, updates Help shortcuts, and clears docs.searchActive on view switches', () => {
    const idleSnapshot: BoardSnapshot = {
      board: {
        id: 'b-osc',
        name: 'Engineering',
        key: 'ENG',
        roles: ['developer'],
        stage_order: ['Ready'],
        statuses: { Ready: { kind: 'claimable', role: null } },
      },
      tasks: [
        {
          id: 't-idle',
          key: 'ENG-501',
          title: 'Idle task',
          status: 'Ready',
          role: 'developer',
          leased: false,
          blockers: [],
          prerequisites: [],
        },
      ],
    }

    const baseState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-osc',
      snapshot: idleSnapshot,
    })

    expect(deriveCockpitOsc7501State(baseState).state).toBe('idle')

    // Local active worker emits working
    const workingOsc = deriveCockpitOsc7501State({
      ...baseState,
      workers: [
        {
          taskId: 't-idle',
          taskKey: 'ENG-501',
          role: 'developer',
          agent: 'claude-code',
          runId: 'run-local-1',
          worktreePath: '/tmp/wt/ENG-501',
          state: 'working',
          host: 'headless',
          target: '/tmp/wt/ENG-501',
          startedAt: Date.now(),
        },
      ],
    })
    expect(workingOsc.state).toBe('working')
    expect(workingOsc.meta?.taskKey).toBe('ENG-501')
    expect(workingOsc.meta?.runId).toBe('run-local-1')

    // Blocked paused role emits blocked
    const blockedOsc = deriveCockpitOsc7501State({
      ...baseState,
      pausedRoles: [
        {
          role: 'developer',
          taskId: 't-idle',
          taskKey: 'ENG-501',
          runId: 'run-blk-1',
          worktreePath: '/tmp/wt/ENG-501',
          reason: 'blocked',
        },
      ],
    })
    expect(blockedOsc.state).toBe('blocked')
    expect(blockedOsc.meta?.reason).toBe('blocked')

    // Crashed paused role emits error
    const errorOsc = deriveCockpitOsc7501State({
      ...baseState,
      pausedRoles: [
        {
          role: 'developer',
          taskId: 't-idle',
          taskKey: 'ENG-501',
          runId: 'run-err-1',
          worktreePath: '/tmp/wt/ENG-501',
          reason: 'crash_without_handoff',
          exitCode: 1,
        },
      ],
    })
    expect(errorOsc.state).toBe('error')
    expect(errorOsc.meta?.reason).toBe('crash_without_handoff')

    // Help overlay documents mouse/wheel, Calendar Tab, Space detail toggle, and O open gate
    const helpRendered = stripAnsi(
      renderCockpit({ ...baseState, showHelp: true }, { width: 110, height: 26, color: 'none' }),
    )
    expect(helpRendered).toContain('Click / Wheel')
    expect(helpRendered).toContain('Space')
    expect(helpRendered).toContain('Tab')
    expect(helpRendered).toContain('o / O')
    expect(helpRendered).toContain('open gate')

    // Clicking away from Docs while docs.searchActive === true resets docs.searchActive to false
    const docsSearchState: CockpitState = {
      ...baseState,
      activeView: 'docs',
      docs: { ...baseState.docs, searchActive: true, searchQuery: 'arch' },
    }
    const docsFrame = renderCockpitFrame(docsSearchState, { width: 100, height: 24, color: 'none' })
    const boardTab = docsFrame.hitMap.viewTabs.find((t) => t.view === 'board')
    expect(boardTab).toBeDefined()

    const clickedBoard = handleCockpitMouse(
      docsSearchState,
      makeTestMouseEvent({
        type: 'click',
        button: 'left',
        x: boardTab!.rect.x + 1,
        y: boardTab!.rect.y,
        width: 100,
        height: 24,
      }),
      docsFrame.hitMap,
    )
    expect(clickedBoard.handled).toBe(true)
    expect(clickedBoard.state.activeView).toBe('board')
    expect(clickedBoard.state.docs.searchActive).toBe(false)
  })

  it('matches pi-tui visibleWidth for APC markers, ZWJ emoji, and NFD accents with zero line overflows across 60/90/140 cols', () => {
    const apcSample = `Search ${CURSOR_MARKER}query\u001b_pi:fc\u0007 \u001b_pi:/fc\u0007`
    expect(stripAnsi(apcSample)).toBe('Search query ')
    expect(visibleLength(apcSample)).toBe(visibleWidth(apcSample))
    expect(visibleLength(CURSOR_MARKER)).toBe(0)

    const zwjEmoji = '👨‍👩‍👧‍👦'
    expect(visibleLength(zwjEmoji)).toBe(2)
    expect(visibleLength(zwjEmoji)).toBe(visibleWidth(zwjEmoji))

    const nfdAccent = 'cafe\u0301'
    expect(visibleLength(nfdAccent)).toBe(4)
    expect(visibleLength(nfdAccent)).toBe(visibleWidth(nfdAccent))
    expect(visibleLength('e\u0301')).toBe(1)

    // Verify truncateText and wrapText preserve visible width bounds with ZWJ emoji & NFD accents
    const unicodeTitle = `Team ${zwjEmoji} cafe\u0301 日本語 roadmap planning`
    expect(visibleLength(truncateText(unicodeTitle, 16))).toBeLessThanOrEqual(16)
    for (const line of wrapText(unicodeTitle, 14, 3)) {
      expect(visibleLength(line)).toBeLessThanOrEqual(14)
    }

    // Verify Docs `/` search active frame (emitting APC CURSOR_MARKER) never overflows 60/90/140 cols
    let state = createInitialCockpitState({
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: {
        ...sampleSnapshot,
        tasks: [
          {
            ...sampleSnapshot.tasks[0]!,
            title: `Ship ${zwjEmoji} cafe\u0301 日本語 TUI hardening`,
          },
          ...sampleSnapshot.tasks.slice(1),
        ],
      },
    })
    state = {
      ...state,
      activeView: 'docs',
      docs: {
        ...state.docs,
        loaded: true,
        searchActive: true,
        searchQuery: `cafe\u0301 ${zwjEmoji} 日本語`,
        pages: [
          {
            id: 'doc-1',
            title: `Spec ${zwjEmoji} cafe\u0301 日本語`,
            parent_id: null,
            position: 1,
          },
        ],
      },
    }

    for (const width of [60, 90, 140]) {
      for (const color of ['truecolor', 'none'] as const) {
        const frame = renderCockpitFrame(state, { width, height: 24, color })
        for (const line of frame.lines) {
          expect(visibleLength(line)).toBeLessThanOrEqual(width)
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
      }
    }
  })

  it('clamps keyboard scroll offsets on PgDn x10 + K across Board detail, Docs reader, Calendar detail, and Help (including G)', () => {
    const longMarkdown = Array.from(
      { length: 40 },
      (_, i) => `- Section line ${String(i + 1)} with extra detail content for scroll clamping.`,
    ).join('\n')

    // 1. Board detail pane: PgDn x10 followed by a single K immediately scrolls up 1 line
    let boardState = createInitialCockpitState({
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: {
        ...sampleSnapshot,
        tasks: [
          {
            ...sampleSnapshot.tasks[0]!,
            description: longMarkdown,
          },
          ...sampleSnapshot.tasks.slice(1),
        ],
      },
    })
    boardState = { ...boardState, showDetail: true }
    const boardFrame = renderCockpitFrame(boardState, { width: 90, height: 20, color: 'none' })
    const boardDetailPane = boardFrame.hitMap.panes.find((p) => p.kind === 'board_detail')
    expect(boardDetailPane?.maxScrollOffset).toBeGreaterThan(2)
    const boardMax = boardDetailPane!.maxScrollOffset!

    for (let i = 0; i < 10; i++) {
      boardState = handleCockpitKey(boardState, '\u001b[6~', {
        pageSize: 8,
        hitMap: boardFrame.hitMap,
      }).state
    }
    expect(boardState.detailScrollOffset).toBe(boardMax)
    boardState = handleCockpitKey(boardState, 'K', {
      pageSize: 8,
      hitMap: boardFrame.hitMap,
    }).state
    expect(boardState.detailScrollOffset).toBe(boardMax - 1)

    // 2. Docs reader pane: PgDn x10 followed by a single K immediately scrolls up 1 line
    let docsState = createInitialCockpitState({
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
    })
    docsState = {
      ...docsState,
      activeView: 'docs',
      docs: {
        ...docsState.docs,
        loaded: true,
        pages: [{ id: 'doc-1', title: 'Long Spec', parent_id: null, position: 1 }],
        activeDocumentId: 'doc-1',
        activeDocument: {
          id: 'doc-1',
          title: 'Long Spec',
          revision: 1,
          markdown: longMarkdown,
          parent_id: null,
        },
      },
    }
    const docsFrame = renderCockpitFrame(docsState, { width: 120, height: 20, color: 'none' })
    const docsReaderPane = docsFrame.hitMap.panes.find((p) => p.kind === 'docs_reader')
    expect(docsReaderPane?.maxScrollOffset).toBeGreaterThan(2)
    const docsMax = docsReaderPane!.maxScrollOffset!

    for (let i = 0; i < 10; i++) {
      docsState = handleCockpitKey(docsState, '\u001b[6~', {
        pageSize: 8,
        hitMap: docsFrame.hitMap,
      }).state
    }
    expect(docsState.docs.readerScrollOffset).toBe(docsMax)
    docsState = handleCockpitKey(docsState, 'K', {
      pageSize: 8,
      hitMap: docsFrame.hitMap,
    }).state
    expect(docsState.docs.readerScrollOffset).toBe(docsMax - 1)

    // 3. Calendar detail pane: PgDn x10 followed by a single K immediately scrolls up 1 line
    const calLinkedTasks: BoardTaskSummary[] = Array.from({ length: 12 }, (_, idx) => ({
      ...sampleSnapshot.tasks[0]!,
      id: `cal-t-${String(idx + 1)}`,
      key: `ENG-${String(300 + idx)}`,
      title: `Calendar linked deliverable ${String(idx + 1)}`,
    }))
    let calState = createInitialCockpitState({
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: {
        ...sampleSnapshot,
        tasks: calLinkedTasks,
      },
    })
    calState = {
      ...calState,
      activeView: 'calendar',
      calendar: {
        ...calState.calendar,
        loaded: true,
        nowIso: '2026-12-20T09:00:00Z',
        events: [
          {
            id: 'ev-1',
            title: 'Architecture Review',
            starts_at: '2026-12-21T10:00:00Z',
            ends_at: '2026-12-21T11:00:00Z',
            document_id: null,
            task_ids: calLinkedTasks.map((t) => t.id),
          },
        ],
      },
    }
    const calFrame = renderCockpitFrame(calState, { width: 120, height: 14, color: 'none' })
    const calDetailPane = calFrame.hitMap.panes.find((p) => p.kind === 'calendar_detail')
    expect(calDetailPane?.maxScrollOffset).toBeGreaterThan(2)
    const calMax = calDetailPane!.maxScrollOffset!

    for (let i = 0; i < 10; i++) {
      calState = handleCockpitKey(calState, '\u001b[6~', {
        pageSize: 8,
        hitMap: calFrame.hitMap,
      }).state
    }
    expect(calState.calendar.detailScrollOffset).toBe(calMax)
    calState = handleCockpitKey(calState, 'K', {
      pageSize: 8,
      hitMap: calFrame.hitMap,
    }).state
    expect(calState.calendar.detailScrollOffset).toBe(calMax - 1)

    // 4. Help overlay: G clamps to actual helpMaxScrollOffset, and single k scrolls up 1 line
    let helpState = { ...boardState, showHelp: true, helpScrollOffset: 0 }
    const helpFrame = renderCockpitFrame(helpState, { width: 60, height: 14, color: 'none' })
    expect(helpFrame.hitMap.helpMaxScrollOffset).toBeGreaterThan(2)
    const helpMax = helpFrame.hitMap.helpMaxScrollOffset!

    helpState = handleCockpitKey(helpState, 'G', {
      pageSize: 8,
      hitMap: helpFrame.hitMap,
    }).state
    expect(helpState.helpScrollOffset).toBe(helpMax)
    helpState = handleCockpitKey(helpState, 'k', {
      pageSize: 8,
      hitMap: helpFrame.hitMap,
    }).state
    expect(helpState.helpScrollOffset).toBe(helpMax - 1)
  })

  it('pins worker stop confirmation at 40/60/90/140 cols and cancels on any mouse click outside confirm affordance', () => {
    const worker = {
      taskId: 't-1',
      taskKey: 'ENG-243',
      role: 'developer',
      agent: 'claude-code',
      runId: 'run-243',
      worktreePath: '/repo/.supersonic/worktrees/ENG-243',
      state: 'working' as const,
      host: 'headless' as const,
      target: '.supersonic/runs/ENG-243.log',
      logPath: '.supersonic/runs/ENG-243.log',
      startedAt: Date.now(),
    }

    let state = createInitialCockpitState({
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
    })
    state = {
      ...state,
      activeView: 'workers',
      workers: [worker],
      selectedWorkerIndex: 0,
    }

    // Arm confirmStopWorker via X
    state = handleCockpitKey(state, 'X').state
    expect(state.confirmStopWorker?.taskKey).toBe('ENG-243')

    // At 40 cols: [y/N] stays visible and no line overflows
    const frame40 = renderCockpitFrame(state, { width: 40, height: 18, color: 'truecolor' })
    expect(stripAnsi(frame40.lines.join('\n'))).toContain('[y/N]')
    expect(frame40.hitMap.confirmStopRect).toBeDefined()
    for (const line of frame40.lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(40)
    }

    // At 60, 90, 140 cols: [y] Stop · [n/Esc] Cancel stays pinned and no line overflows
    for (const width of [60, 90, 140]) {
      const frame = renderCockpitFrame(state, { width, height: 22, color: 'truecolor' })
      expect(stripAnsi(frame.lines.join('\n'))).toContain('[y] Stop · [n/Esc] Cancel')
      expect(frame.hitMap.confirmStopRect).toBeDefined()
      for (const line of frame.lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
    }

    // Clicking another workspace tab (1 Board) cancels confirmation so subsequent 'y' does NOT fire stop_worker
    const frame90 = renderCockpitFrame(state, { width: 90, height: 22, color: 'none' })
    const boardTab = frame90.hitMap.viewTabs.find((t) => t.view === 'board')
    expect(boardTab).toBeDefined()
    const afterTabClick = handleCockpitMouse(
      state,
      makeTestMouseEvent({
        type: 'click',
        button: 'left',
        x: boardTab!.rect.x + 1,
        y: boardTab!.rect.y,
        width: 90,
        height: 22,
      }),
      frame90.hitMap,
    )
    expect(afterTabClick.handled).toBe(true)
    expect(afterTabClick.state.activeView).toBe('board')
    expect(afterTabClick.state.confirmStopWorker).toBeNull()
    const afterPressY = handleCockpitKey(afterTabClick.state, 'y')
    expect(afterPressY.action).toEqual({ type: 'none' })

    // Clicking outside confirmStopRect (e.g. on Cancel text) cancels confirmation cleanly
    const confirmRect = frame90.hitMap.confirmStopRect!
    const afterOutsideClick = handleCockpitMouse(
      state,
      makeTestMouseEvent({
        type: 'click',
        button: 'left',
        x: Math.min(89, confirmRect.x + confirmRect.width + 2),
        y: confirmRect.y,
        width: 90,
        height: 22,
      }),
      frame90.hitMap,
    )
    expect(afterOutsideClick.handled).toBe(true)
    expect(afterOutsideClick.state.confirmStopWorker).toBeNull()
    expect(afterOutsideClick.action).toEqual({ type: 'none' })

    // Clicking directly on confirmStopRect confirms and fires stop_worker
    const afterConfirmClick = handleCockpitMouse(
      state,
      makeTestMouseEvent({
        type: 'click',
        button: 'left',
        x: confirmRect.x + 1,
        y: confirmRect.y,
        width: 90,
        height: 22,
      }),
      frame90.hitMap,
    )
    expect(afterConfirmClick.handled).toBe(true)
    expect(afterConfirmClick.state.confirmStopWorker).toBeNull()
    expect(afterConfirmClick.action).toEqual({ type: 'stop_worker', worker })
  })

  it('routes Docs / search through a retained pi-tui Input supporting Unicode, cursor navigation, Ctrl+W, and Ctrl+U', () => {
    let state = createInitialCockpitState({
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
    })
    state = { ...state, activeView: 'docs' }

    // Open search with '/'
    state = handleCockpitKey(state, '/').state
    expect(state.docs.searchActive).toBe(true)
    const retainedInput = state.docs.searchInput
    expect(retainedInput).toBeDefined()

    // Type Unicode: accented Latin ('é') and CJK ('日本語')
    state = handleCockpitKey(state, 'caf').state
    state = handleCockpitKey(state, 'é').state
    state = handleCockpitKey(state, ' ').state
    state = handleCockpitKey(state, '日本語').state
    expect(state.docs.searchQuery).toBe('café 日本語')
    expect(state.docs.searchInput).toBe(retainedInput)

    // Cursor navigation: Home (\x1b[H) -> insert prefix -> End (\x1b[F) -> Left (\x1b[D) -> Delete (\x1b[3~)
    state = handleCockpitKey(state, '\u001b[H').state
    state = handleCockpitKey(state, 'doc ').state
    expect(state.docs.searchQuery).toBe('doc café 日本語')

    state = handleCockpitKey(state, '\u001b[F').state
    state = handleCockpitKey(state, '\u001b[D').state
    state = handleCockpitKey(state, '\u001b[3~').state
    expect(state.docs.searchQuery).toBe('doc café 日本')

    // Ctrl+W deletes previous word ('日本')
    state = handleCockpitKey(state, '\u0017').state
    expect(state.docs.searchQuery).toBe('doc café ')

    // Submit with Enter fires search_docs with trimmed Unicode query
    const submitted = handleCockpitKey(state, '\r')
    expect(submitted.action).toEqual({ type: 'search_docs', query: 'doc café' })
    expect(submitted.state.docs.searchActive).toBe(false)

    // Re-open search and test Ctrl+U (delete to line start)
    state = handleCockpitKey(submitted.state, '/').state
    state = handleCockpitKey(state, '\u0015').state
    expect(state.docs.searchQuery).toBe('')
  })

  it('snapshot mode (--once) omits false active stage marker on All tab and highlights the matching stage when selectedColumnIndex > 0 (ENG-249)', () => {
    const snapshotWithBacklog: BoardSnapshot = {
      ...sampleSnapshot,
      board: {
        ...sampleSnapshot.board,
        stage_order: ['Backlog', ...sampleSnapshot.board.stage_order],
        statuses: {
          Backlog: { kind: 'waiting', role: null },
          ...sampleSnapshot.board.statuses,
        },
      },
      tasks: [
        {
          ...sampleSnapshot.tasks[0]!,
          id: 't-0',
          key: 'ENG-0',
          title: 'Backlog item',
          status: 'Backlog',
        },
        ...sampleSnapshot.tasks,
      ],
    }

    const allTabState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: snapshotWithBacklog,
    })
    expect(allTabState.selectedColumnIndex).toBe(0)

    const allSnapshot = renderCockpit(allTabState, { width: 100, color: 'none' })
    expect(allSnapshot).not.toContain('* [Backlog]')
    expect(allSnapshot).not.toContain('* [Ready]')
    expect(allSnapshot).not.toContain('> ENG-0')
    expect(allSnapshot).not.toContain('> ENG-1')
    expect(allSnapshot).toContain('  [Backlog] (1)')
    expect(allSnapshot).toContain('  [Ready] (1)')

    // Index 1 corresponds to stage_order[0] = Backlog
    const backlogState: CockpitState = {
      ...allTabState,
      selectedColumnIndex: 1,
      selectedTaskIndex: 0,
    }
    const backlogSnapshot = renderCockpit(backlogState, { width: 100, color: 'none' })
    expect(backlogSnapshot).toContain('* [Backlog] (1)')
    expect(backlogSnapshot).toContain('> ENG-0')
    expect(backlogSnapshot).not.toContain('* [Ready]')

    // Index 2 corresponds to stage_order[1] = Ready
    const readyState: CockpitState = {
      ...allTabState,
      selectedColumnIndex: 2,
      selectedTaskIndex: 0,
    }
    const readySnapshot = renderCockpit(readyState, { width: 100, color: 'none' })
    expect(readySnapshot).toContain('* [Ready] (1)')
    expect(readySnapshot).toContain('> ENG-1')
    expect(readySnapshot).not.toContain('* [Backlog]')
    expect(readySnapshot).not.toContain('> ENG-0')

    // Help overlay and Calendar key hints bar advertise g/G for top/bottom, not Enter/g for jump
    const helpPlain = stripAnsi(
      renderCockpit({ ...allTabState, showHelp: true }, { width: 120, height: 28, color: 'none' }),
    )
    expect(helpPlain).not.toContain('Enter / g')
    expect(helpPlain).not.toContain('Space / g')
    expect(helpPlain).toContain('g/G')

    const calPlain = stripAnsi(
      renderCockpit(
        { ...allTabState, activeView: 'calendar' },
        { width: 120, height: 28, color: 'none' },
      ),
    )
    expect(calPlain).not.toContain('⏎/g')
    expect(calPlain).toContain('⏎ jump doc/task')
  })

  it('reuses persistent SupersonicMarkdownScrollPane instances across repeated board detail and docs reader scroll frames', () => {
    resetSharedMarkdownScrollPanes()
    const renderSpy = vi.spyOn(Markdown.prototype, 'render')

    try {
      const longBody = Array.from(
        { length: 30 },
        (_, i) => `- Reuse frame verification item ${String(i + 1)}`,
      ).join('\n')
      const richSnap: BoardSnapshot = {
        ...sampleSnapshot,
        tasks: [
          {
            ...sampleSnapshot.tasks[0]!,
            description: longBody,
            checkpoint: '## Progress\n\nVerified scroll reuse.',
          },
        ],
      }

      // 1. Board detail pane reuse across repeated 1-line scrolls
      let boardState = {
        ...createInitialCockpitState({
          projectId: 'p-1',
          boardId: 'b-1',
          snapshot: richSnap,
        }),
        showDetail: true,
      }
      renderCockpitFrame(boardState, { width: 140, height: 24, color: 'truecolor' })
      const boardPane = getSharedMarkdownScrollPane('board_detail')
      const boardMd = boardPane.getMarkdownComponent()
      const boardScroll = boardPane.getScrollView()
      const rendersAfterFirstBoardFrame = renderSpy.mock.calls.length
      expect(rendersAfterFirstBoardFrame).toBe(1)

      for (const offset of [1, 2, 3, 4]) {
        boardState = { ...boardState, detailScrollOffset: offset }
        renderCockpitFrame(boardState, { width: 140, height: 24, color: 'truecolor' })
        expect(getSharedMarkdownScrollPane('board_detail')).toBe(boardPane)
        expect(boardPane.getMarkdownComponent()).toBe(boardMd)
        expect(boardPane.getScrollView()).toBe(boardScroll)
      }
      expect(renderSpy.mock.calls.length).toBe(rendersAfterFirstBoardFrame)

      // 2. Docs reader pane reuse across repeated scroll renders
      let docsState = createInitialCockpitState({
        projectId: 'p-1',
        boardId: 'b-1',
        snapshot: richSnap,
        initialView: 'docs',
        docs: {
          loaded: true,
          pages: [{ id: 'd-reuse', title: 'Reuse Spec', parent_id: null, position: 0 }],
          activeDocumentId: 'd-reuse',
          activeDocument: {
            id: 'd-reuse',
            title: 'Reuse Spec',
            revision: 3,
            markdown: Array.from(
              { length: 32 },
              (_, i) => `- Docs reader reuse paragraph ${String(i + 1)}`,
            ).join('\n'),
          },
        },
      })
      renderCockpitFrame(docsState, { width: 140, height: 24, color: 'truecolor' })
      const docsPane = getSharedMarkdownScrollPane('docs_reader')
      const docsMd = docsPane.getMarkdownComponent()
      const docsScroll = docsPane.getScrollView()
      const rendersAfterFirstDocsFrame = renderSpy.mock.calls.length
      expect(rendersAfterFirstDocsFrame).toBe(2)

      for (const offset of [1, 2, 5, 3]) {
        docsState = {
          ...docsState,
          docs: { ...docsState.docs, readerScrollOffset: offset },
        }
        renderCockpitFrame(docsState, { width: 140, height: 24, color: 'truecolor' })
        expect(getSharedMarkdownScrollPane('docs_reader')).toBe(docsPane)
        expect(docsPane.getMarkdownComponent()).toBe(docsMd)
        expect(docsPane.getScrollView()).toBe(docsScroll)
      }
      expect(renderSpy.mock.calls.length).toBe(rendersAfterFirstDocsFrame)
    } finally {
      renderSpy.mockRestore()
      resetSharedMarkdownScrollPanes()
    }
  })

  it('renders clear worker state badges, Enter/a PTY attach, s stop, and active-worker quit guard across 120x36 and 80x24', () => {
    const base = createInitialCockpitState({
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
      initialView: 'workers',
      runnerConfigured: true,
    })

    const state: CockpitState = {
      ...base,
      runnerEnabled: true,
      workers: [
        {
          taskId: 't-run',
          taskKey: 'ENG-254',
          role: 'developer',
          agent: 'claude-code',
          runId: 'run-1',
          worktreePath: '.supersonic/worktrees/ENG-254',
          state: 'working',
          host: 'headless',
          target: '.supersonic/runs/ENG-254.log',
          logPath: '.supersonic/runs/ENG-254.log',
          startedAt: Date.now(),
        },
        {
          taskId: 't-attn',
          taskKey: 'ENG-256',
          role: 'developer',
          agent: 'pi',
          runId: 'run-3',
          worktreePath: '.supersonic/worktrees/ENG-256',
          state: 'blocked',
          host: 'headless',
          target: '.supersonic/runs/ENG-256.log',
          logPath: '.supersonic/runs/ENG-256.log',
          attentionReason: 'crash_without_handoff',
          startedAt: Date.now(),
        },
        {
          taskId: 't-done',
          taskKey: 'ENG-257',
          role: 'developer',
          agent: 'antigravity',
          runId: 'run-4',
          worktreePath: '.supersonic/worktrees/ENG-257',
          state: 'done',
          host: 'headless',
          target: '.supersonic/runs/ENG-257.log',
          logPath: '.supersonic/runs/ENG-257.log',
          startedAt: Date.now(),
        },
      ],
    }

    // Standard 120x36 and narrow 80x24 Workers tab renders
    const wide = renderCockpit(state, {
      width: 120,
      height: 36,
      color: 'truecolor',
      interactive: true,
    })
    assertFitsViewport(wide, 120, 36)
    const widePlain = stripAnsi(wide)
    expect(widePlain).toContain('[Running]')
    expect(widePlain).toContain('[Needs attention]')
    expect(widePlain).toContain('[Exited]')
    expect(widePlain).toContain('f log · a take over · s stop')
    expect(widePlain).not.toContain('Ctrl+Q')

    const narrow = renderCockpit(state, {
      width: 80,
      height: 24,
      color: 'truecolor',
      interactive: true,
    })
    assertFitsViewport(narrow, 80, 24)
    const narrowPlain = stripAnsi(narrow)
    expect(narrowPlain).toContain('ENG-254')
    expect(narrowPlain).toContain('take over')
    expect(narrowPlain).toContain('s stop')
    expect(narrowPlain).not.toContain('Ctrl+Q')

    // Enter on running headless worker opens log; a prompts takeover confirmation; f opens log; s prompts stop
    const enterRunning = handleCockpitKey(state, '\r')
    expect(enterRunning.action.type).toBe('focus_worker')
    const takeoverPrompt = handleCockpitKey(state, 'a')
    expect(takeoverPrompt.action.type).toBe('none')
    expect(takeoverPrompt.state.confirmTakeoverWorker?.taskKey).toBe('ENG-254')
    expect(takeoverPrompt.state.statusMessage).toContain(
      'Stop headless run and take over interactively in .supersonic/worktrees/ENG-254? [y/N]',
    )
    const fKey = handleCockpitKey(state, 'f')
    expect(fKey.action.type).toBe('focus_worker')
    const stopPrompt = handleCockpitKey(state, 's')
    expect(stopPrompt.state.confirmStopWorker?.taskKey).toBe('ENG-254')

    // Enter or a on exited/blocked worker immediately emits takeover_worker (stopRunning: false)
    const enterBlocked = handleCockpitKey({ ...state, selectedWorkerIndex: 1 }, '\r')
    expect(enterBlocked.action).toEqual({
      type: 'takeover_worker',
      worker: state.workers[1],
      stopRunning: false,
    })
    const enterExited = handleCockpitKey({ ...state, selectedWorkerIndex: 2 }, '\r')
    expect(enterExited.action).toEqual({
      type: 'takeover_worker',
      worker: state.workers[2],
      stopRunning: false,
    })
    const aExited = handleCockpitKey({ ...state, selectedWorkerIndex: 2 }, 'a')
    expect(aExited.action).toEqual({
      type: 'takeover_worker',
      worker: state.workers[2],
      stopRunning: false,
    })

    // Takeover confirmation banner renders cleanly at desktop 120x36 and phone 42x24 / 80x24
    const bannerWide = renderCockpit(takeoverPrompt.state, {
      width: 120,
      height: 36,
      color: 'truecolor',
      interactive: true,
    })
    assertFitsViewport(bannerWide, 120, 36)
    expect(stripAnsi(bannerWide)).toContain('[y] Take over')
    expect(stripAnsi(bannerWide)).toContain('[n/Esc] Cancel')

    const bannerPhone = renderCockpit(takeoverPrompt.state, {
      width: 42,
      height: 24,
      color: 'none',
      interactive: true,
    })
    assertFitsViewport(bannerPhone, 42, 24)
    expect(stripAnsi(bannerPhone)).toContain('[y/N]')

    // Quitting with detached headless workers quits immediately with zero confirmation blocker
    expect(handleCockpitKey(state, 'q').action).toEqual({ type: 'quit' })

    // Help overlay documents takeover and removes all Ctrl+Q / Ctrl+] PTY detach copy
    const helpFrame = stripAnsi(
      renderCockpit({ ...state, showHelp: true }, { width: 120, height: 36, color: 'none' }),
    )
    expect(helpFrame).toContain('Take over worker')
    expect(helpFrame).not.toContain('Ctrl+Q')
    expect(helpFrame).not.toContain('Ctrl+]')
    expect(helpFrame).not.toContain('hc ')
    expect(helpFrame).not.toContain('rex ')
  })

  it('triggers lazy Done load, infinite-scroll actions (keyboard + wheel), preserves completed tasks on refresh, and renders indicators cleanly across 60/90/140 cols & NO_COLOR', () => {
    const baseSnapshot: BoardSnapshot = {
      board: {
        id: 'b-1',
        name: 'Engineering',
        key: 'ENG',
        roles: ['developer', 'reviewer'],
        stage_order: ['Ready', 'In progress', 'Done'],
        statuses: {
          Ready: { kind: 'claimable', role: null },
          'In progress': { kind: 'working', role: null },
          Done: { kind: 'completed', role: null },
        },
      },
      tasks: [
        {
          id: 't-active',
          key: 'ENG-1',
          title: 'Active task',
          status: 'Ready',
          role: 'developer',
          assignee_kind: 'role',
          leased: false,
          blockers: [],
          prerequisites: [],
        },
      ],
    }

    const state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: baseSnapshot,
    })

    // Switching to Done (column index 3: All=0, Ready=1, In progress=2, Done=3) emits load_stage_page
    let cur = state
    cur = handleCockpitKey(cur, 'l').state // Ready
    cur = handleCockpitKey(cur, 'l').state // In progress
    const toDone = handleCockpitKey(cur, 'l') // Done
    expect(toDone.action).toEqual({ type: 'load_stage_page', stage: 'Done' })

    // Populate 10 Done tasks with nextCursor
    const doneTasks = Array.from({ length: 10 }, (_, idx) => ({
      id: `done-${String(idx + 1)}`,
      key: `ENG-${String(100 + idx + 1)}`,
      title: `Completed item ${String(idx + 1)}`,
      status: 'Done',
      role: 'developer',
      assignee_kind: 'role' as const,
      leased: false,
      blockers: [] as string[],
      prerequisites: [] as string[],
    }))

    const loadedDone: CockpitState = {
      ...toDone.state,
      snapshot: {
        board: baseSnapshot.board,
        tasks: [...baseSnapshot.tasks, ...doneTasks],
      },
      stagePagination: {
        Done: {
          loaded: true,
          loading: false,
          loadingMore: false,
          nextCursor: 'done-p2',
          error: null,
        },
      },
      selectedTaskIndex: 0,
    }

    // Live refresh (includeCompleted: false) preserves loaded Done tasks without wiping them
    const refreshed = mergeBoardSnapshotPreservingCompleted(loadedDone, {
      board: baseSnapshot.board,
      tasks: [
        {
          ...baseSnapshot.tasks[0]!,
          title: 'Active task updated',
        },
      ],
    })
    expect(refreshed.snapshot.tasks.filter((t) => t.status === 'Done')).toHaveLength(10)
    expect(refreshed.snapshot.tasks.find((t) => t.id === 't-active')?.title).toBe(
      'Active task updated',
    )

    // Scrolling near bottom (within INFINITE_SCROLL_THRESHOLD=5) triggers load_stage_page with cursor
    const nearBottomIdx = doneTasks.length - 1 - INFINITE_SCROLL_THRESHOLD
    const atThreshold = handleCockpitKey(
      { ...loadedDone, selectedTaskIndex: nearBottomIdx - 1 },
      'j',
    )
    expect(atThreshold.action).toEqual({
      type: 'load_stage_page',
      stage: 'Done',
      cursor: 'done-p2',
    })

    // Mouse wheel down near bottom also triggers load_stage_page
    const frame = renderCockpitFrame(
      { ...loadedDone, selectedTaskIndex: nearBottomIdx - 1 },
      { width: 90, height: 24, color: 'truecolor', interactive: true },
    )
    const listPane = frame.hitMap.panes.find((p) => p.kind === 'board_list')
    expect(listPane).toBeDefined()
    const wheelHit = handleCockpitMouse(
      { ...loadedDone, selectedTaskIndex: nearBottomIdx - 1 },
      {
        type: 'wheel',
        button: 'none',
        x: listPane!.rect.x + 1,
        y: listPane!.rect.y + 1,
        screenX: listPane!.rect.x + 1,
        screenY: listPane!.rect.y + 1,
        width: 90,
        height: 24,
        shift: false,
        alt: false,
        ctrl: false,
        wheelDelta: 1,
      },
      frame.hitMap,
    )
    expect(wheelHit.action).toEqual({
      type: 'load_stage_page',
      stage: 'Done',
      cursor: 'done-p2',
    })

    // Loading more indicator & retry error hint render cleanly across 60, 90, 140 cols & NO_COLOR
    const loadingMoreState: CockpitState = {
      ...loadedDone,
      stagePagination: {
        Done: {
          loaded: true,
          loading: false,
          loadingMore: true,
          nextCursor: 'done-p2',
          error: null,
        },
      },
    }
    const errorRetryState: CockpitState = {
      ...loadedDone,
      stagePagination: {
        Done: {
          loaded: true,
          loading: false,
          loadingMore: false,
          nextCursor: 'done-p2',
          error: 'network timeout',
        },
      },
    }

    for (const width of [60, 90, 140] as const) {
      const loadingRendered = renderCockpit(loadingMoreState, {
        width,
        height: 22,
        color: width === 60 ? 'none' : 'truecolor',
        interactive: true,
      })
      assertFitsViewport(loadingRendered, width, 22)
      expect(stripAnsi(loadingRendered)).toContain('Loading more…')
      expect(stripAnsi(loadingRendered)).toContain('1/10+')

      const errorRendered = renderCockpit(errorRetryState, {
        width,
        height: 22,
        color: width === 60 ? 'none' : 'truecolor',
        interactive: true,
      })
      assertFitsViewport(errorRendered, width, 22)
      expect(stripAnsi(errorRendered)).toContain('Failed to load more')
    }

    // Opening task detail emits load_task_history; scrolling near bottom emits cursor fetch
    const openedDetail = handleCockpitKey(loadedDone, '\r')
    expect(openedDetail.state.showDetail).toBe(true)
    expect(openedDetail.action).toEqual({ type: 'load_task_history', taskId: 'done-1' })

    const withHistory: CockpitState = {
      ...openedDetail.state,
      taskHistory: {
        'done-1': {
          taskId: 'done-1',
          items: Array.from({ length: 12 }, (_, idx) => ({
            id: idx + 1,
            action: 'checkpoint',
            status: 'In progress',
            role: 'developer',
            checkpoint: `Entry ${String(idx + 1)}`,
            inserted_at: '2026-12-22T01:00:00Z',
          })),
          nextCursor: 'hist-p2',
          loaded: true,
          loading: false,
          loadingMore: false,
          error: null,
        },
      },
    }
    const detailFrame = renderCockpitFrame(withHistory, {
      width: 100,
      height: 28,
      color: 'none',
      interactive: true,
    })
    assertFitsViewport(detailFrame.lines.join('\n'), 100, 28)
    expect(stripAnsi(detailFrame.lines.join('\n'))).toContain('History')

    const scrolledDetail = handleCockpitKey(withHistory, '\u001b[6~', {
      pageSize: 30,
      hitMap: detailFrame.hitMap,
    })
    expect(scrolledDetail.action).toEqual({
      type: 'load_task_history',
      taskId: 'done-1',
      cursor: 'hist-p2',
    })
  })

  it('keeps take over hints visible on narrow 42-col mobile Workers tab and renders post-takeover return toast cleanly', () => {
    const baseState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
      initialView: 'workers',
    })
    const stateWithBlockedWorker: CockpitState = {
      ...baseState,
      statusMessage: 'Returned from ENG-262 takeover',
      workers: [
        {
          taskId: 't-262',
          taskKey: 'ENG-262',
          role: 'developer',
          agent: 'antigravity',
          runId: 'run-262',
          worktreePath: '.supersonic/worktrees/ENG-262',
          state: 'blocked',
          host: 'headless',
          target: '.supersonic/runs/ENG-262.log',
          logPath: '.supersonic/runs/ENG-262.log',
          attentionReason: 'crash_without_handoff',
          startedAt: Date.now(),
        },
      ],
    }

    // 1. Narrow 42x24 mobile Workers tab keeps take over hints visible and fits viewport
    const mobileList = renderCockpit(stateWithBlockedWorker, {
      width: 42,
      height: 24,
      color: 'truecolor',
      interactive: true,
    })
    assertFitsViewport(mobileList, 42, 24)
    const mobileListPlain = stripAnsi(mobileList)
    expect(mobileListPlain).toContain('take over')
    expect(mobileListPlain).toContain('[Failed]')
    expect(mobileListPlain).toContain('Returned from ENG-262 takeover')
    expect(mobileListPlain).not.toContain('^Q')

    // 2. Narrow 42x24 mobile Workers tab with active worker log open shows take over & stop hints
    const mobileLog = renderCockpit(
      {
        ...stateWithBlockedWorker,
        activeWorkerLog: {
          taskId: 't-262',
          taskKey: 'ENG-262',
          host: 'headless',
          target: '.supersonic/runs/ENG-262.log',
          logPath: '.supersonic/runs/ENG-262.log',
          lines: ['Running verification suite...'],
          scroll: 0,
          followBottom: true,
          live: false,
          loading: false,
          error: null,
        },
      },
      {
        width: 42,
        height: 24,
        color: 'none',
        interactive: true,
      },
    )
    assertFitsViewport(mobileLog, 42, 24)
    expect(stripAnsi(mobileLog)).toContain('take over')
    expect(stripAnsi(mobileLog)).not.toContain('^Q')

    // 3. Wide 120x36 Workers tab renders [Needs attention] and post-takeover return toast
    const wide = renderCockpit(stateWithBlockedWorker, {
      width: 120,
      height: 36,
      color: 'truecolor',
      interactive: true,
    })
    assertFitsViewport(wide, 120, 36)
    const widePlain = stripAnsi(wide)
    expect(widePlain).toContain('[Needs attention]')
    expect(widePlain).toContain('Returned from ENG-262 takeover')

    // 4. Outer OSC 7501 state derives blocked with the reason when no human-gated task preempts it
    const nonGatedSnapshot: BoardSnapshot = {
      board: {
        id: 'b-1',
        name: 'Engineering',
        key: 'ENG',
        roles: ['developer'],
        stage_order: ['Ready'],
        statuses: { Ready: { kind: 'claimable', role: null } },
      },
      tasks: [],
    }
    expect(
      deriveCockpitOsc7501State({
        ...stateWithBlockedWorker,
        snapshot: nonGatedSnapshot,
      }),
    ).toEqual({
      state: 'blocked',
      meta: {
        taskKey: 'ENG-262',
        role: 'developer',
        runId: 'run-262',
        reason: 'crash_without_handoff',
      },
    })
  })

  it('uses server stage_counts on frame 1, falls back cleanly on older servers, isolates Done from All, and toggles Done via d + click with dividers & infinite scroll (ENG-260)', () => {
    const board = {
      id: 'b-260',
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer', 'reviewer'],
      stage_order: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'],
      statuses: {
        Backlog: { kind: 'waiting', role: null },
        Ready: { kind: 'claimable', role: null },
        'In progress': { kind: 'working', role: null },
        'In review': { kind: 'claimable', role: 'reviewer' },
        Done: { kind: 'completed', role: null },
      },
    }

    const activeTasks: BoardTaskSummary[] = [
      {
        id: 't-1',
        key: 'ENG-260',
        title: 'Stage counts and Done toggle',
        status: 'In progress',
        role: 'developer',
        assignee_kind: 'role',
        leased: true,
        blockers: [],
        prerequisites: [],
      },
      {
        id: 't-2',
        key: 'ENG-261',
        title: 'Audit narrow mobile tab strip',
        status: 'Ready',
        role: 'developer',
        assignee_kind: 'role',
        blockers: [],
        prerequisites: [],
      },
    ]

    const doneTasks: BoardTaskSummary[] = Array.from({ length: 6 }, (_, i) => ({
      id: `t-done-${String(i + 1)}`,
      key: `ENG-${String(250 - i)}`,
      title: `Completed work item ${String(i + 1)}`,
      status: 'Done',
      role: 'reviewer',
      assignee_kind: 'role',
      blockers: [],
      prerequisites: [],
    }))

    // 1. Frame 1 with server stage_counts (include_completed=false -> 0 completed tasks in snapshot.tasks)
    const serverState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-260',
      snapshot: {
        board,
        tasks: activeTasks,
        stage_counts: {
          Backlog: 0,
          Ready: 1,
          'In progress': 1,
          'In review': 0,
          Done: 250,
        },
      },
    })
    expect(serverState.includeDoneInAll).toBe(false)

    const tabsFrame1 = getCockpitTabs(serverState.snapshot, 0, {
      includeDoneInAll: serverState.includeDoneInAll,
      ...(serverState.stagePagination ? { stagePagination: serverState.stagePagination } : {}),
    })
    expect(tabsFrame1.map((t) => [t.label, t.count])).toEqual([
      ['All', 2],
      ['Backlog', 0],
      ['Ready', 1],
      ['In progress', 1],
      ['In review', 0],
      ['Done', 250],
    ])

    const frameDesktop1 = renderCockpitFrame(serverState, {
      width: 120,
      height: 36,
      color: 'truecolor',
    })
    assertFitsViewport(frameDesktop1.lines.join('\n'), 120, 36)
    const desktopPlain1 = stripAnsi(frameDesktop1.lines.join('\n'))
    expect(desktopPlain1).toContain('All 2')
    expect(desktopPlain1).toContain('Done 250')
    expect(desktopPlain1).toContain('d show done')
    expect(frameDesktop1.hitMap.doneToggleRect).toBeDefined()

    // 2. Older server without stage_counts: unloaded Done never shows fake "Done 0"
    const olderState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-260',
      snapshot: { board, tasks: activeTasks },
    })
    const olderTabsUnloaded = getCockpitTabs(olderState.snapshot, 0, {
      includeDoneInAll: olderState.includeDoneInAll,
      ...(olderState.stagePagination ? { stagePagination: olderState.stagePagination } : {}),
    })
    expect(olderTabsUnloaded.find((t) => t.stage === 'Done')?.count).toBeNull()
    const olderFrameUnloaded = stripAnsi(
      renderCockpit(olderState, { width: 120, height: 28, color: 'truecolor', interactive: true }),
    )
    expect(olderFrameUnloaded).toContain('Done ·')
    expect(olderFrameUnloaded).not.toContain('Done 0')

    // Once Done is loaded on an older server, tab count uses page.total
    const olderLoaded: CockpitState = {
      ...olderState,
      snapshot: { ...olderState.snapshot, tasks: [...activeTasks, ...doneTasks] },
      stagePagination: {
        Done: {
          loaded: true,
          loading: false,
          loadingMore: false,
          nextCursor: 'c-2',
          error: null,
          total: 88,
        },
      },
    }
    const olderTabsLoaded = getCockpitTabs(olderLoaded.snapshot, 0, {
      includeDoneInAll: olderLoaded.includeDoneInAll,
      ...(olderLoaded.stagePagination ? { stagePagination: olderLoaded.stagePagination } : {}),
    })
    expect(olderTabsLoaded.find((t) => t.stage === 'Done')?.count).toBe(88)
    // Visiting Done never pollutes All while includeDoneInAll is false
    expect(olderTabsLoaded.find((t) => t.kind === 'all')?.count).toBe(2)
    expect(getVisibleTasks(olderLoaded).map((t) => t.key)).toEqual(['ENG-261', 'ENG-260'])

    // 3. Pressing 'd' on All toggles includeDoneInAll ON and emits load_stage_page for unloaded Done
    const toggledOn = handleCockpitKey(serverState, 'd')
    expect(toggledOn.state.includeDoneInAll).toBe(true)
    expect(toggledOn.action).toEqual({ type: 'load_stage_page', stage: 'Done' })

    // Simulate Done page 1 loaded into shared cache
    const withDoneLoaded: CockpitState = {
      ...toggledOn.state,
      snapshot: {
        ...toggledOn.state.snapshot,
        tasks: [...activeTasks, ...doneTasks],
      },
      stagePagination: {
        Done: {
          loaded: true,
          loading: false,
          loadingMore: false,
          nextCursor: 'done-p2',
          error: null,
          total: 250,
        },
      },
    }

    // All label stays "All" while count switches from 2 -> 252
    const tabsToggledOn = getCockpitTabs(withDoneLoaded.snapshot, 0, {
      includeDoneInAll: withDoneLoaded.includeDoneInAll,
      ...(withDoneLoaded.stagePagination
        ? { stagePagination: withDoneLoaded.stagePagination }
        : {}),
    })
    expect(tabsToggledOn[0]).toMatchObject({ label: 'All', count: 252 })

    // Active tasks render first, followed by muted "Done · 250" divider and completed tasks
    const frameOnDesktop = renderCockpitFrame(withDoneLoaded, {
      width: 120,
      height: 36,
      color: 'truecolor',
    })
    assertFitsViewport(frameOnDesktop.lines.join('\n'), 120, 36)
    const onDesktopPlain = stripAnsi(frameOnDesktop.lines.join('\n'))
    expect(onDesktopPlain).toContain('All 252')
    expect(onDesktopPlain).toContain('d hide done')
    expect(onDesktopPlain).toContain('Done · 250')
    expect(onDesktopPlain.indexOf('ENG-260')).toBeLessThan(onDesktopPlain.indexOf('Done · 250'))
    expect(onDesktopPlain.indexOf('Done · 250')).toBeLessThan(onDesktopPlain.indexOf('ENG-250'))

    // Narrow mobile (42 cols) stays within width bounds and shows stable All tab + inline toggle + divider
    const frameOnMobile = renderCockpitFrame(withDoneLoaded, {
      width: 42,
      height: 24,
      color: 'truecolor',
    })
    assertFitsViewport(frameOnMobile.lines.join('\n'), 42, 24)
    const onMobilePlain = stripAnsi(frameOnMobile.lines.join('\n'))
    expect(onMobilePlain).toContain('All 252')
    expect(onMobilePlain).toContain('d hide done')
    expect(onMobilePlain).toContain('Done · 250')

    // Scrolling near bottom in All with includeDoneInAll=true triggers infinite scroll for Done
    const nearBottom = handleCockpitKey(withDoneLoaded, 'G')
    expect(nearBottom.action).toEqual({
      type: 'load_stage_page',
      stage: 'Done',
      cursor: 'done-p2',
    })

    // Clicking the inline toggle rect toggles includeDoneInAll back OFF
    const toggleRect = frameOnDesktop.hitMap.doneToggleRect!
    const clickedOff = handleCockpitMouse(
      withDoneLoaded,
      {
        type: 'click',
        button: 'left',
        x: toggleRect.x + 1,
        y: toggleRect.y,
        screenX: toggleRect.x + 1,
        screenY: toggleRect.y,
        width: 120,
        height: 36,
        shift: false,
        alt: false,
        ctrl: false,
      },
      frameOnDesktop.hitMap,
    )
    expect(clickedOff.handled).toBe(true)
    expect(clickedOff.state.includeDoneInAll).toBe(false)
    expect(getVisibleTasks(clickedOff.state).map((t) => t.key)).toEqual(['ENG-261', 'ENG-260'])

    // Pressing 'd' again reuses the already-loaded Done cache without re-fetching page 1
    const toggledBackOn = handleCockpitKey(clickedOff.state, 'd')
    expect(toggledBackOn.state.includeDoneInAll).toBe(true)
    expect(toggledBackOn.action).toEqual({ type: 'none' })

    // 4. Calm empty active state on All with completed tasks available
    const emptyActiveState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-260',
      snapshot: {
        board,
        tasks: [],
        stage_counts: {
          Backlog: 0,
          Ready: 0,
          'In progress': 0,
          'In review': 0,
          Done: 250,
        },
      },
    })
    const emptyFrameMobile = renderCockpitFrame(emptyActiveState, {
      width: 42,
      height: 20,
      color: 'truecolor',
    })
    assertFitsViewport(emptyFrameMobile.lines.join('\n'), 42, 20)
    const emptyPlain = stripAnsi(emptyFrameMobile.lines.join('\n'))
    expect(emptyPlain).toContain('No active tasks.')
    expect(emptyPlain).toContain('[d] Show 250 done tasks')
    expect(emptyFrameMobile.hitMap.emptyDoneToggleRect).toBeDefined()

    // Clicking the empty-state prompt toggles includeDoneInAll ON and triggers Done load
    const emptyRect = emptyFrameMobile.hitMap.emptyDoneToggleRect!
    const clickedEmptyPrompt = handleCockpitMouse(
      emptyActiveState,
      {
        type: 'click',
        button: 'left',
        x: emptyRect.x + 1,
        y: emptyRect.y,
        screenX: emptyRect.x + 1,
        screenY: emptyRect.y,
        width: 42,
        height: 20,
        shift: false,
        alt: false,
        ctrl: false,
      },
      emptyFrameMobile.hitMap,
    )
    expect(clickedEmptyPrompt.handled).toBe(true)
    expect(clickedEmptyPrompt.state.includeDoneInAll).toBe(true)
    expect(clickedEmptyPrompt.action).toEqual({ type: 'load_stage_page', stage: 'Done' })

    // 5. Multiple completed stages in stage_order render separate dividers
    const multiDoneBoard = {
      ...board,
      stage_order: ['Ready', 'Done', 'Cancelled'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        Done: { kind: 'completed', role: null },
        Cancelled: { kind: 'completed', role: null },
      },
    }
    const multiDoneState: CockpitState = {
      ...createInitialCockpitState({
        projectId: 'p-1',
        boardId: 'b-multi',
        snapshot: {
          board: multiDoneBoard,
          tasks: [
            activeTasks[1]!,
            doneTasks[0]!,
            {
              id: 't-can-1',
              key: 'ENG-99',
              title: 'Superseded spike',
              status: 'Cancelled',
              role: null,
              assignee_kind: 'role',
              blockers: [],
              prerequisites: [],
            },
          ],
          stage_counts: { Ready: 1, Done: 10, Cancelled: 3 },
        },
      }),
      includeDoneInAll: true,
    }
    const multiFrame = stripAnsi(
      renderCockpit(multiDoneState, {
        width: 100,
        height: 24,
        color: false,
        interactive: true,
      }),
    )
    expect(multiFrame).toContain('All (14)')
    expect(multiFrame).toContain('Done · 10')
    expect(multiFrame).toContain('Cancelled · 3')
    expect(multiFrame.indexOf('Done · 10')).toBeLessThan(multiFrame.indexOf('Cancelled · 3'))

    // 6. Help overlay documents 'd'
    const helpFrame = stripAnsi(
      renderCockpit(handleCockpitKey(serverState, '?').state, {
        width: 120,
        height: 36,
        color: false,
        interactive: true,
      }),
    )
    expect(helpFrame).toContain('Show/hide done tasks (All)')
  })

  it('disambiguates the a shortcut across Board/Cal vs Workers in Help and prevents mid-key truncation at 42x24 (ENG-276)', () => {
    const state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-276',
      snapshot: sampleSnapshot,
    })

    // Pressing 'a' on Board from All explains the stage switch and how to return / open Workers
    const toStage = handleCockpitKey(state, 'a')
    expect(toStage.state.selectedColumnIndex).toBe(1)
    expect(toStage.state.statusMessage).toContain('press a for All, w for Workers')
    const backToAll = handleCockpitKey(toStage.state, 'a')
    expect(backToAll.state.selectedColumnIndex).toBe(0)
    expect(backToAll.state.statusMessage).toContain('Showing All stages')

    // Wide desktop Help (120x36) disambiguates a (Board/Cal), w, and a (Workers)
    const wideHelp = stripAnsi(
      renderCockpit(
        { ...state, showHelp: true },
        { width: 120, height: 36, color: 'none', interactive: true },
      ),
    )
    assertFitsViewport(wideHelp, 120, 36)
    expect(wideHelp).toContain('a (Board/Cal)')
    expect(wideHelp).toContain('Toggle Workers view')
    expect(wideHelp).toContain('a (Workers)')
    expect(wideHelp).toContain('Take over worker')
    // Centered wide 86-col Help box renders every entry without ellipsis truncation
    for (const row of wideHelp
      .split('\n')
      .filter((line) => line.trimStart().startsWith('│') && line.trimEnd().endsWith('│'))) {
      expect(row).not.toContain('…')
    }

    // Narrow 42x24 Help (top and scrolled bottom) uses compact keys with zero mid-key truncation
    for (const offset of [0, 99]) {
      const narrowHelp = stripAnsi(
        renderCockpit(
          { ...state, showHelp: true, helpScrollOffset: offset },
          { width: 42, height: 24, color: 'none', interactive: true },
        ),
      )
      assertFitsViewport(narrowHelp, 42, 24)
      const boxLines = narrowHelp
        .split('\n')
        .filter((line) => line.startsWith('│') && line.endsWith('│'))
      expect(boxLines.length).toBeGreaterThan(0)
      for (const row of boxLines) {
        expect(row).not.toContain('…')
      }
    }

    const narrowTop = stripAnsi(
      renderCockpit(
        { ...state, showHelp: true, helpScrollOffset: 0 },
        { width: 42, height: 24, color: 'none', interactive: true },
      ),
    )
    expect(narrowTop).toContain('1-4')
    expect(narrowTop).toContain('←→/hl/Tab')
    expect(narrowTop).toContain('a (B/Cal)')

    const narrowBottom = stripAnsi(
      renderCockpit(
        { ...state, showHelp: true, helpScrollOffset: 99 },
        { width: 42, height: 24, color: 'none', interactive: true },
      ),
    )
    expect(narrowBottom).toContain('a (Work)')
    expect(narrowBottom).toContain('f / s / X')
    expect(narrowBottom).toContain('u/G/[/]')
    expect(narrowBottom).toContain('?/Esc/q')
  })

  it('displays lease expiry countdown in Task Detail and expired-lease red warning in Task Detail & Workers (ENG-299)', () => {
    const nowMs = Date.parse('2026-12-23T15:30:00.000Z')
    const activeExpiresAt = '2026-12-23T15:48:00.000Z' // +18m
    const expiredAt = '2026-12-23T15:25:00.000Z' // -5m

    // Direct helper coverage
    expect(getLeaseExpiryInfo(null, nowMs)).toBeNull()
    expect(getLeaseExpiryInfo('not-a-date', nowMs)).toBeNull()
    expect(getLeaseExpiryInfo('2026-12-23T15:30:00.000Z', nowMs)).toMatchObject({
      expired: true,
      relativeText: 'expired just now',
    })
    expect(getLeaseExpiryInfo('2026-12-23T15:30:45.000Z', nowMs)).toMatchObject({
      expired: false,
      relativeText: 'expires in 45s',
    })
    expect(getLeaseExpiryInfo('2026-12-23T17:45:00.000Z', nowMs)).toMatchObject({
      expired: false,
      relativeText: 'expires in 2h 15m',
    })
    expect(getLeaseExpiryInfo('2026-12-25T18:30:00.000Z', nowMs)).toMatchObject({
      expired: false,
      relativeText: 'expires in 2d 3h',
    })
    expect(
      formatTaskLeaseStatus(
        {
          leased: true,
          lease_run: 'ea2a5269-1e72-41bd-aa11-63bd20111757',
          expires_at: activeExpiresAt,
        },
        nowMs,
      ),
    ).toEqual({
      text: 'active (ea2a5269) · expires in 18m',
      tone: 'active',
    })
    expect(
      formatTaskLeaseStatus(
        { leased: true, lease_run: 'ea2a5269-1e72-41bd-aa11-63bd20111757', expires_at: expiredAt },
        nowMs,
      ),
    ).toEqual({
      text: 'expired 5m ago (ea2a5269)',
      tone: 'expired',
    })
    expect(
      formatWorkerStateBadge({ state: 'working', host: 'headless' }, false, { leaseExpired: true }),
    ).toEqual({
      label: 'Lease expired',
      kind: 'expired',
    })
    expect(
      formatWorkerStateBadge({ state: 'working', host: 'headless' }, true, { leaseExpired: true }),
    ).toEqual({
      label: 'Lease exp.',
      kind: 'expired',
    })

    const leaseSnapshot: BoardSnapshot = {
      ...sampleSnapshot,
      tasks: [
        {
          id: 't-active-lease',
          key: 'ENG-101',
          title: 'Active leased task',
          status: 'In progress',
          role: 'developer',
          leased: true,
          lease_run: 'ea2a5269-1e72-41bd-aa11-63bd20111757',
          expires_at: activeExpiresAt,
          claimable: false,
          blockers: [],
          prerequisites: [],
        },
        {
          id: 't-expired-lease',
          key: 'ENG-102',
          title: 'Expired leased task',
          status: 'In progress',
          role: 'developer',
          leased: true,
          lease_run: 'deadbeef-1e72-41bd-aa11-63bd20111757',
          expires_at: expiredAt,
          claimable: false,
          blockers: [],
          prerequisites: [],
        },
      ],
    }

    // 1. Task Detail shows active countdown
    const activeDetailState: CockpitState = {
      ...createInitialCockpitState({
        projectId: 'p-1',
        boardId: 'b-1',
        snapshot: leaseSnapshot,
      }),
      showDetail: true,
      selectedTaskIndex: 0,
    }
    const activeDetailPlain = stripAnsi(
      renderCockpit(activeDetailState, {
        width: 140,
        height: 28,
        color: 'none',
        interactive: true,
        nowMs,
      }),
    )
    expect(activeDetailPlain).toContain('Lease: active (ea2a5269) · expires in 18m')

    // 2. Task Detail shows expired lease in red/coral error styling
    const expiredDetailState: CockpitState = {
      ...activeDetailState,
      selectedTaskIndex: 1,
    }
    const expiredDetailColored = renderCockpit(expiredDetailState, {
      width: 140,
      height: 28,
      color: 'truecolor',
      interactive: true,
      nowMs,
    })
    expect(stripAnsi(expiredDetailColored)).toContain('Lease: expired 5m ago (deadbeef)')
    // TrueColor bold coral (#f87171 -> 248;113;113)
    expect(expiredDetailColored).toContain('\u001b[1;38;2;248;113;113mexpired 5m ago (deadbeef)')

    // 3. Workers tab cross-checks running worker task expires_at and renders expired warning in red/coral
    const workersState: CockpitState = {
      ...createInitialCockpitState({
        projectId: 'p-1',
        boardId: 'b-1',
        snapshot: leaseSnapshot,
        initialView: 'workers',
      }),
      workers: [
        {
          taskId: 't-active-lease',
          taskKey: 'ENG-101',
          role: 'developer',
          agent: 'claude-code',
          runId: 'ea2a5269',
          worktreePath: '/tmp/wt/ENG-101',
          state: 'working',
          host: 'headless',
          target: 'pid:1001',
          startedAt: nowMs - 60_000,
        },
        {
          taskId: 't-expired-lease',
          taskKey: 'ENG-102',
          role: 'developer',
          agent: 'claude-code',
          runId: 'deadbeef',
          worktreePath: '/tmp/wt/ENG-102',
          state: 'working',
          host: 'headless',
          target: 'pid:1002',
          startedAt: nowMs - 3600_000,
        },
      ],
    }

    for (const [w, h] of [
      [60, 20],
      [90, 28],
      [140, 40],
    ] as const) {
      const colored = renderCockpit(workersState, {
        width: w,
        height: h,
        color: 'truecolor',
        interactive: true,
        nowMs,
      })
      const plain = stripAnsi(colored)
      assertFitsViewport(plain, w, h)
      expect(plain).toContain('[Running]')
      if (w < 64) {
        expect(plain).toContain('[Lease exp.]')
        expect(colored).toContain('\u001b[1;38;2;248;113;113m[Lease exp.]')
      } else {
        expect(plain).toContain('[Lease expired]')
        expect(colored).toContain('\u001b[1;38;2;248;113;113m[Lease expired]')
      }
      if (w >= 84) {
        expect(plain).toContain('expired 5m ago')
      }
    }
  })

  it('coalesces repeated activity warnings with ×N count and expands truncated entries via keyboard & mouse (ENG-299)', () => {
    let state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
      initialView: 'workers',
    })

    const mcpWarning =
      'No Supersonic MCP config detected for Claude Code. Run "supersonic agent setup claude-code" to configure Remote HTTP /mcp.'
    state = appendRunnerActivity(state, 'Launched ENG-1 (claude-code)', 'success', '10:00:01')
    state = appendRunnerActivity(state, mcpWarning, 'warn', '10:00:02')
    state = appendRunnerActivity(state, 'Launched ENG-2 (claude-code)', 'success', '10:01:01')
    state = appendRunnerActivity(state, mcpWarning, 'warn', '10:01:02')
    state = appendRunnerActivity(state, 'Launched ENG-3 (claude-code)', 'success', '10:02:01')
    state = appendRunnerActivity(state, mcpWarning, 'warn', '10:02:02')

    // Interleaved repeated warning is coalesced into a single entry with count = 3
    expect(state.runnerActivity).toHaveLength(4)
    const coalesced = state.runnerActivity.find((e) => e.message === mcpWarning)
    expect(coalesced?.count).toBe(3)
    expect(coalesced?.timestamp).toBe('10:02:02')

    // Collapsed view at narrow/medium width preserves ×3 count badge even when text is truncated
    const collapsedFrame = renderCockpitFrame(state, {
      width: 60,
      height: 20,
      color: 'none',
      interactive: true,
    })
    const collapsedPlain = collapsedFrame.lines.join('\n')
    assertFitsViewport(collapsedPlain, 60, 20)
    expect(collapsedPlain).toContain('×3')
    expect(collapsedPlain).not.toContain('configure Remote HTTP /mcp.')

    // Press 'e' to expand the bottom-most activity entry, then 'K' to step up to the long warning entry
    const afterE = handleCockpitKey(state, 'e', { width: 60 })
    expect(afterE.state.expandedActivityIndex).toBe(3)
    const afterK1 = handleCockpitKey(afterE.state, 'K', { width: 60 })
    const afterK2 = handleCockpitKey(afterK1.state, 'K', { width: 60 })
    expect(afterK2.state.expandedActivityIndex).toBe(1)

    for (const [w, h] of [
      [60, 20],
      [90, 28],
      [140, 40],
    ] as const) {
      const expandedPlain = stripAnsi(
        renderCockpit(afterK2.state, {
          width: w,
          height: h,
          color: 'none',
          interactive: true,
        }),
      )
      assertFitsViewport(expandedPlain, w, h)
      // Full unwrapped text is visible across wrapped lines when expanded!
      const normalized = expandedPlain.replace(/\s+/g, ' ')
      expect(normalized).toContain('supersonic agent setup claude-code')
      expect(normalized).toContain('to configure Remote HTTP /mcp.')
      expect(normalized).toContain('×3')
    }

    // Esc collapses the expanded entry
    const afterEsc = handleCockpitKey(afterK2.state, '\u001b', { width: 60 })
    expect(afterEsc.state.expandedActivityIndex).toBeNull()

    // Mouse click on the warning row in workers_log pane expands it, and clicking again collapses it
    const logPane = collapsedFrame.hitMap.panes.find((p) => p.kind === 'workers_log')
    const warningRow = logPane?.rows?.find((r) => r.index === 1)
    expect(warningRow).toBeDefined()
    const afterClick = handleCockpitMouse(
      state,
      makeTestClickEvent(logPane!.rect.x + 2, warningRow!.y),
      collapsedFrame.hitMap,
    )
    expect(afterClick.handled).toBe(true)
    expect(afterClick.state.expandedActivityIndex).toBe(1)

    const afterSecondClick = handleCockpitMouse(
      afterClick.state,
      makeTestClickEvent(logPane!.rect.x + 2, warningRow!.y),
      collapsedFrame.hitMap,
    )
    expect(afterSecondClick.handled).toBe(true)
    expect(afterSecondClick.state.expandedActivityIndex).toBeNull()
  })

  it('renders Recently finished workers with status badges and supports Enter/l log viewing across 60/90/140 cols & NO_COLOR (ENG-298)', () => {
    const base = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
      initialView: 'workers',
    })

    const recentCompleted: CockpitWorkerItem = {
      taskId: 't-done',
      taskKey: 'ENG-298',
      role: 'developer',
      agent: 'claude-code',
      runId: 'run-done-1',
      worktreePath: '/tmp/wt/ENG-298',
      state: 'done',
      host: 'headless',
      target: '/tmp/repo/.supersonic/runs/ENG-298-run-done-1.log',
      logPath: '/tmp/repo/.supersonic/runs/ENG-298-run-done-1.log',
      exitCode: 0,
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_060_000,
      launchMode: 'manual',
      runStatus: 'completed',
      summary: 'Finished (In review)',
    }

    const recentAttention: CockpitWorkerItem = {
      taskId: 't-attn',
      taskKey: 'ENG-299',
      role: 'developer',
      agent: 'codex',
      runId: 'run-attn-1',
      worktreePath: '/tmp/wt/ENG-299',
      state: 'error',
      host: 'headless',
      target: '/tmp/repo/.supersonic/runs/ENG-299-run-attn-1.log',
      logPath: '/tmp/repo/.supersonic/runs/ENG-299-run-attn-1.log',
      exitCode: 0,
      startedAt: 1_700_000_070_000,
      endedAt: 1_700_000_080_000,
      launchMode: 'manual',
      runStatus: 'needs_attention',
      attentionReason: 'Exited 0 without claiming (still in Ready)',
      summary: 'Exited 0 without claiming (still in Ready)',
    }

    expect(formatWorkerStateBadge(recentCompleted)).toEqual({
      label: 'Completed',
      kind: 'exited',
    })
    expect(formatWorkerStateBadge(recentAttention)).toEqual({
      label: 'Needs attention',
      kind: 'attention',
    })
    expect(formatWorkerStateBadge({ ...recentAttention, runStatus: 'stopped' })).toEqual({
      label: 'Stopped',
      kind: 'exited',
    })
    expect(formatWorkerStateBadge({ ...recentAttention, runStatus: 'failed' })).toEqual({
      label: 'Failed',
      kind: 'attention',
    })

    const state: CockpitState = {
      ...base,
      workers: [],
      recentWorkers: [recentAttention, recentCompleted],
      selectedWorkerIndex: 0,
    }

    for (const width of [60, 90, 140] as const) {
      const rendered = renderCockpit(state, {
        width,
        height: 24,
        color: width === 60 ? 'none' : 'truecolor',
        interactive: true,
      })
      assertFitsViewport(rendered, width, 24)
      const plain = stripAnsi(rendered)
      expect(plain).toContain('Recently finished')
      expect(plain).toContain('ENG-299')
      expect(plain).toContain('ENG-298')
      if (width >= 90) {
        expect(plain).toContain('[Needs attention]')
        expect(plain).toContain('[Completed]')
      }
    }

    // Enter on a Recently finished row opens its log directly
    const onEnter = handleCockpitKey(state, '\r')
    expect(onEnter.action).toEqual({ type: 'focus_worker', worker: recentAttention })

    // Navigate down to second recent row and press `l` to open log
    const moved = handleCockpitKey(state, 'j')
    expect(moved.state.selectedWorkerIndex).toBe(1)
    const onL = handleCockpitKey(moved.state, 'l')
    expect(onL.action).toEqual({ type: 'focus_worker', worker: recentCompleted })

    // `s` on a finished worker reports that it has already finished
    const onStop = handleCockpitKey(moved.state, 's')
    expect(onStop.action).toEqual({ type: 'none' })
    expect(onStop.state.statusMessage).toContain('already finished')
  })

  it('adds vertical section spacing, caps Recently finished, aligns f log hints, and fixes narrow truncation & hit-maps across 46x28, 50x30, 80x28, and 120x34 (ENG-316)', () => {
    const base = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
      initialView: 'workers',
    })

    const recentWorkers: CockpitWorkerItem[] = [
      // Consecutive duplicates for ENG-314 (developer) collapse into a single ×4 entry
      makeRecentWorkerFixture('ENG-314', 'developer', 'r-314-4', 1_700_000_400_000),
      makeRecentWorkerFixture('ENG-314', 'developer', 'r-314-3', 1_700_000_390_000),
      makeRecentWorkerFixture('ENG-314', 'developer', 'r-314-2', 1_700_000_380_000),
      makeRecentWorkerFixture('ENG-314', 'developer', 'r-314-1', 1_700_000_370_000),
      // Distinct roles for ENG-313 stay separate while consecutive identical runs collapse
      makeRecentWorkerFixture(
        'ENG-313',
        'reviewer',
        'r-313-3',
        1_700_000_360_000,
        'Finished (Done)',
      ),
      makeRecentWorkerFixture(
        'ENG-313',
        'reviewer',
        'r-313-2',
        1_700_000_350_000,
        'Finished (Done)',
      ),
      makeRecentWorkerFixture(
        'ENG-313',
        'developer',
        'r-313-1',
        1_700_000_340_000,
        'Finished (In review)',
      ),
      // 10 more distinct finished items to ensure overflow & strict cap
      ...Array.from({ length: 10 }, (_, idx) =>
        makeRecentWorkerFixture(
          `ENG-${String(300 + idx)}`,
          idx % 2 === 0 ? 'developer' : 'reviewer',
          `r-300-${String(idx)}`,
          1_700_000_300_000 - idx * 10_000,
          'Finished (Done)',
        ),
      ),
    ]

    // Verify collapseRecentWorkers deduplicates consecutive identical entries while keeping distinct roles
    const collapsed = collapseRecentWorkers(recentWorkers)
    expect(collapsed).toHaveLength(13)
    expect(collapsed[0]).toMatchObject({ repeatCount: 4 })
    expect(collapsed[0]!.worker.runId).toBe('r-314-4')
    expect(collapsed[1]).toMatchObject({ repeatCount: 2 })
    expect(collapsed[1]!.worker.role).toBe('reviewer')
    expect(collapsed[2]).toMatchObject({ repeatCount: 1 })
    expect(collapsed[2]!.worker.taskKey).toBe('ENG-313')
    expect(collapsed[2]!.worker.role).toBe('developer')

    let state: CockpitState = {
      ...base,
      runnerEnabled: true,
      runnerConfigured: true,
      roleSlots: [
        { role: 'developer', agent: 'claude-code', active: 1, max: 1 },
        { role: 'reviewer', agent: 'codex', active: 0, max: 1 },
      ],
      workers: [
        {
          taskId: 't-316',
          taskKey: 'ENG-316',
          role: 'developer',
          agent: 'claude-code',
          runId: 'run-316',
          worktreePath: '/repo/.supersonic/worktrees/ENG-316',
          state: 'working',
          host: 'headless',
          target: '/repo/.supersonic/runs/ENG-316-run-316.log',
          logPath: '/repo/.supersonic/runs/ENG-316-run-316.log',
          startedAt: 1_700_000_500_000,
        },
      ],
      pausedRoles: [
        {
          role: 'reviewer',
          taskId: 't-312',
          taskKey: 'ENG-312',
          runId: 'run-312',
          worktreePath: '/repo/.supersonic/worktrees/ENG-312',
          reason: 'crash_without_handoff',
          exitCode: 1,
        },
      ],
      recentWorkers,
      selectedWorkerIndex: 0,
    }

    state = appendRunnerActivity(
      state,
      'Removed clean worktree for ENG-313 after handoff.',
      'success',
      '10:05:40',
    )
    state = appendRunnerActivity(
      state,
      'Removed clean worktree for ENG-314 after handoff.',
      'success',
      '10:07:45',
    )
    state = appendRunnerActivity(
      state,
      'Finished reconciling remote worktree state for ENG-319 after retry.',
      'info',
      '10:08:12',
    )

    for (const [w, h, color] of [
      [46, 28, 'truecolor'],
      [46, 28, 'none'],
      [50, 30, 'truecolor'],
      [80, 28, 'truecolor'],
      [120, 34, 'truecolor'],
    ] as const) {
      const frame = renderCockpitFrame(state, { width: w, height: h, color })
      const plainLines = assertFitsViewport(frame.lines.join('\n'), w, h).map(stripAnsi)
      const plain = plainLines.join('\n')

      // Consistent `f log` hint (never legacy `Enter/l log`)
      expect(plain).not.toContain('Enter/l log')

      const activeRuleIdx = plainLines.findIndex((line) => line.includes('Active Workers'))
      const pausedRuleIdx = plainLines.findIndex((line) => line.includes('Paused Roles'))
      const recentRuleIdx = plainLines.findIndex((line) => line.includes('Recently finished'))
      const logRuleIdx = plainLines.findIndex((line) => line.includes('Activity Log'))

      expect(activeRuleIdx).toBeGreaterThan(0)
      expect(pausedRuleIdx).toBeGreaterThan(activeRuleIdx)
      expect(recentRuleIdx).toBeGreaterThan(pausedRuleIdx)
      expect(logRuleIdx).toBeGreaterThan(0)

      // 1. Blank spacer rows exist above each section divider
      expect(plainLines[activeRuleIdx - 1]!.trim()).toBe('')
      if (w < 110) {
        expect(plainLines[pausedRuleIdx - 1]!.trim()).toBe('')
        expect(plainLines[recentRuleIdx - 1]!.trim()).toBe('')
        expect(plainLines[logRuleIdx - 1]!.trim()).toBe('')
      } else {
        // Wide mode: left column cell before Paused Roles / Recently finished is blank while │ stays aligned
        const topJunctionCol = plainLines[activeRuleIdx]!.indexOf('┬')
        expect(topJunctionCol).toBeGreaterThan(0)
        expect(plainLines[pausedRuleIdx - 1]!.slice(0, topJunctionCol - 1).trim()).toBe('')
        expect(plainLines[recentRuleIdx - 1]!.slice(0, topJunctionCol - 1).trim()).toBe('')
        expect(plainLines[pausedRuleIdx]!.indexOf('┤')).toBe(topJunctionCol)
        expect(plainLines[recentRuleIdx]!.indexOf('┤')).toBe(topJunctionCol)
      }

      // 2. Section rule headers keep `f log` and visible trailing rules on narrow widths (< 52)
      expect(plainLines[activeRuleIdx]).toContain('f log')
      expect(plainLines[recentRuleIdx]).toContain('f log')
      if (w < 52) {
        expect(plainLines[activeRuleIdx]!.endsWith('──')).toBe(true)
        expect(plainLines[recentRuleIdx]!.endsWith('──')).toBe(true)
        expect(plainLines[pausedRuleIdx]!.endsWith('──')).toBe(true)
        expect(plainLines[logRuleIdx]!.endsWith('──')).toBe(true)
      }

      // 3. Hit-map pane rects and workerRows / activity log row y offsets match rendered lines exactly
      const listPane = frame.hitMap.panes.find((p) => p.kind === 'workers_list')
      const logPane = frame.hitMap.panes.find((p) => p.kind === 'workers_log')
      expect(listPane).toBeDefined()
      expect(logPane).toBeDefined()
      expect(listPane!.rect.y).toBe(activeRuleIdx)
      expect(logPane!.rect.y).toBe(logRuleIdx)

      const workerRows = listPane!.workerRows ?? []
      const activeHit = workerRows.find((r) => r.kind === 'worker')
      const pausedHit = workerRows.find((r) => r.kind === 'paused')
      const recentHits = workerRows.filter((r) => r.kind === 'recent')

      expect(activeHit).toBeDefined()
      expect(plainLines[activeHit!.y]).toContain('ENG-316')
      expect(pausedHit).toBeDefined()
      expect(plainLines[pausedHit!.y]).toContain('ENG-312')
      expect(pausedHit!.resumeRect?.y).toBe(pausedHit!.y)

      // Strict narrow/medium Recently finished cap with scroll indicator
      if (w < 64) {
        expect(recentHits.length).toBeLessThanOrEqual(3)
        expect(recentHits.length).toBeGreaterThan(0)
        expect(plainLines[recentRuleIdx]).toContain('▼')
      } else if (w < 110) {
        expect(recentHits.length).toBeLessThanOrEqual(4)
        expect(recentHits.length).toBeGreaterThan(0)
        expect(plainLines[recentRuleIdx]).toContain('▼')
      }

      for (const hit of recentHits) {
        const expectedWorker =
          collapsed[hit.index - state.workers.length - state.pausedRoles.length]
        expect(expectedWorker).toBeDefined()
        expect(plainLines[hit.y]).toContain(expectedWorker!.worker.taskKey)
        // Selected & unselected rows keep aligned 2-col marker prefix (dot/check at col 2)
        const lineText = plainLines[hit.y]!
        expect(lineText.slice(0, 2)).toMatch(/^(▸ |> |  )$/)
      }

      // Blank spacer rows are not registered as clickable worker or log rows
      if (w < 110) {
        expect(workerRows.some((r) => r.y === pausedRuleIdx - 1)).toBe(false)
        expect(workerRows.some((r) => r.y === recentRuleIdx - 1)).toBe(false)
        expect(logPane!.rows?.some((r) => r.y === logRuleIdx - 1)).toBe(false)

        // Mouse click on blank spacer is unhandled; click on recent row selects it; click on [u] resume resumes
        const spacerClick = handleCockpitMouse(
          state,
          makeTestClickEvent(2, recentRuleIdx - 1),
          frame.hitMap,
        )
        expect(spacerClick.handled).toBe(false)

        const firstRecentHit = recentHits[0]!
        const recentClick = handleCockpitMouse(
          state,
          makeTestClickEvent(2, firstRecentHit.y),
          frame.hitMap,
        )
        expect(recentClick.handled).toBe(true)
        expect(recentClick.state.selectedWorkerIndex).toBe(firstRecentHit.index)

        const resumeClick = handleCockpitMouse(
          state,
          makeTestClickEvent(pausedHit!.resumeRect!.x + 1, pausedHit!.resumeRect!.y),
          frame.hitMap,
        )
        expect(resumeClick.handled).toBe(true)
        expect(resumeClick.action).toEqual({ type: 'resume_role', role: 'reviewer' })
      }

      // Activity log hit rows match rendered log lines
      expect(logPane!.rows).toBeDefined()
      expect(logPane!.rows!.length).toBeGreaterThan(0)
      for (const logRow of logPane!.rows!) {
        expect(logRow.y).toBeGreaterThan(logRuleIdx)
        expect(plainLines[logRow.y]!.trim().length).toBeGreaterThan(0)
      }

      // 4. Narrow-width truncation fixes (< 64 cols): no `.supersonic...` on active/recent rows and visible ticket keys in Activity Log
      if (w < 64) {
        expect(plainLines[activeHit!.y]).not.toContain('.supersonic')
        expect(plainLines[activeHit!.y]).toContain('developer')
        for (const hit of recentHits) {
          expect(plainLines[hit.y]).not.toContain('.supersonic')
        }
        const renderedLogBlock = logPane!.rows!.map((r) => plainLines[r.y]!).join('\n')
        expect(renderedLogBlock).toContain('ENG-313')
        expect(renderedLogBlock).toContain('ENG-314')
        expect(renderedLogBlock).toContain('ENG-319')
        expect(renderedLogBlock).not.toContain('ENG-31…')
      }
    }

    // Verify zero paused roles + 1 active worker + 13 collapsed finished items STILL caps Recently finished on narrow phone
    const noPausedState: CockpitState = { ...state, pausedRoles: [] }
    for (const [w, h, cap] of [
      [46, 28, 3],
      [50, 30, 3],
      [80, 28, 4],
    ] as const) {
      const frame = renderCockpitFrame(noPausedState, { width: w, height: h, color: 'truecolor' })
      assertFitsViewport(frame.lines.join('\n'), w, h)
      const listPane = frame.hitMap.panes.find((p) => p.kind === 'workers_list')!
      const recentHits = (listPane.workerRows ?? []).filter((r) => r.kind === 'recent')
      expect(recentHits).toHaveLength(cap)
    }

    // Verify scrolling down into Recently finished updates ▲/▼ window and `f` opens the collapsed latest run's log
    const scrolledDownState: CockpitState = {
      ...noPausedState,
      selectedWorkerIndex: 1 + 4, // 5th collapsed recent entry (ENG-301)
    }
    const scrolledFrame = renderCockpitFrame(scrolledDownState, {
      width: 46,
      height: 28,
      color: 'none',
    })
    const scrolledPlain = assertFitsViewport(scrolledFrame.lines.join('\n'), 46, 28).join('\n')
    expect(scrolledPlain).toContain('▲▼')
    expect(scrolledPlain).toContain('ENG-301')
    const onF = handleCockpitKey(scrolledDownState, 'f')
    expect(onF.action).toEqual({
      type: 'focus_worker',
      worker: collapsed[4]!.worker,
    })

    // Verify expanding a compact narrow Activity Log entry still shows the full original message
    const expanded = handleCockpitKey(state, 'e', { width: 46 })
    const expandedPlain = stripAnsi(
      renderCockpit(expanded.state, { width: 46, height: 28, color: 'none', interactive: true }),
    ).replace(/\s+/g, ' ')
    expect(expandedPlain).toContain(
      'Finished reconciling remote worktree state for ENG-319 after retry.',
    )
  })

  it('supports multi-board switcher (b + board pill click), single-board progressive restraint, and wide/narrow rendering (ENG-318)', () => {
    const multiBoards = [
      {
        id: 'b-1',
        key: 'ENG',
        name: 'Engineering',
        activeCount: 4,
        claimableCount: 2,
        runnerWatched: true,
      },
      {
        id: 'b-2',
        key: 'CNT',
        name: 'Content',
        activeCount: 3,
        claimableCount: 1,
        runnerWatched: true,
      },
      {
        id: 'b-3',
        key: 'OPS',
        name: 'Operations',
        activeCount: 1,
        claimableCount: 0,
        runnerWatched: false,
      },
    ]
    // Single-board progressive restraint: no chevron, no boardPillRect, no 'b boards' hint, pressing b stays clean
    const singleState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      boards: [multiBoards[0]!],
      snapshot: sampleSnapshot,
    })
    const singleFrame = renderCockpitFrame(singleState, {
      width: 120,
      height: 28,
      color: 'truecolor',
    })
    expect(singleFrame.hitMap.boardPillRect).toBeUndefined()
    const singlePlain = singleFrame.lines.map(stripAnsi).join('\n')
    expect(singlePlain).not.toContain('ENG ▾')
    expect(singlePlain).not.toContain('b boards')
    const singleB = handleCockpitKey(singleState, 'b')
    expect(singleB.state.boardSwitcher).toBeNull()
    expect(singleB.state.statusMessage).toContain('Only one active board')

    // Multi-board: masthead renders clickable board pill (`▾`), hints show `b boards`
    const multiState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      boards: multiBoards,
      snapshot: sampleSnapshot,
    })
    const wideFrame = renderCockpitFrame(multiState, { width: 120, height: 28, color: 'truecolor' })
    expect(wideFrame.hitMap.boardPillRect).toBeDefined()
    const widePlain = wideFrame.lines.map(stripAnsi).join('\n')
    expect(widePlain).toContain('ENG ▾')
    expect(widePlain).toContain('b boards')

    // Clicking board pill opens board switcher and requests summary refresh
    const pillRect = wideFrame.hitMap.boardPillRect!
    const openedViaClick = handleCockpitMouse(
      multiState,
      makeBoardSwitcherClick(pillRect.x + 1, pillRect.y, 120, 28),
      wideFrame.hitMap,
    )
    expect(openedViaClick.handled).toBe(true)
    expect(openedViaClick.state.boardSwitcher).toEqual({ selectedIndex: 0, scrollOffset: 0 })
    expect(openedViaClick.action).toEqual({ type: 'refresh_board_summaries' })

    // Keyboard navigation inside switcher: j -> CNT -> Enter emits switch_board('b-2')
    const movedDown = handleCockpitKey(openedViaClick.state, 'j')
    expect(movedDown.state.boardSwitcher?.selectedIndex).toBe(1)
    const confirmed = handleCockpitKey(movedDown.state, '\r')
    expect(confirmed.state.boardSwitcher).toBeNull()
    expect(confirmed.action).toEqual({ type: 'switch_board', boardId: 'b-2' })

    // Render switcher at wide (140x36), medium (90x28), narrow (60x22), phone (42x24), and NO_COLOR
    for (const [w, h, color] of [
      [140, 36, 'truecolor'],
      [90, 28, 'truecolor'],
      [60, 22, 'truecolor'],
      [42, 24, 'none'],
    ] as const) {
      const swFrame = renderCockpitFrame(openedViaClick.state, { width: w, height: h, color })
      assertFitsViewport(swFrame.lines.join('\n'), w, h)
      const swPlain = swFrame.lines.map(stripAnsi).join('\n')
      expect(swPlain).toContain('Switch Board')
      expect(swPlain).toContain('ENG')
      expect(swPlain).toContain('CNT')
      expect(swPlain).toContain('OPS')
      if (color === 'truecolor') {
        expect(swPlain).toContain('●')
        expect(swPlain).toContain('○')
      }
      expect(swFrame.hitMap.boardSwitcherRows?.length).toBe(3)
    }

    // Clicking OPS row inside switcher immediately emits switch_board('b-3')
    const swFrame90 = renderCockpitFrame(openedViaClick.state, {
      width: 90,
      height: 28,
      color: 'none',
    })
    const opsRow = swFrame90.hitMap.boardSwitcherRows![2]!
    const clickedOps = handleCockpitMouse(
      openedViaClick.state,
      makeBoardSwitcherClick(swFrame90.hitMap.boardSwitcherBox!.x + 4, opsRow.y, 90, 28),
      swFrame90.hitMap,
    )
    expect(clickedOps.handled).toBe(true)
    expect(clickedOps.action).toEqual({ type: 'switch_board', boardId: 'b-3' })
  })

  it('renders unified multi-board 4 Workers fleet with global cap, board prefixes, board filter (b & mouse), and targeted (board, role) resume (ENG-318)', () => {
    const multiBoards = [
      { id: 'b-eng', key: 'ENG', name: 'Engineering', runnerWatched: true },
      { id: 'b-cnt', key: 'CNT', name: 'Content', runnerWatched: true },
    ]
    let state: CockpitState = {
      ...createInitialCockpitState({
        projectId: 'p-1',
        boardId: 'b-eng',
        boards: multiBoards,
        snapshot: sampleSnapshot,
        initialView: 'workers',
        runnerConfigured: true,
        globalMaxConcurrency: 3,
      }),
      runnerEnabled: true,
      roleSlots: [
        { boardId: 'b-eng', boardKey: 'ENG', role: 'developer', agent: 'codex', active: 1, max: 2 },
        {
          boardId: 'b-cnt',
          boardKey: 'CNT',
          role: 'developer',
          agent: 'claude-code',
          active: 1,
          max: 1,
        },
      ],
      workers: [
        {
          taskId: 't-eng-1',
          taskKey: 'ENG-10',
          boardId: 'b-eng',
          boardKey: 'ENG',
          role: 'developer',
          agent: 'codex',
          runId: 'run-e1',
          worktreePath: '/repo/.supersonic/worktrees/ENG-10',
          state: 'working',
          host: 'headless',
          target: '/repo/.supersonic/runs/ENG-10.log',
          startedAt: Date.now() - 5_000,
        },
        {
          taskId: 't-cnt-1',
          taskKey: 'CNT-20',
          boardId: 'b-cnt',
          boardKey: 'CNT',
          role: 'developer',
          agent: 'claude-code',
          runId: 'run-c1',
          worktreePath: '/repo/.supersonic/worktrees/CNT-20',
          state: 'working',
          host: 'headless',
          target: '/repo/.supersonic/runs/CNT-20.log',
          startedAt: Date.now() - 3_000,
        },
      ],
      pausedRoles: [
        {
          boardId: 'b-eng',
          boardKey: 'ENG',
          role: 'developer',
          taskId: 't-eng-2',
          taskKey: 'ENG-11',
          runId: 'run-e2',
          worktreePath: '/repo/.supersonic/worktrees/ENG-11',
          reason: 'blocked',
        },
        {
          boardId: 'b-cnt',
          boardKey: 'CNT',
          role: 'developer',
          taskId: 't-cnt-2',
          taskKey: 'CNT-21',
          runId: 'run-c2',
          worktreePath: '/repo/.supersonic/worktrees/CNT-21',
          reason: 'crash_without_handoff',
          exitCode: 1,
        },
      ],
    }
    state = appendRunnerActivity(state, 'Claimed task for developer', 'success', '12:00:01', {
      boardId: 'b-eng',
      boardKey: 'ENG',
    })
    state = appendRunnerActivity(state, 'Claimed draft for writer', 'success', '12:00:02', {
      boardId: 'b-cnt',
      boardKey: 'CNT',
    })

    // Wide & narrow frames fit cleanly and display global cap, board prefixes, and board filter strip
    const wideFrame = renderCockpitFrame(state, { width: 140, height: 34, color: 'truecolor' })
    assertFitsViewport(wideFrame.lines.join('\n'), 140, 34)
    const widePlain = wideFrame.lines.map(stripAnsi).join('\n')
    expect(widePlain).toContain('2/3 global')
    expect(widePlain).toContain('ENG · developer 1/2')
    expect(widePlain).toContain('CNT · developer 1/1')
    expect(widePlain).toContain('Boards:')
    expect(widePlain).toContain('ENG · Claimed task for developer')
    expect(widePlain).toContain('CNT · Claimed draft for writer')
    expect(wideFrame.hitMap.workersBoardFilterTabs?.length).toBe(3) // All, ENG, CNT

    const narrowFrame = renderCockpitFrame(state, { width: 46, height: 28, color: 'none' })
    assertFitsViewport(narrowFrame.lines.join('\n'), 46, 28)

    // Filter to CNT via pressing 'b' twice (All -> ENG -> CNT)
    const engFiltered = handleCockpitKey(state, 'b').state
    expect(engFiltered.workersBoardFilter).toBe('b-eng')
    const cntFiltered = handleCockpitKey(engFiltered, 'b').state
    expect(cntFiltered.workersBoardFilter).toBe('b-cnt')

    const cntFrame = renderCockpitFrame(cntFiltered, { width: 140, height: 34, color: 'none' })
    const cntPlain = cntFrame.lines.map(stripAnsi).join('\n')
    expect(cntPlain).toContain('CNT-20')
    expect(cntPlain).toContain('CNT · developer')
    expect(cntPlain).not.toContain('ENG-10')
    expect(cntPlain).not.toContain('ENG-11')

    // Pressing 'u' while filtered to CNT resumes ONLY (b-cnt, developer)
    const resumeCnt = handleCockpitKey(cntFiltered, 'u')
    expect(resumeCnt.action).toEqual({
      type: 'resume_role',
      role: 'developer',
      boardId: 'b-cnt',
      boardKey: 'CNT',
    })

    // Clicking the 'All' filter pill resets workersBoardFilter to null
    const allPill = cntFrame.hitMap.workersBoardFilterTabs![0]!
    const resetAll = handleCockpitMouse(
      cntFiltered,
      {
        type: 'click',
        button: 'left',
        x: allPill.rect.x + 1,
        y: allPill.rect.y,
        screenX: allPill.rect.x + 1,
        screenY: allPill.rect.y,
        width: 140,
        height: 34,
        shift: false,
        alt: false,
        ctrl: false,
      },
      cntFrame.hitMap,
    )
    expect(resetAll.handled).toBe(true)
    expect(resetAll.state.workersBoardFilter).toBeNull()
  })

  it('windows the 4 Workers board filter strip around the active pill on 42–52 col terminals with many watched boards', () => {
    const manyBoards = [
      { id: 'b-eng', key: 'ENG', name: 'Engineering', runnerWatched: true },
      { id: 'b-cnt', key: 'CNT', name: 'Content', runnerWatched: true },
      { id: 'b-ops', key: 'OPS', name: 'Operations', runnerWatched: true },
      { id: 'b-mkt', key: 'MKT', name: 'Marketing', runnerWatched: true },
      { id: 'b-sec', key: 'SEC', name: 'Security', runnerWatched: true },
      { id: 'b-inf', key: 'INF', name: 'Infrastructure', runnerWatched: true },
      { id: 'b-dat', key: 'DAT', name: 'Data', runnerWatched: true },
      { id: 'b-mob', key: 'MOB', name: 'Mobile', runnerWatched: true },
    ]

    let state: CockpitState = {
      ...createInitialCockpitState({
        projectId: 'p-1',
        boardId: 'b-eng',
        boards: manyBoards,
        snapshot: sampleSnapshot,
        initialView: 'workers',
        runnerConfigured: true,
        globalMaxConcurrency: 6,
      }),
      runnerEnabled: true,
      roleSlots: manyBoards.map((b) => ({
        boardId: b.id,
        boardKey: b.key,
        role: 'developer',
        agent: 'codex',
        active: b.id === 'b-mob' ? 1 : 0,
        max: 1,
      })),
      workers: [
        {
          taskId: 't-mob-1',
          taskKey: 'MOB-9',
          boardId: 'b-mob',
          boardKey: 'MOB',
          role: 'developer',
          agent: 'codex',
          state: 'working',
          startedAt: 1_700_000_000_000,
          target: '/repo/.supersonic/worktrees/MOB-9',
          worktreePath: '/repo/.supersonic/worktrees/MOB-9',
          host: 'headless',
          runId: 'run-mob-1',
        },
      ],
    }

    for (const width of [42, 46, 52]) {
      // Cycle 'b' across every single board all the way to the last board ('MOB')
      let cursor = state
      for (const board of manyBoards) {
        cursor = handleCockpitKey(cursor, 'b').state
        expect(cursor.workersBoardFilter).toBe(board.id)

        const plainFrame = renderCockpitFrame(cursor, { width, height: 24, color: 'none' })
        assertFitsViewport(plainFrame.lines.join('\n'), width, 24)
        const filterLinePlain =
          plainFrame.lines.map(stripAnsi).find((line) => line.startsWith('Boards:')) ?? ''
        const expectedPill = board.id === 'b-mob' ? `[${board.key} 1]` : `[${board.key}]`
        expect(filterLinePlain).toContain('Boards:')
        expect(filterLinePlain).toContain(expectedPill)

        const colorFrame = renderCockpitFrame(cursor, { width, height: 24, color: 'truecolor' })
        assertFitsViewport(colorFrame.lines.join('\n'), width, 24)
        const filterLineColor =
          colorFrame.lines.map(stripAnsi).find((line) => line.startsWith('Boards:')) ?? ''
        expect(filterLineColor).toContain(`▸ ${board.key}`)
        // Active pill must always have a clickable hit target aligned with its rendered columns
        const activeTarget = colorFrame.hitMap.workersBoardFilterTabs?.find(
          (t) => t.boardId === board.id,
        )
        expect(activeTarget).toBeDefined()
        expect(activeTarget!.rect.x + activeTarget!.rect.width).toBeLessThanOrEqual(width)
        expect(
          filterLineColor.slice(
            activeTarget!.rect.x,
            activeTarget!.rect.x + activeTarget!.rect.width,
          ),
        ).toContain(board.key)
      }

      // On the last board ('MOB'), left scroll indicator is shown and clicking a visible neighbor selects it
      const lastFrame = renderCockpitFrame(cursor, { width, height: 24, color: 'none' })
      const lastFilterLine =
        lastFrame.lines.map(stripAnsi).find((line) => line.startsWith('Boards:')) ?? ''
      expect(lastFilterLine).toContain('‹ ')
      expect(lastFilterLine).toContain('[MOB 1]')
      const visibleTabs = lastFrame.hitMap.workersBoardFilterTabs ?? []
      const neighbor = visibleTabs.find((t) => t.boardId !== 'b-mob')
      expect(neighbor).toBeDefined()
      const clicked = handleCockpitMouse(
        cursor,
        {
          type: 'click',
          button: 'left',
          x: neighbor!.rect.x,
          y: neighbor!.rect.y,
          screenX: neighbor!.rect.x,
          screenY: neighbor!.rect.y,
          width,
          height: 24,
          shift: false,
          alt: false,
          ctrl: false,
        },
        lastFrame.hitMap,
      )
      expect(clicked.handled).toBe(true)
      expect(clicked.state.workersBoardFilter).toBe(neighbor!.boardId)
    }
  })

  it('unifies outer margins, chrome/footer clearance, inner gutters, section spacers, empty insets, and floating dialogs across viewports and hit-maps (ENG-332)', () => {
    const multiBoards: CockpitBoardOption[] = [
      {
        id: 'b-eng',
        key: 'ENG',
        name: 'Engineering',
        runnerWatched: true,
        claimableCount: 2,
        activeCount: 3,
      },
      {
        id: 'b-des',
        key: 'DES',
        name: 'Design',
        runnerWatched: true,
        claimableCount: 1,
        activeCount: 1,
      },
    ]
    const snapshotWithDone: BoardSnapshot = {
      board: {
        ...sampleSnapshot.board,
        stage_order: [...sampleSnapshot.board.stage_order, 'Done'],
        statuses: {
          ...sampleSnapshot.board.statuses,
          Done: { kind: 'completed', role: null },
        },
      },
      tasks: [
        ...sampleSnapshot.tasks,
        {
          id: 't-done-1',
          key: 'ENG-99',
          title: 'Completed release polish task',
          status: 'Done',
          role: 'developer',
          assignee_kind: 'role',
          leased: false,
          blockers: [],
          prerequisites: [],
        },
      ],
    }
    const fullState: CockpitState = {
      ...createInitialCockpitState({
        projectId: 'p-1',
        boardId: 'b-eng',
        boards: multiBoards,
        snapshot: snapshotWithDone,
        runnerConfigured: true,
      }),
      includeDoneInAll: true,
      docs: {
        ...createInitialCockpitState({
          projectId: 'p-1',
          boardId: 'b-eng',
          snapshot: sampleSnapshot,
        }).docs,
        loaded: true,
        pages: [
          { id: 'doc-1', title: 'Spatial Guide', parent_id: null, position: 0 },
          { id: 'doc-2', title: 'Architecture', parent_id: null, position: 1 },
        ],
        activeDocumentId: 'doc-1',
        activeDocument: {
          id: 'doc-1',
          title: 'Spatial Guide',
          revision: 3,
          markdown: '# Heading\n\nBody paragraph for reader inset verification.',
        },
      },
      calendar: {
        ...createInitialCockpitState({
          projectId: 'p-1',
          boardId: 'b-eng',
          snapshot: sampleSnapshot,
        }).calendar,
        loaded: true,
        nowIso: '2026-12-24T10:00:00Z',
        events: [
          {
            id: 'ev-1',
            title: 'Release Sync',
            starts_at: '2026-12-24T14:00:00Z',
            ends_at: '2026-12-24T15:00:00Z',
            document_id: 'doc-1',
            task_ids: ['t-1'],
          },
        ],
      },
      workers: [
        {
          taskId: 't-1',
          taskKey: 'ENG-1',
          role: 'developer',
          agent: 'claude',
          runId: 'r-1',
          worktreePath: '/repo/.supersonic/worktrees/ENG-1',
          state: 'working',
          host: 'headless',
          target: '/repo/.supersonic/runs/ENG-1.log',
          startedAt: Date.now() - 5000,
          boardId: 'b-eng',
          boardKey: 'ENG',
        },
      ],
    }

    const viewVariants: Array<{ label: string; state: CockpitState }> = [
      { label: 'Board', state: { ...fullState, activeView: 'board', showDetail: false } },
      { label: 'Board+Detail', state: { ...fullState, activeView: 'board', showDetail: true } },
      { label: 'Docs', state: { ...fullState, activeView: 'docs' } },
      { label: 'Calendar', state: { ...fullState, activeView: 'calendar' } },
      { label: 'Workers', state: { ...fullState, activeView: 'workers' } },
      {
        label: 'Board Switcher',
        state: { ...fullState, boardSwitcher: { selectedIndex: 0, scrollOffset: 0 } },
      },
      { label: 'Help', state: { ...fullState, showHelp: true } },
    ]

    // 1. Strict width ceiling across all verification matrix viewports + NO_COLOR
    const matrix: ReadonlyArray<readonly [number, number, 'truecolor' | 'none']> = [
      [42, 24, 'truecolor'],
      [42, 24, 'none'],
      [80, 24, 'truecolor'],
      [80, 16, 'none'],
      [100, 30, 'truecolor'],
      [120, 34, 'truecolor'],
      [140, 40, 'truecolor'],
      [140, 40, 'none'],
    ]
    for (const variant of viewVariants) {
      for (const [w, h, color] of matrix) {
        const frame = renderCockpitFrame(variant.state, { width: w, height: h, color })
        assertFitsViewport(frame.lines.join('\n'), w, h)
        if (w >= 100) {
          for (const line of frame.lines) {
            const plain = stripAnsi(line)
            expect(plain.startsWith(' ')).toBe(true)
            expect(plain.endsWith(' ')).toBe(true)
          }
        }
      }
    }

    // 2. Global clearance: Board Human Gate top (>=26) & bottom (>=22) spacers + bottom footer spacer (>=24), collapsing at 80x16
    const boardTall = renderCockpitFrame(
      { ...fullState, activeView: 'board', showDetail: false },
      { width: 140, height: 40, color: 'none' },
    )
    const boardTallPlain = boardTall.lines.map(stripAnsi)
    const gateY = boardTall.hitMap.humanGateBanner!.y
    expect(boardTallPlain[gateY - 1]?.trim()).toBe('') // >= 26 top spacer above gate banner
    expect(boardTallPlain[gateY + 1]?.trim()).toBe('') // >= 22 bottom spacer below gate banner
    expect(boardTallPlain[gateY + 2]).toContain('── All')
    expect(boardTallPlain[40 - 4]?.trim()).toBe('') // >= 24 bottom footer clearance above rule
    expect(boardTallPlain[40 - 3]).toMatch(/^ ─+ $/)
    // Done divider in All has 1 blank row above it when preceded by active tasks
    const doneDividerIdx = boardTallPlain.findIndex((l) => l.includes('── Done ·'))
    expect(doneDividerIdx).toBeGreaterThan(gateY + 3)
    expect(boardTallPlain[doneDividerIdx - 1]?.trim()).toBe('')

    // Short 80x16 collapses top, gate, and bottom spacers cleanly
    const boardShort = renderCockpitFrame(
      { ...fullState, activeView: 'board', showDetail: false },
      { width: 80, height: 16, color: 'none' },
    )
    const boardShortPlain = boardShort.lines.map(stripAnsi)
    const shortGateY = boardShort.hitMap.humanGateBanner!.y
    expect(boardShortPlain[shortGateY + 1]).toContain('── All')

    // Stacked Board+Detail (< 110) has 1-row blank split spacer between task list and Detail rule
    const boardStacked = renderCockpitFrame(
      { ...fullState, activeView: 'board', showDetail: true },
      { width: 80, height: 24, color: 'none' },
    )
    const stackedPlain = boardStacked.lines.map(stripAnsi)
    const detailPaneStacked = boardStacked.hitMap.panes.find((p) => p.kind === 'board_detail')!
    expect(stackedPlain[detailPaneStacked.rect.y]).toContain('── Detail ·')
    expect(stackedPlain[detailPaneStacked.rect.y - 1]?.trim()).toBe('')
    // Board Detail pane keeps 1-col inner left inset (>= 28 cols)
    expect(stackedPlain[detailPaneStacked.rect.y + 1]?.startsWith(' ')).toBe(true)

    // Wide Board+Detail (>= 110) has 1-col inner left inset after `│ `
    const boardWideSplit = renderCockpitFrame(
      { ...fullState, activeView: 'board', showDetail: true },
      { width: 120, height: 34, color: 'none' },
    )
    const wideDetailPane = boardWideSplit.hitMap.panes.find((p) => p.kind === 'board_detail')!
    const wideDetailFirstRow = stripAnsi(boardWideSplit.lines[wideDetailPane.rect.y + 1] ?? '')
    expect(wideDetailFirstRow[wideDetailPane.rect.x]).toBe(' ')

    // Workers has single top spacer (no double blank rows between Runner/Boards strip and Active Workers)
    const workersTall = renderCockpitFrame(
      { ...fullState, activeView: 'workers' },
      { width: 120, height: 34, color: 'none' },
    )
    const workersPlain = workersTall.lines.map(stripAnsi)
    const activeWorkersRow = workersPlain.findIndex((l) => l.includes('Active Workers'))
    expect(workersPlain[activeWorkersRow - 1]?.trim()).toBe('')
    expect(workersPlain[activeWorkersRow - 2]?.trim()).not.toBe('')

    // 3. Empty state standardized 1-row top inset + accurate emptyDoneToggleRect.y (and outer margin x shift)
    const doneOnlySnapshot: BoardSnapshot = {
      board: snapshotWithDone.board,
      tasks: snapshotWithDone.tasks.filter((t) => t.status === 'Done'),
    }
    const emptyAllState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-eng',
      snapshot: doneOnlySnapshot,
    })
    const emptyFrame120 = renderCockpitFrame(emptyAllState, {
      width: 120,
      height: 30,
      color: 'none',
    })
    const listPaneEmpty = emptyFrame120.hitMap.panes.find((p) => p.kind === 'board_list')!
    const emptyPlain = emptyFrame120.lines.map(stripAnsi)
    expect(emptyPlain[listPaneEmpty.rect.y + 1]?.trim()).toBe('') // 1-row top inset
    expect(emptyPlain[listPaneEmpty.rect.y + 2]).toContain('No active tasks.')
    const emptyToggle = emptyFrame120.hitMap.emptyDoneToggleRect!
    expect(emptyToggle.y).toBe(listPaneEmpty.rect.y + 3)
    expect(emptyToggle.x).toBe(3) // 1-col outer margin + 2-col indent
    expect(
      emptyPlain[emptyToggle.y]?.slice(emptyToggle.x, emptyToggle.x + emptyToggle.width),
    ).toContain('[d]')
    const clickedEmptyToggle = handleCockpitMouse(
      emptyAllState,
      makeBoardSwitcherClick(emptyToggle.x + 1, emptyToggle.y, 120, 30),
      emptyFrame120.hitMap,
    )
    expect(clickedEmptyToggle.handled).toBe(true)
    expect(clickedEmptyToggle.state.includeDoneInAll).toBe(true)

    // 4. Floating dialog geometry: centered Help (<= 86), Board Switcher (<= 82), single-col Help headers
    const helpWide = renderCockpitFrame(
      { ...fullState, showHelp: true },
      { width: 120, height: 34, color: 'none' },
    )
    const helpBox = helpWide.hitMap.helpBox!
    expect(helpBox.width).toBeLessThanOrEqual(86)
    expect(helpBox.x).toBeGreaterThan(1) // horizontally centered inside outer margin
    expect(helpWide.lines.map(stripAnsi)[helpBox.y - 1]?.trim()).toBe('')
    expect(helpWide.lines.map(stripAnsi)[helpBox.y + helpBox.height]?.trim()).toBe('')
    // Clicking left outer margin outside centered Help closes Help; clicking inside preserves it
    const clickInsideHelp = handleCockpitMouse(
      { ...fullState, showHelp: true },
      makeBoardSwitcherClick(helpBox.x + 2, helpBox.y + 2, 120, 34),
      helpWide.hitMap,
    )
    expect(clickInsideHelp.state.showHelp).toBe(true)
    const clickOutsideHelp = handleCockpitMouse(
      { ...fullState, showHelp: true },
      makeBoardSwitcherClick(helpBox.x - 2, helpBox.y + 2, 120, 34),
      helpWide.hitMap,
    )
    expect(clickOutsideHelp.handled).toBe(true)
    expect(clickOutsideHelp.state.showHelp).toBe(false)

    // Single-column Help (< 72 innerWidth) restores Navigation and Actions & Session headers + separator
    const helpNarrowTop = renderCockpitFrame(
      { ...fullState, showHelp: true, helpScrollOffset: 0 },
      { width: 42, height: 24, color: 'none' },
    )
    const helpNarrowBottom = renderCockpitFrame(
      { ...fullState, showHelp: true, helpScrollOffset: 99 },
      { width: 42, height: 24, color: 'none' },
    )
    expect(helpNarrowTop.lines.map(stripAnsi).join('\n')).toContain('Navigation')
    expect(helpNarrowBottom.lines.map(stripAnsi).join('\n')).toContain('Actions & Session')

    // Board Switcher vertically centered + 1-row inner padding + accurate row & outside click hit-map
    const swWide = renderCockpitFrame(
      { ...fullState, boardSwitcher: { selectedIndex: 0, scrollOffset: 0 } },
      { width: 120, height: 34, color: 'none' },
    )
    const swBox = swWide.hitMap.boardSwitcherBox!
    expect(swBox.width).toBeLessThanOrEqual(82)
    expect(swBox.x).toBeGreaterThan(1)
    expect(swBox.y).toBeGreaterThan(5) // vertically centered, not pinned to row 0
    const desRow = swWide.hitMap.boardSwitcherRows![1]!
    expect(stripAnsi(swWide.lines[desRow.y] ?? '')).toContain('DES')
    const clickDes = handleCockpitMouse(
      { ...fullState, boardSwitcher: { selectedIndex: 0, scrollOffset: 0 } },
      makeBoardSwitcherClick(swBox.x + 4, desRow.y, 120, 34),
      swWide.hitMap,
    )
    expect(clickDes.handled).toBe(true)
    expect(clickDes.action).toEqual({ type: 'switch_board', boardId: 'b-des' })

    // 5. Pixel-accurate mouse hit-map tests at BOTH 80x24 (< 100 full-bleed) and 140x40 (>= 100 1-col margin)
    for (const [w, h] of [
      [80, 24],
      [140, 40],
    ] as const) {
      const margin = w >= 100 ? 1 : 0
      const boardState: CockpitState = { ...fullState, activeView: 'board', showDetail: false }
      const f = renderCockpitFrame(boardState, { width: w, height: h, color: 'none' })
      const plain = f.lines.map(stripAnsi)

      // View tabs shifted accurately
      expect(f.hitMap.viewTabs[0]!.rect.x).toBe(margin)
      const docsTab = f.hitMap.viewTabs.find((t) => t.view === 'docs')!
      expect(
        plain[docsTab.rect.y]?.slice(docsTab.rect.x, docsTab.rect.x + docsTab.rect.width),
      ).toContain('Docs')
      const clickedDocs = handleCockpitMouse(
        boardState,
        makeBoardSwitcherClick(docsTab.rect.x + 1, docsTab.rect.y, w, h),
        f.hitMap,
      )
      expect(clickedDocs.handled).toBe(true)
      expect(clickedDocs.state.activeView).toBe('docs')

      // Stage tabs shifted accurately
      expect(f.hitMap.stageTabs[0]!.rect.x).toBe(margin)
      const readyStage = f.hitMap.stageTabs[1]!
      const clickedStage = handleCockpitMouse(
        boardState,
        makeBoardSwitcherClick(readyStage.rect.x + 1, readyStage.rect.y, w, h),
        f.hitMap,
      )
      expect(clickedStage.handled).toBe(true)
      expect(clickedStage.state.selectedColumnIndex).toBe(1)

      // Board pill shifted accurately
      const pill = f.hitMap.boardPillRect!
      expect(plain[pill.y]?.slice(pill.x, pill.x + pill.width)).toContain('ENG')
      const clickedPill = handleCockpitMouse(
        boardState,
        makeBoardSwitcherClick(pill.x + 1, pill.y, w, h),
        f.hitMap,
      )
      expect(clickedPill.handled).toBe(true)
      expect(clickedPill.state.boardSwitcher).not.toBeNull()

      // Done toggle in header rule shifted accurately
      const doneToggle = f.hitMap.doneToggleRect!
      expect(plain[doneToggle.y]?.slice(doneToggle.x, doneToggle.x + doneToggle.width)).toContain(
        'd hide done',
      )
      const clickedDone = handleCockpitMouse(
        boardState,
        makeBoardSwitcherClick(doneToggle.x + 1, doneToggle.y, w, h),
        f.hitMap,
      )
      expect(clickedDone.handled).toBe(true)
      expect(clickedDone.state.includeDoneInAll).toBe(false)

      // Human gate banner shifted accurately
      const gate = f.hitMap.humanGateBanner!
      expect(gate.x).toBe(margin)
      expect(gate.width).toBe(w - margin * 2)
      const clickedGate = handleCockpitMouse(
        boardState,
        makeBoardSwitcherClick(gate.x + 2, gate.y, w, h),
        f.hitMap,
      )
      expect(clickedGate.handled).toBe(true)
      expect(clickedGate.action.type).toBe('open_link')

      // Clicking Done task row below the blank spacer selects that exact task
      const listPane = f.hitMap.panes.find((p) => p.kind === 'board_list')!
      const lastRow = listPane.rows![listPane.rows!.length - 1]!
      const clickedLast = handleCockpitMouse(
        boardState,
        makeBoardSwitcherClick(listPane.rect.x + 3, lastRow.y, w, h),
        f.hitMap,
      )
      expect(clickedLast.handled).toBe(true)
      expect(clickedLast.state.selectedTaskIndex).toBe(lastRow.index)
    }

    // 6. Non-interactive snapshot output remains compact (no outer 1-col margin on 120 cols)
    const snapshotOut = stripAnsi(
      renderCockpit(fullState, { width: 120, color: 'none', interactive: false }),
    )
    const snapRule = snapshotOut.split('\n').find((line) => /^─+$/.test(line))
    expect(snapRule).toBeDefined()
    expect(snapRule!.length).toBe(120)
  })

  it('uses neutral Launch task help copy and auto-detects non-git workspaces as in-place in launchTaskFromCockpit (ENG-343)', async () => {
    const helpState: CockpitState = {
      ...createInitialCockpitState({
        projectId: 'p-1',
        boardId: 'b-1',
        snapshot: sampleSnapshot,
      }),
      showHelp: true,
    }
    const helpText = stripAnsi(
      renderCockpit(helpState, { width: 120, height: 34, interactive: true, color: 'none' }),
    )
    expect(helpText).toContain('Launch task')
    expect(helpText).not.toContain('Launch task in worktree')

    const nonGitDir = mkdtempSync(join(tmpdir(), 'supersonic-tui-nongit-'))
    const bootstrapMarker = join(nonGitDir, '.should-not-exist')
    try {
      let capturedPrompt = ''
      let capturedCwd = ''
      const res = await launchTaskFromCockpit({
        projectId: 'p-1',
        boardId: 'b-cnt',
        task: {
          ...sampleSnapshot.tasks[0]!,
          key: 'CNT-7',
          title: 'Outline blog post',
          role: 'writer',
        },
        agent: 'claude-code',
        repoRoot: nonGitDir,
        homeDir: '/tmp/no-home',
        worktreeBootstrap: `echo ran > "${bootstrapMarker}"`,
        spawner: (spec) => {
          capturedPrompt = spec.prompt
          capturedCwd = spec.cwd
          return { waitForExit: async () => ({ exitCode: 0 }) }
        },
      })

      expect(res.worktreePath).toBe(nonGitDir)
      expect(capturedCwd).toBe(nonGitDir)
      expect(capturedPrompt).toContain(`- workspace: ${nonGitDir} (in-place)`)
      expect(capturedPrompt).not.toContain('- worktree:')
      expect(existsSync(bootstrapMarker)).toBe(false)
    } finally {
      rmSync(nonGitDir, { recursive: true, force: true })
    }

    // Compact activity formatting for clean in-place handoff logs
    const workersState = appendRunnerActivity(
      createInitialCockpitState({
        projectId: 'p-1',
        boardId: 'b-1',
        snapshot: sampleSnapshot,
        initialView: 'workers',
      }),
      'Completed handoff for CNT-7 (Done).',
      'info',
    )
    const workersRendered = stripAnsi(
      renderCockpit(workersState, { width: 90, height: 28, interactive: true, color: 'none' }),
    )
    expect(workersRendered).toContain('Completed handoff for CNT-7 (Done).')

    const narrowWorkersRendered = stripAnsi(
      renderCockpit(workersState, { width: 46, height: 28, interactive: true, color: 'none' }),
    )
    expect(narrowWorkersRendered).toContain('CNT-7 handed off (Done)')
  })

  it('surfaces in-place recency warning in takeover confirmation banner across desktop and narrow viewports and returns sessionId/inPlace from launchTaskFromCockpit (ENG-345)', async () => {
    const repoRoot = '/tmp/shared-workspace'
    const baseState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
      initialView: 'workers',
    })

    const stateWithSupersededInPlace: CockpitState = {
      ...baseState,
      workers: [
        {
          taskId: 't-old',
          taskKey: 'CNT-10',
          role: 'writer',
          agent: 'codex',
          runId: 'run-old',
          worktreePath: repoRoot,
          inPlace: true,
          state: 'working',
          host: 'headless',
          target: '/tmp/shared-workspace/.supersonic/runs/CNT-10.log',
          logPath: '/tmp/shared-workspace/.supersonic/runs/CNT-10.log',
          startedAt: 1_700_000_001_000,
        },
        {
          taskId: 't-mid',
          taskKey: 'CNT-11',
          role: 'writer',
          agent: 'codex',
          runId: 'run-mid',
          worktreePath: repoRoot,
          inPlace: true,
          state: 'working',
          host: 'headless',
          target: '/tmp/shared-workspace/.supersonic/runs/CNT-11.log',
          logPath: '/tmp/shared-workspace/.supersonic/runs/CNT-11.log',
          startedAt: 1_700_000_005_000,
        },
        {
          taskId: 't-newest',
          taskKey: 'CNT-12',
          role: 'writer',
          agent: 'codex',
          runId: 'run-newest',
          worktreePath: repoRoot,
          inPlace: true,
          state: 'working',
          host: 'headless',
          target: '/tmp/shared-workspace/.supersonic/runs/CNT-12.log',
          logPath: '/tmp/shared-workspace/.supersonic/runs/CNT-12.log',
          startedAt: 1_700_000_010_000,
        },
      ],
    }

    // Pressing 'a' on the older running in-place codex worker surfaces the newest superseding candidate in the confirm banner
    const prompted = handleCockpitKey(stateWithSupersededInPlace, 'a')
    expect(prompted.action.type).toBe('none')
    expect(prompted.state.confirmTakeoverWorker?.taskKey).toBe('CNT-10')
    expect(prompted.state.confirmTakeoverWarning).toContain('CNT-12')
    expect(prompted.state.confirmTakeoverWarning).not.toContain('CNT-11')
    expect(prompted.state.statusMessage).toContain('safe fallback')

    for (const width of [60, 90, 140]) {
      const rendered = renderCockpit(prompted.state, {
        width,
        height: 24,
        color: width === 60 ? 'none' : 'truecolor',
        interactive: true,
      })
      assertFitsViewport(rendered, width, 24)
      const plain = stripAnsi(rendered)
      expect(plain).toContain('CNT-10')
      expect(plain).toContain(width >= 90 ? 'CNT-12' : 'safe fallback')
    }

    // Confirming clears confirmTakeoverWarning and dispatches takeover_worker
    const confirmed = handleCockpitKey(prompted.state, 'y')
    expect(confirmed.state.confirmTakeoverWarning).toBeNull()
    expect(confirmed.action.type).toBe('takeover_worker')

    // launchTaskFromCockpit returns deterministic sessionId and inPlace
    const launched = await launchTaskFromCockpit({
      projectId: 'p-1',
      boardId: 'b-1',
      task: sampleSnapshot.tasks[0]!,
      agent: 'pi',
      repoRoot,
      inPlace: true,
      worktreeProvider: {
        ensureWorktree: async () => ({
          path: repoRoot,
          inPlace: true,
          created: false,
          bootstrapped: false,
        }),
        isClean: async () => true,
        removeWorktree: async () => ({ removed: false, reason: 'in_place' }),
      },
      spawner: (spec) => ({
        pid: 12345,
        target: { host: 'headless', target: '/tmp/pi.log', logPath: '/tmp/pi.log', pid: 12345 },
        waitForExit: async () => ({ exitCode: spec.args.includes('--session-id') ? 0 : 1 }),
      }),
    })
    expect(launched.inPlace).toBe(true)
    expect(launched.sessionId).toBe(launched.runId)
    expect(launched.worktreePath).toBe(repoRoot)
  })

  it('renders Board (1) header role listener indicators and Workers (4) Board listeners section across 60/90/140 and NO_COLOR with local expiry pruning (ENG-388)', () => {
    const nowMs = Date.parse('2026-12-27T16:01:00.000Z')
    const baseState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: sampleSnapshot,
      localWorkerId: 'tui:local-1',
      boardListeners: [
        {
          worker_id: 'tui:local-1',
          source: 'tui',
          mode: 'live',
          roles: ['developer'],
          poll_interval_seconds: null,
          account_id: 'acc-1',
          owner_handle: 'victor',
          last_seen_at: '2026-12-27T16:00:30.000Z',
          expires_at: '2026-12-27T16:02:30.000Z',
        },
        {
          worker_id: 'skill:worker-1',
          source: 'skill',
          mode: 'poll',
          roles: ['developer'],
          poll_interval_seconds: 300,
          account_id: 'acc-2',
          owner_handle: 'alice',
          last_seen_at: '2026-12-27T16:00:00.000Z',
          expires_at: '2026-12-27T16:06:00.000Z',
        },
        {
          worker_id: 'stream:expired-1',
          source: 'stream',
          mode: 'live',
          roles: ['reviewer'],
          poll_interval_seconds: null,
          account_id: 'acc-3',
          owner_handle: 'bob',
          last_seen_at: '2026-12-27T15:58:00.000Z',
          expires_at: '2026-12-27T16:00:59.000Z',
        },
      ],
    })

    for (const width of [60, 90, 140]) {
      for (const color of ['none', 'truecolor'] as const) {
        const boardRendered = renderCockpit(baseState, {
          width,
          height: 28,
          color,
          interactive: true,
          nowMs,
        })
        assertFitsViewport(boardRendered, width, 28)
        const boardPlain = stripAnsi(boardRendered)
        expect(boardPlain).toContain('Listeners')
        if (width >= 90) {
          expect(boardPlain).toContain('developer 2')
          expect(boardPlain).toContain('reviewer 0')
        } else {
          expect(boardPlain).toContain('1/2 roles live')
        }

        const workersRendered = renderCockpit(
          { ...baseState, activeView: 'workers', runnerEnabled: true },
          {
            width,
            height: 28,
            color,
            interactive: true,
            nowMs,
          },
        )
        assertFitsViewport(workersRendered, width, 28)
        const workersPlain = stripAnsi(workersRendered)
        expect(workersPlain).toContain('Board listeners')
        expect(workersPlain).toContain('TUI (local)')
        expect(workersPlain).toContain('Skill')
        expect(workersPlain).not.toContain('@bob')
      }
    }
  })
})
