import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import {
  AutonomousQueueRunner,
  DEFAULT_SERVER_URL,
  McpClient,
  PROJECT_CONFIG_FILENAME,
  SupersonicProjectConfigSchema,
  isHumanGatedTask,
  isPosixAbsolutePath,
  joinRemotePosixPath,
  launchTaskFromCockpit,
  loadCredential,
  loadUserConfig,
  mcpEndpointForServer,
  normalizeServerUrl,
  parseSupersonicProjectConfig,
  resolveProjectContext,
  subscribeSep3415Events,
  taskDeepLinkUrl,
  type AgentLaunchSpec,
  type AgentSpawner,
  type BoardSnapshot,
  type BoardTaskSummary,
  type CustomAgentTemplate,
  type RoleRunnerConfig,
  type SpawnedAgentHandle,
  type SupersonicProjectConfig,
  type WorkspaceEvent,
} from '@supersonic/core'
import {
  OrcaWorktreeProvider,
  extractTaskKeyFromBranch,
  isRemoteOrcaHost,
  isRemoteWorktree,
  type OrcaAgentStatusEvent,
  type OrcaEventUnsubscribe,
  type OrcaHostApi,
  type OrcaLaunchAgentInput,
  type OrcaRemoteMcpMode,
  type OrcaWorktreeEvent,
  type OrcaWorktreeInfo,
} from './orca-host'
import {
  parseSidebarMessage,
  type HumanGatedSummary,
  type OrcaAlert,
  type PausedRoleSummary,
  type SidebarState,
  type SidebarToWorkerMessage,
  type WorktreeBinding,
  type WorkerToSidebarMessage,
} from './protocol'

export interface OrcaWorkerOptions {
  readonly serverUrl?: string
  readonly endpoint?: string
  readonly token?: string
  readonly projectId?: string
  readonly boardId?: string
  readonly defaultAgent?: string
  readonly worktreeBootstrap?: string
  readonly runnerRoles?: Record<string, RoleRunnerConfig>
  readonly runnerCooldownMs?: number
  readonly customTemplates?: Record<string, CustomAgentTemplate>
  readonly configDir?: string
  readonly homeDir?: string
  readonly supersonicBin?: string
  readonly remoteMcpMode?: OrcaRemoteMcpMode
  readonly remoteSupersonicBin?: string
  readonly platform?: NodeJS.Platform
  readonly fallbackPollMs?: number
  readonly maxFallbackPolls?: number
  readonly now?: () => Date
  readonly startEventLoop?: boolean
}

function stripLocalMcpArgs(args: readonly string[]): string[] {
  const cleaned: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const next = args[i + 1]
    if (arg === '--mcp-config' && next !== undefined) {
      i += 1
      continue
    }
    if (arg === '-c' && next !== undefined && next.startsWith('mcp_servers.supersonic.')) {
      i += 1
      continue
    }
    cleaned.push(arg)
  }
  return cleaned
}

function adaptLaunchSpecForRemoteHttp(
  spec: AgentLaunchSpec,
  endpoint: string,
  headers?: Record<string, string>,
): { args: string[]; env: Record<string, string> } {
  const cleanedArgs = stripLocalMcpArgs(spec.args)
  const env: Record<string, string> = { ...spec.env }
  delete env['SUPERSONIC_MCP_BRIDGE_COMMAND']
  delete env['OPENCODE_CONFIG_CONTENT']
  env['SUPERSONIC_MCP_ENDPOINT'] = endpoint
  env['SUPERSONIC_MCP_TRANSPORT'] = 'streamable-http'

  const httpConfigJson = JSON.stringify({
    mcpServers: {
      supersonic: {
        type: 'http',
        url: endpoint,
        ...(headers ? { headers } : {}),
      },
    },
  })

  switch (spec.agent) {
    case 'claude-code':
    case 'antigravity':
    case 'pi':
      return {
        args: ['--mcp-config', httpConfigJson, ...cleanedArgs],
        env,
      }
    case 'codex': {
      const codexFlag = ['-c', `mcp_servers.supersonic.url="${endpoint}"`]
      if (cleanedArgs[0] === 'exec') {
        return {
          args: ['exec', ...codexFlag, ...cleanedArgs.slice(1)],
          env,
        }
      }
      return {
        args: [...codexFlag, ...cleanedArgs],
        env,
      }
    }
    case 'opencode':
      return {
        args: cleanedArgs,
        env: {
          ...env,
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            mcp: {
              servers: {
                supersonic: {
                  type: 'remote',
                  url: endpoint,
                  ...(headers ? { headers } : {}),
                },
              },
            },
          }),
        },
      }
    default:
      return {
        args: cleanedArgs,
        env,
      }
  }
}

