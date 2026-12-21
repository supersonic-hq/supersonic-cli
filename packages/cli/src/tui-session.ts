import { spawn } from 'node:child_process'
import { join } from 'node:path'
import type { EventEmitter } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import {
  AutonomousQueueRunner,
  SUPERSONIC_VERSION,
  deriveCockpitOsc7501State,
  detectColorDepth,
  emitOsc7501,
  encodeOsc7501,
  formatTerminalLinkLine,
  handleCockpitKey,
  launchTaskFromCockpit,
  loadUpdateState,
  loadUserConfig,
  openWebUrl,
  parseCockpitKeys,
  renderCockpit,
  resolvePassiveUpdateNotice,
  subscribeSep3415Events,
  updateCockpitSnapshot,
  type AgentLaunchSpec,
  type AgentSpawner,
  type CockpitState,
  type InstallChannel,
  type McpClient,
  type OpenWebUrlResult,
  type TerminalEnvironment,
  type WebOpenerCommandRunner,
  type WorktreeProvider,
} from '@supersonic/core'

export const ENTER_ALT_SCREEN = '\u001b[?1049h'
export const LEAVE_ALT_SCREEN = '\u001b[?1049l'
export const HIDE_CURSOR = '\u001b[?25l'
export const SHOW_CURSOR = '\u001b[?25h'
export const CLEAR_HOME = '\u001b[2J\u001b[H'

export type TtyReadable = Readable & {
  isTTY?: boolean
  isRaw?: boolean
  setRawMode?: (mode: boolean) => unknown
  resume?: () => unknown
  pause?: () => unknown
}

export type TtyWritable = Writable & {
  isTTY?: boolean
  columns?: number
  rows?: number
}

export interface BackgroundChildProcess {
  readonly pid?: number | undefined
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown
  once(event: 'error', listener: (err: Error) => void): unknown
}

export type BackgroundSpawnFn = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: 'ignore' },
) => BackgroundChildProcess

export interface InteractiveTuiSessionOptions {
  initialState: CockpitState
  client: McpClient
  endpoint: string
  token: string
  projectId: string
  boardId: string
  cwd: string
  configDir: string
  homeDir?: string
  worktreeBootstrap?: string
  env: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  environment: TerminalEnvironment
  emitOscStatus: boolean
  input: TtyReadable
  output: TtyWritable
  openBrowser?: (url: string) => void | Promise<void>
  runOpenerCommand?: WebOpenerCommandRunner
  worktreeProvider?: WorktreeProvider
  spawner?: AgentSpawner
  spawnProcess?: BackgroundSpawnFn
  signal?: AbortSignal
  signalTarget?: Pick<EventEmitter, 'on' | 'off'>
  onBeforeLoop?: () => void | Promise<void>
  updateChannel?: InstallChannel
  autoUpdateAllowed?: boolean
  currentVersion?: string
}

export function createTuiBackgroundSpawner(spawnFn: BackgroundSpawnFn = spawn): AgentSpawner {
  return (spec: AgentLaunchSpec) => {
    const child = spawnFn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      stdio: 'ignore',
    })

    const exitPromise = new Promise<{ exitCode: number | null; signal?: string | null }>(
      (resolveExit) => {
        child.once('exit', (code, sig) => {
          resolveExit({ exitCode: code, signal: sig })
        })
        child.once('error', () => {
          resolveExit({ exitCode: 1, signal: null })
        })
      },
    )

    return {
      ...(child.pid !== undefined ? { pid: child.pid } : {}),
      waitForExit: () => exitPromise,
    }
  }
}

export function readViewportSize(output: TtyWritable): { width: number; height: number } {
  const width =
    typeof output.columns === 'number' && Number.isFinite(output.columns) && output.columns > 0
      ? output.columns
      : 90
  const height =
    typeof output.rows === 'number' && Number.isFinite(output.rows) && output.rows > 0
      ? output.rows
      : 28
  return { width, height }
}

