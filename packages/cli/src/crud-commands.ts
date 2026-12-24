import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, extname } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import {
  DEFAULT_PROJECT_WORKFLOW,
  McpClient,
  McpRpcError,
  McpToolError,
  RestApiError,
  loadCredential,
  mcpEndpointForServer,
  resolveConfigDir,
  resolveServerUrl,
  type PageRecord,
} from '@supersonic/core'
import {
  CliInputError,
  createStdinState,
  formatGroupHelp,
  formatSubcommandHelp,
  getCommandGroupSpec,
  loadJsonInput,
  loadTextInput,
  parseCommandArgs,
  parseNullableStringValue,
  splitGroupSubcommand,
  type ParsedCommandInput,
  type StdinReaderState,
} from './crud-spec'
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

export const PROJECTS_HELP_TEXT = formatGroupHelp(getCommandGroupSpec('projects'))
export const MEMBERS_HELP_TEXT = formatGroupHelp(getCommandGroupSpec('members'))
export const BOARDS_HELP_TEXT = formatGroupHelp(getCommandGroupSpec('boards'))
export const TASKS_HELP_TEXT = formatGroupHelp(getCommandGroupSpec('tasks'))
export const DOCS_HELP_TEXT = formatGroupHelp(getCommandGroupSpec('docs'))
export const SEARCH_HELP_TEXT = formatGroupHelp(getCommandGroupSpec('search'))
export const BACKLINKS_HELP_TEXT = formatGroupHelp(getCommandGroupSpec('backlinks'))
export const EVENTS_HELP_TEXT = formatGroupHelp(getCommandGroupSpec('events'))
export const RECURRING_HELP_TEXT = formatGroupHelp(getCommandGroupSpec('recurring'))
export const ATTACHMENTS_HELP_TEXT = formatGroupHelp(getCommandGroupSpec('attachments'))

const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.ts': 'text/typescript',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
}

export function inferMimeTypeFromFilename(filename: string): string {
  const ext = extname(filename).toLowerCase()
  return EXTENSION_MIME_MAP[ext] ?? 'application/octet-stream'
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function strField(rec: Record<string, unknown> | undefined, key: string, fallback = ''): string {
  const value = rec?.[key]
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback
}

function extractRecordItems(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isPlainRecord) : []
}

