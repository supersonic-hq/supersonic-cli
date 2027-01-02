import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  CLI_OTA_BUSY_CODE,
  CLI_OTA_BUSY_MESSAGE,
  GITHUB_RELEASES_DOWNLOAD_BASE,
  GITHUB_RELEASES_LATEST_URL,
  GITHUB_REPO,
  OFFICIAL_SKILLS_SOURCE,
  SKILLS_UPSTREAM_COMMIT_URL,
  SkillsUpdateCommandJsonSchema,
  UpdateCommandJsonSchema,
  LOCAL_CONFIG_FILENAME,
  getLastAccessedBoardId,
  loadUpdateState,
  loadWorkspaceConfig,
  resolveBoardRunnerRoles,
  resolveOtaCacheDir,
  saveCredential,
  saveLastAccessedBoardId,
  saveLocalConfig,
  saveProjectConfig,
  saveUpdateState,
  stripAnsi,
  visibleWidth,
  SUPERSONIC_VERSION,
  type AgentLaunchSpec,
  type CliAutoUpdateOptions,
} from '@supersonic/core'
import { FakeBoard, FakeProject } from '@supersonic/core/testing/fake-board'
import {
  createMcpHandler,
  createSupersonicHandlers,
  createTestServer,
} from '@supersonic/core/testing/msw'
import { http, HttpResponse, passthrough } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  TuiBoardSnapshotJsonSchema,
  TuiCalendarSnapshotJsonSchema,
  TuiDocsSnapshotJsonSchema,
  runCli,
} from './cli'

const TEST_SERVER = 'https://cli.supersonic.test'
const TEST_MCP = `${TEST_SERVER}/mcp`
const server = createTestServer()
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-cli-'))
  tempDirs.push(dir)
  return dir
}

function makeGitTempDir(): string {
  const dir = makeTempDir()
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
  return dir
}

function resolveDefaultProjectBoardTool(
  body: { method: string; params?: Record<string, unknown> | undefined },
  projectId: string,
  boardId: string,
): Record<string, unknown> | undefined {
  if (body.method !== 'tools/call') {
    return undefined
  }
  const name = body.params?.['name']
  if (name === 'list_projects') {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ projects: [{ id: projectId, name: 'Supersonic' }] }),
        },
      ],
    }
  }
  if (name === 'get_project_context') {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            project_id: projectId,
            boards: [{ id: boardId, name: 'Engineering', key: 'ENG', archived: false }],
            archived_boards: [],
          }),
        },
      ],
    }
  }
  return undefined
}

function makeMockTty(columns: number, rows: number) {
  const rawCalls: boolean[] = []
  const ttyIn = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: (mode: boolean) => {
      rawCalls.push(mode)
    },
  })
  const chunks: string[] = []
  const ttyOut = Object.assign(new PassThrough(), {
    isTTY: true,
    columns,
    rows,
  })
  ttyOut.on('data', (c: Buffer) => {
    chunks.push(c.toString('utf8'))
  })
  return { ttyIn, ttyOut, rawCalls, chunks }
}

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' })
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

