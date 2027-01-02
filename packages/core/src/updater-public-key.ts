/**
 * Pinned Ed25519 release signing public key (SPKI PEM) for `cli-ota`.
 *
 * Phase 1 (ENG-453): Left `undefined` until the dedicated signing keypair is provisioned
 * and the first signed GitHub Release (`SHA256SUMS.txt.sig`) lands in ENG-456.
 * Phase 3 (ENG-455): Paste the verified `public.pem` here to enforce Ed25519 manifest
 * signature verification on every standalone CLI update.
 */
export const SUPERSONIC_OTA_PUBLIC_KEY: string | undefined = undefined
