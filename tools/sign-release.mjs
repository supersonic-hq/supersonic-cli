import { createPrivateKey, sign } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { buffer } from 'node:stream/consumers'

const [repo, tag] = process.argv.slice(2)
if (
  process.argv.length !== 4 ||
  !repo ||
  !tag ||
  !/^[a-z0-9][a-z0-9-]*\/[a-z0-9_][a-z0-9._-]*$/i.test(repo) ||
  !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag) ||
  !tag
    .slice(1)
    .split('.')
    .every((n) => Number.isSafeInteger(Number(n))) ||
  process.stdin.isTTY
) {
  console.error('Usage: node sign-release.mjs owner/repo v1.2.3 < private.pem')
  process.exit(1)
}

const manifest = readFileSync('SHA256SUMS.txt')
if (!manifest.length || manifest.length > 64 * 1024) {
  throw new Error('Expected 1–65536 bytes in SHA256SUMS.txt')
}

// A pipe may stay open while OpenSSL prompts for a passphrase.
const pem = await buffer(process.stdin)
let key
try {
  key = createPrivateKey(pem)
} catch {
  throw new Error('Expected an unencrypted private key in PEM format on stdin')
} finally {
  pem.fill(0)
}
if (key.asymmetricKeyType !== 'ed25519') {
  throw new Error('Expected an Ed25519 private key')
}

const context = Buffer.from(`cli-ota/v1\n${repo}\n${tag}\n`)
const signature = sign(null, Buffer.concat([context, manifest]), key)
writeFileSync('SHA256SUMS.txt.sig', signature, { flag: 'wx' })
