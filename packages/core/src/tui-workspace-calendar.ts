import { stripTerminalSequences, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import type { BoardSnapshot, BoardTaskSummary, CalendarEvent, PageRecord } from './mcp-client'
import { formatOsc8Hyperlink } from './terminal'
import {
  TUI_CALENDAR_WIDE_INSPECTOR_SPACER_MIN_HEIGHT,
  TUI_STACKED_SPLIT_SPACER_MIN_BODY_HEIGHT,
  hasEmptyStateTopInset,
  resolvePaneInnerInset,
} from './tui-layout'
import {
  fitLine,
  padRight,
  renderSectionRule,
  type WorkspacePalette,
  type WorkspacePaneHitTarget,
  type WorkspaceRowHitTarget,
} from './tui-workspace-shared'
import { calendarEventWebUrl, taskWebUrl } from './web'

export interface CalendarViewState {
  events: CalendarEvent[]
  loaded: boolean
  loading: boolean
  error: string | null
  nextCursor: string | null
  loadingMore: boolean
  loadMoreError: string | null
  showPast: boolean
  selectedItemIndex: number
  agendaScrollOffset: number
  detailScrollOffset: number
  selectedLinkIndex: number
  /** Optional ISO timestamp override for deterministic date grouping/testing. */
  nowIso?: string
}

export type CalendarAgendaItem =
  | {
      kind: 'event'
      id: string
      dateKey: string
      sortKey: string
      event: CalendarEvent
    }
  | {
      kind: 'deadline'
      id: string
      dateKey: string
      sortKey: string
      task: BoardTaskSummary
    }

export interface CalendarDayGroup {
  dateKey: string
  label: string
  isToday: boolean
  isPast: boolean
  items: CalendarAgendaItem[]
}

export interface CalendarAgendaModel {
  todayKey: string
  groups: CalendarDayGroup[]
  items: CalendarAgendaItem[]
  hiddenPastCount: number
  totalCount: number
  datesWithItems: Set<string>
}

export type CalendarLinkTarget =
  | { kind: 'document'; id: string; title: string }
  | { kind: 'task'; id: string; key: string; title: string; boardId?: string }

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const
const MONTH_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const

export function createInitialCalendarState(
  initial: Partial<CalendarViewState> = {},
): CalendarViewState {
  return {
    events: initial.events ?? [],
    loaded: initial.loaded ?? false,
    loading: initial.loading ?? false,
    error: initial.error ?? null,
    nextCursor: initial.nextCursor ?? null,
    loadingMore: initial.loadingMore ?? false,
    loadMoreError: initial.loadMoreError ?? null,
    showPast: initial.showPast ?? false,
    selectedItemIndex: initial.selectedItemIndex ?? 0,
    agendaScrollOffset: initial.agendaScrollOffset ?? 0,
    detailScrollOffset: initial.detailScrollOffset ?? 0,
    selectedLinkIndex: initial.selectedLinkIndex ?? 0,
    ...(initial.nowIso ? { nowIso: initial.nowIso } : {}),
  }
}

export function toLocalDateKey(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${String(y)}-${m}-${d}`
}

function parseIsoDateKey(isoDate: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate.trim())
  if (!match) {
    return null
  }
  const year = Number(match[1])
  const month = Number(match[2]) - 1
  const day = Number(match[3])
  return new Date(year, month, day)
}

function formatLocalTime(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function formatDuration(startsAt: Date, endsAt: Date): string {
  const diffMin = Math.max(0, Math.round((endsAt.getTime() - startsAt.getTime()) / 60_000))
  if (diffMin < 60) {
    return `${String(diffMin)}m`
  }
  const h = Math.floor(diffMin / 60)
  const m = diffMin % 60
  return m === 0 ? `${String(h)}h` : `${String(h)}h ${String(m)}m`
}

export function formatCalendarDayLabel(dateKey: string, todayKey: string): string {
  const date = parseIsoDateKey(dateKey)
  if (!date) {
    return dateKey
  }
  const todayDate = parseIsoDateKey(todayKey)
  const base = `${WEEKDAY_SHORT[date.getDay()]!} ${MONTH_SHORT[date.getMonth()]!} ${String(date.getDate())}`
  if (dateKey === todayKey) {
    return `Today · ${base}`
  }
  if (todayDate) {
    const tomorrow = new Date(
      todayDate.getFullYear(),
      todayDate.getMonth(),
      todayDate.getDate() + 1,
    )
    if (toLocalDateKey(tomorrow) === dateKey) {
      return `Tomorrow · ${base}`
    }
    const yesterday = new Date(
      todayDate.getFullYear(),
      todayDate.getMonth(),
      todayDate.getDate() - 1,
    )
    if (toLocalDateKey(yesterday) === dateKey) {
      return `Yesterday · ${base}`
    }
  }
  return base
}

export function buildCalendarAgenda(
  events: readonly CalendarEvent[],
  tasks: readonly BoardTaskSummary[],
  options: { showPast?: boolean; nowIso?: string } = {},
): CalendarAgendaModel {
  const now = options.nowIso ? new Date(options.nowIso) : new Date()
  const todayKey = toLocalDateKey(now)
  const allItems: CalendarAgendaItem[] = []
  const datesWithItems = new Set<string>()

  for (const event of events) {
    const start = new Date(event.starts_at)
    const dateKey = Number.isNaN(start.getTime())
      ? event.starts_at.slice(0, 10)
      : toLocalDateKey(start)
    const timeKey = Number.isNaN(start.getTime()) ? '00:00' : formatLocalTime(start)
    datesWithItems.add(dateKey)
    allItems.push({
      kind: 'event',
      id: `event:${event.id}`,
      dateKey,
      sortKey: `${dateKey}T1:${timeKey}:${event.title.toLowerCase()}:${event.id}`,
      event,
    })
  }

  for (const task of tasks) {
    if (!task.due_date) {
      continue
    }
    const dateKey = task.due_date.slice(0, 10)
    datesWithItems.add(dateKey)
    allItems.push({
      kind: 'deadline',
      id: `deadline:${task.id}`,
      dateKey,
      sortKey: `${dateKey}T0:${task.key}:${task.id}`,
      task,
    })
  }

  allItems.sort((a, b) => a.sortKey.localeCompare(b.sortKey))

  const showPast = options.showPast ?? false
  const pastItems = allItems.filter((item) => item.dateKey < todayKey)
  const visibleItems = showPast ? allItems : allItems.filter((item) => item.dateKey >= todayKey)

  const groupMap = new Map<string, CalendarAgendaItem[]>()
  for (const item of visibleItems) {
    const bucket = groupMap.get(item.dateKey)
    if (bucket) {
      bucket.push(item)
    } else {
      groupMap.set(item.dateKey, [item])
    }
  }

  const groups: CalendarDayGroup[] = []
  for (const [dateKey, items] of groupMap.entries()) {
    groups.push({
      dateKey,
      label: formatCalendarDayLabel(dateKey, todayKey),
      isToday: dateKey === todayKey,
      isPast: dateKey < todayKey,
      items,
    })
  }

  return {
    todayKey,
    groups,
    items: visibleItems,
    hiddenPastCount: showPast ? 0 : pastItems.length,
    totalCount: allItems.length,
    datesWithItems,
  }
}

export function getSelectedCalendarItem(
  calendar: CalendarViewState,
  tasks: readonly BoardTaskSummary[],
): CalendarAgendaItem | undefined {
  const model = buildCalendarAgenda(calendar.events, tasks, {
    showPast: calendar.showPast,
    ...(calendar.nowIso ? { nowIso: calendar.nowIso } : {}),
  })
  if (model.items.length === 0) {
    return undefined
  }
  const idx = Math.max(0, Math.min(model.items.length - 1, calendar.selectedItemIndex))
  return model.items[idx]
}

export function getCalendarItemLinks(
  item: CalendarAgendaItem | undefined,
  pages: readonly PageRecord[],
  tasks: readonly BoardTaskSummary[],
): CalendarLinkTarget[] {
  if (!item) {
    return []
  }
  if (item.kind === 'deadline') {
    return [
      {
        kind: 'task',
        id: item.task.id,
        key: item.task.key,
        title: item.task.title,
        ...(item.task.board_id ? { boardId: item.task.board_id } : {}),
      },
    ]
  }

  const targets: CalendarLinkTarget[] = []
  if (item.event.document_id) {
    const page = pages.find((p) => p.id === item.event.document_id)
    targets.push({
      kind: 'document',
      id: item.event.document_id,
      title: page?.title ?? `Document ${item.event.document_id.slice(0, 8)}`,
    })
  }
  for (const taskId of item.event.task_ids) {
    const task = tasks.find((t) => t.id === taskId)
    if (task) {
      targets.push({
        kind: 'task',
        id: task.id,
        key: task.key,
        title: task.title,
        ...(task.board_id ? { boardId: task.board_id } : {}),
      })
    } else {
      targets.push({
        kind: 'task',
        id: taskId,
        key: 'Task',
        title: `Task ${taskId.slice(0, 8)}`,
      })
    }
  }
  return targets
}

export function renderMiniMonthGrid(params: {
  todayKey: string
  focusDateKey?: string
  datesWithItems: ReadonlySet<string>
  width: number
  palette: WorkspacePalette
}): string[] {
  const { todayKey, focusDateKey, datesWithItems, width, palette } = params
  const anchor = parseIsoDateKey(focusDateKey ?? todayKey) ?? new Date()
  const year = anchor.getFullYear()
  const month = anchor.getMonth()
  const firstOfMonth = new Date(year, month, 1)
  const startDow = firstOfMonth.getDay()
  const daysInMonth = new Date(year, month + 1, 0).getDate()

  const innerPad = width >= 29 ? resolvePaneInnerInset(width) : 0
  const padStr = ' '.repeat(innerPad)
  const title = `${MONTH_SHORT[month]!} ${String(year)}`
  const lines: string[] = []
  lines.push(fitLine(`${padStr}${palette.boldPaper(title)}`, width))
  lines.push(fitLine(`${padStr}${palette.slate(' Su  Mo  Tu  We  Th  Fr  Sa')}`, width))

  let rowCells: string[] = []
  for (let i = 0; i < startDow; i++) {
    rowCells.push('    ')
  }

  for (let day = 1; day <= daysInMonth; day++) {
    const key = `${String(year)}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    const dayStr = String(day).padStart(2, ' ')
    const isToday = key === todayKey
    const isFocused = focusDateKey !== undefined && key === focusDateKey
    const hasItems = datesWithItems.has(key)

    let cell: string
    if (isToday) {
      const bracketed = `[${dayStr}]`
      if (palette.enabled) {
        cell = isFocused
          ? palette.underline(palette.boldOrange(bracketed))
          : palette.boldOrange(bracketed)
      } else {
        cell = bracketed
      }
    } else if (isFocused) {
      cell = palette.enabled
        ? `${palette.teal('‹')}${palette.underline(palette.boldTeal(dayStr))}${palette.teal('›')}`
        : `<${dayStr}>`
    } else if (hasItems) {
      const mark = palette.enabled ? palette.teal('•') : '*'
      cell = ` ${palette.boldPaper(dayStr)}${mark}`
    } else {
      cell = ` ${palette.slate(dayStr)} `
    }

    rowCells.push(cell)
    if (rowCells.length === 7) {
      lines.push(fitLine(`${padStr}${rowCells.join('')}`, width))
      rowCells = []
    }
  }

  if (rowCells.length > 0) {
    while (rowCells.length < 7) {
      rowCells.push('    ')
    }
    lines.push(fitLine(`${padStr}${rowCells.join('')}`, width))
  }

  return lines
}

