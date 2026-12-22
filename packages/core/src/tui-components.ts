import { appendFileSync } from 'node:fs'
import type { Readable, Writable } from 'node:stream'
import {
  Key,
  Markdown,
  ProcessTerminal,
  ScrollView,
  StdinBuffer,
  TuiAltScreen,
  decodePrintableKey,
  getCapabilities,
  isKeyRelease,
  matchesKey,
  setCapabilities,
  truncateToWidth,
  visibleWidth,
  type Component,
  type DefaultTextStyle,
  type Focusable,
  type Input,
  type MarkdownTheme,
  type ProgramStatus,
  type Terminal,
  type TuiAltScreenOptions,
  type TuiMouseButton,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  type TuiMouseEventType,
  type WheelScrollLines,
} from '@earendil-works/pi-tui'

export {
  Key,
  ProcessTerminal,
  StdinBuffer,
  TuiAltScreen,
  decodePrintableKey,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Terminal,
  type TuiAltScreenOptions,
  type TuiMouseButton,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  type TuiMouseEventType,
  type WheelScrollLines,
}
import type { CockpitLayoutHitMap, CockpitRenderedFrame } from './tui'
import { createTuiPalette, type ColorDepth, type TuiTheme } from './tui-theme'

const identityText = (text: string): string => text

/**
 * Builds a `@earendil-works/pi-tui` `MarkdownTheme` aligned with Supersonic's
 * dark and light palettes (`apps/web/DESIGN.md`) and `NO_COLOR` fallback.
 */
export function createSupersonicMarkdownTheme(
  depth: ColorDepth,
  theme: TuiTheme = 'dark',
): MarkdownTheme {
  const s = createTuiPalette(depth, theme)
  if (!s.enabled) {
    return {
      heading: identityText,
      link: identityText,
      linkUrl: identityText,
      code: identityText,
      codeBlock: identityText,
      codeBlockBorder: identityText,
      quote: identityText,
      quoteBorder: identityText,
      hr: identityText,
      listBullet: identityText,
      bold: identityText,
      italic: identityText,
      strikethrough: identityText,
      underline: identityText,
      codeBlockIndent: '  ',
    }
  }

  return {
    heading: s.boldOrange,
    link: s.tealHi,
    linkUrl: s.slate,
    code: s.teal,
    codeBlock: s.paper,
    codeBlockBorder: s.border,
    quote: (text: string) => s.italic(s.slate(text)),
    quoteBorder: s.border,
    hr: s.border,
    listBullet: s.orange,
    bold: s.boldPaper,
    italic: s.italic,
    strikethrough: s.strikethrough,
    underline: s.underline,
    codeBlockIndent: '  ',
  }
}

export function createSupersonicMarkdownDefaultStyle(
  depth: ColorDepth,
  theme: TuiTheme = 'dark',
): DefaultTextStyle {
  const s = createTuiPalette(depth, theme)
  if (!s.enabled) {
    return {}
  }
  return { color: s.paper }
}

const MARKDOWN_CACHE_LIMIT = 64
const markdownRenderCache = new Map<string, readonly string[]>()

function renderMarkdownComponent(
  md: Markdown,
  safeWidth: number,
  hyperlink: boolean,
): readonly string[] {
  const prevCaps = getCapabilities()
  const needsCapOverride = prevCaps.hyperlinks !== hyperlink
  if (needsCapOverride) {
    setCapabilities({ ...prevCaps, hyperlinks: hyperlink })
  }

  let rawLines: readonly string[]
  try {
    rawLines = md.render(safeWidth)
  } finally {
    if (needsCapOverride) {
      setCapabilities(prevCaps)
    }
  }

  // Trim trailing empty lines produced by Markdown block margins and enforce width ceiling
  let end = rawLines.length
  while (end > 0 && visibleWidth(rawLines[end - 1] ?? '') === 0) {
    end -= 1
  }

  const normalized: string[] = []
  for (let i = 0; i < end; i++) {
    const line = rawLines[i] ?? ''
    normalized.push(visibleWidth(line) > safeWidth ? truncateToWidth(line, safeWidth, '…') : line)
  }
  return normalized
}

