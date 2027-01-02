import type { Readable, Writable } from 'node:stream'
import { z } from 'zod'
import {
  DEFAULT_SERVER_URL,
  PROJECT_CONFIG_FILENAME,
  SUPERSONIC_VERSION,
  SupersonicRestClient,
  buildWebAppUrl,
  checkSkillDrift,
  detectAllMcpClients,
  detectInstalledSkills,
  formatSshPortForwardHint,
  formatTerminalLinkLine,
  isAutoUpdateDisabledByEnv,
  isSkillsCheckDue,
  loadCredential,
  loadCredentialSafe,
  loadUpdateState,
  loadWorkspaceConfig,
  loginWithApiKey,
  loginWithOAuthDevice,
  loginWithOAuthLoopback,
  mcpEndpointForServer,
  openWebUrl,
  redactCredential,
  resolveLoginMethod,
  resolveProjectContext,
  resolveServerUrl,
  runMcpStdioBridge,
  saveUpdateState,
  shortCommitSha,
  validateCallbackPort,
  type PassiveSkillDriftNotice,
  type WebAppView,
} from '@supersonic/core'
import {
  hasFlag,
  parseFlagValue,
  readStreamText,
  type CliResult,
  type CliRuntimeContext,
  type CliUpdaterOverrides,
} from './cli-shared'
import type { TtyWritable } from './tui-session'

export const LOGIN_HELP_TEXT = `Usage:
  supersonic login [options]

Description:
  Authenticate with Supersonic and store credentials with 0600 permissions in
  ~/.config/supersonic/credentials.json. Uses OAuth 2.1 loopback on desktop and
  automatically switches to RFC 8628 device code flow over SSH/headless shells.

Options:
  --device               Force RFC 8628 device code flow
  --loopback             Force OAuth loopback callback flow
  --callback-port PORT   Pin OAuth loopback callback port (useful with ssh -L)
  --api-key KEY          Authenticate with a revocable API key (or "-" for stdin)
  --api-key-stdin        Read the API key from stdin (avoids shell history)
  --server URL           Override Supersonic server URL
  -h, --help             Show help for login
`

export const STATUS_HELP_TEXT = `Usage:
  supersonic status [options]

Description:
  Show redacted authentication status, resolved .supersonic/config.json project/board
  context, detected MCP client configurations, and local Supersonic agent skills drift.

Options:
  --project ID   Override project ID
  --board ID     Override board ID
  --server URL   Override Supersonic server URL
  --json         Output machine-readable JSON status
  -h, --help     Show help for status
`

export const MCP_HELP_TEXT = `Usage:
  supersonic mcp [options]

Description:
  Fallback local JSON-RPC 2.0 stdio bridge for stdio-only MCP hosts.
  For Claude Code, Codex, Antigravity, OpenCode, and Grok CLI, prefer native Remote
  Streamable HTTP (https://gosupersonic.sh/mcp) via "supersonic agent setup".
  Forwards MCP calls using stored credentials and injects run_id into lease calls.

Options:
  --run-id UUID  Pin a run_id for lease attribution (defaults to SUPERSONIC_RUN_ID)
  --server URL   Override Supersonic server URL
  -h, --help     Show help for mcp
`

export const OPEN_HELP_TEXT = `Usage:
  supersonic open [task-key-or-id] [options]
  supersonic web [task-key-or-id] [options]

Description:
  Open the Supersonic web app for the current workspace's pinned board, project,
  task, documents, calendar, or activity view. Prefers SUPERSONIC_WEB_OPENER or
  Orca's embedded browser, then falls back to Rex client open, SSH OSC 8 hyperlink,
  or the local system browser.

Arguments:
  task-key-or-id  Optional task key (e.g. ENG-205) or task UUID to open directly

Options:
  --documents     Open the project's documents library
  --calendar      Open the project's calendar view
  --activity      Open the project's activity feed
  --projects      Open the projects directory (/projects)
  --project ID    Override project ID
  --board ID      Override board ID
  --server URL    Override Supersonic server URL
  --external      Bypass SUPERSONIC_WEB_OPENER and embedded browser; use client/system browser
  --print-url     Print the resolved URL without opening a browser (plain text when non-TTY)
  -h, --help      Show help for open
`

