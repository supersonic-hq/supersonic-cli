import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { validateOrcaManifest } from '@supersonic/core'
import { describe, expect, it } from 'vitest'
import { getOrcaPluginMetadata } from './index'

describe('Orca plugin adapter', () => {
  it('returns plugin metadata matching core version', () => {
    expect(getOrcaPluginMetadata()).toEqual({
      id: 'supersonic',
      version: '0.1.0',
    })
  })

  it('ships a valid v2 orca-plugin.json registering sidebar panel and supervised worker', () => {
    const manifestPath = resolve(import.meta.dirname, '../orca-plugin.json')
    const manifest = validateOrcaManifest(readFileSync(manifestPath, 'utf8'))

    expect(manifest.schemaVersion).toBe(2)
    expect(manifest.id).toBe('supersonic')
    expect(manifest.sidebar.entry).toBe('sidebar.html')
    expect(manifest.worker.entry).toBe('dist/worker.js')
    expect(manifest.permissions).toEqual(
      expect.arrayContaining(['worktrees', 'agents', 'network', 'events']),
    )
  })
})
