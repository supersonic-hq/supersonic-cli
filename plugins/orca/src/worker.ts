import { randomUUID } from 'node:crypto'
import {
  AutonomousQueueRunner,
  DEFAULT_SERVER_URL,
  SupersonicRestClient,
  PROJECT_CONFIG_FILENAME,
  SupersonicProjectConfigSchema,
  buildEnvWrappedArgv,
  buildWebAppUrl,
  defaultWebOpenerCommandRunner,
  isHumanGatedTask,
  launchTaskFromCockpit,
  loadCredential,
  loadUserConfig,
  mcpEndpointForServer,
  normalizeServerUrl,
  resolveProjectContext,
  resolveWebOpenerCommand,
  subscribeSep3415Events,
  taskDeepLinkUrl,
  validateSafeWebUrl,
  type AgentLaunchSpec,
  type AgentSpawner,
  type BoardSnapshot,
  type BoardTaskSummary,
  type CalendarEvent,
  type CustomAgentTemplate,
  type PageRecord,
  type RoleRunnerConfig,
  type SpawnedAgentHandle,
  type SupersonicProjectConfig,
  type WebOpenerCommandRunner,
  type WebOpenerConfig,
  type WorkspaceEvent,
} from '@supersonic/core'
import type { Disposable, OrcaWorkerApi, PluginEvents } from 'orca/worker'
import {
  OrcaWorkspaceProvider,
  branchNameForTask,
  extractTaskKeyFromBranch,
  isLocalOrcaWorkspace,
  mapCoreAgentToOrcaAgent,
  mapOrcaAgentToCoreAgent,
  type OrcaListedWorkspace,
} from './orca-host'
import {
  DismissAlertInputSchema,
  LaunchTaskInputSchema,
  OpenWebInSchema,
  OpenWebInputSchema,
  OpenWorkspaceInputSchema,
  ReadDocumentInputSchema,
  ResumeRoleInputSchema,
  ToggleRunnerInputSchema,
  type ActionResult,
  type FocusHumanGatesEvent,
  type HumanGatedSummary,
  type OpenWebIn,
  type OpenWebResult,
  type OrcaAgentState,
  type OrcaAlert,
  type PausedRoleSummary,
  type ReadDocumentResult,
  type SidebarBoardSnapshot,
  type SidebarCalendarEvent,
  type SidebarPageRecord,
  type SidebarState,
  type SidebarTaskSummary,
  type WorkspaceBinding,
} from './protocol'

const STORAGE_RUNNER_ENABLED_KEY = 'runnerEnabled'

export interface OrcaWorkerOptions {
  readonly serverUrl?: string
  readonly endpoint?: string
  readonly token?: string
  readonly projectId?: string
  readonly boardId?: string
  readonly defaultAgent?: string
  readonly openWebIn?: OpenWebIn
  readonly webOpener?: WebOpenerConfig
  readonly runCommand?: WebOpenerCommandRunner
  readonly env?: NodeJS.ProcessEnv
  readonly worktreeBootstrap?: string
  readonly runnerRoles?: Record<string, RoleRunnerConfig>
  readonly runnerCooldownMs?: number
  readonly customTemplates?: Record<string, CustomAgentTemplate>
  readonly configDir?: string
  readonly homeDir?: string
  readonly supersonicBin?: string
  readonly fallbackPollMs?: number
  readonly maxFallbackPolls?: number
  readonly now?: () => Date
  readonly startEventLoop?: boolean
}

export const ORCA_TERMINAL_COMMAND_MAX_LENGTH = 4096

const TRUNCATED_CHECKPOINT_MARKER = '[truncated; call read_task for full checkpoint]'
const TRUNCATED_PROMPT_SUFFIX = '\n... [truncated; call read_task for full context]'

function shellQuoteArg(arg: string): string {
  if (/^[a-zA-Z0-9_./:@%+=,-]+$/.test(arg)) {
    return arg
  }
  return `'${arg.replaceAll("'", "'\\''")}'`
}

function renderOrcaTerminalCommand(
  env: Record<string, string>,
  command: string,
  args: readonly string[],
): string {
  const argv = buildEnvWrappedArgv(env, command, [...args])
  return argv.map(shellQuoteArg).join(' ')
}

function stripCheckpointFromPrompt(prompt: string): string {
  const checkpointPrefix = '\n- latest_checkpoint: '
  const start = prompt.indexOf(checkpointPrefix)
  if (start === -1) {
    return prompt
  }
  const instructionsBoundary = prompt.indexOf('\n\nFirst, claim this task', start)
  if (instructionsBoundary !== -1) {
    return `${prompt.slice(0, start)}${checkpointPrefix}${TRUNCATED_CHECKPOINT_MARKER}${prompt.slice(instructionsBoundary)}`
  }
  const lineEnd = prompt.indexOf('\n', start + checkpointPrefix.length)
  if (lineEnd !== -1) {
    return `${prompt.slice(0, start)}${checkpointPrefix}${TRUNCATED_CHECKPOINT_MARKER}${prompt.slice(lineEnd)}`
  }
  return `${prompt.slice(0, start)}${checkpointPrefix}${TRUNCATED_CHECKPOINT_MARKER}`
}

