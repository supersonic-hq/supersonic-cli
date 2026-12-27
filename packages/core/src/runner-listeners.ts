import { DEFAULT_LISTENER_HEARTBEAT_INTERVAL_MS, DEFAULT_LISTENER_TTL_SECONDS } from './listeners'
import { RestApiError, type SupersonicRestClient } from './rest-client'

export const DEFAULT_LISTENER_STOP_TIMEOUT_MS = 5_000
const PERMANENT_LISTENER_STOP_STATUSES = new Set([401, 403, 404, 409])

function isPermanentListenerStopError(err: unknown): boolean {
  return err instanceof RestApiError && PERMANENT_LISTENER_STOP_STATUSES.has(err.status)
}

export interface ActiveWatchedRolesSnapshot {
  readonly rolesByBoard: ReadonlyMap<string, readonly string[]>
  readonly nextBackoffExpiryMs: number | null
}

export interface RunnerListenerPresenceOptions {
  readonly client: Pick<SupersonicRestClient, 'heartbeatBoardListeners' | 'stopBoardListener'>
  readonly projectId: string
  readonly workerId: string
  readonly getActiveRolesByBoard: () => ActiveWatchedRolesSnapshot
  readonly heartbeatIntervalMs?: number
  readonly ttlSeconds?: number
  readonly stopTimeoutMs?: number
  readonly onLog?: (message: string) => void
  readonly onListenersChanged?: () => void
}

function sameRoles(a: readonly string[] | undefined, b: readonly string[]): boolean {
  if (!a || a.length !== b.length) {
    return false
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false
    }
  }
  return true
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.message.toLowerCase().includes('aborted'))
  )
}

export class RunnerListenerPresenceManager {
  private readonly client: RunnerListenerPresenceOptions['client']
  private readonly projectId: string
  private readonly workerId: string
  private readonly getActiveRolesByBoard: () => ActiveWatchedRolesSnapshot
  private readonly heartbeatIntervalMs: number
  private readonly ttlSeconds: number
  private readonly stopTimeoutMs: number
  private readonly onLog: ((message: string) => void) | undefined
  private readonly onListenersChanged: (() => void) | undefined

  private started = false
  private stopped = false
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private backoffTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatAbort: AbortController | null = null
  private syncChain: Promise<void> = Promise.resolve()
  private stopPromise: Promise<void> | null = null
  private readonly registeredBoards = new Map<string, readonly string[]>()
  private readonly attemptedBoards = new Set<string>()

  constructor(options: RunnerListenerPresenceOptions) {
    this.client = options.client
    this.projectId = options.projectId
    this.workerId = options.workerId
    this.getActiveRolesByBoard = options.getActiveRolesByBoard
    this.heartbeatIntervalMs = Math.max(
      10,
      options.heartbeatIntervalMs ?? DEFAULT_LISTENER_HEARTBEAT_INTERVAL_MS,
    )
    this.ttlSeconds = options.ttlSeconds ?? DEFAULT_LISTENER_TTL_SECONDS
    this.stopTimeoutMs = Math.max(100, options.stopTimeoutMs ?? DEFAULT_LISTENER_STOP_TIMEOUT_MS)
    this.onLog = options.onLog
    this.onListenersChanged = options.onListenersChanged
  }

  start(): Promise<void> {
    if (this.started && !this.stopped) {
      return this.syncNow()
    }
    this.started = true
    this.stopped = false
    this.stopPromise = null
    this.heartbeatAbort = new AbortController()
    this.clearTimers()

    this.heartbeatTimer = setInterval(() => {
      if (!this.stopped) {
        void this.syncNow()
      }
    }, this.heartbeatIntervalMs)
    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref()
    }

