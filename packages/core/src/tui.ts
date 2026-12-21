import { randomUUID } from 'node:crypto'
import { buildAgentLaunchSpec } from './agent-clients'
import { DEFAULT_SERVER_URL, normalizeServerUrl, type CustomAgentTemplate } from './config'
import type { BoardSnapshot, BoardTaskSummary, McpClient } from './mcp-client'
import { defaultAgentSpawner, type AgentSpawner } from './runner'
import { formatOsc8Hyperlink, type Osc7501Metadata, type Osc7501State } from './terminal'
import { GitWorktreeManager, type WorktreeProvider } from './worktree'

export interface HumanGatedItem {
  task: BoardTaskSummary
  deepLink: string
}

export interface CockpitTab {
  id: string
  label: string
  stage: string | null
  count: number
}

export interface CockpitState {
  serverUrl: string
  projectId: string
  boardId: string
  snapshot: BoardSnapshot
  selectedColumnIndex: number
  lastStageColumnIndex: number
  selectedTaskIndex: number
  scrollOffset: number
  showDetail: boolean
  showHelp: boolean
  runnerEnabled: boolean
  runnerConfigured: boolean
  connectionMode: 'connecting' | 'stream' | 'poll' | 'revoked'
  statusMessage: string
}

export interface ColorSupportOptions {
  env?: NodeJS.ProcessEnv
  isTTY?: boolean
}

export function shouldUseColor(options: ColorSupportOptions = {}): boolean {
  const env = options.env ?? process.env
  if (options.isTTY === false) {
    return false
  }
  const noColor = env['NO_COLOR']
  if (noColor !== undefined && noColor !== '') {
    return false
  }
  if (env['TERM'] === 'dumb') {
    return false
  }
  return Boolean(options.isTTY)
}

export function stripAnsi(input: string): string {
  let out = ''
  let i = 0
  const len = input.length

  while (i < len) {
    const code = input.charCodeAt(i)
    if (code === 0x1b && i + 1 < len) {
      const next = input.charCodeAt(i + 1)
      // CSI: ESC [ ... finalByte (0x40..0x7e)
      if (next === 0x5b) {
        i += 2
        while (i < len) {
          const c = input.charCodeAt(i)
          i += 1
          if (c >= 0x40 && c <= 0x7e) {
            break
          }
        }
        continue
      }
      // OSC: ESC ] ... (BEL or ESC \)
      if (next === 0x5d) {
        i += 2
        while (i < len) {
          const c = input.charCodeAt(i)
          if (c === 0x07) {
            i += 1
            break
          }
          if (c === 0x1b && i + 1 < len && input.charCodeAt(i + 1) === 0x5c) {
            i += 2
            break
          }
          i += 1
        }
        continue
      }
      // 2-byte ESC sequence
      i += 2
      continue
    }
    out += input[i]!
    i += 1
  }

  return out
}

function isDoubleWidthCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  )
}

function codePointWidth(cp: number): number {
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) {
    return 0
  }
  return isDoubleWidthCodePoint(cp) ? 2 : 1
}

export function visibleLength(input: string): number {
  const plain = stripAnsi(input)
  let width = 0
  for (const ch of plain) {
    const cp = ch.codePointAt(0)
    if (cp !== undefined) {
      width += codePointWidth(cp)
    }
  }
  return width
}

