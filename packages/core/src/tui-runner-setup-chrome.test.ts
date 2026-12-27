import { describe, expect, it } from 'vitest'
import { visibleWidth } from '@earendil-works/pi-tui'
import { mergeWorkspaceConfigs } from './config'
import {
  formatAgentInlineBadge,
  formatDetectedAgentsSummary,
  makeStepperArrowRects,
  renderAgentPickerOverlay,
  renderAgentSelectorValue,
  renderBoardEnabledToggleRow,
  renderHeaderLines,
  renderRunnerSetupKeyHints,
  renderRunnerSetupStatusLine,
} from './tui-runner-setup-chrome'
import { createRunnerSetupState, type DetectedAgentOption } from './tui-runner-setup-state'
import { createTuiPalette } from './tui-theme'

const AGENTS: DetectedAgentOption[] = [
  {
    id: 'claude-code',
    displayName: 'Claude Code',
    binary: 'claude',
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
    id: 'codex',
    displayName: 'Codex',
    binary: 'codex',
    installed: false,
    mcpConfigured: false,
    isCustom: false,
  },
]

const BOARD = {
  id: 'board-eng',
  name: 'Engineering',
  key: 'ENG',
  roles: ['developer', 'reviewer'],
  statuses: { Ready: { kind: 'claimable' as const, role: null } },
}

describe('tui-runner-setup-chrome', () => {
  const colorPalette = createTuiPalette('truecolor', 'dark')
  const plainPalette = createTuiPalette('none', 'dark')

  it('formats inline badges, selector values with models, and detected summaries within width', () => {
    expect(formatAgentInlineBadge('claude-code', AGENTS, plainPalette, false)).toBe('MCP ✓')
    expect(formatAgentInlineBadge('pi', AGENTS, plainPalette, false)).toBe('CLI ✓')
    expect(formatAgentInlineBadge('codex', AGENTS, plainPalette, true)).toBe('! missing')

    const withModel = renderAgentSelectorValue({
      agent: 'claude-code',
      model: 'claude-sonnet-4-5',
      agents: AGENTS,
      palette: plainPalette,
      maxWidth: 42,
      focused: true,
      dimmed: false,
      compact: false,
    })
    expect(withModel).toContain('claude-code')
    expect(withModel).toContain('claude-sonnet-4-5')
    expect(visibleWidth(withModel)).toBeLessThanOrEqual(42)

    for (const width of [40, 60, 90]) {
      const summary = formatDetectedAgentsSummary(AGENTS, width, colorPalette)
      expect(visibleWidth(summary)).toBeLessThanOrEqual(width)
    }

    const rects = makeStepperArrowRects(10, 2, 4, 80)
    expect(rects.decrementRect).toEqual({ x: 10, y: 4, width: 2, height: 1 })
    expect(rects.incrementRect).toEqual({ x: 14, y: 4, width: 2, height: 1 })
  })

  it('renders header, board toggle, agent picker overlay, status line, and key hints across widths', () => {
    const baseState = createRunnerSetupState({
      board: BOARD,
      boards: [BOARD, { ...BOARD, id: 'board-ops', name: 'Operations', key: 'OPS' }],
      workspaceConfig: mergeWorkspaceConfigs(undefined, undefined),
      agents: AGENTS,
    })

    for (const width of [60, 90, 140]) {
      for (const palette of [colorPalette, plainPalette]) {
        const header = renderHeaderLines(baseState, width, palette, 0)
        expect(header.boardTabs).toHaveLength(2)
        for (const line of header.lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }

        const toggle = renderBoardEnabledToggleRow(baseState, width, palette)
        expect(visibleWidth(toggle)).toBeLessThanOrEqual(width)

        const status = renderRunnerSetupStatusLine(baseState, width, palette)
        expect(visibleWidth(status)).toBeLessThanOrEqual(width)

        const hints = renderRunnerSetupKeyHints(baseState, width, palette)
        expect(visibleWidth(hints)).toBeLessThanOrEqual(width)
      }
    }

    const pickerState = {
      ...baseState,
      agentPicker: { boardIndex: 0, roleIndex: 0, selectedIndex: 0, scrollOffset: 0 },
    }
    const picker = renderAgentPickerOverlay(pickerState, 90, 14, plainPalette, 3, 90)
    expect(picker.lines).toHaveLength(14)
    expect(picker.pickerRows.length).toBeGreaterThan(0)
    expect(picker.lines.join('\n')).toContain('Select Agent · developer')
  })
})
