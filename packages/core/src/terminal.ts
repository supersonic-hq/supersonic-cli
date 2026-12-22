import { execFileSync } from 'node:child_process'

export interface TerminalEnvOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  /**
   * Optional override for testing or custom host detection of whether a local
   * `herdr-app` GUI process is running on this machine.
   */
  isLocalHerdrGuiRunning?: () => boolean
}

export type RemoteTerminalReason = 'ssh' | 'no_display' | 'remote_herdr' | 'remote_env'

export interface TerminalEnvironment {
  isSsh: boolean
  isHeadless: boolean
  canOpenLocalBrowser: boolean
  reason?: RemoteTerminalReason
}

export function isSshSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env['SSH_CONNECTION']?.trim() || env['SSH_TTY']?.trim() || env['SSH_CLIENT']?.trim(),
  )
}

export function isHerdrTerminalSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env['HC_TERMINAL_SOCKET']?.trim() || env['HC_TERMINAL_ID']?.trim())
}

function parseRemoteEnvOverride(env: NodeJS.ProcessEnv): boolean | undefined {
  const raw = env['SUPERSONIC_REMOTE']?.trim().toLowerCase()
  if (!raw) {
    return undefined
  }
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') {
    return true
  }
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') {
    return false
  }
  return undefined
}

export function isLocalHerdrGuiRunning(platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'darwin' && platform !== 'linux') {
    return true
  }
  try {
    execFileSync('pgrep', ['-x', 'herdr-app'], {
      stdio: 'ignore',
      timeout: 200,
    })
    return true
  } catch {
    return false
  }
}

export function detectTerminalEnvironment(options: TerminalEnvOptions = {}): TerminalEnvironment {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const isSsh = isSshSession(env)
  const remoteOverride = parseRemoteEnvOverride(env)

  if (remoteOverride === true) {
    return {
      isSsh,
      isHeadless: true,
      canOpenLocalBrowser: false,
      reason: 'remote_env',
    }
  }

  if (isSsh) {
    return {
      isSsh: true,
      isHeadless: true,
      canOpenLocalBrowser: false,
      reason: 'ssh',
    }
  }

  if (remoteOverride !== false && isHerdrTerminalSession(env)) {
    const hasLocalGui = options.isLocalHerdrGuiRunning
      ? options.isLocalHerdrGuiRunning()
      : isLocalHerdrGuiRunning(platform)
    if (!hasLocalGui) {
      return {
        isSsh: false,
        isHeadless: true,
        canOpenLocalBrowser: false,
        reason: 'remote_herdr',
      }
    }
  }

  const requiresDisplayEnv = platform !== 'darwin' && platform !== 'win32'
  const hasDisplay = Boolean(env['DISPLAY']?.trim() || env['WAYLAND_DISPLAY']?.trim())
  if (requiresDisplayEnv && !hasDisplay) {
    return {
      isSsh: false,
      isHeadless: true,
      canOpenLocalBrowser: false,
      reason: 'no_display',
    }
  }

  return {
    isSsh: false,
    isHeadless: false,
    canOpenLocalBrowser: true,
  }
}

export function formatSshPortForwardHint(port: number, remoteHost = '<remote-host>'): string {
  const host = remoteHost.trim() || '<remote-host>'
  return `ssh -L 127.0.0.1:${String(port)}:127.0.0.1:${String(port)} ${host}`
}

export function formatOsc8Hyperlink(url: string, label: string = url): string {
  return `\u001b]8;;${url}\u001b\\${label}\u001b]8;;\u001b\\`
}

export function encodeOsc52Clipboard(text: string): string {
  const encoded = Buffer.from(text, 'utf8').toString('base64')
  return `\u001b]52;c;${encoded}\u0007`
}

export function emitOsc52Clipboard(
  output: { write: (chunk: string) => unknown },
  text: string,
): string {
  const sequence = encodeOsc52Clipboard(text)
  output.write(sequence)
  return sequence
}