function sanitizeSingleLine(text: string): string {
  return text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export function truncateText(input: string, maxWidth: number): string {
  const clean = sanitizeSingleLine(input)
  if (maxWidth <= 0) {
    return ''
  }
  if (visibleLength(clean) <= maxWidth) {
    return clean
  }
  if (maxWidth === 1) {
    return '…'
  }

  const budget = maxWidth - 1
  const len = clean.length
  let acc = ''
  let used = 0
  let i = 0
  let sgrActive = false
  let pendingOsc8Open: { seq: string; terminator: string } | null = null
  let activeOsc8Terminator: string | null = null

  while (i < len) {
    const code = clean.charCodeAt(i)
    if (code === 0x1b) {
      if (i + 1 >= len) {
        break
      }
      const next = clean.charCodeAt(i + 1)
      // CSI: ESC [ ... finalByte (0x40..0x7e)
      if (next === 0x5b) {
        let j = i + 2
        let terminated = false
        let finalByte = 0
        while (j < len) {
          const c = clean.charCodeAt(j)
          j += 1
          if (c >= 0x40 && c <= 0x7e) {
            terminated = true
            finalByte = c
            break
          }
        }
        if (!terminated) {
          break
        }
        const seq = clean.slice(i, j)
        acc += seq
        if (finalByte === 0x6d) {
          sgrActive = seq !== '\u001b[0m' && seq !== '\u001b[m'
        }
        i = j
        continue
      }
      // OSC: ESC ] ... (BEL or ST)
      if (next === 0x5d) {
        let j = i + 2
        let terminator: string | null = null
        while (j < len) {
          const c = clean.charCodeAt(j)
          if (c === 0x07) {
            terminator = '\u0007'
            j += 1
            break
          }
          if (c === 0x1b && j + 1 < len && clean.charCodeAt(j + 1) === 0x5c) {
            terminator = '\u001b\\'
            j += 2
            break
          }
          j += 1
        }
        if (terminator === null) {
          break
        }
        const seq = clean.slice(i, j)
        if (seq.startsWith('\u001b]8;')) {
          const payload = seq.slice(4, seq.length - terminator.length)
          const semiIdx = payload.indexOf(';')
          const uri = semiIdx === -1 ? '' : payload.slice(semiIdx + 1)
          if (uri.length > 0) {
            pendingOsc8Open = { seq, terminator }
          } else {
            pendingOsc8Open = null
            if (activeOsc8Terminator !== null) {
              acc += seq
              activeOsc8Terminator = null
            }
          }
        } else {
          acc += seq
        }
        i = j
        continue
      }
      i += 2
      continue
    }

    const cp = clean.codePointAt(i)
    if (cp === undefined) {
      break
    }
    const ch = String.fromCodePoint(cp)
    const w = codePointWidth(cp)
    if (used + w > budget) {
      break
    }
    if (pendingOsc8Open !== null) {
      acc += pendingOsc8Open.seq
      activeOsc8Terminator = pendingOsc8Open.terminator
      pendingOsc8Open = null
    }
    acc += ch
    used += w
    i += ch.length
  }

  let result = `${acc.trimEnd()}…`
  if (activeOsc8Terminator !== null) {
    result += `\u001b]8;;${activeOsc8Terminator}`
  }
  if (sgrActive) {
    result += '\u001b[0m'
  }
  return result
}

function padRightVisible(text: string, width: number): string {
  const vis = visibleLength(text)
  if (vis >= width) {
    return text
  }
  return `${text}${' '.repeat(width - vis)}`
}

export function wrapText(input: string, maxWidth: number, maxLines: number): string[] {
  if (maxWidth <= 0 || maxLines <= 0) {
    return []
  }
  const paragraphs = input.replace(/\r\n?/g, '\n').split('\n')
  const wrapped: string[] = []

  for (const para of paragraphs) {
    const trimmed = para.trim()
    if (!trimmed) {
      if (wrapped.length > 0 && wrapped[wrapped.length - 1] !== '') {
        wrapped.push('')
      }
      continue
    }

    const words = trimmed.split(/\s+/)
    let line = ''
    for (const word of words) {
      if (!line) {
        if (visibleLength(word) <= maxWidth) {
          line = word
        } else {
          line = truncateText(word, maxWidth)
        }
      } else if (visibleLength(line) + 1 + visibleLength(word) <= maxWidth) {
        line = `${line} ${word}`
      } else {
        wrapped.push(line)
        if (visibleLength(word) <= maxWidth) {
          line = word
        } else {
          line = truncateText(word, maxWidth)
        }
      }
    }
    if (line) {
      wrapped.push(line)
    }
  }

  while (wrapped.length > 0 && wrapped[wrapped.length - 1] === '') {
    wrapped.pop()
  }

  if (wrapped.length <= maxLines) {
    return wrapped
  }

  const sliced = wrapped.slice(0, maxLines)
  const lastIdx = maxLines - 1
  const last = sliced[lastIdx] ?? ''
  if (visibleLength(last) >= maxWidth) {
    sliced[lastIdx] = truncateText(last, maxWidth)
  } else if (!last.endsWith('…')) {
    sliced[lastIdx] = truncateText(`${last}…`, maxWidth)
  }
  return sliced
}

export function parseCockpitKeys(chunk: string): string[] {
  const keys: string[] = []
  let i = 0
  const len = chunk.length

  while (i < len) {
    const ch = chunk[i]!
    if (ch === '\u001b') {
      if (i + 1 >= len) {
        keys.push('\u001b')
        i += 1
        continue
      }
      const next = chunk[i + 1]!
      if (next === '[') {
        let j = i + 2
        while (j < len) {
          const code = chunk.charCodeAt(j)
          j += 1
          if (code >= 0x40 && code <= 0x7e) {
            break
          }
        }
        keys.push(chunk.slice(i, j))
        i = j
        continue
      }
      if (next === 'O' && i + 2 < len) {
        keys.push(chunk.slice(i, i + 3))
        i += 3
        continue
      }
      keys.push('\u001b')
      i += 1
      continue
    }

    if (ch === '\r' && i + 1 < len && chunk[i + 1] === '\n') {
      keys.push('\r')
      i += 2
      continue
    }

    keys.push(ch)
    i += 1
  }

  return keys
}

export function taskDeepLinkUrl(
  serverUrl: string,
  projectId: string,
  _boardId: string,
  taskId: string,
): string {
  const base = normalizeServerUrl(serverUrl || DEFAULT_SERVER_URL)
  return `${base}/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`
}

export function isHumanGatedTask(task: BoardTaskSummary, snapshot: BoardSnapshot): boolean {
  if (task.assignee_kind === 'human') {
    return true
  }
  const stageMeta = snapshot.board.statuses[task.status]
  return stageMeta?.kind === 'human'
}

export function getHumanGatedTasks(state: CockpitState): HumanGatedItem[] {
  return state.snapshot.tasks
    .filter((task) => isHumanGatedTask(task, state.snapshot))
    .map((task) => ({
      task,
      deepLink: taskDeepLinkUrl(state.serverUrl, state.projectId, state.boardId, task.id),
    }))
}

export function getColumnTasks(snapshot: BoardSnapshot, stage: string): BoardTaskSummary[] {
  return snapshot.tasks.filter((task) => task.status === stage)
}

export function getCockpitTabs(snapshot: BoardSnapshot): CockpitTab[] {
  const stageTabs: CockpitTab[] = snapshot.board.stage_order.map((stage) => ({
    id: stage,
    label: stage,
    stage,
    count: getColumnTasks(snapshot, stage).length,
  }))
  stageTabs.push({
    id: '__all__',
    label: 'All',
    stage: null,
    count: snapshot.tasks.length,
  })
  return stageTabs
}

export function getAllOrderedTasks(snapshot: BoardSnapshot): BoardTaskSummary[] {
  const ordered: BoardTaskSummary[] = []
  const seen = new Set<string>()
  for (const stage of snapshot.board.stage_order) {
    for (const task of snapshot.tasks) {
      if (task.status === stage && !seen.has(task.id)) {
        ordered.push(task)
        seen.add(task.id)
      }
    }
  }
  for (const task of snapshot.tasks) {
    if (!seen.has(task.id)) {
      ordered.push(task)
      seen.add(task.id)
    }
  }
  return ordered
}

export function getVisibleTasks(state: CockpitState): BoardTaskSummary[] {
  const tabs = getCockpitTabs(state.snapshot)
  const clampedCol = Math.max(0, Math.min(tabs.length - 1, state.selectedColumnIndex))
  const activeTab = tabs[clampedCol]
  if (!activeTab || activeTab.stage === null) {
    return getAllOrderedTasks(state.snapshot)
  }
  return getColumnTasks(state.snapshot, activeTab.stage)
}

export function getSelectedTask(state: CockpitState): BoardTaskSummary | undefined {
  const tasks = getVisibleTasks(state)
  if (tasks.length === 0) {
    return undefined
  }
  const idx = Math.max(0, Math.min(tasks.length - 1, state.selectedTaskIndex))
  return tasks[idx]
}

export function updateCockpitSnapshot(state: CockpitState, snapshot: BoardSnapshot): CockpitState {
  const previousTaskId = getSelectedTask(state)?.id
  const tabs = getCockpitTabs(snapshot)
  const nextCol = Math.max(0, Math.min(tabs.length - 1, state.selectedColumnIndex))
  const stageCount = snapshot.board.stage_order.length
  const nextLastStage = Math.max(
    0,
    Math.min(Math.max(0, stageCount - 1), state.lastStageColumnIndex),
  )

  const nextBase: CockpitState = {
    ...state,
    snapshot,
    selectedColumnIndex: nextCol,
    lastStageColumnIndex: nextLastStage,
  }

  const visible = getVisibleTasks(nextBase)
  let nextTaskIndex = Math.max(
    0,
    Math.min(Math.max(0, visible.length - 1), state.selectedTaskIndex),
  )
  if (previousTaskId) {
    const foundIdx = visible.findIndex((task) => task.id === previousTaskId)
    if (foundIdx !== -1) {
      nextTaskIndex = foundIdx
    }
  }

  return {
    ...nextBase,
    selectedTaskIndex: nextTaskIndex,
    scrollOffset: Math.max(0, Math.min(state.scrollOffset, nextTaskIndex)),
  }
}

export function createInitialCockpitState(params: {
  serverUrl?: string
  projectId: string
  boardId: string
  snapshot: BoardSnapshot
  runnerConfigured?: boolean
}): CockpitState {
  return {
    serverUrl: normalizeServerUrl(params.serverUrl ?? DEFAULT_SERVER_URL),
    projectId: params.projectId,
    boardId: params.boardId,
    snapshot: params.snapshot,
    selectedColumnIndex: 0,
    lastStageColumnIndex: 0,
    selectedTaskIndex: 0,
    scrollOffset: 0,
    showDetail: false,
    showHelp: false,
    runnerEnabled: false,
    runnerConfigured: params.runnerConfigured ?? false,
    connectionMode: 'connecting',
    statusMessage: 'Ready · Press ? for keyboard shortcuts',
  }
}

export type CockpitAction =
  | { type: 'none' }
  | { type: 'quit' }
  | { type: 'refresh' }
  | { type: 'launch'; task: BoardTaskSummary }
  | { type: 'open_link'; url: string; task: BoardTaskSummary }
  | { type: 'toggle_runner'; enabled: boolean }

export interface HandleCockpitKeyOptions {
  pageSize?: number
}

function clampTaskNavigation(state: CockpitState, nextIdx: number): CockpitState {
  const count = getVisibleTasks(state).length
  const bounded = Math.max(0, Math.min(Math.max(0, count - 1), nextIdx))
  return {
    ...state,
    selectedTaskIndex: bounded,
  }
}

function switchTab(state: CockpitState, nextCol: number): CockpitState {
  const stageCount = state.snapshot.board.stage_order.length
  const nextLastStage =
    nextCol < stageCount
      ? nextCol
      : Math.max(0, Math.min(Math.max(0, stageCount - 1), state.lastStageColumnIndex))
  return {
    ...state,
    selectedColumnIndex: nextCol,
    lastStageColumnIndex: nextLastStage,
    selectedTaskIndex: 0,
    scrollOffset: 0,
  }
}

export function handleCockpitKey(
  state: CockpitState,
  key: string,
  options: HandleCockpitKeyOptions = {},
): { state: CockpitState; action: CockpitAction } {
  const tabs = getCockpitTabs(state.snapshot)
  const tabCount = Math.max(1, tabs.length)
  const maxCol = tabCount - 1
  const pageSize = Math.max(1, options.pageSize ?? 8)

  if (key === 'q' || key === '\u0003') {
    return { state, action: { type: 'quit' } }
  }

  if (key === '?') {
    return {
      state: { ...state, showHelp: !state.showHelp },
      action: { type: 'none' },
    }
  }

  if (key === '\u001b') {
    if (state.showHelp) {
      return {
        state: { ...state, showHelp: false },
        action: { type: 'none' },
      }
    }
    if (state.showDetail) {
      return {
        state: { ...state, showDetail: false },
        action: { type: 'none' },
      }
    }
    return { state, action: { type: 'none' } }
  }

  if (state.showHelp) {
    return { state, action: { type: 'none' } }
  }

  // Stage tab navigation: left / right / Tab / Shift+Tab / 'a' (All)
  if (key === 'h' || key === '\u001b[D' || key === '\u001bOD') {
    const nextCol = Math.max(0, state.selectedColumnIndex - 1)
    return { state: switchTab(state, nextCol), action: { type: 'none' } }
  }

  if (key === 'l' || key === '\u001b[C' || key === '\u001bOC') {
    const nextCol = Math.min(maxCol, state.selectedColumnIndex + 1)
    return { state: switchTab(state, nextCol), action: { type: 'none' } }
  }

  if (key === '\t') {
    const nextCol = (state.selectedColumnIndex + 1) % tabCount
    return { state: switchTab(state, nextCol), action: { type: 'none' } }
  }

  if (key === '\u001b[Z') {
    const nextCol = (state.selectedColumnIndex - 1 + tabCount) % tabCount
    return { state: switchTab(state, nextCol), action: { type: 'none' } }
  }

  if (key === 'a') {
    const allIdx = maxCol
    if (state.selectedColumnIndex === allIdx && state.snapshot.board.stage_order.length > 0) {
      const targetStage = Math.max(
        0,
        Math.min(state.snapshot.board.stage_order.length - 1, state.lastStageColumnIndex),
      )
      return { state: switchTab(state, targetStage), action: { type: 'none' } }
    }
    return { state: switchTab(state, allIdx), action: { type: 'none' } }
  }

  // Task list navigation
  if (key === 'j' || key === '\u001b[B' || key === '\u001bOB') {
    return {
      state: clampTaskNavigation(state, state.selectedTaskIndex + 1),
      action: { type: 'none' },
    }
  }

  if (key === 'k' || key === '\u001b[A' || key === '\u001bOA') {
    return {
      state: clampTaskNavigation(state, state.selectedTaskIndex - 1),
      action: { type: 'none' },
    }
  }

  if (key === 'g' || key === '\u001b[H' || key === '\u001bOH' || key === '\u001b[1~') {
    return {
      state: clampTaskNavigation(state, 0),
      action: { type: 'none' },
    }
  }

  if (key === 'G' || key === '\u001b[F' || key === '\u001bOF' || key === '\u001b[4~') {
    const count = getVisibleTasks(state).length
    return {
      state: clampTaskNavigation(state, Math.max(0, count - 1)),
      action: { type: 'none' },
    }
  }

  if (key === '\u001b[5~') {
    return {
      state: clampTaskNavigation(state, state.selectedTaskIndex - pageSize),
      action: { type: 'none' },
    }
  }

  if (key === '\u001b[6~') {
    return {
      state: clampTaskNavigation(state, state.selectedTaskIndex + pageSize),
      action: { type: 'none' },
    }
  }

  // Detail pane toggle
  if (key === '\r' || key === '\n' || key === ' ') {
    return {
      state: { ...state, showDetail: !state.showDetail },
      action: { type: 'none' },
    }
  }

  // Refresh board immediately
  if (key === 'r') {
    return {
      state: { ...state, statusMessage: 'Refreshing board…' },
      action: { type: 'refresh' },
    }
  }

  // Toggle real autonomous queue runner
  if (key === 'R') {
    if (state.runnerEnabled) {
      return {
        state: {
          ...state,
          runnerEnabled: false,
          statusMessage: 'Stopping autonomous queue runner…',
        },
        action: { type: 'toggle_runner', enabled: false },
      }
    }
    if (!state.runnerConfigured) {
      return {
        state: {
          ...state,
          runnerEnabled: false,
          statusMessage:
            'Runner unconfigured: add runner.roles in ~/.config/supersonic/config.json or run "supersonic runner".',
        },
        action: { type: 'toggle_runner', enabled: true },
      }
    }
    return {
      state: {
        ...state,
        runnerEnabled: true,
        statusMessage: 'Starting autonomous queue runner…',
      },
      action: { type: 'toggle_runner', enabled: true },
    }
  }

  // Open task deep-link in browser (or OSC 8 over SSH)
  if (key === 'o') {
    const selected = getSelectedTask(state) ?? getHumanGatedTasks(state)[0]?.task
    if (!selected) {
      return {
        state: { ...state, statusMessage: 'No task selected to open.' },
        action: { type: 'none' },
      }
    }
    const url = taskDeepLinkUrl(state.serverUrl, state.projectId, state.boardId, selected.id)
    return {
      state: { ...state, statusMessage: `Opening ${selected.key}: ${url}` },
      action: { type: 'open_link', url, task: selected },
    }
  }

  // Launch task in isolated worktree
  if (key === 'x') {
    const selected = getSelectedTask(state)
    if (!selected) {
      return {
        state: { ...state, statusMessage: 'No task selected to launch.' },
        action: { type: 'none' },
      }
    }
    if (isHumanGatedTask(selected, state.snapshot)) {
      const url = taskDeepLinkUrl(state.serverUrl, state.projectId, state.boardId, selected.id)
      return {
        state: {
          ...state,
          statusMessage: `${selected.key} is human-gated. Open in web app: ${url}`,
        },
        action: { type: 'open_link', url, task: selected },
      }
    }
    return {
      state: { ...state, statusMessage: `Launching ${selected.key}…` },
      action: { type: 'launch', task: selected },
    }
  }

  return { state, action: { type: 'none' } }
}

export interface CockpitRenderOptions {
  width?: number
  height?: number
  color?: boolean
  hyperlink?: boolean
  interactive?: boolean
}

export interface CockpitOsc7501Status {
  state: Osc7501State
  meta?: Osc7501Metadata
}

export function deriveCockpitOsc7501State(state: CockpitState): CockpitOsc7501Status {
  if (state.connectionMode === 'revoked') {
    return { state: 'error', meta: { reason: 'access_revoked' } }
  }

  const humanGated = getHumanGatedTasks(state)
  const firstGated = humanGated[0]
  if (firstGated) {
    return {
      state: 'blocked',
      meta: {
        taskKey: firstGated.task.key,
        reason: 'human_gated',
      },
    }
  }

  const workingTask = state.snapshot.tasks.find((task) => {
    const stageMeta = state.snapshot.board.statuses[task.status]
    return task.leased === true || stageMeta?.kind === 'working'
  })
  if (workingTask) {
    return {
      state: 'working',
      meta: {
        taskKey: workingTask.key,
        ...(workingTask.role ? { role: workingTask.role } : {}),
      },
    }
  }

  return { state: 'idle' }
}

interface AnsiPalette {
  enabled: boolean
  bold: (s: string) => string
  dim: (s: string) => string
  inverse: (s: string) => string
  cyan: (s: string) => string
  boldCyan: (s: string) => string
  green: (s: string) => string
  boldGreen: (s: string) => string
  yellow: (s: string) => string
  boldYellow: (s: string) => string
  red: (s: string) => string
  boldRed: (s: string) => string
  magenta: (s: string) => string
  blue: (s: string) => string
}

function createPalette(enabled: boolean): AnsiPalette {
  const wrap = (code: string) => (text: string) =>
    enabled && text.length > 0 ? `\u001b[${code}m${text}\u001b[0m` : text
  return {
    enabled,
    bold: wrap('1'),
    dim: wrap('2'),
    inverse: wrap('7'),
    cyan: wrap('36'),
    boldCyan: wrap('1;36'),
    green: wrap('32'),
    boldGreen: wrap('1;32'),
    yellow: wrap('33'),
    boldYellow: wrap('1;33'),
    red: wrap('31'),
    boldRed: wrap('1;31'),
    magenta: wrap('35'),
    blue: wrap('34'),
  }
}

function renderRule(width: number, palette: AnsiPalette, title?: string): string {
  if (!title) {
    return palette.dim('─'.repeat(Math.max(1, width)))
  }
  const cleanTitle = truncateText(title, Math.max(1, width - 5))
  const prefix = `── ${cleanTitle} `
  const remaining = Math.max(0, width - visibleLength(prefix))
  return `${palette.dim('──')} ${palette.bold(cleanTitle)} ${palette.dim('─'.repeat(remaining))}`
}

function renderHeaderBar(state: CockpitState, width: number, palette: AnsiPalette): string {
  const board = state.snapshot.board
  const humanGatedCount = getHumanGatedTasks(state).length
  const compact = width < 76

  const connBadge = (() => {
    switch (state.connectionMode) {
      case 'stream':
        return palette.green('● stream')
      case 'poll':
        return palette.yellow('● poll')
      case 'revoked':
        return palette.boldRed('✖ revoked')
      default:
        return palette.yellow('○ sync')
    }
  })()

  const runnerBadge = state.runnerEnabled
    ? palette.boldGreen(compact ? 'R:ON' : 'Runner:ON')
    : palette.dim(compact ? 'R:OFF' : 'Runner:OFF')

  const gateBadge =
    humanGatedCount > 0
      ? palette.boldYellow(
          compact
            ? `!${String(humanGatedCount)}`
            : `! ${String(humanGatedCount)} ${humanGatedCount === 1 ? 'gate' : 'gates'}`,
        )
      : ''

  const rightParts = [connBadge, runnerBadge, ...(gateBadge ? [gateBadge] : [])]
  const rightStr = rightParts.join('  ')
  const rightWidth = visibleLength(rightStr)

  const titlePrefix = compact ? '◆ ' : '◆ Supersonic Cockpit · '
  const rawTitle = `${titlePrefix}${board.name} (${board.key})`
  const maxLeftWidth = Math.max(8, width - rightWidth - 2)
  const leftText = truncateText(rawTitle, maxLeftWidth)
  const styledLeft = palette.boldCyan(leftText)
  const gap = Math.max(1, width - visibleLength(styledLeft) - rightWidth)

  if (visibleLength(styledLeft) + 1 + rightWidth > width) {
    return palette.boldCyan(truncateText(rawTitle, width))
  }
  return `${styledLeft}${' '.repeat(gap)}${rightStr}`
}

function renderTabStrip(state: CockpitState, width: number, palette: AnsiPalette): string {
  const tabs = getCockpitTabs(state.snapshot)
  const activeIdx = Math.max(0, Math.min(tabs.length - 1, state.selectedColumnIndex))

  const formattedTabs = tabs.map((tab, idx) => {
    const isActive = idx === activeIdx
    const plain = isActive
      ? `[${tab.label} (${String(tab.count)})]`
      : `${tab.label} (${String(tab.count)})`
    const styled = isActive ? palette.boldCyan(plain) : palette.dim(plain)
    return { plain, styled, width: visibleLength(plain) }
  })

  const sep = '  '
  const sepWidth = sep.length

  // Try fitting all tabs first
  const totalWidth =
    formattedTabs.reduce((sum, t) => sum + t.width, 0) +
    Math.max(0, formattedTabs.length - 1) * sepWidth
  if (totalWidth <= width) {
    return formattedTabs.map((t) => t.styled).join(sep)
  }

  // Window tabs around activeIdx so the active tab is always visible
  let start = activeIdx
  let end = activeIdx
  const activeTab = formattedTabs[activeIdx]!
  const indicatorWidth = 2 // "‹ " or " ›"
  const initialLeftInd = start > 0 ? indicatorWidth : 0
  const initialRightInd = end < formattedTabs.length - 1 ? indicatorWidth : 0
  const initialInd = initialLeftInd + initialRightInd

  if (activeTab.width + initialInd > width) {
    const leftMark = start > 0 && width > initialInd ? palette.dim('‹ ') : ''
    const rightMark = end < formattedTabs.length - 1 && width > initialInd ? palette.dim(' ›') : ''
    const usedInd = (leftMark ? indicatorWidth : 0) + (rightMark ? indicatorWidth : 0)
    const tabBudget = Math.max(1, width - usedInd)
    return `${leftMark}${palette.boldCyan(truncateText(activeTab.plain, tabBudget))}${rightMark}`
  }

  let used = activeTab.width

  const canExpand = (candidateIdx: number): boolean => {
    const cand = formattedTabs[candidateIdx]
    if (!cand) {
      return false
    }
    const nextStart = Math.min(start, candidateIdx)
    const nextEnd = Math.max(end, candidateIdx)
    const leftInd = nextStart > 0 ? indicatorWidth : 0
    const rightInd = nextEnd < formattedTabs.length - 1 ? indicatorWidth : 0
    return used + sepWidth + cand.width + leftInd + rightInd <= width
  }

  let progressed = true
  while (progressed) {
    progressed = false
    if (end + 1 < formattedTabs.length && canExpand(end + 1)) {
      end += 1
      used += sepWidth + formattedTabs[end]!.width
      progressed = true
    }
    if (start - 1 >= 0 && canExpand(start - 1)) {
      start -= 1
      used += sepWidth + formattedTabs[start]!.width
      progressed = true
    }
  }

  const slice = formattedTabs
    .slice(start, end + 1)
    .map((t) => t.styled)
    .join(sep)
  const leftMark = start > 0 ? palette.dim('‹ ') : ''
  const rightMark = end < formattedTabs.length - 1 ? palette.dim(' ›') : ''
  return `${leftMark}${slice}${rightMark}`
}

function renderHumanGateBanner(
  state: CockpitState,
  width: number,
  palette: AnsiPalette,
): string | null {
  const humanGated = getHumanGatedTasks(state)
  if (humanGated.length === 0) {
    return null
  }
  const first = humanGated[0]!
  const assignee = first.task.assignee_handle ? `@${first.task.assignee_handle}` : 'Any human'
  const more = humanGated.length > 1 ? ` (+${String(humanGated.length - 1)} more)` : ''
  const text = `! Human gate: ${first.task.key} [${assignee}] ${first.task.title}${more}`
  return palette.boldYellow(truncateText(text, width))
}

function renderTaskRow(params: {
  task: BoardTaskSummary
  snapshot: BoardSnapshot
  selected: boolean
  showStageBadge: boolean
  width: number
  palette: AnsiPalette
}): string {
  const { task, snapshot, selected, showStageBadge, width, palette } = params
  const humanGated = isHumanGatedTask(task, snapshot)
  const stageKind = snapshot.board.statuses[task.status]?.kind ?? ''
  const compact = width < 52

  const marker = selected ? (palette.enabled ? '▸ ' : '> ') : '  '
  const keyPlain = task.key

  const badges: Array<{ plain: string; styled: string }> = []
  if (showStageBadge) {
    const stagePlain = `[${truncateText(task.status, compact ? 10 : 14)}]`
    const stageStyled =
      stageKind === 'working'
        ? palette.cyan(stagePlain)
        : stageKind === 'claimable'
          ? palette.green(stagePlain)
          : stageKind === 'human'
            ? palette.yellow(stagePlain)
            : palette.dim(stagePlain)
    badges.push({ plain: stagePlain, styled: stageStyled })
  }

  if (humanGated) {
    const label = compact ? '[!]' : '[HUMAN]'
    badges.push({ plain: label, styled: palette.boldYellow(label) })
  } else if (task.leased) {
    const label = compact ? '[L]' : '[leased]'
    badges.push({ plain: label, styled: palette.yellow(label) })
  }

  if (task.assignee_handle) {
    const label = `@${truncateText(task.assignee_handle, compact ? 10 : 16)}`
    badges.push({ plain: label, styled: palette.yellow(label) })
  } else if (task.role) {
    const label = `[${truncateText(task.role, compact ? 8 : 12)}]`
    badges.push({ plain: label, styled: palette.magenta(label) })
  }

  // Drop lower-priority trailing badges if row width is very tight
  const prefixBaseLen = visibleLength(marker) + visibleLength(keyPlain) + 1
  const keptBadges: Array<{ plain: string; styled: string }> = []
  let badgesWidth = 0
  for (const badge of badges) {
    const addWidth = visibleLength(badge.plain) + 1
    if (prefixBaseLen + badgesWidth + addWidth + 10 <= width) {
      keptBadges.push(badge)
      badgesWidth += addWidth
    }
  }

  const titleBudget = Math.max(0, width - prefixBaseLen - badgesWidth)
  const titlePlain = titleBudget > 0 ? truncateText(task.title, titleBudget) : ''

  if (selected && palette.enabled) {
    const plainLine = [
      `${marker}${keyPlain}`,
      ...keptBadges.map((b) => b.plain),
      ...(titlePlain ? [titlePlain] : []),
    ].join(' ')
    return palette.inverse(padRightVisible(truncateText(plainLine, width), width))
  }

  const styledKey = selected ? palette.bold(keyPlain) : palette.cyan(keyPlain)
  const parts = [`${marker}${styledKey}`, ...keptBadges.map((b) => b.styled)]
  if (titlePlain) {
    parts.push(selected ? palette.bold(titlePlain) : titlePlain)
  }
  return padRightVisible(parts.join(' '), width)
}

function renderTaskListLines(params: {
  state: CockpitState
  width: number
  height: number
  palette: AnsiPalette
}): { lines: string[]; scrollLabel: string } {
  const { state, width, height, palette } = params
  const tasks = getVisibleTasks(state)
  const tabs = getCockpitTabs(state.snapshot)
  const activeTab = tabs[Math.max(0, Math.min(tabs.length - 1, state.selectedColumnIndex))]
  const showStageBadge = activeTab?.stage === null

  if (height <= 0) {
    return { lines: [], scrollLabel: '' }
  }

  if (tasks.length === 0) {
    const stageLabel = activeTab?.label ?? 'stage'
    const emptyMsg = `No tasks in ${stageLabel}. Use ←/→ or Tab to switch stages, or "a" for All.`
    const wrapped = wrapText(emptyMsg, Math.max(1, width - 2), height)
    const lines = wrapped.map((line) => padRightVisible(`  ${palette.dim(line)}`, width))
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    return { lines, scrollLabel: '0/0' }
  }

  const selectedIdx = Math.max(0, Math.min(tasks.length - 1, state.selectedTaskIndex))
  let scrollOffset = Math.max(0, Math.min(state.scrollOffset, tasks.length - 1))
  if (selectedIdx < scrollOffset) {
    scrollOffset = selectedIdx
  } else if (selectedIdx >= scrollOffset + height) {
    scrollOffset = selectedIdx - height + 1
  }
  const maxOffset = Math.max(0, tasks.length - height)
  scrollOffset = Math.min(scrollOffset, maxOffset)

  const visibleSlice = tasks.slice(scrollOffset, scrollOffset + height)
  const lines = visibleSlice.map((task, offset) =>
    renderTaskRow({
      task,
      snapshot: state.snapshot,
      selected: scrollOffset + offset === selectedIdx,
      showStageBadge,
      width,
      palette,
    }),
  )

  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }

  const hasAbove = scrollOffset > 0
  const hasBelow = scrollOffset + height < tasks.length
  const arrows = `${hasAbove ? '▲' : ''}${hasBelow ? '▼' : ''}`
  const scrollLabel = `${String(selectedIdx + 1)}/${String(tasks.length)}${arrows ? ` ${arrows}` : ''}`
  return { lines, scrollLabel }
}

