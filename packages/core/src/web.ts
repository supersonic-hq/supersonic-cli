import { spawn } from 'node:child_process'
import { basename } from 'node:path'
import { DEFAULT_SERVER_URL, resolveWebOpenerFromEnv, type WebOpenerConfig } from './config'
import {
  detectTerminalEnvironment,
  emitOsc52Clipboard,
  encodeOsc52Clipboard,
  formatOsc8Hyperlink,
  formatTerminalLinkLine,
  type TerminalEnvironment,
} from './terminal'

export type WebAppView = 'default' | 'projects' | 'documents' | 'calendar' | 'activity' | 'task'

export interface BuildWebAppUrlOptions {
  serverUrl?: string
  projectId?: string
  boardId?: string
  taskId?: string
  view?: WebAppView
}

export interface ResolvedCommandSpec {
  command: string
  args: string[]
}

export interface WebOpenerCommandResult {
  exitCode: number | null
  error?: string
}

export type WebOpenerCommandRunner = (
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv },
) => Promise<WebOpenerCommandResult>

export type OpenWebUrlMethod =
  | 'print_url'
  | 'web_opener'
  | 'orca'
  | 'rex'
  | 'system'
  | 'osc8_fallback'

export interface OpenWebUrlOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  environment?: TerminalEnvironment
  isTty?: boolean
  label?: string
  webOpener?: WebOpenerConfig
  external?: boolean
  printUrlOnly?: boolean
  runCommand?: WebOpenerCommandRunner
  openSystemBrowser?: (url: string) => void | Promise<void>
  /**
   * Optional terminal output stream for emitting OSC 52 clipboard writes when
   * falling back on remote/SSH/headless terminals.
   */
  oscOutput?: { write: (chunk: string) => unknown }
}

export interface OpenWebUrlResult {
  url: string
  method: OpenWebUrlMethod
  opened: boolean
  command?: string
  args?: readonly string[]
  output: string
  fallbackReason?: string
  copiedToClipboard?: boolean
  osc52?: string
}

const FORBIDDEN_CREDENTIAL_PARAMS = new Set([
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'api_key',
  'apikey',
  'key',
  'secret',
  'client_secret',
  'approval_secret',
  'authorization',
  'auth',
  'password',
  'passwd',
  'bearer',
])

const URL_PLACEHOLDER = '{url}'
const DEFAULT_OPENER_TIMEOUT_MS = 10_000

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return true
    }
  }
  return false
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function hasCredentialFragment(hash: string): boolean {
  if (!hash || hash === '#') {
    return false
  }
  const raw = hash.startsWith('#') ? hash.slice(1) : hash
  for (const part of raw.split('&')) {
    const eqIdx = part.indexOf('=')
    if (eqIdx <= 0) {
      continue
    }
    const key = safeDecodeURIComponent(part.slice(0, eqIdx)).trim().toLowerCase()
    if (FORBIDDEN_CREDENTIAL_PARAMS.has(key)) {
      return true
    }
  }
  return false
}

/**
 * Validates and canonicalizes an http(s) web URL, rejecting embedded userinfo,
 * control characters, and sensitive credential query/fragment parameters.
 */
export function validateSafeWebUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed || hasControlChars(trimmed)) {
    throw new Error('Invalid web URL: empty or contains control characters.')
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid web URL: "${trimmed}"`)
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported web URL scheme "${parsed.protocol}": only http: and https: are allowed.`,
    )
  }

  if (parsed.username || parsed.password) {
    throw new Error('Refusing to open web URL containing embedded credentials.')
  }

  for (const paramName of parsed.searchParams.keys()) {
    if (FORBIDDEN_CREDENTIAL_PARAMS.has(paramName.trim().toLowerCase())) {
      throw new Error(
        `Refusing to open web URL containing sensitive credential query parameter "${paramName}".`,
      )
    }
  }

  if (hasCredentialFragment(parsed.hash)) {
    throw new Error('Refusing to open web URL containing sensitive credential fragment parameter.')
  }

  return parsed.href
}

