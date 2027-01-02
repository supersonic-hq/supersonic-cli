import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CLI_OTA_BUSY_CODE, CLI_OTA_BUSY_MESSAGE, SUPERSONIC_VERSION } from '@supersonic/core'
import { createTestServer } from '@supersonic/core/testing/msw'
import { http, HttpResponse, passthrough } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { main } from './index'

const TEST_SERVER = 'https://main-cli.supersonic.test'
const server = createTestServer()
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-main-'))
  tempDirs.push(dir)
  return dir
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' })
})

afterEach(() => {
  server.resetHandlers()
  vi.restoreAllMocks()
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

describe('CLI main entrypoint', () => {
  it('writes stdout and returns 0 on --version', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const code = await main(['--version'])
    expect(code).toBe(0)
    expect(SUPERSONIC_VERSION).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
    expect(stdoutSpy).toHaveBeenCalledWith(`${SUPERSONIC_VERSION}\n`)
  })

  it('writes stderr and returns 1 on unknown command', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const code = await main(['bad-cmd'])
    expect(code).toBe(1)
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('Unknown command: bad-cmd'))
  })

  it('aborts main() before dispatch with exit 1 when cli-ota throws CLI_OTA_BUSY', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const code = await main(['--version'], {
      cacheDir: makeTempDir(),
      updater: {
        execPath: '/usr/local/bin/supersonic',
        argv1: '/$bunfs/root/supersonic',
        autoUpdateImpl: async () => {
          throw Object.assign(new Error('busy'), { code: CLI_OTA_BUSY_CODE })
        },
      },
    })
    expect(code).toBe(1)
    expect(stdoutSpy).not.toHaveBeenCalled()
    expect(stderrSpy).toHaveBeenCalledWith(`${CLI_OTA_BUSY_MESSAGE}\n`)
  })

  it('streams RFC 8628 device URL and user code to process.stdout before OAuth resolves without duplicates', async () => {
    const configDir = makeTempDir()
    let resolveTokenGate: (() => void) | undefined
    const tokenGate = new Promise<void>((resolve) => {
      resolveTokenGate = resolve
    })
    let tokenReleased = false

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
        HttpResponse.json({ client_id: 'main-device-client' }, { status: 201 }),
      ),
      http.post(`${TEST_SERVER}/api/mcp/device`, () =>
        HttpResponse.json({
          device_code: 'live-dev-code',
          user_code: 'LIVE-4321',
          verification_uri: `${TEST_SERVER}/device`,
          verification_uri_complete: `${TEST_SERVER}/device?user_code=LIVE-4321`,
          expires_in: 600,
          interval: 1,
        }),
      ),
      http.post(`${TEST_SERVER}/oauth/token`, async () => {
        await tokenGate
        tokenReleased = true
        return HttpResponse.json({
          access_token: 'oauth_tok_main_device_1234',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'mcp',
        })
      }),
    )

    const written: string[] = []
    let resolvePromptSeen: (() => void) | undefined
    const promptSeen = new Promise<void>((resolve) => {
      resolvePromptSeen = resolve
    })

    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      written.push(text)
      if (written.join('').includes('Direct link:')) {
        resolvePromptSeen?.()
      }
      return true
    })

    const mainPromise = main(['login', '--server', TEST_SERVER], {
      configDir,
      env: { SSH_CONNECTION: '192.168.1.10 51234 192.168.1.20 22' },
      platform: 'linux',
      openBrowser: () => {},
    })

    await promptSeen

    const liveBeforeResolve = written.join('')
    expect(tokenReleased).toBe(false)
    expect(liveBeforeResolve).toContain('SSH session detected; using RFC 8628 device code login.')
    expect(liveBeforeResolve).toContain(`${TEST_SERVER}/device`)
    expect(liveBeforeResolve).toContain('Enter code: LIVE-4321')
    expect(liveBeforeResolve).toContain(`${TEST_SERVER}/device?user_code=LIVE-4321`)
    expect(liveBeforeResolve).not.toContain('Signed in to')

    resolveTokenGate?.()
    const code = await mainPromise

    const allOutput = written.join('')
    expect(code).toBe(0)
    expect(allOutput).toContain('via OAuth device flow')
    expect(
      countOccurrences(allOutput, 'SSH session detected; using RFC 8628 device code login.'),
    ).toBe(1)
    expect(countOccurrences(allOutput, 'Enter code: LIVE-4321')).toBe(1)
    expect(countOccurrences(allOutput, 'Direct link:')).toBe(1)
    expect(countOccurrences(allOutput, 'via OAuth device flow')).toBe(1)
  })

  it('streams ssh -L forwarding hint and authorize URL to process.stdout before OAuth callback completes without duplicates', async () => {
    const configDir = makeTempDir()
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
      http.get(`http://127.0.0.1:${String(freePort)}/callback`, () => passthrough()),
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
        HttpResponse.json({ client_id: 'main-loopback-client' }, { status: 201 }),
      ),
      http.post(`${TEST_SERVER}/oauth/token`, () =>
        HttpResponse.json({
          access_token: 'oauth_tok_main_loopback_5555',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'mcp',
        }),
      ),
    )

    const written: string[] = []
    let resolveAuthPrompt: ((url: string) => void) | undefined
    const authPromptSeen = new Promise<string>((resolve) => {
      resolveAuthPrompt = resolve
    })

    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      written.push(text)
      const start = text.indexOf(`${TEST_SERVER}/authorize?`)
      if (start !== -1) {
        const rest = text.slice(start)
        const end = rest.indexOf('\u001b')
        const urlStr = (end === -1 ? rest : rest.slice(0, end)).trim()
        resolveAuthPrompt?.(urlStr)
      }
      return true
    })

    const mainPromise = main(
      ['login', '--server', TEST_SERVER, '--callback-port', String(freePort)],
      {
        configDir,
        env: { SSH_CLIENT: '10.0.0.1 40000 22' },
        platform: 'linux',
        openBrowser: () => {},
      },
    )

    const authorizeUrl = await authPromptSeen
    const sshHint = `ssh -L 127.0.0.1:${String(freePort)}:127.0.0.1:${String(freePort)}`
    const liveBeforeCallback = written.join('')
    expect(liveBeforeCallback).toContain(sshHint)
    expect(liveBeforeCallback).toContain('Open in your browser:')
    expect(liveBeforeCallback).not.toContain('Signed in to')

    const parsed = new URL(authorizeUrl)
    const redirectUri = parsed.searchParams.get('redirect_uri')!
    const state = parsed.searchParams.get('state')!
    await fetch(`${redirectUri}?code=main-loop-code&state=${encodeURIComponent(state)}`)

    const code = await mainPromise
    const allOutput = written.join('')
    expect(code).toBe(0)
    expect(countOccurrences(allOutput, sshHint)).toBe(1)
    expect(countOccurrences(allOutput, 'Open in your browser:')).toBe(1)
    expect(countOccurrences(allOutput, 'via OAuth browser flow')).toBe(1)
  })
})