    return this.syncNow()
  }

  pauseTimers(): void {
    this.clearTimers()
    this.heartbeatAbort?.abort()
  }

  syncNow(): Promise<void> {
    if (!this.started || this.stopped) {
      return Promise.resolve()
    }
    const next = this.syncChain.then(() => this.performSync())
    this.syncChain = next.catch(() => {})
    return next
  }

  stopAll(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise
    }
    this.stopped = true
    this.clearTimers()
    this.heartbeatAbort?.abort()

    const stopTask = (async () => {
      await Promise.allSettled([this.syncChain])

      const boardsToStop = new Set<string>([
        ...this.registeredBoards.keys(),
        ...this.attemptedBoards,
      ])
      if (boardsToStop.size === 0) {
        return
      }

      const stopAbort = new AbortController()
      const timer = setTimeout(() => {
        stopAbort.abort()
      }, this.stopTimeoutMs)
      if (typeof timer.unref === 'function') {
        timer.unref()
      }

      let changed = false
      try {
        await Promise.allSettled(
          [...boardsToStop].map(async (boardId) => {
            try {
              await this.client.stopBoardListener(
                this.projectId,
                boardId,
                this.workerId,
                stopAbort.signal,
              )
              changed = true
            } catch (err) {
              if (!isAbortError(err)) {
                const msg = err instanceof Error ? err.message : String(err)
                this.onLog?.(`Listener stop failed for board ${boardId}: ${msg}`)
              }
            } finally {
              this.registeredBoards.delete(boardId)
              this.attemptedBoards.delete(boardId)
            }
          }),
        )
      } finally {
        clearTimeout(timer)
      }

      if (changed) {
        this.onListenersChanged?.()
      }
    })()

    this.stopPromise = stopTask
    return stopTask
  }

  private clearTimers(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.backoffTimer !== null) {
      clearTimeout(this.backoffTimer)
      this.backoffTimer = null
    }
  }

  private scheduleBackoffRefresh(nextBackoffExpiryMs: number | null): void {
    if (this.backoffTimer !== null) {
      clearTimeout(this.backoffTimer)
      this.backoffTimer = null
    }
    if (this.stopped || nextBackoffExpiryMs === null) {
      return
    }
    const delayMs = Math.max(10, nextBackoffExpiryMs)
    if (delayMs >= this.heartbeatIntervalMs) {
      return
    }
    this.backoffTimer = setTimeout(() => {
      this.backoffTimer = null
      if (!this.stopped) {
        void this.syncNow()
      }
    }, delayMs)
    if (typeof this.backoffTimer.unref === 'function') {
      this.backoffTimer.unref()
    }
  }

  private async performSync(): Promise<void> {
    if (this.stopped || !this.heartbeatAbort || this.heartbeatAbort.signal.aborted) {
      return
    }

    const { rolesByBoard, nextBackoffExpiryMs } = this.getActiveRolesByBoard()
    this.scheduleBackoffRefresh(nextBackoffExpiryMs)

    const allBoardIds = new Set<string>([
      ...this.registeredBoards.keys(),
      ...this.attemptedBoards,
      ...rolesByBoard.keys(),
    ])
    let changed = false

    for (const boardId of allBoardIds) {
      if (this.stopped || this.heartbeatAbort.signal.aborted) {
        return
      }
      const activeRoles = [...(rolesByBoard.get(boardId) ?? [])]
      const prevRoles = this.registeredBoards.get(boardId)

      if (activeRoles.length > 0) {
        this.attemptedBoards.add(boardId)
        try {
          await this.client.heartbeatBoardListeners(
            this.projectId,
            boardId,
            {
              worker_id: this.workerId,
              source: 'tui',
              mode: 'live',
              roles: activeRoles,
              ttl_seconds: this.ttlSeconds,
            },
            this.heartbeatAbort.signal,
          )
          if (!sameRoles(prevRoles, activeRoles)) {
            changed = true
          }
          this.registeredBoards.set(boardId, activeRoles)
        } catch (err) {
          if (!this.stopped && !isAbortError(err)) {
            const msg = err instanceof Error ? err.message : String(err)
            this.onLog?.(`Listener heartbeat failed for board ${boardId}: ${msg}`)
          }
        }
      } else if (this.registeredBoards.has(boardId) || this.attemptedBoards.has(boardId)) {
        try {
          await this.client.stopBoardListener(
            this.projectId,
            boardId,
            this.workerId,
            this.heartbeatAbort.signal,
          )
          this.registeredBoards.delete(boardId)
          this.attemptedBoards.delete(boardId)
          changed = true
        } catch (err) {
          this.registeredBoards.delete(boardId)
          if (isPermanentListenerStopError(err)) {
            this.attemptedBoards.delete(boardId)
          }
          if (!this.stopped && !isAbortError(err)) {
            const msg = err instanceof Error ? err.message : String(err)
            this.onLog?.(`Listener stop failed for board ${boardId}: ${msg}`)
          }
        }
      }
    }

    if (changed && !this.stopped) {
      this.onListenersChanged?.()
    }
  }
}
