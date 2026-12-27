import { visibleWidth } from '@earendil-works/pi-tui'

export type ColorDepth = 'none' | 'ansi16' | 'ansi256' | 'truecolor'

export type TuiTheme = 'dark' | 'light'

export type TuiThemePreference = 'auto' | TuiTheme

export interface ColorSupportOptions {
  env?: NodeJS.ProcessEnv
  isTTY?: boolean
}

export interface ThemeResolutionOptions {
  theme?: TuiThemePreference | undefined
  env?: NodeJS.ProcessEnv
}

export const OSC_11_QUERY = '\u001b]11;?\u0007'
export const DEFAULT_OSC_11_TIMEOUT_MS = 50

export interface Osc11InputStream {
  isTTY?: boolean
  isRaw?: boolean
  setRawMode?: (mode: boolean) => unknown
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
  off(event: 'data', listener: (chunk: Buffer | string) => void): unknown
  resume?: () => unknown
  pause?: () => unknown
}

export interface Osc11OutputStream {
  isTTY?: boolean
  write(chunk: string): unknown
}

export interface Osc11ProbeOptions {
  input?: Osc11InputStream
  output?: Osc11OutputStream
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
}

export interface AsyncThemeResolutionOptions extends ThemeResolutionOptions {
  input?: Osc11InputStream
  output?: Osc11OutputStream
  timeoutMs?: number
}

export type PixelColorToken = 'H' | 'O' | 'D' | 'W' | 'M' | 'S'

export interface PixelColorSpec {
  readonly hex: string
  readonly rgb: string
  readonly ansi256: string
  readonly ansi16Fg: string
  readonly ansi16Bg: string
}

export interface TuiColorTokenSpec {
  readonly hex: string
  readonly rgb: string
  readonly ansi256: string
  readonly ansi16: string
  readonly ansi16Bold?: string
}

export interface TuiSurfaceTokenSpec {
  readonly hex: string
  readonly rgb: string
  readonly ansi256: string
}

export interface TuiThemeTokenSet {
  readonly theme: TuiTheme
  readonly canvas: string
  readonly paper: TuiColorTokenSpec
  readonly slate: TuiColorTokenSpec
  readonly orange: TuiColorTokenSpec
  readonly teal: TuiColorTokenSpec
  readonly tealHi: TuiColorTokenSpec
  readonly amber: TuiColorTokenSpec
  readonly coral: TuiColorTokenSpec
  readonly border: TuiColorTokenSpec
  readonly rowSurface: TuiSurfaceTokenSpec
  readonly amberSurface: TuiSurfaceTokenSpec
  readonly pixelJet: Record<PixelColorToken, PixelColorSpec>
}

export const TUI_TEXT_TOKEN_NAMES = [
  'paper',
  'slate',
  'orange',
  'teal',
  'tealHi',
  'amber',
  'coral',
] as const

export type TuiTextTokenName = (typeof TUI_TEXT_TOKEN_NAMES)[number]

/**
 * Shared Supersonic TUI dark and light theme palettes aligned with
 * `apps/web/DESIGN.md`. Every text foreground token in both palettes meets
 * WCAG AA (>= 4.5:1) against terminal canvas, selection row, and amber banner
 * backgrounds. `ansi16` uses SGR 39 (default terminal foreground) for `paper`
 * so primary text remains safely legible across arbitrary 16-color terminals.
 */
