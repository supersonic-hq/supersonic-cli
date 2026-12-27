import {
  getNextListenerExpiryMs,
  pruneExpiredBoardListeners,
  type BoardListener,
} from '@supersonic/core'
import type { TuiSessionRuntime } from './tui-session-types'

export const DEFAULT_LISTENERS_POLL_MS = 30_000

export interface TuiSessionListenersController {
  refreshBoardListeners(opts?: { boardIds?: readonly string[]; allBoards?: boolean }): Promise<void>
  startListenersPolling(): void
  stopListenersPolling(): void
}

export function createTuiSessionListenersController(
  runtime: TuiSessionRuntime,
): TuiSessionListenersController {
  const { client, projectId, controller, activeBoardsList, options } = runtime

  const listenersByBoardId = new Map<string, BoardListener[]>()
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let expiryTimer: ReturnType<typeof setTimeout> | null = null
  let refreshInFlight = false

  const clearExpiryTimer = () => {
    if (expiryTimer !== null) {
      clearTimeout(expiryTimer)
      expiryTimer = null
    }
  }

  const applyListenersToState = (nowMs = Date.now()) => {
    if (controller.signal.aborted || runtime.isCleanedUp()) {
      return
    }
    const currentBoardId = runtime.getCurrentBoardId()
    const nextByBoard: Record<string, BoardListener[]> = {}
    const allActive: BoardListener[] = []

    for (const [bId, list] of listenersByBoardId) {
      const active = pruneExpiredBoardListeners(list, nowMs)
      nextByBoard[bId] = active
      allActive.push(...active)
    }

    const currentBoardListeners = nextByBoard[currentBoardId] ?? []
    const currentState = runtime.getState()
    runtime.setState({
      ...currentState,
      boardListeners: currentBoardListeners,
      boardListenersByBoardId: nextByBoard,
    })
    scheduleExpiryRedraw(allActive, nowMs)
    runtime.redraw()
  }

  const scheduleExpiryRedraw = (listeners: readonly BoardListener[], nowMs = Date.now()) => {
    clearExpiryTimer()
    if (controller.signal.aborted || runtime.isCleanedUp()) {
      return
    }
    const nextExpiryMs = getNextListenerExpiryMs(listeners, nowMs)
    if (nextExpiryMs === null) {
      return
    }
    const delayMs = Math.max(25, nextExpiryMs + 25)
    expiryTimer = setTimeout(() => {
      expiryTimer = null
      applyListenersToState(Date.now())
    }, delayMs)
    if (typeof expiryTimer.unref === 'function') {
      expiryTimer.unref()
    }
  }

  // Seed cache from initial state if cli-tui pre-fetched listeners
  if (runtime.options.initialState.boardListeners !== undefined) {
    listenersByBoardId.set(runtime.getCurrentBoardId(), [
      ...runtime.options.initialState.boardListeners,
    ])
  }
  if (runtime.options.initialState.boardListenersByBoardId) {
    for (const [bId, list] of Object.entries(
      runtime.options.initialState.boardListenersByBoardId,
    )) {
      listenersByBoardId.set(bId, [...list])
    }
  }

  const refreshBoardListeners = async (
    opts: { boardIds?: readonly string[]; allBoards?: boolean } = {},
  ): Promise<void> => {
    if (
      !client.listBoardListeners ||
      controller.signal.aborted ||
      runtime.isCleanedUp() ||
      refreshInFlight
    ) {
      return
    }

    const currentBoardId = runtime.getCurrentBoardId()
    const targetIds = opts.boardIds
      ? [...new Set(opts.boardIds)]
      : opts.allBoards
        ? [...new Set([currentBoardId, ...activeBoardsList.map((b) => b.id)])]
        : [currentBoardId]

    if (targetIds.length === 0) {
      return
    }

    refreshInFlight = true
    try {
      const results = await Promise.allSettled(
        targetIds.map(async (bId) => {
          const res = await client.listBoardListeners!(projectId, bId, controller.signal)
          return { boardId: bId, listeners: res.listeners }
        }),
      )
      if (controller.signal.aborted || runtime.isCleanedUp()) {
        return
      }
      let updatedAny = false
      for (const outcome of results) {
        if (outcome.status === 'fulfilled') {
          listenersByBoardId.set(outcome.value.boardId, outcome.value.listeners)
          updatedAny = true
        }
      }
      if (updatedAny) {
        applyListenersToState(Date.now())
      }
    } finally {
      refreshInFlight = false
    }
  }

  const stopListenersPolling = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    clearExpiryTimer()
  }

  const startListenersPolling = () => {
    stopListenersPolling()
    if (!client.listBoardListeners) {
      return
    }
    const seededAll: BoardListener[] = []
    for (const list of listenersByBoardId.values()) {
      seededAll.push(...list)
    }
    if (seededAll.length > 0) {
      scheduleExpiryRedraw(seededAll, Date.now())
    }

    const intervalMs = options.listenersPollMs ?? DEFAULT_LISTENERS_POLL_MS
    if (intervalMs <= 0) {
      return
    }
    pollTimer = setInterval(
      () => {
        if (controller.signal.aborted || runtime.isCleanedUp()) {
          stopListenersPolling()
          return
        }
        if (runtime.isTakeoverInProgress()) {
          return
        }
        const onWorkers = runtime.getState().activeView === 'workers'
        void refreshBoardListeners({ allBoards: onWorkers && activeBoardsList.length > 1 })
      },
      Math.max(50, intervalMs),
    )
    if (typeof pollTimer.unref === 'function') {
      pollTimer.unref()
    }
  }

  return {
    refreshBoardListeners,
    startListenersPolling,
    stopListenersPolling,
  }
}
