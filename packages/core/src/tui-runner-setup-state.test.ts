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
})