function adaptLaunchSpecForRemoteCli(
  spec: AgentLaunchSpec,
  remoteBin: string,
  runId: string,
): { args: string[]; env: Record<string, string> } {
  const cleanedArgs = stripLocalMcpArgs(spec.args)
  const bridgeCmd = `${remoteBin} mcp --run-id ${runId}`
  const env: Record<string, string> = { ...spec.env }
  delete env['OPENCODE_CONFIG_CONTENT']
  env['SUPERSONIC_MCP_BRIDGE_COMMAND'] = bridgeCmd
  env['SUPERSONIC_MCP_TRANSPORT'] = 'stdio'

  const stdioConfigJson = JSON.stringify({
    mcpServers: {
      supersonic: {
        command: remoteBin,
        args: ['mcp', '--run-id', runId],
      },
    },
  })

  switch (spec.agent) {
    case 'claude-code':
    case 'antigravity':
    case 'pi':
      return {
        args: ['--mcp-config', stdioConfigJson, ...cleanedArgs],
        env,
      }
    case 'codex': {
      const codexFlags = [
        '-c',
        `mcp_servers.supersonic.command="${remoteBin}"`,
        '-c',
        `mcp_servers.supersonic.args=["mcp","--run-id","${runId}"]`,
      ]
      if (cleanedArgs[0] === 'exec') {
        return {
          args: ['exec', ...codexFlags, ...cleanedArgs.slice(1)],
          env,
        }
      }
      return {
        args: [...codexFlags, ...cleanedArgs],
        env,
      }
    }
    case 'opencode':
      return {
        args: cleanedArgs,
        env: {
          ...env,
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            mcp: {
              servers: {
                supersonic: {
                  type: 'local',
                  command: [remoteBin, 'mcp', '--run-id', runId],
                },
              },
            },
          }),
        },
      }
    default:
      return {
        args: cleanedArgs,
        env,
      }
  }
}

export class OrcaSupersonicWorker {
  private readonly host: OrcaHostApi
  private readonly options: OrcaWorkerOptions
  private readonly platform: NodeJS.Platform
  private readonly remoteWorkspace: boolean
  private readonly worktreeProvider: OrcaWorktreeProvider
  private readonly now: () => Date

  private client: McpClient | null = null
  private runner: AutonomousQueueRunner | null = null
  private abortController: AbortController | null = null
  private eventLoopPromise: Promise<void> | null = null
  private readonly unsubscribes: OrcaEventUnsubscribe[] = []

  private serverUrl: string = DEFAULT_SERVER_URL
  private endpoint: string = mcpEndpointForServer(DEFAULT_SERVER_URL)
  private token: string | undefined
  private projectId = ''
  private boardId = ''
  private defaultAgent = 'claude-code'
  private worktreeBootstrap: string | undefined
  private runnerRoles: Record<string, RoleRunnerConfig> = {}
  private runnerCooldownMs = 30_000
  private customTemplates: Record<string, CustomAgentTemplate> = {}

  private loading = true
  private connectionMode: SidebarState['connectionMode'] = 'connecting'
  private snapshot: BoardSnapshot | null = null
  private readonly bindingsByPath = new Map<string, WorktreeBinding>()
  private readonly pausedRoles = new Map<string, PausedRoleSummary>()
  private alerts: OrcaAlert[] = []
  private runnerEnabled = false
  private errorMessage: string | null = null
  private lastUpdatedAt: string | null = null

  constructor(host: OrcaHostApi, options: OrcaWorkerOptions = {}) {
    this.host = host
    this.options = options
    this.platform = options.platform ?? process.platform
    this.remoteWorkspace = isRemoteOrcaHost(host, this.platform)
    this.worktreeProvider = new OrcaWorktreeProvider(host.worktrees, {
      remote: this.remoteWorkspace,
      platform: this.platform,
    })
    this.now = options.now ?? (() => new Date())
  }

