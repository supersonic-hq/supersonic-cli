import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { createTuiPalette, stripAnsi, visibleWidth } from '@supersonic/core'
import {
  DEFAULT_PROMPT_WIDTH,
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
  type SelectOption,
} from './prompt-render'

describe('prompt-render layout & theme helpers', () => {
  it('resolves prompt width with fallback and minimum clamping', () => {
    expect(readPromptWidth(undefined)).toBe(DEFAULT_PROMPT_WIDTH)
    expect(readPromptWidth(Object.assign(new PassThrough(), { columns: 120 }))).toBe(120)
    expect(readPromptWidth(Object.assign(new PassThrough(), { columns: 10 }))).toBe(
      MIN_PROMPT_WIDTH,
    )
  })

  it('resolves palettes synchronously and asynchronously', async () => {
    const palette = resolvePromptPaletteSync({ color: 'none', theme: 'light' })
    expect(palette.enabled).toBe(false)
    expect(palette.theme).toBe('light')

    const output = Object.assign(new PassThrough(), { columns: 92, isTTY: false })
    const ctx = await resolvePromptThemeContext({ color: 'truecolor', theme: 'dark', output })
    expect(ctx.width).toBe(92)
    expect(ctx.palette.depth).toBe('truecolor')
    expect(ctx.palette.theme).toBe('dark')
  })

  it('clamps plain and ANSI lines and joins left/right columns', () => {
    expect(clampLine('short', 10)).toBe('short')
    expect(clampLine('abcdefghijkl', 6)).toBe('abcde…')

    expect(joinLeftRight('left', '', 12)).toBe('left')
    expect(joinLeftRight('left', 'right', 12)).toBe('left   right')
    expect(visibleWidth(joinLeftRight('very-long-left-label', 'tag', 16))).toBeLessThanOrEqual(16)
    expect(visibleWidth(joinLeftRight('left', 'very-long-right', 12))).toBeLessThanOrEqual(12)
  })

  it('renders confirm, empty select, and error states cleanly', () => {
    const palette = createTuiPalette('none', 'dark')
    expect(
      renderConfirmPromptLines({ message: 'Continue?', defaultValue: true, palette, width: 60 })[0],
    ).toContain('[Y/n]')
    expect(
      renderConfirmPromptLines({
        message: 'Continue?',
        defaultValue: false,
        palette,
        width: 60,
      })[0],
    ).toContain('[y/N]')

    const selectLines = renderSelectPromptLines({
      heading: 'Pick one',
      items: [],
      selectedIndex: 0,
      filterActive: true,
      filterQuery: 'xyz',
      showFilterHint: true,
      errorMessage: 'Selection required',
      palette,
      width: 60,
    })
    const joined = selectLines.join('\n')
    expect(joined).toContain('No matches')
    expect(joined).toContain('Selection required')

    const textLines = renderTextPromptLines({
      label: 'Token',
      hint: 'Paste token',
      value: '',
      defaultValue: 'abc',
      placeholder: 'enter value',
      errorMessage: 'Invalid token',
      palette,
      width: 60,
    })
    expect(textLines.join('\n')).toContain('[abc]')
    expect(textLines.join('\n')).toContain('Invalid token')
  })

  it('constructs PromptCancelledError and filters select options by aliases', () => {
    const err = new PromptCancelledError()
    expect(err.name).toBe('PromptCancelledError')
    expect(err.message).toBe('Cancelled.')

    const items: SelectOption<string>[] = [
      { value: 'eng', label: 'Engineering', aliases: ['core-eng'] },
      { value: 'ops', label: 'Operations' },
      { value: 'new', label: 'Create new', isAction: true },
    ]
    expect(filterSelectItems(items, '').map((i) => i.value)).toEqual(['eng', 'ops', 'new'])
    expect(filterSelectItems(items, 'core-eng').map((i) => i.value)).toEqual(['eng', 'new'])
  })

  it('renders onboarding headers and stacks narrow action bars', () => {
    const palette = createTuiPalette('truecolor', 'dark')
    const wide = renderOnboardingHeader({ title: 'Setup', step: '1/2', width: 70, palette })
    expect(wide).toHaveLength(3)
    expect(stripAnsi(wide[0] ?? '')).toContain('S U P E R S O N I C')

    const narrowActions = renderActionBarLines(
      [
        { key: 'enter', keyLabel: 'Enter', label: 'Open workspace', value: 'open', primary: true },
        { key: 'q', keyLabel: 'q', label: 'Quit immediately', value: 'quit' },
      ],
      palette,
      24,
    )
    expect(narrowActions).toHaveLength(2)
    for (const line of narrowActions) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(24)
    }
  })
})