function normalizedWebBase(serverUrl?: string): string {
  const trimmed = serverUrl?.trim()
  const raw = trimmed || DEFAULT_SERVER_URL
  const safeBase = validateSafeWebUrl(raw)
  const parsed = new URL(safeBase)

  if (parsed.search || parsed.hash || safeBase.includes('?') || safeBase.includes('#')) {
    throw new Error(
      `Invalid server URL "${raw}": base server URL must not include a query string or fragment.`,
    )
  }

  const normalizedPathname = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${normalizedPathname}`
}

function requireNonEmptySegment(value: string, name: string): string {
  const trimmed = value.trim()
  if (!trimmed) {
    throw new Error(`Missing required ${name} for web URL.`)
  }
  return encodeURIComponent(trimmed)
}

/** Verified live route: apps/web/src/routes/projects.index.tsx (`/projects`) */
export function projectsWebUrl(serverUrl?: string): string {
  return validateSafeWebUrl(`${normalizedWebBase(serverUrl)}/projects`)
}

/** Verified live route: apps/web/src/routes/projects.$projectId.index.tsx (`/projects/$projectId`) */
export function projectWebUrl(serverUrl: string | undefined, projectId: string): string {
  return validateSafeWebUrl(
    `${normalizedWebBase(serverUrl)}/projects/${requireNonEmptySegment(projectId, 'projectId')}`,
  )
}

/** Verified live route: apps/web/src/routes/projects.$projectId.boards.$boardId.index.tsx (`/projects/$projectId/boards/$boardId`) */
export function boardWebUrl(
  serverUrl: string | undefined,
  projectId: string,
  boardId: string,
): string {
  return validateSafeWebUrl(
    `${normalizedWebBase(serverUrl)}/projects/${requireNonEmptySegment(projectId, 'projectId')}/boards/${requireNonEmptySegment(boardId, 'boardId')}`,
  )
}

/** Verified live route: apps/web/src/routes/projects.$projectId.tasks.$taskId.tsx (`/projects/$projectId/tasks/$taskId`) */
export function taskWebUrl(
  serverUrl: string | undefined,
  projectId: string,
  taskId: string,
): string {
  return validateSafeWebUrl(
    `${normalizedWebBase(serverUrl)}/projects/${requireNonEmptySegment(projectId, 'projectId')}/tasks/${requireNonEmptySegment(taskId, 'taskId')}`,
  )
}

/** Verified live route: apps/web/src/routes/projects.$projectId.documents.index.tsx (`/projects/$projectId/documents`) */
export function documentsWebUrl(serverUrl: string | undefined, projectId: string): string {
  return validateSafeWebUrl(
    `${normalizedWebBase(serverUrl)}/projects/${requireNonEmptySegment(projectId, 'projectId')}/documents`,
  )
}

/** Verified live route: `/projects/$projectId/documents/$documentId` */
export function documentWebUrl(
  serverUrl: string | undefined,
  projectId: string,
  documentId: string,
): string {
  return validateSafeWebUrl(
    `${normalizedWebBase(serverUrl)}/projects/${requireNonEmptySegment(projectId, 'projectId')}/documents/${requireNonEmptySegment(documentId, 'documentId')}`,
  )
}

/** Verified live route: apps/web/src/routes/projects.$projectId.calendar.index.tsx (`/projects/$projectId/calendar`) */
export function calendarWebUrl(serverUrl: string | undefined, projectId: string): string {
  return validateSafeWebUrl(
    `${normalizedWebBase(serverUrl)}/projects/${requireNonEmptySegment(projectId, 'projectId')}/calendar`,
  )
}

/** Verified live route: `/projects/$projectId/calendar/$eventId` */
export function calendarEventWebUrl(
  serverUrl: string | undefined,
  projectId: string,
  eventId: string,
): string {
  return validateSafeWebUrl(
    `${normalizedWebBase(serverUrl)}/projects/${requireNonEmptySegment(projectId, 'projectId')}/calendar/${requireNonEmptySegment(eventId, 'eventId')}`,
  )
}

/** Verified live route: apps/web/src/routes/projects.$projectId.activity.tsx (`/projects/$projectId/activity`) */
export function activityWebUrl(serverUrl: string | undefined, projectId: string): string {
  return validateSafeWebUrl(
    `${normalizedWebBase(serverUrl)}/projects/${requireNonEmptySegment(projectId, 'projectId')}/activity`,
  )
}

export function buildWebAppUrl(options: BuildWebAppUrlOptions = {}): string {
  const { serverUrl, projectId, boardId, taskId } = options
  const view: WebAppView = options.view ?? (taskId ? 'task' : 'default')

  if (view === 'projects') {
    return projectsWebUrl(serverUrl)
  }

  if (view === 'task') {
    if (!projectId) {
      throw new Error('Cannot build task URL without a resolved projectId.')
    }
    if (!taskId) {
      throw new Error('Cannot build task URL without a taskId.')
    }
    return taskWebUrl(serverUrl, projectId, taskId)
  }

  if (view === 'documents') {
    if (!projectId) {
      throw new Error('Cannot build documents URL without a resolved projectId.')
    }
    return documentsWebUrl(serverUrl, projectId)
  }

  if (view === 'calendar') {
    if (!projectId) {
      throw new Error('Cannot build calendar URL without a resolved projectId.')
    }
    return calendarWebUrl(serverUrl, projectId)
  }

  if (view === 'activity') {
    if (!projectId) {
      throw new Error('Cannot build activity URL without a resolved projectId.')
    }
    return activityWebUrl(serverUrl, projectId)
  }

  if (projectId && boardId) {
    return boardWebUrl(serverUrl, projectId, boardId)
  }
  if (projectId) {
    return projectWebUrl(serverUrl, projectId)
  }
  return projectsWebUrl(serverUrl)
}

/**
 * Detects an Orca terminal environment using verified upstream signals from
 * stablyai/orca v1.4.316 (`TERM_PROGRAM=Orca`, `ORCA_TAB_ID`, `ORCA_PANE_KEY`, `ORCA_WORKTREE_ID`).
 */
export function isOrcaTerminal(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env['TERM_PROGRAM']?.trim().toLowerCase() === 'orca') {
    return true
  }
  return Boolean(
    env['ORCA_TAB_ID']?.trim() || env['ORCA_PANE_KEY']?.trim() || env['ORCA_WORKTREE_ID']?.trim(),
  )
}

/**
 * Detects a Rex terminal environment using verified upstream signals from
 * rex 1.1.0-preview.1 (`TERM_PROGRAM=rex`, `TERM=xterm-rex`, `REX_BLOCK`,
 * `REX_SESSION`, `REX_CLIENT`, `REX_SERVER`, or `BROWSER=rex-open`).
 */
export function isRexTerminal(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env['TERM_PROGRAM']?.trim().toLowerCase() === 'rex') {
    return true
  }
  if (env['TERM']?.trim() === 'xterm-rex') {
    return true
  }
  if (
    env['REX_BLOCK']?.trim() ||
    env['REX_SESSION']?.trim() ||
    env['REX_CLIENT']?.trim() ||
    env['REX_SERVER']?.trim()
  ) {
    return true
  }
  const browser = env['BROWSER']?.trim()
  if (browser && basename(browser) === 'rex-open') {
    return true
  }
  return false
}

/**
 * Tokenizes a command template string into argv tokens without invoking a shell.
 * Supports single quotes, double quotes, and backslash escapes.
 */
export function parseCommandTemplate(template: string): string[] {
  const tokens: string[] = []
  let current = ''
  let inToken = false
  let quote: "'" | '"' | null = null

  for (let i = 0; i < template.length; i++) {
    const ch = template[i]!

    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        current += ch
      }
      inToken = true
      continue
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '\\' && i + 1 < template.length) {
        const next = template[i + 1]!
        if (next === '"' || next === '\\') {
          current += next
          i += 1
        } else {
          current += ch
        }
      } else {
        current += ch
      }
      inToken = true
      continue
    }

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (inToken) {
        tokens.push(current)
        current = ''
        inToken = false
      }
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      inToken = true
      continue
    }

    if (ch === '\\' && i + 1 < template.length) {
      current += template[i + 1]!
      i += 1
      inToken = true
      continue
    }

    current += ch
    inToken = true
  }

  if (quote !== null) {
    throw new Error('Unterminated quote in web_opener command template.')
  }

  if (inToken) {
    tokens.push(current)
  }

  return tokens
}

export function resolveWebOpenerCommand(
  webOpener: WebOpenerConfig,
  url: string,
): ResolvedCommandSpec {
  const safeUrl = validateSafeWebUrl(url)

  let command: string
  let rawArgs: string[]

  if (typeof webOpener === 'string') {
    const tokens = parseCommandTemplate(webOpener)
    const first = tokens[0]?.trim()
    if (!first) {
      throw new Error('web_opener command template cannot be empty.')
    }
    command = first
    rawArgs = tokens.slice(1)
  } else {
    command = webOpener.command.trim()
    if (!command) {
      throw new Error('web_opener.command cannot be empty.')
    }
    rawArgs = [...webOpener.args]
  }

  if (command.includes(URL_PLACEHOLDER)) {
    throw new Error('web_opener executable name must not contain the {url} placeholder.')
  }

  let replacedPlaceholder = false
  const resolvedArgs = rawArgs.map((arg) => {
    if (arg.includes(URL_PLACEHOLDER)) {
      replacedPlaceholder = true
      return arg.replaceAll(URL_PLACEHOLDER, safeUrl)
    }
    return arg
  })

  if (!replacedPlaceholder) {
    resolvedArgs.push(safeUrl)
  }

  return { command, args: resolvedArgs }
}

export function systemBrowserCommandForPlatform(
  url: string,
  platform: NodeJS.Platform = process.platform,
): ResolvedCommandSpec {
  const safeUrl = validateSafeWebUrl(url)
  if (platform === 'darwin') {
    return { command: 'open', args: [safeUrl] }
  }
  if (platform === 'win32') {
    // Use shell-free rundll32.exe instead of `cmd /c start` so cmd.exe metacharacters
    // (`&`, `|`, `<`, `>`, `^`, `(`, `)`, `!`, `"`, `%VAR%`) are never shell-interpreted.
    return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', safeUrl] }
  }
  return { command: 'xdg-open', args: [safeUrl] }
}

