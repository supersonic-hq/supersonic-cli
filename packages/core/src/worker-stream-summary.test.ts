import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  MAX_STORED_TOOL_ARG_STRING_CHARS,
  MAX_STORED_TOOL_OUTPUT_CHARS,
  MAX_TOOL_TARGET_CHARS,
  extractToolOutputLines,
  formatByteSize,
  formatToolCallSummary,
  isHtmlErrorPayload,
  sanitizeToolArgsForStream,
  summarizeErrorMessage,
  summarizeToolCallTarget,
  summarizeToolOutput,
} from './worker-stream-summary'

describe('worker-stream-summary', () => {
  it('formats byte sizes cleanly across B, KB, and MB ranges', () => {
    expect(formatByteSize(-5)).toBe('0 B')
    expect(formatByteSize(512)).toBe('512 B')
    expect(formatByteSize(2_048)).toBe('2.0 KB')
    expect(formatByteSize(2 * 1024 * 1024)).toBe('2.0 MB')
  })

  it('detects HTML error pages and condenses them with HTTP status and Ray ID', () => {
    const html = `HTTP 403 Forbidden: <!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title><style>body{color:red}</style></head><body><h1>Sorry, you have been blocked</h1><p>You are unable to access api.example.com</p><footer>Cloudflare Ray ID: 9876abcd1234ef00-SJC</footer></body></html>`
    expect(isHtmlErrorPayload(html)).toBe(true)
    expect(isHtmlErrorPayload('plain error with <angle> brackets')).toBe(false)

    const summary = summarizeErrorMessage(html)
    expect(summary).toContain('403')
    expect(summary).toContain('Sorry, you have been blocked')
    expect(summary).toContain('Ray ID: 9876abcd1234ef00-SJC')
    expect(summary).not.toContain('<style>')
    expect(summary.length).toBeLessThanOrEqual(280)
  })

  it('summarizes plain and oversized error messages while preserving Request IDs', () => {
    expect(summarizeErrorMessage('   ')).toBe('')
    expect(summarizeErrorMessage('Rate limit\n  exceeded')).toBe('Rate limit exceeded')

    const longErr = `${'failure detail '.repeat(40)} Request ID: req_abc123456`
    const summarized = summarizeErrorMessage(longErr, { maxChars: 120 })
    expect(summarized.length).toBeLessThanOrEqual(120)
    expect(summarized).toContain('Request ID: req_abc123456')
  })

  it('summarizes tool call targets across coding tools and Supersonic MCP tools', () => {
    expect(
      summarizeToolCallTarget('read_file', {
        Path: '/repo/src/index.ts',
        StartLine: 10,
        EndLine: 40,
      }),
    ).toBe('/repo/src/index.ts:L10-L40')

    expect(summarizeToolCallTarget('read', { path: 'README.md', offset: 1, limit: 50 })).toBe(
      'README.md:L1+50',
    )

    expect(
      summarizeToolCallTarget('file_change', {
        changes: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }, { path: 'src/c.ts' }],
      }),
    ).toBe('src/a.ts (+2 more)')

    expect(
      summarizeToolCallTarget('command_execution', { command: 'bun run test --watch=false' }),
    ).toBe('bun run test --watch=false')

    expect(summarizeToolCallTarget('bash', { command: ['git', 'status', '--short'] })).toBe(
      'git status --short',
    )

    expect(
      summarizeToolCallTarget('grep', { pattern: 'sessionId', path: 'packages/core/src' }),
    ).toBe('"sessionId" in packages/core/src')

    expect(
      summarizeToolCallTarget('mcp__supersonic__handoff', {
        status: 'In review',
        role: 'reviewer',
      }),
    ).toBe('→ In review (reviewer)')

    expect(
      summarizeToolCallTarget('supersonic/handoff', {
        status: 'Waiting for human',
        assignee_handle: 'victor',
      }),
    ).toBe('→ Waiting for human (@victor)')

    expect(
      summarizeToolCallTarget('mcp__supersonic__read_task', {
        task_id: 'task-425',
        mode: 'resume',
      }),
    ).toBe('task-425 (resume)')

    expect(summarizeToolCallTarget('mcp__supersonic__claim', { role: 'developer' })).toBe(
      'role=developer',
    )

    expect(
      summarizeToolCallTarget('mcp__supersonic__checkpoint', {
        checkpoint: 'All unit tests green',
      }),
    ).toBe('All unit tests green')

    expect(summarizeToolCallTarget('mcp__supersonic__search_workspace', { query: 'NDJSON' })).toBe(
      '"NDJSON"',
    )

    const longCmd = 'x'.repeat(200)
    const truncated = summarizeToolCallTarget('bash', { command: longCmd })
    expect(truncated?.length).toBe(MAX_TOOL_TARGET_CHARS)
    expect(truncated?.endsWith('…')).toBe(true)

    expect(formatToolCallSummary('bash', { command: 'ls -la' })).toBe('bash ls -la')
    expect(formatToolCallSummary(undefined, undefined, 'custom fallback')).toBe('custom fallback')
    expect(formatToolCallSummary(undefined, undefined)).toBe('tool_call')
  })

  it('bounds nested tool args strings, array lengths, object keys, and recursion depth', () => {
    const bigContent = 'a'.repeat(MAX_STORED_TOOL_ARG_STRING_CHARS + 100)
    const sanitized = sanitizeToolArgsForStream({
      path: 'src/big.ts',
      content: bigContent,
      items: Array.from({ length: 12 }, (_, idx) => ({ nested: { deep: idx } })),
      extra1: 1,
      extra2: 2,
      extra3: 3,
      extra4: 4,
      extra5: 5,
      extra6: 6,
      extra7: 7,
      extra8: 8,
      extra9: 9,
    })

    const record = z.record(z.string(), z.unknown()).parse(sanitized)
    expect(Object.keys(record)).toHaveLength(10)
    const contentVal = record['content']
    expect(typeof contentVal).toBe('string')
    if (typeof contentVal === 'string') {
      expect(contentVal.length).toBe(MAX_STORED_TOOL_ARG_STRING_CHARS)
      expect(contentVal.endsWith('…')).toBe(true)
    }
    const items = record['items']
    expect(Array.isArray(items)).toBe(true)
    if (Array.isArray(items)) {
      expect(items).toHaveLength(8)
      expect(items[0]).toEqual('{…}')
    }
  })

  it('summarizes tool output with ANSI stripping, JSON blob detection, error formatting, and 4KB cap', () => {
    expect(summarizeToolOutput(undefined, false)).toEqual({
      summary: 'empty',
      statsLabel: 'empty',
      lineCount: 0,
      byteLength: 0,
      isJsonBlob: false,
    })

    expect(summarizeToolOutput('', true).summary).toBe('Tool failed with no output')

    const ansiOut = '\x1b[32mPASS\x1b[0m src/a.test.ts\r\n\x1b[32mPASS\x1b[0m src/b.test.ts\r\n'
    const ansiSummary = summarizeToolOutput(ansiOut, false)
    expect(ansiSummary.lineCount).toBe(2)
    expect(ansiSummary.isJsonBlob).toBe(false)
    expect(ansiSummary.boundedOutput).toBe('PASS src/a.test.ts\nPASS src/b.test.ts\n')

    const jsonSummary = summarizeToolOutput('{"ok":true,"count":3}\n', false)
    expect(jsonSummary.isJsonBlob).toBe(true)
    expect(extractToolOutputLines(jsonSummary.boundedOutput, 5).lines).toEqual([])
    expect(
      extractToolOutputLines(jsonSummary.boundedOutput, 5, { allowJsonBlob: true }).lines,
    ).toEqual(['{"ok":true,"count":3}'])

    const huge = 'line-of-output\n'.repeat(500)
    const hugeSummary = summarizeToolOutput(huge, false)
    expect(hugeSummary.lineCount).toBe(500)
    expect(hugeSummary.boundedOutput!.length).toBeLessThan(MAX_STORED_TOOL_OUTPUT_CHARS + 80)
    expect(hugeSummary.boundedOutput).toContain('500 lines')

    const preview = extractToolOutputLines('one\n\ntwo\nthree\nfour\n', 2)
    expect(preview).toEqual({ lines: ['one', 'two'], truncatedCount: 2 })

    const errSummary = summarizeToolOutput('Command failed with exit code 127', true)
    expect(errSummary.statsLabel).toMatch(/^ERROR · 1 line/)
    expect(errSummary.summary).toBe('Command failed with exit code 127')

    // Strips OSC escape sequences (BEL and ST terminated) and decodes numeric/named HTML entities
    const oscOut = '\x1b]8;;https://gosupersonic.sh\x07Supersonic\x1b]8;;\x1b\\ ok\rline2'
    expect(summarizeToolOutput(oscOut, false).boundedOutput).toBe('Supersonic ok\nline2')

    const entityHtml =
      '<!doctype html><html><body><h2>Gateway &amp; Proxy &#x2014; &#50;02</h2><p>Upstream unavailable</p></body></html>'
    const entitySummary = summarizeErrorMessage(entityHtml)
    expect(entitySummary).toContain('Gateway & Proxy')
    expect(entitySummary).toContain('Upstream unavailable')

    // Generic record fallback + string/array toolArgs
    expect(summarizeToolCallTarget('custom_tool', { limit: 10, recursive: true, tag: 'v1' })).toBe(
      'limit=10 recursive=true',
    )
    expect(summarizeToolCallTarget('custom_tool', 'plain target arg')).toBe('plain target arg')
    expect(summarizeToolCallTarget('custom_tool', ['a.ts'])).toBe('a.ts')
  })
})
