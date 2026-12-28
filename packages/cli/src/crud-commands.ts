import { DEFAULT_PROJECT_WORKFLOW } from '@supersonic/core'
import {
  CliInputError,
  createStdinState,
  formatGroupHelp,
  formatSubcommandHelp,
  getCommandGroupSpec,
  parseCommandArgs,
  splitGroupSubcommand,
} from './crud-spec'
import {
  createAuthenticatedMcpClient,
  formatErrorResult,
  getCommonClientOptions,
  isPlainRecord,
  loadOptionalJsonObjectFlag,
  resolveOptionalRunId,
  strField,
  type CrudCommandResult,
  type CrudRuntimeContext,
} from './crud-shared'
import { resolveProjectAndBoard, resolveProjectOnly } from './project-resolution'
import { isInteractiveTty } from './runner-wizard'

export { type CrudCommandResult, type CrudRuntimeContext } from './crud-shared'
export { runTasksCommand } from './crud-tasks'
export { runBacklinksCommand, runDocsCommand, runSearchCommand } from './crud-knowledge'
export {
  inferMimeTypeFromFilename,
  runAttachmentsCommand,
  runEventsCommand,
  runRecurringCommand,
} from './crud-workspace'
export { runWorkersCommand } from './crud-workers'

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
export const WORKERS_HELP_TEXT = formatGroupHelp(getCommandGroupSpec('workers'))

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

    if (split.subcommand.name === 'rename') {
      const name = parsed.strings.get('--name')?.trim()
      if (!name) {
        throw new CliInputError(
          'missing_name',
          'Missing required --name flag for "supersonic projects rename".',
        )
      }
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
      const result = await client.callTool(
        'rename_project',
        { project_id: resolved.projectId, name },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      const rec = isPlainRecord(result) ? result : {}
      const projectRec = isPlainRecord(rec['project']) ? rec['project'] : rec
      const id = strField(projectRec, 'id', resolved.projectId)
      const renamedName = strField(projectRec, 'name', name)
      return { exitCode: 0, stdout: `Renamed project "${renamedName}" (${id})\n`, stderr: '' }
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