function cacheMarkdownLines(cacheKey: string, lines: readonly string[]): void {
  if (markdownRenderCache.size >= MARKDOWN_CACHE_LIMIT) {
    const oldestKey = markdownRenderCache.keys().next().value
    if (oldestKey !== undefined) {
      markdownRenderCache.delete(oldestKey)
    }
  }
  markdownRenderCache.set(cacheKey, lines)
}

/**
 * Renders Markdown to width-clamped terminal lines using `@earendil-works/pi-tui`'s
 * `Markdown` component with Supersonic's theme, OSC 8 link control, and memoization.
 */
export function renderMarkdownLines(
  markdown: string,
  width: number,
  depth: ColorDepth,
  hyperlink: boolean,
  theme: TuiTheme = 'dark',
): readonly string[] {
  const safeWidth = Math.max(1, Math.floor(width))
  const trimmed = markdown.trim()
  if (!trimmed) {
    return []
  }

  const cacheKey = `${depth}|${theme}|${hyperlink ? '1' : '0'}|${String(safeWidth)}|${trimmed}`
  const cached = markdownRenderCache.get(cacheKey)
  if (cached) {
    return cached
  }

  const mdTheme = createSupersonicMarkdownTheme(depth, theme)
  const defaultStyle = createSupersonicMarkdownDefaultStyle(depth, theme)
  const md = new Markdown(trimmed, 0, 0, mdTheme, defaultStyle)
  const normalized = renderMarkdownComponent(md, safeWidth, hyperlink)
  cacheMarkdownLines(cacheKey, normalized)
  return normalized
}

export interface ScrollableMarkdownResult {
  lines: string[]
  totalLines: number
  clampedOffset: number
  maxOffset: number
  hasAbove: boolean
  hasBelow: boolean
  scrollLabel: string
}

/**
 * Scrollable Markdown viewport component backed by `@earendil-works/pi-tui`'s
 * `Markdown` and `ScrollView` primitives.
 */
export class SupersonicMarkdownScrollPane implements Component {
  private markdownText = ''
  private depth: ColorDepth = 'none'
  private theme: TuiTheme = 'dark'
  private hyperlink = false
  private markdownComponent: Markdown
  private scrollView: ScrollView
  private cachedKey = ''
  private cachedLines: readonly string[] = []

  constructor(
    markdown = '',
    depth: ColorDepth = 'none',
    hyperlink = false,
    theme: TuiTheme = 'dark',
  ) {
    this.markdownText = markdown
    this.depth = depth
    this.theme = theme
    this.hyperlink = hyperlink
    this.markdownComponent = new Markdown(
      markdown.trim(),
      0,
      0,
      createSupersonicMarkdownTheme(depth, theme),
      createSupersonicMarkdownDefaultStyle(depth, theme),
    )
    this.scrollView = new ScrollView(this.markdownComponent, {
      follow: 'none',
      scrollbar: 'auto',
    })
  }

  setContent(
    markdown: string,
    depth: ColorDepth,
    hyperlink: boolean,
    theme: TuiTheme = 'dark',
  ): void {
    if (
      markdown === this.markdownText &&
      depth === this.depth &&
      theme === this.theme &&
      hyperlink === this.hyperlink
    ) {
      return
    }
    const themeChanged = depth !== this.depth || theme !== this.theme
    this.markdownText = markdown
    this.depth = depth
    this.theme = theme
    this.hyperlink = hyperlink
    if (themeChanged) {
      this.markdownComponent = new Markdown(
        markdown.trim(),
        0,
        0,
        createSupersonicMarkdownTheme(depth, theme),
        createSupersonicMarkdownDefaultStyle(depth, theme),
      )
      this.scrollView = new ScrollView(this.markdownComponent, {
        follow: 'none',
        scrollbar: 'auto',
      })
    } else {
      this.markdownComponent.setText(markdown.trim())
    }
    this.invalidate()
  }

