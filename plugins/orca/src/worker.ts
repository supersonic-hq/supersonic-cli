import {
  buildWebAppUrl,
  defaultWebOpenerCommandRunner,
  projectsWebUrl,
  resolveProjectContext,
  resolveServerUrl,
  resolveWebOpenerCommand,
  resolveWebOpenerFromEnv,
  validateSafeWebUrl,
  type WebOpenerCommandRunner,
  type WebOpenerConfig,
} from '@supersonic/core'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'

export const SUPERSONIC_TERMINAL_TITLE = 'Supersonic'
export const SUPERSONIC_TUI_COMMAND = 'supersonic tui'

export interface OrcaWorkerOptions {
  readonly serverUrl?: string
  readonly webOpener?: WebOpenerConfig
  readonly runCommand?: WebOpenerCommandRunner
  readonly env?: NodeJS.ProcessEnv
  readonly configDir?: string
}

export interface OpenWebResult {
  readonly ok: boolean
  readonly opened: boolean
  readonly method: 'orca' | 'web_opener' | 'external_required'
  readonly url: string
  readonly message: string
}

/**
 * Matches Orca's documented local-path check: a workspace is local when `hostId` is
 * `local` or `null` and its path is not a WSL UNC/share path.
 */
export function isWslPath(inputPath: string): boolean {
  const lower = inputPath.trim().toLowerCase()
  return (
    lower.startsWith('\\\\wsl.localhost\\') ||
    lower.startsWith('\\\\wsl$\\') ||
    lower.startsWith('//wsl.localhost/')
  )
}

export function isLocalOrcaWorkspace(hostId: string | null | undefined, path: string): boolean {
  const hostIsLocal = hostId === undefined || hostId === null || hostId === 'local'
  return hostIsLocal && !isWslPath(path)
}

interface ResolvedFocusedWorkspace {
  readonly workspaceId: string | null
  readonly path: string | null
  readonly hostId: string | null
  readonly terminals: ReadonlyArray<{ readonly id: string; readonly title?: string }>
}

export class OrcaSupersonicWorker {
  private readonly orca: OrcaWorkerApi
  private readonly options: OrcaWorkerOptions
  private readonly disposables: Disposable[] = []

  constructor(orca: OrcaWorkerApi, options: OrcaWorkerOptions = {}) {
    this.orca = orca
    this.options = options
  }

  start(): Promise<void> {
    this.disposables.push(
      this.orca.commands.register('supersonic.openTui', () => this.openTui()),
      this.orca.commands.register('supersonic.openWeb', async () => {
        const result = await this.openWeb()
        return result.message
      }),
    )
    this.orca.log('Supersonic launcher activated.')
    return Promise.resolve()
  }

  stop(): Promise<void> {
    for (const disposable of this.disposables) {
      disposable.dispose()
    }
    this.disposables.length = 0
    return Promise.resolve()
  }

  async openTui(): Promise<string> {
    const focused = await this.resolveFocusedWorkspace()
    const existingTerminal = focused.terminals.find(
      (term) => term.title?.trim().toLowerCase() === SUPERSONIC_TERMINAL_TITLE.toLowerCase(),
    )

    if (existingTerminal && this.orca.host.has('terminal.focus')) {
      await this.orca.host.call('terminal.focus', { terminalId: existingTerminal.id })
      return 'Focused Supersonic TUI.'
    }

    if (!focused.workspaceId) {
      const message =
        'No Orca workspace is open. Open a workspace first, then run Supersonic: Open TUI.'
      this.notify('Supersonic: Open TUI', message)
      return message
    }

    if (!this.orca.host.has('terminal.create')) {
      const message = 'Orca host does not expose terminal.create; run "supersonic tui" manually.'
      this.notify('Supersonic: Open TUI', message)
      return message
    }

    const created = await this.orca.host.call('terminal.create', {
      workspaceId: focused.workspaceId,
      title: SUPERSONIC_TERMINAL_TITLE,
      command: SUPERSONIC_TUI_COMMAND,
    })

    if (this.orca.host.has('terminal.focus')) {
      await this.orca.host.call('terminal.focus', { terminalId: created.terminalId })
    }

    return 'Opened Supersonic TUI.'
  }

