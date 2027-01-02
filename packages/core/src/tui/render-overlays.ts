import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import {
  TUI_BOARD_SWITCHER_DIALOG_MAX_WIDTH,
  TUI_HELP_DIALOG_MAX_WIDTH,
  TUI_HELP_TWO_COL_MIN_INNER_WIDTH,
  computeFloatingDialogLayout,
  resolveFloatingDialogWidth,
} from '../tui-layout'
import { selectUpdateBadgeForBudget } from './brand'
import { padRightVisible, stripAnsi, truncateText, visibleLength } from './text'
import type {
  AnsiPalette,
  CockpitRect,
  CockpitRowHitTarget,
  CockpitState,
  CockpitUpdateNotice,
  CockpitWorkerItem,
} from './types'
import { formatShortWorktreePath } from './workers-state'

interface HelpEntry {
  readonly key: string
  readonly compactKey: string
  readonly desc: string
  readonly compactDesc?: string
}

export const HELP_NAV_ENTRIES: readonly HelpEntry[] = [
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

export const HELP_ACTION_ENTRIES: readonly HelpEntry[] = [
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
    key: 'r / U',
    compactKey: 'r / U',
    desc: 'Refresh / reload update',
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
    desc: 'Worker stream / stop worker',
    compactDesc: 'Stream / stop worker',
  },
  {
    key: 'v / m (Stream)',
    compactKey: 'v / m',
    desc: 'Verbose tools / raw log view',
    compactDesc: 'Verbose / raw log',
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

export const HELP_ENTRIES: readonly HelpEntry[] = [...HELP_NAV_ENTRIES, ...HELP_ACTION_ENTRIES]

export function renderHelpOverlay(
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

export function renderConfirmStopBanner(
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

export function renderConfirmTakeoverBanner(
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

export function renderStatusToast(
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

export function renderBoardSwitcherOverlay(params: {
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
