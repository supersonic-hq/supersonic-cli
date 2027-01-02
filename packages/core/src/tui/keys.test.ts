import { describe, expect, it } from 'vitest'
import { mergeWorkspaceConfigs } from '../config'
import type { BoardSnapshot } from '../mcp-client'
import { createRunnerSetupState } from '../tui-runner-setup'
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

  it('triggers reload_update on U for staged or self-updatable available updates in normal cockpit view', () => {
    const base = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
      serverUrl: 'https://gosupersonic.sh',
    })

    // No update notice or manual-only available notice (canSelfUpdate: false) -> ignored
    expect(handleCockpitKey(base, 'U').action).toEqual({ type: 'none' })
    expect(
      handleCockpitKey(
        {
          ...base,
          updateNotice: { kind: 'available', version: '0.55.0', canSelfUpdate: false },
        },
        'U',
      ).action,
    ).toEqual({ type: 'none' })

    // Available self-updatable notice -> triggers reload_update (explicit update + relaunch)
    const available = {
      ...base,
      updateNotice: { kind: 'available' as const, version: '0.55.0' },
    }
    const availableReload = handleCockpitKey(available, 'U')
    expect(availableReload.action).toEqual({ type: 'reload_update' })
    expect(availableReload.state.statusMessage).toContain('0.55.0')

    const staged = { ...base, updateNotice: { kind: 'staged' as const, version: '0.55.0' } }
    const reloaded = handleCockpitKey(staged, 'U')
    expect(reloaded.action).toEqual({ type: 'reload_update' })
    expect(reloaded.state.statusMessage).toContain('0.55.0')

    // Ignored inside help modal, board switcher, confirmation prompts, docs search input, and runner setup
    expect(handleCockpitKey({ ...staged, showHelp: true }, 'U').action).toEqual({ type: 'none' })
    expect(
      handleCockpitKey(
        {
          ...staged,
          boardSwitcher: { selectedIndex: 0, scrollOffset: 0 },
        },
        'U',
      ).action,
    ).toEqual({ type: 'none' })
    expect(
      handleCockpitKey(
        {
          ...staged,
          activeView: 'docs',
          docs: { ...staged.docs, searchActive: true },
        },
        'U',
      ).action,
    ).toEqual({ type: 'none' })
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
    expect(handleCockpitKey({ ...staged, confirmStopWorker: worker }, 'U').action).toEqual({
      type: 'none',
    })
    expect(handleCockpitKey({ ...staged, confirmTakeoverWorker: worker }, 'U').action).toEqual({
      type: 'none',
    })
    const runnerSetup = createRunnerSetupState({
      board: base.snapshot.board,
      workspaceConfig: mergeWorkspaceConfigs(undefined, undefined),
      agents: [],
    })
    expect(handleCockpitKey({ ...staged, runnerSetup }, 'U').action).toEqual({
      type: 'none',
    })
  })
})
