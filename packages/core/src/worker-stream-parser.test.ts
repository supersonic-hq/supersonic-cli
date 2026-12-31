import { describe, expect, it } from 'vitest'
import {
  NdjsonLineSplitter,
  createWorkerStreamParser,
  type WorkerStreamEvent,
} from './worker-stream-parser'
import { MAX_STORED_TOOL_OUTPUT_CHARS } from './worker-stream-summary'

function parseNdjsonLines(
  agent: string,
  lines: readonly string[],
): {
  events: WorkerStreamEvent[]
  sessionId: string | undefined
} {
  const parser = createWorkerStreamParser(agent)
  const events = parser.pushChunk(`${lines.join('\n')}\n`)
  events.push(...parser.flush())
  return { events, sessionId: parser.sessionId }
}

describe('NdjsonLineSplitter', () => {
  it('splits strictly on LF, strips optional CR, and preserves U+2028/U+2029 inside JSON strings', () => {
    const splitter = new NdjsonLineSplitter()
    const jsonWithUnicodeSeparators = JSON.stringify({
      type: 'text',
      text: 'before\u2028middle\u2029after',
    })
    const lines = splitter.push(`${jsonWithUnicodeSeparators}\r\n{"type":"done"}\npartial`)
    expect(lines).toEqual([jsonWithUnicodeSeparators, '{"type":"done"}'])
    expect(splitter.hasPendingPartialLine).toBe(true)
    expect(splitter.flush()).toEqual(['partial'])
    expect(splitter.hasPendingPartialLine).toBe(false)
  })

  it('decodes multi-byte UTF-8 characters split across raw Buffer boundaries', () => {
    const splitter = new NdjsonLineSplitter()
    const full = Buffer.from('{"text":"Supersonic 🚀 日本語"}\n', 'utf8')
    const splitPoint = full.indexOf(0xf0) + 2 // split right inside 🚀
    expect(splitter.push(full.subarray(0, splitPoint))).toEqual([])
    expect(splitter.push(full.subarray(splitPoint))).toEqual(['{"text":"Supersonic 🚀 日本語"}'])
  })
})

