import { describe, expect, it } from 'vitest'
import type {
  BoardSnapshot,
  BoardTaskSummary,
  CalendarEvent,
  DocumentSnapshot,
  PageRecord,
} from './mcp-client'
import {
  createInitialCockpitState,
  handleCockpitKey,
  handleCockpitMouse,
  renderCockpit,
  renderCockpitFrame,
  stripAnsi,
  visibleLength,
} from './tui'
import { createTuiPalette } from './tui-theme'
import {
  buildCalendarAgenda,
  buildDocsTreeNodes,
  createInitialCalendarState,
  createInitialDocsState,
  getCalendarItemLinks,
  getDocsBreadcrumb,
  renderCalendarViewWithLayout,
  renderDocsViewWithLayout,
  renderMiniMonthGrid,
} from './tui-workspace'

const SAMPLE_BOARD: BoardSnapshot = {
  board: {
    id: 'b-eng',
    name: 'Engineering',
    key: 'ENG',
    roles: ['developer', 'reviewer'],
    stage_order: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'],
    statuses: {
      Backlog: { kind: 'waiting', role: null },
      Ready: { kind: 'claimable', role: null },
      'In progress': { kind: 'working', role: null },
      'In review': { kind: 'claimable', role: null },
      Done: { kind: 'completed', role: null },
    },
  },
  tasks: [
    {
      id: 't-214',
      key: 'ENG-214',
      title: 'Adopt pi-tui differential renderer',
      status: 'Done',
      role: 'developer',
      assignee_kind: 'role',
      due_date: '2026-12-20',
      leased: false,
      checkpoint: 'Merged in #36.',
      blockers: [],
      prerequisites: [],
    },
    {
      id: 't-215',
      key: 'ENG-215',
      title: 'Add read-only Docs and Calendar views',
      status: 'In progress',
      role: 'developer',
      assignee_kind: 'role',
      due_date: '2026-12-21',
      leased: true,
      lease_run: 'run-215',
      checkpoint: 'Implementing pi-tui Docs & Calendar views.',
      blockers: [],
      prerequisites: [],
    },
    {
      id: 't-216',
      key: 'ENG-216',
      title: 'Ship Herdr remote Docs & Calendar mod',
      status: 'Ready',
      role: 'developer',
      assignee_kind: 'role',
      due_date: '2026-12-23',
      leased: false,
      checkpoint: null,
      blockers: [],
      prerequisites: [],
    },
  ],
}

const SAMPLE_PAGES: PageRecord[] = [
  { id: 'doc-arch', title: 'Architecture', parent_id: null, position: 0 },
  { id: 'doc-adr1', title: 'ADR-001: pi-tui Engine', parent_id: 'doc-arch', position: 0 },
  { id: 'doc-adr2', title: 'ADR-002: Remote Links', parent_id: 'doc-arch', position: 1 },
  { id: 'doc-runbook', title: 'Release Runbook', parent_id: null, position: 1 },
]

const SAMPLE_DOC: DocumentSnapshot = {
  id: 'doc-adr1',
  title: 'ADR-001: pi-tui Engine',
  revision: 4,
  markdown: [
    '# ADR-001: Adopt pi-tui',
    '',
    'Supersonic adopts `@earendil-works/pi-tui` for flicker-free differential rendering, native Markdown prose formatting, and clean keyboard handling.',
    '',
    '## Key Decisions',
    '',
    ...Array.from(
      { length: 24 },
      (_, idx) =>
        `- Decision ${String(idx + 1)}: Maintain comfortable ~72ch prose measure for long-form technical reading.`,
    ),
  ].join('\n'),
}

