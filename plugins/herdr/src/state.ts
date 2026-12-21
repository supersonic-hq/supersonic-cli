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
  type HerdrPlace,
  type HerdrSessionState,
} from './protocol'

export const HERDR_SESSION_FILENAME = 'herdr-session.json'

export type HerdrActionId =
  | 'open-cockpit'
  | 'quick-launch'
  | 'toggle-runner'
  | 'open-human-gates'
  | 'jump-blocked'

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
  prunedAddresses: string[]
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
  const liveTerminals = await options.driver.listTerminals()
  const liveByAddress = new Map(liveTerminals.map((terminal) => [terminal.address, terminal]))

  const restoredBindings: HerdrBindingRecord[] = []
  const prunedAddresses: string[] = []
  const updatedAt = now().toISOString()

  for (const binding of persisted.bindings) {
    const live = liveByAddress.get(binding.terminalAddress)
    if (!live || live.lifecycle !== 'live') {
      prunedAddresses.push(binding.terminalAddress)
      continue
    }
    restoredBindings.push({
      ...binding,
      state: live.status,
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
    prunedAddresses,
    shouldRestoreRunner: nextState.runnerEnabled,
  }
}

export interface HerdrBlockedAlert {
  terminalAddress: string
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
    const filtered = this.state.bindings.filter(
      (item) => item.terminalAddress !== full.terminalAddress,
    )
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
      (item) =>
        item.terminalAddress === event.terminalAddress ||
        (event.runId !== undefined && item.runId === event.runId),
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

    if (event.state === 'blocked' || event.state === 'error') {
      this.onBlockedAlert?.({
        terminalAddress: updated.terminalAddress,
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
      .filter((item) => item.state === 'blocked' || item.state === 'error')
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  async jumpToBlockedAgent(): Promise<HerdrBindingRecord | undefined> {
    const blocked = this.getBlockedBindings()[0]
    if (!blocked) {
      return undefined
    }
    await this.driver.focusTerminal(blocked.terminalAddress)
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
        lines.push(
          `  [${formatStateBadge(item.state)}] ${item.taskKey} (terminal ${item.terminalAddress}, run ${item.runId})`,
        )
      }
    }
    lines.push(`Herdr Terminals (${String(this.state.bindings.length)}):`)
    for (const item of this.state.bindings) {
      lines.push(
        `  - ${item.terminalAddress} | ${item.taskKey} | ${formatStateBadge(item.state)} | run=${item.runId}`,
      )
    }
    return `${lines.join('\n')}\n`
  }
}

export interface ExecuteHerdrActionContext {
  driver: HerdrHostDriver
  bridge: HerdrCockpitBridge
  place?: HerdrPlace
  machine?: string
  spaceId?: string
  tabId?: string
  useHerdrApp?: boolean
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
  | { action: 'open-cockpit'; terminalAddress: string; place: HerdrPlace }
  | { action: 'quick-launch'; terminalAddress: string; runId: string; worktreePath: string }
  | { action: 'toggle-runner'; runnerEnabled: boolean }
  | { action: 'open-human-gates'; openedUrls: string[]; printedLinks?: string[] }
  | { action: 'jump-blocked'; focusedAddress: string | null; taskKey: string | null }

export async function executeHerdrAction(
  actionId: HerdrActionId,
  ctx: ExecuteHerdrActionContext,
): Promise<HerdrActionResult> {
  if (actionId === 'open-cockpit') {
    const place = ctx.place ?? 'right'
    const terminal = await ctx.driver.openCockpit(place, undefined, ctx.repoRoot, {
      ...(ctx.machine ? { machine: ctx.machine } : {}),
      ...(ctx.spaceId ? { spaceId: ctx.spaceId } : {}),
      ...(ctx.tabId ? { tabId: ctx.tabId } : {}),
      ...(ctx.useHerdrApp !== undefined ? { useHerdrApp: ctx.useHerdrApp } : {}),
    })
    return { action: actionId, terminalAddress: terminal.address, place }
  }

  if (actionId === 'toggle-runner') {
    const runnerEnabled = ctx.bridge.toggleRunner()
    return { action: actionId, runnerEnabled }
  }

  if (actionId === 'jump-blocked') {
    const focused = await ctx.bridge.jumpToBlockedAgent()
    return {
      action: actionId,
      focusedAddress: focused?.terminalAddress ?? null,
      taskKey: focused?.taskKey ?? null,
    }
  }

  if (actionId === 'open-human-gates') {
    if (!ctx.client || !ctx.projectId || !ctx.boardId) {
      throw new Error('Opening human gates requires client, projectId, and boardId.')
    }
    const snapshot = await ctx.client.listTasks(ctx.projectId, ctx.boardId)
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
  let createdAddress = ''
  const spawner = ctx.driver.createAgentSpawner({
    ...(ctx.machine ? { machine: ctx.machine } : {}),
    ...(ctx.spaceId ? { spaceId: ctx.spaceId } : {}),
    ...(ctx.tabId ? { tabId: ctx.tabId } : {}),
    onTerminalCreated: (terminal, spec) => {
      createdAddress = terminal.address
      ctx.bridge.recordBinding({
        terminalAddress: terminal.address,
        ...(terminal.machine ? { machine: terminal.machine } : {}),
        ...(ctx.spaceId ? { spaceId: ctx.spaceId } : {}),
        ...(ctx.tabId ? { tabId: ctx.tabId } : {}),
        taskId: ctx.task!.id,
        taskKey: ctx.task!.key,
        role: ctx.task!.role ?? null,
        runId: terminal.runId ?? spec.env['SUPERSONIC_RUN_ID'] ?? '',
        worktreePath: spec.cwd,
        agent,
        state: terminal.status,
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
    terminalAddress: createdAddress,
    runId: launched.runId,
    worktreePath: launched.worktreePath,
  }
}

function formatStateBadge(state: HerdrAgentState): string {
  return state.toUpperCase()
}
