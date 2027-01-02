import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { saveCredential, saveProjectConfig } from '@supersonic/core'
import {
  LOGIN_HELP_TEXT,
  MCP_HELP_TEXT,
  OPEN_HELP_TEXT,
  STATUS_HELP_TEXT,
  parseCallbackPortFlag,
  parseOpenCommandArgs,
  runLoginCommand,
  runMcpCommand,
  runOpenCommand,
  runStatusCommand,
} from './cli-account'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-cli-account-'))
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

describe('cli-account commands and parsers', () => {
  it('parses callback ports and open command arguments', () => {
    expect(parseCallbackPortFlag([])).toBeUndefined()
    expect(parseCallbackPortFlag(['--callback-port', '8787'])).toBe(8787)
    expect(() => parseCallbackPortFlag(['--callback-port', 'abc'])).toThrow(
      /Invalid --callback-port/,
    )

    expect(parseOpenCommandArgs(['ENG-42', '--print-url'])).toMatchObject({
      positionalTask: 'ENG-42',
      printUrl: true,
    })
    expect(parseOpenCommandArgs(['--calendar', '--external'])).toMatchObject({
      view: 'calendar',
      external: true,
    })
    expect(() => parseOpenCommandArgs(['--calendar', '--documents'])).toThrow(
      /Conflicting view flags/,
    )
  })

  it('serves help text for login, status, mcp, and open', async () => {
    const dir = makeTempDir()
    const baseOpts = {
      cwd: dir,
      configDir: join(dir, 'cfg'),
      cacheDir: join(dir, 'cache'),
      env: {},
      platform: 'darwin' as const,
      openBrowser: () => undefined,
    }

    expect((await runLoginCommand(['--help'], baseOpts)).stdout).toBe(LOGIN_HELP_TEXT)
    expect((await runStatusCommand(['--help'], baseOpts)).result.stdout).toBe(STATUS_HELP_TEXT)
    expect(
      (
        await runMcpCommand(['--help'], {
          ...baseOpts,
          input: new PassThrough(),
          output: new PassThrough(),
        })
      ).stdout,
    ).toBe(MCP_HELP_TEXT)
    expect(MCP_HELP_TEXT).toContain('Grok CLI')
    expect((await runOpenCommand(['--help'], baseOpts)).stdout).toBe(OPEN_HELP_TEXT)
  })

  it('prints resolved web app URL with --print-url and reports status JSON offline', async () => {
    const dir = makeTempDir()
    const cwd = join(dir, 'repo')
    const configDir = join(dir, 'cfg')
    const cacheDir = join(dir, 'cache')
    const projectId = '11111111-1111-4111-8111-111111111111'
    const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

    saveCredential(
      {
        kind: 'api_key',
        access_token: 'ss_key_secret_token',
        token_type: 'Bearer',
        server_url: 'https://account.supersonic.test',
        created_at: new Date().toISOString(),
      },
      configDir,
    )
    saveProjectConfig(cwd, { project_id: projectId, board_id: boardId })

    const openRes = await runOpenCommand(['--print-url'], {
      cwd,
      configDir,
      env: {},
      platform: 'darwin',
      stdout: new PassThrough(),
    })
    expect(openRes.exitCode).toBe(0)
    expect(openRes.stdout.trim()).toBe(
      `https://account.supersonic.test/projects/${projectId}/boards/${boardId}`,
    )

    const { result: statusRes } = await runStatusCommand(['--json'], {
      cwd,
      configDir,
      cacheDir,
      env: { SUPERSONIC_NO_AUTO_UPDATE: '1' },
    })
    expect(statusRes.exitCode).toBe(0)
    expect(JSON.parse(statusRes.stdout)).toMatchObject({
      server_url: 'https://account.supersonic.test',
      auth: { signed_in: true },
      project: { project_id: projectId, board_id: boardId },
    })
  })

  it('surfaces configured per-role model and thinking in supersonic status human and --json output', async () => {
    const dir = makeTempDir()
    const cwd = join(dir, 'repo')
    const configDir = join(dir, 'cfg')
    const cacheDir = join(dir, 'cache')
    const projectId = '11111111-1111-4111-8111-111111111111'
    const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

    saveProjectConfig(cwd, {
      project_id: projectId,
      board_id: boardId,
      default_agent: 'claude-code',
      runner: {
        boards: {
          [boardId]: {
            name: 'Engineering',
            enabled: true,
            roles: {
              developer: { enabled: true, model: 'opus', thinking: 'high', max_concurrency: 2 },
              reviewer: { enabled: true, agent: 'codex', thinking: 'xhigh', max_concurrency: 1 },
            },
          },
        },
      },
    })

    const { result: humanRes } = await runStatusCommand([], {
      cwd,
      configDir,
      cacheDir,
      env: { SUPERSONIC_NO_AUTO_UPDATE: '1' },
    })
    expect(humanRes.exitCode).toBe(0)
    expect(humanRes.stdout).toContain('developer (opus · high)')
    expect(humanRes.stdout).toContain('reviewer (xhigh)')

    const { result: jsonRes } = await runStatusCommand(['--json'], {
      cwd,
      configDir,
      cacheDir,
      env: { SUPERSONIC_NO_AUTO_UPDATE: '1' },
    })
    expect(jsonRes.exitCode).toBe(0)
    expect(JSON.parse(jsonRes.stdout)).toMatchObject({
      runner: {
        boards: [
          {
            roles: {
              developer: {
                agent: 'claude-code',
                model: 'opus',
                thinking: 'high',
              },
              reviewer: {
                agent: 'codex',
                model: null,
                thinking: 'xhigh',
              },
            },
          },
        ],
      },
    })
  })

  it('forwards env to detect Grok CLI MCP config under GROK_HOME even when homeDir is explicit', async () => {
    const dir = makeTempDir()
    const cwd = join(dir, 'repo')
    const homeDir = join(dir, 'home')
    const grokHome = join(dir, 'custom-grok-home')
    const configDir = join(dir, 'cfg')
    const cacheDir = join(dir, 'cache')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(grokHome, { recursive: true })
    const grokConfigPath = join(grokHome, 'config.toml')
    writeFileSync(
      grokConfigPath,
      '[mcp_servers.supersonic]\nurl = "https://gosupersonic.sh/mcp"\n',
      'utf8',
    )

    const { result: humanRes } = await runStatusCommand([], {
      cwd,
      homeDir,
      configDir,
      cacheDir,
      env: { SUPERSONIC_NO_AUTO_UPDATE: '1', GROK_HOME: grokHome },
    })
    expect(humanRes.exitCode).toBe(0)
    expect(humanRes.stdout).toContain(`Grok CLI: configured (${grokConfigPath})`)

    const { result: jsonRes } = await runStatusCommand(['--json'], {
      cwd,
      homeDir,
      configDir,
      cacheDir,
      env: { SUPERSONIC_NO_AUTO_UPDATE: '1', GROK_HOME: grokHome },
    })
    expect(jsonRes.exitCode).toBe(0)
    expect(JSON.parse(jsonRes.stdout)).toMatchObject({
      mcp_clients: expect.arrayContaining([
        expect.objectContaining({
          client_id: 'grok',
          configured: true,
          config_path: grokConfigPath,
        }),
      ]),
    })
  })
})
