import { execFile } from 'node:child_process'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { z } from 'zod'
import {
  AutonomousQueueRunner,
  DEFAULT_SERVER_URL,
  McpClient,
  SUPERSONIC_VERSION,
  createInitialCockpitState,
  deriveCockpitOsc7501State,
  detectAllMcpClients,
  detectTerminalEnvironment,
  emitOsc7501,
  encodeOsc7501,
  formatSshPortForwardHint,
  formatTerminalLinkLine,
  getHumanGatedTasks,
  handleCockpitKey,
  isHumanGatedTask,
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
  resolveLoginMethod,
  resolveProjectContext,
  runMcpStdioBridge,
  subscribeSep3415Events,
  taskDeepLinkUrl,
  validateCallbackPort,
  type AgentSpawner,
  type BoardSnapshot,
  type StoredCredential,
  type SupersonicProjectConfig,
  type WorktreeProvider,
} from '@supersonic/core'
import {
  isInteractiveTty,
  runRunnerSetupWizard,
  type BinaryInstalledChecker,
} from './runner-wizard'
import { SETUP_HELP_TEXT, isSetupTarget, runSetup, type SetupCommandRunner } from './setup'

export const TuiBoardTaskJsonSchema = z.object({
  id: z.string(),
  key: z.string(),
  title: z.string(),
  status: z.string(),
  stage_kind: z.string().nullable(),
  role: z.string().nullable(),
  assignee_kind: z.string().nullable(),
  assignee_handle: z.string().nullable(),
  leased: z.boolean(),
  human_gated: z.boolean(),
  claimable: z.boolean(),
  url: z.string(),
  human_gate_url: z.string().nullable(),
})

export type TuiBoardTaskJson = z.infer<typeof TuiBoardTaskJsonSchema>

export const TuiBoardSnapshotJsonSchema = z.object({
  schema_version: z.literal(1),
  server_url: z.string(),
  auth: z.object({
    signed_in: z.literal(true),
    kind: z.enum(['oauth', 'api_key']),
    server_url: z.string(),
  }),
  project: z.object({
    id: z.string(),
    source: z.string(),
  }),
  board: z.object({
    id: z.string(),
    name: z.string(),
    key: z.string(),
    roles: z.array(z.string()),
    stage_order: z.array(z.string()),
    statuses: z.record(
      z.string(),
      z.object({
        kind: z.string(),
        role: z.string().nullable(),
      }),
    ),
  }),
  tasks: z.array(TuiBoardTaskJsonSchema),
})

export type TuiBoardSnapshotJson = z.infer<typeof TuiBoardSnapshotJsonSchema>

export interface CliResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface CliRuntimeContext {
  cwd?: string
  configDir?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  stdin?: Readable
  stdout?: Writable
  openBrowser?: (url: string) => void | Promise<void>
  pickProjectBoard?: (client: McpClient) => Promise<SupersonicProjectConfig>
  spawner?: AgentSpawner
  worktreeProvider?: WorktreeProvider
  signal?: AbortSignal
  setupAssetsDir?: string
  setupRunCommand?: SetupCommandRunner
  isBinaryInstalled?: BinaryInstalledChecker
}

const HELP_TEXT = `supersonic ${SUPERSONIC_VERSION}

Usage:
  supersonic <command> [options]

Commands:
  login    Authenticate with Supersonic (auto-device over SSH/headless, --device, --callback-port, --api-key, --api-key-stdin)
  setup    Install bundled plugin assets for Herdr, Orca, or Rex (<herdr|orca|rex> [--dry-run] [--force] [--load] [--write-init])
  mcp      Run the local MCP stdio bridge backed by stored credentials
  tui      Open the live Supersonic task cockpit (--once, --once --json, --open-human-gates)
  runner   Run the opt-in autonomous queue runner (interactive setup wizard on first run, --configure, --init, --once)
  status   Show authentication, project config, and detected MCP clients

Options:
  -h, --help     Show help
  -v, --version  Show version
`

