import { spawn } from 'node:child_process'
import { join } from 'node:path'
import {
  AutonomousQueueRunner,
  LOCAL_CONFIG_FILENAME,
  NO_ENABLED_BOARDS_NOTICE,
  SUPERSONIC_VERSION,
  SupersonicRestClient,
  WorktreeUnavailableError,
  createHeadlessSpawner,
  createInitialCockpitState,
  detectColorDepth,
  detectInstallChannel,
  detectTerminalEnvironment,
  emitOsc7501,
  formatRunnerUpdateNotice,
  formatTerminalLinkLine,
  getHumanGatedTasks,
  getLastAccessedBoardId,
  isGitRepository,
  loadCredentialSafe,
  loadWorkspaceConfig,
  mcpEndpointForServer,
  openWebUrl,
  parseTuiThemePreference,
  renderCockpit,
  resolveEnabledRunnerBoards,
  resolveServerUrl,
  resolveTuiTheme,
  saveLastAccessedBoardId,
  type BoardListItem,
  type BoardListener,
  type CalendarEvent,
  type CockpitWorkspaceView,
  type DocumentSnapshot,
  type InstallChannel,
  type PageRecord,
  type PassiveUpdateNotice,
  type ResolvedWorkspaceConfig,
  type StoredCredential,
  type TuiThemePreference,
  type WatchedBoardRunnerConfig,
} from '@supersonic/core'
import { runAgentSetupCommand } from './agent-setup'
import {
  defaultOpenBrowser,
  formatCliJsonErrorPayload,
  hasFlag,
  parseFlagValue,
  parseRepeatableFlagValues,
  type CliResult,
  type CliRuntimeContext,
  type TuiReloadSpawnSpec,
} from './cli-shared'
import {
  buildTuiBoardSnapshotJson,
  buildTuiCalendarSnapshotJson,
  buildTuiDocsSnapshotJson,
} from './cli-tui-snapshots'
import { runInteractiveSignInStep, runReadyHandoffStep } from './onboarding'
import {
  resolveBoardSelectors,
  resolveProjectAndBoard,
  resolveProjectOnly,
  type ProjectResolutionClient,
} from './project-resolution'
import { resolvePromptThemeContext, type PromptThemeContext } from './prompt-ui'
import { isInteractiveTty } from './runner-wizard'
import {
  readViewportSize,
  runInteractiveTuiSession,
  type TtyReadable,
  type TtyWritable,
} from './tui-session'

export const TUI_HELP_TEXT = `Usage:
  supersonic [options]
  supersonic tui [options]

Description:
  Open the unified Supersonic TUI app with live board stages, Workers tab,
  in-place role setup wizard (press R or C), detached headless workers
  (.supersonic/runs/*.log), and on-demand native interactive takeover (a).
  The autonomous queue runner starts OFF by default unless --run is passed.

Options:
  --view VIEW          Initial workspace view: board (default), docs, calendar, or workers
  --doc ID             Open or fetch a specific document ID (implies --view docs)
  --theme THEME        Color theme: auto (default), dark, or light (or SUPERSONIC_THEME)
  --run                Start with the autonomous queue runner ON immediately
  --headless           Run the autonomous queue runner without launching the TUI (use with --run)
  --configure-runner   Open the interactive role-mapping setup wizard directly
  --once               Render one snapshot (or run a single poll cycle with --run)
  --json               Output machine-readable JSON snapshot (supports --view board|docs|calendar)
  --open-human-gates   Open or list pending human-gated tasks
  --external           Bypass SUPERSONIC_WEB_OPENER and embedded browser when opening links
  --osc-7501           Emit OSC 7501 terminal status sequences
  --project ID         Override project ID
  --board ID|KEY       Restrict runner/session to board(s) (repeatable or comma-separated UUID/key)
  --server URL         Override Supersonic server URL
  -h, --help           Show help for tui
`

export function parseTuiViewFlag(
  args: readonly string[],
  hasDocFlag: boolean,
): CockpitWorkspaceView {
  const rawView = parseFlagValue(args, '--view')?.trim().toLowerCase()
  if (!rawView) {
    return hasDocFlag ? 'docs' : 'board'
  }
  if (
    rawView === 'board' ||
    rawView === 'docs' ||
    rawView === 'calendar' ||
    rawView === 'workers'
  ) {
    return rawView
  }
  throw new Error(
    `Invalid --view value "${rawView}": expected one of board, docs, calendar, workers.`,
  )
}

export function parseTuiThemeFlag(args: readonly string[]): TuiThemePreference | undefined {
  const rawTheme = parseFlagValue(args, '--theme')
  if (rawTheme === undefined) {
    return undefined
  }
  const parsed = parseTuiThemePreference(rawTheme)
  if (!parsed) {
    throw new Error(
      `Invalid --theme value "${rawTheme.trim()}": expected one of auto, dark, light.`,
    )
  }
  return parsed
}

