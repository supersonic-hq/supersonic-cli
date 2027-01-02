export const MAX_STORED_TOOL_OUTPUT_CHARS = 4_096
export const MAX_STORED_TOOL_ARG_STRING_CHARS = 240
export const MAX_TOOL_TARGET_CHARS = 96
export const COMPACT_TOOL_PREVIEW_LINES = 3
export const VERBOSE_TOOL_PREVIEW_LINES = 20

const DEFAULT_ERROR_SUMMARY_MAX_CHARS = 280

const HTML_ERROR_PREFIX_PATTERN =
  /^(?:(?:http(?:\/\d(?:\.\d)?)?\s+)?[45]\d{2}\b[^<\n`]{0,80}|[^<\n`]{0,80}\b(?:error|failed|failure|exception|forbidden|unauthorized|denied|blocked|gateway|timeout|unavailable|upstream|provider|exited)\b[^<\n`]{0,60}:\s*)/i

const HTML_DOCTYPE_WITH_TAG_PATTERN =
  /(?<!`)<!doctype\s+html\b[^>]*>[\s\S]*?<(?:html|head|body|title|meta|style|script|div|h1|h2|p|center|main)\b[^>]*>/i

const HTML_OPEN_TO_SECTION_PATTERN =
  /(?<!`)<html\b[^>]*>\s*(?:<!--[\s\S]*?-->\s*)*<(?:head|body)\b[^>]*>/i

const HTML_PAIRED_ROOT_PATTERN = /(?<!`)<html\b[^>]*>[\s\S]*<\/html>(?!`)/i

const HTML_HEAD_TO_BODY_PATTERN =
  /(?<!`)<head\b[^>]*>[\s\S]*<\/head>\s*(?:<!--[\s\S]*?-->\s*)*<body\b[^>]*>/i

const HTML_PAIRED_SECTION_WITH_CHILD_PATTERN =
  /(?<!`)<(head|body)\b[^>]*>[\s\S]*?<(?:title|meta|style|script|svg|h1|h2|p|div|main|center|pre|span)\b[^>]*>[\s\S]*?<\/\1>(?!`)/i

const HTML_CLOSING_DOC_PAIR_PATTERN =
  /(?:<\/[a-z][a-z0-9]*>\s*<\/(?:head|body|html)>(?!`)|(?<!`)<\/head>\s*<body\b[^>]*>)/i

const HTML_PAIRED_BLOCK_TAG_PATTERN = /<(style|script|svg|title)\b[^>]*>[\s\S]*?<\/\1>/i

const HTML_STRUCTURAL_TAG_NAMES = new Set([
  'html',
  'head',
  'body',
  'title',
  'meta',
  'style',
  'script',
  'svg',
  'h1',
  'h2',
  'p',
  'div',
  'main',
  'center',
  'footer',
  'header',
  'section',
  'article',
  'table',
  'form',
])

const HTML_ENTITY_MAP: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

export interface SummarizeErrorOptions {
  readonly maxChars?: number
}

export interface ToolOutputSummary {
  readonly summary: string
  readonly statsLabel: string
  readonly lineCount: number
  readonly byteLength: number
  readonly isJsonBlob: boolean
  readonly boundedOutput?: string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function truncateInline(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return ''
  }
  if (text.length <= maxChars) {
    return text
  }
  if (maxChars === 1) {
    return '…'
  }
  return `${text.slice(0, maxChars - 1).trimEnd()}…`
}

function truncateErrorLine(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return ''
  }
  if (text.length <= maxChars) {
    return text
  }
  if (maxChars <= 3) {
    return text.slice(0, maxChars)
  }
  return `${text.slice(0, maxChars - 3).trimEnd()}...`
}

function startsLikeHtmlPayload(trimmed: string): boolean {
  if (trimmed.startsWith('<')) {
    return true
  }
  const prefixMatch = HTML_ERROR_PREFIX_PATTERN.exec(trimmed)
  return prefixMatch !== null && trimmed[prefixMatch[0].length] === '<'
}

