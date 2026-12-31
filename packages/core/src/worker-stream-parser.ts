import { StringDecoder } from 'node:string_decoder'
import { OFFICIAL_MCP_CLIENTS, type OfficialMcpClientId } from './agent-clients'
import { createRecordParserForOfficialAgent } from './worker-stream-agents'
import {
  formatToolCallSummary,
  sanitizeToolArgsForStream,
  summarizeErrorMessage,
  summarizeToolCallTarget,
  summarizeToolOutput,
} from './worker-stream-summary'

export type WorkerStreamEvent =
  | {
      readonly type: 'session'
      readonly sessionId: string
      readonly raw?: unknown
    }
  | {
      readonly type: 'text'
      readonly text: string
      readonly delta?: boolean
      readonly raw?: unknown
    }
  | {
      readonly type: 'tool_call'
      readonly toolCallId?: string
      readonly toolName?: string
      readonly toolArgs?: unknown
      readonly target?: string
      readonly summary: string
      readonly raw?: unknown
    }
  | {
      readonly type: 'tool_result'
      readonly toolCallId?: string
      readonly toolName?: string
      readonly toolOutput?: string
      readonly summary: string
      readonly statsLabel: string
      readonly isError: boolean
      readonly isJsonBlob: boolean
      readonly raw?: unknown
    }
  | {
      readonly type: 'usage'
      readonly tokensIn?: number
      readonly tokensOut?: number
      readonly costUsd?: number
      readonly raw?: unknown
    }
  | {
      readonly type: 'turn_complete'
      readonly text?: string
      readonly raw?: unknown
    }
  | {
      readonly type: 'error'
      readonly message: string
      readonly raw?: unknown
    }
  | {
      readonly type: 'raw_line'
      readonly text: string
    }

export type WorkerStreamEventType = WorkerStreamEvent['type']

export interface WorkerStreamParser {
  readonly agent: string
  readonly structured: boolean
  readonly sessionId: string | undefined
  readonly hasPendingPartialLine: boolean
  pushChunk(chunk: Buffer | string): WorkerStreamEvent[]
  parseLine(line: string): WorkerStreamEvent[]
  flush(): WorkerStreamEvent[]
  reset(): void
}

export interface AgentRecordParser {
  readonly sessionId: string | undefined
  parseRecord(
    record: Record<string, unknown>,
    rawLine: string,
    emit: (event: WorkerStreamEvent) => void,
  ): void
  reset(): void
}

export function isStreamRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function readStreamFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function buildStreamToolCallEvent(params: {
  readonly toolCallId?: string
  readonly toolName?: string
  readonly toolArgs?: unknown
  readonly raw?: unknown
}): Extract<WorkerStreamEvent, { readonly type: 'tool_call' }> {
  const target = summarizeToolCallTarget(params.toolName, params.toolArgs)
  const summary = formatToolCallSummary(params.toolName, params.toolArgs)
  const sanitizedArgs = sanitizeToolArgsForStream(params.toolArgs)
  return {
    type: 'tool_call',
    ...(params.toolCallId !== undefined ? { toolCallId: params.toolCallId } : {}),
    ...(params.toolName !== undefined ? { toolName: params.toolName } : {}),
    ...(sanitizedArgs !== undefined ? { toolArgs: sanitizedArgs } : {}),
    ...(target !== undefined ? { target } : {}),
    summary,
    ...(params.raw !== undefined ? { raw: params.raw } : {}),
  }
}

export function buildStreamToolResultEvent(params: {
  readonly toolCallId?: string
  readonly toolName?: string
  readonly toolOutput?: string
  readonly isError?: boolean
  readonly raw?: unknown
}): Extract<WorkerStreamEvent, { readonly type: 'tool_result' }> {
  const isError = params.isError === true
  const summarized = summarizeToolOutput(params.toolOutput, isError)
  return {
    type: 'tool_result',
    ...(params.toolCallId !== undefined ? { toolCallId: params.toolCallId } : {}),
    ...(params.toolName !== undefined ? { toolName: params.toolName } : {}),
    ...(summarized.boundedOutput !== undefined ? { toolOutput: summarized.boundedOutput } : {}),
    summary: summarized.summary,
    statsLabel: summarized.statsLabel,
    isError,
    isJsonBlob: summarized.isJsonBlob,
    ...(params.raw !== undefined ? { raw: params.raw } : {}),
  }
}

export function buildStreamErrorEvent(
  rawMessage: string,
  raw?: unknown,
): Extract<WorkerStreamEvent, { readonly type: 'error' }> {
  const message = summarizeErrorMessage(rawMessage) || 'Agent error'
  return {
    type: 'error',
    message,
    ...(raw !== undefined ? { raw } : {}),
  }
}

