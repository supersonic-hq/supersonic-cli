import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { z } from 'zod'

const RUN_ID_INJECTED_TOOLS = new Set(['claim', 'checkpoint', 'handoff', 'renew'])

const IncomingJsonRpcSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
})

export interface McpStdioBridgeOptions {
  endpoint: string
  token: string
  runId?: string
  protocolVersion?: string
  input: Readable
  output: Writable
  signal?: AbortSignal
}

const InitializeResultProtocolVersionSchema = z.object({
  result: z
    .object({
      protocolVersion: z.string().min(1),
    })
    .passthrough(),
})

function extractNegotiatedProtocolVersion(bodyText: string): string | null {
  try {
    const parsedJson: unknown = JSON.parse(bodyText)
    const parsed = InitializeResultProtocolVersionSchema.safeParse(parsedJson)
    if (parsed.success) {
      return parsed.data.result.protocolVersion.trim() || null
    }
  } catch {
    // Ignore non-JSON or non-initialize payloads
  }
  return null
}

export function injectRunIdIntoMessage(
  message: z.infer<typeof IncomingJsonRpcSchema>,
  runId?: string,
): Record<string, unknown> {
  if (!runId || message.method !== 'tools/call' || !message.params) {
    return {
      jsonrpc: message.jsonrpc,
      ...(message.id !== undefined ? { id: message.id } : {}),
      method: message.method,
      ...(message.params ? { params: message.params } : {}),
    }
  }

  const toolName = message.params['name']
  if (typeof toolName !== 'string' || !RUN_ID_INJECTED_TOOLS.has(toolName)) {
    return {
      jsonrpc: message.jsonrpc,
      ...(message.id !== undefined ? { id: message.id } : {}),
      method: message.method,
      params: message.params,
    }
  }

  const parsedArgs = z.record(z.string(), z.unknown()).safeParse(message.params['arguments'])
  const argsRecord: Record<string, unknown> = parsedArgs.success ? { ...parsedArgs.data } : {}

  if (argsRecord['run_id'] === undefined) {
    argsRecord['run_id'] = runId
  }

  return {
    jsonrpc: message.jsonrpc,
    ...(message.id !== undefined ? { id: message.id } : {}),
    method: message.method,
    params: {
      ...message.params,
      arguments: argsRecord,
    },
  }
}

export async function runMcpStdioBridge(options: McpStdioBridgeOptions): Promise<void> {
  const rl = createInterface({
    input: options.input,
    crlfDelay: Number.POSITIVE_INFINITY,
  })

  const writeLine = (payload: unknown): void => {
    options.output.write(`${JSON.stringify(payload)}\n`)
  }

  const onAbort = () => {
    rl.close()
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  let negotiatedProtocolVersion: string | undefined = options.protocolVersion?.trim() || undefined

  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim()
      if (!line) {
        continue
      }

      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(line) as unknown
      } catch {
        writeLine({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON' },
        })
        continue
      }

      const validated = IncomingJsonRpcSchema.safeParse(parsedJson)
      if (!validated.success) {
        writeLine({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        })
        continue
      }

      const outbound = injectRunIdIntoMessage(validated.data, options.runId)
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${options.token}`,
        ...(negotiatedProtocolVersion && validated.data.method !== 'initialize'
          ? { 'mcp-protocol-version': negotiatedProtocolVersion }
          : {}),
      }

      try {
        const response = await fetch(options.endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(outbound),
          ...(options.signal ? { signal: options.signal } : {}),
        })

        const responseProtocolHeader = response.headers.get('mcp-protocol-version')?.trim()
        if (response.ok && validated.data.method === 'initialize' && responseProtocolHeader) {
          negotiatedProtocolVersion = responseProtocolHeader
        }

        if (response.status === 204 || validated.data.id === undefined) {
          continue
        }

        if (!response.ok) {
          writeLine({
            jsonrpc: '2.0',
            id: validated.data.id,
            error: {
              code: -32603,
              message: `Upstream MCP HTTP ${String(response.status)}`,
            },
          })
          continue
        }

        const bodyText = await response.text()
        const trimmedBody = bodyText.trim()
        if (validated.data.method === 'initialize' && trimmedBody) {
          const fromResult = extractNegotiatedProtocolVersion(trimmedBody)
          if (fromResult) {
            negotiatedProtocolVersion = fromResult
          }
        }
        if (trimmedBody) {
          options.output.write(`${trimmedBody}\n`)
        }
      } catch (err) {
        if (validated.data.id !== undefined) {
          const message = err instanceof Error ? err.message : 'Upstream MCP request failed'
          writeLine({
            jsonrpc: '2.0',
            id: validated.data.id,
            error: { code: -32603, message },
          })
        }
      }
    }
  } finally {
    options.signal?.removeEventListener('abort', onAbort)
    rl.close()
  }
}