  getState(): SidebarState {
    const humanGated: HumanGatedSummary[] = this.snapshot
      ? this.snapshot.tasks
          .filter((task) => isHumanGatedTask(task, this.snapshot!))
          .map((task) => ({
            task,
            deepLink: taskDeepLinkUrl(this.serverUrl, this.projectId, this.boardId, task.id),
          }))
      : []

    const runnerPaused = this.runner?.getPausedRoles() ?? []
    const mergedPaused = new Map<string, PausedRoleSummary>()
    for (const paused of this.pausedRoles.values()) {
      mergedPaused.set(paused.role, paused)
    }
    for (const paused of runnerPaused) {
      mergedPaused.set(paused.role, paused)
    }

    return {
      loading: this.loading,
      connectionMode: this.connectionMode,
      serverUrl: this.serverUrl,
      projectId: this.projectId,
      boardId: this.boardId,
      snapshot: this.snapshot,
      humanGated,
      worktreeBindings: [...this.bindingsByPath.values()],
      runner: {
        enabled: this.runnerEnabled,
        activeCount: this.runner?.getActiveSlots().length ?? 0,
        pausedRoles: [...mergedPaused.values()],
      },
      alerts: [...this.alerts],
      errorMessage: this.errorMessage,
      lastUpdatedAt: this.lastUpdatedAt,
    }
  }

  async start(): Promise<void> {
    this.registerHostListeners()
    this.pushState()

    try {
      await this.resolveRuntimeConfig()
      await this.syncExistingWorktrees()
      await this.refreshBoard()
    } catch (err) {
      this.loading = false
      this.connectionMode = 'error'
      this.errorMessage = err instanceof Error ? err.message : String(err)
      this.pushState()
      return
    }

    if (this.options.startEventLoop !== false) {
      this.abortController = new AbortController()
      this.eventLoopPromise = this.runEventStream(this.abortController.signal)
    }
  }

  async stop(): Promise<void> {
    this.abortController?.abort()
    this.abortController = null
    for (const unsub of this.unsubscribes) {
      unsub()
    }
    this.unsubscribes.length = 0

    if (this.eventLoopPromise) {
      await this.eventLoopPromise.catch(() => undefined)
      this.eventLoopPromise = null
    }
    if (this.runner) {
      await this.runner.waitForIdle()
    }
  }

  async refreshBoard(): Promise<BoardSnapshot | null> {
    if (!this.client || !this.projectId || !this.boardId) {
      return null
    }
    try {
      const next = await this.client.openBoard(this.projectId, this.boardId)
      this.snapshot = next
      this.loading = false
      this.errorMessage = null
      this.lastUpdatedAt = this.now().toISOString()
      this.reconcileBindingsWithSnapshot(next)
      this.pushState()
      return next
    } catch (err) {
      this.loading = false
      this.errorMessage = err instanceof Error ? err.message : String(err)
      this.pushState()
      return null
    }
  }

  async handleSidebarMessage(raw: unknown): Promise<void> {
    const message = parseSidebarMessage(raw)
    if (!message) {
      return
    }
    await this.dispatchSidebarMessage(message)
  }

  private async dispatchSidebarMessage(message: SidebarToWorkerMessage): Promise<void> {
    switch (message.type) {
      case 'sidebar:ready': {
        this.pushState()
        return
      }
      case 'board:refresh': {
        await this.refreshBoard()
        return
      }
      case 'task:open_link': {
        await this.host.openExternal(message.payload.url)
        this.pushActionResult(true, `Opened ${message.payload.url}`)
        return
      }
      case 'task:launch': {
        await this.handleTaskLaunch(
          message.payload.taskId,
          message.payload.agent,
          message.payload.inPlace,
        )
        return
      }
      case 'runner:toggle': {
        this.setRunnerEnabled(message.payload.enabled)
        return
      }
      case 'runner:resume_role': {
        this.pausedRoles.delete(message.payload.role)
        this.runner?.resumeRole(message.payload.role)
        this.pushState()
        this.pushActionResult(true, `Resumed queue runner for role "${message.payload.role}".`)
        return
      }
      case 'worktree:focus': {
        await this.host.worktrees.focus?.(message.payload.worktreePath, message.payload.worktreeId)
        this.pushActionResult(true, `Focused worktree ${message.payload.worktreePath}`)
        return
      }
      case 'alert:dismiss': {
        this.alerts = this.alerts.filter((alert) => alert.id !== message.payload.alertId)
        this.pushState()
      }
    }
  }

