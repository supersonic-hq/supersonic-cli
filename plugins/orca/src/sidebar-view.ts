import {
  parseActionResult,
  parseFocusHumanGatesEvent,
  parseOpenWebResult,
  parseSidebarState,
  type ActionResult,
  type FocusHumanGatesEvent,
  type OpenWebResult,
  type OrcaAlert,
  type SidebarBoardSnapshot,
  type SidebarState,
  type SidebarTaskSummary,
  type WorkspaceBinding,
} from './protocol'

function isHumanGated(task: SidebarTaskSummary, snapshot: SidebarBoardSnapshot): boolean {
  if (task.assignee_kind === 'human') {
    return true
  }
  const stageMeta = snapshot.board.statuses[task.status]
  return stageMeta?.kind === 'human'
}

function buildTaskDeepLink(serverUrl: string, projectId: string, taskId: string): string {
  const base = (serverUrl || 'https://gosupersonic.sh').trim().replace(/\/+$/, '')
  return `${base}/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`
}

export function resolveWebAppUrl(
  state: Pick<SidebarState, 'serverUrl' | 'projectId' | 'boardId'>,
): string {
  const base = (state.serverUrl || 'https://gosupersonic.sh').trim().replace(/\/+$/, '')
  const projectId = state.projectId.trim()
  const boardId = state.boardId.trim()
  if (projectId && boardId) {
    return `${base}/projects/${encodeURIComponent(projectId)}/boards/${encodeURIComponent(boardId)}`
  }
  if (projectId) {
    return `${base}/projects/${encodeURIComponent(projectId)}`
  }
  return `${base}/projects`
}

/**
 * Narrow panel adapter backed by real `window.orca` (`OrcaFrameApi`):
 * - `request` -> `window.orca.plugin.request(name, input)`
 * - `onStateChanged` / `onActionResult` -> `window.orca.plugin.on(...)`
 * - `openExternal` -> `window.orca.shell.openExternal(url)` (with user click gesture)
 * - `onThemeChanged` -> `window.orca.on('theme', ...)`
 */
export interface SidebarPanelClient {
  getState(): Promise<SidebarState>
  refreshBoard(): Promise<SidebarState>
  launchTask(input: {
    taskId: string
    agent: string | null
    inPlace: boolean
  }): Promise<ActionResult>
  toggleRunner(input: { enabled: boolean }): Promise<ActionResult>
  resumeRole(input: { role: string }): Promise<ActionResult>
  openWorkspace(input: { workspaceId: string }): Promise<ActionResult>
  openWeb(input: { url: string | null }): Promise<OpenWebResult>
  dismissAlert(input: { alertId: string }): Promise<SidebarState>
  openExternal(url: string): Promise<{ opened: boolean; reason?: string }>
  onStateChanged(listener: (state: SidebarState) => void): () => void
  onActionResult(listener: (result: ActionResult) => void): () => void
  onFocusHumanGates?(listener: (event: FocusHumanGatesEvent) => void): () => void
  onThemeChanged?(listener: (colorScheme: 'light' | 'dark') => void): () => void
}

export interface SidebarActionElement {
  readonly dataset: DOMStringMap | Record<string, string | undefined>
}

export interface SidebarClickTarget {
  closest(selector: string): SidebarActionElement | null
}

export interface SidebarClickEvent {
  readonly target: EventTarget | SidebarClickTarget | null
}

export interface SidebarRootElement {
  innerHTML: string
  addEventListener(type: 'click', listener: (event: SidebarClickEvent) => void): void
  removeEventListener(type: 'click', listener: (event: SidebarClickEvent) => void): void
}

function hasClosest(target: unknown): target is SidebarClickTarget {
  return (
    typeof target === 'object' &&
    target !== null &&
    'closest' in target &&
    typeof target.closest === 'function'
  )
}

export interface SidebarUiState {
  selectedStage: string
  expandedTaskId: string | null
  launchingTaskIds: Set<string>
  highlightHumanGates: boolean
  toastMessage: string | null
  toastOk: boolean
}

