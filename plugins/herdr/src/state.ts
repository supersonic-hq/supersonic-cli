import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  createInitialCockpitState,
  formatTerminalLinkLine,
  getHumanGatedTasks,
  launchTaskFromCockpit,
  renderCockpit,
  resolveConfigDir,
  type BoardTaskSummary,
  type CockpitState,
  type CustomAgentTemplate,
  type McpClient,
  type WorktreeProvider,
} from '@supersonic/core'
import type { HerdrHostDriver } from './driver'
import {
  HerdrSessionStateSchema,
  type HerdrAgentState,
  type HerdrAgentStateEvent,
  type HerdrBindingRecord,
  type HerdrPanePlacement,
  type HerdrSessionState,
} from './protocol'

export const HERDR_SESSION_FILENAME = 'herdr-session.json'

export type HerdrManifestActionId =
  | 'supersonic-open-cockpit'
  | 'supersonic-quick-launch'
  | 'supersonic-toggle-runner'
  | 'supersonic-open-human-gates'
  | 'supersonic-jump-blocked'

export function herdrSessionFilePath(configDir: string = resolveConfigDir()): string {
  return join(configDir, HERDR_SESSION_FILENAME)
}

export function loadHerdrSessionState(configDir: string = resolveConfigDir()): HerdrSessionState {
  const filePath = herdrSessionFilePath(configDir)
  if (!existsSync(filePath)) {
    return {
      runnerEnabled: false,
      bindings: [],
      updatedAt: new Date(0).toISOString(),
    }
  }
  const raw = readFileSync(filePath, 'utf8')
  const parsed: unknown = JSON.parse(raw)
  return HerdrSessionStateSchema.parse(parsed)
}

export function saveHerdrSessionState(
  state: HerdrSessionState,
  configDir: string = resolveConfigDir(),
): string {
  const validated = HerdrSessionStateSchema.parse(state)
  const filePath = herdrSessionFilePath(configDir)
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  writeFileSync(filePath, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600 })
  return filePath
}

export interface RestoreHerdrSessionResult {
  state: HerdrSessionState
  restoredBindings: HerdrBindingRecord[]
  prunedPaneIds: string[]
  shouldRestoreRunner: boolean
}

export async function restoreHerdrSession(options: {
  driver: HerdrHostDriver
  configDir?: string
  now?: () => Date
}): Promise<RestoreHerdrSessionResult> {
  const configDir = options.configDir ?? resolveConfigDir()
  const now = options.now ?? (() => new Date())
  const persisted = loadHerdrSessionState(configDir)
  const livePanes = await options.driver.listPanes()
  const liveById = new Map(livePanes.map((pane) => [pane.paneId, pane]))

  const restoredBindings: HerdrBindingRecord[] = []
  const prunedPaneIds: string[] = []
  const updatedAt = now().toISOString()

  for (const binding of persisted.bindings) {
    const live = liveById.get(binding.paneId)
    if (!live) {
      prunedPaneIds.push(binding.paneId)
      continue
    }
    restoredBindings.push({
      ...binding,
      state: live.state,
      updatedAt: live.updatedAt ?? updatedAt,
    })
  }

  const nextState: HerdrSessionState = {
    runnerEnabled: persisted.runnerEnabled,
    bindings: restoredBindings,
    updatedAt,
  }
  saveHerdrSessionState(nextState, configDir)

  return {
    state: nextState,
    restoredBindings,
    prunedPaneIds,
    shouldRestoreRunner: nextState.runnerEnabled,
  }
}

export interface HerdrBlockedAlert {
  paneId: string
  taskKey: string
  runId: string
  reason?: string
  occurredAt: string
}

export class HerdrCockpitBridge {
  private readonly driver: HerdrHostDriver
  private readonly configDir: string
  private readonly now: () => Date
  private readonly onBlockedAlert?: (alert: HerdrBlockedAlert) => void
  private state: HerdrSessionState

  constructor(options: {
    driver: HerdrHostDriver
    configDir?: string
    now?: () => Date
    onBlockedAlert?: (alert: HerdrBlockedAlert) => void
  }) {
    this.driver = options.driver
    this.configDir = options.configDir ?? resolveConfigDir()
    this.now = options.now ?? (() => new Date())
    if (options.onBlockedAlert) {
      this.onBlockedAlert = options.onBlockedAlert
    }
    this.state = loadHerdrSessionState(this.configDir)
  }

  getState(): HerdrSessionState {
    return {
      ...this.state,
      bindings: [...this.state.bindings],
    }
  }

