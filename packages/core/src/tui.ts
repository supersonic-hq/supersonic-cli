import { randomUUID } from 'node:crypto'
import {
  Key,
  matchesKey,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type TuiMouseEvent,
} from '@earendil-works/pi-tui'
import { buildAgentLaunchSpec } from './agent-clients'
import {
  DEFAULT_SERVER_URL,
  normalizeServerUrl,
  type AgentPermissionMode,
  type CustomAgentTemplate,
} from './config'
import {
  calendarEventWebUrl,
  calendarWebUrl,
  documentWebUrl,
  documentsWebUrl,
  taskWebUrl,
} from './web'
import type { BoardSnapshot, BoardTaskSummary, TaskHistoryEntry } from './mcp-client'
import { mergeDedupeById } from './rest-client'
import {
  defaultAgentSpawner,
  type AgentSpawner,
  type RunnerPausedRole,
  type SpawnedAgentHandle,
  type WorkerTargetInfo,
} from './runner'
import { formatOsc8Hyperlink, type Osc7501Metadata, type Osc7501State } from './terminal'
import { getSharedMarkdownScrollPane } from './tui-components'
import {
  TUI_BOARD_SWITCHER_DIALOG_MAX_WIDTH,
  TUI_BOTTOM_FOOTER_SPACER_MIN_HEIGHT,
  TUI_HELP_DIALOG_MAX_WIDTH,
  TUI_HELP_TWO_COL_MIN_INNER_WIDTH,
  TUI_HUMAN_GATE_TOP_SPACER_MIN_HEIGHT,
  TUI_STACKED_SPLIT_SPACER_MIN_BODY_HEIGHT,
  TUI_TOP_BODY_SPACER_MIN_HEIGHT,
  applyOuterHorizontalMargin,
  computeFloatingDialogLayout,
  hasEmptyStateTopInset,
  resolveFloatingDialogWidth,
  resolveOuterMarginX,
  resolvePaneInnerInset,
  shiftRectX,
} from './tui-layout'
import {
  createTuiPalette,
  detectColorDepth,
  getPixelColorSpec,
  resolveColorDepth,
  shouldUseColor,
  type ColorDepth,
  type ColorSupportOptions,
  type PixelColorToken,
  type TuiPalette,
  type TuiTheme,
} from './tui-theme'

export {
  detectColorDepth,
  shouldUseColor,
  type ColorDepth,
  type ColorSupportOptions,
  type PixelColorToken,
}
import {
  buildCalendarAgenda,
  buildDocsTreeNodes,
  createDocsSearchInput,
  createInitialCalendarState,
  createInitialDocsState,
  getCalendarItemLinks,
  getSelectedCalendarItem,
  getSelectedDocNode,
  getSelectedDocsTargetId,
  renderCalendarSnapshot,
  renderCalendarViewWithLayout,
  renderDocsSnapshot,
  renderDocsViewWithLayout,
  renderWorkspaceSwitcher,
  renderWorkspaceSwitcherWithLayout,
  type CalendarViewState,
  type CockpitWorkspaceView,
  type DocsViewState,
} from './tui-workspace'
import {
  handleRunnerSetupKey,
  handleRunnerSetupMouse,
  renderRunnerSetupKeyHints,
  renderRunnerSetupStatusLine,
  renderRunnerSetupViewWithLayout,
  type RunnerSetupHitMap,
  type RunnerSetupState,
} from './tui-runner-setup'
import { GitWorktreeManager, isGitRepository, type WorktreeProvider } from './worktree'

export interface HumanGatedItem {
  task: BoardTaskSummary
  deepLink: string
}

export interface CockpitTab {
  id: string
  label: string
  stage: string | null
  kind: 'all' | 'stage' | 'workers'
  count: number | null
}

export interface CockpitUpdateNotice {
  kind: 'staged' | 'available'
  version: string
}

export interface CockpitBoardOption {
  id: string
  key: string
  name: string
  activeCount?: number
  claimableCount?: number
  runnerWatched: boolean
}

export interface CockpitBoardSwitcherState {
  selectedIndex: number
  scrollOffset: number
}

export interface CockpitWorkerItem {
  taskId: string
  taskKey: string
  boardId?: string
  boardKey?: string
  role: string
  agent: string
  runId: string
  sessionId?: string
  worktreePath: string
  inPlace?: boolean
  state: 'working' | 'blocked' | 'error' | 'done'
  host: 'headless'
  target: string
  logPath?: string
  pid?: number
  exitCode?: number | null
  attentionReason?: string
  startedAt: number
  endedAt?: number
  launchMode?: 'manual' | 'runner'
  runStatus?: 'running' | 'completed' | 'needs_attention' | 'failed' | 'stopped'
  summary?: string
  rehydrated?: boolean
}

export type WorkerStateBadgeKind = 'running' | 'waiting' | 'attention' | 'expired' | 'exited'

export interface WorkerStateBadge {
  readonly label: string
  readonly kind: WorkerStateBadgeKind
}

export interface LeaseExpiryInfo {
  readonly expired: boolean
  readonly remainingMs: number
  readonly relativeText: string
}

function formatRelativeDuration(absMs: number): string {
  const totalSec = Math.max(1, Math.floor(absMs / 1000))
  if (totalSec < 60) {
    return `${String(totalSec)}s`
  }
  const totalMin = Math.floor(totalSec / 60)
  if (totalMin < 60) {
    return `${String(totalMin)}m`
  }
  const totalHours = Math.floor(totalMin / 60)
  const remMin = totalMin % 60
  if (totalHours < 24) {
    return remMin > 0 ? `${String(totalHours)}h ${String(remMin)}m` : `${String(totalHours)}h`
  }
  const days = Math.floor(totalHours / 24)
  const remHours = totalHours % 24
  return remHours > 0 ? `${String(days)}d ${String(remHours)}h` : `${String(days)}d`
}

export function getLeaseExpiryInfo(
  expiresAt: string | null | undefined,
  nowMs = Date.now(),
): LeaseExpiryInfo | null {
  if (!expiresAt) {
    return null
  }
  const expiresMs = Date.parse(expiresAt)
  if (Number.isNaN(expiresMs)) {
    return null
  }
  const remainingMs = expiresMs - nowMs
  if (remainingMs <= 0) {
    const elapsedMs = Math.abs(remainingMs)
    return {
      expired: true,
      remainingMs,
      relativeText:
        elapsedMs < 1000 ? 'expired just now' : `expired ${formatRelativeDuration(elapsedMs)} ago`,
    }
  }
  return {
    expired: false,
    remainingMs,
    relativeText: `expires in ${formatRelativeDuration(remainingMs)}`,
  }
}

export function formatTaskLeaseStatus(
  task: Pick<BoardTaskSummary, 'leased' | 'lease_run' | 'expires_at'>,
  nowMs = Date.now(),
): { text: string; tone: 'active' | 'expired' | 'none' } {
  const expiry = getLeaseExpiryInfo(task.expires_at, nowMs)
  const runSuffix = task.lease_run ? ` (${task.lease_run.slice(0, 8)})` : ''
  if (expiry?.expired) {
    return {
      text: `${expiry.relativeText}${runSuffix}`,
      tone: 'expired',
    }
  }
  if (task.leased) {
    return {
      text: expiry ? `active${runSuffix} · ${expiry.relativeText}` : `active${runSuffix}`,
      tone: 'active',
    }
  }
  return { text: 'none', tone: 'none' }
}

export function formatWorkerStateBadge(
  worker: Pick<CockpitWorkerItem, 'state' | 'host' | 'attentionReason' | 'runStatus'>,
  compact = false,
  options?: { leaseExpired?: boolean },
): WorkerStateBadge {
  if (worker.runStatus === 'completed') {
    return { label: 'Completed', kind: 'exited' }
  }
  if (worker.runStatus === 'stopped') {
    return { label: 'Stopped', kind: 'exited' }
  }
  if (worker.runStatus === 'needs_attention') {
    return { label: compact ? 'Attention' : 'Needs attention', kind: 'attention' }
  }
  if (worker.runStatus === 'failed') {
    return { label: 'Failed', kind: 'attention' }
  }
  if (worker.state === 'done') {
    return { label: 'Exited', kind: 'exited' }
  }
  if (worker.state === 'blocked' || worker.state === 'error') {
    if (worker.attentionReason === 'blocked') {
      return { label: 'Blocked', kind: 'attention' }
    }
    return { label: compact ? 'Failed' : 'Needs attention', kind: 'attention' }
  }
  if (options?.leaseExpired) {
    return { label: compact ? 'Lease exp.' : 'Lease expired', kind: 'expired' }
  }
  return { label: 'Running', kind: 'running' }
}

export interface RecentWorkerDisplayEntry {
  readonly worker: CockpitWorkerItem
  readonly repeatCount: number
}

export function collapseRecentWorkers(
  recentWorkers: readonly CockpitWorkerItem[] | undefined,
): RecentWorkerDisplayEntry[] {
  if (!recentWorkers || recentWorkers.length === 0) {
    return []
  }
  const collapsed: Array<{ worker: CockpitWorkerItem; repeatCount: number }> = []
  for (const item of recentWorkers) {
    const prev = collapsed[collapsed.length - 1]
    const prevBadge = prev ? formatWorkerStateBadge(prev.worker).label : null
    const currBadge = formatWorkerStateBadge(item).label
    if (
      prev &&
      prev.worker.taskKey === item.taskKey &&
      prev.worker.role === item.role &&
      prevBadge === currBadge
    ) {
      prev.repeatCount += 1
    } else {
      collapsed.push({ worker: item, repeatCount: 1 })
    }
  }
  return collapsed
}

export type CockpitPausedRoleItem = Omit<RunnerPausedRole, 'boardId'> & {
  boardId?: string
  boardKey?: string
}

export interface CockpitRoleConcurrency {
  boardId?: string
  boardKey?: string
  role: string
  agent: string
  active: number
  max: number
}

export interface CockpitRunnerActivityEntry {
  timestamp: string
  level: 'info' | 'warn' | 'error' | 'success'
  message: string
  count?: number
  boardId?: string
  boardKey?: string
}

export interface CockpitWorkerLogView {
  taskId?: string
  taskKey: string
  host?: 'headless'
  target?: string
  logPath: string
  lines: string[]
  scroll: number
  followBottom?: boolean
  live?: boolean
  loading?: boolean
  error?: string | null
}

export const INFINITE_SCROLL_THRESHOLD = 5

export interface PaginationCursorState {
  loaded: boolean
  loading: boolean
  loadingMore: boolean
  nextCursor: string | null
  error: string | null
  total?: number | undefined
}

export interface TaskHistoryState {
  taskId: string
  items: TaskHistoryEntry[]
  nextCursor: string | null
  loaded: boolean
  loading: boolean
  loadingMore: boolean
  error: string | null
}

export interface CockpitState {
  serverUrl: string
  projectId: string
  boardId: string
  boards?: CockpitBoardOption[]
  boardSwitcher?: CockpitBoardSwitcherState | null
  projectTasks?: BoardTaskSummary[]
  activeView: CockpitWorkspaceView
  snapshot: BoardSnapshot
  includeDoneInAll: boolean
  stagePagination?: Record<string, PaginationCursorState>
  taskHistory?: Record<string, TaskHistoryState>
  docs: DocsViewState
  calendar: CalendarViewState
  selectedColumnIndex: number
  lastStageColumnIndex: number
  selectedTaskIndex: number
  scrollOffset: number
  detailScrollOffset: number
  showDetail: boolean
  showHelp: boolean
  helpScrollOffset: number
  runnerEnabled: boolean
  runnerConfigured: boolean
  globalMaxConcurrency?: number | null
  workersBoardFilter?: string | null
  connectionMode: 'connecting' | 'stream' | 'poll' | 'reconnecting' | 'revoked'
  statusMessage: string
  updateNotice?: CockpitUpdateNotice | null
  workers: CockpitWorkerItem[]
  recentWorkers?: CockpitWorkerItem[]
  pausedRoles: CockpitPausedRoleItem[]
  roleSlots: CockpitRoleConcurrency[]
  runnerActivity: CockpitRunnerActivityEntry[]
  selectedWorkerIndex: number
  activityLogScroll: number
  expandedActivityIndex?: number | null
  activeWorkerLog?: CockpitWorkerLogView | null
  confirmStopWorker?: CockpitWorkerItem | null
  confirmTakeoverWorker?: CockpitWorkerItem | null
  confirmTakeoverWarning?: string | null
  runnerSetup?: RunnerSetupState | null
}

export function stripAnsi(input: string): string {
  return stripTerminalSequences(input)
}

export function visibleLength(input: string): number {
  return visibleWidth(input)
}

