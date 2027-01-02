import { describe, expect, it } from 'vitest'
import corePackage from '../package.json' with { type: 'json' }
import {
  AutonomousQueueRunner,
  GitWorktreeManager,
  McpClient,
  OFFICIAL_MCP_CLIENTS,
  SEP_3415_EVENT_TYPES,
  SUPERSONIC_VERSION,
  WebOpenerConfigSchema,
  buildWebAppUrl,
  detectColorDepth,
  loginWithApiKey,
  openWebUrl,
  parseGrokModelsOutput,
  renderCockpit,
  resolveGrokHomeDir,
  runMcpStdioBridge,
  sendMcpRequest,
} from './index'

describe('@supersonic/core entrypoint', () => {
  it('exports all shared CLI/engine primitives', () => {
    expect(SUPERSONIC_VERSION).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
    expect(SUPERSONIC_VERSION).toBe(corePackage.version)
    expect(OFFICIAL_MCP_CLIENTS).toHaveLength(6)
    expect(SEP_3415_EVENT_TYPES).toHaveLength(6)
    expect(typeof sendMcpRequest).toBe('function')
    expect(typeof loginWithApiKey).toBe('function')
    expect(typeof runMcpStdioBridge).toBe('function')
    expect(typeof renderCockpit).toBe('function')
    expect(typeof detectColorDepth).toBe('function')
    expect(typeof buildWebAppUrl).toBe('function')
    expect(typeof openWebUrl).toBe('function')
    expect(typeof parseGrokModelsOutput).toBe('function')
    expect(typeof resolveGrokHomeDir).toBe('function')
    expect(WebOpenerConfigSchema.parse('herdr-web-browser {url}')).toBe('herdr-web-browser {url}')
    expect(typeof McpClient).toBe('function')
    expect(typeof GitWorktreeManager).toBe('function')
    expect(typeof AutonomousQueueRunner).toBe('function')
  })
})
