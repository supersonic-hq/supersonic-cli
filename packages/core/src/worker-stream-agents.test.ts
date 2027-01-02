import { describe, expect, it } from 'vitest'
import {
  createAntigravityRecordParser,
  createClaudeRecordParser,
  createCodexRecordParser,
  createOpenCodeRecordParser,
  createPiRecordParser,
  createRecordParserForOfficialAgent,
} from './worker-stream-agents'
import type { WorkerStreamEvent } from './worker-stream-parser'

describe('worker-stream-agents record parsers', () => {
  it('resets parser state cleanly across turns and sessions', () => {
    const claude = createClaudeRecordParser()
    const events: WorkerStreamEvent[] = []
    claude.parseRecord({ type: 'result', session_id: 's1', total_cost_usd: 0.05 }, '{}', (e) =>
      events.push(e),
    )
    claude.parseRecord({ type: 'result', session_id: 's1', total_cost_usd: 0.08 }, '{}', (e) =>
      events.push(e),
    )
    const usageEvents = events.filter((e) => e.type === 'usage')
    expect(usageEvents).toHaveLength(2)
    expect(usageEvents[0]?.costUsd).toBeCloseTo(0.05)
    expect(usageEvents[1]?.costUsd).toBeCloseTo(0.03)

    claude.reset()
    expect(claude.sessionId).toBeUndefined()
  })

  it('handles codex file_change, turn.failed, and error records', () => {
    const codex = createCodexRecordParser()
    const events: WorkerStreamEvent[] = []
    codex.parseRecord(
      {
        type: 'item.completed',
        item: {
          id: 'fc-1',
          type: 'file_change',
          changes: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }],
          status: 'completed',
        },
      },
      '{}',
      (e) => events.push(e),
    )
    codex.parseRecord({ type: 'turn.failed', error: { message: 'rate limited' } }, '{}', (e) =>
      events.push(e),
    )
    codex.parseRecord({ type: 'error', message: 'stream closed' }, '{}', (e) => events.push(e))

    expect(events.find((e) => e.type === 'tool_call')).toMatchObject({
      toolName: 'file_change',
      target: 'src/a.ts (+1 more)',
    })
    expect(events.filter((e) => e.type === 'error').map((e) => e.message)).toEqual([
      'rate limited',
      'stream closed',
    ])
    expect(events.some((e) => e.type === 'turn_complete')).toBe(true)
  })

  it('handles antigravity error results, step usage fallback, and tool errors', () => {
    const agy = createAntigravityRecordParser()
    const events: WorkerStreamEvent[] = []
    agy.parseRecord(
      {
        event: 'step_update',
        step_update: {
          step_index: 3,
          step_type: 'tool',
          state: 'DONE',
          tool_name: 'run_command',
          tool_info: {
            call_id: 'call-3',
            parameters: { CommandLine: 'false' },
            error: { message: 'exit status 1' },
          },
          usage: { input_tokens: 200, output_tokens: 50 },
        },
      },
      '{}',
      (e) => events.push(e),
    )
    agy.parseRecord(
      {
        event: 'result',
        result: { conversation_id: 'conv-err', status: 'ERROR', error: 'aborted by user' },
      },
      '{}',
      (e) => events.push(e),
    )

    expect(agy.sessionId).toBe('conv-err')
    expect(events.find((e) => e.type === 'tool_result')).toMatchObject({
      toolCallId: 'call-3',
      isError: true,
      summary: 'exit status 1',
    })
    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      tokensIn: 200,
      tokensOut: 50,
    })
    expect(events.find((e) => e.type === 'error')?.message).toBe('aborted by user')
  })

  it('handles pi error events, RPC get_state session capture, and opencode error payloads', () => {
    const pi = createPiRecordParser()
    const piEvents: WorkerStreamEvent[] = []
    pi.parseRecord(
      { type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-rpc-1' } },
      '{}',
      (e) => piEvents.push(e),
    )
    pi.parseRecord(
      { type: 'auto_retry_end', success: false, finalError: '529 overloaded' },
      '{}',
      (e) => piEvents.push(e),
    )
    pi.parseRecord({ type: 'compaction_end', errorMessage: 'compaction failed' }, '{}', (e) =>
      piEvents.push(e),
    )
    pi.parseRecord({ type: 'extension_error', error: 'hook threw' }, '{}', (e) => piEvents.push(e))
    expect(pi.sessionId).toBe('pi-rpc-1')
    expect(piEvents.filter((e) => e.type === 'error').map((e) => e.message)).toEqual([
      '529 overloaded',
      'compaction failed',
      'hook threw',
    ])

    const oc = createOpenCodeRecordParser()
    const ocEvents: WorkerStreamEvent[] = []
    oc.parseRecord({ type: 'error', error: { data: { message: 'provider timeout' } } }, '{}', (e) =>
      ocEvents.push(e),
    )
    expect(ocEvents.find((e) => e.type === 'error')?.message).toBe('provider timeout')

    // Factory covers all 6 official agents
    for (const id of ['claude-code', 'codex', 'antigravity', 'pi', 'opencode', 'grok'] as const) {
      expect(createRecordParserForOfficialAgent(id).sessionId).toBeUndefined()
    }
  })
})