  recordBinding(binding: Omit<HerdrBindingRecord, 'createdAt' | 'updatedAt'>): HerdrBindingRecord {
    const timestamp = this.now().toISOString()
    const full: HerdrBindingRecord = {
      ...binding,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const filtered = this.state.bindings.filter((b) => b.paneId !== full.paneId)
    this.state = {
      ...this.state,
      bindings: [...filtered, full],
      updatedAt: timestamp,
    }
    saveHerdrSessionState(this.state, this.configDir)
    return full
  }

  ingestAgentState(event: HerdrAgentStateEvent): HerdrBindingRecord | undefined {
    const index = this.state.bindings.findIndex(
      (b) => b.paneId === event.paneId || (event.runId !== undefined && b.runId === event.runId),
    )
    if (index === -1) {
      return undefined
    }

    const existing = this.state.bindings[index]!
    const updated: HerdrBindingRecord = {
      ...existing,
      state: event.state,
      updatedAt: event.occurredAt,
    }
    const nextBindings = [...this.state.bindings]
    nextBindings[index] = updated
    this.state = {
      ...this.state,
      bindings: nextBindings,
      updatedAt: event.occurredAt,
    }
    saveHerdrSessionState(this.state, this.configDir)

    if (this.driver.isPlainSshMode()) {
      this.driver.emitOscStatus(event.state, {
        taskKey: updated.taskKey,
        ...(updated.role ? { role: updated.role } : {}),
        runId: updated.runId,
        ...(event.reason ? { reason: event.reason } : {}),
      })
    }

    if (event.state === 'blocked') {
      this.onBlockedAlert?.({
        paneId: updated.paneId,
        taskKey: updated.taskKey,
        runId: updated.runId,
        ...(event.reason ? { reason: event.reason } : {}),
        occurredAt: event.occurredAt,
      })
    }

    return updated
  }

  toggleRunner(enabled?: boolean): boolean {
    const nextEnabled = enabled ?? !this.state.runnerEnabled
    this.state = {
      ...this.state,
      runnerEnabled: nextEnabled,
      updatedAt: this.now().toISOString(),
    }
    saveHerdrSessionState(this.state, this.configDir)
    return nextEnabled
  }

  getBlockedBindings(): HerdrBindingRecord[] {
    return this.state.bindings
      .filter((b) => b.state === 'blocked')
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  async jumpToBlockedAgent(): Promise<HerdrBindingRecord | undefined> {
    const blocked = this.getBlockedBindings()[0]
    if (!blocked) {
      return undefined
    }
    await this.driver.focusPane(blocked.paneId)
    return blocked
  }

  renderCockpitWithHerdrOverlay(cockpitState: CockpitState): string {
    const base = renderCockpit({
      ...cockpitState,
      runnerEnabled: this.state.runnerEnabled || cockpitState.runnerEnabled,
    })

    if (this.state.bindings.length === 0) {
      return base
    }

    const lines: string[] = [base.trimEnd(), '-'.repeat(88)]
    const blocked = this.getBlockedBindings()
    if (blocked.length > 0) {
      lines.push(`Herdr Blocked Agent Alerts (${String(blocked.length)}):`)
      for (const item of blocked) {
        lines.push(`  [BLOCKED] ${item.taskKey} (pane ${item.paneId}, run ${item.runId})`)
      }
    }
    lines.push(`Herdr Agent Panes (${String(this.state.bindings.length)}):`)
    for (const item of this.state.bindings) {
      lines.push(
        `  - ${item.paneId} | ${item.taskKey} | ${formatStateBadge(item.state)} | run=${item.runId}`,
      )
    }
    return `${lines.join('\n')}\n`
  }
}

export interface ExecuteHerdrActionContext {
  driver: HerdrHostDriver
  bridge: HerdrCockpitBridge
  placement?: HerdrPanePlacement
  machine?: string
  remoteHost?: string
  via?: string
  client?: McpClient
  serverUrl?: string
  projectId?: string
  boardId?: string
  task?: BoardTaskSummary
  agent?: string
  repoRoot?: string
  homeDir?: string
  worktreeBootstrap?: string
  customTemplates?: Record<string, CustomAgentTemplate>
  worktreeProvider?: WorktreeProvider
  openBrowser?: (url: string) => void | Promise<void>
  output?: { write: (chunk: string) => unknown }
}

export type HerdrActionResult =
  | { action: 'supersonic-open-cockpit'; paneId: string; placement: HerdrPanePlacement }
  | { action: 'supersonic-quick-launch'; paneId: string; runId: string; worktreePath: string }
  | { action: 'supersonic-toggle-runner'; runnerEnabled: boolean }
  | { action: 'supersonic-open-human-gates'; openedUrls: string[]; printedLinks?: string[] }
  | { action: 'supersonic-jump-blocked'; focusedPaneId: string | null; taskKey: string | null }

export async function executeHerdrAction(
  actionId: HerdrManifestActionId,
  ctx: ExecuteHerdrActionContext,
): Promise<HerdrActionResult> {
  if (actionId === 'supersonic-open-cockpit') {
    const placement = ctx.placement ?? 'split'
    const remoteOverride = {
      ...(ctx.machine ? { machine: ctx.machine } : {}),
      ...(ctx.remoteHost ? { remoteHost: ctx.remoteHost } : {}),
      ...(ctx.via ? { via: ctx.via } : {}),
    }
    const pane = await ctx.driver.openCockpitPane(
      placement,
      undefined,
      ctx.repoRoot,
      remoteOverride,
    )
    return { action: actionId, paneId: pane.paneId, placement }
  }

  if (actionId === 'supersonic-toggle-runner') {
    const runnerEnabled = ctx.bridge.toggleRunner()
    return { action: actionId, runnerEnabled }
  }

  if (actionId === 'supersonic-jump-blocked') {
    const focused = await ctx.bridge.jumpToBlockedAgent()
    return {
      action: actionId,
      focusedPaneId: focused?.paneId ?? null,
      taskKey: focused?.taskKey ?? null,
    }
  }

  if (actionId === 'supersonic-open-human-gates') {
    if (!ctx.client || !ctx.projectId || !ctx.boardId) {
      throw new Error('Opening human gates requires client, projectId, and boardId.')
    }
    const snapshot = await ctx.client.openBoard(ctx.projectId, ctx.boardId)
    const state = createInitialCockpitState({
      ...(ctx.serverUrl ? { serverUrl: ctx.serverUrl } : {}),
      projectId: ctx.projectId,
      boardId: ctx.boardId,
      snapshot,
    })
    const gated = getHumanGatedTasks(state)
    const openedUrls: string[] = []
    const canOpenLocally = ctx.driver.canOpenLocalBrowser()
    if (!canOpenLocally) {
      const printedLinks: string[] = []
      for (const item of gated) {
        const line = formatTerminalLinkLine(item.deepLink, `${item.task.key}: ${item.task.title}`)
        ctx.output?.write(`${line}\n`)
        printedLinks.push(line)
        openedUrls.push(item.deepLink)
      }
      return { action: actionId, openedUrls, printedLinks }
    }

    for (const item of gated) {
      await ctx.openBrowser?.(item.deepLink)
      openedUrls.push(item.deepLink)
    }
    return { action: actionId, openedUrls }
  }

  if (!ctx.client || !ctx.projectId || !ctx.boardId || !ctx.task || !ctx.repoRoot) {
    throw new Error('Quick launch requires client, projectId, boardId, task, and repoRoot.')
  }

  const agent = ctx.agent ?? 'claude-code'
  let createdPaneId = ''
  const spawner = ctx.driver.createAgentSpawner({
    placement: ctx.placement ?? 'split',
    ...(ctx.machine ? { machine: ctx.machine } : {}),
    ...(ctx.remoteHost ? { remoteHost: ctx.remoteHost } : {}),
    ...(ctx.via ? { via: ctx.via } : {}),
    onPaneCreated: (pane, spec) => {
      createdPaneId = pane.paneId
      ctx.bridge.recordBinding({
        paneId: pane.paneId,
        taskId: ctx.task!.id,
        taskKey: ctx.task!.key,
        role: ctx.task!.role ?? null,
        runId: pane.runId ?? spec.env['SUPERSONIC_RUN_ID'] ?? '',
        worktreePath: spec.cwd,
        agent,
        state: pane.state,
      })
    },
    onStateChange: (ev) => {
      ctx.bridge.ingestAgentState(ev)
    },
  })

  const launched = await launchTaskFromCockpit({
    client: ctx.client,
    projectId: ctx.projectId,
    boardId: ctx.boardId,
    task: ctx.task,
    agent,
    repoRoot: ctx.repoRoot,
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
    ...(ctx.worktreeBootstrap ? { worktreeBootstrap: ctx.worktreeBootstrap } : {}),
    ...(ctx.customTemplates ? { customTemplates: ctx.customTemplates } : {}),
    ...(ctx.worktreeProvider ? { worktreeProvider: ctx.worktreeProvider } : {}),
    spawner,
  })

  return {
    action: actionId,
    paneId: createdPaneId,
    runId: launched.runId,
    worktreePath: launched.worktreePath,
  }
}

function formatStateBadge(state: HerdrAgentState): string {
  return state.toUpperCase()
}
