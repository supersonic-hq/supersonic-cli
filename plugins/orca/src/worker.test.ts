import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  DEFAULT_SERVER_URL,
  buildAgentLaunchSpec,
  saveCredential,
  type BoardSnapshot,
  type WebOpenerCommandRunner,
} from '@supersonic/core'
import {
  DEFAULT_MCP_ENDPOINT,
  McpJsonRpcBodySchema,
  createRestHandlers,
  createSupersonicHandlers,
  createTestServer,
} from '@supersonic/core/testing/msw'
import { http, HttpResponse } from 'msw'
import type { HostCallArgs, HostMethodFor, HostResult, JsonValue, PluginEventName } from 'orca/host'
import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  parseActionResult,
  parseDocumentUpdatedEvent,
  parseFocusHumanGatesEvent,
  parseOpenWebResult,
  parseReadDocumentResult,
  parseSidebarState,
  parseSwitchTabEvent,
  type ActionResult,
  type DocumentUpdatedEvent,
  type FocusHumanGatesEvent,
  type SidebarState,
  type SwitchTabEvent,
} from './protocol'
import { validateOrcaPluginManifest } from './manifest-validator'
import activate, {
  ORCA_TERMINAL_COMMAND_MAX_LENGTH,
  OrcaSupersonicWorker,
  buildOrcaBridgeTerminalCommand,
  deactivate,
} from './worker'

const ORCA_CAPABILITY_TO_HOST_METHODS: Readonly<Record<string, readonly string[]>> = {
  'workspace:read': ['workspace.readContext', 'workspace.list', 'project.list'],
  'workspace:write': ['workspace.open'],
  'workspace:create': ['workspace.create'],
  'agent:read': ['agents.list'],
  'agent:launch': ['agent.launch'],
  'terminal:send': ['terminal.create'],
  'notifications:show': ['notifications.show'],
}

function deriveSupportedHostMethodsFromManifest(): Set<string> {
  const pluginDir = resolve(import.meta.dirname, '..')
  const raw = readFileSync(resolve(pluginDir, 'orca-plugin.json'), 'utf8')
  const manifest = validateOrcaPluginManifest(raw, { pluginDir })
  const methods = new Set<string>()
  for (const capability of manifest.capabilities ?? []) {
    for (const method of ORCA_CAPABILITY_TO_HOST_METHODS[capability.kind] ?? []) {
      methods.add(method)
    }
  }
  return methods
}

const missingOrcaRunner: WebOpenerCommandRunner = async () => ({
  exitCode: null,
  error: 'spawn orca ENOENT',
})

const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const BOARD_ID = '22222222-2222-4222-8222-222222222222'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function readArgString(params: Record<string, unknown> | undefined, key: string): string {
  const args = params?.['arguments']
  if (!isRecord(args)) {
    return ''
  }
  const value: unknown = Reflect.get(args, key)
  return typeof value === 'string' ? value : ''
}

const baseSnapshot: BoardSnapshot = {
  board: {
    id: BOARD_ID,
    name: 'Engineering',
    key: 'ENG',
    roles: ['developer', 'reviewer'],
    stage_order: ['Ready', 'In progress', 'Human review', 'Done'],
    statuses: {
      Ready: { kind: 'claimable', role: 'developer' },
      'In progress': { kind: 'working', role: 'developer' },
      'Human review': { kind: 'human', role: null },
      Done: { kind: 'completed', role: null },
    },
  },
  tasks: [
    {
      id: 'task-165',
      key: 'ENG-165',
      title: 'Fix Orca plugin integration',
      status: 'Ready',
      role: 'developer',
      assignee_kind: 'role',
      leased: false,
      blockers: [],
      prerequisites: [],
    },
    {
      id: 'task-170',
      key: 'ENG-170',
      title: 'Approve production release tag',
      status: 'Human review',
      role: null,
      assignee_kind: 'human',
      assignee_handle: 'victor',
      leased: false,
      blockers: [],
      prerequisites: [],
    },
  ],
}

interface FakeOrcaWorkerHarness {
  orca: OrcaWorkerApi
  postedStates: SidebarState[]
  postedResults: ActionResult[]
  postedHumanGateFocusEvents: FocusHumanGatesEvent[]
  postedSwitchTabEvents: SwitchTabEvent[]
  postedDocumentUpdatedEvents: DocumentUpdatedEvent[]
  launchedAgents: Array<{ workspaceId: string; agent: string; prompt?: string }>
  createdTerminals: Array<{ workspaceId: string; title?: string; command?: string }>
  openedWorkspaces: string[]
  notifications: Array<{ title: string; body?: string }>
  createdWorkspaces: Array<{ projectId: string; hostId?: string; name?: string }>
  storageMap: Map<string, JsonValue>
  settingsMap: Map<string, JsonValue>
  requestPanel: (name: string, input?: unknown) => Promise<unknown>
  runCommand: (commandId: string) => Promise<unknown>
  emitEvent: <E extends PluginEventName>(event: E, payload: PluginEvents[E]) => void
  triggerSettingsChange: (key: string, value: JsonValue) => void
}

