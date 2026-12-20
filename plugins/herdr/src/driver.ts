import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import {
  defaultAgentSpawner,
  detectTerminalEnvironment,
  emitOsc7501,
  type AgentLaunchSpec,
  type AgentSpawner,
  type Osc7501Metadata,
  type SpawnedAgentHandle,
} from '@supersonic/core'
import {
  HERDR_APP_LABELS,
  HERDR_SUPERSONIC_LABELS,
  HcListResultSchema,
  HcMachineListResultSchema,
  HcMachineSummarySchema,
  HcReadResultSchema,
  HcSendResultSchema,
  HcTemplateSummarySchema,
  HcTemplatesListResultSchema,
  HcTerminalRawSchema,
  hasHerdrCoreRuntime,
  isPlainSshFallback,
  normalizeHcTerminal,
  resolveHerdrEnvironment,
  resolveHerdrRemoteTarget,
  resolveHerdrRuntimeMode,
  stripMachinePrefix,
  type HcMachineView,
  type HcReadResult,
  type HcSendResult,
  type HcTemplateSummary,
  type HcTerminalInfo,
  type HerdrAgentState,
  type HerdrAgentStateEvent,
  type HerdrPlace,
  type HerdrRemoteTarget,
  type HerdrRuntimeEnv,
  type HerdrRuntimeMode,
} from './protocol'

const execFileAsync = promisify(execFile)

export interface HerdrCommandResult {
  stdout: string
  stderr: string
}

export type HerdrCommandExecutor = (
  binPath: string,
  args: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
) => Promise<HerdrCommandResult>

export interface HerdrHostDriverOptions {
  env?: Readonly<Record<string, string | undefined>>
  hcBin?: string
  herdrAppBin?: string
  machine?: string
  platform?: NodeJS.Platform
  executor?: HerdrCommandExecutor
  standaloneSpawner?: AgentSpawner
  oscOutput?: { write: (chunk: string) => unknown }
  now?: () => Date
}

export interface RunTerminalOptions extends HerdrRemoteTarget {
  cwd?: string
  name?: string
  keep?: boolean
  outliveParent?: boolean
  noNotify?: boolean
  spaceId?: string
  tabId?: string
  labels?: Readonly<Record<string, string>>
  env?: Readonly<Record<string, string>>
}

export type RunTemplateOptions = Omit<RunTerminalOptions, 'env'>

export interface CreateAgentTerminalOptions extends HerdrRemoteTarget {
  name?: string
  spaceId?: string
  tabId?: string
  keep?: boolean
  outliveParent?: boolean
}

export interface OpenCockpitOptions extends HerdrRemoteTarget {
  spaceId?: string
  tabId?: string
  useHerdrApp?: boolean
}

export interface AddMachineOptions {
  target?: string
  name?: string
  via?: string
  session?: string
  temporary?: boolean
}

export interface HerdrAgentSpawnerOptions extends HerdrRemoteTarget {
  spaceId?: string
  tabId?: string
  pollIntervalMs?: number
  onTerminalCreated?: (terminal: HcTerminalInfo, spec: AgentLaunchSpec) => void | Promise<void>
  onStateChange?: (event: HerdrAgentStateEvent) => void | Promise<void>
}

export async function defaultCommandExecutor(
  binPath: string,
  args: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): Promise<HerdrCommandResult> {
  const result = await execFileAsync(binPath, [...args], {
    env: env ? { ...env } : process.env,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  })
  return {
    stdout: result.stdout,
    stderr: result.stderr,
  }
}

export function buildEnvArgv(
  env: Readonly<Record<string, string>>,
  command: string,
  args: readonly string[],
): string[] {
  const entries = Object.entries(env).filter(([key]) => key.trim().length > 0)
  if (entries.length === 0) {
    return [command, ...args]
  }
  return ['env', ...entries.map(([key, value]) => `${key}=${value}`), command, ...args]
}

export class HerdrHostDriver {
  private readonly rawEnv: Readonly<Record<string, string | undefined>>
  private readonly platform: NodeJS.Platform
  private readonly runtimeEnv: HerdrRuntimeEnv
  private readonly executor: HerdrCommandExecutor
  private readonly standaloneSpawner: AgentSpawner
  private readonly oscOutput: { write: (chunk: string) => unknown }
  private readonly now: () => Date
  private readonly standaloneTerminals = new Map<string, HcTerminalInfo>()