function renderCalendarAgendaRow(params: {
  item: CalendarAgendaItem
  selected: boolean
  width: number
  palette: WorkspacePalette
}): string {
  const { item, selected, width, palette } = params
  const marker = selected ? (palette.enabled ? palette.boldOrange('▸ ') : '> ') : '  '

  if (item.kind === 'event') {
    const start = new Date(item.event.starts_at)
    const end = new Date(item.event.ends_at)
    const timeRange =
      !Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())
        ? `${formatLocalTime(start)}–${formatLocalTime(end)}`
        : 'All day    '
    const dot = palette.enabled ? palette.teal('●') : '*'
    const timeStyled = palette.slate(padRight(timeRange, 11))

    const badges: string[] = []
    if (item.event.document_id) {
      badges.push(palette.enabled ? palette.tealHi('doc') : '[doc]')
    }
    if (item.event.task_ids.length > 0) {
      const n = item.event.task_ids.length
      const txt = `${String(n)} ${n === 1 ? 'task' : 'tasks'}`
      badges.push(palette.enabled ? palette.slate(txt) : `[${txt}]`)
    }
    const rightMeta = badges.length > 0 && width >= 46 ? badges.join(' ') : ''
    const rightW = rightMeta ? visibleWidth(rightMeta) + 2 : 0
    const prefix = `${marker}${timeStyled} ${dot} `
    const prefixW = visibleWidth(prefix)
    const titleBudget = Math.max(4, width - prefixW - rightW - 1)
    const titleClipped = truncateToWidth(item.event.title, titleBudget, '…')
    const titleStyled = selected ? palette.boldPaper(titleClipped) : palette.paper(titleClipped)

    let line: string
    if (rightMeta) {
      const left = `${prefix}${titleStyled}`
      const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(rightMeta) - 1)
      line = `${left}${' '.repeat(gap)}${rightMeta} `
    } else {
      line = `${prefix}${titleStyled}`
    }
    return selected && palette.enabled ? palette.paintRowSurface(line, width) : fitLine(line, width)
  }

  // Task deadline row
  const dueBadge = palette.enabled ? palette.boldAmber('DUE') : '[DUE]'
  const keyStyled = selected ? palette.boldOrange(item.task.key) : palette.amber(item.task.key)
  const rightMeta =
    width >= 50 ? palette.slate([item.task.status, item.task.role].filter(Boolean).join(' · ')) : ''
  const rightW = rightMeta ? visibleWidth(rightMeta) + 2 : 0
  const prefix = `${marker}${dueBadge}  ${keyStyled}  `
  const prefixW = visibleWidth(prefix)
  const titleBudget = Math.max(4, width - prefixW - rightW - 1)
  const titleClipped = truncateToWidth(item.task.title, titleBudget, '…')
  const titleStyled = selected ? palette.boldPaper(titleClipped) : palette.paper(titleClipped)

  let line: string
  if (rightMeta) {
    const left = `${prefix}${titleStyled}`
    const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(rightMeta) - 1)
    line = `${left}${' '.repeat(gap)}${rightMeta} `
  } else {
    line = `${prefix}${titleStyled}`
  }
  return selected && palette.enabled ? palette.paintRowSurface(line, width) : fitLine(line, width)
}