const RUNNER_HELP_TEXT = `Usage:
  supersonic runner [options]

Description:
  Run the opt-in autonomous queue runner for configured board roles.
  On first run in an interactive TTY (when runner.roles is empty), launches
  an interactive setup wizard to map board roles to installed coding agents
  and save ~/.config/supersonic/config.json (0600).

Options:
  --configure    Launch the interactive runner setup wizard (even if roles are already configured)
  --init         Alias for --configure
  --once         Run a single non-interactive poll cycle (exits 1 if runner.roles is unconfigured)
  --project ID   Override project ID
  --board ID     Override board ID
  --server URL   Override Supersonic server URL
  --osc-7501     Emit OSC 7501 terminal status sequences
  -h, --help     Show help for runner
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

function readStreamText(stream: Readable): Promise<string> {
  return new Promise((resolveText, rejectText) => {
    const chunks: string[] = []
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string | Buffer) => {
      chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
    })
    stream.once('end', () => {
      resolveText(chunks.join(''))
    })
    stream.once('error', rejectText)
  })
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
  const env = ctx.env ?? process.env
  const platform = ctx.platform ?? process.platform
  const configDir = ctx.configDir ?? resolveConfigDir(env)
  const openBrowser = ctx.openBrowser ?? defaultOpenBrowser

  try {
    if (command === 'login') {
      return await runLoginCommand(rest, {
        configDir,
        env,
        platform,
        openBrowser,
        ...(ctx.stdin ? { stdin: ctx.stdin } : {}),
        ...(ctx.stdout ? { stdout: ctx.stdout } : {}),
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
        env,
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
        env,
        platform,
        openBrowser,
      })
    }

    if (command === 'runner') {
      return await runRunnerCommand(rest, {
        ...ctx,
        cwd,
        configDir,
        env,
        platform,
      })
    }

    if (command === 'setup') {
      return await runSetupCommand(rest, {
        env,
        platform,
        ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
        ...(ctx.setupAssetsDir ? { assetsDir: ctx.setupAssetsDir } : {}),
        ...(ctx.setupRunCommand ? { runCommand: ctx.setupRunCommand } : {}),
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

function parseCallbackPortFlag(args: readonly string[]): number | undefined {
  const raw = parseFlagValue(args, '--callback-port')
  if (raw === undefined) {
    return undefined
  }
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid --callback-port value "${raw}": expected an integer from 1 to 65535`)
  }
  return validateCallbackPort(Number(raw.trim()))
}

async function runLoginCommand(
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
  opts: {
    configDir: string
    env: NodeJS.ProcessEnv
    input: Readable
    output: Writable
    signal?: AbortSignal
  },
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

async function resolveProjectAndBoard(
  args: readonly string[],
  client: McpClient,
  cwd: string,
  pickProjectBoard?: (client: McpClient) => Promise<SupersonicProjectConfig>,
): Promise<{
  projectId: string
  boardId: string
  projectSource: string
  worktreeBootstrap?: string
}> {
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
    projectSource: resolved.source,
    ...(resolved.config.worktree_bootstrap
      ? { worktreeBootstrap: resolved.config.worktree_bootstrap }
      : {}),
  }
}

export function buildTuiBoardSnapshotJson(params: {
  serverUrl: string
  credentialKind: StoredCredential['kind']
  projectId: string
  projectSource: string
  boardId: string
  snapshot: BoardSnapshot
}): TuiBoardSnapshotJson {
  const statuses: Record<string, { kind: string; role: string | null }> = {}
  for (const [stageName, stageMeta] of Object.entries(params.snapshot.board.statuses)) {
    statuses[stageName] = {
      kind: stageMeta.kind,
      role: stageMeta.role ?? null,
    }
  }

  const tasks: TuiBoardTaskJson[] = params.snapshot.tasks.map((task) => {
    const stageKind = params.snapshot.board.statuses[task.status]?.kind ?? null
    const humanGated = isHumanGatedTask(task, params.snapshot)
    const leased = Boolean(task.leased)
    const claimable = !humanGated && !leased && stageKind === 'claimable'
    const url = taskDeepLinkUrl(params.serverUrl, params.projectId, params.boardId, task.id)

    return {
      id: task.id,
      key: task.key,
      title: task.title,
      status: task.status,
      stage_kind: stageKind,
      role: task.role ?? null,
      assignee_kind: task.assignee_kind ?? null,
      assignee_handle: task.assignee_handle ?? null,
      leased,
      human_gated: humanGated,
      claimable,
      url,
      human_gate_url: humanGated ? url : null,
    }
  })

  return TuiBoardSnapshotJsonSchema.parse({
    schema_version: 1,
    server_url: params.serverUrl,
    auth: {
      signed_in: true,
      kind: params.credentialKind,
      server_url: params.serverUrl,
    },
    project: {
      id: params.projectId,
      source: params.projectSource,
    },
    board: {
      id: params.snapshot.board.id,
      name: params.snapshot.board.name,
      key: params.snapshot.board.key,
      roles: [...params.snapshot.board.roles],
      stage_order: [...params.snapshot.board.stage_order],
      statuses,
    },
    tasks,
  })
}

