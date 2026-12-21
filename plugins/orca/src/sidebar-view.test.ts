import { describe, expect, it, vi } from 'vitest'
import type {
  ActionResult,
  DocumentUpdatedEvent,
  FocusHumanGatesEvent,
  OpenWebResult,
  ReadDocumentResult,
  SidebarState,
  SwitchTabEvent,
} from './protocol'
import {
  buildSidebarCalendarAgenda,
  buildSidebarDocsTree,
  createInitialSidebarUiState,
  createLoadingSidebarState,
  escapeHtml,
  mountSidebarPanel,
  renderSidebarMarkup,
  resolveWebAppUrl,
  type SidebarClickEvent,
  type SidebarInputEvent,
  type SidebarPanelClient,
  type SidebarRootElement,
} from './sidebar-view'

function makeClickEvent(dataset: Record<string, string>): SidebarClickEvent {
  return {
    target: {
      closest: () => ({ dataset }),
    },
    preventDefault: vi.fn(),
  }
}

function makeInputEvent(value: string, dataset: Record<string, string>): SidebarInputEvent {
  return {
    target: {
      value,
      dataset,
    },
  }
}

function createFakeSidebarRoot(): {
  root: SidebarRootElement
  click: (event: SidebarClickEvent) => void
  input: (event: SidebarInputEvent) => void
} {
  let clickHandler: ((event: SidebarClickEvent) => void) | undefined
  let inputHandler: ((event: SidebarInputEvent) => void) | undefined

  function addEventListener(
    ...args:
      | ['click', (event: SidebarClickEvent) => void]
      | ['input', (event: SidebarInputEvent) => void]
  ): void {
    if (args[0] === 'click') {
      clickHandler = args[1]
    } else {
      inputHandler = args[1]
    }
  }

  function removeEventListener(type: 'click', listener: (event: SidebarClickEvent) => void): void
  function removeEventListener(type: 'input', listener: (event: SidebarInputEvent) => void): void
  function removeEventListener(type: 'click' | 'input'): void {
    if (type === 'click') {
      clickHandler = undefined
    } else {
      inputHandler = undefined
    }
  }

  const root: SidebarRootElement = {
    innerHTML: '',
    addEventListener,
    removeEventListener,
  }

  return {
    root,
    click: (event) => clickHandler?.(event),
    input: (event) => inputHandler?.(event),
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
        due_date: '2026-12-22',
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
        due_date: '2026-12-18',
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
        due_date: '2026-12-18',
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
  docs: {
    pages: [
      { id: 'doc-root', title: 'Architecture', parent_id: null, position: 0 },
      { id: 'doc-child', title: 'Orca Plugin Spec', parent_id: 'doc-root', position: 0 },
      {
        id: 'doc-archived',
        title: 'Archived Draft',
        parent_id: null,
        position: 1,
        archive_root_id: 'doc-archived',
      },
    ],
    loaded: true,
    loading: false,
    error: null,
  },
  calendar: {
    events: [
      {
        id: 'ev-upcoming',
        title: 'Release Sync',
        starts_at: '2026-12-21T14:00:00Z',
        ends_at: '2026-12-21T15:00:00Z',
        document_id: 'doc-child',
        task_ids: ['task-165'],
      },
      {
        id: 'ev-past',
        title: 'Sprint Kickoff',
        starts_at: '2026-12-15T09:00:00Z',
        ends_at: '2026-12-15T10:00:00Z',
        document_id: null,
        task_ids: [],
      },
    ],
    loaded: true,
    loading: false,
    error: null,
  },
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
    const fake = createFakeSidebarRoot()
    const fakeRoot = fake.root
    const clickHandler = fake.click

    const getState = vi.fn(async () => fixtureState)
    const refreshBoard = vi.fn(async () => fixtureState)
    const getDocs = vi.fn(async () => fixtureState)
    const readDocument = vi.fn(async (): Promise<ReadDocumentResult> => ({
      ok: true,
      document: {
        id: 'doc-child',
        title: 'Orca Plugin Spec',
        revision: 4,
        markdown: '# Spec\n\n- [x] Read-only Docs',
      },
      message: null,
    }))
    const getCalendar = vi.fn(async () => fixtureState)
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
      getDocs,
      readDocument,
      getCalendar,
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
    const fake = createFakeSidebarRoot()
    const fakeRoot = fake.root
    const clickHandler = fake.click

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
      getDocs: vi.fn(async () => fixtureState),
      readDocument: vi.fn(async () => ({ ok: false, document: null, message: 'unused' })),
      getCalendar: vi.fn(async () => fixtureState),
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

  it('builds nested Docs tree with collapse and filter, and day-grouped Calendar agenda with past toggle', () => {
    const fullTree = buildSidebarDocsTree(fixtureState.docs.pages)
    expect(fullTree.map((n) => [n.page.id, n.depth, n.hasChildren])).toEqual([
      ['doc-root', 0, true],
      ['doc-child', 1, false],
    ])

    const collapsed = buildSidebarDocsTree(fixtureState.docs.pages, new Set(['doc-root']))
    expect(collapsed.map((n) => n.page.id)).toEqual(['doc-root'])

    // Filter keeps ancestor context even when collapsed
    const filtered = buildSidebarDocsTree(fixtureState.docs.pages, new Set(['doc-root']), 'orca')
    expect(filtered.map((n) => n.page.id)).toEqual(['doc-root', 'doc-child'])

    const upcomingAgenda = buildSidebarCalendarAgenda({
      events: fixtureState.calendar.events,
      tasks: fixtureState.snapshot!.tasks,
      showPast: false,
      nowIso: '2026-12-21T10:00:00Z',
    })
    expect(upcomingAgenda.groups.map((g) => g.dateKey)).toEqual(['2026-12-21', '2026-12-22'])
    expect(upcomingAgenda.groups[0]?.isToday).toBe(true)
    expect(upcomingAgenda.hiddenPastCount).toBe(2)

    const withPastAgenda = buildSidebarCalendarAgenda({
      events: fixtureState.calendar.events,
      tasks: fixtureState.snapshot!.tasks,
      showPast: true,
      nowIso: '2026-12-21T10:00:00Z',
    })
    expect(withPastAgenda.groups.map((g) => g.dateKey)).toEqual([
      '2026-12-21',
      '2026-12-22',
      '2026-12-18',
      '2026-12-15',
    ])
    expect(withPastAgenda.hiddenPastCount).toBe(0)
  })

  it('renders Board | Docs | Calendar tabs with XSS-safe Markdown reader, empty/loading/error states, and cross-tab jumps', async () => {
    let switchTabListener: ((event: SwitchTabEvent) => void) | undefined
    let docUpdatedListener: ((event: DocumentUpdatedEvent) => void) | undefined
    const fake = createFakeSidebarRoot()
    const fakeRoot = fake.root
    const clickHandler = fake.click
    const inputHandler = fake.input

    const unloadedState: SidebarState = {
      ...fixtureState,
      docs: { pages: [], loaded: false, loading: false, error: null },
      calendar: { events: [], loaded: false, loading: false, error: null },
    }

    const getDocs = vi.fn(async () => ({
      ...unloadedState,
      docs: fixtureState.docs,
    }))
    const getCalendar = vi.fn(async () => fixtureState)
    const readDocument = vi.fn(
      async ({ documentId }: { documentId: string }): Promise<ReadDocumentResult> => ({
        ok: true,
        document: {
          id: documentId,
          title: 'Orca Plugin Spec',
          revision: 7,
          markdown:
            '## Security\n\n<script>alert("xss")</script>\n\n- [x] Verified [Orca Docs](https://gosupersonic.sh/docs/orca)\n- [ ] Unsafe [Bad](javascript:alert(1))',
        },
        message: null,
      }),
    )
    const openWeb = vi.fn(async (input: { url: string | null }): Promise<OpenWebResult> => ({
      ok: true,
      opened: true,
      method: 'orca',
      url: input.url ?? 'https://gosupersonic.sh/projects',
      message: `Opened: ${input.url ?? ''}`,
      fallbackReason: null,
    }))

    const client: SidebarPanelClient = {
      getState: vi.fn(async () => unloadedState),
      refreshBoard: vi.fn(async () => fixtureState),
      getDocs,
      readDocument,
      getCalendar,
      launchTask: vi.fn(async () => ({ ok: true, message: 'ok' })),
      toggleRunner: vi.fn(async () => ({ ok: true, message: 'ok' })),
      resumeRole: vi.fn(async () => ({ ok: true, message: 'ok' })),
      openWorkspace: vi.fn(async () => ({ ok: true, message: 'ok' })),
      openWeb,
      dismissAlert: vi.fn(async () => fixtureState),
      openExternal: vi.fn(async () => ({ opened: true })),
      onStateChanged: () => () => undefined,
      onActionResult: () => () => undefined,
      onSwitchTab: (listener) => {
        switchTabListener = listener
        return () => {
          switchTabListener = undefined
        }
      },
      onDocumentUpdated: (listener) => {
        docUpdatedListener = listener
        return () => {
          docUpdatedListener = undefined
        }
      },
    }

    const mounted = mountSidebarPanel(fakeRoot, client, unloadedState)
    await Promise.resolve()

    // Segmented tabs rendered
    expect(fakeRoot.innerHTML).toContain('data-action="select-tab"')
    expect(fakeRoot.innerHTML).toContain('data-tab="docs"')
    expect(fakeRoot.innerHTML).toContain('data-tab="calendar"')

    // Switch to Docs tab -> triggers getDocs
    clickHandler?.(makeClickEvent({ action: 'select-tab', tab: 'docs' }))
    await vi.waitFor(() => {
      expect(getDocs).toHaveBeenCalledTimes(1)
    })
    expect(fakeRoot.innerHTML).toContain('Architecture')
    expect(fakeRoot.innerHTML).toContain('Orca Plugin Spec')
    expect(fakeRoot.innerHTML).not.toContain('Archived Draft')

    // Quick filter input
    inputHandler?.(makeInputEvent('Orca', { role: 'docs-filter' }))
    expect(fakeRoot.innerHTML).toContain('Orca Plugin Spec')

    // Open document -> Read mode with XSS sanitization + rev badge + Open in Web
    clickHandler?.(makeClickEvent({ action: 'open-doc', documentId: 'doc-child' }))
    await vi.waitFor(() => {
      expect(readDocument).toHaveBeenCalledWith({ documentId: 'doc-child' })
    })
    expect(fakeRoot.innerHTML).toContain('rev 7')
    expect(fakeRoot.innerHTML).toContain('data-action="docs-back"')
    expect(fakeRoot.innerHTML).toContain(
      'https://gosupersonic.sh/projects/11111111-1111-4111-8111-111111111111/documents/doc-child',
    )
    expect(fakeRoot.innerHTML).not.toContain('<script>')
    expect(fakeRoot.innerHTML).not.toContain('javascript:')
    expect(fakeRoot.innerHTML).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;')
    expect(fakeRoot.innerHTML).toContain('data-url="https://gosupersonic.sh/docs/orca"')

    // Live document.updated event refreshes the open document
    docUpdatedListener?.({ documentId: 'doc-child' })
    await vi.waitFor(() => {
      expect(readDocument).toHaveBeenCalledTimes(2)
    })

    // Back returns to tree
    clickHandler?.(makeClickEvent({ action: 'docs-back' }))
    expect(fakeRoot.innerHTML).toContain('role="tree"')

    // Command-driven switch to Calendar tab
    switchTabListener?.({ tab: 'calendar', documentId: null })
    await vi.waitFor(() => {
      expect(getCalendar).toHaveBeenCalledTimes(1)
    })

    // Render Calendar tab with deterministic nowIso to verify Event vs DUE & past toggle
    const calUi = createInitialSidebarUiState()
    calUi.activeTab = 'calendar'
    calUi.calendarNowIso = '2026-12-21T10:00:00Z'
    const calHtml = renderSidebarMarkup(fixtureState, calUi)
    expect(calHtml).toContain('Release Sync')
    expect(calHtml).toContain('Event')
    expect(calHtml).toContain('DUE')
    expect(calHtml).toContain('ENG-165')
    expect(calHtml).toContain('Show past (2)')
    expect(calHtml).not.toContain('Sprint Kickoff')

    calUi.calendarShowPast = true
    const calPastHtml = renderSidebarMarkup(fixtureState, calUi)
    expect(calPastHtml).toContain('Sprint Kickoff')
    expect(calPastHtml).toContain('OVERDUE')
    expect(calPastHtml).toContain('ENG-170')

    // Cross-tab jump from Calendar event -> linked doc opens Docs reader
    clickHandler?.(makeClickEvent({ action: 'jump-doc', documentId: 'doc-child' }))
    await vi.waitFor(() => {
      expect(readDocument).toHaveBeenCalledTimes(3)
    })
    expect(fakeRoot.innerHTML).toContain('docs-reader')

    // Cross-tab jump from Calendar -> linked task switches to Board & expands task
    clickHandler?.(makeClickEvent({ action: 'jump-task', taskId: 'task-165' }))
    expect(fakeRoot.innerHTML).toContain('Board queue')
    expect(fakeRoot.innerHTML).toContain('Use real orca/worker APIs.')

    // Empty and error states for Docs and Calendar
    const emptyDocsUi = createInitialSidebarUiState()
    emptyDocsUi.activeTab = 'docs'
    const emptyDocsHtml = renderSidebarMarkup(
      { ...fixtureState, docs: { pages: [], loaded: true, loading: false, error: null } },
      emptyDocsUi,
    )
    expect(emptyDocsHtml).toContain('No documents yet')

    const errorDocsHtml = renderSidebarMarkup(
      {
        ...fixtureState,
        docs: { pages: [], loaded: false, loading: false, error: 'MCP HTTP 500' },
      },
      emptyDocsUi,
    )
    expect(errorDocsHtml).toContain('Could not load documents')
    expect(errorDocsHtml).toContain('MCP HTTP 500')

    const emptyCalUi = createInitialSidebarUiState()
    emptyCalUi.activeTab = 'calendar'
    const emptyCalHtml = renderSidebarMarkup(
      {
        ...fixtureState,
        snapshot: { ...fixtureState.snapshot!, tasks: [] },
        calendar: { events: [], loaded: true, loading: false, error: null },
      },
      emptyCalUi,
    )
    expect(emptyCalHtml).toContain('No upcoming events or deadlines')

    mounted.destroy()
  })
})
