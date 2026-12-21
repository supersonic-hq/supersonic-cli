/**
 * Strictly XSS-safe Markdown-to-HTML renderer for the sandboxed Orca sidebar
 * Docs viewer (Read mode).
 *
 * Security invariants:
 * - Zero raw HTML pass-through: every text fragment is HTML-escaped before any
 *   safe markup tags are constructed.
 * - Links allow only `http:` and `https:` schemes (parsed with `new URL`);
 *   `javascript:`, `data:`, `vbscript:`, `file:`, and malformed URLs render as
 *   plain escaped text.
 * - Safe links emit `data-action="open-link" data-url="..."` so clicks route
 *   through the sidebar's `openWebIn` (`embedded` / `external`) opener.
 */

export function escapeMarkdownHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function sanitizeSafeLinkUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return null
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) {
      return null
    }
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    if (parsed.username || parsed.password) {
      return null
    }
    return parsed.href
  } catch {
    return null
  }
}

function formatTextSegment(escapedText: string): string {
  let out = escapedText
  // Bold (**text** or __text__)
  out = out.replaceAll(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  out = out.replaceAll(/(^|[\s(])__([^_]+)__(?=$|[\s).,;:!?])/g, '$1<strong>$2</strong>')
  // Strikethrough (~~text~~)
  out = out.replaceAll(/~~([^~]+)~~/g, '<del>$1</del>')
  // Italic (*text* or _text_)
  out = out.replaceAll(/(^|[\s(])\*([^*]+)\*(?=$|[\s).,;:!?])/g, '$1<em>$2</em>')
  out = out.replaceAll(/(^|[\s(])_([^_]+)_(?=$|[\s).,;:!?])/g, '$1<em>$2</em>')
  return out
}

function renderInlineWithoutCode(raw: string): string {
  // Parse Markdown links `[label](url)` on the raw string so URLs are validated
  // before escaping, while non-link segments are strictly escaped.
  const linkPattern = /\[([^\]]+)\]\(([^)\s]+(?:\s+"[^"]*")?)\)/g
  let result = ''
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = linkPattern.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      result += formatTextSegment(escapeMarkdownHtml(raw.slice(lastIndex, match.index)))
    }
    const label = match[1] ?? ''
    const urlPart = (match[2] ?? '').replace(/\s+"[^"]*"$/, '')
    const safeUrl = sanitizeSafeLinkUrl(urlPart)
    const formattedLabel = formatTextSegment(escapeMarkdownHtml(label))
    if (safeUrl) {
      const escapedUrl = escapeMarkdownHtml(safeUrl)
      result += `<a href="${escapedUrl}" class="md-link" data-action="open-link" data-url="${escapedUrl}" rel="noopener noreferrer">${formattedLabel}</a>`
    } else {
      result += formattedLabel
    }
    lastIndex = match.index + match[0].length
  }

  if (lastIndex < raw.length) {
    result += formatTextSegment(escapeMarkdownHtml(raw.slice(lastIndex)))
  }
  return result
}

function renderInlineMarkdown(raw: string): string {
  // Split inline code spans first so Markdown syntax inside backticks stays literal.
  const parts: string[] = []
  let cursor = 0

  while (cursor < raw.length) {
    const tickStart = raw.indexOf('`', cursor)
    if (tickStart === -1) {
      parts.push(renderInlineWithoutCode(raw.slice(cursor)))
      break
    }

    const tickEnd = raw.indexOf('`', tickStart + 1)
    if (tickEnd === -1) {
      parts.push(renderInlineWithoutCode(raw.slice(cursor)))
      break
    }

    if (tickStart > cursor) {
      parts.push(renderInlineWithoutCode(raw.slice(cursor, tickStart)))
    }
    const codeContent = raw.slice(tickStart + 1, tickEnd)
    parts.push(`<code class="md-code">${escapeMarkdownHtml(codeContent)}</code>`)
    cursor = tickEnd + 1
  }

  return parts.join('')
}

function isHorizontalRule(line: string): boolean {
  const trimmed = line.trim()
  return /^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)
}

function matchHeading(line: string): { level: number; text: string } | null {
  const match = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line.trim())
  if (!match) {
    return null
  }
  const hashes = match[1]
  const text = match[2]
  if (!hashes || !text) {
    return null
  }
  return { level: hashes.length, text }
}

function matchUnorderedItem(line: string): { checked: boolean | null; text: string } | null {
  const match = /^\s*[-*+]\s+(.*)$/.exec(line)
  if (!match) {
    return null
  }
  const body = match[1] ?? ''
  const taskMatch = /^\[([ xX])\]\s*(.*)$/.exec(body)
  if (taskMatch) {
    return {
      checked: (taskMatch[1] ?? '').toLowerCase() === 'x',
      text: taskMatch[2] ?? '',
    }
  }
  return { checked: null, text: body }
}

