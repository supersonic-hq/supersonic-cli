import { readFile } from 'node:fs/promises'
import {
  CliInputError,
  createStdinState,
  formatGroupHelp,
  formatSubcommandHelp,
  getCommandGroupSpec,
  loadTextInput,
  parseCommandArgs,
  parseNullableStringValue,
  splitGroupSubcommand,
} from './crud-spec'
import {
  collectActiveSubtreeIds,
  createAuthenticatedMcpClient,
  drainPaginatedTool,
  extractRecordItems,
  formatErrorResult,
  getCommonClientOptions,
  isPlainRecord,
  resolveOptionalRunId,
  strField,
  type CrudCommandResult,
  type CrudRuntimeContext,
} from './crud-shared'
import { resolveProjectOnly } from './project-resolution'
import { isInteractiveTty } from './runner-wizard'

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
      const externalSource = parsed.strings.get('--external-source')
      const externalProject = parsed.strings.get('--external-project')
      const externalId = parsed.strings.get('--external-id')
      const runId = resolveOptionalRunId(parsed)
      const page = await client.callTool(
        'create_page',
        {
          project_id: resolved.projectId,
          title,
          ...(parentId ? { parent_id: parentId } : {}),
          ...(externalSource !== undefined ? { external_source: externalSource } : {}),
          ...(externalProject !== undefined ? { external_project: externalProject } : {}),
          ...(externalId !== undefined ? { external_id: externalId } : {}),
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
