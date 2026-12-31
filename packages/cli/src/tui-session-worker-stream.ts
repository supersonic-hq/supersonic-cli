import { existsSync } from 'node:fs'
import {
  DEFAULT_MAX_STREAM_EVENTS,
  appendCoalescedStreamEvents,
  createTuiPalette,
  createWorkerLogTailer,
  createWorkerStreamParser,
  createWorkerStreamTelemetryAccumulator,
  renderWorkerStreamLines,
  resolveWorkersLogPaneWidth,
  type CockpitWorkerItem,
  type CockpitWorkerLogView,
  type CockpitWorkerTelemetry,
  type HeadlessSpawner,
  type WorkerLogTailer,
  type WorkerStreamEvent,
  type WorkerStreamTelemetryAccumulator,
} from '@supersonic/core'
import { readViewportSize, type TuiSessionRuntime } from './tui-session-types'

export const DEFAULT_WORKER_STREAM_POLL_MS = 250
export const DEFAULT_WORKER_TELEMETRY_POLL_MS = 500
export const MAX_RAW_WORKER_LOG_LINES = 1_000

interface ActiveWorkerStreamSession {
  readonly taskKey: string
  readonly taskId: string | undefined
  readonly runId: string | undefined
  readonly agent: string
  readonly logPath: string
  readonly tailer: WorkerLogTailer
  readonly telemetryAcc: WorkerStreamTelemetryAccumulator
  events: WorkerStreamEvent[]
  rawLines: string[]
  flushedAfterExit: boolean
  sessionId: string | undefined
}

interface BackgroundTelemetryTracker {
  readonly runId: string
  readonly logPath: string
  readonly tailer: WorkerLogTailer
  readonly telemetryAcc: WorkerStreamTelemetryAccumulator
  sessionId: string | undefined
}

export interface ActiveStreamPollSnapshot {
  readonly lines: string[]
  readonly events: readonly WorkerStreamEvent[]
  readonly telemetry: CockpitWorkerTelemetry
  readonly structured: boolean
  readonly sessionId?: string
  readonly changed: boolean
  readonly flushedAfterExit: boolean
  readonly addedRawLines: number
  readonly error: string | null
}

export interface WorkerStreamManagerOptions {
  readonly headlessSpawner: HeadlessSpawner | null
}

export interface WorkerStreamManager {
  openActiveStream(
    worker: Pick<
      CockpitWorkerItem,
      'taskId' | 'taskKey' | 'runId' | 'agent' | 'target' | 'logPath'
    >,
  ): void
  closeActiveStream(): void
  pollActiveStream(isLive: boolean): ActiveStreamPollSnapshot | null
  hasFlushedActiveExitedStream(): boolean
  pollWorkersTelemetry(workers: readonly CockpitWorkerItem[]): boolean
  getWorkerTelemetry(runId: string): CockpitWorkerTelemetry | undefined
  getWorkerSessionId(runId: string): string | undefined
}

const MEASURE_PALETTE = createTuiPalette('none', 'dark')

/**
 * Checks whether a worker item matches an active log view, requiring exact `runId`
 * equality whenever `view.runId` is present so inspecting a finished run while a newer
 * retry of the same task is running never mislabels the exited run as live.
 */
export function matchesWorkerLogView(
  worker: Pick<CockpitWorkerItem, 'taskId' | 'taskKey' | 'runId'>,
  view: Pick<CockpitWorkerLogView, 'taskId' | 'taskKey' | 'runId'>,
): boolean {
  const taskMatches =
    (view.taskId ? worker.taskId === view.taskId : false) || worker.taskKey === view.taskKey
  if (!taskMatches) {
    return false
  }
  if (view.runId) {
    return worker.runId === view.runId
  }
  return true
}

/**
 * Estimates the visible stream pane width for scroll-pause anchoring so
 * scrolling up in structured mode remains pinned to the same content when
 * new assistant text or tool cards arrive at the bottom.
 */
export function estimateWorkerStreamPaneWidth(viewportWidth: number): number {
  return resolveWorkersLogPaneWidth(viewportWidth)
}

/**
 * Computes the next scroll offset when updating `activeWorkerLog` with fresh
 * stream events/lines, preserving the reader's position when auto-follow is paused.
 */
