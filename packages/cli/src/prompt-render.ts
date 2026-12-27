import type { Readable, Writable } from 'node:stream'
import {
  SUPERSONIC_JET_GRID_COMPACT2,
  createTuiPalette,
  detectColorDepth,
  renderHalfBlockPixelArt,
  resolveColorDepth,
  resolveTuiTheme,
  resolveTuiThemeAsync,
  stripAnsi,
  truncateToWidth,
  visibleWidth,
  type ColorDepth,
  type TuiPalette,
  type TuiTheme,
  type TuiThemePreference,
} from '@supersonic/core'
import { isTtyStream } from './runner-wizard'
import type { TtyWritable } from './tui-session'

export const EMBLEM_MIN_WIDTH = 56
export const DEFAULT_PROMPT_WIDTH = 80
export const MIN_PROMPT_WIDTH = 32
export const MAX_CARD_WIDTH = 76
export const FILTER_THRESHOLD = 5

export class PromptCancelledError extends Error {
  constructor(message = 'Cancelled.') {
    super(message)
    this.name = 'PromptCancelledError'
  }
}

export interface PromptThemeContext {
  palette: TuiPalette
  width: number
}

export interface ResolvePromptThemeOptions {
  env?: NodeJS.ProcessEnv
  theme?: TuiThemePreference
  color?: boolean | ColorDepth
  input?: Readable
  output?: Writable
  probeOsc11?: boolean
}

export function readPromptWidth(output?: Writable, fallback = DEFAULT_PROMPT_WIDTH): number {
  const cols = (output as TtyWritable | undefined)?.columns
  if (typeof cols === 'number' && Number.isFinite(cols) && cols > 0) {
    return Math.max(MIN_PROMPT_WIDTH, Math.floor(cols))
  }
  return fallback
}

export function resolvePromptPaletteSync(options: ResolvePromptThemeOptions = {}): TuiPalette {
  const env = options.env ?? process.env
  const isTTY = options.output ? isTtyStream(options.output) : process.stdout.isTTY
  const depth =
    options.color !== undefined
      ? resolveColorDepth(options.color)
      : detectColorDepth({ env, isTTY })
  const theme: TuiTheme = resolveTuiTheme({ theme: options.theme, env })
  return createTuiPalette(depth, theme)
}

export async function resolvePromptThemeContext(
  options: ResolvePromptThemeOptions = {},
): Promise<PromptThemeContext> {
  const env = options.env ?? process.env
  const isTTY = options.output ? isTtyStream(options.output) : process.stdout.isTTY
  const depth =
    options.color !== undefined
      ? resolveColorDepth(options.color)
      : detectColorDepth({ env, isTTY })

  let theme: TuiTheme
  if (options.probeOsc11 && options.input && options.output && isTTY) {
    theme = await resolveTuiThemeAsync({
      theme: options.theme,
      env,
      input: options.input,
      output: options.output,
    })
  } else {
    theme = resolveTuiTheme({ theme: options.theme, env })
  }

  return {
    palette: createTuiPalette(depth, theme),
    width: readPromptWidth(options.output),
  }
}

export function clampLine(line: string, width: number): string {
  const safeWidth = Math.max(1, Math.floor(width))
  if (visibleWidth(line) <= safeWidth) {
    return line
  }
  const truncated = truncateToWidth(line, safeWidth, '…')
  return line.includes('\u001b') ? truncated : stripAnsi(truncated)
}

export function joinLeftRight(left: string, right: string, width: number): string {
  const safeWidth = Math.max(1, Math.floor(width))
  const rightVis = visibleWidth(right)
  if (rightVis === 0) {
    return clampLine(left, safeWidth)
  }
  const leftVis = visibleWidth(left)
  if (leftVis + 2 + rightVis <= safeWidth) {
    const gap = safeWidth - leftVis - rightVis
    return `${left}${' '.repeat(gap)}${right}`
  }
  const maxLeft = safeWidth - rightVis - 2
  if (maxLeft >= 8) {
    return `${truncateToWidth(left, maxLeft, '…')}  ${right}`
  }
  return clampLine(left, safeWidth)
}

export interface OnboardingHeaderOptions {
  title: string
  subtitle?: string
  step?: string
  width: number
  palette: TuiPalette
}

/**
 * Renders the branded Supersonic onboarding header:
 * - width >= 56: 2-row compact pixel-jet emblem + SUPERSONIC wordmark + step badge + subtitle
 * - width < 56: crisp single-line wordmark + step badge + subtitle (clamped down to 42 cols)
 */