export const TUI_THEME_TOKENS: Record<TuiTheme, TuiThemeTokenSet> = {
  dark: {
    theme: 'dark',
    canvas: '#0e1722',
    paper: { hex: '#f3efe6', rgb: '243;239;230', ansi256: '255', ansi16: '39' },
    slate: { hex: '#9ba8b8', rgb: '155;168;184', ansi256: '247', ansi16: '90' },
    orange: { hex: '#f56a3b', rgb: '245;106;59', ansi256: '209', ansi16: '91' },
    teal: { hex: '#2dd4bf', rgb: '45;212;191', ansi256: '43', ansi16: '36' },
    tealHi: { hex: '#5eead4', rgb: '94;234;212', ansi256: '80', ansi16: '96' },
    amber: { hex: '#f4c77b', rgb: '244;199;123', ansi256: '222', ansi16: '33', ansi16Bold: '93' },
    coral: { hex: '#f87171', rgb: '248;113;113', ansi256: '210', ansi16: '31', ansi16Bold: '91' },
    border: { hex: '#3a4859', rgb: '58;72;89', ansi256: '239', ansi16: '90' },
    rowSurface: { hex: '#1b2a3d', rgb: '27;42;61', ansi256: '236' },
    amberSurface: { hex: '#352815', rgb: '53;40;21', ansi256: '236' },
    pixelJet: {
      H: { hex: '#ff9d70', rgb: '255;157;112', ansi256: '216', ansi16Fg: '33', ansi16Bg: '43' },
      O: { hex: '#f56a3b', rgb: '245;106;59', ansi256: '209', ansi16Fg: '91', ansi16Bg: '101' },
      D: { hex: '#c94922', rgb: '201;73;34', ansi256: '166', ansi16Fg: '31', ansi16Bg: '41' },
      W: { hex: '#f3efe6', rgb: '243;239;230', ansi256: '255', ansi16Fg: '97', ansi16Bg: '107' },
      M: { hex: '#c0c3c3', rgb: '192;195;195', ansi256: '250', ansi16Fg: '37', ansi16Bg: '47' },
      S: { hex: '#76808b', rgb: '118;128;139', ansi256: '244', ansi16Fg: '90', ansi16Bg: '100' },
    },
  },
  light: {
    theme: 'light',
    canvas: '#f6f3ec',
    paper: { hex: '#11223a', rgb: '17;34;58', ansi256: '17', ansi16: '39' },
    slate: { hex: '#46566b', rgb: '70;86;107', ansi256: '240', ansi16: '90' },
    orange: { hex: '#ad3617', rgb: '173;54;23', ansi256: '130', ansi16: '31' },
    teal: { hex: '#0f766e', rgb: '15;118;110', ansi256: '23', ansi16: '36' },
    tealHi: { hex: '#0f5e58', rgb: '15;94;88', ansi256: '23', ansi16: '36' },
    amber: { hex: '#6e3f07', rgb: '110;63;7', ansi256: '94', ansi16: '33' },
    coral: { hex: '#b91c1c', rgb: '185;28;28', ansi256: '124', ansi16: '31' },
    border: { hex: '#8a96a6', rgb: '138;150;166', ansi256: '245', ansi16: '37' },
    rowSurface: { hex: '#efeae0', rgb: '239;234;224', ansi256: '254' },
    amberSurface: { hex: '#f8ead2', rgb: '248;234;210', ansi256: '230' },
    pixelJet: {
      H: { hex: '#ff7944', rgb: '255;121;68', ansi256: '209', ansi16Fg: '91', ansi16Bg: '101' },
      O: { hex: '#e84a1b', rgb: '232;74;27', ansi256: '166', ansi16Fg: '31', ansi16Bg: '41' },
      D: { hex: '#ad3617', rgb: '173;54;23', ansi256: '130', ansi16Fg: '31', ansi16Bg: '41' },
      W: { hex: '#4b607b', rgb: '75;96;123', ansi256: '60', ansi16Fg: '90', ansi16Bg: '100' },
      M: { hex: '#283c56', rgb: '40;60;86', ansi256: '24', ansi16Fg: '34', ansi16Bg: '44' },
      S: { hex: '#11223a', rgb: '17;34;58', ansi256: '17', ansi16Fg: '30', ansi16Bg: '40' },
    },
  },
}

export interface TuiPalette {
  enabled: boolean
  depth: ColorDepth
  theme: TuiTheme
  bold: (s: string) => string
  dim: (s: string) => string
  italic: (s: string) => string
  strikethrough: (s: string) => string
  underline: (s: string) => string
  orange: (s: string) => string
  boldOrange: (s: string) => string
  boldItalicOrange: (s: string) => string
  teal: (s: string) => string
  boldTeal: (s: string) => string
  tealHi: (s: string) => string
  paper: (s: string) => string
  boldPaper: (s: string) => string
  boldItalicPaper: (s: string) => string
  slate: (s: string) => string
  border: (s: string) => string
  amber: (s: string) => string
  boldAmber: (s: string) => string
  coral: (s: string) => string
  boldCoral: (s: string) => string
  paintRowSurface: (line: string, width: number) => string
  paintAmberSurface: (line: string, width: number) => string
}

export function shouldUseColor(options: ColorSupportOptions = {}): boolean {
  const env = options.env ?? process.env
  if (options.isTTY === false) {
    return false
  }
  const noColor = env['NO_COLOR']
  if (noColor !== undefined && noColor !== '') {
    return false
  }
  if (env['TERM'] === 'dumb') {
    return false
  }
  return Boolean(options.isTTY)
}

