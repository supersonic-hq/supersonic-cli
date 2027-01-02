import { describe, expect, it } from 'vitest'
import { createGrokRecordParser } from './worker-stream-grok'
import { createWorkerStreamParser, type WorkerStreamEvent } from './worker-stream-parser'

function parseGrokLines(lines: readonly string[]): {
  events: WorkerStreamEvent[]
  sessionId: string | undefined
} {
  const parser = createWorkerStreamParser('grok')
  const events: WorkerStreamEvent[] = []
  for (const line of lines) {
    events.push(...parser.pushChunk(`${line}\n`))
  }
  events.push(...parser.flush())
  return { events, sessionId: parser.sessionId }
}

describe('worker-stream-grok (Grok CLI NDJSON stream parser)', () => {
  it('parses live grok --output-format stream-json session, assistant text, typed & function tool calls, errors, and camelCase usage', () => {
    const sid = '257f188c-c2ac-4608-b278-7965f9c51a48'
    const globCallId = 'call-800fec67-0\nfc_6ff06dea_0'
    const readOkCallId = 'call-0d6fc8ca-1\nfc_bc86da40_0'
    const readErrCallId = 'call-60576d0c-2\nfc_e9e73acc_1'
    const shellCallId = 'call-3b7f3fd5-3\nfc_f321d26e_0'
    const shellDenyCallId = 'call-ecfba379-4\nfc_33760e41_0'
    const editCallId = 'call-339fa75a-5\nfc_0d26ce1d_0'

    const lines = [
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        apiKeySource: 'login',
        cwd: '/tmp/worktree',
        session_id: sid,
        model: 'grok-4.7',
        permissionMode: 'default',
      }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'Inspect and update a.txt' }] },
        session_id: sid,
      }),
      JSON.stringify({
        type: 'thinking',
        subtype: 'delta',
        text: 'Let me inspect',
        session_id: sid,
      }),
      JSON.stringify({ type: 'thinking', subtype: 'completed', session_id: sid }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'I will check `a.txt` and run a shell check.' }],
        },
        session_id: sid,
      }),
      JSON.stringify({
        type: 'tool_call',
        subtype: 'started',
        call_id: globCallId,
        tool_call: {
          function: { name: 'glob', arguments: '{"target_directory":"a.txt"}' },
          startedAtMs: '1798875112474',
        },
        session_id: sid,
      }),
      JSON.stringify({
        type: 'tool_call',
        subtype: 'completed',
        call_id: globCallId,
        tool_call: {
          function: {
            name: 'glob',
            arguments: '{"target_directory":"a.txt"}',
            result: {
              success: { type: 'ListDir', Content: { content: 'a.txt', absolute_root_path: '' } },
            },
          },
          startedAtMs: '1798875112474',
          completedAtMs: '1798875112519',
        },
        session_id: sid,
      }),
      JSON.stringify({
        type: 'tool_call',
        subtype: 'started',
        call_id: shellCallId,
        tool_call: {
          shellToolCall: {
            args: { command: "bash -c 'echo hello-shell'", description: 'Run echo' },
          },
        },
        session_id: sid,
      }),
      JSON.stringify({
        type: 'tool_call',
        subtype: 'completed',
        call_id: shellCallId,
        tool_call: {
          shellToolCall: {
            args: { command: "bash -c 'echo hello-shell'" },
            result: {
              success: {
                command: "bash -c 'echo hello-shell'",
                stdout: 'hello-shell\n',
                outputTruncated: false,
              },
            },
          },
        },
        session_id: sid,
      }),
      JSON.stringify({
        type: 'tool_call',
        subtype: 'started',
        call_id: readOkCallId,
        tool_call: { readToolCall: { args: { path: '/tmp/worktree/a.txt' } } },
        session_id: sid,
      }),
      JSON.stringify({
        type: 'tool_call',
        subtype: 'completed',
        call_id: readOkCallId,
        tool_call: {
          readToolCall: {
            args: { path: '/tmp/worktree/a.txt' },
            result: { success: { content: 'hello\n', totalLines: 1, path: '/tmp/worktree/a.txt' } },
          },
        },
        session_id: sid,
      }),
      JSON.stringify({
        type: 'tool_call',
        subtype: 'started',
        call_id: readErrCallId,
        tool_call: { readToolCall: { args: { path: '/tmp/worktree/missing.txt' } } },
        session_id: sid,
      }),
      JSON.stringify({
        type: 'tool_call',
        subtype: 'completed',
        call_id: readErrCallId,
        tool_call: {
          readToolCall: {
            args: { path: '/tmp/worktree/missing.txt' },
            result: { error: { errorMessage: 'File not found' } },
          },
        },
        session_id: sid,
      }),
      JSON.stringify({
        type: 'tool_call',
        subtype: 'started',
        call_id: editCallId,
        tool_call: {
          function: {
            name: 'search_replace',
            arguments:
              '{"file_path":"/tmp/worktree/a.txt","old_string":"hello","new_string":"hello\\nworld"}',
          },
        },
        session_id: sid,
      }),
      JSON.stringify({
        type: 'tool_call',
        subtype: 'completed',
        call_id: editCallId,
        tool_call: {
          function: {
            name: 'search_replace',
            arguments: '{"file_path":"/tmp/worktree/a.txt"}',
            result: {
              success: {
                type: 'SearchReplace',
                EditsApplied: {
                  tool_output_for_prompt_concise: 'The file /tmp/worktree/a.txt has been updated.',
                },
              },
            },
          },
        },
        session_id: sid,
      }),
      JSON.stringify({
        type: 'tool_call',
        subtype: 'completed',
        call_id: shellDenyCallId,
        tool_call: {
          shellToolCall: {
            args: { command: 'rm -f temp.txt' },
            result: {
              spawnError: {
                command: 'rm -f temp.txt',
                error:
                  'No one can approve this action in a non-interactive session, so it was not run.',
              },
            },
          },
        },
        session_id: sid,
      }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'DONE' }] },
        session_id: sid,
      }),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        duration_ms: 6753,
        is_error: false,
        result: 'DONE',
        session_id: sid,
        usage: {
          inputTokens: 14202,
          outputTokens: 154,
          cacheReadTokens: 51712,
          cacheWriteTokens: 0,
          reasoningTokens: 58,
        },
      }),
    ]

    const { events, sessionId } = parseGrokLines(lines)
    expect(sessionId).toBe(sid)

    // Session emitted once
    expect(events.filter((e) => e.type === 'session')).toEqual([
      expect.objectContaining({ type: 'session', sessionId: sid }),
    ])

    // No raw_line noise from thinking or user echo
    expect(events.filter((e) => e.type === 'raw_line')).toEqual([])

    // Assistant text events
    const textEvents = events.filter((e) => e.type === 'text')
    expect(textEvents.map((e) => e.text)).toEqual([
      'I will check `a.txt` and run a shell check.',
      'DONE',
    ])

    // Tool calls paired and formatted with targets
    const toolCalls = events.filter((e) => e.type === 'tool_call')
    expect(toolCalls.map((e) => ({ name: e.toolName, target: e.target }))).toEqual([
      { name: 'glob', target: 'a.txt' },
      { name: 'shell', target: "bash -c 'echo hello-shell'" },
      { name: 'read_file', target: '/tmp/worktree/a.txt' },
      { name: 'read_file', target: '/tmp/worktree/missing.txt' },
      { name: 'search_replace', target: '/tmp/worktree/a.txt' },
      { name: 'shell', target: 'rm -f temp.txt' },
    ])

    // Tool results including success summaries and errors (File not found + spawnError)
    const toolResults = events.filter((e) => e.type === 'tool_result')
    expect(toolResults).toHaveLength(6)
    expect(toolResults[0]).toMatchObject({ toolName: 'glob', isError: false, toolOutput: 'a.txt' })
    expect(toolResults[1]).toMatchObject({
      toolName: 'shell',
      isError: false,
      toolOutput: 'hello-shell\n',
    })
    expect(toolResults[2]).toMatchObject({
      toolName: 'read_file',
      isError: false,
      toolOutput: 'hello\n',
    })
    expect(toolResults[3]).toMatchObject({
      toolName: 'read_file',
      isError: true,
      summary: 'File not found',
    })
    expect(toolResults[4]).toMatchObject({
      toolName: 'search_replace',
      isError: false,
      toolOutput: 'The file /tmp/worktree/a.txt has been updated.',
    })
    expect(toolResults[5]).toMatchObject({
      toolName: 'shell',
      isError: true,
      summary: 'No one can approve this action in a non-interactive session, so it was not run.',
    })

    // Usage and turn_complete
    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      tokensIn: 14202,
      tokensOut: 154,
    })
    expect(events.find((e) => e.type === 'turn_complete')).toMatchObject({
      text: 'DONE',
    })
  })

  it('parses grok --output-format streaming-json text deltas, tool_call/tool_call_update, usage, and end sessionId', () => {
    const sid = 'c7c8b3c1-9382-4f94-bb9f-50a23bf7361c'
    const callId = 'call-14d3c206-0'
    const lines = [
      JSON.stringify({ type: 'available_commands', tools: ['run_terminal_command'], commands: [] }),
      JSON.stringify({ type: 'thought', data: 'Thinking...' }),
      JSON.stringify({ type: 'text', data: 'Running ' }),
      JSON.stringify({ type: 'text', data: 'now.' }),
      JSON.stringify({
        type: 'usage',
        usage: { input_tokens: 0, output_tokens: 0 },
      }),
      JSON.stringify({
        type: 'tool_call',
        toolCallId: callId,
        title: 'run_terminal_command',
        kind: 'execute',
        status: 'pending',
        toolName: 'run_terminal_command',
        rawInput: { command: 'echo hi', description: 'Run echo hi' },
      }),
      JSON.stringify({
        type: 'tool_call_update',
        toolCallId: callId,
        status: 'in_progress',
        content: [],
        rawOutput: null,
      }),
      JSON.stringify({
        type: 'tool_call_update',
        toolCallId: callId,
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'hi\n' } }],
        rawOutput: { type: 'Bash', output_for_prompt: 'hi\n', exit_code: 0 },
      }),
      JSON.stringify({ type: 'text', data: ' OK' }),
      JSON.stringify({
        type: 'usage',
        usage: { input_tokens: 13990, output_tokens: 84 },
      }),
      JSON.stringify({
        type: 'end',
        stopReason: 'end_turn',
        sessionId: sid,
        usage: { input_tokens: 13990, output_tokens: 84 },
      }),
    ]

    const { events, sessionId } = parseGrokLines(lines)
    expect(sessionId).toBe(sid)
    expect(
      events.filter((e) => e.type === 'text').map((e) => ({ text: e.text, delta: e.delta })),
    ).toEqual([
      { text: 'Running ', delta: true },
      { text: 'now.', delta: true },
      { text: ' OK', delta: true },
    ])
    expect(events.filter((e) => e.type === 'tool_call')).toEqual([
      expect.objectContaining({
        toolCallId: callId,
        toolName: 'run_terminal_command',
        target: 'echo hi',
      }),
    ])
    expect(events.filter((e) => e.type === 'tool_result')).toEqual([
      expect.objectContaining({
        toolCallId: callId,
        toolName: 'run_terminal_command',
        toolOutput: 'hi\n',
        isError: false,
      }),
    ])
    // Zero-placeholder usage skipped and end does not duplicate already-emitted usage
    expect(events.filter((e) => e.type === 'usage')).toEqual([
      expect.objectContaining({ tokensIn: 13990, tokensOut: 84 }),
    ])
    expect(events.find((e) => e.type === 'turn_complete')).toMatchObject({
      text: 'Running now. OK',
    })
  })

  it('handles partial chunk boundaries, MCP tool calls, error events, cost deltas, and reset()', () => {
    const parser = createWorkerStreamParser('grok')
    const line1 = JSON.stringify({
      type: 'system',
      subtype: 'init',
      session_id: 'grok-ses-err',
      mcp_servers: [{ name: 'supersonic', status: 'failed' }],
    })
    const line2 = JSON.stringify({
      type: 'tool_call',
      subtype: 'completed',
      call_id: 'mcp-1',
      tool_call: {
        mcpToolCall: {
          server: 'supersonic',
          toolName: 'read_task',
          args: { task_id: 'task-449', mode: 'resume' },
          result: { success: 'ok' },
        },
      },
    })
    const line3 = JSON.stringify({
      type: 'result',
      subtype: 'error_max_turns',
      is_error: true,
      result: 'Reached max turns',
      total_cost_usd: 0.04,
      session_id: 'grok-ses-err',
    })
    const line4 = JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Recovered',
      total_cost_usd: 0.07,
      session_id: 'grok-ses-err',
    })

    const combined = `${line1}\n${line2}\n${line3}\n${line4}`
    const mid = Math.floor(combined.length / 2)
    const events: WorkerStreamEvent[] = [
      ...parser.pushChunk(combined.slice(0, mid)),
      ...parser.pushChunk(combined.slice(mid)),
      ...parser.flush(),
    ]

    expect(parser.sessionId).toBe('grok-ses-err')
    expect(events.find((e) => e.type === 'tool_call')).toMatchObject({
      toolName: 'supersonic/read_task',
      target: 'task-449 (resume)',
    })
    expect(events.filter((e) => e.type === 'error').map((e) => e.message)).toEqual([
      expect.stringContaining('grok MCP server failed to connect'),
      'Reached max turns',
    ])
    const usages = events.filter((e) => e.type === 'usage')
    expect(usages).toHaveLength(2)
    expect(usages[0]?.costUsd).toBeCloseTo(0.04)
    expect(usages[1]?.costUsd).toBeCloseTo(0.03)
    expect(events.find((e) => e.type === 'text')).toMatchObject({ text: 'Recovered' })

    // Direct parser error & reset behavior
    const direct = createGrokRecordParser()
    const directEvents: WorkerStreamEvent[] = []
    direct.parseRecord({ type: 'error', message: 'rate limit exceeded' }, '{}', (e) =>
      directEvents.push(e),
    )
    direct.parseRecord({ not_a_type: true }, '{"not_a_type":true}', (e) => directEvents.push(e))
    expect(directEvents[0]).toMatchObject({ type: 'error', message: 'rate limit exceeded' })
    expect(directEvents[1]).toEqual({ type: 'raw_line', text: '{"not_a_type":true}' })

    parser.reset()
    expect(parser.sessionId).toBeUndefined()
  })

  it('handles grok stream-json retry events mid-turn without dropping prior tool state or duplicating text', () => {
    const sid = 'a71f72b0-991a-45e0-88e1-61f322001234'
    const callId = 'call-retry-1'
    const lines = [
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        apiKeySource: 'login',
        cwd: '/tmp/worktree',
        session_id: sid,
        model: 'grok-4.7',
        permissionMode: 'default',
      }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Checking files...' }] },
        session_id: sid,
      }),
      JSON.stringify({
        type: 'tool_call',
        subtype: 'started',
        call_id: callId,
        tool_call: { readToolCall: { args: { path: '/tmp/worktree/a.txt' } } },
        session_id: sid,
      }),
      // Live grok 2.0.31 retry wire format:
      // {"type":"retry","subtype":"starting","attempt":1,"is_resume":false,"session_id":"...","timestamp_ms":...}
      JSON.stringify({
        type: 'retry',
        subtype: 'starting',
        attempt: 1,
        is_resume: false,
        session_id: sid,
        timestamp_ms: 1798875120000,
      }),
      // Retry with an explicit reason/error detail
      JSON.stringify({
        type: 'retry',
        subtype: 'starting',
        attempt: 2,
        is_resume: false,
        error: 'HTTP 429 overloaded',
        session_id: sid,
        timestamp_ms: 1798875125000,
      }),
      // Completed tool call after retry should pair with earlier started call (not re-announce tool_call)
      JSON.stringify({
        type: 'tool_call',
        subtype: 'completed',
        call_id: callId,
        tool_call: {
          readToolCall: {
            args: { path: '/tmp/worktree/a.txt' },
            result: { success: { content: 'ok\n', totalLines: 1, path: '/tmp/worktree/a.txt' } },
          },
        },
        session_id: sid,
      }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Recovered and done.' }] },
        session_id: sid,
      }),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        duration_ms: 9120,
        is_error: false,
        result: 'Checking files...Recovered and done.',
        session_id: sid,
        usage: { inputTokens: 1200, outputTokens: 45 },
      }),
    ]

    const { events, sessionId } = parseGrokLines(lines)
    expect(sessionId).toBe(sid)
    expect(events.filter((e) => e.type === 'session')).toHaveLength(1)
    expect(events.filter((e) => e.type === 'raw_line')).toEqual([])

    const errorEvents = events.filter((e) => e.type === 'error')
    expect(errorEvents.map((e) => e.message)).toEqual([
      'grok retrying model call (attempt 1)',
      'grok retrying model call (attempt 2): HTTP 429 overloaded',
    ])

    // Tool call announced once; completed result paired after retry
    expect(events.filter((e) => e.type === 'tool_call')).toHaveLength(1)
    expect(events.filter((e) => e.type === 'tool_result')).toEqual([
      expect.objectContaining({
        toolCallId: callId,
        toolName: 'read_file',
        toolOutput: 'ok\n',
        isError: false,
      }),
    ])

    // Assistant text not duplicated by result line
    expect(events.filter((e) => e.type === 'text').map((e) => e.text)).toEqual([
      'Checking files...',
      'Recovered and done.',
    ])
    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      tokensIn: 1200,
      tokensOut: 45,
    })
    expect(events.find((e) => e.type === 'turn_complete')).toMatchObject({
      text: 'Checking files...Recovered and done.',
    })

    // Edge cases: retry without attempt and with non-starting subtype
    const edgeEvents = parseGrokLines([
      JSON.stringify({ type: 'retry', subtype: 'backoff', reason: 'transient socket reset' }),
      JSON.stringify({ type: 'retry' }),
    ]).events
    expect(edgeEvents.filter((e) => e.type === 'error').map((e) => e.message)).toEqual([
      'grok retrying model call (backoff): transient socket reset',
      'grok retrying model call',
    ])
  })
})