export function computeUpdatedWorkerLogScroll(params: {
  readonly current: CockpitWorkerLogView
  readonly nextView: CockpitWorkerLogView
  readonly addedRawLines: number
  readonly viewportWidth: number
}): {
  readonly scroll: number
  readonly followBottom: boolean
  readonly renderedLineCount: number
} {
  const { current, nextView, addedRawLines, viewportWidth } = params
  const paneWidth = estimateWorkerStreamPaneWidth(viewportWidth)
  const nextRenderedCount = renderWorkerStreamLines({
    view: nextView,
    width: paneWidth,
    palette: MEASURE_PALETTE,
    hyperlink: false,
  }).length
  const followBottom = current.followBottom ?? current.scroll === 0
  if (followBottom || nextRenderedCount === 0) {
    return {
      scroll: 0,
      followBottom: true,
      renderedLineCount: nextRenderedCount,
    }
  }

  let addedRendered = addedRawLines
  if (nextView.rawMode !== true) {
    const prevRenderedCount =
      current.renderedLineCount ??
      renderWorkerStreamLines({
        view: current,
        width: paneWidth,
        palette: MEASURE_PALETTE,
        hyperlink: false,
      }).length
    addedRendered = Math.max(0, nextRenderedCount - prevRenderedCount)
  }

  const maxScroll = Math.max(0, nextRenderedCount - 1)
  if (maxScroll === 0) {
    return {
      scroll: 0,
      followBottom: true,
      renderedLineCount: nextRenderedCount,
    }
  }
  const nextScroll = Math.max(1, Math.min(maxScroll, current.scroll + Math.max(0, addedRendered)))
  return {
    scroll: nextScroll,
    followBottom: false,
    renderedLineCount: nextRenderedCount,
  }
}

function appendRawLines(target: string[], incoming: readonly string[]): number {
  if (incoming.length === 0) {
    return 0
  }
  target.push(...incoming)
  if (target.length > MAX_RAW_WORKER_LOG_LINES) {
    target.splice(0, target.length - MAX_RAW_WORKER_LOG_LINES)
  }
  return incoming.length
}