describe('runCli', () => {
  it('prints help text for --help and empty args in non-TTY, and rejects removed runner command cleanly', async () => {
    const result = await runCli([])
    expect(result.exitCode).toBe(0)
    expect(SUPERSONIC_VERSION).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
    expect(result.stdout).toContain(`supersonic ${SUPERSONIC_VERSION}`)
    expect(result.stdout).toContain('projects')
    expect(result.stdout).toContain('boards')
    expect(result.stdout).toContain('tasks')
    expect(result.stdout).toContain('docs')
    expect(result.stdout).toContain('search')
    expect(result.stdout).toContain('agent')
    expect(result.stdout).toContain('login')
    expect(result.stdout).toContain('mcp')
    expect(result.stdout).toContain('tui')
    expect(result.stdout).not.toContain('\n  runner ')

    const removedRunner = await runCli(['runner'])
    expect(removedRunner.exitCode).toBe(1)
    expect(removedRunner.stderr).toContain('Unknown command: runner')
  })

  it('prints version for --version', async () => {
    const result = await runCli(['--version'])
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(`${SUPERSONIC_VERSION}\n`)
  })

  it('returns exitCode 1 for unknown commands', async () => {
    const result = await runCli(['unknown'])
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('Unknown command: unknown')
  })

  it('prints subcommand help for login, status, and mcp without triggering side effects', async () => {
    const loginHelp = await runCli(['login', '--help'])
    expect(loginHelp.exitCode).toBe(0)
    expect(loginHelp.stdout).toContain('Usage:\n  supersonic login [options]')
    expect(loginHelp.stdout).toContain('--api-key-stdin')

    const statusHelp = await runCli(['status', '-h'])
    expect(statusHelp.exitCode).toBe(0)
    expect(statusHelp.stdout).toContain('Usage:\n  supersonic status [options]')

    const mcpHelp = await runCli(['mcp', '--help'])
    expect(mcpHelp.exitCode).toBe(0)
    expect(mcpHelp.stdout).toContain('Usage:\n  supersonic mcp [options]')
    expect(mcpHelp.stdout).toContain('--run-id')
  })

  it('supports login --api-key, status, mcp stdio bridge, tui --once, and runner --once via MSW', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeGitTempDir()
    const homeDir = makeTempDir()

    saveProjectConfig(workspaceDir, {
      project_id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
      board_id: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
    })

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'initialize') {
          return { protocolVersion: '2025-11-25', capabilities: {} }
        }
        const meta = resolveDefaultProjectBoardTool(
          body,
          '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
          'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
        )
        if (meta) {
          return meta
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  board: {
                    id: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
                    name: 'Engineering',
                    key: 'ENG',
                    roles: ['developer'],
                    stage_order: ['Ready'],
                    statuses: { Ready: { kind: 'claimable', role: null } },
                  },
                  project: {
                    id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
                    name: 'Supersonic',
                  },
                  items: [
                    {
                      id: 't-1',
                      key: 'ENG-1',
                      title: 'First task',
                      status: 'Ready',
                      role: 'developer',
                      assignee_kind: 'role',
                    },
                  ],
                  next: null,
                  total: 1,
                }),
              },
            ],
          }
        }
        if (body.method === 'events/poll') {
          return { events: [], cursor: 'c-1', hasMore: false }
        }
        return {}
      }, TEST_MCP),
    )

    // 1. login --api-key
    const loginRes = await runCli(
      ['login', '--api-key', 'sup_cli_token_1234', '--server', TEST_SERVER],
      {
        configDir,
      },
    )
    expect(loginRes.exitCode).toBe(0)
    expect(loginRes.stdout).toContain('Signed in to')
    expect(loginRes.stdout).not.toContain('sup_cli_token_1234')

    // 2. status (human + --json)
    const statusRes = await runCli(['status'], { configDir, cwd: workspaceDir, homeDir })
    expect(statusRes.exitCode).toBe(0)
    expect(statusRes.stdout).toContain('Auth: signed in')
    expect(statusRes.stdout).toContain('Claude Code')

    const statusJsonRes = await runCli(['status', '--json'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
    })
    expect(statusJsonRes.exitCode).toBe(0)
    expect(statusJsonRes.stderr).toBe('')
    const statusJson = z
      .object({
        schema_version: z.number(),
        server_url: z.string(),
        auth: z.object({
          status: z.string(),
          signed_in: z.boolean(),
          kind: z.string(),
          token_preview: z.string(),
        }),
        project: z.object({
          configured: z.boolean(),
          project_id: z.string().nullable(),
        }),
        mcp_clients: z.array(z.object({ client_id: z.string() })),
        skills: z.object({ any_outdated: z.boolean() }),
      })
      .parse(JSON.parse(statusJsonRes.stdout))
    expect(statusJson.schema_version).toBe(1)
    expect(statusJson.server_url).toBe(TEST_SERVER)
    expect(statusJson.auth.status).toBe('signed_in')
    expect(statusJson.auth.signed_in).toBe(true)
    expect(statusJson.auth.kind).toBe('api_key')
    expect(statusJson.auth.token_preview).not.toContain('sup_cli_token_1234')
    expect(statusJson.project.configured).toBe(true)
    expect(statusJson.mcp_clients.some((c) => c.client_id === 'claude-code')).toBe(true)
    expect(statusJson.skills.any_outdated).toBe(false)

    // 3. mcp stdio bridge
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const bridgeChunks: string[] = []
    stdout.on('data', (c: Buffer) => {
      bridgeChunks.push(c.toString('utf8'))
    })
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })}\n`)
    stdin.end()

    const mcpRes = await runCli(['mcp', '--run-id', 'run-cli-1'], {
      configDir,
      stdin,
      stdout,
    })
    expect(mcpRes.exitCode).toBe(0)
    expect(bridgeChunks.join('')).toContain('2025-11-25')

    // 4. tui --once
    const tuiRes = await runCli(['tui', '--once'], {
      configDir,
      cwd: workspaceDir,
    })
    expect(tuiRes.exitCode).toBe(0)
    expect(tuiRes.stdout).toContain('S U P E R S O N I C')
    expect(tuiRes.stdout).toContain('Cockpit')
    expect(tuiRes.stdout).toContain('ENG-1')

    // 5. runner --once (fallback poll)
    saveLocalConfig(workspaceDir, {
      runner: {
        cooldown_ms: 30_000,
        boards: {
          'c4a60829-f2ef-41bc-a26e-80e4ba66c873': {
            roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
          },
        },
      },
    })
    server.use(
      ...createSupersonicHandlers((body) => {
        const meta = resolveDefaultProjectBoardTool(
          body,
          '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
          'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
        )
        if (meta) {
          return meta
        }
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        return { events: [], cursor: 'c-1', hasMore: false }
      }, TEST_MCP),
    )

    const runnerRes = await runCli(['tui', '--run', '--once'], {
      configDir,
      cwd: workspaceDir,
    })
    expect(runnerRes.exitCode).toBe(0)
  })

  it('returns clear errors when unauthenticated for mcp and tui (including --run --once)', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()

    const mcpRes = await runCli(['mcp'], { configDir })
    expect(mcpRes.exitCode).toBe(1)
    expect(mcpRes.stderr).toContain('Not signed in')

    const tuiRes = await runCli(['tui', '--once'], { configDir, cwd: workspaceDir })
    expect(tuiRes.exitCode).toBe(1)
    expect(tuiRes.stderr).toContain('Not signed in')

    const runnerRes = await runCli(['tui', '--run', '--once'], {
      configDir,
      cwd: workspaceDir,
    })
    expect(runnerRes.exitCode).toBe(1)
    expect(runnerRes.stderr).toContain('Not signed in')
  })

  it('defaults SSH/headless login to RFC 8628 device code flow without invoking local browser', async () => {
    const configDir = makeTempDir()
    const openedUrls: string[] = []

    server.use(
      http.get(`${TEST_SERVER}/.well-known/oauth-authorization-server`, () =>
        HttpResponse.json({
          issuer: TEST_SERVER,
          registration_endpoint: `${TEST_SERVER}/api/mcp/register`,
          authorization_endpoint: `${TEST_SERVER}/authorize`,
          device_authorization_endpoint: `${TEST_SERVER}/api/mcp/device`,
          token_endpoint: `${TEST_SERVER}/oauth/token`,
          scopes_supported: ['mcp'],
        }),
      ),
      http.post(`${TEST_SERVER}/api/mcp/register`, () =>
        HttpResponse.json({ client_id: 'cli-ssh-device' }, { status: 201 }),
      ),
      http.post(`${TEST_SERVER}/api/mcp/device`, () =>
        HttpResponse.json({
          device_code: 'ssh-dev-code',
          user_code: 'SSH1-9876',
          verification_uri: `${TEST_SERVER}/device`,
          verification_uri_complete: `${TEST_SERVER}/device?user_code=SSH1-9876`,
          expires_in: 600,
          interval: 1,
        }),
      ),
      http.post(`${TEST_SERVER}/oauth/token`, () =>
        HttpResponse.json({
          access_token: 'oauth_tok_ssh_device_1234',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'mcp',
        }),
      ),
    )

    const result = await runCli(['login', '--server', TEST_SERVER], {
      configDir,
      env: { SSH_CONNECTION: '192.168.1.10 51234 192.168.1.20 22' },
      platform: 'linux',
      openBrowser: (url) => {
        openedUrls.push(url)
      },
    })

    expect(result.exitCode).toBe(0)
    expect(openedUrls).toEqual([])
    expect(result.stdout).toContain('SSH session detected; using RFC 8628 device code login.')
    expect(result.stdout).toContain(`${TEST_SERVER}/device`)
    expect(result.stdout).toContain('Enter code: SSH1-9876')
    expect(result.stdout).toContain(`\u001b]8;;${TEST_SERVER}/device\u001b\\`)
    expect(result.stdout).toContain('via OAuth device flow')
  })

  it('supports login via SUPERSONIC_API_KEY env var and --api-key - from stdin', async () => {
    const configDirEnv = makeTempDir()
    const configDirStdin = makeTempDir()
    const seenTokens: string[] = []

    server.use(
      ...createSupersonicHandlers((body, request) => {
        if (body.method === 'initialize') {
          seenTokens.push(request.headers.get('authorization') ?? '')
          return { protocolVersion: '2025-11-25', capabilities: {} }
        }
        return {}
      }, TEST_MCP),
    )

    const envRes = await runCli(['login', '--server', TEST_SERVER], {
      configDir: configDirEnv,
      env: { SSH_TTY: '/dev/pts/1', SUPERSONIC_API_KEY: 'sup_env_secret_1111' },
      platform: 'linux',
    })
    expect(envRes.exitCode).toBe(0)
    expect(envRes.stdout).toContain('using API key')
    expect(envRes.stdout).not.toContain('sup_env_secret_1111')

    const stdin = new PassThrough()
    stdin.end('sup_stdin_secret_2222\n')
    const stdinRes = await runCli(['login', '--api-key', '-', '--server', TEST_SERVER], {
      configDir: configDirStdin,
      stdin,
      env: {},
      platform: 'linux',
    })
    expect(stdinRes.exitCode).toBe(0)
    expect(stdinRes.stdout).toContain('using API key')
    expect(stdinRes.stdout).not.toContain('sup_stdin_secret_2222')
    expect(seenTokens).toEqual(['Bearer sup_env_secret_1111', 'Bearer sup_stdin_secret_2222'])
  })

  it('supports pinned --callback-port with exact ssh -L forwarding hint in SSH sessions', async () => {
    const configDir = makeTempDir()
    const openedUrls: string[] = []
    const freePort = await new Promise<number>((resolvePort, rejectPort) => {
      const probe = createServer()
      probe.once('error', rejectPort)
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address()
        if (!addr || typeof addr === 'string') {
          rejectPort(new Error('no port'))
          return
        }
        const port = addr.port
        probe.close(() => {
          resolvePort(port)
        })
      })
    })

    server.use(
      http.get(`http://127.0.0.1:${String(freePort)}/callback`, () => passthrough()),
      http.get(`${TEST_SERVER}/.well-known/oauth-authorization-server`, () =>
        HttpResponse.json({
          issuer: TEST_SERVER,
          registration_endpoint: `${TEST_SERVER}/api/mcp/register`,
          authorization_endpoint: `${TEST_SERVER}/authorize`,
          token_endpoint: `${TEST_SERVER}/oauth/token`,
          scopes_supported: ['mcp'],
        }),
      ),
      http.post(`${TEST_SERVER}/api/mcp/register`, () =>
        HttpResponse.json({ client_id: 'cli-ssh-loopback' }, { status: 201 }),
      ),
      http.post(`${TEST_SERVER}/oauth/token`, () =>
        HttpResponse.json({
          access_token: 'oauth_tok_ssh_loopback_5555',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'mcp',
        }),
      ),
    )

    const liveOut = new PassThrough()
    const liveChunks: string[] = []
    let callbackTriggered = false
    liveOut.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      liveChunks.push(text)
      const start = text.indexOf('https://cli.supersonic.test/authorize?')
      if (start !== -1 && !callbackTriggered) {
        callbackTriggered = true
        const rest = text.slice(start)
        const end = rest.indexOf('\u001b')
        const urlStr = (end === -1 ? rest : rest.slice(0, end)).trim()
        const parsed = new URL(urlStr)
        const redirectUri = parsed.searchParams.get('redirect_uri')!
        const state = parsed.searchParams.get('state')!
        void fetch(`${redirectUri}?code=ssh-loop-code&state=${encodeURIComponent(state)}`)
      }
    })

    const res = await runCli(
      ['login', '--server', TEST_SERVER, '--callback-port', String(freePort)],
      {
        configDir,
        env: { SSH_CLIENT: '10.0.0.1 40000 22' },
        platform: 'linux',
        stdout: liveOut,
        openBrowser: (url) => {
          openedUrls.push(url)
        },
      },
    )

    const streamed = liveChunks.join('')
    expect(res.exitCode).toBe(0)
    expect(openedUrls).toEqual([])
    expect(streamed).toContain(`ssh -L 127.0.0.1:${String(freePort)}:127.0.0.1:${String(freePort)}`)
    expect(streamed).toContain('\u001b]8;;https://cli.supersonic.test/authorize?')
    expect(res.stdout).toContain('via OAuth browser flow')
    expect(res.stdout).not.toContain('ssh -L')
    expect(res.stdout).not.toContain('https://cli.supersonic.test/authorize?')

    const badPortRes = await runCli(['login', '--callback-port', 'not-a-port'], {
      configDir,
      env: {},
    })
    expect(badPortRes.exitCode).toBe(1)
    expect(badPortRes.stderr).toContain('Invalid --callback-port')
  })

  it('prints authorize URL and --device hint to stdout before awaiting callback during local loopback login', async () => {
    const configDir = makeTempDir()
    const freePort = await new Promise<number>((resolvePort, rejectPort) => {
      const probe = createServer()
      probe.once('error', rejectPort)
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address()
        if (!addr || typeof addr === 'string') {
          rejectPort(new Error('no port'))
          return
        }
        const port = addr.port
        probe.close(() => {
          resolvePort(port)
        })
      })
    })

    server.use(
      http.get(`http://127.0.0.1:${String(freePort)}/callback`, () => passthrough()),
      http.get(`${TEST_SERVER}/.well-known/oauth-authorization-server`, () =>
        HttpResponse.json({
          issuer: TEST_SERVER,
          registration_endpoint: `${TEST_SERVER}/api/mcp/register`,
          authorization_endpoint: `${TEST_SERVER}/authorize`,
          token_endpoint: `${TEST_SERVER}/oauth/token`,
          scopes_supported: ['mcp'],
        }),
      ),
      http.post(`${TEST_SERVER}/api/mcp/register`, () =>
        HttpResponse.json({ client_id: 'cli-local-loopback' }, { status: 201 }),
      ),
      http.post(`${TEST_SERVER}/oauth/token`, () =>
        HttpResponse.json({
          access_token: 'oauth_tok_local_loopback_9999',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'mcp',
        }),
      ),
    )

    const liveOut = new PassThrough()
    const liveChunks: string[] = []
    liveOut.on('data', (chunk: Buffer) => {
      liveChunks.push(chunk.toString('utf8'))
    })

    const openedUrls: string[] = []
    let outputBeforeOpenBrowser = ''
    const res = await runCli(
      ['login', '--server', TEST_SERVER, '--callback-port', String(freePort)],
      {
        configDir,
        env: {},
        platform: 'darwin',
        stdout: liveOut,
        openBrowser: async (url) => {
          outputBeforeOpenBrowser = liveChunks.join('')
          openedUrls.push(url)
          const parsed = new URL(url)
          const redirectUri = parsed.searchParams.get('redirect_uri')!
          const state = parsed.searchParams.get('state')!
          await fetch(`${redirectUri}?code=local-loop-code&state=${encodeURIComponent(state)}`)
        },
      },
    )

    expect(res.exitCode).toBe(0)
    expect(openedUrls).toHaveLength(1)
    const authorizeUrl = openedUrls[0]!
    expect(outputBeforeOpenBrowser).toContain(
      `Opening browser for Supersonic sign-in: ${authorizeUrl}`,
    )
    expect(outputBeforeOpenBrowser).toContain('supersonic login --device')
    expect(outputBeforeOpenBrowser).not.toContain('Signed in to')
    expect(res.stdout).toContain('via OAuth browser flow')
    expect(res.stdout).not.toContain(authorizeUrl)
  })

  it('handles --open-human-gates with OSC 8 hyperlinks over SSH and browser launch locally', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()
    saveProjectConfig(workspaceDir, {
      project_id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
      board_id: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
    })
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        access_token: 'sup_gate_tok_1234',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )

    server.use(
      ...createSupersonicHandlers((body) => {
        const meta = resolveDefaultProjectBoardTool(
          body,
          '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
          'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
        )
        if (meta) {
          return meta
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  board: {
                    id: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
                    name: 'Engineering',
                    key: 'ENG',
                    roles: ['developer'],
                    stage_order: ['Human review'],
                    statuses: { 'Human review': { kind: 'human', role: null } },
                  },
                  project: {
                    id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
                    name: 'Supersonic',
                  },
                  items: [
                    {
                      id: 't-gate-1',
                      key: 'ENG-99',
                      title: 'Approve deploy',
                      status: 'Human review',
                      role: null,
                      assignee_kind: 'human',
                      assignee_handle: 'victor',
                    },
                  ],
                  next: null,
                  total: 1,
                }),
              },
            ],
          }
        }
        return {}
      }, TEST_MCP),
    )

    const sshOpened: string[] = []
    const sshRes = await runCli(['tui', '--open-human-gates'], {
      configDir,
      cwd: workspaceDir,
      env: { SSH_CONNECTION: '10.0.0.1 1234 10.0.0.2 22' },
      platform: 'linux',
      openBrowser: (url) => {
        sshOpened.push(url)
      },
    })
    const expectedUrl = `${TEST_SERVER}/projects/1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7/tasks/t-gate-1`
    expect(sshRes.exitCode).toBe(0)
    expect(sshOpened).toEqual([])
    expect(sshRes.stdout).toContain(
      `\u001b]8;;${expectedUrl}\u001b\\Approve deploy\u001b]8;;\u001b\\`,
    )
    expect(sshRes.stdout).toContain(expectedUrl)

    const localOpened: string[] = []
    const localRes = await runCli(['tui', '--open-human-gates'], {
      configDir,
      cwd: workspaceDir,
      env: {},
      platform: 'darwin',
      openBrowser: (url) => {
        localOpened.push(url)
      },
    })
    expect(localRes.exitCode).toBe(0)
    expect(localOpened).toEqual([expectedUrl])
  })

  it('emits OSC 7501 status updates from interactive tui and runner inside SSH terminals', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeGitTempDir()
    saveProjectConfig(workspaceDir, {
      project_id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
      board_id: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
    })
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        access_token: 'sup_osc_tok_1234',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )
    saveLocalConfig(workspaceDir, {
      runner: {
        cooldown_ms: 30_000,
        boards: {
          'c4a60829-f2ef-41bc-a26e-80e4ba66c873': {
            roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
          },
        },
      },
    })

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        if (body.method === 'events/poll') {
          return { events: [], cursor: 'c-1', hasMore: false }
        }
        const meta = resolveDefaultProjectBoardTool(
          body,
          '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
          'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
        )
        if (meta) {
          return meta
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  board: {
                    id: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
                    name: 'Engineering',
                    key: 'ENG',
                    roles: ['developer'],
                    stage_order: ['Human review'],
                    statuses: { 'Human review': { kind: 'human', role: null } },
                  },
                  project: {
                    id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
                    name: 'Supersonic',
                  },
                  items: [
                    {
                      id: 't-gate-2',
                      key: 'ENG-100',
                      title: 'Review release',
                      status: 'Human review',
                      role: null,
                      assignee_kind: 'human',
                    },
                  ],
                  next: null,
                  total: 1,
                }),
              },
            ],
          }
        }
        return {}
      }, TEST_MCP),
    )

    const tuiIn = new PassThrough()
    const tuiOut = new PassThrough()
    const tuiChunks: string[] = []
    tuiOut.on('data', (c: Buffer) => {
      tuiChunks.push(c.toString('utf8'))
    })
    const openedInTui: string[] = []

    const tuiPromise = runCli(['tui'], {
      configDir,
      cwd: workspaceDir,
      env: { SSH_TTY: '/dev/pts/3' },
      platform: 'linux',
      stdin: tuiIn,
      stdout: tuiOut,
      openBrowser: (url) => {
        openedInTui.push(url)
      },
    })

    await new Promise((r) => setTimeout(r, 25))
    tuiIn.write('o')
    await new Promise((r) => setTimeout(r, 15))
    tuiIn.write('q')
    const tuiRes = await tuiPromise
    const tuiRendered = tuiChunks.join('')

    expect(tuiRes.exitCode).toBe(0)
    expect(openedInTui).toEqual([])
    expect(tuiRendered).toContain('\u001b]7501;state=blocked;task=ENG-100;reason=human_gated\u0007')
    expect(tuiRendered).toContain('\u001b]8;;https://cli.supersonic.test/projects/')
    expect(tuiRendered).toContain('\u001b]7501;state=done\u0007')

    const runnerOut = new PassThrough()
    const runnerChunks: string[] = []
    runnerOut.on('data', (c: Buffer) => {
      runnerChunks.push(c.toString('utf8'))
    })

    const runnerRes = await runCli(['tui', '--run', '--once'], {
      configDir,
      cwd: workspaceDir,
      env: { SSH_TTY: '/dev/pts/3' },
      platform: 'linux',
      stdout: runnerOut,
    })

    expect(runnerRes.exitCode).toBe(0)
    expect(runnerChunks.join('')).toContain('\u001b]7501;state=idle\u0007')
  })

  it('outputs clean validated JSON for tui --once --json with zero ANSI codes or secrets', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const secretToken = 'sup_ultra_secret_token_9876543210'
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const boardId = 'c4a60829-f2ef-41bc-a26e-80e4ba66c873'

    saveProjectConfig(workspaceDir, {
      project_id: projectId,
      board_id: boardId,
    })

    saveCredential(
      {
        kind: 'oauth',
        server_url: `${TEST_SERVER}/`,
        access_token: secretToken,
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )

    server.use(
      ...createSupersonicHandlers((body) => {
        const meta = resolveDefaultProjectBoardTool(body, projectId, boardId)
        if (meta) {
          return meta
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  board: {
                    id: boardId,
                    name: 'Engineering',
                    key: 'ENG',
                    roles: ['developer', 'reviewer'],
                    stage_order: [
                      'Backlog',
                      'Ready',
                      'In progress',
                      'In review',
                      'Human review',
                      'Done',
                    ],
                    statuses: {
                      Backlog: { kind: 'waiting', role: null },
                      Ready: { kind: 'claimable', role: null },
                      'In progress': { kind: 'working', role: null },
                      'In review': { kind: 'claimable', role: 'reviewer' },
                      'Human review': { kind: 'human', role: null },
                      Done: { kind: 'completed', role: null },
                    },
                  },
                  project: {
                    id: projectId,
                    name: 'Supersonic',
                  },
                  items: [
                    {
                      id: 't-ready',
                      key: 'ENG-10',
                      title: 'Claimable ready task',
                      status: 'Ready',
                      role: 'developer',
                      assignee_kind: 'role',
                      leased: false,
                    },
                    {
                      id: 't-working',
                      key: 'ENG-11',
                      title: 'Active leased task',
                      status: 'In progress',
                      role: 'developer',
                      assignee_kind: 'role',
                      leased: true,
                    },
                    {
                      id: 't-review',
                      key: 'ENG-12',
                      title: 'Reviewer task',
                      status: 'In review',
                      role: 'reviewer',
                      assignee_kind: 'role',
                      leased: false,
                    },
                    {
                      id: 't-human-assignee',
                      key: 'ENG-13',
                      title: 'Human assigned approval',
                      status: 'Ready',
                      role: null,
                      assignee_kind: 'human',
                      assignee_handle: 'victor',
                      leased: false,
                    },
                    {
                      id: 't-human-stage',
                      key: 'ENG-14',
                      title: 'Human review stage approval',
                      status: 'Human review',
                      role: null,
                      assignee_kind: null,
                      leased: false,
                    },
                  ],
                  next: null,
                  total: 5,
                }),
              },
            ],
          }
        }
        return {}
      }, TEST_MCP),
    )

    const result = await runCli(['tui', '--once', '--json'], {
      configDir,
      cwd: workspaceDir,
      env: { SSH_CONNECTION: '10.0.0.1 12345 10.0.0.2 22' },
      platform: 'linux',
    })

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).not.toContain('\u001b')
    expect(result.stdout).not.toContain(secretToken)
    expect(result.stdout).not.toContain('sup_ultra')
    expect(result.stdout).not.toContain('9876543210')

    const parsed = TuiBoardSnapshotJsonSchema.parse(JSON.parse(result.stdout))
    expect(parsed.schema_version).toBe(1)
    expect(parsed.server_url).toBe(TEST_SERVER)
    expect(parsed.auth).toEqual({
      signed_in: true,
      kind: 'oauth',
      server_url: TEST_SERVER,
    })
    expect(parsed.project).toEqual({
      id: projectId,
      source: 'file',
    })
    expect(parsed.board.id).toBe(boardId)
    expect(parsed.board.name).toBe('Engineering')
    expect(parsed.board.key).toBe('ENG')
    expect(parsed.board.stage_order).toEqual([
      'Backlog',
      'Ready',
      'In progress',
      'In review',
      'Human review',
      'Done',
    ])

    const byKey = new Map(parsed.tasks.map((task) => [task.key, task]))
    expect(byKey.get('ENG-10')).toEqual({
      id: 't-ready',
      key: 'ENG-10',
      title: 'Claimable ready task',
      status: 'Ready',
      stage_kind: 'claimable',
      role: 'developer',
      assignee_kind: 'role',
      assignee_handle: null,
      leased: false,
      human_gated: false,
      claimable: true,
      url: `${TEST_SERVER}/projects/${projectId}/tasks/t-ready`,
      human_gate_url: null,
    })
    expect(byKey.get('ENG-11')?.leased).toBe(true)
    expect(byKey.get('ENG-11')?.claimable).toBe(false)
    expect(byKey.get('ENG-11')?.human_gated).toBe(false)

    expect(byKey.get('ENG-12')?.claimable).toBe(true)
    expect(byKey.get('ENG-12')?.role).toBe('reviewer')

    expect(byKey.get('ENG-13')).toEqual({
      id: 't-human-assignee',
      key: 'ENG-13',
      title: 'Human assigned approval',
      status: 'Ready',
      stage_kind: 'claimable',
      role: null,
      assignee_kind: 'human',
      assignee_handle: 'victor',
      leased: false,
      human_gated: true,
      claimable: false,
      url: `${TEST_SERVER}/projects/${projectId}/tasks/t-human-assignee`,
      human_gate_url: `${TEST_SERVER}/projects/${projectId}/tasks/t-human-assignee`,
    })

    expect(byKey.get('ENG-14')?.human_gated).toBe(true)
    expect(byKey.get('ENG-14')?.claimable).toBe(false)
    expect(byKey.get('ENG-14')?.human_gate_url).toBe(
      `${TEST_SERVER}/projects/${projectId}/tasks/t-human-stage`,
    )
  })

  it('returns clean non-zero error without corrupting stdout when tui --once --json fails', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()

    const unauthRes = await runCli(['tui', '--once', '--json'], {
      configDir,
      cwd: workspaceDir,
    })
    expect(unauthRes.exitCode).toBe(1)
    expect(unauthRes.stdout).toBe('')
    expect(unauthRes.stderr).toContain('Not signed in')

    saveProjectConfig(workspaceDir, {
      project_id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
      board_id: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
    })
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        access_token: 'sup_fail_secret_1234',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )

    server.use(
      ...createSupersonicHandlers(
        () => HttpResponse.json({ error: 'unauthorized' }, { status: 401 }),
        TEST_MCP,
      ),
    )

    const httpFailRes = await runCli(['tui', '--once', '--json'], {
      configDir,
      cwd: workspaceDir,
    })
    expect(httpFailRes.exitCode).toBe(1)
    expect(httpFailRes.stdout).toBe('')
    expect(httpFailRes.stderr).toContain('HTTP 401')
    expect(httpFailRes.stderr).not.toContain('sup_fail_secret_1234')
  })

  it('prints unified tui help documenting --run, --headless, --configure-runner, and --once', async () => {
    const topHelp = await runCli(['--help'])
    expect(topHelp.exitCode).toBe(0)
    expect(topHelp.stdout).toContain('--run')
    expect(topHelp.stdout).toContain('--configure-runner')

    const tuiHelp = await runCli(['tui', '--help'])
    expect(tuiHelp.exitCode).toBe(0)
    expect(tuiHelp.stdout).toContain('--run')
    expect(tuiHelp.stdout).toContain('--headless')
    expect(tuiHelp.stdout).toContain('--configure-runner')
    expect(tuiHelp.stdout).toContain('--once')
    expect(tuiHelp.stdout).toContain('Workers tab')
    expect(tuiHelp.stdout).toContain('takeover')
  })

  it('exits 1 with actionable message for non-TTY --configure-runner or unconfigured --run roles', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()

    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        access_token: 'sup_non_tty_tok_1234',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )

    // Non-TTY streams with --run when unconfigured
    const nonTtyIn = new PassThrough()
    const nonTtyOut = new PassThrough()
    const nonTtyRes = await runCli(['tui', '--run'], {
      configDir,
      cwd: workspaceDir,
      stdin: nonTtyIn,
      stdout: nonTtyOut,
    })
    expect(nonTtyRes.exitCode).toBe(1)
    expect(nonTtyRes.stderr).toContain('No runner roles configured')
    expect(nonTtyRes.stderr).toContain('supersonic tui --configure-runner')
    expect(nonTtyRes.stderr).toContain('config.local.json')

    // Even in a TTY, --run --once must stay non-interactive and exit 1 when unconfigured
    const ttyIn = Object.assign(new PassThrough(), { isTTY: true })
    const ttyOut = Object.assign(new PassThrough(), { isTTY: true })
    const onceRes = await runCli(['tui', '--run', '--once'], {
      configDir,
      cwd: workspaceDir,
      stdin: ttyIn,
      stdout: ttyOut,
    })
    expect(onceRes.exitCode).toBe(1)
    expect(onceRes.stderr).toContain('No runner roles configured')
    expect(onceRes.stderr).toContain('supersonic tui --configure-runner')

    // --configure-runner in non-TTY also exits 1 cleanly
    const cfgNonTty = await runCli(['tui', '--configure-runner'], {
      configDir,
      cwd: workspaceDir,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
    })
    expect(cfgNonTty.exitCode).toBe(1)
    expect(cfgNonTty.stderr).toContain('Interactive TTY is required')
  })

  it('launches detached headless one-shot workers by default from interactive TTY tui', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeGitTempDir()
    const homeDir = makeTempDir()
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const boardId = 'c4a60829-f2ef-41bc-a26e-80e4ba66c873'
    const taskId = '22222222-2222-4222-8222-222222222222'

    saveProjectConfig(workspaceDir, { project_id: projectId, board_id: boardId })
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        access_token: 'sup_tty_headless_tok',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )
    saveLocalConfig(workspaceDir, {
      server_url: TEST_SERVER,
      runner: {
        cooldown_ms: 1000,
        boards: {
          [boardId]: {
            roles: {
              developer: { agent: 'codex', max_concurrency: 1, worktree: true },
            },
          },
        },
      },
    })

    server.use(
      ...createSupersonicHandlers((body) => {
        const meta = resolveDefaultProjectBoardTool(body, projectId, boardId)
        if (meta) {
          return meta
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  project: { id: projectId, name: 'CLI Test' },
                  board: {
                    id: boardId,
                    name: 'Engineering',
                    key: 'ENG',
                    roles: ['developer'],
                    stage_order: ['Ready', 'In progress', 'Done'],
                    statuses: {
                      Ready: { kind: 'claimable', role: null },
                      'In progress': { kind: 'working', role: 'developer' },
                      Done: { kind: 'completed', role: null },
                    },
                  },
                  items: [
                    {
                      id: taskId,
                      key: 'ENG-254',
                      title: 'Headless TTY launch test',
                      status: 'Ready',
                      role: 'developer',
                      assignee_kind: 'role',
                      leased: false,
                      claimable: true,
                      blockers: [],
                    },
                  ],
                  next: null,
                  total: 1,
                }),
              },
            ],
          }
        }
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        return { events: [], cursor: 'c-tty-headless', hasMore: false }
      }, TEST_MCP),
    )

    const ttyIn = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode: () => {},
    })
    const ttyOut = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 120,
      rows: 36,
    })
    const capturedSpecs: AgentLaunchSpec[] = []
    const sessionAbort = new AbortController()

    const runPromise = runCli(['tui'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
      stdin: ttyIn,
      stdout: ttyOut,
      signal: sessionAbort.signal,
      worktreeProvider: {
        ensureWorktree: async ({ taskKey }) => ({
          path: join(workspaceDir, '.supersonic', 'worktrees', taskKey),
          inPlace: false,
          created: true,
          bootstrapped: false,
        }),
        isClean: async () => true,
        removeWorktree: async () => ({ removed: false, skippedReason: 'test' }),
      },
      spawner: (spec) => {
        capturedSpecs.push(spec)
        return {
          pid: 5151,
          waitForExit: async () => ({ exitCode: 0, signal: null }),
        }
      },
    })

    await new Promise((r) => setTimeout(r, 120))
    // Press 'x' to launch the selected task, then 'q' to quit
    ttyIn.write('x')
    await new Promise((r) => setTimeout(r, 120))
    ttyIn.write('q')
    const res = await runPromise
    expect(res.exitCode).toBe(0)
    expect(capturedSpecs.length).toBe(1)
    expect(capturedSpecs[0]?.command).toBe('codex')
    expect(capturedSpecs[0]?.args[0]).toBe('exec')
  })

  it('runs AutonomousQueueRunner headlessly for tui --run --once so one-shot flags are used', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeGitTempDir()
    const homeDir = makeTempDir()
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const boardId = 'c4a60829-f2ef-41bc-a26e-80e4ba66c873'
    const taskId = '11111111-1111-4111-8111-111111111111'

    saveProjectConfig(workspaceDir, { project_id: projectId, board_id: boardId })
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        access_token: 'sup_headless_flag_test',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )
    saveLocalConfig(workspaceDir, {
      server_url: TEST_SERVER,
      runner: {
        cooldown_ms: 1000,
        boards: {
          [boardId]: {
            roles: {
              developer: { agent: 'codex', max_concurrency: 1, worktree: true },
            },
          },
        },
      },
    })

    server.use(
      ...createSupersonicHandlers((body) => {
        const meta = resolveDefaultProjectBoardTool(body, projectId, boardId)
        if (meta) {
          return meta
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  project: { id: projectId, name: 'CLI Test' },
                  board: {
                    id: boardId,
                    name: 'Engineering',
                    key: 'ENG',
                    roles: ['developer'],
                    stage_order: ['Ready', 'In progress', 'Done'],
                    statuses: {
                      Ready: { kind: 'claimable', role: null },
                      'In progress': { kind: 'working', role: 'developer' },
                      Done: { kind: 'completed', role: null },
                    },
                  },
                  items: [
                    {
                      id: taskId,
                      key: 'ENG-253',
                      title: 'Verify headless launch flags',
                      status: 'Ready',
                      role: 'developer',
                      assignee_kind: 'role',
                      leased: false,
                      claimable: true,
                      blockers: [],
                    },
                  ],
                  next: null,
                  total: 1,
                }),
              },
            ],
          }
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'read_task') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  task: {
                    id: taskId,
                    key: 'ENG-253',
                    title: 'Verify headless launch flags',
                    status: 'Done',
                    role: 'developer',
                    assignee_kind: 'role',
                    leased: false,
                    claimable: false,
                    blockers: [],
                  },
                }),
              },
            ],
          }
        }
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        return { events: [], cursor: 'c-headless', hasMore: false }
      }, TEST_MCP),
    )

    const capturedSpecs: AgentLaunchSpec[] = []
    const res = await runCli(['tui', '--run', '--once'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
      worktreeProvider: {
        ensureWorktree: async ({ taskKey }) => ({
          path: join(workspaceDir, '.supersonic', 'worktrees', taskKey),
          inPlace: false,
          created: true,
          bootstrapped: false,
        }),
        isClean: async () => true,
        removeWorktree: async () => ({ removed: false, skippedReason: 'test' }),
      },
      spawner: (spec) => {
        capturedSpecs.push(spec)
        return {
          pid: 4242,
          waitForExit: async () => ({ exitCode: 0, signal: null }),
        }
      },
    })

    expect(res.exitCode).toBe(0)
    expect(capturedSpecs).toHaveLength(1)
    expect(capturedSpecs[0]?.command).toBe('codex')
    expect(capturedSpecs[0]?.args[0]).toBe('exec')
    expect(capturedSpecs[0]?.args).not.toContain('--ask-for-approval')
  })

  it('launches interactive runner setup wizard on first run, saves 0600 config.json, and optionally starts runner', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeGitTempDir()
    const homeDir = makeTempDir()
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const boardId = 'c4a60829-f2ef-41bc-a26e-80e4ba66c873'

    saveProjectConfig(workspaceDir, { project_id: projectId, board_id: boardId })
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        access_token: 'sup_wizard_secret_9999',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )
    saveLocalConfig(workspaceDir, {
      server_url: TEST_SERVER,
      custom_templates: {
        'local-bot': { command: 'local-bot', args: ['{{prompt}}'] },
      },
      runner: { cooldown_ms: 42_000 },
    })

    let pollCount = 0
    let abortOnPoll = false
    const runnerAbort = new AbortController()

    server.use(
      ...createSupersonicHandlers((body) => {
        const meta = resolveDefaultProjectBoardTool(body, projectId, boardId)
        if (meta) {
          return meta
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  board: {
                    id: boardId,
                    name: 'Engineering',
                    key: 'ENG',
                    roles: ['developer', 'reviewer'],
                    stage_order: ['Ready', 'In review'],
                    statuses: {
                      Ready: { kind: 'claimable', role: null },
                      'In review': { kind: 'claimable', role: 'reviewer' },
                    },
                  },
                  project: { id: projectId, name: 'Supersonic' },
                  items: [],
                  next: null,
                  total: 0,
                }),
              },
            ],
          }
        }
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        if (body.method === 'events/poll') {
          pollCount += 1
          if (abortOnPoll) {
            setTimeout(() => runnerAbort.abort(), 15)
          }
          return { events: [], cursor: 'c-1', hasMore: false }
        }
        return {}
      }, TEST_MCP),
    )

    // 1. First run: --configure-runner opens native in-TUI Runner Setup directly inside the TUI frame
    // developer: codex, bump concurrency to 2 (+); reviewer: move down (j), cycle to skip (→); press 's' (Save only), then 'q'
    const ttyIn1 = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => {},
    })
    const ttyOut1 = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 90,
      rows: 28,
    })
    const out1: string[] = []
    ttyOut1.on('data', (c: Buffer) => out1.push(c.toString('utf8')))

    const res1Promise = runCli(['tui', '--configure-runner'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
      stdin: ttyIn1,
      stdout: ttyOut1,
      isBinaryInstalled: (bin) => bin === 'codex',
    })
    await new Promise((r) => setTimeout(r, 35))
    ttyIn1.write(' ') // enable board
    await new Promise((r) => setTimeout(r, 15))
    ttyIn1.write('j') // move to developer enabled col
    await new Promise((r) => setTimeout(r, 15))
    ttyIn1.write(' ') // enable developer
    await new Promise((r) => setTimeout(r, 15))
    ttyIn1.write('+') // developer concurrency: 1 -> 2
    await new Promise((r) => setTimeout(r, 15))
    ttyIn1.write('s') // Save only (does not start runner)
    await new Promise((r) => setTimeout(r, 25))
    ttyIn1.write('q') // Quit TUI cleanly

    const res1 = await res1Promise
    expect(res1.exitCode).toBe(0)
    expect(res1.stdout).toBe('')
    expect(out1.join('')).toContain('Runner:OFF')
    expect(out1.join('')).not.toContain('Runner:ON')
    expect(out1.join('')).not.toContain('Autonomous queue runner started')

    const localConfigPath = join(workspaceDir, LOCAL_CONFIG_FILENAME)
    expect(existsSync(localConfigPath)).toBe(true)
    const rawConfig = readFileSync(localConfigPath, 'utf8')
    expect(rawConfig).not.toContain('sup_wizard_secret_9999')

    const loaded1 = loadWorkspaceConfig(workspaceDir)
    expect(loaded1.config.server_url).toBe(TEST_SERVER)
    expect(loaded1.config.default_agent).toBe('codex')
    expect(loaded1.config.custom_templates).toEqual({
      'local-bot': { command: 'local-bot', args: ['{{prompt}}'] },
    })
    expect(loaded1.config.runner.cooldown_ms).toBe(42_000)
    expect(loaded1.config.runner.permissions).toBe('auto')
    expect(resolveBoardRunnerRoles(loaded1.config, boardId)).toEqual({
      developer: { agent: 'codex', max_concurrency: 2, worktree: true },
    })
    expect(out1.join('')).toContain('Runner Setup')
    expect(out1.join('')).toContain('Saved runner roles (developer).')

    // 2. --configure-runner re-opens native Runner Setup with existing roles pre-populated, and Enter saves & starts runner
    const ttyIn2 = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => {},
    })
    const ttyOut2 = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 90,
      rows: 28,
    })
    const out2: string[] = []
    ttyOut2.on('data', (c: Buffer) => out2.push(c.toString('utf8')))

    const res2Promise = runCli(['tui', '--configure-runner'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
      stdin: ttyIn2,
      stdout: ttyOut2,
      signal: runnerAbort.signal,
      isBinaryInstalled: (bin) => bin === 'codex' || bin === 'claude',
    })
    await new Promise((r) => setTimeout(r, 35))
    // Move to reviewer (currently disabled), enable it, tab to agent, cycle codex -> claude-code,
    // tab to worktree, toggle off with Space, then press Enter to Save & Start!
    ttyIn2.write('j') // row 1 (reviewer), enabled col
    await new Promise((r) => setTimeout(r, 15))
    ttyIn2.write(' ') // enable reviewer
    await new Promise((r) => setTimeout(r, 15))
    ttyIn2.write('\t') // agent col
    await new Promise((r) => setTimeout(r, 15))
    ttyIn2.write('\u001b[D') // codex -> claude-code
    await new Promise((r) => setTimeout(r, 15))
    ttyIn2.write('\t') // model col
    await new Promise((r) => setTimeout(r, 15))
    ttyIn2.write('\t') // thinking col
    await new Promise((r) => setTimeout(r, 15))
    ttyIn2.write('\t') // concurrency col
    await new Promise((r) => setTimeout(r, 15))
    ttyIn2.write('\t') // worktree col
    await new Promise((r) => setTimeout(r, 15))
    ttyIn2.write(' ') // worktree -> false
    await new Promise((r) => setTimeout(r, 15))
    abortOnPoll = true
    ttyIn2.write('\r') // Save & Start -> switches to Workers tab with Runner:ON

    const res2 = await res2Promise
    expect(res2.exitCode).toBe(0)
    expect(pollCount).toBeGreaterThanOrEqual(1)
    expect(out2.join('')).toContain('Runner:ON')
    expect(out2.join('')).toContain('Autonomous queue runner started')
    expect(resolveBoardRunnerRoles(loadWorkspaceConfig(workspaceDir).config, boardId)).toEqual({
      developer: { agent: 'codex', max_concurrency: 2, worktree: true },
      reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: false },
    })

    // 3. Ctrl+C during --configure-runner exits 0 without modifying config.local.json
    const beforeCancel = readFileSync(localConfigPath, 'utf8')
    const ttyIn3 = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => {},
    })
    const ttyOut3 = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 90,
      rows: 28,
    })
    const initPromise = runCli(['tui', '--configure-runner'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
      stdin: ttyIn3,
      stdout: ttyOut3,
      isBinaryInstalled: () => true,
    })
    await new Promise((r) => setTimeout(r, 35))
    ttyIn3.write('\u0003')
    const res3 = await initPromise

    expect(res3.exitCode).toBe(0)
    expect(res3.stderr).toBe('')
    expect(readFileSync(localConfigPath, 'utf8')).toBe(beforeCancel)
  })

  it('manages TTY raw mode, alternate screen, cursor restore, resize redraw, refresh, and real runner toggle via runCli tui', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeGitTempDir()
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const boardId = 'c4a60829-f2ef-41bc-a26e-80e4ba66c873'

    saveProjectConfig(workspaceDir, { project_id: projectId, board_id: boardId })
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        access_token: 'sup_tty_tok_1234',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )

    let listTasksCalls = 0
    let runnerStreamCalls = 0
    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'events/stream') {
          const rawEvents = body.params?.['events']
          if (
            Array.isArray(rawEvents) &&
            rawEvents.includes('task.claimable') &&
            !rawEvents.includes('document.updated')
          ) {
            runnerStreamCalls += 1
          }
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        if (body.method === 'events/poll') {
          return { events: [], cursor: 'c-1', hasMore: false }
        }
        const meta = resolveDefaultProjectBoardTool(body, projectId, boardId)
        if (meta) {
          return meta
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          listTasksCalls += 1
          const items = [
            {
              id: 't-1',
              key: 'ENG-1',
              title: 'Initial interactive task',
              status: 'Ready',
              role: 'developer',
              assignee_kind: 'role',
            },
            ...(listTasksCalls >= 2
              ? [
                  {
                    id: 't-2',
                    key: 'ENG-2',
                    title: 'Refreshed interactive task',
                    status: 'Ready',
                    role: 'developer',
                    assignee_kind: 'role',
                  },
                ]
              : []),
          ]
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  board: {
                    id: boardId,
                    name: 'Engineering',
                    key: 'ENG',
                    roles: ['developer'],
                    stage_order: ['Ready', 'In progress'],
                    statuses: {
                      Ready: { kind: 'claimable', role: null },
                      'In progress': { kind: 'working', role: null },
                    },
                  },
                  project: { id: projectId, name: 'Supersonic' },
                  items,
                  next: null,
                  total: items.length,
                }),
              },
            ],
          }
        }
        return {}
      }, TEST_MCP),
    )

    // Non-TTY tui --once is strictly ANSI-free
    const onceNonTty = await runCli(['tui', '--once'], {
      configDir,
      cwd: workspaceDir,
      env: {},
    })
    expect(onceNonTty.exitCode).toBe(0)
    expect(onceNonTty.stdout).not.toContain('\u001b')
    expect(onceNonTty.stdout).toContain('ENG-1')

    // TTY tui --once theme resolution across 60, 90, 140 columns (--theme light/dark, SUPERSONIC_THEME, COLORFGBG, NO_COLOR)
    for (const cols of [60, 90, 140]) {
      const expectedWordmark = cols >= 88 ? 'S U P E R S O N I C' : 'SUPERSONIC'

      const lightTty = makeMockTty(cols, 28)
      const lightRes = await runCli(['tui', '--once', '--theme', 'light'], {
        configDir,
        cwd: workspaceDir,
        env: { COLORTERM: 'truecolor' },
        stdout: lightTty.ttyOut,
      })
      expect(lightRes.exitCode).toBe(0)
      expect(lightRes.stdout).toContain(`\u001b[1;3;38;2;17;34;58m${expectedWordmark}\u001b[0m`)
      expect(lightRes.stdout).toContain('\u001b[1;38;2;17;34;58m')
      expect(lightRes.stdout).not.toContain('38;2;243;239;230')
      const lightLines = lightRes.stdout.trimEnd().split('\n')
      for (const line of lightLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(cols)
      }
      const lightMastheadLine = lightLines.find((line) =>
        stripAnsi(line).includes(expectedWordmark),
      )
      expect(lightMastheadLine).toBeDefined()
      expect(
        stripAnsi(lightMastheadLine ?? '')
          .trimEnd()
          .endsWith(cols >= 80 ? 'ENG' : 'R:OFF'),
      ).toBe(true)

      const darkTty = makeMockTty(cols, 28)
      const darkRes = await runCli(['tui', '--once', '--theme', 'dark'], {
        configDir,
        cwd: workspaceDir,
        env: { COLORTERM: 'truecolor', COLORFGBG: '0;15' },
        stdout: darkTty.ttyOut,
      })
      expect(darkRes.exitCode).toBe(0)
      expect(darkRes.stdout).toContain(`\u001b[1;3;38;2;243;239;230m${expectedWordmark}\u001b[0m`)
      expect(darkRes.stdout).toContain('\u001b[1;38;2;243;239;230m')
      const darkMastheadLine = darkRes.stdout
        .trimEnd()
        .split('\n')
        .find((line) => stripAnsi(line).includes(expectedWordmark))
      expect(visibleWidth(darkMastheadLine ?? '')).toBe(visibleWidth(lightMastheadLine ?? ''))

      const envLightTty = makeMockTty(cols, 28)
      const envLightRes = await runCli(['tui', '--once'], {
        configDir,
        cwd: workspaceDir,
        env: { COLORTERM: 'truecolor', SUPERSONIC_THEME: 'light' },
        stdout: envLightTty.ttyOut,
      })
      expect(envLightRes.exitCode).toBe(0)
      expect(envLightRes.stdout).toContain(`\u001b[1;3;38;2;17;34;58m${expectedWordmark}\u001b[0m`)

      const fgbgTty = makeMockTty(cols, 28)
      const fgbgRes = await runCli(['tui', '--once'], {
        configDir,
        cwd: workspaceDir,
        env: { COLORTERM: 'truecolor', COLORFGBG: '0;15' },
        stdout: fgbgTty.ttyOut,
      })
      expect(fgbgRes.exitCode).toBe(0)
      expect(fgbgRes.stdout).toContain(`\u001b[1;3;38;2;17;34;58m${expectedWordmark}\u001b[0m`)

      const noColorTty = makeMockTty(cols, 28)
      const noColorRes = await runCli(['tui', '--once', '--theme', 'light'], {
        configDir,
        cwd: workspaceDir,
        env: { COLORTERM: 'truecolor', NO_COLOR: '1' },
        stdout: noColorTty.ttyOut,
      })
      expect(noColorRes.exitCode).toBe(0)
      expect(noColorRes.stdout).not.toContain('\u001b')
      expect(noColorRes.stdout).toContain(expectedWordmark)
    }

    const badThemeRes = await runCli(['tui', '--once', '--theme', 'sepia'], {
      configDir,
      cwd: workspaceDir,
      env: {},
    })
    expect(badThemeRes.exitCode).toBe(1)
    expect(badThemeRes.stderr).toContain('Invalid --theme value "sepia"')

    // 1. Interactive session: raw mode, alt screen, cursor hide, resize, 'r' refresh, 'R' unconfigured -> configured, 'q' quit
    const s1 = makeMockTty(60, 20)
    const p1 = runCli(['tui'], {
      configDir,
      cwd: workspaceDir,
      env: {},
      stdin: s1.ttyIn,
      stdout: s1.ttyOut,
    })

    await vi.waitFor(() => {
      expect(s1.rawCalls).toEqual([true])
    })

    // Resize to wide 140x40 and open detail panel
    s1.ttyOut.columns = 140
    s1.ttyOut.rows = 40
    s1.ttyOut.emit('resize')
    s1.ttyIn.write('\r')
    await new Promise((r) => setTimeout(r, 20))

    // Refresh via 'r'
    s1.ttyIn.write('r')
    await new Promise((r) => setTimeout(r, 30))

    // Try runner toggle 'R' while unconfigured -> launches in-place wizard (non-TTY fallback tested cleanly here)
    const origTty = s1.ttyIn.isTTY
    s1.ttyIn.isTTY = false
    s1.ttyIn.write('R')
    await new Promise((r) => setTimeout(r, 20))
    s1.ttyIn.isTTY = origTty
    expect(s1.chunks.join('')).toContain('--configure-runner')
    expect(s1.chunks.join('')).not.toContain('Runner:ON')
    expect(runnerStreamCalls).toBe(0)

    // Configure runner and press 'R' -> starts real runner
    saveLocalConfig(workspaceDir, {
      runner: {
        cooldown_ms: 30_000,
        boards: {
          'c4a60829-f2ef-41bc-a26e-80e4ba66c873': {
            roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
          },
        },
      },
    })
    s1.ttyIn.write('R')
    await new Promise((r) => setTimeout(r, 35))
    expect(runnerStreamCalls).toBeGreaterThanOrEqual(1)
    expect(s1.chunks.join('')).toContain('Runner:ON')

    // Quit cleanly with 'q'
    s1.ttyIn.write('q')
    const res1 = await p1
    const rendered1 = s1.chunks.join('')

    const waitForTtyReady = async (tty: ReturnType<typeof makeMockTty>): Promise<void> => {
      const deadline = Date.now() + 2_000
      while (
        Date.now() < deadline &&
        (!tty.rawCalls.includes(true) || tty.ttyIn.listenerCount('error') === 0)
      ) {
        await new Promise((r) => setTimeout(r, 10))
      }
    }

    // Bare `supersonic` in an interactive TTY launches the unified TUI directly
    const sBare = makeMockTty(90, 28)
    const pBare = runCli([], {
      configDir,
      cwd: workspaceDir,
      env: {},
      stdin: sBare.ttyIn,
      stdout: sBare.ttyOut,
    })
    await waitForTtyReady(sBare)
    sBare.ttyIn.write('q')
    const resBare = await pBare
    expect(resBare.exitCode).toBe(0)
    expect(sBare.chunks.join('')).toContain('S U P E R S O N I C')
    expect(res1.exitCode).toBe(0)
    expect(s1.rawCalls).toEqual([true, false])
    expect(rendered1).toContain('\u001b[?1049h')
    expect(rendered1).toContain('\u001b[?25l')
    expect(rendered1).toContain('\u001b[?2026h')
    expect(rendered1).toContain('\u001b[?1049l')
    expect(rendered1).toContain('\u001b[?25h')
    expect(rendered1).toContain('ENG-2')
    expect(stripAnsi(rendered1)).toContain(' │ ')

    // 2. Ctrl+C restores terminal state cleanly
    const s2 = makeMockTty(90, 28)
    const p2 = runCli(['tui'], {
      configDir,
      cwd: workspaceDir,
      env: {},
      stdin: s2.ttyIn,
      stdout: s2.ttyOut,
    })
    await waitForTtyReady(s2)
    s2.ttyIn.write('\u0003')
    const res2 = await p2
    expect(res2.exitCode).toBe(0)
    expect(s2.rawCalls).toEqual([true, false])
    expect(s2.chunks.join('')).toContain('\u001b[?1049l')
    expect(s2.chunks.join('')).toContain('\u001b[?25h')

    // 3. Stdin stream error restores terminal state cleanly and returns exitCode 1
    const s3 = makeMockTty(90, 28)
    const p3 = runCli(['tui'], {
      configDir,
      cwd: workspaceDir,
      env: {},
      stdin: s3.ttyIn,
      stdout: s3.ttyOut,
    })
    await waitForTtyReady(s3)
    s3.ttyIn.emit('error', new Error('tty disconnect'))
    const res3 = await p3
    expect(res3.exitCode).toBe(1)
    expect(res3.stderr).toContain('tty disconnect')
    expect(s3.rawCalls).toEqual([true, false])
    expect(s3.chunks.join('')).toContain('\u001b[?1049l')
    expect(s3.chunks.join('')).toContain('\u001b[?25h')
  })

  it('supports supersonic open / web URL resolution, sub-views, task-key lookup, and validation', async () => {
    const configDir = makeTempDir()
    const pinnedDir = makeTempDir()
    const projectOnlyDir = makeTempDir()
    const unpinnedDir = makeTempDir()

    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const boardId = 'c4a60829-f2ef-41bc-a26e-80e4ba66c873'
    const otherBoardId = 'e5a60829-f2ef-41bc-a26e-80e4ba66c999'
    const taskUuid = '2182c266-29f5-4cb9-b38b-372ddba96c0c'
    const opsTaskUuid = '7597ec86-0251-40f3-9e70-6d48c950d5ee'

    saveProjectConfig(pinnedDir, {
      project_id: projectId,
      board_id: boardId,
      server_url: TEST_SERVER,
    })
    saveProjectConfig(projectOnlyDir, { project_id: projectId, server_url: TEST_SERVER })

    // Help text includes open & web alias
    const rootHelp = await runCli(['--help'])
    expect(rootHelp.stdout).toContain('open')
    expect(rootHelp.stdout).toContain('alias: web')

    const openHelp = await runCli(['open', '--help'])
    expect(openHelp.exitCode).toBe(0)
    expect(openHelp.stdout).toContain('supersonic open [task-key-or-id]')
    expect(openHelp.stdout).toContain('supersonic web [task-key-or-id]')
    const webHelp = await runCli(['web', '--help'])
    expect(webHelp.exitCode).toBe(0)
    expect(webHelp.stdout).toBe(openHelp.stdout)

    // 1. Default board -> project -> /projects fallback (--print-url non-TTY plain single line)
    const boardUrlRes = await runCli(['open', '--print-url'], {
      configDir,
      cwd: pinnedDir,
      env: {},
    })
    expect(boardUrlRes.exitCode).toBe(0)
    expect(boardUrlRes.stdout).toBe(`${TEST_SERVER}/projects/${projectId}/boards/${boardId}\n`)

    const projectUrlRes = await runCli(['web', '--print-url'], {
      configDir,
      cwd: projectOnlyDir,
      env: {},
    })
    expect(projectUrlRes.exitCode).toBe(0)
    expect(projectUrlRes.stdout).toBe(`${TEST_SERVER}/projects/${projectId}\n`)

    const unpinnedRes = await runCli(['open', '--print-url'], {
      configDir,
      cwd: unpinnedDir,
      env: {},
    })
    expect(unpinnedRes.exitCode).toBe(0)
    expect(unpinnedRes.stdout).toBe('https://gosupersonic.sh/projects\n')

    // 2. Sub-views and flag overrides (no auth required)
    const docsRes = await runCli(['open', '--documents', '--print-url'], {
      configDir,
      cwd: pinnedDir,
      env: {},
    })
    expect(docsRes.stdout).toBe(`${TEST_SERVER}/projects/${projectId}/documents\n`)

    const calRes = await runCli(['web', '--calendar', '--print-url'], {
      configDir,
      cwd: pinnedDir,
      env: {},
    })
    expect(calRes.stdout).toBe(`${TEST_SERVER}/projects/${projectId}/calendar\n`)

    const actRes = await runCli(['open', '--activity', '--print-url'], {
      configDir,
      cwd: pinnedDir,
      env: {},
    })
    expect(actRes.stdout).toBe(`${TEST_SERVER}/projects/${projectId}/activity\n`)

    const projsRes = await runCli(['open', '--projects', '--print-url'], {
      configDir,
      cwd: pinnedDir,
      env: {},
    })
    expect(projsRes.stdout).toBe(`${TEST_SERVER}/projects\n`)

    const directUuidRes = await runCli(
      ['open', taskUuid, '--server', 'https://override.supersonic.test', '--print-url'],
      { configDir, cwd: pinnedDir, env: {} },
    )
    expect(directUuidRes.exitCode).toBe(0)
    expect(directUuidRes.stdout).toBe(
      `https://override.supersonic.test/projects/${projectId}/tasks/${taskUuid}\n`,
    )

    // 3. Task key without login errors cleanly
    const unauthKeyRes = await runCli(['open', 'ENG-205', '--print-url'], {
      configDir,
      cwd: pinnedDir,
      env: {},
    })
    expect(unauthKeyRes.exitCode).toBe(1)
    expect(unauthKeyRes.stderr).toContain('supersonic login')

    // 4. Task key resolution via MCP list_tasks (pinned board + cross-board fallback)
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        access_token: 'sup_open_tok_1234',
        token_type: 'Bearer',
        created_at: '2026-12-21T07:00:00Z',
      },
      configDir,
    )

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          const rawArgs = body.params['arguments']
          const requestedBoardId =
            typeof rawArgs === 'object' && rawArgs !== null && 'board_id' in rawArgs
              ? (rawArgs as { board_id?: unknown }).board_id
              : undefined
          if (requestedBoardId === boardId) {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    board: { id: boardId, name: 'Engineering', key: 'ENG' },
                    items: [
                      {
                        id: taskUuid,
                        key: 'ENG-205',
                        title: 'Add supersonic open',
                        status: 'In progress',
                      },
                    ],
                    next: null,
                    total: 1,
                  }),
                },
              ],
            }
          }
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  board: { id: otherBoardId, name: 'Operations', key: 'OPS' },
                  items: [
                    {
                      id: opsTaskUuid,
                      key: 'OPS-9',
                      title: 'Rotate keys',
                      status: 'Ready',
                    },
                  ],
                  next: null,
                  total: 1,
                }),
              },
            ],
          }
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'get_project_context') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  boards: [
                    { id: boardId, name: 'Engineering', key: 'ENG' },
                    { id: otherBoardId, name: 'Operations', key: 'OPS' },
                  ],
                }),
              },
            ],
          }
        }
        return {}
      }, TEST_MCP),
    )

    const engKeyRes = await runCli(['open', 'eng-205', '--print-url'], {
      configDir,
      cwd: pinnedDir,
      env: {},
    })
    expect(engKeyRes.exitCode).toBe(0)
    expect(engKeyRes.stdout).toBe(`${TEST_SERVER}/projects/${projectId}/tasks/${taskUuid}\n`)

    const opsKeyRes = await runCli(['web', 'OPS-9', '--print-url'], {
      configDir,
      cwd: pinnedDir,
      env: {},
    })
    expect(opsKeyRes.exitCode).toBe(0)
    expect(opsKeyRes.stdout).toBe(`${TEST_SERVER}/projects/${projectId}/tasks/${opsTaskUuid}\n`)

    // TTY --print-url emits OSC 8 hyperlink + plain URL
    const ttyOut = Object.assign(new PassThrough(), { isTTY: true })
    const ttyPrintRes = await runCli(['open', 'ENG-205', '--print-url'], {
      configDir,
      cwd: pinnedDir,
      env: {},
      stdout: ttyOut,
    })
    expect(ttyPrintRes.exitCode).toBe(0)
    const expectedTaskUrl = `${TEST_SERVER}/projects/${projectId}/tasks/${taskUuid}`
    expect(ttyPrintRes.stdout).toBe(
      `\u001b]8;;${expectedTaskUrl}\u001b\\ENG-205\u001b]8;;\u001b\\ (${expectedTaskUrl})\n`,
    )

    // Unknown task key returns exitCode 1
    const missingTaskRes = await runCli(['open', 'ENG-999', '--print-url'], {
      configDir,
      cwd: pinnedDir,
      env: {},
    })
    expect(missingTaskRes.exitCode).toBe(1)
    expect(missingTaskRes.stderr).toContain('ENG-999')

    // Validation errors
    expect(
      (await runCli(['open', '--documents', '--calendar'], { configDir, cwd: pinnedDir })).exitCode,
    ).toBe(1)
    expect(
      (await runCli(['open', taskUuid, '--documents'], { configDir, cwd: pinnedDir })).exitCode,
    ).toBe(1)
    expect((await runCli(['open', '--documents'], { configDir, cwd: unpinnedDir })).exitCode).toBe(
      1,
    )
    expect((await runCli(['open', '--bogus'], { configDir, cwd: pinnedDir })).exitCode).toBe(1)
    expect(
      (await runCli(['open', '--project', 'not-a-uuid'], { configDir, cwd: unpinnedDir })).exitCode,
    ).toBe(1)
  })

  it('enforces unified opener priority across supersonic open and tui --open-human-gates', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const boardId = 'c4a60829-f2ef-41bc-a26e-80e4ba66c873'
    const expectedBoardUrl = `${TEST_SERVER}/projects/${projectId}/boards/${boardId}`

    saveProjectConfig(workspaceDir, {
      project_id: projectId,
      board_id: boardId,
      server_url: TEST_SERVER,
    })
    // 1. SUPERSONIC_WEB_OPENER beats Orca & local browser
    const cmds: Array<{ command: string; args: readonly string[] }> = []
    const browserUrls: string[] = []
    const webOpenerRes = await runCli(['open'], {
      configDir,
      cwd: workspaceDir,
      env: { TERM_PROGRAM: 'Orca', SUPERSONIC_WEB_OPENER: 'herdr-web-browser --pane {url}' },
      platform: 'darwin',
      runOpenerCommand: async (command, args) => {
        cmds.push({ command, args })
        return { exitCode: 0 }
      },
      openBrowser: (url) => {
        browserUrls.push(url)
      },
    })
    expect(webOpenerRes.exitCode).toBe(0)
    expect(webOpenerRes.stdout).toContain(expectedBoardUrl)
    expect(cmds).toEqual([{ command: 'herdr-web-browser', args: ['--pane', expectedBoardUrl] }])
    expect(browserUrls).toEqual([])

    // 2. --external bypasses SUPERSONIC_WEB_OPENER and Orca -> local system browser AND prints URL
    cmds.length = 0
    const externalRes = await runCli(['open', '--external'], {
      configDir,
      cwd: workspaceDir,
      env: { TERM_PROGRAM: 'Orca', SUPERSONIC_WEB_OPENER: 'herdr-web-browser --pane {url}' },
      platform: 'darwin',
      runOpenerCommand: async (command, args) => {
        cmds.push({ command, args })
        return { exitCode: 0 }
      },
      openBrowser: (url) => {
        browserUrls.push(url)
      },
    })
    expect(externalRes.exitCode).toBe(0)
    expect(externalRes.stdout).toBe(`Opened ${expectedBoardUrl}\n`)
    expect(cmds).toEqual([])
    expect(browserUrls).toEqual([expectedBoardUrl])

    // 3. Without SUPERSONIC_WEB_OPENER: inside Orca invokes `orca open-url --url <url>`
    const orcaRes = await runCli(['web'], {
      configDir,
      cwd: workspaceDir,
      env: { ORCA_TAB_ID: 'tab-7' },
      platform: 'darwin',
      runOpenerCommand: async (command, args) => {
        cmds.push({ command, args })
        return { exitCode: 0 }
      },
    })
    expect(orcaRes.exitCode).toBe(0)
    expect(orcaRes.stdout).toContain(expectedBoardUrl)
    expect(cmds).toEqual([{ command: 'orca', args: ['open-url', '--url', expectedBoardUrl] }])

    // 4. Inside Rex over SSH invokes `rex open <url>`
    cmds.length = 0
    const rexRes = await runCli(['open'], {
      configDir,
      cwd: workspaceDir,
      env: { SSH_CONNECTION: '10.0.0.1 1234 10.0.0.2 22', REX_BLOCK: 'blk-4' },
      platform: 'linux',
      runOpenerCommand: async (command, args) => {
        cmds.push({ command, args })
        return { exitCode: 0 }
      },
    })
    expect(rexRes.exitCode).toBe(0)
    expect(rexRes.stdout).toContain(expectedBoardUrl)
    expect(cmds).toEqual([{ command: 'rex', args: ['open', expectedBoardUrl] }])

    // 5. Over SSH without Orca/Rex -> OSC 8 hyperlink + plain URL, never opens local browser
    const sshRes = await runCli(['open'], {
      configDir,
      cwd: workspaceDir,
      env: { SSH_CONNECTION: '10.0.0.1 1234 10.0.0.2 22' },
      platform: 'linux',
      openBrowser: () => {
        throw new Error('must not invoke system browser over SSH')
      },
    })
    expect(sshRes.exitCode).toBe(0)
    expect(sshRes.stdout).toContain(
      `\u001b]8;;${expectedBoardUrl}\u001b\\${expectedBoardUrl}\u001b]8;;\u001b\\`,
    )

    // 6. tui --open-human-gates uses the same shared opener (Orca embedded browser)
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        access_token: 'sup_gate_orca_1234',
        token_type: 'Bearer',
        created_at: '2026-12-21T07:00:00Z',
      },
      configDir,
    )
    server.use(
      ...createSupersonicHandlers((body) => {
        const meta = resolveDefaultProjectBoardTool(body, projectId, boardId)
        if (meta) {
          return meta
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  board: {
                    id: boardId,
                    name: 'Engineering',
                    key: 'ENG',
                    roles: ['developer'],
                    stage_order: ['Human review'],
                    statuses: { 'Human review': { kind: 'human', role: null } },
                  },
                  items: [
                    {
                      id: 't-gate-orca',
                      key: 'ENG-205',
                      title: 'Review browser opener',
                      status: 'Human review',
                      assignee_kind: 'human',
                      assignee_handle: 'victor',
                    },
                  ],
                  next: null,
                  total: 1,
                }),
              },
            ],
          }
        }
        return {}
      }, TEST_MCP),
    )

    cmds.length = 0
    const gateOrcaRes = await runCli(['tui', '--open-human-gates'], {
      configDir,
      cwd: workspaceDir,
      env: { TERM_PROGRAM: 'Orca' },
      platform: 'darwin',
      runOpenerCommand: async (command, args) => {
        cmds.push({ command, args })
        return { exitCode: 0 }
      },
    })
    const expectedGateUrl = `${TEST_SERVER}/projects/${projectId}/tasks/t-gate-orca`
    expect(gateOrcaRes.exitCode).toBe(0)
    expect(gateOrcaRes.stdout).toContain(`Opened ENG-205: ${expectedGateUrl}`)
    expect(cmds).toEqual([{ command: 'orca', args: ['open-url', '--url', expectedGateUrl] }])
  })
})