function hasLeadingHtmlDoctype(trimmed: string): boolean {
  if (/^<!doctype\s+html\b[^>]*>/i.test(trimmed)) {
    return true
  }
  const prefixMatch = HTML_ERROR_PREFIX_PATTERN.exec(trimmed)
  if (prefixMatch === null) {
    return false
  }
  return /^<!doctype\s+html\b[^>]*>/i.test(trimmed.slice(prefixMatch[0].length))
}

function hasHtmlShapedPairedBlock(trimmed: string): boolean {
  if (!startsLikeHtmlPayload(trimmed)) {
    return false
  }
  const blockMatch = HTML_PAIRED_BLOCK_TAG_PATTERN.exec(trimmed)
  if (!blockMatch?.[1]) {
    return false
  }
  const matchedTag = blockMatch[1].toLowerCase()
  const tagPattern = /<([a-z][a-z0-9]*)\b[^>]*>/gi
  let tagMatch: RegExpExecArray | null
  while ((tagMatch = tagPattern.exec(trimmed)) !== null) {
    const tagName = tagMatch[1]?.toLowerCase()
    if (tagName !== undefined && tagName !== matchedTag && HTML_STRUCTURAL_TAG_NAMES.has(tagName)) {
      return true
    }
  }
  return false
}

export function isHtmlErrorPayload(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || !trimmed.includes('<')) {
    return false
  }
  if (hasLeadingHtmlDoctype(trimmed) || HTML_DOCTYPE_WITH_TAG_PATTERN.test(trimmed)) {
    return true
  }
  if (
    HTML_OPEN_TO_SECTION_PATTERN.test(trimmed) ||
    HTML_PAIRED_ROOT_PATTERN.test(trimmed) ||
    HTML_HEAD_TO_BODY_PATTERN.test(trimmed) ||
    HTML_PAIRED_SECTION_WITH_CHILD_PATTERN.test(trimmed) ||
    HTML_CLOSING_DOC_PAIR_PATTERN.test(trimmed)
  ) {
    return true
  }
  return hasHtmlShapedPairedBlock(trimmed)
}

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase()
    const mapped = HTML_ENTITY_MAP[lower]
    if (mapped !== undefined) {
      return mapped
    }
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16)
      return Number.isFinite(code) && code >= 0x20 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10)
      return Number.isFinite(code) && code >= 0x20 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match
    }
    return match
  })
}

function extractFirstTagText(html: string, tagName: string): string | null {
  const pattern = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i')
  const match = pattern.exec(html)
  if (!match?.[1]) {
    return null
  }
  const stripped = collapseWhitespace(decodeHtmlEntities(match[1].replace(/<[^>]+>/g, ' ')))
  return stripped.length > 0 ? stripped : null
}

function extractHttpStatus(text: string): string | null {
  const patterns: readonly RegExp[] = [
    /\bHTTP(?:\/\d(?:\.\d)?)?\s+([45]\d{2})(?:\s+([A-Za-z][A-Za-z\s-]{1,32}))?/i,
    /\bstatus(?:\s+code)?[:=\s]+([45]\d{2})\b/i,
    /\berror(?:\s+code)?[:\s]+([45]\d{2}|10\d{2})\b/i,
    /^\s*(?:error:\s*)?([45]\d{2})\b(?:\s+([A-Za-z][A-Za-z\s-]{1,32}))?/i,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match?.[1]) {
      const code = match[1]
      const label = match[2]?.trim()
      if (label !== undefined && label.length > 0 && !/^doctype$/i.test(label)) {
        return `HTTP ${code} ${collapseWhitespace(label)}`
      }
      return `HTTP ${code}`
    }
  }
  return null
}

function extractRayOrRequestId(text: string): string | null {
  const rayMatch =
    /\b(?:cloudflare\s+)?(?:ray\s*id|cf-ray)\b[\s:="'>]*([0-9a-f]{8,32}(?:-[A-Z]{3})?)/i.exec(text)
  if (rayMatch?.[1]) {
    return `Ray ID: ${rayMatch[1]}`
  }
  const reqMatch = /\b(?:request[\s_-]*id|trace[\s_-]*id)\b[\s:="'>]*([A-Za-z0-9_-]{6,64})/i.exec(
    text,
  )
  if (reqMatch?.[1]) {
    return `Request ID: ${reqMatch[1]}`
  }
  return null
}

function stripHtmlBlocksAndTags(html: string): string {
  const withoutHeavyBlocks = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, ' ')
  return collapseWhitespace(decodeHtmlEntities(withoutHeavyBlocks.replace(/<[^>]+>/g, ' ')))
}

