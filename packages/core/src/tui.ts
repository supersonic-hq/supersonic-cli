import { randomUUID } from 'node:crypto'
import { buildAgentLaunchSpec } from './agent-clients'
import { DEFAULT_SERVER_URL, normalizeServerUrl, type CustomAgentTemplate } from './config'
import { taskWebUrl } from './web'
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

export interface CockpitUpdateNotice {
  kind: 'staged' | 'available'
  version: string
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
  updateNotice?: CockpitUpdateNotice | null
}

export type ColorDepth = 'none' | 'ansi16' | 'ansi256' | 'truecolor'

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

export function detectColorDepth(options: ColorSupportOptions = {}): ColorDepth {
  if (!shouldUseColor(options)) {
    return 'none'
  }
  const env = options.env ?? process.env
  const colorterm = (env['COLORTERM'] ?? '').toLowerCase()
  if (colorterm.includes('truecolor') || colorterm.includes('24bit')) {
    return 'truecolor'
  }
  const termProgram = (env['TERM_PROGRAM'] ?? '').toLowerCase()
  if (
    env['WT_SESSION'] ||
    env['KITTY_WINDOW_ID'] ||
    env['GHOSTTY_RESOURCES_DIR'] ||
    termProgram === 'iterm.app' ||
    termProgram === 'wezterm' ||
    termProgram === 'ghostty' ||
    termProgram === 'vscode' ||
    termProgram === 'hyper' ||
    termProgram === 'warp' ||
    termProgram === 'kitty'
  ) {
    return 'truecolor'
  }
  const term = (env['TERM'] ?? '').toLowerCase()
  if (term.includes('direct') || term.includes('truecolor') || term.includes('24bit')) {
    return 'truecolor'
  }
  if (term.includes('256color') || termProgram === 'apple_terminal') {
    return 'ansi256'
  }
  return 'ansi16'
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
  if (!last.endsWith('…')) {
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
  return taskWebUrl(serverUrl || DEFAULT_SERVER_URL, projectId, taskId)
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
  updateNotice?: CockpitUpdateNotice | null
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
    ...(params.updateNotice !== undefined ? { updateNotice: params.updateNotice } : {}),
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
  color?: boolean | ColorDepth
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
  depth: ColorDepth
  bold: (s: string) => string
  dim: (s: string) => string
  underline: (s: string) => string
  /** Brand Signal Orange (#f56a3b) — primary origami jet facet, active accents */
  orange: (s: string) => string
  boldOrange: (s: string) => string
  /** Brand Signal Orange highlight (#ff9d70) — lit jet facet */
  orangeHi: (s: string) => string
  /** Brand Signal Orange deep (#c94922) — shaded jet crease */
  orangeLo: (s: string) => string
  /** Brand Teal (#2dd4bf / #5eead4) — live SEP-3415 stream, working/leased, healthy */
  teal: (s: string) => string
  boldTeal: (s: string) => string
  tealHi: (s: string) => string
  /** Warm Paper Ink (#f3efe6) — SUPERSONIC wordmark & primary task titles */
  paper: (s: string) => string
  boldPaper: (s: string) => string
  /** Origami jet neutral wing facets (#c0c3c3 / #76808b) */
  jetMid: (s: string) => string
  jetDeep: (s: string) => string
  /** Muted Slate Ink (#9ba8b8) — metadata, inactive tabs, keycap descriptions */
  slate: (s: string) => string
  /** Subtle hairline border ink (#3a4859) — crisp framing without visual clutter */
  border: (s: string) => string
  /** Attention Amber (#f4c77b) — human-gated callouts & badges */
  amber: (s: string) => string
  boldAmber: (s: string) => string
  /** Blocked / Error Coral (#f87171) — revoked / failed / error indicators */
  coral: (s: string) => string
  boldCoral: (s: string) => string
  /** Subtle surface tinting (active selection row #1b2a3d, human-gated amber #352815) */
  paintRowSurface: (line: string, width: number) => string
  paintAmberSurface: (line: string, width: number) => string
}

function resolveColorDepth(color: boolean | ColorDepth | undefined): ColorDepth {
  if (color === undefined || color === false || color === 'none') {
    return 'none'
  }
  if (color === true) {
    return 'truecolor'
  }
  return color
}

function paintSurface(line: string, bgSgr: string, width: number): string {
  const padded = padRightVisible(line, width)
  if (!bgSgr) {
    return padded
  }
  const preserved = padded.replaceAll('\u001b[0m', `\u001b[0m${bgSgr}`)
  return `${bgSgr}${preserved}\u001b[0m`
}

function createPalette(depth: ColorDepth): AnsiPalette {
  const enabled = depth !== 'none'
  const wrap = (code: string) => (text: string) =>
    enabled && text.length > 0 ? `\u001b[${code}m${text}\u001b[0m` : text

  const fg = (rgb: string, ansi256: string, ansi16: string, prefix = '') => {
    const pre = prefix ? `${prefix};` : ''
    if (depth === 'truecolor') {
      return wrap(`${pre}38;2;${rgb}`)
    }
    if (depth === 'ansi256') {
      return wrap(`${pre}38;5;${ansi256}`)
    }
    return wrap(`${pre}${ansi16}`)
  }

  const rowBgSgr =
    depth === 'truecolor' ? '\u001b[48;2;27;42;61m' : depth === 'ansi256' ? '\u001b[48;5;236m' : ''

  const amberBgSgr =
    depth === 'truecolor' ? '\u001b[48;2;53;40;21m' : depth === 'ansi256' ? '\u001b[48;5;236m' : ''

  return {
    enabled,
    depth,
    bold: wrap('1'),
    dim: wrap('2'),
    underline: wrap('4'),
    orange: fg('245;106;59', '209', '91'),
    boldOrange: fg('245;106;59', '209', '91', '1'),
    orangeHi: fg('255;157;112', '216', '91'),
    orangeLo: fg('201;73;34', '166', '31'),
    teal: fg('45;212;191', '43', '36'),
    boldTeal: fg('94;234;212', '80', '96', '1'),
    tealHi: fg('94;234;212', '80', '96'),
    paper: fg('243;239;230', '255', '97'),
    boldPaper: fg('243;239;230', '255', '97', '1'),
    jetMid: fg('192;195;195', '250', '37'),
    jetDeep: fg('118;128;139', '244', '90'),
    slate: fg('155;168;184', '247', '90'),
    border: fg('58;72;89', '239', '90'),
    amber: fg('244;199;123', '222', '33'),
    boldAmber: fg('244;199;123', '222', '93', '1'),
    coral: fg('248;113;113', '210', '31'),
    boldCoral: fg('248;113;113', '210', '91', '1'),
    paintRowSurface: (line, width) => paintSurface(line, rowBgSgr, width),
    paintAmberSurface: (line, width) => paintSurface(line, amberBgSgr, width),
  }
}

function truncateTitle(input: string, maxWidth: number): string {
  const clean = sanitizeSingleLine(input)
  if (maxWidth <= 0) {
    return ''
  }
  if (visibleLength(clean) <= maxWidth) {
    return clean
  }
  if (maxWidth <= 6) {
    return truncateText(clean, maxWidth)
  }

  const budget = maxWidth - 1
  const hardCut = truncateText(clean, maxWidth)
  const hardBody = hardCut.endsWith('…') ? hardCut.slice(0, -1) : hardCut
  const lastSpace = hardBody.lastIndexOf(' ')
  if (lastSpace >= Math.floor(budget * 0.6)) {
    const snapped = hardBody.slice(0, lastSpace).replace(/[\s,.:;\-—]+$/, '')
    if (snapped.length > 0 && visibleLength(snapped) + 1 <= maxWidth) {
      return `${snapped}…`
    }
  }
  return hardCut
}

function renderRule(width: number, palette: AnsiPalette, title?: string, meta?: string): string {
  if (!title) {
    return palette.border('─'.repeat(Math.max(1, width)))
  }
  const hasMeta = Boolean(meta && meta.length > 0)
  const metaSuffix = hasMeta ? ` · ${meta}` : ''
  const maxTitleBlock = Math.max(1, width - 5)
  const combinedPlain = `${title}${metaSuffix}`

  let labelStyled: string
  let labelWidth: number
  if (visibleLength(combinedPlain) <= maxTitleBlock) {
    labelStyled = hasMeta
      ? `${palette.boldPaper(title)}${palette.slate(` · ${meta}`)}`
      : palette.boldPaper(title)
    labelWidth = visibleLength(combinedPlain)
  } else {
    const clipped = truncateText(combinedPlain, maxTitleBlock)
    labelStyled = palette.boldPaper(clipped)
    labelWidth = visibleLength(clipped)
  }

  const remaining = Math.max(0, width - labelWidth - 4)
  return `${palette.border('──')} ${labelStyled} ${palette.border('─'.repeat(remaining))}`
}

function renderConnectionBadge(
  mode: CockpitState['connectionMode'],
  compact: boolean,
  palette: AnsiPalette,
): string {
  if (!palette.enabled) {
    switch (mode) {
      case 'stream':
        return compact ? '* stream' : '● stream'
      case 'poll':
        return compact ? '* poll' : '● poll'
      case 'revoked':
        return 'x revoked'
      default:
        return 'o sync'
    }
  }
  switch (mode) {
    case 'stream':
      return compact ? palette.teal('●') : palette.teal('● stream')
    case 'poll':
      return compact ? palette.amber('●') : palette.amber('● poll')
    case 'revoked':
      return compact ? palette.boldCoral('✖') : palette.boldCoral('✖ revoked')
    default:
      return compact ? palette.slate('○') : palette.slate('○ sync')
  }
}

export type PixelColorToken = 'H' | 'O' | 'D' | 'W' | 'M' | 'S'

interface PixelColorSpec {
  readonly rgb: string
  readonly ansi256: string
  readonly ansi16Fg: string
  readonly ansi16Bg: string
}

/**
 * Official dark-mode Supersonic origami jet facet palette (`apps/web/src/theme.css`
 * & `apps/web/src/components/brand-mark.tsx`):
 * - H: brand-jet-accent-light (#ff9d70) — lit upper fuselage ridge
 * - O: primary (#f56a3b) — Signal Orange fuselage & upper exhaust trail
 * - D: brand-jet-accent-dark (#c94922) — shaded fuselage underside crease
 * - W: brand-jet-light / foreground (#f3efe6) — Warm Paper lit wing facets & lower trail
 * - M: brand-jet-mid (#c0c3c3) — Silver-Slate folded wing mid-tone
 * - S: brand-jet-deep (#76808b) — Deep Slate wing inner shadow
 */
const PIXEL_COLOR_SPECS: Record<PixelColorToken, PixelColorSpec> = {
  H: { rgb: '255;157;112', ansi256: '216', ansi16Fg: '33', ansi16Bg: '43' },
  O: { rgb: '245;106;59', ansi256: '209', ansi16Fg: '91', ansi16Bg: '101' },
  D: { rgb: '201;73;34', ansi256: '166', ansi16Fg: '31', ansi16Bg: '41' },
  W: { rgb: '243;239;230', ansi256: '255', ansi16Fg: '97', ansi16Bg: '107' },
  M: { rgb: '192;195;195', ansi256: '250', ansi16Fg: '37', ansi16Bg: '47' },
  S: { rgb: '118;128;139', ansi256: '244', ansi16Fg: '90', ansi16Bg: '100' },
}

/** Full 15x8 pixel-art Supersonic origami jet (4 terminal rows x 15 cols). */
export const SUPERSONIC_JET_GRID_FULL: readonly string[] = [
  '.....WWWW...HHO',
  '....O.MMWWHHHO.',
  '....OMMMHHHHO..',
  '.....MMHHHOOD..',
  '..OO.HHODDMW...',
  '.OO..SMDD.SMW..',
  'O..WW..SW..MW..',
  '..W........M...',
]

/** Compact 13x6 pixel-art Supersonic origami jet (3 terminal rows x 13 cols). */
export const SUPERSONIC_JET_GRID_COMPACT: readonly string[] = [
  '....WWW...HHO',
  '...OMMWWHHHO.',
  '..OO.MHHHOOD.',
  '.OO..SMDD.MW.',
  'O..WW..S.SMW.',
  '..W.......M..',
]

/** Narrow 10x4 pixel-art Supersonic origami jet (2 terminal rows x 10 cols). */
export const SUPERSONIC_JET_GRID_NARROW: readonly string[] = [
  '...WWW..HO',
  '..OMMHHHO.',
  '.OO.HODMW.',
  'O.WW...M..',
]

/** Micro 6x2 pixel-art Supersonic origami jet (1 terminal row x 6 cols). */
export const SUPERSONIC_JET_GRID_MICRO: readonly string[] = ['..W.HO', 'OWODW.']

function parsePixelToken(ch: string | undefined): PixelColorToken | null {
  if (!ch || ch === '.' || ch === ' ') {
    return null
  }
  if (ch === 'H' || ch === 'O' || ch === 'D' || ch === 'W' || ch === 'M' || ch === 'S') {
    return ch
  }
  return null
}

function pixelFgSgr(token: PixelColorToken, depth: Exclude<ColorDepth, 'none'>): string {
  const spec = PIXEL_COLOR_SPECS[token]
  if (depth === 'truecolor') {
    return `38;2;${spec.rgb}`
  }
  if (depth === 'ansi256') {
    return `38;5;${spec.ansi256}`
  }
  return spec.ansi16Fg
}

function pixelBgSgr(token: PixelColorToken, depth: Exclude<ColorDepth, 'none'>): string {
  const spec = PIXEL_COLOR_SPECS[token]
  if (depth === 'truecolor') {
    return `48;2;${spec.rgb}`
  }
  if (depth === 'ansi256') {
    return `48;5;${spec.ansi256}`
  }
  return spec.ansi16Bg
}

/**
 * Renders a 2D pixel grid into Unicode half-block (`▀`, `▄`, `█`, space) terminal
 * rows packing 2 vertical pixels per terminal row. Empty pixels stay transparent
 * (`\u001b[49m` / default background) so the mark floats cleanly on any terminal theme.
 */
export function renderHalfBlockPixelArt(grid: readonly string[], depth: ColorDepth): string[] {
  if (grid.length === 0) {
    return []
  }
  const cols = grid.reduce((max, row) => Math.max(max, row.length), 0)
  const rows: string[] = []

  for (let r = 0; r < grid.length; r += 2) {
    const topRow = grid[r] ?? ''
    const botRow = grid[r + 1] ?? ''
    let line = ''
    let curFg: PixelColorToken | null = null
    let curBg: PixelColorToken | null = null

    for (let c = 0; c < cols; c++) {
      const top = parsePixelToken(topRow[c])
      const bot = parsePixelToken(botRow[c])

      if (top === null && bot === null) {
        if (depth !== 'none' && (curFg !== null || curBg !== null)) {
          line += '\u001b[0m'
          curFg = null
          curBg = null
        }
        line += ' '
        continue
      }

      let glyph: string
      let nextFg: PixelColorToken
      let nextBg: PixelColorToken | null

      if (top !== null && bot === null) {
        glyph = '▀'
        nextFg = top
        nextBg = null
      } else if (top === null && bot !== null) {
        glyph = '▄'
        nextFg = bot
        nextBg = null
      } else if (top === bot) {
        glyph = '█'
        nextFg = top!
        nextBg = null
      } else {
        glyph = '▀'
        nextFg = top!
        nextBg = bot!
      }

      if (depth !== 'none') {
        const params: string[] = []
        if (nextBg === null && curBg !== null) {
          params.push('49')
          curBg = null
        }
        if (nextFg !== curFg) {
          params.push(pixelFgSgr(nextFg, depth))
          curFg = nextFg
        }
        if (nextBg !== null && nextBg !== curBg) {
          params.push(pixelBgSgr(nextBg, depth))
          curBg = nextBg
        }
        if (params.length > 0) {
          line += `\u001b[${params.join(';')}m`
        }
      }

      line += glyph
    }

    if (depth !== 'none' && (curFg !== null || curBg !== null)) {
      line += '\u001b[0m'
    }
    rows.push(line)
  }

  return rows
}

type MastheadLayout = 'full' | 'compact3' | 'narrow2' | 'micro1'

function selectMastheadLayout(
  width: number,
  height: number | undefined,
  color: boolean,
): MastheadLayout {
  if (!color) {
    return width >= 80 && (height === undefined || height >= 16) ? 'full' : 'micro1'
  }
  if (width >= 80) {
    if (height === undefined || height >= 18) {
      return 'full'
    }
    if (height >= 16) {
      return 'compact3'
    }
    return 'micro1'
  }
  if (width >= 52 && (height === undefined || height >= 18)) {
    return 'narrow2'
  }
  return 'micro1'
}

function joinBalancedMastheadRow(left: string, right: string, width: number): string {
  const lw = visibleLength(left)
  const rw = visibleLength(right)
  if (lw + 2 + rw <= width) {
    return `${left}${' '.repeat(width - lw - rw)}${right}`
  }
  if (lw + 1 + rw <= width) {
    return `${left} ${right}`
  }
  if (lw <= width) {
    return left
  }
  return truncateText(left, width)
}

function formatUpdateBadge(
  notice: CockpitUpdateNotice,
  variant: 'full' | 'compact' | 'micro',
  palette: AnsiPalette,
): string {
  const versionLabel = `v${notice.version}`
  if (!palette.enabled) {
    if (variant === 'full') {
      return notice.kind === 'staged'
        ? `↑ ${versionLabel} ready · restart`
        : `↑ ${versionLabel} · supersonic update`
    }
    if (variant === 'compact') {
      return notice.kind === 'staged' ? `↑ ${versionLabel} ready` : `↑ ${versionLabel} update`
    }
    return `↑ ${versionLabel}`
  }

  if (variant === 'full') {
    return notice.kind === 'staged'
      ? `${palette.teal('↑')} ${palette.tealHi(versionLabel)} ${palette.slate('ready · restart')}`
      : `${palette.teal('↑')} ${palette.paper(versionLabel)} ${palette.slate('· supersonic update')}`
  }
  if (variant === 'compact') {
    return notice.kind === 'staged'
      ? `${palette.teal('↑')} ${palette.tealHi(versionLabel)} ${palette.slate('ready')}`
      : `${palette.teal('↑')} ${palette.paper(versionLabel)} ${palette.slate('update')}`
  }
  return `${palette.teal('↑')} ${palette.paper(versionLabel)}`
}

function selectUpdateBadgeForBudget(
  notice: CockpitUpdateNotice,
  maxWidth: number,
  palette: AnsiPalette,
): string | null {
  for (const variant of ['full', 'compact', 'micro'] as const) {
    const candidate = formatUpdateBadge(notice, variant, palette)
    if (visibleLength(candidate) <= maxWidth) {
      return candidate
    }
  }
  return null
}

function renderBrandMasthead(
  state: CockpitState,
  width: number,
  palette: AnsiPalette,
  layout: MastheadLayout,
): { lines: string[]; renderedUpdateBadge: boolean } {
  const board = state.snapshot.board
  const humanGatedCount = getHumanGatedTasks(state).length
  const taskCount = state.snapshot.tasks.length
  const updateNotice = state.updateNotice ?? null

  if (layout === 'micro1') {
    // Ultra-narrow (< 52 cols), short split, or NO_COLOR narrow: 1-row pixel jet (or ASCII) + SUPERSONIC · ENG + status
    const jet = palette.enabled
      ? (renderHalfBlockPixelArt(SUPERSONIC_JET_GRID_MICRO, palette.depth)[0] ?? '')
      : '//>>'
    const connFull = renderConnectionBadge(state.connectionMode, false, palette)
    const connDot = renderConnectionBadge(state.connectionMode, true, palette)
    const runnerBadge = state.runnerEnabled ? palette.boldTeal('R:ON') : palette.slate('R:OFF')
    const gateBadge =
      humanGatedCount > 0
        ? palette.boldAmber(
            palette.enabled ? `▲${String(humanGatedCount)}` : `!${String(humanGatedCount)}`,
          )
        : ''

    const fullRightParts = [connFull, runnerBadge, ...(gateBadge ? [gateBadge] : [])]
    const compactRightParts = [connDot, runnerBadge, ...(gateBadge ? [gateBadge] : [])]
    const minimalRightParts = [connDot, ...(gateBadge ? [gateBadge] : [])]

    const fullLeft = `${jet} ${palette.boldPaper('SUPERSONIC')} ${palette.slate('·')} ${palette.boldOrange(board.key)}`
    const compactLeft = `${jet} ${palette.boldPaper('SUPERSONIC')} ${palette.boldOrange(board.key)}`
    const tinyLeft = `${jet} ${palette.boldOrange(board.key)}`

    const attempts: Array<{ left: string; right: string }> = [
      { left: fullLeft, right: fullRightParts.join('  ') },
      { left: fullLeft, right: compactRightParts.join(' ') },
      { left: compactLeft, right: compactRightParts.join(' ') },
      { left: compactLeft, right: minimalRightParts.join(' ') },
      { left: tinyLeft, right: minimalRightParts.join(' ') },
    ]

    for (const attempt of attempts) {
      const lw = visibleLength(attempt.left)
      const rw = visibleLength(attempt.right)
      if (lw + 1 + rw <= width) {
        return {
          lines: [`${attempt.left}${' '.repeat(width - lw - rw)}${attempt.right}`],
          renderedUpdateBadge: false,
        }
      }
    }

    const textBudget = Math.max(0, width - visibleLength(jet) - 1)
    if (textBudget === 0) {
      return {
        lines: [visibleLength(jet) <= width ? jet : truncateText(jet, width)],
        renderedUpdateBadge: false,
      }
    }
    return {
      lines: [
        `${jet} ${truncateText(`${palette.boldPaper('SUPERSONIC')} · ${board.key}`, textBudget)}`,
      ],
      renderedUpdateBadge: false,
    }
  }

  if (layout === 'narrow2') {
    // Narrow standard (52..79 cols, >= 18 rows): 2-row half-block pixel jet (10x4) + crisp 2-row metadata block
    const jetRows = renderHalfBlockPixelArt(SUPERSONIC_JET_GRID_NARROW, palette.depth)
    const jet0 = jetRows[0] ?? ''
    const jet1 = jetRows[1] ?? ''

    const connFull = renderConnectionBadge(state.connectionMode, false, palette)
    const connDot = renderConnectionBadge(state.connectionMode, true, palette)
    const runnerBadge = state.runnerEnabled ? palette.boldTeal('R:ON') : palette.slate('R:OFF')
    const gateBadge = humanGatedCount > 0 ? palette.boldAmber(`▲${String(humanGatedCount)}`) : ''

    const leftRow0 = `${jet0}  ${palette.boldPaper('SUPERSONIC')} ${palette.slate('·')} ${palette.boldOrange(board.key)}`
    const rightRow0 =
      visibleLength(leftRow0) + 2 + visibleLength(connFull) <= width ? connFull : connDot

    const subtitleFull = `Cockpit · ${String(taskCount)} ${taskCount === 1 ? 'task' : 'tasks'}`
    const rightRow1Full = [runnerBadge, ...(gateBadge ? [gateBadge] : [])].join('  ')
    const rightRow1Compact = [runnerBadge, ...(gateBadge ? [gateBadge] : [])].join(' ')

    const leftRow1Full = `${jet1}  ${palette.slate(subtitleFull)}`
    const leftRow1Compact = `${jet1}  ${palette.slate('Cockpit')}`

    let row1: string
    if (visibleLength(leftRow1Full) + 2 + visibleLength(rightRow1Full) <= width) {
      row1 = joinBalancedMastheadRow(leftRow1Full, rightRow1Full, width)
    } else if (visibleLength(leftRow1Full) + 1 + visibleLength(rightRow1Compact) <= width) {
      row1 = joinBalancedMastheadRow(leftRow1Full, rightRow1Compact, width)
    } else {
      row1 = joinBalancedMastheadRow(leftRow1Compact, rightRow1Compact, width)
    }

    return {
      lines: [joinBalancedMastheadRow(leftRow0, rightRow0, width), row1],
      renderedUpdateBadge: false,
    }
  }

  // Wide & Medium (>= 80 cols):
  // - NO_COLOR / non-TTY: clean 2-row plain ASCII origami jet with zero ANSI SGR escapes
  // - Color terminals: 4-row (15x8) or compact 3-row (13x6) Unicode half-block pixel-art origami jet
  const wordmark =
    width >= 88 ? palette.boldPaper('S U P E R S O N I C') : palette.boldPaper('SUPERSONIC')
  const subtitlePlain =
    width >= 90 ? `Cockpit · ${String(taskCount)} ${taskCount === 1 ? 'task' : 'tasks'}` : 'Cockpit'

  const keyBadge = palette.boldOrange(board.key)
  const sepDot = palette.slate(' · ')

  const connBadge = renderConnectionBadge(state.connectionMode, false, palette)
  const runnerBadge = state.runnerEnabled
    ? palette.boldTeal('Runner:ON')
    : palette.slate('Runner:OFF')
  const gateBadge =
    humanGatedCount > 0
      ? palette.boldAmber(
          palette.enabled
            ? `▲ ${String(humanGatedCount)} ${humanGatedCount === 1 ? 'gate' : 'gates'}`
            : `! ${String(humanGatedCount)} ${humanGatedCount === 1 ? 'gate' : 'gates'}`,
        )
      : ''

  const rightStatusRow = [connBadge, runnerBadge, ...(gateBadge ? [gateBadge] : [])].join('  ')

  const buildRightTitleRow = (leftRow: string): string => {
    const maxBoardNameWidth = Math.max(
      6,
      width - visibleLength(leftRow) - visibleLength(keyBadge) - 5,
    )
    const boardNameStyled = palette.boldPaper(truncateText(board.name, maxBoardNameWidth))
    return `${boardNameStyled}${sepDot}${keyBadge}`
  }

  if (!palette.enabled) {
    const asciiRow0 = '  \\__//>'
    const asciiRow1 = '//===\\/ '
    const left0 = `${asciiRow0}  ${wordmark}`
    const left1 = `${asciiRow1}  ${subtitlePlain}`
    return {
      lines: [
        joinBalancedMastheadRow(left0, buildRightTitleRow(left0), width),
        joinBalancedMastheadRow(left1, rightStatusRow, width),
      ],
      renderedUpdateBadge: false,
    }
  }

  const grid = layout === 'compact3' ? SUPERSONIC_JET_GRID_COMPACT : SUPERSONIC_JET_GRID_FULL
  const jetRows = renderHalfBlockPixelArt(grid, palette.depth)

  if (layout === 'compact3') {
    const left0 = `${jetRows[0] ?? ''}  ${wordmark}`
    const left1 = `${jetRows[1] ?? ''}  ${palette.slate(subtitlePlain)}`
    const jet2 = jetRows[2] ?? ''
    let row2 = jet2
    let renderedUpdateBadge = false
    if (updateNotice) {
      const budget = width - visibleLength(jet2) - 2
      const badge = selectUpdateBadgeForBudget(updateNotice, budget, palette)
      if (badge) {
        row2 = joinBalancedMastheadRow(jet2, badge, width)
        renderedUpdateBadge = true
      }
    }
    return {
      lines: [
        joinBalancedMastheadRow(left0, buildRightTitleRow(left0), width),
        joinBalancedMastheadRow(left1, rightStatusRow, width),
        row2,
      ],
      renderedUpdateBadge,
    }
  }

  // Full 4-row masthead: 15x8 pixel-art origami jet on the left with vertically centered wordmark & status on rows 1..2
  const left1 = `${jetRows[1] ?? ''}  ${wordmark}`
  const left2 = `${jetRows[2] ?? ''}  ${palette.slate(subtitlePlain)}`
  const jet3 = jetRows[3] ?? ''
  let row3 = jet3
  let renderedUpdateBadge = false
  if (updateNotice) {
    const budget = width - visibleLength(jet3) - 2
    const badge = selectUpdateBadgeForBudget(updateNotice, budget, palette)
    if (badge) {
      row3 = joinBalancedMastheadRow(jet3, badge, width)
      renderedUpdateBadge = true
    }
  }
  return {
    lines: [
      jetRows[0] ?? '',
      joinBalancedMastheadRow(left1, buildRightTitleRow(left1), width),
      joinBalancedMastheadRow(left2, rightStatusRow, width),
      row3,
    ],
    renderedUpdateBadge,
  }
}

function renderTabStrip(state: CockpitState, width: number, palette: AnsiPalette): string {
  const tabs = getCockpitTabs(state.snapshot)
  const activeIdx = Math.max(0, Math.min(tabs.length - 1, state.selectedColumnIndex))

  const formattedTabs = tabs.map((tab, idx) => {
    const isActive = idx === activeIdx
    if (!palette.enabled) {
      const plain = isActive
        ? `[${tab.label} (${String(tab.count)})]`
        : `${tab.label} (${String(tab.count)})`
      return { plain, styled: plain, width: visibleLength(plain), isActive }
    }
    if (isActive) {
      const plain = `▸ ${tab.label} ${String(tab.count)}`
      const styled = `${palette.boldOrange('▸')} ${palette.underline(palette.boldPaper(tab.label))} ${palette.boldOrange(String(tab.count))}`
      return { plain, styled, width: visibleLength(plain), isActive }
    }
    const plain = `${tab.label} ${String(tab.count)}`
    const styled = `${palette.slate(tab.label)} ${palette.border(String(tab.count))}`
    return { plain, styled, width: visibleLength(plain), isActive }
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
    const leftMark = start > 0 && width > initialInd ? palette.slate('‹ ') : ''
    const rightMark =
      end < formattedTabs.length - 1 && width > initialInd ? palette.slate(' ›') : ''
    const usedInd = (leftMark ? indicatorWidth : 0) + (rightMark ? indicatorWidth : 0)
    const tabBudget = Math.max(1, width - usedInd)
    const clippedActive = palette.enabled
      ? palette.boldOrange(truncateText(activeTab.plain, tabBudget))
      : truncateText(activeTab.plain, tabBudget)
    return `${leftMark}${clippedActive}${rightMark}`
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
  const leftMark = start > 0 ? palette.slate('‹ ') : ''
  const rightMark = end < formattedTabs.length - 1 ? palette.slate(' ›') : ''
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
  const more = humanGated.length > 1 ? ` (+${String(humanGated.length - 1)})` : ''
  const compact = width < 68

  const actionPlain = compact ? '[o]' : '[o] open'
  const actionStyled = compact
    ? `${palette.amber('[')}${palette.boldPaper('o')}${palette.amber(']')}`
    : `${palette.amber('[')}${palette.boldPaper('o')}${palette.amber('] open')}`
  const actionWidth = visibleLength(actionPlain)

  const leadPlain = palette.enabled
    ? compact
      ? ` ▲ ${first.task.key} ${assignee} `
      : ` ▲ HUMAN GATE · ${first.task.key} ${assignee} · `
    : compact
      ? `! ${first.task.key} [${assignee}] `
      : `! Human gate: ${first.task.key} [${assignee}] `

  const leadStyled = palette.enabled
    ? compact
      ? ` ${palette.boldAmber('▲')} ${palette.boldPaper(first.task.key)} ${palette.amber(assignee)} `
      : ` ${palette.boldAmber('▲ HUMAN GATE')} ${palette.amber('·')} ${palette.boldPaper(first.task.key)} ${palette.amber(assignee)} ${palette.amber('·')} `
    : leadPlain

  const leadWidth = visibleLength(leadPlain)
  const rightPad = palette.enabled ? 1 : 0
  const titleBudget = Math.max(0, width - leadWidth - actionWidth - rightPad - 2)

  if (titleBudget <= 4) {
    const fallback = `${leadPlain}${first.task.title}${more}`
    return palette.paintAmberSurface(palette.amber(truncateText(fallback, width)), width)
  }

  const titleClipped = truncateTitle(`${first.task.title}${more}`, titleBudget)
  const leftContent = `${leadStyled}${palette.amber(titleClipped)}`
  const leftWidth = visibleLength(leftContent)
  const gap = Math.max(1, width - leftWidth - actionWidth - rightPad)
  const fullLine = `${leftContent}${' '.repeat(gap)}${actionStyled}${' '.repeat(rightPad)}`
  return palette.paintAmberSurface(fullLine, width)
}

function renderTaskRow(params: {
  task: BoardTaskSummary
  snapshot: BoardSnapshot
  selected: boolean
  showStageBadge: boolean
  keyColWidth: number
  width: number
  palette: AnsiPalette
}): string {
  const { task, snapshot, selected, showStageBadge, keyColWidth, width, palette } = params
  const humanGated = isHumanGatedTask(task, snapshot)
  const stageKind = snapshot.board.statuses[task.status]?.kind ?? ''
  const compact = width < 56

  const markerPlain = selected ? (palette.enabled ? '▸ ' : '> ') : '  '
  const markerStyled = selected && palette.enabled ? palette.boldOrange('▸ ') : markerPlain
  const keyPadded = padRightVisible(task.key, keyColWidth)

  const keyStyled = !palette.enabled
    ? keyPadded
    : selected
      ? palette.boldOrange(keyPadded)
      : humanGated
        ? palette.amber(keyPadded)
        : task.leased
          ? palette.tealHi(keyPadded)
          : palette.slate(keyPadded)

  // Optional left stage tag only in "All" view (kept compact & fixed-width for tabular alignment)
  let stagePartStyled = ''
  let stagePartWidth = 0
  if (showStageBadge && width >= 54) {
    const stageMax = compact ? 9 : 12
    const stageText = padRightVisible(truncateText(task.status, stageMax), stageMax)
    const stageColored = !palette.enabled
      ? `[${truncateText(task.status, stageMax)}]`
      : stageKind === 'working'
        ? palette.teal(stageText)
        : stageKind === 'claimable'
          ? palette.paper(stageText)
          : stageKind === 'human'
            ? palette.amber(stageText)
            : palette.slate(stageText)
    stagePartStyled = ` ${stageColored}`
    stagePartWidth = visibleLength(stagePartStyled)
  }

  // Right-aligned quiet metadata pills (status + owner/role)
  const rightMeta: Array<{ plain: string; styled: string }> = []
  if (humanGated) {
    const label = palette.enabled ? (compact ? '▲' : '▲ human') : compact ? '[!]' : '[HUMAN]'
    rightMeta.push({ plain: label, styled: palette.boldAmber(label) })
  } else if (task.leased) {
    const label = palette.enabled ? (compact ? '●' : '● leased') : compact ? '[L]' : '[leased]'
    rightMeta.push({ plain: label, styled: palette.teal(label) })
  }

  if (task.assignee_handle) {
    const label = `@${truncateText(task.assignee_handle, compact ? 9 : 14)}`
    rightMeta.push({ plain: label, styled: palette.amber(label) })
  } else if (task.role) {
    const label = palette.enabled
      ? truncateText(task.role, compact ? 8 : 11)
      : `[${truncateText(task.role, compact ? 8 : 11)}]`
    rightMeta.push({ plain: label, styled: palette.slate(label) })
  }

  const leftPrefix = `${markerStyled}${keyStyled}${stagePartStyled}  `
  const leftPrefixWidth = visibleLength(markerPlain) + keyColWidth + stagePartWidth + 2
  const rightPad = palette.enabled ? 1 : 0

  // Keep as many right-aligned metadata pills as fit while preserving at least 16 chars for title
  const keptRight: Array<{ plain: string; styled: string }> = []
  let rightWidth = 0
  for (const pill of rightMeta) {
    const sepW = keptRight.length > 0 ? 2 : 0
    const nextW = rightWidth + sepW + visibleLength(pill.plain)
    if (leftPrefixWidth + 16 + 2 + nextW + rightPad <= width) {
      keptRight.push(pill)
      rightWidth = nextW
    }
  }

  const reservedRight = keptRight.length > 0 ? rightWidth + 2 + rightPad : rightPad
  const titleBudget = Math.max(0, width - leftPrefixWidth - reservedRight)
  const titlePlain = titleBudget > 0 ? truncateTitle(task.title, titleBudget) : ''
  const titleStyled =
    titlePlain.length === 0
      ? ''
      : !palette.enabled
        ? titlePlain
        : selected
          ? palette.boldPaper(titlePlain)
          : palette.paper(titlePlain)

  let line: string
  if (keptRight.length > 0) {
    const leftCombined = `${leftPrefix}${titleStyled}`
    const leftW = visibleLength(leftCombined)
    const rightCombined = keptRight.map((p) => p.styled).join('  ')
    const gap = Math.max(1, width - leftW - rightWidth - rightPad)
    line = `${leftCombined}${' '.repeat(gap)}${rightCombined}${' '.repeat(rightPad)}`
  } else {
    line = `${leftPrefix}${titleStyled}`
  }

  if (selected && palette.enabled) {
    return palette.paintRowSurface(line, width)
  }
  return padRightVisible(line, width)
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
    const lines = wrapped.map((line) => padRightVisible(`  ${palette.slate(line)}`, width))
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
  const keyColWidth = visibleSlice.reduce((max, task) => Math.max(max, visibleLength(task.key)), 6)

  const lines = visibleSlice.map((task, offset) =>
    renderTaskRow({
      task,
      snapshot: state.snapshot,
      selected: scrollOffset + offset === selectedIdx,
      showStageBadge,
      keyColWidth,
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
      padRightVisible(
        palette.slate(truncateText('Select a task to inspect details.', width)),
        width,
      ),
    )
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    return lines
  }

  // 1. Title (up to 2 wrapped lines; key highlighted in Signal Orange on line 1)
  const titleLines = wrapText(`${task.key} — ${task.title}`, width, Math.min(2, height))
  for (let idx = 0; idx < titleLines.length; idx++) {
    const tLine = titleLines[idx]!
    if (idx === 0 && palette.enabled && tLine.startsWith(`${task.key} — `)) {
      const rest = tLine.slice(task.key.length + 3)
      lines.push(
        padRightVisible(
          `${palette.boldOrange(task.key)}${palette.slate(' — ')}${palette.boldPaper(rest)}`,
          width,
        ),
      )
    } else {
      lines.push(padRightVisible(palette.boldPaper(tLine), width))
    }
  }

  // 2. Stage / Owner / Lease metadata (cleanly split on narrow panes so no orphan wraps)
  if (lines.length < height) {
    const humanGated = isHumanGatedTask(task, state.snapshot)
    const stageKind = state.snapshot.board.statuses[task.status]?.kind ?? ''
    const assigneePlain = humanGated
      ? task.assignee_handle
        ? `@${task.assignee_handle} (human)`
        : 'Any human'
      : (task.role ?? 'unassigned')
    const leasePlain = task.leased
      ? task.lease_run
        ? `active (${task.lease_run.slice(0, 8)})`
        : 'active'
      : 'none'

    const stageValStyled =
      stageKind === 'working'
        ? palette.teal(task.status)
        : stageKind === 'human'
          ? palette.amber(task.status)
          : palette.paper(task.status)
    const ownerValStyled = humanGated ? palette.amber(assigneePlain) : palette.paper(assigneePlain)
    const leaseValStyled = task.leased ? palette.teal(leasePlain) : palette.slate(leasePlain)

    const singleLinePlain = `Stage: ${task.status} · Owner: ${assigneePlain} · Lease: ${leasePlain}`
    if (visibleLength(singleLinePlain) <= width) {
      const styled = `${palette.slate('Stage: ')}${stageValStyled}${palette.slate(' · Owner: ')}${ownerValStyled}${palette.slate(' · Lease: ')}${leaseValStyled}`
      lines.push(padRightVisible(styled, width))
    } else {
      const rowA = `${palette.slate('Stage: ')}${stageValStyled}${palette.slate(' · Owner: ')}${ownerValStyled}`
      lines.push(padRightVisible(truncateText(rowA, width), width))
      if (lines.length < height) {
        const rowB = `${palette.slate('Lease: ')}${leaseValStyled}`
        lines.push(padRightVisible(truncateText(rowB, width), width))
      }
    }
  }

  // 3. Clickable OSC 8 Link (Teal highlight instead of harsh ANSI blue)
  if (lines.length < height) {
    const url = taskDeepLinkUrl(state.serverUrl, state.projectId, state.boardId, task.id)
    const prefix = 'Link: '
    const urlBudget = Math.max(4, width - prefix.length)
    const visibleUrl = truncateText(url, urlBudget)
    const formattedUrl = hyperlink ? formatOsc8Hyperlink(url, visibleUrl) : visibleUrl
    lines.push(padRightVisible(`${palette.slate(prefix)}${palette.tealHi(formattedUrl)}`, width))
  }

  // Subtle breathing room between metadata header and prose when vertical space allows
  if (height >= 9 && lines.length < height - 2) {
    lines.push(' '.repeat(width))
  }

  // 4. Checkpoint excerpt
  if (lines.length < height) {
    const hasCheckpoint = Boolean(task.checkpoint?.trim())
    const checkpointText = task.checkpoint?.trim() || '(none)'
    const remainingForCheckpoint = task.description?.trim()
      ? Math.max(1, Math.floor((height - lines.length) / 2))
      : height - lines.length
    const cpLines = wrapText(`Checkpoint: ${checkpointText}`, width, remainingForCheckpoint)
    for (let idx = 0; idx < cpLines.length; idx++) {
      if (lines.length >= height) {
        break
      }
      const cpLine = cpLines[idx]!
      if (idx === 0 && palette.enabled && cpLine.startsWith('Checkpoint: ')) {
        const valueText = cpLine.slice('Checkpoint: '.length)
        const styledValue = hasCheckpoint ? palette.paper(valueText) : palette.slate(valueText)
        lines.push(padRightVisible(`${palette.boldOrange('Checkpoint: ')}${styledValue}`, width))
      } else {
        lines.push(
          padRightVisible(hasCheckpoint ? palette.paper(cpLine) : palette.slate(cpLine), width),
        )
      }
    }
  }

  // 5. Description excerpt (if present and space remains)
  const descText = task.description?.trim()
  if (descText && lines.length < height) {
    const remaining = height - lines.length
    const descLines = wrapText(`Description: ${descText}`, width, remaining)
    for (let idx = 0; idx < descLines.length; idx++) {
      if (lines.length >= height) {
        break
      }
      const dLine = descLines[idx]!
      if (idx === 0 && palette.enabled && dLine.startsWith('Description: ')) {
        lines.push(
          padRightVisible(
            `${palette.slate('Description: ')}${palette.slate(dLine.slice('Description: '.length))}`,
            width,
          ),
        )
      } else {
        lines.push(padRightVisible(palette.slate(dLine), width))
      }
    }
  }

  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }
  return lines
}

const HELP_NAV_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  ['← / →, h / l', 'Switch stage tabs'],
  ['Tab / S-Tab', 'Cycle stages (+ All)'],
  ['↑ / ↓, j / k', 'Move task selection'],
  ['PgUp/Dn, g/G', 'Page / first / last task'],
  ['a', 'Toggle All view'],
  ['Enter / Space', 'Toggle detail panel'],
]

const HELP_ACTION_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  ['x', 'Launch task in worktree'],
  ['o', 'Open browser deep-link'],
  ['r', 'Refresh board immediately'],
  ['R', 'Toggle autonomous runner'],
  ['? / Esc', 'Help / close overlay'],
  ['q / Ctrl+C', 'Quit cockpit'],
]

const HELP_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  ...HELP_NAV_ENTRIES,
  ...HELP_ACTION_ENTRIES,
]

