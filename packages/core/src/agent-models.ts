import { spawn } from 'node:child_process'
import { OFFICIAL_AGENT_PRESETS, type OfficialMcpClientId } from './agent-clients'

export type AgentModelSource = 'discovered' | 'known'

export interface AgentModelOption {
  readonly id: string
  readonly label?: string
  readonly detail?: string
  readonly source: AgentModelSource
}

export type AgentModelCatalogStatus = 'idle' | 'loading' | 'ready' | 'error'

export interface AgentModelCatalogResult {
  readonly agent: string
  readonly models: readonly AgentModelOption[]
  readonly status: AgentModelCatalogStatus
  readonly error?: string
}

export interface AgentModelProbeCommandSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly parse: (stdout: string) => AgentModelOption[]
}

export const DEFAULT_MODEL_PROBE_TIMEOUT_MS = 3_500

export const DEFAULT_CUSTOM_THINKING_LEVELS: readonly string[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

/**
 * Curated official model aliases & documented IDs for agents without a live CLI model listing command
 * (and fallback metadata when live discovery is unavailable).
 *
 * Verified primary sources:
 * - Claude Code aliases: https://code.claude.com/docs/en/model-config.md#model-aliases
 * - Codex models: https://developers.openai.com/codex/models.md
 * - Grok CLI models: `grok models` (`grok 2.0.31`) / https://docs.grok.com/build
 */
export const KNOWN_AGENT_MODELS: Readonly<
  Partial<Record<OfficialMcpClientId, readonly AgentModelOption[]>>
> = {
  'claude-code': [
    { id: 'opus', label: 'opus', detail: 'Opus alias', source: 'known' },
    { id: 'sonnet', label: 'sonnet', detail: 'Sonnet alias', source: 'known' },
    { id: 'haiku', label: 'haiku', detail: 'Haiku alias', source: 'known' },
    { id: 'fable', label: 'fable', detail: 'Fable alias', source: 'known' },
    { id: 'opusplan', label: 'opusplan', detail: 'Opus plan · Sonnet exec', source: 'known' },
    { id: 'best', label: 'best', detail: 'Best alias', source: 'known' },
    { id: 'opus[1m]', label: 'opus[1m]', detail: 'Opus 1M context', source: 'known' },
    { id: 'sonnet[1m]', label: 'sonnet[1m]', detail: 'Sonnet 1M context', source: 'known' },
  ],
  codex: [
    { id: 'gpt-5.4', label: 'gpt-5.4', source: 'known' },
    { id: 'gpt-5.4-mini', label: 'gpt-5.4-mini', source: 'known' },
    { id: 'gpt-5.3-codex', label: 'gpt-5.3-codex', source: 'known' },
    { id: 'gpt-5.3-codex-spark', label: 'gpt-5.3-codex-spark', source: 'known' },
    { id: 'gpt-5.5', label: 'gpt-5.5', source: 'known' },
    { id: 'gpt-6-sol', label: 'gpt-6-sol', source: 'known' },
    { id: 'gpt-6-luna', label: 'gpt-6-luna', source: 'known' },
    { id: 'gpt-6.2-sol', label: 'gpt-6.2-sol', source: 'known' },
  ],
  grok: [
    { id: 'grok-4.7', label: 'grok-4.7', detail: 'default', source: 'known' },
    { id: 'grok-4.6', label: 'grok-4.6', source: 'known' },
    { id: 'grok-4.5', label: 'grok-4.5', source: 'known' },
  ],
}

/**
 * Parses live `agy models` stdout (`<model-id>\t<display-name>` per line, skipping status lines
 * such as `Fetching available models...`).
 */
export function parseAgyModelsOutput(stdout: string): AgentModelOption[] {
  const seen = new Set<string>()
  const results: AgentModelOption[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      continue
    }
    const tabIdx = trimmed.indexOf('\t')
    if (tabIdx <= 0) {
      continue
    }
    const id = trimmed.slice(0, tabIdx).trim()
    const display = trimmed.slice(tabIdx + 1).trim()
    if (!id || /\s/.test(id) || seen.has(id)) {
      continue
    }
    seen.add(id)
    results.push({
      id,
      label: id,
      ...(display ? { detail: display } : {}),
      source: 'discovered',
    })
  }
  return results
}

