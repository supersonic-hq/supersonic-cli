// @ts-check
import { View, div } from 'gpui-kit'
import { h_flex, v_flex } from 'gpui-base'
import {
  agents,
  checking,
  exec,
  focused,
  hc,
  home,
  nextCommand,
  notify,
  panes,
  readTextFile,
  run,
  spaces,
  terminals,
  theme,
  window,
} from 'herdr'

/** @type {Record<string, number>} */
const STATUS_RANK = { blocked: 4, error: 4, done: 3, working: 2, idle: 1 }

const MAX_VISIBLE_BOARD_TASKS = 25

export const FALLBACK_WEB_URL = 'https://gosupersonic.sh/projects'

const URL_PLACEHOLDER = '{url}'

const FORBIDDEN_CREDENTIAL_PARAMS = new Set([
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'api_key',
  'apikey',
  'key',
  'secret',
  'client_secret',
  'approval_secret',
  'authorization',
  'auth',
  'password',
  'passwd',
  'bearer',
])

/**
 * @typedef {{
 *   id: string,
 *   key: string,
 *   title: string,
 *   status: string,
 *   stage_kind: string | null,
 *   role: string | null,
 *   assignee_kind: string | null,
 *   assignee_handle: string | null,
 *   leased: boolean,
 *   human_gated: boolean,
 *   claimable: boolean,
 *   url: string,
 *   human_gate_url: string | null,
 * }} BoardTaskItem
 */

/**
 * @typedef {{
 *   schema_version: number,
 *   server_url: string,
 *   auth: {
 *     signed_in: boolean,
 *     kind: string,
 *     server_url: string,
 *   },
 *   project: {
 *     id: string,
 *     source: string,
 *   },
 *   board: {
 *     id: string,
 *     name: string,
 *     key: string,
 *     roles: string[],
 *     stage_order: string[],
 *     statuses: Record<string, { kind: string, role: string | null }>,
 *   },
 *   tasks: BoardTaskItem[],
 * }} BoardSnapshotData
 */

/**
 * @typedef {'active' | 'ready' | 'in_progress' | 'in_review' | 'human_gates'} BoardFilterKey
 */

/**
 * Format `supersonic status` stdout into a concise single-line summary for the CLI Status card.
 * Extracts `Auth:` and `Project:` plus a compact configured MCP client count so section headers
 * such as `MCP Clients:` never dangle at the end of the summary.
 * @param {string} stdout
 * @returns {string}
 */
export function formatCliStatus(stdout) {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  if (lines.length === 0) return 'Supersonic connected'

  let authLine = ''
  let projectLine = ''
  let inMcpSection = false
  let configuredClients = 0
  let totalClients = 0

  for (const line of lines) {
    if (!authLine && line.startsWith('Auth:')) {
      authLine = line
      inMcpSection = false
      continue
    }
    if (!projectLine && line.startsWith('Project:')) {
      projectLine = line
      inMcpSection = false
      continue
    }
    if (/^MCP Clients:?$/i.test(line)) {
      inMcpSection = true
      continue
    }
    if (inMcpSection) {
      if (line.startsWith('- ')) {
        totalClients += 1
        if (/:\s*configured\b/i.test(line)) {
          configuredClients += 1
        }
        continue
      }
      inMcpSection = false
    }
  }

  /** @type {string[]} */
  const parts = []
  if (authLine) parts.push(authLine)
  if (projectLine) parts.push(projectLine)
  if (totalClients > 0) {
    parts.push(`MCP: ${configuredClients}/${totalClients} configured`)
  }

  if (parts.length > 0) {
    return parts.join(' · ')
  }

  const fallback = lines.filter((line) => !line.endsWith(':')).slice(0, 2)
  return fallback.join(' · ') || 'Supersonic connected'
}

/**
 * Strip a remote `<machine>/` prefix from Herdr space or tab IDs before writing machine-local labels.
 * @param {string} id
 * @returns {string}
 */
export function stripMachinePrefix(id) {
  const trimmed = id.trim()
  const slashIndex = trimmed.indexOf('/')
  return slashIndex >= 0 ? trimmed.slice(slashIndex + 1) : trimmed
}

/**
 * Check whether a string contains ASCII or C1 control characters.
 * @param {string} value
 * @returns {boolean}
 */
function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return true
    }
  }
  return false
}

/**
 * Decode a URI component safely without throwing on malformed percent-encoding.
 * @param {string} value
 * @returns {string}
 */
function safeDecodeComponent(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Check whether a query string or fragment carries a sensitive credential parameter.
 * @param {string} segment
 * @returns {boolean}
 */
function hasForbiddenCredentialParams(segment) {
  if (!segment) return false
  for (const part of segment.split('&')) {
    if (!part) continue
    const eqIdx = part.indexOf('=')
    const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part
    const key = safeDecodeComponent(rawKey).trim().toLowerCase()
    if (FORBIDDEN_CREDENTIAL_PARAMS.has(key)) {
      return true
    }
  }
  return false
}

/**
 * Validate that a deep-link URL is an absolute HTTP(S) URL with a host, no control chars,
 * no embedded userinfo credentials, and no sensitive credential query/fragment parameters.
 * @param {string | null | undefined} value
 * @returns {value is string}
 */
export function isSafeHttpUrl(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || hasControlChars(trimmed) || /\s/.test(trimmed)) return false

  const match = /^https?:\/\/([^/?#]+)(?:[/?#].*)?$/i.exec(trimmed)
  if (!match) return false

  const authority = match[1] ?? ''
  if (!authority || authority.includes('@') || authority.includes('\\')) {
    return false
  }

  const hashIdx = trimmed.indexOf('#')
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed
  const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : ''
  const queryIdx = beforeHash.indexOf('?')
  const query = queryIdx >= 0 ? beforeHash.slice(queryIdx + 1) : ''

  if (hasForbiddenCredentialParams(query) || hasForbiddenCredentialParams(fragment)) {
    return false
  }

  return true
}

/**
 * Extract the first valid HTTP(S) URL from `supersonic open --print-url` stdout.
 * @param {string} stdout
 * @returns {string | null}
 */
export function parsePrintedWebUrl(stdout) {
  if (typeof stdout !== 'string') return null
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (isSafeHttpUrl(trimmed)) {
      return trimmed
    }
    return null
  }
  return null
}

/**
 * Tokenize a `web_opener` command template string into argv tokens without invoking a shell.
 * Returns null on unterminated quotes.
 * @param {string} template
 * @returns {string[] | null}
 */
export function parseCommandTemplate(template) {
  /** @type {string[]} */
  const tokens = []
  let current = ''
  let inToken = false
  /** @type {"'" | '"' | null} */
  let quote = null

  for (let i = 0; i < template.length; i += 1) {
    const ch = template[i]
    if (ch === undefined) continue

    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        current += ch
      }
      inToken = true
      continue
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '\\' && i + 1 < template.length) {
        const next = template[i + 1]
        if (next === '"' || next === '\\') {
          current += next
          i += 1
        } else {
          current += ch
        }
      } else {
        current += ch
      }
      inToken = true
      continue
    }

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (inToken) {
        tokens.push(current)
        current = ''
        inToken = false
      }
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      inToken = true
      continue
    }

    if (ch === '\\' && i + 1 < template.length) {
      current += template[i + 1] ?? ''
      i += 1
      inToken = true
      continue
    }

    current += ch
    inToken = true
  }

  if (quote !== null) return null
  if (inToken) tokens.push(current)
  return tokens
}