export function formatTerminalLinkLine(url: string, label?: string): string {
  const cleanLabel = label?.trim()
  const hyperlink = formatOsc8Hyperlink(url, cleanLabel || url)
  if (cleanLabel && cleanLabel !== url) {
    return `${hyperlink} (${url})`
  }
  return hyperlink
}

export type Osc7501State = 'idle' | 'working' | 'blocked' | 'done' | 'error'

export interface Osc7501Metadata {
  taskKey?: string
  role?: string
  runId?: string
  reason?: string
}

function sanitizeOscValue(value: string): string {
  let out = ''
  for (const ch of value) {
    const code = ch.charCodeAt(0)
    if (code < 0x20 || code === 0x7f || ch === ';') {
      out += ' '
    } else {
      out += ch
    }
  }
  return out.trim()
}

export function encodeOsc7501(state: Osc7501State, meta?: Osc7501Metadata): string {
  const parts: string[] = [`state=${state}`]
  if (meta?.taskKey) {
    const value = sanitizeOscValue(meta.taskKey)
    if (value) {
      parts.push(`task=${value}`)
    }
  }
  if (meta?.role) {
    const value = sanitizeOscValue(meta.role)
    if (value) {
      parts.push(`role=${value}`)
    }
  }
  if (meta?.runId) {
    const value = sanitizeOscValue(meta.runId)
    if (value) {
      parts.push(`run_id=${value}`)
    }
  }
  if (meta?.reason) {
    const value = sanitizeOscValue(meta.reason)
    if (value) {
      parts.push(`reason=${value}`)
    }
  }
  return `\u001b]7501;${parts.join(';')}\u0007`
}

export function emitOsc7501(
  output: { write: (chunk: string) => unknown },
  state: Osc7501State,
  meta?: Osc7501Metadata,
): string {
  const sequence = encodeOsc7501(state, meta)
  output.write(sequence)
  return sequence
}

export function encodeOscWindowTitle(title: string): string {
  let safe = ''
  for (let i = 0; i < title.length; i += 1) {
    const code = title.charCodeAt(i)
    safe += code <= 0x1f || code === 0x7f ? ' ' : title[i]!
  }
  const trimmed = safe.trim()
  return `\u001b]0;${trimmed}\u0007\u001b]2;${trimmed}\u0007`
}

export function encodeOsc7501Title(title: string): string {
  const safe = sanitizeOscValue(title)
  return `\u001b]7501;title=${safe}\u0007`
}

export interface ParsedOsc7501Event {
  state?: Osc7501State
  kind?: string
  msg?: string
  reason?: string
  title?: string
  taskKey?: string
  role?: string
  runId?: string
}

const COLON_KEY_PREFIX_RE = /^:[A-Za-z0-9_-]+=/
const MAX_PENDING_OSC_BYTES = 4096

function parseOsc7501State(value: string): Osc7501State | undefined {
  switch (value.toLowerCase()) {
    case 'idle':
      return 'idle'
    case 'working':
      return 'working'
    case 'blocked':
      return 'blocked'
    case 'done':
      return 'done'
    case 'error':
      return 'error'
    default:
      return undefined
  }
}

function decodeOscFieldValue(raw: string, wasQuoted: boolean): string {
  if (wasQuoted) {
    return raw.trim()
  }
  let decoded = raw
  if (raw.includes('%')) {
    try {
      decoded = decodeURIComponent(raw)
    } catch {
      decoded = raw
    }
  }
  return decoded.trim()
}

