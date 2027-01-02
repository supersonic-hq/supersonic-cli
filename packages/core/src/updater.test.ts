import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  OFFICIAL_SKILLS_SOURCE,
  SKILLS_UPSTREAM_COMMIT_URL,
  formatSkillDriftNotice,
} from './skills-updater'
import { createTestServer } from './testing/msw'
import {
  GITHUB_RELEASES_DOWNLOAD_BASE,
  GITHUB_RELEASES_LATEST_URL,
  InstallChannelSchema,
  TUI_UPDATE_POLL_INTERVAL_MS,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_LOCK_STALE_MS,
  acquireUpdateLock,
  compareSemver,
  defaultBackgroundUpdateSpawner,
  detectInstallChannel,
  detectInstalledPlugins,
  formatCliUpdateNotice,
  formatPluginRefreshReminder,
  formatRunnerUpdateNotice,
  getPackageManagerUpgradeSpec,
  isAutoUpdateDisabledByEnv,
  isNewerVersion,
  isSkillsCheckDue,
  isUpdateCheckDue,
  loadUpdateState,
  maybeScheduleAutoUpdate,
  normalizeVersion,
  parseSemver,
  resolvePassiveUpdateNotice,
  runBackgroundUpdateWorker,
  saveUpdateState,
  shouldRunAutoUpdate,
  upgradeViaPackageManager,
  type BackgroundUpdateSpawnSpec,
} from './updater'

const server = createTestServer()
const tempDirs: string[] = []
const lockedDirsToRestore: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-updater-'))
  tempDirs.push(dir)
  return dir
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex').toLowerCase()
}

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' })
})

