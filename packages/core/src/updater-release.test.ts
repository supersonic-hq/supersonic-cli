import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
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
import { createTestServer } from './testing/msw'
import {
  CLI_OTA_BUSY_CODE,
  GITHUB_RELEASES_DOWNLOAD_BASE,
  GITHUB_RELEASES_LATEST_URL,
  GITHUB_REPO,
  applyStandaloneCliUpdate,
  checkCliUpdate,
  compareSemver,
  getPackageManagerUpgradeSpec,
  isBinaryDirWritable,
  isCliOtaBusyError,
  isNewerVersion,
  normalizeVersion,
  parseSemver,
  runPinnedPackageManagerCommand,
  upgradeViaPackageManager,
} from './updater-release'

const server = createTestServer()
const tempDirs: string[] = []
const lockedDirsToRestore: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-updater-release-'))
  tempDirs.push(dir)
  return dir
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex').toLowerCase()
}

function createTestSigningKeypair(): { privateKey: KeyObject; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' })
  return { privateKey, publicPem }
}

function signTestManifest(
  manifestBytes: Buffer,
  privateKey: KeyObject,
  tag: string,
  repo: string = GITHUB_REPO,
): Buffer {
  const prefix = Buffer.from(`cli-ota/v1\n${repo}\n${tag}\n`, 'utf8')
  return sign(null, Buffer.concat([prefix, manifestBytes]), privateKey)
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

describe('updater-release semver helpers', () => {
  it('normalizes, parses, and compares semver versions including prereleases', () => {
    expect(normalizeVersion('v2.0.1+meta')).toBe('2.0.1')
    expect(normalizeVersion('not-a-version')).toBeNull()
    expect(parseSemver('invalid')).toBeNull()
    expect(parseSemver('2.0.1-alpha.1')).toEqual({
      major: 2,
      minor: 0,
      patch: 1,
      prerelease: ['alpha', 1],
    })
    expect(compareSemver('2.0.1', '2.0.1-alpha.1')).toBeGreaterThan(0)
    expect(compareSemver('0.13.0-rc.2', '0.13.0-rc.1')).toBeGreaterThan(0)
    expect(compareSemver('0.13.0-1', '0.13.0-alpha')).toBeLessThan(0)
    expect(() => compareSemver('bad', '0.12.0')).toThrow(/Invalid semver/)
    expect(isNewerVersion('2.1.0', '2.0.9')).toBe(true)
    expect(isNewerVersion('2.0.0', '2.0.9')).toBe(false)
    expect(isNewerVersion(undefined, '2.0.9')).toBe(false)
  })
})

describe('updater-release cli-ota integration via MSW', () => {
  it('discovers latest release via GitHub redirect and npm registry through cli-ota checkUpdate', async () => {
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
      http.get('https://registry.npmjs.org/@supersonic-hq%2Fcli/latest', () =>
        HttpResponse.json({ name: '@supersonic-hq/cli', version: '0.55.1' }),
      ),
    )

    const gh = await checkCliUpdate({
      channel: 'standalone',
      currentVersion: '0.54.0',
      platform: 'darwin',
      arch: 'arm64',
    })
    expect(gh).toEqual({
      status: 'available',
      latestVersion: '0.55.0',
      asset: 'supersonic-darwin-arm64',
    })

    const npm = await checkCliUpdate({
      channel: 'npm',
      currentVersion: '0.54.0',
    })
    expect(npm).toEqual({
      status: 'manual',
      latestVersion: '0.55.1',
      command: ['npm', 'install', '-g', '@supersonic-hq/cli@0.55.1'],
    })

    const bunCheck = await checkCliUpdate({
      channel: 'bun',
      currentVersion: '0.54.0',
    })
    expect(bunCheck).toEqual({
      status: 'manual',
      latestVersion: '0.55.1',
      command: ['bun', 'add', '-g', '@supersonic-hq/cli@0.55.1'],
    })

    const current = await checkCliUpdate({
      channel: 'pnpm',
      currentVersion: '0.55.1',
    })
    expect(current).toEqual({
      status: 'current',
      latestVersion: '0.55.1',
    })

    // Non-updatable channels skip without network I/O
    for (const skippedChannel of ['dev', 'ephemeral', 'unknown'] as const) {
      expect(
        await checkCliUpdate({
          channel: skippedChannel,
          currentVersion: '0.54.0',
        }),
      ).toEqual({ status: 'skipped', reason: skippedChannel })
    }
  })

  it('verifies SHA-256 and atomically swaps standalone binary via cli-ota applyUpdate, preserving symlinks', async () => {
    const realDir = makeTempDir()
    const linkDir = makeTempDir()
    const realBin = join(realDir, 'supersonic-real')
    const linkBin = join(linkDir, 'supersonic')
    writeFileSync(realBin, 'old-standalone-binary', { mode: 0o755 })
    symlinkSync(realBin, linkBin)

    const payload = Buffer.from('#!/bin/sh\necho "new-standalone-binary-v0.55.0"\n', 'utf8')
    const expectedSha = sha256(payload)
    const assetName = 'supersonic-darwin-arm64'
    const { privateKey, publicPem } = createTestSigningKeypair()
    const manifest55 = Buffer.from(`${expectedSha}  ${assetName}\n`, 'utf8')
    const sig55 = signTestManifest(manifest55, privateKey, 'v0.55.0')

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
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt`,
        () => new HttpResponse(manifest55, { status: 200 }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt.sig`,
        () => new HttpResponse(sig55, { status: 200 }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/${assetName}`,
        () => new HttpResponse(payload, { status: 200 }),
      ),
    )

    const res = await applyStandaloneCliUpdate({
      binaryPath: linkBin,
      currentVersion: '0.54.0',
      platform: 'darwin',
      arch: 'arm64',
      publicKey: publicPem,
    })
    expect(res).toEqual({
      status: 'updated',
      binaryPath: realpathSync(realBin),
      latestVersion: '0.55.0',
      asset: assetName,
    })
    expect(lstatSync(linkBin).isSymbolicLink()).toBe(true)
    expect(readFileSync(realBin).equals(payload)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(realBin).mode & 0o777).toBe(0o755)
    }
    expect(readdirSync(realDir)).toEqual(['supersonic-real'])

    // Checksum mismatch leaves disk binary untouched
    const manifest56 = Buffer.from(`${'a'.repeat(64)}  ${assetName}\n`, 'utf8')
    const sig56 = signTestManifest(manifest56, privateKey, 'v0.56.0')
    server.use(
      http.head(
        GITHUB_RELEASES_LATEST_URL,
        () =>
          new HttpResponse(null, {
            status: 302,
            headers: {
              location: 'https://github.com/supersonic-hq/supersonic-cli/releases/tag/v0.56.0',
            },
          }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.56.0/SHA256SUMS.txt`,
        () => new HttpResponse(manifest56, { status: 200 }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.56.0/SHA256SUMS.txt.sig`,
        () => new HttpResponse(sig56, { status: 200 }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.56.0/${assetName}`,
        () => new HttpResponse(Buffer.from('tampered'), { status: 200 }),
      ),
    )
    await expect(
      applyStandaloneCliUpdate({
        binaryPath: realBin,
        currentVersion: '0.55.0',
        platform: 'darwin',
        arch: 'arm64',
        publicKey: publicPem,
      }),
    ).rejects.toThrow(/SHA-256 mismatch/)
    expect(readFileSync(realBin).equals(payload)).toBe(true)
    expect(readdirSync(realDir)).toEqual(['supersonic-real'])
  })

  it('preserves leftover .ota.tmp on EEXIST and surfaces manual cleanup hint', async () => {
    const dir = makeTempDir()
    const binPath = join(dir, 'supersonic')
    const realBinPath = realpathSync(dir)
    writeFileSync(binPath, 'original-v0.54.0', { mode: 0o755 })
    const tempPath = `${join(realBinPath, 'supersonic')}.ota.tmp`
    writeFileSync(tempPath, 'interrupted-staging-file', { mode: 0o600 })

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

    const result = await applyStandaloneCliUpdate({
      binaryPath: binPath,
      currentVersion: '0.54.0',
      platform: 'darwin',
      arch: 'arm64',
    })

    expect(result.status).toBe('ota_temp_exists')
    if (result.status === 'ota_temp_exists') {
      expect(result.tempPath).toBe(tempPath)
      expect(result.latestVersion).toBe('0.55.0')
      expect(result.hint).toContain('.ota.tmp')
      expect(result.hint).toContain('rm ')
    }
    // Safety contract: existing .ota.tmp MUST NOT be deleted or overwritten
    expect(readFileSync(tempPath, 'utf8')).toBe('interrupted-staging-file')
    expect(readFileSync(binPath, 'utf8')).toBe('original-v0.54.0')
  })

  it('handles unwritable directories, Windows manual guidance, and unsupported platforms', async () => {
    const dir = makeTempDir()
    const binPath = join(dir, 'supersonic')
    writeFileSync(binPath, 'v0.54.0', { mode: 0o755 })

    // Unsupported platform skips without network
    const unsupported = await applyStandaloneCliUpdate({
      binaryPath: binPath,
      currentVersion: '0.54.0',
      platform: 'freebsd',
      arch: 'x64',
    })
    expect(unsupported.status).toBe('unsupported_platform')

    // Windows returns manual guidance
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
    const winRes = await applyStandaloneCliUpdate({
      binaryPath: binPath,
      currentVersion: '0.54.0',
      platform: 'win32',
      arch: 'x64',
    })
    expect(winRes.status).toBe('manual')
    if (winRes.status === 'manual') {
      expect(winRes.latestVersion).toBe('0.55.0')
      expect(winRes.hint).toContain('Windows')
    }

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      chmodSync(dir, 0o555)
      lockedDirsToRestore.push(dir)
      expect(isBinaryDirWritable(binPath)).toBe(false)

      const unwritable = await applyStandaloneCliUpdate({
        binaryPath: binPath,
        currentVersion: '0.54.0',
        platform: 'darwin',
        arch: 'arm64',
      })
      expect(unwritable.status).toBe('unwritable')
      if (unwritable.status === 'unwritable') {
        expect(unwritable.latestVersion).toBe('0.55.0')
        expect(unwritable.hint).toContain('Cannot write to')
        expect(unwritable.hint).toContain('sudo install')
      }

      // Mid-apply EACCES (dir becomes unwritable after pre-check) performs best-effort latestVersion lookup
      const raceDir = makeTempDir()
      const raceBinPath = join(raceDir, 'supersonic')
      writeFileSync(raceBinPath, 'v0.54.0', { mode: 0o755 })
      const assetName = 'supersonic-darwin-arm64'
      const payload = Buffer.from('#!/bin/sh\necho v0.55.0\n', 'utf8')
      const sum = createHash('sha256').update(payload).digest('hex')
      const { privateKey: racePrivateKey, publicPem: racePublicPem } = createTestSigningKeypair()
      const raceManifest = Buffer.from(`${sum}  ${assetName}\n`, 'utf8')
      const raceSig = signTestManifest(raceManifest, racePrivateKey, 'v0.55.0')
      server.use(
        http.get(
          `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt`,
          () => new HttpResponse(raceManifest, { status: 200 }),
        ),
        http.get(
          `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt.sig`,
          () => new HttpResponse(raceSig, { status: 200 }),
        ),
        http.get(`${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/${assetName}`, () => {
          chmodSync(raceDir, 0o555)
          lockedDirsToRestore.push(raceDir)
          return new HttpResponse(payload, { status: 200 })
        }),
      )

      const raceUnwritable = await applyStandaloneCliUpdate({
        binaryPath: raceBinPath,
        currentVersion: '0.54.0',
        platform: 'darwin',
        arch: 'arm64',
        publicKey: racePublicPem,
      })
      expect(raceUnwritable.status).toBe('unwritable')
      if (raceUnwritable.status === 'unwritable') {
        expect(raceUnwritable.latestVersion).toBe('0.55.0')
        expect(raceUnwritable.asset).toBe(assetName)
        expect(raceUnwritable.hint).toContain('Cannot write to')
        expect(raceUnwritable.hint).toContain('v0.55.0')
      }
    }
  })

  it('builds and executes pinned package manager upgrade commands', async () => {
    expect(getPackageManagerUpgradeSpec('bun', '0.55.0').displayCommand).toBe(
      'bun add -g @supersonic-hq/cli@0.55.0',
    )
    expect(getPackageManagerUpgradeSpec('pnpm', '0.55.0').displayCommand).toBe(
      'pnpm add -g @supersonic-hq/cli@0.55.0',
    )
    expect(getPackageManagerUpgradeSpec('npm', '0.55.0').displayCommand).toBe(
      'npm install -g @supersonic-hq/cli@0.55.0',
    )

    const ran: Array<{ bin: string; args: readonly string[] }> = []
    const res = await runPinnedPackageManagerCommand(
      ['pnpm', 'add', '-g', '@supersonic-hq/cli@0.55.0'],
      async (bin, args) => {
        ran.push({ bin, args })
        return { ok: true, exitCode: 0, stdout: 'upgraded', stderr: '' }
      },
    )
    expect(res.ok).toBe(true)
    expect(ran).toEqual([{ bin: 'pnpm', args: ['add', '-g', '@supersonic-hq/cli@0.55.0'] }])

    const viaPm = await upgradeViaPackageManager(
      'bun',
      async (bin, args) => {
        ran.push({ bin, args })
        return { ok: true, exitCode: 0, stdout: 'upgraded', stderr: '' }
      },
      '0.55.0',
    )
    expect(viaPm.ok).toBe(true)
    expect(viaPm.spec.displayCommand).toBe('bun add -g @supersonic-hq/cli@0.55.0')
  })

  it('runs verifyArgs [--version] smoke check before swap and enforces Ed25519 signature verification', async () => {
    const dir = makeTempDir()
    const binPath = join(dir, 'supersonic')
    const originalBinary = '#!/bin/sh\necho "0.54.0"\n'
    writeFileSync(binPath, originalBinary, { mode: 0o755 })

    const assetName = 'supersonic-darwin-arm64'
    const { privateKey, publicPem } = createTestSigningKeypair()
    const failingPayload = Buffer.from('#!/bin/sh\nexit 1\n', 'utf8')
    const failingManifest = Buffer.from(`${sha256(failingPayload)}  ${assetName}\n`, 'utf8')
    const failingSig = signTestManifest(failingManifest, privateKey, 'v0.55.0')

    server.use(
      http.head(
        GITHUB_RELEASES_LATEST_URL,
        () =>
          new HttpResponse(null, {
            status: 302,
            headers: {
              location: `https://github.com/${GITHUB_REPO}/releases/tag/v0.55.0`,
            },
          }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt`,
        () => new HttpResponse(failingManifest, { status: 200 }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt.sig`,
        () => new HttpResponse(failingSig, { status: 200 }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/${assetName}`,
        () => new HttpResponse(failingPayload, { status: 200 }),
      ),
    )

    // Default verifyArgs: ['--version'] rejects a staged binary that exits non-zero
    await expect(
      applyStandaloneCliUpdate({
        binaryPath: binPath,
        currentVersion: '0.54.0',
        platform: 'darwin',
        arch: 'arm64',
        publicKey: publicPem,
      }),
    ).rejects.toThrow(/Staged smoke check failed/i)
    expect(readFileSync(binPath, 'utf8')).toBe(originalBinary)

    const goodPayload = Buffer.from('#!/bin/sh\necho "0.55.0"\n', 'utf8')
    const manifestBytes = Buffer.from(`${sha256(goodPayload)}  ${assetName}\n`, 'utf8')
    const validSignature = signTestManifest(manifestBytes, privateKey, 'v0.55.0')

    // 1. Default pinned SUPERSONIC_OTA_PUBLIC_KEY is enforced automatically when publicKey is omitted
    server.use(
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt`,
        () => new HttpResponse(manifestBytes, { status: 200 }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt.sig`,
        () => new HttpResponse(validSignature, { status: 200 }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/${assetName}`,
        () => new HttpResponse(goodPayload, { status: 200 }),
      ),
    )
    await expect(
      applyStandaloneCliUpdate({
        binaryPath: binPath,
        currentVersion: '0.54.0',
        platform: 'darwin',
        arch: 'arm64',
      }),
    ).rejects.toThrow(/Invalid release signature/i)
    expect(readFileSync(binPath, 'utf8')).toBe(originalBinary)

    // 2. Rejects missing SHA256SUMS.txt.sig (HTTP 404)
    server.use(
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt.sig`,
        () => new HttpResponse(null, { status: 404 }),
      ),
    )
    await expect(
      applyStandaloneCliUpdate({
        binaryPath: binPath,
        currentVersion: '0.54.0',
        platform: 'darwin',
        arch: 'arm64',
        publicKey: publicPem,
      }),
    ).rejects.toThrow(/Download failed \(HTTP 404\)/i)
    expect(readFileSync(binPath, 'utf8')).toBe(originalBinary)

    // 3. Rejects tampered SHA256SUMS.txt manifest
    const tamperedManifest = Buffer.from(
      `${sha256(goodPayload)}  ${assetName}\n${'b'.repeat(64)}  supersonic-linux-x64\n`,
      'utf8',
    )
    server.use(
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt`,
        () => new HttpResponse(tamperedManifest, { status: 200 }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt.sig`,
        () => new HttpResponse(validSignature, { status: 200 }),
      ),
    )
    await expect(
      applyStandaloneCliUpdate({
        binaryPath: binPath,
        currentVersion: '0.54.0',
        platform: 'darwin',
        arch: 'arm64',
        publicKey: publicPem,
      }),
    ).rejects.toThrow(/Invalid release signature/i)
    expect(readFileSync(binPath, 'utf8')).toBe(originalBinary)

    // 4. Rejects tampered SHA256SUMS.txt.sig bytes
    const tamperedSig = Buffer.from(validSignature)
    tamperedSig[0] = (tamperedSig[0]! ^ 0x01) & 0xff
    server.use(
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt`,
        () => new HttpResponse(manifestBytes, { status: 200 }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt.sig`,
        () => new HttpResponse(tamperedSig, { status: 200 }),
      ),
    )
    await expect(
      applyStandaloneCliUpdate({
        binaryPath: binPath,
        currentVersion: '0.54.0',
        platform: 'darwin',
        arch: 'arm64',
        publicKey: publicPem,
      }),
    ).rejects.toThrow(/Invalid release signature/i)
    expect(readFileSync(binPath, 'utf8')).toBe(originalBinary)

    // 5. Rejects wrong-tag signature (signed for v0.54.0 served under v0.55.0)
    const wrongTagSig = signTestManifest(manifestBytes, privateKey, 'v0.54.0')
    server.use(
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt.sig`,
        () => new HttpResponse(wrongTagSig, { status: 200 }),
      ),
    )
    await expect(
      applyStandaloneCliUpdate({
        binaryPath: binPath,
        currentVersion: '0.54.0',
        platform: 'darwin',
        arch: 'arm64',
        publicKey: publicPem,
      }),
    ).rejects.toThrow(/Invalid release signature/i)
    expect(readFileSync(binPath, 'utf8')).toBe(originalBinary)

    // 6. Rejects wrong-repo signature (signed for another repository)
    const wrongRepoSig = signTestManifest(manifestBytes, privateKey, 'v0.55.0', 'other-org/other')
    server.use(
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt.sig`,
        () => new HttpResponse(wrongRepoSig, { status: 200 }),
      ),
    )
    await expect(
      applyStandaloneCliUpdate({
        binaryPath: binPath,
        currentVersion: '0.54.0',
        platform: 'darwin',
        arch: 'arm64',
        publicKey: publicPem,
      }),
    ).rejects.toThrow(/Invalid release signature/i)
    expect(readFileSync(binPath, 'utf8')).toBe(originalBinary)

    // 7. Accepts validly signed SHA256SUMS.txt + SHA256SUMS.txt.sig with matching key + verifyArgs
    server.use(
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt.sig`,
        () => new HttpResponse(validSignature, { status: 200 }),
      ),
    )

    const signedRes = await applyStandaloneCliUpdate({
      binaryPath: binPath,
      currentVersion: '0.54.0',
      platform: 'darwin',
      arch: 'arm64',
      publicKey: publicPem,
    })
    expect(signedRes.status).toBe('updated')
    expect(readFileSync(binPath).equals(goodPayload)).toBe(true)

    // isCliOtaBusyError detects CLI_OTA_BUSY error code accurately
    const busyErr = Object.assign(new Error('busy'), { code: CLI_OTA_BUSY_CODE })
    expect(isCliOtaBusyError(busyErr)).toBe(true)
    expect(isCliOtaBusyError(new Error('other'))).toBe(false)
  })
})
