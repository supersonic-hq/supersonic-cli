import type { TuiMouseEvent } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { mergeWorkspaceConfigs } from './config'
import { handleRunnerSetupKey, handleRunnerSetupMouse } from './tui-runner-setup-input'
import { renderRunnerSetupViewWithLayout } from './tui-runner-setup-render'
import {
  NO_ENABLED_BOARDS_NOTICE,
  createRunnerSetupState,
  type DetectedAgentOption,
} from './tui-runner-setup-state'
import { createTuiPalette } from './tui-theme'

const AGENTS: DetectedAgentOption[] = [
  {
    id: 'claude-code',
    displayName: 'Claude Code',
    binary: 'claude',
    installed: true,
    mcpConfigured: true,
    isCustom: false,
  },
  {
    id: 'codex',
    displayName: 'Codex',
    binary: 'codex',
    installed: false,
    mcpConfigured: false,
    isCustom: false,
  },
]

const BOARDS = [
  {
    id: 'board-eng',
    name: 'Engineering',
    key: 'ENG',
    roles: ['developer', 'reviewer'],
    statuses: { Ready: { kind: 'claimable' as const, role: null } },
  },
  {
    id: 'board-ops',
    name: 'Operations',
    key: 'OPS',
    roles: ['operator'],
    statuses: { Ready: { kind: 'claimable' as const, role: null } },
  },
]

function makeClick(x: number, y: number): TuiMouseEvent {
  return {
    type: 'click',
    button: 'left',
    x,
    y,
    screenX: x,
    screenY: y,
    width: 100,
    height: 22,
    shift: false,
    alt: false,
    ctrl: false,
  }
}

