import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { McpRpcError, McpToolError, RestApiError, saveCredential } from '@supersonic/core'
import { createMcpHandler, createTestServer } from '@supersonic/core/testing/msw'
import {
  collectActiveSubtreeIds,
  createAuthenticatedMcpClient,
  drainPaginatedTool,
  extractRecordItems,
  formatErrorResult,
  getCommonClientOptions,
  isPlainRecord,
  loadOptionalJsonObjectFlag,
  parseAssigneeFields,
  resolveClaimRunId,
  resolveOptionalRunId,
  resolveStrictRunId,
  strField,
} from './crud-shared'
import {
  CliInputError,
  createStdinState,
  getCommandGroupSpec,
  parseCommandArgs,
  type ParsedCommandInput,
} from './crud-spec'

const SERVER_URL = 'https://crud-shared.supersonic.test'
const MCP_ENDPOINT = `${SERVER_URL}/mcp`
const server = createTestServer()
const tempDirs: string[] = []

function makeConfigDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-crud-shared-'))
  tempDirs.push(dir)
  return dir
}

function emptyParsed(overrides: Partial<ParsedCommandInput> = {}): ParsedCommandInput {
  return {
    help: false,
    positionals: [],
    strings: new Map(),
    booleans: new Map(),
    integers: new Map(),
    stringArrays: new Map(),
    integerArrays: new Map(),
    rawJsonFlags: new Map(),
    seenFlags: new Set(),
    ...overrides,
  }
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

describe('crud-shared helpers', () => {
  it('inspects plain records, fields, and item arrays safely', () => {
    expect(isPlainRecord({ a: 1 })).toBe(true)
    expect(isPlainRecord(null)).toBe(false)
    expect(isPlainRecord(['a'])).toBe(false)

    expect(strField({ title: 'Demo', count: 4, ok: true }, 'title')).toBe('Demo')
    expect(strField({ count: 4 }, 'count')).toBe('4')
    expect(strField({ ok: true }, 'ok')).toBe('true')
    expect(strField({}, 'missing', 'fallback')).toBe('fallback')

    expect(extractRecordItems([{ id: '1' }, 'skip', null, { id: '2' }])).toEqual([
      { id: '1' },
      { id: '2' },
    ])
    expect(extractRecordItems('not-array')).toEqual([])
  })

  it('formats MCP, REST, input, and generic errors in both JSON and text modes', () => {
    const toolErr = new McpToolError('task_locked', 'Already leased', {
      status: 409,
      details: { lease_run: 'r-1' },
    })
    const toolJson = formatErrorResult(toolErr, true)
    expect(toolJson.exitCode).toBe(1)
    expect(JSON.parse(toolJson.stderr)).toMatchObject({
      error: { code: 'task_locked', message: 'Already leased', status: 409 },
    })
    expect(formatErrorResult(toolErr, false).stderr).toBe('Already leased\n')

    const rpcErr = new McpRpcError(-32602, 'Invalid params', { field: 'stage' })
    expect(JSON.parse(formatErrorResult(rpcErr, true).stderr)).toMatchObject({
      error: { code: 'mcp_rpc_error', rpc_code: -32602 },
    })

    const restErr = new RestApiError(403, 'forbidden', 'Forbidden')
    expect(JSON.parse(formatErrorResult(restErr, true).stderr)).toMatchObject({
      error: { code: 'forbidden', status: 403 },
    })

    const inputErr = new CliInputError('missing_flag', 'Need --title')
    expect(JSON.parse(formatErrorResult(inputErr, true).stderr)).toMatchObject({
      error: { code: 'missing_flag', message: 'Need --title' },
    })
    expect(formatErrorResult(new Error('boom'), false).stderr).toBe('boom\n')
  })

  it('resolves run IDs, assignee fields, common client options, and active doc subtrees', () => {
    expect(resolveClaimRunId(emptyParsed(), { SUPERSONIC_RUN_ID: 'env-run' })).toBe('env-run')
    expect(resolveClaimRunId(emptyParsed(), {})).toMatch(/^[0-9a-f-]{36}$/)

    expect(resolveStrictRunId(emptyParsed({ strings: new Map([['--run-id', 'r-1']]) }), {})).toBe(
      'r-1',
    )
    expect(() => resolveStrictRunId(emptyParsed(), {})).toThrow(CliInputError)
    expect(resolveOptionalRunId(emptyParsed({ strings: new Map([['--run-id', 'r-2']]) }))).toBe(
      'r-2',
    )

    expect(
      parseAssigneeFields(emptyParsed({ strings: new Map([['--assignee', '@alice']]) })),
    ).toEqual({
      assignee_kind: 'human',
      assignee_handle: 'alice',
    })
    expect(
      parseAssigneeFields(emptyParsed({ strings: new Map([['--assignee', 'human']]) })),
    ).toEqual({
      assignee_kind: 'human',
    })
    expect(
      parseAssigneeFields(emptyParsed({ strings: new Map([['--role', 'reviewer']]) })),
    ).toEqual({
      role: 'reviewer',
    })

    const subtree = collectActiveSubtreeIds(
      [
        { id: 'root', title: 'Root', parent_id: null, position: 1, archive_root_id: null },
        { id: 'child', title: 'Child', parent_id: 'root', position: 1, archive_root_id: null },
        {
          id: 'archived',
          title: 'Archived',
          parent_id: 'root',
          position: 2,
          archive_root_id: 'archived',
        },
        { id: 'grand', title: 'Grand', parent_id: 'child', position: 1, archive_root_id: null },
      ],
      'root',
    )
    expect(subtree).toEqual(['root', 'child', 'grand'])

    const boardsGroup = getCommandGroupSpec('boards')
    const openSub = boardsGroup.subcommands!.find((s) => s.name === 'open')!
    const parsed = parseCommandArgs(openSub, [
      'b-1',
      '--readonly',
      '--json',
      '--server',
      'https://x',
    ])
    expect(getCommonClientOptions(parsed)).toEqual({
      serverOverride: 'https://x',
      readonly: true,
      jsonMode: true,
    })
  })

  it('loads optional JSON object flags and drains paginated MCP tools via MSW', async () => {
    const stdin = new PassThrough()
    stdin.end()
    const parsedObj = emptyParsed({ rawJsonFlags: new Map([['--workflow', '{"ok":true}']]) })
    await expect(
      loadOptionalJsonObjectFlag(parsedObj, '--workflow', stdin, createStdinState()),
    ).resolves.toEqual({ ok: true })

    const parsedArr = emptyParsed({ rawJsonFlags: new Map([['--workflow', '[1,2]']]) })
    await expect(
      loadOptionalJsonObjectFlag(parsedArr, '--workflow', stdin, createStdinState()),
    ).rejects.toMatchObject({ code: 'invalid_json' })

    const configDir = makeConfigDir()
    expect(() =>
      createAuthenticatedMcpClient(
        {
          cwd: configDir,
          configDir,
          env: {},
          stdin,
          stdout: new PassThrough(),
        },
        { readonly: false },
      ),
    ).toThrow(CliInputError)

    saveCredential(
      {
        kind: 'api_key',
        access_token: 'ss_key_test',
        token_type: 'Bearer',
        server_url: SERVER_URL,
        created_at: new Date().toISOString(),
      },
      configDir,
    )

    server.use(
      createMcpHandler((body) => {
        if (body.method !== 'tools/call') return {}
        const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'] ?? {})
        if (!args['cursor']) {
          return { structuredContent: { items: [{ id: '1' }], next: 'cur-2' } }
        }
        return { structuredContent: { items: [{ id: '2' }], next: null } }
      }, MCP_ENDPOINT),
    )

    const { client } = createAuthenticatedMcpClient(
      {
        cwd: configDir,
        configDir,
        env: {},
        stdin,
        stdout: new PassThrough(),
      },
      { readonly: false },
    )
    const drained = await drainPaginatedTool(client, 'list_tasks', {
      project_id: 'p-1',
      board_id: 'b-1',
    })
    expect(drained.items).toEqual([{ id: '1' }, { id: '2' }])
  })
})