function renderHelpOverlay(width: number, height: number, palette: AnsiPalette): string[] {
  const innerWidth = Math.max(10, width - 2)
  const lines: string[] = []
  if (height <= 0) {
    return lines
  }

  const title = 'Keyboard Shortcuts'
  const dismissHint = '? or Esc to close'
  const showHint = innerWidth >= title.length + dismissHint.length + 8
  if (showHint) {
    const fill = Math.max(1, innerWidth - title.length - dismissHint.length - 6)
    lines.push(
      `${palette.border('┌─ ')}${palette.boldOrange(title)}${palette.border(` ${'─'.repeat(fill)} `)}${palette.slate(dismissHint)}${palette.border(' ─┐')}`,
    )
  } else {
    const clippedTitle = truncateText(`${title} (? / Esc)`, Math.max(4, innerWidth - 4))
    const topFill = Math.max(0, innerWidth - visibleLength(clippedTitle) - 3)
    lines.push(
      `${palette.border('┌─ ')}${palette.boldOrange(clippedTitle)}${palette.border(` ${'─'.repeat(topFill)}┐`)}`,
    )
  }

  const contentBudget = Math.max(0, height - 2)
  const useTwoColumns = innerWidth >= 72
  const contentLines: string[] = []

  if (useTwoColumns) {
    const colWidth = Math.floor((innerWidth - 4) / 2)
    const showGroupHeaders = contentBudget >= HELP_NAV_ENTRIES.length + 2
    if (showGroupHeaders) {
      const leftHead = padRightVisible(palette.boldOrange('Navigation'), colWidth)
      const rightHead = padRightVisible(palette.boldOrange('Actions & Session'), colWidth)
      contentLines.push(` ${leftHead}  ${rightHead}`)
      const rulePart = palette.border('─'.repeat(Math.max(4, Math.min(20, colWidth - 2))))
      contentLines.push(
        ` ${padRightVisible(rulePart, colWidth)}  ${padRightVisible(rulePart, colWidth)}`,
      )
    }
    const rowsCount = Math.max(HELP_NAV_ENTRIES.length, HELP_ACTION_ENTRIES.length)
    for (let i = 0; i < rowsCount; i++) {
      const leftEntry = HELP_NAV_ENTRIES[i]
      const rightEntry = HELP_ACTION_ENTRIES[i]
      const formatEntry = (entry: readonly [string, string] | undefined): string => {
        if (!entry) {
          return ' '.repeat(colWidth)
        }
        const keyCol = padRightVisible(palette.boldPaper(truncateText(entry[0], 15)), 16)
        const descCol = palette.slate(truncateText(entry[1], Math.max(1, colWidth - 16)))
        return padRightVisible(`${keyCol}${descCol}`, colWidth)
      }
      contentLines.push(` ${formatEntry(leftEntry)}  ${formatEntry(rightEntry)}`)
    }
  } else {
    const keyColWidth = innerWidth >= 42 ? 16 : 12
    for (const [k, desc] of HELP_ENTRIES) {
      const keyPart = padRightVisible(
        palette.boldPaper(truncateText(k, keyColWidth - 1)),
        keyColWidth,
      )
      const descPart = palette.slate(truncateText(desc, Math.max(1, innerWidth - keyColWidth - 2)))
      contentLines.push(` ${keyPart}${descPart}`)
    }
  }

  for (let i = 0; i < contentBudget; i++) {
    const row = contentLines[i] ?? ''
    const fitted = padRightVisible(row, innerWidth)
    lines.push(`${palette.border('│')}${fitted}${palette.border('│')}`)
  }

  if (height >= 2) {
    lines.push(palette.border(`└${'─'.repeat(innerWidth)}┘`))
  }

  return lines.slice(0, height)
}

