import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  ORCA_CAPABILITY_KINDS,
  ORCA_EVENT_NAMES,
  ORCA_EXECUTION_PROFILES,
  validateHerdrModDirectory,
  validateHerdrModJson,
  validateHerdrTemplate,
  validateOrcaManifest,
} from './manifests'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('vendored Orca v2 JSON schema alignment', () => {
  it('matches enums from the vendored upstream stablyai/orca orca-plugin.v2.schema.json', () => {
    const schemaPath = resolve(import.meta.dirname, '../schemas/orca-plugin.v2.schema.json')
    const raw: unknown = JSON.parse(readFileSync(schemaPath, 'utf8'))
    const schema = z
      .object({
        properties: z.object({
          execution: z.object({ enum: z.array(z.string()) }),
        }),
        $defs: z.object({
          Capability: z.object({
            properties: z.object({ kind: z.object({ enum: z.array(z.string()) }) }),
          }),
          EventContribution: z.object({
            properties: z.object({ on: z.object({ enum: z.array(z.string()) }) }),
          }),
        }),
      })
      .parse(raw)

    expect([...ORCA_EXECUTION_PROFILES]).toEqual(schema.properties.execution.enum)
    expect([...ORCA_CAPABILITY_KINDS]).toEqual(schema.$defs.Capability.properties.kind.enum)
    expect([...ORCA_EVENT_NAMES]).toEqual(schema.$defs.EventContribution.properties.on.enum)
  })
})

describe('Orca v2 manifest validator (Ajv Draft 2020-12)', () => {
  it('validates a real upstream Orca v2 trusted-worker manifest with contributes.settings array', () => {
    const manifest = validateOrcaManifest(
      JSON.stringify({
        $schema:
          'https://raw.githubusercontent.com/stablyai/orca/792687b82184aa97f2b55ad7f63d5025ff852097/docs/schemas/plugins/orca-plugin.v2.schema.json',
        manifestVersion: 2,
        execution: 'trusted-worker',
        id: 'supersonic',
        name: 'Supersonic',
        version: '0.1.0',
        description: 'Supersonic cockpit for Orca',
        engines: { orca: '>=1.4.259' },
        main: 'worker/main.mjs',
        pluginApi: 1,
        contributes: {
          panels: [
            {
              id: 'supersonic-cockpit',
              title: 'Supersonic',
              entry: 'panel/index.html',
              ui: 'html',
            },
          ],
          events: [{ on: 'workspace.created' }, { on: 'agent.status.changed' }],
          settings: [
            {
              key: 'serverUrl',
              title: 'Server URL',
              type: 'string',
              default: 'https://gosupersonic.sh',
            },
          ],
        },
        capabilities: [
          { kind: 'workspace:read' },
          { kind: 'agent:read' },
          { kind: 'storage:own' },
          { kind: 'settings:own' },
        ],
      }),
    )

    expect(manifest.manifestVersion).toBe(2)
    expect(manifest.execution).toBe('trusted-worker')
    expect(manifest.id).toBe('supersonic')
    expect(manifest.contributes?.panels).toHaveLength(1)
    expect(manifest.contributes?.settings).toHaveLength(1)
  })

  it('rejects the legacy fictional Orca schema (schemaVersion, sidebar, worker, permissions)', () => {
    expect(() =>
      validateOrcaManifest(
        JSON.stringify({
          schemaVersion: 2,
          id: 'supersonic',
          name: 'Supersonic',
          version: '0.1.0',
          description: 'Fictional schema',
          permissions: ['worktrees', 'agents'],
          sidebar: { id: 's', title: 'S', entry: 'sidebar.html' },
          worker: { entry: 'dist/worker.js' },
        }),
      ),
    ).toThrow(/orca-plugin\.v2\.schema\.json/)
  })

  it('rejects trusted-worker manifests missing main', () => {
    expect(() =>
      validateOrcaManifest(
        JSON.stringify({
          manifestVersion: 2,
          execution: 'trusted-worker',
          id: 'supersonic',
          name: 'Supersonic',
          version: '0.1.0',
          engines: { orca: '>=1.4.246' },
        }),
      ),
    ).toThrow(/main/)
  })

  it('rejects data plugins declaring pluginApi or main', () => {
    expect(() =>
      validateOrcaManifest(
        JSON.stringify({
          manifestVersion: 2,
          execution: 'data',
          id: 'supersonic-theme',
          name: 'Supersonic Theme',
          version: '0.1.0',
          engines: { orca: '>=1.4.246' },
          pluginApi: 1,
        }),
      ),
    ).toThrow(/orca-plugin\.v2\.schema\.json/)
  })
})

describe('Herdr mod contract validator', () => {
  it('validates a real herdr-app mod.json and mod directory', () => {
    const modDir = makeTempDir('herdr-mod-')
    writeFileSync(join(modDir, 'main.js'), 'export default function() {}\n', 'utf8')
    writeFileSync(
      join(modDir, 'mod.json'),
      JSON.stringify({
        place: 'right',
        size: 320,
        focusable: true,
        palette: [
          {
            title: 'Supersonic Cockpit',
            command: 'mod.open',
            args: { name: 'supersonic' },
            words: 'tasks agents',
          },
        ],
      }),
      'utf8',
    )

    const result = validateHerdrModDirectory(modDir)
    expect(result.hasMainJs).toBe(true)
    expect(result.modJson?.place).toBe('right')
    expect(result.modJson?.focusable).toBe(true)
  })

  it('rejects fictional herdr-plugin.toml inside a Herdr mod directory', () => {
    const modDir = makeTempDir('herdr-mod-legacy-')
    mkdirSync(modDir, { recursive: true })
    writeFileSync(join(modDir, 'herdr-plugin.toml'), 'name = "supersonic"\n', 'utf8')

    expect(() => validateHerdrModDirectory(modDir)).toThrow(/herdr-plugin\.toml/)
  })

  it('rejects unknown keys in mod.json', () => {
    expect(() => validateHerdrModJson(JSON.stringify({ place: 'right', panes: [] }))).toThrow()
  })

  it('validates the bundled plugins/herdr/mods/supersonic directory and hc templates', () => {
    const modDir = resolve(import.meta.dirname, '../../../plugins/herdr/mods/supersonic')
    const modResult = validateHerdrModDirectory(modDir)
    expect(modResult.hasMainJs).toBe(true)
    expect(modResult.modJson?.place).toBe('right')
    expect(modResult.modJson?.title).toBe('Supersonic')

    const templatesDir = resolve(import.meta.dirname, '../../../plugins/herdr/templates')
    const files = readdirSync(templatesDir).filter((file) => file.endsWith('.md'))
    expect(files.length).toBeGreaterThanOrEqual(2)
    for (const file of files) {
      const parsed = validateHerdrTemplate(readFileSync(join(templatesDir, file), 'utf8'))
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
  })
})
