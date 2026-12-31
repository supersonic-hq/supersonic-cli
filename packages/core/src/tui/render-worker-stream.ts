import {
  replaceControlCharacters,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import { renderMarkdownLines } from '../tui-components'
import { hasEmptyStateTopInset } from '../tui-layout'
import {
  COMPACT_TOOL_PREVIEW_LINES,
  VERBOSE_TOOL_PREVIEW_LINES,
  extractToolOutputLines,
  summarizeToolOutput,
} from '../worker-stream-summary'
import { padRightVisible, stripAnsi, truncateText, visibleLength, wrapText } from './text'
import type { AnsiPalette, CockpitWorkerLogView } from './types'
import {
  buildWorkerStreamBlocks,
  deriveWorkerTelemetry,
  formatWorkerUsageSummary,
  type WorkerStreamBlock,
} from './worker-stream'

const STREAM_PROSE_MAX_MEASURE = 76

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function formatVerboseArgsLines(toolArgs: unknown, maxWidth: number): string[] {
  if (toolArgs === undefined || toolArgs === null || maxWidth <= 0) {
    return []
  }
  if (typeof toolArgs === 'string') {
    const cleaned = toolArgs.replace(/\s+/g, ' ').trim()
    if (cleaned.length === 0) {
      return []
    }
    return [clampToWidth(`args: ${cleaned}`, maxWidth)]
  }
  if (Array.isArray(toolArgs)) {
    return [
      clampToWidth(
        `args: [${String(toolArgs.length)} ${toolArgs.length === 1 ? 'item' : 'items'}]`,
        maxWidth,
      ),
    ]
  }
  if (!isPlainRecord(toolArgs)) {
    return []
  }
  const parts: string[] = []
  for (const [key, val] of Object.entries(toolArgs)) {
    if (parts.length >= 4) {
      parts.push('…')
      break
    }
    if (typeof val === 'string') {
      const compact = val.replace(/\s+/g, ' ').trim()
      parts.push(`${key}=${clampToWidth(compact, 40)}`)
    } else if (typeof val === 'number' || typeof val === 'boolean') {
      parts.push(`${key}=${String(val)}`)
    } else if (Array.isArray(val)) {
      parts.push(`${key}=[${String(val.length)}]`)
    } else if (isPlainRecord(val)) {
      parts.push(`${key}={…}`)
    }
  }
  if (parts.length === 0) {
    return []
  }
  return [clampToWidth(`args: ${parts.join(', ')}`, maxWidth)]
}

function clampToWidth(line: string, width: number): string {
  if (visibleWidth(line) <= width) {
    return line
  }
  const truncated = truncateToWidth(line, width, '…', false)
  return line.includes('\u001b') ? truncated : stripAnsi(truncated)
}

function alignHeaderLeftRight(left: string, right: string, width: number): string {
  const safeWidth = Math.max(1, width)
  const rightW = visibleWidth(right)
  if (rightW === 0) {
    return padRightVisible(clampToWidth(left, safeWidth), safeWidth)
  }
  if (rightW >= safeWidth) {
    return padRightVisible(clampToWidth(right, safeWidth), safeWidth)
  }
  const maxLeft = Math.max(0, safeWidth - rightW - 1)
  const fittedLeft = maxLeft > 0 ? clampToWidth(left, maxLeft) : ''
  const leftW = visibleWidth(fittedLeft)
  const gap = Math.max(1, safeWidth - leftW - rightW)
  return `${fittedLeft}${' '.repeat(gap)}${right}`
}

const CARD_RAIL_WIDTH = 2

interface FramedCardGeometry {
  readonly safeWidth: number
  readonly framed: boolean
  readonly outerPad: string
  readonly cardWidth: number
  readonly rightPad: number
  readonly innerWidth: number
}

function resolveFramedCardGeometry(width: number): FramedCardGeometry {
  const safeWidth = Math.max(1, Math.floor(width))
  const framed = safeWidth >= 10
  const outerPad = safeWidth >= 20 ? ' ' : ''
  const cardWidth = framed ? Math.max(4, safeWidth - outerPad.length * 2) : safeWidth
  const rightPad = framed ? 1 : 0
  const innerWidth = framed ? Math.max(1, cardWidth - CARD_RAIL_WIDTH - rightPad) : safeWidth
  return { safeWidth, framed, outerPad, cardWidth, rightPad, innerWidth }
}

function renderFramedCard(params: {
  readonly palette: AnsiPalette
  readonly width: number
  readonly tone: 'running' | 'done' | 'error'
  readonly contentLines: readonly string[]
}): string[] {
  const { palette, width, tone, contentLines } = params
  const { safeWidth, framed, outerPad, cardWidth, rightPad, innerWidth } =
    resolveFramedCardGeometry(width)
  const railStyled = !framed
    ? ''
    : !palette.enabled
      ? '| '
      : tone === 'running'
        ? `${palette.boldTeal('▎')} `
        : tone === 'error'
          ? `${palette.boldCoral('▎')} `
          : `${palette.border('│')} `

  const paintCardRow = (inner: string): string => {
    const fittedInner = padRightVisible(clampToWidth(inner, innerWidth), innerWidth)
    const composed = `${railStyled}${fittedInner}${' '.repeat(rightPad)}`
    if (!palette.enabled) {
      return padRightVisible(`${outerPad}${composed}`, safeWidth)
    }
    const paintedCard =
      tone === 'error'
        ? palette.paintAmberSurface(composed, cardWidth)
        : palette.paintRowSurface(composed, cardWidth)
    return padRightVisible(`${outerPad}${paintedCard}`, safeWidth)
  }

  return [...contentLines.map(paintCardRow), ' '.repeat(safeWidth)]
}

function renderToolCard(
  card: Extract<WorkerStreamBlock, { readonly kind: 'tool_card' }>,
  width: number,
  palette: AnsiPalette,
  verbose: boolean,
): string[] {
  const { safeWidth, innerWidth } = resolveFramedCardGeometry(width)
  const proseWidth = Math.min(STREAM_PROSE_MAX_MEASURE, Math.max(1, innerWidth - 2))
  const isError = card.status === 'error'
  const isRunning = card.status === 'running'

  const glyph = !palette.enabled
    ? isRunning
      ? '*'
      : isError
        ? 'x'
        : '+'
    : isRunning
      ? palette.boldTeal('▸')
      : isError
        ? palette.boldCoral('✕')
        : palette.teal('✓')

  const nameStyled = palette.boldPaper(card.toolName)
  const targetStyled = card.target ? ` ${palette.slate(card.target)}` : ''
  const headerLeft = `${glyph} ${nameStyled}${targetStyled}`

  const rightText = isRunning
    ? 'running…'
    : isError
      ? (card.resultSummary ?? 'ERROR')
      : (card.resultSummary ?? 'done')
  const rightBadge = !palette.enabled
    ? `[${rightText}]`
    : isRunning
      ? palette.teal(rightText)
      : isError
        ? palette.boldCoral(rightText)
        : palette.slate(rightText)

  const contentLines: string[] = [alignHeaderLeftRight(headerLeft, rightBadge, innerWidth)]
  const bodyIndent = innerWidth >= 12 ? '  ' : ''
  const previewWidth = Math.max(1, innerWidth - bodyIndent.length)

  if (isError) {
    const errorMsg = card.errorText ?? 'Tool execution failed'
    for (const wrapped of wrapTextWithAnsi(
      palette.enabled ? palette.coral(errorMsg) : errorMsg,
      proseWidth,
    )) {
      contentLines.push(`${bodyIndent}${wrapped}`)
    }
    if (verbose && card.toolOutput !== undefined && card.toolOutput.trim().length > 0) {
      const { lines: extraLines, truncatedCount } = extractToolOutputLines(
        card.toolOutput,
        VERBOSE_TOOL_PREVIEW_LINES,
        { allowJsonBlob: true, maxLineChars: Math.max(20, previewWidth) },
      )
      for (const line of extraLines) {
        if (line.trim() !== errorMsg.trim()) {
          contentLines.push(`${bodyIndent}${palette.slate(clampToWidth(line, previewWidth))}`)
        }
      }
      if (truncatedCount > 0) {
        contentLines.push(
          `${bodyIndent}${palette.slate(`… +${String(truncatedCount)} more lines`)}`,
        )
      }
    }
  } else {
    if (verbose && card.toolArgs !== undefined) {
      for (const argLine of formatVerboseArgsLines(card.toolArgs, previewWidth)) {
        contentLines.push(`${bodyIndent}${palette.slate(argLine)}`)
      }
    }

    if (card.toolOutput !== undefined && card.toolOutput.trim().length > 0) {
      const maxLines = verbose ? VERBOSE_TOOL_PREVIEW_LINES : COMPACT_TOOL_PREVIEW_LINES
      const isJsonBlob =
        card.toolOutputIsJson === true ||
        (card.toolOutputIsJson === undefined &&
          summarizeToolOutput(card.toolOutput, false).isJsonBlob)
      if (!verbose && isJsonBlob) {
        const stats = card.resultSummary ?? summarizeToolOutput(card.toolOutput, false).statsLabel
        contentLines.push(
          `${bodyIndent}${palette.slate(clampToWidth(`JSON output (${stats}) · [v] expand`, previewWidth))}`,
        )
      } else {
        const extracted = extractToolOutputLines(card.toolOutput, maxLines, {
          allowJsonBlob: verbose,
          maxLineChars: Math.max(20, previewWidth),
        })
        for (const line of extracted.lines) {
          contentLines.push(`${bodyIndent}${palette.slate(clampToWidth(line, previewWidth))}`)
        }
        if (extracted.truncatedCount > 0) {
          const hint = verbose
            ? `… +${String(extracted.truncatedCount)} more lines`
            : `… +${String(extracted.truncatedCount)} lines · [v] expand`
          contentLines.push(`${bodyIndent}${palette.slate(clampToWidth(hint, previewWidth))}`)
        }
      }
    }
  }

  return renderFramedCard({
    palette,
    width: safeWidth,
    tone: card.status,
    contentLines,
  })
}

function renderErrorCard(
  card: Extract<WorkerStreamBlock, { readonly kind: 'error_card' }>,
  width: number,
  palette: AnsiPalette,
): string[] {
  const { safeWidth, innerWidth } = resolveFramedCardGeometry(width)
  const proseWidth = Math.min(STREAM_PROSE_MAX_MEASURE, innerWidth)
  const header = palette.enabled
    ? `${palette.boldCoral('✕')} ${palette.boldCoral('ERROR')}`
    : '[ERROR]'

  const contentLines: string[] = [
    header,
    ...wrapTextWithAnsi(palette.enabled ? palette.paper(card.message) : card.message, proseWidth),
  ]

  return renderFramedCard({
    palette,
    width: safeWidth,
    tone: 'error',
    contentLines,
  })
}

function sanitizeRawLine(line: string): string {
  return replaceControlCharacters(stripAnsi(line)).trimEnd()
}

function renderRawBlockLines(
  rawLines: readonly string[],
  width: number,
  palette: AnsiPalette,
  muted: boolean,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width))
  const pad = safeWidth >= 12 ? ' ' : ''
  const innerWidth = Math.max(1, safeWidth - pad.length * 2)
  const out: string[] = []
  for (const rawLine of rawLines) {
    const clean = sanitizeRawLine(rawLine)
    if (clean.length === 0) {
      out.push(' '.repeat(safeWidth))
      continue
    }
    const styled = muted ? palette.slate(clean) : palette.paper(clean)
    for (const wrapped of wrapTextWithAnsi(styled, innerWidth)) {
      out.push(padRightVisible(`${pad}${clampToWidth(wrapped, innerWidth)}`, safeWidth))
    }
  }
  return out
}

