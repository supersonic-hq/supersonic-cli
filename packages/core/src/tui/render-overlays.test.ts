import { describe, expect, it } from 'vitest'
import type { BoardSnapshot } from '../mcp-client'
import { createTuiPalette } from '../tui-theme'
import {
  HELP_ENTRIES,
  renderBoardSwitcherOverlay,
  renderConfirmStopBanner,
  renderConfirmTakeoverBanner,
  renderHelpOverlay,
  renderStatusToast,
} from './render-overlays'
import { createInitialCockpitState } from './state'
import { visibleLength } from './text'
import type { CockpitWorkerItem } from './types'

function makeSnapshot(): BoardSnapshot {
  return {
    board: {
      id: 'b1',
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer'],
      stage_order: ['Ready', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        Done: { kind: 'completed', role: null },
      },
      archived: false,
    },
    tasks: [],
  }
}

describe('tui/render-overlays', () => {
  const palette = createTuiPalette('none', 'dark')

  it('renders help overlay, confirmation banners, status toast, and board switcher within width bounds', () => {
    expect(HELP_ENTRIES.length).toBeGreaterThan(10)

    const help = renderHelpOverlay(100, 24, palette, 0)
    expect(help.lines).toHaveLength(24)
    expect(help.box.width).toBeLessThanOrEqual(100)

    const worker: CockpitWorkerItem = {
      taskId: 't1',
      taskKey: 'ENG-1',
      role: 'developer',
      agent: 'codex',
      runId: 'run-1',
      worktreePath: '/tmp/repo/.supersonic/worktrees/ENG-1',
      inPlace: true,
      state: 'working',
      host: 'headless',
      target: 'headless:100',
      startedAt: 1000,
    }
    const stopBanner = renderConfirmStopBanner(worker, 70, palette, 10)
    expect(visibleLength(stopBanner.line)).toBeLessThanOrEqual(70)
    expect(stopBanner.confirmRect.y).toBe(10)

    const takeoverBanner = renderConfirmTakeoverBanner(worker, 70, palette, 10, 'Recent session')
    expect(visibleLength(takeoverBanner.line)).toBeLessThanOrEqual(70)

    const state = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
      boards: [
        { id: 'b1', name: 'Engineering', key: 'ENG', runnerWatched: true },
        { id: 'b2', name: 'Content', key: 'CNT', runnerWatched: false },
      ],
    })

    const toast = renderStatusToast(
      { ...state, statusMessage: 'Saved configuration' },
      60,
      palette,
      { kind: 'available', version: '2.0.0' },
    )
    expect(visibleLength(toast)).toBeLessThanOrEqual(60)

    const switcher = renderBoardSwitcherOverlay({
      state: { ...state, boardSwitcher: { selectedIndex: 0, scrollOffset: 0 } },
      width: 90,
      height: 20,
      palette,
      originY: 2,
    })
    expect(switcher.lines).toHaveLength(20)
    expect(switcher.rows).toHaveLength(2)
  })
})