describe('tui-runner-setup-input', () => {
  const palette = createTuiPalette('none', 'dark')

  it('blocks save with zero enabled roles, supports toggles/picker/missing-binary confirm, and switches board tabs', () => {
    let state = createRunnerSetupState({
      board: BOARDS[0]!,
      boards: BOARDS,
      workspaceConfig: mergeWorkspaceConfigs(undefined, undefined),
      agents: AGENTS,
    })

    // Save & start with zero enabled boards sets validation notice
    const blocked = handleRunnerSetupKey(state, '\r')
    expect(blocked.action).toEqual({ type: 'none' })
    expect(blocked.state.validationNotice).toBe(NO_ENABLED_BOARDS_NOTICE)

    // Switch to second board tab via ']' and back via '['
    state = handleRunnerSetupKey(state, ']').state
    expect(state.boardId).toBe('board-ops')
    state = handleRunnerSetupKey(state, '[').state
    expect(state.boardId).toBe('board-eng')

    // Enable board, move to role 0, enable role, select missing agent via picker, confirm save
    state = handleRunnerSetupKey(state, ' ').state
    expect(state.boards[0]?.enabled).toBe(true)
    state = handleRunnerSetupKey(state, 'j').state
    state = handleRunnerSetupKey(state, ' ').state
    expect(state.roles[0]?.enabled).toBe(true)

    // Tab to agent column, open picker, pick 'codex' (missing binary)
    state = handleRunnerSetupKey(state, '\t').state
    expect(state.focusedCol).toBe('agent')
    state = handleRunnerSetupKey(state, ' ').state
    expect(state.agentPicker).not.toBeNull()
    state = handleRunnerSetupKey(state, 'j').state // null (skip)
    state = handleRunnerSetupKey(state, 'j').state // codex
    state = handleRunnerSetupKey(state, '\r').state
    expect(state.agentPicker).toBeNull()
    expect(state.roles[0]?.agent).toBe('codex')

    const confirmRes = handleRunnerSetupKey(state, '\r')
    expect(confirmRes.action).toEqual({ type: 'none' })
    expect(confirmRes.state.confirmMissingBinaries?.missingAgents[0]?.binary).toBe('codex')

    const approved = handleRunnerSetupKey(confirmRes.state, 'y')
    expect(approved.action).toEqual({ type: 'save', startRunner: true })
  })

  it('handles mouse clicks on board tabs, role controls, permissions, and global concurrency', () => {
    const initial = createRunnerSetupState({
      board: BOARDS[0]!,
      boards: BOARDS,
      workspaceConfig: mergeWorkspaceConfigs(undefined, undefined),
      agents: AGENTS,
    })

    const { hitMap } = renderRunnerSetupViewWithLayout(initial, {
      width: 100,
      height: 22,
      palette,
    })

    const secondTab = hitMap.boardTabs[1]!
    const afterTabClick = handleRunnerSetupMouse(
      initial,
      makeClick(secondTab.rect.x, secondTab.rect.y),
      hitMap,
    )
    expect(afterTabClick.handled).toBe(true)
    expect(afterTabClick.state.boardId).toBe('board-ops')

    const role0Hit = hitMap.roleRows[0]!
    const afterInc = handleRunnerSetupMouse(
      initial,
      makeClick(role0Hit.concurrencyIncrementRect!.x, role0Hit.concurrencyIncrementRect!.y),
      hitMap,
    )
    expect(afterInc.state.roles[0]?.maxConcurrency).toBe(2)

    const afterPerm = handleRunnerSetupMouse(
      initial,
      makeClick(hitMap.permissionsRect!.x, hitMap.permissionsRect!.y),
      hitMap,
    )
    expect(afterPerm.state.permissions).toBe('prompt')

    const afterGlobalInc = handleRunnerSetupMouse(
      initial,
      makeClick(hitMap.globalConcurrencyIncrementRect!.x, hitMap.globalConcurrencyIncrementRect!.y),
      hitMap,
    )
    expect(afterGlobalInc.state.globalMaxConcurrency).toBe(1)
  })

  it('clears model and incompatible thinking across skip (null) agent cycles and toggleRoleEnabled re-enable', () => {
    const agentsWithPi: DetectedAgentOption[] = [
      ...AGENTS,
      {
        id: 'pi',
        displayName: 'Pi',
        binary: 'pi',
        installed: true,
        mcpConfigured: false,
        isCustom: false,
      },
    ]

    let state = createRunnerSetupState({
      board: BOARDS[0]!,
      workspaceConfig: mergeWorkspaceConfigs(
        {
          project_id: '11111111-1111-4111-8111-111111111111',
          runner: {
            boards: {
              'board-eng': {
                enabled: true,
                roles: {
                  developer: {
                    agent: 'pi',
                    model: 'openai-codex/gpt-6.1-sol',
                    thinking: 'off',
                  },
                },
              },
            },
          },
        },
        undefined,
      ),
      agents: agentsWithPi,
    })

    // agentChoices order for installed=[claude-code, pi], missing=[codex]: ['claude-code', 'pi', null, 'codex']
    expect(state.agentChoices).toEqual(['claude-code', 'pi', null, 'codex'])
    expect(state.roles[0]?.agent).toBe('pi')
    expect(state.roles[0]?.model).toBe('openai-codex/gpt-6.1-sol')
    expect(state.roles[0]?.thinking).toBe('off')

    // Move focus to agent column on developer row and cycle right: pi -> null (skip) -> codex -> claude-code
    state = { ...state, focusedRow: 0, focusedCol: 'agent' }
    state = handleRunnerSetupKey(state, '\u001b[C').state // pi -> null (skip)
    expect(state.roles[0]?.agent).toBeNull()
    expect(state.roles[0]?.model).toBeUndefined()
    expect(state.roles[0]?.thinking).toBeUndefined()

    state = handleRunnerSetupKey(state, '\u001b[C').state // null -> codex
    state = handleRunnerSetupKey(state, '\u001b[C').state // codex -> claude-code
    expect(state.roles[0]?.agent).toBe('claude-code')
    expect(state.roles[0]?.model).toBeUndefined()
    expect(state.roles[0]?.thinking).toBeUndefined()

    // Re-enabling a skipped role (agent: null) via Space on enabled routes through updateRoleWithAgentChange
    const staleSkippedState = {
      ...state,
      focusedRow: 0,
      focusedCol: 'enabled' as const,
      boards: state.boards.map((b, idx) =>
        idx === 0
          ? {
              ...b,
              roles: b.roles.map((r, rIdx) =>
                rIdx === 0
                  ? {
                      ...r,
                      enabled: false,
                      agent: null,
                      model: 'stale/model',
                      thinking: 'off',
                    }
                  : r,
              ),
            }
          : b,
      ),
    }
    const syncedStale = { ...staleSkippedState, roles: staleSkippedState.boards[0]!.roles }
    const reenabled = handleRunnerSetupKey(syncedStale, ' ').state
    expect(reenabled.roles[0]?.enabled).toBe(true)
    expect(reenabled.roles[0]?.agent).toBe('claude-code')
    expect(reenabled.roles[0]?.model).toBeUndefined()
    expect(reenabled.roles[0]?.thinking).toBeUndefined()
    expect(reenabled.validationNotice).toContain('not supported by claude-code')
  })
})
