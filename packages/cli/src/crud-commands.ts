import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Readable, Writable } from 'node:stream'
import {
  DEFAULT_SERVER_URL,
  RestApiError,
  SupersonicRestClient,
  findProjectConfigPath,
  loadCredential,
  loadUserConfig,
  normalizeServerUrl,
  parseSupersonicProjectConfig,
  resolveConfigDir,
  type LinkSearchKind,
  type PageRecord,
} from '@supersonic/core'
import { resolveProjectAndBoard, resolveProjectOnly } from './project-resolution'
import { isInteractiveTty } from './runner-wizard'

export interface CrudCommandResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface CrudRuntimeContext {
  cwd: string
  configDir?: string
  env: NodeJS.ProcessEnv
  stdin: Readable
  stdout: Writable
  signal?: AbortSignal
}

export const PROJECTS_HELP_TEXT = `Usage:
  supersonic projects list [options]

Options:
  --json         Output machine-readable JSON
  --server URL   Override Supersonic server URL
  -h, --help     Show help for projects
`

export const BOARDS_HELP_TEXT = `Usage:
  supersonic boards <list|open> [options]

Subcommands:
  list           List active boards in a project (--include-archived)
  open [id]      Open a board and show its workflow, roles, stages, and role guidance

Options:
  --project ID        Override project ID
  --board ID          Override board ID (for open)
  --include-archived  Include archived boards (for list)
  --json              Output machine-readable JSON
  --server URL        Override Supersonic server URL
  -h, --help          Show help for boards
`

export const TASKS_HELP_TEXT = `Usage:
  supersonic tasks <subcommand> [options]

Subcommands:
  list           List board tasks (--stage, --role, --assignee, --leased, --claimable, --format, --cursor)
  read <id>      Read task details, checkpoint, prerequisites, and history (--cursor)
  create         Create a task (--title, --description, --stage, --role, --assignee, --due-date)
  update <id>    Update an unleased task (--title, --description, --stage, --role, --assignee, --due-date)
  claim [id]     Claim a specific task by ID or the next eligible task for --role
  renew <id>     Extend an active lease (--lease-id, --run-id)
  checkpoint <id> Record progress on a leased task (--lease-id, --message, --run-id)
  handoff <id>   Hand off a leased task to the next stage/role or human (--lease-id, --stage, --message, --role, --assignee)
  archive <id>   Archive an unleased task

Common Options:
  --project ID   Override project ID
  --board ID     Override board ID
  --json         Output machine-readable JSON (strictly non-interactive; structured JSON errors)
  --server URL   Override Supersonic server URL
  -h, --help     Show help for tasks
`

export const DOCS_HELP_TEXT = `Usage:
  supersonic docs <subcommand> [options]

Subcommands:
  list           List project pages (--include-archived, --cursor)
  read <id>      Read a document snapshot or 1-based line range (--first N --last M)
  create         Create a blank page (--title, --parent-id)
  patch <id>     Patch 1-based lines with revision CAS (--base-revision N --first N --last M --replacement TEXT|--file PATH)
  update <id>    Rename, move, archive, or restore a page (--title --base-title | --parent-id --base-location | --archive --confirm | --restore)

Common Options:
  --project ID   Override project ID
  --json         Output machine-readable JSON (strictly non-interactive; structured JSON errors)
  --server URL   Override Supersonic server URL
  -h, --help     Show help for docs
`

export const SEARCH_HELP_TEXT = `Usage:
  supersonic search <query> [options]

Options:
  --kind KIND    Filter results: all (default), document, or task
  --cursor CUR   Pagination cursor
  --project ID   Override project ID
  --json         Output machine-readable JSON
  --server URL   Override Supersonic server URL
  -h, --help     Show help for search
`

interface ParsedCliArgs {
  flags: Set<string>
  values: Map<string, string>
  positionals: string[]
}

const VALUE_FLAGS = new Set([
  '--project',
  '--board',
  '--server',
  '--stage',
  '--status',
  '--role',
  '--assignee',
  '--assignee-kind',
  '--leased',
  '--include-completed',
  '--format',
  '--cursor',
  '--title',
  '--base-title',
  '--description',
  '--due-date',
  '--lease-id',
  '--run-id',
  '--message',
  '--checkpoint',
  '--first',
  '--last',
  '--base-revision',
  '--replacement',
  '--file',
  '--parent-id',
  '--base-location',
  '--before-id',
  '--kind',
])

function parseCrudArgs(args: string[]): ParsedCliArgs {
  const flags = new Set<string>()
  const values = new Map<string, string>()
  const positionals: string[] = []

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!
    if (token === '--') {
      positionals.push(...args.slice(i + 1))
      break
    }
    if (token.startsWith('--') && token.includes('=')) {
      const eqIdx = token.indexOf('=')
      const key = token.slice(0, eqIdx)
      const val = token.slice(eqIdx + 1)
      flags.add(key)
      values.set(key, val)
      continue
    }
    if (VALUE_FLAGS.has(token)) {
      const next = args[i + 1]
      if (next === undefined) {
        throw new CliInputError('missing_flag_value', `Missing value for ${token}`)
      }
      flags.add(token)
      values.set(token, next)
      i += 1
      continue
    }
    if (token.startsWith('-')) {
      flags.add(token)
      continue
    }
    positionals.push(token)
  }

  return { flags, values, positionals }
}

