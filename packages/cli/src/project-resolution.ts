import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import {
  PROJECT_CONFIG_FILENAME,
  SupersonicProjectConfigSchema,
  findProjectConfigPath,
  parseSupersonicProjectConfig,
  type BoardListItem,
  type ProjectSummary,
  type SupersonicProjectConfig,
  type SupersonicRestClient,
} from '@supersonic/core'
import { isTtyStream } from './runner-wizard'

export type ProjectResolutionClient = Pick<
  SupersonicRestClient,
  'listProjects' | 'listBoardOptions'
>

export interface ResolveProjectOnlyOptions {
  client: Pick<SupersonicRestClient, 'listProjects'>
  cwd: string
  projectIdArg?: string
  interactive: boolean
  jsonMode: boolean
  input?: Readable
  output?: Writable
  signal?: AbortSignal
}

export interface ResolvedProjectOnly {
  projectId: string
  projectSource: 'override' | 'file' | 'inferred' | 'picker'
  worktreeBootstrap?: string
}

export interface ResolveProjectAndBoardOptions {
  client: ProjectResolutionClient
  cwd: string
  projectIdArg?: string
  boardIdArg?: string
  interactive: boolean
  jsonMode: boolean
  input?: Readable
  output?: Writable
  signal?: AbortSignal
  pickProjectBoard?: (client: ProjectResolutionClient) => Promise<SupersonicProjectConfig>
}

export interface ResolvedProjectAndBoard {
  projectId: string
  boardId: string
  projectSource: 'override' | 'file' | 'inferred' | 'picker'
  worktreeBootstrap?: string
}

interface PromptSession {
  ask(prompt: string): Promise<string>
  close(): void
}

function createSelectionPromptSession(options: {
  input: Readable
  output: Writable
  signal?: AbortSignal
}): PromptSession {
  const terminal = isTtyStream(options.input)
  const rl = createInterface({
    input: options.input,
    output: options.output,
    terminal,
  })

  const lineQueue: string[] = []
  let waiter: { resolve: (line: string) => void; reject: (err: Error) => void } | null = null
  let cancelled = false
  let closed = false

  const failWaiter = (err: Error) => {
    const active = waiter
    waiter = null
    active?.reject(err)
  }

  const onLine = (line: string) => {
    if (cancelled) {
      return
    }
    if (waiter) {
      const active = waiter
      waiter = null
      active.resolve(line)
      return
    }
    lineQueue.push(line)
  }

  const onSigint = () => {
    cancelled = true
    lineQueue.length = 0
    rl.close()
    failWaiter(new Error('Project/board selection cancelled (Ctrl+C).'))
  }

  const onClose = () => {
    closed = true
    if (waiter) {
      failWaiter(
        new Error(
          cancelled
            ? 'Project/board selection cancelled (Ctrl+C).'
            : 'Input closed before project/board selection completed.',
        ),
      )
    }
  }

  const onAbort = () => {
    cancelled = true
    lineQueue.length = 0
    rl.close()
    failWaiter(new Error('Project/board selection cancelled.'))
  }

  rl.on('line', onLine)
  rl.on('SIGINT', onSigint)
  rl.on('close', onClose)
  options.signal?.addEventListener('abort', onAbort, { once: true })

  return {
    ask(prompt: string): Promise<string> {
      if (cancelled || options.signal?.aborted) {
        return Promise.reject(new Error('Project/board selection cancelled.'))
      }
      if (lineQueue.length > 0) {
        options.output.write(prompt)
        return Promise.resolve(lineQueue.shift()!)
      }
      if (closed) {
        options.output.write(prompt)
        return Promise.reject(new Error('Input closed before project/board selection completed.'))
      }
      return new Promise<string>((resolveLine, rejectLine) => {
        waiter = { resolve: resolveLine, reject: rejectLine }
        rl.setPrompt(prompt)
        rl.prompt(true)
      })
    },
    close(): void {
      options.signal?.removeEventListener('abort', onAbort)
      rl.off('line', onLine)
      rl.off('SIGINT', onSigint)
      rl.off('close', onClose)
      if (!closed) {
        rl.close()
      }
    },
  }
}