export function detectColorDepth(options: ColorSupportOptions = {}): ColorDepth {
  if (!shouldUseColor(options)) {
    return 'none'
  }
  const env = options.env ?? process.env
  const colorterm = (env['COLORTERM'] ?? '').toLowerCase()
  if (colorterm.includes('truecolor') || colorterm.includes('24bit')) {
    return 'truecolor'
  }
  const termProgram = (env['TERM_PROGRAM'] ?? '').toLowerCase()
  if (
    env['WT_SESSION'] ||
    env['KITTY_WINDOW_ID'] ||
    env['GHOSTTY_RESOURCES_DIR'] ||
    termProgram === 'iterm.app' ||
    termProgram === 'wezterm' ||
    termProgram === 'ghostty' ||
    termProgram === 'vscode' ||
    termProgram === 'hyper' ||
    termProgram === 'warp' ||
    termProgram === 'kitty'
  ) {
    return 'truecolor'
  }
  const term = (env['TERM'] ?? '').toLowerCase()
  if (term.includes('direct') || term.includes('truecolor') || term.includes('24bit')) {
    return 'truecolor'
  }
  if (term.includes('256color') || termProgram === 'apple_terminal') {
    return 'ansi256'
  }
  return 'ansi16'
}

export function resolveColorDepth(color: boolean | ColorDepth | undefined): ColorDepth {
  if (color === undefined || color === false || color === 'none') {
    return 'none'
  }
  if (color === true) {
    return 'truecolor'
  }
  return color
}

export function parseTuiThemePreference(raw: string | undefined): TuiThemePreference | null {
  if (raw === undefined) {
    return null
  }
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'auto' || normalized === 'dark' || normalized === 'light') {
    return normalized
  }
  return null
}

function xtermCubeChannel(n: number): number {
  return n === 0 ? 0 : 55 + n * 40
}

/**
 * Infers light vs dark terminal theme from the standard `COLORFGBG` environment
 * variable (`<fg>;<bg>` or `<fg>;<extra>;<bg>`). Light backgrounds use ANSI
 * index 7, 15 (or 9..15), or 256-color light grayscale (>= 244).
 */
export function detectThemeFromColorFgBg(colorFgBg: string | undefined): TuiTheme | null {
  if (!colorFgBg) {
    return null
  }
  const parts = colorFgBg
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  const bgPart = parts[parts.length - 1]
  if (!bgPart || !/^\d+$/.test(bgPart)) {
    return null
  }
  const bg = Number.parseInt(bgPart, 10)
  if (!Number.isFinite(bg) || bg < 0 || bg > 255) {
    return null
  }
  if (bg <= 15) {
    return bg === 7 || bg >= 9 ? 'light' : 'dark'
  }
  if (bg >= 232) {
    return bg >= 244 ? 'light' : 'dark'
  }
  // 6x6x6 xterm color cube (16..231): compute perceived luminance from cube index
  const idx = bg - 16
  const r = Math.floor(idx / 36)
  const g = Math.floor((idx % 36) / 6)
  const b = idx % 6
  const hex = `#${[xtermCubeChannel(r), xtermCubeChannel(g), xtermCubeChannel(b)].map((c) => c.toString(16).padStart(2, '0')).join('')}`
  return relativeLuminance(hex) >= 0.35 ? 'light' : 'dark'
}

function normalizeOscChannel(hex: string): number {
  const max = (1 << (hex.length * 4)) - 1
  if (max <= 0) {
    return 0
  }
  const value = Number.parseInt(hex, 16)
  return Math.round((value / max) * 255)
}

/**
 * Parses a terminal `OSC 11` background color response
 * (`\x1b]11;rgb:RRRR/GGGG/BBBB\x07` or `\x1b]11;rgb:RRRR/GGGG/BBBB\x1b\\`)
 * into `'light'` or `'dark'` using WCAG relative luminance.
 */
const OSC_11_RESPONSE_RE = new RegExp(
  `${String.fromCharCode(0x1b)}\\]11;rgb:([0-9a-f]{1,4})/([0-9a-f]{1,4})/([0-9a-f]{1,4})(?:${String.fromCharCode(0x07)}|${String.fromCharCode(0x1b)}\\\\)`,
  'i',
)

