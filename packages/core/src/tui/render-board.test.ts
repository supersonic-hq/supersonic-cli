import { describe, expect, it } from 'vitest'
import type { BoardSnapshot } from '../mcp-client'
import { createTuiPalette } from '../tui-theme'
import {
  buildDoneToggleHeaderAction,
  buildTaskDetailMarkdown,
  formatTaskHistoryEntry,
  renderDetailLines,
  renderHumanGateBanner,
  renderTabStripWithLayout,
  renderTaskListLines,
  renderTaskRow,
} from './render-board'
import { createInitialCockpitState } from './state'
import { visibleLength } from './text'

function makeSnapshot(): BoardSnapshot {
  return {
    board: {
      id: 'b1',
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer'],
      stage_order: ['Ready', 'Human', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        Human: { kind: 'human', role: null },
        Done: { kind: 'completed', role: null },
      },
      archived: false,
    },
    tasks: [
      {
        id: 't1',
        key: 'ENG-1',
        title: 'Implement split modules',
        description: 'Break large file into cohesive pieces.',
        status: 'Ready',
        role: 'developer',
        assignee_kind: 'role',
        leased: false,
        claimable: true,
        blockers: [],
        prerequisites: [],
      },
      {
        id: 't2',
        key: 'ENG-2',
        title: 'Review release',
        status: 'Human',
        role: null,
        assignee_kind: 'human',
        leased: false,
        claimable: false,
        blockers: [],
        prerequisites: [],
      },
    ],
    stage_counts: { Ready: 1, Human: 1, Done: 2 },
  }
}

describe('tui/render-board', () => {
  const palette = createTuiPalette('none', 'dark')

  it('renders tab strip, human gate banner, task list, and task detail within width bounds', () => {
    const state = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
      serverUrl: 'https://gosupersonic.sh',
    })

    const doneAction = buildDoneToggleHeaderAction(false, palette)
    expect(doneAction.plain).toContain('done')

    const tabStrip = renderTabStripWithLayout(state, 80, palette, 2)
    expect(visibleLength(tabStrip.line)).toBeLessThanOrEqual(80)
    expect(tabStrip.tabs.length).toBeGreaterThan(0)

    const banner = renderHumanGateBanner(state, 80, palette)
    expect(banner).not.toBeNull()

    const row = renderTaskRow({
      task: state.snapshot.tasks[0]!,
      snapshot: state.snapshot,
      selected: true,
      showStageBadge: true,
      keyColWidth: 6,
      width: 60,
      palette,
    })
    expect(visibleLength(row)).toBeLessThanOrEqual(60)

    const list = renderTaskListLines({
      state,
      width: 60,
      height: 12,
      palette,
      originY: 4,
    })
    expect(list.lines).toHaveLength(12)
    expect(list.rows.length).toBe(2)

    const historyLine = formatTaskHistoryEntry({
      action: 'claimed',
      status: 'In progress',
      role: 'developer',
      inserted_at: '2026-06-01T12:00:00.000Z',
    })
    expect(historyLine).toContain('claimed')

    const md = buildTaskDetailMarkdown(state.snapshot.tasks[0]!)
    expect(md).toContain('Checkpoint')

    const detail = renderDetailLines({
      state,
      width: 60,
      height: 10,
      palette,
      hyperlink: false,
    })
    expect(detail.lines).toHaveLength(10)
  })
})