function formatProjectList(projects: readonly ProjectSummary[]): string {
  return projects.map((project) => `  - ${project.name} (${project.id})`).join('\n')
}

function formatBoardList(boards: readonly BoardListItem[]): string {
  return boards.map((board) => `  - ${board.name} [${board.key}] (${board.id})`).join('\n')
}

function formatAvailableProjectsSection(activeProjects: readonly ProjectSummary[]): string {
  if (activeProjects.length === 0) {
    return '\nNo active projects are accessible with the current credential.'
  }
  return `\nActive projects:\n${formatProjectList(activeProjects)}`
}

function formatAvailableBoardsSection(activeBoards: readonly BoardListItem[]): string {
  if (activeBoards.length === 0) {
    return '\nNo active boards exist in this project.'
  }
  return `\nActive boards:\n${formatBoardList(activeBoards)}`
}

function parseProjectChoice(
  raw: string,
  projects: readonly ProjectSummary[],
): { ok: true; value: ProjectSummary } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (trimmed === '') {
    return {
      ok: false,
      error: `Enter 1-${String(projects.length)}, a project ID, or a project name.`,
    }
  }

  if (/^\d+$/.test(trimmed)) {
    const index = Number(trimmed)
    if (index >= 1 && index <= projects.length) {
      return { ok: true, value: projects[index - 1]! }
    }
    return {
      ok: false,
      error: `Invalid selection "${trimmed}". Enter 1-${String(projects.length)}, a project ID, or a project name.`,
    }
  }

  const byId = projects.find((project) => project.id === trimmed)
  if (byId) {
    return { ok: true, value: byId }
  }

  const lower = trimmed.toLowerCase()
  const byName = projects.filter((project) => project.name.toLowerCase() === lower)
  if (byName.length === 1) {
    return { ok: true, value: byName[0]! }
  }
  if (byName.length > 1) {
    return {
      ok: false,
      error: `Project name "${trimmed}" is ambiguous. Enter 1-${String(projects.length)} or a project ID.`,
    }
  }

  return {
    ok: false,
    error: `Unknown project "${trimmed}". Enter 1-${String(projects.length)}, a project ID, or a project name.`,
  }
}

function parseBoardChoice(
  raw: string,
  boards: readonly BoardListItem[],
): { ok: true; value: BoardListItem } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (trimmed === '') {
    return {
      ok: false,
      error: `Enter 1-${String(boards.length)}, a board ID, key, or name.`,
    }
  }

  if (/^\d+$/.test(trimmed)) {
    const index = Number(trimmed)
    if (index >= 1 && index <= boards.length) {
      return { ok: true, value: boards[index - 1]! }
    }
    return {
      ok: false,
      error: `Invalid selection "${trimmed}". Enter 1-${String(boards.length)}, a board ID, key, or name.`,
    }
  }

  const byId = boards.find((board) => board.id === trimmed)
  if (byId) {
    return { ok: true, value: byId }
  }

  const lower = trimmed.toLowerCase()
  const byKey = boards.filter((board) => board.key.toLowerCase() === lower)
  if (byKey.length === 1) {
    return { ok: true, value: byKey[0]! }
  }

  const byName = boards.filter((board) => board.name.toLowerCase() === lower)
  if (byName.length === 1) {
    return { ok: true, value: byName[0]! }
  }
  if (byName.length > 1 || byKey.length > 1) {
    return {
      ok: false,
      error: `Board "${trimmed}" is ambiguous. Enter 1-${String(boards.length)} or a board ID.`,
    }
  }

  return {
    ok: false,
    error: `Unknown board "${trimmed}". Enter 1-${String(boards.length)}, a board ID, key, or name.`,
  }
}

