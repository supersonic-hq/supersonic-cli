import { readFile } from 'node:fs/promises'
import type { Readable } from 'node:stream'

export class CliInputError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'CliInputError'
    this.code = code
  }
}

export type FlagType = 'string' | 'boolean' | 'integer' | 'json' | 'string[]' | 'integer[]'

export interface FlagSpec {
  readonly name: string
  readonly aliases?: readonly string[]
  readonly type: FlagType
  /**
   * For boolean flags:
   * - 'flag' (default): bare flag sets true; `--flag=true|false` is also accepted.
   * - 'optional': also accepts `--flag true|false` as a separate token.
   */
  readonly booleanValue?: 'flag' | 'optional'
  readonly valueName?: string
  readonly required?: boolean
  readonly nullable?: boolean
  readonly enum?: readonly string[]
  readonly min?: number
  readonly max?: number
  readonly description: string
}

export interface PositionalSpec {
  readonly name: string
  readonly required?: boolean
  readonly variadic?: boolean
  readonly description: string
}

export interface McpToolMapping {
  readonly tool: string
  readonly action?: string
  readonly mode?: string
  /**
   * Declarative parameter coverage map:
   * - `flag:--<name>` -> mapped to a declared flag on this command
   * - `positional:<name>` -> mapped to a declared positional on this command
   * - `resolved:project_id` | `resolved:board_id` -> workspace-resolved via --project/--board/.supersonic/config.json
   * - `json_input:--<name>` -> provided via structured JSON input flag
   * - `derived` -> derived by the command handler (e.g. action/mode discriminator, file byte_size/data_base64)
   */
  readonly params: Readonly<Record<string, string>>
}

export interface CommonFlagScope {
  readonly project?: boolean
  readonly board?: boolean
}

export interface SubcommandSpec {
  readonly name: string
  readonly summary: string
  readonly description?: string
  readonly positionals?: readonly PositionalSpec[]
  readonly flags?: readonly FlagSpec[]
  readonly common?: CommonFlagScope
  readonly mcpMappings: readonly McpToolMapping[]
}

export interface CommandGroupSpec {
  readonly name: string
  readonly summary: string
  readonly description?: string
  /** Set when the group itself is a leaf command (e.g. `search`, `backlinks`) with no subcommands. */
  readonly leaf?: SubcommandSpec
  readonly subcommands?: readonly SubcommandSpec[]
}

export const GLOBAL_CRUD_FLAGS: readonly FlagSpec[] = [
  {
    name: '--json',
    type: 'boolean',
    description: 'Output machine-readable JSON (strictly non-interactive; structured JSON errors)',
  },
  {
    name: '--readonly',
    type: 'boolean',
    description: 'Enforce server-side read-only MCP mode (/mcp/readonly + X-MCP-Readonly: true)',
  },
  {
    name: '--server',
    type: 'string',
    valueName: 'URL',
    description: 'Override Supersonic server URL',
  },
]

export const PROJECT_SCOPE_FLAG: FlagSpec = {
  name: '--project',
  type: 'string',
  valueName: 'ID',
  description: 'Override project ID',
}

export const BOARD_SCOPE_FLAG: FlagSpec = {
  name: '--board',
  type: 'string',
  valueName: 'ID|KEY',
  description: 'Override board ID or key',
}

const RUN_ID_FLAG: FlagSpec = {
  name: '--run-id',
  type: 'string',
  valueName: 'ID',
  description: 'Run ID for attribution or lease ownership (falls back to SUPERSONIC_RUN_ID)',
}

const STRICT_RUN_ID_FLAG: FlagSpec = {
  name: '--run-id',
  type: 'string',
  valueName: 'ID',
  description: 'Run ID that holds the lease (required; falls back to SUPERSONIC_RUN_ID)',
}

const CURSOR_FLAG: FlagSpec = {
  name: '--cursor',
  type: 'string',
  valueName: 'CURSOR',
  description: 'Pagination cursor',
}

const RECURRING_SCHEDULE_FLAGS: readonly FlagSpec[] = [
  {
    name: '--title',
    type: 'string',
    valueName: 'TEXT',
    description: 'Recurring task title',
  },
  {
    name: '--description',
    type: 'string',
    valueName: 'TEXT',
    description: 'Recurring task description (Markdown)',
  },
  {
    name: '--stage',
    aliases: ['--status'],
    type: 'string',
    valueName: 'STAGE',
    description: 'Target board stage name',
  },
  {
    name: '--cadence',
    type: 'string',
    valueName: 'CADENCE',
    enum: ['daily', 'weekly', 'monthly'],
    description: 'Schedule cadence: daily, weekly, or monthly',
  },
  {
    name: '--time-of-day',
    type: 'string',
    valueName: 'HH:MM',
    description: 'UTC time of day in 24-hour HH:MM format',
  },
  {
    name: '--interval',
    type: 'integer',
    valueName: 'N',
    min: 1,
    description: 'Recurrence interval (>= 1)',
  },
  {
    name: '--day-of-week',
    type: 'integer[]',
    valueName: '1..7',
    min: 1,
    max: 7,
    description: 'ISO day of week (1=Mon .. 7=Sun); repeatable',
  },
  {
    name: '--day-of-month',
    type: 'integer',
    valueName: '1..31|null',
    min: 1,
    max: 31,
    nullable: true,
    description: 'Day of month (1..31, or null to clear)',
  },
  {
    name: '--due-offset-days',
    type: 'integer',
    valueName: 'N|null',
    min: 0,
    nullable: true,
    description: 'Days after creation for task due_date (>= 0, or null to clear)',
  },
  {
    name: '--evidence-id',
    type: 'string',
    valueName: 'UUID|null',
    nullable: true,
    description: 'Linked evidence document UUID (or null to clear)',
  },
  {
    name: '--paused',
    type: 'boolean',
    booleanValue: 'optional',
    valueName: 'BOOL',
    description: 'Pause or resume schedule (true|false)',
  },
  {
    name: '--role',
    type: 'string',
    valueName: 'ROLE|null',
    nullable: true,
    description: 'Target agent role (or null)',
  },
  {
    name: '--assignee',
    type: 'string',
    valueName: '@HANDLE|human|role',
    description: 'Assign to a human @handle, "human" (Any human), or "role"',
  },
  {
    name: '--assignee-kind',
    type: 'string',
    valueName: 'role|human',
    enum: ['role', 'human'],
    description: 'Explicit assignee kind: role or human',
  },
  {
    name: '--assignee-account-id',
    type: 'string',
    valueName: 'UUID|null',
    nullable: true,
    description: 'Specific active human member account UUID (or null)',
  },
]

