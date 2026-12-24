import {
  Input,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui'
import type {
  BoardSnapshot,
  BoardTaskSummary,
  CalendarEvent,
  DocumentSnapshot,
  LinkSearchItem,
  PageRecord,
} from './mcp-client'
import { formatOsc8Hyperlink } from './terminal'
import { getSharedMarkdownScrollPane } from './tui-components'
import {
  TUI_CALENDAR_WIDE_INSPECTOR_SPACER_MIN_HEIGHT,
  TUI_DOCS_READER_META_SPACER_MIN_HEIGHT,
  TUI_DOCS_SEARCH_SPACER_MIN_BUDGET,
  TUI_STACKED_SPLIT_SPACER_MIN_BODY_HEIGHT,
  hasEmptyStateTopInset,
  resolvePaneInnerInset,
} from './tui-layout'
import type { TuiPalette } from './tui-theme'
import { calendarEventWebUrl, documentWebUrl, taskWebUrl } from './web'

export type CockpitWorkspaceView = 'board' | 'docs' | 'calendar' | 'workers'

export const WORKSPACE_VIEWS: readonly {
  readonly id: CockpitWorkspaceView
  readonly key: string
  readonly label: string
}[] = [
  { id: 'board', key: '1', label: 'Board' },
  { id: 'docs', key: '2', label: 'Docs' },
  { id: 'calendar', key: '3', label: 'Calendar' },
  { id: 'workers', key: '4', label: 'Workers' },
]

export interface DocsTreeNode {
  page: PageRecord
  depth: number
  hasChildren: boolean
  collapsed: boolean
  breadcrumb: string[]
}

export interface DocsViewState {
  pages: PageRecord[]
  loaded: boolean
  loading: boolean
  error: string | null
  collapsedIds: string[]
  selectedPageIndex: number
  treeScrollOffset: number
  sidebarVisible: boolean
  narrowMode: 'tree' | 'reader'
  activeDocument: DocumentSnapshot | null
  activeDocumentId: string | null
  documentLoading: boolean
  documentError: string | null
  readerScrollOffset: number
  searchActive: boolean
  searchQuery: string
  searchInput?: Input
  searchResults: LinkSearchItem[] | null
  searchLoading: boolean
  searchError: string | null
  searchNextCursor: string | null
  searchLoadingMore: boolean
  searchLoadMoreError: string | null
  selectedSearchIndex: number
}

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

export type WorkspacePalette = TuiPalette

const DOCS_MAX_PROSE_MEASURE = 72
const searchInputPlaceholderStyles = new WeakMap<Input, (text: string) => string>()

export function createDocsSearchInput(initialQuery = ''): Input {
  const input = new Input({
    prompt: '/ ',
    placeholder: 'Search docs (Enter to search, Esc to close)',
    placeholderStyle: (text) => {
      const style = searchInputPlaceholderStyles.get(input)
      return style ? style(text) : text
    },
  })
  if (initialQuery) {
    input.setValue(initialQuery)
  }
  return input
}

export function createInitialDocsState(initial: Partial<DocsViewState> = {}): DocsViewState {
  const initialQuery = initial.searchQuery ?? ''
  const searchInput = initial.searchInput ?? createDocsSearchInput(initialQuery)
  if (initial.searchInput && initial.searchInput.getValue() !== initialQuery) {
    initial.searchInput.setValue(initialQuery)
  }
  return {
    pages: initial.pages ?? [],
    loaded: initial.loaded ?? false,
    loading: initial.loading ?? false,
    error: initial.error ?? null,
    collapsedIds: initial.collapsedIds ?? [],
    selectedPageIndex: initial.selectedPageIndex ?? 0,
    treeScrollOffset: initial.treeScrollOffset ?? 0,
    sidebarVisible: initial.sidebarVisible ?? true,
    narrowMode: initial.narrowMode ?? 'tree',
    activeDocument: initial.activeDocument ?? null,
    activeDocumentId: initial.activeDocumentId ?? initial.activeDocument?.id ?? null,
    documentLoading: initial.documentLoading ?? false,
    documentError: initial.documentError ?? null,
    readerScrollOffset: initial.readerScrollOffset ?? 0,
    searchActive: initial.searchActive ?? false,
    searchQuery: initialQuery,
    searchInput,
    searchResults: initial.searchResults ?? null,
    searchLoading: initial.searchLoading ?? false,
    searchError: initial.searchError ?? null,
    searchNextCursor: initial.searchNextCursor ?? null,
    searchLoadingMore: initial.searchLoadingMore ?? false,
    searchLoadMoreError: initial.searchLoadMoreError ?? null,
    selectedSearchIndex: initial.selectedSearchIndex ?? 0,
  }
}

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

function padRight(text: string, width: number): string {
  const vis = visibleWidth(text)
  if (vis >= width) {
    return truncateToWidth(text, width, '…')
  }
  return `${text}${' '.repeat(width - vis)}`
}

function fitLine(text: string, width: number): string {
  const clamped = visibleWidth(text) > width ? truncateToWidth(text, width, '…') : text
  const vis = visibleWidth(clamped)
  return vis < width ? `${clamped}${' '.repeat(width - vis)}` : clamped
}

function renderSectionRule(
  width: number,
  palette: WorkspacePalette,
  title?: string,
  meta?: string,
): string {
  if (!title) {
    return palette.border('─'.repeat(Math.max(1, width)))
  }
  const hasMeta = Boolean(meta && meta.length > 0)
  const metaSuffix = hasMeta ? ` · ${meta}` : ''
  const maxLabelWidth = Math.max(1, width - 5)
  const combinedPlain = `${title}${metaSuffix}`

  let styled: string
  let labelW: number
  if (visibleWidth(combinedPlain) <= maxLabelWidth) {
    styled = hasMeta
      ? `${palette.boldPaper(title)}${palette.slate(` · ${meta}`)}`
      : palette.boldPaper(title)
    labelW = visibleWidth(combinedPlain)
  } else {
    const clipped = truncateToWidth(combinedPlain, maxLabelWidth, '…')
    styled = palette.boldPaper(clipped)
    labelW = visibleWidth(clipped)
  }

  const remaining = Math.max(0, width - labelW - 4)
  return `${palette.border('──')} ${styled} ${palette.border('─'.repeat(remaining))}`
}

// ---------------------------------------------------------------------------
// Workspace Switcher (Masthead Primary Navigation)
// ---------------------------------------------------------------------------

export interface WorkspaceRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface WorkspaceViewTabHitTarget {
  readonly view: CockpitWorkspaceView
  readonly rect: WorkspaceRect
}

export interface WorkspaceRowHitTarget {
  readonly y: number
  readonly index: number
}

export interface WorkspacePaneHitTarget {
  readonly kind: 'docs_tree' | 'docs_reader' | 'calendar_agenda' | 'calendar_detail'
  readonly rect: WorkspaceRect
  readonly maxScrollOffset?: number
  readonly rows?: readonly WorkspaceRowHitTarget[]
}

export interface WorkspaceSwitcherRenderResult {
  readonly line: string
  readonly tabs: readonly WorkspaceViewTabHitTarget[]
}

export function renderWorkspaceSwitcherWithLayout(params: {
  activeView: CockpitWorkspaceView
  width: number
  palette: WorkspacePalette
  y?: number
  counts?: {
    board?: number
    docs?: number
    calendar?: number
    workers?: number
    pausedRoles?: number
  }
}): WorkspaceSwitcherRenderResult {
  const { activeView, width, palette, counts } = params
  const y = params.y ?? 0
  const compact = width < 68

  const parts = WORKSPACE_VIEWS.map((view) => {
    const isActive = view.id === activeView
    const count = counts?.[view.id]
    const showCount = !compact && count !== undefined && (view.id === 'workers' ? count > 0 : false)
    const countText = showCount ? ` ${String(count)}` : ''
    const pausedSuffix =
      view.id === 'workers' && (counts?.pausedRoles ?? 0) > 0
        ? palette.enabled
          ? ` ▲${String(counts?.pausedRoles)}`
          : `!${String(counts?.pausedRoles)}`
        : ''

    let styled: string
    if (!palette.enabled) {
      styled = isActive
        ? `[${view.key} ${view.label}${countText}${pausedSuffix}]`
        : `${view.key} ${view.label}${countText}${pausedSuffix}`
    } else if (isActive) {
      styled = `${palette.boldOrange(view.key)} ${palette.underline(palette.boldPaper(view.label))}${showCount ? palette.boldTeal(countText) : ''}${pausedSuffix ? palette.boldAmber(pausedSuffix) : ''}`
    } else {
      styled = `${palette.slate(view.key)} ${palette.slate(view.label)}${showCount ? palette.teal(countText) : ''}${pausedSuffix ? palette.amber(pausedSuffix) : ''}`
    }
    return { view: view.id, styled, width: visibleWidth(styled) }
  })

  const sep = palette.enabled ? ` ${palette.border('·')} ` : ' · '
  const sepWidth = 3
  const tabs: WorkspaceViewTabHitTarget[] = []
  let cursorX = 0
  for (const part of parts) {
    if (cursorX >= width) {
      break
    }
    const clampedW = Math.max(0, Math.min(part.width, width - cursorX))
    if (clampedW > 0) {
      tabs.push({
        view: part.view,
        rect: { x: cursorX, y, width: clampedW, height: 1 },
      })
    }
    cursorX += part.width + sepWidth
  }

  const joined = parts.map((p) => p.styled).join(sep)
  if (visibleWidth(joined) <= width) {
    return { line: joined, tabs }
  }
  const clipped = truncateToWidth(joined, width, '…')
  return {
    line: palette.enabled ? clipped : stripTerminalSequences(clipped),
    tabs,
  }
}

export function renderWorkspaceSwitcher(params: {
  activeView: CockpitWorkspaceView
  width: number
  palette: WorkspacePalette
  counts?: {
    board?: number
    docs?: number
    calendar?: number
    workers?: number
    pausedRoles?: number
  }
}): string {
  return renderWorkspaceSwitcherWithLayout(params).line
}

// ---------------------------------------------------------------------------
// Docs Tree & Navigation Helpers
// ---------------------------------------------------------------------------

export function buildDocsTreeNodes(
  pages: readonly PageRecord[],
  collapsedIds: readonly string[] = [],
): DocsTreeNode[] {
  const activePages = pages.filter((p) => !p.archive_root_id)
  const byId = new Map<string, PageRecord>()
  for (const page of activePages) {
    byId.set(page.id, page)
  }

  const childrenMap = new Map<string | null, PageRecord[]>()
  for (const page of activePages) {
    const parentKey = page.parent_id && byId.has(page.parent_id) ? page.parent_id : null
    const bucket = childrenMap.get(parentKey)
    if (bucket) {
      bucket.push(page)
    } else {
      childrenMap.set(parentKey, [page])
    }
  }

  for (const list of childrenMap.values()) {
    list.sort((a, b) => {
      if (a.position !== b.position) {
        return a.position - b.position
      }
      const titleCmp = a.title.localeCompare(b.title)
      return titleCmp !== 0 ? titleCmp : a.id.localeCompare(b.id)
    })
  }

  const collapsedSet = new Set(collapsedIds)
  const result: DocsTreeNode[] = []
  const visited = new Set<string>()

  const visit = (parentId: string | null, depth: number, ancestorTitles: string[]) => {
    const siblings = childrenMap.get(parentId) ?? []
    for (const page of siblings) {
      if (visited.has(page.id)) {
        continue
      }
      visited.add(page.id)
      const kids = childrenMap.get(page.id) ?? []
      const hasChildren = kids.length > 0
      const collapsed = hasChildren && collapsedSet.has(page.id)
      const breadcrumb = [...ancestorTitles, page.title]
      result.push({
        page,
        depth,
        hasChildren,
        collapsed,
        breadcrumb,
      })
      if (hasChildren && !collapsed) {
        visit(page.id, depth + 1, breadcrumb)
      }
    }
  }

  visit(null, 0, [])
  return result
}

export function getDocsBreadcrumb(pages: readonly PageRecord[], documentId: string): string[] {
  const byId = new Map<string, PageRecord>()
  for (const page of pages) {
    byId.set(page.id, page)
  }

  const trail: string[] = []
  const seen = new Set<string>()
  let current = byId.get(documentId)
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    trail.unshift(current.title)
    current = current.parent_id ? byId.get(current.parent_id) : undefined
  }
  return trail
}