/**
 * Resolve the local `~/.config/supersonic/config.json` path from Herdr's `home()`.
 * @param {string | null | undefined} homeDir
 * @returns {string | null}
 */
export function localSupersonicConfigPath(homeDir) {
  if (typeof homeDir !== 'string') return null
  const clean = homeDir.trim().replace(/[\\/]+$/, '')
  if (!clean) return null
  const sep = clean.includes('\\') && !clean.includes('/') ? '\\' : '/'
  return `${clean}${sep}.config${sep}supersonic${sep}config.json`
}

/**
 * Parse local `~/.config/supersonic/config.json` and resolve its optional `web_opener`
 * command specification for a validated HTTP(S) URL. Returns null if absent or invalid.
 * @param {string | null | undefined} rawConfigJson
 * @param {string} url
 * @returns {{ command: string, args: string[] } | null}
 */
export function resolveLocalWebOpenerSpec(rawConfigJson, url) {
  if (typeof rawConfigJson !== 'string' || !rawConfigJson.trim()) return null
  if (!isSafeHttpUrl(url)) return null
  const safeUrl = url.trim()

  /** @type {unknown} */
  let parsed
  try {
    parsed = JSON.parse(rawConfigJson)
  } catch {
    return null
  }

  if (!parsed || typeof parsed !== 'object') return null
  const webOpener = /** @type {Record<string, unknown>} */ (parsed).web_opener
  if (webOpener === undefined || webOpener === null) return null

  let command = ''
  /** @type {string[]} */
  let rawArgs = []

  if (typeof webOpener === 'string') {
    const tokens = parseCommandTemplate(webOpener)
    if (!tokens || tokens.length === 0) return null
    command = (tokens[0] ?? '').trim()
    rawArgs = tokens.slice(1)
  } else if (typeof webOpener === 'object' && !Array.isArray(webOpener)) {
    const obj = /** @type {Record<string, unknown>} */ (webOpener)
    if (typeof obj.command !== 'string') return null
    command = obj.command.trim()
    if (obj.args !== undefined) {
      if (!Array.isArray(obj.args) || !obj.args.every((item) => typeof item === 'string')) {
        return null
      }
      rawArgs = [...obj.args]
    }
  } else {
    return null
  }

  if (!command || command.includes(URL_PLACEHOLDER)) return null

  let replacedPlaceholder = false
  const resolvedArgs = rawArgs.map((arg) => {
    if (arg.includes(URL_PLACEHOLDER)) {
      replacedPlaceholder = true
      return arg.replaceAll(URL_PLACEHOLDER, safeUrl)
    }
    return arg
  })

  if (!replacedPlaceholder) {
    resolvedArgs.push(safeUrl)
  }

  return { command, args: resolvedArgs }
}

/**
 * Build a shell-free local OS browser opener argv for fallback when `cx.open_url` is unavailable.
 * @param {string} url
 * @param {string | null | undefined} platform
 * @returns {{ command: string, args: string[] } | null}
 */
export function systemBrowserCommandForPlatform(url, platform) {
  if (!isSafeHttpUrl(url)) return null
  const safeUrl = url.trim()
  if (platform === 'macos' || platform === 'darwin') {
    return { command: 'open', args: [safeUrl] }
  }
  if (platform === 'windows' || platform === 'win32') {
    return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', safeUrl] }
  }
  return { command: 'xdg-open', args: [safeUrl] }
}

/**
 * Parse and validate JSON output from `supersonic tui --once --json`.
 * Never throws on malformed input.
 * @param {string} stdout
 * @returns {{ ok: true, snapshot: BoardSnapshotData } | { ok: false, error: string }}
 */
export function parseBoardSnapshotJson(stdout) {
  const trimmed = stdout.trim()
  if (!trimmed) {
    return { ok: false, error: 'Empty board snapshot output from supersonic CLI.' }
  }

  /** @type {unknown} */
  let raw
  try {
    raw = JSON.parse(trimmed)
  } catch {
    return { ok: false, error: 'Invalid JSON returned by supersonic tui --once --json.' }
  }

  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'Board snapshot payload must be a JSON object.' }
  }

  const record = /** @type {Record<string, unknown>} */ (raw)
  const boardRaw = record.board
  const projectRaw = record.project
  const authRaw = record.auth
  const tasksRaw = record.tasks

  if (!boardRaw || typeof boardRaw !== 'object' || !Array.isArray(tasksRaw)) {
    return { ok: false, error: 'Board snapshot payload is missing board or tasks.' }
  }

  const boardObj = /** @type {Record<string, unknown>} */ (boardRaw)
  const projectObj =
    projectRaw && typeof projectRaw === 'object'
      ? /** @type {Record<string, unknown>} */ (projectRaw)
      : {}
  const authObj =
    authRaw && typeof authRaw === 'object' ? /** @type {Record<string, unknown>} */ (authRaw) : {}

  /** @type {Record<string, { kind: string, role: string | null }>} */
  const statuses = {}
  if (boardObj.statuses && typeof boardObj.statuses === 'object') {
    for (const [stageName, stageVal] of Object.entries(
      /** @type {Record<string, unknown>} */ (boardObj.statuses),
    )) {
      if (stageVal && typeof stageVal === 'object') {
        const meta = /** @type {Record<string, unknown>} */ (stageVal)
        statuses[stageName] = {
          kind: typeof meta.kind === 'string' ? meta.kind : 'waiting',
          role: typeof meta.role === 'string' ? meta.role : null,
        }
      }
    }
  }

  /** @type {BoardTaskItem[]} */
  const tasks = []
  for (const item of tasksRaw) {
    if (!item || typeof item !== 'object') continue
    const t = /** @type {Record<string, unknown>} */ (item)
    const id = typeof t.id === 'string' ? t.id : ''
    const key = typeof t.key === 'string' ? t.key : ''
    const title = typeof t.title === 'string' ? t.title : ''
    const status = typeof t.status === 'string' ? t.status : ''
    if (!id || !key) continue

    const stageKind =
      typeof t.stage_kind === 'string' ? t.stage_kind : (statuses[status]?.kind ?? null)
    const assigneeKind = typeof t.assignee_kind === 'string' ? t.assignee_kind : null
    const humanGated =
      typeof t.human_gated === 'boolean'
        ? t.human_gated
        : assigneeKind === 'human' || stageKind === 'human'
    const leased = Boolean(t.leased)
    const claimable =
      typeof t.claimable === 'boolean'
        ? t.claimable
        : !humanGated && !leased && stageKind === 'claimable'
    const url = typeof t.url === 'string' ? t.url : ''
    const humanGateUrl =
      typeof t.human_gate_url === 'string'
        ? t.human_gate_url
        : humanGated && isSafeHttpUrl(url)
          ? url
          : null

    tasks.push({
      id,
      key,
      title: title || key,
      status,
      stage_kind: stageKind,
      role: typeof t.role === 'string' ? t.role : null,
      assignee_kind: assigneeKind,
      assignee_handle: typeof t.assignee_handle === 'string' ? t.assignee_handle : null,
      leased,
      human_gated: humanGated,
      claimable,
      url,
      human_gate_url: humanGateUrl,
    })
  }

  const serverUrl =
    typeof record.server_url === 'string'
      ? record.server_url
      : typeof authObj.server_url === 'string'
        ? authObj.server_url
        : ''

  return {
    ok: true,
    snapshot: {
      schema_version: typeof record.schema_version === 'number' ? record.schema_version : 1,
      server_url: serverUrl,
      auth: {
        signed_in: authObj.signed_in !== false,
        kind: typeof authObj.kind === 'string' ? authObj.kind : 'oauth',
        server_url: typeof authObj.server_url === 'string' ? authObj.server_url : serverUrl,
      },
      project: {
        id: typeof projectObj.id === 'string' ? projectObj.id : '',
        source: typeof projectObj.source === 'string' ? projectObj.source : '',
      },
      board: {
        id: typeof boardObj.id === 'string' ? boardObj.id : '',
        name: typeof boardObj.name === 'string' ? boardObj.name : 'Supersonic',
        key: typeof boardObj.key === 'string' ? boardObj.key : '',
        roles: Array.isArray(boardObj.roles)
          ? boardObj.roles.filter((r) => typeof r === 'string')
          : [],
        stage_order: Array.isArray(boardObj.stage_order)
          ? boardObj.stage_order.filter((s) => typeof s === 'string')
          : [],
        statuses,
      },
      tasks,
    },
  }
}

