import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import type { BoardSnapshot, BoardTaskSummary } from './mcp-client'
import { extractWorkerSessionIdFromLog } from './worker-log-tailer'
import { sanitizeTaskKey } from './worktree'

export const DEFAULT_MAX_RECENT_WORKERS = 20

export const WorkerRunStatusSchema = z.enum([
  'running',
  'completed',
  'needs_attention',
  'failed',
  'stopped',
])

export type WorkerRunStatus = z.infer<typeof WorkerRunStatusSchema>

export const WorkerLaunchModeSchema = z.enum(['manual', 'runner'])

export type WorkerLaunchMode = z.infer<typeof WorkerLaunchModeSchema>

export const WorkerRunManifestSchema = z.object({
  runId: z.string().min(1),
  pid: z.number().int().positive().nullable().optional(),
  taskId: z.string().min(1),
  taskKey: z.string().min(1),
  role: z.string().min(1),
  agent: z.string().min(1),
  model: z.string().min(1).optional(),
  thinking: z.string().min(1).optional(),
  worktreePath: z.string().min(1),
  logPath: z.string().min(1),
  startedAt: z.number().finite(),
  endedAt: z.number().finite().nullable().optional(),
  exitCode: z.number().int().nullable().optional(),
  status: WorkerRunStatusSchema,
  launchMode: WorkerLaunchModeSchema,
  summary: z.string().nullable().optional(),
  projectId: z.string().min(1).optional(),
  boardId: z.string().min(1).optional(),
  preLaunchStatus: z.string().optional(),
  preLaunchCheckpoint: z.string().nullable().optional(),
  sessionId: z.string().min(1).nullable().optional(),
  inPlace: z.boolean().optional(),
})

export type WorkerRunManifest = z.infer<typeof WorkerRunManifestSchema>

export type ManifestProcessKillFn = (pid: number, signal?: NodeJS.Signals | number) => void

export function buildWorkerManifestPath(repoRoot: string, taskKey: string, runId: string): string {
  const safeKey = sanitizeTaskKey(taskKey || 'task')
  const shortRun = runId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'run'
  return join(repoRoot, '.supersonic', 'runs', `${safeKey}-${shortRun}.json`)
}

export function manifestPathForLogPath(logPath: string): string {
  if (logPath.endsWith('.log')) {
    return `${logPath.slice(0, -4)}.json`
  }
  return `${logPath}.json`
}

export function resolveWorkerManifestPath(
  repoRoot: string,
  manifest: Pick<WorkerRunManifest, 'taskKey' | 'runId' | 'logPath'>,
): string {
  if (manifest.logPath && manifest.logPath.endsWith('.log')) {
    return manifestPathForLogPath(manifest.logPath)
  }
  return buildWorkerManifestPath(repoRoot, manifest.taskKey, manifest.runId)
}

export function isProcessAlive(
  pid: number | null | undefined,
  killProcess: ManifestProcessKillFn = process.kill.bind(process),
): boolean {
  if (pid === null || pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    killProcess(pid, 0)
    return true
  } catch (err) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? (err as { code?: unknown }).code
        : undefined
    return code === 'EPERM'
  }
}

