import {
  CURSOR_FLAG,
  EXTERNAL_IDENTITY_FLAGS,
  RECURRING_SCHEDULE_FLAGS,
  RUN_ID_FLAG,
  type CommandGroupSpec,
} from './crud-spec-types'

export const WORKSPACE_CRUD_COMMAND_GROUPS: readonly CommandGroupSpec[] = [
  {
    name: 'docs',
    summary: 'List, read, create, patch, and update project documents/pages',
    subcommands: [
      {
        name: 'list',
        summary: 'List project pages with IDs, parent IDs, and sibling order',
        flags: [
          {
            name: '--include-archived',
            type: 'boolean',
            description: 'Include archived pages',
          },
          CURSOR_FLAG,
        ],
        common: { project: true },
        mcpMappings: [
          {
            tool: 'list_pages',
            params: {
              project_id: 'resolved:project_id',
              include_archived: 'flag:--include-archived',
              cursor: 'flag:--cursor',
            },
          },
        ],
      },
      {
        name: 'read',
        summary: 'Read full Markdown and revision, or a 1-based inclusive line range',
        positionals: [
          {
            name: 'doc-id',
            required: true,
            description: 'Document UUID',
          },
        ],
        flags: [
          {
            name: '--first',
            aliases: ['--start-line'],
            type: 'integer',
            valueName: 'N',
            min: 1,
            description: '1-based start line (inclusive; pair with --last)',
          },
          {
            name: '--last',
            aliases: ['--end-line'],
            type: 'integer',
            valueName: 'M',
            min: 1,
            description: '1-based end line (inclusive; pair with --first)',
          },
        ],
        common: { project: true },
        mcpMappings: [
          {
            tool: 'read_document',
            params: {
              project_id: 'resolved:project_id',
              document_id: 'positional:doc-id',
              start_line: 'flag:--first',
              end_line: 'flag:--last',
            },
          },
        ],
      },
      {
        name: 'create',
        summary: 'Create a blank project page',
        flags: [
          {
            name: '--title',
            type: 'string',
            valueName: 'TITLE',
            required: true,
            description: 'Page title',
          },
          {
            name: '--parent-id',
            type: 'string',
            valueName: 'UUID',
            description: 'Optional parent page UUID (omit for top-level)',
          },
          ...EXTERNAL_IDENTITY_FLAGS,
          RUN_ID_FLAG,
        ],
        common: { project: true },
        mcpMappings: [
          {
            tool: 'create_page',
            params: {
              project_id: 'resolved:project_id',
              title: 'flag:--title',
              parent_id: 'flag:--parent-id',
              external_source: 'flag:--external-source',
              external_project: 'flag:--external-project',
              external_id: 'flag:--external-id',
              run_id: 'flag:--run-id',
            },
          },
        ],
      },
      {
        name: 'patch',
        summary: 'Replace 1-based inclusive lines using optimistic revision concurrency',
        positionals: [
          {
            name: 'doc-id',
            required: true,
            description: 'Document UUID',
          },
        ],
        flags: [
          {
            name: '--base-revision',
            type: 'integer',
            valueName: 'N',
            min: 1,
            required: true,
            description: 'Expected document revision (>= 1)',
          },
          {
            name: '--first',
            type: 'integer',
            valueName: 'N',
            min: 1,
            required: true,
            description: '1-based first line to replace',
          },
          {
            name: '--last',
            type: 'integer',
            valueName: 'M',
            min: 1,
            required: true,
            description: '1-based last line to replace',
          },
          {
            name: '--replacement',
            type: 'string',
            valueName: 'TEXT|@FILE|-',
            description: 'Replacement Markdown text (supports @file or -)',
          },
          {
            name: '--file',
            type: 'string',
            valueName: 'PATH',
            description: 'Read replacement Markdown from a file',
          },
          RUN_ID_FLAG,
        ],
        common: { project: true },
        mcpMappings: [
          {
            tool: 'patch_passage',
            params: {
              project_id: 'resolved:project_id',
              document_id: 'positional:doc-id',
              base_revision: 'flag:--base-revision',
              first: 'flag:--first',
              last: 'flag:--last',
              replacement: 'flag:--replacement',
              run_id: 'flag:--run-id',
            },
          },
        ],
      },
      {
        name: 'update',
        summary: 'Rename, move, archive, or restore a project page',
        positionals: [
          {
            name: 'doc-id',
            required: true,
            description: 'Document UUID',
          },
        ],
        flags: [
          {
            name: '--title',
            type: 'string',
            valueName: 'TITLE',
            description: 'New page title (pair with --base-title)',
          },
          {
            name: '--base-title',
            type: 'string',
            valueName: 'TITLE',
            description: 'Current page title for rename optimistic concurrency',
          },
          {
            name: '--base-location',
            type: 'string',
            valueName: 'LOCATION',
            description: 'Current page location token for move optimistic concurrency',
          },
          {
            name: '--parent-id',
            type: 'string',
            valueName: 'UUID|root|null',
            nullable: true,
            description: 'Destination parent page UUID (omit or use root/null for top-level)',
          },
          {
            name: '--before-id',
            type: 'string',
            valueName: 'UUID|null',
            nullable: true,
            description: 'Place before sibling page UUID (omit or use null for last)',
          },
          {
            name: '--archive',
            type: 'boolean',
            description: 'Archive the page (and confirmed subtree)',
          },
          {
            name: '--confirm',
            type: 'boolean',
            description: 'Auto-confirm archiving the active subtree of <doc-id>',
          },
          {
            name: '--confirmed',
            type: 'string[]',
            valueName: 'UUID',
            description: 'Explicit subtree page UUID(s) to confirm archiving; repeatable',
          },
          {
            name: '--restore',
            type: 'boolean',
            description: 'Restore an archived page',
          },
          RUN_ID_FLAG,
        ],
        common: { project: true },
        mcpMappings: [
          {
            tool: 'update_page',
            action: 'rename',
            params: {
              action: 'derived',
              project_id: 'resolved:project_id',
              document_id: 'positional:doc-id',
              base_title: 'flag:--base-title',
              title: 'flag:--title',
              run_id: 'flag:--run-id',
            },
          },
          {
            tool: 'update_page',
            action: 'move',
            params: {
              action: 'derived',
              project_id: 'resolved:project_id',
              document_id: 'positional:doc-id',
              base_location: 'flag:--base-location',
              parent_id: 'flag:--parent-id',
              before_id: 'flag:--before-id',
              run_id: 'flag:--run-id',
            },
          },
          {
            tool: 'update_page',
            action: 'archive',
            params: {
              action: 'derived',
              project_id: 'resolved:project_id',
              document_id: 'positional:doc-id',
              confirmed: 'flag:--confirmed',
              run_id: 'flag:--run-id',
            },
          },
          {
            tool: 'update_page',
            action: 'restore',
            params: {
              action: 'derived',
              project_id: 'resolved:project_id',
              document_id: 'positional:doc-id',
              run_id: 'flag:--run-id',
            },
          },
        ],
      },
    ],
  },
  {
    name: 'search',
    summary: 'Search tasks, events, and documents by substring',
    leaf: {
      name: '',
      summary: 'Search titles, keys, document bodies, task descriptions, and checkpoints',
      positionals: [
        {
          name: 'query',
          required: true,
          variadic: true,
          description: 'Search query string',
        },
      ],
      flags: [
        {
          name: '--kind',
          type: 'string',
          valueName: 'all|document|task',
          enum: ['all', 'document', 'task'],
          description: 'Filter results: all (default), document, or task',
        },
        CURSOR_FLAG,
      ],
      common: { project: true },
      mcpMappings: [
        {
          tool: 'search_workspace',
          params: {
            project_id: 'resolved:project_id',
            query: 'positional:query',
            kind: 'flag:--kind',
            cursor: 'flag:--cursor',
          },
        },
      ],
    },
  },
  {
    name: 'backlinks',
    summary: 'Find project items linking to a task, document, or event',
    leaf: {
      name: '',
      summary: 'Find backlinks pointing to a task, document, or calendar event',
      positionals: [
        {
          name: 'kind',
          required: true,
          description: 'Target item kind: task, document, or event',
        },
        {
          name: 'id',
          required: true,
          description: 'Target item UUID',
        },
      ],
      flags: [CURSOR_FLAG],
      common: { project: true },
      mcpMappings: [
        {
          tool: 'backlinks',
          params: {
            project_id: 'resolved:project_id',
            kind: 'positional:kind',
            id: 'positional:id',
            cursor: 'flag:--cursor',
          },
        },
      ],
    },
  },
  {
    name: 'events',
    summary: 'List, create, update, and delete project calendar events',
    subcommands: [
      {
        name: 'list',
        summary: 'List project calendar events',
        flags: [CURSOR_FLAG],
        common: { project: true },
        mcpMappings: [
          {
            tool: 'list_events',
            params: {
              project_id: 'resolved:project_id',
              cursor: 'flag:--cursor',
            },
          },
        ],
      },
      {
        name: 'create',
        summary: 'Create a project calendar event',
        flags: [
          {
            name: '--title',
            type: 'string',
            valueName: 'TITLE',
            required: true,
            description: 'Event title',
          },
          {
            name: '--starts-at',
            type: 'string',
            valueName: 'ISO8601',
            required: true,
            description: 'Event start timestamp (ISO 8601)',
          },
          {
            name: '--ends-at',
            type: 'string',
            valueName: 'ISO8601',
            required: true,
            description: 'Event end timestamp (ISO 8601)',
          },
          {
            name: '--document-id',
            type: 'string',
            valueName: 'UUID|null',
            nullable: true,
            description: 'Optional linked agenda document UUID',
          },
          {
            name: '--task-id',
            type: 'string[]',
            valueName: 'UUID',
            description: 'Linked task UUID; repeatable',
          },
        ],
        common: { project: true },
        mcpMappings: [
          {
            tool: 'manage_events',
            action: 'create',
            params: {
              action: 'derived',
              project_id: 'resolved:project_id',
              title: 'flag:--title',
              starts_at: 'flag:--starts-at',
              ends_at: 'flag:--ends-at',
              document_id: 'flag:--document-id',
              task_ids: 'flag:--task-id',
            },
          },
        ],
      },
      {
        name: 'update',
        summary: 'Update a calendar event without silently wiping unspecified linked docs/tasks',
        positionals: [
          {
            name: 'event-id',
            required: true,
            description: 'Event UUID',
          },
        ],
        flags: [
          {
            name: '--title',
            type: 'string',
            valueName: 'TITLE',
            description: 'Updated event title (preserves existing if omitted)',
          },
          {
            name: '--starts-at',
            type: 'string',
            valueName: 'ISO8601',
            description: 'Updated start timestamp (preserves existing if omitted)',
          },
          {
            name: '--ends-at',
            type: 'string',
            valueName: 'ISO8601',
            description: 'Updated end timestamp (preserves existing if omitted)',
          },
          {
            name: '--document-id',
            type: 'string',
            valueName: 'UUID|null',
            nullable: true,
            description: 'Replace linked agenda document UUID (or null)',
          },
          {
            name: '--clear-document',
            type: 'boolean',
            description: 'Explicitly unlink the agenda document (sends document_id: null)',
          },
          {
            name: '--task-id',
            type: 'string[]',
            valueName: 'UUID',
            description: 'Replace linked task UUIDs; repeatable',
          },
          {
            name: '--clear-tasks',
            type: 'boolean',
            description: 'Explicitly unlink all tasks (sends task_ids: [])',
          },
        ],
        common: { project: true },
        mcpMappings: [
          {
            tool: 'manage_events',
            action: 'update',
            params: {
              action: 'derived',
              project_id: 'resolved:project_id',
              event_id: 'positional:event-id',
              title: 'flag:--title',
              starts_at: 'flag:--starts-at',
              ends_at: 'flag:--ends-at',
              document_id: 'flag:--document-id',
              task_ids: 'flag:--task-id',
            },
          },
        ],
      },
      {
        name: 'delete',
        summary: 'Delete a project calendar event',
        positionals: [
          {
            name: 'event-id',
            required: true,
            description: 'Event UUID',
          },
        ],
        flags: [],
        common: { project: true },
        mcpMappings: [
          {
            tool: 'manage_events',
            action: 'delete',
            params: {
              action: 'derived',
              project_id: 'resolved:project_id',
              event_id: 'positional:event-id',
            },
          },
        ],
      },
    ],
  },
  {
    name: 'recurring',
    summary: 'List, create, update, and delete board recurring task schedules (UTC)',
    subcommands: [
      {
        name: 'list',
        summary: 'List recurring task schedules on a board',
        flags: [CURSOR_FLAG],
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'list_recurring_tasks',
            params: {
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              cursor: 'flag:--cursor',
            },
          },
        ],
      },
      {
        name: 'create',
        summary: 'Create a recurring task schedule on a board (times in UTC)',
        flags: RECURRING_SCHEDULE_FLAGS.map((flag) =>
          flag.name === '--title' ||
          flag.name === '--stage' ||
          flag.name === '--cadence' ||
          flag.name === '--time-of-day'
            ? { ...flag, required: true }
            : flag,
        ),
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'manage_recurring_tasks',
            action: 'create',
            params: {
              action: 'derived',
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              title: 'flag:--title',
              description: 'flag:--description',
              status: 'flag:--stage',
              cadence: 'flag:--cadence',
              time_of_day: 'flag:--time-of-day',
              interval: 'flag:--interval',
              days_of_week: 'flag:--day-of-week',
              day_of_month: 'flag:--day-of-month',
              due_offset_days: 'flag:--due-offset-days',
              evidence_id: 'flag:--evidence-id',
              paused: 'flag:--paused',
              role: 'flag:--role',
              assignee_kind: 'flag:--assignee-kind',
              assignee_handle: 'flag:--assignee',
              assignee_account_id: 'flag:--assignee-account-id',
            },
          },
        ],
      },
      {
        name: 'update',
        summary: 'Update a recurring task schedule',
        positionals: [
          {
            name: 'recurring-id',
            required: true,
            description: 'Recurring task schedule UUID',
          },
        ],
        flags: RECURRING_SCHEDULE_FLAGS,
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'manage_recurring_tasks',
            action: 'update',
            params: {
              action: 'derived',
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              recurring_task_id: 'positional:recurring-id',
              title: 'flag:--title',
              description: 'flag:--description',
              status: 'flag:--stage',
              cadence: 'flag:--cadence',
              time_of_day: 'flag:--time-of-day',
              interval: 'flag:--interval',
              days_of_week: 'flag:--day-of-week',
              day_of_month: 'flag:--day-of-month',
              due_offset_days: 'flag:--due-offset-days',
              evidence_id: 'flag:--evidence-id',
              paused: 'flag:--paused',
              role: 'flag:--role',
              assignee_kind: 'flag:--assignee-kind',
              assignee_handle: 'flag:--assignee',
              assignee_account_id: 'flag:--assignee-account-id',
            },
          },
        ],
      },
      {
        name: 'delete',
        summary: 'Delete a recurring task schedule',
        positionals: [
          {
            name: 'recurring-id',
            required: true,
            description: 'Recurring task schedule UUID',
          },
        ],
        flags: [],
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'manage_recurring_tasks',
            action: 'delete',
            params: {
              action: 'derived',
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              recurring_task_id: 'positional:recurring-id',
            },
          },
        ],
      },
    ],
  },
  {
    name: 'attachments',
    summary: 'Read, download, and upload project attachments',
    subcommands: [
      {
        name: 'read',
        summary: 'Read attachment metadata and download URL, or download to --out',
        positionals: [
          {
            name: 'attachment-id',
            required: true,
            description: 'Attachment UUID',
          },
        ],
        flags: [
          {
            name: '--out',
            type: 'string',
            valueName: 'PATH',
            description: 'Download attachment bytes to a local file path',
          },
        ],
        common: { project: true },
        mcpMappings: [
          {
            tool: 'read_attachment',
            params: {
              project_id: 'resolved:project_id',
              attachment_id: 'positional:attachment-id',
            },
          },
        ],
      },
      {
        name: 'upload',
        summary:
          'Upload a local file (presign -> unauthenticated PUT -> complete, or --mode inline)',
        positionals: [
          {
            name: 'file',
            required: false,
            description: 'Path to local file to upload (required unless --mode complete)',
          },
        ],
        flags: [
          {
            name: '--content-type',
            type: 'string',
            valueName: 'MIME',
            description: 'MIME content type (inferred from file extension if omitted)',
          },
          {
            name: '--filename',
            type: 'string',
            valueName: 'NAME',
            description: 'Override uploaded filename (defaults to basename of <file>)',
          },
          {
            name: '--mode',
            type: 'string',
            valueName: 'presign|inline|complete',
            enum: ['presign', 'inline', 'complete'],
            description:
              'Upload mode: presign (default: presign -> PUT -> complete), inline (<=2 MB base64), or complete',
          },
          {
            name: '--display',
            type: 'string',
            valueName: 'inline|attachment',
            enum: ['inline', 'attachment'],
            description:
              'Display mode: inline (default for media: compress & embed ![...]) or attachment (preserve original bytes & link [...])',
          },
          {
            name: '--attachment-id',
            type: 'string',
            valueName: 'UUID',
            description: 'Pending attachment UUID (used with --mode complete)',
          },
        ],
        common: { project: true },
        mcpMappings: [
          {
            tool: 'upload_attachment',
            mode: 'presign',
            params: {
              project_id: 'resolved:project_id',
              mode: 'flag:--mode',
              display: 'flag:--display',
              filename: 'flag:--filename',
              content_type: 'flag:--content-type',
              byte_size: 'derived',
            },
          },
          {
            tool: 'upload_attachment',
            mode: 'complete',
            params: {
              project_id: 'resolved:project_id',
              mode: 'flag:--mode',
              attachment_id: 'flag:--attachment-id',
            },
          },
          {
            tool: 'upload_attachment',
            mode: 'inline',
            params: {
              project_id: 'resolved:project_id',
              mode: 'flag:--mode',
              display: 'flag:--display',
              filename: 'flag:--filename',
              content_type: 'flag:--content-type',
              data_base64: 'derived',
            },
          },
        ],
      },
    ],
  },
  {
    name: 'workers',
    summary: 'Manage standing board role-listener presence (heartbeat, stop, list)',
    subcommands: [
      {
        name: 'heartbeat',
        summary: 'Register or refresh standing role-listener presence on an active board',
        flags: [
          {
            name: '--worker-id',
            type: 'string',
            valueName: 'ID',
            required: true,
            description: 'Stable non-secret worker identifier (<= 120 bytes)',
          },
          {
            name: '--role',
            aliases: ['--roles'],
            type: 'string[]',
            valueName: 'ROLE',
            required: true,
            description: 'Watched board role (repeatable or comma-separated)',
          },
          {
            name: '--source',
            type: 'string',
            valueName: 'tui|skill|stream',
            enum: ['tui', 'skill', 'stream'],
            description: 'Listener source: tui, skill (default), or stream',
          },
          {
            name: '--mode',
            type: 'string',
            valueName: 'live|poll',
            enum: ['live', 'poll'],
            description: 'Listener delivery mode: live (default) or poll',
          },
          {
            name: '--poll-interval-seconds',
            aliases: ['--poll-interval'],
            type: 'integer',
            valueName: 'SECONDS|null',
            min: 1,
            max: 4200,
            nullable: true,
            description: 'Polling interval in seconds (1..4200; required when --mode poll)',
          },
          {
            name: '--ttl-seconds',
            aliases: ['--ttl'],
            type: 'integer',
            valueName: 'SECONDS',
            min: 30,
            max: 4200,
            description: 'Presence TTL in seconds (30..4200; defaults to 120)',
          },
        ],
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'worker_heartbeat',
            action: 'heartbeat',
            mode: 'live',
            params: {
              action: 'derived',
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              worker_id: 'flag:--worker-id',
              source: 'flag:--source',
              mode: 'flag:--mode',
              roles: 'flag:--role',
              ttl_seconds: 'flag:--ttl-seconds',
            },
          },
          {
            tool: 'worker_heartbeat',
            action: 'heartbeat',
            mode: 'poll',
            params: {
              action: 'derived',
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              worker_id: 'flag:--worker-id',
              source: 'flag:--source',
              mode: 'flag:--mode',
              roles: 'flag:--role',
              poll_interval_seconds: 'flag:--poll-interval-seconds',
              ttl_seconds: 'flag:--ttl-seconds',
            },
          },
        ],
      },
      {
        name: 'stop',
        summary: 'Deregister a standing role listener on an active board',
        positionals: [
          {
            name: 'worker-id',
            required: false,
            description: 'Worker identifier to deregister (alternative to --worker-id)',
          },
        ],
        flags: [
          {
            name: '--worker-id',
            type: 'string',
            valueName: 'ID',
            description: 'Worker identifier to deregister',
          },
        ],
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'worker_heartbeat',
            action: 'stop',
            params: {
              action: 'derived',
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              worker_id: 'flag:--worker-id',
            },
          },
        ],
      },
      {
        name: 'list',
        summary: 'List active standing role listeners for a board',
        flags: [],
        common: { project: true, board: true },
        mcpMappings: [],
      },
    ],
  },
]
