import {
  computeBoardListenerRoleCounts,
  pruneExpiredBoardListeners,
  type BoardListener,
  type BoardListenerSource,
} from '../listeners'
import { formatRelativeDuration, padRightVisible, truncateText, visibleLength } from './text'
import type { AnsiPalette, BoardListenerDisplayEntry, CockpitState } from './types'
import { getFilteredWorkersViewData } from './workers-state'

export function getActiveListenersForBoard(
  state: CockpitState,
  nowMs = Date.now(),
): BoardListener[] | null {
  const fromMap = state.boardListenersByBoardId?.[state.boardId]
  const raw = fromMap ?? state.boardListeners
  if (raw === undefined) {
    return null
  }
  return pruneExpiredBoardListeners(raw, nowMs)
}

export function getFilteredBoardListenerEntries(
  state: CockpitState,
  nowMs = Date.now(),
): { loaded: boolean; entries: BoardListenerDisplayEntry[] } {
  const hasMap = state.boardListenersByBoardId !== undefined
  const hasCurrent = state.boardListeners !== undefined
  if (!hasMap && !hasCurrent) {
    return { loaded: false, entries: [] }
  }

  const filteredFleet = getFilteredWorkersViewData(state)
  const filterBoardId = filteredFleet.activeFilterId
  const boardKeyById = new Map<string, string>()
  for (const board of state.boards ?? []) {
    boardKeyById.set(board.id, board.key)
  }
  if (!boardKeyById.has(state.snapshot.board.id)) {
    boardKeyById.set(state.snapshot.board.id, state.snapshot.board.key)
  }

  const entries: BoardListenerDisplayEntry[] = []
  const seen = new Set<string>()
  const addBoardListeners = (boardId: string, listeners: readonly BoardListener[]) => {
    if (filterBoardId && boardId !== filterBoardId) {
      return
    }
    const boardKey = boardKeyById.get(boardId)
    for (const listener of pruneExpiredBoardListeners(listeners, nowMs)) {
      const dedupeKey = `${boardId}:${listener.worker_id}`
      if (seen.has(dedupeKey)) {
        continue
      }
      seen.add(dedupeKey)
      entries.push({
        boardId,
        ...(boardKey ? { boardKey } : {}),
        listener,
        isLocal: Boolean(state.localWorkerId && listener.worker_id === state.localWorkerId),
      })
    }
  }

  if (state.boardListenersByBoardId) {
    for (const [boardId, listeners] of Object.entries(state.boardListenersByBoardId)) {
      addBoardListeners(boardId, listeners)
    }
  }
  if (state.boardListeners) {
    addBoardListeners(state.boardId, state.boardListeners)
  }

  return { loaded: true, entries }
}

export function formatListenerSourceLabel(source: BoardListenerSource, isLocal: boolean): string {
  if (source === 'tui') {
    return isLocal ? 'TUI (local)' : 'TUI'
  }
  if (source === 'skill') {
    return 'Skill'
  }
  return 'Stream'
}

export function formatListenerModeLabel(
  listener: Pick<BoardListener, 'mode' | 'poll_interval_seconds'>,
): string {
  if (listener.mode === 'poll' && listener.poll_interval_seconds !== null) {
    const sec = listener.poll_interval_seconds
    if (sec < 60) {
      return `Poll · ${String(sec)}s`
    }
    const mins = Math.floor(sec / 60)
    const rem = sec % 60
    return rem === 0 ? `Poll · ${String(mins)}m` : `Poll · ${String(mins)}m${String(rem)}s`
  }
  return 'Live'
}