export function createWorkerStreamManager(
  options: WorkerStreamManagerOptions,
): WorkerStreamManager {
  const { headlessSpawner } = options
  let activeSession: ActiveWorkerStreamSession | null = null
  const telemetryTrackers = new Map<string, BackgroundTelemetryTracker>()

  const openActiveStream: WorkerStreamManager['openActiveStream'] = (worker) => {
    const logPath = worker.logPath ?? worker.target
    const agent = worker.agent || 'custom'
    const tailer = createWorkerLogTailer({ logPath, agent })
    activeSession = {
      taskKey: worker.taskKey,
      taskId: worker.taskId,
      runId: worker.runId,
      agent,
      logPath,
      tailer,
      telemetryAcc: createWorkerStreamTelemetryAccumulator(),
      events: [],
      rawLines: [],
      flushedAfterExit: false,
      sessionId: undefined,
    }
  }

  const closeActiveStream = (): void => {
    activeSession = null
  }

  const pollActiveStream = (isLive: boolean): ActiveStreamPollSnapshot | null => {
    const session = activeSession
    if (!session) {
      return null
    }

    const logExists = Boolean(session.logPath) && existsSync(session.logPath)

    // Fallback for synthetic in-memory HeadlessSpawner implementations in unit tests
    if (!logExists && headlessSpawner) {
      const targetInfo = {
        host: 'headless' as const,
        target: session.logPath,
        logPath: session.logPath,
      }
      const fallback = headlessSpawner.readOutput(targetInfo, MAX_RAW_WORKER_LOG_LINES)
      const prevLines = session.rawLines
      const same =
        fallback.lines.length === prevLines.length &&
        fallback.lines.every((line, idx) => line === prevLines[idx])
      if (!same) {
        const parser = createWorkerStreamParser(session.agent)
        const parsedEvents: WorkerStreamEvent[] = []
        for (const line of fallback.lines) {
          parsedEvents.push(...parser.parseLine(line))
        }
        parsedEvents.push(...parser.flush())
        const addedRawLines = Math.max(0, fallback.lines.length - prevLines.length)
        session.rawLines = fallback.lines.slice(-MAX_RAW_WORKER_LOG_LINES)
        session.events = appendCoalescedStreamEvents([], parsedEvents, DEFAULT_MAX_STREAM_EVENTS)
        session.telemetryAcc.reset()
        session.telemetryAcc.push(session.events)
        if (parser.sessionId) {
          session.sessionId = parser.sessionId
        }
        return {
          lines: [...session.rawLines],
          events: session.events,
          telemetry: session.telemetryAcc.snapshot(),
          structured: session.tailer.structured,
          ...(session.sessionId ? { sessionId: session.sessionId } : {}),
          changed: true,
          flushedAfterExit: !isLive,
          addedRawLines,
          error: fallback.error ?? null,
        }
      }
      return {
        lines: [...session.rawLines],
        events: session.events,
        telemetry: session.telemetryAcc.snapshot(),
        structured: session.tailer.structured,
        ...(session.sessionId ? { sessionId: session.sessionId } : {}),
        changed: false,
        flushedAfterExit: !isLive,
        addedRawLines: 0,
        error: fallback.error ?? null,
      }
    }

    if (!logExists) {
      return {
        lines: [...session.rawLines],
        events: session.events,
        telemetry: session.telemetryAcc.snapshot(),
        structured: session.tailer.structured,
        ...(session.sessionId ? { sessionId: session.sessionId } : {}),
        changed: false,
        flushedAfterExit: !isLive,
        addedRawLines: 0,
        error: isLive ? null : `Log file not found (${session.logPath})`,
      }
    }

    const polled = session.tailer.poll()
    let changed = false
    let addedRawLines = 0

    if (polled.truncated) {
      session.rawLines = []
      session.events = []
      session.telemetryAcc.reset()
      changed = true
    }

    if (polled.rawLines.length > 0) {
      addedRawLines += appendRawLines(session.rawLines, polled.rawLines)
      changed = true
    }
    if (polled.events.length > 0) {
      session.events = appendCoalescedStreamEvents(
        session.events,
        polled.events,
        DEFAULT_MAX_STREAM_EVENTS,
      )
      session.telemetryAcc.push(polled.events)
      changed = true
    }
    if (polled.sessionId) {
      session.sessionId = polled.sessionId
    }

    if (!isLive && !session.flushedAfterExit) {
      const flushed = session.tailer.flush()
      session.flushedAfterExit = true
      if (flushed.rawLines.length > 0) {
        addedRawLines += appendRawLines(session.rawLines, flushed.rawLines)
        changed = true
      }
      if (flushed.events.length > 0) {
        session.events = appendCoalescedStreamEvents(
          session.events,
          flushed.events,
          DEFAULT_MAX_STREAM_EVENTS,
        )
        session.telemetryAcc.push(flushed.events)
        changed = true
      }
      if (flushed.sessionId) {
        session.sessionId = flushed.sessionId
      }
    }

    return {
      lines: [...session.rawLines],
      events: session.events,
      telemetry: session.telemetryAcc.snapshot(),
      structured: session.tailer.structured,
      ...(session.sessionId ? { sessionId: session.sessionId } : {}),
      changed,
      flushedAfterExit: session.flushedAfterExit,
      addedRawLines,
      error: null,
    }
  }

  const hasFlushedActiveExitedStream = (): boolean => Boolean(activeSession?.flushedAfterExit)

  const pollWorkersTelemetry = (workers: readonly CockpitWorkerItem[]): boolean => {
    const runningRunIds = new Set<string>()
    let anyChanged = false

    for (const worker of workers) {
      if (worker.state !== 'working') {
        continue
      }
      const logPath = worker.logPath ?? worker.target
      if (!logPath || !existsSync(logPath)) {
        continue
      }
      runningRunIds.add(worker.runId)

      let tracker = telemetryTrackers.get(worker.runId)
      if (!tracker || tracker.logPath !== logPath) {
        tracker = {
          runId: worker.runId,
          logPath,
          tailer: createWorkerLogTailer({ logPath, agent: worker.agent }),
          telemetryAcc: createWorkerStreamTelemetryAccumulator(),
          sessionId: worker.sessionId,
        }
        telemetryTrackers.set(worker.runId, tracker)
      }

      const polled = tracker.tailer.poll()
      if (polled.truncated) {
        tracker.telemetryAcc.reset()
        anyChanged = true
      }
      if (polled.events.length > 0 && tracker.telemetryAcc.push(polled.events)) {
        anyChanged = true
      }
      if (polled.sessionId && polled.sessionId !== tracker.sessionId) {
        tracker.sessionId = polled.sessionId
        anyChanged = true
      }
    }

    for (const runId of telemetryTrackers.keys()) {
      if (!runningRunIds.has(runId)) {
        telemetryTrackers.delete(runId)
      }
    }

    return anyChanged
  }

  const getWorkerTelemetry = (runId: string): CockpitWorkerTelemetry | undefined => {
    const tracker = telemetryTrackers.get(runId)
    if (!tracker) {
      return undefined
    }
    const snap = tracker.telemetryAcc.snapshot()
    if (
      snap.activeToolName === undefined &&
      snap.lastActivity === undefined &&
      snap.lastError === undefined &&
      snap.tokensIn === undefined &&
      snap.tokensOut === undefined &&
      snap.costUsd === undefined
    ) {
      return undefined
    }
    return snap
  }

  const getWorkerSessionId = (runId: string): string | undefined =>
    telemetryTrackers.get(runId)?.sessionId

  return {
    openActiveStream,
    closeActiveStream,
    pollActiveStream,
    hasFlushedActiveExitedStream,
    pollWorkersTelemetry,
    getWorkerTelemetry,
    getWorkerSessionId,
  }
}

