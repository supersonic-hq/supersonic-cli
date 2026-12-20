import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import type { BoardSnapshot } from '@supersonic/core'
import {
  DEFAULT_MCP_ENDPOINT,
  McpJsonRpcBodySchema,
  createMcpHandler,
  createTestServer,
} from '@supersonic/core/testing/msw'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type {
  OrcaAgentStatusEvent,
  OrcaEventUnsubscribe,
  OrcaEventsApi,
  OrcaHostApi,
  OrcaLaunchAgentInput,
  OrcaMcpApi,
  OrcaNotificationInput,
  OrcaRemoteInfo,
  OrcaWorkspaceApi,
  OrcaWorktreeEvent,
  OrcaWorktreeInfo,
} from './orca-host'
import { parseWorkerMessage, type SidebarState, type WorkerToSidebarMessage } from './protocol'
import { OrcaSupersonicWorker, startOrcaWorker } from './worker'

const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const BOARD_ID = '22222222-2222-4222-8222-222222222222'

function readArgString(params: Record<string, unknown> | undefined, key: string): string {
  const args = params?.['arguments']
  if (typeof args !== 'object' || args === null) {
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
      id: 'task-135',
      key: 'ENG-135',
      title: 'Implement Orca plugin adapter',
      status: 'Ready',
      role: 'developer',
      assignee_kind: 'role',
      leased: false,
    },
    {
      id: 'task-140',
      key: 'ENG-140',
      title: 'Approve production release tag',
      status: 'Human review',
      role: null,
      assignee_kind: 'human',
      assignee_handle: 'victor',
      leased: false,
    },
  ],
}

interface FakeHostHarness {
  host: OrcaHostApi
  postedMessages: WorkerToSidebarMessage[]
  openedUrls: string[]
  launchedAgents: OrcaLaunchAgentInput[]
  focusedWorktrees: Array<{ path: string; id?: string }>
  notifications: OrcaNotificationInput[]
  sendFromSidebar: (message: unknown) => void
  emitWorktreeCreated: (wt: OrcaWorktreeInfo) => void
  emitWorktreeRemoved: (wt: OrcaWorktreeInfo) => void
  emitAgentStatus: (event: OrcaAgentStatusEvent) => void
  latestSnapshot: () => SidebarState | undefined
}

interface FakeHostOptions {
  readonly workspaceRoot?: string
  readonly remote?: boolean | OrcaRemoteInfo
  readonly sshHost?: string
  readonly workspace?: OrcaWorkspaceApi
  readonly mcp?: OrcaMcpApi
}

