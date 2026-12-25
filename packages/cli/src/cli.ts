import { execFile } from 'node:child_process'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { z } from 'zod'
import {
  AutonomousQueueRunner,
  DEFAULT_SERVER_URL,
  LOCAL_CONFIG_FILENAME,
  McpToolError,
  NO_ENABLED_BOARDS_NOTICE,
  NPM_PACKAGE_NAME,
  PROJECT_CONFIG_FILENAME,
  RestApiError,
  SUPERSONIC_VERSION,
  SkillsUpdateCommandJsonSchema,
  SupersonicRestClient,
  UpdateCommandJsonSchema,
  WorktreeUnavailableError,
  acquireUpdateLock,
  buildWebAppUrl,
  calendarEventWebUrl,
  checkSkillDrift,
  createHeadlessSpawner,
  createInitialCockpitState,
  detectAllMcpClients,
  detectColorDepth,
  detectInstallChannel,
  detectInstalledPlugins,
  detectInstalledSkills,
  detectTerminalEnvironment,
  discoverLatestVersion,
  documentWebUrl,
  emitOsc7501,
  executeSkillsUpdate,
  formatCliUpdateNotice,
  formatPluginRefreshReminder,
  formatRunnerUpdateNotice,
  formatSkillDriftNotice,
  formatSshPortForwardHint,
  formatTerminalLinkLine,
  getHumanGatedTasks,
  getLastAccessedBoardId,
  isAutoUpdateDisabledByEnv,
  isGitRepository,
  isHumanGatedTask,
  isNewerVersion,
  isSkillsCheckDue,
  loadCredential,
  loadCredentialSafe,
  loadUpdateState,
  loadWorkspaceConfig,
  loginWithApiKey,
  loginWithOAuthDevice,
  loginWithOAuthLoopback,
  maybeScheduleAutoUpdate,
  mcpEndpointForServer,
  openWebUrl,
  parseTuiThemePreference,
  redactCredential,
  renderCockpit,
  resolveCacheDir,
  resolveConfigDir,
  resolveEnabledRunnerBoards,
  resolveLoginMethod,
  resolveProjectContext,
  resolveServerUrl,
  resolveTuiTheme,
  runBackgroundUpdateWorker,
  runMcpStdioBridge,
  saveUpdateState,
  selfUpdateStandaloneBinary,
  shortCommitSha,
  taskDeepLinkUrl,
  upgradeViaPackageManager,
  validateCallbackPort,
  type AgentSpawner,
  type BackgroundUpdateSpawner,
  type BoardListItem,
  type BoardSnapshot,
  type CalendarEvent,
  type CockpitWorkspaceView,
  type DocumentSnapshot,
  type FetchLike,
  type GlobalSkillsRefreshSummary,
  type InstallChannel,
  type PackageManagerCommandRunner,
  type PageRecord,
  type PassiveSkillDriftNotice,
  type PassiveUpdateNotice,
  type ResolvedWorkspaceConfig,
  type SkillScope,
  type SkillsBinaryChecker,
  type SkillsCommandRunner,
  type SkillsUpdateCommandJson,
  type StoredCredential,
  type SupersonicProjectConfig,
  type TuiThemePreference,
  type UpdateCommandJson,
  type WatchedBoardRunnerConfig,
  type WebAppView,
  type WebOpenerCommandRunner,
  type WorktreeProvider,
} from '@supersonic/core'
import { AGENT_SETUP_HELP_TEXT, runAgentSetupCommand } from './agent-setup'
import {
  runAttachmentsCommand,
  runBacklinksCommand,
  runBoardsCommand,
  runDocsCommand,
  runEventsCommand,
  runMembersCommand,
  runProjectsCommand,
  runRecurringCommand,
  runSearchCommand,
  runTasksCommand,
} from './crud-commands'
import { runInteractiveSignInStep, runReadyHandoffStep } from './onboarding'
import {
  resolveBoardSelectors,
  resolveProjectAndBoard,
  resolveProjectOnly,
  type ProjectResolutionClient,
} from './project-resolution'
import {
  PromptCancelledError,
  resolvePromptThemeContext,
  type PromptThemeContext,
} from './prompt-ui'
import { isInteractiveTty, type BinaryInstalledChecker } from './runner-wizard'
import { SETUP_HELP_TEXT, isSetupTarget, runSetup, type SetupCommandRunner } from './setup'
import {
  readViewportSize,
  runInteractiveTuiSession,
  type TtyReadable,
  type TtyWritable,
} from './tui-session'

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

export const TuiDocsPageJsonSchema = z.object({
  id: z.string(),
  title: z.string(),
  parent_id: z.string().nullable(),
  position: z.number().int(),
  url: z.string(),
})

export const TuiDocsDocumentJsonSchema = z.object({
  id: z.string(),
  title: z.string(),
  revision: z.number().int().nonnegative(),
  markdown: z.string(),
  url: z.string(),
})

export const TuiDocsSnapshotJsonSchema = z.object({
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
  pages: z.array(TuiDocsPageJsonSchema),
  document: TuiDocsDocumentJsonSchema.optional(),
})

export type TuiDocsSnapshotJson = z.infer<typeof TuiDocsSnapshotJsonSchema>

export const TuiCalendarEventJsonSchema = z.object({
  id: z.string(),
  title: z.string(),
  starts_at: z.string(),
  ends_at: z.string(),
  document_id: z.string().nullable(),
  document_url: z.string().nullable(),
  task_ids: z.array(z.string()),
  url: z.string(),
})

export const TuiCalendarDeadlineJsonSchema = z.object({
  id: z.string(),
  key: z.string(),
  title: z.string(),
  status: z.string(),
  role: z.string().nullable(),
  due_date: z.string(),
  url: z.string(),
})

export const TuiCalendarSnapshotJsonSchema = z.object({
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
  }),
  events: z.array(TuiCalendarEventJsonSchema),
  deadlines: z.array(TuiCalendarDeadlineJsonSchema),
})

export type TuiCalendarSnapshotJson = z.infer<typeof TuiCalendarSnapshotJsonSchema>

export interface CliResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface CliUpdaterOverrides {
  currentVersion?: string
  execPath?: string
  argv1?: string | undefined
  isBunCompiled?: boolean
  arch?: string
  fetchImpl?: FetchLike
  spawnBackground?: BackgroundUpdateSpawner
  runPackageManagerCommand?: PackageManagerCommandRunner
  runSkillsCommand?: SkillsCommandRunner
  isSkillsBinaryInstalled?: SkillsBinaryChecker
  now?: () => number
  isPidAlive?: (pid: number) => boolean
  pid?: number
  checkTimeoutMs?: number
  downloadTimeoutMs?: number
  githubLatestUrl?: string
  downloadBaseUrl?: string
  skillsUpstreamCommitUrl?: string
}

export interface CliRuntimeContext {
  cwd?: string
  configDir?: string
  cacheDir?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  stdin?: Readable
  stdout?: Writable
  openBrowser?: (url: string) => void | Promise<void>
  runOpenerCommand?: WebOpenerCommandRunner
  pickProjectBoard?: (client: ProjectResolutionClient) => Promise<SupersonicProjectConfig>
  spawner?: AgentSpawner
  worktreeProvider?: WorktreeProvider
  signal?: AbortSignal
  setupAssetsDir?: string
  setupRunCommand?: SetupCommandRunner
  isBinaryInstalled?: BinaryInstalledChecker
  updater?: CliUpdaterOverrides
}

const HELP_TEXT = `supersonic ${SUPERSONIC_VERSION}

Usage:
  supersonic [command] [options]

Commands:
  tui          Open the unified Supersonic TUI app (default in interactive TTY; --run, --configure-runner, --once, --json, --open-human-gates)
  projects     List, create, and inspect project context (list|create|context [--json] [--readonly])
  members      List active project members (list [--json] [--readonly])
  boards       List, open, create, rename, and update board workflows (list|open|create|rename|update-workflow [--json] [--readonly])
  tasks        Task CRUD, dependencies, reordering, catch-up, and lease lifecycle (list|read|catch-up|create|update|depend|undepend|reorder|claim|renew|checkpoint|handoff|archive [--json] [--readonly])
  docs         Document & page CRUD (list|read|create|patch|update [--json] [--readonly])
  search       Search tasks, events, and documents (<query> [--kind all|document|task] [--json] [--readonly])
  backlinks    Find items linking to a task, document, or event (<task|document|event> <id> [--json] [--readonly])
  events       Calendar events CRUD (list|create|update|delete [--json] [--readonly])
  recurring    Recurring task schedules CRUD (list|create|update|delete [--json] [--readonly])
  attachments  Read, download, and upload project attachments (read|upload [--json] [--readonly])
  agent        Configure coding agents, Remote HTTP MCP, skills, and .supersonic/config.json (setup [client] [--cli-only] [--dry-run] [--json])
  login        Authenticate with Supersonic (auto-device over SSH/headless, --device, --callback-port, --api-key, --api-key-stdin)
  open         Open the Supersonic web app for this repo, board, or task (alias: web; --documents, --calendar, --activity, --projects, --external, --print-url)
  setup        Install bundled plugin assets for Herdr, Orca, or Rex (<herdr|orca|rex> [--dry-run] [--force] [--load] [--write-init])
  mcp          Fallback local MCP stdio bridge for stdio-only hosts (prefer Remote Streamable HTTP https://gosupersonic.sh/mcp)
  status       Show authentication, project config, detected MCP clients, and agent skills status [--json]
  update       Check for and install CLI or official agent skill updates (--skills, --check, --dry-run, --json)

Options:
  -h, --help     Show help
  -v, --version  Show version
`

const TUI_HELP_TEXT = `Usage:
  supersonic [options]
  supersonic tui [options]

Description:
  Open the unified Supersonic TUI app with live board stages, Workers tab,
  in-place role setup wizard (press R or C), detached headless workers
  (.supersonic/runs/*.log), and on-demand native interactive takeover (a).
  The autonomous queue runner starts OFF by default unless --run is passed.

Options:
  --view VIEW          Initial workspace view: board (default), docs, calendar, or workers
  --doc ID             Open or fetch a specific document ID (implies --view docs)
  --theme THEME        Color theme: auto (default), dark, or light (or SUPERSONIC_THEME)
  --run                Start with the autonomous queue runner ON immediately
  --headless           Run the autonomous queue runner without launching the TUI (use with --run)
  --configure-runner   Open the interactive role-mapping setup wizard directly
  --once               Render one snapshot (or run a single poll cycle with --run)
  --json               Output machine-readable JSON snapshot (supports --view board|docs|calendar)
  --open-human-gates   Open or list pending human-gated tasks
  --external           Bypass SUPERSONIC_WEB_OPENER and embedded browser when opening links
  --osc-7501           Emit OSC 7501 terminal status sequences
  --project ID         Override project ID
  --board ID|KEY       Restrict runner/session to board(s) (repeatable or comma-separated UUID/key)
  --server URL         Override Supersonic server URL
  -h, --help           Show help for tui
`

