import { randomUUID } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import {
  McpClient,
  McpRpcError,
  McpToolError,
  RestApiError,
  SupersonicRestClient,
  loadCredential,
  mcpEndpointForServer,
  resolveConfigDir,
  resolveServerUrl,
  type PageRecord,
} from '@supersonic/core'
import {
  CliInputError,
  loadJsonInput,
  parseNullableStringValue,
  type ParsedCommandInput,
  type StdinReaderState,
} from './crud-spec'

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

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function strField(
  rec: Record<string, unknown> | undefined,
  key: string,
  fallback = '',
): string {
  const value = rec?.[key]
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback
}

export function extractRecordItems(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isPlainRecord) : []
}

export function formatErrorResult(err: unknown, jsonMode: boolean): CrudCommandResult {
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

function resolveAuthenticatedServer(
  ctx: CrudRuntimeContext,
  serverOverride?: string,
): { serverUrl: string; accessToken: string } {
  const configDir = ctx.configDir ?? resolveConfigDir(ctx.env)
  const serverUrl = resolveServerUrl({
    ...(serverOverride ? { serverUrl: serverOverride } : {}),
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
  return { serverUrl, accessToken: cred.access_token }
}

export function createAuthenticatedMcpClient(
  ctx: CrudRuntimeContext,
  options: { serverOverride?: string; readonly?: boolean },
): { client: McpClient; serverUrl: string } {
  const { serverUrl, accessToken } = resolveAuthenticatedServer(ctx, options.serverOverride)
  const readonly = options.readonly === true
  return {
    client: new McpClient({
      endpoint: mcpEndpointForServer(serverUrl),
      token: accessToken,
      readonly,
    }),
    serverUrl,
  }
}

export function createAuthenticatedRestClient(
  ctx: CrudRuntimeContext,
  options: { serverOverride?: string } = {},
): { client: SupersonicRestClient; serverUrl: string } {
  const { serverUrl, accessToken } = resolveAuthenticatedServer(ctx, options.serverOverride)
  return {
    client: new SupersonicRestClient({
      serverUrl,
      token: accessToken,
    }),
    serverUrl,
  }
}

export function resolveClaimRunId(parsed: ParsedCommandInput, env: NodeJS.ProcessEnv): string {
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

export function resolveStrictRunId(parsed: ParsedCommandInput, env: NodeJS.ProcessEnv): string {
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

export function resolveOptionalRunId(parsed: ParsedCommandInput): string | undefined {
  const explicit = parsed.strings.get('--run-id')?.trim()
  return explicit && explicit.length > 0 ? explicit : undefined
}

export interface ParsedAssigneeFields {
  assignee_kind?: 'role' | 'human'
  assignee_handle?: string | null
  assignee_account_id?: string | null
  role?: string | null
}

export function parseAssigneeFields(parsed: ParsedCommandInput): ParsedAssigneeFields {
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

export function collectActiveSubtreeIds(pages: readonly PageRecord[], rootId: string): string[] {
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

export async function drainPaginatedTool(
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

export async function loadOptionalJsonObjectFlag(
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

export function getCommonClientOptions(parsed: ParsedCommandInput): {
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
