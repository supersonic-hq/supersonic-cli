import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { saveCredential, saveProjectConfig } from '@supersonic/core'
import { createMcpHandler, createTestServer } from '@supersonic/core/testing/msw'
import { runTasksCommand } from './crud-tasks'

const SERVER_URL = 'https://crud-tasks.supersonic.test'
const MCP_ENDPOINT = `${SERVER_URL}/mcp`
const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const BOARD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TASK_ID = '33333333-3333-4333-8333-333333333333'
const LEASE_ID = 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd'
const RUN_ID = 'efefefef-efef-4fef-8fef-efefefefefef'

const server = createTestServer()
const tempDirs: string[] = []

function makeEnv(): { cwd: string; configDir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-crud-tasks-'))
  tempDirs.push(dir)
  const cwd = join(dir, 'repo')
  const configDir = join(dir, 'config')
  saveCredential(
    {
      kind: 'api_key',
      access_token: 'ss_key_secret',
      token_type: 'Bearer',
      server_url: SERVER_URL,
      created_at: new Date().toISOString(),
    },
    configDir,
  )
  saveProjectConfig(cwd, { project_id: PROJECT_ID, board_id: BOARD_ID })
  return { cwd, configDir }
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

describe('crud-tasks command handler', () => {
  it('renders group and subcommand help cleanly without network access', async () => {
    const { cwd, configDir } = makeEnv()
    const ctx = { cwd, configDir, env: {}, stdin: new PassThrough(), stdout: new PassThrough() }

    const groupHelp = await runTasksCommand(['--help'], ctx)
    expect(groupHelp.exitCode).toBe(0)
    expect(groupHelp.stdout).toContain('supersonic tasks')

    const subHelp = await runTasksCommand(['claim', '--help'], ctx)
    expect(subHelp.exitCode).toBe(0)
    expect(subHelp.stdout).toContain('supersonic tasks claim')
  })

  it('executes claim, renew, checkpoint, and handoff against /mcp via MSW', async () => {
    const { cwd, configDir } = makeEnv()
    const calls: Array<{ name: string; args: Record<string, unknown> }> = []

    server.use(
      createMcpHandler((body) => {
        if (body.method !== 'tools/call') return {}
        const name = z.string().parse(body.params?.['name'])
        const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'] ?? {})
        calls.push({ name, args })
        if (name === 'list_projects') {
          return { structuredContent: { projects: [{ id: PROJECT_ID, name: 'Supersonic' }] } }
        }
        if (name === 'get_project_context') {
          return {
            structuredContent: {
              project: { id: PROJECT_ID, name: 'Supersonic' },
              boards: [{ id: BOARD_ID, name: 'Engineering', key: 'ENG' }],
            },
          }
        }
        if (name === 'claim') {
          return {
            structuredContent: {
              outcome: 'claimed',
              lease_id: LEASE_ID,
              task: { id: TASK_ID, key: 'ENG-1', title: 'Split modules', status: 'In progress' },
            },
          }
        }
        if (name === 'renew') {
          return { structuredContent: { renewed: true, lease_id: LEASE_ID } }
        }
        if (name === 'checkpoint') {
          return { structuredContent: { saved: true } }
        }
        if (name === 'handoff') {
          return { structuredContent: { handed_off: true, status: args['status'] } }
        }
        return { structuredContent: {} }
      }, MCP_ENDPOINT),
    )

    const ctx = { cwd, configDir, env: {}, stdin: new PassThrough(), stdout: new PassThrough() }
    const claimRes = await runTasksCommand(['claim', TASK_ID, '--run-id', RUN_ID, '--json'], ctx)
    expect(claimRes.exitCode).toBe(0)
    expect(JSON.parse(claimRes.stdout)).toMatchObject({ outcome: 'claimed', lease_id: LEASE_ID })

    const renewRes = await runTasksCommand(
      ['renew', TASK_ID, '--lease-id', LEASE_ID, '--run-id', RUN_ID, '--json'],
      ctx,
    )
    expect(renewRes.exitCode).toBe(0)

    const cpRes = await runTasksCommand(
      [
        'checkpoint',
        TASK_ID,
        '--lease-id',
        LEASE_ID,
        '--run-id',
        RUN_ID,
        '--message',
        'Verified tests',
        '--json',
      ],
      ctx,
    )
    expect(cpRes.exitCode).toBe(0)

    const handoffRes = await runTasksCommand(
      [
        'handoff',
        TASK_ID,
        '--lease-id',
        LEASE_ID,
        '--run-id',
        RUN_ID,
        '--stage',
        'In review',
        '--role',
        'reviewer',
        '--message',
        'Ready for review',
        '--json',
      ],
      ctx,
    )
    expect(handoffRes.exitCode).toBe(0)
    expect(calls.map((c) => c.name)).toContain('handoff')
  })
})
