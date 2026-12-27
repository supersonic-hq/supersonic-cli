import {
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import type { AnsiPalette, CockpitRect, CockpitState } from './types'

export function formatRelativeDuration(absMs: number): string {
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

export function stripAnsi(input: string): string {
  return stripTerminalSequences(input)
}

export function visibleLength(input: string): number {
  return visibleWidth(input)
}

export function sanitizeSingleLine(text: string): string {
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

export function padRightVisible(text: string, width: number): string {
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

export function truncateTitle(input: string, maxWidth: number): string {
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

export function renderRule(
  width: number,
  palette: AnsiPalette,
  title?: string,
  meta?: string,
): string {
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

export interface PaneHeaderRightAction {
  plain: string
  styled: string
  compactPlain: string
  compactStyled: string
}

export function renderPaneHeaderRule(params: {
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

export function renderMutedSectionDivider(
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

export function renderConnectionBadge(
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