function renderCalendarAgendaPane(params: {
  calendar: CalendarViewState
  model: CalendarAgendaModel
  width: number
  height: number
  palette: WorkspacePalette
  originY?: number
}): { lines: string[]; scrollLabel: string; rows: WorkspaceRowHitTarget[] } {
  const { calendar, model, width, height, palette } = params
  const originY = params.originY ?? 0
  const lines: string[] = []
  const rows: WorkspaceRowHitTarget[] = []
  if (height <= 0) {
    return { lines, scrollLabel: '', rows }
  }

  if (calendar.loading && !calendar.loaded) {
    if (hasEmptyStateTopInset(height)) {
      lines.push(' '.repeat(width))
    }
    if (lines.length < height) {
      lines.push(fitLine(`  ${palette.slate('Loading calendar events…')}`, width))
    }
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    return { lines, scrollLabel: '', rows }
  }

  if (calendar.error && model.items.length === 0) {
    if (hasEmptyStateTopInset(height)) {
      lines.push(' '.repeat(width))
    }
    if (lines.length < height) {
      lines.push(fitLine(`  ${palette.coral(calendar.error)}`, width))
    }
    if (lines.length < height) {
      lines.push(fitLine(`  ${palette.slate('Press r to retry.')}`, width))
    }
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    return { lines, scrollLabel: 'err', rows }
  }

  if (model.items.length === 0) {
    const emptyRows = [
      ...(hasEmptyStateTopInset(height) ? [''] : []),
      `  ${palette.boldPaper(model.hiddenPastCount > 0 ? 'No upcoming events or deadlines' : 'No scheduled events or deadlines')}`,
      model.hiddenPastCount > 0
        ? `  ${palette.slate(`${String(model.hiddenPastCount)} past ${model.hiddenPastCount === 1 ? 'item' : 'items'} hidden. Press a to show past items.`)}`
        : `  ${palette.slate('Press o to open Calendar in the Supersonic web app.')}`,
    ]
    for (const row of emptyRows) {
      if (lines.length < height) {
        lines.push(fitLine(row, width))
      }
    }
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    return { lines, scrollLabel: '0/0', rows }
  }

  // Build flat display rows with day headers + item rows, tracking selected item's row index
  const displayRows: Array<{ line: string; itemIndex: number | null }> = []
  const selectedIdx = Math.max(0, Math.min(model.items.length - 1, calendar.selectedItemIndex))
  let itemCursor = 0
  let selectedDisplayRow = 0

  for (let gIdx = 0; gIdx < model.groups.length; gIdx++) {
    const group = model.groups[gIdx]!
    if (gIdx > 0) {
      displayRows.push({ line: ' '.repeat(width), itemIndex: null })
    }
    const todayAnchor = group.isToday
      ? palette.enabled
        ? `${palette.boldOrange('TODAY')} ${palette.border('·')} `
        : '[TODAY] '
      : ''
    const headerText = group.isToday
      ? `${todayAnchor}${palette.boldPaper(group.label.replace(/^Today · /, ''))}`
      : group.isPast
        ? palette.slate(group.label)
        : palette.boldPaper(group.label)
    displayRows.push({ line: fitLine(` ${headerText}`, width), itemIndex: null })

    for (const item of group.items) {
      const isSelected = itemCursor === selectedIdx
      if (isSelected) {
        selectedDisplayRow = displayRows.length
      }
      displayRows.push({
        line: renderCalendarAgendaRow({ item, selected: isSelected, width, palette }),
        itemIndex: itemCursor,
      })
      itemCursor += 1
    }
  }

  const hasFooterIndicator =
    height >= 2 && (calendar.loadingMore || Boolean(calendar.loadMoreError))
  const listHeight = hasFooterIndicator ? height - 1 : height

  let scroll = Math.max(
    0,
    Math.min(calendar.agendaScrollOffset, Math.max(0, displayRows.length - 1)),
  )
  if (selectedDisplayRow < scroll) {
    scroll = Math.max(0, selectedDisplayRow - 1)
  } else if (selectedDisplayRow >= scroll + listHeight) {
    scroll = selectedDisplayRow - listHeight + 1
  }
  const maxScroll = Math.max(0, displayRows.length - listHeight)
  scroll = Math.min(scroll, maxScroll)

  const slice = displayRows.slice(scroll, scroll + listHeight)
  for (let i = 0; i < slice.length; i++) {
    const row = slice[i]!
    if (row.itemIndex !== null) {
      rows.push({ y: originY + i, index: row.itemIndex })
    }
    lines.push(row.line)
  }
  while (lines.length < listHeight) {
    lines.push(' '.repeat(width))
  }
  if (hasFooterIndicator) {
    const footerText = calendar.loadingMore
      ? palette.slate('Loading more…')
      : palette.amber(
          truncateToWidth('! Load more failed · r or ↓ to retry', Math.max(1, width - 2), '…'),
        )
    lines.push(fitLine(`  ${footerText}`, width))
  }
  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }

  const hasAbove = scroll > 0
  const hasBelow = scroll + listHeight < displayRows.length
  const arrows = `${hasAbove ? '▲' : ''}${hasBelow ? '▼' : ''}`
  const moreSuffix = calendar.nextCursor ? '+' : ''
  const pastTag = calendar.showPast
    ? 'all'
    : model.hiddenPastCount > 0
      ? `+${String(model.hiddenPastCount)} past`
      : 'upcoming'
  const scrollLabel = `${String(selectedIdx + 1)}/${String(model.items.length)}${moreSuffix} · ${pastTag}${arrows ? ` ${arrows}` : ''}`
  return { lines, scrollLabel, rows }
}

