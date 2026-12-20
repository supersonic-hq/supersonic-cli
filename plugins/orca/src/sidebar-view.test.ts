import { describe, expect, it } from 'vitest'
import type { SidebarState, SidebarToWorkerMessage } from './protocol'
import {
  createInitialSidebarUiState,
  createLoadingSidebarState,
  escapeHtml,
  mountSidebarPanel,
  renderSidebarMarkup,
  type SidebarBridge,
  type SidebarClickEvent,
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
        id: 'task-135',
        key: 'ENG-135',
        title: 'Implement Orca plugin adapter',
        status: 'Ready',
        role: 'developer',
        assignee_kind: 'role',
        leased: false,
        checkpoint: 'Ready to implement sidebar and worker.',
      },
      {
        id: 'task-140',
        key: 'ENG-140',
        title: 'Approve v0.1.0 release mirror',
        status: 'Human review',
        role: null,
        assignee_kind: 'human',
        assignee_handle: 'victor',
        leased: false,
      },
    ],
  },
  humanGated: [
    {
      task: {
        id: 'task-140',
        key: 'ENG-140',
        title: 'Approve v0.1.0 release mirror',
        status: 'Human review',
        role: null,
        assignee_kind: 'human',
        assignee_handle: 'victor',
        leased: false,
      },
      deepLink:
        'https://gosupersonic.sh/projects/11111111-1111-4111-8111-111111111111/boards/22222222-2222-4222-8222-222222222222/tasks/task-140',
    },
  ],
  worktreeBindings: [
    {
      taskId: 'task-135',
      taskKey: 'ENG-135',
      worktreeId: 'wt-135',
      worktreePath: '/repo/.orca/worktrees/eng-135',
      branch: 'supersonic/eng-135',
      agentId: 'agent-1',
      agentStatus: 'blocked',
      dirty: true,
      updatedAt: '2026-12-20T08:05:00.000Z',
    },
  ],
  runner: {
    enabled: true,
    activeCount: 1,
    pausedRoles: [
      {
        role: 'developer',
        taskId: 'task-135',
        taskKey: 'ENG-135',
        runId: 'run-1',
        worktreePath: '/repo/.orca/worktrees/eng-135',
        reason: 'blocked',
      },
    ],
  },
  alerts: [
    {
      id: 'alert-1',
      severity: 'warning',
      taskKey: 'ENG-135',
      worktreePath: '/repo/.orca/worktrees/eng-135',
      title: 'ENG-135 agent blocked',
      detail: 'Preserved worktree at /repo/.orca/worktrees/eng-135.',
      timestamp: '2026-12-20T08:05:00.000Z',
    },
  ],
  errorMessage: null,
  lastUpdatedAt: '2026-12-20T08:05:00.000Z',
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
  })

  it('renders live board, human-gated deep-links, worktree bindings, blocked alerts, and queue runner toggle', () => {
    const ui = createInitialSidebarUiState()
    ui.expandedTaskId = 'task-135'
    const html = renderSidebarMarkup(fixtureState, ui)

    expect(html).toContain('Engineering')
    expect(html).toContain('Live · Stream')
    expect(html).toContain('Human-gated')
    expect(html).toContain('@victor')
    expect(html).toContain('data-action="open-link"')
    expect(html).toContain('data-action="launch-task"')
    expect(html).toContain('supersonic/eng-135')
    expect(html).toContain('ENG-135 agent blocked')
    expect(html).toContain('aria-checked="true"')
    expect(html).toContain('Ready to implement sidebar and worker.')
  })

  it('mounts panel, handles worker messages, and dispatches click actions through the bridge', () => {
    const sent: SidebarToWorkerMessage[] = []
    let messageHandler: ((raw: unknown) => void) | undefined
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

    const bridge: SidebarBridge = {
      send: (msg) => {
        sent.push(msg)
      },
      onMessage: (listener) => {
        messageHandler = listener
        return () => {
          messageHandler = undefined
        }
      },
    }

    const mounted = mountSidebarPanel(fakeRoot, bridge)
    expect(sent[0]).toEqual({ type: 'sidebar:ready' })

    messageHandler?.({ type: 'state:snapshot', payload: fixtureState })
    expect(mounted.getState().snapshot?.board.key).toBe('ENG')
    expect(fakeRoot.innerHTML).toContain('ENG-135')

    clickHandler?.(makeClickEvent({ action: 'launch-task', taskId: 'task-135' }))
    clickHandler?.(
      makeClickEvent({
        action: 'open-link',
        taskId: 'task-140',
        url: 'https://gosupersonic.sh/projects/p/boards/b/tasks/task-140',
      }),
    )
    clickHandler?.(makeClickEvent({ action: 'toggle-runner', enabled: 'false' }))
    clickHandler?.(makeClickEvent({ action: 'resume-role', role: 'developer' }))
    clickHandler?.(
      makeClickEvent({
        action: 'focus-worktree',
        worktreePath: '/repo/.orca/worktrees/eng-135',
        worktreeId: 'wt-135',
      }),
    )
    clickHandler?.(makeClickEvent({ action: 'dismiss-alert', alertId: 'alert-1' }))
    clickHandler?.(makeClickEvent({ action: 'refresh-board' }))
    clickHandler?.(makeClickEvent({ action: 'select-stage', stage: 'Ready' }))
    clickHandler?.(makeClickEvent({ action: 'toggle-expand', taskId: 'task-135' }))

    expect(sent.map((m) => m.type)).toEqual([
      'sidebar:ready',
      'task:launch',
      'task:open_link',
      'runner:toggle',
      'runner:resume_role',
      'worktree:focus',
      'alert:dismiss',
      'board:refresh',
    ])

    messageHandler?.({
      type: 'action:result',
      payload: { ok: true, message: 'Launched ENG-135' },
    })
    expect(fakeRoot.innerHTML).toContain('Launched ENG-135')

    mounted.destroy()
  })
})
