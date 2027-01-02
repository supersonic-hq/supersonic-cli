import {
  CLI_OTA_BUSY_MESSAGE,
  SUPERSONIC_VERSION,
  enterCliAutoUpdate,
  formatCliUpdateNotice,
  formatSkillDriftNotice,
  isAutoUpdateDisabledByEnv,
  isCliOtaBusyError,
  resolveCacheDir,
  resolveConfigDir,
  type EnterCliAutoUpdateResult,
  type PassiveSkillDriftNotice,
} from '@supersonic/core'
import { AGENT_SETUP_HELP_TEXT, runAgentSetupCommand } from './agent-setup'
import { runLoginCommand, runMcpCommand, runOpenCommand, runStatusCommand } from './cli-account'
import {
  defaultOpenBrowser,
  formatCliError,
  formatCliJsonErrorPayload,
  hasFlag,
  splitLeadingOptions,
  type CliResult,
  type CliRuntimeContext,
} from './cli-shared'
import { runTuiCommand } from './cli-tui'
import { runUpdateCommand } from './cli-update'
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
  runWorkersCommand,
} from './crud-commands'
import { isInteractiveTty } from './runner-wizard'
import { SETUP_HELP_TEXT, isSetupTarget, runSetup, type SetupCommandRunner } from './setup'
import type { TtyWritable } from './tui-session'

export {
  hasFlag,
  parseFlagValue,
  parseRepeatableFlagValues,
  type CliResult,
  type CliRuntimeContext,
  type CliUpdaterOverrides,
} from './cli-shared'
export {
  TuiBoardSnapshotJsonSchema,
  TuiBoardTaskJsonSchema,
  TuiCalendarDeadlineJsonSchema,
  TuiCalendarEventJsonSchema,
  TuiCalendarSnapshotJsonSchema,
  TuiDocsDocumentJsonSchema,
  TuiDocsPageJsonSchema,
  TuiDocsSnapshotJsonSchema,
  buildTuiBoardSnapshotJson,
  buildTuiCalendarSnapshotJson,
  buildTuiDocsSnapshotJson,
  type TuiBoardSnapshotJson,
  type TuiBoardTaskJson,
  type TuiCalendarSnapshotJson,
  type TuiDocsSnapshotJson,
} from './cli-tui-snapshots'

const HELP_TEXT = `supersonic ${SUPERSONIC_VERSION}

Usage:
  supersonic [command] [options]

Commands:
  tui          Open the unified Supersonic TUI app (default in interactive TTY; --run, --configure-runner, --once, --json, --open-human-gates)
  projects     List, create, rename, and inspect project context (list|create|rename|context [--json] [--readonly])
  members      List active project members (list [--json] [--readonly])
  boards       List, open, create, rename, and update board workflows (list|open|create|rename|update-workflow [--json] [--readonly])
  tasks        Task CRUD, dependencies, reordering, catch-up, and lease lifecycle (list|read|catch-up|create|update|depend|undepend|reorder|claim|renew|checkpoint|handoff|archive [--json] [--readonly])
  docs         Document & page CRUD (list|read|create|patch|update [--json] [--readonly])
  search       Search tasks, events, and documents (<query> [--kind all|document|task] [--json] [--readonly])
  backlinks    Find items linking to a task, document, or event (<task|document|event> <id> [--json] [--readonly])
  events       Calendar events CRUD (list|create|update|delete [--json] [--readonly])
  recurring    Recurring task schedules CRUD (list|create|update|delete [--json] [--readonly])
  attachments  Read, download, and upload project attachments (read|upload [--json] [--readonly])
  workers      Register, stop, and list standing board role listeners (heartbeat|stop|list [--json] [--readonly])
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

export function extractCliCommandForAutoUpdate(
  argv: readonly string[],
  interactive: boolean,
): { command: string | undefined; args: readonly string[] } {
  const [rawCommand, ...rawRest] = argv
  if (!rawCommand) {
    return interactive ? { command: 'tui', args: [] } : { command: undefined, args: [] }
  }
  if (
    rawCommand === '-h' ||
    rawCommand === '--help' ||
    rawCommand === '-v' ||
    rawCommand === '--version'
  ) {
    return { command: rawCommand, args: rawRest }
  }
  if (rawCommand.startsWith('-')) {
    const parsed = splitLeadingOptions(argv)
    if (!parsed.ok) {
      return { command: undefined, args: argv }
    }
    return { command: parsed.command, args: parsed.rest }
  }
  return { command: rawCommand, args: rawRest }
}

export async function runCli(
  argv: readonly string[],
  ctx: CliRuntimeContext = {},
): Promise<CliResult> {
  const cwd = ctx.cwd ?? process.cwd()
  const env = ctx.env ?? process.env
  const platform = ctx.platform ?? process.platform
  const configDir = ctx.configDir ?? resolveConfigDir(env)
  const cacheDir = ctx.cacheDir ?? resolveCacheDir(env)
  const input = ctx.stdin ?? process.stdin
  const output = ctx.stdout ?? process.stdout
  const isStdoutTty = Boolean((ctx.stdout as TtyWritable | undefined)?.isTTY)
  const interactive = isInteractiveTty(input, output)
  const currentVersion = ctx.updater?.currentVersion ?? SUPERSONIC_VERSION

  // Always enter cli-ota autoUpdate() before argument dispatch/output so every
  // running process registers an active session and handles CLI_OTA_WORKER / CLI_OTA_VERIFY.
  const preParsed = extractCliCommandForAutoUpdate(argv, interactive)
  let autoUpdate: EnterCliAutoUpdateResult
  try {
    autoUpdate = await enterCliAutoUpdate({
      command: preParsed.command,
      args: preParsed.args,
      cacheDir,
      cwd,
      ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
      env,
      platform,
      ...(ctx.updater?.arch !== undefined ? { arch: ctx.updater.arch } : {}),
      isStdoutTty,
      currentVersion,
      ...(ctx.updater?.execPath !== undefined ? { execPath: ctx.updater.execPath } : {}),
      ...(ctx.updater && 'argv1' in ctx.updater ? { argv1: ctx.updater.argv1 } : {}),
      ...(ctx.updater?.isBunCompiled !== undefined
        ? { isBunCompiled: ctx.updater.isBunCompiled }
        : {}),
      ...(ctx.updater?.intervalMs !== undefined ? { intervalMs: ctx.updater.intervalMs } : {}),
      ...(ctx.updater && 'publicKey' in ctx.updater ? { publicKey: ctx.updater.publicKey } : {}),
      ...(ctx.updater?.verifyArgs !== undefined && ctx.updater.verifyArgs !== false
        ? { verifyArgs: ctx.updater.verifyArgs }
        : {}),
      ...(ctx.updater?.fetchImpl ? { fetchImpl: ctx.updater.fetchImpl } : {}),
      ...(ctx.updater?.autoUpdateImpl ? { autoUpdateImpl: ctx.updater.autoUpdateImpl } : {}),
    })
  } catch (err) {
    if (isCliOtaBusyError(err)) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${CLI_OTA_BUSY_MESSAGE}\n`,
      }
    }
    throw err
  }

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
    if (!interactive) {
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

  const loginOpenBrowser = ctx.openBrowser ?? defaultOpenBrowser

  try {
    if (command === 'mcp') {
      return await runMcpCommand(rest, {
        cwd,
        configDir,
        env,
        input,
        output,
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
        otaStatePath: autoUpdate.statePath,
        updateChannel: autoUpdate.channelInfo.channel,
        updateBinaryPath: autoUpdate.channelInfo.binaryPath,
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

    if (command === 'workers') {
      return await runWorkersCommand(rest, {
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