function renderCalendarDetailPane(params: {
  calendar: CalendarViewState
  item: CalendarAgendaItem | undefined
  pages: readonly PageRecord[]
  tasks: readonly BoardTaskSummary[]
  serverUrl: string
  projectId: string
  width: number
  height: number
  palette: WorkspacePalette
  hyperlink: boolean
  originY: number
}): { lines: string[]; maxScrollOffset: number; rows: WorkspaceRowHitTarget[] } {
  const {
    calendar,
    item,
    pages,
    tasks,
    serverUrl,
    projectId,
    width,
    height,
    palette,
    hyperlink,
    originY,
  } = params
  const rows: WorkspaceRowHitTarget[] = []
  if (height <= 0) {
    return { lines: [], maxScrollOffset: 0, rows }
  }

  const innerPad = resolvePaneInnerInset(width)
  const contentWidth = Math.max(1, width - innerPad * 2)
  const padStr = ' '.repeat(innerPad)
  const fitInset = (text: string): string => {
    const clipped =
      visibleWidth(text) > contentWidth ? truncateToWidth(text, contentWidth, '…') : text
    return fitLine(`${padStr}${clipped}`, width)
  }

  if (!item) {
    const emptyLines: string[] = []
    if (hasEmptyStateTopInset(height)) {
      emptyLines.push(' '.repeat(width))
    }
    if (emptyLines.length < height) {
      emptyLines.push(fitInset(palette.slate('Select an event or deadline to inspect.')))
    }
    while (emptyLines.length < height) {
      emptyLines.push(' '.repeat(width))
    }
    return { lines: emptyLines, maxScrollOffset: 0, rows }
  }

  const displayRows: { line: string; linkIndex: number | null }[] = []
  const pushRow = (line: string, linkIndex: number | null = null): void => {
    displayRows.push({ line, linkIndex })
  }

  const links = getCalendarItemLinks(item, pages, tasks)
  const activeLinkIdx =
    links.length > 0 ? Math.max(0, Math.min(links.length - 1, calendar.selectedLinkIndex)) : -1

  if (item.kind === 'event') {
    const start = new Date(item.event.starts_at)
    const end = new Date(item.event.ends_at)
    const dateLabel = Number.isNaN(start.getTime())
      ? item.event.starts_at
      : `${WEEKDAY_SHORT[start.getDay()]!} ${MONTH_SHORT[start.getMonth()]!} ${String(start.getDate())}, ${formatLocalTime(start)}–${formatLocalTime(end)} (${formatDuration(start, end)})`

    pushRow(fitInset(`${palette.teal('●')} ${palette.boldPaper(item.event.title)}`))
    pushRow(fitInset(`${palette.slate('When: ')}${palette.paper(dateLabel)}`))

    const url = calendarEventWebUrl(serverUrl, projectId, item.event.id)
    const visibleUrl = truncateToWidth(url, Math.max(8, contentWidth - 6), '…')
    pushRow(
      fitInset(
        `${palette.slate('Web:  ')}${palette.tealHi(hyperlink ? formatOsc8Hyperlink(url, visibleUrl) : visibleUrl)}`,
      ),
    )

    if (links.length > 0) {
      pushRow(' '.repeat(width))
      pushRow(fitInset(palette.boldPaper('Linked items (Enter or click):')))
      for (let i = 0; i < links.length; i++) {
        const link = links[i]!
        const isTarget = i === activeLinkIdx
        const marker = isTarget ? (palette.enabled ? palette.boldOrange('▸ ') : '> ') : '  '
        const badge = link.kind === 'document' ? palette.tealHi('Doc') : palette.amber(link.key)
        pushRow(fitInset(`${marker}${badge} ${palette.paper(link.title)}`), i)
      }
    } else {
      pushRow(' '.repeat(width))
      pushRow(fitInset(palette.slate('No linked documents or tasks.')))
    }
  } else {
    const task = item.task
    pushRow(
      fitInset(
        `${palette.boldAmber('DUE')} ${palette.boldOrange(task.key)} ${palette.boldPaper(task.title)}`,
      ),
      0,
    )
    pushRow(fitInset(`${palette.slate('Due:   ')}${palette.amber(task.due_date ?? '')}`))
    pushRow(
      fitInset(
        `${palette.slate('Stage: ')}${palette.paper(task.status)}${task.role ? palette.slate(` · ${task.role}`) : ''}`,
      ),
    )
    const url = taskWebUrl(serverUrl, projectId, task.id)
    const visibleUrl = truncateToWidth(url, Math.max(8, contentWidth - 7), '…')
    pushRow(
      fitInset(
        `${palette.slate('Web:   ')}${palette.tealHi(hyperlink ? formatOsc8Hyperlink(url, visibleUrl) : visibleUrl)}`,
      ),
    )
    pushRow(' '.repeat(width))
    pushRow(fitInset(palette.slate('Press Enter to open in 1 Board · o to open in web.')), 0)
  }

  const maxScrollOffset = Math.max(0, displayRows.length - height)
  const scroll = Math.max(0, Math.min(maxScrollOffset, calendar.detailScrollOffset))
  const slice = displayRows.slice(scroll, scroll + height)
  const sliced: string[] = []
  for (let i = 0; i < slice.length; i++) {
    const row = slice[i]!
    if (row.linkIndex !== null) {
      rows.push({ y: originY + i, index: row.linkIndex })
    }
    sliced.push(row.line)
  }
  while (sliced.length < height) {
    sliced.push(' '.repeat(width))
  }
  return { lines: sliced, maxScrollOffset, rows }
}

