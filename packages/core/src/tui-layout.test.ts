import { visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import {
  TUI_AGENT_PICKER_DIALOG_MAX_WIDTH,
  TUI_BOARD_SWITCHER_DIALOG_MAX_WIDTH,
  TUI_BOTTOM_FOOTER_SPACER_MIN_HEIGHT,
  TUI_DIALOG_CENTER_MIN_WIDTH,
  TUI_EMPTY_STATE_TOP_INSET_MIN_HEIGHT,
  TUI_HELP_DIALOG_MAX_WIDTH,
  TUI_OUTER_MARGIN_MIN_WIDTH,
  TUI_OUTER_MARGIN_WIDE,
  TUI_PANE_INNER_INSET,
  TUI_PANE_INNER_INSET_MIN_WIDTH,
  TUI_TOP_BODY_SPACER_MIN_HEIGHT,
  applyOuterHorizontalMargin,
  computeFloatingDialogLayout,
  hasEmptyStateTopInset,
  resolveFloatingDialogWidth,
  resolveOuterMarginX,
  resolvePaneInnerInset,
  resolveWorkersLogPaneWidth,
  resolveWorkersSplitColumnWidths,
  shiftRectX,
} from './tui-layout'

describe('tui-layout spatial primitives', () => {
  it('resolves outer margins, pane inner insets, and empty-state top inset thresholds', () => {
    expect(resolveOuterMarginX(42)).toBe(0)
    expect(resolveOuterMarginX(80)).toBe(0)
    expect(resolveOuterMarginX(TUI_OUTER_MARGIN_MIN_WIDTH - 1)).toBe(0)
    expect(resolveOuterMarginX(TUI_OUTER_MARGIN_MIN_WIDTH)).toBe(TUI_OUTER_MARGIN_WIDE)
    expect(resolveOuterMarginX(140)).toBe(1)

    expect(resolvePaneInnerInset(27)).toBe(0)
    expect(resolvePaneInnerInset(TUI_PANE_INNER_INSET_MIN_WIDTH)).toBe(TUI_PANE_INNER_INSET)
    expect(resolvePaneInnerInset(66)).toBe(1)

    expect(hasEmptyStateTopInset(3)).toBe(false)
    expect(hasEmptyStateTopInset(TUI_EMPTY_STATE_TOP_INSET_MIN_HEIGHT)).toBe(true)

    expect(TUI_TOP_BODY_SPACER_MIN_HEIGHT).toBe(22)
    expect(TUI_BOTTOM_FOOTER_SPACER_MIN_HEIGHT).toBe(24)
    expect(TUI_DIALOG_CENTER_MIN_WIDTH).toBe(80)
  })

  it('shifts rectangles horizontally and applies symmetric outer margins within width ceiling', () => {
    const rect = { x: 4, y: 2, width: 10, height: 1 }
    expect(shiftRectX(rect, 0)).toBe(rect)
    expect(shiftRectX(rect, 1)).toEqual({ x: 5, y: 2, width: 10, height: 1 })

    const fullBleed = applyOuterHorizontalMargin(['hello', 'x'.repeat(50)], 20, 0)
    expect(fullBleed[0]).toBe('hello')
    expect(visibleWidth(fullBleed[1]!)).toBeLessThanOrEqual(20)

    const framed = applyOuterHorizontalMargin(['hello', '─'.repeat(98), 'y'.repeat(120)], 100, 1)
    for (const line of framed) {
      expect(visibleWidth(line)).toBe(100)
      expect(line.startsWith(' ')).toBe(true)
      expect(line.endsWith(' ')).toBe(true)
    }
    expect(framed[1]).toBe(` ${'─'.repeat(98)} `)
  })

  it('computes floating dialog geometry across wide, compact, scrolling, and ultra-short viewports', () => {
    // Wide screen (120 cols, innerWidth 118): Board Switcher (3 rows) centered with inner padding
    const wideModal = computeFloatingDialogLayout({
      containerWidth: 118,
      viewportWidth: 120,
      containerHeight: 22,
      maxWidth: TUI_BOARD_SWITCHER_DIALOG_MAX_WIDTH,
      contentRowCount: 3,
      originY: 4,
    })
    expect(wideModal.boxWidth).toBe(82)
    expect(wideModal.leftMargin).toBe(18)
    expect(wideModal.innerPadY).toBe(1)
    expect(wideModal.visibleContentRows).toBe(3)
    expect(wideModal.boxHeight).toBe(7)
    expect(wideModal.topMargin).toBe(7)
    expect(wideModal.bottomMargin).toBe(8)
    expect(wideModal.box).toEqual({ x: 18, y: 11, width: 82, height: 7 })
    expect(wideModal.contentStartY).toBe(13)

    // Compact 80x24 Help (12 rows, containerHeight 16): fits without clipping, 1-row outer breathing, no inner pad
    const compactHelp = computeFloatingDialogLayout({
      containerWidth: 80,
      viewportWidth: 80,
      containerHeight: 16,
      maxWidth: TUI_HELP_DIALOG_MAX_WIDTH,
      contentRowCount: 12,
      originY: 5,
    })
    expect(compactHelp.boxWidth).toBe(80)
    expect(compactHelp.innerPadY).toBe(0)
    expect(compactHelp.visibleContentRows).toBe(12)
    expect(compactHelp.topMargin).toBe(1)
    expect(compactHelp.bottomMargin).toBe(1)
    expect(compactHelp.boxHeight).toBe(14)

    // Tight fit (spare = 1): fits without scrolling, falls back topMargin to 0
    const tightModal = computeFloatingDialogLayout({
      containerWidth: 80,
      viewportWidth: 80,
      containerHeight: 8,
      maxWidth: TUI_AGENT_PICKER_DIALOG_MAX_WIDTH,
      contentRowCount: 5,
      originY: 3,
    })
    expect(tightModal.innerPadY).toBe(0)
    expect(tightModal.visibleContentRows).toBe(5)
    expect(tightModal.topMargin).toBe(0)
    expect(tightModal.bottomMargin).toBe(1)
    expect(tightModal.boxHeight).toBe(7)

    // Scrolling modal on narrow phone (42x24, containerHeight 17, 25 rows): keeps 1-row top & bottom breathing
    const narrowScrolling = computeFloatingDialogLayout({
      containerWidth: 42,
      viewportWidth: 42,
      containerHeight: 17,
      maxWidth: TUI_HELP_DIALOG_MAX_WIDTH,
      contentRowCount: 25,
      originY: 4,
    })
    expect(narrowScrolling.boxWidth).toBe(42)
    expect(narrowScrolling.leftMargin).toBe(0)
    expect(narrowScrolling.innerPadY).toBe(0)
    expect(narrowScrolling.topMargin).toBe(1)
    expect(narrowScrolling.bottomMargin).toBe(1)
    expect(narrowScrolling.boxHeight).toBe(15)
    expect(narrowScrolling.visibleContentRows).toBe(13)

    // Ultra-short viewport (containerHeight 5, 12 rows): collapses margins to 0
    const ultraShort = computeFloatingDialogLayout({
      containerWidth: 80,
      viewportWidth: 80,
      containerHeight: 5,
      maxWidth: TUI_HELP_DIALOG_MAX_WIDTH,
      contentRowCount: 12,
      originY: 2,
    })
    expect(ultraShort.topMargin).toBe(0)
    expect(ultraShort.bottomMargin).toBe(0)
    expect(ultraShort.boxHeight).toBe(5)
    expect(ultraShort.visibleContentRows).toBe(3)

    // Degenerate height 1
    const heightOne = computeFloatingDialogLayout({
      containerWidth: 40,
      containerHeight: 1,
      maxWidth: 80,
      contentRowCount: 3,
      originY: 0,
    })
    expect(heightOne.boxHeight).toBe(1)
    expect(heightOne.visibleContentRows).toBe(0)

    // Narrow viewport uses full containerWidth even if maxWidth is smaller
    const narrowWidth = resolveFloatingDialogWidth(70, 60, 70)
    expect(narrowWidth.boxWidth).toBe(70)
    expect(narrowWidth.leftMargin).toBe(0)
  })

  it('resolves workers log pane width using resolveOuterMarginX across stacked and wide viewports', () => {
    expect(resolveWorkersLogPaneWidth(80)).toBe(80)
    expect(resolveWorkersLogPaneWidth(99)).toBe(99)
    // At 100 cols outerMarginX is 1 (innerWidth = 98), stacked layout (< 110)
    expect(resolveWorkersLogPaneWidth(100)).toBe(98)
    expect(resolveWorkersLogPaneWidth(109)).toBe(107)
    // At >= 110 cols outerMarginX is 1 (innerWidth = width - 2), side-by-side split
    expect(resolveWorkersSplitColumnWidths(118, 120)).toEqual({
      leftWidth: 64,
      rightInnerWidth: 51,
    })
    expect(resolveWorkersLogPaneWidth(120)).toBe(51)
    expect(resolveWorkersLogPaneWidth(140)).toBe(60)
  })
})