export interface TuiSessionWorkerStreamController {
  enrichWorkersWithTelemetry: (workers: readonly CockpitWorkerItem[]) => CockpitWorkerItem[]
  refreshActiveWorkerOutput: () => Promise<void>
  startWorkerOutputPolling: () => void
  stopWorkerOutputPolling: () => void
  startWorkerTelemetryPolling: () => void
  stopWorkerTelemetryPolling: () => void
  pollWorkersTelemetryNow: () => void
  focusWorker: (worker: CockpitWorkerItem) => void
}

export function createTuiSessionWorkerStreamController(
  runtime: TuiSessionRuntime,
): TuiSessionWorkerStreamController {
  const { options, output, controller, headlessSpawner } = runtime
  const streamManager = createWorkerStreamManager({ headlessSpawner })
  let workerOutputTimer: ReturnType<typeof setInterval> | null = null
  let workerOutputRefreshInFlight = false
  let workerTelemetryTimer: ReturnType<typeof setInterval> | null = null

  const stopWorkerTelemetryPolling = () => {
    if (workerTelemetryTimer !== null) {
      clearInterval(workerTelemetryTimer)
      workerTelemetryTimer = null
    }
  }

  const pollWorkersTelemetryNow = () => {
    if (runtime.isCleanedUp() || controller.signal.aborted || runtime.isTakeoverInProgress()) {
      return
    }
    const currentWorkers = runtime.getState().workers
    if (!currentWorkers.some((w) => w.state === 'working')) {
      stopWorkerTelemetryPolling()
      return
    }
    const changed = streamManager.pollWorkersTelemetry(currentWorkers)
    if (!changed || controller.signal.aborted || runtime.isCleanedUp()) {
      return
    }
    const currentState = runtime.getState()
    let updatedAny = false
    const nextWorkers = currentState.workers.map((w) => {
      if (w.state !== 'working') {
        return w
      }
      const nextTelemetry = streamManager.getWorkerTelemetry(w.runId)
      const nextSessionId = w.sessionId ?? streamManager.getWorkerSessionId(w.runId)
      if (nextTelemetry === w.telemetry && nextSessionId === w.sessionId) {
        return w
      }
      updatedAny = true
      return {
        ...w,
        ...(nextSessionId ? { sessionId: nextSessionId } : {}),
        ...(nextTelemetry ? { telemetry: nextTelemetry } : {}),
      }
    })
    if (updatedAny) {
      runtime.setState({
        ...currentState,
        workers: nextWorkers,
      })
      runtime.redraw()
    }
  }

  const startWorkerTelemetryPolling = () => {
    if (workerTelemetryTimer !== null || runtime.isCleanedUp() || controller.signal.aborted) {
      return
    }
    const intervalMs = Math.max(
      50,
      options.workerTelemetryPollMs ?? DEFAULT_WORKER_TELEMETRY_POLL_MS,
    )
    workerTelemetryTimer = setInterval(() => {
      pollWorkersTelemetryNow()
    }, intervalMs)
    if (typeof workerTelemetryTimer.unref === 'function') {
      workerTelemetryTimer.unref()
    }
  }

  const stopWorkerOutputPolling = () => {
    if (workerOutputTimer !== null) {
      clearInterval(workerOutputTimer)
      workerOutputTimer = null
    }
    if (!runtime.getState().activeWorkerLog) {
      streamManager.closeActiveStream()
    }
  }

  const refreshActiveWorkerOutput = async () => {
    const view = runtime.getState().activeWorkerLog
    if (
      !view ||
      workerOutputRefreshInFlight ||
      runtime.isCleanedUp() ||
      controller.signal.aborted ||
      runtime.isTakeoverInProgress()
    ) {
      return
    }
    workerOutputRefreshInFlight = true
    const targetKey = view.taskKey
    const targetId = view.taskId
    const targetRunId = view.runId

    try {
      const stateBefore = runtime.getState()
      const isLive = stateBefore.workers.some(
        (w) => w.state === 'working' && matchesWorkerLogView(w, view),
      )
      const polled = streamManager.pollActiveStream(isLive)
      if (!polled || controller.signal.aborted || runtime.isCleanedUp()) {
        return
      }
      const state = runtime.getState()
      const current = state.activeWorkerLog
      if (
        !current ||
        current.taskKey !== targetKey ||
        (targetId !== undefined && current.taskId !== targetId) ||
        current.runId !== targetRunId
      ) {
        return
      }

      const needsInitialCommit = current.loading === true
      const liveChanged = current.live !== isLive
      const errorChanged = (current.error ?? null) !== polled.error
      if (!polled.changed && !needsInitialCommit && !liveChanged && !errorChanged) {
        if (!isLive && polled.flushedAfterExit) {
          stopWorkerOutputPolling()
        }
        return
      }

      const nextBaseView: CockpitWorkerLogView = {
        ...current,
        lines: polled.lines,
        events: polled.events,
        telemetry: polled.telemetry,
        structured: polled.structured,
        live: isLive,
        loading: false,
        error: polled.error,
      }
      const { width: viewportWidth } = readViewportSize(output)
      const scrollUpdate = computeUpdatedWorkerLogScroll({
        current,
        nextView: nextBaseView,
        addedRawLines: polled.addedRawLines,
        viewportWidth,
      })

      runtime.setState({
        ...state,
        activeWorkerLog: {
          ...nextBaseView,
          scroll: scrollUpdate.scroll,
          followBottom: scrollUpdate.followBottom,
          renderedLineCount: scrollUpdate.renderedLineCount,
        },
      })
      runtime.redraw()

      if (!isLive && polled.flushedAfterExit) {
        stopWorkerOutputPolling()
      }
    } finally {
      workerOutputRefreshInFlight = false
    }
  }

  const startWorkerOutputPolling = () => {
    if (workerOutputTimer !== null) {
      clearInterval(workerOutputTimer)
      workerOutputTimer = null
    }
    const intervalMs = Math.max(50, options.workerOutputRefreshMs ?? DEFAULT_WORKER_STREAM_POLL_MS)
    workerOutputTimer = setInterval(() => {
      if (
        !runtime.getState().activeWorkerLog ||
        runtime.isCleanedUp() ||
        controller.signal.aborted
      ) {
        stopWorkerOutputPolling()
        return
      }
      if (runtime.isTakeoverInProgress()) {
        return
      }
      void refreshActiveWorkerOutput()
    }, intervalMs)
    if (typeof workerOutputTimer.unref === 'function') {
      workerOutputTimer.unref()
    }
  }

  const focusWorker = (worker: CockpitWorkerItem) => {
    const logPath = worker.logPath ?? worker.target
    streamManager.openActiveStream(worker)
    runtime.setState({
      ...runtime.getState(),
      activeWorkerLog: {
        taskId: worker.taskId,
        taskKey: worker.taskKey,
        agent: worker.agent,
        runId: worker.runId,
        host: worker.host,
        target: worker.target,
        logPath,
        lines: [],
        events: [],
        verboseTools: false,
        rawMode: false,
        scroll: 0,
        followBottom: true,
        live: worker.state === 'working',
        loading: true,
        error: null,
      },
      statusMessage: `Viewing stream for ${worker.taskKey} (${worker.agent} · v verbose · m raw · Esc back).`,
    })
    runtime.redraw()
    void refreshActiveWorkerOutput()
    startWorkerOutputPolling()
  }

  const enrichWorkersWithTelemetry = (workers: readonly CockpitWorkerItem[]): CockpitWorkerItem[] =>
    workers.map((worker) => {
      if (worker.state !== 'working') {
        return worker
      }
      const telemetry = streamManager.getWorkerTelemetry(worker.runId)
      const capturedSessionId = worker.sessionId ?? streamManager.getWorkerSessionId(worker.runId)
      if (!telemetry && capturedSessionId === worker.sessionId) {
        return worker
      }
      return {
        ...worker,
        ...(capturedSessionId ? { sessionId: capturedSessionId } : {}),
        ...(telemetry ? { telemetry } : {}),
      }
    })

  return {
    enrichWorkersWithTelemetry,
    refreshActiveWorkerOutput,
    startWorkerOutputPolling,
    stopWorkerOutputPolling,
    startWorkerTelemetryPolling,
    stopWorkerTelemetryPolling,
    pollWorkersTelemetryNow,
    focusWorker,
  }
}