export function renderOnboardingHeader(options: OnboardingHeaderOptions): string[] {
  const { title, subtitle, step, palette } = options
  const contentWidth = Math.min(Math.max(MIN_PROMPT_WIDTH, options.width), MAX_CARD_WIDTH)
  const stepBadge = step ? palette.teal(step) : ''
  const rule = palette.border('─'.repeat(contentWidth))

  if (options.width >= EMBLEM_MIN_WIDTH) {
    const wordmark = palette.boldItalicOrange('S U P E R S O N I C')
    const titleText = title ? `  ${palette.boldPaper(title)}` : ''
    const jetRows = palette.enabled
      ? renderHalfBlockPixelArt(SUPERSONIC_JET_GRID_COMPACT2, palette.depth, palette.theme)
      : ['  \\__//>', '//===\\/ ']
    const row0Left = `${jetRows[0] ?? ''}  ${wordmark}${titleText}`
    const row1Left = `${jetRows[1] ?? ''}  ${subtitle ? palette.slate(subtitle) : ''}`
    return [
      clampLine(joinLeftRight(row0Left, stepBadge, contentWidth), options.width),
      clampLine(row1Left, options.width),
      clampLine(rule, options.width),
    ]
  }

  const compactWordmark = palette.boldItalicOrange('SUPERSONIC')
  const compactTitle = title ? ` ${palette.border('·')} ${palette.boldPaper(title)}` : ''
  const headerLine = joinLeftRight(`${compactWordmark}${compactTitle}`, stepBadge, contentWidth)
  const lines = [clampLine(headerLine, options.width)]
  if (subtitle) {
    lines.push(clampLine(palette.slate(subtitle), options.width))
  }
  lines.push(clampLine(rule, options.width))
  return lines
}

export type BadgeTone = 'teal' | 'amber' | 'coral' | 'orange' | 'slate'

export interface SelectOption<T> {
  value: T
  label: string
  badge?: string
  badgeTone?: BadgeTone
  meta?: string
  description?: string
  aliases?: readonly string[]
  isAction?: boolean
}

function paintBadge(text: string, tone: BadgeTone | undefined, palette: TuiPalette): string {
  switch (tone) {
    case 'teal':
      return palette.teal(text)
    case 'amber':
      return palette.amber(text)
    case 'coral':
      return palette.coral(text)
    case 'orange':
      return palette.orange(text)
    case 'slate':
    default:
      return palette.slate(text)
  }
}

export function filterSelectItems<T>(
  items: readonly SelectOption<T>[],
  query: string,
): SelectOption<T>[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) {
    return [...items]
  }
  return items.filter((item) => {
    if (item.isAction) {
      return true
    }
    const haystack = [
      item.label,
      item.badge ?? '',
      item.meta ?? '',
      item.description ?? '',
      ...(item.aliases ?? []),
    ]
      .join(' ')
      .toLowerCase()
    return haystack.includes(normalized)
  })
}

export interface RenderSelectPromptState<T> {
  header?: Omit<OnboardingHeaderOptions, 'width' | 'palette'>
  heading?: string
  contextLine?: string
  items: readonly SelectOption<T>[]
  selectedIndex: number
  filterActive: boolean
  filterQuery: string
  showFilterHint: boolean
  errorMessage?: string
  palette: TuiPalette
  width: number
}

