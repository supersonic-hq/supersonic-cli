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
} from './crud-spec'
import {
  createAuthenticatedMcpClient,
  drainPaginatedTool,
  extractRecordItems,
  formatErrorResult,
  getCommonClientOptions,
  isPlainRecord,
  parseAssigneeFields,
  resolveClaimRunId,
  resolveOptionalRunId,
  resolveStrictRunId,
  strField,
  type CrudCommandResult,
  type CrudRuntimeContext,
} from './crud-shared'
import { resolveProjectAndBoard } from './project-resolution'
import { isInteractiveTty } from './runner-wizard'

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
          '--external-source',
          '--external-project',
          '--external-id',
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
      const externalSource = parsed.strings.get('--external-source')
      const externalProject = parsed.strings.get('--external-project')
      const externalId = parsed.strings.get('--external-id')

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
          ...(externalSource !== undefined ? { external_source: externalSource } : {}),
          ...(externalProject !== undefined ? { external_project: externalProject } : {}),
          ...(externalId !== undefined ? { external_id: externalId } : {}),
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