export function parseCallbackPortFlag(args: readonly string[]): number | undefined {
  const raw = parseFlagValue(args, '--callback-port')
  if (raw === undefined) {
    return undefined
  }
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid --callback-port value "${raw}": expected an integer from 1 to 65535`)
  }
  return validateCallbackPort(Number(raw.trim()))
}

export async function runLoginCommand(
  args: readonly string[],
  opts: {
    configDir: string
    env: NodeJS.ProcessEnv
    platform: NodeJS.Platform
    openBrowser: (url: string) => void | Promise<void>
    stdin?: Readable
    stdout?: Writable
    signal?: AbortSignal
  },
): Promise<CliResult> {
  if (hasFlag(args, '-h') || hasFlag(args, '--help')) {
    return { exitCode: 0, stdout: LOGIN_HELP_TEXT, stderr: '' }
  }

  const serverUrl = parseFlagValue(args, '--server') ?? DEFAULT_SERVER_URL
  const rawApiKeyFlag = parseFlagValue(args, '--api-key')
  const apiKeyFromStdin = hasFlag(args, '--api-key-stdin') || rawApiKeyFlag === '-'
  const useDevice = hasFlag(args, '--device')
  const useLoopback = hasFlag(args, '--loopback')
  const callbackPort = parseCallbackPortFlag(args)

  let explicitApiKey = apiKeyFromStdin ? undefined : rawApiKeyFlag
  if (apiKeyFromStdin) {
    explicitApiKey = (await readStreamText(opts.stdin ?? process.stdin)).trim()
  }

  const resolved = resolveLoginMethod({
    ...(explicitApiKey !== undefined ? { apiKey: explicitApiKey } : {}),
    deviceFlag: useDevice,
    loopbackFlag: useLoopback,
    ...(callbackPort !== undefined ? { callbackPort } : {}),
    env: opts.env,
    platform: opts.platform,
  })

  if (resolved.method === 'api_key') {
    const apiKey = explicitApiKey ?? opts.env['SUPERSONIC_API_KEY']?.trim() ?? ''
    const cred = await loginWithApiKey({
      apiKey,
      serverUrl,
      configDir: opts.configDir,
      ...(opts.signal ? { signal: opts.signal } : {}),
    })
    return {
      exitCode: 0,
      stdout: `Signed in to ${cred.server_url} using API key (${cred.token_preview}).\n`,
      stderr: '',
    }
  }

  const notes: string[] = []
  const emitNote = (line: string) => {
    if (opts.stdout) {
      opts.stdout.write(`${line}\n`)
    } else {
      notes.push(line)
    }
  }

  if (resolved.method === 'device') {
    if (resolved.environment.isHeadless && !useDevice) {
      const envLabel = resolved.environment.isSsh ? 'SSH session' : 'Headless environment'
      emitNote(`${envLabel} detected; using RFC 8628 device code login.`)
    }
    const cred = await loginWithOAuthDevice({
      serverUrl,
      configDir: opts.configDir,
      ...(opts.signal ? { signal: opts.signal } : {}),
      onVerification: async (prompt) => {
        const target = prompt.verificationUriComplete ?? prompt.verificationUri
        if (resolved.environment.canOpenLocalBrowser) {
          emitNote(`Visit ${target} and enter code ${prompt.userCode}`)
          await opts.openBrowser(target)
        } else {
          emitNote(`Open ${formatTerminalLinkLine(prompt.verificationUri)} in your browser`)
          emitNote(`Enter code: ${prompt.userCode}`)
          if (prompt.verificationUriComplete) {
            emitNote(`Direct link: ${formatTerminalLinkLine(prompt.verificationUriComplete)}`)
          }
        }
      },
    })
    const prefix = notes.length > 0 ? `${notes.join('\n')}\n` : ''
    return {
      exitCode: 0,
      stdout: `${prefix}Signed in to ${cred.server_url} via OAuth device flow (${cred.token_preview}).\n`,
      stderr: '',
    }
  }

  const cred = await loginWithOAuthLoopback({
    serverUrl,
    configDir: opts.configDir,
    ...(resolved.callbackPort !== undefined ? { callbackPort: resolved.callbackPort } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    onAuthorizeUrl: async (url, info) => {
      if (resolved.environment.canOpenLocalBrowser) {
        emitNote(`Opening browser for Supersonic sign-in: ${url}`)
        emitNote(
          'If a browser did not open (for example in a remote or SSH shell), run "supersonic login --device".',
        )
        await opts.openBrowser(url)
      } else {
        if (resolved.environment.isSsh) {
          emitNote(
            `Forward the callback port from your local machine: ${formatSshPortForwardHint(info.port)}`,
          )
        }
        emitNote(`Open in your browser: ${formatTerminalLinkLine(url)}`)
      }
    },
  })
  const prefix = notes.length > 0 ? `${notes.join('\n')}\n` : ''
  return {
    exitCode: 0,
    stdout: `${prefix}Signed in to ${cred.server_url} via OAuth browser flow (${cred.token_preview}).\n`,
    stderr: '',
  }
}

const UUID_SCHEMA = z.uuid()

interface ParsedOpenArgs {
  positionalTask?: string
  view: WebAppView
  projectId?: string
  boardId?: string
  serverUrl?: string
  external: boolean
  printUrl: boolean
  help: boolean
}

export function parseOpenCommandArgs(args: readonly string[]): ParsedOpenArgs {
  let help = false
  let external = false
  let printUrl = false
  let projectId: string | undefined
  let boardId: string | undefined
  let serverUrl: string | undefined
  const viewFlags: Array<'documents' | 'calendar' | 'activity' | 'projects'> = []
  const positional: string[] = []

  const readValue = (
    flag: string,
    idx: number,
    arg: string,
  ): { value: string; advance: number } => {
    if (arg.startsWith(`${flag}=`)) {
      const value = arg.slice(flag.length + 1).trim()
      if (!value) {
        throw new Error(`Option ${flag} requires a value.`)
      }
      return { value, advance: 0 }
    }
    const next = args[idx + 1]
    if (!next || next.startsWith('-')) {
      throw new Error(`Option ${flag} requires a value.`)
    }
    return { value: next.trim(), advance: 1 }
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-h' || arg === '--help') {
      help = true
      continue
    }
    if (arg === '--documents') {
      viewFlags.push('documents')
      continue
    }
    if (arg === '--calendar') {
      viewFlags.push('calendar')
      continue
    }
    if (arg === '--activity') {
      viewFlags.push('activity')
      continue
    }
    if (arg === '--projects') {
      viewFlags.push('projects')
      continue
    }
    if (arg === '--external') {
      external = true
      continue
    }
    if (arg === '--print-url') {
      printUrl = true
      continue
    }
    if (arg === '--project' || arg.startsWith('--project=')) {
      const parsed = readValue('--project', i, arg)
      projectId = parsed.value
      i += parsed.advance
      continue
    }
    if (arg === '--board' || arg.startsWith('--board=')) {
      const parsed = readValue('--board', i, arg)
      boardId = parsed.value
      i += parsed.advance
      continue
    }
    if (arg === '--server' || arg.startsWith('--server=')) {
      const parsed = readValue('--server', i, arg)
      serverUrl = parsed.value
      i += parsed.advance
      continue
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unknown option for open: ${arg}`)
    }
    positional.push(arg)
  }

  if (positional.length > 1) {
    throw new Error(`Unexpected extra argument "${positional[1]!}" for open.`)
  }

  const uniqueViews = [...new Set(viewFlags)]
  if (uniqueViews.length > 1) {
    throw new Error(
      `Conflicting view flags: ${uniqueViews.map((v) => `--${v}`).join(', ')}. Choose only one.`,
    )
  }

  const positionalTask = positional[0]?.trim() || undefined
  if (positionalTask && uniqueViews.length > 0) {
    throw new Error(`Cannot combine task argument "${positionalTask}" with --${uniqueViews[0]!}.`)
  }

  const view: WebAppView = uniqueViews[0] ?? (positionalTask ? 'task' : 'default')

  return {
    ...(positionalTask ? { positionalTask } : {}),
    view,
    ...(projectId ? { projectId } : {}),
    ...(boardId ? { boardId } : {}),
    ...(serverUrl ? { serverUrl } : {}),
    external,
    printUrl,
    help,
  }
}

