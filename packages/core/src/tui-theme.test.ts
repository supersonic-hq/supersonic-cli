import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import {
  OSC_11_QUERY,
  TUI_TEXT_TOKEN_NAMES,
  TUI_THEME_TOKENS,
  contrastRatio,
  createTuiPalette,
  detectColorDepth,
  detectThemeFromColorFgBg,
  getPixelColorSpec,
  parseOsc11Response,
  parseTuiThemePreference,
  probeTerminalBackgroundTheme,
  relativeLuminance,
  resolveColorDepth,
  resolveTuiTheme,
  resolveTuiThemeAsync,
  shouldUseColor,
  type PixelColorToken,
} from './tui-theme'

describe('tui-theme WCAG AA contrast compliance', () => {
  it('meets WCAG AA (>= 4.5:1) for every dark-palette text token across all dark surfaces', () => {
    const dark = TUI_THEME_TOKENS.dark
    const darkBackgrounds: readonly [string, string][] = [
      ['dark canvas (#0e1722)', dark.canvas],
      ['black terminal (#000000)', '#000000'],
      ['selection row (#1b2a3d)', dark.rowSurface.hex],
      ['amber banner (#352815)', dark.amberSurface.hex],
    ]

    for (const tokenName of TUI_TEXT_TOKEN_NAMES) {
      const fgHex = dark[tokenName].hex
      for (const [bgLabel, bgHex] of darkBackgrounds) {
        const ratio = contrastRatio(fgHex, bgHex)
        expect(
          ratio,
          `dark.${tokenName} (${fgHex}) on ${bgLabel} (${bgHex}) = ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('meets WCAG AA (>= 4.5:1) for every light-palette text token across all light surfaces', () => {
    const light = TUI_THEME_TOKENS.light
    const lightBackgrounds: readonly [string, string][] = [
      ['white terminal (#ffffff)', '#ffffff'],
      ['warm paper canvas (#f6f3ec)', light.canvas],
      ['Solarized Light (#fdf6e3)', '#fdf6e3'],
      ['selection row (#efeae0)', light.rowSurface.hex],
      ['amber banner (#f8ead2)', light.amberSurface.hex],
    ]

    for (const tokenName of TUI_TEXT_TOKEN_NAMES) {
      const fgHex = light[tokenName].hex
      for (const [bgLabel, bgHex] of lightBackgrounds) {
        const ratio = contrastRatio(fgHex, bgHex)
        expect(
          ratio,
          `light.${tokenName} (${fgHex}) on ${bgLabel} (${bgHex}) = ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('throws on invalid hex color input in relativeLuminance', () => {
    expect(() => relativeLuminance('not-a-color')).toThrow('Invalid hex color')
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 1)
  })
})

describe('tui-theme resolution (--theme, SUPERSONIC_THEME, COLORFGBG)', () => {
  it('parses theme preferences case-insensitively and rejects unknown values', () => {
    expect(parseTuiThemePreference('light')).toBe('light')
    expect(parseTuiThemePreference(' DARK ')).toBe('dark')
    expect(parseTuiThemePreference('Auto')).toBe('auto')
    expect(parseTuiThemePreference(undefined)).toBeNull()
    expect(parseTuiThemePreference('')).toBeNull()
    expect(parseTuiThemePreference('sepia')).toBeNull()
  })

  it('detects light and dark themes from COLORFGBG across 16-color, 256-color, and cube indices', () => {
    expect(detectThemeFromColorFgBg('0;15')).toBe('light')
    expect(detectThemeFromColorFgBg('0;7')).toBe('light')
    expect(detectThemeFromColorFgBg('0;default;15')).toBe('light')
    expect(detectThemeFromColorFgBg('15;0')).toBe('dark')
    expect(detectThemeFromColorFgBg('15;default;0')).toBe('dark')
    expect(detectThemeFromColorFgBg('7;8')).toBe('dark')
    expect(detectThemeFromColorFgBg('0;255')).toBe('light')
    expect(detectThemeFromColorFgBg('15;235')).toBe('dark')
    expect(detectThemeFromColorFgBg('0;231')).toBe('light')
    expect(detectThemeFromColorFgBg('15;16')).toBe('dark')
    expect(detectThemeFromColorFgBg(undefined)).toBeNull()
    expect(detectThemeFromColorFgBg('invalid')).toBeNull()
    expect(detectThemeFromColorFgBg('0;999')).toBeNull()
  })

  it('applies resolution precedence: explicit --theme > SUPERSONIC_THEME > COLORFGBG > dark', () => {
    expect(
      resolveTuiTheme({
        theme: 'light',
        env: { SUPERSONIC_THEME: 'dark', COLORFGBG: '15;0' },
      }),
    ).toBe('light')

    expect(
      resolveTuiTheme({
        theme: 'dark',
        env: { SUPERSONIC_THEME: 'light', COLORFGBG: '0;15' },
      }),
    ).toBe('dark')

    expect(
      resolveTuiTheme({
        theme: 'auto',
        env: { SUPERSONIC_THEME: 'light', COLORFGBG: '15;0' },
      }),
    ).toBe('light')

    expect(
      resolveTuiTheme({
        theme: 'auto',
        env: { SUPERSONIC_THEME: 'auto', COLORFGBG: '0;15' },
      }),
    ).toBe('light')

    expect(resolveTuiTheme({ env: { COLORFGBG: '0;15' } })).toBe('light')
    expect(resolveTuiTheme({ env: { COLORFGBG: '15;0' } })).toBe('dark')
    expect(resolveTuiTheme({ env: {} })).toBe('dark')
  })
})

describe('tui-theme palette & color depth helpers', () => {
  it('resolves color support and color depth consistently', () => {
    expect(shouldUseColor({ env: { NO_COLOR: '1' }, isTTY: true })).toBe(false)
    expect(shouldUseColor({ env: { TERM: 'dumb' }, isTTY: true })).toBe(false)
    expect(shouldUseColor({ env: {}, isTTY: false })).toBe(false)
    expect(shouldUseColor({ env: {}, isTTY: true })).toBe(true)

    expect(detectColorDepth({ env: { COLORTERM: 'truecolor' }, isTTY: true })).toBe('truecolor')
    expect(detectColorDepth({ env: { TERM: 'xterm-256color' }, isTTY: true })).toBe('ansi256')
    expect(detectColorDepth({ env: { TERM: 'xterm' }, isTTY: true })).toBe('ansi16')
    expect(detectColorDepth({ env: { NO_COLOR: '1' }, isTTY: true })).toBe('none')

    expect(resolveColorDepth(undefined)).toBe('none')
    expect(resolveColorDepth(false)).toBe('none')
    expect(resolveColorDepth(true)).toBe('truecolor')
    expect(resolveColorDepth('ansi256')).toBe('ansi256')
  })

  it('emits theme-specific SGR codes across truecolor, ansi256, ansi16 (default-fg paper), and none', () => {
    const darkTc = createTuiPalette('truecolor', 'dark')
    expect(darkTc.theme).toBe('dark')
    expect(darkTc.paper('Title')).toBe('\u001b[38;2;243;239;230mTitle\u001b[0m')
    expect(darkTc.slate('Count')).toBe('\u001b[38;2;155;168;184mCount\u001b[0m')
    expect(darkTc.paintRowSurface(darkTc.paper('Row'), 8)).toContain('\u001b[48;2;27;42;61m')
    expect(darkTc.paintAmberSurface(darkTc.amber('Gate'), 8)).toContain('\u001b[48;2;53;40;21m')

    const lightTc = createTuiPalette('truecolor', 'light')
    expect(lightTc.theme).toBe('light')
    expect(lightTc.paper('Title')).toBe('\u001b[38;2;17;34;58mTitle\u001b[0m')
    expect(lightTc.orange('Accent')).toBe('\u001b[38;2;173;54;23mAccent\u001b[0m')
    expect(lightTc.teal('Live')).toBe('\u001b[38;2;15;118;110mLive\u001b[0m')
    expect(lightTc.slate('Count')).toBe('\u001b[38;2;70;86;107mCount\u001b[0m')
    expect(lightTc.amber('Gate')).toBe('\u001b[38;2;110;63;7mGate\u001b[0m')
    expect(lightTc.coral('Err')).toBe('\u001b[38;2;185;28;28mErr\u001b[0m')
    expect(lightTc.paintRowSurface(lightTc.paper('Row'), 8)).toContain('\u001b[48;2;239;234;224m')
    expect(lightTc.paintAmberSurface(lightTc.amber('Gate'), 8)).toContain(
      '\u001b[48;2;248;234;210m',
    )

    const light256 = createTuiPalette('ansi256', 'light')
    expect(light256.paper('Title')).toBe('\u001b[38;5;17mTitle\u001b[0m')
    expect(light256.paintRowSurface('Row', 6)).toContain('\u001b[48;5;254m')
    expect(light256.paintAmberSurface('Gate', 6)).toContain('\u001b[48;5;230m')

    // ansi16 uses SGR 39 (default terminal foreground) for primary text in both themes
    const dark16 = createTuiPalette('ansi16', 'dark')
    const light16 = createTuiPalette('ansi16', 'light')
    expect(dark16.paper('Title')).toBe('\u001b[39mTitle\u001b[0m')
    expect(dark16.boldPaper('Title')).toBe('\u001b[1;39mTitle\u001b[0m')
    expect(light16.paper('Title')).toBe('\u001b[39mTitle\u001b[0m')
    expect(light16.boldPaper('Title')).toBe('\u001b[1;39mTitle\u001b[0m')
    expect(light16.paintRowSurface('Row', 6)).toBe('Row   ')

    // NO_COLOR ('none') produces zero ANSI escape sequences
    const none = createTuiPalette('none', 'light')
    expect(none.enabled).toBe(false)
    expect(none.paper('Title')).toBe('Title')
    expect(none.boldOrange('Accent')).toBe('Accent')
    expect(none.boldItalicPaper('S U P E R S O N I C')).toBe('S U P E R S O N I C')
    expect(none.boldItalicOrange('S U P E R S O N I C')).toBe('S U P E R S O N I C')
    expect(none.paintRowSurface('Row', 6)).toBe('Row   ')
    expect(none.paintAmberSurface('Gate', 6)).toBe('Gate  ')
  })

  it('emits single combined 1;3; bold-italic SGR sequences for boldItalicPaper and boldItalicOrange across depths and themes', () => {
    const darkTc = createTuiPalette('truecolor', 'dark')
    expect(darkTc.boldItalicPaper('S U P E R S O N I C')).toBe(
      '\u001b[1;3;38;2;243;239;230mS U P E R S O N I C\u001b[0m',
    )
    expect(darkTc.boldItalicOrange('S U P E R S O N I C')).toBe(
      '\u001b[1;3;38;2;245;106;59mS U P E R S O N I C\u001b[0m',
    )
    expect(darkTc.boldItalicPaper('')).toBe('')
    expect(darkTc.boldItalicOrange('')).toBe('')

    const lightTc = createTuiPalette('truecolor', 'light')
    expect(lightTc.boldItalicPaper('S U P E R S O N I C')).toBe(
      '\u001b[1;3;38;2;17;34;58mS U P E R S O N I C\u001b[0m',
    )
    expect(lightTc.boldItalicOrange('S U P E R S O N I C')).toBe(
      '\u001b[1;3;38;2;173;54;23mS U P E R S O N I C\u001b[0m',
    )

    const dark256 = createTuiPalette('ansi256', 'dark')
    expect(dark256.boldItalicPaper('SUPERSONIC')).toBe('\u001b[1;3;38;5;255mSUPERSONIC\u001b[0m')
    expect(dark256.boldItalicOrange('SUPERSONIC')).toBe('\u001b[1;3;38;5;209mSUPERSONIC\u001b[0m')

    const light256 = createTuiPalette('ansi256', 'light')
    expect(light256.boldItalicPaper('SUPERSONIC')).toBe('\u001b[1;3;38;5;17mSUPERSONIC\u001b[0m')
    expect(light256.boldItalicOrange('SUPERSONIC')).toBe('\u001b[1;3;38;5;130mSUPERSONIC\u001b[0m')

    const dark16 = createTuiPalette('ansi16', 'dark')
    expect(dark16.boldItalicPaper('SUPERSONIC')).toBe('\u001b[1;3;39mSUPERSONIC\u001b[0m')
    expect(dark16.boldItalicOrange('SUPERSONIC')).toBe('\u001b[1;3;91mSUPERSONIC\u001b[0m')

    const light16 = createTuiPalette('ansi16', 'light')
    expect(light16.boldItalicPaper('SUPERSONIC')).toBe('\u001b[1;3;39mSUPERSONIC\u001b[0m')
    expect(light16.boldItalicOrange('SUPERSONIC')).toBe('\u001b[1;3;31mSUPERSONIC\u001b[0m')

    for (const theme of ['dark', 'light'] as const) {
      const none = createTuiPalette('none', theme)
      expect(none.boldItalicPaper('S U P E R S O N I C')).toBe('S U P E R S O N I C')
      expect(none.boldItalicOrange('SUPERSONIC')).toBe('SUPERSONIC')
      expect(none.boldItalicPaper('S U P E R S O N I C')).not.toContain('\u001b')
      expect(none.boldItalicOrange('SUPERSONIC')).not.toContain('\u001b')
    }
  })

  it('provides distinct origami jet pixel specs for dark and light themes', () => {
    const tokens: readonly PixelColorToken[] = ['H', 'O', 'D', 'W', 'M', 'S']
    for (const token of tokens) {
      const darkSpec = getPixelColorSpec(token, 'dark')
      const lightSpec = getPixelColorSpec(token, 'light')
      expect(darkSpec.hex).not.toBe(lightSpec.hex)
    }
    expect(getPixelColorSpec('O', 'light').hex).toBe('#e84a1b')
    expect(getPixelColorSpec('S', 'light').hex).toBe('#11223a')
  })
})

describe('OSC 11 auto theme detection', () => {
  it('parses dark and light OSC 11 responses with BEL and ST terminators and 1-4 hex digits', () => {
    expect(parseOsc11Response('\u001b]11;rgb:0e0e/1717/2222\u0007')).toBe('dark')
    expect(parseOsc11Response('\u001b]11;rgb:f6f6/f3f3/ecec\u001b\\')).toBe('light')
    expect(parseOsc11Response('\u001b]11;rgb:ff/ff/ff\u0007')).toBe('light')
    expect(parseOsc11Response('\u001b]11;rgb:0/0/0\u0007')).toBe('dark')
    expect(parseOsc11Response('noise \u001b]11;rgb:ffff/ffff/ffff\u0007 tail')).toBe('light')
    expect(parseOsc11Response('unrelated')).toBeNull()
  })

  it('probes TTY streams with OSC 11 and falls back cleanly on timeout or non-TTY', async () => {
    // Non-TTY immediately resolves null without writing
    const nonTtyWrites: string[] = []
    const nonTtyInput = Object.assign(new EventEmitter(), { isTTY: false })
    const nonTtyOutput = {
      isTTY: false,
      write: (chunk: string) => {
        nonTtyWrites.push(chunk)
      },
    }
    expect(
      await probeTerminalBackgroundTheme({ input: nonTtyInput, output: nonTtyOutput }),
    ).toBeNull()
    expect(nonTtyWrites).toHaveLength(0)

    // TTY with light response
    const ttyWrites: string[] = []
    let rawModeCalls: boolean[] = []
    const lightInput = Object.assign(new EventEmitter(), {
      isTTY: true,
      isRaw: false,
      setRawMode: (mode: boolean) => {
        rawModeCalls.push(mode)
      },
    })
    const lightOutput = {
      isTTY: true,
      write: (chunk: string) => {
        ttyWrites.push(chunk)
        setTimeout(() => {
          lightInput.emit('data', Buffer.from('\u001b]11;rgb:f6f6/f3f3/ecec\u0007'))
        }, 1)
      },
    }

    const detected = await resolveTuiThemeAsync({
      theme: 'auto',
      env: {},
      input: lightInput,
      output: lightOutput,
      timeoutMs: 50,
    })
    expect(detected).toBe('light')
    expect(ttyWrites).toEqual([OSC_11_QUERY])
    expect(rawModeCalls).toEqual([true, false])

    // TTY timeout falls back to COLORFGBG then dark
    const silentInput = Object.assign(new EventEmitter(), { isTTY: true, isRaw: true })
    const silentOutput = {
      isTTY: true,
      write: () => {},
    }
    expect(
      await resolveTuiThemeAsync({
        theme: 'auto',
        env: { COLORFGBG: '0;15' },
        input: silentInput,
        output: silentOutput,
        timeoutMs: 10,
      }),
    ).toBe('light')

    expect(
      await resolveTuiThemeAsync({
        theme: 'auto',
        env: {},
        input: silentInput,
        output: silentOutput,
        timeoutMs: 10,
      }),
    ).toBe('dark')

    // Explicit --theme / SUPERSONIC_THEME bypasses probe completely
    let probedWhenExplicit = false
    const guardOutput = {
      isTTY: true,
      write: () => {
        probedWhenExplicit = true
      },
    }
    expect(
      await resolveTuiThemeAsync({
        theme: 'light',
        env: {},
        input: silentInput,
        output: guardOutput,
      }),
    ).toBe('light')
    expect(
      await resolveTuiThemeAsync({
        theme: 'auto',
        env: { SUPERSONIC_THEME: 'light' },
        input: silentInput,
        output: guardOutput,
      }),
    ).toBe('light')
    expect(probedWhenExplicit).toBe(false)
  })
})