export const CRUD_COMMAND_GROUPS: readonly CommandGroupSpec[] = [
  {
    name: 'projects',
    summary: 'List, create, and inspect project context',
    subcommands: [
      {
        name: 'list',
        summary: 'List active projects accessible with the current credential',
        flags: [],
        common: {},
        mcpMappings: [{ tool: 'list_projects', params: {} }],
      },
      {
        name: 'create',
        summary: 'Create a project with roles and stages and initialize its default board',
        flags: [
          {
            name: '--name',
            type: 'string',
            valueName: 'NAME',
            required: true,
            description: 'Project name',
          },
          {
            name: '--workflow',
            type: 'json',
            valueName: 'JSON|@FILE|-',
            description:
              'Workflow JSON ({roles, stage_order, statuses}); defaults to standard developer/reviewer workflow',
          },
        ],
        common: {},
        mcpMappings: [
          {
            tool: 'create_project',
            params: {
              name: 'flag:--name',
              workflow: 'flag:--workflow',
            },
          },
        ],
      },
      {
        name: 'context',
        summary: 'Read project overview: boards, active members, leases, recent docs, and activity',
        flags: [],
        common: { project: true },
        mcpMappings: [
          {
            tool: 'get_project_context',
            params: {
              project_id: 'resolved:project_id',
            },
          },
        ],
      },
    ],
  },
  {
    name: 'members',
    summary: 'List active project members (account_id and @handle)',
    subcommands: [
      {
        name: 'list',
        summary: 'List active project members projected from get_project_context',
        flags: [],
        common: { project: true },
        mcpMappings: [
          {
            tool: 'get_project_context',
            params: {
              project_id: 'resolved:project_id',
            },
          },
        ],
      },
    ],
  },
  {
    name: 'boards',
    summary: 'List, open, create, rename, and update board workflows',
    subcommands: [
      {
        name: 'list',
        summary: 'List active boards in a project',
        flags: [
          {
            name: '--include-archived',
            type: 'boolean',
            description: 'Include archived boards in output',
          },
        ],
        common: { project: true },
        mcpMappings: [
          {
            tool: 'get_project_context',
            params: {
              project_id: 'resolved:project_id',
            },
          },
        ],
      },
      {
        name: 'open',
        summary:
          'Open a board and return workflow, roles, stages, workflow_revision, and role_guidance',
        positionals: [
          {
            name: 'board-id',
            required: false,
            description: 'Board UUID or key (defaults to --board or .supersonic/config.json)',
          },
        ],
        flags: [],
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'open_board',
            params: {
              project_id: 'resolved:project_id',
              board_id: 'positional:board-id',
            },
          },
        ],
      },
      {
        name: 'create',
        summary: 'Create a new board in the project',
        flags: [
          {
            name: '--name',
            type: 'string',
            valueName: 'NAME',
            required: true,
            description: 'Board name',
          },
          {
            name: '--key',
            type: 'string',
            valueName: 'KEY',
            description: 'Board key (e.g. ENG; ^[A-Z][A-Z0-9]{1,7}$)',
          },
          {
            name: '--workflow',
            type: 'json',
            valueName: 'JSON|@FILE|-',
            description: 'Optional workflow JSON ({roles, stage_order, statuses})',
          },
          {
            name: '--role-guidance',
            type: 'json',
            valueName: 'JSON|@FILE|-',
            description: 'Optional role_guidance JSON map ({role: guidance})',
          },
          RUN_ID_FLAG,
        ],
        common: { project: true },
        mcpMappings: [
          {
            tool: 'manage_board',
            action: 'create',
            params: {
              action: 'derived',
              project_id: 'resolved:project_id',
              name: 'flag:--name',
              key: 'flag:--key',
              workflow: 'flag:--workflow',
              role_guidance: 'flag:--role-guidance',
              run_id: 'flag:--run-id',
            },
          },
        ],
      },
      {
        name: 'rename',
        summary: 'Rename or rekey an existing board',
        positionals: [
          {
            name: 'board-id',
            required: true,
            description: 'Board UUID or key',
          },
        ],
        flags: [
          {
            name: '--name',
            type: 'string',
            valueName: 'NAME',
            description: 'New board name',
          },
          {
            name: '--key',
            type: 'string',
            valueName: 'KEY',
            description: 'New board key (^[A-Z][A-Z0-9]{1,7}$)',
          },
          RUN_ID_FLAG,
        ],
        common: { project: true },
        mcpMappings: [
          {
            tool: 'manage_board',
            action: 'rename',
            params: {
              action: 'derived',
              project_id: 'resolved:project_id',
              board_id: 'positional:board-id',
              name: 'flag:--name',
              key: 'flag:--key',
              run_id: 'flag:--run-id',
            },
          },
        ],
      },
      {
        name: 'update-workflow',
        summary: 'Update board workflow and/or role_guidance using optimistic concurrency',
        positionals: [
          {
            name: 'board-id',
            required: true,
            description: 'Board UUID or key',
          },
        ],
        flags: [
          {
            name: '--base-revision',
            type: 'string',
            valueName: 'REV',
            required: true,
            description: 'workflow_revision token from "supersonic boards open"',
          },
          {
            name: '--workflow',
            type: 'json',
            valueName: 'JSON|@FILE|-',
            required: true,
            description: 'Full workflow JSON ({roles, stage_order, statuses})',
          },
          {
            name: '--role-guidance',
            type: 'json',
            valueName: 'JSON|@FILE|-',
            description: 'Optional role_guidance JSON map ({role: text})',
          },
          {
            name: '--stage-replacements',
            type: 'json',
            valueName: 'JSON|@FILE|-',
            description: 'Optional stage migration map ({oldStage: newStage})',
          },
          {
            name: '--role-replacements',
            type: 'json',
            valueName: 'JSON|@FILE|-',
            description: 'Optional role migration map ({oldRole: newRole})',
          },
          RUN_ID_FLAG,
        ],
        common: { project: true },
        mcpMappings: [
          {
            tool: 'manage_board',
            action: 'update_workflow',
            params: {
              action: 'derived',
              project_id: 'resolved:project_id',
              board_id: 'positional:board-id',
              base_revision: 'flag:--base-revision',
              workflow: 'flag:--workflow',
              role_guidance: 'flag:--role-guidance',
              stage_replacements: 'flag:--stage-replacements',
              role_replacements: 'flag:--role-replacements',
              run_id: 'flag:--run-id',
            },
          },
        ],
      },
    ],
  },
  {
    name: 'tasks',
    summary: 'Task CRUD, dependencies, reordering, catch-up, and lease lifecycle',
    subcommands: [
      {
        name: 'list',
        summary: 'List non-archived board tasks in queue order',
        flags: [
          {
            name: '--stage',
            aliases: ['--status'],
            type: 'string',
            valueName: 'STAGE',
            description: 'Filter by board stage',
          },
          {
            name: '--role',
            type: 'string',
            valueName: 'ROLE',
            description: 'Filter by assigned role',
          },
          {
            name: '--assignee',
            type: 'string',
            valueName: '@HANDLE|human|role',
            description: 'Filter by assignee kind or @handle',
          },
          {
            name: '--assignee-kind',
            type: 'string',
            valueName: 'role|human',
            enum: ['role', 'human'],
            description: 'Filter by assignee_kind (role or human)',
          },
          {
            name: '--leased',
            type: 'boolean',
            booleanValue: 'optional',
            valueName: 'BOOL',
            description: 'Filter by active lease state (true|false)',
          },
          {
            name: '--claimable',
            type: 'boolean',
            description: 'Show only immediately claimable tasks',
          },
          {
            name: '--include-completed',
            type: 'boolean',
            booleanValue: 'optional',
            valueName: 'BOOL',
            description: 'Include completed tasks (true|false)',
          },
          {
            name: '--format',
            type: 'string',
            valueName: 'compact|full',
            enum: ['compact', 'full'],
            description: 'Response density: compact (default) or full',
          },
          CURSOR_FLAG,
        ],
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'list_tasks',
            params: {
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              stage: 'flag:--stage',
              role: 'flag:--role',
              assignee_kind: 'flag:--assignee-kind',
              leased: 'flag:--leased',
              claimable_only: 'flag:--claimable',
              include_completed: 'flag:--include-completed',
              format: 'flag:--format',
              cursor: 'flag:--cursor',
            },
          },
        ],
      },
      {
        name: 'read',
        summary: 'Read task detail or resume context (checkpoint, role_guidance, evidence, cursor)',
        positionals: [
          {
            name: 'task-id',
            required: true,
            description: 'Task UUID',
          },
        ],
        flags: [
          {
            name: '--mode',
            type: 'string',
            valueName: 'detail|resume',
            enum: ['detail', 'resume'],
            description: 'Read mode: detail (default) or resume',
          },
          CURSOR_FLAG,
        ],
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'read_task',
            mode: 'detail',
            params: {
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              task_id: 'positional:task-id',
              mode: 'flag:--mode',
              cursor: 'flag:--cursor',
            },
          },
          {
            tool: 'read_task',
            mode: 'resume',
            params: {
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              task_id: 'positional:task-id',
              mode: 'flag:--mode',
              cursor: 'flag:--cursor',
            },
          },
        ],
      },
      {
        name: 'catch-up',
        summary: 'Sync incremental changes since a read_task(mode=resume) cursor',
        positionals: [
          {
            name: 'task-id',
            required: true,
            description: 'Task UUID',
          },
        ],
        flags: [
          {
            name: '--cursor',
            type: 'string',
            valueName: 'CURSOR',
            required: true,
            description:
              'Handoff resume cursor returned by "supersonic tasks read <id> --mode resume"',
          },
        ],
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'catch_up',
            params: {
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              task_id: 'positional:task-id',
              cursor: 'flag:--cursor',
            },
          },
        ],
      },
      {
        name: 'create',
        summary: 'Create one task via flags or multiple tasks atomically via --input',
        flags: [
          {
            name: '--input',
            type: 'json',
            valueName: 'JSON|@FILE|-',
            description: 'Batch task array JSON (or {"tasks": [...]}) for atomic batch creation',
          },
          {
            name: '--title',
            type: 'string',
            valueName: 'TEXT',
            description: 'Task title (single-task mode)',
          },
          {
            name: '--stage',
            aliases: ['--status'],
            type: 'string',
            valueName: 'STAGE',
            description: 'Initial board stage (single-task mode)',
          },
          {
            name: '--description',
            type: 'string',
            valueName: 'TEXT',
            description: 'Task description Markdown (supports @file or -)',
          },
          {
            name: '--role',
            type: 'string',
            valueName: 'ROLE|null',
            nullable: true,
            description: 'Assigned agent role',
          },
          {
            name: '--assignee',
            type: 'string',
            valueName: '@HANDLE|human|role',
            description: 'Assign to a human @handle, "human" (Any human), or "role"',
          },
          {
            name: '--assignee-kind',
            type: 'string',
            valueName: 'role|human',
            enum: ['role', 'human'],
            description: 'Explicit assignee kind: role or human',
          },
          {
            name: '--assignee-account-id',
            type: 'string',
            valueName: 'UUID|null',
            nullable: true,
            description: 'Specific active human member account UUID',
          },
          {
            name: '--due-date',
            type: 'string',
            valueName: 'YYYY-MM-DD|null',
            nullable: true,
            description: 'Task due date (YYYY-MM-DD or null)',
          },
          {
            name: '--evidence-id',
            type: 'string',
            valueName: 'UUID|null',
            nullable: true,
            description: 'Linked evidence document UUID (or null)',
          },
          {
            name: '--prerequisite-id',
            type: 'string[]',
            valueName: 'UUID',
            description: 'Prerequisite task UUID; repeatable',
          },
          RUN_ID_FLAG,
        ],
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'create_tasks',
            params: {
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              tasks: 'json_input:--input',
              title: 'flag:--title',
              status: 'flag:--stage',
              description: 'flag:--description',
              role: 'flag:--role',
              assignee_kind: 'flag:--assignee-kind',
              assignee_handle: 'flag:--assignee',
              assignee_account_id: 'flag:--assignee-account-id',
              due_date: 'flag:--due-date',
              evidence_id: 'flag:--evidence-id',
              prerequisite_ids: 'flag:--prerequisite-id',
              run_id: 'flag:--run-id',
            },
          },
        ],
      },
      {
        name: 'update',
        summary:
          'Atomically update an unleased task (fields, deadline, order, prerequisites, evidence)',
        positionals: [
          {
            name: 'task-id',
            required: true,
            description: 'Task UUID',
          },
        ],
        flags: [
          {
            name: '--title',
            type: 'string',
            valueName: 'TEXT',
            description: 'Updated task title',
          },
          {
            name: '--description',
            type: 'string',
            valueName: 'TEXT',
            description: 'Updated task description Markdown (supports @file or -)',
          },
          {
            name: '--stage',
            aliases: ['--status'],
            type: 'string',
            valueName: 'STAGE',
            description: 'Updated board stage',
          },
          {
            name: '--role',
            type: 'string',
            valueName: 'ROLE|null',
            nullable: true,
            description: 'Updated agent role (or null)',
          },
          {
            name: '--assignee',
            type: 'string',
            valueName: '@HANDLE|human|role',
            description: 'Assign to a human @handle, "human" (Any human), or "role"',
          },
          {
            name: '--assignee-kind',
            type: 'string',
            valueName: 'role|human',
            enum: ['role', 'human'],
            description: 'Explicit assignee kind: role or human',
          },
          {
            name: '--assignee-account-id',
            type: 'string',
            valueName: 'UUID|null',
            nullable: true,
            description: 'Specific active human member account UUID (or null)',
          },
          {
            name: '--due-date',
            type: 'string',
            valueName: 'YYYY-MM-DD|null',
            nullable: true,
            description: 'Due date (YYYY-MM-DD, or null/none to clear)',
          },
          {
            name: '--evidence-id',
            type: 'string',
            valueName: 'UUID',
            description: 'Linked evidence document UUID',
          },
          {
            name: '--before-id',
            type: 'string',
            valueName: 'UUID|null',
            nullable: true,
            description: 'Reorder before target task UUID (or null to move last)',
          },
          {
            name: '--add-prerequisite-id',
            type: 'string[]',
            valueName: 'UUID',
            description: 'Add prerequisite task UUID; repeatable',
          },
          {
            name: '--remove-prerequisite-id',
            type: 'string[]',
            valueName: 'UUID',
            description: 'Remove prerequisite task UUID; repeatable',
          },
          RUN_ID_FLAG,
        ],
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'update_task',
            params: {
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              task_id: 'positional:task-id',
              title: 'flag:--title',
              description: 'flag:--description',
              status: 'flag:--stage',
              role: 'flag:--role',
              assignee_kind: 'flag:--assignee-kind',
              assignee_handle: 'flag:--assignee',
              assignee_account_id: 'flag:--assignee-account-id',
              due_date: 'flag:--due-date',
              evidence_id: 'flag:--evidence-id',
              before_id: 'flag:--before-id',
              add_prerequisite_ids: 'flag:--add-prerequisite-id',
              remove_prerequisite_ids: 'flag:--remove-prerequisite-id',
              run_id: 'flag:--run-id',
            },
          },
        ],
      },
      {
        name: 'depend',
        summary: 'Convenience alias to add prerequisite task ID(s) via update_task',
        positionals: [
          {
            name: 'task-id',
            required: true,
            description: 'Task UUID to update',
          },
        ],
        flags: [
          {
            name: '--prerequisite-id',
            aliases: ['--add-prerequisite-id'],
            type: 'string[]',
            valueName: 'UUID',
            required: true,
            description: 'Prerequisite task UUID to add; repeatable',
          },
          RUN_ID_FLAG,
        ],
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'update_task',
            params: {
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              task_id: 'positional:task-id',
              add_prerequisite_ids: 'flag:--prerequisite-id',
              run_id: 'flag:--run-id',
            },
          },
        ],
      },
      {
        name: 'undepend',
        summary: 'Convenience alias to remove prerequisite task ID(s) via update_task',
        positionals: [
          {
            name: 'task-id',
            required: true,
            description: 'Task UUID to update',
          },
        ],
        flags: [
          {
            name: '--prerequisite-id',
            aliases: ['--remove-prerequisite-id'],
            type: 'string[]',
            valueName: 'UUID',
            required: true,
            description: 'Prerequisite task UUID to remove; repeatable',
          },
          RUN_ID_FLAG,
        ],
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'update_task',
            params: {
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              task_id: 'positional:task-id',
              remove_prerequisite_ids: 'flag:--prerequisite-id',
              run_id: 'flag:--run-id',
            },
          },
        ],
      },
      {
        name: 'reorder',
        summary: 'Convenience alias to reorder a task via update_task (--before-id or --last)',
        positionals: [
          {
            name: 'task-id',
            required: true,
            description: 'Task UUID to reorder',
          },
        ],
        flags: [
          {
            name: '--before-id',
            type: 'string',
            valueName: 'UUID|null',
            nullable: true,
            description: 'Place before target task UUID (or null for last)',
          },
          {
            name: '--last',
            type: 'boolean',
            description: 'Move task to the end of its queue (sends before_id: null)',
          },
          RUN_ID_FLAG,
        ],
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'update_task',
            params: {
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              task_id: 'positional:task-id',
              before_id: 'flag:--before-id',
              run_id: 'flag:--run-id',
            },
          },
        ],
      },
      {
        name: 'claim',
        summary: 'Claim a specific task by ID or the next eligible task for --role',
        positionals: [
          {
            name: 'task-id',
            required: false,
            description: 'Specific task UUID to claim (omit when using --role)',
          },
        ],
        flags: [
          {
            name: '--role',
            type: 'string',
            valueName: 'ROLE',
            description: 'Claim next eligible task for this role',
          },
          RUN_ID_FLAG,
        ],
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'claim',
            params: {
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              task_id: 'positional:task-id',
              role: 'flag:--role',
              run_id: 'flag:--run-id',
            },
          },
        ],
      },
      {
        name: 'renew',
        summary: 'Extend an active lease held by this credential and --run-id',
        positionals: [
          {
            name: 'task-id',
            required: true,
            description: 'Task UUID',
          },
        ],
        flags: [
          {
            name: '--lease-id',
            type: 'string',
            valueName: 'UUID',
            required: true,
            description: 'Active lease ID returned by claim',
          },
          STRICT_RUN_ID_FLAG,
        ],
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'renew',
            params: {
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              task_id: 'positional:task-id',
              lease_id: 'flag:--lease-id',
              run_id: 'flag:--run-id',
            },
          },
        ],
      },
      {
        name: 'checkpoint',
        summary: 'Record progress, saved evidence, and next steps on a leased task',
        positionals: [
          {
            name: 'task-id',
            required: true,
            description: 'Task UUID',
          },
        ],
        flags: [
          {
            name: '--lease-id',
            type: 'string',
            valueName: 'UUID',
            required: true,
            description: 'Active lease ID returned by claim',
          },
          {
            name: '--message',
            aliases: ['--checkpoint'],
            type: 'string',
            valueName: 'TEXT|@FILE|-',
            required: true,
            description: 'Checkpoint Markdown message (supports @file or -)',
          },
          STRICT_RUN_ID_FLAG,
        ],
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'checkpoint',
            params: {
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              task_id: 'positional:task-id',
              lease_id: 'flag:--lease-id',
              checkpoint: 'flag:--message',
              run_id: 'flag:--run-id',
            },
          },
        ],
      },
      {
        name: 'handoff',
        summary:
          'Save final checkpoint, route task to next role or human and stage, and release lease',
        positionals: [
          {
            name: 'task-id',
            required: true,
            description: 'Task UUID',
          },
        ],
        flags: [
          {
            name: '--lease-id',
            type: 'string',
            valueName: 'UUID',
            required: true,
            description: 'Active lease ID returned by claim',
          },
          {
            name: '--stage',
            aliases: ['--status'],
            type: 'string',
            valueName: 'STAGE',
            required: true,
            description: 'Destination board stage',
          },
          {
            name: '--message',
            aliases: ['--checkpoint'],
            type: 'string',
            valueName: 'TEXT|@FILE|-',
            description: 'Final handoff checkpoint Markdown (supports @file or -)',
          },
          {
            name: '--role',
            type: 'string',
            valueName: 'ROLE|null',
            nullable: true,
            description: 'Destination agent role',
          },
          {
            name: '--assignee',
            type: 'string',
            valueName: '@HANDLE|human|role',
            description: 'Route to human @handle, "human" (Any human), or "role"',
          },
          {
            name: '--assignee-kind',
            type: 'string',
            valueName: 'role|human',
            enum: ['role', 'human'],
            description: 'Explicit assignee kind: role or human',
          },
          {
            name: '--assignee-account-id',
            type: 'string',
            valueName: 'UUID|null',
            nullable: true,
            description: 'Specific active human member account UUID',
          },
          STRICT_RUN_ID_FLAG,
        ],
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'handoff',
            params: {
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              task_id: 'positional:task-id',
              lease_id: 'flag:--lease-id',
              status: 'flag:--stage',
              checkpoint: 'flag:--message',
              role: 'flag:--role',
              assignee_kind: 'flag:--assignee-kind',
              assignee_handle: 'flag:--assignee',
              assignee_account_id: 'flag:--assignee-account-id',
              run_id: 'flag:--run-id',
            },
          },
        ],
      },
      {
        name: 'archive',
        summary: 'Archive an unleased, non-human-assigned task with no unfinished dependents',
        positionals: [
          {
            name: 'task-id',
            required: true,
            description: 'Task UUID',
          },
        ],
        flags: [RUN_ID_FLAG],
        common: { project: true, board: true },
        mcpMappings: [
          {
            tool: 'archive_task',
            params: {
              project_id: 'resolved:project_id',
              board_id: 'resolved:board_id',
              task_id: 'positional:task-id',
              run_id: 'flag:--run-id',
            },
          },
        ],
      },
    ],
  },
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
            tool: 'manage_events',
            action: 'list',
            params: {
              action: 'derived',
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
            tool: 'manage_recurring_tasks',
            action: 'list',
            params: {
              action: 'derived',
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
              filename: 'flag:--filename',
              content_type: 'flag:--content-type',
              data_base64: 'derived',
            },
          },
        ],
      },
    ],
  },
]

