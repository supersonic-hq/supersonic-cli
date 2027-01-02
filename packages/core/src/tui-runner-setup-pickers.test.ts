import { visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { mergeWorkspaceConfigs } from './config'
import type { BoardSnapshot } from './mcp-client'
import { stripAnsi } from './tui'
import {
  applyRoleModel,
  applyRoleThinking,
  handleModelPickerKey,
  handleThinkingPickerKey,
  openModelPickerForRole,
  openThinkingPickerForRole,
  renderInlineSelectorCell,
  renderModelPickerOverlay,
  renderThinkingPickerOverlay,
  updateRoleWithAgentChange,
} from './tui-runner-setup-pickers'
import {
  createRunnerSetupState,
  type DetectedAgentOption,
  type RunnerSetupRoleDraft,
} from './tui-runner-setup-state'
import { createTuiPalette } from './tui-theme'

const BOARD: BoardSnapshot['board'] = {
  id: 'board-eng',
  name: 'Engineering',
  key: 'ENG',
  roles: ['developer', 'reviewer'],
  stage_order: ['Ready', 'In progress', 'Done'],
  statuses: {
    Ready: { kind: 'claimable', role: 'developer' },
    'In progress': { kind: 'working', role: null },
    Done: { kind: 'completed', role: null },
  },
}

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
    id: 'pi',
    displayName: 'Pi',
    binary: 'pi',
    installed: true,
    mcpConfigured: false,
    isCustom: false,
  },
  {
    id: 'opencode',
    displayName: 'OpenCode',
    binary: 'opencode',
    installed: true,
    mcpConfigured: true,
    isCustom: false,
  },
]

