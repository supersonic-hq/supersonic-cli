import { describe, expect, it } from 'vitest'
import { createTuiPalette } from '../tui-theme'
import {
  formatRelativeDuration,
  padRightVisible,
  parseCockpitKeys,
  renderConnectionBadge,
  renderMutedSectionDivider,
  renderPaneHeaderRule,
  renderRule,
  sanitizeSingleLine,
  stripAnsi,
  truncateText,
  truncateTitle,
  visibleLength,
  wrapText,
} from './text'

describe('tui/text', () => {
  const palette = createTuiPalette('none', 'dark')

  it('formats relative durations across seconds, minutes, hours, and days', () => {
    expect(formatRelativeDuration(500)).toBe('1s')
    expect(formatRelativeDuration(45_000)).toBe('45s')
    expect(formatRelativeDuration(5 * 60_000)).toBe('5m')
    expect(formatRelativeDuration(2 * 3_600_000 + 15 * 60_000)).toBe('2h 15m')
    expect(formatRelativeDuration(3 * 86_400_000)).toBe('3d')
  })

  it('strips ANSI/OSC-8, measures visible length, sanitizes, truncates, pads, and wraps', () => {
    const styled =
      '\u001b[1mHello\u001b[0m \u001b]8;;https://gosupersonic.sh\u0007Link\u001b]8;;\u0007'
    expect(stripAnsi(styled)).toBe('Hello Link')
    expect(visibleLength(styled)).toBe(10)
    expect(sanitizeSingleLine('a\nb\tc   d')).toBe('a b c d')
    expect(truncateText('abcdefghij', 6)).toBe('abcde…')
    expect(truncateTitle('Improve board filtering performance now', 20)).toBe('Improve board…')
    expect(visibleLength(padRightVisible('hi', 6))).toBe(6)
    expect(wrapText('one two three four five', 10, 2)).toHaveLength(2)
  })

  it('parses single-byte, multi-byte escape, and batched key chunks', () => {
    expect(parseCockpitKeys('jk\u001b[A\u001b[6~')).toEqual(['j', 'k', '\u001b[A', '\u001b[6~'])
    expect(parseCockpitKeys('\u001b')).toEqual(['\u001b'])
  })

  it('renders rules, pane header rules with actions, section dividers, and connection badges within width', () => {
    const rule = renderRule(40, palette, 'Board', '3 tasks')
    expect(visibleLength(rule)).toBe(40)

    const header = renderPaneHeaderRule({
      width: 50,
      palette,
      title: 'All',
      meta: '3',
      rightAction: {
        plain: 'd show done',
        styled: 'd show done',
        compactPlain: 'd done',
        compactStyled: 'd done',
      },
      y: 2,
    })
    expect(visibleLength(header.line)).toBe(50)
    expect(header.actionRect?.y).toBe(2)

    expect(visibleLength(renderMutedSectionDivider('Done', 2, 30, palette))).toBe(30)
    expect(renderConnectionBadge('stream', false, palette)).toContain('stream')
    expect(renderConnectionBadge('revoked', true, palette)).toContain('revoked')
  })
})
