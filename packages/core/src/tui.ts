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

export interface CockpitState {
  serverUrl: string
  projectId: string
  boardId: string
  snapshot: BoardSnapshot
  selectedColumnIndex: number
  selectedTaskIndex: number
  showDetail: boolean
  runnerEnabled: boolean
  connectionMode: 'connecting' | 'stream' | 'poll' | 'revoked'
  statusMessage: string
}

export function taskDeepLinkUrl(
  serverUrl: string,
  projectId: string,
  boardId: string,
  taskId: string,
): string {
  const base = normalizeServerUrl(serverUrl || DEFAULT_SERVER_URL)
  return `${base}/projects/${encodeURIComponent(projectId)}/boards/${encodeURIComponent(boardId)}/tasks/${encodeURIComponent(taskId)}`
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

export function getSelectedTask(state: CockpitState): BoardTaskSummary | undefined {
  const stage = state.snapshot.board.stage_order[state.selectedColumnIndex]
  if (!stage) {
    return undefined
  }
  const tasks = getColumnTasks(state.snapshot, stage)
  return tasks[state.selectedTaskIndex]
}

export function createInitialCockpitState(params: {
  serverUrl?: string
  projectId: string
  boardId: string
  snapshot: BoardSnapshot
}): CockpitState {
  return {
    serverUrl: normalizeServerUrl(params.serverUrl ?? DEFAULT_SERVER_URL),
    projectId: params.projectId,
    boardId: params.boardId,
    snapshot: params.snapshot,
    selectedColumnIndex: 0,
    selectedTaskIndex: 0,
    showDetail: false,
    runnerEnabled: false,
    connectionMode: 'connecting',
    statusMessage:
      'Keys: arrows/hjkl move | Enter detail | l launch | o open link | r runner | q quit',
  }
}

export type CockpitAction =
  | { type: 'none' }
  | { type: 'quit' }
  | { type: 'launch'; task: BoardTaskSummary }
  | { type: 'open_link'; url: string; task: BoardTaskSummary }
  | { type: 'toggle_runner'; enabled: boolean }

export function handleCockpitKey(
  state: CockpitState,
  key: string,
): { state: CockpitState; action: CockpitAction } {
  const stages = state.snapshot.board.stage_order
  const maxCol = Math.max(0, stages.length - 1)

  if (key === 'q' || key === '\u0003') {
    return { state, action: { type: 'quit' } }
  }

  if (key === 'h' || key === '\u001b[D') {
    const nextCol = Math.max(0, state.selectedColumnIndex - 1)
    return {
      state: { ...state, selectedColumnIndex: nextCol, selectedTaskIndex: 0 },
      action: { type: 'none' },
    }
  }

  if (key === 'l' && state.showDetail) {
    // Allow 'l' to launch even when detail is open
  }

  if (key === '\u001b[C') {
    const nextCol = Math.min(maxCol, state.selectedColumnIndex + 1)
    return {
      state: { ...state, selectedColumnIndex: nextCol, selectedTaskIndex: 0 },
      action: { type: 'none' },
    }
  }

  if (key === 'j' || key === '\u001b[B') {
    const stage = stages[state.selectedColumnIndex]
    const count = stage ? getColumnTasks(state.snapshot, stage).length : 0
    const nextIdx = Math.min(Math.max(0, count - 1), state.selectedTaskIndex + 1)
    return {
      state: { ...state, selectedTaskIndex: nextIdx },
      action: { type: 'none' },
    }
  }

  if (key === 'k' || key === '\u001b[A') {
    const nextIdx = Math.max(0, state.selectedTaskIndex - 1)
    return {
      state: { ...state, selectedTaskIndex: nextIdx },
      action: { type: 'none' },
    }
  }

  if (key === '\r' || key === '\n' || key === ' ') {
    return {
      state: { ...state, showDetail: !state.showDetail },
      action: { type: 'none' },
    }
  }

  if (key === 'r') {
    const enabled = !state.runnerEnabled
    return {
      state: {
        ...state,
        runnerEnabled: enabled,
        statusMessage: enabled ? 'Autonomous queue runner: ON' : 'Autonomous queue runner: OFF',
      },
      action: { type: 'toggle_runner', enabled },
    }
  }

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

  if (key === 'l') {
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
      state: { ...state, statusMessage: `Launching ${selected.key}...` },
      action: { type: 'launch', task: selected },
    }
  }

  return { state, action: { type: 'none' } }
}

export interface CockpitRenderOptions {
  hyperlink?: boolean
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

export function renderCockpit(state: CockpitState, options: CockpitRenderOptions = {}): string {
  const lines: string[] = []
  const board = state.snapshot.board
  const runnerBadge = state.runnerEnabled ? 'ON' : 'OFF'
  const formatLink = (url: string) => (options.hyperlink ? formatOsc8Hyperlink(url) : url)
  lines.push(
    `Supersonic Cockpit | Board: ${board.name} (${board.key}) | Events: ${state.connectionMode} | Runner: ${runnerBadge}`,
  )
  lines.push('='.repeat(88))

  // Human-gated attention list
  const humanGated = getHumanGatedTasks(state)
  if (humanGated.length > 0) {
    lines.push(`Human-Gated Attention (${String(humanGated.length)}):`)
    for (const item of humanGated) {
      const assignee = item.task.assignee_handle ? `@${item.task.assignee_handle}` : 'Any human'
      lines.push(
        `  ! ${item.task.key} [${assignee}] ${item.task.title} -> ${formatLink(item.deepLink)}`,
      )
    }
    lines.push('-'.repeat(88))
  }

  // Board columns
  for (let colIdx = 0; colIdx < board.stage_order.length; colIdx++) {
    const stage = board.stage_order[colIdx]!
    const tasks = getColumnTasks(state.snapshot, stage)
    const activeColMarker = colIdx === state.selectedColumnIndex ? '*' : ' '
    lines.push(`${activeColMarker} [${stage}] (${String(tasks.length)})`)
    for (let taskIdx = 0; taskIdx < tasks.length; taskIdx++) {
      const task = tasks[taskIdx]!
      const selected = colIdx === state.selectedColumnIndex && taskIdx === state.selectedTaskIndex
      const cursor = selected ? '>' : ' '
      const roleTag = task.role ? `(${task.role})` : ''
      const leaseTag = task.leased ? ' [leased]' : ''
      lines.push(`  ${cursor} ${task.key} ${roleTag}${leaseTag} ${task.title}`)
    }
  }

  // Task detail & checkpoint view
  const selectedTask = getSelectedTask(state)
  if (state.showDetail && selectedTask) {
    lines.push('-'.repeat(88))
    lines.push(`Detail: ${selectedTask.key} — ${selectedTask.title}`)
    lines.push(`  Status: ${selectedTask.status} | Role: ${selectedTask.role ?? 'none'}`)
    const detailUrl = taskDeepLinkUrl(
      state.serverUrl,
      state.projectId,
      state.boardId,
      selectedTask.id,
    )
    lines.push(`  Link: ${formatLink(detailUrl)}`)
    lines.push(`  Checkpoint: ${selectedTask.checkpoint ?? '(none)'}`)
  }

  lines.push('='.repeat(88))
  lines.push(state.statusMessage)
  return `${lines.join('\n')}\n`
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
