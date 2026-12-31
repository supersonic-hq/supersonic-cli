import { truncateToWidth } from '@earendil-works/pi-tui'
import {
  TUI_WORKERS_WIDE_MIN_WIDTH,
  hasEmptyStateTopInset,
  resolveWorkersSplitColumnWidths,
} from '../tui-layout'
import { getFilteredBoardListenerEntries, renderBoardListenerRow } from './render-listeners'
import { renderActivityLogPane } from './render-workers-activity'
import { padRightVisible, renderRule, truncateText, visibleLength, wrapText } from './text'
import type {
  AnsiPalette,
  CockpitPausedRoleItem,
  CockpitRect,
  CockpitScrollPaneHitTarget,
  CockpitState,
  CockpitWorkerItem,
  CockpitWorkerRowHitTarget,
  CockpitWorkersBoardFilterHitTarget,
  LeaseExpiryInfo,
} from './types'
import {
  formatWorkerLocation,
  formatWorkerStateBadge,
  getFilteredWorkersViewData,
  getLeaseExpiryInfo,
} from './workers-state'
import { formatWorkerLiveActivity, formatWorkerUsageSummary } from './worker-stream'

export function renderRunnerHeaderStrip(
  state: CockpitState,
  width: number,
  palette: AnsiPalette,
): string {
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
      const baseRoleLabel =
        isMultiBoard && slot.boardKey ? `${slot.boardKey} · ${slot.role}` : slot.role
      const slotMeta =
        width >= 100
          ? [slot.model?.trim(), slot.thinking?.trim()].filter((v): v is string => Boolean(v))
          : []
      const roleLabel =
        slotMeta.length > 0 ? `${baseRoleLabel} (${slotMeta.join('/')})` : baseRoleLabel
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

export function renderWorkersBoardFilterStrip(params: {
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

export function renderActiveWorkerRow(params: {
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
  const roleAgent = compact
    ? worker.role
    : [worker.role, worker.agent, worker.model?.trim(), worker.thinking?.trim()]
        .filter((part): part is string => Boolean(part))
        .join(' · ')
  const repeatPlain = repeatCount > 1 ? ` ×${String(repeatCount)}` : ''
  const repeatStyled = repeatPlain
    ? badge.kind === 'attention'
      ? palette.boldAmber(repeatPlain)
      : palette.slate(repeatPlain)
    : ''
  const leftCore = `${dotStyled} ${keyStyled} ${badgeStyled}`
  const reasonStyled = badge.kind === 'attention' ? palette.amber : palette.slate
  const liveActivity =
    worker.state === 'working' && !leaseExpired && !promptReason
      ? formatWorkerLiveActivity(worker.telemetry, { colorEnabled: palette.enabled })
      : undefined
  const liveUsage =
    worker.state === 'working' && !leaseExpired && !promptReason
      ? formatWorkerUsageSummary(worker.telemetry, {
          compact: width < 84,
          colorEnabled: palette.enabled,
        })
      : undefined
  const styleLiveActivity = (activity: NonNullable<typeof liveActivity>): string =>
    activity.kind === 'running_tool'
      ? palette.tealHi(activity.text)
      : activity.kind === 'error'
        ? palette.coral(activity.text)
        : palette.slate(activity.text)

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
      : liveActivity
        ? width >= 96
          ? `${leftCore} ${palette.slate(roleAgent)}${repeatStyled} ${palette.border('·')} ${styleLiveActivity(liveActivity)}`
          : width >= 60
            ? `${leftCore} ${palette.slate(worker.role)}${repeatStyled} ${palette.border('·')} ${styleLiveActivity(liveActivity)}`
            : `${leftCore} ${styleLiveActivity(liveActivity)}${repeatStyled}`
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
  if (liveUsage) {
    const usageWidth = visibleLength(liveUsage)
    const minLeftForUsage = visibleLength(leftCore) + (liveActivity ? 18 : 8)
    const availableForLeft = bodyWidth - usageWidth - 2 - rightPad
    if (availableForLeft >= minLeftForUsage) {
      const fittedLeft =
        visibleLength(bodyBase) > availableForLeft
          ? truncateText(bodyBase, availableForLeft)
          : bodyBase
      const gap = Math.max(1, bodyWidth - visibleLength(fittedLeft) - usageWidth - rightPad)
      line = `${markerStyled}${fittedLeft}${' '.repeat(gap)}${palette.slate(liveUsage)}${' '.repeat(rightPad)}`
    } else {
      line = `${markerStyled}${truncateText(bodyBase, bodyWidth)}`
    }
  } else if (maxRightBudget >= minLocationBudget) {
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

export function renderPausedRoleRow(params: {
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

const WORKERS_STACKED_MAX_RECENT_NARROW = 3
const WORKERS_STACKED_MAX_RECENT_MEDIUM = 4
const WORKERS_STACKED_MAX_LISTENERS = 4

export function getEmptyActiveWorkersLines(state: CockpitState, width: number): string[] {
  const emptyMsg = state.runnerConfigured
    ? 'No active workers. Press R to start runner or x on a task.'
    : 'No active workers. Press R or C to configure runner roles.'
  return wrapText(emptyMsg, Math.max(1, width - 2), 2)
}

export function renderWorkersLeftColumn(params: {
  state: CockpitState
  width: number
  height: number
  palette: AnsiPalette
  originY?: number
  nowMs?: number
  maxRecentRows?: number
  maxListenerRows?: number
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
    maxListenerRows,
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
  const listenersData = getFilteredBoardListenerEntries(state, nowMs)
  const listenerEntries = listenersData.entries
  const showBoardPrefix = filteredFleet.isMultiBoard
  const totalSelectable = workers.length + paused.length + recentEntries.length
  const selectedIdx = Math.max(
    0,
    Math.min(Math.max(0, totalSelectable - 1), state.selectedWorkerIndex),
  )

  const emptyActiveLines = workers.length === 0 ? getEmptyActiveWorkersLines(state, width) : []
  const desiredPausedBody = paused.length
  const desiredListenersBody =
    listenerEntries.length === 0
      ? 1
      : maxListenerRows !== undefined
        ? Math.min(listenerEntries.length, maxListenerRows)
        : listenerEntries.length
  const desiredRecentBody =
    maxRecentRows !== undefined
      ? Math.min(recentEntries.length, maxRecentRows)
      : recentEntries.length

  const showPaused = paused.length > 0 && height >= 4
  const minAfterPaused = 2 + (showPaused ? 2 : 0)
  const showListeners =
    listenersData.loaded &&
    (listenerEntries.length > 0 ? height - minAfterPaused >= 2 : height - minAfterPaused >= 4)
  const minAfterListeners = minAfterPaused + (showListeners ? 2 : 0)
  const showRecent = recentEntries.length > 0 && height - minAfterListeners >= 2
  const emptyActiveTopInset =
    workers.length === 0 &&
    !showPaused &&
    !showListeners &&
    !showRecent &&
    hasEmptyStateTopInset(Math.max(0, height - 1))
  const desiredActiveBody =
    workers.length === 0
      ? Math.max(1, emptyActiveLines.length + (emptyActiveTopInset ? 1 : 0))
      : workers.length

  const baseMin = 2 + (showPaused ? 2 : 0) + (showListeners ? 2 : 0) + (showRecent ? 2 : 0)
  let spacerSlack = Math.max(0, height - baseMin)
  const usePausedSpacer = sectionSpacing && showPaused && spacerSlack >= 1
  if (usePausedSpacer) {
    spacerSlack -= 1
  }
  const useListenersSpacer = sectionSpacing && showListeners && spacerSlack >= 1
  if (useListenersSpacer) {
    spacerSlack -= 1
  }
  const useRecentSpacer = sectionSpacing && showRecent && spacerSlack >= 1
  if (useRecentSpacer) {
    spacerSlack -= 1
  }

  const totalHeaders = 1 + (showPaused ? 1 : 0) + (showListeners ? 1 : 0) + (showRecent ? 1 : 0)
  const totalSpacers =
    (usePausedSpacer ? 1 : 0) + (useListenersSpacer ? 1 : 0) + (useRecentSpacer ? 1 : 0)
  const bodyPool = Math.max(0, height - totalHeaders - totalSpacers)

  let workerRowsBudget = Math.min(bodyPool, 1)
  let pausedRowsBudget = showPaused ? Math.min(bodyPool - workerRowsBudget, 1) : 0
  let listenerRowsBudget = showListeners
    ? Math.min(bodyPool - workerRowsBudget - pausedRowsBudget, 1)
    : 0
  let recentRowsBudget = showRecent
    ? Math.min(bodyPool - workerRowsBudget - pausedRowsBudget - listenerRowsBudget, 1)
    : 0
  let pool = Math.max(
    0,
    bodyPool - workerRowsBudget - pausedRowsBudget - listenerRowsBudget - recentRowsBudget,
  )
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
    if (showListeners && listenerRowsBudget < desiredListenersBody && pool > 0) {
      listenerRowsBudget += 1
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

  // Board listeners section (remote TUI, /supersonic-worker Skill, events/stream, and local TUI)
  if (showListeners && lines.length < height) {
    if (useListenersSpacer && lines.length < height) {
      lines.push(' '.repeat(width))
    }
    const effectiveListenerRows = Math.min(
      listenerRowsBudget,
      Math.max(0, height - lines.length - 1),
    )
    const overflowCount = Math.max(0, listenerEntries.length - effectiveListenerRows)
    const listenersMeta =
      overflowCount > 0
        ? `${String(listenerEntries.length)} (+${String(overflowCount)} more)`
        : String(listenerEntries.length)
    sectionRuleRowIndices.add(lines.length)
    lines.push(renderRule(width, palette, 'Board listeners', listenersMeta))
    if (listenerEntries.length === 0) {
      if (effectiveListenerRows > 0 && lines.length < height) {
        lines.push(
          padRightVisible(
            `  ${palette.slate(truncateText('No active board listeners.', Math.max(1, width - 2)))}`,
            width,
          ),
        )
      }
    } else {
      const visibleListeners = listenerEntries.slice(0, effectiveListenerRows)
      for (const entry of visibleListeners) {
        if (lines.length >= height) {
          break
        }
        lines.push(
          renderBoardListenerRow({
            entry,
            width,
            palette,
            showBoardPrefix: showBoardPrefix && !filteredFleet.activeFilterId,
            ...(nowMs !== undefined ? { nowMs } : {}),
          }),
        )
      }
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

export function renderWorkersViewWithLayout(params: {
  state: CockpitState
  width: number
  viewportWidth?: number
  height: number
  palette: AnsiPalette
  originY?: number
  nowMs?: number
  allowTopSpacer?: boolean
  hyperlink?: boolean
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

  if (layoutWidth >= TUI_WORKERS_WIDE_MIN_WIDTH && afterRunner >= 4) {
    // Wide layout (e.g. 120x34, 140x40): side-by-side Active Workers / Paused Roles / Recently finished (left) + Activity / Worker Log (right)
    const hasTopSpacer = allowTopSpacer && afterRunner >= 6
    if (hasTopSpacer) {
      lines.push(' '.repeat(width))
    }
    const remaining = afterRunner - (hasTopSpacer ? 1 : 0)
    const contentOriginY = originY + headerRowsUsed + (hasTopSpacer ? 1 : 0)
    const { leftWidth, rightInnerWidth } = resolveWorkersSplitColumnWidths(width, layoutWidth)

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
      ...(params.hyperlink !== undefined ? { hyperlink: params.hyperlink } : {}),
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
      ...(params.hyperlink !== undefined ? { hyperlink: params.hyperlink } : {}),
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

  // Medium (80..109) & Narrow (< 80 list mode): stacked Active Workers (+ Paused Roles + Board listeners + capped Recently finished) on top, Activity Log below
  const recentDisplayCount = filteredFleet.recentEntries.length
  const listenersData = getFilteredBoardListenerEntries(state, nowMs)
  const stackedListenersCount = listenersData.loaded
    ? Math.max(
        listenersData.entries.length > 0 ? 1 : 0,
        Math.min(listenersData.entries.length, WORKERS_STACKED_MAX_LISTENERS),
      )
    : 0
  const stackedMaxRecent =
    layoutWidth < 64 ? WORKERS_STACKED_MAX_RECENT_NARROW : WORKERS_STACKED_MAX_RECENT_MEDIUM
  const minTopCore =
    2 +
    (filteredFleet.pausedRoles.length > 0 ? 2 : 0) +
    (stackedListenersCount > 0 ? 2 : 0) +
    (recentDisplayCount > 0 ? 2 : 0)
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
  const listenersNeed =
    listenersData.loaded && (listenersData.entries.length > 0 || remainingForPanes >= 10)
      ? 1 + 1 + Math.max(1, Math.min(listenersData.entries.length, WORKERS_STACKED_MAX_LISTENERS))
      : 0
  const recentNeed =
    recentDisplayCount > 0 ? 1 + 1 + Math.min(recentDisplayCount, stackedMaxRecent) : 0
  const actualTopNeed = activeNeed + pausedNeed + listenersNeed + recentNeed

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
    maxListenerRows: WORKERS_STACKED_MAX_LISTENERS,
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
    ...(params.hyperlink !== undefined ? { hyperlink: params.hyperlink } : {}),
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

export function renderWorkersView(params: {
  state: CockpitState
  width: number
  height: number
  palette: AnsiPalette
  nowMs?: number
  hyperlink?: boolean
}): string[] {
  return renderWorkersViewWithLayout(params).lines
}
