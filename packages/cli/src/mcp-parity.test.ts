import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import Ajv2020 from 'ajv/dist/2020'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { saveCredential } from '@supersonic/core'
import { createMcpHandler, createTestServer } from '@supersonic/core/testing/msw'
import { runCli } from './cli'
import {
  CRUD_COMMAND_GROUPS,
  formatGroupHelp,
  formatSubcommandHelp,
  getEffectiveFlags,
  type CommandGroupSpec,
  type McpToolMapping,
  type SubcommandSpec,
} from './crud-spec'

const McpToolSchemaEntrySchema = z.object({
  name: z.string(),
  description: z.string(),
  annotations: z
    .object({
      readOnlyHint: z.boolean().optional(),
      destructiveHint: z.boolean().optional(),
      openWorldHint: z.boolean().optional(),
    })
    .optional(),
  inputSchema: z.object({
    type: z.literal('object'),
    additionalProperties: z.boolean().optional(),
    properties: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
    required: z.array(z.string()).optional(),
  }),
})

const McpToolsCatalogSchema = z.object({
  schema_version: z.number(),
  tools: z.array(McpToolSchemaEntrySchema),
})

const CONTRACT_PATH = resolve(import.meta.dirname, '../../core/schemas/mcp-tools.json')
const CATALOG = McpToolsCatalogSchema.parse(JSON.parse(readFileSync(CONTRACT_PATH, 'utf8')))

const SERVER_URL = 'https://parity.supersonic.test'
const MCP_ENDPOINT = `${SERVER_URL}/mcp`
const MCP_READONLY_ENDPOINT = `${SERVER_URL}/mcp/readonly`
const STORAGE_PUT_URL = 'https://storage.supersonic.test/upload/att-1'
const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const BOARD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TASK_ID = '22222222-2222-4222-8222-222222222222'
const TASK_ID_2 = '33333333-3333-4333-8333-333333333333'
const DOC_ID = '44444444-4444-4444-8444-444444444444'
const DOC_ID_2 = '55555555-5555-4555-8555-555555555555'
const EVENT_ID = '66666666-6666-4666-8666-666666666666'
const RECURRING_ID = '77777777-7777-4777-8777-777777777777'
const ATTACHMENT_ID = '88888888-8888-4888-8888-888888888888'
const ACCOUNT_ID = '99999999-9999-4999-8999-999999999999'
const LEASE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const RUN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

const BOARD = {
  id: BOARD_ID,
  name: 'Engineering',
  key: 'ENG',
  workflow_revision: 'rev-1',
  roles: ['developer', 'reviewer'],
  stage_order: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'],
  statuses: {
    Backlog: { kind: 'waiting', role: null },
    Ready: { kind: 'claimable', role: 'developer' },
    'In progress': { kind: 'working', role: 'developer' },
    'In review': { kind: 'claimable', role: 'reviewer' },
    Done: { kind: 'completed', role: null },
  },
}

const server = createTestServer()
const tempDirs: string[] = []

function makeEnv(): { cwd: string; configDir: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-parity-test-'))
  tempDirs.push(dir)
  const cwd = join(dir, 'repo')
  const configDir = join(dir, 'config')
  saveCredential(
    {
      kind: 'api_key',
      access_token: 'ss_key_parity',
      token_type: 'Bearer',
      server_url: SERVER_URL,
      created_at: new Date().toISOString(),
    },
    configDir,
  )
  return { cwd, configDir, dir }
}

function makeStreams(): { stdin: PassThrough; stdout: PassThrough } {
  return { stdin: new PassThrough(), stdout: new PassThrough() }
}