  private async resolveRuntimeConfig(): Promise<void> {
    const userConfig = loadUserConfig(this.options.configDir)
    const credential = loadCredential(this.options.configDir)
    const projectConfig = await this.resolveProjectConfig()

    const resolvedServerUrl = normalizeServerUrl(
      this.options.serverUrl ??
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
    this.defaultAgent = this.options.defaultAgent ?? userConfig.default_agent ?? 'claude-code'
    this.runnerRoles = this.options.runnerRoles ?? userConfig.runner.roles
    this.runnerCooldownMs = this.options.runnerCooldownMs ?? userConfig.runner.cooldown_ms
    this.customTemplates = this.options.customTemplates ?? userConfig.custom_templates

    this.client = new McpClient({
      endpoint: this.endpoint,
      ...(this.token ? { token: this.token } : {}),
    })

    if (projectConfig.board_id) {
      this.boardId = projectConfig.board_id
    } else {
      const boards = await this.client.listBoards(this.projectId)
      const firstBoard = boards[0]
      if (!firstBoard) {
        throw new Error(`No boards found for Supersonic project ${this.projectId}.`)
      }
      this.boardId = firstBoard.id
    }
  }

  private async resolveProjectConfig(): Promise<SupersonicProjectConfig> {
    if (this.options.projectId) {
      return SupersonicProjectConfigSchema.parse({
        project_id: this.options.projectId,
        ...(this.options.boardId ? { board_id: this.options.boardId } : {}),
        ...(this.options.serverUrl ? { server_url: this.options.serverUrl } : {}),
      })
    }

    const hostConfig = await this.readProjectConfigFromHost()
    if (hostConfig) {
      return SupersonicProjectConfigSchema.parse({
        ...hostConfig,
        ...(this.options.boardId ? { board_id: this.options.boardId } : {}),
        ...(this.options.serverUrl ? { server_url: this.options.serverUrl } : {}),
      })
    }

    if (this.remoteWorkspace) {
      throw new Error(
        `No ${PROJECT_CONFIG_FILENAME} could be read from remote SSH workspace ${this.host.workspaceRoot}. ` +
          `Add ${PROJECT_CONFIG_FILENAME} to the remote repository root or configure projectId in plugin options.`,
      )
    }

    const projectContext = await resolveProjectContext({
      cwd: this.host.workspaceRoot,
      ...(this.options.boardId ? { boardId: this.options.boardId } : {}),
      ...(this.options.serverUrl ? { serverUrl: this.options.serverUrl } : {}),
    })
    return projectContext.config
  }

  private async readProjectConfigFromHost(): Promise<SupersonicProjectConfig | null> {
    const readFile =
      this.host.workspace?.readFile?.bind(this.host.workspace) ??
      this.host.readFile?.bind(this.host)
    if (!readFile) {
      return null
    }

    const workspaceRoot = this.host.workspace?.root ?? this.host.workspaceRoot
    const fullConfigPath =
      this.remoteWorkspace || isPosixAbsolutePath(workspaceRoot)
        ? joinRemotePosixPath(workspaceRoot, PROJECT_CONFIG_FILENAME)
        : resolve(workspaceRoot, PROJECT_CONFIG_FILENAME)
    const candidates =
      fullConfigPath === PROJECT_CONFIG_FILENAME
        ? [PROJECT_CONFIG_FILENAME]
        : [fullConfigPath, PROJECT_CONFIG_FILENAME]

    for (const candidate of candidates) {
      let raw: string | null | undefined
      try {
        raw = await readFile(candidate)
      } catch {
        continue
      }
      if (typeof raw === 'string' && raw.trim().length > 0) {
        return parseSupersonicProjectConfig(raw)
      }
    }
    return null
  }

  private async syncExistingWorktrees(): Promise<void> {
    const existing = await this.host.worktrees.list(this.host.workspaceRoot)
    for (const wt of existing) {
      this.upsertWorktreeBinding(wt)
    }
  }

  private registerHostListeners(): void {
    this.unsubscribes.push(
      this.host.api.onMessage((raw) => {
        void this.handleSidebarMessage(raw)
      }),
      this.host.events.on('worktree.created', (event) => {
        this.handleWorktreeCreated(event)
      }),
      this.host.events.on('worktree.removed', (event) => {
        this.handleWorktreeRemoved(event)
      }),
      this.host.events.on('agent.status.changed', (event) => {
        this.handleAgentStatusChanged(event)
      }),
    )
  }

  private handleWorktreeCreated(event: OrcaWorktreeEvent): void {
    this.upsertWorktreeBinding(event.worktree)
    this.pushState()
  }

  private handleWorktreeRemoved(event: OrcaWorktreeEvent): void {
    this.bindingsByPath.delete(event.worktree.path)
    this.pushState()
  }

  private handleAgentStatusChanged(event: OrcaAgentStatusEvent): void {
    const matched = this.findBindingForAgentEvent(event)
    const nowIso = this.now().toISOString()

    if (matched) {
      const updated: WorktreeBinding = {
        ...matched,
        agentId: event.agentId,
        agentStatus: event.status,
        ...(event.runId ? { runId: event.runId } : {}),
        updatedAt: nowIso,
      }
      this.bindingsByPath.set(updated.worktreePath, updated)
    } else if (event.worktreePath) {
      const taskKey = event.taskKey ?? 'TASK'
      const matchedTask = this.snapshot?.tasks.find(
        (task) => task.key.toLowerCase() === taskKey.toLowerCase(),
      )
      this.bindingsByPath.set(event.worktreePath, {
        ...(matchedTask ? { taskId: matchedTask.id } : {}),
        taskKey,
        ...(event.worktreeId ? { worktreeId: event.worktreeId } : {}),
        worktreePath: event.worktreePath,
        branch: `supersonic/${taskKey.toLowerCase()}`,
        agentId: event.agentId,
        agentStatus: event.status,
        ...(event.runId ? { runId: event.runId } : {}),
        updatedAt: nowIso,
      })
    }

    if (event.status === 'blocked' || event.status === 'crashed') {
      const binding = this.findBindingForAgentEvent(event)
      const taskKey = binding?.taskKey ?? event.taskKey ?? 'Unknown task'
      const worktreePath = binding?.worktreePath ?? event.worktreePath ?? this.host.workspaceRoot
      const matchedTask = this.snapshot?.tasks.find(
        (task) => task.key.toLowerCase() === taskKey.toLowerCase(),
      )
      const role = matchedTask?.role ?? undefined
      const reasonKind: PausedRoleSummary['reason'] =
        event.status === 'blocked' ? 'blocked' : 'crash_without_handoff'

      if (role) {
        this.pausedRoles.set(role, {
          role,
          taskId: matchedTask?.id ?? binding?.taskId ?? taskKey,
          taskKey,
          runId: event.runId ?? binding?.runId ?? 'unknown',
          worktreePath,
          reason: reasonKind,
        })
      }

      const alert: OrcaAlert = {
        id: randomUUID(),
        severity: event.status === 'crashed' ? 'error' : 'warning',
        taskKey,
        worktreePath,
        title:
          event.status === 'blocked'
            ? `${taskKey} agent blocked`
            : `${taskKey} agent exited unexpectedly`,
        detail:
          event.reason ??
          `Preserved worktree at ${worktreePath} without deleting uncommitted changes.`,
        timestamp: nowIso,
      }
      this.alerts = [alert, ...this.alerts].slice(0, 10)

      void Promise.resolve(
        this.host.notify?.({
          title: alert.title,
          body: alert.detail,
          severity: alert.severity,
        }),
      )
    }

    this.pushState()

    if (event.status === 'done') {
      void this.refreshBoard()
    }
  }

  private findBindingForAgentEvent(event: OrcaAgentStatusEvent): WorktreeBinding | undefined {
    if (event.worktreePath) {
      const direct = this.bindingsByPath.get(event.worktreePath)
      if (direct) {
        return direct
      }
    }
    for (const binding of this.bindingsByPath.values()) {
      if (event.worktreeId && binding.worktreeId === event.worktreeId) {
        return binding
      }
      if (event.runId && binding.runId === event.runId) {
        return binding
      }
      if (event.agentId && binding.agentId === event.agentId) {
        return binding
      }
      if (event.taskKey && binding.taskKey.toLowerCase() === event.taskKey.toLowerCase()) {
        return binding
      }
    }
    return undefined
  }

  private upsertWorktreeBinding(wt: OrcaWorktreeInfo): void {
    const taskKey = wt.taskKey ?? extractTaskKeyFromBranch(wt.branch)
    if (!taskKey) {
      return
    }
    const existing = this.bindingsByPath.get(wt.path)
    const matchedTask = this.snapshot?.tasks.find(
      (task) => task.key.toLowerCase() === taskKey.toLowerCase(),
    )
    this.bindingsByPath.set(wt.path, {
      ...(matchedTask?.id ? { taskId: matchedTask.id } : {}),
      ...(existing?.taskId && !matchedTask?.id ? { taskId: existing.taskId } : {}),
      taskKey,
      worktreeId: wt.id,
      worktreePath: wt.path,
      branch: wt.branch,
      ...(existing?.agentId ? { agentId: existing.agentId } : {}),
      agentStatus: existing?.agentStatus ?? 'idle',
      ...(existing?.runId ? { runId: existing.runId } : {}),
      ...(wt.dirty !== undefined ? { dirty: wt.dirty } : {}),
      updatedAt: this.now().toISOString(),
    })
  }

  private reconcileBindingsWithSnapshot(snapshot: BoardSnapshot): void {
    for (const [path, binding] of this.bindingsByPath.entries()) {
      const matched = snapshot.tasks.find(
        (task) => task.key.toLowerCase() === binding.taskKey.toLowerCase(),
      )
      if (matched && binding.taskId !== matched.id) {
        this.bindingsByPath.set(path, {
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
  ): Promise<void> {
    if (!this.client || !this.snapshot) {
      this.pushActionResult(false, 'Board is not loaded yet.')
      return
    }

    const task: BoardTaskSummary | undefined = this.snapshot.tasks.find(
      (item) => item.id === taskId,
    )
    if (!task) {
      this.pushActionResult(false, `Task ${taskId} was not found on the current board.`)
      return
    }

    if (isHumanGatedTask(task, this.snapshot)) {
      const deepLink = taskDeepLinkUrl(this.serverUrl, this.projectId, this.boardId, task.id)
      await this.host.openExternal(deepLink)
      this.pushActionResult(
        true,
        `${task.key} is human-gated. Opened web app for approval instead of launching an agent.`,
      )
      return
    }

    try {
      const launched = await launchTaskFromCockpit({
        client: this.client,
        projectId: this.projectId,
        boardId: this.boardId,
        task,
        agent: requestedAgent ?? this.defaultAgent,
        repoRoot: this.host.workspaceRoot,
        ...(this.options.homeDir ? { homeDir: this.options.homeDir } : {}),
        ...(inPlace !== undefined ? { inPlace } : {}),
        ...(this.worktreeBootstrap ? { worktreeBootstrap: this.worktreeBootstrap } : {}),
        customTemplates: this.customTemplates,
        ...(this.options.supersonicBin ? { supersonicBin: this.options.supersonicBin } : {}),
        worktreeProvider: this.worktreeProvider,
        spawner: this.createOrcaAgentSpawner(task.key),
      })

      const existing = this.bindingsByPath.get(launched.worktreePath)
      this.bindingsByPath.set(launched.worktreePath, {
        taskId: task.id,
        taskKey: task.key,
        ...(existing?.worktreeId ? { worktreeId: existing.worktreeId } : {}),
        worktreePath: launched.worktreePath,
        branch: existing?.branch ?? `supersonic/${task.key.toLowerCase()}`,
        ...(existing?.agentId ? { agentId: existing.agentId } : {}),
        agentStatus: 'working',
        runId: launched.runId,
        updatedAt: this.now().toISOString(),
      })

      await this.refreshBoard()
      this.pushActionResult(true, `Launched ${task.key} in ${launched.worktreePath}.`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.pushActionResult(false, `Failed to launch ${task.key}: ${msg}`)
    }
  }

  private setRunnerEnabled(enabled: boolean): void {
    this.runnerEnabled = enabled
    if (enabled && !this.runner && this.token && this.projectId && this.boardId) {
      this.runner = new AutonomousQueueRunner({
        endpoint: this.endpoint,
        token: this.token,
        projectId: this.projectId,
        boardId: this.boardId,
        repoRoot: this.host.workspaceRoot,
        ...(this.options.homeDir ? { homeDir: this.options.homeDir } : {}),
        roles: this.runnerRoles,
        cooldownMs: this.runnerCooldownMs,
        ...(this.worktreeBootstrap ? { worktreeBootstrap: this.worktreeBootstrap } : {}),
        customTemplates: this.customTemplates,
        ...(this.options.supersonicBin ? { supersonicBin: this.options.supersonicBin } : {}),
        worktreeProvider: this.worktreeProvider,
        spawner: this.createOrcaAgentSpawner(),
      })
    }
    this.pushState()
    this.pushActionResult(
      true,
      enabled ? 'Autonomous queue runner enabled.' : 'Autonomous queue runner paused.',
    )
  }

  private createOrcaAgentSpawner(fallbackTaskKey?: string): AgentSpawner {
    return async (spec: AgentLaunchSpec): Promise<SpawnedAgentHandle> => {
      const taskKey = spec.env['SUPERSONIC_TASK_KEY'] ?? fallbackTaskKey ?? 'TASK'
      const runId = spec.env['SUPERSONIC_RUN_ID'] ?? randomUUID()
      const launchInput = await this.prepareLaunchInput(spec, taskKey, runId)
      const launched = await this.host.agents.launch(launchInput)

      const existing = this.bindingsByPath.get(spec.cwd)
      this.bindingsByPath.set(spec.cwd, {
        ...(existing?.taskId ? { taskId: existing.taskId } : {}),
        taskKey: existing?.taskKey ?? taskKey,
        ...(existing?.worktreeId ? { worktreeId: existing.worktreeId } : {}),
        worktreePath: spec.cwd,
        branch: existing?.branch ?? `supersonic/${taskKey.toLowerCase()}`,
        agentId: launched.agentId,
        agentStatus: 'working',
        runId,
        updatedAt: this.now().toISOString(),
      })

      return {
        ...(launched.pid !== undefined ? { pid: launched.pid } : {}),
        waitForExit: launched.waitForExit ?? (async () => ({ exitCode: 0, signal: null })),
      }
    }
  }

  private async prepareLaunchInput(
    spec: AgentLaunchSpec,
    taskKey: string,
    runId: string,
  ): Promise<OrcaLaunchAgentInput> {
    const isRemote = this.remoteWorkspace || isRemoteWorktree({ path: spec.cwd }, this.platform)

    if (!isRemote) {
      return {
        command: spec.command,
        args: spec.args,
        cwd: spec.cwd,
        env: spec.env,
        worktreePath: spec.cwd,
        taskKey,
        runId,
      }
    }

    const hostAuth = await this.host.mcp?.resolveRemoteAuth?.({
      endpoint: this.endpoint,
      worktreePath: spec.cwd,
      runId,
      taskKey,
    })

    if (hostAuth?.mode === 'streamable-http' && hostAuth.hasHostAuth !== false) {
      const remoteEndpoint = hostAuth.endpoint ?? this.endpoint
      const adapted = adaptLaunchSpecForRemoteHttp(spec, remoteEndpoint, hostAuth.headers)
      return {
        command: spec.command,
        args: adapted.args,
        cwd: spec.cwd,
        env: adapted.env,
        worktreePath: spec.cwd,
        taskKey,
        runId,
        remote: true,
        mcpServer: {
          name: 'supersonic',
          transport: 'streamable-http',
          url: remoteEndpoint,
          authSource: 'host-mcp-manager',
          ...(hostAuth.headers ? { headers: hostAuth.headers } : {}),
        },
      }
    }

    if (hostAuth?.mode === 'remote-cli') {
      const remoteBin =
        hostAuth.remoteSupersonicBin ?? this.options.remoteSupersonicBin ?? 'supersonic'
      const adapted = adaptLaunchSpecForRemoteCli(spec, remoteBin, runId)
      return {
        command: spec.command,
        args: adapted.args,
        cwd: spec.cwd,
        env: adapted.env,
        worktreePath: spec.cwd,
        taskKey,
        runId,
        remote: true,
        mcpServer: {
          name: 'supersonic',
          transport: 'stdio',
          command: remoteBin,
          args: ['mcp', '--run-id', runId],
          authSource: 'remote-cli',
        },
      }
    }

    if (!hostAuth && this.options.remoteMcpMode === 'streamable-http') {
      const adapted = adaptLaunchSpecForRemoteHttp(spec, this.endpoint)
      return {
        command: spec.command,
        args: adapted.args,
        cwd: spec.cwd,
        env: adapted.env,
        worktreePath: spec.cwd,
        taskKey,
        runId,
        remote: true,
        mcpServer: {
          name: 'supersonic',
          transport: 'streamable-http',
          url: this.endpoint,
          authSource: 'host-mcp-manager',
        },
      }
    }

    if (
      !hostAuth &&
      (this.options.remoteMcpMode === 'remote-cli' || Boolean(this.options.remoteSupersonicBin))
    ) {
      const remoteBin = this.options.remoteSupersonicBin ?? 'supersonic'
      const adapted = adaptLaunchSpecForRemoteCli(spec, remoteBin, runId)
      return {
        command: spec.command,
        args: adapted.args,
        cwd: spec.cwd,
        env: adapted.env,
        worktreePath: spec.cwd,
        taskKey,
        runId,
        remote: true,
        mcpServer: {
          name: 'supersonic',
          transport: 'stdio',
          command: remoteBin,
          args: ['mcp', '--run-id', runId],
          authSource: 'remote-cli',
        },
      }
    }

    const detailSuffix = hostAuth?.detail ? ` (${hostAuth.detail})` : ''
    const message =
      `Remote SSH MCP auth is missing for ${spec.cwd}${detailSuffix}. ` +
      `Configure Supersonic Streamable HTTP (${this.endpoint}) in Orca's MCP manager / encrypted keychain, ` +
      `or install the supersonic CLI on the remote SSH host and run \`supersonic login\`.`

    const alert: OrcaAlert = {
      id: randomUUID(),
      severity: 'warning',
      taskKey,
      worktreePath: spec.cwd,
      title: `${taskKey} remote SSH MCP auth missing`,
      detail: message,
      timestamp: this.now().toISOString(),
    }
    this.alerts = [alert, ...this.alerts].slice(0, 10)
    this.pushState()
    void Promise.resolve(
      this.host.notify?.({
        title: alert.title,
        body: alert.detail,
        severity: alert.severity,
      }),
    )

    throw new Error(message)
  }

  private async runEventStream(signal: AbortSignal): Promise<void> {
    await subscribeSep3415Events({
      endpoint: this.endpoint,
      ...(this.token ? { token: this.token } : {}),
      events: ['task.claimable', 'task.human_gated', 'board.updated'],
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
      onOpen: ({ mode }) => {
        this.connectionMode = mode
        this.pushState()
      },
      onEvent: async (ev) => {
        await this.handleSep3415Event(ev)
      },
      onRevoked: (reason) => {
        this.connectionMode = 'revoked'
        this.errorMessage = `Access revoked (${reason}). Run supersonic login to re-authenticate.`
        this.pushState()
      },
      onError: (err) => {
        this.errorMessage = err.message
        this.pushState()
      },
    })
  }

  private async handleSep3415Event(event: WorkspaceEvent): Promise<void> {
    await this.refreshBoard()
    if (event.event === 'task.claimable' && this.runnerEnabled && this.runner) {
      await this.runner.handleClaimableEvent(event)
      this.pushState()
    }
  }

  private pushState(): void {
    const message: WorkerToSidebarMessage = {
      type: 'state:snapshot',
      payload: this.getState(),
    }
    this.host.api.send(message)
  }

  private pushActionResult(ok: boolean, message: string): void {
    const payload: WorkerToSidebarMessage = {
      type: 'action:result',
      payload: { ok, message },
    }
    this.host.api.send(payload)
  }
}

export async function startOrcaWorker(
  host: OrcaHostApi,
  options: OrcaWorkerOptions = {},
): Promise<OrcaSupersonicWorker> {
  const worker = new OrcaSupersonicWorker(host, options)
  await worker.start()
  return worker
}

declare global {
  var orca: OrcaHostApi | undefined
}

if (typeof globalThis.orca !== 'undefined') {
  void startOrcaWorker(globalThis.orca)
}