interface StreamRenderCacheEntry {
  readonly eventsRef: readonly unknown[] | undefined
  readonly linesRef: readonly string[]
  readonly rawMode: boolean
  readonly verboseTools: boolean
  readonly width: number
  readonly depth: AnsiPalette['depth']
  readonly theme: AnsiPalette['theme']
  readonly hyperlink: boolean
  readonly lines: readonly string[]
}

const STREAM_RENDER_CACHE_LIMIT = 16
const streamRenderCache: StreamRenderCacheEntry[] = []

function lookupStreamRenderCache(
  key: Omit<StreamRenderCacheEntry, 'lines'>,
): readonly string[] | undefined {
  for (let i = streamRenderCache.length - 1; i >= 0; i -= 1) {
    const entry = streamRenderCache[i]
    if (
      entry &&
      entry.eventsRef === key.eventsRef &&
      entry.linesRef === key.linesRef &&
      entry.rawMode === key.rawMode &&
      entry.verboseTools === key.verboseTools &&
      entry.width === key.width &&
      entry.depth === key.depth &&
      entry.theme === key.theme &&
      entry.hyperlink === key.hyperlink
    ) {
      return entry.lines
    }
  }
  return undefined
}

function storeStreamRenderCache(entry: StreamRenderCacheEntry): void {
  if (streamRenderCache.length >= STREAM_RENDER_CACHE_LIMIT) {
    streamRenderCache.shift()
  }
  streamRenderCache.push(entry)
}