  constructor(options: HerdrHostDriverOptions = {}) {
    this.rawEnv = options.env ?? process.env
    this.platform = options.platform ?? process.platform
    const resolved = resolveHerdrEnvironment(this.rawEnv)
    const hcBin = options.hcBin?.trim() || resolved.hcBin
    const herdrAppBin = options.herdrAppBin?.trim() || resolved.herdrAppBin
    const machine = options.machine?.trim() || resolved.machine
    this.runtimeEnv = {
      ...resolved,
      ...(hcBin ? { hcBin } : {}),
      ...(herdrAppBin ? { herdrAppBin } : {}),
      ...(machine ? { machine } : {}),
    }
    this.executor = options.executor ?? defaultCommandExecutor
    this.standaloneSpawner = options.standaloneSpawner ?? defaultAgentSpawner
    this.oscOutput = options.oscOutput ?? process.stdout
    this.now = options.now ?? (() => new Date())
  }

  getRuntimeEnv(): HerdrRuntimeEnv {
    return { ...this.runtimeEnv }
  }

  getRuntimeMode(): HerdrRuntimeMode {
    return resolveHerdrRuntimeMode(this.runtimeEnv)
  }

  getRemoteTarget(override?: HerdrRemoteTarget): HerdrRemoteTarget {
    return resolveHerdrRemoteTarget(this.runtimeEnv, override)
  }

  isHerdrRuntimeAvailable(): boolean {
    return hasHerdrCoreRuntime(this.runtimeEnv)
  }

  isPlainSshMode(): boolean {
    return isPlainSshFallback(this.runtimeEnv)
  }

  canOpenLocalBrowser(): boolean {
    return detectTerminalEnvironment({
      env: this.rawEnv,
      platform: this.platform,
    }).canOpenLocalBrowser
  }

  emitOscStatus(state: HerdrAgentState, meta?: Osc7501Metadata): string {
    return emitOsc7501(this.oscOutput, state, meta)
  }

  async listMachines(): Promise<HcMachineView[]> {
    const parsed = await this.execHcJson(['machine', 'ls', '--json'])
    return HcMachineListResultSchema.parse(parsed).machines
  }

  async addMachine(options: AddMachineOptions): Promise<HcMachineView> {
    const args: string[] = ['machine', 'add', '--json']
    if (options.name?.trim()) {
      args.push('--name', options.name.trim())
    }
    if (options.via?.trim()) {
      args.push('--via', options.via.trim())
    }
    if (options.session?.trim()) {
      args.push('--session', options.session.trim())
    }
    if (options.temporary) {
      args.push('--temp')
    }
    if (options.target?.trim()) {
      args.push(options.target.trim())
    }
    const parsed = await this.execHcJson(args)
    return HcMachineSummarySchema.parse(parsed)
  }

  async listTemplates(): Promise<HcTemplateSummary[]> {
    const parsed = await this.execHcJson(['templates', '--json'])
    return HcTemplatesListResultSchema.parse(parsed).templates.map((item) =>
      HcTemplateSummarySchema.parse(item),
    )
  }

  async execOnMachine(
    command: readonly string[],
    options: { machine?: string; cwd?: string } = {},
  ): Promise<HerdrCommandResult> {
    const remote = this.getRemoteTarget(options)
    const args: string[] = ['exec']
    if (remote.machine) {
      args.push('--on', remote.machine)
    }
    if (options.cwd?.trim()) {
      args.push('--cwd', options.cwd.trim())
    }
    args.push('--', ...command)
    return this.executor(this.hcBinPath(), args, this.rawEnv)
  }

  async listTerminals(
    options: { all?: boolean; labels?: Readonly<Record<string, string>> } = {},
  ): Promise<HcTerminalInfo[]> {
    if (this.isPlainSshMode()) {
      return [...this.standaloneTerminals.values()]
    }

    const args: string[] = ['ls', '--json']
    if (options.all) {
      args.push('--all')
    }
    if (options.labels) {
      for (const [key, value] of Object.entries(options.labels)) {
        args.push('--label', `${key}=${value}`)
      }
    }
    const parsed = await this.execHcJson(args)
    return HcListResultSchema.parse(parsed).terminals.map(normalizeHcTerminal)
  }

  async getTerminal(address: string): Promise<HcTerminalInfo> {
    if (this.isPlainSshMode()) {
      const existing = this.standaloneTerminals.get(address)
      if (!existing) {
        throw new Error(`Terminal "${address}" not found in standalone SSH mode.`)
      }
      return existing
    }
    const parsed = await this.execHcJson(['get', address, '--json'])
    return normalizeHcTerminal(HcTerminalRawSchema.parse(parsed))
  }