describe('createWorkerStreamParser — all 5 official agents + custom_templates', () => {
  it('parses claude-code stream-json events, tool pairing, cost deltas, errors, and session_id', () => {
    const { events, sessionId } = parseNdjsonLines('claude-code', [
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'claude-sess-001',
        mcp_servers: [{ name: 'supersonic', status: 'connected' }],
      }),
      JSON.stringify({
        type: 'stream_event',
        session_id: 'claude-sess-001',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Checking ' } },
      }),
      JSON.stringify({
        type: 'stream_event',
        session_id: 'claude-sess-001',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'files.' } },
      }),
      JSON.stringify({
        type: 'assistant',
        session_id: 'claude-sess-001',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking files.' },
            {
              type: 'tool_use',
              id: 'toolu_01',
              name: 'Bash',
              input: { command: 'bun run test' },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        session_id: 'claude-sess-001',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_01',
              content: [{ type: 'text', text: '12 passed\n' }],
              is_error: false,
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        session_id: 'claude-sess-001',
        result: 'All tests passed.',
        usage: { input_tokens: 1200, output_tokens: 340 },
        total_cost_usd: 0.042,
      }),
    ])

    expect(sessionId).toBe('claude-sess-001')
    expect(events.filter((e) => e.type === 'session')).toHaveLength(1)
    expect(events.filter((e) => e.type === 'text').map((e) => e.text)).toEqual([
      'Checking ',
      'files.',
    ])

    const toolCall = events.find((e) => e.type === 'tool_call')
    expect(toolCall).toMatchObject({
      type: 'tool_call',
      toolCallId: 'toolu_01',
      toolName: 'Bash',
      target: 'bun run test',
      summary: 'Bash bun run test',
    })

    const toolResult = events.find((e) => e.type === 'tool_result')
    expect(toolResult).toMatchObject({
      type: 'tool_result',
      toolCallId: 'toolu_01',
      toolName: 'Bash',
      isError: false,
      toolOutput: '12 passed\n',
    })

    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      type: 'usage',
      tokensIn: 1200,
      tokensOut: 340,
      costUsd: 0.042,
    })
    expect(events.find((e) => e.type === 'turn_complete')).toMatchObject({
      type: 'turn_complete',
      text: 'All tests passed.',
    })
  })

  it('parses claude-code failed MCP server init and error results', () => {
    const { events } = parseNdjsonLines('claude-code', [
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'claude-err-1',
        mcp_servers: [{ name: 'supersonic', status: 'failed' }],
      }),
      JSON.stringify({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        errors: ['Permission denied', 'Stopped'],
      }),
    ])

    const errors = events.filter((e) => e.type === 'error')
    expect(errors).toHaveLength(2)
    expect(errors[0]?.message).toContain('MCP server failed to connect')
    expect(errors[1]?.message).toBe('Permission denied; Stopped')
  })

  it('parses codex exec --json events, thread_id capture, tool pairing, and usage', () => {
    const { events, sessionId } = parseNdjsonLines('codex', [
      JSON.stringify({
        type: 'thread.started',
        thread_id: '0199a213-81c0-7800-8aa1-bbab2a035a53',
      }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({
        type: 'item.started',
        item: {
          id: 'item_cmd_1',
          type: 'command_execution',
          command: 'git status --short',
          status: 'in_progress',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_cmd_1',
          type: 'command_execution',
          command: 'git status --short',
          aggregated_output: 'M packages/core/src/agent-clients.ts\n',
          exit_code: 0,
          status: 'completed',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_mcp_1',
          type: 'mcp_tool_call',
          server: 'supersonic',
          tool: 'claim',
          arguments: { task_id: 'task-425' },
          status: 'failed',
          error: { message: 'task_locked' },
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_msg_1',
          type: 'agent_message',
          text: 'Task is already claimed; exiting cleanly.',
        },
      }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 900, output_tokens: 120 },
      }),
    ])

    expect(sessionId).toBe('0199a213-81c0-7800-8aa1-bbab2a035a53')
    expect(events.find((e) => e.type === 'session')).toMatchObject({
      type: 'session',
      sessionId: '0199a213-81c0-7800-8aa1-bbab2a035a53',
    })

    const toolCalls = events.filter((e) => e.type === 'tool_call')
    expect(toolCalls).toHaveLength(2)
    expect(toolCalls[0]).toMatchObject({
      toolCallId: 'item_cmd_1',
      toolName: 'command_execution',
      target: 'git status --short',
    })
    expect(toolCalls[1]).toMatchObject({
      toolCallId: 'item_mcp_1',
      toolName: 'supersonic/claim',
      target: 'task-425',
    })

    const toolResults = events.filter((e) => e.type === 'tool_result')
    expect(toolResults).toHaveLength(2)
    expect(toolResults[0]).toMatchObject({
      toolCallId: 'item_cmd_1',
      toolName: 'command_execution',
      isError: false,
    })
    expect(toolResults[1]).toMatchObject({
      toolCallId: 'item_mcp_1',
      toolName: 'supersonic/claim',
      isError: true,
      summary: 'task_locked',
    })

    expect(events.find((e) => e.type === 'text')).toMatchObject({
      text: 'Task is already claimed; exiting cleanly.',
    })
    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      tokensIn: 900,
      tokensOut: 120,
    })
    expect(events.find((e) => e.type === 'turn_complete')).toMatchObject({
      text: 'Task is already claimed; exiting cleanly.',
    })
  })

  it('parses antigravity stream-json init, step_update tool pairing, deltas, and result usage', () => {
    const { events, sessionId } = parseNdjsonLines('antigravity', [
      JSON.stringify({ event: 'init', conversation_id: 'agy-conv-777' }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 1,
          step_type: 'tool',
          state: 'ACTIVE',
          tool_name: 'read_file',
          tool_info: {
            name: 'read_file',
            parameters: { Path: '/repo/README.md', StartLine: 1, EndLine: 20 },
          },
        },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 1,
          step_type: 'tool',
          state: 'DONE',
          tool_info: {
            output: '# Supersonic CLI\n',
          },
          usage: { input_tokens: 400, output_tokens: 80 },
        },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 2,
          step_type: 'agent_response',
          state: 'ACTIVE',
          text_delta: 'Done reading README.',
        },
      }),
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'agy-conv-777',
          status: 'SUCCESS',
          response: 'Done reading README.',
          usage: { input_tokens: 550, output_tokens: 110, cost_usd: 0.015 },
        },
      }),
    ])

    expect(sessionId).toBe('agy-conv-777')
    expect(events.filter((e) => e.type === 'session')).toHaveLength(1)
    expect(events.find((e) => e.type === 'tool_call')).toMatchObject({
      toolCallId: 'step-1',
      toolName: 'read_file',
      target: '/repo/README.md:L1-L20',
    })
    expect(events.find((e) => e.type === 'tool_result')).toMatchObject({
      toolCallId: 'step-1',
      toolName: 'read_file',
      isError: false,
      toolOutput: '# Supersonic CLI\n',
    })
    expect(events.filter((e) => e.type === 'text').map((e) => e.text)).toEqual([
      'Done reading README.',
    ])
    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      tokensIn: 550,
      tokensOut: 110,
      costUsd: 0.015,
    })
    expect(events.find((e) => e.type === 'turn_complete')).toMatchObject({
      text: 'Done reading README.',
    })
  })

  it('parses pi --mode json session header, text deltas, tool execution, usage, and agent_settled', () => {
    const { events, sessionId } = parseNdjsonLines('pi', [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: '512681de-641e-423c-bac1-c4d392f3531c',
        timestamp: '2026-12-31T14:59:09.067Z',
        cwd: '/repo',
      }),
      JSON.stringify({ type: 'agent_start' }),
      JSON.stringify({ type: 'message_start', message: { role: 'assistant', content: [] } }),
      JSON.stringify({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Running ' },
      }),
      JSON.stringify({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'lint.' },
      }),
      JSON.stringify({
        type: 'tool_execution_start',
        toolCallId: 'call_pi_1',
        toolName: 'bash',
        args: { command: 'bun run lint' },
      }),
      JSON.stringify({
        type: 'tool_execution_end',
        toolCallId: 'call_pi_1',
        toolName: 'bash',
        result: { content: [{ type: 'text', text: '0 warnings, 0 errors\n' }] },
        isError: false,
      }),
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Running lint.' }],
          stopReason: 'stop',
          usage: { input: 800, output: 150, cost: { total: 0.012 } },
        },
      }),
      JSON.stringify({ type: 'agent_settled', aborted: false }),
    ])

    expect(sessionId).toBe('512681de-641e-423c-bac1-c4d392f3531c')
    expect(events.filter((e) => e.type === 'text').map((e) => e.text)).toEqual([
      'Running ',
      'lint.',
    ])
    expect(events.find((e) => e.type === 'tool_call')).toMatchObject({
      toolCallId: 'call_pi_1',
      toolName: 'bash',
      target: 'bun run lint',
    })
    expect(events.find((e) => e.type === 'tool_result')).toMatchObject({
      toolCallId: 'call_pi_1',
      toolName: 'bash',
      isError: false,
      toolOutput: '0 warnings, 0 errors\n',
    })
    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      tokensIn: 800,
      tokensOut: 150,
      costUsd: 0.012,
    })
    expect(events.find((e) => e.type === 'turn_complete')).toMatchObject({
      text: 'Running lint.',
    })
  })

  it('parses opencode run --format json sessionID, tool_use lifecycle, text, step_finish, and errors', () => {
    const { events, sessionId } = parseNdjsonLines('opencode', [
      JSON.stringify({
        type: 'step_start',
        sessionID: 'ses_opencode_900',
      }),
      JSON.stringify({
        type: 'tool_use',
        sessionID: 'ses_opencode_900',
        part: {
          id: 'prt_1',
          tool: 'edit',
          state: {
            status: 'running',
            input: { filePath: 'packages/core/src/agent-clients.ts' },
          },
        },
      }),
      JSON.stringify({
        type: 'tool_use',
        sessionID: 'ses_opencode_900',
        part: {
          id: 'prt_1',
          tool: 'edit',
          state: {
            status: 'completed',
            input: { filePath: 'packages/core/src/agent-clients.ts' },
            output: 'Updated file successfully',
          },
        },
      }),
      JSON.stringify({
        type: 'text',
        sessionID: 'ses_opencode_900',
        part: { text: 'Updated all presets.' },
      }),
      JSON.stringify({
        type: 'step_finish',
        sessionID: 'ses_opencode_900',
        part: {
          reason: 'stop',
          cost: 0.008,
          tokens: { input: 620, output: 95 },
        },
      }),
    ])

    expect(sessionId).toBe('ses_opencode_900')
    expect(events.filter((e) => e.type === 'session')).toHaveLength(1)
    expect(events.filter((e) => e.type === 'tool_call')).toHaveLength(1)
    expect(events.find((e) => e.type === 'tool_call')).toMatchObject({
      toolCallId: 'prt_1',
      toolName: 'edit',
      target: 'packages/core/src/agent-clients.ts',
    })
    expect(events.find((e) => e.type === 'tool_result')).toMatchObject({
      toolCallId: 'prt_1',
      toolName: 'edit',
      isError: false,
      toolOutput: 'Updated file successfully',
    })
    expect(events.find((e) => e.type === 'text')).toMatchObject({
      text: 'Updated all presets.',
    })
    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      tokensIn: 620,
      tokensOut: 95,
      costUsd: 0.008,
    })
    expect(events.find((e) => e.type === 'turn_complete')).toBeDefined()
  })

  it('falls back cleanly to raw_line for stderr, non-JSON lines, and custom_templates, and bounds huge tool outputs', () => {
    const officialParser = createWorkerStreamParser('codex')
    expect(officialParser.structured).toBe(true)

    const mixed = officialParser.pushChunk(
      [
        'Warning: stderr diagnostic line',
        '[1, 2, 3]',
        '{"unrecognized_stderr_blob": true}',
        JSON.stringify({ type: 'thread.started', thread_id: 'thr-42' }),
        JSON.stringify({
          type: 'item.completed',
          item: {
            id: 'huge_cmd',
            type: 'command_execution',
            command: 'cat huge.log',
            aggregated_output: 'x'.repeat(MAX_STORED_TOOL_OUTPUT_CHARS + 500),
            exit_code: 0,
            status: 'completed',
          },
        }),
      ].join('\n') + '\n',
    )

    expect(mixed.filter((e) => e.type === 'raw_line').map((e) => e.text)).toEqual([
      'Warning: stderr diagnostic line',
      '[1, 2, 3]',
      '{"unrecognized_stderr_blob": true}',
    ])
    expect(officialParser.sessionId).toBe('thr-42')
    const hugeResult = mixed.find((e) => e.type === 'tool_result')
    expect(hugeResult?.toolOutput?.length).toBeLessThan(MAX_STORED_TOOL_OUTPUT_CHARS + 80)

    const customParser = createWorkerStreamParser('my-custom-agent')
    expect(customParser.structured).toBe(false)
    const customEvents = customParser.pushChunk(
      '{"type":"thread.started","thread_id":"ignored"}\nplain output line\n',
    )
    expect(customParser.sessionId).toBeUndefined()
    expect(customEvents).toEqual([
      { type: 'raw_line', text: '{"type":"thread.started","thread_id":"ignored"}' },
      { type: 'raw_line', text: 'plain output line' },
    ])
  })
})
