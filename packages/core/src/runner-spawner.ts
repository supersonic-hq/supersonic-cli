import { spawn } from 'node:child_process'
import { buildAgentLaunchSpec, type AgentLaunchSpec } from './agent-clients'
import type { AgentPermissionMode, CustomAgentTemplate, ResolvedRoleRunnerConfig } from './config'
import type { WorkspaceEvent } from './events'
import { RestApiError } from './rest-client'
import type { RunnerSlot, WorkerTargetInfo } from './runner-state'
import type { WorktreeProvider } from './worktree'

export interface LaunchWorkerForSlotParams {
  projectId: string
  repoRoot: string
  homeDir?: string
  worktreeBootstrap?: string
  customTemplates?: Record<string, CustomAgentTemplate>
  permissions: AgentPermissionMode
  roleConfig: ResolvedRoleRunnerConfig
  slot: RunnerSlot
  taskTitle: string
  checkpoint?: string | null
  worktreeProvider: WorktreeProvider
  spawner: AgentSpawner
  isStopped: () => boolean
  emittedMcpHints: Set<string>
  onSlotPatched: (
    patch: Partial<Pick<RunnerSlot, 'worktreePath' | 'inPlace' | 'sessionId' | 'target'>>,
  ) => RunnerSlot
  onWorking: () => void
  log: (message: string) => void
}

export interface LaunchWorkerForSlotResult {
  aborted: boolean
  slot: RunnerSlot
  spawned?: SpawnedAgentHandle
}

export async function launchWorkerForSlot(
  params: LaunchWorkerForSlotParams,
): Promise<LaunchWorkerForSlotResult> {
  const {
    projectId,
    repoRoot,
    homeDir,
    worktreeBootstrap,
    customTemplates,
    permissions,
    roleConfig,
    taskTitle,
    checkpoint,
    worktreeProvider,
    spawner,
    isStopped,
    emittedMcpHints,
    onSlotPatched,
    onWorking,
    log,
  } = params
  let slot = params.slot

  const worktree = await worktreeProvider.ensureWorktree({
    repoRoot,
    taskKey: slot.taskKey,
    inPlace: !roleConfig.worktree,
    ...(worktreeBootstrap ? { bootstrapCommand: worktreeBootstrap } : {}),
  })
  if (worktree.notice) {
    log(`${slot.taskKey}: ${worktree.notice}`)
  }
  if (isStopped()) {
    return { aborted: true, slot }
  }
  slot = onSlotPatched({
    worktreePath: worktree.path,
    inPlace: worktree.inPlace,
  })

  const launchSpec = buildAgentLaunchSpec({
    agent: roleConfig.agent,
    ...(roleConfig.model ? { model: roleConfig.model } : {}),
    ...(roleConfig.thinking ? { thinking: roleConfig.thinking } : {}),
    permissions,
    task: {
      projectId,
      boardId: slot.boardId,
      taskId: slot.taskId,
      taskKey: slot.taskKey,
      taskTitle,
      role: slot.role,
      runId: slot.runId,
      worktreePath: worktree.path,
      inPlace: worktree.inPlace,
      ...(checkpoint ? { checkpoint } : {}),
    },
    ...(homeDir ? { homeDir } : {}),
    workspaceDir: repoRoot,
    ...(customTemplates ? { customTemplates } : {}),
  })

  if (launchSpec.sessionId) {
    slot = onSlotPatched({ sessionId: launchSpec.sessionId })
  }

  if (launchSpec.mcpSetupHint && !emittedMcpHints.has(roleConfig.agent)) {
    emittedMcpHints.add(roleConfig.agent)
    log(`Hint: ${launchSpec.mcpSetupHint}`)
  }

  onWorking()
  const spawned = await spawner(launchSpec)

  const target = spawned.target
    ? spawned.pid !== undefined && spawned.target.pid === undefined
      ? { ...spawned.target, pid: spawned.pid }
      : spawned.target
    : undefined
  if (target) {
    slot = onSlotPatched({ target })
  }

  return { aborted: false, slot, spawned }
}

const MAX_STDERR_TAIL_BYTES = 16_384
const MAX_STDERR_LINE_LENGTH = 240