const SAMPLE_EVENTS: CalendarEvent[] = [
  {
    id: 'ev-past',
    title: 'Sprint Kickoff',
    starts_at: '2026-12-19T16:00:00Z',
    ends_at: '2026-12-19T16:30:00Z',
    document_id: 'doc-arch',
    task_ids: ['t-214'],
  },
  {
    id: 'ev-today',
    title: 'TUI Design & Craft Review',
    starts_at: '2026-12-21T16:00:00Z',
    ends_at: '2026-12-21T17:00:00Z',
    document_id: 'doc-adr1',
    task_ids: ['t-215'],
  },
  {
    id: 'ev-tomorrow',
    title: 'Release Readiness Sync',
    starts_at: '2026-12-22T15:00:00Z',
    ends_at: '2026-12-22T15:45:00Z',
    document_id: 'doc-runbook',
    task_ids: ['t-215', 't-216'],
  },
]

function assertFitsViewport(rendered: string, width: number, height: number): string[] {
  const lines = rendered.split('\n')
  expect(lines.length).toBeLessThanOrEqual(height)
  for (const line of lines) {
    expect(visibleLength(line)).toBeLessThanOrEqual(width)
  }
  return lines
}

function makeClick(x: number, y: number, width: number, height: number) {
  return {
    type: 'click' as const,
    button: 'left' as const,
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
    clickCount: 1,
  }
}