/**
 * Group board tasks into Human Gates, Ready, In progress, and In review buckets for the sidebar.
 * @param {BoardSnapshotData | null} snapshot
 * @returns {{
 *   humanGates: BoardTaskItem[],
 *   ready: BoardTaskItem[],
 *   inProgress: BoardTaskItem[],
 *   inReview: BoardTaskItem[],
 *   active: BoardTaskItem[],
 *   counts: {
 *     total: number,
 *     active: number,
 *     ready: number,
 *     inProgress: number,
 *     inReview: number,
 *     humanGates: number,
 *   },
 * }}
 */
export function summarizeBoardTasks(snapshot) {
  /** @type {BoardTaskItem[]} */
  const humanGates = []
  /** @type {BoardTaskItem[]} */
  const ready = []
  /** @type {BoardTaskItem[]} */
  const inProgress = []
  /** @type {BoardTaskItem[]} */
  const inReview = []

  const tasks = snapshot ? snapshot.tasks : []

  for (const task of tasks) {
    if (task.human_gated) {
      humanGates.push(task)
      continue
    }
    if (task.status === 'In review') {
      inReview.push(task)
      continue
    }
    if (task.status === 'In progress' || task.stage_kind === 'working') {
      inProgress.push(task)
      continue
    }
    if (task.status === 'Ready' || task.stage_kind === 'claimable') {
      ready.push(task)
    }
  }

  const active = [...humanGates, ...ready, ...inProgress, ...inReview]

  return {
    humanGates,
    ready,
    inProgress,
    inReview,
    active,
    counts: {
      total: tasks.length,
      active: active.length,
      ready: ready.length,
      inProgress: inProgress.length,
      inReview: inReview.length,
      humanGates: humanGates.length,
    },
  }
}

/**
 * Determine whether a task can be launched directly as an agent worker from the sidebar.
 * Human-gated and already-leased tasks are never launchable.
 * @param {BoardTaskItem} task
 * @returns {boolean}
 */
export function isLaunchableTask(task) {
  if (task.human_gated || task.leased) return false
  if (
    task.stage_kind === 'working' ||
    task.stage_kind === 'completed' ||
    task.stage_kind === 'waiting'
  ) {
    return false
  }
  return task.claimable || task.status === 'Ready'
}

/**
 * Build the `hc run` argument vector for launching a claimable board task on a local or remote space.
 * Returns null for human-gated tasks to preserve the browser-only approval boundary.
 * @param {BoardTaskItem} task
 * @param {{
 *   machine?: string | null,
 *   cwd?: string,
 *   spaceId?: string,
 *   projectId?: string,
 *   boardId?: string,
 * }} context
 * @returns {string[] | null}
 */
export function buildTaskLaunchHcArgs(task, context) {
  if (task.human_gated) return null

  const template = task.role === 'reviewer' ? 'supersonic-reviewer' : 'supersonic-dev'
  /** @type {string[]} */
  const args = ['run', '--bg', '--json', '--keep', '--outlive-parent']

  if (context.machine) {
    args.push('--on', context.machine)
  }
  if (context.cwd) {
    args.push('--cwd', context.cwd)
  }

  args.push('--label', 'supersonic.managed=true')
  args.push('--label', `supersonic.task_id=${task.id}`)
  args.push('--label', `supersonic.task_key=${task.key}`)
  if (task.role) {
    args.push('--label', `supersonic.role=${task.role}`)
  }
  if (context.spaceId) {
    const localSpaceId = stripMachinePrefix(context.spaceId)
    if (localSpaceId) {
      args.push('--label', `herdr.space=${localSpaceId}`)
    }
  }

  const contextParts = [
    `task_id=${task.id}`,
    context.projectId ? `project_id=${context.projectId}` : '',
    context.boardId ? `board_id=${context.boardId}` : '',
    task.role ? `role=${task.role}` : '',
  ].filter(Boolean)

  const prompt = `Work on Supersonic task ${task.key}: ${task.title} (${contextParts.join(', ')}). Claim the task via Supersonic MCP, follow the repository's supersonic agent skill, verify your changes, checkpoint your results, and hand off cleanly.`

  args.push('--', template, prompt)
  return args
}

/**
 * Extract the launched terminal address from `hc run --bg --json` stdout when present.
 * @param {string} stdout
 * @returns {string | null}
 */
export function parseHcRunAddress(stdout) {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    const parsed = /** @type {unknown} */ (JSON.parse(trimmed))
    if (parsed && typeof parsed === 'object' && 'address' in parsed) {
      const addr = /** @type {Record<string, unknown>} */ (parsed).address
      if (typeof addr === 'string' && addr.trim()) {
        return addr.trim()
      }
    }
  } catch {
    return null
  }
  return null
}

/**
 * Resolve the active folder for a space (first terminal's live cwd, else space.folder).
 * @param {import("herdr").SpaceInfo | undefined} space
 * @param {import("herdr").PaneInfo[]} allPanes
 * @returns {string | undefined}
 */
function activeSpaceFolder(space, allPanes) {
  if (!space) return undefined
  const tabIds = new Set(space.tabs.map((tab) => tab.id))
  const liveCwd = allPanes.find((pane) => tabIds.has(pane.tab) && pane.cwd)?.cwd
  return liveCwd || space.folder || undefined
}

/**
 * Coerce a theme color value to a `#...` hex literal accepted by GPUI style methods.
 * @param {string | undefined} value
 * @param {`#${string}`} [fallback]
 * @returns {`#${string}`}
 */
function hexColor(value, fallback = '#888888') {
  return value && value.startsWith('#') ? /** @type {`#${string}`} */ (value) : fallback
}

/**
 * Pick the theme color matching an agent/terminal status word.
 * @param {Record<string, string>} t
 * @param {string | null | undefined} status
 * @returns {`#${string}`}
 */
function statusColor(t, status) {
  if (status === 'blocked' || status === 'error') return hexColor(t.blocked, '#ef4444')
  if (status === 'working') return hexColor(t.working, '#3b82f6')
  if (status === 'done') return hexColor(t.done, '#22c55e')
  return hexColor(t.idle ?? t.dim, '#888888')
}