function createContractAjv(): Ajv2020 {
  const ajv = new Ajv2020({ allErrors: true, strict: false })
  ajv.addFormat('uuid', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  ajv.addFormat('date', /^\d{4}-\d{2}-\d{2}$/)
  return ajv
}

function collectAllMappings(): Array<{
  group: CommandGroupSpec
  sub: SubcommandSpec
  mapping: McpToolMapping
}> {
  const entries: Array<{ group: CommandGroupSpec; sub: SubcommandSpec; mapping: McpToolMapping }> =
    []
  for (const group of CRUD_COMMAND_GROUPS) {
    const subs = group.leaf ? [group.leaf] : [...(group.subcommands ?? [])]
    for (const sub of subs) {
      for (const mapping of sub.mcpMappings) {
        entries.push({ group, sub, mapping })
      }
    }
  }
  return entries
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

describe('deterministic MCP <-> CLI parity gate (packages/core/schemas/mcp-tools.json)', () => {
  it('maps 100% of non-UI MCP tools and every action/mode enum variant in CRUD_COMMAND_GROUPS', () => {
    expect(CATALOG.schema_version).toBe(1)
    expect(CATALOG.tools.length).toBeGreaterThanOrEqual(30)

    const allMappings = collectAllMappings()
    const toolNamesInContract = new Set(CATALOG.tools.map((t) => t.name))

    // Every mapping must reference a real contract tool
    for (const { group, sub, mapping } of allMappings) {
      expect(
        toolNamesInContract.has(mapping.tool),
        `CLI command "${group.name} ${sub.name}" maps to unknown tool "${mapping.tool}"`,
      ).toBe(true)
    }

    for (const tool of CATALOG.tools) {
      const toolMappings = allMappings.filter((m) => m.mapping.tool === tool.name)
      expect(
        toolMappings.length,
        `MCP tool "${tool.name}" is missing from declarative CRUD_COMMAND_GROUPS`,
      ).toBeGreaterThan(0)

      const actionEnum = tool.inputSchema.properties?.['action']?.['enum']
      if (Array.isArray(actionEnum)) {
        const coveredActions = new Set(toolMappings.map((m) => m.mapping.action).filter(Boolean))
        for (const variant of actionEnum) {
          expect(
            coveredActions.has(String(variant)),
            `MCP tool "${tool.name}" action="${String(variant)}" is not mapped in CRUD_COMMAND_GROUPS`,
          ).toBe(true)
        }
      }

      const modeEnum = tool.inputSchema.properties?.['mode']?.['enum']
      if (Array.isArray(modeEnum)) {
        const coveredModes = new Set(toolMappings.map((m) => m.mapping.mode).filter(Boolean))
        for (const variant of modeEnum) {
          expect(
            coveredModes.has(String(variant)),
            `MCP tool "${tool.name}" mode="${String(variant)}" is not mapped in CRUD_COMMAND_GROUPS`,
          ).toBe(true)
        }
      }
    }
  })

  it('exposes every required and optional inputSchema property via real declared flags/positionals/inputs', () => {
    const allMappings = collectAllMappings()

    for (const tool of CATALOG.tools) {
      const schemaProps = Object.keys(tool.inputSchema.properties ?? {})
      const toolMappings = allMappings.filter((m) => m.mapping.tool === tool.name)
      const coveredProps = new Set<string>()

      for (const { group, sub, mapping } of toolMappings) {
        const effectiveFlags = getEffectiveFlags(sub)
        const flagTokens = new Set<string>()
        const jsonFlagTokens = new Set<string>()
        for (const flag of effectiveFlags) {
          flagTokens.add(flag.name)
          for (const alias of flag.aliases ?? []) {
            flagTokens.add(alias)
          }
          if (flag.type === 'json') {
            jsonFlagTokens.add(flag.name)
          }
        }
        const positionalNames = new Set((sub.positionals ?? []).map((p) => p.name))

        for (const [paramName, source] of Object.entries(mapping.params)) {
          expect(
            schemaProps.includes(paramName),
            `CLI command "${group.name} ${sub.name}" maps unknown param "${paramName}" for tool "${tool.name}"`,
          ).toBe(true)
          coveredProps.add(paramName)

          if (source.startsWith('flag:')) {
            const flagName = source.slice('flag:'.length)
            expect(
              flagTokens.has(flagName),
              `CLI command "${group.name} ${sub.name}" declares param "${paramName}" -> "${flagName}", which does not exist in its flags`,
            ).toBe(true)
          } else if (source.startsWith('json_input:')) {
            const flagName = source.slice('json_input:'.length)
            expect(
              jsonFlagTokens.has(flagName),
              `CLI command "${group.name} ${sub.name}" declares param "${paramName}" -> "${flagName}", which is not a json flag`,
            ).toBe(true)
          } else if (source.startsWith('positional:')) {
            const posName = source.slice('positional:'.length)
            expect(
              positionalNames.has(posName),
              `CLI command "${group.name} ${sub.name}" declares param "${paramName}" -> positional "${posName}", which is not declared`,
            ).toBe(true)
          } else {
            expect(
              source === 'resolved:project_id' ||
                source === 'resolved:board_id' ||
                source === 'derived',
              `Unsupported param mapping source "${source}" on "${group.name} ${sub.name}"`,
            ).toBe(true)
          }
        }
      }

      for (const prop of schemaProps) {
        expect(
          coveredProps.has(prop),
          `MCP tool "${tool.name}" property "${prop}" is not exposed by any CLI command in CRUD_COMMAND_GROUPS`,
        ).toBe(true)
      }
    }

    // Verify generated --help contains every subcommand and every flag
    for (const group of CRUD_COMMAND_GROUPS) {
      const groupHelp = formatGroupHelp(group)
      for (const sub of group.subcommands ?? []) {
        expect(groupHelp).toContain(sub.name)
        const subHelp = formatSubcommandHelp(group, sub)
        for (const flag of sub.flags ?? []) {
          expect(subHelp).toContain(flag.name)
        }
      }
    }
  })

  it('validates every CLI -> /mcp JSON-RPC payload across all 30 tools against mcp-tools.json via Ajv', async () => {
    const { cwd, configDir, dir } = makeEnv()
    const sampleFile = join(dir, 'diagram.png')
    writeFileSync(sampleFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))

    const ajv = createContractAjv()
    const validators = new Map(CATALOG.tools.map((t) => [t.name, ajv.compile(t.inputSchema)]))
    const capturedCalls: Array<{ name: string; args: Record<string, unknown> }> = []
    const observedVariants = new Set<string>()

    server.use(
      createMcpHandler((body) => {
        if (body.method !== 'tools/call') {
          return {}
        }
        const name = z.string().parse(body.params?.['name'])
        const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'] ?? {})
        capturedCalls.push({ name, args })

        const validator = validators.get(name)
        expect(validator, `No Ajv validator for tool "${name}"`).toBeDefined()
        const valid = validator!(args)
        expect(
          valid,
          `Payload for MCP tool "${name}" failed mcp-tools.json schema validation: ${JSON.stringify(validator!.errors)} (payload: ${JSON.stringify(args)})`,
        ).toBe(true)

        const action = typeof args['action'] === 'string' ? args['action'] : undefined
        const mode = typeof args['mode'] === 'string' ? args['mode'] : undefined
        observedVariants.add(
          action ? `${name}:action=${action}` : mode ? `${name}:mode=${mode}` : name,
        )

        if (name === 'list_projects') {
          return { structuredContent: { projects: [{ id: PROJECT_ID, name: 'Supersonic' }] } }
        }
        if (name === 'create_project') {
          return { structuredContent: { id: PROJECT_ID, name: String(args['name']) } }
        }
        if (name === 'rename_project') {
          return { structuredContent: { id: PROJECT_ID, name: String(args['name']), owner: true } }
        }
        if (name === 'get_project_context') {
          return {
            structuredContent: {
              project_id: PROJECT_ID,
              boards: [{ id: BOARD_ID, name: 'Engineering', key: 'ENG', archived: false }],
              archived_boards: [],
              members: { items: [{ account_id: ACCOUNT_ID, handle: 'alice', role: 'owner' }] },
            },
          }
        }
        if (name === 'open_board' || name === 'manage_board') {
          return { structuredContent: BOARD }
        }
        if (name === 'list_tasks') {
          return { structuredContent: { board: BOARD, items: [], next: null } }
        }
        if (name === 'read_task') {
          return {
            structuredContent: {
              task: { id: TASK_ID, key: 'ENG-1', title: 'Task', status: 'Ready' },
              board: BOARD,
              cursor: 'resume-cur-1',
            },
          }
        }
        if (name === 'catch_up') {
          return { structuredContent: { changed: [], deleted: [], cursor: 'resume-cur-2' } }
        }
        if (name === 'create_tasks') {
          return {
            structuredContent: {
              tasks: [{ id: TASK_ID, key: 'ENG-1', title: 'Task', status: 'Ready' }],
            },
          }
        }
        if (name === 'update_task' || name === 'archive_task') {
          return { structuredContent: { task_id: TASK_ID, ok: true } }
        }
        if (name === 'claim') {
          return {
            structuredContent: {
              outcome: 'claimed',
              lease_id: LEASE_ID,
              task: { id: TASK_ID, key: 'ENG-1', title: 'Task', status: 'In progress' },
            },
          }
        }
        if (name === 'renew' || name === 'checkpoint' || name === 'handoff') {
          return { structuredContent: { task_id: TASK_ID, ok: true } }
        }
        if (name === 'list_pages') {
          return {
            structuredContent: {
              items: [{ id: DOC_ID, title: 'Spec', parent_id: null, position: 0 }],
              next: null,
            },
          }
        }
        if (name === 'create_page' || name === 'update_page') {
          return {
            structuredContent: { id: DOC_ID, title: 'Spec', parent_id: null, position: 0 },
          }
        }
        if (name === 'read_document') {
          return {
            structuredContent: {
              id: DOC_ID,
              title: 'Spec',
              revision: 1,
              markdown: '# Spec\nLine 2',
            },
          }
        }
        if (name === 'patch_passage') {
          return { structuredContent: { id: DOC_ID, revision: 2 } }
        }
        if (name === 'search_workspace' || name === 'backlinks') {
          return { structuredContent: { items: [], next: null } }
        }
        if (name === 'list_events') {
          return {
            structuredContent: {
              items: [
                {
                  id: EVENT_ID,
                  title: 'Sync',
                  starts_at: '2026-12-25T10:00:00Z',
                  ends_at: '2026-12-25T11:00:00Z',
                  document_id: DOC_ID,
                  task_ids: [TASK_ID],
                },
              ],
              next: null,
            },
          }
        }
        if (name === 'manage_events') {
          return { structuredContent: { id: EVENT_ID, ok: true } }
        }
        if (name === 'list_recurring_tasks') {
          return { structuredContent: { items: [], next: null } }
        }
        if (name === 'manage_recurring_tasks') {
          return { structuredContent: { id: RECURRING_ID, ok: true } }
        }
        if (name === 'read_attachment') {
          return {
            structuredContent: {
              id: ATTACHMENT_ID,
              filename: 'diagram.png',
              content_type: 'image/png',
              kind: 'image',
              byte_size: 8,
              status: 'ready',
              markdown_url: `/api/attachments/${ATTACHMENT_ID}`,
              download_url: 'https://storage.supersonic.test/download/att-1',
            },
          }
        }
        if (name === 'upload_attachment') {
          if (args['mode'] === 'presign') {
            return {
              structuredContent: {
                attachment: { id: ATTACHMENT_ID, filename: 'diagram.png', status: 'pending' },
                upload: {
                  url: STORAGE_PUT_URL,
                  method: 'PUT',
                  headers: { 'content-type': 'image/png' },
                  expires_at: '2026-12-25T12:00:00Z',
                },
              },
            }
          }
          return {
            structuredContent: {
              attachment: { id: ATTACHMENT_ID, filename: 'diagram.png', status: 'ready' },
              markdown: `![diagram.png](/api/attachments/${ATTACHMENT_ID})`,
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
              roles: Array.isArray(args['roles']) ? args['roles'] : ['developer'],
              poll_interval_seconds:
                args['mode'] === 'poll' ? Number(args['poll_interval_seconds'] ?? 300) : null,
              account_id: ACCOUNT_ID,
              owner_handle: 'alice',
              last_seen_at: '2026-12-27T16:00:00.000Z',
              expires_at: '2026-12-27T16:02:00.000Z',
            },
          }
        }
        return {}
      }, MCP_ENDPOINT),
      http.put(STORAGE_PUT_URL, () => new HttpResponse(null, { status: 200 })),
    )

    const workflowJson = JSON.stringify({
      roles: ['developer', 'reviewer'],
      stage_order: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'],
      statuses: {
        Backlog: { kind: 'waiting', role: null },
        Ready: { kind: 'claimable', role: 'developer' },
        'In progress': { kind: 'working', role: 'developer' },
        'In review': { kind: 'claimable', role: 'reviewer' },
        Done: { kind: 'completed', role: null },
      },
    })

    const commands: string[][] = [
      ['projects', 'list', '--json'],
      ['projects', 'create', '--name', 'Demo', '--workflow', workflowJson, '--json'],
      ['projects', 'rename', '--name', 'Demo Renamed', '--json'],
      ['projects', 'context', '--json'],
      ['members', 'list', '--json'],
      ['boards', 'list', '--json'],
      ['boards', 'open', BOARD_ID, '--json'],
      [
        'boards',
        'create',
        '--name',
        'Ops',
        '--key',
        'OPS',
        '--workflow',
        workflowJson,
        '--role-guidance',
        '{"developer":"Ship cleanly"}',
        '--run-id',
        RUN_ID,
        '--json',
      ],
      [
        'boards',
        'rename',
        BOARD_ID,
        '--name',
        'Eng Core',
        '--key',
        'ENGC',
        '--run-id',
        RUN_ID,
        '--json',
      ],
      [
        'boards',
        'update-workflow',
        BOARD_ID,
        '--base-revision',
        'rev-1',
        '--workflow',
        workflowJson,
        '--role-guidance',
        '{"developer":"Use MSW"}',
        '--stage-replacements',
        '{"Todo":"Ready"}',
        '--role-replacements',
        '{"eng":"developer"}',
        '--run-id',
        RUN_ID,
        '--json',
      ],
      [
        'tasks',
        'list',
        '--stage',
        'Ready',
        '--role',
        'developer',
        '--assignee-kind',
        'role',
        '--leased',
        'false',
        '--claimable',
        '--include-completed',
        'false',
        '--format',
        'compact',
        '--cursor',
        'c-1',
        '--json',
      ],
      ['tasks', 'read', TASK_ID, '--mode', 'detail', '--cursor', 'h-1', '--json'],
      ['tasks', 'read', TASK_ID, '--mode', 'resume', '--json'],
      ['tasks', 'catch-up', TASK_ID, '--cursor', 'resume-cur-1', '--json'],
      [
        'tasks',
        'create',
        '--title',
        'One',
        '--stage',
        'Ready',
        '--description',
        'Desc',
        '--role',
        'developer',
        '--due-date',
        '2026-12-31',
        '--evidence-id',
        DOC_ID,
        '--prerequisite-id',
        TASK_ID_2,
        '--external-source',
        'linear',
        '--external-project',
        'ENG',
        '--external-id',
        'LIN-42',
        '--run-id',
        RUN_ID,
        '--json',
      ],
      [
        'tasks',
        'create',
        '--input',
        JSON.stringify([{ title: 'Batch A', status: 'Ready', role: 'developer' }]),
        '--run-id',
        RUN_ID,
        '--json',
      ],
      [
        'tasks',
        'update',
        TASK_ID,
        '--title',
        'Updated',
        '--description',
        'Body',
        '--stage',
        'In review',
        '--assignee-account-id',
        ACCOUNT_ID,
        '--due-date',
        '2027-01-10',
        '--evidence-id',
        DOC_ID,
        '--before-id',
        TASK_ID_2,
        '--add-prerequisite-id',
        TASK_ID_2,
        '--remove-prerequisite-id',
        TASK_ID_2,
        '--run-id',
        RUN_ID,
        '--json',
      ],
      ['tasks', 'archive', TASK_ID, '--run-id', RUN_ID, '--json'],
      ['tasks', 'claim', TASK_ID, '--run-id', RUN_ID, '--json'],
      ['tasks', 'renew', TASK_ID, '--lease-id', LEASE_ID, '--run-id', RUN_ID, '--json'],
      [
        'tasks',
        'checkpoint',
        TASK_ID,
        '--lease-id',
        LEASE_ID,
        '--message',
        'Progress saved',
        '--run-id',
        RUN_ID,
        '--json',
      ],
      [
        'tasks',
        'handoff',
        TASK_ID,
        '--lease-id',
        LEASE_ID,
        '--stage',
        'In review',
        '--role',
        'reviewer',
        '--message',
        'Ready for review',
        '--run-id',
        RUN_ID,
        '--json',
      ],
      ['docs', 'list', '--include-archived', '--cursor', 'p-1', '--json'],
      [
        'docs',
        'create',
        '--title',
        'Brief',
        '--parent-id',
        DOC_ID,
        '--external-source',
        'notion',
        '--external-project',
        'DOCS',
        '--external-id',
        'NOTION-1',
        '--run-id',
        RUN_ID,
        '--json',
      ],
      ['docs', 'read', DOC_ID, '--first', '1', '--last', '2', '--json'],
      [
        'docs',
        'patch',
        DOC_ID,
        '--base-revision',
        '1',
        '--first',
        '1',
        '--last',
        '1',
        '--replacement',
        '# Updated',
        '--run-id',
        RUN_ID,
        '--json',
      ],
      [
        'docs',
        'update',
        DOC_ID,
        '--title',
        'Renamed',
        '--base-title',
        'Spec',
        '--run-id',
        RUN_ID,
        '--json',
      ],
      [
        'docs',
        'update',
        DOC_ID,
        '--parent-id',
        DOC_ID_2,
        '--before-id',
        DOC_ID_2,
        '--base-location',
        'root:0',
        '--run-id',
        RUN_ID,
        '--json',
      ],
      ['docs', 'update', DOC_ID, '--archive', '--confirmed', DOC_ID, '--run-id', RUN_ID, '--json'],
      ['docs', 'update', DOC_ID, '--restore', '--run-id', RUN_ID, '--json'],
      ['search', 'parity', '--kind', 'document', '--cursor', 's-1', '--json'],
      ['backlinks', 'document', DOC_ID, '--cursor', 'bl-1', '--json'],
      ['events', 'list', '--cursor', 'ev-1', '--json'],
      [
        'events',
        'create',
        '--title',
        'Review',
        '--starts-at',
        '2026-12-25T10:00:00Z',
        '--ends-at',
        '2026-12-25T11:00:00Z',
        '--document-id',
        DOC_ID,
        '--task-id',
        TASK_ID,
        '--json',
      ],
      [
        'events',
        'update',
        EVENT_ID,
        '--title',
        'Review v2',
        '--starts-at',
        '2026-12-25T10:30:00Z',
        '--ends-at',
        '2026-12-25T11:30:00Z',
        '--document-id',
        DOC_ID,
        '--task-id',
        TASK_ID,
        '--json',
      ],
      ['events', 'delete', EVENT_ID, '--json'],
      ['recurring', 'list', '--cursor', 'r-1', '--json'],
      [
        'recurring',
        'create',
        '--title',
        'Weekly Triage',
        '--description',
        'Check bugs',
        '--stage',
        'Ready',
        '--cadence',
        'weekly',
        '--time-of-day',
        '09:00',
        '--interval',
        '1',
        '--day-of-week',
        '1',
        '--day-of-week',
        '4',
        '--due-offset-days',
        '2',
        '--evidence-id',
        DOC_ID,
        '--paused',
        'false',
        '--role',
        'developer',
        '--json',
      ],
      [
        'recurring',
        'update',
        RECURRING_ID,
        '--day-of-month',
        '15',
        '--paused',
        'true',
        '--assignee-account-id',
        ACCOUNT_ID,
        '--json',
      ],
      ['recurring', 'delete', RECURRING_ID, '--json'],
      ['attachments', 'read', ATTACHMENT_ID, '--json'],
      ['attachments', 'upload', sampleFile, '--display', 'attachment', '--json'],
      ['attachments', 'upload', sampleFile, '--mode', 'inline', '--display', 'inline', '--json'],
      [
        'workers',
        'heartbeat',
        '--worker-id',
        'tui:parity-live',
        '--role',
        'developer',
        '--source',
        'tui',
        '--mode',
        'live',
        '--ttl-seconds',
        '120',
        '--json',
      ],
      [
        'workers',
        'heartbeat',
        '--worker-id',
        'skill:parity-1',
        '--role',
        'developer',
        '--role',
        'reviewer',
        '--source',
        'skill',
        '--mode',
        'poll',
        '--poll-interval-seconds',
        '300',
        '--ttl-seconds',
        '420',
        '--json',
      ],
      ['workers', 'stop', '--worker-id', 'skill:parity-1', '--json'],
    ]

    for (const argv of commands) {
      const { stdin, stdout } = makeStreams()
      const res = await runCli(argv, { cwd, configDir, stdin, stdout })
      expect(res.exitCode, `Command "${argv.join(' ')}" failed: ${res.stderr}`).toBe(0)
    }

    // Confirm EVERY tool and action/mode variant in mcp-tools.json was actually exercised & validated!
    for (const tool of CATALOG.tools) {
      const actionEnum = tool.inputSchema.properties?.['action']?.['enum']
      const modeEnum = tool.inputSchema.properties?.['mode']?.['enum']
      if (Array.isArray(actionEnum)) {
        for (const variant of actionEnum) {
          expect(
            observedVariants.has(`${tool.name}:action=${String(variant)}`),
            `Expected MSW Ajv test to exercise ${tool.name} action=${String(variant)}`,
          ).toBe(true)
        }
      } else if (Array.isArray(modeEnum)) {
        for (const variant of modeEnum) {
          expect(
            observedVariants.has(`${tool.name}:mode=${String(variant)}`),
            `Expected MSW Ajv test to exercise ${tool.name} mode=${String(variant)}`,
          ).toBe(true)
        }
      } else {
        expect(
          observedVariants.has(tool.name),
          `Expected MSW Ajv test to exercise ${tool.name}`,
        ).toBe(true)
      }
    }

    expect(capturedCalls.length).toBeGreaterThanOrEqual(40)
  })

  it('validates readonly events list, readonly recurring list, and projects rename readonly rejection against mcp-tools.json via Ajv', async () => {
    const { cwd, configDir } = makeEnv()
    const ajv = createContractAjv()
    const validators = new Map(CATALOG.tools.map((t) => [t.name, ajv.compile(t.inputSchema)]))
    const readonlyToolNames = new Set(
      CATALOG.tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name),
    )
    const calls: Array<{ name: string; args: Record<string, unknown>; header: string | null }> = []

    server.use(
      createMcpHandler((body, request) => {
        if (body.method !== 'tools/call') return {}
        const name = z.string().parse(body.params?.['name'])
        const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'] ?? {})
        const validator = validators.get(name)
        expect(validator, `No Ajv validator for tool "${name}"`).toBeDefined()
        expect(
          validator!(args),
          `Readonly payload for "${name}" failed schema validation: ${JSON.stringify(validator!.errors)}`,
        ).toBe(true)

        calls.push({ name, args, header: request.headers.get('x-mcp-readonly') })

        if (!readonlyToolNames.has(name)) {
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
        if (name === 'list_projects') {
          return { structuredContent: { projects: [{ id: PROJECT_ID, name: 'Supersonic' }] } }
        }
        if (name === 'get_project_context') {
          return {
            structuredContent: {
              project_id: PROJECT_ID,
              boards: [{ id: BOARD_ID, name: 'Engineering', key: 'ENG', archived: false }],
            },
          }
        }
        if (name === 'list_events') {
          return {
            structuredContent: {
              items: [
                {
                  id: EVENT_ID,
                  title: 'Weekly Sync',
                  starts_at: '2026-12-28T10:00:00Z',
                  ends_at: '2026-12-28T11:00:00Z',
                },
              ],
              next: null,
            },
          }
        }
        if (name === 'list_recurring_tasks') {
          return {
            structuredContent: {
              items: [
                {
                  id: RECURRING_ID,
                  title: 'Weekly Audit',
                  cadence: 'weekly',
                  time_of_day: '01:00',
                },
              ],
              next: null,
            },
          }
        }
        return {}
      }, MCP_READONLY_ENDPOINT),
    )

    const eventsRes = await runCli(['events', 'list', '--readonly', '--json'], {
      cwd,
      configDir,
      ...makeStreams(),
    })
    expect(eventsRes.exitCode, eventsRes.stderr).toBe(0)
    expect(JSON.parse(eventsRes.stdout)).toMatchObject({
      project_id: PROJECT_ID,
      items: [{ id: EVENT_ID, title: 'Weekly Sync' }],
      next: null,
    })

    const recurringRes = await runCli(['recurring', 'list', '--readonly', '--json'], {
      cwd,
      configDir,
      ...makeStreams(),
    })
    expect(recurringRes.exitCode, recurringRes.stderr).toBe(0)
    expect(JSON.parse(recurringRes.stdout)).toMatchObject({
      project_id: PROJECT_ID,
      board_id: BOARD_ID,
      items: [{ id: RECURRING_ID, title: 'Weekly Audit' }],
      next: null,
    })

    const renameRes = await runCli(
      ['projects', 'rename', '--name', 'Blocked Rename', '--readonly', '--json'],
      { cwd, configDir, ...makeStreams() },
    )
    expect(renameRes.exitCode).toBe(1)
    expect(JSON.parse(renameRes.stderr)).toMatchObject({
      error: { code: 'readonly_mode' },
    })

    expect(calls.every((c) => c.header === 'true')).toBe(true)
    expect(calls.some((c) => c.name === 'list_events')).toBe(true)
    expect(calls.some((c) => c.name === 'list_recurring_tasks')).toBe(true)
    expect(calls.some((c) => c.name === 'rename_project')).toBe(true)
  })
})