function renderStatusToast(
  state: CockpitState,
  width: number,
  palette: AnsiPalette,
  footerUpdateNotice: CockpitUpdateNotice | null = null,
): string {
  const msg = state.statusMessage

  const badge =
    footerUpdateNotice !== null
      ? selectUpdateBadgeForBudget(footerUpdateNotice, Math.max(0, width - 16), palette)
      : null
  const badgeWidth = badge ? visibleLength(badge) : 0
  const leftBudget = badge ? Math.max(8, width - badgeWidth - 2) : width

  const formatLeft = (): string => {
    if (!palette.enabled) {
      return truncateText(msg, leftBudget)
    }

    const lower = stripAnsi(msg).toLowerCase()
    const isError =
      state.connectionMode === 'revoked' ||
      lower.includes('failed') ||
      lower.includes('error') ||
      lower.includes('revoked')
    const isWarn =
      lower.includes('unconfigured') ||
      lower.includes('human-gated') ||
      lower.includes('no task') ||
      lower.includes('refreshing') ||
      lower.includes('stopping')
    const isActive =
      lower.includes('refreshed') ||
      lower.includes('launched') ||
      lower.includes('started') ||
      lower.includes('opening') ||
      lower.includes('open in browser')

    const prefixWidth = 2
    const bodyBudget = Math.max(1, leftBudget - prefixWidth)
    const clipped = truncateText(msg, bodyBudget)

    if (isError) {
      return `${palette.boldCoral('✖')} ${palette.coral(clipped)}`
    }
    if (isWarn) {
      return `${palette.boldAmber('▲')} ${palette.amber(clipped)}`
    }
    if (isActive) {
      return `${palette.teal('●')} ${palette.paper(clipped)}`
    }
    return `${palette.slate('·')} ${palette.slate(clipped)}`
  }

  const left = formatLeft()
  if (!badge) {
    return left
  }
  const gap = Math.max(1, width - visibleLength(left) - badgeWidth)
  return `${left}${' '.repeat(gap)}${badge}`
}

