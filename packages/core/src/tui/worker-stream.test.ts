import { describe, expect, it } from 'vitest'
import type { WorkerStreamEvent } from '../worker-stream-parser'
import {
  appendCoalescedStreamEvents,
  buildWorkerStreamBlocks,
  createWorkerStreamTelemetryAccumulator,
  deriveWorkerTelemetry,
  formatCompactTokenCount,
  formatWorkerLiveActivity,
  formatWorkerUsageSummary,
} from './worker-stream'

describe('tui/worker-stream', () => {
  it('coalesces streaming markdown deltas, separates turns, and pairs tool calls with results', () => {
    const events: WorkerStreamEvent[] = [
      { type: 'session', sessionId: 'sess-1' },
      { type: 'text', text: 'Inspecting ', delta: true },
      { type: 'text', text: '`src/tui.ts` now.', delta: true },
      {
        type: 'tool_call',
        toolCallId: 'call-1',
        toolName: 'read_file',
        toolArgs: { path: 'packages/core/src/tui.ts' },
        target: 'packages/core/src/tui.ts',
        summary: 'read_file packages/core/src/tui.ts',
      },
      {
        type: 'tool_result',
        toolCallId: 'call-1',
        toolName: 'read_file',
        toolOutput: 'export const x = 1\nexport const y = 2\n',
        summary: '2 lines · 38B',
        statsLabel: '2 lines · 38B',
        isError: false,
        isJsonBlob: false,
      },
      {
        type: 'tool_call',
        toolCallId: 'call-2',
        toolName: 'Bash',
        toolArgs: { command: 'bun test' },
        target: 'bun test',
        summary: 'Bash bun test',
      },
      { type: 'usage', tokensIn: 1200, tokensOut: 340, costUsd: 0.04 },
      { type: 'turn_complete', text: 'Inspecting `src/tui.ts` now.' },
      { type: 'text', text: 'Next turn summary.' },
      { type: 'error', message: 'Rate limit exceeded' },
      { type: 'raw_line', text: 'stderr warning 1' },
      { type: 'raw_line', text: 'stderr warning 2' },
    ]

    const blocks = buildWorkerStreamBlocks(events)
    expect(blocks).toHaveLength(6)

    expect(blocks[0]).toMatchObject({
      kind: 'assistant_markdown',
      turnNumber: 0,
      markdown: 'Inspecting `src/tui.ts` now.',
    })
    expect(blocks[1]).toMatchObject({
      kind: 'tool_card',
      status: 'done',
      toolCallId: 'call-1',
      toolName: 'read_file',
      target: 'packages/core/src/tui.ts',
      resultSummary: '2 lines · 38B',
    })
    expect(blocks[2]).toMatchObject({
      kind: 'tool_card',
      status: 'running',
      toolCallId: 'call-2',
      toolName: 'Bash',
      target: 'bun test',
    })
    expect(blocks[3]).toMatchObject({
      kind: 'assistant_markdown',
      turnNumber: 1,
      markdown: 'Next turn summary.',
    })
    expect(blocks[4]).toMatchObject({
      kind: 'error_card',
      message: 'Rate limit exceeded',
    })
    expect(blocks[5]).toMatchObject({
      kind: 'raw_lines',
      lines: ['stderr warning 1', 'stderr warning 2'],
    })
  })

  it('never pairs an explicit toolCallId onto an unrelated open tool call and handles errors', () => {
    const events: WorkerStreamEvent[] = [
      {
        type: 'tool_call',
        toolCallId: 'call-a',
        toolName: 'Bash',
        target: 'echo hi',
        summary: 'Bash echo hi',
      },
      {
        type: 'tool_result',
        toolCallId: 'call-unknown',
        toolName: 'Bash',
        toolOutput: 'Command failed with exit code 1',
        summary: 'Command failed with exit code 1',
        statsLabel: 'ERROR · 1 line · 31B',
        isError: true,
        isJsonBlob: false,
      },
    ]

    const blocks = buildWorkerStreamBlocks(events)
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toMatchObject({ kind: 'tool_card', status: 'running', toolCallId: 'call-a' })
    expect(blocks[1]).toMatchObject({
      kind: 'tool_card',
      status: 'error',
      toolCallId: 'call-unknown',
      errorText: 'Command failed with exit code 1',
    })
  })

  it('coalesces consecutive delta text events in bounded buffers', () => {
    let buf: WorkerStreamEvent[] = []
    buf = appendCoalescedStreamEvents(
      buf,
      [
        { type: 'text', text: 'Hel', delta: true },
        { type: 'text', text: 'lo ', delta: true },
        { type: 'text', text: 'world', delta: true },
      ],
      5,
    )
    expect(buf).toEqual([{ type: 'text', text: 'Hello world', delta: true }])

    buf = appendCoalescedStreamEvents(
      buf,
      Array.from({ length: 10 }, (_, idx) => ({
        type: 'raw_line' as const,
        text: `line ${String(idx)}`,
      })),
      4,
    )
    expect(buf).toHaveLength(4)
    expect(buf[0]).toEqual({ type: 'raw_line', text: 'line 6' })
  })

  it('accumulates incremental worker row telemetry including active tool, usage, and raw fallback', () => {
    const acc = createWorkerStreamTelemetryAccumulator()

    expect(
      acc.push([
        {
          type: 'tool_call',
          toolCallId: 't1',
          toolName: 'edit_file',
          target: 'packages/core/src/tui/render-workers.ts',
          summary: 'edit_file packages/core/src/tui/render-workers.ts',
        },
      ]),
    ).toBe(true)

    expect(acc.snapshot()).toMatchObject({
      activeToolName: 'edit_file',
      activeToolTarget: 'packages/core/src/tui/render-workers.ts',
      toolCallCount: 1,
      structured: true,
    })
    expect(formatWorkerLiveActivity(acc.snapshot(), { colorEnabled: true })).toEqual({
      text: '▸ edit_file packages/core/src/tui/render-workers.ts',
      kind: 'running_tool',
    })

    acc.push([
      {
        type: 'tool_result',
        toolCallId: 't1',
        toolName: 'edit_file',
        summary: '1 line · 20B',
        statsLabel: '1 line · 20B',
        isError: false,
        isJsonBlob: false,
      },
      { type: 'usage', tokensIn: 8400, tokensOut: 1600, costUsd: 0.05 },
      { type: 'usage', tokensIn: 4000, tokensOut: 400, costUsd: 0.03 },
    ])

    const doneSnap = acc.snapshot()
    expect(doneSnap.activeToolName).toBeUndefined()
    expect(doneSnap.lastActivity).toBe('✓ edit_file packages/core/src/tui/render-workers.ts')
    expect(doneSnap.tokensIn).toBe(12_400)
    expect(doneSnap.tokensOut).toBe(2_000)
    expect(doneSnap.costUsd).toBeCloseTo(0.08, 4)

    expect(formatWorkerUsageSummary(doneSnap, { colorEnabled: true })).toBe('12k↑ 2k↓ · $0.08')
    expect(formatWorkerUsageSummary(doneSnap, { compact: true, colorEnabled: true })).toBe(
      '12k↑ 2k↓',
    )
    expect(formatWorkerUsageSummary(doneSnap, { colorEnabled: false })).toBe('12k/2k tok · $0.08')
    expect(formatCompactTokenCount(950)).toBe('950')
    expect(formatCompactTokenCount(1_450)).toBe('1.5k')
    expect(formatCompactTokenCount(1_250_000)).toBe('1.3M')

    // Raw-only custom_templates telemetry fallback
    const rawTelemetry = deriveWorkerTelemetry([
      { type: 'raw_line', text: 'Compiling custom template target...' },
    ])
    expect(rawTelemetry.structured).toBeUndefined()
    expect(rawTelemetry.lastActivity).toBe('Compiling custom template target...')
    expect(formatWorkerLiveActivity(rawTelemetry, { colorEnabled: false })).toEqual({
      text: 'Compiling custom template target...',
      kind: 'step',
    })
  })
})
