import { http, HttpResponse, type RequestHandler } from 'msw'
import { setupServer, type SetupServer } from 'msw/node'
import { z } from 'zod'

export const DEFAULT_MCP_ENDPOINT = 'https://gosupersonic.sh/mcp'

export const McpJsonRpcBodySchema = z.object({
  jsonrpc: z.string(),
  id: z.union([z.string(), z.number()]),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
})

export type McpJsonRpcBody = z.infer<typeof McpJsonRpcBodySchema>

export function createMcpHandler(
  resolver: (body: McpJsonRpcBody, request: Request) => unknown,
  endpoint: string = DEFAULT_MCP_ENDPOINT,
): RequestHandler {
  return http.post(endpoint, async ({ request }) => {
    const raw: unknown = await request.json()
    const body = McpJsonRpcBodySchema.parse(raw)
    const result = await resolver(body, request)
    return HttpResponse.json({
      jsonrpc: '2.0',
      id: body.id,
      result,
    })
  })
}

export function createTestServer(...handlers: RequestHandler[]): SetupServer {
  return setupServer(...handlers)
}
