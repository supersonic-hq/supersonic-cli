import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { createTuiPalette, stripAnsi, visibleWidth } from '@supersonic/core'
import {
  EMBLEM_MIN_WIDTH,
  PromptCancelledError,
  filterSelectItems,
  promptActionKey,
  promptConfirm,
  promptSelect,
  promptText,
  renderActionBarLines,
  renderOnboardingHeader,
  renderSelectPromptLines,
  renderTextPromptLines,
  type SelectOption,
} from './prompt-ui'

function makeRawTty(columns = 80): {
  input: PassThrough & {
    isTTY: boolean
    isRaw: boolean
    rawModeCalls: boolean[]
    setRawMode: (mode: boolean) => void
  }
  output: PassThrough & { isTTY: boolean; columns: number }
  readOutput: () => string
} {
  const rawModeCalls: boolean[] = []
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    rawModeCalls,
    setRawMode(mode: boolean) {
      rawModeCalls.push(mode)
      input.isRaw = mode
    },
  })
  const output = Object.assign(new PassThrough(), {
    isTTY: true,
    columns,
  })
  let captured = ''
  output.on('data', (chunk: Buffer | string) => {
    captured += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  })
  return {
    input,
    output,
    readOutput: () => captured,
  }
}

describe('prompt-ui rendering & responsive widths', () => {
  it('renders pixel-jet emblem at >= 56 cols and single-line wordmark below 56 cols across dark/light/NO_COLOR/ansi256/ansi16 with bold-italic orange wordmark', () => {
    const widths = [120, EMBLEM_MIN_WIDTH, 52, 42] as const
    const combos = [
      { depth: 'truecolor' as const, theme: 'dark' as const },
      { depth: 'truecolor' as const, theme: 'light' as const },
      { depth: 'ansi256' as const, theme: 'dark' as const },
      { depth: 'ansi256' as const, theme: 'light' as const },
      { depth: 'ansi16' as const, theme: 'dark' as const },
      { depth: 'ansi16' as const, theme: 'light' as const },
      { depth: 'none' as const, theme: 'dark' as const },
      { depth: 'none' as const, theme: 'light' as const },
    ]

    for (const width of widths) {
      const expectedContentWidth = Math.min(Math.max(32, width), 76)
      const expectedWordmark = width >= EMBLEM_MIN_WIDTH ? 'S U P E R S O N I C' : 'SUPERSONIC'

      for (const { depth, theme } of combos) {
        const palette = createTuiPalette(depth, theme)
        const lines = renderOnboardingHeader({
          title: 'First-time setup',
          subtitle: 'Shared task boards, docs & autonomous coding agents',
          step: '1/2',
          width,
          palette,
        })

        expect(lines.length).toBeGreaterThanOrEqual(2)
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (depth === 'none') {
            expect(line).toBe(stripAnsi(line))
          }
        }

        // Row 0 keeps unchanged visible cell width and right-aligned step badge
        const row0 = lines[0] ?? ''
        expect(visibleWidth(row0)).toBe(expectedContentWidth)
        expect(stripAnsi(row0).endsWith('1/2')).toBe(true)

        if (depth === 'none') {
          expect(row0).not.toContain('\u001b')
          expect(row0).toContain(expectedWordmark)
        } else {
          const styledWordmark = palette.boldItalicOrange(expectedWordmark)
          expect(styledWordmark.startsWith('\u001b[1;3;')).toBe(true)
          expect(styledWordmark.endsWith(`${expectedWordmark}\u001b[0m`)).toBe(true)
          expect(styledWordmark.split('\u001b[0m')).toHaveLength(2)
          expect(row0).toContain(styledWordmark)
        }

        const plain = lines.map(stripAnsi).join('\n')
        if (width >= EMBLEM_MIN_WIDTH) {
          expect(plain).toContain('S U P E R S O N I C')
          if (depth === 'none') {
            expect(plain).toContain('\\__//>')
          } else {
            expect(plain).toMatch(/[▀▄█]/)
          }
        } else {
          expect(plain).toContain('SUPERSONIC')
          expect(plain).not.toContain('S U P E R S O N I C')
        }
      }
    }
  })

  it('clamps select, text, and action bar lines strictly within 42 and 52 column widths', () => {
    const palette = createTuiPalette('truecolor', 'dark')
    const items: SelectOption<string>[] = [
      {
        value: 'p1',
        label: 'Supersonic Super Long Monorepo Workspace Name',
        badge: 'matched repo name',
        badgeTone: 'teal',
        meta: '1c4f7a99',
        description: 'A very long description that must be safely truncated at compact widths',
      },
      {
        value: 'create',
        label: 'Create a new project…',
        isAction: true,
      },
    ]

    for (const width of [120, 52, 42]) {
      const selectLines = renderSelectPromptLines({
        header: {
          title: 'Link workspace',
          subtitle: 'Select a Supersonic project for this repository',
          step: '2/2',
        },
        contextLine: 'Repository: ~/Developer/very/long/path/to/supersonic-cli',
        items,
        selectedIndex: 0,
        filterActive: true,
        filterQuery: 'super',
        showFilterHint: true,
        palette,
        width,
      })
      for (const line of selectLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }

      const textLines = renderTextPromptLines({
        header: { title: 'Sign in with API key', subtitle: 'Server: https://gosupersonic.sh' },
        label: 'Paste your Supersonic API key',
        value: 'sup_secret_token_1234567890',
        masked: true,
        palette,
        width,
      })
      for (const line of textLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
      expect(textLines.join('\n')).not.toContain('sup_secret_token')

      const actionLines = renderActionBarLines(
        [
          {
            key: 'enter',
            keyLabel: 'Enter',
            label: 'Open TUI board',
            value: 'open',
            primary: true,
          },
          { key: 'a', keyLabel: 'a', label: 'Configure agent MCP/skills', value: 'agent' },
          { key: 'r', keyLabel: 'r', label: 'Set up autonomous runner', value: 'runner' },
        ],
        palette,
        width,
      )
      for (const line of actionLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
    }
  })

  it('filters select items case-insensitively while keeping bottom actions visible', () => {
    const items: SelectOption<string>[] = [
      { value: '1', label: 'Alpha', meta: '11111111' },
      { value: '2', label: 'Beta', badge: 'matched repo name', meta: '22222222' },
      { value: 'create', label: 'Create a new project…', isAction: true },
    ]
    const filtered = filterSelectItems(items, 'bet')
    expect(filtered.map((i) => i.value)).toEqual(['2', 'create'])
  })
})

describe('prompt-ui interactive raw-mode primitives', () => {
  it('supports arrow/j/k navigation, numeric shortcuts, and / filtering in promptSelect', async () => {
    const palette = createTuiPalette('truecolor', 'dark')
    const manyItems: SelectOption<string>[] = [
      { value: 'a', label: 'Alpha' },
      { value: 'b', label: 'Beta' },
      { value: 'c', label: 'Gamma' },
      { value: 'd', label: 'Delta' },
      { value: 'e', label: 'Epsilon' },
      { value: 'f', label: 'Zeta' },
    ]

    // 1. j/k and Enter
    const tty1 = makeRawTty(80)
    const p1 = promptSelect({
      items: manyItems,
      palette,
      input: tty1.input,
      output: tty1.output,
    })
    tty1.input.write('j') // index 1 (Beta)
    tty1.input.write('\u001b[B') // down arrow -> index 2 (Gamma)
    tty1.input.write('k') // index 1 (Beta)
    tty1.input.write('\r')
    await expect(p1).resolves.toBe('b')
    expect(tty1.input.isRaw).toBe(false)

    // 2. Numeric shortcut '4'
    const tty2 = makeRawTty(80)
    const p2 = promptSelect({
      items: manyItems,
      palette,
      input: tty2.input,
      output: tty2.output,
    })
    tty2.input.write('4')
    await expect(p2).resolves.toBe('d')
    expect(tty2.input.isRaw).toBe(false)

    // 3. '/' filter + type + Enter
    const tty3 = makeRawTty(80)
    const p3 = promptSelect({
      items: manyItems,
      palette,
      input: tty3.input,
      output: tty3.output,
    })
    tty3.input.write('/zet\r')
    await expect(p3).resolves.toBe('f')
    expect(tty3.input.isRaw).toBe(false)
  })

  it('cancels cleanly on Esc and Ctrl+C and restores terminal raw mode and cursor', async () => {
    const palette = createTuiPalette('truecolor', 'dark')
    const items: SelectOption<string>[] = [
      { value: 'a', label: 'Alpha' },
      { value: 'b', label: 'Beta' },
    ]

    const ttyEsc = makeRawTty(80)
    const pEsc = promptSelect({
      items,
      palette,
      input: ttyEsc.input,
      output: ttyEsc.output,
    })
    ttyEsc.input.write('\u001b')
    await expect(pEsc).rejects.toBeInstanceOf(PromptCancelledError)
    expect(ttyEsc.input.rawModeCalls).toEqual([true, false])
    expect(ttyEsc.readOutput()).toContain('\u001b[?25h')

    const ttyCtrlC = makeRawTty(80)
    const pCtrlC = promptSelect({
      items,
      palette,
      input: ttyCtrlC.input,
      output: ttyCtrlC.output,
    })
    ttyCtrlC.input.write('\u0003')
    await expect(pCtrlC).rejects.toBeInstanceOf(PromptCancelledError)
    expect(ttyCtrlC.input.rawModeCalls).toEqual([true, false])
    expect(ttyCtrlC.readOutput()).toContain('\u001b[?25h')
  })

  it('masks API key input in promptText and respects defaultValue on Enter', async () => {
    const palette = createTuiPalette('truecolor', 'dark')

    const ttyMasked = makeRawTty(80)
    const pMasked = promptText({
      label: 'API key',
      masked: true,
      palette,
      input: ttyMasked.input,
      output: ttyMasked.output,
    })
    ttyMasked.input.write('sup_secret_123\r')
    await expect(pMasked).resolves.toBe('sup_secret_123')
    expect(ttyMasked.readOutput()).not.toContain('sup_secret_123')
    expect(ttyMasked.readOutput()).toContain('•••')
    expect(ttyMasked.input.isRaw).toBe(false)

    const ttyDefault = makeRawTty(80)
    const pDefault = promptText({
      label: 'Project name',
      defaultValue: 'supersonic-cli',
      palette,
      input: ttyDefault.input,
      output: ttyDefault.output,
    })
    ttyDefault.input.write('\r')
    await expect(pDefault).resolves.toBe('supersonic-cli')
  })

  it('handles promptConfirm default-Yes and promptActionKey single keystrokes', async () => {
    const palette = createTuiPalette('truecolor', 'dark')

    const ttyYes = makeRawTty(80)
    const pYes = promptConfirm({
      message: 'Save config?',
      defaultValue: true,
      palette,
      input: ttyYes.input,
      output: ttyYes.output,
    })
    ttyYes.input.write('\r')
    await expect(pYes).resolves.toBe(true)

    const ttyAction = makeRawTty(80)
    const pAction = promptActionKey({
      lines: ['Ready'],
      actions: [
        {
          key: 'enter',
          keyLabel: 'Enter',
          label: 'Open TUI board',
          value: 'open_tui',
          primary: true,
        },
        { key: 'a', keyLabel: 'a', label: 'Configure agent', value: 'configure_agent' },
        { key: 'r', keyLabel: 'r', label: 'Set up runner', value: 'configure_runner' },
      ],
      palette,
      input: ttyAction.input,
      output: ttyAction.output,
    })
    ttyAction.input.write('a')
    await expect(pAction).resolves.toBe('configure_agent')
    expect(ttyAction.input.isRaw).toBe(false)
  })
})
