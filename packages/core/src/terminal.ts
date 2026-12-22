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