function sanitizeSingleLine(text: string): string {
  return text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export function truncateText(input: string, maxWidth: number): string {
  const clean = sanitizeSingleLine(input)
  if (maxWidth <= 0) {
    return ''
  }
  if (visibleWidth(clean) <= maxWidth) {
    return clean
  }
  if (maxWidth === 1) {
    return '…'
  }
  const truncated = truncateToWidth(clean, maxWidth, '…')
  return clean.includes('\u001b') ? truncated : stripTerminalSequences(truncated)
}

function padRightVisible(text: string, width: number): string {
  const vis = visibleWidth(text)
  if (vis >= width) {
    return text
  }
  return `${text}${' '.repeat(width - vis)}`
}

export function wrapText(input: string, maxWidth: number, maxLines: number): string[] {
  if (maxWidth <= 0 || maxLines <= 0) {
    return []
  }
  const paragraphs = input.replace(/\r\n?/g, '\n').split('\n')
  const wrapped: string[] = []

  for (const para of paragraphs) {
    const trimmed = para.trim()
    if (!trimmed) {
      if (wrapped.length > 0 && wrapped[wrapped.length - 1] !== '') {
        wrapped.push('')
      }
      continue
    }

    const paraLines = wrapTextWithAnsi(trimmed, maxWidth)
    const hasAnsi = trimmed.includes('\u001b')
    for (const line of paraLines) {
      const fitted = visibleWidth(line) > maxWidth ? truncateToWidth(line, maxWidth, '…') : line
      wrapped.push(hasAnsi ? fitted : stripTerminalSequences(fitted))
    }
  }

  while (wrapped.length > 0 && wrapped[wrapped.length - 1] === '') {
    wrapped.pop()
  }

  if (wrapped.length <= maxLines) {
    return wrapped
  }

  const sliced = wrapped.slice(0, maxLines)
  const lastIdx = maxLines - 1
  const last = sliced[lastIdx] ?? ''
  if (!stripTerminalSequences(last).endsWith('…')) {
    const withEllipsis = truncateToWidth(`${last.trimEnd()}…`, maxWidth, '…')
    sliced[lastIdx] = last.includes('\u001b') ? withEllipsis : stripTerminalSequences(withEllipsis)
  }
  return sliced
}

export function parseCockpitKeys(chunk: string): string[] {
  const keys: string[] = []
  let i = 0
  const len = chunk.length

  while (i < len) {
    const ch = chunk[i]!
    if (ch === '\u001b') {
      if (i + 1 >= len) {
        keys.push('\u001b')
        i += 1
        continue
      }
      const next = chunk[i + 1]!
      if (next === '[') {
        let j = i + 2
        while (j < len) {
          const code = chunk.charCodeAt(j)
          j += 1
          if (code >= 0x40 && code <= 0x7e) {
            break
          }
        }
        keys.push(chunk.slice(i, j))
        i = j
        continue
      }
      if (next === 'O' && i + 2 < len) {
        keys.push(chunk.slice(i, i + 3))
        i += 3
        continue
      }
      keys.push('\u001b')
      i += 1
      continue
    }

    if (ch === '\r' && i + 1 < len && chunk[i + 1] === '\n') {
      keys.push('\r')
      i += 2
      continue
    }

    keys.push(ch)
    i += 1
  }

  return keys
}

export function taskDeepLinkUrl(
  serverUrl: string,
  projectId: string,
  _boardId: string,
  taskId: string,
): string {
  return taskWebUrl(serverUrl || DEFAULT_SERVER_URL, projectId, taskId)
}

export function isHumanGatedTask(task: BoardTaskSummary, snapshot: BoardSnapshot): boolean {
  if (task.assignee_kind === 'human') {
    return true
  }
  const stageMeta = snapshot.board.statuses[task.status]
  return stageMeta?.kind === 'human'
}

export function getHumanGatedTasks(state: CockpitState): HumanGatedItem[] {
  return state.snapshot.tasks
    .filter((task) => isHumanGatedTask(task, state.snapshot))
    .map((task) => ({
      task,
      deepLink: taskDeepLinkUrl(state.serverUrl, state.projectId, state.boardId, task.id),
    }))
}

export function getColumnTasks(snapshot: BoardSnapshot, stage: string): BoardTaskSummary[] {
  return snapshot.tasks.filter((task) => task.status === stage)
}

export function isCompletedStage(snapshot: BoardSnapshot, stage: string | null): boolean {
  if (!stage) {
    return false
  }
  return snapshot.board.statuses[stage]?.kind === 'completed'
}

export function getCompletedStages(snapshot: BoardSnapshot): string[] {
  return snapshot.board.stage_order.filter((stage) => isCompletedStage(snapshot, stage))
}

export function getStageDisplayCount(
  snapshot: BoardSnapshot,
  stage: string,
  stagePagination?: Record<string, PaginationCursorState>,
): number | null {
  const serverCount = snapshot.stage_counts?.[stage]
  if (serverCount !== undefined) {
    return serverCount
  }
  const loadedCount = getColumnTasks(snapshot, stage).length
  if (isCompletedStage(snapshot, stage)) {
    const pageState = stagePagination?.[stage]
    if (pageState?.loaded) {
      return pageState.total ?? loadedCount
    }
    if (loadedCount > 0) {
      return loadedCount
    }
    return null
  }
  return loadedCount
}

export function getActiveTasksTotalCount(snapshot: BoardSnapshot): number {
  if (snapshot.stage_counts !== undefined) {
    let total = 0
    for (const [stage, count] of Object.entries(snapshot.stage_counts)) {
      if (!isCompletedStage(snapshot, stage)) {
        total += count
      }
    }
    return total
  }
  return snapshot.tasks.filter((task) => !isCompletedStage(snapshot, task.status)).length
}

export function getCompletedTasksTotalCount(
  snapshot: BoardSnapshot,
  stagePagination?: Record<string, PaginationCursorState>,
): number | null {
  const completedStages = getCompletedStages(snapshot)
  if (completedStages.length === 0) {
    return 0
  }
  if (snapshot.stage_counts !== undefined) {
    let total = 0
    for (const stage of completedStages) {
      total += snapshot.stage_counts[stage] ?? 0
    }
    return total
  }
  let total = 0
  for (const stage of completedStages) {
    const stageCount = getStageDisplayCount(snapshot, stage, stagePagination)
    if (stageCount === null) {
      return null
    }
    total += stageCount
  }
  return total
}

export function getAllTabDisplayCount(
  snapshot: BoardSnapshot,
  includeDoneInAll: boolean,
  stagePagination?: Record<string, PaginationCursorState>,
): number {
  const activeTotal = getActiveTasksTotalCount(snapshot)
  if (!includeDoneInAll) {
    return activeTotal
  }
  if (snapshot.stage_counts !== undefined) {
    let total = 0
    for (const count of Object.values(snapshot.stage_counts)) {
      total += count
    }
    return total
  }
  let completedTotal = 0
  for (const stage of getCompletedStages(snapshot)) {
    completedTotal += getStageDisplayCount(snapshot, stage, stagePagination) ?? 0
  }
  return activeTotal + completedTotal
}

export function getActiveBoardStage(state: CockpitState): string | null {
  const tabs = getCockpitTabs(state.snapshot, state.workers.length, {
    includeDoneInAll: state.includeDoneInAll,
    ...(state.stagePagination ? { stagePagination: state.stagePagination } : {}),
  })
  const clampedCol = Math.max(0, Math.min(tabs.length - 1, state.selectedColumnIndex))
  const activeTab = tabs[clampedCol]
  if (!activeTab || activeTab.kind !== 'stage') {
    return null
  }
  return activeTab.stage
}

export function mergeBoardSnapshotPreservingCompleted(
  state: CockpitState,
  incoming: BoardSnapshot,
): CockpitState {
  const incomingIds = new Set(incoming.tasks.map((task) => task.id))
  const preservedCompleted = state.snapshot.tasks.filter(
    (task) => !incomingIds.has(task.id) && isCompletedStage(incoming, task.status),
  )
  const mergedTasks = mergeDedupeById(incoming.tasks, preservedCompleted)
  const nextStageCounts = incoming.stage_counts ?? state.snapshot.stage_counts
  return updateCockpitSnapshot(state, {
    board: incoming.board,
    tasks: mergedTasks,
    ...(nextStageCounts !== undefined ? { stage_counts: nextStageCounts } : {}),
  })
}

export interface CockpitTabsOptions {
  includeDoneInAll?: boolean
  stagePagination?: Record<string, PaginationCursorState>
}

export function getCockpitTabs(
  snapshot: BoardSnapshot,
  _workerCount = 0,
  options?: CockpitTabsOptions,
): CockpitTab[] {
  const includeDoneInAll = options?.includeDoneInAll ?? false
  const stagePagination = options?.stagePagination
  const tabs: CockpitTab[] = [
    {
      id: '__all__',
      label: 'All',
      stage: null,
      kind: 'all',
      count: getAllTabDisplayCount(snapshot, includeDoneInAll, stagePagination),
    },
    ...snapshot.board.stage_order.map((stage) => ({
      id: stage,
      label: stage,
      stage,
      kind: 'stage' as const,
      count: getStageDisplayCount(snapshot, stage, stagePagination),
    })),
  ]
  return tabs
}

export function isWorkersTabActive(state: CockpitState): boolean {
  return state.activeView === 'workers'
}

export function appendRunnerActivity(
  state: CockpitState,
  message: string,
  level?: CockpitRunnerActivityEntry['level'],
  timestamp?: string,
  meta?: { boardId?: string; boardKey?: string },
): CockpitState {
  const lower = message.toLowerCase()
  const inferredLevel: CockpitRunnerActivityEntry['level'] =
    level ??
    (lower.includes('error') ||
    lower.includes('failed') ||
    lower.includes('revoked') ||
    lower.includes('crash_without_handoff')
      ? 'error'
      : lower.includes('paused') || lower.includes('blocked') || lower.includes('warn')
        ? 'warn'
        : lower.includes('claimed') ||
            lower.includes('launched') ||
            lower.includes('started') ||
            lower.includes('resumed') ||
            lower.includes('removed clean')
          ? 'success'
          : 'info')

  // Infer boardKey from explicit meta, task key (e.g. ENG-318), or "ENG · role" prefix
  let inferredBoardKey = meta?.boardKey
  if (!inferredBoardKey) {
    const ticketMatch = /\b([A-Z][A-Z0-9]{1,9})-\d+\b/.exec(message)
    if (ticketMatch?.[1]) {
      inferredBoardKey = ticketMatch[1]
    } else {
      const prefixMatch = /\b([A-Z][A-Z0-9]{1,9})\s*·\s*[a-zA-Z0-9_-]+/.exec(message)
      if (prefixMatch?.[1]) {
        inferredBoardKey = prefixMatch[1]
      }
    }
  }
  let inferredBoardId = meta?.boardId
  if (!inferredBoardId && inferredBoardKey && state.boards) {
    const keyUpper = inferredBoardKey.toUpperCase()
    inferredBoardId = state.boards.find((b) => b.key.toUpperCase() === keyUpper)?.id
  }

  const now = new Date()
  const ts =
    timestamp ??
    `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`

  const existing = state.runnerActivity
  const lastIdx = existing.length - 1
  const lastEntry = lastIdx >= 0 ? existing[lastIdx] : undefined
  if (lastEntry && lastEntry.level === inferredLevel && lastEntry.message === message) {
    const next = [...existing]
    next[lastIdx] = {
      ...lastEntry,
      timestamp: ts,
      count: (lastEntry.count ?? 1) + 1,
    }
    return {
      ...state,
      runnerActivity: next,
    }
  }

  const isDedupableNotice =
    inferredLevel === 'warn' || message.includes('No Supersonic MCP config detected')
  if (isDedupableNotice) {
    for (let i = existing.length - 1; i >= 0; i -= 1) {
      const candidate = existing[i]!
      if (candidate.level === inferredLevel && candidate.message === message) {
        const next = [...existing]
        next[i] = {
          ...candidate,
          timestamp: ts,
          count: (candidate.count ?? 1) + 1,
        }
        return {
          ...state,
          runnerActivity: next,
        }
      }
    }
  }

  const nextEntry: CockpitRunnerActivityEntry = {
    timestamp: ts,
    level: inferredLevel,
    message,
    ...(inferredBoardId ? { boardId: inferredBoardId } : {}),
    ...(inferredBoardKey ? { boardKey: inferredBoardKey } : {}),
  }
  const next = [...existing, nextEntry]
  const dropped = next.length > 500 ? next.length - 500 : 0
  const capped = dropped > 0 ? next.slice(dropped) : next
  const nextExpanded =
    state.expandedActivityIndex != null
      ? state.expandedActivityIndex - dropped >= 0
        ? state.expandedActivityIndex - dropped
        : null
      : state.expandedActivityIndex
  return {
    ...state,
    runnerActivity: capped,
    ...(nextExpanded !== undefined ? { expandedActivityIndex: nextExpanded } : {}),
  }
}

export function getAllOrderedTasks(
  snapshot: BoardSnapshot,
  options?: { includeCompleted?: boolean },
): BoardTaskSummary[] {
  const includeCompleted = options?.includeCompleted ?? true
  const ordered: BoardTaskSummary[] = []
  const seen = new Set<string>()
  // Active (non-completed) stages first in stage_order
  for (const stage of snapshot.board.stage_order) {
    if (isCompletedStage(snapshot, stage)) {
      continue
    }
    for (const task of snapshot.tasks) {
      if (task.status === stage && !seen.has(task.id)) {
        ordered.push(task)
        seen.add(task.id)
      }
    }
  }
  for (const task of snapshot.tasks) {
    if (!seen.has(task.id) && !isCompletedStage(snapshot, task.status)) {
      ordered.push(task)
      seen.add(task.id)
    }
  }
  if (!includeCompleted) {
    return ordered
  }
  // Completed stages after active stages in stage_order
  for (const stage of snapshot.board.stage_order) {
    if (!isCompletedStage(snapshot, stage)) {
      continue
    }
    for (const task of snapshot.tasks) {
      if (task.status === stage && !seen.has(task.id)) {
        ordered.push(task)
        seen.add(task.id)
      }
    }
  }
  for (const task of snapshot.tasks) {
    if (!seen.has(task.id)) {
      ordered.push(task)
      seen.add(task.id)
    }
  }
  return ordered
}

export function getVisibleTasks(state: CockpitState): BoardTaskSummary[] {
  const tabs = getCockpitTabs(state.snapshot, state.workers.length, {
    includeDoneInAll: state.includeDoneInAll,
    ...(state.stagePagination ? { stagePagination: state.stagePagination } : {}),
  })
  const clampedCol = Math.max(0, Math.min(tabs.length - 1, state.selectedColumnIndex))
  const activeTab = tabs[clampedCol]
  if (!activeTab || activeTab.kind === 'workers') {
    return []
  }
  if (activeTab.kind === 'all' || activeTab.stage === null) {
    return getAllOrderedTasks(state.snapshot, { includeCompleted: state.includeDoneInAll })
  }
  return getColumnTasks(state.snapshot, activeTab.stage)
}

export function getSelectedTask(state: CockpitState): BoardTaskSummary | undefined {
  const tasks = getVisibleTasks(state)
  if (tasks.length === 0) {
    return undefined
  }
  const idx = Math.max(0, Math.min(tasks.length - 1, state.selectedTaskIndex))
  return tasks[idx]
}

export function updateCockpitSnapshot(state: CockpitState, snapshot: BoardSnapshot): CockpitState {
  const previousTaskId = getSelectedTask(state)?.id
  const tabs = getCockpitTabs(snapshot, state.workers.length)
  const nextCol = Math.max(0, Math.min(tabs.length - 1, state.selectedColumnIndex))
  const maxStageCol = snapshot.board.stage_order.length
  const nextLastStage = Math.max(0, Math.min(maxStageCol, state.lastStageColumnIndex))

  const nextBase: CockpitState = {
    ...state,
    snapshot,
    selectedColumnIndex: nextCol,
    lastStageColumnIndex: nextLastStage,
  }

  const visible = getVisibleTasks(nextBase)
  let nextTaskIndex = Math.max(
    0,
    Math.min(Math.max(0, visible.length - 1), state.selectedTaskIndex),
  )
  if (previousTaskId) {
    const foundIdx = visible.findIndex((task) => task.id === previousTaskId)
    if (foundIdx !== -1) {
      nextTaskIndex = foundIdx
    }
  }

  const nextSelectedTaskId = visible[nextTaskIndex]?.id
  const taskChanged = previousTaskId !== undefined && nextSelectedTaskId !== previousTaskId

  return {
    ...nextBase,
    selectedTaskIndex: nextTaskIndex,
    scrollOffset: Math.max(0, Math.min(state.scrollOffset, nextTaskIndex)),
    detailScrollOffset: taskChanged ? 0 : state.detailScrollOffset,
  }
}

export function createInitialCockpitState(params: {
  serverUrl?: string
  projectId: string
  boardId: string
  boards?: CockpitBoardOption[]
  projectTasks?: BoardTaskSummary[]
  snapshot: BoardSnapshot
  initialView?: CockpitWorkspaceView
  docs?: Partial<DocsViewState>
  calendar?: Partial<CalendarViewState>
  runnerConfigured?: boolean
  globalMaxConcurrency?: number | null
  roleSlots?: CockpitRoleConcurrency[]
  updateNotice?: CockpitUpdateNotice | null
  runnerSetup?: RunnerSetupState | null
}): CockpitState {
  return {
    serverUrl: normalizeServerUrl(params.serverUrl ?? DEFAULT_SERVER_URL),
    projectId: params.projectId,
    boardId: params.boardId,
    ...(params.boards ? { boards: params.boards } : {}),
    boardSwitcher: null,
    ...(params.projectTasks ? { projectTasks: params.projectTasks } : {}),
    activeView: params.initialView ?? 'board',
    snapshot: params.snapshot,
    includeDoneInAll: false,
    stagePagination: {},
    taskHistory: {},
    docs: createInitialDocsState(params.docs),
    calendar: createInitialCalendarState(params.calendar),
    selectedColumnIndex: 0,
    lastStageColumnIndex: params.snapshot.board.stage_order.length > 0 ? 1 : 0,
    selectedTaskIndex: 0,
    scrollOffset: 0,
    detailScrollOffset: 0,
    showDetail: false,
    showHelp: false,
    helpScrollOffset: 0,
    runnerEnabled: false,
    runnerConfigured: params.runnerConfigured ?? false,
    ...(params.globalMaxConcurrency !== undefined
      ? { globalMaxConcurrency: params.globalMaxConcurrency }
      : {}),
    workersBoardFilter: null,
    connectionMode: 'connecting',
    statusMessage: 'Ready · Press ? for keyboard shortcuts',
    ...(params.updateNotice !== undefined ? { updateNotice: params.updateNotice } : {}),
    workers: [],
    recentWorkers: [],
    pausedRoles: [],
    roleSlots: params.roleSlots ?? [],
    runnerActivity: [],
    selectedWorkerIndex: 0,
    activityLogScroll: 0,
    expandedActivityIndex: null,
    activeWorkerLog: null,
    confirmStopWorker: null,
    confirmTakeoverWorker: null,
    confirmTakeoverWarning: null,
    runnerSetup: params.runnerSetup ?? null,
  }
}

export type CockpitAction =
  | { type: 'none' }
  | { type: 'quit' }
  | { type: 'refresh' }
  | { type: 'toggle_theme' }
  | { type: 'switch_view'; view: CockpitWorkspaceView }
  | { type: 'switch_board'; boardId: string; selectTaskId?: string }
  | { type: 'refresh_board_summaries' }
  | { type: 'jump_calendar_task'; taskId: string; boardId?: string; taskKey?: string }
  | { type: 'load_document'; documentId: string; debounce?: boolean }
  | { type: 'search_docs'; query: string }
  | { type: 'load_stage_page'; stage: string; cursor?: string | null }
  | { type: 'load_more_docs_search'; query: string; cursor: string }
  | { type: 'load_more_calendar'; cursor: string }
  | { type: 'load_task_history'; taskId: string; cursor?: string | null }
  | { type: 'launch'; task: BoardTaskSummary }
  | { type: 'open_link'; url: string; task: BoardTaskSummary }
  | { type: 'open_url'; url: string; label: string }
  | { type: 'toggle_runner'; enabled: boolean }
  | { type: 'configure_runner' }
  | { type: 'runner_setup_save'; startRunner: boolean }
  | { type: 'runner_setup_cancel' }
  | { type: 'focus_worker'; worker: CockpitWorkerItem }
  | { type: 'takeover_worker'; worker: CockpitWorkerItem; stopRunning: boolean }
  | { type: 'stop_worker'; worker: CockpitWorkerItem }
  | { type: 'resume_role'; role: string; boardId?: string; boardKey?: string }

export interface HandleCockpitKeyOptions {
  pageSize?: number
  width?: number
  hitMap?: CockpitLayoutHitMap | null
}

function getPaneMaxScrollOffset(
  hitMap: CockpitLayoutHitMap | null | undefined,
  kind: CockpitScrollPaneHitTarget['kind'],
): number | undefined {
  if (!hitMap) {
    return undefined
  }
  if (kind === 'help_content' && hitMap.helpMaxScrollOffset !== undefined) {
    return hitMap.helpMaxScrollOffset
  }
  const pane = hitMap.panes.find((p) => p.kind === kind)
  return pane?.maxScrollOffset
}

function clampScrollOffset(next: number, maxScrollOffset: number | undefined): number {
  const floored = Math.max(0, Math.floor(next))
  if (maxScrollOffset === undefined) {
    return floored
  }
  return Math.min(Math.max(0, maxScrollOffset), floored)
}

function stepScrollOffset(
  current: number,
  delta: number,
  maxScrollOffset: number | undefined,
): number {
  const base = clampScrollOffset(current, maxScrollOffset)
  return clampScrollOffset(base + delta, maxScrollOffset)
}

function clampTaskNavigation(state: CockpitState, nextIdx: number): CockpitState {
  const count = getVisibleTasks(state).length
  const bounded = Math.max(0, Math.min(Math.max(0, count - 1), nextIdx))
  return {
    ...state,
    selectedTaskIndex: bounded,
    detailScrollOffset: bounded !== state.selectedTaskIndex ? 0 : state.detailScrollOffset,
  }
}

function getCalendarTasks(state: CockpitState): BoardTaskSummary[] {
  const byId = new Map<string, BoardTaskSummary>()
  for (const task of state.projectTasks ?? []) {
    byId.set(task.id, task)
  }
  for (const task of state.snapshot.tasks) {
    byId.set(task.id, task.board_id ? task : { ...task, board_id: state.boardId })
  }
  return [...byId.values()]
}

export interface WorkersFilterBoardOption {
  readonly id: string
  readonly key: string
  readonly name: string
  readonly activeCount: number
}

export function getWorkersFilterBoards(state: CockpitState): WorkersFilterBoardOption[] {
  const ordered = new Map<string, { id: string; key: string; name: string }>()
  const boardMetaById = new Map<string, { key: string; name: string }>()
  for (const b of state.boards ?? []) {
    boardMetaById.set(b.id, { key: b.key, name: b.name })
    if (b.runnerWatched) {
      ordered.set(b.id, { id: b.id, key: b.key, name: b.name })
    }
  }
  const register = (boardId?: string, boardKey?: string) => {
    if (!boardId) {
      return
    }
    if (!ordered.has(boardId)) {
      const meta = boardMetaById.get(boardId)
      const fallbackKey =
        boardKey ??
        meta?.key ??
        (boardId === state.snapshot.board.id ? state.snapshot.board.key : boardId.slice(0, 6))
      const fallbackName =
        meta?.name ??
        (boardId === state.snapshot.board.id ? state.snapshot.board.name : fallbackKey)
      ordered.set(boardId, { id: boardId, key: fallbackKey, name: fallbackName })
    }
  }

  for (const slot of state.roleSlots) {
    register(slot.boardId, slot.boardKey)
  }
  for (const w of state.workers) {
    register(w.boardId, w.boardKey)
  }
  for (const p of state.pausedRoles) {
    register(p.boardId, p.boardKey)
  }
  for (const r of state.recentWorkers ?? []) {
    register(r.boardId, r.boardKey)
  }

  return [...ordered.values()].map((b) => ({
    ...b,
    activeCount: state.workers.filter(
      (w) =>
        w.state === 'working' &&
        (w.boardId === b.id || (!w.boardId && w.boardKey?.toUpperCase() === b.key.toUpperCase())),
    ).length,
  }))
}

export function isMultiBoardWorkersFleet(state: CockpitState): boolean {
  return getWorkersFilterBoards(state).length > 1
}

function matchesBoardFilter(
  item: { boardId?: string; boardKey?: string; taskKey?: string },
  filterId: string,
  filterKey: string,
): boolean {
  if (item.boardId) {
    return item.boardId === filterId
  }
  if (item.boardKey) {
    return item.boardKey.toUpperCase() === filterKey.toUpperCase()
  }
  if (item.taskKey) {
    return item.taskKey.toUpperCase().startsWith(`${filterKey.toUpperCase()}-`)
  }
  return false
}

function getFilteredWorkersViewData(state: CockpitState): {
  filterBoards: WorkersFilterBoardOption[]
  isMultiBoard: boolean
  activeFilterId: string | null
  activeFilterBoard: WorkersFilterBoardOption | null
  workers: CockpitWorkerItem[]
  pausedRoles: CockpitPausedRoleItem[]
  recentEntries: RecentWorkerDisplayEntry[]
  roleSlots: CockpitRoleConcurrency[]
  runnerActivity: CockpitRunnerActivityEntry[]
} {
  const filterBoards = getWorkersFilterBoards(state)
  const isMultiBoard = filterBoards.length > 1
  const requestedFilter = state.workersBoardFilter ?? null
  const activeFilterBoard =
    isMultiBoard && requestedFilter
      ? (filterBoards.find((b) => b.id === requestedFilter) ?? null)
      : null
  const activeFilterId = activeFilterBoard?.id ?? null

  if (!activeFilterId || !activeFilterBoard) {
    return {
      filterBoards,
      isMultiBoard,
      activeFilterId: null,
      activeFilterBoard: null,
      workers: state.workers,
      pausedRoles: state.pausedRoles,
      recentEntries: collapseRecentWorkers(state.recentWorkers),
      roleSlots: state.roleSlots,
      runnerActivity: state.runnerActivity,
    }
  }

  const keyUpper = activeFilterBoard.key.toUpperCase()
  const workers = state.workers.filter((w) =>
    matchesBoardFilter(w, activeFilterId, activeFilterBoard.key),
  )
  const pausedRoles = state.pausedRoles.filter((p) =>
    matchesBoardFilter(p, activeFilterId, activeFilterBoard.key),
  )
  const recentRaw = (state.recentWorkers ?? []).filter((r) =>
    matchesBoardFilter(r, activeFilterId, activeFilterBoard.key),
  )
  const roleSlots = state.roleSlots.filter((s) =>
    matchesBoardFilter(s, activeFilterId, activeFilterBoard.key),
  )
  const runnerActivity = state.runnerActivity.filter((entry) => {
    if (entry.boardId) {
      return entry.boardId === activeFilterId
    }
    if (entry.boardKey) {
      return entry.boardKey.toUpperCase() === keyUpper
    }
    const upperMsg = entry.message.toUpperCase()
    return upperMsg.includes(`${keyUpper}-`) || upperMsg.includes(`${keyUpper} ·`)
  })

  return {
    filterBoards,
    isMultiBoard,
    activeFilterId,
    activeFilterBoard,
    workers,
    pausedRoles,
    recentEntries: collapseRecentWorkers(recentRaw),
    roleSlots,
    runnerActivity,
  }
}

function openBoardSwitcher(state: CockpitState): { state: CockpitState; action: CockpitAction } {
  const boards = state.boards ?? []
  if (boards.length <= 1) {
    return {
      state: {
        ...state,
        statusMessage: `Only one active board in this project (${state.snapshot.board.key}).`,
      },
      action: { type: 'none' },
    }
  }
  const currentIdx = Math.max(
    0,
    boards.findIndex((b) => b.id === state.boardId),
  )
  return {
    state: {
      ...state,
      boardSwitcher: {
        selectedIndex: currentIdx,
        scrollOffset: 0,
      },
      statusMessage: 'Select a board (↑/↓ move · Enter switch · Esc cancel)',
    },
    action: { type: 'refresh_board_summaries' },
  }
}

function handleBoardSwitcherKey(
  state: CockpitState,
  key: string,
): { state: CockpitState; action: CockpitAction } {
  const switcher = state.boardSwitcher
  const boards = state.boards ?? []
  if (!switcher || boards.length === 0) {
    return { state: { ...state, boardSwitcher: null }, action: { type: 'none' } }
  }

  if (key === '\u001b' || key === 'b') {
    return {
      state: {
        ...state,
        boardSwitcher: null,
        statusMessage: 'Closed board switcher.',
      },
      action: { type: 'none' },
    }
  }

  if (key === 'j' || key === '\u001b[B' || key === '\u001bOB') {
    const nextIdx = Math.min(boards.length - 1, switcher.selectedIndex + 1)
    return {
      state: { ...state, boardSwitcher: { ...switcher, selectedIndex: nextIdx } },
      action: { type: 'none' },
    }
  }

  if (key === 'k' || key === '\u001b[A' || key === '\u001bOA') {
    const nextIdx = Math.max(0, switcher.selectedIndex - 1)
    return {
      state: { ...state, boardSwitcher: { ...switcher, selectedIndex: nextIdx } },
      action: { type: 'none' },
    }
  }

  if (key === 'g' || key === '\u001b[H' || key === '\u001bOH' || key === '\u001b[1~') {
    return {
      state: { ...state, boardSwitcher: { ...switcher, selectedIndex: 0 } },
      action: { type: 'none' },
    }
  }

  if (key === 'G' || key === '\u001b[F' || key === '\u001bOF' || key === '\u001b[4~') {
    return {
      state: {
        ...state,
        boardSwitcher: { ...switcher, selectedIndex: Math.max(0, boards.length - 1) },
      },
      action: { type: 'none' },
    }
  }

  if (key === '\r' || key === '\n' || key === ' ') {
    const chosen = boards[Math.max(0, Math.min(boards.length - 1, switcher.selectedIndex))]
    if (!chosen) {
      return { state: { ...state, boardSwitcher: null }, action: { type: 'none' } }
    }
    if (chosen.id === state.boardId) {
      return {
        state: {
          ...state,
          activeView: 'board',
          boardSwitcher: null,
          statusMessage: `Viewing ${chosen.name} (${chosen.key}).`,
        },
        action: { type: 'none' },
      }
    }
    return {
      state: {
        ...state,
        activeView: 'board',
        boardSwitcher: null,
        statusMessage: `Switching board to ${chosen.name} (${chosen.key})…`,
      },
      action: { type: 'switch_board', boardId: chosen.id },
    }
  }

  return { state, action: { type: 'none' } }
}

function clampWorkerSelection(state: CockpitState, nextIdx: number): CockpitState {
  const filtered = getFilteredWorkersViewData(state)
  const totalSelectable =
    filtered.workers.length + filtered.pausedRoles.length + filtered.recentEntries.length
  const bounded = Math.max(0, Math.min(Math.max(0, totalSelectable - 1), nextIdx))
  return {
    ...state,
    selectedWorkerIndex: bounded,
  }
}

function clampActivityScroll(state: CockpitState, delta: number): CockpitState {
  if (state.activeWorkerLog) {
    const maxScroll = Math.max(0, state.activeWorkerLog.lines.length - 1)
    const nextScroll = Math.max(0, Math.min(maxScroll, state.activeWorkerLog.scroll + delta))
    return {
      ...state,
      activeWorkerLog: {
        ...state.activeWorkerLog,
        scroll: nextScroll,
        followBottom: nextScroll === 0,
      },
    }
  }
  const filteredActivity = getFilteredWorkersViewData(state).runnerActivity
  const maxScroll = Math.max(0, filteredActivity.length - 1)
  const nextScroll = Math.max(0, Math.min(maxScroll, state.activityLogScroll + delta))
  return {
    ...state,
    activityLogScroll: nextScroll,
  }
}

function switchTab(state: CockpitState, nextCol: number): CockpitState {
  const tabs = getCockpitTabs(state.snapshot, state.workers.length)
  const clampedCol = Math.max(0, Math.min(tabs.length - 1, nextCol))
  const targetTab = tabs[clampedCol]
  const nextLastStage =
    targetTab && targetTab.kind === 'stage' ? clampedCol : state.lastStageColumnIndex
  return {
    ...state,
    selectedColumnIndex: clampedCol,
    lastStageColumnIndex: nextLastStage,
    selectedTaskIndex: 0,
    scrollOffset: 0,
    detailScrollOffset: 0,
  }
}

function resolveSwitchTabAction(nextState: CockpitState): CockpitAction {
  const activeStage = getActiveBoardStage(nextState)
  if (!isCompletedStage(nextState.snapshot, activeStage) || !activeStage) {
    return { type: 'none' }
  }
  const pageState = nextState.stagePagination?.[activeStage]
  if (!pageState || (!pageState.loaded && !pageState.loading)) {
    return { type: 'load_stage_page', stage: activeStage }
  }
  return { type: 'none' }
}

function resolveNextCompletedStageForAll(state: CockpitState): CockpitAction {
  for (const stage of getCompletedStages(state.snapshot)) {
    const pageState = state.stagePagination?.[stage]
    if (pageState?.nextCursor && !pageState.loading && !pageState.loadingMore) {
      return { type: 'load_stage_page', stage, cursor: pageState.nextCursor }
    }
    if (!pageState || (!pageState.loaded && !pageState.loading)) {
      return { type: 'load_stage_page', stage }
    }
  }
  return { type: 'none' }
}

function toggleIncludeDoneInAll(state: CockpitState): {
  state: CockpitState
  action: CockpitAction
} {
  const previousTaskId = getSelectedTask(state)?.id
  const nextIncludeDone = !state.includeDoneInAll
  const toggledBase: CockpitState = {
    ...state,
    includeDoneInAll: nextIncludeDone,
  }
  const visible = getVisibleTasks(toggledBase)
  let nextTaskIndex = Math.max(
    0,
    Math.min(Math.max(0, visible.length - 1), state.selectedTaskIndex),
  )
  if (previousTaskId) {
    const foundIdx = visible.findIndex((task) => task.id === previousTaskId)
    if (foundIdx !== -1) {
      nextTaskIndex = foundIdx
    }
  }
  const taskChanged = previousTaskId !== undefined && visible[nextTaskIndex]?.id !== previousTaskId
  const nextState: CockpitState = {
    ...toggledBase,
    selectedTaskIndex: nextTaskIndex,
    scrollOffset: Math.max(0, Math.min(state.scrollOffset, nextTaskIndex)),
    detailScrollOffset: taskChanged ? 0 : state.detailScrollOffset,
  }

  if (nextIncludeDone) {
    const firstUnloaded = getCompletedStages(nextState.snapshot).find((stage) => {
      const pageState = nextState.stagePagination?.[stage]
      return !pageState || (!pageState.loaded && !pageState.loading)
    })
    if (firstUnloaded) {
      return {
        state: {
          ...nextState,
          statusMessage: `Showing done tasks in All · loading ${firstUnloaded}…`,
        },
        action: { type: 'load_stage_page', stage: firstUnloaded },
      }
    }
    return {
      state: {
        ...nextState,
        statusMessage: 'Showing done tasks in All (press d to hide)',
      },
      action: { type: 'none' },
    }
  }

  return {
    state: {
      ...nextState,
      statusMessage: 'Hiding done tasks in All (press d to show)',
    },
    action: { type: 'none' },
  }
}

function resolveBoardListPaginationAction(
  nextState: CockpitState,
  movedDown: boolean,
): CockpitAction {
  const activeStage = getActiveBoardStage(nextState)
  if (movedDown && activeStage && isCompletedStage(nextState.snapshot, activeStage)) {
    const pageState = nextState.stagePagination?.[activeStage]
    if (pageState && pageState.nextCursor && !pageState.loading && !pageState.loadingMore) {
      const tasks = getVisibleTasks(nextState)
      const remaining = tasks.length - 1 - nextState.selectedTaskIndex
      if (remaining <= INFINITE_SCROLL_THRESHOLD) {
        return { type: 'load_stage_page', stage: activeStage, cursor: pageState.nextCursor }
      }
    }
  } else if (
    movedDown &&
    !activeStage &&
    nextState.selectedColumnIndex === 0 &&
    nextState.includeDoneInAll
  ) {
    const tasks = getVisibleTasks(nextState)
    const remaining = tasks.length - 1 - nextState.selectedTaskIndex
    if (remaining <= INFINITE_SCROLL_THRESHOLD) {
      const nextCompletedAction = resolveNextCompletedStageForAll(nextState)
      if (nextCompletedAction.type !== 'none') {
        return nextCompletedAction
      }
    }
  }
  if (nextState.showDetail) {
    const selected = getSelectedTask(nextState)
    if (selected) {
      const history = nextState.taskHistory?.[selected.id]
      if (!history || (!history.loaded && !history.loading)) {
        return { type: 'load_task_history', taskId: selected.id }
      }
    }
  }
  return { type: 'none' }
}

function resolveDetailScrollPaginationAction(
  nextState: CockpitState,
  maxScrollOffset: number | undefined,
  movedDown: boolean,
): CockpitAction {
  if (!movedDown || !nextState.showDetail) {
    return { type: 'none' }
  }
  const selected = getSelectedTask(nextState)
  if (!selected) {
    return { type: 'none' }
  }
  const history = nextState.taskHistory?.[selected.id]
  if (!history || !history.nextCursor || history.loading || history.loadingMore) {
    return { type: 'none' }
  }
  if (
    maxScrollOffset !== undefined &&
    maxScrollOffset - nextState.detailScrollOffset <= INFINITE_SCROLL_THRESHOLD
  ) {
    return { type: 'load_task_history', taskId: selected.id, cursor: history.nextCursor }
  }
  return { type: 'none' }
}

function resolveDocsSearchPaginationAction(
  nextState: CockpitState,
  movedDown: boolean,
): CockpitAction | null {
  if (!movedDown) {
    return null
  }
  const docs = nextState.docs
  if (
    docs.searchResults === null ||
    !docs.searchNextCursor ||
    docs.searchLoading ||
    docs.searchLoadingMore
  ) {
    return null
  }
  const remaining = docs.searchResults.length - 1 - docs.selectedSearchIndex
  if (remaining <= INFINITE_SCROLL_THRESHOLD) {
    const query = docs.searchQuery.trim()
    if (query) {
      return { type: 'load_more_docs_search', query, cursor: docs.searchNextCursor }
    }
  }
  return null
}

function resolveCalendarPaginationAction(
  nextState: CockpitState,
  itemCount: number,
  movedDown: boolean,
): CockpitAction {
  if (!movedDown) {
    return { type: 'none' }
  }
  const calendar = nextState.calendar
  if (!calendar.nextCursor || calendar.loading || calendar.loadingMore) {
    return { type: 'none' }
  }
  const remaining = itemCount - 1 - calendar.selectedItemIndex
  if (remaining <= INFINITE_SCROLL_THRESHOLD) {
    return { type: 'load_more_calendar', cursor: calendar.nextCursor }
  }
  return { type: 'none' }
}

function handleDocsKey(
  state: CockpitState,
  key: string,
  pageSize: number,
  hitMap?: CockpitLayoutHitMap | null,
): { state: CockpitState; action: CockpitAction } {
  const docs = state.docs

  // Interactive `/` search input mode backed by a retained pi-tui Input instance
  if (docs.searchActive) {
    const searchInput = docs.searchInput ?? createDocsSearchInput(docs.searchQuery)
    if (searchInput.getValue() !== docs.searchQuery) {
      searchInput.setValue(docs.searchQuery)
    }

    let submittedQuery: string | null = null
    let escaped = false
    searchInput.onSubmit = (value) => {
      submittedQuery = value
    }
    searchInput.onEscape = () => {
      escaped = true
    }

    searchInput.handleInput(key)

    delete searchInput.onSubmit
    delete searchInput.onEscape

    const nextQuery = searchInput.getValue()

    if (escaped) {
      return {
        state: {
          ...state,
          docs: {
            ...docs,
            searchActive: false,
            searchQuery: nextQuery,
            searchInput,
            ...(nextQuery.trim() === ''
              ? {
                  searchResults: null,
                  searchError: null,
                  searchNextCursor: null,
                  searchLoadingMore: false,
                  searchLoadMoreError: null,
                  selectedSearchIndex: 0,
                }
              : {}),
          },
          statusMessage: 'Closed docs search.',
        },
        action: { type: 'none' },
      }
    }

    if (submittedQuery !== null) {
      const q = (submittedQuery as string).trim()
      if (!q) {
        searchInput.setValue('')
        return {
          state: {
            ...state,
            docs: {
              ...docs,
              searchActive: false,
              searchQuery: '',
              searchInput,
              searchResults: null,
              searchError: null,
              searchNextCursor: null,
              searchLoadingMore: false,
              searchLoadMoreError: null,
              selectedSearchIndex: 0,
            },
            statusMessage: 'Cleared docs search.',
          },
          action: { type: 'none' },
        }
      }
      return {
        state: {
          ...state,
          docs: {
            ...docs,
            searchActive: false,
            searchQuery: nextQuery,
            searchInput,
            searchLoading: true,
            searchError: null,
            searchNextCursor: null,
            searchLoadingMore: false,
            searchLoadMoreError: null,
            selectedSearchIndex: 0,
          },
          statusMessage: `Searching docs for "${q}"…`,
        },
        action: { type: 'search_docs', query: q },
      }
    }

    return {
      state: {
        ...state,
        docs: { ...docs, searchQuery: nextQuery, searchInput },
      },
      action: { type: 'none' },
    }
  }

  // Open `/` search input
  if (key === '/') {
    const searchInput = docs.searchInput ?? createDocsSearchInput(docs.searchQuery)
    if (searchInput.getValue() !== docs.searchQuery) {
      searchInput.setValue(docs.searchQuery)
    }
    return {
      state: {
        ...state,
        docs: { ...docs, searchActive: true, searchInput, narrowMode: 'tree' },
        statusMessage: 'Type search query and press Enter (Esc to cancel).',
      },
      action: { type: 'none' },
    }
  }

  // Toggle distraction-free reader sidebar
  if (key === 't') {
    const nextVisible = !docs.sidebarVisible
    return {
      state: {
        ...state,
        docs: { ...docs, sidebarVisible: nextVisible },
        statusMessage: nextVisible
          ? 'Docs sidebar shown.'
          : 'Distraction-free reader (press t for sidebar).',
      },
      action: { type: 'none' },
    }
  }

  // Esc / Backspace: clear search results or return from narrow reader to tree
  if (key === '\u001b' || key === '\u007f' || key === '\b') {
    if (docs.narrowMode === 'reader') {
      return {
        state: {
          ...state,
          docs: { ...docs, narrowMode: 'tree' },
          statusMessage: 'Returned to page tree.',
        },
        action: { type: 'none' },
      }
    }
    if (docs.searchResults !== null) {
      return {
        state: {
          ...state,
          docs: {
            ...docs,
            searchQuery: '',
            searchResults: null,
            searchError: null,
            searchNextCursor: null,
            searchLoadingMore: false,
            searchLoadMoreError: null,
            selectedSearchIndex: 0,
          },
          statusMessage: 'Cleared docs search filter.',
        },
        action: { type: 'none' },
      }
    }
    return { state, action: { type: 'none' } }
  }

  // Reader scrolling (J/K, Ctrl+D/Ctrl+U, PgUp/PgDn)
  const halfPage = Math.max(1, Math.floor(pageSize / 2))
  const readerMaxScroll = getPaneMaxScrollOffset(hitMap, 'docs_reader')
  if (key === 'J') {
    return {
      state: {
        ...state,
        docs: {
          ...docs,
          readerScrollOffset: stepScrollOffset(docs.readerScrollOffset, 1, readerMaxScroll),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === 'K') {
    return {
      state: {
        ...state,
        docs: {
          ...docs,
          readerScrollOffset: stepScrollOffset(docs.readerScrollOffset, -1, readerMaxScroll),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === '\u0004') {
    return {
      state: {
        ...state,
        docs: {
          ...docs,
          readerScrollOffset: stepScrollOffset(docs.readerScrollOffset, halfPage, readerMaxScroll),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === '\u0015') {
    return {
      state: {
        ...state,
        docs: {
          ...docs,
          readerScrollOffset: stepScrollOffset(docs.readerScrollOffset, -halfPage, readerMaxScroll),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === '\u001b[6~') {
    return {
      state: {
        ...state,
        docs: {
          ...docs,
          readerScrollOffset: stepScrollOffset(docs.readerScrollOffset, pageSize, readerMaxScroll),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === '\u001b[5~') {
    return {
      state: {
        ...state,
        docs: {
          ...docs,
          readerScrollOffset: stepScrollOffset(docs.readerScrollOffset, -pageSize, readerMaxScroll),
        },
      },
      action: { type: 'none' },
    }
  }

  // Open current doc (or documents library) in Supersonic web app
  if (key === 'o') {
    const targetId = docs.activeDocumentId ?? getSelectedDocsTargetId(docs)
    const url = targetId
      ? documentWebUrl(state.serverUrl, state.projectId, targetId)
      : documentsWebUrl(state.serverUrl, state.projectId)
    const label = docs.activeDocument?.title ?? 'Documents'
    return {
      state: { ...state, statusMessage: `Opening ${label}: ${url}` },
      action: { type: 'open_url', url, label },
    }
  }

  // Tree or Search list navigation
  const moveSelection = (delta: number): { state: CockpitState; action: CockpitAction } => {
    if (docs.searchResults !== null) {
      const count = docs.searchResults.length
      if (count === 0) {
        return { state, action: { type: 'none' } }
      }
      const nextIdx = Math.max(0, Math.min(count - 1, docs.selectedSearchIndex + delta))
      const nextDocs: DocsViewState = {
        ...docs,
        selectedSearchIndex: nextIdx,
        readerScrollOffset: nextIdx !== docs.selectedSearchIndex ? 0 : docs.readerScrollOffset,
      }
      const docId = docs.searchResults[nextIdx]?.id
      const nextState: CockpitState =
        docId && docId !== docs.activeDocumentId
          ? {
              ...state,
              docs: { ...nextDocs, activeDocumentId: docId, documentLoading: true },
            }
          : { ...state, docs: nextDocs }
      const loadMoreAction = resolveDocsSearchPaginationAction(nextState, delta > 0)
      if (loadMoreAction) {
        return { state: nextState, action: loadMoreAction }
      }
      if (docId && docId !== docs.activeDocumentId) {
        return {
          state: nextState,
          action: { type: 'load_document', documentId: docId, debounce: true },
        }
      }
      return { state: nextState, action: { type: 'none' } }
    }

    const nodes = buildDocsTreeNodes(docs.pages, docs.collapsedIds)
    if (nodes.length === 0) {
      return { state, action: { type: 'none' } }
    }
    const nextIdx = Math.max(0, Math.min(nodes.length - 1, docs.selectedPageIndex + delta))
    const nextDocs: DocsViewState = {
      ...docs,
      selectedPageIndex: nextIdx,
      readerScrollOffset: nextIdx !== docs.selectedPageIndex ? 0 : docs.readerScrollOffset,
    }
    const docId = nodes[nextIdx]?.page.id
    if (docId && docId !== docs.activeDocumentId) {
      return {
        state: { ...state, docs: { ...nextDocs, activeDocumentId: docId, documentLoading: true } },
        action: { type: 'load_document', documentId: docId, debounce: true },
      }
    }
    return { state: { ...state, docs: nextDocs }, action: { type: 'none' } }
  }

  if (key === 'j' || key === '\u001b[B' || key === '\u001bOB') {
    return moveSelection(1)
  }
  if (key === 'k' || key === '\u001b[A' || key === '\u001bOA') {
    return moveSelection(-1)
  }
  if (key === 'g' || key === '\u001b[H' || key === '\u001bOH' || key === '\u001b[1~') {
    return moveSelection(-10_000)
  }
  if (key === 'G' || key === '\u001b[F' || key === '\u001bOF' || key === '\u001b[4~') {
    return moveSelection(10_000)
  }

  // Collapse / expand folder in page tree (h/l or Left/Right)
  if ((key === 'h' || key === '\u001b[D' || key === '\u001bOD') && docs.searchResults === null) {
    const node = getSelectedDocNode(docs)
    if (!node) {
      return { state, action: { type: 'none' } }
    }
    if (node.hasChildren && !node.collapsed) {
      return {
        state: {
          ...state,
          docs: { ...docs, collapsedIds: [...docs.collapsedIds, node.page.id] },
        },
        action: { type: 'none' },
      }
    }
    if (node.page.parent_id) {
      const nodes = buildDocsTreeNodes(docs.pages, docs.collapsedIds)
      const parentIdx = nodes.findIndex((n) => n.page.id === node.page.parent_id)
      if (parentIdx !== -1) {
        return {
          state: { ...state, docs: { ...docs, selectedPageIndex: parentIdx } },
          action: { type: 'none' },
        }
      }
    }
    return { state, action: { type: 'none' } }
  }

  if ((key === 'l' || key === '\u001b[C' || key === '\u001bOC') && docs.searchResults === null) {
    const node = getSelectedDocNode(docs)
    if (node && node.hasChildren && node.collapsed) {
      return {
        state: {
          ...state,
          docs: {
            ...docs,
            collapsedIds: docs.collapsedIds.filter((id) => id !== node.page.id),
          },
        },
        action: { type: 'none' },
      }
    }
    return { state, action: { type: 'none' } }
  }

  // Enter: open document & switch narrow viewport into reader mode
  if (key === '\r' || key === '\n') {
    const targetId = getSelectedDocsTargetId(docs)
    if (!targetId) {
      return { state, action: { type: 'none' } }
    }
    const needsLoad = docs.activeDocument?.id !== targetId
    return {
      state: {
        ...state,
        docs: {
          ...docs,
          activeDocumentId: targetId,
          narrowMode: 'reader',
          readerScrollOffset: 0,
          ...(needsLoad ? { documentLoading: true, documentError: null } : {}),
        },
      },
      action: needsLoad ? { type: 'load_document', documentId: targetId } : { type: 'none' },
    }
  }

  return { state, action: { type: 'none' } }
}

function jumpToCalendarLink(
  state: CockpitState,
  linkIndex?: number,
): { state: CockpitState; action: CockpitAction } {
  const calendar = state.calendar
  const calendarTasks = getCalendarTasks(state)
  const selectedItem = getSelectedCalendarItem(calendar, calendarTasks)
  const links = getCalendarItemLinks(selectedItem, state.docs.pages, calendarTasks)
  if (links.length === 0) {
    return {
      state: { ...state, statusMessage: 'Selected event has no linked doc or task.' },
      action: { type: 'none' },
    }
  }
  const requestedIdx = linkIndex ?? calendar.selectedLinkIndex
  const targetIdx = Math.max(0, Math.min(links.length - 1, requestedIdx))
  const target = links[targetIdx]!
  const nextCalendar = { ...calendar, selectedLinkIndex: targetIdx }

  if (target.kind === 'document') {
    const nodes = buildDocsTreeNodes(state.docs.pages, [])
    const nodeIdx = nodes.findIndex((n) => n.page.id === target.id)
    return {
      state: {
        ...state,
        activeView: 'docs',
        calendar: nextCalendar,
        docs: {
          ...state.docs,
          collapsedIds: [],
          ...(nodeIdx !== -1 ? { selectedPageIndex: nodeIdx } : {}),
          activeDocumentId: target.id,
          narrowMode: 'reader',
          readerScrollOffset: 0,
          documentLoading: state.docs.activeDocument?.id !== target.id,
          documentError: null,
        },
        statusMessage: `Opened linked doc: ${target.title}`,
      },
      action: { type: 'load_document', documentId: target.id },
    }
  }

  // Cross-board task jump: if the linked task belongs to another board (or is not on the viewed board),
  // switch `1 Board` to that task's board, persist `last_board_id`, and select the task.
  const onCurrentBoard =
    (!target.boardId || target.boardId === state.boardId) &&
    state.snapshot.tasks.some((t) => t.id === target.id)

  if (!onCurrentBoard) {
    return {
      state: {
        ...state,
        calendar: nextCalendar,
        statusMessage: `Switching to ${target.key}…`,
      },
      action: {
        type: 'jump_calendar_task',
        taskId: target.id,
        ...(target.boardId ? { boardId: target.boardId } : {}),
        taskKey: target.key,
      },
    }
  }

  // Same-board task jump
  const targetTask = state.snapshot.tasks.find((t) => t.id === target.id)
  const nextIncludeDone =
    state.includeDoneInAll ||
    (targetTask ? isCompletedStage(state.snapshot, targetTask.status) : false)
  const orderedTasks = getAllOrderedTasks(state.snapshot, { includeCompleted: nextIncludeDone })
  const taskIdx = orderedTasks.findIndex((t) => t.id === target.id)
  return {
    state: {
      ...state,
      activeView: 'board',
      includeDoneInAll: nextIncludeDone,
      calendar: nextCalendar,
      selectedColumnIndex: 0,
      selectedTaskIndex: taskIdx !== -1 ? taskIdx : 0,
      scrollOffset: 0,
      showDetail: true,
      detailScrollOffset: 0,
      statusMessage: `Jumped to ${target.key} on Board.`,
    },
    action: { type: 'none' },
  }
}

function handleCalendarKey(
  state: CockpitState,
  key: string,
  pageSize: number,
  hitMap?: CockpitLayoutHitMap | null,
): { state: CockpitState; action: CockpitAction } {
  const calendar = state.calendar
  const calendarTasks = getCalendarTasks(state)
  const model = buildCalendarAgenda(calendar.events, calendarTasks, {
    showPast: calendar.showPast,
    ...(calendar.nowIso ? { nowIso: calendar.nowIso } : {}),
  })
  const count = model.items.length

  if (key === 'a') {
    const nextShowPast = !calendar.showPast
    return {
      state: {
        ...state,
        calendar: {
          ...calendar,
          showPast: nextShowPast,
          selectedItemIndex: 0,
          agendaScrollOffset: 0,
          detailScrollOffset: 0,
          selectedLinkIndex: 0,
        },
        statusMessage: nextShowPast
          ? 'Showing past and upcoming calendar items.'
          : 'Showing upcoming calendar items.',
      },
      action: { type: 'none' },
    }
  }

  const moveItem = (
    nextIdx: number,
    movedDown = false,
  ): { state: CockpitState; action: CockpitAction } => {
    const bounded = Math.max(0, Math.min(Math.max(0, count - 1), nextIdx))
    const nextState: CockpitState = {
      ...state,
      calendar: {
        ...calendar,
        selectedItemIndex: bounded,
        detailScrollOffset:
          bounded !== calendar.selectedItemIndex ? 0 : calendar.detailScrollOffset,
        selectedLinkIndex: bounded !== calendar.selectedItemIndex ? 0 : calendar.selectedLinkIndex,
      },
    }
    return {
      state: nextState,
      action: resolveCalendarPaginationAction(nextState, count, movedDown),
    }
  }

  if (key === 'j' || key === '\u001b[B' || key === '\u001bOB') {
    return moveItem(calendar.selectedItemIndex + 1, true)
  }
  if (key === 'k' || key === '\u001b[A' || key === '\u001bOA') {
    return moveItem(calendar.selectedItemIndex - 1, false)
  }
  if (key === 'g') {
    const selectedItem = getSelectedCalendarItem(calendar, calendarTasks)
    const links = getCalendarItemLinks(selectedItem, state.docs.pages, calendarTasks)
    const target =
      links.length > 0
        ? links[Math.max(0, Math.min(links.length - 1, calendar.selectedLinkIndex))]
        : undefined
    const isCrossBoardTask =
      target?.kind === 'task' &&
      (target.boardId
        ? target.boardId !== state.boardId
        : !state.snapshot.tasks.some((t) => t.id === target.id))
    if (isCrossBoardTask) {
      return jumpToCalendarLink(state)
    }
    return moveItem(0, false)
  }
  if (key === '\u001b[H' || key === '\u001bOH' || key === '\u001b[1~') {
    return moveItem(0, false)
  }
  if (key === 'G' || key === '\u001b[F' || key === '\u001bOF' || key === '\u001b[4~') {
    return moveItem(Math.max(0, count - 1), true)
  }

  // Detail scrolling
  const halfPage = Math.max(1, Math.floor(pageSize / 2))
  const calDetailMaxScroll = getPaneMaxScrollOffset(hitMap, 'calendar_detail')
  if (key === 'J') {
    return {
      state: {
        ...state,
        calendar: {
          ...calendar,
          detailScrollOffset: stepScrollOffset(calendar.detailScrollOffset, 1, calDetailMaxScroll),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === 'K') {
    return {
      state: {
        ...state,
        calendar: {
          ...calendar,
          detailScrollOffset: stepScrollOffset(calendar.detailScrollOffset, -1, calDetailMaxScroll),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === '\u0004') {
    return {
      state: {
        ...state,
        calendar: {
          ...calendar,
          detailScrollOffset: stepScrollOffset(
            calendar.detailScrollOffset,
            halfPage,
            calDetailMaxScroll,
          ),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === '\u0015') {
    return {
      state: {
        ...state,
        calendar: {
          ...calendar,
          detailScrollOffset: stepScrollOffset(
            calendar.detailScrollOffset,
            -halfPage,
            calDetailMaxScroll,
          ),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === '\u001b[6~') {
    return {
      state: {
        ...state,
        calendar: {
          ...calendar,
          detailScrollOffset: stepScrollOffset(
            calendar.detailScrollOffset,
            pageSize,
            calDetailMaxScroll,
          ),
        },
      },
      action: { type: 'none' },
    }
  }
  if (key === '\u001b[5~') {
    return {
      state: {
        ...state,
        calendar: {
          ...calendar,
          detailScrollOffset: stepScrollOffset(
            calendar.detailScrollOffset,
            -pageSize,
            calDetailMaxScroll,
          ),
        },
      },
      action: { type: 'none' },
    }
  }

  // Tab cycles linked items on selected event
  if (key === '\t' || key === '\u001b[Z') {
    const selectedItem = getSelectedCalendarItem(calendar, calendarTasks)
    const links = getCalendarItemLinks(selectedItem, state.docs.pages, calendarTasks)
    if (links.length > 1) {
      const delta = key === '\t' ? 1 : -1
      const nextLink = (calendar.selectedLinkIndex + delta + links.length) % links.length
      return {
        state: { ...state, calendar: { ...calendar, selectedLinkIndex: nextLink } },
        action: { type: 'none' },
      }
    }
    return { state, action: { type: 'none' } }
  }

  // Enter / l / →: cross-view jump to linked Doc (2 Docs) or Board Task (1 Board)
  if (key === '\r' || key === '\n' || key === 'l' || key === '\u001b[C' || key === '\u001bOC') {
    return jumpToCalendarLink(state)
  }

  // Open event or task deadline in Supersonic web app
  if (key === 'o') {
    const selectedItem = getSelectedCalendarItem(calendar, calendarTasks)
    if (!selectedItem) {
      const url = calendarWebUrl(state.serverUrl, state.projectId)
      return {
        state: { ...state, statusMessage: `Opening Calendar: ${url}` },
        action: { type: 'open_url', url, label: 'Calendar' },
      }
    }
    if (selectedItem.kind === 'event') {
      const url = calendarEventWebUrl(state.serverUrl, state.projectId, selectedItem.event.id)
      return {
        state: { ...state, statusMessage: `Opening ${selectedItem.event.title}: ${url}` },
        action: { type: 'open_url', url, label: selectedItem.event.title },
      }
    }
    const url = taskDeepLinkUrl(
      state.serverUrl,
      state.projectId,
      state.boardId,
      selectedItem.task.id,
    )
    return {
      state: { ...state, statusMessage: `Opening ${selectedItem.task.key}: ${url}` },
      action: { type: 'open_link', url, task: selectedItem.task },
    }
  }

  return { state, action: { type: 'none' } }
}

function switchWorkspaceView(state: CockpitState, nextView: CockpitWorkspaceView): CockpitState {
  if (state.docs.searchActive && nextView !== 'docs') {
    return {
      ...state,
      activeView: nextView,
      docs: { ...state.docs, searchActive: false },
    }
  }
  return { ...state, activeView: nextView }
}

export function handleCockpitKey(
  state: CockpitState,
  key: string,
  options: HandleCockpitKeyOptions = {},
): { state: CockpitState; action: CockpitAction } {
  const tabs = getCockpitTabs(state.snapshot, state.workers.length)
  const tabCount = Math.max(1, tabs.length)
  const maxCol = tabCount - 1
  const pageSize = Math.max(1, options.pageSize ?? 8)
  const onWorkersTab = isWorkersTabActive(state)

  if (key === '\u0003' || matchesKey(key, Key.ctrl('c'))) {
    return {
      state: {
        ...state,
        confirmStopWorker: null,
        confirmTakeoverWorker: null,
        confirmTakeoverWarning: null,
      },
      action: { type: 'quit' },
    }
  }

  // Native in-TUI Runner Setup screen captures all input when open (unless Help is open)
  if (state.runnerSetup && !state.showHelp) {
    if (
      key === 'T' &&
      !state.runnerSetup.agentPicker &&
      !state.runnerSetup.confirmMissingBinaries
    ) {
      return { state, action: { type: 'toggle_theme' } }
    }
    const res = handleRunnerSetupKey(
      state.runnerSetup,
      key,
      options.width !== undefined ? { width: options.width } : undefined,
    )
    if (res.action.type === 'save') {
      return {
        state: { ...state, runnerSetup: res.state },
        action: { type: 'runner_setup_save', startRunner: res.action.startRunner },
      }
    }
    if (res.action.type === 'cancel') {
      return {
        state: {
          ...state,
          runnerSetup: null,
          activeView: res.state.returnView,
          statusMessage: 'Runner setup cancelled.',
        },
        action: { type: 'runner_setup_cancel' },
      }
    }
    return {
      state: { ...state, runnerSetup: res.state },
      action: { type: 'none' },
    }
  }

  // Native in-TUI Board Switcher popover captures navigation input when open (unless Help is open)
  if (state.boardSwitcher && !state.showHelp) {
    return handleBoardSwitcherKey(state, key)
  }

  // Inline y/N confirmation prompt for stopping a running headless worker and taking over interactively
  if (state.confirmTakeoverWorker && !state.showHelp) {
    const targetWorker = state.confirmTakeoverWorker
    if (key === 'y' || key === 'Y') {
      return {
        state: {
          ...state,
          confirmTakeoverWorker: null,
          confirmTakeoverWarning: null,
          statusMessage: `Stopping headless run and taking over ${targetWorker.taskKey}…`,
        },
        action: { type: 'takeover_worker', worker: targetWorker, stopRunning: true },
      }
    }
    return {
      state: {
        ...state,
        confirmTakeoverWorker: null,
        confirmTakeoverWarning: null,
        statusMessage: 'Cancelled takeover.',
      },
      action: { type: 'none' },
    }
  }

  // Inline y/N confirmation prompt for stopping a selected worker
  if (state.confirmStopWorker && !state.showHelp) {
    const targetWorker = state.confirmStopWorker
    if (key === 'y' || key === 'Y') {
      return {
        state: {
          ...state,
          confirmStopWorker: null,
          statusMessage: `Stopping worker ${targetWorker.taskKey} (${targetWorker.host}:${targetWorker.target})…`,
        },
        action: { type: 'stop_worker', worker: targetWorker },
      }
    }
    return {
      state: {
        ...state,
        confirmStopWorker: null,
        statusMessage: 'Cancelled worker stop.',
      },
      action: { type: 'none' },
    }
  }

  // When Docs search input is focused, route all keys directly to Docs input handler
  if (state.activeView === 'docs' && state.docs.searchActive && !state.showHelp) {
    return handleDocsKey(state, key, pageSize, options.hitMap)
  }

  if (key === 'q') {
    return { state, action: { type: 'quit' } }
  }

  if (key === '?') {
    return {
      state: { ...state, showHelp: !state.showHelp, helpScrollOffset: 0 },
      action: { type: 'none' },
    }
  }

  if (key === '\u001b') {
    if (state.showHelp) {
      return {
        state: { ...state, showHelp: false, helpScrollOffset: 0 },
        action: { type: 'none' },
      }
    }
    if (state.activeView === 'docs') {
      return handleDocsKey(state, key, pageSize, options.hitMap)
    }
    if (onWorkersTab && state.activeWorkerLog) {
      return {
        state: { ...state, activeWorkerLog: null, statusMessage: 'Closed worker output.' },
        action: { type: 'none' },
      }
    }
    if (onWorkersTab && state.expandedActivityIndex != null) {
      return {
        state: {
          ...state,
          expandedActivityIndex: null,
          statusMessage: 'Collapsed activity entry.',
        },
        action: { type: 'none' },
      }
    }
    if (state.activeView === 'board' && state.showDetail) {
      return {
        state: { ...state, showDetail: false },
        action: { type: 'none' },
      }
    }
    return { state, action: { type: 'none' } }
  }

  if (state.showHelp) {
    const halfPage = Math.max(1, Math.floor(pageSize / 2))
    const helpMaxScroll = getPaneMaxScrollOffset(options.hitMap, 'help_content')
    if (key === 'j' || key === '\u001b[B' || key === '\u001bOB') {
      return {
        state: {
          ...state,
          helpScrollOffset: stepScrollOffset(state.helpScrollOffset, 1, helpMaxScroll),
        },
        action: { type: 'none' },
      }
    }
    if (key === 'k' || key === '\u001b[A' || key === '\u001bOA') {
      return {
        state: {
          ...state,
          helpScrollOffset: stepScrollOffset(state.helpScrollOffset, -1, helpMaxScroll),
        },
        action: { type: 'none' },
      }
    }
    if (key === '\u001b[6~') {
      return {
        state: {
          ...state,
          helpScrollOffset: stepScrollOffset(state.helpScrollOffset, pageSize, helpMaxScroll),
        },
        action: { type: 'none' },
      }
    }
    if (key === '\u001b[5~') {
      return {
        state: {
          ...state,
          helpScrollOffset: stepScrollOffset(state.helpScrollOffset, -pageSize, helpMaxScroll),
        },
        action: { type: 'none' },
      }
    }
    if (key === '\u0004') {
      return {
        state: {
          ...state,
          helpScrollOffset: stepScrollOffset(state.helpScrollOffset, halfPage, helpMaxScroll),
        },
        action: { type: 'none' },
      }
    }
    if (key === '\u0015') {
      return {
        state: {
          ...state,
          helpScrollOffset: stepScrollOffset(state.helpScrollOffset, -halfPage, helpMaxScroll),
        },
        action: { type: 'none' },
      }
    }
    if (key === 'g' || key === '\u001b[H' || key === '\u001bOH' || key === '\u001b[1~') {
      return {
        state: { ...state, helpScrollOffset: 0 },
        action: { type: 'none' },
      }
    }
    if (key === 'G' || key === '\u001b[F' || key === '\u001bOF' || key === '\u001b[4~') {
      return {
        state: {
          ...state,
          helpScrollOffset:
            helpMaxScroll !== undefined ? Math.max(0, helpMaxScroll) : HELP_ENTRIES.length + 2,
        },
        action: { type: 'none' },
      }
    }
    return { state, action: { type: 'none' } }
  }

  // Primary two-level workspace switcher: 1 Board · 2 Docs · 3 Calendar · 4 Workers
  if (key === '1' || key === '2' || key === '3' || key === '4') {
    const viewMap: Record<string, CockpitWorkspaceView> = {
      '1': 'board',
      '2': 'docs',
      '3': 'calendar',
      '4': 'workers',
    }
    const nextView = viewMap[key]!
    return {
      state: switchWorkspaceView(state, nextView),
      action: { type: 'switch_view', view: nextView },
    }
  }

  // Global: Quick toggle Workers workspace ('w')
  if (key === 'w') {
    const nextView: CockpitWorkspaceView = state.activeView === 'workers' ? 'board' : 'workers'
    return {
      state: switchWorkspaceView(state, nextView),
      action: { type: 'switch_view', view: nextView },
    }
  }

  // Global: Open first human-gated task in browser ('O') regardless of current selection
  if (key === 'O') {
    const firstGated = getHumanGatedTasks(state)[0]
    if (!firstGated) {
      return {
        state: { ...state, statusMessage: 'No human-gated tasks require attention.' },
        action: { type: 'none' },
      }
    }
    return {
      state: {
        ...state,
        statusMessage: `Opening human gate ${firstGated.task.key}: ${firstGated.deepLink}`,
      },
      action: { type: 'open_link', url: firstGated.deepLink, task: firstGated.task },
    }
  }

  // Global: Refresh active view immediately
  if (key === 'r') {
    const label =
      state.activeView === 'docs'
        ? 'Refreshing documents…'
        : state.activeView === 'calendar'
          ? 'Refreshing calendar…'
          : 'Refreshing board…'
    return {
      state: { ...state, statusMessage: label },
      action: { type: 'refresh' },
    }
  }

  // Global: Toggle light/dark theme (`T` anywhere, or `t` outside Docs view where `t` toggles sidebar)
  if (key === 'T' || (key === 't' && state.activeView !== 'docs')) {
    return {
      state,
      action: { type: 'toggle_theme' },
    }
  }

  // Global: Configure runner roles in-place
  if (key === 'C') {
    return {
      state: { ...state, statusMessage: 'Opening runner role setup…' },
      action: { type: 'configure_runner' },
    }
  }

  // Global: Toggle autonomous queue runner (launches setup wizard in-place if unconfigured)
  if (key === 'R') {
    if (state.runnerEnabled) {
      return {
        state: {
          ...state,
          runnerEnabled: false,
          statusMessage: 'Stopping autonomous queue runner…',
        },
        action: { type: 'toggle_runner', enabled: false },
      }
    }
    if (!state.runnerConfigured) {
      return {
        state: {
          ...state,
          runnerEnabled: false,
          statusMessage: 'Opening runner role setup…',
        },
        action: { type: 'toggle_runner', enabled: true },
      }
    }
    return {
      state: {
        ...state,
        runnerEnabled: true,
        statusMessage: 'Starting autonomous queue runner…',
      },
      action: { type: 'toggle_runner', enabled: true },
    }
  }

  // Delegate to Docs or Calendar views
  if (state.activeView === 'docs') {
    return handleDocsKey(state, key, pageSize, options.hitMap)
  }

  if (state.activeView === 'calendar') {
    return handleCalendarKey(state, key, pageSize, options.hitMap)
  }

  // Board-only stage sub-bar navigation: left / right / Tab / Shift+Tab / 'a' (All)
  if (state.activeView === 'board') {
    if (key === 'h' || key === '\u001b[D' || key === '\u001bOD') {
      const nextCol = Math.max(0, state.selectedColumnIndex - 1)
      const nextState = switchTab(state, nextCol)
      return { state: nextState, action: resolveSwitchTabAction(nextState) }
    }

    if (key === 'l' || key === '\u001b[C' || key === '\u001bOC') {
      const nextCol = Math.min(maxCol, state.selectedColumnIndex + 1)
      const nextState = switchTab(state, nextCol)
      return { state: nextState, action: resolveSwitchTabAction(nextState) }
    }

    if (key === '\t') {
      const nextCol = (state.selectedColumnIndex + 1) % tabCount
      const nextState = switchTab(state, nextCol)
      return { state: nextState, action: resolveSwitchTabAction(nextState) }
    }

    if (key === '\u001b[Z') {
      const nextCol = (state.selectedColumnIndex - 1 + tabCount) % tabCount
      const nextState = switchTab(state, nextCol)
      return { state: nextState, action: resolveSwitchTabAction(nextState) }
    }

    if (key === 'a') {
      const allIdx = 0
      if (state.selectedColumnIndex === allIdx && state.snapshot.board.stage_order.length > 0) {
        const targetStage = Math.max(
          1,
          Math.min(state.snapshot.board.stage_order.length, state.lastStageColumnIndex),
        )
        const stageName = state.snapshot.board.stage_order[targetStage - 1] ?? 'stage'
        const nextState = {
          ...switchTab(state, targetStage),
          statusMessage: `Switched to ${stageName} stage (press a for All, w for Workers).`,
        }
        return { state: nextState, action: resolveSwitchTabAction(nextState) }
      }
      const nextState = {
        ...switchTab(state, allIdx),
        statusMessage: 'Showing All stages (press d for done, w for Workers).',
      }
      return { state: nextState, action: resolveSwitchTabAction(nextState) }
    }

    if (key === 'd' && state.selectedColumnIndex === 0) {
      return toggleIncludeDoneInAll(state)
    }

    if (key === 'b') {
      return openBoardSwitcher(state)
    }
  }

  // Workers tab controls
  if (onWorkersTab) {
    const halfPage = Math.max(1, Math.floor(pageSize / 2))
    const isNarrowWorkerOutput =
      Boolean(state.activeWorkerLog) && options.width !== undefined && options.width < 80
    const filteredFleet = getFilteredWorkersViewData(state)
    const filteredWorkers = filteredFleet.workers
    const filteredPaused = filteredFleet.pausedRoles
    const filteredRecentWorkers = filteredFleet.recentEntries.map((entry) => entry.worker)
    const filteredActivity = filteredFleet.runnerActivity

    // Lightweight board filter toggle (`All` vs individual board) inside 4 Workers
    if (key === 'b' && !state.activeWorkerLog) {
      if (!filteredFleet.isMultiBoard) {
        return {
          state: { ...state, statusMessage: 'Workers filter applies when >1 board is watched.' },
          action: { type: 'none' },
        }
      }
      const cycleIds: Array<string | null> = [null, ...filteredFleet.filterBoards.map((b) => b.id)]
      const curIdx = cycleIds.indexOf(filteredFleet.activeFilterId)
      const nextFilterId = cycleIds[(curIdx + 1) % cycleIds.length] ?? null
      const nextBoard = nextFilterId
        ? filteredFleet.filterBoards.find((b) => b.id === nextFilterId)
        : null
      return {
        state: {
          ...state,
          workersBoardFilter: nextFilterId,
          selectedWorkerIndex: 0,
          activityLogScroll: 0,
          expandedActivityIndex: null,
          statusMessage: nextBoard
            ? `Workers filter: ${nextBoard.key} (${nextBoard.name}) · press b for next`
            : 'Workers filter: All boards',
        },
        action: { type: 'none' },
      }
    }

    if (key === 'j' || key === '\u001b[B' || key === '\u001bOB') {
      if (isNarrowWorkerOutput) {
        return {
          state: clampActivityScroll(state, -1),
          action: { type: 'none' },
        }
      }
      return {
        state: clampWorkerSelection(state, state.selectedWorkerIndex + 1),
        action: { type: 'none' },
      }
    }

    if (key === 'k' || key === '\u001b[A' || key === '\u001bOA') {
      if (isNarrowWorkerOutput) {
        return {
          state: clampActivityScroll(state, 1),
          action: { type: 'none' },
        }
      }
      return {
        state: clampWorkerSelection(state, state.selectedWorkerIndex - 1),
        action: { type: 'none' },
      }
    }

    if (key === 'g' || key === '\u001b[H' || key === '\u001bOH' || key === '\u001b[1~') {
      if (isNarrowWorkerOutput && state.activeWorkerLog) {
        const maxScroll = Math.max(0, state.activeWorkerLog.lines.length - 1)
        return {
          state: {
            ...state,
            activeWorkerLog: {
              ...state.activeWorkerLog,
              scroll: maxScroll,
              followBottom: maxScroll === 0,
            },
          },
          action: { type: 'none' },
        }
      }
      return {
        state: clampWorkerSelection(state, 0),
        action: { type: 'none' },
      }
    }

    if (key === 'G' || key === '\u001b[F' || key === '\u001bOF' || key === '\u001b[4~') {
      if (state.activeWorkerLog) {
        return {
          state: {
            ...state,
            activeWorkerLog: {
              ...state.activeWorkerLog,
              scroll: 0,
              followBottom: true,
            },
            statusMessage: `Following live output (${state.activeWorkerLog.taskKey}).`,
          },
          action: { type: 'none' },
        }
      }
      const total = filteredWorkers.length + filteredPaused.length + filteredRecentWorkers.length
      return {
        state: {
          ...clampWorkerSelection(state, Math.max(0, total - 1)),
          activityLogScroll: 0,
        },
        action: { type: 'none' },
      }
    }

    if (key === 'e' && !state.activeWorkerLog) {
      const total = filteredActivity.length
      if (total === 0) {
        return {
          state: { ...state, statusMessage: 'No activity log entries to expand.' },
          action: { type: 'none' },
        }
      }
      if (state.expandedActivityIndex != null) {
        return {
          state: {
            ...state,
            expandedActivityIndex: null,
            statusMessage: 'Collapsed activity entry.',
          },
          action: { type: 'none' },
        }
      }
      const targetIdx = Math.max(0, Math.min(total - 1, total - 1 - state.activityLogScroll))
      return {
        state: {
          ...state,
          expandedActivityIndex: targetIdx,
          statusMessage: 'Expanded activity entry (J/K prev/next · e/Esc collapse).',
        },
        action: { type: 'none' },
      }
    }

    if (key === 'J') {
      if (!state.activeWorkerLog && state.expandedActivityIndex != null) {
        const total = filteredActivity.length
        const nextIdx = Math.min(Math.max(0, total - 1), state.expandedActivityIndex + 1)
        return {
          state: { ...state, expandedActivityIndex: nextIdx },
          action: { type: 'none' },
        }
      }
      return {
        state: clampActivityScroll(state, -1),
        action: { type: 'none' },
      }
    }

    if (key === 'K') {
      if (!state.activeWorkerLog && state.expandedActivityIndex != null) {
        const nextIdx = Math.max(0, state.expandedActivityIndex - 1)
        return {
          state: { ...state, expandedActivityIndex: nextIdx },
          action: { type: 'none' },
        }
      }
      return {
        state: clampActivityScroll(state, 1),
        action: { type: 'none' },
      }
    }

    if (key === '\u0004') {
      return {
        state: clampActivityScroll(state, -halfPage),
        action: { type: 'none' },
      }
    }

    if (key === '\u0015') {
      return {
        state: clampActivityScroll(state, halfPage),
        action: { type: 'none' },
      }
    }

    if (key === '\u001b[5~' || key === '[') {
      if (!state.activeWorkerLog && state.expandedActivityIndex != null) {
        const nextIdx = Math.max(0, state.expandedActivityIndex - 1)
        return {
          state: { ...state, expandedActivityIndex: nextIdx },
          action: { type: 'none' },
        }
      }
      return {
        state: clampActivityScroll(state, halfPage),
        action: { type: 'none' },
      }
    }

    if (key === '\u001b[6~' || key === ']') {
      if (!state.activeWorkerLog && state.expandedActivityIndex != null) {
        const total = filteredActivity.length
        const nextIdx = Math.min(Math.max(0, total - 1), state.expandedActivityIndex + 1)
        return {
          state: { ...state, expandedActivityIndex: nextIdx },
          action: { type: 'none' },
        }
      }
      return {
        state: clampActivityScroll(state, -halfPage),
        action: { type: 'none' },
      }
    }

    const pausedRoleToWorkerItem = (paused: CockpitPausedRoleItem): CockpitWorkerItem => {
      const roleAgent =
        state.roleSlots.find(
          (slot) =>
            slot.role === paused.role &&
            (!paused.boardId || !slot.boardId || slot.boardId === paused.boardId),
        )?.agent ?? 'claude-code'
      return {
        taskId: paused.taskId,
        taskKey: paused.taskKey,
        ...(paused.boardId ? { boardId: paused.boardId } : {}),
        ...(paused.boardKey ? { boardKey: paused.boardKey } : {}),
        role: paused.role,
        agent: roleAgent,
        runId: paused.runId,
        ...(paused.sessionId ? { sessionId: paused.sessionId } : {}),
        worktreePath: paused.worktreePath,
        ...(paused.inPlace !== undefined ? { inPlace: paused.inPlace } : {}),
        state: paused.reason === 'blocked' ? 'blocked' : 'error',
        host: 'headless',
        target: paused.target?.target ?? paused.worktreePath,
        ...(paused.target?.logPath ? { logPath: paused.target.logPath } : {}),
        ...(paused.target?.pid !== undefined ? { pid: paused.target.pid } : {}),
        ...(paused.exitCode !== undefined ? { exitCode: paused.exitCode } : {}),
        attentionReason: paused.reason,
        startedAt: paused.startedAt ?? Date.now(),
      }
    }

    if (key === '\r' || key === '\n') {
      const idx = Math.max(0, state.selectedWorkerIndex)
      if (idx < filteredWorkers.length) {
        const worker = filteredWorkers[idx]!
        if (worker.state !== 'working') {
          return {
            state: {
              ...state,
              statusMessage: `Taking over ${worker.taskKey} (${worker.agent}) in ${formatShortWorktreePath(worker.worktreePath)}…`,
            },
            action: { type: 'takeover_worker', worker, stopRunning: false },
          }
        }
        return {
          state: {
            ...state,
            statusMessage: `Viewing output for ${worker.taskKey} (${worker.host}:${worker.target})…`,
          },
          action: { type: 'focus_worker', worker },
        }
      }
      const pausedIdx = idx - filteredWorkers.length
      if (pausedIdx >= 0 && pausedIdx < filteredPaused.length) {
        const paused = filteredPaused[pausedIdx]!
        const worker = pausedRoleToWorkerItem(paused)
        return {
          state: {
            ...state,
            statusMessage: `Taking over ${worker.taskKey} (${worker.agent}) in ${formatShortWorktreePath(worker.worktreePath)}…`,
          },
          action: { type: 'takeover_worker', worker, stopRunning: false },
        }
      }
      const recentIdx = idx - filteredWorkers.length - filteredPaused.length
      const recentWorker = filteredRecentWorkers[recentIdx]
      if (recentWorker) {
        return {
          state: {
            ...state,
            statusMessage: `Viewing log for ${recentWorker.taskKey} (${recentWorker.host}:${recentWorker.target})…`,
          },
          action: { type: 'focus_worker', worker: recentWorker },
        }
      }
      return {
        state: { ...state, statusMessage: 'No active worker selected.' },
        action: { type: 'none' },
      }
    }

    if (key === 'f' || key === 'l') {
      const idx = Math.max(0, state.selectedWorkerIndex)
      if (idx < filteredWorkers.length) {
        const worker = filteredWorkers[idx]!
        return {
          state: {
            ...state,
            statusMessage: `Viewing output for ${worker.taskKey} (${worker.host}:${worker.target})…`,
          },
          action: { type: 'focus_worker', worker },
        }
      }
      const pausedIdx = idx - filteredWorkers.length
      if (pausedIdx >= 0 && pausedIdx < filteredPaused.length) {
        const paused = filteredPaused[pausedIdx]!
        if (paused.target?.logPath) {
          const worker = pausedRoleToWorkerItem(paused)
          return {
            state: {
              ...state,
              statusMessage: `Viewing output for ${worker.taskKey} (${worker.host}:${worker.target})…`,
            },
            action: { type: 'focus_worker', worker },
          }
        }
        if (key === 'f') {
          const roleLabel =
            filteredFleet.isMultiBoard && paused.boardKey
              ? `${paused.boardKey} · ${paused.role}`
              : paused.role
          return {
            state: { ...state, statusMessage: `Resuming role "${roleLabel}"…` },
            action: {
              type: 'resume_role',
              role: paused.role,
              ...(paused.boardId ? { boardId: paused.boardId } : {}),
              ...(paused.boardKey ? { boardKey: paused.boardKey } : {}),
            },
          }
        }
        return {
          state: { ...state, statusMessage: `No log available for paused role "${paused.role}".` },
          action: { type: 'none' },
        }
      }
      const recentIdx = idx - filteredWorkers.length - filteredPaused.length
      const recentWorker = filteredRecentWorkers[recentIdx]
      if (recentWorker) {
        return {
          state: {
            ...state,
            statusMessage: `Viewing log for ${recentWorker.taskKey} (${recentWorker.host}:${recentWorker.target})…`,
          },
          action: { type: 'focus_worker', worker: recentWorker },
        }
      }
      return {
        state: { ...state, statusMessage: 'No active worker selected.' },
        action: { type: 'none' },
      }
    }

    if (key === 'a') {
      const idx = Math.max(0, state.selectedWorkerIndex)
      if (idx < filteredWorkers.length) {
        const worker = filteredWorkers[idx]!
        if (worker.state === 'working') {
          const shortWorktree = formatShortWorktreePath(worker.worktreePath)
          const supersededBy =
            worker.inPlace === true && !worker.sessionId
              ? [...state.workers, ...(state.recentWorkers ?? [])]
                  .filter(
                    (candidate) =>
                      candidate.runId !== worker.runId &&
                      candidate.agent === worker.agent &&
                      candidate.worktreePath === worker.worktreePath &&
                      (candidate.startedAt > worker.startedAt ||
                        (candidate.startedAt === worker.startedAt &&
                          (candidate.endedAt ?? candidate.startedAt) ===
                            (worker.endedAt ?? worker.startedAt) &&
                          candidate.runId.localeCompare(worker.runId) > 0)),
                  )
                  .toSorted((a, b) => {
                    const aActivity = a.endedAt ?? a.startedAt
                    const bActivity = b.endedAt ?? b.startedAt
                    if (bActivity !== aActivity) {
                      return bActivity - aActivity
                    }
                    if (b.startedAt !== a.startedAt) {
                      return b.startedAt - a.startedAt
                    }
                    return b.runId.localeCompare(a.runId)
                  })[0]
              : undefined
          const takeoverWarning = supersededBy
            ? `Superseded in-place by ${supersededBy.taskKey} — safe fallback will launch`
            : null
          return {
            state: {
              ...state,
              confirmTakeoverWorker: worker,
              confirmTakeoverWarning: takeoverWarning,
              statusMessage: takeoverWarning
                ? `Stop ${worker.taskKey} & take over? (${takeoverWarning}) [y/N]`
                : `Stop headless run and take over interactively in ${shortWorktree}? [y/N]`,
            },
            action: { type: 'none' },
          }
        }
        return {
          state: {
            ...state,
            statusMessage: `Taking over ${worker.taskKey} (${worker.agent}) in ${formatShortWorktreePath(worker.worktreePath)}…`,
          },
          action: { type: 'takeover_worker', worker, stopRunning: false },
        }
      }
      const pausedIdx = idx - filteredWorkers.length
      if (pausedIdx >= 0 && pausedIdx < filteredPaused.length) {
        const paused = filteredPaused[pausedIdx]!
        const worker = pausedRoleToWorkerItem(paused)
        return {
          state: {
            ...state,
            statusMessage: `Taking over ${worker.taskKey} (${worker.agent}) in ${formatShortWorktreePath(worker.worktreePath)}…`,
          },
          action: { type: 'takeover_worker', worker, stopRunning: false },
        }
      }
      const recentIdx = idx - filteredWorkers.length - filteredPaused.length
      const recentWorker = filteredRecentWorkers[recentIdx]
      if (recentWorker) {
        return {
          state: {
            ...state,
            statusMessage: `Taking over ${recentWorker.taskKey} (${recentWorker.agent}) in ${formatShortWorktreePath(recentWorker.worktreePath)}…`,
          },
          action: { type: 'takeover_worker', worker: recentWorker, stopRunning: false },
        }
      }
      return {
        state: { ...state, statusMessage: 'No worker selected.' },
        action: { type: 'none' },
      }
    }

    if (key === 's' || key === 'X') {
      const idx = Math.max(0, state.selectedWorkerIndex)
      const worker = idx < filteredWorkers.length ? filteredWorkers[idx] : undefined
      if (!worker) {
        const recentIdx = idx - filteredWorkers.length - filteredPaused.length
        if (recentIdx >= 0 && recentIdx < filteredRecentWorkers.length) {
          return {
            state: { ...state, statusMessage: 'Worker has already finished.' },
            action: { type: 'none' },
          }
        }
        return {
          state: { ...state, statusMessage: 'No active worker selected.' },
          action: { type: 'none' },
        }
      }
      return {
        state: {
          ...state,
          confirmStopWorker: worker,
          statusMessage: `Stop worker ${worker.taskKey} (${worker.host}:${worker.target})? [y/N]`,
        },
        action: { type: 'none' },
      }
    }

    if (key === 'u') {
      const pausedIdx = state.selectedWorkerIndex - filteredWorkers.length
      const targetPaused =
        (pausedIdx >= 0 ? filteredPaused[pausedIdx] : undefined) ?? filteredPaused[0]
      if (!targetPaused) {
        return {
          state: { ...state, statusMessage: 'No paused roles to resume.' },
          action: { type: 'none' },
        }
      }
      const roleLabel =
        filteredFleet.isMultiBoard && targetPaused.boardKey
          ? `${targetPaused.boardKey} · ${targetPaused.role}`
          : targetPaused.role
      return {
        state: { ...state, statusMessage: `Resuming role "${roleLabel}"…` },
        action: {
          type: 'resume_role',
          role: targetPaused.role,
          ...(targetPaused.boardId ? { boardId: targetPaused.boardId } : {}),
          ...(targetPaused.boardKey ? { boardKey: targetPaused.boardKey } : {}),
        },
      }
    }

    return { state, action: { type: 'none' } }
  }

  // Task list navigation
  if (key === 'j' || key === '\u001b[B' || key === '\u001bOB') {
    const nextState = clampTaskNavigation(state, state.selectedTaskIndex + 1)
    return {
      state: nextState,
      action: resolveBoardListPaginationAction(nextState, true),
    }
  }

  if (key === 'k' || key === '\u001b[A' || key === '\u001bOA') {
    const nextState = clampTaskNavigation(state, state.selectedTaskIndex - 1)
    return {
      state: nextState,
      action: resolveBoardListPaginationAction(nextState, false),
    }
  }

  if (key === 'g' || key === '\u001b[H' || key === '\u001bOH' || key === '\u001b[1~') {
    const nextState = clampTaskNavigation(state, 0)
    return {
      state: nextState,
      action: resolveBoardListPaginationAction(nextState, false),
    }
  }

  if (key === 'G' || key === '\u001b[F' || key === '\u001bOF' || key === '\u001b[4~') {
    const count = getVisibleTasks(state).length
    const nextState = clampTaskNavigation(state, Math.max(0, count - 1))
    return {
      state: nextState,
      action: resolveBoardListPaginationAction(nextState, true),
    }
  }

  // Detail pane scrolling (non-colliding with task list j/k/arrows)
  if (state.showDetail) {
    const detailHalfPage = Math.max(1, Math.floor(pageSize / 2))
    const detailMaxScroll = getPaneMaxScrollOffset(options.hitMap, 'board_detail')
    if (key === 'J') {
      const nextState: CockpitState = {
        ...state,
        detailScrollOffset: stepScrollOffset(state.detailScrollOffset, 1, detailMaxScroll),
      }
      return {
        state: nextState,
        action: resolveDetailScrollPaginationAction(nextState, detailMaxScroll, true),
      }
    }
    if (key === 'K') {
      return {
        state: {
          ...state,
          detailScrollOffset: stepScrollOffset(state.detailScrollOffset, -1, detailMaxScroll),
        },
        action: { type: 'none' },
      }
    }
    if (key === '\u0004') {
      const nextState: CockpitState = {
        ...state,
        detailScrollOffset: stepScrollOffset(
          state.detailScrollOffset,
          detailHalfPage,
          detailMaxScroll,
        ),
      }
      return {
        state: nextState,
        action: resolveDetailScrollPaginationAction(nextState, detailMaxScroll, true),
      }
    }
    if (key === '\u0015') {
      return {
        state: {
          ...state,
          detailScrollOffset: stepScrollOffset(
            state.detailScrollOffset,
            -detailHalfPage,
            detailMaxScroll,
          ),
        },
        action: { type: 'none' },
      }
    }
    if (key === '\u001b[6~') {
      const nextState: CockpitState = {
        ...state,
        detailScrollOffset: stepScrollOffset(state.detailScrollOffset, pageSize, detailMaxScroll),
      }
      return {
        state: nextState,
        action: resolveDetailScrollPaginationAction(nextState, detailMaxScroll, true),
      }
    }
    if (key === '\u001b[5~') {
      return {
        state: {
          ...state,
          detailScrollOffset: stepScrollOffset(
            state.detailScrollOffset,
            -pageSize,
            detailMaxScroll,
          ),
        },
        action: { type: 'none' },
      }
    }
  }

  if (key === '\u001b[5~') {
    const nextState = clampTaskNavigation(state, state.selectedTaskIndex - pageSize)
    return {
      state: nextState,
      action: resolveBoardListPaginationAction(nextState, false),
    }
  }

  if (key === '\u001b[6~') {
    const nextState = clampTaskNavigation(state, state.selectedTaskIndex + pageSize)
    return {
      state: nextState,
      action: resolveBoardListPaginationAction(nextState, true),
    }
  }

  // Detail pane toggle
  if (key === '\r' || key === '\n' || key === ' ') {
    const nextShowDetail = !state.showDetail
    const nextState: CockpitState = { ...state, showDetail: nextShowDetail, detailScrollOffset: 0 }
    if (nextShowDetail) {
      const selected = getSelectedTask(nextState)
      if (selected) {
        const history = nextState.taskHistory?.[selected.id]
        if (!history || (!history.loaded && !history.loading)) {
          return {
            state: nextState,
            action: { type: 'load_task_history', taskId: selected.id },
          }
        }
      }
    }
    return {
      state: nextState,
      action: { type: 'none' },
    }
  }

  // Open task deep-link in browser (or OSC 8 over SSH)
  if (key === 'o') {
    const selected = getSelectedTask(state) ?? getHumanGatedTasks(state)[0]?.task
    if (!selected) {
      return {
        state: { ...state, statusMessage: 'No task selected to open.' },
        action: { type: 'none' },
      }
    }
    const url = taskDeepLinkUrl(state.serverUrl, state.projectId, state.boardId, selected.id)
    return {
      state: { ...state, statusMessage: `Opening ${selected.key}: ${url}` },
      action: { type: 'open_link', url, task: selected },
    }
  }

  // Launch task in isolated worktree
  if (key === 'x') {
    const selected = getSelectedTask(state)
    if (!selected) {
      return {
        state: { ...state, statusMessage: 'No task selected to launch.' },
        action: { type: 'none' },
      }
    }
    if (isHumanGatedTask(selected, state.snapshot)) {
      const url = taskDeepLinkUrl(state.serverUrl, state.projectId, state.boardId, selected.id)
      return {
        state: {
          ...state,
          statusMessage: `${selected.key} is human-gated. Open in web app: ${url}`,
        },
        action: { type: 'open_link', url, task: selected },
      }
    }
    const stageKind = state.snapshot.board.statuses[selected.status]?.kind
    if (stageKind === 'completed') {
      return {
        state: {
          ...state,
          statusMessage: `${selected.key} is already completed (${selected.status}).`,
        },
        action: { type: 'none' },
      }
    }
    if (state.workers.some((w) => w.taskId === selected.id && w.state === 'working')) {
      return {
        state: {
          ...state,
          statusMessage: `${selected.key} already has an active worker — press 4 or w to inspect.`,
        },
        action: { type: 'none' },
      }
    }
    if (selected.leased === true) {
      const runHint = selected.lease_run ? ` (run ${selected.lease_run.slice(0, 8)})` : ''
      return {
        state: {
          ...state,
          statusMessage: `${selected.key} is already leased${runHint} — wait for handoff or expiry.`,
        },
        action: { type: 'none' },
      }
    }
    if (selected.blockers.length > 0) {
      return {
        state: {
          ...state,
          statusMessage: `${selected.key} is blocked by ${selected.blockers.join(', ')} — finish prerequisites first.`,
        },
        action: { type: 'none' },
      }
    }
    return {
      state: { ...state, statusMessage: `Launching ${selected.key}…` },
      action: { type: 'launch', task: selected },
    }
  }

  return { state, action: { type: 'none' } }
}

export interface CockpitRenderOptions {
  width?: number
  height?: number
  color?: boolean | ColorDepth
  theme?: TuiTheme
  hyperlink?: boolean
  interactive?: boolean
  focused?: boolean
  nowMs?: number
}

export interface CockpitOsc7501Status {
  state: Osc7501State
  meta?: Osc7501Metadata
}

export function deriveCockpitOsc7501State(state: CockpitState): CockpitOsc7501Status {
  if (state.connectionMode === 'revoked') {
    return { state: 'error', meta: { reason: 'access_revoked' } }
  }

  const crashedRole = state.pausedRoles.find((p) => p.reason !== 'blocked')
  if (crashedRole) {
    return {
      state: 'error',
      meta: {
        taskKey: crashedRole.taskKey,
        role: crashedRole.role,
        runId: crashedRole.runId,
        reason: crashedRole.reason,
      },
    }
  }

  const humanGated = getHumanGatedTasks(state)
  const firstGated = humanGated[0]
  if (firstGated) {
    return {
      state: 'blocked',
      meta: {
        taskKey: firstGated.task.key,
        reason: 'human_gated',
      },
    }
  }

  const blockedRole = state.pausedRoles.find((p) => p.reason === 'blocked')
  if (blockedRole) {
    return {
      state: 'blocked',
      meta: {
        taskKey: blockedRole.taskKey,
        role: blockedRole.role,
        runId: blockedRole.runId,
        reason: blockedRole.reason,
      },
    }
  }

  const attentionWorker = state.workers.find(
    (worker) => worker.state === 'blocked' || worker.state === 'error',
  )
  if (attentionWorker) {
    return {
      state: attentionWorker.state,
      meta: {
        taskKey: attentionWorker.taskKey,
        ...(attentionWorker.role ? { role: attentionWorker.role } : {}),
        ...(attentionWorker.runId ? { runId: attentionWorker.runId } : {}),
        reason: attentionWorker.attentionReason ?? 'needs_attention',
      },
    }
  }

  const activeWorker = state.workers.find((worker) => worker.state === 'working')
  if (activeWorker) {
    return {
      state: 'working',
      meta: {
        taskKey: activeWorker.taskKey,
        ...(activeWorker.role ? { role: activeWorker.role } : {}),
        ...(activeWorker.runId ? { runId: activeWorker.runId } : {}),
      },
    }
  }

  const workingTask = state.snapshot.tasks.find((task) => {
    const stageMeta = state.snapshot.board.statuses[task.status]
    return task.leased === true || stageMeta?.kind === 'working'
  })
  if (workingTask) {
    return {
      state: 'working',
      meta: {
        taskKey: workingTask.key,
        ...(workingTask.role ? { role: workingTask.role } : {}),
      },
    }
  }

  return { state: 'idle' }
}

type AnsiPalette = TuiPalette

function truncateTitle(input: string, maxWidth: number): string {
  const clean = sanitizeSingleLine(input)
  if (maxWidth <= 0) {
    return ''
  }
  if (visibleLength(clean) <= maxWidth) {
    return clean
  }
  if (maxWidth <= 6) {
    return truncateText(clean, maxWidth)
  }

  const budget = maxWidth - 1
  const hardCut = truncateText(clean, maxWidth)
  const hardBody = hardCut.endsWith('…') ? hardCut.slice(0, -1) : hardCut
  const lastSpace = hardBody.lastIndexOf(' ')
  if (lastSpace >= Math.floor(budget * 0.6)) {
    const snapped = hardBody.slice(0, lastSpace).replace(/[\s,.:;\-—]+$/, '')
    if (snapped.length > 0 && visibleLength(snapped) + 1 <= maxWidth) {
      return `${snapped}…`
    }
  }
  return hardCut
}

function renderRule(width: number, palette: AnsiPalette, title?: string, meta?: string): string {
  if (!title) {
    return palette.border('─'.repeat(Math.max(1, width)))
  }
  const hasMeta = Boolean(meta && meta.length > 0)
  const metaSuffix = hasMeta ? ` · ${meta}` : ''
  const maxTitleBlock = Math.max(1, width - 5)
  const combinedPlain = `${title}${metaSuffix}`

  let labelStyled: string
  let labelWidth: number
  if (visibleLength(combinedPlain) <= maxTitleBlock) {
    labelStyled = hasMeta
      ? `${palette.boldPaper(title)}${palette.slate(` · ${meta}`)}`
      : palette.boldPaper(title)
    labelWidth = visibleLength(combinedPlain)
  } else {
    const clipped = truncateText(combinedPlain, maxTitleBlock)
    labelStyled = palette.boldPaper(clipped)
    labelWidth = visibleLength(clipped)
  }

  const remaining = Math.max(0, width - labelWidth - 4)
  return `${palette.border('──')} ${labelStyled} ${palette.border('─'.repeat(remaining))}`
}

interface PaneHeaderRightAction {
  plain: string
  styled: string
  compactPlain: string
  compactStyled: string
}

function renderPaneHeaderRule(params: {
  width: number
  palette: AnsiPalette
  title: string
  meta?: string
  rightAction?: PaneHeaderRightAction
  y?: number
}): { line: string; actionRect?: CockpitRect } {
  const { width, palette, title, meta, rightAction, y } = params
  if (!rightAction) {
    return { line: renderRule(width, palette, title, meta) }
  }

  const hasMeta = Boolean(meta && meta.length > 0)
  const metaSuffix = hasMeta ? ` · ${meta}` : ''
  const combinedPlain = `${title}${metaSuffix}`

  // Try full right action first, then compact right action; always reserve at least 1 border dash between left and right
  const candidates: Array<{ plain: string; styled: string }> = [
    { plain: rightAction.plain, styled: rightAction.styled },
    { plain: rightAction.compactPlain, styled: rightAction.compactStyled },
  ]

  for (const cand of candidates) {
    const actionWidth = visibleLength(cand.plain)
    // Layout: "── " (3) + left + " " (1) + "─" (>=1) + " " (1) + action + " ─" (2) => overhead 8 + actionWidth
    const maxLeft = width - actionWidth - 8
    if (maxLeft < 3) {
      continue
    }

    let leftStyled: string
    let leftWidth: number
    if (visibleLength(combinedPlain) <= maxLeft) {
      leftStyled = hasMeta
        ? `${palette.boldPaper(title)}${palette.slate(` · ${meta}`)}`
        : palette.boldPaper(title)
      leftWidth = visibleLength(combinedPlain)
    } else if (visibleLength(title) <= maxLeft) {
      leftStyled = palette.boldPaper(title)
      leftWidth = visibleLength(title)
    } else {
      const clipped = truncateText(title, maxLeft)
      leftStyled = palette.boldPaper(clipped)
      leftWidth = visibleLength(clipped)
    }

    const middleDashes = Math.max(1, width - leftWidth - actionWidth - 7)
    const actionX = 3 + leftWidth + 1 + middleDashes + 1
    const line = `${palette.border('──')} ${leftStyled} ${palette.border('─'.repeat(middleDashes))} ${cand.styled} ${palette.border('─')}`
    return {
      line,
      ...(y !== undefined ? { actionRect: { x: actionX, y, width: actionWidth, height: 1 } } : {}),
    }
  }

  return { line: renderRule(width, palette, title, meta) }
}

function buildDoneToggleHeaderAction(
  includeDoneInAll: boolean,
  palette: AnsiPalette,
): PaneHeaderRightAction {
  const fullLabel = includeDoneInAll ? 'hide done' : 'show done'
  const compactLabel = includeDoneInAll ? 'hide' : 'done'
  if (!palette.enabled) {
    return {
      plain: `d ${fullLabel}`,
      styled: `d ${fullLabel}`,
      compactPlain: `d ${compactLabel}`,
      compactStyled: `d ${compactLabel}`,
    }
  }
  const keyStyled = includeDoneInAll ? palette.boldOrange('d') : palette.boldPaper('d')
  const textStyled = includeDoneInAll ? palette.paper(fullLabel) : palette.slate(fullLabel)
  const compactTextStyled = includeDoneInAll
    ? palette.paper(compactLabel)
    : palette.slate(compactLabel)
  return {
    plain: `d ${fullLabel}`,
    styled: `${keyStyled} ${textStyled}`,
    compactPlain: `d ${compactLabel}`,
    compactStyled: `${keyStyled} ${compactTextStyled}`,
  }
}

function renderMutedSectionDivider(
  stage: string,
  count: number | null,
  width: number,
  palette: AnsiPalette,
): string {
  const labelPlain = count !== null ? `${stage} · ${String(count)}` : stage
  const maxLabel = Math.max(1, width - 5)
  const fittedPlain = truncateText(labelPlain, maxLabel)
  const labelWidth = visibleLength(fittedPlain)
  const remaining = Math.max(0, width - labelWidth - 4)
  if (!palette.enabled) {
    return `── ${fittedPlain} ${'─'.repeat(remaining)}`
  }
  return `${palette.border('──')} ${palette.slate(fittedPlain)} ${palette.border('─'.repeat(remaining))}`
}

function renderConnectionBadge(
  mode: CockpitState['connectionMode'],
  compact: boolean,
  palette: AnsiPalette,
): string {
  if (!palette.enabled) {
    switch (mode) {
      case 'stream':
        return compact ? '* stream' : '● stream'
      case 'poll':
        return compact ? '* poll' : '● poll'
      case 'reconnecting':
        return compact ? '~ reconnecting' : '◐ reconnecting'
      case 'revoked':
        return 'x revoked'
      default:
        return 'o sync'
    }
  }
  switch (mode) {
    case 'stream':
      return compact ? palette.teal('●') : palette.teal('● stream')
    case 'poll':
      return compact ? palette.amber('●') : palette.amber('● poll')
    case 'reconnecting':
      return compact ? palette.amber('◐') : palette.amber('◐ reconnecting')
    case 'revoked':
      return compact ? palette.boldCoral('✖') : palette.boldCoral('✖ revoked')
    default:
      return compact ? palette.slate('○') : palette.slate('○ sync')
  }
}

/** Full 15x8 pixel-art Supersonic origami jet (4 terminal rows x 15 cols). */
export const SUPERSONIC_JET_GRID_FULL: readonly string[] = [
  '.....WWWW...HHO',
  '....O.MMWWHHHO.',
  '....OMMMHHHHO..',
  '.....MMHHHOOD..',
  '..OO.HHODDMW...',
  '.OO..SMDD.SMW..',
  'O..WW..SW..MW..',
  '..W........M...',
]

/** Compact 13x6 pixel-art Supersonic origami jet (3 terminal rows x 13 cols). */
export const SUPERSONIC_JET_GRID_COMPACT: readonly string[] = [
  '....WWW...HHO',
  '...OMMWWHHHO.',
  '..OO.MHHHOOD.',
  '.OO..SMDD.MW.',
  'O..WW..S.SMW.',
  '..W.......M..',
]

/** Compact 9x4 pixel-art Supersonic origami jet (2 terminal rows x 9 cols). */
export const SUPERSONIC_JET_GRID_COMPACT2: readonly string[] = [
  '..WW..HHO',
  '.OMMHHOD.',
  'O.W.SMDMW',
  '.W.....M.',
]

function parsePixelToken(ch: string | undefined): PixelColorToken | null {
  if (!ch || ch === '.' || ch === ' ') {
    return null
  }
  if (ch === 'H' || ch === 'O' || ch === 'D' || ch === 'W' || ch === 'M' || ch === 'S') {
    return ch
  }
  return null
}

function pixelFgSgr(
  token: PixelColorToken,
  depth: Exclude<ColorDepth, 'none'>,
  theme: TuiTheme,
): string {
  const spec = getPixelColorSpec(token, theme)
  if (depth === 'truecolor') {
    return `38;2;${spec.rgb}`
  }
  if (depth === 'ansi256') {
    return `38;5;${spec.ansi256}`
  }
  return spec.ansi16Fg
}

function pixelBgSgr(
  token: PixelColorToken,
  depth: Exclude<ColorDepth, 'none'>,
  theme: TuiTheme,
): string {
  const spec = getPixelColorSpec(token, theme)
  if (depth === 'truecolor') {
    return `48;2;${spec.rgb}`
  }
  if (depth === 'ansi256') {
    return `48;5;${spec.ansi256}`
  }
  return spec.ansi16Bg
}

/**
 * Renders a 2D pixel grid into Unicode half-block (`▀`, `▄`, `█`, space) terminal
 * rows packing 2 vertical pixels per terminal row. Empty pixels stay transparent
 * (`\u001b[49m` / default background) so the mark floats cleanly on any terminal theme.
 */
export function renderHalfBlockPixelArt(
  grid: readonly string[],
  depth: ColorDepth,
  theme: TuiTheme = 'dark',
): string[] {
  if (grid.length === 0) {
    return []
  }
  const cols = grid.reduce((max, row) => Math.max(max, row.length), 0)
  const rows: string[] = []

  for (let r = 0; r < grid.length; r += 2) {
    const topRow = grid[r] ?? ''
    const botRow = grid[r + 1] ?? ''
    let line = ''
    let curFg: PixelColorToken | null = null
    let curBg: PixelColorToken | null = null

    for (let c = 0; c < cols; c++) {
      const top = parsePixelToken(topRow[c])
      const bot = parsePixelToken(botRow[c])

      if (top === null && bot === null) {
        if (depth !== 'none' && (curFg !== null || curBg !== null)) {
          line += '\u001b[0m'
          curFg = null
          curBg = null
        }
        line += ' '
        continue
      }

      let glyph: string
      let nextFg: PixelColorToken
      let nextBg: PixelColorToken | null

      if (top !== null && bot === null) {
        glyph = '▀'
        nextFg = top
        nextBg = null
      } else if (top === null && bot !== null) {
        glyph = '▄'
        nextFg = bot
        nextBg = null
      } else if (top === bot) {
        glyph = '█'
        nextFg = top!
        nextBg = null
      } else {
        glyph = '▀'
        nextFg = top!
        nextBg = bot!
      }

      if (depth !== 'none') {
        const params: string[] = []
        if (nextBg === null && curBg !== null) {
          params.push('49')
          curBg = null
        }
        if (nextFg !== curFg) {
          params.push(pixelFgSgr(nextFg, depth, theme))
          curFg = nextFg
        }
        if (nextBg !== null && nextBg !== curBg) {
          params.push(pixelBgSgr(nextBg, depth, theme))
          curBg = nextBg
        }
        if (params.length > 0) {
          line += `\u001b[${params.join(';')}m`
        }
      }

      line += glyph
    }

    if (depth !== 'none' && (curFg !== null || curBg !== null)) {
      line += '\u001b[0m'
    }
    rows.push(line)
  }

  return rows
}

type MastheadLayout = 'full' | 'compact3' | 'compact2' | 'single'

function selectMastheadLayout(
  width: number,
  height: number | undefined,
  color: boolean,
): MastheadLayout {
  if (width < 80 || (height !== undefined && height < 16)) {
    return 'single'
  }
  if (!color) {
    return 'full'
  }
  if (height === undefined || height >= 28) {
    return 'full'
  }
  if (height >= 27) {
    return 'compact3'
  }
  return 'compact2'
}

function joinBalancedMastheadRow(left: string, right: string, width: number): string {
  const lw = visibleLength(left)
  const rw = visibleLength(right)
  if (lw + 2 + rw <= width) {
    return `${left}${' '.repeat(width - lw - rw)}${right}`
  }
  if (lw + 1 + rw <= width) {
    return `${left} ${right}`
  }
  if (lw <= width) {
    return left
  }
  return truncateText(left, width)
}

function formatUpdateBadge(
  notice: CockpitUpdateNotice,
  variant: 'full' | 'compact' | 'micro',
  palette: AnsiPalette,
): string {
  const versionLabel = `v${notice.version}`
  if (!palette.enabled) {
    if (variant === 'full') {
      return notice.kind === 'staged'
        ? `↑ ${versionLabel} ready · restart`
        : `↑ ${versionLabel} · supersonic update`
    }
    if (variant === 'compact') {
      return notice.kind === 'staged' ? `↑ ${versionLabel} ready` : `↑ ${versionLabel} update`
    }
    return `↑ ${versionLabel}`
  }

  if (variant === 'full') {
    return notice.kind === 'staged'
      ? `${palette.teal('↑')} ${palette.tealHi(versionLabel)} ${palette.slate('ready · restart')}`
      : `${palette.teal('↑')} ${palette.paper(versionLabel)} ${palette.slate('· supersonic update')}`
  }
  if (variant === 'compact') {
    return notice.kind === 'staged'
      ? `${palette.teal('↑')} ${palette.tealHi(versionLabel)} ${palette.slate('ready')}`
      : `${palette.teal('↑')} ${palette.paper(versionLabel)} ${palette.slate('update')}`
  }
  return `${palette.teal('↑')} ${palette.paper(versionLabel)}`
}

function selectUpdateBadgeForBudget(
  notice: CockpitUpdateNotice,
  maxWidth: number,
  palette: AnsiPalette,
): string | null {
  for (const variant of ['full', 'compact', 'micro'] as const) {
    const candidate = formatUpdateBadge(notice, variant, palette)
    if (visibleLength(candidate) <= maxWidth) {
      return candidate
    }
  }
  return null
}

function renderBrandMasthead(
  state: CockpitState,
  width: number,
  palette: AnsiPalette,
  layout: MastheadLayout,
): { lines: string[]; renderedUpdateBadge: boolean; boardPillRect?: CockpitRect } {
  const board = state.snapshot.board
  const hasMultipleBoards = (state.boards?.length ?? 0) > 1
  const humanGatedCount = getHumanGatedTasks(state).length
  const taskCount = getAllTabDisplayCount(
    state.snapshot,
    state.includeDoneInAll,
    state.stagePagination,
  )
  const updateNotice = state.updateNotice ?? null

  if (layout === 'single') {
    // Phone / narrow (< 80 cols) or short split (< 16 rows): crisp single-row brand lockup without jet glyph
    const connFull = renderConnectionBadge(state.connectionMode, false, palette)
    const connDot = renderConnectionBadge(state.connectionMode, true, palette)
    const runnerBadge = state.runnerEnabled ? palette.boldTeal('R:ON') : palette.slate('R:OFF')
    const gateBadge =
      humanGatedCount > 0
        ? palette.boldAmber(
            palette.enabled ? `▲${String(humanGatedCount)}` : `!${String(humanGatedCount)}`,
          )
        : ''
    const microUpdateBadge = updateNotice ? formatUpdateBadge(updateNotice, 'micro', palette) : ''

    const fullRightParts = [connFull, runnerBadge, ...(gateBadge ? [gateBadge] : [])]
    const fullRightWithUpdate = microUpdateBadge
      ? [...fullRightParts, microUpdateBadge]
      : fullRightParts
    const compactRightParts = [connDot, runnerBadge, ...(gateBadge ? [gateBadge] : [])]
    const minimalRightParts = [connDot, ...(gateBadge ? [gateBadge] : [])]

    const boardPillStyled = hasMultipleBoards
      ? `${palette.boldOrange(board.key)}${palette.slate(' ▾')}`
      : palette.boldOrange(board.key)
    const fullLeftPrefix = `${palette.boldItalicPaper('SUPERSONIC')} ${palette.slate('·')} `
    const compactLeftPrefix = `${palette.boldItalicPaper('SUPERSONIC')} `
    const fullLeft = `${fullLeftPrefix}${boardPillStyled}`
    const compactLeft = `${compactLeftPrefix}${boardPillStyled}`
    const tinyLeft = boardPillStyled

    const attempts: Array<{
      left: string
      pillStartX: number
      right: string
      minGap: number
      renderedUpdateBadge: boolean
    }> = [
      ...(microUpdateBadge
        ? [
            {
              left: fullLeft,
              pillStartX: visibleLength(fullLeftPrefix),
              right: fullRightWithUpdate.join('  '),
              minGap: 2,
              renderedUpdateBadge: true,
            },
          ]
        : []),
      {
        left: fullLeft,
        pillStartX: visibleLength(fullLeftPrefix),
        right: fullRightParts.join('  '),
        minGap: 2,
        renderedUpdateBadge: false,
      },
      {
        left: fullLeft,
        pillStartX: visibleLength(fullLeftPrefix),
        right: fullRightParts.join(' '),
        minGap: 1,
        renderedUpdateBadge: false,
      },
      {
        left: fullLeft,
        pillStartX: visibleLength(fullLeftPrefix),
        right: compactRightParts.join(' '),
        minGap: 1,
        renderedUpdateBadge: false,
      },
      {
        left: compactLeft,
        pillStartX: visibleLength(compactLeftPrefix),
        right: compactRightParts.join(' '),
        minGap: 1,
        renderedUpdateBadge: false,
      },
      {
        left: compactLeft,
        pillStartX: visibleLength(compactLeftPrefix),
        right: minimalRightParts.join(' '),
        minGap: 1,
        renderedUpdateBadge: false,
      },
      {
        left: tinyLeft,
        pillStartX: 0,
        right: minimalRightParts.join(' '),
        minGap: 1,
        renderedUpdateBadge: false,
      },
    ]

    for (const attempt of attempts) {
      const lw = visibleLength(attempt.left)
      const rw = visibleLength(attempt.right)
      if (lw + attempt.minGap + rw <= width) {
        const pillW = visibleLength(boardPillStyled)
        const boardPillRect: CockpitRect | undefined = hasMultipleBoards
          ? { x: attempt.pillStartX, y: 0, width: pillW, height: 1 }
          : undefined
        return {
          lines: [`${attempt.left}${' '.repeat(width - lw - rw)}${attempt.right}`],
          renderedUpdateBadge: attempt.renderedUpdateBadge,
          ...(boardPillRect ? { boardPillRect } : {}),
        }
      }
    }

    const clipped = truncateText(fullLeft, width)
    const fallbackRect: CockpitRect | undefined = hasMultipleBoards
      ? { x: 0, y: 0, width: visibleLength(clipped), height: 1 }
      : undefined
    return {
      lines: [clipped],
      renderedUpdateBadge: false,
      ...(fallbackRect ? { boardPillRect: fallbackRect } : {}),
    }
  }

  // Wide & Medium (>= 80 cols):
  // - NO_COLOR / non-TTY: clean 2-row plain ASCII origami jet with zero ANSI SGR escapes
  // - Color terminals: 4-row (15x8) or compact 3-row (13x6) Unicode half-block pixel-art origami jet
  const wordmark =
    width >= 88
      ? palette.boldItalicPaper('S U P E R S O N I C')
      : palette.boldItalicPaper('SUPERSONIC')
  const subtitlePlain =
    width >= 90 ? `Cockpit · ${String(taskCount)} ${taskCount === 1 ? 'task' : 'tasks'}` : 'Cockpit'

  const keyBadge = hasMultipleBoards
    ? `${palette.boldOrange(board.key)} ${palette.slate('▾')}`
    : palette.boldOrange(board.key)
  const sepDot = palette.slate(' · ')

  const connBadge = renderConnectionBadge(state.connectionMode, false, palette)
  const runnerBadge = state.runnerEnabled
    ? palette.boldTeal('Runner:ON')
    : palette.slate('Runner:OFF')
  const gateBadge =
    humanGatedCount > 0
      ? palette.boldAmber(
          palette.enabled
            ? `▲ ${String(humanGatedCount)} ${humanGatedCount === 1 ? 'gate' : 'gates'}`
            : `! ${String(humanGatedCount)} ${humanGatedCount === 1 ? 'gate' : 'gates'}`,
        )
      : ''

  const rightStatusRow = [connBadge, runnerBadge, ...(gateBadge ? [gateBadge] : [])].join('  ')

  const buildRightTitleRow = (
    leftRow: string,
    rowY: number,
  ): { text: string; boardPillRect?: CockpitRect } => {
    const maxBoardNameWidth = Math.max(
      6,
      width - visibleLength(leftRow) - visibleLength(keyBadge) - 5,
    )
    const boardNameStyled = palette.boldPaper(truncateText(board.name, maxBoardNameWidth))
    const text = `${boardNameStyled}${sepDot}${keyBadge}`
    const pillW = visibleLength(text)
    const boardPillRect: CockpitRect | undefined = hasMultipleBoards
      ? { x: Math.max(0, width - pillW), y: rowY, width: Math.min(width, pillW), height: 1 }
      : undefined
    return { text, ...(boardPillRect ? { boardPillRect } : {}) }
  }

  if (!palette.enabled) {
    const asciiRow0 = '  \\__//>'
    const asciiRow1 = '//===\\/ '
    const left0 = `${asciiRow0}  ${wordmark}`
    const left1 = `${asciiRow1}  ${subtitlePlain}`
    const right0 = buildRightTitleRow(left0, 0)
    return {
      lines: [
        joinBalancedMastheadRow(left0, right0.text, width),
        joinBalancedMastheadRow(left1, rightStatusRow, width),
      ],
      renderedUpdateBadge: false,
      ...(right0.boardPillRect ? { boardPillRect: right0.boardPillRect } : {}),
    }
  }

  const grid =
    layout === 'compact2'
      ? SUPERSONIC_JET_GRID_COMPACT2
      : layout === 'compact3'
        ? SUPERSONIC_JET_GRID_COMPACT
        : SUPERSONIC_JET_GRID_FULL
  const jetRows = renderHalfBlockPixelArt(grid, palette.depth, palette.theme)

  if (layout === 'compact2') {
    const left0 = `${jetRows[0] ?? ''}  ${wordmark}`
    const left1 = `${jetRows[1] ?? ''}  ${palette.slate(subtitlePlain)}`
    const right0 = buildRightTitleRow(left0, 0)
    return {
      lines: [
        joinBalancedMastheadRow(left0, right0.text, width),
        joinBalancedMastheadRow(left1, rightStatusRow, width),
      ],
      renderedUpdateBadge: false,
      ...(right0.boardPillRect ? { boardPillRect: right0.boardPillRect } : {}),
    }
  }

  if (layout === 'compact3') {
    const left0 = `${jetRows[0] ?? ''}  ${wordmark}`
    const left1 = `${jetRows[1] ?? ''}  ${palette.slate(subtitlePlain)}`
    const right0 = buildRightTitleRow(left0, 0)
    const jet2 = jetRows[2] ?? ''
    let row2 = jet2
    let renderedUpdateBadge = false
    if (updateNotice) {
      const budget = width - visibleLength(jet2) - 2
      const badge = selectUpdateBadgeForBudget(updateNotice, budget, palette)
      if (badge) {
        row2 = joinBalancedMastheadRow(jet2, badge, width)
        renderedUpdateBadge = true
      }
    }
    return {
      lines: [
        joinBalancedMastheadRow(left0, right0.text, width),
        joinBalancedMastheadRow(left1, rightStatusRow, width),
        row2,
      ],
      renderedUpdateBadge,
      ...(right0.boardPillRect ? { boardPillRect: right0.boardPillRect } : {}),
    }
  }

  // Full 4-row masthead: 15x8 pixel-art origami jet on the left with vertically centered wordmark & status on rows 1..2
  const left1 = `${jetRows[1] ?? ''}  ${wordmark}`
  const left2 = `${jetRows[2] ?? ''}  ${palette.slate(subtitlePlain)}`
  const right1 = buildRightTitleRow(left1, 1)
  const jet3 = jetRows[3] ?? ''
  let row3 = jet3
  let renderedUpdateBadge = false
  if (updateNotice) {
    const budget = width - visibleLength(jet3) - 2
    const badge = selectUpdateBadgeForBudget(updateNotice, budget, palette)
    if (badge) {
      row3 = joinBalancedMastheadRow(jet3, badge, width)
      renderedUpdateBadge = true
    }
  }
  return {
    lines: [
      jetRows[0] ?? '',
      joinBalancedMastheadRow(left1, right1.text, width),
      joinBalancedMastheadRow(left2, rightStatusRow, width),
      row3,
    ],
    renderedUpdateBadge,
    ...(right1.boardPillRect ? { boardPillRect: right1.boardPillRect } : {}),
  }
}

export interface CockpitRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface CockpitViewTabHitTarget {
  readonly view: CockpitWorkspaceView
  readonly rect: CockpitRect
}

export interface CockpitStageTabHitTarget {
  readonly columnIndex: number
  readonly rect: CockpitRect
}

export interface CockpitWorkersBoardFilterHitTarget {
  readonly boardId: string | null
  readonly rect: CockpitRect
}

export interface CockpitRowHitTarget {
  readonly y: number
  readonly index: number
}

export interface CockpitWorkerRowHitTarget {
  readonly y: number
  readonly index: number
  readonly kind: 'worker' | 'paused' | 'recent'
  readonly role?: string
  readonly boardId?: string
  readonly boardKey?: string
  readonly resumeRect?: CockpitRect
}

export interface CockpitScrollPaneHitTarget {
  readonly kind:
    | 'board_list'
    | 'board_detail'
    | 'docs_tree'
    | 'docs_reader'
    | 'calendar_agenda'
    | 'calendar_detail'
    | 'workers_list'
    | 'workers_log'
    | 'help_content'
  readonly rect: CockpitRect
  readonly maxScrollOffset?: number
  readonly rows?: readonly CockpitRowHitTarget[]
  readonly workerRows?: readonly CockpitWorkerRowHitTarget[]
}

export interface CockpitLayoutHitMap {
  readonly width: number
  readonly height: number
  readonly boardPillRect?: CockpitRect
  readonly boardSwitcherBox?: CockpitRect
  readonly boardSwitcherRows?: readonly CockpitRowHitTarget[]
  readonly workersBoardFilterTabs?: readonly CockpitWorkersBoardFilterHitTarget[]
  readonly runnerSetupHitMap?: RunnerSetupHitMap
  readonly viewTabs: readonly CockpitViewTabHitTarget[]
  readonly stageTabs: readonly CockpitStageTabHitTarget[]
  readonly doneToggleRect?: CockpitRect
  readonly emptyDoneToggleRect?: CockpitRect
  readonly humanGateBanner?: CockpitRect
  readonly panes: readonly CockpitScrollPaneHitTarget[]
  readonly helpBox?: CockpitRect
  readonly helpMaxScrollOffset?: number
  readonly confirmStopRect?: CockpitRect
  readonly confirmTakeoverRect?: CockpitRect
}

export interface CockpitRenderedFrame {
  readonly lines: string[]
  readonly hitMap: CockpitLayoutHitMap
}

export interface CockpitMouseResult {
  readonly state: CockpitState
  readonly action: CockpitAction
  readonly handled: boolean
}

function rectContains(rect: CockpitRect, x: number, y: number): boolean {
  return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height
}

function offsetRunnerSetupHitMapX(hitMap: RunnerSetupHitMap, dx: number): RunnerSetupHitMap {
  if (dx === 0) {
    return hitMap
  }
  return {
    boardTabs: hitMap.boardTabs.map((t) => ({ ...t, rect: shiftRectX(t.rect, dx) })),
    ...(hitMap.boardEnabledRect
      ? { boardEnabledRect: shiftRectX(hitMap.boardEnabledRect, dx) }
      : {}),
    roleRows: hitMap.roleRows.map((row) => ({
      roleIndex: row.roleIndex,
      rowRect: shiftRectX(row.rowRect, dx),
      ...(row.enabledRect ? { enabledRect: shiftRectX(row.enabledRect, dx) } : {}),
      ...(row.agentRect ? { agentRect: shiftRectX(row.agentRect, dx) } : {}),
      ...(row.concurrencyRect ? { concurrencyRect: shiftRectX(row.concurrencyRect, dx) } : {}),
      ...(row.concurrencyDecrementRect
        ? { concurrencyDecrementRect: shiftRectX(row.concurrencyDecrementRect, dx) }
        : {}),
      ...(row.concurrencyIncrementRect
        ? { concurrencyIncrementRect: shiftRectX(row.concurrencyIncrementRect, dx) }
        : {}),
      ...(row.worktreeRect ? { worktreeRect: shiftRectX(row.worktreeRect, dx) } : {}),
    })),
    ...(hitMap.permissionsRect ? { permissionsRect: shiftRectX(hitMap.permissionsRect, dx) } : {}),
    ...(hitMap.globalConcurrencyRect
      ? { globalConcurrencyRect: shiftRectX(hitMap.globalConcurrencyRect, dx) }
      : {}),
    ...(hitMap.globalConcurrencyDecrementRect
      ? {
          globalConcurrencyDecrementRect: shiftRectX(hitMap.globalConcurrencyDecrementRect, dx),
        }
      : {}),
    ...(hitMap.globalConcurrencyIncrementRect
      ? {
          globalConcurrencyIncrementRect: shiftRectX(hitMap.globalConcurrencyIncrementRect, dx),
        }
      : {}),
    ...(hitMap.agentPickerRows
      ? {
          agentPickerRows: hitMap.agentPickerRows.map((row) => ({
            ...row,
            rect: shiftRectX(row.rect, dx),
          })),
        }
      : {}),
  }
}

function offsetCockpitHitMapX(hitMap: CockpitLayoutHitMap, dx: number): CockpitLayoutHitMap {
  if (dx === 0) {
    return hitMap
  }
  return {
    width: hitMap.width,
    height: hitMap.height,
    ...(hitMap.boardPillRect ? { boardPillRect: shiftRectX(hitMap.boardPillRect, dx) } : {}),
    ...(hitMap.boardSwitcherBox
      ? { boardSwitcherBox: shiftRectX(hitMap.boardSwitcherBox, dx) }
      : {}),
    ...(hitMap.boardSwitcherRows ? { boardSwitcherRows: hitMap.boardSwitcherRows } : {}),
    ...(hitMap.workersBoardFilterTabs
      ? {
          workersBoardFilterTabs: hitMap.workersBoardFilterTabs.map((t) => ({
            ...t,
            rect: shiftRectX(t.rect, dx),
          })),
        }
      : {}),
    ...(hitMap.runnerSetupHitMap
      ? { runnerSetupHitMap: offsetRunnerSetupHitMapX(hitMap.runnerSetupHitMap, dx) }
      : {}),
    viewTabs: hitMap.viewTabs.map((t) => ({ ...t, rect: shiftRectX(t.rect, dx) })),
    stageTabs: hitMap.stageTabs.map((t) => ({ ...t, rect: shiftRectX(t.rect, dx) })),
    ...(hitMap.doneToggleRect ? { doneToggleRect: shiftRectX(hitMap.doneToggleRect, dx) } : {}),
    ...(hitMap.emptyDoneToggleRect
      ? { emptyDoneToggleRect: shiftRectX(hitMap.emptyDoneToggleRect, dx) }
      : {}),
    ...(hitMap.humanGateBanner ? { humanGateBanner: shiftRectX(hitMap.humanGateBanner, dx) } : {}),
    panes: hitMap.panes.map((pane) => ({
      ...pane,
      rect: shiftRectX(pane.rect, dx),
      ...(pane.workerRows
        ? {
            workerRows: pane.workerRows.map((wr) =>
              wr.resumeRect ? { ...wr, resumeRect: shiftRectX(wr.resumeRect, dx) } : wr,
            ),
          }
        : {}),
    })),
    ...(hitMap.helpBox ? { helpBox: shiftRectX(hitMap.helpBox, dx) } : {}),
    ...(hitMap.helpMaxScrollOffset !== undefined
      ? { helpMaxScrollOffset: hitMap.helpMaxScrollOffset }
      : {}),
    ...(hitMap.confirmStopRect ? { confirmStopRect: shiftRectX(hitMap.confirmStopRect, dx) } : {}),
    ...(hitMap.confirmTakeoverRect
      ? { confirmTakeoverRect: shiftRectX(hitMap.confirmTakeoverRect, dx) }
      : {}),
  }
}

function renderTabStripWithLayout(
  state: CockpitState,
  width: number,
  palette: AnsiPalette,
  y = 0,
): { line: string; tabs: CockpitStageTabHitTarget[] } {
  const tabs = getCockpitTabs(state.snapshot, state.workers.length, {
    includeDoneInAll: state.includeDoneInAll,
    ...(state.stagePagination ? { stagePagination: state.stagePagination } : {}),
  })
  const activeIdx = Math.max(0, Math.min(tabs.length - 1, state.selectedColumnIndex))

  const formattedTabs = tabs.map((tab, idx) => {
    const isActive = idx === activeIdx
    const hasPausedBadge = tab.kind === 'workers' && state.pausedRoles.length > 0
    const countText = tab.count === null ? '·' : String(tab.count)
    if (!palette.enabled) {
      const pauseSuffix = hasPausedBadge ? `!${String(state.pausedRoles.length)}` : ''
      const plain = isActive
        ? `[${tab.label} (${countText}${pauseSuffix})]`
        : `${tab.label} (${countText}${pauseSuffix})`
      return { plain, styled: plain, width: visibleLength(plain), isActive }
    }
    if (isActive) {
      const pauseSuffix = hasPausedBadge ? ` ▲${String(state.pausedRoles.length)}` : ''
      const plain = `▸ ${tab.label} ${countText}${pauseSuffix}`
      const styled = `${palette.boldOrange('▸')} ${palette.underline(palette.boldPaper(tab.label))} ${palette.boldOrange(countText)}${hasPausedBadge ? ` ${palette.boldAmber(`▲${String(state.pausedRoles.length)}`)}` : ''}`
      return { plain, styled, width: visibleLength(plain), isActive }
    }
    const pauseSuffix = hasPausedBadge ? ` ▲${String(state.pausedRoles.length)}` : ''
    const plain = `${tab.label} ${countText}${pauseSuffix}`
    const countStyled =
      tab.kind === 'workers' && tab.count !== null && tab.count > 0
        ? palette.teal(countText)
        : palette.slate(countText)
    const styled = `${palette.slate(tab.label)} ${countStyled}${hasPausedBadge ? ` ${palette.amber(`▲${String(state.pausedRoles.length)}`)}` : ''}`
    return { plain, styled, width: visibleLength(plain), isActive }
  })

  const sep = '  '
  const sepWidth = sep.length

  // Try fitting all tabs first
  const totalWidth =
    formattedTabs.reduce((sum, t) => sum + t.width, 0) +
    Math.max(0, formattedTabs.length - 1) * sepWidth
  if (totalWidth <= width) {
    const hitTabs: CockpitStageTabHitTarget[] = []
    let cursorX = 0
    for (let i = 0; i < formattedTabs.length; i++) {
      const t = formattedTabs[i]!
      hitTabs.push({
        columnIndex: i,
        rect: { x: cursorX, y, width: t.width, height: 1 },
      })
      cursorX += t.width + sepWidth
    }
    return { line: formattedTabs.map((t) => t.styled).join(sep), tabs: hitTabs }
  }

  // Window tabs around activeIdx so the active tab is always visible
  let start = activeIdx
  let end = activeIdx
  const activeTab = formattedTabs[activeIdx]!
  const indicatorWidth = 2 // "‹ " or " ›"
  const initialLeftInd = start > 0 ? indicatorWidth : 0
  const initialRightInd = end < formattedTabs.length - 1 ? indicatorWidth : 0
  const initialInd = initialLeftInd + initialRightInd

  if (activeTab.width + initialInd > width) {
    const leftMark = start > 0 && width > initialInd ? palette.slate('‹ ') : ''
    const rightMark =
      end < formattedTabs.length - 1 && width > initialInd ? palette.slate(' ›') : ''
    const usedInd = (leftMark ? indicatorWidth : 0) + (rightMark ? indicatorWidth : 0)
    const tabBudget = Math.max(1, width - usedInd)
    const clippedPlain = truncateText(activeTab.plain, tabBudget)
    const clippedActive = palette.enabled ? palette.boldOrange(clippedPlain) : clippedPlain
    const startX = leftMark ? indicatorWidth : 0
    return {
      line: `${leftMark}${clippedActive}${rightMark}`,
      tabs: [
        {
          columnIndex: activeIdx,
          rect: { x: startX, y, width: visibleLength(clippedPlain), height: 1 },
        },
      ],
    }
  }

  let used = activeTab.width

  const canExpand = (candidateIdx: number): boolean => {
    const cand = formattedTabs[candidateIdx]
    if (!cand) {
      return false
    }
    const nextStart = Math.min(start, candidateIdx)
    const nextEnd = Math.max(end, candidateIdx)
    const leftInd = nextStart > 0 ? indicatorWidth : 0
    const rightInd = nextEnd < formattedTabs.length - 1 ? indicatorWidth : 0
    return used + sepWidth + cand.width + leftInd + rightInd <= width
  }

  let progressed = true
  while (progressed) {
    progressed = false
    if (end + 1 < formattedTabs.length && canExpand(end + 1)) {
      end += 1
      used += sepWidth + formattedTabs[end]!.width
      progressed = true
    }
    if (start - 1 >= 0 && canExpand(start - 1)) {
      start -= 1
      used += sepWidth + formattedTabs[start]!.width
      progressed = true
    }
  }

  const leftMark = start > 0 ? palette.slate('‹ ') : ''
  const rightMark = end < formattedTabs.length - 1 ? palette.slate(' ›') : ''
  const hitTabs: CockpitStageTabHitTarget[] = []
  let cursorX = start > 0 ? indicatorWidth : 0
  for (let i = start; i <= end; i++) {
    const t = formattedTabs[i]!
    hitTabs.push({
      columnIndex: i,
      rect: { x: cursorX, y, width: t.width, height: 1 },
    })
    cursorX += t.width + sepWidth
  }
  const slice = formattedTabs
    .slice(start, end + 1)
    .map((t) => t.styled)
    .join(sep)
  return { line: `${leftMark}${slice}${rightMark}`, tabs: hitTabs }
}

function renderTabStrip(state: CockpitState, width: number, palette: AnsiPalette): string {
  return renderTabStripWithLayout(state, width, palette).line
}

function renderHumanGateBanner(
  state: CockpitState,
  width: number,
  palette: AnsiPalette,
): string | null {
  const humanGated = getHumanGatedTasks(state)
  if (humanGated.length === 0) {
    return null
  }
  const first = humanGated[0]!
  const assignee = first.task.assignee_handle ? `@${first.task.assignee_handle}` : 'Any human'
  const more = humanGated.length > 1 ? ` (+${String(humanGated.length - 1)})` : ''
  const compact = width < 68

  const actionPlain = compact ? '[O]' : '[O] open gate'
  const actionStyled = compact
    ? `${palette.amber('[')}${palette.boldPaper('O')}${palette.amber(']')}`
    : `${palette.amber('[')}${palette.boldPaper('O')}${palette.amber('] open gate')}`
  const actionWidth = visibleLength(actionPlain)

  const leadPlain = palette.enabled
    ? compact
      ? ` ▲ ${first.task.key} ${assignee} `
      : ` ▲ HUMAN GATE · ${first.task.key} ${assignee} · `
    : compact
      ? `! ${first.task.key} [${assignee}] `
      : `! Human gate: ${first.task.key} [${assignee}] `

  const leadStyled = palette.enabled
    ? compact
      ? ` ${palette.boldAmber('▲')} ${palette.boldPaper(first.task.key)} ${palette.amber(assignee)} `
      : ` ${palette.boldAmber('▲ HUMAN GATE')} ${palette.amber('·')} ${palette.boldPaper(first.task.key)} ${palette.amber(assignee)} ${palette.amber('·')} `
    : leadPlain

  const leadWidth = visibleLength(leadPlain)
  const rightPad = palette.enabled ? 1 : 0
  const titleBudget = Math.max(0, width - leadWidth - actionWidth - rightPad - 2)

  if (titleBudget <= 4) {
    const fallback = `${leadPlain}${first.task.title}${more}`
    return palette.paintAmberSurface(palette.amber(truncateText(fallback, width)), width)
  }

  const titleClipped = truncateTitle(`${first.task.title}${more}`, titleBudget)
  const leftContent = `${leadStyled}${palette.amber(titleClipped)}`
  const leftWidth = visibleLength(leftContent)
  const gap = Math.max(1, width - leftWidth - actionWidth - rightPad)
  const fullLine = `${leftContent}${' '.repeat(gap)}${actionStyled}${' '.repeat(rightPad)}`
  return palette.paintAmberSurface(fullLine, width)
}

function renderTaskRow(params: {
  task: BoardTaskSummary
  snapshot: BoardSnapshot
  selected: boolean
  showStageBadge: boolean
  keyColWidth: number
  width: number
  palette: AnsiPalette
}): string {
  const { task, snapshot, selected, showStageBadge, keyColWidth, width, palette } = params
  const humanGated = isHumanGatedTask(task, snapshot)
  const stageKind = snapshot.board.statuses[task.status]?.kind ?? ''
  const compact = width < 56

  const markerPlain = selected ? (palette.enabled ? '▸ ' : '> ') : '  '
  const markerStyled = selected && palette.enabled ? palette.boldOrange('▸ ') : markerPlain
  const keyPadded = padRightVisible(task.key, keyColWidth)

  const keyStyled = !palette.enabled
    ? keyPadded
    : selected
      ? palette.boldOrange(keyPadded)
      : humanGated
        ? palette.amber(keyPadded)
        : task.leased
          ? palette.tealHi(keyPadded)
          : palette.slate(keyPadded)

  // Optional left stage tag only in "All" view (kept compact & fixed-width for tabular alignment)
  let stagePartStyled = ''
  let stagePartWidth = 0
  if (showStageBadge && width >= 54) {
    const stageMax = compact ? 9 : 12
    const stageText = padRightVisible(truncateText(task.status, stageMax), stageMax)
    const stageColored = !palette.enabled
      ? `[${truncateText(task.status, stageMax)}]`
      : stageKind === 'working'
        ? palette.teal(stageText)
        : stageKind === 'claimable'
          ? palette.paper(stageText)
          : stageKind === 'human'
            ? palette.amber(stageText)
            : palette.slate(stageText)
    stagePartStyled = ` ${stageColored}`
    stagePartWidth = visibleLength(stagePartStyled)
  }

  // Right-aligned quiet metadata pills (status + owner/role)
  const rightMeta: Array<{ plain: string; styled: string }> = []
  if (humanGated) {
    const label = palette.enabled ? (compact ? '▲' : '▲ human') : compact ? '[!]' : '[HUMAN]'
    rightMeta.push({ plain: label, styled: palette.boldAmber(label) })
  } else if (task.leased) {
    const label = palette.enabled ? (compact ? '●' : '● leased') : compact ? '[L]' : '[leased]'
    rightMeta.push({ plain: label, styled: palette.teal(label) })
  }
  if (task.blockers.length > 0) {
    const label = palette.enabled ? (compact ? '⊘' : '⊘ blocked') : compact ? '[B]' : '[blocked]'
    rightMeta.push({ plain: label, styled: palette.amber(label) })
  }

  if (task.assignee_handle) {
    const label = `@${truncateText(task.assignee_handle, compact ? 9 : 14)}`
    rightMeta.push({ plain: label, styled: palette.amber(label) })
  } else if (task.role) {
    const label = palette.enabled
      ? truncateText(task.role, compact ? 8 : 11)
      : `[${truncateText(task.role, compact ? 8 : 11)}]`
    rightMeta.push({ plain: label, styled: palette.slate(label) })
  }

  const leftPrefix = `${markerStyled}${keyStyled}${stagePartStyled}  `
  const leftPrefixWidth = visibleLength(markerPlain) + keyColWidth + stagePartWidth + 2
  const rightPad = palette.enabled ? 1 : 0

  // Keep as many right-aligned metadata pills as fit while preserving at least 16 chars for title
  const keptRight: Array<{ plain: string; styled: string }> = []
  let rightWidth = 0
  for (const pill of rightMeta) {
    const sepW = keptRight.length > 0 ? 2 : 0
    const nextW = rightWidth + sepW + visibleLength(pill.plain)
    if (leftPrefixWidth + 16 + 2 + nextW + rightPad <= width) {
      keptRight.push(pill)
      rightWidth = nextW
    }
  }

  const reservedRight = keptRight.length > 0 ? rightWidth + 2 + rightPad : rightPad
  const titleBudget = Math.max(0, width - leftPrefixWidth - reservedRight)
  const titlePlain = titleBudget > 0 ? truncateTitle(task.title, titleBudget) : ''
  const titleStyled =
    titlePlain.length === 0
      ? ''
      : !palette.enabled
        ? titlePlain
        : selected
          ? palette.boldPaper(titlePlain)
          : palette.paper(titlePlain)

  let line: string
  if (keptRight.length > 0) {
    const leftCombined = `${leftPrefix}${titleStyled}`
    const leftW = visibleLength(leftCombined)
    const rightCombined = keptRight.map((p) => p.styled).join('  ')
    const gap = Math.max(1, width - leftW - rightWidth - rightPad)
    line = `${leftCombined}${' '.repeat(gap)}${rightCombined}${' '.repeat(rightPad)}`
  } else {
    line = `${leftPrefix}${titleStyled}`
  }

  if (selected && palette.enabled) {
    return palette.paintRowSurface(line, width)
  }
  return padRightVisible(line, width)
}

function renderTaskListLines(params: {
  state: CockpitState
  width: number
  height: number
  palette: AnsiPalette
  originY?: number
}): {
  lines: string[]
  scrollLabel: string
  rows: CockpitRowHitTarget[]
  emptyDoneToggleRect?: CockpitRect
} {
  const { state, width, height, palette } = params
  const originY = params.originY ?? 0
  const tasks = getVisibleTasks(state)
  const tabs = getCockpitTabs(state.snapshot, state.workers.length, {
    includeDoneInAll: state.includeDoneInAll,
    ...(state.stagePagination ? { stagePagination: state.stagePagination } : {}),
  })
  const activeTab = tabs[Math.max(0, Math.min(tabs.length - 1, state.selectedColumnIndex))]
  const isAllTab = activeTab?.kind === 'all'
  const showStageBadge = isAllTab

  const activeStage = activeTab?.kind === 'stage' ? activeTab.stage : null
  const pageState = activeStage ? state.stagePagination?.[activeStage] : undefined

  if (height <= 0) {
    return { lines: [], scrollLabel: '', rows: [] }
  }

  // Build display rows when on All tab with includeDoneInAll enabled so we can interleave
  // subtle muted `Done · N` section dividers (supporting multiple completed stages in stage_order).
  type TaskListDisplayRow =
    | { kind: 'task'; task: BoardTaskSummary; taskIndex: number }
    | { kind: 'spacer' }
    | { kind: 'divider'; stage: string; count: number | null }
    | { kind: 'status'; text: string; tone: 'slate' | 'coral' }

  const completedStages = isAllTab ? getCompletedStages(state.snapshot) : []
  let displayRows: TaskListDisplayRow[] | null = null
  if (isAllTab && state.includeDoneInAll) {
    displayRows = []
    let taskIndex = 0
    for (const task of tasks) {
      if (!isCompletedStage(state.snapshot, task.status)) {
        displayRows.push({ kind: 'task', task, taskIndex })
        taskIndex += 1
      }
    }
    const seenCompletedStages = new Set<string>()
    for (const stage of completedStages) {
      seenCompletedStages.add(stage)
      const stageTasks: Array<{ task: BoardTaskSummary; taskIndex: number }> = []
      for (let i = 0; i < tasks.length; i++) {
        const t = tasks[i]!
        if (t.status === stage) {
          stageTasks.push({ task: t, taskIndex: i })
        }
      }
      const stagePage = state.stagePagination?.[stage]
      if (stageTasks.length > 0 || stagePage?.loading || stagePage?.error) {
        if (displayRows.length > 0 && height >= 4) {
          displayRows.push({ kind: 'spacer' })
        }
        displayRows.push({
          kind: 'divider',
          stage,
          count: getStageDisplayCount(state.snapshot, stage, state.stagePagination),
        })
        if (stageTasks.length > 0) {
          for (const entry of stageTasks) {
            displayRows.push({ kind: 'task', task: entry.task, taskIndex: entry.taskIndex })
          }
        } else if (stagePage?.loading) {
          displayRows.push({ kind: 'status', text: `Loading ${stage} tasks…`, tone: 'slate' })
        } else if (stagePage?.error) {
          displayRows.push({ kind: 'status', text: stagePage.error, tone: 'coral' })
        }
      }
    }
    // Include any completed tasks whose stage was not listed in stage_order
    const extraCompleted = tasks
      .map((task, idx) => ({ task, taskIndex: idx }))
      .filter(
        ({ task }) =>
          isCompletedStage(state.snapshot, task.status) && !seenCompletedStages.has(task.status),
      )
    if (extraCompleted.length > 0) {
      if (displayRows.length > 0 && height >= 4) {
        displayRows.push({ kind: 'spacer' })
      }
      const extraStage = extraCompleted[0]!.task.status
      displayRows.push({
        kind: 'divider',
        stage: extraStage,
        count: extraCompleted.length,
      })
      for (const entry of extraCompleted) {
        displayRows.push({ kind: 'task', task: entry.task, taskIndex: entry.taskIndex })
      }
    }
  }

  if (tasks.length === 0) {
    // If All + includeDoneInAll has loading/error divider rows, render them cleanly
    if (displayRows && displayRows.length > 0) {
      const lines: string[] = []
      for (let i = 0; i < Math.min(height, displayRows.length); i++) {
        const row = displayRows[i]!
        if (row.kind === 'spacer') {
          lines.push(' '.repeat(width))
        } else if (row.kind === 'divider') {
          lines.push(renderMutedSectionDivider(row.stage, row.count, width, palette))
        } else if (row.kind === 'status') {
          const clipped = truncateText(row.text, Math.max(1, width - 2))
          const styled = row.tone === 'coral' ? palette.coral(clipped) : palette.slate(clipped)
          lines.push(padRightVisible(`  ${styled}`, width))
        }
      }
      while (lines.length < height) {
        lines.push(' '.repeat(width))
      }
      const hasError = displayRows.some((r) => r.kind === 'status' && r.tone === 'coral')
      return { lines, scrollLabel: hasError ? 'err' : '', rows: [] }
    }

    // Calm empty active state on All tab when completed tasks are available
    if (isAllTab && !state.includeDoneInAll) {
      const completedTotal = getCompletedTasksTotalCount(state.snapshot, state.stagePagination)
      const hasAvailableCompleted =
        (completedTotal !== null && completedTotal > 0) ||
        (completedTotal === null && completedStages.length > 0)
      if (hasAvailableCompleted) {
        const lines: string[] = []
        if (hasEmptyStateTopInset(height)) {
          lines.push(' '.repeat(width))
        }
        const heading = truncateText('No active tasks.', Math.max(1, width - 2))
        lines.push(padRightVisible(`  ${palette.slate(heading)}`, width))

        let emptyDoneToggleRect: CockpitRect | undefined
        if (lines.length < height) {
          const promptPlain =
            completedTotal !== null
              ? `[d] Show ${String(completedTotal)} done ${completedTotal === 1 ? 'task' : 'tasks'}`
              : '[d] Show done tasks'
          const fittedPlain = truncateText(promptPlain, Math.max(1, width - 2))
          const promptStyled =
            palette.enabled && fittedPlain.startsWith('[d] ')
              ? `${palette.orange('[')}${palette.boldPaper('d')}${palette.orange(']')} ${palette.paper(fittedPlain.slice(4))}`
              : fittedPlain
          const toggleY = originY + lines.length
          lines.push(padRightVisible(`  ${promptStyled}`, width))
          emptyDoneToggleRect = {
            x: 2,
            y: toggleY,
            width: visibleLength(fittedPlain),
            height: 1,
          }
        }
        while (lines.length < height) {
          lines.push(' '.repeat(width))
        }
        return {
          lines,
          scrollLabel: '0/0',
          rows: [],
          ...(emptyDoneToggleRect ? { emptyDoneToggleRect } : {}),
        }
      }
    }

    const stageLabel = activeTab?.label ?? 'stage'
    if (pageState?.loading) {
      const lines: string[] = []
      if (hasEmptyStateTopInset(height)) {
        lines.push(' '.repeat(width))
      }
      if (lines.length < height) {
        lines.push(padRightVisible(`  ${palette.slate(`Loading ${stageLabel} tasks…`)}`, width))
      }
      while (lines.length < height) {
        lines.push(' '.repeat(width))
      }
      return { lines, scrollLabel: '', rows: [] }
    }
    if (pageState?.error) {
      const errLines: string[] = []
      if (hasEmptyStateTopInset(height)) {
        errLines.push(' '.repeat(width))
      }
      if (errLines.length < height) {
        errLines.push(
          padRightVisible(
            `  ${palette.coral(truncateText(pageState.error, Math.max(1, width - 2)))}`,
            width,
          ),
        )
      }
      if (errLines.length < height) {
        errLines.push(padRightVisible(`  ${palette.slate('Press r to retry.')}`, width))
      }
      while (errLines.length < height) {
        errLines.push(' '.repeat(width))
      }
      return { lines: errLines, scrollLabel: 'err', rows: [] }
    }
    const emptyMsg = `No tasks in ${stageLabel}. Use ←/→ or Tab to switch stages, or "a" for All.`
    const topInset = hasEmptyStateTopInset(height)
    const wrapped = wrapText(
      emptyMsg,
      Math.max(1, width - 2),
      Math.max(1, height - (topInset ? 1 : 0)),
    )
    const lines: string[] = []
    if (topInset) {
      lines.push(' '.repeat(width))
    }
    for (const line of wrapped) {
      if (lines.length < height) {
        lines.push(padRightVisible(`  ${palette.slate(line)}`, width))
      }
    }
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    return { lines, scrollLabel: '0/0', rows: [] }
  }

  const allCompletedPageStates =
    isAllTab && state.includeDoneInAll
      ? completedStages
          .map((stage) => state.stagePagination?.[stage])
          .filter((p): p is PaginationCursorState => Boolean(p))
      : []
  const loadingMore =
    Boolean(pageState?.loadingMore) || allCompletedPageStates.some((p) => p.loadingMore)
  const loadMoreError = Boolean(
    pageState?.error || allCompletedPageStates.some((p) => Boolean(p.error)),
  )
  const hasNextCursor = Boolean(
    pageState?.nextCursor || allCompletedPageStates.some((p) => Boolean(p.nextCursor)),
  )

  const hasFooterIndicator = height >= 3 && (loadingMore || loadMoreError)
  const listHeight = hasFooterIndicator ? height - 1 : height

  const selectedIdx = Math.max(0, Math.min(tasks.length - 1, state.selectedTaskIndex))

  if (displayRows) {
    const selectedDisplayIdx = Math.max(
      0,
      displayRows.findIndex((row) => row.kind === 'task' && row.taskIndex === selectedIdx),
    )
    let scrollOffset = Math.max(0, Math.min(state.scrollOffset, displayRows.length - 1))
    if (selectedDisplayIdx < scrollOffset) {
      scrollOffset = selectedDisplayIdx
    } else if (selectedDisplayIdx >= scrollOffset + listHeight) {
      scrollOffset = selectedDisplayIdx - listHeight + 1
    }
    // Keep the section divider directly above the first completed task visible when landing on it
    if (
      selectedDisplayIdx > 0 &&
      selectedDisplayIdx === scrollOffset &&
      displayRows[selectedDisplayIdx - 1]?.kind === 'divider' &&
      listHeight >= 2
    ) {
      scrollOffset = selectedDisplayIdx - 1
    }
    const maxOffset = Math.max(0, displayRows.length - listHeight)
    scrollOffset = Math.min(scrollOffset, maxOffset)

    const visibleSlice = displayRows.slice(scrollOffset, scrollOffset + listHeight)
    const keyColWidth = visibleSlice.reduce(
      (max, row) => (row.kind === 'task' ? Math.max(max, visibleLength(row.task.key)) : max),
      6,
    )

    const rows: CockpitRowHitTarget[] = []
    const lines = visibleSlice.map((row, offset) => {
      if (row.kind === 'spacer') {
        return ' '.repeat(width)
      }
      if (row.kind === 'divider') {
        return renderMutedSectionDivider(row.stage, row.count, width, palette)
      }
      if (row.kind === 'status') {
        const clipped = truncateText(row.text, Math.max(1, width - 2))
        const styled = row.tone === 'coral' ? palette.coral(clipped) : palette.slate(clipped)
        return padRightVisible(`  ${styled}`, width)
      }
      rows.push({ y: originY + offset, index: row.taskIndex })
      return renderTaskRow({
        task: row.task,
        snapshot: state.snapshot,
        selected: row.taskIndex === selectedIdx,
        showStageBadge,
        keyColWidth,
        width,
        palette,
      })
    })

    while (lines.length < listHeight) {
      lines.push(' '.repeat(width))
    }
    if (hasFooterIndicator) {
      const footerText = loadingMore
        ? palette.slate('Loading more…')
        : palette.amber(
            truncateText('! Failed to load more — press r or ↓ to retry', Math.max(1, width - 2)),
          )
      lines.push(padRightVisible(`  ${footerText}`, width))
    }
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }

    const hasAbove = scrollOffset > 0
    const hasBelow = scrollOffset + listHeight < displayRows.length
    const arrows = `${hasAbove ? '▲' : ''}${hasBelow ? '▼' : ''}`
    const moreSuffix = hasNextCursor ? '+' : ''
    const scrollLabel = `${String(selectedIdx + 1)}/${String(tasks.length)}${moreSuffix}${arrows ? ` ${arrows}` : ''}`
    return { lines, scrollLabel, rows }
  }

  let scrollOffset = Math.max(0, Math.min(state.scrollOffset, tasks.length - 1))
  if (selectedIdx < scrollOffset) {
    scrollOffset = selectedIdx
  } else if (selectedIdx >= scrollOffset + listHeight) {
    scrollOffset = selectedIdx - listHeight + 1
  }
  const maxOffset = Math.max(0, tasks.length - listHeight)
  scrollOffset = Math.min(scrollOffset, maxOffset)

  const visibleSlice = tasks.slice(scrollOffset, scrollOffset + listHeight)
  const keyColWidth = visibleSlice.reduce((max, task) => Math.max(max, visibleLength(task.key)), 6)

  const rows: CockpitRowHitTarget[] = []
  const lines = visibleSlice.map((task, offset) => {
    rows.push({ y: originY + offset, index: scrollOffset + offset })
    return renderTaskRow({
      task,
      snapshot: state.snapshot,
      selected: scrollOffset + offset === selectedIdx,
      showStageBadge,
      keyColWidth,
      width,
      palette,
    })
  })

  while (lines.length < listHeight) {
    lines.push(' '.repeat(width))
  }

  if (hasFooterIndicator) {
    const footerText = loadingMore
      ? palette.slate('Loading more…')
      : palette.amber(
          truncateText('! Failed to load more — press r or ↓ to retry', Math.max(1, width - 2)),
        )
    lines.push(padRightVisible(`  ${footerText}`, width))
  }

  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }

  const hasAbove = scrollOffset > 0
  const hasBelow = scrollOffset + listHeight < tasks.length
  const arrows = `${hasAbove ? '▲' : ''}${hasBelow ? '▼' : ''}`
  const moreSuffix = hasNextCursor ? '+' : ''
  const scrollLabel = `${String(selectedIdx + 1)}/${String(tasks.length)}${moreSuffix}${arrows ? ` ${arrows}` : ''}`
  return { lines, scrollLabel, rows }
}

function formatTaskHistoryEntry(entry: TaskHistoryEntry): string {
  const parts: string[] = [`**${entry.action}**`]
  if (entry.status) {
    parts.push(`→ ${entry.status}`)
  }
  if (entry.assignee_handle) {
    parts.push(`(@${entry.assignee_handle})`)
  } else if (entry.role) {
    parts.push(`(${entry.role})`)
  }
  if (entry.inserted_at) {
    parts.push(`· ${entry.inserted_at.replace('T', ' ').slice(0, 16)}`)
  }
  const checkpoint = entry.checkpoint?.trim()
  if (checkpoint) {
    const firstLine = checkpoint.split(/\r?\n/)[0]?.trim() ?? ''
    if (firstLine) {
      parts.push(`— ${firstLine.slice(0, 100)}`)
    }
  }
  return `- ${parts.join(' ')}`
}

function buildTaskDetailMarkdown(task: BoardTaskSummary, historyState?: TaskHistoryState): string {
  const sections: string[] = []
  const checkpointText = task.checkpoint?.trim()
  sections.push(`## Checkpoint\n\n${checkpointText || '_None recorded yet._'}`)
  const descText = task.description?.trim()
  if (descText) {
    sections.push(`## Description\n\n${descText}`)
  }
  if (historyState) {
    if (historyState.loading && historyState.items.length === 0) {
      sections.push('## History\n\n_Loading history…_')
    } else if (historyState.error && historyState.items.length === 0) {
      sections.push(
        `## History\n\n_Failed to load history: ${historyState.error} (press r to retry)_`,
      )
    } else if (historyState.items.length > 0) {
      const historyLines = historyState.items.map(formatTaskHistoryEntry)
      if (historyState.loadingMore) {
        historyLines.push('\n_Loading more…_')
      } else if (historyState.error) {
        historyLines.push('\n_Failed to load more history — press r or scroll down to retry._')
      } else if (historyState.nextCursor) {
        historyLines.push('\n_Scroll down for more history…_')
      }
      sections.push(`## History\n\n${historyLines.join('\n')}`)
    } else if (historyState.loaded) {
      sections.push('## History\n\n_No history recorded yet._')
    }
  }
  return sections.join('\n\n')
}

function renderDetailLines(params: {
  state: CockpitState
  width: number
  height: number
  palette: AnsiPalette
  hyperlink: boolean
  nowMs?: number
}): { lines: string[]; scrollLabel: string; maxScrollOffset: number } {
  const { state, width, height, palette, hyperlink, nowMs } = params
  const lines: string[] = []
  if (height <= 0) {
    return { lines, scrollLabel: '', maxScrollOffset: 0 }
  }

  const innerPad = resolvePaneInnerInset(width)
  const contentWidth = Math.max(1, width - innerPad * 2)
  const padStr = ' '.repeat(innerPad)
  const pushInset = (styled: string): void => {
    lines.push(padRightVisible(`${padStr}${styled}`, width))
  }

  const task = getSelectedTask(state)
  if (!task) {
    if (hasEmptyStateTopInset(height)) {
      lines.push(' '.repeat(width))
    }
    if (lines.length < height) {
      pushInset(palette.slate(truncateText('Select a task to inspect details.', contentWidth)))
    }
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    return { lines, scrollLabel: '', maxScrollOffset: 0 }
  }

  // 1. Pinned Title (up to 2 wrapped lines; key highlighted in Signal Orange on line 1)
  const titleLines = wrapText(`${task.key} — ${task.title}`, contentWidth, Math.min(2, height))
  for (let idx = 0; idx < titleLines.length; idx++) {
    const tLine = titleLines[idx]!
    if (idx === 0 && palette.enabled && tLine.startsWith(`${task.key} — `)) {
      const rest = tLine.slice(task.key.length + 3)
      pushInset(`${palette.boldOrange(task.key)}${palette.slate(' — ')}${palette.boldPaper(rest)}`)
    } else {
      pushInset(palette.boldPaper(tLine))
    }
  }

  // 2. Pinned Stage / Owner / Lease metadata
  if (lines.length < height) {
    const humanGated = isHumanGatedTask(task, state.snapshot)
    const stageKind = state.snapshot.board.statuses[task.status]?.kind ?? ''
    const assigneePlain = humanGated
      ? task.assignee_handle
        ? `@${task.assignee_handle} (human)`
        : 'Any human'
      : (task.role ?? 'unassigned')
    const leaseStatus = formatTaskLeaseStatus(task, nowMs)
    const leasePlain = leaseStatus.text

    const stageValStyled =
      stageKind === 'working'
        ? palette.teal(task.status)
        : stageKind === 'human'
          ? palette.amber(task.status)
          : palette.paper(task.status)
    const ownerValStyled = humanGated ? palette.amber(assigneePlain) : palette.paper(assigneePlain)
    const leaseValStyled =
      leaseStatus.tone === 'expired'
        ? palette.boldCoral(leasePlain)
        : leaseStatus.tone === 'active'
          ? palette.teal(leasePlain)
          : palette.slate(leasePlain)

    const singleLinePlain = `Stage: ${task.status} · Owner: ${assigneePlain} · Lease: ${leasePlain}`
    if (visibleLength(singleLinePlain) <= contentWidth) {
      const styled = `${palette.slate('Stage: ')}${stageValStyled}${palette.slate(' · Owner: ')}${ownerValStyled}${palette.slate(' · Lease: ')}${leaseValStyled}`
      pushInset(styled)
    } else {
      const rowA = `${palette.slate('Stage: ')}${stageValStyled}${palette.slate(' · Owner: ')}${ownerValStyled}`
      pushInset(truncateText(rowA, contentWidth))
      if (lines.length < height) {
        const rowB = `${palette.slate('Lease: ')}${leaseValStyled}`
        pushInset(truncateText(rowB, contentWidth))
      }
    }
  }

  // 2b. Optional Due / Blockers / Prerequisites metadata
  if (task.due_date && lines.length < height) {
    const duePrefix = 'Due: '
    const dueValue = truncateText(task.due_date, Math.max(1, contentWidth - duePrefix.length))
    pushInset(`${palette.slate(duePrefix)}${palette.amber(dueValue)}`)
  }
  if (task.blockers.length > 0 && lines.length < height) {
    const blockersPrefix = 'Blockers: '
    const blockersValue = truncateText(
      task.blockers.join(', '),
      Math.max(1, contentWidth - blockersPrefix.length),
    )
    pushInset(`${palette.slate(blockersPrefix)}${palette.amber(blockersValue)}`)
  }
  if (task.prerequisites.length > 0 && lines.length < height) {
    const prereqPrefix = 'Prerequisites: '
    const prereqValue = truncateText(
      task.prerequisites.join(', '),
      Math.max(1, contentWidth - prereqPrefix.length),
    )
    pushInset(`${palette.slate(prereqPrefix)}${palette.paper(prereqValue)}`)
  }

  // 3. Pinned Clickable OSC 8 Link
  if (lines.length < height) {
    const url = taskDeepLinkUrl(state.serverUrl, state.projectId, state.boardId, task.id)
    const prefix = 'Link: '
    const urlBudget = Math.max(4, contentWidth - prefix.length)
    const visibleUrl = truncateText(url, urlBudget)
    const formattedUrl = hyperlink ? formatOsc8Hyperlink(url, visibleUrl) : visibleUrl
    pushInset(`${palette.slate(prefix)}${palette.tealHi(formattedUrl)}`)
  }

  // Subtle breathing room between metadata header and Markdown body when vertical space allows
  if (height >= 8 && lines.length < height - 2) {
    lines.push(' '.repeat(width))
  }

  // 4. Scrollable Markdown body (Checkpoint + Description rendered via @earendil-works/pi-tui)
  const bodyBudget = Math.max(0, height - lines.length)
  let scrollLabel = ''
  let maxScrollOffset = 0
  if (bodyBudget > 0) {
    const markdownSource = buildTaskDetailMarkdown(task, state.taskHistory?.[task.id])
    const pane = getSharedMarkdownScrollPane(
      'board_detail',
      palette.depth,
      hyperlink,
      palette.theme,
    )
    pane.setContent(markdownSource, palette.depth, hyperlink, palette.theme)
    const viewport = pane.renderViewport(contentWidth, bodyBudget, state.detailScrollOffset)
    scrollLabel = viewport.scrollLabel
    maxScrollOffset = viewport.maxOffset
    for (const mdLine of viewport.lines) {
      pushInset(mdLine)
    }
  }

  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }
  return { lines, scrollLabel, maxScrollOffset }
}

interface HelpEntry {
  readonly key: string
  readonly compactKey: string
  readonly desc: string
  readonly compactDesc?: string
}

const HELP_NAV_ENTRIES: readonly HelpEntry[] = [
  {
    key: '1 / 2 / 3 / 4',
    compactKey: '1-4',
    desc: 'Board / Docs / Calendar / Workers',
    compactDesc: 'Board/Docs/Cal/Workers',
  },
  {
    key: '←/→, h/l, Tab',
    compactKey: '←→/hl/Tab',
    desc: 'Stages / fold Docs / Cal links',
    compactDesc: 'Stages / fold / Cal links',
  },
  {
    key: '↑↓/jk, g/G',
    compactKey: '↑↓/jk g/G',
    desc: 'Move / scroll narrow log',
  },
  {
    key: 'J/K, ^D/^U',
    compactKey: 'J/K ^D/^U',
    desc: 'Scroll detail / log pane',
  },
  {
    key: '/ , t',
    compactKey: '/, t',
    desc: 'Docs search / toggle sidebar',
    compactDesc: 'Docs search / sidebar',
  },
  {
    key: 'a (Board/Cal)',
    compactKey: 'a (B/Cal)',
    desc: 'All stages / past items',
  },
  {
    key: 'w',
    compactKey: 'w',
    desc: 'Toggle Workers view',
  },
  {
    key: 'd',
    compactKey: 'd',
    desc: 'Show/hide done tasks (All)',
    compactDesc: 'Show/hide done (All)',
  },
  {
    key: '⏎ / Space',
    compactKey: '⏎ / Space',
    desc: 'Toggle detail / jump linked',
    compactDesc: 'Detail / jump linked',
  },
  {
    key: 'Click / Wheel',
    compactKey: 'Click/Whl',
    desc: 'Select, open gate, or scroll',
    compactDesc: 'Select, gate, or scroll',
  },
]

const HELP_ACTION_ENTRIES: readonly HelpEntry[] = [
  {
    key: 'x',
    compactKey: 'x',
    desc: 'Launch task',
  },
  {
    key: 'o / O',
    compactKey: 'o / O',
    desc: 'Open selected / open gate',
    compactDesc: 'Open selected / gate',
  },
  {
    key: 'r',
    compactKey: 'r',
    desc: 'Refresh active view',
  },
  {
    key: 'R / C',
    compactKey: 'R / C',
    desc: 'Toggle runner / setup roles',
    compactDesc: 'Runner / setup roles',
  },
  {
    key: 'a (Workers)',
    compactKey: 'a (Work)',
    desc: 'Take over worker interactively',
    compactDesc: 'Take over worker',
  },
  {
    key: 'f / s (or X)',
    compactKey: 'f / s / X',
    desc: 'Worker log / stop worker',
  },
  {
    key: 'e (Workers)',
    compactKey: 'e (Work)',
    desc: 'Expand/collapse activity entry',
    compactDesc: 'Expand activity log',
  },
  {
    key: 'u / G / [/]',
    compactKey: 'u/G/[/]',
    desc: 'Resume role / tail / page log',
    compactDesc: 'Resume / tail / page log',
  },
  {
    key: 'b',
    compactKey: 'b',
    desc: 'Switch board / filter Workers',
    compactDesc: 'Switch / filter board',
  },
  {
    key: '? / Esc / q',
    compactKey: '?/Esc/q',
    desc: 'Help / back or close / quit',
    compactDesc: 'Help / back / quit',
  },
]

const HELP_ENTRIES: readonly HelpEntry[] = [...HELP_NAV_ENTRIES, ...HELP_ACTION_ENTRIES]

function renderHelpOverlay(
  width: number,
  height: number,
  palette: AnsiPalette,
  scrollOffset = 0,
  originY = 0,
  viewportWidth = width,
): { lines: string[]; maxScrollOffset: number; box: CockpitRect } {
  if (height <= 0) {
    return { lines: [], maxScrollOffset: 0, box: { x: 0, y: originY, width, height: 0 } }
  }

  const { innerWidth } = resolveFloatingDialogWidth(width, TUI_HELP_DIALOG_MAX_WIDTH, viewportWidth)
  const useTwoColumns = innerWidth >= TUI_HELP_TWO_COL_MIN_INNER_WIDTH
  const contentLines: string[] = []

  if (useTwoColumns) {
    const colWidth = Math.floor((innerWidth - 4) / 2)
    const leftKeyWidth = colWidth >= 40 ? 14 : 11
    const rightKeyWidth = colWidth >= 40 ? 13 : 11
    const showGroupHeaders = height >= 10
    if (showGroupHeaders) {
      const leftHead = padRightVisible(palette.boldOrange('Navigation'), colWidth)
      const rightHead = padRightVisible(palette.boldOrange('Actions & Session'), colWidth)
      contentLines.push(` ${leftHead}  ${rightHead}`)
      const rulePart = palette.border('─'.repeat(Math.max(4, Math.min(20, colWidth - 2))))
      contentLines.push(
        ` ${padRightVisible(rulePart, colWidth)}  ${padRightVisible(rulePart, colWidth)}`,
      )
    }
    const rowsCount = Math.max(HELP_NAV_ENTRIES.length, HELP_ACTION_ENTRIES.length)
    for (let i = 0; i < rowsCount; i++) {
      const leftEntry = HELP_NAV_ENTRIES[i]
      const rightEntry = HELP_ACTION_ENTRIES[i]
      const formatEntry = (entry: HelpEntry | undefined, keyColW: number): string => {
        if (!entry) {
          return ' '.repeat(colWidth)
        }
        const descBudget = Math.max(1, colWidth - keyColW)
        const chosenKey = visibleLength(entry.key) <= keyColW - 1 ? entry.key : entry.compactKey
        const chosenDesc =
          visibleLength(entry.desc) <= descBudget ? entry.desc : (entry.compactDesc ?? entry.desc)
        const keyCol = padRightVisible(
          palette.boldPaper(truncateText(chosenKey, keyColW - 1)),
          keyColW,
        )
        const descCol = palette.slate(truncateText(chosenDesc, descBudget))
        return padRightVisible(`${keyCol}${descCol}`, colWidth)
      }
      contentLines.push(
        ` ${formatEntry(leftEntry, leftKeyWidth)}  ${formatEntry(rightEntry, rightKeyWidth)}`,
      )
    }
  } else {
    const useCompactKeys = innerWidth < 46
    const keyColWidth = useCompactKeys ? 10 : 15
    const rulePart = palette.border('─'.repeat(Math.max(4, Math.min(20, innerWidth - 2))))
    const pushSingleColEntry = (entry: HelpEntry): void => {
      const keyLabel = useCompactKeys ? entry.compactKey : entry.key
      const descLabel = useCompactKeys ? (entry.compactDesc ?? entry.desc) : entry.desc
      const keyPart = padRightVisible(
        palette.boldPaper(truncateText(keyLabel, keyColWidth - 1)),
        keyColWidth,
      )
      const descPart = palette.slate(
        truncateText(descLabel, Math.max(1, innerWidth - keyColWidth - 2)),
      )
      contentLines.push(` ${keyPart}${descPart}`)
    }

    contentLines.push(` ${palette.boldOrange('Navigation')}`)
    contentLines.push(` ${rulePart}`)
    for (const entry of HELP_NAV_ENTRIES) {
      pushSingleColEntry(entry)
    }
    contentLines.push('')
    contentLines.push(` ${palette.boldOrange('Actions & Session')}`)
    contentLines.push(` ${rulePart}`)
    for (const entry of HELP_ACTION_ENTRIES) {
      pushSingleColEntry(entry)
    }
  }

  const layout = computeFloatingDialogLayout({
    containerWidth: width,
    viewportWidth,
    containerHeight: height,
    maxWidth: TUI_HELP_DIALOG_MAX_WIDTH,
    contentRowCount: contentLines.length,
    originY,
  })
  const { leftMargin, rightMargin, topMargin, bottomMargin, innerPadY, boxHeight } = layout
  const contentBudget = layout.visibleContentRows
  const leftPad = ' '.repeat(leftMargin)
  const rightPad = ' '.repeat(rightMargin)

  const maxScrollOffset = Math.max(0, contentLines.length - contentBudget)
  const clampedOffset = Math.max(0, Math.min(maxScrollOffset, Math.floor(scrollOffset)))
  const hasAbove = clampedOffset > 0
  const hasBelow = clampedOffset + contentBudget < contentLines.length
  const scrollArrows = `${hasAbove ? '▲' : ''}${hasBelow ? '▼' : ''}`

  const lines: string[] = []
  for (let i = 0; i < topMargin; i++) {
    lines.push(' '.repeat(width))
  }

  const title = 'Keyboard Shortcuts'
  const dismissHint = scrollArrows ? `${scrollArrows} · ? or Esc to close` : '? or Esc to close'
  const showHint = innerWidth >= title.length + dismissHint.length + 8
  if (showHint) {
    const fill = Math.max(1, innerWidth - title.length - dismissHint.length - 6)
    lines.push(
      `${leftPad}${palette.border('┌─ ')}${palette.boldOrange(title)}${palette.border(` ${'─'.repeat(fill)} `)}${palette.slate(dismissHint)}${palette.border(' ─┐')}${rightPad}`,
    )
  } else {
    const shortSuffix = scrollArrows ? `${scrollArrows} ?/Esc` : '? / Esc'
    const clippedTitle = truncateText(`${title} (${shortSuffix})`, Math.max(4, innerWidth - 4))
    const topFill = Math.max(0, innerWidth - visibleLength(clippedTitle) - 3)
    lines.push(
      `${leftPad}${palette.border('┌─ ')}${palette.boldOrange(clippedTitle)}${palette.border(` ${'─'.repeat(topFill)}┐`)}${rightPad}`,
    )
  }

  const innerBlankRow = `${leftPad}${palette.border('│')}${' '.repeat(innerWidth)}${palette.border('│')}${rightPad}`
  if (innerPadY > 0) {
    lines.push(innerBlankRow)
  }

  for (let i = 0; i < contentBudget; i++) {
    const row = contentLines[clampedOffset + i] ?? ''
    const fitted = padRightVisible(row, innerWidth)
    lines.push(`${leftPad}${palette.border('│')}${fitted}${palette.border('│')}${rightPad}`)
  }

  if (innerPadY > 0) {
    lines.push(innerBlankRow)
  }

  if (boxHeight >= 2) {
    lines.push(`${leftPad}${palette.border(`└${'─'.repeat(innerWidth)}┘`)}${rightPad}`)
  }

  for (let i = 0; i < bottomMargin; i++) {
    lines.push(' '.repeat(width))
  }
  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }

  return { lines: lines.slice(0, height), maxScrollOffset, box: layout.box }
}

function renderConfirmStopBanner(
  worker: CockpitWorkerItem,
  width: number,
  palette: AnsiPalette,
  y = 0,
): { line: string; confirmRect: CockpitRect } {
  const safeWidth = Math.max(1, Math.floor(width))
  const wideActions = safeWidth >= 56
  const mediumActions = !wideActions && safeWidth >= 32
  const confirmPlain = wideActions ? '[y] Stop' : '[y/N]'
  const cancelPlain = wideActions ? ' · [n/Esc] Cancel' : mediumActions ? ' Stop · Esc' : ''
  const actionsPlain = `${confirmPlain}${cancelPlain}`
  const actionsWidth = visibleWidth(actionsPlain)

  const actionsStyled = palette.enabled
    ? `${palette.boldCoral(confirmPlain)}${cancelPlain ? palette.slate(cancelPlain) : ''}`
    : actionsPlain

  if (actionsWidth >= safeWidth) {
    const clippedActions = truncateToWidth(actionsStyled, safeWidth, '')
    return {
      line: clippedActions,
      confirmRect: { x: 0, y, width: Math.min(safeWidth, visibleWidth(confirmPlain)), height: 1 },
    }
  }

  const leftBudget = Math.max(0, safeWidth - actionsWidth - 2)
  const prefixPlain = palette.enabled ? '▲ ' : '! '
  const prefixStyled = palette.enabled ? `${palette.boldAmber('▲')} ` : '! '
  const bodyBudget = Math.max(0, leftBudget - visibleWidth(prefixPlain))

  const fullPrompt = `Stop worker ${worker.taskKey} (${worker.host}:${worker.target})? [y/N]`
  const basePrompt = `Stop worker ${worker.taskKey} (${worker.host}:${worker.target})?`
  const shortPrompt = `Stop ${worker.taskKey} (${worker.host}:${worker.target})?`
  let chosenPlain = ''
  if (bodyBudget > 0) {
    if (wideActions && visibleWidth(fullPrompt) <= bodyBudget) {
      chosenPlain = fullPrompt
    } else if (wideActions && visibleWidth(basePrompt) <= bodyBudget) {
      chosenPlain = basePrompt
    } else {
      const candidate = wideActions ? basePrompt : shortPrompt
      chosenPlain = truncateText(candidate, bodyBudget)
    }
  }

  const leftStyled =
    bodyBudget > 0
      ? `${prefixStyled}${palette.enabled ? palette.amber(chosenPlain) : chosenPlain}`
      : ''
  const leftWidth = visibleWidth(leftStyled)
  const gap = Math.max(1, safeWidth - leftWidth - actionsWidth)
  const actionsX = leftWidth + gap
  return {
    line: `${leftStyled}${' '.repeat(gap)}${actionsStyled}`,
    confirmRect: { x: actionsX, y, width: visibleWidth(confirmPlain), height: 1 },
  }
}

function formatShortWorktreePath(worktreePath: string): string {
  const marker = '.supersonic/worktrees/'
  const idx = worktreePath.indexOf(marker)
  return idx >= 0 ? worktreePath.slice(idx) : worktreePath
}

function renderConfirmTakeoverBanner(
  worker: CockpitWorkerItem,
  width: number,
  palette: AnsiPalette,
  y = 0,
  warning?: string | null,
): { line: string; confirmRect: CockpitRect } {
  const safeWidth = Math.max(1, Math.floor(width))
  const wideActions = safeWidth >= 68
  const mediumActions = !wideActions && safeWidth >= 46
  const confirmPlain = wideActions ? '[y] Take over' : mediumActions ? '[y] Take over' : '[y/N]'
  const cancelPlain = wideActions ? ' · [n/Esc] Cancel' : mediumActions ? ' · Esc' : ''
  const actionsPlain = `${confirmPlain}${cancelPlain}`
  const actionsWidth = visibleWidth(actionsPlain)

  const actionsStyled = palette.enabled
    ? `${palette.boldOrange(confirmPlain)}${cancelPlain ? palette.slate(cancelPlain) : ''}`
    : actionsPlain

  if (actionsWidth >= safeWidth) {
    const clippedActions = truncateToWidth(actionsStyled, safeWidth, '')
    return {
      line: clippedActions,
      confirmRect: { x: 0, y, width: Math.min(safeWidth, visibleWidth(confirmPlain)), height: 1 },
    }
  }

  const leftBudget = Math.max(0, safeWidth - actionsWidth - 2)
  const prefixPlain = palette.enabled ? '▲ ' : '! '
  const prefixStyled = palette.enabled ? `${palette.boldAmber('▲')} ` : '! '
  const bodyBudget = Math.max(0, leftBudget - visibleWidth(prefixPlain))

  const shortWorktree = formatShortWorktreePath(worker.worktreePath)
  const fullPrompt = warning
    ? `Stop ${worker.taskKey} & take over? (${warning}) [y/N]`
    : `Stop headless run and take over interactively in ${shortWorktree}? [y/N]`
  const basePrompt = warning
    ? `Stop ${worker.taskKey} & take over? (${warning})`
    : `Stop headless run and take over in ${shortWorktree}?`
  const mediumPrompt = warning
    ? `Stop ${worker.taskKey} & take over (safe fallback)?`
    : `Stop ${worker.taskKey} & take over in ${shortWorktree}?`
  const compactPrompt = warning
    ? `Stop ${worker.taskKey} (safe fallback)?`
    : `Stop ${worker.taskKey} & take over?`

  let chosenPlain = ''
  if (bodyBudget > 0) {
    if (wideActions && visibleWidth(fullPrompt) <= bodyBudget) {
      chosenPlain = fullPrompt
    } else if (visibleWidth(basePrompt) <= bodyBudget) {
      chosenPlain = basePrompt
    } else if (visibleWidth(mediumPrompt) <= bodyBudget) {
      chosenPlain = mediumPrompt
    } else {
      chosenPlain = truncateText(compactPrompt, bodyBudget)
    }
  }

  const leftStyled =
    bodyBudget > 0
      ? `${prefixStyled}${palette.enabled ? palette.amber(chosenPlain) : chosenPlain}`
      : ''
  const leftWidth = visibleWidth(leftStyled)
  const gap = Math.max(1, safeWidth - leftWidth - actionsWidth)
  const actionsX = leftWidth + gap
  return {
    line: `${leftStyled}${' '.repeat(gap)}${actionsStyled}`,
    confirmRect: { x: actionsX, y, width: visibleWidth(confirmPlain), height: 1 },
  }
}

function renderStatusToast(
  state: CockpitState,
  width: number,
  palette: AnsiPalette,
  footerUpdateNotice: CockpitUpdateNotice | null = null,
): string {
  if (state.confirmTakeoverWorker) {
    return renderConfirmTakeoverBanner(
      state.confirmTakeoverWorker,
      width,
      palette,
      0,
      state.confirmTakeoverWarning,
    ).line
  }
  if (state.confirmStopWorker) {
    return renderConfirmStopBanner(state.confirmStopWorker, width, palette).line
  }
  const msg = state.statusMessage

  const badge =
    footerUpdateNotice !== null
      ? selectUpdateBadgeForBudget(footerUpdateNotice, Math.max(0, width - 16), palette)
      : null
  const badgeWidth = badge ? visibleLength(badge) : 0
  const leftBudget = badge ? Math.max(8, width - badgeWidth - 2) : width

  const formatLeft = (): string => {
    if (!palette.enabled) {
      return truncateText(msg, leftBudget)
    }

    const lower = stripAnsi(msg).toLowerCase()
    const isError =
      state.connectionMode === 'revoked' ||
      lower.includes('failed') ||
      lower.includes('error') ||
      lower.includes('revoked')
    const isWarn =
      Boolean(state.confirmStopWorker) ||
      state.connectionMode === 'reconnecting' ||
      lower.includes('reconnecting') ||
      lower.includes('unconfigured') ||
      lower.includes('human-gated') ||
      lower.includes('no task') ||
      lower.includes('refreshing') ||
      lower.includes('stopping')
    const isActive =
      lower.includes('refreshed') ||
      lower.includes('launched') ||
      lower.includes('started') ||
      lower.includes('returned from') ||
      lower.includes('opening') ||
      lower.includes('open in browser') ||
      lower.includes('copied')

    const prefixWidth = 2
    const bodyBudget = Math.max(1, leftBudget - prefixWidth)
    const clipped = truncateText(msg, bodyBudget)

    if (isError) {
      return `${palette.boldCoral('✖')} ${palette.coral(clipped)}`
    }
    if (isWarn) {
      return `${palette.boldAmber('▲')} ${palette.amber(clipped)}`
    }
    if (isActive) {
      return `${palette.teal('●')} ${palette.paper(clipped)}`
    }
    return `${palette.slate('·')} ${palette.slate(clipped)}`
  }

  const left = formatLeft()
  if (!badge) {
    return left
  }
  const gap = Math.max(1, width - visibleLength(left) - badgeWidth)
  return `${left}${' '.repeat(gap)}${badge}`
}

function formatWorkerLocation(worker: CockpitWorkerItem): string {
  const log = worker.logPath ?? worker.target
  const marker = '.supersonic/runs/'
  const idx = log.indexOf(marker)
  return idx >= 0 ? log.slice(idx) : log
}

function renderRunnerHeaderStrip(state: CockpitState, width: number, palette: AnsiPalette): string {
  const filtered = getFilteredWorkersViewData(state)
  const isMultiBoard = filtered.isMultiBoard
  const statusPlain = state.runnerEnabled
    ? palette.enabled
      ? '● Runner ON'
      : '[ON] Runner'
    : palette.enabled
      ? '○ Runner OFF'
      : '[OFF] Runner'
  const statusStyled = state.runnerEnabled
    ? palette.boldTeal(statusPlain)
    : palette.slate(statusPlain)

  // Global concurrency cap usage across all watched boards (e.g. `2/3 global`)
  const totalActiveGlobal = state.workers.filter((w) => w.state === 'working').length
  let globalCapStyled = ''
  if (state.globalMaxConcurrency !== undefined && state.globalMaxConcurrency !== null) {
    const capText = `${String(totalActiveGlobal)}/${String(state.globalMaxConcurrency)} global`
    const atCap = totalActiveGlobal >= state.globalMaxConcurrency
    const capRendered = !palette.enabled
      ? `[${capText}]`
      : atCap
        ? palette.boldAmber(capText)
        : totalActiveGlobal > 0
          ? palette.tealHi(capText)
          : palette.slate(capText)
    globalCapStyled = `${palette.border(' · ')}${capRendered}`
  }

  const pausedCompositeSet = new Set(state.pausedRoles.map((p) => `${p.boardId ?? ''}:${p.role}`))

  let slotsStyled = ''
  if (filtered.roleSlots.length > 0) {
    const parts = filtered.roleSlots.map((slot) => {
      const activeCount = state.workers.filter(
        (w) =>
          w.role === slot.role &&
          w.state === 'working' &&
          (!slot.boardId || !w.boardId || w.boardId === slot.boardId),
      ).length
      const effectiveActive = Math.max(slot.active, activeCount)
      const isPaused =
        pausedCompositeSet.has(`${slot.boardId ?? ''}:${slot.role}`) ||
        (!slot.boardId && state.pausedRoles.some((p) => p.role === slot.role))
      const roleLabel =
        isMultiBoard && slot.boardKey ? `${slot.boardKey} · ${slot.role}` : slot.role
      const ratio = `${String(effectiveActive)}/${String(slot.max)}`
      if (!palette.enabled) {
        return isPaused ? `${roleLabel} ${ratio} [PAUSED]` : `${roleLabel} ${ratio}`
      }
      const roleStyled = isPaused
        ? palette.boldAmber(`${roleLabel} ${ratio} ▲`)
        : effectiveActive > 0
          ? `${palette.paper(roleLabel)} ${palette.tealHi(ratio)}`
          : `${palette.slate(roleLabel)} ${palette.slate(ratio)}`
      return roleStyled
    })
    slotsStyled = `${palette.border(' · ')}${parts.join(palette.border(' · '))}`
  } else if (!state.runnerConfigured) {
    const hint = width >= 72 ? 'No roles configured — press R or C' : 'Unconfigured (R/C)'
    slotsStyled = `${palette.border(' · ')}${palette.amber(hint)}`
  }

  const rightHints =
    width >= 82
      ? palette.enabled
        ? `${palette.boldPaper('R')} ${palette.slate('toggle')}  ${palette.boldPaper('C')} ${palette.slate('config')}`
        : '[R] toggle  [C] config'
      : width >= 54
        ? palette.enabled
          ? `${palette.boldPaper('R')}/${palette.boldPaper('C')}`
          : '[R/C]'
        : ''

  const leftFull = `${statusStyled}${globalCapStyled}${slotsStyled}`
  if (rightHints && visibleLength(leftFull) + 2 + visibleLength(rightHints) <= width) {
    const gap = width - visibleLength(leftFull) - visibleLength(rightHints)
    return `${leftFull}${' '.repeat(gap)}${rightHints}`
  }

  return padRightVisible(truncateText(leftFull, width), width)
}

function renderWorkersBoardFilterStrip(params: {
  state: CockpitState
  width: number
  palette: AnsiPalette
  y: number
}): { line: string; tabs: CockpitWorkersBoardFilterHitTarget[] } {
  const { state, width, palette, y } = params
  const filtered = getFilteredWorkersViewData(state)
  const totalActive = state.workers.filter((w) => w.state === 'working').length

  const pills: Array<{ boardId: string | null; label: string; count: number }> = [
    { boardId: null, label: 'All', count: totalActive },
    ...filtered.filterBoards.map((b) => ({
      boardId: b.id,
      label: b.key,
      count: b.activeCount,
    })),
  ]

  const prefixPlain = 'Boards: '
  const prefixW = visibleLength(prefixPlain)
  const prefixStyled = palette.slate(prefixPlain)
  const rightHintPlain = width >= 62 ? '[b] filter' : ''
  const rightHintStyled = rightHintPlain ? palette.slate(rightHintPlain) : ''
  const rightReserved = rightHintPlain ? visibleLength(rightHintPlain) + 2 : 0
  const maxLeftWidth = Math.max(12, width - rightReserved)
  const pillsBudget = Math.max(4, maxLeftWidth - prefixW)

  const formattedPills = pills.map((pill) => {
    const isActive = filtered.activeFilterId === pill.boardId
    const countSuffix = pill.count > 0 ? ` ${String(pill.count)}` : ''
    const plain = !palette.enabled
      ? isActive
        ? `[${pill.label}${countSuffix}]`
        : `${pill.label}${countSuffix}`
      : isActive
        ? `▸ ${pill.label}${countSuffix}`
        : `${pill.label}${countSuffix}`
    const styled = !palette.enabled
      ? plain
      : isActive
        ? `${palette.boldOrange('▸')} ${palette.underline(palette.boldPaper(pill.label))}${countSuffix ? palette.boldTeal(countSuffix) : ''}`
        : `${palette.slate(pill.label)}${countSuffix ? palette.teal(countSuffix) : ''}`
    return {
      boardId: pill.boardId,
      isActive,
      styled,
      width: visibleLength(plain),
    }
  })

  const sep = '  '
  const sepW = 2
  const totalPillsWidth =
    formattedPills.reduce((sum, p) => sum + p.width, 0) +
    Math.max(0, formattedPills.length - 1) * sepW

  const tabs: CockpitWorkersBoardFilterHitTarget[] = []
  let pillsPart: string

  if (totalPillsWidth <= pillsBudget) {
    let cursorX = prefixW
    for (const pill of formattedPills) {
      tabs.push({
        boardId: pill.boardId,
        rect: { x: cursorX, y, width: pill.width, height: 1 },
      })
      cursorX += pill.width + sepW
    }
    pillsPart = formattedPills.map((p) => p.styled).join(sep)
  } else {
    // Horizontally scrollable window anchored around the active filter pill (matching renderBoardTabStrip)
    const activeIdx = Math.max(
      0,
      formattedPills.findIndex((p) => p.isActive),
    )
    let start = activeIdx
    let end = activeIdx
    const activePill = formattedPills[activeIdx]!
    const indW = 2 // "‹ " or " ›"
    let used = activePill.width

    const canExpand = (candIdx: number): boolean => {
      const cand = formattedPills[candIdx]
      if (!cand) {
        return false
      }
      const nextStart = Math.min(start, candIdx)
      const nextEnd = Math.max(end, candIdx)
      const leftInd = nextStart > 0 ? indW : 0
      const rightInd = nextEnd < formattedPills.length - 1 ? indW : 0
      return used + sepW + cand.width + leftInd + rightInd <= pillsBudget
    }

    let progressed = true
    while (progressed) {
      progressed = false
      if (end + 1 < formattedPills.length && canExpand(end + 1)) {
        end += 1
        used += sepW + formattedPills[end]!.width
        progressed = true
      }
      if (start - 1 >= 0 && canExpand(start - 1)) {
        start -= 1
        used += sepW + formattedPills[start]!.width
        progressed = true
      }
    }

    const leftMark = start > 0 ? palette.slate('‹ ') : ''
    const rightMark = end < formattedPills.length - 1 ? palette.slate(' ›') : ''
    const maxX = Math.min(width, maxLeftWidth)
    let cursorX = prefixW + (start > 0 ? indW : 0)
    for (let i = start; i <= end; i++) {
      const pill = formattedPills[i]!
      if (cursorX >= maxX) {
        break
      }
      const clampedW = Math.max(1, Math.min(pill.width, maxX - cursorX))
      tabs.push({
        boardId: pill.boardId,
        rect: { x: cursorX, y, width: clampedW, height: 1 },
      })
      cursorX += pill.width + sepW
    }
    const rawWindow = `${leftMark}${formattedPills
      .slice(start, end + 1)
      .map((p) => p.styled)
      .join(sep)}${rightMark}`
    pillsPart =
      visibleLength(rawWindow) > pillsBudget
        ? truncateToWidth(rawWindow, pillsBudget, '…')
        : rawWindow
  }

  const leftLine = `${prefixStyled}${pillsPart}`
  if (rightHintStyled && visibleLength(leftLine) + 2 + visibleLength(rightHintPlain) <= width) {
    const gap = width - visibleLength(leftLine) - visibleLength(rightHintPlain)
    return { line: `${leftLine}${' '.repeat(gap)}${rightHintStyled}`, tabs }
  }
  const clampedLeft =
    visibleLength(leftLine) > width ? truncateToWidth(leftLine, width, '…') : leftLine
  return { line: padRightVisible(clampedLeft, width), tabs }
}

function renderActiveWorkerRow(params: {
  worker: CockpitWorkerItem
  selected: boolean
  width: number
  palette: AnsiPalette
  leaseExpiry?: LeaseExpiryInfo | null
  repeatCount?: number
  omitLocation?: boolean
}): string {
  const { worker, selected, width, palette, leaseExpiry, repeatCount = 1 } = params
  const compact = width < 64
  const omitLocation = params.omitLocation ?? compact
  const leaseExpired = worker.state === 'working' && Boolean(leaseExpiry?.expired)
  const badge = formatWorkerStateBadge(worker, compact, { leaseExpired })
  const markerPlain = selected ? (palette.enabled ? '▸ ' : '> ') : '  '
  const markerStyled = selected && palette.enabled ? palette.boldOrange('▸ ') : markerPlain

  const dotStyled = !palette.enabled
    ? badge.kind === 'running'
      ? '*'
      : badge.kind === 'waiting'
        ? 'o'
        : badge.kind === 'attention' || badge.kind === 'expired'
          ? '!'
          : '+'
    : badge.kind === 'running'
      ? palette.teal('●')
      : badge.kind === 'waiting'
        ? palette.amber('○')
        : badge.kind === 'expired'
          ? palette.boldCoral('✖')
          : badge.kind === 'attention'
            ? palette.boldAmber('▲')
            : palette.slate('✓')

  const keyStyled = !palette.enabled
    ? worker.taskKey
    : selected
      ? palette.boldOrange(worker.taskKey)
      : palette.boldPaper(worker.taskKey)

  const badgeText = `[${badge.label}]`
  const badgeStyled = !palette.enabled
    ? badgeText
    : badge.kind === 'running'
      ? palette.teal(badgeText)
      : badge.kind === 'waiting'
        ? palette.amber(badgeText)
        : badge.kind === 'expired'
          ? palette.boldCoral(badgeText)
          : badge.kind === 'attention'
            ? palette.boldAmber(badgeText)
            : palette.slate(badgeText)

  const promptReason =
    worker.attentionReason && worker.attentionReason !== 'blocked'
      ? worker.attentionReason
      : worker.summary && worker.state !== 'working'
        ? worker.summary
        : undefined
  const roleAgent = compact ? worker.role : `${worker.role} · ${worker.agent}`
  const repeatPlain = repeatCount > 1 ? ` ×${String(repeatCount)}` : ''
  const repeatStyled = repeatPlain
    ? badge.kind === 'attention'
      ? palette.boldAmber(repeatPlain)
      : palette.slate(repeatPlain)
    : ''
  const leftCore = `${dotStyled} ${keyStyled} ${badgeStyled}`
  const reasonStyled = badge.kind === 'attention' ? palette.amber : palette.slate
  const bodyBase = promptReason
    ? width >= 84
      ? `${leftCore} ${palette.slate(roleAgent)}${repeatStyled} ${reasonStyled(`· ${promptReason}`)}`
      : !compact
        ? `${leftCore} ${palette.slate(worker.role)}${repeatStyled} ${reasonStyled(`· ${promptReason}`)}`
        : badge.kind === 'attention'
          ? `${leftCore} ${palette.slate(worker.role)}${repeatStyled} ${reasonStyled(`· ${promptReason}`)}`
          : `${leftCore} ${palette.slate(worker.role)}${repeatStyled}`
    : leaseExpired && leaseExpiry
      ? width >= 84
        ? `${leftCore} ${palette.slate(roleAgent)}${repeatStyled} ${palette.coral(`· ${leaseExpiry.relativeText}`)}`
        : `${leftCore} ${palette.coral(leaseExpiry.relativeText)}${repeatStyled}`
      : `${leftCore} ${palette.slate(roleAgent)}${repeatStyled}`

  const markerWidth = visibleLength(markerPlain)
  const bodyWidth = Math.max(0, width - markerWidth)
  const location = formatWorkerLocation(worker)
  const rightPad = palette.enabled ? 1 : 0
  const minLocationBudget = location.startsWith('.supersonic/') ? 22 : 10
  // On narrow viewports (< 64 cols), omit the redundant .supersonic/... path suffix so task key, status, and role stay legible.
  const maxRightBudget = omitLocation
    ? 0
    : Math.max(0, bodyWidth - visibleLength(bodyBase) - 2 - rightPad)

  let line: string
  if (maxRightBudget >= minLocationBudget) {
    const clippedLoc = truncateText(location, maxRightBudget)
    const locStyled = palette.slate(clippedLoc)
    const gap = Math.max(
      1,
      bodyWidth - visibleLength(bodyBase) - visibleLength(clippedLoc) - rightPad,
    )
    line = `${markerStyled}${bodyBase}${' '.repeat(gap)}${locStyled}${' '.repeat(rightPad)}`
  } else {
    line = `${markerStyled}${truncateText(bodyBase, bodyWidth)}`
  }

  if (selected && palette.enabled) {
    return palette.paintRowSurface(line, width)
  }
  return padRightVisible(line, width)
}

function renderPausedRoleRow(params: {
  paused: CockpitPausedRoleItem
  selected: boolean
  width: number
  palette: AnsiPalette
  rowY?: number
  showBoardPrefix?: boolean
}): { line: string; resumeRect?: CockpitRect } {
  const { paused, selected, width, palette, showBoardPrefix = false } = params
  const markerPlain = selected ? (palette.enabled ? '▸ ' : '> ') : '  '
  const markerStyled = selected && palette.enabled ? palette.boldOrange('▸ ') : markerPlain
  const icon = palette.enabled ? palette.boldAmber('▲') : '!'
  const roleDisplay =
    showBoardPrefix && paused.boardKey ? `${paused.boardKey} · ${paused.role}` : paused.role
  const roleStyled = palette.boldAmber(roleDisplay)
  const reasonLabel =
    paused.reason === 'crash_without_handoff' &&
    paused.exitCode !== undefined &&
    paused.exitCode !== null
      ? `crash (exit ${String(paused.exitCode)})`
      : paused.reason.replaceAll('_', ' ')
  const actionPlain = '[u] resume'
  const actionStyled = palette.enabled
    ? `${palette.amber('[')}${palette.boldPaper('u')}${palette.amber('] resume')}`
    : actionPlain
  const rightPad = palette.enabled ? 1 : 0

  const headBody = `${icon} ${roleStyled} ${palette.slate(`· ${paused.taskKey} · ${reasonLabel}`)}`
  const markerWidth = visibleLength(markerPlain)
  const wtBudget =
    width - markerWidth - visibleLength(headBody) - visibleLength(actionPlain) - 4 - rightPad

  let leftFull: string
  if (wtBudget >= 14) {
    const detailText = paused.lastStderrLine ?? paused.worktreePath
    const detailStyled = paused.lastStderrLine
      ? palette.coral(truncateText(detailText, wtBudget))
      : palette.slate(truncateText(detailText, wtBudget))
    leftFull = `${markerStyled}${headBody} ${detailStyled}`
  } else {
    const bodyBudget = Math.max(1, width - markerWidth - visibleLength(actionPlain) - 2 - rightPad)
    leftFull = `${markerStyled}${truncateText(headBody, bodyBudget)}`
  }

  let line: string
  let resumeRect: CockpitRect | undefined
  const actionWidth = visibleLength(actionPlain)
  if (visibleLength(leftFull) + 1 + actionWidth + rightPad <= width) {
    const gap = width - visibleLength(leftFull) - actionWidth - rightPad
    line = `${leftFull}${' '.repeat(gap)}${actionStyled}${' '.repeat(rightPad)}`
    if (params.rowY !== undefined) {
      resumeRect = {
        x: width - actionWidth - rightPad,
        y: params.rowY,
        width: actionWidth,
        height: 1,
      }
    }
  } else {
    line = truncateText(leftFull, width)
  }

  const styledLine = palette.enabled
    ? selected
      ? palette.paintRowSurface(line, width)
      : palette.paintAmberSurface(line, width)
    : padRightVisible(line, width)
  return { line: styledLine, ...(resumeRect ? { resumeRect } : {}) }
}

function formatActivityIcon(
  level: CockpitRunnerActivityEntry['level'],
  palette: AnsiPalette,
): string {
  if (!palette.enabled) {
    return level === 'error' ? 'x' : level === 'warn' ? '!' : level === 'success' ? '*' : '-'
  }
  return level === 'error'
    ? palette.boldCoral('✖')
    : level === 'warn'
      ? palette.boldAmber('▲')
      : level === 'success'
        ? palette.teal('●')
        : palette.slate('·')
}

function styleActivityText(
  text: string,
  level: CockpitRunnerActivityEntry['level'],
  palette: AnsiPalette,
): string {
  return level === 'error'
    ? palette.coral(text)
    : level === 'warn'
      ? palette.amber(text)
      : level === 'success'
        ? palette.paper(text)
        : palette.slate(text)
}

function styleActivityCountBadge(
  countPlain: string,
  level: CockpitRunnerActivityEntry['level'],
  palette: AnsiPalette,
): string {
  if (!palette.enabled) {
    return countPlain
  }
  return level === 'error'
    ? palette.boldCoral(countPlain)
    : level === 'warn'
      ? palette.boldAmber(countPlain)
      : level === 'success'
        ? palette.teal(countPlain)
        : palette.slate(countPlain)
}

const ACTIVITY_TICKET_KEY_RE = /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/

function formatCompactActivityMessage(message: string, maxWidth: number): string {
  let concise = message
  let match: RegExpExecArray | null

  if ((match = /^Removed clean worktree for ([A-Z][A-Z0-9]{1,9}-\d+)\b.*$/i.exec(message))) {
    concise = `${match[1]!} worktree cleaned`
  } else if (
    (match = /^Completed handoff for ([A-Z][A-Z0-9]{1,9}-\d+)\s*\(([^)]+)\).*$/i.exec(message))
  ) {
    concise = `${match[1]!} handed off (${match[2]!})`
  } else if ((match = /^Completed handoff for ([A-Z][A-Z0-9]{1,9}-\d+)\b.*$/i.exec(message))) {
    concise = `${match[1]!} handed off`
  } else if (
    (match = /^Preserved worktree for ([A-Z][A-Z0-9]{1,9}-\d+)\s*\(([^)]+)\).*$/i.exec(message))
  ) {
    concise = `${match[1]!} worktree kept (${match[2]!})`
  } else if ((match = /^Preserved worktree for ([A-Z][A-Z0-9]{1,9}-\d+)\b.*$/i.exec(message))) {
    concise = `${match[1]!} worktree kept`
  } else if ((match = /^Stopped worker for ([A-Z][A-Z0-9]{1,9}-\d+)\b.*$/i.exec(message))) {
    concise = `${match[1]!} worker stopped`
  } else if (
    (match = /^Paused role "([^"]+)" \(([^)]+)\) for ([A-Z][A-Z0-9]{1,9}-\d+)\b.*$/i.exec(message))
  ) {
    const detail = match[2]!
      .replace('crash_without_handoff', 'crash')
      .replace('exit_without_handoff', 'no handoff')
    concise = `${match[3]!} paused ${match[1]!} (${detail})`
  } else if (
    (match = /^Worker for ([A-Z][A-Z0-9]{1,9}-\d+) exited without claiming \(task blocked.*$/i.exec(
      message,
    ))
  ) {
    concise = `${match[1]!} blocked`
  } else if (
    (match = /^Worker for ([A-Z][A-Z0-9]{1,9}-\d+) exited without claiming or handing off.*$/i.exec(
      message,
    ))
  ) {
    concise = `${match[1]!} exited unclaimed`
  } else if (
    (match = /^Task ([A-Z][A-Z0-9]{1,9}-\d+) already claimed by another worker.*$/i.exec(message))
  ) {
    concise = `${match[1]!} already claimed`
  } else if (
    (match = /^Warning:\s*circuit breaker tripped for ([A-Z][A-Z0-9]{1,9}-\d+)\b.*$/i.exec(message))
  ) {
    concise = `${match[1]!} circuit breaker tripped`
  } else if (
    (match =
      /^Warning:\s*could not verify post-exit task state for ([A-Z][A-Z0-9]{1,9}-\d+)\b.*$/i.exec(
        message,
      ))
  ) {
    concise = `${match[1]!} post-exit check failed`
  }

  if (visibleLength(concise) <= maxWidth) {
    return concise
  }

  const clipped = truncateText(concise, maxWidth)
  const keyMatch = ACTIVITY_TICKET_KEY_RE.exec(concise)
  if (keyMatch && !clipped.includes(keyMatch[1]!)) {
    const key = keyMatch[1]!
    const rest = concise
      .replace(new RegExp(`\\s*(?:for|on)\\s+${key}\\b`, 'i'), '')
      .replace(new RegExp(`\\b${key}\\b`), '')
      .replace(/\s{2,}/g, ' ')
      .replace(/^\s*[:·-]\s*/, '')
      .trim()
    const hoisted = rest.length > 0 ? `${key} · ${rest}` : key
    return truncateText(hoisted, maxWidth)
  }

  return clipped
}

function formatActivityMessageWithBoardPrefix(
  entry: CockpitRunnerActivityEntry,
  showBoardPrefix: boolean,
): string {
  if (!showBoardPrefix || !entry.boardKey) {
    return entry.message
  }
  const key = entry.boardKey.trim()
  if (!key) {
    return entry.message
  }
  const trimmed = entry.message.trimStart()
  if (
    trimmed.startsWith(`${key} ·`) ||
    trimmed.startsWith(`${key}-`) ||
    trimmed.startsWith(`${key} `)
  ) {
    return entry.message
  }
  return `${key} · ${entry.message}`
}

function renderCollapsedActivityLine(
  entry: CockpitRunnerActivityEntry,
  width: number,
  palette: AnsiPalette,
  showBoardPrefix = false,
): string {
  const compact = width < 64
  const icon = formatActivityIcon(entry.level, palette)
  const displayTs =
    compact && /^\d{2}:\d{2}:\d{2}$/.test(entry.timestamp)
      ? entry.timestamp.slice(0, 5)
      : entry.timestamp
  const tsSep = compact ? ' ' : '  '
  const prefixPlain = `${displayTs}${tsSep}x `
  const countPlain = (entry.count ?? 1) > 1 ? ` ×${String(entry.count)}` : ''
  const msgBudget = Math.max(1, width - prefixPlain.length - visibleLength(countPlain))
  const displayMessage = formatActivityMessageWithBoardPrefix(entry, showBoardPrefix)
  const clipped = compact
    ? formatCompactActivityMessage(displayMessage, msgBudget)
    : truncateText(displayMessage, msgBudget)
  const msgStyled = styleActivityText(clipped, entry.level, palette)
  const countStyled = countPlain ? styleActivityCountBadge(countPlain, entry.level, palette) : ''
  return padRightVisible(
    `${palette.slate(displayTs)}${tsSep}${icon} ${msgStyled}${countStyled}`,
    width,
  )
}

function renderExpandedActivityLines(
  entry: CockpitRunnerActivityEntry,
  width: number,
  maxLines: number,
  palette: AnsiPalette,
  showBoardPrefix = false,
): string[] {
  const icon = formatActivityIcon(entry.level, palette)
  const marker = palette.enabled ? palette.boldOrange('▸ ') : '> '
  const prefixPlain = `> ${entry.timestamp}  x `
  const textBudget = Math.max(1, width - prefixPlain.length)
  const countPlain = (entry.count ?? 1) > 1 ? ` (×${String(entry.count)})` : ''
  const fullMessage = `${formatActivityMessageWithBoardPrefix(entry, showBoardPrefix)}${countPlain}`
  const wrapped = wrapText(fullMessage, textBudget, Math.max(1, maxLines))
  const indent = ' '.repeat(Math.min(Math.max(0, width - 1), prefixPlain.length))
  const out: string[] = []
  for (let i = 0; i < wrapped.length; i++) {
    const chunk = wrapped[i]!
    const styledChunk = styleActivityText(chunk, entry.level, palette)
    const rawLine =
      i === 0
        ? `${marker}${palette.slate(entry.timestamp)}  ${icon} ${styledChunk}`
        : `${indent}${styledChunk}`
    out.push(
      palette.enabled ? palette.paintRowSurface(rawLine, width) : padRightVisible(rawLine, width),
    )
  }
  return out
}

function renderActivityLogPane(params: {
  state: CockpitState
  width: number
  height: number
  palette: AnsiPalette
  originY?: number
}): {
  title: string
  meta: string
  lines: string[]
  maxScrollOffset: number
  rows?: CockpitRowHitTarget[]
} {
  const { state, width, height, palette } = params
  const originY = params.originY ?? 0
  const lines: string[] = []
  if (height <= 0) {
    return { title: 'Activity Log', meta: '', lines, maxScrollOffset: 0 }
  }

  if (state.activeWorkerLog) {
    const view = state.activeWorkerLog
    const total = view.lines.length
    const maxScroll = Math.max(0, total - height)
    const scroll = Math.max(0, Math.min(maxScroll, view.scroll))
    const end = Math.max(0, total - scroll)
    const start = Math.max(0, end - height)
    const visible = view.lines.slice(start, end)

    const topInset = hasEmptyStateTopInset(height)
    const msgMaxLines = Math.max(1, height - (topInset ? 1 : 0))
    if (view.error) {
      if (topInset) {
        lines.push(' '.repeat(width))
      }
      const wrapped = wrapText(
        `Output unavailable: ${view.error}`,
        Math.max(1, width - 2),
        msgMaxLines,
      )
      for (const wLine of wrapped) {
        lines.push(padRightVisible(`  ${palette.coral(wLine)}`, width))
      }
    } else if (view.loading && visible.length === 0) {
      if (topInset) {
        lines.push(' '.repeat(width))
      }
      lines.push(
        padRightVisible(
          `  ${palette.slate(truncateText('Loading live worker output… (Esc back)', width - 2))}`,
          width,
        ),
      )
    } else if (visible.length === 0) {
      if (topInset) {
        lines.push(' '.repeat(width))
      }
      const emptyHint = 'Waiting for worker output… (Esc back)'
      const wrapped = wrapText(emptyHint, Math.max(1, width - 2), msgMaxLines)
      for (const wLine of wrapped) {
        lines.push(padRightVisible(`  ${palette.slate(wLine)}`, width))
      }
    } else {
      for (const rawLine of visible) {
        lines.push(padRightVisible(palette.paper(truncateText(rawLine, width)), width))
      }
    }
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    const host = view.host ?? 'headless'
    const rawTarget = view.target ?? view.logPath
    const marker = '.supersonic/runs/'
    const markerIdx = rawTarget.indexOf(marker)
    const displayTarget =
      host === 'headless' && markerIdx >= 0 ? rawTarget.slice(markerIdx) : rawTarget
    const liveBadge = view.live === false ? 'EXITED' : 'LIVE'
    const isFollowing = (view.followBottom ?? scroll === 0) && scroll === 0
    const meta = !isFollowing
      ? width >= 62
        ? 'paused · ↓ bottom (G)'
        : 'paused · G ↓'
      : width >= 44
        ? 'Esc back'
        : 'Esc'
    const fullTitle = `Worker Output · ${view.taskKey} (${host}:${displayTarget}) · ${liveBadge}`
    const compactTitle = `Worker Output · ${view.taskKey} · ${liveBadge}`
    const title =
      visibleLength(fullTitle) + visibleLength(meta) + 8 <= width ? fullTitle : compactTitle
    return {
      title,
      meta,
      lines,
      maxScrollOffset: maxScroll,
    }
  }

  const filteredFleet = getFilteredWorkersViewData(state)
  const entries = filteredFleet.runnerActivity
  const showBoardPrefix = filteredFleet.isMultiBoard
  const total = entries.length
  const maxScroll = Math.max(0, total - height)
  const rows: CockpitRowHitTarget[] = []

  if (total === 0) {
    const emptyMsg =
      filteredFleet.activeFilterBoard !== null
        ? `No runner activity for ${filteredFleet.activeFilterBoard.key} yet.`
        : width >= 48
          ? 'Runner activity (claims, handoffs, blocks, pauses) appears here.'
          : 'No runner activity yet.'
    const topInset = hasEmptyStateTopInset(height)
    if (topInset) {
      lines.push(' '.repeat(width))
    }
    const wrapped = wrapText(
      emptyMsg,
      Math.max(1, width - 2),
      Math.max(1, height - (topInset ? 1 : 0)),
    )
    for (const wLine of wrapped) {
      lines.push(padRightVisible(`  ${palette.slate(wLine)}`, width))
    }
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    return { title: 'Activity Log', meta: '0', lines, maxScrollOffset: 0, rows }
  }

  if (state.expandedActivityIndex != null) {
    const expandedIdx = Math.max(0, Math.min(total - 1, state.expandedActivityIndex))
    const expandedEntry = entries[expandedIdx]!
    const expandedLines = renderExpandedActivityLines(
      expandedEntry,
      width,
      height,
      palette,
      showBoardPrefix,
    )
    const remainingBudget = Math.max(0, height - expandedLines.length)
    const beforeCount = Math.min(expandedIdx, Math.ceil(remainingBudget / 2))
    const afterCount = Math.min(total - 1 - expandedIdx, remainingBudget - beforeCount)
    const extraBefore = Math.min(
      expandedIdx - beforeCount,
      remainingBudget - beforeCount - afterCount,
    )
    const startIdx = expandedIdx - beforeCount - extraBefore
    const endIdx = expandedIdx + afterCount

    for (let i = startIdx; i < expandedIdx; i++) {
      rows.push({ y: originY + lines.length, index: i })
      lines.push(renderCollapsedActivityLine(entries[i]!, width, palette, showBoardPrefix))
    }
    for (const expLine of expandedLines) {
      rows.push({ y: originY + lines.length, index: expandedIdx })
      lines.push(expLine)
    }
    for (let i = expandedIdx + 1; i <= endIdx; i++) {
      rows.push({ y: originY + lines.length, index: i })
      lines.push(renderCollapsedActivityLine(entries[i]!, width, palette, showBoardPrefix))
    }
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    const meta =
      width >= 52
        ? `${String(expandedIdx + 1)}/${String(total)} · J/K · Esc`
        : `${String(expandedIdx + 1)}/${String(total)} · Esc`
    return { title: 'Activity Log', meta, lines, maxScrollOffset: maxScroll, rows }
  }

  const scroll = Math.max(0, Math.min(maxScroll, state.activityLogScroll))
  const end = Math.max(0, total - scroll)
  const start = Math.max(0, end - height)
  for (let i = start; i < end; i++) {
    rows.push({ y: originY + lines.length, index: i })
    lines.push(renderCollapsedActivityLine(entries[i]!, width, palette, showBoardPrefix))
  }

  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }

  const scrollArrows = `${start > 0 ? '▲' : ''}${end < total ? '▼' : ''}`
  const expandHint = width >= 36 ? ' · e expand' : ''
  const meta = `${String(total)}${scrollArrows ? ` ${scrollArrows}` : ''}${expandHint}`
  return { title: 'Activity Log', meta, lines, maxScrollOffset: maxScroll, rows }
}

const WORKERS_STACKED_MAX_RECENT_NARROW = 3
const WORKERS_STACKED_MAX_RECENT_MEDIUM = 4

function getEmptyActiveWorkersLines(state: CockpitState, width: number): string[] {
  const emptyMsg = state.runnerConfigured
    ? 'No active workers. Press R to start runner or x on a task.'
    : 'No active workers. Press R or C to configure runner roles.'
  return wrapText(emptyMsg, Math.max(1, width - 2), 2)
}

function renderWorkersLeftColumn(params: {
  state: CockpitState
  width: number
  height: number
  palette: AnsiPalette
  originY?: number
  nowMs?: number
  maxRecentRows?: number
  sectionSpacing?: boolean
  omitLocation?: boolean
}): {
  lines: string[]
  workerRows: CockpitWorkerRowHitTarget[]
  sectionRuleRowIndices: ReadonlySet<number>
} {
  const {
    state,
    width,
    height,
    palette,
    nowMs,
    maxRecentRows,
    sectionSpacing = true,
    omitLocation,
  } = params
  const originY = params.originY ?? 0
  const lines: string[] = []
  const workerRows: CockpitWorkerRowHitTarget[] = []
  const sectionRuleRowIndices = new Set<number>()
  if (height <= 0) {
    return { lines, workerRows, sectionRuleRowIndices }
  }

  const filteredFleet = getFilteredWorkersViewData(state)
  const workers = filteredFleet.workers
  const paused = filteredFleet.pausedRoles
  const recentEntries = filteredFleet.recentEntries
  const showBoardPrefix = filteredFleet.isMultiBoard
  const totalSelectable = workers.length + paused.length + recentEntries.length
  const selectedIdx = Math.max(
    0,
    Math.min(Math.max(0, totalSelectable - 1), state.selectedWorkerIndex),
  )

  const emptyActiveLines = workers.length === 0 ? getEmptyActiveWorkersLines(state, width) : []
  const desiredPausedBody = paused.length
  const desiredRecentBody =
    maxRecentRows !== undefined
      ? Math.min(recentEntries.length, maxRecentRows)
      : recentEntries.length

  const showPaused = paused.length > 0 && height >= 4
  const minAfterPaused = 2 + (showPaused ? 2 : 0)
  const showRecent = recentEntries.length > 0 && height - minAfterPaused >= 2
  const emptyActiveTopInset =
    workers.length === 0 &&
    !showPaused &&
    !showRecent &&
    hasEmptyStateTopInset(Math.max(0, height - 1))
  const desiredActiveBody =
    workers.length === 0
      ? Math.max(1, emptyActiveLines.length + (emptyActiveTopInset ? 1 : 0))
      : workers.length

  const baseMin = 2 + (showPaused ? 2 : 0) + (showRecent ? 2 : 0)
  let spacerSlack = Math.max(0, height - baseMin)
  const usePausedSpacer = sectionSpacing && showPaused && spacerSlack >= 1
  if (usePausedSpacer) {
    spacerSlack -= 1
  }
  const useRecentSpacer = sectionSpacing && showRecent && spacerSlack >= 1
  if (useRecentSpacer) {
    spacerSlack -= 1
  }

  const totalHeaders = 1 + (showPaused ? 1 : 0) + (showRecent ? 1 : 0)
  const totalSpacers = (usePausedSpacer ? 1 : 0) + (useRecentSpacer ? 1 : 0)
  const bodyPool = Math.max(0, height - totalHeaders - totalSpacers)

  let workerRowsBudget = Math.min(bodyPool, 1)
  let pausedRowsBudget = showPaused ? Math.min(bodyPool - workerRowsBudget, 1) : 0
  let recentRowsBudget = showRecent
    ? Math.min(bodyPool - workerRowsBudget - pausedRowsBudget, 1)
    : 0
  let pool = Math.max(0, bodyPool - workerRowsBudget - pausedRowsBudget - recentRowsBudget)
  while (pool > 0) {
    let progressed = false
    if (workerRowsBudget < desiredActiveBody && pool > 0) {
      workerRowsBudget += 1
      pool -= 1
      progressed = true
    }
    if (showPaused && pausedRowsBudget < desiredPausedBody && pool > 0) {
      pausedRowsBudget += 1
      pool -= 1
      progressed = true
    }
    if (showRecent && recentRowsBudget < desiredRecentBody && pool > 0) {
      recentRowsBudget += 1
      pool -= 1
      progressed = true
    }
    if (!progressed) {
      break
    }
  }

  // Active workers header + rows
  const workerMeta =
    workers.length > 0
      ? `${String(workers.length)}${
          width >= 58
            ? ' · f log · a take over · s stop'
            : width >= 52
              ? ' · f log · a take over'
              : width >= 36
                ? ' · f log'
                : ''
        }`
      : '0'
  lines.push(renderRule(width, palette, 'Active Workers', workerMeta))

  if (workerRowsBudget > 0) {
    if (workers.length === 0) {
      let emitted = 0
      if (emptyActiveTopInset && workerRowsBudget >= 2) {
        lines.push(' '.repeat(width))
        emitted += 1
      }
      const wrapped = emptyActiveLines.slice(0, Math.max(0, workerRowsBudget - emitted))
      for (const wLine of wrapped) {
        lines.push(padRightVisible(`  ${palette.slate(wLine)}`, width))
        emitted += 1
      }
      for (let i = emitted; i < workerRowsBudget; i++) {
        lines.push(' '.repeat(width))
      }
    } else {
      const selectedWorkerOffset = selectedIdx < workers.length ? selectedIdx : 0
      let start = 0
      if (selectedWorkerOffset >= workerRowsBudget) {
        start = selectedWorkerOffset - workerRowsBudget + 1
      }
      const slice = workers.slice(start, start + workerRowsBudget)
      for (let i = 0; i < slice.length; i++) {
        const w = slice[i]!
        const rowY = originY + lines.length
        workerRows.push({
          y: rowY,
          index: start + i,
          kind: 'worker',
        })
        const matchingTask = state.snapshot.tasks.find((t) => t.id === w.taskId)
        const leaseExpiry = matchingTask?.expires_at
          ? getLeaseExpiryInfo(matchingTask.expires_at, nowMs)
          : null
        lines.push(
          renderActiveWorkerRow({
            worker: w,
            selected: start + i === selectedIdx,
            width,
            palette,
            leaseExpiry,
            ...(omitLocation !== undefined ? { omitLocation } : {}),
          }),
        )
      }
      for (let i = slice.length; i < workerRowsBudget; i++) {
        lines.push(' '.repeat(width))
      }
    }
  }

  // Paused roles section (always visible when paused roles exist, vertically windowed around selection)
  if (showPaused && lines.length < height) {
    if (usePausedSpacer && lines.length < height) {
      lines.push(' '.repeat(width))
    }
    const selectedPausedOffset =
      selectedIdx >= workers.length && selectedIdx < workers.length + paused.length
        ? selectedIdx - workers.length
        : 0
    let pausedStart = 0
    if (pausedRowsBudget > 0 && selectedPausedOffset >= pausedRowsBudget) {
      pausedStart = Math.min(
        Math.max(0, paused.length - pausedRowsBudget),
        selectedPausedOffset - pausedRowsBudget + 1,
      )
    }
    const pausedEnd = Math.min(paused.length, pausedStart + pausedRowsBudget)
    const pausedScrollArrows = `${pausedStart > 0 ? '▲' : ''}${pausedEnd < paused.length ? '▼' : ''}`
    const pausedMeta = `${String(paused.length)} · u resume${pausedScrollArrows ? ` ${pausedScrollArrows}` : ''}`
    sectionRuleRowIndices.add(lines.length)
    lines.push(renderRule(width, palette, 'Paused Roles', pausedMeta))
    for (let i = pausedStart; i < pausedEnd && lines.length < height; i++) {
      const p = paused[i]!
      const rowY = originY + lines.length
      const rendered = renderPausedRoleRow({
        paused: p,
        selected: workers.length + i === selectedIdx,
        width,
        palette,
        rowY,
        showBoardPrefix,
      })
      workerRows.push({
        y: rowY,
        index: workers.length + i,
        kind: 'paused',
        role: p.role,
        ...(p.boardId ? { boardId: p.boardId } : {}),
        ...(p.boardKey ? { boardKey: p.boardKey } : {}),
        ...(rendered.resumeRect ? { resumeRect: rendered.resumeRect } : {}),
      })
      lines.push(rendered.line)
    }
  }

  // Recently finished section (persisted runs from .supersonic/runs/)
  if (showRecent && lines.length < height) {
    if (useRecentSpacer && lines.length < height) {
      lines.push(' '.repeat(width))
    }
    const effectiveRecentRowsBudget = Math.min(
      recentRowsBudget,
      Math.max(0, height - lines.length - 1),
    )
    const recentBaseIdx = workers.length + paused.length
    const selectedRecentOffset = selectedIdx >= recentBaseIdx ? selectedIdx - recentBaseIdx : 0
    let recentStart = 0
    if (effectiveRecentRowsBudget > 0 && selectedRecentOffset >= effectiveRecentRowsBudget) {
      recentStart = Math.min(
        Math.max(0, recentEntries.length - effectiveRecentRowsBudget),
        selectedRecentOffset - effectiveRecentRowsBudget + 1,
      )
    }
    const recentEnd = Math.min(recentEntries.length, recentStart + effectiveRecentRowsBudget)
    const recentScrollArrows = `${recentStart > 0 ? '▲' : ''}${recentEnd < recentEntries.length ? '▼' : ''}`
    const recentMeta =
      width >= 38
        ? `${String(recentEntries.length)} · f log${recentScrollArrows ? ` ${recentScrollArrows}` : ''}`
        : `${String(recentEntries.length)}${recentScrollArrows ? ` ${recentScrollArrows}` : ''}`
    sectionRuleRowIndices.add(lines.length)
    lines.push(renderRule(width, palette, 'Recently finished', recentMeta))
    for (let i = recentStart; i < recentEnd && lines.length < height; i++) {
      const entry = recentEntries[i]!
      const rowY = originY + lines.length
      workerRows.push({
        y: rowY,
        index: recentBaseIdx + i,
        kind: 'recent',
      })
      lines.push(
        renderActiveWorkerRow({
          worker: entry.worker,
          selected: recentBaseIdx + i === selectedIdx,
          width,
          palette,
          repeatCount: entry.repeatCount,
          ...(omitLocation !== undefined ? { omitLocation } : {}),
        }),
      )
    }
  }

  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }
  return {
    lines: lines.slice(0, height),
    workerRows,
    sectionRuleRowIndices,
  }
}

function renderWorkersViewWithLayout(params: {
  state: CockpitState
  width: number
  viewportWidth?: number
  height: number
  palette: AnsiPalette
  originY?: number
  nowMs?: number
  allowTopSpacer?: boolean
}): {
  lines: string[]
  panes: CockpitScrollPaneHitTarget[]
  workersBoardFilterTabs: CockpitWorkersBoardFilterHitTarget[]
} {
  const { state, width, height, palette, nowMs } = params
  const originY = params.originY ?? 0
  const layoutWidth = params.viewportWidth ?? width
  const allowTopSpacer = params.allowTopSpacer ?? true
  const lines: string[] = []
  const panes: CockpitScrollPaneHitTarget[] = []
  let workersBoardFilterTabs: CockpitWorkersBoardFilterHitTarget[] = []
  if (height <= 0) {
    return { lines, panes, workersBoardFilterTabs }
  }

  const filteredFleet = getFilteredWorkersViewData(state)

  // 1. Runner ON/OFF + global cap + per-role concurrency header strip
  lines.push(renderRunnerHeaderStrip(state, width, palette))
  if (height === 1) {
    return { lines, panes, workersBoardFilterTabs }
  }

  // 1b. Multi-board lightweight filter strip (`All` vs individual watched board) when >1 board is watched
  if (filteredFleet.isMultiBoard && !state.activeWorkerLog && height >= 4) {
    const filterY = originY + lines.length
    const filterBar = renderWorkersBoardFilterStrip({
      state,
      width,
      palette,
      y: filterY,
    })
    lines.push(filterBar.line)
    workersBoardFilterTabs = filterBar.tabs
  }

  const headerRowsUsed = lines.length
  const afterRunner = height - headerRowsUsed
  if (afterRunner <= 0) {
    return { lines: lines.slice(0, height), panes, workersBoardFilterTabs }
  }

  if (layoutWidth >= 110 && afterRunner >= 4) {
    // Wide layout (e.g. 120x34, 140x40): side-by-side Active Workers / Paused Roles / Recently finished (left) + Activity / Worker Log (right)
    const hasTopSpacer = allowTopSpacer && afterRunner >= 6
    if (hasTopSpacer) {
      lines.push(' '.repeat(width))
    }
    const remaining = afterRunner - (hasTopSpacer ? 1 : 0)
    const contentOriginY = originY + headerRowsUsed + (hasTopSpacer ? 1 : 0)
    const leftWidth = Math.min(width - 28, Math.floor(layoutWidth * 0.54))
    const rightInnerWidth = width - leftWidth - 3

    const leftCol = renderWorkersLeftColumn({
      state,
      width: leftWidth,
      height: remaining,
      palette,
      originY: contentOriginY,
      sectionSpacing: true,
      omitLocation: false,
      ...(nowMs !== undefined ? { nowMs } : {}),
    })

    const logBodyHeight = Math.max(1, remaining - 1)
    const logPane = renderActivityLogPane({
      state,
      width: rightInnerWidth,
      height: logBodyHeight,
      palette,
      originY: contentOriginY + 1,
    })
    const rightHeader = renderRule(rightInnerWidth, palette, logPane.title, logPane.meta)
    const rightLines = [rightHeader, ...logPane.lines]

    for (let i = 0; i < remaining; i++) {
      const lRow = leftCol.lines[i] ?? ' '.repeat(leftWidth)
      const rRow = rightLines[i] ?? ' '.repeat(rightInnerWidth)
      const sep =
        i === 0
          ? palette.border('─┬─')
          : leftCol.sectionRuleRowIndices.has(i)
            ? `${palette.border('─┤')} `
            : ` ${palette.border('│')} `
      lines.push(`${lRow}${sep}${rRow}`)
    }
    panes.push(
      {
        kind: 'workers_list',
        rect: { x: 0, y: contentOriginY, width: leftWidth, height: remaining },
        workerRows: leftCol.workerRows,
      },
      {
        kind: 'workers_log',
        rect: { x: leftWidth + 3, y: contentOriginY, width: rightInnerWidth, height: remaining },
        maxScrollOffset: logPane.maxScrollOffset,
        ...(logPane.rows ? { rows: logPane.rows } : {}),
      },
    )
    return { lines: lines.slice(0, height), panes, workersBoardFilterTabs }
  }

  // Phone / narrow layout (< 80 cols): when viewing worker output, take over main viewport (like Docs reader)
  if (layoutWidth < 80 && state.activeWorkerLog) {
    const hasTopSpacer = allowTopSpacer && afterRunner >= 5
    if (hasTopSpacer) {
      lines.push(' '.repeat(width))
    }
    const remaining = Math.max(1, afterRunner - (hasTopSpacer ? 1 : 0))
    const contentOriginY = originY + headerRowsUsed + (hasTopSpacer ? 1 : 0)
    const logPane = renderActivityLogPane({
      state,
      width,
      height: Math.max(1, remaining - 1),
      palette,
      originY: contentOriginY + 1,
    })
    lines.push(renderRule(width, palette, logPane.title, logPane.meta))
    lines.push(...logPane.lines)
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    panes.push({
      kind: 'workers_log',
      rect: { x: 0, y: contentOriginY, width, height: remaining },
      maxScrollOffset: logPane.maxScrollOffset,
    })
    return { lines: lines.slice(0, height), panes, workersBoardFilterTabs }
  }

  // Medium (80..109) & Narrow (< 80 list mode): stacked Active Workers (+ Paused Roles + capped Recently finished) on top, Activity Log below
  const recentDisplayCount = filteredFleet.recentEntries.length
  const stackedMaxRecent =
    layoutWidth < 64 ? WORKERS_STACKED_MAX_RECENT_NARROW : WORKERS_STACKED_MAX_RECENT_MEDIUM
  const minTopCore =
    2 + (filteredFleet.pausedRoles.length > 0 ? 2 : 0) + (recentDisplayCount > 0 ? 2 : 0)
  const hasLogSpacer = afterRunner >= minTopCore + 2 + 1
  const hasTopSpacer = allowTopSpacer && afterRunner >= minTopCore + 2 + (hasLogSpacer ? 1 : 0) + 1

  if (hasTopSpacer) {
    lines.push(' '.repeat(width))
  }
  const contentOriginY = originY + headerRowsUsed + (hasTopSpacer ? 1 : 0)
  const remainingForPanes = Math.max(
    2,
    afterRunner - (hasTopSpacer ? 1 : 0) - (hasLogSpacer ? 1 : 0),
  )

  const emptyActiveLines =
    filteredFleet.workers.length === 0 ? getEmptyActiveWorkersLines(state, width) : []
  const activeNeed =
    1 +
    (filteredFleet.workers.length === 0
      ? Math.max(1, emptyActiveLines.length)
      : filteredFleet.workers.length)
  const pausedNeed =
    filteredFleet.pausedRoles.length > 0 ? 1 + 1 + filteredFleet.pausedRoles.length : 0
  const recentNeed =
    recentDisplayCount > 0 ? 1 + 1 + Math.min(recentDisplayCount, stackedMaxRecent) : 0
  const actualTopNeed = activeNeed + pausedNeed + recentNeed

  const minLogHeight = remainingForPanes >= 12 ? 4 : remainingForPanes >= 6 ? 3 : 2
  const maxTopAllowed = Math.max(2, remainingForPanes - minLogHeight)
  const topHeight = Math.max(
    1,
    Math.min(Math.max(1, remainingForPanes - 1), Math.min(maxTopAllowed, actualTopNeed)),
  )
  const bottomHeight = Math.max(1, remainingForPanes - topHeight)

  const leftCol = renderWorkersLeftColumn({
    state,
    width,
    height: topHeight,
    palette,
    originY: contentOriginY,
    maxRecentRows: stackedMaxRecent,
    sectionSpacing: true,
    omitLocation: width < 64,
    ...(nowMs !== undefined ? { nowMs } : {}),
  })
  lines.push(...leftCol.lines)

  if (hasLogSpacer) {
    lines.push(' '.repeat(width))
  }

  const logStartY = contentOriginY + topHeight + (hasLogSpacer ? 1 : 0)
  const logPane = renderActivityLogPane({
    state,
    width,
    height: Math.max(0, bottomHeight - 1),
    palette,
    originY: logStartY + 1,
  })
  lines.push(renderRule(width, palette, logPane.title, logPane.meta))
  lines.push(...logPane.lines)

  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }
  panes.push(
    {
      kind: 'workers_list',
      rect: { x: 0, y: contentOriginY, width, height: topHeight },
      workerRows: leftCol.workerRows,
    },
    {
      kind: 'workers_log',
      rect: { x: 0, y: logStartY, width, height: bottomHeight },
      maxScrollOffset: logPane.maxScrollOffset,
      ...(logPane.rows ? { rows: logPane.rows } : {}),
    },
  )
  return { lines: lines.slice(0, height), panes, workersBoardFilterTabs }
}

function renderBoardSwitcherOverlay(params: {
  state: CockpitState
  width: number
  viewportWidth?: number
  height: number
  palette: AnsiPalette
  originY: number
}): {
  lines: string[]
  box: CockpitRect
  rows: CockpitRowHitTarget[]
} {
  const { state, width, height, palette, originY } = params
  const viewportWidth = params.viewportWidth ?? width
  const boards = state.boards ?? []
  const switcher = state.boardSwitcher
  const safeHeight = Math.max(1, height)
  const layout = computeFloatingDialogLayout({
    containerWidth: width,
    viewportWidth,
    containerHeight: safeHeight,
    maxWidth: TUI_BOARD_SWITCHER_DIALOG_MAX_WIDTH,
    contentRowCount: Math.max(1, boards.length),
    originY,
  })
  const { innerWidth, leftMargin, rightMargin, topMargin, bottomMargin, innerPadY, boxHeight } =
    layout
  const leftPad = ' '.repeat(leftMargin)
  const rightPad = ' '.repeat(rightMargin)
  const visibleRowCount = layout.visibleContentRows

  const selectedIdx = Math.max(
    0,
    Math.min(Math.max(0, boards.length - 1), switcher?.selectedIndex ?? 0),
  )
  let start = switcher?.scrollOffset ?? 0
  if (selectedIdx < start) {
    start = selectedIdx
  } else if (visibleRowCount > 0 && selectedIdx >= start + visibleRowCount) {
    start = selectedIdx - visibleRowCount + 1
  }
  start = Math.max(0, Math.min(Math.max(0, boards.length - visibleRowCount), start))

  const title = 'Switch Board'
  const hint = innerWidth >= 46 ? 'Enter switch · Esc close' : 'Enter/Esc'
  const showHint = innerWidth >= visibleLength(title) + visibleLength(hint) + 8
  const lines: string[] = []
  const rows: CockpitRowHitTarget[] = []

  for (let i = 0; i < topMargin; i++) {
    lines.push(' '.repeat(width))
  }

  if (showHint) {
    const fill = Math.max(1, innerWidth - visibleLength(title) - visibleLength(hint) - 6)
    lines.push(
      `${leftPad}${palette.border('┌─ ')}${palette.boldOrange(title)}${palette.border(` ${'─'.repeat(fill)} `)}${palette.slate(hint)}${palette.border(' ─┐')}${rightPad}`,
    )
  } else {
    const clipped = truncateText(title, Math.max(4, innerWidth - 4))
    const fill = Math.max(0, innerWidth - visibleLength(clipped) - 3)
    lines.push(
      `${leftPad}${palette.border('┌─ ')}${palette.boldOrange(clipped)}${palette.border(` ${'─'.repeat(fill)}┐`)}${rightPad}`,
    )
  }

  const innerBlankRow = `${leftPad}${palette.border('│')}${' '.repeat(innerWidth)}${palette.border('│')}${rightPad}`
  if (innerPadY > 0) {
    lines.push(innerBlankRow)
  }

  const keyColW = Math.min(
    10,
    Math.max(
      4,
      boards.reduce((max, b) => Math.max(max, visibleLength(b.key)), 4),
    ),
  )
  const compact = innerWidth < 58

  for (let i = 0; i < visibleRowCount; i++) {
    const boardIdx = start + i
    const board = boards[boardIdx]
    if (!board) {
      lines.push(innerBlankRow)
      continue
    }

    const isSelected = boardIdx === selectedIdx
    const isCurrent = board.id === state.boardId
    const cursor = isSelected ? (palette.enabled ? palette.boldOrange('▸ ') : '> ') : '  '
    const watchDot = !palette.enabled
      ? board.runnerWatched
        ? '*'
        : 'o'
      : board.runnerWatched
        ? palette.teal('●')
        : palette.slate('○')
    const keyPadded = padRightVisible(truncateText(board.key, keyColW), keyColW)
    const keyStyled = isSelected
      ? palette.boldOrange(keyPadded)
      : isCurrent
        ? palette.boldPaper(keyPadded)
        : palette.paper(keyPadded)

    const currentTag = isCurrent ? (palette.enabled ? palette.teal(' ✓') : ' *') : ''
    let countsPlain = ''
    let countsStyled = ''
    if (board.activeCount !== undefined || board.claimableCount !== undefined) {
      const claimable = board.claimableCount ?? 0
      const active = board.activeCount ?? 0
      countsPlain = compact
        ? `${String(claimable)}r · ${String(active)}a`
        : `${String(claimable)} ready · ${String(active)} active`
      countsStyled = palette.enabled
        ? compact
          ? `${claimable > 0 ? palette.teal(`${String(claimable)}r`) : palette.slate(`${String(claimable)}r`)}${palette.slate(` · ${String(active)}a`)}`
          : `${claimable > 0 ? palette.teal(`${String(claimable)} ready`) : palette.slate(`${String(claimable)} ready`)}${palette.slate(` · ${String(active)} active`)}`
        : countsPlain
    }

    const prefix = ` ${cursor}${watchDot} ${keyStyled}  `
    const rightMeta = countsStyled ? `${countsStyled} ` : ''
    const rightMetaW = visibleLength(rightMeta)
    const nameBudget = Math.max(
      4,
      innerWidth - visibleLength(prefix) - visibleLength(currentTag) - rightMetaW - 2,
    )
    const clippedName = truncateText(board.name, nameBudget)
    const nameStyled = isSelected ? palette.boldPaper(clippedName) : palette.paper(clippedName)
    const leftFull = `${prefix}${nameStyled}${currentTag}`
    const gap = rightMetaW > 0 ? Math.max(1, innerWidth - visibleLength(leftFull) - rightMetaW) : 0
    const rowContent =
      rightMetaW > 0
        ? `${leftFull}${' '.repeat(gap)}${rightMeta}`
        : padRightVisible(leftFull, innerWidth)
    const fitted = padRightVisible(
      visibleLength(rowContent) > innerWidth
        ? truncateToWidth(rowContent, innerWidth, '…')
        : rowContent,
      innerWidth,
    )
    const painted =
      isSelected && palette.enabled ? palette.paintRowSurface(fitted, innerWidth) : fitted

    rows.push({ y: originY + lines.length, index: boardIdx })
    lines.push(`${leftPad}${palette.border('│')}${painted}${palette.border('│')}${rightPad}`)
  }

  if (innerPadY > 0) {
    lines.push(innerBlankRow)
  }

  if (boxHeight >= 2) {
    lines.push(`${leftPad}${palette.border(`└${'─'.repeat(innerWidth)}┘`)}${rightPad}`)
  }

  for (let i = 0; i < bottomMargin; i++) {
    lines.push(' '.repeat(width))
  }
  while (lines.length < safeHeight) {
    lines.push(' '.repeat(width))
  }

  return {
    lines: lines.slice(0, safeHeight),
    box: layout.box,
    rows,
  }
}

function renderWorkersView(params: {
  state: CockpitState
  width: number
  height: number
  palette: AnsiPalette
  nowMs?: number
}): string[] {
  return renderWorkersViewWithLayout(params).lines
}

function keyHintPairWidth([key, label]: readonly [string, string]): number {
  return visibleLength(key) + 1 + visibleLength(label)
}

function renderKeyHintsBar(
  width: number,
  palette: AnsiPalette,
  activeView: CockpitWorkspaceView = 'board',
  showDetail = false,
  hasActiveWorkerOutput = false,
  options?: {
    isAllTab?: boolean
    includeDoneInAll?: boolean
    hasMultipleBoards?: boolean
    isMultiBoardFleet?: boolean
    boardSwitcherOpen?: boolean
  },
): string {
  if (options?.boardSwitcherOpen) {
    const switcherPairs: ReadonlyArray<readonly [string, string]> = [
      ['↑/↓', 'move'],
      ['⏎', 'switch'],
      ['Esc', 'close'],
    ]
    if (!palette.enabled) {
      return truncateText(switcherPairs.map(([k, l]) => `${k} ${l}`).join(' · '), width)
    }
    const sep = ` ${palette.border('·')} `
    return switcherPairs
      .map(([key, label]) => `${palette.boldPaper(key)} ${palette.slate(label)}`)
      .join(sep)
  }

  const onWorkersTab = activeView === 'workers'
  const showDoneHint = activeView === 'board' && Boolean(options?.isAllTab)
  const showBoardSwitcherHint = activeView === 'board' && Boolean(options?.hasMultipleBoards)
  const showWorkersFilterHint = onWorkersTab && Boolean(options?.isMultiBoardFleet)
  const doneHintPair: readonly [string, string] = [
    'd',
    options?.includeDoneInAll ? 'hide done' : 'show done',
  ]
  const boardSwitcherPair: readonly [string, string] = ['b', 'boards']
  const workersFilterPair: readonly [string, string] = ['b', 'filter']
  const pairs: ReadonlyArray<readonly [string, string]> =
    activeView === 'docs'
      ? width >= 110
        ? [
            ['1-4', 'view'],
            ['↑/↓', 'page'],
            ['h/l', 'fold'],
            ['⏎', 'read'],
            ['t', 'sidebar'],
            ['/', 'search'],
            ['J/K/^D/^U', 'scroll'],
            ['o', 'open web'],
            ['?', 'help'],
            ['q', 'quit'],
          ]
        : width >= 82
          ? [
              ['1-4', 'view'],
              ['jk', 'page'],
              ['⏎', 'read'],
              ['t', 'sidebar'],
              ['/', 'search'],
              ['J/K', 'scroll'],
              ['o', 'web'],
              ['q', 'quit'],
            ]
          : [
              ['1-4', 'view'],
              ['⏎', 'read'],
              ['Esc', 'tree'],
              ['/', 'find'],
              ['o', 'web'],
              ['q', 'quit'],
            ]
      : activeView === 'calendar'
        ? width >= 110
          ? [
              ['1-4', 'view'],
              ['↑/↓/jk', 'agenda'],
              ['⏎', 'jump doc/task'],
              ['Tab', 'next link'],
              ['a', 'past/upcoming'],
              ['o', 'open web'],
              ['r', 'refresh'],
              ['?', 'help'],
              ['q', 'quit'],
            ]
          : width >= 82
            ? [
                ['1-4', 'view'],
                ['jk', 'agenda'],
                ['⏎', 'jump'],
                ['a', 'past'],
                ['o', 'web'],
                ['?', 'help'],
                ['q', 'quit'],
              ]
            : [
                ['1-4', 'view'],
                ['jk', 'move'],
                ['⏎', 'jump'],
                ['a', 'past'],
                ['o', 'web'],
                ['q', 'quit'],
              ]
        : onWorkersTab
          ? hasActiveWorkerOutput
            ? width >= 110
              ? [
                  ['Esc', 'back'],
                  ['J/K/^D/^U', 'scroll'],
                  ['G', 'bottom'],
                  ['a', 'take over'],
                  ['s', 'stop'],
                  ['?', 'help'],
                  ['q', 'quit'],
                ]
              : width >= 80
                ? [
                    ['Esc', 'back'],
                    ['J/K/^D/^U', 'scroll'],
                    ['a', 'take over'],
                    ['s', 'stop'],
                    ['?', 'help'],
                    ['q', 'quit'],
                  ]
                : width >= 48
                  ? [
                      ['Esc', 'back'],
                      ['jk/^D/^U', 'scroll'],
                      ['s', 'stop'],
                      ['a', 'take over'],
                      ['G', 'bottom'],
                    ]
                  : [
                      ['Esc', 'back'],
                      ['a', 'take over'],
                      ['s', 'stop'],
                      ['jk', 'scroll'],
                      ['G', 'bottom'],
                    ]
            : width >= 110
              ? [
                  ['1-4', 'view'],
                  ['↑/↓', 'select'],
                  ...(showWorkersFilterHint ? [workersFilterPair] : []),
                  ['f', 'log'],
                  ['e', 'expand'],
                  ['a', 'take over'],
                  ['s', 'stop'],
                  ['u', 'resume'],
                  ['J/K/^D/^U', 'scroll'],
                  ['R', 'runner'],
                  ['C', 'config'],
                  ['?', 'help'],
                  ['q', 'quit'],
                ]
              : width >= 80
                ? [
                    ['↑↓', 'select'],
                    ...(showWorkersFilterHint ? [workersFilterPair] : []),
                    ['f', 'log'],
                    ['a', 'take over'],
                    ['s', 'stop'],
                    ['u', 'resume'],
                    ['?', 'help'],
                    ['q', 'quit'],
                  ]
                : [
                    ...(showWorkersFilterHint ? [workersFilterPair] : []),
                    ['f', 'log'],
                    ['a', 'take over'],
                    ['s', 'stop'],
                    ['u', 'resume'],
                    ['?', 'help'],
                    ['q', 'quit'],
                  ]
          : showDetail
            ? width >= 114
              ? [
                  ['1-4', 'view'],
                  ['↑/↓/jk', 'task'],
                  ['J/K/^D/^U', 'scroll detail'],
                  ['PgUp/Dn', 'page'],
                  ['Esc', 'close'],
                  ['x', 'launch'],
                  ['o', 'open'],
                  ['R', 'runner'],
                  ['?', 'help'],
                  ['q', 'quit'],
                ]
              : width >= 82
                ? [
                    ['jk', 'task'],
                    ['J/K/^D/^U', 'scroll'],
                    ['Esc', 'close'],
                    ['o', 'open'],
                    ['x', 'run'],
                    ['?', 'help'],
                    ['q', 'quit'],
                  ]
                : [
                    ['jk', 'task'],
                    ['Esc', 'close'],
                    ['J/K', 'scroll'],
                    ['o', 'open'],
                    ['?', 'help'],
                    ['q', 'quit'],
                  ]
            : width >= 114
              ? [
                  ['1-4', 'view'],
                  ...(showBoardSwitcherHint ? [boardSwitcherPair] : []),
                  ['←/→/Tab', 'stage'],
                  ['↑/↓/jk', 'move'],
                  ...(showDoneHint ? [doneHintPair] : []),
                  ['⏎', 'detail'],
                  ['x', 'launch'],
                  ['o', 'open'],
                  ['r', 'refresh'],
                  ['R', 'runner'],
                  ['C', 'config'],
                  ['?', 'help'],
                  ['q', 'quit'],
                ]
              : width >= 88
                ? [
                    ['1-4', 'view'],
                    ...(showBoardSwitcherHint ? [boardSwitcherPair] : []),
                    ['←→/Tab', 'stage'],
                    ['↑↓', 'move'],
                    ...(showDoneHint ? [doneHintPair] : []),
                    ['⏎', 'detail'],
                    ['x', 'run'],
                    ['o', 'open'],
                    ['R', 'runner'],
                    ['?', 'help'],
                    ['q', 'quit'],
                  ]
                : [
                    ['1-4', 'view'],
                    ...(showBoardSwitcherHint ? [boardSwitcherPair] : []),
                    ['←→', 'stage'],
                    ...(showDoneHint ? [['d', 'done'] as const] : []),
                    ['↑↓', 'nav'],
                    ['⏎', 'info'],
                    ['x', 'run'],
                    ['q', 'quit'],
                  ]

  // Always pin critical session exits (`? help`, `q quit`) at the trailing end so
  // secondary shortcuts drop cleanly before session controls at any terminal width.
  const secondaryPairs = pairs.filter(([k]) => k !== '?' && k !== 'q')
  const pinnedCandidates: ReadonlyArray<readonly [string, string]> = [
    ['?', 'help'],
    ['q', 'quit'],
  ]
  const sepPlain = ' · '
  const sepW = sepPlain.length

  const pinnedPairs: Array<readonly [string, string]> = []
  const helpQuitWidth =
    keyHintPairWidth(pinnedCandidates[0]!) + sepW + keyHintPairWidth(pinnedCandidates[1]!)
  const quitOnlyWidth = keyHintPairWidth(pinnedCandidates[1]!)
  if (helpQuitWidth <= width) {
    pinnedPairs.push(pinnedCandidates[0]!, pinnedCandidates[1]!)
  } else if (quitOnlyWidth <= width) {
    pinnedPairs.push(pinnedCandidates[1]!)
  }

  const pinnedWidth =
    pinnedPairs.length === 0
      ? 0
      : pinnedPairs.reduce((sum, p, idx) => sum + (idx > 0 ? sepW : 0) + keyHintPairWidth(p), 0)

  const selectedPairs: Array<readonly [string, string]> = []
  let used = 0
  for (const pair of secondaryPairs) {
    const itemW = keyHintPairWidth(pair)
    const leadingW = used + (used > 0 ? sepW : 0) + itemW
    const totalWithPinned = leadingW + (pinnedWidth > 0 ? sepW + pinnedWidth : 0)
    if (totalWithPinned > width) {
      break
    }
    selectedPairs.push(pair)
    used = leadingW
  }
  selectedPairs.push(...pinnedPairs)

  if (!palette.enabled) {
    const plain = selectedPairs.map(([k, label]) => `${k} ${label}`).join(sepPlain)
    return truncateText(plain, width)
  }

  const sep = ` ${palette.border('·')} `
  return (
    selectedPairs
      .map(([key, label]) => `${palette.boldPaper(key)} ${palette.slate(label)}`)
      .join(sep) || truncateText(pairs.map(([k, l]) => `${k} ${l}`).join(sepPlain), width)
  )
}

function renderInteractiveCockpitFrame(
  state: CockpitState,
  width: number,
  height: number,
  palette: AnsiPalette,
  hyperlink: boolean,
  focused = true,
  nowMs?: number,
): CockpitRenderedFrame {
  const safeWidth = Math.max(30, Math.floor(width))
  const safeHeight = Math.max(10, Math.floor(height))
  const outerMarginX = resolveOuterMarginX(safeWidth)
  const innerWidth = Math.max(28, safeWidth - outerMarginX * 2)
  const lines: string[] = []
  const panes: CockpitScrollPaneHitTarget[] = []
  let stageTabs: CockpitStageTabHitTarget[] = []
  let workersBoardFilterTabs: CockpitWorkersBoardFilterHitTarget[] | undefined
  let boardSwitcherBox: CockpitRect | undefined
  let boardSwitcherRows: CockpitRowHitTarget[] | undefined
  let runnerSetupHitMap: RunnerSetupHitMap | undefined
  let doneToggleRect: CockpitRect | undefined
  let emptyDoneToggleRect: CockpitRect | undefined
  let helpBox: CockpitRect | undefined
  let helpMaxScrollOffset: number | undefined
  let confirmStopRect: CockpitRect | undefined
  let confirmTakeoverRect: CockpitRect | undefined

  // Top chrome: brand masthead + primary workspace switcher (1 Board · 2 Docs · 3 Calendar · 4 Workers) + contextual Board stage sub-bar
  const mastheadLayout = selectMastheadLayout(safeWidth, safeHeight, palette.enabled)
  const masthead = renderBrandMasthead(state, innerWidth, palette, mastheadLayout)
  const boardPillRect = masthead.boardPillRect
  lines.push(...masthead.lines)
  lines.push(renderRule(innerWidth, palette))

  const switcherY = lines.length
  const switcher = renderWorkspaceSwitcherWithLayout({
    activeView: state.activeView,
    width: innerWidth,
    palette,
    y: switcherY,
    counts: {
      board: getAllTabDisplayCount(state.snapshot, state.includeDoneInAll, state.stagePagination),
      docs: state.docs.pages.length,
      calendar: state.calendar.events.length,
      workers: state.workers.length,
      pausedRoles: state.pausedRoles.length,
    },
  })
  lines.push(switcher.line)
  const viewTabs: CockpitViewTabHitTarget[] = [...switcher.tabs]

  const inRunnerSetup = Boolean(state.runnerSetup) && !state.showHelp
  const inBoardSwitcher = Boolean(state.boardSwitcher) && !state.showHelp && !inRunnerSetup
  const isFloatingOverlay = state.showHelp || inBoardSwitcher
  const onWorkersTab = isWorkersTabActive(state)
  const inWorkersBody = onWorkersTab && !state.showHelp && !inRunnerSetup && !inBoardSwitcher

  if (state.activeView === 'board' && !inRunnerSetup && !inBoardSwitcher) {
    const stageY = lines.length
    const strip = renderTabStripWithLayout(state, innerWidth, palette, stageY)
    lines.push(strip.line)
    stageTabs = strip.tabs
  }

  const hasTopBodySpacer = safeHeight >= TUI_TOP_BODY_SPACER_MIN_HEIGHT
  const hasHumanGateTopSpacer = safeHeight >= TUI_HUMAN_GATE_TOP_SPACER_MIN_HEIGHT

  // Optional 1-line Attention Amber human-gate callout when on Board and gates exist
  let humanGateBanner: CockpitRect | undefined
  const gateBanner =
    state.activeView === 'board' &&
    safeHeight >= 16 &&
    !state.showHelp &&
    !inRunnerSetup &&
    !inBoardSwitcher
      ? renderHumanGateBanner(state, innerWidth, palette)
      : null
  if (gateBanner) {
    if (hasHumanGateTopSpacer) {
      lines.push(' '.repeat(innerWidth))
    }
    const bannerY = lines.length
    lines.push(gateBanner)
    humanGateBanner = { x: 0, y: bannerY, width: innerWidth, height: 1 }
    if (hasTopBodySpacer) {
      lines.push(' '.repeat(innerWidth))
    }
  } else if (!isFloatingOverlay && !inWorkersBody && hasTopBodySpacer) {
    // 1-row breathing clearance between top control cluster and workspace body
    // (Workers renders its own Runner strip + Boards filter + single top spacer inside renderWorkersViewWithLayout;
    // floating dialogs manage their own outer vertical breathing and centering).
    lines.push(' '.repeat(innerWidth))
  }

  // Bottom chrome: optional 1-row body→footer buffer + rule (1) + semantic status toast (1) + keycap legend (1)
  const showSeparateHints = safeHeight >= 12
  const footerHeight = showSeparateHints ? 3 : 2
  const hasBottomFooterSpacer =
    !isFloatingOverlay && safeHeight >= TUI_BOTTOM_FOOTER_SPACER_MIN_HEIGHT
  const bodyStartY = lines.length
  const bodyHeight = Math.max(
    1,
    safeHeight - bodyStartY - footerHeight - (hasBottomFooterSpacer ? 1 : 0),
  )

  if (state.showHelp) {
    const help = renderHelpOverlay(
      innerWidth,
      bodyHeight,
      palette,
      state.helpScrollOffset,
      bodyStartY,
      safeWidth,
    )
    lines.push(...help.lines)
    helpBox = help.box
    helpMaxScrollOffset = help.maxScrollOffset
    panes.push({
      kind: 'help_content',
      rect: helpBox,
      maxScrollOffset: help.maxScrollOffset,
    })
  } else if (state.runnerSetup) {
    const setupRendered = renderRunnerSetupViewWithLayout(state.runnerSetup, {
      width: innerWidth,
      viewportWidth: safeWidth,
      height: bodyHeight,
      palette,
      originY: bodyStartY,
    })
    lines.push(...setupRendered.lines)
    runnerSetupHitMap = setupRendered.hitMap
  } else if (inBoardSwitcher) {
    const switcherRendered = renderBoardSwitcherOverlay({
      state,
      width: innerWidth,
      viewportWidth: safeWidth,
      height: bodyHeight,
      palette,
      originY: bodyStartY,
    })
    lines.push(...switcherRendered.lines)
    boardSwitcherBox = switcherRendered.box
    boardSwitcherRows = switcherRendered.rows
  } else if (state.activeView === 'docs') {
    const docsRendered = renderDocsViewWithLayout({
      docs: state.docs,
      serverUrl: state.serverUrl,
      projectId: state.projectId,
      width: innerWidth,
      viewportWidth: safeWidth,
      height: bodyHeight,
      palette,
      hyperlink,
      originY: bodyStartY,
      focused,
    })
    lines.push(...docsRendered.lines)
    panes.push(...docsRendered.panes)
  } else if (state.activeView === 'calendar') {
    const calRendered = renderCalendarViewWithLayout({
      calendar: state.calendar,
      snapshot: state.snapshot,
      allTasks: getCalendarTasks(state),
      pages: state.docs.pages,
      serverUrl: state.serverUrl,
      projectId: state.projectId,
      width: innerWidth,
      viewportWidth: safeWidth,
      height: bodyHeight,
      palette,
      hyperlink,
      originY: bodyStartY,
    })
    lines.push(...calRendered.lines)
    panes.push(...calRendered.panes)
  } else if (onWorkersTab) {
    const workersRendered = renderWorkersViewWithLayout({
      state,
      width: innerWidth,
      viewportWidth: safeWidth,
      height: bodyHeight,
      palette,
      originY: bodyStartY,
      allowTopSpacer: hasTopBodySpacer,
      ...(nowMs !== undefined ? { nowMs } : {}),
    })
    lines.push(...workersRendered.lines)
    panes.push(...workersRendered.panes)
    if (workersRendered.workersBoardFilterTabs.length > 0) {
      workersBoardFilterTabs = workersRendered.workersBoardFilterTabs
    }
  } else {
    const tabs = getCockpitTabs(state.snapshot, state.workers.length, {
      includeDoneInAll: state.includeDoneInAll,
      ...(state.stagePagination ? { stagePagination: state.stagePagination } : {}),
    })
    const activeTab = tabs[Math.max(0, Math.min(tabs.length - 1, state.selectedColumnIndex))]
    const tabTitle = activeTab ? activeTab.label : 'Tasks'
    const isAllTab = activeTab?.kind === 'all'
    const doneToggleAction = isAllTab
      ? buildDoneToggleHeaderAction(state.includeDoneInAll, palette)
      : undefined

    if (state.showDetail && safeWidth >= 110) {
      // Wide terminal: crisp side-by-side split (left = task list, right = detail inspector)
      const leftWidth = Math.floor(innerWidth * 0.56)
      const rightInnerWidth = innerWidth - leftWidth - 3
      const listInnerHeight = Math.max(1, bodyHeight - 1)
      const {
        lines: listLines,
        scrollLabel,
        rows: listRows,
        emptyDoneToggleRect: listEmptyToggleRect,
      } = renderTaskListLines({
        state,
        width: leftWidth,
        height: listInnerHeight,
        palette,
        originY: bodyStartY + 1,
      })
      emptyDoneToggleRect = listEmptyToggleRect
      const {
        lines: detailLines,
        scrollLabel: detailScrollLabel,
        maxScrollOffset: detailMaxScrollOffset,
      } = renderDetailLines({
        state,
        width: rightInnerWidth,
        height: listInnerHeight,
        palette,
        hyperlink,
        ...(nowMs !== undefined ? { nowMs } : {}),
      })
      const selectedTask = getSelectedTask(state)
      const leftHeaderRule = renderPaneHeaderRule({
        width: leftWidth,
        palette,
        title: tabTitle,
        meta: scrollLabel,
        ...(doneToggleAction ? { rightAction: doneToggleAction, y: bodyStartY } : {}),
      })
      doneToggleRect = leftHeaderRule.actionRect
      const rightHeader = renderRule(
        rightInnerWidth + 1,
        palette,
        selectedTask ? `Detail · ${selectedTask.key}` : 'Detail',
        detailScrollLabel || undefined,
      )
      lines.push(`${leftHeaderRule.line}${palette.border('─┬')}${rightHeader}`)
      for (let i = 0; i < listInnerHeight; i++) {
        const leftRow = listLines[i] ?? ' '.repeat(leftWidth)
        const rightRow = detailLines[i] ?? ' '.repeat(rightInnerWidth)
        lines.push(`${leftRow} ${palette.border('│')} ${rightRow}`)
      }
      panes.push(
        {
          kind: 'board_list',
          rect: { x: 0, y: bodyStartY, width: leftWidth, height: bodyHeight },
          rows: listRows,
        },
        {
          kind: 'board_detail',
          rect: { x: leftWidth + 3, y: bodyStartY, width: rightInnerWidth, height: bodyHeight },
          maxScrollOffset: detailMaxScrollOffset,
        },
      )
    } else if (state.showDetail) {
      // Medium / narrow terminal: fall back to detail-only view with `← Esc` back cue when
      // vertical budget cannot fit both panes cleanly (`bodyHeight < 6`), otherwise stacked split.
      const selectedTask = getSelectedTask(state)
      const detailTitle = selectedTask ? `Detail · ${selectedTask.key}` : 'Detail'

      if (bodyHeight < 6) {
        const detailAreaHeight = Math.max(1, bodyHeight - 1)
        const {
          lines: detailLines,
          scrollLabel: detailScrollLabel,
          maxScrollOffset: detailMaxScrollOffset,
        } = renderDetailLines({
          state,
          width: innerWidth,
          height: detailAreaHeight,
          palette,
          hyperlink,
          ...(nowMs !== undefined ? { nowMs } : {}),
        })
        const fullBackMeta = detailScrollLabel ? `← Esc · ${detailScrollLabel}` : '← Esc'
        const detailBackMeta =
          visibleLength(`${detailTitle} · ${fullBackMeta}`) <= Math.max(1, innerWidth - 5)
            ? fullBackMeta
            : '← Esc'
        lines.push(renderRule(innerWidth, palette, detailTitle, detailBackMeta))
        lines.push(...detailLines)
        panes.push({
          kind: 'board_detail',
          rect: { x: 0, y: bodyStartY, width: innerWidth, height: bodyHeight },
          maxScrollOffset: detailMaxScrollOffset,
        })
      } else {
        const hasSplitSpacer = bodyHeight >= TUI_STACKED_SPLIT_SPACER_MIN_BODY_HEIGHT
        const available = bodyHeight - 2 - (hasSplitSpacer ? 1 : 0)
        const listAreaHeight = Math.max(2, Math.min(available - 2, Math.floor(available * 0.45)))
        const detailAreaHeight = available - listAreaHeight
        const {
          lines: listLines,
          scrollLabel,
          rows: listRows,
          emptyDoneToggleRect: listEmptyToggleRect,
        } = renderTaskListLines({
          state,
          width: innerWidth,
          height: listAreaHeight,
          palette,
          originY: bodyStartY + 1,
        })
        emptyDoneToggleRect = listEmptyToggleRect
        const headerRule = renderPaneHeaderRule({
          width: innerWidth,
          palette,
          title: tabTitle,
          meta: scrollLabel,
          ...(doneToggleAction ? { rightAction: doneToggleAction, y: bodyStartY } : {}),
        })
        doneToggleRect = headerRule.actionRect
        lines.push(headerRule.line)
        lines.push(...listLines)
        if (hasSplitSpacer) {
          lines.push(' '.repeat(innerWidth))
        }
        const detailStartY = lines.length
        const {
          lines: detailLines,
          scrollLabel: detailScrollLabel,
          maxScrollOffset: detailMaxScrollOffset,
        } = renderDetailLines({
          state,
          width: innerWidth,
          height: detailAreaHeight,
          palette,
          hyperlink,
          ...(nowMs !== undefined ? { nowMs } : {}),
        })
        lines.push(renderRule(innerWidth, palette, detailTitle, detailScrollLabel || undefined))
        lines.push(...detailLines)
        panes.push(
          {
            kind: 'board_list',
            rect: { x: 0, y: bodyStartY, width: innerWidth, height: listAreaHeight + 1 },
            rows: listRows,
          },
          {
            kind: 'board_detail',
            rect: { x: 0, y: detailStartY, width: innerWidth, height: detailAreaHeight + 1 },
            maxScrollOffset: detailMaxScrollOffset,
          },
        )
      }
    } else {
      // Full-width scrollable task list
      const listInnerHeight = Math.max(1, bodyHeight - 1)
      const {
        lines: listLines,
        scrollLabel,
        rows: listRows,
        emptyDoneToggleRect: listEmptyToggleRect,
      } = renderTaskListLines({
        state,
        width: innerWidth,
        height: listInnerHeight,
        palette,
        originY: bodyStartY + 1,
      })
      emptyDoneToggleRect = listEmptyToggleRect
      const headerRule = renderPaneHeaderRule({
        width: innerWidth,
        palette,
        title: tabTitle,
        meta: scrollLabel,
        ...(doneToggleAction ? { rightAction: doneToggleAction, y: bodyStartY } : {}),
      })
      doneToggleRect = headerRule.actionRect
      lines.push(headerRule.line)
      lines.push(...listLines)
      panes.push({
        kind: 'board_list',
        rect: { x: 0, y: bodyStartY, width: innerWidth, height: bodyHeight },
        rows: listRows,
      })
    }
  }

  if (hasBottomFooterSpacer) {
    lines.push(' '.repeat(innerWidth))
  }

  // Footer
  const footerUpdateNotice =
    !masthead.renderedUpdateBadge && state.updateNotice ? state.updateNotice : null
  lines.push(renderRule(innerWidth, palette))
  if (state.runnerSetup && !state.showHelp) {
    lines.push(renderRunnerSetupStatusLine(state.runnerSetup, innerWidth, palette))
  } else if (state.confirmTakeoverWorker) {
    const bannerY = lines.length
    const banner = renderConfirmTakeoverBanner(
      state.confirmTakeoverWorker,
      innerWidth,
      palette,
      bannerY,
      state.confirmTakeoverWarning,
    )
    lines.push(banner.line)
    confirmTakeoverRect = banner.confirmRect
  } else if (state.confirmStopWorker) {
    const bannerY = lines.length
    const banner = renderConfirmStopBanner(state.confirmStopWorker, innerWidth, palette, bannerY)
    lines.push(banner.line)
    confirmStopRect = banner.confirmRect
  } else {
    lines.push(renderStatusToast(state, innerWidth, palette, footerUpdateNotice))
  }
  if (showSeparateHints) {
    if (state.runnerSetup && !state.showHelp) {
      lines.push(renderRunnerSetupKeyHints(state.runnerSetup, innerWidth, palette))
    } else {
      lines.push(
        renderKeyHintsBar(
          innerWidth,
          palette,
          state.activeView,
          state.showDetail,
          Boolean(state.activeWorkerLog),
          {
            isAllTab: state.activeView === 'board' && state.selectedColumnIndex === 0,
            includeDoneInAll: state.includeDoneInAll,
            hasMultipleBoards: (state.boards?.length ?? 0) > 1,
            isMultiBoardFleet: isMultiBoardWorkersFleet(state),
            boardSwitcherOpen: inBoardSwitcher,
          },
        ),
      )
    }
  }

  const rawHitMap: CockpitLayoutHitMap = {
    width: safeWidth,
    height: safeHeight,
    ...(boardPillRect ? { boardPillRect } : {}),
    ...(boardSwitcherBox ? { boardSwitcherBox } : {}),
    ...(boardSwitcherRows ? { boardSwitcherRows } : {}),
    ...(workersBoardFilterTabs ? { workersBoardFilterTabs } : {}),
    ...(runnerSetupHitMap ? { runnerSetupHitMap } : {}),
    viewTabs,
    stageTabs,
    ...(doneToggleRect ? { doneToggleRect } : {}),
    ...(emptyDoneToggleRect ? { emptyDoneToggleRect } : {}),
    ...(humanGateBanner ? { humanGateBanner } : {}),
    panes,
    ...(helpBox ? { helpBox } : {}),
    ...(helpMaxScrollOffset !== undefined ? { helpMaxScrollOffset } : {}),
    ...(confirmStopRect ? { confirmStopRect } : {}),
    ...(confirmTakeoverRect ? { confirmTakeoverRect } : {}),
  }

  return {
    lines: applyOuterHorizontalMargin(lines.slice(0, safeHeight), safeWidth, outerMarginX),
    hitMap: offsetCockpitHitMapX(rawHitMap, outerMarginX),
  }
}

function renderInteractiveCockpit(
  state: CockpitState,
  width: number,
  height: number,
  palette: AnsiPalette,
  hyperlink: boolean,
  focused = true,
  nowMs?: number,
): string {
  return renderInteractiveCockpitFrame(
    state,
    width,
    height,
    palette,
    hyperlink,
    focused,
    nowMs,
  ).lines.join('\n')
}

function renderSnapshotCockpit(
  state: CockpitState,
  width: number,
  palette: AnsiPalette,
  hyperlink: boolean,
  nowMs?: number,
): string {
  const safeWidth = Math.max(40, Math.floor(width))
  const lines: string[] = []
  const board = state.snapshot.board
  const formatLink = (url: string) => (hyperlink ? formatOsc8Hyperlink(url) : url)

  const mastheadLayout = selectMastheadLayout(safeWidth, undefined, palette.enabled)
  const masthead = renderBrandMasthead(state, safeWidth, palette, mastheadLayout)
  lines.push(...masthead.lines)
  lines.push(renderRule(safeWidth, palette))
  lines.push(
    renderWorkspaceSwitcher({
      activeView: state.activeView,
      width: safeWidth,
      palette,
      counts: {
        board: getAllTabDisplayCount(state.snapshot, state.includeDoneInAll, state.stagePagination),
        docs: state.docs.pages.length,
        calendar: state.calendar.events.length,
        workers: state.workers.length,
        pausedRoles: state.pausedRoles.length,
      },
    }),
  )

  if (state.activeView === 'docs') {
    lines.push(
      ...renderDocsSnapshot({
        docs: state.docs,
        serverUrl: state.serverUrl,
        projectId: state.projectId,
        width: safeWidth,
        palette,
        hyperlink,
      }),
    )
    const footerUpdateNotice =
      !masthead.renderedUpdateBadge && state.updateNotice ? state.updateNotice : null
    lines.push(renderRule(safeWidth, palette))
    lines.push(renderStatusToast(state, safeWidth, palette, footerUpdateNotice))
    lines.push(renderKeyHintsBar(safeWidth, palette, 'docs'))
    return `${lines.join('\n')}\n`
  }

  if (state.activeView === 'calendar') {
    lines.push(
      ...renderCalendarSnapshot({
        calendar: state.calendar,
        snapshot: state.snapshot,
        allTasks: getCalendarTasks(state),
        pages: state.docs.pages,
        serverUrl: state.serverUrl,
        projectId: state.projectId,
        width: safeWidth,
        palette,
        hyperlink,
      }),
    )
    const footerUpdateNotice =
      !masthead.renderedUpdateBadge && state.updateNotice ? state.updateNotice : null
    lines.push(renderRule(safeWidth, palette))
    lines.push(renderStatusToast(state, safeWidth, palette, footerUpdateNotice))
    lines.push(renderKeyHintsBar(safeWidth, palette, 'calendar'))
    return `${lines.join('\n')}\n`
  }

  if (state.activeView === 'workers') {
    lines.push(
      ...renderWorkersView({
        state,
        width: safeWidth,
        height: 18,
        palette,
        ...(nowMs !== undefined ? { nowMs } : {}),
      }),
    )
    const footerUpdateNotice =
      !masthead.renderedUpdateBadge && state.updateNotice ? state.updateNotice : null
    lines.push(renderRule(safeWidth, palette))
    lines.push(renderStatusToast(state, safeWidth, palette, footerUpdateNotice))
    lines.push(
      renderKeyHintsBar(safeWidth, palette, 'workers', false, Boolean(state.activeWorkerLog)),
    )
    return `${lines.join('\n')}\n`
  }

  lines.push(renderTabStrip(state, safeWidth, palette))
  lines.push(renderRule(safeWidth, palette))

  // Human-gated attention list
  const humanGated = getHumanGatedTasks(state)
  if (humanGated.length > 0) {
    lines.push(palette.boldAmber(`Human-Gated Attention (${String(humanGated.length)}):`))
    for (const item of humanGated) {
      const assignee = item.task.assignee_handle ? `@${item.task.assignee_handle}` : 'Any human'
      lines.push(
        `  ! ${item.task.key} [${assignee}] ${truncateText(item.task.title, Math.max(12, safeWidth - 30))} -> ${formatLink(item.deepLink)}`,
      )
    }
    lines.push(renderRule(safeWidth, palette))
  }

  // Board stages and tasks
  for (let colIdx = 0; colIdx < board.stage_order.length; colIdx++) {
    const stage = board.stage_order[colIdx]!
    const tasks = getColumnTasks(state.snapshot, stage)
    const stageCount = getStageDisplayCount(state.snapshot, stage, state.stagePagination)
    const stageCountLabel = stageCount === null ? '·' : String(stageCount)
    const isActiveStage = colIdx + 1 === state.selectedColumnIndex
    const activeColMarker = isActiveStage ? '*' : ' '
    const stageHeader = `${activeColMarker} [${stage}] (${stageCountLabel})`
    lines.push(isActiveStage ? palette.boldOrange(stageHeader) : stageHeader)
    const keyColWidth = tasks.reduce((max, t) => Math.max(max, visibleLength(t.key)), 6)
    for (let taskIdx = 0; taskIdx < tasks.length; taskIdx++) {
      const task = tasks[taskIdx]!
      const selected = isActiveStage && taskIdx === state.selectedTaskIndex
      lines.push(
        renderTaskRow({
          task,
          snapshot: state.snapshot,
          selected,
          showStageBadge: false,
          keyColWidth,
          width: safeWidth,
          palette,
        }).trimEnd(),
      )
    }
  }

  // Task detail & checkpoint view
  const selectedTask = getSelectedTask(state)
  if (state.showDetail && selectedTask) {
    lines.push(renderRule(safeWidth, palette, `Detail · ${selectedTask.key}`))
    lines.push(palette.boldPaper(`${selectedTask.key} — ${selectedTask.title}`))
    lines.push(`  Status: ${selectedTask.status} | Role: ${selectedTask.role ?? 'none'}`)
    if (selectedTask.due_date) {
      lines.push(`  Due: ${selectedTask.due_date}`)
    }
    if (selectedTask.blockers.length > 0) {
      lines.push(`  Blockers: ${selectedTask.blockers.join(', ')}`)
    }
    if (selectedTask.prerequisites.length > 0) {
      lines.push(`  Prerequisites: ${selectedTask.prerequisites.join(', ')}`)
    }
    const detailUrl = taskDeepLinkUrl(
      state.serverUrl,
      state.projectId,
      state.boardId,
      selectedTask.id,
    )
    lines.push(`  Link: ${formatLink(detailUrl)}`)
    lines.push(`  Checkpoint: ${selectedTask.checkpoint ?? '(none)'}`)
    if (selectedTask.description?.trim()) {
      lines.push(`  Description: ${truncateText(selectedTask.description, safeWidth - 15)}`)
    }
  }

  const footerUpdateNotice =
    !masthead.renderedUpdateBadge && state.updateNotice ? state.updateNotice : null
  lines.push(renderRule(safeWidth, palette))
  lines.push(renderStatusToast(state, safeWidth, palette, footerUpdateNotice))
  lines.push(renderKeyHintsBar(safeWidth, palette))
  return `${lines.join('\n')}\n`
}

export function renderCockpitFrame(
  state: CockpitState,
  options: CockpitRenderOptions = {},
): CockpitRenderedFrame {
  const palette = createTuiPalette(resolveColorDepth(options.color), options.theme ?? 'dark')
  const hyperlink = options.hyperlink ?? false
  const width = options.width ?? 90
  const height = options.height ?? 28
  const focused = options.focused ?? true
  return renderInteractiveCockpitFrame(
    state,
    width,
    height,
    palette,
    hyperlink,
    focused,
    options.nowMs,
  )
}

export function renderCockpitLines(
  state: CockpitState,
  options: CockpitRenderOptions = {},
): string[] {
  return renderCockpitFrame(state, options).lines
}

function selectDocsIndex(
  state: CockpitState,
  targetIndex: number,
  opts?: { debounce?: boolean },
): { state: CockpitState; action: CockpitAction } {
  const docs = state.docs
  const loadAction = (documentId: string): CockpitAction =>
    opts?.debounce
      ? { type: 'load_document', documentId, debounce: true }
      : { type: 'load_document', documentId }

  if (docs.searchResults !== null) {
    const count = docs.searchResults.length
    if (count === 0) {
      return { state, action: { type: 'none' } }
    }
    const nextIdx = Math.max(0, Math.min(count - 1, targetIndex))
    const nextDocs: DocsViewState = {
      ...docs,
      selectedSearchIndex: nextIdx,
      readerScrollOffset: nextIdx !== docs.selectedSearchIndex ? 0 : docs.readerScrollOffset,
    }
    const docId = docs.searchResults[nextIdx]?.id
    if (docId && docId !== docs.activeDocumentId) {
      return {
        state: {
          ...state,
          docs: { ...nextDocs, activeDocumentId: docId, documentLoading: true },
        },
        action: loadAction(docId),
      }
    }
    return { state: { ...state, docs: nextDocs }, action: { type: 'none' } }
  }

  const nodes = buildDocsTreeNodes(docs.pages, docs.collapsedIds)
  if (nodes.length === 0) {
    return { state, action: { type: 'none' } }
  }
  const nextIdx = Math.max(0, Math.min(nodes.length - 1, targetIndex))
  const nextDocs: DocsViewState = {
    ...docs,
    selectedPageIndex: nextIdx,
    readerScrollOffset: nextIdx !== docs.selectedPageIndex ? 0 : docs.readerScrollOffset,
  }
  const docId = nodes[nextIdx]?.page.id
  if (docId && docId !== docs.activeDocumentId) {
    return {
      state: {
        ...state,
        docs: { ...nextDocs, activeDocumentId: docId, documentLoading: true },
      },
      action: loadAction(docId),
    }
  }
  return { state: { ...state, docs: nextDocs }, action: { type: 'none' } }
}

function selectCalendarIndex(state: CockpitState, targetIndex: number): CockpitState {
  const calendar = state.calendar
  const model = buildCalendarAgenda(calendar.events, getCalendarTasks(state), {
    showPast: calendar.showPast,
    ...(calendar.nowIso ? { nowIso: calendar.nowIso } : {}),
  })
  const count = model.items.length
  const bounded = Math.max(0, Math.min(Math.max(0, count - 1), targetIndex))
  return {
    ...state,
    calendar: {
      ...calendar,
      selectedItemIndex: bounded,
      detailScrollOffset: bounded !== calendar.selectedItemIndex ? 0 : calendar.detailScrollOffset,
      selectedLinkIndex: bounded !== calendar.selectedItemIndex ? 0 : calendar.selectedLinkIndex,
    },
  }
}

/**
 * Pure mouse reducer for `@earendil-works/pi-tui` `TuiMouseEvent` events.
 * Only handles `wheel` and left-button `click` events so `TuiAltScreen`'s native
 * drag-to-select clipboard copy and OSC-8 hyperlink clicks remain untouched.
 */
export function handleCockpitMouse(
  state: CockpitState,
  event: TuiMouseEvent,
  layout: CockpitLayoutHitMap,
): CockpitMouseResult {
  if (event.type === 'wheel') {
    const rawDelta = event.wheelDelta ?? 0
    if (rawDelta === 0) {
      return { state, action: { type: 'none' }, handled: false }
    }
    const direction = Math.sign(rawDelta)
    const textDelta = direction * Math.max(1, Math.abs(Math.trunc(rawDelta)))
    const listStep = direction * Math.min(3, Math.max(1, Math.abs(Math.trunc(rawDelta))))

    if (state.showHelp) {
      const maxOffset = layout.helpMaxScrollOffset ?? 0
      const nextOffset = Math.max(0, Math.min(maxOffset, state.helpScrollOffset + textDelta))
      return {
        state: { ...state, helpScrollOffset: nextOffset },
        action: { type: 'none' },
        handled: true,
      }
    }

    if (state.boardSwitcher) {
      const boards = state.boards ?? []
      if (boards.length > 0) {
        const nextIdx = Math.max(
          0,
          Math.min(boards.length - 1, state.boardSwitcher.selectedIndex + listStep),
        )
        return {
          state: { ...state, boardSwitcher: { ...state.boardSwitcher, selectedIndex: nextIdx } },
          action: { type: 'none' },
          handled: true,
        }
      }
      return { state, action: { type: 'none' }, handled: true }
    }

    const hitPane = layout.panes.find((pane) => rectContains(pane.rect, event.x, event.y))
    if (!hitPane) {
      return { state, action: { type: 'none' }, handled: false }
    }

    switch (hitPane.kind) {
      case 'board_list': {
        const nextState = clampTaskNavigation(state, state.selectedTaskIndex + listStep)
        return {
          state: nextState,
          action: resolveBoardListPaginationAction(nextState, listStep > 0),
          handled: true,
        }
      }
      case 'board_detail': {
        const maxOffset = hitPane.maxScrollOffset ?? 0
        const nextOffset = Math.max(0, Math.min(maxOffset, state.detailScrollOffset + textDelta))
        const nextState: CockpitState = { ...state, detailScrollOffset: nextOffset }
        return {
          state: nextState,
          action: resolveDetailScrollPaginationAction(nextState, maxOffset, textDelta > 0),
          handled: true,
        }
      }
      case 'docs_tree': {
        const currentIdx =
          state.docs.searchResults !== null
            ? state.docs.selectedSearchIndex
            : state.docs.selectedPageIndex
        const moved = selectDocsIndex(state, currentIdx + listStep, { debounce: true })
        const loadMoreAction = resolveDocsSearchPaginationAction(moved.state, listStep > 0)
        return {
          state: moved.state,
          action: loadMoreAction ?? moved.action,
          handled: true,
        }
      }
      case 'docs_reader': {
        const maxOffset = hitPane.maxScrollOffset ?? 0
        const nextOffset = Math.max(
          0,
          Math.min(maxOffset, state.docs.readerScrollOffset + textDelta),
        )
        return {
          state: {
            ...state,
            docs: { ...state.docs, readerScrollOffset: nextOffset },
          },
          action: { type: 'none' },
          handled: true,
        }
      }
      case 'calendar_agenda': {
        const model = buildCalendarAgenda(state.calendar.events, getCalendarTasks(state), {
          showPast: state.calendar.showPast,
          ...(state.calendar.nowIso ? { nowIso: state.calendar.nowIso } : {}),
        })
        const nextState = selectCalendarIndex(state, state.calendar.selectedItemIndex + listStep)
        return {
          state: nextState,
          action: resolveCalendarPaginationAction(nextState, model.items.length, listStep > 0),
          handled: true,
        }
      }
      case 'calendar_detail': {
        const maxOffset = hitPane.maxScrollOffset ?? 0
        const nextOffset = Math.max(
          0,
          Math.min(maxOffset, state.calendar.detailScrollOffset + textDelta),
        )
        return {
          state: {
            ...state,
            calendar: { ...state.calendar, detailScrollOffset: nextOffset },
          },
          action: { type: 'none' },
          handled: true,
        }
      }
      case 'workers_list':
        return {
          state: clampWorkerSelection(state, state.selectedWorkerIndex + listStep),
          action: { type: 'none' },
          handled: true,
        }
      case 'workers_log': {
        // Activity / Worker log scroll=0 is bottom (live tail); wheel up (textDelta < 0) increases scroll.
        const maxOffset = hitPane.maxScrollOffset ?? 0
        if (state.activeWorkerLog) {
          const nextScroll = Math.max(
            0,
            Math.min(maxOffset, state.activeWorkerLog.scroll - textDelta),
          )
          return {
            state: {
              ...state,
              activeWorkerLog: {
                ...state.activeWorkerLog,
                scroll: nextScroll,
                followBottom: nextScroll === 0,
              },
            },
            action: { type: 'none' },
            handled: true,
          }
        }
        const nextScroll = Math.max(0, Math.min(maxOffset, state.activityLogScroll - textDelta))
        return {
          state: { ...state, activityLogScroll: nextScroll },
          action: { type: 'none' },
          handled: true,
        }
      }
      case 'help_content': {
        const maxOffset = hitPane.maxScrollOffset ?? layout.helpMaxScrollOffset ?? 0
        const nextOffset = Math.max(0, Math.min(maxOffset, state.helpScrollOffset + textDelta))
        return {
          state: { ...state, helpScrollOffset: nextOffset },
          action: { type: 'none' },
          handled: true,
        }
      }
    }
  }

  if (event.type !== 'click' || event.button !== 'left') {
    return { state, action: { type: 'none' }, handled: false }
  }

  // Help overlay: tapping outside the modal box closes Help; tapping inside does not dismiss
  if (state.showHelp) {
    if (layout.helpBox && !rectContains(layout.helpBox, event.x, event.y)) {
      return {
        state: { ...state, showHelp: false, helpScrollOffset: 0 },
        action: { type: 'none' },
        handled: true,
      }
    }
    return { state, action: { type: 'none' }, handled: false }
  }

  // Native Runner Setup screen: delegate clicks to Runner Setup hit map and absorb clicks outside
  if (state.runnerSetup) {
    if (layout.runnerSetupHitMap) {
      const res = handleRunnerSetupMouse(state.runnerSetup, event, layout.runnerSetupHitMap)
      return {
        state: { ...state, runnerSetup: res.state },
        action:
          res.action.type === 'save'
            ? { type: 'runner_setup_save', startRunner: res.action.startRunner }
            : res.action.type === 'cancel'
              ? { type: 'runner_setup_cancel' }
              : { type: 'none' },
        handled: true,
      }
    }
    return { state, action: { type: 'none' }, handled: true }
  }

  // Native Board Switcher popover: click row to switch board, click outside to close
  if (state.boardSwitcher) {
    const boards = state.boards ?? []
    if (layout.boardSwitcherRows) {
      const hitRow = layout.boardSwitcherRows.find((r) => r.y === event.y)
      if (
        hitRow &&
        layout.boardSwitcherBox &&
        rectContains(layout.boardSwitcherBox, event.x, event.y)
      ) {
        const chosen = boards[hitRow.index]
        if (!chosen) {
          return {
            state: { ...state, boardSwitcher: null },
            action: { type: 'none' },
            handled: true,
          }
        }
        if (chosen.id === state.boardId) {
          return {
            state: {
              ...state,
              activeView: 'board',
              boardSwitcher: null,
              statusMessage: `Viewing ${chosen.name} (${chosen.key}).`,
            },
            action: { type: 'none' },
            handled: true,
          }
        }
        return {
          state: {
            ...state,
            activeView: 'board',
            boardSwitcher: null,
            statusMessage: `Switching board to ${chosen.name} (${chosen.key})…`,
          },
          action: { type: 'switch_board', boardId: chosen.id },
          handled: true,
        }
      }
    }
    if (layout.boardSwitcherBox && !rectContains(layout.boardSwitcherBox, event.x, event.y)) {
      return {
        state: { ...state, boardSwitcher: null, statusMessage: 'Closed board switcher.' },
        action: { type: 'none' },
        handled: true,
      }
    }
    return { state, action: { type: 'none' }, handled: true }
  }

  // Click active board pill in Masthead to open Board Switcher (multi-board projects)
  if (layout.boardPillRect && rectContains(layout.boardPillRect, event.x, event.y)) {
    const opened = openBoardSwitcher(state)
    return { ...opened, handled: true }
  }

  // Interactive takeover confirmation: clicking confirm stops running headless worker and takes over;
  // clicking outside cancels cleanly.
  let clearedConfirmStop = false
  if (state.confirmTakeoverWorker) {
    const targetWorker = state.confirmTakeoverWorker
    if (layout.confirmTakeoverRect && rectContains(layout.confirmTakeoverRect, event.x, event.y)) {
      return {
        state: {
          ...state,
          confirmTakeoverWorker: null,
          confirmTakeoverWarning: null,
          statusMessage: `Stopping headless run and taking over ${targetWorker.taskKey}…`,
        },
        action: { type: 'takeover_worker', worker: targetWorker, stopRunning: true },
        handled: true,
      }
    }
    state = {
      ...state,
      confirmTakeoverWorker: null,
      confirmTakeoverWarning: null,
      statusMessage: 'Cancelled takeover.',
    }
    clearedConfirmStop = true
  }

  // Destructive worker-stop confirmation: only clicking the explicit confirm affordance confirms;
  // any click outside cancels confirmation before processing tab/pane navigation.
  if (state.confirmStopWorker) {
    const targetWorker = state.confirmStopWorker
    if (layout.confirmStopRect && rectContains(layout.confirmStopRect, event.x, event.y)) {
      return {
        state: {
          ...state,
          confirmStopWorker: null,
          statusMessage: `Stopping worker ${targetWorker.taskKey} (${targetWorker.host}:${targetWorker.target})…`,
        },
        action: { type: 'stop_worker', worker: targetWorker },
        handled: true,
      }
    }
    state = {
      ...state,
      confirmStopWorker: null,
      statusMessage: 'Cancelled worker stop.',
    }
    clearedConfirmStop = true
  }

  const unhandled = (): CockpitMouseResult => ({
    state,
    action: { type: 'none' },
    handled: clearedConfirmStop,
  })

  // Top workspace switcher tabs (1 Board · 2 Docs · 3 Calendar · 4 Workers)
  const hitViewTab = layout.viewTabs.find((tab) => rectContains(tab.rect, event.x, event.y))
  if (hitViewTab) {
    if (hitViewTab.view === state.activeView) {
      return { state, action: { type: 'none' }, handled: true }
    }
    return {
      state: switchWorkspaceView(state, hitViewTab.view),
      action: { type: 'switch_view', view: hitViewTab.view },
      handled: true,
    }
  }

  // Board stage sub-bar tabs, inline Done toggle, & Human Gate banner
  if (state.activeView === 'board') {
    const hitStageTab = layout.stageTabs.find((tab) => rectContains(tab.rect, event.x, event.y))
    if (hitStageTab) {
      const nextState = switchTab(state, hitStageTab.columnIndex)
      return {
        state: nextState,
        action: resolveSwitchTabAction(nextState),
        handled: true,
      }
    }
    if (
      state.selectedColumnIndex === 0 &&
      ((layout.doneToggleRect && rectContains(layout.doneToggleRect, event.x, event.y)) ||
        (layout.emptyDoneToggleRect && rectContains(layout.emptyDoneToggleRect, event.x, event.y)))
    ) {
      const toggled = toggleIncludeDoneInAll(state)
      return {
        ...toggled,
        handled: true,
      }
    }
    if (layout.humanGateBanner && rectContains(layout.humanGateBanner, event.x, event.y)) {
      const firstGated = getHumanGatedTasks(state)[0]
      if (!firstGated) {
        return { state, action: { type: 'none' }, handled: false }
      }
      return {
        state: {
          ...state,
          statusMessage: `Opening human gate ${firstGated.task.key}: ${firstGated.deepLink}`,
        },
        action: { type: 'open_link', url: firstGated.deepLink, task: firstGated.task },
        handled: true,
      }
    }
  }

  // Workers board filter strip pills (`All` vs individual watched board)
  if (state.activeView === 'workers' && layout.workersBoardFilterTabs) {
    const hitFilter = layout.workersBoardFilterTabs.find((t) =>
      rectContains(t.rect, event.x, event.y),
    )
    if (hitFilter) {
      const nextBoard = hitFilter.boardId
        ? getWorkersFilterBoards(state).find((b) => b.id === hitFilter.boardId)
        : null
      return {
        state: {
          ...state,
          workersBoardFilter: hitFilter.boardId,
          selectedWorkerIndex: 0,
          activityLogScroll: 0,
          expandedActivityIndex: null,
          statusMessage: nextBoard
            ? `Workers filter: ${nextBoard.key} (${nextBoard.name})`
            : 'Workers filter: All boards',
        },
        action: { type: 'none' },
        handled: true,
      }
    }
  }

  // Pane row hit-testing
  const hitPane = layout.panes.find((pane) => rectContains(pane.rect, event.x, event.y))
  if (!hitPane) {
    return unhandled()
  }

  const isDoubleClick = (event.clickCount ?? 1) >= 2

  if (hitPane.kind === 'board_list' && hitPane.rows) {
    const row = hitPane.rows.find((r) => r.y === event.y)
    if (!row) {
      return unhandled()
    }
    const alreadySelected = row.index === state.selectedTaskIndex
    const selectedState = clampTaskNavigation(state, row.index)
    if (alreadySelected || isDoubleClick) {
      const activated = handleCockpitKey(selectedState, '\r', { hitMap: layout })
      return { ...activated, handled: true }
    }
    return { state: selectedState, action: { type: 'none' }, handled: true }
  }

  if (hitPane.kind === 'docs_tree' && hitPane.rows) {
    const row = hitPane.rows.find((r) => r.y === event.y)
    if (!row) {
      return unhandled()
    }
    const isSearch = state.docs.searchResults !== null
    const alreadySelected = isSearch
      ? row.index === state.docs.selectedSearchIndex
      : row.index === state.docs.selectedPageIndex
    if (!alreadySelected && !isDoubleClick) {
      const selected = selectDocsIndex(state, row.index)
      return { ...selected, handled: true }
    }

    const selected = selectDocsIndex(state, row.index)
    if (!isSearch) {
      const node = getSelectedDocNode(selected.state.docs)
      if (node && node.hasChildren) {
        const nextCollapsed = node.collapsed
          ? selected.state.docs.collapsedIds.filter((id) => id !== node.page.id)
          : [...selected.state.docs.collapsedIds, node.page.id]
        return {
          state: {
            ...selected.state,
            docs: { ...selected.state.docs, collapsedIds: nextCollapsed },
          },
          action: selected.action,
          handled: true,
        }
      }
    }

    const activated = handleCockpitKey(selected.state, '\r', { hitMap: layout })
    return {
      state: activated.state,
      action: activated.action.type !== 'none' ? activated.action : selected.action,
      handled: true,
    }
  }

  if (hitPane.kind === 'calendar_agenda' && hitPane.rows) {
    const row = hitPane.rows.find((r) => r.y === event.y)
    if (!row) {
      return unhandled()
    }
    const alreadySelected = row.index === state.calendar.selectedItemIndex
    const selectedState = selectCalendarIndex(state, row.index)
    if (alreadySelected || isDoubleClick) {
      const activated = handleCockpitKey(selectedState, '\r', { hitMap: layout })
      return { ...activated, handled: true }
    }
    return { state: selectedState, action: { type: 'none' }, handled: true }
  }

  if (hitPane.kind === 'calendar_detail' && hitPane.rows) {
    const row = hitPane.rows.find((r) => r.y === event.y)
    if (!row) {
      return { state, action: { type: 'none' }, handled: false }
    }
    const jumped = jumpToCalendarLink(state, row.index)
    return { ...jumped, handled: true }
  }

  if (hitPane.kind === 'workers_list' && hitPane.workerRows) {
    const row = hitPane.workerRows.find((r) => r.y === event.y)
    if (!row) {
      return unhandled()
    }
    // Single tap on [u] resume affordance immediately resumes that paused (board, role)
    if (
      row.kind === 'paused' &&
      row.role &&
      row.resumeRect &&
      rectContains(row.resumeRect, event.x, event.y)
    ) {
      const selectedState = clampWorkerSelection(state, row.index)
      const label =
        isMultiBoardWorkersFleet(state) && row.boardKey ? `${row.boardKey} · ${row.role}` : row.role
      return {
        state: {
          ...selectedState,
          statusMessage: `Resuming role "${label}"…`,
        },
        action: {
          type: 'resume_role',
          role: row.role,
          ...(row.boardId ? { boardId: row.boardId } : {}),
          ...(row.boardKey ? { boardKey: row.boardKey } : {}),
        },
        handled: true,
      }
    }
    const alreadySelected = row.index === state.selectedWorkerIndex
    const selectedState = clampWorkerSelection(state, row.index)
    if (alreadySelected || isDoubleClick) {
      const activated = handleCockpitKey(selectedState, '\r', { hitMap: layout })
      return { ...activated, handled: true }
    }
    return { state: selectedState, action: { type: 'none' }, handled: true }
  }

  if (hitPane.kind === 'workers_log' && !state.activeWorkerLog && hitPane.rows) {
    const row = hitPane.rows.find((r) => r.y === event.y)
    if (!row) {
      return unhandled()
    }
    const nextExpanded = state.expandedActivityIndex === row.index ? null : row.index
    return {
      state: {
        ...state,
        expandedActivityIndex: nextExpanded,
        statusMessage:
          nextExpanded !== null
            ? 'Expanded activity entry (J/K prev/next · e/Esc collapse).'
            : 'Collapsed activity entry.',
      },
      action: { type: 'none' },
      handled: true,
    }
  }

  return unhandled()
}

export function renderCockpit(state: CockpitState, options: CockpitRenderOptions = {}): string {
  const palette = createTuiPalette(resolveColorDepth(options.color), options.theme ?? 'dark')
  const hyperlink = options.hyperlink ?? false
  const width = options.width ?? 90

  if (options.interactive || options.height !== undefined) {
    return renderInteractiveCockpit(
      state,
      width,
      options.height ?? 28,
      palette,
      hyperlink,
      options.focused ?? true,
      options.nowMs,
    )
  }

  return renderSnapshotCockpit(state, width, palette, hyperlink, options.nowMs)
}

export interface LaunchTaskFromCockpitOptions {
  client?: unknown
  projectId: string
  boardId: string
  task: BoardTaskSummary
  agent: string
  model?: string
  permissions?: AgentPermissionMode
  repoRoot: string
  homeDir?: string
  inPlace?: boolean
  worktreeBootstrap?: string
  customTemplates?: Record<string, CustomAgentTemplate>
  worktreeProvider?: WorktreeProvider
  spawner?: AgentSpawner
}

export async function launchTaskFromCockpit(options: LaunchTaskFromCockpitOptions): Promise<{
  runId: string
  sessionId?: string
  worktreePath: string
  inPlace: boolean
  mcpConfigured: boolean
  mcpSetupHint?: string
  worktreeNotice?: string
  target?: WorkerTargetInfo
  handle?: SpawnedAgentHandle
}> {
  const runId = randomUUID()

  const provider = options.worktreeProvider ?? new GitWorktreeManager()
  const resolvedInPlace =
    options.inPlace ?? (options.worktreeProvider ? undefined : !isGitRepository(options.repoRoot))
  const wt = await provider.ensureWorktree({
    repoRoot: options.repoRoot,
    taskKey: options.task.key,
    ...(resolvedInPlace !== undefined ? { inPlace: resolvedInPlace } : {}),
    ...(options.worktreeBootstrap ? { bootstrapCommand: options.worktreeBootstrap } : {}),
  })

  const spec = buildAgentLaunchSpec({
    agent: options.agent,
    ...(options.model ? { model: options.model } : {}),
    ...(options.permissions ? { permissions: options.permissions } : {}),
    task: {
      projectId: options.projectId,
      boardId: options.boardId,
      taskId: options.task.id,
      taskKey: options.task.key,
      taskTitle: options.task.title,
      role: options.task.role ?? null,
      runId,
      worktreePath: wt.path,
      inPlace: wt.inPlace,
      checkpoint: options.task.checkpoint ?? null,
    },
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    workspaceDir: options.repoRoot,
    ...(options.customTemplates ? { customTemplates: options.customTemplates } : {}),
  })

  const spawner = options.spawner ?? defaultAgentSpawner
  const handle = await spawner(spec)

  return {
    runId,
    ...(spec.sessionId ? { sessionId: spec.sessionId } : {}),
    worktreePath: wt.path,
    inPlace: wt.inPlace,
    mcpConfigured: spec.mcpConfigured,
    ...(spec.mcpSetupHint ? { mcpSetupHint: spec.mcpSetupHint } : {}),
    ...(wt.notice ? { worktreeNotice: wt.notice } : {}),
    ...(handle.target ? { target: handle.target } : {}),
    handle,
  }
}
