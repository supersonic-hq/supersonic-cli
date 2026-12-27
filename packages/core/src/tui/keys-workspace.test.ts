import { describe, expect, it } from 'vitest'
import type { BoardSnapshot } from '../mcp-client'
import { handleCalendarKey, handleDocsKey, jumpToCalendarLink } from './keys-workspace'
import { createInitialCockpitState } from './state'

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
    tasks: [
      {
        id: 't1',
        key: 'ENG-1',
        title: 'Release prep',
        status: 'Ready',
        role: 'developer',
        assignee_kind: 'role',
        due_date: '2026-06-05',
        blockers: [],
        prerequisites: [],
      },
    ],
  }
}

describe('tui/keys-workspace', () => {
  it('handles Docs search activation, typing, Escape close, and open_url', () => {
    const base = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
      initialView: 'docs',
      serverUrl: 'https://gosupersonic.sh',
    })
    const withDocs = {
      ...base,
      docs: {
        ...base.docs,
        pages: [{ id: 'doc-1', title: 'Architecture', parent_id: null, position: 0 }],
      },
    }

    const searchOpen = handleDocsKey(withDocs, '/', 8)
    expect(searchOpen.state.docs.searchActive).toBe(true)
    const typed = handleDocsKey(searchOpen.state, 'a', 8)
    expect(typed.state.docs.searchQuery).toBe('a')
    const submitted = handleDocsKey(typed.state, '\r', 8)
    expect(submitted.action).toEqual({ type: 'search_docs', query: 'a' })

    const closed = handleDocsKey(typed.state, '\u001b', 8)
    expect(closed.state.docs.searchActive).toBe(false)

    const openedWeb = handleDocsKey(withDocs, 'o', 8)
    expect(openedWeb.action.type).toBe('open_url')
  })

  it('handles Calendar navigation, link jump to task/document, and web open', () => {
    const base = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
      initialView: 'calendar',
      serverUrl: 'https://gosupersonic.sh',
    })
    const withEvent = {
      ...base,
      docs: {
        ...base.docs,
        pages: [{ id: 'doc-1', title: 'Spec', parent_id: null, position: 0 }],
      },
      calendar: {
        ...base.calendar,
        nowIso: '2026-06-01T12:00:00.000Z',
        selectedItemIndex: 1,
        events: [
          {
            id: 'ev-1',
            title: 'Sprint Review',
            starts_at: '2026-06-05T10:00:00.000Z',
            ends_at: '2026-06-05T11:00:00.000Z',
            document_id: 'doc-1',
            task_ids: ['t1'],
          },
        ],
      },
    }

    const jumpedDoc = jumpToCalendarLink(withEvent, 0)
    expect(jumpedDoc.state.activeView).toBe('docs')
    expect(jumpedDoc.action).toEqual({
      type: 'load_document',
      documentId: 'doc-1',
    })

    const jumpedTask = jumpToCalendarLink(withEvent, 1)
    expect(jumpedTask.state.activeView).toBe('board')
    expect(jumpedTask.state.showDetail).toBe(true)

    const openCalWeb = handleCalendarKey(withEvent, 'o', 8)
    expect(openCalWeb.action.type).toBe('open_url')
  })
})