export function getSelectedDocNode(docs: DocsViewState): DocsTreeNode | undefined {
  const nodes = buildDocsTreeNodes(docs.pages, docs.collapsedIds)
  if (nodes.length === 0) {
    return undefined
  }
  const idx = Math.max(0, Math.min(nodes.length - 1, docs.selectedPageIndex))
  return nodes[idx]
}

export function getSelectedDocsTargetId(docs: DocsViewState): string | null {
  if (docs.searchResults !== null) {
    if (docs.searchResults.length === 0) {
      return null
    }
    const idx = Math.max(0, Math.min(docs.searchResults.length - 1, docs.selectedSearchIndex))
    return docs.searchResults[idx]?.id ?? null
  }
  return getSelectedDocNode(docs)?.page.id ?? null
}

// ---------------------------------------------------------------------------
// Docs Renderer (Impeccable Read Mode, @earendil-works/pi-tui)
// ---------------------------------------------------------------------------

function renderDocsSearchInputLine(
  docs: DocsViewState,
  width: number,
  palette: WorkspacePalette,
  hostFocused = true,
): string {
  const input = docs.searchInput ?? createDocsSearchInput(docs.searchQuery)
  if (palette.enabled) {
    searchInputPlaceholderStyles.set(input, palette.slate)
  } else {
    searchInputPlaceholderStyles.delete(input)
  }
  if (input.getValue() !== docs.searchQuery) {
    input.setValue(docs.searchQuery)
  }
  input.focused = docs.searchActive && hostFocused
  const rendered = input.render(Math.max(4, width))[0] ?? '/ '
  return fitLine(rendered, width)
}