class CliInputError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'CliInputError'
    this.code = code
  }
}

function formatErrorResult(err: unknown, jsonMode: boolean): CrudCommandResult {
  if (err instanceof RestApiError) {
    if (jsonMode) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${JSON.stringify(
          {
            error: {
              code: err.code,
              message: err.message,
              status: err.status,
              ...(err.details ? { details: err.details } : {}),
            },
          },
          null,
          2,
        )}\n`,
      }
    }
    return { exitCode: 1, stdout: '', stderr: `${err.message}\n` }
  }

  if (err instanceof CliInputError) {
    if (jsonMode) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${JSON.stringify({ error: { code: err.code, message: err.message } }, null, 2)}\n`,
      }
    }
    return { exitCode: 1, stdout: '', stderr: `${err.message}\n` }
  }

  const message = err instanceof Error ? err.message : String(err)
  if (jsonMode) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `${JSON.stringify({ error: { code: 'cli_error', message } }, null, 2)}\n`,
    }
  }
  return { exitCode: 1, stdout: '', stderr: `${message}\n` }
}

function parseBoolArg(raw: string | undefined, flagName: string): boolean | undefined {
  if (raw === undefined) {
    return undefined
  }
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

function parsePositiveIntArg(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) {
    return undefined
  }
  if (!/^\d+$/.test(raw.trim())) {
    throw new CliInputError('invalid_integer', `Invalid positive integer "${raw}" for ${flagName}.`)
  }
  const n = Number(raw.trim())
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new CliInputError('invalid_integer', `Invalid positive integer "${raw}" for ${flagName}.`)
  }
  return n
}

function parseNonNegativeIntArg(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) {
    return undefined
  }
  if (!/^\d+$/.test(raw.trim())) {
    throw new CliInputError(
      'invalid_integer',
      `Invalid non-negative integer "${raw}" for ${flagName}.`,
    )
  }
  const n = Number(raw.trim())
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new CliInputError(
      'invalid_integer',
      `Invalid non-negative integer "${raw}" for ${flagName}.`,
    )
  }
  return n
}

function createAuthenticatedRestClient(
  ctx: CrudRuntimeContext,
  serverOverride?: string,
): { client: SupersonicRestClient; serverUrl: string } {
  const configDir = ctx.configDir ?? resolveConfigDir(ctx.env)
  const cred = loadCredential(configDir)
  if (!cred) {
    throw new CliInputError('not_authenticated', 'Not signed in. Run "supersonic login" first.')
  }
  const userConfig = loadUserConfig(configDir)
  const projectConfigPath = findProjectConfigPath(ctx.cwd)
  const projectConfig = projectConfigPath
    ? parseSupersonicProjectConfig(readFileSync(projectConfigPath, 'utf8'))
    : undefined
  const serverUrl = normalizeServerUrl(
    serverOverride ??
      projectConfig?.server_url ??
      cred.server_url ??
      userConfig.server_url ??
      DEFAULT_SERVER_URL,
  )
  return {
    client: new SupersonicRestClient({ serverUrl, token: cred.access_token }),
    serverUrl,
  }
}

function parseTaskAssigneeArgs(
  rawAssignee: string | undefined,
  explicitAssigneeKind: string | undefined,
): { assignee_kind?: 'role' | 'human'; assignee_handle?: string } {
  let assigneeKind: 'role' | 'human' | undefined
  let assigneeHandle: string | undefined

  if (explicitAssigneeKind !== undefined) {
    if (explicitAssigneeKind !== 'role' && explicitAssigneeKind !== 'human') {
      throw new CliInputError(
        'invalid_assignee_kind',
        `Invalid --assignee-kind "${explicitAssigneeKind}". Expected "role" or "human".`,
      )
    }
    assigneeKind = explicitAssigneeKind
  }

  if (rawAssignee !== undefined) {
    const trimmed = rawAssignee.trim()
    if (trimmed === 'role' || trimmed === 'human') {
      assigneeKind = trimmed
    } else if (trimmed.length > 0) {
      assigneeKind = 'human'
      assigneeHandle = trimmed.replace(/^@/, '')
    }
  }

  return {
    ...(assigneeKind !== undefined ? { assignee_kind: assigneeKind } : {}),
    ...(assigneeHandle !== undefined ? { assignee_handle: assigneeHandle } : {}),
  }
}

function collectActiveSubtreeIds(pages: readonly PageRecord[], rootId: string): string[] {
  const activePages = pages.filter((page) => !page.archive_root_id)
  const childrenByParent = new Map<string, string[]>()
  for (const page of activePages) {
    if (page.parent_id) {
      const siblings = childrenByParent.get(page.parent_id)
      if (siblings) {
        siblings.push(page.id)
      } else {
        childrenByParent.set(page.parent_id, [page.id])
      }
    }
  }
  const result: string[] = []
  const visited = new Set<string>()
  const queue: string[] = [rootId]
  while (queue.length > 0) {
    const current = queue.shift()!
    if (visited.has(current)) {
      continue
    }
    visited.add(current)
    result.push(current)
    const children = childrenByParent.get(current)
    if (children) {
      queue.push(...children)
    }
  }
  return result
}

