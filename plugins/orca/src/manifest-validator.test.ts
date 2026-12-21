import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { validateOrcaPluginManifest } from './manifest-validator'

const RawSettingSchema = z.object({
  key: z.string(),
  type: z.string(),
  enum: z.array(z.string()).optional(),
  enumLabels: z.array(z.string()).optional(),
  default: z.unknown().optional(),
})

const RawManifestSettingsSchema = z.object({
  contributes: z
    .object({
      settings: z.array(RawSettingSchema).optional(),
    })
    .optional(),
})

describe('validateOrcaPluginManifest (against upstream orca-plugin.v2.schema.json)', () => {
  it('validates the bundled plugins/orca/orca-plugin.json and checks referenced entry files', () => {
    const pluginDir = resolve(import.meta.dirname, '..')
    const raw = readFileSync(resolve(pluginDir, 'orca-plugin.json'), 'utf8')
    const manifest = validateOrcaPluginManifest(raw, { pluginDir })

    expect(manifest.manifestVersion).toBe(2)
    expect(manifest.execution).toBe('trusted-worker')
    expect(manifest.pluginApi).toBe(1)
    expect(manifest.id).toBe('supersonic')
    expect(manifest.main).toBe('worker/main.mjs')
    expect(manifest.contributes?.panels?.[0]?.entry).toBe('sidebar.html')
    expect(manifest.contributes?.commands?.map((command) => command.id)).toEqual([
      'supersonic.refreshBoard',
      'supersonic.toggleRunner',
      'supersonic.jumpBlocked',
      'supersonic.openHumanGates',
      'supersonic.openWeb',
      'supersonic.openDocs',
      'supersonic.openCalendar',
    ])
    expect(manifest.contributes?.settings?.map((setting) => setting.key)).toEqual([
      'serverUrl',
      'projectId',
      'boardId',
      'defaultAgent',
      'openWebIn',
    ])

    const parsedRaw = RawManifestSettingsSchema.parse(JSON.parse(raw))
    const openWebInSetting = parsedRaw.contributes?.settings?.find((s) => s.key === 'openWebIn')
    expect(openWebInSetting).toMatchObject({
      key: 'openWebIn',
      type: 'string',
      enum: ['embedded', 'external'],
      enumLabels: ['Orca embedded browser', 'System browser'],
      default: 'embedded',
    })
  })

  it('rejects the old invented schemaVersion / permissions / sidebar / worker manifest format', () => {
    const legacyInvented = JSON.stringify({
      schemaVersion: 2,
      id: 'supersonic',
      name: 'Supersonic',
      version: '0.1.0',
      description: 'Legacy invented format',
      permissions: ['worktrees', 'agents', 'network', 'events'],
      sidebar: { id: 'supersonic-sidebar', title: 'Supersonic', entry: 'sidebar.html' },
      worker: { entry: 'dist/worker.js' },
    })

    expect(() => validateOrcaPluginManifest(legacyInvented)).toThrow(
      /orca-plugin\.v2\.schema\.json/,
    )
  })

  it('rejects deprecated publisher field and reserved orca- id prefix', () => {
    const withPublisher = JSON.stringify({
      manifestVersion: 2,
      execution: 'trusted-worker',
      id: 'supersonic',
      publisher: 'supersonic-hq',
      name: 'Supersonic',
      version: '0.1.0',
      engines: { orca: '>=1.4.246' },
      pluginApi: 1,
      main: 'worker/main.mjs',
    })
    expect(() => validateOrcaPluginManifest(withPublisher)).toThrow(/deprecated "publisher"/)

    const reservedPrefix = JSON.stringify({
      manifestVersion: 2,
      execution: 'trusted-worker',
      id: 'orca-supersonic',
      name: 'Supersonic',
      version: '0.1.0',
      engines: { orca: '>=1.4.246' },
      pluginApi: 1,
      main: 'worker/main.mjs',
    })
    expect(() => validateOrcaPluginManifest(reservedPrefix)).toThrow(/reserved "orca-"/)
  })

  it('rejects engines.orca lower than a used capability x-orca-enum-since', () => {
    const tooLowEngine = JSON.stringify({
      manifestVersion: 2,
      execution: 'trusted-worker',
      id: 'supersonic',
      name: 'Supersonic',
      version: '0.1.0',
      engines: { orca: '>=1.4.246' },
      pluginApi: 1,
      main: 'worker/main.mjs',
      capabilities: [{ kind: 'workspace:create' }],
    })

    expect(() => validateOrcaPluginManifest(tooLowEngine)).toThrow(/requires Orca >=1\.4\.259/)
  })

  it('rejects events or settings missing their required capabilities', () => {
    const missingEventCap = JSON.stringify({
      manifestVersion: 2,
      execution: 'trusted-worker',
      id: 'supersonic',
      name: 'Supersonic',
      version: '0.1.0',
      engines: { orca: '>=1.4.246' },
      pluginApi: 1,
      main: 'worker/main.mjs',
      contributes: {
        events: [{ on: 'workspace.created' }],
      },
      capabilities: [],
    })
    expect(() => validateOrcaPluginManifest(missingEventCap)).toThrow(/workspace:read/)

    const missingSettingsCap = JSON.stringify({
      manifestVersion: 2,
      execution: 'trusted-worker',
      id: 'supersonic',
      name: 'Supersonic',
      version: '0.1.0',
      engines: { orca: '>=1.4.246' },
      pluginApi: 1,
      main: 'worker/main.mjs',
      contributes: {
        settings: [{ key: 'serverUrl', title: 'Server URL', type: 'string' }],
      },
      capabilities: [],
    })
    expect(() => validateOrcaPluginManifest(missingSettingsCap)).toThrow(/settings:own/)
  })
})