function renderDetailLines(params: {
  state: CockpitState
  width: number
  height: number
  palette: AnsiPalette
  hyperlink: boolean
}): string[] {
  const { state, width, height, palette, hyperlink } = params
  const lines: string[] = []
  if (height <= 0) {
    return lines
  }

  const task = getSelectedTask(state)
  if (!task) {
    lines.push(
      padRightVisible(palette.dim(truncateText('Select a task to inspect details.', width)), width),
    )
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    return lines
  }

  // 1. Title (up to 2 wrapped lines)
  const titleLines = wrapText(`${task.key} — ${task.title}`, width, Math.min(2, height))
  for (const tLine of titleLines) {
    lines.push(padRightVisible(palette.bold(tLine), width))
  }

  // 2. Stage / Role / Assignee / Lease metadata
  if (lines.length < height) {
    const humanGated = isHumanGatedTask(task, state.snapshot)
    const assigneeStr = humanGated
      ? task.assignee_handle
        ? `@${task.assignee_handle} (human)`
        : 'Any human'
      : (task.role ?? 'unassigned')
    const leaseStr = task.leased
      ? task.lease_run
        ? `active (${task.lease_run.slice(0, 8)})`
        : 'active'
      : 'none'
    const metaPlain = `Stage: ${task.status} · Owner: ${assigneeStr} · Lease: ${leaseStr}`
    const metaLines = wrapText(metaPlain, width, Math.min(2, height - lines.length))
    for (const mLine of metaLines) {
      lines.push(padRightVisible(palette.dim(mLine), width))
    }
  }

  // 3. Clickable OSC 8 Link
  if (lines.length < height) {
    const url = taskDeepLinkUrl(state.serverUrl, state.projectId, state.boardId, task.id)
    const prefix = 'Link: '
    const urlBudget = Math.max(4, width - prefix.length)
    const visibleUrl = truncateText(url, urlBudget)
    const formattedUrl = hyperlink ? formatOsc8Hyperlink(url, visibleUrl) : visibleUrl
    lines.push(padRightVisible(`${palette.dim(prefix)}${palette.blue(formattedUrl)}`, width))
  }

  // 4. Checkpoint excerpt
  if (lines.length < height) {
    const checkpointText = task.checkpoint?.trim() || '(none)'
    const remainingForCheckpoint = task.description?.trim()
      ? Math.max(1, Math.floor((height - lines.length) / 2))
      : height - lines.length
    const cpLines = wrapText(`Checkpoint: ${checkpointText}`, width, remainingForCheckpoint)
    for (const cpLine of cpLines) {
      if (lines.length >= height) {
        break
      }
      lines.push(padRightVisible(cpLine, width))
    }
  }

  // 5. Description excerpt (if present and space remains)
  const descText = task.description?.trim()
  if (descText && lines.length < height) {
    const remaining = height - lines.length
    const descLines = wrapText(`Description: ${descText}`, width, remaining)
    for (const dLine of descLines) {
      if (lines.length >= height) {
        break
      }
      lines.push(padRightVisible(palette.dim(dLine), width))
    }
  }

  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }
  return lines
}

