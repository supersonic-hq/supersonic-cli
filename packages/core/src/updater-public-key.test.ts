import { createPublicKey } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { SUPERSONIC_OTA_PUBLIC_KEY } from './updater-public-key'

describe('updater-public-key', () => {
  it('exports the pinned Ed25519 SPKI PEM release signing public key', () => {
    expect(typeof SUPERSONIC_OTA_PUBLIC_KEY).toBe('string')
    expect(SUPERSONIC_OTA_PUBLIC_KEY.trim().startsWith('-----BEGIN PUBLIC KEY-----')).toBe(true)
    expect(SUPERSONIC_OTA_PUBLIC_KEY.trim().endsWith('-----END PUBLIC KEY-----')).toBe(true)
    const key = createPublicKey(SUPERSONIC_OTA_PUBLIC_KEY)
    expect(key.asymmetricKeyType).toBe('ed25519')
  })
})
