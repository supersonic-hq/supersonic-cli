import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  DEFAULT_SERVER_URL,
  PROJECT_CONFIG_FILENAME,
  createTuiPalette,
  credentialsFilePath,
  saveCredential,
  saveProjectConfig,
  stripAnsi,
  visibleWidth,
} from '@supersonic/core'
import { createSupersonicHandlers, createTestServer } from '@supersonic/core/testing/msw'
import { runCli } from './cli'
import {
  buildSignInMethodOptions,
  findRepoMatchedProjectIndex,
  formatReadyAgentsSummary,
  normalizeProjectMatchName,
  renderReadyCardLines,
} from './onboarding'

const PROJECT_MATCH = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
const PROJECT_OTHER = '22222222-2222-4222-8222-222222222222'
const PROJECT_CREATED = '33333333-3333-4333-8333-333333333333'
const BOARD_ENG = 'c4a60829-f2ef-41bc-a26e-80e4ba66c873'
const BOARD_PRD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const server = createTestServer()
const tempDirs: string[] = []

function makeTempDir(prefix = 'supersonic-onboarding-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeRawTty(
  columns = 100,
  rows = 30,
): {
  input: PassThrough & {
    isTTY: boolean
    isRaw: boolean
    setRawMode: (mode: boolean) => void
  }
  output: PassThrough & { isTTY: boolean; columns: number; rows: number }
  readOutput: () => string
  waitForOutput: (needle: string, timeoutMs?: number) => Promise<void>
} {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(mode: boolean) {
      input.isRaw = mode
    },
  })
  const output = Object.assign(new PassThrough(), {
    isTTY: true,
    columns,
    rows,
  })
  let captured = ''
  const listeners: Array<() => void> = []

  output.on('data', (chunk: Buffer | string) => {
    captured += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    const snapshotListeners = listeners.slice()
    for (const fn of snapshotListeners) {
      fn()
    }
  })

  const waitForOutput = (needle: string, timeoutMs = 4000): Promise<void> => {
    if (stripAnsi(captured).includes(needle)) {
      return Promise.resolve()
    }
    return new Promise((resolveWait, rejectWait) => {
      const timer = setTimeout(() => {
        const idx = listeners.indexOf(check)
        if (idx >= 0) listeners.splice(idx, 1)
        rejectWait(
          new Error(
            `Timed out waiting for "${needle}" in output. Captured:\n${stripAnsi(captured).slice(-600)}`,
          ),
        )
      }, timeoutMs)
      const check = () => {
        if (stripAnsi(captured).includes(needle)) {
          clearTimeout(timer)
          const idx = listeners.indexOf(check)
          if (idx >= 0) listeners.splice(idx, 1)
          resolveWait()
        }
      }
      listeners.push(check)
    })
  }

  return {
    input,
    output,
    readOutput: () => captured,
    waitForOutput,
  }
}

function installMockSupersonicServer(options: {
  projects: Array<{ id: string; name: string; archived?: boolean }>
  boardsByProject: Record<string, Array<{ id: string; name: string; key: string }>>
  forbidCreateProject?: boolean
}): void {
  const projects = [...options.projects]
  const boardsByProject = { ...options.boardsByProject }

  server.use(
    http.get(`${DEFAULT_SERVER_URL}/api/v1/events/stream`, () => {
      return new HttpResponse('', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }),
    ...createSupersonicHandlers((body) => {
      if (body.method === 'initialize') {
        return {
          protocolVersion: '2025-11-25',
          serverInfo: { name: 'supersonic-test', version: '1.0.0' },
          capabilities: {},
        }
      }
      if (body.method !== 'tools/call') {
        return {}
      }
      const name = body.params?.['name']
      const parsedArgs = z.record(z.string(), z.unknown()).safeParse(body.params?.['arguments'])
      const args = parsedArgs.success ? parsedArgs.data : {}

      if (name === 'list_projects') {
        return { structuredContent: { projects } }
      }
      if (name === 'create_project') {
        if (options.forbidCreateProject) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'forbidden: API key is scoped to selected projects' }],
          }
        }
        const projectName = typeof args['name'] === 'string' ? args['name'] : 'New Project'
        const created = { id: PROJECT_CREATED, name: projectName }
        projects.push(created)
        boardsByProject[PROJECT_CREATED] = [{ id: BOARD_ENG, name: 'Engineering', key: 'ENG' }]
        return { structuredContent: created }
      }
      if (name === 'get_project_context') {
        const projectId = typeof args['project_id'] === 'string' ? args['project_id'] : ''
        return {
          structuredContent: {
            project_id: projectId,
            boards: boardsByProject[projectId] ?? [],
          },
        }
      }
      if (name === 'list_tasks') {
        const boardId = typeof args['board_id'] === 'string' ? args['board_id'] : BOARD_ENG
        return {
          structuredContent: {
            board: {
              id: boardId,
              name: 'Engineering',
              key: 'ENG',
              roles: ['developer', 'reviewer'],
              stage_order: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'],
              statuses: {
                Backlog: { kind: 'waiting', role: null },
                Ready: { kind: 'claimable', role: 'developer' },
                'In progress': { kind: 'working', role: 'developer' },
                'In review': { kind: 'claimable', role: 'reviewer' },
                Done: { kind: 'completed', role: null },
              },
            },
            items: [
              {
                id: 't1',
                key: 'ENG-1',
                title: 'First onboarding task',
                status: 'Ready',
                role: 'developer',
              },
            ],
          },
        }
      }
      return {}
    }),
  )
}

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'bypass' })
})

