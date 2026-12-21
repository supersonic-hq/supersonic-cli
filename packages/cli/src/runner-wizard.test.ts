import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  OFFICIAL_MCP_CLIENTS,
  SupersonicUserConfigSchema,
  TUI_THEME_TOKENS,
  loadUserConfig,
  saveUserConfig,
} from '@supersonic/core'
import { afterEach, describe, expect, it } from 'vitest'
import {
  detectAvailableAgents,
  discoverBoardRoles,
  isBinaryOnPath,
  isInteractiveTty,
  pickDefaultAgentForRole,
  runRunnerSetupWizard,
} from './runner-wizard'

const tempDirs: string[] = []

function makeTempDir(prefix = 'supersonic-wizard-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeTtyStreams(): {
  input: PassThrough & { isTTY: boolean }
  output: PassThrough & { isTTY: boolean }
  readOutput: () => string
} {
  const input = Object.assign(new PassThrough(), { isTTY: true })
  const output = Object.assign(new PassThrough(), { isTTY: true })
  const chunks: string[] = []
  output.on('data', (chunk: Buffer | string) => {
    chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
  })
  return {
    input,
    output,
    readOutput: () => chunks.join(''),
  }
}

function createFakeExecutable(binDir: string, name: string): string {
  const filePath = join(binDir, name)
  writeFileSync(filePath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  if (process.platform !== 'win32') {
    chmodSync(filePath, 0o755)
  }
  return filePath
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('runner-wizard helpers', () => {
  it('detects executable binaries on PATH and ignores directories or non-executable files', () => {
    const binDir = makeTempDir('supersonic-bin-')
    createFakeExecutable(binDir, 'codex')
    mkdirSync(join(binDir, 'claude'))
    const nonExec = join(binDir, 'pi')
    writeFileSync(nonExec, '#!/bin/sh\n', { mode: 0o644 })
    if (process.platform !== 'win32') {
      chmodSync(nonExec, 0o644)
    }

    const env = { PATH: binDir }
    expect(isBinaryOnPath('codex', env, 'linux')).toBe(true)
    expect(isBinaryOnPath('claude', env, 'linux')).toBe(false)
    if (process.platform !== 'win32') {
      expect(isBinaryOnPath('pi', env, 'linux')).toBe(false)
    }
    expect(isBinaryOnPath('opencode', env, 'linux')).toBe(false)
    expect(isBinaryOnPath('codex', {}, 'linux')).toBe(false)

    // Windows PATHEXT lookup
    const winBinDir = makeTempDir('supersonic-winbin-')
    writeFileSync(join(winBinDir, 'codex.cmd'), '@echo off\n')
    expect(isBinaryOnPath('codex', { PATH: winBinDir, PATHEXT: '.EXE;.CMD' }, 'win32')).toBe(true)
  })

  it('detects all 5 official coding agents in canonical order plus custom templates', () => {
    const workspaceDir = makeTempDir('supersonic-ws-')
    const homeDir = makeTempDir('supersonic-home-')
    const binDir = makeTempDir('supersonic-path-')

    createFakeExecutable(binDir, 'codex')
    createFakeExecutable(binDir, 'agy')

    writeFileSync(
      join(workspaceDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          supersonic: { type: 'http', url: 'https://gosupersonic.sh/mcp' },
        },
      }),
    )
    mkdirSync(join(workspaceDir, '.codex'), { recursive: true })
    writeFileSync(
      join(workspaceDir, '.codex', 'config.toml'),
      '[mcp_servers.supersonic]\nurl = "https://gosupersonic.sh/mcp"\n',
    )

    const detected = detectAvailableAgents({
      workspaceDir,
      homeDir,
      env: { PATH: binDir },
      platform: 'linux',
      customTemplates: {
        'zebra-bot': { command: 'zebra', args: [] },
        'alpha-bot': { command: 'codex', args: ['--custom'] },
      },
    })

    expect(detected.slice(0, 5).map((a) => a.id)).toEqual([...OFFICIAL_MCP_CLIENTS])
    expect(detected[0]).toMatchObject({
      id: 'claude-code',
      displayName: 'Claude Code',
      installed: false,
      mcpConfigured: true,
      isCustom: false,
    })
    expect(detected[1]).toMatchObject({
      id: 'codex',
      displayName: 'Codex',
      installed: true,
      mcpConfigured: true,
      isCustom: false,
    })
    expect(detected[2]).toMatchObject({
      id: 'antigravity',
      displayName: 'Antigravity',
      installed: true,
      mcpConfigured: false,
      isCustom: false,
    })
    expect(detected[3]).toMatchObject({
      id: 'pi',
      installed: false,
      mcpConfigured: false,
    })
    expect(detected[4]).toMatchObject({
      id: 'opencode',
      installed: false,
      mcpConfigured: false,
    })
    expect(detected.slice(5).map((a) => a.id)).toEqual(['alpha-bot', 'zebra-bot'])
    expect(detected[5]?.installed).toBe(true)
    expect(detected[6]?.installed).toBe(false)
  })

  it('discovers board roles with stage-role additions and fallback defaults', () => {
    expect(
      discoverBoardRoles({
        id: 'b-1',
        name: 'Engineering',
        key: 'ENG',
        roles: ['developer', 'reviewer', 'developer'],
        stage_order: ['Ready', 'Security'],
        statuses: {
          Ready: { kind: 'claimable', role: null },
          Security: { kind: 'claimable', role: 'security' },
        },
      }),
    ).toEqual({
      roles: ['developer', 'reviewer', 'security'],
      usedFallback: false,
    })

    expect(
      discoverBoardRoles({
        id: 'b-2',
        name: 'Minimal',
        key: 'MIN',
        roles: [],
        stage_order: ['Ready'],
        statuses: { Ready: { kind: 'claimable', role: null } },
      }),
    ).toEqual({
      roles: ['developer', 'reviewer'],
      usedFallback: true,
    })
  })

  it('picks sensible default agent priority and checks TTY streams', () => {
    const baseAgents = [
      {
        id: 'claude-code',
        displayName: 'Claude Code',
        binary: 'claude',
        installed: false,
        mcpConfigured: true,
        isCustom: false,
      },
      {
        id: 'codex',
        displayName: 'Codex',
        binary: 'codex',
        installed: true,
        mcpConfigured: true,
        isCustom: false,
      },
    ]

    expect(pickDefaultAgentForRole({ agents: baseAgents })).toBe('codex')
    expect(
      pickDefaultAgentForRole({
        existingRole: { agent: 'pi', max_concurrency: 2, worktree: false },
        agents: baseAgents,
      }),
    ).toBe('pi')
    expect(
      pickDefaultAgentForRole({
        defaultAgent: 'claude-code',
        agents: baseAgents,
      }),
    ).toBe('claude-code')
    expect(
      pickDefaultAgentForRole({
        agents: baseAgents.map((a) => ({ ...a, installed: false, mcpConfigured: false })),
      }),
    ).toBeNull()

    const plainIn = new PassThrough()
    const plainOut = new PassThrough()
    expect(isInteractiveTty(plainIn, plainOut)).toBe(false)
    const { input, output } = makeTtyStreams()
    expect(isInteractiveTty(input, output)).toBe(true)
    expect(isInteractiveTty(input, plainOut)).toBe(false)
  })
})

