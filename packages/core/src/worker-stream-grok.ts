import {
  buildStreamErrorEvent,
  buildStreamToolCallEvent,
  buildStreamToolResultEvent,
  createSessionIdTracker,
  extractStreamContentBlockText,
  isStreamRecord,
  readStreamFiniteNumber,
  stringifyStreamToolOutput,
  type AgentRecordParser,
  type WorkerStreamEvent,
} from './worker-stream-parser'

const WELL_KNOWN_TOOL_CALL_NAMES: Readonly<Record<string, string>> = {
  shellToolCall: 'shell',
  readToolCall: 'read_file',
  writeToolCall: 'write_file',
  editToolCall: 'edit_file',
  deleteToolCall: 'delete_file',
  grepToolCall: 'grep',
  globToolCall: 'glob',
  listDirToolCall: 'list_dir',
  lsToolCall: 'list_dir',
  webSearchToolCall: 'web_search',
  webFetchToolCall: 'web_fetch',
}

function camelToSnakeCase(input: string): string {
  return input
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .toLowerCase()
}

function parseMaybeJsonString(raw: unknown): unknown {
  if (typeof raw !== 'string') {
    return raw
  }
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return raw
  }
  try {
    return JSON.parse(trimmed)
  } catch {
    return raw
  }
}

function resolveGrokMcpToolName(wrapper: Record<string, unknown>, args: unknown): string {
  const argsRecord = isStreamRecord(args) ? args : undefined
  const server =
    (typeof wrapper['server'] === 'string' && wrapper['server']) ||
    (typeof argsRecord?.['server'] === 'string' && argsRecord['server']) ||
    undefined
  const tool =
    (typeof wrapper['toolName'] === 'string' && wrapper['toolName']) ||
    (typeof wrapper['name'] === 'string' && wrapper['name']) ||
    (typeof argsRecord?.['toolName'] === 'string' && argsRecord['toolName']) ||
    (typeof argsRecord?.['name'] === 'string' && argsRecord['name']) ||
    undefined
  if (server && tool) {
    return `${server}/${tool}`
  }
  return tool ?? 'mcp_tool_call'
}

interface ParsedGrokToolCallPayload {
  readonly toolName?: string
  readonly toolArgs?: unknown
  readonly resultObj?: Record<string, unknown>
}

function parseGrokToolCallPayload(
  toolCall: Record<string, unknown>,
): ParsedGrokToolCallPayload | undefined {
  if (isStreamRecord(toolCall['function'])) {
    const fn = toolCall['function']
    const toolName =
      typeof fn['name'] === 'string' && fn['name'].length > 0 ? fn['name'] : undefined
    const toolArgs = parseMaybeJsonString(fn['arguments'] ?? fn['args'] ?? fn['input'])
    const resultObj = isStreamRecord(fn['result']) ? fn['result'] : undefined
    return {
      ...(toolName !== undefined ? { toolName } : {}),
      ...(toolArgs !== undefined ? { toolArgs } : {}),
      ...(resultObj !== undefined ? { resultObj } : {}),
    }
  }

  for (const [key, value] of Object.entries(toolCall)) {
    if (!key.endsWith('ToolCall') || !isStreamRecord(value)) {
      continue
    }
    const toolArgs = parseMaybeJsonString(value['args'] ?? value['arguments'] ?? value['input'])
    const toolName =
      key === 'mcpToolCall'
        ? resolveGrokMcpToolName(value, toolArgs)
        : (WELL_KNOWN_TOOL_CALL_NAMES[key] ??
          camelToSnakeCase(key.slice(0, -'ToolCall'.length) || 'tool'))
    const resultObj = isStreamRecord(value['result']) ? value['result'] : undefined
    return {
      toolName,
      ...(toolArgs !== undefined ? { toolArgs } : {}),
      ...(resultObj !== undefined ? { resultObj } : {}),
    }
  }

  return undefined
}

function readErrorMessageFromValue(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) {
    return value
  }
  if (!isStreamRecord(value)) {
    return undefined
  }
  for (const key of ['errorMessage', 'message', 'error', 'reason']) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate.length > 0) {
      return candidate
    }
  }
  return stringifyStreamToolOutput(value)
}

