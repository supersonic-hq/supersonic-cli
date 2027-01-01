import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { saveCredential, saveProjectConfig } from '@supersonic/core'
import { createMcpHandler, createTestServer } from '@supersonic/core/testing/msw'
import { runCli } from './cli'
import { inferMimeTypeFromFilename } from './crud-commands'

const SERVER_URL = 'https://crud.supersonic.test'
const MCP_ENDPOINT = `${SERVER_URL}/mcp`
const MCP_READONLY_ENDPOINT = `${SERVER_URL}/mcp/readonly`
const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const PROJECT_ID_2 = '22222222-2222-4222-8222-222222222222'
const BOARD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const BOARD_ID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const TASK_ID = '33333333-3333-4333-8333-333333333333'
const TASK_ID_2 = '44444444-4444-4444-8444-444444444444'
const DOC_ID = '55555555-5555-4555-8555-555555555555'
const DOC_ID_2 = '66666666-6666-4666-8666-666666666666'
const EVENT_ID = '77777777-7777-4777-8777-777777777777'
const RECURRING_ID = '88888888-8888-4888-8888-888888888888'
const ATTACHMENT_ID = '99999999-9999-4999-8999-999999999999'
const ACCOUNT_ID = 'abababab-abab-4bab-8bab-abababababab'
const LEASE_ID = 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd'
const RUN_ID = 'efefefef-efef-4fef-8fef-efefefefefef'

const BOARD = {
  id: BOARD_ID,
  name: 'Engineering',
  key: 'ENG',
  workflow_revision: 'rev-42',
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
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-crud-test-'))
  tempDirs.push(dir)
  const cwd = join(dir, 'repo')
  const configDir = join(dir, 'config')
  saveCredential(
    {
      kind: 'api_key',
      access_token: 'ss_key_secret_token',
      token_type: 'Bearer',
      server_url: SERVER_URL,
      created_at: new Date().toISOString(),
    },
    configDir,
  )
  return { cwd, configDir, dir }
}

