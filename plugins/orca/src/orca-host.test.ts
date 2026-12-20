import type { HostCallArgs, HostMethodFor, HostResult, JsonValue } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { describe, expect, it, vi } from 'vitest'
import {
  OrcaWorkspaceProvider,
  branchNameForTask,
  extractTaskKeyFromBranch,
  isLocalOrcaWorkspace,
  isWslPath,
  mapCoreAgentToOrcaAgent,
  mapOrcaAgentToCoreAgent,
} from './orca-host'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function emptySettingsGet(): Promise<Record<string, JsonValue>>
function emptySettingsGet(key: string): Promise<JsonValue | undefined>
function emptySettingsGet(
  key?: string,
): Promise<Record<string, JsonValue> | JsonValue | undefined> {
  return Promise.resolve(key === undefined ? {} : undefined)
}

function createStubOrcaWorker(options: {
  workspaces?: HostResult<'workspace.list'>['workspaces']
  projects?: HostResult<'project.list'>['projects']
  supportedMethods?: readonly string[]
  onCreate?: (params: unknown) => HostResult<'workspace.create'>
  onOpen?: (params: unknown) => HostResult<'workspace.open'>
}): {
  orca: OrcaWorkerApi
  calls: Array<{ method: string; params: unknown }>
} {
  const calls: Array<{ method: string; params: unknown }> = []
  const workspaces = [...(options.workspaces ?? [])]
  const projects = [...(options.projects ?? [])]
  const supported = new Set(
    options.supportedMethods ?? [
      'workspace.list',
      'project.list',
      'workspace.create',
      'workspace.open',
    ],
  )

  function hostCall<M extends HostMethodFor<'worker'>>(
    method: M,
    ...args: HostCallArgs<M>
  ): Promise<HostResult<M>> {
    const params: unknown = args[0]
    calls.push({ method, params })
    if (method === 'workspace.list') {
      const res: HostResult<'workspace.list'> = { workspaces, truncated: false }
      return Promise.resolve(res)
    }
    if (method === 'project.list') {
      const res: HostResult<'project.list'> = { projects, truncated: false }
      return Promise.resolve(res)
    }
    if (method === 'workspace.create') {
      const created = options.onCreate ? options.onCreate(params) : { workspaceId: 'ws-new-1' }
      const projectId =
        isRecord(params) && typeof params['projectId'] === 'string' ? params['projectId'] : 'proj-1'
      const hostId =
        isRecord(params) && typeof params['hostId'] === 'string' ? params['hostId'] : 'local'
      const name =
        isRecord(params) && typeof params['name'] === 'string' ? params['name'] : 'supersonic/eng-1'
      workspaces.push({
        id: created.workspaceId,
        kind: 'worktree',
        name,
        projectId,
        path: `/srv/worktrees/${name}`,
        branch: name,
        hostId,
      })
      return Promise.resolve(created)
    }
    if (method === 'workspace.open') {
      const res: HostResult<'workspace.open'> = options.onOpen
        ? options.onOpen(params)
        : { opened: true }
      return Promise.resolve(res)
    }
    return Promise.reject(new Error(`Unexpected host method: ${method}`))
  }

  const orca: OrcaWorkerApi = {
    api: { major: 1, minor: 10 },
    commands: { register: vi.fn(() => ({ dispose: vi.fn() })) },
    events: { on: vi.fn(() => ({ dispose: vi.fn() })) },
    hooks: { on: vi.fn(() => ({ dispose: vi.fn() })) },
    host: {
      call: hostCall,
      has: (method: string) => supported.has(method),
    },
    panels: {
      handle: vi.fn(() => ({ dispose: vi.fn() })),
      post: vi.fn(),
    },
    storage: {
      get: vi.fn(async () => null),
      set: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
      keys: vi.fn(async () => []),
      onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
    },
    settings: {
      get: emptySettingsGet,
      set: vi.fn(async () => undefined),
      onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
    },
    secrets: {
      get: vi.fn(async () => null),
      set: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
    },
    grantedCapabilities: ['workspace:read', 'workspace:write', 'workspace:create'],
    log: vi.fn(),
  }

  return { orca, calls }
}

