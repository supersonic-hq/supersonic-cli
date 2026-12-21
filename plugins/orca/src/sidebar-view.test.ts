import { describe, expect, it, vi } from 'vitest'
import type { ActionResult, FocusHumanGatesEvent, OpenWebResult, SidebarState } from './protocol'
import {
  createInitialSidebarUiState,
  createLoadingSidebarState,
  escapeHtml,
  mountSidebarPanel,
  renderSidebarMarkup,
  resolveWebAppUrl,
  type SidebarClickEvent,
  type SidebarPanelClient,
  type SidebarRootElement,
} from './sidebar-view'

function makeClickEvent(dataset: Record<string, string>): SidebarClickEvent {
  return {
    target: {
      closest: () => ({ dataset }),
    },
  }
}

const fixtureState: SidebarState = {
  loading: false,
  connectionMode: 'stream',
  serverUrl: 'https://gosupersonic.sh',
  projectId: '11111111-1111-4111-8111-111111111111',
  boardId: '22222222-2222-4222-8222-222222222222',
  openWebIn: 'embedded',
  focusedWorkspaceId: 'ws-main',
  focusedWorkspaceHostId: 'local',
  snapshot: {
    board: {
      id: '22222222-2222-4222-8222-222222222222',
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
        assignee_handle: null,
        assignee_account_id: null,
        leased: false,
        lease_run: null,
        checkpoint: 'Use real orca/worker APIs.',
        description: null,
      },
      {
        id: 'task-170',
        key: 'ENG-170',
        title: 'Approve release tag',
        status: 'Human review',
        role: null,
        assignee_kind: 'human',
        assignee_handle: 'victor',
        assignee_account_id: null,
        leased: false,
        lease_run: null,
        checkpoint: null,
        description: null,
      },
    ],
  },
  humanGated: [
    {
      task: {
        id: 'task-170',
        key: 'ENG-170',
        title: 'Approve release tag',
        status: 'Human review',
        role: null,
        assignee_kind: 'human',
        assignee_handle: 'victor',
        assignee_account_id: null,
        leased: false,
        lease_run: null,
        checkpoint: null,
        description: null,
      },
      deepLink:
        'https://gosupersonic.sh/projects/11111111-1111-4111-8111-111111111111/tasks/task-170',
    },
  ],
  workspaceBindings: [
    {
      taskId: 'task-165',
      taskKey: 'ENG-165',
      workspaceId: 'ws-165',
      workspacePath: '/repo/.worktrees/eng-165',
      branch: 'supersonic/eng-165',
      hostId: 'ssh:linux-dev',
      terminalId: 'term-1',
      paneKey: 'pane-1',
      sessionId: null,
      agentState: 'blocked',
      runId: 'run-1',
      updatedAt: '2026-12-20T15:00:00.000Z',
    },
  ],
  runner: {
    enabled: true,
    activeCount: 1,
    pausedRoles: [
      {
        role: 'developer',
        taskId: 'task-165',
        taskKey: 'ENG-165',
        runId: 'run-1',
        workspacePath: '/repo/.worktrees/eng-165',
        workspaceId: 'ws-165',
        reason: 'blocked',
      },
    ],
  },
  alerts: [
    {
      id: 'alert-1',
      severity: 'warning',
      taskKey: 'ENG-165',
      workspaceId: 'ws-165',
      workspacePath: '/repo/.worktrees/eng-165',
      title: 'ENG-165 agent blocked',
      detail: 'Preserved Orca workspace at /repo/.worktrees/eng-165.',
      timestamp: '2026-12-20T15:00:00.000Z',
    },
  ],
  errorMessage: null,
  lastUpdatedAt: '2026-12-20T15:00:00.000Z',
}

