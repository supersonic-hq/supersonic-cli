import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { z } from 'zod'
import {
  DEFAULT_SERVER_URL,
  SUPERSONIC_VERSION,
  loadWorkspaceConfig,
  mcpEndpointForServer,
  normalizeServerUrl,
  resolveConfigDir,
} from './config'
import { MCP_PROTOCOL_VERSION, sendMcpRequest } from './mcp-client'
import {
  detectTerminalEnvironment,
  formatSshPortForwardHint,
  type TerminalEnvironment,
} from './terminal'

export const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'
export const DEFAULT_DEVICE_CLIENT_ID = 'supersonic-cloud'

export const StoredCredentialSchema = z
  .object({
    kind: z.enum(['oauth', 'api_key']),
    server_url: z.url(),
    access_token: z.string().min(1),
    token_type: z.string().default('Bearer'),
    scope: z.string().optional(),
    expires_at: z.string().optional(),
    client_id: z.string().optional(),
    created_at: z.string(),
  })
  .strict()

export type StoredCredential = z.infer<typeof StoredCredentialSchema>

export const CredentialStoreSchema = z
  .object({
    default_server_url: z.url(),
    servers: z.record(z.string(), StoredCredentialSchema),
  })
  .strict()

export type CredentialStore = z.infer<typeof CredentialStoreSchema>

export interface RedactedCredential {
  kind: StoredCredential['kind']
  server_url: string
  token_preview: string
  scope?: string
  expires_at?: string
  created_at: string
}

const OAuthMetadataSchema = z.object({
  issuer: z.url(),
  registration_endpoint: z.url(),
  authorization_endpoint: z.url(),
  device_authorization_endpoint: z.url().optional(),
  token_endpoint: z.url(),
  scopes_supported: z.array(z.string()).default([]),
})

const RegisteredClientSchema = z.object({
  client_id: z.string().min(1),
})

const DeviceAuthResponseSchema = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.url(),
  verification_uri_complete: z.url().optional(),
  expires_in: z.number().int().positive().default(600),
  interval: z.number().int().positive().default(5),
})

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().default('Bearer'),
  expires_in: z.number().int().positive().optional(),
  scope: z.string().optional(),
})

const OAuthErrorResponseSchema = z.object({
  error: z.string(),
  error_description: z.string().optional(),
})

export function credentialsFilePath(configDir: string = resolveConfigDir()): string {
  return join(configDir, 'credentials.json')
}

