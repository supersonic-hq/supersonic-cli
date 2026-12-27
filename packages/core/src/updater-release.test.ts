import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createTestServer } from './testing/msw'
import {
  GITHUB_RELEASES_DOWNLOAD_BASE,
  GITHUB_RELEASES_LATEST_URL,
  assertHttpsDownloadUrl,
  assertValidReleaseTag,
  cleanupStaleUpdateTempFiles,
  compareSemver,
  computeBufferSha256,
  discoverLatestVersion,
  getPackageManagerUpgradeSpec,
  isNewerVersion,
  normalizeVersion,
  parseReleaseTagFromLocation,
  parseSemver,
  parseSha256Sums,
  resolveReleaseAssetName,
  selfUpdateStandaloneBinary,
  upgradeViaPackageManager,
  validateNpmRegistryUrl,
  verifySha256Hex,
} from './updater-release'

const server = createTestServer()
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-updater-release-'))
  tempDirs.push(dir)
  return dir
}

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' })
})

afterEach(() => {
  server.resetHandlers()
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

describe('updater-release semver, URL validation, and checksum helpers', () => {
  it('validates release tags, normalizes semver, and compares prerelease versions', () => {
    expect(assertValidReleaseTag('v1.2.3-rc.1')).toBe('v1.2.3-rc.1')
    expect(() => assertValidReleaseTag('../bad')).toThrow(/Invalid release tag/)
    expect(normalizeVersion('v2.0.1+meta')).toBe('2.0.1')
    expect(parseSemver('2.0.1-alpha.1')).toEqual({
      major: 2,
      minor: 0,
      patch: 1,
      prerelease: ['alpha', 1],
    })
    expect(compareSemver('2.0.1', '2.0.1-alpha.1')).toBeGreaterThan(0)
    expect(isNewerVersion('2.1.0', '2.0.9')).toBe(true)
    expect(isNewerVersion('2.0.0', '2.0.9')).toBe(false)
  })

  it('validates registry/download URLs, release locations, asset names, and SHA-256 sums', () => {
    expect(validateNpmRegistryUrl('https://registry.example.com///')).toBe(
      'https://registry.example.com',
    )
    expect(() => validateNpmRegistryUrl('ftp://bad.example.com')).toThrow(
      /Unsupported npm registry protocol/,
    )
    expect(assertHttpsDownloadUrl('https://example.com/bin').protocol).toBe('https:')
    expect(() => assertHttpsDownloadUrl('http://example.com/bin')).toThrow(/HTTPS is required/)

    expect(
      parseReleaseTagFromLocation(
        'https://github.com/supersonic-hq/supersonic-cli/releases/tag/v0.48.0',
      ),
    ).toEqual({ tag: 'v0.48.0', version: '0.48.0' })
    expect(parseReleaseTagFromLocation('https://github.com/other/path')).toBeNull()

    expect(resolveReleaseAssetName('darwin', 'arm64')).toBe('supersonic-darwin-arm64')
    expect(resolveReleaseAssetName('linux', 'x64')).toBe('supersonic-linux-x64')
    expect(resolveReleaseAssetName('win32', 'x64')).toBeNull()

    const data = Buffer.from('binary-bytes')
    const hash = computeBufferSha256(data)
    expect(verifySha256Hex(hash, hash.toUpperCase())).toBe(true)
    expect(verifySha256Hex(hash, '0'.repeat(64))).toBe(false)
    expect(verifySha256Hex('not-hex', hash)).toBe(false)

    const sums = parseSha256Sums(`# comment\n${hash}  *dist/supersonic-darwin-arm64\n`)
    expect(sums.get('supersonic-darwin-arm64')).toBe(hash)
  })
})

describe('updater-release discovery, self-update, and package manager upgrade', () => {
  it('discovers latest release via GitHub redirect and npm registry through MSW', async () => {
    server.use(
      http.head(
        GITHUB_RELEASES_LATEST_URL,
        () =>
          new HttpResponse(null, {
            status: 302,
            headers: {
              location: 'https://github.com/supersonic-hq/supersonic-cli/releases/tag/v0.49.0',
            },
          }),
      ),
      http.get('https://registry.npmjs.org/@supersonic-hq/cli/latest', () =>
        HttpResponse.json({ version: '0.49.1' }),
      ),
    )

    const gh = await discoverLatestVersion({ channel: 'standalone' })
    expect(gh).toEqual({ version: '0.49.0', tag: 'v0.49.0', source: 'github' })

    const npm = await discoverLatestVersion({ channel: 'npm', env: {} })
    expect(npm).toEqual({ version: '0.49.1', tag: 'v0.49.1', source: 'npm' })
  })

  it('verifies SHA-256 and atomically swaps standalone binary, and cleans stale temp files', async () => {
    const dir = makeTempDir()
    const binPath = join(dir, 'supersonic')
    writeFileSync(binPath, 'old-binary')
    writeFileSync(join(dir, '.supersonic.update.999999.tmp'), 'stale')

    const payload = Buffer.from('new-standalone-binary-v0.49.0')
    const expectedSha = computeBufferSha256(payload)
    const assetName = 'supersonic-darwin-arm64'

    server.use(
      http.get(`${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.49.0/SHA256SUMS.txt`, () =>
        HttpResponse.text(`${expectedSha}  ${assetName}\n`),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.49.0/${assetName}`,
        () => new HttpResponse(payload, { status: 200 }),
      ),
    )

    const res = await selfUpdateStandaloneBinary({
      binaryPath: binPath,
      tag: 'v0.49.0',
      platform: 'darwin',
      arch: 'arm64',
      pid: 12345,
      isPidAlive: () => false,
    })
    expect(res).toEqual({
      status: 'updated',
      binaryPath: expect.stringContaining('supersonic'),
      assetName,
      sha256: expectedSha,
    })
    expect(readFileSync(binPath, 'utf8')).toBe('new-standalone-binary-v0.49.0')
    expect(cleanupStaleUpdateTempFiles(dir, { currentPid: 12345, isPidAlive: () => false })).toBe(0)

    // Checksum mismatch leaves disk binary untouched
    server.use(
      http.get(`${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.50.0/SHA256SUMS.txt`, () =>
        HttpResponse.text(`${'a'.repeat(64)}  ${assetName}\n`),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.50.0/${assetName}`,
        () => new HttpResponse(Buffer.from('tampered'), { status: 200 }),
      ),
    )
    await expect(
      selfUpdateStandaloneBinary({
        binaryPath: binPath,
        tag: 'v0.50.0',
        platform: 'darwin',
        arch: 'arm64',
        pid: 12345,
      }),
    ).rejects.toThrow(/SHA-256 checksum mismatch/)
    expect(readFileSync(binPath, 'utf8')).toBe('new-standalone-binary-v0.49.0')

    // Unsupported platform returns structured result
    const unsupported = await selfUpdateStandaloneBinary({
      binaryPath: binPath,
      tag: 'v0.49.0',
      platform: 'win32',
      arch: 'x64',
    })
    expect(unsupported.status).toBe('unsupported_platform')
  })

  it('builds and executes package manager upgrade specs', async () => {
    expect(getPackageManagerUpgradeSpec('bun').displayCommand).toBe(
      'bun add -g @supersonic-hq/cli@latest',
    )
    expect(getPackageManagerUpgradeSpec('pnpm').displayCommand).toBe(
      'pnpm add -g @supersonic-hq/cli@latest',
    )
    expect(getPackageManagerUpgradeSpec('npm').displayCommand).toBe(
      'npm install -g @supersonic-hq/cli@latest',
    )

    const ran: Array<{ bin: string; args: readonly string[] }> = []
    const res = await upgradeViaPackageManager('bun', async (bin, args) => {
      ran.push({ bin, args })
      return { ok: true, exitCode: 0, stdout: 'upgraded', stderr: '' }
    })
    expect(res.ok).toBe(true)
    expect(ran).toEqual([{ bin: 'bun', args: ['add', '-g', '@supersonic-hq/cli@latest'] }])
  })
})
