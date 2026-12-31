import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { mergeWorkspaceConfigs, type LoadedWorkspaceConfig } from './config'
import {
  buildRunnerSetupLocalConfig,
  createRunnerSetupState,
  detectAvailableAgents,
  discoverBoardRoles,
  hydrateRunnerSetupState,
  isBinaryOnPath,
  orderAgentsForSelector,
  pickDefaultAgentForRole,
  type DetectedAgentOption,
} from './tui-runner-setup-state'

const SAMPLE_AGENTS: DetectedAgentOption[] = [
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
    installed: true,
    mcpConfigured: false,
    isCustom: false,
  },
  {
    id: 'opencode',
    displayName: 'OpenCode',
    binary: 'opencode',
    installed: false,
    mcpConfigured: false,
    isCustom: false,
  },
]

const SAMPLE_BOARD = {
  id: 'board-eng',
  name: 'Engineering',
  key: 'ENG',
  roles: ['developer', 'reviewer'],
  statuses: {
    Ready: { kind: 'claimable' as const, role: null },
    'In progress': { kind: 'working' as const, role: null },
    Done: { kind: 'completed' as const, role: null },
  },
}

describe('tui-runner-setup-state', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('discovers board roles with fallback and orders selector choices by readiness', () => {
    expect(discoverBoardRoles(SAMPLE_BOARD)).toEqual({
      roles: ['developer', 'reviewer'],
      usedFallback: false,
    })
    expect(discoverBoardRoles({ roles: [], statuses: {} })).toEqual({
      roles: ['developer', 'reviewer'],
      usedFallback: true,
    })

    expect(orderAgentsForSelector(SAMPLE_AGENTS)).toEqual([
      'claude-code',
      'codex',
      null,
      'opencode',
    ])
    expect(pickDefaultAgentForRole({ agents: SAMPLE_AGENTS })).toBe('claude-code')
    expect(isBinaryOnPath('definitely-nonexistent-binary', { PATH: '' })).toBe(false)
  })

  it('detects available official and custom agents without touching host PATH when injected', () => {
    const dir = mkdtempSync(join(tmpdir(), 'supersonic-setup-state-'))
    tempDirs.push(dir)
    const detected = detectAvailableAgents({
      workspaceDir: dir,
      homeDir: dir,
      customTemplates: {
        mybot: { command: 'mybot-bin', args: ['--prompt', '{{prompt}}'] },
      },
      isBinaryInstalled: (bin) => bin === 'claude' || bin === 'mybot-bin',
    })
    expect(detected.find((a) => a.id === 'claude-code')?.installed).toBe(true)
    expect(detected.find((a) => a.id === 'mybot')).toMatchObject({
      isCustom: true,
      installed: true,
      binary: 'mybot-bin',
    })
  })

  it('creates, hydrates, and serializes sparse local runner config preserving user edits', () => {
    const resolved = mergeWorkspaceConfigs(undefined, undefined)
    const loaded: LoadedWorkspaceConfig = {
      rootDir: '/tmp/repo',
      config: resolved,
    }
    const initial = createRunnerSetupState({
      board: { id: 'board-eng', name: 'Engineering', key: 'ENG', roles: [], statuses: {} },
      workspaceConfig: resolved,
      agents: SAMPLE_AGENTS,
      projectName: 'Supersonic',
    })
    expect(initial.usedFallbackRoles).toBe(true)

    const hydrated = hydrateRunnerSetupState(
      {
        ...initial,
        boards: initial.boards.map((b) => ({ ...b, enabled: true })),
        focusedRow: initial.roles.length,
      },
      createRunnerSetupState({
        board: SAMPLE_BOARD,
        workspaceConfig: resolved,
        agents: SAMPLE_AGENTS,
        projectName: 'Supersonic',
      }),
    )
    expect(hydrated.usedFallbackRoles).toBe(false)
    expect(hydrated.boards[0]?.enabled).toBe(true)
    expect(hydrated.focusedRow).toBe(2)

    const enabledDraft = {
      ...hydrated,
      globalMaxConcurrency: 4,
      roles: hydrated.roles.map((r, idx) =>
        idx === 0 ? { ...r, enabled: true, maxConcurrency: 2, worktree: false } : r,
      ),
    }
    const { localConfig, resolvedConfig } = buildRunnerSetupLocalConfig(enabledDraft, loaded)
    expect(localConfig.runner?.max_concurrency).toBe(4)
    expect(localConfig.runner?.boards?.['board-eng']?.enabled).toBe(true)
    expect(resolvedConfig.runner.boards['board-eng']?.roles['developer']?.max_concurrency).toBe(2)
    expect(resolvedConfig.runner.boards['board-eng']?.roles['developer']?.worktree).toBe(false)
  })

  it('reconciles open modelPicker and thinkingPicker by role name and agent match on fallback hydration', () => {
    const resolved = mergeWorkspaceConfigs(undefined, undefined)
    const fallbackState = createRunnerSetupState({
      board: { id: 'board-eng', name: 'Engineering', key: 'ENG', roles: [], statuses: {} },
      workspaceConfig: resolved,
      agents: SAMPLE_AGENTS,
    })
    expect(fallbackState.usedFallbackRoles).toBe(true)
    expect(fallbackState.roles.map((r) => r.role)).toEqual(['developer', 'reviewer'])

    // 1. Role shifts from index 1 -> index 2 with matching agent -> remaps roleIndex cleanly
    const reorderedBoard = {
      ...SAMPLE_BOARD,
      roles: ['architect', 'developer', 'reviewer'],
    }
    const refreshedReordered = createRunnerSetupState({
      board: reorderedBoard,
      workspaceConfig: resolved,
      agents: SAMPLE_AGENTS,
    })
    const withModelPicker = {
      ...fallbackState,
      modelPicker: {
        boardIndex: 0,
        roleIndex: 1,
        agent: 'claude-code',
        query: 'sonnet',
        selectedIndex: 0,
        scrollOffset: 0,
      },
    }
    const hydratedModel = hydrateRunnerSetupState(withModelPicker, refreshedReordered)
    expect(hydratedModel.modelPicker).toMatchObject({
      boardIndex: 0,
      roleIndex: 2,
      agent: 'claude-code',
      query: 'sonnet',
    })

    const withThinkingPicker = {
      ...fallbackState,
      thinkingPicker: {
        boardIndex: 0,
        roleIndex: 1,
        agent: 'claude-code',
        selectedIndex: 2,
        scrollOffset: 0,
      },
    }
    const hydratedThinking = hydrateRunnerSetupState(withThinkingPicker, refreshedReordered)
    expect(hydratedThinking.thinkingPicker).toMatchObject({
      boardIndex: 0,
      roleIndex: 2,
      agent: 'claude-code',
      selectedIndex: 2,
    })

    // 2. Hydrated board removes the role -> closes both pickers
    const refreshedRemoved = createRunnerSetupState({
      board: { ...SAMPLE_BOARD, roles: ['architect', 'developer'] },
      workspaceConfig: resolved,
      agents: SAMPLE_AGENTS,
    })
    expect(hydrateRunnerSetupState(withModelPicker, refreshedRemoved).modelPicker).toBeNull()
    expect(hydrateRunnerSetupState(withThinkingPicker, refreshedRemoved).thinkingPicker).toBeNull()

    // 3. Hydrated role has a different agent or null agent -> closes both pickers
    const codexConfig = mergeWorkspaceConfigs(
      {
        project_id: '11111111-1111-4111-8111-111111111111',
        runner: {
          boards: {
            'board-eng': {
              enabled: true,
              roles: {
                reviewer: { agent: 'codex' },
              },
            },
          },
        },
      },
      undefined,
    )
    const refreshedDifferentAgent = createRunnerSetupState({
      board: reorderedBoard,
      workspaceConfig: codexConfig,
      agents: SAMPLE_AGENTS,
    })
    expect(hydrateRunnerSetupState(withModelPicker, refreshedDifferentAgent).modelPicker).toBeNull()
    expect(
      hydrateRunnerSetupState(withThinkingPicker, refreshedDifferentAgent).thinkingPicker,
    ).toBeNull()

    const refreshedNullAgent = {
      ...refreshedReordered,
      boards: refreshedReordered.boards.map((b) => ({
        ...b,
        roles: b.roles.map((r) => (r.role === 'reviewer' ? { ...r, agent: null } : r)),
      })),
    }
    expect(hydrateRunnerSetupState(withModelPicker, refreshedNullAgent).modelPicker).toBeNull()
    expect(
      hydrateRunnerSetupState(withThinkingPicker, refreshedNullAgent).thinkingPicker,
    ).toBeNull()
  })
})