export async function runInteractiveTuiSession(
  options: InteractiveTuiSessionOptions,
): Promise<void> {
  const {
    client,
    endpoint,
    token,
    projectId,
    boardId,
    cwd,
    configDir,
    homeDir,
    worktreeBootstrap,
    env,
    platform = process.platform,
    environment,
    emitOscStatus,
    input,
    output,
    openBrowser,
    runOpenerCommand,
    worktreeProvider,
    spawner,
    signal,
  } = options

  const signalTarget = options.signalTarget ?? process
  const effectiveSpawner: AgentSpawner = spawner ?? createTuiBackgroundSpawner(options.spawnProcess)
  const isRawCapable = Boolean(input.isTTY && typeof input.setRawMode === 'function')
  const isOutputTty = Boolean(output.isTTY)
  const useAltScreen = isRawCapable || isOutputTty
  const colorDepth = detectColorDepth({ env, isTTY: useAltScreen })
  const useHyperlink = environment.isHeadless || isOutputTty

  const initialUserConfig = loadUserConfig(configDir)
  let state: CockpitState = {
    ...options.initialState,
    runnerConfigured: Object.keys(initialUserConfig.runner.roles).length > 0,
  }

  let lastOscSequence = ''
  const syncOsc7501 = () => {
    if (!emitOscStatus) {
      return
    }
    const derived = deriveCockpitOsc7501State(state)
    const seq = encodeOsc7501(derived.state, derived.meta)
    if (seq !== lastOscSequence) {
      lastOscSequence = seq
      output.write(seq)
    }
  }

  const controller = new AbortController()
  let activeRunnerAbort: AbortController | null = null
  let activeRunnerTask: Promise<void> | null = null
  let refreshInFlight = false
  let enteredAltScreen = false
  let enabledRawMode = false
  let cleanedUp = false

  const refreshPassiveUpdateNotice = (current: CockpitState): CockpitState => {
    if (!options.autoUpdateAllowed || !options.updateChannel) {
      return current
    }
    const cached = loadUpdateState(configDir)
    const nextNotice = resolvePassiveUpdateNotice({
      state: cached,
      currentVersion: options.currentVersion ?? SUPERSONIC_VERSION,
      channel: options.updateChannel,
    })
    if (
      current.updateNotice?.kind === nextNotice?.kind &&
      current.updateNotice?.version === nextNotice?.version
    ) {
      return current
    }
    return {
      ...current,
      updateNotice: nextNotice,
    }
  }

  const redraw = () => {
    if (cleanedUp) {
      return
    }
    const { width, height } = readViewportSize(output)
    const frame = renderCockpit(state, {
      width,
      height,
      color: colorDepth,
      hyperlink: useHyperlink,
      interactive: true,
    })
    output.write(`${CLEAR_HOME}${frame}`)
    syncOsc7501()
  }

  const stopActiveRunner = () => {
    if (activeRunnerAbort) {
      const abortCtrl = activeRunnerAbort
      activeRunnerAbort = null
      abortCtrl.abort()
    }
  }

  const onExternalAbort = () => {
    controller.abort()
  }
  const onTerminateSignal = () => {
    controller.abort()
  }
  const onResize = () => {
    redraw()
  }

  const cleanup = () => {
    if (cleanedUp) {
      return
    }
    cleanedUp = true
    stopActiveRunner()
    controller.abort()
    signal?.removeEventListener('abort', onExternalAbort)
    signalTarget.off('SIGINT', onTerminateSignal)
    signalTarget.off('SIGTERM', onTerminateSignal)
    output.off('resize', onResize)

    if (enteredAltScreen) {
      enteredAltScreen = false
      try {
        output.write(`${SHOW_CURSOR}${LEAVE_ALT_SCREEN}`)
      } catch {
        // Ignore write errors during terminal teardown
      }
    }
    if (enabledRawMode) {
      enabledRawMode = false
      try {
        input.setRawMode?.(false)
      } catch {
        // Ignore raw-mode restore errors on already-closed TTY
      }
      try {
        input.pause?.()
      } catch {
        // Ignore pause errors during teardown
      }
    }
  }

  const triggerRefresh = () => {
    if (refreshInFlight || controller.signal.aborted) {
      return
    }
    refreshInFlight = true
    void client
      .openBoard(projectId, boardId, controller.signal)
      .then((updated) => {
        if (controller.signal.aborted) {
          return
        }
        state = {
          ...updateCockpitSnapshot(state, updated),
          statusMessage: `Board refreshed (${String(updated.tasks.length)} ${updated.tasks.length === 1 ? 'task' : 'tasks'}).`,
        }
        redraw()
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) {
          return
        }
        const msg = err instanceof Error ? err.message : String(err)
        state = { ...state, statusMessage: `Refresh failed: ${msg}` }
        redraw()
      })
      .finally(() => {
        refreshInFlight = false
      })
  }

  const triggerRunnerToggle = (requestedEnable: boolean) => {
    if (!requestedEnable || activeRunnerAbort) {
      stopActiveRunner()
      state = {
        ...state,
        runnerEnabled: false,
        statusMessage: 'Autonomous queue runner stopped.',
      }
      redraw()
      return
    }

    const latestConfig = loadUserConfig(configDir)
    const roleNames = Object.keys(latestConfig.runner.roles)
    if (roleNames.length === 0) {
      const configPath = join(configDir, 'config.json')
      state = {
        ...state,
        runnerConfigured: false,
        runnerEnabled: false,
        statusMessage: `Runner unconfigured: run "supersonic runner" or add runner.roles to config.json (${configPath}).`,
      }
      redraw()
      return
    }

    const runnerAbort = new AbortController()
    activeRunnerAbort = runnerAbort
    const runner = new AutonomousQueueRunner({
      endpoint,
      token,
      projectId,
      boardId,
      repoRoot: cwd,
      ...(homeDir ? { homeDir } : {}),
      roles: latestConfig.runner.roles,
      cooldownMs: latestConfig.runner.cooldown_ms,
      ...(worktreeBootstrap ? { worktreeBootstrap } : {}),
      customTemplates: latestConfig.custom_templates,
      ...(worktreeProvider ? { worktreeProvider } : {}),
      spawner: effectiveSpawner,
      onLog: (msg) => {
        if (controller.signal.aborted) {
          return
        }
        state = { ...state, statusMessage: `Runner: ${msg}` }
        redraw()
      },
      ...(emitOscStatus
        ? {
            onStatusChange: (status, meta) => {
              if (!cleanedUp) {
                lastOscSequence = emitOsc7501(output, status, meta)
              }
            },
          }
        : {}),
    })

    state = {
      ...state,
      runnerConfigured: true,
      runnerEnabled: true,
      statusMessage: `Autonomous queue runner started (${roleNames.join(', ')}).`,
    }
    redraw()

    const task = runner
      .run(runnerAbort.signal)
      .then(() => {
        if (activeRunnerAbort === runnerAbort) {
          activeRunnerAbort = null
          if (!controller.signal.aborted) {
            state = {
              ...state,
              runnerEnabled: false,
              statusMessage: 'Autonomous queue runner stopped.',
            }
            redraw()
          }
        }
      })
      .catch((err: unknown) => {
        if (activeRunnerAbort === runnerAbort) {
          activeRunnerAbort = null
          if (!controller.signal.aborted) {
            const msg = err instanceof Error ? err.message : String(err)
            state = {
              ...state,
              runnerEnabled: false,
              statusMessage: `Runner error: ${msg}`,
            }
            redraw()
          }
        }
      })
    activeRunnerTask = task
  }

  let eventsTask: Promise<unknown> | null = null

  try {
    signal?.addEventListener('abort', onExternalAbort, { once: true })
    signalTarget.on('SIGINT', onTerminateSignal)
    signalTarget.on('SIGTERM', onTerminateSignal)
    output.on('resize', onResize)

    if (useAltScreen) {
      output.write(`${ENTER_ALT_SCREEN}${HIDE_CURSOR}`)
      enteredAltScreen = true
    }

    if (isRawCapable) {
      input.setRawMode!(true)
      enabledRawMode = true
      input.resume?.()
    }

    redraw()

    if (options.onBeforeLoop) {
      await options.onBeforeLoop()
    }

    eventsTask = subscribeSep3415Events({
      endpoint,
      token,
      events: ['board.updated', 'task.claimable', 'task.human_gated'],
      arguments: { project_id: projectId, board_id: boardId },
      signal: controller.signal,
      onOpen: ({ mode }) => {
        if (controller.signal.aborted) {
          return
        }
        state = { ...state, connectionMode: mode }
        redraw()
      },
      onEvent: async () => {
        const updated = await client.openBoard(projectId, boardId, controller.signal)
        if (controller.signal.aborted) {
          return
        }
        state = refreshPassiveUpdateNotice(updateCockpitSnapshot(state, updated))
        redraw()
      },
      onFallbackTick: async () => {
        const updated = await client.openBoard(projectId, boardId, controller.signal)
        if (controller.signal.aborted) {
          return
        }
        state = refreshPassiveUpdateNotice(updateCockpitSnapshot(state, updated))
        redraw()
      },
      onRevoked: () => {
        state = { ...state, connectionMode: 'revoked', statusMessage: 'Access revoked.' }
        redraw()
        controller.abort()
      },
    }).catch(() => {})

    await new Promise<void>((resolveLoop, rejectLoop) => {
      const detachInput = () => {
        input.off('data', onData)
        input.off('error', onInputError)
      }

      const onInputError = (err: Error) => {
        detachInput()
        rejectLoop(err)
        controller.abort()
      }

      const onData = (chunk: Buffer | string) => {
        const raw = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        const keys = parseCockpitKeys(raw)
        const { height } = readViewportSize(output)
        const pageSize = Math.max(1, height - 8)

        for (const key of keys) {
          const next = handleCockpitKey(state, key, { pageSize })
          state = next.state

          if (next.action.type === 'quit') {
            if (emitOscStatus) {
              emitOsc7501(output, 'done')
            }
            detachInput()
            controller.abort()
            resolveLoop()
            return
          }

          if (next.action.type === 'refresh') {
            redraw()
            triggerRefresh()
            continue
          }

          if (next.action.type === 'toggle_runner') {
            triggerRunnerToggle(next.action.enabled)
            continue
          }

          if (next.action.type === 'open_link') {
            const { url, task } = next.action
            const latestConfig = loadUserConfig(configDir)
            const formatOpenedStatus = (res: OpenWebUrlResult): string => {
              if (!res.opened) {
                const linkText = useHyperlink
                  ? formatTerminalLinkLine(res.url, task.key)
                  : `${task.key} (${res.url})`
                return `Open in browser: ${linkText}`
              }
              if (res.method === 'orca') {
                return `Opened ${task.key} in Orca browser: ${res.url}`
              }
              if (res.method === 'rex') {
                return `Opened ${task.key} via Rex: ${res.url}`
              }
              if (res.method === 'web_opener' && res.command) {
                return `Opened ${task.key} via ${res.command}: ${res.url}`
              }
              return `Opened ${task.key}: ${res.url}`
            }

            void openWebUrl(url, {
              env,
              platform,
              environment,
              isTty: useHyperlink,
              label: task.key,
              ...(latestConfig.web_opener ? { webOpener: latestConfig.web_opener } : {}),
              ...(runOpenerCommand ? { runCommand: runOpenerCommand } : {}),
              ...(openBrowser ? { openSystemBrowser: openBrowser } : {}),
            })
              .then((res) => {
                if (controller.signal.aborted) {
                  return
                }
                state = {
                  ...state,
                  statusMessage: formatOpenedStatus(res),
                }
                redraw()
              })
              .catch((err: unknown) => {
                if (controller.signal.aborted) {
                  return
                }
                const msg = err instanceof Error ? err.message : String(err)
                state = { ...state, statusMessage: `Open failed: ${msg}` }
                redraw()
              })
          } else if (next.action.type === 'launch') {
            if (emitOscStatus) {
              lastOscSequence = emitOsc7501(output, 'working', {
                taskKey: next.action.task.key,
                ...(next.action.task.role ? { role: next.action.task.role } : {}),
              })
            }
            const latestConfig = loadUserConfig(configDir)
            const defaultAgent = latestConfig.default_agent ?? 'claude-code'
            void launchTaskFromCockpit({
              client,
              projectId,
              boardId,
              task: next.action.task,
              agent: defaultAgent,
              repoRoot: cwd,
              ...(homeDir ? { homeDir } : {}),
              ...(worktreeBootstrap ? { worktreeBootstrap } : {}),
              customTemplates: latestConfig.custom_templates,
              ...(worktreeProvider ? { worktreeProvider } : {}),
              spawner: effectiveSpawner,
            })
              .then((res) => {
                if (controller.signal.aborted) {
                  return
                }
                state = {
                  ...state,
                  statusMessage: `Launched in ${res.worktreePath} (run ${res.runId})`,
                }
                redraw()
              })
              .catch((err: unknown) => {
                if (controller.signal.aborted) {
                  return
                }
                const msg = err instanceof Error ? err.message : String(err)
                state = { ...state, statusMessage: `Launch failed: ${msg}` }
                redraw()
              })
          }

          redraw()
        }
      }

      input.on('data', onData)
      input.once('error', onInputError)
      controller.signal.addEventListener(
        'abort',
        () => {
          detachInput()
          resolveLoop()
        },
        { once: true },
      )
    })
  } finally {
    cleanup()
    const pending: Promise<unknown>[] = []
    if (eventsTask) {
      pending.push(eventsTask)
    }
    if (activeRunnerTask) {
      pending.push(activeRunnerTask)
    }
    if (pending.length > 0) {
      await Promise.allSettled(pending)
    }
  }
}
