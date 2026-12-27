import { describe, expect, it } from 'vitest'
import {
  TuiBoardSnapshotJsonSchema,
  TuiCalendarSnapshotJsonSchema,
  TuiDocsSnapshotJsonSchema,
  buildTuiBoardSnapshotJson,
  buildTuiCalendarSnapshotJson,
  buildTuiDocsSnapshotJson,
} from './cli-tui-snapshots'

const SERVER_URL = 'https://snapshots.supersonic.test'
const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const BOARD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TASK_ID = '33333333-3333-4333-8333-333333333333'
const DOC_ID = '55555555-5555-4555-8555-555555555555'
const EVENT_ID = '77777777-7777-4777-8777-777777777777'

describe('cli-tui-snapshots builders', () => {
  it('builds schema-valid board, docs, and calendar JSON snapshots', () => {
    const boardSnapshot = {
      board: {
        id: BOARD_ID,
        name: 'Engineering',
        key: 'ENG',
        roles: ['developer'],
        stage_order: ['Ready', 'Waiting for human'],
        statuses: {
          Ready: { kind: 'claimable' as const, role: 'developer' },
          'Waiting for human': { kind: 'human' as const, role: null },
        },
      },
      tasks: [
        {
          id: TASK_ID,
          key: 'ENG-1',
          number: 1,
          title: 'Approve deploy',
          status: 'Waiting for human',
          position: 1,
          role: null,
          assignee_kind: 'human' as const,
          assignee_account_id: null,
          assignee_handle: 'alice',
          due_date: '2026-12-30',
          leased: false,
          lease_run: null,
          claimable: false,
          blockers: [],
          prerequisites: [],
        },
      ],
    }

    const boardJson = buildTuiBoardSnapshotJson({
      serverUrl: SERVER_URL,
      credentialKind: 'api_key',
      projectId: PROJECT_ID,
      projectSource: 'config',
      boardId: BOARD_ID,
      snapshot: boardSnapshot,
    })
    expect(() => TuiBoardSnapshotJsonSchema.parse(boardJson)).not.toThrow()
    expect(boardJson.tasks[0]?.human_gated).toBe(true)
    expect(boardJson.tasks[0]?.human_gate_url).toContain(TASK_ID)

    const docsJson = buildTuiDocsSnapshotJson({
      serverUrl: SERVER_URL,
      credentialKind: 'oauth',
      projectId: PROJECT_ID,
      projectSource: 'config',
      pages: [{ id: DOC_ID, title: 'Spec', parent_id: null, position: 1, archive_root_id: null }],
      document: {
        id: DOC_ID,
        title: 'Spec',
        revision: 3,
        markdown: '# Spec\n',
        parent_id: null,
        position: 1,
        archive_root_id: null,
      },
    })
    expect(() => TuiDocsSnapshotJsonSchema.parse(docsJson)).not.toThrow()
    expect(docsJson.document?.revision).toBe(3)

    const calendarJson = buildTuiCalendarSnapshotJson({
      serverUrl: SERVER_URL,
      credentialKind: 'api_key',
      projectId: PROJECT_ID,
      projectSource: 'config',
      boardId: BOARD_ID,
      snapshot: boardSnapshot,
      events: [
        {
          id: EVENT_ID,
          title: 'Release sync',
          starts_at: '2026-12-28T10:00:00Z',
          ends_at: '2026-12-28T11:00:00Z',
          document_id: null,
          task_ids: [TASK_ID],
        },
      ],
    })
    expect(() => TuiCalendarSnapshotJsonSchema.parse(calendarJson)).not.toThrow()
    expect(calendarJson.events[0]?.url).toContain(EVENT_ID)
    expect(calendarJson.deadlines).toHaveLength(1)
  })
})
