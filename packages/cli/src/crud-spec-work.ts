import {
  CURSOR_FLAG,
  EXTERNAL_IDENTITY_FLAGS,
  RUN_ID_FLAG,
  STRICT_RUN_ID_FLAG,
  type CommandGroupSpec,
} from './crud-spec-types'

export const WORK_CRUD_COMMAND_GROUPS: readonly CommandGroupSpec[] = [
  {
    name: 'projects',
    summary: 'List, create, rename, and inspect project context',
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
        name: 'rename',
        summary: 'Rename an active project (owners only)',
        flags: [
          {
            name: '--name',
            type: 'string',
            valueName: 'NAME',
            required: true,
            description: 'New project name',
          },
        ],
        common: { project: true },
        mcpMappings: [
          {
            tool: 'rename_project',
            params: {
              project_id: 'resolved:project_id',
              name: 'flag:--name',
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
          ...EXTERNAL_IDENTITY_FLAGS,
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
              external_source: 'flag:--external-source',
              external_project: 'flag:--external-project',
              external_id: 'flag:--external-id',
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
]
