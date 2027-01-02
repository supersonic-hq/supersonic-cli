import { describe, expect, it } from 'vitest'
import type { BoardSnapshot } from '../mcp-client'
import { createTuiPalette } from '../tui-theme'
import {
  SUPERSONIC_JET_GRID_COMPACT,
  SUPERSONIC_JET_GRID_COMPACT2,
  SUPERSONIC_JET_GRID_FULL,
  renderBrandMasthead,
  renderHalfBlockPixelArt,
  selectMastheadLayout,
  selectUpdateBadgeForBudget,
} from './brand'
import { createInitialCockpitState } from './state'
import { visibleLength } from './text'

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

describe('tui/brand', () => {
  it('renders half-block pixel art across color depths and selects masthead layout by viewport', () => {
    expect(renderHalfBlockPixelArt(SUPERSONIC_JET_GRID_FULL, 'truecolor', 'dark')).toHaveLength(4)
    expect(renderHalfBlockPixelArt(SUPERSONIC_JET_GRID_COMPACT, 'ansi256', 'light')).toHaveLength(3)
    expect(renderHalfBlockPixelArt(SUPERSONIC_JET_GRID_COMPACT2, 'none', 'dark')).toHaveLength(2)
    expect(selectMastheadLayout(120, 40, true)).toBe('full')
    expect(selectMastheadLayout(50, 20, true)).toBe('single')
  })

  it('renders masthead and update badges (available & staged U reload) within column budgets', () => {
    const state = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
      updateNotice: { kind: 'available', version: '1.2.3' },
    })
    const stagedState = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
      updateNotice: { kind: 'staged', version: '1.2.4' },
    })
    const palette = createTuiPalette('truecolor', 'dark')
    const plainPalette = createTuiPalette('none', 'dark')
    expect(selectUpdateBadgeForBudget(state.updateNotice!, 40, palette)).toContain('1.2.3')
    expect(selectUpdateBadgeForBudget(state.updateNotice!, 40, plainPalette)).toBe(
      '↑ v1.2.3 · U update',
    )
    expect(
      selectUpdateBadgeForBudget(
        { kind: 'available', version: '1.2.3', canSelfUpdate: false },
        40,
        plainPalette,
      ),
    ).toBe('↑ v1.2.3 · supersonic update')
    expect(selectUpdateBadgeForBudget(stagedState.updateNotice!, 40, plainPalette)).toBe(
      '↑ v1.2.4 ready · U reload',
    )
    expect(selectUpdateBadgeForBudget(stagedState.updateNotice!, 20, plainPalette)).toBe(
      '↑ v1.2.4 ready',
    )
    expect(selectUpdateBadgeForBudget(stagedState.updateNotice!, 10, plainPalette)).toBe('↑ v1.2.4')

    for (const current of [state, stagedState]) {
      for (const width of [50, 80, 140]) {
        const masthead = renderBrandMasthead(
          current,
          width,
          palette,
          selectMastheadLayout(width, 30, true),
        )
        for (const line of masthead.lines) {
          expect(visibleLength(line)).toBeLessThanOrEqual(width)
        }
      }
    }
  })
})
