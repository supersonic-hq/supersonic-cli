import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { activate, deactivate, getOrcaPluginMetadata, validateOrcaPluginManifest } from './index'

describe('Orca plugin adapter', () => {
  it('returns plugin metadata matching core version and exports default activate + deactivate', () => {
    expect(getOrcaPluginMetadata()).toEqual({
      id: 'supersonic',
      version: '0.1.2',
    })
    expect(typeof activate).toBe('function')
    expect(typeof deactivate).toBe('function')
  })

  it('ships a valid v2 orca-plugin.json conforming to upstream orca-plugin.v2.schema.json', () => {
    const pluginDir = resolve(import.meta.dirname, '..')
    const raw = readFileSync(resolve(pluginDir, 'orca-plugin.json'), 'utf8')
    const manifest = validateOrcaPluginManifest(raw, { pluginDir })

    expect(manifest.manifestVersion).toBe(2)
    expect(manifest.execution).toBe('trusted-worker')
    expect(manifest.pluginApi).toBe(1)
    expect(manifest.id).toBe('supersonic')
    expect(manifest.main).toBe('worker/main.mjs')
    expect(manifest.contributes?.panels?.[0]?.entry).toBe('sidebar.html')
    expect(manifest.contributes?.panels?.[0]?.ui).toBe('html')
    expect(manifest.capabilities?.map((cap) => cap.kind)).toEqual(
      expect.arrayContaining([
        'workspace:read',
        'workspace:write',
        'workspace:create',
        'agent:read',
        'agent:launch',
        'notifications:show',
        'storage:own',
        'settings:own',
      ]),
    )
  })
})
