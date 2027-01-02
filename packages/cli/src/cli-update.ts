import {
  GITHUB_REPO,
  NPM_PACKAGE_NAME,
  SUPERSONIC_VERSION,
  SkillsUpdateCommandJsonSchema,
  UpdateCommandJsonSchema,
  acquireUpdateLock,
  applyStandaloneCliUpdate,
  checkCliUpdate,
  detectInstallChannel,
  detectInstalledPlugins,
  detectInstalledSkills,
  executeSkillsUpdate,
  formatPluginRefreshReminder,
  formatUnsupportedStandaloneHint,
  formatWindowsStandaloneHint,
  getPackageManagerUpgradeSpec,
  isAutoUpdateDisabledByEnv,
  loadUpdateState,
  runBackgroundUpdateWorker,
  runPinnedPackageManagerCommand,
  saveUpdateState,
  shortCommitSha,
  type GlobalSkillsRefreshSummary,
  type SkillScope,
  type SkillsBinaryChecker,
  type SkillsUpdateCommandJson,
  type UpdateCommandJson,
} from '@supersonic/core'
import {
  formatCliJsonErrorPayload,
  hasFlag,
  type CliResult,
  type CliUpdaterOverrides,
} from './cli-shared'

export const UPDATE_HELP_TEXT = `Usage:
  supersonic update [options]

Description:
  Check for and install updates to the Supersonic CLI or official agent skills
  (bypasses the 4h auto-update cache).
  - Standalone compiled binaries download the latest GitHub Release binary, verify SHA-256
    against SHA256SUMS.txt, and atomically replace the binary in place via cli-ota.
  - Verified global npm/bun/pnpm installs execute the pinned package manager upgrade command.
  - Non-Git-tracked global skills (~/.agents/skills/supersonic*) are refreshed alongside
    CLI updates when installed (respecting --check, --json, and SUPERSONIC_NO_AUTO_UPDATE).
  - Git-tracked project skills (.agents/skills/ + skills-lock.json) are never mutated
    automatically; pass --skills to update them intentionally.

Options:
  --skills        Update or check Supersonic official agent skills (supersonic-hq/supersonic-agent-skills)
  -p, --project   Target project skills in the current repository (requires --skills)
  -g, --global    Target global skills in ~/.agents/skills (requires --skills)
  --check         Check for updates without installing or modifying files
  --dry-run       Preview planned skills update without modifying files (requires --skills)
  --json          Output machine-readable JSON result
  -h, --help      Show help for update
`

const UNKNOWN_CHANNEL_HINT = `Could not verify how supersonic was installed (for example, Homebrew, Nix, project-local node_modules, or a custom shim). Update via your package manager or download a release from https://github.com/${GITHUB_REPO}/releases.`

export function formatUpdateJsonResult(payload: UpdateCommandJson, exitCode: number): CliResult {
  const validated = UpdateCommandJsonSchema.parse(payload)
  return {
    exitCode,
    stdout: `${JSON.stringify(validated, null, 2)}\n`,
    stderr: '',
  }
}

export function formatSkillsUpdateJsonResult(
  payload: SkillsUpdateCommandJson,
  exitCode: number,
): CliResult {
  const validated = SkillsUpdateCommandJsonSchema.parse(payload)
  return {
    exitCode,
    stdout: `${JSON.stringify(validated, null, 2)}\n`,
    stderr: '',
  }
}

