import { describe, expect, it } from 'vitest'
import { visibleWidth } from '@earendil-works/pi-tui'
import type { BoardSnapshot, BoardTaskSummary, CalendarEvent, PageRecord } from './mcp-client'
import { createTuiPalette } from './tui-theme'
import {
  buildCalendarAgenda,
  createInitialCalendarState,
  formatCalendarDayLabel,
  getCalendarItemLinks,
  getSelectedCalendarItem,
  renderCalendarSnapshot,
  renderCalendarView,
  renderCalendarViewWithLayout,
  renderMiniMonthGrid,
  toLocalDateKey,
} from './tui-workspace-calendar'

const PAGES: PageRecord[] = [
  { id: 'doc-1', title: 'Release Checklist', parent_id: null, position: 1, archive_root_id: null },
]

const TASKS: BoardTaskSummary[] = [
  {
    id: 'task-1',
    key: 'ENG-10',
    title: 'Ship calendar view',
    status: 'Ready',
    role: 'developer',
    assignee_kind: 'role',
    claimable: true,
    leased: false,
    blockers: [],
    prerequisites: [],
    due_date: '2026-05-15',
    board_id: 'board-1',
  },
]

const EVENTS: CalendarEvent[] = [
  {
    id: 'ev-past',
    title: 'Past Retro',
    starts_at: '2026-05-10T10:00:00',
    ends_at: '2026-05-10T10:45:00',
    document_id: null,
    task_ids: [],
  },
  {
    id: 'ev-today',
    title: 'Design Sync',
    starts_at: '2026-05-15T14:00:00',
    ends_at: '2026-05-15T15:30:00',
    document_id: 'doc-1',
    task_ids: ['task-1'],
  },
]

const SNAPSHOT: BoardSnapshot = {
  board: {
    id: 'board-1',
    key: 'ENG',
    name: 'Engineering',
    roles: ['developer'],
    stage_order: ['Ready', 'Done'],
    statuses: {
      Ready: { kind: 'claimable', role: null },
      Done: { kind: 'completed', role: null },
    },
  },
  tasks: TASKS,
}

describe('tui-workspace-calendar', () => {
  const colorPalette = createTuiPalette('truecolor', 'dark')
  const plainPalette = createTuiPalette('none', 'dark')

  it('groups events and deadlines, hides past items by default, and resolves linked targets', () => {
    expect(toLocalDateKey(new Date(2026, 4, 15))).toBe('2026-05-15')
    expect(formatCalendarDayLabel('2026-05-15', '2026-05-15')).toContain('Today ·')
    expect(formatCalendarDayLabel('2026-05-16', '2026-05-15')).toContain('Tomorrow ·')
    expect(formatCalendarDayLabel('2026-05-14', '2026-05-15')).toContain('Yesterday ·')

    const upcoming = buildCalendarAgenda(EVENTS, TASKS, {
      showPast: false,
      nowIso: '2026-05-15T09:00:00',
    })
    expect(upcoming.hiddenPastCount).toBe(1)
    expect(upcoming.items.map((item) => item.kind)).toEqual(['deadline', 'event'])

    const calendar = createInitialCalendarState({
      events: EVENTS,
      loaded: true,
      selectedItemIndex: 1,
      nowIso: '2026-05-15T09:00:00',
    })
    const selected = getSelectedCalendarItem(calendar, TASKS)
    expect(selected?.kind).toBe('event')
    expect(getCalendarItemLinks(selected, PAGES, TASKS)).toEqual([
      { kind: 'document', id: 'doc-1', title: 'Release Checklist' },
      {
        kind: 'task',
        id: 'task-1',
        key: 'ENG-10',
        title: 'Ship calendar view',
        boardId: 'board-1',
      },
    ])
  })

  it('renders mini month grid and calendar layouts across 60, 90, 140 widths and NO_COLOR', () => {
    const mini = renderMiniMonthGrid({
      todayKey: '2026-05-15',
      focusDateKey: '2026-05-15',
      datesWithItems: new Set(['2026-05-15']),
      width: 34,
      palette: plainPalette,
    })
    expect(mini.join('\n')).toContain('May 2026')
    expect(mini.join('\n')).toContain('[15]')

    const calendar = createInitialCalendarState({
      events: EVENTS,
      loaded: true,
      selectedItemIndex: 1,
      nowIso: '2026-05-15T09:00:00',
    })

    for (const width of [60, 90, 140]) {
      for (const palette of [colorPalette, plainPalette]) {
        const { lines, panes } = renderCalendarViewWithLayout({
          calendar,
          snapshot: SNAPSHOT,
          pages: PAGES,
          serverUrl: 'https://gosupersonic.sh',
          projectId: 'proj-1',
          width,
          height: 20,
          palette,
          hyperlink: palette.enabled,
        })
        expect(lines).toHaveLength(20)
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        expect(panes.map((p) => p.kind)).toEqual(['calendar_agenda', 'calendar_detail'])
      }
    }

    const viewLines = renderCalendarView({
      calendar,
      snapshot: SNAPSHOT,
      pages: PAGES,
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'proj-1',
      width: 140,
      height: 20,
      palette: plainPalette,
      hyperlink: false,
    }).join('\n')
    expect(viewLines).toContain('May 2026')
    expect(viewLines).toContain('Design Sync')
    expect(viewLines).toContain('Release Checklist')

    const snapLines = renderCalendarSnapshot({
      calendar,
      snapshot: SNAPSHOT,
      pages: PAGES,
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'proj-1',
      width: 80,
      palette: plainPalette,
      hyperlink: false,
    }).join('\n')
    expect(snapLines).toContain('Calendar Agenda')
    expect(snapLines).toContain('ENG-10')
  })
})