function extractGrokToolResult(resultObj: Record<string, unknown> | undefined): {
  readonly isError: boolean
  readonly toolOutput?: string
} {
  if (!resultObj) {
    return { isError: false }
  }

  for (const errKey of ['error', 'spawnError', 'rejected', 'denied', 'failure', 'timeout']) {
    if (resultObj[errKey] !== undefined && resultObj[errKey] !== null) {
      const message = readErrorMessageFromValue(resultObj[errKey])
      return {
        isError: true,
        ...(message !== undefined ? { toolOutput: message } : {}),
      }
    }
  }

  const success = resultObj['success']
  if (success === undefined || success === null) {
    const fallbackOutput = stringifyStreamToolOutput(resultObj)
    return {
      isError: false,
      ...(fallbackOutput !== undefined ? { toolOutput: fallbackOutput } : {}),
    }
  }

  if (typeof success === 'string') {
    return { isError: false, toolOutput: success }
  }

  if (isStreamRecord(success)) {
    // Shell tool result: { command, stdout, stderr, exitCode / exit_code }
    const stdout = typeof success['stdout'] === 'string' ? success['stdout'] : undefined
    const stderr = typeof success['stderr'] === 'string' ? success['stderr'] : undefined
    const exitCode =
      readStreamFiniteNumber(success['exitCode']) ?? readStreamFiniteNumber(success['exit_code'])
    const isError = exitCode !== undefined && exitCode !== 0
    if (stdout !== undefined || stderr !== undefined) {
      const combined = [stdout, stderr].filter((part): part is string => Boolean(part)).join('\n')
      return {
        isError,
        ...(combined.length > 0 ? { toolOutput: combined } : {}),
      }
    }

    // Read tool result: { content, totalLines, path }
    if (typeof success['content'] === 'string') {
      return { isError: false, toolOutput: success['content'] }
    }

    // SearchReplace function result: { type: "SearchReplace", EditsApplied: { tool_output_for_prompt_concise, ... } }
    const editsApplied = isStreamRecord(success['EditsApplied'])
      ? success['EditsApplied']
      : undefined
    if (editsApplied) {
      const concise =
        (typeof editsApplied['tool_output_for_prompt_concise'] === 'string' &&
          editsApplied['tool_output_for_prompt_concise']) ||
        (typeof editsApplied['tool_output_for_prompt'] === 'string' &&
          editsApplied['tool_output_for_prompt']) ||
        undefined
      if (concise) {
        return { isError: false, toolOutput: concise }
      }
    }

    // ListDir/glob function result: { type: "ListDir", Content: { content } }
    const listContent = isStreamRecord(success['Content']) ? success['Content'] : undefined
    if (listContent && typeof listContent['content'] === 'string') {
      return { isError: false, toolOutput: listContent['content'] }
    }

    if (typeof success['output'] === 'string') {
      return { isError: false, toolOutput: success['output'] }
    }
  }

  const output = stringifyStreamToolOutput(success)
  return {
    isError: false,
    ...(output !== undefined ? { toolOutput: output } : {}),
  }
}

function extractStreamingJsonToolUpdateOutput(record: Record<string, unknown>): {
  readonly isError: boolean
  readonly toolOutput?: string
} {
  const status = typeof record['status'] === 'string' ? record['status'] : ''
  const rawOutput = isStreamRecord(record['rawOutput']) ? record['rawOutput'] : undefined
  const exitCode = readStreamFiniteNumber(rawOutput?.['exit_code'])
  const isError =
    status === 'failed' ||
    status === 'error' ||
    status === 'cancelled' ||
    (exitCode !== undefined && exitCode !== 0)

  if (typeof rawOutput?.['output_for_prompt'] === 'string') {
    return { isError, toolOutput: rawOutput['output_for_prompt'] }
  }
  if (typeof rawOutput?.['error'] === 'string') {
    return { isError: true, toolOutput: rawOutput['error'] }
  }

  const content = record['content']
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const item of content) {
      if (!isStreamRecord(item)) {
        continue
      }
      const nested = isStreamRecord(item['content']) ? item['content'] : item
      if (typeof nested['text'] === 'string' && nested['text'].length > 0) {
        parts.push(nested['text'])
      }
    }
    if (parts.length > 0) {
      return { isError, toolOutput: parts.join('') }
    }
  }

  const fallback = stringifyStreamToolOutput(rawOutput ?? record['content'])
  return {
    isError,
    ...(fallback !== undefined ? { toolOutput: fallback } : {}),
  }
}