export function parseOsc11Response(raw: string): TuiTheme | null {
  const match = OSC_11_RESPONSE_RE.exec(raw)
  if (!match?.[1] || !match[2] || !match[3]) {
    return null
  }
  const r = normalizeOscChannel(match[1])
  const g = normalizeOscChannel(match[2])
  const b = normalizeOscChannel(match[3])
  const luminance =
    0.2126 * srgbChannelToLinear(r) +
    0.7152 * srgbChannelToLinear(g) +
    0.0722 * srgbChannelToLinear(b)
  return luminance >= 0.35 ? 'light' : 'dark'
}

/**
 * Sends a fast, bounded (`~50ms` default timeout, TTY-only) `OSC 11` background
 * luminance probe (`\x1b]11;?\x07`) and returns `'dark'`, `'light'`, or `null`
 * if unsupported or timed out.
 */
export function probeTerminalBackgroundTheme(
  options: Osc11ProbeOptions = {},
): Promise<TuiTheme | null> {
  const { input, output } = options
  const env = options.env ?? process.env
  if (!input?.isTTY || !output?.isTTY || env['TERM'] === 'dumb') {
    return Promise.resolve(null)
  }

  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_OSC_11_TIMEOUT_MS)

  return new Promise<TuiTheme | null>((resolveProbe) => {
    let settled = false
    let buffer = ''
    const wasRaw = Boolean(input.isRaw)
    let changedRawMode = false

    const cleanup = () => {
      clearTimeout(timer)
      input.off('data', onData)
      if (changedRawMode && typeof input.setRawMode === 'function') {
        try {
          input.setRawMode(wasRaw)
        } catch {
          // Best-effort restore
        }
      }
      if (!wasRaw && typeof input.pause === 'function') {
        try {
          input.pause()
        } catch {
          // Best-effort pause
        }
      }
    }

    const finish = (theme: TuiTheme | null) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      resolveProbe(theme)
    }

    const onData = (chunk: Buffer | string) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      const parsed = parseOsc11Response(buffer)
      if (parsed !== null) {
        finish(parsed)
        return
      }
      if (buffer.length > 256) {
        finish(null)
      }
    }

    const timer = setTimeout(() => {
      finish(null)
    }, timeoutMs)
    if (typeof timer.unref === 'function') {
      timer.unref()
    }

    if (!wasRaw && typeof input.setRawMode === 'function') {
      try {
        input.setRawMode(true)
        changedRawMode = true
      } catch {
        // Proceed without raw mode if unsupported
      }
    }

    input.on('data', onData)
    if (typeof input.resume === 'function') {
      try {
        input.resume()
      } catch {
        // Ignore resume errors on mock streams
      }
    }

    try {
      output.write(OSC_11_QUERY)
    } catch {
      finish(null)
    }
  })
}

/**
 * Resolves the active TUI theme (`'dark'` or `'light'`) with precedence:
 * 1. Explicit `--theme` / `options.theme` (`'light'` or `'dark'`)
 * 2. `SUPERSONIC_THEME` environment variable (`'light'` or `'dark'`)
 * 3. `COLORFGBG` terminal background heuristic
 * 4. Safe default (`'dark'`)
 */
export function resolveTuiTheme(options: ThemeResolutionOptions = {}): TuiTheme {
  const explicit = parseTuiThemePreference(options.theme)
  if (explicit === 'light' || explicit === 'dark') {
    return explicit
  }

  const env = options.env ?? process.env
  const envPref = parseTuiThemePreference(env['SUPERSONIC_THEME'])
  if (envPref === 'light' || envPref === 'dark') {
    return envPref
  }

  return detectThemeFromColorFgBg(env['COLORFGBG']) ?? 'dark'
}

/**
 * Async theme resolution that enhances `auto` mode with a fast, bounded
 * TTY-only `OSC 11` background luminance probe before falling back to
 * `COLORFGBG` and `'dark'`.
 */
