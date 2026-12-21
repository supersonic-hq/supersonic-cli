import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  loadUserConfig,
  saveCredential,
  saveUserConfig,
  stripAnsi,
  SUPERSONIC_VERSION,
} from '@supersonic/core'
import {
  createMcpHandler,
  createTestServer,
  McpJsonRpcBodySchema,
} from '@supersonic/core/testing/msw'
import { http, HttpResponse, passthrough } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { TuiBoardSnapshotJsonSchema, runCli } from './cli'

const TEST_SERVER = 'https://cli.supersonic.test'
const TEST_MCP = `${TEST_SERVER}/mcp`
const server = createTestServer()
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-cli-'))
  tempDirs.push(dir)
  return dir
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
  it('prints help text for --help and empty args', async () => {
    const result = await runCli([])
    expect(result.exitCode).toBe(0)
    expect(SUPERSONIC_VERSION).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
    expect(result.stdout).toContain(`supersonic ${SUPERSONIC_VERSION}`)
    expect(result.stdout).toContain('login')
    expect(result.stdout).toContain('mcp')
    expect(result.stdout).toContain('tui')
    expect(result.stdout).toContain('runner')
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

  it('supports login --api-key, status, mcp stdio bridge, tui --once, and runner --once via MSW', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const homeDir = makeTempDir()

    writeFileSync(
      join(workspaceDir, '.supersonic.json'),
      JSON.stringify({
        project_id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
        board_id: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
      }),
    )

    server.use(
      createMcpHandler((body) => {
        if (body.method === 'initialize') {
          return { protocolVersion: '2025-03-26', capabilities: {} }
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

    // 2. status
    const statusRes = await runCli(['status'], { configDir, cwd: workspaceDir, homeDir })
    expect(statusRes.exitCode).toBe(0)
    expect(statusRes.stdout).toContain('Auth: signed in')
    expect(statusRes.stdout).toContain('Claude Code')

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
    expect(bridgeChunks.join('')).toContain('2025-03-26')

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
    saveUserConfig(
      {
        custom_templates: {},
        runner: {
          cooldown_ms: 30_000,
          roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
        },
      },
      configDir,
    )
    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        return HttpResponse.json({
          jsonrpc: '2.0',
          id: body.id,
          result: { events: [], cursor: 'c-1', hasMore: false },
        })
      }),
    )

    const runnerRes = await runCli(['runner', '--once'], {
      configDir,
      cwd: workspaceDir,
    })
    expect(runnerRes.exitCode).toBe(0)
  })

  it('returns clear errors when unauthenticated for mcp, tui, and runner', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()

    const mcpRes = await runCli(['mcp'], { configDir })
    expect(mcpRes.exitCode).toBe(1)
    expect(mcpRes.stderr).toContain('Not signed in')

    const tuiRes = await runCli(['tui', '--once'], { configDir, cwd: workspaceDir })
    expect(tuiRes.exitCode).toBe(1)
    expect(tuiRes.stderr).toContain('Not signed in')

    const runnerRes = await runCli(['runner', '--once'], { configDir, cwd: workspaceDir })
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
      createMcpHandler((body, request) => {
        if (body.method === 'initialize') {
          seenTokens.push(request.headers.get('authorization') ?? '')
          return { protocolVersion: '2025-03-26', capabilities: {} }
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
    writeFileSync(
      join(workspaceDir, '.supersonic.json'),
      JSON.stringify({
        project_id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
        board_id: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
      }),
    )
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        mcp_endpoint: TEST_MCP,
        access_token: 'sup_gate_tok_1234',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )

    server.use(
      createMcpHandler((body) => {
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
    const workspaceDir = makeTempDir()
    writeFileSync(
      join(workspaceDir, '.supersonic.json'),
      JSON.stringify({
        project_id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
        board_id: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
      }),
    )
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        mcp_endpoint: TEST_MCP,
        access_token: 'sup_osc_tok_1234',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )
    saveUserConfig(
      {
        custom_templates: {},
        runner: {
          cooldown_ms: 30_000,
          roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
        },
      },
      configDir,
    )

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        if (body.method === 'events/poll') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: { events: [], cursor: 'c-1', hasMore: false },
          })
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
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
            },
          })
        }
        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
      }),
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

    const runnerRes = await runCli(['runner', '--once'], {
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

    writeFileSync(
      join(workspaceDir, '.supersonic.json'),
      JSON.stringify({
        project_id: projectId,
        board_id: boardId,
      }),
    )

    saveCredential(
      {
        kind: 'oauth',
        server_url: `${TEST_SERVER}/`,
        mcp_endpoint: TEST_MCP,
        access_token: secretToken,
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )

    server.use(
      createMcpHandler((body) => {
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

    writeFileSync(
      join(workspaceDir, '.supersonic.json'),
      JSON.stringify({
        project_id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
        board_id: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
      }),
    )
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        mcp_endpoint: TEST_MCP,
        access_token: 'sup_fail_secret_1234',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )

    server.use(
      http.post(TEST_MCP, () => HttpResponse.json({ error: 'unauthorized' }, { status: 401 })),
    )

    const httpFailRes = await runCli(['tui', '--once', '--json'], {
      configDir,
      cwd: workspaceDir,
    })
    expect(httpFailRes.exitCode).toBe(1)
    expect(httpFailRes.stdout).toBe('')
    expect(httpFailRes.stderr).toContain('MCP HTTP 401')
    expect(httpFailRes.stderr).not.toContain('sup_fail_secret_1234')
  })

  it('prints runner help documenting interactive setup wizard, --configure, --init, and --once', async () => {
    const topHelp = await runCli(['--help'])
    expect(topHelp.exitCode).toBe(0)
    expect(topHelp.stdout).toContain('interactive setup wizard')
    expect(topHelp.stdout).toContain('--configure')

    const runnerHelp = await runCli(['runner', '--help'])
    expect(runnerHelp.exitCode).toBe(0)
    expect(runnerHelp.stdout).toContain('--configure')
    expect(runnerHelp.stdout).toContain('--init')
    expect(runnerHelp.stdout).toContain('--once')
    expect(runnerHelp.stdout).toContain('setup wizard')
  })

  it('exits 1 with actionable message when runner.roles is empty in non-TTY or --once mode', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()

    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        mcp_endpoint: TEST_MCP,
        access_token: 'sup_non_tty_tok_1234',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )

    // Non-TTY streams
    const nonTtyIn = new PassThrough()
    const nonTtyOut = new PassThrough()
    const nonTtyRes = await runCli(['runner'], {
      configDir,
      cwd: workspaceDir,
      stdin: nonTtyIn,
      stdout: nonTtyOut,
    })
    expect(nonTtyRes.exitCode).toBe(1)
    expect(nonTtyRes.stderr).toContain('No runner roles configured')
    expect(nonTtyRes.stderr).toContain('supersonic runner')
    expect(nonTtyRes.stderr).toContain('config.json')

    // Even in a TTY, --once must stay non-interactive and exit 1 when unconfigured
    const ttyIn = Object.assign(new PassThrough(), { isTTY: true })
    const ttyOut = Object.assign(new PassThrough(), { isTTY: true })
    const onceRes = await runCli(['runner', '--once'], {
      configDir,
      cwd: workspaceDir,
      stdin: ttyIn,
      stdout: ttyOut,
    })
    expect(onceRes.exitCode).toBe(1)
    expect(onceRes.stderr).toContain('No runner roles configured')
    expect(onceRes.stderr).toContain('supersonic runner')

    // --configure / --init in non-TTY also exits 1 cleanly
    const cfgNonTty = await runCli(['runner', '--configure'], {
      configDir,
      cwd: workspaceDir,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
    })
    expect(cfgNonTty.exitCode).toBe(1)
    expect(cfgNonTty.stderr).toContain('Interactive TTY is required')

    const initOnceTty = await runCli(['runner', '--init', '--once'], {
      configDir,
      cwd: workspaceDir,
      stdin: Object.assign(new PassThrough(), { isTTY: true }),
      stdout: Object.assign(new PassThrough(), { isTTY: true }),
    })
    expect(initOnceTty.exitCode).toBe(1)
    expect(initOnceTty.stderr).toContain('Interactive TTY is required')
  })

  it('launches interactive runner setup wizard on first run, saves 0600 config.json, and optionally starts runner', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const homeDir = makeTempDir()
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const boardId = 'c4a60829-f2ef-41bc-a26e-80e4ba66c873'

    writeFileSync(
      join(workspaceDir, '.supersonic.json'),
      JSON.stringify({ project_id: projectId, board_id: boardId }),
    )
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        mcp_endpoint: TEST_MCP,
        access_token: 'sup_wizard_secret_9999',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )
    saveUserConfig(
      {
        server_url: TEST_SERVER,
        custom_templates: {
          'local-bot': { command: 'local-bot', args: ['{{prompt}}'] },
        },
        runner: { cooldown_ms: 42_000, roles: {} },
      },
      configDir,
    )

    let pollCount = 0
    const runnerAbort = new AbortController()

    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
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
            },
          })
        }
        if (body.method === 'events/stream') {
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        if (body.method === 'events/poll') {
          pollCount += 1
          setTimeout(() => runnerAbort.abort(), 5)
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: { events: [], cursor: 'c-1', hasMore: false },
          })
        }
        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
      }),
    )

    // 1. First run: configure developer (default codex, 2, y), skip reviewer (0), answer No to start now
    const ttyIn1 = Object.assign(new PassThrough(), { isTTY: true })
    const ttyOut1 = Object.assign(new PassThrough(), { isTTY: true })
    const out1: string[] = []
    ttyOut1.on('data', (c: Buffer) => out1.push(c.toString('utf8')))
    ttyIn1.end('\n2\ny\n0\nn\n')

    const res1 = await runCli(['runner'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
      stdin: ttyIn1,
      stdout: ttyOut1,
      isBinaryInstalled: (bin) => bin === 'codex',
    })

    expect(res1.exitCode).toBe(0)
    expect(res1.stdout).toBe('')
    expect(pollCount).toBe(0)

    const configPath = join(configDir, 'config.json')
    expect(existsSync(configPath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(configPath).mode & 0o777).toBe(0o600)
    }
    const rawConfig = readFileSync(configPath, 'utf8')
    expect(rawConfig).not.toContain('sup_wizard_secret_9999')

    expect(loadUserConfig(configDir)).toEqual({
      server_url: TEST_SERVER,
      default_agent: 'codex',
      custom_templates: {
        'local-bot': { command: 'local-bot', args: ['{{prompt}}'] },
      },
      runner: {
        cooldown_ms: 42_000,
        roles: {
          developer: { agent: 'codex', max_concurrency: 2, worktree: true },
        },
      },
    })
    expect(out1.join('')).toContain('Saved runner configuration to')

    // 2. --configure re-runs wizard even when roles exist, and answering Yes starts the runner immediately
    const ttyIn2 = Object.assign(new PassThrough(), { isTTY: true })
    const ttyOut2 = Object.assign(new PassThrough(), { isTTY: true })
    const out2: string[] = []
    ttyOut2.on('data', (c: Buffer) => out2.push(c.toString('utf8')))
    // developer: keep defaults (codex, 2, y); reviewer: pick 1 (claude-code), 1, n; start now: Y
    ttyIn2.end('\n\n\n1\n1\nn\ny\n')

    const res2 = await runCli(['runner', '--configure'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
      stdin: ttyIn2,
      stdout: ttyOut2,
      signal: runnerAbort.signal,
      isBinaryInstalled: (bin) => bin === 'codex' || bin === 'claude',
    })

    expect(res2.exitCode).toBe(0)
    expect(pollCount).toBe(1)
    expect(out2.join('')).toContain('Starting autonomous queue runner...')
    expect(loadUserConfig(configDir).runner.roles).toEqual({
      developer: { agent: 'codex', max_concurrency: 2, worktree: true },
      reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: false },
    })

    // 3. --init alias also launches wizard and Ctrl+C exits 0 without modifying config.json
    const beforeCancel = readFileSync(configPath, 'utf8')
    const ttyIn3 = Object.assign(new PassThrough(), { isTTY: true })
    const ttyOut3 = Object.assign(new PassThrough(), { isTTY: true })
    const initPromise = runCli(['runner', '--init'], {
      configDir,
      cwd: workspaceDir,
      homeDir,
      stdin: ttyIn3,
      stdout: ttyOut3,
      isBinaryInstalled: () => true,
    })
    await new Promise((r) => setTimeout(r, 20))
    ttyIn3.write('\u0003')
    const res3 = await initPromise

    expect(res3.exitCode).toBe(0)
    expect(res3.stderr).toBe('')
    expect(readFileSync(configPath, 'utf8')).toBe(beforeCancel)
  })

  it('manages TTY raw mode, alternate screen, cursor restore, resize redraw, refresh, and real runner toggle via runCli tui', async () => {
    const configDir = makeTempDir()
    const workspaceDir = makeTempDir()
    const projectId = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
    const boardId = 'c4a60829-f2ef-41bc-a26e-80e4ba66c873'

    writeFileSync(
      join(workspaceDir, '.supersonic.json'),
      JSON.stringify({ project_id: projectId, board_id: boardId }),
    )
    saveCredential(
      {
        kind: 'api_key',
        server_url: TEST_SERVER,
        mcp_endpoint: TEST_MCP,
        access_token: 'sup_tty_tok_1234',
        token_type: 'Bearer',
        created_at: new Date().toISOString(),
      },
      configDir,
    )

    let listTasksCalls = 0
    let runnerStreamCalls = 0
    server.use(
      http.post(TEST_MCP, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          const rawEvents = body.params?.['events']
          if (
            Array.isArray(rawEvents) &&
            rawEvents.length === 1 &&
            rawEvents[0] === 'task.claimable'
          ) {
            runnerStreamCalls += 1
          }
          return HttpResponse.json({ error: 'fallback' }, { status: 501 })
        }
        if (body.method === 'events/poll') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: { events: [], cursor: 'c-1', hasMore: false },
          })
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
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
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
            },
          })
        }
        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
      }),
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

    // 1. Interactive session: raw mode, alt screen, cursor hide, resize, 'r' refresh, 'R' unconfigured -> configured, 'q' quit
    const s1 = makeMockTty(60, 20)
    const p1 = runCli(['tui'], {
      configDir,
      cwd: workspaceDir,
      env: {},
      stdin: s1.ttyIn,
      stdout: s1.ttyOut,
    })

    await new Promise((r) => setTimeout(r, 25))
    expect(s1.rawCalls).toEqual([true])

    // Resize to wide 140x40 and open detail panel
    s1.ttyOut.columns = 140
    s1.ttyOut.rows = 40
    s1.ttyOut.emit('resize')
    s1.ttyIn.write('\r')
    await new Promise((r) => setTimeout(r, 20))

    // Refresh via 'r'
    s1.ttyIn.write('r')
    await new Promise((r) => setTimeout(r, 30))

    // Try runner toggle 'R' while unconfigured -> must NOT show Runner:ON
    s1.ttyIn.write('R')
    await new Promise((r) => setTimeout(r, 20))
    expect(s1.chunks.join('')).toContain('Runner unconfigured')
    expect(s1.chunks.join('')).not.toContain('Runner:ON')
    expect(runnerStreamCalls).toBe(0)

    // Configure runner and press 'R' -> starts real runner
    saveUserConfig(
      {
        custom_templates: {},
        runner: {
          cooldown_ms: 30_000,
          roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
        },
      },
      configDir,
    )
    s1.ttyIn.write('R')
    await new Promise((r) => setTimeout(r, 35))
    expect(runnerStreamCalls).toBeGreaterThanOrEqual(1)
    expect(s1.chunks.join('')).toContain('Runner:ON')

    // Quit cleanly with 'q'
    s1.ttyIn.write('q')
    const res1 = await p1
    const rendered1 = s1.chunks.join('')
    expect(res1.exitCode).toBe(0)
    expect(s1.rawCalls).toEqual([true, false])
    expect(rendered1).toContain('\u001b[?1049h\u001b[?25l')
    expect(rendered1).toContain('\u001b[?25h\u001b[?1049l')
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
    await new Promise((r) => setTimeout(r, 25))
    s2.ttyIn.write('\u0003')
    const res2 = await p2
    expect(res2.exitCode).toBe(0)
    expect(s2.rawCalls).toEqual([true, false])
    expect(s2.chunks.join('')).toContain('\u001b[?25h\u001b[?1049l')

    // 3. Stdin stream error restores terminal state cleanly and returns exitCode 1
    const s3 = makeMockTty(90, 28)
    const p3 = runCli(['tui'], {
      configDir,
      cwd: workspaceDir,
      env: {},
      stdin: s3.ttyIn,
      stdout: s3.ttyOut,
    })
    await new Promise((r) => setTimeout(r, 25))
    s3.ttyIn.emit('error', new Error('tty disconnect'))
    const res3 = await p3
    expect(res3.exitCode).toBe(1)
    expect(res3.stderr).toContain('tty disconnect')
    expect(s3.rawCalls).toEqual([true, false])
    expect(s3.chunks.join('')).toContain('\u001b[?25h\u001b[?1049l')
  })
})
