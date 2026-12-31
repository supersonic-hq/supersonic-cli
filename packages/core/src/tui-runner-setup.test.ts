import { visibleWidth, type TuiMouseEvent } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import {
  mergeWorkspaceConfigs,
  resolveBoardRunnerRoles,
  resolveEnabledRunnerBoards,
  type LoadedWorkspaceConfig,
} from './config'
import type { BoardSnapshot } from './mcp-client'
import {
  createInitialCockpitState,
  handleCockpitKey,
  handleCockpitMouse,
  renderCockpitFrame,
  stripAnsi,
} from './tui'
import {
  NO_ENABLED_BOARDS_NOTICE,
  RUNNER_SETUP_BOARD_ENABLED_ROW,
  RUNNER_SETUP_DESKTOP_MIN_WIDTH,
  RUNNER_SETUP_MAX_CONCURRENCY,
  RUNNER_SETUP_MAX_GLOBAL_CONCURRENCY,
  RUNNER_SETUP_MIN_CONCURRENCY,
  applyModelCatalogToRunnerSetup,
  buildRunnerSetupLocalConfig,
  createRunnerSetupState,
  handleRunnerSetupKey,
  handleRunnerSetupMouse,
  hydrateRunnerSetupState,
  orderAgentsForSelector,
  renderRunnerSetupKeyHints,
  renderRunnerSetupStatusLine,
  renderRunnerSetupView,
  renderRunnerSetupViewWithLayout,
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

const SAMPLE_CONTENT_BOARD: BoardSnapshot['board'] = {
  id: 'board-cnt',
  name: 'Content',
  key: 'CNT',
  roles: ['writer', 'editor'],
  stage_order: ['Ideas', 'Drafting', 'Review', 'Published'],
  statuses: {
    Ideas: { kind: 'waiting', role: null },
    Drafting: { kind: 'claimable', role: 'writer' },
    Review: { kind: 'claimable', role: 'editor' },
    Published: { kind: 'completed', role: null },
  },
}

const SAMPLE_OPS_BOARD: BoardSnapshot['board'] = {
  id: 'board-ops',
  name: 'Operations',
  key: 'OPS',
  roles: ['operator'],
  stage_order: ['Queue', 'Running', 'Done'],
  statuses: {
    Queue: { kind: 'claimable', role: 'operator' },
    Running: { kind: 'working', role: null },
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

function makeMouseClick(x: number, y: number): TuiMouseEvent {
  return {
    type: 'click',
    button: 'left',
    x,
    y,
    screenX: x,
    screenY: y,
    width: 100,
    height: 28,
    shift: false,
    alt: false,
    ctrl: false,
  }
}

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

  it('starts unconfigured boards OFF with suggested defaults and preserves existing enabled/disabled settings when configured', () => {
    const fresh = createRunnerSetupState({
      board: SAMPLE_BOARD,
      workspaceConfig: EMPTY_WORKSPACE_CONFIG,
      agents: SAMPLE_AGENTS,
      returnView: 'workers',
      initialNotice: NO_ENABLED_BOARDS_NOTICE,
    })

    expect(fresh.returnView).toBe('workers')
    expect(fresh.usedFallbackRoles).toBe(false)
    expect(fresh.boards[0]?.enabled).toBe(false)
    expect(fresh.focusedRow).toBe(RUNNER_SETUP_BOARD_ENABLED_ROW)
    expect(fresh.validationNotice).toBe(NO_ENABLED_BOARDS_NOTICE)
    // Nothing auto-enabled on fresh unconfigured board
    expect(fresh.roles).toEqual([
      {
        role: 'developer',
        enabled: false,
        agent: 'antigravity',
        maxConcurrency: 1,
        worktree: true,
        wasConfigured: false,
      },
      {
        role: 'reviewer',
        enabled: false,
        agent: 'antigravity',
        maxConcurrency: 1,
        worktree: true,
        wasConfigured: false,
      },
    ])
    expect(fresh.permissions).toBe('auto')
    expect(fresh.globalMaxConcurrency).toBeNull()

    const existingConfig = mergeWorkspaceConfigs(undefined, {
      default_agent: 'pi',
      runner: {
        permissions: 'prompt',
        max_concurrency: 3,
        boards: {
          'board-eng': {
            enabled: true,
            roles: {
              developer: {
                enabled: true,
                agent: 'antigravity',
                max_concurrency: 3,
                worktree: false,
              },
              reviewer: { enabled: false, agent: 'pi', max_concurrency: 2, worktree: false },
            },
          },
        },
      },
    })
    const existing = createRunnerSetupState({
      board: SAMPLE_BOARD,
      boards: [SAMPLE_BOARD, SAMPLE_CONTENT_BOARD],
      workspaceConfig: existingConfig,
      agents: SAMPLE_AGENTS,
    })

    expect(existing.boards[0]?.enabled).toBe(true)
    expect(existing.boards[1]?.enabled).toBe(false)
    expect(existing.roles).toEqual([
      {
        role: 'developer',
        enabled: true,
        agent: 'antigravity',
        maxConcurrency: 3,
        worktree: false,
        wasConfigured: true,
      },
      {
        role: 'reviewer',
        enabled: false,
        agent: 'pi',
        maxConcurrency: 2,
        worktree: false,
        wasConfigured: true,
      },
    ])
    expect(existing.permissions).toBe('prompt')
    expect(existing.globalMaxConcurrency).toBe(3)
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

  it('supports desktop keyboard editing across board tabs, board/role enabled toggles, concurrency, worktree, permissions, global cap, and agent picker', () => {
    let setup = createRunnerSetupState({
      board: SAMPLE_BOARD,
      boards: [SAMPLE_BOARD, SAMPLE_CONTENT_BOARD, SAMPLE_OPS_BOARD],
      workspaceConfig: EMPTY_WORKSPACE_CONFIG,
      agents: SAMPLE_AGENTS,
    })

    // Initially on Board Enabled row (-1), toggle ENG board ON with Space
    expect(setup.focusedRow).toBe(RUNNER_SETUP_BOARD_ENABLED_ROW)
    setup = handleRunnerSetupKey(setup, ' ', { width: 120 }).state
    expect(setup.boards[0]?.enabled).toBe(true)

    // Move down to developer role row (0), toggle role ON with Space
    setup = handleRunnerSetupKey(setup, 'j', { width: 120 }).state
    expect(setup.focusedRow).toBe(0)
    expect(setup.focusedCol).toBe('enabled')
    setup = handleRunnerSetupKey(setup, ' ', { width: 120 }).state
    expect(setup.roles[0]?.enabled).toBe(true)

    // Tab to agent, right arrow cycles agent from antigravity -> pi
    setup = handleRunnerSetupKey(setup, '\t', { width: 120 }).state
    expect(setup.focusedCol).toBe('agent')
    setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 120 }).state
    expect(setup.roles[0]?.agent).toBe('pi')

    // Tab moves to model, then thinking, then concurrency
    setup = handleRunnerSetupKey(setup, '\t', { width: 120 }).state
    expect(setup.focusedCol).toBe('model')
    setup = handleRunnerSetupKey(setup, '\t', { width: 120 }).state
    expect(setup.focusedCol).toBe('thinking')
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

    // Switch to Content board with ']', enable CNT board and writer role via agent picker
    setup = handleRunnerSetupKey(setup, ']', { width: 120 }).state
    expect(setup.boardKey).toBe('CNT')
    expect(setup.boards[1]?.enabled).toBe(false)
    setup = handleRunnerSetupKey(setup, 'k', { width: 120 }).state
    expect(setup.focusedRow).toBe(RUNNER_SETUP_BOARD_ENABLED_ROW)
    setup = handleRunnerSetupKey(setup, ' ', { width: 120 }).state
    expect(setup.boards[1]?.enabled).toBe(true)

    setup = handleRunnerSetupKey(setup, 'j', { width: 120 }).state
    setup = handleRunnerSetupKey(setup, ' ', { width: 120 }).state // enable writer
    expect(setup.roles[0]?.enabled).toBe(true)
    setup = handleRunnerSetupKey(setup, '\t', { width: 120 }).state // agent col
    setup = handleRunnerSetupKey(setup, ' ', { width: 120 }).state // open agent picker
    expect(setup.agentPicker).not.toBeNull()
    setup = handleRunnerSetupKey(setup, 'j', { width: 120 }).state // pi
    setup = handleRunnerSetupKey(setup, '\r', { width: 120 }).state
    expect(setup.agentPicker).toBeNull()
    expect(setup.roles[0]?.agent).toBe('pi')

    // Move down to Permissions (row 2) and Global max concurrency (row 3)
    setup = handleRunnerSetupKey(setup, 'j', { width: 120 }).state // editor (row 1)
    setup = handleRunnerSetupKey(setup, 'j', { width: 120 }).state // permissions (row 2)
    expect(setup.focusedRow).toBe(2)
    setup = handleRunnerSetupKey(setup, ' ', { width: 120 }).state
    expect(setup.permissions).toBe('prompt')

    setup = handleRunnerSetupKey(setup, 'j', { width: 120 }).state // global cap (row 3)
    expect(setup.focusedRow).toBe(3)
    setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 120 }).state // unlimited -> 1
    setup = handleRunnerSetupKey(setup, '+', { width: 120 }).state // 1 -> 2
    setup = handleRunnerSetupKey(setup, '+', { width: 120 }).state // 2 -> 3
    expect(setup.globalMaxConcurrency).toBe(3)
    setup = handleRunnerSetupKey(setup, '-', { width: 120 }).state // 3 -> 2
    expect(setup.globalMaxConcurrency).toBe(2)

    // Enter emits Save & Start; s emits Save only; Esc emits Cancel
    const saveStart = handleRunnerSetupKey(setup, '\r', { width: 120 })
    expect(saveStart.action).toEqual({ type: 'save', startRunner: true })
    const saveOnly = handleRunnerSetupKey(setup, 's', { width: 120 })
    expect(saveOnly.action).toEqual({ type: 'save', startRunner: false })
    const cancel = handleRunnerSetupKey(setup, '\u001b', { width: 120 })
    expect(cancel.action).toEqual({ type: 'cancel' })
  })

  it('steps through stacked fields sequentially with j/k on narrow phone widths (< 88 cols)', () => {
    let setup = createRunnerSetupState({
      board: SAMPLE_BOARD,
      workspaceConfig: EMPTY_WORKSPACE_CONFIG,
      agents: SAMPLE_AGENTS,
    })

    // Start on board_enabled (-1) -> row 0 enabled -> agent -> model -> thinking -> concurrency -> worktree -> row 1 enabled
    expect(setup.focusedRow).toBe(RUNNER_SETUP_BOARD_ENABLED_ROW)
    setup = handleRunnerSetupKey(setup, 'j', { width: 42 }).state
    expect({ row: setup.focusedRow, col: setup.focusedCol }).toEqual({ row: 0, col: 'enabled' })
    setup = handleRunnerSetupKey(setup, 'j', { width: 42 }).state
    expect({ row: setup.focusedRow, col: setup.focusedCol }).toEqual({ row: 0, col: 'agent' })
    setup = handleRunnerSetupKey(setup, 'j', { width: 42 }).state
    expect({ row: setup.focusedRow, col: setup.focusedCol }).toEqual({ row: 0, col: 'model' })
    setup = handleRunnerSetupKey(setup, 'j', { width: 42 }).state
    expect({ row: setup.focusedRow, col: setup.focusedCol }).toEqual({ row: 0, col: 'thinking' })
    setup = handleRunnerSetupKey(setup, 'j', { width: 42 }).state
    expect({ row: setup.focusedRow, col: setup.focusedCol }).toEqual({ row: 0, col: 'concurrency' })
    setup = handleRunnerSetupKey(setup, 'j', { width: 42 }).state
    expect({ row: setup.focusedRow, col: setup.focusedCol }).toEqual({ row: 0, col: 'worktree' })
    setup = handleRunnerSetupKey(setup, 'j', { width: 42 }).state
    expect({ row: setup.focusedRow, col: setup.focusedCol }).toEqual({ row: 1, col: 'enabled' })

    // Up goes back to row 0 worktree
    setup = handleRunnerSetupKey(setup, 'k', { width: 42 }).state
    expect({ row: setup.focusedRow, col: setup.focusedCol }).toEqual({ row: 0, col: 'worktree' })
  })

  it('shows inline amber validation notice when zero boards/roles are enabled and allows Save only when disabling previously configured boards', () => {
    const fresh = createRunnerSetupState({
      board: SAMPLE_BOARD,
      boards: [SAMPLE_BOARD, SAMPLE_CONTENT_BOARD],
      workspaceConfig: EMPTY_WORKSPACE_CONFIG,
      agents: SAMPLE_AGENTS,
    })

    const attemptEnter = handleRunnerSetupKey(fresh, '\r', { width: 100 })
    expect(attemptEnter.action).toEqual({ type: 'none' })
    expect(attemptEnter.state.validationNotice).toBe(NO_ENABLED_BOARDS_NOTICE)

    const attemptSaveOnly = handleRunnerSetupKey(attemptEnter.state, 's', { width: 100 })
    expect(attemptSaveOnly.action).toEqual({ type: 'none' })
    expect(attemptSaveOnly.state.validationNotice).toBe(NO_ENABLED_BOARDS_NOTICE)

    // When a board was previously configured and user toggles it OFF, 's' saves the muted state
    // while preserving saved values, whereas Enter (Save & Start) still refuses to start with zero enabled.
    const existingConfig = mergeWorkspaceConfigs(undefined, {
      runner: {
        boards: {
          'board-eng': {
            enabled: true,
            roles: {
              developer: { agent: 'antigravity', max_concurrency: 2, worktree: false },
            },
          },
        },
      },
    })
    let configured = createRunnerSetupState({
      board: SAMPLE_BOARD,
      workspaceConfig: existingConfig,
      agents: SAMPLE_AGENTS,
    })
    configured = handleRunnerSetupKey(configured, 'k', { width: 100 }).state
    configured = handleRunnerSetupKey(configured, ' ', { width: 100 }).state // disable board
    expect(configured.boards[0]?.enabled).toBe(false)

    const saveStartDisabled = handleRunnerSetupKey(configured, '\r', { width: 100 })
    expect(saveStartDisabled.action).toEqual({ type: 'none' })
    expect(saveStartDisabled.state.validationNotice).toBe(NO_ENABLED_BOARDS_NOTICE)

    const saveOnlyDisabled = handleRunnerSetupKey(configured, 's', { width: 100 })
    expect(saveOnlyDisabled.action).toEqual({ type: 'save', startRunner: false })
  })

  it('requires inline confirmation only for missing binaries on enabled boards & roles', () => {
    let setup = createRunnerSetupState({
      board: SAMPLE_BOARD,
      workspaceConfig: EMPTY_WORKSPACE_CONFIG,
      agents: SAMPLE_AGENTS,
    })
    // Enable board + developer role, cycle developer to 'codex' (missing binary on PATH)
    setup = handleRunnerSetupKey(setup, ' ', { width: 100 }).state // enable board
    setup = handleRunnerSetupKey(setup, 'j', { width: 100 }).state // row 0 enabled
    setup = handleRunnerSetupKey(setup, ' ', { width: 100 }).state // enable developer
    setup = handleRunnerSetupKey(setup, '\t', { width: 100 }).state // agent col
    setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 100 }).state // pi
    setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 100 }).state // skip (auto-disables role)
    setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 100 }).state // codex (missing)
    setup = handleRunnerSetupKey(setup, '\u001b[Z', { width: 100 }).state // back to enabled col
    setup = handleRunnerSetupKey(setup, ' ', { width: 100 }).state // re-enable developer with codex
    expect(setup.roles[0]?.agent).toBe('codex')
    expect(setup.roles[0]?.enabled).toBe(true)

    const firstAttempt = handleRunnerSetupKey(setup, '\r', { width: 100 })
    expect(firstAttempt.action).toEqual({ type: 'none' })
    expect(firstAttempt.state.confirmMissingBinaries).toEqual({
      mode: 'save_and_start',
      missingAgents: [
        {
          boardId: 'board-eng',
          boardKey: 'ENG',
          role: 'developer',
          agent: 'codex',
          binary: 'codex',
        },
      ],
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

  it('builds multi-board local config preserving disabled role/board values, global cap, cooldown, and untouched boards', () => {
    const shared = {
      project_id: 'proj-1',
      runner: {
        max_concurrency: 4,
        boards: {
          'board-eng': {
            roles: {
              developer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
              reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
            },
          },
        },
      },
    }
    const local = {
      runner: {
        cooldown_ms: 42_000,
        boards: {
          'board-other': {
            name: 'Other',
            roles: { qa: { agent: 'pi', max_concurrency: 1, worktree: true } },
          },
        },
      },
    }
    const loaded: LoadedWorkspaceConfig = {
      rootDir: '/tmp/repo',
      shared,
      local,
      config: mergeWorkspaceConfigs(shared, local),
    }

    let setup = createRunnerSetupState({
      board: SAMPLE_BOARD,
      boards: [SAMPLE_BOARD, SAMPLE_CONTENT_BOARD, SAMPLE_OPS_BOARD],
      workspaceConfig: loaded.config,
      agents: SAMPLE_AGENTS,
    })

    // On ENG: customize developer (enabled, 2 slots, shared worktree), disable reviewer while preserving saved values
    setup.roles[0] = {
      role: 'developer',
      enabled: true,
      agent: 'antigravity',
      maxConcurrency: 2,
      worktree: false,
      wasConfigured: true,
    }
    setup.roles[1] = {
      role: 'reviewer',
      enabled: false,
      agent: 'pi',
      maxConcurrency: 3,
      worktree: false,
      wasConfigured: true,
    }

    // Switch to CNT: enable board + writer role
    setup = handleRunnerSetupKey(setup, ']', { width: 100 }).state
    setup = handleRunnerSetupKey(setup, 'k', { width: 100 }).state // -1 board enabled
    setup = handleRunnerSetupKey(setup, ' ', { width: 100 }).state // enable CNT
    setup = handleRunnerSetupKey(setup, 'j', { width: 100 }).state // writer
    setup = handleRunnerSetupKey(setup, ' ', { width: 100 }).state // enable writer
    // Leave OPS untouched (OFF)
    setup.permissions = 'prompt'
    setup.globalMaxConcurrency = null // override shared cap 4 -> unlimited

    const { localConfig, resolvedConfig } = buildRunnerSetupLocalConfig(setup, loaded)
    expect(localConfig.runner?.cooldown_ms).toBe(42_000)
    expect(localConfig.runner?.permissions).toBe('prompt')
    expect(localConfig.runner?.max_concurrency).toBeNull()
    expect(resolvedConfig.runner.max_concurrency).toBeUndefined()
    expect(localConfig.runner?.boards?.['board-other']).toBeDefined()
    expect(localConfig.runner?.boards?.['board-ops']).toBeUndefined()
    // Disabled reviewer preserves its saved settings in localConfig!
    expect(localConfig.runner?.boards?.['board-eng']?.roles?.['reviewer']).toEqual({
      enabled: false,
      agent: 'pi',
      max_concurrency: 3,
      worktree: false,
    })
    // Resolved enabled roles exclude disabled reviewer but include enabled ENG developer + CNT writer
    expect(resolveBoardRunnerRoles(resolvedConfig, 'board-eng')).toEqual({
      developer: { agent: 'antigravity', max_concurrency: 2, worktree: false },
    })
    const enabledBoards = resolveEnabledRunnerBoards(resolvedConfig)
    expect(Object.keys(enabledBoards).toSorted()).toEqual(['board-cnt', 'board-eng', 'board-other'])
  })

  it('supports mouse clicks on board tabs, board enabled toggle, role toggles, permissions, and global concurrency', () => {
    const setup = createRunnerSetupState({
      board: SAMPLE_BOARD,
      boards: [SAMPLE_BOARD, SAMPLE_CONTENT_BOARD, SAMPLE_OPS_BOARD],
      workspaceConfig: EMPTY_WORKSPACE_CONFIG,
      agents: SAMPLE_AGENTS,
    })
    const palette = createTuiPalette('truecolor', 'dark')
    const rendered = renderRunnerSetupViewWithLayout(setup, {
      width: 100,
      height: 20,
      palette,
      originY: 0,
    })

    // Click second board tab ([○ CNT])
    expect(rendered.hitMap.boardTabs.length).toBe(3)
    const cntTab = rendered.hitMap.boardTabs[1]!
    const switched = handleRunnerSetupMouse(
      setup,
      makeMouseClick(cntTab.rect.x + 1, cntTab.rect.y),
      rendered.hitMap,
    )
    expect(switched.handled).toBe(true)
    expect(switched.state.boardKey).toBe('CNT')

    // Re-render on CNT and click board enabled toggle + global max concurrency
    const renderedCnt = renderRunnerSetupViewWithLayout(switched.state, {
      width: 100,
      height: 20,
      palette,
      originY: 0,
    })
    expect(renderedCnt.hitMap.boardEnabledRect).toBeDefined()
    const toggledBoard = handleRunnerSetupMouse(
      switched.state,
      makeMouseClick(
        renderedCnt.hitMap.boardEnabledRect!.x + 2,
        renderedCnt.hitMap.boardEnabledRect!.y,
      ),
      renderedCnt.hitMap,
    )
    expect(toggledBoard.state.boards[1]?.enabled).toBe(true)

    expect(renderedCnt.hitMap.globalConcurrencyRect).toBeDefined()
    expect(renderedCnt.hitMap.globalConcurrencyDecrementRect).toBeDefined()
    expect(renderedCnt.hitMap.globalConcurrencyIncrementRect).toBeDefined()
    // Clicking the row label focuses the row without unexpectedly incrementing
    const focusedGlobal = handleRunnerSetupMouse(
      toggledBoard.state,
      makeMouseClick(
        renderedCnt.hitMap.globalConcurrencyRect!.x + 2,
        renderedCnt.hitMap.globalConcurrencyRect!.y,
      ),
      renderedCnt.hitMap,
    )
    expect(focusedGlobal.state.globalMaxConcurrency).toBeNull()
    expect(focusedGlobal.state.focusedRow).toBe(toggledBoard.state.roles.length + 1)

    // Clicking ▶ increments from unlimited -> 1, and clicking ◀ decrements back to unlimited
    const incrementedGlobal = handleRunnerSetupMouse(
      focusedGlobal.state,
      makeMouseClick(
        renderedCnt.hitMap.globalConcurrencyIncrementRect!.x + 1,
        renderedCnt.hitMap.globalConcurrencyIncrementRect!.y,
      ),
      renderedCnt.hitMap,
    )
    expect(incrementedGlobal.state.globalMaxConcurrency).toBe(1)

    const renderedAfterInc = renderRunnerSetupViewWithLayout(incrementedGlobal.state, {
      width: 100,
      height: 20,
      palette,
      originY: 0,
    })
    const decrementedGlobal = handleRunnerSetupMouse(
      incrementedGlobal.state,
      makeMouseClick(
        renderedAfterInc.hitMap.globalConcurrencyDecrementRect!.x,
        renderedAfterInc.hitMap.globalConcurrencyDecrementRect!.y,
      ),
      renderedAfterInc.hitMap,
    )
    expect(decrementedGlobal.state.globalMaxConcurrency).toBeNull()
  })

  it('renders cleanly within width across 120x36, 72x24, 52x24, and 42x24 (multi-board tabs horizontally scrollable & single-board restrained)', () => {
    const setupMulti = createRunnerSetupState({
      board: SAMPLE_BOARD,
      boards: [
        SAMPLE_BOARD,
        SAMPLE_CONTENT_BOARD,
        SAMPLE_OPS_BOARD,
        { id: 'b-mkt', name: 'Marketing', key: 'MKT', roles: ['marketer'], statuses: {} },
        { id: 'b-sup', name: 'Support', key: 'SUP', roles: ['agent'], statuses: {} },
        { id: 'b-des', name: 'Design', key: 'DES', roles: ['designer'], statuses: {} },
      ],
      workspaceConfig: EMPTY_WORKSPACE_CONFIG,
      agents: SAMPLE_AGENTS,
    })
    const viewports = [
      { width: 140, height: 36, mode: 'desktop' },
      { width: 90, height: 28, mode: 'desktop' },
      { width: 60, height: 28, mode: 'narrow' },
      { width: 42, height: 28, mode: 'narrow' },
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
        const lines = renderRunnerSetupView(setupMulti, {
          width: vp.width,
          height: vp.height - 6,
          palette,
        })
        const statusLine = renderRunnerSetupStatusLine(setupMulti, vp.width, palette)
        const hintsLine = renderRunnerSetupKeyHints(setupMulti, vp.width, palette)

        for (const line of [...lines, statusLine, hintsLine]) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(vp.width)
        }

        const plain = lines.map(stripAnsi).join('\n')
        expect(plain).toContain('Runner Setup')
        expect(plain).toContain('ENG')
        expect(plain).toContain('Detected:')
        expect(plain).toContain('developer')
        expect(plain).toContain('Permissions')

        if (vp.mode === 'desktop') {
          expect(plain).toContain('Model')
          expect(plain).toContain('Thinking')
          expect(plain).toContain('Slots')
          expect(plain).toContain('Worktree')
          expect(plain).toContain('Runner defaults')
          expect(plain).toContain('Global max concurrency')
        } else {
          expect(plain).toContain('Agent:')
          expect(plain).toContain('Model:')
          expect(plain).toContain('Thinking:')
          expect(plain).toContain('Slots:')
        }
        expect(stripAnsi(hintsLine)).toContain('[Enter] Save & Start')
        expect(stripAnsi(hintsLine)).toContain('[s] Save')
        expect(stripAnsi(hintsLine)).toContain('[Esc]')
      }
    }

    // Single-board restraint: omits multi-board tab strip `[○ ENG]`
    const setupSingle = createRunnerSetupState({
      board: SAMPLE_BOARD,
      workspaceConfig: EMPTY_WORKSPACE_CONFIG,
      agents: SAMPLE_AGENTS,
    })
    const singlePlain = renderRunnerSetupView(setupSingle, {
      width: 100,
      height: 24,
      palette: createTuiPalette('truecolor', 'dark'),
    })
      .map(stripAnsi)
      .join('\n')
    expect(singlePlain).not.toContain('[/] boards')
    expect(singlePlain).toContain('Global max concurrency')

    // Inline agent picker overlay fits strictly within 42x24 and 120x36
    let withPicker = handleRunnerSetupKey(setupSingle, 'j', { width: 42 }).state // row 0 enabled
    withPicker = handleRunnerSetupKey(withPicker, 'j', { width: 42 }).state // row 0 agent
    withPicker = handleRunnerSetupKey(withPicker, ' ', { width: 42 }).state
    for (const width of [42, 52, 120]) {
      const palette = createTuiPalette('truecolor', 'dark')
      const pickerLines = renderRunnerSetupView(withPicker, { width, height: 14, palette })
      for (const line of pickerLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
      expect(pickerLines.map(stripAnsi).join('\n')).toContain('Select Agent')
    }
  })

  it('integrates cleanly with CockpitState handleCockpitKey, handleCockpitMouse, and renderCockpitFrame', () => {
    const existingConfig = mergeWorkspaceConfigs(undefined, {
      runner: {
        boards: {
          'board-eng': {
            enabled: true,
            roles: {
              developer: { agent: 'antigravity', max_concurrency: 1, worktree: true },
            },
          },
        },
      },
    })
    const setup = createRunnerSetupState({
      board: SAMPLE_BOARD,
      boards: [SAMPLE_BOARD, SAMPLE_CONTENT_BOARD],
      workspaceConfig: existingConfig,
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

    const frame100 = renderCockpitFrame(state, {
      width: 100,
      height: 28,
      color: 'truecolor',
      theme: 'dark',
    })
    expect(frame100.hitMap.runnerSetupHitMap?.boardTabs.length).toBe(2)
    const cntTabRect = frame100.hitMap.runnerSetupHitMap!.boardTabs[1]!.rect
    const clickedTab = handleCockpitMouse(
      state,
      makeMouseClick(cntTabRect.x + 1, cntTabRect.y),
      frame100.hitMap,
    )
    expect(clickedTab.handled).toBe(true)
    expect(clickedTab.state.runnerSetup?.boardKey).toBe('CNT')

    const toggledTheme = handleCockpitKey(state, 'T', { width: 42 })
    expect(toggledTheme.action).toEqual({ type: 'toggle_theme' })

    const saved = handleCockpitKey(state, '\r', { width: 120 })
    expect(saved.action).toEqual({ type: 'runner_setup_save', startRunner: true })

    const cancelled = handleCockpitKey(state, '\u001b', { width: 120 })
    expect(cancelled.action).toEqual({ type: 'runner_setup_cancel' })
    expect(cancelled.state.runnerSetup).toBeNull()
    expect(cancelled.state.activeView).toBe('workers')
  })

  it('hydrateRunnerSetupState preserves defaults-row focus offsets and clamps role focus and agentPicker indices', () => {
    const emptyConfig = mergeWorkspaceConfigs(undefined, undefined)
    const unhydratedCnt: BoardSnapshot['board'] = {
      id: 'board-cnt',
      name: 'Content',
      key: 'CNT',
      roles: [],
      stage_order: [],
      statuses: {},
    }
    const hydratedManyCnt: BoardSnapshot['board'] = {
      id: 'board-cnt',
      name: 'Content',
      key: 'CNT',
      roles: ['writer', 'editor', 'designer', 'publisher'],
      stage_order: ['Ready', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: 'writer' },
        Done: { kind: 'completed', role: null },
      },
    }
    const hydratedSingleCnt: BoardSnapshot['board'] = {
      id: 'board-cnt',
      name: 'Content',
      key: 'CNT',
      roles: ['writer'],
      stage_order: ['Ready', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: 'writer' },
        Done: { kind: 'completed', role: null },
      },
    }
    const hydratedReorderedCnt: BoardSnapshot['board'] = {
      id: 'board-cnt',
      name: 'Content',
      key: 'CNT',
      roles: ['writer', 'editor', 'reviewer'],
      stage_order: ['Ready', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: 'writer' },
        Done: { kind: 'completed', role: null },
      },
    }

    const initial = createRunnerSetupState({
      board: SAMPLE_BOARD,
      boards: [SAMPLE_BOARD, unhydratedCnt],
      initialBoardId: 'board-cnt',
      workspaceConfig: emptyConfig,
      agents: SAMPLE_AGENTS,
    })
    expect(initial.usedFallbackRoles).toBe(true)
    expect(initial.roles.map((r) => r.role)).toEqual(['developer', 'reviewer'])

    const refreshedMany = createRunnerSetupState({
      board: SAMPLE_BOARD,
      boards: [SAMPLE_BOARD, hydratedManyCnt],
      initialBoardId: 'board-cnt',
      workspaceConfig: emptyConfig,
      agents: SAMPLE_AGENTS,
    })
    const refreshedSingle = createRunnerSetupState({
      board: SAMPLE_BOARD,
      boards: [SAMPLE_BOARD, hydratedSingleCnt],
      initialBoardId: 'board-cnt',
      workspaceConfig: emptyConfig,
      agents: SAMPLE_AGENTS,
    })
    const refreshedReordered = createRunnerSetupState({
      board: SAMPLE_BOARD,
      boards: [SAMPLE_BOARD, hydratedReorderedCnt],
      initialBoardId: 'board-cnt',
      workspaceConfig: emptyConfig,
      agents: SAMPLE_AGENTS,
    })

    // 1. Permissions row (offset +0) and Global max concurrency row (offset +1) stay anchored when roles grow (2 -> 4)
    const onPermissions = hydrateRunnerSetupState({ ...initial, focusedRow: 2 }, refreshedMany)
    expect(onPermissions.roles.length).toBe(4)
    expect(onPermissions.focusedRow).toBe(4)

    const onGlobalMax = hydrateRunnerSetupState({ ...initial, focusedRow: 3 }, refreshedMany)
    expect(onGlobalMax.focusedRow).toBe(5)

    // 2. Defaults rows also stay anchored when roles shrink (2 -> 1)
    const shrunkPermissions = hydrateRunnerSetupState(
      { ...initial, focusedRow: 2 },
      refreshedSingle,
    )
    expect(shrunkPermissions.roles.length).toBe(1)
    expect(shrunkPermissions.focusedRow).toBe(1)

    const shrunkGlobalMax = hydrateRunnerSetupState({ ...initial, focusedRow: 3 }, refreshedSingle)
    expect(shrunkGlobalMax.focusedRow).toBe(2)

    // 3. Role row index beyond hydrated length clamps to roles.length - 1, and agentPicker closes if fallback role disappeared
    const shrunkRoleWithPicker = hydrateRunnerSetupState(
      {
        ...initial,
        focusedRow: 1,
        focusedCol: 'agent',
        agentPicker: { boardIndex: 1, roleIndex: 1, selectedIndex: 0, scrollOffset: 0 },
      },
      refreshedSingle,
    )
    expect(shrunkRoleWithPicker.focusedRow).toBe(0)
    expect(shrunkRoleWithPicker.agentPicker).toBeNull()

    // 4. When the targeted role still exists at a new index on the hydrated board, agentPicker tracks its new roleIndex
    const remappedPicker = hydrateRunnerSetupState(
      {
        ...initial,
        focusedRow: 1,
        focusedCol: 'agent',
        agentPicker: { boardIndex: 1, roleIndex: 1, selectedIndex: 1, scrollOffset: 0 },
      },
      refreshedReordered,
    )
    expect(remappedPicker.agentPicker).toEqual({
      boardIndex: 1,
      roleIndex: 2,
      selectedIndex: 1,
      scrollOffset: 0,
    })
  })

  it('adds section rhythm in desktop/narrow Runner Setup, eliminates Agent Picker double-border collision, and keeps shifted hit-maps exact (ENG-332)', () => {
    const emptyConfig = mergeWorkspaceConfigs(undefined, undefined)
    const setup = createRunnerSetupState({
      board: SAMPLE_BOARD,
      boards: [
        SAMPLE_BOARD,
        {
          id: 'board-cnt',
          name: 'Content',
          key: 'CNT',
          roles: ['writer'],
          stage_order: ['Ready', 'Done'],
          statuses: { Ready: { kind: 'claimable', role: 'writer' } },
        },
      ],
      workspaceConfig: emptyConfig,
      agents: SAMPLE_AGENTS,
    })
    const baseState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: SAMPLE_BOARD.id,
      snapshot: { board: SAMPLE_BOARD, tasks: [] },
      runnerSetup: setup,
    })

    // 1. Desktop (120x30): 1-col outer margin, top clearance below switcher, spacer between [x] Enabled and table header
    const desktopFrame = renderCockpitFrame(baseState, {
      width: 120,
      height: 30,
      color: 'none',
    })
    const desktopPlain = desktopFrame.lines.map(stripAnsi)
    const rsHit = desktopFrame.hitMap.runnerSetupHitMap!
    const enabledY = rsHit.boardEnabledRect!.y
    expect(desktopPlain[enabledY]).toContain('Disabled · Engineering')
    expect(desktopPlain[enabledY + 1]?.trim()).toBe('') // spacer between Enabled toggle and table header
    expect(desktopPlain[enabledY + 2]).toContain('Role')
    expect(rsHit.roleRows[0]!.rowRect.x).toBe(1) // shifted by 1-col outer margin

    // Clicking boardEnabledRect toggles board enabled cleanly
    const toggledBoard = handleCockpitMouse(
      baseState,
      makeMouseClick(rsHit.boardEnabledRect!.x + 3, rsHit.boardEnabledRect!.y),
      desktopFrame.hitMap,
    )
    expect(toggledBoard.handled).toBe(true)
    expect(toggledBoard.state.runnerSetup?.boards[0]?.enabled).toBe(true)

    // 2. Narrow (42x28): spacer after Enabled toggle + spacer & labeled `Runner defaults` rule before Permissions
    const narrowFrame = renderCockpitFrame(baseState, {
      width: 42,
      height: 28,
      color: 'none',
    })
    const narrowPlain = narrowFrame.lines.map(stripAnsi)
    const narrowEnabledY = narrowFrame.hitMap.runnerSetupHitMap!.boardEnabledRect!.y
    expect(narrowPlain[narrowEnabledY + 1]?.trim()).toBe('')
    const defaultsRuleIdx = narrowPlain.findIndex((l) => l.includes('Runner defaults'))
    expect(defaultsRuleIdx).toBeGreaterThan(narrowEnabledY + 2)
    expect(narrowPlain[defaultsRuleIdx - 1]?.trim()).toBe('')

    // 3. Agent Picker: no double-border collision (`────` directly above `┌─ Select Agent ─┐`), centered <= 82 cols, exact click targets
    const pickerState = {
      ...baseState,
      runnerSetup: {
        ...setup,
        agentPicker: { boardIndex: 0, roleIndex: 0, selectedIndex: 0, scrollOffset: 0 },
      },
    }
    const pickerFrame = renderCockpitFrame(pickerState, {
      width: 120,
      height: 30,
      color: 'none',
    })
    const pickerPlain = pickerFrame.lines.map(stripAnsi)
    const pickerTopY = pickerPlain.findIndex((l) => l.includes('┌─ Select Agent'))
    expect(pickerTopY).toBeGreaterThan(5)
    expect(pickerPlain[pickerTopY - 1]?.trim()).toBe('') // blank breathing row above dialog, never `────────`
    expect(pickerPlain.slice(4, pickerTopY).some((l) => /^ ─+ $/.test(l))).toBe(false)
    const topBorderTrimmed = pickerPlain[pickerTopY]!.trim()
    expect(visibleWidth(topBorderTrimmed)).toBeLessThanOrEqual(82)

    const secondChoice = pickerFrame.hitMap.runnerSetupHitMap!.agentPickerRows![1]!
    expect(secondChoice.rect.x).toBeGreaterThan(2) // centered + outer margin shifted
    const picked = handleCockpitMouse(
      pickerState,
      makeMouseClick(secondChoice.rect.x + 2, secondChoice.rect.y),
      pickerFrame.hitMap,
    )
    expect(picked.handled).toBe(true)
    expect(picked.state.runnerSetup?.agentPicker).toBeNull()
    expect(picked.state.runnerSetup?.roles[0]?.agent).toBe(setup.agentChoices[1])
  })

  it('preserves configured per-role model across Runner Setup edits and config.local.json saves', () => {
    const shared = {
      project_id: 'proj-1',
      runner: {
        boards: {
          'board-cnt': {
            name: 'Content',
            enabled: true,
            roles: {
              writer: { agent: 'claude-code', model: 'opus', max_concurrency: 1, worktree: false },
              editor: {
                agent: 'antigravity',
                model: 'gemini-neon',
                max_concurrency: 1,
                worktree: false,
              },
            },
          },
        },
      },
    }
    const local = {
      runner: {
        boards: {
          'board-cnt': {
            enabled: true,
            roles: {
              // Local override of shared model + local-only model on a third role
              editor: { model: 'gemini-pro' },
              researcher: { agent: 'pi', model: 'grok-4', max_concurrency: 1, worktree: false },
            },
          },
        },
      },
    }
    const loaded: LoadedWorkspaceConfig = {
      rootDir: '/tmp/repo',
      shared,
      local,
      config: mergeWorkspaceConfigs(shared, local),
    }

    const contentBoard: BoardSnapshot['board'] = {
      ...SAMPLE_CONTENT_BOARD,
      roles: ['writer', 'editor', 'researcher'],
    }

    let setup = createRunnerSetupState({
      board: contentBoard,
      workspaceConfig: loaded.config,
      agents: SAMPLE_AGENTS,
    })

    // Drafts carry configured models from shared + local overrides
    expect(setup.roles.map((r) => ({ role: r.role, model: r.model }))).toEqual([
      { role: 'writer', model: 'opus' },
      { role: 'editor', model: 'gemini-pro' },
      { role: 'researcher', model: 'grok-4' },
    ])

    // Edit writer concurrency (+) and disable researcher ([Space] on enabled col) — model must stay intact!
    setup = handleRunnerSetupKey(setup, '+', { width: 100 }).state // writer concurrency 1 -> 2
    setup = handleRunnerSetupKey(setup, 'j', { width: 100 }).state // editor
    setup = handleRunnerSetupKey(setup, 'j', { width: 100 }).state // researcher
    setup = handleRunnerSetupKey(setup, ' ', { width: 100 }).state // disable researcher

    expect(setup.roles[0]?.model).toBe('opus')
    expect(setup.roles[1]?.model).toBe('gemini-pro')
    expect(setup.roles[2]?.enabled).toBe(false)
    expect(setup.roles[2]?.model).toBe('grok-4')

    const { localConfig, resolvedConfig } = buildRunnerSetupLocalConfig(setup, loaded)

    // Shared-only model (`writer: opus`) stays inherited without redundant duplication in local,
    // while local override (`editor: gemini-pro`) and local-only (`researcher: grok-4`, even disabled) are preserved!
    expect(localConfig.runner?.boards?.['board-cnt']?.roles?.['writer']?.model).toBeUndefined()
    expect(localConfig.runner?.boards?.['board-cnt']?.roles?.['editor']?.model).toBe('gemini-pro')
    expect(localConfig.runner?.boards?.['board-cnt']?.roles?.['researcher']?.model).toBe('grok-4')
    expect(localConfig.runner?.boards?.['board-cnt']?.roles?.['researcher']?.enabled).toBe(false)

    // Resolved config preserves all configured models cleanly
    const resolvedAll = resolveBoardRunnerRoles(resolvedConfig, 'board-cnt', {
      includeDisabled: true,
    })
    expect(resolvedAll['writer']?.model).toBe('opus')
    expect(resolvedAll['editor']?.model).toBe('gemini-pro')
    expect(resolvedAll['researcher']?.model).toBe('grok-4')
  })

  it('displays configured model and thinking in dedicated editable columns with clean truncation and alignment at 60, 90, and 140 cols + NO_COLOR', () => {
    const contentBoard: BoardSnapshot['board'] = {
      id: 'board-cnt',
      name: 'Content',
      key: 'CNT',
      roles: ['researcher', 'writer', 'editor'],
      stage_order: ['Ready', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        Done: { kind: 'completed', role: null },
      },
    }
    const workspaceConfig = mergeWorkspaceConfigs(undefined, {
      runner: {
        boards: {
          'board-cnt': {
            enabled: true,
            roles: {
              researcher: {
                agent: 'pi',
                model: 'grok-4',
                thinking: 'medium',
                max_concurrency: 1,
                worktree: false,
              },
              writer: {
                agent: 'claude-code',
                model: 'anthropic/claude-sonnet-4-5-20250929-extended',
                thinking: 'high',
                max_concurrency: 2,
                worktree: true,
              },
              editor: { agent: 'codex', max_concurrency: 1, worktree: true },
            },
          },
        },
      },
    })

    const setup = createRunnerSetupState({
      board: contentBoard,
      workspaceConfig,
      agents: SAMPLE_AGENTS,
    })

    const palettes: Array<{ depth: ColorDepth; theme: TuiTheme }> = [
      { depth: 'truecolor', theme: 'dark' },
      { depth: 'truecolor', theme: 'light' },
      { depth: 'none', theme: 'dark' },
    ]

    for (const width of [60, 90, 140] as const) {
      for (const palSpec of palettes) {
        const palette = createTuiPalette(palSpec.depth, palSpec.theme)
        const lines = renderRunnerSetupView(setup, {
          width,
          height: 24,
          palette,
        })

        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (palSpec.depth === 'none') {
            expect(line).toBe(stripAnsi(line))
          }
        }

        const plainLines = lines.map(stripAnsi)
        const plain = plainLines.join('\n')

        expect(plain).toContain('◀ grok-4 ▶')
        expect(plain).toContain('◀ medium ▶')
        expect(plain).toContain('◀ high ▶')
        expect(plain).toContain('◀ codex ▶')
        expect(plain).toContain('◀ (default) ▶')

        if (width >= RUNNER_SETUP_DESKTOP_MIN_WIDTH) {
          const headerIdx = plainLines.findIndex(
            (l) =>
              l.includes('Role') &&
              l.includes('Model') &&
              l.includes('Thinking') &&
              l.includes('Slots') &&
              l.includes('Worktree'),
          )
          expect(headerIdx).toBeGreaterThanOrEqual(0)
          const concColPos = plainLines[headerIdx]!.indexOf('Slots')
          const wtColPos = plainLines[headerIdx]!.indexOf('Worktree')

          const researcherRow = plainLines.find((l) => l.includes('researcher'))!
          const writerRow = plainLines.find((l) => l.includes('writer'))!
          const editorRow = plainLines.find((l) => l.includes('editor'))!

          expect(writerRow).toContain('◀ anthropic/')
          expect(researcherRow.slice(concColPos)).toMatch(/^◀ 1 ▶/)
          expect(writerRow.slice(concColPos)).toMatch(/^◀ 2 ▶/)
          expect(editorRow.slice(concColPos)).toMatch(/^◀ 1 ▶/)
          expect(researcherRow.slice(wtColPos)).toMatch(/^\[ \] Shared/)
          expect(writerRow.slice(wtColPos)).toMatch(/^\[✓\] Isolated/)
          expect(editorRow.slice(wtColPos)).toMatch(/^\[✓\] Isolated/)
        } else {
          // Narrow (60 cols): card layout shows Model and Thinking cleanly
          const writerModelLine = plainLines.find(
            (l) => l.includes('Model:') && l.includes('anthropic/'),
          )!
          expect(writerModelLine).toContain('Thinking: ◀ high ▶')
        }
      }
    }
  })

  it('disables worktree toggles with clear non-git indicators across 60/90/140 cols and NO_COLOR, and preserves board-level worktree in sparse saves', () => {
    // 1. Non-git workspace: worktree defaults OFF, focus/keys/mouse cannot toggle it ON, renders cleanly at 60/90/140 + NO_COLOR
    const nonGitSetup = createRunnerSetupState({
      board: SAMPLE_CONTENT_BOARD,
      workspaceConfig: EMPTY_WORKSPACE_CONFIG,
      agents: SAMPLE_AGENTS,
      isGitRepo: false,
    })
    expect(nonGitSetup.isGitRepo).toBe(false)
    expect(nonGitSetup.roles.every((r) => !r.worktree)).toBe(true)

    // Enable board and writer role, then Tab through all columns on row 0 — must skip 'worktree'
    let s = handleRunnerSetupKey(nonGitSetup, ' ').state
    s = handleRunnerSetupKey(s, 'j').state // row 0, enabled
    s = handleRunnerSetupKey(s, ' ').state // enable writer
    expect(s.focusedRow).toBe(0)
    expect(s.focusedCol).toBe('enabled')
    s = handleRunnerSetupKey(s, '\t').state
    expect(s.focusedCol).toBe('agent')
    s = handleRunnerSetupKey(s, '\t').state
    expect(s.focusedCol).toBe('model')
    s = handleRunnerSetupKey(s, '\t').state
    expect(s.focusedCol).toBe('thinking')
    s = handleRunnerSetupKey(s, '\t').state
    expect(s.focusedCol).toBe('concurrency')
    s = handleRunnerSetupKey(s, '\t').state
    // Skipped worktree -> moved straight to row 1 ('editor'), 'enabled'
    expect(s.focusedRow).toBe(1)
    expect(s.focusedCol).toBe('enabled')

    // Even if focusedCol is forced to 'worktree', Space / Left / Right cannot toggle worktree ON
    const forcedWorktreeFocus = { ...s, focusedRow: 0, focusedCol: 'worktree' as const }
    expect(handleRunnerSetupKey(forcedWorktreeFocus, ' ').state.roles[0]?.worktree).toBe(false)
    expect(handleRunnerSetupKey(forcedWorktreeFocus, '\u001b[C').state.roles[0]?.worktree).toBe(
      false,
    )

    // Render across 60, 90, and 140 columns + truecolor/ansi256/none (NO_COLOR)
    for (const width of [60, 90, 140]) {
      for (const depth of [
        'truecolor',
        'ansi256',
        'none',
      ] as const satisfies readonly ColorDepth[]) {
        const palette = createTuiPalette(depth, 'dark')
        const { lines, hitMap } = renderRunnerSetupViewWithLayout(s, {
          width,
          height: 24,
          palette,
        })
        const statusLine = renderRunnerSetupStatusLine(s, width, palette)
        const plain = lines.map(stripAnsi).join('\n')
        const statusPlain = stripAnsi(statusLine)

        expect(plain).toContain('[ ] Off (no git)')
        expect(plain).not.toContain('[✓] Isolated')
        expect(statusPlain).toContain('Non-git')
        expect(visibleWidth(statusLine)).toBeLessThanOrEqual(width)
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        if (depth === 'none') {
          expect(lines.join('\n')).not.toContain('\u001b')
          expect(statusLine).not.toContain('\u001b')
        }
        // Worktree hit targets are omitted so mouse clicks cannot enable worktree
        for (const rowHit of hitMap.roleRows) {
          expect(rowHit.worktreeRect).toBeUndefined()
        }
      }
    }

    // Saving in a non-git workspace keeps config sparse (omits redundant worktree: false when unset in shared)
    const emptyLoaded: LoadedWorkspaceConfig = {
      rootDir: '/tmp/non-git-content',
      config: EMPTY_WORKSPACE_CONFIG,
    }
    const nonGitSaved = buildRunnerSetupLocalConfig(s, emptyLoaded)
    expect(nonGitSaved.localConfig.runner?.boards?.['board-cnt']?.roles?.['writer']).toEqual({})
    expect(
      resolveBoardRunnerRoles(nonGitSaved.resolvedConfig, 'board-cnt', { isGitRepo: false }),
    ).toEqual({
      writer: { agent: 'antigravity', max_concurrency: 1, worktree: false },
    })

    // Saving in a non-git workspace overrides shared worktree: true cleanly with worktree: false
    const sharedExplicitWtLoaded: LoadedWorkspaceConfig = {
      rootDir: '/tmp/non-git-content',
      shared: {
        project_id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
        default_agent: 'antigravity',
        runner: {
          boards: {
            'board-cnt': {
              worktree: true,
              roles: {
                writer: { worktree: true },
              },
            },
          },
        },
      },
      config: mergeWorkspaceConfigs(
        {
          project_id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
          default_agent: 'antigravity',
          runner: {
            boards: {
              'board-cnt': {
                worktree: true,
                roles: {
                  writer: { worktree: true },
                },
              },
            },
          },
        },
        undefined,
      ),
    }
    const fixedSetup = createRunnerSetupState({
      board: SAMPLE_CONTENT_BOARD,
      workspaceConfig: sharedExplicitWtLoaded.config,
      agents: SAMPLE_AGENTS,
      isGitRepo: false,
    })
    const fixedSaved = buildRunnerSetupLocalConfig(fixedSetup, sharedExplicitWtLoaded)
    expect(fixedSaved.localConfig.runner?.boards?.['board-cnt']?.worktree).toBe(false)
    expect(fixedSaved.localConfig.runner?.boards?.['board-cnt']?.roles?.['writer']?.worktree).toBe(
      false,
    )
    expect(
      resolveEnabledRunnerBoards(fixedSaved.resolvedConfig, { isGitRepo: false })['board-cnt']
        ?.roles,
    ).toEqual({
      writer: { agent: 'antigravity', max_concurrency: 1, worktree: false },
    })

    // 2. Git repo with board-level worktree: false preserves board.worktree on sparse save and writes explicit role override when toggled ON
    const localBoardWtConfig = {
      default_agent: 'antigravity',
      runner: {
        boards: {
          'board-cnt': {
            name: 'Content / CNT',
            enabled: true,
            worktree: false,
            roles: {
              writer: {},
              editor: {},
            },
          },
        },
      },
    }
    const boardWtLoaded: LoadedWorkspaceConfig = {
      rootDir: '/tmp/mixed-git-repo',
      local: localBoardWtConfig,
      config: mergeWorkspaceConfigs(undefined, localBoardWtConfig),
    }
    let gitSetup = createRunnerSetupState({
      board: SAMPLE_CONTENT_BOARD,
      workspaceConfig: boardWtLoaded.config,
      agents: SAMPLE_AGENTS,
      isGitRepo: true,
    })
    expect(gitSetup.boards[0]?.worktree).toBe(false)
    expect(gitSetup.roles.map((r) => r.worktree)).toEqual([false, false])

    // Toggle editor (row 1) worktree ON (override board default) while keeping writer inheriting board.worktree: false
    gitSetup = { ...gitSetup, focusedRow: 1, focusedCol: 'worktree' }
    gitSetup = handleRunnerSetupKey(gitSetup, ' ').state
    expect(gitSetup.roles.map((r) => r.worktree)).toEqual([false, true])

    const gitSaved = buildRunnerSetupLocalConfig(gitSetup, boardWtLoaded)
    expect(gitSaved.localConfig.runner?.boards?.['board-cnt']?.worktree).toBe(false)
    expect(gitSaved.localConfig.runner?.boards?.['board-cnt']?.roles?.['writer']).toEqual({})
    expect(gitSaved.localConfig.runner?.boards?.['board-cnt']?.roles?.['editor']).toEqual({
      worktree: true,
    })
    expect(
      resolveBoardRunnerRoles(gitSaved.resolvedConfig, 'board-cnt', { isGitRepo: true }),
    ).toEqual({
      writer: { agent: 'antigravity', max_concurrency: 1, worktree: false },
      editor: { agent: 'antigravity', max_concurrency: 1, worktree: true },
    })
  })

  it('decrements on ◀, increments on ▶, clamps boundaries, and focuses without mutating on middle clicks for per-role and global concurrency in desktop and narrow layouts (ENG-369)', () => {
    const palette = createTuiPalette('truecolor', 'dark')
    const baseConfig = mergeWorkspaceConfigs(undefined, {
      runner: {
        boards: {
          'board-eng': {
            enabled: true,
            roles: {
              developer: { agent: 'antigravity', max_concurrency: 2, worktree: true },
              reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: false },
            },
          },
        },
      },
    })

    const layouts = [
      { label: 'desktop-100', width: 100, height: 24 },
      { label: 'desktop-72', width: 72, height: 24 },
      { label: 'narrow-52', width: 52, height: 28 },
      { label: 'narrow-42', width: 42, height: 28 },
    ] as const

    for (const layout of layouts) {
      let setup = createRunnerSetupState({
        board: SAMPLE_BOARD,
        workspaceConfig: baseConfig,
        agents: SAMPLE_AGENTS,
      })

      const render = (state: typeof setup) =>
        renderRunnerSetupViewWithLayout(state, {
          width: layout.width,
          height: layout.height,
          palette,
          originY: 0,
        })

      // --- Per-role concurrency ---
      const r1 = render(setup)
      const devHit = r1.hitMap.roleRows.find(
        (r) => r.roleIndex === 0 && r.concurrencyDecrementRect !== undefined,
      )
      expect(devHit, `${layout.label}: developer concurrency hit target`).toBeDefined()
      const devDec = devHit!.concurrencyDecrementRect!
      const devInc = devHit!.concurrencyIncrementRect!
      const devLine = stripAnsi(r1.lines[devDec.y]!)

      // Verify exact glyph column alignment in rendered output
      expect(devLine[devDec.x]).toBe('◀')
      expect(devLine[devInc.x + devInc.width - 1]).toBe('▶')
      const devLeftGlyphX = devDec.x
      const devRightGlyphX = devInc.x + devInc.width - 1
      const devMiddleValueX = devDec.x + devDec.width // column of '2'
      expect(devLine[devMiddleValueX]).toBe('2')

      // Middle click focuses concurrency cell without changing value
      const middleClick = handleRunnerSetupMouse(
        setup,
        makeMouseClick(devMiddleValueX, devDec.y),
        r1.hitMap,
      )
      expect(middleClick.handled).toBe(true)
      expect(middleClick.state.focusedRow).toBe(0)
      expect(middleClick.state.focusedCol).toBe('concurrency')
      expect(middleClick.state.roles[0]?.maxConcurrency).toBe(2)

      // Clicking ◀ decrements 2 -> 1, then clamps at RUNNER_SETUP_MIN_CONCURRENCY (1)
      setup = handleRunnerSetupMouse(
        setup,
        makeMouseClick(devLeftGlyphX, devDec.y),
        r1.hitMap,
      ).state
      expect(setup.roles[0]?.maxConcurrency).toBe(1)
      expect(setup.focusedRow).toBe(0)
      expect(setup.focusedCol).toBe('concurrency')

      const rAtMin = render(setup)
      const decAtMin = rAtMin.hitMap.roleRows.find(
        (r) => r.roleIndex === 0 && r.concurrencyDecrementRect !== undefined,
      )!.concurrencyDecrementRect!
      setup = handleRunnerSetupMouse(
        setup,
        makeMouseClick(decAtMin.x, decAtMin.y),
        rAtMin.hitMap,
      ).state
      expect(setup.roles[0]?.maxConcurrency).toBe(RUNNER_SETUP_MIN_CONCURRENCY)

      // Clicking ▶ increments 1 -> 2 -> ... -> RUNNER_SETUP_MAX_CONCURRENCY and clamps at max
      setup = handleRunnerSetupMouse(
        setup,
        makeMouseClick(devRightGlyphX, devInc.y),
        r1.hitMap,
      ).state
      expect(setup.roles[0]?.maxConcurrency).toBe(2)

      setup = {
        ...setup,
        boards: setup.boards.map((b, bi) =>
          bi === 0
            ? {
                ...b,
                roles: b.roles.map((r, ri) =>
                  ri === 0 ? { ...r, maxConcurrency: RUNNER_SETUP_MAX_CONCURRENCY } : r,
                ),
              }
            : b,
        ),
        roles: setup.roles.map((r, ri) =>
          ri === 0 ? { ...r, maxConcurrency: RUNNER_SETUP_MAX_CONCURRENCY } : r,
        ),
      }
      const rAtMax = render(setup)
      const hitAtMax = rAtMax.hitMap.roleRows.find(
        (r) => r.roleIndex === 0 && r.concurrencyIncrementRect !== undefined,
      )!
      const incAtMax = hitAtMax.concurrencyIncrementRect!
      const decAtMax = hitAtMax.concurrencyDecrementRect!
      setup = handleRunnerSetupMouse(
        setup,
        makeMouseClick(incAtMax.x + incAtMax.width - 1, incAtMax.y),
        rAtMax.hitMap,
      ).state
      expect(setup.roles[0]?.maxConcurrency).toBe(RUNNER_SETUP_MAX_CONCURRENCY)

      // Clicking ◀ from max decrements to max - 1
      setup = handleRunnerSetupMouse(
        setup,
        makeMouseClick(decAtMax.x, decAtMax.y),
        rAtMax.hitMap,
      ).state
      expect(setup.roles[0]?.maxConcurrency).toBe(RUNNER_SETUP_MAX_CONCURRENCY - 1)

      // Worktree click on the same row still toggles worktree without altering concurrency
      const wtRect = hitAtMax.worktreeRect!
      expect(wtRect).toBeDefined()
      const beforeWt = setup.roles[0]!.worktree
      const beforeConc = setup.roles[0]!.maxConcurrency
      const afterWt = handleRunnerSetupMouse(
        setup,
        makeMouseClick(wtRect.x + 1, wtRect.y),
        rAtMax.hitMap,
      ).state
      expect(afterWt.roles[0]?.worktree).toBe(!beforeWt)
      expect(afterWt.roles[0]?.maxConcurrency).toBe(beforeConc)

      // --- Global max concurrency ---
      const rGlobalNull = render(setup)
      const gDecNull = rGlobalNull.hitMap.globalConcurrencyDecrementRect!
      const gIncNull = rGlobalNull.hitMap.globalConcurrencyIncrementRect!
      expect(gDecNull, `${layout.label}: global decrement rect`).toBeDefined()
      expect(gIncNull, `${layout.label}: global increment rect`).toBeDefined()
      const gLineNull = stripAnsi(rGlobalNull.lines[gDecNull.y]!)
      expect(gLineNull[gDecNull.x]).toBe('◀')
      expect(gLineNull[gIncNull.x + gIncNull.width - 1]).toBe('▶')
      expect(gLineNull.slice(gDecNull.x + gDecNull.width, gIncNull.x)).toBe('unlimited')

      // Middle click on "unlimited" focuses global concurrency row without mutating
      const gMiddle = handleRunnerSetupMouse(
        setup,
        makeMouseClick(gDecNull.x + gDecNull.width + 2, gDecNull.y),
        rGlobalNull.hitMap,
      )
      expect(gMiddle.handled).toBe(true)
      expect(gMiddle.state.focusedRow).toBe(setup.roles.length + 1)
      expect(gMiddle.state.globalMaxConcurrency).toBeNull()

      // Clicking ◀ at unlimited stays unlimited (clamped)
      setup = handleRunnerSetupMouse(
        setup,
        makeMouseClick(gDecNull.x, gDecNull.y),
        rGlobalNull.hitMap,
      ).state
      expect(setup.globalMaxConcurrency).toBeNull()

      // Clicking ▶ at unlimited -> 1
      setup = handleRunnerSetupMouse(
        setup,
        makeMouseClick(gIncNull.x + gIncNull.width - 1, gIncNull.y),
        rGlobalNull.hitMap,
      ).state
      expect(setup.globalMaxConcurrency).toBe(1)

      // Re-render at 1 (value width changed from 9 to 1) and verify exact glyph alignment
      const rGlobalOne = render(setup)
      const gDecOne = rGlobalOne.hitMap.globalConcurrencyDecrementRect!
      const gIncOne = rGlobalOne.hitMap.globalConcurrencyIncrementRect!
      const gLineOne = stripAnsi(rGlobalOne.lines[gDecOne.y]!)
      expect(gLineOne[gDecOne.x]).toBe('◀')
      expect(gLineOne[gIncOne.x + gIncOne.width - 1]).toBe('▶')
      expect(gLineOne.slice(gDecOne.x + gDecOne.width, gIncOne.x)).toBe('1')

      // Clicking ▶ at 1 -> 2
      setup = handleRunnerSetupMouse(
        setup,
        makeMouseClick(gIncOne.x + gIncOne.width - 1, gIncOne.y),
        rGlobalOne.hitMap,
      ).state
      expect(setup.globalMaxConcurrency).toBe(2)

      // Clicking ◀ at 2 -> 1 -> unlimited
      const rGlobalTwo = render(setup)
      setup = handleRunnerSetupMouse(
        setup,
        makeMouseClick(
          rGlobalTwo.hitMap.globalConcurrencyDecrementRect!.x,
          rGlobalTwo.hitMap.globalConcurrencyDecrementRect!.y,
        ),
        rGlobalTwo.hitMap,
      ).state
      expect(setup.globalMaxConcurrency).toBe(1)

      const rGlobalOneAgain = render(setup)
      setup = handleRunnerSetupMouse(
        setup,
        makeMouseClick(
          rGlobalOneAgain.hitMap.globalConcurrencyDecrementRect!.x,
          rGlobalOneAgain.hitMap.globalConcurrencyDecrementRect!.y,
        ),
        rGlobalOneAgain.hitMap,
      ).state
      expect(setup.globalMaxConcurrency).toBeNull()

      // Verify upper clamp at RUNNER_SETUP_MAX_GLOBAL_CONCURRENCY (16, 2-digit width)
      setup = { ...setup, globalMaxConcurrency: RUNNER_SETUP_MAX_GLOBAL_CONCURRENCY }
      const rGlobalMax = render(setup)
      const gDecMax = rGlobalMax.hitMap.globalConcurrencyDecrementRect!
      const gIncMax = rGlobalMax.hitMap.globalConcurrencyIncrementRect!
      const gLineMax = stripAnsi(rGlobalMax.lines[gDecMax.y]!)
      expect(gLineMax[gDecMax.x]).toBe('◀')
      expect(gLineMax[gIncMax.x + gIncMax.width - 1]).toBe('▶')
      expect(gLineMax.slice(gDecMax.x + gDecMax.width, gIncMax.x)).toBe(
        String(RUNNER_SETUP_MAX_GLOBAL_CONCURRENCY),
      )

      setup = handleRunnerSetupMouse(
        setup,
        makeMouseClick(gIncMax.x + gIncMax.width - 1, gIncMax.y),
        rGlobalMax.hitMap,
      ).state
      expect(setup.globalMaxConcurrency).toBe(RUNNER_SETUP_MAX_GLOBAL_CONCURRENCY)

      setup = handleRunnerSetupMouse(
        setup,
        makeMouseClick(gDecMax.x, gDecMax.y),
        rGlobalMax.hitMap,
      ).state
      expect(setup.globalMaxConcurrency).toBe(RUNNER_SETUP_MAX_GLOBAL_CONCURRENCY - 1)
    }

    // Skipped role (agent: null) omits concurrency stepper arrow rects and ignores concurrency clicks
    const skippedSetup = createRunnerSetupState({
      board: SAMPLE_BOARD,
      workspaceConfig: mergeWorkspaceConfigs(undefined, {
        runner: {
          boards: {
            'board-eng': {
              enabled: true,
              roles: {
                developer: { agent: 'antigravity', max_concurrency: 3, worktree: true },
              },
            },
          },
        },
      }),
      agents: SAMPLE_AGENTS,
    })
    const withSkipped = {
      ...skippedSetup,
      boards: skippedSetup.boards.map((b, bi) =>
        bi === 0
          ? {
              ...b,
              roles: b.roles.map((r, ri) => (ri === 0 ? { ...r, agent: null, enabled: false } : r)),
            }
          : b,
      ),
      roles: skippedSetup.roles.map((r, ri) =>
        ri === 0 ? { ...r, agent: null, enabled: false } : r,
      ),
    }
    const skippedRender = renderRunnerSetupViewWithLayout(withSkipped, {
      width: 100,
      height: 24,
      palette,
      originY: 0,
    })
    const skippedRowHit = skippedRender.hitMap.roleRows.find((r) => r.roleIndex === 0)!
    expect(skippedRowHit.concurrencyDecrementRect).toBeUndefined()
    expect(skippedRowHit.concurrencyIncrementRect).toBeUndefined()
    const clickedSkipped = handleRunnerSetupMouse(
      withSkipped,
      makeMouseClick(skippedRowHit.concurrencyRect!.x, skippedRowHit.concurrencyRect!.y),
      skippedRender.hitMap,
    )
    expect(clickedSkipped.state.roles[0]?.maxConcurrency).toBe(3)
  })

  it('shifts concurrency decrement/increment hit rects accurately across horizontally offset Cockpit overlays (ENG-369)', () => {
    const existingConfig = mergeWorkspaceConfigs(undefined, {
      runner: {
        max_concurrency: 3,
        boards: {
          'board-eng': {
            enabled: true,
            roles: {
              developer: { agent: 'antigravity', max_concurrency: 3, worktree: true },
            },
          },
        },
      },
    })
    const setup = createRunnerSetupState({
      board: SAMPLE_BOARD,
      workspaceConfig: existingConfig,
      agents: SAMPLE_AGENTS,
    })
    let state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: SAMPLE_BOARD.id,
      snapshot: { board: SAMPLE_BOARD, tasks: [] },
      runnerSetup: setup,
    })

    // Desktop 120x30 has outerMarginX = 1, shifting every Runner Setup rect right by 1 column
    const desktopFrame = renderCockpitFrame(state, {
      width: 120,
      height: 30,
      color: 'none',
    })
    const rsHit = desktopFrame.hitMap.runnerSetupHitMap!
    const devHit = rsHit.roleRows.find(
      (r) => r.roleIndex === 0 && r.concurrencyDecrementRect !== undefined,
    )!
    expect(devHit.rowRect.x).toBe(1) // confirms horizontal outer margin shift

    const devPlain = stripAnsi(desktopFrame.lines[devHit.concurrencyDecrementRect!.y]!)
    expect(devPlain[devHit.concurrencyDecrementRect!.x]).toBe('◀')
    expect(
      devPlain[devHit.concurrencyIncrementRect!.x + devHit.concurrencyIncrementRect!.width - 1],
    ).toBe('▶')

    const globalPlain = stripAnsi(desktopFrame.lines[rsHit.globalConcurrencyDecrementRect!.y]!)
    expect(globalPlain[rsHit.globalConcurrencyDecrementRect!.x]).toBe('◀')
    expect(
      globalPlain[
        rsHit.globalConcurrencyIncrementRect!.x + rsHit.globalConcurrencyIncrementRect!.width - 1
      ],
    ).toBe('▶')

    // Click shifted per-role ◀ -> decrements 3 -> 2
    state = handleCockpitMouse(
      state,
      makeMouseClick(devHit.concurrencyDecrementRect!.x, devHit.concurrencyDecrementRect!.y),
      desktopFrame.hitMap,
    ).state
    expect(state.runnerSetup?.roles[0]?.maxConcurrency).toBe(2)

    // Click shifted per-role ▶ -> increments 2 -> 3
    state = handleCockpitMouse(
      state,
      makeMouseClick(
        devHit.concurrencyIncrementRect!.x + devHit.concurrencyIncrementRect!.width - 1,
        devHit.concurrencyIncrementRect!.y,
      ),
      desktopFrame.hitMap,
    ).state
    expect(state.runnerSetup?.roles[0]?.maxConcurrency).toBe(3)

    // Click shifted global ◀ -> decrements 3 -> 2
    state = handleCockpitMouse(
      state,
      makeMouseClick(
        rsHit.globalConcurrencyDecrementRect!.x,
        rsHit.globalConcurrencyDecrementRect!.y,
      ),
      desktopFrame.hitMap,
    ).state
    expect(state.runnerSetup?.globalMaxConcurrency).toBe(2)

    // Click shifted global ▶ -> increments 2 -> 3
    const afterGlobalDecFrame = renderCockpitFrame(state, {
      width: 120,
      height: 30,
      color: 'none',
    })
    const rsHit2 = afterGlobalDecFrame.hitMap.runnerSetupHitMap!
    state = handleCockpitMouse(
      state,
      makeMouseClick(
        rsHit2.globalConcurrencyIncrementRect!.x + rsHit2.globalConcurrencyIncrementRect!.width - 1,
        rsHit2.globalConcurrencyIncrementRect!.y,
      ),
      afterGlobalDecFrame.hitMap,
    ).state
    expect(state.runnerSetup?.globalMaxConcurrency).toBe(3)

    // Narrow 52x28 Cockpit overlay also aligns rendered ◀ / ▶ glyphs with shifted hit rects
    const narrowFrame = renderCockpitFrame(state, {
      width: 52,
      height: 28,
      color: 'none',
    })
    const narrowHit = narrowFrame.hitMap.runnerSetupHitMap!
    const narrowDev = narrowHit.roleRows.find(
      (r) => r.roleIndex === 0 && r.concurrencyDecrementRect !== undefined,
    )!
    expect(
      stripAnsi(narrowFrame.lines[narrowDev.concurrencyDecrementRect!.y]!)[
        narrowDev.concurrencyDecrementRect!.x
      ],
    ).toBe('◀')
    expect(
      stripAnsi(narrowFrame.lines[narrowHit.globalConcurrencyDecrementRect!.y]!)[
        narrowHit.globalConcurrencyDecrementRect!.x
      ],
    ).toBe('◀')

    const narrowDecRole = handleCockpitMouse(
      state,
      makeMouseClick(narrowDev.concurrencyDecrementRect!.x, narrowDev.concurrencyDecrementRect!.y),
      narrowFrame.hitMap,
    ).state
    expect(narrowDecRole.runnerSetup?.roles[0]?.maxConcurrency).toBe(2)

    const narrowDecGlobal = handleCockpitMouse(
      narrowDecRole,
      makeMouseClick(
        narrowHit.globalConcurrencyDecrementRect!.x,
        narrowHit.globalConcurrencyDecrementRect!.y,
      ),
      narrowFrame.hitMap,
    ).state
    expect(narrowDecGlobal.runnerSetup?.globalMaxConcurrency).toBe(2)
  })

  it('edits and clears model and thinking via keyboard and mouse across multiple boards, validates agent switches, and persists sparsely with null-clearing', () => {
    const shared = {
      project_id: 'proj-1',
      default_agent: 'claude-code',
      runner: {
        boards: {
          'board-eng': {
            name: 'Engineering',
            enabled: true,
            roles: {
              developer: { agent: 'pi', model: 'openai-codex/gpt-6.1-sol', thinking: 'off' },
              reviewer: { agent: 'claude-code', model: 'opus', thinking: 'high' },
            },
          },
          'board-cnt': {
            name: 'Content',
            enabled: true,
            roles: {
              writer: { agent: 'antigravity', model: 'gemini-4-neon-high', thinking: 'medium' },
            },
          },
        },
      },
    }
    const loaded: LoadedWorkspaceConfig = {
      rootDir: '/tmp/repo',
      shared,
      config: mergeWorkspaceConfigs(shared, undefined),
    }

    let setup = createRunnerSetupState({
      board: SAMPLE_BOARD,
      boards: [SAMPLE_BOARD, SAMPLE_CONTENT_BOARD],
      workspaceConfig: loaded.config,
      agents: SAMPLE_AGENTS,
    })

    // Simulate async model discovery landing for antigravity and pi
    setup = applyModelCatalogToRunnerSetup(setup, {
      agent: 'pi',
      status: 'ready',
      models: [
        { id: 'openai-codex/gpt-6.1-sol', label: 'openai-codex/gpt-6.1-sol', source: 'discovered' },
        { id: 'openai-codex/gpt-6.2-sol', label: 'openai-codex/gpt-6.2-sol', source: 'discovered' },
      ],
    })
    setup = applyModelCatalogToRunnerSetup(setup, {
      agent: 'antigravity',
      status: 'ready',
      models: [
        { id: 'gemini-4-neon-high', label: 'gemini-4-neon-high', source: 'discovered' },
        { id: 'gemini-4-neon-xhigh', label: 'gemini-4-neon-xhigh', source: 'discovered' },
      ],
    })

    // 1. Agent-switch validation: switching developer from pi (thinking: 'off') -> antigravity resets model & incompatible 'off'
    setup = handleRunnerSetupKey(setup, '\t', { width: 120 }).state // agent col on developer
    expect(setup.focusedCol).toBe('agent')
    setup = handleRunnerSetupKey(setup, '\u001b[D', { width: 120 }).state // pi -> antigravity
    expect(setup.roles[0]?.agent).toBe('antigravity')
    expect(setup.roles[0]?.model).toBeUndefined()
    expect(setup.roles[0]?.thinking).toBeUndefined()
    expect(setup.validationNotice).toContain('not supported by antigravity')

    // 2. Keyboard edit of Model (→ cycles discovered model) and Thinking (→ cycles valid antigravity levels)
    setup = handleRunnerSetupKey(setup, '\t', { width: 120 }).state // model col
    expect(setup.focusedCol).toBe('model')
    setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 120 }).state // (default) -> gemini-4-neon-high
    expect(setup.roles[0]?.model).toBe('gemini-4-neon-high')
    setup = handleRunnerSetupKey(setup, '\t', { width: 120 }).state // thinking col
    expect(setup.focusedCol).toBe('thinking')
    setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 120 }).state // (default) -> none
    setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 120 }).state // low
    setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 120 }).state // medium
    setup = handleRunnerSetupKey(setup, '\u001b[C', { width: 120 }).state // high
    expect(setup.roles[0]?.thinking).toBe('high')

    // 3. Quick-clear reviewer's shared model and thinking back to (default) with Backspace
    setup = handleRunnerSetupKey(setup, 'j', { width: 120 }).state // reviewer row, thinking col
    expect(setup.focusedRow).toBe(1)
    expect(setup.focusedCol).toBe('thinking')
    setup = handleRunnerSetupKey(setup, '\u007f', { width: 120 }).state // clear thinking
    expect(setup.roles[1]?.thinking).toBeUndefined()
    setup = handleRunnerSetupKey(setup, '\u001b[Z', { width: 120 }).state // Shift+Tab -> model col
    expect(setup.focusedCol).toBe('model')
    setup = handleRunnerSetupKey(setup, '\u007f', { width: 120 }).state // clear model
    expect(setup.roles[1]?.model).toBeUndefined()

    // 4. Switch to Content board and edit writer's model & thinking via mouse click pickers!
    setup = handleRunnerSetupKey(setup, ']', { width: 120 }).state
    expect(setup.boardKey).toBe('CNT')
    const palette = createTuiPalette('none', 'dark')
    const rendered = renderRunnerSetupViewWithLayout(setup, { width: 120, height: 24, palette })
    const writerHit = rendered.hitMap.roleRows.find((r) => r.roleIndex === 0)!
    expect(writerHit.modelRect).toBeDefined()
    expect(writerHit.thinkingRect).toBeDefined()

    // Click Model cell -> opens Model Picker -> click 3rd item (gemini-4-neon-xhigh)
    setup = handleRunnerSetupMouse(
      setup,
      makeMouseClick(writerHit.modelRect!.x + 1, writerHit.modelRect!.y),
      rendered.hitMap,
    ).state
    expect(setup.modelPicker?.agent).toBe('antigravity')
    const modelPickerFrame = renderRunnerSetupViewWithLayout(setup, {
      width: 120,
      height: 24,
      palette,
    })
    const xhighRow = modelPickerFrame.hitMap.modelPickerRows![2]! // 0=(default), 1=neon-high, 2=neon-xhigh
    setup = handleRunnerSetupMouse(
      setup,
      makeMouseClick(xhighRow.rect.x + 1, xhighRow.rect.y),
      modelPickerFrame.hitMap,
    ).state
    expect(setup.modelPicker).toBeNull()
    expect(setup.roles[0]?.model).toBe('gemini-4-neon-xhigh')

    // Click Thinking cell -> opens Thinking Picker -> click 'xhigh'
    const afterModelFrame = renderRunnerSetupViewWithLayout(setup, {
      width: 120,
      height: 24,
      palette,
    })
    const writerHit2 = afterModelFrame.hitMap.roleRows.find((r) => r.roleIndex === 0)!
    setup = handleRunnerSetupMouse(
      setup,
      makeMouseClick(writerHit2.thinkingRect!.x + 1, writerHit2.thinkingRect!.y),
      afterModelFrame.hitMap,
    ).state
    expect(setup.thinkingPicker?.agent).toBe('antigravity')
    const thinkingPickerFrame = renderRunnerSetupViewWithLayout(setup, {
      width: 120,
      height: 24,
      palette,
    })
    // antigravity choices: 0=(default), 1=none, 2=low, 3=medium, 4=high, 5=xhigh
    const xhighThinkRow = thinkingPickerFrame.hitMap.thinkingPickerRows![5]!
    setup = handleRunnerSetupMouse(
      setup,
      makeMouseClick(xhighThinkRow.rect.x + 1, xhighThinkRow.rect.y),
      thinkingPickerFrame.hitMap,
    ).state
    expect(setup.thinkingPicker).toBeNull()
    expect(setup.roles[0]?.thinking).toBe('xhigh')

    // 5. Sparse config.local.json persistence & explicit null-clearing of shared defaults
    const { localConfig, resolvedConfig } = buildRunnerSetupLocalConfig(setup, loaded)
    expect(localConfig.runner?.boards?.['board-eng']?.roles?.['developer']).toMatchObject({
      agent: 'antigravity',
      model: 'gemini-4-neon-high',
      thinking: 'high',
    })
    // Reviewer cleared shared model & thinking -> written as explicit null in local config!
    expect(localConfig.runner?.boards?.['board-eng']?.roles?.['reviewer']).toMatchObject({
      model: null,
      thinking: null,
    })
    expect(localConfig.runner?.boards?.['board-cnt']?.roles?.['writer']).toMatchObject({
      model: 'gemini-4-neon-xhigh',
      thinking: 'xhigh',
    })

    // Resolved config matches exact final selections
    const engResolved = resolveBoardRunnerRoles(resolvedConfig, 'board-eng')
    expect(engResolved['developer']).toMatchObject({
      agent: 'antigravity',
      model: 'gemini-4-neon-high',
      thinking: 'high',
    })
    expect(engResolved['reviewer']?.model).toBeUndefined()
    expect(engResolved['reviewer']?.thinking).toBeUndefined()
    const cntResolved = resolveBoardRunnerRoles(resolvedConfig, 'board-cnt')
    expect(cntResolved['writer']).toMatchObject({
      agent: 'antigravity',
      model: 'gemini-4-neon-xhigh',
      thinking: 'xhigh',
    })
  })
})
