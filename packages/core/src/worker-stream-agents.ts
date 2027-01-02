import type { OfficialMcpClientId } from './agent-clients'
import { createGrokRecordParser } from './worker-stream-grok'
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

function formatClaudeResultError(record: Record<string, unknown>): string {
  if (typeof record['result'] === 'string' && record['result'].length > 0) {
    return record['result']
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
  return `claude turn failed (${subtype})`
}

function resolveCodexMcpToolName(item: Record<string, unknown>): string {
  const server = typeof item['server'] === 'string' ? item['server'] : undefined
  const tool = typeof item['tool'] === 'string' ? item['tool'] : undefined
  if (server !== undefined && server.length > 0 && tool !== undefined && tool.length > 0) {
    return `${server}/${tool}`
  }
  if (tool !== undefined && tool.length > 0) {
    return tool
  }
  if (typeof item['name'] === 'string' && item['name'].length > 0) {
    return item['name']
  }
  return 'mcp_tool_call'
}

function extractCodexError(record: Record<string, unknown>, fallback: string): string {
  if (typeof record['message'] === 'string' && record['message'].length > 0) {
    return record['message']
  }
  const errField = record['error']
  if (typeof errField === 'string' && errField.length > 0) {
    return errField
  }
  if (
    isStreamRecord(errField) &&
    typeof errField['message'] === 'string' &&
    errField['message'].length > 0
  ) {
    return errField['message']
  }
  return fallback
}

function resolveCodexToolSpec(
  item: Record<string, unknown>,
): { readonly toolName: string; readonly toolArgs?: unknown } | undefined {
  const itemType = item['type']
  if (itemType === 'command_execution') {
    return {
      toolName: 'command_execution',
      ...(item['command'] !== undefined ? { toolArgs: { command: item['command'] } } : {}),
    }
  }
  if (itemType === 'mcp_tool_call') {
    return {
      toolName: resolveCodexMcpToolName(item),
      ...(item['arguments'] !== undefined ? { toolArgs: item['arguments'] } : {}),
    }
  }
  if (itemType === 'file_change') {
    return {
      toolName: 'file_change',
      ...(item['changes'] !== undefined ? { toolArgs: item['changes'] } : {}),
    }
  }
  return undefined
}

function extractCodexText(item: Record<string, unknown>): string {
  if (typeof item['text'] === 'string') {
    return item['text']
  }
  return extractStreamContentBlockText(item['content'])
}

function extractOpenCodeError(record: Record<string, unknown>, fallback: string): string {
  const errField = record['error']
  if (typeof errField === 'string' && errField.length > 0) {
    return errField
  }
  if (isStreamRecord(errField)) {
    if (typeof errField['message'] === 'string' && errField['message'].length > 0) {
      return errField['message']
    }
    const data = errField['data']
    if (isStreamRecord(data) && typeof data['message'] === 'string' && data['message'].length > 0) {
      return data['message']
    }
  }
  if (typeof record['message'] === 'string' && record['message'].length > 0) {
    return record['message']
  }
  return fallback
}

export function createClaudeRecordParser(): AgentRecordParser {
  const session = createSessionIdTracker()
  let prevCumulativeCostUsd = 0
  let emittedTextThisTurn = false
  let streamedTextInAssistantMsg = false
  let lastAssistantText = ''
  const announcedToolCallIds = new Set<string>()
  const toolNamesById = new Map<string, string>()

  return {
    get sessionId() {
      return session.sessionId
    },
    reset() {
      session.reset()
      prevCumulativeCostUsd = 0
      emittedTextThisTurn = false
      streamedTextInAssistantMsg = false
      lastAssistantText = ''
      announcedToolCallIds.clear()
      toolNamesById.clear()
    },
    parseRecord(record, rawLine, emit) {
      if (typeof record['type'] !== 'string') {
        emit({ type: 'raw_line', text: rawLine })
        return
      }
      session.capture(record['session_id'], record, emit)
      const recordType = record['type']

      if (recordType === 'system') {
        if (record['subtype'] === 'conversation_reset') {
          prevCumulativeCostUsd = 0
          return
        }
        const mcpErrors = record['mcp_server_errors']
        if (Array.isArray(mcpErrors) && mcpErrors.length > 0) {
          emit(
            buildStreamErrorEvent(`claude MCP server error: ${JSON.stringify(mcpErrors)}`, record),
          )
        }
        if (record['subtype'] === 'init' && Array.isArray(record['mcp_servers'])) {
          const failedServers = record['mcp_servers'].filter(
            (entry): entry is Record<string, unknown> =>
              isStreamRecord(entry) && entry['status'] === 'failed',
          )
          if (failedServers.length > 0) {
            emit(
              buildStreamErrorEvent(
                `claude MCP server failed to connect: ${JSON.stringify(failedServers)}`,
                record,
              ),
            )
          }
        }
        if (record['subtype'] === 'error') {
          const msg =
            typeof record['message'] === 'string' && record['message'].length > 0
              ? record['message']
              : 'claude system error'
          emit(buildStreamErrorEvent(msg, record))
        }
        return
      }

      if (recordType === 'stream_event') {
        const innerEvent = record['event']
        if (!isStreamRecord(innerEvent) || innerEvent['type'] !== 'content_block_delta') {
          return
        }
        const delta = innerEvent['delta']
        if (
          isStreamRecord(delta) &&
          delta['type'] === 'text_delta' &&
          typeof delta['text'] === 'string' &&
          delta['text'].length > 0
        ) {
          emittedTextThisTurn = true
          streamedTextInAssistantMsg = true
          lastAssistantText += delta['text']
          emit({ type: 'text', text: delta['text'], delta: true, raw: record })
        }
        return
      }

      if (recordType === 'assistant') {
        if (typeof record['error'] === 'string' && record['error'].length > 0) {
          emit(buildStreamErrorEvent(record['error'], record))
        }
        const message = record['message']
        if (!isStreamRecord(message)) {
          streamedTextInAssistantMsg = false
          return
        }
        const content = message['content']
        if (typeof content === 'string' && content.length > 0) {
          if (!streamedTextInAssistantMsg) {
            emittedTextThisTurn = true
            lastAssistantText = content
            emit({ type: 'text', text: content, raw: record })
          }
        } else if (Array.isArray(content)) {
          const messageTextParts: string[] = []
          for (const block of content) {
            if (!isStreamRecord(block)) {
              continue
            }
            if (
              block['type'] === 'text' &&
              typeof block['text'] === 'string' &&
              block['text'].length > 0
            ) {
              messageTextParts.push(block['text'])
              if (!streamedTextInAssistantMsg) {
                emittedTextThisTurn = true
                emit({ type: 'text', text: block['text'], raw: record })
              }
            } else if (block['type'] === 'tool_use') {
              const toolCallId = typeof block['id'] === 'string' ? block['id'] : undefined
              const toolName = typeof block['name'] === 'string' ? block['name'] : undefined
              if (toolCallId !== undefined && toolName !== undefined) {
                toolNamesById.set(toolCallId, toolName)
              }
              if (toolCallId !== undefined && announcedToolCallIds.has(toolCallId)) {
                continue
              }
              if (toolCallId !== undefined) {
                announcedToolCallIds.add(toolCallId)
              }
              emit(
                buildStreamToolCallEvent({
                  ...(toolCallId !== undefined ? { toolCallId } : {}),
                  ...(toolName !== undefined ? { toolName } : {}),
                  ...(block['input'] !== undefined ? { toolArgs: block['input'] } : {}),
                  raw: record,
                }),
              )
            }
          }
          if (!streamedTextInAssistantMsg && messageTextParts.length > 0) {
            lastAssistantText = messageTextParts.join('')
          }
        }
        streamedTextInAssistantMsg = false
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

      if (recordType === 'result') {
        const subtype = typeof record['subtype'] === 'string' ? record['subtype'] : ''
        const isError = record['is_error'] === true || subtype.startsWith('error')
        const resultText = typeof record['result'] === 'string' ? record['result'] : undefined

        if (isError) {
          emit(buildStreamErrorEvent(formatClaudeResultError(record), record))
        } else if (!emittedTextThisTurn && resultText !== undefined && resultText.length > 0) {
          emit({ type: 'text', text: resultText, raw: record })
        }

        const usage = isStreamRecord(record['usage']) ? record['usage'] : undefined
        const tokensIn =
          readStreamFiniteNumber(usage?.['input_tokens']) ??
          readStreamFiniteNumber(record['total_input_tokens'])
        const tokensOut =
          readStreamFiniteNumber(usage?.['output_tokens']) ??
          readStreamFiniteNumber(record['total_output_tokens'])
        const cumulativeTotalCostUsd = readStreamFiniteNumber(record['total_cost_usd'])
        const fallbackCostUsd = readStreamFiniteNumber(record['cost_usd'])

        let costUsd: number | undefined
        if (cumulativeTotalCostUsd !== undefined) {
          costUsd =
            cumulativeTotalCostUsd < prevCumulativeCostUsd
              ? cumulativeTotalCostUsd
              : Math.max(0, cumulativeTotalCostUsd - prevCumulativeCostUsd)
          prevCumulativeCostUsd = cumulativeTotalCostUsd
        } else if (fallbackCostUsd !== undefined) {
          costUsd = fallbackCostUsd
        }

        if (tokensIn !== undefined || tokensOut !== undefined || costUsd !== undefined) {
          emit({
            type: 'usage',
            ...(tokensIn !== undefined ? { tokensIn } : {}),
            ...(tokensOut !== undefined ? { tokensOut } : {}),
            ...(costUsd !== undefined ? { costUsd } : {}),
            raw: record,
          })
        }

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

        emittedTextThisTurn = false
        streamedTextInAssistantMsg = false
        lastAssistantText = ''
        announcedToolCallIds.clear()
        toolNamesById.clear()
      }
    },
  }
}

export function createCodexRecordParser(): AgentRecordParser {
  const session = createSessionIdTracker()
  let lastAgentText: string | undefined
  const announcedItemIds = new Set<string>()
  const toolNamesById = new Map<string, string>()

  const announceToolCall = (
    item: Record<string, unknown>,
    itemId: string | undefined,
    record: Record<string, unknown>,
    emit: (event: WorkerStreamEvent) => void,
  ): { readonly toolName: string; readonly toolArgs?: unknown } | undefined => {
    const spec = resolveCodexToolSpec(item)
    if (spec === undefined) {
      return undefined
    }
    if (itemId !== undefined) {
      toolNamesById.set(itemId, spec.toolName)
      if (announcedItemIds.has(itemId)) {
        return spec
      }
      announcedItemIds.add(itemId)
    }
    emit(
      buildStreamToolCallEvent({
        ...(itemId !== undefined ? { toolCallId: itemId } : {}),
        toolName: spec.toolName,
        ...(spec.toolArgs !== undefined ? { toolArgs: spec.toolArgs } : {}),
        raw: record,
      }),
    )
    return spec
  }

  return {
    get sessionId() {
      return session.sessionId
    },
    reset() {
      session.reset()
      lastAgentText = undefined
      announcedItemIds.clear()
      toolNamesById.clear()
    },
    parseRecord(record, rawLine, emit) {
      if (typeof record['type'] !== 'string') {
        emit({ type: 'raw_line', text: rawLine })
        return
      }
      const type = record['type']

      if (type === 'thread.started') {
        session.capture(record['thread_id'] ?? record['session_id'], record, emit)
        return
      }

      if (type === 'turn.started') {
        lastAgentText = undefined
        announcedItemIds.clear()
        toolNamesById.clear()
        return
      }

      if (type === 'item.started') {
        const item = record['item']
        if (!isStreamRecord(item)) {
          return
        }
        const itemId = typeof item['id'] === 'string' ? item['id'] : undefined
        announceToolCall(item, itemId, record, emit)
        return
      }

      if (type === 'item.completed') {
        const item = record['item']
        if (!isStreamRecord(item)) {
          return
        }
        const itemId = typeof item['id'] === 'string' ? item['id'] : undefined
        const itemType = item['type']

        if (itemType === 'agent_message') {
          const text = extractCodexText(item)
          if (text.length > 0) {
            lastAgentText = text
            emit({ type: 'text', text, raw: record })
          }
          return
        }

        const toolSpec = announceToolCall(item, itemId, record, emit)
        if (toolSpec !== undefined) {
          let isError = false
          let toolOutput: string | undefined
          if (itemType === 'command_execution') {
            const exitCode = readStreamFiniteNumber(item['exit_code'])
            isError =
              item['status'] === 'failed' ||
              item['status'] === 'declined' ||
              (exitCode !== undefined && exitCode !== 0)
            toolOutput = stringifyStreamToolOutput(item['aggregated_output'] ?? item['output'])
          } else if (itemType === 'mcp_tool_call') {
            isError =
              item['status'] === 'failed' || (item['error'] !== undefined && item['error'] !== null)
            toolOutput = stringifyStreamToolOutput(
              isError ? (item['error'] ?? item['result']) : item['result'],
            )
          } else {
            isError = item['status'] === 'failed'
            toolOutput = stringifyStreamToolOutput(item['changes'])
          }
          const resolvedName =
            (itemId !== undefined ? toolNamesById.get(itemId) : undefined) ?? toolSpec.toolName
          emit(
            buildStreamToolResultEvent({
              ...(itemId !== undefined ? { toolCallId: itemId } : {}),
              toolName: resolvedName,
              ...(toolOutput !== undefined ? { toolOutput } : {}),
              isError,
              raw: record,
            }),
          )
          return
        }

        if (itemType === 'error') {
          emit(buildStreamErrorEvent(extractCodexError(item, 'codex item error'), record))
        }
        return
      }

      if (type === 'turn.completed') {
        const usage = isStreamRecord(record['usage']) ? record['usage'] : undefined
        const tokensIn = readStreamFiniteNumber(usage?.['input_tokens'])
        const tokensOut = readStreamFiniteNumber(usage?.['output_tokens'])
        const costUsd = readStreamFiniteNumber(usage?.['cost_usd'] ?? record['cost_usd'])
        if (tokensIn !== undefined || tokensOut !== undefined || costUsd !== undefined) {
          emit({
            type: 'usage',
            ...(tokensIn !== undefined ? { tokensIn } : {}),
            ...(tokensOut !== undefined ? { tokensOut } : {}),
            ...(costUsd !== undefined ? { costUsd } : {}),
            raw: record,
          })
        }
        emit({
          type: 'turn_complete',
          ...(lastAgentText !== undefined ? { text: lastAgentText } : {}),
          raw: record,
        })
        lastAgentText = undefined
        return
      }

      if (type === 'turn.failed') {
        emit(buildStreamErrorEvent(extractCodexError(record, 'codex turn failed'), record))
        emit({ type: 'turn_complete', raw: record })
        lastAgentText = undefined
        return
      }

      if (type === 'error') {
        emit(buildStreamErrorEvent(extractCodexError(record, 'codex stream error'), record))
      }
    },
  }
}

export function createAntigravityRecordParser(): AgentRecordParser {
  const session = createSessionIdTracker()
  let prevCumulativeIn = 0
  let prevCumulativeOut = 0
  let turnStepIn = 0
  let turnStepOut = 0
  let sawTurnStepUsage = false
  let emittedTextThisTurn = false
  const announcedToolSteps = new Set<string>()
  const toolNamesById = new Map<string, string>()

  return {
    get sessionId() {
      return session.sessionId
    },
    reset() {
      session.reset()
      prevCumulativeIn = 0
      prevCumulativeOut = 0
      turnStepIn = 0
      turnStepOut = 0
      sawTurnStepUsage = false
      emittedTextThisTurn = false
      announcedToolSteps.clear()
      toolNamesById.clear()
    },
    parseRecord(record, rawLine, emit) {
      if (typeof record['event'] !== 'string') {
        emit({ type: 'raw_line', text: rawLine })
        return
      }
      const eventKind = record['event']

      if (eventKind === 'init') {
        session.capture(record['conversation_id'] ?? record['session_id'], record, emit)
        return
      }

      if (eventKind === 'step_update') {
        const step = record['step_update']
        if (!isStreamRecord(step)) {
          return
        }
        session.capture(step['conversation_id'] ?? record['conversation_id'], record, emit)

        const stepType = step['step_type']
        const stepState = step['state']
        const stepIndex = readStreamFiniteNumber(step['step_index'])

        if (stepType === 'agent_response') {
          const textDelta = step['text_delta']
          if (typeof textDelta === 'string' && textDelta.length > 0) {
            emittedTextThisTurn = true
            emit({ type: 'text', text: textDelta, delta: true, raw: record })
          }
        } else if (stepType === 'tool') {
          const toolInfo = isStreamRecord(step['tool_info']) ? step['tool_info'] : undefined
          const toolCallId =
            typeof toolInfo?.['call_id'] === 'string' && toolInfo['call_id'].length > 0
              ? toolInfo['call_id']
              : typeof step['call_id'] === 'string' && step['call_id'].length > 0
                ? step['call_id']
                : stepIndex !== undefined
                  ? `step-${String(stepIndex)}`
                  : undefined
          const explicitToolName =
            typeof step['tool_name'] === 'string' && step['tool_name'].length > 0
              ? step['tool_name']
              : typeof toolInfo?.['name'] === 'string' && toolInfo['name'].length > 0
                ? toolInfo['name']
                : undefined
          const toolName =
            explicitToolName ??
            (toolCallId !== undefined ? toolNamesById.get(toolCallId) : undefined)
          if (toolCallId !== undefined && toolName !== undefined) {
            toolNamesById.set(toolCallId, toolName)
          }
          const toolArgs = toolInfo?.['parameters']

          const alreadyAnnounced = toolCallId !== undefined && announcedToolSteps.has(toolCallId)
          if ((stepState === 'ACTIVE' || stepState === 'DONE') && !alreadyAnnounced) {
            if (toolCallId !== undefined) {
              announcedToolSteps.add(toolCallId)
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

          if (stepState === 'DONE') {
            const toolError = isStreamRecord(toolInfo?.['error']) ? toolInfo['error'] : undefined
            const errorMessage =
              typeof toolError?.['message'] === 'string' ? toolError['message'] : undefined
            const toolOutput =
              typeof toolInfo?.['output'] === 'string' ? toolInfo['output'] : errorMessage
            emit(
              buildStreamToolResultEvent({
                ...(toolCallId !== undefined ? { toolCallId } : {}),
                ...(toolName !== undefined ? { toolName } : {}),
                ...(toolOutput !== undefined ? { toolOutput } : {}),
                isError: toolError !== undefined,
                raw: record,
              }),
            )
          }
        }

        if (stepState === 'DONE' && isStreamRecord(step['usage'])) {
          const inTok = readStreamFiniteNumber(step['usage']['input_tokens'])
          const outTok = readStreamFiniteNumber(step['usage']['output_tokens'])
          if (inTok !== undefined || outTok !== undefined) {
            sawTurnStepUsage = true
            turnStepIn += inTok ?? 0
            turnStepOut += outTok ?? 0
          }
        }
        return
      }

      if (eventKind === 'result') {
        const result = record['result']
        if (!isStreamRecord(result)) {
          return
        }
        session.capture(result['conversation_id'] ?? record['conversation_id'], record, emit)

        const status = typeof result['status'] === 'string' ? result['status'] : 'UNKNOWN'
        const responseText = typeof result['response'] === 'string' ? result['response'] : undefined
        const errorText = typeof result['error'] === 'string' ? result['error'] : undefined

        if (status !== 'SUCCESS') {
          emit(
            buildStreamErrorEvent(
              errorText !== undefined && errorText.length > 0
                ? errorText
                : `agy turn ended with status ${status}`,
              record,
            ),
          )
        } else if (!emittedTextThisTurn && responseText !== undefined && responseText.length > 0) {
          emit({ type: 'text', text: responseText, raw: record })
        }

        const usage = result['usage']
        if (isStreamRecord(usage)) {
          const cumIn = readStreamFiniteNumber(usage['input_tokens'])
          const cumOut = readStreamFiniteNumber(usage['output_tokens'])
          const costUsd = readStreamFiniteNumber(usage['cost_usd'])

          const deltaIn = cumIn !== undefined ? Math.max(0, cumIn - prevCumulativeIn) : undefined
          const deltaOut =
            cumOut !== undefined ? Math.max(0, cumOut - prevCumulativeOut) : undefined

          if (cumIn !== undefined) {
            prevCumulativeIn = Math.max(prevCumulativeIn, cumIn)
          }
          if (cumOut !== undefined) {
            prevCumulativeOut = Math.max(prevCumulativeOut, cumOut)
          }

          if (deltaIn !== undefined || deltaOut !== undefined || costUsd !== undefined) {
            emit({
              type: 'usage',
              ...(deltaIn !== undefined ? { tokensIn: deltaIn } : {}),
              ...(deltaOut !== undefined ? { tokensOut: deltaOut } : {}),
              ...(costUsd !== undefined ? { costUsd } : {}),
              raw: record,
            })
          }
        } else if (sawTurnStepUsage) {
          emit({
            type: 'usage',
            tokensIn: turnStepIn,
            tokensOut: turnStepOut,
            raw: record,
          })
        }

        emit({
          type: 'turn_complete',
          ...(responseText !== undefined ? { text: responseText } : {}),
          raw: record,
        })

        emittedTextThisTurn = false
        turnStepIn = 0
        turnStepOut = 0
        sawTurnStepUsage = false
        announcedToolSteps.clear()
        toolNamesById.clear()
      }
    },
  }
}

export function createPiRecordParser(): AgentRecordParser {
  const session = createSessionIdTracker()
  let streamedTextInMessage = false
  let emittedErrorInMessage = false
  let lastAssistantText: string | undefined
  const toolNamesById = new Map<string, string>()

  return {
    get sessionId() {
      return session.sessionId
    },
    reset() {
      session.reset()
      streamedTextInMessage = false
      emittedErrorInMessage = false
      lastAssistantText = undefined
      toolNamesById.clear()
    },
    parseRecord(record, rawLine, emit) {
      if (typeof record['type'] !== 'string') {
        emit({ type: 'raw_line', text: rawLine })
        return
      }
      const type = record['type']

      if (type === 'session') {
        session.capture(record['id'] ?? record['sessionId'] ?? record['session_id'], record, emit)
        return
      }

      if (type === 'response') {
        const command = typeof record['command'] === 'string' ? record['command'] : 'unknown'
        if (record['success'] === false) {
          const errorMessage =
            typeof record['error'] === 'string' && record['error'].length > 0
              ? record['error']
              : `pi command "${command}" failed`
          emit(buildStreamErrorEvent(errorMessage, record))
          return
        }
        const data = isStreamRecord(record['data']) ? record['data'] : undefined
        if (command === 'get_state' && data !== undefined) {
          session.capture(data['sessionId'], record, emit)
          return
        }
        if (command === 'prompt' && data?.['disposition'] === 'handled') {
          emit({ type: 'turn_complete', raw: record })
        }
        return
      }

      if (type === 'message_start') {
        const message = isStreamRecord(record['message']) ? record['message'] : undefined
        if (message?.['role'] === 'assistant') {
          streamedTextInMessage = false
          emittedErrorInMessage = false
        }
        return
      }

      if (type === 'message_update') {
        const assistantEvent = record['assistantMessageEvent']
        if (!isStreamRecord(assistantEvent)) {
          return
        }
        const subType = assistantEvent['type']
        if (subType === 'text_delta') {
          const delta = assistantEvent['delta']
          if (typeof delta === 'string' && delta.length > 0) {
            streamedTextInMessage = true
            emit({ type: 'text', text: delta, delta: true, raw: record })
          }
        } else if (subType === 'error') {
          const errField = assistantEvent['error']
          const errorText =
            typeof errField === 'string'
              ? errField
              : isStreamRecord(errField) && typeof errField['errorMessage'] === 'string'
                ? errField['errorMessage']
                : 'pi assistant stream error'
          emittedErrorInMessage = true
          emit(buildStreamErrorEvent(errorText, record))
        }
        return
      }

      if (type === 'tool_execution_start') {
        const toolCallId =
          typeof record['toolCallId'] === 'string' ? record['toolCallId'] : undefined
        const toolName = typeof record['toolName'] === 'string' ? record['toolName'] : undefined
        if (toolCallId !== undefined && toolName !== undefined) {
          toolNamesById.set(toolCallId, toolName)
        }
        emit(
          buildStreamToolCallEvent({
            ...(toolCallId !== undefined ? { toolCallId } : {}),
            ...(toolName !== undefined ? { toolName } : {}),
            ...(record['args'] !== undefined ? { toolArgs: record['args'] } : {}),
            raw: record,
          }),
        )
        return
      }

      if (type === 'tool_execution_end') {
        const toolCallId =
          typeof record['toolCallId'] === 'string' ? record['toolCallId'] : undefined
        const toolName =
          (typeof record['toolName'] === 'string' ? record['toolName'] : undefined) ??
          (toolCallId !== undefined ? toolNamesById.get(toolCallId) : undefined)
        const toolOutput = stringifyStreamToolOutput(record['result'])
        emit(
          buildStreamToolResultEvent({
            ...(toolCallId !== undefined ? { toolCallId } : {}),
            ...(toolName !== undefined ? { toolName } : {}),
            ...(toolOutput !== undefined ? { toolOutput } : {}),
            isError: record['isError'] === true,
            raw: record,
          }),
        )
        return
      }

      if (type === 'message_end') {
        const message = record['message']
        if (!isStreamRecord(message) || message['role'] !== 'assistant') {
          return
        }

        const fullText = extractStreamContentBlockText(message['content'])
        if (!streamedTextInMessage && fullText.length > 0) {
          emit({ type: 'text', text: fullText, raw: record })
        }
        if (fullText.length > 0) {
          lastAssistantText = fullText
        }

        const stopReason = message['stopReason']
        if ((stopReason === 'error' || stopReason === 'aborted') && !emittedErrorInMessage) {
          const errMsg = message['errorMessage']
          emit(
            buildStreamErrorEvent(
              typeof errMsg === 'string' && errMsg.length > 0
                ? errMsg
                : `pi assistant message ended with stopReason "${stopReason}"`,
              record,
            ),
          )
        }
        streamedTextInMessage = false
        emittedErrorInMessage = false

        const usage = message['usage']
        if (isStreamRecord(usage)) {
          const tokensIn = readStreamFiniteNumber(usage['input'])
          const tokensOut = readStreamFiniteNumber(usage['output'])
          const costObj = isStreamRecord(usage['cost']) ? usage['cost'] : undefined
          const costUsd =
            costObj !== undefined ? readStreamFiniteNumber(costObj['total']) : undefined

          if (tokensIn !== undefined || tokensOut !== undefined || costUsd !== undefined) {
            emit({
              type: 'usage',
              ...(tokensIn !== undefined ? { tokensIn } : {}),
              ...(tokensOut !== undefined ? { tokensOut } : {}),
              ...(costUsd !== undefined ? { costUsd } : {}),
              raw: record,
            })
          }
        }
        return
      }

      if (type === 'agent_settled') {
        emit({
          type: 'turn_complete',
          ...(lastAssistantText !== undefined ? { text: lastAssistantText } : {}),
          raw: record,
        })
        lastAssistantText = undefined
        return
      }

      if (type === 'auto_retry_end' && record['success'] === false) {
        const finalError =
          typeof record['finalError'] === 'string' && record['finalError'].length > 0
            ? record['finalError']
            : 'pi auto-retry exhausted'
        emit(buildStreamErrorEvent(finalError, record))
        return
      }

      if (
        type === 'compaction_end' &&
        typeof record['errorMessage'] === 'string' &&
        record['errorMessage'].length > 0
      ) {
        emit(buildStreamErrorEvent(record['errorMessage'], record))
        return
      }

      if (type === 'extension_error') {
        const errorMessage =
          typeof record['error'] === 'string' && record['error'].length > 0
            ? record['error']
            : 'pi extension error'
        emit(buildStreamErrorEvent(errorMessage, record))
      }
    },
  }
}

export function createOpenCodeRecordParser(): AgentRecordParser {
  const session = createSessionIdTracker()
  const announcedToolIds = new Set<string>()
  const toolNamesById = new Map<string, string>()

  return {
    get sessionId() {
      return session.sessionId
    },
    reset() {
      session.reset()
      announcedToolIds.clear()
      toolNamesById.clear()
    },
    parseRecord(record, rawLine, emit) {
      if (typeof record['type'] !== 'string') {
        emit({ type: 'raw_line', text: rawLine })
        return
      }
      const part = isStreamRecord(record['part']) ? record['part'] : undefined
      session.capture(
        record['sessionID'] ??
          record['sessionId'] ??
          record['session_id'] ??
          part?.['sessionID'] ??
          part?.['sessionId'] ??
          part?.['session_id'],
        record,
        emit,
      )

      const type = record['type']

      if (type === 'text') {
        const text =
          typeof part?.['text'] === 'string'
            ? part['text']
            : typeof record['text'] === 'string'
              ? record['text']
              : undefined
        if (text !== undefined && text.length > 0) {
          emit({ type: 'text', text, raw: record })
        }
        return
      }

      if (type === 'tool_use') {
        if (part === undefined) {
          return
        }
        const toolCallId =
          typeof part['id'] === 'string' && part['id'].length > 0
            ? part['id']
            : typeof part['callID'] === 'string' && part['callID'].length > 0
              ? part['callID']
              : typeof part['partID'] === 'string' && part['partID'].length > 0
                ? part['partID']
                : undefined
        const explicitToolName =
          typeof part['tool'] === 'string' && part['tool'].length > 0 ? part['tool'] : undefined
        const toolName =
          explicitToolName ??
          (toolCallId !== undefined ? toolNamesById.get(toolCallId) : undefined) ??
          'tool'
        if (toolCallId !== undefined) {
          toolNamesById.set(toolCallId, toolName)
        }
        const state = isStreamRecord(part['state']) ? part['state'] : undefined
        const toolArgs = state?.['input']

        const alreadyAnnounced = toolCallId !== undefined && announcedToolIds.has(toolCallId)
        if (!alreadyAnnounced) {
          if (toolCallId !== undefined) {
            announcedToolIds.add(toolCallId)
          }
          emit(
            buildStreamToolCallEvent({
              ...(toolCallId !== undefined ? { toolCallId } : {}),
              toolName,
              ...(toolArgs !== undefined ? { toolArgs } : {}),
              raw: record,
            }),
          )
        }

        const status = state?.['status']
        if (status === 'completed' || status === 'error') {
          const isError = status === 'error'
          const toolOutput = stringifyStreamToolOutput(
            isError ? (state?.['error'] ?? state?.['output']) : state?.['output'],
          )
          emit(
            buildStreamToolResultEvent({
              ...(toolCallId !== undefined ? { toolCallId } : {}),
              toolName,
              ...(toolOutput !== undefined ? { toolOutput } : {}),
              isError,
              raw: record,
            }),
          )
        }
        return
      }

      if (type === 'step_finish') {
        const tokens = isStreamRecord(part?.['tokens']) ? part['tokens'] : undefined
        const tokensIn = readStreamFiniteNumber(tokens?.['input'])
        const tokensOut = readStreamFiniteNumber(tokens?.['output'])
        const costUsd = readStreamFiniteNumber(part?.['cost'] ?? record['cost'])

        if (tokensIn !== undefined || tokensOut !== undefined || costUsd !== undefined) {
          emit({
            type: 'usage',
            ...(tokensIn !== undefined ? { tokensIn } : {}),
            ...(tokensOut !== undefined ? { tokensOut } : {}),
            ...(costUsd !== undefined ? { costUsd } : {}),
            raw: record,
          })
        }

        const reason = part?.['reason'] ?? record['reason']
        if (reason === 'stop' || reason === 'end_turn' || reason === 'complete') {
          emit({ type: 'turn_complete', raw: record })
        }
        return
      }

      if (type === 'error') {
        emit(buildStreamErrorEvent(extractOpenCodeError(record, 'opencode stream error'), record))
      }
    },
  }
}

export { createGrokRecordParser }

export function createRecordParserForOfficialAgent(agent: OfficialMcpClientId): AgentRecordParser {
  switch (agent) {
    case 'claude-code':
      return createClaudeRecordParser()
    case 'codex':
      return createCodexRecordParser()
    case 'antigravity':
      return createAntigravityRecordParser()
    case 'pi':
      return createPiRecordParser()
    case 'opencode':
      return createOpenCodeRecordParser()
    case 'grok':
      return createGrokRecordParser()
    default: {
      const exhaustive: never = agent
      return exhaustive
    }
  }
}
