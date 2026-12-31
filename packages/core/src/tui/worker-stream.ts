import type { WorkerStreamEvent } from '../worker-stream-parser'
import {
  summarizeErrorMessage,
  summarizeToolCallTarget,
  summarizeToolOutput,
} from '../worker-stream-summary'
import type { CockpitWorkerTelemetry } from './types'

export const DEFAULT_MAX_STREAM_EVENTS = 2_000

export type WorkerStreamBlock =
  | {
      readonly kind: 'assistant_markdown'
      readonly id: string
      readonly turnNumber: number
      readonly markdown: string
    }
  | {
      readonly kind: 'tool_card'
      readonly id: string
      readonly status: 'running' | 'done' | 'error'
      readonly toolCallId?: string
      readonly toolName: string
      readonly target?: string
      readonly toolArgs?: unknown
      readonly resultSummary?: string
      readonly toolOutput?: string
      readonly toolOutputIsJson?: boolean
      readonly errorText?: string
    }
  | {
      readonly kind: 'error_card'
      readonly id: string
      readonly message: string
    }
  | {
      readonly kind: 'raw_lines'
      readonly id: string
      readonly lines: readonly string[]
    }

interface MutableAssistantMarkdownBlock {
  readonly kind: 'assistant_markdown'
  readonly id: string
  readonly turnNumber: number
  markdown: string
}

interface MutableToolCardBlock {
  readonly kind: 'tool_card'
  readonly id: string
  status: 'running' | 'done' | 'error'
  readonly toolCallId?: string
  readonly toolName: string
  readonly target?: string
  readonly toolArgs?: unknown
  resultSummary?: string
  toolOutput?: string
  toolOutputIsJson?: boolean
  errorText?: string
}

interface MutableRawLinesBlock {
  readonly kind: 'raw_lines'
  readonly id: string
  readonly lines: string[]
}

type MutableWorkerStreamBlock =
  | MutableAssistantMarkdownBlock
  | MutableToolCardBlock
  | MutableRawLinesBlock
  | Extract<WorkerStreamBlock, { readonly kind: 'error_card' }>

interface OpenToolEntry {
  readonly toolCallId?: string
  readonly toolName: string
  readonly target?: string
}

function findMatchingOpenIndex(
  openCalls: readonly { readonly toolCallId?: string; readonly toolName: string }[],
  matcher: { readonly toolCallId?: string; readonly toolName?: string },
): number {
  const resultCallId =
    matcher.toolCallId !== undefined && matcher.toolCallId.length > 0
      ? matcher.toolCallId
      : undefined
  if (resultCallId !== undefined) {
    for (let i = openCalls.length - 1; i >= 0; i -= 1) {
      if (openCalls[i]?.toolCallId === resultCallId) {
        return i
      }
    }
    // Never pair a tool_result with an explicit toolCallId onto an unrelated open call.
    return -1
  }

  const normalizedName = matcher.toolName?.trim()
  if (normalizedName !== undefined && normalizedName.length > 0) {
    let anyNameMatch = -1
    for (let i = openCalls.length - 1; i >= 0; i -= 1) {
      const candidate = openCalls[i]
      if (candidate !== undefined && candidate.toolName === normalizedName) {
        if (candidate.toolCallId === undefined || candidate.toolCallId.length === 0) {
          return i
        }
        if (anyNameMatch === -1) {
          anyNameMatch = i
        }
      }
    }
    return anyNameMatch
  }

  for (let i = openCalls.length - 1; i >= 0; i -= 1) {
    const candidate = openCalls[i]
    if (
      candidate !== undefined &&
      (candidate.toolCallId === undefined || candidate.toolCallId.length === 0)
    ) {
      return i
    }
  }
  return -1
}

