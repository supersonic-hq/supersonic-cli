import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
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
import { z } from 'zod'
import {
  HerdrAgentStateEventSchema,
  HerdrPaneInfoSchema,
  HerdrSocketResponseSchema,
  hasHerdrHostRuntime,
  isPlainSshFallback,
  resolveHerdrEnvironment,
  resolveHerdrRemoteTarget,
  resolveHerdrRuntimeMode,
  type HerdrAgentState,
  type HerdrAgentStateEvent,
  type HerdrPaneInfo,
  type HerdrPanePlacement,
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
  binPath?: string
  socketPath?: string
  machine?: string
  remoteHost?: string
  via?: string
  platform?: NodeJS.Platform
  executor?: HerdrCommandExecutor
  standaloneSpawner?: AgentSpawner
  oscOutput?: { write: (chunk: string) => unknown }
  socketTimeoutMs?: number
  now?: () => Date
}

export interface CreateAgentPaneOptions extends HerdrRemoteTarget {
  title?: string
  placement?: HerdrPanePlacement
}

export interface HerdrAgentSpawnerOptions extends HerdrRemoteTarget {
  placement?: HerdrPanePlacement
  pollIntervalMs?: number
  onPaneCreated?: (pane: HerdrPaneInfo, spec: AgentLaunchSpec) => void | Promise<void>
  onStateChange?: (event: HerdrAgentStateEvent) => void | Promise<void>
}

const PaneListResponseSchema = z.object({
  panes: z.array(HerdrPaneInfoSchema),
})

const PaneCreateResponseSchema = z.union([
  HerdrPaneInfoSchema,
  z.object({
    pane: HerdrPaneInfoSchema,
  }),
])

async function defaultCommandExecutor(
  binPath: string,
  args: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): Promise<HerdrCommandResult> {
  const result = await execFileAsync(binPath, [...args], {
    env: env ? { ...process.env, ...env } : process.env,
    encoding: 'utf8',
  })
  return {
    stdout: result.stdout,
    stderr: result.stderr,
  }
}

export function sendHerdrSocketRequest(
  socketPath: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 5_000,
): Promise<unknown> {
  return new Promise((resolvePromise, rejectPromise) => {
    const id = randomUUID()
    const socket = createConnection(socketPath)
    let buffer = ''
    let settled = false

    const finish = (err: Error | null, value?: unknown) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (err) {
        rejectPromise(err)
      } else {
        resolvePromise(value)
      }
    }

    const timer = setTimeout(() => {
      finish(new Error(`Herdr socket request "${method}" timed out after ${String(timeoutMs)}ms`))
    }, timeoutMs)

    socket.once('error', (err) => {
      finish(err instanceof Error ? err : new Error(String(err)))
    })

    socket.once('connect', () => {
      const payload = `${JSON.stringify({ id, method, params })}\n`
      socket.write(payload)
    })

    socket.on('data', (chunk: Buffer | string) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      const newlineIdx = buffer.indexOf('\n')
      if (newlineIdx === -1) {
        return
      }
      const line = buffer.slice(0, newlineIdx).trim()
      if (!line) {
        return
      }
      try {
        const parsedJson: unknown = JSON.parse(line)
        const response = HerdrSocketResponseSchema.parse(parsedJson)
        if (!response.ok) {
          finish(new Error(response.error ?? `Herdr socket error for "${method}"`))
          return
        }
        finish(null, response.result)
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)))
      }
    })

    socket.once('end', () => {
      if (!settled) {
        finish(new Error(`Herdr socket closed before responding to "${method}"`))
      }
    })
  })
}

export class HerdrHostDriver {
  private readonly rawEnv: Readonly<Record<string, string | undefined>>
  private readonly platform: NodeJS.Platform
  private readonly runtimeEnv: HerdrRuntimeEnv
  private readonly executor: HerdrCommandExecutor
  private readonly standaloneSpawner: AgentSpawner
  private readonly oscOutput: { write: (chunk: string) => unknown }
  private readonly socketTimeoutMs: number
  private readonly now: () => Date
  private readonly standalonePanes = new Map<string, HerdrPaneInfo>()