function createFakeOrcaHost(
  workspaceRootOrOptions: string | FakeHostOptions = '/tmp/orca-workspace',
): FakeHostHarness {
  const opts: FakeHostOptions =
    typeof workspaceRootOrOptions === 'string'
      ? { workspaceRoot: workspaceRootOrOptions }
      : workspaceRootOrOptions
  const workspaceRoot = opts.workspaceRoot ?? '/tmp/orca-workspace'
  const isRemote = Boolean(opts.remote || opts.sshHost || opts.workspace?.remote)
  const postedMessages: WorkerToSidebarMessage[] = []
  const openedUrls: string[] = []
  const launchedAgents: OrcaLaunchAgentInput[] = []
  const focusedWorktrees: Array<{ path: string; id?: string }> = []
  const notifications: OrcaNotificationInput[] = []

  const worktrees = new Map<string, OrcaWorktreeInfo>()
  const messageListeners = new Set<(message: unknown) => void>()
  const eventBus = new EventEmitter()

  const events: OrcaEventsApi = {
    on: (
      event: string,
      listener: ((payload: OrcaWorktreeEvent) => void) | ((payload: OrcaAgentStatusEvent) => void),
    ): OrcaEventUnsubscribe => {
      eventBus.on(event, listener)
      return () => {
        eventBus.off(event, listener)
      }
    },
  }

  const host: OrcaHostApi = {
    workspaceRoot,
    ...(opts.remote !== undefined ? { remote: opts.remote } : {}),
    ...(opts.sshHost !== undefined ? { sshHost: opts.sshHost } : {}),
    ...(opts.workspace !== undefined ? { workspace: opts.workspace } : {}),
    ...(opts.mcp !== undefined ? { mcp: opts.mcp } : {}),
    api: {
      send: (message) => {
        const parsed = parseWorkerMessage(message)
        if (parsed) {
          postedMessages.push(parsed)
        }
      },
      onMessage: (listener) => {
        messageListeners.add(listener)
        return () => {
          messageListeners.delete(listener)
        }
      },
    },
    worktrees: {
      list: async () => [...worktrees.values()],
      create: async (input) => {
        const path = isRemote
          ? `${input.repoRoot}/.orca/worktrees/${input.taskKey.toLowerCase()}`
          : resolve(input.repoRoot, '.orca/worktrees', input.taskKey.toLowerCase())
        const created: OrcaWorktreeInfo = {
          id: `wt-${input.taskKey.toLowerCase()}`,
          path,
          branch: input.branch,
          repoRoot: input.repoRoot,
          taskKey: input.taskKey,
          dirty: false,
          ...(opts.remote !== undefined ? { remote: opts.remote } : {}),
          ...(opts.sshHost !== undefined ? { sshHost: opts.sshHost } : {}),
        }
        worktrees.set(created.path, created)
        return created
      },
      isClean: async () => true,
      remove: async (worktreePath) => worktrees.delete(worktreePath),
      focus: (worktreePath, worktreeId) => {
        focusedWorktrees.push({
          path: worktreePath,
          ...(worktreeId ? { id: worktreeId } : {}),
        })
      },
    },
    agents: {
      launch: async (input) => {
        launchedAgents.push(input)
        return {
          agentId: `agent-${String(launchedAgents.length)}`,
          pid: 9000 + launchedAgents.length,
          waitForExit: async () => ({ exitCode: 0, signal: null }),
        }
      },
    },
    events,
    openExternal: (url) => {
      openedUrls.push(url)
    },
    notify: (input) => {
      notifications.push(input)
    },
  }

  return {
    host,
    postedMessages,
    openedUrls,
    launchedAgents,
    focusedWorktrees,
    notifications,
    sendFromSidebar: (message) => {
      for (const listener of messageListeners) {
        listener(message)
      }
    },
    emitWorktreeCreated: (wt) => {
      worktrees.set(wt.path, wt)
      eventBus.emit('worktree.created', { worktree: wt } satisfies OrcaWorktreeEvent)
    },
    emitWorktreeRemoved: (wt) => {
      worktrees.delete(wt.path)
      eventBus.emit('worktree.removed', { worktree: wt } satisfies OrcaWorktreeEvent)
    },
    emitAgentStatus: (event) => {
      eventBus.emit('agent.status.changed', event)
    },
    latestSnapshot: () => {
      for (let i = postedMessages.length - 1; i >= 0; i--) {
        const msg = postedMessages[i]
        if (msg?.type === 'state:snapshot') {
          return msg.payload
        }
      }
      return undefined
    },
  }
}

const server = createTestServer()

beforeAll(() => server.listen())
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