function formatErrorResult(err: unknown, jsonMode: boolean): CrudCommandResult {
  if (err instanceof McpToolError) {
    if (jsonMode) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${JSON.stringify(
          {
            error: {
              code: err.code,
              message: err.message,
              ...(err.status !== undefined ? { status: err.status } : {}),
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

  if (err instanceof McpRpcError) {
    if (jsonMode) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${JSON.stringify(
          {
            error: {
              code: 'mcp_rpc_error',
              rpc_code: err.code,
              message: err.message,
              ...(err.data !== undefined ? { details: err.data } : {}),
            },
          },
          null,
          2,
        )}\n`,
      }
    }
    return { exitCode: 1, stdout: '', stderr: `${err.message}\n` }
  }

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

function createAuthenticatedMcpClient(
  ctx: CrudRuntimeContext,
  options: { serverOverride?: string; readonly?: boolean },
): { client: McpClient; serverUrl: string } {
  const configDir = ctx.configDir ?? resolveConfigDir(ctx.env)
  const serverUrl = resolveServerUrl({
    ...(options.serverOverride ? { serverUrl: options.serverOverride } : {}),
    cwd: ctx.cwd,
    configDir,
    env: ctx.env,
  })
  const cred = loadCredential(configDir, serverUrl)
  if (!cred) {
    throw new CliInputError(
      'not_authenticated',
      `Not signed in to ${serverUrl}. Run "supersonic login" first.`,
    )
  }
  const readonly = options.readonly === true
  return {
    client: new McpClient({
      endpoint: mcpEndpointForServer(serverUrl),
      token: cred.access_token,
      readonly,
    }),
    serverUrl,
  }
}

function resolveClaimRunId(parsed: ParsedCommandInput, env: NodeJS.ProcessEnv): string {
  const explicit = parsed.strings.get('--run-id')?.trim()
  if (explicit) {
    return explicit
  }
  const fromEnv = env['SUPERSONIC_RUN_ID']?.trim()
  if (fromEnv) {
    return fromEnv
  }
  return randomUUID()
}

function resolveStrictRunId(parsed: ParsedCommandInput, env: NodeJS.ProcessEnv): string {
  const explicit = parsed.strings.get('--run-id')?.trim()
  if (explicit) {
    return explicit
  }
  const fromEnv = env['SUPERSONIC_RUN_ID']?.trim()
  if (fromEnv) {
    return fromEnv
  }
  throw new CliInputError(
    'missing_run_id',
    'Missing required --run-id (or SUPERSONIC_RUN_ID environment variable). Lease continuations must pass the run_id that claimed the task.',
  )
}

function resolveOptionalRunId(parsed: ParsedCommandInput): string | undefined {
  const explicit = parsed.strings.get('--run-id')?.trim()
  return explicit && explicit.length > 0 ? explicit : undefined
}

interface ParsedAssigneeFields {
  assignee_kind?: 'role' | 'human'
  assignee_handle?: string | null
  assignee_account_id?: string | null
  role?: string | null
}

function parseAssigneeFields(parsed: ParsedCommandInput): ParsedAssigneeFields {
  const out: ParsedAssigneeFields = {}
  const explicitKind = parsed.strings.get('--assignee-kind')
  if (explicitKind === 'role' || explicitKind === 'human') {
    out.assignee_kind = explicitKind
  }

  const rawAssignee = parsed.strings.get('--assignee')
  if (rawAssignee !== undefined) {
    const trimmed = rawAssignee.trim()
    if (trimmed === 'role' || trimmed === 'human') {
      out.assignee_kind = trimmed
    } else if (trimmed.length > 0) {
      out.assignee_kind = 'human'
      out.assignee_handle = trimmed.replace(/^@/, '')
    }
  }

  const rawAccountId = parsed.strings.get('--assignee-account-id')
  if (rawAccountId !== undefined) {
    const normalized = parseNullableStringValue(rawAccountId)
    out.assignee_account_id = normalized
    if (normalized !== null && out.assignee_kind === undefined) {
      out.assignee_kind = 'human'
    }
  }

  const rawRole = parsed.strings.get('--role')
  if (rawRole !== undefined) {
    out.role = parseNullableStringValue(rawRole)
  }

  return out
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

async function drainPaginatedTool(
  client: McpClient,
  toolName: string,
  baseArgs: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ items: Record<string, unknown>[]; lastPage: Record<string, unknown> }> {
  const items: Record<string, unknown>[] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  let lastPage: Record<string, unknown> = {}

  for (;;) {
    const raw = await client.callTool(
      toolName,
      cursor !== undefined ? { ...baseArgs, cursor } : baseArgs,
      signal,
    )
    const page = isPlainRecord(raw) ? raw : {}
    lastPage = page
    items.push(...extractRecordItems(page['items']))
    const nextCursor =
      typeof page['next'] === 'string' && page['next'].length > 0 ? page['next'] : null
    if (!nextCursor) {
      break
    }
    if (seenCursors.has(nextCursor)) {
      throw new Error(`Pagination cursor loop detected in ${toolName}`)
    }
    seenCursors.add(nextCursor)
    cursor = nextCursor
  }

  return { items, lastPage }
}

async function loadOptionalJsonObjectFlag(
  parsed: ParsedCommandInput,
  flagName: string,
  stdin: Readable,
  stdinState: StdinReaderState,
): Promise<Record<string, unknown> | undefined> {
  const raw = parsed.rawJsonFlags.get(flagName)
  if (raw === undefined) {
    return undefined
  }
  const value = await loadJsonInput(raw, flagName, stdin, stdinState)
  if (!isPlainRecord(value)) {
    throw new CliInputError('invalid_json', `${flagName} must be a JSON object.`)
  }
  return value
}

function getCommonClientOptions(parsed: ParsedCommandInput): {
  serverOverride?: string
  readonly: boolean
  jsonMode: boolean
} {
  const serverOverride = parsed.strings.get('--server')
  return {
    ...(serverOverride ? { serverOverride } : {}),
    readonly: parsed.booleans.get('--readonly') === true,
    jsonMode: parsed.booleans.get('--json') === true,
  }
}

export async function runProjectsCommand(
  args: string[],
  ctx: CrudRuntimeContext,
): Promise<CrudCommandResult> {
  const jsonHint = args.includes('--json')
  try {
    const group = getCommandGroupSpec('projects')
    const split = splitGroupSubcommand(group, args)
    if (split.showGroupHelp || !split.subcommand) {
      return { exitCode: 0, stdout: formatGroupHelp(group), stderr: '' }
    }
    const parsed = parseCommandArgs(split.subcommand, split.remainingArgs)
    if (parsed.help) {
      return { exitCode: 0, stdout: formatSubcommandHelp(group, split.subcommand), stderr: '' }
    }
    const { serverOverride, readonly, jsonMode } = getCommonClientOptions(parsed)
    const interactive = !jsonMode && isInteractiveTty(ctx.stdin, ctx.stdout)
    const { client, serverUrl } = createAuthenticatedMcpClient(ctx, {
      ...(serverOverride ? { serverOverride } : {}),
      readonly,
    })

    if (split.subcommand.name === 'list') {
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
    }

    if (split.subcommand.name === 'create') {
      const name = parsed.strings.get('--name')?.trim()
      if (!name) {
        throw new CliInputError(
          'missing_name',
          'Missing required --name flag for "supersonic projects create".',
        )
      }
      const stdinState = createStdinState()
      const customWorkflow = await loadOptionalJsonObjectFlag(
        parsed,
        '--workflow',
        ctx.stdin,
        stdinState,
      )
      const workflow = customWorkflow ?? DEFAULT_PROJECT_WORKFLOW
      const result = await client.callTool('create_project', { name, workflow }, ctx.signal)
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      const rec = isPlainRecord(result) ? result : {}
      const id = typeof rec['id'] === 'string' ? rec['id'] : 'created'
      const createdName = typeof rec['name'] === 'string' ? rec['name'] : name
      return { exitCode: 0, stdout: `Created project "${createdName}" (${id})\n`, stderr: '' }
    }

    if (split.subcommand.name === 'context') {
      const projectIdArg = parsed.strings.get('--project')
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
      const context = await client.callTool(
        'get_project_context',
        { project_id: resolved.projectId },
        ctx.signal,
      )
      if (jsonMode) {
        const out = isPlainRecord(context)
          ? { server_url: serverUrl, project_id: resolved.projectId, ...context }
          : { server_url: serverUrl, project_id: resolved.projectId, context }
        return { exitCode: 0, stdout: `${JSON.stringify(out, null, 2)}\n`, stderr: '' }
      }
      const rec = isPlainRecord(context) ? context : {}
      const boards = Array.isArray(rec['boards']) ? rec['boards'] : []
      const membersRaw = rec['members']
      const members =
        isPlainRecord(membersRaw) && Array.isArray(membersRaw['items'])
          ? membersRaw['items']
          : Array.isArray(membersRaw)
            ? membersRaw
            : []
      const lines = [
        `Project: ${resolved.projectId}`,
        `Boards: ${String(boards.length)}`,
        `Members: ${String(members.length)}`,
      ]
      return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
    }

    throw new CliInputError('unknown_subcommand', `Unknown projects subcommand.`)
  } catch (err) {
    return formatErrorResult(err, jsonHint)
  }
}

export async function runMembersCommand(
  args: string[],
  ctx: CrudRuntimeContext,
): Promise<CrudCommandResult> {
  const jsonHint = args.includes('--json')
  try {
    const group = getCommandGroupSpec('members')
    const split = splitGroupSubcommand(group, args)
    if (split.showGroupHelp || !split.subcommand) {
      return { exitCode: 0, stdout: formatGroupHelp(group), stderr: '' }
    }
    const parsed = parseCommandArgs(split.subcommand, split.remainingArgs)
    if (parsed.help) {
      return { exitCode: 0, stdout: formatSubcommandHelp(group, split.subcommand), stderr: '' }
    }
    const { serverOverride, readonly, jsonMode } = getCommonClientOptions(parsed)
    const interactive = !jsonMode && isInteractiveTty(ctx.stdin, ctx.stdout)
    const { client, serverUrl } = createAuthenticatedMcpClient(ctx, {
      ...(serverOverride ? { serverOverride } : {}),
      readonly,
    })

    const projectIdArg = parsed.strings.get('--project')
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

    const context = await client.callTool(
      'get_project_context',
      { project_id: resolved.projectId },
      ctx.signal,
    )
    const rec = isPlainRecord(context) ? context : {}
    const membersRaw = rec['members']
    const items =
      isPlainRecord(membersRaw) && Array.isArray(membersRaw['items'])
        ? membersRaw['items']
        : Array.isArray(membersRaw)
          ? membersRaw
          : []

    if (jsonMode) {
      return {
        exitCode: 0,
        stdout: `${JSON.stringify(
          {
            server_url: serverUrl,
            project_id: resolved.projectId,
            items,
          },
          null,
          2,
        )}\n`,
        stderr: '',
      }
    }

    if (items.length === 0) {
      return { exitCode: 0, stdout: 'No active project members found.\n', stderr: '' }
    }
    const lines = items.map((entry) => {
      const m = isPlainRecord(entry) ? entry : {}
      const handle =
        typeof m['handle'] === 'string' ? `@${m['handle'].replace(/^@/, '')}` : 'member'
      const id = strField(m, 'account_id') || strField(m, 'id')
      const role = typeof m['role'] === 'string' ? ` [${m['role']}]` : ''
      return `${handle}${role} (${id})`
    })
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
    const group = getCommandGroupSpec('boards')
    const split = splitGroupSubcommand(group, args)
    if (split.showGroupHelp || !split.subcommand) {
      return { exitCode: 0, stdout: formatGroupHelp(group), stderr: '' }
    }
    const parsed = parseCommandArgs(split.subcommand, split.remainingArgs)
    if (parsed.help) {
      return { exitCode: 0, stdout: formatSubcommandHelp(group, split.subcommand), stderr: '' }
    }
    const { serverOverride, readonly, jsonMode } = getCommonClientOptions(parsed)
    const interactive = !jsonMode && isInteractiveTty(ctx.stdin, ctx.stdout)
    const { client, serverUrl } = createAuthenticatedMcpClient(ctx, {
      ...(serverOverride ? { serverOverride } : {}),
      readonly,
    })
    const projectIdArg = parsed.strings.get('--project')

    if (split.subcommand.name === 'list') {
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
      const includeArchived = parsed.booleans.get('--include-archived') === true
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

    if (split.subcommand.name === 'open') {
      const boardIdArg = parsed.strings.get('--board') ?? parsed.positionals[0]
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
      const board = await client.callTool(
        'open_board',
        { project_id: resolved.projectId, board_id: resolved.boardId },
        ctx.signal,
      )

      if (jsonMode) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({ project_id: resolved.projectId, board }, null, 2)}\n`,
          stderr: '',
        }
      }

      const rec = isPlainRecord(board) ? board : {}
      const roles = Array.isArray(rec['roles']) ? rec['roles'].map(String) : []
      const stageOrder = Array.isArray(rec['stage_order']) ? rec['stage_order'].map(String) : []
      const rev =
        typeof rec['workflow_revision'] === 'string' ? rec['workflow_revision'] : undefined
      const lines = [
        `${strField(rec, 'name')} [${strField(rec, 'key')}] (${strField(rec, 'id', resolved.boardId)})`,
        `Roles: ${roles.join(', ') || 'none'}`,
        `Stages: ${stageOrder.join(' -> ') || 'none'}`,
        ...(rev ? [`Workflow revision: ${rev}`] : []),
      ]
      return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
    }

    if (split.subcommand.name === 'create') {
      const name = parsed.strings.get('--name')?.trim()
      if (!name) {
        throw new CliInputError(
          'missing_name',
          'Missing required --name flag for "supersonic boards create".',
        )
      }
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
      const stdinState = createStdinState()
      const workflow = await loadOptionalJsonObjectFlag(parsed, '--workflow', ctx.stdin, stdinState)
      const roleGuidance = await loadOptionalJsonObjectFlag(
        parsed,
        '--role-guidance',
        ctx.stdin,
        stdinState,
      )
      const key = parsed.strings.get('--key')?.trim()
      const runId = resolveOptionalRunId(parsed)

      const payload: Record<string, unknown> = {
        action: 'create',
        project_id: resolved.projectId,
        name,
        ...(key ? { key } : {}),
        ...(workflow ? { workflow } : {}),
        ...(roleGuidance ? { role_guidance: roleGuidance } : {}),
        ...(runId ? { run_id: runId } : {}),
      }
      const board = await client.callTool('manage_board', payload, ctx.signal)
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(board, null, 2)}\n`, stderr: '' }
      }
      const rec = isPlainRecord(board) ? board : {}
      return {
        exitCode: 0,
        stdout: `Created board "${strField(rec, 'name', name)}" [${strField(rec, 'key', key ?? '')}] (${strField(rec, 'id')})\n`,
        stderr: '',
      }
    }

    if (split.subcommand.name === 'rename') {
      const boardIdArg = parsed.positionals[0]
      if (!boardIdArg) {
        throw new CliInputError(
          'missing_board_id',
          'Usage: supersonic boards rename <board-id> [--name <name>] [--key <KEY>]',
        )
      }
      const name = parsed.strings.get('--name')?.trim()
      const key = parsed.strings.get('--key')?.trim()
      if (!name && !key) {
        throw new CliInputError(
          'missing_update_fields',
          'Provide --name and/or --key to rename or rekey a board.',
        )
      }
      const resolved = await resolveProjectAndBoard({
        client,
        cwd: ctx.cwd,
        ...(projectIdArg ? { projectIdArg } : {}),
        boardIdArg,
        interactive,
        jsonMode,
        input: ctx.stdin,
        output: ctx.stdout,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
      const runId = resolveOptionalRunId(parsed)
      const board = await client.callTool(
        'manage_board',
        {
          action: 'rename',
          project_id: resolved.projectId,
          board_id: resolved.boardId,
          ...(name ? { name } : {}),
          ...(key ? { key } : {}),
          ...(runId ? { run_id: runId } : {}),
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(board, null, 2)}\n`, stderr: '' }
      }
      const rec = isPlainRecord(board) ? board : {}
      return {
        exitCode: 0,
        stdout: `Updated board "${strField(rec, 'name')}" [${strField(rec, 'key')}] (${resolved.boardId})\n`,
        stderr: '',
      }
    }

    if (split.subcommand.name === 'update-workflow') {
      const boardIdArg = parsed.positionals[0]
      const baseRevision = parsed.strings.get('--base-revision')?.trim()
      const rawWorkflow = parsed.rawJsonFlags.get('--workflow')
      if (!boardIdArg || !baseRevision || rawWorkflow === undefined) {
        throw new CliInputError(
          'missing_required_args',
          'Usage: supersonic boards update-workflow <board-id> --base-revision <rev> --workflow <json|@file|->',
        )
      }
      const resolved = await resolveProjectAndBoard({
        client,
        cwd: ctx.cwd,
        ...(projectIdArg ? { projectIdArg } : {}),
        boardIdArg,
        interactive,
        jsonMode,
        input: ctx.stdin,
        output: ctx.stdout,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
      const stdinState = createStdinState()
      const workflow = await loadOptionalJsonObjectFlag(parsed, '--workflow', ctx.stdin, stdinState)
      const roleGuidance = await loadOptionalJsonObjectFlag(
        parsed,
        '--role-guidance',
        ctx.stdin,
        stdinState,
      )
      const stageReplacements = await loadOptionalJsonObjectFlag(
        parsed,
        '--stage-replacements',
        ctx.stdin,
        stdinState,
      )
      const roleReplacements = await loadOptionalJsonObjectFlag(
        parsed,
        '--role-replacements',
        ctx.stdin,
        stdinState,
      )
      const runId = resolveOptionalRunId(parsed)

      const result = await client.callTool(
        'manage_board',
        {
          action: 'update_workflow',
          project_id: resolved.projectId,
          board_id: resolved.boardId,
          base_revision: baseRevision,
          workflow,
          ...(roleGuidance ? { role_guidance: roleGuidance } : {}),
          ...(stageReplacements ? { stage_replacements: stageReplacements } : {}),
          ...(roleReplacements ? { role_replacements: roleReplacements } : {}),
          ...(runId ? { run_id: runId } : {}),
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return { exitCode: 0, stdout: `Updated workflow for board ${resolved.boardId}\n`, stderr: '' }
    }

    throw new CliInputError('unknown_subcommand', `Unknown boards subcommand.`)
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
    const group = getCommandGroupSpec('tasks')
    const split = splitGroupSubcommand(group, args)
    if (split.showGroupHelp || !split.subcommand) {
      return { exitCode: 0, stdout: formatGroupHelp(group), stderr: '' }
    }
    const parsed = parseCommandArgs(split.subcommand, split.remainingArgs)
    if (parsed.help) {
      return { exitCode: 0, stdout: formatSubcommandHelp(group, split.subcommand), stderr: '' }
    }
    const { serverOverride, readonly, jsonMode } = getCommonClientOptions(parsed)
    const interactive = !jsonMode && isInteractiveTty(ctx.stdin, ctx.stdout)
    const { client, serverUrl } = createAuthenticatedMcpClient(ctx, {
      ...(serverOverride ? { serverOverride } : {}),
      readonly,
    })

    const projectIdArg = parsed.strings.get('--project')
    const boardIdArg = parsed.strings.get('--board')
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

    const subName = split.subcommand.name

    if (subName === 'list') {
      const stage = parsed.strings.get('--stage')
      const role = parsed.strings.get('--role')
      const leased = parsed.booleans.get('--leased')
      const includeCompleted = parsed.booleans.get('--include-completed')
      const claimableOnly = parsed.booleans.get('--claimable') === true ? true : undefined
      const cursor = parsed.strings.get('--cursor')
      const format = parsed.strings.get('--format')
      const assigneeFields = parseAssigneeFields(parsed)
      const assigneeHandleFilter =
        typeof assigneeFields.assignee_handle === 'string'
          ? assigneeFields.assignee_handle.toLowerCase()
          : undefined

      const baseArgs: Record<string, unknown> = {
        project_id: resolved.projectId,
        board_id: resolved.boardId,
        ...(stage !== undefined ? { stage } : {}),
        ...(role !== undefined ? { role } : {}),
        ...(assigneeFields.assignee_kind !== undefined
          ? { assignee_kind: assigneeFields.assignee_kind }
          : {}),
        ...(leased !== undefined ? { leased } : {}),
        ...(claimableOnly !== undefined ? { claimable_only: claimableOnly } : {}),
        ...(includeCompleted !== undefined ? { include_completed: includeCompleted } : {}),
        ...(format !== undefined ? { format } : {}),
      }

      const filterByHandle = (items: Record<string, unknown>[]): Record<string, unknown>[] =>
        assigneeHandleFilter
          ? items.filter((item) => {
              const handle = item['assignee_handle']
              return (
                typeof handle === 'string' &&
                handle.replace(/^@/, '').toLowerCase() === assigneeHandleFilter
              )
            })
          : items

      if (cursor !== undefined) {
        const raw = await client.callTool('list_tasks', { ...baseArgs, cursor }, ctx.signal)
        const page = isPlainRecord(raw) ? raw : {}
        const rawItems = extractRecordItems(page['items'])
        const items = filterByHandle(rawItems)
        if (jsonMode) {
          return {
            exitCode: 0,
            stdout: `${JSON.stringify(
              {
                server_url: serverUrl,
                project_id: resolved.projectId,
                board: page['board'],
                items,
                next: page['next'] ?? null,
                ...(page['total'] !== undefined ? { total: page['total'] } : {}),
              },
              null,
              2,
            )}\n`,
            stderr: '',
          }
        }
        const lines = items.map(
          (task) =>
            `${strField(task, 'key')} [${strField(task, 'status')}] ${strField(task, 'title')}${typeof task['role'] === 'string' && task['role'] ? ` (${task['role']})` : ''}`,
        )
        return {
          exitCode: 0,
          stdout: lines.length > 0 ? `${lines.join('\n')}\n` : 'No tasks found.\n',
          stderr: '',
        }
      }

      const { items: allItems, lastPage } = await drainPaginatedTool(
        client,
        'list_tasks',
        baseArgs,
        ctx.signal,
      )
      const items = filterByHandle(allItems)
      if (jsonMode) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify(
            {
              server_url: serverUrl,
              project_id: resolved.projectId,
              board: lastPage['board'],
              items,
              next: null,
              ...(lastPage['stage_counts'] !== undefined
                ? { stage_counts: lastPage['stage_counts'] }
                : {}),
            },
            null,
            2,
          )}\n`,
          stderr: '',
        }
      }
      const lines = items.map(
        (task) =>
          `${strField(task, 'key')} [${strField(task, 'status')}] ${strField(task, 'title')}${typeof task['role'] === 'string' && task['role'] ? ` (${task['role']})` : ''}`,
      )
      return {
        exitCode: 0,
        stdout: lines.length > 0 ? `${lines.join('\n')}\n` : 'No tasks found.\n',
        stderr: '',
      }
    }

    if (subName === 'read') {
      const taskId = parsed.positionals[0]
      if (!taskId) {
        throw new CliInputError('missing_task_id', 'Usage: supersonic tasks read <task-id>')
      }
      const mode = parsed.strings.get('--mode')
      const cursor = parsed.strings.get('--cursor')
      const detail = await client.callTool(
        'read_task',
        {
          project_id: resolved.projectId,
          board_id: resolved.boardId,
          task_id: taskId,
          ...(mode !== undefined ? { mode } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(detail, null, 2)}\n`, stderr: '' }
      }
      const rec = isPlainRecord(detail) ? detail : {}
      const task = isPlainRecord(rec['task']) ? rec['task'] : {}
      const lines = [
        `${strField(task, 'key', taskId)}: ${strField(task, 'title')}`,
        `Status: ${strField(task, 'status')}`,
        ...(typeof task['role'] === 'string' && task['role'] ? [`Role: ${task['role']}`] : []),
        ...(typeof task['checkpoint'] === 'string' && task['checkpoint']
          ? [`Checkpoint: ${task['checkpoint']}`]
          : []),
        ...(typeof rec['cursor'] === 'string' ? [`Cursor: ${rec['cursor']}`] : []),
      ]
      return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
    }

    if (subName === 'catch-up') {
      const taskId = parsed.positionals[0]
      const cursor = parsed.strings.get('--cursor')
      if (!taskId || !cursor) {
        throw new CliInputError(
          'missing_required_args',
          'Usage: supersonic tasks catch-up <task-id> --cursor <handoff-cursor>',
        )
      }
      const result = await client.callTool(
        'catch_up',
        {
          project_id: resolved.projectId,
          board_id: resolved.boardId,
          task_id: taskId,
          cursor,
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
    }

    if (subName === 'create') {
      const stdinState = createStdinState()
      const rawInput = parsed.rawJsonFlags.get('--input')
      const runId = resolveOptionalRunId(parsed)

      if (rawInput !== undefined) {
        const singleFlags = [
          '--title',
          '--stage',
          '--description',
          '--role',
          '--assignee',
          '--assignee-kind',
          '--assignee-account-id',
          '--due-date',
          '--evidence-id',
          '--prerequisite-id',
        ]
        const conflicting = singleFlags.find((f) => parsed.seenFlags.has(f))
        if (conflicting) {
          throw new CliInputError(
            'conflicting_flags',
            `Cannot combine batch --input with single-task flag ${conflicting}.`,
          )
        }
        const loaded = await loadJsonInput(rawInput, '--input', ctx.stdin, stdinState)
        const tasksArray = Array.isArray(loaded)
          ? loaded
          : isPlainRecord(loaded) && Array.isArray(loaded['tasks'])
            ? loaded['tasks']
            : null
        if (!tasksArray || tasksArray.length === 0) {
          throw new CliInputError(
            'invalid_input',
            '--input must be a non-empty JSON array of tasks or {"tasks": [...]}.',
          )
        }
        const result = await client.callTool(
          'create_tasks',
          {
            project_id: resolved.projectId,
            board_id: resolved.boardId,
            tasks: tasksArray,
            ...(runId ? { run_id: runId } : {}),
          },
          ctx.signal,
        )
        if (jsonMode) {
          return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
        }
        return {
          exitCode: 0,
          stdout: `Created ${String(tasksArray.length)} task(s)\n`,
          stderr: '',
        }
      }

      const title = parsed.strings.get('--title')?.trim()
      if (!title) {
        throw new CliInputError(
          'missing_title',
          'Missing required --title flag (or pass --input <json|@file|-> for batch creation).',
        )
      }
      const rawDescription = parsed.strings.get('--description')
      const description =
        rawDescription !== undefined
          ? await loadTextInput(rawDescription, '--description', ctx.stdin, stdinState)
          : undefined
      const stage = parsed.strings.get('--stage')
      const assigneeFields = parseAssigneeFields(parsed)
      const rawDueDate = parsed.strings.get('--due-date')
      const dueDate = rawDueDate !== undefined ? parseNullableStringValue(rawDueDate) : undefined
      const rawEvidenceId = parsed.strings.get('--evidence-id')
      const evidenceId =
        rawEvidenceId !== undefined ? parseNullableStringValue(rawEvidenceId) : undefined
      const prerequisiteIds = parsed.stringArrays.get('--prerequisite-id')

      const result = await client.callTool(
        'create_tasks',
        {
          project_id: resolved.projectId,
          board_id: resolved.boardId,
          title,
          ...(stage !== undefined ? { status: stage } : {}),
          ...(description !== undefined ? { description } : {}),
          ...assigneeFields,
          ...(dueDate !== undefined ? { due_date: dueDate } : {}),
          ...(evidenceId !== undefined ? { evidence_id: evidenceId } : {}),
          ...(prerequisiteIds && prerequisiteIds.length > 0
            ? { prerequisite_ids: [...prerequisiteIds] }
            : {}),
          ...(runId ? { run_id: runId } : {}),
        },
        ctx.signal,
      )

      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      const rec = isPlainRecord(result) ? result : {}
      const createdTask = isPlainRecord(rec['task']) ? rec['task'] : rec
      const createdKey =
        typeof createdTask['key'] === 'string'
          ? createdTask['key']
          : typeof createdTask['id'] === 'string'
            ? createdTask['id']
            : 'created'
      return { exitCode: 0, stdout: `Created task ${createdKey}\n`, stderr: '' }
    }

    if (subName === 'update') {
      const taskId = parsed.positionals[0]
      if (!taskId) {
        throw new CliInputError('missing_task_id', 'Usage: supersonic tasks update <task-id> [...]')
      }
      const stdinState = createStdinState()
      const title = parsed.strings.get('--title')
      const rawDescription = parsed.strings.get('--description')
      const description =
        rawDescription !== undefined
          ? await loadTextInput(rawDescription, '--description', ctx.stdin, stdinState)
          : undefined
      const stage = parsed.strings.get('--stage')
      const assigneeFields = parseAssigneeFields(parsed)
      const rawDueDate = parsed.strings.get('--due-date')
      const dueDate = rawDueDate !== undefined ? parseNullableStringValue(rawDueDate) : undefined
      const evidenceId = parsed.strings.get('--evidence-id')
      const rawBeforeId = parsed.strings.get('--before-id')
      const beforeId = rawBeforeId !== undefined ? parseNullableStringValue(rawBeforeId) : undefined
      const addPrerequisiteIds = parsed.stringArrays.get('--add-prerequisite-id')
      const removePrerequisiteIds = parsed.stringArrays.get('--remove-prerequisite-id')
      const runId = resolveOptionalRunId(parsed)

      const payload: Record<string, unknown> = {
        project_id: resolved.projectId,
        board_id: resolved.boardId,
        task_id: taskId,
        ...(title !== undefined ? { title } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(stage !== undefined ? { status: stage } : {}),
        ...assigneeFields,
        ...(dueDate !== undefined ? { due_date: dueDate } : {}),
        ...(evidenceId !== undefined ? { evidence_id: evidenceId } : {}),
        ...(beforeId !== undefined ? { before_id: beforeId } : {}),
        ...(addPrerequisiteIds && addPrerequisiteIds.length > 0
          ? { add_prerequisite_ids: [...addPrerequisiteIds] }
          : {}),
        ...(removePrerequisiteIds && removePrerequisiteIds.length > 0
          ? { remove_prerequisite_ids: [...removePrerequisiteIds] }
          : {}),
        ...(runId ? { run_id: runId } : {}),
      }

      const updateKeys = Object.keys(payload).filter(
        (key) =>
          key !== 'project_id' && key !== 'board_id' && key !== 'task_id' && key !== 'run_id',
      )
      if (updateKeys.length === 0) {
        throw new CliInputError(
          'missing_update_fields',
          'Provide at least one field to update (--title, --description, --stage, --role, --assignee, --assignee-account-id, --due-date, --evidence-id, --before-id, --add-prerequisite-id, or --remove-prerequisite-id).',
        )
      }

      // Single atomic MCP update_task call (never calls setTaskDeadline separately)
      const result = await client.callTool('update_task', payload, ctx.signal)
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return { exitCode: 0, stdout: `Updated task ${taskId}\n`, stderr: '' }
    }

    if (subName === 'depend') {
      const taskId = parsed.positionals[0]
      const prereqs = parsed.stringArrays.get('--prerequisite-id')
      if (!taskId || !prereqs || prereqs.length === 0) {
        throw new CliInputError(
          'missing_required_args',
          'Usage: supersonic tasks depend <task-id> --prerequisite-id <uuid> [--prerequisite-id <uuid>...]',
        )
      }
      const runId = resolveOptionalRunId(parsed)
      const result = await client.callTool(
        'update_task',
        {
          project_id: resolved.projectId,
          board_id: resolved.boardId,
          task_id: taskId,
          add_prerequisite_ids: [...prereqs],
          ...(runId ? { run_id: runId } : {}),
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return {
        exitCode: 0,
        stdout: `Added ${String(prereqs.length)} prerequisite(s) to task ${taskId}\n`,
        stderr: '',
      }
    }

    if (subName === 'undepend') {
      const taskId = parsed.positionals[0]
      const prereqs = parsed.stringArrays.get('--prerequisite-id')
      if (!taskId || !prereqs || prereqs.length === 0) {
        throw new CliInputError(
          'missing_required_args',
          'Usage: supersonic tasks undepend <task-id> --prerequisite-id <uuid> [--prerequisite-id <uuid>...]',
        )
      }
      const runId = resolveOptionalRunId(parsed)
      const result = await client.callTool(
        'update_task',
        {
          project_id: resolved.projectId,
          board_id: resolved.boardId,
          task_id: taskId,
          remove_prerequisite_ids: [...prereqs],
          ...(runId ? { run_id: runId } : {}),
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return {
        exitCode: 0,
        stdout: `Removed ${String(prereqs.length)} prerequisite(s) from task ${taskId}\n`,
        stderr: '',
      }
    }

    if (subName === 'reorder') {
      const taskId = parsed.positionals[0]
      const rawBeforeId = parsed.strings.get('--before-id')
      const isLast = parsed.booleans.get('--last') === true
      if (!taskId) {
        throw new CliInputError(
          'missing_task_id',
          'Usage: supersonic tasks reorder <task-id> (--before-id <uuid|null> | --last)',
        )
      }
      if (isLast && rawBeforeId !== undefined) {
        throw new CliInputError(
          'conflicting_flags',
          'Specify either --before-id <uuid|null> or --last, not both.',
        )
      }
      if (!isLast && rawBeforeId === undefined) {
        throw new CliInputError(
          'missing_required_args',
          'Specify --before-id <uuid|null> or --last to reorder a task.',
        )
      }
      const beforeId = isLast ? null : parseNullableStringValue(rawBeforeId!)
      const runId = resolveOptionalRunId(parsed)
      const result = await client.callTool(
        'update_task',
        {
          project_id: resolved.projectId,
          board_id: resolved.boardId,
          task_id: taskId,
          before_id: beforeId,
          ...(runId ? { run_id: runId } : {}),
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return { exitCode: 0, stdout: `Reordered task ${taskId}\n`, stderr: '' }
    }

    if (subName === 'claim') {
      const taskId = parsed.positionals[0]
      const role = parsed.strings.get('--role')
      if (taskId && role) {
        throw new CliInputError(
          'conflicting_flags',
          'Pass either <task-id> or --role <role> to "supersonic tasks claim", not both.',
        )
      }
      if (!taskId && !role) {
        throw new CliInputError(
          'missing_role_or_task_id',
          'Pass a <task-id> or --role <role> to "supersonic tasks claim".',
        )
      }
      const runId = resolveClaimRunId(parsed, ctx.env)
      const result = await client.callTool(
        'claim',
        {
          project_id: resolved.projectId,
          board_id: resolved.boardId,
          run_id: runId,
          ...(taskId ? { task_id: taskId } : { role }),
        },
        ctx.signal,
      )
      const rec = isPlainRecord(result) ? result : {}
      const effectiveRunId = typeof rec['run_id'] === 'string' ? rec['run_id'] : runId
      if (jsonMode) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({ ...rec, run_id: effectiveRunId }, null, 2)}\n`,
          stderr: '',
        }
      }
      const taskRec = isPlainRecord(rec['task']) ? rec['task'] : {}
      const key = typeof taskRec['key'] === 'string' ? taskRec['key'] : (taskId ?? 'none')
      return {
        exitCode: 0,
        stdout: `Claim outcome: ${strField(rec, 'outcome', 'ok')} (task: ${key}, run_id: ${effectiveRunId})\n`,
        stderr: '',
      }
    }

    if (subName === 'renew') {
      const taskId = parsed.positionals[0]
      const leaseId = parsed.strings.get('--lease-id')
      if (!taskId || !leaseId) {
        throw new CliInputError(
          'missing_required_args',
          'Usage: supersonic tasks renew <task-id> --lease-id <uuid> --run-id <id>',
        )
      }
      const runId = resolveStrictRunId(parsed, ctx.env)
      const result = await client.callTool(
        'renew',
        {
          project_id: resolved.projectId,
          board_id: resolved.boardId,
          task_id: taskId,
          lease_id: leaseId,
          run_id: runId,
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return { exitCode: 0, stdout: `Renewed lease on task ${taskId}\n`, stderr: '' }
    }

    if (subName === 'checkpoint') {
      const taskId = parsed.positionals[0]
      const leaseId = parsed.strings.get('--lease-id')
      const rawMessage = parsed.strings.get('--message')
      if (!taskId || !leaseId || rawMessage === undefined) {
        throw new CliInputError(
          'missing_required_args',
          'Usage: supersonic tasks checkpoint <task-id> --lease-id <uuid> --message <text|@file|-> --run-id <id>',
        )
      }
      const runId = resolveStrictRunId(parsed, ctx.env)
      const message = await loadTextInput(rawMessage, '--message', ctx.stdin, createStdinState())
      const result = await client.callTool(
        'checkpoint',
        {
          project_id: resolved.projectId,
          board_id: resolved.boardId,
          task_id: taskId,
          lease_id: leaseId,
          run_id: runId,
          checkpoint: message,
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return { exitCode: 0, stdout: `Recorded checkpoint on task ${taskId}\n`, stderr: '' }
    }

    if (subName === 'handoff') {
      const taskId = parsed.positionals[0]
      const leaseId = parsed.strings.get('--lease-id')
      const stage = parsed.strings.get('--stage')
      if (!taskId || !leaseId || !stage) {
        throw new CliInputError(
          'missing_required_args',
          'Usage: supersonic tasks handoff <task-id> --lease-id <uuid> --stage <stage> --message <text> --run-id <id> [--role <role> | --assignee <@handle|human> | --assignee-account-id <uuid>]',
        )
      }
      const runId = resolveStrictRunId(parsed, ctx.env)
      const rawMessage = parsed.strings.get('--message')
      const message =
        rawMessage !== undefined
          ? await loadTextInput(rawMessage, '--message', ctx.stdin, createStdinState())
          : ''
      const assigneeFields = parseAssigneeFields(parsed)
      const result = await client.callTool(
        'handoff',
        {
          project_id: resolved.projectId,
          board_id: resolved.boardId,
          task_id: taskId,
          lease_id: leaseId,
          run_id: runId,
          status: stage,
          checkpoint: message,
          ...assigneeFields,
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return { exitCode: 0, stdout: `Handed off task ${taskId} to ${stage}\n`, stderr: '' }
    }

    if (subName === 'archive') {
      const taskId = parsed.positionals[0]
      if (!taskId) {
        throw new CliInputError('missing_task_id', 'Usage: supersonic tasks archive <task-id>')
      }
      const runId = resolveOptionalRunId(parsed)
      const result = await client.callTool(
        'archive_task',
        {
          project_id: resolved.projectId,
          board_id: resolved.boardId,
          task_id: taskId,
          ...(runId ? { run_id: runId } : {}),
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return { exitCode: 0, stdout: `Archived task ${taskId}\n`, stderr: '' }
    }

    throw new CliInputError('unknown_subcommand', `Unknown tasks subcommand.`)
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
    const group = getCommandGroupSpec('docs')
    const split = splitGroupSubcommand(group, args)
    if (split.showGroupHelp || !split.subcommand) {
      return { exitCode: 0, stdout: formatGroupHelp(group), stderr: '' }
    }
    const parsed = parseCommandArgs(split.subcommand, split.remainingArgs)
    if (parsed.help) {
      return { exitCode: 0, stdout: formatSubcommandHelp(group, split.subcommand), stderr: '' }
    }
    const { serverOverride, readonly, jsonMode } = getCommonClientOptions(parsed)
    const interactive = !jsonMode && isInteractiveTty(ctx.stdin, ctx.stdout)
    const { client, serverUrl } = createAuthenticatedMcpClient(ctx, {
      ...(serverOverride ? { serverOverride } : {}),
      readonly,
    })

    const projectIdArg = parsed.strings.get('--project')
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

    const subName = split.subcommand.name

    if (subName === 'list') {
      const includeArchived = parsed.booleans.get('--include-archived') === true
      const cursor = parsed.strings.get('--cursor')
      const baseArgs: Record<string, unknown> = {
        project_id: resolved.projectId,
        ...(includeArchived ? { include_archived: true } : {}),
      }

      if (cursor !== undefined) {
        const raw = await client.callTool('list_pages', { ...baseArgs, cursor }, ctx.signal)
        const page = isPlainRecord(raw) ? raw : {}
        const items = extractRecordItems(page['items'])
        if (jsonMode) {
          return {
            exitCode: 0,
            stdout: `${JSON.stringify(
              {
                server_url: serverUrl,
                project_id: resolved.projectId,
                items,
                next: page['next'] ?? null,
              },
              null,
              2,
            )}\n`,
            stderr: '',
          }
        }
        const lines = items.map((item) => `${strField(item, 'title')} (${strField(item, 'id')})`)
        return {
          exitCode: 0,
          stdout: lines.length > 0 ? `${lines.join('\n')}\n` : 'No pages found.\n',
          stderr: '',
        }
      }

      const { items } = await drainPaginatedTool(client, 'list_pages', baseArgs, ctx.signal)
      if (jsonMode) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify(
            { server_url: serverUrl, project_id: resolved.projectId, items, next: null },
            null,
            2,
          )}\n`,
          stderr: '',
        }
      }
      const lines = items.map((item) => `${strField(item, 'title')} (${strField(item, 'id')})`)
      return {
        exitCode: 0,
        stdout: lines.length > 0 ? `${lines.join('\n')}\n` : 'No pages found.\n',
        stderr: '',
      }
    }

    if (subName === 'read') {
      const docId = parsed.positionals[0]
      if (!docId) {
        throw new CliInputError(
          'missing_doc_id',
          'Usage: supersonic docs read <doc-id> [--first N --last M]',
        )
      }
      const first = parsed.integers.get('--first')
      const last = parsed.integers.get('--last')

      if ((first !== undefined) !== (last !== undefined)) {
        throw new CliInputError(
          'incomplete_line_range',
          'Both --first and --last must be provided together when reading a line range.',
        )
      }
      if (typeof first === 'number' && typeof last === 'number' && last < first) {
        throw new CliInputError(
          'invalid_line_range',
          '--last must be greater than or equal to --first.',
        )
      }

      const result = await client.callTool(
        'read_document',
        {
          project_id: resolved.projectId,
          document_id: docId,
          ...(typeof first === 'number' && typeof last === 'number'
            ? { start_line: first, end_line: last }
            : {}),
        },
        ctx.signal,
      )
      const rec = isPlainRecord(result) ? result : {}
      if (jsonMode) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({ server_url: serverUrl, project_id: resolved.projectId, ...rec }, null, 2)}\n`,
          stderr: '',
        }
      }
      const body =
        typeof rec['text'] === 'string'
          ? rec['text']
          : typeof rec['markdown'] === 'string'
            ? rec['markdown']
            : Array.isArray(rec['lines'])
              ? rec['lines'].map(String).join('\n')
              : ''
      return { exitCode: 0, stdout: `${body}\n`, stderr: '' }
    }

    if (subName === 'create') {
      const title = parsed.strings.get('--title')?.trim()
      if (!title) {
        throw new CliInputError(
          'missing_title',
          'Missing required --title flag for "supersonic docs create".',
        )
      }
      const parentId = parsed.strings.get('--parent-id')
      const runId = resolveOptionalRunId(parsed)
      const page = await client.callTool(
        'create_page',
        {
          project_id: resolved.projectId,
          title,
          ...(parentId ? { parent_id: parentId } : {}),
          ...(runId ? { run_id: runId } : {}),
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(page, null, 2)}\n`, stderr: '' }
      }
      const rec = isPlainRecord(page) ? page : {}
      return {
        exitCode: 0,
        stdout: `Created page "${strField(rec, 'title', title)}" (${strField(rec, 'id')})\n`,
        stderr: '',
      }
    }

    if (subName === 'patch') {
      const docId = parsed.positionals[0]
      const baseRevision = parsed.integers.get('--base-revision')
      const first = parsed.integers.get('--first')
      const last = parsed.integers.get('--last')
      const filePath = parsed.strings.get('--file')
      const rawReplacement = parsed.strings.get('--replacement')

      if (filePath !== undefined && rawReplacement !== undefined) {
        throw new CliInputError(
          'conflicting_flags',
          'Specify either --replacement or --file, not both.',
        )
      }

      let replacement: string | undefined
      if (filePath !== undefined) {
        try {
          replacement = await readFile(filePath, 'utf8')
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err)
          throw new CliInputError(
            'file_read_error',
            `Failed to read --file "${filePath}": ${reason}`,
          )
        }
      } else if (rawReplacement !== undefined) {
        replacement = await loadTextInput(
          rawReplacement,
          '--replacement',
          ctx.stdin,
          createStdinState(),
        )
      }

      if (
        !docId ||
        typeof baseRevision !== 'number' ||
        typeof first !== 'number' ||
        typeof last !== 'number' ||
        replacement === undefined
      ) {
        throw new CliInputError(
          'missing_required_args',
          'Usage: supersonic docs patch <doc-id> --base-revision <n> --first <n> --last <n> (--replacement <text|@file|-> | --file <path>)',
        )
      }
      if (last < first) {
        throw new CliInputError(
          'invalid_line_range',
          '--last must be greater than or equal to --first.',
        )
      }

      const runId = resolveOptionalRunId(parsed)
      const updated = await client.callTool(
        'patch_passage',
        {
          project_id: resolved.projectId,
          document_id: docId,
          base_revision: baseRevision,
          first,
          last,
          replacement,
          ...(runId ? { run_id: runId } : {}),
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(updated, null, 2)}\n`, stderr: '' }
      }
      const rec = isPlainRecord(updated) ? updated : {}
      return {
        exitCode: 0,
        stdout: `Patched document ${strField(rec, 'id', docId)} to revision ${strField(rec, 'revision')}\n`,
        stderr: '',
      }
    }

    if (subName === 'update') {
      const docId = parsed.positionals[0]
      if (!docId) {
        throw new CliInputError(
          'missing_doc_id',
          'Usage: supersonic docs update <doc-id> [--title NEW --base-title OLD | --parent-id ID --base-location LOC | --archive (--confirm | --confirmed UUID...) | --restore]',
        )
      }
      const runId = resolveOptionalRunId(parsed)

      if (parsed.booleans.get('--archive') === true) {
        const explicitConfirmed = parsed.stringArrays.get('--confirmed')
        const autoConfirm = parsed.booleans.get('--confirm') === true
        if (!autoConfirm && (!explicitConfirmed || explicitConfirmed.length === 0)) {
          throw new CliInputError(
            'confirmation_required',
            'Archiving a page subtree requires --confirm or explicit --confirmed <uuid>... IDs.',
          )
        }
        let confirmedIds: string[]
        if (explicitConfirmed && explicitConfirmed.length > 0) {
          confirmedIds = [...explicitConfirmed]
        } else {
          const pages = await client.listPages(resolved.projectId, ctx.signal)
          confirmedIds = collectActiveSubtreeIds(pages, docId)
        }
        const result = await client.callTool(
          'update_page',
          {
            action: 'archive',
            project_id: resolved.projectId,
            document_id: docId,
            confirmed: confirmedIds,
            ...(runId ? { run_id: runId } : {}),
          },
          ctx.signal,
        )
        if (jsonMode) {
          return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
        }
        return { exitCode: 0, stdout: `Archived page ${docId}\n`, stderr: '' }
      }

      if (parsed.booleans.get('--restore') === true) {
        const result = await client.callTool(
          'update_page',
          {
            action: 'restore',
            project_id: resolved.projectId,
            document_id: docId,
            ...(runId ? { run_id: runId } : {}),
          },
          ctx.signal,
        )
        if (jsonMode) {
          return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
        }
        return { exitCode: 0, stdout: `Restored page ${docId}\n`, stderr: '' }
      }

      const newTitle = parsed.strings.get('--title')
      const baseTitle = parsed.strings.get('--base-title')
      if (newTitle !== undefined) {
        if (baseTitle === undefined) {
          throw new CliInputError(
            'missing_base_title',
            'Renaming a page requires --base-title <current-title> for optimistic concurrency.',
          )
        }
        const page = await client.callTool(
          'update_page',
          {
            action: 'rename',
            project_id: resolved.projectId,
            document_id: docId,
            base_title: baseTitle,
            title: newTitle,
            ...(runId ? { run_id: runId } : {}),
          },
          ctx.signal,
        )
        if (jsonMode) {
          return { exitCode: 0, stdout: `${JSON.stringify(page, null, 2)}\n`, stderr: '' }
        }
        const rec = isPlainRecord(page) ? page : {}
        return {
          exitCode: 0,
          stdout: `Renamed page ${strField(rec, 'id', docId)} to "${strField(rec, 'title', newTitle)}"\n`,
          stderr: '',
        }
      }

      const rawParentId = parsed.strings.get('--parent-id')
      const baseLocation = parsed.strings.get('--base-location')
      const rawBeforeId = parsed.strings.get('--before-id')
      if (rawParentId !== undefined || rawBeforeId !== undefined || baseLocation !== undefined) {
        if (baseLocation === undefined) {
          throw new CliInputError(
            'missing_base_location',
            'Moving a page requires --base-location <current-location> for optimistic concurrency.',
          )
        }
        const normalizedParentId =
          rawParentId === undefined ||
          rawParentId.trim() === '' ||
          rawParentId.trim().toLowerCase() === 'root' ||
          rawParentId.trim().toLowerCase() === 'null' ||
          rawParentId.trim().toLowerCase() === 'none'
            ? undefined
            : rawParentId
        const normalizedBeforeId =
          rawBeforeId === undefined
            ? undefined
            : (parseNullableStringValue(rawBeforeId) ?? undefined)

        const page = await client.callTool(
          'update_page',
          {
            action: 'move',
            project_id: resolved.projectId,
            document_id: docId,
            base_location: baseLocation,
            ...(normalizedParentId !== undefined ? { parent_id: normalizedParentId } : {}),
            ...(normalizedBeforeId !== undefined ? { before_id: normalizedBeforeId } : {}),
            ...(runId ? { run_id: runId } : {}),
          },
          ctx.signal,
        )
        if (jsonMode) {
          return { exitCode: 0, stdout: `${JSON.stringify(page, null, 2)}\n`, stderr: '' }
        }
        return { exitCode: 0, stdout: `Moved page ${docId}\n`, stderr: '' }
      }

      throw new CliInputError(
        'missing_update_action',
        'Specify --title (+ --base-title), --parent-id/--before-id (+ --base-location), --archive (--confirm | --confirmed <uuid>...), or --restore.',
      )
    }

    throw new CliInputError('unknown_subcommand', `Unknown docs subcommand.`)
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
    const group = getCommandGroupSpec('search')
    const spec = group.leaf!
    if (args.length === 0) {
      return { exitCode: 0, stdout: formatGroupHelp(group), stderr: '' }
    }
    const parsed = parseCommandArgs(spec, args)
    if (parsed.help) {
      return { exitCode: 0, stdout: formatSubcommandHelp(group, spec), stderr: '' }
    }
    const query = parsed.positionals.join(' ').trim()
    if (!query) {
      throw new CliInputError(
        'missing_query',
        'Usage: supersonic search <query> [--kind all|document|task] [--json]',
      )
    }

    const kind = parsed.strings.get('--kind')
    const cursor = parsed.strings.get('--cursor')
    const { serverOverride, readonly, jsonMode } = getCommonClientOptions(parsed)
    const interactive = !jsonMode && isInteractiveTty(ctx.stdin, ctx.stdout)
    const { client, serverUrl } = createAuthenticatedMcpClient(ctx, {
      ...(serverOverride ? { serverOverride } : {}),
      readonly,
    })

    const projectIdArg = parsed.strings.get('--project')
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

    const baseArgs: Record<string, unknown> = {
      project_id: resolved.projectId,
      query,
      ...(kind ? { kind } : {}),
    }

    if (cursor !== undefined) {
      const raw = await client.callTool('search_workspace', { ...baseArgs, cursor }, ctx.signal)
      const page = isPlainRecord(raw) ? raw : {}
      const items = extractRecordItems(page['items'])
      if (jsonMode) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify(
            {
              server_url: serverUrl,
              project_id: resolved.projectId,
              query,
              items,
              next: page['next'] ?? null,
            },
            null,
            2,
          )}\n`,
          stderr: '',
        }
      }
      const lines = items.map(
        (item) =>
          `[${strField(item, 'kind')}] ${typeof item['key'] === 'string' && item['key'] ? `${item['key']} ` : ''}${strField(item, 'title')} (${strField(item, 'id')})`,
      )
      return {
        exitCode: 0,
        stdout: lines.length > 0 ? `${lines.join('\n')}\n` : 'No matching items found.\n',
        stderr: '',
      }
    }

    const { items } = await drainPaginatedTool(client, 'search_workspace', baseArgs, ctx.signal)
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
      (item) =>
        `[${strField(item, 'kind')}] ${typeof item['key'] === 'string' && item['key'] ? `${item['key']} ` : ''}${strField(item, 'title')} (${strField(item, 'id')})`,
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

export async function runBacklinksCommand(
  args: string[],
  ctx: CrudRuntimeContext,
): Promise<CrudCommandResult> {
  const jsonHint = args.includes('--json')
  try {
    const group = getCommandGroupSpec('backlinks')
    const spec = group.leaf!
    if (args.length === 0) {
      return { exitCode: 0, stdout: formatGroupHelp(group), stderr: '' }
    }
    const parsed = parseCommandArgs(spec, args)
    if (parsed.help) {
      return { exitCode: 0, stdout: formatSubcommandHelp(group, spec), stderr: '' }
    }

    const kind = parsed.positionals[0]
    const id = parsed.positionals[1]
    if (!kind || !id) {
      throw new CliInputError(
        'missing_required_args',
        'Usage: supersonic backlinks <task|document|event> <id> [--cursor <cursor>] [--json]',
      )
    }
    if (kind !== 'task' && kind !== 'document' && kind !== 'event') {
      throw new CliInputError(
        'invalid_kind',
        `Invalid backlinks kind "${kind}". Expected task, document, or event.`,
      )
    }

    const cursor = parsed.strings.get('--cursor')
    const { serverOverride, readonly, jsonMode } = getCommonClientOptions(parsed)
    const interactive = !jsonMode && isInteractiveTty(ctx.stdin, ctx.stdout)
    const { client, serverUrl } = createAuthenticatedMcpClient(ctx, {
      ...(serverOverride ? { serverOverride } : {}),
      readonly,
    })

    const projectIdArg = parsed.strings.get('--project')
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

    const baseArgs: Record<string, unknown> = {
      project_id: resolved.projectId,
      kind,
      id,
    }

    if (cursor !== undefined) {
      const raw = await client.callTool('backlinks', { ...baseArgs, cursor }, ctx.signal)
      const page = isPlainRecord(raw) ? raw : {}
      const items = extractRecordItems(page['items'])
      if (jsonMode) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify(
            {
              server_url: serverUrl,
              project_id: resolved.projectId,
              kind,
              id,
              items,
              next: page['next'] ?? null,
            },
            null,
            2,
          )}\n`,
          stderr: '',
        }
      }
      const lines = items.map(
        (item) =>
          `[${strField(item, 'kind')}] ${strField(item, 'title')} (${strField(item, 'id')})`,
      )
      return {
        exitCode: 0,
        stdout: lines.length > 0 ? `${lines.join('\n')}\n` : 'No backlinks found.\n',
        stderr: '',
      }
    }

    const { items } = await drainPaginatedTool(client, 'backlinks', baseArgs, ctx.signal)
    if (jsonMode) {
      return {
        exitCode: 0,
        stdout: `${JSON.stringify(
          {
            server_url: serverUrl,
            project_id: resolved.projectId,
            kind,
            id,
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
      (item) => `[${strField(item, 'kind')}] ${strField(item, 'title')} (${strField(item, 'id')})`,
    )
    return {
      exitCode: 0,
      stdout: lines.length > 0 ? `${lines.join('\n')}\n` : 'No backlinks found.\n',
      stderr: '',
    }
  } catch (err) {
    return formatErrorResult(err, jsonHint)
  }
}

export async function runEventsCommand(
  args: string[],
  ctx: CrudRuntimeContext,
): Promise<CrudCommandResult> {
  const jsonHint = args.includes('--json')
  try {
    const group = getCommandGroupSpec('events')
    const split = splitGroupSubcommand(group, args)
    if (split.showGroupHelp || !split.subcommand) {
      return { exitCode: 0, stdout: formatGroupHelp(group), stderr: '' }
    }
    const parsed = parseCommandArgs(split.subcommand, split.remainingArgs)
    if (parsed.help) {
      return { exitCode: 0, stdout: formatSubcommandHelp(group, split.subcommand), stderr: '' }
    }
    const { serverOverride, readonly, jsonMode } = getCommonClientOptions(parsed)
    const interactive = !jsonMode && isInteractiveTty(ctx.stdin, ctx.stdout)
    const { client, serverUrl } = createAuthenticatedMcpClient(ctx, {
      ...(serverOverride ? { serverOverride } : {}),
      readonly,
    })

    const projectIdArg = parsed.strings.get('--project')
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

    const subName = split.subcommand.name

    if (subName === 'list') {
      const cursor = parsed.strings.get('--cursor')
      const baseArgs: Record<string, unknown> = {
        action: 'list',
        project_id: resolved.projectId,
      }
      if (cursor !== undefined) {
        const raw = await client.callTool('manage_events', { ...baseArgs, cursor }, ctx.signal)
        const page = isPlainRecord(raw) ? raw : {}
        const items = extractRecordItems(page['items'])
        if (jsonMode) {
          return {
            exitCode: 0,
            stdout: `${JSON.stringify(
              {
                server_url: serverUrl,
                project_id: resolved.projectId,
                items,
                next: page['next'] ?? null,
              },
              null,
              2,
            )}\n`,
            stderr: '',
          }
        }
        const lines = items.map(
          (ev) =>
            `${strField(ev, 'title')} (${strField(ev, 'starts_at')} -> ${strField(ev, 'ends_at')}) [${strField(ev, 'id')}]`,
        )
        return {
          exitCode: 0,
          stdout: lines.length > 0 ? `${lines.join('\n')}\n` : 'No events found.\n',
          stderr: '',
        }
      }

      const { items } = await drainPaginatedTool(client, 'manage_events', baseArgs, ctx.signal)
      if (jsonMode) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify(
            { server_url: serverUrl, project_id: resolved.projectId, items, next: null },
            null,
            2,
          )}\n`,
          stderr: '',
        }
      }
      const lines = items.map(
        (ev) =>
          `${strField(ev, 'title')} (${strField(ev, 'starts_at')} -> ${strField(ev, 'ends_at')}) [${strField(ev, 'id')}]`,
      )
      return {
        exitCode: 0,
        stdout: lines.length > 0 ? `${lines.join('\n')}\n` : 'No events found.\n',
        stderr: '',
      }
    }

    if (subName === 'create') {
      const title = parsed.strings.get('--title')?.trim()
      const startsAt = parsed.strings.get('--starts-at')?.trim()
      const endsAt = parsed.strings.get('--ends-at')?.trim()
      if (!title || !startsAt || !endsAt) {
        throw new CliInputError(
          'missing_required_args',
          'Usage: supersonic events create --title <title> --starts-at <iso> --ends-at <iso> [--document-id <uuid>] [--task-id <uuid>...]',
        )
      }
      const rawDocId = parsed.strings.get('--document-id')
      const documentId = rawDocId !== undefined ? parseNullableStringValue(rawDocId) : undefined
      const taskIds = parsed.stringArrays.get('--task-id')

      const result = await client.callTool(
        'manage_events',
        {
          action: 'create',
          project_id: resolved.projectId,
          title,
          starts_at: startsAt,
          ends_at: endsAt,
          ...(documentId !== undefined ? { document_id: documentId } : {}),
          ...(taskIds && taskIds.length > 0 ? { task_ids: [...taskIds] } : {}),
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      const rec = isPlainRecord(result) ? result : {}
      return {
        exitCode: 0,
        stdout: `Created event "${strField(rec, 'title', title)}" (${strField(rec, 'id')})\n`,
        stderr: '',
      }
    }

    if (subName === 'update') {
      const eventId = parsed.positionals[0]
      if (!eventId) {
        throw new CliInputError(
          'missing_event_id',
          'Usage: supersonic events update <event-id> [...]',
        )
      }
      const rawTitle = parsed.strings.get('--title')
      const rawStartsAt = parsed.strings.get('--starts-at')
      const rawEndsAt = parsed.strings.get('--ends-at')
      const rawDocId = parsed.strings.get('--document-id')
      const clearDocument = parsed.booleans.get('--clear-document') === true
      const taskIdsFlag = parsed.stringArrays.get('--task-id')
      const clearTasks = parsed.booleans.get('--clear-tasks') === true

      if (rawDocId !== undefined && clearDocument) {
        throw new CliInputError(
          'conflicting_flags',
          'Cannot combine --document-id and --clear-document.',
        )
      }
      if (taskIdsFlag !== undefined && clearTasks) {
        throw new CliInputError('conflicting_flags', 'Cannot combine --task-id and --clear-tasks.')
      }

      const hasAnyUpdate =
        rawTitle !== undefined ||
        rawStartsAt !== undefined ||
        rawEndsAt !== undefined ||
        rawDocId !== undefined ||
        clearDocument ||
        taskIdsFlag !== undefined ||
        clearTasks
      if (!hasAnyUpdate) {
        throw new CliInputError(
          'missing_update_fields',
          'Provide at least one field to update (--title, --starts-at, --ends-at, --document-id, --clear-document, --task-id, or --clear-tasks).',
        )
      }

      const hasDocChoice = rawDocId !== undefined || clearDocument
      const hasTasksChoice = taskIdsFlag !== undefined || clearTasks
      const needsExisting =
        rawTitle === undefined ||
        rawStartsAt === undefined ||
        rawEndsAt === undefined ||
        !hasDocChoice ||
        !hasTasksChoice

      let existing: Record<string, unknown> | undefined
      if (needsExisting) {
        const { items } = await drainPaginatedTool(
          client,
          'manage_events',
          { action: 'list', project_id: resolved.projectId },
          ctx.signal,
        )
        existing = items.find((item) => item['id'] === eventId)
        if (!existing) {
          throw new CliInputError(
            'event_not_found',
            `Event "${eventId}" was not found in project ${resolved.projectId}.`,
          )
        }
      }

      const title = rawTitle ?? strField(existing, 'title')
      const startsAt = rawStartsAt ?? strField(existing, 'starts_at')
      const endsAt = rawEndsAt ?? strField(existing, 'ends_at')
      const documentId: string | null = clearDocument
        ? null
        : rawDocId !== undefined
          ? parseNullableStringValue(rawDocId)
          : typeof existing?.['document_id'] === 'string'
            ? existing['document_id']
            : null
      const taskIds: string[] = clearTasks
        ? []
        : taskIdsFlag !== undefined
          ? [...taskIdsFlag]
          : Array.isArray(existing?.['task_ids'])
            ? existing['task_ids'].map(String)
            : []

      const result = await client.callTool(
        'manage_events',
        {
          action: 'update',
          project_id: resolved.projectId,
          event_id: eventId,
          title,
          starts_at: startsAt,
          ends_at: endsAt,
          document_id: documentId,
          task_ids: taskIds,
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return { exitCode: 0, stdout: `Updated event ${eventId}\n`, stderr: '' }
    }

    if (subName === 'delete') {
      const eventId = parsed.positionals[0]
      if (!eventId) {
        throw new CliInputError('missing_event_id', 'Usage: supersonic events delete <event-id>')
      }
      const result = await client.callTool(
        'manage_events',
        {
          action: 'delete',
          project_id: resolved.projectId,
          event_id: eventId,
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return { exitCode: 0, stdout: `Deleted event ${eventId}\n`, stderr: '' }
    }

    throw new CliInputError('unknown_subcommand', `Unknown events subcommand.`)
  } catch (err) {
    return formatErrorResult(err, jsonHint)
  }
}

function buildRecurringFieldsPayload(parsed: ParsedCommandInput): Record<string, unknown> {
  const title = parsed.strings.get('--title')
  const description = parsed.strings.get('--description')
  const stage = parsed.strings.get('--stage')
  const cadence = parsed.strings.get('--cadence')
  const timeOfDay = parsed.strings.get('--time-of-day')
  if (timeOfDay !== undefined && !/^([01]\d|2[0-3]):([0-5]\d)$/.test(timeOfDay)) {
    throw new CliInputError(
      'invalid_time_of_day',
      `Invalid --time-of-day "${timeOfDay}". Expected 24-hour UTC HH:MM (e.g. 09:00).`,
    )
  }
  const interval = parsed.integers.get('--interval')
  const daysOfWeek = parsed.integerArrays.get('--day-of-week')
  const dayOfMonth = parsed.integers.get('--day-of-month')
  const dueOffsetDays = parsed.integers.get('--due-offset-days')
  const rawEvidenceId = parsed.strings.get('--evidence-id')
  const evidenceId =
    rawEvidenceId !== undefined ? parseNullableStringValue(rawEvidenceId) : undefined
  const paused = parsed.booleans.get('--paused')
  const assigneeFields = parseAssigneeFields(parsed)

  return {
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(stage !== undefined ? { status: stage } : {}),
    ...(cadence !== undefined ? { cadence } : {}),
    ...(timeOfDay !== undefined ? { time_of_day: timeOfDay } : {}),
    ...(interval !== undefined && interval !== null ? { interval } : {}),
    ...(daysOfWeek && daysOfWeek.length > 0 ? { days_of_week: [...daysOfWeek] } : {}),
    ...(dayOfMonth !== undefined ? { day_of_month: dayOfMonth } : {}),
    ...(dueOffsetDays !== undefined ? { due_offset_days: dueOffsetDays } : {}),
    ...(evidenceId !== undefined ? { evidence_id: evidenceId } : {}),
    ...(paused !== undefined ? { paused } : {}),
    ...assigneeFields,
  }
}

export async function runRecurringCommand(
  args: string[],
  ctx: CrudRuntimeContext,
): Promise<CrudCommandResult> {
  const jsonHint = args.includes('--json')
  try {
    const group = getCommandGroupSpec('recurring')
    const split = splitGroupSubcommand(group, args)
    if (split.showGroupHelp || !split.subcommand) {
      return { exitCode: 0, stdout: formatGroupHelp(group), stderr: '' }
    }
    const parsed = parseCommandArgs(split.subcommand, split.remainingArgs)
    if (parsed.help) {
      return { exitCode: 0, stdout: formatSubcommandHelp(group, split.subcommand), stderr: '' }
    }
    const { serverOverride, readonly, jsonMode } = getCommonClientOptions(parsed)
    const interactive = !jsonMode && isInteractiveTty(ctx.stdin, ctx.stdout)
    const { client, serverUrl } = createAuthenticatedMcpClient(ctx, {
      ...(serverOverride ? { serverOverride } : {}),
      readonly,
    })

    const projectIdArg = parsed.strings.get('--project')
    const boardIdArg = parsed.strings.get('--board')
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

    const subName = split.subcommand.name

    if (subName === 'list') {
      const cursor = parsed.strings.get('--cursor')
      const baseArgs: Record<string, unknown> = {
        action: 'list',
        project_id: resolved.projectId,
        board_id: resolved.boardId,
      }
      if (cursor !== undefined) {
        const raw = await client.callTool(
          'manage_recurring_tasks',
          { ...baseArgs, cursor },
          ctx.signal,
        )
        const page = isPlainRecord(raw) ? raw : {}
        const items = extractRecordItems(page['items'])
        if (jsonMode) {
          return {
            exitCode: 0,
            stdout: `${JSON.stringify(
              {
                server_url: serverUrl,
                project_id: resolved.projectId,
                board_id: resolved.boardId,
                items,
                next: page['next'] ?? null,
              },
              null,
              2,
            )}\n`,
            stderr: '',
          }
        }
        const lines = items.map(
          (item) =>
            `${strField(item, 'title')} [${strField(item, 'cadence')} ${strField(item, 'time_of_day')} UTC] (${strField(item, 'id')})`,
        )
        return {
          exitCode: 0,
          stdout: lines.length > 0 ? `${lines.join('\n')}\n` : 'No recurring schedules found.\n',
          stderr: '',
        }
      }

      const { items } = await drainPaginatedTool(
        client,
        'manage_recurring_tasks',
        baseArgs,
        ctx.signal,
      )
      if (jsonMode) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify(
            {
              server_url: serverUrl,
              project_id: resolved.projectId,
              board_id: resolved.boardId,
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
        (item) =>
          `${strField(item, 'title')} [${strField(item, 'cadence')} ${strField(item, 'time_of_day')} UTC] (${strField(item, 'id')})`,
      )
      return {
        exitCode: 0,
        stdout: lines.length > 0 ? `${lines.join('\n')}\n` : 'No recurring schedules found.\n',
        stderr: '',
      }
    }

    if (subName === 'create') {
      const fields = buildRecurringFieldsPayload(parsed)
      if (
        typeof fields['title'] !== 'string' ||
        typeof fields['status'] !== 'string' ||
        typeof fields['cadence'] !== 'string' ||
        typeof fields['time_of_day'] !== 'string'
      ) {
        throw new CliInputError(
          'missing_required_args',
          'Usage: supersonic recurring create --title <title> --stage <stage> --cadence <daily|weekly|monthly> --time-of-day <HH:MM> [...]',
        )
      }
      const result = await client.callTool(
        'manage_recurring_tasks',
        {
          action: 'create',
          project_id: resolved.projectId,
          board_id: resolved.boardId,
          ...fields,
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      const rec = isPlainRecord(result) ? result : {}
      return {
        exitCode: 0,
        stdout: `Created recurring schedule "${strField(rec, 'title', strField(fields, 'title'))}" (${strField(rec, 'id')})\n`,
        stderr: '',
      }
    }

    if (subName === 'update') {
      const recurringId = parsed.positionals[0]
      if (!recurringId) {
        throw new CliInputError(
          'missing_recurring_id',
          'Usage: supersonic recurring update <recurring-id> [...]',
        )
      }
      const fields = buildRecurringFieldsPayload(parsed)
      if (Object.keys(fields).length === 0) {
        throw new CliInputError(
          'missing_update_fields',
          'Provide at least one field to update on the recurring schedule.',
        )
      }
      const result = await client.callTool(
        'manage_recurring_tasks',
        {
          action: 'update',
          project_id: resolved.projectId,
          board_id: resolved.boardId,
          recurring_task_id: recurringId,
          ...fields,
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return { exitCode: 0, stdout: `Updated recurring schedule ${recurringId}\n`, stderr: '' }
    }

    if (subName === 'delete') {
      const recurringId = parsed.positionals[0]
      if (!recurringId) {
        throw new CliInputError(
          'missing_recurring_id',
          'Usage: supersonic recurring delete <recurring-id>',
        )
      }
      const result = await client.callTool(
        'manage_recurring_tasks',
        {
          action: 'delete',
          project_id: resolved.projectId,
          board_id: resolved.boardId,
          recurring_task_id: recurringId,
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return { exitCode: 0, stdout: `Deleted recurring schedule ${recurringId}\n`, stderr: '' }
    }

    throw new CliInputError('unknown_subcommand', `Unknown recurring subcommand.`)
  } catch (err) {
    return formatErrorResult(err, jsonHint)
  }
}

function stripAuthorizationHeader(headers: Record<string, string>): Record<string, string> {
  const sanitized: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'authorization') {
      continue
    }
    sanitized[key] = value
  }
  return sanitized
}

export async function runAttachmentsCommand(
  args: string[],
  ctx: CrudRuntimeContext,
): Promise<CrudCommandResult> {
  const jsonHint = args.includes('--json')
  try {
    const group = getCommandGroupSpec('attachments')
    const split = splitGroupSubcommand(group, args)
    if (split.showGroupHelp || !split.subcommand) {
      return { exitCode: 0, stdout: formatGroupHelp(group), stderr: '' }
    }
    const parsed = parseCommandArgs(split.subcommand, split.remainingArgs)
    if (parsed.help) {
      return { exitCode: 0, stdout: formatSubcommandHelp(group, split.subcommand), stderr: '' }
    }
    const { serverOverride, readonly, jsonMode } = getCommonClientOptions(parsed)
    const interactive = !jsonMode && isInteractiveTty(ctx.stdin, ctx.stdout)
    const { client, serverUrl } = createAuthenticatedMcpClient(ctx, {
      ...(serverOverride ? { serverOverride } : {}),
      readonly,
    })

    const projectIdArg = parsed.strings.get('--project')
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

    const subName = split.subcommand.name

    if (subName === 'read') {
      const attachmentId = parsed.positionals[0]
      if (!attachmentId) {
        throw new CliInputError(
          'missing_attachment_id',
          'Usage: supersonic attachments read <attachment-id> [--out <path>]',
        )
      }
      const outPath = parsed.strings.get('--out')
      const metadata = await client.callTool(
        'read_attachment',
        { project_id: resolved.projectId, attachment_id: attachmentId },
        ctx.signal,
      )
      const rec = isPlainRecord(metadata) ? metadata : {}

      if (outPath !== undefined) {
        const downloadUrl = typeof rec['download_url'] === 'string' ? rec['download_url'] : null
        if (!downloadUrl) {
          throw new CliInputError(
            'download_unavailable',
            `Attachment ${attachmentId} does not have a ready download_url.`,
          )
        }
        // Presigned download URLs are self-authenticated; never send Authorization header.
        const response = await fetch(downloadUrl, {
          method: 'GET',
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        })
        if (!response.ok) {
          throw new CliInputError(
            'download_failed',
            `Failed to download attachment ${attachmentId}: HTTP ${String(response.status)}.`,
          )
        }
        const bytes = new Uint8Array(await response.arrayBuffer())
        await mkdir(dirname(outPath), { recursive: true })
        await writeFile(outPath, bytes)

        if (jsonMode) {
          return {
            exitCode: 0,
            stdout: `${JSON.stringify(
              {
                server_url: serverUrl,
                project_id: resolved.projectId,
                ...rec,
                saved_path: outPath,
                bytes_written: bytes.byteLength,
              },
              null,
              2,
            )}\n`,
            stderr: '',
          }
        }
        return {
          exitCode: 0,
          stdout: `Downloaded attachment ${attachmentId} (${String(bytes.byteLength)} bytes) to ${outPath}\n`,
          stderr: '',
        }
      }

      if (jsonMode) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify(
            { server_url: serverUrl, project_id: resolved.projectId, ...rec },
            null,
            2,
          )}\n`,
          stderr: '',
        }
      }
      const lines = [
        `${strField(rec, 'filename', attachmentId)} (${strField(rec, 'id', attachmentId)})`,
        `Type: ${strField(rec, 'content_type', 'unknown')} (${strField(rec, 'byte_size', '0')} bytes)`,
        `Status: ${strField(rec, 'status', 'unknown')}`,
        ...(typeof rec['markdown_url'] === 'string'
          ? [`Markdown URL: ${rec['markdown_url']}`]
          : []),
        ...(typeof rec['download_url'] === 'string'
          ? [`Download URL: ${rec['download_url']}`]
          : []),
      ]
      return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
    }

    if (subName === 'upload') {
      const mode = parsed.strings.get('--mode') ?? 'presign'

      if (mode === 'complete') {
        const attachmentId = parsed.strings.get('--attachment-id')
        if (!attachmentId) {
          throw new CliInputError(
            'missing_attachment_id',
            'Usage: supersonic attachments upload --mode complete --attachment-id <uuid>',
          )
        }
        const completed = await client.callTool(
          'upload_attachment',
          {
            mode: 'complete',
            project_id: resolved.projectId,
            attachment_id: attachmentId,
          },
          ctx.signal,
        )
        if (jsonMode) {
          return { exitCode: 0, stdout: `${JSON.stringify(completed, null, 2)}\n`, stderr: '' }
        }
        const rec = isPlainRecord(completed) ? completed : {}
        const markdown = typeof rec['markdown'] === 'string' ? rec['markdown'] : ''
        return {
          exitCode: 0,
          stdout: markdown
            ? `Uploaded attachment: ${markdown}\n`
            : `Completed attachment ${attachmentId}\n`,
          stderr: '',
        }
      }

      const filePath = parsed.positionals[0]
      if (!filePath) {
        throw new CliInputError(
          'missing_file',
          'Usage: supersonic attachments upload <file> [--content-type <mime>] [--filename <name>]',
        )
      }

      let bytes: Buffer
      try {
        bytes = await readFile(filePath)
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        throw new CliInputError('file_read_error', `Failed to read file "${filePath}": ${reason}`)
      }
      if (bytes.byteLength < 1) {
        throw new CliInputError('invalid_file', `Cannot upload empty file "${filePath}".`)
      }

      const filename = parsed.strings.get('--filename')?.trim() || basename(filePath)
      const contentType =
        parsed.strings.get('--content-type')?.trim() || inferMimeTypeFromFilename(filename)

      if (mode === 'inline') {
        const uploaded = await client.callTool(
          'upload_attachment',
          {
            mode: 'inline',
            project_id: resolved.projectId,
            filename,
            content_type: contentType,
            data_base64: bytes.toString('base64'),
          },
          ctx.signal,
        )
        if (jsonMode) {
          return { exitCode: 0, stdout: `${JSON.stringify(uploaded, null, 2)}\n`, stderr: '' }
        }
        const rec = isPlainRecord(uploaded) ? uploaded : {}
        const markdown = typeof rec['markdown'] === 'string' ? rec['markdown'] : ''
        return {
          exitCode: 0,
          stdout: markdown ? `Uploaded ${filename}: ${markdown}\n` : `Uploaded ${filename}\n`,
          stderr: '',
        }
      }

      // Default presigned 3-step flow: presign -> direct PUT (stripping Authorization) -> complete
      const presigned = await client.callTool(
        'upload_attachment',
        {
          mode: 'presign',
          project_id: resolved.projectId,
          filename,
          content_type: contentType,
          byte_size: bytes.byteLength,
        },
        ctx.signal,
      )
      const presignRec = isPlainRecord(presigned) ? presigned : {}
      const attachmentRec = isPlainRecord(presignRec['attachment']) ? presignRec['attachment'] : {}
      const uploadRec = isPlainRecord(presignRec['upload']) ? presignRec['upload'] : {}
      const attachmentId = typeof attachmentRec['id'] === 'string' ? attachmentRec['id'] : ''
      const uploadUrl = typeof uploadRec['url'] === 'string' ? uploadRec['url'] : ''
      const uploadMethod = typeof uploadRec['method'] === 'string' ? uploadRec['method'] : 'PUT'

      if (!attachmentId || !uploadUrl) {
        throw new CliInputError(
          'invalid_presign_response',
          'Server presign response was missing attachment.id or upload.url.',
        )
      }

      const rawHeaders: Record<string, string> = {}
      if (isPlainRecord(uploadRec['headers'])) {
        for (const [k, v] of Object.entries(uploadRec['headers'])) {
          if (typeof v === 'string') {
            rawHeaders[k] = v
          }
        }
      }
      const uploadHeaders = stripAuthorizationHeader(rawHeaders)
      if (!Object.keys(uploadHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        uploadHeaders['content-type'] = contentType
      }

      const putResponse = await fetch(uploadUrl, {
        method: uploadMethod,
        headers: uploadHeaders,
        body: new Uint8Array(bytes),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
      if (!putResponse.ok) {
        throw new CliInputError(
          'storage_upload_failed',
          `Presigned storage upload failed with HTTP ${String(putResponse.status)}.`,
        )
      }

      const completed = await client.callTool(
        'upload_attachment',
        {
          mode: 'complete',
          project_id: resolved.projectId,
          attachment_id: attachmentId,
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(completed, null, 2)}\n`, stderr: '' }
      }
      const completedRec = isPlainRecord(completed) ? completed : {}
      const markdown = typeof completedRec['markdown'] === 'string' ? completedRec['markdown'] : ''
      return {
        exitCode: 0,
        stdout: markdown
          ? `Uploaded ${filename}: ${markdown}\n`
          : `Uploaded ${filename} (${attachmentId})\n`,
        stderr: '',
      }
    }

    throw new CliInputError('unknown_subcommand', `Unknown attachments subcommand.`)
  } catch (err) {
    return formatErrorResult(err, jsonHint)
  }
}
