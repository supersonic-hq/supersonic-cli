import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { SUPERSONIC_VERSION, validateHerdrModDirectory } from '@supersonic/core'
import { describe, expect, it } from 'vitest'
import {
  HERDR_MOD_DIR,
  HERDR_MOD_MANIFEST_PATH,
  getHerdrPluginMetadata,
  loadBundledHerdrModManifest,
} from './index'

describe('@supersonic/plugin-herdr (pure mod.json launcher)', () => {
  it('returns plugin metadata matching core version', () => {
    expect(getHerdrPluginMetadata()).toEqual({
      id: 'supersonic',
      version: SUPERSONIC_VERSION,
    })
  })

  it('ships a pure mod.json-only launcher with place: none and 0 JS or vendored types', () => {
    expect(existsSync(HERDR_MOD_MANIFEST_PATH)).toBe(true)
    expect(existsSync(join(HERDR_MOD_DIR, 'main.js'))).toBe(false)
    expect(existsSync(join(HERDR_MOD_DIR, 'jsconfig.json'))).toBe(false)
    expect(existsSync(resolve(HERDR_MOD_DIR, '../../types/gpui-kit.d.ts'))).toBe(false)
    expect(existsSync(resolve(HERDR_MOD_DIR, '../../templates'))).toBe(false)

    const dirResult = validateHerdrModDirectory(HERDR_MOD_DIR)
    expect(dirResult.hasMainJs).toBe(false)
    expect(dirResult.hasLinkJs).toBe(false)
    expect(dirResult.modJson?.place).toBe('none')

    const manifest = loadBundledHerdrModManifest()
    expect(manifest.place).toBe('none')
    expect(manifest.title).toBe('Supersonic')
    expect(manifest.palette).toEqual([
      {
        title: 'Supersonic: Open TUI',
        command: 'terminal.open',
        args: {
          argv: ['supersonic', 'tui'],
          place: 'right',
          name: 'Supersonic',
        },
        group: 'Supersonic',
        words: 'board tasks tui cockpit workers runner supersonic',
      },
      {
        title: 'Supersonic: Open TUI Tab',
        command: 'tab.new',
        args: {
          name: 'Supersonic',
          argv: ['supersonic', 'tui'],
        },
        group: 'Supersonic',
        words: 'board tasks tab tui cockpit workers supersonic',
      },
      {
        title: 'Supersonic: Open Web App',
        command: 'terminal.open',
        args: {
          argv: ['supersonic', 'open'],
          place: 'right',
          name: 'Supersonic Web',
        },
        group: 'Supersonic',
        words: 'web app browser board open link supersonic',
      },
    ])
  })
})
