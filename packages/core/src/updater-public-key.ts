/**
 * Pinned Ed25519 release signing public key (SPKI PEM) for `cli-ota`.
 *
 * Provisioned in ENG-456 (`supersonic-hq/supersonic-cli` `OTA_SIGNING_KEY` secret) and
 * pinned in ENG-455 to enforce mandatory Ed25519 manifest signature verification
 * (`SHA256SUMS.txt.sig`) on every standalone CLI update. Never fetch this key from the
 * network or release assets.
 */
export const SUPERSONIC_OTA_PUBLIC_KEY: string = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAXWeA+Ksa3lemMzC65n9fnqnwkmllGdZaH8ugMFH7OCg=
-----END PUBLIC KEY-----
`