const HELP_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  ['← / →, h / l', 'Switch stage tabs'],
  ['Tab / S-Tab', 'Cycle stages (+ All)'],
  ['↑ / ↓, j / k', 'Move task selection'],
  ['PgUp/Dn, g/G', 'Page / first / last task'],
  ['a', 'Toggle All view'],
  ['Enter / Space', 'Toggle detail panel'],
  ['x', 'Launch task in worktree'],
  ['o', 'Open browser deep-link'],
  ['r', 'Refresh board immediately'],
  ['R', 'Toggle autonomous runner'],
  ['? / Esc', 'Help / close overlay'],
  ['q / Ctrl+C', 'Quit cockpit'],
]

function renderHelpOverlay(width: number, height: number, palette: AnsiPalette): string[] {
  const innerWidth = Math.max(10, width - 2)
  const lines: string[] = []
  if (height <= 0) {
    return lines
  }

  const title = 'Keyboard Shortcuts (? or Esc to close)'
  const clippedTitle = truncateText(title, Math.max(4, innerWidth - 4))
  const topFill = Math.max(0, innerWidth - visibleLength(clippedTitle) - 3)
  lines.push(
    `${palette.cyan('┌─ ')}${palette.boldCyan(clippedTitle)}${palette.cyan(` ${'─'.repeat(topFill)}┐`)}`,
  )

  const contentBudget = Math.max(0, height - 2)
  const useTwoColumns = innerWidth >= 68 && contentBudget < HELP_ENTRIES.length
  const contentLines: string[] = []

  if (useTwoColumns) {
    const half = Math.ceil(HELP_ENTRIES.length / 2)
    const colWidth = Math.floor((innerWidth - 3) / 2)
    for (let i = 0; i < half; i++) {
      const leftEntry = HELP_ENTRIES[i]
      const rightEntry = HELP_ENTRIES[i + half]
      const formatEntry = (entry: readonly [string, string] | undefined): string => {
        if (!entry) {
          return ' '.repeat(colWidth)
        }
        const keyCol = padRightVisible(palette.boldCyan(truncateText(entry[0], 15)), 16)
        const descCol = truncateText(entry[1], Math.max(1, colWidth - 16))
        return padRightVisible(`${keyCol}${descCol}`, colWidth)
      }
      contentLines.push(` ${formatEntry(leftEntry)} ${formatEntry(rightEntry)} `)
    }
  } else {
    const keyColWidth = innerWidth >= 42 ? 16 : 12
    for (const [k, desc] of HELP_ENTRIES) {
      const keyPart = padRightVisible(
        palette.boldCyan(truncateText(k, keyColWidth - 1)),
        keyColWidth,
      )
      const descPart = truncateText(desc, Math.max(1, innerWidth - keyColWidth - 2))
      contentLines.push(` ${keyPart}${descPart}`)
    }
  }

  for (let i = 0; i < contentBudget; i++) {
    const row = contentLines[i] ?? ''
    const fitted = padRightVisible(row, innerWidth)
    lines.push(`${palette.cyan('│')}${fitted}${palette.cyan('│')}`)
  }

  if (height >= 2) {
    lines.push(palette.cyan(`└${'─'.repeat(innerWidth)}┘`))
  }

  return lines.slice(0, height)
}

