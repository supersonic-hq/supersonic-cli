import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { validateHerdrManifest, validateOrcaManifest } from './manifests'

describe('manifest validators', () => {
  it('validates a Herdr TOML plugin manifest', () => {
    const manifest = validateHerdrManifest(`
name = "supersonic"
version = "0.1.0"
description = "Supersonic plugin for Herdr"

[[panes]]
id = "cockpit"
title = "Supersonic"
placement = "split"
command = "supersonic tui"

[[actions]]
id = "open-cockpit"
title = "Open Supersonic Cockpit"
command = "supersonic tui"
`)

    expect(manifest.name).toBe('supersonic')
    expect(manifest.panes).toHaveLength(1)
    expect(manifest.panes[0]?.placement).toBe('split')
    expect(manifest.actions).toHaveLength(1)
  })

  it('validates the bundled plugins/herdr/herdr-plugin.toml manifest with all placements, actions, and startup hook', () => {
    const raw = readFileSync(
      resolve(import.meta.dirname, '../../../plugins/herdr/herdr-plugin.toml'),
      'utf8',
    )
    const manifest = validateHerdrManifest(raw)

    expect(manifest.panes.map((p) => p.placement)).toEqual(['split', 'tab', 'popup'])
    expect(manifest.actions.map((a) => a.id)).toEqual([
      'supersonic-open-cockpit',
      'supersonic-quick-launch',
      'supersonic-toggle-runner',
      'supersonic-open-human-gates',
      'supersonic-jump-blocked',
    ])
    expect(manifest.startup?.length).toBeGreaterThanOrEqual(1)
  })

  it('rejects a Herdr manifest missing panes', () => {
    expect(() =>
      validateHerdrManifest(`
name = "supersonic"
version = "0.1.0"
description = "Missing panes"
`),
    ).toThrow()
  })

  it('validates an Orca v2 JSON plugin manifest', () => {
    const manifest = validateOrcaManifest(
      JSON.stringify({
        schemaVersion: 2,
        id: 'supersonic',
        name: 'Supersonic',
        version: '0.1.0',
        description: 'Supersonic plugin for Orca',
        permissions: ['worktrees', 'agents'],
        sidebar: { id: 'supersonic-sidebar', title: 'Supersonic', entry: 'sidebar.html' },
        worker: { entry: 'dist/worker.js' },
      }),
    )

    expect(manifest.schemaVersion).toBe(2)
    expect(manifest.id).toBe('supersonic')
  })

  it('rejects an Orca manifest with unsupported schemaVersion', () => {
    expect(() =>
      validateOrcaManifest(
        JSON.stringify({
          schemaVersion: 1,
          id: 'supersonic',
          name: 'Supersonic',
          version: '0.1.0',
          description: 'Old schema',
          permissions: [],
          sidebar: { id: 's', title: 'S', entry: 's.html' },
          worker: { entry: 'w.js' },
        }),
      ),
    ).toThrow()
  })
})
