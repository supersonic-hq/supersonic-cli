import { describe, expect, it } from 'vitest'
import type { BoardSnapshot } from '../mcp-client'
import { createTuiPalette } from '../tui-theme'
import {
  getEmptyActiveWorkersLines,
  renderActiveWorkerRow,
  renderPausedRoleRow,
  renderRunnerHeaderStrip,
  renderWorkersBoardFilterStrip,
  renderWorkersView,
  renderWorkersViewWithLayout,
} from './render-workers'
import { createInitialCockpitState } from './state'
import { visibleLength } from './text'

function makeSnapshot(): BoardSnapshot {
  return {
    board: {
      id: 'b1',
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer'],
      stage_order: ['Ready', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        Done: { kind: 'completed', role: null },
      },
      archived: false,
    },
    tasks: [],
  }
}

describe('tui/render-workers', () => {
  const palette = createTuiPalette('none', 'dark')

  it('renders header strip, board filter strip, worker rows, and wide/narrow worker views within bounds', () => {
    const base = createInitialCockpitState({
      projectId: 'p1',
      boardId: 'b1',
      snapshot: makeSnapshot(),
      initialView: 'workers',
      boards: [
        { id: 'b1', name: 'Engineering', key: 'ENG', runnerWatched: true },
        { id: 'b2', name: 'Content', key: 'CNT', runnerWatched: true },
      ],
    })
    const state = {
      ...base,
      runnerEnabled: true,
      workers: [
        {
          taskId: 't1',
          taskKey: 'ENG-1',
          boardId: 'b1',
          boardKey: 'ENG',
          role: 'developer',
          agent: 'codex',
          runId: 'run-1',
          worktreePath: '/tmp/repo/.supersonic/worktrees/ENG-1',
          state: 'working' as const,
          host: 'headless' as const,
          target: 'headless:100',
          startedAt: 1000,
        },
      ],
      pausedRoles: [
        {
          role: 'developer',
          boardId: 'b2',
          boardKey: 'CNT',
          reason: 'blocked' as const,
          message: 'Needs review',
          taskId: 't2',
          taskKey: 'CNT-1',
          runId: 'run-2',
          worktreePath: '/tmp/repo/.supersonic/worktrees/CNT-1',
          pausedAt: 2000,
        },
      ],
    }

    expect(visibleLength(renderRunnerHeaderStrip(state, 80, palette))).toBeLessThanOrEqual(80)
    const filter = renderWorkersBoardFilterStrip({ state, width: 50, palette, y: 1 })
    expect(visibleLength(filter.line)).toBeLessThanOrEqual(50)
    expect(filter.tabs.length).toBeGreaterThan(0)

    const activeRow = renderActiveWorkerRow({
      worker: state.workers[0]!,
      selected: true,
      width: 60,
      palette,
    })
    expect(visibleLength(activeRow)).toBeLessThanOrEqual(60)

    const pausedRow = renderPausedRoleRow({
      paused: state.pausedRoles[0]!,
      selected: false,
      width: 60,
      palette,
      showBoardPrefix: true,
    })
    expect(visibleLength(pausedRow.line)).toBeLessThanOrEqual(60)
    expect(getEmptyActiveWorkersLines(base, 60).length).toBeGreaterThan(0)

    for (const width of [56, 120]) {
      const rendered = renderWorkersViewWithLayout({
        state,
        width,
        height: 18,
        palette,
        originY: 3,
      })
      expect(rendered.lines).toHaveLength(18)
      for (const line of rendered.lines) {
        expect(visibleLength(line)).toBeLessThanOrEqual(width)
      }
    }

    expect(renderWorkersView({ state, width: 100, height: 16, palette })).toHaveLength(16)
  })

  it('renders live worker row tool activity and token usage cleanly across narrow and wide widths', () => {
    const colorPalette = createTuiPalette('truecolor', 'dark')
    const plainPalette = createTuiPalette('none', 'dark')
    const worker = {
      taskId: 't-live',
      taskKey: 'ENG-426',
      boardId: 'b1',
      boardKey: 'ENG',
      role: 'developer',
      agent: 'claude-code',
      runId: 'run-live',
      worktreePath: '/tmp/repo/.supersonic/worktrees/ENG-426',
      state: 'working' as const,
      host: 'headless' as const,
      target: '/tmp/repo/.supersonic/runs/ENG-426-run-live.log',
      startedAt: 1000,
      telemetry: {
        activeToolName: 'Bash',
        activeToolTarget: 'bun run test',
        toolCallCount: 4,
        tokensIn: 14_200,
        tokensOut: 2_100,
        costUsd: 0.08,
        structured: true,
      },
    }

    for (const width of [48, 60, 64, 90, 120]) {
      for (const p of [colorPalette, plainPalette]) {
        const row = renderActiveWorkerRow({ worker, selected: true, width, palette: p })
        expect(visibleLength(row)).toBeLessThanOrEqual(width)
        expect(row).toContain('ENG-426')
        expect(row).toContain('Bash')
      }
    }

    const widePlain = renderActiveWorkerRow({
      worker,
      selected: false,
      width: 120,
      palette: plainPalette,
    })
    expect(widePlain).toContain('Bash bun run test')
    expect(widePlain).toContain('14k/2.1k tok')
    expect(widePlain).toContain('$0.08')
  })
})
