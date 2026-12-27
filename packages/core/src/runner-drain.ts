import type { ResolvedRoleRunnerConfig } from './config'
import type { BoardSnapshot } from './mcp-client'
import { RestApiError, type SupersonicRestClient } from './rest-client'
import { isBoardUnavailableError } from './runner-spawner'
import {
  getRoundRobinBoardOrder,
  hasGlobalCapacity,
  hasRoleCapacity,
  isTaskClaimable,
  type RunnerFsmConfig,
  type RunnerState,
} from './runner-state'

export interface WatchedBoardRunnerConfig {
  boardId: string
  boardKey?: string
  boardName?: string
  roles: Record<string, ResolvedRoleRunnerConfig>
}

export interface DispatchSnapshotCandidate {
  boardId: string
  boardKey?: string
  taskId: string
  role: string
  taskKey: string
  taskTitle: string
  status?: string
  cursor?: number | string | null
  checkpoint?: string | null
}

export interface RunnerDrainDeps {
  client: SupersonicRestClient
  projectId: string
  watchedBoards: Map<string, WatchedBoardRunnerConfig>
  getState: () => RunnerState
  getFsmConfig: () => RunnerFsmConfig
  getRunSignal: () => AbortSignal | undefined
  isStopped: () => boolean
  onBoardStatuses: (boardId: string, statuses: BoardSnapshot['board']['statuses']) => void
  onBoardUnavailable: (boardId: string, reason: string) => void
  dispatchCandidate: (candidate: DispatchSnapshotCandidate) => Promise<boolean>
  log: (message: string) => void
}

export async function fetchClaimableSnapshotForBoard(
  deps: RunnerDrainDeps,
  boardId: string,
  roleFilter?: string,
): Promise<BoardSnapshot | null> {
  if (deps.isStopped() || !deps.watchedBoards.has(boardId)) {
    return null
  }
  const signal = deps.getRunSignal()
  let snapshot: BoardSnapshot
  try {
    snapshot = await deps.client.listTasks(deps.projectId, boardId, {
      claimableOnly: true,
      ...(roleFilter ? { role: roleFilter } : {}),
      ...(signal ? { signal } : {}),
    })
  } catch (err) {
    if (isBoardUnavailableError(err)) {
      const reason = err instanceof RestApiError ? err.code : 'board_unavailable'
      deps.onBoardUnavailable(boardId, reason)
    }
    return null
  }

  if (deps.isStopped()) {
    return null
  }

  if (snapshot.board.archived === true) {
    deps.onBoardUnavailable(boardId, 'board_archived')
    return null
  }

  const existing = deps.watchedBoards.get(boardId)
  if (existing) {
    if (!existing.boardKey && snapshot.board.key) {
      existing.boardKey = snapshot.board.key
    }
    if (!existing.boardName && snapshot.board.name) {
      existing.boardName = snapshot.board.name
    }
  }

  deps.onBoardStatuses(boardId, snapshot.board.statuses)
  return snapshot
}

