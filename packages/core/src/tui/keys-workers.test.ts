import { describe, expect, it } from 'vitest'
import type { BoardSnapshot } from '../mcp-client'
import { handleWorkersKey } from './keys-workers'
import { createInitialCockpitState } from './state'
import type { CockpitWorkerItem } from './types'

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
    tasks: [],
  }
}

function makeWorker(): CockpitWorkerItem {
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
    startedAt: 1000,
  }
}

describe('tui/keys-workers', () => {
  it('cycles board filter, opens stop confirm, resumes paused roles, and scrolls worker log', () => {
    const base = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
      initialView: 'workers',
      boards: [
        { id: 'b1', name: 'Engineering', key: 'ENG', runnerWatched: true },
        { id: 'b2', name: 'Content', key: 'CNT', runnerWatched: true },
      ],
    })
    const state = {
      ...base,
      workers: [makeWorker()],
      pausedRoles: [
        {
          role: 'developer',
          boardId: 'b1',
          boardKey: 'ENG',
          reason: 'blocked' as const,
          message: 'Waiting',
          taskId: 't2',
          taskKey: 'ENG-2',
          runId: 'run-2',
          worktreePath: '/tmp/repo/.supersonic/worktrees/ENG-2',
          pausedAt: 2000,
        },
      ],
    }

    const filtered = handleWorkersKey(state, 'b', 8, { width: 120 })
    expect(filtered.state.workersBoardFilter).toBe('b1')

    const stopPrompt = handleWorkersKey(state, 's', 8, { width: 120 })
    expect(stopPrompt.state.confirmStopWorker?.taskKey).toBe('ENG-1')

    const resumed = handleWorkersKey(state, 'u', 8, { width: 120 })
    expect(resumed.action).toEqual({
      type: 'resume_role',
      role: 'developer',
      boardId: 'b1',
      boardKey: 'ENG',
    })

    const logViewState = {
      ...state,
      activeWorkerLog: {
        taskId: 't1',
        taskKey: 'ENG-1',
        logPath: '/tmp/worker.log',
        lines: ['line 1', 'line 2', 'line 3'],
        scroll: 2,
        followBottom: true,
        renderedLineCount: 40,
        live: true,
      },
    }
    const scrolled = handleWorkersKey(logViewState, 'K', 8, { width: 120 })
    expect(scrolled.state.activeWorkerLog?.followBottom).toBe(false)

    const verboseOn = handleWorkersKey(scrolled.state, 'v', 8, { width: 120 })
    expect(verboseOn.state.activeWorkerLog?.verboseTools).toBe(true)
    expect(verboseOn.state.activeWorkerLog?.renderedLineCount).toBeUndefined()
    const verboseOff = handleWorkersKey(
      {
        ...verboseOn.state,
        activeWorkerLog: {
          ...verboseOn.state.activeWorkerLog!,
          renderedLineCount: 60,
        },
      },
      'v',
      8,
      { width: 120 },
    )
    expect(verboseOff.state.activeWorkerLog?.verboseTools).toBe(false)
    expect(verboseOff.state.activeWorkerLog?.renderedLineCount).toBeUndefined()

    const rawOn = handleWorkersKey(scrolled.state, 'm', 8, { width: 120 })
    expect(rawOn.state.activeWorkerLog?.rawMode).toBe(true)
    expect(rawOn.state.activeWorkerLog?.scroll).toBe(0)
    expect(rawOn.state.activeWorkerLog?.followBottom).toBe(true)
    expect(rawOn.state.activeWorkerLog?.renderedLineCount).toBeUndefined()

    const rawOff = handleWorkersKey(rawOn.state, 'm', 8, { width: 120 })
    expect(rawOff.state.activeWorkerLog?.rawMode).toBe(false)
  })
})
