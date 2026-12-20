import { z } from 'zod'

export interface McpRequestOptions {
  endpoint: string
  token?: string
  method: string
  params?: Record<string, unknown>
  id?: string | number
}

const McpErrorSchema = z.object({
  code: z.number(),
  message: z.string(),
  data: z.unknown().optional(),
})

const McpJsonRpcResponseSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]),
  result: z.unknown().optional(),
  error: McpErrorSchema.optional(),
})

export type McpJsonRpcResponse = z.infer<typeof McpJsonRpcResponseSchema>

export async function sendMcpRequest(options: McpRequestOptions): Promise<unknown> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
  }

  if (options.token) {
    headers['authorization'] = `Bearer ${options.token}`
  }

  const response = await fetch(options.endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: options.id ?? 1,
      method: options.method,
      params: options.params ?? {},
    }),
  })

  if (!response.ok) {
    throw new Error(`MCP HTTP ${String(response.status)}`)
  }

  const raw: unknown = await response.json()
  const payload = McpJsonRpcResponseSchema.parse(raw)
  if (payload.error) {
    throw new Error(`MCP error ${String(payload.error.code)}: ${payload.error.message}`)
  }

  return payload.result
}
