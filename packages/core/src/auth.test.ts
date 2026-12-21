import { createServer } from 'node:net'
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
  resolveLoginMethod,
  validateCallbackPort,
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
    let seenProtocolVersion: unknown

    server.use(
      createMcpHandler((body, request) => {
        seenAuth = request.headers.get('authorization')
        if (body.method === 'initialize') {
          seenProtocolVersion = body.params?.['protocolVersion']
        }
        return { protocolVersion: '2025-11-25', capabilities: {} }
      }, `${TEST_SERVER}/mcp`),
    )

    const result = await loginWithApiKey({
      apiKey: 'sup_key_1234567890abcdef',
      serverUrl: TEST_SERVER,
      configDir,
    })

    expect(seenAuth).toBe('Bearer sup_key_1234567890abcdef')
    expect(seenProtocolVersion).toBe('2025-11-25')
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
  it('completes OAuth device flow using supersonic-cloud form-encoded request and authorization_pending retry via MSW', async () => {
    const configDir = makeConfigDir()
    let pollAttempts = 0
    let promptedCode = ''
    let seenDeviceContentType = ''
    let seenDeviceClientId = ''
    let registerCalled = false

    server.use(
      http.get(`${TEST_SERVER}/.well-known/oauth-authorization-server`, () =>
        HttpResponse.json({
          issuer: TEST_SERVER,
          registration_endpoint: `${TEST_SERVER}/api/mcp/register`,
          authorization_endpoint: `${TEST_SERVER}/authorize`,
          device_authorization_endpoint: `${TEST_SERVER}/api/mcp/device`,
          token_endpoint: `${TEST_SERVER}/oauth/token`,
          scopes_supported: ['project:work'],
        }),
      ),
      http.post(`${TEST_SERVER}/api/mcp/register`, () => {
        registerCalled = true
        return HttpResponse.json({ error: 'invalid_client_metadata' }, { status: 400 })
      }),
      http.post(`${TEST_SERVER}/api/mcp/device`, async ({ request }) => {
        seenDeviceContentType = request.headers.get('content-type') ?? ''
        const params = new URLSearchParams(await request.text())
        seenDeviceClientId = params.get('client_id') ?? ''
        return HttpResponse.json({
          device_code: 'dev-code-1',
          user_code: 'ABCD-1234',
          verification_uri: `${TEST_SERVER}/device`,
          verification_uri_complete: `${TEST_SERVER}/device?user_code=ABCD-1234`,
          expires_in: 600,
          interval: 1,
        })
      }),
      http.post(`${TEST_SERVER}/oauth/token`, () => {
        pollAttempts += 1
        if (pollAttempts === 1) {
          return HttpResponse.json({ error: 'authorization_pending' }, { status: 400 })
        }
        return HttpResponse.json({
          access_token: 'oauth_tok_device_9999',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'project:work',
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

    expect(registerCalled).toBe(false)
    expect(seenDeviceContentType).toContain('application/x-www-form-urlencoded')
    expect(seenDeviceClientId).toBe('supersonic-cloud')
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

  it('supports pinned callbackPort in OAuth loopback flow', async () => {
    const configDir = makeConfigDir()
    const freePort = await new Promise<number>((resolvePort, rejectPort) => {
      const probe = createServer()
      probe.once('error', rejectPort)
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address()
        if (!addr || typeof addr === 'string') {
          rejectPort(new Error('no port'))
          return
        }
        const port = addr.port
        probe.close(() => {
          resolvePort(port)
        })
      })
    })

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
        HttpResponse.json({ client_id: 'cli-loopback-pinned' }, { status: 201 }),
      ),
      http.post(`${TEST_SERVER}/oauth/token`, () =>
        HttpResponse.json({
          access_token: 'oauth_tok_pinned_7777',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'mcp',
        }),
      ),
    )

    let seenPort = 0
    const result = await loginWithOAuthLoopback({
      serverUrl: TEST_SERVER,
      configDir,
      callbackPort: freePort,
      onAuthorizeUrl: async (authorizeUrl, info) => {
        seenPort = info.port
        const parsed = new URL(authorizeUrl)
        const state = parsed.searchParams.get('state')!
        expect(info.redirectUri).toBe(`http://127.0.0.1:${String(freePort)}/callback`)
        const cbRes = await fetch(
          `${info.redirectUri}?code=pinned-code&state=${encodeURIComponent(state)}`,
        )
        expect(cbRes.status).toBe(200)
      },
    })

    expect(seenPort).toBe(freePort)
    expect(result.kind).toBe('oauth')
    expect(loadCredential(configDir)?.access_token).toBe('oauth_tok_pinned_7777')
  })

  it('resolves login method cleanly across SSH, headless Linux, GUI, env API key, and pinned callback port', () => {
    expect(
      resolveLoginMethod({ env: { SSH_CONNECTION: '1.2.3.4 111 5.6.7.8 22' }, platform: 'linux' }),
    ).toMatchObject({
      method: 'device',
      environment: { isSsh: true, isHeadless: true, canOpenLocalBrowser: false },
    })

    expect(resolveLoginMethod({ env: {}, platform: 'linux' })).toMatchObject({
      method: 'device',
      environment: { isSsh: false, isHeadless: true, reason: 'no_display' },
    })

    expect(resolveLoginMethod({ env: {}, platform: 'darwin' })).toMatchObject({
      method: 'loopback',
      environment: { isSsh: false, isHeadless: false, canOpenLocalBrowser: true },
    })

    expect(
      resolveLoginMethod({
        env: { SSH_TTY: '/dev/pts/2' },
        platform: 'linux',
        callbackPort: 44123,
      }),
    ).toMatchObject({
      method: 'loopback',
      callbackPort: 44123,
      sshForwardHint: 'ssh -L 127.0.0.1:44123:127.0.0.1:44123 <remote-host>',
    })

    expect(
      resolveLoginMethod({
        env: { SSH_CLIENT: '1.2.3.4 222 22', SUPERSONIC_API_KEY: 'sup_env_key' },
        platform: 'linux',
      }).method,
    ).toBe('api_key')

    expect(() => validateCallbackPort(0)).toThrow(/Invalid callback port/)
    expect(() => validateCallbackPort(70000)).toThrow(/Invalid callback port/)
  })
})
