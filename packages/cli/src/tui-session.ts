import { spawn } from 'node:child_process'
import { join } from 'node:path'
import type { EventEmitter } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import {
  AutonomousQueueRunner,
  SUPERSONIC_VERSION,
  appendRunnerActivity,
  createHostNativeSpawner,
  deriveCockpitOsc7501State,
  detectColorDepth,
  emitOsc7501,
  encodeOsc7501,
  focusWorkerTarget,
  formatTerminalLinkLine,
  handleCockpitKey,
  launchTaskFromCockpit,
  loadUpdateState,
  loadUserConfig,
  openWebUrl,
  parseCockpitKeys,
  readWorkerLogTail,
  renderCockpit,
  resolvePassiveUpdateNotice,
  subscribeSep3415Events,
  updateCockpitSnapshot,
  type AgentLaunchSpec,
  type AgentSpawner,
  type CockpitRoleConcurrency,
  type CockpitState,
  type CockpitWorkerItem,
  type HostCommandExecutor,
  type InstallChannel,
  type McpClient,
  type OpenWebUrlResult,
  type SubscribeEventsOptions,
  type SupersonicUserConfig,
  type TerminalEnvironment,
  type WebOpenerCommandRunner,
  type WorktreeProvider,
} from '@supersonic/core'
import {
  isInteractiveTty,
  runRunnerSetupWizard,
  type BinaryInstalledChecker,
} from './runner-wizard'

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
  autoStartRunner?: boolean
  openBrowser?: (url: string) => void | Promise<void>
  runOpenerCommand?: WebOpenerCommandRunner
  worktreeProvider?: WorktreeProvider
  spawner?: AgentSpawner
  spawnProcess?: BackgroundSpawnFn
  hostExecutor?: HostCommandExecutor
  isBinaryInstalled?: BinaryInstalledChecker
  signal?: AbortSignal
  signalTarget?: Pick<EventEmitter, 'on' | 'off'>
  onBeforeLoop?: () => void | Promise<void>
  updateChannel?: InstallChannel
  autoUpdateAllowed?: boolean
  currentVersion?: string
  eventStreamOptions?: Partial<
    Pick<
      SubscribeEventsOptions,
      | 'heartbeatMs'
      | 'readTimeoutMs'
      | 'reconnectMinMs'
      | 'reconnectMaxMs'
      | 'reconnectJitterRatio'
      | 'maxConsecutiveStreamFailures'
      | 'streamUpgradeIntervalMs'
      | 'fallbackPollMs'
      | 'maxFallbackPolls'
    >
  >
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

function buildRoleSlots(
  config: SupersonicUserConfig,
  workers: readonly CockpitWorkerItem[],
): CockpitRoleConcurrency[] {
  return Object.entries(config.runner.roles).map(([role, cfg]) => ({
    role,
    agent: cfg.agent,
    active: workers.filter((w) => w.role === role && w.state === 'working').length,
    max: cfg.max_concurrency,
  }))
}

