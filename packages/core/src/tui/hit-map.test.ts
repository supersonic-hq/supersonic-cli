import { describe, expect, it } from 'vitest'
import type { RunnerSetupHitMap } from '../tui-runner-setup'
import { offsetCockpitHitMapX, offsetRunnerSetupHitMapX, rectContains } from './hit-map'
import type { CockpitLayoutHitMap } from './types'

describe('tui/hit-map', () => {
  it('checks inclusive-start, exclusive-end rectangle containment', () => {
    const rect = { x: 4, y: 2, width: 10, height: 3 }
    expect(rectContains(rect, 4, 2)).toBe(true)
    expect(rectContains(rect, 13, 4)).toBe(true)
    expect(rectContains(rect, 3, 2)).toBe(false)
    expect(rectContains(rect, 14, 2)).toBe(false)
    expect(rectContains(rect, 4, 5)).toBe(false)
  })

  it('offsets runner setup hit-map coordinates horizontally and returns identity when dx is 0', () => {
    const setup: RunnerSetupHitMap = {
      boardTabs: [{ boardIndex: 0, rect: { x: 1, y: 2, width: 8, height: 1 } }],
      boardEnabledRect: { x: 2, y: 3, width: 12, height: 1 },
      roleRows: [{ roleIndex: 0, rowRect: { x: 0, y: 4, width: 20, height: 1 } }],
      globalConcurrencyRect: { x: 3, y: 5, width: 10, height: 1 },
    }
    expect(offsetRunnerSetupHitMapX(setup, 0)).toBe(setup)
    const shifted = offsetRunnerSetupHitMapX(setup, 3)
    expect(shifted.boardTabs[0]?.rect.x).toBe(4)
    expect(shifted.boardEnabledRect?.x).toBe(5)
    expect(shifted.roleRows[0]?.rowRect.x).toBe(3)
    expect(shifted.globalConcurrencyRect?.x).toBe(6)
  })

  it('offsets cockpit hit-map coordinates across nested targets and overlays', () => {
    const map: CockpitLayoutHitMap = {
      width: 80,
      height: 24,
      viewTabs: [{ view: 'board', rect: { x: 0, y: 1, width: 8, height: 1 } }],
      stageTabs: [{ columnIndex: 0, rect: { x: 1, y: 2, width: 6, height: 1 } }],
      workersBoardFilterTabs: [{ boardId: null, rect: { x: 2, y: 3, width: 5, height: 1 } }],
      panes: [
        {
          kind: 'board_list',
          rect: { x: 0, y: 4, width: 30, height: 10 },
          maxScrollOffset: 5,
          rows: [{ y: 4, index: 0 }],
        },
      ],
      humanGateBanner: { x: 0, y: 3, width: 40, height: 1 },
      boardPillRect: { x: 10, y: 0, width: 12, height: 1 },
      helpBox: { x: 5, y: 2, width: 50, height: 15 },
    }
    expect(offsetCockpitHitMapX(map, 0)).toBe(map)
    const shifted = offsetCockpitHitMapX(map, 2)
    expect(shifted.viewTabs[0]?.rect.x).toBe(2)
    expect(shifted.stageTabs[0]?.rect.x).toBe(3)
    expect(shifted.workersBoardFilterTabs?.[0]?.rect.x).toBe(4)
    expect(shifted.panes[0]?.rect.x).toBe(2)
    expect(shifted.humanGateBanner?.x).toBe(2)
    expect(shifted.boardPillRect?.x).toBe(12)
    expect(shifted.helpBox?.x).toBe(7)
  })
})