export const defaultWebOpenerCommandRunner: WebOpenerCommandRunner = (
  command,
  args,
  options,
): Promise<WebOpenerCommandResult> => {
  return new Promise((resolveResult) => {
    let settled = false
    const finish = (result: WebOpenerCommandResult) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      resolveResult(result)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, [...args], {
        env: options.env,
        stdio: 'ignore',
        shell: false,
        windowsHide: true,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      finish({ exitCode: null, error: msg })
      return
    }

    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // Ignore kill failures on already-exited processes
      }
      finish({ exitCode: null, error: `Command "${command}" timed out` })
    }, DEFAULT_OPENER_TIMEOUT_MS)
    timer.unref?.()

    child.once('error', (err) => {
      finish({ exitCode: null, error: err.message })
    })

    child.once('exit', (code) => {
      finish({ exitCode: code })
    })
  })
}

function formatFallbackOutput(url: string, label?: string): string {
  return `Open in browser: ${formatTerminalLinkLine(url, label)}`
}

function formatPrintUrlOutput(url: string, isTty: boolean, label?: string): string {
  if (!isTty) {
    return url
  }
  if (label?.trim()) {
    return formatTerminalLinkLine(url, label)
  }
  return formatOsc8Hyperlink(url, url)
}

function describeFailure(label: string, result: WebOpenerCommandResult): string {
  if (result.error) {
    return `${label} failed: ${result.error}`
  }
  return `${label} exited with code ${String(result.exitCode ?? 'unknown')}`
}