export function formatSkillsUpdateTextResult(
  report: SkillsUpdateCommandJson,
  exitCode: number,
): CliResult {
  const scopeLabel = report.scope === 'global' ? 'global' : 'project'
  const localShort = shortCommitSha(report.installed_commit)
  const upstreamShort = shortCommitSha(report.upstream_commit)

  if (report.action === 'not_installed') {
    const lines = [
      `No Supersonic skills installed in ${scopeLabel} scope.`,
      ...(report.hint ? [report.hint] : []),
    ]
    return { exitCode, stdout: `${lines.join('\n')}\n`, stderr: '' }
  }

  if (report.action === 'up_to_date') {
    const commitSuffix = report.installed_commit ? ` (${localShort})` : ''
    return {
      exitCode,
      stdout: `Supersonic ${scopeLabel} skills are already up to date${commitSuffix}.\n`,
      stderr: '',
    }
  }

  if (report.action === 'check_only') {
    const lines = [
      `Supersonic ${scopeLabel} skills update available: ${localShort} → ${upstreamShort} (${report.skills.join(', ')}).`,
      ...(report.hint ? [report.hint] : []),
    ]
    return { exitCode, stdout: `${lines.join('\n')}\n`, stderr: '' }
  }

  if (report.action === 'dry_run') {
    const lines = [
      `Dry run (${scopeLabel} skills: ${report.skills.join(', ')}):`,
      report.command
        ? `  Would run: ${report.command.join(' ')}`
        : `  No skills/bunx/npx binary found on PATH. Fallback: ${report.fallback_command}`,
    ]
    if (report.update_available && report.installed_commit && report.upstream_commit) {
      lines.push(`  Pending update: ${localShort} → ${upstreamShort}`)
    }
    return { exitCode, stdout: `${lines.join('\n')}\n`, stderr: '' }
  }

  if (report.action === 'updated') {
    const commitSuffix = report.installed_commit ? ` (${localShort})` : ''
    return {
      exitCode,
      stdout: `Updated Supersonic ${scopeLabel} skills${commitSuffix}: ${report.skills.join(', ')}.\n`,
      stderr: '',
    }
  }

  if (report.action === 'manual_required') {
    const lines = [report.hint ?? `Run manually: ${report.fallback_command}`]
    return { exitCode, stdout: '', stderr: `${lines.join('\n')}\n` }
  }

  const errLines = [
    `Failed to update Supersonic ${scopeLabel} skills${report.error ? `: ${report.error}` : '.'}`,
    `Run manually: ${report.fallback_command}`,
  ]
  return { exitCode, stdout: '', stderr: `${errLines.join('\n')}\n` }
}

export function formatGlobalSkillsLine(summary: GlobalSkillsRefreshSummary): string | null {
  if (!summary.installed) {
    return null
  }
  if (summary.action === 'updated') {
    const suffix = summary.installed_commit ? ` (${shortCommitSha(summary.installed_commit)})` : ''
    return `Updated global Supersonic skills${suffix}: ${summary.skills.join(', ')}.`
  }
  if (summary.action === 'check_only' && summary.update_available) {
    return `Global Supersonic skills update available: ${shortCommitSha(summary.installed_commit)} → ${shortCommitSha(summary.upstream_commit)} — run "supersonic update --skills --global".`
  }
  if (summary.action === 'manual_required' && summary.fallback_command) {
    return `Global Supersonic skills could not be refreshed automatically; run manually: ${summary.fallback_command}`
  }
  if (summary.action === 'failed' && summary.fallback_command) {
    return `Global Supersonic skills refresh failed${summary.error ? ` (${summary.error})` : ''}; run manually: ${summary.fallback_command}`
  }
  return null
}