function appendTraceIdWithinBudget(base: string, traceId: string, maxChars: number): string {
  const suffix = ` (${traceId})`
  if (base.slice(0, maxChars).toLowerCase().includes(traceId.toLowerCase())) {
    return truncateErrorLine(base, maxChars)
  }
  const allowedBase = Math.max(24, maxChars - suffix.length)
  return `${truncateErrorLine(base, allowedBase)}${suffix}`
}

function summarizeHtmlError(raw: string, maxChars: number): string {
  const firstTagIndex = raw.search(/<!doctype\s+html|<[a-z][^>]*>/i)
  const rawPrefix = firstTagIndex > 0 ? collapseWhitespace(raw.slice(0, firstTagIndex)) : ''
  const htmlPortion = firstTagIndex >= 0 ? raw.slice(firstTagIndex) : raw

  const title = extractFirstTagText(htmlPortion, 'title')
  const h1 = extractFirstTagText(htmlPortion, 'h1')
  const h2 = extractFirstTagText(htmlPortion, 'h2')
  const status =
    extractHttpStatus(rawPrefix) ??
    extractHttpStatus(h1 ?? '') ??
    extractHttpStatus(title ?? '') ??
    extractHttpStatus(htmlPortion)
  const paragraph = extractFirstTagText(htmlPortion, 'p')
  const bodyPlain = stripHtmlBlocksAndTags(htmlPortion)
  const traceId = extractRayOrRequestId(raw)

  const parts: string[] = []
  const cleanedPrefix = rawPrefix.replace(/[:\s-]+$/, '').trim()
  if (cleanedPrefix.length > 0 && cleanedPrefix.length <= 80) {
    if (
      status !== null &&
      new RegExp(`\\b${status.replace(/^HTTP\s+/, '')}\\b`).test(cleanedPrefix)
    ) {
      parts.push(cleanedPrefix)
    } else if (status !== null) {
      parts.push(`${cleanedPrefix} (${status})`)
    } else {
      parts.push(cleanedPrefix)
    }
  } else if (status !== null) {
    parts.push(status)
  } else {
    parts.push('Upstream HTML error')
  }

  const headline = h1 ?? title ?? h2
  if (headline !== null && !parts.some((p) => p.toLowerCase().includes(headline.toLowerCase()))) {
    parts.push(headline)
  }

  const secondaryTitle =
    title !== null &&
    headline !== null &&
    title.toLowerCase() !== headline.toLowerCase() &&
    !headline.toLowerCase().includes(title.toLowerCase()) &&
    !title.toLowerCase().includes(headline.toLowerCase())
      ? title
      : null
  if (secondaryTitle !== null) {
    parts.push(secondaryTitle)
  }

  const detailCandidate = paragraph ?? (headline === null ? bodyPlain : null)
  if (
    detailCandidate !== null &&
    detailCandidate.length > 0 &&
    !parts.some((p) => p.toLowerCase().includes(detailCandidate.toLowerCase()))
  ) {
    const snippetBudget = Math.max(40, Math.floor(maxChars * 0.45))
    parts.push(truncateErrorLine(detailCandidate, snippetBudget))
  }

  let summary = parts.join(' — ')
  if (traceId !== null) {
    summary = appendTraceIdWithinBudget(summary, traceId, maxChars)
  }

  return truncateErrorLine(summary, maxChars)
}

export function summarizeErrorMessage(raw: string, options: SummarizeErrorOptions = {}): string {
  const maxChars = options.maxChars ?? DEFAULT_ERROR_SUMMARY_MAX_CHARS
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return ''
  }

  if (isHtmlErrorPayload(trimmed)) {
    return summarizeHtmlError(trimmed, maxChars)
  }

  const collapsed = collapseWhitespace(trimmed)
  if (collapsed.length <= maxChars) {
    return collapsed
  }

  const traceId = extractRayOrRequestId(collapsed)
  if (traceId !== null) {
    return appendTraceIdWithinBudget(collapsed, traceId, maxChars)
  }

  return truncateErrorLine(collapsed, maxChars)
}

