import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildAgentLaunchSpec,
  detectAllMcpClients,
  detectMcpClientConfig,
  OFFICIAL_MCP_CLIENTS,
  stripJsoncComments,
  toHeadlessLaunchSpec,
} from './agent-clients'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-clients-'))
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

describe('MCP client config detection (audited 5 clients)', () => {
  it('lists the 5 official clients in canonical order', () => {
    expect(OFFICIAL_MCP_CLIENTS).toEqual(['claude-code', 'codex', 'antigravity', 'pi', 'opencode'])
  })

  it('detects existing Supersonic MCP configuration across all 5 client schemas', () => {
    const homeDir = makeTempDir()
    const workspaceDir = makeTempDir()

    // 1. Claude Code (~/.claude.json; "type": "http")
    writeFileSync(
      join(homeDir, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          supersonic: { type: 'http', url: 'https://gosupersonic.sh/mcp' },
        },
      }),
    )

    // 2. Codex (~/.codex/config.toml; [mcp_servers.supersonic])
    mkdirSync(join(homeDir, '.codex'), { recursive: true })
    writeFileSync(
      join(homeDir, '.codex', 'config.toml'),
      `[mcp_servers.supersonic]\nurl = "https://gosupersonic.sh/mcp"\n`,
    )

    // 3. Antigravity (<workspace>/.agents/mcp_config.json; "serverUrl" key)
    mkdirSync(join(workspaceDir, '.agents'), { recursive: true })
    writeFileSync(
      join(workspaceDir, '.agents', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          supersonic: { serverUrl: 'https://gosupersonic.sh/mcp' },
        },
      }),
    )

    // 4. Pi (.pi/mcp.json)
    mkdirSync(join(workspaceDir, '.pi'), { recursive: true })
    writeFileSync(
      join(workspaceDir, '.pi', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          supersonic: { url: 'https://gosupersonic.sh/mcp' },
        },
      }),
    )

    // 5. OpenCode (opencode.jsonc; V2 mcp.servers with "type": "remote")
    writeFileSync(
      join(workspaceDir, 'opencode.jsonc'),
      `{
        // Supersonic remote MCP server
        "mcp": {
          "servers": {
            "supersonic": {
              "type": "remote",
              "url": "https://gosupersonic.sh/mcp",
            },
          },
        },
      }`,
    )

    const results = detectAllMcpClients({ homeDir, workspaceDir })
    expect(results.map((r) => r.clientId)).toEqual([...OFFICIAL_MCP_CLIENTS])
    for (const res of results) {
      expect(res.configured).toBe(true)
      expect(res.configPath).toBeTruthy()
    }
    expect(results[4]?.transport).toBe('remote')
  })

  it('strips line and block comments from JSONC without corrupting URLs inside strings', () => {
    const cleaned = stripJsoncComments(
      '{\n // comment\n "url": "https://gosupersonic.sh/mcp", /* block */\n}\n',
    )
    expect(JSON.parse(cleaned)).toEqual({ url: 'https://gosupersonic.sh/mcp' })
  })

  it('detects global OpenCode config in ~/.config/opencode/opencode.jsonc', () => {
    const homeDir = makeTempDir()
    const workspaceDir = makeTempDir()
    mkdirSync(join(homeDir, '.config', 'opencode'), { recursive: true })
    writeFileSync(
      join(homeDir, '.config', 'opencode', 'opencode.jsonc'),
      `{
        // Global OpenCode MCP config
        "mcp": {
          "servers": {
            "supersonic": { "type": "remote", "url": "https://gosupersonic.sh/mcp" },
          },
        },
      }`,
    )

    const detected = detectMcpClientConfig('opencode', { homeDir, workspaceDir })
    expect(detected.configured).toBe(true)
    expect(detected.configPath).toBe(join(homeDir, '.config', 'opencode', 'opencode.jsonc'))
    expect(detected.transport).toBe('remote')
  })
})

