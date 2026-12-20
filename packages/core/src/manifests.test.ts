import { readdirSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { validateHerdrModManifest, validateHerdrTemplate, validateOrcaManifest } from './manifests'

describe('manifest validators', () => {
  it('validates a real herdr-app mod.json descriptor', () => {
    const manifest = validateHerdrModManifest(
      JSON.stringify({
        place: 'right',
        size: 320,
        title: 'Supersonic',
        focusable: true,
        palette: [
          {
            title: 'Supersonic: Open Cockpit',
            command: 'terminal.open',
            args: { argv: ['supersonic', 'tui'], place: 'right' },
            group: 'Supersonic',
          },
        ],
      }),
    )

    expect(manifest.place).toBe('right')
    expect(manifest.size).toBe(320)
    expect(manifest.palette).toHaveLength(1)
  })

  it('validates the bundled plugins/herdr/mods/supersonic/mod.json descriptor', () => {
    const raw = readFileSync(
      resolve(import.meta.dirname, '../../../plugins/herdr/mods/supersonic/mod.json'),
      'utf8',
    )
    const manifest = validateHerdrModManifest(raw)

    expect(manifest.place).toBe('right')
    expect(manifest.focusable).toBe(true)
    expect(manifest.palette?.length).toBeGreaterThanOrEqual(4)
  })

  it('rejects a herdr-app mod.json with unknown fields or invalid placement', () => {
    expect(() =>
      validateHerdrModManifest(
        JSON.stringify({
          place: 'split',
        }),
      ),
    ).toThrow()

    expect(() =>
      validateHerdrModManifest(
        JSON.stringify({
          place: 'right',
          min_herdr_version: '0.7.0',
        }),
      ),
    ).toThrow()
  })

  it('validates bundled herdr-core (hc) agent templates', () => {
    const templatesDir = resolve(import.meta.dirname, '../../../plugins/herdr/templates')
    const files = readdirSync(templatesDir).filter((file) => file.endsWith('.md'))
    expect(files.length).toBeGreaterThanOrEqual(2)

    for (const file of files) {
      const parsed = validateHerdrTemplate(readFileSync(resolve(templatesDir, file), 'utf8'))
      expect(parsed.name).toBe(basename(file, '.md'))
      expect(parsed.command.length).toBeGreaterThan(0)
      expect(parsed.body.length).toBeGreaterThan(0)
    }
  })

  it('rejects malformed herdr-core templates', () => {
    expect(() => validateHerdrTemplate('missing frontmatter')).toThrow()
    expect(() =>
      validateHerdrTemplate(`---
name: Invalid Name!
description: Bad
command: claude
---
body`),
    ).toThrow()
    expect(() =>
      validateHerdrTemplate(`---
name: ok-template
description: Missing body
command: claude
---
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
