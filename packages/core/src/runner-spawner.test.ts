import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { WorkspaceEvent } from './events'
import { buildWorkerLogPath } from './host-spawner'
import { RestApiError } from './rest-client'
import {
  readWorkerRunManifest,
  resolveWorkerManifestPath,
  writeWorkerRunManifest,
} from './run-manifests'
import {
  captureSlotSessionIdFromLog,
  createSlotSessionIdCapturer,
  defaultAgentSpawner,
  extractLastStderrLine,
  isBoardRemovedEvent,
  isBoardUnavailableError,
  isTransientObservationError,
  redactStderrSecrets,
  sleepWithAbort,
} from './runner-spawner'

function makeWorkspaceEvent(
  event: WorkspaceEvent['event'],
  payload: Record<string, unknown>,
): WorkspaceEvent {
  return {
    event,
    eventId: 'ev-1',
    occurredAt: '2026-12-20T00:00:00.000Z',
    payload,
  }
}

describe('runner-spawner helpers', () => {
  it('redacts bearer tokens, authorization headers, prefixed keys, and key=value secrets', () => {
    expect(redactStderrSecrets('Bearer supersecret123456')).toBe('Bearer [REDACTED]')
    expect(redactStderrSecrets('Authorization: Bearer abcdef123456')).toBe(
      'Authorization: [REDACTED]',
    )
    expect(redactStderrSecrets('failed with supersonic_live_1234567890')).toBe(
      'failed with [REDACTED]',
    )
    expect(redactStderrSecrets('api_key="my-secret-value" token=tok12345')).toBe(
      'api_key=[REDACTED] token=[REDACTED]',
    )
  })

  it('extracts and truncates the last non-empty redacted stderr line', () => {
    expect(extractLastStderrLine(undefined)).toBeUndefined()
    expect(extractLastStderrLine('   \n\n  ')).toBeUndefined()
    expect(extractLastStderrLine('first line\nBearer secret123456789\n\n')).toBe(
      'Bearer [REDACTED]',
    )
    expect(extractLastStderrLine('abcdefghij', 6)).toBe('abcde…')
  })

  it('classifies transient observation errors and board unavailable errors accurately', () => {
    const aborted = new AbortController()
    aborted.abort()
    expect(isTransientObservationError(new Error('network'), aborted.signal)).toBe(false)

    const abortErr = new Error('aborted')
    abortErr.name = 'AbortError'
    expect(isTransientObservationError(abortErr)).toBe(false)
    expect(isTransientObservationError(new RestApiError(503, 'unavailable', 'down'))).toBe(true)
    expect(isTransientObservationError(new RestApiError(429, 'rate_limited', 'slow down'))).toBe(
      true,
    )
    expect(isTransientObservationError(new RestApiError(408, 'timeout', 'timed out'))).toBe(true)
    expect(isTransientObservationError(new RestApiError(404, 'not_found', 'missing'))).toBe(false)
    expect(isTransientObservationError(new Error('ECONNRESET'))).toBe(true)

    expect(isBoardUnavailableError(new Error('other'))).toBe(false)
    expect(isBoardUnavailableError(new RestApiError(404, 'not_found', 'missing'))).toBe(true)
    expect(isBoardUnavailableError(new RestApiError(400, 'board_archived', 'archived'))).toBe(true)
    expect(isBoardUnavailableError(new RestApiError(409, 'conflict', 'Board is archived'))).toBe(
      true,
    )
    expect(isBoardUnavailableError(new RestApiError(500, 'internal', 'boom'))).toBe(false)
  })

  it('detects board removal events from board.updated payloads', () => {
    expect(isBoardRemovedEvent(makeWorkspaceEvent('task.claimable', { archived: true }))).toBe(
      false,
    )
    expect(isBoardRemovedEvent(makeWorkspaceEvent('board.updated', { archived: true }))).toBe(true)
    expect(
      isBoardRemovedEvent(makeWorkspaceEvent('board.updated', { action: 'board.archived' })),
    ).toBe(true)
    expect(isBoardRemovedEvent(makeWorkspaceEvent('board.updated', { action: 'deleted' }))).toBe(
      true,
    )
    expect(
      isBoardRemovedEvent(makeWorkspaceEvent('board.updated', { action: 'task.updated' })),
    ).toBe(false)
  })

  it('resolves sleepWithAbort immediately on zero delay or abort signal', async () => {
    expect(await sleepWithAbort(0)).toBe(true)

    const preAborted = new AbortController()
    preAborted.abort()
    expect(await sleepWithAbort(50, preAborted.signal)).toBe(false)

    const controller = new AbortController()
    const promise = sleepWithAbort(5_000, controller.signal)
    controller.abort()
    expect(await promise).toBe(false)
  })

  it('spawns a real child process via defaultAgentSpawner and captures stderr and error exits', async () => {
    const okHandle = defaultAgentSpawner({
      agent: 'codex',
      command: process.execPath,
      args: ['-e', 'process.stderr.write("line-one\\nline-two\\n")'],
      cwd: process.cwd(),
      env: {},
      prompt: 'test',
      permissions: 'auto',
      mcpConfigured: true,
    })
    expect(okHandle.pid).toBeTypeOf('number')
    const okExit = await okHandle.waitForExit()
    expect(okExit.exitCode).toBe(0)
    expect(okExit.stderr).toContain('line-two')

    const missingHandle = defaultAgentSpawner({
      agent: 'codex',
      command: '/nonexistent-binary-path-supersonic-test',
      args: [],
      cwd: process.cwd(),
      env: {},
      prompt: 'test',
      permissions: 'auto',
      mcpConfigured: true,
    })
    const missingExit = await missingHandle.waitForExit()
    expect(missingExit.exitCode).toBe(1)
    expect(missingExit.stderr).toBeTruthy()
  })

  it('prepares worktree, builds launch spec, patches slot details, and spawns via launchWorkerForSlot', async () => {
    const { launchWorkerForSlot } = await import('./runner-spawner')
    const logs: string[] = []
    const emittedMcpHints = new Set<string>()
    let workingCalls = 0
    let slot = {
      boardId: 'b-1',
      role: 'developer',
      agent: 'codex',
      taskId: 't-1',
      taskKey: 'ENG-1',
      runId: 'run-1',
      worktreePath: '/repo',
      inPlace: false,
      startedAt: 1_000,
    }

    let capturedArgs: string[] = []
    let capturedModel: string | undefined
    let capturedThinking: string | undefined

    const result = await launchWorkerForSlot({
      projectId: 'p-1',
      repoRoot: '/repo',
      permissions: 'auto',
      roleConfig: {
        agent: 'codex',
        model: 'gpt-5.4',
        thinking: 'xhigh',
        max_concurrency: 1,
        worktree: true,
      },
      slot,
      taskTitle: 'Test task',
      worktreeProvider: {
        async ensureWorktree(opts) {
          return {
            path: `${opts.repoRoot}/.supersonic/worktrees/${opts.taskKey}`,
            inPlace: false,
            created: true,
            bootstrapped: false,
            notice: 'created fresh worktree',
          }
        },
        async isClean() {
          return true
        },
        async removeWorktree() {
          return { removed: true }
        },
      },
      spawner: (spec) => {
        capturedArgs = spec.args
        capturedModel = spec.model
        capturedThinking = spec.thinking
        return {
          pid: 4242,
          target: { host: 'headless', target: '/tmp/worker.log' },
          waitForExit: async () => ({ exitCode: 0 }),
        }
      },
      isStopped: () => false,
      emittedMcpHints,
      onSlotPatched: (patch) => {
        slot = { ...slot, ...patch }
        return slot
      },
      onWorking: () => {
        workingCalls += 1
      },
      log: (msg) => logs.push(msg),
    })

    expect(result.aborted).toBe(false)
    expect(workingCalls).toBe(1)
    expect(capturedModel).toBe('gpt-5.4')
    expect(capturedThinking).toBe('xhigh')
    expect(capturedArgs).toContain('--model')
    expect(capturedArgs).toContain('gpt-5.4')
    expect(capturedArgs).toContain('-c')
    expect(capturedArgs).toContain('model_reasoning_effort=xhigh')
    expect(result.slot.worktreePath).toBe('/repo/.supersonic/worktrees/ENG-1')
    expect(result.slot.target?.pid).toBe(4242)
    expect(logs.some((l) => l.includes('created fresh worktree'))).toBe(true)
  })

  it('forwards env to buildAgentLaunchSpec so GROK_HOME config suppresses false mcpSetupHint', async () => {
    const { launchWorkerForSlot } = await import('./runner-spawner')
    const dir = mkdtempSync(join(tmpdir(), 'supersonic-spawner-grok-home-'))
    const repoRoot = join(dir, 'repo')
    const homeDir = join(dir, 'home')
    const grokHome = join(dir, 'custom-grok-home')
    mkdirSync(repoRoot, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(grokHome, { recursive: true })
    writeFileSync(
      join(grokHome, 'config.toml'),
      '[mcp_servers.supersonic]\nurl = "https://gosupersonic.sh/mcp"\n',
      'utf8',
    )

    try {
      const logs: string[] = []
      const emittedMcpHints = new Set<string>()
      let slot = {
        boardId: 'b-1',
        role: 'developer',
        agent: 'grok',
        taskId: 't-grok',
        taskKey: 'ENG-449',
        runId: 'run-grok-1',
        worktreePath: repoRoot,
        inPlace: true,
        startedAt: 1_000,
      }
      let spawnedMcpConfigured = false
      let spawnedHint: string | undefined = 'unset'

      await launchWorkerForSlot({
        projectId: 'p-1',
        repoRoot,
        homeDir,
        env: { GROK_HOME: grokHome },
        permissions: 'auto',
        roleConfig: {
          agent: 'grok',
          max_concurrency: 1,
          worktree: false,
        },
        slot,
        taskTitle: 'Grok GROK_HOME test',
        worktreeProvider: {
          async ensureWorktree() {
            return { path: repoRoot, inPlace: true, created: false, bootstrapped: false }
          },
          async isClean() {
            return true
          },
          async removeWorktree() {
            return { removed: true }
          },
        },
        spawner: (spec) => {
          spawnedMcpConfigured = spec.mcpConfigured
          spawnedHint = spec.mcpSetupHint
          return {
            pid: 5151,
            target: { host: 'headless', target: '/tmp/grok.log' },
            waitForExit: async () => ({ exitCode: 0 }),
          }
        },
        isStopped: () => false,
        emittedMcpHints,
        onSlotPatched: (patch) => {
          slot = { ...slot, ...patch }
          return slot
        },
        onWorking: () => undefined,
        log: (msg) => logs.push(msg),
      })

      expect(spawnedMcpConfigured).toBe(true)
      expect(spawnedHint).toBeUndefined()
      expect(emittedMcpHints.size).toBe(0)
      expect(logs.some((l) => l.includes('No Supersonic MCP config'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('incrementally captures and persists real session_id from NDJSON logs for codex/antigravity/opencode and ignores custom_templates', () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'supersonic-session-capture-'))
    try {
      const logPath = buildWorkerLogPath(repoRoot, 'ENG-425', 'run-codex-1')
      mkdirSync(join(repoRoot, '.supersonic', 'runs'), { recursive: true })
      writeWorkerRunManifest(repoRoot, {
        runId: 'run-codex-1',
        pid: 12345,
        taskId: 't-425',
        taskKey: 'ENG-425',
        role: 'developer',
        agent: 'codex',
        worktreePath: repoRoot,
        logPath,
        startedAt: 1_700_000_000_000,
        endedAt: null,
        exitCode: null,
        status: 'running',
        launchMode: 'runner',
        summary: null,
      })

      const capturedIds: string[] = []
      const capturer = createSlotSessionIdCapturer({
        repoRoot,
        agent: 'codex',
        taskKey: 'ENG-425',
        runId: 'run-codex-1',
        logPath,
        onCaptured: (sid) => capturedIds.push(sid),
      })
      expect(capturer).not.toBeNull()

      // Partial JSON line written -> not captured yet
      writeFileSync(logPath, '{"type":"thread.started","thread_id":"thr-live', 'utf8')
      expect(capturer!.poll()).toBeUndefined()
      expect(capturedIds).toEqual([])

      // Complete line appended -> captured, persisted to manifest, and callback fires once
      appendFileSync(logPath, '-999"}\n', 'utf8')
      expect(capturer!.poll()).toBe('thr-live-999')
      expect(capturer!.poll()).toBeUndefined()
      expect(capturedIds).toEqual(['thr-live-999'])

      const manifestPath = resolveWorkerManifestPath(repoRoot, {
        taskKey: 'ENG-425',
        runId: 'run-codex-1',
        logPath,
      })
      expect(readWorkerRunManifest(manifestPath)?.sessionId).toBe('thr-live-999')

      // Custom template returns null capturer (raw text fallback)
      expect(
        createSlotSessionIdCapturer({
          repoRoot,
          agent: 'my-custom-agent',
          taskKey: 'ENG-425',
          runId: 'run-custom',
          logPath,
        }),
      ).toBeNull()

      // captureSlotSessionIdFromLog works for antigravity one-shot extraction
      const agyLogPath = buildWorkerLogPath(repoRoot, 'ENG-425', 'run-agy-1')
      writeWorkerRunManifest(repoRoot, {
        runId: 'run-agy-1',
        pid: 12346,
        taskId: 't-425-agy',
        taskKey: 'ENG-425',
        role: 'developer',
        agent: 'antigravity',
        worktreePath: repoRoot,
        logPath: agyLogPath,
        startedAt: 1_700_000_001_000,
        endedAt: null,
        exitCode: null,
        status: 'running',
        launchMode: 'runner',
        summary: null,
      })
      writeFileSync(
        agyLogPath,
        `${JSON.stringify({ event: 'init', conversation_id: 'agy-conv-real-1' })}\n`,
        'utf8',
      )
      const agySession = captureSlotSessionIdFromLog({
        repoRoot,
        slot: {
          agent: 'antigravity',
          taskKey: 'ENG-425',
          runId: 'run-agy-1',
          target: { host: 'headless', target: agyLogPath, logPath: agyLogPath },
        },
      })
      expect(agySession).toBe('agy-conv-real-1')
      const agyManifestPath = resolveWorkerManifestPath(repoRoot, {
        taskKey: 'ENG-425',
        runId: 'run-agy-1',
        logPath: agyLogPath,
      })
      expect(readWorkerRunManifest(agyManifestPath)?.sessionId).toBe('agy-conv-real-1')
    } finally {
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })
})
