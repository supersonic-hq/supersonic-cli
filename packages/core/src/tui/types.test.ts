import { describe, expect, it } from 'vitest'
import { INFINITE_SCROLL_THRESHOLD, type CockpitAction, type CockpitRect } from './types'

describe('tui/types', () => {
  it('exports INFINITE_SCROLL_THRESHOLD as a positive integer', () => {
    expect(INFINITE_SCROLL_THRESHOLD).toBe(5)
    expect(Number.isInteger(INFINITE_SCROLL_THRESHOLD)).toBe(true)
  })

  it('supports discriminated CockpitAction and CockpitRect shapes', () => {
    const none: CockpitAction = { type: 'none' }
    const quit: CockpitAction = { type: 'quit' }
    const rect: CockpitRect = { x: 2, y: 4, width: 40, height: 10 }
    expect(none.type).toBe('none')
    expect(quit.type).toBe('quit')
    expect(rect.width).toBe(40)
  })
})