  getMarkdownComponent(): Markdown {
    return this.markdownComponent
  }

  getScrollView(): ScrollView {
    return this.scrollView
  }

  scrollTo(offset: number): void {
    this.scrollView.scrollTo(Math.max(0, offset))
  }

  scrollToTop(): void {
    this.scrollView.scrollToStart()
  }

  invalidate(): void {
    this.cachedKey = ''
    this.cachedLines = []
    this.markdownComponent.invalidate()
    this.scrollView.invalidate()
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const trimmed = this.markdownText.trim()
    const key = `${this.depth}|${this.theme}|${this.hyperlink ? '1' : '0'}|${String(safeWidth)}|${trimmed}`
    if (this.cachedKey === key) {
      return this.cachedLines
    }
    if (!trimmed) {
      this.cachedLines = []
      this.cachedKey = key
      return this.cachedLines
    }
    const cached = markdownRenderCache.get(key)
    if (cached) {
      this.cachedLines = cached
      this.cachedKey = key
      return this.cachedLines
    }
    const normalized = renderMarkdownComponent(this.markdownComponent, safeWidth, this.hyperlink)
    cacheMarkdownLines(key, normalized)
    this.cachedLines = normalized
    this.cachedKey = key
    return this.cachedLines
  }

  renderViewport(width: number, height: number, scrollOffset: number): ScrollableMarkdownResult {
    const safeWidth = Math.max(1, Math.floor(width))
    const safeHeight = Math.max(0, Math.floor(height))
    const allLines = this.render(safeWidth)
    const totalLines = allLines.length
    const maxOffset = Math.max(0, totalLines - safeHeight)
    const clampedOffset = Math.max(0, Math.min(maxOffset, Math.floor(scrollOffset)))
    this.scrollView.updateLayout(totalLines, safeHeight, () => {})
    this.scrollView.scrollTo(clampedOffset)

    const slice = allLines.slice(clampedOffset, clampedOffset + safeHeight)
    const hasAbove = clampedOffset > 0
    const hasBelow = clampedOffset + safeHeight < totalLines
    const arrows = `${hasAbove ? '▲' : ''}${hasBelow ? '▼' : ''}`
    const scrollLabel =
      totalLines > safeHeight && safeHeight > 0
        ? `L${String(clampedOffset + 1)}-${String(Math.min(totalLines, clampedOffset + safeHeight))}/${String(totalLines)}${arrows ? ` ${arrows}` : ''}`
        : ''

    return {
      lines: [...slice],
      totalLines,
      clampedOffset,
      maxOffset,
      hasAbove,
      hasBelow,
      scrollLabel,
    }
  }
}

export type MarkdownScrollPaneKey = 'board_detail' | 'docs_reader' | 'docs_snapshot'

const sharedMarkdownScrollPanes = new Map<MarkdownScrollPaneKey, SupersonicMarkdownScrollPane>()

/**
 * Returns a persistent `SupersonicMarkdownScrollPane` keyed by logical pane so
 * repeated frame renders update via `setContent(...)` + `renderViewport(...)`
 * without reallocating `Markdown` or `ScrollView` instances per frame.
 */
export function getSharedMarkdownScrollPane(
  key: MarkdownScrollPaneKey,
  depth: ColorDepth = 'none',
  hyperlink = false,
  theme: TuiTheme = 'dark',
): SupersonicMarkdownScrollPane {
  let pane = sharedMarkdownScrollPanes.get(key)
  if (!pane) {
    pane = new SupersonicMarkdownScrollPane('', depth, hyperlink, theme)
    sharedMarkdownScrollPanes.set(key, pane)
  }
  return pane
}

export function resetSharedMarkdownScrollPanes(): void {
  sharedMarkdownScrollPanes.clear()
}

/**
 * Translates raw terminal input (including Kitty keyboard protocol and legacy VT
 * escape sequences) via `@earendil-works/pi-tui`'s `matchesKey` into canonical
 * cockpit key tokens handled by `handleCockpitKey`.
 */