function parseSaveYesNo(raw: string): { ok: true; value: boolean } | { ok: false; error: string } {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === '' || trimmed === 'n' || trimmed === 'no') {
    return { ok: true, value: false }
  }
  if (trimmed === 'y' || trimmed === 'yes') {
    return { ok: true, value: true }
  }
  return { ok: false, error: `Invalid answer "${raw.trim()}". Enter y or n.` }
}

async function promptForProject(
  projects: readonly ProjectSummary[],
  prompt: PromptSession,
  output: Writable,
): Promise<ProjectSummary> {
  output.write('Select a Supersonic project:\n')
  projects.forEach((project, idx) => {
    output.write(`  ${String(idx + 1)}. ${project.name} (${project.id})\n`)
  })
  for (;;) {
    const answer = await prompt.ask(`Project [1-${String(projects.length)}]: `)
    const parsed = parseProjectChoice(answer, projects)
    if (parsed.ok) {
      return parsed.value
    }
    output.write(`${parsed.error}\n`)
  }
}

async function promptForBoard(
  boards: readonly BoardListItem[],
  prompt: PromptSession,
  output: Writable,
): Promise<BoardListItem> {
  output.write('Select a board:\n')
  boards.forEach((board, idx) => {
    output.write(`  ${String(idx + 1)}. ${board.name} [${board.key}] (${board.id})\n`)
  })
  for (;;) {
    const answer = await prompt.ask(`Board [1-${String(boards.length)}]: `)
    const parsed = parseBoardChoice(answer, boards)
    if (parsed.ok) {
      return parsed.value
    }
    output.write(`${parsed.error}\n`)
  }
}