  async readTerminal(address: string, options: { lines?: number } = {}): Promise<HcReadResult> {
    const args: string[] = ['read', address, '--json']
    if (options.lines !== undefined) {
      args.push('--lines', String(options.lines))
    }
    const parsed = await this.execHcJson(args)
    return HcReadResultSchema.parse(parsed)
  }

  async sendToTerminal(
    address: string,
    text: string,
    options: { force?: boolean; wait?: boolean; ifStatus?: 'idle' | 'working' } = {},
  ): Promise<HcSendResult> {
    const args: string[] = ['send', '--json']
    if (options.force) {
      args.push('--force')
    }
    if (options.wait) {
      args.push('--wait')
    }
    if (options.ifStatus) {
      args.push('--if', options.ifStatus)
    }
    args.push(address, text)
    const parsed = await this.execHcJson(args)
    return HcSendResultSchema.parse(parsed)
  }

  async killTerminal(address: string): Promise<HcTerminalInfo> {
    const parsed = await this.execHcJson(['kill', address, '--json'])
    return normalizeHcTerminal(HcTerminalRawSchema.parse(parsed))
  }

  async removeTerminal(address: string): Promise<void> {
    await this.executor(this.hcBinPath(), ['rm', address, '--json'], this.rawEnv)
  }

  async labelTerminal(
    address: string,
    labels: Readonly<Record<string, string>>,
  ): Promise<HcTerminalInfo> {
    const pairs = Object.entries(labels).map(([key, value]) => `${key}=${value}`)
    const parsed = await this.execHcJson(['label', address, ...pairs, '--json'])
    return normalizeHcTerminal(HcTerminalRawSchema.parse(parsed))
  }

  async runTerminal(
    argv: readonly string[],
    options: RunTerminalOptions = {},
  ): Promise<HcTerminalInfo> {
    const remote = this.getRemoteTarget(options)
    const args: string[] = ['run', '--bg', '--json']

    if (remote.machine) {
      args.push('--on', remote.machine)
    }
    if (options.cwd?.trim()) {
      args.push('--cwd', options.cwd.trim())
    }
    if (options.name?.trim()) {
      args.push('--name', options.name.trim())
    }
    if (options.keep) {
      args.push('--keep')
    }
    if (options.outliveParent) {
      args.push('--outlive-parent')
    }
    if (options.noNotify) {
      args.push('--no-notify')
    }

    const labels: Record<string, string> = {
      [HERDR_SUPERSONIC_LABELS.managed]: 'true',
      ...options.labels,
    }
    if (options.spaceId?.trim()) {
      labels[HERDR_APP_LABELS.space] = stripMachinePrefix(options.spaceId.trim())
    }
    if (options.tabId?.trim()) {
      labels[HERDR_APP_LABELS.tab] = stripMachinePrefix(options.tabId.trim())
    }
    for (const [key, value] of Object.entries(labels)) {
      args.push('--label', `${key}=${value}`)
    }

    const commandArgv =
      options.env && argv.length > 0
        ? buildEnvArgv(options.env, argv[0]!, argv.slice(1))
        : [...argv]
    args.push('--', ...commandArgv)

    const parsed = await this.execHcJson(args)
    const normalized = normalizeHcTerminal(HcTerminalRawSchema.parse(parsed))
    return {
      ...normalized,
      labels: { ...labels, ...normalized.labels },
      ...(labels[HERDR_SUPERSONIC_LABELS.runId] && !normalized.runId
        ? { runId: labels[HERDR_SUPERSONIC_LABELS.runId] }
        : {}),
      ...(labels[HERDR_SUPERSONIC_LABELS.taskId] && !normalized.taskId
        ? { taskId: labels[HERDR_SUPERSONIC_LABELS.taskId] }
        : {}),
      ...(labels[HERDR_SUPERSONIC_LABELS.taskKey] && !normalized.taskKey
        ? { taskKey: labels[HERDR_SUPERSONIC_LABELS.taskKey] }
        : {}),
      ...(labels[HERDR_SUPERSONIC_LABELS.role] && !normalized.role
        ? { role: labels[HERDR_SUPERSONIC_LABELS.role] }
        : {}),
    }
  }