function formatGrokRetryMessage(record: Record<string, unknown>): string {
  const attempt = readStreamFiniteNumber(record['attempt'])
  const subtype =
    typeof record['subtype'] === 'string' &&
    record['subtype'].length > 0 &&
    record['subtype'] !== 'starting'
      ? record['subtype']
      : undefined
  const detail = readErrorMessageFromValue(record['error'] ?? record['message'] ?? record['reason'])
  const qualifiers: string[] = []
  if (attempt !== undefined) {
    qualifiers.push(`attempt ${String(attempt)}`)
  }
  if (subtype !== undefined) {
    qualifiers.push(subtype)
  }
  const prefix =
    qualifiers.length > 0
      ? `grok retrying model call (${qualifiers.join(', ')})`
      : 'grok retrying model call'
  return detail ? `${prefix}: ${detail}` : prefix
}

function formatGrokResultError(record: Record<string, unknown>): string {
  if (typeof record['result'] === 'string' && record['result'].length > 0) {
    return record['result']
  }
  const errMsg = readErrorMessageFromValue(record['error'])
  if (errMsg) {
    return errMsg
  }
  const errors = record['errors']
  if (Array.isArray(errors)) {
    const messages = errors.filter(
      (item): item is string => typeof item === 'string' && item.length > 0,
    )
    if (messages.length > 0) {
      return messages.join('; ')
    }
  }
  const subtype = typeof record['subtype'] === 'string' ? record['subtype'] : 'error'
  return `grok turn failed (${subtype})`
}