export function parseOsc7501Payload(payload: string): ParsedOsc7501Event | null {
  const trimmed = payload.trim()
  if (!trimmed) {
    return null
  }

  const event: ParsedOsc7501Event = {}
  let matchedAny = false
  let i = 0

  while (i < trimmed.length) {
    while (i < trimmed.length && (trimmed[i] === ';' || trimmed[i] === ':' || trimmed[i] === ' ')) {
      i += 1
    }
    if (i >= trimmed.length) {
      break
    }

    const eqIdx = trimmed.indexOf('=', i)
    if (eqIdx === -1) {
      break
    }

    const rawKey = trimmed.slice(i, eqIdx).trim().toLowerCase()
    i = eqIdx + 1

    let rawValue = ''
    let wasQuoted = false
    if (trimmed[i] === '"') {
      wasQuoted = true
      i += 1
      while (i < trimmed.length) {
        const ch = trimmed[i]!
        if (ch === '\\' && i + 1 < trimmed.length) {
          rawValue += trimmed[i + 1]!
          i += 2
          continue
        }
        if (ch === '"') {
          i += 1
          break
        }
        rawValue += ch
        i += 1
      }
    } else {
      const start = i
      while (i < trimmed.length) {
        const ch = trimmed[i]!
        if (ch === ';') {
          break
        }
        if (ch === ':' && COLON_KEY_PREFIX_RE.test(trimmed.slice(i))) {
          break
        }
        i += 1
      }
      rawValue = trimmed.slice(start, i)
    }

    const value = decodeOscFieldValue(rawValue, wasQuoted)
    if (!rawKey || !value) {
      continue
    }

    switch (rawKey) {
      case 'state': {
        const parsedState = parseOsc7501State(value)
        if (parsedState) {
          event.state = parsedState
          matchedAny = true
        }
        break
      }
      case 'kind':
        event.kind = value
        matchedAny = true
        break
      case 'msg':
      case 'message':
        event.msg = value
        matchedAny = true
        break
      case 'reason':
        event.reason = value
        matchedAny = true
        break
      case 'title':
        event.title = value
        matchedAny = true
        break
      case 'task':
        event.taskKey = value
        matchedAny = true
        break
      case 'role':
        event.role = value
        matchedAny = true
        break
      case 'run_id':
        event.runId = value
        matchedAny = true
        break
    }
  }

  return matchedAny ? event : null
}

function findOscTerminator(
  text: string,
  fromIndex: number,
): { bodyEnd: number; nextIndex: number } | null {
  for (let i = fromIndex; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\u0007') {
      return { bodyEnd: i, nextIndex: i + 1 }
    }
    if (ch === '\u001b' && i + 1 < text.length && text[i + 1] === '\\') {
      return { bodyEnd: i, nextIndex: i + 2 }
    }
  }
  return null
}

function rewriteOsc7501TitleBody(
  body: string,
  safePinnedTitle: string,
): { rewritten: string; hadTitle: boolean } {
  let out = ''
  let hadTitle = false
  let i = 0

  while (i < body.length) {
    const isBoundary = i === 0 || body[i - 1] === ';' || body[i - 1] === ':'
    if (isBoundary && body.slice(i, i + 6).toLowerCase() === 'title=') {
      hadTitle = true
      out += `title=${safePinnedTitle}`
      i += 6
      if (body[i] === '"') {
        i += 1
        while (i < body.length) {
          if (body[i] === '\\' && i + 1 < body.length) {
            i += 2
            continue
          }
          if (body[i] === '"') {
            i += 1
            break
          }
          i += 1
        }
      } else {
        while (i < body.length) {
          const ch = body[i]!
          if (ch === ';') {
            break
          }
          if (ch === ':' && COLON_KEY_PREFIX_RE.test(body.slice(i))) {
            break
          }
          i += 1
        }
      }
      continue
    }

    out += body[i]!
    i += 1
  }

  return { rewritten: out, hadTitle }
}

export interface Osc7501StreamParser {
  feed(chunk: string): void
  flush(): void
}