function createFakeOrcaWorker(options?: {
  workspaces?: HostResult<'workspace.list'>['workspaces']
  projects?: HostResult<'project.list'>['projects']
  focusedContext?: HostResult<'workspace.readContext'>
  initialStorage?: Record<string, JsonValue>
  initialSettings?: Record<string, JsonValue>
  disabledHostMethods?: readonly string[]
}): FakeOrcaWorkerHarness {
  const workspaces = [...(options?.workspaces ?? [])]
  const projects = [...(options?.projects ?? [])]
  const focusedContext = options?.focusedContext ?? null

  const postedStates: SidebarState[] = []
  const postedResults: ActionResult[] = []
  const postedHumanGateFocusEvents: FocusHumanGatesEvent[] = []
  const postedSwitchTabEvents: SwitchTabEvent[] = []
  const postedDocumentUpdatedEvents: DocumentUpdatedEvent[] = []
  const launchedAgents: Array<{ workspaceId: string; agent: string; prompt?: string }> = []
  const createdTerminals: Array<{ workspaceId: string; title?: string; command?: string }> = []
  const openedWorkspaces: string[] = []
  const notifications: Array<{ title: string; body?: string }> = []
  const createdWorkspaces: Array<{ projectId: string; hostId?: string; name?: string }> = []

  const storageMap = new Map<string, JsonValue>(Object.entries(options?.initialStorage ?? {}))
  const settingsMap = new Map<string, JsonValue>(Object.entries(options?.initialSettings ?? {}))

  const panelHandlers = new Map<
    string,
    (
      input: unknown,
      ctx: {
        panel: { id: string; surface: 'panel'; contributionId: string }
        signal: AbortSignal
      },
    ) => unknown
  >()
  const commandHandlers = new Map<
    string,
    (args: unknown, ctx: { signal: AbortSignal }) => unknown
  >()
  const eventListeners = new Map<string, Set<(payload: unknown) => void | Promise<void>>>()
  const settingsListeners = new Set<(change: { key: string }) => void>()
  const storageListeners = new Set<(change: { key: string }) => void>()

  const supportedMethods = deriveSupportedHostMethodsFromManifest()
  for (const disabled of options?.disabledHostMethods ?? []) {
    supportedMethods.delete(disabled)
  }

  function hostCall<M extends HostMethodFor<'worker'>>(
    method: M,
    ...args: HostCallArgs<M>
  ): Promise<HostResult<M>> {
    const params: unknown = args[0]
    switch (method) {
      case 'workspace.readContext':
        return Promise.resolve(focusedContext)
      case 'workspace.list':
        return Promise.resolve({ workspaces: [...workspaces], truncated: false })
      case 'project.list':
        return Promise.resolve({ projects: [...projects], truncated: false })
      case 'workspace.create': {
        const projectId =
          isRecord(params) && typeof params['projectId'] === 'string' ? params['projectId'] : ''
        const hostId =
          isRecord(params) && typeof params['hostId'] === 'string' ? params['hostId'] : undefined
        const name =
          isRecord(params) && typeof params['name'] === 'string'
            ? params['name']
            : 'supersonic/task'
        createdWorkspaces.push({
          projectId,
          ...(hostId !== undefined ? { hostId } : {}),
          name,
        })
        const workspaceId = `ws-${String(workspaces.length + 1)}`
        const project = projects.find((p) => p.id === projectId)
        const basePath = project?.path ?? '/tmp/repo'
        workspaces.push({
          id: workspaceId,
          kind: 'worktree',
          name,
          projectId,
          path: `${basePath}/.worktrees/${name.replaceAll('/', '-')}`,
          branch: name,
          hostId: hostId ?? project?.hostId ?? 'local',
        })
        return Promise.resolve({ workspaceId })
      }
      case 'workspace.open': {
        const workspaceId =
          isRecord(params) && typeof params['workspaceId'] === 'string' ? params['workspaceId'] : ''
        openedWorkspaces.push(workspaceId)
        return Promise.resolve({ opened: true })
      }
      case 'agent.launch': {
        const workspaceId =
          isRecord(params) && typeof params['workspaceId'] === 'string' ? params['workspaceId'] : ''
        const agent = isRecord(params) && typeof params['agent'] === 'string' ? params['agent'] : ''
        const prompt =
          isRecord(params) && typeof params['prompt'] === 'string' ? params['prompt'] : undefined
        launchedAgents.push({ workspaceId, agent, ...(prompt !== undefined ? { prompt } : {}) })
        return Promise.resolve({ terminalId: `term-${String(launchedAgents.length)}` })
      }
      case 'terminal.create': {
        const workspaceId =
          isRecord(params) && typeof params['workspaceId'] === 'string' ? params['workspaceId'] : ''
        const title =
          isRecord(params) && typeof params['title'] === 'string' ? params['title'] : undefined
        const command =
          isRecord(params) && typeof params['command'] === 'string' ? params['command'] : undefined
        if (command !== undefined && command.length > ORCA_TERMINAL_COMMAND_MAX_LENGTH) {
          return Promise.reject(
            new Error(
              `terminal.create command length ${String(command.length)} exceeds max ${String(ORCA_TERMINAL_COMMAND_MAX_LENGTH)}`,
            ),
          )
        }
        createdTerminals.push({
          workspaceId,
          ...(title !== undefined ? { title } : {}),
          ...(command !== undefined ? { command } : {}),
        })
        return Promise.resolve({ terminalId: `term-cmd-${String(createdTerminals.length)}` })
      }
      case 'agents.list':
        return Promise.resolve({ agents: [] })
      case 'notifications.show': {
        const title = isRecord(params) && typeof params['title'] === 'string' ? params['title'] : ''
        const body =
          isRecord(params) && typeof params['body'] === 'string' ? params['body'] : undefined
        notifications.push({ title, ...(body !== undefined ? { body } : {}) })
        return Promise.resolve({ delivered: true })
      }
      default:
        return Promise.reject(new Error(`Unexpected host method: ${method}`))
    }
  }

  function settingsGet(): Promise<Record<string, JsonValue>>
  function settingsGet(key: string): Promise<JsonValue | undefined>
  function settingsGet(key?: string): Promise<Record<string, JsonValue> | JsonValue | undefined> {
    if (key !== undefined) {
      return Promise.resolve(settingsMap.get(key))
    }
    return Promise.resolve(Object.fromEntries(settingsMap.entries()))
  }

  const orca: OrcaWorkerApi = {
    api: { major: 1, minor: 10 },
    commands: {
      register: (id, handler) => {
        commandHandlers.set(id, handler)
        return {
          dispose: () => {
            commandHandlers.delete(id)
          },
        }
      },
    },
    events: {
      on: <E extends PluginEventName>(
        event: E,
        handler: (payload: PluginEvents[E]) => void | Promise<void>,
      ) => {
        const set = eventListeners.get(event) ?? new Set()
        const wrapped = (payload: unknown) => {
          // @ts-expect-error -- runtime event map dispatches exact PluginEvents[E] payload
          return handler(payload)
        }
        set.add(wrapped)
        eventListeners.set(event, set)
        return {
          dispose: () => {
            set.delete(wrapped)
          },
        }
      },
    },
    hooks: {
      on: () => ({ dispose: () => undefined }),
    },
    host: {
      call: hostCall,
      has: (method) => supportedMethods.has(method),
    },
    panels: {
      // @ts-expect-error -- overloaded PanelsApi['handle'] backed by test registry
      handle: (name: string, handler: (input: unknown, ctx: unknown) => unknown) => {
        panelHandlers.set(name, handler)
        return {
          dispose: () => {
            panelHandlers.delete(name)
          },
        }
      },
      post: (event: string, payload?: JsonValue) => {
        if (event === 'supersonic.stateChanged') {
          const parsed = parseSidebarState(payload)
          if (parsed) {
            postedStates.push(parsed)
          }
        } else if (event === 'supersonic.actionResult') {
          const parsed = parseActionResult(payload)
          if (parsed) {
            postedResults.push(parsed)
          }
        } else if (event === 'supersonic.focusHumanGates') {
          const parsed = parseFocusHumanGatesEvent(payload)
          if (parsed) {
            postedHumanGateFocusEvents.push(parsed)
          }
        } else if (event === 'supersonic.switchTab') {
          const parsed = parseSwitchTabEvent(payload)
          if (parsed) {
            postedSwitchTabEvents.push(parsed)
          }
        } else if (event === 'supersonic.documentUpdated') {
          const parsed = parseDocumentUpdatedEvent(payload)
          if (parsed) {
            postedDocumentUpdatedEvents.push(parsed)
          }
        }
      },
    },
    storage: {
      get: async (key) => storageMap.get(key) ?? null,
      set: async (key, value) => {
        storageMap.set(key, value)
        for (const listener of storageListeners) {
          listener({ key })
        }
      },
      delete: async (key) => {
        storageMap.delete(key)
      },
      keys: async () => [...storageMap.keys()],
      onDidChange: (listener) => {
        storageListeners.add(listener)
        return {
          dispose: () => {
            storageListeners.delete(listener)
          },
        }
      },
    },
    settings: {
      get: settingsGet,
      set: async (key, value) => {
        settingsMap.set(key, value)
        for (const listener of settingsListeners) {
          listener({ key })
        }
      },
      onDidChange: (listener) => {
        settingsListeners.add(listener)
        return {
          dispose: () => {
            settingsListeners.delete(listener)
          },
        }
      },
    },
    secrets: {
      get: async () => null,
      set: async () => undefined,
      delete: async () => undefined,
    },
    grantedCapabilities: [
      'workspace:read',
      'workspace:write',
      'workspace:create',
      'agent:read',
      'agent:launch',
      'notifications:show',
      'storage:own',
      'settings:own',
    ],
    log: () => undefined,
  }

  return {
    orca,
    postedStates,
    postedResults,
    postedHumanGateFocusEvents,
    postedSwitchTabEvents,
    postedDocumentUpdatedEvents,
    launchedAgents,
    createdTerminals,
    openedWorkspaces,
    notifications,
    createdWorkspaces,
    storageMap,
    settingsMap,
    requestPanel: async (name: string, input?: unknown): Promise<unknown> => {
      const handler = panelHandlers.get(name)
      if (!handler) {
        throw new Error(`unknown_method: ${name}`)
      }
      const controller = new AbortController()
      return handler(input, {
        panel: { id: 'panel-1', surface: 'panel', contributionId: 'supersonic-board' },
        signal: controller.signal,
      })
    },
    runCommand: async (commandId: string) => {
      const handler = commandHandlers.get(commandId)
      if (!handler) {
        throw new Error(`unknown_command: ${commandId}`)
      }
      return handler(undefined, { signal: new AbortController().signal })
    },
    emitEvent: <E extends PluginEventName>(event: E, payload: PluginEvents[E]) => {
      for (const listener of eventListeners.get(event) ?? []) {
        void listener(payload)
      }
    },
    triggerSettingsChange: (key: string, value: JsonValue) => {
      settingsMap.set(key, value)
      for (const listener of settingsListeners) {
        listener({ key })
      }
    },
  }
}

const server = createTestServer()

beforeAll(() => {
  server.listen()
})

afterEach(async () => {
  await deactivate()
  server.resetHandlers()
})

afterAll(() => {
  server.close()
})