export function resolveEnabledRunnerBoardsSafe(
  config: ResolvedWorkspaceConfig,
  options?: {
    boardIds?: readonly string[]
    isGitRepo?: boolean
    workspaceRoot?: string
    rethrowWorktreeError?: boolean
  },
): ReturnType<typeof resolveEnabledRunnerBoards> {
  const candidateIds = options?.boardIds
    ? [...new Set(options.boardIds)]
    : Object.keys(config.runner.boards)
  const resolved: ReturnType<typeof resolveEnabledRunnerBoards> = {}
  for (const candidateId of candidateIds) {
    try {
      const single = resolveEnabledRunnerBoards(config, {
        boardIds: [candidateId],
        ...(options?.isGitRepo !== undefined ? { isGitRepo: options.isGitRepo } : {}),
        ...(options?.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
      })
      const target = single[candidateId]
      if (target) {
        resolved[candidateId] = target
      }
    } catch (err) {
      if (options?.rethrowWorktreeError && err instanceof WorktreeUnavailableError) {
        throw err
      }
      // Ignore misconfigured boards in non-runner/interactive metadata checks
    }
  }
  return resolved
}

const RELOAD_STRIP_BOOL_FLAGS = new Set([
  '--run',
  '--configure-runner',
  '--once',
  '--json',
  '--headless',
  '--open-human-gates',
])

const RELOAD_STRIP_VALUE_FLAGS = new Set(['--project', '--board'])

export function buildTuiReloadArgs(params: {
  originalArgs: readonly string[]
  projectId: string
  activeBoardId: string
  scopedBoardIds?: readonly string[]
  runnerEnabled: boolean
}): string[] {
  const preserved: string[] = []
  const args = params.originalArgs

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!
    if (RELOAD_STRIP_BOOL_FLAGS.has(token)) {
      continue
    }
    const eqIdx = token.indexOf('=')
    const flagName = eqIdx >= 0 ? token.slice(0, eqIdx) : token
    if (RELOAD_STRIP_VALUE_FLAGS.has(flagName)) {
      if (eqIdx < 0 && i + 1 < args.length) {
        i += 1
      }
      continue
    }
    preserved.push(token)
  }

  preserved.push('--project', params.projectId)

  if (params.scopedBoardIds && params.scopedBoardIds.length > 0) {
    const orderedBoardIds = params.scopedBoardIds.includes(params.activeBoardId)
      ? [params.activeBoardId, ...params.scopedBoardIds.filter((id) => id !== params.activeBoardId)]
      : [...params.scopedBoardIds]
    for (const id of new Set(orderedBoardIds)) {
      preserved.push('--board', id)
    }
  }

  if (params.runnerEnabled) {
    preserved.push('--run')
  }

  return preserved
}

export function buildTuiReloadSpawnSpec(params: {
  originalArgs: readonly string[]
  projectId: string
  activeBoardId: string
  scopedBoardIds?: readonly string[]
  runnerEnabled: boolean
  cwd: string
  env: NodeJS.ProcessEnv
  updateChannel?: InstallChannel
  binaryPath?: string | null
  execPath?: string
  argv1?: string | undefined
  isBunCompiled?: boolean
}): TuiReloadSpawnSpec {
  const reloadArgs = buildTuiReloadArgs({
    originalArgs: params.originalArgs,
    projectId: params.projectId,
    activeBoardId: params.activeBoardId,
    ...(params.scopedBoardIds ? { scopedBoardIds: params.scopedBoardIds } : {}),
    runnerEnabled: params.runnerEnabled,
  })

  const execPath = params.execPath ?? process.execPath
  const argv1 = 'argv1' in params ? params.argv1 : process.argv[1]
  const resolvedChannel =
    params.updateChannel !== undefined && params.binaryPath !== undefined
      ? { channel: params.updateChannel, binaryPath: params.binaryPath }
      : detectInstallChannel({
          execPath,
          argv1,
          env: params.env,
          ...(params.isBunCompiled !== undefined ? { isBunCompiled: params.isBunCompiled } : {}),
        })

  if (resolvedChannel.channel === 'standalone' && resolvedChannel.binaryPath) {
    return {
      command: resolvedChannel.binaryPath,
      args: ['tui', ...reloadArgs],
      cwd: params.cwd,
      env: params.env,
    }
  }

  if (argv1) {
    return {
      command: execPath,
      args: [argv1, 'tui', ...reloadArgs],
      cwd: params.cwd,
      env: params.env,
    }
  }

  return {
    command: execPath,
    args: ['tui', ...reloadArgs],
    cwd: params.cwd,
    env: params.env,
  }
}

