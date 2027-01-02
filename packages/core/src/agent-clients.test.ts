import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildAgentLaunchSpec,
  buildAgentResumeSpec,
  buildTaskLaunchPrompt,
  buildTaskTakeoverPrompt,
  deriveDeterministicSessionId,
  detectAllMcpClients,
  detectMcpClientConfig,
  OFFICIAL_AGENT_PRESETS,
  OFFICIAL_MCP_CLIENTS,
  OPENCODE_ALLOW_ALL_PERMISSION_JSON,
  stripJsoncComments,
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

describe('MCP client config detection (audited 6 clients)', () => {
  it('lists the 6 official clients in canonical order', () => {
    expect(OFFICIAL_MCP_CLIENTS).toEqual([
      'claude-code',
      'codex',
      'antigravity',
      'pi',
      'opencode',
      'grok',
    ])
    expect(Object.keys(OFFICIAL_AGENT_PRESETS)).toEqual([...OFFICIAL_MCP_CLIENTS])
  })

  it('detects existing Supersonic MCP configuration across all 6 client schemas', () => {
    const homeDir = makeTempDir()
    const workspaceDir = makeTempDir()

    writeFileSync(
      join(homeDir, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          supersonic: { type: 'http', url: 'https://gosupersonic.sh/mcp' },
        },
      }),
    )

    mkdirSync(join(homeDir, '.codex'), { recursive: true })
    writeFileSync(
      join(homeDir, '.codex', 'config.toml'),
      `[mcp_servers.supersonic]\nurl = "https://gosupersonic.sh/mcp"\n`,
    )

    mkdirSync(join(workspaceDir, '.agents'), { recursive: true })
    writeFileSync(
      join(workspaceDir, '.agents', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          supersonic: { serverUrl: 'https://gosupersonic.sh/mcp' },
        },
      }),
    )

    mkdirSync(join(workspaceDir, '.pi'), { recursive: true })
    writeFileSync(
      join(workspaceDir, '.pi', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          supersonic: { url: 'https://gosupersonic.sh/mcp' },
        },
      }),
    )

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

    mkdirSync(join(homeDir, '.grok'), { recursive: true })
    writeFileSync(
      join(homeDir, '.grok', 'config.toml'),
      `[mcp_servers.supersonic]\nurl = "https://gosupersonic.sh/mcp"\n`,
    )

    const results = detectAllMcpClients({ homeDir, workspaceDir })
    expect(results.map((r) => r.clientId)).toEqual([...OFFICIAL_MCP_CLIENTS])
    for (const res of results) {
      expect(res.configured).toBe(true)
      expect(res.configPath).toBeTruthy()
    }
    expect(results[4]?.transport).toBe('remote')
    expect(results[5]?.transport).toBe('http')
  })

  it('detects Grok CLI config strictly from ./.grok/config.toml and ${GROK_HOME:-~/.grok}/config.toml with project priority', () => {
    const homeDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const customGrokHome = makeTempDir()

    // Claude .mcp.json alone must NOT falsely mark Grok CLI as configured
    writeFileSync(
      join(workspaceDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          supersonic: { type: 'http', url: 'https://gosupersonic.sh/mcp' },
        },
      }),
    )
    expect(detectMcpClientConfig('grok', { homeDir, workspaceDir }).configured).toBe(false)

    // Custom GROK_HOME/config.toml with stdio transport
    writeFileSync(
      join(customGrokHome, 'config.toml'),
      `[mcp_servers.supersonic]\ncommand = "supersonic"\nargs = ["mcp"]\n`,
    )
    const fromEnv = detectMcpClientConfig('grok', {
      homeDir,
      workspaceDir,
      env: { GROK_HOME: customGrokHome },
    })
    expect(fromEnv).toMatchObject({
      clientId: 'grok',
      displayName: 'Grok CLI',
      configured: true,
      configPath: join(customGrokHome, 'config.toml'),
      transport: 'stdio',
    })

    // Project ./.grok/config.toml overrides user/GROK_HOME config
    mkdirSync(join(workspaceDir, '.grok'), { recursive: true })
    writeFileSync(
      join(workspaceDir, '.grok', 'config.toml'),
      `[mcp_servers.supersonic]\nurl = "https://gosupersonic.sh/mcp"\n`,
    )
    const fromProject = detectMcpClientConfig('grok', {
      homeDir,
      workspaceDir,
      env: { GROK_HOME: customGrokHome },
    })
    expect(fromProject).toMatchObject({
      clientId: 'grok',
      configured: true,
      configPath: join(workspaceDir, '.grok', 'config.toml'),
      transport: 'http',
    })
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

