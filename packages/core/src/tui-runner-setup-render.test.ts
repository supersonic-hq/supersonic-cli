import { describe, expect, it } from 'vitest'
import { visibleWidth } from '@earendil-works/pi-tui'
import { mergeWorkspaceConfigs } from './config'
import { renderRunnerSetupView, renderRunnerSetupViewWithLayout } from './tui-runner-setup-render'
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
]

const BOARD = {
  id: 'board-eng',
  name: 'Engineering',
  key: 'ENG',
  roles: ['developer', 'reviewer'],
  statuses: { Ready: { kind: 'claimable' as const, role: null } },
}

describe('tui-runner-setup-render', () => {
  const colorPalette = createTuiPalette('truecolor', 'dark')
  const plainPalette = createTuiPalette('none', 'dark')

  it('renders desktop and narrow card layouts across 60, 90, and 140 widths and NO_COLOR', () => {
    const setup = createRunnerSetupState({
      board: BOARD,
      workspaceConfig: mergeWorkspaceConfigs(undefined, undefined),
      agents: AGENTS,
    })

    for (const width of [60, 90, 140]) {
      for (const palette of [colorPalette, plainPalette]) {
        const { lines, hitMap } = renderRunnerSetupViewWithLayout(setup, {
          width,
          height: 20,
          palette,
        })
        expect(lines).toHaveLength(20)
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        expect(hitMap.boardEnabledRect).toBeDefined()
        expect(hitMap.roleRows.length).toBeGreaterThan(0)
      }
    }

    const narrowText = renderRunnerSetupView(setup, {
      width: 60,
      height: 22,
      palette: plainPalette,
    }).join('\n')
    expect(narrowText).toContain('Agent:')
    expect(narrowText).toContain('Slots:')

    const desktopText = renderRunnerSetupView(setup, {
      width: 100,
      height: 20,
      palette: plainPalette,
    }).join('\n')
    expect(desktopText).toContain('Model')
    expect(desktopText).toContain('Thinking')
    expect(desktopText).toContain('Slots')
    expect(desktopText).toContain('Worktree')
  })

  it('omits worktree hit targets in non-git workspaces and renders agent picker when open', () => {
    const nonGit = createRunnerSetupState({
      board: BOARD,
      workspaceConfig: mergeWorkspaceConfigs(undefined, undefined),
      agents: AGENTS,
      isGitRepo: false,
    })
    const { lines, hitMap } = renderRunnerSetupViewWithLayout(nonGit, {
      width: 100,
      height: 20,
      palette: plainPalette,
    })
    expect(lines.join('\n')).toContain('Off (no git)')
    for (const row of hitMap.roleRows) {
      expect(row.worktreeRect).toBeUndefined()
    }

    const withPicker = {
      ...nonGit,
      agentPicker: { boardIndex: 0, roleIndex: 0, selectedIndex: 0, scrollOffset: 0 },
    }
    const pickerView = renderRunnerSetupViewWithLayout(withPicker, {
      width: 90,
      height: 18,
      palette: plainPalette,
    })
    expect(pickerView.hitMap.agentPickerRows?.length).toBeGreaterThan(0)
    expect(pickerView.hitMap.roleRows).toEqual([])
  })
})
