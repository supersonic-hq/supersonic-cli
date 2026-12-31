import { describe, expect, it } from 'vitest'
import { createTuiPalette } from '../tui-theme'
import type { WorkerStreamEvent } from '../worker-stream-parser'
import {
  renderWorkerStreamLines,
  renderWorkerStreamPane,
  resetWorkerStreamRenderCache,
} from './render-worker-stream'
import { stripAnsi, visibleLength } from './text'
import type { CockpitWorkerLogView } from './types'

function makeStructuredView(overrides: Partial<CockpitWorkerLogView> = {}): CockpitWorkerLogView {
  const events: WorkerStreamEvent[] = [
    {
      type: 'text',
      text: '## Implementation Plan\n\n- Stream parsed **Markdown** messages\n- Render `tool_card` entries',
    },
    {
      type: 'tool_call',
      toolCallId: 'c1',
      toolName: 'read_file',
      toolArgs: { path: 'packages/core/src/tui.ts', startLine: 1 },
      target: 'packages/core/src/tui.ts',
      summary: 'read_file packages/core/src/tui.ts',
    },
    {
      type: 'tool_result',
      toolCallId: 'c1',
      toolName: 'read_file',
      toolOutput: 'line 1\nline 2\nline 3\nline 4\nline 5\n',
      summary: '5 lines · 35B',
      statsLabel: '5 lines · 35B',
      isError: false,
      isJsonBlob: false,
    },
    {
      type: 'tool_call',
      toolCallId: 'c2',
      toolName: 'read_task',
      toolArgs: { task_id: '1234' },
      target: '1234',
      summary: 'read_task 1234',
    },
    {
      type: 'tool_result',
      toolCallId: 'c2',
      toolName: 'read_task',
      toolOutput: '{"id":"1234","status":"In progress"}',
      summary: '1 line · 36B',
      statsLabel: '1 line · 36B',
      isError: false,
      isJsonBlob: true,
    },
    {
      type: 'tool_call',
      toolCallId: 'c3',
      toolName: 'Bash',
      toolArgs: { command: 'bun run test' },
      target: 'bun run test',
      summary: 'Bash bun run test',
    },
    { type: 'error', message: 'Transient network retry' },
    { type: 'usage', tokensIn: 14_200, tokensOut: 2_300, costUsd: 0.12 },
  ]

  return {
    taskId: 't1',
    taskKey: 'ENG-426',
    agent: 'claude-code',
    runId: 'run-426',
    host: 'headless',
    target: '/repo/.supersonic/runs/ENG-426-run-426.log',
    logPath: '/repo/.supersonic/runs/ENG-426-run-426.log',
    lines: [
      '{"type":"assistant","message":{"content":[{"type":"text","text":"Implementation Plan"}]}}',
      '{"type":"tool_use","name":"Bash","input":{"command":"bun run test"}}',
    ],
    events,
    structured: true,
    verboseTools: false,
    rawMode: false,
    scroll: 0,
    followBottom: true,
    live: true,
    loading: false,
    error: null,
    ...overrides,
  }
}

describe('tui/render-worker-stream', () => {
  it('renders structured Markdown, compact/verbose tool cards, error cards, and raw toggle', () => {
    resetWorkerStreamRenderCache()
    const palette = createTuiPalette('truecolor', 'dark')
    const view = makeStructuredView()

    const compactLines = renderWorkerStreamLines({ view, width: 90, palette })
    const compactPlain = stripAnsi(compactLines.join('\n'))
    expect(compactPlain).toContain('Implementation Plan')
    expect(compactPlain).toContain('read_file')
    expect(compactPlain).toContain('5 lines · 35B')
    expect(compactPlain).toContain('+2 lines · [v] expand')
    expect(compactPlain).toContain('JSON output (1 line · 36B) · [v] expand')
    expect(compactPlain).toContain('Bash')
    expect(compactPlain).toContain('running…')
    expect(compactPlain).toContain('ERROR')
    expect(compactPlain).toContain('Transient network retry')

    const verboseLines = renderWorkerStreamLines({
      view: { ...view, verboseTools: true },
      width: 90,
      palette,
    })
    const verbosePlain = stripAnsi(verboseLines.join('\n'))
    expect(verbosePlain).toContain('args: path=packages/core/src/tui.ts, startLine=1')
    expect(verbosePlain).toContain('line 5')
    expect(verbosePlain).toContain('"status":"In progress"')

    const rawLines = renderWorkerStreamLines({
      view: { ...view, rawMode: true },
      width: 90,
      palette,
    })
    const rawPlain = stripAnsi(rawLines.join('\n'))
    expect(rawPlain).toContain('{"type":"assistant"')
    expect(rawPlain).not.toContain('JSON output (1 line')
  })

  it('keeps every rendered line within viewport width across 48, 60, 90, 140 cols and NO_COLOR', () => {
    const view = makeStructuredView()
    const palettes = [
      createTuiPalette('truecolor', 'dark'),
      createTuiPalette('truecolor', 'light'),
      createTuiPalette('none', 'dark'),
    ]

    for (const palette of palettes) {
      for (const width of [48, 60, 90, 140]) {
        const pane = renderWorkerStreamPane({
          view,
          width,
          height: 18,
          palette,
        })
        expect(pane.lines).toHaveLength(18)
        for (const line of pane.lines) {
          expect(visibleLength(line)).toBeLessThanOrEqual(width)
          if (!palette.enabled) {
            expect(line).not.toContain('\u001b[')
          }
        }
      }
    }
  })

  it('surfaces live/exited, RAW/VERBOSE badges, usage summary, paused follow state, and empty/error fallbacks', () => {
    const palette = createTuiPalette('none', 'dark')
    const pausedPane = renderWorkerStreamPane({
      view: makeStructuredView({ scroll: 3, followBottom: false, verboseTools: true }),
      width: 100,
      height: 12,
      palette,
    })
    expect(pausedPane.title).toContain('ENG-426')
    expect(pausedPane.title).toContain('LIVE')
    expect(pausedPane.meta).toContain('VERBOSE')
    expect(pausedPane.meta).toContain('paused')

    const rawExitedPane = renderWorkerStreamPane({
      view: makeStructuredView({ live: false, rawMode: true }),
      width: 90,
      height: 10,
      palette,
    })
    expect(rawExitedPane.title).toContain('EXITED')
    expect(rawExitedPane.meta).toContain('RAW')

    const errorPane = renderWorkerStreamPane({
      view: makeStructuredView({ lines: [], events: [], error: 'ENOENT' }),
      width: 60,
      height: 8,
      palette,
    })
    expect(errorPane.lines.join('\n')).toContain('Output unavailable: ENOENT')

    const customFallbackPane = renderWorkerStreamPane({
      view: {
        taskKey: 'ENG-426',
        logPath: '/tmp/custom.log',
        lines: ['plain line 1', 'plain line 2'],
        events: [
          { type: 'raw_line', text: 'plain line 1' },
          { type: 'raw_line', text: 'plain line 2' },
        ],
        scroll: 0,
        followBottom: true,
        live: true,
      },
      width: 60,
      height: 6,
      palette,
    })
    expect(customFallbackPane.lines.join('\n')).toContain('plain line 1')
    expect(customFallbackPane.lines.join('\n')).toContain('plain line 2')
  })
})