function readFirstString(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'string') {
      const cleaned = collapseWhitespace(val)
      if (cleaned.length > 0) {
        return cleaned
      }
    }
  }
  return undefined
}

function readFirstNumber(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val
    }
  }
  return undefined
}

function normalizeToolCategoryName(toolName: string | undefined): string {
  if (toolName === undefined) {
    return ''
  }
  return toolName
    .trim()
    .replace(/^(?:mcp__supersonic__|supersonic[/_:]|default_api:)/i, '')
    .toLowerCase()
}

export function formatByteSize(bytes: number): string {
  const safeBytes = Math.max(0, Math.floor(bytes))
  if (safeBytes < 1_024) {
    return `${String(safeBytes)} B`
  }
  if (safeBytes < 1_024 * 1_024) {
    return `${(safeBytes / 1_024).toFixed(1)} KB`
  }
  return `${(safeBytes / (1_024 * 1_024)).toFixed(1)} MB`
}

function summarizeFileChangeArray(items: readonly unknown[]): string | undefined {
  const paths: string[] = []
  for (const item of items) {
    if (typeof item === 'string') {
      const cleaned = item.trim()
      if (cleaned.length > 0 && cleaned !== '{…}') {
        paths.push(cleaned)
      }
    } else if (isPlainRecord(item)) {
      const p = readFirstString(item, ['path', 'file_path', 'filePath', 'file', 'target'])
      if (p !== undefined) {
        paths.push(p)
      }
    }
  }
  if (paths.length === 0) {
    return undefined
  }
  if (paths.length === 1) {
    return truncateInline(paths[0] ?? '', MAX_TOOL_TARGET_CHARS)
  }
  const first = paths[0] ?? ''
  const rest = paths.length - 1
  return truncateInline(`${first} (+${String(rest)} more)`, MAX_TOOL_TARGET_CHARS)
}

function formatLineRangeSuffix(record: Readonly<Record<string, unknown>>): string {
  const start = readFirstNumber(record, ['StartLine', 'start_line', 'startLine', 'offset'])
  const end = readFirstNumber(record, ['EndLine', 'end_line', 'endLine'])
  const limit = readFirstNumber(record, ['limit', 'Limit'])
  if (start !== undefined && end !== undefined) {
    return `:L${String(start)}-L${String(end)}`
  }
  if (start !== undefined && limit !== undefined) {
    return `:L${String(start)}+${String(limit)}`
  }
  if (start !== undefined) {
    return `:L${String(start)}`
  }
  return ''
}

function summarizeGenericRecord(record: Readonly<Record<string, unknown>>): string | undefined {
  const direct = readFirstString(record, [
    'Path',
    'path',
    'file_path',
    'filePath',
    'AbsolutePath',
    'TargetFile',
    'DirectoryPath',
    'SearchPath',
    'CommandLine',
    'command',
    'cmd',
    'pattern',
    'Pattern',
    'query',
    'Query',
    'url',
    'Url',
    'task_id',
    'document_id',
    'board_id',
    'status',
    'role',
    'summary',
    'title',
    'name',
    'id',
    'message',
  ])
  if (direct !== undefined) {
    return truncateInline(direct, MAX_TOOL_TARGET_CHARS)
  }

  const pairs: string[] = []
  for (const [key, val] of Object.entries(record)) {
    if (pairs.length >= 2) {
      break
    }
    if (typeof val === 'string') {
      const cleaned = collapseWhitespace(val)
      if (cleaned.length > 0) {
        pairs.push(`${key}=${truncateInline(cleaned, 36)}`)
      }
    } else if (typeof val === 'number' || typeof val === 'boolean') {
      pairs.push(`${key}=${String(val)}`)
    }
  }
  if (pairs.length === 0) {
    return undefined
  }
  return truncateInline(pairs.join(' '), MAX_TOOL_TARGET_CHARS)
}

/**
 * Extracts a concise human-readable target from `toolArgs` across `claude-code`,
 * `codex`, `antigravity`, `pi`, `opencode`, `grok`, and Supersonic MCP tools.
 */