function resolveRunId(parsed: ParsedCliArgs, env: NodeJS.ProcessEnv): string {
  const explicit = parsed.values.get('--run-id')?.trim()
  if (explicit) {
    return explicit
  }
  const fromEnv = env['SUPERSONIC_RUN_ID']?.trim()
  if (fromEnv) {
    return fromEnv
  }
  return randomUUID()
}

function isHelpRequested(args: string[], parsed: ParsedCliArgs): boolean {
  return args.length === 0 || parsed.flags.has('-h') || parsed.flags.has('--help')
}

export async function runProjectsCommand(
  args: string[],
  ctx: CrudRuntimeContext,
): Promise<CrudCommandResult> {
  const jsonHint = args.includes('--json')
  try {
    const parsed = parseCrudArgs(args)
    if (isHelpRequested(args, parsed)) {
      return { exitCode: 0, stdout: PROJECTS_HELP_TEXT, stderr: '' }
    }
    const subcommand = parsed.positionals[0]
    if (subcommand !== 'list') {
      throw new CliInputError(
        'unknown_subcommand',
        `Unknown projects subcommand "${subcommand ?? ''}". Use "supersonic projects list".`,
      )
    }

    const jsonMode = parsed.flags.has('--json')
    const { client, serverUrl } = createAuthenticatedRestClient(ctx, parsed.values.get('--server'))
    const projects = await client.listProjects(ctx.signal)

    if (jsonMode) {
      return {
        exitCode: 0,
        stdout: `${JSON.stringify({ server_url: serverUrl, projects }, null, 2)}\n`,
        stderr: '',
      }
    }

    if (projects.length === 0) {
      return { exitCode: 0, stdout: 'No active projects found.\n', stderr: '' }
    }
    const lines = projects.map(
      (project) => `${project.name} (${project.id})${project.archived ? ' [archived]' : ''}`,
    )
    return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
  } catch (err) {
    return formatErrorResult(err, jsonHint)
  }
}

export async function runBoardsCommand(
  args: string[],
  ctx: CrudRuntimeContext,
): Promise<CrudCommandResult> {
  const jsonHint = args.includes('--json')
  try {
    const parsed = parseCrudArgs(args)
    if (isHelpRequested(args, parsed)) {
      return { exitCode: 0, stdout: BOARDS_HELP_TEXT, stderr: '' }
    }
    const subcommand = parsed.positionals[0]
    const jsonMode = parsed.flags.has('--json')
    const interactive = !jsonMode && isInteractiveTty(ctx.stdin, ctx.stdout)

    if (subcommand === 'list') {
      const { client, serverUrl } = createAuthenticatedRestClient(
        ctx,
        parsed.values.get('--server'),
      )
      const projectIdArg = parsed.values.get('--project')
      const resolved = await resolveProjectOnly({
        client,
        cwd: ctx.cwd,
        ...(projectIdArg ? { projectIdArg } : {}),
        interactive,
        jsonMode,
        input: ctx.stdin,
        output: ctx.stdout,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
      const includeArchived = parsed.flags.has('--include-archived')
      const boardList = await client.listBoardOptions(resolved.projectId, ctx.signal)

      if (jsonMode) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify(
            {
              server_url: serverUrl,
              project_id: resolved.projectId,
              boards: boardList.boards,
              ...(includeArchived ? { archived_boards: boardList.archivedBoards } : {}),
            },
            null,
            2,
          )}\n`,
          stderr: '',
        }
      }

      const lines = boardList.boards.map((board) => `${board.name} [${board.key}] (${board.id})`)
      if (includeArchived) {
        for (const board of boardList.archivedBoards) {
          lines.push(`${board.name} [${board.key}] (${board.id}) [archived]`)
        }
      }
      return {
        exitCode: 0,
        stdout: lines.length > 0 ? `${lines.join('\n')}\n` : 'No boards found.\n',
        stderr: '',
      }
    }

    if (subcommand === 'open') {
      const { client } = createAuthenticatedRestClient(ctx, parsed.values.get('--server'))
      const projectIdArg = parsed.values.get('--project')
      const boardIdArg = parsed.values.get('--board') ?? parsed.positionals[1]
      const resolved = await resolveProjectAndBoard({
        client,
        cwd: ctx.cwd,
        ...(projectIdArg ? { projectIdArg } : {}),
        ...(boardIdArg ? { boardIdArg } : {}),
        interactive,
        jsonMode,
        input: ctx.stdin,
        output: ctx.stdout,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
      const board = await client.openBoard(resolved.projectId, resolved.boardId, ctx.signal)

      if (jsonMode) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({ project_id: resolved.projectId, board }, null, 2)}\n`,
          stderr: '',
        }
      }

      const lines = [
        `${board.name} [${board.key}] (${board.id})`,
        `Roles: ${board.roles.join(', ') || 'none'}`,
        `Stages: ${board.stage_order.join(' -> ') || 'none'}`,
      ]
      return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
    }

    throw new CliInputError(
      'unknown_subcommand',
      `Unknown boards subcommand "${subcommand ?? ''}". Use "list" or "open".`,
    )
  } catch (err) {
    return formatErrorResult(err, jsonHint)
  }
}