async function maybeHandleGlobalSkillsAlongsideUpdate(opts: {
  cwd: string
  cacheDir: string
  env: NodeJS.ProcessEnv
  homeDir?: string
  checkOnly: boolean
  nowMs: number
  isBinaryInstalled?: SkillsBinaryChecker
  updater: CliUpdaterOverrides
}): Promise<GlobalSkillsRefreshSummary | undefined> {
  const installed = detectInstalledSkills({
    cwd: opts.cwd,
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
  })
  if (!installed.global.installed) {
    return undefined
  }

  // Respect SUPERSONIC_NO_AUTO_UPDATE (and CI) when auto-refreshing global skills during plain `supersonic update`
  if (!opts.checkOnly && isAutoUpdateDisabledByEnv(opts.env)) {
    return undefined
  }

  const binaryChecker = opts.updater.isSkillsBinaryInstalled ?? opts.isBinaryInstalled
  const outcome = await executeSkillsUpdate({
    scope: 'global',
    cwd: opts.cwd,
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    checkOnly: opts.checkOnly,
    ...(opts.updater.fetchImpl ? { fetchImpl: opts.updater.fetchImpl } : {}),
    ...(opts.updater.checkTimeoutMs !== undefined
      ? { timeoutMs: opts.updater.checkTimeoutMs }
      : {}),
    ...(opts.updater.skillsUpstreamCommitUrl
      ? { upstreamCommitUrl: opts.updater.skillsUpstreamCommitUrl }
      : {}),
    ...(binaryChecker ? { isBinaryInstalled: binaryChecker } : {}),
    ...(opts.updater.runSkillsCommand ? { runCommand: opts.updater.runSkillsCommand } : {}),
  })

  if (outcome.report.upstream_commit) {
    const existing = loadUpdateState(opts.cacheDir)
    const nextState = {
      ...existing,
      skills_last_checked_at: new Date(opts.nowMs).toISOString(),
      skills_latest_commit: outcome.report.upstream_commit,
    }
    delete nextState.skills_last_error
    try {
      saveUpdateState(nextState, opts.cacheDir, opts.updater.pid)
    } catch {
      // Best-effort cache write
    }
  }

  return {
    installed: outcome.report.installed,
    action: outcome.report.action,
    updated: outcome.report.updated,
    update_available: outcome.report.update_available,
    skills: outcome.report.skills,
    installed_commit: outcome.report.installed_commit,
    upstream_commit: outcome.report.upstream_commit,
    fallback_command: outcome.report.fallback_command,
    ...(outcome.report.hint !== undefined ? { hint: outcome.report.hint } : {}),
    ...(outcome.report.error !== undefined ? { error: outcome.report.error } : {}),
  }
}

