import { PassThrough } from 'node:stream'
import { CURSOR_MARKER, Markdown, isFocusable } from '@earendil-works/pi-tui'
import { describe, expect, it, vi } from 'vitest'
import { formatOsc8Hyperlink } from './terminal'
import {
  createInitialCockpitState,
  handleCockpitKey,
  renderCockpitFrame,
  stripAnsi,
  visibleLength,
  type CockpitLayoutHitMap,
} from './tui'
import {
  CockpitViewComponent,
  StreamTerminal,
  SupersonicMarkdownScrollPane,
  TuiAltScreen,
  createSupersonicMarkdownDefaultStyle,
  createSupersonicMarkdownTheme,
  getSharedMarkdownScrollPane,
  normalizePiTuiKey,
  renderMarkdownLines,
  resetSharedMarkdownScrollPanes,
  type TuiMouseEvent,
} from './tui-components'

class FakeStreamInput extends PassThrough {
  isTTY = true
  isRaw = false
  rawModeHistory: boolean[] = []

  setRawMode(mode: boolean): this {
    this.isRaw = mode
    this.rawModeHistory.push(mode)
    return this
  }
}

class FakeStreamOutput extends PassThrough {
  isTTY = true
  columns: number
  rows: number
  chunks: string[] = []

  constructor(columns = 90, rows = 28) {
    super()
    this.columns = columns
    this.rows = rows
    this.on('data', (chunk: Buffer) => {
      this.chunks.push(chunk.toString('utf8'))
    })
  }
}