export async function runTasksCommand(
  args: string[],
  ctx: CrudRuntimeContext,
): Promise<CrudCommandResult> {
  const jsonHint = args.includes('--json')
  try {
    const parsed = parseCrudArgs(args)
    if (isHelpRequested(args, parsed)) {
      return { exitCode: 0, stdout: TASKS_HELP_TEXT, stderr: '' }
    }
    const subcommand = parsed.positionals[0]
    const jsonMode = parsed.flags.has('--json')
    const interactive = !jsonMode && isInteractiveTty(ctx.stdin, ctx.stdout)
    const { client, serverUrl } = createAuthenticatedRestClient(ctx, parsed.values.get('--server'))
    const projectIdArg = parsed.values.get('--project')
    const boardIdArg = parsed.values.get('--board')

    const resolved = await resolveProjectAndBoard({
      client,
      cwd: ctx.cwd,
      ...(projectIdArg ? { projectIdArg } : {}),
      ...(boardIdArg ? { boardIdArg } : {}),
      interactive,
      jsonMode,
      input: ctx.stdin,
      output: ctx.stdout,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    })

    if (subcommand === 'list') {
      const stage = parsed.values.get('--stage')
      const role = parsed.values.get('--role')
      const rawAssignee = parsed.values.get('--assignee')
      const explicitAssigneeKind = parsed.values.get('--assignee-kind')
      const leased = parseBoolArg(parsed.values.get('--leased'), '--leased')
      const includeCompleted = parseBoolArg(
        parsed.values.get('--include-completed'),
        '--include-completed',
      )
      const claimableOnly = parsed.flags.has('--claimable') ? true : undefined
      const cursor = parsed.values.get('--cursor')
      const rawFormat = parsed.values.get('--format')
      let format: 'full' | 'compact' | undefined
      if (rawFormat !== undefined) {
        if (rawFormat !== 'full' && rawFormat !== 'compact') {
          throw new CliInputError(
            'invalid_format',
            `Invalid --format "${rawFormat}". Expected "full" or "compact".`,
          )
        }
        format = rawFormat
      }

      const parsedAssignee = parseTaskAssigneeArgs(rawAssignee, explicitAssigneeKind)
      const assigneeKind = parsedAssignee.assignee_kind
      const assigneeHandleFilter = parsedAssignee.assignee_handle?.toLowerCase()

      const listOptions = {
        ...(stage !== undefined ? { stage } : {}),
        ...(role !== undefined ? { role } : {}),
        ...(assigneeKind !== undefined ? { assigneeKind } : {}),
        ...(leased !== undefined ? { leased } : {}),
        ...(claimableOnly !== undefined ? { claimableOnly } : {}),
        ...(includeCompleted !== undefined ? { includeCompleted } : {}),
        ...(format !== undefined ? { format } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      }

      if (cursor !== undefined) {
        const page = await client.listTasksPage(resolved.projectId, resolved.boardId, {
          ...listOptions,
          cursor,
        })
        const items = assigneeHandleFilter
          ? page.items.filter(
              (item) =>
                item.assignee_handle?.replace(/^@/, '').toLowerCase() === assigneeHandleFilter,
            )
          : page.items

        if (jsonMode) {
          return {
            exitCode: 0,
            stdout: `${JSON.stringify(
              {
                server_url: serverUrl,
                project_id: resolved.projectId,
                board: page.board,
                items,
                next: page.next ?? null,
                ...(page.total !== undefined ? { total: page.total } : {}),
              },
              null,
              2,
            )}\n`,
            stderr: '',
          }
        }

        const lines = items.map(
          (task) =>
            `${task.key} [${task.status}] ${task.title}${task.role ? ` (${task.role})` : ''}`,
        )
        return {
          exitCode: 0,
          stdout: lines.length > 0 ? `${lines.join('\n')}\n` : 'No tasks found.\n',
          stderr: '',
        }
      }

      const snapshot = await client.listTasks(resolved.projectId, resolved.boardId, listOptions)
      const items = assigneeHandleFilter
        ? snapshot.tasks.filter(
            (item) =>
              item.assignee_handle?.replace(/^@/, '').toLowerCase() === assigneeHandleFilter,
          )
        : snapshot.tasks

      if (jsonMode) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify(
            {
              server_url: serverUrl,
              project_id: resolved.projectId,
              board: snapshot.board,
              items,
              next: null,
            },
            null,
            2,
          )}\n`,
          stderr: '',
        }
      }

      const lines = items.map(
        (task) => `${task.key} [${task.status}] ${task.title}${task.role ? ` (${task.role})` : ''}`,
      )
      return {
        exitCode: 0,
        stdout: lines.length > 0 ? `${lines.join('\n')}\n` : 'No tasks found.\n',
        stderr: '',
      }
    }

    if (subcommand === 'read') {
      const taskId = parsed.positionals[1]
      if (!taskId) {
        throw new CliInputError('missing_task_id', 'Usage: supersonic tasks read <task-id>')
      }
      const cursor = parsed.values.get('--cursor')
      const detail = await client.readTask(resolved.projectId, resolved.boardId, taskId, {
        ...(cursor !== undefined ? { cursor } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(detail, null, 2)}\n`, stderr: '' }
      }
      const lines = [
        `${detail.task.key}: ${detail.task.title}`,
        `Status: ${detail.task.status}`,
        ...(detail.task.role ? [`Role: ${detail.task.role}`] : []),
        ...(detail.task.checkpoint ? [`Checkpoint: ${detail.task.checkpoint}`] : []),
      ]
      return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
    }

    if (subcommand === 'create') {
      const title = parsed.values.get('--title')?.trim()
      if (!title) {
        throw new CliInputError(
          'missing_title',
          'Missing required --title flag for "supersonic tasks create".',
        )
      }
      const description = parsed.values.get('--description')
      const stage = parsed.values.get('--stage') ?? parsed.values.get('--status')
      const role = parsed.values.get('--role')
      const assignee = parsed.values.get('--assignee')
      const assigneeKind = parsed.values.get('--assignee-kind')
      const parsedAssignee = parseTaskAssigneeArgs(assignee, assigneeKind)
      const dueDate = parsed.values.get('--due-date')
      const runId = parsed.values.get('--run-id')

      const result = await client.createTask(
        resolved.projectId,
        {
          board_id: resolved.boardId,
          title,
          ...(description !== undefined ? { description } : {}),
          ...(stage !== undefined ? { status: stage } : {}),
          ...(role !== undefined ? { role } : {}),
          ...parsedAssignee,
          ...(dueDate !== undefined ? { due_date: dueDate } : {}),
          ...(runId !== undefined ? { run_id: runId } : {}),
        },
        ctx.signal,
      )

      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      const createdKey = result.task?.key ?? result.task_id ?? result.id ?? 'created'
      return { exitCode: 0, stdout: `Created task ${createdKey}\n`, stderr: '' }
    }

    if (subcommand === 'update') {
      const taskId = parsed.positionals[1]
      if (!taskId) {
        throw new CliInputError('missing_task_id', 'Usage: supersonic tasks update <task-id> [...]')
      }
      const title = parsed.values.get('--title')
      const description = parsed.values.get('--description')
      const stage = parsed.values.get('--stage') ?? parsed.values.get('--status')
      const role = parsed.values.get('--role')
      const assignee = parsed.values.get('--assignee')
      const assigneeKind = parsed.values.get('--assignee-kind')
      const parsedAssignee = parseTaskAssigneeArgs(assignee, assigneeKind)
      const dueDate = parsed.values.get('--due-date')
      const runId = parsed.values.get('--run-id')

      const hasEditField =
        title !== undefined ||
        description !== undefined ||
        stage !== undefined ||
        role !== undefined ||
        assignee !== undefined ||
        assigneeKind !== undefined

      if (!hasEditField && dueDate === undefined) {
        throw new CliInputError(
          'missing_update_fields',
          'Provide at least one field to update (--title, --description, --stage, --role, --assignee, or --due-date).',
        )
      }

      let result: Record<string, unknown> = {}
      if (hasEditField) {
        result = await client.editTask(
          resolved.projectId,
          taskId,
          {
            board_id: resolved.boardId,
            ...(title !== undefined ? { title } : {}),
            ...(description !== undefined ? { description } : {}),
            ...(stage !== undefined ? { status: stage } : {}),
            ...(role !== undefined ? { role } : {}),
            ...parsedAssignee,
            ...(runId !== undefined ? { run_id: runId } : {}),
          },
          ctx.signal,
        )
      }
      if (dueDate !== undefined) {
        result = await client.setTaskDeadline(
          resolved.projectId,
          taskId,
          {
            board_id: resolved.boardId,
            due_date:
              dueDate.trim().toLowerCase() === 'none' || dueDate.trim() === '' ? null : dueDate,
          },
          ctx.signal,
        )
      }

      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return { exitCode: 0, stdout: `Updated task ${taskId}\n`, stderr: '' }
    }

    if (subcommand === 'claim') {
      const taskId = parsed.positionals[1]
      const role = parsed.values.get('--role')
      const runId = resolveRunId(parsed, ctx.env)

      const result = taskId
        ? await client.claimTask(resolved.projectId, resolved.boardId, taskId, runId, ctx.signal)
        : (() => {
            if (!role) {
              throw new CliInputError(
                'missing_role_or_task_id',
                'Pass a <task-id> or --role <role> to "supersonic tasks claim".',
              )
            }
            return client.claimNext(resolved.projectId, resolved.boardId, role, runId, ctx.signal)
          })()

      const claimResult = await result
      if (jsonMode) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({ ...claimResult, run_id: claimResult.run_id ?? runId }, null, 2)}\n`,
          stderr: '',
        }
      }
      const key = claimResult.task?.key ?? taskId ?? 'none'
      return {
        exitCode: 0,
        stdout: `Claim outcome: ${claimResult.outcome ?? 'ok'} (task: ${key}, run_id: ${runId})\n`,
        stderr: '',
      }
    }

    if (subcommand === 'renew') {
      const taskId = parsed.positionals[1]
      const leaseId = parsed.values.get('--lease-id')
      if (!taskId || !leaseId) {
        throw new CliInputError(
          'missing_required_args',
          'Usage: supersonic tasks renew <task-id> --lease-id <uuid> [--run-id <uuid>]',
        )
      }
      const runId = resolveRunId(parsed, ctx.env)
      const result = await client.renewLease(
        resolved.projectId,
        taskId,
        { board_id: resolved.boardId, lease_id: leaseId, run_id: runId },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return { exitCode: 0, stdout: `Renewed lease on task ${taskId}\n`, stderr: '' }
    }

    if (subcommand === 'checkpoint') {
      const taskId = parsed.positionals[1]
      const leaseId = parsed.values.get('--lease-id')
      const message = parsed.values.get('--message') ?? parsed.values.get('--checkpoint')
      if (!taskId || !leaseId || message === undefined) {
        throw new CliInputError(
          'missing_required_args',
          'Usage: supersonic tasks checkpoint <task-id> --lease-id <uuid> --message <text> [--run-id <uuid>]',
        )
      }
      const runId = resolveRunId(parsed, ctx.env)
      const result = await client.checkpointTask(
        resolved.projectId,
        taskId,
        { board_id: resolved.boardId, lease_id: leaseId, run_id: runId, checkpoint: message },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return { exitCode: 0, stdout: `Recorded checkpoint on task ${taskId}\n`, stderr: '' }
    }

    if (subcommand === 'handoff') {
      const taskId = parsed.positionals[1]
      const leaseId = parsed.values.get('--lease-id')
      const stage = parsed.values.get('--stage') ?? parsed.values.get('--status')
      const message = parsed.values.get('--message') ?? parsed.values.get('--checkpoint') ?? ''
      if (!taskId || !leaseId || !stage) {
        throw new CliInputError(
          'missing_required_args',
          'Usage: supersonic tasks handoff <task-id> --lease-id <uuid> --stage <stage> --message <text> [--role <role> | --assignee <handle>]',
        )
      }
      const runId = resolveRunId(parsed, ctx.env)
      const role = parsed.values.get('--role')
      const assignee = parsed.values.get('--assignee')
      const assigneeKind = parsed.values.get('--assignee-kind')
      const parsedAssignee = parseTaskAssigneeArgs(assignee, assigneeKind)

      const result = await client.handoffTask(
        resolved.projectId,
        taskId,
        {
          board_id: resolved.boardId,
          lease_id: leaseId,
          run_id: runId,
          status: stage,
          checkpoint: message,
          ...(role !== undefined ? { role } : {}),
          ...parsedAssignee,
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return { exitCode: 0, stdout: `Handed off task ${taskId} to ${stage}\n`, stderr: '' }
    }

    if (subcommand === 'archive') {
      const taskId = parsed.positionals[1]
      if (!taskId) {
        throw new CliInputError('missing_task_id', 'Usage: supersonic tasks archive <task-id>')
      }
      const runId = parsed.values.get('--run-id')
      const result = await client.archiveTask(
        resolved.projectId,
        taskId,
        {
          board_id: resolved.boardId,
          ...(runId !== undefined ? { run_id: runId } : {}),
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return { exitCode: 0, stdout: `Archived task ${taskId}\n`, stderr: '' }
    }

    throw new CliInputError(
      'unknown_subcommand',
      `Unknown tasks subcommand "${subcommand ?? ''}". Use list, read, create, update, claim, renew, checkpoint, handoff, or archive.`,
    )
  } catch (err) {
    return formatErrorResult(err, jsonHint)
  }
}

export async function runDocsCommand(
  args: string[],
  ctx: CrudRuntimeContext,
): Promise<CrudCommandResult> {
  const jsonHint = args.includes('--json')
  try {
    const parsed = parseCrudArgs(args)
    if (isHelpRequested(args, parsed)) {
      return { exitCode: 0, stdout: DOCS_HELP_TEXT, stderr: '' }
    }
    const subcommand = parsed.positionals[0]
    const jsonMode = parsed.flags.has('--json')
    const interactive = !jsonMode && isInteractiveTty(ctx.stdin, ctx.stdout)
    const { client, serverUrl } = createAuthenticatedRestClient(ctx, parsed.values.get('--server'))
    const projectIdArg = parsed.values.get('--project')

    const resolved = await resolveProjectOnly({
      client,
      cwd: ctx.cwd,
      ...(projectIdArg ? { projectIdArg } : {}),
      interactive,
      jsonMode,
      input: ctx.stdin,
      output: ctx.stdout,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    })

    if (subcommand === 'list') {
      const includeArchived = parsed.flags.has('--include-archived')
      const cursor = parsed.values.get('--cursor')

      if (cursor !== undefined) {
        const page = await client.listPagesPage(resolved.projectId, {
          cursor,
          ...(includeArchived ? { includeArchived: true } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        })
        if (jsonMode) {
          return {
            exitCode: 0,
            stdout: `${JSON.stringify(
              {
                server_url: serverUrl,
                project_id: resolved.projectId,
                items: page.items,
                next: page.next ?? null,
              },
              null,
              2,
            )}\n`,
            stderr: '',
          }
        }
        const lines = page.items.map((item) => `${item.title} (${item.id})`)
        return {
          exitCode: 0,
          stdout: lines.length > 0 ? `${lines.join('\n')}\n` : 'No pages found.\n',
          stderr: '',
        }
      }

      const items = await client.listPages(resolved.projectId, {
        ...(includeArchived ? { includeArchived: true } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
      if (jsonMode) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify(
            {
              server_url: serverUrl,
              project_id: resolved.projectId,
              items,
              next: null,
            },
            null,
            2,
          )}\n`,
          stderr: '',
        }
      }
      const lines = items.map((item) => `${item.title} (${item.id})`)
      return {
        exitCode: 0,
        stdout: lines.length > 0 ? `${lines.join('\n')}\n` : 'No pages found.\n',
        stderr: '',
      }
    }

    if (subcommand === 'read') {
      const docId = parsed.positionals[1]
      if (!docId) {
        throw new CliInputError(
          'missing_doc_id',
          'Usage: supersonic docs read <doc-id> [--first N --last M]',
        )
      }
      const first = parsePositiveIntArg(parsed.values.get('--first'), '--first')
      const last = parsePositiveIntArg(parsed.values.get('--last'), '--last')

      if ((first !== undefined) !== (last !== undefined)) {
        throw new CliInputError(
          'incomplete_line_range',
          'Both --first and --last must be provided together when reading a line range.',
        )
      }

      if (first !== undefined && last !== undefined) {
        if (last < first) {
          throw new CliInputError(
            'invalid_line_range',
            '--last must be greater than or equal to --first.',
          )
        }
        const passage = await client.readDocumentPassage(
          resolved.projectId,
          docId,
          first,
          last,
          ctx.signal,
        )
        if (jsonMode) {
          return {
            exitCode: 0,
            stdout: `${JSON.stringify({ server_url: serverUrl, project_id: resolved.projectId, ...passage }, null, 2)}\n`,
            stderr: '',
          }
        }
        const body =
          passage.text ?? passage.markdown ?? (passage.lines ? passage.lines.join('\n') : '')
        return { exitCode: 0, stdout: `${body}\n`, stderr: '' }
      }

      const doc = await client.readDocument(resolved.projectId, docId, ctx.signal)
      if (jsonMode) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({ server_url: serverUrl, project_id: resolved.projectId, ...doc }, null, 2)}\n`,
          stderr: '',
        }
      }
      return { exitCode: 0, stdout: `${doc.markdown}\n`, stderr: '' }
    }

    if (subcommand === 'create') {
      const title = parsed.values.get('--title')?.trim()
      if (!title) {
        throw new CliInputError(
          'missing_title',
          'Missing required --title flag for "supersonic docs create".',
        )
      }
      const parentId = parsed.values.get('--parent-id')
      const runId = parsed.values.get('--run-id')
      const page = await client.createPage(
        resolved.projectId,
        {
          title,
          ...(parentId !== undefined ? { parent_id: parentId } : {}),
          ...(runId !== undefined ? { run_id: runId } : {}),
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(page, null, 2)}\n`, stderr: '' }
      }
      return { exitCode: 0, stdout: `Created page "${page.title}" (${page.id})\n`, stderr: '' }
    }

    if (subcommand === 'patch') {
      const docId = parsed.positionals[1]
      const baseRevision = parseNonNegativeIntArg(
        parsed.values.get('--base-revision'),
        '--base-revision',
      )
      const first = parsePositiveIntArg(parsed.values.get('--first'), '--first')
      const last = parsePositiveIntArg(parsed.values.get('--last'), '--last')
      const filePath = parsed.values.get('--file')
      const replacement =
        filePath !== undefined ? readFileSync(filePath, 'utf8') : parsed.values.get('--replacement')

      if (
        !docId ||
        baseRevision === undefined ||
        first === undefined ||
        last === undefined ||
        replacement === undefined
      ) {
        throw new CliInputError(
          'missing_required_args',
          'Usage: supersonic docs patch <doc-id> --base-revision <n> --first <n> --last <n> (--replacement <text> | --file <path>)',
        )
      }
      if (last < first) {
        throw new CliInputError(
          'invalid_line_range',
          '--last must be greater than or equal to --first.',
        )
      }
      const runId = parsed.values.get('--run-id')
      const updated = await client.patchDocumentPassage(
        resolved.projectId,
        docId,
        {
          base_revision: baseRevision,
          first,
          last,
          replacement,
          ...(runId !== undefined ? { run_id: runId } : {}),
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(updated, null, 2)}\n`, stderr: '' }
      }
      return {
        exitCode: 0,
        stdout: `Patched document ${updated.id} to revision ${String(updated.revision)}\n`,
        stderr: '',
      }
    }

    if (subcommand === 'update') {
      const docId = parsed.positionals[1]
      if (!docId) {
        throw new CliInputError(
          'missing_doc_id',
          'Usage: supersonic docs update <doc-id> [--title NEW --base-title OLD | --parent-id ID --base-location LOC | --archive --confirm | --restore]',
        )
      }
      const runId = parsed.values.get('--run-id')

      if (parsed.flags.has('--archive')) {
        const confirmed = parsed.flags.has('--confirm')
        if (!confirmed) {
          throw new CliInputError(
            'confirmation_required',
            'Archiving a page subtree requires --confirm.',
          )
        }
        const pages = await client.listPages(resolved.projectId, ctx.signal)
        const confirmedIds = collectActiveSubtreeIds(pages, docId)
        const result = await client.archivePage(
          resolved.projectId,
          docId,
          { confirmed: confirmedIds, ...(runId !== undefined ? { run_id: runId } : {}) },
          ctx.signal,
        )
        if (jsonMode) {
          return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
        }
        return { exitCode: 0, stdout: `Archived page ${docId}\n`, stderr: '' }
      }

      if (parsed.flags.has('--restore')) {
        const result = await client.restorePage(
          resolved.projectId,
          docId,
          runId !== undefined ? { run_id: runId } : {},
          ctx.signal,
        )
        if (jsonMode) {
          return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
        }
        return { exitCode: 0, stdout: `Restored page ${docId}\n`, stderr: '' }
      }

      const newTitle = parsed.values.get('--title')
      const baseTitle = parsed.values.get('--base-title')
      if (newTitle !== undefined) {
        if (baseTitle === undefined) {
          throw new CliInputError(
            'missing_base_title',
            'Renaming a page requires --base-title <current-title> for optimistic concurrency.',
          )
        }
        const page = await client.renamePage(
          resolved.projectId,
          docId,
          {
            base_title: baseTitle,
            title: newTitle,
            ...(runId !== undefined ? { run_id: runId } : {}),
          },
          ctx.signal,
        )
        if (jsonMode) {
          return { exitCode: 0, stdout: `${JSON.stringify(page, null, 2)}\n`, stderr: '' }
        }
        return { exitCode: 0, stdout: `Renamed page ${page.id} to "${page.title}"\n`, stderr: '' }
      }

      const parentId = parsed.values.get('--parent-id')
      const baseLocation = parsed.values.get('--base-location')
      const beforeId = parsed.values.get('--before-id')
      if (parentId !== undefined || beforeId !== undefined || baseLocation !== undefined) {
        if (baseLocation === undefined) {
          throw new CliInputError(
            'missing_base_location',
            'Moving a page requires --base-location <current-location> for optimistic concurrency.',
          )
        }
        const page = await client.movePage(
          resolved.projectId,
          docId,
          {
            base_location: baseLocation,
            parent_id:
              parentId === undefined || parentId === 'root' || parentId === 'null'
                ? null
                : parentId,
            ...(beforeId !== undefined ? { before_id: beforeId === 'null' ? null : beforeId } : {}),
            ...(runId !== undefined ? { run_id: runId } : {}),
          },
          ctx.signal,
        )
        if (jsonMode) {
          return { exitCode: 0, stdout: `${JSON.stringify(page, null, 2)}\n`, stderr: '' }
        }
        return { exitCode: 0, stdout: `Moved page ${page.id}\n`, stderr: '' }
      }

      throw new CliInputError(
        'missing_update_action',
        'Specify --title (+ --base-title), --parent-id/--before-id (+ --base-location), --archive --confirm, or --restore.',
      )
    }

    throw new CliInputError(
      'unknown_subcommand',
      `Unknown docs subcommand "${subcommand ?? ''}". Use list, read, create, patch, or update.`,
    )
  } catch (err) {
    return formatErrorResult(err, jsonHint)
  }
}

export async function runSearchCommand(
  args: string[],
  ctx: CrudRuntimeContext,
): Promise<CrudCommandResult> {
  const jsonHint = args.includes('--json')
  try {
    const parsed = parseCrudArgs(args)
    if (isHelpRequested(args, parsed)) {
      return { exitCode: 0, stdout: SEARCH_HELP_TEXT, stderr: '' }
    }
    const query = parsed.positionals.join(' ').trim()
    if (!query) {
      throw new CliInputError(
        'missing_query',
        'Usage: supersonic search <query> [--kind all|document|task] [--json]',
      )
    }

    const rawKind = parsed.values.get('--kind')
    if (
      rawKind !== undefined &&
      rawKind !== 'all' &&
      rawKind !== 'document' &&
      rawKind !== 'task'
    ) {
      throw new CliInputError(
        'invalid_kind',
        `Invalid --kind "${rawKind}". Expected all, document, or task.`,
      )
    }
    const kind: LinkSearchKind | undefined = rawKind

    const jsonMode = parsed.flags.has('--json')
    const interactive = !jsonMode && isInteractiveTty(ctx.stdin, ctx.stdout)
    const { client, serverUrl } = createAuthenticatedRestClient(ctx, parsed.values.get('--server'))
    const projectIdArg = parsed.values.get('--project')
    const cursor = parsed.values.get('--cursor')

    const resolved = await resolveProjectOnly({
      client,
      cwd: ctx.cwd,
      ...(projectIdArg ? { projectIdArg } : {}),
      interactive,
      jsonMode,
      input: ctx.stdin,
      output: ctx.stdout,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    })

    if (cursor !== undefined) {
      const page = await client.searchLinksPage(resolved.projectId, query, {
        ...(kind ? { kind } : {}),
        cursor,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
      if (jsonMode) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify(
            {
              server_url: serverUrl,
              project_id: resolved.projectId,
              query,
              items: page.items,
              next: page.next ?? null,
            },
            null,
            2,
          )}\n`,
          stderr: '',
        }
      }
      const lines = page.items.map(
        (item) => `[${item.kind}] ${item.key ? `${item.key} ` : ''}${item.title} (${item.id})`,
      )
      return {
        exitCode: 0,
        stdout: lines.length > 0 ? `${lines.join('\n')}\n` : 'No matching items found.\n',
        stderr: '',
      }
    }

    const items = await client.searchLinks(resolved.projectId, query, kind, ctx.signal)
    if (jsonMode) {
      return {
        exitCode: 0,
        stdout: `${JSON.stringify(
          {
            server_url: serverUrl,
            project_id: resolved.projectId,
            query,
            items,
            next: null,
          },
          null,
          2,
        )}\n`,
        stderr: '',
      }
    }
    const lines = items.map(
      (item) => `[${item.kind}] ${item.key ? `${item.key} ` : ''}${item.title} (${item.id})`,
    )
    return {
      exitCode: 0,
      stdout: lines.length > 0 ? `${lines.join('\n')}\n` : 'No matching items found.\n',
      stderr: '',
    }
  } catch (err) {
    return formatErrorResult(err, jsonHint)
  }
}