function renderDocsTreePane(params: {
  docs: DocsViewState
  width: number
  height: number
  palette: WorkspacePalette
  originY?: number
  focused?: boolean
}): {
  lines: string[]
  scrollLabel: string
  headerTitle: string
  rows: WorkspaceRowHitTarget[]
} {
  const { docs, width, height, palette } = params
  const originY = params.originY ?? 0
  const hostFocused = params.focused ?? true
  const lines: string[] = []
  const rows: WorkspaceRowHitTarget[] = []
  if (height <= 0) {
    return { lines, scrollLabel: '', headerTitle: 'Pages', rows }
  }

  let listBudget = height
  let emittedSearchSpacer = false
  if (docs.searchActive || docs.searchResults !== null) {
    lines.push(renderDocsSearchInputLine(docs, width, palette, hostFocused))
    listBudget = Math.max(0, height - 1)
    if (listBudget >= TUI_DOCS_SEARCH_SPACER_MIN_BUDGET) {
      lines.push(' '.repeat(width))
      listBudget -= 1
      emittedSearchSpacer = true
    }
  }

  if (docs.searchResults !== null) {
    const results = docs.searchResults
    if (docs.searchLoading) {
      lines.push(fitLine(`  ${palette.slate('Searching documents…')}`, width))
    } else if (docs.searchError) {
      lines.push(fitLine(`  ${palette.coral(docs.searchError)}`, width))
    } else if (results.length === 0) {
      lines.push(
        fitLine(
          `  ${palette.slate(`No docs matching "${docs.searchQuery}". Esc to clear.`)}`,
          width,
        ),
      )
    } else {
      const hasFooterIndicator =
        listBudget >= 2 && (docs.searchLoadingMore || Boolean(docs.searchLoadMoreError))
      const rowBudget = hasFooterIndicator ? listBudget - 1 : listBudget
      const selectedIdx = Math.max(0, Math.min(results.length - 1, docs.selectedSearchIndex))
      const start = Math.max(
        0,
        Math.min(results.length - rowBudget, Math.max(0, selectedIdx - Math.floor(rowBudget / 2))),
      )
      const slice = results.slice(start, start + rowBudget)
      for (let i = 0; i < slice.length; i++) {
        const item = slice[i]!
        const isSelected = start + i === selectedIdx
        const marker = isSelected ? (palette.enabled ? palette.boldOrange('▸ ') : '> ') : '  '
        const titleBudget = Math.max(1, width - 3)
        const clipped = truncateToWidth(item.title, titleBudget, '…')
        const styledTitle = isSelected ? palette.boldPaper(clipped) : palette.paper(clipped)
        const row = `${marker}${styledTitle}`
        rows.push({ y: originY + lines.length, index: start + i })
        lines.push(
          isSelected && palette.enabled ? palette.paintRowSurface(row, width) : fitLine(row, width),
        )
      }
      if (hasFooterIndicator) {
        const footerText = docs.searchLoadingMore
          ? palette.slate('Loading more…')
          : palette.amber(
              truncateToWidth('! Load more failed · r or ↓ to retry', Math.max(1, width - 2), '…'),
            )
        lines.push(fitLine(`  ${footerText}`, width))
      }
    }

    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    const moreSuffix = docs.searchNextCursor ? '+' : ''
    const label =
      results.length > 0
        ? `${String(Math.min(results.length, docs.selectedSearchIndex + 1))}/${String(results.length)}${moreSuffix}`
        : '0/0'
    return { lines: lines.slice(0, height), scrollLabel: label, headerTitle: 'Search', rows }
  }

  if (!docs.loaded && !docs.error) {
    if (!emittedSearchSpacer && hasEmptyStateTopInset(listBudget)) {
      lines.push(' '.repeat(width))
    }
    if (lines.length < height) {
      lines.push(fitLine(`  ${palette.slate('Loading pages…')}`, width))
    }
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    return { lines, scrollLabel: '', headerTitle: 'Pages', rows }
  }

  if (docs.error && docs.pages.length === 0) {
    if (!emittedSearchSpacer && hasEmptyStateTopInset(listBudget)) {
      lines.push(' '.repeat(width))
    }
    if (lines.length < height) {
      lines.push(fitLine(`  ${palette.coral(docs.error)}`, width))
    }
    if (lines.length < height) {
      lines.push(fitLine(`  ${palette.slate('Press r to retry.')}`, width))
    }
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    return { lines, scrollLabel: 'err', headerTitle: 'Pages', rows }
  }

  const nodes = buildDocsTreeNodes(docs.pages, docs.collapsedIds)
  if (nodes.length === 0) {
    const emptyLines = [
      ...(!emittedSearchSpacer && hasEmptyStateTopInset(listBudget) ? [''] : []),
      `  ${palette.boldPaper('No documents yet')}`,
      `  ${palette.slate('Press o to open Docs in web app.')}`,
    ]
    for (const row of emptyLines) {
      if (lines.length < height) {
        lines.push(fitLine(row, width))
      }
    }
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    return { lines, scrollLabel: '0/0', headerTitle: 'Pages', rows }
  }

  const selectedIdx = Math.max(0, Math.min(nodes.length - 1, docs.selectedPageIndex))
  let scroll = Math.max(0, Math.min(docs.treeScrollOffset, Math.max(0, nodes.length - 1)))
  if (selectedIdx < scroll) {
    scroll = selectedIdx
  } else if (listBudget > 0 && selectedIdx >= scroll + listBudget) {
    scroll = selectedIdx - listBudget + 1
  }
  const maxScroll = Math.max(0, nodes.length - listBudget)
  scroll = Math.min(scroll, maxScroll)

  const visible = nodes.slice(scroll, scroll + listBudget)
  for (let i = 0; i < visible.length; i++) {
    const node = visible[i]!
    const isSelected = scroll + i === selectedIdx
    const isOpen = docs.activeDocumentId === node.page.id
    const indent = '  '.repeat(Math.min(node.depth, 4))
    const marker = isSelected ? (palette.enabled ? palette.boldOrange('▸') : '>') : ' '
    const chevron = node.hasChildren
      ? node.collapsed
        ? palette.slate('▸')
        : palette.slate('▾')
      : isOpen
        ? palette.teal('•')
        : palette.border('·')

    const prefixPlainWidth = 2 + indent.length + 2
    const titleBudget = Math.max(1, width - prefixPlainWidth - 1)
    const clippedTitle = truncateToWidth(node.page.title, titleBudget, '…')
    const styledTitle = isSelected
      ? palette.boldPaper(clippedTitle)
      : isOpen
        ? palette.tealHi(clippedTitle)
        : palette.paper(clippedTitle)

    const row = `${marker} ${indent}${chevron} ${styledTitle}`
    rows.push({ y: originY + lines.length, index: scroll + i })
    lines.push(
      isSelected && palette.enabled ? palette.paintRowSurface(row, width) : fitLine(row, width),
    )
  }

  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }

  const hasAbove = scroll > 0
  const hasBelow = scroll + listBudget < nodes.length
  const arrows = `${hasAbove ? '▲' : ''}${hasBelow ? '▼' : ''}`
  const scrollLabel = `${String(selectedIdx + 1)}/${String(nodes.length)}${arrows ? ` ${arrows}` : ''}`
  return { lines: lines.slice(0, height), scrollLabel, headerTitle: 'Pages', rows }
}

