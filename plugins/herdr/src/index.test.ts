import { describe, expect, it } from 'vitest'
import {
  HERDR_AGENT_STATES,
  HERDR_PANE_PLACEMENTS,
  resolveHerdrEnvironment,
  resolveHerdrRuntimeMode,
} from './index'

describe('@supersonic/plugin-herdr public API', () => {
  it('exposes agent states, placements, and SSH runtime detection', () => {
    expect(HERDR_PANE_PLACEMENTS).toEqual(['split', 'tab', 'popup'])
    expect(HERDR_AGENT_STATES).toEqual(['working', 'blocked', 'idle', 'done'])
    expect(resolveHerdrRuntimeMode(resolveHerdrEnvironment({ SSH_TTY: '/dev/pts/0' }))).toBe(
      'standalone-ssh',
    )
  })
})
