import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { BoardListItem } from './mcp-client'
import {
  getLastAccessedBoardId,
  loadTuiState,
  resolveInteractiveInitialBoard,
  saveLastAccessedBoardId,
  tuiStateFilePath,
} from './tui-state'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-tui-state-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('tui-state', () => {
  it('persists and retrieves last_board_id scoped by normalized (serverUrl, projectId)', () => {
    const cacheDir = makeTempDir()
    expect(getLastAccessedBoardId(cacheDir, 'https://gosupersonic.sh', 'proj-1')).toBeUndefined()

    const savedPath = saveLastAccessedBoardId(
      cacheDir,
      'https://gosupersonic.sh/',
      'proj-1',
      'board-cnt',
      '2026-12-24T06:00:00.000Z',
    )
    expect(savedPath).toBe(tuiStateFilePath(cacheDir))
    expect(getLastAccessedBoardId(cacheDir, 'https://gosupersonic.sh', 'proj-1')).toBe('board-cnt')
    expect(getLastAccessedBoardId(cacheDir, 'https://gosupersonic.sh', 'proj-2')).toBeUndefined()
    expect(
      getLastAccessedBoardId(cacheDir, 'https://staging.example.com', 'proj-1'),
    ).toBeUndefined()

    saveLastAccessedBoardId(cacheDir, 'https://staging.example.com', 'proj-1', 'board-ops')
    saveLastAccessedBoardId(cacheDir, 'https://gosupersonic.sh', 'proj-2', 'board-p2')

    expect(getLastAccessedBoardId(cacheDir, 'https://gosupersonic.sh', 'proj-1')).toBe('board-cnt')
    expect(getLastAccessedBoardId(cacheDir, 'https://gosupersonic.sh', 'proj-2')).toBe('board-p2')
    expect(getLastAccessedBoardId(cacheDir, 'https://staging.example.com', 'proj-1')).toBe(
      'board-ops',
    )
  })

  it('recovers cleanly from corrupt or invalid tui-state.json files', () => {
    const cacheDir = makeTempDir()
    writeFileSync(tuiStateFilePath(cacheDir), '{not-valid-json', 'utf8')
    expect(loadTuiState(cacheDir)).toEqual({ version: 1, projects: {} })
    expect(getLastAccessedBoardId(cacheDir, 'https://gosupersonic.sh', 'proj-1')).toBeUndefined()

    writeFileSync(tuiStateFilePath(cacheDir), JSON.stringify({ version: 99, projects: {} }), 'utf8')
    expect(loadTuiState(cacheDir)).toEqual({ version: 1, projects: {} })

    saveLastAccessedBoardId(cacheDir, 'https://gosupersonic.sh', 'proj-1', 'board-eng')
    expect(getLastAccessedBoardId(cacheDir, 'https://gosupersonic.sh', 'proj-1')).toBe('board-eng')
  })

  it('resolves initial interactive board following explicit -> remembered -> config -> runner -> first active precedence', () => {
    const boards: BoardListItem[] = [
      { id: 'b-eng', key: 'ENG', name: 'Engineering' },
      { id: 'b-cnt', key: 'CNT', name: 'Content' },
      { id: 'b-ops', key: 'OPS', name: 'Ops' },
    ]

    // 1. Explicit wins over everything
    expect(
      resolveInteractiveInitialBoard({
        explicitBoardId: 'b-ops',
        rememberedBoardId: 'b-cnt',
        configBoardId: 'b-eng',
        enabledRunnerBoardIds: ['b-eng'],
        activeBoards: boards,
      })?.id,
    ).toBe('b-ops')

    // 2. Remembered wins over config and runner when still active
    expect(
      resolveInteractiveInitialBoard({
        rememberedBoardId: 'b-cnt',
        configBoardId: 'b-eng',
        enabledRunnerBoardIds: ['b-ops'],
        activeBoards: boards,
      })?.id,
    ).toBe('b-cnt')

    // 2b. Archived/deleted remembered board falls through silently to config
    expect(
      resolveInteractiveInitialBoard({
        rememberedBoardId: 'b-archived',
        configBoardId: 'b-eng',
        enabledRunnerBoardIds: ['b-ops'],
        activeBoards: boards,
      })?.id,
    ).toBe('b-eng')

    // 3. Config wins over runner & first active when no active remembered board
    expect(
      resolveInteractiveInitialBoard({
        configBoardId: 'b-cnt',
        enabledRunnerBoardIds: ['b-ops'],
        activeBoards: boards,
      })?.id,
    ).toBe('b-cnt')

    // 4a. First enabled runner board wins over first active when no config board_id
    expect(
      resolveInteractiveInitialBoard({
        enabledRunnerBoardIds: ['b-archived', 'b-ops', 'b-cnt'],
        activeBoards: boards,
      })?.id,
    ).toBe('b-ops')

    // 4b. Falls back to first active board when nothing else matches
    expect(
      resolveInteractiveInitialBoard({
        activeBoards: boards,
      })?.id,
    ).toBe('b-eng')

    expect(resolveInteractiveInitialBoard({ activeBoards: [] })).toBeUndefined()
  })
})