function writeCredentialStore(store: CredentialStore, configDir: string): string {
  const validated = CredentialStoreSchema.parse(store)
  mkdirSync(configDir, { recursive: true, mode: 0o700 })
  const filePath = credentialsFilePath(configDir)
  writeFileSync(filePath, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
  if (process.platform !== 'win32') {
    chmodSync(filePath, 0o600)
  }
  return filePath
}

export function loadCredentialStore(
  configDir: string = resolveConfigDir(),
): CredentialStore | undefined {
  const filePath = credentialsFilePath(configDir)
  if (!existsSync(filePath)) {
    return undefined
  }
  const raw = readFileSync(filePath, 'utf8')
  const parsed: unknown = JSON.parse(raw)
  return CredentialStoreSchema.parse(parsed)
}

export function saveCredential(
  credential: StoredCredential,
  configDir: string = resolveConfigDir(),
): string {
  const serverUrl = normalizeServerUrl(credential.server_url)
  const validated = StoredCredentialSchema.parse({
    ...credential,
    server_url: serverUrl,
  })

  let existingServers: Record<string, StoredCredential> = {}
  const filePath = credentialsFilePath(configDir)
  if (existsSync(filePath)) {
    try {
      const existing = loadCredentialStore(configDir)
      if (existing) {
        existingServers = { ...existing.servers }
      }
    } catch {
      existingServers = {}
    }
  }

  existingServers[serverUrl] = validated
  return writeCredentialStore(
    {
      default_server_url: serverUrl,
      servers: existingServers,
    },
    configDir,
  )
}

export function loadCredential(
  configDir: string = resolveConfigDir(),
  serverUrl?: string,
): StoredCredential | undefined {
  const store = loadCredentialStore(configDir)
  if (!store) {
    return undefined
  }
  if (serverUrl !== undefined) {
    const normalized = normalizeServerUrl(serverUrl)
    return store.servers[normalized]
  }
  const defaultKey = normalizeServerUrl(store.default_server_url)
  return store.servers[defaultKey] ?? Object.values(store.servers)[0]
}

export type CredentialLoadResult =
  | { status: 'ok'; credential: StoredCredential }
  | { status: 'missing' }
  | { status: 'corrupt'; filePath: string; reason: string }

function describeCredentialStoreError(err: unknown): string {
  if (err instanceof SyntaxError) {
    return 'invalid JSON syntax'
  }
  if (err instanceof z.ZodError) {
    const firstIssue = err.issues[0]
    if (firstIssue) {
      const path = firstIssue.path.length > 0 ? firstIssue.path.join('.') : 'root'
      return `incompatible credential format at "${path}" (${firstIssue.message})`
    }
    return 'incompatible credential format'
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message.trim()
  }
  return 'unreadable or incompatible credential store'
}

export function loadCredentialSafe(
  configDir: string = resolveConfigDir(),
  serverUrl?: string,
): CredentialLoadResult {
  const filePath = credentialsFilePath(configDir)
  if (!existsSync(filePath)) {
    return { status: 'missing' }
  }
  try {
    const credential = loadCredential(configDir, serverUrl)
    if (!credential) {
      return { status: 'missing' }
    }
    return { status: 'ok', credential }
  } catch (err) {
    return {
      status: 'corrupt',
      filePath,
      reason: describeCredentialStoreError(err),
    }
  }
}

export function clearCredential(
  configDir: string = resolveConfigDir(),
  serverUrl?: string,
): boolean {
  const filePath = credentialsFilePath(configDir)
  if (!existsSync(filePath)) {
    return false
  }
  if (serverUrl === undefined) {
    rmSync(filePath, { force: true })
    return true
  }
  const store = loadCredentialStore(configDir)
  if (!store) {
    return false
  }
  const normalized = normalizeServerUrl(serverUrl)
  if (!(normalized in store.servers)) {
    return false
  }
  const nextServers = { ...store.servers }
  delete nextServers[normalized]
  const remainingKeys = Object.keys(nextServers)
  if (remainingKeys.length === 0) {
    rmSync(filePath, { force: true })
    return true
  }
  const nextDefault =
    normalizeServerUrl(store.default_server_url) === normalized
      ? remainingKeys[0]!
      : store.default_server_url
  writeCredentialStore(
    {
      default_server_url: nextDefault,
      servers: nextServers,
    },
    configDir,
  )
  return true
}

export interface ResolveServerUrlOptions {
  serverUrl?: string
  cwd?: string
  configDir?: string
  env?: NodeJS.ProcessEnv
  projectConfig?: { server_url?: string | undefined }
  credential?: { server_url?: string | undefined }
}

/**
 * Unified Supersonic server URL resolution with strict precedence:
 * 1. Explicit `--server` override (`options.serverUrl`)
 * 2. Workspace `.supersonic/config.json` (+ `config.local.json`) `server_url`
 * 3. Active credential's `server_url` in `~/.config/supersonic/credentials.json`
 * 4. Default (`https://gosupersonic.sh`)
 */
export function resolveServerUrl(options: ResolveServerUrlOptions = {}): string {
  if (options.serverUrl?.trim()) {
    return normalizeServerUrl(options.serverUrl)
  }

  let workspaceServerUrl = options.projectConfig?.server_url
  if (!workspaceServerUrl && options.cwd) {
    try {
      workspaceServerUrl = loadWorkspaceConfig(options.cwd).config.server_url
    } catch {
      workspaceServerUrl = undefined
    }
  }
  if (workspaceServerUrl?.trim()) {
    return normalizeServerUrl(workspaceServerUrl)
  }

  let credServerUrl = options.credential?.server_url
  if (!credServerUrl) {
    try {
      const configDir = options.configDir ?? resolveConfigDir(options.env)
      credServerUrl = loadCredential(configDir)?.server_url
    } catch {
      credServerUrl = undefined
    }
  }
  if (credServerUrl?.trim()) {
    return normalizeServerUrl(credServerUrl)
  }

  return DEFAULT_SERVER_URL
}

export function isCredentialFileSecure(configDir: string = resolveConfigDir()): boolean {
  const filePath = credentialsFilePath(configDir)
  if (!existsSync(filePath)) {
    return false
  }
  const mode = statSync(filePath).mode & 0o777
  return (mode & 0o077) === 0
}

export function redactCredential(credential: StoredCredential): RedactedCredential {
  const token = credential.access_token
  const preview =
    token.length <= 8 ? '***' : `${token.slice(0, 4)}…${token.slice(token.length - 4)}`
  return {
    kind: credential.kind,
    server_url: credential.server_url,
    token_preview: preview,
    ...(credential.scope ? { scope: credential.scope } : {}),
    ...(credential.expires_at ? { expires_at: credential.expires_at } : {}),
    created_at: credential.created_at,
  }
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

async function fetchOAuthMetadata(serverUrl: string, signal?: AbortSignal) {
  const metadataUrl = `${normalizeServerUrl(serverUrl)}/.well-known/oauth-authorization-server`
  const response = await fetch(metadataUrl, {
    headers: { accept: 'application/json' },
    ...(signal ? { signal } : {}),
  })
  if (!response.ok) {
    throw new Error(`OAuth metadata discovery failed (HTTP ${String(response.status)})`)
  }
  const raw: unknown = await response.json()
  return OAuthMetadataSchema.parse(raw)
}

async function registerPublicClient(
  registrationEndpoint: string,
  redirectUris: string[],
  grantTypes: string[],
  signal?: AbortSignal,
): Promise<string> {
  const response = await fetch(registrationEndpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      client_name: 'Supersonic CLI',
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
    ...(signal ? { signal } : {}),
  })
  if (!response.ok) {
    throw new Error(`OAuth client registration failed (HTTP ${String(response.status)})`)
  }
  const raw: unknown = await response.json()
  return RegisteredClientSchema.parse(raw).client_id
}

export interface ApiKeyLoginOptions {
  apiKey: string
  serverUrl?: string
  configDir?: string
  signal?: AbortSignal
}

export async function loginWithApiKey(options: ApiKeyLoginOptions): Promise<RedactedCredential> {
  const apiKey = options.apiKey.trim()
  if (!apiKey) {
    throw new Error('API key must not be empty')
  }

  const serverUrl = normalizeServerUrl(options.serverUrl ?? DEFAULT_SERVER_URL)
  const mcpEndpoint = mcpEndpointForServer(serverUrl)

  await sendMcpRequest({
    endpoint: mcpEndpoint,
    token: apiKey,
    method: 'initialize',
    params: {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'supersonic-cli', version: SUPERSONIC_VERSION },
    },
    ...(options.signal ? { signal: options.signal } : {}),
  })

  const credential: StoredCredential = {
    kind: 'api_key',
    server_url: serverUrl,
    access_token: apiKey,
    token_type: 'Bearer',
    created_at: new Date().toISOString(),
  }

  saveCredential(credential, options.configDir)
  return redactCredential(credential)
}

