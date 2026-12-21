import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WebOpenerCommandRunner } from '@supersonic/core'
import type { HostMethodFor, HostResult } from 'orca/host'
import type { CommandContext, OrcaWorkerApi } from 'orca/worker'
import { afterEach, describe, expect, it, vi } from 'vitest'
import activate, {
  OrcaSupersonicWorker,
  SUPERSONIC_TERMINAL_TITLE,
  SUPERSONIC_TUI_COMMAND,
  deactivate,
  isLocalOrcaWorkspace,
  isWslPath,
} from './worker'

const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const BOARD_ID = '22222222-2222-4222-8222-222222222222'

const okCommandRunner: WebOpenerCommandRunner = async () => ({
  exitCode: 0,
  stdout: '',
  stderr: '',
})

const failingCommandRunner: WebOpenerCommandRunner = async () => ({
  exitCode: 1,
  stdout: '',
  stderr: 'failed',
  error: 'not found',
})

function isNotificationParams(value: unknown): value is { title: string; body?: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'title' in value &&
    typeof value.title === 'string'
  )
}

interface FakeOrcaHarness {
  readonly orca: OrcaWorkerApi
  readonly commands: Map<string, (args: unknown, ctx: CommandContext) => unknown>
  readonly hostCalls: Array<{ method: string; params: unknown }>
  readonly notifications: Array<{ title: string; body?: string }>
  readonly logs: string[]
}

function createFakeOrca(
  options: {
    context?: HostResult<'workspace.readContext'>
    workspaces?: HostResult<'workspace.list'>['workspaces']
    availableMethods?: readonly string[]
    createdTerminalId?: string
  } = {},
): FakeOrcaHarness {
  const commands = new Map<string, (args: unknown, ctx: CommandContext) => unknown>()
  const hostCalls: Array<{ method: string; params: unknown }> = []
  const notifications: Array<{ title: string; body?: string }> = []
  const logs: string[] = []
  const allowed = options.availableMethods ? new Set(options.availableMethods) : null
  const disposable = { dispose: vi.fn() }

  const handlers: Partial<{
    [K in HostMethodFor<'worker'>]: (params: unknown) => HostResult<K>
  }> = {
    'workspace.readContext': () => options.context ?? null,
    'workspace.list': () => ({
      workspaces: options.workspaces ?? [],
      truncated: false,
    }),
    'terminal.create': () => ({
      terminalId: options.createdTerminalId ?? 'term-new',
    }),
    'terminal.focus': () => ({ focused: true }),
    'notifications.show': (params) => {
      if (isNotificationParams(params)) {
        notifications.push(params)
      }
      return { delivered: true }
    },
  }

  const orca: OrcaWorkerApi = {
    api: { major: 1, minor: 10 },
    grantedCapabilities: ['workspace:read', 'terminal:send', 'notifications:show'],
    log: (msg: string) => {
      logs.push(msg)
    },
    commands: {
      register: (id, handler) => {
        commands.set(id, handler)
        return disposable
      },
    },
    events: {
      on: () => disposable,
    },
    hooks: {
      on: () => disposable,
    },
    panels: {
      handle: () => disposable,
      post: () => {},
    },
    storage: {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
      keys: async () => [],
      onDidChange: () => disposable,
    },
    settings: {
      get: async () => ({}),
      set: async () => {},
      onDidChange: () => disposable,
    },
    secrets: {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
    },
    host: {
      has: (method: string) => (allowed ? allowed.has(method) : true),
      call: async <M extends HostMethodFor<'worker'>>(
        method: M,
        ...args: readonly unknown[]
      ): Promise<HostResult<M>> => {
        const params = args[0]
        hostCalls.push({ method, params })
        const handler = handlers[method]
        if (!handler) {
          throw new Error(`Unexpected Orca host call: ${method}`)
        }
        return handler(params)
      },
    },
  }

  return { orca, commands, hostCalls, notifications, logs }
}