describe('supersonic update & hybrid auto-update', () => {
  it('prints update help without exposing hidden --background flag', async () => {
    const res = await runCli(['update', '--help'])
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain('supersonic update [options]')
    expect(res.stdout).toContain('--check')
    expect(res.stdout).toContain('--json')
    expect(res.stdout).not.toContain('--background')
  })

  it('supports standalone supersonic update --check --json, atomic swap, and host plugin reminder', async () => {
    const configDir = makeTempDir()
    const binDir = makeTempDir()
    const homeDir = makeTempDir()
    const binPath = join(binDir, 'supersonic')
    writeFileSync(binPath, 'old-v0.12.0-binary', { mode: 0o755 })

    // Pre-populate installed Herdr and Rex plugin directories (must not be mutated)
    const herdrDir = join(homeDir, '.config', 'herdr-app', 'mods', 'supersonic')
    const rexDir = join(homeDir, '.config', 'rex', 'plugins', 'supersonic', 'lua')
    mkdirSync(herdrDir, { recursive: true })
    mkdirSync(rexDir, { recursive: true })
    writeFileSync(join(herdrDir, 'main.js'), '// user customized mod')

    // Pre-populate fresh cache to verify manual `supersonic update --check` ALWAYS bypasses 24h cache
    const nowMs = Date.parse('2026-12-21T08:30:00.000Z')
    saveUpdateState(
      {
        last_checked_at: new Date(nowMs - 1_000).toISOString(),
        latest_version: '0.12.0',
        channel: 'standalone',
      },
      configDir,
    )

    const newBinary = Buffer.from('#!/bin/sh\necho "0.13.0"\n', 'utf8')
    const newHash = createHash('sha256').update(newBinary).digest('hex').toLowerCase()
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' })
    const manifestBytes = Buffer.from(`${newHash}  supersonic-darwin-arm64\n`, 'utf8')
    const sigBytes = sign(
      null,
      Buffer.concat([Buffer.from(`cli-ota/v1\n${GITHUB_REPO}\nv0.13.0\n`, 'utf8'), manifestBytes]),
      privateKey,
    )

    server.use(
      http.head(
        GITHUB_RELEASES_LATEST_URL,
        () =>
          new HttpResponse(null, {
            status: 302,
            headers: {
              location: 'https://github.com/supersonic-hq/supersonic-cli/releases/tag/v0.13.0',
            },
          }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/SHA256SUMS.txt`,
        () => new HttpResponse(manifestBytes, { status: 200 }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/SHA256SUMS.txt.sig`,
        () => new HttpResponse(sigBytes, { status: 200 }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/supersonic-darwin-arm64`,
        () => new HttpResponse(newBinary, { status: 200 }),
      ),
    )

    // Manual update works even when SUPERSONIC_NO_AUTO_UPDATE=1
    const env: NodeJS.ProcessEnv = {
      SUPERSONIC_NO_AUTO_UPDATE: '1',
      XDG_CONFIG_HOME: join(homeDir, '.config'),
      XDG_DATA_HOME: join(homeDir, '.local', 'share'),
    }

    const checkRes = await runCli(['update', '--check', '--json'], {
      configDir,
      cacheDir: configDir,
      homeDir,
      env,
      platform: 'darwin',
      updater: {
        currentVersion: '0.12.0',
        execPath: binPath,
        argv1: '/$bunfs/root/supersonic',
        arch: 'arm64',
        now: () => nowMs,
      },
    })
    expect(checkRes.exitCode).toBe(0)
    const checkJson = UpdateCommandJsonSchema.parse(JSON.parse(checkRes.stdout))
    expect(checkJson).toMatchObject({
      current_version: '0.12.0',
      latest_version: '0.13.0',
      update_available: true,
      channel: 'standalone',
      package_manager: null,
      action: 'check_only',
      updated: false,
      installed_plugins: ['herdr', 'rex'],
    })

    const updateRes = await runCli(['update'], {
      configDir,
      cacheDir: configDir,
      homeDir,
      env,
      platform: 'darwin',
      updater: {
        currentVersion: '0.12.0',
        execPath: binPath,
        argv1: '/$bunfs/root/supersonic',
        arch: 'arm64',
        publicKey: publicPem,
        now: () => nowMs,
      },
    })
    expect(updateRes.exitCode).toBe(0)
    expect(updateRes.stdout).toContain('Updated supersonic: v0.12.0 → v0.13.0')
    expect(updateRes.stdout).toContain('supersonic setup herdr && supersonic setup rex')
    expect(readFileSync(binPath).equals(newBinary)).toBe(true)
    // Host plugin files are never mutated
    expect(readFileSync(join(herdrDir, 'main.js'), 'utf8')).toBe('// user customized mod')
  })

  it('rejects SHA-256 mismatch, invalid signature, and handles unwritable standalone directory cleanly', async () => {
    const configDir = makeTempDir()
    const binDir = makeTempDir()
    const binPath = join(binDir, 'supersonic')
    writeFileSync(binPath, 'original-safe-binary', { mode: 0o755 })

    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' })
    const badHashManifest = Buffer.from(`${'f'.repeat(64)}  supersonic-linux-x64\n`, 'utf8')
    const badHashSig = sign(
      null,
      Buffer.concat([
        Buffer.from(`cli-ota/v1\n${GITHUB_REPO}\nv0.13.0\n`, 'utf8'),
        badHashManifest,
      ]),
      privateKey,
    )

    server.use(
      http.head(
        GITHUB_RELEASES_LATEST_URL,
        () =>
          new HttpResponse(null, {
            status: 302,
            headers: {
              location: 'https://github.com/supersonic-hq/supersonic-cli/releases/tag/v0.13.0',
            },
          }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/SHA256SUMS.txt`,
        () => new HttpResponse(badHashManifest, { status: 200 }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/SHA256SUMS.txt.sig`,
        () => new HttpResponse(badHashSig, { status: 200 }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/supersonic-linux-x64`,
        () => new HttpResponse(Buffer.from('corrupt-bytes'), { status: 200 }),
      ),
    )

    // Without publicKey override, pinned SUPERSONIC_OTA_PUBLIC_KEY rejects signatures from an untrusted key
    const untrustedSigRes = await runCli(['update', '--json'], {
      configDir,
      cacheDir: configDir,
      env: {},
      platform: 'linux',
      updater: {
        currentVersion: '0.12.0',
        execPath: binPath,
        argv1: '/$bunfs/root/supersonic',
        arch: 'x64',
      },
    })
    expect(untrustedSigRes.exitCode).toBe(1)
    const untrustedSigJson = UpdateCommandJsonSchema.parse(JSON.parse(untrustedSigRes.stdout))
    expect(untrustedSigJson.action).toBe('failed')
    expect(untrustedSigJson.error).toMatch(/Invalid release signature/i)
    expect(readFileSync(binPath, 'utf8')).toBe('original-safe-binary')

    const badRes = await runCli(['update', '--json'], {
      configDir,
      cacheDir: configDir,
      env: {},
      platform: 'linux',
      updater: {
        currentVersion: '0.12.0',
        execPath: binPath,
        argv1: '/$bunfs/root/supersonic',
        arch: 'x64',
        publicKey: publicPem,
      },
    })
    expect(badRes.exitCode).toBe(1)
    const badJson = UpdateCommandJsonSchema.parse(JSON.parse(badRes.stdout))
    expect(badJson.action).toBe('failed')
    expect(badJson.error).toContain('SHA-256 mismatch')
    expect(readFileSync(binPath, 'utf8')).toBe('original-safe-binary')

    // Leftover <binaryPath>.ota.tmp returns manual_required without deleting .ota.tmp
    const otaTempPath = `${realpathSync(binPath)}.ota.tmp`
    writeFileSync(otaTempPath, 'crashed-ota-staging', { mode: 0o600 })
    try {
      const eexistRes = await runCli(['update', '--json'], {
        configDir,
        cacheDir: configDir,
        env: {},
        platform: 'linux',
        updater: {
          currentVersion: '0.12.0',
          execPath: binPath,
          argv1: '/$bunfs/root/supersonic',
          arch: 'x64',
        },
      })
      expect(eexistRes.exitCode).toBe(1)
      const eexistJson = UpdateCommandJsonSchema.parse(JSON.parse(eexistRes.stdout))
      expect(eexistJson.action).toBe('manual_required')
      expect(eexistJson.hint).toContain('.ota.tmp')
      expect(readFileSync(otaTempPath, 'utf8')).toBe('crashed-ota-staging')
    } finally {
      rmSync(otaTempPath, { force: true })
    }

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      chmodSync(binDir, 0o555)
      try {
        const unwritableRes = await runCli(['update'], {
          configDir,
          cacheDir: configDir,
          env: {},
          platform: 'linux',
          updater: {
            currentVersion: '0.12.0',
            execPath: binPath,
            argv1: '/$bunfs/root/supersonic',
            arch: 'x64',
          },
        })
        expect(unwritableRes.exitCode).toBe(1)
        expect(unwritableRes.stderr).toContain('Cannot write to')
      } finally {
        chmodSync(binDir, 0o755)
      }
    }
  })

  it('executes detected npm/bun/pnpm upgrade commands and prints fallback on failure', async () => {
    const configDir = makeTempDir()
    const homeDir = makeTempDir()

    server.use(
      http.get('https://registry.npmjs.org/@supersonic-hq%2Fcli/latest', () =>
        HttpResponse.json({ name: '@supersonic-hq/cli', version: '0.13.0' }),
      ),
    )

    const ran: Array<{ bin: string; args: readonly string[] }> = []
    const bunRes = await runCli(['update'], {
      configDir,
      cacheDir: configDir,
      homeDir,
      env: {},
      updater: {
        currentVersion: '0.12.0',
        execPath: '/Users/dev/.bun/bin/bun',
        argv1: '/Users/dev/.bun/install/global/node_modules/@supersonic-hq/cli/dist/index.js',
        runPackageManagerCommand: async (bin, args) => {
          ran.push({ bin, args })
          return { ok: true, exitCode: 0, stdout: 'ok', stderr: '' }
        },
      },
    })
    expect(bunRes.exitCode).toBe(0)
    expect(bunRes.stdout).toContain('Updated supersonic via bun: v0.12.0 → v0.13.0')
    expect(ran).toEqual([{ bin: 'bun', args: ['add', '-g', '@supersonic-hq/cli@0.13.0'] }])
    expect(loadUpdateState(configDir).latest_version).toBe('0.13.0')

    const failRes = await runCli(['update'], {
      configDir,
      cacheDir: configDir,
      homeDir,
      env: {},
      updater: {
        currentVersion: '0.12.0',
        execPath: '/usr/local/bin/node',
        argv1: '/usr/local/lib/node_modules/@supersonic-hq/cli/dist/index.js',
        runPackageManagerCommand: async () => ({
          ok: false,
          exitCode: 1,
          stdout: '',
          stderr: 'permission denied',
        }),
      },
    })
    expect(failRes.exitCode).toBe(1)
    expect(failRes.stderr).toContain('npm install -g @supersonic-hq/cli@0.13.0')

    // Unknown channel (e.g. Homebrew or project-local node_modules) surfaces manual_required without mutating
    const unknownRes = await runCli(['update', '--json'], {
      configDir,
      cacheDir: configDir,
      homeDir,
      env: {},
      updater: {
        currentVersion: '0.12.0',
        execPath: '/opt/homebrew/bin/supersonic',
        argv1: '/$bunfs/root/supersonic',
      },
    })
    expect(unknownRes.exitCode).toBe(1)
    const unknownJson = UpdateCommandJsonSchema.parse(JSON.parse(unknownRes.stdout))
    expect(unknownJson.channel).toBe('unknown')
    expect(unknownJson.action).toBe('manual_required')
    expect(unknownJson.updated).toBe(false)
    expect(unknownJson.hint).toContain('Homebrew')

    // Dev / ephemeral skips mutation cleanly
    const devRes = await runCli(['update', '--json'], {
      configDir,
      cacheDir: configDir,
      homeDir,
      env: {},
      updater: {
        currentVersion: '0.12.0',
        execPath: '/Users/dev/.asdf/installs/bun/1.4.5/bin/bun',
        argv1: '/Users/dev/supersonic-cli/packages/cli/src/index.ts',
      },
    })
    expect(devRes.exitCode).toBe(0)
    const devJson = UpdateCommandJsonSchema.parse(JSON.parse(devRes.stdout))
    expect(devJson.action).toBe('dev_skipped')
    expect(devJson.updated).toBe(false)
  })

  it('always enters cli-ota@0.2.0 autoUpdate() before dispatch, aborts on CLI_OTA_BUSY, registers quiet sessions with enabled: false, and drives notices & U reload from statePath', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const homeDir = makeTempDir()

    saveProjectConfig(workspaceDir, {
      project_id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
      board_id: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
    })
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        access_token: 'sup_mcp_pure_token',
        token_type: 'Bearer',
        created_at: '2026-12-21T07:00:00Z',
      },
      configDir,
    )

    // Pre-populate cli-ota result.json under cacheDir/cli-ota so statePath-driven notices can be verified
    const cacheDir = makeTempDir()
    const otaStatePath = join(resolveOtaCacheDir(cacheDir), 'test-install', 'result.json')
    mkdirSync(join(resolveOtaCacheDir(cacheDir), 'test-install'), { recursive: true })
    writeFileSync(
      otaStatePath,
      JSON.stringify({ checkedAt: Date.now(), status: 'updated', latestVersion: '9.9.9' }),
    )

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method === 'initialize') {
          return { protocolVersion: '2025-11-25', capabilities: {} }
        }
        const meta = resolveDefaultProjectBoardTool(
          body,
          '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
          'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
        )
        if (meta) {
          return meta
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  board: {
                    id: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
                    name: 'Engineering',
                    key: 'ENG',
                    roles: ['developer'],
                    stage_order: ['Ready'],
                    statuses: { Ready: { kind: 'claimable', role: null } },
                  },
                  items: [],
                  next: null,
                  total: 0,
                }),
              },
            ],
          }
        }
        return {}
      }, TEST_MCP),
    )

    const autoCalls: CliAutoUpdateOptions[] = []
    const standaloneUpdater = {
      currentVersion: '0.12.0',
      execPath: '/usr/local/bin/supersonic',
      argv1: '/$bunfs/root/supersonic',
      autoUpdateImpl: async (opts: CliAutoUpdateOptions) => {
        autoCalls.push(opts)
        return {
          status: opts.enabled ? ('scheduled' as const) : ('skipped' as const),
          statePath: otaStatePath,
        }
      },
    }

    // 0. CLI_OTA_BUSY aborts cleanly before command dispatch with exit 1 and stderr message
    const busyRes = await runCli(['--version'], {
      configDir,
      cacheDir,
      cwd: workspaceDir,
      homeDir,
      env: {},
      updater: {
        ...standaloneUpdater,
        autoUpdateImpl: async () => {
          throw Object.assign(new Error('Installation is being updated.'), {
            code: CLI_OTA_BUSY_CODE,
          })
        },
      },
    })
    expect(busyRes).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `${CLI_OTA_BUSY_MESSAGE}\n`,
    })

    // 1. --version and --help still enter autoUpdate() with enabled: false (session registration only)
    autoCalls.length = 0
    const verRes = await runCli(['--version'], { cacheDir, env: {}, updater: standaloneUpdater })
    const helpRes = await runCli(['--help'], { cacheDir, env: {}, updater: standaloneUpdater })
    expect(verRes.exitCode).toBe(0)
    expect(helpRes.exitCode).toBe(0)
    expect(autoCalls).toHaveLength(2)
    expect(autoCalls.every((c) => c.enabled === false)).toBe(true)

    // 2. supersonic mcp: enters autoUpdate({ enabled: false }), zero extra stdout/stderr bytes
    autoCalls.length = 0
    const mcpIn = new PassThrough()
    const mcpOut = Object.assign(new PassThrough(), { isTTY: true })
    const mcpChunks: string[] = []
    mcpOut.on('data', (c: Buffer) => mcpChunks.push(c.toString('utf8')))
    mcpIn.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`)

    const mcpRes = await runCli(['mcp'], {
      configDir,
      cacheDir,
      cwd: workspaceDir,
      homeDir,
      env: {},
      stdin: mcpIn,
      stdout: mcpOut,
      updater: standaloneUpdater,
    })
    expect(mcpRes.exitCode).toBe(0)
    expect(mcpRes.stdout).toBe('')
    expect(mcpRes.stderr).toBe('')
    expect(autoCalls).toHaveLength(1)
    expect(autoCalls[0]?.enabled).toBe(false)
    const mcpLines = mcpChunks.join('').trim().split('\n')
    expect(mcpLines).toHaveLength(1)
    expect(() => JSON.parse(mcpLines[0]!)).not.toThrow()

    // 3. supersonic tui --once --json on TTY: enabled: false, pure JSON, zero stderr
    autoCalls.length = 0
    const ttyForJson = makeMockTty(90, 24)
    const jsonRes = await runCli(['tui', '--once', '--json'], {
      configDir,
      cacheDir,
      cwd: workspaceDir,
      homeDir,
      env: {},
      stdout: ttyForJson.ttyOut,
      updater: standaloneUpdater,
    })
    expect(jsonRes.exitCode).toBe(0)
    expect(jsonRes.stderr).toBe('')
    expect(autoCalls).toHaveLength(1)
    expect(autoCalls[0]?.enabled).toBe(false)
    expect(() => TuiBoardSnapshotJsonSchema.parse(JSON.parse(jsonRes.stdout))).not.toThrow()

    // 4. CI=1, CLI_OTA_DISABLE=1, SUPERSONIC_NO_AUTO_UPDATE=1, non-TTY -> enabled: false & no stderr notice
    const ttyOut = makeMockTty(90, 24).ttyOut
    for (const testEnv of [
      { CI: '1' },
      { CI: 'true' },
      { CLI_OTA_DISABLE: '1' },
      { SUPERSONIC_NO_AUTO_UPDATE: '1' },
    ]) {
      autoCalls.length = 0
      const res = await runCli(['status'], {
        configDir,
        cacheDir,
        cwd: workspaceDir,
        homeDir,
        env: testEnv,
        stdout: ttyOut,
        updater: standaloneUpdater,
      })
      expect(res.exitCode).toBe(0)
      expect(res.stderr).toBe('')
      expect(autoCalls).toHaveLength(1)
      expect(autoCalls[0]?.enabled).toBe(false)
    }

    autoCalls.length = 0
    const nonTtyRes = await runCli(['status'], {
      configDir,
      cacheDir,
      cwd: workspaceDir,
      homeDir,
      env: {},
      stdout: new PassThrough(),
      updater: standaloneUpdater,
    })
    expect(nonTtyRes.exitCode).toBe(0)
    expect(nonTtyRes.stderr).toBe('')
    expect(autoCalls).toHaveLength(1)
    expect(autoCalls[0]?.enabled).toBe(false)

    // 5. Interactive TTY with auto_update enabled: enabled: true + emits passive notice from statePath
    autoCalls.length = 0
    const activeRes = await runCli(['status'], {
      configDir,
      cacheDir,
      cwd: workspaceDir,
      homeDir,
      env: {},
      stdout: ttyOut,
      updater: standaloneUpdater,
    })
    expect(activeRes.exitCode).toBe(0)
    expect(autoCalls).toHaveLength(1)
    expect(autoCalls[0]).toMatchObject({
      channel: 'standalone',
      enabled: true,
      verifyArgs: ['--version'],
      cacheDir: resolveOtaCacheDir(cacheDir),
    })
    expect(activeRes.stderr).toContain('Update ready: v9.9.9')
    expect(existsSync(join(configDir, 'update-state.json'))).toBe(false)

    // 6. Interactive TUI --once shows passive badge from statePath without interrupting
    const tuiOnceRes = await runCli(['tui', '--once'], {
      configDir,
      cacheDir,
      cwd: workspaceDir,
      homeDir,
      env: {},
      stdout: ttyOut,
      updater: standaloneUpdater,
    })
    expect(tuiOnceRes.exitCode).toBe(0)
    expect(stripAnsi(tuiOnceRes.stdout)).toContain('↑ v9.9.9 ready · U reload')

    // 7. Interactive TUI pressing U reloads the updated executable preserving active board, flags, and exit code
    const relaunched: Array<{ command: string; args: readonly string[]; cwd: string }> = []
    const ttyIn = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => ttyIn,
    })
    const ttyOutReload = makeMockTty(120, 30).ttyOut
    const tuiReloadPromise = runCli(['tui', '--theme', 'dark'], {
      configDir,
      cacheDir,
      cwd: workspaceDir,
      homeDir,
      env: {},
      stdin: ttyIn,
      stdout: ttyOutReload,
      updater: standaloneUpdater,
      relaunchProcess: async (spec) => {
        relaunched.push({ command: spec.command, args: spec.args, cwd: spec.cwd })
        return 42
      },
    })
    setTimeout(() => {
      ttyIn.write('U')
    }, 60)
    const tuiReloadRes = await tuiReloadPromise
    expect(tuiReloadRes.exitCode).toBe(42)
    expect(relaunched).toEqual([
      {
        command: '/usr/local/bin/supersonic',
        args: ['tui', '--theme', 'dark', '--project', '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'],
        cwd: workspaceDir,
      },
    ])
    expect(
      getLastAccessedBoardId(cacheDir, TEST_SERVER, '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'),
    ).toBe('c4a60829-f2ef-41bc-a26e-80e4ba66c873')
  })

  it('preserves unscoped multi-board runner scope and active board across U reload even when viewing a board without runner roles', async () => {
    const configDir = makeTempDir()
    const cacheDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const homeDir = makeTempDir()
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const engBoardId = 'c4a60829-f2ef-41bc-a26e-80e4ba66c873'
    const cntBoardId = 'd5b7193a-03fa-52cd-b37f-91f5cb77d984'

    saveProjectConfig(workspaceDir, {
      project_id: projectId,
      board_id: engBoardId,
      server_url: TEST_SERVER,
    })
    // Only ENG has runner roles enabled; CNT has NO runner roles configured
    saveLocalConfig(workspaceDir, {
      runner: {
        boards: {
          [engBoardId]: {
            name: 'Engineering',
            enabled: true,
            roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: false } },
          },
        },
      },
    })
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        access_token: 'sup_reload_unscoped_1234',
        token_type: 'Bearer',
        created_at: '2026-12-21T07:00:00Z',
      },
      configDir,
    )
    const otaStatePath = join(resolveOtaCacheDir(cacheDir), 'reload-unscoped', 'result.json')
    mkdirSync(join(resolveOtaCacheDir(cacheDir), 'reload-unscoped'), { recursive: true })
    writeFileSync(
      otaStatePath,
      JSON.stringify({ checkedAt: Date.now(), status: 'updated', latestVersion: '9.9.9' }),
    )

    const engBoard = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId: engBoardId,
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer'],
      tasks: [
        {
          id: 't-eng-1',
          key: 'ENG-1',
          title: 'Eng runner task',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    const cntBoard = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId: cntBoardId,
      boardName: 'Content',
      boardKey: 'CNT',
      roles: ['writer'],
      tasks: [
        {
          id: 't-cnt-1',
          key: 'CNT-1',
          title: 'Unconfigured board item',
          status: 'Ready',
          role: 'writer',
        },
      ],
    })
    const project = new FakeProject({
      endpoint: TEST_MCP,
      projectId,
      boards: [engBoard, cntBoard],
      disableStream: true,
    })
    server.use(...project.createHandlers())

    const memoryWt = {
      ensureWorktree: async ({ repoRoot }: { repoRoot: string }) => ({
        path: repoRoot,
        inPlace: true,
        created: false,
        bootstrapped: false,
      }),
      isClean: async () => true,
      removeWorktree: async () => ({ removed: false, reason: 'in_place' as const }),
    }
    const dispatchedFirst: string[] = []
    const relaunchedSpecs: Array<{ command: string; args: readonly string[]; cwd: string }> = []

    const tty1 = makeMockTty(120, 30)

    const session1Promise = runCli(['tui', '--run'], {
      configDir,
      cacheDir,
      cwd: workspaceDir,
      homeDir,
      env: { NO_COLOR: '1' },
      stdin: tty1.ttyIn,
      stdout: tty1.ttyOut,
      worktreeProvider: memoryWt,
      spawner: (spec) => {
        dispatchedFirst.push(spec.env['SUPERSONIC_TASK_KEY'] ?? '')
        return {
          pid: 61001,
          waitForExit: async () => await new Promise(() => {}),
        }
      },
      updater: {
        currentVersion: '0.54.0',
        execPath: '/usr/local/bin/supersonic',
        argv1: '/$bunfs/root/supersonic',
        isBunCompiled: true,
        autoUpdateImpl: async () => ({ status: 'skipped', statePath: otaStatePath }),
      },
      relaunchProcess: async (spec) => {
        relaunchedSpecs.push({ command: spec.command, args: spec.args, cwd: spec.cwd })
        return 0
      },
    })

    // Wait for initial ENG render + runner dispatch
    for (let i = 0; i < 60 && !stripAnsi(tty1.chunks.join('')).includes('ENG-1'); i += 1) {
      await new Promise((r) => setTimeout(r, 15))
    }
    expect(stripAnsi(tty1.chunks.join(''))).toContain('↑ v9.9.9 ready · U reload')

    // Switch via `b` to CNT (board with NO runner roles) while runner remains ON
    tty1.ttyIn.write('b')
    for (let i = 0; i < 40 && !stripAnsi(tty1.chunks.join('')).includes('Switch Board'); i += 1) {
      await new Promise((r) => setTimeout(r, 15))
    }
    tty1.ttyIn.write('j\r')
    for (let i = 0; i < 60 && !stripAnsi(tty1.chunks.join('')).includes('CNT-1'); i += 1) {
      await new Promise((r) => setTimeout(r, 15))
    }

    // Trigger U reload while viewing CNT
    tty1.ttyIn.write('U')
    const res1 = await session1Promise
    expect(res1.exitCode).toBe(0)
    expect(relaunchedSpecs).toEqual([
      {
        command: '/usr/local/bin/supersonic',
        args: ['tui', '--project', projectId, '--run'],
        cwd: workspaceDir,
      },
    ])
    // Last accessed board persisted so relaunch restores CNT without constraining scopedBoardIds
    expect(getLastAccessedBoardId(cacheDir, TEST_SERVER, projectId)).toBe(cntBoardId)

    // Relaunch with the exact spawned args and a fresh claimable task on ENG:
    // proves relaunched TUI restores CNT, stays out of Runner Setup, and keeps runner ON across ENG!
    const engBoard2 = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId: engBoardId,
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer'],
      tasks: [
        {
          id: 't-eng-2',
          key: 'ENG-2',
          title: 'Post-reload eng task',
          status: 'Ready',
          role: 'developer',
        },
      ],
    })
    const project2 = new FakeProject({
      endpoint: TEST_MCP,
      projectId,
      boards: [engBoard2, cntBoard],
      disableStream: true,
    })
    server.use(...project2.createHandlers())

    const dispatchedAfterReload: string[] = []
    const tty2 = makeMockTty(120, 30)

    const session2Promise = runCli(relaunchedSpecs[0]!.args, {
      configDir,
      cacheDir,
      cwd: workspaceDir,
      homeDir,
      env: { NO_COLOR: '1' },
      stdin: tty2.ttyIn,
      stdout: tty2.ttyOut,
      worktreeProvider: memoryWt,
      spawner: (spec) => {
        dispatchedAfterReload.push(spec.env['SUPERSONIC_TASK_KEY'] ?? '')
        return {
          pid: 61002,
          waitForExit: async () => await new Promise(() => {}),
        }
      },
      updater: {
        currentVersion: '9.9.9',
        execPath: '/usr/local/bin/supersonic',
        argv1: '/$bunfs/root/supersonic',
        isBunCompiled: true,
        autoUpdateImpl: async () => ({ status: 'skipped', statePath: otaStatePath }),
      },
    })

    for (
      let i = 0;
      i < 80 &&
      (!stripAnsi(tty2.chunks.join('')).includes('CNT-1') || dispatchedAfterReload.length === 0);
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 20))
    }

    const relaunchedText = stripAnsi(tty2.chunks.join(''))
    expect(relaunchedText).toContain('Content · CNT')
    expect(relaunchedText).toContain('CNT-1')
    expect(relaunchedText).not.toContain('No boards enabled yet')
    expect(dispatchedAfterReload).toContain('ENG-2')

    tty2.ttyIn.write('q')
    const res2 = await session2Promise
    expect(res2.exitCode).toBe(0)
  })

  it('supports supersonic tui --view <docs|calendar|workers>, --doc <id>, and --once --json for docs and calendar', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const boardId = 'c4a60829-f2ef-41bc-a26e-80e4ba66c873'

    saveProjectConfig(workspaceDir, {
      project_id: projectId,
      board_id: boardId,
      server_url: TEST_SERVER,
    })
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        access_token: 'sup_views_tok_1234',
        token_type: 'Bearer',
        created_at: '2026-12-21T07:00:00Z',
      },
      configDir,
    )

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method !== 'tools/call') {
          return {}
        }
        const name = body.params?.['name']
        const meta = resolveDefaultProjectBoardTool(body, projectId, boardId)
        if (meta) {
          return meta
        }
        const parsedArgs = z.record(z.string(), z.unknown()).safeParse(body.params?.['arguments'])
        const args = parsedArgs.success ? parsedArgs.data : {}
        if (name === 'list_tasks') {
          return {
            structuredContent: {
              board: {
                id: boardId,
                name: 'Engineering',
                key: 'ENG',
                roles: ['developer'],
                stage_order: ['Ready', 'In progress'],
                statuses: {
                  Ready: { kind: 'claimable', role: null },
                  'In progress': { kind: 'working', role: null },
                },
              },
              items: [
                {
                  id: 't-215',
                  key: 'ENG-215',
                  title: 'Docs & Calendar TUI',
                  status: 'In progress',
                  role: 'developer',
                  assignee_kind: 'role',
                  due_date: '2099-12-22',
                },
              ],
              next: null,
              total: 1,
            },
          }
        }
        if (name === 'list_pages') {
          return {
            structuredContent: {
              items: [
                { id: 'doc-1', title: 'Architecture', parent_id: null, position: 0 },
                { id: 'doc-2', title: 'ADR-001', parent_id: 'doc-1', position: 0 },
              ],
              next: null,
            },
          }
        }
        if (name === 'read_document') {
          return {
            structuredContent: {
              id: String(args['document_id']),
              title: 'ADR-001',
              revision: 3,
              markdown: '# ADR-001\n\nUse `@earendil-works/pi-tui`.',
            },
          }
        }
        if (name === 'list_events') {
          return {
            structuredContent: {
              items: [
                {
                  id: 'ev-1',
                  title: 'Release Sync',
                  starts_at: '2099-12-22T15:00:00Z',
                  ends_at: '2099-12-22T16:00:00Z',
                  document_id: 'doc-1',
                  task_ids: ['t-215'],
                },
              ],
              next: null,
            },
          }
        }
        return {}
      }, TEST_MCP),
    )

    // 1. --view docs --doc doc-2 --once --json
    const docsJsonRes = await runCli(
      ['tui', '--view', 'docs', '--doc', 'doc-2', '--once', '--json'],
      { configDir, cwd: workspaceDir, env: {} },
    )
    expect(docsJsonRes.exitCode).toBe(0)
    const docsJson = TuiDocsSnapshotJsonSchema.parse(JSON.parse(docsJsonRes.stdout))
    expect(docsJson.pages).toHaveLength(2)
    expect(docsJson.pages[0]?.url).toBe(`${TEST_SERVER}/projects/${projectId}/documents/doc-1`)
    expect(docsJson.document?.id).toBe('doc-2')
    expect(docsJson.document?.revision).toBe(3)
    expect(docsJson.document?.url).toBe(`${TEST_SERVER}/projects/${projectId}/documents/doc-2`)

    // 2. --view docs --once (text snapshot)
    const docsTextRes = await runCli(['tui', '--view', 'docs', '--once'], {
      configDir,
      cwd: workspaceDir,
      env: {},
    })
    expect(docsTextRes.exitCode).toBe(0)
    expect(docsTextRes.stdout).toContain('Architecture')
    expect(docsTextRes.stdout).toContain('ADR-001')

    // 3. --view calendar --once --json
    const calJsonRes = await runCli(['tui', '--view', 'calendar', '--once', '--json'], {
      configDir,
      cwd: workspaceDir,
      env: {},
    })
    expect(calJsonRes.exitCode).toBe(0)
    const calJson = TuiCalendarSnapshotJsonSchema.parse(JSON.parse(calJsonRes.stdout))
    expect(calJson.events).toHaveLength(1)
    expect(calJson.events[0]?.url).toBe(`${TEST_SERVER}/projects/${projectId}/calendar/ev-1`)
    expect(calJson.events[0]?.document_url).toBe(
      `${TEST_SERVER}/projects/${projectId}/documents/doc-1`,
    )
    expect(calJson.deadlines).toHaveLength(1)
    expect(calJson.deadlines[0]?.key).toBe('ENG-215')
    expect(calJson.deadlines[0]?.due_date).toBe('2099-12-22')
    expect(calJson.deadlines[0]?.url).toBe(`${TEST_SERVER}/projects/${projectId}/tasks/t-215`)

    // 4. --view calendar --once (text snapshot)
    const calTextRes = await runCli(['tui', '--view', 'calendar', '--once'], {
      configDir,
      cwd: workspaceDir,
      env: {},
    })
    expect(calTextRes.exitCode).toBe(0)
    expect(calTextRes.stdout).toContain('Release Sync')
    expect(calTextRes.stdout).toContain('ENG-215')

    // 5. --view invalid returns exitCode 1
    const invalidRes = await runCli(['tui', '--view', 'bogus', '--once'], {
      configDir,
      cwd: workspaceDir,
      env: {},
    })
    expect(invalidRes.exitCode).toBe(1)
    expect(invalidRes.stderr).toContain('Invalid --view')
  })

  it('refuses ambiguous multi-project/board workspaces in non-TTY and --json modes without corrupting stdout', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const projectA = '11111111-1111-4111-8111-111111111111'
    const projectB = '22222222-2222-4222-8222-222222222222'
    const boardEng = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const boardPrd = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        access_token: 'sup_resolve_tok_1234',
        token_type: 'Bearer',
        created_at: '2026-12-21T07:00:00Z',
      },
      configDir,
    )

    server.use(
      ...createSupersonicHandlers((body) => {
        if (body.method !== 'tools/call') {
          return {}
        }
        const name = body.params?.['name']
        if (name === 'list_projects') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  projects: [
                    { id: projectA, name: 'Supersonic' },
                    { id: projectB, name: 'Docs' },
                  ],
                }),
              },
            ],
          }
        }
        if (name === 'get_project_context') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  project_id: projectA,
                  boards: [
                    { id: boardEng, name: 'Engineering', key: 'ENG', archived: false },
                    { id: boardPrd, name: 'Product', key: 'PRD', archived: false },
                  ],
                  archived_boards: [],
                }),
              },
            ],
          }
        }
        return {}
      }, TEST_MCP),
    )

    const multiProjectJson = await runCli(['tui', '--once', '--json'], {
      configDir,
      cwd: workspaceDir,
      env: {},
    })
    expect(multiProjectJson.exitCode).toBe(1)
    expect(multiProjectJson.stdout).toBe('')
    expect(multiProjectJson.stderr).toContain(`Supersonic (${projectA})`)
    expect(multiProjectJson.stderr).toContain(`Docs (${projectB})`)
    expect(multiProjectJson.stderr).toContain('--project')

    const multiBoardNonTty = await runCli(['tui', '--once', '--project', projectA], {
      configDir,
      cwd: workspaceDir,
      env: {},
    })
    expect(multiBoardNonTty.exitCode).toBe(1)
    expect(multiBoardNonTty.stdout).toBe('')
    expect(multiBoardNonTty.stderr).toContain(`Engineering [ENG] (${boardEng})`)
    expect(multiBoardNonTty.stderr).toContain(`Product [PRD] (${boardPrd})`)
    expect(multiBoardNonTty.stderr).toContain('--board')
  })

  it('dispatches leading global flags before subcommands instead of silently routing to tui, and formats --json auth/usage errors as JSON', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const homeDir = makeTempDir()
    const projectId = '11111111-1111-4111-8111-111111111111'
    const boardId = '22222222-2222-4222-8222-222222222222'
    const taskId = '33333333-3333-4333-8333-333333333333'
    const overrideServer = 'http://127.0.0.1:61290'

    saveProjectConfig(workspaceDir, { project_id: projectId, board_id: boardId })

    // 1. Leading --server before `open --print-url` prints the URL instead of launching TUI
    const openRes = await runCli(['--server', overrideServer, 'open', '--print-url'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
      env: {},
    })
    expect(openRes.exitCode).toBe(0)
    expect(openRes.stdout.trim()).toBe(`${overrideServer}/projects/${projectId}/boards/${boardId}`)

    const jsonErrorSchema = z.object({
      error: z.object({
        code: z.string(),
        message: z.string(),
      }),
    })

    // 2. Leading --server before `tasks list --json` when unauthenticated returns structured JSON error
    const unauthTasksRes = await runCli(
      ['--server', 'http://127.0.0.1:1', 'tasks', 'list', '--json'],
      {
        configDir,
        cwd: workspaceDir,
        homeDir,
        env: {},
      },
    )
    expect(unauthTasksRes.exitCode).toBe(1)
    expect(unauthTasksRes.stdout).toBe('')
    const unauthTasksJson = jsonErrorSchema.parse(JSON.parse(unauthTasksRes.stderr))
    expect(unauthTasksJson.error.code).toBe('not_authenticated')
    expect(unauthTasksJson.error.message).toContain('http://127.0.0.1:1')

    // 3. Leading --server with --json (TUI shorthand) when unauthenticated also returns structured JSON error
    const unauthTuiJsonRes = await runCli(['--server', 'http://127.0.0.1:1', '--json'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
      env: {},
    })
    expect(unauthTuiJsonRes.exitCode).toBe(1)
    expect(unauthTuiJsonRes.stdout).toBe('')
    const unauthTuiJson = jsonErrorSchema.parse(JSON.parse(unauthTuiJsonRes.stderr))
    expect(unauthTuiJson.error.code).toBe('not_authenticated')
    expect(unauthTuiJson.error.message).toContain('http://127.0.0.1:1')

    // 4. Authenticated `supersonic --server <url> tasks list --json` executes tasks list, not tui snapshot
    saveCredential(
      {
        kind: 'api_key',
        access_token: 'sup_test_leading_flag',
        token_type: 'Bearer',
        server_url: overrideServer,
        created_at: new Date().toISOString(),
      },
      configDir,
    )

    server.use(
      createMcpHandler((body) => {
        if (body.method !== 'tools/call') return {}
        const name = body.params?.['name']
        if (name === 'list_projects') {
          return { structuredContent: { projects: [{ id: projectId, name: 'Supersonic' }] } }
        }
        if (name === 'get_project_context') {
          return {
            structuredContent: {
              boards: [{ id: boardId, name: 'Engineering', key: 'ENG', archived: false }],
            },
          }
        }
        if (name === 'list_tasks') {
          return {
            structuredContent: {
              board: {
                id: boardId,
                name: 'Engineering',
                key: 'ENG',
                roles: ['developer'],
                stage_order: ['Ready'],
                statuses: { Ready: { kind: 'claimable', role: 'developer' } },
              },
              items: [
                {
                  id: taskId,
                  key: 'ENG-1',
                  title: 'Leading flag task',
                  status: 'Ready',
                  role: 'developer',
                  leased: false,
                  claimable: true,
                  assignee_kind: 'role',
                  assignee_handle: null,
                },
              ],
              next: null,
            },
          }
        }
        return {}
      }, `${overrideServer}/mcp`),
    )

    const tasksRes = await runCli(
      [
        `--server=${overrideServer}`,
        '--project',
        projectId,
        '--board',
        boardId,
        'tasks',
        'list',
        '--json',
      ],
      {
        configDir,
        cwd: workspaceDir,
        homeDir,
        env: {},
      },
    )
    expect(tasksRes.exitCode).toBe(0)
    const tasksJson = z
      .object({
        schema_version: z.number().optional(),
        items: z.array(z.object({ key: z.string(), title: z.string() })),
      })
      .parse(JSON.parse(tasksRes.stdout))
    expect(tasksJson.schema_version).toBeUndefined()
    expect(tasksJson.items).toHaveLength(1)
    expect(tasksJson.items[0]?.key).toBe('ENG-1')

    // 5. Leading --server before `agent setup --help` preserves agent subcommand dispatch
    const agentHelpRes = await runCli(['--server', overrideServer, 'agent', 'setup', '--help'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
      env: {},
    })
    expect(agentHelpRes.exitCode).toBe(0)
    expect(agentHelpRes.stdout).toContain('supersonic agent setup')

    // 6. Unknown leading flags, missing values, unknown subcommands, and TUI-only flags before subcommands fail cleanly
    const unknownFlagRes = await runCli(['--bogus-flag'], { configDir, cwd: workspaceDir, env: {} })
    expect(unknownFlagRes.exitCode).toBe(1)
    expect(unknownFlagRes.stderr).toContain('Unknown option: --bogus-flag')

    const unknownFlagJsonRes = await runCli(['--bogus-flag', '--json'], {
      configDir,
      cwd: workspaceDir,
      env: {},
    })
    expect(unknownFlagJsonRes.exitCode).toBe(1)
    expect(jsonErrorSchema.parse(JSON.parse(unknownFlagJsonRes.stderr)).error.code).toBe(
      'unknown_option',
    )

    const missingValRes = await runCli(['--server'], { configDir, cwd: workspaceDir, env: {} })
    expect(missingValRes.exitCode).toBe(1)
    expect(missingValRes.stderr).toContain('Missing value for --server')

    const unknownCmdAfterFlag = await runCli(['--server', overrideServer, 'nonexistent'], {
      configDir,
      cwd: workspaceDir,
      env: {},
    })
    expect(unknownCmdAfterFlag.exitCode).toBe(1)
    expect(unknownCmdAfterFlag.stderr).toContain('Unknown command: nonexistent')

    const tuiFlagBeforeCmd = await runCli(['--once', 'tasks', 'list'], {
      configDir,
      cwd: workspaceDir,
      env: {},
    })
    expect(tuiFlagBeforeCmd.exitCode).toBe(1)
    expect(tuiFlagBeforeCmd.stderr).toContain('TUI-only options cannot be used before "tasks"')
  })

  it('reports accurate MCP client status without stale auto-bridge copy in supersonic status', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const homeDir = makeTempDir()

    const statusRes = await runCli(['status'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
      env: {},
    })
    expect(statusRes.exitCode).toBe(0)
    expect(statusRes.stdout).not.toContain('auto-bridge')
    expect(statusRes.stdout).toContain('Pi: CLI + Skills (run "supersonic agent setup pi")')
    expect(statusRes.stdout).toContain(
      'Claude Code: not configured (run "supersonic agent setup claude-code")',
    )
    expect(statusRes.stdout).toContain(
      'Antigravity: not configured (run "supersonic agent setup antigravity")',
    )
  })

  it('watches all enabled boards by default for tui --run / --run --headless, supports repeatable & comma-separated --board scoping (UUID or key), fails fast when zero boards/roles enabled, and summarizes runner boards in status (ENG-317)', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const homeDir = makeTempDir()
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const engBoardId = 'c4a60829-f2ef-41bc-a26e-80e4ba66c873'
    const cntBoardId = 'd9f12c34-5566-4777-8888-fedcba987654'
    const opsBoardId = 'b7e34a10-2211-4455-8899-abcdef012345'

    // Workspace board_id points ONLY to ENG — must NEVER restrict no-flag multi-board runner!
    saveProjectConfig(workspaceDir, { project_id: projectId, board_id: engBoardId })
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        access_token: 'sup_multiboard_cli_tok',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )
    saveLocalConfig(workspaceDir, {
      server_url: TEST_SERVER,
      runner: {
        cooldown_ms: 1_000,
        max_concurrency: 2,
        boards: {
          [engBoardId]: {
            name: 'Engineering',
            enabled: true,
            roles: {
              developer: { agent: 'codex', max_concurrency: 1, worktree: false },
              reviewer: { agent: 'claude-code', enabled: false },
            },
          },
          [cntBoardId]: {
            name: 'Content',
            enabled: true,
            roles: {
              writer: { agent: 'opencode', max_concurrency: 1, worktree: false },
            },
          },
          [opsBoardId]: {
            name: 'Ops',
            enabled: false,
            roles: {
              operator: { agent: 'pi', max_concurrency: 1, worktree: false },
            },
          },
        },
      },
    })

    // 1) supersonic status summarizes enabled boards, active role counts, disabled boards/roles, and global cap
    const statusRes = await runCli(['status'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
      env: {},
    })
    expect(statusRes.exitCode).toBe(0)
    expect(statusRes.stdout).toContain(
      'Runner: 2 enabled boards (2 active roles; global max concurrency: 2)',
    )
    expect(statusRes.stdout).toContain('Engineering')
    expect(statusRes.stdout).toContain('1 active role: developer; 1 disabled')
    expect(statusRes.stdout).toContain('Content')
    expect(statusRes.stdout).toContain('Ops')
    expect(statusRes.stdout).toContain('disabled (1 role preserved)')

    const makeMultiBoardProject = () => {
      const engBoard = new FakeBoard({
        endpoint: TEST_MCP,
        projectId,
        boardId: engBoardId,
        boardName: 'Engineering',
        boardKey: 'ENG',
        roles: ['developer', 'reviewer'],
        tasks: [
          { id: 't-eng-1', key: 'ENG-1', title: 'ENG task', status: 'Ready', role: 'developer' },
        ],
      })
      const cntBoard = new FakeBoard({
        endpoint: TEST_MCP,
        projectId,
        boardId: cntBoardId,
        boardName: 'Content',
        boardKey: 'CNT',
        roles: ['writer'],
        tasks: [
          { id: 't-cnt-1', key: 'CNT-1', title: 'CNT task', status: 'Ready', role: 'writer' },
        ],
      })
      const opsBoard = new FakeBoard({
        endpoint: TEST_MCP,
        projectId,
        boardId: opsBoardId,
        boardName: 'Ops',
        boardKey: 'OPS',
        roles: ['operator'],
        tasks: [
          { id: 't-ops-1', key: 'OPS-1', title: 'OPS task', status: 'Ready', role: 'operator' },
        ],
      })
      return new FakeProject({
        endpoint: TEST_MCP,
        projectId,
        boards: [engBoard, cntBoard, opsBoard],
        disableStream: true,
      })
    }

    const memoryWt = {
      ensureWorktree: async ({ repoRoot }: { repoRoot: string }) => ({
        path: repoRoot,
        inPlace: true,
        created: false,
        bootstrapped: false,
      }),
      isClean: async () => true,
      removeWorktree: async () => ({ removed: false, reason: 'in_place' as const }),
    }

    // 2) No --board flag: watches ALL enabled boards (ENG + CNT), skips disabled OPS!
    const projectAll = makeMultiBoardProject()
    server.use(...projectAll.createHandlers())
    const launchedAll: string[] = []
    const noFlagRes = await runCli(['tui', '--run', '--headless', '--once'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
      stdin: Object.assign(new PassThrough(), { isTTY: true }),
      stdout: Object.assign(new PassThrough(), { isTTY: true }),
      worktreeProvider: memoryWt,
      spawner: (spec) => {
        launchedAll.push(spec.env['SUPERSONIC_TASK_ID'] ?? '')
        return { waitForExit: async () => ({ exitCode: 0 }) }
      },
    })
    expect(noFlagRes.exitCode).toBe(0)
    expect(launchedAll).toContain('t-eng-1')
    expect(launchedAll).toContain('t-cnt-1')
    expect(launchedAll).not.toContain('t-ops-1')
    // Project-scoped poll (no board_id) because >1 board watched
    expect(projectAll.pollRequests[0]?.arguments).toEqual({ project_id: projectId })

    // 3) Explicit --board (case-insensitive key) strictly scopes to CNT only!
    const projectCntOnly = makeMultiBoardProject()
    server.use(...projectCntOnly.createHandlers())
    const launchedCnt: string[] = []
    const singleScopeRes = await runCli(['tui', '--run', '--once', '--board', 'cnt'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
      worktreeProvider: memoryWt,
      spawner: (spec) => {
        launchedCnt.push(spec.env['SUPERSONIC_TASK_ID'] ?? '')
        return { waitForExit: async () => ({ exitCode: 0 }) }
      },
    })
    expect(singleScopeRes.exitCode).toBe(0)
    expect(launchedCnt).toEqual(['t-cnt-1'])
    // Single-board narrowed scope retains board_id filter!
    expect(projectCntOnly.pollRequests[0]?.arguments).toEqual({
      project_id: projectId,
      board_id: cntBoardId,
    })

    // 4) Comma-separated --board (mix of UUID and key) watches both scoped boards
    const projectComma = makeMultiBoardProject()
    server.use(...projectComma.createHandlers())
    const launchedComma: string[] = []
    const commaScopeRes = await runCli(['tui', '--run', '--once', `--board=${engBoardId},cnt`], {
      configDir,
      cwd: workspaceDir,
      homeDir,
      worktreeProvider: memoryWt,
      spawner: (spec) => {
        launchedComma.push(spec.env['SUPERSONIC_TASK_ID'] ?? '')
        return { waitForExit: async () => ({ exitCode: 0 }) }
      },
    })
    expect(commaScopeRes.exitCode).toBe(0)
    expect(launchedComma).toContain('t-eng-1')
    expect(launchedComma).toContain('t-cnt-1')
    expect(launchedComma).not.toContain('t-ops-1')

    // Repeatable --board ENG --board CNT also works
    const projectRepeat = makeMultiBoardProject()
    server.use(...projectRepeat.createHandlers())
    const launchedRepeat: string[] = []
    const repeatScopeRes = await runCli(
      ['tui', '--run', '--once', '--board', 'ENG', '--board', 'CNT'],
      {
        configDir,
        cwd: workspaceDir,
        homeDir,
        worktreeProvider: memoryWt,
        spawner: (spec) => {
          launchedRepeat.push(spec.env['SUPERSONIC_TASK_ID'] ?? '')
          return { waitForExit: async () => ({ exitCode: 0 }) }
        },
      },
    )
    expect(repeatScopeRes.exitCode).toBe(0)
    expect(launchedRepeat).toContain('t-eng-1')
    expect(launchedRepeat).toContain('t-cnt-1')

    // 5) Scoping explicitly to disabled board OPS fails fast with exit 1 (never falls back to ENG/CNT!)
    const projectDisabledScope = makeMultiBoardProject()
    server.use(...projectDisabledScope.createHandlers())
    const disabledScopeRes = await runCli(['tui', '--run', '--once', '--board', 'ops'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
      worktreeProvider: memoryWt,
      spawner: () => ({ waitForExit: async () => ({ exitCode: 0 }) }),
    })
    expect(disabledScopeRes.exitCode).toBe(1)
    expect(disabledScopeRes.stderr).toContain('No runner roles configured or enabled')
    expect(disabledScopeRes.stderr).toContain('OPS')

    // 6) Zero enabled boards/roles globally -> headless --run fails fast with exit 1
    saveLocalConfig(workspaceDir, {
      server_url: TEST_SERVER,
      runner: {
        boards: {
          [engBoardId]: {
            enabled: false,
            roles: { developer: { agent: 'codex' } },
          },
          [cntBoardId]: {
            enabled: true,
            roles: { writer: { agent: 'opencode', enabled: false } },
          },
        },
      },
    })
    const zeroEnabledRes = await runCli(['tui', '--run', '--headless'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
      stdin: Object.assign(new PassThrough(), { isTTY: true }),
      stdout: Object.assign(new PassThrough(), { isTTY: true }),
    })
    expect(zeroEnabledRes.exitCode).toBe(1)
    expect(zeroEnabledRes.stderr).toContain('No runner roles configured or enabled')

    // 7) tui --help documents --headless
    const tuiHelpRes = await runCli(['tui', '--help'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
    })
    expect(tuiHelpRes.exitCode).toBe(0)
    expect(tuiHelpRes.stdout).toContain('--headless')

    // 8) An unrelated enabled board with a missing-agent role must NOT break --once, --json,
    //    --configure-runner, or --run --board <valid-board>
    saveLocalConfig(workspaceDir, {
      server_url: TEST_SERVER,
      runner: {
        boards: {
          [engBoardId]: {
            name: 'Engineering',
            enabled: true,
            roles: {
              // Missing agent & no default_agent — intentionally misconfigured!
              developer: { max_concurrency: 1 },
            },
          },
          [cntBoardId]: {
            name: 'Content',
            enabled: true,
            roles: {
              writer: { agent: 'opencode', max_concurrency: 1, worktree: false },
            },
          },
        },
      },
    })

    const projectBrokenOther = makeMultiBoardProject()
    server.use(...projectBrokenOther.createHandlers())

    const onceJsonRes = await runCli(['tui', '--once', '--json'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
    })
    expect(onceJsonRes.exitCode).toBe(0)

    const onceRes = await runCli(['tui', '--once'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
    })
    expect(onceRes.exitCode).toBe(0)

    const configureNonTtyRes = await runCli(['tui', '--configure-runner'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
    })
    expect(configureNonTtyRes.exitCode).toBe(1)
    expect(configureNonTtyRes.stderr).toContain('Interactive TTY is required')

    const launchedScopedValid: string[] = []
    const scopedValidRunRes = await runCli(
      ['tui', '--run', '--headless', '--once', '--board', 'cnt'],
      {
        configDir,
        cwd: workspaceDir,
        homeDir,
        worktreeProvider: memoryWt,
        spawner: (spec) => {
          launchedScopedValid.push(spec.env['SUPERSONIC_TASK_ID'] ?? '')
          return { waitForExit: async () => ({ exitCode: 0 }) }
        },
      },
    )
    expect(scopedValidRunRes.exitCode).toBe(0)
    expect(launchedScopedValid).toEqual(['t-cnt-1'])
  })

  it('applies interactive TUI last_board_id precedence (explicit --board > active last_board_id > config board_id > enabled runner board > first active), falls back on archived last_board_id, and isolates non-interactive CLI & runner scope (ENG-318)', async () => {
    const configDir = makeTempDir()
    const cacheDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const homeDir = makeTempDir()
    const projectId = '11111111-1111-4111-8111-111111111111'
    const engBoardId = '22222222-2222-4222-8222-222222222222'
    const cntBoardId = '33333333-3333-4333-8333-333333333333'
    const opsBoardId = '44444444-4444-4444-8444-444444444444'

    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        access_token: 'sup_last_board_tok',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )
    saveProjectConfig(workspaceDir, {
      project_id: projectId,
      board_id: engBoardId,
      server_url: TEST_SERVER,
    })
    saveLocalConfig(workspaceDir, {
      runner: {
        boards: {
          [engBoardId]: {
            name: 'Engineering',
            enabled: true,
            roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: false } },
          },
          [cntBoardId]: {
            name: 'Content',
            enabled: true,
            roles: { writer: { agent: 'claude-code', max_concurrency: 1, worktree: false } },
          },
        },
      },
    })

    const engBoard = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId: engBoardId,
      boardName: 'Engineering',
      boardKey: 'ENG',
      roles: ['developer'],
      tasks: [
        { id: 't-eng-1', key: 'ENG-1', title: 'Eng item', status: 'Ready', role: 'developer' },
      ],
    })
    const cntBoard = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId: cntBoardId,
      boardName: 'Content',
      boardKey: 'CNT',
      roles: ['writer'],
      tasks: [{ id: 't-cnt-1', key: 'CNT-1', title: 'Cnt item', status: 'Ready', role: 'writer' }],
    })
    const opsBoard = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId: opsBoardId,
      boardName: 'Ops',
      boardKey: 'OPS',
      roles: ['operator'],
      tasks: [
        { id: 't-ops-1', key: 'OPS-1', title: 'Ops item', status: 'Ready', role: 'operator' },
      ],
    })
    const project = new FakeProject({
      endpoint: TEST_MCP,
      projectId,
      boards: [engBoard, cntBoard, opsBoard],
      disableStream: true,
    })
    server.use(...project.createHandlers())

    const runInteractiveAndQuit = async (cliArgs: string[]): Promise<string> => {
      const ttyIn = Object.assign(new PassThrough(), {
        isTTY: true,
        setRawMode: () => {},
      })
      const ttyOut = Object.assign(new PassThrough(), {
        isTTY: true,
        columns: 100,
        rows: 28,
      })
      const chunks: string[] = []
      ttyOut.on('data', (c: Buffer) => chunks.push(c.toString('utf8')))
      const p = runCli(cliArgs, {
        configDir,
        cacheDir,
        cwd: workspaceDir,
        homeDir,
        stdin: ttyIn,
        stdout: ttyOut,
        env: { NO_COLOR: '1', SUPERSONIC_NO_AUTO_UPDATE: '1' },
      })
      for (let i = 0; i < 40 && !stripAnsi(chunks.join('')).includes('Press ?'); i++) {
        await new Promise((r) => setTimeout(r, 15))
      }
      ttyIn.write('q')
      const res = await p
      expect(res.exitCode).toBe(0)
      return stripAnsi(chunks.join(''))
    }

    // Remember CNT in cacheDir/tui-state.json (while workspace config board_id is ENG)
    saveLastAccessedBoardId(cacheDir, TEST_SERVER, projectId, cntBoardId)
    expect(getLastAccessedBoardId(cacheDir, TEST_SERVER, projectId)).toBe(cntBoardId)

    // 1. Interactive `supersonic tui` uses remembered last_board_id (CNT) over config board_id (ENG)
    const outRemembered = await runInteractiveAndQuit(['tui'])
    expect(outRemembered).toContain('Content · CNT')
    expect(outRemembered).toContain('CNT-1')

    // 2. Explicit CLI --board OPS overrides remembered last_board_id (CNT)
    const outExplicit = await runInteractiveAndQuit(['tui', '--board', 'OPS'])
    expect(outExplicit).toContain('Ops · OPS')
    expect(outExplicit).toContain('OPS-1')

    // 3. Non-interactive commands (--once, --json) IGNORE last_board_id and still use workspace config board_id (ENG)!
    const onceRes = await runCli(['tui', '--once'], {
      configDir,
      cacheDir,
      cwd: workspaceDir,
      homeDir,
      env: { NO_COLOR: '1' },
    })
    expect(onceRes.exitCode).toBe(0)
    expect(onceRes.stdout).toContain('ENG-1')
    expect(onceRes.stdout).not.toContain('CNT-1')

    const jsonRes = await runCli(['tui', '--json'], {
      configDir,
      cacheDir,
      cwd: workspaceDir,
      homeDir,
    })
    expect(jsonRes.exitCode).toBe(0)
    const parsedJson = TuiBoardSnapshotJsonSchema.parse(JSON.parse(jsonRes.stdout))
    expect(parsedJson.board.id).toBe(engBoardId)

    // 4. Runner scope (--run --headless --once) is NEVER restricted by last_board_id (watches BOTH ENG & CNT!)
    const memoryWt = {
      ensureWorktree: async ({ repoRoot }: { repoRoot: string }) => ({
        path: repoRoot,
        inPlace: true,
        created: false,
        bootstrapped: false,
      }),
      isClean: async () => true,
      removeWorktree: async () => ({ removed: false, reason: 'in_place' as const }),
    }
    const dispatchedTasks: string[] = []
    const runnerRes = await runCli(['tui', '--run', '--headless', '--once'], {
      configDir,
      cacheDir,
      cwd: workspaceDir,
      homeDir,
      worktreeProvider: memoryWt,
      spawner: (spec) => {
        dispatchedTasks.push(spec.env['SUPERSONIC_TASK_KEY'] ?? '')
        return { waitForExit: async () => ({ exitCode: 0 }) }
      },
    })
    expect(runnerRes.exitCode).toBe(0)
    expect(dispatchedTasks.toSorted()).toEqual(['CNT-1', 'ENG-1'])

    // 5. Archived remembered last_board_id falls back silently to workspace config board_id (ENG)
    project.archiveBoard(cntBoardId, { emitEvent: false })
    const outArchivedFallback = await runInteractiveAndQuit(['tui'])
    expect(outArchivedFallback).toContain('Engineering · ENG')
    expect(outArchivedFallback).toContain('ENG-1')

    project.closeStreams()
  })
})

function writeProjectSkillsFixture(
  repoDir: string,
  commit: string,
): {
  lockPath: string
  skillMdPath: string
} {
  const skillDir = join(repoDir, '.agents', 'skills', 'supersonic')
  mkdirSync(skillDir, { recursive: true })
  const skillMdPath = join(skillDir, 'SKILL.md')
  writeFileSync(skillMdPath, '# Local tracked skill\n', 'utf8')
  const lockPath = join(repoDir, 'skills-lock.json')
  writeFileSync(
    lockPath,
    `${JSON.stringify(
      {
        version: 2,
        skills: {
          supersonic: {
            commit,
            skillPath: 'skills/supersonic/SKILL.md',
            source: OFFICIAL_SKILLS_SOURCE,
            sourceType: 'github',
          },
          'supersonic-worker': {
            commit,
            skillPath: 'skills/supersonic-worker/SKILL.md',
            source: OFFICIAL_SKILLS_SOURCE,
            sourceType: 'github',
          },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  return { lockPath, skillMdPath }
}

function writeGlobalSkillsFixture(homeDir: string, commit: string): string {
  const agentsDir = join(homeDir, '.agents')
  mkdirSync(join(agentsDir, 'skills', 'supersonic'), { recursive: true })
  writeFileSync(join(agentsDir, 'skills', 'supersonic', 'SKILL.md'), '# Global skill\n', 'utf8')
  const lockPath = join(agentsDir, '.skill-lock.json')
  writeFileSync(
    lockPath,
    `${JSON.stringify(
      {
        dismissed: {},
        skills: {
          supersonic: {
            commit,
            source: OFFICIAL_SKILLS_SOURCE,
            sourceType: 'github',
            sourceUrl: `https://github.com/${OFFICIAL_SKILLS_SOURCE}.git`,
          },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  return lockPath
}

describe('skill drift detection, supersonic update --skills & MCP skills bridge', () => {
  const OLD_SKILL_COMMIT = '618dec4a65aa31859a5dc5b1aa8ac039c05ea0c6'
  const NEW_SKILL_COMMIT = 'abcdef0123456789abcdef0123456789abcdef01'

  it('detects project skill drift on supersonic status without mutating files and enforces machine-mode suppression', async () => {
    const configDir = makeTempDir()
    const cacheDir = makeTempDir()
    const repoDir = makeTempDir()
    const homeDir = makeTempDir()
    const { lockPath, skillMdPath } = writeProjectSkillsFixture(repoDir, OLD_SKILL_COMMIT)
    const originalLock = readFileSync(lockPath, 'utf8')

    let githubHits = 0
    server.use(
      http.get(SKILLS_UPSTREAM_COMMIT_URL, () => {
        githubHits += 1
        return HttpResponse.json({ sha: NEW_SKILL_COMMIT })
      }),
    )

    const ttyOut = makeMockTty(100, 30).ttyOut
    const nowMs = Date.parse('2026-12-24T06:00:00.000Z')
    const updater = {
      currentVersion: '0.37.3',
      execPath: '/usr/local/bin/supersonic',
      argv1: '/$bunfs/root/supersonic',
      now: () => nowMs,
      autoUpdateImpl: async () => ({ status: 'skipped' as const }),
    }

    // 1. Interactive TTY status detects drift, caches upstream commit, emits concise notice, never mutates
    const statusRes = await runCli(['status'], {
      configDir,
      cacheDir,
      cwd: repoDir,
      homeDir,
      env: {},
      stdout: ttyOut,
      updater,
    })
    expect(statusRes.exitCode).toBe(0)
    expect(githubHits).toBe(1)
    expect(statusRes.stdout).toContain('Agent Skills:')
    expect(statusRes.stdout).toContain('618dec4 — update available -> abcdef0')
    expect(statusRes.stderr).toContain(
      'Supersonic skills update available — run supersonic update --skills',
    )
    expect(readFileSync(lockPath, 'utf8')).toBe(originalLock)
    expect(readFileSync(skillMdPath, 'utf8')).toBe('# Local tracked skill\n')
    expect(loadUpdateState(cacheDir).skills_latest_commit).toBe(NEW_SKILL_COMMIT)

    // 2. Machine-mode suppression: CI=1, SUPERSONIC_NO_AUTO_UPDATE=1, and non-TTY suppress stderr notice
    for (const suppressedEnv of [{ CI: '1' }, { SUPERSONIC_NO_AUTO_UPDATE: '1' }]) {
      const res = await runCli(['status'], {
        configDir,
        cacheDir,
        cwd: repoDir,
        homeDir,
        env: suppressedEnv,
        stdout: ttyOut,
        updater,
      })
      expect(res.exitCode).toBe(0)
      expect(res.stderr).toBe('')
      expect(res.stdout).not.toContain('update available')
    }

    const nonTtyStatus = await runCli(['status'], {
      configDir,
      cacheDir,
      cwd: repoDir,
      homeDir,
      env: {},
      stdout: new PassThrough(),
      updater,
    })
    expect(nonTtyStatus.exitCode).toBe(0)
    expect(nonTtyStatus.stderr).toBe('')
    // Cache is fresh within 24h so no extra GitHub call was made
    expect(githubHits).toBe(1)
  })

  it('supports supersonic update --skills (--project, --global, --check, --dry-run, --json, and missing-tool fallback)', async () => {
    const configDir = makeTempDir()
    const cacheDir = makeTempDir()
    const repoDir = makeTempDir()
    const homeDir = makeTempDir()
    const { lockPath } = writeProjectSkillsFixture(repoDir, OLD_SKILL_COMMIT)
    writeGlobalSkillsFixture(homeDir, OLD_SKILL_COMMIT)
    const originalProjectLock = readFileSync(lockPath, 'utf8')

    server.use(
      http.get(SKILLS_UPSTREAM_COMMIT_URL, () => HttpResponse.json({ sha: NEW_SKILL_COMMIT })),
    )

    // Help documents --skills flags
    const helpRes = await runCli(['update', '--help'])
    expect(helpRes.exitCode).toBe(0)
    expect(helpRes.stdout).toContain('--skills')
    expect(helpRes.stdout).toContain('--project')
    expect(helpRes.stdout).toContain('--global')
    expect(helpRes.stdout).toContain('--dry-run')

    // Invalid flag combinations fail cleanly (text & JSON)
    const conflictRes = await runCli(['update', '--skills', '--project', '--global', '--json'], {
      configDir,
      cacheDir,
      cwd: repoDir,
      homeDir,
      env: {},
    })
    expect(conflictRes.exitCode).toBe(1)
    expect(JSON.parse(conflictRes.stderr)).toMatchObject({
      error: { code: 'invalid_option' },
    })

    const dryWithoutSkills = await runCli(['update', '--dry-run'], {
      configDir,
      cacheDir,
      cwd: repoDir,
      homeDir,
      env: {},
    })
    expect(dryWithoutSkills.exitCode).toBe(1)
    expect(dryWithoutSkills.stderr).toContain('requires --skills')

    // 1. --skills --check --json (read-only)
    const checkRes = await runCli(['update', '--skills', '--project', '--check', '--json'], {
      configDir,
      cacheDir,
      cwd: repoDir,
      homeDir,
      env: {},
    })
    expect(checkRes.exitCode).toBe(0)
    expect(checkRes.stderr).toBe('')
    const checkJson = SkillsUpdateCommandJsonSchema.parse(JSON.parse(checkRes.stdout))
    expect(checkJson).toMatchObject({
      scope: 'project',
      action: 'check_only',
      updated: false,
      update_available: true,
      installed_commit: OLD_SKILL_COMMIT,
      upstream_commit: NEW_SKILL_COMMIT,
    })
    expect(readFileSync(lockPath, 'utf8')).toBe(originalProjectLock)

    // 2. --skills --dry-run (never executes skills binary or mutates files)
    const dryCommands: string[] = []
    const dryRes = await runCli(['update', '--skills', '--project', '--dry-run'], {
      configDir,
      cacheDir,
      cwd: repoDir,
      homeDir,
      env: {},
      updater: {
        isSkillsBinaryInstalled: (bin) => bin === 'bunx',
        runSkillsCommand: async (bin) => {
          dryCommands.push(bin)
          return { ok: true, exitCode: 0, stdout: '', stderr: '' }
        },
      },
    })
    expect(dryRes.exitCode).toBe(0)
    expect(dryRes.stdout).toContain(
      'bunx skills update -p -y --source supersonic-hq/supersonic-agent-skills',
    )
    expect(dryCommands).toHaveLength(0)
    expect(readFileSync(lockPath, 'utf8')).toBe(originalProjectLock)

    // 3. Missing-tool fallback prints exact fallback command
    const missingToolRes = await runCli(['update', '--skills', '--project'], {
      configDir,
      cacheDir,
      cwd: repoDir,
      homeDir,
      env: {},
      updater: {
        isSkillsBinaryInstalled: () => false,
      },
    })
    expect(missingToolRes.exitCode).toBe(1)
    expect(missingToolRes.stderr).toContain(
      'npx skills update -p -y --source supersonic-hq/supersonic-agent-skills',
    )

    // 4. Explicit --skills --project runs skills CLI update
    const projectRuns: Array<{ bin: string; args: readonly string[]; cwd?: string }> = []
    const projRes = await runCli(['update', '--skills', '--project', '--json'], {
      configDir,
      cacheDir,
      cwd: repoDir,
      homeDir,
      env: {},
      updater: {
        isSkillsBinaryInstalled: (bin) => bin === 'skills',
        runSkillsCommand: async (bin, args, opts) => {
          projectRuns.push({ bin, args, ...(opts?.cwd ? { cwd: opts.cwd } : {}) })
          writeProjectSkillsFixture(repoDir, NEW_SKILL_COMMIT)
          return { ok: true, exitCode: 0, stdout: 'ok', stderr: '' }
        },
      },
    })
    expect(projRes.exitCode).toBe(0)
    const projJson = SkillsUpdateCommandJsonSchema.parse(JSON.parse(projRes.stdout))
    expect(projJson).toMatchObject({
      scope: 'project',
      action: 'updated',
      updated: true,
      installed_commit: NEW_SKILL_COMMIT,
    })
    expect(projectRuns).toEqual([
      {
        bin: 'skills',
        args: ['update', '-p', '-y', '--source', OFFICIAL_SKILLS_SOURCE],
        cwd: repoDir,
      },
    ])

    // 5. Explicit --skills --global updates global skills with -g -y
    const globalRuns: Array<{ bin: string; args: readonly string[] }> = []
    const globalRes = await runCli(['update', '--skills', '--global'], {
      configDir,
      cacheDir,
      cwd: repoDir,
      homeDir,
      env: {},
      updater: {
        isSkillsBinaryInstalled: (bin) => bin === 'npx',
        runSkillsCommand: async (bin, args) => {
          globalRuns.push({ bin, args })
          writeGlobalSkillsFixture(homeDir, NEW_SKILL_COMMIT)
          return { ok: true, exitCode: 0, stdout: 'ok', stderr: '' }
        },
      },
    })
    expect(globalRes.exitCode).toBe(0)
    expect(globalRes.stdout).toContain('Updated Supersonic global skills')
    expect(globalRuns).toEqual([
      {
        bin: 'npx',
        args: ['skills', 'update', '-g', '-y', '--source', OFFICIAL_SKILLS_SOURCE],
      },
    ])
  })

  it('refreshes non-Git-tracked global skills alongside supersonic update without touching project repos', async () => {
    const configDir = makeTempDir()
    const cacheDir = makeTempDir()
    const repoDir = makeTempDir()
    const homeDir = makeTempDir()
    const { lockPath } = writeProjectSkillsFixture(repoDir, OLD_SKILL_COMMIT)
    const originalProjectLock = readFileSync(lockPath, 'utf8')
    writeGlobalSkillsFixture(homeDir, OLD_SKILL_COMMIT)

    server.use(
      http.get('https://registry.npmjs.org/@supersonic-hq%2Fcli/latest', () =>
        HttpResponse.json({ name: '@supersonic-hq/cli', version: '0.37.3' }),
      ),
      http.get(SKILLS_UPSTREAM_COMMIT_URL, () => HttpResponse.json({ sha: NEW_SKILL_COMMIT })),
    )

    // 1. --check never mutates global or project skills
    const checkCalls: string[] = []
    const checkRes = await runCli(['update', '--check', '--json'], {
      configDir,
      cacheDir,
      cwd: repoDir,
      homeDir,
      env: {},
      updater: {
        currentVersion: '0.37.3',
        execPath: '/Users/dev/.bun/bin/bun',
        argv1: '/Users/dev/.bun/install/global/node_modules/@supersonic-hq/cli/dist/index.js',
        isSkillsBinaryInstalled: () => true,
        runSkillsCommand: async (bin) => {
          checkCalls.push(bin)
          return { ok: true, exitCode: 0, stdout: '', stderr: '' }
        },
      },
    })
    expect(checkRes.exitCode).toBe(0)
    const checkJson = UpdateCommandJsonSchema.parse(JSON.parse(checkRes.stdout))
    expect(checkJson.global_skills).toMatchObject({
      installed: true,
      action: 'check_only',
      updated: false,
      update_available: true,
    })
    expect(checkCalls).toHaveLength(0)

    // 2. SUPERSONIC_NO_AUTO_UPDATE=1 skips auto-refreshing global skills during plain supersonic update
    const optOutCalls: string[] = []
    const optOutRes = await runCli(['update', '--json'], {
      configDir,
      cacheDir,
      cwd: repoDir,
      homeDir,
      env: { SUPERSONIC_NO_AUTO_UPDATE: '1' },
      updater: {
        currentVersion: '0.37.3',
        execPath: '/Users/dev/.bun/bin/bun',
        argv1: '/Users/dev/.bun/install/global/node_modules/@supersonic-hq/cli/dist/index.js',
        isSkillsBinaryInstalled: () => true,
        runSkillsCommand: async (bin) => {
          optOutCalls.push(bin)
          return { ok: true, exitCode: 0, stdout: '', stderr: '' }
        },
      },
    })
    expect(optOutRes.exitCode).toBe(0)
    expect(optOutCalls).toHaveLength(0)

    // 3. Plain supersonic update refreshes global skills (-g -y) while leaving project skills-lock.json untouched
    const ranGlobal: Array<{ bin: string; args: readonly string[] }> = []
    const updateRes = await runCli(['update', '--json'], {
      configDir,
      cacheDir,
      cwd: repoDir,
      homeDir,
      env: {},
      updater: {
        currentVersion: '0.37.3',
        execPath: '/Users/dev/.bun/bin/bun',
        argv1: '/Users/dev/.bun/install/global/node_modules/@supersonic-hq/cli/dist/index.js',
        isSkillsBinaryInstalled: (bin) => bin === 'skills',
        runSkillsCommand: async (bin, args) => {
          ranGlobal.push({ bin, args })
          writeGlobalSkillsFixture(homeDir, NEW_SKILL_COMMIT)
          return { ok: true, exitCode: 0, stdout: 'updated', stderr: '' }
        },
      },
    })
    expect(updateRes.exitCode).toBe(0)
    const updateJson = UpdateCommandJsonSchema.parse(JSON.parse(updateRes.stdout))
    expect(updateJson.global_skills).toMatchObject({
      installed: true,
      action: 'updated',
      updated: true,
      installed_commit: NEW_SKILL_COMMIT,
    })
    expect(ranGlobal).toEqual([
      {
        bin: 'skills',
        args: ['update', '-g', '-y', '--source', OFFICIAL_SKILLS_SOURCE],
      },
    ])
    // Project skills-lock.json was NEVER mutated
    expect(readFileSync(lockPath, 'utf8')).toBe(originalProjectLock)
  })

  it('treats global skills as global-only (not untracked project skills) when run from $HOME', async () => {
    const configDir = makeTempDir()
    const cacheDir = makeTempDir()
    const homeDir = makeTempDir()
    writeGlobalSkillsFixture(homeDir, OLD_SKILL_COMMIT)

    server.use(
      http.get(SKILLS_UPSTREAM_COMMIT_URL, () => HttpResponse.json({ sha: NEW_SKILL_COMMIT })),
    )

    // 1. supersonic status from $HOME reports Project: not installed and Global drift only
    const statusRes = await runCli(['status'], {
      configDir,
      cacheDir,
      cwd: homeDir,
      homeDir,
      env: {},
    })
    expect(statusRes.exitCode).toBe(0)
    expect(statusRes.stdout).toContain('  - Project: not installed')
    expect(statusRes.stdout).not.toContain('Project: supersonic (untracked)')
    expect(statusRes.stdout).toContain(
      '  - Global: supersonic (618dec4 — update available -> abcdef0)',
    )

    // 2. supersonic update --skills (auto-scope) from $HOME selects global and runs -g -y
    const autoCalls: Array<{ bin: string; args: readonly string[] }> = []
    const autoUpdateRes = await runCli(['update', '--skills', '--json'], {
      configDir,
      cacheDir,
      cwd: homeDir,
      homeDir,
      env: {},
      updater: {
        isSkillsBinaryInstalled: (bin) => bin === 'skills',
        runSkillsCommand: async (bin, args) => {
          autoCalls.push({ bin, args })
          writeGlobalSkillsFixture(homeDir, NEW_SKILL_COMMIT)
          return { ok: true, exitCode: 0, stdout: 'ok', stderr: '' }
        },
      },
    })
    expect(autoUpdateRes.exitCode).toBe(0)
    const autoJson = SkillsUpdateCommandJsonSchema.parse(JSON.parse(autoUpdateRes.stdout))
    expect(autoJson).toMatchObject({
      scope: 'global',
      action: 'updated',
      updated: true,
      installed_commit: NEW_SKILL_COMMIT,
    })
    expect(autoCalls).toEqual([
      {
        bin: 'skills',
        args: ['update', '-g', '-y', '--source', OFFICIAL_SKILLS_SOURCE],
      },
    ])

    // 3. Re-running auto-scope from $HOME once global skills are current short-circuits as up_to_date
    const secondCalls: string[] = []
    const upToDateRes = await runCli(['update', '--skills', '--json'], {
      configDir,
      cacheDir,
      cwd: homeDir,
      homeDir,
      env: {},
      updater: {
        isSkillsBinaryInstalled: (bin) => bin === 'skills',
        runSkillsCommand: async (bin) => {
          secondCalls.push(bin)
          return { ok: true, exitCode: 0, stdout: '', stderr: '' }
        },
      },
    })
    expect(upToDateRes.exitCode).toBe(0)
    const upToDateJson = SkillsUpdateCommandJsonSchema.parse(JSON.parse(upToDateRes.stdout))
    expect(upToDateJson).toMatchObject({
      scope: 'global',
      action: 'up_to_date',
      updated: false,
    })
    expect(secondCalls).toHaveLength(0)
  })

  it('forwards SEP-2640 skills methods and negotiated mcp-protocol-version headers through supersonic mcp', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        access_token: 'sup_mcp_skills_cli_token',
        token_type: 'Bearer',
        created_at: '2026-12-24T05:00:00Z',
      },
      configDir,
    )

    const seenHeaders: Array<{ method: string; version: string | null }> = []
    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = z
          .object({
            jsonrpc: z.literal('2.0'),
            id: z.union([z.string(), z.number()]).optional(),
            method: z.string(),
            params: z.record(z.string(), z.unknown()).optional(),
          })
          .parse(await request.json())

        seenHeaders.push({
          method: body.method,
          version: request.headers.get('mcp-protocol-version'),
        })

        if (body.method === 'initialize') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2026-07-28',
              capabilities: {
                resources: {},
                extensions: { 'io.modelcontextprotocol/skills': { directoryRead: true } },
              },
            },
          })
        }
        if (body.method === 'skills/list') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: { resultType: 'complete', ttlMs: 300_000, cacheScope: 'public', skills: [] },
          })
        }
        if (body.method === 'resources/directory/read') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: { resultType: 'complete', ttlMs: 300_000, cacheScope: 'public', entries: [] },
          })
        }
        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
      }),
    )

    const mcpIn = new PassThrough()
    const mcpOut = new PassThrough()
    const chunks: string[] = []
    mcpOut.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')))

    mcpIn.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-07-28' } })}\n`,
    )
    mcpIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'skills/list' })}\n`)
    mcpIn.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/directory/read', params: { uri: 'skill://supersonic/references' } })}\n`,
    )
    mcpIn.end()

    const res = await runCli(['mcp', '--server', TEST_SERVER], {
      configDir,
      cwd: workspaceDir,
      env: {},
      stdin: mcpIn,
      stdout: mcpOut,
    })

    expect(res.exitCode).toBe(0)
    expect(res.stderr).toBe('')
    expect(seenHeaders).toEqual([
      { method: 'initialize', version: null },
      { method: 'skills/list', version: '2026-07-28' },
      { method: 'resources/directory/read', version: '2026-07-28' },
    ])
    const outputLines = chunks.join('').trim().split('\n')
    expect(outputLines).toHaveLength(3)
    expect(JSON.parse(outputLines[1]!)).toMatchObject({
      id: 2,
      result: { resultType: 'complete', cacheScope: 'public', skills: [] },
    })
  })

  it('auto-detects non-git workspaces for tui --run --once, fails fast on explicit worktree: true, and uses neutral copy (ENG-343)', async () => {
    const configDir = makeTempDir()
    const nonGitDir = makeTempDir()
    const homeDir = makeTempDir()
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const boardId = 'd8e41a20-3322-4455-8899-abcdef012345'

    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        access_token: 'sup_nongit_cli_tok',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )

    // 1. Unconfigured runner stderr uses neutral wording ("map board roles to agents")
    saveProjectConfig(nonGitDir, {
      project_id: projectId,
      board_id: boardId,
      server_url: TEST_SERVER,
    })
    const unconfiguredRes = await runCli(['tui', '--run', '--once'], {
      configDir,
      cwd: nonGitDir,
      homeDir,
    })
    expect(unconfiguredRes.exitCode).toBe(1)
    expect(unconfiguredRes.stderr).toContain('map board roles to agents')
    expect(unconfiguredRes.stderr).not.toContain('coding agents')

    // 2. Explicit worktree: true in a non-git workspace fails fast with an actionable error
    saveLocalConfig(nonGitDir, {
      runner: {
        boards: {
          [boardId]: {
            name: 'Content / CNT',
            roles: {
              writer: { agent: 'pi', worktree: true },
            },
          },
        },
      },
    })
    const explicitWtRes = await runCli(['tui', '--run', '--once'], {
      configDir,
      cwd: nonGitDir,
      homeDir,
    })
    expect(explicitWtRes.exitCode).toBe(1)
    expect(explicitWtRes.stderr).toMatch(/not a Git repository.*"worktree": false/i)

    // 3. Unset worktree in a non-git workspace defaults to in-place, never invokes git or worktree_bootstrap,
    //    emits `- workspace: <path> (in-place)`, and logs clean handoff without noisy `(in_place)` worktree messages
    const bootstrapMarker = join(nonGitDir, '.bootstrap-should-not-run')
    saveProjectConfig(nonGitDir, {
      project_id: projectId,
      board_id: boardId,
      server_url: TEST_SERVER,
      worktree_bootstrap: `echo ran > "${bootstrapMarker}"`,
    })
    saveLocalConfig(nonGitDir, {
      runner: {
        boards: {
          [boardId]: {
            name: 'Content / CNT',
            roles: {
              writer: { agent: 'pi' },
            },
          },
        },
      },
    })

    const board = new FakeBoard({
      endpoint: TEST_MCP,
      projectId,
      boardId,
      boardKey: 'CNT',
      boardName: 'Content',
      roles: ['writer'],
      tasks: [
        {
          id: 't-cnt-343',
          key: 'CNT-343',
          title: 'Draft announcement',
          status: 'Ready',
          role: 'writer',
        },
      ],
    })
    const project = new FakeProject({
      endpoint: TEST_MCP,
      projectId,
      boards: [board],
      disableStream: true,
    })
    server.use(...project.createHandlers())

    const capturedSpecs: AgentLaunchSpec[] = []
    const workerClient = new (await import('@supersonic/core')).McpClient({
      endpoint: TEST_MCP,
      token: 'sup_nongit_cli_tok',
    })
    const runRes = await runCli(['tui', '--run', '--once'], {
      configDir,
      cwd: nonGitDir,
      homeDir,
      spawner: (spec) => {
        capturedSpecs.push(spec)
        const taskId = spec.env['SUPERSONIC_TASK_ID'] ?? ''
        const runId = spec.env['SUPERSONIC_RUN_ID'] ?? ''
        return {
          waitForExit: async () => {
            const claim = await workerClient.claimTask(projectId, boardId, taskId, runId)
            if (claim.outcome === 'claimed' && claim.lease_id) {
              await workerClient.callTool('handoff', {
                project_id: projectId,
                board_id: boardId,
                task_id: taskId,
                lease_id: claim.lease_id,
                run_id: runId,
                status: 'Done',
                role: 'writer',
                checkpoint: 'Drafted announcement',
              })
            }
            return { exitCode: 0 }
          },
        }
      },
    })

    expect(runRes.exitCode).toBe(0)
    expect(capturedSpecs).toHaveLength(1)
    expect(capturedSpecs[0]?.cwd).toBe(nonGitDir)
    expect(capturedSpecs[0]?.prompt).toContain(`- workspace: ${nonGitDir} (in-place)`)
    expect(capturedSpecs[0]?.prompt).not.toContain('- worktree:')
    expect(existsSync(bootstrapMarker)).toBe(false)
    expect(runRes.stdout).toContain('Completed handoff for CNT-343 (Done).')
    expect(runRes.stdout).not.toContain('(in_place)')
    expect(runRes.stdout).not.toMatch(/preserved worktree/i)
  })
})
