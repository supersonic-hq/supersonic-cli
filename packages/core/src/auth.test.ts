import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  clearCredential,
  createPkcePair,
  isCredentialFileSecure,
  loadCredential,
  loginWithApiKey,
  loginWithOAuthDevice,
  loginWithOAuthLoopback,
  redactCredential,
} from './auth'
import { createMcpHandler, createTestServer } from './testing/msw'

const TEST_SERVER = 'https://supersonic.test'
const server = createTestServer()
const tempDirs: string[] = []

function makeConfigDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-auth-'))
  tempDirs.push(dir)
  return dir
}

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'bypass' })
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

describe('auth credential storage & API key login', () => {
  it('validates API key via /mcp initialize, stores with 0600 permissions, and redacts token', async () => {
    const configDir = makeConfigDir()
    let seenAuth: string | null = null

    server.use(
      createMcpHandler((_body, request) => {
        seenAuth = request.headers.get('authorization')
        return { protocolVersion: '2025-03-26', capabilities: {} }
      }, `${TEST_SERVER}/mcp`),
    )

    const result = await loginWithApiKey({
      apiKey: 'sup_key_1234567890abcdef',
      serverUrl: TEST_SERVER,
      configDir,
    })

    expect(seenAuth).toBe('Bearer sup_key_1234567890abcdef')
    expect(result.kind).toBe('api_key')
    expect(result.token_preview).toBe('sup_…cdef')
    expect(result.token_preview).not.toContain('1234567890')
    expect(isCredentialFileSecure(configDir)).toBe(true)

    const loaded = loadCredential(configDir)
    expect(loaded?.access_token).toBe('sup_key_1234567890abcdef')
    expect(redactCredential(loaded!).token_preview).toBe('sup_…cdef')

    expect(clearCredential(configDir)).toBe(true)
    expect(clearCredential(configDir)).toBe(false)
    expect(loadCredential(configDir)).toBeUndefined()
  })

  it('rejects empty API keys', async () => {
    await expect(loginWithApiKey({ apiKey: '   ', serverUrl: TEST_SERVER })).rejects.toThrow(
      /must not be empty/,
    )
  })
})

describe('OAuth device and loopback flows', () => {
  it('completes OAuth device flow with authorization_pending retry via MSW', async () => {
    const configDir = makeConfigDir()
    let pollAttempts = 0
    let promptedCode = ''

    server.use(
      http.get(`${TEST_SERVER}/.well-known/oauth-authorization-server`, () =>
        HttpResponse.json({
          issuer: TEST_SERVER,
          registration_endpoint: `${TEST_SERVER}/api/mcp/register`,
          authorization_endpoint: `${TEST_SERVER}/authorize`,
          device_authorization_endpoint: `${TEST_SERVER}/api/mcp/device`,
          token_endpoint: `${TEST_SERVER}/oauth/token`,
          scopes_supported: ['mcp'],
        }),
      ),
      http.post(`${TEST_SERVER}/api/mcp/register`, () =>
        HttpResponse.json({ client_id: 'cli-device-1' }, { status: 201 }),
      ),
      http.post(`${TEST_SERVER}/api/mcp/device`, () =>
        HttpResponse.json({
          device_code: 'dev-code-1',
          user_code: 'ABCD-1234',
          verification_uri: `${TEST_SERVER}/device`,
          verification_uri_complete: `${TEST_SERVER}/device?user_code=ABCD-1234`,
          expires_in: 600,
          interval: 1,
        }),
      ),
      http.post(`${TEST_SERVER}/oauth/token`, () => {
        pollAttempts += 1
        if (pollAttempts === 1) {
          return HttpResponse.json({ error: 'authorization_pending' }, { status: 400 })
        }
        return HttpResponse.json({
          access_token: 'oauth_tok_device_9999',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'mcp',
        })
      }),
    )

    const result = await loginWithOAuthDevice({
      serverUrl: TEST_SERVER,
      configDir,
      pollIntervalMs: 1,
      onVerification: (prompt) => {
        promptedCode = prompt.userCode
      },
    })

    expect(promptedCode).toBe('ABCD-1234')
    expect(pollAttempts).toBe(2)
    expect(result.kind).toBe('oauth')
    expect(loadCredential(configDir)?.access_token).toBe('oauth_tok_device_9999')
  })

  it('completes OAuth PKCE loopback flow via ephemeral localhost callback and MSW', async () => {
    const configDir = makeConfigDir()
    let exchangedCode = ''
    let exchangedVerifier = ''

    server.use(
      http.get(`${TEST_SERVER}/.well-known/oauth-authorization-server`, () =>
        HttpResponse.json({
          issuer: TEST_SERVER,
          registration_endpoint: `${TEST_SERVER}/api/mcp/register`,
          authorization_endpoint: `${TEST_SERVER}/authorize`,
          token_endpoint: `${TEST_SERVER}/oauth/token`,
          scopes_supported: ['mcp'],
        }),
      ),
      http.post(`${TEST_SERVER}/api/mcp/register`, () =>
        HttpResponse.json({ client_id: 'cli-loopback-1' }, { status: 201 }),
      ),
      http.post(`${TEST_SERVER}/oauth/token`, async ({ request }) => {
        const text = await request.text()
        const params = new URLSearchParams(text)
        exchangedCode = params.get('code') ?? ''
        exchangedVerifier = params.get('code_verifier') ?? ''
        return HttpResponse.json({
          access_token: 'oauth_tok_loopback_8888',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'mcp',
        })
      }),
    )

    const result = await loginWithOAuthLoopback({
      serverUrl: TEST_SERVER,
      configDir,
      onAuthorizeUrl: async (authorizeUrl) => {
        const parsed = new URL(authorizeUrl)
        const redirectUri = parsed.searchParams.get('redirect_uri')!
        const state = parsed.searchParams.get('state')!
        expect(parsed.searchParams.get('code_challenge_method')).toBe('S256')
        const cbRes = await fetch(
          `${redirectUri}?code=auth-code-42&state=${encodeURIComponent(state)}`,
        )
        expect(cbRes.status).toBe(200)
      },
    })

    expect(exchangedCode).toBe('auth-code-42')
    expect(exchangedVerifier.length).toBeGreaterThan(20)
    expect(result.kind).toBe('oauth')
    expect(loadCredential(configDir)?.access_token).toBe('oauth_tok_loopback_8888')
  })

  it('generates distinct PKCE verifier and S256 challenge', () => {
    const pair = createPkcePair()
    expect(pair.verifier).not.toBe(pair.challenge)
    expect(pair.challenge.length).toBeGreaterThan(30)
  })
})
