import { existsSync } from 'node:fs'
import { buildWorkerLogPath } from './host-spawner'
import {
  updateWorkerRunManifest,
  writeWorkerRunManifest,
  type WorkerRunManifest,
  type WorkerRunStatus,
} from './run-manifests'
import type { RunnerSlot, SlotExitResolution, SlotExitTaskObservation } from './runner-state'
import type { WorktreeProvider } from './worktree'

export function persistStartedWorkerManifest(params: {
  repoRoot: string
  projectId: string
  slot: RunnerSlot
  pid?: number
  checkpoint?: string | null
}): void {
  const { repoRoot, projectId, slot, pid, checkpoint } = params
  if (!existsSync(repoRoot)) {
    return
  }
  try {
    const logPath =
      slot.target?.logPath ??
      slot.target?.target ??
      buildWorkerLogPath(repoRoot, slot.taskKey, slot.runId)
    writeWorkerRunManifest(repoRoot, {
      runId: slot.runId,
      pid: pid ?? slot.target?.pid ?? null,
      taskId: slot.taskId,
      taskKey: slot.taskKey,
      role: slot.role,
      agent: slot.agent,
      ...(slot.model ? { model: slot.model } : {}),
      ...(slot.thinking ? { thinking: slot.thinking } : {}),
      worktreePath: slot.worktreePath,
      logPath,
      startedAt: slot.startedAt,
      endedAt: null,
      exitCode: null,
      status: 'running',
      launchMode: 'runner',
      summary: null,
      projectId,
      boardId: slot.boardId,
      ...(slot.dispatchedStatus ? { preLaunchStatus: slot.dispatchedStatus } : {}),
      preLaunchCheckpoint: checkpoint ?? null,
      ...(slot.sessionId ? { sessionId: slot.sessionId } : {}),
      inPlace: slot.inPlace,
    })
  } catch {
    // Best-effort manifest persistence
  }
}

export interface ExitManifestMeta {
  status: Exclude<WorkerRunStatus, 'running'>
  summary: string
}

export function deriveExitManifestMeta(params: {
  resolution: SlotExitResolution
  exitCode: number | null
  signal?: string | null
  observation: SlotExitTaskObservation | null
  reapedPostHandoff?: boolean
  reapedLeaseExpired?: boolean
}): ExitManifestMeta | null {
  const { resolution, exitCode, signal, observation, reapedPostHandoff, reapedLeaseExpired } =
    params

  switch (resolution.outcome) {
    case 'detached':
      return null
    case 'handoff':
      return {
        status: 'completed',
        summary: reapedPostHandoff
          ? `Handed off${observation?.status ? ` (${observation.status})` : ''} (reaped lingering worker)`
          : exitCode !== 0
            ? `Handed off${observation?.status ? ` (${observation.status})` : ''} (exited with ${exitCode === null ? (signal ?? 'unknown') : `code ${String(exitCode)}`})`
            : `Handed off${observation?.status ? ` (${observation.status})` : ''}`,
      }
    case 'observation_unavailable':
      return {
        status: 'needs_attention',
        summary: 'Exited cleanly; post-exit task observation failed after retries',
      }
    case 'task_locked':
      return {
        status: 'completed',
        summary: 'Already claimed by another worker',
      }
    case 'operator_stopped':
      return {
        status: 'stopped',
        summary: 'Stopped by operator',
      }
    case 'board_dropped':
      return {
        status: 'stopped',
        summary: 'Board archived or removed while worker was running',
      }
    case 'paused':
      return {
        status:
          resolution.pausedRole?.reason === 'crash_without_handoff' ? 'failed' : 'needs_attention',
        summary:
          resolution.pausedRole?.reason === 'crash_without_handoff'
            ? `Exited with code ${exitCode === null ? (signal ?? 'unknown') : String(exitCode)}`
            : resolution.pausedRole?.reason === 'blocked'
              ? 'Blocked'
              : 'Exited without handoff',
      }
    case 'task_blocked':
      return {
        status: 'needs_attention',
        summary: 'Blocked by prerequisites',
      }
    case 'no_progress':
      return {
        status: 'needs_attention',
        summary: `Exited without claiming (${resolution.taskStatus ?? 'claimable'})`,
      }
    case 'lease_expired':
      return {
        status: 'needs_attention',
        summary: reapedLeaseExpired
          ? 'Lease expired while worker hung; reaped process group'
          : 'Lease expired before handoff',
      }
    case 'circuit_breaker_tripped':
      return {
        status: 'needs_attention',
        summary: 'Circuit breaker tripped (no progress)',
      }
    default: {
      const exhaustive: never = resolution.outcome
      return exhaustive
    }
  }
}