export function renderBoardListenersStrip(
  state: CockpitState,
  width: number,
  palette: AnsiPalette,
  nowMs = Date.now(),
): string | null {
  const activeListeners = getActiveListenersForBoard(state, nowMs)
  const roles = state.snapshot.board.roles
  if (activeListeners === null || roles.length === 0 || width <= 0) {
    return null
  }

  const counts = computeBoardListenerRoleCounts(roles, activeListeners, nowMs)
  const coveredRoles = roles.filter((role) => (counts[role] ?? 0) > 0).length
  const totalWorkers = activeListeners.length
  const prefixPlain = palette.enabled ? 'Listeners  ' : 'Listeners: '
  const prefixStyled = palette.slate(prefixPlain)

  // Compact per-role indicators when <= 4 roles and they fit cleanly on one line
  if (roles.length <= 4 && width >= 64) {
    const pills = roles.map((role) => {
      const count = counts[role] ?? 0
      const covered = count > 0
      if (!palette.enabled) {
        return covered ? `* ${role} ${String(count)}` : `o ${role} 0`
      }
      return covered
        ? `${palette.teal('●')} ${palette.paper(role)} ${palette.tealHi(String(count))}`
        : `${palette.slate('○')} ${palette.slate(role)} ${palette.slate('0')}`
    })
    const line = `${prefixStyled}${pills.join('  ')}`
    if (visibleLength(line) <= width) {
      return padRightVisible(line, width)
    }
  }

  // Collapsed summary trigger for narrow viewports (< 64 cols) or larger role sets (> 4 roles)
  let summaryStyled: string
  if (coveredRoles > 0) {
    const workerSuffix =
      width >= 48 ? ` · ${String(totalWorkers)} ${totalWorkers === 1 ? 'worker' : 'workers'}` : ''
    summaryStyled = palette.enabled
      ? `${palette.teal('●')} ${palette.paper(`${String(coveredRoles)}/${String(roles.length)} roles live`)}${workerSuffix ? palette.slate(workerSuffix) : ''}`
      : `* ${String(coveredRoles)}/${String(roles.length)} roles live${workerSuffix}`
  } else {
    const noListenersText =
      width >= 48
        ? `0/${String(roles.length)} roles live · no listeners`
        : `0/${String(roles.length)} live`
    summaryStyled = palette.enabled
      ? `${palette.slate('○')} ${palette.slate(noListenersText)}`
      : `o ${noListenersText}`
  }

  const full = `${prefixStyled}${summaryStyled}`
  if (visibleLength(full) <= width) {
    return padRightVisible(full, width)
  }
  return padRightVisible(truncateText(full, width), width)
}

export function renderBoardListenerRow(params: {
  entry: BoardListenerDisplayEntry
  width: number
  palette: AnsiPalette
  nowMs?: number
  showBoardPrefix?: boolean
}): string {
  const { entry, width, palette, showBoardPrefix = false } = params
  if (width <= 0) {
    return ''
  }
  const nowMs = params.nowMs ?? Date.now()
  const { listener, isLocal } = entry
  const compact = width < 64

  const dot = palette.enabled ? palette.teal('●') : '*'
  const boardPart =
    showBoardPrefix && entry.boardKey
      ? palette.enabled
        ? `${palette.orange(entry.boardKey)} ${palette.slate('·')} `
        : `${entry.boardKey} · `
      : ''

  const sourceLabel = formatListenerSourceLabel(listener.source, isLocal)
  const sourceStyled = palette.enabled
    ? isLocal
      ? palette.boldTeal(sourceLabel)
      : palette.boldPaper(sourceLabel)
    : sourceLabel

  const modeLabel = formatListenerModeLabel(listener)
  const modeStyled = palette.enabled
    ? listener.mode === 'live'
      ? palette.teal(modeLabel)
      : palette.slate(modeLabel)
    : modeLabel

  const owner = listener.owner_handle ? `@${listener.owner_handle.replace(/^@/, '')}` : undefined
  const ownerStyled = owner ? palette.slate(owner) : ''

  const rolesText = listener.roles.join(', ')
  const rolesStyled = palette.paper(rolesText)

  const sep = palette.slate(' · ')
  const leftParts = [sourceStyled, modeStyled, ...(ownerStyled ? [ownerStyled] : []), rolesStyled]
  const bodyCore = `${dot} ${boardPart}${leftParts.join(sep)}`
  const leftCore = `  ${bodyCore}`

  const expiresMs = Date.parse(listener.expires_at)
  const remainingMs = Number.isNaN(expiresMs) ? 0 : Math.max(0, expiresMs - nowMs)
  const expiryPlain = remainingMs > 0 ? formatRelativeDuration(remainingMs) : 'expiring'
  const rightPad = palette.enabled ? 1 : 0

  if (!compact && visibleLength(leftCore) + 2 + visibleLength(expiryPlain) + rightPad <= width) {
    const gap = width - visibleLength(leftCore) - visibleLength(expiryPlain) - rightPad
    return `${leftCore}${' '.repeat(gap)}${palette.slate(expiryPlain)}${' '.repeat(rightPad)}`
  }

  if (width < 2) {
    return padRightVisible(truncateText(bodyCore, width), width)
  }

  return padRightVisible(`  ${truncateText(bodyCore, width - 2)}`, width)
}
