import { HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { RestApiError, SupersonicRestClient, serverUrlFromEndpoint } from './rest-client'
import { createRestHandlers, createTestServer } from './testing/msw'

const SERVER_URL = 'https://rest-client.supersonic.test'
const server = createTestServer()

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' })
})

afterEach(() => {
  server.resetHandlers()
})

afterAll(() => {
  server.close()
})

const BOARD = {
  id: 'board-1',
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

describe('serverUrlFromEndpoint', () => {
  it('strips /mcp and /mcp/readonly suffixes cleanly', () => {
    expect(serverUrlFromEndpoint('https://gosupersonic.sh/mcp')).toBe('https://gosupersonic.sh')
    expect(serverUrlFromEndpoint('https://gosupersonic.sh/mcp/readonly')).toBe(
      'https://gosupersonic.sh',
    )
    expect(serverUrlFromEndpoint('https://gosupersonic.sh/')).toBe('https://gosupersonic.sh')
  })
})

describe('SupersonicRestClient (MSW)', () => {
  it('handles projects, boards, and board metadata with Bearer auth', async () => {
    const authHeaders: string[] = []
    server.use(
      ...createRestHandlers(
        {
          listProjects: (req) => {
            authHeaders.push(req.headers.get('authorization') ?? '')
            return { projects: [{ id: 'proj-1', name: 'Supersonic' }] }
          },
          listBoards: () => ({
            boards: [{ id: 'board-1', name: 'Engineering', key: 'ENG' }],
            archived_boards: [{ id: 'board-2', name: 'Old', key: 'OLD', archived: true }],
          }),
          openBoard: () => ({
            ...BOARD,
            role_guidance: { developer: 'Open a PR and hand off to reviewer.' },
          }),
        },
        SERVER_URL,
      ),
    )

    const client = new SupersonicRestClient({ serverUrl: `${SERVER_URL}/mcp`, token: 'tok-123' })
    const projects = await client.listProjects()
    expect(projects).toEqual([{ id: 'proj-1', name: 'Supersonic' }])
    expect(authHeaders).toEqual(['Bearer tok-123'])

    const boardOpts = await client.listBoardOptions('proj-1')
    expect(boardOpts.boards).toHaveLength(1)
    expect(boardOpts.archivedBoards).toHaveLength(1)
    expect(await client.listBoards('proj-1')).toHaveLength(1)

    const meta = await client.openBoard('proj-1', 'board-1')
    expect(meta.role_guidance?.['developer']).toContain('Open a PR')
  })

  it('paginates tasks and passes filters, and executes full task CRUD + lease lifecycle', async () => {
    const capturedQueries: string[] = []
    const capturedBodies: Record<string, unknown>[] = []

    server.use(
      ...createRestHandlers(
        {
          listTasks: (_projectId, url) => {
            capturedQueries.push(url.search)
            const cursor = url.searchParams.get('cursor')
            if (!cursor) {
              return {
                board: BOARD,
                items: [
                  { id: 't-1', key: 'ENG-1', title: 'First', status: 'Ready', role: 'developer' },
                ],
                next: 'page-2',
              }
            }
            return {
              board: BOARD,
              items: [
                { id: 't-2', key: 'ENG-2', title: 'Second', status: 'Ready', role: 'developer' },
              ],
              next: null,
            }
          },
          readTask: (_projectId, taskId) => ({
            task: { id: taskId, key: 'ENG-1', title: 'First', status: 'Ready', role: 'developer' },
            board: BOARD,
            cursor: 42,
          }),
          createTask: (_projectId, body) => {
            capturedBodies.push(body)
            return {
              task: { id: 't-3', key: 'ENG-3', title: String(body['title']), status: 'Backlog' },
            }
          },
          editTask: (_projectId, taskId, body) => {
            capturedBodies.push({ taskId, ...body })
            return {
              task: { id: taskId, key: 'ENG-3', title: String(body['title']), status: 'Ready' },
            }
          },
          setTaskDeadline: (_projectId, taskId, body) => {
            capturedBodies.push({ taskId, ...body })
            return { task_id: taskId, due_date: body['due_date'] }
          },
          claimTask: (_projectId, taskId, body) => ({
            outcome: 'claimed',
            lease_id: 'lease-1',
            run_id: String(body['run_id']),
            task: { id: taskId, key: 'ENG-1', title: 'First', status: 'In progress' },
          }),
          claimNext: (_projectId, body) => ({
            outcome: 'claimed',
            lease_id: 'lease-2',
            run_id: String(body['run_id']),
            task: { id: 't-2', key: 'ENG-2', title: 'Second', status: 'In progress' },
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

    const client = new SupersonicRestClient({ serverUrl: SERVER_URL, token: 'tok-123' })
    const snapshot = await client.listTasks('proj-1', 'board-1', {
      stage: 'Ready',
      role: 'developer',
      claimableOnly: true,
    })
    expect(snapshot.tasks.map((t) => t.key)).toEqual(['ENG-1', 'ENG-2'])
    expect(capturedQueries[0]).toContain('stage=Ready')
    expect(capturedQueries[0]).toContain('role=developer')
    expect(capturedQueries[0]).toContain('claimable_only=true')

    const detail = await client.readTask('proj-1', 'board-1', 't-1')
    expect(detail.cursor).toBe(42)

    const created = await client.createTask('proj-1', { board_id: 'board-1', title: 'Third' })
    expect(created.task?.key).toBe('ENG-3')

    const edited = await client.editTask('proj-1', 't-3', {
      board_id: 'board-1',
      title: 'Third v2',
    })
    expect(edited.task?.title).toBe('Third v2')

    await client.setTaskDeadline('proj-1', 't-3', { board_id: 'board-1', due_date: '2026-12-31' })
    const claimed = await client.claimTask('proj-1', 'board-1', 't-1', 'run-1')
    expect(claimed.lease_id).toBe('lease-1')

    const claimedNext = await client.claimNext('proj-1', 'board-1', 'developer', 'run-1')
    expect(claimedNext.lease_id).toBe('lease-2')

    expect(
      (
        await client.renewLease('proj-1', 't-1', {
          board_id: 'board-1',
          lease_id: 'lease-1',
          run_id: 'run-1',
        })
      ).outcome,
    ).toBe('renewed')
    expect(
      (
        await client.checkpointTask('proj-1', 't-1', {
          board_id: 'board-1',
          lease_id: 'lease-1',
          run_id: 'run-1',
          checkpoint: 'Tests passing',
        })
      ).outcome,
    ).toBe('checkpointed')
    expect(
      (
        await client.handoffTask('proj-1', 't-1', {
          board_id: 'board-1',
          lease_id: 'lease-1',
          run_id: 'run-1',
          status: 'In review',
          role: 'reviewer',
          checkpoint: 'Ready for review',
        })
      ).outcome,
    ).toBe('handed_off')
    expect((await client.archiveTask('proj-1', 't-3', { board_id: 'board-1' })).archived).toBe(true)
  })

  it('handles documents, passages, pages, search, events, and structured RestApiError', async () => {
    const capturedArchiveBodies: Record<string, unknown>[] = []
    server.use(
      ...createRestHandlers(
        {
          listPages: () => ({
            items: [{ id: 'doc-1', title: 'Spec', parent_id: null, position: 0 }],
            next: null,
          }),
          createPage: (_projectId, body) => ({
            id: 'doc-2',
            title: String(body['title']),
            parent_id: null,
            position: 1,
          }),
          renamePage: (_projectId, pageId, body) => ({
            id: pageId,
            title: String(body['title']),
            parent_id: null,
            position: 1,
          }),
          movePage: (_projectId, pageId) => ({
            id: pageId,
            title: 'Renamed',
            parent_id: 'doc-1',
            position: 0,
          }),
          archivePage: (_projectId, pageId, body) => {
            capturedArchiveBodies.push(body)
            return { id: pageId }
          },
          restorePage: (_projectId, pageId) => ({ id: pageId }),
          readDocument: (_projectId, docId) => ({
            id: docId,
            title: 'Spec',
            revision: 3,
            markdown: '# Spec\nLine 2\nLine 3',
          }),
          readDocumentPassage: (_projectId, docId, url) => ({
            id: docId,
            revision: 3,
            first: Number(url.searchParams.get('first')),
            last: Number(url.searchParams.get('last')),
            lines: ['# Spec', 'Line 2'],
          }),
          patchDocumentPassage: (_projectId, docId, body) => ({
            id: docId,
            title: 'Spec',
            revision: Number(body['base_revision']) + 1,
            markdown: String(body['replacement']),
          }),
          searchLinks: () => ({
            items: [{ kind: 'document', id: 'doc-1', title: 'Spec', path: '/documents/doc-1' }],
            next: null,
          }),
          listEvents: () => ({
            items: [
              {
                id: 'evt-1',
                title: 'Release',
                starts_at: '2026-12-22T10:00:00Z',
                ends_at: '2026-12-22T11:00:00Z',
                document_id: null,
                task_ids: [],
              },
            ],
            next: null,
          }),
          listProjects: () => HttpResponse.json({ error: 'unauthorized' }, { status: 401 }),
        },
        SERVER_URL,
      ),
    )

    const client = new SupersonicRestClient({ serverUrl: SERVER_URL, token: 'tok-123' })
    expect(await client.listPages('proj-1')).toHaveLength(1)
    expect((await client.createPage('proj-1', { title: 'Notes' })).id).toBe('doc-2')
    expect(
      (await client.renamePage('proj-1', 'doc-2', { base_title: 'Notes', title: 'Renamed' })).title,
    ).toBe('Renamed')
    expect(
      (await client.movePage('proj-1', 'doc-2', { base_location: 'root:1', parent_id: 'doc-1' }))
        .parent_id,
    ).toBe('doc-1')
    expect(
      (await client.archivePage('proj-1', 'doc-2', { confirmed: ['doc-2', 'doc-2-child'] })).id,
    ).toBe('doc-2')
    expect(capturedArchiveBodies).toEqual([{ confirmed: ['doc-2', 'doc-2-child'] }])
    expect((await client.restorePage('proj-1', 'doc-2')).id).toBe('doc-2')
    expect((await client.readDocument('proj-1', 'doc-1')).revision).toBe(3)
    expect((await client.readDocumentPassage('proj-1', 'doc-1', 1, 2)).lines).toEqual([
      '# Spec',
      'Line 2',
    ])
    expect(
      (
        await client.patchDocumentPassage('proj-1', 'doc-1', {
          base_revision: 3,
          first: 1,
          last: 1,
          replacement: '# Updated',
        })
      ).revision,
    ).toBe(4)
    expect(await client.searchLinks('proj-1', 'Spec', 'document')).toHaveLength(1)
    expect(await client.listEvents('proj-1')).toHaveLength(1)

    await expect(client.listProjects()).rejects.toThrow(RestApiError)
  })
})
