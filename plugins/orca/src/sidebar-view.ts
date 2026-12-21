import { renderSafeMarkdown } from './markdown-renderer'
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
  type OpenWebResult,
  type OrcaAlert,
  type ReadDocumentResult,
  type SidebarBoardSnapshot,
  type SidebarCalendarEvent,
  type SidebarDocumentSnapshot,
  type SidebarPageRecord,
  type SidebarState,
  type SidebarTab,
  type SidebarTaskSummary,
  type SwitchTabEvent,
  type WorkspaceBinding,
} from './protocol'

function isHumanGated(task: SidebarTaskSummary, snapshot: SidebarBoardSnapshot): boolean {
  if (task.assignee_kind === 'human') {
    return true
  }
  const stageMeta = snapshot.board.statuses[task.status]
  return stageMeta?.kind === 'human'
}

function normalizedBaseUrl(serverUrl: string): string {
  return (serverUrl || 'https://gosupersonic.sh').trim().replace(/\/+$/, '')
}

function buildTaskDeepLink(serverUrl: string, projectId: string, taskId: string): string {
  return `${normalizedBaseUrl(serverUrl)}/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`
}

export function buildDocumentsWebUrl(
  serverUrl: string,
  projectId: string,
  documentId?: string | null,
): string {
  const base = normalizedBaseUrl(serverUrl)
  const trimmedProject = projectId.trim()
  if (!trimmedProject) {
    return `${base}/projects`
  }
  if (documentId && documentId.trim()) {
    return `${base}/projects/${encodeURIComponent(trimmedProject)}/documents/${encodeURIComponent(documentId.trim())}`
  }
  return `${base}/projects/${encodeURIComponent(trimmedProject)}/documents`
}

export function buildCalendarWebUrl(
  serverUrl: string,
  projectId: string,
  eventId?: string | null,
): string {
  const base = normalizedBaseUrl(serverUrl)
  const trimmedProject = projectId.trim()
  if (!trimmedProject) {
    return `${base}/projects`
  }
  if (eventId && eventId.trim()) {
    return `${base}/projects/${encodeURIComponent(trimmedProject)}/calendar/${encodeURIComponent(eventId.trim())}`
  }
  return `${base}/projects/${encodeURIComponent(trimmedProject)}/calendar`
}