export function renderCalendarViewWithLayout(params: {
  calendar: CalendarViewState
  snapshot: BoardSnapshot
  allTasks?: readonly BoardTaskSummary[]
  pages: readonly PageRecord[]
  serverUrl: string
  projectId: string
  width: number
  viewportWidth?: number
  height: number
  palette: WorkspacePalette
  hyperlink: boolean
  originY?: number
}): { lines: string[]; panes: WorkspacePaneHitTarget[] } {
  const { calendar, snapshot, pages, serverUrl, projectId, width, height, palette, hyperlink } =
    params
  const tasksForCalendar = params.allTasks ?? snapshot.tasks
  const originY = params.originY ?? 0
  const layoutWidth = params.viewportWidth ?? width
  const lines: string[] = []
  const panes: WorkspacePaneHitTarget[] = []
  if (height <= 0) {
    return { lines, panes }
  }

  const model = buildCalendarAgenda(calendar.events, tasksForCalendar, {
    showPast: calendar.showPast,
    ...(calendar.nowIso ? { nowIso: calendar.nowIso } : {}),
  })
  const selectedItem =
    model.items.length > 0
      ? model.items[Math.max(0, Math.min(model.items.length - 1, calendar.selectedItemIndex))]
      : undefined
  const bodyHeight = Math.max(1, height - 1)
  const contentOriginY = originY + 1

  if (layoutWidth >= 90) {
    const isExtraWide = layoutWidth >= 120
    const rightWidth = isExtraWide
      ? Math.max(34, Math.min(44, Math.floor(width * 0.34)))
      : Math.floor(width * 0.4)
    const leftWidth = Math.max(24, width - rightWidth - 3)
    const agenda = renderCalendarAgendaPane({
      calendar,
      model,
      width: leftWidth,
      height: bodyHeight,
      palette,
      originY: contentOriginY,
    })

    const rightLines: string[] = []
    if (isExtraWide && bodyHeight >= 11) {
      const miniGrid = renderMiniMonthGrid({
        todayKey: model.todayKey,
        ...(selectedItem ? { focusDateKey: selectedItem.dateKey } : {}),
        datesWithItems: model.datesWithItems,
        width: rightWidth,
        palette,
      })
      rightLines.push(...miniGrid)
      if (bodyHeight >= TUI_CALENDAR_WIDE_INSPECTOR_SPACER_MIN_HEIGHT) {
        rightLines.push(' '.repeat(rightWidth))
      }
      rightLines.push(renderSectionRule(rightWidth, palette, 'Inspector'))
    }

    const detailBudget = Math.max(0, bodyHeight - rightLines.length)
    const detail = renderCalendarDetailPane({
      calendar,
      item: selectedItem,
      pages,
      tasks: tasksForCalendar,
      serverUrl,
      projectId,
      width: rightWidth,
      height: detailBudget,
      palette,
      hyperlink,
      originY: contentOriginY + rightLines.length,
    })
    rightLines.push(...detail.lines)

    const leftRule = renderSectionRule(leftWidth, palette, 'Agenda', agenda.scrollLabel)
    const rightRule = renderSectionRule(
      rightWidth + 1,
      palette,
      isExtraWide ? 'Month & Detail' : 'Inspector',
    )
    lines.push(`${leftRule}${palette.border('─┬')}${rightRule}`)
    for (let i = 0; i < bodyHeight; i++) {
      const l = agenda.lines[i] ?? ' '.repeat(leftWidth)
      const r = rightLines[i] ?? ' '.repeat(rightWidth)
      lines.push(`${l} ${palette.border('│')} ${r}`)
    }
    panes.push(
      {
        kind: 'calendar_agenda',
        rect: { x: 0, y: originY, width: leftWidth, height },
        rows: agenda.rows,
      },
      {
        kind: 'calendar_detail',
        rect: { x: leftWidth + 3, y: originY, width: rightWidth, height },
        maxScrollOffset: detail.maxScrollOffset,
        rows: detail.rows,
      },
    )
    return {
      lines: lines
        .slice(0, height)
        .map((row) => (palette.enabled ? row : stripTerminalSequences(row))),
      panes,
    }
  }

  // Narrow (< 90 cols): stacked Agenda + compact Detail inspector
  const hasSplitSpacer = bodyHeight >= TUI_STACKED_SPLIT_SPACER_MIN_BODY_HEIGHT
  const available = bodyHeight - (hasSplitSpacer ? 1 : 0)
  const detailHeight = Math.min(5, Math.max(3, Math.floor(available * 0.35)))
  const agendaHeight = Math.max(2, available - detailHeight - 1)
  const agenda = renderCalendarAgendaPane({
    calendar,
    model,
    width,
    height: agendaHeight,
    palette,
    originY: contentOriginY,
  })
  lines.push(renderSectionRule(width, palette, 'Agenda', agenda.scrollLabel))
  lines.push(...agenda.lines)
  if (hasSplitSpacer) {
    lines.push(' '.repeat(width))
  }
  const detailStartY = originY + lines.length
  lines.push(renderSectionRule(width, palette, 'Inspector'))
  const detail = renderCalendarDetailPane({
    calendar,
    item: selectedItem,
    pages,
    tasks: tasksForCalendar,
    serverUrl,
    projectId,
    width,
    height: detailHeight,
    palette,
    hyperlink,
    originY: detailStartY + 1,
  })
  lines.push(...detail.lines)
  panes.push(
    {
      kind: 'calendar_agenda',
      rect: { x: 0, y: originY, width, height: agendaHeight + 1 },
      rows: agenda.rows,
    },
    {
      kind: 'calendar_detail',
      rect: { x: 0, y: detailStartY, width, height: detailHeight + 1 },
      maxScrollOffset: detail.maxScrollOffset,
      rows: detail.rows,
    },
  )
  return {
    lines: lines
      .slice(0, height)
      .map((row) => (palette.enabled ? row : stripTerminalSequences(row))),
    panes,
  }
}