function matchOrderedItem(line: string): string | null {
  const match = /^\s*\d+\.\s+(.*)$/.exec(line)
  return match ? (match[1] ?? '') : null
}

function isBlockStarter(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) {
    return true
  }
  if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
    return true
  }
  if (trimmed.startsWith('>')) {
    return true
  }
  if (isHorizontalRule(trimmed)) {
    return true
  }
  if (matchHeading(line) !== null) {
    return true
  }
  if (matchUnorderedItem(line) !== null || matchOrderedItem(line) !== null) {
    return true
  }
  return false
}

/**
 * Renders Markdown into strictly sanitized HTML safe to inject into the
 * sandboxed Orca sidebar panel.
 */
export function renderSafeMarkdown(markdown: string): string {
  const normalized = markdown.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
  const lines = normalized.split('\n')
  const blocks: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i] ?? ''
    const trimmed = line.trim()

    if (!trimmed) {
      i += 1
      continue
    }

    // Fenced code block (``` or ~~~)
    const fenceMatch = /^(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)/.exec(trimmed)
    if (fenceMatch) {
      const fenceChar = fenceMatch[1]?.[0] ?? '`'
      const fenceLen = fenceMatch[1]?.length ?? 3
      const lang = fenceMatch[2] ?? ''
      const codeLines: string[] = []
      i += 1
      while (i < lines.length) {
        const current = lines[i] ?? ''
        const closeTrimmed = current.trim()
        if (
          closeTrimmed.length >= fenceLen &&
          closeTrimmed.startsWith(fenceChar.repeat(fenceLen)) &&
          closeTrimmed.replaceAll(fenceChar, '') === ''
        ) {
          i += 1
          break
        }
        codeLines.push(current)
        i += 1
      }
      const langMarkup = lang
        ? `<div class="md-code-lang mono">${escapeMarkdownHtml(lang)}</div>`
        : ''
      blocks.push(
        `<div class="md-pre-wrap">${langMarkup}<pre class="md-pre"><code>${escapeMarkdownHtml(codeLines.join('\n'))}</code></pre></div>`,
      )
      continue
    }

    // Heading
    const heading = matchHeading(line)
    if (heading) {
      const tag = `h${String(heading.level)}`
      blocks.push(
        `<${tag} class="md-h md-h${String(heading.level)}">${renderInlineMarkdown(heading.text)}</${tag}>`,
      )
      i += 1
      continue
    }

    // Horizontal rule
    if (isHorizontalRule(line)) {
      blocks.push('<hr class="md-hr" />')
      i += 1
      continue
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = []
      while (i < lines.length) {
        const current = lines[i] ?? ''
        if (!current.trim().startsWith('>')) {
          break
        }
        quoteLines.push(current.trim().replace(/^>\s?/, ''))
        i += 1
      }
      const quoteHtml = quoteLines.map((item) => renderInlineMarkdown(item)).join('<br />')
      blocks.push(`<blockquote class="md-quote">${quoteHtml}</blockquote>`)
      continue
    }

    // Unordered / task list
    if (matchUnorderedItem(line) !== null) {
      const items: string[] = []
      let hasTaskItems = false
      while (i < lines.length) {
        const item = matchUnorderedItem(lines[i] ?? '')
        if (!item) {
          break
        }
        if (item.checked !== null) {
          hasTaskItems = true
          const checkedAttr = item.checked ? ' checked' : ''
          const checkedClass = item.checked ? ' is-checked' : ''
          items.push(
            `<li class="md-task-item${checkedClass}"><input type="checkbox" class="md-checkbox" disabled${checkedAttr} aria-label="${item.checked ? 'Completed item' : 'Incomplete item'}" /><span>${renderInlineMarkdown(item.text)}</span></li>`,
          )
        } else {
          items.push(`<li>${renderInlineMarkdown(item.text)}</li>`)
        }
        i += 1
      }
      const listClass = hasTaskItems ? 'md-list md-task-list' : 'md-list'
      blocks.push(`<ul class="${listClass}">${items.join('')}</ul>`)
      continue
    }

    // Ordered list
    if (matchOrderedItem(line) !== null) {
      const items: string[] = []
      while (i < lines.length) {
        const text = matchOrderedItem(lines[i] ?? '')
        if (text === null) {
          break
        }
        items.push(`<li>${renderInlineMarkdown(text)}</li>`)
        i += 1
      }
      blocks.push(`<ol class="md-list md-ol">${items.join('')}</ol>`)
      continue
    }

    // Paragraph (collect consecutive non-block-starter lines)
    const paraLines: string[] = [trimmed]
    i += 1
    while (i < lines.length && !isBlockStarter(lines[i] ?? '')) {
      paraLines.push((lines[i] ?? '').trim())
      i += 1
    }
    blocks.push(`<p class="md-p">${renderInlineMarkdown(paraLines.join(' '))}</p>`)
  }

  return blocks.join('\n')
}