export function persistFinishedWorkerManifest(params: {
  repoRoot: string
  projectId: string
  slot: RunnerSlot
  endedAt: number
  exitCode: number | null
  meta: ExitManifestMeta
}): WorkerRunManifest {
  const { repoRoot, projectId, slot, endedAt, exitCode, meta } = params
  const logPath =
    slot.target?.logPath ??
    slot.target?.target ??
    buildWorkerLogPath(repoRoot, slot.taskKey, slot.runId)

  let finishedManifest: WorkerRunManifest | null = null
  if (existsSync(repoRoot)) {
    try {
      finishedManifest = updateWorkerRunManifest(
        repoRoot,
        {
          taskKey: slot.taskKey,
          runId: slot.runId,
          logPath,
        },
        {
          endedAt,
          exitCode,
          status: meta.status,
          summary: meta.summary,
          ...(slot.sessionId ? { sessionId: slot.sessionId } : {}),
        },
      )
    } catch {
      // Best-effort manifest update
    }
  }

  if (!finishedManifest) {
    finishedManifest = {
      runId: slot.runId,
      pid: slot.target?.pid ?? null,
      taskId: slot.taskId,
      taskKey: slot.taskKey,
      role: slot.role,
      agent: slot.agent,
      ...(slot.model ? { model: slot.model } : {}),
      ...(slot.thinking ? { thinking: slot.thinking } : {}),
      worktreePath: slot.worktreePath,
      logPath,
      startedAt: slot.startedAt,
      endedAt,
      exitCode,
      status: meta.status,
      launchMode: 'runner',
      summary: meta.summary,
      projectId,
      boardId: slot.boardId,
      ...(slot.sessionId ? { sessionId: slot.sessionId } : {}),
      inPlace: slot.inPlace,
    }
  }

  return finishedManifest
}