export function getCommandGroupSpec(groupName: string): CommandGroupSpec {
  const found = CRUD_COMMAND_GROUPS.find((group) => group.name === groupName)
  if (!found) {
    throw new Error(`Unknown CRUD command group: ${groupName}`)
  }
  return found
}

export function getEffectiveFlags(spec: SubcommandSpec): FlagSpec[] {
  const out: FlagSpec[] = [...(spec.flags ?? [])]
  if (spec.common?.project) {
    out.push(PROJECT_SCOPE_FLAG)
  }
  if (spec.common?.board) {
    out.push(BOARD_SCOPE_FLAG)
  }
  out.push(...GLOBAL_CRUD_FLAGS)
  return out
}

function formatFlagLine(flag: FlagSpec): string {
  const names = [flag.name, ...(flag.aliases ?? [])].join(', ')
  const valuePart =
    flag.type === 'boolean' && flag.booleanValue !== 'optional'
      ? ''
      : flag.valueName
        ? ` ${flag.valueName}`
        : flag.type === 'boolean'
          ? ' [true|false]'
          : ' VALUE'
  const left = `  ${names}${valuePart}`
  const pad = Math.max(2, 30 - left.length)
  const reqSuffix = flag.required ? ' (required)' : ''
  return `${left}${' '.repeat(pad)}${flag.description}${reqSuffix}`
}

