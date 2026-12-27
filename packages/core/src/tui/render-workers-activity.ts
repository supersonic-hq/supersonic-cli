import { hasEmptyStateTopInset } from '../tui-layout'
import { padRightVisible, truncateText, visibleLength, wrapText } from './text'
import type {
  AnsiPalette,
  CockpitRowHitTarget,
  CockpitRunnerActivityEntry,
  CockpitState,
} from './types'
import { getFilteredWorkersViewData } from './workers-state'

export function formatActivityIcon(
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

export function styleActivityText(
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

export function styleActivityCountBadge(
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

export function formatCompactActivityMessage(message: string, maxWidth: number): string {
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

export function formatActivityMessageWithBoardPrefix(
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

export function renderCollapsedActivityLine(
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

export function renderExpandedActivityLines(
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

export function renderActivityLogPane(params: {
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
