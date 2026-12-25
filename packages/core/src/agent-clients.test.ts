import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildAgentLaunchSpec,
  buildAgentResumeSpec,
  buildTaskLaunchPrompt,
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

describe('MCP client config detection (audited 5 clients)', () => {
  it('lists the 5 official clients in canonical order', () => {
    expect(OFFICIAL_MCP_CLIENTS).toEqual(['claude-code', 'codex', 'antigravity', 'pi', 'opencode'])
    expect(Object.keys(OFFICIAL_AGENT_PRESETS)).toEqual([...OFFICIAL_MCP_CLIENTS])
  })

  it('detects existing Supersonic MCP configuration across all 5 client schemas', () => {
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

    // 1. Claude Code
    const claudeAuto = specFor('claude-code', 'auto')
    expect(claudeAuto.command).toBe('claude')
    expect(claudeAuto.args).toEqual([
      '--dangerously-skip-permissions',
      '--print',
      claudeAuto.prompt,
    ])
    const claudePrompt = specFor('claude-code', 'prompt')
    expect(claudePrompt.args).toEqual(['--print', claudePrompt.prompt])

    // 2. Codex
    const codexAuto = specFor('codex', 'auto')
    expect(codexAuto.command).toBe('codex')
    expect(codexAuto.args).toEqual([
      'exec',
      '--dangerously-bypass-approvals-and-sandbox',
      codexAuto.prompt,
    ])
    const codexPrompt = specFor('codex', 'prompt')
    expect(codexPrompt.args).toEqual(['exec', '--sandbox', 'workspace-write', codexPrompt.prompt])

    // 3. Antigravity
    const agyAuto = specFor('antigravity', 'auto')
    expect(agyAuto.command).toBe('agy')
    expect(agyAuto.args).toEqual([
      '--dangerously-skip-permissions',
      '--mode',
      'auto',
      '--print',
      agyAuto.prompt,
    ])
    const agyPrompt = specFor('antigravity', 'prompt')
    expect(agyPrompt.args).toEqual(['--print', agyPrompt.prompt])

    // 4. Pi
    const piAuto = specFor('pi', 'auto')
    expect(piAuto.command).toBe('pi')
    expect(piAuto.args).toEqual(['--approve', '-p', '--', piAuto.prompt])
    const piPrompt = specFor('pi', 'prompt')
    expect(piPrompt.args).toEqual(['-p', '--', piPrompt.prompt])

    // 5. OpenCode
    const opencodeAuto = specFor('opencode', 'auto')
    expect(opencodeAuto.command).toBe('opencode')
    expect(opencodeAuto.args).toEqual(['run', opencodeAuto.prompt])
    expect(opencodeAuto.env['OPENCODE_PERMISSION']).toBe(OPENCODE_ALLOW_ALL_PERMISSION_JSON)
    expect(opencodeAuto.env['OPENCODE_CONFIG_CONTENT']).toBeUndefined()
    const opencodePrompt = specFor('opencode', 'prompt')
    expect(opencodePrompt.args).toEqual(['run', opencodePrompt.prompt])
    expect(opencodePrompt.env['OPENCODE_PERMISSION']).toBeUndefined()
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

  it('emits verified --model flags on all 5 official presets when model is set and omits them when unset', () => {
    const homeDir = makeTempDir()
    const workspaceDir = makeTempDir()

    const cases: ReadonlyArray<{
      agent: (typeof OFFICIAL_MCP_CLIENTS)[number]
      model: string
      expectedAuto: (prompt: string) => string[]
      expectedPrompt: (prompt: string) => string[]
    }> = [
      {
        agent: 'claude-code',
        model: 'opus',
        expectedAuto: (prompt) => [
          '--dangerously-skip-permissions',
          '--model',
          'opus',
          '--print',
          prompt,
        ],
        expectedPrompt: (prompt) => ['--model', 'opus', '--print', prompt],
      },
      {
        agent: 'codex',
        model: 'gpt-5.4',
        expectedAuto: (prompt) => [
          'exec',
          '--dangerously-bypass-approvals-and-sandbox',
          '--model',
          'gpt-5.4',
          prompt,
        ],
        expectedPrompt: (prompt) => [
          'exec',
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
          '--model',
          'gemini-neon',
          '--print',
          prompt,
        ],
        expectedPrompt: (prompt) => ['--model', 'gemini-neon', '--print', prompt],
      },
      {
        agent: 'pi',
        model: 'xai/grok-4',
        expectedAuto: (prompt) => ['--approve', '--model', 'xai/grok-4', '-p', '--', prompt],
        expectedPrompt: (prompt) => ['--model', 'xai/grok-4', '-p', '--', prompt],
      },
      {
        agent: 'opencode',
        model: 'anthropic/claude-sonnet-5-5',
        expectedAuto: (prompt) => ['run', '--model', 'anthropic/claude-sonnet-5-5', prompt],
        expectedPrompt: (prompt) => ['run', '--model', 'anthropic/claude-sonnet-5-5', prompt],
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
      expect(promptSpec.args).toEqual(entry.expectedPrompt(promptSpec.prompt))

      // Whitespace-only or omitted model never emits --model
      const blankModelSpec = buildAgentLaunchSpec({
        agent: entry.agent,
        model: '   ',
        task: sampleTask,
        permissions: 'auto',
        homeDir,
        workspaceDir,
      })
      expect(blankModelSpec.model).toBeUndefined()
      expect(blankModelSpec.args).not.toContain('--model')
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
})