export async function dispatchFromBoardSnapshot(
  deps: RunnerDrainDeps,
  boardId: string,
  snapshot: BoardSnapshot,
  roleFilter?: string,
  maxToLaunch = Number.POSITIVE_INFINITY,
): Promise<number> {
  const boardCfg = deps.watchedBoards.get(boardId)
  if (!boardCfg) {
    return 0
  }

  let launchedCount = 0
  for (const task of snapshot.tasks) {
    if (
      deps.isStopped() ||
      launchedCount >= maxToLaunch ||
      !hasGlobalCapacity(deps.getState(), deps.getFsmConfig())
    ) {
      break
    }
    if (!isTaskClaimable(task, snapshot.board.statuses)) {
      continue
    }
    const statusMeta = snapshot.board.statuses[task.status]
    const role = task.role ?? statusMeta?.role ?? undefined
    if (!role || (roleFilter && role !== roleFilter)) {
      continue
    }
    if (!boardCfg.roles[role]) {
      continue
    }

    try {
      const launched = await deps.dispatchCandidate({
        boardId,
        ...(boardCfg.boardKey ? { boardKey: boardCfg.boardKey } : {}),
        taskId: task.id,
        role,
        taskKey: task.key,
        taskTitle: task.title,
        status: task.status,
        ...(task.cursor !== undefined && task.cursor !== null ? { cursor: task.cursor } : {}),
        ...(task.checkpoint ? { checkpoint: task.checkpoint } : {}),
      })
      if (launched) {
        launchedCount += 1
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      deps.log(`Skipping ${task.key}: failed to launch (${msg})`)
    }
  }

  return launchedCount
}

export async function drainSingleBoardClaimableTasks(
  deps: RunnerDrainDeps,
  boardId: string,
  roleFilter?: string,
): Promise<number> {
  if (deps.isStopped() || !deps.watchedBoards.has(boardId)) {
    return 0
  }
  if (!hasRoleCapacity(deps.getState(), deps.getFsmConfig(), roleFilter, boardId)) {
    return 0
  }

  const snapshot = await fetchClaimableSnapshotForBoard(deps, boardId, roleFilter)
  if (!snapshot) {
    return 0
  }

  return await dispatchFromBoardSnapshot(deps, boardId, snapshot, roleFilter)
}

export async function drainClaimableAcrossBoards(
  deps: RunnerDrainDeps,
  roleFilter?: string,
  boardIdFilter?: string,
): Promise<number> {
  if (deps.isStopped() || deps.watchedBoards.size === 0) {
    return 0
  }

  if (boardIdFilter) {
    if (!deps.watchedBoards.has(boardIdFilter)) {
      return 0
    }
    return await drainSingleBoardClaimableTasks(deps, boardIdFilter, roleFilter)
  }

  if (deps.watchedBoards.size === 1) {
    const soleBoardId = [...deps.watchedBoards.keys()][0]!
    return await drainSingleBoardClaimableTasks(deps, soleBoardId, roleFilter)
  }

  if (!hasRoleCapacity(deps.getState(), deps.getFsmConfig(), roleFilter)) {
    return 0
  }

  // No global concurrency cap: each watched board has independent capacity.
  // Still iterate in round-robin order for fairness.
  if (deps.getFsmConfig().globalMaxConcurrency === undefined) {
    const order = getRoundRobinBoardOrder(
      [...deps.watchedBoards.keys()],
      deps.getState().roundRobinCursor,
    )
    let totalLaunched = 0
    for (const bId of order) {
      if (deps.isStopped()) {
        break
      }
      if (!deps.watchedBoards.has(bId)) {
        continue
      }
      totalLaunched += await drainSingleBoardClaimableTasks(deps, bId, roleFilter)
    }
    return totalLaunched
  }

  // Global concurrency cap is active: dispatch at most 1 task per board per pass
  // rotating from roundRobinCursor so no busy board can starve others.
  const snapshotCache = new Map<string, BoardSnapshot | null>()
  let totalLaunched = 0

  while (!deps.isStopped() && hasGlobalCapacity(deps.getState(), deps.getFsmConfig())) {
    let launchedInPass = 0
    const order = getRoundRobinBoardOrder(
      [...deps.watchedBoards.keys()],
      deps.getState().roundRobinCursor,
    )

    for (const bId of order) {
      if (deps.isStopped() || !hasGlobalCapacity(deps.getState(), deps.getFsmConfig())) {
        break
      }
      if (!deps.watchedBoards.has(bId)) {
        continue
      }
      if (!hasRoleCapacity(deps.getState(), deps.getFsmConfig(), roleFilter, bId)) {
        continue
      }

      let snapshot = snapshotCache.get(bId)
      if (snapshot === undefined) {
        snapshot = await fetchClaimableSnapshotForBoard(deps, bId, roleFilter)
        snapshotCache.set(bId, snapshot)
      }
      if (!snapshot || !deps.watchedBoards.has(bId)) {
        continue
      }

      const launched = await dispatchFromBoardSnapshot(deps, bId, snapshot, roleFilter, 1)
      if (launched > 0) {
        launchedInPass += launched
        totalLaunched += launched
      }
    }

    if (launchedInPass === 0) {
      break
    }
  }

  return totalLaunched
}