function renderKeyHintsBar(width: number, palette: AnsiPalette): string {
  const hints =
    width >= 114
      ? '←/→/hl/Tab stage · ↑/↓/jk move · ⏎ detail · x launch · o open · r refresh · R runner · a all · ? help · q quit'
      : width >= 88
        ? '←→/Tab stage · ↑↓ move · ⏎ detail · x run · o url · r sync · R runner · ? help · q quit'
        : '←→ tab · ↑↓ move · ⏎ info · x run · r sync · ? help · q quit'
  return palette.dim(truncateText(hints, width))
}

function renderInteractiveCockpit(
  state: CockpitState,
  width: number,
  height: number,
  palette: AnsiPalette,
  hyperlink: boolean,
): string {
  const safeWidth = Math.max(30, Math.floor(width))
  const safeHeight = Math.max(10, Math.floor(height))
  const lines: string[] = []

  // Top chrome: header (1) + rule (1) + tab strip (1) = 3 lines
  lines.push(renderHeaderBar(state, safeWidth, palette))
  lines.push(renderRule(safeWidth, palette))
  lines.push(renderTabStrip(state, safeWidth, palette))

  // Optional 1-line human-gate alert banner when gates exist and height allows
  const gateBanner =
    safeHeight >= 16 && !state.showHelp ? renderHumanGateBanner(state, safeWidth, palette) : null
  if (gateBanner) {
    lines.push(gateBanner)
  }

  // Bottom chrome: rule (1) + status (1) + key hints (1) = 3 lines (or 2 if height < 12)
  const showSeparateHints = safeHeight >= 12
  const footerHeight = showSeparateHints ? 3 : 2
  const bodyHeight = Math.max(3, safeHeight - lines.length - footerHeight)

  if (state.showHelp) {
    lines.push(...renderHelpOverlay(safeWidth, bodyHeight, palette))
  } else {
    const tabs = getCockpitTabs(state.snapshot)
    const activeTab = tabs[Math.max(0, Math.min(tabs.length - 1, state.selectedColumnIndex))]
    const tabTitle = activeTab ? activeTab.label : 'Tasks'

    if (state.showDetail && safeWidth >= 110) {
      // Wide terminal: side-by-side split (left = task list, right = detail panel)
      const leftWidth = Math.floor(safeWidth * 0.56)
      const rightWidth = safeWidth - leftWidth - 3
      const listInnerHeight = Math.max(1, bodyHeight - 1)
      const { lines: listLines, scrollLabel } = renderTaskListLines({
        state,
        width: leftWidth,
        height: listInnerHeight,
        palette,
      })
      const detailLines = renderDetailLines({
        state,
        width: rightWidth,
        height: listInnerHeight,
        palette,
        hyperlink,
      })
      const selectedTask = getSelectedTask(state)
      const leftHeader = renderRule(
        leftWidth,
        palette,
        scrollLabel ? `${tabTitle} · ${scrollLabel}` : tabTitle,
      )
      const rightHeader = renderRule(
        rightWidth,
        palette,
        selectedTask ? `Detail · ${selectedTask.key}` : 'Detail',
      )
      lines.push(`${leftHeader} ${palette.dim('┬')} ${rightHeader}`)
      for (let i = 0; i < listInnerHeight; i++) {
        const leftRow = listLines[i] ?? ' '.repeat(leftWidth)
        const rightRow = detailLines[i] ?? ' '.repeat(rightWidth)
        lines.push(`${leftRow} ${palette.dim('│')} ${rightRow}`)
      }
    } else if (state.showDetail) {
      // Medium / narrow terminal: stacked list + bottom detail drawer
      const listAreaHeight = Math.max(2, Math.floor((bodyHeight - 2) * 0.45))
      const detailAreaHeight = Math.max(2, bodyHeight - listAreaHeight - 2)
      const { lines: listLines, scrollLabel } = renderTaskListLines({
        state,
        width: safeWidth,
        height: listAreaHeight,
        palette,
      })
      lines.push(
        renderRule(safeWidth, palette, scrollLabel ? `${tabTitle} · ${scrollLabel}` : tabTitle),
      )
      lines.push(...listLines)
      const selectedTask = getSelectedTask(state)
      lines.push(
        renderRule(safeWidth, palette, selectedTask ? `Detail · ${selectedTask.key}` : 'Detail'),
      )
      lines.push(
        ...renderDetailLines({
          state,
          width: safeWidth,
          height: detailAreaHeight,
          palette,
          hyperlink,
        }),
      )
    } else {
      // Full-width scrollable task list
      const listInnerHeight = Math.max(1, bodyHeight - 1)
      const { lines: listLines, scrollLabel } = renderTaskListLines({
        state,
        width: safeWidth,
        height: listInnerHeight,
        palette,
      })
      lines.push(
        renderRule(safeWidth, palette, scrollLabel ? `${tabTitle} · ${scrollLabel}` : tabTitle),
      )
      lines.push(...listLines)
    }
  }

  // Footer
  lines.push(renderRule(safeWidth, palette))
  lines.push(truncateText(state.statusMessage, safeWidth))
  if (showSeparateHints) {
    lines.push(renderKeyHintsBar(safeWidth, palette))
  }

  return lines.slice(0, safeHeight).join('\n')
}

