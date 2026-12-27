import { describe, expect, it } from 'vitest'
import type { BoardSnapshot } from '../mcp-client'
import { createTuiPalette } from '../tui-theme'
import {
  formatActivityIcon,
  formatActivityMessageWithBoardPrefix,
  formatCompactActivityMessage,
  renderActivityLogPane,
  renderCollapsedActivityLine,
  renderExpandedActivityLines,
  styleActivityCountBadge,
  styleActivityText,
} from './render-workers-activity'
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

describe('tui/render-workers-activity', () => {
  const palette = createTuiPalette('none', 'dark')

  it('formats icons, compact messages, count badges, and renders activity pane rows', () => {
    expect(formatActivityIcon('warn', palette)).toBe('!')
    expect(styleActivityText('Failed', 'error', palette)).toBe('Failed')
    expect(styleActivityCountBadge('×3', 'warn', palette)).toBe('×3')
    expect(
      formatCompactActivityMessage('Task ENG-42 failed because of a very long reason here', 28),
    ).toContain('ENG-42')

    const entry = {
      timestamp: '12:00:00',
      level: 'warn' as const,
      message: 'Blocked waiting for prerequisite ENG-99 to complete before continuing',
      boardKey: 'ENG',
      count: 2,
    }
    expect(formatActivityMessageWithBoardPrefix(entry, true)).toBe(
      'ENG · Blocked waiting for prerequisite ENG-99 to complete before continuing',
    )

    const collapsed = renderCollapsedActivityLine(entry, 50, palette, true)
    expect(visibleLength(collapsed)).toBeLessThanOrEqual(50)

    const expanded = renderExpandedActivityLines(entry, 50, 4, palette, true)
    expect(expanded.length).toBeGreaterThanOrEqual(1)

    const base = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
      initialView: 'workers',
    })
    const pane = renderActivityLogPane({
      state: { ...base, runnerActivity: [entry], expandedActivityIndex: 0 },
      width: 60,
      height: 8,
      palette,
      originY: 2,
    })
    expect(pane.lines).toHaveLength(8)
    expect(pane.rows?.length ?? 0).toBeGreaterThanOrEqual(1)
  })
})