describe('declarative agent presets (buildAgentLaunchSpec & buildAgentResumeSpec)', () => {
  const sampleTask = {
    projectId: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
    boardId: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
    taskId: '21823084-58e0-45d8-b4b7-16453c6e1899',
    taskKey: 'ENG-262',
    taskTitle: 'Headless-first runner',
    role: 'developer',
    runId: '4f5a6b7c-8d9e-4f0a-1b2c-3d4e5f6a7b8c',
    worktreePath: '/tmp/repo/.supersonic/worktrees/ENG-262',
  }

  it('builds declarative headless run presets for all 5 official clients in auto and prompt modes with zero trust or stdio bridge flags', () => {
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
      expect(spec.permissions).toBe('auto')
      expect(spec.mcpConfigured).toBe(false)
      expect(spec.mcpSetupHint).toContain(`supersonic agent setup ${client}`)
      expect(spec.env['SUPERSONIC_RUN_ID']).toBe(sampleTask.runId)
      expect(spec.env['SUPERSONIC_MCP_BRIDGE_COMMAND']).toBeUndefined()
      expect(spec.env['SUPERSONIC_LEASE_ID']).toBeUndefined()
      expect(spec.args).not.toContain('--mcp-config')
      expect(spec.args).not.toContain('--settings')
      expect(spec.args.join(' ')).not.toContain('trustedWorkspaces')
      expect(spec.args.join(' ')).not.toContain('trust_level')
      expect(spec.prompt).toContain('ENG-262')
      expect(spec.prompt).toContain('`claim`')
      expect(spec.prompt).toContain('task_locked')
    }

    // 1. Claude Code (supports deterministic --session-id <uuid> on creation + stream-json NDJSON)
    const claudeAuto = specFor('claude-code', 'auto')
    const expectedClaudeSessionId = deriveDeterministicSessionId('claude-code', sampleTask.runId)!
    expect(claudeAuto.command).toBe('claude')
    expect(claudeAuto.sessionId).toBe(expectedClaudeSessionId)
    expect(claudeAuto.args).toEqual([
      '--dangerously-skip-permissions',
      '--session-id',
      expectedClaudeSessionId,
      '--output-format',
      'stream-json',
      '--verbose',
      '--print',
      claudeAuto.prompt,
    ])
    const claudePrompt = specFor('claude-code', 'prompt')
    expect(claudePrompt.sessionId).toBe(expectedClaudeSessionId)
    expect(claudePrompt.args).toEqual([
      '--session-id',
      expectedClaudeSessionId,
      '--output-format',
      'stream-json',
      '--verbose',
      '--print',
      claudePrompt.prompt,
    ])

    // 2. Codex (exec --json detached NDJSON; thread_id captured from stream)
    const codexAuto = specFor('codex', 'auto')
    expect(codexAuto.command).toBe('codex')
    expect(codexAuto.sessionId).toBeUndefined()
    expect(codexAuto.args).toEqual([
      'exec',
      '--json',
      '--dangerously-bypass-approvals-and-sandbox',
      codexAuto.prompt,
    ])
    const codexPrompt = specFor('codex', 'prompt')
    expect(codexPrompt.args).toEqual([
      'exec',
      '--json',
      '--sandbox',
      'workspace-write',
      codexPrompt.prompt,
    ])

    // 3. Antigravity (--output-format stream-json --print detached NDJSON; conversation_id captured from stream)
    const agyAuto = specFor('antigravity', 'auto')
    expect(agyAuto.command).toBe('agy')
    expect(agyAuto.sessionId).toBeUndefined()
    expect(agyAuto.args).toEqual([
      '--dangerously-skip-permissions',
      '--mode',
      'auto',
      '--output-format',
      'stream-json',
      '--print',
      agyAuto.prompt,
    ])
    const agyPrompt = specFor('antigravity', 'prompt')
    expect(agyPrompt.args).toEqual(['--output-format', 'stream-json', '--print', agyPrompt.prompt])

    // 4. Pi (supports deterministic --session-id <id> + --mode json -p detached NDJSON)
    const piAuto = specFor('pi', 'auto')
    const expectedPiSessionId = deriveDeterministicSessionId('pi', sampleTask.runId)!
    expect(piAuto.command).toBe('pi')
    expect(piAuto.sessionId).toBe(expectedPiSessionId)
    expect(piAuto.args).toEqual([
      '--approve',
      '--session-id',
      expectedPiSessionId,
      '--mode',
      'json',
      '-p',
      '--',
      piAuto.prompt,
    ])
    const piPrompt = specFor('pi', 'prompt')
    expect(piPrompt.sessionId).toBe(expectedPiSessionId)
    expect(piPrompt.args).toEqual([
      '--session-id',
      expectedPiSessionId,
      '--mode',
      'json',
      '-p',
      '--',
      piPrompt.prompt,
    ])

    // 5. OpenCode (run --format json detached NDJSON; sessionID captured from stream)
    const opencodeAuto = specFor('opencode', 'auto')
    expect(opencodeAuto.command).toBe('opencode')
    expect(opencodeAuto.sessionId).toBeUndefined()
    expect(opencodeAuto.args).toEqual(['run', '--format', 'json', opencodeAuto.prompt])
    expect(opencodeAuto.env['OPENCODE_PERMISSION']).toBe(OPENCODE_ALLOW_ALL_PERMISSION_JSON)
    expect(opencodeAuto.env['OPENCODE_CONFIG_CONTENT']).toBeUndefined()
    const opencodePrompt = specFor('opencode', 'prompt')
    expect(opencodePrompt.args).toEqual(['run', '--format', 'json', opencodePrompt.prompt])
    expect(opencodePrompt.env['OPENCODE_PERMISSION']).toBeUndefined()

    // 6. Grok CLI (supports deterministic --session-id <uuid> + --output-format stream-json -p detached NDJSON)
    const grokAuto = specFor('grok', 'auto')
    const expectedGrokSessionId = deriveDeterministicSessionId('grok', sampleTask.runId)!
    expect(grokAuto.command).toBe('grok')
    expect(grokAuto.sessionId).toBe(expectedGrokSessionId)
    expect(grokAuto.args).toEqual([
      '--always-approve',
      '--session-id',
      expectedGrokSessionId,
      '--output-format',
      'stream-json',
      '-p',
      grokAuto.prompt,
    ])
    const grokPrompt = specFor('grok', 'prompt')
    expect(grokPrompt.sessionId).toBe(expectedGrokSessionId)
    expect(grokPrompt.args).toEqual([
      '--session-id',
      expectedGrokSessionId,
      '--output-format',
      'stream-json',
      '-p',
      grokPrompt.prompt,
    ])
  })

  it('omits mcpSetupHint when Supersonic MCP config is already detected', () => {
    const homeDir = makeTempDir()
    const workspaceDir = makeTempDir()
    writeFileSync(
      join(homeDir, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          supersonic: { type: 'http', url: 'https://gosupersonic.sh/mcp' },
        },
      }),
    )

    const spec = buildAgentLaunchSpec({
      agent: 'claude-code',
      task: sampleTask,
      homeDir,
      workspaceDir,
    })
    expect(spec.mcpConfigured).toBe(true)
    expect(spec.detectedConfigPath).toBe(join(homeDir, '.claude.json'))
    expect(spec.mcpSetupHint).toBeUndefined()
  })

  it('builds declarative interactive resume presets for all 5 official clients (auto vs prompt)', () => {
    const resumeFor = (
      agent: (typeof OFFICIAL_MCP_CLIENTS)[number],
      permissions: 'auto' | 'prompt' = 'auto',
    ) =>
      buildAgentResumeSpec({
        agent,
        worktreePath: sampleTask.worktreePath,
        permissions,
        taskContext: {
          projectId: sampleTask.projectId,
          boardId: sampleTask.boardId,
          taskId: sampleTask.taskId,
          taskKey: sampleTask.taskKey,
          runId: sampleTask.runId,
          role: sampleTask.role,
        },
      })

    // 1. Claude Code
    expect(resumeFor('claude-code', 'auto')).toMatchObject({
      command: 'claude',
      args: ['--dangerously-skip-permissions', '--continue'],
      cwd: sampleTask.worktreePath,
      fallbackToShell: false,
    })
    expect(resumeFor('claude-code', 'prompt')).toMatchObject({
      command: 'claude',
      args: ['--continue'],
      fallbackToShell: false,
    })

    // 2. Codex
    expect(resumeFor('codex', 'auto')).toMatchObject({
      command: 'codex',
      args: ['resume', '--last'],
      fallbackToShell: false,
    })
    expect(resumeFor('codex', 'prompt')).toMatchObject({
      command: 'codex',
      args: ['resume', '--last'],
      fallbackToShell: false,
    })

    // 3. Antigravity
    expect(resumeFor('antigravity', 'auto')).toMatchObject({
      command: 'agy',
      args: ['--dangerously-skip-permissions', '--mode', 'auto', '--continue'],
      fallbackToShell: false,
    })
    expect(resumeFor('antigravity', 'prompt')).toMatchObject({
      command: 'agy',
      args: ['--continue'],
      fallbackToShell: false,
    })

    // 4. Pi
    expect(resumeFor('pi', 'auto')).toMatchObject({
      command: 'pi',
      args: ['--approve', '--continue'],
      fallbackToShell: false,
    })
    expect(resumeFor('pi', 'prompt')).toMatchObject({
      command: 'pi',
      args: ['--continue'],
      fallbackToShell: false,
    })

    // 5. OpenCode
    const ocAuto = resumeFor('opencode', 'auto')
    expect(ocAuto).toMatchObject({
      command: 'opencode',
      args: ['--continue'],
      fallbackToShell: false,
    })
    expect(ocAuto.env['OPENCODE_PERMISSION']).toBe(OPENCODE_ALLOW_ALL_PERMISSION_JSON)
    const ocPrompt = resumeFor('opencode', 'prompt')
    expect(ocPrompt).toMatchObject({
      command: 'opencode',
      args: ['--continue'],
      fallbackToShell: false,
    })
    expect(ocPrompt.env['OPENCODE_PERMISSION']).toBeUndefined()

    // 6. Grok CLI
    expect(resumeFor('grok', 'auto')).toMatchObject({
      command: 'grok',
      args: ['--always-approve', '--continue'],
      fallbackToShell: false,
    })
    expect(resumeFor('grok', 'prompt')).toMatchObject({
      command: 'grok',
      args: ['--continue'],
      fallbackToShell: false,
    })
  })

  it('supports custom_templates with optional resume argv override and $SHELL fallback', () => {
    const workspaceDir = makeTempDir()
    const customTemplates = {
      'my-agent': {
        command: 'my-agent-bin',
        args: ['run', '--task', '{{task_key}}', '--prompt', '{{prompt}}'],
        resume: ['my-agent-bin', 'chat', '--dir', '{{cwd}}'],
        env: { CUSTOM_FLAG: '1' },
      },
      'run-only-agent': {
        command: 'run-only-bin',
        args: ['--prompt', '{{prompt}}'],
      },
    }

    const launch = buildAgentLaunchSpec({
      agent: 'my-agent',
      task: sampleTask,
      workspaceDir,
      customTemplates,
    })
    expect(launch.command).toBe('my-agent-bin')
    expect(launch.args).toEqual(['run', '--task', 'ENG-262', '--prompt', launch.prompt])
    expect(launch.env['CUSTOM_FLAG']).toBe('1')

    const resumeWithOverride = buildAgentResumeSpec({
      agent: 'my-agent',
      worktreePath: sampleTask.worktreePath,
      customTemplates,
      env: { SHELL: '/bin/zsh' },
    })
    expect(resumeWithOverride).toMatchObject({
      command: 'my-agent-bin',
      args: ['chat', '--dir', sampleTask.worktreePath],
      cwd: sampleTask.worktreePath,
      fallbackToShell: false,
    })
    expect(resumeWithOverride.env['CUSTOM_FLAG']).toBe('1')

    const resumeFallback = buildAgentResumeSpec({
      agent: 'run-only-agent',
      worktreePath: sampleTask.worktreePath,
      customTemplates,
      env: { SHELL: '/bin/zsh' },
      platform: 'darwin',
    })
    expect(resumeFallback).toMatchObject({
      command: '/bin/zsh',
      args: [],
      cwd: sampleTask.worktreePath,
      fallbackToShell: true,
    })

    expect(() =>
      buildAgentLaunchSpec({
        agent: 'unknown-agent',
        task: sampleTask,
        workspaceDir,
      }),
    ).toThrow(/Unknown agent preset/)
  })

  it('emits verified --model flags alongside deterministic --session-id on all 6 official presets when model is set and omits --model when unset', () => {
    const homeDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const expectedClaudeSessionId = deriveDeterministicSessionId('claude-code', sampleTask.runId)!
    const expectedPiSessionId = deriveDeterministicSessionId('pi', sampleTask.runId)!
    const expectedGrokSessionId = deriveDeterministicSessionId('grok', sampleTask.runId)!

    const cases: ReadonlyArray<{
      agent: (typeof OFFICIAL_MCP_CLIENTS)[number]
      model: string
      expectedSessionId?: string
      expectedAuto: (prompt: string) => string[]
      expectedPrompt: (prompt: string) => string[]
    }> = [
      {
        agent: 'claude-code',
        model: 'opus',
        expectedSessionId: expectedClaudeSessionId,
        expectedAuto: (prompt) => [
          '--dangerously-skip-permissions',
          '--session-id',
          expectedClaudeSessionId,
          '--output-format',
          'stream-json',
          '--verbose',
          '--model',
          'opus',
          '--print',
          prompt,
        ],
        expectedPrompt: (prompt) => [
          '--session-id',
          expectedClaudeSessionId,
          '--output-format',
          'stream-json',
          '--verbose',
          '--model',
          'opus',
          '--print',
          prompt,
        ],
      },
      {
        agent: 'codex',
        model: 'gpt-5.4',
        expectedAuto: (prompt) => [
          'exec',
          '--json',
          '--dangerously-bypass-approvals-and-sandbox',
          '--model',
          'gpt-5.4',
          prompt,
        ],
        expectedPrompt: (prompt) => [
          'exec',
          '--json',
          '--sandbox',
          'workspace-write',
          '--model',
          'gpt-5.4',
          prompt,
        ],
      },
      {
        agent: 'antigravity',
        model: 'gemini-neon',
        expectedAuto: (prompt) => [
          '--dangerously-skip-permissions',
          '--mode',
          'auto',
          '--output-format',
          'stream-json',
          '--model',
          'gemini-neon',
          '--print',
          prompt,
        ],
        expectedPrompt: (prompt) => [
          '--output-format',
          'stream-json',
          '--model',
          'gemini-neon',
          '--print',
          prompt,
        ],
      },
      {
        agent: 'pi',
        model: 'xai/grok-4',
        expectedSessionId: expectedPiSessionId,
        expectedAuto: (prompt) => [
          '--approve',
          '--session-id',
          expectedPiSessionId,
          '--mode',
          'json',
          '--model',
          'xai/grok-4',
          '-p',
          '--',
          prompt,
        ],
        expectedPrompt: (prompt) => [
          '--session-id',
          expectedPiSessionId,
          '--mode',
          'json',
          '--model',
          'xai/grok-4',
          '-p',
          '--',
          prompt,
        ],
      },
      {
        agent: 'opencode',
        model: 'anthropic/claude-sonnet-5-5',
        expectedAuto: (prompt) => [
          'run',
          '--format',
          'json',
          '--model',
          'anthropic/claude-sonnet-5-5',
          prompt,
        ],
        expectedPrompt: (prompt) => [
          'run',
          '--format',
          'json',
          '--model',
          'anthropic/claude-sonnet-5-5',
          prompt,
        ],
      },
      {
        agent: 'grok',
        model: 'grok-4.7',
        expectedSessionId: expectedGrokSessionId,
        expectedAuto: (prompt) => [
          '--always-approve',
          '--session-id',
          expectedGrokSessionId,
          '--output-format',
          'stream-json',
          '--model',
          'grok-4.7',
          '-p',
          prompt,
        ],
        expectedPrompt: (prompt) => [
          '--session-id',
          expectedGrokSessionId,
          '--output-format',
          'stream-json',
          '--model',
          'grok-4.7',
          '-p',
          prompt,
        ],
      },
    ]

    for (const entry of cases) {
      const autoSpec = buildAgentLaunchSpec({
        agent: entry.agent,
        model: `  ${entry.model}  `,
        task: sampleTask,
        permissions: 'auto',
        homeDir,
        workspaceDir,
      })
      expect(autoSpec.model).toBe(entry.model)
      expect(autoSpec.sessionId).toBe(entry.expectedSessionId)
      expect(autoSpec.args).toEqual(entry.expectedAuto(autoSpec.prompt))

      const promptSpec = buildAgentLaunchSpec({
        agent: entry.agent,
        model: entry.model,
        task: sampleTask,
        permissions: 'prompt',
        homeDir,
        workspaceDir,
      })
      expect(promptSpec.model).toBe(entry.model)
      expect(promptSpec.sessionId).toBe(entry.expectedSessionId)
      expect(promptSpec.args).toEqual(entry.expectedPrompt(promptSpec.prompt))

      // Whitespace-only or omitted model never emits --model while preserving --session-id
      const blankModelSpec = buildAgentLaunchSpec({
        agent: entry.agent,
        model: '   ',
        task: sampleTask,
        permissions: 'auto',
        homeDir,
        workspaceDir,
      })
      expect(blankModelSpec.model).toBeUndefined()
      expect(blankModelSpec.sessionId).toBe(entry.expectedSessionId)
      expect(blankModelSpec.args).not.toContain('--model')
      if (entry.expectedSessionId) {
        expect(blankModelSpec.args).toContain('--session-id')
        expect(blankModelSpec.args).toContain(entry.expectedSessionId)
      }
    }
  })

  it('expands {{model}} template variable in custom_templates (empty string when unset)', () => {
    const workspaceDir = makeTempDir()
    const customTemplates = {
      'grok-runner': {
        command: 'my-cli',
        args: ['run', '--model', '{{model}}', '--role', '{{role}}', '{{prompt}}'],
      },
    }

    const withModel = buildAgentLaunchSpec({
      agent: 'grok-runner',
      model: 'grok-4',
      task: sampleTask,
      workspaceDir,
      customTemplates,
    })
    expect(withModel.model).toBe('grok-4')
    expect(withModel.args).toEqual([
      'run',
      '--model',
      'grok-4',
      '--role',
      'developer',
      withModel.prompt,
    ])

    const withoutModel = buildAgentLaunchSpec({
      agent: 'grok-runner',
      task: sampleTask,
      workspaceDir,
      customTemplates,
    })
    expect(withoutModel.model).toBeUndefined()
    expect(withoutModel.args).toEqual([
      'run',
      '--model',
      '',
      '--role',
      'developer',
      withoutModel.prompt,
    ])
  })

  it('renders domain-neutral workspace line in launch prompts when inPlace is true vs isolated worktree', () => {
    const isolatedPrompt = buildTaskLaunchPrompt({
      projectId: 'p-1',
      boardId: 'b-1',
      taskId: 't-1',
      taskKey: 'ENG-343',
      taskTitle: 'Isolated task',
      role: 'developer',
      runId: 'run-1',
      worktreePath: '/tmp/repo/.supersonic/worktrees/ENG-343',
      inPlace: false,
    })
    expect(isolatedPrompt).toContain('- worktree: /tmp/repo/.supersonic/worktrees/ENG-343')
    expect(isolatedPrompt).not.toContain('- workspace:')

    const inPlacePrompt = buildTaskLaunchPrompt({
      projectId: 'p-1',
      boardId: 'b-cnt',
      taskId: 't-2',
      taskKey: 'CNT-12',
      taskTitle: 'Draft launch post',
      role: 'writer',
      runId: 'run-2',
      worktreePath: '/tmp/content-folder',
      inPlace: true,
    })
    expect(inPlacePrompt).toContain('- workspace: /tmp/content-folder (in-place)')
    expect(inPlacePrompt).not.toContain('- worktree:')
  })

  it('derives RFC 4122 deterministic session IDs for supporting clients and supports exact-ID resume & safe fallbacks (ENG-345)', () => {
    const rfcUuid = '550e8400-e29b-41d4-a716-446655440000'
    expect(deriveDeterministicSessionId('claude-code', rfcUuid)).toBe(rfcUuid)
    expect(deriveDeterministicSessionId('pi', rfcUuid.toUpperCase())).toBe(rfcUuid)
    expect(deriveDeterministicSessionId('grok', rfcUuid.toUpperCase())).toBe(rfcUuid)

    // Non-UUID runId deterministically hashes into a valid RFC 4122 UUIDv5
    const derived1 = deriveDeterministicSessionId('claude-code', 'run-custom-123')
    const derived2 = deriveDeterministicSessionId('claude-code', 'run-custom-123')
    expect(derived1).toBe(derived2)
    expect(derived1).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    const derivedGrok = deriveDeterministicSessionId('grok', 'run-custom-123')
    expect(derivedGrok).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(derivedGrok).not.toBe(derived1)
    expect(deriveDeterministicSessionId('codex', rfcUuid)).toBeUndefined()
    expect(deriveDeterministicSessionId('antigravity', rfcUuid)).toBeUndefined()
    expect(deriveDeterministicSessionId('opencode', rfcUuid)).toBeUndefined()
    expect(deriveDeterministicSessionId('custom-agent', rfcUuid)).toBeUndefined()

    // Exact-ID resume takes precedence over safeFallback across all 5 official clients
    const exactClaude = buildAgentResumeSpec({
      agent: 'claude-code',
      worktreePath: '/tmp/repo',
      permissions: 'auto',
      sessionId: rfcUuid,
      safeFallback: true,
      supersededBy: { taskKey: 'ENG-999', runId: 'run-newer' },
      taskContext: { taskKey: 'ENG-345', taskId: sampleTask.taskId },
    })
    expect(exactClaude).toMatchObject({
      command: 'claude',
      args: ['--dangerously-skip-permissions', '--resume', rfcUuid],
      mode: 'exact_session',
      sessionId: rfcUuid,
      fallbackToShell: false,
    })
    expect(exactClaude.warning).toBeUndefined()

    expect(
      buildAgentResumeSpec({
        agent: 'pi',
        worktreePath: '/tmp/repo',
        permissions: 'prompt',
        sessionId: rfcUuid,
      }),
    ).toMatchObject({
      command: 'pi',
      args: ['--session', rfcUuid],
      mode: 'exact_session',
      sessionId: rfcUuid,
    })

    expect(
      buildAgentResumeSpec({
        agent: 'codex',
        worktreePath: '/tmp/repo',
        sessionId: rfcUuid,
      }),
    ).toMatchObject({
      command: 'codex',
      args: ['resume', rfcUuid],
      mode: 'exact_session',
      sessionId: rfcUuid,
    })

    expect(
      buildAgentResumeSpec({
        agent: 'antigravity',
        worktreePath: '/tmp/repo',
        permissions: 'auto',
        sessionId: rfcUuid,
      }),
    ).toMatchObject({
      command: 'agy',
      args: ['--dangerously-skip-permissions', '--mode', 'auto', '--resume', rfcUuid],
      mode: 'exact_session',
      sessionId: rfcUuid,
    })

    expect(
      buildAgentResumeSpec({
        agent: 'opencode',
        worktreePath: '/tmp/repo',
        sessionId: 'ses_abc123',
      }),
    ).toMatchObject({
      command: 'opencode',
      args: ['--session', 'ses_abc123'],
      mode: 'exact_session',
      sessionId: 'ses_abc123',
    })

    expect(
      buildAgentResumeSpec({
        agent: 'grok',
        worktreePath: '/tmp/repo',
        permissions: 'auto',
        sessionId: rfcUuid,
      }),
    ).toMatchObject({
      command: 'grok',
      args: ['--always-approve', '--resume', rfcUuid],
      mode: 'exact_session',
      sessionId: rfcUuid,
    })

    // Safe fallbacks when in-place run without sessionId is superseded
    const fallbackCtx = {
      projectId: sampleTask.projectId,
      boardId: sampleTask.boardId,
      taskId: sampleTask.taskId,
      taskKey: 'ENG-345',
      taskTitle: 'Safe interactive takeover',
      runId: 'run-older',
      role: 'developer',
    }
    const supersededBy = { taskKey: 'ENG-346', runId: 'run-newer' }

    const claudeFallback = buildAgentResumeSpec({
      agent: 'claude-code',
      worktreePath: '/tmp/repo',
      permissions: 'auto',
      safeFallback: true,
      supersededBy,
      taskContext: fallbackCtx,
    })
    expect(claudeFallback).toMatchObject({
      command: 'claude',
      args: ['--dangerously-skip-permissions', '--resume'],
      mode: 'safe_fallback',
      fallbackKind: 'session_picker',
      fallbackToShell: false,
    })
    expect(claudeFallback.warning).toContain('ENG-345')
    expect(claudeFallback.warning).toContain('ENG-346')
    expect(claudeFallback.warning).toContain('session picker')

    const codexFallback = buildAgentResumeSpec({
      agent: 'codex',
      worktreePath: '/tmp/repo',
      safeFallback: true,
      supersededBy,
      taskContext: fallbackCtx,
    })
    expect(codexFallback).toMatchObject({
      command: 'codex',
      args: ['resume'],
      mode: 'safe_fallback',
      fallbackKind: 'session_picker',
    })
    expect(codexFallback.args).not.toContain('--last')

    const piFallback = buildAgentResumeSpec({
      agent: 'pi',
      worktreePath: '/tmp/repo',
      permissions: 'auto',
      safeFallback: true,
      supersededBy,
      taskContext: fallbackCtx,
    })
    expect(piFallback).toMatchObject({
      command: 'pi',
      args: ['--approve', '--resume'],
      mode: 'safe_fallback',
      fallbackKind: 'session_picker',
    })

    const agyFallback = buildAgentResumeSpec({
      agent: 'antigravity',
      worktreePath: '/tmp/repo',
      permissions: 'auto',
      safeFallback: true,
      supersededBy,
      taskContext: fallbackCtx,
    })
    expect(agyFallback.command).toBe('agy')
    expect(agyFallback.mode).toBe('safe_fallback')
    expect(agyFallback.fallbackKind).toBe('seeded_interactive')
    expect(agyFallback.args.slice(0, 4)).toEqual([
      '--dangerously-skip-permissions',
      '--mode',
      'auto',
      '--prompt-interactive',
    ])
    expect(agyFallback.args[4]).toContain('read_task')
    expect(agyFallback.args[4]).toContain(sampleTask.taskId)
    expect(agyFallback.args[4]).toContain('ENG-346')
    expect(agyFallback.warning).toContain('fresh interactive session')

    const opencodeFallback = buildAgentResumeSpec({
      agent: 'opencode',
      worktreePath: '/tmp/repo',
      permissions: 'auto',
      safeFallback: true,
      supersededBy,
      taskContext: fallbackCtx,
    })
    expect(opencodeFallback.command).toBe('opencode')
    expect(opencodeFallback.mode).toBe('safe_fallback')
    expect(opencodeFallback.fallbackKind).toBe('seeded_interactive')
    expect(opencodeFallback.args[0]).toBe('--prompt')
    expect(opencodeFallback.args[1]).toContain('read_task')
    expect(opencodeFallback.args[1]).toContain(sampleTask.taskId)
    expect(opencodeFallback.env['OPENCODE_PERMISSION']).toBe(OPENCODE_ALLOW_ALL_PERMISSION_JSON)

    const grokFallback = buildAgentResumeSpec({
      agent: 'grok',
      worktreePath: '/tmp/repo',
      permissions: 'auto',
      safeFallback: true,
      supersededBy,
      taskContext: fallbackCtx,
    })
    expect(grokFallback.command).toBe('grok')
    expect(grokFallback.mode).toBe('safe_fallback')
    expect(grokFallback.fallbackKind).toBe('seeded_interactive')
    expect(grokFallback.args[0]).toBe('--always-approve')
    expect(grokFallback.args[1]).toContain('read_task')
    expect(grokFallback.args[1]).toContain(sampleTask.taskId)
    expect(grokFallback.args[1]).toContain('ENG-346')
    expect(grokFallback.warning).toContain('fresh interactive session')

    // Direct helper smoke check
    const promptText = buildTaskTakeoverPrompt({
      ...fallbackCtx,
      worktreePath: '/tmp/repo',
      supersededBy,
    })
    expect(promptText).toContain('ENG-345: Safe interactive takeover')
    expect(promptText).toContain('mode: "resume"')
  })

  it('assembles verified model and thinking/effort CLI flags for all 6 official agents on run and resume', () => {
    const workspaceDir = makeTempDir()
    const homeDir = makeTempDir()
    const task = {
      projectId: 'proj-1',
      boardId: 'board-1',
      taskId: 'task-1',
      taskKey: 'ENG-406',
      taskTitle: 'Model & thinking selection',
      role: 'developer',
      runId: '11111111-1111-4111-8111-111111111111',
      worktreePath: '/tmp/wt/ENG-406',
    }

    // 1. Claude Code: --model <m> --effort <level>
    const claudeRun = buildAgentLaunchSpec({
      agent: 'claude-code',
      model: 'opus',
      thinking: 'xhigh',
      task,
      permissions: 'auto',
      homeDir,
      workspaceDir,
    })
    expect(claudeRun.model).toBe('opus')
    expect(claudeRun.thinking).toBe('xhigh')
    expect(claudeRun.args.slice(0, 11)).toEqual([
      '--dangerously-skip-permissions',
      '--session-id',
      task.runId,
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      'opus',
      '--effort',
      'xhigh',
      '--print',
    ])
    const claudeResume = buildAgentResumeSpec({
      agent: 'claude-code',
      model: 'opus',
      thinking: 'xhigh',
      worktreePath: task.worktreePath,
      permissions: 'auto',
      sessionId: task.runId,
    })
    expect(claudeResume.args).toEqual([
      '--dangerously-skip-permissions',
      '--model',
      'opus',
      '--effort',
      'xhigh',
      '--resume',
      task.runId,
    ])

    // 2. Codex: exec --json ... --model <m> -c model_reasoning_effort=<level>
    const codexRun = buildAgentLaunchSpec({
      agent: 'codex',
      model: 'gpt-5.4',
      thinking: 'high',
      task,
      permissions: 'auto',
      homeDir,
      workspaceDir,
    })
    expect(codexRun.args.slice(0, 7)).toEqual([
      'exec',
      '--json',
      '--dangerously-bypass-approvals-and-sandbox',
      '--model',
      'gpt-5.4',
      '-c',
      'model_reasoning_effort=high',
    ])
    const codexThinkingOnly = buildAgentLaunchSpec({
      agent: 'codex',
      thinking: 'low',
      task,
      permissions: 'prompt',
      homeDir,
      workspaceDir,
    })
    expect(codexThinkingOnly.args.slice(0, 6)).toEqual([
      'exec',
      '--json',
      '--sandbox',
      'workspace-write',
      '-c',
      'model_reasoning_effort=low',
    ])
    const codexResume = buildAgentResumeSpec({
      agent: 'codex',
      model: 'gpt-5.4',
      thinking: 'high',
      worktreePath: task.worktreePath,
      permissions: 'auto',
    })
    expect(codexResume.args).toEqual([
      'resume',
      '--model',
      'gpt-5.4',
      '-c',
      'model_reasoning_effort=high',
      '--last',
    ])

    // 3. Antigravity: --output-format stream-json --model <m> --effort <level> --print
    const agyRun = buildAgentLaunchSpec({
      agent: 'antigravity',
      model: 'gemini-4-neon-high',
      thinking: 'high',
      task,
      permissions: 'auto',
      homeDir,
      workspaceDir,
    })
    expect(agyRun.args.slice(0, 10)).toEqual([
      '--dangerously-skip-permissions',
      '--mode',
      'auto',
      '--output-format',
      'stream-json',
      '--model',
      'gemini-4-neon-high',
      '--effort',
      'high',
      '--print',
    ])
    const agyFallback = buildAgentResumeSpec({
      agent: 'antigravity',
      model: 'gemini-4-neon-high',
      thinking: 'max',
      worktreePath: task.worktreePath,
      permissions: 'auto',
      safeFallback: true,
    })
    expect(agyFallback.args.slice(0, 8)).toEqual([
      '--dangerously-skip-permissions',
      '--mode',
      'auto',
      '--model',
      'gemini-4-neon-high',
      '--effort',
      'max',
      '--prompt-interactive',
    ])

    // 4. Pi: --mode json --model <pattern> --thinking <level> -p --
    const piRun = buildAgentLaunchSpec({
      agent: 'pi',
      model: 'openai-codex/gpt-6.1-sol',
      thinking: 'xhigh',
      task,
      permissions: 'auto',
      homeDir,
      workspaceDir,
    })
    expect(piRun.args.slice(0, 11)).toEqual([
      '--approve',
      '--session-id',
      task.runId,
      '--mode',
      'json',
      '--model',
      'openai-codex/gpt-6.1-sol',
      '--thinking',
      'xhigh',
      '-p',
      '--',
    ])
    const piResume = buildAgentResumeSpec({
      agent: 'pi',
      model: 'openai-codex/gpt-6.1-sol',
      thinking: 'off',
      worktreePath: task.worktreePath,
      permissions: 'auto',
    })
    expect(piResume.args).toEqual([
      '--approve',
      '--model',
      'openai-codex/gpt-6.1-sol',
      '--thinking',
      'off',
      '--continue',
    ])

    // 5. OpenCode: run --format json --model provider/model#variant on run only (omits bare #variant if model unset; avoids double #; omits on root resume)
    const opencodeRun = buildAgentLaunchSpec({
      agent: 'opencode',
      model: 'openai/gpt-6.1-sol',
      thinking: 'high',
      task,
      permissions: 'auto',
      homeDir,
      workspaceDir,
    })
    expect(opencodeRun.args.slice(0, 5)).toEqual([
      'run',
      '--format',
      'json',
      '--model',
      'openai/gpt-6.1-sol#high',
    ])

    const opencodeExplicitHash = buildAgentLaunchSpec({
      agent: 'opencode',
      model: 'openai/gpt-6.1-sol#max',
      thinking: 'low',
      task,
      permissions: 'auto',
      homeDir,
      workspaceDir,
    })
    expect(opencodeExplicitHash.args.slice(0, 5)).toEqual([
      'run',
      '--format',
      'json',
      '--model',
      'openai/gpt-6.1-sol#max',
    ])

    const opencodeThinkingNoModel = buildAgentLaunchSpec({
      agent: 'opencode',
      thinking: 'high',
      task,
      permissions: 'auto',
      homeDir,
      workspaceDir,
    })
    expect(opencodeThinkingNoModel.args.slice(0, 3)).toEqual(['run', '--format', 'json'])
    expect(opencodeThinkingNoModel.args).not.toContain('--model')

    const opencodeResume = buildAgentResumeSpec({
      agent: 'opencode',
      model: 'openai/gpt-6.1-sol',
      thinking: 'high',
      worktreePath: task.worktreePath,
      permissions: 'auto',
    })
    expect(opencodeResume.args).toEqual(['--continue'])

    // 6. Grok CLI: --output-format stream-json --model <m> --reasoning-effort <level> -p on run, and forwarded before --continue/--resume/{{takeover_prompt}}
    const grokRun = buildAgentLaunchSpec({
      agent: 'grok',
      model: 'grok-4.7',
      thinking: 'xhigh',
      task,
      permissions: 'auto',
      homeDir,
      workspaceDir,
    })
    expect(grokRun.args.slice(0, 10)).toEqual([
      '--always-approve',
      '--session-id',
      task.runId,
      '--output-format',
      'stream-json',
      '--model',
      'grok-4.7',
      '--reasoning-effort',
      'xhigh',
      '-p',
    ])
    expect(grokRun.mcpConfigured).toBe(false)
    expect(grokRun.mcpSetupHint).toContain('supersonic agent setup grok')

    // Forwarding env honors GROK_HOME even when homeDir is explicitly provided
    const customGrokHome = makeTempDir()
    const customGrokConfigPath = join(customGrokHome, 'config.toml')
    writeFileSync(
      customGrokConfigPath,
      '[mcp_servers.supersonic]\nurl = "https://gosupersonic.sh/mcp"\n',
      'utf8',
    )
    const grokWithEnv = buildAgentLaunchSpec({
      agent: 'grok',
      task,
      permissions: 'auto',
      homeDir,
      env: { GROK_HOME: customGrokHome },
      workspaceDir,
    })
    expect(grokWithEnv.mcpConfigured).toBe(true)
    expect(grokWithEnv.detectedConfigPath).toBe(customGrokConfigPath)
    expect(grokWithEnv.mcpSetupHint).toBeUndefined()
    const grokResumeExact = buildAgentResumeSpec({
      agent: 'grok',
      model: 'grok-4.7',
      thinking: 'high',
      worktreePath: task.worktreePath,
      permissions: 'auto',
      sessionId: task.runId,
    })
    expect(grokResumeExact.args).toEqual([
      '--always-approve',
      '--model',
      'grok-4.7',
      '--reasoning-effort',
      'high',
      '--resume',
      task.runId,
    ])
    const grokResumeFallback = buildAgentResumeSpec({
      agent: 'grok',
      model: 'grok-4.7',
      thinking: 'medium',
      worktreePath: task.worktreePath,
      permissions: 'prompt',
      safeFallback: true,
    })
    expect(grokResumeFallback.args.slice(0, 4)).toEqual([
      '--model',
      'grok-4.7',
      '--reasoning-effort',
      'medium',
    ])
    expect(grokResumeFallback.args[4]).toContain('read_task')

    // 7. Custom templates expand {{model}} and {{thinking}} cleanly (and no-op when omitted)
    const customRun = buildAgentLaunchSpec({
      agent: 'my-bot',
      model: 'custom-m',
      thinking: 'high',
      task,
      homeDir,
      workspaceDir,
      customTemplates: {
        'my-bot': {
          command: 'my-bot',
          args: ['--m', '{{model}}', '--think', '{{thinking}}', '{{prompt}}'],
          resume: ['my-bot', '--resume', '--m', '{{model}}', '--think', '{{thinking}}'],
        },
      },
    })
    expect(customRun.args.slice(0, 4)).toEqual(['--m', 'custom-m', '--think', 'high'])
    const customResume = buildAgentResumeSpec({
      agent: 'my-bot',
      model: 'custom-m',
      thinking: 'high',
      worktreePath: task.worktreePath,
      customTemplates: {
        'my-bot': {
          command: 'my-bot',
          args: ['--prompt', '{{prompt}}'],
          resume: ['my-bot', '--resume', '--m', '{{model}}', '--think', '{{thinking}}'],
        },
      },
    })
    expect(customResume.args).toEqual(['--resume', '--m', 'custom-m', '--think', 'high'])
  })
})
