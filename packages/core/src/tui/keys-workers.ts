import { clampActivityScroll, clampWorkerSelection, getPaneMaxScrollOffset } from './navigation'
import type {
  CockpitAction,
  CockpitPausedRoleItem,
  CockpitState,
  CockpitWorkerItem,
  HandleCockpitKeyOptions,
} from './types'
import { formatShortWorktreePath, getFilteredWorkersViewData } from './workers-state'

export function handleWorkersKey(
  state: CockpitState,
  key: string,
  pageSize: number,
  options: HandleCockpitKeyOptions,
): { state: CockpitState; action: CockpitAction } {
  const halfPage = Math.max(1, Math.floor(pageSize / 2))
  const isNarrowWorkerOutput =
    Boolean(state.activeWorkerLog) && options.width !== undefined && options.width < 80
  const workerLogMaxScroll = getPaneMaxScrollOffset(options.hitMap, 'workers_log')
  const filteredFleet = getFilteredWorkersViewData(state)
  const filteredWorkers = filteredFleet.workers
  const filteredPaused = filteredFleet.pausedRoles
  const filteredRecentWorkers = filteredFleet.recentEntries.map((entry) => entry.worker)
  const filteredActivity = filteredFleet.runnerActivity

  // Toggle compact vs verbose tool output inside live worker stream viewer (`v`)
  if (key === 'v' && state.activeWorkerLog) {
    const nextVerbose = !state.activeWorkerLog.verboseTools
    const { renderedLineCount: _staleRenderedLineCount, ...restWorkerLog } = state.activeWorkerLog
    return {
      state: {
        ...state,
        activeWorkerLog: {
          ...restWorkerLog,
          verboseTools: nextVerbose,
          ...(state.activeWorkerLog.followBottom !== false ? { scroll: 0 } : {}),
        },
        statusMessage: state.activeWorkerLog.rawMode
          ? `Tool output set to ${nextVerbose ? 'verbose' : 'compact'} (press m for stream view).`
          : `Tool output: ${nextVerbose ? 'verbose' : 'compact'} (press v to toggle).`,
      },
      action: { type: 'none' },
    }
  }

  // Toggle formatted structured stream vs raw log debugging view (`m`)
  if (key === 'm' && state.activeWorkerLog) {
    const nextRaw = !state.activeWorkerLog.rawMode
    const { renderedLineCount: _staleRenderedLineCount, ...restWorkerLog } = state.activeWorkerLog
    return {
      state: {
        ...state,
        activeWorkerLog: {
          ...restWorkerLog,
          rawMode: nextRaw,
          scroll: 0,
          followBottom: true,
        },
        statusMessage: nextRaw
          ? `Viewing raw log (${state.activeWorkerLog.taskKey}) — press m for stream view.`
          : `Viewing structured stream (${state.activeWorkerLog.taskKey}) — press m for raw log.`,
      },
      action: { type: 'none' },
    }
  }

  // Lightweight board filter toggle (`All` vs individual board) inside 4 Workers
  if (key === 'b' && !state.activeWorkerLog) {
    if (!filteredFleet.isMultiBoard) {
      return {
        state: { ...state, statusMessage: 'Workers filter applies when >1 board is watched.' },
        action: { type: 'none' },
      }
    }
    const cycleIds: Array<string | null> = [null, ...filteredFleet.filterBoards.map((b) => b.id)]
    const curIdx = cycleIds.indexOf(filteredFleet.activeFilterId)
    const nextFilterId = cycleIds[(curIdx + 1) % cycleIds.length] ?? null
    const nextBoard = nextFilterId
      ? filteredFleet.filterBoards.find((b) => b.id === nextFilterId)
      : null
    return {
      state: {
        ...state,
        workersBoardFilter: nextFilterId,
        selectedWorkerIndex: 0,
        activityLogScroll: 0,
        expandedActivityIndex: null,
        statusMessage: nextBoard
          ? `Workers filter: ${nextBoard.key} (${nextBoard.name}) · press b for next`
          : 'Workers filter: All boards',
      },
      action: { type: 'none' },
    }
  }

  if (key === 'j' || key === '\u001b[B' || key === '\u001bOB') {
    if (isNarrowWorkerOutput) {
      return {
        state: clampActivityScroll(state, -1, workerLogMaxScroll),
        action: { type: 'none' },
      }
    }
    return {
      state: clampWorkerSelection(state, state.selectedWorkerIndex + 1),
      action: { type: 'none' },
    }
  }

  if (key === 'k' || key === '\u001b[A' || key === '\u001bOA') {
    if (isNarrowWorkerOutput) {
      return {
        state: clampActivityScroll(state, 1, workerLogMaxScroll),
        action: { type: 'none' },
      }
    }
    return {
      state: clampWorkerSelection(state, state.selectedWorkerIndex - 1),
      action: { type: 'none' },
    }
  }

  if (key === 'g' || key === '\u001b[H' || key === '\u001bOH' || key === '\u001b[1~') {
    if (isNarrowWorkerOutput && state.activeWorkerLog) {
      const fallbackMax = Math.max(
        0,
        (state.activeWorkerLog.renderedLineCount ?? state.activeWorkerLog.lines.length) - 1,
      )
      const maxScroll =
        workerLogMaxScroll !== undefined ? Math.max(0, workerLogMaxScroll) : fallbackMax
      return {
        state: {
          ...state,
          activeWorkerLog: {
            ...state.activeWorkerLog,
            scroll: maxScroll,
            followBottom: maxScroll === 0,
          },
        },
        action: { type: 'none' },
      }
    }
    return {
      state: clampWorkerSelection(state, 0),
      action: { type: 'none' },
    }
  }

  if (key === 'G' || key === '\u001b[F' || key === '\u001bOF' || key === '\u001b[4~') {
    if (state.activeWorkerLog) {
      return {
        state: {
          ...state,
          activeWorkerLog: {
            ...state.activeWorkerLog,
            scroll: 0,
            followBottom: true,
          },
          statusMessage: `Following live output (${state.activeWorkerLog.taskKey}).`,
        },
        action: { type: 'none' },
      }
    }
    const total = filteredWorkers.length + filteredPaused.length + filteredRecentWorkers.length
    return {
      state: {
        ...clampWorkerSelection(state, Math.max(0, total - 1)),
        activityLogScroll: 0,
      },
      action: { type: 'none' },
    }
  }

  if (key === 'e' && !state.activeWorkerLog) {
    const total = filteredActivity.length
    if (total === 0) {
      return {
        state: { ...state, statusMessage: 'No activity log entries to expand.' },
        action: { type: 'none' },
      }
    }
    if (state.expandedActivityIndex != null) {
      return {
        state: {
          ...state,
          expandedActivityIndex: null,
          statusMessage: 'Collapsed activity entry.',
        },
        action: { type: 'none' },
      }
    }
    const targetIdx = Math.max(0, Math.min(total - 1, total - 1 - state.activityLogScroll))
    return {
      state: {
        ...state,
        expandedActivityIndex: targetIdx,
        statusMessage: 'Expanded activity entry (J/K prev/next · e/Esc collapse).',
      },
      action: { type: 'none' },
    }
  }

  if (key === 'J') {
    if (!state.activeWorkerLog && state.expandedActivityIndex != null) {
      const total = filteredActivity.length
      const nextIdx = Math.min(Math.max(0, total - 1), state.expandedActivityIndex + 1)
      return {
        state: { ...state, expandedActivityIndex: nextIdx },
        action: { type: 'none' },
      }
    }
    return {
      state: clampActivityScroll(state, -1, workerLogMaxScroll),
      action: { type: 'none' },
    }
  }

  if (key === 'K') {
    if (!state.activeWorkerLog && state.expandedActivityIndex != null) {
      const nextIdx = Math.max(0, state.expandedActivityIndex - 1)
      return {
        state: { ...state, expandedActivityIndex: nextIdx },
        action: { type: 'none' },
      }
    }
    return {
      state: clampActivityScroll(state, 1, workerLogMaxScroll),
      action: { type: 'none' },
    }
  }

  if (key === '\u0004') {
    return {
      state: clampActivityScroll(state, -halfPage, workerLogMaxScroll),
      action: { type: 'none' },
    }
  }

  if (key === '\u0015') {
    return {
      state: clampActivityScroll(state, halfPage, workerLogMaxScroll),
      action: { type: 'none' },
    }
  }

  if (key === '\u001b[5~' || key === '[') {
    if (!state.activeWorkerLog && state.expandedActivityIndex != null) {
      const nextIdx = Math.max(0, state.expandedActivityIndex - 1)
      return {
        state: { ...state, expandedActivityIndex: nextIdx },
        action: { type: 'none' },
      }
    }
    return {
      state: clampActivityScroll(state, halfPage, workerLogMaxScroll),
      action: { type: 'none' },
    }
  }

  if (key === '\u001b[6~' || key === ']') {
    if (!state.activeWorkerLog && state.expandedActivityIndex != null) {
      const total = filteredActivity.length
      const nextIdx = Math.min(Math.max(0, total - 1), state.expandedActivityIndex + 1)
      return {
        state: { ...state, expandedActivityIndex: nextIdx },
        action: { type: 'none' },
      }
    }
    return {
      state: clampActivityScroll(state, -halfPage, workerLogMaxScroll),
      action: { type: 'none' },
    }
  }

  const pausedRoleToWorkerItem = (paused: CockpitPausedRoleItem): CockpitWorkerItem => {
    const roleAgent =
      state.roleSlots.find(
        (slot) =>
          slot.role === paused.role &&
          (!paused.boardId || !slot.boardId || slot.boardId === paused.boardId),
      )?.agent ?? 'claude-code'
    return {
      taskId: paused.taskId,
      taskKey: paused.taskKey,
      ...(paused.boardId ? { boardId: paused.boardId } : {}),
      ...(paused.boardKey ? { boardKey: paused.boardKey } : {}),
      role: paused.role,
      agent: roleAgent,
      runId: paused.runId,
      ...(paused.sessionId ? { sessionId: paused.sessionId } : {}),
      worktreePath: paused.worktreePath,
      ...(paused.inPlace !== undefined ? { inPlace: paused.inPlace } : {}),
      state: paused.reason === 'blocked' ? 'blocked' : 'error',
      host: 'headless',
      target: paused.target?.target ?? paused.worktreePath,
      ...(paused.target?.logPath ? { logPath: paused.target.logPath } : {}),
      ...(paused.target?.pid !== undefined ? { pid: paused.target.pid } : {}),
      ...(paused.exitCode !== undefined ? { exitCode: paused.exitCode } : {}),
      attentionReason: paused.reason,
      startedAt: paused.startedAt ?? Date.now(),
    }
  }

  if (key === '\r' || key === '\n') {
    const idx = Math.max(0, state.selectedWorkerIndex)
    if (idx < filteredWorkers.length) {
      const worker = filteredWorkers[idx]!
      if (worker.state !== 'working') {
        return {
          state: {
            ...state,
            statusMessage: `Taking over ${worker.taskKey} (${worker.agent}) in ${formatShortWorktreePath(worker.worktreePath)}…`,
          },
          action: { type: 'takeover_worker', worker, stopRunning: false },
        }
      }
      return {
        state: {
          ...state,
          statusMessage: `Viewing output for ${worker.taskKey} (${worker.host}:${worker.target})…`,
        },
        action: { type: 'focus_worker', worker },
      }
    }
    const pausedIdx = idx - filteredWorkers.length
    if (pausedIdx >= 0 && pausedIdx < filteredPaused.length) {
      const paused = filteredPaused[pausedIdx]!
      const worker = pausedRoleToWorkerItem(paused)
      return {
        state: {
          ...state,
          statusMessage: `Taking over ${worker.taskKey} (${worker.agent}) in ${formatShortWorktreePath(worker.worktreePath)}…`,
        },
        action: { type: 'takeover_worker', worker, stopRunning: false },
      }
    }
    const recentIdx = idx - filteredWorkers.length - filteredPaused.length
    const recentWorker = filteredRecentWorkers[recentIdx]
    if (recentWorker) {
      return {
        state: {
          ...state,
          statusMessage: `Viewing log for ${recentWorker.taskKey} (${recentWorker.host}:${recentWorker.target})…`,
        },
        action: { type: 'focus_worker', worker: recentWorker },
      }
    }
    return {
      state: { ...state, statusMessage: 'No active worker selected.' },
      action: { type: 'none' },
    }
  }

  if (key === 'f' || key === 'l') {
    const idx = Math.max(0, state.selectedWorkerIndex)
    if (idx < filteredWorkers.length) {
      const worker = filteredWorkers[idx]!
      return {
        state: {
          ...state,
          statusMessage: `Viewing output for ${worker.taskKey} (${worker.host}:${worker.target})…`,
        },
        action: { type: 'focus_worker', worker },
      }
    }
    const pausedIdx = idx - filteredWorkers.length
    if (pausedIdx >= 0 && pausedIdx < filteredPaused.length) {
      const paused = filteredPaused[pausedIdx]!
      if (paused.target?.logPath) {
        const worker = pausedRoleToWorkerItem(paused)
        return {
          state: {
            ...state,
            statusMessage: `Viewing output for ${worker.taskKey} (${worker.host}:${worker.target})…`,
          },
          action: { type: 'focus_worker', worker },
        }
      }
      if (key === 'f') {
        const roleLabel =
          filteredFleet.isMultiBoard && paused.boardKey
            ? `${paused.boardKey} · ${paused.role}`
            : paused.role
        return {
          state: { ...state, statusMessage: `Resuming role "${roleLabel}"…` },
          action: {
            type: 'resume_role',
            role: paused.role,
            ...(paused.boardId ? { boardId: paused.boardId } : {}),
            ...(paused.boardKey ? { boardKey: paused.boardKey } : {}),
          },
        }
      }
      return {
        state: { ...state, statusMessage: `No log available for paused role "${paused.role}".` },
        action: { type: 'none' },
      }
    }
    const recentIdx = idx - filteredWorkers.length - filteredPaused.length
    const recentWorker = filteredRecentWorkers[recentIdx]
    if (recentWorker) {
      return {
        state: {
          ...state,
          statusMessage: `Viewing log for ${recentWorker.taskKey} (${recentWorker.host}:${recentWorker.target})…`,
        },
        action: { type: 'focus_worker', worker: recentWorker },
      }
    }
    return {
      state: { ...state, statusMessage: 'No active worker selected.' },
      action: { type: 'none' },
    }
  }

  if (key === 'a') {
    const idx = Math.max(0, state.selectedWorkerIndex)
    if (idx < filteredWorkers.length) {
      const worker = filteredWorkers[idx]!
      if (worker.state === 'working') {
        const shortWorktree = formatShortWorktreePath(worker.worktreePath)
        const supersededBy =
          worker.inPlace === true && !worker.sessionId
            ? [...state.workers, ...(state.recentWorkers ?? [])]
                .filter(
                  (candidate) =>
                    candidate.runId !== worker.runId &&
                    candidate.agent === worker.agent &&
                    candidate.worktreePath === worker.worktreePath &&
                    (candidate.startedAt > worker.startedAt ||
                      (candidate.startedAt === worker.startedAt &&
                        (candidate.endedAt ?? candidate.startedAt) ===
                          (worker.endedAt ?? worker.startedAt) &&
                        candidate.runId.localeCompare(worker.runId) > 0)),
                )
                .toSorted((a, b) => {
                  const aActivity = a.endedAt ?? a.startedAt
                  const bActivity = b.endedAt ?? b.startedAt
                  if (bActivity !== aActivity) {
                    return bActivity - aActivity
                  }
                  if (b.startedAt !== a.startedAt) {
                    return b.startedAt - a.startedAt
                  }
                  return b.runId.localeCompare(a.runId)
                })[0]
            : undefined
        const takeoverWarning = supersededBy
          ? `Superseded in-place by ${supersededBy.taskKey} — safe fallback will launch`
          : null
        return {
          state: {
            ...state,
            confirmTakeoverWorker: worker,
            confirmTakeoverWarning: takeoverWarning,
            statusMessage: takeoverWarning
              ? `Stop ${worker.taskKey} & take over? (${takeoverWarning}) [y/N]`
              : `Stop headless run and take over interactively in ${shortWorktree}? [y/N]`,
          },
          action: { type: 'none' },
        }
      }
      return {
        state: {
          ...state,
          statusMessage: `Taking over ${worker.taskKey} (${worker.agent}) in ${formatShortWorktreePath(worker.worktreePath)}…`,
        },
        action: { type: 'takeover_worker', worker, stopRunning: false },
      }
    }
    const pausedIdx = idx - filteredWorkers.length
    if (pausedIdx >= 0 && pausedIdx < filteredPaused.length) {
      const paused = filteredPaused[pausedIdx]!
      const worker = pausedRoleToWorkerItem(paused)
      return {
        state: {
          ...state,
          statusMessage: `Taking over ${worker.taskKey} (${worker.agent}) in ${formatShortWorktreePath(worker.worktreePath)}…`,
        },
        action: { type: 'takeover_worker', worker, stopRunning: false },
      }
    }
    const recentIdx = idx - filteredWorkers.length - filteredPaused.length
    const recentWorker = filteredRecentWorkers[recentIdx]
    if (recentWorker) {
      return {
        state: {
          ...state,
          statusMessage: `Taking over ${recentWorker.taskKey} (${recentWorker.agent}) in ${formatShortWorktreePath(recentWorker.worktreePath)}…`,
        },
        action: { type: 'takeover_worker', worker: recentWorker, stopRunning: false },
      }
    }
    return {
      state: { ...state, statusMessage: 'No worker selected.' },
      action: { type: 'none' },
    }
  }

  if (key === 's' || key === 'X') {
    const idx = Math.max(0, state.selectedWorkerIndex)
    const worker = idx < filteredWorkers.length ? filteredWorkers[idx] : undefined
    if (!worker) {
      const recentIdx = idx - filteredWorkers.length - filteredPaused.length
      if (recentIdx >= 0 && recentIdx < filteredRecentWorkers.length) {
        return {
          state: { ...state, statusMessage: 'Worker has already finished.' },
          action: { type: 'none' },
        }
      }
      return {
        state: { ...state, statusMessage: 'No active worker selected.' },
        action: { type: 'none' },
      }
    }
    return {
      state: {
        ...state,
        confirmStopWorker: worker,
        statusMessage: `Stop worker ${worker.taskKey} (${worker.host}:${worker.target})? [y/N]`,
      },
      action: { type: 'none' },
    }
  }

  if (key === 'u') {
    const pausedIdx = state.selectedWorkerIndex - filteredWorkers.length
    const targetPaused =
      (pausedIdx >= 0 ? filteredPaused[pausedIdx] : undefined) ?? filteredPaused[0]
    if (!targetPaused) {
      return {
        state: { ...state, statusMessage: 'No paused roles to resume.' },
        action: { type: 'none' },
      }
    }
    const roleLabel =
      filteredFleet.isMultiBoard && targetPaused.boardKey
        ? `${targetPaused.boardKey} · ${targetPaused.role}`
        : targetPaused.role
    return {
      state: { ...state, statusMessage: `Resuming role "${roleLabel}"…` },
      action: {
        type: 'resume_role',
        role: targetPaused.role,
        ...(targetPaused.boardId ? { boardId: targetPaused.boardId } : {}),
        ...(targetPaused.boardKey ? { boardKey: targetPaused.boardKey } : {}),
      },
    }
  }

  return { state, action: { type: 'none' } }
}