  async runTemplate(
    template: string,
    task?: string,
    options: RunTemplateOptions = {},
  ): Promise<HcTerminalInfo> {
    if ('env' in options && Reflect.get(options, 'env') !== undefined) {
      throw new Error(
        'runTemplate does not support options.env because wrapping argv in `env` prevents hc from resolving the template name.',
      )
    }
    const argv = task?.trim() ? [template, task.trim()] : [template]
    return this.runTerminal(argv, {
      keep: true,
      outliveParent: true,
      ...options,
    })
  }

  async openCockpit(
    place: HerdrPlace = 'right',
    command: readonly string[] = ['supersonic', 'tui'],
    cwd: string = process.cwd(),
    options: OpenCockpitOptions = {},
  ): Promise<HcTerminalInfo> {
    if (this.isPlainSshMode()) {
      const address = this.runtimeEnv.hcTerminalId ?? 'ssh-standalone-cockpit'
      const terminal: HcTerminalInfo = {
        address,
        localId: address,
        name: 'supersonic-cockpit',
        cwd,
        lifecycle: 'live',
        status: 'idle',
        turn: 0,
        labels: {
          [HERDR_SUPERSONIC_LABELS.managed]: 'true',
          [HERDR_SUPERSONIC_LABELS.kind]: 'cockpit',
        },
        updatedAt: this.now().toISOString(),
      }
      this.standaloneTerminals.set(address, terminal)
      this.emitOscStatus('idle')
      return terminal
    }

    if (options.useHerdrApp) {
      const remote = this.getRemoteTarget(options)
      const herdrAppCommand =
        remote.machine !== undefined ? 'space.new' : place === 'tab' ? 'tab.new' : 'terminal.open'
      const payload: Record<string, unknown> =
        herdrAppCommand === 'space.new'
          ? { name: 'Supersonic', folder: cwd, machine: remote.machine, argv: [...command] }
          : herdrAppCommand === 'tab.new'
            ? { name: 'Supersonic', folder: cwd, argv: [...command] }
            : { name: 'Supersonic', folder: cwd, place, argv: [...command] }
      const { stdout } = await this.executor(
        this.herdrAppBinPath(),
        ['do', herdrAppCommand, JSON.stringify(payload)],
        this.rawEnv,
      )
      const parsed: unknown = JSON.parse(stdout.trim())
      const address =
        typeof parsed === 'object' &&
        parsed !== null &&
        'terminal' in parsed &&
        typeof parsed.terminal === 'string'
          ? parsed.terminal
          : 'herdr-app-cockpit'
      return {
        address,
        ...(remote.machine ? { machine: remote.machine } : {}),
        localId: stripMachinePrefix(address),
        name: 'Supersonic',
        cwd,
        lifecycle: 'live',
        status: 'idle',
        turn: 0,
        labels: {
          [HERDR_SUPERSONIC_LABELS.managed]: 'true',
          [HERDR_SUPERSONIC_LABELS.kind]: 'cockpit',
        },
        updatedAt: this.now().toISOString(),
      }
    }

    return this.runTerminal(command, {
      cwd,
      keep: true,
      outliveParent: true,
      ...(options.machine ? { machine: options.machine } : {}),
      ...(options.spaceId ? { spaceId: options.spaceId } : {}),
      ...(options.tabId ? { tabId: options.tabId } : {}),
      labels: {
        [HERDR_SUPERSONIC_LABELS.kind]: 'cockpit',
      },
    })
  }