function renderSnapshotCockpit(
  state: CockpitState,
  width: number,
  palette: AnsiPalette,
  hyperlink: boolean,
): string {
  const safeWidth = Math.max(40, Math.floor(width))
  const lines: string[] = []
  const board = state.snapshot.board
  const formatLink = (url: string) => (hyperlink ? formatOsc8Hyperlink(url) : url)

  lines.push(renderHeaderBar(state, safeWidth, palette))
  lines.push(renderRule(safeWidth, palette))
  lines.push(renderTabStrip(state, safeWidth, palette))
  lines.push(renderRule(safeWidth, palette))

  // Human-gated attention list
  const humanGated = getHumanGatedTasks(state)
  if (humanGated.length > 0) {
    lines.push(palette.boldYellow(`Human-Gated Attention (${String(humanGated.length)}):`))
    for (const item of humanGated) {
      const assignee = item.task.assignee_handle ? `@${item.task.assignee_handle}` : 'Any human'
      lines.push(
        `  ! ${item.task.key} [${assignee}] ${truncateText(item.task.title, Math.max(12, safeWidth - 30))} -> ${formatLink(item.deepLink)}`,
      )
    }
    lines.push(renderRule(safeWidth, palette))
  }

  // Board stages and tasks
  for (let colIdx = 0; colIdx < board.stage_order.length; colIdx++) {
    const stage = board.stage_order[colIdx]!
    const tasks = getColumnTasks(state.snapshot, stage)
    const activeColMarker = colIdx === state.selectedColumnIndex ? '*' : ' '
    const stageHeader = `${activeColMarker} [${stage}] (${String(tasks.length)})`
    lines.push(colIdx === state.selectedColumnIndex ? palette.boldCyan(stageHeader) : stageHeader)
    for (let taskIdx = 0; taskIdx < tasks.length; taskIdx++) {
      const task = tasks[taskIdx]!
      const selected = colIdx === state.selectedColumnIndex && taskIdx === state.selectedTaskIndex
      lines.push(
        renderTaskRow({
          task,
          snapshot: state.snapshot,
          selected,
          showStageBadge: false,
          width: safeWidth,
          palette,
        }).trimEnd(),
      )
    }
  }

  // Task detail & checkpoint view
  const selectedTask = getSelectedTask(state)
  if (state.showDetail && selectedTask) {
    lines.push(renderRule(safeWidth, palette, `Detail · ${selectedTask.key}`))
    lines.push(palette.bold(`${selectedTask.key} — ${selectedTask.title}`))
    lines.push(`  Status: ${selectedTask.status} | Role: ${selectedTask.role ?? 'none'}`)
    const detailUrl = taskDeepLinkUrl(
      state.serverUrl,
      state.projectId,
      state.boardId,
      selectedTask.id,
    )
    lines.push(`  Link: ${formatLink(detailUrl)}`)
    lines.push(`  Checkpoint: ${selectedTask.checkpoint ?? '(none)'}`)
    if (selectedTask.description?.trim()) {
      lines.push(`  Description: ${truncateText(selectedTask.description, safeWidth - 15)}`)
    }
  }

  lines.push(renderRule(safeWidth, palette))
  lines.push(truncateText(state.statusMessage, safeWidth))
  lines.push(renderKeyHintsBar(safeWidth, palette))
  return `${lines.join('\n')}\n`
}