afterEach(() => {
  server.resetHandlers()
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

afterAll(() => {
  server.close()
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

  it('classifies Homebrew, Nix, third-party shims, project-local node_modules, and ambiguous paths as unknown', () => {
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
      // Third-party shims / Yarn / Volta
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
  it('enforces strict machine-mode, opt-out, non-TTY, CI, and dev/ephemeral/unknown guards', () => {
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
    expect(shouldRunAutoUpdate({ ...base, env: { CI: '1' } })).toBe(false)
    expect(shouldRunAutoUpdate({ ...base, env: { CI: 'true' } })).toBe(false)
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
    expect(isAutoUpdateDisabledByEnv({ SUPERSONIC_NO_AUTO_UPDATE: '0' })).toBe(false)
  })
})

describe('update state cache and lockfile', () => {
  it('persists update-state.json with 4h TTL and fails open on corrupt JSON', () => {
    const configDir = makeTempDir()
    expect(loadUpdateState(configDir)).toEqual({})
    expect(isUpdateCheckDue({}, 1_000_000)).toBe(true)

    const t0 = Date.parse('2026-12-21T08:00:00.000Z')
    saveUpdateState(
      {
        last_checked_at: new Date(t0).toISOString(),
        latest_version: '0.13.0',
        staged_version: '0.13.0',
        channel: 'standalone',
      },
      configDir,
    )

    const loaded = loadUpdateState(configDir)
    expect(loaded.latest_version).toBe('0.13.0')
    expect(loaded.staged_version).toBe('0.13.0')
    expect(isUpdateCheckDue(loaded, t0 + UPDATE_CHECK_INTERVAL_MS - 1_000)).toBe(false)
    expect(isUpdateCheckDue(loaded, t0 + UPDATE_CHECK_INTERVAL_MS)).toBe(true)

    writeFileSync(join(configDir, 'update-state.json'), '{not-valid-json')
    expect(loadUpdateState(configDir)).toEqual({})
  })

  it('prevents concurrent lock acquisition and recovers stale or dead-PID locks', () => {
    const configDir = makeTempDir()
    const t0 = Date.parse('2026-12-21T08:00:00.000Z')

    const lock1 = acquireUpdateLock(configDir, {
      nowMs: t0,
      pid: 4242,
      isPidAlive: () => true,
    })
    expect(lock1).not.toBeNull()

    const lock2 = acquireUpdateLock(configDir, {
      nowMs: t0 + 10_000,
      pid: 4243,
      isPidAlive: (pid) => pid === 4242,
    })
    expect(lock2).toBeNull()

    const lock3 = acquireUpdateLock(configDir, {
      nowMs: t0 + 10_000,
      pid: 4243,
      isPidAlive: () => false,
    })
    expect(lock3).not.toBeNull()

    const lock4 = acquireUpdateLock(configDir, {
      nowMs: t0 + UPDATE_LOCK_STALE_MS + 60_000,
      pid: 4244,
      isPidAlive: () => true,
    })
    expect(lock4).not.toBeNull()
    lock4?.release()
    expect(existsSync(join(configDir, 'update.lock'))).toBe(false)
  })
})

describe('background OTA worker lifecycle & passive notices', () => {
  it('runs exact upgrade commands for bun, pnpm, and npm with failure fallback', async () => {
    expect(getPackageManagerUpgradeSpec('bun').displayCommand).toBe(
      'bun add -g @supersonic-hq/cli@latest',
    )
    expect(getPackageManagerUpgradeSpec('pnpm').displayCommand).toBe(
      'pnpm add -g @supersonic-hq/cli@latest',
    )
    expect(getPackageManagerUpgradeSpec('npm').displayCommand).toBe(
      'npm install -g @supersonic-hq/cli@latest',
    )

    const calls: Array<{ bin: string; args: readonly string[] }> = []
    const ok = await upgradeViaPackageManager(
      'pnpm',
      async (bin, args) => {
        calls.push({ bin, args })
        return { ok: true, exitCode: 0, stdout: 'upgraded', stderr: '' }
      },
      '0.55.0',
    )
    expect(ok.ok).toBe(true)
    expect(calls).toEqual([{ bin: 'pnpm', args: ['add', '-g', '@supersonic-hq/cli@0.55.0'] }])

    const fail = await upgradeViaPackageManager('npm', async () => ({
      ok: false,
      exitCode: 1,
      stdout: '',
      stderr: 'EACCES',
    }))
    expect(fail.ok).toBe(false)
    expect(fail.spec.displayCommand).toBe('npm install -g @supersonic-hq/cli@latest')
  })

  it('detects installed Herdr, Orca, and Rex host plugins without mutating them', () => {
    const home = makeTempDir()
    const configHome = join(home, '.config')
    const dataHome = join(home, '.local', 'share')
    const env: NodeJS.ProcessEnv = {
      XDG_CONFIG_HOME: configHome,
      XDG_DATA_HOME: dataHome,
    }

    expect(detectInstalledPlugins({ homeDir: home, env })).toEqual([])
    expect(formatPluginRefreshReminder([])).toBeNull()

    mkdirSync(join(configHome, 'herdr-app', 'mods', 'supersonic'), { recursive: true })
    mkdirSync(join(dataHome, 'supersonic', 'plugins', 'orca'), { recursive: true })
    mkdirSync(join(configHome, 'rex', 'plugins', 'supersonic', 'lua'), { recursive: true })

    const detected = detectInstalledPlugins({ homeDir: home, env })
    expect(detected).toEqual(['herdr', 'orca', 'rex'])
    expect(formatPluginRefreshReminder(detected)).toBe(
      'Detected installed host plugins (herdr, orca, rex); refresh if needed: supersonic setup herdr && supersonic setup orca && supersonic setup rex',
    )
  })

  it('resolves staged notices for both standalone and global npm/bun/pnpm channels', () => {
    const state = {
      latest_version: '0.55.0',
      staged_version: '0.55.0',
    }
    for (const channel of ['standalone', 'npm', 'bun', 'pnpm'] as const) {
      expect(resolvePassiveUpdateNotice({ state, currentVersion: '0.54.0', channel })).toEqual({
        kind: 'staged',
        version: '0.55.0',
      })
      expect(resolvePassiveUpdateNotice({ state, currentVersion: '0.55.0', channel })).toBeNull()
    }
    for (const channel of ['dev', 'ephemeral', 'unknown'] as const) {
      expect(resolvePassiveUpdateNotice({ state, currentVersion: '0.54.0', channel })).toBeNull()
    }
  })

  it('schedules detached background checks when stale (4h TTL), swaps standalone binary via cli-ota, and formats notices', async () => {
    const configDir = makeTempDir()
    const binDir = makeTempDir()
    const binPath = join(binDir, 'supersonic')
    writeFileSync(binPath, 'v0.12.0-bin', { mode: 0o755 })

    const spawned: BackgroundUpdateSpawnSpec[] = []
    const t0 = Date.parse('2026-12-21T08:00:00.000Z')

    const sched = maybeScheduleAutoUpdate({
      command: 'status',
      args: [],
      cacheDir: configDir,
      env: {},
      isStdoutTty: true,
      currentVersion: '0.12.0',
      execPath: binPath,
      argv1: '/$bunfs/root/supersonic',
      nowMs: t0,
      spawnBackground: (spec) => {
        spawned.push(spec)
      },
    })
    expect(sched.allowed).toBe(true)
    expect(sched.spawned).toBe(true)
    expect(sched.notice).toBeNull()
    expect(spawned).toHaveLength(1)
    expect(spawned[0]?.command).toBe(realpathSync(binPath))
    expect(spawned[0]?.args).toEqual(['update', '--background'])
    expect(spawned[0]?.env['SUPERSONIC_CACHE_DIR']).toBe(configDir)

    const newBin = Buffer.from('#!/bin/sh\necho "v0.13.0-bin"\n', 'utf8')
    const hash = sha256(newBin)
    server.use(
      http.head(
        GITHUB_RELEASES_LATEST_URL,
        () =>
          new HttpResponse(null, {
            status: 302,
            headers: {
              location: 'https://github.com/supersonic-hq/supersonic-cli/releases/tag/v0.13.0',
            },
          }),
      ),
      http.get(`${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/SHA256SUMS.txt`, () =>
        HttpResponse.text(`${hash}  supersonic-darwin-arm64\n`),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/supersonic-darwin-arm64`,
        () => new HttpResponse(newBin, { status: 200 }),
      ),
    )

    const workerRes = await runBackgroundUpdateWorker({
      cacheDir: configDir,
      env: {},
      platform: 'darwin',
      arch: 'arm64',
      currentVersion: '0.12.0',
      execPath: binPath,
      argv1: '/$bunfs/root/supersonic',
      nowMs: t0,
      pid: 31337,
    })
    expect(workerRes).toEqual({
      skipped: false,
      latestVersion: '0.13.0',
      stagedVersion: '0.13.0',
    })
    expect(readFileSync(binPath).equals(newBin)).toBe(true)

    // Subsequent launch within 4h does NOT spawn again, and exposes staged notice
    const sched2 = maybeScheduleAutoUpdate({
      command: 'tui',
      args: [],
      cacheDir: configDir,
      env: {},
      isStdoutTty: true,
      currentVersion: '0.12.0',
      execPath: binPath,
      argv1: '/$bunfs/root/supersonic',
      nowMs: t0 + UPDATE_CHECK_INTERVAL_MS - 1_000,
      spawnBackground: (spec) => {
        spawned.push(spec)
      },
    })
    expect(sched2.spawned).toBe(false)
    expect(sched2.notice).toEqual({ kind: 'staged', version: '0.13.0' })
    expect(formatCliUpdateNotice(sched2.notice!, '0.12.0')).toContain('v0.13.0 staged')
    expect(formatRunnerUpdateNotice(sched2.notice!, '0.12.0')).toContain('restart supersonic tui')

    // After 4h TTL elapses, schedules again
    const sched3 = maybeScheduleAutoUpdate({
      command: 'tui',
      args: [],
      cacheDir: configDir,
      env: {},
      isStdoutTty: true,
      currentVersion: '0.12.0',
      execPath: binPath,
      argv1: '/$bunfs/root/supersonic',
      nowMs: t0 + UPDATE_CHECK_INTERVAL_MS,
      spawnBackground: (spec) => {
        spawned.push(spec)
      },
    })
    expect(sched3.spawned).toBe(true)

    // Once running v0.13.0, passive notice automatically clears
    expect(
      resolvePassiveUpdateNotice({
        state: loadUpdateState(configDir),
        currentVersion: '0.13.0',
        channel: 'standalone',
      }),
    ).toBeNull()
  })

  it('preserves staged_version on status=current after 4h rollover so open older TUIs keep U reload active', async () => {
    const t0 = Date.parse('2026-12-21T08:00:00.000Z')
    const t4h = t0 + UPDATE_CHECK_INTERVAL_MS

    // 1. Standalone channel: v0.54.0 stages v0.55.0; 4h later, open v0.54.0 TUI spawns updated v0.55.0 binary on disk
    const standaloneCacheDir = makeTempDir()
    const binDir = makeTempDir()
    const binPath = join(binDir, 'supersonic')
    writeFileSync(binPath, 'v0.54.0-bin', { mode: 0o755 })
    const newBin = Buffer.from('#!/bin/sh\necho "v0.55.0-bin"\n', 'utf8')
    const hash = sha256(newBin)

    server.use(
      http.head(
        GITHUB_RELEASES_LATEST_URL,
        () =>
          new HttpResponse(null, {
            status: 302,
            headers: {
              location: 'https://github.com/supersonic-hq/supersonic-cli/releases/tag/v0.55.0',
            },
          }),
      ),
      http.get(`${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt`, () =>
        HttpResponse.text(`${hash}  supersonic-darwin-arm64\n`),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/supersonic-darwin-arm64`,
        () => new HttpResponse(newBin, { status: 200 }),
      ),
    )

    const initialStandalone = await runBackgroundUpdateWorker({
      cacheDir: standaloneCacheDir,
      env: {},
      platform: 'darwin',
      arch: 'arm64',
      currentVersion: '0.54.0',
      execPath: binPath,
      argv1: '/$bunfs/root/supersonic',
      nowMs: t0,
    })
    expect(initialStandalone.stagedVersion).toBe('0.55.0')

    // 4h later: spawned worker is the updated v0.55.0 executable on disk -> status === 'current'
    const rolloverStandalone = await runBackgroundUpdateWorker({
      cacheDir: standaloneCacheDir,
      env: {},
      platform: 'darwin',
      arch: 'arm64',
      currentVersion: '0.55.0',
      execPath: binPath,
      argv1: '/$bunfs/root/supersonic',
      nowMs: t4h,
    })
    expect(rolloverStandalone).toEqual({
      skipped: false,
      latestVersion: '0.55.0',
      stagedVersion: '0.55.0',
    })

    const standaloneState = loadUpdateState(standaloneCacheDir)
    expect(standaloneState.staged_version).toBe('0.55.0')
    // Open older v0.54.0 TUI still sees 'staged' (U reload remains enabled)
    expect(
      resolvePassiveUpdateNotice({
        state: standaloneState,
        currentVersion: '0.54.0',
        channel: 'standalone',
      }),
    ).toEqual({ kind: 'staged', version: '0.55.0' })
    // Newly launched v0.55.0 process sees no notice
    expect(
      resolvePassiveUpdateNotice({
        state: standaloneState,
        currentVersion: '0.55.0',
        channel: 'standalone',
      }),
    ).toBeNull()

    // 2. Global npm channel: v0.54.0 stages v0.55.0; 4h later, updated v0.55.0 CLI sees status === 'current'
    const npmCacheDir = makeTempDir()
    server.use(
      http.get('https://registry.npmjs.org/@supersonic-hq%2Fcli/latest', () =>
        HttpResponse.json({ name: '@supersonic-hq/cli', version: '0.55.0' }),
      ),
    )

    const initialNpm = await runBackgroundUpdateWorker({
      cacheDir: npmCacheDir,
      env: {},
      currentVersion: '0.54.0',
      execPath: '/usr/local/bin/node',
      argv1: '/usr/local/lib/node_modules/@supersonic-hq/cli/dist/index.js',
      nowMs: t0,
      runPackageManagerCommand: async () => ({ ok: true, exitCode: 0, stdout: 'ok', stderr: '' }),
    })
    expect(initialNpm.stagedVersion).toBe('0.55.0')

    const rolloverNpm = await runBackgroundUpdateWorker({
      cacheDir: npmCacheDir,
      env: {},
      currentVersion: '0.55.0',
      execPath: '/usr/local/bin/node',
      argv1: '/usr/local/lib/node_modules/@supersonic-hq/cli/dist/index.js',
      nowMs: t4h,
    })
    expect(rolloverNpm).toEqual({
      skipped: false,
      latestVersion: '0.55.0',
      stagedVersion: '0.55.0',
    })

    const npmState = loadUpdateState(npmCacheDir)
    expect(npmState.staged_version).toBe('0.55.0')
    expect(
      resolvePassiveUpdateNotice({
        state: npmState,
        currentVersion: '0.54.0',
        channel: 'npm',
      }),
    ).toEqual({ kind: 'staged', version: '0.55.0' })
    expect(
      resolvePassiveUpdateNotice({
        state: npmState,
        currentVersion: '0.55.0',
        channel: 'npm',
      }),
    ).toBeNull()
  })

  it('handles unwritable binary dir and EEXIST .ota.tmp in background worker without deleting .ota.tmp', async () => {
    const t0 = Date.parse('2026-12-21T08:00:00.000Z')
    server.use(
      http.head(
        GITHUB_RELEASES_LATEST_URL,
        () =>
          new HttpResponse(null, {
            status: 302,
            headers: {
              location: 'https://github.com/supersonic-hq/supersonic-cli/releases/tag/v0.55.0',
            },
          }),
      ),
    )

    // Case 1: Leftover <binaryPath>.ota.tmp -> preserve .ota.tmp + record hint + latest_version
    const cacheDir1 = makeTempDir()
    const binDir1 = makeTempDir()
    const binPath1 = join(binDir1, 'supersonic')
    writeFileSync(binPath1, 'v0.54.0-bin', { mode: 0o755 })
    const otaTmp = `${realpathSync(binPath1)}.ota.tmp`
    writeFileSync(otaTmp, 'partial-crash-file', { mode: 0o600 })

    const eexistRes = await runBackgroundUpdateWorker({
      cacheDir: cacheDir1,
      env: {},
      platform: 'darwin',
      arch: 'arm64',
      currentVersion: '0.54.0',
      execPath: binPath1,
      argv1: '/$bunfs/root/supersonic',
      nowMs: t0,
    })
    expect(eexistRes.skipped).toBe(false)
    expect(eexistRes.latestVersion).toBe('0.55.0')
    expect(eexistRes.stagedVersion).toBeUndefined()
    expect(readFileSync(otaTmp, 'utf8')).toBe('partial-crash-file')
    const state1 = loadUpdateState(cacheDir1)
    expect(state1.last_error).toContain('.ota.tmp')
    expect(state1.staged_version).toBeUndefined()
    expect(
      resolvePassiveUpdateNotice({
        state: state1,
        currentVersion: '0.54.0',
        channel: 'standalone',
      }),
    ).toEqual({ kind: 'available', version: '0.55.0' })

    // Case 2: Unwritable directory -> fallback to available notice without throwing
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const cacheDir2 = makeTempDir()
      const binDir2 = makeTempDir()
      const binPath2 = join(binDir2, 'supersonic')
      writeFileSync(binPath2, 'v0.54.0-bin', { mode: 0o755 })
      chmodSync(binDir2, 0o555)
      lockedDirsToRestore.push(binDir2)

      const unwritableRes = await runBackgroundUpdateWorker({
        cacheDir: cacheDir2,
        env: {},
        platform: 'darwin',
        arch: 'arm64',
        currentVersion: '0.54.0',
        execPath: binPath2,
        argv1: '/$bunfs/root/supersonic',
        nowMs: t0,
      })
      expect(unwritableRes.skipped).toBe(false)
      expect(unwritableRes.latestVersion).toBe('0.55.0')
      expect(unwritableRes.stagedVersion).toBeUndefined()
      const state2 = loadUpdateState(cacheDir2)
      expect(state2.last_error).toContain('Cannot write to')
      expect(
        resolvePassiveUpdateNotice({
          state: state2,
          currentVersion: '0.54.0',
          channel: 'standalone',
        }),
      ).toEqual({ kind: 'available', version: '0.55.0' })
    }
  })

  it('auto-updates verified global npm, bun, and pnpm installs in background worker and falls back on error', async () => {
    const t0 = Date.parse('2026-12-21T08:00:00.000Z')
    server.use(
      http.get('https://registry.npmjs.org/@supersonic-hq%2Fcli/latest', () =>
        HttpResponse.json({ name: '@supersonic-hq/cli', version: '0.55.0' }),
      ),
    )

    const cases = [
      {
        channel: 'npm' as const,
        execPath: '/usr/local/bin/node',
        argv1: '/usr/local/lib/node_modules/@supersonic-hq/cli/dist/index.js',
        expectedBin: 'npm',
        expectedArgs: ['install', '-g', '@supersonic-hq/cli@0.55.0'],
      },
      {
        channel: 'bun' as const,
        execPath: '/Users/dev/.bun/bin/bun',
        argv1: '/Users/dev/.bun/install/global/node_modules/@supersonic-hq/cli/dist/index.js',
        expectedBin: 'bun',
        expectedArgs: ['add', '-g', '@supersonic-hq/cli@0.55.0'],
      },
      {
        channel: 'pnpm' as const,
        execPath: '/usr/local/bin/node',
        argv1:
          '/Users/dev/.local/share/pnpm/global/5/node_modules/@supersonic-hq/cli/dist/index.js',
        expectedBin: 'pnpm',
        expectedArgs: ['add', '-g', '@supersonic-hq/cli@0.55.0'],
      },
    ]

    for (const c of cases) {
      const cacheDir = makeTempDir()
      const ran: Array<{ bin: string; args: readonly string[] }> = []
      const res = await runBackgroundUpdateWorker({
        cacheDir,
        env: {},
        currentVersion: '0.54.0',
        execPath: c.execPath,
        argv1: c.argv1,
        nowMs: t0,
        runPackageManagerCommand: async (bin, args) => {
          ran.push({ bin, args })
          return { ok: true, exitCode: 0, stdout: 'ok', stderr: '' }
        },
      })
      expect(res).toEqual({
        skipped: false,
        latestVersion: '0.55.0',
        stagedVersion: '0.55.0',
      })
      expect(ran).toEqual([{ bin: c.expectedBin, args: c.expectedArgs }])
      const state = loadUpdateState(cacheDir)
      expect(state.staged_version).toBe('0.55.0')
      expect(state.last_error).toBeUndefined()
      expect(
        resolvePassiveUpdateNotice({ state, currentVersion: '0.54.0', channel: c.channel }),
      ).toEqual({ kind: 'staged', version: '0.55.0' })
    }

    // Failure / permission error falls back to `available` notice with `last_error`
    const failCache = makeTempDir()
    const failRes = await runBackgroundUpdateWorker({
      cacheDir: failCache,
      env: {},
      currentVersion: '0.54.0',
      execPath: '/usr/local/bin/node',
      argv1: '/usr/local/lib/node_modules/@supersonic-hq/cli/dist/index.js',
      nowMs: t0,
      runPackageManagerCommand: async () => ({
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr: 'EACCES: permission denied',
      }),
    })
    expect(failRes).toEqual({
      skipped: false,
      latestVersion: '0.55.0',
    })
    const failState = loadUpdateState(failCache)
    expect(failState.staged_version).toBeUndefined()
    expect(failState.last_error).toContain('EACCES')
    expect(
      resolvePassiveUpdateNotice({ state: failState, currentVersion: '0.54.0', channel: 'npm' }),
    ).toEqual({ kind: 'available', version: '0.55.0' })

    // Unknown / CI / opt-out channels skip cleanly without mutating
    expect(
      await runBackgroundUpdateWorker({
        cacheDir: makeTempDir(),
        env: {},
        currentVersion: '0.54.0',
        execPath: '/opt/homebrew/bin/supersonic',
        argv1: '/$bunfs/root/supersonic',
        nowMs: t0,
      }),
    ).toEqual({ skipped: true, reason: 'unknown' })

    expect(
      await runBackgroundUpdateWorker({
        cacheDir: makeTempDir(),
        env: { SUPERSONIC_NO_AUTO_UPDATE: '1' },
        currentVersion: '0.54.0',
        execPath: '/usr/local/bin/node',
        argv1: '/usr/local/lib/node_modules/@supersonic-hq/cli/dist/index.js',
        nowMs: t0,
      }),
    ).toEqual({ skipped: true, reason: 'disabled' })

    expect(
      await runBackgroundUpdateWorker({
        cacheDir: makeTempDir(),
        env: { CI: 'true' },
        currentVersion: '0.54.0',
        execPath: '/usr/local/bin/node',
        argv1: '/usr/local/lib/node_modules/@supersonic-hq/cli/dist/index.js',
        nowMs: t0,
      }),
    ).toEqual({ skipped: true, reason: 'disabled' })
  })

  it('suppresses async ENOENT errors in defaultBackgroundUpdateSpawner without crashing', async () => {
    const missingBin = join(makeTempDir(), 'nonexistent-supersonic-binary')
    const uncaught: Error[] = []
    const onUncaught = (err: Error): void => {
      uncaught.push(err)
    }
    process.on('uncaughtException', onUncaught)
    try {
      expect(() => {
        defaultBackgroundUpdateSpawner({
          command: missingBin,
          args: ['update', '--background'],
          env: {},
        })
      }).not.toThrow()

      await new Promise((resolveTimer) => setTimeout(resolveTimer, 150))
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', onUncaught)
    }
  })

  it('tracks 4h skill drift cadence in background worker without ever mutating project or global skills', async () => {
    const cacheDir = makeTempDir()
    const repoDir = makeTempDir()
    const homeDir = makeTempDir()
    const oldCommit = '618dec4a65aa31859a5dc5b1aa8ac039c05ea0c6'
    const newCommit = 'f0e1d2c3b4a5968778695a4b3c2d1e0f9a8b7c6d'

    mkdirSync(join(repoDir, '.agents', 'skills', 'supersonic'), { recursive: true })
    const skillMdPath = join(repoDir, '.agents', 'skills', 'supersonic', 'SKILL.md')
    writeFileSync(skillMdPath, '# Tracked Skill\n', 'utf8')
    const lockPath = join(repoDir, 'skills-lock.json')
    const lockContent = `${JSON.stringify(
      {
        version: 2,
        skills: {
          supersonic: {
            commit: oldCommit,
            source: OFFICIAL_SKILLS_SOURCE,
            sourceType: 'github',
          },
        },
      },
      null,
      2,
    )}\n`
    writeFileSync(lockPath, lockContent, 'utf8')

    const t0 = Date.parse('2026-12-24T05:00:00.000Z')
    expect(isSkillsCheckDue({}, t0)).toBe(true)

    server.use(
      http.get('https://registry.npmjs.org/@supersonic-hq%2Fcli/latest', () =>
        HttpResponse.json({ name: '@supersonic-hq/cli', version: '0.12.0' }),
      ),
      http.get(SKILLS_UPSTREAM_COMMIT_URL, () => HttpResponse.json({ sha: newCommit })),
    )

    const workerRes = await runBackgroundUpdateWorker({
      cacheDir,
      cwd: repoDir,
      homeDir,
      env: {},
      currentVersion: '0.12.0',
      execPath: '/usr/local/bin/node',
      argv1: '/usr/local/lib/node_modules/@supersonic-hq/cli/dist/index.js',
      nowMs: t0,
    })

    expect(workerRes).toEqual({
      skipped: false,
      latestVersion: '0.12.0',
      skillsLatestCommit: newCommit,
    })

    // Git-tracked project files are NEVER mutated by background cadence
    expect(readFileSync(lockPath, 'utf8')).toBe(lockContent)
    expect(readFileSync(skillMdPath, 'utf8')).toBe('# Tracked Skill\n')

    const state = loadUpdateState(cacheDir)
    expect(state.skills_latest_commit).toBe(newCommit)
    expect(isSkillsCheckDue(state, t0 + 60_000)).toBe(false)
    expect(isSkillsCheckDue(state, t0 + UPDATE_CHECK_INTERVAL_MS)).toBe(true)

    // Interactive TTY surfaces passive skill drift notice without spawning again within 4h
    const spawned: BackgroundUpdateSpawnSpec[] = []
    const sched = maybeScheduleAutoUpdate({
      command: 'status',
      args: [],
      cacheDir,
      cwd: repoDir,
      homeDir,
      env: {},
      isStdoutTty: true,
      currentVersion: '0.12.0',
      execPath: '/usr/local/bin/node',
      argv1: '/usr/local/lib/node_modules/@supersonic-hq/cli/dist/index.js',
      nowMs: t0 + 60_000,
      spawnBackground: (spec) => {
        spawned.push(spec)
      },
    })
    expect(sched.allowed).toBe(true)
    expect(sched.spawned).toBe(false)
    expect(sched.skillNotice).not.toBeNull()
    expect(formatSkillDriftNotice(sched.skillNotice!)).toBe(
      'Supersonic skills update available — run supersonic update --skills',
    )

    // Machine modes suppress passive skill drift notice
    for (const suppressedOpts of [
      { args: ['--json'], env: {}, isStdoutTty: true },
      { args: [], env: { CI: '1' }, isStdoutTty: true },
      { args: [], env: { SUPERSONIC_NO_AUTO_UPDATE: '1' }, isStdoutTty: true },
      { args: [], env: {}, isStdoutTty: false },
    ]) {
      const res = maybeScheduleAutoUpdate({
        command: 'status',
        cacheDir,
        cwd: repoDir,
        homeDir,
        currentVersion: '0.12.0',
        execPath: '/usr/local/bin/node',
        argv1: '/usr/local/lib/node_modules/@supersonic-hq/cli/dist/index.js',
        nowMs: t0 + UPDATE_CHECK_INTERVAL_MS,
        spawnBackground: (spec) => {
          spawned.push(spec)
        },
        ...suppressedOpts,
      })
      expect(res.allowed).toBe(false)
      expect(res.skillNotice).toBeNull()
    }
    expect(spawned).toHaveLength(0)
  })
})