describe('pi-tui Markdown & ScrollPane components', () => {
  it('renders styled Markdown with Supersonic dark-mode palette and NO_COLOR fallback', () => {
    const sample = [
      '## Problem',
      '',
      'Fix **flicker** and `renderDetailLines` with a [spec](https://gosupersonic.sh/docs).',
      '',
      '- First item',
      '- Second item',
      '',
      '```ts',
      'const ok = true',
      '```',
    ].join('\n')

    const colored = renderMarkdownLines(sample, 60, 'truecolor', true)
    expect(colored.length).toBeGreaterThan(5)
    for (const line of colored) {
      expect(visibleLength(line)).toBeLessThanOrEqual(60)
    }
    const joinedColor = colored.join('\n')
    expect(joinedColor).toContain('\u001b[1;38;2;245;106;59m') // Signal Orange heading
    expect(joinedColor).toContain('\u001b]8;;https://gosupersonic.sh/docs') // OSC 8 link
    expect(stripAnsi(joinedColor)).toContain('Problem')
    expect(stripAnsi(joinedColor)).toContain('renderDetailLines')
    expect(stripAnsi(joinedColor)).not.toContain('## Problem')
    expect(stripAnsi(joinedColor)).not.toContain('**flicker**')

    const noColor = renderMarkdownLines(sample, 60, 'none', false)
    const joinedNoColor = noColor.join('\n')
    expect(joinedNoColor).not.toContain('\u001b[')
    expect(joinedNoColor).toContain('Problem')
    expect(joinedNoColor).toContain('https://gosupersonic.sh/docs')
    expect(createSupersonicMarkdownDefaultStyle('none')).toEqual({})
    expect(createSupersonicMarkdownTheme('none').heading('Hi')).toBe('Hi')

    const lightColored = renderMarkdownLines(sample, 60, 'truecolor', true, 'light')
    const joinedLight = lightColored.join('\n')
    expect(joinedLight).toContain('\u001b[1;38;2;173;54;23m') // Light Deep Signal Orange heading
    expect(joinedLight).toContain('\u001b[38;2;17;34;58m') // Light Deep Navy body
    expect(joinedLight).not.toContain('38;2;243;239;230') // No dark warm-paper ink on light
  })

  it('scrolls long Markdown content cleanly and reports overflow indicators', () => {
    const longMd = Array.from(
      { length: 24 },
      (_, idx) => `- Step ${String(idx + 1)}: verify differential rendering`,
    ).join('\n')
    const pane = new SupersonicMarkdownScrollPane(longMd, 'truecolor', false)

    const top = pane.renderViewport(50, 6, 0)
    expect(top.lines).toHaveLength(6)
    expect(top.hasAbove).toBe(false)
    expect(top.hasBelow).toBe(true)
    expect(top.scrollLabel).toContain('▼')
    expect(stripAnsi(top.lines[0] ?? '')).toContain('Step 1')

    const mid = pane.renderViewport(50, 6, 8)
    expect(mid.clampedOffset).toBe(8)
    expect(mid.hasAbove).toBe(true)
    expect(mid.hasBelow).toBe(true)
    expect(mid.scrollLabel).toContain('▲▼')

    const bottom = pane.renderViewport(50, 6, 999)
    expect(bottom.clampedOffset).toBe(bottom.maxOffset)
    expect(bottom.hasAbove).toBe(true)
    expect(bottom.hasBelow).toBe(false)
    expect(bottom.scrollLabel).toContain('▲')

    pane.setContent('Short note', 'truecolor', false, 'light')
    const lightView = pane.renderViewport(50, 6, 0)
    expect(lightView.lines.join('\n')).toContain('\u001b[38;2;17;34;58m')

    pane.setContent('Short note', 'none', false)
    pane.scrollToTop()
    const shortView = pane.renderViewport(50, 6, 0)
    expect(shortView.scrollLabel).toBe('')
    expect(shortView.totalLines).toBeLessThanOrEqual(6)
  })

  it('reuses persistent Markdown and ScrollView instances across repeated scroll renders and content updates', () => {
    resetSharedMarkdownScrollPanes()
    const renderSpy = vi.spyOn(Markdown.prototype, 'render')
    const setTextSpy = vi.spyOn(Markdown.prototype, 'setText')

    try {
      const mdA = Array.from(
        { length: 20 },
        (_, idx) => `- Unique reuse line A-${String(idx + 1)}`,
      ).join('\n')
      const mdB = Array.from(
        { length: 20 },
        (_, idx) => `- Unique reuse line B-${String(idx + 1)}`,
      ).join('\n')

      const pane1 = getSharedMarkdownScrollPane('board_detail', 'truecolor', false)
      const initialMd = pane1.getMarkdownComponent()
      const initialScroll = pane1.getScrollView()

      pane1.setContent(mdA, 'truecolor', false)
      const frame0 = pane1.renderViewport(50, 6, 0)
      expect(stripAnsi(frame0.lines[0] ?? '')).toContain('Unique reuse line A-1')
      expect(renderSpy).toHaveBeenCalledTimes(1)

      // Repeated 1-line scroll renders with identical content reuse the same pane and cached lines
      for (const offset of [1, 2, 3, 4, 2]) {
        const pane = getSharedMarkdownScrollPane('board_detail', 'truecolor', false)
        expect(pane).toBe(pane1)
        pane.setContent(mdA, 'truecolor', false)
        const view = pane.renderViewport(50, 6, offset)
        expect(view.clampedOffset).toBe(offset)
        expect(pane.getMarkdownComponent()).toBe(initialMd)
        expect(pane.getScrollView()).toBe(initialScroll)
      }
      expect(renderSpy).toHaveBeenCalledTimes(1)

      // Switching Markdown content at the same color depth updates in place via setText without reallocating
      const pane2 = getSharedMarkdownScrollPane('board_detail', 'truecolor', false)
      expect(pane2).toBe(pane1)
      pane2.setContent(mdB, 'truecolor', false)
      const frameB = pane2.renderViewport(50, 6, 0)
      expect(stripAnsi(frameB.lines[0] ?? '')).toContain('Unique reuse line B-1')
      expect(pane2.getMarkdownComponent()).toBe(initialMd)
      expect(pane2.getScrollView()).toBe(initialScroll)
      expect(setTextSpy).toHaveBeenCalledWith(mdB.trim())
      expect(renderSpy).toHaveBeenCalledTimes(2)
    } finally {
      renderSpy.mockRestore()
      setTextSpy.mockRestore()
      resetSharedMarkdownScrollPanes()
    }
  })
})

