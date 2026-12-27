import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { Key, StdinBuffer, decodePrintableKey, matchesKey, type TuiPalette } from '@supersonic/core'
import {
  FILTER_THRESHOLD,
  PromptCancelledError,
  filterSelectItems,
  readPromptWidth,
  renderActionBarLines,
  renderConfirmPromptLines,
  renderSelectPromptLines,
  renderTextPromptLines,
  type ActionKeyChoice,
  type OnboardingHeaderOptions,
  type SelectOption,
} from './prompt-render'
import { isTtyStream } from './runner-wizard'
import {
  BEGIN_SYNC_OUTPUT,
  END_SYNC_OUTPUT,
  HIDE_CURSOR,
  SHOW_CURSOR,
  type TtyReadable,
} from './tui-session'

export {
  DEFAULT_PROMPT_WIDTH,
  EMBLEM_MIN_WIDTH,
  FILTER_THRESHOLD,
  MAX_CARD_WIDTH,
  MIN_PROMPT_WIDTH,
  PromptCancelledError,
  clampLine,
  filterSelectItems,
  joinLeftRight,
  readPromptWidth,
  renderActionBarLines,
  renderConfirmPromptLines,
  renderOnboardingHeader,
  renderSelectPromptLines,
  renderTextPromptLines,
  resolvePromptPaletteSync,
  resolvePromptThemeContext,
  type ActionKeyChoice,
  type BadgeTone,
  type OnboardingHeaderOptions,
  type PromptThemeContext,
  type RenderSelectPromptState,
  type ResolvePromptThemeOptions,
  type SelectOption,
} from './prompt-render'

function extractPrintableInput(seq: string): string | undefined {
  const kitty = decodePrintableKey(seq)
  if (kitty && kitty.length > 0) {
    return kitty
  }
  if (!seq.startsWith('\u001b') && seq.length > 0) {
    let out = ''
    for (const ch of seq) {
      const code = ch.charCodeAt(0)
      if (code >= 0x20 && code !== 0x7f) {
        out += ch
      }
    }
    if (out.length > 0) {
      return out
    }
  }
  return undefined
}

export interface SelectPromptOptions<T> {
  header?: Omit<OnboardingHeaderOptions, 'width' | 'palette'>
  heading?: string
  contextLine?: string
  items: readonly SelectOption<T>[]
  initialIndex?: number
  filterable?: boolean
  palette: TuiPalette
  width?: number
  input: Readable
  output: Writable
  signal?: AbortSignal
}

function canUseRawMode(
  input: Readable,
): input is TtyReadable & { setRawMode: (mode: boolean) => unknown } {
  return isTtyStream(input) && typeof (input as TtyReadable).setRawMode === 'function'
}