describe('Orca host helpers and OrcaWorkspaceProvider', () => {
  it('identifies local vs SSH, runtime, and WSL workspaces per plugin-authoring.md', () => {
    expect(isLocalOrcaWorkspace('local', '/Users/dev/repo')).toBe(true)
    expect(isLocalOrcaWorkspace(null, '/Users/dev/repo')).toBe(true)
    expect(isLocalOrcaWorkspace('ssh:prod-box', '/srv/repo')).toBe(false)
    expect(isLocalOrcaWorkspace('runtime:ubuntu', '/home/dev/repo')).toBe(false)
    expect(isLocalOrcaWorkspace('local', '\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo')).toBe(false)
    expect(isWslPath('//wsl.localhost/Ubuntu/repo')).toBe(true)
    expect(isWslPath('\\\\wsl$\\Ubuntu\\repo')).toBe(true)
  })

  it('maps Supersonic core agent slugs to real Orca agent slugs and back', () => {
    expect(mapCoreAgentToOrcaAgent('claude-code')).toBe('claude')
    expect(mapCoreAgentToOrcaAgent('codex')).toBe('codex')
    expect(mapCoreAgentToOrcaAgent('antigravity')).toBe('antigravity')
    expect(mapCoreAgentToOrcaAgent('pi')).toBe('pi')
    expect(mapCoreAgentToOrcaAgent('opencode')).toBe('opencode')
    expect(mapOrcaAgentToCoreAgent('claude')).toBe('claude-code')
    expect(mapOrcaAgentToCoreAgent('codex')).toBe('codex')

    expect(branchNameForTask('ENG-165')).toBe('supersonic/eng-165')
    expect(extractTaskKeyFromBranch('supersonic/eng-165')).toBe('ENG-165')
    expect(extractTaskKeyFromBranch('main')).toBeUndefined()
  })

  it('reuses an existing Orca workspace matching the task branch', async () => {
    const { orca, calls } = createStubOrcaWorker({
      workspaces: [
        {
          id: 'ws-existing',
          kind: 'worktree',
          name: 'supersonic/eng-165',
          projectId: 'proj-git-1',
          path: '/repo/.worktrees/eng-165',
          branch: 'supersonic/eng-165',
          hostId: 'local',
        },
      ],
    })
    const provider = new OrcaWorkspaceProvider(orca)

    const handle = await provider.ensureWorktree({
      repoRoot: '/repo',
      taskKey: 'ENG-165',
    })

    expect(handle).toEqual({
      path: '/repo/.worktrees/eng-165',
      branch: 'supersonic/eng-165',
      inPlace: false,
      created: false,
      bootstrapped: false,
    })
    expect(provider.getWorkspaceIdForPath('/repo/.worktrees/eng-165')).toBe('ws-existing')
    expect(calls.some((c) => c.method === 'workspace.create')).toBe(false)
  })

  it('creates an Orca workspace (including SSH hosts) via real workspace.create and opens it via workspace.open', async () => {
    const { orca, calls } = createStubOrcaWorker({
      projects: [
        {
          id: 'proj-ssh-1',
          name: 'supersonic',
          kind: 'git',
          hostId: 'ssh:linux-dev',
          path: '/srv/repos/supersonic',
        },
      ],
    })
    const provider = new OrcaWorkspaceProvider(orca)

    const handle = await provider.ensureWorktree({
      repoRoot: '/srv/repos/supersonic',
      taskKey: 'ENG-42',
      baseRef: 'main',
    })

    expect(handle.created).toBe(true)
    expect(handle.branch).toBe('supersonic/eng-42')
    expect(calls.find((c) => c.method === 'workspace.create')?.params).toEqual({
      projectId: 'proj-ssh-1',
      hostId: 'ssh:linux-dev',
      name: 'supersonic/eng-42',
      baseBranch: 'main',
    })

    const opened = await provider.openWorkspace('ws-new-1')
    expect(opened).toBe(true)
    expect(calls.find((c) => c.method === 'workspace.open')?.params).toEqual({
      workspaceId: 'ws-new-1',
    })
  })

  it('supports in-place execution and preserves Orca workspaces conservatively on removeWorktree', async () => {
    const { orca } = createStubOrcaWorker({ supportedMethods: [] })
    const provider = new OrcaWorkspaceProvider(orca, {
      getDefaultWorkspaceId: () => 'ws-active',
    })

    const inPlace = await provider.ensureWorktree({
      repoRoot: '/repo',
      taskKey: 'ENG-9',
      inPlace: true,
    })
    expect(inPlace.inPlace).toBe(true)
    expect(await provider.resolveWorkspaceId('/repo')).toBe('ws-active')
    expect(await provider.isClean('/repo')).toBe(false)
    expect(await provider.removeWorktree('/repo', { inPlace: true })).toEqual({
      removed: false,
      reason: 'in_place',
    })
    expect(await provider.removeWorktree('/repo')).toEqual({
      removed: false,
      reason: 'dirty',
    })
  })
})