describe('Orca sidebar view', () => {
  it('escapes HTML entities safely', () => {
    expect(escapeHtml('<script>"x" & \'y\'</script>')).toBe(
      '&lt;script&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/script&gt;',
    )
  })

  it('renders loading skeleton and empty disconnected states', () => {
    const loadingHtml = renderSidebarMarkup(createLoadingSidebarState())
    expect(loadingHtml).toContain('aria-busy="true"')
    expect(loadingHtml).toContain('Connecting')

    const emptyHtml = renderSidebarMarkup({
      ...createLoadingSidebarState(),
      loading: false,
      connectionMode: 'error',
      errorMessage: 'No .supersonic.json found.',
    })
    expect(emptyHtml).toContain('No Supersonic board connected')
    expect(emptyHtml).toContain('No .supersonic.json found.')
    expect(emptyHtml).toContain('Project ID override')
    expect(emptyHtml).toContain('supersonic login')
  })

  it('renders actionable onboarding states for missing auth, revoked sessions, and remote/SSH unpinned workspaces', () => {
    const missingAuthHtml = renderSidebarMarkup({
      ...createLoadingSidebarState(),
      loading: false,
      connectionMode: 'error',
      errorMessage:
        'Not signed in to Supersonic (MCP HTTP 401). Run "supersonic login" locally or "supersonic login --device" over SSH, then retry.',
    })
    expect(missingAuthHtml).toContain('data-onboarding-state="auth"')
    expect(missingAuthHtml).toContain('Sign in to Supersonic')
    expect(missingAuthHtml).toContain('supersonic login')
    expect(missingAuthHtml).toContain('supersonic login --device')
    expect(missingAuthHtml).toContain('Retry connection')

    const revokedHtml = renderSidebarMarkup({
      ...createLoadingSidebarState(),
      loading: false,
      connectionMode: 'revoked',
      errorMessage: 'Access revoked (token_revoked). Run supersonic login to re-authenticate.',
    })
    expect(revokedHtml).toContain('data-onboarding-state="auth"')
    expect(revokedHtml).toContain('Re-authenticate with Supersonic')
    expect(revokedHtml).toContain('supersonic login --device')

    const remoteUnpinnedHtml = renderSidebarMarkup({
      ...createLoadingSidebarState(),
      loading: false,
      connectionMode: 'error',
      focusedWorkspaceHostId: 'ssh:linux-box',
      errorMessage:
        'Focused workspace "/srv/app" is on remote host "ssh:linux-box". Set "Project ID override" in Orca Settings -> Plugins -> Supersonic.',
    })
    expect(remoteUnpinnedHtml).toContain('data-onboarding-state="remote-unpinned"')
    expect(remoteUnpinnedHtml).toContain('Pin project for remote workspace')
    expect(remoteUnpinnedHtml).toContain('ssh:linux-box')
    expect(remoteUnpinnedHtml).toContain('Project ID override')
    expect(remoteUnpinnedHtml).toContain('Board ID override')
    expect(remoteUnpinnedHtml).toContain('supersonic login --device')
  })

  it('resolves Open Web header URLs along board -> project -> projects fallback chain', () => {
    expect(
      resolveWebAppUrl({
        serverUrl: 'https://gosupersonic.sh/',
        projectId: '11111111-1111-4111-8111-111111111111',
        boardId: '22222222-2222-4222-8222-222222222222',
      }),
    ).toBe(
      'https://gosupersonic.sh/projects/11111111-1111-4111-8111-111111111111/boards/22222222-2222-4222-8222-222222222222',
    )
    expect(
      resolveWebAppUrl({
        serverUrl: 'https://gosupersonic.sh',
        projectId: '11111111-1111-4111-8111-111111111111',
        boardId: '',
      }),
    ).toBe('https://gosupersonic.sh/projects/11111111-1111-4111-8111-111111111111')
    expect(
      resolveWebAppUrl({
        serverUrl: 'https://gosupersonic.sh',
        projectId: '',
        boardId: '',
      }),
    ).toBe('https://gosupersonic.sh/projects')
  })

  it('renders live board, Open Web header button, human-gated links, workspace bindings, blocked alerts, and queue runner toggle', () => {
    const ui = createInitialSidebarUiState()
    ui.expandedTaskId = 'task-165'
    const html = renderSidebarMarkup(fixtureState, ui)

    expect(html).toContain('Engineering')
    expect(html).toContain('Live · Stream')
    expect(html).toContain('data-action="open-web"')
    expect(html).toContain('Open Web')
    expect(html).toContain(
      'data-url="https://gosupersonic.sh/projects/11111111-1111-4111-8111-111111111111/boards/22222222-2222-4222-8222-222222222222"',
    )
    expect(html).toContain('Human-gated')
    expect(html).toContain('@victor')
    expect(html).toContain('data-action="open-link"')
    expect(html).toContain(
      'data-url="https://gosupersonic.sh/projects/11111111-1111-4111-8111-111111111111/tasks/task-165"',
    )
    expect(html).toContain(
      'data-url="https://gosupersonic.sh/projects/11111111-1111-4111-8111-111111111111/tasks/task-170"',
    )
    expect(html).not.toContain('/boards/22222222-2222-4222-8222-222222222222/tasks/')
    expect(html).toContain('data-action="launch-task"')
    expect(html).toContain('data-action="open-workspace"')
    expect(html).toContain('supersonic/eng-165')
    expect(html).toContain('ssh:linux-dev')
    expect(html).toContain('ENG-165 agent blocked')
    expect(html).toContain('aria-checked="true"')
    expect(html).toContain('Use real orca/worker APIs.')
  })

  it('mounts panel, calls real panel requests and shell.openExternal, and applies pushed worker events', async () => {
    let stateListener: ((state: SidebarState) => void) | undefined
    let resultListener: ((result: ActionResult) => void) | undefined
    let focusHumanGatesListener: ((event: FocusHumanGatesEvent) => void) | undefined
    let clickHandler: ((event: SidebarClickEvent) => void) | undefined

    const fakeRoot: SidebarRootElement = {
      innerHTML: '',
      addEventListener: (_type, listener) => {
        clickHandler = listener
      },
      removeEventListener: () => {
        clickHandler = undefined
      },
    }

    const getState = vi.fn(async () => fixtureState)
    const refreshBoard = vi.fn(async () => fixtureState)
    const launchTask = vi.fn(async () => ({ ok: true, message: 'Launched ENG-165' }))
    const toggleRunner = vi.fn(async () => ({ ok: true, message: 'Paused runner' }))
    const resumeRole = vi.fn(async () => ({ ok: true, message: 'Resumed developer' }))
    const openWorkspace = vi.fn(async () => ({ ok: true, message: 'Opened ws-165' }))
    const openWeb = vi.fn(async (input: { url: string | null }): Promise<OpenWebResult> => ({
      ok: true,
      opened: true,
      method: 'orca',
      url: input.url ?? 'https://gosupersonic.sh/projects',
      message: `Opened in Orca browser: ${input.url ?? 'https://gosupersonic.sh/projects'}`,
      fallbackReason: null,
    }))
    const dismissAlert = vi.fn(async () => ({ ...fixtureState, alerts: [] }))
    const openExternal = vi.fn(async () => ({ opened: true }))

    const client: SidebarPanelClient = {
      getState,
      refreshBoard,
      launchTask,
      toggleRunner,
      resumeRole,
      openWorkspace,
      openWeb,
      dismissAlert,
      openExternal,
      onStateChanged: (listener) => {
        stateListener = listener
        return () => {
          stateListener = undefined
        }
      },
      onActionResult: (listener) => {
        resultListener = listener
        return () => {
          resultListener = undefined
        }
      },
      onFocusHumanGates: (listener) => {
        focusHumanGatesListener = listener
        return () => {
          focusHumanGatesListener = undefined
        }
      },
    }

    const mounted = mountSidebarPanel(fakeRoot, client)
    await Promise.resolve()

    expect(getState).toHaveBeenCalledTimes(1)
    expect(mounted.getState().snapshot?.board.key).toBe('ENG')

    clickHandler?.(makeClickEvent({ action: 'launch-task', taskId: 'task-165' }))
    clickHandler?.(
      makeClickEvent({
        action: 'open-web',
        url: 'https://gosupersonic.sh/projects/11111111-1111-4111-8111-111111111111/boards/22222222-2222-4222-8222-222222222222',
      }),
    )
    clickHandler?.(
      makeClickEvent({
        action: 'open-link',
        taskId: 'task-170',
        url: 'https://gosupersonic.sh/projects/p/tasks/task-170',
      }),
    )
    clickHandler?.(makeClickEvent({ action: 'toggle-runner', enabled: 'false' }))
    clickHandler?.(makeClickEvent({ action: 'resume-role', role: 'developer' }))
    clickHandler?.(makeClickEvent({ action: 'open-workspace', workspaceId: 'ws-165' }))
    clickHandler?.(makeClickEvent({ action: 'dismiss-alert', alertId: 'alert-1' }))
    clickHandler?.(makeClickEvent({ action: 'refresh-board' }))
    clickHandler?.(makeClickEvent({ action: 'select-stage', stage: 'Ready' }))
    clickHandler?.(makeClickEvent({ action: 'toggle-expand', taskId: 'task-165' }))

    await Promise.resolve()

    expect(launchTask).toHaveBeenCalledWith({
      taskId: 'task-165',
      agent: null,
      inPlace: false,
    })
    expect(openWeb).toHaveBeenCalledWith({
      url: 'https://gosupersonic.sh/projects/11111111-1111-4111-8111-111111111111/boards/22222222-2222-4222-8222-222222222222',
    })
    expect(openWeb).toHaveBeenCalledWith({
      url: 'https://gosupersonic.sh/projects/p/tasks/task-170',
    })
    expect(openExternal).not.toHaveBeenCalled()
    expect(toggleRunner).toHaveBeenCalledWith({ enabled: false })
    expect(resumeRole).toHaveBeenCalledWith({ role: 'developer' })
    expect(openWorkspace).toHaveBeenCalledWith({ workspaceId: 'ws-165' })
    expect(dismissAlert).toHaveBeenCalledWith({ alertId: 'alert-1' })
    expect(refreshBoard).toHaveBeenCalledTimes(1)

    stateListener?.(fixtureState)
    resultListener?.({ ok: true, message: 'Launched ENG-165' })
    expect(fakeRoot.innerHTML).toContain('Launched ENG-165')

    focusHumanGatesListener?.({ count: 1, taskKeys: ['ENG-170'] })
    expect(fakeRoot.innerHTML).toContain('gate-section is-highlighted')
    expect(fakeRoot.innerHTML).toContain('ENG-170')
    expect(fakeRoot.innerHTML).toContain('click Review')

    mounted.destroy()
  })

  it('falls back to shell.openExternal when embedded openWeb fails or openWebIn is external, and blocks rejected URLs', async () => {
    let clickHandler: ((event: SidebarClickEvent) => void) | undefined
    const fakeRoot: SidebarRootElement = {
      innerHTML: '',
      addEventListener: (_type, listener) => {
        clickHandler = listener
      },
      removeEventListener: () => {
        clickHandler = undefined
      },
    }

    const openWeb = vi.fn(async (input: { url: string | null }): Promise<OpenWebResult> => ({
      ok: false,
      opened: false,
      method: 'external_required',
      url: input.url ?? 'https://gosupersonic.sh/projects',
      message: 'Orca browser unavailable',
      fallbackReason: 'orca open-url failed: ENOENT',
    }))
    const openExternal = vi.fn(async () => ({ opened: true }))

    const client: SidebarPanelClient = {
      getState: vi.fn(async () => fixtureState),
      refreshBoard: vi.fn(async () => fixtureState),
      launchTask: vi.fn(async () => ({ ok: true, message: 'ok' })),
      toggleRunner: vi.fn(async () => ({ ok: true, message: 'ok' })),
      resumeRole: vi.fn(async () => ({ ok: true, message: 'ok' })),
      openWorkspace: vi.fn(async () => ({ ok: true, message: 'ok' })),
      openWeb,
      dismissAlert: vi.fn(async () => fixtureState),
      openExternal,
      onStateChanged: () => () => undefined,
      onActionResult: () => () => undefined,
    }

    const mounted = mountSidebarPanel(fakeRoot, client, fixtureState)
    await Promise.resolve()

    // 1. Embedded fails -> falls back cleanly to shell.openExternal
    clickHandler?.(
      makeClickEvent({
        action: 'open-link',
        url: 'https://gosupersonic.sh/projects/p/tasks/task-170',
      }),
    )
    await vi.waitFor(() => {
      expect(openExternal).toHaveBeenCalledWith('https://gosupersonic.sh/projects/p/tasks/task-170')
    })
    expect(fakeRoot.innerHTML).toContain('Opened in system browser:')

    // 2. Rejected unsafe URL -> never falls back to openExternal
    openWeb.mockResolvedValueOnce({
      ok: false,
      opened: false,
      method: 'rejected',
      url: '',
      message: 'Refusing to open web URL containing sensitive credential query parameter "token".',
      fallbackReason: 'rejected',
    })
    clickHandler?.(
      makeClickEvent({
        action: 'open-link',
        url: 'https://gosupersonic.sh/projects?token=secret',
      }),
    )
    await vi.waitFor(() => {
      expect(fakeRoot.innerHTML).toContain('Refusing to open web URL')
    })
    expect(openExternal).toHaveBeenCalledTimes(1)

    // 3. openWebIn === 'external' -> calls shell.openExternal directly without worker hop (preserves user activation)
    mounted.updateState({ ...fixtureState, openWebIn: 'external' })
    openWeb.mockClear()
    clickHandler?.(
      makeClickEvent({
        action: 'open-web',
        url: 'https://gosupersonic.sh/projects/11111111-1111-4111-8111-111111111111/boards/22222222-2222-4222-8222-222222222222',
      }),
    )
    await vi.waitFor(() => {
      expect(openExternal).toHaveBeenCalledWith(
        'https://gosupersonic.sh/projects/11111111-1111-4111-8111-111111111111/boards/22222222-2222-4222-8222-222222222222',
      )
    })
    expect(openWeb).not.toHaveBeenCalled()

    mounted.destroy()
  })
})
