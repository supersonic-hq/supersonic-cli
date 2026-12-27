import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cleanupAndLogSlotOutcome,
  deriveExitManifestMeta,
  persistFinishedWorkerManifest,
  persistStartedWorkerManifest,
} from './runner-outcome'
import { createInitialRunnerState, type RunnerSlot, type SlotExitResolution } from './runner-state'
import type { WorktreeProvider } from './worktree'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

function makeSlot(overrides: Partial<RunnerSlot> = {}): RunnerSlot {
  return {
    boardId: 'b-1',
    role: 'developer',
    agent: 'codex',
    taskId: 't-1',
    taskKey: 'ENG-1',
    runId: 'run-1',
    worktreePath: '/repo/.supersonic/worktrees/ENG-1',
    inPlace: false,
    startedAt: 1_000,
    ...overrides,
  }
}

function makeResolution(overrides: Partial<SlotExitResolution>): SlotExitResolution {
  return {
    state: createInitialRunnerState(),
    outcome: 'handoff',
    removeWorktree: true,
    rolesToDrain: [],
    targetsToDrain: [],
    freedGlobalCapacity: false,
    ...overrides,
  }
}

function makeWorktreeProvider(
  removed: boolean,
  reason?: 'dirty' | 'in_place' | 'missing',
): WorktreeProvider {
  return {
    async ensureWorktree(opts) {
      return {
        path: opts.repoRoot,
        inPlace: Boolean(opts.inPlace),
        created: false,
        bootstrapped: false,
      }
    },
    async isClean() {
      return removed
    },
    async removeWorktree(_wtPath, opts) {
      if (opts?.inPlace) {
        return { removed: false, reason: 'in_place' }
      }
      return reason ? { removed, reason } : { removed }
    },
  }
}