async function promptSaveProjectConfig(
  targetPath: string,
  payload: SupersonicProjectConfig,
  prompt: PromptSession,
  output: Writable,
): Promise<void> {
  for (;;) {
    const answer = await prompt.ask(`Save selection to ${targetPath}? [y/N]: `)
    const parsed = parseSaveYesNo(answer)
    if (!parsed.ok) {
      output.write(`${parsed.error}\n`)
      continue
    }
    if (parsed.value) {
      writeFileSync(targetPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      output.write(`Saved ${targetPath}\n`)
    }
    return
  }
}

export async function resolveProjectOnly(
  options: ResolveProjectOnlyOptions,
): Promise<ResolvedProjectOnly> {
  const configPath = findProjectConfigPath(options.cwd)
  const fileConfig = configPath
    ? parseSupersonicProjectConfig(readFileSync(configPath, 'utf8'))
    : undefined

  let requestedProjectId: string | undefined
  let projectOrigin: string | undefined
  let projectSource: ResolvedProjectOnly['projectSource'] = 'inferred'

  if (options.projectIdArg) {
    requestedProjectId = options.projectIdArg
    projectOrigin = '--project'
    projectSource = 'override'
  } else if (fileConfig) {
    requestedProjectId = fileConfig.project_id
    projectOrigin = configPath ?? PROJECT_CONFIG_FILENAME
    projectSource = 'file'
  }

  const canPrompt =
    options.interactive && !options.jsonMode && Boolean(options.input && options.output)
  let promptSession: PromptSession | undefined
  const getPromptSession = (): PromptSession => {
    if (!promptSession) {
      promptSession = createSelectionPromptSession({
        input: options.input!,
        output: options.output!,
        ...(options.signal ? { signal: options.signal } : {}),
      })
    }
    return promptSession
  }

  try {
    const allProjects = await options.client.listProjects(options.signal)
    const activeProjects = allProjects.filter((project) => !project.archived)
    const archivedProjects = allProjects.filter((project) => project.archived === true)

    let projectId: string

    if (requestedProjectId) {
      const matchedActive = activeProjects.find((project) => project.id === requestedProjectId)
      if (matchedActive) {
        projectId = matchedActive.id
      } else {
        const matchedArchived = archivedProjects.find(
          (project) => project.id === requestedProjectId,
        )
        const originLabel = projectOrigin ?? 'selection'
        const availableSection = formatAvailableProjectsSection(activeProjects)
        if (matchedArchived) {
          throw new Error(
            `Project "${requestedProjectId}" (from ${originLabel}) is archived.${availableSection}\nPass --project <id> or update ${PROJECT_CONFIG_FILENAME}.`,
          )
        }
        throw new Error(
          `Project "${requestedProjectId}" (from ${originLabel}) was not found or is not accessible with the current credential.${availableSection}\nPass --project <id> or update ${PROJECT_CONFIG_FILENAME}.`,
        )
      }
    } else if (activeProjects.length === 0) {
      throw new Error('No active Supersonic projects found for the current credential.')
    } else if (activeProjects.length === 1) {
      projectId = activeProjects[0]!.id
      projectSource = 'inferred'
    } else if (canPrompt) {
      const chosen = await promptForProject(activeProjects, getPromptSession(), options.output!)
      projectId = chosen.id
      projectSource = 'picker'
    } else {
      throw new Error(
        `Multiple active Supersonic projects are accessible; specify one explicitly:\n${formatProjectList(activeProjects)}\nPass --project <id> or save ${PROJECT_CONFIG_FILENAME} with {"project_id": "<uuid>", "board_id": "<uuid>"}.`,
      )
    }

    return {
      projectId,
      projectSource,
      ...(fileConfig?.worktree_bootstrap
        ? { worktreeBootstrap: fileConfig.worktree_bootstrap }
        : {}),
    }
  } finally {
    promptSession?.close()
  }
}

export async function resolveProjectAndBoard(
  options: ResolveProjectAndBoardOptions,
): Promise<ResolvedProjectAndBoard> {
  const configPath = findProjectConfigPath(options.cwd)
  const fileConfig = configPath
    ? parseSupersonicProjectConfig(readFileSync(configPath, 'utf8'))
    : undefined

  let requestedProjectId: string | undefined
  let projectOrigin: string | undefined
  let projectSource: ResolvedProjectAndBoard['projectSource'] = 'inferred'

  let requestedBoardId: string | undefined
  let boardOrigin: string | undefined

  if (options.projectIdArg) {
    requestedProjectId = options.projectIdArg
    projectOrigin = '--project'
    projectSource = 'override'
  } else if (fileConfig) {
    requestedProjectId = fileConfig.project_id
    projectOrigin = configPath ?? PROJECT_CONFIG_FILENAME
    projectSource = 'file'
  }

  if (options.boardIdArg) {
    requestedBoardId = options.boardIdArg
    boardOrigin = '--board'
  } else if (
    fileConfig?.board_id &&
    (!options.projectIdArg || options.projectIdArg === fileConfig.project_id)
  ) {
    requestedBoardId = fileConfig.board_id
    boardOrigin = configPath ?? PROJECT_CONFIG_FILENAME
  }

  if (!requestedProjectId && options.pickProjectBoard) {
    const picked = SupersonicProjectConfigSchema.parse(
      await options.pickProjectBoard(options.client),
    )
    requestedProjectId = picked.project_id
    projectOrigin = 'picker'
    projectSource = 'picker'
    if (!requestedBoardId && picked.board_id) {
      requestedBoardId = picked.board_id
      boardOrigin = 'picker'
    }
  }

  const canPrompt =
    options.interactive && !options.jsonMode && Boolean(options.input && options.output)
  let promptSession: PromptSession | undefined
  const getPromptSession = (): PromptSession => {
    if (!promptSession) {
      promptSession = createSelectionPromptSession({
        input: options.input!,
        output: options.output!,
        ...(options.signal ? { signal: options.signal } : {}),
      })
    }
    return promptSession
  }

  let prompted = false

  try {
    const allProjects = await options.client.listProjects(options.signal)
    const activeProjects = allProjects.filter((project) => !project.archived)
    const archivedProjects = allProjects.filter((project) => project.archived === true)

    let projectId: string

    if (requestedProjectId) {
      const matchedActive = activeProjects.find((project) => project.id === requestedProjectId)
      if (matchedActive) {
        projectId = matchedActive.id
      } else {
        const matchedArchived = archivedProjects.find(
          (project) => project.id === requestedProjectId,
        )
        const originLabel = projectOrigin ?? 'selection'
        const availableSection = formatAvailableProjectsSection(activeProjects)
        if (matchedArchived) {
          throw new Error(
            `Project "${requestedProjectId}" (from ${originLabel}) is archived.${availableSection}\nPass --project <id> or update ${PROJECT_CONFIG_FILENAME}.`,
          )
        }
        throw new Error(
          `Project "${requestedProjectId}" (from ${originLabel}) was not found or is not accessible with the current credential.${availableSection}\nPass --project <id> or update ${PROJECT_CONFIG_FILENAME}.`,
        )
      }
    } else if (activeProjects.length === 0) {
      throw new Error('No active Supersonic projects found for the current credential.')
    } else if (activeProjects.length === 1) {
      projectId = activeProjects[0]!.id
      projectSource = 'inferred'
    } else if (canPrompt) {
      const chosen = await promptForProject(activeProjects, getPromptSession(), options.output!)
      projectId = chosen.id
      projectSource = 'picker'
      prompted = true
    } else {
      throw new Error(
        `Multiple active Supersonic projects are accessible; specify one explicitly:\n${formatProjectList(activeProjects)}\nPass --project <id> or save ${PROJECT_CONFIG_FILENAME} with {"project_id": "<uuid>", "board_id": "<uuid>"}.`,
      )
    }

    const { boards: activeBoards, archivedBoards } = await options.client.listBoardOptions(
      projectId,
      options.signal,
    )

    let boardId: string

    if (requestedBoardId) {
      const matchedActive = activeBoards.find((board) => board.id === requestedBoardId)
      if (matchedActive) {
        boardId = matchedActive.id
      } else {
        const matchedArchived = archivedBoards.find((board) => board.id === requestedBoardId)
        const originLabel = boardOrigin ?? 'selection'
        const availableSection = formatAvailableBoardsSection(activeBoards)
        if (matchedArchived) {
          throw new Error(
            `Board "${requestedBoardId}" (from ${originLabel}) in project ${projectId} is archived.${availableSection}\nPass --board <id> or update ${PROJECT_CONFIG_FILENAME}.`,
          )
        }
        throw new Error(
          `Board "${requestedBoardId}" (from ${originLabel}) was not found in project ${projectId}.${availableSection}\nPass --board <id> or update ${PROJECT_CONFIG_FILENAME}.`,
        )
      }
    } else if (activeBoards.length === 0) {
      throw new Error(`No active boards found in project ${projectId}.`)
    } else if (activeBoards.length === 1) {
      boardId = activeBoards[0]!.id
    } else if (canPrompt) {
      const chosen = await promptForBoard(activeBoards, getPromptSession(), options.output!)
      boardId = chosen.id
      prompted = true
    } else {
      throw new Error(
        `Multiple active boards exist in project ${projectId}; specify one explicitly:\n${formatBoardList(activeBoards)}\nPass --board <id> or save ${PROJECT_CONFIG_FILENAME} with {"project_id": "<uuid>", "board_id": "<uuid>"}.`,
      )
    }

    if (prompted && canPrompt) {
      const candidate = SupersonicProjectConfigSchema.safeParse({
        ...fileConfig,
        project_id: projectId,
        board_id: boardId,
      })
      if (candidate.success) {
        const targetPath = configPath ?? join(options.cwd, PROJECT_CONFIG_FILENAME)
        await promptSaveProjectConfig(
          targetPath,
          candidate.data,
          getPromptSession(),
          options.output!,
        )
      }
    }

    return {
      projectId,
      boardId,
      projectSource,
      ...(fileConfig?.worktree_bootstrap
        ? { worktreeBootstrap: fileConfig.worktree_bootstrap }
        : {}),
    }
  } finally {
    promptSession?.close()
  }
}