function formatPositionalsSignature(positionals: readonly PositionalSpec[] | undefined): string {
  if (!positionals || positionals.length === 0) {
    return ''
  }
  return positionals
    .map((pos) => {
      const suffix = pos.variadic ? '...' : ''
      return pos.required ? `<${pos.name}${suffix}>` : `[${pos.name}${suffix}]`
    })
    .join(' ')
}

export function formatSubcommandHelp(group: CommandGroupSpec, sub: SubcommandSpec): string {
  const cmdHead = sub.name ? `supersonic ${group.name} ${sub.name}` : `supersonic ${group.name}`
  const posSig = formatPositionalsSignature(sub.positionals)
  const usageLine = posSig ? `${cmdHead} ${posSig} [options]` : `${cmdHead} [options]`
  const lines: string[] = ['Usage:', `  ${usageLine}`, '', 'Description:', `  ${sub.summary}`]

  if (sub.positionals && sub.positionals.length > 0) {
    lines.push('', 'Arguments:')
    for (const pos of sub.positionals) {
      const left = `  ${pos.name}`
      const pad = Math.max(2, 20 - left.length)
      lines.push(`${left}${' '.repeat(pad)}${pos.description}`)
    }
  }

  const commandFlags = sub.flags ?? []
  const commonFlags: FlagSpec[] = []
  if (sub.common?.project) commonFlags.push(PROJECT_SCOPE_FLAG)
  if (sub.common?.board) commonFlags.push(BOARD_SCOPE_FLAG)
  commonFlags.push(...GLOBAL_CRUD_FLAGS)

  if (commandFlags.length > 0) {
    lines.push('', 'Options:')
    for (const flag of commandFlags) {
      lines.push(formatFlagLine(flag))
    }
  }

  lines.push('', commandFlags.length > 0 ? 'Common Options:' : 'Options:')
  for (const flag of commonFlags) {
    lines.push(formatFlagLine(flag))
  }
  lines.push('  -h, --help                  Show help')

  return `${lines.join('\n')}\n`
}