export function renderCalendarView(params: {
  calendar: CalendarViewState
  snapshot: BoardSnapshot
  allTasks?: readonly BoardTaskSummary[]
  pages: readonly PageRecord[]
  serverUrl: string
  projectId: string
  width: number
  height: number
  palette: WorkspacePalette
  hyperlink: boolean
}): string[] {
  return renderCalendarViewWithLayout(params).lines
}

export function renderCalendarSnapshot(params: {
  calendar: CalendarViewState
  snapshot: BoardSnapshot
  allTasks?: readonly BoardTaskSummary[]
  pages: readonly PageRecord[]
  serverUrl: string
  projectId: string
  width: number
  palette: WorkspacePalette
  hyperlink: boolean
}): string[] {
  const { calendar, snapshot, width, palette } = params
  const tasksForCalendar = params.allTasks ?? snapshot.tasks
  const model = buildCalendarAgenda(calendar.events, tasksForCalendar, {
    showPast: calendar.showPast,
    ...(calendar.nowIso ? { nowIso: calendar.nowIso } : {}),
  })
  const lines: string[] = []
  lines.push(
    renderSectionRule(width, palette, 'Calendar Agenda', `${String(model.items.length)} items`),
  )
  if (model.items.length === 0) {
    lines.push(`  ${palette.slate('No upcoming events or task deadlines.')}`)
    return lines
  }
  for (const group of model.groups) {
    lines.push(
      ` ${group.isToday ? palette.boldOrange(`TODAY · ${group.label.replace(/^Today · /, '')}`) : palette.boldPaper(group.label)}`,
    )
    for (const item of group.items) {
      lines.push(renderCalendarAgendaRow({ item, selected: false, width, palette }).trimEnd())
    }
  }
  return lines
}