export function buildOrcaBridgeTerminalCommand(spec: AgentLaunchSpec): string {
  const fullCommand = renderOrcaTerminalCommand(spec.env, spec.command, spec.args)
  if (fullCommand.length <= ORCA_TERMINAL_COMMAND_MAX_LENGTH) {
    return fullCommand
  }

  const promptArgIndex = spec.args.indexOf(spec.prompt)
  if (promptArgIndex !== -1) {
    const compactPrompt = stripCheckpointFromPrompt(spec.prompt)
    if (compactPrompt !== spec.prompt) {
      const compactArgs = [...spec.args]
      compactArgs[promptArgIndex] = compactPrompt
      const compactCommand = renderOrcaTerminalCommand(spec.env, spec.command, compactArgs)
      if (compactCommand.length <= ORCA_TERMINAL_COMMAND_MAX_LENGTH) {
        return compactCommand
      }
    }

    const basePrompt = compactPrompt
    let low = 0
    let high = basePrompt.length
    let bestCommand: string | null = null
    while (low <= high) {
      const mid = Math.floor((low + high) / 2)
      const candidatePrompt = `${basePrompt.slice(0, mid)}${TRUNCATED_PROMPT_SUFFIX}`
      const candidateArgs = [...spec.args]
      candidateArgs[promptArgIndex] = candidatePrompt
      const candidateCommand = renderOrcaTerminalCommand(spec.env, spec.command, candidateArgs)
      if (candidateCommand.length <= ORCA_TERMINAL_COMMAND_MAX_LENGTH) {
        bestCommand = candidateCommand
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    if (bestCommand !== null) {
      return bestCommand
    }
  }

  throw new Error(
    `Orca terminal.create command exceeds ${String(ORCA_TERMINAL_COMMAND_MAX_LENGTH)}-character limit (${String(fullCommand.length)} chars). Configure Supersonic MCP natively for "${spec.agent}" (for example: supersonic setup ${spec.agent}) to launch via agent.launch instead.`,
  )
}

function toSidebarTaskSummary(task: BoardTaskSummary): SidebarTaskSummary {
  return {
    id: task.id,
    key: task.key,
    title: task.title,
    status: task.status,
    role: task.role ?? null,
    assignee_kind: task.assignee_kind ?? null,
    assignee_handle: task.assignee_handle ?? null,
    assignee_account_id: task.assignee_account_id ?? null,
    leased: task.leased ?? false,
    lease_run: task.lease_run ?? null,
    due_date: task.due_date ?? null,
    checkpoint: task.checkpoint ?? null,
    description: task.description ?? null,
  }
}

function toSidebarPageRecord(page: PageRecord): SidebarPageRecord {
  return {
    id: page.id,
    title: page.title,
    parent_id: page.parent_id ?? null,
    position: page.position,
    ...(page.archive_root_id !== undefined ? { archive_root_id: page.archive_root_id } : {}),
  }
}

function toSidebarCalendarEvent(event: CalendarEvent): SidebarCalendarEvent {
  return {
    id: event.id,
    title: event.title,
    starts_at: event.starts_at,
    ends_at: event.ends_at,
    document_id: event.document_id ?? null,
    task_ids: [...event.task_ids],
  }
}

function toSidebarSnapshot(snapshot: BoardSnapshot): SidebarBoardSnapshot {
  const statuses: SidebarBoardSnapshot['board']['statuses'] = {}
  for (const [stage, meta] of Object.entries(snapshot.board.statuses)) {
    statuses[stage] = {
      kind: meta.kind,
      role: meta.role ?? null,
    }
  }
  return {
    board: {
      id: snapshot.board.id,
      name: snapshot.board.name,
      key: snapshot.board.key,
      roles: [...snapshot.board.roles],
      stage_order: [...snapshot.board.stage_order],
      statuses,
    },
    tasks: snapshot.tasks.map(toSidebarTaskSummary),
  }
}

function readStringSetting(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function formatConnectionError(err: unknown, hasToken: boolean): string {
  const raw = err instanceof Error ? err.message : String(err)
  const isAuthStatus = /\b401\b|\b403\b|unauthoriz|unauthenticat|not signed in/i.test(raw)
  if (isAuthStatus) {
    return hasToken
      ? `Supersonic authentication failed (${raw}). Re-authenticate with "supersonic login" (or "supersonic login --device" over SSH), then retry.`
      : `Not signed in to Supersonic (${raw}). Run "supersonic login" locally or "supersonic login --device" over SSH, then retry.`
  }
  return raw
}

interface PendingAgentExit {
  readonly workspaceId: string
  readonly terminalId: string
  readonly resolve: (result: { exitCode: number | null; signal?: string | null }) => void
}

export class OrcaSupersonicWorker {
  private readonly orca: OrcaWorkerApi
  private readonly options: OrcaWorkerOptions
  private readonly workspaceProvider: OrcaWorkspaceProvider
  private readonly now: () => Date

  private client: SupersonicRestClient | null = null
  private runner: AutonomousQueueRunner | null = null
  private abortController: AbortController | null = null
  private eventLoopPromise: Promise<void> | null = null
  private readonly disposables: Disposable[] = []
  private readonly pendingExitsByTerminal = new Map<string, PendingAgentExit>()

  private serverUrl: string = DEFAULT_SERVER_URL
  private endpoint: string = mcpEndpointForServer(DEFAULT_SERVER_URL)
  private token: string | undefined
  private projectId = ''
  private boardId = ''
  private defaultAgent = 'claude-code'
  private openWebIn: OpenWebIn = 'embedded'
  private webOpener: WebOpenerConfig | undefined
  private worktreeBootstrap: string | undefined
  private runnerRoles: Record<string, RoleRunnerConfig> = {}
  private runnerCooldownMs = 30_000
  private customTemplates: Record<string, CustomAgentTemplate> = {}

  private focusedWorkspaceId: string | null = null
  private focusedWorkspacePath: string | null = null
  private focusedWorkspaceHostId: string | null = null
  private focusedOrcaProjectId: string | null = null

  private loading = true
  private connectionMode: SidebarState['connectionMode'] = 'connecting'
  private snapshot: BoardSnapshot | null = null
  private readonly bindingsByWorkspaceId = new Map<string, WorkspaceBinding>()
  private readonly pausedRoles = new Map<string, PausedRoleSummary>()
  private alerts: OrcaAlert[] = []
  private docsPages: PageRecord[] = []
  private docsLoaded = false
  private docsLoading = false
  private docsError: string | null = null
  private calendarEvents: CalendarEvent[] = []
  private calendarLoaded = false
  private calendarLoading = false
  private calendarError: string | null = null
  private runnerEnabled = false
  private errorMessage: string | null = null
  private lastUpdatedAt: string | null = null

  constructor(orca: OrcaWorkerApi, options: OrcaWorkerOptions = {}) {
    this.orca = orca
    this.options = options
    this.now = options.now ?? (() => new Date())
    this.workspaceProvider = new OrcaWorkspaceProvider(orca, {
      getDefaultProjectId: () => this.focusedOrcaProjectId,
      getDefaultHostId: () => this.focusedWorkspaceHostId,
      getDefaultWorkspaceId: () => this.focusedWorkspaceId,
    })
  }

  getState(): SidebarState {
    const sidebarSnapshot = this.snapshot ? toSidebarSnapshot(this.snapshot) : null
    const humanGated: HumanGatedSummary[] = this.snapshot
      ? this.snapshot.tasks
          .filter((task) => isHumanGatedTask(task, this.snapshot!))
          .map((task) => ({
            task: toSidebarTaskSummary(task),
            deepLink: taskDeepLinkUrl(this.serverUrl, this.projectId, this.boardId, task.id),
          }))
      : []

    const mergedPaused = new Map<string, PausedRoleSummary>()
    for (const paused of this.pausedRoles.values()) {
      mergedPaused.set(paused.role, paused)
    }
    for (const paused of this.runner?.getPausedRoles() ?? []) {
      mergedPaused.set(paused.role, {
        role: paused.role,
        taskId: paused.taskId,
        taskKey: paused.taskKey,
        runId: paused.runId,
        workspacePath: paused.worktreePath,
        workspaceId: this.workspaceProvider.getWorkspaceIdForPath(paused.worktreePath) ?? null,
        reason: paused.reason,
      })
    }

    return {
      loading: this.loading,
      connectionMode: this.connectionMode,
      serverUrl: this.serverUrl,
      projectId: this.projectId,
      boardId: this.boardId,
      openWebIn: this.openWebIn,
      focusedWorkspaceId: this.focusedWorkspaceId,
      focusedWorkspaceHostId: this.focusedWorkspaceHostId,
      snapshot: sidebarSnapshot,
      humanGated,
      workspaceBindings: [...this.bindingsByWorkspaceId.values()],
      runner: {
        enabled: this.runnerEnabled,
        activeCount: this.runner?.getActiveSlots().length ?? 0,
        pausedRoles: [...mergedPaused.values()],
      },
      alerts: [...this.alerts],
      docs: {
        pages: this.docsPages.map(toSidebarPageRecord),
        loaded: this.docsLoaded,
        loading: this.docsLoading,
        error: this.docsError,
      },
      calendar: {
        events: this.calendarEvents.map(toSidebarCalendarEvent),
        loaded: this.calendarLoaded,
        loading: this.calendarLoading,
        error: this.calendarError,
      },
      errorMessage: this.errorMessage,
      lastUpdatedAt: this.lastUpdatedAt,
    }
  }

  async start(): Promise<void> {
    this.registerHandlers()
    this.postState()

    try {
      await this.syncOrcaWorkspaces()
      await this.restorePersistedRunnerPreference()
      await this.resolveRuntimeConfig()
      const board = await this.refreshBoard()
      if (board && !this.eventLoopPromise) {
        this.startEventStream()
      }
    } catch (err) {
      this.loading = false
      this.connectionMode = 'error'
      this.errorMessage = formatConnectionError(err, Boolean(this.token))
      this.orca.log(`Supersonic startup failed: ${this.errorMessage}`)
      this.postState()
    }
  }

  async stop(): Promise<void> {
    this.abortController?.abort()
    this.abortController = null

    for (const pending of this.pendingExitsByTerminal.values()) {
      pending.resolve({ exitCode: 0, signal: 'SIGTERM' })
    }
    this.pendingExitsByTerminal.clear()

    for (const disposable of this.disposables) {
      disposable.dispose()
    }
    this.disposables.length = 0

    await this.stopEventStream()
    if (this.runner) {
      await this.runner.waitForIdle()
    }
  }

  async refreshBoard(): Promise<BoardSnapshot | null> {
    const prevEndpoint = this.endpoint
    const prevProjectId = this.projectId
    const prevBoardId = this.boardId
    const prevToken = this.token
    const wasErrorOrRevoked = this.connectionMode === 'error' || this.connectionMode === 'revoked'
    const needsConfigReload =
      !this.client || !this.projectId || !this.boardId || !this.token || wasErrorOrRevoked

    let targetChanged = false
    if (needsConfigReload) {
      try {
        await this.syncOrcaWorkspaces()
        await this.resolveRuntimeConfig()
        targetChanged =
          prevEndpoint !== this.endpoint ||
          prevProjectId !== this.projectId ||
          prevBoardId !== this.boardId ||
          prevToken !== this.token
        if (targetChanged) {
          this.runner = null
          this.docsPages = []
          this.docsLoaded = false
          this.docsError = null
          this.calendarEvents = []
          this.calendarLoaded = false
          this.calendarError = null
          if (this.runnerEnabled) {
            this.ensureRunnerInitialized()
          }
        }
        if (targetChanged || wasErrorOrRevoked) {
          await this.stopEventStream()
        }
      } catch (err) {
        this.loading = false
        this.connectionMode = 'error'
        this.errorMessage = formatConnectionError(err, Boolean(this.token))
        this.postState()
        return null
      }
    }
    if (!this.client || !this.projectId || !this.boardId) {
      return null
    }
    try {
      const next = await this.client.listTasks(this.projectId, this.boardId)
      this.snapshot = next
      this.loading = false
      this.errorMessage = null
      this.lastUpdatedAt = this.now().toISOString()
      this.reconcileBindingsWithSnapshot(next)
      if (this.connectionMode === 'error' || this.connectionMode === 'revoked' || targetChanged) {
        this.connectionMode = 'connecting'
      }
      if (!this.eventLoopPromise) {
        this.startEventStream()
      }
      this.postState()
      return next
    } catch (err) {
      this.loading = false
      const message = formatConnectionError(err, Boolean(this.token))
      if (/\b401\b|\b403\b|unauthoriz|not signed in/i.test(message)) {
        this.connectionMode = 'error'
      }
      this.errorMessage = message
      this.postState()
      return null
    }
  }

  async refreshDocs(): Promise<PageRecord[] | null> {
    if (!this.client || !this.projectId) {
      await this.refreshBoard()
    }
    if (!this.client || !this.projectId) {
      this.docsLoading = false
      this.docsError = this.errorMessage ?? 'No Supersonic project connected.'
      this.postState()
      return null
    }
    this.docsLoading = true
    this.docsError = null
    this.postState()
    try {
      const pages = await this.client.listPages(this.projectId)
      this.docsPages = pages
      this.docsLoaded = true
      this.docsLoading = false
      this.docsError = null
      this.lastUpdatedAt = this.now().toISOString()
      this.postState()
      return pages
    } catch (err) {
      this.docsLoading = false
      this.docsError = formatConnectionError(err, Boolean(this.token))
      this.postState()
      return null
    }
  }

  async readDocument(documentId: string): Promise<ReadDocumentResult> {
    if (!this.client || !this.projectId) {
      await this.refreshBoard()
    }
    if (!this.client || !this.projectId) {
      return {
        ok: false,
        document: null,
        message: this.errorMessage ?? 'No Supersonic project connected.',
      }
    }
    try {
      const doc = await this.client.readDocument(this.projectId, documentId)
      return {
        ok: true,
        document: {
          id: doc.id,
          title: doc.title,
          revision: doc.revision,
          markdown: doc.markdown,
          ...(doc.parent_id !== undefined ? { parent_id: doc.parent_id } : {}),
        },
        message: null,
      }
    } catch (err) {
      return {
        ok: false,
        document: null,
        message: formatConnectionError(err, Boolean(this.token)),
      }
    }
  }

  async refreshCalendar(): Promise<CalendarEvent[] | null> {
    if (!this.client || !this.projectId) {
      await this.refreshBoard()
    }
    if (!this.client || !this.projectId) {
      this.calendarLoading = false
      this.calendarError = this.errorMessage ?? 'No Supersonic project connected.'
      this.postState()
      return null
    }
    this.calendarLoading = true
    this.calendarError = null
    this.postState()
    try {
      const events = await this.client.listEvents(this.projectId)
      this.calendarEvents = events
      this.calendarLoaded = true
      this.calendarLoading = false
      this.calendarError = null
      this.lastUpdatedAt = this.now().toISOString()
      this.postState()
      return events
    } catch (err) {
      this.calendarLoading = false
      this.calendarError = formatConnectionError(err, Boolean(this.token))
      this.postState()
      return null
    }
  }

  private registerHandlers(): void {
    this.disposables.push(
      this.orca.panels.handle('supersonic.getState', () => this.getState()),
      this.orca.panels.handle('supersonic.refreshBoard', async () => {
        await this.refreshBoard()
        return this.getState()
      }),
      this.orca.panels.handle('supersonic.getDocs', async () => {
        await this.refreshDocs()
        return this.getState()
      }),
      this.orca.panels.handle('supersonic.readDocument', async (rawInput) => {
        const input = ReadDocumentInputSchema.parse(rawInput)
        return this.readDocument(input.documentId)
      }),
      this.orca.panels.handle('supersonic.getCalendar', async () => {
        await this.refreshCalendar()
        return this.getState()
      }),
      this.orca.panels.handle('supersonic.launchTask', async (rawInput) => {
        const input = LaunchTaskInputSchema.parse(rawInput)
        return this.handleTaskLaunch(input.taskId, input.agent ?? undefined, input.inPlace)
      }),
      this.orca.panels.handle('supersonic.toggleRunner', async (rawInput) => {
        const input = ToggleRunnerInputSchema.parse(rawInput)
        return this.setRunnerEnabled(input.enabled)
      }),
      this.orca.panels.handle('supersonic.resumeRole', (rawInput) => {
        const input = ResumeRoleInputSchema.parse(rawInput)
        return this.resumeRole(input.role)
      }),
      this.orca.panels.handle('supersonic.openWorkspace', async (rawInput) => {
        const input = OpenWorkspaceInputSchema.parse(rawInput)
        return this.openWorkspace(input.workspaceId)
      }),
      this.orca.panels.handle('supersonic.openWeb', async (rawInput) => {
        const input = OpenWebInputSchema.parse(rawInput ?? {})
        return this.openWebUrl(input.url ?? null, 'panel')
      }),
      this.orca.panels.handle('supersonic.dismissAlert', (rawInput) => {
        const input = DismissAlertInputSchema.parse(rawInput)
        this.alerts = this.alerts.filter((alert) => alert.id !== input.alertId)
        this.postState()
        return this.getState()
      }),
      this.orca.commands.register('supersonic.refreshBoard', async () => {
        const board = await this.refreshBoard()
        return board
          ? `Refreshed ${board.board.name} (${String(board.tasks.length)} tasks).`
          : (this.errorMessage ?? 'No Supersonic board connected.')
      }),
      this.orca.commands.register('supersonic.toggleRunner', async () => {
        const result = await this.setRunnerEnabled(!this.runnerEnabled)
        return result.message
      }),
      this.orca.commands.register('supersonic.jumpBlocked', async () => {
        const result = await this.jumpToBlockedAgent()
        return result.message
      }),
      this.orca.commands.register('supersonic.openHumanGates', async () => {
        const result = await this.openHumanGates()
        return result.message
      }),
      this.orca.commands.register('supersonic.openWeb', async () => {
        const result = await this.openWebUrl(null, 'command')
        return result.message
      }),
      this.orca.commands.register('supersonic.openDocs', async () => {
        this.orca.panels.post('supersonic.switchTab', { tab: 'docs', documentId: null })
        const pages = await this.refreshDocs()
        return pages
          ? `Opened Supersonic Docs (${String(pages.length)} ${pages.length === 1 ? 'page' : 'pages'}).`
          : (this.docsError ?? 'Opened Supersonic Docs.')
      }),
      this.orca.commands.register('supersonic.openCalendar', async () => {
        this.orca.panels.post('supersonic.switchTab', { tab: 'calendar', documentId: null })
        const events = await this.refreshCalendar()
        return events
          ? `Opened Supersonic Calendar (${String(events.length)} ${events.length === 1 ? 'event' : 'events'}).`
          : (this.calendarError ?? 'Opened Supersonic Calendar.')
      }),
      this.orca.events.on('workspace.created', (payload) => {
        this.handleWorkspaceCreated(payload)
      }),
      this.orca.events.on('workspace.removed', (payload) => {
        this.handleWorkspaceRemoved(payload)
      }),
      this.orca.events.on('workspace.changed', (payload) => {
        void this.handleWorkspaceChanged(payload)
      }),
      this.orca.events.on('agent.status.changed', (payload) => {
        this.handleAgentStatusChanged(payload)
      }),
      this.orca.settings.onDidChange(() => {
        void this.reloadAfterSettingsChange()
      }),
    )
  }

  private startEventStream(): void {
    if (this.options.startEventLoop === false) {
      return
    }
    this.abortController = new AbortController()
    this.eventLoopPromise = this.runEventStream(this.abortController.signal)
  }

  private async stopEventStream(): Promise<void> {
    this.abortController?.abort()
    this.abortController = null
    if (this.eventLoopPromise) {
      await this.eventLoopPromise.catch(() => undefined)
      this.eventLoopPromise = null
    }
  }

  private async reloadAfterSettingsChange(): Promise<void> {
    const prevEndpoint = this.endpoint
    const prevProjectId = this.projectId
    const prevBoardId = this.boardId
    const prevToken = this.token
    const prevOpenWebIn = this.openWebIn

    try {
      await this.resolveRuntimeConfig()

      if (prevOpenWebIn !== this.openWebIn) {
        this.postState()
      }

      const targetChanged =
        prevEndpoint !== this.endpoint ||
        prevProjectId !== this.projectId ||
        prevBoardId !== this.boardId ||
        prevToken !== this.token

      if (targetChanged || this.connectionMode === 'revoked') {
        if (targetChanged) {
          this.runner = null
          this.docsPages = []
          this.docsLoaded = false
          this.docsError = null
          this.calendarEvents = []
          this.calendarLoaded = false
          this.calendarError = null
          if (this.runnerEnabled) {
            this.ensureRunnerInitialized()
          }
        }
        await this.stopEventStream()
      }

      if (this.connectionMode === 'error' || this.connectionMode === 'revoked' || targetChanged) {
        this.connectionMode = 'connecting'
      }

      const board = await this.refreshBoard()

      if (board && !this.eventLoopPromise) {
        this.startEventStream()
      }
    } catch (err) {
      await this.stopEventStream()
      this.connectionMode = 'error'
      this.errorMessage = err instanceof Error ? err.message : String(err)
      this.postState()
    }
  }

  private async restorePersistedRunnerPreference(): Promise<void> {
    try {
      const stored = await this.orca.storage.get(STORAGE_RUNNER_ENABLED_KEY)
      if (typeof stored === 'boolean') {
        this.runnerEnabled = stored
      }
    } catch {
      // Storage capability might not be granted yet; keep default false.
    }
  }

  private async syncOrcaWorkspaces(): Promise<void> {
    const context = this.orca.host.has('workspace.readContext')
      ? await this.orca.host.call('workspace.readContext')
      : null
    const workspaces = await this.workspaceProvider.listWorkspaces(true)

    for (const ws of workspaces) {
      this.upsertWorkspaceBinding(ws)
    }

    const focused =
      (context?.workspaceId ? workspaces.find((ws) => ws.id === context.workspaceId) : undefined) ??
      (context?.branch ? workspaces.find((ws) => ws.branch === context.branch) : undefined) ??
      workspaces[0]

    this.focusedWorkspaceId = focused?.id ?? context?.workspaceId ?? null
    this.focusedWorkspacePath = focused?.path ?? null
    this.focusedWorkspaceHostId = focused?.hostId ?? null
    this.focusedOrcaProjectId = focused?.projectId ?? null

    if (this.orca.host.has('agents.list')) {
      try {
        const listedAgents = await this.orca.host.call('agents.list')
        for (const agent of listedAgents.agents) {
          if (this.focusedWorkspaceId) {
            const binding = this.bindingsByWorkspaceId.get(this.focusedWorkspaceId)
            if (binding) {
              this.bindingsByWorkspaceId.set(this.focusedWorkspaceId, {
                ...binding,
                terminalId: agent.terminalId ?? binding.terminalId,
                sessionId: agent.sessionId ?? binding.sessionId,
                agentState: agent.state,
                updatedAt: this.now().toISOString(),
              })
            }
          }
        }
      } catch {
        // Optional sync when no workspace is focused.
      }
    }
  }

  private async resolveRuntimeConfig(): Promise<void> {
    const userConfig = loadUserConfig(this.options.configDir)
    const credential = loadCredential(this.options.configDir)
    const settings = await this.readPluginSettings()

    // Apply user/plugin preferences before project resolution so Open Web
    // and openWebIn work even before a project/board is pinned.
    this.openWebIn = this.options.openWebIn ?? settings.openWebIn ?? 'embedded'
    this.webOpener = this.options.webOpener ?? userConfig.web_opener
    this.serverUrl = normalizeServerUrl(
      this.options.serverUrl ??
        settings.serverUrl ??
        userConfig.server_url ??
        credential?.server_url ??
        DEFAULT_SERVER_URL,
    )

    const projectConfig = await this.resolveProjectConfig(settings)

    const resolvedServerUrl = normalizeServerUrl(
      this.options.serverUrl ??
        settings.serverUrl ??
        projectConfig.server_url ??
        userConfig.server_url ??
        credential?.server_url ??
        DEFAULT_SERVER_URL,
    )
    this.serverUrl = resolvedServerUrl
    this.endpoint = this.options.endpoint ?? mcpEndpointForServer(resolvedServerUrl)
    this.token = this.options.token ?? credential?.access_token
    this.projectId = projectConfig.project_id
    this.worktreeBootstrap = this.options.worktreeBootstrap ?? projectConfig.worktree_bootstrap
    this.defaultAgent =
      this.options.defaultAgent ??
      (settings.defaultAgent ? mapOrcaAgentToCoreAgent(settings.defaultAgent) : undefined) ??
      userConfig.default_agent ??
      'claude-code'
    this.runnerRoles = this.options.runnerRoles ?? userConfig.runner.roles
    this.runnerCooldownMs = this.options.runnerCooldownMs ?? userConfig.runner.cooldown_ms
    this.customTemplates = this.options.customTemplates ?? userConfig.custom_templates

    this.client = new SupersonicRestClient({
      serverUrl: this.endpoint,
      ...(this.token ? { token: this.token } : {}),
    })

    if (projectConfig.board_id) {
      this.boardId = projectConfig.board_id
    } else {
      const boards = await this.client.listBoards(this.projectId)
      if (boards.length === 0) {
        throw new Error(`No boards found for Supersonic project ${this.projectId}.`)
      }
      if (boards.length > 1) {
        const list = boards.map((board) => `${board.name} [${board.key}] (${board.id})`).join(', ')
        throw new Error(
          `Multiple active boards found for Supersonic project ${this.projectId}: ${list}. Pin board_id in .supersonic.json or Orca plugin settings.`,
        )
      }
      this.boardId = boards[0]!.id
    }

    if (this.runnerEnabled) {
      this.ensureRunnerInitialized()
    }
  }

  private async readPluginSettings(): Promise<{
    serverUrl?: string
    projectId?: string
    boardId?: string
    defaultAgent?: string
    openWebIn?: OpenWebIn
  }> {
    try {
      const all = await this.orca.settings.get()
      const serverUrl = readStringSetting(all['serverUrl'])
      const projectId = readStringSetting(all['projectId'])
      const boardId = readStringSetting(all['boardId'])
      const defaultAgent = readStringSetting(all['defaultAgent'])
      const parsedOpenWebIn = OpenWebInSchema.safeParse(readStringSetting(all['openWebIn']))
      const openWebIn = parsedOpenWebIn.success ? parsedOpenWebIn.data : undefined
      return {
        ...(serverUrl ? { serverUrl } : {}),
        ...(projectId ? { projectId } : {}),
        ...(boardId ? { boardId } : {}),
        ...(defaultAgent ? { defaultAgent } : {}),
        ...(openWebIn ? { openWebIn } : {}),
      }
    } catch {
      return {}
    }
  }

  private async resolveProjectConfig(settings: {
    serverUrl?: string
    projectId?: string
    boardId?: string
  }): Promise<SupersonicProjectConfig> {
    const explicitProjectId = this.options.projectId ?? settings.projectId
    const explicitBoardId = this.options.boardId ?? settings.boardId
    const explicitServerUrl = this.options.serverUrl ?? settings.serverUrl

    if (explicitProjectId) {
      return SupersonicProjectConfigSchema.parse({
        project_id: explicitProjectId,
        ...(explicitBoardId ? { board_id: explicitBoardId } : {}),
        ...(explicitServerUrl ? { server_url: explicitServerUrl } : {}),
      })
    }

    if (
      this.focusedWorkspacePath &&
      isLocalOrcaWorkspace(this.focusedWorkspaceHostId, this.focusedWorkspacePath)
    ) {
      const projectContext = await resolveProjectContext({
        cwd: this.focusedWorkspacePath,
        ...(explicitBoardId ? { boardId: explicitBoardId } : {}),
        ...(explicitServerUrl ? { serverUrl: explicitServerUrl } : {}),
      })
      return projectContext.config
    }

    if (this.focusedWorkspacePath) {
      throw new Error(
        `Focused workspace "${this.focusedWorkspacePath}" is on remote host "${this.focusedWorkspaceHostId ?? 'remote'}". ` +
          `Set "Project ID override" in Orca Settings -> Plugins -> Supersonic (the worker cannot read remote ${PROJECT_CONFIG_FILENAME} over local fs).`,
      )
    }

    throw new Error(
      `No active Orca workspace or Supersonic projectId setting found. Open a workspace containing ${PROJECT_CONFIG_FILENAME} or set "Project ID override" in Orca plugin Settings.`,
    )
  }

  private handleWorkspaceCreated(event: PluginEvents['workspace.created']): void {
    const workspaceId = event.workspaceListId ?? event.workspaceId
    this.workspaceProvider.recordWorkspacePath(event.path, workspaceId)
    const taskKey = extractTaskKeyFromBranch(event.branch)
    if (!taskKey) {
      return
    }
    const existing = this.bindingsByWorkspaceId.get(workspaceId)
    const matchedTask = this.snapshot?.tasks.find(
      (task) => task.key.toLowerCase() === taskKey.toLowerCase(),
    )
    this.bindingsByWorkspaceId.set(workspaceId, {
      taskId: matchedTask?.id ?? existing?.taskId ?? null,
      taskKey,
      workspaceId,
      workspacePath: event.path,
      branch: event.branch,
      hostId: existing?.hostId ?? this.focusedWorkspaceHostId,
      terminalId: existing?.terminalId ?? null,
      paneKey: existing?.paneKey ?? null,
      sessionId: existing?.sessionId ?? null,
      agentState: existing?.agentState ?? 'idle',
      runId: existing?.runId ?? null,
      updatedAt: this.now().toISOString(),
    })
    this.postState()
  }

  private handleWorkspaceRemoved(event: PluginEvents['workspace.removed']): void {
    const workspaceId = event.workspaceListId ?? event.workspaceId
    this.bindingsByWorkspaceId.delete(workspaceId)
    if (workspaceId !== event.workspaceId) {
      this.bindingsByWorkspaceId.delete(event.workspaceId)
    }
    this.postState()
  }

  private async handleWorkspaceChanged(event: PluginEvents['workspace.changed']): Promise<void> {
    if (!event.context) {
      this.focusedWorkspaceId = null
      this.focusedWorkspacePath = null
      this.focusedWorkspaceHostId = null
      this.focusedOrcaProjectId = null
      this.postState()
      return
    }

    const workspaces = await this.workspaceProvider.listWorkspaces(true)
    const matched =
      (event.context.workspaceId
        ? workspaces.find((ws) => ws.id === event.context?.workspaceId)
        : undefined) ?? workspaces.find((ws) => ws.branch === event.context?.branch)

    this.focusedWorkspaceId = matched?.id ?? event.context.workspaceId ?? null
    this.focusedWorkspacePath = matched?.path ?? null
    this.focusedWorkspaceHostId = matched?.hostId ?? null
    this.focusedOrcaProjectId = matched?.projectId ?? null
    this.postState()
  }

  private handleAgentStatusChanged(event: PluginEvents['agent.status.changed']): void {
    const nowIso = this.now().toISOString()
    const workspaceId = event.workspaceListId ?? event.workspaceId
    const binding = this.findBindingForAgentEvent(workspaceId, event.terminalId, event.paneKey)

    if (binding) {
      const updated: WorkspaceBinding = {
        ...binding,
        terminalId: event.terminalId ?? binding.terminalId,
        paneKey: event.paneKey,
        sessionId: event.sessionId ?? binding.sessionId,
        agentState: event.state,
        updatedAt: nowIso,
      }
      this.bindingsByWorkspaceId.set(updated.workspaceId, updated)
    }

    const outcome = event.mainAgent?.outcome
    const failedOutcome = outcome === 'failure' || outcome === 'interruption'
    const needsAttention = event.state === 'blocked' || event.state === 'waiting' || failedOutcome

    if (needsAttention) {
      const taskKey = binding?.taskKey ?? event.title ?? 'Agent'
      const workspacePath = binding?.workspacePath ?? this.focusedWorkspacePath ?? ''
      const matchedTask = this.snapshot?.tasks.find(
        (task) => task.key.toLowerCase() === taskKey.toLowerCase(),
      )
      const role = matchedTask?.role ?? undefined
      const pauseReason: PausedRoleSummary['reason'] =
        event.state === 'blocked'
          ? 'blocked'
          : event.state === 'waiting'
            ? 'waiting'
            : 'crash_without_handoff'

      if (role) {
        this.pausedRoles.set(role, {
          role,
          taskId: matchedTask?.id ?? binding?.taskId ?? taskKey,
          taskKey,
          runId: binding?.runId ?? 'unknown',
          workspacePath,
          workspaceId: binding?.workspaceId ?? workspaceId ?? null,
          reason: pauseReason,
        })
      }

      const alert: OrcaAlert = {
        id: randomUUID(),
        severity: failedOutcome ? 'error' : 'warning',
        taskKey,
        workspaceId: binding?.workspaceId ?? workspaceId ?? null,
        workspacePath: workspacePath || null,
        title: failedOutcome
          ? `${taskKey} agent exited (${outcome})`
          : `${taskKey} agent ${event.state}`,
        detail: workspacePath
          ? `Preserved Orca workspace at ${workspacePath} without deleting uncommitted work.`
          : 'Preserved Orca workspace without deleting uncommitted work.',
        timestamp: nowIso,
      }
      this.alerts = [alert, ...this.alerts].slice(0, 10)
      this.showDesktopNotification(alert.title, alert.detail)
      this.resolvePendingExit(event.terminalId, workspaceId, 1)
    } else if (event.state === 'done') {
      this.resolvePendingExit(event.terminalId, workspaceId, 0)
      void this.refreshBoard()
    }

    this.postState()
  }

  private resolvePendingExit(
    terminalId: string | undefined,
    workspaceId: string | null | undefined,
    exitCode: number,
  ): void {
    if (terminalId) {
      const direct = this.pendingExitsByTerminal.get(terminalId)
      if (direct) {
        this.pendingExitsByTerminal.delete(terminalId)
        direct.resolve({ exitCode, signal: null })
        return
      }
    }
    if (workspaceId) {
      for (const [key, pending] of this.pendingExitsByTerminal.entries()) {
        if (pending.workspaceId === workspaceId) {
          this.pendingExitsByTerminal.delete(key)
          pending.resolve({ exitCode, signal: null })
          return
        }
      }
    }
  }

  private findBindingForAgentEvent(
    workspaceId: string | null | undefined,
    terminalId: string | undefined,
    paneKey: string,
  ): WorkspaceBinding | undefined {
    if (workspaceId) {
      const direct = this.bindingsByWorkspaceId.get(workspaceId)
      if (direct) {
        return direct
      }
    }
    for (const binding of this.bindingsByWorkspaceId.values()) {
      if (terminalId && binding.terminalId === terminalId) {
        return binding
      }
      if (binding.paneKey === paneKey) {
        return binding
      }
    }
    return undefined
  }

  private upsertWorkspaceBinding(ws: OrcaListedWorkspace): void {
    const taskKey = extractTaskKeyFromBranch(ws.branch) ?? extractTaskKeyFromBranch(ws.name)
    if (!taskKey) {
      return
    }
    const existing = this.bindingsByWorkspaceId.get(ws.id)
    const matchedTask = this.snapshot?.tasks.find(
      (task) => task.key.toLowerCase() === taskKey.toLowerCase(),
    )
    const derivedState: OrcaAgentState =
      ws.status?.state === 'working'
        ? 'working'
        : ws.status?.state === 'permission'
          ? 'waiting'
          : ws.status?.state === 'done'
            ? 'done'
            : (existing?.agentState ?? 'idle')

    this.bindingsByWorkspaceId.set(ws.id, {
      taskId: matchedTask?.id ?? existing?.taskId ?? null,
      taskKey,
      workspaceId: ws.id,
      workspacePath: ws.path,
      branch: ws.branch ?? branchNameForTask(taskKey),
      hostId: ws.hostId,
      terminalId: existing?.terminalId ?? null,
      paneKey: existing?.paneKey ?? null,
      sessionId: existing?.sessionId ?? null,
      agentState: derivedState,
      runId: existing?.runId ?? null,
      updatedAt: this.now().toISOString(),
    })
  }

  private reconcileBindingsWithSnapshot(snapshot: BoardSnapshot): void {
    for (const [id, binding] of this.bindingsByWorkspaceId.entries()) {
      const matched = snapshot.tasks.find(
        (task) => task.key.toLowerCase() === binding.taskKey.toLowerCase(),
      )
      if (matched && binding.taskId !== matched.id) {
        this.bindingsByWorkspaceId.set(id, {
          ...binding,
          taskId: matched.id,
        })
      }
    }
  }

  private async handleTaskLaunch(
    taskId: string,
    requestedAgent?: string,
    inPlace?: boolean,
  ): Promise<ActionResult> {
    if (!this.client || !this.snapshot) {
      const result: ActionResult = { ok: false, message: 'Board is not loaded yet.' }
      this.postActionResult(result)
      return result
    }

    const task: BoardTaskSummary | undefined = this.snapshot.tasks.find(
      (item) => item.id === taskId,
    )
    if (!task) {
      const result: ActionResult = {
        ok: false,
        message: `Task ${taskId} was not found on the current board.`,
      }
      this.postActionResult(result)
      return result
    }

    if (isHumanGatedTask(task, this.snapshot)) {
      const deepLink = taskDeepLinkUrl(this.serverUrl, this.projectId, this.boardId, task.id)
      const result: ActionResult = {
        ok: false,
        message: `${task.key} is human-gated. Open ${deepLink} in your browser to review and approve.`,
      }
      this.postActionResult(result)
      return result
    }

    const coreAgent = requestedAgent ? mapOrcaAgentToCoreAgent(requestedAgent) : this.defaultAgent

    try {
      const launched = await launchTaskFromCockpit({
        client: this.client,
        projectId: this.projectId,
        boardId: this.boardId,
        task,
        agent: coreAgent,
        repoRoot: this.focusedWorkspacePath ?? process.cwd(),
        ...(this.options.homeDir ? { homeDir: this.options.homeDir } : {}),
        ...(inPlace !== undefined ? { inPlace } : {}),
        ...(this.worktreeBootstrap ? { worktreeBootstrap: this.worktreeBootstrap } : {}),
        customTemplates: this.customTemplates,
        ...(this.options.supersonicBin ? { supersonicBin: this.options.supersonicBin } : {}),
        worktreeProvider: this.workspaceProvider,
        spawner: this.createOrcaAgentSpawner(task.key),
      })

      await this.refreshBoard()
      const result: ActionResult = {
        ok: true,
        message: `Launched ${task.key} in ${launched.worktreePath}.`,
      }
      this.postActionResult(result)
      return result
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const result: ActionResult = {
        ok: false,
        message: `Failed to launch ${task.key}: ${msg}`,
      }
      this.postActionResult(result)
      return result
    }
  }

  private async setRunnerEnabled(enabled: boolean): Promise<ActionResult> {
    this.runnerEnabled = enabled
    try {
      await this.orca.storage.set(STORAGE_RUNNER_ENABLED_KEY, enabled)
    } catch {
      // Non-fatal if storage:own was not granted.
    }
    if (enabled) {
      this.ensureRunnerInitialized()
      if (this.runner) {
        await this.runner.drainAllRoles()
      }
    }
    this.postState()
    const result: ActionResult = {
      ok: true,
      message: enabled ? 'Autonomous queue runner enabled.' : 'Autonomous queue runner paused.',
    }
    this.postActionResult(result)
    return result
  }

  private ensureRunnerInitialized(): void {
    if (this.runner || !this.token || !this.projectId || !this.boardId) {
      return
    }
    this.runner = new AutonomousQueueRunner({
      endpoint: this.endpoint,
      token: this.token,
      projectId: this.projectId,
      boardId: this.boardId,
      repoRoot: this.focusedWorkspacePath ?? process.cwd(),
      ...(this.options.homeDir ? { homeDir: this.options.homeDir } : {}),
      roles: this.runnerRoles,
      cooldownMs: this.runnerCooldownMs,
      ...(this.worktreeBootstrap ? { worktreeBootstrap: this.worktreeBootstrap } : {}),
      customTemplates: this.customTemplates,
      ...(this.options.supersonicBin ? { supersonicBin: this.options.supersonicBin } : {}),
      worktreeProvider: this.workspaceProvider,
      spawner: this.createOrcaAgentSpawner(),
      onLog: (msg) => this.orca.log(msg),
    })
  }

  private resumeRole(role: string): ActionResult {
    this.pausedRoles.delete(role)
    this.runner?.resumeRole(role)
    this.postState()
    const result: ActionResult = {
      ok: true,
      message: `Resumed queue runner for role "${role}".`,
    }
    this.postActionResult(result)
    return result
  }

  private async openWorkspace(workspaceId: string): Promise<ActionResult> {
    const opened = await this.workspaceProvider.openWorkspace(workspaceId)
    const result: ActionResult = opened
      ? { ok: true, message: `Opened workspace ${workspaceId}.` }
      : {
          ok: false,
          message: 'This Orca version does not support opening workspaces from a worker.',
        }
    this.postActionResult(result)
    return result
  }

  private resolveTargetWebUrl(rawUrl: string | null): string {
    if (rawUrl && rawUrl.trim().length > 0) {
      return validateSafeWebUrl(rawUrl)
    }
    return buildWebAppUrl({
      serverUrl: this.serverUrl,
      ...(this.projectId ? { projectId: this.projectId } : {}),
      ...(this.boardId ? { boardId: this.boardId } : {}),
    })
  }

  /**
   * Opens a Supersonic web URL using the configured `openWebIn` strategy:
   * - `embedded` (default): user-configured `web_opener` (if set), then Orca's native
   *   embedded Chromium browser via `orca open-url --url <url> [--worktree <selector>]`
   *   (verified against stablyai/orca v1.4.316 `src/cli/specs/browser-basic.ts` and
   *   `src/cli/browser/browser-tab.ts`), retrying once without `--worktree` on non-zero exit.
   * - `external` or embedded failure: signals panel callers to fall back to
   *   `window.orca.shell.openExternal(url)` (preserving user activation), or shows a
   *   desktop notification with the validated URL when invoked from the command palette.
   */
  private async openWebUrl(
    rawUrl: string | null,
    source: 'panel' | 'command',
  ): Promise<OpenWebResult> {
    let safeUrl: string
    try {
      safeUrl = this.resolveTargetWebUrl(rawUrl)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const rejected: OpenWebResult = {
        ok: false,
        opened: false,
        method: 'rejected',
        url: '',
        message,
        fallbackReason: message,
      }
      if (source === 'command') {
        this.postActionResult({ ok: false, message })
      }
      return rejected
    }

    if (this.openWebIn === 'external') {
      const message = `Open Supersonic in your system browser: ${safeUrl}`
      if (source === 'command') {
        this.showDesktopNotification(
          'Supersonic: Open Web App',
          `${safeUrl} — Open the Supersonic sidebar and click Open Web to launch in your system browser.`,
        )
        this.postActionResult({ ok: true, message })
      }
      return {
        ok: source === 'command',
        opened: false,
        method: 'external_required',
        url: safeUrl,
        message,
        fallbackReason: 'openWebIn setting is external',
      }
    }

    const runCommand = this.options.runCommand ?? defaultWebOpenerCommandRunner
    const env = this.options.env ?? process.env
    const failures: string[] = []

    const configuredOpener =
      this.options.webOpener ?? loadUserConfig(this.options.configDir).web_opener ?? this.webOpener
    if (configuredOpener) {
      try {
        const spec = resolveWebOpenerCommand(configuredOpener, safeUrl)
        const openerRes = await runCommand(spec.command, spec.args, { env })
        if (openerRes.exitCode === 0) {
          const message = `Opened via ${spec.command}: ${safeUrl}`
          if (source === 'command') {
            this.postActionResult({ ok: true, message })
          }
          return {
            ok: true,
            opened: true,
            method: 'web_opener',
            url: safeUrl,
            message,
            fallbackReason: null,
          }
        }
        failures.push(
          openerRes.error
            ? `web_opener (${spec.command}) failed: ${openerRes.error}`
            : `web_opener (${spec.command}) exited with code ${String(openerRes.exitCode ?? 'unknown')}`,
        )
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        failures.push(`web_opener failed: ${msg}`)
      }
    }

    const primaryArgs = this.focusedWorkspaceId
      ? ['open-url', '--url', safeUrl, '--worktree', this.focusedWorkspaceId]
      : ['open-url', '--url', safeUrl]
    const primaryRes = await runCommand('orca', primaryArgs, { env })
    if (primaryRes.exitCode === 0) {
      const message = `Opened in Orca browser: ${safeUrl}`
      if (source === 'command') {
        this.postActionResult({ ok: true, message })
      }
      return {
        ok: true,
        opened: true,
        method: 'orca',
        url: safeUrl,
        message,
        fallbackReason: null,
      }
    }

    if (primaryRes.exitCode !== null && primaryRes.exitCode !== 0 && this.focusedWorkspaceId) {
      const retryRes = await runCommand('orca', ['open-url', '--url', safeUrl], { env })
      if (retryRes.exitCode === 0) {
        const message = `Opened in Orca browser: ${safeUrl}`
        if (source === 'command') {
          this.postActionResult({ ok: true, message })
        }
        return {
          ok: true,
          opened: true,
          method: 'orca',
          url: safeUrl,
          message,
          fallbackReason: null,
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

    const fallbackReason = failures.join('; ')
    const message =
      source === 'command'
        ? `Orca embedded browser unavailable (${fallbackReason}). Open ${safeUrl} in your browser or click Open Web in the Supersonic sidebar.`
        : `Orca embedded browser unavailable (${fallbackReason}); falling back to system browser.`

    if (source === 'command') {
      this.showDesktopNotification(
        'Supersonic: Open Web App',
        `Embedded browser unavailable. Open ${safeUrl} or click Open Web in the Supersonic sidebar.`,
      )
      this.postActionResult({ ok: false, message })
    }

    return {
      ok: false,
      opened: false,
      method: 'external_required',
      url: safeUrl,
      message,
      fallbackReason,
    }
  }

  private findFirstBlockedTarget(): {
    taskKey: string
    workspaceId: string | null
    reason: string
  } | null {
    for (const binding of this.bindingsByWorkspaceId.values()) {
      if (binding.agentState === 'blocked' || binding.agentState === 'waiting') {
        return {
          taskKey: binding.taskKey,
          workspaceId: binding.workspaceId,
          reason: binding.agentState,
        }
      }
    }

    const state = this.getState()
    for (const paused of state.runner.pausedRoles) {
      if (paused.workspaceId) {
        return {
          taskKey: paused.taskKey,
          workspaceId: paused.workspaceId,
          reason: paused.reason,
        }
      }
    }

    for (const alert of this.alerts) {
      if ((alert.severity === 'warning' || alert.severity === 'error') && alert.workspaceId) {
        return {
          taskKey: alert.taskKey ?? 'Agent',
          workspaceId: alert.workspaceId,
          reason: alert.severity === 'error' ? 'failed' : 'blocked',
        }
      }
    }

    const unlinkedPaused = state.runner.pausedRoles[0]
    if (unlinkedPaused) {
      return {
        taskKey: unlinkedPaused.taskKey,
        workspaceId: null,
        reason: unlinkedPaused.reason,
      }
    }

    const unlinkedAlert = this.alerts.find(
      (alert) => alert.severity === 'warning' || alert.severity === 'error',
    )
    if (unlinkedAlert) {
      return {
        taskKey: unlinkedAlert.taskKey ?? 'Agent',
        workspaceId: null,
        reason: unlinkedAlert.severity === 'error' ? 'failed' : 'blocked',
      }
    }

    return null
  }

  private async jumpToBlockedAgent(): Promise<ActionResult> {
    const target = this.findFirstBlockedTarget()
    if (!target) {
      const message = 'No blocked or failed Supersonic agents.'
      this.showDesktopNotification('Supersonic', message)
      const result: ActionResult = { ok: true, message }
      this.postActionResult(result)
      return result
    }

    if (!target.workspaceId) {
      const message = `${target.taskKey} (${target.reason}) has no Orca workspace ID recorded.`
      this.showDesktopNotification('Supersonic: Blocked Agent', message)
      const result: ActionResult = { ok: false, message }
      this.postActionResult(result)
      return result
    }

    const opened = await this.workspaceProvider.openWorkspace(target.workspaceId)
    if (opened) {
      const result: ActionResult = {
        ok: true,
        message: `Opened workspace for ${target.taskKey} (${target.reason}).`,
      }
      this.postActionResult(result)
      return result
    }

    const message = `Unable to open workspace ${target.workspaceId} for ${target.taskKey} (${target.reason}).`
    this.showDesktopNotification('Supersonic: Blocked Agent', message)
    const result: ActionResult = { ok: false, message }
    this.postActionResult(result)
    return result
  }

  private async openHumanGates(): Promise<ActionResult> {
    if (!this.snapshot && this.client && this.projectId && this.boardId) {
      await this.refreshBoard()
    }

    const { humanGated } = this.getState()
    if (humanGated.length === 0) {
      const message = 'No pending human-gated tasks.'
      this.showDesktopNotification('Supersonic: Human Gates', message)
      const result: ActionResult = { ok: true, message }
      this.postActionResult(result)
      return result
    }

    const summaries = humanGated.map((item) => {
      const assignee = item.task.assignee_handle ? `@${item.task.assignee_handle}` : 'Any human'
      return `${item.task.key} (${assignee}): ${item.task.title}`
    })
    const preview = summaries.slice(0, 3).join('; ')
    const suffix = summaries.length > 3 ? ` (+${String(summaries.length - 3)} more)` : ''
    const title = `Supersonic: ${String(humanGated.length)} human-gated ${humanGated.length === 1 ? 'task' : 'tasks'}`
    const body = `${preview}${suffix}. Open the Supersonic panel and click Review to open in your browser.`

    const focusEvent: FocusHumanGatesEvent = {
      count: humanGated.length,
      taskKeys: humanGated.map((item) => item.task.key),
    }
    this.orca.panels.post('supersonic.focusHumanGates', focusEvent)
    this.showDesktopNotification(title, body)

    const result: ActionResult = {
      ok: true,
      message: `${title} — ${body}`,
    }
    this.postActionResult(result)
    return result
  }

  private createOrcaAgentSpawner(fallbackTaskKey?: string): AgentSpawner {
    return async (spec: AgentLaunchSpec): Promise<SpawnedAgentHandle> => {
      const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? fallbackTaskKey ?? 'TASK'
      const runId = spec.env['SUPERSONIC_RUN_ID'] ?? randomUUID()
      const workspaceId = await this.workspaceProvider.resolveWorkspaceId(spec.cwd)
      if (!workspaceId) {
        throw new Error(`Could not resolve an Orca workspace ID for path "${spec.cwd}".`)
      }

      let terminalId: string
      if (spec.autoWiredBridge) {
        if (!this.orca.host.has('terminal.create')) {
          throw new Error(
            `Agent "${spec.agent}" has no native Supersonic MCP config detected and Orca does not expose "terminal.create" to pass bridge args/env. Configure Supersonic MCP natively (for example: supersonic setup ${spec.agent}) or enable terminal.create in Orca.`,
          )
        }
        const created = await this.orca.host.call('terminal.create', {
          workspaceId,
          title: `${taskKey} · ${spec.agent}`,
          command: buildOrcaBridgeTerminalCommand(spec),
        })
        terminalId = created.terminalId
      } else {
        if (!this.orca.host.has('agent.launch')) {
          throw new Error(
            'This version of Orca does not expose host method "agent.launch" (requires Orca >= 1.4.248).',
          )
        }
        const orcaAgent = mapCoreAgentToOrcaAgent(spec.agent)
        const launched = await this.orca.host.call('agent.launch', {
          workspaceId,
          agent: orcaAgent,
          prompt: spec.prompt,
        })
        terminalId = launched.terminalId
      }

      const existing = this.bindingsByWorkspaceId.get(workspaceId)
      const matchedTask = this.snapshot?.tasks.find(
        (task) => task.key.toLowerCase() === taskKey.toLowerCase(),
      )
      this.bindingsByWorkspaceId.set(workspaceId, {
        taskId: matchedTask?.id ?? existing?.taskId ?? null,
        taskKey: existing?.taskKey ?? taskKey,
        workspaceId,
        workspacePath: spec.cwd,
        branch: existing?.branch ?? branchNameForTask(taskKey),
        hostId: existing?.hostId ?? this.focusedWorkspaceHostId,
        terminalId,
        paneKey: existing?.paneKey ?? null,
        sessionId: existing?.sessionId ?? null,
        agentState: 'working',
        runId,
        updatedAt: this.now().toISOString(),
      })

      const exitPromise = new Promise<{ exitCode: number | null; signal?: string | null }>(
        (resolveExit) => {
          this.pendingExitsByTerminal.set(terminalId, {
            workspaceId,
            terminalId,
            resolve: resolveExit,
          })
        },
      )

      return {
        waitForExit: () => exitPromise,
      }
    }
  }

  private async runEventStream(signal: AbortSignal): Promise<void> {
    await subscribeSep3415Events({
      endpoint: this.endpoint,
      ...(this.token ? { token: this.token } : {}),
      events: [
        'task.claimable',
        'task.human_gated',
        'board.updated',
        'document.updated',
        'calendar.event_changed',
      ],
      arguments: {
        project_id: this.projectId,
        board_id: this.boardId,
      },
      ...(this.options.fallbackPollMs !== undefined
        ? { fallbackPollMs: this.options.fallbackPollMs }
        : {}),
      ...(this.options.maxFallbackPolls !== undefined
        ? { maxFallbackPolls: this.options.maxFallbackPolls }
        : {}),
      signal,
      onOpen: async ({ mode }) => {
        this.connectionMode = mode
        if (this.runnerEnabled) {
          this.ensureRunnerInitialized()
          if (this.runner) {
            await this.runner.drainAllRoles()
          }
        }
        this.postState()
      },
      onEvent: async (ev) => {
        await this.handleSep3415Event(ev)
      },
      onRevoked: (reason) => {
        this.connectionMode = 'revoked'
        this.errorMessage = `Access revoked (${reason}). Run supersonic login to re-authenticate.`
        this.postState()
      },
      onError: (err) => {
        this.errorMessage = err.message
        this.postState()
      },
    })
  }

  private async handleSep3415Event(event: WorkspaceEvent): Promise<void> {
    if (event.event === 'document.updated') {
      await this.refreshDocs()
      const rawDocId = event.payload['document_id']
      const documentId = typeof rawDocId === 'string' && rawDocId.trim() ? rawDocId : null
      this.orca.panels.post('supersonic.documentUpdated', { documentId })
      return
    }
    if (event.event === 'calendar.event_changed') {
      await this.refreshCalendar()
      return
    }
    await this.refreshBoard()
    if (event.event === 'task.claimable' && this.runnerEnabled && this.runner) {
      await this.runner.handleClaimableEvent(event)
      this.postState()
    }
  }

  private showDesktopNotification(title: string, body: string): void {
    if (!this.orca.host.has('notifications.show')) {
      return
    }
    void this.orca.host.call('notifications.show', { title, body }).catch(() => undefined)
  }

  private postState(): void {
    this.orca.panels.post('supersonic.stateChanged', this.getState())
  }

  private postActionResult(result: ActionResult): void {
    this.orca.panels.post('supersonic.actionResult', result)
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
