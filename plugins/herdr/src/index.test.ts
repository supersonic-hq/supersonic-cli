import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { HERDR_MOD_DIR, loadBundledHerdrModManifest, loadBundledHerdrTemplates } from './index'

describe('@supersonic/plugin-herdr entrypoint', () => {
  it('loads and validates the bundled herdr-app mod.json and hc templates', () => {
    const manifest = loadBundledHerdrModManifest()
    expect(manifest.place).toBe('right')
    expect(manifest.title).toBe('Supersonic')
    expect(manifest.focusable).toBe(true)
    expect(manifest.palette?.length).toBeGreaterThanOrEqual(4)

    const mainJsPath = resolve(HERDR_MOD_DIR, 'main.js')
    expect(existsSync(mainJsPath)).toBe(true)
    const mainSource = readFileSync(mainJsPath, 'utf8')
    expect(mainSource).toContain("from 'gpui-kit'")
    expect(mainSource).toContain("from 'herdr'")
    expect(mainSource).not.toContain('herdr-plugin.toml')
    expect(mainSource).not.toContain('HERDR_SOCKET_PATH')

    const templates = loadBundledHerdrTemplates()
    expect(templates.map((t) => t.name)).toEqual(['supersonic-dev', 'supersonic-reviewer'])
  })
})