afterEach(() => {
  server.resetHandlers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

afterAll(() => {
  server.close()
})

describe('onboarding helpers & Ready card rendering', () => {
  it('matches normalized repo names and orders sign-in methods by SSH/headless environment', () => {
    expect(normalizeProjectMatchName('supersonic-cli')).toBe('supersoniccli')
    expect(
      findRepoMatchedProjectIndex(
        [
          { id: PROJECT_OTHER, name: 'Marketing' },
          { id: PROJECT_MATCH, name: 'Supersonic CLI' },
        ],
        '/tmp/workspace/supersonic-cli',
      ),
    ).toBe(1)

    expect(buildSignInMethodOptions(false).map((m) => m.value)).toEqual([
      'loopback',
      'device',
      'api_key',
    ])
    expect(buildSignInMethodOptions(true).map((m) => m.value)).toEqual([
      'device',
      'loopback',
      'api_key',
    ])
  })

  it('renders Ready card with canonical agent order, status badges, and width clamping at 120/52/42', () => {
    const summary = formatReadyAgentsSummary([
      {
        id: 'claude-code',
        displayName: 'Claude Code',
        binary: 'claude',
        installed: true,
        mcpConfigured: true,
        isCustom: false,
      },
      {
        id: 'codex',
        displayName: 'Codex',
        binary: 'codex',
        installed: true,
        mcpConfigured: false,
        isCustom: false,
      },
      {
        id: 'antigravity',
        displayName: 'Antigravity',
        binary: 'agy',
        installed: false,
        mcpConfigured: false,
        isCustom: false,
      },
      {
        id: 'pi',
        displayName: 'Pi',
        binary: 'pi',
        installed: true,
        mcpConfigured: false,
        isCustom: false,
      },
      {
        id: 'opencode',
        displayName: 'OpenCode',
        binary: 'opencode',
        installed: false,
        mcpConfigured: false,
        isCustom: false,
      },
    ])
    expect(summary).toEqual([
      { displayName: 'Claude Code', badge: 'MCP ✓', tone: 'teal' },
      { displayName: 'Codex', badge: 'needs setup', tone: 'amber' },
      { displayName: 'Pi', badge: 'CLI+Skills', tone: 'teal' },
    ])

    for (const theme of ['dark', 'light'] as const) {
      for (const width of [120, 52, 42]) {
        const palette = createTuiPalette('truecolor', theme)
        const lines = renderReadyCardLines({
          projectName: 'Supersonic',
          boardName: 'Engineering',
          boardKey: 'ENG',
          agents: summary,
          width,
          palette,
        })
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        const plain = lines.map(stripAnsi).join('\n')
        expect(plain).toContain('Linked Supersonic / Engineering')
        expect(plain).toContain('Claude Code')
        expect(plain).toContain('MCP ✓')
        expect(plain).toContain('needs setup')
        expect(plain).toContain('CLI+Skills')
      }
    }
  })
})

describe('ENG-279 end-to-end interactive onboarding flows', () => {
  it('Scenario 1: unauthenticated interactive supersonic -> Step 1 inline API key sign-in -> Step 2 link -> Step 3 Ready -> TUI launch', async () => {
    const configDir = makeTempDir('supersonic-cfg-')
    const cacheDir = makeTempDir('supersonic-cache-')
    const homeDir = makeTempDir('supersonic-home-')
    const parentDir = makeTempDir('supersonic-repos-')
    const repoDir = join(parentDir, 'supersonic')
    mkdirSync(repoDir, { recursive: true })

    installMockSupersonicServer({
      projects: [
        { id: PROJECT_OTHER, name: 'Marketing' },
        { id: PROJECT_MATCH, name: 'Supersonic' },
      ],
      boardsByProject: {
        [PROJECT_MATCH]: [{ id: BOARD_ENG, name: 'Engineering', key: 'ENG' }],
      },
    })

    const tty = makeRawTty(100, 30)
    const cliPromise = runCli([], {
      cwd: repoDir,
      configDir,
      cacheDir,
      homeDir,
      env: { PATH: '', TERM: 'xterm-256color', COLORTERM: 'truecolor' },
      stdin: tty.input,
      stdout: tty.output,
      isBinaryInstalled: (bin) => bin === 'claude' || bin === 'pi',
    })

    // Step 1: First-time setup (1/2) -> choose option 3 (API key)
    await tty.waitForOutput('First-time setup')
    tty.input.write('3')

    // Paste API key
    await tty.waitForOutput('Paste your Supersonic API key')
    tty.input.write('sup_test_onboarding_key_999\r')

    // Step 2: Link workspace (2/2) -> Supersonic is pre-highlighted via repo-name match! Press Enter once.
    await tty.waitForOutput('matched repo name')
    tty.input.write('\r')

    // Single board (Engineering) auto-skipped -> Step 3 Ready card!
    await tty.waitForOutput('Open TUI board')
    expect(stripAnsi(tty.readOutput())).toContain('Linked Supersonic / Engineering [ENG]')
    expect(stripAnsi(tty.readOutput())).toContain('.supersonic/config.json')
    expect(stripAnsi(tty.readOutput())).toContain('Claude Code')
    expect(stripAnsi(tty.readOutput())).toContain('Pi')
    expect(stripAnsi(tty.readOutput())).toContain('CLI+Skills')

    // Press Enter to launch live TUI, then 'q' to quit TUI cleanly
    tty.input.write('\r')
    await tty.waitForOutput('ENG-1')
    tty.input.write('q')

    const res = await cliPromise
    expect(res.exitCode).toBe(0)
    expect(tty.input.isRaw).toBe(false)

    // Verify credentials and .supersonic/config.json persisted cleanly
    expect(existsSync(credentialsFilePath(configDir))).toBe(true)
    const savedConfig = JSON.parse(readFileSync(join(repoDir, PROJECT_CONFIG_FILENAME), 'utf8'))
    expect(savedConfig).toEqual({
      project_id: PROJECT_MATCH,
      board_id: BOARD_ENG,
    })
    // Secret API key was never echoed to terminal
    expect(tty.readOutput()).not.toContain('sup_test_onboarding_key_999')
  })

  it('Scenario 2: authenticated without .supersonic/config.json -> single project+board auto-linked -> Step 3 [a] configures agent -> TUI', async () => {
    const configDir = makeTempDir('supersonic-cfg-')
    const cacheDir = makeTempDir('supersonic-cache-')
    const homeDir = makeTempDir('supersonic-home-')
    const repoDir = makeTempDir('supersonic-repo-')

    saveCredential(
      {
        kind: 'oauth',
        server_url: DEFAULT_SERVER_URL,
        access_token: 'oauth-token-123',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )

    installMockSupersonicServer({
      projects: [{ id: PROJECT_MATCH, name: 'Supersonic' }],
      boardsByProject: {
        [PROJECT_MATCH]: [{ id: BOARD_ENG, name: 'Engineering', key: 'ENG' }],
      },
    })

    const tty = makeRawTty(100, 30)
    const cliPromise = runCli(['tui'], {
      cwd: repoDir,
      configDir,
      cacheDir,
      homeDir,
      env: { PATH: '', TERM: 'xterm-256color', COLORTERM: 'truecolor' },
      stdin: tty.input,
      stdout: tty.output,
      isBinaryInstalled: (bin) => bin === 'claude',
      setupRunCommand: async () => ({
        ok: true,
        exitCode: 0,
        stdout: 'skills installed',
        stderr: '',
      }),
    })

    // Single project + single board inferred & auto-saved -> straight to Step 3 Ready card
    await tty.waitForOutput('Open TUI board')
    expect(existsSync(join(repoDir, PROJECT_CONFIG_FILENAME))).toBe(true)

    // Press 'a' to run inline agent setup, then launches TUI
    tty.input.write('a')
    await tty.waitForOutput('ENG-1')
    tty.input.write('q')

    const res = await cliPromise
    expect(res.exitCode).toBe(0)
    // Verify .mcp.json was written by inline `supersonic agent setup`
    expect(existsSync(join(repoDir, '.mcp.json'))).toBe(true)
  })

  it('Scenario 3: zero-project empty state -> inline + Create a new project… via /mcp create_project', async () => {
    const configDir = makeTempDir('supersonic-cfg-')
    const cacheDir = makeTempDir('supersonic-cache-')
    const homeDir = makeTempDir('supersonic-home-')
    const parentDir = makeTempDir('supersonic-repos-')
    const repoDir = join(parentDir, 'brand-new-app')
    mkdirSync(repoDir, { recursive: true })

    saveCredential(
      {
        kind: 'oauth',
        server_url: DEFAULT_SERVER_URL,
        access_token: 'oauth-token-new',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )

    installMockSupersonicServer({
      projects: [],
      boardsByProject: {},
    })

    const tty = makeRawTty(100, 30)
    const cliPromise = runCli(['tui'], {
      cwd: repoDir,
      configDir,
      cacheDir,
      homeDir,
      env: { PATH: '', TERM: 'xterm-256color', COLORTERM: 'truecolor' },
      stdin: tty.input,
      stdout: tty.output,
      isBinaryInstalled: () => false,
    })

    // Empty state CTA: Create a new project…
    await tty.waitForOutput('Create a new project')
    tty.input.write('\r')

    // Pre-filled with current directory name (brand-new-app); press Enter to accept default
    await tty.waitForOutput('Project name')
    tty.input.write('\r')

    // Ready card -> Enter -> TUI -> q
    await tty.waitForOutput('Open TUI board')
    expect(stripAnsi(tty.readOutput())).toContain('brand-new-app')
    tty.input.write('\r')
    await tty.waitForOutput('ENG-1')
    tty.input.write('q')

    const res = await cliPromise
    expect(res.exitCode).toBe(0)
    const savedConfig = JSON.parse(readFileSync(join(repoDir, PROJECT_CONFIG_FILENAME), 'utf8'))
    expect(savedConfig).toEqual({
      project_id: PROJECT_CREATED,
      board_id: BOARD_ENG,
    })
  })

  it('Scenario 3b: selected-projects-only API key forbidden on create_project offers web URL & OAuth recovery', async () => {
    const configDir = makeTempDir('supersonic-cfg-')
    const cacheDir = makeTempDir('supersonic-cache-')
    const homeDir = makeTempDir('supersonic-home-')
    const repoDir = makeTempDir('supersonic-repo-')
    const openedUrls: string[] = []

    saveCredential(
      {
        kind: 'api_key',
        server_url: DEFAULT_SERVER_URL,
        access_token: 'scoped-api-key',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )

    installMockSupersonicServer({
      projects: [],
      boardsByProject: {},
      forbidCreateProject: true,
    })

    const tty = makeRawTty(100, 30)
    const cliPromise = runCli(['tui'], {
      cwd: repoDir,
      configDir,
      cacheDir,
      homeDir,
      env: { PATH: '', TERM: 'xterm-256color' },
      platform: 'darwin',
      stdin: tty.input,
      stdout: tty.output,
      openBrowser: (url) => {
        openedUrls.push(url)
      },
    })

    await tty.waitForOutput('Create a new project')
    tty.input.write('\r')
    await tty.waitForOutput('Project name')
    tty.input.write('\r')

    await tty.waitForOutput('Project creation restricted')
    expect(stripAnsi(tty.readOutput())).toContain(`${DEFAULT_SERVER_URL}/projects`)
    // Press Enter to open web app
    tty.input.write('\r')

    const res = await cliPromise
    expect(res.exitCode).toBe(1)
    expect(openedUrls).toEqual([`${DEFAULT_SERVER_URL}/projects`])
    expect(res.stderr).toContain('scoped to selected projects')
  })

  it('Scenario 4: corrupt credentials.json shows clean recovery prompt in interactive mode and clean JSON in --json mode (no raw ZodError)', async () => {
    const configDir = makeTempDir('supersonic-cfg-')
    const cacheDir = makeTempDir('supersonic-cache-')
    const homeDir = makeTempDir('supersonic-home-')
    const repoDir = makeTempDir('supersonic-repo-')
    saveProjectConfig(repoDir, { project_id: PROJECT_MATCH, board_id: BOARD_ENG })

    writeFileSync(
      credentialsFilePath(configDir),
      JSON.stringify({ default_server_url: 'not-a-url', servers: 'bad' }),
      'utf8',
    )

    // 4a. Non-TTY --json mode: clean structured error, NO raw ZodError stack/array dump
    const jsonRes = await runCli(['tui', '--json'], {
      cwd: repoDir,
      configDir,
      cacheDir,
      homeDir,
      env: { PATH: '' },
    })
    expect(jsonRes.exitCode).toBe(1)
    const jsonErr = z
      .object({ error: z.object({ code: z.string(), message: z.string() }) })
      .parse(JSON.parse(jsonRes.stderr))
    expect(jsonErr.error.code).toBe('corrupt_credentials')
    expect(jsonErr.error.message).toContain('supersonic login')
    expect(jsonRes.stderr).not.toContain('ZodError')

    // 4b. Interactive TTY mode: offers recovery -> Sign in again -> API key -> Ready -> TUI
    installMockSupersonicServer({
      projects: [{ id: PROJECT_MATCH, name: 'Supersonic' }],
      boardsByProject: {
        [PROJECT_MATCH]: [{ id: BOARD_ENG, name: 'Engineering', key: 'ENG' }],
      },
    })

    const tty = makeRawTty(100, 30)
    const cliPromise = runCli(['tui'], {
      cwd: repoDir,
      configDir,
      cacheDir,
      homeDir,
      env: { PATH: '', TERM: 'xterm-256color' },
      stdin: tty.input,
      stdout: tty.output,
      isBinaryInstalled: () => false,
    })

    await tty.waitForOutput('Credentials issue')
    expect(stripAnsi(tty.readOutput())).not.toContain('ZodError')
    tty.input.write('\r') // Sign in again

    await tty.waitForOutput('First-time setup')
    tty.input.write('3') // API key

    await tty.waitForOutput('Paste your Supersonic API key')
    tty.input.write('sup_recovered_key_456\r')

    await tty.waitForOutput('Open TUI board')
    tty.input.write('\r')
    await tty.waitForOutput('ENG-1')
    tty.input.write('q')

    const res = await cliPromise
    expect(res.exitCode).toBe(0)
  })

  it('Scenario 5: strict non-TTY / --json / NO_COLOR safety & returning user skips onboarding', async () => {
    const configDir = makeTempDir('supersonic-cfg-')
    const cacheDir = makeTempDir('supersonic-cache-')
    const homeDir = makeTempDir('supersonic-home-')
    const repoDir = makeTempDir('supersonic-repo-')

    // Unauthenticated --json returns exact exit code 1 + not_authenticated
    const unauthJson = await runCli(['tui', '--json'], {
      cwd: repoDir,
      configDir,
      cacheDir,
      homeDir,
      env: { PATH: '', NO_COLOR: '1' },
    })
    expect(unauthJson.exitCode).toBe(1)
    expect(JSON.parse(unauthJson.stderr)).toEqual({
      error: {
        code: 'not_authenticated',
        message: `Not signed in to ${DEFAULT_SERVER_URL}. Run "supersonic login" first.`,
      },
    })

    // Returning user with credentials + .supersonic/config.json skips onboarding completely
    saveCredential(
      {
        kind: 'oauth',
        server_url: DEFAULT_SERVER_URL,
        access_token: 'returning-token',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )
    saveProjectConfig(repoDir, { project_id: PROJECT_MATCH, board_id: BOARD_ENG })
    installMockSupersonicServer({
      projects: [{ id: PROJECT_MATCH, name: 'Supersonic' }],
      boardsByProject: {
        [PROJECT_MATCH]: [
          { id: BOARD_ENG, name: 'Engineering', key: 'ENG' },
          { id: BOARD_PRD, name: 'Product', key: 'PRD' },
        ],
      },
    })

    const tty = makeRawTty(100, 30)
    const cliPromise = runCli(['tui'], {
      cwd: repoDir,
      configDir,
      cacheDir,
      homeDir,
      env: { PATH: '', TERM: 'xterm-256color', NO_COLOR: '1' },
      stdin: tty.input,
      stdout: tty.output,
    })

    // Should land straight on the TUI board without any onboarding screens
    await tty.waitForOutput('ENG-1')
    const out = stripAnsi(tty.readOutput())
    expect(out).not.toContain('First-time setup')
    expect(out).not.toContain('Link workspace')
    expect(out).not.toContain('Open TUI board')
    tty.input.write('q')

    const res = await cliPromise
    expect(res.exitCode).toBe(0)
  })

  it('exits cleanly with restored raw mode on Esc during Step 1 onboarding', async () => {
    const configDir = makeTempDir('supersonic-cfg-')
    const cacheDir = makeTempDir('supersonic-cache-')
    const homeDir = makeTempDir('supersonic-home-')
    const repoDir = makeTempDir('supersonic-repo-')

    const tty = makeRawTty(52, 24)
    const cliPromise = runCli(['tui'], {
      cwd: repoDir,
      configDir,
      cacheDir,
      homeDir,
      env: { PATH: '', TERM: 'xterm-256color', SSH_CONNECTION: '1.2.3.4 22 5.6.7.8 22' },
      stdin: tty.input,
      stdout: tty.output,
    })

    await tty.waitForOutput('First-time setup')
    expect(stripAnsi(tty.readOutput())).toContain('Device code')
    tty.input.write('\u001b')

    const res = await cliPromise
    expect(res.exitCode).toBe(0)
    expect(res.stderr).toBe('')
    expect(tty.input.isRaw).toBe(false)
    expect(tty.readOutput()).toContain('\u001b[?25h')
  })

  it('Step 3 [r] opens the native in-TUI Runner Setup screen cleanly', async () => {
    const configDir = makeTempDir('supersonic-cfg-')
    const cacheDir = makeTempDir('supersonic-cache-')
    const homeDir = makeTempDir('supersonic-home-')
    const repoDir = makeTempDir('supersonic-repo-')

    saveCredential(
      {
        kind: 'oauth',
        server_url: DEFAULT_SERVER_URL,
        access_token: 'runner-handoff-token',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )
    installMockSupersonicServer({
      projects: [{ id: PROJECT_MATCH, name: 'Supersonic' }],
      boardsByProject: {
        [PROJECT_MATCH]: [{ id: BOARD_ENG, name: 'Engineering', key: 'ENG' }],
      },
    })

    const tty = makeRawTty(100, 30)
    const cliPromise = runCli(['tui'], {
      cwd: repoDir,
      configDir,
      cacheDir,
      homeDir,
      env: { PATH: '', TERM: 'xterm-256color' },
      stdin: tty.input,
      stdout: tty.output,
      isBinaryInstalled: (bin) => bin === 'codex',
    })

    // Single project + single board auto-links and lands directly on Step 3: Ready handoff
    await tty.waitForOutput('Set up autonomous runner')
    tty.input.write('r')

    // Native in-TUI Runner Setup screen should open directly inside the TUI frame (nothing auto-enabled)
    await tty.waitForOutput('Runner Setup')
    tty.input.write(' ') // Enable board
    tty.input.write('j') // Move to developer role
    tty.input.write(' ') // Enable developer role
    tty.input.write('s') // Save only and return to the board
    await tty.waitForOutput('Saved runner roles')
    tty.input.write('q') // quit TUI cleanly

    const res = await cliPromise
    expect(res.exitCode).toBe(0)
    expect(res.stderr).toBe('')
  })
})
