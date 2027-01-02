import { createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { SUPERSONIC_OTA_PUBLIC_KEY } from '../packages/core/src/updater-public-key.ts'

const args = process.argv.slice(2)
const [repo, tag, publicKeyPath] = args
if (
  (args.length !== 2 && args.length !== 3) ||
  !repo ||
  !tag ||
  !/^[a-z0-9][a-z0-9-]*\/[a-z0-9_][a-z0-9._-]*$/i.test(repo) ||
  !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag) ||
  !tag
    .slice(1)
    .split('.')
    .every((n) => Number.isSafeInteger(Number(n)))
) {
  console.error('Usage: node verify-release-signature.mjs owner/repo v1.2.3 [public-key.pem]')
  process.exit(1)
}

const manifest = readFileSync('SHA256SUMS.txt')
if (!manifest.length || manifest.length > 64 * 1024) {
  throw new Error('Expected 1–65536 bytes in SHA256SUMS.txt')
}

const signature = readFileSync('SHA256SUMS.txt.sig')
if (signature.length !== 64) {
  throw new Error(
    `Expected 64-byte Ed25519 signature in SHA256SUMS.txt.sig, got ${signature.length}`,
  )
}

const publicPem = publicKeyPath ? readFileSync(publicKeyPath, 'utf8') : SUPERSONIC_OTA_PUBLIC_KEY
if (typeof publicPem !== 'string' || !publicPem.trim().startsWith('-----BEGIN PUBLIC KEY-----')) {
  throw new Error('Expected a pinned Ed25519 SPKI public key in PEM format')
}

const key = createPublicKey(publicPem)
if (key.asymmetricKeyType !== 'ed25519') {
  throw new Error('Expected an Ed25519 public key')
}

const context = Buffer.from(`cli-ota/v1\n${repo}\n${tag}\n`)
if (!verify(null, Buffer.concat([context, manifest]), key, signature)) {
  throw new Error(`Invalid Ed25519 signature in SHA256SUMS.txt.sig for ${repo} ${tag}`)
}

console.log(`Verified SHA256SUMS.txt.sig for ${repo} ${tag}`)
