import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'

/**
 * Shared spatial constants & layout framing primitives for the interactive Supersonic TUI.
 *
 * Non-interactive snapshot renderers (`renderSnapshotCockpit`, `renderDocsSnapshot`,
 * `renderCalendarSnapshot`) intentionally remain compact and do not apply interactive
 * outer margins or floating dialog framing.
 */

/** Outer horizontal margin applied around the interactive cockpit frame on wide terminals. */
export const TUI_OUTER_MARGIN_MIN_WIDTH = 100
export const TUI_OUTER_MARGIN_WIDE = 1

/** Minimum viewport width for side-by-side 4 Workers split (left fleet list + right activity/stream pane). */
export const TUI_WORKERS_WIDE_MIN_WIDTH = 110

/** Global vertical chrome-to-body & body-to-footer clearance collapse thresholds. */
export const TUI_TOP_BODY_SPACER_MIN_HEIGHT = 22
export const TUI_HUMAN_GATE_TOP_SPACER_MIN_HEIGHT = 26
export const TUI_BOTTOM_FOOTER_SPACER_MIN_HEIGHT = 24

/** Consistent horizontal inner inset for inspector/reader panes away from dividers and edges. */
export const TUI_PANE_INNER_INSET_MIN_WIDTH = 28
export const TUI_PANE_INNER_INSET = 1

/** Standardized 1-row top blank inset for empty, loading, and error states inside interactive panes. */
export const TUI_EMPTY_STATE_TOP_INSET_MIN_HEIGHT = 4

/** Internal section break & stacked pane split spacer height thresholds. */
export const TUI_STACKED_SPLIT_SPACER_MIN_BODY_HEIGHT = 9
export const TUI_DOCS_SEARCH_SPACER_MIN_BUDGET = 3
export const TUI_DOCS_READER_META_SPACER_MIN_HEIGHT = 10
export const TUI_CALENDAR_WIDE_INSPECTOR_SPACER_MIN_HEIGHT = 13
export const TUI_RUNNER_SETUP_ENABLED_SPACER_MIN_HEIGHT = 9

/** Unified floating dialog geometry constants for Help, Board Switcher, and Agent Picker. */
export const TUI_DIALOG_CENTER_MIN_WIDTH = 80
export const TUI_HELP_DIALOG_MAX_WIDTH = 86
export const TUI_BOARD_SWITCHER_DIALOG_MAX_WIDTH = 82
export const TUI_AGENT_PICKER_DIALOG_MAX_WIDTH = 82
export const TUI_HELP_TWO_COL_MIN_INNER_WIDTH = 72

export interface LayoutRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/**
 * Returns the outer horizontal margin (in columns per side) for an interactive terminal width.
 * Wide terminals (`>= 100` cols) receive a 1-column frame margin; narrow/split terminals remain full-bleed.
 */
export function resolveOuterMarginX(width: number): number {
  return width >= TUI_OUTER_MARGIN_MIN_WIDTH ? TUI_OUTER_MARGIN_WIDE : 0
}

/**
 * Resolves the side-by-side column widths for the wide `4 Workers` split layout.
 */
export function resolveWorkersSplitColumnWidths(
  innerWidth: number,
  layoutWidth: number,
): { readonly leftWidth: number; readonly rightInnerWidth: number } {
  const leftWidth = Math.min(innerWidth - 28, Math.floor(layoutWidth * 0.54))
  const rightInnerWidth = innerWidth - leftWidth - 3
  return { leftWidth, rightInnerWidth }
}

/**
 * Resolves the visible width (in columns) of the `4 Workers` log/stream pane for an
 * interactive terminal viewport width, matching `renderInteractiveCockpitFrame` and
 * `renderWorkersViewWithLayout`.
 */
export function resolveWorkersLogPaneWidth(viewportWidth: number): number {
  const safeWidth = Math.max(30, Math.floor(viewportWidth))
  const outerMarginX = resolveOuterMarginX(safeWidth)
  const innerWidth = Math.max(28, safeWidth - outerMarginX * 2)
  if (safeWidth >= TUI_WORKERS_WIDE_MIN_WIDTH) {
    return Math.max(12, resolveWorkersSplitColumnWidths(innerWidth, safeWidth).rightInnerWidth)
  }
  return innerWidth
}

/**
 * Returns the consistent inner horizontal inset (columns per side) for inspector/reader panes.
 */
export function resolvePaneInnerInset(paneWidth: number): number {
  return paneWidth >= TUI_PANE_INNER_INSET_MIN_WIDTH ? TUI_PANE_INNER_INSET : 0
}

/**
 * Returns whether an interactive pane has enough vertical space for a 1-row top blank inset
 * above empty, loading, or error messages.
 */
export function hasEmptyStateTopInset(paneHeight: number): boolean {
  return paneHeight >= TUI_EMPTY_STATE_TOP_INSET_MIN_HEIGHT
}

/**
 * Shifts a rectangle's horizontal origin by `dx` columns (used when applying outer frame margins).
 */
export function shiftRectX<T extends LayoutRect>(rect: T, dx: number): T {
  if (dx === 0) {
    return rect
  }
  return { ...rect, x: rect.x + dx }
}

/**
 * Applies symmetric outer horizontal margins to rendered interactive frame lines,
 * guaranteeing every output line stays strictly `<= width` visible columns.
 */