const LOGIN_HELP_TEXT = `Usage:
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

const STATUS_HELP_TEXT = `Usage:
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

const MCP_HELP_TEXT = `Usage:
  supersonic mcp [options]

Description:
  Fallback local JSON-RPC 2.0 stdio bridge for stdio-only MCP hosts.
  For Claude Code, Codex, Antigravity, and OpenCode, prefer native Remote
  Streamable HTTP (https://gosupersonic.sh/mcp) via "supersonic agent setup".
  Forwards MCP calls using stored credentials and injects run_id into lease calls.

Options:
  --run-id UUID  Pin a run_id for lease attribution (defaults to SUPERSONIC_RUN_ID)
  --server URL   Override Supersonic server URL
  -h, --help     Show help for mcp
`

const UPDATE_HELP_TEXT = `Usage:
  supersonic update [options]

Description:
  Check for and install updates to the Supersonic CLI or official agent skills
  (bypasses the 24h auto-update cache).
  - Standalone compiled binaries download the latest GitHub Release binary, verify SHA-256
    against SHA256SUMS.txt, and atomically replace the binary in place.
  - Global npm/bun/pnpm installs execute the detected package manager upgrade command.
  - Non-Git-tracked global skills (~/.agents/skills/supersonic*) are refreshed alongside
    CLI updates when installed (respecting --check, --json, and SUPERSONIC_NO_AUTO_UPDATE).
  - Git-tracked project skills (.agents/skills/ + skills-lock.json) are never mutated
    automatically; pass --skills to update them intentionally.

Options:
  --skills        Update or check Supersonic official agent skills (supersonic-hq/supersonic-agent-skills)
  -p, --project   Target project skills in the current repository (requires --skills)
  -g, --global    Target global skills in ~/.agents/skills (requires --skills)
  --check         Check for updates without installing or modifying files
  --dry-run       Preview planned skills update without modifying files (requires --skills)
  --json          Output machine-readable JSON result
  -h, --help      Show help for update
`

