import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { HERDR_MOD_DIR, loadBundledHerdrModManifest, loadBundledHerdrTemplates } from './index'

function isFormatCliStatusFn(value: unknown): value is (stdout: string) => string {
  return typeof value === 'function'
}

vi.mock('gpui-kit', () => ({
  View: class MockView {
    render(): null {
      return null
    }
  },
  div: () => ({}),
}))

vi.mock('gpui-base', () => ({
  h_flex: () => ({}),
  v_flex: () => ({}),
}))

vi.mock('herdr', () => ({
  agents: () => [],
  checking: () => true,
  exec: async () => ({ code: 0, stdout: '', stderr: '' }),
  focused: () => null,
  nextCommand: async () => '',
  notify: () => {},
  panes: () => [],
  run: () => {},
  spaces: () => [],
  terminals: () => [],
  theme: () => ({}),
  window: () => null,
}))

describe('@supersonic/plugin-herdr entrypoint', () => {
  it('loads and validates the bundled herdr-app mod.json and hc templates', () => {
    const manifest = loadBundledHerdrModManifest()
    expect(manifest.place).toBe('right')
    expect(manifest.title).toBe('Supersonic')
    expect(manifest.focusable).toBe(true)
    expect(manifest.palette?.length).toBeGreaterThanOrEqual(6)

    const toggleEntry = manifest.palette?.find(
      (entry) => entry.title === 'Supersonic: Toggle Panel',
    )
    expect(toggleEntry).toEqual({
      title: 'Supersonic: Toggle Panel',
      command: 'mod.open',
      args: { name: 'supersonic' },
      group: 'Supersonic',
      words: 'panel sidebar mod open toggle supersonic',
    })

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

  it('formats CLI Status cleanly without trailing MCP Clients header artifacts', async () => {
    const modUrl = pathToFileURL(resolve(HERDR_MOD_DIR, 'main.js')).href
    const mod: unknown = await import(modUrl)
    if (typeof mod !== 'object' || mod === null || !('formatCliStatus' in mod)) {
      throw new Error('Expected formatCliStatus export from plugins/herdr/mods/supersonic/main.js')
    }
    const candidate: unknown = mod.formatCliStatus
    if (!isFormatCliStatusFn(candidate)) {
      throw new Error('Expected formatCliStatus to be a function')
    }
    const formatCliStatus = candidate

    const fullStatus = [
      'Auth: signed in (oauth, https://gosupersonic.sh, sup_abc...1234)',
      'Project: 1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7 (board c4a60829-f2ef-41bc-a26e-80e4ba66c873) [.supersonic.json]',
      'MCP Clients:',
      '  - Claude Code: configured (/Users/dev/.claude.json)',
      '  - Codex: not configured (auto-bridge ready)',
      '  - Antigravity: configured (/Users/dev/.gemini/antigravity/mcp_config.json)',
      '  - Pi: not configured (auto-bridge ready)',
      '  - OpenCode: not configured (auto-bridge ready)',
      '',
    ].join('\n')

    const formatted = formatCliStatus(fullStatus)
    expect(formatted).toBe(
      'Auth: signed in (oauth, https://gosupersonic.sh, sup_abc...1234) · Project: 1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7 (board c4a60829-f2ef-41bc-a26e-80e4ba66c873) [.supersonic.json] · MCP: 2/5 configured',
    )
    expect(formatted).not.toContain('MCP Clients:')

    const bareHeaderStatus = [
      'Auth: not signed in (run "supersonic login")',
      'Project: no .supersonic.json found',
      'MCP Clients:',
    ].join('\n')
    const bareFormatted = formatCliStatus(bareHeaderStatus)
    expect(bareFormatted).toBe(
      'Auth: not signed in (run "supersonic login") · Project: no .supersonic.json found',
    )
    expect(bareFormatted).not.toContain('MCP Clients:')

    expect(formatCliStatus('   \n\n  ')).toBe('Supersonic connected')
    expect(formatCliStatus('Header Only:\n')).toBe('Supersonic connected')
    expect(formatCliStatus('Connected to local daemon\nHealthy\n')).toBe(
      'Connected to local daemon · Healthy',
    )
  })
})