export function isTransientObservationError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return false
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return false
  }
  if (err instanceof RestApiError) {
    return err.status >= 500 || err.status === 429 || err.status === 408
  }
  return true
}

export function isBoardUnavailableError(err: unknown): boolean {
  if (!(err instanceof RestApiError)) {
    return false
  }
  const code = err.code.toLowerCase()
  if (code === 'board_archived' || code === 'board_not_found') {
    return true
  }
  if (err.status === 404) {
    return true
  }
  if (err.status === 409 && /board.*archived|archived.*board/i.test(`${err.code} ${err.message}`)) {
    return true
  }
  return false
}

export function isBoardRemovedEvent(event: WorkspaceEvent): boolean {
  if (event.event !== 'board.updated') {
    return false
  }
  if (event.payload['archived'] === true) {
    return true
  }
  const action =
    typeof event.payload['action'] === 'string' ? event.payload['action'].trim().toLowerCase() : ''
  return (
    action === 'board.archived' ||
    action === 'board.deleted' ||
    action === 'board_archived' ||
    action === 'board_deleted' ||
    action === 'archived' ||
    action === 'deleted'
  )
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.resolve(false)
  }
  if (ms <= 0) {
    return Promise.resolve(true)
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function redactStderrSecrets(input: string): string {
  return input
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]')
    .replace(/\b(Authorization\s*:\s*)(?:Bearer\s+)?[^\s,;'"`]+/gi, '$1[REDACTED]')
    .replace(
      /\b((?:supersonic|ss|sk|ghp|gho|ghu|ghs|github_pat|xox[baprs]|AIza)[A-Za-z0-9_-]{8,})\b/g,
      '[REDACTED]',
    )
    .replace(
      /\b([A-Za-z0-9_]*(?:token|api[_-]?key|secret|password|auth(?:orization)?)[A-Za-z0-9_]*\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1[REDACTED]',
    )
}

export function extractLastStderrLine(
  raw: string | null | undefined,
  maxLength = MAX_STDERR_LINE_LENGTH,
): string | undefined {
  if (!raw) {
    return undefined
  }
  const lines = raw.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim()
    if (trimmed) {
      const redacted = redactStderrSecrets(trimmed)
      if (redacted.length <= maxLength) {
        return redacted
      }
      return `${redacted.slice(0, Math.max(1, maxLength - 1))}…`
    }
  }
  return undefined
}

export interface SpawnedAgentExit {
  exitCode: number | null
  signal?: string | null
  stderr?: string | null
}

export interface SpawnedAgentHandle {
  pid?: number
  target?: WorkerTargetInfo
  kill?: (signal?: NodeJS.Signals | number) => void
  waitForExit: () => Promise<SpawnedAgentExit>
}

export type AgentSpawner = (
  spec: AgentLaunchSpec,
) => Promise<SpawnedAgentHandle> | SpawnedAgentHandle

export function defaultAgentSpawner(spec: AgentLaunchSpec): SpawnedAgentHandle {
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: { ...process.env, ...spec.env },
    stdio: ['inherit', 'inherit', 'pipe'],
  })

  let stderrTail = ''
  child.stderr?.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    process.stderr.write(text)
    stderrTail += text
    if (stderrTail.length > MAX_STDERR_TAIL_BYTES) {
      stderrTail = stderrTail.slice(stderrTail.length - MAX_STDERR_TAIL_BYTES)
    }
  })

  return {
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    kill: (signal: NodeJS.Signals | number = 'SIGTERM') => {
      try {
        child.kill(signal)
      } catch {
        // Ignore ESRCH or already-exited child
      }
    },
    waitForExit: () =>
      new Promise((resolveExit) => {
        let settled = false
        const finish = (result: SpawnedAgentExit) => {
          if (settled) {
            return
          }
          settled = true
          resolveExit(result)
        }
        child.once('close', (code, sig) => {
          finish({
            exitCode: code,
            signal: sig,
            ...(stderrTail.length > 0 ? { stderr: stderrTail } : {}),
          })
        })
        child.once('error', (err) => {
          const combinedStderr = stderrTail.length > 0 ? stderrTail : err.message
          finish({
            exitCode: 1,
            signal: null,
            ...(combinedStderr ? { stderr: combinedStderr } : {}),
          })
        })
      }),
  }
}