function writeRenderedBlock(
  output: Writable,
  lines: readonly string[],
  prevLineCount: number,
): number {
  const clearPrefix =
    prevLineCount > 0
      ? `\r${prevLineCount > 1 ? `\u001b[${String(prevLineCount - 1)}A` : ''}\u001b[J`
      : ''
  const payload = lines.join('\n')
  output.write(`${BEGIN_SYNC_OUTPUT}${clearPrefix}${payload}${END_SYNC_OUTPUT}`)
  return lines.length
}

function clearRenderedBlock(output: Writable, prevLineCount: number): void {
  if (prevLineCount <= 0) {
    return
  }
  const up = prevLineCount > 1 ? `\u001b[${String(prevLineCount - 1)}A` : ''
  output.write(`${BEGIN_SYNC_OUTPUT}\r${up}\u001b[J${END_SYNC_OUTPUT}`)
}

function matchLineChoice<T>(
  raw: string,
  items: readonly SelectOption<T>[],
  defaultIndex: number,
): { ok: true; item: SelectOption<T> } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (trimmed === '') {
    const def = items[defaultIndex] ?? items[0]
    if (def) {
      return { ok: true, item: def }
    }
    return { ok: false, error: 'No items available.' }
  }

  if (/^\d+$/.test(trimmed)) {
    const index = Number(trimmed)
    if (index >= 1 && index <= items.length) {
      return { ok: true, item: items[index - 1]! }
    }
    return {
      ok: false,
      error: `Invalid selection "${trimmed}". Enter 1-${String(items.length)} or a name.`,
    }
  }

  const lower = trimmed.toLowerCase()
  const matched = items.filter((item) => {
    if (item.label.toLowerCase() === lower) {
      return true
    }
    if (item.meta && item.meta.toLowerCase() === lower) {
      return true
    }
    if (typeof item.value === 'string' && item.value.toLowerCase() === lower) {
      return true
    }
    return Boolean(item.aliases?.some((alias) => alias.toLowerCase() === lower))
  })
  if (matched.length === 1) {
    return { ok: true, item: matched[0]! }
  }
  if (matched.length > 1) {
    return {
      ok: false,
      error: `Selection "${trimmed}" is ambiguous. Enter 1-${String(items.length)}.`,
    }
  }

  return {
    ok: false,
    error: `Unknown selection "${trimmed}". Enter 1-${String(items.length)} or a name.`,
  }
}

interface SharedLineReader {
  lines: string[]
  closed: boolean
  waiter: { resolve: (line: string) => void; reject: (err: Error) => void } | null
  rl: ReturnType<typeof createInterface>
}

const sharedLineReaders = new WeakMap<Readable, SharedLineReader>()

function getSharedLineReader(input: Readable, output: Writable): SharedLineReader {
  const existing = sharedLineReaders.get(input)
  if (existing) {
    return existing
  }
  const rl = createInterface({
    input,
    output,
    terminal: isTtyStream(input),
  })
  const state: SharedLineReader = {
    lines: [],
    closed: false,
    waiter: null,
    rl,
  }
  rl.on('line', (line: string) => {
    if (state.waiter) {
      const active = state.waiter
      state.waiter = null
      active.resolve(line)
      return
    }
    state.lines.push(line)
  })
  rl.on('SIGINT', () => {
    state.closed = true
    state.lines.length = 0
    const active = state.waiter
    state.waiter = null
    rl.close()
    active?.reject(new PromptCancelledError('Cancelled (Ctrl+C).'))
  })
  rl.on('close', () => {
    state.closed = true
    if (state.waiter) {
      const active = state.waiter
      state.waiter = null
      active.reject(new PromptCancelledError('Input closed before prompt completed.'))
    }
  })
  sharedLineReaders.set(input, state)
  return state
}

