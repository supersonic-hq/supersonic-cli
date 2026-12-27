import { describe, expect, it } from 'vitest'
import { visibleWidth } from '@earendil-works/pi-tui'
import { createTuiPalette } from './tui-theme'
import {
  WORKSPACE_VIEWS,
  fitLine,
  padRight,
  renderSectionRule,
  renderWorkspaceSwitcher,
  renderWorkspaceSwitcherWithLayout,
} from './tui-workspace-shared'

describe('tui-workspace-shared', () => {
  const colorPalette = createTuiPalette('truecolor', 'dark')
  const plainPalette = createTuiPalette('none', 'dark')

  it('pads and fits lines strictly within target width', () => {
    expect(padRight('abc', 6)).toBe('abc   ')
    expect(visibleWidth(padRight('abcdefghij', 5))).toBeLessThanOrEqual(5)
    expect(fitLine('hi', 5)).toBe('hi   ')
    expect(visibleWidth(fitLine('hello world', 6))).toBe(6)
  })

  it('renders plain and titled section rules within width', () => {
    for (const width of [20, 60, 90]) {
      const plainRule = renderSectionRule(width, plainPalette)
      expect(visibleWidth(plainRule)).toBe(width)

      const titledRule = renderSectionRule(width, colorPalette, 'Documents', '12 pages')
      expect(visibleWidth(titledRule)).toBeLessThanOrEqual(width)
    }
  })

  it('renders workspace switcher across widths and NO_COLOR with accurate tab hit targets', () => {
    expect(WORKSPACE_VIEWS.map((v) => v.id)).toEqual(['board', 'docs', 'calendar', 'workers'])

    for (const width of [60, 90, 140]) {
      const result = renderWorkspaceSwitcherWithLayout({
        activeView: 'docs',
        width,
        palette: colorPalette,
        y: 2,
        counts: { workers: 3, pausedRoles: 1 },
      })
      expect(visibleWidth(result.line)).toBeLessThanOrEqual(width)
      expect(result.tabs.map((t) => t.view)).toEqual(['board', 'docs', 'calendar', 'workers'])
      for (const tab of result.tabs) {
        expect(tab.rect.y).toBe(2)
        expect(tab.rect.height).toBe(1)
        expect(tab.rect.x + tab.rect.width).toBeLessThanOrEqual(width)
      }
    }

    const noColor = renderWorkspaceSwitcher({
      activeView: 'workers',
      width: 90,
      palette: plainPalette,
      counts: { workers: 2, pausedRoles: 1 },
    })
    expect(noColor).toContain('[4 Workers 2!1]')
    expect(noColor).not.toContain('\u001b[')

    const clipped = renderWorkspaceSwitcherWithLayout({
      activeView: 'board',
      width: 18,
      palette: plainPalette,
    })
    expect(visibleWidth(clipped.line)).toBeLessThanOrEqual(18)
    expect(clipped.tabs.length).toBeGreaterThan(0)
  })
})
