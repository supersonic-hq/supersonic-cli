import { describe, expect, it } from 'vitest'
import {
  SUPERSONIC_VERSION,
  parseSupersonicProjectConfig,
  sendMcpRequest,
  validateHerdrManifest,
  validateOrcaManifest,
} from './index'

describe('@supersonic/core exports', () => {
  it('re-exports core helpers and version', () => {
    expect(SUPERSONIC_VERSION).toBe('0.1.0')
    expect(typeof parseSupersonicProjectConfig).toBe('function')
    expect(typeof validateHerdrManifest).toBe('function')
    expect(typeof validateOrcaManifest).toBe('function')
    expect(typeof sendMcpRequest).toBe('function')
  })
})
