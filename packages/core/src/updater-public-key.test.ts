import { createPublicKey } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { SUPERSONIC_OTA_PUBLIC_KEY } from './updater-public-key'

describe('updater-public-key', () => {
  it('exports either undefined (Phase 1 rollout) or a valid Ed25519 SPKI PEM key', () => {
    if (SUPERSONIC_OTA_PUBLIC_KEY === undefined) {
      expect(SUPERSONIC_OTA_PUBLIC_KEY).toBeUndefined()
      return
    }
    expect(SUPERSONIC_OTA_PUBLIC_KEY.trim().startsWith('-----BEGIN PUBLIC KEY-----')).toBe(true)
    const key = createPublicKey(SUPERSONIC_OTA_PUBLIC_KEY)
    expect(key.asymmetricKeyType).toBe('ed25519')
  })
})
