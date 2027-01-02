import { generateKeyPairSync } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { OFFICIAL_SKILLS_SOURCE } from './skills-updater'
import {
  CLI_OTA_BUSY_CODE,
  InstallChannelSchema,
  STANDALONE_VERIFY_ARGS,
  SUPERSONIC_OTA_PUBLIC_KEY,
  TUI_UPDATE_POLL_INTERVAL_MS,
  UPDATE_CHECK_INTERVAL_MS,
  compareSemver,
  detectInstallChannel,
  detectInstalledPlugins,
  enterCliAutoUpdate,
  formatCliUpdateNotice,
  formatPluginRefreshReminder,
  formatRunnerUpdateNotice,
  getPackageManagerUpgradeSpec,
  isAutoUpdateDisabledByEnv,
  isCliOtaBusyError,
  isCliOtaCommitInProgress,
  isNewerVersion,
  isSkillsCheckDue,
  loadCliOtaState,
  loadUpdateState,
  normalizeVersion,
  parseSemver,
  resolveOtaCacheDir,
  resolvePassiveUpdateNotice,
  saveUpdateState,
  shouldRunAutoUpdate,
  upgradeViaPackageManager,
  type CliAutoUpdateOptions,
} from './updater'

const tempDirs: string[] = []
const lockedDirsToRestore: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-updater-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (lockedDirsToRestore.length > 0) {
    const dir = lockedDirsToRestore.pop()
    if (dir && existsSync(dir)) {
      chmodSync(dir, 0o755)
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('semver utilities & constants', () => {
  it('uses 4h update TTL, 30m TUI poll cadence, and includes unknown in InstallChannelSchema', () => {
    expect(UPDATE_CHECK_INTERVAL_MS).toBe(4 * 60 * 60 * 1000)
    expect(TUI_UPDATE_POLL_INTERVAL_MS).toBe(30 * 60 * 1000)
    expect(InstallChannelSchema.parse('unknown')).toBe('unknown')
  })

  it('parses, normalizes, and compares semver versions including prereleases', () => {
    expect(normalizeVersion('v0.12.0')).toBe('0.12.0')
    expect(normalizeVersion('0.12.1-beta.2+build.9')).toBe('0.12.1-beta.2')
    expect(normalizeVersion('not-a-version')).toBeNull()
    expect(parseSemver('invalid')).toBeNull()

    expect(compareSemver('0.12.0', '0.12.0')).toBe(0)
    expect(compareSemver('0.13.0', '0.12.9')).toBeGreaterThan(0)
    expect(compareSemver('1.0.0', '0.99.99')).toBeGreaterThan(0)
    expect(compareSemver('0.13.0', '0.13.0-rc.1')).toBeGreaterThan(0)
    expect(compareSemver('0.13.0-rc.2', '0.13.0-rc.1')).toBeGreaterThan(0)
    expect(compareSemver('0.13.0-rc.1', '0.13.0-beta.9')).toBeGreaterThan(0)
    expect(compareSemver('0.13.0-1', '0.13.0-alpha')).toBeLessThan(0)
    expect(compareSemver('0.13.0-alpha.1', '0.13.0-alpha')).toBeGreaterThan(0)
    expect(() => compareSemver('bad', '0.12.0')).toThrow(/Invalid semver/)

    expect(isNewerVersion('0.13.0', '0.12.0')).toBe(true)
    expect(isNewerVersion('v0.12.1', '0.12.0')).toBe(true)
    expect(isNewerVersion('0.12.0', '0.12.0')).toBe(false)
    expect(isNewerVersion('0.11.9', '0.12.0')).toBe(false)
    expect(isNewerVersion(undefined, '0.12.0')).toBe(false)
    expect(isNewerVersion('bad', '0.12.0')).toBe(false)
  })
})

describe('detectInstallChannel', () => {
  it('detects standalone Bun compiled binaries and resolves symlinks', () => {
    const dir = makeTempDir()
    const realBin = join(dir, 'supersonic-real')
    const linkBin = join(dir, 'supersonic')
    writeFileSync(realBin, 'bin', { mode: 0o755 })
    symlinkSync(realBin, linkBin)

    const info = detectInstallChannel({
      execPath: linkBin,
      argv1: '/$bunfs/root/supersonic',
      env: {},
    })
    expect(info.channel).toBe('standalone')
    expect(info.packageManager).toBeNull()
    expect(info.binaryPath).toBe(statSync(realBin).isFile() ? info.binaryPath : null)
    expect(info.binaryPath).toContain('supersonic-real')
  })

  it('detects verified global npm, bun, and pnpm installs', () => {
    expect(
      detectInstallChannel({
        execPath: '/usr/local/bin/node',
        argv1: '/usr/local/lib/node_modules/@supersonic-hq/cli/dist/index.js',
        env: {},
      }),
    ).toEqual({ channel: 'npm', packageManager: 'npm', binaryPath: null })

    expect(
      detectInstallChannel({
        execPath: '/opt/homebrew/bin/node',
        argv1: '/opt/homebrew/lib/node_modules/@supersonic-hq/cli/dist/index.js',
        env: {},
      }),
    ).toEqual({ channel: 'npm', packageManager: 'npm', binaryPath: null })

    expect(
      detectInstallChannel({
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        argv1:
          'C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@supersonic-hq\\cli\\dist\\index.js',
        env: {},
      }),
    ).toEqual({ channel: 'npm', packageManager: 'npm', binaryPath: null })

    expect(
      detectInstallChannel({
        execPath: '/Users/dev/.bun/bin/bun',
        argv1: '/Users/dev/.bun/install/global/node_modules/@supersonic-hq/cli/dist/index.js',
        env: {},
      }),
    ).toEqual({ channel: 'bun', packageManager: 'bun', binaryPath: null })

    expect(
      detectInstallChannel({
        execPath: '/usr/local/bin/node',
        argv1:
          '/Users/dev/.local/share/pnpm/global/5/node_modules/@supersonic-hq/cli/dist/index.js',
        env: {},
      }),
    ).toEqual({ channel: 'pnpm', packageManager: 'pnpm', binaryPath: null })

    expect(
      detectInstallChannel({
        execPath: '/usr/local/bin/node',
        argv1: '/Users/dev/Library/pnpm/global/5/node_modules/@supersonic-hq/cli/dist/index.js',
        env: {},
      }),
    ).toEqual({ channel: 'pnpm', packageManager: 'pnpm', binaryPath: null })

    expect(
      detectInstallChannel({
        execPath: '/usr/local/bin/node',
        argv1: '/custom/pnpm-home/supersonic',
        env: { PNPM_HOME: '/custom/pnpm-home' },
      }),
    ).toEqual({ channel: 'pnpm', packageManager: 'pnpm', binaryPath: null })
  })

  it('classifies Homebrew, Nix, third-party shims (including XDG mise/shims), project-local node_modules, and ambiguous paths as unknown', () => {
    const unknownCases = [
      // Homebrew standalone & Cellar
      {
        execPath: '/opt/homebrew/Cellar/supersonic/0.54.0/bin/supersonic',
        argv1: '/$bunfs/root/supersonic',
        env: {},
      },
      {
        execPath: '/opt/homebrew/bin/supersonic',
        argv1: '/$bunfs/root/supersonic',
        env: {},
      },
      {
        execPath: '/usr/local/bin/node',
        argv1:
          '/opt/homebrew/Cellar/supersonic-cli/0.54.0/libexec/lib/node_modules/@supersonic-hq/cli/dist/index.js',
        env: {},
      },
      // Nix store & profile
      {
        execPath: '/nix/store/abc123-supersonic-0.54.0/bin/supersonic',
        argv1: '/$bunfs/root/supersonic',
        env: {},
      },
      {
        execPath: '/nix/store/xyz-node/bin/node',
        argv1: '/nix/store/abc-supersonic/lib/node_modules/@supersonic-hq/cli/dist/index.js',
        env: {},
      },
      // Third-party shims / Yarn / Volta / asdf / mise (both ~/.mise/shims and XDG ~/.local/share/mise/shims)
      {
        execPath: '/usr/local/bin/node',
        argv1: '/Users/dev/.volta/tools/image/packages/@supersonic-hq/cli/dist/index.js',
        env: {},
      },
      {
        execPath: '/usr/local/bin/node',
        argv1: '/Users/dev/.config/yarn/global/node_modules/@supersonic-hq/cli/dist/index.js',
        env: {},
      },
      {
        execPath: '/usr/local/bin/node',
        argv1: '/Users/dev/.asdf/shims/supersonic',
        env: {},
      },
      {
        execPath: '/Users/dev/.local/share/mise/shims/supersonic',
        argv1: '/$bunfs/root/supersonic',
        env: {},
      },
      {
        execPath: '/usr/local/bin/node',
        argv1: '/Users/dev/.local/share/mise/shims/supersonic',
        env: {},
      },
      // Project-local node_modules (npm, bun, pnpm)
      {
        execPath: '/usr/local/bin/node',
        argv1: '/Users/dev/my-app/node_modules/@supersonic-hq/cli/dist/index.js',
        env: {},
      },
      {
        execPath: '/Users/dev/.bun/bin/bun',
        argv1: '/Users/dev/my-app/node_modules/@supersonic-hq/cli/dist/index.js',
        env: {},
      },
      {
        execPath: '/usr/local/bin/node',
        argv1:
          '/Users/dev/my-app/node_modules/.pnpm/@supersonic-hq+cli@0.54.0/node_modules/@supersonic-hq/cli/dist/index.js',
        env: {},
      },
      // Unrecognized custom script paths (must NOT fall back to npm or bun)
      {
        execPath: '/usr/local/bin/node',
        argv1: '/opt/custom-tools/supersonic.js',
        env: {},
      },
      {
        execPath: '/Users/dev/.bun/bin/bun',
        argv1: '/opt/custom-tools/supersonic.js',
        env: {},
      },
    ]

    for (const c of unknownCases) {
      expect(detectInstallChannel(c)).toEqual({
        channel: 'unknown',
        packageManager: null,
        binaryPath: null,
      })
    }

    // Real project directory literally named `lib` containing package.json must also resolve to unknown
    const fakeRepo = join(makeTempDir(), 'lib')
    const localDist = join(fakeRepo, 'node_modules', '@supersonic-hq', 'cli', 'dist', 'index.js')
    mkdirSync(join(fakeRepo, 'node_modules', '@supersonic-hq', 'cli', 'dist'), { recursive: true })
    writeFileSync(join(fakeRepo, 'package.json'), '{"name":"lib"}\n')
    writeFileSync(localDist, '// local')
    expect(
      detectInstallChannel({
        execPath: '/usr/local/bin/node',
        argv1: localDist,
        env: {},
      }),
    ).toEqual({ channel: 'unknown', packageManager: null, binaryPath: null })
  })

  it('detects ephemeral npx/bunx/dlx and local dev checkouts or workspace symlinks', () => {
    expect(
      detectInstallChannel({
        execPath: '/usr/local/bin/node',
        argv1: '/Users/dev/.npm/_npx/12345/node_modules/.bin/supersonic',
        env: {},
      }).channel,
    ).toBe('ephemeral')

    expect(
      detectInstallChannel({
        execPath: '/Users/dev/.bun/bin/bun',
        argv1: '/tmp/bunx-501-@supersonic-hq/cli@latest/node_modules/.bin/supersonic',
        env: {},
      }).channel,
    ).toBe('ephemeral')

    expect(
      detectInstallChannel({
        execPath: '/usr/local/bin/node',
        argv1: '/usr/local/lib/node_modules/@supersonic-hq/cli/dist/index.js',
        env: { npm_command: 'exec' },
      }).channel,
    ).toBe('ephemeral')

    expect(
      detectInstallChannel({
        execPath: '/Users/dev/.asdf/installs/bun/1.4.5/bin/bun',
        argv1: '/Users/dev/supersonic-cli/packages/cli/src/index.ts',
        env: {},
      }).channel,
    ).toBe('dev')

    expect(
      detectInstallChannel({
        execPath: '/usr/local/bin/node',
        argv1: '/Users/dev/project/node_modules/.bin/supersonic',
        env: {},
        resolveRealPath: () => '/Users/dev/supersonic-cli/packages/cli/dist/index.js',
      }).channel,
    ).toBe('dev')
  })
})

describe('shouldRunAutoUpdate guards', () => {
  it('enforces strict machine-mode, opt-out, CLI_OTA_DISABLE, non-TTY, CI, and dev/ephemeral/unknown guards', () => {
    const base = {
      command: 'status',
      args: [] as string[],
      env: {},
      isStdoutTty: true,
      channel: 'standalone' as const,
    }

    expect(shouldRunAutoUpdate(base)).toBe(true)
    expect(shouldRunAutoUpdate({ ...base, command: 'mcp' })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, command: 'update' })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, command: '--help' })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, command: '--version' })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, command: undefined })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, args: ['--json'] })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, args: ['--once', '--json'] })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, args: ['--print-url'] })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, args: ['--help'] })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, env: { CI: '1' } })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, env: { CI: 'true' } })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, env: { CLI_OTA_DISABLE: '1' } })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, env: { SUPERSONIC_NO_AUTO_UPDATE: '1' } })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, env: { SUPERSONIC_NO_AUTO_UPDATE: 'true' } })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, isStdoutTty: false })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, channel: 'dev' })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, channel: 'ephemeral' })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, channel: 'unknown' })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, channel: 'npm' })).toBe(true)
    expect(shouldRunAutoUpdate({ ...base, channel: 'bun' })).toBe(true)
    expect(shouldRunAutoUpdate({ ...base, channel: 'pnpm' })).toBe(true)

    expect(isAutoUpdateDisabledByEnv({ SUPERSONIC_NO_AUTO_UPDATE: 'TRUE' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({ CLI_OTA_DISABLE: '1' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({ CLI_OTA_DISABLE: '0' })).toBe(false)
    expect(isAutoUpdateDisabledByEnv({ SUPERSONIC_NO_AUTO_UPDATE: '0' })).toBe(false)
  })
})