async function resolveTaskIdByKey(params: {
  taskKey: string
  projectId: string
  boardId?: string
  client: SupersonicRestClient
  signal?: AbortSignal
}): Promise<{ id: string; key: string }> {
  const normalizedTarget = params.taskKey.trim().toUpperCase()
  const checkedBoardIds = new Set<string>()

  const searchBoard = async (
    candidateBoardId: string,
  ): Promise<{ id: string; key: string } | null> => {
    if (checkedBoardIds.has(candidateBoardId)) {
      return null
    }
    checkedBoardIds.add(candidateBoardId)
    const snapshot = await params.client.listTasks(
      params.projectId,
      candidateBoardId,
      params.signal,
    )
    const matched = snapshot.tasks.find((task) => task.key.toUpperCase() === normalizedTarget)
    return matched ? { id: matched.id, key: matched.key } : null
  }

  if (params.boardId) {
    const found = await searchBoard(params.boardId)
    if (found) {
      return found
    }
  }

  const boards = await params.client.listBoards(params.projectId, params.signal)
  const keyPrefix = normalizedTarget.includes('-')
    ? normalizedTarget.slice(0, normalizedTarget.lastIndexOf('-'))
    : ''
  const orderedBoards = [
    ...boards.filter((board) => keyPrefix && board.key.toUpperCase() === keyPrefix),
    ...boards.filter((board) => !keyPrefix || board.key.toUpperCase() !== keyPrefix),
  ]

  for (const board of orderedBoards) {
    const found = await searchBoard(board.id)
    if (found) {
      return found
    }
  }

  throw new Error(`Task "${params.taskKey}" not found in project ${params.projectId}.`)
}

