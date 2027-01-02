import { randomUUID } from 'node:crypto'
import { buildAgentLaunchSpec } from '../agent-clients'
import { defaultAgentSpawner, type SpawnedAgentHandle, type WorkerTargetInfo } from '../runner'
import { GitWorktreeManager, isGitRepository } from '../worktree'
import type { LaunchTaskFromCockpitOptions } from './types'

export async function launchTaskFromCockpit(options: LaunchTaskFromCockpitOptions): Promise<{
  runId: string
  sessionId?: string
  worktreePath: string
  inPlace: boolean
  mcpConfigured: boolean
  mcpSetupHint?: string
  worktreeNotice?: string
  target?: WorkerTargetInfo
  handle?: SpawnedAgentHandle
}> {
  const runId = randomUUID()

  const provider = options.worktreeProvider ?? new GitWorktreeManager()
  const resolvedInPlace =
    options.inPlace ?? (options.worktreeProvider ? undefined : !isGitRepository(options.repoRoot))
  const wt = await provider.ensureWorktree({
    repoRoot: options.repoRoot,
    taskKey: options.task.key,
    ...(resolvedInPlace !== undefined ? { inPlace: resolvedInPlace } : {}),
    ...(options.worktreeBootstrap ? { bootstrapCommand: options.worktreeBootstrap } : {}),
  })

  const spec = buildAgentLaunchSpec({
    agent: options.agent,
    ...(options.model ? { model: options.model } : {}),
    ...(options.thinking ? { thinking: options.thinking } : {}),
    ...(options.permissions ? { permissions: options.permissions } : {}),
    task: {
      projectId: options.projectId,
      boardId: options.boardId,
      taskId: options.task.id,
      taskKey: options.task.key,
      taskTitle: options.task.title,
      role: options.task.role ?? null,
      runId,
      worktreePath: wt.path,
      inPlace: wt.inPlace,
      checkpoint: options.task.checkpoint ?? null,
    },
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.env ? { env: options.env } : {}),
    workspaceDir: options.repoRoot,
    ...(options.customTemplates ? { customTemplates: options.customTemplates } : {}),
  })

  const spawner = options.spawner ?? defaultAgentSpawner
  const handle = await spawner(spec)

  return {
    runId,
    ...(spec.sessionId ? { sessionId: spec.sessionId } : {}),
    worktreePath: wt.path,
    inPlace: wt.inPlace,
    mcpConfigured: spec.mcpConfigured,
    ...(spec.mcpSetupHint ? { mcpSetupHint: spec.mcpSetupHint } : {}),
    ...(wt.notice ? { worktreeNotice: wt.notice } : {}),
    ...(handle.target ? { target: handle.target } : {}),
    handle,
  }
}