function renderDocsReaderPane(params: {
  docs: DocsViewState
  serverUrl: string
  projectId: string
  width: number
  height: number
  palette: WorkspacePalette
  hyperlink: boolean
  isNarrow: boolean
}): { lines: string[]; scrollLabel: string; headerTitle: string; maxScrollOffset: number } {
  const { docs, serverUrl, projectId, width, height, palette, hyperlink, isNarrow } = params
  const lines: string[] = []
  if (height <= 0) {
    return { lines, scrollLabel: '', headerTitle: 'Reader', maxScrollOffset: 0 }
  }

  if ((!docs.loaded && !docs.error) || (docs.documentLoading && !docs.activeDocument)) {
    const loadingLabel = !docs.loaded ? 'Loading pages…' : 'Loading document…'
    if (hasEmptyStateTopInset(height)) {
      lines.push(' '.repeat(width))
    }
    if (lines.length < height) {
      lines.push(fitLine(`  ${palette.slate(loadingLabel)}`, width))
    }
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    return { lines, scrollLabel: '', headerTitle: 'Reader', maxScrollOffset: 0 }
  }

  if (docs.documentError) {
    if (hasEmptyStateTopInset(height)) {
      lines.push(' '.repeat(width))
    }
    if (lines.length < height) {
      lines.push(fitLine(`  ${palette.coral(docs.documentError)}`, width))
    }
    if (lines.length < height) {
      lines.push(fitLine(`  ${palette.slate('Press r to retry, or o to open in web.')}`, width))
    }
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    return { lines, scrollLabel: 'err', headerTitle: 'Reader', maxScrollOffset: 0 }
  }

  const doc = docs.activeDocument
  if (!doc) {
    const topInset = hasEmptyStateTopInset(height) ? [''] : []
    const emptyMsg =
      docs.pages.length === 0
        ? [
            ...topInset,
            `  ${palette.boldPaper('No documents in this project yet')}`,
            `  ${palette.slate('Create briefs, specs, or ADRs in the Supersonic web app.')}`,
            `  ${palette.slate('Press o to open Documents in your browser.')}`,
          ]
        : [
            ...topInset,
            `  ${palette.boldPaper('Select a document to read')}`,
            `  ${palette.slate('Use ↑/↓ to navigate the page tree and Enter to open.')}`,
          ]
    for (const row of emptyMsg) {
      if (lines.length < height) {
        lines.push(fitLine(row, width))
      }
    }
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    return { lines, scrollLabel: '', headerTitle: 'Reader', maxScrollOffset: 0 }
  }

  // Comfortable ~72ch max prose measure inside reader pane (Impeccable Read mode),
  // always keeping >= 1-col horizontal clearance from the divider & edge when pane width >= 28.
  const minInset = resolvePaneInnerInset(width)
  const leftPad =
    width > DOCS_MAX_PROSE_MEASURE + 4
      ? Math.min(2, Math.floor((width - DOCS_MAX_PROSE_MEASURE) / 2))
      : minInset
  const proseWidth = Math.max(12, Math.min(DOCS_MAX_PROSE_MEASURE, width - leftPad - minInset))
  const padStr = ' '.repeat(leftPad)

  // Breadcrumb + rev badge + optional narrow back hint
  const trail = getDocsBreadcrumb(docs.pages, doc.id)
  const breadcrumbText = trail.length > 0 ? trail.join(' / ') : doc.title
  const revPlain = `rev ${String(doc.revision)}`
  const backHintPlain = isNarrow ? '← Esc  ' : ''
  const breadcrumbBudget = Math.max(6, proseWidth - revPlain.length - backHintPlain.length - 3)
  const clippedTrail = truncateToWidth(breadcrumbText, breadcrumbBudget, '…')
  const metaLeft = `${isNarrow ? palette.slate(backHintPlain) : ''}${palette.boldPaper(clippedTrail)}`
  const revStyled = palette.enabled ? palette.teal(revPlain) : `[${revPlain}]`
  const metaGap = Math.max(1, proseWidth - visibleWidth(metaLeft) - visibleWidth(revStyled))
  lines.push(fitLine(`${padStr}${metaLeft}${' '.repeat(metaGap)}${revStyled}`, width))

  // Clickable OSC 8 web link on second line when vertical space allows
  if (height >= 6) {
    const url = documentWebUrl(serverUrl, projectId, doc.id)
    const prefix = 'Web: '
    const urlBudget = Math.max(8, proseWidth - prefix.length)
    const visibleUrl = truncateToWidth(url, urlBudget, '…')
    const formattedUrl = hyperlink ? formatOsc8Hyperlink(url, visibleUrl) : visibleUrl
    lines.push(fitLine(`${padStr}${palette.slate(prefix)}${palette.tealHi(formattedUrl)}`, width))
  }

  if (height >= 8) {
    lines.push(fitLine(`${padStr}${palette.border('─'.repeat(Math.min(proseWidth, 32)))}`, width))
    if (height >= TUI_DOCS_READER_META_SPACER_MIN_HEIGHT && lines.length < height - 1) {
      lines.push(' '.repeat(width))
    }
  }

  const bodyBudget = Math.max(0, height - lines.length)
  let scrollLabel = ''
  let maxScrollOffset = 0
  if (bodyBudget > 0) {
    const markdownSource = doc.markdown.trim()
      ? doc.markdown
      : '_This document has no content yet. Press `o` to edit it in the web app._'
    const pane = getSharedMarkdownScrollPane('docs_reader', palette.depth, hyperlink, palette.theme)
    pane.setContent(markdownSource, palette.depth, hyperlink, palette.theme)
    const viewport = pane.renderViewport(proseWidth, bodyBudget, docs.readerScrollOffset)
    scrollLabel = viewport.scrollLabel
    maxScrollOffset = viewport.maxOffset
    for (const mdLine of viewport.lines) {
      lines.push(fitLine(`${padStr}${mdLine}`, width))
    }
  }

  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }

  return {
    lines: lines.slice(0, height),
    scrollLabel,
    headerTitle: doc.title,
    maxScrollOffset,
  }
}

