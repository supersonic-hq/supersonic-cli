import { execFile } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import {
  AutonomousQueueRunner,
  DEFAULT_SERVER_URL,
  McpClient,
  SUPERSONIC_VERSION,
  createInitialCockpitState,
  detectAllMcpClients,
  handleCockpitKey,
  launchTaskFromCockpit,
  loadCredential,
  loadUserConfig,
  loginWithApiKey,
  loginWithOAuthDevice,
  loginWithOAuthLoopback,
  mcpEndpointForServer,
  redactCredential,
  renderCockpit,
  resolveConfigDir,
  resolveProjectContext,
  runMcpStdioBridge,
  subscribeSep3415Events,
  type AgentSpawner,
  type SupersonicProjectConfig,
  type WorktreeProvider,
} from '@supersonic/core'

export interface CliResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface CliRuntimeContext {
  cwd?: string
  configDir?: string
  homeDir?: string
  stdin?: Readable
  stdout?: Writable
  openBrowser?: (url: string) => void | Promise<void>
  pickProjectBoard?: (client: McpClient) => Promise<SupersonicProjectConfig>
  spawner?: AgentSpawner
  worktreeProvider?: WorktreeProvider
  signal?: AbortSignal
}

const HELP_TEXT = `supersonic ${SUPERSONIC_VERSION}

Usage:
  supersonic <command> [options]

Commands:
  login    Authenticate with Supersonic (OAuth loopback/device or --api-key)
  mcp      Run the local MCP stdio bridge backed by stored credentials
  tui      Open the live Supersonic task cockpit
  runner   Run the opt-in autonomous queue runner
  status   Show authentication, project config, and detected MCP clients

Options:
  -h, --help     Show help
  -v, --version  Show version
`

export function parseFlagValue(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === flag && i + 1 < args.length) {
      return args[i + 1]
    }
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1)
    }
  }
  return undefined
}

export function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag)
}

function defaultOpenBrowser(url: string): void {
  const cmd =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
  const cmdArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  execFile(cmd, cmdArgs, () => {})
}

