import {
  sanitizeTaskKey,
  type EnsureWorktreeOptions,
  type RemoveWorktreeResult,
  type WorktreeHandle,
  type WorktreeProvider,
} from '@supersonic/core'
import type { HostResult } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'

export type OrcaListedWorkspace = HostResult<'workspace.list'>['workspaces'][number]
export type OrcaListedProject = HostResult<'project.list'>['projects'][number]

export interface OrcaWorkspaceProviderOptions {
  readonly getDefaultProjectId?: () => string | null
  readonly getDefaultHostId?: () => string | null
  readonly getDefaultWorkspaceId?: () => string | null
}

/**
 * Matches Orca's documented local-path check (`plugin-authoring.md`):
 * a workspace is local when `hostId` is `local` or `null` and its path is not a WSL UNC/share path.
 */
export function isWslPath(inputPath: string): boolean {
  const lower = inputPath.trim().toLowerCase()
  return (
    lower.startsWith('\\\\wsl.localhost\\') ||
    lower.startsWith('\\\\wsl$\\') ||
    lower.startsWith('//wsl.localhost/')
  )
}

export function isLocalOrcaWorkspace(hostId: string | null | undefined, path: string): boolean {
  const hostIsLocal = hostId === undefined || hostId === null || hostId === 'local'
  return hostIsLocal && !isWslPath(path)
}

export function branchNameForTask(taskKey: string): string {
  return `supersonic/${sanitizeTaskKey(taskKey).toLowerCase()}`
}

export function extractTaskKeyFromBranch(branch: string | null | undefined): string | undefined {
  if (!branch) {
    return undefined
  }
  const prefix = 'supersonic/'
  if (!branch.toLowerCase().startsWith(prefix)) {
    return undefined
  }
  const suffix = branch.slice(prefix.length).trim()
  return suffix ? suffix.toUpperCase() : undefined
}

const CORE_TO_ORCA_AGENT: Record<string, string> = {
  'claude-code': 'claude',
  claude: 'claude',
  codex: 'codex',
  antigravity: 'antigravity',
  pi: 'pi',
  opencode: 'opencode',
}

const ORCA_TO_CORE_AGENT: Record<string, string> = {
  claude: 'claude-code',
  'claude-code': 'claude-code',
  codex: 'codex',
  antigravity: 'antigravity',
  pi: 'pi',
  opencode: 'opencode',
}

export function mapCoreAgentToOrcaAgent(agent: string): string {
  const trimmed = agent.trim()
  return CORE_TO_ORCA_AGENT[trimmed.toLowerCase()] ?? trimmed
}

export function mapOrcaAgentToCoreAgent(agent: string): string {
  const trimmed = agent.trim()
  return ORCA_TO_CORE_AGENT[trimmed.toLowerCase()] ?? trimmed
}

function normalizePathForCompare(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length > 1 && (trimmed.endsWith('/') || trimmed.endsWith('\\'))) {
    return trimmed.slice(0, -1)
  }
  return trimmed
}

/**
 * Real Orca workspace provider built strictly on Orca Host API 1.x methods:
 * `workspace.list`, `project.list`, `workspace.create`, and `workspace.open`.
 */
export class OrcaWorkspaceProvider implements WorktreeProvider {
  private readonly orca: OrcaWorkerApi
  private readonly options: OrcaWorkspaceProviderOptions
  private readonly workspaceIdByPath = new Map<string, string>()

  constructor(orca: OrcaWorkerApi, options: OrcaWorkspaceProviderOptions = {}) {
    this.orca = orca
    this.options = options
  }

  recordWorkspacePath(path: string, workspaceId: string): void {
    this.workspaceIdByPath.set(normalizePathForCompare(path), workspaceId)
  }

  getWorkspaceIdForPath(path: string): string | undefined {
    return this.workspaceIdByPath.get(normalizePathForCompare(path))
  }

  async listWorkspaces(includeStatus = true): Promise<readonly OrcaListedWorkspace[]> {
    if (!this.orca.host.has('workspace.list')) {
      return []
    }
    const result = await this.orca.host.call(
      'workspace.list',
      includeStatus ? { includeStatus: true } : {},
    )
    for (const ws of result.workspaces) {
      this.recordWorkspacePath(ws.path, ws.id)
    }
    return result.workspaces
  }

  async listProjects(): Promise<readonly OrcaListedProject[]> {
    if (!this.orca.host.has('project.list')) {
      return []
    }
    const result = await this.orca.host.call('project.list')
    return result.projects
  }

  async openWorkspace(workspaceId: string): Promise<boolean> {
    if (!this.orca.host.has('workspace.open')) {
      return false
    }
    const result = await this.orca.host.call('workspace.open', { workspaceId })
    return result.opened
  }