export function summarizeToolCallTarget(
  toolName: string | undefined,
  toolArgs: unknown,
): string | undefined {
  if (toolArgs === undefined || toolArgs === null) {
    return undefined
  }
  if (typeof toolArgs === 'string') {
    const cleaned = collapseWhitespace(toolArgs)
    return cleaned.length > 0 ? truncateInline(cleaned, MAX_TOOL_TARGET_CHARS) : undefined
  }
  if (Array.isArray(toolArgs)) {
    return summarizeFileChangeArray(toolArgs)
  }
  if (!isPlainRecord(toolArgs)) {
    return undefined
  }

  const normalized = normalizeToolCategoryName(toolName)

  if (
    normalized === 'read_file' ||
    normalized === 'read' ||
    normalized === 'view_file' ||
    normalized === 'edit_file' ||
    normalized === 'edit' ||
    normalized === 'search_replace' ||
    normalized === 'multi_edit' ||
    normalized === 'multiedit' ||
    normalized === 'write_file' ||
    normalized === 'write' ||
    normalized === 'create_file' ||
    normalized === 'delete_file' ||
    normalized === 'list_dir' ||
    normalized === 'ls' ||
    normalized === 'glob' ||
    normalized === 'find_by_name' ||
    normalized === 'file_change'
  ) {
    if (Array.isArray(toolArgs['changes'])) {
      const changed = summarizeFileChangeArray(toolArgs['changes'])
      if (changed !== undefined) {
        return changed
      }
    }
    const filePath = readFirstString(toolArgs, [
      'Path',
      'path',
      'file_path',
      'filePath',
      'AbsolutePath',
      'TargetFile',
      'DirectoryPath',
      'target_directory',
      'SearchPath',
      'filename',
      'file',
      'pattern',
      'Pattern',
      'target',
      'uri',
    ])
    if (filePath !== undefined) {
      const suffix =
        normalized === 'read_file' || normalized === 'read' || normalized === 'view_file'
          ? formatLineRangeSuffix(toolArgs)
          : ''
      return truncateInline(`${filePath}${suffix}`, MAX_TOOL_TARGET_CHARS)
    }
  }

  if (
    normalized === 'run_command' ||
    normalized === 'run_terminal_command' ||
    normalized === 'bash' ||
    normalized === 'shell' ||
    normalized === 'command_execution' ||
    normalized === 'execute' ||
    normalized === 'exec' ||
    normalized === 'terminal'
  ) {
    const cmd = readFirstString(toolArgs, ['CommandLine', 'command', 'cmd', 'script'])
    if (cmd !== undefined) {
      return truncateInline(cmd, MAX_TOOL_TARGET_CHARS)
    }
    if (Array.isArray(toolArgs['command'])) {
      const joined = toolArgs['command']
        .filter((part): part is string => typeof part === 'string')
        .join(' ')
      const cleaned = collapseWhitespace(joined)
      if (cleaned.length > 0) {
        return truncateInline(cleaned, MAX_TOOL_TARGET_CHARS)
      }
    }
  }

  if (
    normalized === 'grep' ||
    normalized === 'grep_search' ||
    normalized === 'search' ||
    normalized === 'ripgrep' ||
    normalized === 'rg' ||
    normalized === 'find' ||
    normalized === 'web_search' ||
    normalized === 'search_web' ||
    normalized === 'webfetch' ||
    normalized === 'web_fetch' ||
    normalized === 'fetch' ||
    normalized === 'read_url'
  ) {
    const query = readFirstString(toolArgs, [
      'pattern',
      'Pattern',
      'query',
      'Query',
      'regex',
      'url',
      'Url',
      'URL',
    ])
    const scope = readFirstString(toolArgs, ['path', 'Path', 'SearchPath', 'directory', 'glob'])
    if (query !== undefined && scope !== undefined) {
      return truncateInline(`"${query}" in ${scope}`, MAX_TOOL_TARGET_CHARS)
    }
    if (query !== undefined) {
      return truncateInline(query, MAX_TOOL_TARGET_CHARS)
    }
  }

  // Supersonic MCP coordination tools
  if (normalized === 'handoff') {
    const status = readFirstString(toolArgs, ['status'])
    const role = readFirstString(toolArgs, ['role'])
    const assignee = readFirstString(toolArgs, ['assignee_handle'])
    const destination =
      assignee !== undefined
        ? `@${assignee}`
        : role !== undefined
          ? role
          : toolArgs['assignee_kind'] === 'human'
            ? 'human'
            : undefined
    if (status !== undefined && destination !== undefined) {
      return truncateInline(`→ ${status} (${destination})`, MAX_TOOL_TARGET_CHARS)
    }
    if (status !== undefined) {
      return truncateInline(`→ ${status}`, MAX_TOOL_TARGET_CHARS)
    }
  }

  if (normalized === 'claim' || normalized === 'read_task' || normalized === 'renew') {
    const taskId = readFirstString(toolArgs, ['task_id'])
    const role = readFirstString(toolArgs, ['role'])
    const mode = readFirstString(toolArgs, ['mode'])
    if (taskId !== undefined && mode !== undefined) {
      return truncateInline(`${taskId} (${mode})`, MAX_TOOL_TARGET_CHARS)
    }
    if (taskId !== undefined) {
      return truncateInline(taskId, MAX_TOOL_TARGET_CHARS)
    }
    if (role !== undefined) {
      return truncateInline(`role=${role}`, MAX_TOOL_TARGET_CHARS)
    }
  }

  if (normalized === 'checkpoint') {
    const message = readFirstString(toolArgs, ['checkpoint'])
    if (message !== undefined) {
      return truncateInline(message, MAX_TOOL_TARGET_CHARS)
    }
  }

  if (normalized === 'search_workspace') {
    const query = readFirstString(toolArgs, ['query'])
    if (query !== undefined) {
      return truncateInline(`"${query}"`, MAX_TOOL_TARGET_CHARS)
    }
  }

  return summarizeGenericRecord(toolArgs)
}

