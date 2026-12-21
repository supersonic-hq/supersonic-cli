import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { SUPERSONIC_VERSION } from '@supersonic/core'
import { describe, expect, it } from 'vitest'
import { activate, deactivate, getOrcaPluginMetadata, validateOrcaPluginManifest } from './index'

describe('Orca plugin adapter', () => {
  it('returns plugin metadata matching core version and exports default activate + deactivate', () => {
    expect(SUPERSONIC_VERSION).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
    expect(getOrcaPluginMetadata()).toEqual({
      id: 'supersonic',
      version: SUPERSONIC_VERSION,
    })
    expect(typeof activate).toBe('function')
    expect(typeof deactivate).toBe('function')
  })

  it('ships a zero-settings, panel-free v2 orca-plugin.json conforming to upstream orca-plugin.v2.schema.json', () => {
    const pluginDir = resolve(import.meta.dirname, '..')
    const raw = readFileSync(resolve(pluginDir, 'orca-plugin.json'), 'utf8')
    const manifest = validateOrcaPluginManifest(raw, { pluginDir })

    expect(manifest.manifestVersion).toBe(2)
    expect(manifest.execution).toBe('trusted-worker')
    expect(manifest.pluginApi).toBe(1)
    expect(manifest.id).toBe('supersonic')
    expect(manifest.version).toBe(SUPERSONIC_VERSION)
    expect(manifest.main).toBe('worker/main.mjs')
    expect(manifest.contributes?.panels).toBeUndefined()
    expect(manifest.contributes?.settings).toBeUndefined()
    expect(manifest.contributes?.events).toBeUndefined()
    expect(manifest.contributes?.commands?.map((cmd) => cmd.id)).toEqual([
      'supersonic.openTui',
      'supersonic.openWeb',
    ])
    expect(manifest.capabilities?.map((cap) => cap.kind)).toEqual([
      'workspace:read',
      'terminal:send',
      'notifications:show',
    ])
  })
})