function ignoreParentSigint(): void {
  // Child owns the terminal foreground and handles SIGINT directly
}

export function defaultRelaunchTuiProcess(spec: TuiReloadSpawnSpec): Promise<number> {
  return new Promise((resolveExit, rejectExit) => {
    process.on('SIGINT', ignoreParentSigint)
    const cleanupSignal = () => {
      process.off('SIGINT', ignoreParentSigint)
    }

    const child = spawn(spec.command, [...spec.args], {
      cwd: spec.cwd,
      env: spec.env,
      stdio: 'inherit',
      shell: false,
    })

    child.once('error', (err) => {
      cleanupSignal()
      rejectExit(err)
    })

    child.once('exit', (code, sig) => {
      cleanupSignal()
      if (typeof code === 'number') {
        resolveExit(code)
        return
      }
      resolveExit(sig === 'SIGINT' ? 130 : sig === 'SIGTERM' ? 143 : 1)
    })
  })
}

export async function runTuiCommand(
  args: readonly string[],
  ctx: CliRuntimeContext & {
    cwd: string
    configDir: string
    cacheDir: string
    env: NodeJS.ProcessEnv
    platform: NodeJS.Platform
    updateNotice?: PassiveUpdateNotice | null
    updateChannel?: InstallChannel
    updateBinaryPath?: string | null
    autoUpdateAllowed?: boolean
    currentVersion?: string
  },
): Promise<CliResult> {
  if (hasFlag(args, '-h') || hasFlag(args, '--help')) {
    return { exitCode: 0, stdout: TUI_HELP_TEXT, stderr: '' }
  }

  const runRequested = hasFlag(args, '--run')
  const headlessRequested = hasFlag(args, '--headless')
  const configureRequested = hasFlag(args, '--configure-runner')
  const runOnce = hasFlag(args, '--once')
  const jsonRequested = hasFlag(args, '--json')
  const docIdFlag = parseFlagValue(args, '--doc')?.trim() || undefined
  const initialView = parseTuiViewFlag(args, Boolean(docIdFlag))
  const themePreference = parseTuiThemeFlag(args)
  const resolvedTheme = resolveTuiTheme({ theme: themePreference, env: ctx.env })
  const boardSelectors = parseRepeatableFlagValues(args, '--board')

  const loadedWorkspace = loadWorkspaceConfig(ctx.cwd)
  const workspaceConfig = loadedWorkspace.config
  const isGitRepo = isGitRepository(loadedWorkspace.rootDir)
  const worktreeResolveOpts = { isGitRepo, workspaceRoot: loadedWorkspace.rootDir }
  const serverOverride = parseFlagValue(args, '--server')
  const serverUrl = resolveServerUrl({
    ...(serverOverride ? { serverUrl: serverOverride } : {}),
    projectConfig: workspaceConfig,
    configDir: ctx.configDir,
    env: ctx.env,
  })

  const input = (ctx.stdin ?? process.stdin) as TtyReadable
  const output = (ctx.stdout ?? process.stdout) as TtyWritable
  const interactive = isInteractiveTty(input, output)
  const runWithoutTui = runRequested && (!interactive || runOnce || headlessRequested)
  const openHumanGatesRequested = hasFlag(args, '--open-human-gates')
  const isInteractiveOnboardingEligible =
    interactive && !jsonRequested && !runOnce && !runWithoutTui && !openHumanGatesRequested

  let promptTheme: PromptThemeContext | undefined
  const ensurePromptTheme = async (): Promise<PromptThemeContext> => {
    if (!promptTheme) {
      promptTheme = await resolvePromptThemeContext({
        env: ctx.env,
        ...(themePreference !== undefined ? { theme: themePreference } : {}),
        input,
        output,
        probeOsc11: true,
      })
    }
    return promptTheme
  }

  let didSignInInSession = false
  let cred: StoredCredential
  const credState = loadCredentialSafe(ctx.configDir, serverUrl)

  if (credState.status === 'ok') {
    cred = credState.credential
  } else if (isInteractiveOnboardingEligible) {
    const themeCtx = await ensurePromptTheme()
    const signInResult = await runInteractiveSignInStep({
      serverUrl,
      configDir: ctx.configDir,
      env: ctx.env,
      platform: ctx.platform,
      palette: themeCtx.palette,
      width: themeCtx.width,
      input,
      output,
      openBrowser: ctx.openBrowser ?? defaultOpenBrowser,
      ...(credState.status === 'corrupt'
        ? { corruptInfo: { filePath: credState.filePath, reason: credState.reason } }
        : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    })
    if (signInResult.status !== 'signed_in') {
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    cred = signInResult.credential
    didSignInInSession = true
  } else if (credState.status === 'corrupt') {
    const message = `Credentials file ${credState.filePath} is corrupted (${credState.reason}). Run "supersonic login" to re-authenticate.`
    if (jsonRequested) {
      return formatCliJsonErrorPayload('corrupt_credentials', message, {
        path: credState.filePath,
      })
    }
    return {
      exitCode: 1,
      stdout: '',
      stderr: `${message}\n`,
    }
  } else {
    const message = `Not signed in to ${serverUrl}. Run "supersonic login" first.`
    if (jsonRequested) {
      return formatCliJsonErrorPayload('not_authenticated', message)
    }
    return {
      exitCode: 1,
      stdout: '',
      stderr: `${message}\n`,
    }
  }

  const localConfigPath = join(loadedWorkspace.rootDir, LOCAL_CONFIG_FILENAME)

  if (configureRequested && !interactive) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Interactive TTY is required for "supersonic tui --configure-runner". Run in an interactive terminal, or edit ${localConfigPath} directly.\n`,
    }
  }

  let preResolvedEnabledRunnerBoards: ReturnType<typeof resolveEnabledRunnerBoards> | undefined
  if (runWithoutTui && boardSelectors.length === 0) {
    preResolvedEnabledRunnerBoards = resolveEnabledRunnerBoards(
      workspaceConfig,
      worktreeResolveOpts,
    )
    if (Object.keys(preResolvedEnabledRunnerBoards).length === 0) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `No runner roles configured or enabled in ${localConfigPath}.\nRun "supersonic tui --configure-runner" in an interactive terminal to map board roles to agents, or add enabled runner.boards to ${localConfigPath}.\n`,
      }
    }
  }

  const environment = detectTerminalEnvironment({ env: ctx.env, platform: ctx.platform })
  const endpoint = mcpEndpointForServer(serverUrl)
  let client = new SupersonicRestClient({ serverUrl, token: cred.access_token })
  const projectIdArg = parseFlagValue(args, '--project')
  const emitOscStatus = environment.isSsh || hasFlag(args, '--osc-7501')

  // Autonomous queue runner mode without TUI (non-TTY, --headless, or --run --once)
  if (runWithoutTui) {
    const resolvedProject = await resolveProjectOnly({
      client,
      cwd: ctx.cwd,
      ...(projectIdArg ? { projectIdArg } : {}),
      interactive: false,
      jsonMode: jsonRequested,
      env: ctx.env,
      platform: ctx.platform,
      ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
      serverUrl,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    })
    const { projectId, worktreeBootstrap } = resolvedProject
    const { boards: activeBoards, archivedBoards } = await client.listBoardOptions(
      projectId,
      ctx.signal,
    )

    let watchedBoards: WatchedBoardRunnerConfig[]
    if (boardSelectors.length > 0) {
      const scopedBoards = resolveBoardSelectors({
        selectors: boardSelectors,
        activeBoards,
        archivedBoards,
        projectId,
        originLabel: '--board',
      })
      const scopedEnabled = resolveEnabledRunnerBoards(workspaceConfig, {
        boardIds: scopedBoards.map((b) => b.id),
        ...worktreeResolveOpts,
      })
      watchedBoards = scopedBoards
        .filter((b) => Boolean(scopedEnabled[b.id]))
        .map((b) => ({
          boardId: b.id,
          boardKey: b.key,
          boardName: b.name,
          roles: scopedEnabled[b.id]!.roles,
        }))

      if (watchedBoards.length === 0) {
        const scopedLabel = scopedBoards.map((b) => `${b.key} (${b.id})`).join(', ')
        return {
          exitCode: 1,
          stdout: '',
          stderr: `No runner roles configured or enabled for board ${scopedLabel} in ${localConfigPath}.\nRun "supersonic tui --configure-runner" in an interactive terminal to map board roles to agents, or enable runner.boards in ${localConfigPath}.\n`,
        }
      }
    } else {
      const activeById = new Map(activeBoards.map((b) => [b.id, b]))
      const enabledBoards =
        preResolvedEnabledRunnerBoards ??
        resolveEnabledRunnerBoards(workspaceConfig, worktreeResolveOpts)
      watchedBoards = []
      for (const [bId, target] of Object.entries(enabledBoards)) {
        const active = activeById.get(bId)
        if (!active) {
          continue
        }
        watchedBoards.push({
          boardId: active.id,
          boardKey: active.key,
          boardName: active.name,
          roles: target.roles,
        })
      }

      if (watchedBoards.length === 0) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: `No runner roles configured or enabled for active project boards in ${localConfigPath}.\nRun "supersonic tui --configure-runner" in an interactive terminal to map board roles to agents, or add enabled runner.boards to ${localConfigPath}.\n`,
        }
      }
    }

    const logs: string[] = []
    const streamLogsLive = interactive && !runOnce && !headlessRequested
    const runnerUpdateNotice = ctx.updateNotice
      ? formatRunnerUpdateNotice(ctx.updateNotice, ctx.currentVersion ?? SUPERSONIC_VERSION)
      : undefined
    const effectiveSpawner =
      ctx.spawner ??
      createHeadlessSpawner({
        repoRoot: ctx.cwd,
        env: ctx.env,
      }).spawn
    const runner = new AutonomousQueueRunner({
      endpoint,
      token: cred.access_token,
      projectId,
      boards: watchedBoards,
      ...(workspaceConfig.runner.max_concurrency !== undefined
        ? { globalMaxConcurrency: workspaceConfig.runner.max_concurrency }
        : {}),
      repoRoot: ctx.cwd,
      ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
      env: ctx.env,
      cooldownMs: workspaceConfig.runner.cooldown_ms,
      postHandoffGraceMs: workspaceConfig.runner.post_handoff_grace_ms,
      permissions: workspaceConfig.runner.permissions,
      ...(worktreeBootstrap ? { worktreeBootstrap } : {}),
      customTemplates: workspaceConfig.custom_templates,
      ...(ctx.worktreeProvider ? { worktreeProvider: ctx.worktreeProvider } : {}),
      spawner: effectiveSpawner,
      ...(runnerUpdateNotice ? { updateNotice: runnerUpdateNotice } : {}),
      onLog: (msg) => {
        logs.push(msg)
        if (streamLogsLive) {
          output.write(`${msg}\n`)
        }
      },
      ...(emitOscStatus
        ? {
            onStatusChange: (status, meta) => {
              emitOsc7501(output, status, meta)
            },
          }
        : {}),
    })

    const maxPolls = runOnce ? 1 : undefined
    await runner.run(ctx.signal, maxPolls)

    if (streamLogsLive) {
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    return {
      exitCode: 0,
      stdout: logs.length > 0 ? `${logs.join('\n')}\n` : 'Runner finished.\n',
      stderr: '',
    }
  }

  const boardIdArg = boardSelectors[0]
  const isInteractiveLiveTui =
    interactive && !runWithoutTui && !runOnce && !jsonRequested && !openHumanGatesRequested
  const needsWorkspaceLink =
    isInteractiveOnboardingEligible && !loadedWorkspace.shared && !projectIdArg

  if (needsWorkspaceLink) {
    await ensurePromptTheme()
  }

  const enabledRunnerBoardIdsForInit = isInteractiveLiveTui
    ? Object.keys(resolveEnabledRunnerBoardsSafe(workspaceConfig, worktreeResolveOpts))
    : undefined

  const resolvedTarget = await resolveProjectAndBoard({
    client,
    cwd: ctx.cwd,
    ...(projectIdArg ? { projectIdArg } : {}),
    ...(boardIdArg ? { boardIdArg } : {}),
    interactive: interactive && !runWithoutTui,
    jsonMode: jsonRequested,
    input,
    output,
    env: ctx.env,
    platform: ctx.platform,
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
    ...(themePreference !== undefined ? { theme: themePreference } : {}),
    ...(promptTheme ? { palette: promptTheme.palette, width: promptTheme.width } : {}),
    serverUrl,
    ...(didSignInInSession ? { onboardingStep: '2/2' } : {}),
    ...(needsWorkspaceLink ? { autoSaveConfig: true } : {}),
    ...(isInteractiveLiveTui
      ? {
          getRememberedBoardId: (resolvedProjectId: string) =>
            getLastAccessedBoardId(ctx.cacheDir, serverUrl, resolvedProjectId),
          ...(enabledRunnerBoardIdsForInit
            ? { enabledRunnerBoardIds: enabledRunnerBoardIdsForInit }
            : {}),
          autoSelectBoardWhenLinked: true,
        }
      : {}),
    openBrowser: ctx.openBrowser ?? defaultOpenBrowser,
    ...(ctx.runOpenerCommand ? { runOpenerCommand: ctx.runOpenerCommand } : {}),
    ...(isInteractiveOnboardingEligible
      ? {
          onReauthenticateWithOAuth: async (): Promise<ProjectResolutionClient | null> => {
            const themeCtx = await ensurePromptTheme()
            const res = await runInteractiveSignInStep({
              serverUrl,
              configDir: ctx.configDir,
              env: ctx.env,
              platform: ctx.platform,
              palette: themeCtx.palette,
              width: themeCtx.width,
              input,
              output,
              openBrowser: ctx.openBrowser ?? defaultOpenBrowser,
              ...(ctx.signal ? { signal: ctx.signal } : {}),
            })
            if (res.status !== 'signed_in') {
              return null
            }
            cred = res.credential
            client = new SupersonicRestClient({ serverUrl, token: cred.access_token })
            return client
          },
        }
      : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.pickProjectBoard ? { pickProjectBoard: ctx.pickProjectBoard } : {}),
  })
  const {
    projectId,
    boardId,
    projectSource,
    projectName,
    boardName,
    boardKey,
    linkedInSession,
    worktreeBootstrap,
  } = resolvedTarget

  let scopedBoardIds: string[] | undefined
  let activeBoardsMeta: BoardListItem[] | undefined = resolvedTarget.activeBoards
  let archivedBoardsMeta: BoardListItem[] | undefined = resolvedTarget.archivedBoards
  if (boardSelectors.length > 0 || runRequested) {
    if (!activeBoardsMeta || !archivedBoardsMeta) {
      const boardOpts = await client.listBoardOptions(projectId, ctx.signal)
      activeBoardsMeta = boardOpts.boards
      archivedBoardsMeta = boardOpts.archivedBoards
    }
    if (boardSelectors.length > 0) {
      const scopedBoards = resolveBoardSelectors({
        selectors: boardSelectors,
        activeBoards: activeBoardsMeta,
        archivedBoards: archivedBoardsMeta,
        projectId,
        originLabel: '--board',
      })
      scopedBoardIds = scopedBoards.map((b) => b.id)
    }
  }

  let onboardingConfigureRunner = false
  if (isInteractiveOnboardingEligible && (didSignInInSession || linkedInSession)) {
    const themeCtx = await ensurePromptTheme()
    const readyAction = await runReadyHandoffStep({
      projectName: projectName ?? projectId,
      boardName: boardName ?? boardId,
      ...(boardKey ? { boardKey } : {}),
      workspaceDir: loadedWorkspace.rootDir,
      ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
      env: ctx.env,
      platform: ctx.platform,
      palette: themeCtx.palette,
      width: themeCtx.width,
      input,
      output,
      ...(ctx.isBinaryInstalled ? { isBinaryInstalled: ctx.isBinaryInstalled } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    })
    if (readyAction === 'cancelled') {
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    if (readyAction === 'configure_agent') {
      const setupResult = await runAgentSetupCommand({
        args: ['--project', projectId, '--board', boardId, '--server', serverUrl],
        cwd: loadedWorkspace.rootDir,
        env: ctx.env,
        ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
        ...(ctx.isBinaryInstalled ? { isBinaryInstalled: ctx.isBinaryInstalled } : {}),
        ...(ctx.setupRunCommand ? { runCommand: ctx.setupRunCommand } : {}),
      })
      if (setupResult.stdout) {
        output.write(setupResult.stdout)
      }
      if (setupResult.stderr) {
        output.write(setupResult.stderr)
      }
    } else if (readyAction === 'configure_runner') {
      onboardingConfigureRunner = true
    }
  }

  const strictRunValidation =
    runRequested && !configureRequested && !runOnce && !jsonRequested && !openHumanGatesRequested
  const scopedEnabledBoards =
    strictRunValidation && scopedBoardIds
      ? resolveEnabledRunnerBoards(workspaceConfig, {
          boardIds: scopedBoardIds,
          ...worktreeResolveOpts,
        })
      : resolveEnabledRunnerBoardsSafe(workspaceConfig, {
          ...(scopedBoardIds ? { boardIds: scopedBoardIds } : {}),
          ...worktreeResolveOpts,
          ...(strictRunValidation ? { rethrowWorktreeError: true } : {}),
        })
  const activeIdSet = activeBoardsMeta ? new Set(activeBoardsMeta.map((b) => b.id)) : null
  const hasRoles = Object.keys(scopedEnabledBoards).some(
    (bId) => !activeIdSet || activeIdSet.has(bId),
  )

  const isInteractiveBoardFetch = !runOnce && !jsonRequested && !openHumanGatesRequested

  const snapshot = await client.listTasks(
    projectId,
    boardId,
    isInteractiveBoardFetch
      ? { includeCompleted: false, ...(ctx.signal ? { signal: ctx.signal } : {}) }
      : ctx.signal,
  )

  let initialBoardListeners: BoardListener[] | undefined
  if (!jsonRequested && !openHumanGatesRequested) {
    try {
      const listenersRes = await client.listBoardListeners(projectId, boardId, ctx.signal)
      initialBoardListeners = listenersRes.listeners
    } catch {
      // Older servers or test mocks without /listeners remain supported gracefully
    }
  }

  const openRunnerSetupFromRunWithoutEnabled = runRequested && !hasRoles && interactive && !runOnce
  const openRunnerSetupOnStart =
    configureRequested || onboardingConfigureRunner || openRunnerSetupFromRunWithoutEnabled
  const autoStartRunner = runRequested && !openRunnerSetupOnStart

  const runnerConfigured = hasRoles
  let initialPages: PageRecord[] | undefined
  let initialDocument: DocumentSnapshot | undefined
  let initialEvents: CalendarEvent[] | undefined
  let initialEventsNextCursor: string | null = null

  if (initialView === 'docs' || docIdFlag) {
    initialPages = await client.listPages(projectId, ctx.signal)
    const targetDocId = docIdFlag ?? (!jsonRequested ? initialPages[0]?.id : undefined)
    if (targetDocId) {
      initialDocument = await client.readDocument(projectId, targetDocId, ctx.signal)
    }
  } else if (initialView === 'calendar') {
    if (isInteractiveBoardFetch) {
      const firstEventsPage = await client.listEventsPage(
        projectId,
        ctx.signal ? { signal: ctx.signal } : {},
      )
      initialEvents = firstEventsPage.items
      initialEventsNextCursor = firstEventsPage.next ?? null
    } else {
      initialEvents = await client.listEvents(projectId, ctx.signal)
    }
    try {
      initialPages = await client.listPages(projectId, ctx.signal)
    } catch {
      // Pages are optional for Calendar link titles
    }
  }

  const state = createInitialCockpitState({
    serverUrl,
    projectId,
    boardId,
    snapshot,
    initialView,
    ...(initialPages
      ? {
          docs: {
            pages: initialPages,
            loaded: true,
            ...(initialDocument
              ? {
                  activeDocument: initialDocument,
                  activeDocumentId: initialDocument.id,
                }
              : {}),
          },
        }
      : {}),
    ...(initialEvents
      ? {
          calendar: {
            events: initialEvents,
            loaded: true,
            nextCursor: initialEventsNextCursor,
          },
        }
      : {}),
    runnerConfigured,
    ...(initialBoardListeners !== undefined ? { boardListeners: initialBoardListeners } : {}),
    ...(workspaceConfig.runner.max_concurrency !== undefined
      ? { globalMaxConcurrency: workspaceConfig.runner.max_concurrency }
      : {}),
    ...(ctx.updateNotice ? { updateNotice: ctx.updateNotice } : {}),
  })

  if (jsonRequested) {
    if (initialView === 'docs') {
      const payload = buildTuiDocsSnapshotJson({
        serverUrl: state.serverUrl,
        credentialKind: cred.kind,
        projectId,
        projectSource,
        pages: initialPages ?? [],
        ...(initialDocument ? { document: initialDocument } : {}),
      })
      return {
        exitCode: 0,
        stdout: `${JSON.stringify(payload, null, 2)}\n`,
        stderr: '',
      }
    }
    if (initialView === 'calendar') {
      const payload = buildTuiCalendarSnapshotJson({
        serverUrl: state.serverUrl,
        credentialKind: cred.kind,
        projectId,
        projectSource,
        boardId,
        snapshot,
        events: initialEvents ?? [],
      })
      return {
        exitCode: 0,
        stdout: `${JSON.stringify(payload, null, 2)}\n`,
        stderr: '',
      }
    }
    const payload = buildTuiBoardSnapshotJson({
      serverUrl: state.serverUrl,
      credentialKind: cred.kind,
      projectId,
      projectSource,
      boardId,
      snapshot,
    })
    return {
      exitCode: 0,
      stdout: `${JSON.stringify(payload, null, 2)}\n`,
      stderr: '',
    }
  }

  if (hasFlag(args, '--open-human-gates')) {
    const humanGated = getHumanGatedTasks(state)
    if (humanGated.length === 0) {
      return { exitCode: 0, stdout: 'No human-gated tasks found.\n', stderr: '' }
    }

    const isStdoutTty = Boolean((ctx.stdout as TtyWritable | undefined)?.isTTY)
    const external = hasFlag(args, '--external')
    const openedLines: string[] = []
    const fallbackLines: string[] = []

    for (const item of humanGated) {
      const openResult = await openWebUrl(item.deepLink, {
        env: ctx.env,
        platform: ctx.platform,
        environment,
        isTty: isStdoutTty,
        label: item.task.title,
        external,
        ...(ctx.runOpenerCommand ? { runCommand: ctx.runOpenerCommand } : {}),
        ...(ctx.openBrowser ? { openSystemBrowser: ctx.openBrowser } : {}),
      })

      if (openResult.opened) {
        openedLines.push(`Opened ${item.task.key}: ${openResult.url}`)
      } else {
        const assignee = item.task.assignee_handle ? `@${item.task.assignee_handle}` : 'Any human'
        fallbackLines.push(
          `  ! ${item.task.key} [${assignee}] ${formatTerminalLinkLine(openResult.url, item.task.title)}`,
        )
      }
    }

    const lines: string[] = [...openedLines]
    if (fallbackLines.length > 0) {
      lines.push(`Human-Gated Tasks (${String(fallbackLines.length)}):`)
      lines.push(...fallbackLines)
    }
    return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
  }

  if (runOnce) {
    const targetOut = ctx.stdout as TtyWritable | undefined
    const isStdoutTty = Boolean(targetOut?.isTTY)
    const { width } = isStdoutTty && targetOut ? readViewportSize(targetOut) : { width: 90 }
    return {
      exitCode: 0,
      stdout: renderCockpit(state, {
        width,
        color: detectColorDepth({ env: ctx.env, isTTY: isStdoutTty }),
        theme: resolvedTheme,
        hyperlink: isStdoutTty && environment.isHeadless,
      }),
      stderr: '',
    }
  }

  const sessionResult = await runInteractiveTuiSession({
    initialState: state,
    client,
    endpoint,
    token: cred.access_token,
    projectId,
    boardId,
    ...(scopedBoardIds ? { scopedBoardIds } : {}),
    ...(activeBoardsMeta ? { watchedBoardMeta: activeBoardsMeta } : {}),
    cwd: ctx.cwd,
    isGitRepo,
    configDir: ctx.configDir,
    cacheDir: ctx.cacheDir,
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
    ...(worktreeBootstrap ? { worktreeBootstrap } : {}),
    env: ctx.env,
    platform: ctx.platform,
    environment,
    emitOscStatus,
    ...(themePreference !== undefined ? { theme: themePreference } : {}),
    input,
    output,
    autoStartRunner,
    ...(openRunnerSetupOnStart ? { openRunnerSetup: true } : {}),
    ...(openRunnerSetupFromRunWithoutEnabled
      ? { openRunnerSetupNotice: NO_ENABLED_BOARDS_NOTICE }
      : {}),
    ...(ctx.openBrowser ? { openBrowser: ctx.openBrowser } : {}),
    ...(ctx.runOpenerCommand ? { runOpenerCommand: ctx.runOpenerCommand } : {}),
    ...(ctx.worktreeProvider ? { worktreeProvider: ctx.worktreeProvider } : {}),
    ...(ctx.spawner ? { spawner: ctx.spawner } : {}),
    ...(ctx.isBinaryInstalled ? { isBinaryInstalled: ctx.isBinaryInstalled } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.updateChannel ? { updateChannel: ctx.updateChannel } : {}),
    ...(ctx.autoUpdateAllowed !== undefined ? { autoUpdateAllowed: ctx.autoUpdateAllowed } : {}),
    ...(ctx.currentVersion ? { currentVersion: ctx.currentVersion } : {}),
    ...(ctx.updater?.updatePollMs !== undefined ? { updatePollMs: ctx.updater.updatePollMs } : {}),
    ...(ctx.updater?.spawnBackground ? { spawnBackgroundUpdate: ctx.updater.spawnBackground } : {}),
    ...(ctx.updater?.now ? { now: ctx.updater.now } : {}),
    ...(ctx.updater?.execPath !== undefined ? { execPath: ctx.updater.execPath } : {}),
    ...(ctx.updater && 'argv1' in ctx.updater ? { argv1: ctx.updater.argv1 } : {}),
    ...(ctx.updater?.isBunCompiled !== undefined
      ? { isBunCompiled: ctx.updater.isBunCompiled }
      : {}),
  })

  if (sessionResult.reloaded && sessionResult.reloadRequest) {
    if (!scopedBoardIds || scopedBoardIds.length === 0) {
      try {
        saveLastAccessedBoardId(
          ctx.cacheDir,
          serverUrl,
          projectId,
          sessionResult.reloadRequest.boardId,
        )
      } catch {
        // Best-effort cache write
      }
    }
    const spec = buildTuiReloadSpawnSpec({
      originalArgs: args,
      projectId,
      activeBoardId: sessionResult.reloadRequest.boardId,
      ...(scopedBoardIds ? { scopedBoardIds } : {}),
      runnerEnabled: sessionResult.reloadRequest.runnerEnabled,
      cwd: ctx.cwd,
      env: ctx.env,
      ...(ctx.updateChannel !== undefined ? { updateChannel: ctx.updateChannel } : {}),
      ...(ctx.updateBinaryPath !== undefined ? { binaryPath: ctx.updateBinaryPath } : {}),
      ...(ctx.updater?.execPath !== undefined ? { execPath: ctx.updater.execPath } : {}),
      ...(ctx.updater && 'argv1' in ctx.updater ? { argv1: ctx.updater.argv1 } : {}),
      ...(ctx.updater?.isBunCompiled !== undefined
        ? { isBunCompiled: ctx.updater.isBunCompiled }
        : {}),
    })
    const relaunch = ctx.relaunchProcess ?? defaultRelaunchTuiProcess
    const exitCode = await relaunch(spec)
    return { exitCode, stdout: '', stderr: '' }
  }

  return { exitCode: 0, stdout: '', stderr: '' }
}