/**
 * Pick the theme color matching a board task's workflow state.
 * @param {Record<string, string>} t
 * @param {BoardTaskItem} task
 * @returns {`#${string}`}
 */
function taskStatusColor(t, task) {
  if (task.human_gated) return hexColor(t.blocked, '#ef4444')
  if (task.status === 'In progress' || task.stage_kind === 'working') {
    return hexColor(t.working, '#3b82f6')
  }
  if (task.status === 'In review') return hexColor(t.accent, '#3b82f6')
  if (task.status === 'Ready' || task.stage_kind === 'claimable') {
    return hexColor(t.done, '#22c55e')
  }
  return hexColor(t.idle ?? t.dim, '#888888')
}

/**
 * Extract normalized Supersonic worker entries from live `hc` terminals and `agents()`.
 * @returns {Array<{
 *   address: string,
 *   label: string,
 *   taskKey: string,
 *   status: string,
 *   detail: string,
 *   isAgent: boolean,
 *   focused: boolean,
 * }>}
 */
function collectWorkers() {
  const agentList = agents()
  const agentByAddress = new Map(agentList.map((agent) => [agent.address, agent]))
  const currentFocus = focused()?.terminal ?? null
  /** @type {Array<{ address: string, label: string, taskKey: string, status: string, detail: string, isAgent: boolean, focused: boolean }>} */
  const rows = []
  const seen = new Set()

  for (const terminal of terminals()) {
    if (terminal.state !== 'live') continue
    const address = typeof terminal.address === 'string' ? terminal.address : ''
    if (!address) continue
    /** @type {Record<string, string>} */
    const labels = terminal.labels && typeof terminal.labels === 'object' ? terminal.labels : {}
    const taskKey = labels['supersonic.task_key'] || labels['supersonic.task'] || ''
    const runId = labels['supersonic.run_id'] || ''
    const managed = labels['supersonic.managed'] === 'true' || Boolean(taskKey || runId)
    if (!managed) continue

    const linkedAgent = agentByAddress.get(address)
    const rawStatus =
      linkedAgent?.status ?? (typeof terminal.status === 'string' ? terminal.status : 'idle')
    const role = labels['supersonic.role'] || ''
    const detailParts = [address, role, runId ? `run:${runId.slice(0, 8)}` : ''].filter(Boolean)

    seen.add(address)
    rows.push({
      address,
      label: taskKey || String(terminal.name || linkedAgent?.tab_name || address),
      taskKey,
      status: rawStatus || 'idle',
      detail: detailParts.join(' · '),
      isAgent: Boolean(linkedAgent),
      focused: currentFocus === address,
    })
  }

  for (const agent of agentList) {
    if (seen.has(agent.address)) continue
    rows.push({
      address: agent.address,
      label: agent.pane_name || agent.tab_name || agent.program.name || agent.address,
      taskKey: '',
      status: agent.status,
      detail: `${agent.address} · ${agent.space_name}`,
      isAgent: true,
      focused: agent.focused || currentFocus === agent.address,
    })
  }

  rows.sort((a, b) => (STATUS_RANK[b.status] ?? 0) - (STATUS_RANK[a.status] ?? 0))
  return rows
}

export default class SupersonicMod extends View {
  /** @type {import("gpui-kit").FocusHandle | undefined} */
  handle = undefined
  cliStatus = 'Waiting for status check'
  cliError = ''
  /** @type {BoardSnapshotData | null} */
  boardSnapshot = null
  boardError = ''
  boardLoading = false
  /** @type {BoardFilterKey} */
  boardFilter = 'active'
  /** @type {Set<string>} */
  launchingTaskIds = new Set()
  openingWeb = false
  lastCheckedAt = ''
  pollingPaused = false
  lastSpaceKey = ''
  refreshSeq = 0

  /**
   * @param {unknown} _props
   * @param {import("gpui-kit").Context} cx
   */
  init(_props, cx) {
    this.handle = cx.focus_handle()
    this.cliStatus = 'Waiting for status check'
    this.cliError = ''
    this.boardSnapshot = null
    this.boardError = ''
    this.boardLoading = false
    this.boardFilter = 'active'
    this.launchingTaskIds = new Set()
    this.openingWeb = false
    this.lastCheckedAt = ''
    this.pollingPaused = false
    this.lastSpaceKey = ''
    this.refreshSeq = 0

    if (checking()) return

    cx.spawn(async (spawnCx) => {
      for (;;) {
        const command = await nextCommand()
        if (command === 'focus') {
          this.handle?.focus()
        } else if (command === 'refresh') {
          this.refreshStatus(spawnCx)
        } else if (command === 'jump_blocked') {
          this.focusBlockedAgent()
        } else if (command === 'open_web') {
          this.openWebApp(spawnCx)
        }
        spawnCx.notify()
      }
    })

    cx.timer.every(15_000, (timerCx) => {
      const win = window()
      if (win && !win.visible) {
        this.pollingPaused = true
        return
      }
      this.pollingPaused = false
      this.refreshStatus(timerCx)
    })

    this.refreshStatus(cx)
  }

  /**
   * Poll `supersonic status` and `supersonic tui --once --json` in the active space's folder and machine.
   * @param {import("gpui-kit").Context} cx
   */
  refreshStatus(cx) {
    if (checking()) return
    const activeSpace = spaces().find((space) => space.active)
    const cwd = activeSpaceFolder(activeSpace, panes())
    const on = activeSpace?.machine ?? null
    const spaceKey = `${on ?? 'local'}::${cwd ?? ''}`
    if (spaceKey !== this.lastSpaceKey) {
      this.boardSnapshot = null
      this.boardError = ''
      this.lastSpaceKey = spaceKey
    }

    const seq = ++this.refreshSeq
    this.boardLoading = this.boardSnapshot === null

    cx.spawn(async (spawnCx) => {
      const execOptions = {
        ...(cwd ? { cwd } : {}),
        on,
        timeout: 10_000,
      }

      const [statusOutcome, boardOutcome] = await Promise.all([
        exec('supersonic', ['status'], execOptions)
          .then((result) => ({ ok: true, result }))
          .catch((err) => ({ ok: false, err })),
        exec('supersonic', ['tui', '--once', '--json'], execOptions)
          .then((result) => ({ ok: true, result }))
          .catch((err) => ({ ok: false, err })),
      ])

      if (seq !== this.refreshSeq) return

      if (statusOutcome.ok && 'result' in statusOutcome) {
        const result = statusOutcome.result
        if (result.code === 0) {
          this.cliStatus = formatCliStatus(result.stdout)
          this.cliError = ''
        } else {
          this.cliError = (result.stderr || result.stdout || 'supersonic status failed').trim()
        }
      } else if ('err' in statusOutcome) {
        const err = statusOutcome.err
        this.cliError = err instanceof Error ? err.message : 'Unable to run supersonic status'
      }

      if (boardOutcome.ok && 'result' in boardOutcome) {
        const result = boardOutcome.result
        if (result.code === 0) {
          const parsed = parseBoardSnapshotJson(result.stdout)
          if (parsed.ok) {
            this.boardSnapshot = parsed.snapshot
            this.boardError = ''
          } else {
            this.boardError = parsed.error
          }
        } else {
          const errText = (
            result.stderr ||
            result.stdout ||
            'supersonic tui --once --json failed'
          ).trim()
          this.boardError = errText
        }
      } else if ('err' in boardOutcome) {
        const err = boardOutcome.err
        this.boardError =
          err instanceof Error ? err.message : 'Unable to load board snapshot via supersonic CLI'
      }

      this.boardLoading = false
      this.lastCheckedAt = new Date().toLocaleTimeString()
      spawnCx.notify()
    })
  }