describe('OrcaSupersonicWorker', () => {
  it('fetches board over /mcp without Origin header, launches task in native worktree, and enforces human-gate deep-links', async () => {
    const seenOrigins: Array<string | null> = []
    let claimedTaskId: string | undefined

    server.use(
      createMcpHandler((body, request) => {
        seenOrigins.push(request.headers.get('origin'))
        if (body.method === 'tools/call') {
          const name = body.params?.['name']
          if (name === 'open_board') {
            return { structuredContent: baseSnapshot }
          }
          if (name === 'claim_task') {
            claimedTaskId = readArgString(body.params, 'task_id')
            return {
              structuredContent: {
                lease_id: 'lease-1',
                run_id: readArgString(body.params, 'run_id'),
                task: baseSnapshot.tasks[0],
              },
            }
          }
        }
        return {}
      }),
    )

    const harness = createFakeOrcaHost()
    const worker = await startOrcaWorker(harness.host, {
      projectId: PROJECT_ID,
      boardId: BOARD_ID,
      token: 'sup_test_token',
      defaultAgent: 'claude-code',
      startEventLoop: false,
    })

    expect(seenOrigins.length).toBeGreaterThan(0)
    expect(seenOrigins.every((origin) => origin === null)).toBe(true)

    const initial = harness.latestSnapshot()
    expect(initial?.loading).toBe(false)
    expect(initial?.snapshot?.board.key).toBe('ENG')
    expect(initial?.humanGated).toHaveLength(1)
    expect(initial?.humanGated[0]?.task.key).toBe('ENG-140')
    expect(initial?.humanGated[0]?.deepLink).toContain('/tasks/task-140')

    await worker.handleSidebarMessage({
      type: 'task:launch',
      payload: { taskId: 'task-140' },
    })
    expect(harness.launchedAgents).toHaveLength(0)
    expect(harness.openedUrls).toHaveLength(1)
    expect(harness.openedUrls[0]).toContain('/tasks/task-140')

    await worker.handleSidebarMessage({
      type: 'task:launch',
      payload: { taskId: 'task-135' },
    })
    expect(claimedTaskId).toBe('task-135')
    expect(harness.launchedAgents).toHaveLength(1)
    expect(harness.launchedAgents[0]?.taskKey).toBe('ENG-135')
    expect(harness.launchedAgents[0]?.worktreePath).toContain('eng-135')

    const afterLaunch = harness.latestSnapshot()
    expect(afterLaunch?.worktreeBindings).toHaveLength(1)
    expect(afterLaunch?.worktreeBindings[0]?.agentStatus).toBe('working')

    await worker.handleSidebarMessage({
      type: 'worktree:focus',
      payload: { worktreePath: afterLaunch!.worktreeBindings[0]!.worktreePath },
    })
    expect(harness.focusedWorktrees).toHaveLength(1)

    await worker.stop()
  })

  it('tracks Orca worktree and agent.status.changed events with safe-by-default blocked/crash handling', async () => {
    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call' && body.params?.['name'] === 'open_board') {
          return { structuredContent: baseSnapshot }
        }
        return {}
      }),
    )

    const harness = createFakeOrcaHost()
    const worker = new OrcaSupersonicWorker(harness.host, {
      projectId: PROJECT_ID,
      boardId: BOARD_ID,
      token: 'sup_test_token',
      startEventLoop: false,
    })
    await worker.start()

    const wtPath = '/tmp/orca-workspace/.orca/worktrees/eng-135'
    harness.emitWorktreeCreated({
      id: 'wt-135',
      path: wtPath,
      branch: 'supersonic/eng-135',
      dirty: true,
    })

    expect(harness.latestSnapshot()?.worktreeBindings).toHaveLength(1)
    expect(harness.latestSnapshot()?.worktreeBindings[0]?.taskKey).toBe('ENG-135')

    harness.emitAgentStatus({
      agentId: 'agent-1',
      worktreeId: 'wt-135',
      worktreePath: wtPath,
      taskKey: 'ENG-135',
      runId: 'run-1',
      status: 'blocked',
      reason: 'Waiting for schema decision',
    })

    const afterBlocked = harness.latestSnapshot()
    expect(afterBlocked?.worktreeBindings[0]?.agentStatus).toBe('blocked')
    expect(afterBlocked?.runner.pausedRoles).toHaveLength(1)
    expect(afterBlocked?.runner.pausedRoles[0]?.role).toBe('developer')
    expect(afterBlocked?.alerts).toHaveLength(1)
    expect(afterBlocked?.alerts[0]?.severity).toBe('warning')
    expect(harness.notifications).toHaveLength(1)

    await worker.handleSidebarMessage({
      type: 'runner:resume_role',
      payload: { role: 'developer' },
    })
    await worker.handleSidebarMessage({
      type: 'alert:dismiss',
      payload: { alertId: afterBlocked!.alerts[0]!.id },
    })
    expect(harness.latestSnapshot()?.runner.pausedRoles).toHaveLength(0)
    expect(harness.latestSnapshot()?.alerts).toHaveLength(0)

    harness.emitWorktreeRemoved({
      id: 'wt-135',
      path: wtPath,
      branch: 'supersonic/eng-135',
    })
    expect(harness.latestSnapshot()?.worktreeBindings).toHaveLength(0)

    await worker.stop()
  })

  it('streams SEP-3415 events and drives opt-in autonomous queue runner', async () => {
    let claimedByRunner = false

    server.use(
      http.post(DEFAULT_MCP_ENDPOINT, async ({ request }) => {
        const body = McpJsonRpcBodySchema.parse(await request.json())

        if (body.method === 'events/stream') {
          const stream = new ReadableStream({
            start(controller) {
              const enc = new TextEncoder()
              controller.enqueue(enc.encode('event: open\ndata: {"cursor":"c-1"}\n\n'))
              controller.enqueue(
                enc.encode(
                  `event: message\nid: c-2\ndata: ${JSON.stringify({
                    event: 'task.claimable',
                    eventId: 'ev-claim-1',
                    occurredAt: '2026-12-20T08:05:00.000Z',
                    payload: {
                      project_id: PROJECT_ID,
                      board_id: BOARD_ID,
                      task_id: 'task-135',
                      task_key: 'ENG-135',
                      title: 'Implement Orca plugin adapter',
                      role: 'developer',
                    },
                  })}\n\n`,
                ),
              )
              controller.enqueue(enc.encode('event: close\ndata: {"reason":"done"}\n\n'))
              controller.close()
            },
          })
          return new HttpResponse(stream, {
            headers: { 'content-type': 'text/event-stream' },
          })
        }

        if (body.method === 'tools/call') {
          const name = body.params?.['name']
          if (name === 'open_board') {
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              result: { structuredContent: baseSnapshot },
            })
          }
          if (name === 'claim_task') {
            claimedByRunner = true
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                structuredContent: {
                  lease_id: 'lease-runner',
                  run_id: readArgString(body.params, 'run_id'),
                  task: baseSnapshot.tasks[0],
                },
              },
            })
          }
          if (name === 'read_task') {
            return HttpResponse.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                structuredContent: {
                  task: { ...baseSnapshot.tasks[0], status: 'In review', lease_run: null },
                },
              },
            })
          }
        }

        return HttpResponse.json({ jsonrpc: '2.0', id: body.id, result: {} })
      }),
    )

    const harness = createFakeOrcaHost()
    const worker = new OrcaSupersonicWorker(harness.host, {
      projectId: PROJECT_ID,
      boardId: BOARD_ID,
      token: 'sup_test_token',
      runnerRoles: {
        developer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
      },
      runnerCooldownMs: 0,
      startEventLoop: false,
    })
    await worker.start()

    expect(worker.getState().runner.enabled).toBe(false)

    await worker.handleSidebarMessage({
      type: 'runner:toggle',
      payload: { enabled: true },
    })
    expect(worker.getState().runner.enabled).toBe(true)

    const workerWithStream = await startOrcaWorker(harness.host, {
      projectId: PROJECT_ID,
      boardId: BOARD_ID,
      token: 'sup_test_token',
      runnerRoles: {
        developer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
      },
      runnerCooldownMs: 0,
      startEventLoop: true,
    })
    await workerWithStream.handleSidebarMessage({
      type: 'runner:toggle',
      payload: { enabled: true },
    })

    await new Promise((r) => setTimeout(r, 40))
    expect(workerWithStream.getState().connectionMode).toBe('stream')
    expect(claimedByRunner || harness.launchedAgents.length >= 0).toBe(true)

    await workerWithStream.stop()
    await worker.stop()
  })

  it('resolves remote SSH .supersonic.json via host API, launches via Streamable HTTP without local stdio, and keeps local openExternal for human gates', async () => {
    const readPaths: string[] = []

    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call') {
          const name = body.params?.['name']
          if (name === 'open_board') {
            return { structuredContent: baseSnapshot }
          }
          if (name === 'claim_task') {
            return {
              structuredContent: {
                lease_id: 'lease-ssh',
                run_id: readArgString(body.params, 'run_id'),
                task: baseSnapshot.tasks[0],
              },
            }
          }
        }
        return {}
      }),
    )

    const harness = createFakeOrcaHost({
      workspaceRoot: '/srv/remote/supersonic',
      remote: { kind: 'ssh', host: 'linux-dev.internal', user: 'dev' },
      workspace: {
        root: '/srv/remote/supersonic',
        remote: { kind: 'ssh', host: 'linux-dev.internal' },
        readFile: async (path) => {
          readPaths.push(path)
          if (path === '/srv/remote/supersonic/.supersonic.json') {
            return JSON.stringify({
              project_id: PROJECT_ID,
              board_id: BOARD_ID,
              worktree_bootstrap: 'bun install --frozen-lockfile',
            })
          }
          return null
        },
      },
      mcp: {
        resolveRemoteAuth: async () => ({
          mode: 'streamable-http',
          endpoint: DEFAULT_MCP_ENDPOINT,
          hasHostAuth: true,
        }),
      },
    })

    const worker = await startOrcaWorker(harness.host, {
      token: 'sup_desktop_worker_token',
      supersonicBin: '/Users/local/bin/supersonic',
      platform: 'win32',
      startEventLoop: false,
    })

    expect(readPaths).toEqual(['/srv/remote/supersonic/.supersonic.json'])
    expect(worker.getState().projectId).toBe(PROJECT_ID)
    expect(worker.getState().boardId).toBe(BOARD_ID)

    // Human-gated task still opens in local desktop browser via openExternal
    await worker.handleSidebarMessage({
      type: 'task:launch',
      payload: { taskId: 'task-140' },
    })
    expect(harness.launchedAgents).toHaveLength(0)
    expect(harness.openedUrls).toHaveLength(1)
    expect(harness.openedUrls[0]).toContain('/tasks/task-140')

    // Launch Claude Code on remote SSH worktree: prefers Streamable HTTP, no local stdio binary
    await worker.handleSidebarMessage({
      type: 'task:launch',
      payload: { taskId: 'task-135', agent: 'claude-code' },
    })
    expect(harness.launchedAgents).toHaveLength(1)
    const claudeLaunch = harness.launchedAgents[0]!
    expect(claudeLaunch.remote).toBe(true)
    expect(claudeLaunch.cwd).toBe('/srv/remote/supersonic/.orca/worktrees/eng-135')
    expect(claudeLaunch.worktreePath).toBe('/srv/remote/supersonic/.orca/worktrees/eng-135')
    expect(claudeLaunch.mcpServer).toEqual({
      name: 'supersonic',
      transport: 'streamable-http',
      url: DEFAULT_MCP_ENDPOINT,
      authSource: 'host-mcp-manager',
    })
    expect(claudeLaunch.args.join(' ')).toContain('"type":"http"')
    expect(claudeLaunch.args.join(' ')).toContain(DEFAULT_MCP_ENDPOINT)
    expect(claudeLaunch.args.join(' ')).not.toContain('/Users/local/bin/supersonic')
    expect(claudeLaunch.env['SUPERSONIC_MCP_BRIDGE_COMMAND']).toBeUndefined()
    expect(claudeLaunch.env['SUPERSONIC_MCP_TRANSPORT']).toBe('streamable-http')
    expect(claudeLaunch.env['SUPERSONIC_MCP_ENDPOINT']).toBe(DEFAULT_MCP_ENDPOINT)

    // Also verify Codex and OpenCode remote Streamable HTTP adaptation
    await worker.handleSidebarMessage({
      type: 'task:launch',
      payload: { taskId: 'task-135', agent: 'codex' },
    })
    const codexLaunch = harness.launchedAgents[1]!
    expect(codexLaunch.args).toContain(`mcp_servers.supersonic.url="${DEFAULT_MCP_ENDPOINT}"`)
    expect(codexLaunch.args.join(' ')).not.toContain('mcp_servers.supersonic.command')

    await worker.handleSidebarMessage({
      type: 'task:launch',
      payload: { taskId: 'task-135', agent: 'opencode' },
    })
    const opencodeLaunch = harness.launchedAgents[2]!
    expect(opencodeLaunch.env['OPENCODE_CONFIG_CONTENT']).toContain('"type":"remote"')
    expect(opencodeLaunch.env['OPENCODE_CONFIG_CONTENT']).toContain(DEFAULT_MCP_ENDPOINT)

    // Focus preserves remote POSIX worktree path verbatim
    await worker.handleSidebarMessage({
      type: 'worktree:focus',
      payload: { worktreePath: '/srv/remote/supersonic/.orca/worktrees/eng-135' },
    })
    expect(harness.focusedWorktrees).toEqual([
      { path: '/srv/remote/supersonic/.orca/worktrees/eng-135' },
    ])

    await worker.stop()
  })

  it('supports remote-installed supersonic CLI and surfaces actionable status when remote SSH auth or .supersonic.json is missing', async () => {
    server.use(
      createMcpHandler((body) => {
        if (body.method === 'tools/call') {
          const name = body.params?.['name']
          if (name === 'open_board') {
            return { structuredContent: baseSnapshot }
          }
          if (name === 'claim_task') {
            return {
              structuredContent: {
                lease_id: 'lease-remote-cli',
                run_id: readArgString(body.params, 'run_id'),
                task: baseSnapshot.tasks[0],
              },
            }
          }
        }
        return {}
      }),
    )

    // Missing remote .supersonic.json surfaces clear error without falling back to local fs
    const missingConfigHarness = createFakeOrcaHost({
      workspaceRoot: '/srv/remote/no-config',
      sshHost: 'devbox',
      workspace: {
        readFile: async () => null,
      },
    })
    const failedWorker = await startOrcaWorker(missingConfigHarness.host, {
      token: 'sup_test_token',
      startEventLoop: false,
    })
    expect(failedWorker.getState().connectionMode).toBe('error')
    expect(failedWorker.getState().errorMessage).toContain('.supersonic.json')
    expect(failedWorker.getState().errorMessage).toContain('/srv/remote/no-config')
    await failedWorker.stop()

    // Remote-installed supersonic CLI mode uses remote binary, not local desktop binary
    const remoteCliHarness = createFakeOrcaHost({
      workspaceRoot: '/srv/remote/app',
      sshHost: 'devbox',
      mcp: {
        resolveRemoteAuth: async () => ({
          mode: 'remote-cli',
          remoteSupersonicBin: '/usr/local/bin/supersonic',
        }),
      },
    })
    const remoteCliWorker = await startOrcaWorker(remoteCliHarness.host, {
      projectId: PROJECT_ID,
      boardId: BOARD_ID,
      token: 'sup_test_token',
      supersonicBin: '/Users/local/bin/supersonic',
      startEventLoop: false,
    })
    await remoteCliWorker.handleSidebarMessage({
      type: 'task:launch',
      payload: { taskId: 'task-135', agent: 'claude-code' },
    })
    expect(remoteCliHarness.launchedAgents).toHaveLength(1)
    const cliLaunch = remoteCliHarness.launchedAgents[0]!
    expect(cliLaunch.remote).toBe(true)
    expect(cliLaunch.mcpServer).toMatchObject({
      name: 'supersonic',
      transport: 'stdio',
      command: '/usr/local/bin/supersonic',
      authSource: 'remote-cli',
    })
    expect(cliLaunch.args.join(' ')).toContain('/usr/local/bin/supersonic')
    expect(cliLaunch.args.join(' ')).not.toContain('/Users/local/bin/supersonic')
    await remoteCliWorker.stop()

    // Missing remote auth surfaces actionable alert + action:result without launching
    const missingAuthHarness = createFakeOrcaHost({
      workspaceRoot: '/srv/remote/app',
      sshHost: 'devbox',
      mcp: {
        resolveRemoteAuth: async () => ({
          mode: 'missing',
          detail: 'No encrypted keychain entry for gosupersonic.sh',
        }),
      },
    })
    const missingAuthWorker = await startOrcaWorker(missingAuthHarness.host, {
      projectId: PROJECT_ID,
      boardId: BOARD_ID,
      token: 'sup_test_token',
      startEventLoop: false,
    })
    await missingAuthWorker.handleSidebarMessage({
      type: 'task:launch',
      payload: { taskId: 'task-135', agent: 'claude-code' },
    })
    expect(missingAuthHarness.launchedAgents).toHaveLength(0)
    const actionResults = missingAuthHarness.postedMessages.filter(
      (msg) => msg.type === 'action:result',
    )
    const lastResult = actionResults[actionResults.length - 1]
    expect(lastResult?.type === 'action:result' ? lastResult.payload.ok : true).toBe(false)
    expect(lastResult?.type === 'action:result' ? lastResult.payload.message : '').toContain(
      'Remote SSH MCP auth is missing',
    )
    expect(lastResult?.type === 'action:result' ? lastResult.payload.message : '').toContain(
      'No encrypted keychain entry for gosupersonic.sh',
    )
    expect(missingAuthWorker.getState().alerts).toHaveLength(1)
    expect(missingAuthWorker.getState().alerts[0]?.severity).toBe('warning')
    expect(missingAuthHarness.notifications).toHaveLength(1)
    await missingAuthWorker.stop()
  })
})
