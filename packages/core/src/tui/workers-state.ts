import type { BoardTaskSummary } from '../mcp-client'
import { getHumanGatedTasks } from './state'
import { formatRelativeDuration } from './text'
import type {
  CockpitOsc7501Status,
  CockpitPausedRoleItem,
  CockpitRoleConcurrency,
  CockpitRunnerActivityEntry,
  CockpitState,
  CockpitWorkerItem,
  LeaseExpiryInfo,
  RecentWorkerDisplayEntry,
  WorkerStateBadge,
  WorkersFilterBoardOption,
} from './types'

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

export function matchesBoardFilter(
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

export function getFilteredWorkersViewData(state: CockpitState): {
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

export function formatShortWorktreePath(worktreePath: string): string {
  const marker = '.supersonic/worktrees/'
  const idx = worktreePath.indexOf(marker)
  return idx >= 0 ? worktreePath.slice(idx) : worktreePath
}

export function formatWorkerLocation(worker: CockpitWorkerItem): string {
  const log = worker.logPath ?? worker.target
  const marker = '.supersonic/runs/'
  const idx = log.indexOf(marker)
  return idx >= 0 ? log.slice(idx) : log
}