export function formatGroupHelp(group: CommandGroupSpec): string {
  if (group.leaf) {
    return formatSubcommandHelp(group, group.leaf)
  }
  const subs = group.subcommands ?? []
  const lines: string[] = [
    'Usage:',
    `  supersonic ${group.name} <subcommand> [options]`,
    '',
    'Description:',
    `  ${group.summary}`,
    '',
    'Subcommands:',
  ]

  for (const sub of subs) {
    const posSig = formatPositionalsSignature(sub.positionals)
    const left = `  ${sub.name}${posSig ? ` ${posSig}` : ''}`
    const pad = Math.max(2, 26 - left.length)
    lines.push(`${left}${' '.repeat(pad)}${sub.summary}`)
  }

  const hasProject = subs.some((s) => s.common?.project)
  const hasBoard = subs.some((s) => s.common?.board)
  lines.push('', 'Common Options:')
  if (hasProject) lines.push(formatFlagLine(PROJECT_SCOPE_FLAG))
  if (hasBoard) lines.push(formatFlagLine(BOARD_SCOPE_FLAG))
  for (const flag of GLOBAL_CRUD_FLAGS) {
    lines.push(formatFlagLine(flag))
  }
  lines.push(
    '  -h, --help                  Show help (or <subcommand> --help for subcommand flags)',
  )

  return `${lines.join('\n')}\n`
}