function parseToolNameAndTarget(
  event: Extract<WorkerStreamEvent, { readonly type: 'tool_call' }>,
): { readonly toolName: string; readonly target?: string } {
  const explicitName = event.toolName?.trim()
  if (explicitName && explicitName.length > 0) {
    const target = event.target?.trim() || summarizeToolCallTarget(explicitName, event.toolArgs)
    return {
      toolName: explicitName,
      ...(target && target.length > 0 ? { target } : {}),
    }
  }
  const summary = event.summary.trim()
  const spaceIdx = summary.search(/\s/)
  if (spaceIdx === -1) {
    return { toolName: summary.length > 0 ? summary : 'tool' }
  }
  const toolName = summary.slice(0, spaceIdx)
  const target = event.target?.trim() || summary.slice(spaceIdx + 1).trim()
  return {
    toolName: toolName.length > 0 ? toolName : 'tool',
    ...(target.length > 0 ? { target } : {}),
  }
}

/**
 * Coalesces `WorkerStreamEvent` streams into structured render blocks:
 * `assistant_markdown`, paired `tool_card` (`running` / `done` / `error`),
 * `error_card`, and `raw_lines` fallback blocks for `custom_templates` / stderr.
 */
export function buildWorkerStreamBlocks(events: readonly WorkerStreamEvent[]): WorkerStreamBlock[] {
  const blocks: MutableWorkerStreamBlock[] = []
  const openCalls: MutableToolCardBlock[] = []
  let turnNumber = 0
  let nextBlockSeq = 0

  const nextId = (prefix: string): string => {
    nextBlockSeq += 1
    return `${prefix}-${String(nextBlockSeq)}`
  }

  for (const event of events) {
    switch (event.type) {
      case 'session':
      case 'usage':
        break

      case 'turn_complete': {
        turnNumber += 1
        break
      }

      case 'text': {
        if (event.text.length === 0) {
          break
        }
        const last = blocks[blocks.length - 1]
        if (last?.kind === 'assistant_markdown' && last.turnNumber === turnNumber) {
          if (event.delta === true) {
            last.markdown += event.text
          } else if (
            last.markdown.length > 0 &&
            !last.markdown.endsWith('\n') &&
            !event.text.startsWith('\n')
          ) {
            last.markdown += `\n\n${event.text}`
          } else {
            last.markdown += event.text
          }
        } else {
          blocks.push({
            kind: 'assistant_markdown',
            id: nextId('md'),
            turnNumber,
            markdown: event.text,
          })
        }
        break
      }

      case 'tool_call': {
        const parsed = parseToolNameAndTarget(event)
        const card: MutableToolCardBlock = {
          kind: 'tool_card',
          id: nextId('tool'),
          status: 'running',
          ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
          toolName: parsed.toolName,
          ...(parsed.target !== undefined ? { target: parsed.target } : {}),
          ...(event.toolArgs !== undefined ? { toolArgs: event.toolArgs } : {}),
        }
        blocks.push(card)
        openCalls.push(card)
        break
      }

      case 'tool_result': {
        const isError = event.isError
        const fallbackSummary =
          event.statsLabel.length > 0
            ? event.statsLabel
            : summarizeToolOutput(event.toolOutput, isError).statsLabel
        const errorText = isError
          ? summarizeErrorMessage(event.summary || event.toolOutput || 'Tool execution failed', {
              maxChars: 240,
            })
          : undefined

        const matchIndex = findMatchingOpenIndex(openCalls, {
          ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
          ...(event.toolName !== undefined ? { toolName: event.toolName } : {}),
        })

        if (matchIndex !== -1) {
          const matched = openCalls[matchIndex]
          openCalls.splice(matchIndex, 1)
          if (matched !== undefined) {
            matched.status = isError ? 'error' : 'done'
            matched.resultSummary = fallbackSummary
            if (event.toolOutput !== undefined) {
              matched.toolOutput = event.toolOutput
            }
            matched.toolOutputIsJson = event.isJsonBlob
            if (errorText !== undefined) {
              matched.errorText = errorText
            }
            break
          }
        }

        blocks.push({
          kind: 'tool_card',
          id: nextId('tool'),
          status: isError ? 'error' : 'done',
          ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
          toolName: event.toolName?.trim() || 'tool',
          resultSummary: fallbackSummary,
          ...(event.toolOutput !== undefined ? { toolOutput: event.toolOutput } : {}),
          toolOutputIsJson: event.isJsonBlob,
          ...(errorText !== undefined ? { errorText } : {}),
        })
        break
      }

      case 'error': {
        blocks.push({
          kind: 'error_card',
          id: nextId('err'),
          message: summarizeErrorMessage(event.message, { maxChars: 280 }),
        })
        break
      }

      case 'raw_line': {
        const last = blocks[blocks.length - 1]
        if (last?.kind === 'raw_lines') {
          last.lines.push(event.text)
        } else {
          blocks.push({
            kind: 'raw_lines',
            id: nextId('raw'),
            lines: [event.text],
          })
        }
        break
      }
    }
  }

  return blocks.filter(
    (block) => block.kind !== 'assistant_markdown' || block.markdown.trim().length > 0,
  )
}

