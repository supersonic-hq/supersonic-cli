import {
  getPixelColorSpec,
  type ColorDepth,
  type PixelColorToken,
  type TuiTheme,
} from '../tui-theme'
import { getAllTabDisplayCount, getHumanGatedTasks } from './state'
import { renderConnectionBadge, truncateText, visibleLength } from './text'
import type { AnsiPalette, CockpitRect, CockpitState, CockpitUpdateNotice } from './types'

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

export type MastheadLayout = 'full' | 'compact3' | 'compact2' | 'single'

export function selectMastheadLayout(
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
  const canQuickUpdate = notice.canSelfUpdate !== false
  if (!palette.enabled) {
    if (variant === 'full') {
      if (notice.kind === 'staged') {
        return `↑ ${versionLabel} ready · U reload`
      }
      return canQuickUpdate
        ? `↑ ${versionLabel} · U update`
        : `↑ ${versionLabel} · supersonic update`
    }
    if (variant === 'compact') {
      return notice.kind === 'staged' ? `↑ ${versionLabel} ready` : `↑ ${versionLabel} update`
    }
    return `↑ ${versionLabel}`
  }

  if (variant === 'full') {
    if (notice.kind === 'staged') {
      return `${palette.teal('↑')} ${palette.tealHi(versionLabel)} ${palette.slate('ready · ')}${palette.boldPaper('U')} ${palette.slate('reload')}`
    }
    return canQuickUpdate
      ? `${palette.teal('↑')} ${palette.paper(versionLabel)} ${palette.slate('· ')}${palette.boldPaper('U')} ${palette.slate('update')}`
      : `${palette.teal('↑')} ${palette.paper(versionLabel)} ${palette.slate('· supersonic update')}`
  }
  if (variant === 'compact') {
    return notice.kind === 'staged'
      ? `${palette.teal('↑')} ${palette.tealHi(versionLabel)} ${palette.slate('ready')}`
      : `${palette.teal('↑')} ${palette.paper(versionLabel)} ${palette.slate('update')}`
  }
  return `${palette.teal('↑')} ${palette.paper(versionLabel)}`
}

export function selectUpdateBadgeForBudget(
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

export function renderBrandMasthead(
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