export interface ParsedCommandInput {
  readonly help: boolean
  readonly positionals: readonly string[]
  readonly strings: ReadonlyMap<string, string>
  readonly booleans: ReadonlyMap<string, boolean>
  readonly integers: ReadonlyMap<string, number | null>
  readonly stringArrays: ReadonlyMap<string, readonly string[]>
  readonly integerArrays: ReadonlyMap<string, readonly number[]>
  readonly rawJsonFlags: ReadonlyMap<string, string>
  readonly seenFlags: ReadonlySet<string>
}

function parseBoolToken(raw: string, flagName: string): boolean {
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false
  }
  throw new CliInputError(
    'invalid_boolean',
    `Invalid boolean value "${raw}" for ${flagName}. Expected true or false.`,
  )
}

function isBoolLiteral(raw: string): boolean {
  const normalized = raw.trim().toLowerCase()
  return (
    normalized === 'true' ||
    normalized === 'false' ||
    normalized === '1' ||
    normalized === '0' ||
    normalized === 'yes' ||
    normalized === 'no'
  )
}

function parseIntegerToken(raw: string, spec: FlagSpec): number | null {
  const trimmed = raw.trim()
  if (
    spec.nullable &&
    (trimmed === '' || trimmed.toLowerCase() === 'null' || trimmed.toLowerCase() === 'none')
  ) {
    return null
  }
  if (!/^-?\d+$/.test(trimmed)) {
    throw new CliInputError('invalid_integer', `Invalid integer "${raw}" for ${spec.name}.`)
  }
  const n = Number(trimmed)
  if (!Number.isSafeInteger(n)) {
    throw new CliInputError('invalid_integer', `Invalid integer "${raw}" for ${spec.name}.`)
  }
  if (spec.min !== undefined && n < spec.min) {
    throw new CliInputError(
      'invalid_integer',
      `Invalid value "${raw}" for ${spec.name}: must be >= ${String(spec.min)}.`,
    )
  }
  if (spec.max !== undefined && n > spec.max) {
    throw new CliInputError(
      'invalid_integer',
      `Invalid value "${raw}" for ${spec.name}: must be <= ${String(spec.max)}.`,
    )
  }
  return n
}