export function writeWorkerRunManifest(repoRoot: string, manifest: WorkerRunManifest): string {
  const parsed = WorkerRunManifestSchema.parse(manifest)
  const manifestPath = resolveWorkerManifestPath(repoRoot, parsed)
  mkdirSync(dirname(manifestPath), { recursive: true })
  const tmpPath = `${manifestPath}.tmp.${String(process.pid)}.${String(Date.now())}.${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(tmpPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
  renameSync(tmpPath, manifestPath)
  return manifestPath
}

export function readWorkerRunManifest(manifestPath: string): WorkerRunManifest | null {
  if (!existsSync(manifestPath)) {
    return null
  }
  try {
    const raw = readFileSync(manifestPath, 'utf8')
    const json: unknown = JSON.parse(raw)
    const parsed = WorkerRunManifestSchema.safeParse(json)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export function updateWorkerRunManifest(
  repoRoot: string,
  target: Pick<WorkerRunManifest, 'taskKey' | 'runId' | 'logPath'>,
  patch: Partial<
    Pick<
      WorkerRunManifest,
      | 'pid'
      | 'endedAt'
      | 'exitCode'
      | 'status'
      | 'summary'
      | 'worktreePath'
      | 'logPath'
      | 'sessionId'
      | 'inPlace'
    >
  >,
): WorkerRunManifest | null {
  const manifestPath = resolveWorkerManifestPath(repoRoot, target)
  const existing = readWorkerRunManifest(manifestPath)
  if (!existing) {
    return null
  }
  const updated: WorkerRunManifest = {
    ...existing,
    ...patch,
  }
  writeWorkerRunManifest(repoRoot, updated)
  return updated
}

export function captureWorkerSessionIdFromLog(
  repoRoot: string,
  target: Pick<WorkerRunManifest, 'agent' | 'taskKey' | 'runId' | 'logPath' | 'sessionId'>,
): string | undefined {
  const existing = target.sessionId?.trim() || undefined
  const extracted = extractWorkerSessionIdFromLog(target.agent, target.logPath)
  if (!extracted) {
    return existing
  }
  if (extracted !== existing && existsSync(repoRoot)) {
    try {
      updateWorkerRunManifest(
        repoRoot,
        {
          taskKey: target.taskKey,
          runId: target.runId,
          logPath: target.logPath,
        },
        { sessionId: extracted },
      )
    } catch {
      // Best-effort manifest session_id persistence
    }
  }
  return extracted
}

export interface ListWorkerRunManifestsOptions {
  projectId?: string
  boardId?: string
  boardIds?: readonly string[]
}

export function listWorkerRunManifests(
  repoRoot: string,
  options: ListWorkerRunManifestsOptions = {},
): Array<{ path: string; manifest: WorkerRunManifest }> {
  const runsDir = join(repoRoot, '.supersonic', 'runs')
  if (!existsSync(runsDir)) {
    return []
  }

  let names: string[]
  try {
    names = readdirSync(runsDir)
  } catch {
    return []
  }

  const allowedBoardIds =
    options.boardIds && options.boardIds.length > 0 ? new Set(options.boardIds) : null

  const results: Array<{ path: string; manifest: WorkerRunManifest }> = []
  for (const name of names) {
    if (!name.endsWith('.json')) {
      continue
    }
    const fullPath = resolve(runsDir, name)
    const manifest = readWorkerRunManifest(fullPath)
    if (!manifest) {
      continue
    }
    if (options.projectId && manifest.projectId && manifest.projectId !== options.projectId) {
      continue
    }
    if (allowedBoardIds) {
      if (manifest.boardId && !allowedBoardIds.has(manifest.boardId)) {
        continue
      }
    } else if (options.boardId && manifest.boardId && manifest.boardId !== options.boardId) {
      continue
    }
    results.push({ path: fullPath, manifest })
  }

  return results
}

export function inferExitedManifestOutcome(
  manifest: WorkerRunManifest,
  task: BoardTaskSummary | undefined,
  statuses: BoardSnapshot['board']['statuses'] | undefined,
): { status: Exclude<WorkerRunStatus, 'running'>; summary: string } {
  if (manifest.exitCode !== undefined && manifest.exitCode !== null && manifest.exitCode !== 0) {
    return {
      status: 'failed',
      summary: `Exited with code ${String(manifest.exitCode)}`,
    }
  }

  if (task) {
    const stageMeta = statuses?.[task.status]
    if (task.status.toLowerCase() === 'blocked') {
      return {
        status: 'needs_attention',
        summary: `Task is blocked (${task.status})`,
      }
    }

    if (task.lease_run === manifest.runId) {
      return {
        status: 'needs_attention',
        summary: 'Worker exited without releasing lease',
      }
    }

    const preLaunchStatus = manifest.preLaunchStatus
    const preLaunchStageMeta = preLaunchStatus ? statuses?.[preLaunchStatus] : undefined
    const wasClaimable =
      preLaunchStageMeta?.kind === 'claimable' ||
      (preLaunchStatus === undefined && stageMeta?.kind === 'claimable')
    const sameStage = preLaunchStatus
      ? task.status === preLaunchStatus
      : stageMeta?.kind === 'claimable'
    const notLeased = !task.leased && !task.lease_run
    const checkpointUnchanged =
      manifest.preLaunchCheckpoint === undefined ||
      (task.checkpoint ?? null) === manifest.preLaunchCheckpoint
    const sameRole =
      task.assignee_kind !== 'human' && (task.role === null || task.role === manifest.role)

    if (wasClaimable && sameStage && notLeased && checkpointUnchanged && sameRole) {
      return {
        status: 'needs_attention',
        summary: `Exited without claiming task (still in ${task.status})`,
      }
    }

    return {
      status: 'completed',
      summary: `Finished (${task.status})`,
    }
  }

  return {
    status: 'completed',
    summary: 'Exited while TUI was closed',
  }
}

export interface RehydrateWorkerRunsOptions {
  projectId?: string
  boardId?: string
  boardIds?: readonly string[]
  snapshot?: BoardSnapshot
  snapshotsByBoardId?: ReadonlyMap<string, BoardSnapshot>
  killProcess?: ManifestProcessKillFn
  nowMs?: number
  maxRecent?: number
}

export interface RehydrateWorkerRunsResult {
  active: WorkerRunManifest[]
  recent: WorkerRunManifest[]
  transitioned: WorkerRunManifest[]
}

export function rehydrateWorkerRuns(
  repoRoot: string,
  options: RehydrateWorkerRunsOptions = {},
): RehydrateWorkerRunsResult {
  const nowMs = options.nowMs ?? Date.now()
  const maxRecent = Math.max(0, options.maxRecent ?? DEFAULT_MAX_RECENT_WORKERS)
  const entries = listWorkerRunManifests(repoRoot, {
    ...(options.projectId ? { projectId: options.projectId } : {}),
    ...(options.boardIds ? { boardIds: options.boardIds } : {}),
    ...(!options.boardIds && options.boardId ? { boardId: options.boardId } : {}),
  })

  const tasksById = new Map<string, BoardTaskSummary>()
  const statusesByBoardId = new Map<string, BoardSnapshot['board']['statuses']>()
  if (options.snapshot) {
    statusesByBoardId.set(options.snapshot.board.id, options.snapshot.board.statuses)
    for (const task of options.snapshot.tasks) {
      tasksById.set(task.id, task)
    }
  }
  if (options.snapshotsByBoardId) {
    for (const [bId, snap] of options.snapshotsByBoardId) {
      statusesByBoardId.set(bId, snap.board.statuses)
      for (const task of snap.tasks) {
        tasksById.set(task.id, task)
      }
    }
  }

  const active: WorkerRunManifest[] = []
  const recent: WorkerRunManifest[] = []
  const transitioned: WorkerRunManifest[] = []

  for (const { manifest: rawManifest } of entries) {
    let manifest = rawManifest
    if (!manifest.sessionId?.trim() && manifest.logPath) {
      const capturedSessionId = extractWorkerSessionIdFromLog(manifest.agent, manifest.logPath)
      if (capturedSessionId) {
        manifest = {
          ...manifest,
          sessionId: capturedSessionId,
        }
        try {
          writeWorkerRunManifest(repoRoot, manifest)
        } catch {
          // Best-effort session_id persistence during rehydration
        }
      }
    }

    if (manifest.status === 'running') {
      const alive = isProcessAlive(manifest.pid, options.killProcess)
      if (alive) {
        active.push(manifest)
        continue
      }

      const inferred = inferExitedManifestOutcome(
        manifest,
        tasksById.get(manifest.taskId),
        (manifest.boardId ? statusesByBoardId.get(manifest.boardId) : undefined) ??
          options.snapshot?.board.statuses,
      )
      let endedAt = nowMs
      if (manifest.logPath && existsSync(manifest.logPath)) {
        try {
          const st = statSync(manifest.logPath)
          if (st.mtimeMs >= manifest.startedAt && st.mtimeMs <= nowMs) {
            endedAt = Math.round(st.mtimeMs)
          }
        } catch {
          // Fallback to nowMs
        }
      }

      const nextManifest: WorkerRunManifest = {
        ...manifest,
        status: inferred.status,
        endedAt,
        summary: inferred.summary,
      }
      try {
        writeWorkerRunManifest(repoRoot, nextManifest)
      } catch {
        // Best-effort manifest transition write
      }
      transitioned.push(nextManifest)
      recent.push(nextManifest)
      continue
    }

    recent.push(manifest)
  }

  active.sort((a, b) => a.startedAt - b.startedAt)
  recent.sort((a, b) => {
    const aTime = a.endedAt ?? a.startedAt
    const bTime = b.endedAt ?? b.startedAt
    if (bTime !== aTime) {
      return bTime - aTime
    }
    return b.runId.localeCompare(a.runId)
  })

  return {
    active,
    recent: recent.slice(0, maxRecent),
    transitioned,
  }
}

export function isManualExitUnclaimedNoOp(params: {
  preLaunchStatus: string
  preLaunchStageKind?: string | undefined
  preLaunchClaimable?: boolean | undefined
  preLaunchCheckpoint?: string | null | undefined
  preLaunchRole?: string | null | undefined
  preLaunchAssigneeKind?: string | null | undefined
  observedTask: Pick<
    BoardTaskSummary,
    'status' | 'role' | 'assignee_kind' | 'leased' | 'lease_run' | 'checkpoint'
  >
}): boolean {
  const {
    preLaunchStatus,
    preLaunchStageKind,
    preLaunchClaimable,
    preLaunchCheckpoint,
    preLaunchRole,
    preLaunchAssigneeKind,
    observedTask,
  } = params

  const wasClaimable = preLaunchStageKind === 'claimable' || preLaunchClaimable === true
  if (!wasClaimable) {
    return false
  }
  if (observedTask.leased || observedTask.lease_run) {
    return false
  }
  if (observedTask.status !== preLaunchStatus) {
    return false
  }
  if ((observedTask.checkpoint ?? null) !== (preLaunchCheckpoint ?? null)) {
    return false
  }
  if ((observedTask.role ?? null) !== (preLaunchRole ?? null)) {
    return false
  }
  if ((observedTask.assignee_kind ?? null) !== (preLaunchAssigneeKind ?? null)) {
    return false
  }
  return true
}

export function removeManifestForLogPath(logPath: string): boolean {
  const manifestPath = manifestPathForLogPath(logPath)
  if (!existsSync(manifestPath)) {
    return false
  }
  try {
    rmSync(manifestPath, { force: true })
    return true
  } catch {
    return false
  }
}

export interface InPlaceRecencyTarget {
  runId: string
  agent: string
  worktreePath: string
  logPath?: string | null | undefined
  startedAt?: number | undefined
  endedAt?: number | null | undefined
  status?: WorkerRunStatus | undefined
  sessionId?: string | null | undefined
  inPlace?: boolean | undefined
}

export interface InPlaceRunCandidate {
  runId: string
  taskId: string
  taskKey: string
  agent: string
  worktreePath: string
  logPath?: string | null | undefined
  startedAt: number
  endedAt?: number | null | undefined
  status?: WorkerRunStatus | undefined
  pid?: number | null | undefined
  sessionId?: string | null | undefined
  inPlace?: boolean | undefined
}

export interface SupersedingRunSummary {
  runId: string
  taskId: string
  taskKey: string
  startedAt: number
  endedAt?: number | null | undefined
  status?: WorkerRunStatus | undefined
}

export interface EvaluateInPlaceRecencyOptions {
  additionalRuns?: readonly InPlaceRunCandidate[]
  killProcess?: ManifestProcessKillFn
}

export interface InPlaceRecencyResult {
  readonly inPlace: boolean
  readonly sessionId?: string
  readonly isLatest: boolean
  readonly supersededBy?: SupersedingRunSummary
}

function compareRunRecencyDesc(a: InPlaceRunCandidate, b: InPlaceRunCandidate): number {
  const aActivity = a.endedAt ?? a.startedAt
  const bActivity = b.endedAt ?? b.startedAt
  if (bActivity !== aActivity) {
    return bActivity - aActivity
  }
  if (b.startedAt !== a.startedAt) {
    return b.startedAt - a.startedAt
  }
  return b.runId.localeCompare(a.runId)
}

export function evaluateInPlaceTakeoverRecency(
  repoRoot: string,
  target: InPlaceRecencyTarget,
  options: EvaluateInPlaceRecencyOptions = {},
): InPlaceRecencyResult {
  const byRunId = new Map<string, InPlaceRunCandidate>()

  if (existsSync(repoRoot)) {
    for (const { manifest } of listWorkerRunManifests(repoRoot)) {
      byRunId.set(manifest.runId, {
        runId: manifest.runId,
        taskId: manifest.taskId,
        taskKey: manifest.taskKey,
        agent: manifest.agent,
        worktreePath: manifest.worktreePath,
        logPath: manifest.logPath,
        startedAt: manifest.startedAt,
        endedAt: manifest.endedAt ?? null,
        status: manifest.status,
        pid: manifest.pid ?? null,
        sessionId: manifest.sessionId ?? null,
        ...(manifest.inPlace !== undefined ? { inPlace: manifest.inPlace } : {}),
      })
    }
  }

  for (const candidate of options.additionalRuns ?? []) {
    const existing = byRunId.get(candidate.runId)
    if (!existing) {
      byRunId.set(candidate.runId, candidate)
    } else {
      byRunId.set(candidate.runId, {
        ...candidate,
        ...existing,
        logPath: existing.logPath ?? candidate.logPath ?? null,
        sessionId: existing.sessionId ?? candidate.sessionId ?? null,
        ...(existing.inPlace !== undefined
          ? { inPlace: existing.inPlace }
          : candidate.inPlace !== undefined
            ? { inPlace: candidate.inPlace }
            : {}),
      })
    }
  }

  const persistedTarget = byRunId.get(target.runId)
  const targetLogPath = target.logPath?.trim() || persistedTarget?.logPath?.trim() || undefined
  let resolvedSessionId =
    target.sessionId?.trim() || persistedTarget?.sessionId?.trim() || undefined
  if (!resolvedSessionId && targetLogPath) {
    const extracted = extractWorkerSessionIdFromLog(target.agent, targetLogPath)
    if (extracted) {
      resolvedSessionId = extracted
      if (persistedTarget && existsSync(repoRoot)) {
        try {
          updateWorkerRunManifest(
            repoRoot,
            {
              taskKey: persistedTarget.taskKey,
              runId: persistedTarget.runId,
              logPath: targetLogPath,
            },
            { sessionId: extracted },
          )
        } catch {
          // Best-effort manifest upgrade during takeover
        }
      }
    }
  }
  const normalizedRepoRoot = resolve(repoRoot)
  const normalizedTargetPath = resolve(target.worktreePath)
  const resolvedInPlace =
    target.inPlace ?? persistedTarget?.inPlace ?? normalizedTargetPath === normalizedRepoRoot

  if (resolvedSessionId) {
    return {
      inPlace: resolvedInPlace,
      sessionId: resolvedSessionId,
      isLatest: true,
    }
  }

  if (!resolvedInPlace) {
    return {
      inPlace: false,
      isLatest: true,
    }
  }

  const targetStartedAt = persistedTarget?.startedAt ?? target.startedAt ?? 0
  const targetEndedAt = persistedTarget?.endedAt ?? target.endedAt ?? null
  const targetStatus = persistedTarget?.status ?? target.status

  const superseding: InPlaceRunCandidate[] = []
  for (const candidate of byRunId.values()) {
    if (candidate.runId === target.runId) {
      continue
    }
    if (candidate.agent !== target.agent) {
      continue
    }
    if (resolve(candidate.worktreePath) !== normalizedTargetPath) {
      continue
    }

    const startedAfter = candidate.startedAt > targetStartedAt
    const endedAfter =
      targetEndedAt !== null && candidate.endedAt != null && candidate.endedAt > targetEndedAt
    const tiedAndOrderedAfter =
      candidate.startedAt === targetStartedAt &&
      (candidate.endedAt ?? candidate.startedAt) === (targetEndedAt ?? targetStartedAt) &&
      candidate.runId.localeCompare(target.runId) > 0
    const liveWhileTargetFinished =
      candidate.status === 'running' &&
      targetStatus !== 'running' &&
      isProcessAlive(candidate.pid, options.killProcess)

    if (startedAfter || endedAfter || tiedAndOrderedAfter || liveWhileTargetFinished) {
      superseding.push(candidate)
    }
  }

  if (superseding.length === 0) {
    return {
      inPlace: true,
      isLatest: true,
    }
  }

  superseding.sort(compareRunRecencyDesc)
  const newest = superseding[0]!
  return {
    inPlace: true,
    isLatest: false,
    supersededBy: {
      runId: newest.runId,
      taskId: newest.taskId,
      taskKey: newest.taskKey,
      startedAt: newest.startedAt,
      ...(newest.endedAt !== undefined ? { endedAt: newest.endedAt } : {}),
      ...(newest.status !== undefined ? { status: newest.status } : {}),
    },
  }
}