function formatWorkerExitSummary(workers: readonly CockpitWorkerItem[]): string {
  if (workers.length === 0) {
    return ''
  }
  const lines = [
    `Stopped claiming new tasks. ${String(workers.length)} in-flight ${workers.length === 1 ? 'worker remains' : 'workers remain'} running:`,
  ]
  for (const w of workers) {
    const targetDesc =
      w.host === 'herdr'
        ? `Herdr pane ${w.target}`
        : w.host === 'rex'
          ? `Rex block ${w.target}`
          : `log ${w.logPath ?? w.target}`
    lines.push(`  - ${w.taskKey} (${w.role} · ${w.agent}) → ${targetDesc}`)
  }
  return `${lines.join('\n')}\n`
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
  const controller = new AbortController()
  const effectiveSpawner: AgentSpawner =
    spawner ??
    (options.spawnProcess
      ? createTuiBackgroundSpawner(options.spawnProcess)
      : createHostNativeSpawner({
          repoRoot: cwd,
          env,
          stopPollingSignal: controller.signal,
          ...(options.hostExecutor ? { executor: options.hostExecutor } : {}),
        }))

  const isRawCapable = Boolean(input.isTTY && typeof input.setRawMode === 'function')
  const isOutputTty = Boolean(output.isTTY)
  const useAltScreen = isRawCapable || isOutputTty
  const colorDepth = detectColorDepth({ env, isTTY: useAltScreen })
  const useHyperlink = environment.isHeadless || isOutputTty

  const initialUserConfig = loadUserConfig(configDir)
  let state: CockpitState = {
    ...options.initialState,
    runnerConfigured: Object.keys(initialUserConfig.runner.roles).length > 0,
    roleSlots: buildRoleSlots(initialUserConfig, options.initialState.workers),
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

  let activeRunner: AutonomousQueueRunner | null = null
  let activeRunnerAbort: AbortController | null = null
  let activeRunnerTask: Promise<void> | null = null
  const manualWorkers = new Map<string, CockpitWorkerItem>()
  let refreshInFlight = false
  let refreshDirty = false
  let refreshReportStatus = false
  let wizardInProgress = false
  let enteredAltScreen = false
  let enabledRawMode = false
  let cleanedUp = false
  let remainingWorkersOnExit: CockpitWorkerItem[] = []

  const syncWorkersState = (configOverride?: SupersonicUserConfig) => {
    const cfg = configOverride ?? loadUserConfig(configDir)
    const runnerWorkers: CockpitWorkerItem[] = (activeRunner?.getActiveSlots() ?? []).map(
      (slot) => ({
        taskId: slot.taskId,
        taskKey: slot.taskKey,
        role: slot.role,
        agent: slot.agent,
        runId: slot.runId,
        worktreePath: slot.worktreePath,
        state: 'working',
        host: slot.target?.host ?? 'standalone',
        target: slot.target?.target ?? slot.worktreePath,
        ...(slot.target?.logPath ? { logPath: slot.target.logPath } : {}),
        ...(slot.target?.sessionId ? { sessionId: slot.target.sessionId } : {}),
        startedAt: slot.startedAt,
      }),
    )

    const seenTaskIds = new Set(runnerWorkers.map((w) => w.taskId))
    const mergedWorkers = [...runnerWorkers]
    for (const mw of manualWorkers.values()) {
      if (!seenTaskIds.has(mw.taskId)) {
        mergedWorkers.push(mw)
      }
    }

    const pausedRoles = activeRunner?.getPausedRoles() ?? state.pausedRoles
    const roleSlots = buildRoleSlots(cfg, mergedWorkers)

    let activeWorkerLog = state.activeWorkerLog ?? null
    if (activeWorkerLog) {
      activeWorkerLog = {
        ...activeWorkerLog,
        lines: readWorkerLogTail(activeWorkerLog.logPath),
      }
    }

    state = {
      ...state,
      runnerConfigured: Object.keys(cfg.runner.roles).length > 0,
      workers: mergedWorkers,
      pausedRoles,
      roleSlots,
      activeWorkerLog,
    }
  }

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
    if (cleanedUp || wizardInProgress) {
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
    remainingWorkersOnExit = state.workers.filter((w) => w.state === 'working')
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

    if (remainingWorkersOnExit.length > 0) {
      try {
        output.write(formatWorkerExitSummary(remainingWorkersOnExit))
      } catch {
        // Ignore write errors during terminal teardown
      }
    }
  }

  const scheduleBoardRefresh = (opts: { reportStatus?: boolean } = {}) => {
    if (controller.signal.aborted) {
      return
    }
    if (opts.reportStatus) {
      refreshReportStatus = true
    }
    if (refreshInFlight) {
      refreshDirty = true
      return
    }
    refreshInFlight = true
    void (async () => {
      try {
        do {
          refreshDirty = false
          const shouldReportStatus = refreshReportStatus
          refreshReportStatus = false
          try {
            const updated = await client.openBoard(projectId, boardId, controller.signal)
            if (controller.signal.aborted) {
              return
            }
            const nextState = refreshPassiveUpdateNotice(updateCockpitSnapshot(state, updated))
            state = shouldReportStatus
              ? {
                  ...nextState,
                  statusMessage: `Board refreshed (${String(updated.tasks.length)} ${updated.tasks.length === 1 ? 'task' : 'tasks'}).`,
                }
              : nextState
            syncWorkersState()
            redraw()
          } catch (err: unknown) {
            if (controller.signal.aborted) {
              return
            }
            const msg = err instanceof Error ? err.message : String(err)
            state = { ...state, statusMessage: `Refresh failed: ${msg}` }
            redraw()
          }
        } while (refreshDirty && !controller.signal.aborted)
      } finally {
        refreshInFlight = false
      }
    })()
  }

  const triggerRefresh = () => {
    scheduleBoardRefresh({ reportStatus: true })
  }

  let detachCurrentInput: (() => void) | null = null
  let attachCurrentInput: (() => void) | null = null

  const startRunnerWithConfig = (latestConfig: SupersonicUserConfig) => {
    const roleNames = Object.keys(latestConfig.runner.roles)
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
      waitForIdleOnAbort: false,
      onLog: (msg) => {
        if (controller.signal.aborted) {
          return
        }
        state = appendRunnerActivity({ ...state, statusMessage: `Runner: ${msg}` }, msg)
        syncWorkersState(latestConfig)
        redraw()
      },
      onStateChange: () => {
        if (controller.signal.aborted) {
          return
        }
        syncWorkersState(latestConfig)
        redraw()
      },
      ...(emitOscStatus
        ? {
            onStatusChange: (status, meta) => {
              if (!cleanedUp && !wizardInProgress) {
                lastOscSequence = emitOsc7501(output, status, meta)
              }
            },
          }
        : {}),
    })
    activeRunner = runner

    const startMsg = `Autonomous queue runner started (${roleNames.join(', ')}).`
    state = appendRunnerActivity(
      {
        ...state,
        runnerConfigured: true,
        runnerEnabled: true,
        statusMessage: startMsg,
      },
      startMsg,
      'success',
    )
    syncWorkersState(latestConfig)
    redraw()

    const task = runner
      .run(runnerAbort.signal)
      .then(() => {
        if (activeRunnerAbort === runnerAbort) {
          activeRunnerAbort = null
          if (!controller.signal.aborted) {
            state = appendRunnerActivity(
              {
                ...state,
                runnerEnabled: false,
                statusMessage: 'Autonomous queue runner stopped.',
              },
              'Autonomous queue runner stopped.',
              'info',
            )
            syncWorkersState()
            redraw()
          }
        }
      })
      .catch((err: unknown) => {
        if (activeRunnerAbort === runnerAbort) {
          activeRunnerAbort = null
          if (!controller.signal.aborted) {
            const msg = err instanceof Error ? err.message : String(err)
            state = appendRunnerActivity(
              {
                ...state,
                runnerEnabled: false,
                statusMessage: `Runner error: ${msg}`,
              },
              `Runner error: ${msg}`,
              'error',
            )
            syncWorkersState()
            redraw()
          }
        }
      })
    activeRunnerTask = task
  }

  const runWizardInPlace = async () => {
    if (wizardInProgress || controller.signal.aborted) {
      return
    }
    if (!isInteractiveTty(input, output)) {
      const configPath = join(configDir, 'config.json')
      state = {
        ...state,
        runnerEnabled: false,
        statusMessage: `Interactive TTY required for wizard. Run "supersonic tui --configure-runner" or edit ${configPath}.`,
      }
      redraw()
      return
    }

    wizardInProgress = true
    detachCurrentInput?.()

    if (enabledRawMode) {
      enabledRawMode = false
      try {
        input.setRawMode?.(false)
      } catch {
        // Ignore raw-mode restore errors
      }
    }
    if (enteredAltScreen) {
      enteredAltScreen = false
      try {
        output.write(`${SHOW_CURSOR}${LEAVE_ALT_SCREEN}`)
      } catch {
        // Ignore alt-screen leave errors
      }
    }

    let wizardResult: Awaited<ReturnType<typeof runRunnerSetupWizard>> | null = null
    let wizardError: string | null = null

    try {
      const latestConfig = loadUserConfig(configDir)
      wizardResult = await runRunnerSetupWizard({
        board: state.snapshot.board,
        userConfig: latestConfig,
        configDir,
        workspaceDir: cwd,
        ...(homeDir ? { homeDir } : {}),
        env,
        platform,
        input,
        output,
        signal: controller.signal,
        ...(options.isBinaryInstalled ? { isBinaryInstalled: options.isBinaryInstalled } : {}),
      })
    } catch (err) {
      wizardError = err instanceof Error ? err.message : String(err)
    } finally {
      wizardInProgress = false
      if (!cleanedUp && !controller.signal.aborted) {
        if (useAltScreen) {
          output.write(`${ENTER_ALT_SCREEN}${HIDE_CURSOR}`)
          enteredAltScreen = true
        }
        if (isRawCapable) {
          input.setRawMode!(true)
          enabledRawMode = true
          input.resume?.()
        }
        attachCurrentInput?.()
      }
    }

    if (cleanedUp || controller.signal.aborted) {
      return
    }

    if (wizardError) {
      state = appendRunnerActivity(
        {
          ...state,
          statusMessage: `Runner setup failed: ${wizardError}`,
        },
        `Runner setup failed: ${wizardError}`,
        'error',
      )
      redraw()
      return
    }

    if (wizardResult?.status === 'saved') {
      syncWorkersState(wizardResult.config)
      const savedMsg = `Saved runner roles (${Object.keys(wizardResult.config.runner.roles).join(', ')}).`
      state = appendRunnerActivity({ ...state, statusMessage: savedMsg }, savedMsg, 'success')
      if (wizardResult.startRunner) {
        if (activeRunnerAbort) {
          stopActiveRunner()
        }
        startRunnerWithConfig(wizardResult.config)
        return
      }
    } else if (wizardResult?.status === 'cancelled') {
      state = { ...state, statusMessage: 'Runner setup cancelled.' }
    } else if (wizardResult?.status === 'skipped_all') {
      state = { ...state, statusMessage: 'No runner roles enabled.' }
    }

    redraw()
  }

  const triggerRunnerToggle = (requestedEnable: boolean) => {
    if (!requestedEnable || activeRunnerAbort) {
      stopActiveRunner()
      state = appendRunnerActivity(
        {
          ...state,
          runnerEnabled: false,
          statusMessage: 'Autonomous queue runner stopped.',
        },
        'Autonomous queue runner stopped.',
        'info',
      )
      syncWorkersState()
      redraw()
      return
    }

    const latestConfig = loadUserConfig(configDir)
    const roleNames = Object.keys(latestConfig.runner.roles)
    if (roleNames.length === 0) {
      void runWizardInPlace()
      return
    }

    startRunnerWithConfig(latestConfig)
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

    if (options.autoStartRunner) {
      triggerRunnerToggle(true)
    }

    eventsTask = subscribeSep3415Events({
      ...options.eventStreamOptions,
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
      onStateChange: ({ state: nextMode }) => {
        if (controller.signal.aborted) {
          return
        }
        if (nextMode === 'reconnecting' && state.connectionMode !== 'reconnecting') {
          state = { ...state, connectionMode: 'reconnecting' }
          redraw()
        } else if (
          (nextMode === 'stream' || nextMode === 'poll') &&
          state.connectionMode !== nextMode
        ) {
          state = { ...state, connectionMode: nextMode }
          redraw()
        }
      },
      onResync: () => {
        scheduleBoardRefresh()
      },
      onEvent: () => {
        scheduleBoardRefresh()
      },
      onFallbackTick: () => {
        scheduleBoardRefresh()
      },
      onRevoked: () => {
        state = appendRunnerActivity(
          { ...state, connectionMode: 'revoked', statusMessage: 'Access revoked.' },
          'Access revoked.',
          'error',
        )
        redraw()
        controller.abort()
      },
    }).catch(() => {})

    await new Promise<void>((resolveLoop, rejectLoop) => {
      const onInputError = (err: Error) => {
        detachInput()
        rejectLoop(err)
        controller.abort()
      }

      const onData = (chunk: Buffer | string) => {
        if (wizardInProgress) {
          return
        }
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

          if (next.action.type === 'configure_runner') {
            void runWizardInPlace()
            return
          }

          if (next.action.type === 'focus_worker') {
            const worker = next.action.worker
            void focusWorkerTarget(
              {
                host: worker.host,
                target: worker.target,
                ...(worker.logPath ? { logPath: worker.logPath } : {}),
                ...(worker.sessionId ? { sessionId: worker.sessionId } : {}),
              },
              {
                env,
                ...(options.hostExecutor ? { executor: options.hostExecutor } : {}),
              },
            )
              .then((res) => {
                if (controller.signal.aborted) {
                  return
                }
                if (res.action === 'tail_log' && res.logPath) {
                  const lines = readWorkerLogTail(res.logPath)
                  state = {
                    ...state,
                    activeWorkerLog: {
                      taskKey: worker.taskKey,
                      logPath: res.logPath,
                      lines,
                      scroll: 0,
                    },
                    statusMessage: res.message,
                  }
                } else {
                  state = appendRunnerActivity(
                    { ...state, statusMessage: res.message },
                    res.message,
                    res.focused ? 'info' : 'warn',
                  )
                }
                redraw()
              })
              .catch((err: unknown) => {
                if (controller.signal.aborted) {
                  return
                }
                const msg = err instanceof Error ? err.message : String(err)
                state = { ...state, statusMessage: `Focus failed: ${msg}` }
                redraw()
              })
            redraw()
            continue
          }

          if (next.action.type === 'resume_role') {
            const role = next.action.role
            const resumedInRunner = activeRunner?.resumeRole(role) ?? false
            const nextPaused = state.pausedRoles.filter((p) => p.role !== role)
            const msg = resumedInRunner
              ? `Resumed role "${role}".`
              : `Cleared paused role "${role}".`
            state = appendRunnerActivity(
              {
                ...state,
                pausedRoles: nextPaused,
                statusMessage: msg,
              },
              msg,
              'success',
            )
            syncWorkersState()
            redraw()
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
            const taskToLaunch = next.action.task
            if (emitOscStatus) {
              lastOscSequence = emitOsc7501(output, 'working', {
                taskKey: taskToLaunch.key,
                ...(taskToLaunch.role ? { role: taskToLaunch.role } : {}),
              })
            }
            const latestConfig = loadUserConfig(configDir)
            const defaultAgent = latestConfig.default_agent ?? 'claude-code'
            void launchTaskFromCockpit({
              client,
              projectId,
              boardId,
              task: taskToLaunch,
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
                const workerEntry: CockpitWorkerItem = {
                  taskId: taskToLaunch.id,
                  taskKey: taskToLaunch.key,
                  role: taskToLaunch.role ?? 'worker',
                  agent: defaultAgent,
                  runId: res.runId,
                  worktreePath: res.worktreePath,
                  state: 'working',
                  host: res.target?.host ?? 'standalone',
                  target: res.target?.target ?? res.worktreePath,
                  ...(res.target?.logPath ? { logPath: res.target.logPath } : {}),
                  ...(res.target?.sessionId ? { sessionId: res.target.sessionId } : {}),
                  startedAt: Date.now(),
                }
                manualWorkers.set(taskToLaunch.id, workerEntry)

                if (res.handle) {
                  void res.handle.waitForExit().then(({ signal: exitSig }) => {
                    if (exitSig === 'DETACHED') {
                      return
                    }
                    manualWorkers.delete(taskToLaunch.id)
                    if (!controller.signal.aborted) {
                      state = appendRunnerActivity(
                        state,
                        `Worker finished for ${taskToLaunch.key}.`,
                        'info',
                      )
                      syncWorkersState()
                      redraw()
                    }
                  })
                }

                const launchMsg = `Launched ${taskToLaunch.key} in ${res.worktreePath} (run ${res.runId.slice(0, 8)})`
                state = appendRunnerActivity(
                  { ...state, statusMessage: launchMsg },
                  launchMsg,
                  'success',
                )
                syncWorkersState(latestConfig)
                redraw()
              })
              .catch((err: unknown) => {
                if (controller.signal.aborted) {
                  return
                }
                const msg = err instanceof Error ? err.message : String(err)
                state = appendRunnerActivity(
                  { ...state, statusMessage: `Launch failed: ${msg}` },
                  `Launch failed (${taskToLaunch.key}): ${msg}`,
                  'error',
                )
                redraw()
              })
          }

          redraw()
        }
      }

      const detachInput = () => {
        input.off('data', onData)
        input.off('error', onInputError)
      }
      const attachInput = () => {
        input.on('data', onData)
        input.once('error', onInputError)
      }

      detachCurrentInput = detachInput
      attachCurrentInput = attachInput
      attachInput()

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