export function applyOuterHorizontalMargin(
  lines: readonly string[],
  width: number,
  marginX: number,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width))
  if (marginX <= 0) {
    return lines.map((line) =>
      visibleWidth(line) > safeWidth ? truncateToWidth(line, safeWidth, '…') : line,
    )
  }

  const innerWidth = Math.max(1, safeWidth - marginX * 2)
  const pad = ' '.repeat(marginX)
  return lines.map((line) => {
    const clamped = visibleWidth(line) > innerWidth ? truncateToWidth(line, innerWidth, '…') : line
    const vis = visibleWidth(clamped)
    const fitted = vis < innerWidth ? `${clamped}${' '.repeat(innerWidth - vis)}` : clamped
    return `${pad}${fitted}${pad}`
  })
}

export interface ComputeFloatingDialogLayoutOptions {
  readonly containerWidth: number
  readonly viewportWidth?: number
  readonly containerHeight: number
  readonly maxWidth: number
  readonly contentRowCount: number
  readonly originY: number
}

export interface FloatingDialogLayout {
  readonly boxWidth: number
  readonly innerWidth: number
  readonly leftMargin: number
  readonly rightMargin: number
  readonly topMargin: number
  readonly bottomMargin: number
  readonly innerPadY: number
  readonly visibleContentRows: number
  readonly boxHeight: number
  readonly contentStartY: number
  readonly box: LayoutRect
}

/**
 * Resolves the box width for a floating overlay dialog (`Help`, `Board Switcher`, `Agent Picker`):
 * capped & horizontally centered inside `containerWidth` when `viewportWidth >= 80`, full-width below.
 */
export function resolveFloatingDialogWidth(
  containerWidth: number,
  maxWidth: number,
  viewportWidth: number = containerWidth,
): { boxWidth: number; innerWidth: number; leftMargin: number; rightMargin: number } {
  const safeContainerW = Math.max(1, Math.floor(containerWidth))
  const safeViewportW = Math.max(1, Math.floor(viewportWidth))
  const boxWidth =
    safeViewportW >= TUI_DIALOG_CENTER_MIN_WIDTH
      ? Math.min(safeContainerW, Math.max(1, Math.floor(maxWidth)))
      : safeContainerW
  const leftMargin = Math.max(0, Math.floor((safeContainerW - boxWidth) / 2))
  const rightMargin = Math.max(0, safeContainerW - leftMargin - boxWidth)
  const innerWidth = Math.max(1, boxWidth - 2)
  return { boxWidth, innerWidth, leftMargin, rightMargin }
}

/**
 * Computes unified floating dialog framing geometry:
 * - Horizontally centered up to `maxWidth` on wide/standard viewports (`viewportWidth >= 80`).
 * - Vertically centered with `>= 1` blank row above and below when space allows.
 * - Adds 1-row top/bottom inner padding (`innerPadY = 1`) whenever all content fits without
 *   forcing extra clipping or scroll truncation.
 * - Gracefully collapses outer/inner padding on short viewports so content stays usable.
 */
export function computeFloatingDialogLayout(
  options: ComputeFloatingDialogLayoutOptions,
): FloatingDialogLayout {
  const { containerWidth, containerHeight, maxWidth, contentRowCount, originY } = options
  const viewportWidth = options.viewportWidth ?? containerWidth
  const safeContainerH = Math.max(1, Math.floor(containerHeight))
  const desiredRows = Math.max(1, Math.floor(contentRowCount))

  const { boxWidth, innerWidth, leftMargin, rightMargin } = resolveFloatingDialogWidth(
    containerWidth,
    maxWidth,
    viewportWidth,
  )

  let topMargin = 0
  let bottomMargin = 0
  let innerPadY = 0
  let visibleContentRows = 0
  let boxHeight = safeContainerH

  if (safeContainerH === 1) {
    boxHeight = 1
    visibleContentRows = 0
  } else if (safeContainerH >= desiredRows + 6) {
    innerPadY = 1
    visibleContentRows = desiredRows
    boxHeight = desiredRows + 4
    const spare = safeContainerH - boxHeight
    topMargin = Math.floor(spare / 2)
    bottomMargin = spare - topMargin
  } else if (safeContainerH >= desiredRows + 4) {
    innerPadY = 0
    visibleContentRows = desiredRows
    boxHeight = desiredRows + 2
    const spare = safeContainerH - boxHeight
    topMargin = Math.floor(spare / 2)
    bottomMargin = spare - topMargin
  } else if (safeContainerH >= desiredRows + 2) {
    innerPadY = 0
    visibleContentRows = desiredRows
    boxHeight = desiredRows + 2
    topMargin = 0
    bottomMargin = safeContainerH - boxHeight
  } else if (safeContainerH >= 6) {
    innerPadY = 0
    topMargin = 1
    bottomMargin = 1
    boxHeight = safeContainerH - 2
    visibleContentRows = Math.max(1, boxHeight - 2)
  } else {
    innerPadY = 0
    topMargin = 0
    bottomMargin = 0
    boxHeight = safeContainerH
    visibleContentRows = Math.max(0, boxHeight - 2)
  }

  const box: LayoutRect = {
    x: leftMargin,
    y: originY + topMargin,
    width: boxWidth,
    height: boxHeight,
  }
  const contentStartY = box.y + 1 + innerPadY

  return {
    boxWidth,
    innerWidth,
    leftMargin,
    rightMargin,
    topMargin,
    bottomMargin,
    innerPadY,
    visibleContentRows,
    boxHeight,
    contentStartY,
    box,
  }
}