function renderKeyHintsBar(width: number, palette: AnsiPalette): string {
  const pairs: ReadonlyArray<readonly [string, string]> =
    width >= 114
      ? [
          ['←/→/Tab', 'stage'],
          ['↑/↓/jk', 'move'],
          ['⏎', 'detail'],
          ['x', 'launch'],
          ['o', 'open'],
          ['r', 'refresh'],
          ['R', 'runner'],
          ['a', 'all'],
          ['?', 'help'],
          ['q', 'quit'],
        ]
      : width >= 88
        ? [
            ['←→/Tab', 'stage'],
            ['↑↓', 'move'],
            ['⏎', 'detail'],
            ['x', 'run'],
            ['o', 'open'],
            ['r', 'sync'],
            ['R', 'runner'],
            ['?', 'help'],
            ['q', 'quit'],
          ]
        : [
            ['←→', 'tab'],
            ['↑↓', 'nav'],
            ['⏎', 'info'],
            ['x', 'run'],
            ['o', 'open'],
            ['?', 'help'],
            ['q', 'quit'],
          ]

  if (!palette.enabled) {
    const plain = pairs.map(([k, label]) => `${k} ${label}`).join(' · ')
    return truncateText(plain, width)
  }

  const sep = ` ${palette.border('·')} `
  const sepW = 3
  let out = ''
  let used = 0

  for (const [key, label] of pairs) {
    const itemPlainW = visibleLength(key) + 1 + visibleLength(label)
    const addW = (used > 0 ? sepW : 0) + itemPlainW
    if (used + addW > width) {
      break
    }
    if (used > 0) {
      out += sep
      used += sepW
    }
    out += `${palette.boldPaper(key)} ${palette.slate(label)}`
    used += itemPlainW
  }

  return out || truncateText(pairs.map(([k, l]) => `${k} ${l}`).join(' · '), width)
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

  // Top chrome: brand masthead (4/3-row pixel jet on >=80x16, 2/1-row on narrow/short) + hairline rule + tab strip
  const mastheadLayout = selectMastheadLayout(safeWidth, safeHeight, palette.enabled)
  const masthead = renderBrandMasthead(state, safeWidth, palette, mastheadLayout)
  lines.push(...masthead.lines)
  lines.push(renderRule(safeWidth, palette))
  lines.push(renderTabStrip(state, safeWidth, palette))

  // Optional 1-line Attention Amber human-gate callout when gates exist and height allows
  const gateBanner =
    safeHeight >= 16 && !state.showHelp ? renderHumanGateBanner(state, safeWidth, palette) : null
  if (gateBanner) {
    lines.push(gateBanner)
  }

  // Bottom chrome: rule (1) + semantic status toast (1) + keycap legend (1) = 3 lines (or 2 if height < 12)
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
      // Wide terminal: crisp side-by-side split (left = task list, right = detail inspector)
      const leftWidth = Math.floor(safeWidth * 0.56)
      const rightInnerWidth = safeWidth - leftWidth - 3
      const listInnerHeight = Math.max(1, bodyHeight - 1)
      const { lines: listLines, scrollLabel } = renderTaskListLines({
        state,
        width: leftWidth,
        height: listInnerHeight,
        palette,
      })
      const detailLines = renderDetailLines({
        state,
        width: rightInnerWidth,
        height: listInnerHeight,
        palette,
        hyperlink,
      })
      const selectedTask = getSelectedTask(state)
      const leftHeader = renderRule(leftWidth, palette, tabTitle, scrollLabel)
      const rightHeader = renderRule(
        rightInnerWidth + 1,
        palette,
        selectedTask ? `Detail · ${selectedTask.key}` : 'Detail',
      )
      lines.push(`${leftHeader}${palette.border('─┬')}${rightHeader}`)
      for (let i = 0; i < listInnerHeight; i++) {
        const leftRow = listLines[i] ?? ' '.repeat(leftWidth)
        const rightRow = detailLines[i] ?? ' '.repeat(rightInnerWidth)
        lines.push(`${leftRow} ${palette.border('│')} ${rightRow}`)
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
      lines.push(renderRule(safeWidth, palette, tabTitle, scrollLabel))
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
      lines.push(renderRule(safeWidth, palette, tabTitle, scrollLabel))
      lines.push(...listLines)
    }
  }

  // Footer
  const footerUpdateNotice =
    !masthead.renderedUpdateBadge && state.updateNotice ? state.updateNotice : null
  lines.push(renderRule(safeWidth, palette))
  lines.push(renderStatusToast(state, safeWidth, palette, footerUpdateNotice))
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

  const mastheadLayout = selectMastheadLayout(safeWidth, undefined, palette.enabled)
  const masthead = renderBrandMasthead(state, safeWidth, palette, mastheadLayout)
  lines.push(...masthead.lines)
  lines.push(renderRule(safeWidth, palette))
  lines.push(renderTabStrip(state, safeWidth, palette))
  lines.push(renderRule(safeWidth, palette))

  // Human-gated attention list
  const humanGated = getHumanGatedTasks(state)
  if (humanGated.length > 0) {
    lines.push(palette.boldAmber(`Human-Gated Attention (${String(humanGated.length)}):`))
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
    lines.push(colIdx === state.selectedColumnIndex ? palette.boldOrange(stageHeader) : stageHeader)
    const keyColWidth = tasks.reduce((max, t) => Math.max(max, visibleLength(t.key)), 6)
    for (let taskIdx = 0; taskIdx < tasks.length; taskIdx++) {
      const task = tasks[taskIdx]!
      const selected = colIdx === state.selectedColumnIndex && taskIdx === state.selectedTaskIndex
      lines.push(
        renderTaskRow({
          task,
          snapshot: state.snapshot,
          selected,
          showStageBadge: false,
          keyColWidth,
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
    lines.push(palette.boldPaper(`${selectedTask.key} — ${selectedTask.title}`))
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

  const footerUpdateNotice =
    !masthead.renderedUpdateBadge && state.updateNotice ? state.updateNotice : null
  lines.push(renderRule(safeWidth, palette))
  lines.push(renderStatusToast(state, safeWidth, palette, footerUpdateNotice))
  lines.push(renderKeyHintsBar(safeWidth, palette))
  return `${lines.join('\n')}\n`
}

export function renderCockpit(state: CockpitState, options: CockpitRenderOptions = {}): string {
  const palette = createPalette(resolveColorDepth(options.color))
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
