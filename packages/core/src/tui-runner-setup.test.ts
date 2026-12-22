import { visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import {
  mergeWorkspaceConfigs,
  resolveBoardRunnerRoles,
  type LoadedWorkspaceConfig,
} from './config'
import type { BoardSnapshot } from './mcp-client'
import { createInitialCockpitState, handleCockpitKey, renderCockpitFrame, stripAnsi } from './tui'
import {
  buildRunnerSetupLocalConfig,
  createRunnerSetupState,
  handleRunnerSetupKey,
  orderAgentsForSelector,
  renderRunnerSetupKeyHints,
  renderRunnerSetupStatusLine,
  renderRunnerSetupView,
  type DetectedAgentOption,
} from './tui-runner-setup'
import { createTuiPalette, type ColorDepth, type TuiTheme } from './tui-theme'

const SAMPLE_BOARD: BoardSnapshot['board'] = {
  id: 'board-eng',
  name: 'Engineering',
  key: 'ENG',
  roles: ['developer', 'reviewer'],
  stage_order: ['Ready', 'In progress', 'In review', 'Done'],
  statuses: {
    Ready: { kind: 'claimable', role: 'developer' },
    'In progress': { kind: 'working', role: null },
    'In review': { kind: 'claimable', role: 'reviewer' },
    Done: { kind: 'completed', role: null },
  },
}

const SAMPLE_AGENTS: DetectedAgentOption[] = [
  {
    id: 'claude-code',
    displayName: 'Claude Code',
    binary: 'claude',
    installed: false,
    mcpConfigured: false,
    isCustom: false,
  },
  {
    id: 'codex',
    displayName: 'Codex',
    binary: 'codex',
    installed: false,
    mcpConfigured: true,
    isCustom: false,
  },
  {
    id: 'antigravity',
    displayName: 'Antigravity',
    binary: 'agy',
    installed: true,
    mcpConfigured: true,
    isCustom: false,
  },
  {
    id: 'pi',
    displayName: 'Pi',
    binary: 'pi',
    installed: true,
    mcpConfigured: false,
    isCustom: false,
  },
  {
    id: 'opencode',
    displayName: 'OpenCode',
    binary: 'opencode',
    installed: false,
    mcpConfigured: false,
    isCustom: false,
  },
]

const EMPTY_WORKSPACE_CONFIG = mergeWorkspaceConfigs(undefined, undefined)

describe('tui-runner-setup', () => {
  it('orders agent choices as installed+configured -> installed -> skip -> missing', () => {
    expect(orderAgentsForSelector(SAMPLE_AGENTS)).toEqual([
      'antigravity',
      'pi',
      null,
      'codex',
      'claude-code',
      'opencode',
    ])
  })

  it('pre-populates from detected defaults when unconfigured and preserves existing config when configured', () => {
    const fresh = createRunnerSetupState({
      board: SAMPLE_BOARD,
      workspaceConfig: EMPTY_WORKSPACE_CONFIG,
      agents: SAMPLE_AGENTS,
      returnView: 'workers',
    })

    expect(fresh.returnView).toBe('workers')
    expect(fresh.usedFallbackRoles).toBe(false)
    expect(fresh.roles).toEqual([
      { role: 'developer', agent: 'antigravity', maxConcurrency: 1, worktree: true },
      { role: 'reviewer', agent: 'antigravity', maxConcurrency: 1, worktree: true },
    ])
    expect(fresh.permissions).toBe('auto')

    const existingConfig = mergeWorkspaceConfigs(undefined, {
      default_agent: 'pi',
      runner: {
        permissions: 'prompt',
        boards: {
          'board-eng': {
            roles: {
              developer: { agent: 'antigravity', max_concurrency: 3, worktree: false },
            },
          },
        },
      },
    })
    const existing = createRunnerSetupState({
      board: SAMPLE_BOARD,
      workspaceConfig: existingConfig,
      agents: SAMPLE_AGENTS,
    })

    expect(existing.roles).toEqual([
      { role: 'developer', agent: 'antigravity', maxConcurrency: 3, worktree: false },
      { role: 'reviewer', agent: null, maxConcurrency: 1, worktree: true },
    ])
    expect(existing.permissions).toBe('prompt')
  })

  it('falls back to developer/reviewer roles when board reports no explicit roles', () => {
    const emptyBoard: BoardSnapshot['board'] = {
      ...SAMPLE_BOARD,
      roles: [],
      statuses: { Ready: { kind: 'claimable', role: null } },
    }
    const setup = createRunnerSetupState({
      board: emptyBoard,
      workspaceConfig: EMPTY_WORKSPACE_CONFIG,
      agents: SAMPLE_AGENTS,
    })
    expect(setup.usedFallbackRoles).toBe(true)
    expect(setup.roles.map((r) => r.role)).toEqual(['developer', 'reviewer'])
  })

  it('supports desktop keyboard editing across roles, concurrency (1-8), worktree, permissions, and agent picker', () => {
    let setup = createRunnerSetupState({
      board: SAMPLE_BOARD,
      workspaceConfig: EMPTY_WORKSPACE_CONFIG,
      agents: SAMPLE_AGENTS,
    })

    // Right arrow cycles agent from antigravity -> pi
    setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 120 }).state
    expect(setup.roles[0]?.agent).toBe('pi')

    // Tab moves to concurrency, + / → adjusts concurrency up to 8 and - down to 1
    setup = handleRunnerSetupKey(setup, '\t', { width: 120 }).state
    expect(setup.focusedCol).toBe('concurrency')
    for (let i = 0; i < 10; i++) {
      setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 120 }).state
    }
    expect(setup.roles[0]?.maxConcurrency).toBe(8)
    setup = handleRunnerSetupKey(setup, '-', { width: 120 }).state
    expect(setup.roles[0]?.maxConcurrency).toBe(7)

    // Tab moves to worktree, Space toggles it off
    setup = handleRunnerSetupKey(setup, '\t', { width: 120 }).state
    expect(setup.focusedCol).toBe('worktree')
    setup = handleRunnerSetupKey(setup, ' ', { width: 120 }).state
    expect(setup.roles[0]?.worktree).toBe(false)

    // Down arrow moves to reviewer row; Shift+Tab moves back to agent column
    setup = handleRunnerSetupKey(setup, '\u001b[B', { width: 120 }).state
    expect(setup.focusedRow).toBe(1)
    setup = handleRunnerSetupKey(setup, '\u001b[Z', { width: 120 }).state
    setup = handleRunnerSetupKey(setup, '\u001b[Z', { width: 120 }).state
    expect(setup.focusedCol).toBe('agent')

    // Space opens inline scrollable agent picker; j moves to 'pi'; Enter selects it
    setup = handleRunnerSetupKey(setup, ' ', { width: 120 }).state
    expect(setup.agentPicker).not.toBeNull()
    setup = handleRunnerSetupKey(setup, 'j', { width: 120 }).state
    setup = handleRunnerSetupKey(setup, '\r', { width: 120 }).state
    expect(setup.agentPicker).toBeNull()
    expect(setup.roles[1]?.agent).toBe('pi')

    // Down arrow moves to Permissions row; Space toggles full-auto -> prompt
    setup = handleRunnerSetupKey(setup, 'j', { width: 120 }).state
    expect(setup.focusedRow).toBe(2)
    setup = handleRunnerSetupKey(setup, ' ', { width: 120 }).state
    expect(setup.permissions).toBe('prompt')

    // Enter emits Save & Start; s emits Save only; Esc emits Cancel
    const saveStart = handleRunnerSetupKey(setup, '\r', { width: 120 })
    expect(saveStart.action).toEqual({ type: 'save', startRunner: true })
    const saveOnly = handleRunnerSetupKey(setup, 's', { width: 120 })
    expect(saveOnly.action).toEqual({ type: 'save', startRunner: false })
    const cancel = handleRunnerSetupKey(setup, '\u001b', { width: 120 })
    expect(cancel.action).toEqual({ type: 'cancel' })
  })

  it('steps through stacked fields sequentially with j/k on narrow phone widths (< 72 cols)', () => {
    let setup = createRunnerSetupState({
      board: SAMPLE_BOARD,
      workspaceConfig: EMPTY_WORKSPACE_CONFIG,
      agents: SAMPLE_AGENTS,
    })

    // Row 0: agent -> concurrency -> worktree -> Row 1: agent
    setup = handleRunnerSetupKey(setup, 'j', { width: 42 }).state
    expect({ row: setup.focusedRow, col: setup.focusedCol }).toEqual({ row: 0, col: 'concurrency' })
    setup = handleRunnerSetupKey(setup, 'j', { width: 42 }).state
    expect({ row: setup.focusedRow, col: setup.focusedCol }).toEqual({ row: 0, col: 'worktree' })
    setup = handleRunnerSetupKey(setup, 'j', { width: 42 }).state
    expect({ row: setup.focusedRow, col: setup.focusedCol }).toEqual({ row: 1, col: 'agent' })

    // Up goes back to row 0 worktree
    setup = handleRunnerSetupKey(setup, 'k', { width: 42 }).state
    expect({ row: setup.focusedRow, col: setup.focusedCol }).toEqual({ row: 0, col: 'worktree' })
  })

  it('shows inline amber validation notice when all roles are skipped instead of saving empty config', () => {
    let setup = createRunnerSetupState({
      board: SAMPLE_BOARD,
      workspaceConfig: EMPTY_WORKSPACE_CONFIG,
      agents: SAMPLE_AGENTS,
    })
    // Set both roles to skip (index 2 in agentChoices: antigravity -> pi -> null)
    setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 100 }).state
    setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 100 }).state
    expect(setup.roles[0]?.agent).toBeNull()

    setup = handleRunnerSetupKey(setup, 'j', { width: 100 }).state
    setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 100 }).state
    setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 100 }).state
    expect(setup.roles[1]?.agent).toBeNull()

    const attemptEnter = handleRunnerSetupKey(setup, '\r', { width: 100 })
    expect(attemptEnter.action).toEqual({ type: 'none' })
    expect(attemptEnter.state.validationNotice).toContain('Enable at least one role')

    const attemptSaveOnly = handleRunnerSetupKey(attemptEnter.state, 's', { width: 100 })
    expect(attemptSaveOnly.action).toEqual({ type: 'none' })
    expect(attemptSaveOnly.state.validationNotice).toContain('Enable at least one role')
  })

  it('requires inline confirmation before saving when an enabled role points to a missing binary', () => {
    let setup = createRunnerSetupState({
      board: SAMPLE_BOARD,
      workspaceConfig: EMPTY_WORKSPACE_CONFIG,
      agents: SAMPLE_AGENTS,
    })
    // Cycle developer to 'codex' (missing binary on PATH)
    setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 100 }).state // pi
    setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 100 }).state // skip
    setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 100 }).state // codex (missing)
    expect(setup.roles[0]?.agent).toBe('codex')

    const firstAttempt = handleRunnerSetupKey(setup, '\r', { width: 100 })
    expect(firstAttempt.action).toEqual({ type: 'none' })
    expect(firstAttempt.state.confirmMissingBinaries).toEqual({
      mode: 'save_and_start',
      missingAgents: [{ role: 'developer', agent: 'codex', binary: 'codex' }],
    })

    // Pressing 'n' cancels confirmation without saving
    const declined = handleRunnerSetupKey(firstAttempt.state, 'n', { width: 100 })
    expect(declined.action).toEqual({ type: 'none' })
    expect(declined.state.confirmMissingBinaries).toBeNull()

    // Pressing 's' triggers save_only confirmation, then 'y' confirms Save only
    const saveOnlyPrompt = handleRunnerSetupKey(declined.state, 's', { width: 100 })
    expect(saveOnlyPrompt.state.confirmMissingBinaries?.mode).toBe('save_only')
    const confirmed = handleRunnerSetupKey(saveOnlyPrompt.state, 'y', { width: 100 })
    expect(confirmed.action).toEqual({ type: 'save', startRunner: false })
  })

  it('builds sparse local config preserving other boards, cooldown, and shared-role skip tombstones', () => {
    const loaded: LoadedWorkspaceConfig = {
      rootDir: '/tmp/repo',
      shared: {
        project_id: 'proj-1',
        runner: {
          boards: {
            'board-eng': {
              roles: {
                developer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
                reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
              },
            },
          },
        },
      },
      local: {
        runner: {
          cooldown_ms: 42_000,
          boards: {
            'board-other': {
              name: 'Other',
              roles: { qa: { agent: 'pi', max_concurrency: 1, worktree: true } },
            },
          },
        },
      },
      config: mergeWorkspaceConfigs(
        {
          project_id: 'proj-1',
          runner: {
            boards: {
              'board-eng': {
                roles: {
                  developer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
                  reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
                },
              },
            },
          },
        },
        {
          runner: {
            cooldown_ms: 42_000,
            boards: {
              'board-other': {
                name: 'Other',
                roles: { qa: { agent: 'pi', max_concurrency: 1, worktree: true } },
              },
            },
          },
        },
      ),
    }

    const setup = createRunnerSetupState({
      board: SAMPLE_BOARD,
      workspaceConfig: loaded.config,
      agents: SAMPLE_AGENTS,
    })
    setup.roles[0] = { role: 'developer', agent: 'antigravity', maxConcurrency: 2, worktree: false }
    setup.roles[1] = { role: 'reviewer', agent: null, maxConcurrency: 1, worktree: true }
    setup.permissions = 'prompt'

    const { localConfig, resolvedConfig } = buildRunnerSetupLocalConfig(setup, loaded)
    expect(localConfig.runner?.cooldown_ms).toBe(42_000)
    expect(localConfig.runner?.permissions).toBe('prompt')
    expect(localConfig.runner?.boards?.['board-other']).toBeDefined()
    expect(localConfig.runner?.boards?.['board-eng']?.roles?.['reviewer']).toBeNull()
    expect(resolveBoardRunnerRoles(resolvedConfig, 'board-eng')).toEqual({
      developer: { agent: 'antigravity', max_concurrency: 2, worktree: false },
    })
  })

  it('renders cleanly within width across 120x36, 72x24, 52x24, and 42x24 in dark, light, ansi16, and NO_COLOR', () => {
    const setup = createRunnerSetupState({
      board: SAMPLE_BOARD,
      workspaceConfig: EMPTY_WORKSPACE_CONFIG,
      agents: SAMPLE_AGENTS,
    })
    const viewports = [
      { width: 120, height: 36, mode: 'desktop' },
      { width: 72, height: 24, mode: 'desktop' },
      { width: 52, height: 24, mode: 'narrow' },
      { width: 42, height: 24, mode: 'narrow' },
    ] as const
    const palettes: Array<{ depth: ColorDepth; theme: TuiTheme }> = [
      { depth: 'truecolor', theme: 'dark' },
      { depth: 'truecolor', theme: 'light' },
      { depth: 'ansi16', theme: 'dark' },
      { depth: 'none', theme: 'dark' },
    ]

    for (const vp of viewports) {
      for (const palSpec of palettes) {
        const palette = createTuiPalette(palSpec.depth, palSpec.theme)
        const lines = renderRunnerSetupView(setup, {
          width: vp.width,
          height: vp.height - 8,
          palette,
        })
        const statusLine = renderRunnerSetupStatusLine(setup, vp.width, palette)
        const hintsLine = renderRunnerSetupKeyHints(setup, vp.width, palette)

        for (const line of [...lines, statusLine, hintsLine]) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(vp.width)
        }

        const plain = lines.map(stripAnsi).join('\n')
        expect(plain).toContain('Runner Setup')
        expect(plain).toContain('Detected:')
        expect(plain).toContain('developer')
        expect(plain).toContain('reviewer')
        expect(plain).toContain('Permissions')

        if (vp.mode === 'desktop') {
          expect(plain).toContain('Concurrency')
          expect(plain).toContain('Worktree')
          expect(plain).toContain('Runner defaults')
        } else {
          expect(plain).toContain('Agent:')
          expect(plain).toContain('Slots:')
          expect(plain).toContain('Worktree:')
        }
        expect(stripAnsi(hintsLine)).toContain('[Enter] Save & Start')
        expect(stripAnsi(hintsLine)).toContain('[s] Save')
        expect(stripAnsi(hintsLine)).toContain('[Esc]')
      }
    }

    // Also verify inline agent picker overlay fits strictly within 42x24 and 120x36
    const withPicker = handleRunnerSetupKey(setup, ' ', { width: 42 }).state
    for (const width of [42, 52, 120]) {
      const palette = createTuiPalette('truecolor', 'dark')
      const pickerLines = renderRunnerSetupView(withPicker, { width, height: 14, palette })
      for (const line of pickerLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
      expect(pickerLines.map(stripAnsi).join('\n')).toContain('Select Agent')
    }
  })

  it('integrates cleanly with CockpitState handleCockpitKey and renderCockpitFrame', () => {
    const setup = createRunnerSetupState({
      board: SAMPLE_BOARD,
      workspaceConfig: EMPTY_WORKSPACE_CONFIG,
      agents: SAMPLE_AGENTS,
      returnView: 'workers',
    })
    const state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'board-eng',
      snapshot: { board: SAMPLE_BOARD, tasks: [] },
      initialView: 'workers',
      runnerSetup: setup,
    })

    const frame42 = renderCockpitFrame(state, {
      width: 42,
      height: 24,
      color: 'truecolor',
      theme: 'dark',
    })
    expect(frame42.lines.length).toBeLessThanOrEqual(24)
    for (const line of frame42.lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(42)
    }
    expect(frame42.lines.map(stripAnsi).join('\n')).toContain('Runner Setup')

    const toggledTheme = handleCockpitKey(state, 'T', { width: 42 })
    expect(toggledTheme.action).toEqual({ type: 'toggle_theme' })

    const saved = handleCockpitKey(state, '\r', { width: 120 })
    expect(saved.action).toEqual({ type: 'runner_setup_save', startRunner: true })

    const cancelled = handleCockpitKey(state, '\u001b', { width: 120 })
    expect(cancelled.action).toEqual({ type: 'runner_setup_cancel' })
    expect(cancelled.state.runnerSetup).toBeNull()
    expect(cancelled.state.activeView).toBe('workers')
  })
})