function readGrokUsage(
  usage: Record<string, unknown> | undefined,
  record: Record<string, unknown>,
  prevCumulativeCostUsd: number,
): {
  readonly tokensIn?: number
  readonly tokensOut?: number
  readonly costUsd?: number
  readonly nextCumulativeCostUsd: number
} {
  const tokensIn =
    readStreamFiniteNumber(usage?.['inputTokens']) ??
    readStreamFiniteNumber(usage?.['input_tokens']) ??
    readStreamFiniteNumber(record['total_input_tokens'])
  const tokensOut =
    readStreamFiniteNumber(usage?.['outputTokens']) ??
    readStreamFiniteNumber(usage?.['output_tokens']) ??
    readStreamFiniteNumber(record['total_output_tokens'])
  const cumulativeTotalCostUsd = readStreamFiniteNumber(
    record['total_cost_usd'] ?? usage?.['total_cost_usd'],
  )
  const fallbackCostUsd = readStreamFiniteNumber(
    record['cost_usd'] ?? record['costUsd'] ?? usage?.['cost_usd'] ?? usage?.['costUsd'],
  )

  let costUsd: number | undefined
  let nextCumulativeCostUsd = prevCumulativeCostUsd
  if (cumulativeTotalCostUsd !== undefined) {
    costUsd =
      cumulativeTotalCostUsd < prevCumulativeCostUsd
        ? cumulativeTotalCostUsd
        : Math.max(0, cumulativeTotalCostUsd - prevCumulativeCostUsd)
    nextCumulativeCostUsd = cumulativeTotalCostUsd
  } else if (fallbackCostUsd !== undefined) {
    costUsd = fallbackCostUsd
  }

  return {
    ...(tokensIn !== undefined ? { tokensIn } : {}),
    ...(tokensOut !== undefined ? { tokensOut } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    nextCumulativeCostUsd,
  }
}

/**
 * Stateful NDJSON record parser for Grok CLI (`grok 2.0.31+`).
 *
 * Supports `--output-format stream-json` (primary preset format: `system/init`, `thinking`,
 * `assistant`, `tool_call` `started`/`completed`, `retry`, `result`) and also intentionally
 * supports `--output-format streaming-json` (`available_commands`, `thought`, `text`,
 * `tool_call`, `tool_call_update`, `usage`, `end`), which is Grok's documented headless
 * streaming format in `docs.grok.com/build/cli/headless-scripting.md` and may be used by
 * custom templates or external runs.
 */
export function createGrokRecordParser(): AgentRecordParser {
  const session = createSessionIdTracker()
  let prevCumulativeCostUsd = 0
  let emittedTextThisTurn = false
  let emittedUsageThisTurn = false
  let lastAssistantText = ''
  const announcedToolCallIds = new Set<string>()
  const toolNamesById = new Map<string, string>()

  const resetTurnState = (): void => {
    emittedTextThisTurn = false
    emittedUsageThisTurn = false
    lastAssistantText = ''
    announcedToolCallIds.clear()
    toolNamesById.clear()
  }

  const emitUsage = (
    usage: Record<string, unknown> | undefined,
    record: Record<string, unknown>,
    emit: (event: WorkerStreamEvent) => void,
    options?: { readonly requireNonZero?: boolean },
  ): boolean => {
    const parsed = readGrokUsage(usage, record, prevCumulativeCostUsd)
    prevCumulativeCostUsd = parsed.nextCumulativeCostUsd
    const hasValues = options?.requireNonZero
      ? (parsed.tokensIn !== undefined && parsed.tokensIn > 0) ||
        (parsed.tokensOut !== undefined && parsed.tokensOut > 0) ||
        (parsed.costUsd !== undefined && parsed.costUsd > 0)
      : parsed.tokensIn !== undefined ||
        parsed.tokensOut !== undefined ||
        parsed.costUsd !== undefined
    if (!hasValues) {
      return false
    }
    emit({
      type: 'usage',
      ...(parsed.tokensIn !== undefined ? { tokensIn: parsed.tokensIn } : {}),
      ...(parsed.tokensOut !== undefined ? { tokensOut: parsed.tokensOut } : {}),
      ...(parsed.costUsd !== undefined ? { costUsd: parsed.costUsd } : {}),
      raw: record,
    })
    return true
  }

  const announceToolCall = (
    toolCallId: string | undefined,
    toolName: string | undefined,
    toolArgs: unknown,
    record: Record<string, unknown>,
    emit: (event: WorkerStreamEvent) => void,
  ): void => {
    if (toolCallId !== undefined && toolName !== undefined) {
      toolNamesById.set(toolCallId, toolName)
    }
    if (toolCallId !== undefined && announcedToolCallIds.has(toolCallId)) {
      return
    }
    if (toolCallId !== undefined) {
      announcedToolCallIds.add(toolCallId)
    }
    emit(
      buildStreamToolCallEvent({
        ...(toolCallId !== undefined ? { toolCallId } : {}),
        ...(toolName !== undefined ? { toolName } : {}),
        ...(toolArgs !== undefined ? { toolArgs } : {}),
        raw: record,
      }),
    )
  }

  return {
    get sessionId() {
      return session.sessionId
    },
    reset() {
      session.reset()
      prevCumulativeCostUsd = 0
      resetTurnState()
    },
    parseRecord(record, rawLine, emit) {
      if (typeof record['type'] !== 'string') {
        emit({ type: 'raw_line', text: rawLine })
        return
      }
      session.capture(record['session_id'] ?? record['sessionId'], record, emit)
      const recordType = record['type']

      // Ignored non-display control/reasoning records
      if (
        recordType === 'thinking' ||
        recordType === 'thought' ||
        recordType === 'available_commands'
      ) {
        return
      }

      if (recordType === 'system') {
        if (record['subtype'] === 'conversation_reset') {
          prevCumulativeCostUsd = 0
          return
        }
        const mcpErrors = record['mcp_server_errors']
        if (Array.isArray(mcpErrors) && mcpErrors.length > 0) {
          emit(buildStreamErrorEvent(`grok MCP server error: ${JSON.stringify(mcpErrors)}`, record))
        }
        if (record['subtype'] === 'init' && Array.isArray(record['mcp_servers'])) {
          const failedServers = record['mcp_servers'].filter(
            (entry): entry is Record<string, unknown> =>
              isStreamRecord(entry) && entry['status'] === 'failed',
          )
          if (failedServers.length > 0) {
            emit(
              buildStreamErrorEvent(
                `grok MCP server failed to connect: ${JSON.stringify(failedServers)}`,
                record,
              ),
            )
          }
        }
        if (record['subtype'] === 'error') {
          const msg =
            readErrorMessageFromValue(record['error'] ?? record['message']) ?? 'grok system error'
          emit(buildStreamErrorEvent(msg, record))
        }
        return
      }

      // streaming-json incremental text delta
      if (recordType === 'text') {
        const text =
          typeof record['data'] === 'string'
            ? record['data']
            : typeof record['text'] === 'string'
              ? record['text']
              : undefined
        if (text !== undefined && text.length > 0) {
          emittedTextThisTurn = true
          lastAssistantText += text
          emit({ type: 'text', text, delta: true, raw: record })
        }
        return
      }

      // stream-json whole assistant turn
      if (recordType === 'assistant') {
        if (typeof record['error'] === 'string' && record['error'].length > 0) {
          emit(buildStreamErrorEvent(record['error'], record))
        }
        const message = record['message']
        if (!isStreamRecord(message)) {
          return
        }
        const content = message['content']
        if (typeof content === 'string' && content.length > 0) {
          emittedTextThisTurn = true
          lastAssistantText = content
          emit({ type: 'text', text: content, raw: record })
        } else if (Array.isArray(content)) {
          const parts: string[] = []
          for (const block of content) {
            if (!isStreamRecord(block)) {
              continue
            }
            if (
              block['type'] === 'text' &&
              typeof block['text'] === 'string' &&
              block['text'].length > 0
            ) {
              parts.push(block['text'])
              emittedTextThisTurn = true
              emit({ type: 'text', text: block['text'], raw: record })
            } else if (block['type'] === 'tool_use') {
              const toolCallId = typeof block['id'] === 'string' ? block['id'] : undefined
              const toolName = typeof block['name'] === 'string' ? block['name'] : undefined
              announceToolCall(toolCallId, toolName, block['input'], record, emit)
            }
          }
          if (parts.length > 0) {
            lastAssistantText = parts.join('')
          }
        }
        return
      }

      if (recordType === 'user') {
        const message = record['message']
        if (!isStreamRecord(message) || !Array.isArray(message['content'])) {
          return
        }
        for (const block of message['content']) {
          if (!isStreamRecord(block) || block['type'] !== 'tool_result') {
            continue
          }
          const toolCallId =
            typeof block['tool_use_id'] === 'string' ? block['tool_use_id'] : undefined
          const toolName = toolCallId !== undefined ? toolNamesById.get(toolCallId) : undefined
          const toolOutput = stringifyStreamToolOutput(block['content'])
          emit(
            buildStreamToolResultEvent({
              ...(toolCallId !== undefined ? { toolCallId } : {}),
              ...(toolName !== undefined ? { toolName } : {}),
              ...(toolOutput !== undefined ? { toolOutput } : {}),
              isError: block['is_error'] === true,
              raw: record,
            }),
          )
        }
        return
      }

      if (recordType === 'tool_call') {
        const subtype = typeof record['subtype'] === 'string' ? record['subtype'] : undefined
        const nestedToolCall = isStreamRecord(record['tool_call']) ? record['tool_call'] : undefined

        // stream-json tool_call (subtype: "started" | "completed")
        if (subtype !== undefined && nestedToolCall !== undefined) {
          const toolCallId =
            typeof record['call_id'] === 'string' && record['call_id'].length > 0
              ? record['call_id']
              : undefined
          const parsed = parseGrokToolCallPayload(nestedToolCall)
          const resolvedToolName =
            parsed?.toolName ??
            (toolCallId !== undefined ? toolNamesById.get(toolCallId) : undefined)

          if (subtype === 'started') {
            announceToolCall(toolCallId, resolvedToolName, parsed?.toolArgs, record, emit)
            return
          }

          if (subtype === 'completed') {
            announceToolCall(toolCallId, resolvedToolName, parsed?.toolArgs, record, emit)
            const result = extractGrokToolResult(parsed?.resultObj)
            emit(
              buildStreamToolResultEvent({
                ...(toolCallId !== undefined ? { toolCallId } : {}),
                ...(resolvedToolName !== undefined ? { toolName: resolvedToolName } : {}),
                ...(result.toolOutput !== undefined ? { toolOutput: result.toolOutput } : {}),
                isError: result.isError,
                raw: record,
              }),
            )
            return
          }
        }

        // streaming-json tool_call (flat toolCallId / toolName / rawInput)
        const toolCallId =
          typeof record['toolCallId'] === 'string' && record['toolCallId'].length > 0
            ? record['toolCallId']
            : undefined
        const toolName =
          (typeof record['toolName'] === 'string' && record['toolName'].length > 0
            ? record['toolName']
            : undefined) ??
          (typeof record['title'] === 'string' && record['title'].length > 0
            ? record['title']
            : undefined)
        const toolArgs = parseMaybeJsonString(record['rawInput'] ?? record['input'])
        if (toolCallId !== undefined || toolName !== undefined) {
          announceToolCall(toolCallId, toolName, toolArgs, record, emit)
        }
        return
      }

      // streaming-json tool_call_update
      if (recordType === 'tool_call_update') {
        const status = typeof record['status'] === 'string' ? record['status'] : undefined
        if (
          status !== 'completed' &&
          status !== 'failed' &&
          status !== 'error' &&
          status !== 'cancelled'
        ) {
          return
        }
        const toolCallId =
          typeof record['toolCallId'] === 'string' && record['toolCallId'].length > 0
            ? record['toolCallId']
            : undefined
        const toolName =
          (typeof record['toolName'] === 'string' && record['toolName'].length > 0
            ? record['toolName']
            : undefined) ?? (toolCallId !== undefined ? toolNamesById.get(toolCallId) : undefined)
        const result = extractStreamingJsonToolUpdateOutput(record)
        emit(
          buildStreamToolResultEvent({
            ...(toolCallId !== undefined ? { toolCallId } : {}),
            ...(toolName !== undefined ? { toolName } : {}),
            ...(result.toolOutput !== undefined ? { toolOutput: result.toolOutput } : {}),
            isError: result.isError,
            raw: record,
          }),
        )
        return
      }

      // streaming-json usage
      if (recordType === 'usage') {
        const usage = isStreamRecord(record['usage']) ? record['usage'] : undefined
        if (emitUsage(usage, record, emit, { requireNonZero: true })) {
          emittedUsageThisTurn = true
        }
        return
      }

      // streaming-json end
      if (recordType === 'end') {
        const usage = isStreamRecord(record['usage']) ? record['usage'] : undefined
        if (!emittedUsageThisTurn && usage !== undefined) {
          emitUsage(usage, record, emit)
        }
        if (record['stopReason'] === 'error') {
          emit(buildStreamErrorEvent(formatGrokResultError(record), record))
        }
        emit({
          type: 'turn_complete',
          ...(lastAssistantText.length > 0 ? { text: lastAssistantText } : {}),
          raw: record,
        })
        resetTurnState()
        return
      }

      // stream-json retry (model call retried in-turn; prior steps remain active)
      if (recordType === 'retry') {
        emit(buildStreamErrorEvent(formatGrokRetryMessage(record), record))
        return
      }

      // stream-json result
      if (recordType === 'result') {
        const subtype = typeof record['subtype'] === 'string' ? record['subtype'] : ''
        const isError = record['is_error'] === true || subtype.startsWith('error')
        const resultText = typeof record['result'] === 'string' ? record['result'] : undefined

        if (isError) {
          emit(buildStreamErrorEvent(formatGrokResultError(record), record))
        } else if (!emittedTextThisTurn && resultText !== undefined && resultText.length > 0) {
          emit({ type: 'text', text: resultText, raw: record })
        }

        const usage = isStreamRecord(record['usage']) ? record['usage'] : undefined
        emitUsage(usage, record, emit)

        const finalText =
          resultText !== undefined && resultText.length > 0
            ? resultText
            : lastAssistantText.length > 0
              ? lastAssistantText
              : undefined

        emit({
          type: 'turn_complete',
          ...(finalText !== undefined ? { text: finalText } : {}),
          raw: record,
        })
        resetTurnState()
        return
      }

      if (recordType === 'error') {
        const msg =
          readErrorMessageFromValue(record['error'] ?? record['message']) ??
          extractStreamContentBlockText(record['content']) ??
          'grok stream error'
        emit(buildStreamErrorEvent(msg || 'grok stream error', record))
      }
    },
  }
}
