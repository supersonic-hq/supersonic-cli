import { basename, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import {
  DEFAULT_PROJECT_WORKFLOW,
  DEFAULT_SERVER_URL,
  PROJECT_CONFIG_FILENAME,
  SupersonicProjectConfigSchema,
  loadWorkspaceConfig,
  saveProjectConfig,
  type BoardListItem,
  type ProjectSummary,
  type SupersonicProjectConfig,
  type SupersonicRestClient,
  type TuiPalette,
  type TuiThemePreference,
  type WebOpenerCommandRunner,
} from '@supersonic/core'
import {
  findRepoMatchedProjectIndex,
  formatDisplayPath,
  handleCreateProjectForbidden,
  isForbiddenCreateProjectError,
  shortUuid,
} from './onboarding'
import {
  clampLine,
  promptConfirm,
  promptSelect,
  promptText,
  readPromptWidth,
  resolvePromptPaletteSync,
  type SelectOption,
} from './prompt-ui'

export type ProjectResolutionClient = Pick<
  SupersonicRestClient,
  'listProjects' | 'listBoardOptions'
> & {
  createProject?: SupersonicRestClient['createProject']
}

export interface ResolveProjectOnlyOptions {
  client: Pick<SupersonicRestClient, 'listProjects'> & {
    createProject?: SupersonicRestClient['createProject']
  }
  cwd: string
  projectIdArg?: string
  interactive: boolean
  jsonMode: boolean
  input?: Readable
  output?: Writable
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  homeDir?: string
  theme?: TuiThemePreference
  palette?: TuiPalette
  width?: number
  serverUrl?: string
  onboardingStep?: string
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
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  homeDir?: string
  theme?: TuiThemePreference
  palette?: TuiPalette
  width?: number
  serverUrl?: string
  onboardingStep?: string
  autoSaveConfig?: boolean
  openBrowser?: (url: string) => void | Promise<void>
  runOpenerCommand?: WebOpenerCommandRunner
  onReauthenticateWithOAuth?: () => Promise<ProjectResolutionClient | null>
  signal?: AbortSignal
  pickProjectBoard?: (client: ProjectResolutionClient) => Promise<SupersonicProjectConfig>
  getRememberedBoardId?: (projectId: string) => string | undefined
  enabledRunnerBoardIds?: readonly string[]
  autoSelectBoardWhenLinked?: boolean
}

export interface ResolvedProjectAndBoard {
  projectId: string
  boardId: string
  projectSource: 'override' | 'file' | 'inferred' | 'picker'
  projectName?: string
  boardName?: string
  boardKey?: string
  activeBoards?: BoardListItem[]
  archivedBoards?: BoardListItem[]
  savedConfigPath?: string
  linkedInSession?: boolean
  worktreeBootstrap?: string
}

const CREATE_NEW_PROJECT_SENTINEL = '__supersonic_create_new_project__'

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

export function matchBoardByIdOrKey(
  boards: readonly BoardListItem[],
  selector: string,
): BoardListItem | undefined {
  const trimmed = selector.trim()
  if (!trimmed) {
    return undefined
  }
  const byId = boards.find((board) => board.id === trimmed)
  if (byId) {
    return byId
  }
  const upper = trimmed.toUpperCase()
  return boards.find((board) => board.key.toUpperCase() === upper)
}

export function resolveBoardSelectors(params: {
  selectors: readonly string[]
  activeBoards: readonly BoardListItem[]
  archivedBoards: readonly BoardListItem[]
  projectId: string
  originLabel?: string
}): BoardListItem[] {
  const originLabel = params.originLabel ?? '--board'
  const resolved: BoardListItem[] = []
  const seenIds = new Set<string>()

  for (const rawSelector of params.selectors) {
    const selector = rawSelector.trim()
    if (!selector) {
      throw new Error(`Invalid ${originLabel} value: expected a board UUID or key.`)
    }
    const matchedActive = matchBoardByIdOrKey(params.activeBoards, selector)
    if (matchedActive) {
      if (!seenIds.has(matchedActive.id)) {
        seenIds.add(matchedActive.id)
        resolved.push(matchedActive)
      }
      continue
    }
    const matchedArchived = matchBoardByIdOrKey(params.archivedBoards, selector)
    const availableSection = formatAvailableBoardsSection(params.activeBoards)
    if (matchedArchived) {
      throw new Error(
        `Board "${selector}" (from ${originLabel}) in project ${params.projectId} is archived.${availableSection}\nPass --board <id-or-key> or update ${PROJECT_CONFIG_FILENAME}.`,
      )
    }
    throw new Error(
      `Board "${selector}" (from ${originLabel}) was not found in project ${params.projectId}.${availableSection}\nPass --board <id-or-key> or update ${PROJECT_CONFIG_FILENAME}.`,
    )
  }

  return resolved
}

function resolvePromptStyle(options: {
  palette?: TuiPalette
  width?: number
  env?: NodeJS.ProcessEnv
  theme?: TuiThemePreference
  output?: Writable
}): { palette: TuiPalette; width: number } {
  const palette =
    options.palette ??
    resolvePromptPaletteSync({
      ...(options.env ? { env: options.env } : {}),
      ...(options.theme ? { theme: options.theme } : {}),
      ...(options.output ? { output: options.output } : {}),
    })
  const width = options.width ?? readPromptWidth(options.output)
  return { palette, width }
}

async function runInlineCreateProjectFlow(params: {
  client: { createProject?: SupersonicRestClient['createProject'] }
  repoRoot: string
  hasExistingProjects: boolean
  serverUrl: string
  onboardingStep?: string
  palette: TuiPalette
  width: number
  input: Readable
  output: Writable
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  openBrowser?: (url: string) => void | Promise<void>
  runOpenerCommand?: WebOpenerCommandRunner
  onReauthenticateWithOAuth?: () => Promise<ProjectResolutionClient | null>
  signal?: AbortSignal
}): Promise<{ project: ProjectSummary; client?: ProjectResolutionClient } | null> {
  const defaultName = basename(params.repoRoot) || 'my-project'
  let activeClient = params.client
  let replacedClient: ProjectResolutionClient | undefined

  for (;;) {
    const projectName = await promptText({
      header: {
        title: 'Create project',
        subtitle: 'Creates a project with a default workflow board',
        ...(params.onboardingStep ? { step: params.onboardingStep } : {}),
      },
      label: 'Project name',
      defaultValue: defaultName,
      placeholder: defaultName,
      validate: (val) => (val.trim().length === 0 ? 'Project name must not be empty.' : undefined),
      palette: params.palette,
      width: params.width,
      input: params.input,
      output: params.output,
      ...(params.signal ? { signal: params.signal } : {}),
    })

    if (!activeClient.createProject) {
      throw new Error('Project creation is not supported by this client.')
    }

    try {
      const created = await activeClient.createProject(
        projectName,
        DEFAULT_PROJECT_WORKFLOW,
        params.signal,
      )
      params.output.write(
        `${clampLine(`${params.palette.teal('✓')} ${params.palette.boldPaper(`Created project ${created.name}`)} ${params.palette.slate(`(${shortUuid(created.id)})`)}`, params.width)}\n`,
      )
      return {
        project: { id: created.id, name: created.name },
        ...(replacedClient ? { client: replacedClient } : {}),
      }
    } catch (err) {
      if (!isForbiddenCreateProjectError(err)) {
        throw err
      }
      const action = await handleCreateProjectForbidden({
        serverUrl: params.serverUrl,
        hasExistingProjects: params.hasExistingProjects,
        canReauthOAuth: Boolean(params.onReauthenticateWithOAuth),
        palette: params.palette,
        width: params.width,
        input: params.input,
        output: params.output,
        env: params.env,
        platform: params.platform,
        ...(params.openBrowser ? { openBrowser: params.openBrowser } : {}),
        ...(params.runOpenerCommand ? { runOpenerCommand: params.runOpenerCommand } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
      })
      if (action === 'oauth' && params.onReauthenticateWithOAuth) {
        const nextClient = await params.onReauthenticateWithOAuth()
        if (nextClient) {
          activeClient = nextClient
          replacedClient = nextClient
          continue
        }
      }
      if (action === 'back') {
        return null
      }
      throw new Error(
        `Your API key is scoped to selected projects and cannot create new projects. Create one at ${params.serverUrl}/projects or sign in with OAuth.`,
        { cause: err },
      )
    }
  }
}

async function promptForProject(params: {
  projects: readonly ProjectSummary[]
  repoRoot: string
  homeDir?: string
  onboardingStep?: string
  canCreate: boolean
  palette: TuiPalette
  width: number
  input: Readable
  output: Writable
  signal?: AbortSignal
}): Promise<{ kind: 'selected'; project: ProjectSummary } | { kind: 'create' }> {
  const matchedIndex = findRepoMatchedProjectIndex(params.projects, params.repoRoot)
  const displayPath = formatDisplayPath(params.repoRoot, params.homeDir)

  const items: SelectOption<string>[] = params.projects.map((project, idx) => ({
    value: project.id,
    label: project.name,
    ...(idx === matchedIndex ? { badge: 'matched repo name', badgeTone: 'teal' as const } : {}),
    meta: shortUuid(project.id),
    aliases: [project.id],
  }))

  if (params.canCreate) {
    items.push({
      value: CREATE_NEW_PROJECT_SENTINEL,
      label: 'Create a new project…',
      ...(params.projects.length === 0
        ? { description: 'No active projects yet — create your first workspace' }
        : {}),
      aliases: ['create', 'new', '+'],
      isAction: true,
    })
  }

  const chosenValue = await promptSelect<string>({
    header: {
      title: 'Link workspace',
      subtitle:
        params.projects.length === 0
          ? 'No active projects found — create one to get started'
          : 'Select a Supersonic project for this repository',
      ...(params.onboardingStep ? { step: params.onboardingStep } : {}),
    },
    contextLine: `Repository: ${displayPath}`,
    items,
    initialIndex: matchedIndex >= 0 ? matchedIndex : 0,
    palette: params.palette,
    width: params.width,
    input: params.input,
    output: params.output,
    ...(params.signal ? { signal: params.signal } : {}),
  })

  if (chosenValue === CREATE_NEW_PROJECT_SENTINEL) {
    return { kind: 'create' }
  }

  const matched = params.projects.find((project) => project.id === chosenValue)
  if (!matched) {
    throw new Error(`Selected project "${chosenValue}" not found.`)
  }
  return { kind: 'selected', project: matched }
}

async function promptForBoard(params: {
  boards: readonly BoardListItem[]
  projectName: string
  onboardingStep?: string
  palette: TuiPalette
  width: number
  input: Readable
  output: Writable
  signal?: AbortSignal
}): Promise<BoardListItem> {
  const items: SelectOption<string>[] = params.boards.map((board) => ({
    value: board.id,
    label: board.name,
    badge: `[${board.key}]`,
    badgeTone: 'teal',
    meta: shortUuid(board.id),
    aliases: [board.id, board.key],
  }))

  const chosenId = await promptSelect<string>({
    header: {
      title: 'Select board',
      subtitle: `Project: ${params.projectName}`,
      ...(params.onboardingStep ? { step: params.onboardingStep } : {}),
    },
    items,
    initialIndex: 0,
    palette: params.palette,
    width: params.width,
    input: params.input,
    output: params.output,
    ...(params.signal ? { signal: params.signal } : {}),
  })

  const matched = params.boards.find((board) => board.id === chosenId)
  if (!matched) {
    throw new Error(`Selected board "${chosenId}" not found.`)
  }
  return matched
}

export async function resolveProjectOnly(
  options: ResolveProjectOnlyOptions,
): Promise<ResolvedProjectOnly> {
  const loaded = loadWorkspaceConfig(options.cwd)
  const configPath = loaded.configPath
  const fileConfig = loaded.shared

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
  const { palette, width } = resolvePromptStyle(options)

  const allProjects = await options.client.listProjects(options.signal)
  const activeProjects = allProjects.filter((project) => !project.archived)
  const archivedProjects = allProjects.filter((project) => project.archived === true)

  let projectId: string

  if (requestedProjectId) {
    const matchedActive = activeProjects.find((project) => project.id === requestedProjectId)
    if (matchedActive) {
      projectId = matchedActive.id
    } else {
      const matchedArchived = archivedProjects.find((project) => project.id === requestedProjectId)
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
    if (canPrompt && options.client.createProject) {
      const created = await runInlineCreateProjectFlow({
        client: options.client,
        repoRoot: loaded.rootDir,
        hasExistingProjects: false,
        serverUrl: options.serverUrl ?? DEFAULT_SERVER_URL,
        ...(options.onboardingStep ? { onboardingStep: options.onboardingStep } : {}),
        palette,
        width,
        input: options.input!,
        output: options.output!,
        env: options.env ?? process.env,
        platform: options.platform ?? process.platform,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      if (!created) {
        throw new Error('No active Supersonic projects found for the current credential.')
      }
      projectId = created.project.id
      projectSource = 'picker'
    } else {
      throw new Error('No active Supersonic projects found for the current credential.')
    }
  } else if (activeProjects.length === 1) {
    projectId = activeProjects[0]!.id
    projectSource = 'inferred'
  } else if (canPrompt) {
    for (;;) {
      const choice = await promptForProject({
        projects: activeProjects,
        repoRoot: loaded.rootDir,
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
        ...(options.onboardingStep ? { onboardingStep: options.onboardingStep } : {}),
        canCreate: Boolean(options.client.createProject),
        palette,
        width,
        input: options.input!,
        output: options.output!,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      if (choice.kind === 'selected') {
        projectId = choice.project.id
        projectSource = 'picker'
        break
      }
      const created = await runInlineCreateProjectFlow({
        client: options.client,
        repoRoot: loaded.rootDir,
        hasExistingProjects: true,
        serverUrl: options.serverUrl ?? DEFAULT_SERVER_URL,
        ...(options.onboardingStep ? { onboardingStep: options.onboardingStep } : {}),
        palette,
        width,
        input: options.input!,
        output: options.output!,
        env: options.env ?? process.env,
        platform: options.platform ?? process.platform,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      if (created) {
        projectId = created.project.id
        projectSource = 'picker'
        break
      }
    }
  } else {
    throw new Error(
      `Multiple active Supersonic projects are accessible; specify one explicitly:\n${formatProjectList(activeProjects)}\nPass --project <id> or save ${PROJECT_CONFIG_FILENAME} with {"project_id": "<uuid>", "board_id": "<uuid>"}.`,
    )
  }

  return {
    projectId,
    projectSource,
    ...(loaded.config.worktree_bootstrap
      ? { worktreeBootstrap: loaded.config.worktree_bootstrap }
      : {}),
  }
}

export async function resolveProjectAndBoard(
  options: ResolveProjectAndBoardOptions,
): Promise<ResolvedProjectAndBoard> {
  const loaded = loadWorkspaceConfig(options.cwd)
  const configPath = loaded.configPath
  const fileConfig = loaded.shared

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
    loaded.config.board_id &&
    (!options.projectIdArg || options.projectIdArg === fileConfig?.project_id)
  ) {
    requestedBoardId = loaded.config.board_id
    boardOrigin = loaded.localConfigPath ?? configPath ?? PROJECT_CONFIG_FILENAME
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
  const { palette, width } = resolvePromptStyle(options)
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const serverUrl = options.serverUrl ?? DEFAULT_SERVER_URL

  let activeClient: ProjectResolutionClient = options.client
  let prompted = false

  const allProjects = await activeClient.listProjects(options.signal)
  const activeProjects = allProjects.filter((project) => !project.archived)
  const archivedProjects = allProjects.filter((project) => project.archived === true)

  let projectId: string
  let projectName: string | undefined

  if (requestedProjectId) {
    const matchedActive = activeProjects.find((project) => project.id === requestedProjectId)
    if (matchedActive) {
      projectId = matchedActive.id
      projectName = matchedActive.name
    } else {
      const matchedArchived = archivedProjects.find((project) => project.id === requestedProjectId)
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
    if (canPrompt && activeClient.createProject) {
      const choice = await promptForProject({
        projects: [],
        repoRoot: loaded.rootDir,
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
        ...(options.onboardingStep ? { onboardingStep: options.onboardingStep } : {}),
        canCreate: true,
        palette,
        width,
        input: options.input!,
        output: options.output!,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      if (choice.kind !== 'create') {
        throw new Error('No active Supersonic projects found for the current credential.')
      }
      const created = await runInlineCreateProjectFlow({
        client: activeClient,
        repoRoot: loaded.rootDir,
        hasExistingProjects: false,
        serverUrl,
        ...(options.onboardingStep ? { onboardingStep: options.onboardingStep } : {}),
        palette,
        width,
        input: options.input!,
        output: options.output!,
        env,
        platform,
        ...(options.openBrowser ? { openBrowser: options.openBrowser } : {}),
        ...(options.runOpenerCommand ? { runOpenerCommand: options.runOpenerCommand } : {}),
        ...(options.onReauthenticateWithOAuth
          ? { onReauthenticateWithOAuth: options.onReauthenticateWithOAuth }
          : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      })
      if (!created) {
        throw new Error('No active Supersonic projects found for the current credential.')
      }
      if (created.client) {
        activeClient = created.client
      }
      projectId = created.project.id
      projectName = created.project.name
      projectSource = 'picker'
      prompted = true
    } else {
      throw new Error('No active Supersonic projects found for the current credential.')
    }
  } else if (activeProjects.length === 1) {
    projectId = activeProjects[0]!.id
    projectName = activeProjects[0]!.name
    projectSource = 'inferred'
  } else if (canPrompt) {
    for (;;) {
      const choice = await promptForProject({
        projects: activeProjects,
        repoRoot: loaded.rootDir,
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
        ...(options.onboardingStep ? { onboardingStep: options.onboardingStep } : {}),
        canCreate: Boolean(activeClient.createProject),
        palette,
        width,
        input: options.input!,
        output: options.output!,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      if (choice.kind === 'selected') {
        projectId = choice.project.id
        projectName = choice.project.name
        projectSource = 'picker'
        prompted = true
        break
      }
      const created = await runInlineCreateProjectFlow({
        client: activeClient,
        repoRoot: loaded.rootDir,
        hasExistingProjects: true,
        serverUrl,
        ...(options.onboardingStep ? { onboardingStep: options.onboardingStep } : {}),
        palette,
        width,
        input: options.input!,
        output: options.output!,
        env,
        platform,
        ...(options.openBrowser ? { openBrowser: options.openBrowser } : {}),
        ...(options.runOpenerCommand ? { runOpenerCommand: options.runOpenerCommand } : {}),
        ...(options.onReauthenticateWithOAuth
          ? { onReauthenticateWithOAuth: options.onReauthenticateWithOAuth }
          : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      })
      if (created) {
        if (created.client) {
          activeClient = created.client
        }
        projectId = created.project.id
        projectName = created.project.name
        projectSource = 'picker'
        prompted = true
        break
      }
    }
  } else {
    throw new Error(
      `Multiple active Supersonic projects are accessible; specify one explicitly:\n${formatProjectList(activeProjects)}\nPass --project <id> or save ${PROJECT_CONFIG_FILENAME} with {"project_id": "<uuid>", "board_id": "<uuid>"}.`,
    )
  }

  const { boards: activeBoards, archivedBoards } = await activeClient.listBoardOptions(
    projectId,
    options.signal,
  )

  let boardId: string
  let boardName: string | undefined
  let boardKey: string | undefined

  const rememberedBoardId =
    !options.boardIdArg && options.getRememberedBoardId
      ? options.getRememberedBoardId(projectId)
      : undefined
  const matchedRememberedBoard = rememberedBoardId
    ? matchBoardByIdOrKey(activeBoards, rememberedBoardId)
    : undefined

  if (options.boardIdArg) {
    const matchedActive = matchBoardByIdOrKey(activeBoards, options.boardIdArg)
    if (matchedActive) {
      boardId = matchedActive.id
      boardName = matchedActive.name
      boardKey = matchedActive.key
    } else {
      const matchedArchived = matchBoardByIdOrKey(archivedBoards, options.boardIdArg)
      const originLabel = boardOrigin ?? '--board'
      const availableSection = formatAvailableBoardsSection(activeBoards)
      if (matchedArchived) {
        throw new Error(
          `Board "${options.boardIdArg}" (from ${originLabel}) in project ${projectId} is archived.${availableSection}\nPass --board <id> or update ${PROJECT_CONFIG_FILENAME}.`,
        )
      }
      throw new Error(
        `Board "${options.boardIdArg}" (from ${originLabel}) was not found in project ${projectId}.${availableSection}\nPass --board <id> or update ${PROJECT_CONFIG_FILENAME}.`,
      )
    }
  } else if (matchedRememberedBoard) {
    boardId = matchedRememberedBoard.id
    boardName = matchedRememberedBoard.name
    boardKey = matchedRememberedBoard.key
  } else if (requestedBoardId) {
    const matchedActive = matchBoardByIdOrKey(activeBoards, requestedBoardId)
    if (matchedActive) {
      boardId = matchedActive.id
      boardName = matchedActive.name
      boardKey = matchedActive.key
    } else {
      const matchedArchived = matchBoardByIdOrKey(archivedBoards, requestedBoardId)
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
    boardName = activeBoards[0]!.name
    boardKey = activeBoards[0]!.key
  } else if (
    options.autoSelectBoardWhenLinked &&
    (Boolean(fileConfig) || Boolean(options.projectIdArg)) &&
    !prompted
  ) {
    const enabledRunnerMatch = (options.enabledRunnerBoardIds ?? [])
      .map((id) => activeBoards.find((b) => b.id === id))
      .find((b): b is BoardListItem => Boolean(b))
    const selected = enabledRunnerMatch ?? activeBoards[0]!
    boardId = selected.id
    boardName = selected.name
    boardKey = selected.key
  } else if (canPrompt) {
    const chosen = await promptForBoard({
      boards: activeBoards,
      projectName: projectName ?? shortUuid(projectId),
      ...(options.onboardingStep ? { onboardingStep: options.onboardingStep } : {}),
      palette,
      width,
      input: options.input!,
      output: options.output!,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    boardId = chosen.id
    boardName = chosen.name
    boardKey = chosen.key
    prompted = true
  } else {
    throw new Error(
      `Multiple active boards exist in project ${projectId}; specify one explicitly:\n${formatBoardList(activeBoards)}\nPass --board <id> or save ${PROJECT_CONFIG_FILENAME} with {"project_id": "<uuid>", "board_id": "<uuid>"}.`,
    )
  }

  let savedConfigPath: string | undefined
  let linkedInSession = false

  const shouldPersistUnlinked =
    canPrompt &&
    !fileConfig &&
    !options.projectIdArg &&
    (options.autoSaveConfig === true || prompted)

  if (shouldPersistUnlinked) {
    const baseConfig: Partial<SupersonicProjectConfig> = fileConfig ?? {}
    const candidate = SupersonicProjectConfigSchema.safeParse({
      ...baseConfig,
      project_id: projectId,
      board_id: boardId,
    })
    if (candidate.success) {
      const targetPath = configPath ?? join(loaded.rootDir, PROJECT_CONFIG_FILENAME)
      if (options.autoSaveConfig) {
        savedConfigPath = saveProjectConfig(loaded.rootDir, candidate.data)
        linkedInSession = true
      } else {
        const shouldSave = await promptConfirm({
          message: `Save selection to ${targetPath}?`,
          defaultValue: true,
          palette,
          width,
          input: options.input!,
          output: options.output!,
          ...(options.signal ? { signal: options.signal } : {}),
        })
        if (shouldSave) {
          savedConfigPath = saveProjectConfig(loaded.rootDir, candidate.data)
          linkedInSession = true
          options.output!.write(`${palette.teal('✓')} Saved ${savedConfigPath}\n`)
        }
      }
    }
  }

  return {
    projectId,
    boardId,
    projectSource,
    ...(projectName ? { projectName } : {}),
    ...(boardName ? { boardName } : {}),
    ...(boardKey ? { boardKey } : {}),
    activeBoards,
    archivedBoards,
    ...(savedConfigPath ? { savedConfigPath } : {}),
    ...(linkedInSession ? { linkedInSession } : {}),
    ...(loaded.config.worktree_bootstrap
      ? { worktreeBootstrap: loaded.config.worktree_bootstrap }
      : {}),
  }
}