/**
 * Parses live `pi --list-models` tabular stdout:
 * `provider  model  context  max-out  thinking  images`
 * Emits `provider/model` IDs matching `pi --model provider/id`.
 */
export function parsePiListModelsOutput(stdout: string): AgentModelOption[] {
  const seen = new Set<string>()
  const results: AgentModelOption[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      continue
    }
    const cols = trimmed.split(/\s+/)
    if (cols.length < 2) {
      continue
    }
    const provider = cols[0]!
    const model = cols[1]!
    if (provider.toLowerCase() === 'provider' && model.toLowerCase() === 'model') {
      continue
    }
    if (/^[-─=]+$/.test(provider)) {
      continue
    }
    const id = `${provider}/${model}`
    if (seen.has(id)) {
      continue
    }
    seen.add(id)
    const context = cols[2]
    const thinking = cols[4]
    const detailParts: string[] = []
    if (context) {
      detailParts.push(context)
    }
    if (thinking === 'yes') {
      detailParts.push('thinking')
    }
    results.push({
      id,
      label: id,
      ...(detailParts.length > 0 ? { detail: detailParts.join(' · ') } : {}),
      source: 'discovered',
    })
  }
  return results
}

/**
 * Parses live `opencode models` stdout (one `provider/model` per line, verified against
 * `anomalyco/opencode` `packages/cli-rs/crates/cli/src/commands/models.rs`).
 */
export function parseOpencodeModelsOutput(stdout: string): AgentModelOption[] {
  const seen = new Set<string>()
  const results: AgentModelOption[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || /\s/.test(trimmed)) {
      continue
    }
    const slashIdx = trimmed.indexOf('/')
    if (slashIdx <= 0 || slashIdx >= trimmed.length - 1) {
      continue
    }
    if (seen.has(trimmed)) {
      continue
    }
    seen.add(trimmed)
    results.push({
      id: trimmed,
      label: trimmed,
      source: 'discovered',
    })
  }
  return results
}

/**
 * Parses live `grok models` stdout (`Available models:` section with `- <id>` / `* <id> (default)`
 * bullet lines), skipping the meta `- default` entry, preserving default detail and order, and
 * deduplicating model IDs.
 */
export function parseGrokModelsOutput(stdout: string): AgentModelOption[] {
  const lines = stdout.split(/\r?\n/)
  const hasAvailableHeader = lines.some((line) => /^available models:\s*$/i.test(line.trim()))
  let inAvailableSection = !hasAvailableHeader
  const seen = new Set<string>()
  const results: AgentModelOption[] = []

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      continue
    }
    if (/^available models:\s*$/i.test(trimmed)) {
      inAvailableSection = true
      continue
    }
    if (!inAvailableSection) {
      continue
    }
    const match = /^([*-])\s+(\S+)(?:\s+\(([^)]+)\))?\s*$/.exec(trimmed)
    if (!match) {
      continue
    }
    const bullet = match[1]
    const id = match[2]!
    const parenDetail = match[3]?.trim()
    if (id.toLowerCase() === 'default' || seen.has(id)) {
      continue
    }
    seen.add(id)
    const detail = parenDetail || (bullet === '*' ? 'default' : undefined)
    results.push({
      id,
      label: id,
      ...(detail ? { detail } : {}),
      source: 'discovered',
    })
  }
  return results
}

const MODEL_PROBE_SPECS: Readonly<
  Partial<Record<OfficialMcpClientId, AgentModelProbeCommandSpec>>
> = {
  antigravity: {
    command: 'agy',
    args: ['models'],
    parse: parseAgyModelsOutput,
  },
  pi: {
    command: 'pi',
    args: ['--list-models'],
    parse: parsePiListModelsOutput,
  },
  opencode: {
    command: 'opencode',
    args: ['models'],
    parse: parseOpencodeModelsOutput,
  },
  grok: {
    command: 'grok',
    args: ['models'],
    parse: parseGrokModelsOutput,
  },
}

function isOfficialClientId(agent: string): agent is OfficialMcpClientId {
  return Object.prototype.hasOwnProperty.call(OFFICIAL_AGENT_PRESETS, agent)
}

export function getKnownModelsForAgent(agent: string): readonly AgentModelOption[] {
  if (!isOfficialClientId(agent)) {
    return []
  }
  return KNOWN_AGENT_MODELS[agent] ?? []
}

