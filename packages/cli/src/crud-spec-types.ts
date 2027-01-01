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

export const RUN_ID_FLAG: FlagSpec = {
  name: '--run-id',
  type: 'string',
  valueName: 'ID',
  description: 'Run ID for attribution or lease ownership (falls back to SUPERSONIC_RUN_ID)',
}

export const STRICT_RUN_ID_FLAG: FlagSpec = {
  name: '--run-id',
  type: 'string',
  valueName: 'ID',
  description: 'Run ID that holds the lease (required; falls back to SUPERSONIC_RUN_ID)',
}

export const CURSOR_FLAG: FlagSpec = {
  name: '--cursor',
  type: 'string',
  valueName: 'CURSOR',
  description: 'Pagination cursor',
}

export const EXTERNAL_IDENTITY_FLAGS: readonly FlagSpec[] = [
  {
    name: '--external-source',
    type: 'string',
    valueName: 'SOURCE',
    enum: ['vibe_kanban', 'linear', 'jira', 'notion', 'generic_csv', 'agent_migration'],
    description: 'External migration source for idempotent create',
  },
  {
    name: '--external-project',
    type: 'string',
    valueName: 'PROJECT',
    description: 'External migration project scope (<= 255 bytes)',
  },
  {
    name: '--external-id',
    type: 'string',
    valueName: 'ID',
    description: 'External migration record identifier (<= 120 bytes)',
  },
]

export const RECURRING_SCHEDULE_FLAGS: readonly FlagSpec[] = [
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