  async createAgentTerminal(
    spec: AgentLaunchSpec,
    options: CreateAgentTerminalOptions = {},
  ): Promise<HcTerminalInfo> {
    const runId = spec.env['SUPERSONIC_RUN_ID']
    if (!runId) {
      throw new Error(
        'Agent launch spec must include SUPERSONIC_RUN_ID for per-terminal isolation.',
      )
    }

    const taskKey = spec.env['SUPERSONIC_TASK_KEY']
    const taskId = spec.env['SUPERSONIC_TASK_ID']
    const role = spec.env['SUPERSONIC_ROLE']

    if (this.isPlainSshMode()) {
      const address = this.runtimeEnv.hcTerminalId ?? `ssh-term-${randomUUID()}`
      const terminal: HcTerminalInfo = {
        address,
        localId: address,
        ...(options.name ? { name: options.name } : {}),
        agent: spec.agent,
        cwd: spec.cwd,
        lifecycle: 'live',
        status: 'working',
        turn: 0,
        labels: {
          [HERDR_SUPERSONIC_LABELS.managed]: 'true',
          [HERDR_SUPERSONIC_LABELS.runId]: runId,
          ...(taskId ? { [HERDR_SUPERSONIC_LABELS.taskId]: taskId } : {}),
          ...(taskKey ? { [HERDR_SUPERSONIC_LABELS.taskKey]: taskKey } : {}),
          ...(role ? { [HERDR_SUPERSONIC_LABELS.role]: role } : {}),
        },
        runId,
        ...(taskId ? { taskId } : {}),
        ...(taskKey ? { taskKey } : {}),
        ...(role ? { role } : {}),
        updatedAt: this.now().toISOString(),
      }
      this.standaloneTerminals.set(address, terminal)
      this.emitOscStatus('working', {
        ...(taskKey ? { taskKey } : {}),
        ...(role ? { role } : {}),
        runId,
      })
      return terminal
    }

    const labels: Record<string, string> = {
      [HERDR_SUPERSONIC_LABELS.managed]: 'true',
      [HERDR_SUPERSONIC_LABELS.kind]: 'agent',
      [HERDR_SUPERSONIC_LABELS.runId]: runId,
      ...(taskId ? { [HERDR_SUPERSONIC_LABELS.taskId]: taskId } : {}),
      ...(taskKey ? { [HERDR_SUPERSONIC_LABELS.taskKey]: taskKey } : {}),
      ...(role ? { [HERDR_SUPERSONIC_LABELS.role]: role } : {}),
    }

    return this.runTerminal([spec.command, ...spec.args], {
      cwd: spec.cwd,
      keep: options.keep ?? true,
      outliveParent: options.outliveParent ?? true,
      ...(options.name ? { name: options.name } : {}),
      ...(options.machine ? { machine: options.machine } : {}),
      ...(options.spaceId ? { spaceId: options.spaceId } : {}),
      ...(options.tabId ? { tabId: options.tabId } : {}),
      labels,
      env: spec.env,
    })
  }

  async focusTerminal(address: string): Promise<void> {
    if (this.isPlainSshMode()) {
      return
    }
    try {
      await this.executor(
        this.herdrAppBinPath(),
        ['do', 'agent.focus', '--terminal', address],
        this.rawEnv,
      )
    } catch {
      await this.executor(
        this.herdrAppBinPath(),
        ['do', 'pane.focus', '--terminal', address],
        this.rawEnv,
      )
    }
  }

  async getTerminalState(address: string): Promise<HerdrAgentState | undefined> {
    if (this.isPlainSshMode()) {
      return this.standaloneTerminals.get(address)?.status
    }
    try {
      const terminal = await this.getTerminal(address)
      return terminal.status
    } catch {
      const all = await this.listTerminals({ all: true })
      return all.find((item) => item.address === address)?.status
    }
  }

  async subscribeAgentStates(
    onEvent: (event: HerdrAgentStateEvent) => void | Promise<void>,
    options: {
      signal?: AbortSignal
      pollIntervalMs?: number
      labels?: Readonly<Record<string, string>>
    } = {},
  ): Promise<void> {
    if (this.isPlainSshMode()) {
      if (!options.signal || options.signal.aborted) {
        return
      }
      await new Promise<void>((resolveWait) => {
        options.signal?.addEventListener('abort', () => resolveWait(), { once: true })
      })
      return
    }

    const pollIntervalMs = options.pollIntervalMs ?? 500
    const lastSeen = new Map<string, HerdrAgentState>()

    while (!options.signal?.aborted) {
      const terminals = await this.listTerminals({
        all: true,
        ...(options.labels ? { labels: options.labels } : {}),
      })
      for (const terminal of terminals) {
        const previous = lastSeen.get(terminal.address)
        if (previous !== terminal.status) {
          lastSeen.set(terminal.address, terminal.status)
          await onEvent({
            type: 'agent.state',
            terminalAddress: terminal.address,
            state: terminal.status,
            ...(terminal.machine ? { machine: terminal.machine } : {}),
            ...(terminal.runId ? { runId: terminal.runId } : {}),
            ...(terminal.taskId ? { taskId: terminal.taskId } : {}),
            ...(terminal.taskKey ? { taskKey: terminal.taskKey } : {}),
            ...(terminal.statusMessage ? { reason: terminal.statusMessage } : {}),
            occurredAt: terminal.updatedAt ?? this.now().toISOString(),
          })
        }
      }

      if (options.signal?.aborted) {
        break
      }
      await delay(pollIntervalMs, options.signal)
    }
  }

