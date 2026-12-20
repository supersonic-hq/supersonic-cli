export interface TerminalEnvOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}

export interface TerminalEnvironment {
  isSsh: boolean
  isHeadless: boolean
  canOpenLocalBrowser: boolean
  reason?: 'ssh' | 'no_display'
}

export function isSshSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env['SSH_CONNECTION']?.trim() || env['SSH_TTY']?.trim() || env['SSH_CLIENT']?.trim(),
  )
}

export function detectTerminalEnvironment(options: TerminalEnvOptions = {}): TerminalEnvironment {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const isSsh = isSshSession(env)

  if (isSsh) {
    return {
      isSsh: true,
      isHeadless: true,
      canOpenLocalBrowser: false,
      reason: 'ssh',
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