export function formatToolCallSummary(
  toolName: string | undefined,
  toolArgs: unknown,
  fallbackText?: string,
): string {
  const name = toolName?.trim()
  const target = summarizeToolCallTarget(name, toolArgs)
  if (name !== undefined && name.length > 0) {
    return target !== undefined && target.length > 0 ? `${name} ${target}` : name
  }
  if (target !== undefined && target.length > 0) {
    return target
  }
  if (fallbackText !== undefined && fallbackText.trim().length > 0) {
    return truncateInline(collapseWhitespace(fallbackText), MAX_TOOL_TARGET_CHARS)
  }
  return 'tool_call'
}

/**
 * Bounds large nested strings in `toolArgs` (such as full file contents passed to
 * `write_file`/`edit_file`) so live stream state never retains multi-KB payloads.
 */
export function sanitizeToolArgsForStream(toolArgs: unknown, depth = 0): unknown {
  if (toolArgs === undefined || toolArgs === null) {
    return toolArgs
  }
  if (typeof toolArgs === 'string') {
    if (toolArgs.length <= MAX_STORED_TOOL_ARG_STRING_CHARS) {
      return toolArgs
    }
    return `${toolArgs.slice(0, MAX_STORED_TOOL_ARG_STRING_CHARS - 1)}…`
  }
  if (typeof toolArgs === 'number' || typeof toolArgs === 'boolean') {
    return toolArgs
  }
  if (depth >= 2) {
    return Array.isArray(toolArgs) ? `[${String(toolArgs.length)} items]` : '{…}'
  }
  if (Array.isArray(toolArgs)) {
    return toolArgs.slice(0, 8).map((item) => sanitizeToolArgsForStream(item, depth + 1))
  }
  if (isPlainRecord(toolArgs)) {
    const result: Record<string, unknown> = {}
    let count = 0
    for (const [key, value] of Object.entries(toolArgs)) {
      if (count >= 10) {
        break
      }
      result[key] = sanitizeToolArgsForStream(value, depth + 1)
      count += 1
    }
    return result
  }
  return undefined
}

