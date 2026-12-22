import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PROJECT_CONFIG_FILENAME, saveProjectConfig } from '@supersonic/core'
import { OFFICIAL_SKILLS_REPO, runAgentSetupCommand } from './agent-setup'
import { runCli } from './cli'

const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const BOARD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const tempDirs: string[] = []

function makeWorkspace(): { cwd: string; homeDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'supersonic-agent-setup-'))
  tempDirs.push(root)
  const cwd = join(root, 'repo')
  const homeDir = join(root, 'home')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  return { cwd, homeDir }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('supersonic agent setup', () => {
  it('previews all 5 official clients in --dry-run mode without writing files or running commands', async () => {
    const { cwd, homeDir } = makeWorkspace()
    const executed: string[][] = []

    const res = await runAgentSetupCommand({
      args: ['--dry-run', '--json', '--project', PROJECT_ID, '--board', BOARD_ID],
      cwd,
      homeDir,
      isBinaryInstalled: () => true,
      runCommand: async (bin, args) => {
        executed.push([bin, ...args])
        return { ok: true, exitCode: 0, stdout: '', stderr: '' }
      },
    })

    expect(res.exitCode).toBe(0)
    expect(executed).toEqual([])

    expect(JSON.parse(res.stdout)).toMatchObject({
      dry_run: true,
      mcp_endpoint: 'https://gosupersonic.sh/mcp',
      clients: [
        { clientId: 'claude-code', mode: 'remote-mcp' },
        { clientId: 'codex', mode: 'remote-mcp' },
        { clientId: 'antigravity', mode: 'remote-mcp' },
        { clientId: 'pi', mode: 'cli-only' },
        { clientId: 'opencode', mode: 'remote-mcp' },
      ],
      skills: { status: 'dry-run', repo: OFFICIAL_SKILLS_REPO },
      project_config: { status: 'dry-run' },
    })

    // No files written on disk
    expect(existsSync(join(cwd, '.mcp.json'))).toBe(false)
    expect(existsSync(join(cwd, '.codex', 'config.toml'))).toBe(false)
    expect(existsSync(join(cwd, '.agents', 'mcp_config.json'))).toBe(false)
    expect(existsSync(join(cwd, 'opencode.json'))).toBe(false)
    expect(existsSync(join(cwd, PROJECT_CONFIG_FILENAME))).toBe(false)
  })

  it('writes Remote Streamable HTTP MCP configs for claude-code, codex, antigravity, opencode, CLI+Skills for pi, installs skills, and writes .supersonic/config.json', async () => {
    const { cwd, homeDir } = makeWorkspace()
    // Seed existing Codex TOML and Claude JSON to verify non-destructive merging
    mkdirSync(join(cwd, '.codex'), { recursive: true })
    writeFileSync(join(cwd, '.codex', 'config.toml'), 'model = "gpt-5.4"\n', 'utf8')
    writeFileSync(
      join(cwd, '.mcp.json'),
      JSON.stringify({ mcpServers: { other: { type: 'http', url: 'https://example.com/mcp' } } }),
      'utf8',
    )

    const executed: string[][] = []
    const res = await runCli(
      ['agent', 'setup', '--project', PROJECT_ID, '--board', BOARD_ID, '--json'],
      {
        cwd,
        homeDir,
        isBinaryInstalled: () => true,
        setupRunCommand: async (bin, args) => {
          executed.push([bin, ...args])
          return { ok: true, exitCode: 0, stdout: 'installed', stderr: '' }
        },
      },
    )

    expect(res.exitCode).toBe(0)
    expect(executed).toEqual([['npx', 'skills', 'add', OFFICIAL_SKILLS_REPO, '-y']])

    // Verify Claude Code .mcp.json preserved existing server and added supersonic
    expect(JSON.parse(readFileSync(join(cwd, '.mcp.json'), 'utf8'))).toMatchObject({
      mcpServers: {
        other: { type: 'http', url: 'https://example.com/mcp' },
        supersonic: { type: 'http', url: 'https://gosupersonic.sh/mcp' },
      },
    })

    // Verify Codex TOML preserved model and added [mcp_servers.supersonic]
    const codexToml = readFileSync(join(cwd, '.codex', 'config.toml'), 'utf8')
    expect(codexToml).toContain('model = "gpt-5.4"')
    expect(codexToml).toContain('url = "https://gosupersonic.sh/mcp"')

    // Verify Antigravity mcp_config.json
    expect(JSON.parse(readFileSync(join(cwd, '.agents', 'mcp_config.json'), 'utf8'))).toMatchObject(
      {
        mcpServers: {
          supersonic: { serverUrl: 'https://gosupersonic.sh/mcp' },
        },
      },
    )

    // Verify OpenCode opencode.json
    expect(JSON.parse(readFileSync(join(cwd, 'opencode.json'), 'utf8'))).toMatchObject({
      mcp: {
        supersonic: {
          type: 'remote',
          url: 'https://gosupersonic.sh/mcp',
          enabled: true,
        },
      },
    })

    // Verify .supersonic/config.json and .supersonic/.gitignore
    expect(JSON.parse(readFileSync(join(cwd, PROJECT_CONFIG_FILENAME), 'utf8'))).toEqual({
      project_id: PROJECT_ID,
      board_id: BOARD_ID,
    })
    expect(readFileSync(join(cwd, '.supersonic', '.gitignore'), 'utf8')).toBe(
      'config.local.json\nruns/\nworktrees/\n',
    )
  })

  it('supports --cli-only opt-in for opencode and claude-code without writing MCP config', async () => {
    const { cwd, homeDir } = makeWorkspace()
    saveProjectConfig(cwd, { project_id: PROJECT_ID, board_id: BOARD_ID })

    const res = await runAgentSetupCommand({
      args: ['opencode', '--cli-only', '--skip-skills', '--json'],
      cwd,
      homeDir,
      isBinaryInstalled: (bin) => bin === 'opencode',
    })

    expect(res.exitCode).toBe(0)
    expect(JSON.parse(res.stdout)).toMatchObject({
      clients: [
        {
          clientId: 'opencode',
          mode: 'cli-only',
          action: 'cli-only',
        },
      ],
      project_config: { status: 'valid' },
    })
    expect(existsSync(join(cwd, 'opencode.json'))).toBe(false)
  })

  it('rejects --cli-only on unsupported clients and rejects unknown client names', async () => {
    const { cwd, homeDir } = makeWorkspace()

    const badCliOnly = await runAgentSetupCommand({
      args: ['codex', '--cli-only', '--json'],
      cwd,
      homeDir,
    })
    expect(badCliOnly.exitCode).toBe(1)
    expect(JSON.parse(badCliOnly.stderr)).toMatchObject({
      error: { code: 'cli_only_unsupported' },
    })

    const unknownClient = await runAgentSetupCommand({
      args: ['unknown-agent', '--json'],
      cwd,
      homeDir,
    })
    expect(unknownClient.exitCode).toBe(1)
    expect(JSON.parse(unknownClient.stderr)).toMatchObject({
      error: { code: 'unknown_client' },
    })
  })

  it('updates board_id via --board without --project when .supersonic/config.json already exists', async () => {
    const { cwd, homeDir } = makeWorkspace()
    const NEXT_BOARD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    saveProjectConfig(cwd, { project_id: PROJECT_ID, board_id: BOARD_ID })

    const dryRes = await runAgentSetupCommand({
      args: ['pi', '--board', NEXT_BOARD_ID, '--skip-skills', '--dry-run', '--json'],
      cwd,
      homeDir,
    })
    expect(dryRes.exitCode).toBe(0)
    expect(JSON.parse(dryRes.stdout)).toMatchObject({
      project_config: {
        status: 'dry-run',
        config: { project_id: PROJECT_ID, board_id: NEXT_BOARD_ID },
      },
    })
    expect(JSON.parse(readFileSync(join(cwd, PROJECT_CONFIG_FILENAME), 'utf8'))).toEqual({
      project_id: PROJECT_ID,
      board_id: BOARD_ID,
    })

    const writeRes = await runAgentSetupCommand({
      args: ['pi', '--board', NEXT_BOARD_ID, '--skip-skills', '--json'],
      cwd,
      homeDir,
    })
    expect(writeRes.exitCode).toBe(0)
    expect(JSON.parse(writeRes.stdout)).toMatchObject({
      project_config: {
        status: 'updated',
        config: { project_id: PROJECT_ID, board_id: NEXT_BOARD_ID },
      },
    })
    expect(JSON.parse(readFileSync(join(cwd, PROJECT_CONFIG_FILENAME), 'utf8'))).toEqual({
      project_id: PROJECT_ID,
      board_id: NEXT_BOARD_ID,
    })
  })
})