export interface DeviceVerificationPrompt {
  userCode: string
  verificationUri: string
  verificationUriComplete?: string
}

export interface OAuthDeviceLoginOptions {
  serverUrl?: string
  configDir?: string
  clientId?: string
  onVerification?: (prompt: DeviceVerificationPrompt) => void | Promise<void>
  pollIntervalMs?: number
  maxAttempts?: number
  signal?: AbortSignal
}

export async function loginWithOAuthDevice(
  options: OAuthDeviceLoginOptions = {},
): Promise<RedactedCredential> {
  const serverUrl = normalizeServerUrl(options.serverUrl ?? DEFAULT_SERVER_URL)
  const mcpEndpoint = mcpEndpointForServer(serverUrl)
  const metadata = await fetchOAuthMetadata(serverUrl, options.signal)
  const deviceEndpoint = metadata.device_authorization_endpoint ?? `${serverUrl}/api/mcp/device`
  const clientId = options.clientId ?? DEFAULT_DEVICE_CLIENT_ID
  const scope = metadata.scopes_supported[0] ?? 'project:work'

  const deviceParams = new URLSearchParams({
    client_id: clientId,
    resource: mcpEndpoint,
    scope,
  })
  const deviceRes = await fetch(deviceEndpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: deviceParams.toString(),
    ...(options.signal ? { signal: options.signal } : {}),
  })
  if (!deviceRes.ok) {
    throw new Error(`Device authorization failed (HTTP ${String(deviceRes.status)})`)
  }
  const deviceRaw: unknown = await deviceRes.json()
  const device = DeviceAuthResponseSchema.parse(deviceRaw)

  if (options.onVerification) {
    await options.onVerification({
      userCode: device.user_code,
      verificationUri: device.verification_uri,
      ...(device.verification_uri_complete
        ? { verificationUriComplete: device.verification_uri_complete }
        : {}),
    })
  }

  let intervalMs = options.pollIntervalMs ?? device.interval * 1000
  const maxAttempts = options.maxAttempts ?? 120

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      throw new Error('OAuth device login cancelled')
    }

    await delay(intervalMs, options.signal)

    const body = new URLSearchParams({
      grant_type: DEVICE_GRANT_TYPE,
      client_id: clientId,
      device_code: device.device_code,
      resource: mcpEndpoint,
    })

    const tokenRes = await fetch(metadata.token_endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: body.toString(),
      ...(options.signal ? { signal: options.signal } : {}),
    })

    const raw: unknown = await tokenRes.json()
    if (tokenRes.ok) {
      const token = TokenResponseSchema.parse(raw)
      const expiresAt = token.expires_in
        ? new Date(Date.now() + token.expires_in * 1000).toISOString()
        : undefined
      const credential: StoredCredential = {
        kind: 'oauth',
        server_url: serverUrl,
        access_token: token.access_token,
        token_type: token.token_type,
        client_id: clientId,
        ...(token.scope ? { scope: token.scope } : {}),
        ...(expiresAt ? { expires_at: expiresAt } : {}),
        created_at: new Date().toISOString(),
      }
      saveCredential(credential, options.configDir)
      return redactCredential(credential)
    }

    const errParsed = OAuthErrorResponseSchema.safeParse(raw)
    if (errParsed.success && errParsed.data.error === 'authorization_pending') {
      continue
    }
    if (errParsed.success && errParsed.data.error === 'slow_down') {
      intervalMs += 5_000
      continue
    }

    const reason = errParsed.success ? errParsed.data.error : `HTTP ${String(tokenRes.status)}`
    throw new Error(`OAuth device login failed: ${reason}`)
  }

  throw new Error('OAuth device login timed out waiting for approval')
}