describe('runRunnerSetupWizard', () => {
  const sampleBoard = {
    id: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
    name: 'Engineering',
    key: 'ENG',
    roles: ['developer', 'reviewer'],
    stage_order: ['Ready', 'In progress', 'In review', 'Done'],
    statuses: {
      Ready: { kind: 'claimable', role: null },
      'In progress': { kind: 'working', role: null },
      'In review': { kind: 'claimable', role: 'reviewer' },
      Done: { kind: 'completed', role: null },
    },
  }

  it('completes interactively, saves 0600 config.json, sets default_agent, and preserves existing fields', async () => {
    const configDir = makeTempDir('supersonic-cfg-')
    const workspaceDir = makeTempDir('supersonic-ws-')
    const homeDir = makeTempDir('supersonic-home-')

    const existingConfig = SupersonicUserConfigSchema.parse({
      server_url: 'https://custom.supersonic.test',
      custom_templates: {
        'custom-bot': { command: 'my-bot', args: ['--prompt', '{{prompt}}'] },
      },
      runner: {
        cooldown_ms: 45_000,
        permissions: 'auto',
        roles: {},
      },
    })
    saveUserConfig(existingConfig, configDir)

    // Make pre-existing config loosely permissioned to ensure wizard enforces 0600 on save.
    const configPath = join(configDir, 'config.json')
    if (process.platform !== 'win32') {
      chmodSync(configPath, 0o644)
    }

    const { input, output, readOutput } = makeTtyStreams()
    // developer: press Enter (default claude-code), concurrency 2, worktree n
    // reviewer: pick 1 (claude-code), press Enter (default 1), press Enter (default Y)
    // pre-save review: press Enter (default Y)
    // start runner now: press Enter (default Y)
    input.end('\n2\nn\n1\n\n\n\n\n\n')

    const result = await runRunnerSetupWizard({
      board: sampleBoard,
      userConfig: existingConfig,
      configDir,
      workspaceDir,
      homeDir,
      input,
      output,
      isBinaryInstalled: (bin) => bin === 'codex' || bin === 'claude',
    })

    expect(result.status).toBe('saved')
    if (result.status !== 'saved') {
      return
    }
    expect(result.startRunner).toBe(true)
    expect(result.configPath).toBe(configPath)

    const saved = loadUserConfig(configDir)
    expect(saved).toEqual({
      server_url: 'https://custom.supersonic.test',
      default_agent: 'claude-code',
      auto_update: true,
      custom_templates: {
        'custom-bot': { command: 'my-bot', args: ['--prompt', '{{prompt}}'] },
      },
      runner: {
        cooldown_ms: 45_000,
        permissions: 'auto',
        roles: {
          developer: { agent: 'claude-code', max_concurrency: 2, worktree: false },
          reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
        },
      },
    })

    if (process.platform !== 'win32') {
      expect(statSync(configPath).mode & 0o777).toBe(0o600)
    }

    const rawSaved = readFileSync(configPath, 'utf8')
    expect(rawSaved).not.toContain('access_token')
    expect(rawSaved).not.toContain('Bearer')

    const rendered = readOutput()
    expect(rendered).toContain('Supersonic Runner Setup')
    expect(rendered).toContain('Board: Engineering (ENG)')
    expect(rendered).toContain('claude-code (Claude Code)')
    expect(rendered).toContain('codex (Codex)')
    expect(rendered).toContain('Saved runner configuration to')
    expect(rendered).toContain('Start the queue runner now? [Y/n]:')
  })

  it('supports skipping individual roles, invalid input re-prompts, and answering No to start now', async () => {
    const configDir = makeTempDir('supersonic-cfg-')
    const workspaceDir = makeTempDir('supersonic-ws-')
    const homeDir = makeTempDir('supersonic-home-')

    const { input, output, readOutput } = makeTtyStreams()
    // developer: invalid "99", then "codex", invalid concurrency "0", then "1", invalid yes/no "maybe", then "y"
    // reviewer: "skip"
    // pre-save review: press Enter (default Y)
    // start runner now: invalid "wat", then "n"
    input.end('99\ncodex\n0\n1\nmaybe\ny\nskip\n\n\nwat\nn\n')

    const result = await runRunnerSetupWizard({
      board: sampleBoard,
      userConfig: SupersonicUserConfigSchema.parse({ default_agent: 'pi' }),
      configDir,
      workspaceDir,
      homeDir,
      input,
      output,
      isBinaryInstalled: (bin) => bin === 'codex',
    })

    expect(result.status).toBe('saved')
    if (result.status !== 'saved') {
      return
    }
    expect(result.startRunner).toBe(false)

    const saved = loadUserConfig(configDir)
    // Existing default_agent ('pi') is preserved when already set.
    expect(saved.default_agent).toBe('pi')
    expect(saved.runner.roles).toEqual({
      developer: { agent: 'codex', max_concurrency: 1, worktree: true },
    })

    const rendered = readOutput()
    expect(rendered).toContain('Invalid selection "99"')
    expect(rendered).toContain('Invalid concurrency "0"')
    expect(rendered).toContain('Invalid answer "maybe"')
    expect(rendered).toContain('Skipping role "reviewer".')
    expect(rendered).toContain('Runner configuration saved.')
  })

  it('exits cleanly without creating or modifying config.json when all roles are skipped', async () => {
    const configDir = makeTempDir('supersonic-cfg-')
    const workspaceDir = makeTempDir('supersonic-ws-')
    const homeDir = makeTempDir('supersonic-home-')
    const configPath = join(configDir, 'config.json')

    const { input, output, readOutput } = makeTtyStreams()
    input.end('0\nskip\n')

    const result = await runRunnerSetupWizard({
      board: sampleBoard,
      userConfig: SupersonicUserConfigSchema.parse({}),
      configDir,
      workspaceDir,
      homeDir,
      input,
      output,
      isBinaryInstalled: () => true,
    })

    expect(result).toEqual({ status: 'skipped_all', startRunner: false })
    expect(existsSync(configPath)).toBe(false)
    expect(readOutput()).toContain('No roles were enabled; config.json was not modified.')
  })

  it('exits cleanly without corrupting config.json on Ctrl+C and EOF mid-wizard', async () => {
    const configDir = makeTempDir('supersonic-cfg-')
    const workspaceDir = makeTempDir('supersonic-ws-')
    const homeDir = makeTempDir('supersonic-home-')
    const configPath = join(configDir, 'config.json')

    const original = JSON.stringify(
      {
        server_url: 'https://keep-me.supersonic.test',
        runner: { cooldown_ms: 12_000, roles: {} },
      },
      null,
      2,
    )
    writeFileSync(configPath, original, 'utf8')

    // 1. Ctrl+C (\u0003)
    const sigintStreams = makeTtyStreams()
    const sigintPromise = runRunnerSetupWizard({
      board: sampleBoard,
      userConfig: loadUserConfig(configDir),
      configDir,
      workspaceDir,
      homeDir,
      input: sigintStreams.input,
      output: sigintStreams.output,
      isBinaryInstalled: () => true,
    })
    sigintStreams.input.write('\u0003')
    const sigintResult = await sigintPromise
    expect(sigintResult).toEqual({ status: 'cancelled', startRunner: false })
    expect(readFileSync(configPath, 'utf8')).toBe(original)
    expect(sigintStreams.readOutput()).toContain(
      'Runner setup cancelled; config.json was not modified.',
    )

    // 2. EOF mid-wizard
    const eofStreams = makeTtyStreams()
    eofStreams.input.end('1\n')
    const eofResult = await runRunnerSetupWizard({
      board: sampleBoard,
      userConfig: loadUserConfig(configDir),
      configDir,
      workspaceDir,
      homeDir,
      input: eofStreams.input,
      output: eofStreams.output,
      isBinaryInstalled: () => true,
    })
    expect(eofResult).toEqual({ status: 'cancelled', startRunner: false })
    expect(readFileSync(configPath, 'utf8')).toBe(original)
  })

  it('keeps saved config.json and exits cleanly if cancelled at the final Start now prompt', async () => {
    const configDir = makeTempDir('supersonic-cfg-')
    const workspaceDir = makeTempDir('supersonic-ws-')
    const homeDir = makeTempDir('supersonic-home-')

    const { input, output } = makeTtyStreams()
    // Configure developer, skip reviewer, confirm save (y), then close input at Start now prompt
    input.end('2\n1\ny\n0\n\ny\n')

    const result = await runRunnerSetupWizard({
      board: sampleBoard,
      userConfig: SupersonicUserConfigSchema.parse({}),
      configDir,
      workspaceDir,
      homeDir,
      input,
      output,
      isBinaryInstalled: (bin) => bin === 'codex',
    })

    expect(result.status).toBe('saved')
    if (result.status !== 'saved') {
      return
    }
    expect(result.startRunner).toBe(false)
    expect(loadUserConfig(configDir).runner.roles).toEqual({
      developer: { agent: 'codex', max_concurrency: 1, worktree: true },
    })
  })

  it('styles output with shared tui-theme tokens for dark/light/auto and strips ANSI under NO_COLOR', async () => {
    const configDir = makeTempDir('supersonic-cfg-')
    const workspaceDir = makeTempDir('supersonic-ws-')
    const homeDir = makeTempDir('supersonic-home-')

    // 1. Dark theme truecolor
    const darkStreams = makeTtyStreams()
    darkStreams.input.end('\n\n\n0\n\ny\nn\n')
    const darkResult = await runRunnerSetupWizard({
      board: sampleBoard,
      userConfig: SupersonicUserConfigSchema.parse({}),
      configDir,
      workspaceDir,
      homeDir,
      env: { COLORTERM: 'truecolor' },
      theme: 'dark',
      input: darkStreams.input,
      output: darkStreams.output,
      isBinaryInstalled: (bin) => bin === 'codex',
    })
    expect(darkResult.status).toBe('saved')
    const darkOut = darkStreams.readOutput()
    expect(darkOut).toContain(`\u001b[1;38;2;${TUI_THEME_TOKENS.dark.orange.rgb}m`)
    expect(darkOut).toContain(`\u001b[38;2;${TUI_THEME_TOKENS.dark.teal.rgb}m`)
    expect(darkOut).toContain(`\u001b[38;2;${TUI_THEME_TOKENS.dark.coral.rgb}m`)

    // 2. Light theme via SUPERSONIC_THEME=light (auto)
    const lightStreams = makeTtyStreams()
    lightStreams.input.end('\n\n\n0\n\ny\nn\n')
    const lightResult = await runRunnerSetupWizard({
      board: sampleBoard,
      userConfig: SupersonicUserConfigSchema.parse({}),
      configDir,
      workspaceDir,
      homeDir,
      env: { COLORTERM: 'truecolor', SUPERSONIC_THEME: 'light' },
      theme: 'auto',
      input: lightStreams.input,
      output: lightStreams.output,
      isBinaryInstalled: (bin) => bin === 'codex',
    })
    expect(lightResult.status).toBe('saved')
    const lightOut = lightStreams.readOutput()
    expect(lightOut).toContain(`\u001b[1;38;2;${TUI_THEME_TOKENS.light.orange.rgb}m`)
    expect(lightOut).toContain(`\u001b[38;2;${TUI_THEME_TOKENS.light.teal.rgb}m`)
    expect(lightOut).toContain(`\u001b[38;2;${TUI_THEME_TOKENS.light.coral.rgb}m`)

    // 3. NO_COLOR=1 produces zero SGR color/style escape sequences while keeping all text intact
    //    (readline in TTY mode may still emit cursor-positioning CSI sequences when TERM !== 'dumb')
    const noColorStreams = makeTtyStreams()
    noColorStreams.input.end('\n\n\n0\n\ny\nn\n')
    const noColorResult = await runRunnerSetupWizard({
      board: sampleBoard,
      userConfig: SupersonicUserConfigSchema.parse({}),
      configDir,
      workspaceDir,
      homeDir,
      env: { COLORTERM: 'truecolor', NO_COLOR: '1' },
      theme: 'light',
      input: noColorStreams.input,
      output: noColorStreams.output,
      isBinaryInstalled: (bin) => bin === 'codex',
    })
    expect(noColorResult.status).toBe('saved')
    const noColorOut = noColorStreams.readOutput()
    const sgrEscapeRe = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`)
    expect(noColorOut).not.toMatch(sgrEscapeRe)
    expect(noColorOut).toContain('Supersonic Runner Setup')
    expect(noColorOut).toContain('Review runner configuration')
    expect(noColorOut).toContain('Save & apply? [Y/n/e(dit)]:')
  })

  it('warns when selecting an agent not found on PATH and supports re-selection or intentional proceed', async () => {
    const configDir = makeTempDir('supersonic-cfg-')
    const workspaceDir = makeTempDir('supersonic-ws-')
    const homeDir = makeTempDir('supersonic-home-')

    const { input, output, readOutput } = makeTtyStreams()
    // developer:
    //   pick "pi" (not on PATH) -> invalid confirmation "maybe" -> decline (n) -> pick "codex" (installed), 1, y
    // reviewer:
    //   pick "opencode" (not on PATH) -> proceed intentionally (y), 1, n
    // pre-save review: confirm save (y)
    // start runner now: n
    input.end('pi\nmaybe\nn\ncodex\n1\ny\nopencode\ny\n1\nn\n\ny\nn\n')

    const result = await runRunnerSetupWizard({
      board: sampleBoard,
      userConfig: SupersonicUserConfigSchema.parse({}),
      configDir,
      workspaceDir,
      homeDir,
      env: { NO_COLOR: '1' },
      input,
      output,
      isBinaryInstalled: (bin) => bin === 'codex',
    })

    expect(result.status).toBe('saved')
    if (result.status !== 'saved') {
      return
    }
    expect(result.startRunner).toBe(false)
    expect(loadUserConfig(configDir).runner.roles).toEqual({
      developer: { agent: 'codex', max_concurrency: 1, worktree: true },
      reviewer: { agent: 'opencode', max_concurrency: 1, worktree: false },
    })

    const rendered = readOutput()
    expect(rendered).toContain('binary "pi" (Pi) was not found on PATH.')
    expect(rendered).toContain('Use "pi" anyway? [y/N]:')
    expect(rendered).toContain('Invalid answer "maybe"')
    expect(rendered).toContain('binary "opencode" (OpenCode) was not found on PATH.')
    expect(rendered).toContain('Use "opencode" anyway? [y/N]:')
    expect(rendered).toContain('[opencode not on PATH]')
  })

  it('supports pre-save review, edit-before-save, back navigation, and cancel-before-save without touching config.json', async () => {
    const configDir = makeTempDir('supersonic-cfg-')
    const workspaceDir = makeTempDir('supersonic-ws-')
    const homeDir = makeTempDir('supersonic-home-')
    const configPath = join(configDir, 'config.json')

    // 1. Cancel at pre-save summary leaves config.json untouched
    const cancelStreams = makeTtyStreams()
    // developer: codex, 1, y; reviewer: 0 (skip); pre-save: invalid "x", then "n" (cancel)
    cancelStreams.input.end('codex\n1\ny\n0\n\nx\nn\n')
    const cancelResult = await runRunnerSetupWizard({
      board: sampleBoard,
      userConfig: SupersonicUserConfigSchema.parse({}),
      configDir,
      workspaceDir,
      homeDir,
      env: { NO_COLOR: '1' },
      input: cancelStreams.input,
      output: cancelStreams.output,
      isBinaryInstalled: (bin) => bin === 'codex' || bin === 'claude',
    })
    expect(cancelResult).toEqual({ status: 'cancelled', startRunner: false })
    expect(existsSync(configPath)).toBe(false)
    const cancelOut = cancelStreams.readOutput()
    expect(cancelOut).toContain('Review runner configuration')
    expect(cancelOut).toContain('Invalid choice "x"')
    expect(cancelOut).toContain('Runner setup cancelled; config.json was not modified.')

    // 2. Back navigation (b) from reviewer -> developer, then edit (e) from pre-save summary, then save
    const editStreams = makeTtyStreams()
    // Pass 1:
    //   developer: codex, 1, y
    //   reviewer: b (go back to developer)
    //   developer (re-entered): keep codex (\n), change concurrency to 3, keep worktree (\n)
    //   reviewer: skip (0)
    // Pre-save summary -> "e" (edit)
    // Pass 2:
    //   developer: switch to claude-code (1), keep concurrency 3 (\n), worktree n
    //   reviewer: default is now skip; pick codex (2), concurrency 2, worktree y
    // Pre-save summary -> "y" (save)
    // Start runner now -> "n"
    editStreams.input.end('codex\n1\ny\nb\n\n3\n\n0\n\ne\n1\n\nn\n2\n2\ny\nprompt\ny\nn\n')
    const editResult = await runRunnerSetupWizard({
      board: sampleBoard,
      userConfig: SupersonicUserConfigSchema.parse({}),
      configDir,
      workspaceDir,
      homeDir,
      env: { NO_COLOR: '1' },
      input: editStreams.input,
      output: editStreams.output,
      isBinaryInstalled: (bin) => bin === 'codex' || bin === 'claude',
    })
    expect(editResult.status).toBe('saved')
    if (editResult.status !== 'saved') {
      return
    }
    expect(editResult.startRunner).toBe(false)
    expect(loadUserConfig(configDir)).toMatchObject({
      default_agent: 'claude-code',
      runner: {
        permissions: 'prompt',
        roles: {
          developer: { agent: 'claude-code', max_concurrency: 3, worktree: false },
          reviewer: { agent: 'codex', max_concurrency: 2, worktree: true },
        },
      },
    })
    const editOut = editStreams.readOutput()
    expect(editOut).toContain('Re-editing role configuration')
    expect(editOut).toContain('reviewer: skipped')
    expect(editOut).toContain('permissions: prompt')
    expect(editOut).toContain('Saved runner configuration to')
  })

  it('re-prompts on invalid permissions mode and saves auto or prompt cleanly', async () => {
    const configDir = makeTempDir('supersonic-cfg-')
    const workspaceDir = makeTempDir('supersonic-ws-')
    const homeDir = makeTempDir('supersonic-home-')
    const streams = makeTtyStreams()
    // developer: codex, concurrency 1, worktree y; reviewer: skip; permissions: invalid -> prompt; save y; start n
    streams.input.end('codex\n1\ny\n0\nbogus\nprompt\ny\nn\n')

    const result = await runRunnerSetupWizard({
      board: sampleBoard,
      userConfig: SupersonicUserConfigSchema.parse({}),
      configDir,
      workspaceDir,
      homeDir,
      env: { NO_COLOR: '1' },
      input: streams.input,
      output: streams.output,
      isBinaryInstalled: (bin) => bin === 'codex',
    })

    expect(result.status).toBe('saved')
    expect(loadUserConfig(configDir).runner.permissions).toBe('prompt')
    expect(streams.readOutput()).toContain('Invalid permissions mode "bogus"')
  })
})
