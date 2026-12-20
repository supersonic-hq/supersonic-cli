import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { saveUserConfig } from '@supersonic/core'
import {
  createMcpHandler,
  createTestServer,
  McpJsonRpcBodySchema,
} from '@supersonic/core/testing/msw'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { runCli } from './cli'

const TEST_SERVER = 'https://cli.supersonic.test'
const TEST_MCP = `${TEST_SERVER}/mcp`
const server = createTestServer()
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-cli-'))
  tempDirs.push(dir)
  return dir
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
    expect(result.stdout).toContain('supersonic 0.1.0')
    expect(result.stdout).toContain('login')
    expect(result.stdout).toContain('mcp')
    expect(result.stdout).toContain('tui')
    expect(result.stdout).toContain('runner')
  })

  it('prints version for --version', async () => {
    const result = await runCli(['--version'])
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe('0.1.0\n')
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
        if (body.method === 'tools/call' && body.params?.['name'] === 'open_board') {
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
                  tasks: [
                    {
                      id: 't-1',
                      key: 'ENG-1',
                      title: 'First task',
                      status: 'Ready',
                      role: 'developer',
                      assignee_kind: 'role',
                    },
                  ],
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
    expect(tuiRes.stdout).toContain('Supersonic Cockpit')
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
})