  async resolveWorkspaceId(path: string): Promise<string | undefined> {
    const cached = this.getWorkspaceIdForPath(path)
    if (cached) {
      return cached
    }
    const target = normalizePathForCompare(path)
    const workspaces = await this.listWorkspaces(false)
    const matched = workspaces.find((ws) => normalizePathForCompare(ws.path) === target)
    if (matched) {
      return matched.id
    }
    return this.options.getDefaultWorkspaceId?.() ?? undefined
  }

  async ensureWorktree(options: EnsureWorktreeOptions): Promise<WorktreeHandle> {
    if (options.inPlace) {
      const defaultId = this.options.getDefaultWorkspaceId?.()
      if (defaultId) {
        this.recordWorkspacePath(options.repoRoot, defaultId)
      }
      return {
        path: options.repoRoot,
        inPlace: true,
        created: false,
        bootstrapped: false,
      }
    }

    const safeKey = sanitizeTaskKey(options.taskKey)
    const branch = branchNameForTask(safeKey)
    const existing = await this.listWorkspaces(false)

    const matched = existing.find((ws) => {
      const branchMatch = ws.branch?.toLowerCase() === branch.toLowerCase()
      const nameMatch =
        ws.name.toLowerCase() === branch.toLowerCase() ||
        ws.name.toLowerCase() === safeKey.toLowerCase()
      return branchMatch || nameMatch
    })

    if (matched) {
      this.recordWorkspacePath(matched.path, matched.id)
      return {
        path: matched.path,
        ...(matched.branch ? { branch: matched.branch } : { branch }),
        inPlace: false,
        created: false,
        bootstrapped: false,
      }
    }

    if (!this.orca.host.has('workspace.create')) {
      throw new Error(
        'This version of Orca does not expose host method "workspace.create" (requires Orca >= 1.4.259).',
      )
    }

    const targetProject = await this.resolveTargetProject(options.repoRoot, existing)
    if (!targetProject) {
      throw new Error(
        `No Orca Git project matched workspace root "${options.repoRoot}". Open the Git project in Orca first.`,
      )
    }

    const created = await this.orca.host.call('workspace.create', {
      projectId: targetProject.projectId,
      ...(targetProject.hostId ? { hostId: targetProject.hostId } : {}),
      name: branch,
      ...(options.baseRef ? { baseBranch: options.baseRef } : {}),
    })

    const refreshed = await this.listWorkspaces(false)
    const createdWorkspace = refreshed.find((ws) => ws.id === created.workspaceId)
    const resolvedPath = createdWorkspace?.path ?? options.repoRoot
    this.recordWorkspacePath(resolvedPath, created.workspaceId)

    return {
      path: resolvedPath,
      branch: createdWorkspace?.branch ?? branch,
      inPlace: false,
      created: true,
      bootstrapped: false,
    }
  }

  /**
   * Orca Host API 1.x does not expose a worktree clean/remove endpoint; Orca manages
   * workspace cleanup itself, so we preserve Orca workspaces conservatively.
   */
  isClean(_worktreePath: string): Promise<boolean> {
    return Promise.resolve(false)
  }

  removeWorktree(
    _worktreePath: string,
    options?: { repoRoot?: string; inPlace?: boolean },
  ): Promise<RemoveWorktreeResult> {
    if (options?.inPlace) {
      return Promise.resolve({ removed: false, reason: 'in_place' })
    }
    return Promise.resolve({ removed: false, reason: 'dirty' })
  }

  private async resolveTargetProject(
    repoRoot: string,
    workspaces: readonly OrcaListedWorkspace[],
  ): Promise<{ projectId: string; hostId: string | null } | null> {
    const defaultProjectId = this.options.getDefaultProjectId?.()
    if (defaultProjectId) {
      return {
        projectId: defaultProjectId,
        hostId: this.options.getDefaultHostId?.() ?? null,
      }
    }

    const normalizedRoot = normalizePathForCompare(repoRoot)
    const matchedWorkspace = workspaces.find(
      (ws) => normalizePathForCompare(ws.path) === normalizedRoot && ws.projectId,
    )
    if (matchedWorkspace?.projectId) {
      return {
        projectId: matchedWorkspace.projectId,
        hostId: matchedWorkspace.hostId,
      }
    }

    const projects = await this.listProjects()
    const gitProjects = projects.filter((proj) => proj.kind === 'git')
    const matchedProject =
      gitProjects.find((proj) => normalizePathForCompare(proj.path) === normalizedRoot) ??
      gitProjects[0]

    if (!matchedProject) {
      return null
    }
    return {
      projectId: matchedProject.id,
      hostId: matchedProject.hostId,
    }
  }
}
