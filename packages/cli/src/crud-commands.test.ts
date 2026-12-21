import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { PROJECT_CONFIG_FILENAME, saveCredential } from '@supersonic/core'
import { createRestHandlers, createTestServer } from '@supersonic/core/testing/msw'
import { runCli } from './cli'

const SERVER_URL = 'https://crud.supersonic.test'
const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const PROJECT_ID_2 = '22222222-2222-4222-8222-222222222222'
const BOARD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const BOARD_ID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const BOARD = {
  id: BOARD_ID,
  name: 'Engineering',
  key: 'ENG',
  roles: ['developer', 'reviewer'],
  stage_order: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'],
  statuses: {
    Backlog: { kind: 'waiting', role: null },
    Ready: { kind: 'claimable', role: null },
    'In progress': { kind: 'working', role: null },
    'In review': { kind: 'claimable', role: null },
    Done: { kind: 'completed', role: null },
  },
}

const server = createTestServer()
const tempDirs: string[] = []

function makeEnv(): { cwd: string; configDir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-crud-test-'))
  tempDirs.push(dir)
  const cwd = join(dir, 'repo')
  const configDir = join(dir, 'config')
  saveCredential(
    {
      kind: 'api_key',
      access_token: 'ss_key_test',
      token_type: 'Bearer',
      server_url: SERVER_URL,
      mcp_endpoint: `${SERVER_URL}/mcp`,
      created_at: new Date().toISOString(),
    },
    configDir,
  )
  return { cwd, configDir }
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

describe('scriptable --json CLI CRUD commands (MSW)', () => {
  it('supports projects list and boards list|open with --json', async () => {
    const { cwd, configDir } = makeEnv()
    const { stdin, stdout } = makeNonTtyStreams()

    server.use(
      ...createRestHandlers(
        {
          listProjects: () => ({
            projects: [{ id: PROJECT_ID, name: 'Supersonic' }],
          }),
          listBoards: () => ({
            boards: [{ id: BOARD_ID, name: 'Engineering', key: 'ENG' }],
            archived_boards: [{ id: BOARD_ID_2, name: 'Legacy', key: 'LEG', archived: true }],
          }),
          openBoard: () => ({
            ...BOARD,
            role_guidance: { developer: 'Ship clean PRs.' },
          }),
        },
        SERVER_URL,
      ),
    )

    const projRes = await runCli(['projects', 'list', '--json'], { cwd, configDir, stdin, stdout })
    expect(projRes.exitCode).toBe(0)
    expect(JSON.parse(projRes.stdout)).toMatchObject({
      server_url: SERVER_URL,
      projects: [{ id: PROJECT_ID, name: 'Supersonic' }],
    })

    const boardsRes = await runCli(['boards', 'list', '--include-archived', '--json'], {
      cwd,
      configDir,
      stdin,
      stdout,
    })
    expect(boardsRes.exitCode).toBe(0)
    expect(JSON.parse(boardsRes.stdout)).toMatchObject({
      project_id: PROJECT_ID,
      boards: [{ id: BOARD_ID, key: 'ENG' }],
      archived_boards: [{ id: BOARD_ID_2, key: 'LEG' }],
    })

    const openRes = await runCli(['boards', 'open', BOARD_ID, '--json'], {
      cwd,
      configDir,
      stdin,
      stdout,
    })
    expect(openRes.exitCode).toBe(0)
    expect(JSON.parse(openRes.stdout)).toMatchObject({
      project_id: PROJECT_ID,
      board: { id: BOARD_ID, role_guidance: { developer: 'Ship clean PRs.' } },
    })
  })

  it('supports full tasks CRUD + lease lifecycle + filters and cursor pagination', async () => {
    const { cwd, configDir } = makeEnv()
    const { stdin, stdout } = makeNonTtyStreams()
    const seenListUrls: string[] = []

    server.use(
      ...createRestHandlers(
        {
          listProjects: () => ({ projects: [{ id: PROJECT_ID, name: 'Supersonic' }] }),
          listBoards: () => ({ boards: [{ id: BOARD_ID, name: 'Engineering', key: 'ENG' }] }),
          listTasks: (_projectId, url) => {
            seenListUrls.push(url.search)
            if (url.searchParams.get('cursor') === 'c-2') {
              return {
                board: BOARD,
                items: [
                  {
                    id: 't-2',
                    key: 'ENG-2',
                    title: 'Human task',
                    status: 'In review',
                    assignee_kind: 'human',
                    assignee_handle: 'alice',
                  },
                ],
                next: null,
              }
            }
            return {
              board: BOARD,
              items: [
                {
                  id: 't-1',
                  key: 'ENG-1',
                  title: 'Dev task',
                  status: 'Ready',
                  role: 'developer',
                  assignee_kind: 'role',
                },
                {
                  id: 't-2',
                  key: 'ENG-2',
                  title: 'Human task',
                  status: 'Ready',
                  assignee_kind: 'human',
                  assignee_handle: 'alice',
                },
              ],
              next: null,
            }
          },
          readTask: (_projectId, taskId) => ({
            task: { id: taskId, key: 'ENG-1', title: 'Dev task', status: 'Ready' },
            board: BOARD,
            cursor: 10,
          }),
          createTask: (_projectId, body) => ({
            task: { id: 't-3', key: 'ENG-3', title: String(body['title']), status: 'Ready' },
          }),
          editTask: (_projectId, taskId, body) => ({
            task: { id: taskId, key: 'ENG-3', title: String(body['title']), status: 'Ready' },
          }),
          setTaskDeadline: (_projectId, taskId, body) => ({
            task_id: taskId,
            due_date: body['due_date'],
          }),
          claimTask: (_projectId, taskId, body) => ({
            outcome: 'claimed',
            lease_id: 'lease-1',
            run_id: String(body['run_id']),
            task: { id: taskId, key: 'ENG-1', title: 'Dev task', status: 'In progress' },
          }),
          renewLease: (_projectId, taskId) => ({ task_id: taskId, outcome: 'renewed' }),
          checkpointTask: (_projectId, taskId) => ({ task_id: taskId, outcome: 'checkpointed' }),
          handoffTask: (_projectId, taskId, body) => ({
            task_id: taskId,
            outcome: 'handed_off',
            status: body['status'],
          }),
          archiveTask: (_projectId, taskId) => ({ task_id: taskId, archived: true }),
        },
        SERVER_URL,
      ),
    )

    // Filter by --stage, --role, --assignee @alice
    const listFiltered = await runCli(
      ['tasks', 'list', '--stage', 'Ready', '--assignee', '@alice', '--json'],
      { cwd, configDir, stdin, stdout },
    )
    expect(listFiltered.exitCode).toBe(0)
    expect(JSON.parse(listFiltered.stdout)).toMatchObject({
      items: [{ key: 'ENG-2' }],
    })
    expect(seenListUrls[0]).toContain('stage=Ready')
    expect(seenListUrls[0]).toContain('assignee_kind=human')

    // Explicit cursor page
    const paged = await runCli(['tasks', 'list', '--cursor', 'c-2', '--json'], {
      cwd,
      configDir,
      stdin,
      stdout,
    })
    expect(paged.exitCode).toBe(0)
    expect(JSON.parse(paged.stdout)).toMatchObject({ items: [{ key: 'ENG-2' }], next: null })

    // read, create, update, claim, renew, checkpoint, handoff, archive
    expect(
      (await runCli(['tasks', 'read', 't-1', '--json'], { cwd, configDir, stdin, stdout }))
        .exitCode,
    ).toBe(0)

    const created = await runCli(
      [
        'tasks',
        'create',
        '--title',
        'New task',
        '--stage',
        'Ready',
        '--role',
        'developer',
        '--json',
      ],
      { cwd, configDir, stdin, stdout },
    )
    expect(created.exitCode).toBe(0)
    expect(JSON.parse(created.stdout)).toMatchObject({ task: { key: 'ENG-3' } })

    const updated = await runCli(
      ['tasks', 'update', 't-3', '--title', 'Renamed', '--due-date', '2026-12-31', '--json'],
      { cwd, configDir, stdin, stdout },
    )
    expect(updated.exitCode).toBe(0)
    expect(JSON.parse(updated.stdout)).toMatchObject({ task_id: 't-3', due_date: '2026-12-31' })

    const claimed = await runCli(['tasks', 'claim', 't-1', '--run-id', 'run-abc', '--json'], {
      cwd,
      configDir,
      stdin,
      stdout,
    })
    expect(claimed.exitCode).toBe(0)
    expect(JSON.parse(claimed.stdout)).toMatchObject({ lease_id: 'lease-1', run_id: 'run-abc' })

    expect(
      (
        await runCli(
          ['tasks', 'renew', 't-1', '--lease-id', 'lease-1', '--run-id', 'run-abc', '--json'],
          { cwd, configDir, stdin, stdout },
        )
      ).exitCode,
    ).toBe(0)

    expect(
      (
        await runCli(
          [
            'tasks',
            'checkpoint',
            't-1',
            '--lease-id',
            'lease-1',
            '--run-id',
            'run-abc',
            '--message',
            'Verified tests',
            '--json',
          ],
          { cwd, configDir, stdin, stdout },
        )
      ).exitCode,
    ).toBe(0)

    const handedOff = await runCli(
      [
        'tasks',
        'handoff',
        't-1',
        '--lease-id',
        'lease-1',
        '--run-id',
        'run-abc',
        '--stage',
        'In review',
        '--role',
        'reviewer',
        '--message',
        'PR ready',
        '--json',
      ],
      { cwd, configDir, stdin, stdout },
    )
    expect(handedOff.exitCode).toBe(0)
    expect(JSON.parse(handedOff.stdout)).toMatchObject({
      outcome: 'handed_off',
      status: 'In review',
    })

    const archived = await runCli(['tasks', 'archive', 't-3', '--json'], {
      cwd,
      configDir,
      stdin,
      stdout,
    })
    expect(archived.exitCode).toBe(0)
    expect(JSON.parse(archived.stdout)).toMatchObject({ archived: true })
  })

  it('supports docs list|read|create|patch|update (including --first/--last) and search', async () => {
    const { cwd, configDir } = makeEnv()
    const { stdin, stdout } = makeNonTtyStreams()
    const capturedArchiveBodies: Record<string, unknown>[] = []

    server.use(
      ...createRestHandlers(
        {
          listProjects: () => ({ projects: [{ id: PROJECT_ID, name: 'Supersonic' }] }),
          listPages: () => ({
            items: [
              { id: 'doc-1', title: 'Architecture', parent_id: null, position: 0 },
              { id: 'doc-2', title: 'Handbook', parent_id: null, position: 1 },
              { id: 'doc-2-child', title: 'Child', parent_id: 'doc-2', position: 0 },
              {
                id: 'doc-2-grandchild',
                title: 'Grandchild',
                parent_id: 'doc-2-child',
                position: 0,
              },
              {
                id: 'doc-2-archived',
                title: 'Already Archived',
                parent_id: 'doc-2',
                position: 1,
                archive_root_id: 'doc-2-archived',
              },
            ],
            next: null,
          }),
          readDocument: () => ({
            id: 'doc-1',
            title: 'Architecture',
            revision: 5,
            markdown: '# Architecture\nLine 2\nLine 3',
          }),
          readDocumentPassage: (_projectId, docId, url) => ({
            id: docId,
            revision: 5,
            first: Number(url.searchParams.get('first')),
            last: Number(url.searchParams.get('last')),
            lines: ['Line 2', 'Line 3'],
          }),
          createPage: (_projectId, body) => ({
            id: 'doc-2',
            title: String(body['title']),
            parent_id: null,
            position: 1,
          }),
          patchDocumentPassage: (_projectId, docId, body) => ({
            id: docId,
            title: 'Architecture',
            revision: Number(body['base_revision']) + 1,
            markdown: String(body['replacement']),
          }),
          renamePage: (_projectId, pageId, body) => ({
            id: pageId,
            title: String(body['title']),
            parent_id: null,
            position: 1,
          }),
          archivePage: (_projectId, pageId, body) => {
            capturedArchiveBodies.push(body)
            return { id: pageId }
          },
          restorePage: (_projectId, pageId) => ({ id: pageId }),
          searchLinks: (_projectId, url) => ({
            items: [
              {
                kind: 'document',
                id: 'doc-1',
                title: `Match for ${url.searchParams.get('q') ?? ''}`,
                path: '/documents/doc-1',
              },
            ],
            next: null,
          }),
        },
        SERVER_URL,
      ),
    )

    expect(
      JSON.parse(
        (await runCli(['docs', 'list', '--json'], { cwd, configDir, stdin, stdout })).stdout,
      ),
    ).toMatchObject({
      items: [
        { id: 'doc-1' },
        { id: 'doc-2' },
        { id: 'doc-2-child' },
        { id: 'doc-2-grandchild' },
        { id: 'doc-2-archived' },
      ],
    })

    expect(
      JSON.parse(
        (await runCli(['docs', 'read', 'doc-1', '--json'], { cwd, configDir, stdin, stdout }))
          .stdout,
      ),
    ).toMatchObject({ id: 'doc-1', revision: 5 })

    expect(
      JSON.parse(
        (
          await runCli(['docs', 'read', 'doc-1', '--first', '2', '--last', '3', '--json'], {
            cwd,
            configDir,
            stdin,
            stdout,
          })
        ).stdout,
      ),
    ).toMatchObject({ id: 'doc-1', first: 2, last: 3, lines: ['Line 2', 'Line 3'] })

    expect(
      JSON.parse(
        (
          await runCli(['docs', 'create', '--title', 'Guide', '--json'], {
            cwd,
            configDir,
            stdin,
            stdout,
          })
        ).stdout,
      ),
    ).toMatchObject({ id: 'doc-2', title: 'Guide' })

    expect(
      JSON.parse(
        (
          await runCli(
            [
              'docs',
              'patch',
              'doc-1',
              '--base-revision',
              '5',
              '--first',
              '2',
              '--last',
              '3',
              '--replacement',
              'Updated lines',
              '--json',
            ],
            { cwd, configDir, stdin, stdout },
          )
        ).stdout,
      ),
    ).toMatchObject({ id: 'doc-1', revision: 6 })

    expect(
      JSON.parse(
        (
          await runCli(
            ['docs', 'update', 'doc-2', '--base-title', 'Guide', '--title', 'Handbook', '--json'],
            { cwd, configDir, stdin, stdout },
          )
        ).stdout,
      ),
    ).toMatchObject({ id: 'doc-2', title: 'Handbook' })

    expect(
      (
        await runCli(['docs', 'update', 'doc-2', '--archive', '--confirm', '--json'], {
          cwd,
          configDir,
          stdin,
          stdout,
        })
      ).exitCode,
    ).toBe(0)
    expect(capturedArchiveBodies).toEqual([
      { confirmed: ['doc-2', 'doc-2-child', 'doc-2-grandchild'] },
    ])

    expect(
      (
        await runCli(['docs', 'update', 'doc-2', '--restore', '--json'], {
          cwd,
          configDir,
          stdin,
          stdout,
        })
      ).exitCode,
    ).toBe(0)

    expect(
      JSON.parse(
        (
          await runCli(['search', 'Architecture', '--kind', 'document', '--json'], {
            cwd,
            configDir,
            stdin,
            stdout,
          })
        ).stdout,
      ),
    ).toMatchObject({ query: 'Architecture', items: [{ id: 'doc-1' }] })
  })

  it('emits structured JSON errors on non-TTY ambiguous project/board and REST 409 conflicts', async () => {
    const { cwd, configDir } = makeEnv()
    const { stdin, stdout } = makeNonTtyStreams()

    server.use(
      ...createRestHandlers(
        {
          listProjects: () => ({
            projects: [
              { id: PROJECT_ID, name: 'One' },
              { id: PROJECT_ID_2, name: 'Two' },
            ],
          }),
          listBoards: () => ({
            boards: [{ id: BOARD_ID, name: 'Engineering', key: 'ENG' }],
          }),
          claimTask: () => HttpResponse.json({ error: 'task_locked' }, { status: 409 }),
        },
        SERVER_URL,
      ),
    )

    // Ambiguous project in non-TTY --json -> structured error, empty stdout
    const ambiguous = await runCli(['tasks', 'list', '--json'], { cwd, configDir, stdin, stdout })
    expect(ambiguous.exitCode).toBe(1)
    expect(ambiguous.stdout).toBe('')
    expect(JSON.parse(ambiguous.stderr)).toMatchObject({
      error: {
        code: 'cli_error',
        message: expect.stringContaining('Multiple active Supersonic projects'),
      },
    })

    // Pin .supersonic.json and verify REST 409 structured JSON error
    writeFileSync(
      join(cwd, '..', PROJECT_CONFIG_FILENAME),
      JSON.stringify({ project_id: PROJECT_ID, board_id: BOARD_ID }),
      'utf8',
    )
    const conflict = await runCli(
      ['tasks', 'claim', 't-locked', '--project', PROJECT_ID, '--board', BOARD_ID, '--json'],
      { cwd, configDir, stdin, stdout },
    )
    expect(conflict.exitCode).toBe(1)
    expect(conflict.stdout).toBe('')
    expect(JSON.parse(conflict.stderr)).toMatchObject({
      error: { code: 'task_locked', status: 409 },
    })
  })

  it('routes --assignee human to Any human and rejects invalid --assignee-kind across create, update, and handoff', async () => {
    const { cwd, configDir } = makeEnv()
    const { stdin, stdout } = makeNonTtyStreams()
    const createBodies: Record<string, unknown>[] = []
    const editBodies: Record<string, unknown>[] = []
    const handoffBodies: Record<string, unknown>[] = []

    server.use(
      ...createRestHandlers(
        {
          listProjects: () => ({ projects: [{ id: PROJECT_ID, name: 'Supersonic' }] }),
          listBoards: () => ({ boards: [{ id: BOARD_ID, name: 'Engineering', key: 'ENG' }] }),
          createTask: (_projectId, body) => {
            createBodies.push(body)
            return {
              task: { id: 't-10', key: 'ENG-10', title: String(body['title']), status: 'Ready' },
            }
          },
          editTask: (_projectId, taskId, body) => {
            editBodies.push(body)
            return { task: { id: taskId, key: 'ENG-10', title: 'Updated', status: 'Ready' } }
          },
          handoffTask: (_projectId, taskId, body) => {
            handoffBodies.push(body)
            return { task_id: taskId, outcome: 'handed_off', status: body['status'] }
          },
        },
        SERVER_URL,
      ),
    )

    // --assignee human -> assignee_kind: 'human', no assignee_handle
    expect(
      (
        await runCli(
          ['tasks', 'create', '--title', 'Human approval', '--assignee', 'human', '--json'],
          {
            cwd,
            configDir,
            stdin,
            stdout,
          },
        )
      ).exitCode,
    ).toBe(0)
    expect(createBodies[0]).toMatchObject({ assignee_kind: 'human' })
    expect(createBodies[0]).not.toHaveProperty('assignee_handle')

    expect(
      (
        await runCli(['tasks', 'update', 't-10', '--assignee', 'human', '--json'], {
          cwd,
          configDir,
          stdin,
          stdout,
        })
      ).exitCode,
    ).toBe(0)
    expect(editBodies[0]).toMatchObject({ assignee_kind: 'human' })
    expect(editBodies[0]).not.toHaveProperty('assignee_handle')

    expect(
      (
        await runCli(
          [
            'tasks',
            'handoff',
            't-10',
            '--lease-id',
            'lease-1',
            '--run-id',
            'run-1',
            '--stage',
            'Approval',
            '--assignee',
            'human',
            '--message',
            'Needs human review',
            '--json',
          ],
          { cwd, configDir, stdin, stdout },
        )
      ).exitCode,
    ).toBe(0)
    expect(handoffBodies[0]).toMatchObject({ assignee_kind: 'human' })
    expect(handoffBodies[0]).not.toHaveProperty('assignee_handle')

    // --assignee @alice strips @ and sets assignee_kind: 'human'
    expect(
      (
        await runCli(['tasks', 'update', 't-10', '--assignee', '@alice', '--json'], {
          cwd,
          configDir,
          stdin,
          stdout,
        })
      ).exitCode,
    ).toBe(0)
    expect(editBodies[1]).toMatchObject({ assignee_kind: 'human', assignee_handle: 'alice' })

    // Invalid --assignee-kind throws invalid_assignee_kind on create, update, handoff
    for (const args of [
      ['tasks', 'create', '--title', 'Bad', '--assignee-kind', 'bot', '--json'],
      ['tasks', 'update', 't-10', '--assignee-kind', 'bot', '--json'],
      [
        'tasks',
        'handoff',
        't-10',
        '--lease-id',
        'lease-1',
        '--stage',
        'Ready',
        '--assignee-kind',
        'bot',
        '--json',
      ],
    ]) {
      const res = await runCli(args, { cwd, configDir, stdin, stdout })
      expect(res.exitCode).toBe(1)
      expect(JSON.parse(res.stderr)).toMatchObject({
        error: { code: 'invalid_assignee_kind' },
      })
    }
  })
})