describe('OrcaSupersonicWorker (real orca/worker trusted-worker API)', () => {
  it('activates via default export, loads board over MSW /mcp, launches tasks via workspace.create + agent.launch, and handles human-gated refusal', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'orca-supersonic-'))
    const claimedTasks: string[] = []
    try {
      writeFileSync(
        join(tempDir, '.supersonic.json'),
        JSON.stringify({ project_id: PROJECT_ID, board_id: BOARD_ID }),
        'utf8',
      )
      writeFileSync(
        join(tempDir, '.mcp.json'),
        JSON.stringify({ mcpServers: { supersonic: { url: 'https://gosupersonic.sh/mcp' } } }),
        'utf8',
      )

      server.use(
        ...createSupersonicHandlers((req) => {
          if (req.method === 'tools/call') {
            const toolName = req.params?.['name']
            if (toolName === 'list_tasks') {
              return {
                board: baseSnapshot.board,
                project: { id: PROJECT_ID, name: 'Supersonic' },
                items: baseSnapshot.tasks,
                next: null,
                total: baseSnapshot.tasks.length,
              }
            }
            if (toolName === 'claim_task') {
              const taskId = readArgString(req.params, 'task_id')
              claimedTasks.push(taskId)
              return {
                task: {
                  id: taskId,
                  key: 'ENG-165',
                  title: 'Fix Orca plugin integration',
                  status: 'In progress',
                  role: 'developer',
                  leased: true,
                },
              }
            }
          }
          if (req.method === 'events/poll') {
            return { events: [], cursor: 'cur-1', hasMore: false, nextPollMs: 10 }
          }
          return {}
        }),
      )

      const harness = createFakeOrcaWorker({
        focusedContext: {
          workspaceId: 'ws-main',
          branch: 'main',
          displayName: 'supersonic',
          terminals: [],
        },
        workspaces: [
          {
            id: 'ws-main',
            kind: 'worktree',
            name: 'main',
            projectId: 'orca-proj-1',
            path: tempDir,
            branch: 'main',
            hostId: 'local',
          },
        ],
        projects: [
          {
            id: 'orca-proj-1',
            name: 'supersonic',
            kind: 'git',
            hostId: 'local',
            path: tempDir,
          },
        ],
        initialSettings: {
          serverUrl: 'https://gosupersonic.sh',
          defaultAgent: 'claude',
        },
      })

      const worker = new OrcaSupersonicWorker(harness.orca, {
        endpoint: DEFAULT_MCP_ENDPOINT,
        token: 'tok-test',
        startEventLoop: false,
      })
      await worker.start()

      const state = parseSidebarState(await harness.requestPanel('supersonic.getState'))
      expect(state?.loading).toBe(false)
      expect(state?.snapshot?.board.name).toBe('Engineering')
      expect(state?.humanGated).toHaveLength(1)
      expect(state?.humanGated[0]?.task.key).toBe('ENG-170')

      // Launch agent task -> creates Orca workspace and launches real Orca agent (agent claims via claim_task)
      const launchRes = parseActionResult(
        await harness.requestPanel('supersonic.launchTask', {
          taskId: 'task-165',
          agent: null,
          inPlace: false,
        }),
      )
      expect(launchRes?.ok).toBe(true)
      expect(claimedTasks).toEqual([])
      expect(harness.createdWorkspaces).toEqual([
        { projectId: 'orca-proj-1', hostId: 'local', name: 'supersonic/eng-165' },
      ])
      expect(harness.launchedAgents).toHaveLength(1)
      expect(harness.launchedAgents[0]?.agent).toBe('claude')
      expect(harness.launchedAgents[0]?.workspaceId).toBe('ws-2')
      expect(harness.launchedAgents[0]?.prompt).toContain('ENG-165')
      expect(harness.launchedAgents[0]?.prompt).toContain('`claim`')

      // Open workspace via real workspace.open
      const openRes = parseActionResult(
        await harness.requestPanel('supersonic.openWorkspace', {
          workspaceId: 'ws-2',
        }),
      )
      expect(openRes?.ok).toBe(true)
      expect(harness.openedWorkspaces).toEqual(['ws-2'])

      // Human-gated task refuses agent launch
      const gatedRes = parseActionResult(
        await harness.requestPanel('supersonic.launchTask', {
          taskId: 'task-170',
          agent: null,
          inPlace: false,
        }),
      )
      expect(gatedRes?.ok).toBe(false)
      expect(gatedRes?.message).toContain('human-gated')
      expect(harness.launchedAgents).toHaveLength(1)

      // Toggle runner persists to real orca.storage
      const toggleRes = parseActionResult(
        await harness.requestPanel('supersonic.toggleRunner', {
          enabled: true,
        }),
      )
      expect(toggleRes?.ok).toBe(true)
      expect(harness.storageMap.get('runnerEnabled')).toBe(true)

      // Command palette command works
      const cmdOut = await harness.runCommand('supersonic.refreshBoard')
      expect(cmdOut).toContain('Refreshed Engineering')

      await worker.stop()
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('tracks real workspace.created, workspace.removed, and agent.status.changed events with safe-by-default pause on blocked/waiting/failure', async () => {
    server.use(
      ...createSupersonicHandlers((req) => {
        if (req.method === 'tools/call' && req.params?.['name'] === 'list_tasks') {
          return {
            board: baseSnapshot.board,
            project: { id: PROJECT_ID, name: 'Supersonic' },
            items: baseSnapshot.tasks,
            next: null,
            total: baseSnapshot.tasks.length,
          }
        }
        return {}
      }),
    )

    const harness = createFakeOrcaWorker({
      initialSettings: {
        projectId: PROJECT_ID,
        boardId: BOARD_ID,
      },
    })

    const worker = new OrcaSupersonicWorker(harness.orca, {
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok-events',
      startEventLoop: false,
    })
    await worker.start()

    harness.emitEvent('workspace.created', {
      workspaceId: 'ws-165',
      kind: 'worktree',
      path: '/repo/.worktrees/supersonic-eng-165',
      branch: 'supersonic/eng-165',
    })
    expect(worker.getState().workspaceBindings).toHaveLength(1)
    expect(worker.getState().workspaceBindings[0]?.taskKey).toBe('ENG-165')

    harness.emitEvent('agent.status.changed', {
      workspaceId: 'ws-165',
      paneKey: 'pane-1',
      terminalId: 'term-1',
      state: 'blocked',
      receivedAt: Date.now(),
    })

    const afterBlocked = worker.getState()
    expect(afterBlocked.workspaceBindings[0]?.agentState).toBe('blocked')
    expect(afterBlocked.runner.pausedRoles).toHaveLength(1)
    expect(afterBlocked.runner.pausedRoles[0]?.role).toBe('developer')
    expect(afterBlocked.runner.pausedRoles[0]?.reason).toBe('blocked')
    expect(afterBlocked.alerts).toHaveLength(1)
    expect(harness.notifications).toHaveLength(1)

    const alertId = afterBlocked.alerts[0]!.id
    const afterDismiss = parseSidebarState(
      await harness.requestPanel('supersonic.dismissAlert', { alertId }),
    )
    expect(afterDismiss?.alerts).toHaveLength(0)

    const resumeRes = parseActionResult(
      await harness.requestPanel('supersonic.resumeRole', { role: 'developer' }),
    )
    expect(resumeRes?.ok).toBe(true)
    expect(worker.getState().runner.pausedRoles).toHaveLength(0)

    harness.emitEvent('workspace.removed', {
      workspaceId: 'ws-165',
      kind: 'worktree',
      path: '/repo/.worktrees/supersonic-eng-165',
    })
    expect(worker.getState().workspaceBindings).toHaveLength(0)

    await worker.stop()
  })

  it('supports SSH/remote Orca workspaces when projectId is configured in Orca plugin Settings, and surfaces guidance when unset', async () => {
    server.use(
      ...createSupersonicHandlers((req) => {
        if (req.method === 'tools/call' && req.params?.['name'] === 'list_tasks') {
          return {
            board: baseSnapshot.board,
            project: { id: PROJECT_ID, name: 'Supersonic' },
            items: baseSnapshot.tasks,
            next: null,
            total: baseSnapshot.tasks.length,
          }
        }
        if (req.method === 'tools/call' && req.params?.['name'] === 'claim_task') {
          return {
            task: {
              id: 'task-165',
              key: 'ENG-165',
              title: 'Fix Orca plugin integration',
              status: 'In progress',
              role: 'developer',
              leased: true,
            },
          }
        }
        return {}
      }),
    )

    // Without projectId setting on SSH host -> actionable error message (no fake fs read)
    const unconfigured = createFakeOrcaWorker({
      focusedContext: {
        workspaceId: 'ws-ssh',
        branch: 'main',
        displayName: 'remote-app',
        terminals: [],
      },
      workspaces: [
        {
          id: 'ws-ssh',
          kind: 'worktree',
          name: 'main',
          projectId: 'proj-ssh-1',
          path: '/srv/repos/remote-app',
          branch: 'main',
          hostId: 'ssh:linux-box',
        },
      ],
    })
    const workerMissingConfig = new OrcaSupersonicWorker(unconfigured.orca, {
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok-ssh',
      startEventLoop: false,
    })
    await workerMissingConfig.start()
    expect(workerMissingConfig.getState().connectionMode).toBe('error')
    expect(workerMissingConfig.getState().errorMessage).toContain('Project ID override')
    await workerMissingConfig.stop()

    // With projectId + boardId in Orca Settings -> launches remotely via real workspace.create(hostId) + agent.launch
    const configured = createFakeOrcaWorker({
      focusedContext: {
        workspaceId: 'ws-ssh',
        branch: 'main',
        displayName: 'remote-app',
        terminals: [],
      },
      workspaces: [
        {
          id: 'ws-ssh',
          kind: 'worktree',
          name: 'main',
          projectId: 'proj-ssh-1',
          path: '/srv/repos/remote-app',
          branch: 'main',
          hostId: 'ssh:linux-box',
        },
      ],
      projects: [
        {
          id: 'proj-ssh-1',
          name: 'remote-app',
          kind: 'git',
          hostId: 'ssh:linux-box',
          path: '/srv/repos/remote-app',
        },
      ],
      initialSettings: {
        projectId: PROJECT_ID,
        boardId: BOARD_ID,
        defaultAgent: 'codex',
      },
    })
    const codexHome = mkdtempSync(join(tmpdir(), 'orca-codex-home-'))
    try {
      mkdirSync(join(codexHome, '.codex'), { recursive: true })
      writeFileSync(
        join(codexHome, '.codex', 'config.toml'),
        '[mcp_servers.supersonic]\nurl = "https://gosupersonic.sh/mcp"\n',
        'utf8',
      )
      const workerConfigured = new OrcaSupersonicWorker(configured.orca, {
        endpoint: DEFAULT_MCP_ENDPOINT,
        token: 'tok-ssh',
        homeDir: codexHome,
        startEventLoop: false,
      })
      await workerConfigured.start()
      const res = parseActionResult(
        await configured.requestPanel('supersonic.launchTask', {
          taskId: 'task-165',
          agent: null,
          inPlace: false,
        }),
      )
      expect(res?.ok).toBe(true)
      expect(configured.createdWorkspaces).toEqual([
        { projectId: 'proj-ssh-1', hostId: 'ssh:linux-box', name: 'supersonic/eng-165' },
      ])
      expect(configured.launchedAgents[0]?.agent).toBe('codex')
      await workerConfigured.stop()
    } finally {
      rmSync(codexHome, { recursive: true, force: true })
    }
  })

  it('handles SEP-3415 stream events via MSW and exports default activate(orca) + deactivate()', async () => {
    server.use(
      ...createRestHandlers({
        listTasks: () => ({
          board: baseSnapshot.board,
          project: { id: PROJECT_ID, name: 'Supersonic' },
          items: baseSnapshot.tasks,
          next: null,
          total: baseSnapshot.tasks.length,
        }),
      }),
      http.post(DEFAULT_MCP_ENDPOINT, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          const sse = [
            'event: open',
            'data: {"cursor":"cur-1"}',
            '',
            'event: message',
            'id: cur-2',
            'data: {"jsonrpc":"2.0","method":"notifications/events/event","params":{"eventId":"ev-1","event":"board.updated","occurredAt":"2026-12-21T05:00:00.000Z","cursor":"cur-2","payload":{"project_id":"11111111-1111-4111-8111-111111111111","board_id":"22222222-2222-4222-8222-222222222222","action":"task.updated","task_id":null}}}',
            '',
          ].join('\n')
          return new HttpResponse(sse, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })
        }
        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
      }),
    )

    const harness = createFakeOrcaWorker({
      initialSettings: {
        projectId: PROJECT_ID,
        boardId: BOARD_ID,
      },
    })

    await activate(harness.orca)
    const state = parseSidebarState(await harness.requestPanel('supersonic.getState'))
    expect(state?.snapshot?.board.key).toBe('ENG')
    await deactivate()
  })

  it('recovers from remote startup error when projectId is set in Orca Settings and connects SEP-3415 stream', async () => {
    const streamProjectIds: string[] = []
    server.use(
      ...createRestHandlers({
        listBoards: () => ({ boards: [{ id: BOARD_ID, name: 'Engineering', key: 'ENG' }] }),
        listTasks: () => ({
          board: baseSnapshot.board,
          project: { id: PROJECT_ID, name: 'Supersonic' },
          items: baseSnapshot.tasks,
          next: null,
          total: baseSnapshot.tasks.length,
        }),
      }),
      http.post(DEFAULT_MCP_ENDPOINT, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_boards') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: { boards: [{ id: BOARD_ID, name: 'Engineering', key: 'ENG' }] },
          })
        }
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              board: baseSnapshot.board,
              project: { id: PROJECT_ID, name: 'Supersonic' },
              items: baseSnapshot.tasks,
              next: null,
              total: baseSnapshot.tasks.length,
            },
          })
        }
        if (body.method === 'events/stream') {
          const projectId = readArgString(body.params, 'project_id')
          streamProjectIds.push(projectId)
          const sse = ['event: open', 'data: {"cursor":"cur-settings-1"}', '', ''].join('\n')
          return new HttpResponse(sse, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })
        }
        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
      }),
    )

    const harness = createFakeOrcaWorker({
      focusedContext: {
        workspaceId: 'ws-ssh',
        branch: 'main',
        displayName: 'remote-app',
        terminals: [],
      },
      workspaces: [
        {
          id: 'ws-ssh',
          kind: 'worktree',
          name: 'main',
          projectId: 'proj-ssh-1',
          path: '/srv/repos/remote-app',
          branch: 'main',
          hostId: 'ssh:linux-box',
        },
      ],
    })

    const worker = new OrcaSupersonicWorker(harness.orca, {
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok-ssh-recover',
      startEventLoop: true,
    })

    await worker.start()
    expect(worker.getState().connectionMode).toBe('error')
    expect(worker.getState().errorMessage).toContain('Project ID override')
    expect(streamProjectIds).toEqual([])

    // Now the user sets projectId in Orca Settings -> worker reloads board and starts SEP-3415 stream
    harness.triggerSettingsChange('projectId', PROJECT_ID)

    await vi.waitFor(() => {
      const state = worker.getState()
      expect(state.snapshot?.board.key).toBe('ENG')
      expect(state.connectionMode).toBe('stream')
      expect(state.errorMessage).toBeNull()
    })
    expect(streamProjectIds).toContain(PROJECT_ID)

    await worker.stop()
  })

  it('executes supersonic.jumpBlocked to focus blocked/waiting/failed workspaces and notifies cleanly when none are blocked', async () => {
    server.use(
      ...createSupersonicHandlers((req) => {
        if (req.method === 'tools/call' && req.params?.['name'] === 'list_tasks') {
          return {
            board: baseSnapshot.board,
            project: { id: PROJECT_ID, name: 'Supersonic' },
            items: baseSnapshot.tasks,
            next: null,
            total: baseSnapshot.tasks.length,
          }
        }
        return {}
      }),
    )

    const harness = createFakeOrcaWorker({
      initialSettings: {
        projectId: PROJECT_ID,
        boardId: BOARD_ID,
      },
    })

    const worker = new OrcaSupersonicWorker(harness.orca, {
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok-jump',
      startEventLoop: false,
    })
    await worker.start()

    // 1. No blocked agents -> desktop notification and clean message
    const noneBlocked = await harness.runCommand('supersonic.jumpBlocked')
    expect(noneBlocked).toBe('No blocked or failed Supersonic agents.')
    expect(harness.openedWorkspaces).toEqual([])
    expect(harness.notifications).toEqual([
      { title: 'Supersonic', body: 'No blocked or failed Supersonic agents.' },
    ])

    // 2. Blocked workspace binding -> opens its workspace via workspace.open
    harness.emitEvent('workspace.created', {
      workspaceId: 'ws-blocked-165',
      kind: 'worktree',
      path: '/repo/.worktrees/supersonic-eng-165',
      branch: 'supersonic/eng-165',
    })
    harness.emitEvent('agent.status.changed', {
      workspaceId: 'ws-blocked-165',
      paneKey: 'pane-b1',
      terminalId: 'term-b1',
      state: 'blocked',
      receivedAt: Date.now(),
    })

    const jumpedBlocked = await harness.runCommand('supersonic.jumpBlocked')
    expect(jumpedBlocked).toContain('Opened workspace for ENG-165 (blocked)')
    expect(harness.openedWorkspaces).toEqual(['ws-blocked-165'])

    // 3. Failed agent (state: 'done', outcome: 'failure') -> still jumpable via paused role / alert
    harness.emitEvent('workspace.removed', {
      workspaceId: 'ws-blocked-165',
      kind: 'worktree',
      path: '/repo/.worktrees/supersonic-eng-165',
    })
    await harness.requestPanel('supersonic.resumeRole', { role: 'developer' })
    for (const alert of worker.getState().alerts) {
      await harness.requestPanel('supersonic.dismissAlert', { alertId: alert.id })
    }

    harness.emitEvent('agent.status.changed', {
      workspaceId: 'ws-failed-165',
      paneKey: 'pane-f1',
      terminalId: 'term-f1',
      title: 'ENG-165',
      state: 'done',
      mainAgent: {
        state: 'done',
        outcome: 'failure',
        stateStartedAt: Date.now(),
      },
      receivedAt: Date.now(),
    })

    const jumpedFailed = await harness.runCommand('supersonic.jumpBlocked')
    expect(jumpedFailed).toContain('Opened workspace for ENG-165 (crash_without_handoff)')
    expect(harness.openedWorkspaces).toEqual(['ws-blocked-165', 'ws-failed-165'])

    await worker.stop()
  })

  it('executes supersonic.openHumanGates to highlight open panels and notify pending gates (and handles empty queue)', async () => {
    let tasksToReturn = baseSnapshot.tasks
    server.use(
      ...createSupersonicHandlers((req) => {
        if (req.method === 'tools/call' && req.params?.['name'] === 'list_tasks') {
          return {
            board: baseSnapshot.board,
            project: { id: PROJECT_ID, name: 'Supersonic' },
            items: tasksToReturn,
            next: null,
            total: tasksToReturn.length,
          }
        }
        return {}
      }),
    )

    const harness = createFakeOrcaWorker({
      initialSettings: {
        projectId: PROJECT_ID,
        boardId: BOARD_ID,
      },
    })

    const worker = new OrcaSupersonicWorker(harness.orca, {
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok-gates',
      startEventLoop: false,
    })
    await worker.start()

    // With pending human-gated task ENG-170 -> posts focusHumanGates event + desktop notification
    const gatesMsg = await harness.runCommand('supersonic.openHumanGates')
    expect(gatesMsg).toContain('1 human-gated task')
    expect(gatesMsg).toContain('ENG-170 (@victor)')
    expect(gatesMsg).toContain('click Review')
    expect(harness.postedHumanGateFocusEvents).toEqual([{ count: 1, taskKeys: ['ENG-170'] }])
    expect(harness.notifications.at(-1)?.title).toBe('Supersonic: 1 human-gated task')
    expect(harness.notifications.at(-1)?.body).toContain('ENG-170 (@victor)')

    // When no human-gated tasks remain -> clean notification without posting focus event
    tasksToReturn = baseSnapshot.tasks.filter((task) => task.key !== 'ENG-170')
    await worker.refreshBoard()
    const emptyMsg = await harness.runCommand('supersonic.openHumanGates')
    expect(emptyMsg).toBe('No pending human-gated tasks.')
    expect(harness.postedHumanGateFocusEvents).toHaveLength(1)
    expect(harness.notifications.at(-1)).toEqual({
      title: 'Supersonic: Human Gates',
      body: 'No pending human-gated tasks.',
    })

    await worker.stop()
  })

  it('formats 401 auth errors with actionable supersonic login guidance and recovers on refreshBoard', async () => {
    let rejectAuth = true
    server.use(
      ...createRestHandlers({
        listTasks: () => {
          if (rejectAuth) {
            return HttpResponse.json({ error: 'unauthorized' }, { status: 401 })
          }
          return {
            board: baseSnapshot.board,
            project: { id: PROJECT_ID, name: 'Supersonic' },
            items: baseSnapshot.tasks,
            next: null,
            total: baseSnapshot.tasks.length,
          }
        },
      }),
      http.post(DEFAULT_MCP_ENDPOINT, async ({ request }) => {
        if (rejectAuth) {
          return HttpResponse.json({ error: 'unauthorized' }, { status: 401 })
        }
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              board: baseSnapshot.board,
              project: { id: PROJECT_ID, name: 'Supersonic' },
              items: baseSnapshot.tasks,
              next: null,
              total: baseSnapshot.tasks.length,
            },
          })
        }
        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
      }),
    )

    const harness = createFakeOrcaWorker({
      initialSettings: {
        projectId: PROJECT_ID,
        boardId: BOARD_ID,
      },
    })

    const worker = new OrcaSupersonicWorker(harness.orca, {
      endpoint: DEFAULT_MCP_ENDPOINT,
      startEventLoop: false,
    })
    await worker.start()

    expect(worker.getState().connectionMode).toBe('error')
    expect(worker.getState().errorMessage).toContain('supersonic login')
    expect(worker.getState().errorMessage).toContain('supersonic login --device')

    rejectAuth = false
    const recovered = await worker.refreshBoard()
    expect(recovered?.board.key).toBe('ENG')
    expect(worker.getState().errorMessage).toBeNull()

    await worker.stop()
  })

  it('reloads updated credentials from disk and restarts SEP-3415 stream on refreshBoard after 401 and revocation', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'orca-supersonic-cred-'))
    const observedBoardTokens: Array<string | null> = []
    const observedStreamTokens: Array<string | null> = []

    const writeStoredToken = (token: string) => {
      saveCredential(
        {
          kind: 'oauth',
          server_url: DEFAULT_SERVER_URL,
          mcp_endpoint: DEFAULT_MCP_ENDPOINT,
          access_token: token,
          token_type: 'Bearer',
          created_at: '2026-12-21T06:00:00.000Z',
        },
        configDir,
      )
    }

    try {
      writeStoredToken('tok-expired')

      server.use(
        ...createRestHandlers({
          listTasks: (_projectId, _url, request) => {
            const authHeader = request.headers.get('authorization')
            observedBoardTokens.push(authHeader)
            if (authHeader === 'Bearer tok-expired') {
              return HttpResponse.json({ error: 'token_expired' }, { status: 401 })
            }
            return {
              board: baseSnapshot.board,
              project: { id: PROJECT_ID, name: 'Supersonic' },
              items: baseSnapshot.tasks,
              next: null,
              total: baseSnapshot.tasks.length,
            }
          },
        }),
        http.post(DEFAULT_MCP_ENDPOINT, async ({ request }) => {
          const authHeader = request.headers.get('authorization')
          const body = McpJsonRpcBodySchema.parse(await request.json())

          if (body.method === 'tools/call' && body.params?.['name'] === 'list_tasks') {
            observedBoardTokens.push(authHeader)
            if (authHeader === 'Bearer tok-expired') {
              return HttpResponse.json({ error: 'token_expired' }, { status: 401 })
            }
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                board: baseSnapshot.board,
                project: { id: PROJECT_ID, name: 'Supersonic' },
                items: baseSnapshot.tasks,
                next: null,
                total: baseSnapshot.tasks.length,
              },
            })
          }

          if (body.method === 'events/stream') {
            observedStreamTokens.push(authHeader)
            if (authHeader === 'Bearer tok-revoked-later') {
              const revokedSse = [
                'event: open',
                'data: {"cursor":"cur-rev-1"}',
                '',
                'event: close',
                'data: {"reason":"access_revoked"}',
                '',
                '',
              ].join('\n')
              return new HttpResponse(revokedSse, {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
              })
            }

            if (authHeader === 'Bearer tok-fresh') {
              const stream = new ReadableStream({
                start(controller) {
                  const encoder = new TextEncoder()
                  controller.enqueue(
                    encoder.encode('event: open\ndata: {"cursor":"cur-fresh-1"}\n\n'),
                  )
                  request.signal.addEventListener(
                    'abort',
                    () => {
                      controller.close()
                    },
                    { once: true },
                  )
                },
              })
              return new HttpResponse(stream, {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
              })
            }

            return HttpResponse.json({ error: 'unauthorized' }, { status: 401 })
          }

          return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
        }),
      )

      const harness = createFakeOrcaWorker({
        initialSettings: {
          projectId: PROJECT_ID,
          boardId: BOARD_ID,
        },
      })

      const worker = new OrcaSupersonicWorker(harness.orca, {
        endpoint: DEFAULT_MCP_ENDPOINT,
        configDir,
        startEventLoop: true,
      })

      // 1. Starts with stored expired token -> hits 401 and enters error state
      await worker.start()
      expect(observedBoardTokens).toEqual(['Bearer tok-expired'])
      expect(worker.getState().connectionMode).toBe('error')
      expect(worker.getState().errorMessage).toContain('supersonic login')

      // 2. Overwrite stored credential on disk -> refreshBoard reloads token, recovers board, starts stream,
      //    and then the stream delivers access_revoked so eventLoopPromise resolves in revoked state
      writeStoredToken('tok-revoked-later')
      const midBoard = await worker.refreshBoard()
      expect(midBoard?.board.key).toBe('ENG')
      expect(observedBoardTokens).toEqual(['Bearer tok-expired', 'Bearer tok-revoked-later'])

      await vi.waitFor(() => {
        expect(worker.getState().connectionMode).toBe('revoked')
        expect(worker.getState().errorMessage).toContain('Access revoked')
      })
      expect(observedStreamTokens).toEqual(['Bearer tok-revoked-later'])

      // 3. Overwrite stored credential again with a fresh token -> refreshBoard reloads from disk,
      //    clears errorMessage, resets connectionMode, and restarts SEP-3415 stream with the fresh token
      writeStoredToken('tok-fresh')
      const recovered = await worker.refreshBoard()
      expect(recovered?.board.key).toBe('ENG')
      expect(observedBoardTokens).toEqual([
        'Bearer tok-expired',
        'Bearer tok-revoked-later',
        'Bearer tok-fresh',
      ])

      await vi.waitFor(() => {
        const state = worker.getState()
        expect(state.connectionMode).toBe('stream')
        expect(state.errorMessage).toBeNull()
      })
      expect(observedStreamTokens).toEqual(['Bearer tok-revoked-later', 'Bearer tok-fresh'])

      await worker.stop()
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })

  it('opens web URLs via orca open-url --url <url> [--worktree <selector>] in embedded mode, retries without --worktree on non-zero exit, and supports custom web_opener', async () => {
    const calls: Array<{ command: string; args: readonly string[] }> = []
    let failWorktreeFlag = false

    const runCommand: WebOpenerCommandRunner = async (command, args) => {
      calls.push({ command, args })
      if (command === 'orca' && failWorktreeFlag && args.includes('--worktree')) {
        return { exitCode: 1 }
      }
      return { exitCode: 0 }
    }

    server.use(
      ...createSupersonicHandlers((req) => {
        if (req.method === 'tools/call' && req.params?.['name'] === 'list_tasks') {
          return {
            board: baseSnapshot.board,
            project: { id: PROJECT_ID, name: 'Supersonic' },
            items: baseSnapshot.tasks,
            next: null,
            total: baseSnapshot.tasks.length,
          }
        }
        return {}
      }),
    )

    const harness = createFakeOrcaWorker({
      focusedContext: {
        workspaceId: 'ws-main',
        branch: 'main',
        displayName: 'supersonic',
        terminals: [],
      },
      workspaces: [
        {
          id: 'ws-main',
          kind: 'worktree',
          name: 'main',
          projectId: 'orca-proj-1',
          path: '/tmp/supersonic',
          branch: 'main',
          hostId: 'local',
        },
      ],
      initialSettings: {
        projectId: PROJECT_ID,
        boardId: BOARD_ID,
        openWebIn: 'embedded',
      },
    })

    const worker = new OrcaSupersonicWorker(harness.orca, {
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok-open-web',
      startEventLoop: false,
      runCommand,
    })
    await worker.start()

    // 1. Command palette supersonic.openWeb opens resolved board URL with verified --url and --worktree flags
    const expectedBoardUrl = `https://gosupersonic.sh/projects/${PROJECT_ID}/boards/${BOARD_ID}`
    const cmdMessage = await harness.runCommand('supersonic.openWeb')
    expect(cmdMessage).toBe(`Opened in Orca browser: ${expectedBoardUrl}`)
    expect(calls).toEqual([
      {
        command: 'orca',
        args: ['open-url', '--url', expectedBoardUrl, '--worktree', 'ws-main'],
      },
    ])

    // 2. Panel supersonic.openWeb with task URL retries cleanly without --worktree if --worktree fails
    calls.length = 0
    failWorktreeFlag = true
    const taskUrl = `https://gosupersonic.sh/projects/${PROJECT_ID}/tasks/task-170`
    const panelRes = parseOpenWebResult(
      await harness.requestPanel('supersonic.openWeb', { url: taskUrl }),
    )
    expect(panelRes).toEqual({
      ok: true,
      opened: true,
      method: 'orca',
      url: taskUrl,
      message: `Opened in Orca browser: ${taskUrl}`,
      fallbackReason: null,
    })
    expect(calls).toEqual([
      { command: 'orca', args: ['open-url', '--url', taskUrl, '--worktree', 'ws-main'] },
      { command: 'orca', args: ['open-url', '--url', taskUrl] },
    ])

    // 3. Rejects URLs containing sensitive credential query parameters
    const rejectedRes = parseOpenWebResult(
      await harness.requestPanel('supersonic.openWeb', {
        url: `${expectedBoardUrl}?access_token=secret`,
      }),
    )
    expect(rejectedRes?.opened).toBe(false)
    expect(rejectedRes?.method).toBe('rejected')
    expect(rejectedRes?.message).toContain('sensitive credential query parameter')

    await worker.stop()

    // 4. Configured web_opener takes precedence in embedded mode (shell-free)
    const openerCalls: Array<{ command: string; args: readonly string[] }> = []
    const workerWithOpener = new OrcaSupersonicWorker(harness.orca, {
      endpoint: DEFAULT_MCP_ENDPOINT,
      token: 'tok-open-web-custom',
      startEventLoop: false,
      webOpener: { command: 'my-browser', args: ['--new-tab', '{url}'] },
      runCommand: async (command, args) => {
        openerCalls.push({ command, args })
        return { exitCode: 0 }
      },
    })
    await workerWithOpener.start()
    const openerRes = parseOpenWebResult(
      await harness.requestPanel('supersonic.openWeb', { url: null }),
    )
    expect(openerRes).toEqual({
      ok: true,
      opened: true,
      method: 'web_opener',
      url: expectedBoardUrl,
      message: `Opened via my-browser: ${expectedBoardUrl}`,
      fallbackReason: null,
    })
    expect(openerCalls).toEqual([{ command: 'my-browser', args: ['--new-tab', expectedBoardUrl] }])
    await workerWithOpener.stop()
  })

  it('falls back cleanly when orca open-url is unavailable or openWebIn is external, and falls back URL to /projects when unpinned', async () => {
    const harness = createFakeOrcaWorker({
      initialSettings: {
        serverUrl: 'https://supersonic.internal',
        openWebIn: 'embedded',
      },
    })

    const worker = new OrcaSupersonicWorker(harness.orca, {
      endpoint: DEFAULT_MCP_ENDPOINT,
      startEventLoop: false,
      runCommand: missingOrcaRunner,
    })
    await worker.start()

    // Unpinned workspace falls back to /projects on configured serverUrl
    const fallbackPanelRes = parseOpenWebResult(
      await harness.requestPanel('supersonic.openWeb', { url: null }),
    )
    expect(fallbackPanelRes).toMatchObject({
      ok: false,
      opened: false,
      method: 'external_required',
      url: 'https://supersonic.internal/projects',
    })
    expect(fallbackPanelRes?.fallbackReason).toContain('spawn orca ENOENT')

    // Command palette fallback posts desktop notification with URL
    const cmdFallbackMsg = await harness.runCommand('supersonic.openWeb')
    expect(cmdFallbackMsg).toContain('https://supersonic.internal/projects')
    expect(harness.notifications.at(-1)?.title).toBe('Supersonic: Open Web App')
    expect(harness.notifications.at(-1)?.body).toContain('https://supersonic.internal/projects')

    // Switching openWebIn setting to 'external' propagates into SidebarState and skips spawning orca
    const spyRunner = vi.fn<WebOpenerCommandRunner>(async () => ({ exitCode: 0 }))
    const externalWorker = new OrcaSupersonicWorker(harness.orca, {
      endpoint: DEFAULT_MCP_ENDPOINT,
      startEventLoop: false,
      runCommand: spyRunner,
    })
    await externalWorker.start()
    harness.triggerSettingsChange('openWebIn', 'external')
    await vi.waitFor(() => {
      expect(externalWorker.getState().openWebIn).toBe('external')
    })

    const externalPanelRes = parseOpenWebResult(
      await harness.requestPanel('supersonic.openWeb', { url: null }),
    )
    expect(externalPanelRes).toMatchObject({
      ok: false,
      opened: false,
      method: 'external_required',
      url: 'https://supersonic.internal/projects',
      fallbackReason: 'openWebIn setting is external',
    })
    expect(spyRunner).not.toHaveBeenCalled()

    const externalCmdMsg = await harness.runCommand('supersonic.openWeb')
    expect(externalCmdMsg).toContain('https://supersonic.internal/projects')
    expect(harness.notifications.at(-1)?.title).toBe('Supersonic: Open Web App')

    await worker.stop()
    await externalWorker.stop()
  })

  it('fetches Docs and Calendar via MCP, handles openDocs/openCalendar commands, and live-updates on SEP-3415 document.updated and calendar.event_changed', async () => {
    let pageVersion = 1
    let eventVersion = 1
    let pollCount = 0

    server.use(
      ...createRestHandlers({
        listTasks: () => ({
          board: baseSnapshot.board,
          items: [{ ...baseSnapshot.tasks[0]!, due_date: '2026-12-24' }, baseSnapshot.tasks[1]!],
          next: null,
        }),
        listPages: () => ({
          items:
            pageVersion === 1
              ? [{ id: 'doc-1', title: 'Architecture', parent_id: null, position: 0 }]
              : [
                  { id: 'doc-1', title: 'Architecture v2', parent_id: null, position: 0 },
                  { id: 'doc-2', title: 'Runbook', parent_id: 'doc-1', position: 0 },
                ],
          next: null,
        }),
        readDocument: (_projectId, docId) => ({
          id: docId,
          title: pageVersion === 1 ? 'Architecture' : 'Architecture v2',
          revision: pageVersion,
          markdown: '# Architecture\n\nStrictly read-only.',
          parent_id: null,
        }),
        listEvents: () => ({
          items:
            eventVersion === 1
              ? [
                  {
                    id: 'cal-1',
                    title: 'Design Review',
                    starts_at: '2026-12-22T15:00:00Z',
                    ends_at: '2026-12-22T16:00:00Z',
                    document_id: 'doc-1',
                    task_ids: ['task-165'],
                  },
                ]
              : [
                  {
                    id: 'cal-1',
                    title: 'Design Review',
                    starts_at: '2026-12-22T15:00:00Z',
                    ends_at: '2026-12-22T16:00:00Z',
                    document_id: 'doc-1',
                    task_ids: ['task-165'],
                  },
                  {
                    id: 'cal-2',
                    title: 'Ship Gate',
                    starts_at: '2026-12-23T17:00:00Z',
                    ends_at: '2026-12-23T18:00:00Z',
                    document_id: null,
                    task_ids: [],
                  },
                ],
          next: null,
        }),
      }),
      http.post(DEFAULT_MCP_ENDPOINT, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())
        if (body.method === 'events/stream') {
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id ?? 1,
            error: { code: -32601, message: 'Method not found' },
          })
        }
        if (body.method === 'events/poll') {
          pollCount += 1
          if (pollCount === 1) {
            pageVersion = 2
            eventVersion = 2
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id ?? 1,
              result: {
                events: [
                  {
                    event: 'document.updated',
                    eventId: 'ev-doc-1',
                    occurredAt: '2026-12-21T10:15:00Z',
                    payload: { document_id: 'doc-1' },
                  },
                  {
                    event: 'calendar.event_changed',
                    eventId: 'ev-cal-1',
                    occurredAt: '2026-12-21T10:15:01Z',
                    payload: { event_id: 'cal-2' },
                  },
                ],
                cursor: 'cur-2',
                hasMore: false,
                nextPollMs: 50,
              },
            })
          }
          return HttpResponse.json({
            jsonrpc: '2.0',
            id: body.id ?? 1,
            result: { events: [], cursor: 'cur-2', hasMore: false, nextPollMs: 50 },
          })
        }
        if (body.method === 'tools/call') {
          const toolName = body.params?.['name']
          if (toolName === 'list_tasks') {
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id ?? 1,
              result: {
                structuredContent: {
                  board: baseSnapshot.board,
                  items: [
                    { ...baseSnapshot.tasks[0]!, due_date: '2026-12-24' },
                    baseSnapshot.tasks[1]!,
                  ],
                  next: null,
                },
              },
            })
          }
          if (toolName === 'list_pages') {
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id ?? 1,
              result: {
                structuredContent: {
                  items:
                    pageVersion === 1
                      ? [{ id: 'doc-1', title: 'Architecture', parent_id: null, position: 0 }]
                      : [
                          { id: 'doc-1', title: 'Architecture v2', parent_id: null, position: 0 },
                          { id: 'doc-2', title: 'Runbook', parent_id: 'doc-1', position: 0 },
                        ],
                  next: null,
                },
              },
            })
          }
          if (toolName === 'read_document') {
            const docId = readArgString(body.params, 'document_id')
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id ?? 1,
              result: {
                structuredContent: {
                  id: docId,
                  title: pageVersion === 1 ? 'Architecture' : 'Architecture v2',
                  revision: pageVersion,
                  markdown: '# Architecture\n\nStrictly read-only.',
                  parent_id: null,
                },
              },
            })
          }
          if (toolName === 'list_events') {
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id ?? 1,
              result: {
                structuredContent: {
                  items:
                    eventVersion === 1
                      ? [
                          {
                            id: 'cal-1',
                            title: 'Design Review',
                            starts_at: '2026-12-22T15:00:00Z',
                            ends_at: '2026-12-22T16:00:00Z',
                            document_id: 'doc-1',
                            task_ids: ['task-165'],
                          },
                        ]
                      : [
                          {
                            id: 'cal-1',
                            title: 'Design Review',
                            starts_at: '2026-12-22T15:00:00Z',
                            ends_at: '2026-12-22T16:00:00Z',
                            document_id: 'doc-1',
                            task_ids: ['task-165'],
                          },
                          {
                            id: 'cal-2',
                            title: 'Ship Gate',
                            starts_at: '2026-12-23T17:00:00Z',
                            ends_at: '2026-12-23T17:30:00Z',
                            document_id: null,
                            task_ids: [],
                          },
                        ],
                  next: null,
                },
              },
            })
          }
        }
        return HttpResponse.json({ jsonrpc: '2.0', id: body.id ?? 1, result: {} })
      }),
    )

    const harness = createFakeOrcaWorker()
    const worker = new OrcaSupersonicWorker(harness.orca, {
      endpoint: DEFAULT_MCP_ENDPOINT,
      serverUrl: DEFAULT_SERVER_URL,
      token: 'tok-live',
      projectId: PROJECT_ID,
      boardId: BOARD_ID,
      startEventLoop: false,
    })
    await worker.start()

    // Board task preserves due_date
    expect(worker.getState().snapshot?.tasks[0]?.due_date).toBe('2026-12-24')

    // Panel RPC: getDocs, readDocument, getCalendar
    const docsState = parseSidebarState(await harness.requestPanel('supersonic.getDocs'))
    expect(docsState?.docs.loaded).toBe(true)
    expect(docsState?.docs.pages.map((p) => p.title)).toEqual(['Architecture'])

    const docRes = parseReadDocumentResult(
      await harness.requestPanel('supersonic.readDocument', { documentId: 'doc-1' }),
    )
    expect(docRes).toEqual({
      ok: true,
      document: {
        id: 'doc-1',
        title: 'Architecture',
        revision: 1,
        markdown: '# Architecture\n\nStrictly read-only.',
        parent_id: null,
      },
      message: null,
    })

    const calState = parseSidebarState(await harness.requestPanel('supersonic.getCalendar'))
    expect(calState?.calendar.loaded).toBe(true)
    expect(calState?.calendar.events.map((e) => e.title)).toEqual(['Design Review'])

    // Commands: supersonic.openDocs & supersonic.openCalendar
    const openDocsMsg = await harness.runCommand('supersonic.openDocs')
    expect(openDocsMsg).toContain('Opened Supersonic Docs')
    const openCalMsg = await harness.runCommand('supersonic.openCalendar')
    expect(openCalMsg).toContain('Opened Supersonic Calendar')
    expect(harness.postedSwitchTabEvents).toEqual([
      { tab: 'docs', documentId: null },
      { tab: 'calendar', documentId: null },
    ])

    await worker.stop()

    // Live SEP-3415 event loop updates Docs + Calendar automatically
    const liveHarness = createFakeOrcaWorker()
    const liveWorker = new OrcaSupersonicWorker(liveHarness.orca, {
      endpoint: DEFAULT_MCP_ENDPOINT,
      serverUrl: DEFAULT_SERVER_URL,
      token: 'tok-live',
      projectId: PROJECT_ID,
      boardId: BOARD_ID,
      fallbackPollMs: 10,
      maxFallbackPolls: 2,
    })
    await liveWorker.start()

    await vi.waitFor(() => {
      expect(liveWorker.getState().docs.pages.map((p) => p.title)).toEqual([
        'Architecture v2',
        'Runbook',
      ])
      expect(liveWorker.getState().calendar.events.map((e) => e.title)).toEqual([
        'Design Review',
        'Ship Gate',
      ])
    })
    expect(liveHarness.postedDocumentUpdatedEvents).toContainEqual({ documentId: 'doc-1' })

    await liveWorker.stop()
  })

  it('launches unconfigured agents via terminal.create with bridge env/args, refuses silent drop without terminal.create, and drains Ready tasks when runner is enabled', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'orca-bridge-repo-'))
    const emptyHome = mkdtempSync(join(tmpdir(), 'orca-bridge-home-'))
    const claimedTasks: string[] = []
    try {
      writeFileSync(
        join(tempDir, '.supersonic.json'),
        JSON.stringify({ project_id: PROJECT_ID, board_id: BOARD_ID }),
        'utf8',
      )

      server.use(
        ...createSupersonicHandlers((req) => {
          if (req.method === 'tools/call') {
            const toolName = req.params?.['name']
            if (toolName === 'list_tasks') {
              return {
                board: baseSnapshot.board,
                project: { id: PROJECT_ID, name: 'Supersonic' },
                items: baseSnapshot.tasks,
                next: null,
                total: baseSnapshot.tasks.length,
              }
            }
            if (toolName === 'claim_task') {
              claimedTasks.push(readArgString(req.params, 'task_id'))
              return { outcome: 'claimed' }
            }
          }
          return {}
        }),
      )

      // 1. Unconfigured agent (autoWiredBridge = true) -> uses terminal.create with env + --mcp-config
      const bridgeHarness = createFakeOrcaWorker({
        focusedContext: {
          workspaceId: 'ws-main',
          branch: 'main',
          displayName: 'supersonic',
          terminals: [],
        },
        workspaces: [
          {
            id: 'ws-main',
            kind: 'worktree',
            name: 'main',
            projectId: 'orca-proj-1',
            path: tempDir,
            branch: 'main',
            hostId: 'local',
          },
        ],
        projects: [
          {
            id: 'orca-proj-1',
            name: 'supersonic',
            kind: 'git',
            hostId: 'local',
            path: tempDir,
          },
        ],
        initialSettings: {
          serverUrl: 'https://gosupersonic.sh',
          defaultAgent: 'claude',
        },
      })

      const bridgeWorker = new OrcaSupersonicWorker(bridgeHarness.orca, {
        endpoint: DEFAULT_MCP_ENDPOINT,
        token: 'tok-bridge',
        homeDir: emptyHome,
        startEventLoop: false,
      })
      await bridgeWorker.start()

      const bridgeLaunchRes = parseActionResult(
        await bridgeHarness.requestPanel('supersonic.launchTask', {
          taskId: 'task-165',
          agent: null,
          inPlace: false,
        }),
      )
      expect(bridgeLaunchRes?.ok).toBe(true)
      expect(claimedTasks).toEqual([])
      expect(bridgeHarness.launchedAgents).toHaveLength(0)
      expect(bridgeHarness.createdTerminals).toHaveLength(1)
      expect(bridgeHarness.createdTerminals[0]?.workspaceId).toBe('ws-2')
      expect(bridgeHarness.createdTerminals[0]?.title).toContain('ENG-165')
      expect(bridgeHarness.createdTerminals[0]?.command).toContain('SUPERSONIC_MCP_BRIDGE_COMMAND=')
      expect(bridgeHarness.createdTerminals[0]?.command).toContain('--mcp-config')
      expect(bridgeHarness.createdTerminals[0]?.command).toContain('`claim`')
      await bridgeWorker.stop()

      // 2. Unconfigured agent when terminal.create is unavailable -> fails loudly instead of silently dropping args/env
      const noTerminalHarness = createFakeOrcaWorker({
        focusedContext: {
          workspaceId: 'ws-main',
          branch: 'main',
          displayName: 'supersonic',
          terminals: [],
        },
        workspaces: [
          {
            id: 'ws-main',
            kind: 'worktree',
            name: 'main',
            projectId: 'orca-proj-1',
            path: tempDir,
            branch: 'main',
            hostId: 'local',
          },
        ],
        projects: [
          {
            id: 'orca-proj-1',
            name: 'supersonic',
            kind: 'git',
            hostId: 'local',
            path: tempDir,
          },
        ],
        initialSettings: {
          serverUrl: 'https://gosupersonic.sh',
          defaultAgent: 'claude',
        },
        disabledHostMethods: ['terminal.create'],
      })

      const noTerminalWorker = new OrcaSupersonicWorker(noTerminalHarness.orca, {
        endpoint: DEFAULT_MCP_ENDPOINT,
        token: 'tok-no-term',
        homeDir: emptyHome,
        startEventLoop: false,
      })
      await noTerminalWorker.start()

      const failedLaunchRes = parseActionResult(
        await noTerminalHarness.requestPanel('supersonic.launchTask', {
          taskId: 'task-165',
          agent: null,
          inPlace: false,
        }),
      )
      expect(failedLaunchRes?.ok).toBe(false)
      expect(failedLaunchRes?.message).toContain('terminal.create')
      expect(noTerminalHarness.launchedAgents).toHaveLength(0)
      await noTerminalWorker.stop()

      // 3. Enabling runner drains pre-existing Ready tasks immediately without pre-claiming
      writeFileSync(
        join(tempDir, '.mcp.json'),
        JSON.stringify({ mcpServers: { supersonic: { url: 'https://gosupersonic.sh/mcp' } } }),
        'utf8',
      )
      const drainHarness = createFakeOrcaWorker({
        focusedContext: {
          workspaceId: 'ws-main',
          branch: 'main',
          displayName: 'supersonic',
          terminals: [],
        },
        workspaces: [
          {
            id: 'ws-main',
            kind: 'worktree',
            name: 'main',
            projectId: 'orca-proj-1',
            path: tempDir,
            branch: 'main',
            hostId: 'local',
          },
        ],
        projects: [
          {
            id: 'orca-proj-1',
            name: 'supersonic',
            kind: 'git',
            hostId: 'local',
            path: tempDir,
          },
        ],
        initialSettings: {
          serverUrl: 'https://gosupersonic.sh',
          defaultAgent: 'claude',
        },
      })

      const drainWorker = new OrcaSupersonicWorker(drainHarness.orca, {
        endpoint: DEFAULT_MCP_ENDPOINT,
        token: 'tok-drain',
        homeDir: emptyHome,
        runnerRoles: {
          developer: { agent: 'claude-code', worktree: true, max_concurrency: 1 },
        },
        startEventLoop: false,
      })
      await drainWorker.start()
      const toggleRes = parseActionResult(
        await drainHarness.requestPanel('supersonic.toggleRunner', { enabled: true }),
      )
      expect(toggleRes?.ok).toBe(true)
      expect(claimedTasks).toEqual([])
      expect(drainHarness.launchedAgents).toHaveLength(1)
      expect(drainHarness.launchedAgents[0]?.prompt).toContain('ENG-165')
      expect(drainHarness.launchedAgents[0]?.prompt).toContain('`claim`')
      await drainWorker.stop()
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
      rmSync(emptyHome, { recursive: true, force: true })
    }
  })

  it('guards buildOrcaBridgeTerminalCommand against Orca 4096-char terminal.create limit', () => {
    const emptyHome = mkdtempSync(join(tmpdir(), 'orca-cmd-limit-home-'))
    const emptyRepo = mkdtempSync(join(tmpdir(), 'orca-cmd-limit-repo-'))
    try {
      // 1. Long latest_checkpoint is compacted while preserving core task context & claim_task instructions
      const longCheckpointSpec = buildAgentLaunchSpec({
        agent: 'claude-code',
        homeDir: emptyHome,
        workspaceDir: emptyRepo,
        task: {
          projectId: PROJECT_ID,
          boardId: BOARD_ID,
          taskId: 'task-165',
          taskKey: 'ENG-165',
          taskTitle: 'Fix Orca plugin integration',
          role: 'developer',
          runId: 'run-limit-1',
          worktreePath: emptyRepo,
          checkpoint: `Previous verification notes: ${'x'.repeat(5000)}`,
        },
      })
      const compactCmd = buildOrcaBridgeTerminalCommand(longCheckpointSpec)
      expect(compactCmd.length).toBeLessThanOrEqual(ORCA_TERMINAL_COMMAND_MAX_LENGTH)
      expect(compactCmd).toContain('SUPERSONIC_MCP_BRIDGE_COMMAND=')
      expect(compactCmd).toContain('--mcp-config')
      expect(compactCmd).toContain('task-165')
      expect(compactCmd).toContain('`claim`')
      expect(compactCmd).toContain('[truncated; call read_task for full checkpoint]')

      // 2. Excessively long title (even without checkpoint) still fits within 4096 chars
      const longTitleSpec = buildAgentLaunchSpec({
        agent: 'claude-code',
        homeDir: emptyHome,
        workspaceDir: emptyRepo,
        task: {
          projectId: PROJECT_ID,
          boardId: BOARD_ID,
          taskId: 'task-165',
          taskKey: 'ENG-165',
          taskTitle: `Fix ${"quote's ".repeat(600)}`,
          role: 'developer',
          runId: 'run-limit-2',
          worktreePath: emptyRepo,
        },
      })
      const truncatedTitleCmd = buildOrcaBridgeTerminalCommand(longTitleSpec)
      expect(truncatedTitleCmd.length).toBeLessThanOrEqual(ORCA_TERMINAL_COMMAND_MAX_LENGTH)
      expect(truncatedTitleCmd).toContain('[truncated; call read_task for full context]')

      // 3. Oversized non-prompt env/args fail loudly with an actionable message
      const oversizedEnvSpec = {
        ...longCheckpointSpec,
        env: {
          ...longCheckpointSpec.env,
          EXTRA_BLOB: 'z'.repeat(ORCA_TERMINAL_COMMAND_MAX_LENGTH + 100),
        },
      }
      expect(() => buildOrcaBridgeTerminalCommand(oversizedEnvSpec)).toThrow(
        /4096-character limit.*supersonic setup claude-code/,
      )
    } finally {
      rmSync(emptyHome, { recursive: true, force: true })
      rmSync(emptyRepo, { recursive: true, force: true })
    }
  })
})