/**
 * Appends incoming `WorkerStreamEvent`s onto a bounded immutable event array,
 * coalescing consecutive streaming `text` deltas so long assistant turns stay
 * compact in memory.
 */
export function appendCoalescedStreamEvents(
  existing: readonly WorkerStreamEvent[],
  incoming: readonly WorkerStreamEvent[],
  maxEvents = DEFAULT_MAX_STREAM_EVENTS,
): WorkerStreamEvent[] {
  if (incoming.length === 0) {
    return [...existing]
  }
  const next = [...existing]
  for (const event of incoming) {
    const last = next[next.length - 1]
    if (
      event.type === 'text' &&
      event.delta === true &&
      last?.type === 'text' &&
      last.delta === true
    ) {
      next[next.length - 1] = {
        type: 'text',
        text: `${last.text}${event.text}`,
        delta: true,
      }
      continue
    }
    next.push(event)
  }
  if (next.length > maxEvents) {
    return next.slice(next.length - maxEvents)
  }
  return next
}

function summarizeAssistantSnippet(text: string): string | undefined {
  const lines = text.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cleaned = (lines[i] ?? '')
      .replace(/^#+\s*/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/[`*_~]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleaned.length > 0) {
      return cleaned.length > 80 ? `${cleaned.slice(0, 79).trimEnd()}…` : cleaned
    }
  }
  return undefined
}

export interface WorkerStreamTelemetryAccumulator {
  push(events: readonly WorkerStreamEvent[]): boolean
  snapshot(): CockpitWorkerTelemetry
  reset(): void
}

function telemetryEqual(a: CockpitWorkerTelemetry, b: CockpitWorkerTelemetry): boolean {
  return (
    a.activeToolName === b.activeToolName &&
    a.activeToolTarget === b.activeToolTarget &&
    a.lastActivity === b.lastActivity &&
    a.lastError === b.lastError &&
    a.toolCallCount === b.toolCallCount &&
    a.tokensIn === b.tokensIn &&
    a.tokensOut === b.tokensOut &&
    a.costUsd === b.costUsd &&
    a.structured === b.structured
  )
}

/**
 * Stateful O(1)-memory accumulator that extracts live row telemetry
 * (active running tool, last step, error, tool count, cumulative token/cost usage)
 * from incremental `WorkerStreamEvent` batches.
 */
