import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentLaunchSpec } from '@supersonic/core'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { HerdrHostDriver } from './driver'
import type { HerdrAgentState, HerdrAgentStateEvent, HerdrPaneInfo } from './protocol'

const SocketRequestSchema = z.object({
  id: z.string(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).default({}),
})

interface TestSocketHarness {
  socketPath: string
  server: Server
  dir: string
  received: Array<{ method: string; params: Record<string, unknown> }>
  close: () => Promise<void>
}

async function startMockHerdrSocket(
  handler: (
    method: string,
    params: Record<string, unknown>,
    writeLine: (obj: unknown) => void,
  ) => unknown,
): Promise<TestSocketHarness> {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-sock-'))
  const socketPath = join(dir, 'herdr.sock')
  const received: Array<{ method: string; params: Record<string, unknown> }> = []

  const server = createServer((conn) => {
    let buf = ''
    conn.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      let idx = buf.indexOf('\n')
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line) {
          const parsed = SocketRequestSchema.parse(JSON.parse(line))
          received.push({ method: parsed.method, params: parsed.params })
          const writeLine = (obj: unknown) => {
            conn.write(`${JSON.stringify(obj)}\n`)
          }
          const result = handler(parsed.method, parsed.params, writeLine)
          if (result !== undefined) {
            writeLine({ id: parsed.id, ok: true, result })
          }
        }
        idx = buf.indexOf('\n')
      }
    })
  })

  await new Promise<void>((resolveListen) => {
    server.listen(socketPath, () => resolveListen())
  })

  return {
    socketPath,
    server,
    dir,
    received,
    close: async () => {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
      })
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function makeLaunchSpec(runId = 'run-herdr-1'): AgentLaunchSpec {
  return {
    agent: 'claude-code',
    command: 'claude',
    args: ['--mcp-config', '/tmp/mcp.json', 'Implement ENG-134'],
    cwd: '/tmp/repo/.supersonic/worktrees/ENG-134',
    env: {
      SUPERSONIC_RUN_ID: runId,
      SUPERSONIC_TASK_ID: 'task-134',
      SUPERSONIC_TASK_KEY: 'ENG-134',
    },
    autoWiredBridge: true,
    prompt: 'Implement ENG-134',
  }
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

describe('HerdrHostDriver', () => {
  it('communicates over the Herdr Unix socket API to create panes with per-pane run_id, focus, list, and stream states', async () => {
    const panes: HerdrPaneInfo[] = []
    const harness = await startMockHerdrSocket((method, params, writeLine) => {
      if (method === 'pane.create') {
        const envObj = z.record(z.string(), z.string()).parse(params['env'] ?? {})
        const pane: HerdrPaneInfo = {
          paneId: `pane-${String(panes.length + 1)}`,
          title: String(params['title']),
          cwd: String(params['cwd']),
          state: 'working',
          ...(envObj['SUPERSONIC_RUN_ID'] ? { runId: envObj['SUPERSONIC_RUN_ID'] } : {}),
          ...(envObj['SUPERSONIC_TASK_KEY'] ? { taskKey: envObj['SUPERSONIC_TASK_KEY'] } : {}),
        }
        panes.push(pane)
        return { pane }
      }
      if (method === 'pane.list') {
        return { panes }
      }
      if (method === 'pane.focus') {
        return { focused: params['paneId'] }
      }
      if (method === 'agent.states.subscribe') {
        writeLine({
          type: 'agent.state',
          paneId: 'pane-2',
          state: 'blocked',
          runId: 'run-herdr-42',
          taskKey: 'ENG-134',
          reason: 'Needs approval',
          occurredAt: '2026-12-20T08:12:00.000Z',
        })
        return undefined
      }
      return {}
    })
    cleanups.push(harness.close)

    const driver = new HerdrHostDriver({ socketPath: harness.socketPath })
    expect(driver.getRuntimeEnv().socketPath).toBe(harness.socketPath)

    const cockpitPane = await driver.openCockpitPane('popup')
    expect(cockpitPane.paneId).toBe('pane-1')
    expect(cockpitPane.title).toBe('Supersonic Quick Cockpit')

    const agentPane = await driver.createAgentPane(makeLaunchSpec('run-herdr-42'), {
      placement: 'split',
    })
    expect(agentPane.paneId).toBe('pane-2')
    expect(agentPane.runId).toBe('run-herdr-42')
    expect(agentPane.taskKey).toBe('ENG-134')

    const listed = await driver.listPanes()
    expect(listed).toHaveLength(2)

    await driver.focusPane('pane-2')
    expect(harness.received.some((r) => r.method === 'pane.focus')).toBe(true)

    const events: HerdrAgentStateEvent[] = []
    const controller = new AbortController()
    await driver.subscribeAgentStates(
      (ev) => {
        events.push(ev)
        controller.abort()
      },
      { signal: controller.signal },
    )
    expect(events).toHaveLength(1)
    expect(events[0]?.state).toBe('blocked')
    expect(events[0]?.runId).toBe('run-herdr-42')
  })

  it('falls back to $HERDR_BIN_PATH CLI and passes SUPERSONIC_RUN_ID via --env flags', async () => {
    const calls: Array<{ bin: string; args: readonly string[] }> = []
    let paneState: HerdrAgentState = 'working'

    const driver = new HerdrHostDriver({
      env: { HERDR_BIN_PATH: '/opt/herdr/bin/herdr' },
      executor: async (bin, args) => {
        calls.push({ bin, args })
        if (args[2] === 'open') {
          return {
            stdout: JSON.stringify({ paneId: 'cli-pane-1' }),
            stderr: '',
          }
        }
        if (args[2] === 'list') {
          return {
            stdout: JSON.stringify([
              {
                paneId: 'cli-pane-1',
                title: 'Supersonic: ENG-134',
                cwd: '/tmp/repo/.supersonic/worktrees/ENG-134',
                state: paneState,
                runId: 'run-cli-9',
                taskKey: 'ENG-134',
              },
            ]),
            stderr: '',
          }
        }
        return { stdout: '', stderr: '' }
      },
    })

    const stateChanges: HerdrAgentStateEvent[] = []
    const spawner = driver.createAgentSpawner({
      pollIntervalMs: 5,
      onStateChange: (ev) => {
        stateChanges.push(ev)
      },
    })

    const handle = await spawner(makeLaunchSpec('run-cli-9'))
    expect(calls[0]?.bin).toBe('/opt/herdr/bin/herdr')
    expect(calls[0]?.args).toContain('SUPERSONIC_RUN_ID=run-cli-9')

    setTimeout(() => {
      paneState = 'blocked'
    }, 10)

    const exit = await handle.waitForExit()
    expect(exit).toEqual({ exitCode: 1, signal: 'HERDR_BLOCKED' })
    expect(stateChanges.some((e) => e.state === 'blocked')).toBe(true)
  })

  it('resolves clean exit when Herdr pane transitions to done and rejects missing runtime or run_id', async () => {
    const unconfigured = new HerdrHostDriver({ env: {} })
    await expect(unconfigured.listPanes()).rejects.toThrow(/Herdr runtime not detected/)

    const noRunIdSpec = makeLaunchSpec('run-1')
    delete noRunIdSpec.env['SUPERSONIC_RUN_ID']
    await expect(unconfigured.createAgentPane(noRunIdSpec)).rejects.toThrow(/SUPERSONIC_RUN_ID/)

    let state: HerdrAgentState = 'idle'
    const driver = new HerdrHostDriver({
      binPath: '/usr/local/bin/herdr',
      executor: async (_bin, args) => {
        if (args[2] === 'open') {
          return { stdout: JSON.stringify({ paneId: 'p-done' }), stderr: '' }
        }
        return {
          stdout: JSON.stringify({
            panes: [
              {
                paneId: 'p-done',
                title: 'Supersonic: ENG-134',
                cwd: '/tmp/repo',
                state,
                runId: 'run-done',
              },
            ],
          }),
          stderr: '',
        }
      },
    })

    const spawner = driver.createAgentSpawner({ pollIntervalMs: 5 })
    const handle = await spawner(makeLaunchSpec('run-done'))
    setTimeout(() => {
      state = 'done'
    }, 10)
    expect(await handle.waitForExit()).toEqual({ exitCode: 0, signal: null })
  })

  it('passes remote machine / --via targeting through pane.create socket payloads and CLI args', async () => {
    const harness = await startMockHerdrSocket((method, params) => {
      if (method === 'pane.create') {
        return {
          pane: {
            paneId: 'remote-pane-1',
            title: String(params['title']),
            cwd: String(params['cwd']),
            state: 'working',
            machine: typeof params['machine'] === 'string' ? params['machine'] : undefined,
            via: typeof params['via'] === 'string' ? params['via'] : undefined,
          },
        }
      }
      return {}
    })
    cleanups.push(harness.close)

    const socketDriver = new HerdrHostDriver({
      env: {
        HERDR_SOCKET_PATH: harness.socketPath,
        HERDR_MACHINE: 'build-box',
        HERDR_REMOTE_HOST: 'dev@build-box.internal',
        HERDR_VIA: 'ssh://jump',
      },
      platform: 'darwin',
    })
    expect(socketDriver.getRuntimeMode()).toBe('socket')
    expect(socketDriver.canOpenLocalBrowser()).toBe(true)

    const remoteSpec: AgentLaunchSpec = {
      ...makeLaunchSpec('run-remote-1'),
      cwd: '/srv/worktrees/ENG-159',
    }
    const remotePane = await socketDriver.createAgentPane(remoteSpec, { placement: 'tab' })
    expect(remotePane.machine).toBe('build-box')
    expect(remotePane.remoteHost).toBe('dev@build-box.internal')
    expect(remotePane.via).toBe('ssh://jump')
    expect(remotePane.cwd).toBe('/srv/worktrees/ENG-159')

    const createCall = harness.received.find((r) => r.method === 'pane.create')
    expect(createCall?.params['machine']).toBe('build-box')
    expect(createCall?.params['remoteHost']).toBe('dev@build-box.internal')
    expect(createCall?.params['via']).toBe('ssh://jump')
    expect(createCall?.params['cwd']).toBe('/srv/worktrees/ENG-159')

    const cliCalls: Array<{ bin: string; args: readonly string[] }> = []
    const cliDriver = new HerdrHostDriver({
      env: { HERDR_BIN_PATH: '/usr/local/bin/herdr' },
      machine: 'gpu-worker',
      via: 'ssh://bastion',
      executor: async (bin, args) => {
        cliCalls.push({ bin, args })
        return { stdout: JSON.stringify({ paneId: 'cli-remote-1' }), stderr: '' }
      },
    })

    const cliPane = await cliDriver.openCockpitPane('split', ['supersonic', 'tui'], '/srv/repo')
    expect(cliPane.machine).toBe('gpu-worker')
    expect(cliPane.via).toBe('ssh://bastion')
    expect(cliCalls[0]?.args).toContain('--machine')
    expect(cliCalls[0]?.args).toContain('gpu-worker')
    expect(cliCalls[0]?.args).toContain('--via')
    expect(cliCalls[0]?.args).toContain('ssh://bastion')
    expect(cliCalls[0]?.args).toContain('/srv/repo')
  })

  it('falls back cleanly to standalone execution in plain SSH panes and emits OSC 7501 sequences', async () => {
    const oscChunks: string[] = []
    const spawnedSpecs: AgentLaunchSpec[] = []
    let nextExit: { exitCode: number | null; signal?: string | null } = {
      exitCode: 0,
      signal: null,
    }

    const sshDriver = new HerdrHostDriver({
      env: { SSH_CONNECTION: '10.0.0.1 50000 10.0.0.2 22' },
      platform: 'linux',
      oscOutput: { write: (chunk) => oscChunks.push(chunk) },
      standaloneSpawner: (spec) => {
        spawnedSpecs.push(spec)
        return {
          pid: 4242,
          waitForExit: async () => nextExit,
        }
      },
    })

    expect(sshDriver.isHerdrRuntimeAvailable()).toBe(false)
    expect(sshDriver.isPlainSshMode()).toBe(true)
    expect(sshDriver.getRuntimeMode()).toBe('standalone-ssh')
    expect(sshDriver.canOpenLocalBrowser()).toBe(false)

    // None of these should crash with "Herdr runtime not detected"
    const cockpitPane = await sshDriver.openCockpitPane('split', ['supersonic', 'tui'], '/srv/repo')
    expect(cockpitPane.state).toBe('idle')
    expect(oscChunks.some((c) => c.includes('\u001b]7501;state=idle\u0007'))).toBe(true)

    await expect(sshDriver.focusPane(cockpitPane.paneId)).resolves.toBeUndefined()
    await expect(sshDriver.subscribeAgentStates(() => undefined)).resolves.toBeUndefined()

    const stateEvents: HerdrAgentStateEvent[] = []
    const spawner = sshDriver.createAgentSpawner({
      onStateChange: (ev) => {
        stateEvents.push(ev)
      },
    })

    // 1. Clean exit -> working -> done
    const okSpec = makeLaunchSpec('run-ssh-ok')
    okSpec.env['SUPERSONIC_ROLE'] = 'developer'
    const okHandle = await spawner(okSpec)
    expect(spawnedSpecs).toHaveLength(1)
    expect(await okHandle.waitForExit()).toEqual({ exitCode: 0, signal: null })
    expect(oscChunks.some((c) => c.includes('7501;state=working;task=ENG-134'))).toBe(true)
    expect(oscChunks.some((c) => c.includes('7501;state=done;task=ENG-134'))).toBe(true)
    expect(stateEvents.at(-1)?.state).toBe('done')

    // 2. Non-zero exit -> blocked
    nextExit = { exitCode: 1, signal: null }
    const failHandle = await spawner(makeLaunchSpec('run-ssh-fail'))
    expect(await failHandle.waitForExit()).toEqual({ exitCode: 1, signal: null })
    expect(oscChunks.some((c) => c.includes('7501;state=blocked;task=ENG-134'))).toBe(true)
    expect(stateEvents.at(-1)?.state).toBe('blocked')
    expect((await sshDriver.listPanes()).length).toBeGreaterThanOrEqual(2)
  })
})
