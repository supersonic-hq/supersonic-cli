import { z } from 'zod'
import {
  calendarEventWebUrl,
  documentWebUrl,
  isHumanGatedTask,
  taskDeepLinkUrl,
  type BoardSnapshot,
  type CalendarEvent,
  type DocumentSnapshot,
  type PageRecord,
  type StoredCredential,
} from '@supersonic/core'

export const TuiBoardTaskJsonSchema = z.object({
  id: z.string(),
  key: z.string(),
  title: z.string(),
  status: z.string(),
  stage_kind: z.string().nullable(),
  role: z.string().nullable(),
  assignee_kind: z.string().nullable(),
  assignee_handle: z.string().nullable(),
  leased: z.boolean(),
  human_gated: z.boolean(),
  claimable: z.boolean(),
  url: z.string(),
  human_gate_url: z.string().nullable(),
})

export type TuiBoardTaskJson = z.infer<typeof TuiBoardTaskJsonSchema>

export const TuiBoardSnapshotJsonSchema = z.object({
  schema_version: z.literal(1),
  server_url: z.string(),
  auth: z.object({
    signed_in: z.literal(true),
    kind: z.enum(['oauth', 'api_key']),
    server_url: z.string(),
  }),
  project: z.object({
    id: z.string(),
    source: z.string(),
  }),
  board: z.object({
    id: z.string(),
    name: z.string(),
    key: z.string(),
    roles: z.array(z.string()),
    stage_order: z.array(z.string()),
    statuses: z.record(
      z.string(),
      z.object({
        kind: z.string(),
        role: z.string().nullable(),
      }),
    ),
  }),
  tasks: z.array(TuiBoardTaskJsonSchema),
})

export type TuiBoardSnapshotJson = z.infer<typeof TuiBoardSnapshotJsonSchema>

export const TuiDocsPageJsonSchema = z.object({
  id: z.string(),
  title: z.string(),
  parent_id: z.string().nullable(),
  position: z.number().int(),
  url: z.string(),
})

export const TuiDocsDocumentJsonSchema = z.object({
  id: z.string(),
  title: z.string(),
  revision: z.number().int().nonnegative(),
  markdown: z.string(),
  url: z.string(),
})

export const TuiDocsSnapshotJsonSchema = z.object({
  schema_version: z.literal(1),
  server_url: z.string(),
  auth: z.object({
    signed_in: z.literal(true),
    kind: z.enum(['oauth', 'api_key']),
    server_url: z.string(),
  }),
  project: z.object({
    id: z.string(),
    source: z.string(),
  }),
  pages: z.array(TuiDocsPageJsonSchema),
  document: TuiDocsDocumentJsonSchema.optional(),
})

export type TuiDocsSnapshotJson = z.infer<typeof TuiDocsSnapshotJsonSchema>

export const TuiCalendarEventJsonSchema = z.object({
  id: z.string(),
  title: z.string(),
  starts_at: z.string(),
  ends_at: z.string(),
  document_id: z.string().nullable(),
  document_url: z.string().nullable(),
  task_ids: z.array(z.string()),
  url: z.string(),
})

export const TuiCalendarDeadlineJsonSchema = z.object({
  id: z.string(),
  key: z.string(),
  title: z.string(),
  status: z.string(),
  role: z.string().nullable(),
  due_date: z.string(),
  url: z.string(),
})

export const TuiCalendarSnapshotJsonSchema = z.object({
  schema_version: z.literal(1),
  server_url: z.string(),
  auth: z.object({
    signed_in: z.literal(true),
    kind: z.enum(['oauth', 'api_key']),
    server_url: z.string(),
  }),
  project: z.object({
    id: z.string(),
    source: z.string(),
  }),
  board: z.object({
    id: z.string(),
    name: z.string(),
    key: z.string(),
  }),
  events: z.array(TuiCalendarEventJsonSchema),
  deadlines: z.array(TuiCalendarDeadlineJsonSchema),
})

export type TuiCalendarSnapshotJson = z.infer<typeof TuiCalendarSnapshotJsonSchema>