function makeNonTtyStreams(): { stdin: PassThrough; stdout: PassThrough } {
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

describe('CLI CRUD over stateless /mcp (MSW)', () => {
  it('routes projects, members, and boards commands over /mcp with rich workflow_revision & role_guidance', async () => {
    const { cwd, configDir, dir } = makeEnv()
    const calls: Array<{ name: string; args: Record<string, unknown> }> = []
    const workflowPath = join(dir, 'workflow.json')
    writeFileSync(
      workflowPath,
      JSON.stringify({
        roles: ['developer', 'reviewer'],
        stage_order: ['Ready', 'In progress', 'Done'],
        statuses: {
          Ready: { kind: 'claimable', role: 'developer' },
          'In progress': { kind: 'working', role: 'developer' },
          Done: { kind: 'completed', role: null },
        },
      }),
      'utf8',
    )

    server.use(
      createMcpHandler((body) => {
        if (body.method !== 'tools/call') return {}
        const name = z.string().parse(body.params?.['name'])
        const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'] ?? {})
        calls.push({ name, args })
        if (name === 'list_projects') {
          return { structuredContent: { projects: [{ id: PROJECT_ID, name: 'Supersonic' }] } }
        }
        if (name === 'create_project') {
          return { structuredContent: { id: PROJECT_ID_2, name: args['name'] } }
        }
        if (name === 'rename_project') {
          return { structuredContent: { id: args['project_id'], name: args['name'], owner: true } }
        }
        if (name === 'get_project_context') {
          return {
            structuredContent: {
              project_id: PROJECT_ID,
              boards: [{ id: BOARD_ID, name: 'Engineering', key: 'ENG', archived: false }],
              archived_boards: [{ id: BOARD_ID_2, name: 'Legacy', key: 'LEG', archived: true }],
              members: {
                items: [{ account_id: ACCOUNT_ID, handle: 'victor', role: 'owner' }],
              },
            },
          }
        }
        if (name === 'open_board') {
          return {
            structuredContent: {
              ...BOARD,
              role_guidance: { developer: 'Ship clean PRs.' },
            },
          }
        }
        if (name === 'manage_board') {
          return {
            structuredContent: {
              ...BOARD,
              name: typeof args['name'] === 'string' ? args['name'] : BOARD.name,
              key: typeof args['key'] === 'string' ? args['key'] : BOARD.key,
              workflow_revision: 'rev-43',
            },
          }
        }
        return {}
      }, MCP_ENDPOINT),
    )

    const projList = await runCli(['projects', 'list', '--json'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(projList.exitCode).toBe(0)
    expect(JSON.parse(projList.stdout)).toMatchObject({
      server_url: SERVER_URL,
      projects: [{ id: PROJECT_ID, name: 'Supersonic' }],
    })

    const projCreate = await runCli(
      ['projects', 'create', '--name', 'New App', '--workflow', `@${workflowPath}`, '--json'],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(projCreate.exitCode).toBe(0)
    expect(JSON.parse(projCreate.stdout)).toMatchObject({ id: PROJECT_ID_2, name: 'New App' })

    const projRenameJson = await runCli(
      ['projects', 'rename', '--name', 'Supersonic Renamed', '--json'],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(projRenameJson.exitCode).toBe(0)
    expect(JSON.parse(projRenameJson.stdout)).toMatchObject({
      id: PROJECT_ID,
      name: 'Supersonic Renamed',
      owner: true,
    })
    expect(calls.find((c) => c.name === 'rename_project')?.args).toEqual({
      project_id: PROJECT_ID,
      name: 'Supersonic Renamed',
    })

    const projRenameHuman = await runCli(['projects', 'rename', '--name', 'Supersonic v2'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(projRenameHuman.exitCode).toBe(0)
    expect(projRenameHuman.stdout).toBe(`Renamed project "Supersonic v2" (${PROJECT_ID})\n`)

    const projRenameMissingName = await runCli(['projects', 'rename', '--json'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(projRenameMissingName.exitCode).toBe(1)
    expect(JSON.parse(projRenameMissingName.stderr)).toMatchObject({
      error: { code: 'missing_name' },
    })

    const projCtx = await runCli(['projects', 'context', '--json'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(projCtx.exitCode).toBe(0)
    expect(JSON.parse(projCtx.stdout)).toMatchObject({
      project_id: PROJECT_ID,
      members: { items: [{ account_id: ACCOUNT_ID, handle: 'victor' }] },
    })

    const membersRes = await runCli(['members', 'list', '--json'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(membersRes.exitCode).toBe(0)
    expect(JSON.parse(membersRes.stdout)).toMatchObject({
      project_id: PROJECT_ID,
      items: [{ account_id: ACCOUNT_ID, handle: 'victor', role: 'owner' }],
    })

    const membersHuman = await runCli(['members', 'list'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(membersHuman.exitCode).toBe(0)
    expect(membersHuman.stdout).toContain('@victor [owner]')

    const boardsList = await runCli(['boards', 'list', '--include-archived', '--json'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(boardsList.exitCode).toBe(0)
    expect(JSON.parse(boardsList.stdout)).toMatchObject({
      boards: [{ id: BOARD_ID, key: 'ENG' }],
      archived_boards: [{ id: BOARD_ID_2, key: 'LEG' }],
    })

    const boardOpen = await runCli(['boards', 'open', 'ENG', '--json'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(boardOpen.exitCode).toBe(0)
    expect(JSON.parse(boardOpen.stdout)).toMatchObject({
      project_id: PROJECT_ID,
      board: {
        id: BOARD_ID,
        workflow_revision: 'rev-42',
        role_guidance: { developer: 'Ship clean PRs.' },
      },
    })

    const boardCreate = await runCli(
      [
        'boards',
        'create',
        '--name',
        'Content',
        '--key',
        'CNT',
        '--workflow',
        `@${workflowPath}`,
        '--role-guidance',
        '{"developer":"Write well"}',
        '--json',
      ],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(boardCreate.exitCode).toBe(0)
    expect(
      calls.find((c) => c.name === 'manage_board' && c.args['action'] === 'create')?.args,
    ).toMatchObject({
      action: 'create',
      name: 'Content',
      key: 'CNT',
      role_guidance: { developer: 'Write well' },
    })

    const boardRename = await runCli(
      ['boards', 'rename', BOARD_ID, '--name', 'Core Eng', '--key', 'CORE', '--json'],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(boardRename.exitCode).toBe(0)

    const updateWfStreams = makeNonTtyStreams()
    updateWfStreams.stdin.end(readFileSync(workflowPath, 'utf8'))
    const boardWf = await runCli(
      [
        'boards',
        'update-workflow',
        BOARD_ID,
        '--base-revision',
        'rev-42',
        '--workflow',
        '-',
        '--stage-replacements',
        '{"Old":"Ready"}',
        '--json',
      ],
      { cwd, configDir, ...updateWfStreams },
    )
    expect(boardWf.exitCode).toBe(0)

    // Reject duplicate "-" stdin usage cleanly
    const dupStdin = makeNonTtyStreams()
    dupStdin.stdin.end('{}')
    const dupRes = await runCli(
      [
        'boards',
        'update-workflow',
        BOARD_ID,
        '--base-revision',
        'rev-42',
        '--workflow',
        '-',
        '--role-guidance',
        '-',
        '--json',
      ],
      { cwd, configDir, ...dupStdin },
    )
    expect(dupRes.exitCode).toBe(1)
    expect(JSON.parse(dupRes.stderr)).toMatchObject({ error: { code: 'duplicate_stdin' } })
  })

  it('handles atomic tasks update (never calling setTaskDeadline), batch create, depend/undepend/reorder, catch-up, and strict run-id', async () => {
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
              boards: [{ id: BOARD_ID, name: 'Engineering', key: 'ENG', archived: false }],
            },
          }
        }
        if (name === 'list_tasks') {
          return {
            structuredContent: {
              board: BOARD,
              items: [
                {
                  id: TASK_ID,
                  key: 'ENG-1',
                  title: 'Dev task',
                  status: 'Ready',
                  role: 'developer',
                  assignee_kind: 'role',
                },
                {
                  id: TASK_ID_2,
                  key: 'ENG-2',
                  title: 'Human task',
                  status: 'Ready',
                  assignee_kind: 'human',
                  assignee_handle: 'alice',
                },
              ],
              next: null,
            },
          }
        }
        if (name === 'read_task') {
          return {
            structuredContent: {
              task: { id: TASK_ID, key: 'ENG-1', title: 'Dev task', status: 'In progress' },
              board: BOARD,
              role_guidance: 'Follow TDD',
              cursor: 'handoff-cur-99',
            },
          }
        }
        if (name === 'catch_up') {
          return {
            structuredContent: {
              cursor: 'handoff-cur-100',
              changed: [{ document_id: DOC_ID, revision: 5 }],
              deleted: [],
            },
          }
        }
        if (name === 'create_tasks') {
          return {
            structuredContent: {
              tasks: [{ id: TASK_ID, key: 'ENG-1', title: 'Created', status: 'Ready' }],
            },
          }
        }
        if (name === 'update_task') {
          return { structuredContent: { task: { id: TASK_ID, key: 'ENG-1', status: 'Ready' } } }
        }
        if (name === 'claim') {
          return {
            structuredContent: {
              outcome: 'claimed',
              lease_id: LEASE_ID,
              task: { id: TASK_ID, key: 'ENG-1', title: 'Dev task', status: 'In progress' },
            },
          }
        }
        if (
          name === 'renew' ||
          name === 'checkpoint' ||
          name === 'handoff' ||
          name === 'archive_task'
        ) {
          return { structuredContent: { task_id: TASK_ID, ok: true } }
        }
        return {}
      }, MCP_ENDPOINT),
    )

    // list with @handle filter
    const filteredList = await runCli(['tasks', 'list', '--assignee', '@alice', '--json'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(filteredList.exitCode).toBe(0)
    expect(JSON.parse(filteredList.stdout).items).toHaveLength(1)
    expect(JSON.parse(filteredList.stdout).items[0].key).toBe('ENG-2')

    // read --mode resume vs catch-up
    const resumeRes = await runCli(['tasks', 'read', TASK_ID, '--mode', 'resume', '--json'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(resumeRes.exitCode).toBe(0)
    expect(JSON.parse(resumeRes.stdout).cursor).toBe('handoff-cur-99')

    const catchUpRes = await runCli(
      ['tasks', 'catch-up', TASK_ID, '--cursor', 'handoff-cur-99', '--json'],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(catchUpRes.exitCode).toBe(0)
    expect(JSON.parse(catchUpRes.stdout).cursor).toBe('handoff-cur-100')

    // Atomic single update_task call combining title + due-date + before-id + repeatable prerequisites
    const preUpdateCalls = calls.length
    const updateRes = await runCli(
      [
        'tasks',
        'update',
        TASK_ID,
        '--title',
        'Atomic update',
        '--due-date',
        '2026-12-31',
        '--evidence-id',
        DOC_ID,
        '--before-id',
        'null',
        '--add-prerequisite-id',
        TASK_ID_2,
        '--add-prerequisite-id',
        TASK_ID,
        '--remove-prerequisite-id',
        TASK_ID_2,
        '--assignee-account-id',
        ACCOUNT_ID,
        '--json',
      ],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(updateRes.exitCode).toBe(0)
    const updateCalls = calls.slice(preUpdateCalls).filter((c) => c.name === 'update_task')
    expect(updateCalls).toHaveLength(1)
    expect(updateCalls[0]!.args).toMatchObject({
      task_id: TASK_ID,
      title: 'Atomic update',
      due_date: '2026-12-31',
      evidence_id: DOC_ID,
      before_id: null,
      add_prerequisite_ids: [TASK_ID_2, TASK_ID],
      remove_prerequisite_ids: [TASK_ID_2],
      assignee_kind: 'human',
      assignee_account_id: ACCOUNT_ID,
    })

    // Convenience aliases: depend / undepend / reorder
    expect(
      (
        await runCli(['tasks', 'depend', TASK_ID, '--prerequisite-id', TASK_ID_2, '--json'], {
          cwd,
          configDir,
          ...makeNonTtyStreams(),
        })
      ).exitCode,
    ).toBe(0)
    expect(
      (
        await runCli(['tasks', 'undepend', TASK_ID, '--prerequisite-id', TASK_ID_2, '--json'], {
          cwd,
          configDir,
          ...makeNonTtyStreams(),
        })
      ).exitCode,
    ).toBe(0)
    expect(
      (
        await runCli(['tasks', 'reorder', TASK_ID, '--last', '--json'], {
          cwd,
          configDir,
          ...makeNonTtyStreams(),
        })
      ).exitCode,
    ).toBe(0)
    expect(calls[calls.length - 1]).toMatchObject({
      name: 'update_task',
      args: { task_id: TASK_ID, before_id: null },
    })

    // Strict --run-id enforcement on renew / checkpoint / handoff (fails fast with missing_run_id)
    for (const argv of [
      ['tasks', 'renew', TASK_ID, '--lease-id', LEASE_ID, '--json'],
      ['tasks', 'checkpoint', TASK_ID, '--lease-id', LEASE_ID, '--message', 'hi', '--json'],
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
        '--json',
      ],
    ]) {
      const res = await runCli(argv, { cwd, configDir, env: {}, ...makeNonTtyStreams() })
      expect(res.exitCode).toBe(1)
      expect(JSON.parse(res.stderr)).toMatchObject({ error: { code: 'missing_run_id' } })
    }

    // Succeeds when SUPERSONIC_RUN_ID env var is provided
    const envRenew = await runCli(['tasks', 'renew', TASK_ID, '--lease-id', LEASE_ID, '--json'], {
      cwd,
      configDir,
      env: { SUPERSONIC_RUN_ID: RUN_ID },
      ...makeNonTtyStreams(),
    })
    expect(envRenew.exitCode).toBe(0)

    // Batch tasks create rejects mixing --input with --title
    const conflictBatch = await runCli(
      [
        'tasks',
        'create',
        '--input',
        '[{"title":"A","status":"Ready"}]',
        '--title',
        'Oops',
        '--json',
      ],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(conflictBatch.exitCode).toBe(1)
    expect(JSON.parse(conflictBatch.stderr)).toMatchObject({ error: { code: 'conflicting_flags' } })
  })

  it('preserves linked docs/tasks on events update unless explicitly replaced or cleared, and supports recurring + backlinks', async () => {
    const { cwd, configDir } = makeEnv()
    const eventUpdates: Array<Record<string, unknown>> = []
    const recurringCalls: Array<Record<string, unknown>> = []

    server.use(
      createMcpHandler((body) => {
        if (body.method !== 'tools/call') return {}
        const name = z.string().parse(body.params?.['name'])
        const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'] ?? {})
        if (name === 'list_projects') {
          return { structuredContent: { projects: [{ id: PROJECT_ID, name: 'Supersonic' }] } }
        }
        if (name === 'get_project_context') {
          return {
            structuredContent: {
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
                  title: 'Design Review',
                  starts_at: '2026-12-25T15:00:00Z',
                  ends_at: '2026-12-25T16:00:00Z',
                  document_id: DOC_ID,
                  task_ids: [TASK_ID, TASK_ID_2],
                },
              ],
              next: null,
            },
          }
        }
        if (name === 'manage_events') {
          expect(args['action']).not.toBe('list')
          if (args['action'] === 'update') {
            eventUpdates.push(args)
            return { structuredContent: { id: EVENT_ID, ...args } }
          }
          return { structuredContent: { id: EVENT_ID, ok: true } }
        }
        if (name === 'list_recurring_tasks') {
          return {
            structuredContent: {
              items: [
                { id: RECURRING_ID, title: 'Triage', cadence: 'weekly', time_of_day: '09:00' },
              ],
              next: null,
            },
          }
        }
        if (name === 'manage_recurring_tasks') {
          expect(args['action']).not.toBe('list')
          recurringCalls.push(args)
          return { structuredContent: { id: RECURRING_ID, title: args['title'] ?? 'Triage' } }
        }
        if (name === 'backlinks') {
          return {
            structuredContent: {
              items: [{ kind: 'task', id: TASK_ID, title: 'Linked task' }],
              next: null,
            },
          }
        }
        return {}
      }, MCP_ENDPOINT),
    )

    // Partial update of title preserves document_id and task_ids!
    const partialUpdate = await runCli(
      ['events', 'update', EVENT_ID, '--title', 'Design Review v2', '--json'],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(partialUpdate.exitCode).toBe(0)
    expect(eventUpdates[0]).toMatchObject({
      action: 'update',
      event_id: EVENT_ID,
      title: 'Design Review v2',
      starts_at: '2026-12-25T15:00:00Z',
      ends_at: '2026-12-25T16:00:00Z',
      document_id: DOC_ID,
      task_ids: [TASK_ID, TASK_ID_2],
    })

    // Explicit --clear-document and --clear-tasks
    const clearUpdate = await runCli(
      ['events', 'update', EVENT_ID, '--clear-document', '--clear-tasks', '--json'],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(clearUpdate.exitCode).toBe(0)
    expect(eventUpdates[1]).toMatchObject({
      document_id: null,
      task_ids: [],
    })

    // Recurring schedule create with repeatable --day-of-week
    const recCreate = await runCli(
      [
        'recurring',
        'create',
        '--title',
        'Triage',
        '--stage',
        'Ready',
        '--cadence',
        'weekly',
        '--time-of-day',
        '09:30',
        '--day-of-week',
        '1',
        '--day-of-week',
        '3',
        '--day-of-week',
        '5',
        '--interval',
        '2',
        '--due-offset-days',
        '3',
        '--evidence-id',
        DOC_ID,
        '--paused',
        'false',
        '--role',
        'developer',
        '--json',
      ],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(recCreate.exitCode).toBe(0)
    expect(recurringCalls[0]).toMatchObject({
      action: 'create',
      days_of_week: [1, 3, 5],
      interval: 2,
      due_offset_days: 3,
      evidence_id: DOC_ID,
      paused: false,
      role: 'developer',
    })

    // Backlinks
    const bl = await runCli(['backlinks', 'document', DOC_ID, '--json'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(bl.exitCode).toBe(0)
    expect(JSON.parse(bl.stdout).items).toHaveLength(1)
  })

  it('handles attachments upload (stripping Authorization on presigned PUT) and attachments read (--out download)', async () => {
    const { cwd, configDir, dir } = makeEnv()
    const srcPath = join(dir, 'shot.png')
    const outPath = join(dir, 'nested', 'downloaded.png')
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03, 0x04])
    writeFileSync(srcPath, pngBytes)

    const presignedPutUrl = 'https://r2.supersonic.test/bucket/shot.png?sig=abc'
    const presignedGetUrl = 'https://r2.supersonic.test/bucket/shot.png?get=xyz'
    let putAuthHeader: string | null = 'UNSET'
    let putContentType: string | null = null
    let putBodySize = 0
    let getAuthHeader: string | null = 'UNSET'
    const mcpCalls: Array<{ name: string; args: Record<string, unknown> }> = []

    server.use(
      createMcpHandler((body) => {
        if (body.method !== 'tools/call') return {}
        const name = z.string().parse(body.params?.['name'])
        const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'] ?? {})
        mcpCalls.push({ name, args })
        if (name === 'list_projects') {
          return { structuredContent: { projects: [{ id: PROJECT_ID, name: 'Supersonic' }] } }
        }
        if (name === 'upload_attachment' && args['mode'] === 'presign') {
          return {
            structuredContent: {
              attachment: { id: ATTACHMENT_ID, filename: args['filename'], status: 'pending' },
              upload: {
                url: presignedPutUrl,
                method: 'PUT',
                headers: {
                  'content-type': String(args['content_type']),
                  Authorization: 'SHOULD_BE_STRIPPED',
                },
                expires_at: '2026-12-25T12:00:00Z',
              },
            },
          }
        }
        if (name === 'upload_attachment' && args['mode'] === 'complete') {
          return {
            structuredContent: {
              attachment: { id: ATTACHMENT_ID, filename: 'shot.png', status: 'ready' },
              markdown: `![shot.png](/api/attachments/${ATTACHMENT_ID})`,
            },
          }
        }
        if (name === 'read_attachment') {
          return {
            structuredContent: {
              id: ATTACHMENT_ID,
              filename: 'shot.png',
              content_type: 'image/png',
              kind: 'image',
              byte_size: pngBytes.byteLength,
              status: 'ready',
              markdown_url: `/api/attachments/${ATTACHMENT_ID}`,
              download_url: presignedGetUrl,
            },
          }
        }
        return {}
      }, MCP_ENDPOINT),
      http.put(presignedPutUrl, async ({ request }) => {
        putAuthHeader = request.headers.get('authorization')
        putContentType = request.headers.get('content-type')
        const buf = await request.arrayBuffer()
        putBodySize = buf.byteLength
        return new HttpResponse(null, { status: 200 })
      }),
      http.get(presignedGetUrl, ({ request }) => {
        getAuthHeader = request.headers.get('authorization')
        return new HttpResponse(pngBytes, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        })
      }),
    )

    const uploadRes = await runCli(['attachments', 'upload', srcPath, '--json'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(uploadRes.exitCode).toBe(0)
    expect(JSON.parse(uploadRes.stdout)).toMatchObject({
      markdown: `![shot.png](/api/attachments/${ATTACHMENT_ID})`,
    })
    expect(putAuthHeader).toBeNull()
    expect(putContentType).toBe('image/png')
    expect(putBodySize).toBe(pngBytes.byteLength)
    expect(
      mcpCalls.filter((c) => c.name === 'upload_attachment').map((c) => c.args['mode']),
    ).toEqual(['presign', 'complete'])

    const readOutRes = await runCli(
      ['attachments', 'read', ATTACHMENT_ID, '--out', outPath, '--json'],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(readOutRes.exitCode).toBe(0)
    expect(getAuthHeader).toBeNull()
    expect(Buffer.compare(readFileSync(outPath), pngBytes)).toBe(0)
    expect(JSON.parse(readOutRes.stdout)).toMatchObject({
      saved_path: outPath,
      bytes_written: pngBytes.byteLength,
    })

    expect(inferMimeTypeFromFilename('report.pdf')).toBe('application/pdf')
    expect(inferMimeTypeFromFilename('notes.md')).toBe('text/markdown')
    expect(inferMimeTypeFromFilename('unknown.binxyz')).toBe('application/octet-stream')
  })

  it('forwards --display inline|attachment on attachments upload (presign & inline), omits by default, and rejects invalid values', async () => {
    const { cwd, configDir, dir } = makeEnv()
    const srcPath = join(dir, 'raw.png')
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    writeFileSync(srcPath, pngBytes)

    const presignedPutUrl = 'https://r2.supersonic.test/bucket/raw.png?sig=display'
    const uploadCalls: Array<Record<string, unknown>> = []
    let lastPresignDisplay = 'inline'

    server.use(
      createMcpHandler((body) => {
        if (body.method !== 'tools/call') return {}
        const name = z.string().parse(body.params?.['name'])
        const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'] ?? {})
        if (name === 'list_projects') {
          return { structuredContent: { projects: [{ id: PROJECT_ID, name: 'Supersonic' }] } }
        }
        if (name === 'upload_attachment') {
          uploadCalls.push(args)
          const mode = String(args['mode'])
          const display = typeof args['display'] === 'string' ? args['display'] : 'inline'
          if (mode === 'presign') {
            lastPresignDisplay = display
            return {
              structuredContent: {
                attachment: {
                  id: ATTACHMENT_ID,
                  filename: args['filename'],
                  display,
                  optimization_status: display === 'attachment' ? 'skipped' : 'pending',
                  status: 'pending',
                },
                upload: {
                  url: presignedPutUrl,
                  method: 'PUT',
                  headers: { 'content-type': String(args['content_type']) },
                  expires_at: '2027-01-01T12:00:00Z',
                },
              },
            }
          }
          const resolvedDisplay = mode === 'complete' ? lastPresignDisplay : display
          const prefix = resolvedDisplay === 'inline' ? '!' : ''
          return {
            structuredContent: {
              attachment: {
                id: ATTACHMENT_ID,
                filename: 'raw.png',
                display: resolvedDisplay,
                optimization_status: resolvedDisplay === 'attachment' ? 'skipped' : 'pending',
                status: 'ready',
              },
              markdown: `${prefix}[raw.png](/api/attachments/${ATTACHMENT_ID})`,
            },
          }
        }
        return {}
      }, MCP_ENDPOINT),
      http.put(presignedPutUrl, () => new HttpResponse(null, { status: 200 })),
    )

    // 1. Omitted --display (default presign): display key omitted, returns inline ![...]
    const defaultRes = await runCli(['attachments', 'upload', srcPath, '--json'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(defaultRes.exitCode, defaultRes.stderr).toBe(0)
    expect(JSON.parse(defaultRes.stdout)).toMatchObject({
      attachment: { display: 'inline' },
      markdown: `![raw.png](/api/attachments/${ATTACHMENT_ID})`,
    })
    expect(uploadCalls[0]).not.toHaveProperty('display')
    expect(uploadCalls[1]).toMatchObject({ mode: 'complete' })
    expect(uploadCalls[1]).not.toHaveProperty('display')

    // 2. --display attachment (presign): forwards display="attachment" on presign, returns [...]
    uploadCalls.length = 0
    const attachmentPresignRes = await runCli(
      ['attachments', 'upload', srcPath, '--display', 'attachment', '--json'],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(attachmentPresignRes.exitCode, attachmentPresignRes.stderr).toBe(0)
    expect(JSON.parse(attachmentPresignRes.stdout)).toMatchObject({
      attachment: { display: 'attachment', optimization_status: 'skipped' },
      markdown: `[raw.png](/api/attachments/${ATTACHMENT_ID})`,
    })
    expect(uploadCalls[0]).toMatchObject({ mode: 'presign', display: 'attachment' })
    expect(uploadCalls[1]).toMatchObject({ mode: 'complete' })
    expect(uploadCalls[1]).not.toHaveProperty('display')

    // 3. --display inline (presign): forwards display="inline" on presign, returns ![...]
    uploadCalls.length = 0
    const inlinePresignRes = await runCli(
      ['attachments', 'upload', srcPath, '--display', 'inline', '--json'],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(inlinePresignRes.exitCode, inlinePresignRes.stderr).toBe(0)
    expect(JSON.parse(inlinePresignRes.stdout)).toMatchObject({
      attachment: { display: 'inline' },
      markdown: `![raw.png](/api/attachments/${ATTACHMENT_ID})`,
    })
    expect(uploadCalls[0]).toMatchObject({ mode: 'presign', display: 'inline' })

    // 4. --mode inline with --display attachment and --display inline
    uploadCalls.length = 0
    const inlineModeAttachmentRes = await runCli(
      ['attachments', 'upload', srcPath, '--mode', 'inline', '--display', 'attachment', '--json'],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(inlineModeAttachmentRes.exitCode, inlineModeAttachmentRes.stderr).toBe(0)
    expect(JSON.parse(inlineModeAttachmentRes.stdout)).toMatchObject({
      attachment: { display: 'attachment' },
      markdown: `[raw.png](/api/attachments/${ATTACHMENT_ID})`,
    })
    expect(uploadCalls[0]).toMatchObject({ mode: 'inline', display: 'attachment' })

    uploadCalls.length = 0
    const inlineModeInlineRes = await runCli(
      ['attachments', 'upload', srcPath, '--mode', 'inline', '--display', 'inline', '--json'],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(inlineModeInlineRes.exitCode, inlineModeInlineRes.stderr).toBe(0)
    expect(JSON.parse(inlineModeInlineRes.stdout)).toMatchObject({
      attachment: { display: 'inline' },
      markdown: `![raw.png](/api/attachments/${ATTACHMENT_ID})`,
    })
    expect(uploadCalls[0]).toMatchObject({ mode: 'inline', display: 'inline' })

    // 5. Invalid --display value rejected locally with invalid_enum_value (zero MCP calls)
    uploadCalls.length = 0
    const invalidRes = await runCli(
      ['attachments', 'upload', srcPath, '--display', 'download', '--json'],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(invalidRes.exitCode).toBe(1)
    expect(JSON.parse(invalidRes.stderr)).toMatchObject({
      error: { code: 'invalid_enum_value' },
    })
    expect(uploadCalls).toHaveLength(0)
  })

  it('enforces --readonly via /mcp/readonly + X-MCP-Readonly header, rejects unknown flags, and surfaces rich MCP errors', async () => {
    const { cwd, configDir } = makeEnv()
    saveProjectConfig(cwd, { project_id: PROJECT_ID, board_id: BOARD_ID })

    let seenReadonlyHeader: string | null = null
    let seenUrl = ''
    const readonlyCalls: Array<{ name: string; args: Record<string, unknown> }> = []

    server.use(
      createMcpHandler((body, request) => {
        seenReadonlyHeader = request.headers.get('x-mcp-readonly')
        seenUrl = request.url
        const name = z.string().parse(body.params?.['name'])
        const args = z.record(z.string(), z.unknown()).parse(body.params?.['arguments'] ?? {})
        readonlyCalls.push({ name, args })
        if (name === 'list_projects') {
          return { structuredContent: { projects: [{ id: PROJECT_ID, name: 'Supersonic' }] } }
        }
        if (name === 'get_project_context') {
          return {
            structuredContent: {
              boards: [{ id: BOARD_ID, name: 'Engineering', key: 'ENG', archived: false }],
            },
          }
        }
        if (name === 'list_events') {
          if (args['cursor'] === 'ev-2') {
            return {
              structuredContent: {
                items: [
                  {
                    id: EVENT_ID,
                    title: 'Page 2 Event',
                    starts_at: '2026-12-29T10:00:00Z',
                    ends_at: '2026-12-29T11:00:00Z',
                  },
                ],
                next: null,
              },
            }
          }
          return {
            structuredContent: {
              items: [
                {
                  id: EVENT_ID,
                  title: 'Readonly Sync',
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
                  title: 'Readonly Triage',
                  cadence: 'weekly',
                  time_of_day: '09:00',
                },
              ],
              next: null,
            },
          }
        }
        if (name === 'archive_task' || name === 'rename_project') {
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
      }, MCP_READONLY_ENDPOINT),
    )

    // --readonly works both before and after command
    const roRes = await runCli(['--readonly', 'tasks', 'archive', TASK_ID, '--json'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(roRes.exitCode).toBe(1)
    expect(seenUrl).toBe(MCP_READONLY_ENDPOINT)
    expect(seenReadonlyHeader).toBe('true')
    expect(JSON.parse(roRes.stderr)).toMatchObject({
      error: {
        code: 'readonly_mode',
        message: 'This MCP connection is read-only; write and destructive tools are disabled.',
      },
    })

    // projects rename is rejected cleanly under --readonly
    const roRenameRes = await runCli(
      ['projects', 'rename', '--name', 'Cannot Rename', '--readonly', '--json'],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(roRenameRes.exitCode).toBe(1)
    expect(JSON.parse(roRenameRes.stderr)).toMatchObject({
      error: { code: 'readonly_mode' },
    })

    // events list & recurring list work natively under --readonly via list_events / list_recurring_tasks
    const roEventsRes = await runCli(['events', 'list', '--readonly', '--json'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(roEventsRes.exitCode).toBe(0)
    expect(JSON.parse(roEventsRes.stdout)).toMatchObject({
      project_id: PROJECT_ID,
      items: [{ id: EVENT_ID, title: 'Readonly Sync' }],
      next: null,
    })

    const roEventsCursorRes = await runCli(
      ['events', 'list', '--cursor', 'ev-2', '--readonly', '--json'],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(roEventsCursorRes.exitCode).toBe(0)
    expect(JSON.parse(roEventsCursorRes.stdout)).toMatchObject({
      items: [{ id: EVENT_ID, title: 'Page 2 Event' }],
    })

    const roRecurringRes = await runCli(['recurring', 'list', '--readonly', '--json'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(roRecurringRes.exitCode).toBe(0)
    expect(JSON.parse(roRecurringRes.stdout)).toMatchObject({
      project_id: PROJECT_ID,
      board_id: BOARD_ID,
      items: [{ id: RECURRING_ID, title: 'Readonly Triage' }],
      next: null,
    })
    expect(readonlyCalls.some((c) => c.name === 'list_events')).toBe(true)
    expect(readonlyCalls.some((c) => c.name === 'list_recurring_tasks')).toBe(true)
    expect(readonlyCalls.some((c) => c.name === 'rename_project')).toBe(true)

    // Unknown flag rejection produces structured unknown_flag JSON error
    const typoRes = await runCli(['tasks', 'list', '--stages', 'Ready', '--json'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(typoRes.exitCode).toBe(1)
    expect(JSON.parse(typoRes.stderr)).toMatchObject({
      error: { code: 'unknown_flag' },
    })

    // Subcommand --help returns 0 with generated usage
    const subHelp = await runCli(['tasks', 'update', '--help'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(subHelp.exitCode).toBe(0)
    expect(subHelp.stdout).toContain('supersonic tasks update <task-id>')
    expect(subHelp.stdout).toContain('--add-prerequisite-id')
    expect(subHelp.stdout).toContain('--readonly')
  })

  it('supports docs archive with --confirm subtree auto-collection and move omitting root parent_id', async () => {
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
        if (name === 'list_pages') {
          return {
            structuredContent: {
              items: [
                { id: DOC_ID, title: 'Parent', parent_id: null, position: 0 },
                { id: DOC_ID_2, title: 'Child', parent_id: DOC_ID, position: 0 },
              ],
              next: null,
            },
          }
        }
        if (name === 'update_page') {
          return { structuredContent: { id: args['document_id'], ok: true } }
        }
        return {}
      }, MCP_ENDPOINT),
    )

    const archRes = await runCli(['docs', 'update', DOC_ID, '--archive', '--confirm', '--json'], {
      cwd,
      configDir,
      ...makeNonTtyStreams(),
    })
    expect(archRes.exitCode).toBe(0)
    expect(
      calls.find((c) => c.name === 'update_page' && c.args['action'] === 'archive')?.args,
    ).toMatchObject({
      action: 'archive',
      document_id: DOC_ID,
      confirmed: [DOC_ID, DOC_ID_2],
    })

    const moveRes = await runCli(
      [
        'docs',
        'update',
        DOC_ID_2,
        '--parent-id',
        'root',
        '--base-location',
        `${DOC_ID}:0`,
        '--json',
      ],
      { cwd, configDir, ...makeNonTtyStreams() },
    )
    expect(moveRes.exitCode).toBe(0)
    const moveCall = calls.find((c) => c.name === 'update_page' && c.args['action'] === 'move')
    expect(moveCall?.args).toEqual({
      action: 'move',
      project_id: PROJECT_ID,
      document_id: DOC_ID_2,
      base_location: `${DOC_ID}:0`,
    })
  })
})