describe('cli-ota statePath, commit detection, passive notices, and skills cache', () => {
  it('persists skills update-state.json and fails open on corrupt JSON', () => {
    const cacheDir = makeTempDir()
    expect(loadUpdateState(cacheDir)).toEqual({})
    expect(isSkillsCheckDue({}, 1_000_000)).toBe(true)

    const t0 = Date.parse('2027-01-02T08:00:00.000Z')
    saveUpdateState(
      {
        skills_last_checked_at: new Date(t0).toISOString(),
        skills_latest_commit: 'abcdef1234567890',
      },
      cacheDir,
    )

    const loaded = loadUpdateState(cacheDir)
    expect(loaded.skills_latest_commit).toBe('abcdef1234567890')
    expect(isSkillsCheckDue(loaded, t0 + UPDATE_CHECK_INTERVAL_MS - 1_000)).toBe(false)
    expect(isSkillsCheckDue(loaded, t0 + UPDATE_CHECK_INTERVAL_MS)).toBe(true)

    writeFileSync(join(cacheDir, 'update-state.json'), '{not-valid-json')
    expect(loadUpdateState(cacheDir)).toEqual({})
  })

  it('reads cli-ota result.json statePath and resolves passive update notices across statuses and channels', () => {
    const dir = makeTempDir()
    const statePath = join(dir, 'result.json')
    expect(loadCliOtaState(undefined)).toBeNull()
    expect(loadCliOtaState(statePath)).toBeNull()

    writeFileSync(
      statePath,
      JSON.stringify({ checkedAt: Date.now(), status: 'updated', latestVersion: '0.55.0' }),
    )
    const updatedState = loadCliOtaState(statePath)
    expect(updatedState?.status).toBe('updated')

    for (const channel of ['standalone', 'npm', 'bun', 'pnpm'] as const) {
      expect(
        resolvePassiveUpdateNotice({ otaState: updatedState, currentVersion: '0.54.0', channel }),
      ).toEqual({ kind: 'staged', version: '0.55.0' })
      expect(
        resolvePassiveUpdateNotice({ otaState: updatedState, currentVersion: '0.55.0', channel }),
      ).toBeNull()
    }
    expect(
      resolvePassiveUpdateNotice({
        otaState: updatedState,
        currentVersion: '0.54.0',
        channel: 'unknown',
      }),
    ).toBeNull()

    const deferredState = {
      checkedAt: Date.now(),
      status: 'deferred' as const,
      latestVersion: '0.55.0',
      reason: 'sessions',
    }
    expect(
      resolvePassiveUpdateNotice({
        otaState: deferredState,
        currentVersion: '0.54.0',
        channel: 'standalone',
        platform: 'darwin',
      }),
    ).toEqual({ kind: 'available', version: '0.55.0' })

    // Windows standalone cannot self-update in place -> canSelfUpdate: false
    expect(
      resolvePassiveUpdateNotice({
        otaState: { checkedAt: Date.now(), status: 'manual', latestVersion: '0.55.0' },
        currentVersion: '0.54.0',
        channel: 'standalone',
        platform: 'win32',
      }),
    ).toEqual({ kind: 'available', version: '0.55.0', canSelfUpdate: false })

    // Error/current statuses emit no notice
    expect(
      resolvePassiveUpdateNotice({
        otaState: { checkedAt: Date.now(), status: 'error', latestVersion: '0.55.0' },
        currentVersion: '0.54.0',
        channel: 'standalone',
      }),
    ).toBeNull()

    // Corrupt result.json fails open
    writeFileSync(statePath, '{corrupt')
    expect(loadCliOtaState(statePath)).toBeNull()

    expect(formatCliUpdateNotice({ kind: 'staged', version: '0.55.0' }, '0.54.0')).toContain(
      'press U in supersonic tui',
    )
    expect(formatCliUpdateNotice({ kind: 'available', version: '0.55.0' }, '0.54.0')).toContain(
      'supersonic update',
    )
    expect(formatRunnerUpdateNotice({ kind: 'staged', version: '0.55.0' }, '0.54.0')).toContain(
      'Update ready: v0.55.0',
    )
    expect(formatRunnerUpdateNotice({ kind: 'available', version: '0.55.0' }, '0.54.0')).toContain(
      'Update available: v0.54.0 → v0.55.0',
    )
  })

  it('detects live cli-ota commit locks while ignoring dead PIDs', () => {
    const dir = makeTempDir()
    const statePath = join(dir, 'result.json')
    const workerDir = join(dir, 'worker')
    mkdirSync(workerDir, { recursive: true })

    expect(isCliOtaCommitInProgress(statePath)).toBe(false)

    // Active phase (not commit) -> false
    writeFileSync(join(workerDir, 'active-4242--launch-1-uuid'), '')
    expect(isCliOtaCommitInProgress(statePath, () => true)).toBe(false)

    // Commit phase with dead worker PID -> false
    writeFileSync(join(workerDir, 'commit-9999--launch-1-uuid'), '')
    expect(isCliOtaCommitInProgress(statePath, () => false)).toBe(false)

    // Commit phase with live worker PID -> true
    expect(isCliOtaCommitInProgress(statePath, (pid) => pid === 9999)).toBe(true)

    // Commit phase where worker died but detached package manager PID is still alive -> true
    writeFileSync(join(workerDir, 'commit-1111-2222-launch-1-uuid'), '')
    expect(isCliOtaCommitInProgress(statePath, (pid) => pid === 2222)).toBe(true)
  })

  it('detects installed plugins and builds refresh reminder without mutating files', () => {
    const homeDir = makeTempDir()
    expect(detectInstalledPlugins({ homeDir, env: {} })).toEqual([])
    expect(formatPluginRefreshReminder([])).toBeNull()

    mkdirSync(join(homeDir, '.config', 'herdr-app', 'mods', 'supersonic'), { recursive: true })
    mkdirSync(join(homeDir, '.local', 'share', 'supersonic', 'plugins', 'orca'), {
      recursive: true,
    })
    mkdirSync(join(homeDir, '.config', 'rex', 'plugins', 'supersonic', 'lua'), { recursive: true })

    const targets = detectInstalledPlugins({ homeDir, env: {} })
    expect(targets).toEqual(['herdr', 'orca', 'rex'])
    expect(formatPluginRefreshReminder(targets)).toContain(
      'supersonic setup herdr && supersonic setup orca && supersonic setup rex',
    )

    expect(getPackageManagerUpgradeSpec('npm', '0.55.0').displayCommand).toBe(
      'npm install -g @supersonic-hq/cli@0.55.0',
    )
  })

  it('executes package manager upgrades through upgradeViaPackageManager helper', async () => {
    const ran: Array<{ bin: string; args: readonly string[] }> = []
    const res = await upgradeViaPackageManager(
      'pnpm',
      async (bin, args) => {
        ran.push({ bin, args })
        return { ok: true, exitCode: 0, stdout: 'ok', stderr: '' }
      },
      '0.55.0',
    )
    expect(res.ok).toBe(true)
    expect(ran).toEqual([{ bin: 'pnpm', args: ['add', '-g', '@supersonic-hq/cli@0.55.0'] }])
  })
})