export function buildTuiBoardSnapshotJson(params: {
  serverUrl: string
  credentialKind: StoredCredential['kind']
  projectId: string
  projectSource: string
  boardId: string
  snapshot: BoardSnapshot
}): TuiBoardSnapshotJson {
  const statuses: Record<string, { kind: string; role: string | null }> = {}
  for (const [stageName, stageMeta] of Object.entries(params.snapshot.board.statuses)) {
    statuses[stageName] = {
      kind: stageMeta.kind,
      role: stageMeta.role ?? null,
    }
  }

  const tasks: TuiBoardTaskJson[] = params.snapshot.tasks.map((task) => {
    const stageKind = params.snapshot.board.statuses[task.status]?.kind ?? null
    const humanGated = isHumanGatedTask(task, params.snapshot)
    const leased = Boolean(task.leased)
    const claimable = !humanGated && !leased && stageKind === 'claimable'
    const url = taskDeepLinkUrl(params.serverUrl, params.projectId, params.boardId, task.id)

    return {
      id: task.id,
      key: task.key,
      title: task.title,
      status: task.status,
      stage_kind: stageKind,
      role: task.role ?? null,
      assignee_kind: task.assignee_kind ?? null,
      assignee_handle: task.assignee_handle ?? null,
      leased,
      human_gated: humanGated,
      claimable,
      url,
      human_gate_url: humanGated ? url : null,
    }
  })

  return TuiBoardSnapshotJsonSchema.parse({
    schema_version: 1,
    server_url: params.serverUrl,
    auth: {
      signed_in: true,
      kind: params.credentialKind,
      server_url: params.serverUrl,
    },
    project: {
      id: params.projectId,
      source: params.projectSource,
    },
    board: {
      id: params.snapshot.board.id,
      name: params.snapshot.board.name,
      key: params.snapshot.board.key,
      roles: [...params.snapshot.board.roles],
      stage_order: [...params.snapshot.board.stage_order],
      statuses,
    },
    tasks,
  })
}

export function buildTuiDocsSnapshotJson(params: {
  serverUrl: string
  credentialKind: StoredCredential['kind']
  projectId: string
  projectSource: string
  pages: readonly PageRecord[]
  document?: DocumentSnapshot
}): TuiDocsSnapshotJson {
  return TuiDocsSnapshotJsonSchema.parse({
    schema_version: 1,
    server_url: params.serverUrl,
    auth: {
      signed_in: true,
      kind: params.credentialKind,
      server_url: params.serverUrl,
    },
    project: {
      id: params.projectId,
      source: params.projectSource,
    },
    pages: params.pages.map((page) => ({
      id: page.id,
      title: page.title,
      parent_id: page.parent_id ?? null,
      position: page.position,
      url: documentWebUrl(params.serverUrl, params.projectId, page.id),
    })),
    ...(params.document
      ? {
          document: {
            id: params.document.id,
            title: params.document.title,
            revision: params.document.revision,
            markdown: params.document.markdown,
            url: documentWebUrl(params.serverUrl, params.projectId, params.document.id),
          },
        }
      : {}),
  })
}

export function buildTuiCalendarSnapshotJson(params: {
  serverUrl: string
  credentialKind: StoredCredential['kind']
  projectId: string
  projectSource: string
  boardId: string
  snapshot: BoardSnapshot
  events: readonly CalendarEvent[]
}): TuiCalendarSnapshotJson {
  return TuiCalendarSnapshotJsonSchema.parse({
    schema_version: 1,
    server_url: params.serverUrl,
    auth: {
      signed_in: true,
      kind: params.credentialKind,
      server_url: params.serverUrl,
    },
    project: {
      id: params.projectId,
      source: params.projectSource,
    },
    board: {
      id: params.snapshot.board.id,
      name: params.snapshot.board.name,
      key: params.snapshot.board.key,
    },
    events: params.events.map((event) => ({
      id: event.id,
      title: event.title,
      starts_at: event.starts_at,
      ends_at: event.ends_at,
      document_id: event.document_id ?? null,
      document_url: event.document_id
        ? documentWebUrl(params.serverUrl, params.projectId, event.document_id)
        : null,
      task_ids: [...event.task_ids],
      url: calendarEventWebUrl(params.serverUrl, params.projectId, event.id),
    })),
    deadlines: params.snapshot.tasks
      .filter((task): task is typeof task & { due_date: string } => Boolean(task.due_date))
      .map((task) => ({
        id: task.id,
        key: task.key,
        title: task.title,
        status: task.status,
        role: task.role ?? null,
        due_date: task.due_date,
        url: taskDeepLinkUrl(params.serverUrl, params.projectId, params.boardId, task.id),
      })),
  })
}