export function extractStreamContentBlockText(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }
  if (!Array.isArray(content)) {
    return ''
  }
  const parts: string[] = []
  for (const item of content) {
    if (isStreamRecord(item) && item['type'] === 'text' && typeof item['text'] === 'string') {
      parts.push(item['text'])
    }
  }
  return parts.join('')
}

export function stringifyStreamToolOutput(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value
  }
  if (value === undefined || value === null) {
    return undefined
  }
  if (Array.isArray(value)) {
    const text = extractStreamContentBlockText(value)
    if (text.length > 0) {
      return text
    }
    return value.length > 0 ? JSON.stringify(value) : undefined
  }
  if (isStreamRecord(value)) {
    if (typeof value['message'] === 'string') {
      return value['message']
    }
    const text = extractStreamContentBlockText(value['content'])
    if (text.length > 0) {
      return text
    }
    return JSON.stringify(value)
  }
  return undefined
}

export interface SessionIdTracker {
  readonly sessionId: string | undefined
  capture(candidate: unknown, raw: unknown, emit: (event: WorkerStreamEvent) => void): void
  reset(): void
}

export function createSessionIdTracker(): SessionIdTracker {
  let sessionId: string | undefined
  return {
    get sessionId() {
      return sessionId
    },
    capture(candidate, raw, emit) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        const normalized = candidate.trim()
        if (normalized !== sessionId) {
          sessionId = normalized
          emit({ type: 'session', sessionId: normalized, raw })
        }
      }
    },
    reset() {
      sessionId = undefined
    },
  }
}

function isOfficialAgent(agent: string): agent is OfficialMcpClientId {
  return (OFFICIAL_MCP_CLIENTS as readonly string[]).includes(agent)
}

function stripTrailingCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

/**
 * Strict LF-only NDJSON/JSONL record splitter.
 *
 * Splits exclusively on LF (`\n`), stripping an optional preceding CR (`\r`),
 * so Unicode U+2028 / U+2029 inside JSON string literals never break framing.
 */
export class NdjsonLineSplitter {
  private decoder = new StringDecoder('utf8')
  private buffer = ''

  get hasPendingPartialLine(): boolean {
    return this.buffer.length > 0
  }

  push(chunk: Buffer | string): string[] {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    return this.drainCompleteLines()
  }

  flush(): string[] {
    this.buffer += this.decoder.end()
    const lines = this.drainCompleteLines()
    if (this.buffer.length > 0) {
      const trailing = stripTrailingCr(this.buffer)
      this.buffer = ''
      if (trailing.length > 0) {
        lines.push(trailing)
      }
    }
    return lines
  }

  reset(): void {
    this.decoder = new StringDecoder('utf8')
    this.buffer = ''
  }

  private drainCompleteLines(): string[] {
    const lines: string[] = []
    let newlineIndex = this.buffer.indexOf('\n')
    while (newlineIndex !== -1) {
      const line = stripTrailingCr(this.buffer.slice(0, newlineIndex))
      this.buffer = this.buffer.slice(newlineIndex + 1)
      if (line.length > 0) {
        lines.push(line)
      }
      newlineIndex = this.buffer.indexOf('\n')
    }
    return lines
  }
}

export function createWorkerStreamParser(agent: string): WorkerStreamParser {
  const splitter = new NdjsonLineSplitter()
  const structured = isOfficialAgent(agent)
  const recordParser = structured ? createRecordParserForOfficialAgent(agent) : null

  const parseLine = (line: string): WorkerStreamEvent[] => {
    if (line.length === 0) {
      return []
    }
    if (recordParser === null) {
      return [{ type: 'raw_line', text: line }]
    }
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) {
      return [{ type: 'raw_line', text: line }]
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return [{ type: 'raw_line', text: line }]
    }
    if (!isStreamRecord(parsed)) {
      return [{ type: 'raw_line', text: line }]
    }
    const events: WorkerStreamEvent[] = []
    recordParser.parseRecord(parsed, line, (event) => {
      events.push(event)
    })
    return events
  }

  return {
    agent,
    structured,
    get sessionId() {
      return recordParser?.sessionId
    },
    get hasPendingPartialLine() {
      return splitter.hasPendingPartialLine
    },
    parseLine,
    pushChunk(chunk: Buffer | string): WorkerStreamEvent[] {
      const events: WorkerStreamEvent[] = []
      for (const line of splitter.push(chunk)) {
        events.push(...parseLine(line))
      }
      return events
    },
    flush(): WorkerStreamEvent[] {
      const events: WorkerStreamEvent[] = []
      for (const line of splitter.flush()) {
        events.push(...parseLine(line))
      }
      return events
    },
    reset(): void {
      splitter.reset()
      recordParser?.reset()
    },
  }
}
