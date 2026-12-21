import { chmodSync, mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_MCP_ENDPOINT,
  DEFAULT_SERVER_URL,
  SUPERSONIC_VERSION,
  findProjectConfigPath,
  loadUserConfig,
  mcpEndpointForServer,
  normalizeServerUrl,
  parseSupersonicProjectConfig,
  resolveConfigDir,
  resolveProjectContext,
  saveUserConfig,
} from './config'
import corePackage from '../package.json' with { type: 'json' }

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-config-'))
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

describe('parseSupersonicProjectConfig', () => {
  it('derives SUPERSONIC_VERSION from package.json as valid semver', () => {
    expect(SUPERSONIC_VERSION).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
    expect(SUPERSONIC_VERSION).toBe(corePackage.version)
  })

  it('parses valid .supersonic.json payloads', () => {
    const parsed = parseSupersonicProjectConfig(
      JSON.stringify({
        project_id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
        board_id: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
        worktree_bootstrap: 'bun install --frozen-lockfile',
      }),
    )

    expect(parsed.project_id).toBe('1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7')
    expect(parsed.board_id).toBe('c4a60829-f2ef-41bc-a26e-80e4ba66c873')
    expect(parsed.worktree_bootstrap).toBe('bun install --frozen-lockfile')
  })

  it('rejects non-UUID project_id values', () => {
    expect(() =>
      parseSupersonicProjectConfig(JSON.stringify({ project_id: 'not-a-uuid' })),
    ).toThrow()
  })
})

describe('server URL and config dir helpers', () => {
  it('normalizes server URLs and computes MCP endpoints', () => {
    expect(normalizeServerUrl()).toBe(DEFAULT_SERVER_URL)
    expect(normalizeServerUrl('https://example.test/')).toBe('https://example.test')
    expect(mcpEndpointForServer()).toBe(DEFAULT_MCP_ENDPOINT)
    expect(mcpEndpointForServer('https://example.test/')).toBe('https://example.test/mcp')
    expect(mcpEndpointForServer('https://example.test/mcp')).toBe('https://example.test/mcp')
  })

  it('resolves config dir from SUPERSONIC_CONFIG_DIR or XDG_CONFIG_HOME', () => {
    expect(resolveConfigDir({ SUPERSONIC_CONFIG_DIR: '/tmp/custom-supersonic' })).toBe(
      '/tmp/custom-supersonic',
    )
    expect(resolveConfigDir({ XDG_CONFIG_HOME: '/tmp/xdg' })).toBe('/tmp/xdg/supersonic')
    expect(resolveConfigDir({})).toMatch(/\.config\/supersonic$/)
  })

  it('loads defaults and round-trips user config including auto_update', () => {
    const dir = makeTempDir()
    const defaults = loadUserConfig(dir)
    expect(defaults.auto_update).toBe(true)
    expect(defaults.runner.cooldown_ms).toBe(30_000)
    expect(defaults.runner.roles).toEqual({})

    saveUserConfig(
      {
        default_agent: 'claude-code',
        auto_update: false,
        web_opener: { command: 'herdr-web-browser', args: ['--url', '{url}'] },
        custom_templates: {
          mybot: { command: 'mybot', args: ['--prompt', '{{prompt}}'] },
        },
        runner: {
          cooldown_ms: 15_000,
          roles: {
            developer: { agent: 'codex', max_concurrency: 2, worktree: true },
          },
        },
      },
      dir,
    )

    const reloaded = loadUserConfig(dir)
    expect(reloaded.auto_update).toBe(false)
    expect(reloaded.default_agent).toBe('claude-code')
    expect(reloaded.web_opener).toEqual({
      command: 'herdr-web-browser',
      args: ['--url', '{url}'],
    })
    expect(reloaded.runner.roles['developer']?.agent).toBe('codex')
    expect(reloaded.runner.roles['developer']?.max_concurrency).toBe(2)

    saveUserConfig({ ...reloaded, web_opener: 'rexweb {url}' }, dir)
    expect(loadUserConfig(dir).web_opener).toBe('rexweb {url}')

    if (process.platform !== 'win32') {
      const configPath = join(dir, 'config.json')
      chmodSync(configPath, 0o644)
      saveUserConfig(reloaded, dir)
      expect(statSync(configPath).mode & 0o777).toBe(0o600)
    }
  })
})

describe('resolveProjectContext', () => {
  it('walks parent directories to locate .supersonic.json', async () => {
    const root = makeTempDir()
    const nested = join(root, 'packages', 'app')
    mkdirSync(nested, { recursive: true })
    writeFileSync(
      join(root, '.supersonic.json'),
      JSON.stringify({
        project_id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
        board_id: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
      }),
    )

    expect(findProjectConfigPath(nested)).toBe(join(root, '.supersonic.json'))
    const resolved = await resolveProjectContext({ cwd: nested })
    expect(resolved.source).toBe('file')
    expect(resolved.config.project_id).toBe('1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7')
  })

  it('supports explicit overrides and interactive picker fallback', async () => {
    const emptyDir = makeTempDir()

    const override = await resolveProjectContext({
      cwd: emptyDir,
      projectId: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
      boardId: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
    })
    expect(override.source).toBe('override')
    expect(override.config.board_id).toBe('c4a60829-f2ef-41bc-a26e-80e4ba66c873')

    const picked = await resolveProjectContext({
      cwd: emptyDir,
      pickProjectBoard: async () => ({
        project_id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
      }),
    })
    expect(picked.source).toBe('picker')
    expect(picked.config.project_id).toBe('1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7')

    await expect(resolveProjectContext({ cwd: emptyDir })).rejects.toThrow(/No \.supersonic\.json/)
  })
})
