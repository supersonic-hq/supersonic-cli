import {
  SupersonicRestClient,
  loadCredential,
  resolveConfigDir,
  resolveServerUrl,
  type BoardListener,
} from '@supersonic/core'
import {
  CliInputError,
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
  strField,
  type CrudCommandResult,
  type CrudRuntimeContext,
} from './crud-shared'
import { resolveProjectAndBoard } from './project-resolution'
import { isInteractiveTty } from './runner-wizard'

function createAuthenticatedRestClient(
  ctx: CrudRuntimeContext,
  options: { serverOverride?: string },
): { client: SupersonicRestClient; serverUrl: string } {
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
  return {
    client: new SupersonicRestClient({
      serverUrl,
      token: cred.access_token,
    }),
    serverUrl,
  }
}

function parseRoleValues(rawRoles: readonly string[] | undefined): string[] {
  if (!rawRoles || rawRoles.length === 0) {
    return []
  }
  const seen = new Set<string>()
  const roles: string[] = []
  for (const entry of rawRoles) {
    for (const part of entry.split(',')) {
      const trimmed = part.trim()
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed)
        roles.push(trimmed)
      }
    }
  }
  return roles
}

function formatListenerLine(listener: BoardListener): string {
  const sourceLabel =
    listener.source === 'tui' ? 'TUI' : listener.source === 'skill' ? 'Skill' : 'Stream'
  const modeLabel =
    listener.mode === 'poll' && listener.poll_interval_seconds !== null
      ? `poll/${String(listener.poll_interval_seconds)}s`
      : listener.mode
  const owner = listener.owner_handle ? `@${listener.owner_handle.replace(/^@/, '')}` : 'unknown'
  const roles = listener.roles.join(', ')
  return `  - ${sourceLabel} (${modeLabel}) ${owner} [${roles}] worker=${listener.worker_id} expires=${listener.expires_at}`
}

export async function runWorkersCommand(
  args: string[],
  ctx: CrudRuntimeContext,
): Promise<CrudCommandResult> {
  const jsonHint = args.includes('--json')
  try {
    const group = getCommandGroupSpec('workers')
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
    const projectIdArg = parsed.strings.get('--project')
    const boardIdArg = parsed.strings.get('--board')

    if (split.subcommand.name === 'list') {
      const { client, serverUrl } = createAuthenticatedRestClient(
        ctx,
        serverOverride ? { serverOverride } : {},
      )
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
      const result = await client.listBoardListeners(
        resolved.projectId,
        resolved.boardId,
        ctx.signal,
      )

      if (jsonMode) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify(
            {
              server_url: serverUrl,
              project_id: resolved.projectId,
              ...result,
            },
            null,
            2,
          )}\n`,
          stderr: '',
        }
      }

      const roleSummary = Object.entries(result.role_counts)
        .map(([role, count]) => `${role} (${String(count)})`)
        .join(', ')
      const lines = [`Board listeners (${result.board_id})`]
      if (roleSummary) {
        lines.push(`Roles: ${roleSummary}`)
      }
      if (result.listeners.length === 0) {
        lines.push('No active role listeners.')
      } else {
        for (const listener of result.listeners) {
          lines.push(formatListenerLine(listener))
        }
      }
      return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
    }

    const { client } = createAuthenticatedMcpClient(ctx, {
      ...(serverOverride ? { serverOverride } : {}),
      readonly,
    })

    if (split.subcommand.name === 'heartbeat') {
      const workerId = parsed.strings.get('--worker-id')?.trim()
      if (!workerId) {
        throw new CliInputError(
          'missing_worker_id',
          'Missing required --worker-id flag for "supersonic workers heartbeat".',
        )
      }
      const roles = parseRoleValues(parsed.stringArrays.get('--role'))
      if (roles.length === 0) {
        throw new CliInputError(
          'missing_roles',
          'Missing required --role flag for "supersonic workers heartbeat".',
        )
      }
      const source = parsed.strings.get('--source')
      const mode = parsed.strings.get('--mode')
      const pollInterval = parsed.integers.get('--poll-interval-seconds')
      const ttlSeconds = parsed.integers.get('--ttl-seconds')

      if (mode === 'poll' && (pollInterval === undefined || pollInterval === null)) {
        throw new CliInputError(
          'missing_poll_interval',
          '--poll-interval-seconds is required when --mode poll is set.',
        )
      }
      if (mode !== 'poll' && pollInterval !== undefined && pollInterval !== null) {
        throw new CliInputError(
          'invalid_poll_interval',
          '--poll-interval-seconds can only be set when --mode poll is specified.',
        )
      }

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

      const payload: Record<string, unknown> = {
        action: 'heartbeat',
        project_id: resolved.projectId,
        board_id: resolved.boardId,
        worker_id: workerId,
        roles,
        ...(source !== undefined ? { source } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(pollInterval !== undefined ? { poll_interval_seconds: pollInterval } : {}),
        ...(ttlSeconds !== undefined && ttlSeconds !== null ? { ttl_seconds: ttlSeconds } : {}),
      }

      const result = await client.callTool('worker_heartbeat', payload, ctx.signal)
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      const rec = isPlainRecord(result) ? result : {}
      const outRoles = Array.isArray(rec['roles'])
        ? rec['roles'].map(String).join(', ')
        : roles.join(', ')
      const expiresAt = strField(rec, 'expires_at')
      return {
        exitCode: 0,
        stdout: `Heartbeat recorded for ${workerId} (roles: ${outRoles}${expiresAt ? `; expires ${expiresAt}` : ''}).\n`,
        stderr: '',
      }
    }

    if (split.subcommand.name === 'stop') {
      const workerId = (parsed.strings.get('--worker-id') ?? parsed.positionals[0] ?? '').trim()
      if (!workerId) {
        throw new CliInputError(
          'missing_worker_id',
          'Usage: supersonic workers stop --worker-id <id> [--project <id>] [--board <id>]',
        )
      }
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
      const result = await client.callTool(
        'worker_heartbeat',
        {
          action: 'stop',
          project_id: resolved.projectId,
          board_id: resolved.boardId,
          worker_id: workerId,
        },
        ctx.signal,
      )
      if (jsonMode) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' }
      }
      return {
        exitCode: 0,
        stdout: `Stopped worker listener ${workerId} on board ${resolved.boardId}.\n`,
        stderr: '',
      }
    }

    throw new CliInputError('unknown_subcommand', 'Unknown workers subcommand.')
  } catch (err) {
    return formatErrorResult(err, jsonHint)
  }
}
