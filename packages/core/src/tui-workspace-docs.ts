import {
  Input,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui'
import type { DocumentSnapshot, LinkSearchItem, PageRecord } from './mcp-client'
import { formatOsc8Hyperlink } from './terminal'
import { getSharedMarkdownScrollPane } from './tui-components'
import {
  TUI_DOCS_READER_META_SPACER_MIN_HEIGHT,
  TUI_DOCS_SEARCH_SPACER_MIN_BUDGET,
  hasEmptyStateTopInset,
  resolvePaneInnerInset,
} from './tui-layout'
import {
  fitLine,
  renderSectionRule,
  type WorkspacePalette,
  type WorkspacePaneHitTarget,
  type WorkspaceRowHitTarget,
} from './tui-workspace-shared'
import { documentWebUrl } from './web'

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
