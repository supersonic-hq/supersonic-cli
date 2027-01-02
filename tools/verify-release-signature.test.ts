import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const currentDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(currentDir, '..')
const signReleaseScript = resolve(currentDir, 'sign-release.mjs')
const verifyReleaseScript = resolve(currentDir, 'verify-release-signature.mjs')
const releaseWorkflowPath = resolve(repoRoot, '.github/workflows/release.yml')
const REPO = 'supersonic-hq/supersonic-cli'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-verify-release-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('tools/verify-release-signature.mjs', () => {
  it('accepts a valid signature and rejects missing, tampered, wrong-tag, wrong-repo, and mismatched-key signatures', () => {
    const releaseDir = makeTempDir()
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' })
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' })
    const publicPemPath = join(releaseDir, 'public.pem')
    writeFileSync(publicPemPath, publicPem, 'utf8')

    const manifest = `${'a'.repeat(64)}  supersonic-darwin-arm64\n`
    writeFileSync(join(releaseDir, 'SHA256SUMS.txt'), manifest, 'utf8')

    // Missing SHA256SUMS.txt.sig is rejected
    const missingSig = spawnSync(
      process.execPath,
      [verifyReleaseScript, REPO, 'v0.56.0', publicPemPath],
      { cwd: releaseDir, encoding: 'utf8' },
    )
    expect(missingSig.status).not.toBe(0)
    expect(missingSig.stderr).toContain('ENOENT')

    // Sign manifest with sign-release.mjs
    const signRun = spawnSync(process.execPath, [signReleaseScript, REPO, 'v0.56.0'], {
      cwd: releaseDir,
      input: privatePem,
      encoding: 'utf8',
    })
    expect(signRun.status, signRun.stderr).toBe(0)

    // Matching public key verifies cleanly
    const validRun = spawnSync(
      process.execPath,
      [verifyReleaseScript, REPO, 'v0.56.0', publicPemPath],
      { cwd: releaseDir, encoding: 'utf8' },
    )
    expect(validRun.status, validRun.stderr).toBe(0)
    expect(validRun.stdout).toContain(`Verified SHA256SUMS.txt.sig for ${REPO} v0.56.0`)

    // Default pinned SUPERSONIC_OTA_PUBLIC_KEY rejects signature made by an ephemeral test key
    const pinnedReject = spawnSync(process.execPath, [verifyReleaseScript, REPO, 'v0.56.0'], {
      cwd: releaseDir,
      encoding: 'utf8',
    })
    expect(pinnedReject.status).not.toBe(0)
    expect(pinnedReject.stderr).toContain('Invalid Ed25519 signature')

    // Wrong tag rejected
    const wrongTag = spawnSync(
      process.execPath,
      [verifyReleaseScript, REPO, 'v0.55.0', publicPemPath],
      { cwd: releaseDir, encoding: 'utf8' },
    )
    expect(wrongTag.status).not.toBe(0)
    expect(wrongTag.stderr).toContain('Invalid Ed25519 signature')

    // Wrong repo rejected
    const wrongRepo = spawnSync(
      process.execPath,
      [verifyReleaseScript, 'other-org/other-repo', 'v0.56.0', publicPemPath],
      { cwd: releaseDir, encoding: 'utf8' },
    )
    expect(wrongRepo.status).not.toBe(0)
    expect(wrongRepo.stderr).toContain('Invalid Ed25519 signature')

    // Tampered manifest rejected
    const originalSig = readFileSync(join(releaseDir, 'SHA256SUMS.txt.sig'))
    writeFileSync(
      join(releaseDir, 'SHA256SUMS.txt'),
      `${'b'.repeat(64)}  supersonic-darwin-arm64\n`,
      'utf8',
    )
    const tamperedManifest = spawnSync(
      process.execPath,
      [verifyReleaseScript, REPO, 'v0.56.0', publicPemPath],
      { cwd: releaseDir, encoding: 'utf8' },
    )
    expect(tamperedManifest.status).not.toBe(0)
    expect(tamperedManifest.stderr).toContain('Invalid Ed25519 signature')
    writeFileSync(join(releaseDir, 'SHA256SUMS.txt'), manifest, 'utf8')

    // Tampered signature byte rejected
    const flippedSig = Buffer.from(originalSig)
    flippedSig[0] = (flippedSig[0]! ^ 0x80) & 0xff
    writeFileSync(join(releaseDir, 'SHA256SUMS.txt.sig'), flippedSig)
    const tamperedSig = spawnSync(
      process.execPath,
      [verifyReleaseScript, REPO, 'v0.56.0', publicPemPath],
      { cwd: releaseDir, encoding: 'utf8' },
    )
    expect(tamperedSig.status).not.toBe(0)
    expect(tamperedSig.stderr).toContain('Invalid Ed25519 signature')

    // Wrong signature length rejected
    writeFileSync(join(releaseDir, 'SHA256SUMS.txt.sig'), Buffer.from('short'))
    const wrongSize = spawnSync(
      process.execPath,
      [verifyReleaseScript, REPO, 'v0.56.0', publicPemPath],
      { cwd: releaseDir, encoding: 'utf8' },
    )
    expect(wrongSize.status).not.toBe(0)
    expect(wrongSize.stderr).toContain('Expected 64-byte Ed25519 signature')
  })

  it('enforces mandatory signing and pinned public-key verification in .github/workflows/release.yml', () => {
    const workflow = readFileSync(releaseWorkflowPath, 'utf8')
    const signStepIndex = workflow.indexOf('Sign and verify release checksums (Ed25519)')
    const uploadStepIndex = workflow.indexOf('Create or update GitHub Release')
    expect(signStepIndex).toBeGreaterThan(-1)
    expect(uploadStepIndex).toBeGreaterThan(signStepIndex)

    const signSection = workflow.slice(signStepIndex, uploadStepIndex)
    expect(signSection).not.toContain('skipping SHA256SUMS.txt.sig')
    expect(signSection).toContain('secrets.OTA_SIGNING_KEY')
    expect(signSection).toContain('node ../tools/sign-release.mjs')
    expect(signSection).toContain('node ../tools/verify-release-signature.mjs')
    expect(signSection).toContain('SHA256SUMS.txt.sig')
  })
})