export function createWorkerStreamTelemetryAccumulator(): WorkerStreamTelemetryAccumulator {
  const openTools: OpenToolEntry[] = []
  let lastActivity: string | undefined
  let lastError: string | undefined
  let toolCallCount = 0
  let tokensIn: number | undefined
  let tokensOut: number | undefined
  let costUsd: number | undefined
  let structured = false
  let pendingAssistantText = ''
  let lastSnapshot: CockpitWorkerTelemetry = { toolCallCount: 0 }

  const buildSnapshot = (): CockpitWorkerTelemetry => {
    const active = openTools[openTools.length - 1]
    return {
      ...(active !== undefined ? { activeToolName: active.toolName } : {}),
      ...(active?.target !== undefined ? { activeToolTarget: active.target } : {}),
      ...(lastActivity !== undefined ? { lastActivity } : {}),
      ...(lastError !== undefined ? { lastError } : {}),
      toolCallCount,
      ...(tokensIn !== undefined ? { tokensIn } : {}),
      ...(tokensOut !== undefined ? { tokensOut } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(structured ? { structured: true } : {}),
    }
  }

  const push = (events: readonly WorkerStreamEvent[]): boolean => {
    if (events.length === 0) {
      return false
    }
    for (const event of events) {
      if (event.type !== 'raw_line') {
        structured = true
      }
      switch (event.type) {
        case 'session':
          break

        case 'text': {
          if (event.delta === true) {
            pendingAssistantText = `${pendingAssistantText}${event.text}`.slice(-512)
          } else {
            pendingAssistantText = event.text.slice(-512)
          }
          const snippet = summarizeAssistantSnippet(pendingAssistantText)
          if (snippet !== undefined) {
            lastActivity = snippet
          }
          break
        }

        case 'tool_call': {
          pendingAssistantText = ''
          toolCallCount += 1
          const parsed = parseToolNameAndTarget(event)
          openTools.push({
            ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
            toolName: parsed.toolName,
            ...(parsed.target !== undefined ? { target: parsed.target } : {}),
          })
          lastError = undefined
          break
        }

        case 'tool_result': {
          const matchIdx = findMatchingOpenIndex(openTools, {
            ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
            ...(event.toolName !== undefined ? { toolName: event.toolName } : {}),
          })
          let closedTool: OpenToolEntry | undefined
          if (matchIdx !== -1) {
            closedTool = openTools[matchIdx]
            openTools.splice(matchIdx, 1)
          }
          const toolName = closedTool?.toolName ?? event.toolName?.trim() ?? 'tool'
          const target = closedTool?.target
          if (event.isError) {
            const errMsg = summarizeErrorMessage(
              event.summary || event.toolOutput || `${toolName} failed`,
              { maxChars: 96 },
            )
            lastError = `${toolName}: ${errMsg}`
            lastActivity = `✕ ${lastError}`
          } else {
            lastActivity = target ? `✓ ${toolName} ${target}` : `✓ ${toolName}`
          }
          break
        }

        case 'usage': {
          if (event.tokensIn !== undefined && event.tokensIn >= 0) {
            tokensIn = (tokensIn ?? 0) + event.tokensIn
          }
          if (event.tokensOut !== undefined && event.tokensOut >= 0) {
            tokensOut = (tokensOut ?? 0) + event.tokensOut
          }
          if (event.costUsd !== undefined && event.costUsd >= 0) {
            costUsd = (costUsd ?? 0) + event.costUsd
          }
          break
        }

        case 'turn_complete': {
          pendingAssistantText = ''
          break
        }

        case 'error': {
          lastError = summarizeErrorMessage(event.message, { maxChars: 96 })
          lastActivity = `✕ ${lastError}`
          break
        }

        case 'raw_line': {
          if (!structured) {
            const cleaned = event.text.replace(/\s+/g, ' ').trim()
            if (cleaned.length > 0) {
              lastActivity = cleaned.length > 80 ? `${cleaned.slice(0, 79).trimEnd()}…` : cleaned
            }
          }
          break
        }
      }
    }

    const nextSnapshot = buildSnapshot()
    if (telemetryEqual(lastSnapshot, nextSnapshot)) {
      return false
    }
    lastSnapshot = nextSnapshot
    return true
  }

  return {
    push,
    snapshot: () => lastSnapshot,
    reset() {
      openTools.length = 0
      lastActivity = undefined
      lastError = undefined
      toolCallCount = 0
      tokensIn = undefined
      tokensOut = undefined
      costUsd = undefined
      structured = false
      pendingAssistantText = ''
      lastSnapshot = { toolCallCount: 0 }
    },
  }
}

export function deriveWorkerTelemetry(
  events: readonly WorkerStreamEvent[],
): CockpitWorkerTelemetry {
  const acc = createWorkerStreamTelemetryAccumulator()
  acc.push(events)
  return acc.snapshot()
}

export function formatCompactTokenCount(count: number): string {
  const safe = Math.max(0, Math.round(count))
  if (safe < 1_000) {
    return String(safe)
  }
  if (safe < 10_000) {
    const tenths = Math.round(safe / 100) / 10
    return `${tenths.toFixed(1).replace(/\.0$/, '')}k`
  }
  if (safe < 1_000_000) {
    return `${String(Math.round(safe / 1_000))}k`
  }
  const tenthsM = Math.round(safe / 100_000) / 10
  return `${tenthsM.toFixed(1).replace(/\.0$/, '')}M`
}

export function formatWorkerUsageSummary(
  telemetry: CockpitWorkerTelemetry | undefined,
  options?: { readonly compact?: boolean; readonly colorEnabled?: boolean },
): string | undefined {
  if (!telemetry) {
    return undefined
  }
  const tokensIn = telemetry.tokensIn
  const tokensOut = telemetry.tokensOut
  const costUsd = telemetry.costUsd
  const hasIn = tokensIn !== undefined && tokensIn > 0
  const hasOut = tokensOut !== undefined && tokensOut > 0
  const hasCost = costUsd !== undefined && costUsd > 0
  if (!hasIn && !hasOut && !hasCost) {
    return undefined
  }

  const compact = options?.compact === true
  const colorEnabled = options?.colorEnabled !== false
  const parts: string[] = []

  if (hasIn && hasOut) {
    const inStr = formatCompactTokenCount(tokensIn)
    const outStr = formatCompactTokenCount(tokensOut)
    parts.push(colorEnabled ? `${inStr}↑ ${outStr}↓` : `${inStr}/${outStr} tok`)
  } else if (hasIn) {
    parts.push(`${formatCompactTokenCount(tokensIn)} in`)
  } else if (hasOut) {
    parts.push(`${formatCompactTokenCount(tokensOut)} out`)
  }

  if (hasCost && (!compact || parts.length === 0)) {
    parts.push(costUsd < 0.01 ? `$${costUsd.toFixed(3)}` : `$${costUsd.toFixed(2)}`)
  }

  return parts.join(' · ')
}

export interface WorkerLiveActivityLabel {
  readonly text: string
  readonly kind: 'running_tool' | 'error' | 'step'
}

export function formatWorkerLiveActivity(
  telemetry: CockpitWorkerTelemetry | undefined,
  options?: { readonly colorEnabled?: boolean },
): WorkerLiveActivityLabel | undefined {
  if (!telemetry) {
    return undefined
  }
  const colorEnabled = options?.colorEnabled !== false
  if (telemetry.activeToolName) {
    const prefix = colorEnabled ? '▸' : '>'
    const target = telemetry.activeToolTarget ? ` ${telemetry.activeToolTarget}` : ''
    return {
      text: `${prefix} ${telemetry.activeToolName}${target}`,
      kind: 'running_tool',
    }
  }
  if (telemetry.lastError) {
    const prefix = colorEnabled ? '✕' : 'x'
    return {
      text: `${prefix} ${telemetry.lastError}`,
      kind: 'error',
    }
  }
  if (telemetry.lastActivity) {
    const normalized = colorEnabled
      ? telemetry.lastActivity
      : telemetry.lastActivity.replace(/^✓\s*/, '+ ').replace(/^✕\s*/, 'x ')
    return {
      text: normalized,
      kind: 'step',
    }
  }
  return undefined
}