export function resetWorkerStreamRenderCache(): void {
  streamRenderCache.length = 0
}

/**
 * Renders the full line buffer for a `CockpitWorkerLogView` (either structured
 * Markdown + tool cards or raw-log fallback/toggle), guaranteed `<= width` cols.
 */
export function renderWorkerStreamLines(params: {
  readonly view: CockpitWorkerLogView
  readonly width: number
  readonly palette: AnsiPalette
  readonly hyperlink?: boolean
}): readonly string[] {
  const { view, palette } = params
  const safeWidth = Math.max(1, Math.floor(params.width))
  const hyperlink = params.hyperlink ?? false
  const rawMode = view.rawMode === true
  const verboseTools = view.verboseTools === true

  const cacheKey = {
    eventsRef: view.events,
    linesRef: view.lines,
    rawMode,
    verboseTools,
    width: safeWidth,
    depth: palette.depth,
    theme: palette.theme,
    hyperlink,
  }
  const cached = lookupStreamRenderCache(cacheKey)
  if (cached !== undefined) {
    return cached
  }

  let result: string[]

  // Raw-log mode OR legacy plain-lines fallback when no structured events are attached
  if (rawMode || !view.events || view.events.length === 0) {
    result = renderRawBlockLines(view.lines, safeWidth, palette, false)
  } else {
    const blocks = buildWorkerStreamBlocks(view.events)
    if (blocks.length === 0) {
      result = renderRawBlockLines(view.lines, safeWidth, palette, false)
    } else {
      result = []
      const indent = safeWidth >= 32 ? '  ' : safeWidth >= 14 ? ' ' : ''
      const innerWidth = Math.max(1, safeWidth - indent.length * 2)
      const proseWidth = Math.min(STREAM_PROSE_MAX_MEASURE, innerWidth)

      for (const block of blocks) {
        switch (block.kind) {
          case 'assistant_markdown': {
            const renderedMd = renderMarkdownLines(
              block.markdown,
              proseWidth,
              palette.depth,
              hyperlink,
              palette.theme,
            )
            for (const mdLine of renderedMd) {
              result.push(
                padRightVisible(`${indent}${clampToWidth(mdLine, innerWidth)}`, safeWidth),
              )
            }
            if (renderedMd.length > 0) {
              result.push(' '.repeat(safeWidth))
            }
            break
          }

          case 'tool_card': {
            result.push(...renderToolCard(block, safeWidth, palette, verboseTools))
            break
          }

          case 'error_card': {
            result.push(...renderErrorCard(block, safeWidth, palette))
            break
          }

          case 'raw_lines': {
            const hasStructuredSiblings = blocks.some((b) => b.kind !== 'raw_lines')
            result.push(
              ...renderRawBlockLines(block.lines, safeWidth, palette, hasStructuredSiblings),
            )
            result.push(' '.repeat(safeWidth))
            break
          }
        }
      }

      // Trim trailing blank spacer line so bottom auto-follow rests cleanly on the last content row
      while (result.length > 0 && stripAnsi(result[result.length - 1] ?? '').trim().length === 0) {
        result.pop()
      }
    }
  }

  storeStreamRenderCache({ ...cacheKey, lines: result })
  return result
}