  async openWeb(): Promise<OpenWebResult> {
    const focused = await this.resolveFocusedWorkspace()
    const env = this.options.env ?? process.env
    const baseServerUrl = resolveServerUrl({
      ...(this.options.serverUrl ? { serverUrl: this.options.serverUrl } : {}),
      ...(this.options.configDir ? { configDir: this.options.configDir } : {}),
      env,
    })

    let targetUrl = projectsWebUrl(baseServerUrl)
    if (focused.path && isLocalOrcaWorkspace(focused.hostId, focused.path)) {
      try {
        const projectContext = await resolveProjectContext({ cwd: focused.path })
        const resolvedServer = resolveServerUrl({
          ...(this.options.serverUrl ? { serverUrl: this.options.serverUrl } : {}),
          projectConfig: projectContext.config,
          ...(this.options.configDir ? { configDir: this.options.configDir } : {}),
          env,
        })
        targetUrl = buildWebAppUrl({
          serverUrl: resolvedServer,
          projectId: projectContext.config.project_id,
          ...(projectContext.config.board_id ? { boardId: projectContext.config.board_id } : {}),
        })
      } catch {
        // Fall back to the projects index when .supersonic/config.json is absent or unreadable.
      }
    }

    const safeUrl = validateSafeWebUrl(targetUrl)
    const runCommand = this.options.runCommand ?? defaultWebOpenerCommandRunner
    const failures: string[] = []

    const configuredOpener = this.options.webOpener ?? resolveWebOpenerFromEnv(env)
    if (configuredOpener) {
      try {
        const spec = resolveWebOpenerCommand(configuredOpener, safeUrl)
        const res = await runCommand(spec.command, spec.args, { env })
        if (res.exitCode === 0) {
          return {
            ok: true,
            opened: true,
            method: 'web_opener',
            url: safeUrl,
            message: `Opened via ${spec.command}: ${safeUrl}`,
          }
        }
        failures.push(
          res.error
            ? `web_opener (${spec.command}) failed: ${res.error}`
            : `web_opener (${spec.command}) exited with code ${String(res.exitCode ?? 'unknown')}`,
        )
      } catch (err) {
        failures.push(`web_opener failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const primaryArgs = focused.workspaceId
      ? ['open-url', '--url', safeUrl, '--worktree', focused.workspaceId]
      : ['open-url', '--url', safeUrl]
    const primaryRes = await runCommand('orca', primaryArgs, { env })
    if (primaryRes.exitCode === 0) {
      return {
        ok: true,
        opened: true,
        method: 'orca',
        url: safeUrl,
        message: `Opened in Orca browser: ${safeUrl}`,
      }
    }

    if (primaryRes.exitCode !== null && primaryRes.exitCode !== 0 && focused.workspaceId) {
      const retryRes = await runCommand('orca', ['open-url', '--url', safeUrl], { env })
      if (retryRes.exitCode === 0) {
        return {
          ok: true,
          opened: true,
          method: 'orca',
          url: safeUrl,
          message: `Opened in Orca browser: ${safeUrl}`,
        }
      }
      failures.push(
        retryRes.error
          ? `orca open-url failed: ${retryRes.error}`
          : `orca open-url exited with code ${String(retryRes.exitCode ?? 'unknown')}`,
      )
    } else {
      failures.push(
        primaryRes.error
          ? `orca open-url failed: ${primaryRes.error}`
          : `orca open-url exited with code ${String(primaryRes.exitCode ?? 'unknown')}`,
      )
    }

    const message = `Orca embedded browser unavailable (${failures.join('; ')}). Open ${safeUrl} in your browser.`
    this.notify('Supersonic: Open Web App', `Open ${safeUrl} in your browser.`)
    return {
      ok: false,
      opened: false,
      method: 'external_required',
      url: safeUrl,
      message,
    }
  }

  private async resolveFocusedWorkspace(): Promise<ResolvedFocusedWorkspace> {
    const context = this.orca.host.has('workspace.readContext')
      ? await this.orca.host.call('workspace.readContext')
      : null

    const workspaces = this.orca.host.has('workspace.list')
      ? (await this.orca.host.call('workspace.list', { includeStatus: false })).workspaces
      : []

    const matched =
      (context?.workspaceId ? workspaces.find((ws) => ws.id === context.workspaceId) : undefined) ??
      (context?.branch ? workspaces.find((ws) => ws.branch === context.branch) : undefined) ??
      (!context ? workspaces[0] : undefined)

    return {
      workspaceId: matched?.id ?? context?.workspaceId ?? null,
      path: matched?.path ?? null,
      hostId: matched?.hostId ?? null,
      terminals: context?.terminals ?? [],
    }
  }

  private notify(title: string, body: string): void {
    if (!this.orca.host.has('notifications.show')) {
      return
    }
    void this.orca.host.call('notifications.show', { title, body }).catch(() => undefined)
  }
}

let activeWorker: OrcaSupersonicWorker | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (activeWorker) {
    await activeWorker.stop()
  }
  activeWorker = new OrcaSupersonicWorker(orca)
  await activeWorker.start()
}

export async function deactivate(): Promise<void> {
  if (activeWorker) {
    const worker = activeWorker
    activeWorker = null
    await worker.stop()
  }
}