export function renderDocsViewWithLayout(params: {
  docs: DocsViewState
  serverUrl: string
  projectId: string
  width: number
  viewportWidth?: number
  height: number
  palette: WorkspacePalette
  hyperlink: boolean
  originY?: number
  focused?: boolean
}): { lines: string[]; panes: WorkspacePaneHitTarget[] } {
  const { docs, serverUrl, projectId, width, height, palette, hyperlink } = params
  const originY = params.originY ?? 0
  const hostFocused = params.focused ?? true
  const layoutWidth = params.viewportWidth ?? width
  const lines: string[] = []
  const panes: WorkspacePaneHitTarget[] = []
  if (height <= 0) {
    return { lines, panes }
  }

  const isWide = layoutWidth >= 100
  const bodyHeight = Math.max(1, height - 1)
  const contentOriginY = originY + 1

  if (isWide && docs.sidebarVisible) {
    const leftWidth = Math.min(36, Math.max(24, Math.floor(width * 0.3)))
    const rightWidth = Math.max(20, width - leftWidth - 3)
    const tree = renderDocsTreePane({
      docs,
      width: leftWidth,
      height: bodyHeight,
      palette,
      originY: contentOriginY,
      focused: hostFocused,
    })
    const reader = renderDocsReaderPane({
      docs,
      serverUrl,
      projectId,
      width: rightWidth,
      height: bodyHeight,
      palette,
      hyperlink,
      isNarrow: false,
    })

    const leftRule = renderSectionRule(leftWidth, palette, tree.headerTitle, tree.scrollLabel)
    const rightRule = renderSectionRule(
      rightWidth + 1,
      palette,
      reader.headerTitle,
      reader.scrollLabel || undefined,
    )
    lines.push(`${leftRule}${palette.border('─┬')}${rightRule}`)
    for (let i = 0; i < bodyHeight; i++) {
      const l = tree.lines[i] ?? ' '.repeat(leftWidth)
      const r = reader.lines[i] ?? ' '.repeat(rightWidth)
      lines.push(`${l} ${palette.border('│')} ${r}`)
    }
    panes.push(
      {
        kind: 'docs_tree',
        rect: { x: 0, y: originY, width: leftWidth, height },
        rows: tree.rows,
      },
      {
        kind: 'docs_reader',
        rect: { x: leftWidth + 3, y: originY, width: rightWidth, height },
        maxScrollOffset: reader.maxScrollOffset,
      },
    )
    return {
      lines: lines
        .slice(0, height)
        .map((row) => (palette.enabled ? row : stripTerminalSequences(row))),
      panes,
    }
  }

  // Distraction-free wide (sidebar toggled off via 't') OR narrow drill-down reader
  if ((isWide && !docs.sidebarVisible) || (!isWide && docs.narrowMode === 'reader')) {
    const reader = renderDocsReaderPane({
      docs,
      serverUrl,
      projectId,
      width,
      height: bodyHeight,
      palette,
      hyperlink,
      isNarrow: !isWide,
    })
    const meta = [!docs.sidebarVisible && isWide ? 't sidebar' : '', reader.scrollLabel]
      .filter(Boolean)
      .join(' · ')
    lines.push(renderSectionRule(width, palette, reader.headerTitle, meta || undefined))
    lines.push(...reader.lines)
    panes.push({
      kind: 'docs_reader',
      rect: { x: 0, y: originY, width, height },
      maxScrollOffset: reader.maxScrollOffset,
    })
    return {
      lines: lines
        .slice(0, height)
        .map((row) => (palette.enabled ? row : stripTerminalSequences(row))),
      panes,
    }
  }

  // Narrow (< 100 cols) tree mode
  const tree = renderDocsTreePane({
    docs,
    width,
    height: bodyHeight,
    palette,
    originY: contentOriginY,
    focused: hostFocused,
  })
  lines.push(renderSectionRule(width, palette, tree.headerTitle, tree.scrollLabel))
  lines.push(...tree.lines)
  panes.push({
    kind: 'docs_tree',
    rect: { x: 0, y: originY, width, height },
    rows: tree.rows,
  })
  return {
    lines: lines
      .slice(0, height)
      .map((row) => (palette.enabled ? row : stripTerminalSequences(row))),
    panes,
  }
}

