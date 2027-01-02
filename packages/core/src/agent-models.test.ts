import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CUSTOM_THINKING_LEVELS,
  KNOWN_AGENT_MODELS,
  getKnownModelsForAgent,
  getModelProbeSpecForAgent,
  getThinkingLevelsForAgent,
  isThinkingLevelValidForAgent,
  parseAgyModelsOutput,
  parseGrokModelsOutput,
  parseOpencodeModelsOutput,
  parsePiListModelsOutput,
  probeAgentModels,
  supportsLiveModelDiscovery,
  type ModelProbeCommandRunner,
} from './agent-models'

const okAgyRunner: ModelProbeCommandRunner = async (command, args) => {
  expect(command).toBe('agy')
  expect(args).toEqual(['models'])
  return {
    exitCode: 0,
    stdout: 'gemini-4-neon-high\tGemini Neon (High)\n',
    stderr: '',
  }
}

const okGrokRunner: ModelProbeCommandRunner = async (command, args) => {
  expect(command).toBe('grok')
  expect(args).toEqual(['models'])
  return {
    exitCode: 0,
    stdout: [
      'You are logged in with x.ai.',
      '',
      'Default model: grok-4.7',
      '',
      'Available models:',
      '  - default',
      '  * grok-4.7 (default)',
      '  - grok-4.6',
      '',
    ].join('\n'),
    stderr: '',
  }
}

const timeoutRunner: ModelProbeCommandRunner = async () => ({
  exitCode: null,
  stdout: '',
  stderr: 'timed out',
  timedOut: true,
})

const failRunner: ModelProbeCommandRunner = async () => ({
  exitCode: 1,
  stdout: '',
  stderr: 'not logged in\nextra detail',
})

const throwRunner: ModelProbeCommandRunner = async () => {
  throw new Error('spawn ENOENT')
}