export async function runCli(
  argv: readonly string[],
  ctx: CliRuntimeContext = {},
): Promise<CliResult> {
  const [command, ...rest] = argv

  if (!command || command === '-h' || command === '--help') {
    return { exitCode: 0, stdout: HELP_TEXT, stderr: '' }
  }

  if (command === '-v' || command === '--version') {
    return { exitCode: 0, stdout: `${SUPERSONIC_VERSION}\n`, stderr: '' }
  }

  const cwd = ctx.cwd ?? process.cwd()
  const configDir = ctx.configDir ?? resolveConfigDir()
  const openBrowser = ctx.openBrowser ?? defaultOpenBrowser

  try {
    if (command === 'login') {
      return await runLoginCommand(rest, {
        configDir,
        openBrowser,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
    }

    if (command === 'status') {
      return await runStatusCommand(rest, {
        cwd,
        configDir,
        ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
      })
    }

    if (command === 'mcp') {
      return await runMcpCommand(rest, {
        configDir,
        input: ctx.stdin ?? process.stdin,
        output: ctx.stdout ?? process.stdout,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
    }

    if (command === 'tui') {
      return await runTuiCommand(rest, {
        ...ctx,
        cwd,
        configDir,
        openBrowser,
      })
    }

    if (command === 'runner') {
      return await runRunnerCommand(rest, {
        ...ctx,
        cwd,
        configDir,
      })
    }

    return {
      exitCode: 1,
      stdout: '',
      stderr: `Unknown command: ${command}\nRun "supersonic --help" for usage.\n`,
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Error: ${message}\n`,
    }
  }
}

async function runLoginCommand(
  args: readonly string[],
  opts: {
    configDir: string
    openBrowser: (url: string) => void | Promise<void>
    signal?: AbortSignal
  },
): Promise<CliResult> {
  const serverUrl = parseFlagValue(args, '--server') ?? DEFAULT_SERVER_URL
  const apiKey = parseFlagValue(args, '--api-key')
  const useDevice = hasFlag(args, '--device')

  if (apiKey !== undefined) {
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

  if (useDevice) {
    const notes: string[] = []
    const cred = await loginWithOAuthDevice({
      serverUrl,
      configDir: opts.configDir,
      ...(opts.signal ? { signal: opts.signal } : {}),
      onVerification: async (prompt) => {
        const target = prompt.verificationUriComplete ?? prompt.verificationUri
        notes.push(`Visit ${target} and enter code ${prompt.userCode}`)
        await opts.openBrowser(target)
      },
    })
    return {
      exitCode: 0,
      stdout: `${notes.join('\n')}\nSigned in to ${cred.server_url} via OAuth device flow (${cred.token_preview}).\n`,
      stderr: '',
    }
  }

  const cred = await loginWithOAuthLoopback({
    serverUrl,
    configDir: opts.configDir,
    ...(opts.signal ? { signal: opts.signal } : {}),
    onAuthorizeUrl: async (url) => {
      await opts.openBrowser(url)
    },
  })
  return {
    exitCode: 0,
    stdout: `Signed in to ${cred.server_url} via OAuth browser flow (${cred.token_preview}).\n`,
    stderr: '',
  }
}

async function runStatusCommand(
  args: readonly string[],
  opts: { cwd: string; configDir: string; homeDir?: string },
): Promise<CliResult> {
  const cred = loadCredential(opts.configDir)
  const lines: string[] = []

  if (cred) {
    const safe = redactCredential(cred)
    lines.push(`Auth: signed in (${safe.kind}, ${safe.server_url}, ${safe.token_preview})`)
  } else {
    lines.push('Auth: not signed in (run "supersonic login")')
  }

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
  } catch {
    lines.push('Project: no .supersonic.json found')
  }

  const clients = detectAllMcpClients({
    workspaceDir: opts.cwd,
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
  })
  lines.push('MCP Clients:')
  for (const client of clients) {
    lines.push(
      `  - ${client.displayName}: ${client.configured ? `configured (${client.configPath ?? 'detected'})` : 'not configured (auto-bridge ready)'}`,
    )
  }

  return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
}

async function runMcpCommand(
  args: readonly string[],
  opts: { configDir: string; input: Readable; output: Writable; signal?: AbortSignal },
): Promise<CliResult> {
  const cred = loadCredential(opts.configDir)
  if (!cred) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: 'Not signed in. Run "supersonic login" before starting the MCP bridge.\n',
    }
  }

  const serverOverride = parseFlagValue(args, '--server')
  const endpoint = serverOverride ? mcpEndpointForServer(serverOverride) : cred.mcp_endpoint
  const runId = parseFlagValue(args, '--run-id') ?? process.env['SUPERSONIC_RUN_ID']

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

async function resolveProjectAndBoard(
  args: readonly string[],
  client: McpClient,
  cwd: string,
  pickProjectBoard?: (client: McpClient) => Promise<SupersonicProjectConfig>,
): Promise<{ projectId: string; boardId: string; worktreeBootstrap?: string }> {
  const projectIdArg = parseFlagValue(args, '--project')
  const boardIdArg = parseFlagValue(args, '--board')
  const serverUrlArg = parseFlagValue(args, '--server')

  const resolved = await resolveProjectContext({
    cwd,
    ...(projectIdArg ? { projectId: projectIdArg } : {}),
    ...(boardIdArg ? { boardId: boardIdArg } : {}),
    ...(serverUrlArg ? { serverUrl: serverUrlArg } : {}),
    pickProjectBoard: async () => {
      if (pickProjectBoard) {
        return pickProjectBoard(client)
      }
      const projects = await client.listProjects()
      const firstProject = projects[0]
      if (!firstProject) {
        throw new Error('No accessible Supersonic projects found.')
      }
      const boards = await client.listBoards(firstProject.id)
      const firstBoard = boards[0]
      return {
        project_id: firstProject.id,
        ...(firstBoard ? { board_id: firstBoard.id } : {}),
      }
    },
  })

  let boardId = resolved.config.board_id
  if (!boardId) {
    const boards = await client.listBoards(resolved.config.project_id)
    boardId = boards[0]?.id
  }
  if (!boardId) {
    throw new Error(`No boards found in project ${resolved.config.project_id}.`)
  }

  return {
    projectId: resolved.config.project_id,
    boardId,
    ...(resolved.config.worktree_bootstrap
      ? { worktreeBootstrap: resolved.config.worktree_bootstrap }
      : {}),
  }
}

async function runTuiCommand(
  args: readonly string[],
  ctx: CliRuntimeContext & {
    cwd: string
    configDir: string
    openBrowser: (url: string) => void | Promise<void>
  },
): Promise<CliResult> {
  const cred = loadCredential(ctx.configDir)
  if (!cred) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: 'Not signed in. Run "supersonic login" first.\n',
    }
  }

  const serverUrl = parseFlagValue(args, '--server') ?? cred.server_url
  const endpoint = mcpEndpointForServer(serverUrl)
  const client = new McpClient({ endpoint, token: cred.access_token })
  const userConfig = loadUserConfig(ctx.configDir)
  const { projectId, boardId, worktreeBootstrap } = await resolveProjectAndBoard(
    args,
    client,
    ctx.cwd,
    ctx.pickProjectBoard,
  )

  const snapshot = await client.openBoard(projectId, boardId, ctx.signal)
  let state = createInitialCockpitState({ serverUrl, projectId, boardId, snapshot })

  if (hasFlag(args, '--once')) {
    return { exitCode: 0, stdout: renderCockpit(state), stderr: '' }
  }

  const output = ctx.stdout ?? process.stdout
  const input = ctx.stdin ?? process.stdin
  const controller = new AbortController()
  const onExternalAbort = () => {
    controller.abort()
  }
  ctx.signal?.addEventListener('abort', onExternalAbort, { once: true })

  const redraw = () => {
    output.write(`\u001b[2J\u001b[H${renderCockpit(state)}`)
  }

  redraw()

  const eventsTask = subscribeSep3415Events({
    endpoint,
    token: cred.access_token,
    events: ['board.updated', 'task.claimable', 'task.human_gated'],
    arguments: { project_id: projectId, board_id: boardId },
    signal: controller.signal,
    onOpen: ({ mode }) => {
      state = { ...state, connectionMode: mode }
      redraw()
    },
    onEvent: async () => {
      const updated = await client.openBoard(projectId, boardId, controller.signal)
      state = { ...state, snapshot: updated }
      redraw()
    },
    onRevoked: () => {
      state = { ...state, connectionMode: 'revoked', statusMessage: 'Access revoked.' }
      redraw()
      controller.abort()
    },
  }).catch(() => {})

  await new Promise<void>((resolveLoop) => {
    const onData = (chunk: Buffer | string) => {
      const key = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      const next = handleCockpitKey(state, key)
      state = next.state
      if (next.action.type === 'quit') {
        controller.abort()
        input.off('data', onData)
        resolveLoop()
        return
      }
      if (next.action.type === 'open_link') {
        void ctx.openBrowser(next.action.url)
      } else if (next.action.type === 'launch') {
        const defaultAgent = userConfig.default_agent ?? 'claude-code'
        void launchTaskFromCockpit({
          client,
          projectId,
          boardId,
          task: next.action.task,
          agent: defaultAgent,
          repoRoot: ctx.cwd,
          ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
          ...(worktreeBootstrap ? { worktreeBootstrap } : {}),
          customTemplates: userConfig.custom_templates,
          ...(ctx.worktreeProvider ? { worktreeProvider: ctx.worktreeProvider } : {}),
          ...(ctx.spawner ? { spawner: ctx.spawner } : {}),
        })
          .then((res) => {
            state = {
              ...state,
              statusMessage: `Launched in ${res.worktreePath} (run ${res.runId})`,
            }
            redraw()
          })
          .catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err)
            state = { ...state, statusMessage: `Launch failed: ${msg}` }
            redraw()
          })
      }
      redraw()
    }

    input.on('data', onData)
    controller.signal.addEventListener(
      'abort',
      () => {
        input.off('data', onData)
        resolveLoop()
      },
      { once: true },
    )
  })

  ctx.signal?.removeEventListener('abort', onExternalAbort)
  await eventsTask
  return { exitCode: 0, stdout: '', stderr: '' }
}

async function runRunnerCommand(
  args: readonly string[],
  ctx: CliRuntimeContext & { cwd: string; configDir: string },
): Promise<CliResult> {
  const cred = loadCredential(ctx.configDir)
  if (!cred) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: 'Not signed in. Run "supersonic login" first.\n',
    }
  }

  const userConfig = loadUserConfig(ctx.configDir)
  if (Object.keys(userConfig.runner.roles).length === 0) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `No runner roles configured in ${ctx.configDir}/config.json.\n`,
    }
  }

  const serverUrl = parseFlagValue(args, '--server') ?? cred.server_url
  const endpoint = mcpEndpointForServer(serverUrl)
  const client = new McpClient({ endpoint, token: cred.access_token })
  const { projectId, boardId, worktreeBootstrap } = await resolveProjectAndBoard(
    args,
    client,
    ctx.cwd,
    ctx.pickProjectBoard,
  )

  const logs: string[] = []
  const runner = new AutonomousQueueRunner({
    endpoint,
    token: cred.access_token,
    projectId,
    boardId,
    repoRoot: ctx.cwd,
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
    roles: userConfig.runner.roles,
    cooldownMs: userConfig.runner.cooldown_ms,
    ...(worktreeBootstrap ? { worktreeBootstrap } : {}),
    customTemplates: userConfig.custom_templates,
    ...(ctx.worktreeProvider ? { worktreeProvider: ctx.worktreeProvider } : {}),
    ...(ctx.spawner ? { spawner: ctx.spawner } : {}),
    onLog: (msg) => {
      logs.push(msg)
    },
  })

  const maxPolls = hasFlag(args, '--once') ? 1 : undefined
  await runner.run(ctx.signal, maxPolls)

  return {
    exitCode: 0,
    stdout: logs.length > 0 ? `${logs.join('\n')}\n` : 'Runner finished.\n',
    stderr: '',
  }
}