  constructor(options: HerdrHostDriverOptions = {}) {
    this.rawEnv = options.env ?? process.env
    this.platform = options.platform ?? process.platform
    const resolved = resolveHerdrEnvironment(this.rawEnv)
    const binPath = options.binPath?.trim() || resolved.binPath
    const socketPath = options.socketPath?.trim() || resolved.socketPath
    const machine = options.machine?.trim() || resolved.machine
    const remoteHost = options.remoteHost?.trim() || resolved.remoteHost
    const via = options.via?.trim() || resolved.via
    this.runtimeEnv = {
      ...resolved,
      ...(binPath ? { binPath } : {}),
      ...(socketPath ? { socketPath } : {}),
      ...(machine ? { machine } : {}),
      ...(remoteHost ? { remoteHost } : {}),
      ...(via ? { via } : {}),
    }
    this.executor = options.executor ?? defaultCommandExecutor
    this.standaloneSpawner = options.standaloneSpawner ?? defaultAgentSpawner
    this.oscOutput = options.oscOutput ?? process.stdout
    this.socketTimeoutMs = options.socketTimeoutMs ?? 5_000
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
    return hasHerdrHostRuntime(this.runtimeEnv)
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

  async openCockpitPane(
    placement: HerdrPanePlacement = 'split',
    command: readonly string[] = ['supersonic', 'tui'],
    cwd: string = process.cwd(),
    remoteOverride?: HerdrRemoteTarget,
  ): Promise<HerdrPaneInfo> {
    const title =
      placement === 'popup'
        ? 'Supersonic Quick Cockpit'
        : placement === 'tab'
          ? 'Supersonic Cockpit'
          : 'Supersonic'

    if (this.isPlainSshMode()) {
      const pane: HerdrPaneInfo = {
        paneId: this.runtimeEnv.paneId ?? 'ssh-standalone-cockpit',
        title,
        cwd,
        placement,
        state: 'idle',
        updatedAt: this.now().toISOString(),
      }
      this.standalonePanes.set(pane.paneId, pane)
      this.emitOscStatus('idle')
      return pane
    }

    const remoteTarget = this.getRemoteTarget(remoteOverride)
    return this.openPane({
      title,
      placement,
      cwd,
      command: [...command],
      env: {},
      ...remoteTarget,
    })
  }

  async createAgentPane(
    spec: AgentLaunchSpec,
    options: CreateAgentPaneOptions = {},
  ): Promise<HerdrPaneInfo> {
    const runId = spec.env['SUPERSONIC_RUN_ID']
    if (!runId) {
      throw new Error('Agent launch spec must include SUPERSONIC_RUN_ID for per-pane isolation.')
    }

    const taskKey = spec.env['SUPERSONIC_TASK_KEY']
    const taskId = spec.env['SUPERSONIC_TASK_ID']
    const role = spec.env['SUPERSONIC_ROLE']
    const title =
      options.title ?? (taskKey ? `Supersonic: ${taskKey}` : `Supersonic: ${spec.agent}`)
    const placement = options.placement ?? 'split'

    if (this.isPlainSshMode()) {
      const pane: HerdrPaneInfo = {
        paneId: this.runtimeEnv.paneId ?? `ssh-pane-${randomUUID()}`,
        title,
        cwd: spec.cwd,
        placement,
        state: 'working',
        runId,
        ...(taskId ? { taskId } : {}),
        ...(taskKey ? { taskKey } : {}),
        ...(role ? { role } : {}),
        worktreePath: spec.cwd,
        updatedAt: this.now().toISOString(),
      }
      this.standalonePanes.set(pane.paneId, pane)
      this.emitOscStatus('working', {
        ...(taskKey ? { taskKey } : {}),
        ...(role ? { role } : {}),
        runId,
      })
      return pane
    }

    const remoteTarget = this.getRemoteTarget(options)
    const pane = await this.openPane({
      title,
      placement,
      cwd: spec.cwd,
      command: [spec.command, ...spec.args],
      env: { ...spec.env },
      runId,
      ...(taskId ? { taskId } : {}),
      ...(taskKey ? { taskKey } : {}),
      ...remoteTarget,
    })

    return {
      ...pane,
      runId: pane.runId ?? runId,
      ...(taskId && !pane.taskId ? { taskId } : {}),
      ...(taskKey && !pane.taskKey ? { taskKey } : {}),
      ...(remoteTarget.machine && !pane.machine ? { machine: remoteTarget.machine } : {}),
      ...(remoteTarget.remoteHost && !pane.remoteHost
        ? { remoteHost: remoteTarget.remoteHost }
        : {}),
      ...(remoteTarget.via && !pane.via ? { via: remoteTarget.via } : {}),
    }
  }

  async focusPane(paneId: string): Promise<void> {
    if (this.runtimeEnv.socketPath) {
      await sendHerdrSocketRequest(
        this.runtimeEnv.socketPath,
        'pane.focus',
        { paneId },
        this.socketTimeoutMs,
      )
      return
    }

    if (this.isPlainSshMode()) {
      return
    }

    const binPath = this.requireBinPath()
    await this.executor(binPath, ['plugin', 'pane', 'focus', paneId])
  }

  async listPanes(): Promise<HerdrPaneInfo[]> {
    if (this.runtimeEnv.socketPath) {
      const result = await sendHerdrSocketRequest(
        this.runtimeEnv.socketPath,
        'pane.list',
        {},
        this.socketTimeoutMs,
      )
      return parsePaneList(result)
    }

    if (this.isPlainSshMode()) {
      return [...this.standalonePanes.values()]
    }

    const binPath = this.requireBinPath()
    const { stdout } = await this.executor(binPath, ['plugin', 'pane', 'list', '--json'])
    const trimmed = stdout.trim()
    if (!trimmed) {
      return []
    }
    const parsed: unknown = JSON.parse(trimmed)
    return parsePaneList(parsed)
  }

  async getPaneState(paneId: string): Promise<HerdrAgentState | undefined> {
    const panes = await this.listPanes()
    return panes.find((pane) => pane.paneId === paneId)?.state
  }

  async subscribeAgentStates(
    onEvent: (event: HerdrAgentStateEvent) => void | Promise<void>,
    options: { signal?: AbortSignal; pollIntervalMs?: number } = {},
  ): Promise<void> {
    if (this.runtimeEnv.socketPath) {
      await this.streamSocketAgentStates(this.runtimeEnv.socketPath, onEvent, options.signal)
      return
    }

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
      const panes = await this.listPanes()
      for (const pane of panes) {
        const previous = lastSeen.get(pane.paneId)
        if (previous !== pane.state) {
          lastSeen.set(pane.paneId, pane.state)
          await onEvent({
            type: 'agent.state',
            paneId: pane.paneId,
            state: pane.state,
            ...(pane.runId ? { runId: pane.runId } : {}),
            ...(pane.taskId ? { taskId: pane.taskId } : {}),
            ...(pane.taskKey ? { taskKey: pane.taskKey } : {}),
            occurredAt: pane.updatedAt ?? this.now().toISOString(),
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
        const pane = await this.createAgentPane(spec, {
          ...(options.placement ? { placement: options.placement } : {}),
          ...(options.machine ? { machine: options.machine } : {}),
          ...(options.remoteHost ? { remoteHost: options.remoteHost } : {}),
          ...(options.via ? { via: options.via } : {}),
        })
        await options.onPaneCreated?.(pane, spec)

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

            this.standalonePanes.set(pane.paneId, {
              ...pane,
              state: finalState,
              updatedAt: occurredAt,
            })

            this.emitOscStatus(finalState, {
              ...(pane.taskKey ? { taskKey: pane.taskKey } : {}),
              ...(role ? { role } : {}),
              ...(pane.runId ? { runId: pane.runId } : {}),
              ...(reason ? { reason } : {}),
            })

            await options.onStateChange?.({
              type: 'agent.state',
              paneId: pane.paneId,
              state: finalState,
              ...(pane.runId ? { runId: pane.runId } : {}),
              ...(pane.taskId ? { taskId: pane.taskId } : {}),
              ...(pane.taskKey ? { taskKey: pane.taskKey } : {}),
              ...(reason ? { reason } : {}),
              occurredAt,
            })

            return exit
          },
        }
      }

      const pane = await this.createAgentPane(spec, {
        ...(options.placement ? { placement: options.placement } : {}),
        ...(options.machine ? { machine: options.machine } : {}),
        ...(options.remoteHost ? { remoteHost: options.remoteHost } : {}),
        ...(options.via ? { via: options.via } : {}),
      })
      await options.onPaneCreated?.(pane, spec)

      return {
        waitForExit: async () => {
          let lastState: HerdrAgentState = pane.state
          if (lastState === 'done') {
            return { exitCode: 0, signal: null }
          }
          if (lastState === 'blocked') {
            return { exitCode: 1, signal: 'HERDR_BLOCKED' }
          }

          while (true) {
            await delay(pollIntervalMs)
            const current = await this.getPaneState(pane.paneId)
            if (current === undefined) {
              return { exitCode: 1, signal: 'HERDR_PANE_CLOSED' }
            }

            if (current !== lastState) {
              lastState = current
              await options.onStateChange?.({
                type: 'agent.state',
                paneId: pane.paneId,
                state: current,
                ...(pane.runId ? { runId: pane.runId } : {}),
                ...(pane.taskId ? { taskId: pane.taskId } : {}),
                ...(pane.taskKey ? { taskKey: pane.taskKey } : {}),
                occurredAt: this.now().toISOString(),
              })
            }

            if (current === 'done') {
              return { exitCode: 0, signal: null }
            }
            if (current === 'blocked') {
              return { exitCode: 1, signal: 'HERDR_BLOCKED' }
            }
          }
        },
      }
    }
  }

  private async openPane(params: {
    title: string
    placement: HerdrPanePlacement
    cwd: string
    command: string[]
    env: Record<string, string>
    runId?: string
    taskId?: string
    taskKey?: string
    machine?: string
    remoteHost?: string
    via?: string
  }): Promise<HerdrPaneInfo> {
    const remoteTarget = this.getRemoteTarget(params)
    const socketParams: Record<string, unknown> = {
      title: params.title,
      placement: params.placement,
      cwd: params.cwd,
      command: params.command,
      env: params.env,
      ...(params.runId ? { runId: params.runId } : {}),
      ...(params.taskId ? { taskId: params.taskId } : {}),
      ...(params.taskKey ? { taskKey: params.taskKey } : {}),
      ...(remoteTarget.machine ? { machine: remoteTarget.machine } : {}),
      ...(remoteTarget.remoteHost ? { remoteHost: remoteTarget.remoteHost } : {}),
      ...(remoteTarget.via ? { via: remoteTarget.via } : {}),
    }

    if (this.runtimeEnv.socketPath) {
      const result = await sendHerdrSocketRequest(
        this.runtimeEnv.socketPath,
        'pane.create',
        socketParams,
        this.socketTimeoutMs,
      )
      return parseCreatedPane(result, { ...params, ...remoteTarget })
    }

    const binPath = this.requireBinPath()
    const args: string[] = [
      'plugin',
      'pane',
      'open',
      '--placement',
      params.placement,
      '--title',
      params.title,
      '--cwd',
      params.cwd,
    ]

    const machineArg = remoteTarget.machine ?? remoteTarget.remoteHost
    if (machineArg) {
      args.push('--machine', machineArg)
    }
    if (remoteTarget.via) {
      args.push('--via', remoteTarget.via)
    }

    args.push('--json')

    for (const [key, value] of Object.entries(params.env)) {
      args.push('--env', `${key}=${value}`)
    }
    args.push('--', ...params.command)

    const { stdout } = await this.executor(binPath, args)
    const trimmed = stdout.trim()
    if (!trimmed) {
      throw new Error('Herdr CLI did not return pane metadata.')
    }
    const parsed: unknown = JSON.parse(trimmed)
    return parseCreatedPane(parsed, { ...params, ...remoteTarget })
  }

  private requireBinPath(): string {
    if (!this.runtimeEnv.binPath) {
      throw new Error(
        'Herdr runtime not detected: neither HERDR_SOCKET_PATH nor HERDR_BIN_PATH is set.',
      )
    }
    return this.runtimeEnv.binPath
  }

  private streamSocketAgentStates(
    socketPath: string,
    onEvent: (event: HerdrAgentStateEvent) => void | Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    return new Promise((resolveStream, rejectStream) => {
      if (signal?.aborted) {
        resolveStream()
        return
      }

      const socket = createConnection(socketPath)
      let buffer = ''
      let settled = false
      const pending: Promise<void>[] = []

      const finish = (err?: Error) => {
        if (settled) {
          return
        }
        settled = true
        signal?.removeEventListener('abort', onAbort)
        socket.destroy()
        void Promise.allSettled(pending).then(() => {
          if (err) {
            rejectStream(err)
          } else {
            resolveStream()
          }
        })
      }

      const onAbort = () => {
        finish()
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      socket.once('error', (err) => {
        finish(err instanceof Error ? err : new Error(String(err)))
      })

      socket.once('connect', () => {
        const req = `${JSON.stringify({ id: randomUUID(), method: 'agent.states.subscribe', params: {} })}\n`
        socket.write(req)
      })

      socket.on('data', (chunk: Buffer | string) => {
        buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        let newlineIdx = buffer.indexOf('\n')
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx).trim()
          buffer = buffer.slice(newlineIdx + 1)
          if (line) {
            try {
              const parsedJson: unknown = JSON.parse(line)
              const event = HerdrAgentStateEventSchema.safeParse(parsedJson)
              if (event.success) {
                pending.push(Promise.resolve(onEvent(event.data)))
              }
            } catch {
              // Ignore malformed lines in stream
            }
          }
          newlineIdx = buffer.indexOf('\n')
        }
      })

      socket.once('end', () => {
        finish()
      })
    })
  }
}

