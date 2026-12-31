import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildWorkerLogPath } from './host-spawner'
import type { BoardSnapshot, BoardTaskSummary } from './mcp-client'
import {
  buildWorkerManifestPath,
  captureWorkerSessionIdFromLog,
  evaluateInPlaceTakeoverRecency,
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

  it('persists sessionId and inPlace on manifests and guards in-place takeover recency across boards (ENG-345)', () => {
    const repo = makeTempDir()
    const isolatedWorktree = join(repo, '.supersonic', 'worktrees', 'ENG-340')

    // 1. Persisted deterministic sessionId + inPlace round-trip cleanly
    const claudeOld = makeManifest(repo, {
      runId: 'run-claude-old',
      taskId: 't-claude-old',
      taskKey: 'ENG-341',
      agent: 'claude-code',
      worktreePath: repo,
      startedAt: 1_700_000_001_000,
      endedAt: 1_700_000_002_000,
      status: 'completed',
      sessionId: '550e8400-e29b-41d4-a716-446655440001',
      inPlace: true,
    })
    const claudeNew = makeManifest(repo, {
      runId: 'run-claude-new',
      taskId: 't-claude-new',
      taskKey: 'ENG-342',
      agent: 'claude-code',
      worktreePath: repo,
      startedAt: 1_700_000_005_000,
      endedAt: 1_700_000_006_000,
      status: 'completed',
      sessionId: '550e8400-e29b-41d4-a716-446655440002',
      inPlace: true,
    })
    writeWorkerRunManifest(repo, claudeOld)
    writeWorkerRunManifest(repo, claudeNew)

    const loadedClaudeOld = readWorkerRunManifest(manifestPathForLogPath(claudeOld.logPath))
    expect(loadedClaudeOld?.sessionId).toBe('550e8400-e29b-41d4-a716-446655440001')
    expect(loadedClaudeOld?.inPlace).toBe(true)

    // Even though claudeNew ran later in the same directory, claudeOld has a persisted sessionId -> exact resume allowed
    expect(
      evaluateInPlaceTakeoverRecency(repo, {
        runId: claudeOld.runId,
        agent: 'claude-code',
        worktreePath: repo,
        startedAt: claudeOld.startedAt,
      }),
    ).toEqual({
      inPlace: true,
      sessionId: '550e8400-e29b-41d4-a716-446655440001',
      isLatest: true,
    })

    // 2. In-place client without sessionId (codex): older run superseded by newer run across boards
    const codexOld = makeManifest(repo, {
      runId: 'run-codex-old',
      taskId: 't-codex-old',
      taskKey: 'CNT-10',
      boardId: 'board-content',
      agent: 'codex',
      worktreePath: repo,
      startedAt: 1_700_000_010_000,
      endedAt: 1_700_000_012_000,
      status: 'completed',
      inPlace: true,
    })
    const codexNew = makeManifest(repo, {
      runId: 'run-codex-new',
      taskId: 't-codex-new',
      taskKey: 'AST-20',
      boardId: 'board-assets',
      agent: 'codex',
      worktreePath: repo,
      startedAt: 1_700_000_020_000,
      endedAt: 1_700_000_025_000,
      status: 'completed',
      inPlace: true,
    })
    // A newer run of a DIFFERENT agent in the same repo must NOT supersede codexNew
    const agyNewer = makeManifest(repo, {
      runId: 'run-agy-newer',
      taskId: 't-agy-newer',
      taskKey: 'CNT-11',
      boardId: 'board-content',
      agent: 'antigravity',
      worktreePath: repo,
      startedAt: 1_700_000_030_000,
      endedAt: 1_700_000_031_000,
      status: 'completed',
      inPlace: true,
    })
    // An isolated worktree run of codex (inPlace: false) must remain unaffected
    const codexIsolated = makeManifest(repo, {
      runId: 'run-codex-wt',
      taskId: 't-codex-wt',
      taskKey: 'ENG-340',
      boardId: 'board-eng',
      agent: 'codex',
      worktreePath: isolatedWorktree,
      startedAt: 1_700_000_001_000,
      endedAt: 1_700_000_002_000,
      status: 'completed',
      inPlace: false,
    })

    writeWorkerRunManifest(repo, codexOld)
    writeWorkerRunManifest(repo, codexNew)
    writeWorkerRunManifest(repo, agyNewer)
    writeWorkerRunManifest(repo, codexIsolated)

    // Latest in-place codex run (AST-20) -> safe to resume --last even though agy ran later
    expect(
      evaluateInPlaceTakeoverRecency(repo, {
        runId: codexNew.runId,
        agent: 'codex',
        worktreePath: repo,
        startedAt: codexNew.startedAt,
        endedAt: codexNew.endedAt,
        inPlace: true,
      }),
    ).toEqual({
      inPlace: true,
      isLatest: true,
    })

    // Superseded in-place codex run (CNT-10) -> blocked by recency guard and points to AST-20
    expect(
      evaluateInPlaceTakeoverRecency(repo, {
        runId: codexOld.runId,
        agent: 'codex',
        worktreePath: repo,
        startedAt: codexOld.startedAt,
        endedAt: codexOld.endedAt,
        inPlace: true,
      }),
    ).toEqual({
      inPlace: true,
      isLatest: false,
      supersededBy: {
        runId: codexNew.runId,
        taskId: codexNew.taskId,
        taskKey: 'AST-20',
        startedAt: codexNew.startedAt,
        endedAt: codexNew.endedAt,
        status: 'completed',
      },
    })

    // Isolated worktree run -> unaffected
    expect(
      evaluateInPlaceTakeoverRecency(repo, {
        runId: codexIsolated.runId,
        agent: 'codex',
        worktreePath: isolatedWorktree,
        startedAt: codexIsolated.startedAt,
        inPlace: false,
      }),
    ).toEqual({
      inPlace: false,
      isLatest: true,
    })

    // 3. Concurrently running live process of same agent in same repo supersedes a finished run,
    //    whereas a stale dead manifest with an earlier startedAt does not false-positive
    const agyLive = makeManifest(repo, {
      runId: 'run-agy-live',
      pid: 99901,
      taskId: 't-agy-live',
      taskKey: 'CNT-12',
      agent: 'antigravity',
      worktreePath: repo,
      startedAt: 1_700_000_028_000,
      endedAt: null,
      status: 'running',
      inPlace: true,
    })
    writeWorkerRunManifest(repo, agyLive)

    const liveResult = evaluateInPlaceTakeoverRecency(
      repo,
      {
        runId: agyNewer.runId,
        agent: 'antigravity',
        worktreePath: repo,
        startedAt: agyNewer.startedAt,
        endedAt: agyNewer.endedAt,
        status: 'completed',
        inPlace: true,
      },
      {
        killProcess: (pid) => {
          if (pid === 99901) {
            return
          }
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
        },
      },
    )
    expect(liveResult.isLatest).toBe(false)
    expect(liveResult.supersededBy?.taskKey).toBe('CNT-12')

    const deadResult = evaluateInPlaceTakeoverRecency(
      repo,
      {
        runId: agyNewer.runId,
        agent: 'antigravity',
        worktreePath: repo,
        startedAt: agyNewer.startedAt,
        endedAt: agyNewer.endedAt,
        status: 'completed',
        inPlace: true,
      },
      {
        killProcess: () => {
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
        },
      },
    )
    expect(deadResult.isLatest).toBe(true)
  })

  it('extracts and persists real session_id from NDJSON logs on capture, rehydration, and takeover recency evaluation (ENG-425)', () => {
    const repo = makeTempDir()
    mkdirSync(join(repo, '.supersonic', 'runs'), { recursive: true })

    // 1. Rehydration extracts session_id for active + recent codex/antigravity/opencode runs
    const codexActive = makeManifest(repo, {
      runId: 'run-codex-live',
      pid: 70001,
      taskId: 't-codex-live',
      taskKey: 'ENG-425',
      agent: 'codex',
      status: 'running',
      endedAt: null,
      inPlace: true,
    })
    const opencodeFinished = makeManifest(repo, {
      runId: 'run-oc-done',
      pid: 70002,
      taskId: 't-oc-done',
      taskKey: 'ENG-426',
      agent: 'opencode',
      status: 'completed',
      startedAt: 1_700_000_001_000,
      endedAt: 1_700_000_005_000,
      inPlace: true,
    })
    writeWorkerRunManifest(repo, codexActive)
    writeWorkerRunManifest(repo, opencodeFinished)
    writeFileSync(
      codexActive.logPath,
      `${JSON.stringify({ type: 'thread.started', thread_id: 'thr-rehydrated-1' })}\n`,
      'utf8',
    )
    writeFileSync(
      opencodeFinished.logPath,
      `${JSON.stringify({ type: 'step_start', sessionID: 'ses_opencode_rehydrated_2' })}\n`,
      'utf8',
    )

    const rehydrated = rehydrateWorkerRuns(repo, {
      killProcess: (pid) => {
        if (pid === 70001) {
          return
        }
        throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
      },
    })
    expect(rehydrated.active[0]?.sessionId).toBe('thr-rehydrated-1')
    expect(rehydrated.recent[0]?.sessionId).toBe('ses_opencode_rehydrated_2')
    expect(readWorkerRunManifest(manifestPathForLogPath(codexActive.logPath))?.sessionId).toBe(
      'thr-rehydrated-1',
    )
    expect(readWorkerRunManifest(manifestPathForLogPath(opencodeFinished.logPath))?.sessionId).toBe(
      'ses_opencode_rehydrated_2',
    )

    // 2. Superseded in-place antigravity run upgrades from safeFallback to exact session_id via its log
    const agyOld = makeManifest(repo, {
      runId: 'run-agy-old',
      taskId: 't-agy-old',
      taskKey: 'ENG-427',
      agent: 'antigravity',
      worktreePath: repo,
      startedAt: 1_700_000_010_000,
      endedAt: 1_700_000_015_000,
      status: 'completed',
      inPlace: true,
    })
    const agyNewer = makeManifest(repo, {
      runId: 'run-agy-newer',
      taskId: 't-agy-newer',
      taskKey: 'ENG-428',
      agent: 'antigravity',
      worktreePath: repo,
      startedAt: 1_700_000_020_000,
      endedAt: 1_700_000_025_000,
      status: 'completed',
      inPlace: true,
    })
    writeWorkerRunManifest(repo, agyOld)
    writeWorkerRunManifest(repo, agyNewer)
    writeFileSync(
      agyOld.logPath,
      `${JSON.stringify({ event: 'init', conversation_id: 'agy-conv-exact-427' })}\n`,
      'utf8',
    )

    const recency = evaluateInPlaceTakeoverRecency(repo, {
      runId: agyOld.runId,
      agent: 'antigravity',
      worktreePath: repo,
      logPath: agyOld.logPath,
      startedAt: agyOld.startedAt,
      endedAt: agyOld.endedAt,
      inPlace: true,
    })
    expect(recency).toEqual({
      inPlace: true,
      sessionId: 'agy-conv-exact-427',
      isLatest: true,
    })
    expect(readWorkerRunManifest(manifestPathForLogPath(agyOld.logPath))?.sessionId).toBe(
      'agy-conv-exact-427',
    )

    // 3. Direct captureWorkerSessionIdFromLog persists and returns extracted session_id
    const directRun = makeManifest(repo, {
      runId: 'run-direct-oc',
      taskId: 't-direct-oc',
      taskKey: 'ENG-429',
      agent: 'opencode',
      status: 'running',
      endedAt: null,
    })
    writeWorkerRunManifest(repo, directRun)
    writeFileSync(
      directRun.logPath,
      `${JSON.stringify({ type: 'text', part: { sessionID: 'ses_direct_429', text: 'hi' } })}\n`,
      'utf8',
    )
    expect(captureWorkerSessionIdFromLog(repo, directRun)).toBe('ses_direct_429')
    expect(readWorkerRunManifest(manifestPathForLogPath(directRun.logPath))?.sessionId).toBe(
      'ses_direct_429',
    )
  })
})
