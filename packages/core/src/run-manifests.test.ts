import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildWorkerLogPath } from './host-spawner'
import type { BoardSnapshot, BoardTaskSummary } from './mcp-client'
import {
  buildWorkerManifestPath,
  inferExitedManifestOutcome,
  isManualExitUnclaimedNoOp,
  isProcessAlive,
  listWorkerRunManifests,
  manifestPathForLogPath,
  readWorkerRunManifest,
  rehydrateWorkerRuns,
  removeManifestForLogPath,
  updateWorkerRunManifest,
  writeWorkerRunManifest,
  type WorkerRunManifest,
} from './run-manifests'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-run-manifests-'))
  tempDirs.push(dir)
  return dir
}

function makeTask(overrides: Partial<BoardTaskSummary> = {}): BoardTaskSummary {
  return {
    id: 'task-1',
    key: 'ENG-298',
    title: 'Persist worker runs',
    status: 'Ready',
    role: 'developer',
    assignee_kind: 'role',
    claimable: true,
    leased: false,
    lease_run: null,
    checkpoint: null,
    blockers: [],
    prerequisites: [],
    ...overrides,
  }
}

function makeSnapshot(tasks: BoardTaskSummary[]): BoardSnapshot {
  return {
    board: {
      id: 'board-1',
      key: 'ENG',
      name: 'Engineering',
      stage_order: ['Ready', 'In progress', 'In review', 'Blocked', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: null },
        'In progress': { kind: 'working', role: null },
        'In review': { kind: 'claimable', role: 'reviewer' },
        Blocked: { kind: 'waiting', role: null },
        Done: { kind: 'completed', role: null },
      },
      roles: ['developer', 'reviewer'],
    },
    tasks,
  }
}