describe('runner-outcome helpers', () => {
  it('derives manifest status and summary for every SlotExitOutcome', () => {
    expect(
      deriveExitManifestMeta({
        resolution: makeResolution({ outcome: 'detached' }),
        exitCode: null,
        signal: 'DETACHED',
        observation: null,
      }),
    ).toBeNull()

    expect(
      deriveExitManifestMeta({
        resolution: makeResolution({ outcome: 'handoff' }),
        exitCode: 0,
        observation: { status: 'In review', blockers: [] },
      }),
    ).toEqual({ status: 'completed', summary: 'Handed off (In review)' })

    expect(
      deriveExitManifestMeta({
        resolution: makeResolution({ outcome: 'handoff' }),
        exitCode: null,
        signal: 'SIGTERM',
        observation: { status: 'In review', blockers: [] },
        reapedPostHandoff: true,
      }),
    ).toEqual({
      status: 'completed',
      summary: 'Handed off (In review) (reaped lingering worker)',
    })

    expect(
      deriveExitManifestMeta({
        resolution: makeResolution({ outcome: 'observation_unavailable' }),
        exitCode: 0,
        observation: null,
      }),
    ).toEqual({
      status: 'needs_attention',
      summary: 'Exited cleanly; post-exit task observation failed after retries',
    })

    expect(
      deriveExitManifestMeta({
        resolution: makeResolution({ outcome: 'task_locked' }),
        exitCode: 0,
        observation: { status: 'In progress', blockers: [] },
      }),
    ).toEqual({ status: 'completed', summary: 'Already claimed by another worker' })

    expect(
      deriveExitManifestMeta({
        resolution: makeResolution({ outcome: 'operator_stopped' }),
        exitCode: 143,
        observation: null,
      }),
    ).toEqual({ status: 'stopped', summary: 'Stopped by operator' })

    expect(
      deriveExitManifestMeta({
        resolution: makeResolution({ outcome: 'board_dropped' }),
        exitCode: 0,
        observation: null,
      }),
    ).toEqual({
      status: 'stopped',
      summary: 'Board archived or removed while worker was running',
    })

    expect(
      deriveExitManifestMeta({
        resolution: makeResolution({
          outcome: 'paused',
          pausedRole: {
            boardId: 'b-1',
            role: 'developer',
            taskId: 't-1',
            taskKey: 'ENG-1',
            runId: 'run-1',
            worktreePath: '/repo',
            reason: 'crash_without_handoff',
          },
        }),
        exitCode: 2,
        observation: null,
      }),
    ).toEqual({ status: 'failed', summary: 'Exited with code 2' })

    expect(
      deriveExitManifestMeta({
        resolution: makeResolution({ outcome: 'task_blocked' }),
        exitCode: 0,
        observation: { status: 'Ready', blockers: ['ENG-0'] },
      }),
    ).toEqual({ status: 'needs_attention', summary: 'Blocked by prerequisites' })

    expect(
      deriveExitManifestMeta({
        resolution: makeResolution({ outcome: 'no_progress', taskStatus: 'Ready' }),
        exitCode: 0,
        observation: { status: 'Ready', blockers: [] },
      }),
    ).toEqual({ status: 'needs_attention', summary: 'Exited without claiming (Ready)' })

    expect(
      deriveExitManifestMeta({
        resolution: makeResolution({ outcome: 'lease_expired' }),
        exitCode: null,
        signal: 'SIGTERM',
        observation: { status: 'Ready', blockers: [] },
        reapedLeaseExpired: true,
      }),
    ).toEqual({
      status: 'needs_attention',
      summary: 'Lease expired while worker hung; reaped process group',
    })

    expect(
      deriveExitManifestMeta({
        resolution: makeResolution({ outcome: 'circuit_breaker_tripped' }),
        exitCode: 0,
        observation: { status: 'Ready', blockers: [] },
      }),
    ).toEqual({
      status: 'needs_attention',
      summary: 'Circuit breaker tripped (no progress)',
    })
  })

  it('persists started and finished worker run manifests on disk and falls back when repoRoot is absent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'supersonic-runner-outcome-'))
    tempDirs.push(dir)
    const logPath = join(dir, '.supersonic', 'runs', 'ENG-1-run-1.log')
    const slot = makeSlot({
      worktreePath: dir,
      target: {
        host: 'headless',
        target: logPath,
        logPath,
        pid: 42,
      },
    })

    persistStartedWorkerManifest({
      repoRoot: dir,
      projectId: 'p-1',
      slot,
      pid: 42,
      checkpoint: 'initial checkpoint',
    })

    const updated = persistFinishedWorkerManifest({
      repoRoot: dir,
      projectId: 'p-1',
      slot,
      endedAt: 5_000,
      exitCode: 0,
      meta: { status: 'completed', summary: 'Handed off (In review)' },
    })
    expect(updated.status).toBe('completed')
    expect(updated.endedAt).toBe(5_000)
    expect(updated.summary).toBe('Handed off (In review)')

    const fallback = persistFinishedWorkerManifest({
      repoRoot: join(dir, 'nonexistent-root'),
      projectId: 'p-1',
      slot,
      endedAt: 6_000,
      exitCode: 1,
      meta: { status: 'failed', summary: 'Exited with code 1' },
    })
    expect(fallback.status).toBe('failed')
    expect(fallback.endedAt).toBe(6_000)
  })

  it('cleans up worktrees and logs descriptive messages for each outcome', async () => {
    const logs: string[] = []
    const log = (msg: string) => logs.push(msg)
    const cleanWt = makeWorktreeProvider(true)
    const dirtyWt = makeWorktreeProvider(false, 'dirty')
    const slot = makeSlot()

    await cleanupAndLogSlotOutcome({
      repoRoot: '/repo',
      slot,
      roleLabel: 'developer',
      resolution: makeResolution({ outcome: 'handoff' }),
      exitCode: 0,
      observation: { status: 'In review', blockers: [] },
      worktreeProvider: cleanWt,
      log,
    })
    expect(logs.at(-1)).toContain('Removed clean worktree for ENG-1 after handoff')

    await cleanupAndLogSlotOutcome({
      repoRoot: '/repo',
      slot,
      roleLabel: 'developer',
      resolution: makeResolution({ outcome: 'handoff' }),
      exitCode: 0,
      observation: { status: 'In review', blockers: [] },
      worktreeProvider: dirtyWt,
      log,
    })
    expect(logs.at(-1)).toContain('Preserved worktree for ENG-1 (dirty) after handoff')

    await cleanupAndLogSlotOutcome({
      repoRoot: '/repo',
      slot: makeSlot({ inPlace: true }),
      roleLabel: 'developer',
      resolution: makeResolution({
        outcome: 'paused',
        pausedRole: {
          boardId: 'b-1',
          role: 'developer',
          taskId: 't-1',
          taskKey: 'ENG-1',
          runId: 'run-1',
          worktreePath: '/repo',
          reason: 'crash_without_handoff',
        },
      }),
      exitCode: 1,
      lastStderrLine: 'fatal error',
      observation: null,
      worktreeProvider: cleanWt,
      log,
    })
    expect(logs.at(-1)).toContain('Paused role "developer" (crash_without_handoff, exit=1)')
    expect(logs.at(-1)).toContain('fatal error')

    await cleanupAndLogSlotOutcome({
      repoRoot: '/repo',
      slot,
      roleLabel: 'developer',
      resolution: makeResolution({
        outcome: 'lease_expired',
        warning: 'Warning: circuit breaker tripped',
        circuitBreaker: {
          boardId: 'b-1',
          taskId: 't-1',
          taskKey: 'ENG-1',
          role: 'developer',
          consecutiveNoProgress: 2,
          recentDispatches: [1_000],
          trippedAt: 5_000,
        },
      }),
      exitCode: null,
      signal: 'SIGTERM',
      observation: { status: 'Ready', blockers: [] },
      worktreeProvider: cleanWt,
      log,
    })
    expect(logs.at(-2)).toBe('Warning: circuit breaker tripped')
    expect(logs.at(-1)).toContain('Lease expired for ENG-1 (developer) (circuit breaker tripped)')
  })
})