describe('enterCliAutoUpdate (cli-ota@0.2.0)', () => {
  it('always enters autoUpdate(), sets enabled/verifyArgs/allowPackageManager/publicKey accurately, and reads statePath + skills drift', async () => {
    const cacheDir = makeTempDir()
    const repoDir = makeTempDir()
    const binDir = makeTempDir()
    const binPath = join(binDir, 'supersonic')
    writeFileSync(binPath, '#!/bin/sh\necho "0.54.0"\n', { mode: 0o755 })

    // Pre-populate project skills lock & cached upstream commit for passive skills drift notice
    writeFileSync(
      join(repoDir, 'skills-lock.json'),
      JSON.stringify({
        skills: {
          supersonic: {
            source: OFFICIAL_SKILLS_SOURCE,
            commit: '1111111111111111111111111111111111111111',
          },
        },
      }),
    )
    saveUpdateState(
      {
        skills_last_checked_at: new Date().toISOString(),
        skills_latest_commit: '2222222222222222222222222222222222222222',
      },
      cacheDir,
    )

    const statePath = join(resolveOtaCacheDir(cacheDir), 'fake-id', 'result.json')
    mkdirSync(dirname(statePath), { recursive: true })
    writeFileSync(
      statePath,
      JSON.stringify({ checkedAt: Date.now(), status: 'updated', latestVersion: '0.55.0' }),
    )

    const { publicKey } = generateKeyPairSync('ed25519')
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' })

    const captured: CliAutoUpdateOptions[] = []
    const stubAutoUpdate = async (opts: CliAutoUpdateOptions) => {
      captured.push(opts)
      return { status: opts.enabled ? ('scheduled' as const) : ('skipped' as const), statePath }
    }

    // 1. Standalone interactive -> enabled: true, verifyArgs: ['--version'], publicKey forwarded, no allowPackageManager
    const standaloneRes = await enterCliAutoUpdate({
      command: 'status',
      args: [],
      cacheDir,
      cwd: repoDir,
      env: {},
      isStdoutTty: true,
      currentVersion: '0.54.0',
      execPath: binPath,
      argv1: '/$bunfs/root/supersonic',
      publicKey: publicPem,
      autoUpdateImpl: stubAutoUpdate,
    })
    expect(standaloneRes.allowed).toBe(true)
    expect(standaloneRes.notice).toEqual({ kind: 'staged', version: '0.55.0' })
    expect(standaloneRes.skillNotice?.projectOutdated).toBe(true)
    expect(captured[0]).toMatchObject({
      channel: 'standalone',
      enabled: true,
      intervalMs: UPDATE_CHECK_INTERVAL_MS,
      verifyArgs: [...STANDALONE_VERIFY_ARGS],
      publicKey: publicPem,
      cacheDir: resolveOtaCacheDir(cacheDir),
    })
    expect(captured[0]?.allowPackageManager).toBeUndefined()

    // 2. Quiet/machine invocation (mcp, --json, CI=1, CLI_OTA_DISABLE=1) -> STILL calls autoUpdate() with enabled: false
    const mcpRes = await enterCliAutoUpdate({
      command: 'mcp',
      args: [],
      cacheDir,
      cwd: repoDir,
      env: {},
      isStdoutTty: true,
      currentVersion: '0.54.0',
      execPath: binPath,
      argv1: '/$bunfs/root/supersonic',
      autoUpdateImpl: stubAutoUpdate,
    })
    expect(mcpRes.allowed).toBe(false)
    expect(mcpRes.notice).toBeNull()
    expect(mcpRes.skillNotice).toBeNull()
    expect(captured[1]).toMatchObject({
      channel: 'standalone',
      enabled: false,
      verifyArgs: [...STANDALONE_VERIFY_ARGS],
      publicKey: SUPERSONIC_OTA_PUBLIC_KEY,
    })

    // 3. Verified global npm/bun/pnpm -> allowPackageManager: true, no verifyArgs
    for (const [execPath, argv1, expectedChannel] of [
      [
        '/usr/local/bin/node',
        '/usr/local/lib/node_modules/@supersonic-hq/cli/dist/index.js',
        'npm',
      ],
      [
        '/Users/dev/.bun/bin/bun',
        '/Users/dev/.bun/install/global/node_modules/@supersonic-hq/cli/dist/index.js',
        'bun',
      ],
      [
        '/usr/local/bin/node',
        '/Users/dev/.local/share/pnpm/global/5/node_modules/@supersonic-hq/cli/dist/index.js',
        'pnpm',
      ],
    ] as const) {
      captured.length = 0
      const res = await enterCliAutoUpdate({
        command: 'tui',
        args: [],
        cacheDir,
        env: {},
        isStdoutTty: true,
        currentVersion: '0.54.0',
        execPath,
        argv1,
        autoUpdateImpl: stubAutoUpdate,
      })
      expect(res.allowed).toBe(true)
      expect(captured[0]).toMatchObject({
        channel: expectedChannel,
        enabled: true,
        allowPackageManager: true,
      })
      expect(captured[0]?.verifyArgs).toBeUndefined()
    }

    // 4. Unknown / dev / ephemeral -> NEVER sets allowPackageManager: true
    for (const [execPath, argv1, expectedChannel] of [
      ['/opt/homebrew/bin/supersonic', '/$bunfs/root/supersonic', 'unknown'],
      ['/Users/dev/.asdf/installs/bun/1.4.5/bin/bun', '/repo/packages/cli/src/index.ts', 'dev'],
      ['/usr/local/bin/node', '/Users/dev/.npm/_npx/123/node_modules/.bin/supersonic', 'ephemeral'],
    ] as const) {
      captured.length = 0
      const res = await enterCliAutoUpdate({
        command: 'tui',
        args: [],
        cacheDir,
        env: {},
        isStdoutTty: true,
        currentVersion: '0.54.0',
        execPath,
        argv1,
        autoUpdateImpl: stubAutoUpdate,
      })
      expect(res.allowed).toBe(false)
      expect(captured[0]?.channel).toBe(expectedChannel)
      expect(captured[0]?.enabled).toBe(false)
      expect(captured[0]?.allowPackageManager).toBeUndefined()
    }
  })

  it('exercises real cli-ota@0.2.0 session registration and CLI_OTA_BUSY admission error under private cacheDir', async () => {
    const cacheDir = makeTempDir()
    const binDir = makeTempDir()
    const binPath = join(binDir, 'supersonic')
    writeFileSync(binPath, '#!/bin/sh\necho "0.54.0"\n', { mode: 0o755 })

    // Real cli-ota autoUpdate with enabled: false registers a session-<pid>-* lease under cacheDir/cli-ota/<id>/
    const res = await enterCliAutoUpdate({
      command: 'mcp',
      args: [],
      cacheDir,
      env: {},
      isStdoutTty: false,
      currentVersion: '0.54.0',
      execPath: binPath,
      argv1: '/$bunfs/root/supersonic',
    })
    expect(res.allowed).toBe(false)
    expect(res.autoUpdateResult.status).toBe('skipped')
    expect(res.statePath).toBeTruthy()

    const installDir = dirname(res.statePath!)
    expect(
      readdirSync(installDir).some((entry) => entry.startsWith(`session-${String(process.pid)}-`)),
    ).toBe(true)

    // Simulate an active worker in the commit phase -> real cli-ota throws CLI_OTA_BUSY
    const workerDir = join(installDir, 'worker')
    mkdirSync(workerDir, { recursive: true })
    writeFileSync(
      join(
        workerDir,
        `commit-${String(process.pid)}--launch-${String(process.pid)}-00000000-0000-0000-0000-000000000000`,
      ),
      '',
    )

    let caught: unknown
    try {
      await enterCliAutoUpdate({
        command: 'status',
        args: [],
        cacheDir,
        env: {},
        isStdoutTty: true,
        currentVersion: '0.54.0',
        execPath: binPath,
        argv1: '/$bunfs/root/supersonic',
      })
    } catch (err) {
      caught = err
    }
    expect(isCliOtaBusyError(caught)).toBe(true)
    expect(
      typeof caught === 'object' &&
        caught !== null &&
        'code' in caught &&
        caught.code === CLI_OTA_BUSY_CODE,
    ).toBe(true)
  })
})