  /**
   * Open a validated HTTP(S) URL locally on the Herdr desktop host (`on: null`).
   * Respects local `~/.config/supersonic/config.json` `web_opener` when configured
   * (e.g. for community browser mods), then falls back to GPUI `Context.open_url`
   * and a shell-free local OS opener (`open` / `xdg-open` / `rundll32.exe`).
   * @param {string} url
   * @param {import("gpui-kit").AsyncContext} cx
   * @returns {Promise<boolean>}
   */
  async openUrlLocally(url, cx) {
    if (!isSafeHttpUrl(url)) {
      notify({
        title: 'Supersonic',
        body: 'Refused to open an invalid or unsafe URL.',
        level: 'warning',
      })
      return false
    }

    const safeUrl = url.trim()
    let webOpenerFailure = ''

    let localHome = ''
    try {
      localHome = home() || ''
    } catch {
      localHome = ''
    }

    const configPath = localSupersonicConfigPath(localHome)
    if (configPath) {
      const rawConfig = await readTextFile(configPath, { on: null }).catch(() => null)
      const openerSpec = resolveLocalWebOpenerSpec(rawConfig, safeUrl)
      if (openerSpec) {
        try {
          const result = await exec(openerSpec.command, openerSpec.args, {
            on: null,
            timeout: 10_000,
          })
          if (result.code === 0) {
            return true
          }
          const detail = (result.stderr || result.stdout || '').trim()
          webOpenerFailure =
            detail || `web_opener "${openerSpec.command}" exited with code ${result.code}`
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          webOpenerFailure = `web_opener "${openerSpec.command}" failed: ${msg}`
        }
      }
    }

    try {
      cx.open_url(safeUrl)
      if (webOpenerFailure) {
        notify({
          title: 'Supersonic',
          body: `${webOpenerFailure}; opened in system browser instead.`,
          level: 'warning',
        })
      }
      return true
    } catch (openUrlErr) {
      const sysSpec = systemBrowserCommandForPlatform(safeUrl, window()?.platform)
      if (sysSpec) {
        try {
          const result = await exec(sysSpec.command, sysSpec.args, {
            on: null,
            timeout: 10_000,
          })
          if (result.code === 0) {
            if (webOpenerFailure) {
              notify({
                title: 'Supersonic',
                body: `${webOpenerFailure}; opened via ${sysSpec.command} instead.`,
                level: 'warning',
              })
            }
            return true
          }
          const detail = (result.stderr || result.stdout || '').trim()
          notify({
            title: 'Supersonic',
            body: `Unable to open ${safeUrl} locally (${detail || `${sysSpec.command} exited with code ${result.code}`}).`,
            level: 'error',
          })
          return false
        } catch (sysErr) {
          const msg = sysErr instanceof Error ? sysErr.message : String(sysErr)
          notify({
            title: 'Supersonic',
            body: `Unable to open ${safeUrl} locally: ${msg}`,
            level: 'error',
          })
          return false
        }
      }

      const msg = openUrlErr instanceof Error ? openUrlErr.message : String(openUrlErr)
      notify({
        title: 'Supersonic',
        body: `Unable to open ${safeUrl} locally: ${msg}`,
        level: 'error',
      })
      return false
    }
  }

  /**
   * Resolve the Supersonic web app URL on the active space's machine (`supersonic open --print-url`)
   * and open it locally on the desktop running Herdr (`on: null`).
   * Falls back gracefully to `https://gosupersonic.sh/projects` with a toast on failure.
   * @param {import("gpui-kit").Context} cx
   */
  openWebApp(cx) {
    if (checking()) return
    if (this.openingWeb) return

    const activeSpace = spaces().find((space) => space.active)
    const cwd = activeSpaceFolder(activeSpace, panes())
    const on = activeSpace?.machine ?? null

    this.openingWeb = true
    cx.notify()

    cx.spawn(async (spawnCx) => {
      try {
        const execOptions = {
          ...(cwd ? { cwd } : {}),
          on,
          timeout: 10_000,
        }

        let targetUrl = FALLBACK_WEB_URL
        let fallbackReason = ''

        try {
          const result = await exec('supersonic', ['open', '--print-url'], execOptions)
          if (result.code === 0) {
            const parsedUrl = parsePrintedWebUrl(result.stdout)
            if (parsedUrl) {
              targetUrl = parsedUrl
            } else {
              fallbackReason = 'supersonic open --print-url did not return a safe HTTP(S) URL'
            }
          } else {
            const detail = (result.stderr || result.stdout || '').trim()
            fallbackReason = detail || `supersonic open --print-url exited with code ${result.code}`
          }
        } catch (err) {
          fallbackReason =
            err instanceof Error ? err.message : 'Unable to run supersonic open --print-url'
        }

        const opened = await this.openUrlLocally(targetUrl, spawnCx)
        if (fallbackReason && opened) {
          notify({
            title: 'Supersonic',
            body: `Opened ${FALLBACK_WEB_URL} (could not resolve workspace URL: ${fallbackReason}).`,
            level: 'warning',
          })
        }
      } finally {
        this.openingWeb = false
        spawnCx.notify()
      }
    })
  }

  /**
   * Open a task's canonical web URL (or human-gate deep-link) locally on the Herdr desktop host.
   * Routes through `openUrlLocally` so local `web_opener` and remote `hc machine` spaces
   * always open links on the user's laptop.
   * @param {BoardTaskItem} task
   * @param {import("gpui-kit").Context} cx
   */
  openTaskInBrowser(task, cx) {
    const targetUrl = task.human_gated ? task.human_gate_url || task.url : task.url
    if (!isSafeHttpUrl(targetUrl)) {
      notify({
        title: 'Supersonic',
        body: `No valid web URL available for ${task.key}.`,
        level: 'warning',
      })
      return
    }
    if (checking()) return
    cx.spawn(async (spawnCx) => {
      await this.openUrlLocally(targetUrl, spawnCx)
    })
  }