export function normalizePiTuiKey(data: string): string | null {
  if (!data || isKeyRelease(data)) {
    return null
  }

  if (matchesKey(data, Key.ctrl('c'))) {
    return '\u0003'
  }
  if (matchesKey(data, Key.ctrl('d'))) {
    return '\u0004'
  }
  if (matchesKey(data, Key.ctrl('u'))) {
    return '\u0015'
  }
  if (matchesKey(data, Key.escape)) {
    return '\u001b'
  }
  if (matchesKey(data, Key.enter)) {
    return '\r'
  }
  if (matchesKey(data, Key.backspace)) {
    return '\u007f'
  }
  if (matchesKey(data, Key.delete)) {
    return '\u001b[3~'
  }
  if (matchesKey(data, Key.shift('tab'))) {
    return '\u001b[Z'
  }
  if (matchesKey(data, Key.tab)) {
    return '\t'
  }
  if (matchesKey(data, Key.up)) {
    return '\u001b[A'
  }
  if (matchesKey(data, Key.down)) {
    return '\u001b[B'
  }
  if (matchesKey(data, Key.right)) {
    return '\u001b[C'
  }
  if (matchesKey(data, Key.left)) {
    return '\u001b[D'
  }
  if (matchesKey(data, Key.pageUp)) {
    return '\u001b[5~'
  }
  if (matchesKey(data, Key.pageDown)) {
    return '\u001b[6~'
  }
  if (matchesKey(data, Key.home)) {
    return '\u001b[H'
  }
  if (matchesKey(data, Key.end)) {
    return '\u001b[F'
  }
  if (matchesKey(data, Key.space)) {
    return ' '
  }

  const printable = decodePrintableKey(data)
  if (printable) {
    return printable
  }

  if (data.length === 1) {
    return data
  }

  return null
}

export type StreamTerminalInput = Readable & {
  isTTY?: boolean
  isRaw?: boolean
  setRawMode?: (mode: boolean) => unknown
  resume?: () => unknown
  pause?: () => unknown
}

export type StreamTerminalOutput = Writable & {
  isTTY?: boolean
  columns?: number
  rows?: number
}

/**
 * `@earendil-works/pi-tui` `Terminal` implementation backed by arbitrary
 * Node.js `Readable` / `Writable` TTY streams. Enables running the real
 * `TuiAltScreen` differential renderer in both production and deterministic tests.
 */
export class StreamTerminal implements Terminal {
  private readonly input: StreamTerminalInput
  private readonly output: StreamTerminalOutput
  private readonly writeLogPath: string
  private stdinBuffer: StdinBuffer | undefined
  private onInputHandler: ((data: string) => void) | undefined
  private onResizeHandler: (() => void) | undefined
  private inputDataListener: ((chunk: Buffer | string) => void) | undefined
  private resizeListener: (() => void) | undefined
  private enabledRawMode = false

  constructor(
    input: StreamTerminalInput,
    output: StreamTerminalOutput,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    this.input = input
    this.output = output
    this.writeLogPath = env['PI_TUI_WRITE_LOG']?.trim() ?? ''
  }

  get columns(): number {
    return typeof this.output.columns === 'number' &&
      Number.isFinite(this.output.columns) &&
      this.output.columns > 0
      ? this.output.columns
      : 90
  }

  get rows(): number {
    return typeof this.output.rows === 'number' &&
      Number.isFinite(this.output.rows) &&
      this.output.rows > 0
      ? this.output.rows
      : 28
  }

  get kittyProtocolActive(): boolean {
    return false
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.onInputHandler = onInput
    this.onResizeHandler = onResize

    if (this.input.isTTY && typeof this.input.setRawMode === 'function') {
      this.input.setRawMode(true)
      this.enabledRawMode = true
      this.input.resume?.()
    }

    this.stdinBuffer = new StdinBuffer({ timeout: 10 })
    this.stdinBuffer.on('data', (sequence: string) => {
      this.onInputHandler?.(sequence)
    })
    this.stdinBuffer.on('paste', (content: string) => {
      this.onInputHandler?.(content)
    })

    this.inputDataListener = (chunk: Buffer | string) => {
      this.stdinBuffer?.process(chunk)
    }
    this.input.on('data', this.inputDataListener)

    this.resizeListener = () => {
      this.onResizeHandler?.()
    }
    this.output.on('resize', this.resizeListener)
  }