export async function runUpdateCommand(
  args: readonly string[],
  opts: {
    cwd: string
    cacheDir: string
    env: NodeJS.ProcessEnv
    platform: NodeJS.Platform
    homeDir?: string
    isBinaryInstalled?: SkillsBinaryChecker
    updater?: CliUpdaterOverrides
  },
): Promise<CliResult> {
  if (hasFlag(args, '-h') || hasFlag(args, '--help')) {
    return { exitCode: 0, stdout: UPDATE_HELP_TEXT, stderr: '' }
  }

  const jsonOutput = hasFlag(args, '--json')
  const allowedFlags = new Set([
    '--skills',
    '--project',
    '-p',
    '--global',
    '-g',
    '--check',
    '--dry-run',
    '--json',
    '--background',
  ])

  for (const arg of args) {
    if (!allowedFlags.has(arg)) {
      const msg = `Unknown option for update: ${arg}`
      return jsonOutput
        ? formatCliJsonErrorPayload('unknown_option', msg)
        : { exitCode: 1, stdout: '', stderr: `${msg}\n${UPDATE_HELP_TEXT}` }
    }
  }

  const skillsMode = hasFlag(args, '--skills')
  const projectScopeFlag = hasFlag(args, '--project') || hasFlag(args, '-p')
  const globalScopeFlag = hasFlag(args, '--global') || hasFlag(args, '-g')
  const dryRun = hasFlag(args, '--dry-run')
  const checkOnly = hasFlag(args, '--check')
  const isBackground = hasFlag(args, '--background')

  if (projectScopeFlag && globalScopeFlag) {
    const msg =
      'Cannot combine --project and --global. Choose one scope or omit both to auto-detect.'
    return jsonOutput
      ? formatCliJsonErrorPayload('invalid_option', msg)
      : { exitCode: 1, stdout: '', stderr: `${msg}\n${UPDATE_HELP_TEXT}` }
  }

  if (!skillsMode && (projectScopeFlag || globalScopeFlag || dryRun)) {
    const offending = dryRun ? '--dry-run' : projectScopeFlag ? '--project' : '--global'
    const msg = `Option ${offending} requires --skills.`
    return jsonOutput
      ? formatCliJsonErrorPayload('invalid_option', msg)
      : { exitCode: 1, stdout: '', stderr: `${msg}\n${UPDATE_HELP_TEXT}` }
  }

  const updater = opts.updater ?? {}
  const currentVersion = updater.currentVersion ?? SUPERSONIC_VERSION
  const nowMs = updater.now ? updater.now() : Date.now()
  const arch = updater.arch ?? process.arch

  if (isBackground) {
    try {
      await runBackgroundUpdateWorker({
        cacheDir: opts.cacheDir,
        cwd: opts.cwd,
        ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
        env: opts.env,
        platform: opts.platform,
        arch,
        currentVersion,
        ...(updater.execPath !== undefined ? { execPath: updater.execPath } : {}),
        ...('argv1' in updater ? { argv1: updater.argv1 } : {}),
        ...(updater.isBunCompiled !== undefined ? { isBunCompiled: updater.isBunCompiled } : {}),
        nowMs,
        ...(updater.pid !== undefined ? { pid: updater.pid } : {}),
        ...(updater.isPidAlive ? { isPidAlive: updater.isPidAlive } : {}),
        ...(updater.fetchImpl ? { fetchImpl: updater.fetchImpl } : {}),
        ...(updater.runPackageManagerCommand
          ? { runPackageManagerCommand: updater.runPackageManagerCommand }
          : {}),
        ...(updater.skillsUpstreamCommitUrl
          ? { skillsUpstreamCommitUrl: updater.skillsUpstreamCommitUrl }
          : {}),
        ...(updater.checkTimeoutMs !== undefined ? { checkTimeoutMs: updater.checkTimeoutMs } : {}),
        ...(updater.downloadTimeoutMs !== undefined
          ? { downloadTimeoutMs: updater.downloadTimeoutMs }
          : {}),
      })
    } catch {
      // Fail-open background worker: never emit output or crash
    }
    return { exitCode: 0, stdout: '', stderr: '' }
  }

  if (skillsMode) {
    const installed = detectInstalledSkills({
      cwd: opts.cwd,
      ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    })
    const scope: SkillScope = projectScopeFlag
      ? 'project'
      : globalScopeFlag
        ? 'global'
        : installed.project.installed
          ? 'project'
          : installed.global.installed
            ? 'global'
            : 'project'

    const binaryChecker = updater.isSkillsBinaryInstalled ?? opts.isBinaryInstalled
    const outcome = await executeSkillsUpdate({
      scope,
      cwd: opts.cwd,
      ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
      checkOnly,
      dryRun,
      ...(updater.fetchImpl ? { fetchImpl: updater.fetchImpl } : {}),
      ...(updater.checkTimeoutMs !== undefined ? { timeoutMs: updater.checkTimeoutMs } : {}),
      ...(updater.skillsUpstreamCommitUrl
        ? { upstreamCommitUrl: updater.skillsUpstreamCommitUrl }
        : {}),
      ...(binaryChecker ? { isBinaryInstalled: binaryChecker } : {}),
      ...(updater.runSkillsCommand ? { runCommand: updater.runSkillsCommand } : {}),
    })

    if (outcome.report.upstream_commit) {
      const existing = loadUpdateState(opts.cacheDir)
      const nextState = {
        ...existing,
        skills_last_checked_at: new Date(nowMs).toISOString(),
        skills_latest_commit: outcome.report.upstream_commit,
      }
      delete nextState.skills_last_error
      try {
        saveUpdateState(nextState, opts.cacheDir, updater.pid)
      } catch {
        // Best-effort cache write
      }
    }

    return jsonOutput
      ? formatSkillsUpdateJsonResult(outcome.report, outcome.exitCode)
      : formatSkillsUpdateTextResult(outcome.report, outcome.exitCode)
  }

  const channelInfo = detectInstallChannel({
    ...(updater.execPath !== undefined ? { execPath: updater.execPath } : {}),
    ...('argv1' in updater ? { argv1: updater.argv1 } : {}),
    env: opts.env,
    ...(updater.isBunCompiled !== undefined ? { isBunCompiled: updater.isBunCompiled } : {}),
  })

  const installedPlugins = detectInstalledPlugins({
    env: opts.env,
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
  })

  const runGlobalSkillsStep = async (): Promise<GlobalSkillsRefreshSummary | undefined> =>
    await maybeHandleGlobalSkillsAlongsideUpdate({
      cwd: opts.cwd,
      cacheDir: opts.cacheDir,
      env: opts.env,
      ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
      checkOnly,
      nowMs,
      ...(opts.isBinaryInstalled ? { isBinaryInstalled: opts.isBinaryInstalled } : {}),
      updater,
    })

  // Route discovery through cli-ota checkUpdate
  let checkResult: Awaited<ReturnType<typeof checkCliUpdate>>
  try {
    checkResult = await checkCliUpdate({
      channel: channelInfo.channel,
      currentVersion,
      platform: opts.platform,
      arch,
      ...(updater.fetchImpl ? { fetchImpl: updater.fetchImpl } : {}),
      ...(updater.checkTimeoutMs !== undefined ? { timeoutMs: updater.checkTimeoutMs } : {}),
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (jsonOutput) {
      return formatUpdateJsonResult(
        {
          current_version: currentVersion,
          latest_version: null,
          update_available: false,
          channel: channelInfo.channel,
          package_manager: channelInfo.packageManager,
          action: 'failed',
          updated: false,
          installed_plugins: installedPlugins,
          error: msg,
        },
        1,
      )
    }
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Failed to check for updates: ${msg}\n`,
    }
  }

  if (channelInfo.channel === 'dev' || channelInfo.channel === 'ephemeral') {
    const devHint =
      channelInfo.channel === 'ephemeral'
        ? `Running from an ephemeral npx/bunx cache. Install globally with "npm install -g ${NPM_PACKAGE_NAME}@latest" or run "npx ${NPM_PACKAGE_NAME}@latest".`
        : 'Running from a local development checkout. Pull latest changes ("git pull") and rebuild ("bun run build:cli").'
    const globalSkills = await runGlobalSkillsStep()
    if (jsonOutput) {
      return formatUpdateJsonResult(
        {
          current_version: currentVersion,
          latest_version: null,
          update_available: false,
          channel: channelInfo.channel,
          package_manager: null,
          action: 'dev_skipped',
          updated: false,
          installed_plugins: installedPlugins,
          ...(globalSkills ? { global_skills: globalSkills } : {}),
          hint: devHint,
        },
        0,
      )
    }
    const globalLine = globalSkills ? formatGlobalSkillsLine(globalSkills) : null
    const lines = [
      `supersonic v${currentVersion} (${channelInfo.channel}).`,
      devHint,
      ...(globalLine ? [globalLine] : []),
    ]
    return {
      exitCode: 0,
      stdout: `${lines.join('\n')}\n`,
      stderr: '',
    }
  }

  if (channelInfo.channel === 'unknown') {
    const globalSkills = await runGlobalSkillsStep()
    const exitCode = checkOnly ? 0 : 1
    if (jsonOutput) {
      return formatUpdateJsonResult(
        {
          current_version: currentVersion,
          latest_version: null,
          update_available: false,
          channel: 'unknown',
          package_manager: null,
          action: 'manual_required',
          updated: false,
          installed_plugins: installedPlugins,
          ...(globalSkills ? { global_skills: globalSkills } : {}),
          hint: UNKNOWN_CHANNEL_HINT,
        },
        exitCode,
      )
    }
    const globalLine = globalSkills ? formatGlobalSkillsLine(globalSkills) : null
    const lines = [UNKNOWN_CHANNEL_HINT, ...(globalLine ? [globalLine] : [])]
    return checkOnly
      ? { exitCode, stdout: `${lines.join('\n')}\n`, stderr: '' }
      : { exitCode, stdout: '', stderr: `${lines.join('\n')}\n` }
  }

  if (checkResult.status === 'skipped') {
    const unsupportedHint = formatUnsupportedStandaloneHint(opts.platform, arch)
    const exitCode = checkOnly ? 0 : 1
    if (jsonOutput) {
      return formatUpdateJsonResult(
        {
          current_version: currentVersion,
          latest_version: null,
          update_available: false,
          channel: channelInfo.channel,
          package_manager: channelInfo.packageManager,
          action: 'manual_required',
          updated: false,
          installed_plugins: installedPlugins,
          hint: unsupportedHint,
        },
        exitCode,
      )
    }
    return checkOnly
      ? { exitCode, stdout: `${unsupportedHint}\n`, stderr: '' }
      : { exitCode, stdout: '', stderr: `${unsupportedHint}\n` }
  }

  const latestVersion = checkResult.latestVersion ?? null
  const updateAvailable = checkResult.status !== 'current' && latestVersion !== null

  if (latestVersion) {
    const existingState = loadUpdateState(opts.cacheDir)
    const nextState = {
      ...existingState,
      last_checked_at: new Date(nowMs).toISOString(),
      latest_version: latestVersion,
      channel: channelInfo.channel,
    }
    delete nextState.last_error
    try {
      saveUpdateState(nextState, opts.cacheDir, updater.pid)
    } catch {
      // Best-effort state cache write
    }
  }

  if (checkOnly) {
    const globalSkills = await runGlobalSkillsStep()
    const windowsHint =
      updateAvailable && channelInfo.channel === 'standalone' && opts.platform === 'win32'
        ? formatWindowsStandaloneHint(latestVersion ?? undefined, checkResult.asset)
        : undefined
    if (jsonOutput) {
      return formatUpdateJsonResult(
        {
          current_version: currentVersion,
          latest_version: latestVersion,
          update_available: updateAvailable,
          channel: channelInfo.channel,
          package_manager: channelInfo.packageManager,
          action: updateAvailable ? 'check_only' : 'up_to_date',
          updated: false,
          installed_plugins: installedPlugins,
          ...(globalSkills ? { global_skills: globalSkills } : {}),
          ...(windowsHint ? { hint: windowsHint } : {}),
        },
        0,
      )
    }

    const globalLine = globalSkills ? formatGlobalSkillsLine(globalSkills) : null
    if (!updateAvailable) {
      const lines = [
        `supersonic v${currentVersion} is already up to date (channel: ${channelInfo.channel}).`,
        ...(globalLine ? [globalLine] : []),
      ]
      return {
        exitCode: 0,
        stdout: `${lines.join('\n')}\n`,
        stderr: '',
      }
    }

    const lines = [
      `Update available: v${currentVersion} → v${latestVersion} (channel: ${channelInfo.channel}).`,
      windowsHint ?? 'Run "supersonic update" to upgrade.',
      ...(globalLine ? [globalLine] : []),
    ]
    return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
  }

  if (!updateAvailable || !latestVersion) {
    const globalSkills = await runGlobalSkillsStep()
    if (jsonOutput) {
      return formatUpdateJsonResult(
        {
          current_version: currentVersion,
          latest_version: latestVersion,
          update_available: false,
          channel: channelInfo.channel,
          package_manager: channelInfo.packageManager,
          action: 'up_to_date',
          updated: false,
          installed_plugins: installedPlugins,
          ...(globalSkills ? { global_skills: globalSkills } : {}),
        },
        0,
      )
    }
    const globalLine = globalSkills ? formatGlobalSkillsLine(globalSkills) : null
    const lines = [
      `supersonic v${currentVersion} is already up to date.`,
      ...(globalLine ? [globalLine] : []),
    ]
    return {
      exitCode: 0,
      stdout: `${lines.join('\n')}\n`,
      stderr: '',
    }
  }

  const pluginReminder = formatPluginRefreshReminder(installedPlugins)

  if (channelInfo.channel === 'standalone') {
    if (opts.platform === 'win32') {
      const winHint = formatWindowsStandaloneHint(latestVersion, checkResult.asset)
      if (jsonOutput) {
        return formatUpdateJsonResult(
          {
            current_version: currentVersion,
            latest_version: latestVersion,
            update_available: true,
            channel: 'standalone',
            package_manager: null,
            action: 'manual_required',
            updated: false,
            installed_plugins: installedPlugins,
            hint: winHint,
          },
          1,
        )
      }
      return { exitCode: 1, stdout: '', stderr: `${winHint}\n` }
    }

    const binaryPath = channelInfo.binaryPath
    if (!binaryPath) {
      const msg = 'Could not determine standalone binary path for self-update.'
      if (jsonOutput) {
        return formatUpdateJsonResult(
          {
            current_version: currentVersion,
            latest_version: latestVersion,
            update_available: true,
            channel: channelInfo.channel,
            package_manager: null,
            action: 'failed',
            updated: false,
            installed_plugins: installedPlugins,
            error: msg,
          },
          1,
        )
      }
      return { exitCode: 1, stdout: '', stderr: `Error: ${msg}\n` }
    }

    const lock = acquireUpdateLock(opts.cacheDir, {
      nowMs,
      ...(updater.pid !== undefined ? { pid: updater.pid } : {}),
      ...(updater.isPidAlive ? { isPidAlive: updater.isPidAlive } : {}),
    })
    if (!lock) {
      const msg = 'Another supersonic update is already in progress. Try again in a moment.'
      if (jsonOutput) {
        return formatUpdateJsonResult(
          {
            current_version: currentVersion,
            latest_version: latestVersion,
            update_available: true,
            channel: channelInfo.channel,
            package_manager: null,
            action: 'failed',
            updated: false,
            installed_plugins: installedPlugins,
            error: msg,
          },
          1,
        )
      }
      return { exitCode: 1, stdout: '', stderr: `${msg}\n` }
    }

    try {
      const swap = await applyStandaloneCliUpdate({
        binaryPath,
        currentVersion,
        platform: opts.platform,
        arch,
        ...(updater.fetchImpl ? { fetchImpl: updater.fetchImpl } : {}),
        ...(updater.checkTimeoutMs !== undefined ? { checkTimeoutMs: updater.checkTimeoutMs } : {}),
        ...(updater.downloadTimeoutMs !== undefined
          ? { downloadTimeoutMs: updater.downloadTimeoutMs }
          : {}),
        knownLatestVersion: latestVersion,
        ...(checkResult.asset ? { knownAsset: checkResult.asset } : {}),
      })

      if (swap.status === 'updated') {
        try {
          const existingState = loadUpdateState(opts.cacheDir)
          saveUpdateState(
            {
              ...existingState,
              last_checked_at: new Date(nowMs).toISOString(),
              latest_version: swap.latestVersion,
              staged_version: swap.latestVersion,
              channel: 'standalone',
            },
            opts.cacheDir,
            updater.pid,
          )
        } catch {
          // Best-effort cache write
        }

        const globalSkills = await runGlobalSkillsStep()
        if (jsonOutput) {
          return formatUpdateJsonResult(
            {
              current_version: currentVersion,
              latest_version: swap.latestVersion,
              update_available: true,
              channel: 'standalone',
              package_manager: null,
              action: 'updated',
              updated: true,
              installed_plugins: installedPlugins,
              ...(globalSkills ? { global_skills: globalSkills } : {}),
              ...(pluginReminder ? { hint: pluginReminder } : {}),
            },
            0,
          )
        }

        const lines = [
          `Updated supersonic: v${currentVersion} → v${swap.latestVersion} (${swap.binaryPath})`,
        ]
        if (pluginReminder) {
          lines.push(pluginReminder)
        }
        const globalLine = globalSkills ? formatGlobalSkillsLine(globalSkills) : null
        if (globalLine) {
          lines.push(globalLine)
        }
        return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
      }

      if (swap.status === 'current') {
        const globalSkills = await runGlobalSkillsStep()
        if (jsonOutput) {
          return formatUpdateJsonResult(
            {
              current_version: currentVersion,
              latest_version: swap.latestVersion,
              update_available: false,
              channel: 'standalone',
              package_manager: null,
              action: 'up_to_date',
              updated: false,
              installed_plugins: installedPlugins,
              ...(globalSkills ? { global_skills: globalSkills } : {}),
            },
            0,
          )
        }
        const globalLine = globalSkills ? formatGlobalSkillsLine(globalSkills) : null
        const lines = [
          `supersonic v${currentVersion} is already up to date.`,
          ...(globalLine ? [globalLine] : []),
        ]
        return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
      }

      // Unwritable, leftover .ota.tmp (EEXIST), manual, or unsupported_platform
      if (jsonOutput) {
        return formatUpdateJsonResult(
          {
            current_version: currentVersion,
            latest_version: latestVersion,
            update_available: true,
            channel: 'standalone',
            package_manager: null,
            action: 'manual_required',
            updated: false,
            installed_plugins: installedPlugins,
            hint: swap.hint,
          },
          1,
        )
      }
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${swap.hint}\n`,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (jsonOutput) {
        return formatUpdateJsonResult(
          {
            current_version: currentVersion,
            latest_version: latestVersion,
            update_available: true,
            channel: 'standalone',
            package_manager: null,
            action: 'failed',
            updated: false,
            installed_plugins: installedPlugins,
            error: msg,
          },
          1,
        )
      }
      return { exitCode: 1, stdout: '', stderr: `Update failed: ${msg}\n` }
    } finally {
      lock.release()
    }
  }

  // Verified global package manager install (npm / bun / pnpm): execute cli-ota's pinned command[]
  const pm = channelInfo.packageManager ?? 'npm'
  const fallbackSpec = getPackageManagerUpgradeSpec(pm, latestVersion)
  const pinnedCommand =
    checkResult.command && checkResult.command.length > 0
      ? checkResult.command
      : [fallbackSpec.bin, ...fallbackSpec.args]

  const lock = acquireUpdateLock(opts.cacheDir, {
    nowMs,
    ...(updater.pid !== undefined ? { pid: updater.pid } : {}),
    ...(updater.isPidAlive ? { isPidAlive: updater.isPidAlive } : {}),
  })
  if (!lock) {
    const msg = 'Another supersonic update is already in progress. Try again in a moment.'
    if (jsonOutput) {
      return formatUpdateJsonResult(
        {
          current_version: currentVersion,
          latest_version: latestVersion,
          update_available: true,
          channel: channelInfo.channel,
          package_manager: pm,
          action: 'failed',
          updated: false,
          installed_plugins: installedPlugins,
          error: msg,
        },
        1,
      )
    }
    return { exitCode: 1, stdout: '', stderr: `${msg}\n` }
  }

  try {
    const upgradeResult = await runPinnedPackageManagerCommand(
      pinnedCommand,
      updater.runPackageManagerCommand,
    )

    if (upgradeResult.ok) {
      try {
        const existingState = loadUpdateState(opts.cacheDir)
        const nextState = {
          ...existingState,
          last_checked_at: new Date(nowMs).toISOString(),
          latest_version: latestVersion,
          staged_version: latestVersion,
          channel: channelInfo.channel,
        }
        delete nextState.last_error
        saveUpdateState(nextState, opts.cacheDir, updater.pid)
      } catch {
        // Best-effort cache write
      }

      const globalSkills = await runGlobalSkillsStep()
      if (jsonOutput) {
        return formatUpdateJsonResult(
          {
            current_version: currentVersion,
            latest_version: latestVersion,
            update_available: true,
            channel: channelInfo.channel,
            package_manager: pm,
            action: 'updated',
            updated: true,
            installed_plugins: installedPlugins,
            ...(globalSkills ? { global_skills: globalSkills } : {}),
            ...(pluginReminder ? { hint: pluginReminder } : {}),
          },
          0,
        )
      }

      const lines = [`Updated supersonic via ${pm}: v${currentVersion} → v${latestVersion}`]
      if (pluginReminder) {
        lines.push(pluginReminder)
      }
      const globalLine = globalSkills ? formatGlobalSkillsLine(globalSkills) : null
      if (globalLine) {
        lines.push(globalLine)
      }
      return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
    }

    const manualHint = `Run manually: ${upgradeResult.spec.displayCommand}`
    if (jsonOutput) {
      return formatUpdateJsonResult(
        {
          current_version: currentVersion,
          latest_version: latestVersion,
          update_available: true,
          channel: channelInfo.channel,
          package_manager: pm,
          action: 'manual_required',
          updated: false,
          installed_plugins: installedPlugins,
          hint: manualHint,
          ...(upgradeResult.stderr.trim() ? { error: upgradeResult.stderr.trim() } : {}),
        },
        1,
      )
    }

    const errLines = [
      `Automatic ${pm} upgrade failed (exit ${String(upgradeResult.exitCode)}).`,
      ...(upgradeResult.stderr.trim() ? [upgradeResult.stderr.trim()] : []),
      manualHint,
    ]
    return { exitCode: 1, stdout: '', stderr: `${errLines.join('\n')}\n` }
  } finally {
    lock.release()
  }
}
