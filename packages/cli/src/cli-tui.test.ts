import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadWorkspaceConfig } from '@supersonic/core'
import {
  TUI_HELP_TEXT,
  buildTuiReloadArgs,
  buildTuiReloadSpawnSpec,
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

  it('builds reload args and spawn specs preserving unscoped vs scoped boards, flags, and runner ON/OFF state', () => {
    // Unscoped session with Runner ON omits --board (so multi-board runner scope is NOT narrowed) and keeps --run
    expect(
      buildTuiReloadArgs({
        originalArgs: ['--theme', 'dark', '--configure-runner', '--osc-7501'],
        projectId: 'p-1',
        activeBoardId: 'b-2',
        runnerEnabled: true,
      }),
    ).toEqual(['--theme', 'dark', '--osc-7501', '--project', 'p-1', '--run'])

    // Unscoped session with Runner OFF omits --board and --run even if originally launched with --run
    expect(
      buildTuiReloadArgs({
        originalArgs: ['--run', '--server=https://example.test', '--project=old', '--board=old'],
        projectId: 'p-1',
        activeBoardId: 'b-1',
        runnerEnabled: false,
      }),
    ).toEqual(['--server=https://example.test', '--project', 'p-1'])

    // Single-board scoped session preserves explicit --board
    expect(
      buildTuiReloadArgs({
        originalArgs: ['--board', 'ENG'],
        projectId: 'p-1',
        activeBoardId: 'b-1',
        scopedBoardIds: ['b-1'],
        runnerEnabled: true,
      }),
    ).toEqual(['--project', 'p-1', '--board', 'b-1', '--run'])

    // Multi-board scoping puts active board first and keeps sibling boards
    expect(
      buildTuiReloadArgs({
        originalArgs: ['--board', 'b-1', '--board', 'b-2'],
        projectId: 'p-1',
        activeBoardId: 'b-2',
        scopedBoardIds: ['b-1', 'b-2'],
        runnerEnabled: true,
      }),
    ).toEqual(['--project', 'p-1', '--board', 'b-2', '--board', 'b-1', '--run'])

    // Explicitly scoped session where user switched via `b` to an outside board preserves original scopedBoardIds
    expect(
      buildTuiReloadArgs({
        originalArgs: ['--board', 'b-1', '--board', 'b-2'],
        projectId: 'p-1',
        activeBoardId: 'b-3',
        scopedBoardIds: ['b-1', 'b-2'],
        runnerEnabled: true,
      }),
    ).toEqual(['--project', 'p-1', '--board', 'b-1', '--board', 'b-2', '--run'])

    // Standalone spawn spec invokes updated binary directly (unscoped omits --board)
    expect(
      buildTuiReloadSpawnSpec({
        originalArgs: ['--theme', 'light'],
        projectId: 'p-1',
        activeBoardId: 'b-2',
        runnerEnabled: true,
        cwd: '/tmp/repo',
        env: { TERM: 'xterm-256color' },
        updateChannel: 'standalone',
        binaryPath: '/Users/dev/.local/bin/supersonic',
      }),
    ).toEqual({
      command: '/Users/dev/.local/bin/supersonic',
      args: ['tui', '--theme', 'light', '--project', 'p-1', '--run'],
      cwd: '/tmp/repo',
      env: { TERM: 'xterm-256color' },
    })

    // Global npm/bun/pnpm spawn spec invokes runtime + unversioned argv1 entrypoint (scoped emits --board)
    expect(
      buildTuiReloadSpawnSpec({
        originalArgs: ['--board', 'b-1'],
        projectId: 'p-1',
        activeBoardId: 'b-1',
        scopedBoardIds: ['b-1'],
        runnerEnabled: false,
        cwd: '/tmp/repo',
        env: {},
        updateChannel: 'pnpm',
        binaryPath: null,
        execPath: '/usr/local/bin/node',
        argv1:
          '/Users/dev/.local/share/pnpm/global/5/node_modules/@supersonic-hq/cli/dist/index.js',
      }),
    ).toEqual({
      command: '/usr/local/bin/node',
      args: [
        '/Users/dev/.local/share/pnpm/global/5/node_modules/@supersonic-hq/cli/dist/index.js',
        'tui',
        '--project',
        'p-1',
        '--board',
        'b-1',
      ],
      cwd: '/tmp/repo',
      env: {},
    })
  })
})