export function resolveWebAppUrl(
  state: Pick<SidebarState, 'serverUrl' | 'projectId' | 'boardId'>,
  activeTab: SidebarTab = 'board',
  activeDocumentId?: string | null,
): string {
  const base = normalizedBaseUrl(state.serverUrl)
  const projectId = state.projectId.trim()
  const boardId = state.boardId.trim()
  if (activeTab === 'docs') {
    return buildDocumentsWebUrl(base, projectId, activeDocumentId)
  }
  if (activeTab === 'calendar') {
    return buildCalendarWebUrl(base, projectId)
  }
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
 * - `onStateChanged` / `onActionResult` / `onSwitchTab` / `onDocumentUpdated` -> `window.orca.plugin.on(...)`
 * - `openExternal` -> `window.orca.shell.openExternal(url)` (with user click gesture)
 * - `onThemeChanged` -> `window.orca.on('theme', ...)`
 */
export interface SidebarPanelClient {
  getState(): Promise<SidebarState>
  refreshBoard(): Promise<SidebarState>
  getDocs(): Promise<SidebarState>
  readDocument(input: { documentId: string }): Promise<ReadDocumentResult>
  getCalendar(): Promise<SidebarState>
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
  onSwitchTab?(listener: (event: SwitchTabEvent) => void): () => void
  onDocumentUpdated?(listener: (event: DocumentUpdatedEvent) => void): () => void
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
  preventDefault?(): void
}

export interface SidebarInputTarget {
  readonly value?: string
  readonly dataset?: DOMStringMap | Record<string, string | undefined>
}

export interface SidebarInputEvent {
  readonly target: EventTarget | SidebarInputTarget | null
}

export interface SidebarRootElement {
  innerHTML: string
  addEventListener(type: 'click', listener: (event: SidebarClickEvent) => void): void
  addEventListener(type: 'input', listener: (event: SidebarInputEvent) => void): void
  removeEventListener(type: 'click', listener: (event: SidebarClickEvent) => void): void
  removeEventListener(type: 'input', listener: (event: SidebarInputEvent) => void): void
  querySelector?(selector: string): unknown
}

function hasClosest(target: unknown): target is SidebarClickTarget {
  return (
    typeof target === 'object' &&
    target !== null &&
    'closest' in target &&
    typeof target.closest === 'function'
  )
}

function isInputTarget(target: unknown): target is SidebarInputTarget {
  return typeof target === 'object' && target !== null && 'value' in target
}

export interface SidebarUiState {
  activeTab: SidebarTab
  selectedStage: string
  expandedTaskId: string | null
  launchingTaskIds: Set<string>
  highlightHumanGates: boolean
  docsFilter: string
  collapsedPageIds: Set<string>
  activeDocumentId: string | null
  activeDocument: SidebarDocumentSnapshot | null
  documentLoading: boolean
  documentError: string | null
  calendarShowPast: boolean
  calendarNowIso?: string
  toastMessage: string | null
  toastOk: boolean
}

export function createInitialSidebarUiState(): SidebarUiState {
  return {
    activeTab: 'board',
    selectedStage: 'ALL',
    expandedTaskId: null,
    launchingTaskIds: new Set<string>(),
    highlightHumanGates: false,
    docsFilter: '',
    collapsedPageIds: new Set<string>(),
    activeDocumentId: null,
    activeDocument: null,
    documentLoading: false,
    documentError: null,
    calendarShowPast: false,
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
    docs: {
      pages: [],
      loaded: false,
      loading: false,
      error: null,
    },
    calendar: {
      events: [],
      loaded: false,
      loading: false,
      error: null,
    },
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
  board:
    '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2.2" y="2.5" width="3.3" height="11" rx="1" stroke="currentColor" stroke-width="1.4"/><rect x="6.4" y="2.5" width="3.3" height="7.5" rx="1" stroke="currentColor" stroke-width="1.4"/><rect x="10.6" y="2.5" width="3.2" height="9.2" rx="1" stroke="currentColor" stroke-width="1.4"/></svg>',
  doc: '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.2 2.2h5.2L12.8 5.6v8.2a1 1 0 0 1-1 1H4.2a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M9.2 2.4v3.4h3.4M5.4 8.2h5.2M5.4 10.8h3.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
  calendar:
    '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2.2" y="3.4" width="11.6" height="10.4" rx="1.4" stroke="currentColor" stroke-width="1.4"/><path d="M5.2 2v2.4M10.8 2v2.4M2.4 6.6h11.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
  back: '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M10.2 3.8L6 8l4.2 4.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  search:
    '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="7.2" cy="7.2" r="4.4" stroke="currentColor" stroke-width="1.4"/><path d="M10.6 10.6L13.6 13.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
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
  chevronRight:
    '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6.5 4.5L10 8l-3.5 3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  key: '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="5.5" cy="8" r="2.6" stroke="currentColor" stroke-width="1.5"/><path d="M8.1 8H14M11.6 8v2.2M13.6 8v1.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  globe:
    '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.5"/><path d="M2.8 8h10.4M8 2.5c1.7 1.6 2.5 3.5 2.5 5.5S9.7 11.9 8 13.5C6.3 11.9 5.5 10 5.5 8S6.3 4.1 8 2.5Z" stroke="currentColor" stroke-width="1.5"/></svg>',
  clock:
    '<svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.4"/><path d="M8 4.8v3.4l2.2 1.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
} as const

// ---------------------------------------------------------------------------
// Docs Tree & Calendar Agenda Data Helpers
// ---------------------------------------------------------------------------

export interface SidebarDocsTreeNode {
  readonly page: SidebarPageRecord
  readonly depth: number
  readonly hasChildren: boolean
  readonly collapsed: boolean
  readonly breadcrumb: readonly string[]
}

export function buildSidebarDocsTree(
  pages: readonly SidebarPageRecord[],
  collapsedIds: ReadonlySet<string> = new Set(),
  filterQuery = '',
): SidebarDocsTreeNode[] {
  const activePages = pages.filter((page) => !page.archive_root_id)
  const byId = new Map<string, SidebarPageRecord>()
  for (const page of activePages) {
    byId.set(page.id, page)
  }

  const childrenMap = new Map<string | null, SidebarPageRecord[]>()
  for (const page of activePages) {
    const parentKey = page.parent_id && byId.has(page.parent_id) ? page.parent_id : null
    const bucket = childrenMap.get(parentKey)
    if (bucket) {
      bucket.push(page)
    } else {
      childrenMap.set(parentKey, [page])
    }
  }

  for (const bucket of childrenMap.values()) {
    bucket.sort((a, b) => a.position - b.position || a.title.localeCompare(b.title))
  }

  const normalizedQuery = filterQuery.trim().toLowerCase()
  const visibleIds = new Set<string>()
  if (normalizedQuery) {
    for (const page of activePages) {
      if (page.title.toLowerCase().includes(normalizedQuery)) {
        let cursor: SidebarPageRecord | undefined = page
        const guard = new Set<string>()
        while (cursor && !guard.has(cursor.id)) {
          guard.add(cursor.id)
          visibleIds.add(cursor.id)
          cursor = cursor.parent_id ? byId.get(cursor.parent_id) : undefined
        }
      }
    }
  }

  const result: SidebarDocsTreeNode[] = []
  const visited = new Set<string>()

  const walk = (parentId: string | null, depth: number, trail: readonly string[]) => {
    const children = childrenMap.get(parentId) ?? []
    for (const page of children) {
      if (visited.has(page.id)) {
        continue
      }
      if (normalizedQuery && !visibleIds.has(page.id)) {
        continue
      }
      visited.add(page.id)
      const childList = (childrenMap.get(page.id) ?? []).filter(
        (child) => !normalizedQuery || visibleIds.has(child.id),
      )
      const hasChildren = childList.length > 0
      const collapsed = !normalizedQuery && collapsedIds.has(page.id)
      const breadcrumb = [...trail, page.title]
      result.push({
        page,
        depth,
        hasChildren,
        collapsed,
        breadcrumb,
      })
      if (hasChildren && !collapsed) {
        walk(page.id, depth + 1, breadcrumb)
      }
    }
  }

  walk(null, 0, [])
  return result
}

export type SidebarCalendarAgendaItem =
  | {
      readonly kind: 'event'
      readonly id: string
      readonly dateKey: string
      readonly sortKey: string
      readonly event: SidebarCalendarEvent
    }
  | {
      readonly kind: 'deadline'
      readonly id: string
      readonly dateKey: string
      readonly sortKey: string
      readonly task: SidebarTaskSummary
    }

export interface SidebarCalendarDayGroup {
  readonly dateKey: string
  readonly label: string
  readonly isToday: boolean
  readonly isPast: boolean
  readonly items: readonly SidebarCalendarAgendaItem[]
}

export interface SidebarCalendarAgendaModel {
  readonly todayKey: string
  readonly groups: readonly SidebarCalendarDayGroup[]
  readonly hiddenPastCount: number
  readonly totalCount: number
}

function extractDateKey(isoOrDate: string): string | null {
  const trimmed = isoOrDate.trim()
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed)
  return match ? (match[1] ?? null) : null
}

function formatDayLabel(dateKey: string, todayKey: string): string {
  const parsed = new Date(`${dateKey}T12:00:00Z`)
  if (Number.isNaN(parsed.getTime())) {
    return dateKey
  }
  const formatted = new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(parsed)

  if (dateKey === todayKey) {
    return `Today · ${formatted}`
  }

  const todayMs = Date.parse(`${todayKey}T12:00:00Z`)
  if (!Number.isNaN(todayMs)) {
    const diffDays = Math.round((parsed.getTime() - todayMs) / 86_400_000)
    if (diffDays === 1) {
      return `Tomorrow · ${formatted}`
    }
    if (diffDays === -1) {
      return `Yesterday · ${formatted}`
    }
  }
  return formatted
}

function formatEventTimeRange(startsAt: string, endsAt: string): string {
  const start = new Date(startsAt)
  const end = new Date(endsAt)
  if (Number.isNaN(start.getTime())) {
    return startsAt
  }
  const fmt = new Intl.DateTimeFormat('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  })
  const startLabel = fmt.format(start)
  if (Number.isNaN(end.getTime())) {
    return `${startLabel} UTC`
  }
  const endLabel = fmt.format(end)
  return `${startLabel}–${endLabel} UTC`
}

export function buildSidebarCalendarAgenda(params: {
  events: readonly SidebarCalendarEvent[]
  tasks: readonly SidebarTaskSummary[]
  showPast: boolean
  nowIso?: string
}): SidebarCalendarAgendaModel {
  const nowDate = params.nowIso ? new Date(params.nowIso) : new Date()
  const todayKey = Number.isNaN(nowDate.getTime())
    ? new Date().toISOString().slice(0, 10)
    : nowDate.toISOString().slice(0, 10)

  const allItems: SidebarCalendarAgendaItem[] = []
  for (const event of params.events) {
    const dateKey = extractDateKey(event.starts_at)
    if (!dateKey) {
      continue
    }
    allItems.push({
      kind: 'event',
      id: `event:${event.id}`,
      dateKey,
      sortKey: `${event.starts_at}\u00000\u0000${event.title}`,
      event,
    })
  }

  for (const task of params.tasks) {
    if (!task.due_date) {
      continue
    }
    const dateKey = extractDateKey(task.due_date)
    if (!dateKey) {
      continue
    }
    allItems.push({
      kind: 'deadline',
      id: `task:${task.id}`,
      dateKey,
      sortKey: `${dateKey}T23:59:59Z\u00001\u0000${task.key}`,
      task,
    })
  }

  const upcomingItems = allItems.filter((item) => item.dateKey >= todayKey)
  const pastItems = allItems.filter((item) => item.dateKey < todayKey)

  upcomingItems.sort((a, b) => a.sortKey.localeCompare(b.sortKey))
  pastItems.sort((a, b) => b.sortKey.localeCompare(a.sortKey))

  const orderedItems = params.showPast ? [...upcomingItems, ...pastItems] : upcomingItems
  const groupsByDate = new Map<string, SidebarCalendarAgendaItem[]>()
  const groupOrder: string[] = []

  for (const item of orderedItems) {
    const bucket = groupsByDate.get(item.dateKey)
    if (bucket) {
      bucket.push(item)
    } else {
      groupOrder.push(item.dateKey)
      groupsByDate.set(item.dateKey, [item])
    }
  }

  const groups: SidebarCalendarDayGroup[] = groupOrder.map((dateKey) => ({
    dateKey,
    label: formatDayLabel(dateKey, todayKey),
    isToday: dateKey === todayKey,
    isPast: dateKey < todayKey,
    items: groupsByDate.get(dateKey) ?? [],
  }))

  return {
    todayKey,
    groups,
    hiddenPastCount: params.showPast ? 0 : pastItems.length,
    totalCount: allItems.length,
  }
}

// ---------------------------------------------------------------------------
// Shared Visual Helpers
// ---------------------------------------------------------------------------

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

function renderWorkspaceTabs(state: SidebarState, ui: SidebarUiState): string {
  const taskCount = state.snapshot?.tasks.length
  const docsCount = state.docs.loaded
    ? state.docs.pages.filter((page) => !page.archive_root_id).length
    : undefined
  const calendarCount =
    state.calendar.loaded || state.snapshot
      ? buildSidebarCalendarAgenda({
          events: state.calendar.events,
          tasks: state.snapshot?.tasks ?? [],
          showPast: false,
          ...(ui.calendarNowIso ? { nowIso: ui.calendarNowIso } : {}),
        }).groups.reduce((sum, group) => sum + group.items.length, 0)
      : undefined

  const tabs: ReadonlyArray<{
    id: SidebarTab
    label: string
    icon: string
    count: number | undefined
  }> = [
    { id: 'board', label: 'Board', icon: ICONS.board, count: taskCount },
    { id: 'docs', label: 'Docs', icon: ICONS.doc, count: docsCount },
    { id: 'calendar', label: 'Calendar', icon: ICONS.calendar, count: calendarCount },
  ]

  const buttons = tabs
    .map((tab) => {
      const isActive = ui.activeTab === tab.id
      const countHtml =
        tab.count !== undefined ? `<span class="tab-count">${String(tab.count)}</span>` : ''
      return `
        <button
          type="button"
          class="workspace-tab ${isActive ? 'is-active' : ''}"
          role="tab"
          aria-selected="${isActive ? 'true' : 'false'}"
          data-action="select-tab"
          data-tab="${tab.id}"
        >${tab.icon}<span>${tab.label}</span>${countHtml}</button>`
    })
    .join('')

  return `<nav class="workspace-tabs" role="tablist" aria-label="Workspace views">${buttons}</nav>`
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
  if (task.due_date) {
    badges.push(
      `<span class="pill pill-neutral mono">Due ${escapeHtml(task.due_date.slice(0, 10))}</span>`,
    )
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
      <p class="empty-copy">Connect this Orca workspace to a Supersonic project to browse tasks, docs, and calendar.</p>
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

// ---------------------------------------------------------------------------
// Docs Tab (Read Mode)
// ---------------------------------------------------------------------------

function resolveBreadcrumbForPage(
  pages: readonly SidebarPageRecord[],
  documentId: string,
): string[] {
  const byId = new Map<string, SidebarPageRecord>()
  for (const page of pages) {
    byId.set(page.id, page)
  }
  const trail: string[] = []
  const seen = new Set<string>()
  let cursor = byId.get(documentId)?.parent_id
    ? byId.get(byId.get(documentId)!.parent_id!)
    : undefined
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id)
    trail.unshift(cursor.title)
    cursor = cursor.parent_id ? byId.get(cursor.parent_id) : undefined
  }
  return trail
}

function renderDocsReader(state: SidebarState, ui: SidebarUiState): string {
  const docId = ui.activeDocumentId!
  const docUrl = buildDocumentsWebUrl(state.serverUrl, state.projectId, docId)
  const openWebTitle =
    state.openWebIn === 'external'
      ? 'Open document in system browser'
      : 'Open document in Orca browser'

  if (ui.documentLoading && !ui.activeDocument) {
    return `
      <section class="panel-section docs-reader" aria-label="Loading document" aria-busy="true">
        <div class="docs-reader-bar">
          <button type="button" class="btn btn-subtle btn-xs" data-action="docs-back">${ICONS.back}<span>Back</span></button>
          <button type="button" class="btn btn-subtle btn-xs" data-action="open-link" data-url="${escapeHtml(docUrl)}" title="${escapeHtml(openWebTitle)}">${ICONS.external}<span>Open in Web</span></button>
        </div>
        <div class="skeleton-bar"></div>
        <div class="skeleton-card"></div>
        <div class="skeleton-card"></div>
      </section>`
  }

  if (ui.documentError && !ui.activeDocument) {
    return `
      <section class="panel-section docs-reader" aria-label="Document error">
        <div class="docs-reader-bar">
          <button type="button" class="btn btn-subtle btn-xs" data-action="docs-back">${ICONS.back}<span>Back</span></button>
          <button type="button" class="btn btn-subtle btn-xs" data-action="open-link" data-url="${escapeHtml(docUrl)}" title="${escapeHtml(openWebTitle)}">${ICONS.external}<span>Open in Web</span></button>
        </div>
        <div class="alert-box alert-danger" role="alert">
          <div class="alert-head">
            <span class="alert-title">${ICONS.alert}<span>Could not load document</span></span>
          </div>
          <p class="alert-detail">${escapeHtml(ui.documentError)}</p>
          <div class="alert-actions">
            <button type="button" class="btn btn-subtle btn-xs" data-action="open-doc" data-document-id="${escapeHtml(docId)}">${ICONS.refresh}<span>Retry</span></button>
          </div>
        </div>
      </section>`
  }

  const doc = ui.activeDocument
  if (!doc) {
    return ''
  }

  const breadcrumb = resolveBreadcrumbForPage(state.docs.pages, doc.id)
  const breadcrumbMarkup =
    breadcrumb.length > 0
      ? `<nav class="docs-breadcrumb" aria-label="Document path">${breadcrumb.map((part) => `<span>${escapeHtml(part)}</span>`).join('<span class="docs-crumb-sep">/</span>')}</nav>`
      : ''

  const bodyHtml =
    doc.markdown.trim().length > 0
      ? renderSafeMarkdown(doc.markdown)
      : '<p class="md-empty">This document has no content yet. Open in Web to edit.</p>'

  return `
    <article class="panel-section docs-reader" aria-label="Document viewer">
      <div class="docs-reader-bar">
        <button type="button" class="btn btn-subtle btn-xs" data-action="docs-back">${ICONS.back}<span>Back</span></button>
        <div class="docs-reader-meta">
          <span class="pill pill-neutral mono">rev ${String(doc.revision)}</span>
          <button
            type="button"
            class="btn btn-subtle btn-xs"
            data-action="open-link"
            data-url="${escapeHtml(docUrl)}"
            title="${escapeHtml(openWebTitle)}"
          >${ICONS.external}<span>Open in Web</span></button>
        </div>
      </div>
      <div class="docs-article">
        ${breadcrumbMarkup}
        <h2 class="docs-article-title">${escapeHtml(doc.title)}</h2>
        <div class="md-prose">${bodyHtml}</div>
      </div>
    </article>`
}

function renderDocsTab(state: SidebarState, ui: SidebarUiState): string {
  if (state.loading) {
    return `
      <section class="panel-section" aria-label="Loading docs" aria-busy="true">
        <div class="skeleton-bar"></div>
        <div class="skeleton-card"></div>
        <div class="skeleton-card"></div>
      </section>`
  }

  if (!state.snapshot && !state.projectId) {
    return renderDisconnectedState(state)
  }

  if (ui.activeDocumentId) {
    return renderDocsReader(state, ui)
  }

  const docsWebUrl = buildDocumentsWebUrl(state.serverUrl, state.projectId)
  const openWebTitle =
    state.openWebIn === 'external' ? 'Open Docs in system browser' : 'Open Docs in Orca browser'

  if (state.docs.loading && !state.docs.loaded) {
    return `
      <section class="panel-section" aria-label="Loading documents" aria-busy="true">
        <div class="skeleton-bar"></div>
        <div class="skeleton-card"></div>
        <div class="skeleton-card"></div>
      </section>`
  }

  if (state.docs.error && !state.docs.loaded) {
    return `
      <section class="panel-section" aria-label="Docs error">
        <div class="alert-box alert-danger" role="alert">
          <div class="alert-head">
            <span class="alert-title">${ICONS.alert}<span>Could not load documents</span></span>
          </div>
          <p class="alert-detail">${escapeHtml(state.docs.error)}</p>
          <div class="alert-actions">
            <button type="button" class="btn btn-subtle btn-xs" data-action="refresh-docs">${ICONS.refresh}<span>Retry</span></button>
            <button type="button" class="btn btn-subtle btn-xs" data-action="open-link" data-url="${escapeHtml(docsWebUrl)}">${ICONS.external}<span>Open in Web</span></button>
          </div>
        </div>
      </section>`
  }

  const nodes = buildSidebarDocsTree(state.docs.pages, ui.collapsedPageIds, ui.docsFilter)
  const totalPages = state.docs.pages.filter((page) => !page.archive_root_id).length

  const toolbar = `
    <div class="tab-toolbar">
      <label class="search-field" aria-label="Filter documents">
        <span class="search-field-icon">${ICONS.search}</span>
        <input
          type="search"
          class="search-input"
          data-role="docs-filter"
          placeholder="Filter pages…"
          value="${escapeHtml(ui.docsFilter)}"
          autocomplete="off"
        />
      </label>
      <button
        type="button"
        class="btn btn-subtle btn-xs"
        data-action="open-link"
        data-url="${escapeHtml(docsWebUrl)}"
        title="${escapeHtml(openWebTitle)}"
      >${ICONS.external}<span>Open in Web</span></button>
    </div>`

  if (totalPages === 0) {
    return `
      <section class="panel-section" aria-label="Project documents">
        ${toolbar}
        <div class="empty-state" role="status">
          <div class="onboarding-head">
            <span class="onboarding-icon">${ICONS.doc}</span>
            <h2 class="empty-title">No documents yet</h2>
          </div>
          <p class="empty-copy">Project specs, runbooks, and ADRs live here in read-only mode. Create or edit documents in the Supersonic web workspace.</p>
          <div class="onboarding-actions">
            <button type="button" class="btn btn-primary btn-sm" data-action="open-link" data-url="${escapeHtml(docsWebUrl)}">${ICONS.external}<span>Open Docs in Web</span></button>
          </div>
        </div>
      </section>`
  }

  const treeMarkup =
    nodes.length === 0
      ? `<div class="empty-stage">No pages match &ldquo;${escapeHtml(ui.docsFilter.trim())}&rdquo;.</div>`
      : `<ul class="docs-tree" role="tree" aria-label="Project pages">${nodes
          .map((node) => {
            const indentDepth = Math.min(node.depth, 5)
            const toggleMarkup = node.hasChildren
              ? `<button
                  type="button"
                  class="docs-tree-toggle"
                  data-action="toggle-doc-node"
                  data-page-id="${escapeHtml(node.page.id)}"
                  aria-label="${node.collapsed ? 'Expand' : 'Collapse'} ${escapeHtml(node.page.title)}"
                  aria-expanded="${node.collapsed ? 'false' : 'true'}"
                >${node.collapsed ? ICONS.chevronRight : ICONS.chevron}</button>`
              : '<span class="docs-tree-spacer" aria-hidden="true"></span>'
            return `
              <li class="docs-tree-item docs-depth-${String(indentDepth)}" role="treeitem">
                ${toggleMarkup}
                <button
                  type="button"
                  class="docs-tree-btn"
                  data-action="open-doc"
                  data-document-id="${escapeHtml(node.page.id)}"
                >
                  <span class="docs-tree-icon">${ICONS.doc}</span>
                  <span class="docs-tree-title">${escapeHtml(node.page.title)}</span>
                </button>
              </li>`
          })
          .join('')}</ul>`

  return `
    <section class="panel-section" aria-label="Project documents">
      ${toolbar}
      ${treeMarkup}
    </section>`
}

// ---------------------------------------------------------------------------
// Calendar Tab (Operate Mode)
// ---------------------------------------------------------------------------

function renderCalendarTab(state: SidebarState, ui: SidebarUiState): string {
  if (state.loading) {
    return `
      <section class="panel-section" aria-label="Loading calendar" aria-busy="true">
        <div class="skeleton-bar"></div>
        <div class="skeleton-card"></div>
        <div class="skeleton-card"></div>
      </section>`
  }

  if (!state.snapshot && !state.projectId) {
    return renderDisconnectedState(state)
  }

  const calendarWebUrl = buildCalendarWebUrl(state.serverUrl, state.projectId)
  const openWebTitle =
    state.openWebIn === 'external'
      ? 'Open Calendar in system browser'
      : 'Open Calendar in Orca browser'

  if (state.calendar.loading && !state.calendar.loaded) {
    return `
      <section class="panel-section" aria-label="Loading calendar" aria-busy="true">
        <div class="skeleton-bar"></div>
        <div class="skeleton-card"></div>
        <div class="skeleton-card"></div>
      </section>`
  }

  if (state.calendar.error && !state.calendar.loaded) {
    return `
      <section class="panel-section" aria-label="Calendar error">
        <div class="alert-box alert-danger" role="alert">
          <div class="alert-head">
            <span class="alert-title">${ICONS.alert}<span>Could not load calendar</span></span>
          </div>
          <p class="alert-detail">${escapeHtml(state.calendar.error)}</p>
          <div class="alert-actions">
            <button type="button" class="btn btn-subtle btn-xs" data-action="refresh-calendar">${ICONS.refresh}<span>Retry</span></button>
            <button type="button" class="btn btn-subtle btn-xs" data-action="open-link" data-url="${escapeHtml(calendarWebUrl)}">${ICONS.external}<span>Open in Web</span></button>
          </div>
        </div>
      </section>`
  }

  const tasks = state.snapshot?.tasks ?? []
  const agenda = buildSidebarCalendarAgenda({
    events: state.calendar.events,
    tasks,
    showPast: ui.calendarShowPast,
    ...(ui.calendarNowIso ? { nowIso: ui.calendarNowIso } : {}),
  })

  const pageTitleById = new Map<string, string>()
  for (const page of state.docs.pages) {
    pageTitleById.set(page.id, page.title)
  }

  const taskById = new Map<string, SidebarTaskSummary>()
  for (const task of tasks) {
    taskById.set(task.id, task)
  }

  const pastToggleLabel = ui.calendarShowPast
    ? 'Hide past'
    : agenda.hiddenPastCount > 0
      ? `Show past (${String(agenda.hiddenPastCount)})`
      : 'Show past'

  const toolbar = `
    <div class="tab-toolbar">
      <button
        type="button"
        class="btn btn-subtle btn-xs ${ui.calendarShowPast ? 'is-active-toggle' : ''}"
        data-action="toggle-calendar-past"
        aria-pressed="${ui.calendarShowPast ? 'true' : 'false'}"
      >${ICONS.clock}<span>${escapeHtml(pastToggleLabel)}</span></button>
      <button
        type="button"
        class="btn btn-subtle btn-xs"
        data-action="open-link"
        data-url="${escapeHtml(calendarWebUrl)}"
        title="${escapeHtml(openWebTitle)}"
      >${ICONS.external}<span>Open in Web</span></button>
    </div>`

  if (agenda.groups.length === 0) {
    const emptyHint =
      agenda.hiddenPastCount > 0
        ? `No upcoming events or deadlines. ${String(agenda.hiddenPastCount)} past ${agenda.hiddenPastCount === 1 ? 'item is' : 'items are'} hidden.`
        : 'Schedule milestones and task due dates in Supersonic to track them here.'
    return `
      <section class="panel-section" aria-label="Project calendar">
        ${toolbar}
        <div class="empty-state" role="status">
          <div class="onboarding-head">
            <span class="onboarding-icon">${ICONS.calendar}</span>
            <h2 class="empty-title">No upcoming events or deadlines</h2>
          </div>
          <p class="empty-copy">${escapeHtml(emptyHint)}</p>
          <div class="onboarding-actions">
            ${
              agenda.hiddenPastCount > 0
                ? `<button type="button" class="btn btn-subtle btn-sm" data-action="toggle-calendar-past">Show past (${String(agenda.hiddenPastCount)})</button>`
                : ''
            }
            <button type="button" class="btn btn-primary btn-sm" data-action="open-link" data-url="${escapeHtml(calendarWebUrl)}">${ICONS.external}<span>Open Calendar in Web</span></button>
          </div>
        </div>
      </section>`
  }

  const completedStages = new Set<string>()
  if (state.snapshot) {
    for (const [stage, meta] of Object.entries(state.snapshot.board.statuses)) {
      if (meta.kind === 'completed') {
        completedStages.add(stage)
      }
    }
  }

  const dayGroupsMarkup = agenda.groups
    .map((group) => {
      const rows = group.items
        .map((item) => {
          if (item.kind === 'event') {
            const ev = item.event
            const eventUrl = buildCalendarWebUrl(state.serverUrl, state.projectId, ev.id)
            const timeLabel = formatEventTimeRange(ev.starts_at, ev.ends_at)
            const links: string[] = []
            if (ev.document_id) {
              const docTitle = pageTitleById.get(ev.document_id) ?? 'Linked doc'
              links.push(
                `<button type="button" class="agenda-link-chip" data-action="jump-doc" data-document-id="${escapeHtml(ev.document_id)}">${ICONS.doc}<span>${escapeHtml(docTitle)}</span></button>`,
              )
            }
            for (const taskId of ev.task_ids) {
              const linkedTask = taskById.get(taskId)
              const label = linkedTask ? linkedTask.key : 'Linked task'
              links.push(
                `<button type="button" class="agenda-link-chip mono" data-action="jump-task" data-task-id="${escapeHtml(taskId)}">${ICONS.board}<span>${escapeHtml(label)}</span></button>`,
              )
            }

            return `
              <li class="agenda-row agenda-row-event">
                <div class="agenda-row-top">
                  <div class="agenda-row-meta">
                    <span class="pill pill-info">Event</span>
                    <span class="agenda-time mono">${escapeHtml(timeLabel)}</span>
                  </div>
                  <button
                    type="button"
                    class="icon-btn icon-btn-xs"
                    data-action="open-link"
                    data-url="${escapeHtml(eventUrl)}"
                    aria-label="Open event in web"
                    title="Open event in web"
                  >${ICONS.external}</button>
                </div>
                <p class="agenda-title">${escapeHtml(ev.title)}</p>
                ${links.length > 0 ? `<div class="agenda-links">${links.join('')}</div>` : ''}
              </li>`
          }

          const task = item.task
          const taskUrl = buildTaskDeepLink(state.serverUrl, state.projectId, task.id)
          const isOverdue = group.isPast && !completedStages.has(task.status)
          const badgeClass = isOverdue ? 'pill-danger' : 'pill-warning'
          const badgeLabel = isOverdue ? 'OVERDUE' : 'DUE'

          return `
            <li class="agenda-row agenda-row-deadline">
              <div class="agenda-row-top">
                <div class="agenda-row-meta">
                  <span class="pill ${badgeClass} mono">${badgeLabel}</span>
                  <span class="task-key">${escapeHtml(task.key)}</span>
                  <span class="stage-chip">${escapeHtml(task.status)}</span>
                </div>
                <button
                  type="button"
                  class="icon-btn icon-btn-xs"
                  data-action="open-link"
                  data-url="${escapeHtml(taskUrl)}"
                  aria-label="Open ${escapeHtml(task.key)} in web"
                  title="Open ${escapeHtml(task.key)} in web"
                >${ICONS.external}</button>
              </div>
              <button
                type="button"
                class="agenda-deadline-btn"
                data-action="jump-task"
                data-task-id="${escapeHtml(task.id)}"
              >
                <span class="agenda-title">${escapeHtml(task.title)}</span>
              </button>
            </li>`
        })
        .join('')

      return `
        <div class="agenda-day ${group.isToday ? 'is-today' : ''} ${group.isPast ? 'is-past' : ''}">
          <div class="agenda-day-header">
            <h3 class="agenda-day-label">${escapeHtml(group.label)}</h3>
            <span class="count-badge">${String(group.items.length)}</span>
          </div>
          <ul class="item-list">${rows}</ul>
        </div>`
    })
    .join('')

  return `
    <section class="panel-section" aria-label="Project calendar">
      ${toolbar}
      <div class="agenda-groups">${dayGroupsMarkup}</div>
    </section>`
}

// ---------------------------------------------------------------------------
// Root Sidebar Markup & Mount
// ---------------------------------------------------------------------------

export function renderSidebarMarkup(
  state: SidebarState,
  ui: SidebarUiState = createInitialSidebarUiState(),
): string {
  const conn = connectionLabel(state.connectionMode)
  const boardName = state.snapshot?.board.name ?? 'Supersonic'
  const boardKey = state.snapshot?.board.key
  const webAppUrl = resolveWebAppUrl(state, ui.activeTab, ui.activeDocumentId)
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

  const refreshAction =
    ui.activeTab === 'docs'
      ? 'refresh-docs'
      : ui.activeTab === 'calendar'
        ? 'refresh-calendar'
        : 'refresh-board'
  const refreshLabel =
    ui.activeTab === 'docs'
      ? 'Refresh docs'
      : ui.activeTab === 'calendar'
        ? 'Refresh calendar'
        : 'Refresh board'

  const bodyMarkup =
    ui.activeTab === 'docs'
      ? renderDocsTab(state, ui)
      : ui.activeTab === 'calendar'
        ? renderCalendarTab(state, ui)
        : `
          ${renderRunnerBar(state)}
          ${renderAlerts(state.alerts)}
          ${renderHumanGatedSection(state, ui)}
          ${renderWorkspaceBindings(state.workspaceBindings)}
          ${renderBoardSection(state, ui)}`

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
          <button type="button" class="icon-btn" data-action="${refreshAction}" aria-label="${refreshLabel}" title="${refreshLabel}">${ICONS.refresh}</button>
        </div>
      </header>

      ${renderWorkspaceTabs(state, ui)}
      ${errorBanner}
      ${bodyMarkup}
      ${toastMarkup}
    </div>`
}

export interface MountedSidebar {
  getState(): SidebarState
  updateState(next: SidebarState): void
  destroy(): void
}

function isFocusableInput(el: unknown): el is {
  focus(): void
  setSelectionRange?(start: number, end: number): void
  value: string
} {
  return (
    typeof el === 'object' &&
    el !== null &&
    'focus' in el &&
    typeof el.focus === 'function' &&
    'value' in el &&
    typeof el.value === 'string'
  )
}

export function mountSidebarPanel(
  root: SidebarRootElement,
  client: SidebarPanelClient,
  initialState: SidebarState = createLoadingSidebarState(),
): MountedSidebar {
  let state: SidebarState = initialState
  const ui: SidebarUiState = createInitialSidebarUiState()

  const render = (restoreFilterFocus = false) => {
    root.innerHTML = renderSidebarMarkup(state, ui)
    if (restoreFilterFocus && typeof root.querySelector === 'function') {
      const inputEl = root.querySelector('input[data-role="docs-filter"]')
      if (isFocusableInput(inputEl)) {
        inputEl.focus()
        const len = inputEl.value.length
        inputEl.setSelectionRange?.(len, len)
      }
    }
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
    ui.activeTab = 'board'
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

  const loadDocument = (documentId: string) => {
    ui.activeDocumentId = documentId
    ui.documentLoading = true
    ui.documentError = null
    if (ui.activeDocument?.id !== documentId) {
      ui.activeDocument = null
    }
    render()

    void client.readDocument({ documentId }).then(
      (raw) => {
        if (ui.activeDocumentId !== documentId) {
          return
        }
        const parsed = parseReadDocumentResult(raw)
        ui.documentLoading = false
        if (parsed?.ok && parsed.document) {
          ui.activeDocument = parsed.document
          ui.documentError = null
        } else {
          ui.documentError = parsed?.message ?? 'Failed to load document.'
        }
        render()
      },
      (err) => {
        if (ui.activeDocumentId !== documentId) {
          return
        }
        ui.documentLoading = false
        ui.documentError = err instanceof Error ? err.message : String(err)
        render()
      },
    )
  }

  const switchToTab = (tab: SidebarTab, documentId?: string | null) => {
    ui.activeTab = tab
    if (tab === 'docs') {
      if (!state.docs.loaded && !state.docs.loading) {
        void client.getDocs().then(applyState, reportError)
      }
      if (documentId) {
        loadDocument(documentId)
        return
      }
    } else if (tab === 'calendar') {
      if (!state.calendar.loaded && !state.calendar.loading) {
        void client.getCalendar().then(applyState, reportError)
      }
      if (!state.docs.loaded && !state.docs.loading) {
        void client.getDocs().then(applyState, () => undefined)
      }
    }
    render()
  }

  const applySwitchTab = (raw: unknown) => {
    const parsed = parseSwitchTabEvent(raw)
    if (!parsed) {
      return
    }
    switchToTab(parsed.tab, parsed.documentId ?? null)
  }

  const applyDocumentUpdated = (raw: unknown) => {
    const parsed = parseDocumentUpdatedEvent(raw)
    if (!parsed) {
      return
    }
    if (
      ui.activeDocumentId &&
      (parsed.documentId === null || parsed.documentId === ui.activeDocumentId)
    ) {
      loadDocument(ui.activeDocumentId)
    }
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
    if (action === 'select-tab') {
      const tab = button.dataset['tab']
      if (tab === 'board' || tab === 'docs' || tab === 'calendar') {
        switchToTab(tab)
      }
      return
    }
    if (action === 'refresh-board') {
      ui.highlightHumanGates = false
      void client.refreshBoard().then(applyState, reportError)
      return
    }
    if (action === 'refresh-docs') {
      void client.getDocs().then(applyState, reportError)
      if (ui.activeDocumentId) {
        loadDocument(ui.activeDocumentId)
      }
      return
    }
    if (action === 'refresh-calendar') {
      void client.getCalendar().then(applyState, reportError)
      return
    }
    if (action === 'toggle-doc-node') {
      const pageId = button.dataset['pageId']
      if (!pageId) return
      if (ui.collapsedPageIds.has(pageId)) {
        ui.collapsedPageIds.delete(pageId)
      } else {
        ui.collapsedPageIds.add(pageId)
      }
      render()
      return
    }
    if (action === 'open-doc') {
      const documentId = button.dataset['documentId']
      if (!documentId) return
      loadDocument(documentId)
      return
    }
    if (action === 'docs-back') {
      ui.activeDocumentId = null
      ui.activeDocument = null
      ui.documentLoading = false
      ui.documentError = null
      render()
      return
    }
    if (action === 'toggle-calendar-past') {
      ui.calendarShowPast = !ui.calendarShowPast
      render()
      return
    }
    if (action === 'jump-doc') {
      const documentId = button.dataset['documentId']
      if (!documentId) return
      switchToTab('docs', documentId)
      return
    }
    if (action === 'jump-task') {
      const taskId = button.dataset['taskId']
      if (!taskId) return
      ui.activeTab = 'board'
      ui.selectedStage = 'ALL'
      ui.expandedTaskId = taskId
      render()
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
      const url =
        button.dataset['url'] || resolveWebAppUrl(state, ui.activeTab, ui.activeDocumentId)
      openUrlWithStrategy(url)
      return
    }
    if (action === 'open-link') {
      event.preventDefault?.()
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

  const onInput = (event: SidebarInputEvent) => {
    if (!isInputTarget(event.target)) {
      return
    }
    const role = event.target.dataset?.['role']
    if (role === 'docs-filter') {
      ui.docsFilter = event.target.value ?? ''
      render(true)
    }
  }

  root.addEventListener('click', onClick)
  root.addEventListener('input', onInput)
  const unsubState = client.onStateChanged(applyState)
  const unsubResult = client.onActionResult(applyResult)
  const unsubFocusHumanGates = client.onFocusHumanGates?.(applyFocusHumanGates)
  const unsubSwitchTab = client.onSwitchTab?.(applySwitchTab)
  const unsubDocUpdated = client.onDocumentUpdated?.(applyDocumentUpdated)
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
      root.removeEventListener('input', onInput)
      unsubState()
      unsubResult()
      unsubFocusHumanGates?.()
      unsubSwitchTab?.()
      unsubDocUpdated?.()
      unsubTheme?.()
    },
  }
}
