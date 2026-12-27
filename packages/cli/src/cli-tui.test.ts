import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadWorkspaceConfig } from '@supersonic/core'
import {
  TUI_HELP_TEXT,
  parseTuiThemeFlag,
  parseTuiViewFlag,
  resolveEnabledRunnerBoardsSafe,
  runTuiCommand,
} from './cli-tui'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-cli-tui-'))
  tempDirs.push(dir)
  return dir
}

describe('cli-tui flag parsers and command entry', () => {
  it('parses --view and --theme flags and validates invalid values', () => {
    expect(parseTuiViewFlag([], false)).toBe('board')
    expect(parseTuiViewFlag([], true)).toBe('docs')
    expect(parseTuiViewFlag(['--view', 'calendar'], false)).toBe('calendar')
    expect(parseTuiViewFlag(['--view', 'workers'], false)).toBe('workers')
    expect(() => parseTuiViewFlag(['--view', 'unknown'], false)).toThrow(/Invalid --view/)

    expect(parseTuiThemeFlag([])).toBeUndefined()
    expect(parseTuiThemeFlag(['--theme', 'dark'])).toBe('dark')
    expect(parseTuiThemeFlag(['--theme', 'light'])).toBe('light')
    expect(() => parseTuiThemeFlag(['--theme', 'neon'])).toThrow(/Invalid --theme/)
  })

  it('safely resolves enabled runner boards and returns TUI help text', async () => {
    const dir = makeTempDir()
    try {
      const loaded = loadWorkspaceConfig(dir)
      expect(resolveEnabledRunnerBoardsSafe(loaded.config)).toEqual({})

      const helpRes = await runTuiCommand(['--help'], {
        cwd: dir,
        configDir: join(dir, 'cfg'),
        cacheDir: join(dir, 'cache'),
        env: {},
        platform: 'darwin',
      })
      expect(helpRes.exitCode).toBe(0)
      expect(helpRes.stdout).toBe(TUI_HELP_TEXT)
    } finally {
      while (tempDirs.length > 0) {
        const d = tempDirs.pop()
        if (d) rmSync(d, { recursive: true, force: true })
      }
    }
  })
})