async function runTuiCommand(
  args: readonly string[],
  ctx: CliRuntimeContext & {
    cwd: string
    configDir: string
    env: NodeJS.ProcessEnv
    platform: NodeJS.Platform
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

  const environment = detectTerminalEnvironment({ env: ctx.env, platform: ctx.platform })
  const serverUrl = parseFlagValue(args, '--server') ?? cred.server_url
  const endpoint = mcpEndpointForServer(serverUrl)
  const client = new McpClient({ endpoint, token: cred.access_token })
  const userConfig = loadUserConfig(ctx.configDir)
  const { projectId, boardId, projectSource, worktreeBootstrap } = await resolveProjectAndBoard(
    args,
    client,
    ctx.cwd,
    ctx.pickProjectBoard,
  )

  const snapshot = await client.openBoard(projectId, boardId, ctx.signal)
  let state = createInitialCockpitState({ serverUrl, projectId, boardId, snapshot })

  if (hasFlag(args, '--json')) {
    const payload = buildTuiBoardSnapshotJson({
      serverUrl: state.serverUrl,
      credentialKind: cred.kind,
      projectId,
      projectSource,
      boardId,
      snapshot,
    })
    return {
      exitCode: 0,
      stdout: `${JSON.stringify(payload, null, 2)}\n`,
      stderr: '',
    }
  }

  if (hasFlag(args, '--open-human-gates')) {
    const humanGated = getHumanGatedTasks(state)
    if (humanGated.length === 0) {
      return { exitCode: 0, stdout: 'No human-gated tasks found.\n', stderr: '' }
    }

    const lines: string[] = []
    if (environment.canOpenLocalBrowser) {
      for (const item of humanGated) {
        await ctx.openBrowser(item.deepLink)
        lines.push(`Opened ${item.task.key}: ${item.deepLink}`)
      }
    } else {
      lines.push(`Human-Gated Tasks (${String(humanGated.length)}):`)
      for (const item of humanGated) {
        const assignee = item.task.assignee_handle ? `@${item.task.assignee_handle}` : 'Any human'
        lines.push(
          `  ! ${item.task.key} [${assignee}] ${formatTerminalLinkLine(item.deepLink, item.task.title)}`,
        )
      }
    }
    return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
  }

  if (hasFlag(args, '--once')) {
    return {
      exitCode: 0,
      stdout: renderCockpit(state, { hyperlink: environment.isHeadless }),
      stderr: '',
    }
  }

  const output = ctx.stdout ?? process.stdout
  const input = ctx.stdin ?? process.stdin
  const emitOscStatus = environment.isSsh || hasFlag(args, '--osc-7501')
  let lastOscSequence = ''

  const syncOsc7501 = () => {
    if (!emitOscStatus) {
      return
    }
    const derived = deriveCockpitOsc7501State(state)
    const seq = encodeOsc7501(derived.state, derived.meta)
    if (seq !== lastOscSequence) {
      lastOscSequence = seq
      output.write(seq)
    }
  }

  const controller = new AbortController()
  const onExternalAbort = () => {
    controller.abort()
  }
  ctx.signal?.addEventListener('abort', onExternalAbort, { once: true })

  const redraw = () => {
    output.write(`\u001b[2J\u001b[H${renderCockpit(state, { hyperlink: environment.isHeadless })}`)
    syncOsc7501()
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
    onFallbackTick: async () => {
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
        if (emitOscStatus) {
          emitOsc7501(output, 'done')
        }
        controller.abort()
        input.off('data', onData)
        resolveLoop()
        return
      }
      if (next.action.type === 'open_link') {
        if (environment.canOpenLocalBrowser) {
          void ctx.openBrowser(next.action.url)
        } else {
          state = {
            ...state,
            statusMessage: `Open in browser: ${formatTerminalLinkLine(next.action.url, next.action.task.key)}`,
          }
        }
      } else if (next.action.type === 'launch') {
        if (emitOscStatus) {
          lastOscSequence = emitOsc7501(output, 'working', {
            taskKey: next.action.task.key,
            ...(next.action.task.role ? { role: next.action.task.role } : {}),
          })
        }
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
  ctx: CliRuntimeContext & {
    cwd: string
    configDir: string
    env: NodeJS.ProcessEnv
    platform: NodeJS.Platform
  },
): Promise<CliResult> {
  if (hasFlag(args, '-h') || hasFlag(args, '--help')) {
    return { exitCode: 0, stdout: RUNNER_HELP_TEXT, stderr: '' }
  }

  const cred = loadCredential(ctx.configDir)
  if (!cred) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: 'Not signed in. Run "supersonic login" first.\n',
    }
  }

  let userConfig = loadUserConfig(ctx.configDir)
  const configureRequested = hasFlag(args, '--configure') || hasFlag(args, '--init')
  const runOnce = hasFlag(args, '--once')
  const hasRoles = Object.keys(userConfig.runner.roles).length > 0
  const needsWizard = configureRequested || !hasRoles

  const input = ctx.stdin ?? process.stdin
  const output = ctx.stdout ?? process.stdout
  const interactive = isInteractiveTty(input, output)
  const configPath = join(ctx.configDir, 'config.json')

  if (needsWizard && (!interactive || runOnce)) {
    if (configureRequested) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Interactive TTY is required for "supersonic runner --configure". Run in an interactive terminal without --once, or edit ${configPath} directly.\n`,
      }
    }
    return {
      exitCode: 1,
      stdout: '',
      stderr: `No runner roles configured in ${configPath}.\nRun "supersonic runner" in an interactive terminal to launch the setup wizard (or "supersonic runner --configure"), or add runner.roles to ${configPath}.\n`,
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

  if (needsWizard) {
    const snapshot = await client.openBoard(projectId, boardId, ctx.signal)
    const wizardResult = await runRunnerSetupWizard({
      board: snapshot.board,
      userConfig,
      configDir: ctx.configDir,
      workspaceDir: ctx.cwd,
      ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
      env: ctx.env,
      platform: ctx.platform,
      input,
      output,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...(ctx.isBinaryInstalled ? { isBinaryInstalled: ctx.isBinaryInstalled } : {}),
    })

    if (wizardResult.status !== 'saved' || !wizardResult.startRunner) {
      return {
        exitCode: 0,
        stdout: '',
        stderr: '',
      }
    }

    userConfig = wizardResult.config
    output.write('Starting autonomous queue runner...\n')
  }

  const environment = detectTerminalEnvironment({ env: ctx.env, platform: ctx.platform })
  const emitOscStatus = environment.isSsh || hasFlag(args, '--osc-7501')

  const logs: string[] = []
  const streamLogsLive = interactive && !runOnce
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
      if (streamLogsLive) {
        output.write(`${msg}\n`)
      }
    },
    ...(emitOscStatus
      ? {
          onStatusChange: (status, meta) => {
            emitOsc7501(output, status, meta)
          },
        }
      : {}),
  })

  const maxPolls = runOnce ? 1 : undefined
  await runner.run(ctx.signal, maxPolls)

  if (streamLogsLive) {
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
    }
  }

  return {
    exitCode: 0,
    stdout: logs.length > 0 ? `${logs.join('\n')}\n` : 'Runner finished.\n',
    stderr: '',
  }
}

async function runSetupCommand(
  args: readonly string[],
  opts: {
    env: NodeJS.ProcessEnv
    platform: NodeJS.Platform
    homeDir?: string
    assetsDir?: string
    runCommand?: SetupCommandRunner
  },
): Promise<CliResult> {
  if (hasFlag(args, '-h') || hasFlag(args, '--help')) {
    return { exitCode: 0, stdout: SETUP_HELP_TEXT, stderr: '' }
  }

  const positional: string[] = []
  for (const arg of args) {
    if (arg === '--dry-run' || arg === '--force' || arg === '--load' || arg === '--write-init') {
      continue
    }
    if (arg.startsWith('-')) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Unknown option for setup: ${arg}\n${SETUP_HELP_TEXT}`,
      }
    }
    positional.push(arg)
  }

  const target = positional[0]
  if (!isSetupTarget(target)) {
    const reason = target
      ? `Unsupported setup target "${target}". Expected one of: herdr, orca, rex.`
      : 'Missing setup target. Expected one of: herdr, orca, rex.'
    return {
      exitCode: 1,
      stdout: '',
      stderr: `${reason}\n${SETUP_HELP_TEXT}`,
    }
  }

  const writeInit = hasFlag(args, '--write-init')
  if (writeInit && target !== 'rex') {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Option --write-init is only supported for the "rex" target.\n${SETUP_HELP_TEXT}`,
    }
  }

  return await runSetup({
    target,
    dryRun: hasFlag(args, '--dry-run'),
    force: hasFlag(args, '--force'),
    writeInit,
    load: hasFlag(args, '--load'),
    env: opts.env,
    platform: opts.platform,
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(opts.assetsDir ? { assetsDir: opts.assetsDir } : {}),
    ...(opts.runCommand ? { runCommand: opts.runCommand } : {}),
  })
}