  /**
   * Spawn an `hc` worker terminal for a claimable Ready/In review task on the active space's machine.
   * Falls back to opening a pre-targeted Cockpit tab if the `hc` template is unavailable.
   * Human-gated tasks are always routed to the browser instead of launching an agent.
   * @param {BoardTaskItem} task
   * @param {import("gpui-kit").Context} cx
   */
  launchBoardTask(task, cx) {
    if (checking()) return
    if (task.human_gated) {
      this.openTaskInBrowser(task, cx)
      return
    }
    if (this.launchingTaskIds.has(task.id)) return

    const activeSpace = spaces().find((space) => space.active)
    const cwd = activeSpaceFolder(activeSpace, panes())
    const on = activeSpace?.machine ?? null
    const projectId = this.boardSnapshot?.project.id || ''
    const boardId = this.boardSnapshot?.board.id || ''

    const hcArgs = buildTaskLaunchHcArgs(task, {
      machine: on,
      ...(cwd ? { cwd } : {}),
      ...(activeSpace?.id ? { spaceId: activeSpace.id } : {}),
      ...(projectId ? { projectId } : {}),
      ...(boardId ? { boardId } : {}),
    })

    if (!hcArgs) {
      this.openTaskInBrowser(task, cx)
      return
    }

    this.launchingTaskIds.add(task.id)
    cx.notify()

    cx.spawn(async (spawnCx) => {
      try {
        const result = await hc(hcArgs)
        if (result.code === 0) {
          const address = parseHcRunAddress(result.stdout)
          notify({
            title: 'Supersonic',
            body: address
              ? `Launched ${task.key} in ${address}.`
              : `Launched worker for ${task.key}.`,
            level: 'success',
            ...(address ? { action: { name: 'pane.focus', args: { terminal: address } } } : {}),
          })
          this.refreshStatus(spawnCx)
          return
        }

        const detail = (result.stderr || result.stdout || '').trim()
        const fallbackArgv = [
          'supersonic',
          'tui',
          ...(projectId ? ['--project', projectId] : []),
          ...(boardId ? ['--board', boardId] : []),
        ]
        run('tab.new', {
          name: task.key,
          ...(activeSpace?.id ? { space: activeSpace.id } : {}),
          ...(cwd ? { folder: cwd } : {}),
          argv: fallbackArgv,
        })
        notify({
          title: 'Supersonic',
          body: detail
            ? `Opened Cockpit tab for ${task.key} (hc template launch unavailable: ${detail}).`
            : `Opened Cockpit tab for ${task.key}.`,
          level: 'info',
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to launch worker'
        notify({
          title: 'Supersonic',
          body: `Failed to launch ${task.key}: ${msg}`,
          level: 'error',
        })
      } finally {
        this.launchingTaskIds.delete(task.id)
        spawnCx.notify()
      }
    })
  }

  focusBlockedAgent() {
    const blocked = collectWorkers().find(
      (worker) => worker.status === 'blocked' || worker.status === 'error',
    )
    if (!blocked) {
      notify({
        title: 'Supersonic',
        body: 'No blocked agents right now.',
        level: 'info',
      })
      return
    }
    if (blocked.isAgent) {
      run('agent.focus', { terminal: blocked.address })
    } else {
      run('pane.focus', { terminal: blocked.address })
    }
  }

  /**
   * @param {'right' | 'down' | 'tab'} place
   * @param {string[]} argv
   * @param {string} name
   */
  openSupersonicTerminal(place, argv, name) {
    const activeSpace = spaces().find((space) => space.active)
    const folder = activeSpaceFolder(activeSpace, panes())
    if (place === 'tab') {
      run('tab.new', {
        name,
        argv,
        ...(folder ? { folder } : {}),
      })
      return
    }
    run('terminal.open', {
      place,
      name,
      argv,
      ...(folder ? { folder } : {}),
    })
  }

  /**
   * @param {import("gpui-kit").Context} cx
   */
  render(cx) {
    const win = window()
    const activeSpace = spaces().find((space) => space.active)
    const currentCwd = activeSpaceFolder(activeSpace, panes())
    const currentSpaceKey = `${activeSpace?.machine ?? 'local'}::${currentCwd ?? ''}`

    if (!checking() && (!win || win.visible)) {
      if (this.pollingPaused || (this.lastSpaceKey && currentSpaceKey !== this.lastSpaceKey)) {
        this.pollingPaused = false
        this.refreshStatus(cx)
      }
    }

    const t = theme()
    const workers = collectWorkers()
    const workerByTaskKey = new Map(
      workers
        .filter((worker) => Boolean(worker.taskKey))
        .map((worker) => [worker.taskKey.toLowerCase(), worker]),
    )
    const blockedCount = workers.filter(
      (worker) => worker.status === 'blocked' || worker.status === 'error',
    ).length
    const machineLabel = activeSpace?.machine ?? 'This computer'

    const summary = summarizeBoardTasks(this.boardSnapshot)
    const activeFilter =
      this.boardFilter === 'human_gates' && summary.counts.humanGates === 0
        ? 'active'
        : this.boardFilter

    const filteredTasks =
      activeFilter === 'ready'
        ? summary.ready
        : activeFilter === 'in_progress'
          ? summary.inProgress
          : activeFilter === 'in_review'
            ? summary.inReview
            : activeFilter === 'human_gates'
              ? summary.humanGates
              : summary.active
    const visibleTasks = filteredTasks.slice(0, MAX_VISIBLE_BOARD_TASKS)
    const hiddenTaskCount = Math.max(0, filteredTasks.length - visibleTasks.length)

    const c = {
      surface: hexColor(t.surface, '#18181b'),
      foreground: hexColor(t.foreground, '#f4f4f5'),
      muted: hexColor(t.muted, '#a1a1aa'),
      dim: hexColor(t.dim, '#71717a'),
      raised: hexColor(t.raised, '#27272a'),
      hover: hexColor(t.hover, '#3f3f46'),
      border: hexColor(t.border, '#3f3f46'),
      chrome: hexColor(t.chrome, '#202024'),
      selected: hexColor(t.selected, '#27272a'),
      accent: hexColor(t.accent, '#3b82f6'),
      solid: hexColor(t.solid, '#f4f4f5'),
      solid_foreground: hexColor(t.solid_foreground, '#18181b'),
      blocked: hexColor(t.blocked, '#ef4444'),
      working: hexColor(t.working, '#3b82f6'),
      done: hexColor(t.done, '#22c55e'),
    }

    /** @type {Array<{ key: BoardFilterKey, label: string, count: number, urgent?: boolean }>} */
    const filterTabs = [
      { key: 'active', label: 'All', count: summary.counts.active },
      { key: 'ready', label: 'Ready', count: summary.counts.ready },
      { key: 'in_progress', label: 'In progress', count: summary.counts.inProgress },
      { key: 'in_review', label: 'In review', count: summary.counts.inReview },
      ...(summary.counts.humanGates > 0
        ? [
            {
              key: /** @type {BoardFilterKey} */ ('human_gates'),
              label: 'Human Gates',
              count: summary.counts.humanGates,
              urgent: true,
            },
          ]
        : []),
    ]

    const subtitleParts = [
      this.boardSnapshot?.board.name ?? '',
      machineLabel,
      activeSpace?.branch ?? '',
    ].filter(Boolean)

    const root = v_flex()
      .id('supersonic-root')
      .when(Boolean(this.handle), (el) => (this.handle ? el.track_focus(this.handle) : el))
      .size_full()
    return root
      .bg(c.surface)
      .p(12)
      .gap(10)
      .text_size(12.5)
      .text_color(c.foreground)
      .on_key_down((event, keyCx) => {
        if (event.key === 'r') {
          this.refreshStatus(keyCx)
        } else if (event.key === 'b') {
          this.focusBlockedAgent()
        } else if (event.key === 'w') {
          this.openWebApp(keyCx)
        }
      })
      .child(
        h_flex()
          .justify_between()
          .items_center()
          .gap(8)
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(2)
              .child(div().font_semibold().text_size(13.5).child('Supersonic'))
              .child(
                div().text_size(11).text_color(c.muted).truncate().child(subtitleParts.join(' · ')),
              ),
          )
          .child(
            div()
              .id('supersonic-refresh')
              .flex_shrink(0)
              .px(8)
              .py(4)
              .rounded(5)
              .bg(c.raised)
              .border(1)
              .border_color(c.border)
              .text_size(11)
              .text_color(c.muted)
              .hover((style) => style.bg(c.hover).text_color(c.foreground))
              .on_click((_event, clickCx) => this.refreshStatus(clickCx))
              .child('Refresh'),
          ),
      )
      .child(
        h_flex()
          .gap(5)
          .child(
            h_flex()
              .id('supersonic-open-cockpit')
              .flex_1()
              .items_center()
              .justify_center()
              .px(7)
              .py(6)
              .rounded(6)
              .bg(c.solid)
              .text_color(c.solid_foreground)
              .font_semibold()
              .text_size(11.5)
              .on_click(() =>
                this.openSupersonicTerminal('right', ['supersonic', 'tui'], 'Supersonic'),
              )
              .child('Cockpit'),
          )
          .child(
            h_flex()
              .id('supersonic-open-web')
              .flex_shrink(0)
              .items_center()
              .justify_center()
              .px(8)
              .py(6)
              .rounded(6)
              .bg(this.openingWeb ? c.chrome : c.raised)
              .border(1)
              .border_color(c.border)
              .text_size(11.5)
              .text_color(this.openingWeb ? c.muted : c.foreground)
              .hover((style) => (this.openingWeb ? style : style.bg(c.hover)))
              .on_click((_event, clickCx) => this.openWebApp(clickCx))
              .child(this.openingWeb ? 'Web…' : 'Web'),
          )
          .child(
            h_flex()
              .id('supersonic-open-runner')
              .flex_1()
              .items_center()
              .justify_center()
              .px(7)
              .py(6)
              .rounded(6)
              .bg(c.raised)
              .border(1)
              .border_color(c.border)
              .text_size(11.5)
              .hover((style) => style.bg(c.hover))
              .on_click(() =>
                this.openSupersonicTerminal('down', ['supersonic', 'runner'], 'Supersonic Runner'),
              )
              .child('Runner'),
          )
          .child(
            h_flex()
              .id('supersonic-focus-blocked')
              .flex_shrink(0)
              .items_center()
              .justify_center()
              .px(8)
              .py(6)
              .rounded(6)
              .bg(blockedCount > 0 ? c.blocked : c.raised)
              .border(1)
              .border_color(blockedCount > 0 ? c.blocked : c.border)
              .text_size(11.5)
              .text_color(blockedCount > 0 ? c.solid_foreground : c.muted)
              .hover((style) =>
                blockedCount > 0 ? style : style.bg(c.hover).text_color(c.foreground),
              )
              .on_click(() => this.focusBlockedAgent())
              .child(blockedCount > 0 ? `Blocked (${blockedCount})` : 'Blocked'),
          ),
      )
      .child(
        v_flex()
          .p(8)
          .gap(4)
          .rounded(6)
          .bg(c.chrome)
          .border(1)
          .border_color(this.cliError ? c.blocked : c.border)
          .child(
            h_flex()
              .justify_between()
              .items_center()
              .child(div().text_size(11).font_semibold().text_color(c.muted).child('CLI Status'))
              .when(Boolean(this.lastCheckedAt), (el) =>
                el.child(div().text_size(10.5).text_color(c.dim).child(this.lastCheckedAt)),
              ),
          )
          .child(
            div()
              .text_size(11.5)
              .text_color(this.cliError ? c.blocked : c.foreground)
              .child(this.cliError || this.cliStatus),
          ),
      )
      .child(
        v_flex()
          .flex_1()
          .gap(10)
          .overflow_y_scrollbar()
          .when(summary.counts.humanGates > 0, (el) =>
            el.child(
              v_flex()
                .gap(5)
                .child(
                  h_flex()
                    .justify_between()
                    .items_center()
                    .child(
                      div()
                        .text_size(11)
                        .font_semibold()
                        .text_color(c.blocked)
                        .child(`Human Gates (${summary.counts.humanGates})`),
                    )
                    .child(div().text_size(10).text_color(c.dim).child('Browser approval')),
                )
                .children(
                  summary.humanGates.map((task) => {
                    const assignee = task.assignee_handle ? `@${task.assignee_handle}` : 'Any human'
                    return h_flex()
                      .id(`human-gate-${task.id}`)
                      .p(8)
                      .gap(8)
                      .items_center()
                      .justify_between()
                      .rounded(6)
                      .bg(c.chrome)
                      .border(1)
                      .border_color(c.blocked)
                      .hover((style) => style.bg(c.hover))
                      .on_click((_event, clickCx) => this.openTaskInBrowser(task, clickCx))
                      .child(
                        v_flex()
                          .flex_1()
                          .min_w(0)
                          .gap(2)
                          .child(
                            h_flex()
                              .gap(5)
                              .items_center()
                              .child(div().size(6).rounded(3).bg(c.blocked))
                              .child(div().font_semibold().text_size(11.5).child(task.key))
                              .child(
                                div()
                                  .text_size(10.5)
                                  .text_color(c.muted)
                                  .truncate()
                                  .child(`${assignee} · ${task.status}`),
                              ),
                          )
                          .child(
                            div()
                              .text_size(11.5)
                              .text_color(c.foreground)
                              .truncate()
                              .child(task.title),
                          ),
                      )
                      .child(
                        div()
                          .id(`human-gate-open-${task.id}`)
                          .flex_shrink(0)
                          .px(7)
                          .py(3)
                          .rounded(5)
                          .bg(c.blocked)
                          .text_size(10.5)
                          .font_semibold()
                          .text_color(c.solid_foreground)
                          .on_click((_event, clickCx) => {
                            clickCx.stop_propagation()
                            this.openTaskInBrowser(task, clickCx)
                          })
                          .child('Open'),
                      )
                  }),
                ),
            ),
          )
          .child(
            v_flex()
              .gap(6)
              .child(
                h_flex()
                  .justify_between()
                  .items_center()
                  .child(
                    div()
                      .text_size(11)
                      .font_semibold()
                      .text_color(c.muted)
                      .child(
                        this.boardSnapshot?.board.key
                          ? `Board Tasks · ${this.boardSnapshot.board.key} (${summary.counts.active})`
                          : `Board Tasks (${summary.counts.active})`,
                      ),
                  )
                  .when(Boolean(this.boardSnapshot), (el) =>
                    el.child(
                      div()
                        .text_size(10)
                        .text_color(c.dim)
                        .child(
                          `R:${summary.counts.ready} · P:${summary.counts.inProgress} · Rev:${summary.counts.inReview}`,
                        ),
                    ),
                  ),
              )
              .when(Boolean(this.boardSnapshot), (el) =>
                el.child(
                  h_flex()
                    .flex_wrap()
                    .gap(4)
                    .children(
                      filterTabs.map((tab) => {
                        const isSelected = activeFilter === tab.key
                        return div()
                          .id(`board-filter-${tab.key}`)
                          .px(6)
                          .py(3)
                          .rounded(5)
                          .bg(isSelected ? c.selected : c.chrome)
                          .border(1)
                          .border_color(isSelected ? (tab.urgent ? c.blocked : c.accent) : c.border)
                          .text_size(10.5)
                          .text_color(tab.urgent ? c.blocked : isSelected ? c.foreground : c.muted)
                          .hover((style) => style.bg(c.hover).text_color(c.foreground))
                          .on_click((_event, clickCx) => {
                            this.boardFilter = tab.key
                            clickCx.notify()
                          })
                          .child(`${tab.label} ${tab.count}`)
                      }),
                    ),
                ),
              )
              .when(this.boardLoading && !this.boardSnapshot, (el) =>
                el.child(
                  div()
                    .p(8)
                    .rounded(6)
                    .bg(c.chrome)
                    .text_size(11.5)
                    .text_color(c.dim)
                    .child('Loading board tasks…'),
                ),
              )
              .when(Boolean(this.boardError), (el) =>
                el.child(
                  div()
                    .p(8)
                    .rounded(6)
                    .bg(c.chrome)
                    .border(1)
                    .border_color(c.blocked)
                    .text_size(11)
                    .text_color(c.blocked)
                    .child(this.boardError),
                ),
              )
              .when(!this.boardLoading && !this.boardError && !this.boardSnapshot, (el) =>
                el.child(
                  div()
                    .p(8)
                    .rounded(6)
                    .bg(c.chrome)
                    .text_size(11.5)
                    .text_color(c.dim)
                    .child('Add .supersonic.json and run "supersonic login" to view live tasks.'),
                ),
              )
              .when(Boolean(this.boardSnapshot) && visibleTasks.length === 0, (el) =>
                el.child(
                  div()
                    .p(8)
                    .rounded(6)
                    .bg(c.chrome)
                    .text_size(11.5)
                    .text_color(c.dim)
                    .child('No tasks in this view.'),
                ),
              )
              .children(
                visibleTasks.map((task) => {
                  const dotColor = taskStatusColor(t, task)
                  const launchable = isLaunchableTask(task)
                  const launching = this.launchingTaskIds.has(task.id)
                  const matchingWorker = workerByTaskKey.get(task.key.toLowerCase())
                  const metaParts = [
                    task.status,
                    task.human_gated
                      ? task.assignee_handle
                        ? `@${task.assignee_handle}`
                        : 'Any human'
                      : (task.role ?? ''),
                    task.leased ? 'leased' : '',
                  ].filter(Boolean)

                  return h_flex()
                    .id(`board-task-${task.id}`)
                    .p(8)
                    .gap(8)
                    .items_center()
                    .justify_between()
                    .rounded(6)
                    .bg(c.chrome)
                    .border(1)
                    .border_color(task.human_gated ? c.blocked : c.border)
                    .hover((style) => style.bg(c.hover))
                    .on_click((_event, clickCx) => {
                      if (matchingWorker) {
                        run(matchingWorker.isAgent ? 'agent.focus' : 'pane.focus', {
                          terminal: matchingWorker.address,
                        })
                        return
                      }
                      this.openTaskInBrowser(task, clickCx)
                    })
                    .child(
                      v_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(2)
                        .child(
                          h_flex()
                            .gap(5)
                            .items_center()
                            .child(div().size(6).rounded(3).bg(dotColor))
                            .child(div().font_semibold().text_size(11.5).child(task.key))
                            .child(
                              div()
                                .text_size(10.5)
                                .text_color(c.dim)
                                .truncate()
                                .child(metaParts.join(' · ')),
                            ),
                        )
                        .child(
                          div()
                            .text_size(11.5)
                            .text_color(c.foreground)
                            .truncate()
                            .child(task.title),
                        ),
                    )
                    .child(
                      task.human_gated
                        ? div()
                            .id(`task-open-${task.id}`)
                            .flex_shrink(0)
                            .px(7)
                            .py(3)
                            .rounded(5)
                            .bg(c.blocked)
                            .text_size(10.5)
                            .font_semibold()
                            .text_color(c.solid_foreground)
                            .on_click((_event, clickCx) => {
                              clickCx.stop_propagation()
                              this.openTaskInBrowser(task, clickCx)
                            })
                            .child('Open')
                        : launchable
                          ? div()
                              .id(`task-launch-${task.id}`)
                              .flex_shrink(0)
                              .px(7)
                              .py(3)
                              .rounded(5)
                              .bg(launching ? c.raised : c.solid)
                              .text_size(10.5)
                              .font_semibold()
                              .text_color(launching ? c.muted : c.solid_foreground)
                              .on_click((_event, clickCx) => {
                                clickCx.stop_propagation()
                                this.launchBoardTask(task, clickCx)
                              })
                              .child(launching ? 'Launching…' : 'Launch')
                          : matchingWorker
                            ? div()
                                .id(`task-focus-${task.id}`)
                                .flex_shrink(0)
                                .px(7)
                                .py(3)
                                .rounded(5)
                                .bg(c.raised)
                                .border(1)
                                .border_color(c.border)
                                .text_size(10.5)
                                .text_color(c.muted)
                                .hover((style) => style.bg(c.hover).text_color(c.foreground))
                                .on_click((_event, clickCx) => {
                                  clickCx.stop_propagation()
                                  run(matchingWorker.isAgent ? 'agent.focus' : 'pane.focus', {
                                    terminal: matchingWorker.address,
                                  })
                                })
                                .child('Focus')
                            : div()
                                .id(`task-web-${task.id}`)
                                .flex_shrink(0)
                                .px(7)
                                .py(3)
                                .rounded(5)
                                .bg(c.raised)
                                .border(1)
                                .border_color(c.border)
                                .text_size(10.5)
                                .text_color(c.muted)
                                .hover((style) => style.bg(c.hover).text_color(c.foreground))
                                .on_click((_event, clickCx) => {
                                  clickCx.stop_propagation()
                                  this.openTaskInBrowser(task, clickCx)
                                })
                                .child('Open'),
                    )
                }),
              )
              .when(hiddenTaskCount > 0, (el) =>
                el.child(
                  div()
                    .px(6)
                    .py(4)
                    .text_size(10.5)
                    .text_color(c.dim)
                    .child(`+${hiddenTaskCount} more — open Cockpit for the full board.`),
                ),
              ),
          )
          .child(
            v_flex()
              .gap(6)
              .child(
                div()
                  .text_size(11)
                  .font_semibold()
                  .text_color(c.muted)
                  .child(`Workers & Agents (${workers.length})`),
              )
              .when(workers.length === 0, (el) =>
                el.child(
                  div()
                    .p(8)
                    .rounded(6)
                    .bg(c.chrome)
                    .text_size(11.5)
                    .text_color(c.dim)
                    .child('No active agents yet. Launch a Ready task or open Cockpit.'),
                ),
              )
              .children(
                workers.map((worker) =>
                  h_flex()
                    .id(`worker-${worker.address}`)
                    .p(8)
                    .gap(8)
                    .items_center()
                    .justify_between()
                    .rounded(6)
                    .bg(worker.focused ? c.selected : c.chrome)
                    .border(1)
                    .border_color(worker.focused ? c.accent : c.border)
                    .hover((style) => style.bg(c.hover))
                    .on_click(() =>
                      run(worker.isAgent ? 'agent.focus' : 'pane.focus', {
                        terminal: worker.address,
                      }),
                    )
                    .child(
                      v_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(2)
                        .child(div().font_semibold().text_size(12).truncate().child(worker.label))
                        .child(
                          div().text_size(10.5).text_color(c.dim).truncate().child(worker.detail),
                        ),
                    )
                    .child(
                      h_flex()
                        .flex_shrink(0)
                        .gap(5)
                        .items_center()
                        .child(div().size(7).rounded(4).bg(statusColor(t, worker.status)))
                        .child(
                          div()
                            .text_size(10.5)
                            .text_color(statusColor(t, worker.status))
                            .child(worker.status),
                        ),
                    ),
                ),
              ),
          ),
      )
  }
}
