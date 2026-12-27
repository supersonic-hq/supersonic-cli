import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { saveCredential, saveProjectConfig } from '@supersonic/core'
import { createMcpHandler, createTestServer } from '@supersonic/core/testing/msw'
import {
  inferMimeTypeFromFilename,
  runAttachmentsCommand,
  runEventsCommand,
  runRecurringCommand,
} from './crud-workspace'

const SERVER_URL = 'https://crud-workspace.supersonic.test'
const MCP_ENDPOINT = `${SERVER_URL}/mcp`
const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const BOARD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const EVENT_ID = '77777777-7777-4777-8777-777777777777'
const RECURRING_ID = '88888888-8888-4888-8888-888888888888'
const ATTACHMENT_ID = '99999999-9999-4999-8999-999999999999'

const server = createTestServer()
const tempDirs: string[] = []

function makeEnv(): { cwd: string; configDir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-crud-workspace-'))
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

describe('crud-workspace handlers (events, recurring, attachments)', () => {
  it('infers MIME types from common filenames with octet-stream fallback', () => {
    expect(inferMimeTypeFromFilename('diagram.PNG')).toBe('image/png')
    expect(inferMimeTypeFromFilename('notes.md')).toBe('text/markdown')
    expect(inferMimeTypeFromFilename('archive.unknown')).toBe('application/octet-stream')
  })

  it('executes events, recurring, and attachments reads over /mcp via MSW', async () => {
    const { cwd, configDir } = makeEnv()

    server.use(
      createMcpHandler((body) => {
        if (body.method !== 'tools/call') return {}
        const name = z.string().parse(body.params?.['name'])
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
        if (name === 'manage_events') {
          return {
            structuredContent: {
              items: [{ id: EVENT_ID, title: 'Sprint review', starts_at: '2026-12-28T10:00:00Z' }],
              next: null,
            },
          }
        }
        if (name === 'manage_recurring_tasks') {
          return {
            structuredContent: {
              items: [{ id: RECURRING_ID, title: 'Weekly triage', cadence: 'weekly' }],
              next: null,
            },
          }
        }
        if (name === 'read_attachment') {
          return {
            structuredContent: {
              attachment: {
                id: ATTACHMENT_ID,
                filename: 'spec.pdf',
                content_type: 'application/pdf',
                byte_size: 128,
                status: 'ready',
              },
            },
          }
        }
        return { structuredContent: {} }
      }, MCP_ENDPOINT),
    )

    const ctx = { cwd, configDir, env: {}, stdin: new PassThrough(), stdout: new PassThrough() }

    const eventsRes = await runEventsCommand(['list', '--json'], ctx)
    expect(eventsRes.exitCode).toBe(0)
    expect(JSON.parse(eventsRes.stdout)).toMatchObject({
      items: [{ id: EVENT_ID }],
    })

    const recRes = await runRecurringCommand(['list', '--json'], ctx)
    expect(recRes.exitCode).toBe(0)
    expect(JSON.parse(recRes.stdout)).toMatchObject({
      items: [{ id: RECURRING_ID }],
    })

    const attRes = await runAttachmentsCommand(['read', ATTACHMENT_ID, '--json'], ctx)
    expect(attRes.exitCode).toBe(0)
    expect(JSON.parse(attRes.stdout)).toMatchObject({
      attachment: { id: ATTACHMENT_ID, filename: 'spec.pdf' },
    })
  })
})
