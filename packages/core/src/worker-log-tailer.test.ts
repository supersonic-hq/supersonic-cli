import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createWorkerLogTailer,
  extractWorkerSessionIdFromLog,
  readWorkerLogEvents,
} from './worker-log-tailer'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-log-tailer-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('worker-log-tailer', () => {
  it('handles missing log files gracefully until the worker creates the file', () => {
    const dir = makeTempDir()
    const logPath = join(dir, 'missing.log')
    const tailer = createWorkerLogTailer({ agent: 'codex', logPath })

    expect(tailer.structured).toBe(true)
    expect(tailer.poll()).toEqual({
      events: [],
      rawLines: [],
      bytesRead: 0,
      byteOffset: 0,
      truncated: false,
    })

    writeFileSync(
      logPath,
      `${JSON.stringify({ type: 'thread.started', thread_id: 'thr-new-1' })}\n`,
      'utf8',
    )
    const second = tailer.poll()
    expect(second.sessionId).toBe('thr-new-1')
    expect(second.bytesRead).toBeGreaterThan(0)
    expect(second.events).toHaveLength(1)
    expect(second.events[0]).toMatchObject({ type: 'session', sessionId: 'thr-new-1' })
  })

  it('tails incrementally across partial lines and multi-byte UTF-8 boundaries without duplicating events', () => {
    const dir = makeTempDir()
    const logPath = join(dir, 'ENG-425-run1.log')
    const tailer = createWorkerLogTailer({ agent: 'antigravity', logPath, chunkBytes: 1024 })

    const line1 = JSON.stringify({ event: 'init', conversation_id: 'agy-conv-42' })
    const line2 = JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 1,
        step_type: 'agent_response',
        state: 'ACTIVE',
        text_delta: 'Hello 🚀 world',
      },
    })
    const line2Buf = Buffer.from(`${line2}\n`, 'utf8')
    const emojiOffset = line2Buf.indexOf(0xf0) + 2

    writeFileSync(
      logPath,
      Buffer.concat([Buffer.from(`${line1}\n`, 'utf8'), line2Buf.subarray(0, emojiOffset)]),
    )
    const poll1 = tailer.poll()
    expect(poll1.sessionId).toBe('agy-conv-42')
    expect(poll1.events.map((e) => e.type)).toEqual(['session'])
    expect(poll1.rawLines).toEqual([line1])
    expect(tailer.hasPendingPartialLine).toBe(true)

    // No new bytes yet -> zero events emitted
    const pollIdle = tailer.poll()
    expect(pollIdle.bytesRead).toBe(0)
    expect(pollIdle.events).toEqual([])

    // Append remaining bytes of line2 + a trailing partial line without newline
    const line3 = JSON.stringify({
      event: 'result',
      result: { conversation_id: 'agy-conv-42', status: 'SUCCESS', response: 'Hello 🚀 world' },
    })
    appendFileSync(
      logPath,
      Buffer.concat([line2Buf.subarray(emojiOffset), Buffer.from(line3, 'utf8')]),
    )

    const poll2 = tailer.poll()
    expect(poll2.events).toHaveLength(1)
    expect(poll2.events[0]).toMatchObject({ type: 'text', text: 'Hello 🚀 world' })
    expect(poll2.rawLines).toEqual([line2])
    expect(tailer.hasPendingPartialLine).toBe(true)

    // Worker exits without trailing newline -> flush parses final line
    const flushed = tailer.flush()
    expect(flushed.events).toHaveLength(1)
    expect(flushed.events[0]).toMatchObject({ type: 'turn_complete', text: 'Hello 🚀 world' })
    expect(flushed.rawLines).toEqual([line3])
    expect(tailer.hasPendingPartialLine).toBe(false)
  })

  it('detects file truncation/recreation and resets byte offset and parser state cleanly', () => {
    const dir = makeTempDir()
    const logPath = join(dir, 'truncated.log')
    const tailer = createWorkerLogTailer({ agent: 'opencode', logPath })

    writeFileSync(
      logPath,
      [
        JSON.stringify({ type: 'step_start', sessionID: 'ses_old' }),
        JSON.stringify({ type: 'text', sessionID: 'ses_old', part: { text: 'a'.repeat(200) } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const first = tailer.poll()
    expect(first.sessionId).toBe('ses_old')
    expect(first.truncated).toBe(false)

    // Overwrite file with a shorter log
    writeFileSync(
      logPath,
      `${JSON.stringify({ type: 'step_start', sessionID: 'ses_fresh' })}\n`,
      'utf8',
    )
    const second = tailer.poll()
    expect(second.truncated).toBe(true)
    expect(second.sessionId).toBe('ses_fresh')
    expect(second.events).toHaveLength(1)
    expect(second.events[0]).toMatchObject({ type: 'session', sessionId: 'ses_fresh' })
  })

  it('supports one-shot readWorkerLogEvents (reopening TUI after restart) and extractWorkerSessionIdFromLog across all 6 official agents + custom', () => {
    const dir = makeTempDir()

    const fixtures: Array<{ agent: string; line: string; expectedSessionId?: string }> = [
      {
        agent: 'claude-code',
        line: JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-uuid-1' }),
        expectedSessionId: 'claude-uuid-1',
      },
      {
        agent: 'codex',
        line: JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-2' }),
        expectedSessionId: 'codex-thread-2',
      },
      {
        agent: 'antigravity',
        line: JSON.stringify({ event: 'init', conversation_id: 'agy-conv-3' }),
        expectedSessionId: 'agy-conv-3',
      },
      {
        agent: 'pi',
        line: JSON.stringify({ type: 'session', version: 3, id: 'pi-sess-4' }),
        expectedSessionId: 'pi-sess-4',
      },
      {
        agent: 'opencode',
        line: JSON.stringify({ type: 'step_start', sessionID: 'opencode-ses-5' }),
        expectedSessionId: 'opencode-ses-5',
      },
      {
        agent: 'grok',
        line: JSON.stringify({ type: 'system', subtype: 'init', session_id: 'grok-uuid-6' }),
        expectedSessionId: 'grok-uuid-6',
      },
      {
        agent: 'custom-bot',
        line: JSON.stringify({ type: 'thread.started', thread_id: 'should-ignore' }),
      },
    ]

    for (const fixture of fixtures) {
      const logPath = join(dir, `${fixture.agent}.log`)
      // Omit trailing newline to verify flushPartial works for finished logs
      writeFileSync(logPath, fixture.line, 'utf8')
      expect(extractWorkerSessionIdFromLog(fixture.agent, logPath)).toBe(fixture.expectedSessionId)

      const snapshot = readWorkerLogEvents(fixture.agent, logPath, { flushPartial: true })
      expect(snapshot.sessionId).toBe(fixture.expectedSessionId)
      if (fixture.expectedSessionId) {
        expect(snapshot.events[0]).toMatchObject({
          type: 'session',
          sessionId: fixture.expectedSessionId,
        })
      } else {
        expect(snapshot.events[0]).toEqual({ type: 'raw_line', text: fixture.line })
      }
    }
  })
})
