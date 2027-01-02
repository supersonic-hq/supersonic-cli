import { spawn } from 'node:child_process'
import {
  CLI_OTA_BUSY_MESSAGE,
  SUPERSONIC_VERSION,
  applyStandaloneCliUpdate,
  checkCliUpdate,
  detectInstallChannel,
  getPackageManagerUpgradeSpec,
  isCliOtaBusyError,
  isCliOtaCommitInProgress,
  isNewerVersion,
  loadCliOtaState,
  runPinnedPackageManagerCommand,
  saveLastAccessedBoardId,
  type InstallChannel,
} from '@supersonic/core'
import type {
  CliResult,
  CliUpdaterOverrides,
  TuiRelaunchFn,
  TuiReloadSpawnSpec,
} from './cli-shared'
import type { TuiReloadRequest } from './tui-session-types'

export const DEFAULT_RELOAD_RETRY_DELAYS_MS: readonly number[] = [150, 300, 600, 1_200, 2_000]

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

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function waitForConcurrentCommitToClear(
  otaStatePath: string | undefined,
  retryDelaysMs: readonly number[],
  isPidAlive?: (pid: number) => boolean,
): Promise<boolean> {
  for (let i = 0; i < retryDelaysMs.length; i += 1) {
    if (!isCliOtaCommitInProgress(otaStatePath, isPidAlive)) {
      return true
    }
    await sleepMs(retryDelaysMs[i]!)
  }
  return !isCliOtaCommitInProgress(otaStatePath, isPidAlive)
}

async function runWithBusyRetry<T>(
  retryDelaysMs: readonly number[],
  operation: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation()
    } catch (err) {
      if (isCliOtaBusyError(err) && attempt < retryDelaysMs.length) {
        await sleepMs(retryDelaysMs[attempt]!)
        continue
      }
      throw err
    }
  }
}

export interface ExecuteTuiUpdateAndReloadParams {
  originalArgs: readonly string[]
  reloadRequest: TuiReloadRequest
  serverUrl: string
  projectId: string
  scopedBoardIds?: readonly string[]
  cwd: string
  cacheDir: string
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  currentVersion?: string
  updateChannel?: InstallChannel
  updateBinaryPath?: string | null
  otaStatePath?: string | undefined
  updater?: CliUpdaterOverrides
  relaunchProcess?: TuiRelaunchFn
}

async function applyPendingUpdateBeforeReload(
  params: ExecuteTuiUpdateAndReloadParams,
  retryDelaysMs: readonly number[],
): Promise<CliResult | null> {
  const updater = params.updater ?? {}
  const currentVersion = params.currentVersion ?? updater.currentVersion ?? SUPERSONIC_VERSION
  const arch = updater.arch ?? process.arch

  // Wait briefly if a background cli-ota worker is currently in its final commit window.
  const cleared = await waitForConcurrentCommitToClear(
    params.otaStatePath,
    retryDelaysMs,
    updater.isPidAlive,
  )
  if (!cleared) {
    return { exitCode: 1, stdout: '', stderr: `${CLI_OTA_BUSY_MESSAGE}\n` }
  }

  // Re-check result.json after waiting: if the background worker just finished installing, skip explicit apply.
  const refreshedOtaState = loadCliOtaState(params.otaStatePath)
  if (
    refreshedOtaState?.status === 'updated' &&
    isNewerVersion(refreshedOtaState.latestVersion, currentVersion)
  ) {
    return null
  }

  const channelInfo =
    params.updateChannel !== undefined && params.updateBinaryPath !== undefined
      ? {
          channel: params.updateChannel,
          packageManager:
            params.updateChannel === 'npm' ||
            params.updateChannel === 'bun' ||
            params.updateChannel === 'pnpm'
              ? params.updateChannel
              : null,
          binaryPath: params.updateBinaryPath,
        }
      : detectInstallChannel({
          ...(updater.execPath !== undefined ? { execPath: updater.execPath } : {}),
          ...('argv1' in updater ? { argv1: updater.argv1 } : {}),
          env: params.env,
          ...(updater.isBunCompiled !== undefined ? { isBunCompiled: updater.isBunCompiled } : {}),
        })

  if (channelInfo.channel === 'standalone') {
    if (!channelInfo.binaryPath) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: 'Could not determine standalone binary path for self-update.\n',
      }
    }
    try {
      const swap = await runWithBusyRetry(retryDelaysMs, () =>
        applyStandaloneCliUpdate({
          binaryPath: channelInfo.binaryPath!,
          currentVersion,
          platform: params.platform,
          arch,
          ...(updater.verifyArgs !== undefined ? { verifyArgs: updater.verifyArgs } : {}),
          ...('publicKey' in updater ? { publicKey: updater.publicKey } : {}),
          ...(updater.fetchImpl ? { fetchImpl: updater.fetchImpl } : {}),
          ...(updater.checkTimeoutMs !== undefined
            ? { checkTimeoutMs: updater.checkTimeoutMs }
            : {}),
          ...(updater.downloadTimeoutMs !== undefined
            ? { downloadTimeoutMs: updater.downloadTimeoutMs }
            : {}),
          ...(params.reloadRequest.targetVersion
            ? { knownLatestVersion: params.reloadRequest.targetVersion }
            : {}),
        }),
      )
      if (swap.status === 'updated' || swap.status === 'current') {
        return null
      }
      return { exitCode: 1, stdout: '', stderr: `${swap.hint}\n` }
    } catch (err) {
      if (isCliOtaBusyError(err)) {
        return { exitCode: 1, stdout: '', stderr: `${CLI_OTA_BUSY_MESSAGE}\n` }
      }
      const msg = err instanceof Error ? err.message : String(err)
      return { exitCode: 1, stdout: '', stderr: `Update failed: ${msg}\n` }
    }
  }

  if (
    channelInfo.channel === 'npm' ||
    channelInfo.channel === 'bun' ||
    channelInfo.channel === 'pnpm'
  ) {
    try {
      let pinnedCommand: readonly string[] | undefined
      const check = await runWithBusyRetry(retryDelaysMs, () =>
        checkCliUpdate({
          channel: channelInfo.channel,
          currentVersion,
          platform: params.platform,
          arch,
          ...(updater.fetchImpl ? { fetchImpl: updater.fetchImpl } : {}),
          ...(updater.checkTimeoutMs !== undefined ? { timeoutMs: updater.checkTimeoutMs } : {}),
        }),
      )
      if (check.status === 'current') {
        return null
      }
      if (check.command && check.command.length > 0) {
        pinnedCommand = check.command
      } else {
        const version = check.latestVersion ?? params.reloadRequest.targetVersion
        if (version) {
          const spec = getPackageManagerUpgradeSpec(channelInfo.channel, version)
          pinnedCommand = [spec.bin, ...spec.args]
        }
      }
      if (!pinnedCommand) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: 'Unable to determine pinned package manager upgrade command.\n',
        }
      }
      const resolvedCommand = pinnedCommand
      const upgrade = await runWithBusyRetry(retryDelaysMs, () =>
        runPinnedPackageManagerCommand(resolvedCommand, updater.runPackageManagerCommand),
      )
      if (upgrade.ok) {
        return null
      }
      const errLines = [
        `Automatic ${channelInfo.channel} upgrade failed (exit ${String(upgrade.exitCode)}).`,
        ...(upgrade.stderr.trim() ? [upgrade.stderr.trim()] : []),
        `Run manually: ${upgrade.spec.displayCommand}`,
      ]
      return { exitCode: 1, stdout: '', stderr: `${errLines.join('\n')}\n` }
    } catch (err) {
      if (isCliOtaBusyError(err)) {
        return { exitCode: 1, stdout: '', stderr: `${CLI_OTA_BUSY_MESSAGE}\n` }
      }
      const msg = err instanceof Error ? err.message : String(err)
      return { exitCode: 1, stdout: '', stderr: `Update failed: ${msg}\n` }
    }
  }

  return null
}