describe('tui-runner-setup-pickers', () => {
  it('renders inline selector cells cleanly within maxWidth across default and custom values', () => {
    const palette = createTuiPalette('none', 'dark')
    const def = renderInlineSelectorCell({
      palette,
      maxWidth: 16,
      focused: false,
      dimmed: false,
    })
    expect(def).toBe('◀ (default) ▶')
    expect(visibleWidth(def)).toBeLessThanOrEqual(16)

    const longVal = renderInlineSelectorCell({
      value: 'openai-codex/gpt-6.3-astra-preview',
      palette,
      maxWidth: 16,
      focused: true,
      dimmed: false,
    })
    expect(visibleWidth(longVal)).toBeLessThanOrEqual(16)
  })

  it('validates and resets model and incompatible thinking level on agent switch', () => {
    const role: RunnerSetupRoleDraft = {
      role: 'developer',
      enabled: true,
      agent: 'pi',
      model: 'openai-codex/gpt-6.1-sol',
      thinking: 'off',
      maxConcurrency: 1,
      worktree: true,
    }

    const toClaude = updateRoleWithAgentChange(role, 'claude-code')
    expect(toClaude.nextRole.agent).toBe('claude-code')
    expect(toClaude.nextRole.model).toBeUndefined()
    expect(toClaude.nextRole.thinking).toBeUndefined()
    expect(toClaude.notice).toContain('not supported by claude-code')

    const sharedValid = updateRoleWithAgentChange({ ...role, thinking: 'high' }, 'claude-code')
    expect(sharedValid.nextRole.model).toBeUndefined()
    expect(sharedValid.nextRole.thinking).toBe('high')
    expect(sharedValid.notice).toBeNull()

    const toSkip = updateRoleWithAgentChange(role, null)
    expect(toSkip.nextRole.agent).toBeNull()
    expect(toSkip.nextRole.enabled).toBe(false)
    expect(toSkip.nextRole.model).toBeUndefined()
    expect(toSkip.nextRole.thinking).toBeUndefined()

    // Re-entering a new agent from null with stale model/thinking still clears model & invalid thinking
    const staleNullRole: RunnerSetupRoleDraft = {
      role: 'developer',
      enabled: false,
      agent: null,
      model: 'openai-codex/gpt-6.1-sol',
      thinking: 'off',
      maxConcurrency: 1,
      worktree: true,
    }
    const fromNullToClaude = updateRoleWithAgentChange(staleNullRole, 'claude-code')
    expect(fromNullToClaude.nextRole.agent).toBe('claude-code')
    expect(fromNullToClaude.nextRole.model).toBeUndefined()
    expect(fromNullToClaude.nextRole.thinking).toBeUndefined()
    expect(fromNullToClaude.notice).toContain('not supported by claude-code')
  })

  it('supports Model Picker filtering, custom model ID entry, and overlay rendering across widths', () => {
    let setup = createRunnerSetupState({
      board: BOARD,
      workspaceConfig: mergeWorkspaceConfigs(undefined, undefined),
      agents: AGENTS,
    })
    setup = openModelPickerForRole(setup, 0)
    expect(setup.modelPicker?.agent).toBe('claude-code')

    // Type a custom model ID directly
    for (const ch of 'claude-custom-9') {
      setup = handleModelPickerKey(setup, ch).state
    }
    expect(setup.modelPicker?.query).toBe('claude-custom-9')

    // Render overlay across 60, 90, 140 widths and NO_COLOR
    for (const width of [60, 90, 140]) {
      const palette = createTuiPalette('none', 'dark')
      const rendered = renderModelPickerOverlay(setup, width, 18, palette, 4, width)
      expect(rendered.lines.length).toBe(18)
      expect(rendered.lines.every((l) => visibleWidth(l) <= width)).toBe(true)
      const plain = rendered.lines.map(stripAnsi).join('\n')
      expect(plain).toContain('Use custom: claude-custom-9')
      expect(rendered.pickerRows.length).toBeGreaterThan(0)
    }

    // Enter applies the custom model ID
    setup = handleModelPickerKey(setup, '\r').state
    expect(setup.modelPicker).toBeNull()
    expect(setup.roles[0]?.model).toBe('claude-custom-9')

    // Backspace & Ctrl+U clear query inside picker
    setup = openModelPickerForRole(setup, 0)
    setup = handleModelPickerKey(setup, 'o').state
    setup = handleModelPickerKey(setup, 'p').state
    setup = handleModelPickerKey(setup, '\u007f').state
    expect(setup.modelPicker?.query).toBe('o')
    setup = handleModelPickerKey(setup, '\u0015').state
    expect(setup.modelPicker?.query).toBe('')
    setup = handleModelPickerKey(setup, '\u001b').state
    expect(setup.modelPicker).toBeNull()
  })

  it('supports Thinking Picker navigation, OpenCode variant hint, and overlay rendering', () => {
    let setup = createRunnerSetupState({
      board: BOARD,
      workspaceConfig: mergeWorkspaceConfigs(undefined, undefined),
      agents: AGENTS,
    })
    // Switch developer to opencode (no model set)
    setup = {
      ...setup,
      boards: setup.boards.map((b) => ({
        ...b,
        roles: b.roles.map((r, i) => (i === 0 ? { ...r, agent: 'opencode' } : r)),
      })),
    }
    setup = { ...setup, roles: setup.boards[0]!.roles }
    setup = openThinkingPickerForRole(setup, 0)
    expect(setup.thinkingPicker?.agent).toBe('opencode')

    const sgrEscapeRe = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`)
    for (const width of [60, 90, 140]) {
      for (const color of ['truecolor', 'none'] as const) {
        const palette = createTuiPalette(color, 'dark')
        const rendered = renderThinkingPickerOverlay(setup, width, 18, palette, 4, width)
        expect(rendered.lines.length).toBe(18)
        expect(rendered.lines.every((l) => visibleWidth(l) <= width)).toBe(true)
        if (color === 'none') {
          expect(rendered.lines.some((l) => sgrEscapeRe.test(l))).toBe(false)
        }
        const plain = rendered.lines.map(stripAnsi).join('\n')
        expect(plain).toContain('Select Thinking')
        expect(plain).toContain('(default)')
        expect(plain).toContain('OpenCode applies #<variant>')
        expect(rendered.pickerRows.length).toBeGreaterThan(0)
      }
    }

    // Move down to 'none', then 'minimal', then 'low', then 'medium', then 'high' (index 5)
    for (let i = 0; i < 5; i++) {
      setup = handleThinkingPickerKey(setup, 'j').state
    }
    setup = handleThinkingPickerKey(setup, '\r').state
    expect(setup.thinkingPicker).toBeNull()
    expect(setup.roles[0]?.thinking).toBe('high')
    expect(setup.validationNotice).toContain('OpenCode applies #high')

    // Clearing model and thinking
    setup = applyRoleModel(setup, 0, 'openai/gpt-6.1-sol')
    setup = applyRoleThinking(setup, 0, 'high')
    expect(setup.validationNotice).toBeNull()
    setup = applyRoleThinking(setup, 0, null)
    expect(setup.roles[0]?.thinking).toBeUndefined()
  })

  it('never clips bottom borders on short viewports even when optional picker hints are active', () => {
    let setup = createRunnerSetupState({
      board: BOARD,
      workspaceConfig: mergeWorkspaceConfigs(undefined, undefined),
      agents: AGENTS,
    })
    setup = {
      ...setup,
      boards: setup.boards.map((b) => ({
        ...b,
        roles: b.roles.map((r, i) => (i === 0 ? { ...r, agent: 'opencode' } : r)),
      })),
      modelCatalogs: {
        ...setup.modelCatalogs,
        opencode: {
          agent: 'opencode',
          status: 'error',
          models: [],
          error: 'opencode not found',
        },
      },
    }
    setup = { ...setup, roles: setup.boards[0]!.roles }

    const modelSetup = openModelPickerForRole(setup, 0)
    const thinkingSetup = openThinkingPickerForRole(setup, 0)
    const palette = createTuiPalette('none', 'dark')

    for (const width of [60, 90, 140]) {
      for (const height of [2, 3, 4, 5, 6, 7]) {
        const modelRendered = renderModelPickerOverlay(modelSetup, width, height, palette, 2, width)
        expect(modelRendered.lines.length).toBe(height)
        expect(modelRendered.lines.every((l) => visibleWidth(l) <= width)).toBe(true)
        const modelPlain = modelRendered.lines.map(stripAnsi)
        expect(modelPlain.some((l) => l.includes('┌─'))).toBe(true)
        expect(modelPlain.some((l) => l.includes('└') && l.includes('┘'))).toBe(true)
        if (height >= 4) {
          expect(modelRendered.pickerRows.length).toBeGreaterThanOrEqual(1)
        }

        const thinkingRendered = renderThinkingPickerOverlay(
          thinkingSetup,
          width,
          height,
          palette,
          2,
          width,
        )
        expect(thinkingRendered.lines.length).toBe(height)
        expect(thinkingRendered.lines.every((l) => visibleWidth(l) <= width)).toBe(true)
        const thinkingPlain = thinkingRendered.lines.map(stripAnsi)
        expect(thinkingPlain.some((l) => l.includes('┌─'))).toBe(true)
        expect(thinkingPlain.some((l) => l.includes('└') && l.includes('┘'))).toBe(true)
        if (height >= 3) {
          expect(thinkingRendered.pickerRows.length).toBeGreaterThanOrEqual(1)
        }
      }
    }
  })

  it('exposes Grok CLI with live model discovery and low|medium|high|xhigh reasoning effort levels in Runner Setup', () => {
    const agentsWithGrok = [
      ...AGENTS,
      {
        id: 'grok',
        displayName: 'Grok CLI',
        binary: 'grok',
        installed: true,
        mcpConfigured: true,
        isCustom: false,
      },
    ]

    let setup = createRunnerSetupState({
      board: BOARD,
      workspaceConfig: mergeWorkspaceConfigs(undefined, undefined),
      agents: agentsWithGrok,
    })

    // Installed grok starts in 'idle' status so the TUI triggers live `grok models` discovery
    expect(setup.modelCatalogs['grok']?.status).toBe('idle')

    // Switching from claude-code with thinking='max' to grok resets incompatible thinking
    const switched = updateRoleWithAgentChange(
      {
        role: 'developer',
        enabled: true,
        agent: 'claude-code',
        model: 'opus',
        thinking: 'max',
        maxConcurrency: 1,
        worktree: true,
      },
      'grok',
    )
    expect(switched.nextRole.agent).toBe('grok')
    expect(switched.nextRole.model).toBeUndefined()
    expect(switched.nextRole.thinking).toBeUndefined()
    expect(switched.notice).toContain('not supported by grok')

    // Thinking picker exposes exactly (default), low, medium, high, xhigh
    setup = {
      ...setup,
      boards: setup.boards.map((b) => ({
        ...b,
        roles: b.roles.map((r, i) => (i === 0 ? { ...r, agent: 'grok' } : r)),
      })),
    }
    setup = { ...setup, roles: setup.boards[0]!.roles }
    setup = openThinkingPickerForRole(setup, 0)
    const palette = createTuiPalette('none', 'dark')
    const rendered = renderThinkingPickerOverlay(setup, 90, 14, palette, 2, 90)
    const plain = rendered.lines.map(stripAnsi).join('\n')
    expect(plain).toContain('Select Thinking · developer (grok)')
    expect(plain).toContain('low')
    expect(plain).toContain('medium')
    expect(plain).toContain('high')
    expect(plain).toContain('xhigh')
    expect(plain).not.toContain('ultracode')
  })
})