export function renderCockpit(state: CockpitState, options: CockpitRenderOptions = {}): string {
  const palette = createPalette(options.color ?? false)
  const hyperlink = options.hyperlink ?? false
  const width = options.width ?? 90

  if (options.interactive || options.height !== undefined) {
    return renderInteractiveCockpit(state, width, options.height ?? 28, palette, hyperlink)
  }

  return renderSnapshotCockpit(state, width, palette, hyperlink)
}

export interface LaunchTaskFromCockpitOptions {
  client: McpClient
  projectId: string
  boardId: string
  task: BoardTaskSummary
  agent: string
  repoRoot: string
  homeDir?: string
  inPlace?: boolean
  worktreeBootstrap?: string
  customTemplates?: Record<string, CustomAgentTemplate>
  supersonicBin?: string
  worktreeProvider?: WorktreeProvider
  spawner?: AgentSpawner
}

export async function launchTaskFromCockpit(
  options: LaunchTaskFromCockpitOptions,
): Promise<{ runId: string; worktreePath: string; autoWiredBridge: boolean }> {
  const runId = randomUUID()
  const claimed = await options.client.claimTask(
    options.projectId,
    options.boardId,
    options.task.id,
    runId,
  )

  const provider = options.worktreeProvider ?? new GitWorktreeManager()
  const wt = await provider.ensureWorktree({
    repoRoot: options.repoRoot,
    taskKey: options.task.key,
    ...(options.inPlace !== undefined ? { inPlace: options.inPlace } : {}),
    ...(options.worktreeBootstrap ? { bootstrapCommand: options.worktreeBootstrap } : {}),
  })

  const spec = buildAgentLaunchSpec({
    agent: options.agent,
    task: {
      projectId: options.projectId,
      boardId: options.boardId,
      taskId: options.task.id,
      taskKey: options.task.key,
      taskTitle: options.task.title,
      role: options.task.role ?? null,
      runId,
      worktreePath: wt.path,
      checkpoint: claimed.task?.checkpoint ?? options.task.checkpoint ?? null,
    },
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    workspaceDir: options.repoRoot,
    ...(options.supersonicBin ? { supersonicBin: options.supersonicBin } : {}),
    ...(options.customTemplates ? { customTemplates: options.customTemplates } : {}),
  })

  const spawner = options.spawner ?? defaultAgentSpawner
  await spawner(spec)

  return {
    runId,
    worktreePath: wt.path,
    autoWiredBridge: spec.autoWiredBridge,
  }
}