describe('pi-tui key normalization, StreamTerminal, and CockpitViewComponent', () => {
  it('normalizes Kitty and legacy VT keys via matchesKey', () => {
    expect(normalizePiTuiKey('\u0003')).toBe('\u0003')
    expect(normalizePiTuiKey('\u0004')).toBe('\u0004')
    expect(normalizePiTuiKey('\u0015')).toBe('\u0015')
    expect(normalizePiTuiKey('\u001b')).toBe('\u001b')
    expect(normalizePiTuiKey('\r')).toBe('\r')
    expect(normalizePiTuiKey('\t')).toBe('\t')
    expect(normalizePiTuiKey('\u001b[Z')).toBe('\u001b[Z')
    expect(normalizePiTuiKey('\u001b[A')).toBe('\u001b[A')
    expect(normalizePiTuiKey('\u001b[B')).toBe('\u001b[B')
    expect(normalizePiTuiKey('\u001b[C')).toBe('\u001b[C')
    expect(normalizePiTuiKey('\u001b[D')).toBe('\u001b[D')
    expect(normalizePiTuiKey('\u001b[5~')).toBe('\u001b[5~')
    expect(normalizePiTuiKey('\u001b[6~')).toBe('\u001b[6~')
    expect(normalizePiTuiKey('\u001b[H')).toBe('\u001b[H')
    expect(normalizePiTuiKey('\u001b[F')).toBe('\u001b[F')
    expect(normalizePiTuiKey(' ')).toBe(' ')
    expect(normalizePiTuiKey('J')).toBe('J')
    expect(normalizePiTuiKey('K')).toBe('K')
    expect(normalizePiTuiKey('')).toBeNull()
  })

  it('caches unchanged renders and drives TuiAltScreen with differential CSI 2026 updates', () => {
    const input = new FakeStreamInput()
    const output = new FakeStreamOutput(60, 10)
    const terminal = new StreamTerminal(input, output)
    const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false })

    let state = { count: 0 }
    let renderCalls = 0
    const receivedKeys: string[] = []

    const view = new CockpitViewComponent({
      getState: () => state,
      getHeight: () => terminal.rows,
      renderLines: (width, height) => {
        renderCalls += 1
        return Array.from({ length: height }, (_, i) =>
          i === 0 ? `Header count=${String(state.count)}`.slice(0, width) : `Row ${String(i)}`,
        )
      },
      onKey: (key) => {
        receivedKeys.push(key)
      },
    })

    // Deterministic caching check
    const first = view.render(60)
    const second = view.render(60)
    expect(first).toBe(second)
    expect(renderCalls).toBe(1)

    tui.setLayoutRoot(view)
    tui.setFocus(view)
    tui.start()
    tui.renderNow(true)

    const chunksAfterFirst = output.chunks.length
    state = { count: 1 }
    tui.renderNow()
    const diffStream = output.chunks.slice(chunksAfterFirst).join('')
    expect(diffStream).toContain('\u001b[?2026h')
    expect(diffStream).toContain('\u001b[?2026l')
    expect(diffStream).not.toContain('\u001b[2J')
    expect(stripAnsi(diffStream)).toContain('Header count=1')

    view.handleInput('J')
    expect(receivedKeys).toEqual(['J'])

    tui.stop({ preserveScreen: true })
    expect(input.rawModeHistory).toEqual([true, false])
  })

  it('routes SGR wheel and click through TuiAltScreen while preserving drag-to-select and OSC-8 openUrl clicks', async () => {
    const input = new FakeStreamInput()
    const output = new FakeStreamOutput(60, 12)
    const terminal = new StreamTerminal(input, output)
    const openedUrls: string[] = []
    const copiedTexts: string[] = []
    const receivedMouse: Array<{ event: TuiMouseEvent; hitMap: CockpitLayoutHitMap | null }> = []

    const tui = new TuiAltScreen(terminal, false, undefined, {
      mouse: true,
      wheelScrollLines: 'auto',
      openUrl: (url) => {
        openedUrls.push(url)
      },
      copySelection: async (text) => {
        copiedTexts.push(text)
        return true
      },
    })

    const linkUrl = 'https://gosupersonic.sh/projects/p-1/tasks/t-1'
    const hitMap: CockpitLayoutHitMap = {
      width: 60,
      height: 12,
      viewTabs: [{ view: 'docs', rect: { x: 0, y: 0, width: 10, height: 1 } }],
      stageTabs: [],
      panes: [{ kind: 'board_list', rect: { x: 0, y: 1, width: 60, height: 10 } }],
    }

    let state = { tick: 0 }
    const view = new CockpitViewComponent({
      getState: () => state,
      getHeight: () => terminal.rows,
      renderFrame: (_width, height) => ({
        lines: Array.from({ length: height }, (_, row) => {
          if (row === 0) {
            return '1 Board · 2 Docs'
          }
          if (row === 2) {
            return `Link: ${formatOsc8Hyperlink(linkUrl, 'ENG-1')}`
          }
          return `Selectable row ${String(row)} text`
        }),
        hitMap,
      }),
      onKey: () => {},
      onMouse: (event, map) => {
        receivedMouse.push({ event, hitMap: map })
        state = { tick: state.tick + 1 }
        return { handled: true, capture: true }
      },
    })

    tui.setLayoutRoot(view)
    tui.setFocus(view)
    tui.start()
    tui.renderNow(true)

    // Direct handleMouse guard: press/drag/release/move return undefined and capture is stripped
    expect(
      view.handleMouse({
        type: 'press',
        button: 'left',
        x: 1,
        y: 1,
        screenX: 1,
        screenY: 1,
        width: 60,
        height: 12,
        shift: false,
        alt: false,
        ctrl: false,
      }),
    ).toBeUndefined()
    const directWheel = view.handleMouse({
      type: 'wheel',
      button: 'none',
      x: 2,
      y: 3,
      screenX: 2,
      screenY: 3,
      width: 60,
      height: 12,
      shift: false,
      alt: false,
      ctrl: false,
      wheelDelta: 1,
    })
    expect(directWheel).toEqual({ handled: true })
    expect(directWheel?.capture).toBeUndefined()
    receivedMouse.length = 0

    // 1. SGR wheel down (button 65) at col=5, row=4 (1-based -> 0-based x=4, y=3)
    input.write('\u001b[<65;5;4M')
    await new Promise((r) => setTimeout(r, 25))
    expect(
      receivedMouse.some((m) => m.event.type === 'wheel' && (m.event.wheelDelta ?? 0) > 0),
    ).toBe(true)
    expect(receivedMouse[0]?.hitMap).toBe(hitMap)

    // 2. SGR left click on row 1 col 3 (0-based x=2, y=0) -> fires click event
    receivedMouse.length = 0
    input.write('\u001b[<0;3;1M')
    input.write('\u001b[<0;3;1m')
    await new Promise((r) => setTimeout(r, 25))
    expect(receivedMouse).toHaveLength(1)
    expect(receivedMouse[0]?.event.type).toBe('click')
    expect(receivedMouse[0]?.event.button).toBe('left')
    expect(receivedMouse[0]?.event.x).toBe(2)
    expect(receivedMouse[0]?.event.y).toBe(0)

    // 3. SGR drag-to-select across row 4 (1-based row=4, cols 1..10) -> copies selection, does NOT fire click
    receivedMouse.length = 0
    input.write('\u001b[<0;1;4M')
    input.write('\u001b[<32;10;4M')
    input.write('\u001b[<0;10;4m')
    await new Promise((r) => setTimeout(r, 25))
    expect(receivedMouse).toHaveLength(0)
    expect(copiedTexts.length).toBeGreaterThan(0)
    expect(copiedTexts[0]).toContain('Selectable')

    // 4. SGR click on OSC-8 hyperlink at row 3 col 8 (0-based x=7, y=2 -> inside "ENG-1") -> triggers openUrl
    receivedMouse.length = 0
    input.write('\u001b[<0;8;3M')
    input.write('\u001b[<0;8;3m')
    await new Promise((r) => setTimeout(r, 25))
    expect(openedUrls).toEqual([linkUrl])
    expect(receivedMouse).toHaveLength(0)

    tui.stop({ preserveScreen: true })
  })

  it('implements Focusable on CockpitViewComponent, propagates focus to Docs search Input for IME CURSOR_MARKER, and forwards raw Unicode/editing sequences', () => {
    let state = createInitialCockpitState({
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      boardId: 'b-1',
      snapshot: {
        board: {
          id: 'b-1',
          name: 'Engineering',
          key: 'ENG',
          roles: ['developer'],
          statuses: { Ready: { kind: 'claimable', role: null } },
          stage_order: ['Ready'],
        },
        tasks: [],
      },
    })
    state = { ...state, activeView: 'docs' }
    state = handleCockpitKey(state, '/').state

    const view = new CockpitViewComponent({
      getState: () => state,
      getHeight: () => 20,
      isTextInputActive: () =>
        state.activeView === 'docs' && state.docs.searchActive && !state.showHelp,
      getSearchInput: () => state.docs.searchInput ?? null,
      renderFrame: (width, height, opts) =>
        renderCockpitFrame(state, {
          width,
          height,
          color: 'truecolor',
          interactive: true,
          focused: opts?.focused ?? true,
        }),
      onKey: (key, hitMap) => {
        state = handleCockpitKey(state, key, { pageSize: 10, hitMap }).state
      },
    })

    expect(isFocusable(view)).toBe(true)

    // Unfocused: Input.focused is false and rendered frame omits CURSOR_MARKER
    view.focused = false
    const unfocusedLines = view.render(90)
    expect(state.docs.searchInput?.focused).toBe(false)
    expect(unfocusedLines.join('\n')).not.toContain(CURSOR_MARKER)

    // Focused: Input.focused is true and rendered frame emits CURSOR_MARKER for IME positioning
    view.focused = true
    const focusedLines = view.render(90)
    expect(state.docs.searchInput?.focused).toBe(true)
    expect(focusedLines.join('\n')).toContain(CURSOR_MARKER)
    for (const line of focusedLines) {
      expect(visibleLength(line)).toBeLessThanOrEqual(90)
    }

    // Raw multi-byte Unicode, cursor left, Delete, and Ctrl+W pass straight through handleInput
    view.handleInput('日本語')
    view.handleInput(' café')
    expect(state.docs.searchQuery).toBe('日本語 café')
    view.handleInput('\u0017')
    expect(state.docs.searchQuery).toBe('日本語 ')
  })
})