export async function executeTuiUpdateAndReload(
  params: ExecuteTuiUpdateAndReloadParams,
): Promise<CliResult> {
  if (!params.scopedBoardIds || params.scopedBoardIds.length === 0) {
    try {
      saveLastAccessedBoardId(
        params.cacheDir,
        params.serverUrl,
        params.projectId,
        params.reloadRequest.boardId,
      )
    } catch {
      // Best-effort cache write
    }
  }

  const updater = params.updater ?? {}
  const currentVersion = params.currentVersion ?? updater.currentVersion ?? SUPERSONIC_VERSION
  const retryDelaysMs = updater.reloadRetryDelaysMs ?? DEFAULT_RELOAD_RETRY_DELAYS_MS

  const currentOtaState = loadCliOtaState(params.otaStatePath)
  const alreadyInstalled =
    (currentOtaState?.status === 'updated' &&
      isNewerVersion(currentOtaState.latestVersion, currentVersion)) ||
    params.reloadRequest.noticeKind === 'staged'

  if (!alreadyInstalled) {
    const applyFailure = await applyPendingUpdateBeforeReload(params, retryDelaysMs)
    if (applyFailure) {
      return applyFailure
    }
  }

  const spec = buildTuiReloadSpawnSpec({
    originalArgs: params.originalArgs,
    projectId: params.projectId,
    activeBoardId: params.reloadRequest.boardId,
    ...(params.scopedBoardIds ? { scopedBoardIds: params.scopedBoardIds } : {}),
    runnerEnabled: params.reloadRequest.runnerEnabled,
    cwd: params.cwd,
    env: params.env,
    ...(params.updateChannel !== undefined ? { updateChannel: params.updateChannel } : {}),
    ...(params.updateBinaryPath !== undefined ? { binaryPath: params.updateBinaryPath } : {}),
    ...(updater.execPath !== undefined ? { execPath: updater.execPath } : {}),
    ...('argv1' in updater ? { argv1: updater.argv1 } : {}),
    ...(updater.isBunCompiled !== undefined ? { isBunCompiled: updater.isBunCompiled } : {}),
  })

  const relaunch = params.relaunchProcess ?? defaultRelaunchTuiProcess

  for (let attempt = 0; ; attempt += 1) {
    if (
      isCliOtaCommitInProgress(params.otaStatePath, updater.isPidAlive) &&
      attempt < retryDelaysMs.length
    ) {
      await sleepMs(retryDelaysMs[attempt]!)
      continue
    }

    try {
      const exitCode = await relaunch(spec)
      if (
        exitCode !== 0 &&
        isCliOtaCommitInProgress(params.otaStatePath, updater.isPidAlive) &&
        attempt < retryDelaysMs.length
      ) {
        await sleepMs(retryDelaysMs[attempt]!)
        continue
      }
      return { exitCode, stdout: '', stderr: '' }
    } catch (err) {
      if (isCliOtaBusyError(err)) {
        if (attempt < retryDelaysMs.length) {
          await sleepMs(retryDelaysMs[attempt]!)
          continue
        }
        return { exitCode: 1, stdout: '', stderr: `${CLI_OTA_BUSY_MESSAGE}\n` }
      }
      throw err
    }
  }
}