export function renderSelectPromptLines<T>(state: RenderSelectPromptState<T>): string[] {
  const { palette, width } = state
  const cardWidth = Math.min(Math.max(MIN_PROMPT_WIDTH, width), MAX_CARD_WIDTH)
  const lines: string[] = []

  if (state.header) {
    lines.push(...renderOnboardingHeader({ ...state.header, width, palette }))
  }
  if (state.heading) {
    lines.push(clampLine(palette.boldPaper(state.heading), width))
  }
  if (state.contextLine) {
    lines.push(clampLine(palette.slate(state.contextLine), width))
  }
  if (state.filterActive || state.filterQuery.length > 0) {
    const cursor = state.filterActive ? palette.teal('▏') : ''
    lines.push(
      clampLine(
        `${palette.teal('/')} ${palette.paper(state.filterQuery)}${cursor} ${palette.slate(`(${String(state.items.length)})`)}`,
        width,
      ),
    )
  }

  lines.push('')

  if (state.items.length === 0) {
    lines.push(clampLine(`  ${palette.slate('No matches. Press Esc to clear filter.')}`, width))
  } else {
    state.items.forEach((item, idx) => {
      const selected = idx === state.selectedIndex
      const pointer = selected ? palette.boldOrange('▸') : item.isAction ? palette.teal('+') : ' '
      const numStr = idx < 9 ? `${String(idx + 1)}.` : '  '
      const numStyled = selected ? palette.boldPaper(numStr) : palette.slate(numStr)
      const labelStyled = item.isAction
        ? selected
          ? palette.boldTeal(item.label)
          : palette.teal(item.label)
        : selected
          ? palette.boldPaper(item.label)
          : palette.paper(item.label)

      const badgePart = item.badge ? ` ${paintBadge(item.badge, item.badgeTone, palette)}` : ''
      const metaPart = item.meta ? palette.slate(item.meta) : ''
      const leftRaw = ` ${pointer} ${numStyled} ${labelStyled}${badgePart}`

      let row: string
      if (metaPart && visibleWidth(leftRaw) + 2 + visibleWidth(metaPart) <= cardWidth) {
        row = joinLeftRight(leftRaw, metaPart, cardWidth)
      } else {
        row = clampLine(leftRaw, cardWidth)
      }

      if (selected) {
        row = palette.paintRowSurface(row, cardWidth)
      }
      lines.push(clampLine(row, width))

      if (item.description && (selected || width >= EMBLEM_MIN_WIDTH)) {
        const descLine = `      ${palette.slate(item.description)}`
        lines.push(clampLine(descLine, width))
      }
    })
  }

  if (state.errorMessage) {
    lines.push('')
    lines.push(clampLine(palette.coral(state.errorMessage), width))
  }

  lines.push('')
  const hints: string[] = []
  if (state.filterActive) {
    hints.push('type to filter', 'Enter select', 'Esc clear')
  } else {
    hints.push('↑/↓ move')
    if (state.showFilterHint) {
      hints.push('/ filter')
    }
    if (state.items.length > 0 && state.items.length <= 9) {
      hints.push(`1-${String(state.items.length)} pick`)
    }
    hints.push('Enter confirm', 'Esc cancel')
  }
  lines.push(clampLine(palette.slate(hints.join(' · ')), width))

  return lines
}

export function renderTextPromptLines(state: {
  header?: Omit<OnboardingHeaderOptions, 'width' | 'palette'>
  label: string
  hint?: string
  value: string
  defaultValue?: string
  placeholder?: string
  masked?: boolean
  errorMessage?: string
  palette: TuiPalette
  width: number
}): string[] {
  const { palette, width } = state
  const lines: string[] = []
  if (state.header) {
    lines.push(...renderOnboardingHeader({ ...state.header, width, palette }))
  }
  const defaultSuffix =
    state.defaultValue && !state.masked ? ` ${palette.slate(`[${state.defaultValue}]`)}` : ''
  lines.push(clampLine(`${palette.boldPaper(state.label)}${defaultSuffix}`, width))
  if (state.hint) {
    lines.push(clampLine(palette.slate(state.hint), width))
  }

  const displayValue =
    state.value.length > 0
      ? state.masked
        ? '•'.repeat(Math.min(state.value.length, 32))
        : state.value
      : state.placeholder
        ? palette.slate(state.placeholder)
        : ''
  const cursor = palette.teal('▏')
  const valuePart =
    state.value.length > 0 ? `${palette.paper(displayValue)}${cursor}` : `${cursor}${displayValue}`
  lines.push(clampLine(`${palette.boldOrange('▸')} ${valuePart}`, width))

  if (state.errorMessage) {
    lines.push(clampLine(palette.coral(state.errorMessage), width))
  }
  lines.push(clampLine(palette.slate('Enter confirm · Esc cancel'), width))
  return lines
}

export function renderConfirmPromptLines(state: {
  message: string
  defaultValue: boolean
  palette: TuiPalette
  width: number
}): string[] {
  const hint = state.defaultValue ? '[Y/n]' : '[y/N]'
  return [
    clampLine(
      `${state.palette.boldOrange('▸')} ${state.palette.boldPaper(state.message)} ${state.palette.teal(hint)}`,
      state.width,
    ),
  ]
}

export interface ActionKeyChoice<T extends string> {
  key: string
  keyLabel: string
  label: string
  value: T
  primary?: boolean
}

export function renderActionBarLines<T extends string>(
  actions: readonly ActionKeyChoice<T>[],
  palette: TuiPalette,
  width: number,
): string[] {
  const parts = actions.map((action) => {
    const keyPill = action.primary
      ? palette.boldOrange(`[${action.keyLabel}]`)
      : palette.teal(`[${action.keyLabel}]`)
    const label = action.primary ? palette.boldPaper(action.label) : palette.paper(action.label)
    return `${keyPill} ${label}`
  })

  // Fit on one line when possible; wrap cleanly to stacked lines on compact widths (e.g. 42 cols)
  const singleLine = parts.join('   ')
  if (visibleWidth(singleLine) <= width) {
    return [singleLine]
  }
  return parts.map((part) => clampLine(`  ${part}`, width))
}
