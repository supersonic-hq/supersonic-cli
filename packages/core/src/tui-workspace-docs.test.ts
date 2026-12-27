import { describe, expect, it } from 'vitest'
import { visibleWidth } from '@earendil-works/pi-tui'
import type { DocumentSnapshot, PageRecord } from './mcp-client'
import { createTuiPalette } from './tui-theme'
import {
  buildDocsTreeNodes,
  createDocsSearchInput,
  createInitialDocsState,
  getDocsBreadcrumb,
  getSelectedDocNode,
  getSelectedDocsTargetId,
  renderDocsSnapshot,
  renderDocsView,
  renderDocsViewWithLayout,
} from './tui-workspace-docs'

const SAMPLE_PAGES: PageRecord[] = [
  { id: 'doc-root', title: 'Architecture', parent_id: null, position: 1, archive_root_id: null },
  {
    id: 'doc-child',
    title: 'TUI Design',
    parent_id: 'doc-root',
    position: 1,
    archive_root_id: null,
  },
  { id: 'doc-archived', title: 'Old Spec', parent_id: null, position: 2, archive_root_id: 'arch' },
]

const SAMPLE_DOC: DocumentSnapshot = {
  id: 'doc-child',
  title: 'TUI Design',
  revision: 4,
  markdown: '# TUI Design\n\nModular layout and keyboard navigation.',
  parent_id: 'doc-root',
  position: 1,
  archive_root_id: null,
}

describe('tui-workspace-docs', () => {
  const colorPalette = createTuiPalette('truecolor', 'dark')
  const plainPalette = createTuiPalette('none', 'dark')

  it('builds nested tree nodes, omits archived pages, and resolves breadcrumbs & selection', () => {
    const expanded = buildDocsTreeNodes(SAMPLE_PAGES, [])
    expect(expanded.map((n) => [n.page.id, n.depth, n.hasChildren])).toEqual([
      ['doc-root', 0, true],
      ['doc-child', 1, false],
    ])
    expect(getDocsBreadcrumb(SAMPLE_PAGES, 'doc-child')).toEqual(['Architecture', 'TUI Design'])

    const collapsed = buildDocsTreeNodes(SAMPLE_PAGES, ['doc-root'])
    expect(collapsed.map((n) => n.page.id)).toEqual(['doc-root'])

    const state = createInitialDocsState({
      pages: SAMPLE_PAGES,
      selectedPageIndex: 1,
      loaded: true,
    })
    expect(getSelectedDocNode(state)?.page.id).toBe('doc-child')
    expect(getSelectedDocsTargetId(state)).toBe('doc-child')

    const searching = createInitialDocsState({
      pages: SAMPLE_PAGES,
      searchResults: [
        { id: 'doc-root', kind: 'document', title: 'Architecture', path: '/documents/doc-root' },
      ],
      selectedSearchIndex: 0,
    })
    expect(getSelectedDocsTargetId(searching)).toBe('doc-root')

    const input = createDocsSearchInput('spec')
    expect(input.getValue()).toBe('spec')
  })

  it('renders docs view across 60, 90, 140 widths and NO_COLOR within column bounds', () => {
    const docs = createInitialDocsState({
      pages: SAMPLE_PAGES,
      loaded: true,
      selectedPageIndex: 1,
      activeDocument: SAMPLE_DOC,
      activeDocumentId: SAMPLE_DOC.id,
    })

    for (const width of [60, 90, 140]) {
      for (const palette of [colorPalette, plainPalette]) {
        const { lines, panes } = renderDocsViewWithLayout({
          docs,
          serverUrl: 'https://gosupersonic.sh',
          projectId: 'proj-1',
          width,
          height: 18,
          palette,
          hyperlink: palette.enabled,
        })
        expect(lines).toHaveLength(18)
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        if (width >= 100) {
          expect(panes.map((p) => p.kind)).toEqual(['docs_tree', 'docs_reader'])
        } else {
          expect(panes.map((p) => p.kind)).toEqual(['docs_tree'])
        }
      }
    }

    const narrowReader = renderDocsView({
      docs: { ...docs, narrowMode: 'reader' },
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'proj-1',
      width: 60,
      height: 14,
      palette: plainPalette,
      hyperlink: false,
    })
    expect(narrowReader.join('\n')).toContain('TUI Design')
    expect(narrowReader.join('\n')).toContain('[rev 4]')
  })

  it('renders search results, error/loading states, and static snapshot', () => {
    const searchDocs = createInitialDocsState({
      pages: SAMPLE_PAGES,
      loaded: true,
      searchActive: true,
      searchQuery: 'TUI',
      searchResults: [
        { id: 'doc-child', kind: 'document', title: 'TUI Design', path: '/documents/doc-child' },
      ],
      searchNextCursor: 'cur-2',
      searchLoadingMore: true,
      activeDocument: SAMPLE_DOC,
      activeDocumentId: SAMPLE_DOC.id,
    })
    const rendered = renderDocsView({
      docs: searchDocs,
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'proj-1',
      width: 110,
      height: 16,
      palette: plainPalette,
      hyperlink: false,
    }).join('\n')
    expect(rendered).toContain('Search')
    expect(rendered).toContain('TUI Design')
    expect(rendered).toContain('Loading more…')

    const snapshot = renderDocsSnapshot({
      docs: createInitialDocsState({
        pages: SAMPLE_PAGES,
        loaded: true,
        activeDocument: SAMPLE_DOC,
        activeDocumentId: SAMPLE_DOC.id,
      }),
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'proj-1',
      width: 80,
      palette: plainPalette,
      hyperlink: false,
    }).join('\n')
    expect(snapshot).toContain('Documents')
    expect(snapshot).toContain('https://gosupersonic.sh/projects/proj-1/documents/doc-child')
  })
})
