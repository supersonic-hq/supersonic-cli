import { describe, expect, it } from 'vitest'
import { getOrcaPluginMetadata } from './index'

describe('Orca plugin adapter', () => {
  it('returns plugin metadata matching core version', () => {
    expect(getOrcaPluginMetadata()).toEqual({
      id: 'supersonic',
      version: '0.1.0',
    })
  })
})
