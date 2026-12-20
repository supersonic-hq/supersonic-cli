import { describe, expect, it } from 'vitest'
import {
  HERDR_AGENT_STATES,
  HERDR_PANE_PLACEMENTS,
  loadBundledHerdrManifest,
  resolveHerdrEnvironment,
  resolveHerdrRuntimeMode,
} from './index'

describe('@supersonic/plugin-herdr public API', () => {
  it('loads and validates the bundled herdr-plugin.toml manifest', () => {
    const manifest = loadBundledHerdrManifest()
    expect(manifest.name).toBe('supersonic')
    expect(manifest.panes.map((p) => p.placement)).toEqual([...HERDR_PANE_PLACEMENTS])
    expect(manifest.actions).toHaveLength(5)
    expect(manifest.startup).toHaveLength(1)
    expect(HERDR_AGENT_STATES).toEqual(['working', 'blocked', 'idle', 'done'])
    expect(resolveHerdrRuntimeMode(resolveHerdrEnvironment({ SSH_TTY: '/dev/pts/0' }))).toBe(
      'standalone-ssh',
    )
  })
})
