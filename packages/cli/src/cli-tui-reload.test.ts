import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CLI_OTA_BUSY_CODE,
  CLI_OTA_BUSY_MESSAGE,
  GITHUB_RELEASES_DOWNLOAD_BASE,
  GITHUB_RELEASES_LATEST_URL,
  GITHUB_REPO,
  getLastAccessedBoardId,
} from '@supersonic/core'
import { createTestServer } from '@supersonic/core/testing/msw'
import { http, HttpResponse } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  buildTuiReloadArgs,
  buildTuiReloadSpawnSpec,
  executeTuiUpdateAndReload,
} from './cli-tui-reload'

const server = createTestServer()
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-cli-tui-reload-'))
  tempDirs.push(dir)
  return dir
}

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' })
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

describe('cli-tui-reload', () => {
  it('builds reload args and spawn specs preserving board scoping and runner state', () => {
    expect(
      buildTuiReloadArgs({
        originalArgs: ['--theme', 'dark', '--run'],
        projectId: 'p-1',
        activeBoardId: 'b-1',
        runnerEnabled: true,
      }),
    ).toEqual(['--theme', 'dark', '--project', 'p-1', '--run'])

    expect(
      buildTuiReloadSpawnSpec({
        originalArgs: [],
        projectId: 'p-1',
        activeBoardId: 'b-1',
        runnerEnabled: false,
        cwd: '/tmp/repo',
        env: {},
        updateChannel: 'standalone',
        binaryPath: '/usr/local/bin/supersonic',
      }),
    ).toEqual({
      command: '/usr/local/bin/supersonic',
      args: ['tui', '--project', 'p-1'],
      cwd: '/tmp/repo',
      env: {},
    })
  })

  it('relaunch path (Case A): relaunches immediately when result.json reports updated, with bounded CLI_OTA_BUSY retry', async () => {
    const dir = makeTempDir()
    const cacheDir = makeTempDir()
    const statePath = join(dir, 'result.json')
    writeFileSync(
      statePath,
      JSON.stringify({ checkedAt: Date.now(), status: 'updated', latestVersion: '0.55.0' }),
    )

    let attempts = 0
    const specs: Array<{ command: string; args: readonly string[] }> = []
    const res = await executeTuiUpdateAndReload({
      originalArgs: ['--theme', 'dark'],
      reloadRequest: {
        boardId: 'b-2',
        runnerEnabled: true,
        noticeKind: 'staged',
        targetVersion: '0.55.0',
      },
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      cwd: dir,
      cacheDir,
      env: {},
      platform: 'darwin',
      currentVersion: '0.54.0',
      updateChannel: 'standalone',
      updateBinaryPath: '/Users/dev/.local/bin/supersonic',
      otaStatePath: statePath,
      updater: { reloadRetryDelaysMs: [1, 1, 1] },
      relaunchProcess: async (spec) => {
        attempts += 1
        specs.push({ command: spec.command, args: spec.args })
        if (attempts < 3) {
          throw Object.assign(new Error('busy'), { code: CLI_OTA_BUSY_CODE })
        }
        return 0
      },
    })

    expect(res).toEqual({ exitCode: 0, stdout: '', stderr: '' })
    expect(attempts).toBe(3)
    expect(specs[0]).toEqual({
      command: '/Users/dev/.local/bin/supersonic',
      args: ['tui', '--theme', 'dark', '--project', 'p-1', '--run'],
    })
    expect(getLastAccessedBoardId(cacheDir, 'https://gosupersonic.sh', 'p-1')).toBe('b-2')

    // Exhausted retries on CLI_OTA_BUSY return exit code 1 with clear stderr message
    const exhausted = await executeTuiUpdateAndReload({
      originalArgs: [],
      reloadRequest: {
        boardId: 'b-2',
        runnerEnabled: false,
        noticeKind: 'staged',
        targetVersion: '0.55.0',
      },
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      cwd: dir,
      cacheDir,
      env: {},
      platform: 'darwin',
      currentVersion: '0.54.0',
      updateChannel: 'standalone',
      updateBinaryPath: '/Users/dev/.local/bin/supersonic',
      otaStatePath: statePath,
      updater: { reloadRetryDelaysMs: [1, 1] },
      relaunchProcess: async () => {
        throw Object.assign(new Error('still busy'), { code: CLI_OTA_BUSY_CODE })
      },
    })
    expect(exhausted).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `${CLI_OTA_BUSY_MESSAGE}\n`,
    })
  })

  it('pending-while-open path (Case B): applies standalone update (with verifyArgs & publicKey) and relaunches preserving board & --run', async () => {
    const dir = makeTempDir()
    const cacheDir = makeTempDir()
    const binPath = join(dir, 'supersonic')
    writeFileSync(binPath, '#!/bin/sh\necho "0.54.0"\n', 'utf8')
    chmodSync(binPath, 0o755)

    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' })
    const assetName = 'supersonic-darwin-arm64'
    const newBinary = Buffer.from('#!/bin/sh\necho "0.55.0"\n', 'utf8')
    const manifestBytes = Buffer.from(
      `${createHash('sha256').update(newBinary).digest('hex')}  ${assetName}\n`,
      'utf8',
    )
    const signature = sign(
      null,
      Buffer.concat([Buffer.from(`cli-ota/v1\n${GITHUB_REPO}\nv0.55.0\n`), manifestBytes]),
      privateKey,
    )

    server.use(
      http.head(
        GITHUB_RELEASES_LATEST_URL,
        () =>
          new HttpResponse(null, {
            status: 302,
            headers: { location: `https://github.com/${GITHUB_REPO}/releases/tag/v0.55.0` },
          }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt`,
        () => new HttpResponse(manifestBytes, { status: 200 }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/SHA256SUMS.txt.sig`,
        () => new HttpResponse(signature, { status: 200 }),
      ),
      http.get(
        `${GITHUB_RELEASES_DOWNLOAD_BASE}/v0.55.0/${assetName}`,
        () => new HttpResponse(newBinary, { status: 200 }),
      ),
    )

    const relaunched: Array<{ command: string; args: readonly string[] }> = []
    const res = await executeTuiUpdateAndReload({
      originalArgs: ['--board', 'b-1', '--board', 'b-2'],
      reloadRequest: {
        boardId: 'b-2',
        runnerEnabled: true,
        noticeKind: 'available',
        targetVersion: '0.55.0',
      },
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      scopedBoardIds: ['b-1', 'b-2'],
      cwd: dir,
      cacheDir,
      env: {},
      platform: 'darwin',
      currentVersion: '0.54.0',
      updateChannel: 'standalone',
      updateBinaryPath: binPath,
      updater: {
        arch: 'arm64',
        publicKey: publicPem,
        reloadRetryDelaysMs: [1],
      },
      relaunchProcess: async (spec) => {
        relaunched.push({ command: spec.command, args: spec.args })
        return 0
      },
    })

    expect(res.exitCode).toBe(0)
    expect(readFileSync(binPath, 'utf8')).toBe('#!/bin/sh\necho "0.55.0"\n')
    expect(relaunched).toEqual([
      {
        command: binPath,
        args: ['tui', '--project', 'p-1', '--board', 'b-2', '--board', 'b-1', '--run'],
      },
    ])
  })

  it('pending-while-open path (Case B): runs pinned package-manager upgrade for verified global npm/bun/pnpm and skips apply if concurrent worker completes', async () => {
    const dir = makeTempDir()
    const cacheDir = makeTempDir()

    server.use(
      http.get('https://registry.npmjs.org/@supersonic-hq%2Fcli/latest', () =>
        HttpResponse.json({ name: '@supersonic-hq/cli', version: '0.55.0' }),
      ),
    )

    const pmCalls: Array<{ bin: string; args: readonly string[] }> = []
    const relaunched: Array<{ command: string; args: readonly string[] }> = []

    const pmRes = await executeTuiUpdateAndReload({
      originalArgs: [],
      reloadRequest: {
        boardId: 'b-1',
        runnerEnabled: true,
        noticeKind: 'available',
        targetVersion: '0.55.0',
      },
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      cwd: dir,
      cacheDir,
      env: {},
      platform: 'darwin',
      currentVersion: '0.54.0',
      updateChannel: 'bun',
      updateBinaryPath: null,
      updater: {
        execPath: '/Users/dev/.bun/bin/bun',
        argv1: '/Users/dev/.bun/install/global/node_modules/@supersonic-hq/cli/dist/index.js',
        reloadRetryDelaysMs: [1],
        runPackageManagerCommand: async (bin, args) => {
          pmCalls.push({ bin, args })
          return { ok: true, exitCode: 0, stdout: 'upgraded', stderr: '' }
        },
      },
      relaunchProcess: async (spec) => {
        relaunched.push({ command: spec.command, args: spec.args })
        return 0
      },
    })

    expect(pmRes.exitCode).toBe(0)
    expect(pmCalls).toEqual([{ bin: 'bun', args: ['add', '-g', '@supersonic-hq/cli@0.55.0'] }])
    expect(relaunched).toEqual([
      {
        command: '/Users/dev/.bun/bin/bun',
        args: [
          '/Users/dev/.bun/install/global/node_modules/@supersonic-hq/cli/dist/index.js',
          'tui',
          '--project',
          'p-1',
          '--run',
        ],
      },
    ])

    // Concurrent worker in commit phase finishes and writes result.json -> skips duplicate PM apply and relaunches
    const otaDir = join(dir, 'ota')
    const workerDir = join(otaDir, 'worker')
    const statePath = join(otaDir, 'result.json')
    mkdirSync(workerDir, { recursive: true })
    writeFileSync(join(workerDir, 'commit-8888--launch-1-uuid'), '')

    let pidCheckCount = 0
    pmCalls.length = 0
    relaunched.length = 0
    const waitedRes = await executeTuiUpdateAndReload({
      originalArgs: [],
      reloadRequest: {
        boardId: 'b-1',
        runnerEnabled: false,
        noticeKind: 'available',
        targetVersion: '0.55.0',
      },
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'p-1',
      cwd: dir,
      cacheDir,
      env: {},
      platform: 'darwin',
      currentVersion: '0.54.0',
      updateChannel: 'bun',
      updateBinaryPath: null,
      otaStatePath: statePath,
      updater: {
        execPath: '/Users/dev/.bun/bin/bun',
        argv1: '/Users/dev/.bun/install/global/node_modules/@supersonic-hq/cli/dist/index.js',
        reloadRetryDelaysMs: [1, 1, 1],
        isPidAlive: () => {
          pidCheckCount += 1
          if (pidCheckCount === 1) {
            return true
          }
          // Simulate concurrent worker finishing commit and writing result.json
          writeFileSync(
            statePath,
            JSON.stringify({ checkedAt: Date.now(), status: 'updated', latestVersion: '0.55.0' }),
          )
          return false
        },
        runPackageManagerCommand: async (bin, args) => {
          pmCalls.push({ bin, args })
          return { ok: true, exitCode: 0, stdout: 'should not run', stderr: '' }
        },
      },
      relaunchProcess: async (spec) => {
        relaunched.push({ command: spec.command, args: spec.args })
        return 0
      },
    })

    expect(waitedRes.exitCode).toBe(0)
    expect(pmCalls).toEqual([])
    expect(relaunched).toHaveLength(1)
  })
})