/**
 * Shared Supersonic web opener with strict priority order:
 * 1. `--print-url` mode (no process spawned; OSC 8 on TTY, clean plain URL when non-TTY)
 * 2. User-configured `SUPERSONIC_WEB_OPENER` env var (unless `external: true`)
 * 3. Orca embedded browser (`orca open-url --url <url>`, verified against stablyai/orca v1.4.316) unless `external: true`
 * 4. Client-aware / system fallback:
 *    - Rex client (`rex open <url>`, verified against rex 1.1.0-preview.1)
 *    - SSH / headless (`canOpenLocalBrowser === false`) → OSC 8 hyperlink + plain copyable URL
 *    - Local desktop → system browser (`open` / `xdg-open` / `rundll32.exe url.dll,FileProtocolHandler`) + always returns URL output
 */
export async function openWebUrl(
  url: string,
  options: OpenWebUrlOptions = {},
): Promise<OpenWebUrlResult> {
  const safeUrl = validateSafeWebUrl(url)
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const isTty = options.isTty ?? false
  const external = options.external ?? false
  const runCommand = options.runCommand ?? defaultWebOpenerCommandRunner
  const environment = options.environment ?? detectTerminalEnvironment({ env, platform })

  if (options.printUrlOnly) {
    return {
      url: safeUrl,
      method: 'print_url',
      opened: false,
      output: formatPrintUrlOutput(safeUrl, isTty, options.label),
    }
  }

  const failures: string[] = []
  const effectiveWebOpener = options.webOpener ?? resolveWebOpenerFromEnv(env)

  if (effectiveWebOpener && !external) {
    const spec = resolveWebOpenerCommand(effectiveWebOpener, safeUrl)
    const res = await runCommand(spec.command, spec.args, { env })
    if (res.exitCode === 0) {
      return {
        url: safeUrl,
        method: 'web_opener',
        opened: true,
        command: spec.command,
        args: spec.args,
        output: `Opened via ${spec.command}: ${safeUrl}`,
      }
    }
    failures.push(describeFailure(`web_opener (${spec.command})`, res))
  }

  if (!external && isOrcaTerminal(env)) {
    const orcaArgs = ['open-url', '--url', safeUrl]
    const res = await runCommand('orca', orcaArgs, { env })
    if (res.exitCode === 0) {
      return {
        url: safeUrl,
        method: 'orca',
        opened: true,
        command: 'orca',
        args: orcaArgs,
        output: `Opened in Orca browser: ${safeUrl}`,
      }
    }
    failures.push(describeFailure('orca open-url', res))
  }

  if (isRexTerminal(env)) {
    const rexArgs = ['open', safeUrl]
    const res = await runCommand('rex', rexArgs, { env })
    if (res.exitCode === 0) {
      return {
        url: safeUrl,
        method: 'rex',
        opened: true,
        command: 'rex',
        args: rexArgs,
        output: `Opened via Rex client: ${safeUrl}`,
      }
    }
    failures.push(describeFailure('rex open', res))
  }

  if (!environment.canOpenLocalBrowser) {
    const osc52 = options.oscOutput
      ? emitOsc52Clipboard(options.oscOutput, safeUrl)
      : encodeOsc52Clipboard(safeUrl)
    return {
      url: safeUrl,
      method: 'osc8_fallback',
      opened: false,
      osc52,
      ...(options.oscOutput ? { copiedToClipboard: true } : {}),
      output: formatFallbackOutput(safeUrl, options.label),
      ...(failures.length > 0 ? { fallbackReason: failures.join('; ') } : {}),
    }
  }

  if (options.openSystemBrowser) {
    try {
      await options.openSystemBrowser(safeUrl)
      return {
        url: safeUrl,
        method: 'system',
        opened: true,
        output: `Opened ${safeUrl}`,
        ...(failures.length > 0 ? { fallbackReason: failures.join('; ') } : {}),
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      failures.push(`system browser failed: ${msg}`)
      return {
        url: safeUrl,
        method: 'osc8_fallback',
        opened: false,
        output: formatFallbackOutput(safeUrl, options.label),
        fallbackReason: failures.join('; '),
      }
    }
  }

  const sysSpec = systemBrowserCommandForPlatform(safeUrl, platform)
  const sysRes = await runCommand(sysSpec.command, sysSpec.args, { env })
  if (sysRes.exitCode === 0) {
    return {
      url: safeUrl,
      method: 'system',
      opened: true,
      command: sysSpec.command,
      args: sysSpec.args,
      output: `Opened ${safeUrl}`,
      ...(failures.length > 0 ? { fallbackReason: failures.join('; ') } : {}),
    }
  }

  failures.push(describeFailure(`system browser (${sysSpec.command})`, sysRes))
  return {
    url: safeUrl,
    method: 'osc8_fallback',
    opened: false,
    output: formatFallbackOutput(safeUrl, options.label),
    fallbackReason: failures.join('; '),
  }
}