export function parseCommandArgs(
  spec: SubcommandSpec,
  args: readonly string[],
): ParsedCommandInput {
  const effectiveFlags = getEffectiveFlags(spec)
  const flagByToken = new Map<string, FlagSpec>()
  for (const flag of effectiveFlags) {
    flagByToken.set(flag.name, flag)
    for (const alias of flag.aliases ?? []) {
      flagByToken.set(alias, flag)
    }
  }

  const strings = new Map<string, string>()
  const booleans = new Map<string, boolean>()
  const integers = new Map<string, number | null>()
  const stringArrays = new Map<string, string[]>()
  const integerArrays = new Map<string, number[]>()
  const rawJsonFlags = new Map<string, string>()
  const seenFlags = new Set<string>()
  const positionals: string[] = []
  let help = false

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!

    if (token === '--') {
      positionals.push(...args.slice(i + 1))
      break
    }

    if (token === '-h' || token === '--help') {
      help = true
      continue
    }

    if (!token.startsWith('-') || token === '-') {
      positionals.push(token)
      continue
    }

    const eqIdx = token.indexOf('=')
    const rawName = eqIdx >= 0 ? token.slice(0, eqIdx) : token
    const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined

    const flagSpec = flagByToken.get(rawName)
    if (!flagSpec) {
      throw new CliInputError(
        'unknown_flag',
        `Unknown option "${rawName}". Run with --help to see supported options.`,
      )
    }

    seenFlags.add(flagSpec.name)

    if (flagSpec.type === 'boolean') {
      if (inlineValue !== undefined) {
        booleans.set(flagSpec.name, parseBoolToken(inlineValue, flagSpec.name))
      } else if (flagSpec.booleanValue === 'optional') {
        const next = args[i + 1]
        if (next !== undefined && isBoolLiteral(next)) {
          booleans.set(flagSpec.name, parseBoolToken(next, flagSpec.name))
          i += 1
        } else {
          booleans.set(flagSpec.name, true)
        }
      } else {
        booleans.set(flagSpec.name, true)
      }
      continue
    }

    let rawVal: string
    if (inlineValue !== undefined) {
      rawVal = inlineValue
    } else {
      const next = args[i + 1]
      if (next === undefined) {
        throw new CliInputError('missing_flag_value', `Missing value for ${rawName}.`)
      }
      rawVal = next
      i += 1
    }

    if (flagSpec.type === 'string') {
      if (flagSpec.enum && !flagSpec.enum.includes(rawVal)) {
        throw new CliInputError(
          'invalid_enum_value',
          `Invalid value "${rawVal}" for ${flagSpec.name}. Expected one of: ${flagSpec.enum.join(', ')}.`,
        )
      }
      strings.set(flagSpec.name, rawVal)
      continue
    }

    if (flagSpec.type === 'json') {
      rawJsonFlags.set(flagSpec.name, rawVal)
      continue
    }

    if (flagSpec.type === 'integer') {
      integers.set(flagSpec.name, parseIntegerToken(rawVal, flagSpec))
      continue
    }

    if (flagSpec.type === 'string[]') {
      const list = stringArrays.get(flagSpec.name) ?? []
      list.push(rawVal)
      stringArrays.set(flagSpec.name, list)
      continue
    }

    if (flagSpec.type === 'integer[]') {
      const parsedInt = parseIntegerToken(rawVal, { ...flagSpec, nullable: false })
      if (parsedInt === null) {
        throw new CliInputError(
          'invalid_integer',
          `Invalid integer "${rawVal}" for ${flagSpec.name}.`,
        )
      }
      const list = integerArrays.get(flagSpec.name) ?? []
      list.push(parsedInt)
      integerArrays.set(flagSpec.name, list)
    }
  }

  return {
    help,
    positionals,
    strings,
    booleans,
    integers,
    stringArrays,
    integerArrays,
    rawJsonFlags,
    seenFlags,
  }
}

