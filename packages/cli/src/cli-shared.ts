import { execFile } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import {
  McpToolError,
  RestApiError,
  type AgentSpawner,
  type CliAutoUpdateImpl,
  type FetchLike,
  type PackageManagerCommandRunner,
  type SkillsBinaryChecker,
  type SkillsCommandRunner,
  type SupersonicProjectConfig,
  type WebOpenerCommandRunner,
  type WorktreeProvider,
} from '@supersonic/core'
import type { ProjectResolutionClient } from './project-resolution'
import { PromptCancelledError } from './prompt-ui'
import type { BinaryInstalledChecker } from './runner-wizard'
import type { SetupCommandRunner } from './setup'

export interface CliResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface TuiReloadSpawnSpec {
  command: string
  args: readonly string[]
  cwd: string
  env: NodeJS.ProcessEnv
}

export type TuiRelaunchFn = (spec: TuiReloadSpawnSpec) => Promise<number>

export interface CliUpdaterOverrides {
  currentVersion?: string
  execPath?: string
  argv1?: string | undefined
  isBunCompiled?: boolean
  arch?: string
  fetchImpl?: FetchLike
  autoUpdateImpl?: CliAutoUpdateImpl
  publicKey?: string | undefined
  verifyArgs?: readonly string[] | false
  intervalMs?: number
  reloadRetryDelaysMs?: readonly number[]
  runPackageManagerCommand?: PackageManagerCommandRunner
  runSkillsCommand?: SkillsCommandRunner
  isSkillsBinaryInstalled?: SkillsBinaryChecker
  now?: () => number
  isPidAlive?: (pid: number) => boolean
  pid?: number
  checkTimeoutMs?: number
  downloadTimeoutMs?: number
  skillsUpstreamCommitUrl?: string
  updatePollMs?: number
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
  relaunchProcess?: TuiRelaunchFn
  updater?: CliUpdaterOverrides
}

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

export function defaultOpenBrowser(url: string): void {
  const cmd =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
  const cmdArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  execFile(cmd, cmdArgs, () => {})
}

export function readStreamText(stream: Readable): Promise<string> {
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

export const TOP_LEVEL_COMMANDS = new Set([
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
  'workers',
  'agent',
  'login',
  'open',
  'web',
  'setup',
  'mcp',
  'status',
  'update',
])

export const GLOBAL_VALUE_FLAGS = new Set(['--server', '--project', '--board'])
export const GLOBAL_BOOL_FLAGS = new Set(['--json', '--readonly'])
export const TUI_SHORTHAND_VALUE_FLAGS = new Set(['--view', '--doc', '--theme'])
export const TUI_SHORTHAND_BOOL_FLAGS = new Set([
  '--run',
  '--headless',
  '--configure-runner',
  '--once',
  '--open-human-gates',
  '--external',
  '--osc-7501',
])

export function formatCliJsonErrorPayload(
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

export function formatCliError(err: unknown, jsonMode: boolean): CliResult {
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

export function splitLeadingOptions(argv: readonly string[]):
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
