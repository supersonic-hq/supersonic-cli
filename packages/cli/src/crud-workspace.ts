import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, extname } from 'node:path'
import {
  CliInputError,
  formatGroupHelp,
  formatSubcommandHelp,
  getCommandGroupSpec,
  parseCommandArgs,
  parseNullableStringValue,
  splitGroupSubcommand,
  type ParsedCommandInput,
} from './crud-spec'
import {
  createAuthenticatedMcpClient,
  drainPaginatedTool,
  extractRecordItems,
  formatErrorResult,
  getCommonClientOptions,
  isPlainRecord,
  parseAssigneeFields,
  strField,
  type CrudCommandResult,
  type CrudRuntimeContext,
} from './crud-shared'
import { resolveProjectAndBoard, resolveProjectOnly } from './project-resolution'
import { isInteractiveTty } from './runner-wizard'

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
        project_id: resolved.projectId,
      }
      if (cursor !== undefined) {
        const raw = await client.callTool('list_events', { ...baseArgs, cursor }, ctx.signal)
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

      const { items } = await drainPaginatedTool(client, 'list_events', baseArgs, ctx.signal)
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
          'list_events',
          { project_id: resolved.projectId },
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
        project_id: resolved.projectId,
        board_id: resolved.boardId,
      }
      if (cursor !== undefined) {
        const raw = await client.callTool(
          'list_recurring_tasks',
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
        'list_recurring_tasks',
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
          'Usage: supersonic attachments upload <file> [--display <inline|attachment>] [--content-type <mime>] [--filename <name>]',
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
      const display = parsed.strings.get('--display')

      if (mode === 'inline') {
        const uploaded = await client.callTool(
          'upload_attachment',
          {
            mode: 'inline',
            project_id: resolved.projectId,
            filename,
            content_type: contentType,
            data_base64: bytes.toString('base64'),
            ...(display !== undefined ? { display } : {}),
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
          ...(display !== undefined ? { display } : {}),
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