const OPEN_HELP_TEXT = `Usage:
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

export function parseRepeatableFlagValues(args: readonly string[], flag: string): string[] {
  const values: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    let raw: string | undefined
    if (arg === flag) {
      const next = args[i + 1]
      if (next === undefined || next.startsWith('-')) {
        throw new Error(`Missing value for ${flag}: expected a board UUID or key.`)
      }
      raw = next
      i += 1
    } else if (arg.startsWith(`${flag}=`)) {
      raw = arg.slice(flag.length + 1)
    }
    if (raw === undefined) {
      continue
    }
    const parts = raw
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
    if (parts.length === 0) {
      throw new Error(`Invalid ${flag} value "${raw}": expected a board UUID or key.`)
    }
    for (const part of parts) {
      values.push(part)
    }
  }
  return values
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

const TOP_LEVEL_COMMANDS = new Set([
  'tui',
  'projects',
  'members',
  'boards',
  'tasks',
  'docs',
  'search',
  'backlinks',
  'events',
  'recurring',
  'attachments',
  'agent',
  'login',
  'open',
  'web',
  'setup',
  'mcp',
  'status',
  'update',
])

const GLOBAL_VALUE_FLAGS = new Set(['--server', '--project', '--board'])
const GLOBAL_BOOL_FLAGS = new Set(['--json', '--readonly'])
const TUI_SHORTHAND_VALUE_FLAGS = new Set(['--view', '--doc', '--theme'])
const TUI_SHORTHAND_BOOL_FLAGS = new Set([
  '--run',
  '--headless',
  '--configure-runner',
  '--once',
  '--open-human-gates',
  '--external',
  '--osc-7501',
])

function formatCliJsonErrorPayload(
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): CliResult {
  return {
    exitCode: 1,
    stdout: '',
    stderr: `${JSON.stringify({ error: { code, message, ...extra } }, null, 2)}\n`,
  }
}

function formatCliError(err: unknown, jsonMode: boolean): CliResult {
  if (err instanceof PromptCancelledError) {
    if (jsonMode) {
      return formatCliJsonErrorPayload('cancelled', err.message)
    }
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
    }
  }
  if (err instanceof McpToolError) {
    if (jsonMode) {
      return formatCliJsonErrorPayload(err.code, err.message, {
        ...(err.status !== undefined ? { status: err.status } : {}),
        ...(err.details ? { details: err.details } : {}),
      })
    }
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Error: ${err.message}\n`,
    }
  }
  if (err instanceof RestApiError) {
    if (jsonMode) {
      return formatCliJsonErrorPayload(err.code, err.message, {
        status: err.status,
        ...(err.details ? { details: err.details } : {}),
      })
    }
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Error: ${err.message}\n`,
    }
  }
  const message = err instanceof Error ? err.message : String(err)
  if (jsonMode) {
    return formatCliJsonErrorPayload('cli_error', message)
  }
  return {
    exitCode: 1,
    stdout: '',
    stderr: `Error: ${message}\n`,
  }
}

function splitLeadingOptions(argv: readonly string[]):
  | {
      ok: true
      command: string
      rest: string[]
      leadingArgs: string[]
      subArgs: string[]
    }
  | { ok: false; result: CliResult } {
  const jsonMode = hasFlag(argv, '--json')
  const leadingArgs: string[] = []
  let sawTuiOnlyFlag = false
  let i = 0

  while (i < argv.length) {
    const token = argv[i]!
    if (!token.startsWith('-') || token === '--') {
      break
    }

    if (token === '-h' || token === '--help') {
      leadingArgs.push(token)
      i += 1
      continue
    }

    const eqIdx = token.indexOf('=')
    const flagName = eqIdx >= 0 ? token.slice(0, eqIdx) : token

    if (GLOBAL_VALUE_FLAGS.has(flagName)) {
      if (eqIdx >= 0) {
        leadingArgs.push(token)
        i += 1
      } else {
        const value = argv[i + 1]
        if (value === undefined) {
          const message = `Missing value for ${flagName}`
          return {
            ok: false,
            result: jsonMode
              ? formatCliJsonErrorPayload('missing_flag_value', message)
              : {
                  exitCode: 1,
                  stdout: '',
                  stderr: `${message}\nRun "supersonic --help" for usage.\n`,
                },
          }
        }
        leadingArgs.push(token, value)
        i += 2
      }
      continue
    }

    if (GLOBAL_BOOL_FLAGS.has(token)) {
      leadingArgs.push(token)
      i += 1
      continue
    }

    if (TUI_SHORTHAND_VALUE_FLAGS.has(flagName)) {
      sawTuiOnlyFlag = true
      if (eqIdx >= 0) {
        leadingArgs.push(token)
        i += 1
      } else {
        const value = argv[i + 1]
        if (value === undefined) {
          const message = `Missing value for ${flagName}`
          return {
            ok: false,
            result: jsonMode
              ? formatCliJsonErrorPayload('missing_flag_value', message)
              : {
                  exitCode: 1,
                  stdout: '',
                  stderr: `${message}\nRun "supersonic --help" for usage.\n`,
                },
          }
        }
        leadingArgs.push(token, value)
        i += 2
      }
      continue
    }

    if (TUI_SHORTHAND_BOOL_FLAGS.has(token)) {
      sawTuiOnlyFlag = true
      leadingArgs.push(token)
      i += 1
      continue
    }

    const message = `Unknown option: ${token}`
    return {
      ok: false,
      result: jsonMode
        ? formatCliJsonErrorPayload('unknown_option', message)
        : { exitCode: 1, stdout: '', stderr: `${message}\nRun "supersonic --help" for usage.\n` },
    }
  }

  const nextToken = argv[i]
  if (nextToken === undefined) {
    return {
      ok: true,
      command: 'tui',
      rest: leadingArgs,
      leadingArgs,
      subArgs: [],
    }
  }

  if (!TOP_LEVEL_COMMANDS.has(nextToken)) {
    const message = `Unknown command: ${nextToken}`
    return {
      ok: false,
      result: jsonMode
        ? formatCliJsonErrorPayload('unknown_command', message)
        : { exitCode: 1, stdout: '', stderr: `${message}\nRun "supersonic --help" for usage.\n` },
    }
  }

  if (sawTuiOnlyFlag && nextToken !== 'tui') {
    const message = `TUI-only options cannot be used before "${nextToken}".`
    return {
      ok: false,
      result: jsonMode
        ? formatCliJsonErrorPayload('invalid_option', message)
        : { exitCode: 1, stdout: '', stderr: `${message}\nRun "supersonic --help" for usage.\n` },
    }
  }

  const subArgs = argv.slice(i + 1)
  return {
    ok: true,
    command: nextToken,
    rest: [...leadingArgs, ...subArgs],
    leadingArgs,
    subArgs,
  }
}

export async function runCli(
  argv: readonly string[],
  ctx: CliRuntimeContext = {},
): Promise<CliResult> {
  const [rawCommand, ...rawRest] = argv

  if (rawCommand === '-h' || rawCommand === '--help') {
    return { exitCode: 0, stdout: HELP_TEXT, stderr: '' }
  }

  if (rawCommand === '-v' || rawCommand === '--version') {
    return { exitCode: 0, stdout: `${SUPERSONIC_VERSION}\n`, stderr: '' }
  }

  let command = rawCommand
  let rest = rawRest
  let leadingGlobalArgs: string[] = []
  let subCommandArgs: string[] = rawRest

  if (!command) {
    const input = ctx.stdin ?? process.stdin
    const output = ctx.stdout ?? process.stdout
    if (!isInteractiveTty(input, output)) {
      return { exitCode: 0, stdout: HELP_TEXT, stderr: '' }
    }
    command = 'tui'
    rest = []
    subCommandArgs = []
  } else if (command.startsWith('-')) {
    const parsed = splitLeadingOptions(argv)
    if (!parsed.ok) {
      return parsed.result
    }
    command = parsed.command
    rest = parsed.rest
    leadingGlobalArgs = parsed.leadingArgs
    subCommandArgs = parsed.subArgs
  }

  const cwd = ctx.cwd ?? process.cwd()
  const env = ctx.env ?? process.env
  const platform = ctx.platform ?? process.platform
  const configDir = ctx.configDir ?? resolveConfigDir(env)
  const cacheDir = ctx.cacheDir ?? resolveCacheDir(env)
  const loginOpenBrowser = ctx.openBrowser ?? defaultOpenBrowser

  try {
    if (command === 'mcp') {
      return await runMcpCommand(rest, {
        cwd,
        configDir,
        env,
        input: ctx.stdin ?? process.stdin,
        output: ctx.stdout ?? process.stdout,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
    }

    if (command === 'update') {
      return await runUpdateCommand(rest, {
        cwd,
        cacheDir,
        env,
        platform,
        ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
        ...(ctx.isBinaryInstalled ? { isBinaryInstalled: ctx.isBinaryInstalled } : {}),
        ...(ctx.updater ? { updater: ctx.updater } : {}),
      })
    }

    const isStdoutTty = Boolean((ctx.stdout as TtyWritable | undefined)?.isTTY)

    const autoUpdate = maybeScheduleAutoUpdate({
      command,
      args: rest,
      cacheDir,
      cwd,
      ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
      env,
      isStdoutTty,
      ...(ctx.updater?.currentVersion !== undefined
        ? { currentVersion: ctx.updater.currentVersion }
        : {}),
      ...(ctx.updater?.execPath !== undefined ? { execPath: ctx.updater.execPath } : {}),
      ...(ctx.updater && 'argv1' in ctx.updater ? { argv1: ctx.updater.argv1 } : {}),
      ...(ctx.updater?.isBunCompiled !== undefined
        ? { isBunCompiled: ctx.updater.isBunCompiled }
        : {}),
      ...(ctx.updater?.now ? { nowMs: ctx.updater.now() } : {}),
      ...(ctx.updater?.spawnBackground ? { spawnBackground: ctx.updater.spawnBackground } : {}),
    })

    const currentVersion = ctx.updater?.currentVersion ?? SUPERSONIC_VERSION
    const appendPassiveNotice = (
      res: CliResult,
      extraSkillNotice?: PassiveSkillDriftNotice | null,
    ): CliResult => {
      if (res.exitCode !== 0) {
        return res
      }
      const noticeLines: string[] = []
      if (autoUpdate.notice) {
        noticeLines.push(formatCliUpdateNotice(autoUpdate.notice, currentVersion))
      }
      const effectiveSkillNotice =
        autoUpdate.skillNotice ??
        (isStdoutTty && !isAutoUpdateDisabledByEnv(env) && !hasFlag(rest, '--json')
          ? (extraSkillNotice ?? null)
          : null)
      if (effectiveSkillNotice) {
        noticeLines.push(formatSkillDriftNotice(effectiveSkillNotice))
      }
      if (noticeLines.length === 0) {
        return res
      }
      const block = `${noticeLines.join('\n')}\n`
      return {
        ...res,
        stderr: res.stderr ? `${res.stderr}${block}` : block,
      }
    }

    if (command === 'login') {
      return appendPassiveNotice(
        await runLoginCommand(rest, {
          configDir,
          env,
          platform,
          openBrowser: loginOpenBrowser,
          ...(ctx.stdin ? { stdin: ctx.stdin } : {}),
          ...(ctx.stdout ? { stdout: ctx.stdout } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        }),
      )
    }

    if (command === 'open' || command === 'web') {
      return appendPassiveNotice(
        await runOpenCommand(rest, {
          ...ctx,
          cwd,
          configDir,
          env,
          platform,
        }),
      )
    }

    if (command === 'status') {
      const statusOut = await runStatusCommand(rest, {
        cwd,
        configDir,
        cacheDir,
        env,
        ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
        ...(ctx.updater ? { updater: ctx.updater } : {}),
      })
      if (hasFlag(rest, '--json')) {
        return statusOut.result
      }
      return appendPassiveNotice(statusOut.result, statusOut.skillNotice)
    }

    if (command === 'tui') {
      return await runTuiCommand(rest, {
        ...ctx,
        cwd,
        configDir,
        cacheDir,
        env,
        platform,
        updateNotice: autoUpdate.notice,
        updateChannel: autoUpdate.channelInfo.channel,
        autoUpdateAllowed: autoUpdate.allowed,
        currentVersion,
      })
    }

    if (command === 'projects') {
      return await runProjectsCommand(rest, {
        cwd,
        configDir,
        env,
        stdin: ctx.stdin ?? process.stdin,
        stdout: ctx.stdout ?? process.stdout,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
    }

    if (command === 'members') {
      return await runMembersCommand(rest, {
        cwd,
        configDir,
        env,
        stdin: ctx.stdin ?? process.stdin,
        stdout: ctx.stdout ?? process.stdout,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
    }

    if (command === 'boards') {
      return await runBoardsCommand(rest, {
        cwd,
        configDir,
        env,
        stdin: ctx.stdin ?? process.stdin,
        stdout: ctx.stdout ?? process.stdout,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
    }

    if (command === 'tasks') {
      return await runTasksCommand(rest, {
        cwd,
        configDir,
        env,
        stdin: ctx.stdin ?? process.stdin,
        stdout: ctx.stdout ?? process.stdout,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
    }

    if (command === 'docs') {
      return await runDocsCommand(rest, {
        cwd,
        configDir,
        env,
        stdin: ctx.stdin ?? process.stdin,
        stdout: ctx.stdout ?? process.stdout,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
    }

    if (command === 'search') {
      return await runSearchCommand(rest, {
        cwd,
        configDir,
        env,
        stdin: ctx.stdin ?? process.stdin,
        stdout: ctx.stdout ?? process.stdout,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
    }

    if (command === 'backlinks') {
      return await runBacklinksCommand(rest, {
        cwd,
        configDir,
        env,
        stdin: ctx.stdin ?? process.stdin,
        stdout: ctx.stdout ?? process.stdout,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
    }

    if (command === 'events') {
      return await runEventsCommand(rest, {
        cwd,
        configDir,
        env,
        stdin: ctx.stdin ?? process.stdin,
        stdout: ctx.stdout ?? process.stdout,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
    }

    if (command === 'recurring') {
      return await runRecurringCommand(rest, {
        cwd,
        configDir,
        env,
        stdin: ctx.stdin ?? process.stdin,
        stdout: ctx.stdout ?? process.stdout,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
    }

    if (command === 'attachments') {
      return await runAttachmentsCommand(rest, {
        cwd,
        configDir,
        env,
        stdin: ctx.stdin ?? process.stdin,
        stdout: ctx.stdout ?? process.stdout,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
    }

    if (command === 'agent') {
      const [subcommand, ...subRest] = subCommandArgs
      if (!subcommand || subcommand === '-h' || subcommand === '--help') {
        return { exitCode: 0, stdout: AGENT_SETUP_HELP_TEXT, stderr: '' }
      }
      if (subcommand === 'setup') {
        return await runAgentSetupCommand({
          args: [...leadingGlobalArgs, ...subRest],
          cwd,
          env,
          ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
          ...(ctx.isBinaryInstalled ? { isBinaryInstalled: ctx.isBinaryInstalled } : {}),
          ...(ctx.setupRunCommand ? { runCommand: ctx.setupRunCommand } : {}),
        })
      }
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Unknown agent subcommand "${subcommand}". Use "supersonic agent setup".\n`,
      }
    }

    if (command === 'setup') {
      return appendPassiveNotice(
        await runSetupCommand(rest, {
          env,
          platform,
          ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
          ...(ctx.setupAssetsDir ? { assetsDir: ctx.setupAssetsDir } : {}),
          ...(ctx.setupRunCommand ? { runCommand: ctx.setupRunCommand } : {}),
        }),
      )
    }

    if (hasFlag(argv, '--json')) {
      return formatCliJsonErrorPayload('unknown_command', `Unknown command: ${command}`)
    }
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Unknown command: ${command}\nRun "supersonic --help" for usage.\n`,
    }
  } catch (err) {
    return formatCliError(err, hasFlag(argv, '--json'))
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

function parseOpenCommandArgs(args: readonly string[]): ParsedOpenArgs {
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

async function runOpenCommand(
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

async function runStatusCommand(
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
      const activeRoleNames = boardCfg.enabled
        ? roleEntries.filter(([, cfg]) => cfg.enabled !== false).map(([role]) => role)
        : []
      const disabledRoleCount = boardCfg.enabled
        ? roleEntries.filter(([, cfg]) => cfg.enabled === false).length
        : roleEntries.length
      if (boardCfg.enabled && activeRoleNames.length > 0) {
        enabledBoardCount += 1
        totalActiveRoles += activeRoleNames.length
      }
      runnerBoardsJson.push({
        board_id: bId,
        name: boardCfg.name ?? null,
        enabled: boardCfg.enabled,
        active_roles: activeRoleNames,
        disabled_role_count: disabledRoleCount,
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
          `  - ${boardLabel}: enabled (${String(activeRoleNames.length)} active ${activeRoleNames.length === 1 ? 'role' : 'roles'}: ${activeRoleNames.join(', ')}${disabledSuffix})`,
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

async function runMcpCommand(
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

export function buildTuiDocsSnapshotJson(params: {
  serverUrl: string
  credentialKind: StoredCredential['kind']
  projectId: string
  projectSource: string
  pages: readonly PageRecord[]
  document?: DocumentSnapshot
}): TuiDocsSnapshotJson {
  return TuiDocsSnapshotJsonSchema.parse({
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
    pages: params.pages.map((page) => ({
      id: page.id,
      title: page.title,
      parent_id: page.parent_id ?? null,
      position: page.position,
      url: documentWebUrl(params.serverUrl, params.projectId, page.id),
    })),
    ...(params.document
      ? {
          document: {
            id: params.document.id,
            title: params.document.title,
            revision: params.document.revision,
            markdown: params.document.markdown,
            url: documentWebUrl(params.serverUrl, params.projectId, params.document.id),
          },
        }
      : {}),
  })
}

export function buildTuiCalendarSnapshotJson(params: {
  serverUrl: string
  credentialKind: StoredCredential['kind']
  projectId: string
  projectSource: string
  boardId: string
  snapshot: BoardSnapshot
  events: readonly CalendarEvent[]
}): TuiCalendarSnapshotJson {
  return TuiCalendarSnapshotJsonSchema.parse({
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
    },
    events: params.events.map((event) => ({
      id: event.id,
      title: event.title,
      starts_at: event.starts_at,
      ends_at: event.ends_at,
      document_id: event.document_id ?? null,
      document_url: event.document_id
        ? documentWebUrl(params.serverUrl, params.projectId, event.document_id)
        : null,
      task_ids: [...event.task_ids],
      url: calendarEventWebUrl(params.serverUrl, params.projectId, event.id),
    })),
    deadlines: params.snapshot.tasks
      .filter((task): task is typeof task & { due_date: string } => Boolean(task.due_date))
      .map((task) => ({
        id: task.id,
        key: task.key,
        title: task.title,
        status: task.status,
        role: task.role ?? null,
        due_date: task.due_date,
        url: taskDeepLinkUrl(params.serverUrl, params.projectId, params.boardId, task.id),
      })),
  })
}

function parseTuiViewFlag(args: readonly string[], hasDocFlag: boolean): CockpitWorkspaceView {
  const rawView = parseFlagValue(args, '--view')?.trim().toLowerCase()
  if (!rawView) {
    return hasDocFlag ? 'docs' : 'board'
  }
  if (
    rawView === 'board' ||
    rawView === 'docs' ||
    rawView === 'calendar' ||
    rawView === 'workers'
  ) {
    return rawView
  }
  throw new Error(
    `Invalid --view value "${rawView}": expected one of board, docs, calendar, workers.`,
  )
}

function parseTuiThemeFlag(args: readonly string[]): TuiThemePreference | undefined {
  const rawTheme = parseFlagValue(args, '--theme')
  if (rawTheme === undefined) {
    return undefined
  }
  const parsed = parseTuiThemePreference(rawTheme)
  if (!parsed) {
    throw new Error(
      `Invalid --theme value "${rawTheme.trim()}": expected one of auto, dark, light.`,
    )
  }
  return parsed
}

function resolveEnabledRunnerBoardsSafe(
  config: ResolvedWorkspaceConfig,
  options?: {
    boardIds?: readonly string[]
    isGitRepo?: boolean
    workspaceRoot?: string
    rethrowWorktreeError?: boolean
  },
): ReturnType<typeof resolveEnabledRunnerBoards> {
  const candidateIds = options?.boardIds
    ? [...new Set(options.boardIds)]
    : Object.keys(config.runner.boards)
  const resolved: ReturnType<typeof resolveEnabledRunnerBoards> = {}
  for (const candidateId of candidateIds) {
    try {
      const single = resolveEnabledRunnerBoards(config, {
        boardIds: [candidateId],
        ...(options?.isGitRepo !== undefined ? { isGitRepo: options.isGitRepo } : {}),
        ...(options?.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
      })
      const target = single[candidateId]
      if (target) {
        resolved[candidateId] = target
      }
    } catch (err) {
      if (options?.rethrowWorktreeError && err instanceof WorktreeUnavailableError) {
        throw err
      }
      // Ignore misconfigured boards in non-runner/interactive metadata checks
    }
  }
  return resolved
}

async function runTuiCommand(
  args: readonly string[],
  ctx: CliRuntimeContext & {
    cwd: string
    configDir: string
    cacheDir: string
    env: NodeJS.ProcessEnv
    platform: NodeJS.Platform
    updateNotice?: PassiveUpdateNotice | null
    updateChannel?: InstallChannel
    autoUpdateAllowed?: boolean
    currentVersion?: string
  },
): Promise<CliResult> {
  if (hasFlag(args, '-h') || hasFlag(args, '--help')) {
    return { exitCode: 0, stdout: TUI_HELP_TEXT, stderr: '' }
  }

  const runRequested = hasFlag(args, '--run')
  const headlessRequested = hasFlag(args, '--headless')
  const configureRequested = hasFlag(args, '--configure-runner')
  const runOnce = hasFlag(args, '--once')
  const jsonRequested = hasFlag(args, '--json')
  const docIdFlag = parseFlagValue(args, '--doc')?.trim() || undefined
  const initialView = parseTuiViewFlag(args, Boolean(docIdFlag))
  const themePreference = parseTuiThemeFlag(args)
  const resolvedTheme = resolveTuiTheme({ theme: themePreference, env: ctx.env })
  const boardSelectors = parseRepeatableFlagValues(args, '--board')

  const loadedWorkspace = loadWorkspaceConfig(ctx.cwd)
  const workspaceConfig = loadedWorkspace.config
  const isGitRepo = isGitRepository(loadedWorkspace.rootDir)
  const worktreeResolveOpts = { isGitRepo, workspaceRoot: loadedWorkspace.rootDir }
  const serverOverride = parseFlagValue(args, '--server')
  const serverUrl = resolveServerUrl({
    ...(serverOverride ? { serverUrl: serverOverride } : {}),
    projectConfig: workspaceConfig,
    configDir: ctx.configDir,
    env: ctx.env,
  })

  const input = (ctx.stdin ?? process.stdin) as TtyReadable
  const output = (ctx.stdout ?? process.stdout) as TtyWritable
  const interactive = isInteractiveTty(input, output)
  const runWithoutTui = runRequested && (!interactive || runOnce || headlessRequested)
  const openHumanGatesRequested = hasFlag(args, '--open-human-gates')
  const isInteractiveOnboardingEligible =
    interactive && !jsonRequested && !runOnce && !runWithoutTui && !openHumanGatesRequested

  let promptTheme: PromptThemeContext | undefined
  const ensurePromptTheme = async (): Promise<PromptThemeContext> => {
    if (!promptTheme) {
      promptTheme = await resolvePromptThemeContext({
        env: ctx.env,
        ...(themePreference !== undefined ? { theme: themePreference } : {}),
        input,
        output,
        probeOsc11: true,
      })
    }
    return promptTheme
  }

  let didSignInInSession = false
  let cred: StoredCredential
  const credState = loadCredentialSafe(ctx.configDir, serverUrl)

  if (credState.status === 'ok') {
    cred = credState.credential
  } else if (isInteractiveOnboardingEligible) {
    const themeCtx = await ensurePromptTheme()
    const signInResult = await runInteractiveSignInStep({
      serverUrl,
      configDir: ctx.configDir,
      env: ctx.env,
      platform: ctx.platform,
      palette: themeCtx.palette,
      width: themeCtx.width,
      input,
      output,
      openBrowser: ctx.openBrowser ?? defaultOpenBrowser,
      ...(credState.status === 'corrupt'
        ? { corruptInfo: { filePath: credState.filePath, reason: credState.reason } }
        : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    })
    if (signInResult.status !== 'signed_in') {
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    cred = signInResult.credential
    didSignInInSession = true
  } else if (credState.status === 'corrupt') {
    const message = `Credentials file ${credState.filePath} is corrupted (${credState.reason}). Run "supersonic login" to re-authenticate.`
    if (jsonRequested) {
      return formatCliJsonErrorPayload('corrupt_credentials', message, {
        path: credState.filePath,
      })
    }
    return {
      exitCode: 1,
      stdout: '',
      stderr: `${message}\n`,
    }
  } else {
    const message = `Not signed in to ${serverUrl}. Run "supersonic login" first.`
    if (jsonRequested) {
      return formatCliJsonErrorPayload('not_authenticated', message)
    }
    return {
      exitCode: 1,
      stdout: '',
      stderr: `${message}\n`,
    }
  }

  const localConfigPath = join(loadedWorkspace.rootDir, LOCAL_CONFIG_FILENAME)

  if (configureRequested && !interactive) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Interactive TTY is required for "supersonic tui --configure-runner". Run in an interactive terminal, or edit ${localConfigPath} directly.\n`,
    }
  }

  let preResolvedEnabledRunnerBoards: ReturnType<typeof resolveEnabledRunnerBoards> | undefined
  if (runWithoutTui && boardSelectors.length === 0) {
    preResolvedEnabledRunnerBoards = resolveEnabledRunnerBoards(
      workspaceConfig,
      worktreeResolveOpts,
    )
    if (Object.keys(preResolvedEnabledRunnerBoards).length === 0) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `No runner roles configured or enabled in ${localConfigPath}.\nRun "supersonic tui --configure-runner" in an interactive terminal to map board roles to agents, or add enabled runner.boards to ${localConfigPath}.\n`,
      }
    }
  }

  const environment = detectTerminalEnvironment({ env: ctx.env, platform: ctx.platform })
  const endpoint = mcpEndpointForServer(serverUrl)
  let client = new SupersonicRestClient({ serverUrl, token: cred.access_token })
  const projectIdArg = parseFlagValue(args, '--project')
  const emitOscStatus = environment.isSsh || hasFlag(args, '--osc-7501')

  // Autonomous queue runner mode without TUI (non-TTY, --headless, or --run --once)
  if (runWithoutTui) {
    const resolvedProject = await resolveProjectOnly({
      client,
      cwd: ctx.cwd,
      ...(projectIdArg ? { projectIdArg } : {}),
      interactive: false,
      jsonMode: jsonRequested,
      env: ctx.env,
      platform: ctx.platform,
      ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
      serverUrl,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    })
    const { projectId, worktreeBootstrap } = resolvedProject
    const { boards: activeBoards, archivedBoards } = await client.listBoardOptions(
      projectId,
      ctx.signal,
    )

    let watchedBoards: WatchedBoardRunnerConfig[]
    if (boardSelectors.length > 0) {
      const scopedBoards = resolveBoardSelectors({
        selectors: boardSelectors,
        activeBoards,
        archivedBoards,
        projectId,
        originLabel: '--board',
      })
      const scopedEnabled = resolveEnabledRunnerBoards(workspaceConfig, {
        boardIds: scopedBoards.map((b) => b.id),
        ...worktreeResolveOpts,
      })
      watchedBoards = scopedBoards
        .filter((b) => Boolean(scopedEnabled[b.id]))
        .map((b) => ({
          boardId: b.id,
          boardKey: b.key,
          boardName: b.name,
          roles: scopedEnabled[b.id]!.roles,
        }))

      if (watchedBoards.length === 0) {
        const scopedLabel = scopedBoards.map((b) => `${b.key} (${b.id})`).join(', ')
        return {
          exitCode: 1,
          stdout: '',
          stderr: `No runner roles configured or enabled for board ${scopedLabel} in ${localConfigPath}.\nRun "supersonic tui --configure-runner" in an interactive terminal to map board roles to agents, or enable runner.boards in ${localConfigPath}.\n`,
        }
      }
    } else {
      const activeById = new Map(activeBoards.map((b) => [b.id, b]))
      const enabledBoards =
        preResolvedEnabledRunnerBoards ??
        resolveEnabledRunnerBoards(workspaceConfig, worktreeResolveOpts)
      watchedBoards = []
      for (const [bId, target] of Object.entries(enabledBoards)) {
        const active = activeById.get(bId)
        if (!active) {
          continue
        }
        watchedBoards.push({
          boardId: active.id,
          boardKey: active.key,
          boardName: active.name,
          roles: target.roles,
        })
      }

      if (watchedBoards.length === 0) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: `No runner roles configured or enabled for active project boards in ${localConfigPath}.\nRun "supersonic tui --configure-runner" in an interactive terminal to map board roles to agents, or add enabled runner.boards to ${localConfigPath}.\n`,
        }
      }
    }

    const logs: string[] = []
    const streamLogsLive = interactive && !runOnce && !headlessRequested
    const runnerUpdateNotice = ctx.updateNotice
      ? formatRunnerUpdateNotice(ctx.updateNotice, ctx.currentVersion ?? SUPERSONIC_VERSION)
      : undefined
    const effectiveSpawner =
      ctx.spawner ??
      createHeadlessSpawner({
        repoRoot: ctx.cwd,
        env: ctx.env,
      }).spawn
    const runner = new AutonomousQueueRunner({
      endpoint,
      token: cred.access_token,
      projectId,
      boards: watchedBoards,
      ...(workspaceConfig.runner.max_concurrency !== undefined
        ? { globalMaxConcurrency: workspaceConfig.runner.max_concurrency }
        : {}),
      repoRoot: ctx.cwd,
      ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
      cooldownMs: workspaceConfig.runner.cooldown_ms,
      postHandoffGraceMs: workspaceConfig.runner.post_handoff_grace_ms,
      permissions: workspaceConfig.runner.permissions,
      ...(worktreeBootstrap ? { worktreeBootstrap } : {}),
      customTemplates: workspaceConfig.custom_templates,
      ...(ctx.worktreeProvider ? { worktreeProvider: ctx.worktreeProvider } : {}),
      spawner: effectiveSpawner,
      ...(runnerUpdateNotice ? { updateNotice: runnerUpdateNotice } : {}),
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
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    return {
      exitCode: 0,
      stdout: logs.length > 0 ? `${logs.join('\n')}\n` : 'Runner finished.\n',
      stderr: '',
    }
  }

  const boardIdArg = boardSelectors[0]
  const isInteractiveLiveTui =
    interactive && !runWithoutTui && !runOnce && !jsonRequested && !openHumanGatesRequested
  const needsWorkspaceLink =
    isInteractiveOnboardingEligible && !loadedWorkspace.shared && !projectIdArg

  if (needsWorkspaceLink) {
    await ensurePromptTheme()
  }

  const enabledRunnerBoardIdsForInit = isInteractiveLiveTui
    ? Object.keys(resolveEnabledRunnerBoardsSafe(workspaceConfig, worktreeResolveOpts))
    : undefined

  const resolvedTarget = await resolveProjectAndBoard({
    client,
    cwd: ctx.cwd,
    ...(projectIdArg ? { projectIdArg } : {}),
    ...(boardIdArg ? { boardIdArg } : {}),
    interactive: interactive && !runWithoutTui,
    jsonMode: jsonRequested,
    input,
    output,
    env: ctx.env,
    platform: ctx.platform,
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
    ...(themePreference !== undefined ? { theme: themePreference } : {}),
    ...(promptTheme ? { palette: promptTheme.palette, width: promptTheme.width } : {}),
    serverUrl,
    ...(didSignInInSession ? { onboardingStep: '2/2' } : {}),
    ...(needsWorkspaceLink ? { autoSaveConfig: true } : {}),
    ...(isInteractiveLiveTui
      ? {
          getRememberedBoardId: (resolvedProjectId: string) =>
            getLastAccessedBoardId(ctx.cacheDir, serverUrl, resolvedProjectId),
          ...(enabledRunnerBoardIdsForInit
            ? { enabledRunnerBoardIds: enabledRunnerBoardIdsForInit }
            : {}),
          autoSelectBoardWhenLinked: true,
        }
      : {}),
    openBrowser: ctx.openBrowser ?? defaultOpenBrowser,
    ...(ctx.runOpenerCommand ? { runOpenerCommand: ctx.runOpenerCommand } : {}),
    ...(isInteractiveOnboardingEligible
      ? {
          onReauthenticateWithOAuth: async (): Promise<ProjectResolutionClient | null> => {
            const themeCtx = await ensurePromptTheme()
            const res = await runInteractiveSignInStep({
              serverUrl,
              configDir: ctx.configDir,
              env: ctx.env,
              platform: ctx.platform,
              palette: themeCtx.palette,
              width: themeCtx.width,
              input,
              output,
              openBrowser: ctx.openBrowser ?? defaultOpenBrowser,
              ...(ctx.signal ? { signal: ctx.signal } : {}),
            })
            if (res.status !== 'signed_in') {
              return null
            }
            cred = res.credential
            client = new SupersonicRestClient({ serverUrl, token: cred.access_token })
            return client
          },
        }
      : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.pickProjectBoard ? { pickProjectBoard: ctx.pickProjectBoard } : {}),
  })
  const {
    projectId,
    boardId,
    projectSource,
    projectName,
    boardName,
    boardKey,
    linkedInSession,
    worktreeBootstrap,
  } = resolvedTarget

  let scopedBoardIds: string[] | undefined
  let activeBoardsMeta: BoardListItem[] | undefined = resolvedTarget.activeBoards
  let archivedBoardsMeta: BoardListItem[] | undefined = resolvedTarget.archivedBoards
  if (boardSelectors.length > 0 || runRequested) {
    if (!activeBoardsMeta || !archivedBoardsMeta) {
      const boardOpts = await client.listBoardOptions(projectId, ctx.signal)
      activeBoardsMeta = boardOpts.boards
      archivedBoardsMeta = boardOpts.archivedBoards
    }
    if (boardSelectors.length > 0) {
      const scopedBoards = resolveBoardSelectors({
        selectors: boardSelectors,
        activeBoards: activeBoardsMeta,
        archivedBoards: archivedBoardsMeta,
        projectId,
        originLabel: '--board',
      })
      scopedBoardIds = scopedBoards.map((b) => b.id)
    }
  }

  let onboardingConfigureRunner = false
  if (isInteractiveOnboardingEligible && (didSignInInSession || linkedInSession)) {
    const themeCtx = await ensurePromptTheme()
    const readyAction = await runReadyHandoffStep({
      projectName: projectName ?? projectId,
      boardName: boardName ?? boardId,
      ...(boardKey ? { boardKey } : {}),
      workspaceDir: loadedWorkspace.rootDir,
      ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
      env: ctx.env,
      platform: ctx.platform,
      palette: themeCtx.palette,
      width: themeCtx.width,
      input,
      output,
      ...(ctx.isBinaryInstalled ? { isBinaryInstalled: ctx.isBinaryInstalled } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    })
    if (readyAction === 'cancelled') {
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    if (readyAction === 'configure_agent') {
      const setupResult = await runAgentSetupCommand({
        args: ['--project', projectId, '--board', boardId, '--server', serverUrl],
        cwd: loadedWorkspace.rootDir,
        env: ctx.env,
        ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
        ...(ctx.isBinaryInstalled ? { isBinaryInstalled: ctx.isBinaryInstalled } : {}),
        ...(ctx.setupRunCommand ? { runCommand: ctx.setupRunCommand } : {}),
      })
      if (setupResult.stdout) {
        output.write(setupResult.stdout)
      }
      if (setupResult.stderr) {
        output.write(setupResult.stderr)
      }
    } else if (readyAction === 'configure_runner') {
      onboardingConfigureRunner = true
    }
  }

  const strictRunValidation =
    runRequested && !configureRequested && !runOnce && !jsonRequested && !openHumanGatesRequested
  const scopedEnabledBoards =
    strictRunValidation && scopedBoardIds
      ? resolveEnabledRunnerBoards(workspaceConfig, {
          boardIds: scopedBoardIds,
          ...worktreeResolveOpts,
        })
      : resolveEnabledRunnerBoardsSafe(workspaceConfig, {
          ...(scopedBoardIds ? { boardIds: scopedBoardIds } : {}),
          ...worktreeResolveOpts,
          ...(strictRunValidation ? { rethrowWorktreeError: true } : {}),
        })
  const activeIdSet = activeBoardsMeta ? new Set(activeBoardsMeta.map((b) => b.id)) : null
  const hasRoles = Object.keys(scopedEnabledBoards).some(
    (bId) => !activeIdSet || activeIdSet.has(bId),
  )

  const isInteractiveBoardFetch = !runOnce && !jsonRequested && !openHumanGatesRequested

  const snapshot = await client.listTasks(
    projectId,
    boardId,
    isInteractiveBoardFetch
      ? { includeCompleted: false, ...(ctx.signal ? { signal: ctx.signal } : {}) }
      : ctx.signal,
  )

  const openRunnerSetupFromRunWithoutEnabled = runRequested && !hasRoles && interactive && !runOnce
  const openRunnerSetupOnStart =
    configureRequested || onboardingConfigureRunner || openRunnerSetupFromRunWithoutEnabled
  const autoStartRunner = runRequested && !openRunnerSetupOnStart

  const runnerConfigured = hasRoles
  let initialPages: PageRecord[] | undefined
  let initialDocument: DocumentSnapshot | undefined
  let initialEvents: CalendarEvent[] | undefined
  let initialEventsNextCursor: string | null = null

  if (initialView === 'docs' || docIdFlag) {
    initialPages = await client.listPages(projectId, ctx.signal)
    const targetDocId = docIdFlag ?? (!jsonRequested ? initialPages[0]?.id : undefined)
    if (targetDocId) {
      initialDocument = await client.readDocument(projectId, targetDocId, ctx.signal)
    }
  } else if (initialView === 'calendar') {
    if (isInteractiveBoardFetch) {
      const firstEventsPage = await client.listEventsPage(
        projectId,
        ctx.signal ? { signal: ctx.signal } : {},
      )
      initialEvents = firstEventsPage.items
      initialEventsNextCursor = firstEventsPage.next ?? null
    } else {
      initialEvents = await client.listEvents(projectId, ctx.signal)
    }
    try {
      initialPages = await client.listPages(projectId, ctx.signal)
    } catch {
      // Pages are optional for Calendar link titles
    }
  }

  const state = createInitialCockpitState({
    serverUrl,
    projectId,
    boardId,
    snapshot,
    initialView,
    ...(initialPages
      ? {
          docs: {
            pages: initialPages,
            loaded: true,
            ...(initialDocument
              ? {
                  activeDocument: initialDocument,
                  activeDocumentId: initialDocument.id,
                }
              : {}),
          },
        }
      : {}),
    ...(initialEvents
      ? {
          calendar: {
            events: initialEvents,
            loaded: true,
            nextCursor: initialEventsNextCursor,
          },
        }
      : {}),
    runnerConfigured,
    ...(workspaceConfig.runner.max_concurrency !== undefined
      ? { globalMaxConcurrency: workspaceConfig.runner.max_concurrency }
      : {}),
    ...(ctx.updateNotice ? { updateNotice: ctx.updateNotice } : {}),
  })

  if (jsonRequested) {
    if (initialView === 'docs') {
      const payload = buildTuiDocsSnapshotJson({
        serverUrl: state.serverUrl,
        credentialKind: cred.kind,
        projectId,
        projectSource,
        pages: initialPages ?? [],
        ...(initialDocument ? { document: initialDocument } : {}),
      })
      return {
        exitCode: 0,
        stdout: `${JSON.stringify(payload, null, 2)}\n`,
        stderr: '',
      }
    }
    if (initialView === 'calendar') {
      const payload = buildTuiCalendarSnapshotJson({
        serverUrl: state.serverUrl,
        credentialKind: cred.kind,
        projectId,
        projectSource,
        boardId,
        snapshot,
        events: initialEvents ?? [],
      })
      return {
        exitCode: 0,
        stdout: `${JSON.stringify(payload, null, 2)}\n`,
        stderr: '',
      }
    }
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

    const isStdoutTty = Boolean((ctx.stdout as TtyWritable | undefined)?.isTTY)
    const external = hasFlag(args, '--external')
    const openedLines: string[] = []
    const fallbackLines: string[] = []

    for (const item of humanGated) {
      const openResult = await openWebUrl(item.deepLink, {
        env: ctx.env,
        platform: ctx.platform,
        environment,
        isTty: isStdoutTty,
        label: item.task.title,
        external,
        ...(ctx.runOpenerCommand ? { runCommand: ctx.runOpenerCommand } : {}),
        ...(ctx.openBrowser ? { openSystemBrowser: ctx.openBrowser } : {}),
      })

      if (openResult.opened) {
        openedLines.push(`Opened ${item.task.key}: ${openResult.url}`)
      } else {
        const assignee = item.task.assignee_handle ? `@${item.task.assignee_handle}` : 'Any human'
        fallbackLines.push(
          `  ! ${item.task.key} [${assignee}] ${formatTerminalLinkLine(openResult.url, item.task.title)}`,
        )
      }
    }

    const lines: string[] = [...openedLines]
    if (fallbackLines.length > 0) {
      lines.push(`Human-Gated Tasks (${String(fallbackLines.length)}):`)
      lines.push(...fallbackLines)
    }
    return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
  }

  if (runOnce) {
    const targetOut = ctx.stdout as TtyWritable | undefined
    const isStdoutTty = Boolean(targetOut?.isTTY)
    const { width } = isStdoutTty && targetOut ? readViewportSize(targetOut) : { width: 90 }
    return {
      exitCode: 0,
      stdout: renderCockpit(state, {
        width,
        color: detectColorDepth({ env: ctx.env, isTTY: isStdoutTty }),
        theme: resolvedTheme,
        hyperlink: isStdoutTty && environment.isHeadless,
      }),
      stderr: '',
    }
  }

  await runInteractiveTuiSession({
    initialState: state,
    client,
    endpoint,
    token: cred.access_token,
    projectId,
    boardId,
    ...(scopedBoardIds ? { scopedBoardIds } : {}),
    ...(activeBoardsMeta ? { watchedBoardMeta: activeBoardsMeta } : {}),
    cwd: ctx.cwd,
    isGitRepo,
    configDir: ctx.configDir,
    cacheDir: ctx.cacheDir,
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
    ...(worktreeBootstrap ? { worktreeBootstrap } : {}),
    env: ctx.env,
    platform: ctx.platform,
    environment,
    emitOscStatus,
    ...(themePreference !== undefined ? { theme: themePreference } : {}),
    input,
    output,
    autoStartRunner,
    ...(openRunnerSetupOnStart ? { openRunnerSetup: true } : {}),
    ...(openRunnerSetupFromRunWithoutEnabled
      ? { openRunnerSetupNotice: NO_ENABLED_BOARDS_NOTICE }
      : {}),
    ...(ctx.openBrowser ? { openBrowser: ctx.openBrowser } : {}),
    ...(ctx.runOpenerCommand ? { runOpenerCommand: ctx.runOpenerCommand } : {}),
    ...(ctx.worktreeProvider ? { worktreeProvider: ctx.worktreeProvider } : {}),
    ...(ctx.spawner ? { spawner: ctx.spawner } : {}),
    ...(ctx.isBinaryInstalled ? { isBinaryInstalled: ctx.isBinaryInstalled } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.updateChannel ? { updateChannel: ctx.updateChannel } : {}),
    ...(ctx.autoUpdateAllowed !== undefined ? { autoUpdateAllowed: ctx.autoUpdateAllowed } : {}),
    ...(ctx.currentVersion ? { currentVersion: ctx.currentVersion } : {}),
  })

  return { exitCode: 0, stdout: '', stderr: '' }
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

function formatUpdateJsonResult(payload: UpdateCommandJson, exitCode: number): CliResult {
  const validated = UpdateCommandJsonSchema.parse(payload)
  return {
    exitCode,
    stdout: `${JSON.stringify(validated, null, 2)}\n`,
    stderr: '',
  }
}

function formatSkillsUpdateJsonResult(
  payload: SkillsUpdateCommandJson,
  exitCode: number,
): CliResult {
  const validated = SkillsUpdateCommandJsonSchema.parse(payload)
  return {
    exitCode,
    stdout: `${JSON.stringify(validated, null, 2)}\n`,
    stderr: '',
  }
}

function formatSkillsUpdateTextResult(
  report: SkillsUpdateCommandJson,
  exitCode: number,
): CliResult {
  const scopeLabel = report.scope === 'global' ? 'global' : 'project'
  const localShort = shortCommitSha(report.installed_commit)
  const upstreamShort = shortCommitSha(report.upstream_commit)

  if (report.action === 'not_installed') {
    const lines = [
      `No Supersonic skills installed in ${scopeLabel} scope.`,
      ...(report.hint ? [report.hint] : []),
    ]
    return { exitCode, stdout: `${lines.join('\n')}\n`, stderr: '' }
  }

  if (report.action === 'up_to_date') {
    const commitSuffix = report.installed_commit ? ` (${localShort})` : ''
    return {
      exitCode,
      stdout: `Supersonic ${scopeLabel} skills are already up to date${commitSuffix}.\n`,
      stderr: '',
    }
  }

  if (report.action === 'check_only') {
    const lines = [
      `Supersonic ${scopeLabel} skills update available: ${localShort} → ${upstreamShort} (${report.skills.join(', ')}).`,
      ...(report.hint ? [report.hint] : []),
    ]
    return { exitCode, stdout: `${lines.join('\n')}\n`, stderr: '' }
  }

  if (report.action === 'dry_run') {
    const lines = [
      `Dry run (${scopeLabel} skills: ${report.skills.join(', ')}):`,
      report.command
        ? `  Would run: ${report.command.join(' ')}`
        : `  No skills/bunx/npx binary found on PATH. Fallback: ${report.fallback_command}`,
    ]
    if (report.update_available && report.installed_commit && report.upstream_commit) {
      lines.push(`  Pending update: ${localShort} → ${upstreamShort}`)
    }
    return { exitCode, stdout: `${lines.join('\n')}\n`, stderr: '' }
  }

  if (report.action === 'updated') {
    const commitSuffix = report.installed_commit ? ` (${localShort})` : ''
    return {
      exitCode,
      stdout: `Updated Supersonic ${scopeLabel} skills${commitSuffix}: ${report.skills.join(', ')}.\n`,
      stderr: '',
    }
  }

  if (report.action === 'manual_required') {
    const lines = [report.hint ?? `Run manually: ${report.fallback_command}`]
    return { exitCode, stdout: '', stderr: `${lines.join('\n')}\n` }
  }

  const errLines = [
    `Failed to update Supersonic ${scopeLabel} skills${report.error ? `: ${report.error}` : '.'}`,
    `Run manually: ${report.fallback_command}`,
  ]
  return { exitCode, stdout: '', stderr: `${errLines.join('\n')}\n` }
}

function formatGlobalSkillsLine(summary: GlobalSkillsRefreshSummary): string | null {
  if (!summary.installed) {
    return null
  }
  if (summary.action === 'updated') {
    const suffix = summary.installed_commit ? ` (${shortCommitSha(summary.installed_commit)})` : ''
    return `Updated global Supersonic skills${suffix}: ${summary.skills.join(', ')}.`
  }
  if (summary.action === 'check_only' && summary.update_available) {
    return `Global Supersonic skills update available: ${shortCommitSha(summary.installed_commit)} → ${shortCommitSha(summary.upstream_commit)} — run "supersonic update --skills --global".`
  }
  if (summary.action === 'manual_required' && summary.fallback_command) {
    return `Global Supersonic skills could not be refreshed automatically; run manually: ${summary.fallback_command}`
  }
  if (summary.action === 'failed' && summary.fallback_command) {
    return `Global Supersonic skills refresh failed${summary.error ? ` (${summary.error})` : ''}; run manually: ${summary.fallback_command}`
  }
  return null
}

async function maybeHandleGlobalSkillsAlongsideUpdate(opts: {
  cwd: string
  cacheDir: string
  env: NodeJS.ProcessEnv
  homeDir?: string
  checkOnly: boolean
  nowMs: number
  isBinaryInstalled?: SkillsBinaryChecker
  updater: CliUpdaterOverrides
}): Promise<GlobalSkillsRefreshSummary | undefined> {
  const installed = detectInstalledSkills({
    cwd: opts.cwd,
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
  })
  if (!installed.global.installed) {
    return undefined
  }

  // Respect SUPERSONIC_NO_AUTO_UPDATE (and CI) when auto-refreshing global skills during plain `supersonic update`
  if (!opts.checkOnly && isAutoUpdateDisabledByEnv(opts.env)) {
    return undefined
  }

  const binaryChecker = opts.updater.isSkillsBinaryInstalled ?? opts.isBinaryInstalled
  const outcome = await executeSkillsUpdate({
    scope: 'global',
    cwd: opts.cwd,
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    checkOnly: opts.checkOnly,
    ...(opts.updater.fetchImpl ? { fetchImpl: opts.updater.fetchImpl } : {}),
    ...(opts.updater.checkTimeoutMs !== undefined
      ? { timeoutMs: opts.updater.checkTimeoutMs }
      : {}),
    ...(opts.updater.skillsUpstreamCommitUrl
      ? { upstreamCommitUrl: opts.updater.skillsUpstreamCommitUrl }
      : {}),
    ...(binaryChecker ? { isBinaryInstalled: binaryChecker } : {}),
    ...(opts.updater.runSkillsCommand ? { runCommand: opts.updater.runSkillsCommand } : {}),
  })

  if (outcome.report.upstream_commit) {
    const existing = loadUpdateState(opts.cacheDir)
    const nextState = {
      ...existing,
      skills_last_checked_at: new Date(opts.nowMs).toISOString(),
      skills_latest_commit: outcome.report.upstream_commit,
    }
    delete nextState.skills_last_error
    try {
      saveUpdateState(nextState, opts.cacheDir, opts.updater.pid)
    } catch {
      // Best-effort cache write
    }
  }

  return {
    installed: outcome.report.installed,
    action: outcome.report.action,
    updated: outcome.report.updated,
    update_available: outcome.report.update_available,
    skills: outcome.report.skills,
    installed_commit: outcome.report.installed_commit,
    upstream_commit: outcome.report.upstream_commit,
    fallback_command: outcome.report.fallback_command,
    ...(outcome.report.hint !== undefined ? { hint: outcome.report.hint } : {}),
    ...(outcome.report.error !== undefined ? { error: outcome.report.error } : {}),
  }
}

async function runUpdateCommand(
  args: readonly string[],
  opts: {
    cwd: string
    cacheDir: string
    env: NodeJS.ProcessEnv
    platform: NodeJS.Platform
    homeDir?: string
    isBinaryInstalled?: SkillsBinaryChecker
    updater?: CliUpdaterOverrides
  },
): Promise<CliResult> {
  if (hasFlag(args, '-h') || hasFlag(args, '--help')) {
    return { exitCode: 0, stdout: UPDATE_HELP_TEXT, stderr: '' }
  }

  const jsonOutput = hasFlag(args, '--json')
  const allowedFlags = new Set([
    '--skills',
    '--project',
    '-p',
    '--global',
    '-g',
    '--check',
    '--dry-run',
    '--json',
    '--background',
  ])

  for (const arg of args) {
    if (!allowedFlags.has(arg)) {
      const msg = `Unknown option for update: ${arg}`
      return jsonOutput
        ? formatCliJsonErrorPayload('unknown_option', msg)
        : { exitCode: 1, stdout: '', stderr: `${msg}\n${UPDATE_HELP_TEXT}` }
    }
  }

  const skillsMode = hasFlag(args, '--skills')
  const projectScopeFlag = hasFlag(args, '--project') || hasFlag(args, '-p')
  const globalScopeFlag = hasFlag(args, '--global') || hasFlag(args, '-g')
  const dryRun = hasFlag(args, '--dry-run')
  const checkOnly = hasFlag(args, '--check')
  const isBackground = hasFlag(args, '--background')

  if (projectScopeFlag && globalScopeFlag) {
    const msg =
      'Cannot combine --project and --global. Choose one scope or omit both to auto-detect.'
    return jsonOutput
      ? formatCliJsonErrorPayload('invalid_option', msg)
      : { exitCode: 1, stdout: '', stderr: `${msg}\n${UPDATE_HELP_TEXT}` }
  }

  if (!skillsMode && (projectScopeFlag || globalScopeFlag || dryRun)) {
    const offending = dryRun ? '--dry-run' : projectScopeFlag ? '--project' : '--global'
    const msg = `Option ${offending} requires --skills.`
    return jsonOutput
      ? formatCliJsonErrorPayload('invalid_option', msg)
      : { exitCode: 1, stdout: '', stderr: `${msg}\n${UPDATE_HELP_TEXT}` }
  }

  const updater = opts.updater ?? {}
  const currentVersion = updater.currentVersion ?? SUPERSONIC_VERSION
  const nowMs = updater.now ? updater.now() : Date.now()

  if (isBackground) {
    try {
      await runBackgroundUpdateWorker({
        cacheDir: opts.cacheDir,
        cwd: opts.cwd,
        ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
        env: opts.env,
        platform: opts.platform,
        ...(updater.arch !== undefined ? { arch: updater.arch } : {}),
        currentVersion,
        ...(updater.execPath !== undefined ? { execPath: updater.execPath } : {}),
        ...('argv1' in updater ? { argv1: updater.argv1 } : {}),
        ...(updater.isBunCompiled !== undefined ? { isBunCompiled: updater.isBunCompiled } : {}),
        nowMs,
        ...(updater.pid !== undefined ? { pid: updater.pid } : {}),
        ...(updater.isPidAlive ? { isPidAlive: updater.isPidAlive } : {}),
        ...(updater.fetchImpl ? { fetchImpl: updater.fetchImpl } : {}),
        ...(updater.githubLatestUrl ? { githubLatestUrl: updater.githubLatestUrl } : {}),
        ...(updater.downloadBaseUrl ? { downloadBaseUrl: updater.downloadBaseUrl } : {}),
        ...(updater.skillsUpstreamCommitUrl
          ? { skillsUpstreamCommitUrl: updater.skillsUpstreamCommitUrl }
          : {}),
        ...(updater.checkTimeoutMs !== undefined ? { checkTimeoutMs: updater.checkTimeoutMs } : {}),
        ...(updater.downloadTimeoutMs !== undefined
          ? { downloadTimeoutMs: updater.downloadTimeoutMs }
          : {}),
      })
    } catch {
      // Fail-open background worker: never emit output or crash
    }
    return { exitCode: 0, stdout: '', stderr: '' }
  }

  if (skillsMode) {
    const installed = detectInstalledSkills({
      cwd: opts.cwd,
      ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    })
    const scope: SkillScope = projectScopeFlag
      ? 'project'
      : globalScopeFlag
        ? 'global'
        : installed.project.installed
          ? 'project'
          : installed.global.installed
            ? 'global'
            : 'project'

    const binaryChecker = updater.isSkillsBinaryInstalled ?? opts.isBinaryInstalled
    const outcome = await executeSkillsUpdate({
      scope,
      cwd: opts.cwd,
      ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
      checkOnly,
      dryRun,
      ...(updater.fetchImpl ? { fetchImpl: updater.fetchImpl } : {}),
      ...(updater.checkTimeoutMs !== undefined ? { timeoutMs: updater.checkTimeoutMs } : {}),
      ...(updater.skillsUpstreamCommitUrl
        ? { upstreamCommitUrl: updater.skillsUpstreamCommitUrl }
        : {}),
      ...(binaryChecker ? { isBinaryInstalled: binaryChecker } : {}),
      ...(updater.runSkillsCommand ? { runCommand: updater.runSkillsCommand } : {}),
    })

    if (outcome.report.upstream_commit) {
      const existing = loadUpdateState(opts.cacheDir)
      const nextState = {
        ...existing,
        skills_last_checked_at: new Date(nowMs).toISOString(),
        skills_latest_commit: outcome.report.upstream_commit,
      }
      delete nextState.skills_last_error
      try {
        saveUpdateState(nextState, opts.cacheDir, updater.pid)
      } catch {
        // Best-effort cache write
      }
    }

    return jsonOutput
      ? formatSkillsUpdateJsonResult(outcome.report, outcome.exitCode)
      : formatSkillsUpdateTextResult(outcome.report, outcome.exitCode)
  }

  const channelInfo = detectInstallChannel({
    ...(updater.execPath !== undefined ? { execPath: updater.execPath } : {}),
    ...('argv1' in updater ? { argv1: updater.argv1 } : {}),
    env: opts.env,
    ...(updater.isBunCompiled !== undefined ? { isBunCompiled: updater.isBunCompiled } : {}),
  })

  const installedPlugins = detectInstalledPlugins({
    env: opts.env,
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
  })

  let latestVersion: string | null = null
  let latestTag: string | null = null

  try {
    const discovered = await discoverLatestVersion({
      channel: channelInfo.channel,
      env: opts.env,
      ...(updater.fetchImpl ? { fetchImpl: updater.fetchImpl } : {}),
      ...(updater.checkTimeoutMs !== undefined ? { timeoutMs: updater.checkTimeoutMs } : {}),
      ...(updater.githubLatestUrl ? { githubLatestUrl: updater.githubLatestUrl } : {}),
    })
    latestVersion = discovered.version
    latestTag = discovered.tag

    const existingState = loadUpdateState(opts.cacheDir)
    const nextState = {
      ...existingState,
      last_checked_at: new Date(nowMs).toISOString(),
      latest_version: discovered.version,
      channel: channelInfo.channel,
    }
    delete nextState.last_error
    try {
      saveUpdateState(nextState, opts.cacheDir, updater.pid)
    } catch {
      // Best-effort state cache write
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (jsonOutput) {
      return formatUpdateJsonResult(
        {
          current_version: currentVersion,
          latest_version: null,
          update_available: false,
          channel: channelInfo.channel,
          package_manager: channelInfo.packageManager,
          action: 'failed',
          updated: false,
          installed_plugins: installedPlugins,
          error: msg,
        },
        1,
      )
    }
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Failed to check for updates: ${msg}\n`,
    }
  }

  const updateAvailable = isNewerVersion(latestVersion, currentVersion)
  const devHint =
    channelInfo.channel === 'ephemeral'
      ? `Running from an ephemeral npx/bunx cache. Install globally with "npm install -g ${NPM_PACKAGE_NAME}@latest" or run "npx ${NPM_PACKAGE_NAME}@latest".`
      : 'Running from a local development checkout. Pull latest changes ("git pull") and rebuild ("bun run build:cli").'

  const runGlobalSkillsStep = async (): Promise<GlobalSkillsRefreshSummary | undefined> =>
    await maybeHandleGlobalSkillsAlongsideUpdate({
      cwd: opts.cwd,
      cacheDir: opts.cacheDir,
      env: opts.env,
      ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
      checkOnly,
      nowMs,
      ...(opts.isBinaryInstalled ? { isBinaryInstalled: opts.isBinaryInstalled } : {}),
      updater,
    })

  if (checkOnly) {
    const globalSkills = await runGlobalSkillsStep()
    if (jsonOutput) {
      return formatUpdateJsonResult(
        {
          current_version: currentVersion,
          latest_version: latestVersion,
          update_available: updateAvailable,
          channel: channelInfo.channel,
          package_manager: channelInfo.packageManager,
          action: updateAvailable ? 'check_only' : 'up_to_date',
          updated: false,
          installed_plugins: installedPlugins,
          ...(globalSkills ? { global_skills: globalSkills } : {}),
          ...(channelInfo.channel === 'dev' || channelInfo.channel === 'ephemeral'
            ? { hint: devHint }
            : {}),
        },
        0,
      )
    }

    const globalLine = globalSkills ? formatGlobalSkillsLine(globalSkills) : null
    if (!updateAvailable) {
      const lines = [
        `supersonic v${currentVersion} is already up to date (channel: ${channelInfo.channel}).`,
        ...(globalLine ? [globalLine] : []),
      ]
      return {
        exitCode: 0,
        stdout: `${lines.join('\n')}\n`,
        stderr: '',
      }
    }

    const lines = [
      `Update available: v${currentVersion} → v${latestVersion} (channel: ${channelInfo.channel}).`,
      channelInfo.channel === 'dev' || channelInfo.channel === 'ephemeral'
        ? devHint
        : 'Run "supersonic update" to upgrade.',
      ...(globalLine ? [globalLine] : []),
    ]
    return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
  }

  if (channelInfo.channel === 'dev' || channelInfo.channel === 'ephemeral') {
    const globalSkills = await runGlobalSkillsStep()
    if (jsonOutput) {
      return formatUpdateJsonResult(
        {
          current_version: currentVersion,
          latest_version: latestVersion,
          update_available: updateAvailable,
          channel: channelInfo.channel,
          package_manager: null,
          action: 'dev_skipped',
          updated: false,
          installed_plugins: installedPlugins,
          ...(globalSkills ? { global_skills: globalSkills } : {}),
          hint: devHint,
        },
        0,
      )
    }
    const statusLine = updateAvailable
      ? `Latest version: v${latestVersion} (current: v${currentVersion}).`
      : `supersonic v${currentVersion} is up to date.`
    const globalLine = globalSkills ? formatGlobalSkillsLine(globalSkills) : null
    const lines = [statusLine, devHint, ...(globalLine ? [globalLine] : [])]
    return {
      exitCode: 0,
      stdout: `${lines.join('\n')}\n`,
      stderr: '',
    }
  }

  if (!updateAvailable) {
    const globalSkills = await runGlobalSkillsStep()
    if (jsonOutput) {
      return formatUpdateJsonResult(
        {
          current_version: currentVersion,
          latest_version: latestVersion,
          update_available: false,
          channel: channelInfo.channel,
          package_manager: channelInfo.packageManager,
          action: 'up_to_date',
          updated: false,
          installed_plugins: installedPlugins,
          ...(globalSkills ? { global_skills: globalSkills } : {}),
        },
        0,
      )
    }
    const globalLine = globalSkills ? formatGlobalSkillsLine(globalSkills) : null
    const lines = [
      `supersonic v${currentVersion} is already up to date.`,
      ...(globalLine ? [globalLine] : []),
    ]
    return {
      exitCode: 0,
      stdout: `${lines.join('\n')}\n`,
      stderr: '',
    }
  }

  const pluginReminder = formatPluginRefreshReminder(installedPlugins)

  if (channelInfo.channel === 'standalone') {
    const binaryPath = channelInfo.binaryPath
    if (!binaryPath || !latestTag) {
      const msg = 'Could not determine standalone binary path for self-update.'
      if (jsonOutput) {
        return formatUpdateJsonResult(
          {
            current_version: currentVersion,
            latest_version: latestVersion,
            update_available: true,
            channel: channelInfo.channel,
            package_manager: null,
            action: 'failed',
            updated: false,
            installed_plugins: installedPlugins,
            error: msg,
          },
          1,
        )
      }
      return { exitCode: 1, stdout: '', stderr: `Error: ${msg}\n` }
    }

    const lock = acquireUpdateLock(opts.cacheDir, {
      nowMs,
      ...(updater.pid !== undefined ? { pid: updater.pid } : {}),
      ...(updater.isPidAlive ? { isPidAlive: updater.isPidAlive } : {}),
    })
    if (!lock) {
      const msg = 'Another supersonic update is already in progress. Try again in a moment.'
      if (jsonOutput) {
        return formatUpdateJsonResult(
          {
            current_version: currentVersion,
            latest_version: latestVersion,
            update_available: true,
            channel: channelInfo.channel,
            package_manager: null,
            action: 'failed',
            updated: false,
            installed_plugins: installedPlugins,
            error: msg,
          },
          1,
        )
      }
      return { exitCode: 1, stdout: '', stderr: `${msg}\n` }
    }

    try {
      const swap = await selfUpdateStandaloneBinary({
        binaryPath,
        tag: latestTag,
        platform: opts.platform,
        ...(updater.arch !== undefined ? { arch: updater.arch } : {}),
        ...(updater.pid !== undefined ? { pid: updater.pid } : {}),
        nowMs,
        ...(updater.isPidAlive ? { isPidAlive: updater.isPidAlive } : {}),
        ...(updater.fetchImpl ? { fetchImpl: updater.fetchImpl } : {}),
        ...(updater.downloadBaseUrl ? { downloadBaseUrl: updater.downloadBaseUrl } : {}),
        ...(updater.downloadTimeoutMs !== undefined
          ? { timeoutMs: updater.downloadTimeoutMs }
          : {}),
      })

      if (swap.status === 'updated') {
        try {
          const existingState = loadUpdateState(opts.cacheDir)
          saveUpdateState(
            {
              ...existingState,
              last_checked_at: new Date(nowMs).toISOString(),
              latest_version: latestVersion,
              staged_version: latestVersion,
              channel: 'standalone',
            },
            opts.cacheDir,
            updater.pid,
          )
        } catch {
          // Best-effort cache write
        }

        const globalSkills = await runGlobalSkillsStep()
        if (jsonOutput) {
          return formatUpdateJsonResult(
            {
              current_version: currentVersion,
              latest_version: latestVersion,
              update_available: true,
              channel: 'standalone',
              package_manager: null,
              action: 'updated',
              updated: true,
              installed_plugins: installedPlugins,
              ...(globalSkills ? { global_skills: globalSkills } : {}),
              ...(pluginReminder ? { hint: pluginReminder } : {}),
            },
            0,
          )
        }

        const lines = [
          `Updated supersonic: v${currentVersion} → v${latestVersion} (${swap.binaryPath})`,
        ]
        if (pluginReminder) {
          lines.push(pluginReminder)
        }
        const globalLine = globalSkills ? formatGlobalSkillsLine(globalSkills) : null
        if (globalLine) {
          lines.push(globalLine)
        }
        return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
      }

      // Unwritable or unsupported_platform
      if (jsonOutput) {
        return formatUpdateJsonResult(
          {
            current_version: currentVersion,
            latest_version: latestVersion,
            update_available: true,
            channel: 'standalone',
            package_manager: null,
            action: 'manual_required',
            updated: false,
            installed_plugins: installedPlugins,
            hint: swap.hint,
          },
          1,
        )
      }
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${swap.hint}\n`,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (jsonOutput) {
        return formatUpdateJsonResult(
          {
            current_version: currentVersion,
            latest_version: latestVersion,
            update_available: true,
            channel: 'standalone',
            package_manager: null,
            action: 'failed',
            updated: false,
            installed_plugins: installedPlugins,
            error: msg,
          },
          1,
        )
      }
      return { exitCode: 1, stdout: '', stderr: `Update failed: ${msg}\n` }
    } finally {
      lock.release()
    }
  }

  // Package manager install (npm / bun / pnpm)
  const pm = channelInfo.packageManager ?? 'npm'
  const upgradeResult = await upgradeViaPackageManager(pm, updater.runPackageManagerCommand)

  if (upgradeResult.ok) {
    const globalSkills = await runGlobalSkillsStep()
    if (jsonOutput) {
      return formatUpdateJsonResult(
        {
          current_version: currentVersion,
          latest_version: latestVersion,
          update_available: true,
          channel: channelInfo.channel,
          package_manager: pm,
          action: 'updated',
          updated: true,
          installed_plugins: installedPlugins,
          ...(globalSkills ? { global_skills: globalSkills } : {}),
          ...(pluginReminder ? { hint: pluginReminder } : {}),
        },
        0,
      )
    }

    const lines = [`Updated supersonic via ${pm}: v${currentVersion} → v${latestVersion}`]
    if (pluginReminder) {
      lines.push(pluginReminder)
    }
    const globalLine = globalSkills ? formatGlobalSkillsLine(globalSkills) : null
    if (globalLine) {
      lines.push(globalLine)
    }
    return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
  }

  const manualHint = `Run manually: ${upgradeResult.spec.displayCommand}`
  if (jsonOutput) {
    return formatUpdateJsonResult(
      {
        current_version: currentVersion,
        latest_version: latestVersion,
        update_available: true,
        channel: channelInfo.channel,
        package_manager: pm,
        action: 'manual_required',
        updated: false,
        installed_plugins: installedPlugins,
        hint: manualHint,
        ...(upgradeResult.stderr.trim() ? { error: upgradeResult.stderr.trim() } : {}),
      },
      1,
    )
  }

  const errLines = [
    `Automatic ${pm} upgrade failed (exit ${String(upgradeResult.exitCode)}).`,
    ...(upgradeResult.stderr.trim() ? [upgradeResult.stderr.trim()] : []),
    manualHint,
  ]
  return { exitCode: 1, stdout: '', stderr: `${errLines.join('\n')}\n` }
}