  createAgentSpawner(options: HerdrAgentSpawnerOptions = {}): AgentSpawner {
    const pollIntervalMs = options.pollIntervalMs ?? 50
    return async (spec: AgentLaunchSpec): Promise<SpawnedAgentHandle> => {
      if (this.isPlainSshMode()) {
        const terminal = await this.createAgentTerminal(spec, {
          ...(options.machine ? { machine: options.machine } : {}),
          ...(options.spaceId ? { spaceId: options.spaceId } : {}),
          ...(options.tabId ? { tabId: options.tabId } : {}),
        })
        await options.onTerminalCreated?.(terminal, spec)

        const handle = await this.standaloneSpawner(spec)
        const role = spec.env['SUPERSONIC_ROLE']
        return {
          ...(handle.pid !== undefined ? { pid: handle.pid } : {}),
          waitForExit: async () => {
            const exit = await handle.waitForExit()
            const finalState: HerdrAgentState =
              exit.exitCode === 0 && !exit.signal ? 'done' : 'blocked'
            const reason =
              finalState === 'blocked'
                ? exit.signal
                  ? `Agent terminated by signal ${exit.signal}`
                  : `Agent exited with code ${String(exit.exitCode ?? 1)}`
                : undefined
            const occurredAt = this.now().toISOString()

            this.standaloneTerminals.set(terminal.address, {
              ...terminal,
              lifecycle: 'finished',
              status: finalState,
              exitCode: exit.exitCode ?? null,
              updatedAt: occurredAt,
            })

            this.emitOscStatus(finalState, {
              ...(terminal.taskKey ? { taskKey: terminal.taskKey } : {}),
              ...(role ? { role } : {}),
              ...(terminal.runId ? { runId: terminal.runId } : {}),
              ...(reason ? { reason } : {}),
            })

            await options.onStateChange?.({
              type: 'agent.state',
              terminalAddress: terminal.address,
              state: finalState,
              ...(terminal.runId ? { runId: terminal.runId } : {}),
              ...(terminal.taskId ? { taskId: terminal.taskId } : {}),
              ...(terminal.taskKey ? { taskKey: terminal.taskKey } : {}),
              ...(reason ? { reason } : {}),
              occurredAt,
            })

            return exit
          },
        }
      }

      const terminal = await this.createAgentTerminal(spec, {
        ...(options.machine ? { machine: options.machine } : {}),
        ...(options.spaceId ? { spaceId: options.spaceId } : {}),
        ...(options.tabId ? { tabId: options.tabId } : {}),
      })
      await options.onTerminalCreated?.(terminal, spec)

      return {
        waitForExit: async () => {
          let lastState: HerdrAgentState = terminal.status
          if (lastState === 'done') {
            return { exitCode: 0, signal: null }
          }
          if (lastState === 'blocked' || lastState === 'error') {
            return { exitCode: 1, signal: 'HC_BLOCKED' }
          }

          while (true) {
            await delay(pollIntervalMs)
            const current = await this.getTerminalState(terminal.address)
            if (current === undefined) {
              return { exitCode: 1, signal: 'HC_TERMINAL_GONE' }
            }

            if (current !== lastState) {
              lastState = current
              await options.onStateChange?.({
                type: 'agent.state',
                terminalAddress: terminal.address,
                state: current,
                ...(terminal.machine ? { machine: terminal.machine } : {}),
                ...(terminal.runId ? { runId: terminal.runId } : {}),
                ...(terminal.taskId ? { taskId: terminal.taskId } : {}),
                ...(terminal.taskKey ? { taskKey: terminal.taskKey } : {}),
                occurredAt: this.now().toISOString(),
              })
            }

            if (current === 'done') {
              return { exitCode: 0, signal: null }
            }
            if (current === 'blocked' || current === 'error') {
              return { exitCode: 1, signal: 'HC_BLOCKED' }
            }
          }
        },
      }
    }
  }

  private hcBinPath(): string {
    return this.runtimeEnv.hcBin ?? 'hc'
  }

  private herdrAppBinPath(): string {
    return this.runtimeEnv.herdrAppBin ?? 'herdr-app'
  }

  private async execHcJson(args: readonly string[]): Promise<unknown> {
    const { stdout } = await this.executor(this.hcBinPath(), args, this.rawEnv)
    const trimmed = stdout.trim()
    if (!trimmed) {
      throw new Error(`hc ${args.join(' ')} returned empty output.`)
    }
    return JSON.parse(trimmed)
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveDelay) => {
    if (signal?.aborted) {
      resolveDelay()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolveDelay()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolveDelay()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