export type LoginMethod = 'api_key' | 'device' | 'loopback'

export interface ResolveLoginMethodOptions {
  apiKey?: string
  deviceFlag?: boolean
  loopbackFlag?: boolean
  callbackPort?: number
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}

export interface ResolvedLoginMethod {
  method: LoginMethod
  environment: TerminalEnvironment
  callbackPort?: number
  sshForwardHint?: string
}

export function validateCallbackPort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid callback port "${String(port)}": expected an integer from 1 to 65535`)
  }
  return port
}

export function resolveLoginMethod(options: ResolveLoginMethodOptions = {}): ResolvedLoginMethod {
  const environment = detectTerminalEnvironment({
    ...(options.env ? { env: options.env } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
  })

  if (options.apiKey !== undefined) {
    return { method: 'api_key', environment }
  }

  if (options.deviceFlag) {
    return { method: 'device', environment }
  }

  const callbackPort =
    options.callbackPort !== undefined ? validateCallbackPort(options.callbackPort) : undefined

  if (options.loopbackFlag || callbackPort !== undefined) {
    const sshForwardHint =
      environment.isSsh && callbackPort !== undefined
        ? formatSshPortForwardHint(callbackPort)
        : undefined
    return {
      method: 'loopback',
      environment,
      ...(callbackPort !== undefined ? { callbackPort } : {}),
      ...(sshForwardHint ? { sshForwardHint } : {}),
    }
  }

  const envApiKey = options.env?.['SUPERSONIC_API_KEY']?.trim()
  if (envApiKey) {
    return { method: 'api_key', environment }
  }

  if (environment.isHeadless) {
    return { method: 'device', environment }
  }

  return { method: 'loopback', environment }
}

export interface OAuthLoopbackCallbackInfo {
  port: number
  redirectUri: string
}

export interface OAuthLoopbackLoginOptions {
  serverUrl?: string
  configDir?: string
  callbackPort?: number
  onAuthorizeUrl: (authorizeUrl: string, info: OAuthLoopbackCallbackInfo) => void | Promise<void>
  timeoutMs?: number
  signal?: AbortSignal
}

export async function loginWithOAuthLoopback(
  options: OAuthLoopbackLoginOptions,
): Promise<RedactedCredential> {
  const serverUrl = normalizeServerUrl(options.serverUrl ?? DEFAULT_SERVER_URL)
  const mcpEndpoint = mcpEndpointForServer(serverUrl)
  const metadata = await fetchOAuthMetadata(serverUrl, options.signal)
  const { verifier, challenge } = createPkcePair()
  const state = randomBytes(16).toString('base64url')
  const listenPort =
    options.callbackPort !== undefined ? validateCallbackPort(options.callbackPort) : 0

  const callbackPromise = startLoopbackCallbackServer(
    state,
    options.timeoutMs ?? 120_000,
    listenPort,
    options.signal,
  )
  const { port, waitForCode, close } = await callbackPromise

  try {
    const redirectUri = `http://127.0.0.1:${String(port)}/callback`
    const clientId = await registerPublicClient(
      metadata.registration_endpoint,
      [redirectUri],
      ['authorization_code'],
      options.signal,
    )

    const scope = metadata.scopes_supported[0] ?? 'mcp'
    const authUrl = new URL(metadata.authorization_endpoint)
    authUrl.searchParams.set('client_id', clientId)
    authUrl.searchParams.set('redirect_uri', redirectUri)
    authUrl.searchParams.set('response_type', 'code')
    authUrl.searchParams.set('code_challenge', challenge)
    authUrl.searchParams.set('code_challenge_method', 'S256')
    authUrl.searchParams.set('state', state)
    authUrl.searchParams.set('resource', mcpEndpoint)
    authUrl.searchParams.set('scope', scope)

    await options.onAuthorizeUrl(authUrl.toString(), { port, redirectUri })
    const code = await waitForCode

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      redirect_uri: redirectUri,
      resource: mcpEndpoint,
      code,
      code_verifier: verifier,
    })

    const tokenRes = await fetch(metadata.token_endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: body.toString(),
      ...(options.signal ? { signal: options.signal } : {}),
    })

    if (!tokenRes.ok) {
      throw new Error(`OAuth token exchange failed (HTTP ${String(tokenRes.status)})`)
    }

    const tokenRaw: unknown = await tokenRes.json()
    const token = TokenResponseSchema.parse(tokenRaw)
    const expiresAt = token.expires_in
      ? new Date(Date.now() + token.expires_in * 1000).toISOString()
      : undefined
    const credential: StoredCredential = {
      kind: 'oauth',
      server_url: serverUrl,
      access_token: token.access_token,
      token_type: token.token_type,
      client_id: clientId,
      ...(token.scope ? { scope: token.scope } : {}),
      ...(expiresAt ? { expires_at: expiresAt } : {}),
      created_at: new Date().toISOString(),
    }
    saveCredential(credential, options.configDir)
    return redactCredential(credential)
  } finally {
    await close()
  }
}