function stripControlSequencesForPreview(text: string): string {
  let out = ''
  for (let i = 0; i < text.length;) {
    const code = text.charCodeAt(i)
    if (code === 0x1b) {
      const next = text.charCodeAt(i + 1)
      if (next === 0x5b) {
        let j = i + 2
        while (j < text.length) {
          const c = text.charCodeAt(j)
          j += 1
          if (c >= 0x40 && c <= 0x7e) {
            break
          }
        }
        i = j
        continue
      }
      if (next === 0x5d) {
        let j = i + 2
        while (j < text.length) {
          const c = text.charCodeAt(j)
          if (c === 0x07) {
            j += 1
            break
          }
          if (c === 0x1b && text.charCodeAt(j + 1) === 0x5c) {
            j += 2
            break
          }
          j += 1
        }
        i = j
        continue
      }
    }
    if (code === 0x0d) {
      if (text.charCodeAt(i + 1) === 0x0a) {
        i += 2
      } else {
        i += 1
      }
      out += '\n'
      continue
    }
    out += text[i] ?? ''
    i += 1
  }
  return out
}

function looksLikeJsonBlob(trimmed: string): boolean {
  if (trimmed.length < 2) {
    return false
  }
  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  if ((first === '{' && last === '}') || (first === '[' && last === ']')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      return typeof parsed === 'object' && parsed !== null
    } catch {
      return false
    }
  }
  return false
}

export function summarizeToolOutput(
  toolOutput: string | undefined,
  isError = false,
): ToolOutputSummary {
  if (toolOutput === undefined || toolOutput.length === 0) {
    const statsLabel = isError ? 'error' : 'empty'
    return {
      summary: isError ? 'Tool failed with no output' : statsLabel,
      statsLabel,
      lineCount: 0,
      byteLength: 0,
      isJsonBlob: false,
    }
  }

  const byteLength = Buffer.byteLength(toolOutput, 'utf8')
  const normalized = stripControlSequencesForPreview(toolOutput)
  const rawLines = normalized.split('\n')
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop()
  }
  const lineCount = rawLines.length
  const sizeLabel = formatByteSize(byteLength)
  const linesLabel = `${String(lineCount)} ${lineCount === 1 ? 'line' : 'lines'}`
  const statsLabel = `${linesLabel} · ${sizeLabel}`

  if (isError) {
    const sanitized = summarizeErrorMessage(normalized, { maxChars: 240 })
    const boundedOutput =
      normalized.length <= MAX_STORED_TOOL_OUTPUT_CHARS
        ? normalized
        : `${normalized.slice(0, MAX_STORED_TOOL_OUTPUT_CHARS)}…`
    return {
      summary: sanitized,
      statsLabel: `ERROR · ${statsLabel}`,
      lineCount,
      byteLength,
      isJsonBlob: false,
      boundedOutput,
    }
  }

  const trimmed = normalized.trim()
  const isJsonBlob = looksLikeJsonBlob(trimmed)
  const boundedOutput =
    normalized.length <= MAX_STORED_TOOL_OUTPUT_CHARS
      ? normalized
      : `${normalized.slice(0, MAX_STORED_TOOL_OUTPUT_CHARS)}\n… (${statsLabel} total)`

  return {
    summary: statsLabel,
    statsLabel,
    lineCount,
    byteLength,
    isJsonBlob,
    boundedOutput,
  }
}

export function extractToolOutputLines(
  toolOutput: string | undefined,
  maxLines: number,
  options?: { readonly allowJsonBlob?: boolean; readonly maxLineChars?: number },
): { readonly lines: readonly string[]; readonly truncatedCount: number } {
  if (toolOutput === undefined || toolOutput.trim().length === 0) {
    return { lines: [], truncatedCount: 0 }
  }
  const normalized = stripControlSequencesForPreview(toolOutput)
  const trimmed = normalized.trim()
  if (options?.allowJsonBlob !== true && looksLikeJsonBlob(trimmed)) {
    return { lines: [], truncatedCount: 0 }
  }

  const maxChars = options?.maxLineChars ?? 180
  const rawLines = normalized.split('\n')
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop()
  }
  const nonEmpty = rawLines.map((line) => line.trimEnd()).filter((line) => line.trim().length > 0)
  const visible = nonEmpty.slice(0, maxLines).map((line) => truncateInline(line, maxChars))
  const truncatedCount = Math.max(0, nonEmpty.length - visible.length)
  return { lines: visible, truncatedCount }
}