export async function cleanupAndLogSlotOutcome(params: {
  repoRoot: string
  slot: RunnerSlot
  roleLabel: string
  resolution: SlotExitResolution
  exitCode: number | null
  signal?: string | null
  lastStderrLine?: string
  observation: SlotExitTaskObservation | null
  worktreeProvider: WorktreeProvider
  log: (message: string) => void
}): Promise<void> {
  const {
    repoRoot,
    slot,
    roleLabel,
    resolution,
    exitCode,
    signal,
    lastStderrLine,
    observation,
    worktreeProvider,
    log,
  } = params

  switch (resolution.outcome) {
    case 'detached':
      break
    case 'operator_stopped':
      log(
        slot.inPlace
          ? `Stopped worker for ${slot.taskKey} (operator request).`
          : `Stopped worker for ${slot.taskKey} (operator request); preserved worktree at ${slot.worktreePath}.`,
      )
      break
    case 'board_dropped': {
      const exitDetail =
        exitCode === null ? `signal ${signal ?? 'unknown'}` : `code ${String(exitCode)}`
      log(
        slot.inPlace
          ? `Worker for ${slot.taskKey} (${roleLabel}) exited (${exitDetail}) after board was dropped; released slot without pausing.`
          : `Worker for ${slot.taskKey} (${roleLabel}) exited (${exitDetail}) after board was dropped; released slot without pausing and preserved worktree at ${slot.worktreePath}.`,
      )
      break
    }
    case 'paused': {
      const reason = resolution.pausedRole?.reason ?? 'exit_without_handoff'
      const exitDetail =
        reason === 'crash_without_handoff'
          ? `, exit=${exitCode === null ? (signal ?? 'unknown') : String(exitCode)}`
          : ''
      const stderrDetail = lastStderrLine ? ` · stderr: ${lastStderrLine}` : ''
      log(
        slot.inPlace
          ? `Paused role "${roleLabel}" (${reason}${exitDetail}) for ${slot.taskKey}${stderrDetail}.`
          : `Paused role "${roleLabel}" (${reason}${exitDetail}) for ${slot.taskKey}${stderrDetail}; preserved worktree at ${slot.worktreePath}.`,
      )
      break
    }
    case 'observation_unavailable': {
      log(
        resolution.warning ??
          (slot.inPlace
            ? `Warning: could not verify post-exit task state for ${slot.taskKey} (${roleLabel}) after retries; released slot without pausing role.`
            : `Warning: could not verify post-exit task state for ${slot.taskKey} (${roleLabel}) after retries; released slot without pausing role and preserved worktree at ${slot.worktreePath}.`),
      )
      break
    }
    case 'task_locked': {
      const removal = await worktreeProvider.removeWorktree(slot.worktreePath, {
        repoRoot,
        inPlace: slot.inPlace,
      })
      log(
        `Task ${slot.taskKey} already claimed by another worker${resolution.otherLeaseRun ? ` (${resolution.otherLeaseRun})` : ''}; cleaned up slot without pausing "${roleLabel}"${removal.removed ? ' and removed clean worktree' : ''}.`,
      )
      break
    }
    case 'task_blocked': {
      const removal = await worktreeProvider.removeWorktree(slot.worktreePath, {
        repoRoot,
        inPlace: slot.inPlace,
      })
      const worktreeSuffix =
        slot.inPlace || removal.reason === 'in_place'
          ? ''
          : `; ${removal.removed ? 'removed clean worktree' : `preserved worktree (${removal.reason ?? 'preserved'})`}`
      log(
        `Worker for ${slot.taskKey} exited without claiming (task blocked by prerequisites: ${(resolution.blockers ?? []).join(', ')})${worktreeSuffix}.`,
      )
      break
    }
    case 'no_progress': {
      const removal = await worktreeProvider.removeWorktree(slot.worktreePath, {
        repoRoot,
        inPlace: slot.inPlace,
      })
      const worktreeSuffix =
        slot.inPlace || removal.reason === 'in_place'
          ? ''
          : `; ${removal.removed ? 'removed clean worktree' : `preserved worktree (${removal.reason ?? 'preserved'})`}`
      log(
        `Worker for ${slot.taskKey} exited without claiming or handing off (still unclaimed in "${resolution.taskStatus ?? 'claimable'}" for "${roleLabel}")${worktreeSuffix}.`,
      )
      break
    }
    case 'lease_expired': {
      if (resolution.warning) {
        log(resolution.warning)
      }
      const removal = await worktreeProvider.removeWorktree(slot.worktreePath, {
        repoRoot,
        inPlace: slot.inPlace,
      })
      const worktreeSuffix =
        slot.inPlace || removal.reason === 'in_place'
          ? ''
          : `; ${removal.removed ? 'removed clean worktree' : `preserved worktree (${removal.reason ?? 'preserved'})`}`
      log(
        `Lease expired for ${slot.taskKey} (${roleLabel})${resolution.circuitBreaker?.trippedAt ? ' (circuit breaker tripped)' : ''}${worktreeSuffix}.`,
      )
      break
    }
    case 'circuit_breaker_tripped': {
      const removal = await worktreeProvider.removeWorktree(slot.worktreePath, {
        repoRoot,
        inPlace: slot.inPlace,
      })
      const baseWarning =
        resolution.warning ?? `Warning: circuit breaker tripped for ${slot.taskKey} (${roleLabel}).`
      if (slot.inPlace || removal.reason === 'in_place') {
        log(baseWarning)
      } else {
        const worktreeNote = removal.removed
          ? 'removed clean worktree'
          : `preserved worktree (${removal.reason ?? 'preserved'})`
        log(`${baseWarning} (${worktreeNote}).`)
      }
      break
    }
    case 'handoff': {
      if (resolution.warning) {
        log(resolution.warning)
      }
      const removal = await worktreeProvider.removeWorktree(slot.worktreePath, {
        repoRoot,
        inPlace: slot.inPlace,
      })
      if (slot.inPlace || removal.reason === 'in_place') {
        const stageNote = observation?.status ? ` (${observation.status})` : ''
        log(`Completed handoff for ${slot.taskKey}${stageNote}.`)
      } else if (removal.removed) {
        log(`Removed clean worktree for ${slot.taskKey} after handoff.`)
      } else {
        log(
          `Preserved worktree for ${slot.taskKey} (${removal.reason ?? 'preserved'}) after handoff.`,
        )
      }
      break
    }
  }
}