interface LoopbackHandle {
  port: number
  waitForCode: Promise<string>
  close: () => Promise<void>
}

function startLoopbackCallbackServer(
  expectedState: string,
  timeoutMs: number,
  listenPort: number,
  signal?: AbortSignal,
): Promise<LoopbackHandle> {
  return new Promise((resolveStart, rejectStart) => {
    let settleCode!: (code: string) => void
    let rejectCode!: (err: Error) => void

    const waitForCode = new Promise<string>((res, rej) => {
      settleCode = res
      rejectCode = rej
    })

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (reqUrl.pathname !== '/callback') {
        res.statusCode = 404
        res.end('Not found')
        return
      }

      const errorParam = reqUrl.searchParams.get('error')
      if (errorParam) {
        res.statusCode = 400
        res.end('Supersonic authorization denied. You may close this window.')
        rejectCode(new Error(`OAuth authorization denied: ${errorParam}`))
        return
      }

      const state = reqUrl.searchParams.get('state')
      const code = reqUrl.searchParams.get('code')
      if (state !== expectedState || !code) {
        res.statusCode = 400
        res.end('Invalid OAuth callback parameters.')
        rejectCode(new Error('Invalid OAuth callback state or missing code'))
        return
      }

      res.statusCode = 200
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(
        '<html><body><h1>Signed in to Supersonic</h1><p>You may close this tab.</p></body></html>',
      )
      settleCode(code)
    })

    const timer = setTimeout(() => {
      rejectCode(new Error('OAuth loopback login timed out'))
    }, timeoutMs)

    const onAbort = () => {
      rejectCode(new Error('OAuth loopback login cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    server.once('error', rejectStart)
    server.listen(listenPort, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        clearTimeout(timer)
        rejectStart(new Error('Failed to bind loopback callback port'))
        return
      }
      resolveStart({
        port: addr.port,
        waitForCode,
        close: () =>
          new Promise<void>((res) => {
            clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
            server.close(() => {
              res()
            })
          }),
      })
    })
  })
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve()
  }
  return new Promise((resolveDelay, rejectDelay) => {
    const timer = setTimeout(resolveDelay, ms)
    if (signal) {
      const onAbort = () => {
        clearTimeout(timer)
        rejectDelay(new Error('Aborted'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}