const tempDirs: string[] = []
afterEach(async () => {
  await deactivate()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('OrcaSupersonicWorker (thin command-palette launcher)', () => {
  it('identifies WSL and local workspace paths correctly', () => {
    expect(isWslPath('\\\\wsl.localhost\\Ubuntu\\home\\dev')).toBe(true)
    expect(isWslPath('\\\\wsl$\\Ubuntu\\home\\dev')).toBe(true)
    expect(isWslPath('//wsl.localhost/Ubuntu/home/dev')).toBe(true)
    expect(isWslPath('/Users/dev/project')).toBe(false)

    expect(isLocalOrcaWorkspace('local', '/Users/dev/project')).toBe(true)
    expect(isLocalOrcaWorkspace(null, '/Users/dev/project')).toBe(true)
    expect(isLocalOrcaWorkspace('ssh:prod', '/home/dev/project')).toBe(false)
    expect(isLocalOrcaWorkspace('local', '\\\\wsl.localhost\\Ubuntu\\repo')).toBe(false)
  })

  it('activates, registers only supersonic.openTui and supersonic.openWeb, and deactivates cleanly', async () => {
    const harness = createFakeOrca()
    await activate(harness.orca)

    expect([...harness.commands.keys()]).toEqual(['supersonic.openTui', 'supersonic.openWeb'])
    expect(harness.logs).toContain('Supersonic launcher activated.')

    await deactivate()
  })

  it('supersonic.openTui refocuses an existing Supersonic terminal when present', async () => {
    const harness = createFakeOrca({
      context: {
        workspaceId: 'ws-1',
        branch: 'main',
        displayName: 'my-repo',
        terminals: [
          { id: 'term-1', title: 'zsh' },
          { id: 'term-2', title: 'Supersonic' },
        ],
      },
    })
    const worker = new OrcaSupersonicWorker(harness.orca)
    await worker.start()

    const handler = harness.commands.get('supersonic.openTui')!
    const result = await handler({}, { signal: new AbortController().signal })

    expect(result).toBe('Focused Supersonic TUI.')
    expect(harness.hostCalls).toContainEqual({
      method: 'terminal.focus',
      params: { terminalId: 'term-2' },
    })
    expect(harness.hostCalls.some((c) => c.method === 'terminal.create')).toBe(false)
  })

  it('supersonic.openTui creates and focuses a new Supersonic terminal when none exists', async () => {
    const harness = createFakeOrca({
      context: {
        workspaceId: 'ws-1',
        branch: 'main',
        displayName: 'my-repo',
        terminals: [{ id: 'term-1', title: 'zsh' }],
      },
      createdTerminalId: 'term-created',
    })
    const worker = new OrcaSupersonicWorker(harness.orca)
    await worker.start()

    const result = await worker.openTui()
    expect(result).toBe('Opened Supersonic TUI.')
    expect(harness.hostCalls).toContainEqual({
      method: 'terminal.create',
      params: {
        workspaceId: 'ws-1',
        title: SUPERSONIC_TERMINAL_TITLE,
        command: SUPERSONIC_TUI_COMMAND,
      },
    })
    expect(harness.hostCalls).toContainEqual({
      method: 'terminal.focus',
      params: { terminalId: 'term-created' },
    })
  })

  it('supersonic.openTui notifies when no workspace is open or terminal.create is unavailable', async () => {
    const noWs = createFakeOrca({ context: null, workspaces: [] })
    const workerNoWs = new OrcaSupersonicWorker(noWs.orca)
    const msgNoWs = await workerNoWs.openTui()
    expect(msgNoWs).toContain('No Orca workspace is open')
    expect(noWs.notifications).toHaveLength(1)

    const noCreate = createFakeOrca({
      context: { workspaceId: 'ws-1', branch: 'main', displayName: 'repo', terminals: [] },
      availableMethods: ['workspace.readContext', 'workspace.list', 'notifications.show'],
    })
    const workerNoCreate = new OrcaSupersonicWorker(noCreate.orca)
    const msgNoCreate = await workerNoCreate.openTui()
    expect(msgNoCreate).toContain('terminal.create')
    expect(noCreate.notifications).toHaveLength(1)
  })

  it('supersonic.openWeb resolves local .supersonic.json and opens via orca open-url', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'orca-local-repo-'))
    const configDir = mkdtempSync(join(tmpdir(), 'orca-cfg-'))
    tempDirs.push(repoDir, configDir)

    writeFileSync(
      join(repoDir, '.supersonic.json'),
      JSON.stringify({
        project_id: PROJECT_ID,
        board_id: BOARD_ID,
        server_url: 'https://gosupersonic.sh',
      }),
      'utf8',
    )

    const calls: Array<{ cmd: string; args: readonly string[] }> = []
    const runCommand: WebOpenerCommandRunner = async (cmd, args) => {
      calls.push({ cmd, args })
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    const harness = createFakeOrca({
      context: { workspaceId: 'ws-local', branch: 'main', displayName: 'repo', terminals: [] },
      workspaces: [
        {
          id: 'ws-local',
          kind: 'worktree',
          name: 'repo',
          path: repoDir,
          branch: 'main',
          hostId: 'local',
        },
      ],
    })
    const worker = new OrcaSupersonicWorker(harness.orca, { configDir, runCommand })
    await worker.start()

    const result = await worker.openWeb()
    expect(result.ok).toBe(true)
    expect(result.method).toBe('orca')
    expect(result.url).toBe(`https://gosupersonic.sh/projects/${PROJECT_ID}/boards/${BOARD_ID}`)
    expect(calls).toEqual([
      {
        cmd: 'orca',
        args: ['open-url', '--url', result.url, '--worktree', 'ws-local'],
      },
    ])
  })

  it('supersonic.openWeb falls back to https://gosupersonic.sh/projects on SSH workspaces and retries without --worktree', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'orca-ssh-cfg-'))
    tempDirs.push(configDir)

    const calls: Array<{ cmd: string; args: readonly string[] }> = []
    const runCommand: WebOpenerCommandRunner = async (cmd, args) => {
      calls.push({ cmd, args })
      if (args.includes('--worktree')) {
        return { exitCode: 1, stdout: '', stderr: 'unknown worktree' }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    const harness = createFakeOrca({
      context: { workspaceId: 'ws-ssh', branch: 'main', displayName: 'remote', terminals: [] },
      workspaces: [
        {
          id: 'ws-ssh',
          kind: 'worktree',
          name: 'remote',
          path: '/home/dev/remote-repo',
          branch: 'main',
          hostId: 'ssh:devbox',
        },
      ],
    })
    const worker = new OrcaSupersonicWorker(harness.orca, { configDir, runCommand })

    const result = await worker.openWeb()
    expect(result.ok).toBe(true)
    expect(result.url).toBe('https://gosupersonic.sh/projects')
    expect(calls).toEqual([
      {
        cmd: 'orca',
        args: ['open-url', '--url', 'https://gosupersonic.sh/projects', '--worktree', 'ws-ssh'],
      },
      {
        cmd: 'orca',
        args: ['open-url', '--url', 'https://gosupersonic.sh/projects'],
      },
    ])
  })

  it('supersonic.openWeb respects configured web_opener and notifies when all openers fail', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'orca-opener-cfg-'))
    tempDirs.push(configDir)

    const harness = createFakeOrca({ context: null, workspaces: [] })
    const workerCustom = new OrcaSupersonicWorker(harness.orca, {
      configDir,
      webOpener: 'custom-open {{url}}',
      runCommand: okCommandRunner,
    })
    const customRes = await workerCustom.openWeb()
    expect(customRes.ok).toBe(true)
    expect(customRes.method).toBe('web_opener')

    const workerFail = new OrcaSupersonicWorker(harness.orca, {
      configDir,
      runCommand: failingCommandRunner,
    })
    const failRes = await workerFail.openWeb()
    expect(failRes.ok).toBe(false)
    expect(failRes.method).toBe('external_required')
    expect(harness.notifications).toHaveLength(1)
  })
})
