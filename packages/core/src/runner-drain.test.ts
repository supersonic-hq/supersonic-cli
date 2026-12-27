import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { SupersonicRestClient } from './rest-client'
import {
  drainClaimableAcrossBoards,
  fetchClaimableSnapshotForBoard,
  type DispatchSnapshotCandidate,
  type RunnerDrainDeps,
  type WatchedBoardRunnerConfig,
} from './runner-drain'
import {
  buildRunnerFsmConfig,
  createInitialRunnerState,
  tryBeginDispatch,
  updateBoardStatuses,
} from './runner-state'
import { createTestServer } from './testing/msw'

const server = createTestServer()

const BOARD_STATUSES = {
  Ready: { kind: 'claimable', role: null },
  'In progress': { kind: 'working', role: null },
  Done: { kind: 'completed', role: null },
}

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' })
})

afterEach(() => {
  server.resetHandlers()
})

afterAll(() => {
  server.close()
})

describe('runner-drain', () => {
  it('drains multiple boards round-robin under a global concurrency cap using real MSW HTTP responses', async () => {
    const client = new SupersonicRestClient({
      serverUrl: 'https://supersonic.test',
      token: 'test-token',
    })

    server.use(
      http.get('https://supersonic.test/api/v1/projects/p-1/tasks', ({ request }) => {
        const url = new URL(request.url)
        const boardId = url.searchParams.get('board_id')
        if (boardId === 'b-1') {
          return HttpResponse.json({
            board: {
              id: 'b-1',
              key: 'ENG',
              name: 'Engineering',
              statuses: BOARD_STATUSES,
              roles: ['developer'],
              stage_order: ['Ready', 'In progress', 'Done'],
            },
            next: null,
            items: [
              {
                id: 't-1',
                key: 'ENG-1',
                title: 'Eng 1',
                status: 'Ready',
                role: 'developer',
                claimable: true,
                leased: false,
                lease_run: null,
                assignee_kind: 'role',
                blockers: [],
              },
              {
                id: 't-2',
                key: 'ENG-2',
                title: 'Eng 2',
                status: 'Ready',
                role: 'developer',
                claimable: true,
                leased: false,
                lease_run: null,
                assignee_kind: 'role',
                blockers: [],
              },
            ],
          })
        }
        return HttpResponse.json({
          board: {
            id: 'b-2',
            key: 'OPS',
            name: 'Operations',
            statuses: BOARD_STATUSES,
            roles: ['developer'],
            stage_order: ['Ready', 'In progress', 'Done'],
          },
          next: null,
          items: [
            {
              id: 't-3',
              key: 'OPS-1',
              title: 'Ops 1',
              status: 'Ready',
              role: 'developer',
              claimable: true,
              leased: false,
              lease_run: null,
              assignee_kind: 'role',
              blockers: [],
            },
          ],
        })
      }),
    )

    const watchedBoards = new Map<string, WatchedBoardRunnerConfig>([
      [
        'b-1',
        {
          boardId: 'b-1',
          roles: { developer: { agent: 'codex', max_concurrency: 2, worktree: true } },
        },
      ],
      [
        'b-2',
        {
          boardId: 'b-2',
          roles: { developer: { agent: 'codex', max_concurrency: 2, worktree: true } },
        },
      ],
    ])

    let state = createInitialRunnerState()
    const fsmConfig = buildRunnerFsmConfig(watchedBoards, {
      globalMaxConcurrency: 2,
      cooldownMs: 30_000,
    })
    const dispatched: DispatchSnapshotCandidate[] = []

    const deps: RunnerDrainDeps = {
      client,
      projectId: 'p-1',
      watchedBoards,
      getState: () => state,
      getFsmConfig: () => fsmConfig,
      getRunSignal: () => undefined,
      isStopped: () => false,
      onBoardStatuses: (boardId, statuses) => {
        state = updateBoardStatuses(state, statuses, boardId)
      },
      onBoardUnavailable: () => undefined,
      dispatchCandidate: async (candidate) => {
        const decision = tryBeginDispatch(
          state,
          {
            boardId: candidate.boardId,
            taskId: candidate.taskId,
            role: candidate.role,
            taskKey: candidate.taskKey,
            runId: `run-${candidate.taskId}`,
            repoRoot: '/repo',
            ...(candidate.status ? { status: candidate.status } : {}),
          },
          fsmConfig,
          1_000,
        )
        state = decision.state
        if (decision.accepted) {
          dispatched.push(candidate)
          return true
        }
        return false
      },
      log: () => undefined,
    }

    const launched = await drainClaimableAcrossBoards(deps)
    expect(launched).toBe(2)
    // Round-robin fairness under global cap=2: one from b-1, then one from b-2 (not two from b-1)
    expect(dispatched.map((c) => c.taskKey)).toEqual(['ENG-1', 'OPS-1'])
    expect(watchedBoards.get('b-1')?.boardKey).toBe('ENG')
    expect(watchedBoards.get('b-2')?.boardKey).toBe('OPS')
  })

  it('drops archived or 404 boards when fetching snapshots', async () => {
    const client = new SupersonicRestClient({
      serverUrl: 'https://supersonic.test',
      token: 'test-token',
    })

    server.use(
      http.get('https://supersonic.test/api/v1/projects/p-1/tasks', ({ request }) => {
        const boardId = new URL(request.url).searchParams.get('board_id')
        if (boardId === 'b-archived') {
          return HttpResponse.json({
            board: {
              id: 'b-archived',
              key: 'OLD',
              name: 'Archived',
              archived: true,
              statuses: BOARD_STATUSES,
              roles: ['developer'],
              stage_order: ['Ready'],
            },
            next: null,
            items: [],
          })
        }
        return HttpResponse.json(
          { error: { code: 'board_not_found', message: 'Not found' } },
          { status: 404 },
        )
      }),
    )

    const dropped: Array<{ boardId: string; reason: string }> = []
    const watchedBoards = new Map<string, WatchedBoardRunnerConfig>([
      [
        'b-archived',
        {
          boardId: 'b-archived',
          roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
        },
      ],
      [
        'b-missing',
        {
          boardId: 'b-missing',
          roles: { developer: { agent: 'codex', max_concurrency: 1, worktree: true } },
        },
      ],
    ])
    const state = createInitialRunnerState()
    const fsmConfig = buildRunnerFsmConfig(watchedBoards, { cooldownMs: 30_000 })

    const deps: RunnerDrainDeps = {
      client,
      projectId: 'p-1',
      watchedBoards,
      getState: () => state,
      getFsmConfig: () => fsmConfig,
      getRunSignal: () => undefined,
      isStopped: () => false,
      onBoardStatuses: () => undefined,
      onBoardUnavailable: (boardId, reason) => dropped.push({ boardId, reason }),
      dispatchCandidate: async () => false,
      log: () => undefined,
    }

    expect(await fetchClaimableSnapshotForBoard(deps, 'b-archived')).toBeNull()
    expect(await fetchClaimableSnapshotForBoard(deps, 'b-missing')).toBeNull()
    expect(dropped).toEqual([
      { boardId: 'b-archived', reason: 'board_archived' },
      { boardId: 'b-missing', reason: 'board_not_found' },
    ])
  })
})