function parsePaneList(raw: unknown): HerdrPaneInfo[] {
  if (Array.isArray(raw)) {
    return z.array(HerdrPaneInfoSchema).parse(raw)
  }
  return PaneListResponseSchema.parse(raw).panes
}

function parseCreatedPane(
  raw: unknown,
  fallback: {
    title: string
    cwd: string
    placement: HerdrPanePlacement
    runId?: string
    machine?: string
    remoteHost?: string
    via?: string
  },
): HerdrPaneInfo {
  const parsed = PaneCreateResponseSchema.safeParse(raw)
  if (parsed.success) {
    const pane = 'pane' in parsed.data ? parsed.data.pane : parsed.data
    return {
      ...pane,
      ...(fallback.machine && !pane.machine ? { machine: fallback.machine } : {}),
      ...(fallback.remoteHost && !pane.remoteHost ? { remoteHost: fallback.remoteHost } : {}),
      ...(fallback.via && !pane.via ? { via: fallback.via } : {}),
    }
  }
  const idOnly = z.object({ paneId: z.string().min(1) }).parse(raw)
  return {
    paneId: idOnly.paneId,
    title: fallback.title,
    cwd: fallback.cwd,
    placement: fallback.placement,
    state: 'working',
    ...(fallback.runId ? { runId: fallback.runId } : {}),
    ...(fallback.machine ? { machine: fallback.machine } : {}),
    ...(fallback.remoteHost ? { remoteHost: fallback.remoteHost } : {}),
    ...(fallback.via ? { via: fallback.via } : {}),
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
