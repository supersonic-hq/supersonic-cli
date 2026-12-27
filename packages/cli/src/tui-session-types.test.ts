import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import {
  buildMultiBoardRoleSlots,
  createTerminalForSession,
  createTuiBackgroundSpawner,
  formatOpenedStatus,
  formatWorkerExitSummary,
  inferBoardKeyFromTaskKey,
  manifestToCockpitWorkerItem,
  mergeRecentWorkers,
  readViewportSize,
  type BackgroundChildProcess,
  type TtyWritable,
} from './tui-session-types'

class FakeChild extends EventEmitter implements BackgroundChildProcess {
  readonly pid = 4242
  constructor(exitCode: number | null = 0) {
    super()
    queueMicrotask(() => {
      this.emit('exit', exitCode, null)
    })
  }
}

describe('tui-session-types', () => {
  it('spawns background agents with stdio: ignore and resolves exit status', async () => {
    let capturedStdio: string | undefined
    const spawner = createTuiBackgroundSpawner((_cmd, _args, opts) => {
      capturedStdio = opts.stdio
      return new FakeChild(0)
    })
    const handle = await spawner({
      agent: 'claude-code',
      permissions: 'auto',
      prompt: 'work',
      mcpConfigured: true,
      command: 'claude',
      args: ['-p', 'work'],
      cwd: '/tmp/repo',
      env: {},
    })
    expect(capturedStdio).toBe('ignore')
    expect(handle.pid).toBe(4242)
    await expect(handle.waitForExit()).resolves.toEqual({ exitCode: 0, signal: null })
  })

  it('reads viewport dimensions with fallbacks and constructs a stream terminal for virtual streams', () => {
    const out = new PassThrough() as TtyWritable
    expect(readViewportSize(out)).toEqual({ width: 90, height: 28 })
    out.columns = 120
    out.rows = 36
    expect(readViewportSize(out)).toEqual({ width: 120, height: 36 })

    const term = createTerminalForSession(new PassThrough(), out, {})
    expect(term).toBeDefined()
  })

  it('maps manifests to worker items, merges recent workers, computes role slots, and formats exit/open statuses', () => {
    expect(inferBoardKeyFromTaskKey('ENG-381')).toBe('ENG')
    expect(inferBoardKeyFromTaskKey('invalid')).toBeUndefined()

    const worker = manifestToCockpitWorkerItem(
      {
        runId: 'run-1',
        pid: 100,
        taskId: 't-1',
        taskKey: 'ENG-1',
        role: 'developer',
        agent: 'claude-code',
        worktreePath: '/tmp/wt',
        logPath: '/tmp/log-1.log',
        startedAt: 1_000,
        endedAt: null,
        exitCode: null,
        status: 'running',
        launchMode: 'manual',
        summary: null,
        projectId: 'p-1',
        boardId: 'b-1',
      },
      { rehydrated: true, boardKeyById: new Map([['b-1', 'ENG']]) },
    )
    expect(worker.state).toBe('working')
    expect(worker.boardKey).toBe('ENG')
    expect(worker.rehydrated).toBe(true)

    const slots = buildMultiBoardRoleSlots(
      [
        {
          boardId: 'b-1',
          boardKey: 'ENG',
          roles: {
            developer: {
              agent: 'claude-code',
              max_concurrency: 2,
              worktree: true,
            },
          },
        },
      ],
      [worker],
    )
    expect(slots).toEqual([
      {
        boardId: 'b-1',
        boardKey: 'ENG',
        role: 'developer',
        agent: 'claude-code',
        active: 1,
        max: 2,
      },
    ])

    const merged = mergeRecentWorkers(
      [{ ...worker, runId: 'run-old', startedAt: 100, endedAt: 200, state: 'done' }],
      [{ ...worker, runId: 'run-new', startedAt: 300, endedAt: 400, state: 'done' }],
      2,
    )
    expect(merged.map((m) => m.runId)).toEqual(['run-new', 'run-old'])

    expect(formatWorkerExitSummary([])).toBe('')
    expect(formatWorkerExitSummary([worker])).toContain('1 detached worker remains running')

    expect(
      formatOpenedStatus(
        {
          opened: true,
          method: 'orca',
          url: 'https://gosupersonic.sh/t/1',
          output: 'opened',
        },
        'ENG-1',
        false,
      ),
    ).toContain('Orca browser')
    expect(
      formatOpenedStatus(
        {
          opened: false,
          method: 'print_url',
          copiedToClipboard: true,
          url: 'https://gosupersonic.sh/t/1',
          output: 'copied',
        },
        'ENG-1',
        false,
      ),
    ).toContain('Copied ENG-1 URL to clipboard')
  })
})