describe('buildAgentLaunchSpec', () => {
  const sampleTask = {
    projectId: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
    boardId: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
    taskId: '21823084-58e0-45d8-b4b7-16453c6e1899',
    taskKey: 'ENG-133',
    taskTitle: 'Build shared CLI',
    role: 'developer',
    runId: '4f5a6b7c-8d9e-4f0a-1b2c-3d4e5f6a7b8c',
    worktreePath: '/tmp/repo/.supersonic/worktrees/ENG-133',
  }

  it('builds verified interactive initial-prompt commands/args/env by default for all 5 clients', () => {
    const homeDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const specFor = (
      agent: (typeof OFFICIAL_MCP_CLIENTS)[number],
      permissions: 'auto' | 'prompt' = 'auto',
    ) =>
      buildAgentLaunchSpec({
        agent,
        task: sampleTask,
        permissions,
        homeDir,
        workspaceDir,
      })

    for (const client of OFFICIAL_MCP_CLIENTS) {
      const spec = specFor(client)
      expect(spec.mode).toBe('interactive')
      expect(spec.permissions).toBe('auto')
      expect(spec.autoWiredBridge).toBe(true)
      expect(spec.env['SUPERSONIC_RUN_ID']).toBe(sampleTask.runId)
      expect(spec.env['SUPERSONIC_MCP_BRIDGE_COMMAND']).toBe(
        `supersonic mcp --run-id ${sampleTask.runId}`,
      )
      expect(spec.env['SUPERSONIC_LEASE_ID']).toBeUndefined()
      expect(spec.prompt).toContain('ENG-133')
      expect(spec.prompt).toContain('`claim`')
      expect(spec.prompt).toContain(sampleTask.taskId)
      expect(spec.prompt).toContain(sampleTask.runId)
      expect(spec.prompt).toContain('task_locked')
      expect(spec.prompt).not.toContain('Bearer')
      expect(spec.args.join(' ')).not.toContain('lease_id=')
    }

    // 1. Claude Code interactive
    const claude = specFor('claude-code')
    expect(claude.command).toBe('claude')
    expect(claude.args[0]).toBe('--dangerously-skip-permissions')
    expect(claude.args[1]).toBe('--mcp-config')
    expect(JSON.parse(claude.args[2] ?? '{}')).toEqual({
      mcpServers: {
        supersonic: {
          command: 'supersonic',
          args: ['mcp', '--run-id', sampleTask.runId],
        },
      },
    })
    expect(claude.args.slice(3)).toEqual([claude.prompt])
    expect(claude.args).not.toContain('--print')

    const claudePrompt = specFor('claude-code', 'prompt')
    expect(claudePrompt.permissions).toBe('prompt')
    expect(claudePrompt.args).not.toContain('--dangerously-skip-permissions')
    expect(claudePrompt.args.at(-1)).toBe(claudePrompt.prompt)

    // 2. Codex interactive
    const codex = specFor('codex')
    expect(codex.command).toBe('codex')
    expect(codex.args).toEqual([
      '--dangerously-bypass-approvals-and-sandbox',
      '-c',
      `projects={${JSON.stringify(sampleTask.worktreePath)}={trust_level="trusted"}}`,
      '-c',
      'mcp_servers.supersonic.command="supersonic"',
      '-c',
      `mcp_servers.supersonic.args=["mcp","--run-id","${sampleTask.runId}"]`,
      codex.prompt,
    ])
    expect(codex.args).not.toContain('exec')
    expect(codex.args).not.toContain('--full-auto')
    expect(codex.args).not.toContain('--sandbox')
    expect(codex.args).not.toContain('--ask-for-approval')

    const codexPrompt = specFor('codex', 'prompt')
    expect(codexPrompt.args).toEqual([
      '--sandbox',
      'workspace-write',
      '--ask-for-approval',
      'on-request',
      '-c',
      'mcp_servers.supersonic.command="supersonic"',
      '-c',
      `mcp_servers.supersonic.args=["mcp","--run-id","${sampleTask.runId}"]`,
      codexPrompt.prompt,
    ])
    expect(codexPrompt.args).not.toContain('--dangerously-bypass-approvals-and-sandbox')

    // 3. Antigravity interactive (--prompt-interactive, session-scoped --settings trust, never --print)
    const agy = specFor('antigravity')
    expect(agy.command).toBe('agy')
    expect(agy.args).toEqual([
      '--dangerously-skip-permissions',
      '--mode',
      'auto',
      '--settings',
      JSON.stringify({ trustedWorkspaces: [sampleTask.worktreePath] }),
      '--prompt-interactive',
      agy.prompt,
    ])
    expect(agy.args).not.toContain('--print')

    const agyPrompt = specFor('antigravity', 'prompt')
    expect(agyPrompt.args).toEqual(['--prompt-interactive', agyPrompt.prompt])
    expect(agyPrompt.args).not.toContain('--settings')

    // 4. Pi interactive (positional after --, no -p)
    const pi = specFor('pi')
    expect(pi.command).toBe('pi')
    expect(pi.args).toEqual(['--approve', '--', pi.prompt])
    expect(pi.args).not.toContain('-p')

    const piPrompt = specFor('pi', 'prompt')
    expect(piPrompt.args).toEqual(['--', piPrompt.prompt])

    // 5. OpenCode interactive (--auto --prompt when auto; --prompt when prompt; no run)
    const opencode = specFor('opencode')
    expect(opencode.command).toBe('opencode')
    expect(opencode.args).toEqual(['--auto', '--prompt', opencode.prompt])
    expect(JSON.parse(opencode.env['OPENCODE_CONFIG_CONTENT'] ?? '{}')).toEqual({
      mcp: {
        servers: {
          supersonic: {
            type: 'local',
            command: ['supersonic', 'mcp', '--run-id', sampleTask.runId],
          },
        },
      },
      permissions: [{ action: '*', resource: '*', effect: 'allow' }],
    })

    const opencodePrompt = specFor('opencode', 'prompt')
    expect(opencodePrompt.command).toBe('opencode')
    expect(opencodePrompt.args).toEqual(['--prompt', opencodePrompt.prompt])
    expect(JSON.parse(opencodePrompt.env['OPENCODE_CONFIG_CONTENT'] ?? '{}')).toEqual({
      mcp: {
        servers: {
          supersonic: {
            type: 'local',
            command: ['supersonic', 'mcp', '--run-id', sampleTask.runId],
          },
        },
      },
    })
  })

  it('builds verified headless one-shot commands/args/env when mode is headless', () => {
    const homeDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const specFor = (
      agent: (typeof OFFICIAL_MCP_CLIENTS)[number],
      permissions: 'auto' | 'prompt' = 'auto',
    ) =>
      buildAgentLaunchSpec({
        agent,
        task: sampleTask,
        mode: 'headless',
        permissions,
        homeDir,
        workspaceDir,
      })

    // 1. Claude Code headless
    const claude = specFor('claude-code')
    expect(claude.mode).toBe('headless')
    expect(claude.command).toBe('claude')
    expect(claude.args[0]).toBe('--dangerously-skip-permissions')
    expect(claude.args[1]).toBe('--mcp-config')
    expect(claude.args.slice(3)).toEqual(['--print', claude.prompt])

    const claudePrompt = specFor('claude-code', 'prompt')
    expect(claudePrompt.args).not.toContain('--dangerously-skip-permissions')
    expect(claudePrompt.args.slice(2)).toEqual(['--print', claudePrompt.prompt])

    // 2. Codex headless
    const codex = specFor('codex')
    expect(codex.command).toBe('codex')
    expect(codex.args).toEqual([
      'exec',
      '--dangerously-bypass-approvals-and-sandbox',
      '-c',
      'mcp_servers.supersonic.command="supersonic"',
      '-c',
      `mcp_servers.supersonic.args=["mcp","--run-id","${sampleTask.runId}"]`,
      codex.prompt,
    ])
    expect(codex.args).not.toContain('--full-auto')
    expect(codex.args).not.toContain('--sandbox')
    expect(codex.args).not.toContain('--ask-for-approval')

    const codexPrompt = specFor('codex', 'prompt')
    expect(codexPrompt.args).toEqual([
      'exec',
      '--sandbox',
      'workspace-write',
      '-c',
      'mcp_servers.supersonic.command="supersonic"',
      '-c',
      `mcp_servers.supersonic.args=["mcp","--run-id","${sampleTask.runId}"]`,
      codexPrompt.prompt,
    ])
    expect(codexPrompt.args).not.toContain('--dangerously-bypass-approvals-and-sandbox')
    expect(codexPrompt.args).not.toContain('--ask-for-approval')

    // 3. Antigravity headless
    const agy = specFor('antigravity')
    expect(agy.command).toBe('agy')
    expect(agy.args).toEqual([
      '--dangerously-skip-permissions',
      '--mode',
      'auto',
      '--print',
      agy.prompt,
    ])
    expect(agy.args).not.toContain('run')
    expect(agy.args).not.toContain('--mcp-config')

    const agyPrompt = specFor('antigravity', 'prompt')
    expect(agyPrompt.args).toEqual(['--print', agyPrompt.prompt])

    // 4. Pi headless
    const pi = specFor('pi')
    expect(pi.command).toBe('pi')
    expect(pi.args).toEqual(['--approve', '-p', '--', pi.prompt])
    expect(pi.args).not.toContain('--mcp-config')

    const piPrompt = specFor('pi', 'prompt')
    expect(piPrompt.args).toEqual(['-p', '--', piPrompt.prompt])

    // 5. OpenCode headless
    const opencode = specFor('opencode')
    expect(opencode.command).toBe('opencode')
    expect(opencode.args).toEqual(['run', '--auto', opencode.prompt])
    expect(JSON.parse(opencode.env['OPENCODE_CONFIG_CONTENT'] ?? '{}')).toEqual({
      mcp: {
        servers: {
          supersonic: {
            type: 'local',
            command: ['supersonic', 'mcp', '--run-id', sampleTask.runId],
          },
        },
      },
      permissions: [{ action: '*', resource: '*', effect: 'allow' }],
    })

    const opencodePrompt = specFor('opencode', 'prompt')
    expect(opencodePrompt.command).toBe('opencode')
    expect(opencodePrompt.args).toEqual(['run', opencodePrompt.prompt])
    expect(JSON.parse(opencodePrompt.env['OPENCODE_CONFIG_CONTENT'] ?? '{}')).toEqual({
      mcp: {
        servers: {
          supersonic: {
            type: 'local',
            command: ['supersonic', 'mcp', '--run-id', sampleTask.runId],
          },
        },
      },
    })
  })

  it('skips stdio bridge auto-wiring across all 5 clients when native Supersonic MCP config is detected', () => {
    const homeDir = makeTempDir()
    const workspaceDir = makeTempDir()

    writeFileSync(
      join(workspaceDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: { supersonic: { type: 'http', url: 'https://gosupersonic.sh/mcp' } },
      }),
    )
    mkdirSync(join(workspaceDir, '.codex'), { recursive: true })
    writeFileSync(
      join(workspaceDir, '.codex', 'config.toml'),
      `[mcp_servers.supersonic]\nurl = "https://gosupersonic.sh/mcp"\n`,
    )
    mkdirSync(join(workspaceDir, '.agents'), { recursive: true })
    writeFileSync(
      join(workspaceDir, '.agents', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: { supersonic: { serverUrl: 'https://gosupersonic.sh/mcp' } },
      }),
    )
    mkdirSync(join(workspaceDir, '.pi'), { recursive: true })
    writeFileSync(
      join(workspaceDir, '.pi', 'mcp.json'),
      JSON.stringify({
        mcpServers: { supersonic: { url: 'https://gosupersonic.sh/mcp' } },
      }),
    )
    writeFileSync(
      join(workspaceDir, 'opencode.json'),
      JSON.stringify({
        mcp: { servers: { supersonic: { type: 'remote', url: 'https://gosupersonic.sh/mcp' } } },
      }),
    )

    for (const client of OFFICIAL_MCP_CLIENTS) {
      expect(detectMcpClientConfig(client, { homeDir, workspaceDir }).configured).toBe(true)
      const autoSpec = buildAgentLaunchSpec({
        agent: client,
        permissions: 'auto',
        task: sampleTask,
        homeDir,
        workspaceDir,
      })
      expect(autoSpec.autoWiredBridge).toBe(false)
      expect(autoSpec.env['SUPERSONIC_MCP_BRIDGE_COMMAND']).toBeUndefined()
      expect(autoSpec.args).not.toContain('--mcp-config')
      expect(autoSpec.args.some((arg) => arg.startsWith('mcp_servers.supersonic'))).toBe(false)
      if (client === 'codex') {
        expect(autoSpec.args).toContain('-c')
        expect(autoSpec.args).toContain(
          `projects={${JSON.stringify(sampleTask.worktreePath)}={trust_level="trusted"}}`,
        )
      } else {
        expect(autoSpec.args).not.toContain('-c')
      }
      if (client === 'opencode') {
        expect(JSON.parse(autoSpec.env['OPENCODE_CONFIG_CONTENT'] ?? '{}')).toEqual({
          permissions: [{ action: '*', resource: '*', effect: 'allow' }],
        })
      } else {
        expect(autoSpec.env['OPENCODE_CONFIG_CONTENT']).toBeUndefined()
      }

      const promptSpec = buildAgentLaunchSpec({
        agent: client,
        permissions: 'prompt',
        task: sampleTask,
        homeDir,
        workspaceDir,
      })
      expect(promptSpec.autoWiredBridge).toBe(false)
      expect(promptSpec.env['SUPERSONIC_MCP_BRIDGE_COMMAND']).toBeUndefined()
      expect(promptSpec.args).not.toContain('--mcp-config')
      expect(promptSpec.args).not.toContain('-c')
      expect(promptSpec.env['OPENCODE_CONFIG_CONTENT']).toBeUndefined()
    }
  })

  it('expands custom command templates and rejects unknown agents', () => {
    const workspaceDir = makeTempDir()
    const spec = buildAgentLaunchSpec({
      agent: 'custom-bot',
      task: sampleTask,
      workspaceDir,
      customTemplates: {
        'custom-bot': {
          command: 'my-agent',
          args: ['--task', '{{task_key}}', '--run', '{{run_id}}', '--bridge', '{{mcp_bridge_cmd}}'],
        },
      },
    })

    expect(spec.command).toBe('my-agent')
    expect(spec.args).toContain('ENG-133')
    expect(spec.args).toContain('supersonic mcp --run-id 4f5a6b7c-8d9e-4f0a-1b2c-3d4e5f6a7b8c')

    expect(() =>
      buildAgentLaunchSpec({ agent: 'missing-bot', task: sampleTask, workspaceDir }),
    ).toThrow(/Unknown agent preset/)
  })

  it('converts interactive launch specs to exact headless one-shot specs for all 5 official clients', () => {
    const homeDir = makeTempDir()
    const workspaceDir = makeTempDir()

    for (const client of OFFICIAL_MCP_CLIENTS) {
      for (const permissions of ['auto', 'prompt'] as const) {
        const interactiveSpec = buildAgentLaunchSpec({
          agent: client,
          mode: 'interactive',
          permissions,
          task: sampleTask,
          homeDir,
          workspaceDir,
        })
        const expectedHeadless = buildAgentLaunchSpec({
          agent: client,
          mode: 'headless',
          permissions,
          task: sampleTask,
          homeDir,
          workspaceDir,
        })
        expect(toHeadlessLaunchSpec(interactiveSpec)).toEqual(expectedHeadless)
      }
    }
  })

  it('passes valid session-scoped worktree trust args for agy and codex with dots and spaces in paths (auto only)', () => {
    const homeDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const trickyWorktree = '/Users/alice/My Projects/repo.v2/.supersonic/worktrees/ENG-261'
    const trickyTask = { ...sampleTask, worktreePath: trickyWorktree }

    // Antigravity: interactive + auto passes inline --settings JSON; prompt & headless omit it
    const agyAuto = buildAgentLaunchSpec({
      agent: 'antigravity',
      mode: 'interactive',
      permissions: 'auto',
      task: trickyTask,
      homeDir,
      workspaceDir,
    })
    const settingsIdx = agyAuto.args.indexOf('--settings')
    expect(settingsIdx).toBeGreaterThanOrEqual(0)
    expect(JSON.parse(agyAuto.args[settingsIdx + 1] ?? '{}')).toEqual({
      trustedWorkspaces: [trickyWorktree],
    })

    const agyPrompt = buildAgentLaunchSpec({
      agent: 'antigravity',
      mode: 'interactive',
      permissions: 'prompt',
      task: trickyTask,
      homeDir,
      workspaceDir,
    })
    expect(agyPrompt.args).not.toContain('--settings')

    const agyHeadless = buildAgentLaunchSpec({
      agent: 'antigravity',
      mode: 'headless',
      permissions: 'auto',
      task: trickyTask,
      homeDir,
      workspaceDir,
    })
    expect(agyHeadless.args).not.toContain('--settings')

    // Codex: interactive + auto passes valid inline TOML -c projects={...}; prompt & headless omit it
    const codexAuto = buildAgentLaunchSpec({
      agent: 'codex',
      mode: 'interactive',
      permissions: 'auto',
      task: trickyTask,
      homeDir,
      workspaceDir,
    })
    const trustArg = codexAuto.args.find((a) => a.startsWith('projects='))
    expect(trustArg).toBeDefined()
    expect(parseToml(trustArg!)).toEqual({
      projects: {
        [trickyWorktree]: { trust_level: 'trusted' },
      },
    })

    const codexPrompt = buildAgentLaunchSpec({
      agent: 'codex',
      mode: 'interactive',
      permissions: 'prompt',
      task: trickyTask,
      homeDir,
      workspaceDir,
    })
    expect(codexPrompt.args.some((a) => a.startsWith('projects='))).toBe(false)

    const codexHeadless = buildAgentLaunchSpec({
      agent: 'codex',
      mode: 'headless',
      permissions: 'auto',
      task: trickyTask,
      homeDir,
      workspaceDir,
    })
    expect(codexHeadless.args.some((a) => a.startsWith('projects='))).toBe(false)
  })
})