function makeManifest(
  repoRoot: string,
  overrides: Partial<WorkerRunManifest> = {},
): WorkerRunManifest {
  const taskKey = overrides.taskKey ?? 'ENG-298'
  const runId = overrides.runId ?? 'run-abc123456789'
  const logPath = overrides.logPath ?? buildWorkerLogPath(repoRoot, taskKey, runId)
  return {
    runId,
    pid: 42424,
    taskId: 'task-1',
    taskKey,
    role: 'developer',
    agent: 'claude-code',
    worktreePath: join(repoRoot, '.supersonic', 'worktrees', taskKey),
    logPath,
    startedAt: 1_700_000_000_000,
    endedAt: null,
    exitCode: null,
    status: 'running',
    launchMode: 'manual',
    summary: null,
    projectId: 'proj-1',
    boardId: 'board-1',
    preLaunchStatus: 'Ready',
    preLaunchCheckpoint: null,
    ...overrides,
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('run-manifests', () => {
  it('writes, reads, updates, and lists manifests scoped by project and board', () => {
    const repo = makeTempDir()
    const manifest = makeManifest(repo)
    const path = writeWorkerRunManifest(repo, manifest)

    expect(path).toBe(manifestPathForLogPath(manifest.logPath))
    expect(path).toBe(buildWorkerManifestPath(repo, manifest.taskKey, manifest.runId))
    expect(readWorkerRunManifest(path)).toEqual(manifest)

    const updated = updateWorkerRunManifest(
      repo,
      { taskKey: manifest.taskKey, runId: manifest.runId, logPath: manifest.logPath },
      {
        status: 'completed',
        endedAt: 1_700_000_050_000,
        exitCode: 0,
        summary: 'Finished (In review)',
      },
    )
    expect(updated?.status).toBe('completed')
    expect(updated?.exitCode).toBe(0)
    expect(readWorkerRunManifest(path)?.summary).toBe('Finished (In review)')

    // Other board manifest is excluded when filtering by boardId
    writeWorkerRunManifest(
      repo,
      makeManifest(repo, {
        runId: 'run-other-board',
        taskId: 'task-2',
        taskKey: 'OPS-1',
        boardId: 'board-2',
      }),
    )

    // Corrupt JSON is ignored safely
    writeFileSync(join(repo, '.supersonic', 'runs', 'corrupt.json'), '{not-valid-json', 'utf8')

    const board1 = listWorkerRunManifests(repo, { projectId: 'proj-1', boardId: 'board-1' })
    expect(board1).toHaveLength(1)
    expect(board1[0]?.manifest.runId).toBe(manifest.runId)

    expect(removeManifestForLogPath(manifest.logPath)).toBe(true)
    expect(existsSync(path)).toBe(false)
    expect(removeManifestForLogPath(manifest.logPath)).toBe(false)
  })

  it('checks PID liveness with ESRCH and EPERM semantics', () => {
    expect(isProcessAlive(null)).toBe(false)
    expect(isProcessAlive(0)).toBe(false)
    expect(isProcessAlive(-5)).toBe(false)

    expect(
      isProcessAlive(1234, () => {
        // signal 0 succeeded
      }),
    ).toBe(true)

    expect(
      isProcessAlive(1234, () => {
        const err = Object.assign(new Error('not found'), { code: 'ESRCH' })
        throw err
      }),
    ).toBe(false)

    expect(
      isProcessAlive(1234, () => {
        const err = Object.assign(new Error('permission denied'), { code: 'EPERM' })
        throw err
      }),
    ).toBe(true)
  })

  it('rehydrates live PIDs into active and transitions exited PIDs into recent with inferred status', () => {
    const repo = makeTempDir()
    const aliveManifest = makeManifest(repo, {
      runId: 'run-alive',
      pid: 10001,
      taskId: 'task-alive',
      taskKey: 'ENG-301',
      startedAt: 1_700_000_001_000,
    })
    const exitedCompleted = makeManifest(repo, {
      runId: 'run-done',
      pid: 10002,
      taskId: 'task-done',
      taskKey: 'ENG-302',
      startedAt: 1_700_000_002_000,
    })
    const exitedUnclaimed = makeManifest(repo, {
      runId: 'run-unclaimed',
      pid: 10003,
      taskId: 'task-unclaimed',
      taskKey: 'ENG-303',
      startedAt: 1_700_000_003_000,
    })
    const alreadyFailed = makeManifest(repo, {
      runId: 'run-failed',
      pid: 10004,
      taskId: 'task-failed',
      taskKey: 'ENG-304',
      status: 'failed',
      exitCode: 1,
      startedAt: 1_700_000_000_500,
      endedAt: 1_700_000_004_000,
      summary: 'exit 1',
    })

    mkdirSync(join(repo, '.supersonic', 'runs'), { recursive: true })
    writeWorkerRunManifest(repo, aliveManifest)
    writeWorkerRunManifest(repo, exitedCompleted)
    writeWorkerRunManifest(repo, exitedUnclaimed)
    writeWorkerRunManifest(repo, alreadyFailed)

    const snapshot = makeSnapshot([
      makeTask({ id: 'task-alive', key: 'ENG-301', status: 'In progress', leased: true }),
      makeTask({ id: 'task-done', key: 'ENG-302', status: 'In review', role: 'reviewer' }),
      makeTask({ id: 'task-unclaimed', key: 'ENG-303', status: 'Ready', role: 'developer' }),
    ])

    const result = rehydrateWorkerRuns(repo, {
      projectId: 'proj-1',
      boardId: 'board-1',
      snapshot,
      nowMs: 1_700_000_010_000,
      killProcess: (pid, sig) => {
        expect(sig).toBe(0)
        if (pid === 10001) {
          return
        }
        throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
      },
    })

    expect(result.active.map((m) => m.runId)).toEqual(['run-alive'])
    expect(result.transitioned.map((m) => m.runId).toSorted()).toEqual([
      'run-done',
      'run-unclaimed',
    ])
    expect(result.recent.map((m) => [m.runId, m.status])).toEqual([
      ['run-unclaimed', 'needs_attention'],
      ['run-done', 'completed'],
      ['run-failed', 'failed'],
    ])

    // Verify transitioned manifests were persisted on disk
    const persistedUnclaimed = readWorkerRunManifest(
      manifestPathForLogPath(exitedUnclaimed.logPath),
    )
    expect(persistedUnclaimed?.status).toBe('needs_attention')
    expect(persistedUnclaimed?.endedAt).toBe(1_700_000_010_000)

    const persistedDone = readWorkerRunManifest(manifestPathForLogPath(exitedCompleted.logPath))
    expect(persistedDone?.status).toBe('completed')
  })

  it('infers exited manifest outcomes for failed exit codes, blocked tasks, stale leases, and missing tasks', () => {
    const repo = makeTempDir()
    const statuses = makeSnapshot([]).board.statuses

    expect(
      inferExitedManifestOutcome(
        makeManifest(repo, { exitCode: 2 }),
        makeTask({ status: 'In review' }),
        statuses,
      ),
    ).toEqual({ status: 'failed', summary: 'Exited with code 2' })

    expect(
      inferExitedManifestOutcome(makeManifest(repo), makeTask({ status: 'Blocked' }), statuses),
    ).toEqual({ status: 'needs_attention', summary: 'Task is blocked (Blocked)' })

    expect(
      inferExitedManifestOutcome(
        makeManifest(repo, { runId: 'run-lease' }),
        makeTask({ status: 'In progress', leased: true, lease_run: 'run-lease' }),
        statuses,
      ),
    ).toEqual({
      status: 'needs_attention',
      summary: 'Worker exited without releasing lease',
    })

    expect(inferExitedManifestOutcome(makeManifest(repo), undefined, statuses)).toEqual({
      status: 'completed',
      summary: 'Exited while TUI was closed',
    })
  })

  it('detects manual x unclaimed exit-0 no-ops accurately', () => {
    const base = {
      preLaunchStatus: 'Ready',
      preLaunchStageKind: 'claimable',
      preLaunchClaimable: true,
      preLaunchCheckpoint: null,
      preLaunchRole: 'developer',
      preLaunchAssigneeKind: 'role',
    }

    // Untouched in Ready -> true
    expect(isManualExitUnclaimedNoOp({ ...base, observedTask: makeTask() })).toBe(true)

    // Claimed / leased -> false
    expect(
      isManualExitUnclaimedNoOp({
        ...base,
        observedTask: makeTask({ leased: true, lease_run: 'run-1' }),
      }),
    ).toBe(false)

    // New checkpoint -> false
    expect(
      isManualExitUnclaimedNoOp({
        ...base,
        observedTask: makeTask({ checkpoint: 'Implemented phase 1' }),
      }),
    ).toBe(false)

    // Moved stage -> false
    expect(
      isManualExitUnclaimedNoOp({
        ...base,
        observedTask: makeTask({ status: 'In review', role: 'reviewer' }),
      }),
    ).toBe(false)

    // Handed off to human -> false
    expect(
      isManualExitUnclaimedNoOp({
        ...base,
        observedTask: makeTask({ assignee_kind: 'human', role: null }),
      }),
    ).toBe(false)

    // Pre-launch stage was not claimable -> false
    expect(
      isManualExitUnclaimedNoOp({
        ...base,
        preLaunchStatus: 'In progress',
        preLaunchStageKind: 'working',
        preLaunchClaimable: false,
        observedTask: makeTask({ status: 'In progress' }),
      }),
    ).toBe(false)
  })
})
