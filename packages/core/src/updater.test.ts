import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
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
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_LOCK_STALE_MS,
  acquireUpdateLock,
  assertHttpsDownloadUrl,
  assertValidReleaseTag,
  cleanupStaleUpdateTempFiles,
  compareSemver,
  computeBufferSha256,
  defaultBackgroundUpdateSpawner,
  detectInstallChannel,
  detectInstalledPlugins,
  discoverLatestVersion,
  formatCliUpdateNotice,
  formatPluginRefreshReminder,
  formatRunnerUpdateNotice,
  getPackageManagerUpgradeSpec,
  isAutoUpdateDisabledByEnv,
  isBinaryDirWritable,
  isNewerVersion,
  isSkillsCheckDue,
  isUpdateCheckDue,
  loadUpdateState,
  maybeScheduleAutoUpdate,
  normalizeVersion,
  parseReleaseTagFromLocation,
  parseSemver,
  parseSha256Sums,
  resolvePassiveUpdateNotice,
  resolveReleaseAssetName,
  runBackgroundUpdateWorker,
  saveUpdateState,
  selfUpdateStandaloneBinary,
  shouldRunAutoUpdate,
  upgradeViaPackageManager,
  validateNpmRegistryUrl,
  verifySha256Hex,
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

describe('semver utilities', () => {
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
    writeFileSync(realBin, 'bin')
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

  it('detects npm, bun, pnpm global installs', () => {
    expect(
      detectInstallChannel({
        execPath: '/usr/local/bin/node',
        argv1: '/usr/local/lib/node_modules/@supersonic-hq/cli/dist/index.js',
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
  it('enforces strict machine-mode, opt-out, non-TTY, CI, and dev/ephemeral guards', () => {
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
    expect(shouldRunAutoUpdate({ ...base, channel: 'npm' })).toBe(true)

    expect(isAutoUpdateDisabledByEnv({ SUPERSONIC_NO_AUTO_UPDATE: 'TRUE' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({ SUPERSONIC_NO_AUTO_UPDATE: '0' })).toBe(false)
  })
})

describe('update state cache and lockfile', () => {
  it('persists update-state.json with 24h TTL and fails open on corrupt JSON', () => {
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

    // Live holder blocks second acquisition
    const lock2 = acquireUpdateLock(configDir, {
      nowMs: t0 + 10_000,
      pid: 4243,
      isPidAlive: (pid) => pid === 4242,
    })
    expect(lock2).toBeNull()

    // Dead PID lock is recovered immediately
    const lock3 = acquireUpdateLock(configDir, {
      nowMs: t0 + 10_000,
      pid: 4243,
      isPidAlive: () => false,
    })
    expect(lock3).not.toBeNull()

    // Age-stale lock is recovered even if PID check returns true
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

describe('channel-matched version discovery via MSW', () => {
  it('parses standalone latest tag from GitHub HEAD 302 redirect without using REST API', async () => {
    expect(
      parseReleaseTagFromLocation(
        'https://github.com/supersonic-hq/supersonic-cli/releases/tag/v0.13.2',
      ),
    ).toEqual({ tag: 'v0.13.2', version: '0.13.2' })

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
    )

    const discovered = await discoverLatestVersion({ channel: 'standalone' })
    expect(discovered).toEqual({ version: '0.13.0', tag: 'v0.13.0', source: 'github' })
  })

  it('queries npm registry respecting npm_config_registry and rejecting unsafe schemes', async () => {
    expect(validateNpmRegistryUrl('https://registry.example.test/')).toBe(
      'https://registry.example.test',
    )
    expect(validateNpmRegistryUrl('http://127.0.0.1:4873')).toBe('http://127.0.0.1:4873')
    expect(() => validateNpmRegistryUrl('file:///etc/passwd')).toThrow(/Unsupported npm registry/)
    expect(() => validateNpmRegistryUrl('not a url')).toThrow(/Invalid npm registry/)
    expect(() => assertHttpsDownloadUrl('http://github.com/evil')).toThrow(/HTTPS is required/)

    server.use(
      http.get('https://mirror.registry.test/@supersonic-hq/cli/latest', () =>
        HttpResponse.json({ name: '@supersonic-hq/cli', version: '0.14.1' }),
      ),
    )

    const discovered = await discoverLatestVersion({
      channel: 'npm',
      env: { npm_config_registry: 'https://mirror.registry.test/' },
    })
    expect(discovered).toEqual({ version: '0.14.1', tag: 'v0.14.1', source: 'npm' })
  })
})

describe('standalone binary self-update', () => {
  it('parses SHA256SUMS.txt, verifies digest, sets 0755, atomically swaps, and cleans stale temp files', async () => {
    const binDir = makeTempDir()
    const binPath = join(binDir, 'supersonic')
    writeFileSync(binPath, 'old-binary-v0.12.0', { mode: 0o755 })

    // Create a stale temp file from a dead PID and an active temp file from our PID
    const staleTmp = join(binDir, '.supersonic.update.99999.tmp')
    writeFileSync(staleTmp, 'partial-old-download')
    const oldDate = new Date(Date.now() - UPDATE_LOCK_STALE_MS - 60_000)
    utimesSync(staleTmp, oldDate, oldDate)

    const newPayload = Buffer.from('#!/bin/sh\necho "supersonic 0.13.0"\n', 'utf8')
    const expectedHash = computeBufferSha256(newPayload)
    const sumsContent = [
      `${expectedHash}  supersonic-darwin-arm64`,
      `${'a'.repeat(64)}  supersonic-linux-x64`,
    ].join('\n')

    expect(parseSha256Sums(sumsContent).get('supersonic-darwin-arm64')).toBe(expectedHash)
    expect(verifySha256Hex(expectedHash, expectedHash.toUpperCase())).toBe(true)
    expect(verifySha256Hex(expectedHash, 'b'.repeat(64))).toBe(false)
    expect(resolveReleaseAssetName('darwin', 'arm64')).toBe('supersonic-darwin-arm64')
    expect(resolveReleaseAssetName('darwin', 'x64')).toBe('supersonic-darwin-x64')
    expect(resolveReleaseAssetName('linux', 'arm64')).toBe('supersonic-linux-arm64')
    expect(resolveReleaseAssetName('linux', 'x64')).toBe('supersonic-linux-x64')
    expect(resolveReleaseAssetName('win32', 'x64')).toBeNull()

    server.use(
      http.get(`${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/SHA256SUMS.txt`, () =>
        HttpResponse.text(sumsContent),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/supersonic-darwin-arm64`,
        () =>
          new HttpResponse(newPayload, {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          }),
      ),
    )

    const result = await selfUpdateStandaloneBinary({
      binaryPath: binPath,
      tag: 'v0.13.0',
      platform: 'darwin',
      arch: 'arm64',
      pid: 7777,
      isPidAlive: () => false,
    })

    expect(result).toEqual({
      status: 'updated',
      binaryPath: realpathSync(binPath),
      assetName: 'supersonic-darwin-arm64',
      sha256: expectedHash,
    })
    expect(readFileSync(binPath).equals(newPayload)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(binPath).mode & 0o777).toBe(0o755)
    }
    expect(existsSync(staleTmp)).toBe(false)
    expect(readdirSync(binDir)).toEqual(['supersonic'])
  })

  it('verifies SHA-256 in memory before touching disk and leaves zero temp files on mismatch', async () => {
    const binDir = makeTempDir()
    const binPath = join(binDir, 'supersonic')
    const original = Buffer.from('original-binary-v0.12.0')
    writeFileSync(binPath, original, { mode: 0o755 })

    const tamperedPayload = Buffer.from('tampered-binary-bytes')
    const wrongHash = '0'.repeat(64)

    server.use(
      http.get(`${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/SHA256SUMS.txt`, () =>
        HttpResponse.text(`${wrongHash}  supersonic-linux-x64\n`),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/supersonic-linux-x64`,
        () => new HttpResponse(tamperedPayload, { status: 200 }),
      ),
    )

    await expect(
      selfUpdateStandaloneBinary({
        binaryPath: binPath,
        tag: 'v0.13.0',
        platform: 'linux',
        arch: 'x64',
        pid: 8888,
      }),
    ).rejects.toThrow(/SHA-256 checksum mismatch/)

    expect(readFileSync(binPath).equals(original)).toBe(true)
    expect(readdirSync(binDir)).toEqual(['supersonic'])

    // Pre-create tempPath for current PID: mismatch MUST reject before writeFileSync('wx') is attempted
    const sentinelTmp = join(binDir, '.supersonic.update.8888.tmp')
    writeFileSync(sentinelTmp, 'sentinel-untouched', { mode: 0o600 })
    await expect(
      selfUpdateStandaloneBinary({
        binaryPath: binPath,
        tag: 'v0.13.0',
        platform: 'linux',
        arch: 'x64',
        pid: 8888,
      }),
    ).rejects.toThrow(/SHA-256 checksum mismatch/)
    expect(readFileSync(sentinelTmp, 'utf8')).toBe('sentinel-untouched')
  })

  it('enforces O_EXCL (flag wx) on tempPath and cleans tempPath on rename error', async () => {
    const binDir = makeTempDir()
    const binPath = join(binDir, 'supersonic')
    const original = Buffer.from('original-binary-v0.12.0')
    writeFileSync(binPath, original, { mode: 0o755 })

    const newPayload = Buffer.from('#!/bin/sh\necho "v0.13.0"\n', 'utf8')
    const expectedHash = computeBufferSha256(newPayload)

    server.use(
      http.get(`${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/SHA256SUMS.txt`, () =>
        HttpResponse.text(`${expectedHash}  supersonic-darwin-arm64\n`),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/supersonic-darwin-arm64`,
        () => new HttpResponse(newPayload, { status: 200 }),
      ),
    )

    // Pre-existing file at tempPath for current PID must trigger EEXIST and not be overwritten or unlinked
    const preExistingTmp = join(binDir, '.supersonic.update.8889.tmp')
    writeFileSync(preExistingTmp, 'do-not-clobber', { mode: 0o600 })

    await expect(
      selfUpdateStandaloneBinary({
        binaryPath: binPath,
        tag: 'v0.13.0',
        platform: 'darwin',
        arch: 'arm64',
        pid: 8889,
      }),
    ).rejects.toThrow(/EEXIST/)
    expect(readFileSync(preExistingTmp, 'utf8')).toBe('do-not-clobber')
    expect(readFileSync(binPath).equals(original)).toBe(true)

    // Remove sentinel and verify rename failure (target is a directory) unlinks tempPath cleanly
    rmSync(preExistingTmp)
    const dirTarget = join(binDir, 'target-dir')
    mkdirSync(dirTarget)
    await expect(
      selfUpdateStandaloneBinary({
        binaryPath: dirTarget,
        tag: 'v0.13.0',
        platform: 'darwin',
        arch: 'arm64',
        pid: 8890,
      }),
    ).rejects.toThrow()
    expect(existsSync(join(binDir, '.supersonic.update.8890.tmp'))).toBe(false)
  })

  it('rejects post-redirect HTTP downgrade for SHA256SUMS.txt and binary downloads', async () => {
    const binDir = makeTempDir()
    const binPath = join(binDir, 'supersonic')
    const original = Buffer.from('original-binary-v0.12.0')
    writeFileSync(binPath, original, { mode: 0o755 })

    const payload = Buffer.from('downgraded-binary')
    const hash = computeBufferSha256(payload)

    // Case 1: SHA256SUMS.txt redirects HTTPS -> HTTP
    server.use(
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/SHA256SUMS.txt`,
        () =>
          new HttpResponse(null, {
            status: 302,
            headers: { location: 'http://insecure.example.test/SHA256SUMS.txt' },
          }),
      ),
      http.get('http://insecure.example.test/SHA256SUMS.txt', () =>
        HttpResponse.text(`${hash}  supersonic-darwin-arm64\n`),
      ),
    )

    await expect(
      selfUpdateStandaloneBinary({
        binaryPath: binPath,
        tag: 'v0.13.0',
        platform: 'darwin',
        arch: 'arm64',
        pid: 8891,
      }),
    ).rejects.toThrow(/HTTPS is required/)

    // Case 2: Binary download redirects HTTPS -> HTTP
    server.resetHandlers()
    server.use(
      http.get(`${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/SHA256SUMS.txt`, () =>
        HttpResponse.text(`${hash}  supersonic-darwin-arm64\n`),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/supersonic-darwin-arm64`,
        () =>
          new HttpResponse(null, {
            status: 302,
            headers: { location: 'http://insecure.example.test/supersonic-darwin-arm64' },
          }),
      ),
      http.get(
        'http://insecure.example.test/supersonic-darwin-arm64',
        () => new HttpResponse(payload, { status: 200 }),
      ),
    )

    await expect(
      selfUpdateStandaloneBinary({
        binaryPath: binPath,
        tag: 'v0.13.0',
        platform: 'darwin',
        arch: 'arm64',
        pid: 8892,
      }),
    ).rejects.toThrow(/HTTPS is required/)

    expect(readFileSync(binPath).equals(original)).toBe(true)
    expect(readdirSync(binDir)).toEqual(['supersonic'])
  })

  it('rejects invalid release tags before making any network requests', async () => {
    expect(assertValidReleaseTag('v0.13.0')).toBe('v0.13.0')
    expect(assertValidReleaseTag('0.13.0')).toBe('0.13.0')
    expect(assertValidReleaseTag('v0.13.0-rc.1')).toBe('v0.13.0-rc.1')

    const binDir = makeTempDir()
    const binPath = join(binDir, 'supersonic')
    writeFileSync(binPath, 'original', { mode: 0o755 })

    const invalidTags = [
      '',
      'latest',
      '../v0.13.0',
      'v0.13.0/../../evil',
      'v0.13.0?foo=bar',
      'v0.13.0#frag',
      'v0.13.0-..',
      'v0.13.0%2f..',
    ]

    let fetched = false
    for (const tag of invalidTags) {
      await expect(
        selfUpdateStandaloneBinary({
          binaryPath: binPath,
          tag,
          platform: 'darwin',
          arch: 'arm64',
          fetchImpl: async () => {
            fetched = true
            return new Response('should not run')
          },
        }),
      ).rejects.toThrow(/Invalid release tag/)
    }
    expect(fetched).toBe(false)
  })

  it('resolves symlinked binaryPath and atomically updates the real target binary', async () => {
    const realDir = makeTempDir()
    const linkDir = makeTempDir()
    const realBin = join(realDir, 'supersonic-real')
    const linkBin = join(linkDir, 'supersonic')
    writeFileSync(realBin, 'old-real-binary', { mode: 0o755 })
    symlinkSync(realBin, linkBin)

    const newPayload = Buffer.from('#!/bin/sh\necho "updated-real-binary"\n', 'utf8')
    const expectedHash = computeBufferSha256(newPayload)

    server.use(
      http.get(`${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/SHA256SUMS.txt`, () =>
        HttpResponse.text(`${expectedHash}  supersonic-darwin-arm64\n`),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.13.0/supersonic-darwin-arm64`,
        () => new HttpResponse(newPayload, { status: 200 }),
      ),
    )

    const result = await selfUpdateStandaloneBinary({
      binaryPath: linkBin,
      tag: 'v0.13.0',
      platform: 'darwin',
      arch: 'arm64',
      pid: 8893,
    })

    expect(result).toEqual({
      status: 'updated',
      binaryPath: realpathSync(realBin),
      assetName: 'supersonic-darwin-arm64',
      sha256: expectedHash,
    })
    expect(lstatSync(linkBin).isSymbolicLink()).toBe(true)
    expect(readFileSync(realBin).equals(newPayload)).toBe(true)
    expect(readFileSync(linkBin).equals(newPayload)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(realBin).mode & 0o777).toBe(0o755)
    }
    expect(readdirSync(linkDir)).toEqual(['supersonic'])
    expect(readdirSync(realDir)).toEqual(['supersonic-real'])
  })

  it('falls back cleanly without downloading when binary parent dir is unwritable', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const binDir = makeTempDir()
    const binPath = join(binDir, 'supersonic')
    writeFileSync(binPath, 'root-owned-sim', { mode: 0o755 })
    chmodSync(binDir, 0o555)
    lockedDirsToRestore.push(binDir)

    expect(isBinaryDirWritable(binPath)).toBe(false)

    let fetched = false
    const result = await selfUpdateStandaloneBinary({
      binaryPath: binPath,
      tag: 'v0.13.0',
      platform: 'darwin',
      arch: 'arm64',
      fetchImpl: async () => {
        fetched = true
        return new Response('should not run')
      },
    })

    expect(fetched).toBe(false)
    expect(result.status).toBe('unwritable')
    if (result.status === 'unwritable') {
      expect(result.hint).toContain('Cannot write to')
      expect(result.hint).toContain('sudo install')
    }
  })

  it('cleans stale temp files without deleting active PID temp files', () => {
    const binDir = makeTempDir()
    const deadTmp = join(binDir, '.supersonic.update.11111.tmp')
    const ownTmp = join(binDir, '.supersonic.update.22222.tmp')
    writeFileSync(deadTmp, 'dead')
    writeFileSync(ownTmp, 'active')

    const removed = cleanupStaleUpdateTempFiles(binDir, {
      currentPid: 22222,
      isPidAlive: (pid) => pid === 22222,
    })
    expect(removed).toBe(1)
    expect(existsSync(deadTmp)).toBe(false)
    expect(existsSync(ownTmp)).toBe(true)
  })
})

describe('package manager upgrades, plugin detection, and hybrid background scheduling', () => {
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
    const ok = await upgradeViaPackageManager('pnpm', async (bin, args) => {
      calls.push({ bin, args })
      return { ok: true, exitCode: 0, stdout: 'upgraded', stderr: '' }
    })
    expect(ok.ok).toBe(true)
    expect(calls).toEqual([{ bin: 'pnpm', args: ['add', '-g', '@supersonic-hq/cli@latest'] }])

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

  it('schedules detached background checks when stale and formats passive notices', async () => {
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

    // Background worker downloads, verifies, swaps, and writes staged_version
    const newBin = Buffer.from('v0.13.0-bin')
    const hash = computeBufferSha256(newBin)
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

    // Subsequent launch within 24h does NOT spawn again, and exposes staged notice for old running process
    const sched2 = maybeScheduleAutoUpdate({
      command: 'tui',
      args: [],
      cacheDir: configDir,
      env: {},
      isStdoutTty: true,
      currentVersion: '0.12.0',
      execPath: binPath,
      argv1: '/$bunfs/root/supersonic',
      nowMs: t0 + 60_000,
      spawnBackground: (spec) => {
        spawned.push(spec)
      },
    })
    expect(sched2.spawned).toBe(false)
    expect(sched2.notice).toEqual({ kind: 'staged', version: '0.13.0' })
    expect(formatCliUpdateNotice(sched2.notice!, '0.12.0')).toContain('v0.13.0 staged')
    expect(formatRunnerUpdateNotice(sched2.notice!, '0.12.0')).toContain('restart supersonic tui')

    // Once running v0.13.0, passive notice automatically clears
    expect(
      resolvePassiveUpdateNotice({
        state: loadUpdateState(configDir),
        currentVersion: '0.13.0',
        channel: 'standalone',
      }),
    ).toBeNull()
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

  it('tracks 24h skill drift cadence in background worker without ever mutating project skills', async () => {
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
      http.get('https://registry.npmjs.org/@supersonic-hq/cli/latest', () =>
        HttpResponse.json({ version: '0.12.0' }),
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

    // Interactive TTY surfaces passive skill drift notice without spawning again within 24h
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