export function getModelProbeSpecForAgent(agent: string): AgentModelProbeCommandSpec | undefined {
  if (!isOfficialClientId(agent)) {
    return undefined
  }
  return MODEL_PROBE_SPECS[agent]
}

export function supportsLiveModelDiscovery(agent: string): boolean {
  return getModelProbeSpecForAgent(agent) !== undefined
}

export function getThinkingLevelsForAgent(agent: string | null): readonly string[] {
  if (!agent) {
    return []
  }
  if (isOfficialClientId(agent)) {
    return OFFICIAL_AGENT_PRESETS[agent].thinkingLevels ?? []
  }
  return DEFAULT_CUSTOM_THINKING_LEVELS
}

export function isThinkingLevelValidForAgent(
  agent: string | null,
  level: string | undefined,
): boolean {
  const normalized = level?.trim()
  if (!normalized) {
    return true
  }
  if (!agent) {
    return false
  }
  if (!isOfficialClientId(agent)) {
    return true
  }
  const levels = OFFICIAL_AGENT_PRESETS[agent].thinkingLevels ?? []
  return levels.includes(normalized)
}

export interface ModelProbeCommandResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut?: boolean
}

export type ModelProbeCommandRunner = (
  command: string,
  args: readonly string[],
  options: { timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv },
) => Promise<ModelProbeCommandResult>

function defaultRunProbeCommand(
  command: string,
  args: readonly string[],
  options: { timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv },
): Promise<ModelProbeCommandResult> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ exitCode: null, stdout: '', stderr: 'aborted' })
      return
    }

    let settled = false
    let timedOut = false
    let stdout = ''
    let stderr = ''
    const MAX_BYTES = 512 * 1024

    const child = spawn(command, [...args], {
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const finish = (result: ModelProbeCommandResult) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }

    const killChild = () => {
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore already-exited child
      }
    }

    const onAbort = () => {
      killChild()
      finish({ exitCode: null, stdout, stderr: 'aborted' })
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(
      () => {
        timedOut = true
        killChild()
        finish({ exitCode: null, stdout, stderr: 'timed out', timedOut: true })
      },
      Math.max(50, options.timeoutMs),
    )
    timer.unref?.()

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length < MAX_BYTES) {
        stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      }
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < MAX_BYTES) {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      }
    })

    child.once('error', (err) => {
      finish({ exitCode: null, stdout, stderr: err.message })
    })
    child.once('close', (code) => {
      finish({ exitCode: code, stdout, stderr, ...(timedOut ? { timedOut: true } : {}) })
    })
  })
}

export interface ProbeAgentModelsOptions {
  timeoutMs?: number
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
  runCommand?: ModelProbeCommandRunner
}

/**
 * Bounded, non-blocking model discovery for an agent:
 * - For `antigravity`, `pi`, `opencode`, and `grok`: executes their live model-list command with a strict timeout.
 * - For `claude-code` and `codex`: returns curated official aliases/models immediately.
 * - Always resolves (never throws); falls back gracefully to known models or empty list with status `'error'`.
 */
export async function probeAgentModels(
  agent: string,
  options: ProbeAgentModelsOptions = {},
): Promise<AgentModelCatalogResult> {
  const known = getKnownModelsForAgent(agent)
  const spec = getModelProbeSpecForAgent(agent)
  if (!spec) {
    return {
      agent,
      models: known,
      status: 'ready',
    }
  }

  const runCommand = options.runCommand ?? defaultRunProbeCommand
  const timeoutMs = options.timeoutMs ?? DEFAULT_MODEL_PROBE_TIMEOUT_MS

  try {
    const res = await runCommand(spec.command, spec.args, {
      timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.env ? { env: options.env } : {}),
    })
    if (res.timedOut) {
      return {
        agent,
        models: known,
        status: 'error',
        error: `${spec.command} ${spec.args.join(' ')} timed out`,
      }
    }
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim().split(/\r?\n/)[0] || `exit ${String(res.exitCode ?? 'err')}`
      return {
        agent,
        models: known,
        status: 'error',
        error: `${spec.command} ${spec.args.join(' ')} failed (${detail})`,
      }
    }
    const discovered = spec.parse(res.stdout)
    return {
      agent,
      models: discovered.length > 0 ? discovered : known,
      status: 'ready',
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      agent,
      models: known,
      status: 'error',
      error: message,
    }
  }
}