export function renderDocsView(params: {
  docs: DocsViewState
  serverUrl: string
  projectId: string
  width: number
  height: number
  palette: WorkspacePalette
  hyperlink: boolean
}): string[] {
  return renderDocsViewWithLayout(params).lines
}

export function renderDocsSnapshot(params: {
  docs: DocsViewState
  serverUrl: string
  projectId: string
  width: number
  palette: WorkspacePalette
  hyperlink: boolean
}): string[] {
  const { docs, serverUrl, projectId, width, palette, hyperlink } = params
  const lines: string[] = []
  const nodes = buildDocsTreeNodes(docs.pages, [])
  lines.push(renderSectionRule(width, palette, 'Documents', `${String(nodes.length)} pages`))
  if (nodes.length === 0) {
    lines.push(`  ${palette.slate('No documents in this project yet.')}`)
  } else {
    for (const node of nodes) {
      const indent = '  '.repeat(Math.min(node.depth, 4))
      const marker = docs.activeDocument?.id === node.page.id ? '*' : ' '
      lines.push(
        fitLine(
          `${marker} ${indent}${node.hasChildren ? '▾' : '·'} ${node.page.title} (${node.page.id})`,
          width,
        ).trimEnd(),
      )
    }
  }

  if (docs.activeDocument) {
    const doc = docs.activeDocument
    const proseWidth = Math.max(20, Math.min(DOCS_MAX_PROSE_MEASURE, width))
    lines.push(renderSectionRule(width, palette, doc.title, `rev ${String(doc.revision)}`))
    const url = documentWebUrl(serverUrl, projectId, doc.id)
    lines.push(`  Link: ${hyperlink ? formatOsc8Hyperlink(url) : url}`)
    const pane = getSharedMarkdownScrollPane(
      'docs_snapshot',
      palette.depth,
      hyperlink,
      palette.theme,
    )
    pane.setContent(doc.markdown, palette.depth, hyperlink, palette.theme)
    const rendered = pane.render(proseWidth)
    for (const row of rendered) {
      lines.push(row)
    }
  }
  return lines
}

// ---------------------------------------------------------------------------
// Calendar Agenda & Mini Month Grid Helpers
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Calendar Renderer (Impeccable Operate + Read Mode)
// ---------------------------------------------------------------------------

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