export async function resolveTuiThemeAsync(
  options: AsyncThemeResolutionOptions = {},
): Promise<TuiTheme> {
  const explicit = parseTuiThemePreference(options.theme)
  if (explicit === 'light' || explicit === 'dark') {
    return explicit
  }

  const env = options.env ?? process.env
  const envPref = parseTuiThemePreference(env['SUPERSONIC_THEME'])
  if (envPref === 'light' || envPref === 'dark') {
    return envPref
  }

  const probed = await probeTerminalBackgroundTheme({
    ...(options.input ? { input: options.input } : {}),
    ...(options.output ? { output: options.output } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    env,
  })
  if (probed !== null) {
    return probed
  }

  return detectThemeFromColorFgBg(env['COLORFGBG']) ?? 'dark'
}

function padRightVisible(text: string, width: number): string {
  const vis = visibleWidth(text)
  if (vis >= width) {
    return text
  }
  return `${text}${' '.repeat(width - vis)}`
}

function paintSurface(line: string, bgSgr: string, width: number): string {
  const padded = padRightVisible(line, width)
  if (!bgSgr) {
    return padded
  }
  const preserved = padded.replaceAll('\u001b[0m', `\u001b[0m${bgSgr}`)
  return `${bgSgr}${preserved}\u001b[0m`
}

function surfaceBgSgr(spec: TuiSurfaceTokenSpec, depth: ColorDepth): string {
  if (depth === 'truecolor') {
    return `\u001b[48;2;${spec.rgb}m`
  }
  if (depth === 'ansi256') {
    return `\u001b[48;5;${spec.ansi256}m`
  }
  return ''
}

export function createTuiPalette(depth: ColorDepth, theme: TuiTheme = 'dark'): TuiPalette {
  const enabled = depth !== 'none'
  const tokens = TUI_THEME_TOKENS[theme]

  const wrap = (code: string) => (text: string) =>
    enabled && text.length > 0 ? `\u001b[${code}m${text}\u001b[0m` : text

  const fg = (spec: TuiColorTokenSpec, bold = false, italic = false) => {
    const pre = `${bold ? '1;' : ''}${italic ? '3;' : ''}`
    if (depth === 'truecolor') {
      return wrap(`${pre}38;2;${spec.rgb}`)
    }
    if (depth === 'ansi256') {
      return wrap(`${pre}38;5;${spec.ansi256}`)
    }
    const ansi16 = bold && spec.ansi16Bold ? spec.ansi16Bold : spec.ansi16
    return wrap(`${pre}${ansi16}`)
  }

  const rowBgSgr = surfaceBgSgr(tokens.rowSurface, depth)
  const amberBgSgr = surfaceBgSgr(tokens.amberSurface, depth)

  return {
    enabled,
    depth,
    theme,
    bold: wrap('1'),
    dim: wrap('2'),
    italic: wrap('3'),
    strikethrough: wrap('9'),
    underline: wrap('4'),
    orange: fg(tokens.orange),
    boldOrange: fg(tokens.orange, true),
    boldItalicOrange: fg(tokens.orange, true, true),
    teal: fg(tokens.teal),
    boldTeal: fg(tokens.tealHi, true),
    tealHi: fg(tokens.tealHi),
    paper: fg(tokens.paper),
    boldPaper: fg(tokens.paper, true),
    boldItalicPaper: fg(tokens.paper, true, true),
    slate: fg(tokens.slate),
    border: fg(tokens.border),
    amber: fg(tokens.amber),
    boldAmber: fg(tokens.amber, true),
    coral: fg(tokens.coral),
    boldCoral: fg(tokens.coral, true),
    paintRowSurface: (line, width) => paintSurface(line, rowBgSgr, width),
    paintAmberSurface: (line, width) => paintSurface(line, amberBgSgr, width),
  }
}

export function getPixelColorSpec(
  token: PixelColorToken,
  theme: TuiTheme = 'dark',
): PixelColorSpec {
  return TUI_THEME_TOKENS[theme].pixelJet[token]
}

function srgbChannelToLinear(channel: number): number {
  const normalized = channel / 255
  return normalized <= 0.03928 ? normalized / 12.92 : Math.pow((normalized + 0.055) / 1.055, 2.4)
}

/**
 * Computes WCAG 2.1 relative luminance (`0..1`) for a `#rrggbb` hex color.
 */
export function relativeLuminance(hex: string): number {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!match?.[1]) {
    throw new Error(`Invalid hex color "${hex}": expected #rrggbb`)
  }
  const value = Number.parseInt(match[1], 16)
  const r = (value >> 16) & 0xff
  const g = (value >> 8) & 0xff
  const b = value & 0xff
  return (
    0.2126 * srgbChannelToLinear(r) +
    0.7152 * srgbChannelToLinear(g) +
    0.0722 * srgbChannelToLinear(b)
  )
}

/**
 * Computes WCAG 2.1 contrast ratio (`1..21`) between two `#rrggbb` hex colors.
 */
export function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex)
  const l2 = relativeLuminance(bgHex)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}