  stop(): void {
    if (this.inputDataListener) {
      this.input.off('data', this.inputDataListener)
      this.inputDataListener = undefined
    }
    if (this.resizeListener) {
      this.output.off('resize', this.resizeListener)
      this.resizeListener = undefined
    }
    this.stdinBuffer?.destroy()
    this.stdinBuffer = undefined
    this.onInputHandler = undefined
    this.onResizeHandler = undefined

    if (this.enabledRawMode) {
      this.enabledRawMode = false
      try {
        this.input.setRawMode?.(false)
      } catch {
        // Ignore raw-mode restore errors on already-closed TTY
      }
      try {
        this.input.pause?.()
      } catch {
        // Ignore pause errors during teardown
      }
    }
  }

  async drainInput(_maxMs = 1000, _idleMs = 50): Promise<void> {
    // StreamTerminal does not negotiate Kitty protocol; nothing to drain.
  }

  write(data: string): void {
    if (this.writeLogPath) {
      try {
        appendFileSync(this.writeLogPath, data, 'utf8')
      } catch {
        // Ignore debug write log errors
      }
    }
    this.output.write(data)
  }

  moveBy(lines: number): void {
    if (lines > 0) {
      this.write(`\u001b[${String(lines)}B`)
    } else if (lines < 0) {
      this.write(`\u001b[${String(-lines)}A`)
    }
  }

  hideCursor(): void {
    this.write('\u001b[?25l')
  }

  showCursor(): void {
    this.write('\u001b[?25h')
  }

  clearLine(): void {
    this.write('\u001b[K')
  }

  clearFromCursor(): void {
    this.write('\u001b[J')
  }

  clearScreen(): void {
    this.write('\u001b[2J\u001b[H')
  }

  setTitle(title: string): void {
    this.write(`\u001b]0;${title}\u0007`)
  }

  setProgress(_active: boolean): void {
    // No-op on generic stream terminal
  }

  setProgramStatus(_status: ProgramStatus): void {
    // Supersonic emits its own OSC 7501 metadata directly when enabled
  }
}

export interface CockpitViewComponentOptions {
  getState: () => unknown
  renderLines?: (width: number, height: number) => string[]
  renderFrame?: (
    width: number,
    height: number,
    options?: { focused: boolean },
  ) => CockpitRenderedFrame
  getHeight: () => number
  onKey: (key: string, hitMap: CockpitLayoutHitMap | null) => void
  isTextInputActive?: () => boolean
  getSearchInput?: () => Input | null
  onMouse?: (
    event: TuiMouseEvent,
    hitMap: CockpitLayoutHitMap | null,
  ) => TuiMouseEventResult | undefined
}

/**
 * Root `@earendil-works/pi-tui` `Component` & `Focusable` for the interactive Supersonic cockpit.
 * Caches rendered lines (and deterministic layout hit-map) by `(stateRef, width, height, focused)`
 * so unchanged frames reuse the exact same array reference, enabling `TuiAltScreen`
 * differential rendering with zero redundant redraws and proper IME hardware cursor placement.
 */
export class CockpitViewComponent implements Component, Focusable {
  readonly capturesViewportInput = true
  private isFocused = false
  private readonly getState: () => unknown
  private readonly renderLinesFn: ((width: number, height: number) => string[]) | undefined
  private readonly renderFrameFn:
    | ((width: number, height: number, options?: { focused: boolean }) => CockpitRenderedFrame)
    | undefined
  private readonly getHeight: () => number
  private readonly onKey: (key: string, hitMap: CockpitLayoutHitMap | null) => void
  private readonly isTextInputActiveFn: (() => boolean) | undefined
  private readonly getSearchInputFn: (() => Input | null) | undefined
  private readonly onMouseFn:
    | ((
        event: TuiMouseEvent,
        hitMap: CockpitLayoutHitMap | null,
      ) => TuiMouseEventResult | undefined)
    | undefined
  private cachedState: unknown
  private cachedWidth = -1
  private cachedHeight = -1
  private cachedFocused: boolean | undefined
  private cachedLines: readonly string[] = []
  private cachedHitMap: CockpitLayoutHitMap | null = null