export interface RenderedWorkerStreamPane {
  readonly title: string
  readonly meta: string
  readonly lines: string[]
  readonly maxScrollOffset: number
  readonly totalLines: number
}

export function renderWorkerStreamPane(params: {
  readonly view: CockpitWorkerLogView
  readonly width: number
  readonly height: number
  readonly palette: AnsiPalette
  readonly hyperlink?: boolean
}): RenderedWorkerStreamPane {
  const { view, palette } = params
  const safeWidth = Math.max(1, Math.floor(params.width))
  const safeHeight = Math.max(0, Math.floor(params.height))
  const lines: string[] = []

  if (safeHeight <= 0) {
    return {
      title: `Worker Output · ${view.taskKey}`,
      meta: '',
      lines,
      maxScrollOffset: 0,
      totalLines: 0,
    }
  }

  const allRendered = renderWorkerStreamLines({
    view,
    width: safeWidth,
    palette,
    ...(params.hyperlink !== undefined ? { hyperlink: params.hyperlink } : {}),
  })
  const total = allRendered.length
  const maxScroll = Math.max(0, total - safeHeight)
  const scroll = Math.max(0, Math.min(maxScroll, view.scroll))
  const end = Math.max(0, total - scroll)
  const start = Math.max(0, end - safeHeight)
  const visible = allRendered.slice(start, end)

  const topInset = hasEmptyStateTopInset(safeHeight)
  const msgMaxLines = Math.max(1, safeHeight - (topInset ? 1 : 0))

  if (view.error) {
    if (topInset) {
      lines.push(' '.repeat(safeWidth))
    }
    const wrapped = wrapText(
      `Output unavailable: ${view.error}`,
      Math.max(1, safeWidth - 2),
      msgMaxLines,
    )
    for (const wLine of wrapped) {
      lines.push(padRightVisible(`  ${palette.coral(wLine)}`, safeWidth))
    }
  } else if (view.loading && visible.length === 0) {
    if (topInset) {
      lines.push(' '.repeat(safeWidth))
    }
    lines.push(
      padRightVisible(
        `  ${palette.slate(truncateText('Loading live worker output… (Esc back)', safeWidth - 2))}`,
        safeWidth,
      ),
    )
  } else if (visible.length === 0) {
    if (topInset) {
      lines.push(' '.repeat(safeWidth))
    }
    const emptyHint =
      view.live === false
        ? 'No output captured for this run. (Esc back)'
        : 'Waiting for worker output… (Esc back)'
    const wrapped = wrapText(emptyHint, Math.max(1, safeWidth - 2), msgMaxLines)
    for (const wLine of wrapped) {
      lines.push(padRightVisible(`  ${palette.slate(wLine)}`, safeWidth))
    }
  } else {
    for (const row of visible) {
      lines.push(padRightVisible(clampToWidth(row, safeWidth), safeWidth))
    }
  }

  while (lines.length < safeHeight) {
    lines.push(' '.repeat(safeWidth))
  }

  const host = view.host ?? 'headless'
  const rawTarget = view.target ?? view.logPath
  const marker = '.supersonic/runs/'
  const markerIdx = rawTarget.indexOf(marker)
  const displayTarget =
    host === 'headless' && markerIdx >= 0 ? rawTarget.slice(markerIdx) : rawTarget
  const liveBadge = view.live === false ? 'EXITED' : 'LIVE'
  const modeTag = view.rawMode === true ? 'RAW' : view.verboseTools === true ? 'VERBOSE' : null
  const telemetry =
    view.telemetry ??
    (view.events && view.events.length > 0 ? deriveWorkerTelemetry(view.events) : undefined)
  const usageLabel = formatWorkerUsageSummary(telemetry, {
    compact: safeWidth < 74,
    colorEnabled: palette.enabled,
  })

  const isFollowing = maxScroll === 0 || ((view.followBottom ?? scroll === 0) && scroll === 0)
  const metaParts: string[] = []
  if (modeTag) {
    metaParts.push(modeTag)
  }
  if (usageLabel && safeWidth >= 52) {
    metaParts.push(usageLabel)
  }
  if (!isFollowing) {
    metaParts.push(safeWidth >= 62 ? 'paused · ↓ bottom (G)' : 'paused · G ↓')
  } else if (safeWidth >= 50) {
    metaParts.push('Esc back')
  } else {
    metaParts.push('Esc')
  }
  const meta = metaParts.join(' · ')

  const agentPart = view.agent ? ` · ${view.agent}` : ''
  const fullTitle = `Worker Output · ${view.taskKey} (${host}:${displayTarget}) · ${liveBadge}`
  const agentTitle = `Worker Output · ${view.taskKey}${agentPart} · ${liveBadge}`
  const compactTitle = `Worker Output · ${view.taskKey} · ${liveBadge}`
  const title =
    visibleLength(fullTitle) + visibleLength(meta) + 8 <= safeWidth
      ? fullTitle
      : visibleLength(agentTitle) + visibleLength(meta) + 8 <= safeWidth
        ? agentTitle
        : compactTitle

  return {
    title,
    meta,
    lines,
    maxScrollOffset: maxScroll,
    totalLines: total,
  }
}