export function createOsc7501StreamParser(
  onEvent: (event: ParsedOsc7501Event) => void,
): Osc7501StreamParser {
  let pending = ''

  const processBuffer = (flushRemainder: boolean) => {
    let cursor = 0
    while (cursor < pending.length) {
      const escIdx = pending.indexOf('\u001b', cursor)
      if (escIdx === -1) {
        pending = ''
        return
      }
      if (escIdx === pending.length - 1) {
        pending = flushRemainder ? '' : '\u001b'
        return
      }
      if (pending[escIdx + 1] !== ']') {
        cursor = escIdx + 1
        continue
      }

      const term = findOscTerminator(pending, escIdx + 2)
      if (!term) {
        const tail = pending.slice(escIdx)
        if (flushRemainder || tail.length > MAX_PENDING_OSC_BYTES) {
          pending = ''
        } else {
          pending = tail
        }
        return
      }

      const content = pending.slice(escIdx + 2, term.bodyEnd)
      if (content.startsWith('7501;')) {
        const parsed = parseOsc7501Payload(content.slice(5))
        if (parsed) {
          onEvent(parsed)
        }
      }
      cursor = term.nextIndex
    }
    pending = ''
  }

  return {
    feed(chunk: string) {
      if (!chunk) {
        return
      }
      pending += chunk
      processBuffer(false)
    },
    flush() {
      if (pending) {
        processBuffer(true)
      }
    },
  }
}

export interface AttachedOscTitleSanitizer {
  feed(chunk: string): string
  flush(): string
}

export function createAttachedOscTitleSanitizer(pinnedTitle: string): AttachedOscTitleSanitizer {
  const safePinned = sanitizeOscValue(pinnedTitle)
  const pinnedWindowSeq = encodeOscWindowTitle(pinnedTitle)
  const pinned7501TitleSeq = encodeOsc7501Title(pinnedTitle)
  const pinnedBothSeq = `${pinnedWindowSeq}${pinned7501TitleSeq}`
  let pending = ''

  const processBuffer = (flushRemainder: boolean): string => {
    let out = ''
    let cursor = 0

    while (cursor < pending.length) {
      const escIdx = pending.indexOf('\u001b', cursor)
      if (escIdx === -1) {
        out += pending.slice(cursor)
        pending = ''
        return out
      }

      if (escIdx > cursor) {
        out += pending.slice(cursor, escIdx)
      }

      if (escIdx === pending.length - 1) {
        if (flushRemainder) {
          out += '\u001b'
          pending = ''
        } else {
          pending = '\u001b'
        }
        return out
      }

      if (pending[escIdx + 1] !== ']') {
        out += '\u001b'
        cursor = escIdx + 1
        continue
      }

      const term = findOscTerminator(pending, escIdx + 2)
      if (!term) {
        const tail = pending.slice(escIdx)
        if (flushRemainder || tail.length > MAX_PENDING_OSC_BYTES) {
          out += tail
          pending = ''
        } else {
          pending = tail
        }
        return out
      }

      const fullSeq = pending.slice(escIdx, term.nextIndex)
      const content = pending.slice(escIdx + 2, term.bodyEnd)
      const semiIdx = content.indexOf(';')

      if (semiIdx !== -1) {
        const oscCode = content.slice(0, semiIdx)
        const oscBody = content.slice(semiIdx + 1)

        if (oscCode === '0' || oscCode === '2') {
          out += pinnedBothSeq
        } else if (oscCode === '7501') {
          const rewritten = rewriteOsc7501TitleBody(oscBody, safePinned)
          if (rewritten.hadTitle) {
            out += `\u001b]7501;${rewritten.rewritten}\u0007${pinnedWindowSeq}`
          } else {
            out += fullSeq
          }
        } else {
          out += fullSeq
        }
      } else {
        out += fullSeq
      }

      cursor = term.nextIndex
    }

    pending = ''
    return out
  }

  return {
    feed(chunk: string): string {
      if (!chunk) {
        return ''
      }
      pending += chunk
      return processBuffer(false)
    },
    flush(): string {
      if (!pending) {
        return ''
      }
      return processBuffer(true)
    },
  }
}
