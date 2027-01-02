import type { AgentPermissionMode, CustomAgentTemplate } from '../config'
import type { BoardListener } from '../listeners'
import type { BoardSnapshot, BoardTaskSummary, TaskHistoryEntry } from '../mcp-client'
import type { AgentSpawner, RunnerPausedRole } from '../runner'
import type { Osc7501Metadata, Osc7501State } from '../terminal'
import type { ColorDepth, TuiPalette, TuiTheme } from '../tui-theme'
import type { CalendarViewState, CockpitWorkspaceView, DocsViewState } from '../tui-workspace'
import type { RunnerSetupHitMap, RunnerSetupState } from '../tui-runner-setup'
import type { WorkerStreamEvent } from '../worker-stream-parser'
import type { WorktreeProvider } from '../worktree'

export type AnsiPalette = TuiPalette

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
  canSelfUpdate?: boolean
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

export interface CockpitWorkerTelemetry {
  readonly activeToolName?: string
  readonly activeToolTarget?: string
  readonly lastActivity?: string
  readonly lastError?: string
  readonly toolCallCount: number
  readonly tokensIn?: number
  readonly tokensOut?: number
  readonly costUsd?: number
  readonly structured?: boolean
}

export interface CockpitWorkerItem {
  taskId: string
  taskKey: string
  boardId?: string
  boardKey?: string
  role: string
  agent: string
  model?: string
  thinking?: string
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
  telemetry?: CockpitWorkerTelemetry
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

export interface RecentWorkerDisplayEntry {
  readonly worker: CockpitWorkerItem
  readonly repeatCount: number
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
  model?: string
  thinking?: string
  active: number
  max: number
}

export interface BoardListenerDisplayEntry {
  readonly boardId: string
  readonly boardKey?: string
  readonly listener: BoardListener
  readonly isLocal: boolean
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
  agent?: string
  runId?: string
  host?: 'headless'
  target?: string
  logPath: string
  lines: string[]
  events?: readonly WorkerStreamEvent[]
  telemetry?: CockpitWorkerTelemetry
  structured?: boolean
  verboseTools?: boolean
  rawMode?: boolean
  renderedLineCount?: number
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
  boardListeners?: BoardListener[]
  boardListenersByBoardId?: Record<string, BoardListener[]>
  localWorkerId?: string | null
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

export interface CockpitTabsOptions {
  includeDoneInAll?: boolean
  stagePagination?: Record<string, PaginationCursorState>
}

export type CockpitAction =
  | { type: 'none' }
  | { type: 'quit' }
  | { type: 'reload_update' }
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

export interface WorkersFilterBoardOption {
  readonly id: string
  readonly key: string
  readonly name: string
  readonly activeCount: number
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

export interface LaunchTaskFromCockpitOptions {
  client?: unknown
  projectId: string
  boardId: string
  task: BoardTaskSummary
  agent: string
  model?: string
  thinking?: string
  permissions?: AgentPermissionMode
  repoRoot: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  inPlace?: boolean
  worktreeBootstrap?: string
  customTemplates?: Record<string, CustomAgentTemplate>
  worktreeProvider?: WorktreeProvider
  spawner?: AgentSpawner
}