describe('Docs & Calendar TUI views (tui-workspace)', () => {
  it('builds nested Docs tree nodes with collapse/expand and breadcrumbs', () => {
    const expanded = buildDocsTreeNodes(SAMPLE_PAGES, [])
    expect(expanded.map((n) => `${String(n.depth)}:${n.page.id}`)).toEqual([
      '0:doc-arch',
      '1:doc-adr1',
      '1:doc-adr2',
      '0:doc-runbook',
    ])
    expect(expanded[0]?.hasChildren).toBe(true)
    expect(expanded[0]?.collapsed).toBe(false)

    const collapsed = buildDocsTreeNodes(SAMPLE_PAGES, ['doc-arch'])
    expect(collapsed.map((n) => n.page.id)).toEqual(['doc-arch', 'doc-runbook'])
    expect(collapsed[0]?.collapsed).toBe(true)

    expect(getDocsBreadcrumb(SAMPLE_PAGES, 'doc-adr1')).toEqual([
      'Architecture',
      'ADR-001: pi-tui Engine',
    ])
  })

  it('handles Docs navigation, folder folding (h/l), sidebar toggle (t), search (/), narrow drill-down, scrolling, and open (o)', () => {
    let state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-eng',
      snapshot: SAMPLE_BOARD,
      initialView: 'docs',
      docs: {
        pages: SAMPLE_PAGES,
        loaded: true,
        activeDocument: SAMPLE_DOC,
        activeDocumentId: SAMPLE_DOC.id,
      },
    })

    // Collapse root folder with 'h'
    state = handleCockpitKey(state, 'h').state
    expect(state.docs.collapsedIds).toContain('doc-arch')

    // Expand root folder with 'l'
    state = handleCockpitKey(state, 'l').state
    expect(state.docs.collapsedIds).not.toContain('doc-arch')

    // Move down to doc-adr1 (index 1)
    const moveDown = handleCockpitKey(state, 'j')
    state = moveDown.state
    expect(state.docs.selectedPageIndex).toBe(1)

    // Press Enter -> narrowMode becomes 'reader'
    state = handleCockpitKey(state, '\r').state
    expect(state.docs.narrowMode).toBe('reader')

    // Scroll reader down & up via J / K / Ctrl+D / Ctrl+U
    state = handleCockpitKey(state, 'J', { pageSize: 10 }).state
    expect(state.docs.readerScrollOffset).toBe(1)
    state = handleCockpitKey(state, '\u0004', { pageSize: 10 }).state
    expect(state.docs.readerScrollOffset).toBe(6)
    state = handleCockpitKey(state, '\u0015', { pageSize: 10 }).state
    expect(state.docs.readerScrollOffset).toBe(1)
    state = handleCockpitKey(state, 'K', { pageSize: 10 }).state
    expect(state.docs.readerScrollOffset).toBe(0)

    // Backspace returns to narrow tree mode
    state = handleCockpitKey(state, '\u007f').state
    expect(state.docs.narrowMode).toBe('tree')

    // Toggle sidebar for distraction-free reading with 't'
    state = handleCockpitKey(state, 't').state
    expect(state.docs.sidebarVisible).toBe(false)
    state = handleCockpitKey(state, 't').state
    expect(state.docs.sidebarVisible).toBe(true)

    // Open in web with 'o'
    const openRes = handleCockpitKey(state, 'o')
    expect(openRes.action).toEqual({
      type: 'open_url',
      url: 'https://gosupersonic.sh/projects/p-1/documents/doc-adr1',
      label: 'ADR-001: pi-tui Engine',
    })

    // Search via '/' -> type 'pi-tui' -> Enter emits search_docs action
    state = handleCockpitKey(state, '/').state
    expect(state.docs.searchActive).toBe(true)
    for (const ch of 'pi-tui') {
      state = handleCockpitKey(state, ch).state
    }
    expect(state.docs.searchQuery).toBe('pi-tui')
    const submitRes = handleCockpitKey(state, '\r')
    expect(submitRes.action).toEqual({ type: 'search_docs', query: 'pi-tui' })
    expect(submitRes.state.docs.searchActive).toBe(false)
  })

  it('renders 2 Docs responsively across 60x20, 90x28, 140x40, and NO_COLOR with zero line overflow', () => {
    const state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-eng',
      snapshot: SAMPLE_BOARD,
      initialView: 'docs',
      docs: {
        pages: SAMPLE_PAGES,
        loaded: true,
        selectedPageIndex: 1,
        activeDocument: SAMPLE_DOC,
        activeDocumentId: SAMPLE_DOC.id,
      },
    })

    // Wide 140x40: split tree + reader with breadcrumb and rev badge
    const wide = renderCockpit(state, {
      width: 140,
      height: 40,
      color: 'truecolor',
      hyperlink: true,
      interactive: true,
    })
    assertFitsViewport(wide, 140, 40)
    const widePlain = stripAnsi(wide)
    expect(widePlain).toContain('1 Board · 2 Docs · 3 Calendar · 4 Workers')
    expect(widePlain).toContain('Architecture')
    expect(widePlain).toContain('rev 4')
    expect(widePlain).toContain('ADR-001: Adopt pi-tui')

    // Medium 90x28 (narrow < 100 cols): tree mode first, then reader drill-down
    const medTree = renderCockpit(state, {
      width: 90,
      height: 28,
      color: 'truecolor',
      interactive: true,
    })
    assertFitsViewport(medTree, 90, 28)
    expect(stripAnsi(medTree)).toContain('Pages')

    const medReader = renderCockpit(
      { ...state, docs: { ...state.docs, narrowMode: 'reader' } },
      { width: 90, height: 28, color: 'truecolor', interactive: true },
    )
    assertFitsViewport(medReader, 90, 28)
    expect(stripAnsi(medReader)).toContain('← Esc')

    // Narrow 60x20 & NO_COLOR
    const narrow = renderCockpit(state, {
      width: 60,
      height: 20,
      color: 'truecolor',
      interactive: true,
    })
    assertFitsViewport(narrow, 60, 20)

    const noColor = renderCockpit(state, {
      width: 120,
      height: 28,
      color: 'none',
      interactive: true,
    })
    expect(noColor).not.toContain('\u001b[')
    assertFitsViewport(noColor, 120, 28)
    expect(noColor).toContain('[2 Docs]')
    expect(noColor).toContain('[rev 4]')

    // Purposeful empty state only after pages have finished loading
    const unloadedDocsState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-eng',
      snapshot: SAMPLE_BOARD,
      initialView: 'docs',
      docs: { pages: [], loaded: false, loading: false },
    })
    for (const [w, h] of [
      [120, 24],
      [52, 24],
      [42, 20],
    ] as const) {
      const unloadedRender = stripAnsi(
        renderCockpit(unloadedDocsState, { width: w, height: h, color: 'none', interactive: true }),
      )
      assertFitsViewport(unloadedRender, w, h)
      expect(unloadedRender).toContain('Loading pages…')
      expect(unloadedRender).not.toContain('No documents yet')
      expect(unloadedRender).not.toContain('No documents in this project yet')
    }

    const emptyState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-eng',
      snapshot: SAMPLE_BOARD,
      initialView: 'docs',
      docs: { pages: [], loaded: true },
    })
    const emptyRender = stripAnsi(
      renderCockpit(emptyState, { width: 120, height: 24, color: 'none', interactive: true }),
    )
    expect(emptyRender).toContain('No documents')
  })

  it('builds chronological Calendar agenda with TODAY anchor, past toggle, and cross-view jumps to Docs & Board', () => {
    const agendaUpcoming = buildCalendarAgenda(SAMPLE_EVENTS, SAMPLE_BOARD.tasks, {
      showPast: false,
      nowIso: '2026-12-21T12:00:00Z',
    })
    expect(agendaUpcoming.hiddenPastCount).toBe(2) // ev-past + t-214
    expect(agendaUpcoming.groups[0]?.isToday).toBe(true)
    expect(agendaUpcoming.items.map((i) => i.id)).toEqual([
      'deadline:t-215',
      'event:ev-today',
      'event:ev-tomorrow',
      'deadline:t-216',
    ])

    const links = getCalendarItemLinks(agendaUpcoming.items[1], SAMPLE_PAGES, SAMPLE_BOARD.tasks)
    expect(links).toEqual([
      { kind: 'document', id: 'doc-adr1', title: 'ADR-001: pi-tui Engine' },
      {
        kind: 'task',
        id: 't-215',
        key: 'ENG-215',
        title: 'Add read-only Docs and Calendar views',
      },
    ])

    let state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-eng',
      snapshot: SAMPLE_BOARD,
      initialView: 'calendar',
      docs: { pages: SAMPLE_PAGES, loaded: true },
      calendar: {
        events: SAMPLE_EVENTS,
        loaded: true,
        nowIso: '2026-12-21T12:00:00Z',
      },
    })

    // First item is deadline:t-215 -> Enter jumps directly to 1 Board with ENG-215 detail open
    const jumpTask = handleCockpitKey(state, '\r')
    expect(jumpTask.state.activeView).toBe('board')
    expect(jumpTask.state.showDetail).toBe(true)
    expect(jumpTask.state.statusMessage).toContain('ENG-215')

    // Second item is event:ev-today -> Enter (and l / →) jumps directly to 2 Docs & requests load_document
    state = handleCockpitKey(state, 'j').state
    const jumpDoc = handleCockpitKey(state, '\r')
    expect(jumpDoc.state.activeView).toBe('docs')
    expect(jumpDoc.state.docs.activeDocumentId).toBe('doc-adr1')
    expect(jumpDoc.action).toEqual({ type: 'load_document', documentId: 'doc-adr1' })

    const jumpDocViaL = handleCockpitKey(state, 'l')
    expect(jumpDocViaL.state.activeView).toBe('docs')
    expect(jumpDocViaL.state.docs.activeDocumentId).toBe('doc-adr1')

    // G jumps to last agenda item and g jumps back to first (matching Board/Docs/Workers)
    const atBottom = handleCockpitKey(state, 'G')
    expect(atBottom.state.activeView).toBe('calendar')
    expect(atBottom.state.calendar.selectedItemIndex).toBe(agendaUpcoming.items.length - 1)

    const atTop = handleCockpitKey(atBottom.state, 'g')
    expect(atTop.state.activeView).toBe('calendar')
    expect(atTop.state.calendar.selectedItemIndex).toBe(0)

    // Press 'o' on event opens calendar event deep-link
    const openEv = handleCockpitKey(state, 'o')
    expect(openEv.action).toEqual({
      type: 'open_url',
      url: 'https://gosupersonic.sh/projects/p-1/calendar/ev-today',
      label: 'TUI Design & Craft Review',
    })

    // Toggle past items with 'a'
    const withPast = handleCockpitKey(state, 'a').state
    expect(withPast.calendar.showPast).toBe(true)
    expect(withPast.statusMessage).toContain('past and upcoming')
  })

  it('renders 3 Calendar responsively across 60x20, 90x28, 140x40 (with mini month grid), and NO_COLOR', () => {
    const state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-eng',
      snapshot: SAMPLE_BOARD,
      initialView: 'calendar',
      docs: { pages: SAMPLE_PAGES, loaded: true },
      calendar: {
        events: SAMPLE_EVENTS,
        loaded: true,
        selectedItemIndex: 1,
        nowIso: '2026-12-21T12:00:00Z',
      },
    })

    // Wide 140x40: includes Mini Month Grid with [21] today anchor & Inspector
    const wide = renderCockpit(state, {
      width: 140,
      height: 40,
      color: 'truecolor',
      hyperlink: true,
      interactive: true,
    })
    assertFitsViewport(wide, 140, 40)
    const widePlain = stripAnsi(wide)
    expect(widePlain).toContain('TODAY')
    expect(widePlain).toContain('DUE')
    expect(widePlain).toContain('ENG-215')
    expect(widePlain).toContain('TUI Design & Craft Review')
    expect(widePlain).toContain('Dec 2026')
    expect(widePlain).toContain('[21]')

    // Medium 90x28 & Narrow 60x20
    assertFitsViewport(
      renderCockpit(state, { width: 90, height: 28, color: 'truecolor', interactive: true }),
      90,
      28,
    )
    assertFitsViewport(
      renderCockpit(state, { width: 60, height: 20, color: 'truecolor', interactive: true }),
      60,
      20,
    )

    // NO_COLOR
    const noColor = renderCockpit(state, {
      width: 140,
      height: 30,
      color: 'none',
      interactive: true,
    })
    expect(noColor).not.toContain('\u001b[')
    assertFitsViewport(noColor, 140, 30)
    expect(noColor).toContain('[3 Calendar]')
    expect(noColor).toContain('[TODAY]')
    expect(noColor).toContain('[DUE]')
    expect(noColor).toContain('[21]')

    // Purposeful empty state
    const emptyState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-eng',
      snapshot: { ...SAMPLE_BOARD, tasks: [] },
      initialView: 'calendar',
      calendar: { events: [], loaded: true, nowIso: '2026-12-21T12:00:00Z' },
    })
    const emptyPlain = stripAnsi(
      renderCockpit(emptyState, { width: 100, height: 24, color: 'none', interactive: true }),
    )
    expect(emptyPlain).toContain('No scheduled events or deadlines')
  })

  it('highlights focusDateKey distinctly from todayKey and ordinary days in renderMiniMonthGrid (including NO_COLOR) (ENG-249)', () => {
    const colorPalette = createTuiPalette('truecolor')
    const plainPalette = createTuiPalette('none')

    const datesWithItems = new Set(['2026-12-21', '2026-12-22', '2026-12-24'])

    // Color mode: today=[21], focused=‹22› (underlined), hasItems=24•, ordinary=25
    const colorLines = renderMiniMonthGrid({
      todayKey: '2026-12-21',
      focusDateKey: '2026-12-22',
      datesWithItems,
      width: 34,
      palette: colorPalette,
    })
    for (const line of colorLines) {
      expect(visibleLength(line)).toBeLessThanOrEqual(34)
    }
    const colorJoined = colorLines.join('\n')
    const colorPlain = stripAnsi(colorJoined)
    expect(colorPlain).toContain('[21]')
    expect(colorPlain).toContain('‹22›')
    expect(colorPlain).toContain(' 24•')
    expect(colorPlain).toContain(' 25 ')
    expect(colorJoined).toContain('\u001b[4m')

    // NO_COLOR mode: today=[21], focused=<22>, hasItems=24*, ordinary=25
    const noColorLines = renderMiniMonthGrid({
      todayKey: '2026-12-21',
      focusDateKey: '2026-12-22',
      datesWithItems,
      width: 34,
      palette: plainPalette,
    })
    const noColorJoined = noColorLines.join('\n')
    expect(noColorJoined).not.toContain('\u001b[')
    expect(noColorJoined).toContain('[21]')
    expect(noColorJoined).toContain('<22>')
    expect(noColorJoined).toContain(' 24*')
    expect(noColorJoined).toContain(' 25 ')

    // When focusDateKey === todayKey, today's [21] gets underlined in color mode
    const focusTodayColor = renderMiniMonthGrid({
      todayKey: '2026-12-21',
      focusDateKey: '2026-12-21',
      datesWithItems,
      width: 34,
      palette: colorPalette,
    }).join('\n')
    expect(focusTodayColor).toContain('\u001b[4m')
    expect(stripAnsi(focusTodayColor)).toContain('[21]')
  })

  it('registers clickable hit-targets for linked docs/tasks in calendar_detail across wide, medium, and narrow layouts (ENG-249)', () => {
    const state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-eng',
      snapshot: SAMPLE_BOARD,
      initialView: 'calendar',
      docs: { pages: SAMPLE_PAGES, loaded: true },
      calendar: {
        events: SAMPLE_EVENTS,
        loaded: true,
        selectedItemIndex: 1, // event:ev-today (linked to doc-adr1 and ENG-215)
        nowIso: '2026-12-21T12:00:00Z',
      },
    })

    for (const [w, h] of [
      [140, 40],
      [100, 28],
    ] as const) {
      const frame = renderCockpitFrame(state, { width: w, height: h, color: 'none' })
      const detailPane = frame.hitMap.panes.find((p) => p.kind === 'calendar_detail')
      expect(detailPane).toBeDefined()
      expect(detailPane!.rows?.length).toBe(2)

      const docRow = detailPane!.rows!.find((r) => r.index === 0)!
      const taskRow = detailPane!.rows!.find((r) => r.index === 1)!
      expect(stripAnsi(frame.lines[docRow.y] ?? '')).toContain('ADR-001')
      expect(stripAnsi(frame.lines[taskRow.y] ?? '')).toContain('ENG-215')

      // Click linked doc row -> opens Docs view and requests load_document
      const docClick = handleCockpitMouse(
        state,
        makeClick(detailPane!.rect.x + 2, docRow.y, w, h),
        frame.hitMap,
      )
      expect(docClick.handled).toBe(true)
      expect(docClick.state.activeView).toBe('docs')
      expect(docClick.state.docs.activeDocumentId).toBe('doc-adr1')
      expect(docClick.action).toEqual({ type: 'load_document', documentId: 'doc-adr1' })

      // Click linked task row -> jumps to Board task with detail open
      const taskClick = handleCockpitMouse(
        state,
        makeClick(detailPane!.rect.x + 2, taskRow.y, w, h),
        frame.hitMap,
      )
      expect(taskClick.handled).toBe(true)
      expect(taskClick.state.activeView).toBe('board')
      expect(taskClick.state.showDetail).toBe(true)
      expect(taskClick.state.statusMessage).toContain('ENG-215')

      // Click non-link row inside calendar_detail -> unhandled
      const nonLinkClick = handleCockpitMouse(
        state,
        makeClick(detailPane!.rect.x + 2, detailPane!.rect.y, w, h),
        frame.hitMap,
      )
      expect(nonLinkClick.handled).toBe(false)
    }

    // Narrow (< 90 cols) stacked layout: scrolled event links and deadline link are clickable
    const narrowScrolledState = {
      ...state,
      calendar: { ...state.calendar, detailScrollOffset: 2 },
    }
    const narrowFrame = renderCockpitFrame(narrowScrolledState, {
      width: 72,
      height: 24,
      color: 'none',
    })
    const narrowDetail = narrowFrame.hitMap.panes.find((p) => p.kind === 'calendar_detail')
    expect(narrowDetail).toBeDefined()
    const narrowDocRow = narrowDetail!.rows?.find((r) => r.index === 0)
    expect(narrowDocRow).toBeDefined()
    expect(stripAnsi(narrowFrame.lines[narrowDocRow!.y] ?? '')).toContain('ADR-001')
    const narrowClick = handleCockpitMouse(
      narrowScrolledState,
      makeClick(narrowDetail!.rect.x + 2, narrowDocRow!.y, 72, 24),
      narrowFrame.hitMap,
    )
    expect(narrowClick.handled).toBe(true)
    expect(narrowClick.state.activeView).toBe('docs')
    expect(narrowClick.action).toEqual({ type: 'load_document', documentId: 'doc-adr1' })
  })

  it('jumps cross-board from 3 Calendar linked tasks on Enter and g (ENG-318)', () => {
    const crossBoardEvent: CalendarEvent = {
      id: 'ev-cross',
      title: 'Content Launch Sync',
      starts_at: '2026-12-22T15:00:00Z',
      ends_at: '2026-12-22T16:00:00Z',
      document_id: null,
      task_ids: ['t-cnt-7'],
    }
    const cntTask: BoardTaskSummary = {
      id: 't-cnt-7',
      key: 'CNT-7',
      title: 'Publish launch announcement',
      status: 'Drafting',
      board_id: 'b-cnt',
      role: 'writer',
      assignee_kind: 'role',
      blockers: [],
      prerequisites: [],
    }

    const state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-eng',
      boards: [
        { id: 'b-eng', key: 'ENG', name: 'Engineering', runnerWatched: true },
        { id: 'b-cnt', key: 'CNT', name: 'Content', runnerWatched: true },
      ],
      projectTasks: [cntTask],
      snapshot: SAMPLE_BOARD,
      initialView: 'calendar',
      calendar: {
        events: [crossBoardEvent],
        loaded: true,
        nowIso: '2026-12-21T12:00:00Z',
      },
    })

    // Select the event row (index 1 after t-215 deadline on 2026-12-21)
    const onEvent = handleCockpitKey(state, 'j').state
    const viaEnter = handleCockpitKey(onEvent, '\r')
    expect(viaEnter.action).toEqual({
      type: 'jump_calendar_task',
      taskId: 't-cnt-7',
      boardId: 'b-cnt',
      taskKey: 'CNT-7',
    })

    // Pressing 'g' on a cross-board linked task also triggers the cross-board task jump
    const viaG = handleCockpitKey(onEvent, 'g')
    expect(viaG.action).toEqual({
      type: 'jump_calendar_task',
      taskId: 't-cnt-7',
      boardId: 'b-cnt',
      taskKey: 'CNT-7',
    })
  })

  it('preserves Docs Reader inner gutters, search/metadata spacers, and Calendar Mini-Month/Inspector spacing (ENG-332)', () => {
    const palette = createTuiPalette('none')

    // 1. Docs split at 100..112 cols keeps >= 1-col leftPad in Reader AND inserts blank row after metadata rule
    const docsState = createInitialDocsState({
      loaded: true,
      pages: [
        { id: 'doc-1', title: 'Design Brief', parent_id: null, position: 0 },
        { id: 'doc-2', title: 'Runbook', parent_id: null, position: 1 },
      ],
      activeDocumentId: 'doc-1',
      activeDocument: {
        id: 'doc-1',
        title: 'Design Brief',
        revision: 4,
        markdown: '# Overview\n\nReader prose keeps consistent inner clearance.',
      },
      searchActive: true,
      searchQuery: 'Design',
      searchResults: [
        { kind: 'document', id: 'doc-1', title: 'Design Brief', path: '/docs/doc-1' },
      ],
    })

    const docs110 = renderDocsViewWithLayout({
      docs: docsState,
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      width: 108,
      viewportWidth: 110,
      height: 20,
      palette,
      hyperlink: false,
      originY: 0,
    })
    const readerPane = docs110.panes.find((p) => p.kind === 'docs_reader')!
    const treePane = docs110.panes.find((p) => p.kind === 'docs_tree')!
    // Search input sits on row 1, blank spacer on row 2, first result on row 3
    expect(docs110.lines[1]?.slice(0, treePane.rect.width)).toContain('/ Design')
    expect(docs110.lines[2]?.slice(0, treePane.rect.width).trim()).toBe('')
    expect(docs110.lines[3]?.slice(0, treePane.rect.width)).toContain('Design Brief')
    expect(treePane.rows?.[0]?.y).toBe(3)

    // Reader keeps >= 1-col left inset away from divider `│ ` even at 110 cols
    const readerSlice = docs110.lines.map((l) => l.slice(readerPane.rect.x))
    expect(readerSlice[1]?.startsWith(' ')).toBe(true)
    expect(readerSlice[1]).toContain('Design Brief')
    // Metadata divider rule `────` is followed by 1 blank row before Markdown heading
    const metaRuleIdx = readerSlice.findIndex((l) => l.trim().startsWith('────'))
    expect(metaRuleIdx).toBeGreaterThan(0)
    expect(readerSlice[metaRuleIdx + 1]?.trim()).toBe('')
    expect(readerSlice[metaRuleIdx + 2]).toContain('Overview')

    // 2. Calendar wide (>= 120) has 1-col inner inset on Mini-Month & Inspector + blank row between them
    const calState = createInitialCalendarState({
      loaded: true,
      nowIso: '2026-12-24T10:00:00Z',
      events: [
        {
          id: 'ev-1',
          title: 'Launch Triage',
          starts_at: '2026-12-24T14:00:00Z',
          ends_at: '2026-12-24T15:00:00Z',
          document_id: 'doc-1',
          task_ids: [],
        },
      ],
    })
    const calWide = renderCalendarViewWithLayout({
      calendar: calState,
      snapshot: SAMPLE_BOARD,
      pages: docsState.pages,
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      width: 118,
      viewportWidth: 120,
      height: 22,
      palette,
      hyperlink: false,
      originY: 0,
    })
    const calDetailPane = calWide.panes.find((p) => p.kind === 'calendar_detail')!
    const calRight = calWide.lines.map((l) => l.slice(calDetailPane.rect.x))
    expect(calRight[1]?.startsWith(' Dec 2026')).toBe(true)
    const inspectorRuleIdx = calRight.findIndex((l) => l.includes('── Inspector'))
    expect(inspectorRuleIdx).toBeGreaterThan(3)
    expect(calRight[inspectorRuleIdx - 1]?.trim()).toBe('') // blank spacer between Mini-Month and Inspector
    expect(calRight[inspectorRuleIdx + 1]?.startsWith(' ')).toBe(true) // Inspector 1-col left inset

    // 3. Calendar stacked (< 90) inserts 1-row spacer between Agenda and Inspector with accurate hit rect
    const calStacked = renderCalendarViewWithLayout({
      calendar: calState,
      snapshot: SAMPLE_BOARD,
      pages: docsState.pages,
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      width: 80,
      viewportWidth: 80,
      height: 16,
      palette,
      hyperlink: false,
      originY: 0,
    })
    const stackedDetail = calStacked.panes.find((p) => p.kind === 'calendar_detail')!
    expect(calStacked.lines[stackedDetail.rect.y]).toContain('── Inspector')
    expect(calStacked.lines[stackedDetail.rect.y - 1]?.trim()).toBe('')
    expect(calStacked.lines[stackedDetail.rect.y + 1]?.startsWith(' ')).toBe(true)
  })
})
