import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'

export const DEFAULT_UPSTREAM_CONTRACT_PATH = '../supersonic/apps/backend/mcp-tools.json'
export const PINNED_CONTRACT_PATH = 'packages/core/schemas/mcp-tools.json'

const McpToolContractEntrySchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  annotations: z
    .object({
      readOnlyHint: z.boolean().optional(),
      destructiveHint: z.boolean().optional(),
      openWorldHint: z.boolean().optional(),
    })
    .optional(),
  inputSchema: z.object({
    type: z.literal('object'),
    additionalProperties: z.boolean().optional(),
    properties: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
    required: z.array(z.string()).optional(),
  }),
})

const McpToolsContractSchema = z.object({
  schema_version: z.literal(1),
  title: z.string(),
  description: z.string(),
  server: z.object({
    name: z.string(),
    version: z.string(),
  }),
  tools: z.array(McpToolContractEntrySchema).min(1),
})

export type McpToolContractEntry = z.infer<typeof McpToolContractEntrySchema>
export type McpToolsContract = z.infer<typeof McpToolsContractSchema>

export function parseMcpToolsContract(raw: string): McpToolsContract {
  const parsed: unknown = JSON.parse(raw)
  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    'schema_version' in parsed &&
    parsed.schema_version !== 1
  ) {
    throw new Error(
      `Unsupported mcp-tools.json schema_version: expected 1, got ${String(parsed.schema_version)}.`,
    )
  }
  const result = McpToolsContractSchema.safeParse(parsed)
  if (!result.success) {
    throw new Error(
      `Invalid mcp-tools.json: ${result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    )
  }
  return result.data
}

export interface SyncMcpContractOptions {
  readonly cwd?: string
  readonly sourcePath?: string
  readonly targetPath?: string
  readonly checkOnly?: boolean
}

export interface SyncMcpContractResult {
  readonly sourcePath: string
  readonly targetPath: string
  readonly toolCount: number
  readonly changed: boolean
}

export function syncMcpContract(options: SyncMcpContractOptions = {}): SyncMcpContractResult {
  const cwd = options.cwd ?? process.cwd()
  const sourcePath = resolve(
    cwd,
    options.sourcePath ?? process.env['SUPERSONIC_CONTRACT_PATH'] ?? DEFAULT_UPSTREAM_CONTRACT_PATH,
  )
  const targetPath = resolve(cwd, options.targetPath ?? PINNED_CONTRACT_PATH)

  if (!existsSync(sourcePath)) {
    throw new Error(
      `Upstream MCP contract not found at ${sourcePath}. Pass --source <path> or set SUPERSONIC_CONTRACT_PATH.`,
    )
  }

  const sourceRaw = readFileSync(sourcePath, 'utf8')
  const contract = parseMcpToolsContract(sourceRaw)
  const normalized = `${sourceRaw.trimEnd()}\n`
  const current = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : null
  const changed = current !== normalized

  if (options.checkOnly) {
    if (changed) {
      throw new Error(
        `Pinned MCP contract ${targetPath} differs from upstream ${sourcePath}. Run "bun run sync:contract" to refresh it.`,
      )
    }
    return { sourcePath, targetPath, toolCount: contract.tools.length, changed: false }
  }

  if (changed) {
    writeFileSync(targetPath, normalized, 'utf8')
  }
  return { sourcePath, targetPath, toolCount: contract.tools.length, changed }
}

function parseArgs(argv: readonly string[]): { sourcePath?: string; checkOnly: boolean } {
  let sourcePath: string | undefined
  let checkOnly = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--check') {
      checkOnly = true
      continue
    }
    if (arg === '--source') {
      const next = argv[i + 1]
      if (!next) {
        throw new Error('Missing value for --source.')
      }
      sourcePath = next
      i += 1
      continue
    }
    if (arg.startsWith('--source=')) {
      sourcePath = arg.slice('--source='.length)
      continue
    }
    throw new Error(`Unknown option: ${arg}`)
  }
  return { ...(sourcePath ? { sourcePath } : {}), checkOnly }
}

if (import.meta.main) {
  const parsed = parseArgs(process.argv.slice(2))
  const result = syncMcpContract({
    ...(parsed.sourcePath ? { sourcePath: parsed.sourcePath } : {}),
    checkOnly: parsed.checkOnly,
  })
  const action = parsed.checkOnly
    ? 'matches upstream'
    : result.changed
      ? 'updated'
      : 'already up to date'
  console.log(
    `[sync:contract] ${result.targetPath} ${action} (${String(result.toolCount)} tools from ${result.sourcePath}).`,
  )
}