  constructor(options: CockpitViewComponentOptions) {
    this.getState = options.getState
    this.renderLinesFn = options.renderLines
    this.renderFrameFn = options.renderFrame
    this.getHeight = options.getHeight
    this.onKey = options.onKey
    this.isTextInputActiveFn = options.isTextInputActive
    this.getSearchInputFn = options.getSearchInput
    this.onMouseFn = options.onMouse
  }

  get focused(): boolean {
    return this.isFocused
  }

  set focused(value: boolean) {
    if (this.isFocused !== value) {
      this.isFocused = value
      this.invalidate()
    }
    const input = this.getSearchInputFn?.()
    if (input) {
      input.focused = value && Boolean(this.isTextInputActiveFn?.())
    }
  }

  invalidate(): void {
    this.cachedState = undefined
    this.cachedWidth = -1
    this.cachedHeight = -1
    this.cachedFocused = undefined
    this.cachedLines = []
    this.cachedHitMap = null
  }

  getLastHitMap(): CockpitLayoutHitMap | null {
    return this.cachedHitMap
  }

  handleInput(data: string): void {
    if (!data || isKeyRelease(data)) {
      return
    }
    if (this.isTextInputActiveFn?.()) {
      this.onKey(data, this.cachedHitMap)
      return
    }
    const key = normalizePiTuiKey(data)
    if (key !== null) {
      this.onKey(key, this.cachedHitMap)
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    // Only handle wheel and click so TuiAltScreen's native drag-to-select clipboard copy
    // and OSC-8 hyperlink openUrl clicks remain completely untouched.
    if (event.type !== 'wheel' && event.type !== 'click') {
      return undefined
    }
    if (!this.onMouseFn) {
      return undefined
    }
    if (
      this.renderFrameFn &&
      (this.cachedHitMap === null || this.cachedState !== this.getState())
    ) {
      this.render(event.width)
    }
    const result = this.onMouseFn(event, this.cachedHitMap)
    if (!result) {
      return undefined
    }
    // Never capture drag/release gestures
    if (result.capture) {
      const { capture: _ignored, ...rest } = result
      return rest
    }
    return result
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const safeHeight = Math.max(1, Math.floor(this.getHeight()))
    const currentState = this.getState()
    const currentFocused = this.isFocused

    const input = this.getSearchInputFn?.()
    if (input) {
      input.focused = currentFocused && Boolean(this.isTextInputActiveFn?.())
    }

    if (
      this.cachedLines.length > 0 &&
      this.cachedState === currentState &&
      this.cachedWidth === safeWidth &&
      this.cachedHeight === safeHeight &&
      this.cachedFocused === currentFocused
    ) {
      return this.cachedLines
    }

    let rawLines: string[]
    let hitMap: CockpitLayoutHitMap | null = null
    if (this.renderFrameFn) {
      const frame = this.renderFrameFn(safeWidth, safeHeight, { focused: currentFocused })
      rawLines = frame.lines
      hitMap = frame.hitMap
    } else if (this.renderLinesFn) {
      rawLines = this.renderLinesFn(safeWidth, safeHeight)
    } else {
      rawLines = []
    }

    const clamped = rawLines.map((line) =>
      visibleWidth(line) > safeWidth ? truncateToWidth(line, safeWidth, '…') : line,
    )
    this.cachedState = currentState
    this.cachedWidth = safeWidth
    this.cachedHeight = safeHeight
    this.cachedFocused = currentFocused
    this.cachedLines = clamped
    this.cachedHitMap = hitMap
    return clamped
  }
}