export async function runOpenCommand(
  args: readonly string[],
  ctx: CliRuntimeContext & {
    cwd: string
    configDir: string
    env: NodeJS.ProcessEnv
    platform: NodeJS.Platform
  },
): Promise<CliResult> {
  const parsed = parseOpenCommandArgs(args)
  if (parsed.help) {
    return { exitCode: 0, stdout: OPEN_HELP_TEXT, stderr: '' }
  }

  const loaded = loadWorkspaceConfig(ctx.cwd)
  const serverUrl = resolveServerUrl({
    ...(parsed.serverUrl ? { serverUrl: parsed.serverUrl } : {}),
    projectConfig: loaded.config,
    configDir: ctx.configDir,
    env: ctx.env,
  })
  const cred = loadCredential(ctx.configDir, serverUrl)

  const projectId = parsed.projectId ?? loaded.config.project_id
  const boardId = parsed.boardId ?? (parsed.projectId ? undefined : loaded.config.board_id)

  if (parsed.projectId && !UUID_SCHEMA.safeParse(parsed.projectId).success) {
    throw new Error(`Invalid --project value "${parsed.projectId}": expected a UUID.`)
  }
  if (parsed.boardId && !UUID_SCHEMA.safeParse(parsed.boardId).success) {
    throw new Error(`Invalid --board value "${parsed.boardId}": expected a UUID.`)
  }
  if (parsed.boardId && !projectId && parsed.view !== 'projects') {
    throw new Error(
      `--board requires a resolved project. Pass --project <id> or run inside a workspace with ${PROJECT_CONFIG_FILENAME}.`,
    )
  }

  let resolvedTaskId: string | undefined
  let linkLabel: string | undefined

  if (parsed.positionalTask) {
    if (!projectId) {
      throw new Error(
        `No ${PROJECT_CONFIG_FILENAME} found from ${ctx.cwd}. Pass --project <id> or run inside a Supersonic workspace to open task "${parsed.positionalTask}".`,
      )
    }
    if (UUID_SCHEMA.safeParse(parsed.positionalTask).success) {
      resolvedTaskId = parsed.positionalTask
    } else {
      if (!cred) {
        throw new Error(
          `Not signed in. Run "supersonic login" to resolve task key "${parsed.positionalTask}", or pass the task UUID directly.`,
        )
      }
      const client = new SupersonicRestClient({
        serverUrl,
        token: cred.access_token,
      })
      const matched = await resolveTaskIdByKey({
        taskKey: parsed.positionalTask,
        projectId,
        ...(boardId ? { boardId } : {}),
        client,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
      resolvedTaskId = matched.id
      linkLabel = matched.key
    }
  } else if (
    parsed.view === 'documents' ||
    parsed.view === 'calendar' ||
    parsed.view === 'activity'
  ) {
    if (!projectId) {
      throw new Error(
        `No ${PROJECT_CONFIG_FILENAME} found from ${ctx.cwd}. Pass --project <id> or run inside a Supersonic workspace to open --${parsed.view}.`,
      )
    }
  }

  const targetUrl = buildWebAppUrl({
    serverUrl,
    view: parsed.view,
    ...(projectId ? { projectId } : {}),
    ...(boardId ? { boardId } : {}),
    ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
  })

  const targetOut = ctx.stdout as TtyWritable | undefined
  const isStdoutTty = Boolean(targetOut?.isTTY)

  const openResult = await openWebUrl(targetUrl, {
    env: ctx.env,
    platform: ctx.platform,
    isTty: isStdoutTty,
    ...(linkLabel ? { label: linkLabel } : {}),
    external: parsed.external,
    printUrlOnly: parsed.printUrl,
    ...(ctx.runOpenerCommand ? { runCommand: ctx.runOpenerCommand } : {}),
    ...(ctx.openBrowser ? { openSystemBrowser: ctx.openBrowser } : {}),
  })

  return {
    exitCode: 0,
    stdout: `${openResult.output}\n`,
    stderr: '',
  }
}

export async function runStatusCommand(
  args: readonly string[],
  opts: {
    cwd: string
    configDir: string
    cacheDir: string
    env: NodeJS.ProcessEnv
    homeDir?: string
    updater?: CliUpdaterOverrides
  },
): Promise<{ result: CliResult; skillNotice: PassiveSkillDriftNotice | null }> {
  if (hasFlag(args, '-h') || hasFlag(args, '--help')) {
    return { result: { exitCode: 0, stdout: STATUS_HELP_TEXT, stderr: '' }, skillNotice: null }
  }

  const jsonMode = hasFlag(args, '--json')
  const serverOverride = parseFlagValue(args, '--server')
  const serverUrl = resolveServerUrl({
    ...(serverOverride ? { serverUrl: serverOverride } : {}),
    cwd: opts.cwd,
    configDir: opts.configDir,
    env: opts.env,
  })
  const credState = loadCredentialSafe(opts.configDir, serverUrl)
  const lines: string[] = []

  const authJson: Record<string, unknown> =
    credState.status === 'ok'
      ? (() => {
          const safe = redactCredential(credState.credential)
          lines.push(`Auth: signed in (${safe.kind}, ${safe.server_url}, ${safe.token_preview})`)
          return {
            status: 'signed_in',
            signed_in: true,
            kind: safe.kind,
            server_url: safe.server_url,
            token_preview: safe.token_preview,
          }
        })()
      : credState.status === 'corrupt'
        ? (() => {
            lines.push(
              `Auth: credentials file ${credState.filePath} is corrupted (${credState.reason}). Run "supersonic login" to re-authenticate.`,
            )
            return {
              status: 'corrupt',
              signed_in: false,
              server_url: serverUrl,
              file_path: credState.filePath,
              reason: credState.reason,
            }
          })()
        : (() => {
            lines.push(`Auth: not signed in for ${serverUrl} (run "supersonic login")`)
            return {
              status: 'signed_out',
              signed_in: false,
              server_url: serverUrl,
            }
          })()

  let projectJson: Record<string, unknown>
  try {
    const projectId = parseFlagValue(args, '--project')
    const boardId = parseFlagValue(args, '--board')
    const resolved = await resolveProjectContext({
      cwd: opts.cwd,
      ...(projectId ? { projectId } : {}),
      ...(boardId ? { boardId } : {}),
    })
    lines.push(
      `Project: ${resolved.config.project_id}${resolved.config.board_id ? ` (board ${resolved.config.board_id})` : ''} [${resolved.source}]`,
    )
    projectJson = {
      configured: true,
      project_id: resolved.config.project_id,
      board_id: resolved.config.board_id ?? null,
      source: resolved.source,
    }
  } catch {
    lines.push(`Project: no ${PROJECT_CONFIG_FILENAME} found`)
    projectJson = {
      configured: false,
      project_id: null,
      board_id: null,
      source: null,
    }
  }

  const workspace = loadWorkspaceConfig(opts.cwd)
  const configuredBoards = Object.entries(workspace.config.runner.boards)
  let enabledBoardCount = 0
  let totalActiveRoles = 0
  const runnerBoardsJson: Array<Record<string, unknown>> = []

  if (configuredBoards.length === 0) {
    lines.push('Runner: not configured (0 enabled boards, 0 active roles)')
  } else {
    const boardLines: string[] = []
    for (const [bId, boardCfg] of configuredBoards) {
      const roleEntries = Object.entries(boardCfg.roles)
      const activeRoleEntries = boardCfg.enabled
        ? roleEntries.filter(([, cfg]) => cfg.enabled !== false)
        : []
      const activeRoleNames = activeRoleEntries.map(([role]) => role)
      const activeRoleLabels = activeRoleEntries.map(([role, cfg]) => {
        const meta = [cfg.model?.trim(), cfg.thinking?.trim()].filter((v): v is string =>
          Boolean(v),
        )
        return meta.length > 0 ? `${role} (${meta.join(' · ')})` : role
      })
      const disabledRoleCount = boardCfg.enabled
        ? roleEntries.filter(([, cfg]) => cfg.enabled === false).length
        : roleEntries.length
      if (boardCfg.enabled && activeRoleNames.length > 0) {
        enabledBoardCount += 1
        totalActiveRoles += activeRoleNames.length
      }
      const rolesJson: Record<string, Record<string, unknown>> = {}
      for (const [role, cfg] of roleEntries) {
        rolesJson[role] = {
          enabled: cfg.enabled !== false,
          agent: cfg.agent ?? workspace.config.default_agent ?? null,
          model: cfg.model?.trim() || null,
          thinking: cfg.thinking?.trim() || null,
          max_concurrency: cfg.max_concurrency ?? 1,
          worktree: cfg.worktree ?? boardCfg.worktree ?? null,
        }
      }
      runnerBoardsJson.push({
        board_id: bId,
        name: boardCfg.name ?? null,
        enabled: boardCfg.enabled,
        active_roles: activeRoleNames,
        disabled_role_count: disabledRoleCount,
        roles: rolesJson,
      })
      const boardLabel = boardCfg.name ? `${boardCfg.name} (${bId})` : bId
      if (!boardCfg.enabled) {
        boardLines.push(
          `  - ${boardLabel}: disabled (${String(disabledRoleCount)} ${disabledRoleCount === 1 ? 'role' : 'roles'} preserved)`,
        )
      } else if (activeRoleNames.length === 0) {
        boardLines.push(
          `  - ${boardLabel}: enabled (0 active roles${disabledRoleCount > 0 ? `; ${String(disabledRoleCount)} disabled` : ''})`,
        )
      } else {
        const disabledSuffix =
          disabledRoleCount > 0 ? `; ${String(disabledRoleCount)} disabled` : ''
        boardLines.push(
          `  - ${boardLabel}: enabled (${String(activeRoleNames.length)} active ${activeRoleNames.length === 1 ? 'role' : 'roles'}: ${activeRoleLabels.join(', ')}${disabledSuffix})`,
        )
      }
    }
    const globalCapSuffix =
      workspace.config.runner.max_concurrency !== undefined
        ? `; global max concurrency: ${String(workspace.config.runner.max_concurrency)}`
        : ''
    lines.push(
      `Runner: ${String(enabledBoardCount)} enabled ${enabledBoardCount === 1 ? 'board' : 'boards'} (${String(totalActiveRoles)} active ${totalActiveRoles === 1 ? 'role' : 'roles'}${globalCapSuffix})`,
    )
    lines.push(...boardLines)
  }

  const clients = detectAllMcpClients({
    workspaceDir: opts.cwd,
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(opts.env ? { env: opts.env } : {}),
  })
  lines.push('MCP Clients:')
  for (const client of clients) {
    const statusText = client.configured
      ? `configured (${client.configPath ?? 'detected'})`
      : client.clientId === 'pi'
        ? 'CLI + Skills (run "supersonic agent setup pi")'
        : `not configured (run "supersonic agent setup ${client.clientId}")`
    lines.push(`  - ${client.displayName}: ${statusText}`)
  }

  // Passive skill drift inspection (STRICTLY read-only: never mutates project or global files)
  const updater = opts.updater ?? {}
  const nowMs = updater.now ? updater.now() : Date.now()
  const autoDisabled = isAutoUpdateDisabledByEnv(opts.env)
  const installedSkills = detectInstalledSkills({
    cwd: opts.cwd,
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
  })
  let skillNotice: PassiveSkillDriftNotice | null = null
  let skillsJson: Record<string, unknown> = {
    project: {
      installed: installedSkills.project.installed,
      skills: installedSkills.project.skills.map((skill) => skill.name),
      installed_commit: installedSkills.project.commits[0] ?? null,
      upstream_commit: null,
      outdated: false,
    },
    global: {
      installed: installedSkills.global.installed,
      skills: installedSkills.global.skills.map((skill) => skill.name),
      installed_commit: installedSkills.global.commits[0] ?? null,
      upstream_commit: null,
      outdated: false,
    },
    any_outdated: false,
    upstream_commit: null,
  }

  if (installedSkills.project.installed || installedSkills.global.installed) {
    const existingState = loadUpdateState(opts.cacheDir)
    const hasFreshCachedCommit =
      !isSkillsCheckDue(existingState, nowMs) && Boolean(existingState.skills_latest_commit)

    const drift = autoDisabled
      ? await checkSkillDrift({
          cwd: opts.cwd,
          ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
          skipNetwork: true,
        })
      : await checkSkillDrift({
          cwd: opts.cwd,
          ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
          ...(hasFreshCachedCommit && existingState.skills_latest_commit
            ? { cachedUpstreamCommit: existingState.skills_latest_commit }
            : {}),
          ...(updater.fetchImpl ? { fetchImpl: updater.fetchImpl } : {}),
          ...(updater.checkTimeoutMs !== undefined ? { timeoutMs: updater.checkTimeoutMs } : {}),
          ...(updater.skillsUpstreamCommitUrl
            ? { upstreamCommitUrl: updater.skillsUpstreamCommitUrl }
            : {}),
        })

    if (!autoDisabled && !hasFreshCachedCommit && drift.upstream_commit) {
      const nextState = {
        ...existingState,
        skills_last_checked_at: new Date(nowMs).toISOString(),
        skills_latest_commit: drift.upstream_commit,
      }
      delete nextState.skills_last_error
      try {
        saveUpdateState(nextState, opts.cacheDir, updater.pid)
      } catch {
        // Best-effort cache write
      }
    }

    skillsJson = {
      project: drift.project,
      global: drift.global,
      any_outdated: drift.any_outdated,
      upstream_commit: drift.upstream_commit,
    }

    const formatScopeLine = (
      label: string,
      scope: {
        installed: boolean
        skills: string[]
        installed_commit: string | null
        upstream_commit: string | null
        outdated: boolean
      },
    ): string => {
      if (!scope.installed) {
        return `  - ${label}: not installed`
      }
      const names = scope.skills.join(', ')
      if (!scope.installed_commit) {
        return `  - ${label}: ${names} (untracked)`
      }
      const localShort = shortCommitSha(scope.installed_commit)
      if (!autoDisabled && scope.outdated && scope.upstream_commit) {
        return `  - ${label}: ${names} (${localShort} — update available -> ${shortCommitSha(scope.upstream_commit)})`
      }
      if (!autoDisabled && scope.upstream_commit) {
        return `  - ${label}: ${names} (${localShort} — up to date)`
      }
      return `  - ${label}: ${names} (${localShort})`
    }

    lines.push('Agent Skills:')
    lines.push(formatScopeLine('Project', drift.project))
    lines.push(formatScopeLine('Global', drift.global))

    if (!autoDisabled && drift.any_outdated && drift.upstream_commit) {
      skillNotice = {
        projectOutdated: drift.project.outdated,
        globalOutdated: drift.global.outdated,
        upstreamCommit: drift.upstream_commit,
        projectCommit: drift.project.installed_commit,
        globalCommit: drift.global.installed_commit,
      }
    }
  }

  if (jsonMode) {
    const payload = {
      schema_version: 1,
      version: updater.currentVersion ?? SUPERSONIC_VERSION,
      server_url: serverUrl,
      auth: authJson,
      project: projectJson,
      runner: {
        configured: configuredBoards.length > 0,
        enabled_boards: enabledBoardCount,
        active_roles: totalActiveRoles,
        max_concurrency: workspace.config.runner.max_concurrency ?? null,
        boards: runnerBoardsJson,
      },
      mcp_clients: clients.map((client) => ({
        client_id: client.clientId,
        display_name: client.displayName,
        configured: client.configured,
        config_path: client.configPath ?? null,
      })),
      skills: skillsJson,
    }
    return {
      result: { exitCode: 0, stdout: `${JSON.stringify(payload, null, 2)}\n`, stderr: '' },
      skillNotice: null,
    }
  }

  return {
    result: { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' },
    skillNotice,
  }
}

export async function runMcpCommand(
  args: readonly string[],
  opts: {
    cwd: string
    configDir: string
    env: NodeJS.ProcessEnv
    input: Readable
    output: Writable
    signal?: AbortSignal
  },
): Promise<CliResult> {
  if (hasFlag(args, '-h') || hasFlag(args, '--help')) {
    return { exitCode: 0, stdout: MCP_HELP_TEXT, stderr: '' }
  }

  const serverOverride = parseFlagValue(args, '--server')
  const serverUrl = resolveServerUrl({
    ...(serverOverride ? { serverUrl: serverOverride } : {}),
    cwd: opts.cwd,
    configDir: opts.configDir,
    env: opts.env,
  })
  const credState = loadCredentialSafe(opts.configDir, serverUrl)
  if (credState.status === 'corrupt') {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Credentials file ${credState.filePath} is corrupted (${credState.reason}). Run "supersonic login" to re-authenticate.\n`,
    }
  }
  if (credState.status === 'missing') {
    return {
      exitCode: 1,
      stdout: '',
      stderr: 'Not signed in. Run "supersonic login" before starting the MCP bridge.\n',
    }
  }
  const cred = credState.credential

  const endpoint = mcpEndpointForServer(serverUrl)
  const runId = parseFlagValue(args, '--run-id') ?? opts.env['SUPERSONIC_RUN_ID']

  await runMcpStdioBridge({
    endpoint,
    token: cred.access_token,
    ...(runId ? { runId } : {}),
    input: opts.input,
    output: opts.output,
    ...(opts.signal ? { signal: opts.signal } : {}),
  })

  return { exitCode: 0, stdout: '', stderr: '' }
}
