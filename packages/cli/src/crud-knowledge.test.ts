import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { saveCredential, saveProjectConfig } from '@supersonic/core'
import { createMcpHandler, createTestServer } from '@supersonic/core/testing/msw'
import { runBacklinksCommand, runDocsCommand, runSearchCommand } from './crud-knowledge'

const SERVER_URL = 'https://crud-knowledge.supersonic.test'
const MCP_ENDPOINT = `${SERVER_URL}/mcp`
const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const DOC_ID = '55555555-5555-4555-8555-555555555555'

const server = createTestServer()
const tempDirs: string[] = []

function makeEnv(): { cwd: string; configDir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-crud-knowledge-'))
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
  saveProjectConfig(cwd, { project_id: PROJECT_ID })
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

describe('crud-knowledge handlers (docs, search, backlinks)', () => {
  it('lists docs, searches workspace, and fetches backlinks over /mcp via MSW', async () => {
    const { cwd, configDir } = makeEnv()

    server.use(
      createMcpHandler((body) => {
        if (body.method !== 'tools/call') return {}
        const name = z.string().parse(body.params?.['name'])
        if (name === 'list_projects') {
          return { structuredContent: { projects: [{ id: PROJECT_ID, name: 'Supersonic' }] } }
        }
        if (name === 'list_pages') {
          return {
            structuredContent: {
              items: [
                {
                  id: DOC_ID,
                  title: 'Architecture Spec',
                  parent_id: null,
                  position: 1,
                  archive_root_id: null,
                },
              ],
              next: null,
            },
          }
        }
        if (name === 'search_workspace') {
          return {
            structuredContent: {
              items: [{ type: 'document', id: DOC_ID, title: 'Architecture Spec' }],
              next: null,
            },
          }
        }
        if (name === 'backlinks') {
          return {
            structuredContent: {
              items: [{ type: 'task', id: 't-1', title: 'Ref task' }],
              next: null,
            },
          }
        }
        return { structuredContent: {} }
      }, MCP_ENDPOINT),
    )

    const ctx = { cwd, configDir, env: {}, stdin: new PassThrough(), stdout: new PassThrough() }

    const docsRes = await runDocsCommand(['list', '--json'], ctx)
    expect(docsRes.exitCode).toBe(0)
    expect(JSON.parse(docsRes.stdout)).toMatchObject({
      items: [{ id: DOC_ID, title: 'Architecture Spec' }],
    })

    const searchRes = await runSearchCommand(['Architecture', '--json'], ctx)
    expect(searchRes.exitCode).toBe(0)
    expect(JSON.parse(searchRes.stdout)).toMatchObject({
      items: [{ id: DOC_ID }],
    })

    const backlinksRes = await runBacklinksCommand(['document', DOC_ID, '--json'], ctx)
    expect(backlinksRes.exitCode).toBe(0)
    expect(JSON.parse(backlinksRes.stdout)).toMatchObject({
      items: [{ id: 't-1' }],
    })
  })
})
