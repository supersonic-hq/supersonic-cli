import { describe, expect, it } from 'vitest'
import type { BoardSnapshot } from '../mcp-client'
import { createInitialCockpitState } from './state'
import type { CockpitWorkerItem } from './types'
import {
  appendRunnerActivity,
  collapseRecentWorkers,
  deriveCockpitOsc7501State,
  formatShortWorktreePath,
  formatTaskLeaseStatus,
  formatWorkerLocation,
  formatWorkerStateBadge,
  getFilteredWorkersViewData,
  getLeaseExpiryInfo,
  getWorkersFilterBoards,
  isMultiBoardWorkersFleet,
  matchesBoardFilter,
} from './workers-state'

function makeSnapshot(): BoardSnapshot {
  return {
    board: {
      id: 'b1',
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer'],
      stage_order: ['Ready', 'In progress', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        'In progress': { kind: 'working', role: null },
        Done: { kind: 'completed', role: null },
      },
      archived: false,
    },
    tasks: [],
  }
}

function makeWorker(overrides: Partial<CockpitWorkerItem> = {}): CockpitWorkerItem {
  return {
    taskId: 't1',
    taskKey: 'ENG-1',
    boardId: 'b1',
    boardKey: 'ENG',
    role: 'developer',
    agent: 'codex',
    runId: 'run-1',
    worktreePath: '/tmp/repo/.supersonic/worktrees/ENG-1',
    state: 'working',
    host: 'headless',
    target: 'headless:100',
    startedAt: Date.parse('2026-06-01T12:00:00.000Z'),
    ...overrides,
  }
}

describe('tui/workers-state', () => {
  it('computes lease expiry info, task lease labels, and worker badges', () => {
    const now = Date.parse('2026-06-01T12:00:00.000Z')
    const fresh = getLeaseExpiryInfo('2026-06-01T12:20:00.000Z', now)
    expect(fresh?.expired).toBe(false)

    const expired = getLeaseExpiryInfo('2026-06-01T11:55:00.000Z', now)
    expect(expired?.expired).toBe(true)

    const leaseStatus = formatTaskLeaseStatus(
      {
        leased: true,
        lease_run: 'run-1',
        expires_at: '2026-06-01T11:55:00.000Z',
      },
      now,
    )
    expect(leaseStatus.tone).toBe('expired')
    expect(leaseStatus.text).toContain('expired')

    const worker = makeWorker()
    expect(formatWorkerStateBadge(worker).kind).toBe('running')
    expect(formatWorkerStateBadge(worker, false, { leaseExpired: true }).kind).toBe('expired')
    expect(formatShortWorktreePath('/tmp/repo/.supersonic/worktrees/ENG-1')).toBe(
      '.supersonic/worktrees/ENG-1',
    )
    expect(formatWorkerLocation(worker)).toBe('headless:100')
  })

  it('collapses repeated recent workers and coalesces consecutive runner warnings', () => {
    const w1 = makeWorker({ state: 'done', runStatus: 'completed', endedAt: 2000 })
    const w2 = makeWorker({ state: 'done', runStatus: 'completed', endedAt: 1000 })
    const collapsed = collapseRecentWorkers([w1, w2])
    expect(collapsed).toHaveLength(1)
    expect(collapsed[0]?.repeatCount).toBe(2)

    const base = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
    })
    const withFirst = appendRunnerActivity(base, 'Rate limited', 'warn', '12:00:00')
    const withSecond = appendRunnerActivity(withFirst, 'Rate limited', 'warn', '12:00:05')
    expect(withSecond.runnerActivity).toHaveLength(1)
    expect(withSecond.runnerActivity[0]?.count).toBe(2)
  })

  it('filters multi-board workers fleet and derives OSC 7501 status precedence', () => {
    const base = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
      boards: [
        { id: 'b1', name: 'Engineering', key: 'ENG', runnerWatched: true },
        { id: 'b2', name: 'Content', key: 'CNT', runnerWatched: true },
      ],
    })
    const state = {
      ...base,
      workersBoardFilter: 'b2',
      workers: [
        makeWorker({ taskId: 't1', taskKey: 'ENG-1', boardId: 'b1', boardKey: 'ENG' }),
        makeWorker({ taskId: 't2', taskKey: 'CNT-1', boardId: 'b2', boardKey: 'CNT' }),
      ],
    }

    expect(getWorkersFilterBoards(state).map((b) => b.id)).toEqual(['b1', 'b2'])
    expect(isMultiBoardWorkersFleet(state)).toBe(true)
    expect(
      matchesBoardFilter({ boardId: 'b2', boardKey: 'CNT', taskKey: 'CNT-1' }, 'b2', 'CNT'),
    ).toBe(true)
    expect(getFilteredWorkersViewData(state).workers.map((w) => w.taskKey)).toEqual(['CNT-1'])

    expect(deriveCockpitOsc7501State(state).state).toBe('working')
    expect(deriveCockpitOsc7501State({ ...state, connectionMode: 'revoked' }).state).toBe('error')
    expect(deriveCockpitOsc7501State(base).state).toBe('idle')
  })
})
