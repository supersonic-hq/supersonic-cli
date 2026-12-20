import { describe, expect, it } from 'vitest'
import {
  AutonomousQueueRunner,
  GitWorktreeManager,
  McpClient,
  OFFICIAL_MCP_CLIENTS,
  SEP_3415_EVENT_TYPES,
  SUPERSONIC_VERSION,
  loginWithApiKey,
  renderCockpit,
  runMcpStdioBridge,
  sendMcpRequest,
} from './index'

describe('@supersonic/core entrypoint', () => {
  it('exports all shared CLI/engine primitives', () => {
    expect(SUPERSONIC_VERSION).toBe('0.1.0')
    expect(OFFICIAL_MCP_CLIENTS).toHaveLength(5)
    expect(SEP_3415_EVENT_TYPES).toHaveLength(5)
    expect(typeof sendMcpRequest).toBe('function')
    expect(typeof loginWithApiKey).toBe('function')
    expect(typeof runMcpStdioBridge).toBe('function')
    expect(typeof renderCockpit).toBe('function')
    expect(typeof McpClient).toBe('function')
    expect(typeof GitWorktreeManager).toBe('function')
    expect(typeof AutonomousQueueRunner).toBe('function')
  })
})
