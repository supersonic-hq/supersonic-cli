import { describe, expect, it } from 'vitest'
import type { BoardSnapshot } from '../mcp-client'
import { handleCockpitKey } from './keys'
import { createInitialCockpitState } from './state'
import type { CockpitWorkerItem } from './types'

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
    tasks: [
      {
        id: 't1',
        key: 'ENG-1',
        title: 'Task 1',
        status: 'Ready',
        role: 'developer',
        assignee_kind: 'role',
        leased: false,
        claimable: true,
        blockers: [],
        prerequisites: [],
      },
    ],
  }
}

describe('tui/keys', () => {
  it('handles global shortcuts, help toggle, workspace switches, and task launch', () => {
    const base = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
      serverUrl: 'https://gosupersonic.sh',
    })

    expect(handleCockpitKey(base, 'q').action).toEqual({ type: 'quit' })
    expect(handleCockpitKey(base, 'r').action).toEqual({ type: 'refresh' })
    expect(handleCockpitKey(base, 'T').action).toEqual({ type: 'toggle_theme' })

    const help = handleCockpitKey(base, '?')
    expect(help.state.showHelp).toBe(true)
    expect(handleCockpitKey(help.state, '\u001b').state.showHelp).toBe(false)

    const toWorkers = handleCockpitKey(base, '4')
    expect(toWorkers.state.activeView).toBe('workers')

    const launched = handleCockpitKey(base, 'x')
    expect(launched.action.type).toBe('launch')
  })

  it('captures confirm stop and confirm takeover prompts before global keys', () => {
    const base = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
    })
    const worker: CockpitWorkerItem = {
      taskId: 't1',
      taskKey: 'ENG-1',
      role: 'developer',
      agent: 'codex',
      runId: 'run-1',
      worktreePath: '/tmp/repo/.supersonic/worktrees/ENG-1',
      state: 'working',
      host: 'headless',
      target: 'headless:100',
      startedAt: 1000,
    }
    const confirmStop = handleCockpitKey({ ...base, confirmStopWorker: worker }, 'y')
    expect(confirmStop.action).toEqual({ type: 'stop_worker', worker })
    expect(confirmStop.state.confirmStopWorker).toBeNull()

    const cancelTakeover = handleCockpitKey({ ...base, confirmTakeoverWorker: worker }, 'n')
    expect(cancelTakeover.action).toEqual({ type: 'none' })
    expect(cancelTakeover.state.confirmTakeoverWorker).toBeNull()
  })
})
