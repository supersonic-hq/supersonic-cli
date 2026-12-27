import { describe, expect, it } from 'vitest'
import type { BoardSnapshot } from '../mcp-client'
import { handleCockpitMouse, selectCalendarIndex, selectDocsIndex } from './mouse'
import { renderCockpitFrame } from './render-frame'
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
        title: 'Task 1',
        status: 'Ready',
        role: 'developer',
        assignee_kind: 'role',
        due_date: '2026-06-05',
        blockers: [],
        prerequisites: [],
      },
      {
        id: 't2',
        key: 'ENG-2',
        title: 'Task 2',
        status: 'Ready',
        role: 'developer',
        assignee_kind: 'role',
        due_date: '2026-06-06',
        blockers: [],
        prerequisites: [],
      },
    ],
  }
}

describe('tui/mouse', () => {
  it('handles view tab clicks and outside-help dismissal', () => {
    const base = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
    })
    const frame = renderCockpitFrame(base, { width: 100, height: 30, interactive: true })
    const workersTab = frame.hitMap.viewTabs.find((t) => t.view === 'workers')!
    const clickWorkers = handleCockpitMouse(
      base,
      {
        type: 'click',
        button: 'left',
        x: workersTab.rect.x,
        y: workersTab.rect.y,
        screenX: workersTab.rect.x,
        screenY: workersTab.rect.y,
        width: 100,
        height: 30,
        shift: false,
        alt: false,
        ctrl: false,
      },
      frame.hitMap,
    )
    expect(clickWorkers.handled).toBe(true)
    expect(clickWorkers.state.activeView).toBe('workers')

    const helpState = { ...base, showHelp: true }
    const helpFrame = renderCockpitFrame(helpState, { width: 100, height: 30, interactive: true })
    const outsideDismiss = handleCockpitMouse(
      helpState,
      {
        type: 'click',
        button: 'left',
        x: 0,
        y: 0,
        screenX: 0,
        screenY: 0,
        width: 100,
        height: 30,
        shift: false,
        alt: false,
        ctrl: false,
      },
      helpFrame.hitMap,
    )
    expect(outsideDismiss.state.showHelp).toBe(false)
  })

  it('selects Docs and Calendar indices cleanly', () => {
    const base = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
      initialView: 'docs',
    })
    const withDocs = {
      ...base,
      docs: {
        ...base.docs,
        pages: [
          { id: 'd1', title: 'One', parent_id: null, position: 0 },
          { id: 'd2', title: 'Two', parent_id: null, position: 1 },
        ],
      },
    }
    const pickedDoc = selectDocsIndex(withDocs, 1)
    expect(pickedDoc.state.docs.selectedPageIndex).toBe(1)
    expect(pickedDoc.action).toEqual({ type: 'load_document', documentId: 'd2' })

    const pickedCal = selectCalendarIndex(
      {
        ...base,
        activeView: 'calendar',
        calendar: { ...base.calendar, nowIso: '2026-06-01T12:00:00.000Z' },
      },
      1,
    )
    expect(pickedCal.calendar.selectedItemIndex).toBe(1)
  })
})
