import { describe, expect, it } from 'vitest'
import type { BoardSnapshot } from '../mcp-client'
import { renderCockpit, renderCockpitFrame, renderCockpitLines } from './render-frame'
import { createInitialCockpitState } from './state'
import { visibleLength } from './text'

function makeSnapshot(): BoardSnapshot {
  return {
    board: {
      id: 'b1',
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer'],
      stage_order: ['Ready', 'In progress', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        'In progress': { kind: 'working', role: null },
        Done: { kind: 'completed', role: null },
      },
      archived: false,
    },
    tasks: [
      {
        id: 't1',
        key: 'ENG-1',
        title: 'Split tui.ts cleanly',
        status: 'Ready',
        role: 'developer',
        assignee_kind: 'role',
        leased: false,
        claimable: true,
        blockers: [],
        prerequisites: [],
      },
    ],
  }
}

describe('tui/render-frame', () => {
  it('renders interactive frames, lines, and snapshot output across 60/90/140 widths and NO_COLOR', () => {
    const state = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
    })

    for (const width of [60, 90, 140]) {
      const frame = renderCockpitFrame(state, {
        width,
        height: 28,
        color: 'none',
        interactive: true,
      })
      expect(frame.lines).toHaveLength(28)
      for (const line of frame.lines) {
        expect(visibleLength(line)).toBeLessThanOrEqual(width)
      }
      expect(frame.hitMap.viewTabs.length).toBeGreaterThan(0)
    }

    expect(renderCockpitLines(state, { width: 90, height: 24, interactive: true })).toHaveLength(24)

    const snapshotOutput = renderCockpit(state, {
      width: 90,
      height: 24,
      interactive: false,
      color: 'none',
    })
    expect(snapshotOutput).toContain('ENG-1')
  })
})