export function createInitialSidebarUiState(): SidebarUiState {
  return {
    selectedStage: 'ALL',
    expandedTaskId: null,
    launchingTaskIds: new Set<string>(),
    highlightHumanGates: false,
    toastMessage: null,
    toastOk: true,
  }
}

export function createLoadingSidebarState(): SidebarState {
  return {
    loading: true,
    connectionMode: 'connecting',
    serverUrl: 'https://gosupersonic.sh',
    projectId: '',
    boardId: '',
    openWebIn: 'embedded',
    focusedWorkspaceId: null,
    focusedWorkspaceHostId: null,
    snapshot: null,
    humanGated: [],
    workspaceBindings: [],
    runner: {
      enabled: false,
      activeCount: 0,
      pausedRoles: [],
    },
    alerts: [],
    errorMessage: null,
    lastUpdatedAt: null,
  }
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

const ICONS = {
  brand:
    '<svg class="icon icon-brand" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M3 10.5L17 4l-4.5 12-3.2-4.2L3 10.5Z" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/><path d="M9.3 11.8L17 4" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"/></svg>',
  refresh:
    '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M13.2 8a5.2 5.2 0 1 1-1.35-3.5M13.2 2.8v2.7h-2.7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  play: '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M5 3.6l7.2 4.4L5 12.4V3.6Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
  external:
    '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M9.5 3h3.5v3.5M13 3L7.2 8.8M11.5 9.2v2.8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5.5a1 1 0 0 1 1-1h2.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  branch:
    '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="4.5" cy="3.8" r="1.6" stroke="currentColor" stroke-width="1.5"/><circle cx="4.5" cy="12.2" r="1.6" stroke="currentColor" stroke-width="1.5"/><circle cx="11.5" cy="6.8" r="1.6" stroke="currentColor" stroke-width="1.5"/><path d="M4.5 5.4v5.2M4.5 9.2c0-1.4 1.2-2.4 3-2.4h2.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  shield:
    '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.2l4.8 1.8v3.9c0 3-2 4.9-4.8 5.9-2.8-1-4.8-2.9-4.8-5.9V4L8 2.2Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 5.5v3M8 10.6h.01" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  alert:
    '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.4L14 13H2L8 2.4Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 6.2v3M8 11.2h.01" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  close:
    '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.5 4.5l7 7m0-7l-7 7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  chevron:
    '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M5.5 6.5L8 9l2.5-2.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  key: '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="5.5" cy="8" r="2.6" stroke="currentColor" stroke-width="1.5"/><path d="M8.1 8H14M11.6 8v2.2M13.6 8v1.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  globe:
    '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.5"/><path d="M2.8 8h10.4M8 2.5c1.7 1.6 2.5 3.5 2.5 5.5S9.7 11.9 8 13.5C6.3 11.9 5.5 10 5.5 8S6.3 4.1 8 2.5Z" stroke="currentColor" stroke-width="1.5"/></svg>',
} as const

function connectionLabel(mode: SidebarState['connectionMode']): { label: string; tone: string } {
  switch (mode) {
    case 'stream':
      return { label: 'Live · Stream', tone: 'success' }
    case 'poll':
      return { label: 'Live · Poll', tone: 'info' }
    case 'connecting':
      return { label: 'Connecting', tone: 'neutral' }
    case 'revoked':
      return { label: 'Access revoked', tone: 'danger' }
    case 'error':
    default:
      return { label: 'Disconnected', tone: 'danger' }
  }
}

function agentStateLabel(status: WorkspaceBinding['agentState']): { label: string; tone: string } {
  switch (status) {
    case 'working':
      return { label: 'Working', tone: 'success' }
    case 'blocked':
      return { label: 'Blocked', tone: 'warning' }
    case 'waiting':
      return { label: 'Waiting', tone: 'warning' }
    case 'done':
      return { label: 'Done', tone: 'info' }
    case 'idle':
    default:
      return { label: 'Idle', tone: 'neutral' }
  }
}

function renderAlerts(alerts: readonly OrcaAlert[]): string {
  if (alerts.length === 0) {
    return ''
  }
  const items = alerts
    .map((alert) => {
      const tone = alert.severity === 'error' ? 'danger' : 'warning'
      const focusBtn = alert.workspaceId
        ? `<button type="button" class="btn btn-subtle btn-xs" data-action="open-workspace" data-workspace-id="${escapeHtml(alert.workspaceId)}">Open workspace</button>`
        : ''
      return `
        <div class="alert-box alert-${tone}" role="alert">
          <div class="alert-head">
            <span class="alert-title">${ICONS.alert}<span>${escapeHtml(alert.title)}</span></span>
            <button type="button" class="icon-btn icon-btn-xs" data-action="dismiss-alert" data-alert-id="${escapeHtml(alert.id)}" aria-label="Dismiss alert">${ICONS.close}</button>
          </div>
          <p class="alert-detail">${escapeHtml(alert.detail)}</p>
          ${focusBtn ? `<div class="alert-actions">${focusBtn}</div>` : ''}
        </div>`
    })
    .join('')

  return `<section class="panel-section" aria-label="Agent alerts">${items}</section>`
}

function renderRunnerBar(state: SidebarState): string {
  const pausedMarkup =
    state.runner.pausedRoles.length > 0
      ? `<div class="paused-roles">${state.runner.pausedRoles
          .map(
            (paused) => `
            <div class="paused-role-row">
              <span class="paused-role-text">Role <strong>${escapeHtml(paused.role)}</strong> paused (${escapeHtml(paused.taskKey)})</span>
              <button type="button" class="btn btn-subtle btn-xs" data-action="resume-role" data-role="${escapeHtml(paused.role)}">Resume</button>
            </div>`,
          )
          .join('')}</div>`
      : ''

  return `
    <section class="runner-bar" aria-label="Autonomous queue runner">
      <div class="runner-bar-main">
        <div class="runner-copy">
          <span class="runner-label">Queue runner</span>
          <span class="runner-meta">${state.runner.enabled ? `Opt-in active · ${String(state.runner.activeCount)} running` : 'Opt-in off · Manual launch only'}</span>
        </div>
        <button
          type="button"
          class="switch"
          role="switch"
          aria-checked="${state.runner.enabled ? 'true' : 'false'}"
          aria-label="Toggle autonomous queue runner"
          data-action="toggle-runner"
          data-enabled="${state.runner.enabled ? 'false' : 'true'}"
        >
          <span class="switch-thumb"></span>
        </button>
      </div>
      ${pausedMarkup}
    </section>`
}

function renderHumanGatedSection(state: SidebarState, ui: SidebarUiState): string {
  if (state.humanGated.length === 0) {
    return ''
  }

  const rows = state.humanGated
    .map((item) => {
      const assignee = item.task.assignee_handle ? `@${item.task.assignee_handle}` : 'Any human'
      const reviewTitle =
        state.openWebIn === 'external'
          ? `Review ${item.task.key} in system browser`
          : `Review ${item.task.key} in Orca browser`
      return `
        <li class="gate-row">
          <div class="gate-row-info">
            <div class="gate-row-meta">
              <span class="task-key">${escapeHtml(item.task.key)}</span>
              <span class="pill pill-warning">${escapeHtml(assignee)}</span>
              <span class="stage-chip">${escapeHtml(item.task.status)}</span>
            </div>
            <p class="task-title">${escapeHtml(item.task.title)}</p>
          </div>
          <button
            type="button"
            class="btn btn-warning btn-xs"
            data-action="open-link"
            data-task-id="${escapeHtml(item.task.id)}"
            data-url="${escapeHtml(item.deepLink)}"
            title="${escapeHtml(reviewTitle)}"
          >${ICONS.external}<span>Review</span></button>
        </li>`
    })
    .join('')

  return `
    <section class="panel-section gate-section ${ui.highlightHumanGates ? 'is-highlighted' : ''}" aria-label="Human-gated tasks">
      <div class="section-header">
        <h2 class="section-title">${ICONS.shield}<span>Human-gated</span></h2>
        <span class="count-badge count-badge-warning">${String(state.humanGated.length)}</span>
      </div>
      <ul class="item-list">${rows}</ul>
    </section>`
}

function renderWorkspaceBindings(bindings: readonly WorkspaceBinding[]): string {
  if (bindings.length === 0) {
    return ''
  }

  const rows = bindings
    .map((binding) => {
      const status = agentStateLabel(binding.agentState)
      const remoteTag =
        binding.hostId && binding.hostId !== 'local'
          ? `<span class="pill pill-neutral">${escapeHtml(binding.hostId)}</span>`
          : ''
      return `
        <li class="worktree-row">
          <div class="worktree-row-top">
            <div class="worktree-row-ids">
              <span class="task-key">${escapeHtml(binding.taskKey)}</span>
              <span class="status-pill status-${status.tone}">
                <span class="status-dot"></span>${escapeHtml(status.label)}
              </span>
              ${remoteTag}
            </div>
            <button
              type="button"
              class="btn btn-subtle btn-xs"
              data-action="open-workspace"
              data-workspace-id="${escapeHtml(binding.workspaceId)}"
            >Open</button>
          </div>
          <div class="worktree-branch mono">${ICONS.branch}<span>${escapeHtml(binding.branch)}</span></div>
        </li>`
    })
    .join('')

  return `
    <section class="panel-section" aria-label="Active workspaces">
      <div class="section-header">
        <h2 class="section-title">Active workspaces</h2>
        <span class="count-badge">${String(bindings.length)}</span>
      </div>
      <ul class="item-list">${rows}</ul>
    </section>`
}

function renderTaskRow(
  task: SidebarTaskSummary,
  state: SidebarState,
  ui: SidebarUiState,
  binding: WorkspaceBinding | undefined,
): string {
  const snapshot = state.snapshot!
  const humanGated = isHumanGated(task, snapshot)
  const deepLink = buildTaskDeepLink(state.serverUrl, state.projectId, task.id)
  const isLaunching = ui.launchingTaskIds.has(task.id)
  const isExpanded = ui.expandedTaskId === task.id

  const badges: string[] = []
  if (task.role) {
    badges.push(`<span class="pill pill-neutral">${escapeHtml(task.role)}</span>`)
  }
  if (humanGated) {
    badges.push('<span class="pill pill-warning">Human-gated</span>')
  } else if (task.leased) {
    badges.push('<span class="pill pill-info">Leased</span>')
  }
  if (binding) {
    const status = agentStateLabel(binding.agentState)
    badges.push(
      `<span class="status-pill status-${status.tone}"><span class="status-dot"></span>${escapeHtml(status.label)}</span>`,
    )
  }

  const openLinkTitle =
    state.openWebIn === 'external'
      ? `Open ${task.key} in system browser`
      : `Open ${task.key} in Orca browser`

  const primaryAction = humanGated
    ? `<button type="button" class="btn btn-warning btn-xs" data-action="open-link" data-task-id="${escapeHtml(task.id)}" data-url="${escapeHtml(deepLink)}" title="${escapeHtml(openLinkTitle)}">${ICONS.external}<span>Open web</span></button>`
    : `<button type="button" class="btn btn-primary btn-xs" data-action="launch-task" data-task-id="${escapeHtml(task.id)}" ${isLaunching ? 'disabled' : ''}>${ICONS.play}<span>${isLaunching ? 'Launching…' : 'Launch'}</span></button>`

  const checkpointMarkup = isExpanded
    ? `<div class="task-detail">
        <p class="task-detail-stage">Stage: <strong>${escapeHtml(task.status)}</strong></p>
        <p class="task-detail-checkpoint">${task.checkpoint ? escapeHtml(task.checkpoint) : 'No checkpoint recorded yet.'}</p>
      </div>`
    : ''

  return `
    <li class="task-row ${isExpanded ? 'is-expanded' : ''}">
      <div class="task-row-head">
        <button
          type="button"
          class="task-expand-btn"
          data-action="toggle-expand"
          data-task-id="${escapeHtml(task.id)}"
          aria-expanded="${isExpanded ? 'true' : 'false'}"
        >
          <span class="task-key">${escapeHtml(task.key)}</span>
          <span class="task-title">${escapeHtml(task.title)}</span>
          <span class="expand-chevron">${ICONS.chevron}</span>
        </button>
      </div>
      <div class="task-row-foot">
        <div class="task-badges">${badges.join('')}</div>
        <div class="task-actions">
          <button
            type="button"
            class="icon-btn icon-btn-xs"
            data-action="open-link"
            data-task-id="${escapeHtml(task.id)}"
            data-url="${escapeHtml(deepLink)}"
            aria-label="${escapeHtml(openLinkTitle)}"
            title="${escapeHtml(openLinkTitle)}"
          >${ICONS.external}</button>
          ${primaryAction}
        </div>
      </div>
      ${checkpointMarkup}
    </li>`
}

type DisconnectedKind = 'auth' | 'remote-unpinned' | 'unpinned'

function classifyDisconnectedState(state: SidebarState): DisconnectedKind {
  const err = state.errorMessage ?? ''
  if (
    state.connectionMode === 'revoked' ||
    /\b401\b|\b403\b|not signed in|sign in|supersonic login|unauthoriz|unauthenticat|access revoked|credential/i.test(
      err,
    )
  ) {
    return 'auth'
  }
  const hasRemoteHost =
    state.focusedWorkspaceHostId !== null && state.focusedWorkspaceHostId !== 'local'
  if (hasRemoteHost || /remote host|ssh:|runtime:|cannot read remote/i.test(err)) {
    return 'remote-unpinned'
  }
  return 'unpinned'
}

function renderDisconnectedState(state: SidebarState): string {
  const kind = classifyDisconnectedState(state)
  const detailMarkup = state.errorMessage
    ? `<p class="onboarding-detail">${escapeHtml(state.errorMessage)}</p>`
    : ''

  if (kind === 'auth') {
    const revoked = state.connectionMode === 'revoked'
    return `
      <section class="empty-state onboarding-card" data-onboarding-state="auth" role="status">
        <div class="onboarding-head">
          <span class="onboarding-icon onboarding-icon-warning">${ICONS.key}</span>
          <h2 class="empty-title">${revoked ? 'Re-authenticate with Supersonic' : 'Sign in to Supersonic'}</h2>
        </div>
        <p class="empty-copy">${
          revoked
            ? 'Your Supersonic session was revoked or expired. Sign in again so the Orca worker can reconnect.'
            : 'No active Supersonic CLI credentials were found. Sign in once to connect this sidebar and your MCP agents.'
        }</p>
        <ol class="onboarding-steps">
          <li>Local machine: <code class="inline-cmd">supersonic login</code></li>
          <li>Remote or SSH shell: <code class="inline-cmd">supersonic login --device</code></li>
        </ol>
        ${detailMarkup}
        <div class="onboarding-actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="refresh-board">${ICONS.refresh}<span>Retry connection</span></button>
        </div>
      </section>`
  }

  if (kind === 'remote-unpinned') {
    const hostBadge =
      state.focusedWorkspaceHostId && state.focusedWorkspaceHostId !== 'local'
        ? `<span class="pill pill-neutral mono">${escapeHtml(state.focusedWorkspaceHostId)}</span>`
        : ''
    return `
      <section class="empty-state onboarding-card" data-onboarding-state="remote-unpinned" role="status">
        <div class="onboarding-head">
          <span class="onboarding-icon onboarding-icon-info">${ICONS.globe}</span>
          <h2 class="empty-title">Pin project for remote workspace</h2>
          ${hostBadge}
        </div>
        <p class="empty-copy">Orca runs this plugin worker on your desktop machine, so it cannot read a remote <code class="inline-cmd">.supersonic.json</code> over local disk.</p>
        <ol class="onboarding-steps">
          <li>Open <strong>Orca Settings → Plugins → Supersonic</strong> and set <strong>Project ID override</strong> (and optional <strong>Board ID override</strong>).</li>
          <li>Sign in on the remote host with <code class="inline-cmd">supersonic login --device</code> so launched agents authenticate.</li>
        </ol>
        ${detailMarkup}
        <div class="onboarding-actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="refresh-board">${ICONS.refresh}<span>Retry connection</span></button>
        </div>
      </section>`
  }

  return `
    <section class="empty-state onboarding-card" data-onboarding-state="unpinned" role="status">
      <div class="onboarding-head">
        <span class="onboarding-icon">${ICONS.brand}</span>
        <h2 class="empty-title">No Supersonic board connected</h2>
      </div>
      <p class="empty-copy">Connect this Orca workspace to a Supersonic project to browse tasks and launch agents.</p>
      <ol class="onboarding-steps">
        <li>Add <code class="inline-cmd">.supersonic.json</code> at your repo root, or set <strong>Project ID override</strong> / <strong>Board ID override</strong> in <strong>Orca Settings → Plugins → Supersonic</strong>.</li>
        <li>Sign in once with <code class="inline-cmd">supersonic login</code> (or <code class="inline-cmd">supersonic login --device</code> over SSH).</li>
      </ol>
      ${detailMarkup}
      <div class="onboarding-actions">
        <button type="button" class="btn btn-subtle btn-sm" data-action="refresh-board">${ICONS.refresh}<span>Retry connection</span></button>
      </div>
    </section>`
}

function renderBoardSection(state: SidebarState, ui: SidebarUiState): string {
  if (state.loading) {
    return `
      <section class="panel-section" aria-label="Loading board" aria-busy="true">
        <div class="skeleton-bar"></div>
        <div class="skeleton-card"></div>
        <div class="skeleton-card"></div>
        <div class="skeleton-card"></div>
      </section>`
  }

  if (!state.snapshot) {
    return renderDisconnectedState(state)
  }

  const stages = state.snapshot.board.stage_order
  const allTasks = state.snapshot.tasks
  const activeStage = stages.includes(ui.selectedStage) ? ui.selectedStage : 'ALL'
  const filteredTasks =
    activeStage === 'ALL' ? allTasks : allTasks.filter((task) => task.status === activeStage)

  const bindingByKey = new Map<string, WorkspaceBinding>()
  for (const binding of state.workspaceBindings) {
    bindingByKey.set(binding.taskKey.toLowerCase(), binding)
  }

  const filterButtons = [
    `<button type="button" class="stage-tab ${activeStage === 'ALL' ? 'is-active' : ''}" data-action="select-stage" data-stage="ALL">All <span class="tab-count">${String(allTasks.length)}</span></button>`,
    ...stages.map((stage) => {
      const count = allTasks.filter((task) => task.status === stage).length
      return `<button type="button" class="stage-tab ${activeStage === stage ? 'is-active' : ''}" data-action="select-stage" data-stage="${escapeHtml(stage)}">${escapeHtml(stage)} <span class="tab-count">${String(count)}</span></button>`
    }),
  ].join('')

  const listBody =
    filteredTasks.length === 0
      ? `<div class="empty-stage">No tasks in ${escapeHtml(activeStage === 'ALL' ? 'this board' : activeStage)}.</div>`
      : `<ul class="item-list">${filteredTasks
          .map((task) => renderTaskRow(task, state, ui, bindingByKey.get(task.key.toLowerCase())))
          .join('')}</ul>`

  return `
    <section class="panel-section" aria-label="Board queue">
      <div class="section-header">
        <h2 class="section-title">Board queue</h2>
        <span class="count-badge">${String(filteredTasks.length)}</span>
      </div>
      <div class="stage-tabs" role="tablist" aria-label="Filter tasks by stage">${filterButtons}</div>
      ${listBody}
    </section>`
}

export function renderSidebarMarkup(
  state: SidebarState,
  ui: SidebarUiState = createInitialSidebarUiState(),
): string {
  const conn = connectionLabel(state.connectionMode)
  const boardName = state.snapshot?.board.name ?? 'Supersonic'
  const boardKey = state.snapshot?.board.key
  const webAppUrl = resolveWebAppUrl(state)
  const openWebTitle =
    state.openWebIn === 'external'
      ? 'Open Supersonic web app in system browser'
      : 'Open Supersonic web app in Orca browser'

  const errorBanner =
    state.errorMessage && state.snapshot
      ? `<div class="alert-box alert-danger" role="alert"><p class="alert-detail">${escapeHtml(state.errorMessage)}</p></div>`
      : ''

  const toastMarkup = ui.toastMessage
    ? `<div class="toast ${ui.toastOk ? 'toast-ok' : 'toast-err'}" role="status">${escapeHtml(ui.toastMessage)}</div>`
    : ''

  return `
    <div class="orca-sidebar">
      <header class="sidebar-header">
        <div class="header-identity">
          ${ICONS.brand}
          <div class="header-titles">
            <h1 class="board-title">${escapeHtml(boardName)}</h1>
            ${boardKey ? `<span class="board-key mono">${escapeHtml(boardKey)}</span>` : ''}
          </div>
        </div>
        <div class="header-controls">
          <span class="status-pill status-${conn.tone}">
            <span class="status-dot"></span>${escapeHtml(conn.label)}
          </span>
          <button
            type="button"
            class="btn btn-subtle btn-xs header-open-web-btn"
            data-action="open-web"
            data-url="${escapeHtml(webAppUrl)}"
            title="${escapeHtml(openWebTitle)}"
          >${ICONS.external}<span>Open Web</span></button>
          <button type="button" class="icon-btn" data-action="refresh-board" aria-label="Refresh board" title="Refresh board">${ICONS.refresh}</button>
        </div>
      </header>

      ${errorBanner}
      ${renderRunnerBar(state)}
      ${renderAlerts(state.alerts)}
      ${renderHumanGatedSection(state, ui)}
      ${renderWorkspaceBindings(state.workspaceBindings)}
      ${renderBoardSection(state, ui)}
      ${toastMarkup}
    </div>`
}

export interface MountedSidebar {
  getState(): SidebarState
  updateState(next: SidebarState): void
  destroy(): void
}

export function mountSidebarPanel(
  root: SidebarRootElement,
  client: SidebarPanelClient,
  initialState: SidebarState = createLoadingSidebarState(),
): MountedSidebar {
  let state: SidebarState = initialState
  const ui: SidebarUiState = createInitialSidebarUiState()

  const render = () => {
    root.innerHTML = renderSidebarMarkup(state, ui)
  }

  const applyState = (raw: unknown) => {
    const parsed = parseSidebarState(raw)
    if (!parsed) {
      return
    }
    state = parsed
    ui.launchingTaskIds.clear()
    render()
  }

  const applyResult = (raw: unknown) => {
    const parsed = parseActionResult(raw)
    if (!parsed) {
      return
    }
    ui.toastMessage = parsed.message
    ui.toastOk = parsed.ok
    ui.launchingTaskIds.clear()
    render()
  }

  const applyFocusHumanGates = (raw: unknown) => {
    const parsed = parseFocusHumanGatesEvent(raw)
    if (!parsed) {
      return
    }
    ui.highlightHumanGates = parsed.count > 0
    if (parsed.count > 0) {
      const label = parsed.count === 1 ? 'task' : 'tasks'
      ui.toastMessage = `${String(parsed.count)} human-gated ${label} (${parsed.taskKeys.slice(0, 3).join(', ')}) — click Review to open in browser.`
      ui.toastOk = true
    } else {
      ui.toastMessage = 'No pending human-gated tasks.'
      ui.toastOk = true
    }
    render()
  }

  const reportError = (err: unknown) => {
    ui.toastMessage = err instanceof Error ? err.message : String(err)
    ui.toastOk = false
    ui.launchingTaskIds.clear()
    render()
  }

  const openUrlWithStrategy = (url: string) => {
    ui.highlightHumanGates = false
    const openExternalFallback = (targetUrl: string, embeddedReason?: string | null) => {
      void client.openExternal(targetUrl).then((res) => {
        applyResult({
          ok: res.opened,
          message: res.opened
            ? `Opened in system browser: ${targetUrl}`
            : embeddedReason
              ? `Orca browser unavailable (${embeddedReason}); system browser was not opened (${res.reason ?? 'cancelled'}).`
              : `Browser link was not opened (${res.reason ?? 'cancelled'}).`,
        })
      }, reportError)
    }

    // When configured for external system browser, invoke openExternal directly
    // inside the click event to guarantee Orca panel user activation.
    if (state.openWebIn === 'external') {
      openExternalFallback(url)
      return
    }

    void client.openWeb({ url }).then(
      (raw) => {
        const parsed = parseOpenWebResult(raw)
        if (parsed?.opened) {
          applyResult({ ok: true, message: parsed.message })
          return
        }
        if (parsed?.method === 'rejected') {
          applyResult({ ok: false, message: parsed.message })
          return
        }
        openExternalFallback(parsed?.url || url, parsed?.fallbackReason)
      },
      (err) => {
        const reason = err instanceof Error ? err.message : String(err)
        openExternalFallback(url, reason)
      },
    )
  }

  const onClick = (event: SidebarClickEvent) => {
    if (!hasClosest(event.target)) {
      return
    }
    const button = event.target.closest('[data-action]')
    if (!button) {
      return
    }
    const action = button.dataset['action']
    if (action === 'refresh-board') {
      ui.highlightHumanGates = false
      void client.refreshBoard().then(applyState, reportError)
      return
    }
    if (action === 'select-stage') {
      ui.selectedStage = button.dataset['stage'] ?? 'ALL'
      render()
      return
    }
    if (action === 'toggle-expand') {
      const taskId = button.dataset['taskId'] ?? null
      ui.expandedTaskId = ui.expandedTaskId === taskId ? null : taskId
      render()
      return
    }
    if (action === 'launch-task') {
      const taskId = button.dataset['taskId']
      if (!taskId) return
      ui.launchingTaskIds.add(taskId)
      render()
      void client.launchTask({ taskId, agent: null, inPlace: false }).then(applyResult, reportError)
      return
    }
    if (action === 'open-web') {
      const url = button.dataset['url'] || resolveWebAppUrl(state)
      openUrlWithStrategy(url)
      return
    }
    if (action === 'open-link') {
      const url = button.dataset['url']
      if (!url) return
      openUrlWithStrategy(url)
      return
    }
    if (action === 'toggle-runner') {
      const enabled = button.dataset['enabled'] === 'true'
      void client.toggleRunner({ enabled }).then(applyResult, reportError)
      return
    }
    if (action === 'resume-role') {
      const role = button.dataset['role']
      if (!role) return
      void client.resumeRole({ role }).then(applyResult, reportError)
      return
    }
    if (action === 'open-workspace') {
      const workspaceId = button.dataset['workspaceId']
      if (!workspaceId) return
      void client.openWorkspace({ workspaceId }).then(applyResult, reportError)
      return
    }
    if (action === 'dismiss-alert') {
      const alertId = button.dataset['alertId']
      if (!alertId) return
      void client.dismissAlert({ alertId }).then(applyState, reportError)
    }
  }

  root.addEventListener('click', onClick)
  const unsubState = client.onStateChanged(applyState)
  const unsubResult = client.onActionResult(applyResult)
  const unsubFocusHumanGates = client.onFocusHumanGates?.(applyFocusHumanGates)
  const unsubTheme = client.onThemeChanged?.(() => render())

  render()
  void client.getState().then(applyState, reportError)

  return {
    getState: () => state,
    updateState: (next) => {
      state = next
      render()
    },
    destroy: () => {
      root.removeEventListener('click', onClick)
      unsubState()
      unsubResult()
      unsubFocusHumanGates?.()
      unsubTheme?.()
    },
  }
}