describe('agent-models parsers & catalogs', () => {
  it('parses live agy models output and skips non-model status lines', () => {
    const stdout = [
      'Fetching available models...',
      'gemini-4-neon-high\tGemini Neon (High)',
      'gemini-4-neon-xhigh\tGemini Neon (XHigh)',
      'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
      'gemini-4-neon-high\tDuplicate',
      'blank line without tab',
    ].join('\n')

    expect(parseAgyModelsOutput(stdout)).toEqual([
      {
        id: 'gemini-4-neon-high',
        label: 'gemini-4-neon-high',
        detail: 'Gemini Neon (High)',
        source: 'discovered',
      },
      {
        id: 'gemini-4-neon-xhigh',
        label: 'gemini-4-neon-xhigh',
        detail: 'Gemini Neon (XHigh)',
        source: 'discovered',
      },
      {
        id: 'claude-opus-5-5-high',
        label: 'claude-opus-5-5-high',
        detail: 'Claude Opus 5.5 (High)',
        source: 'discovered',
      },
    ])
  })

  it('parses live pi --list-models table output into provider/model IDs', () => {
    const stdout = [
      'provider      model          context  max-out  thinking  images',
      'openai-codex  gpt-6.1-sol    500K     128K     yes       yes   ',
      'anthropic     claude-opus-5  200K     64K      no        yes   ',
      'openai-codex  gpt-6.1-sol    500K     128K     yes       yes   ',
    ].join('\n')

    expect(parsePiListModelsOutput(stdout)).toEqual([
      {
        id: 'openai-codex/gpt-6.1-sol',
        label: 'openai-codex/gpt-6.1-sol',
        detail: '500K · thinking',
        source: 'discovered',
      },
      {
        id: 'anthropic/claude-opus-5',
        label: 'anthropic/claude-opus-5',
        detail: '200K',
        source: 'discovered',
      },
    ])
  })

  it('parses live opencode models output into deduplicated provider/model IDs', () => {
    const stdout = [
      '',
      'anthropic/claude-sonnet-5-5',
      'openai/gpt-6.1-sol',
      'not a model line',
      'noslash',
      'openai/gpt-6.1-sol',
    ].join('\n')

    expect(parseOpencodeModelsOutput(stdout)).toEqual([
      {
        id: 'anthropic/claude-sonnet-5-5',
        label: 'anthropic/claude-sonnet-5-5',
        source: 'discovered',
      },
      { id: 'openai/gpt-6.1-sol', label: 'openai/gpt-6.1-sol', source: 'discovered' },
    ])
  })

  it('parses live grok models output, skips meta default, preserves default detail and order, and deduplicates', () => {
    const stdout = [
      'You are logged in with cursor.com.',
      '',
      'Default model: grok-4.7',
      '',
      'Available models:',
      '  - default',
      '  * grok-4.7 (default)',
      '  - grok-4.6',
      '  - composer-2.5',
      '  - grok-4.6',
      '  * grok-4.5',
    ].join('\n')

    expect(parseGrokModelsOutput(stdout)).toEqual([
      { id: 'grok-4.7', label: 'grok-4.7', detail: 'default', source: 'discovered' },
      { id: 'grok-4.6', label: 'grok-4.6', source: 'discovered' },
      { id: 'composer-2.5', label: 'composer-2.5', source: 'discovered' },
      { id: 'grok-4.5', label: 'grok-4.5', detail: 'default', source: 'discovered' },
    ])
  })

  it('returns verified known models and thinking levels per official agent and custom fallback', () => {
    expect(getKnownModelsForAgent('claude-code').map((m) => m.id)).toEqual(
      KNOWN_AGENT_MODELS['claude-code']?.map((m) => m.id),
    )
    expect(getKnownModelsForAgent('codex').length).toBeGreaterThan(0)
    expect(getKnownModelsForAgent('grok').map((m) => m.id)).toContain('grok-4.7')
    expect(getKnownModelsForAgent('custom-bot')).toEqual([])

    expect(supportsLiveModelDiscovery('antigravity')).toBe(true)
    expect(supportsLiveModelDiscovery('pi')).toBe(true)
    expect(supportsLiveModelDiscovery('opencode')).toBe(true)
    expect(supportsLiveModelDiscovery('grok')).toBe(true)
    expect(supportsLiveModelDiscovery('claude-code')).toBe(false)
    expect(supportsLiveModelDiscovery('codex')).toBe(false)
    expect(getModelProbeSpecForAgent('antigravity')?.command).toBe('agy')
    expect(getModelProbeSpecForAgent('pi')?.args).toEqual(['--list-models'])
    expect(getModelProbeSpecForAgent('opencode')?.args).toEqual(['models'])
    expect(getModelProbeSpecForAgent('grok')).toMatchObject({
      command: 'grok',
      args: ['models'],
    })

    expect(getThinkingLevelsForAgent('claude-code')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultracode',
    ])
    expect(getThinkingLevelsForAgent('codex')).toContain('minimal')
    expect(getThinkingLevelsForAgent('codex')).toContain('ultra')
    expect(getThinkingLevelsForAgent('antigravity')).toEqual([
      'none',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    expect(getThinkingLevelsForAgent('pi')).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    expect(getThinkingLevelsForAgent('opencode')).toEqual([
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    expect(getThinkingLevelsForAgent('grok')).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(getThinkingLevelsForAgent('my-custom-agent')).toEqual(DEFAULT_CUSTOM_THINKING_LEVELS)
    expect(getThinkingLevelsForAgent(null)).toEqual([])

    expect(isThinkingLevelValidForAgent('pi', 'off')).toBe(true)
    expect(isThinkingLevelValidForAgent('claude-code', 'off')).toBe(false)
    expect(isThinkingLevelValidForAgent('claude-code', 'ultracode')).toBe(true)
    expect(isThinkingLevelValidForAgent('antigravity', 'ultracode')).toBe(false)
    expect(isThinkingLevelValidForAgent('grok', 'xhigh')).toBe(true)
    expect(isThinkingLevelValidForAgent('grok', 'max')).toBe(false)
    expect(isThinkingLevelValidForAgent('grok', 'off')).toBe(false)
    expect(isThinkingLevelValidForAgent('claude-code', 'high')).toBe(true)
    expect(isThinkingLevelValidForAgent('claude-code', undefined)).toBe(true)
    expect(isThinkingLevelValidForAgent('my-custom-agent', 'any-custom')).toBe(true)
    expect(isThinkingLevelValidForAgent(null, 'high')).toBe(false)
  })

  it('probes live models via runner and falls back gracefully on timeout, non-zero exit, or error', async () => {
    const claudeCatalog = await probeAgentModels('claude-code')
    expect(claudeCatalog.status).toBe('ready')
    expect(claudeCatalog.models.some((m) => m.id === 'opus')).toBe(true)

    const okRes = await probeAgentModels('antigravity', { runCommand: okAgyRunner })
    expect(okRes.status).toBe('ready')
    expect(okRes.models.map((m) => m.id)).toEqual(['gemini-4-neon-high'])

    const grokOkRes = await probeAgentModels('grok', { runCommand: okGrokRunner })
    expect(grokOkRes.status).toBe('ready')
    expect(grokOkRes.models).toEqual([
      { id: 'grok-4.7', label: 'grok-4.7', detail: 'default', source: 'discovered' },
      { id: 'grok-4.6', label: 'grok-4.6', source: 'discovered' },
    ])

    const grokFailRes = await probeAgentModels('grok', { runCommand: failRunner })
    expect(grokFailRes.status).toBe('error')
    expect(grokFailRes.error).toContain('not logged in')
    expect(grokFailRes.models.map((m) => m.id)).toContain('grok-4.7')

    const timeoutRes = await probeAgentModels('pi', { runCommand: timeoutRunner })
    expect(timeoutRes.status).toBe('error')
    expect(timeoutRes.error).toContain('timed out')

    const failRes = await probeAgentModels('opencode', { runCommand: failRunner })
    expect(failRes.status).toBe('error')
    expect(failRes.error).toContain('not logged in')

    const throwRes = await probeAgentModels('antigravity', { runCommand: throwRunner })
    expect(throwRes.status).toBe('error')
    expect(throwRes.error).toContain('ENOENT')
  })
})
