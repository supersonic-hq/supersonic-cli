import { describe, expect, it } from 'vitest'
import { createTuiPalette } from '../tui-theme'
import { keyHintPairWidth, renderKeyHintsBar } from './render-key-hints'
import { stripAnsi, visibleLength } from './text'

describe('tui/render-key-hints', () => {
  const palette = createTuiPalette('none', 'dark')

  it('measures pair widths and pins ? help and q quit across narrow and wide viewports', () => {
    expect(keyHintPairWidth(['?', 'help'])).toBe(6)

    for (const width of [48, 80, 140]) {
      const boardBar = renderKeyHintsBar(width, palette, 'board', true, false, {
        isAllTab: true,
        includeDoneInAll: false,
        hasMultipleBoards: true,
      })
      expect(visibleLength(boardBar)).toBeLessThanOrEqual(width)
      expect(stripAnsi(boardBar)).toContain('? help')
      expect(stripAnsi(boardBar)).toContain('q quit')

      const workersBar = renderKeyHintsBar(width, palette, 'workers', false, true, {
        isMultiBoardFleet: true,
      })
      expect(visibleLength(workersBar)).toBeLessThanOrEqual(width)
    }
  })
})
