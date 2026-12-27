import { describe, expect, it } from 'vitest'
import type { BoardListener } from '../listeners'
import type { BoardSnapshot } from '../mcp-client'
import { createTuiPalette } from '../tui-theme'
import {
  formatListenerModeLabel,
  formatListenerSourceLabel,
  getActiveListenersForBoard,
  getFilteredBoardListenerEntries,
  renderBoardListenerRow,
  renderBoardListenersStrip,
} from './render-listeners'
import { createInitialCockpitState } from './state'
import { stripAnsi, visibleLength } from './text'

function makeSnapshot(roles: string[] = ['developer', 'reviewer']): BoardSnapshot {
  return {
    board: {
      id: 'b-1',
      name: 'Engineering',
      key: 'ENG',
      roles,
      stage_order: ['Ready', 'In progress', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        'In progress': { kind: 'working', role: null },
        Done: { kind: 'completed', role: null },
      },
    },
    tasks: [],
  }
}

function makeListener(overrides: Partial<BoardListener> = {}): BoardListener {
  return {
    worker_id: 'tui:local-1',
    source: 'tui',
    mode: 'live',
    roles: ['developer'],
    poll_interval_seconds: null,
    account_id: 'acc-1',
    owner_handle: 'victor',
    last_seen_at: '2026-12-27T16:00:00.000Z',
    expires_at: '2026-12-27T16:02:00.000Z',
    ...overrides,
  }
}

describe('tui/render-listeners', () => {
  const nowMs = Date.parse('2026-12-27T16:00:30.000Z')

  it('renders Board header per-role indicators on desktop, collapses >4 roles or narrow widths, and prunes expired listeners locally', () => {
    const state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: makeSnapshot(['developer', 'reviewer']),
      boardListeners: [
        makeListener({ worker_id: 'tui:local-1', source: 'tui', roles: ['developer'] }),
        makeListener({
          worker_id: 'skill:remote-1',
          source: 'skill',
          mode: 'poll',
          poll_interval_seconds: 300,
          roles: ['developer'],
          expires_at: '2026-12-27T16:10:00.000Z',
        }),
        makeListener({
          worker_id: 'stream:expired-1',
          source: 'stream',
          roles: ['reviewer'],
          expires_at: '2026-12-27T16:00:00.000Z',
        }),
      ],
    })

    expect(getActiveListenersForBoard(state, nowMs)?.map((l) => l.worker_id)).toEqual([
      'tui:local-1',
      'skill:remote-1',
    ])

    for (const color of ['none', 'truecolor'] as const) {
      const palette = createTuiPalette(color, 'dark')
      const wide = renderBoardListenersStrip(state, 90, palette, nowMs)
      expect(wide).not.toBeNull()
      expect(visibleLength(wide!)).toBeLessThanOrEqual(90)
      expect(stripAnsi(wide!)).toContain('developer 2')
      expect(stripAnsi(wide!)).toContain('reviewer 0')

      const narrow = renderBoardListenersStrip(state, 60, palette, nowMs)
      expect(narrow).not.toBeNull()
      expect(visibleLength(narrow!)).toBeLessThanOrEqual(60)
      expect(stripAnsi(narrow!)).toContain('1/2 roles live')
    }

    // >4 roles collapses cleanly on wide viewports
    const manyRolesState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: makeSnapshot(['developer', 'reviewer', 'qa', 'docs', 'ops']),
      boardListeners: [],
    })
    const emptyLine = renderBoardListenersStrip(
      manyRolesState,
      120,
      createTuiPalette('none', 'dark'),
      nowMs,
    )
    expect(emptyLine).not.toBeNull()
    expect(stripAnsi(emptyLine!)).toContain('0/5 roles live')
  })

  it('formats local TUI, remote TUI, Skill, and Stream rows cleanly within 60/90/140 widths and filters multi-board entries', () => {
    expect(formatListenerSourceLabel('tui', true)).toBe('TUI (local)')
    expect(formatListenerSourceLabel('tui', false)).toBe('TUI')
    expect(formatListenerSourceLabel('skill', false)).toBe('Skill')
    expect(formatListenerSourceLabel('stream', false)).toBe('Stream')
    expect(formatListenerModeLabel(makeListener({ mode: 'live' }))).toBe('Live')
    expect(
      formatListenerModeLabel(makeListener({ mode: 'poll', poll_interval_seconds: 300 })),
    ).toBe('Poll · 5m')
    expect(formatListenerModeLabel(makeListener({ mode: 'poll', poll_interval_seconds: 45 }))).toBe(
      'Poll · 45s',
    )

    const state = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: makeSnapshot(),
      boards: [
        { id: 'b-1', key: 'ENG', name: 'Engineering', runnerWatched: true },
        { id: 'b-2', key: 'CNT', name: 'Content', runnerWatched: true },
      ],
      localWorkerId: 'tui:local-1',
      boardListenersByBoardId: {
        'b-1': [
          makeListener({ worker_id: 'tui:local-1', source: 'tui', roles: ['developer'] }),
          makeListener({
            worker_id: 'skill:s-1',
            source: 'skill',
            mode: 'poll',
            poll_interval_seconds: 300,
            owner_handle: 'alice',
            roles: ['reviewer'],
          }),
        ],
        'b-2': [
          makeListener({
            worker_id: 'stream:st-1',
            source: 'stream',
            owner_handle: 'bob',
            roles: ['writer'],
          }),
        ],
      },
    })

    const allData = getFilteredBoardListenerEntries(state, nowMs)
    expect(allData.loaded).toBe(true)
    expect(allData.entries).toHaveLength(3)
    expect(allData.entries[0]?.isLocal).toBe(true)

    const filteredData = getFilteredBoardListenerEntries(
      { ...state, workersBoardFilter: 'b-2' },
      nowMs,
    )
    expect(filteredData.entries).toHaveLength(1)
    expect(filteredData.entries[0]?.boardKey).toBe('CNT')

    for (const width of [0, 1, 2, 60, 90, 140]) {
      for (const color of ['none', 'truecolor'] as const) {
        const palette = createTuiPalette(color, 'dark')
        for (const entry of allData.entries) {
          const line = renderBoardListenerRow({
            entry,
            width,
            palette,
            nowMs,
            showBoardPrefix: true,
          })
          expect(visibleLength(line)).toBeLessThanOrEqual(width)
        }
      }
    }

    // Switching to an uncached board with boardListeners omitted returns null instead of leaking another board's listeners
    const uncachedBoardState = createInitialCockpitState({
      projectId: 'p-1',
      boardId: 'b-3',
      snapshot: makeSnapshot(),
      boardListenersByBoardId: {
        'b-1': [makeListener({ worker_id: 'tui:local-1', roles: ['developer'] })],
      },
    })
    expect(getActiveListenersForBoard(uncachedBoardState, nowMs)).toBeNull()
  })
})