export function splitGroupSubcommand(
  group: CommandGroupSpec,
  args: readonly string[],
): {
  readonly subcommand?: SubcommandSpec
  readonly remainingArgs: readonly string[]
  readonly showGroupHelp: boolean
} {
  if (group.leaf) {
    return {
      subcommand: group.leaf,
      remainingArgs: args,
      showGroupHelp: false,
    }
  }

  const subs = group.subcommands ?? []
  const subByName = new Map(subs.map((sub) => [sub.name, sub]))

  // Locate first non-flag positional (skipping leading global flags passed before subcommand,
  // such as `supersonic --project P tasks list --json` forwarded as `['--project', 'P', 'list', '--json']`).
  const globalValueFlags = new Set(['--project', '--board', '--server'])
  const globalBoolFlags = new Set(['--json', '--readonly'])
  let subIndex = -1

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!
    if (token === '-h' || token === '--help') {
      if (subIndex < 0) {
        return { remainingArgs: args, showGroupHelp: true }
      }
      break
    }
    if (token === '--') {
      break
    }
    if (token.startsWith('-')) {
      const eqIdx = token.indexOf('=')
      const name = eqIdx >= 0 ? token.slice(0, eqIdx) : token
      if (globalValueFlags.has(name) && eqIdx < 0) {
        i += 1
      } else if (!globalValueFlags.has(name) && !globalBoolFlags.has(name)) {
        // Unknown leading flag before any subcommand -> let caller report or show group help
        throw new CliInputError(
          'unknown_flag',
          `Unknown option "${name}" for "${group.name}". Run "supersonic ${group.name} --help" for usage.`,
        )
      }
      continue
    }
    subIndex = i
    break
  }

  if (subIndex < 0) {
    return { remainingArgs: args, showGroupHelp: true }
  }

  const rawSub = args[subIndex]!
  const matched = subByName.get(rawSub)
  if (!matched) {
    const available = subs.map((s) => s.name).join(', ')
    throw new CliInputError(
      'unknown_subcommand',
      `Unknown ${group.name} subcommand "${rawSub}". Available subcommands: ${available}.`,
    )
  }

  const remainingArgs = [...args.slice(0, subIndex), ...args.slice(subIndex + 1)]
  return {
    subcommand: matched,
    remainingArgs,
    showGroupHelp: false,
  }
}

export interface StdinReaderState {
  consumed: boolean
  firstFlag?: string
}

export function createStdinState(): StdinReaderState {
  return { consumed: false }
}

function readStreamUtf8(stream: Readable): Promise<string> {
  return new Promise((resolveText, rejectText) => {
    const chunks: string[] = []
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string | Buffer) => {
      chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
    })
    stream.once('end', () => {
      resolveText(chunks.join(''))
    })
    stream.once('error', rejectText)
  })
}

export async function loadTextInput(
  raw: string,
  flagName: string,
  stdin: Readable,
  stdinState: StdinReaderState,
): Promise<string> {
  if (raw === '-') {
    if (stdinState.consumed) {
      throw new CliInputError(
        'duplicate_stdin',
        `Cannot read stdin ("-") more than once in a single command (already used by ${stdinState.firstFlag ?? 'another flag'}, repeated by ${flagName}).`,
      )
    }
    stdinState.consumed = true
    stdinState.firstFlag = flagName
    return await readStreamUtf8(stdin)
  }

  if (raw.startsWith('@') && raw.length > 1) {
    const filePath = raw.slice(1)
    try {
      return await readFile(filePath, 'utf8')
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      throw new CliInputError(
        'file_read_error',
        `Failed to read ${flagName} file "${filePath}": ${reason}`,
      )
    }
  }

  return raw
}

export async function loadJsonInput(
  raw: string,
  flagName: string,
  stdin: Readable,
  stdinState: StdinReaderState,
): Promise<unknown> {
  const text = await loadTextInput(raw, flagName, stdin, stdinState)
  try {
    return JSON.parse(text) as unknown
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    throw new CliInputError('invalid_json', `Invalid JSON for ${flagName}: ${reason}`)
  }
}

export function parseNullableStringValue(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.toLowerCase() === 'null' || trimmed.toLowerCase() === 'none') {
    return null
  }
  return raw
}
