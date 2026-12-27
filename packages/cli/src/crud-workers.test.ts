import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { saveCredential } from '@supersonic/core'
import { createMcpHandler, createTestServer } from '@supersonic/core/testing/msw'
import { runCli } from './cli'

const SERVER_URL = 'https://workers-cli.supersonic.test'
const MCP_ENDPOINT = `${SERVER_URL}/mcp`
const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const BOARD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ACCOUNT_ID = '99999999-9999-4999-8999-999999999999'

const server = createTestServer()
const tempDirs: string[] = []

function makeEnv(): { cwd: string; configDir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-workers-cli-'))
  tempDirs.push(dir)
  const cwd = join(dir, 'repo')
  const configDir = join(dir, 'config')
  saveCredential(
    {
      kind: 'api_key',
      access_token: 'ss_key_workers',
      token_type: 'Bearer',
      server_url: SERVER_URL,
      created_at: new Date().toISOString(),
    },
    configDir,
  )
  return { cwd, configDir }
}

function makeStreams(): { stdin: PassThrough; stdout: PassThrough } {
  return { stdin: new PassThrough(), stdout: new PassThrough() }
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

describe('supersonic workers CLI parity commands', () => {
  it('supports workers heartbeat, stop (positional & flag), and list in JSON and human formats', async () => {
    const { cwd, configDir } = makeEnv()
    const mcpCalls: Array<{ name: string; args: Record<string, unknown> }> = []
    let listRequestCount = 0

    server.use(
      createMcpHandler((body) => {
        if (body.method !== 'tools/call') {
          return {}
        }
        const name = z.string().parse(body.params?.['name'])
        const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'] ?? {})
        mcpCalls.push({ name, args })

        if (name === 'list_projects') {
          return { structuredContent: { projects: [{ id: PROJECT_ID, name: 'Supersonic' }] } }
        }
        if (name === 'get_project_context') {
          return {
            structuredContent: {
              project_id: PROJECT_ID,
              boards: [{ id: BOARD_ID, name: 'Engineering', key: 'ENG', archived: false }],
              archived_boards: [],
            },
          }
        }
        if (name === 'worker_heartbeat') {
          if (args['action'] === 'stop') {
            return {
              structuredContent: {
                board_id: BOARD_ID,
                worker_id: String(args['worker_id']),
                stopped: true,
              },
            }
          }
          return {
            structuredContent: {
              board_id: BOARD_ID,
              worker_id: String(args['worker_id']),
              source: typeof args['source'] === 'string' ? args['source'] : 'skill',
              mode: typeof args['mode'] === 'string' ? args['mode'] : 'live',
              roles: Array.isArray(args['roles']) ? args['roles'] : [],
              poll_interval_seconds:
                args['mode'] === 'poll' ? Number(args['poll_interval_seconds'] ?? 300) : null,
              account_id: ACCOUNT_ID,
              owner_handle: 'victor',
              last_seen_at: '2026-12-27T16:00:00.000Z',
              expires_at: '2026-12-27T16:05:00.000Z',
            },
          }
        }
        return {}
      }, MCP_ENDPOINT),
      http.get(`${SERVER_URL}/api/v1/projects`, () =>
        HttpResponse.json({ projects: [{ id: PROJECT_ID, name: 'Supersonic' }] }),
      ),
      http.get(`${SERVER_URL}/api/v1/projects/${PROJECT_ID}/boards`, () =>
        HttpResponse.json({
          boards: [{ id: BOARD_ID, name: 'Engineering', key: 'ENG', archived: false }],
          archived_boards: [],
        }),
      ),
      http.get(`${SERVER_URL}/api/v1/projects/${PROJECT_ID}/boards/${BOARD_ID}/listeners`, () => {
        listRequestCount += 1
        return HttpResponse.json({
          board_id: BOARD_ID,
          as_of: '2026-12-27T16:00:10.000Z',
          role_counts: { developer: 1, reviewer: 1 },
          listeners: [
            {
              worker_id: 'skill:sess-1',
              source: 'skill',
              mode: 'poll',
              roles: ['developer', 'reviewer'],
              poll_interval_seconds: 300,
              account_id: ACCOUNT_ID,
              owner_handle: 'victor',
              last_seen_at: '2026-12-27T16:00:00.000Z',
              expires_at: '2026-12-27T16:05:00.000Z',
            },
          ],
        })
      }),
    )

    // 1. heartbeat with comma-separated roles & poll mode (--json)
    const hbRes = await runCli(
      [
        'workers',
        'heartbeat',
        '--project',
        PROJECT_ID,
        '--board',
        BOARD_ID,
        '--worker-id',
        'skill:sess-1',
        '--role',
        'developer,reviewer',
        '--source',
        'skill',
        '--mode',
        'poll',
        '--poll-interval',
        '300',
        '--ttl',
        '420',
        '--json',
      ],
      { cwd, configDir, ...makeStreams() },
    )
    expect(hbRes.exitCode, hbRes.stderr).toBe(0)
    const hbJson = z.record(z.string(), z.unknown()).parse(JSON.parse(hbRes.stdout))
    expect(hbJson['worker_id']).toBe('skill:sess-1')
    expect(hbJson['roles']).toEqual(['developer', 'reviewer'])
    expect(mcpCalls.find((c) => c.name === 'worker_heartbeat')?.args).toEqual({
      action: 'heartbeat',
      project_id: PROJECT_ID,
      board_id: BOARD_ID,
      worker_id: 'skill:sess-1',
      roles: ['developer', 'reviewer'],
      source: 'skill',
      mode: 'poll',
      poll_interval_seconds: 300,
      ttl_seconds: 420,
    })

    // 2. list (--json and text)
    const listJsonRes = await runCli(
      ['workers', 'list', '--project', PROJECT_ID, '--board', BOARD_ID, '--json'],
      { cwd, configDir, ...makeStreams() },
    )
    expect(listJsonRes.exitCode, listJsonRes.stderr).toBe(0)
    const listJson = z.record(z.string(), z.unknown()).parse(JSON.parse(listJsonRes.stdout))
    expect(listJson['board_id']).toBe(BOARD_ID)
    expect(listJson['role_counts']).toEqual({ developer: 1, reviewer: 1 })
    expect(Array.isArray(listJson['listeners'])).toBe(true)

    const listTextRes = await runCli(
      ['workers', 'list', '--project', PROJECT_ID, '--board', BOARD_ID],
      { cwd, configDir, ...makeStreams() },
    )
    expect(listTextRes.exitCode, listTextRes.stderr).toBe(0)
    expect(listTextRes.stdout).toContain('Roles: developer (1), reviewer (1)')
    expect(listTextRes.stdout).toContain('Skill (poll/300s) @victor [developer, reviewer]')
    expect(listRequestCount).toBe(2)

    // 3. stop (positional worker-id, text output)
    const stopRes = await runCli(
      ['workers', 'stop', 'skill:sess-1', '--project', PROJECT_ID, '--board', BOARD_ID],
      { cwd, configDir, ...makeStreams() },
    )
    expect(stopRes.exitCode, stopRes.stderr).toBe(0)
    expect(stopRes.stdout).toContain('Stopped worker listener skill:sess-1')
    const stopCall = mcpCalls.filter((c) => c.name === 'worker_heartbeat').at(-1)
    expect(stopCall?.args).toEqual({
      action: 'stop',
      project_id: PROJECT_ID,
      board_id: BOARD_ID,
      worker_id: 'skill:sess-1',
    })
  })

  it('validates required flags, poll_interval constraints, help output, and --readonly rejection', async () => {
    const { cwd, configDir } = makeEnv()

    const helpRes = await runCli(['workers', '--help'], { cwd, configDir, ...makeStreams() })
    expect(helpRes.exitCode).toBe(0)
    expect(helpRes.stdout).toContain('heartbeat')
    expect(helpRes.stdout).toContain('stop')
    expect(helpRes.stdout).toContain('list')

    const missingWorker = await runCli(['workers', 'heartbeat', '--role', 'developer', '--json'], {
      cwd,
      configDir,
      ...makeStreams(),
    })
    expect(missingWorker.exitCode).toBe(1)
    expect(JSON.parse(missingWorker.stderr).error.code).toBe('missing_worker_id')

    const missingRoles = await runCli(['workers', 'heartbeat', '--worker-id', 'w-1', '--json'], {
      cwd,
      configDir,
      ...makeStreams(),
    })
    expect(missingRoles.exitCode).toBe(1)
    expect(JSON.parse(missingRoles.stderr).error.code).toBe('missing_roles')

    const missingPollInterval = await runCli(
      [
        'workers',
        'heartbeat',
        '--worker-id',
        'w-1',
        '--role',
        'developer',
        '--mode',
        'poll',
        '--json',
      ],
      { cwd, configDir, ...makeStreams() },
    )
    expect(missingPollInterval.exitCode).toBe(1)
    expect(JSON.parse(missingPollInterval.stderr).error.code).toBe('missing_poll_interval')

    const invalidPollOnLive = await runCli(
      [
        'workers',
        'heartbeat',
        '--worker-id',
        'w-1',
        '--role',
        'developer',
        '--mode',
        'live',
        '--poll-interval-seconds',
        '60',
        '--json',
      ],
      { cwd, configDir, ...makeStreams() },
    )
    expect(invalidPollOnLive.exitCode).toBe(1)
    expect(JSON.parse(invalidPollOnLive.stderr).error.code).toBe('invalid_poll_interval')

    const missingStopId = await runCli(['workers', 'stop', '--json'], {
      cwd,
      configDir,
      ...makeStreams(),
    })
    expect(missingStopId.exitCode).toBe(1)
    expect(JSON.parse(missingStopId.stderr).error.code).toBe('missing_worker_id')

    // Verify --readonly routes to /mcp/readonly with X-MCP-Readonly: true and rejects heartbeat & stop
    const readonlyEndpoint = `${SERVER_URL}/mcp/readonly`
    const readonlyRequests: Array<{ url: string; header: string | null; tool: string }> = []
    server.use(
      createMcpHandler((body, request) => {
        if (body.method !== 'tools/call') {
          return {}
        }
        const name = z.string().parse(body.params?.['name'])
        readonlyRequests.push({
          url: request.url,
          header: request.headers.get('x-mcp-readonly'),
          tool: name,
        })
        if (name === 'list_projects') {
          return { structuredContent: { projects: [{ id: PROJECT_ID, name: 'Supersonic' }] } }
        }
        if (name === 'get_project_context') {
          return {
            structuredContent: {
              project_id: PROJECT_ID,
              boards: [{ id: BOARD_ID, name: 'Engineering', key: 'ENG', archived: false }],
              archived_boards: [],
            },
          }
        }
        if (name === 'worker_heartbeat') {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error: 'readonly_mode',
                  message:
                    'This MCP connection is read-only; write and destructive tools are disabled.',
                }),
              },
            ],
            structuredContent: {
              error: 'readonly_mode',
              message:
                'This MCP connection is read-only; write and destructive tools are disabled.',
            },
          }
        }
        return {}
      }, readonlyEndpoint),
    )

    const readonlyHeartbeat = await runCli(
      [
        'workers',
        'heartbeat',
        '--readonly',
        '--project',
        PROJECT_ID,
        '--board',
        BOARD_ID,
        '--worker-id',
        'skill:ro-1',
        '--role',
        'developer',
        '--json',
      ],
      { cwd, configDir, ...makeStreams() },
    )
    expect(readonlyHeartbeat.exitCode).toBe(1)
    expect(JSON.parse(readonlyHeartbeat.stderr)).toMatchObject({
      error: { code: 'readonly_mode' },
    })

    const readonlyStop = await runCli(
      [
        '--readonly',
        'workers',
        'stop',
        'skill:ro-1',
        '--project',
        PROJECT_ID,
        '--board',
        BOARD_ID,
        '--json',
      ],
      { cwd, configDir, ...makeStreams() },
    )
    expect(readonlyStop.exitCode).toBe(1)
    expect(JSON.parse(readonlyStop.stderr)).toMatchObject({
      error: { code: 'readonly_mode' },
    })

    const heartbeatCalls = readonlyRequests.filter((r) => r.tool === 'worker_heartbeat')
    expect(heartbeatCalls).toHaveLength(2)
    expect(heartbeatCalls.every((r) => r.url === readonlyEndpoint && r.header === 'true')).toBe(
      true,
    )
  })
})