function readSingleLine(options: {
  input: Readable
  output: Writable
  prompt: string
  signal?: AbortSignal
}): Promise<string> {
  if (options.signal?.aborted) {
    return Promise.reject(new PromptCancelledError())
  }
  const reader = getSharedLineReader(options.input, options.output)
  if (reader.lines.length > 0) {
    options.output.write(options.prompt)
    return Promise.resolve(reader.lines.shift()!)
  }
  if (reader.closed) {
    options.output.write(options.prompt)
    return Promise.reject(new PromptCancelledError('Input closed before prompt completed.'))
  }
  return new Promise<string>((resolveLine, rejectLine) => {
    const onAbort = () => {
      if (reader.waiter) {
        reader.waiter = null
      }
      reader.rl.close()
      rejectLine(new PromptCancelledError('Cancelled.'))
    }

    reader.waiter = {
      resolve: (line) => {
        options.signal?.removeEventListener('abort', onAbort)
        resolveLine(line)
      },
      reject: (err) => {
        options.signal?.removeEventListener('abort', onAbort)
        rejectLine(err)
      },
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    reader.rl.setPrompt(options.prompt)
    reader.rl.prompt(true)
  })
}

/**
 * Interactive single-select prompt with arrow/j/k navigation, `/` filter for >5 items,
 * `1`–`9` shortcuts, `Enter` confirm, and clean `Esc`/`Ctrl+C` cancellation.
 * Falls back cleanly to line-based input when `input.setRawMode` is unavailable.
 */
export async function promptSelect<T>(options: SelectPromptOptions<T>): Promise<T> {
  if (options.items.length === 0) {
    throw new Error('promptSelect requires at least one item.')
  }
  const width = options.width ?? readPromptWidth(options.output)
  const initialIndex = Math.max(0, Math.min(options.initialIndex ?? 0, options.items.length - 1))
  const filterAllowed = options.filterable ?? options.items.length > FILTER_THRESHOLD

  if (!canUseRawMode(options.input)) {
    const lines = renderSelectPromptLines({
      ...(options.header ? { header: options.header } : {}),
      ...(options.heading ? { heading: options.heading } : {}),
      ...(options.contextLine ? { contextLine: options.contextLine } : {}),
      items: options.items,
      selectedIndex: initialIndex,
      filterActive: false,
      filterQuery: '',
      showFilterHint: false,
      palette: options.palette,
      width,
    })
    options.output.write(`${lines.join('\n')}\n`)
    for (;;) {
      const answer = await readSingleLine({
        input: options.input,
        output: options.output,
        prompt: `Select [1-${String(options.items.length)}, default ${String(initialIndex + 1)}]: `,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      const parsed = matchLineChoice(answer, options.items, initialIndex)
      if (parsed.ok) {
        return parsed.item.value
      }
      options.output.write(`${options.palette.coral(parsed.error)}\n`)
    }
  }

  const rawInput = options.input
  const wasRaw = Boolean(rawInput.isRaw)
  let renderedLineCount = 0
  let selectedIndex = initialIndex
  let filterActive = false
  let filterQuery = ''
  let visibleItems: SelectOption<T>[] = [...options.items]

  const render = () => {
    const lines = renderSelectPromptLines({
      ...(options.header ? { header: options.header } : {}),
      ...(options.heading ? { heading: options.heading } : {}),
      ...(options.contextLine ? { contextLine: options.contextLine } : {}),
      items: visibleItems,
      selectedIndex,
      filterActive,
      filterQuery,
      showFilterHint: filterAllowed,
      palette: options.palette,
      width: options.width ?? readPromptWidth(options.output),
    })
    renderedLineCount = writeRenderedBlock(options.output, lines, renderedLineCount)
  }

  return await new Promise<T>((resolveChoice, rejectChoice) => {
    let settled = false
    const stdinBuffer = new StdinBuffer()

    const cleanup = (clear = true) => {
      options.signal?.removeEventListener('abort', onAbort)
      rawInput.off('data', onData)
      rawInput.off('end', onEnd)
      stdinBuffer.off('data', onKey)
      stdinBuffer.off('paste', onPaste)
      stdinBuffer.destroy()
      if (clear) {
        clearRenderedBlock(options.output, renderedLineCount)
      } else {
        options.output.write('\n')
      }
      options.output.write(SHOW_CURSOR)
      try {
        rawInput.setRawMode(wasRaw)
      } catch {
        // Best-effort restore
      }
      if (!wasRaw && typeof rawInput.pause === 'function') {
        try {
          rawInput.pause()
        } catch {
          // Best-effort pause
        }
      }
    }

    const finish = (value: T) => {
      if (settled) {
        return
      }
      settled = true
      cleanup(true)
      resolveChoice(value)
    }

    const fail = (err: Error) => {
      if (settled) {
        return
      }
      settled = true
      cleanup(true)
      rejectChoice(err)
    }

    const updateFilter = (nextQuery: string) => {
      filterQuery = nextQuery
      visibleItems = filterSelectItems(options.items, filterQuery)
      selectedIndex = 0
      render()
    }

    const onKey = (seq: string) => {
      if (settled) {
        return
      }
      if (matchesKey(seq, Key.ctrl('c'))) {
        fail(new PromptCancelledError('Cancelled (Ctrl+C).'))
        return
      }
      if (matchesKey(seq, Key.escape)) {
        if (filterActive || filterQuery.length > 0) {
          filterActive = false
          updateFilter('')
          return
        }
        fail(new PromptCancelledError('Cancelled.'))
        return
      }
      if (matchesKey(seq, Key.enter)) {
        const chosen = visibleItems[selectedIndex]
        if (chosen) {
          finish(chosen.value)
        }
        return
      }
      if (matchesKey(seq, Key.up) || (!filterActive && seq === 'k')) {
        if (visibleItems.length > 0) {
          selectedIndex = (selectedIndex - 1 + visibleItems.length) % visibleItems.length
          render()
        }
        return
      }
      if (matchesKey(seq, Key.down) || (!filterActive && seq === 'j')) {
        if (visibleItems.length > 0) {
          selectedIndex = (selectedIndex + 1) % visibleItems.length
          render()
        }
        return
      }

      if (filterActive) {
        if (matchesKey(seq, Key.backspace)) {
          if (filterQuery.length > 0) {
            updateFilter(filterQuery.slice(0, -1))
          } else {
            filterActive = false
            render()
          }
          return
        }
        const printable = extractPrintableInput(seq)
        if (printable && printable.length > 0) {
          updateFilter(filterQuery + printable)
        }
        return
      }

      if (filterAllowed && seq === '/') {
        filterActive = true
        render()
        return
      }

      if (/^[1-9]$/.test(seq)) {
        const idx = Number(seq) - 1
        const chosen = visibleItems[idx]
        if (chosen) {
          finish(chosen.value)
        }
      }
    }

    const onPaste = (text: string) => {
      if (settled || !filterActive) {
        return
      }
      const clean = text.replace(/[\r\n]+/g, '')
      if (clean) {
        updateFilter(filterQuery + clean)
      }
    }

    const onData = (chunk: Buffer | string) => {
      stdinBuffer.process(chunk)
    }

    const onEnd = () => {
      fail(new PromptCancelledError('Input closed before selection completed.'))
    }

    const onAbort = () => {
      fail(new PromptCancelledError('Cancelled.'))
    }

    try {
      rawInput.setRawMode(true)
    } catch {
      // Proceed even if setRawMode is a no-op
    }
    if (typeof rawInput.resume === 'function') {
      rawInput.resume()
    }

    options.output.write(HIDE_CURSOR)
    stdinBuffer.on('data', onKey)
    stdinBuffer.on('paste', onPaste)
    rawInput.on('data', onData)
    rawInput.on('end', onEnd)
    options.signal?.addEventListener('abort', onAbort, { once: true })

    render()
  })
}

export interface TextPromptOptions {
  header?: Omit<OnboardingHeaderOptions, 'width' | 'palette'>
  label: string
  hint?: string
  defaultValue?: string
  placeholder?: string
  masked?: boolean
  validate?: (value: string) => string | undefined
  palette: TuiPalette
  width?: number
  input: Readable
  output: Writable
  signal?: AbortSignal
}

/**
 * Interactive single-line text prompt with optional default value, masking (for API keys),
 * validation, and clean Esc/Ctrl+C cancellation.
 */
export async function promptText(options: TextPromptOptions): Promise<string> {
  const width = options.width ?? readPromptWidth(options.output)

  if (!canUseRawMode(options.input)) {
    const lines = renderTextPromptLines({
      ...(options.header ? { header: options.header } : {}),
      label: options.label,
      ...(options.hint ? { hint: options.hint } : {}),
      value: '',
      ...(options.defaultValue !== undefined ? { defaultValue: options.defaultValue } : {}),
      ...(options.placeholder !== undefined ? { placeholder: options.placeholder } : {}),
      ...(options.masked !== undefined ? { masked: options.masked } : {}),
      palette: options.palette,
      width,
    })
    options.output.write(`${lines.join('\n')}\n`)
    for (;;) {
      const raw = await readSingleLine({
        input: options.input,
        output: options.output,
        prompt: `${options.label}: `,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      const candidate =
        raw.trim() === '' && options.defaultValue ? options.defaultValue : raw.trim()
      const err = options.validate?.(candidate)
      if (!err) {
        return candidate
      }
      options.output.write(`${options.palette.coral(err)}\n`)
    }
  }

  const rawInput = options.input
  const wasRaw = Boolean(rawInput.isRaw)
  let value = ''
  let errorMessage: string | undefined
  let renderedLineCount = 0

  const render = () => {
    const lines = renderTextPromptLines({
      ...(options.header ? { header: options.header } : {}),
      label: options.label,
      ...(options.hint ? { hint: options.hint } : {}),
      value,
      ...(options.defaultValue !== undefined ? { defaultValue: options.defaultValue } : {}),
      ...(options.placeholder !== undefined ? { placeholder: options.placeholder } : {}),
      ...(options.masked !== undefined ? { masked: options.masked } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      palette: options.palette,
      width: options.width ?? readPromptWidth(options.output),
    })
    renderedLineCount = writeRenderedBlock(options.output, lines, renderedLineCount)
  }

  return await new Promise<string>((resolveText, rejectText) => {
    let settled = false
    const stdinBuffer = new StdinBuffer()

    const cleanup = () => {
      options.signal?.removeEventListener('abort', onAbort)
      rawInput.off('data', onData)
      rawInput.off('end', onEnd)
      stdinBuffer.off('data', onKey)
      stdinBuffer.off('paste', onPaste)
      stdinBuffer.destroy()
      clearRenderedBlock(options.output, renderedLineCount)
      options.output.write(SHOW_CURSOR)
      try {
        rawInput.setRawMode(wasRaw)
      } catch {
        // Best-effort restore
      }
      if (!wasRaw && typeof rawInput.pause === 'function') {
        try {
          rawInput.pause()
        } catch {
          // Best-effort pause
        }
      }
    }

    const finish = (result: string) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      resolveText(result)
    }

    const fail = (err: Error) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      rejectText(err)
    }

    const onKey = (seq: string) => {
      if (settled) {
        return
      }
      if (matchesKey(seq, Key.ctrl('c')) || matchesKey(seq, Key.escape)) {
        fail(new PromptCancelledError('Cancelled.'))
        return
      }
      if (matchesKey(seq, Key.enter)) {
        const candidate =
          value.trim() === '' && options.defaultValue !== undefined
            ? options.defaultValue.trim()
            : value.trim()
        const err = options.validate?.(candidate)
        if (err) {
          errorMessage = err
          render()
          return
        }
        finish(candidate)
        return
      }
      if (matchesKey(seq, Key.backspace)) {
        if (value.length > 0) {
          value = value.slice(0, -1)
          errorMessage = undefined
          render()
        }
        return
      }
      if (matchesKey(seq, Key.ctrl('u'))) {
        value = ''
        errorMessage = undefined
        render()
        return
      }
      const printable = extractPrintableInput(seq)
      if (printable && printable.length > 0) {
        value += printable
        errorMessage = undefined
        render()
      }
    }

    const onPaste = (text: string) => {
      if (settled) {
        return
      }
      const clean = text.replace(/[\r\n]+/g, '')
      if (clean) {
        value += clean
        errorMessage = undefined
        render()
      }
    }

    const onData = (chunk: Buffer | string) => {
      stdinBuffer.process(chunk)
    }

    const onEnd = () => {
      fail(new PromptCancelledError('Input closed before text entry completed.'))
    }

    const onAbort = () => {
      fail(new PromptCancelledError('Cancelled.'))
    }

    try {
      rawInput.setRawMode(true)
    } catch {
      // Best-effort
    }
    if (typeof rawInput.resume === 'function') {
      rawInput.resume()
    }

    options.output.write(HIDE_CURSOR)
    stdinBuffer.on('data', onKey)
    stdinBuffer.on('paste', onPaste)
    rawInput.on('data', onData)
    rawInput.on('end', onEnd)
    options.signal?.addEventListener('abort', onAbort, { once: true })

    render()
  })
}

export interface ConfirmPromptOptions {
  message: string
  defaultValue?: boolean
  palette: TuiPalette
  width?: number
  input: Readable
  output: Writable
  signal?: AbortSignal
}

export async function promptConfirm(options: ConfirmPromptOptions): Promise<boolean> {
  const defaultValue = options.defaultValue ?? true
  const width = options.width ?? readPromptWidth(options.output)
  const hint = defaultValue ? '[Y/n]' : '[y/N]'

  if (!canUseRawMode(options.input)) {
    for (;;) {
      const answer = await readSingleLine({
        input: options.input,
        output: options.output,
        prompt: `${options.message} ${hint}: `,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      const trimmed = answer.trim().toLowerCase()
      if (trimmed === '') {
        return defaultValue
      }
      if (trimmed === 'y' || trimmed === 'yes') {
        return true
      }
      if (trimmed === 'n' || trimmed === 'no') {
        return false
      }
      options.output.write(
        `${options.palette.coral(`Invalid answer "${answer.trim()}". Enter y or n.`)}\n`,
      )
    }
  }

  const rawInput = options.input
  const wasRaw = Boolean(rawInput.isRaw)
  const lines = renderConfirmPromptLines({
    message: options.message,
    defaultValue,
    palette: options.palette,
    width,
  })
  options.output.write(HIDE_CURSOR)
  const renderedLineCount = writeRenderedBlock(options.output, lines, 0)

  return await new Promise<boolean>((resolveConfirm, rejectConfirm) => {
    let settled = false
    const stdinBuffer = new StdinBuffer()

    const cleanup = () => {
      options.signal?.removeEventListener('abort', onAbort)
      rawInput.off('data', onData)
      rawInput.off('end', onEnd)
      stdinBuffer.off('data', onKey)
      stdinBuffer.destroy()
      clearRenderedBlock(options.output, renderedLineCount)
      options.output.write(SHOW_CURSOR)
      try {
        rawInput.setRawMode(wasRaw)
      } catch {
        // Best-effort
      }
      if (!wasRaw && typeof rawInput.pause === 'function') {
        try {
          rawInput.pause()
        } catch {
          // Best-effort
        }
      }
    }

    const finish = (val: boolean) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      resolveConfirm(val)
    }

    const fail = (err: Error) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      rejectConfirm(err)
    }

    const onKey = (seq: string) => {
      if (settled) {
        return
      }
      if (matchesKey(seq, Key.ctrl('c')) || matchesKey(seq, Key.escape)) {
        fail(new PromptCancelledError('Cancelled.'))
        return
      }
      if (matchesKey(seq, Key.enter)) {
        finish(defaultValue)
        return
      }
      const lower = seq.toLowerCase()
      if (lower === 'y') {
        finish(true)
        return
      }
      if (lower === 'n') {
        finish(false)
      }
    }

    const onData = (chunk: Buffer | string) => {
      stdinBuffer.process(chunk)
    }
    const onEnd = () => {
      fail(new PromptCancelledError('Input closed before confirmation completed.'))
    }
    const onAbort = () => {
      fail(new PromptCancelledError('Cancelled.'))
    }

    try {
      rawInput.setRawMode(true)
    } catch {
      // Best-effort
    }
    if (typeof rawInput.resume === 'function') {
      rawInput.resume()
    }

    stdinBuffer.on('data', onKey)
    rawInput.on('data', onData)
    rawInput.on('end', onEnd)
    options.signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface ActionKeyPromptOptions<T extends string> {
  lines: readonly string[]
  actions: readonly ActionKeyChoice<T>[]
  palette: TuiPalette
  width?: number
  input: Readable
  output: Writable
  signal?: AbortSignal
}

/**
 * Displays a card and waits for a single action keystroke (`Enter`, `a`, `r`, etc.).
 */
export async function promptActionKey<T extends string>(
  options: ActionKeyPromptOptions<T>,
): Promise<T> {
  const width = options.width ?? readPromptWidth(options.output)
  const defaultAction = options.actions.find((a) => a.key === 'enter') ?? options.actions[0]!
  const actionBar = renderActionBarLines(options.actions, options.palette, width)
  const fullLines = [...options.lines, '', ...actionBar]

  if (!canUseRawMode(options.input)) {
    options.output.write(`${fullLines.join('\n')}\n`)
    for (;;) {
      const raw = await readSingleLine({
        input: options.input,
        output: options.output,
        prompt: `Action [${options.actions.map((a) => a.keyLabel).join('/')}]: `,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      const trimmed = raw.trim().toLowerCase()
      if (trimmed === '') {
        return defaultAction.value
      }
      const matched = options.actions.find(
        (action) => action.key.toLowerCase() === trimmed || action.value.toLowerCase() === trimmed,
      )
      if (matched) {
        return matched.value
      }
      options.output.write(
        `${options.palette.coral(`Press Enter or one of: ${options.actions.map((a) => a.keyLabel).join(', ')}`)}\n`,
      )
    }
  }

  const rawInput = options.input
  const wasRaw = Boolean(rawInput.isRaw)
  options.output.write(HIDE_CURSOR)
  const renderedLineCount = writeRenderedBlock(options.output, fullLines, 0)

  return await new Promise<T>((resolveAction, rejectAction) => {
    let settled = false
    const stdinBuffer = new StdinBuffer()

    const cleanup = () => {
      options.signal?.removeEventListener('abort', onAbort)
      rawInput.off('data', onData)
      rawInput.off('end', onEnd)
      stdinBuffer.off('data', onKey)
      stdinBuffer.destroy()
      clearRenderedBlock(options.output, renderedLineCount)
      options.output.write(SHOW_CURSOR)
      try {
        rawInput.setRawMode(wasRaw)
      } catch {
        // Best-effort
      }
      if (!wasRaw && typeof rawInput.pause === 'function') {
        try {
          rawInput.pause()
        } catch {
          // Best-effort
        }
      }
    }

    const finish = (val: T) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      resolveAction(val)
    }

    const fail = (err: Error) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      rejectAction(err)
    }

    const onKey = (seq: string) => {
      if (settled) {
        return
      }
      if (matchesKey(seq, Key.ctrl('c')) || matchesKey(seq, Key.escape)) {
        fail(new PromptCancelledError('Cancelled.'))
        return
      }
      if (matchesKey(seq, Key.enter)) {
        finish(defaultAction.value)
        return
      }
      const lower = seq.toLowerCase()
      const matched = options.actions.find(
        (action) => action.key !== 'enter' && action.key.toLowerCase() === lower,
      )
      if (matched) {
        finish(matched.value)
      }
    }

    const onData = (chunk: Buffer | string) => {
      stdinBuffer.process(chunk)
    }
    const onEnd = () => {
      fail(new PromptCancelledError('Input closed before action selection completed.'))
    }
    const onAbort = () => {
      fail(new PromptCancelledError('Cancelled.'))
    }

    try {
      rawInput.setRawMode(true)
    } catch {
      // Best-effort
    }
    if (typeof rawInput.resume === 'function') {
      rawInput.resume()
    }

    stdinBuffer.on('data', onKey)
    rawInput.on('data', onData)
    rawInput.on('end', onEnd)
    options.signal?.addEventListener('abort', onAbort, { once: true })
  })
}
