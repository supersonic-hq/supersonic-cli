import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTestServer } from '../packages/core/src/testing/msw'
import { applyStandaloneCliUpdate } from '../packages/core/src/updater-release'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

const currentDir = dirname(fileURLToPath(import.meta.url))
const signReleaseScript = resolve(currentDir, 'sign-release.mjs')
const REPO = 'supersonic-hq/supersonic-cli'

const server = createTestServer()
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-sign-release-'))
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

describe('tools/sign-release.mjs', () => {
  it('signs SHA256SUMS.txt with cli-ota/v1 Ed25519 wire format and passes cli-ota@0.2.0 verification', async () => {
    const releaseDir = makeTempDir()
    const installDir = makeTempDir()

    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' })
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' })

    const assetName = 'supersonic-darwin-arm64'
    const newBinary = Buffer.from('#!/bin/sh\necho "0.55.0"\n', 'utf8')
    const sha256 = createHash('sha256').update(newBinary).digest('hex')
    const manifestContent = `${sha256}  ${assetName}\n`
    writeFileSync(join(releaseDir, 'SHA256SUMS.txt'), manifestContent, 'utf8')

    const signRun = spawnSync(process.execPath, [signReleaseScript, REPO, 'v0.55.0'], {
      cwd: releaseDir,
      input: privatePem,
      encoding: 'utf8',
    })
    expect(signRun.status, signRun.stderr).toBe(0)

    const signature = readFileSync(join(releaseDir, 'SHA256SUMS.txt.sig'))
    expect(signature.length).toBe(64)

    // Verify exact cli-ota/v1 wire format directly with node:crypto
    const prefix = Buffer.from(`cli-ota/v1\n${REPO}\nv0.55.0\n`, 'utf8')
    const manifestBytes = readFileSync(join(releaseDir, 'SHA256SUMS.txt'))
    expect(verify(null, Buffer.concat([prefix, manifestBytes]), publicKey, signature)).toBe(true)

    // Verify end-to-end with cli-ota@0.2.0 applyUpdate + publicKey + verifyArgs
    const installedBinaryPath = join(installDir, 'supersonic')
    writeFileSync(installedBinaryPath, '#!/bin/sh\necho "0.54.0"\n', 'utf8')
    chmodSync(installedBinaryPath, 0o755)

    server.use(
      http.head(
        `https://github.com/${REPO}/releases/latest`,
        () =>
          new HttpResponse(null, {
            status: 302,
            headers: { location: `https://github.com/${REPO}/releases/tag/v0.55.0` },
          }),
      ),
      http.get(
        `https://github.com/${REPO}/releases/download/v0.55.0/SHA256SUMS.txt`,
        () => new HttpResponse(manifestBytes, { status: 200 }),
      ),
      http.get(
        `https://github.com/${REPO}/releases/download/v0.55.0/SHA256SUMS.txt.sig`,
        () => new HttpResponse(signature, { status: 200 }),
      ),
      http.get(
        `https://github.com/${REPO}/releases/download/v0.55.0/${assetName}`,
        () => new HttpResponse(newBinary, { status: 200 }),
      ),
    )

    const result = await applyStandaloneCliUpdate({
      currentVersion: '0.54.0',
      binaryPath: installedBinaryPath,
      platform: 'darwin',
      arch: 'arm64',
      publicKey: publicPem,
      verifyArgs: ['--version'],
    })

    expect(result).toEqual({
      status: 'updated',
      binaryPath: expect.stringContaining('supersonic'),
      latestVersion: '0.55.0',
      asset: assetName,
    })
    expect(readFileSync(installedBinaryPath, 'utf8')).toBe('#!/bin/sh\necho "0.55.0"\n')

    // Verify cli-ota rejects a signature verified with a different Ed25519 key
    const otherKey = generateKeyPairSync('ed25519')
    const wrongPublicPem = otherKey.publicKey.export({ type: 'spki', format: 'pem' })
    writeFileSync(installedBinaryPath, '#!/bin/sh\necho "0.54.0"\n', 'utf8')
    chmodSync(installedBinaryPath, 0o755)

    await expect(
      applyStandaloneCliUpdate({
        currentVersion: '0.54.0',
        binaryPath: installedBinaryPath,
        platform: 'darwin',
        arch: 'arm64',
        publicKey: wrongPublicPem,
        verifyArgs: ['--version'],
      }),
    ).rejects.toThrow(/Invalid release signature/i)
    // Original binary untouched on signature rejection
    expect(readFileSync(installedBinaryPath, 'utf8')).toBe('#!/bin/sh\necho "0.54.0"\n')
  })

  it('refuses to overwrite an existing signature and rejects invalid inputs or non-Ed25519 keys', () => {
    const releaseDir = makeTempDir()
    const { privateKey } = generateKeyPairSync('ed25519')
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' })
    writeFileSync(
      join(releaseDir, 'SHA256SUMS.txt'),
      `${'a'.repeat(64)}  supersonic-linux-x64\n`,
      'utf8',
    )

    // Invalid tag rejected
    const badTag = spawnSync(process.execPath, [signReleaseScript, REPO, '0.55.0'], {
      cwd: releaseDir,
      input: privatePem,
      encoding: 'utf8',
    })
    expect(badTag.status).toBe(1)

    // Non-Ed25519 key rejected
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const rsaPem = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' })
    const badKey = spawnSync(process.execPath, [signReleaseScript, REPO, 'v0.55.0'], {
      cwd: releaseDir,
      input: rsaPem,
      encoding: 'utf8',
    })
    expect(badKey.status).not.toBe(0)
    expect(badKey.stderr).toContain('Expected an Ed25519 private key')

    // First valid sign succeeds
    const first = spawnSync(process.execPath, [signReleaseScript, REPO, 'v0.55.0'], {
      cwd: releaseDir,
      input: privatePem,
      encoding: 'utf8',
    })
    expect(first.status).toBe(0)

    // Second sign refuses to overwrite SHA256SUMS.txt.sig (flag: 'wx')
    const second = spawnSync(process.execPath, [signReleaseScript, REPO, 'v0.55.0'], {
      cwd: releaseDir,
      input: privatePem,
      encoding: 'utf8',
    })
    expect(second.status).not.toBe(0)
    expect(second.stderr).toContain('EEXIST')
  })
})
