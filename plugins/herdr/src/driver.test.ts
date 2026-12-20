import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import type { AgentLaunchSpec } from '@supersonic/core'
import { describe, expect, it } from 'vitest'
import { HerdrHostDriver, buildEnvArgv, type RunTemplateOptions } from './driver'
import type { HerdrAgentStateEvent } from './protocol'

const HC_INSTALLED = spawnSync('hc', ['--version'], { encoding: 'utf8' }).status === 0

function makeLaunchSpec(overrides: Partial<AgentLaunchSpec> = {}): AgentLaunchSpec {
  return {
    agent: 'claude-code',
    command: 'claude',
    args: ['--mcp-config', '/tmp/mcp.json'],
    cwd: '/tmp/repo/.supersonic/worktrees/ENG-164',
    env: {
      SUPERSONIC_RUN_ID: 'run-164',
      SUPERSONIC_TASK_ID: 'task-164',
      SUPERSONIC_TASK_KEY: 'ENG-164',
      SUPERSONIC_ROLE: 'developer',
    },
    prompt: 'Implement ENG-164',
    autoWiredBridge: true,
    ...overrides,
  }
}

describe('HerdrHostDriver (real hc + herdr-app CLI)', () => {
  it('builds real hc run arguments with labels, machine targeting (--on), and env wrapper', async () => {
    const calls: Array<{ bin: string; args: readonly string[] }> = []
    const driver = new HerdrHostDriver({
      env: {
        HC_TERMINAL_SOCKET: '/Users/alice/.local/state/herdr-core/default/default.sock',
        HC_TERMINAL_ID: 't1',
      },
      machine: 'vps',
      executor: async (bin, args) => {
        calls.push({ bin, args })
        return {
          stdout: JSON.stringify({
            address: 'vps/t9',
            agent: 'claude',
            cwd: '/srv/repo/.supersonic/worktrees/ENG-164',
            state: 'live',
            turn: 0,
          }),
          stderr: '',
        }
      },
    })

    expect(driver.getRuntimeMode()).toBe('hc')
    expect(driver.isHerdrRuntimeAvailable()).toBe(true)

    const terminal = await driver.createAgentTerminal(makeLaunchSpec(), {
      spaceId: 'vps/sp-42',
      tabId: 'vps/tb-7',
    })

    expect(terminal.address).toBe('vps/t9')
    expect(terminal.machine).toBe('vps')
    expect(terminal.runId).toBe('run-164')
    expect(terminal.taskKey).toBe('ENG-164')

    expect(calls).toHaveLength(1)
    expect(calls[0]?.bin).toBe('hc')
    expect(calls[0]?.args).toEqual([
      'run',
      '--bg',
      '--json',
      '--on',
      'vps',
      '--cwd',
      '/tmp/repo/.supersonic/worktrees/ENG-164',
      '--keep',
      '--outlive-parent',
      '--label',
      'supersonic.managed=true',
      '--label',
      'supersonic.kind=agent',
      '--label',
      'supersonic.run_id=run-164',
      '--label',
      'supersonic.task_id=task-164',
      '--label',
      'supersonic.task_key=ENG-164',
      '--label',
      'supersonic.role=developer',
      '--label',
      'herdr.space=sp-42',
      '--label',
      'herdr.tab=tb-7',
      '--',
      'env',
      'SUPERSONIC_RUN_ID=run-164',
      'SUPERSONIC_TASK_ID=task-164',
      'SUPERSONIC_TASK_KEY=ENG-164',
      'SUPERSONIC_ROLE=developer',
      'claude',
      '--mcp-config',
      '/tmp/mcp.json',
    ])
  })

  it('requires SUPERSONIC_RUN_ID when creating an agent terminal', async () => {
    const driver = new HerdrHostDriver({ env: { HC_SESSION: 'default' } })
    await expect(driver.createAgentTerminal(makeLaunchSpec({ env: {} }))).rejects.toThrow(
      /SUPERSONIC_RUN_ID/,
    )
  })

  it('invokes real hc machine, templates, read, send, label, exec, and herdr-app focus commands', async () => {
    const calls: Array<{ bin: string; args: readonly string[] }> = []
    const driver = new HerdrHostDriver({
      env: { HC_SESSION: 'default' },
      executor: async (bin, args) => {
        calls.push({ bin, args })
        if (bin === 'herdr-app' && args[1] === 'agent.focus') {
          throw new Error('not an agent pane')
        }
        if (bin === 'herdr-app' && args[1] === 'terminal.open') {
          return { stdout: JSON.stringify({ pane: 'p3', terminal: 't11' }), stderr: '' }
        }
        if (args[0] === 'machine' && args[1] === 'ls') {
          return {
            stdout: JSON.stringify({
              machines: [{ name: 'vps', state: 'connected', target: 'vps', host: 'vps-host' }],
            }),
            stderr: '',
          }
        }
        if (args[0] === 'machine' && args[1] === 'add') {
          return {
            stdout: JSON.stringify({ name: 'fly', state: 'connecting', via: true }),
            stderr: '',
          }
        }
        if (args[0] === 'templates') {
          return {
            stdout: JSON.stringify({
              templates: [{ name: 'supersonic-dev', description: 'Dev', command: 'claude' }],
            }),
            stderr: '',
          }
        }
        if (args[0] === 'read') {
          return {
            stdout: JSON.stringify({ text: 'hello world', complete: true, how: 'screen' }),
            stderr: '',
          }
        }
        if (args[0] === 'send') {
          return {
            stdout: JSON.stringify({ started: true, status: 'working', turn: 2 }),
            stderr: '',
          }
        }
        if (args[0] === 'exec') {
          return { stdout: 'ok\n', stderr: '' }
        }
        return {
          stdout: JSON.stringify({
            address: 't12',
            cwd: '/repo',
            state: 'live',
            labels: { 'supersonic.task_key': 'ENG-164' },
          }),
          stderr: '',
        }
      },
    })

    const machines = await driver.listMachines()
    expect(machines[0]?.name).toBe('vps')

    const added = await driver.addMachine({
      name: 'fly',
      via: 'fly ssh console -a app --pty=false -C',
      temporary: true,
    })
    expect(added.name).toBe('fly')
    expect(
      calls.find((c) => c.bin === 'hc' && c.args[0] === 'machine' && c.args[1] === 'add'),
    ).toEqual({
      bin: 'hc',
      args: [
        'machine',
        'add',
        '--json',
        '--name',
        'fly',
        '--via',
        'fly ssh console -a app --pty=false -C',
        '--temp',
      ],
    })

    const templates = await driver.listTemplates()
    expect(templates[0]?.name).toBe('supersonic-dev')

    const runTpl = await driver.runTemplate('supersonic-dev', 'Implement ENG-164', {
      machine: 'vps',
      cwd: '/srv/app',
    })
    expect(runTpl.address).toBe('t12')
    expect(calls.find((c) => c.bin === 'hc' && c.args[0] === 'run')).toEqual({
      bin: 'hc',
      args: [
        'run',
        '--bg',
        '--json',
        '--on',
        'vps',
        '--cwd',
        '/srv/app',
        '--keep',
        '--outlive-parent',
        '--label',
        'supersonic.managed=true',
        '--',
        'supersonic-dev',
        'Implement ENG-164',
      ],
    })

    const read = await driver.readTerminal('t12', { lines: 50 })
    expect(read.text).toBe('hello world')

    const sent = await driver.sendToTerminal('t12', 'continue', { wait: true, ifStatus: 'idle' })
    expect(sent.turn).toBe(2)

    const labeled = await driver.labelTerminal('t12', { 'supersonic.role': 'reviewer' })
    expect(labeled.address).toBe('t12')

    const execRes = await driver.execOnMachine(['git', 'status'], { machine: 'vps', cwd: '/srv' })
    expect(execRes.stdout).toBe('ok\n')

    const cockpit = await driver.openCockpit('right', ['supersonic', 'tui'], '/repo', {
      useHerdrApp: true,
    })
    expect(cockpit.address).toBe('t11')

    await driver.focusTerminal('t12')
    expect(calls.some((c) => c.bin === 'herdr-app' && c.args[1] === 'agent.focus')).toBe(true)
    expect(calls.some((c) => c.bin === 'herdr-app' && c.args[1] === 'pane.focus')).toBe(true)
    expect(buildEnvArgv({}, 'echo', ['hi'])).toEqual(['echo', 'hi'])
  })

  it('rejects env option in runTemplate so hc template lookup is not broken by env wrapping', async () => {
    const calls: Array<{ bin: string; args: readonly string[] }> = []
    const driver = new HerdrHostDriver({
      env: { HC_SESSION: 'default' },
      executor: async (bin, args) => {
        calls.push({ bin, args })
        return {
          stdout: JSON.stringify({ address: 't12', cwd: '/repo', state: 'live' }),
          stderr: '',
        }
      },
    })

    // Compile-time check: RunTemplateOptions must not accept `env`.
    const invalidOptions: RunTemplateOptions = {
      machine: 'vps',
      // @ts-expect-error env is disallowed on runTemplate options
      env: { SUPERSONIC_ROLE: 'developer' },
    }

    await expect(
      driver.runTemplate('supersonic-dev', 'Implement ENG-164', invalidOptions),
    ).rejects.toThrow(/runTemplate does not support options\.env/)
    expect(calls).toHaveLength(0)
  })

  it('polls hc ls --all --json for agent state changes and supports standalone-ssh fallback', async () => {
    let pollCount = 0
    const controller = new AbortController()
    const events: HerdrAgentStateEvent[] = []
    const hcDriver = new HerdrHostDriver({
      env: { HC_SESSION: 'default' },
      executor: async () => {
        pollCount += 1
        const status = pollCount === 1 ? 'working' : 'blocked'
        if (pollCount >= 2) {
          controller.abort()
        }
        return {
          stdout: JSON.stringify({
            hidden_finished: 0,
            terminals: [
              {
                address: 't3',
                cwd: '/repo',
                state: 'live',
                status,
                labels: { 'supersonic.run_id': 'run-3', 'supersonic.task_key': 'ENG-164' },
              },
            ],
          }),
          stderr: '',
        }
      },
    })

    await hcDriver.subscribeAgentStates(
      (ev) => {
        events.push(ev)
      },
      {
        signal: controller.signal,
        pollIntervalMs: 5,
      },
    )
    expect(events.map((e) => e.state)).toEqual(['working', 'blocked'])

    // Plain-SSH fallback when no hc runtime is present
    const oscChunks: string[] = []
    const sshEvents: HerdrAgentStateEvent[] = []
    const sshDriver = new HerdrHostDriver({
      env: { SSH_CONNECTION: '10.0.0.1 50000 10.0.0.2 22' },
      platform: 'linux',
      oscOutput: { write: (chunk) => oscChunks.push(chunk) },
      standaloneSpawner: async () => ({
        pid: 4242,
        waitForExit: async () => ({ exitCode: 0, signal: null }),
      }),
    })
    expect(sshDriver.getRuntimeMode()).toBe('standalone-ssh')
    expect(sshDriver.canOpenLocalBrowser()).toBe(false)

    const cockpit = await sshDriver.openCockpit('right', ['supersonic', 'tui'], '/srv/repo')
    expect(cockpit.address).toBe('ssh-standalone-cockpit')

    const spawner = sshDriver.createAgentSpawner({
      onStateChange: (ev) => {
        sshEvents.push(ev)
      },
    })
    const handle = await spawner(makeLaunchSpec())
    const exit = await handle.waitForExit()
    expect(exit.exitCode).toBe(0)
    expect(sshEvents[0]?.state).toBe('done')
    expect(oscChunks.some((c) => c.includes('7501;state=working;task=ENG-164'))).toBe(true)
    expect(oscChunks.some((c) => c.includes('7501;state=done;task=ENG-164'))).toBe(true)
  })

  it.skipIf(!HC_INSTALLED)(
    'runs real hc locally and over hc machine remote hosts in isolated scratch sessions',
    async () => {
      const suffix = String(process.pid) + String(Date.now() % 10_000)
      const localDir = `/tmp/hc-l-${suffix}`
      const remoteDir = `/tmp/hc-r-${suffix}`
      mkdirSync(`${localDir}/c`, { recursive: true })
      mkdirSync(`${localDir}/s`, { recursive: true })
      mkdirSync(`${remoteDir}/c`, { recursive: true })
      mkdirSync(`${remoteDir}/s`, { recursive: true })

      const baseEnv: Record<string, string | undefined> = { ...process.env }
      delete baseEnv['HC_TERMINAL_SOCKET']
      delete baseEnv['HC_SOCKET']
      delete baseEnv['HC_TERMINAL_ID']
      delete baseEnv['HC_SCOPE']

      const localEnv: Record<string, string | undefined> = {
        ...baseEnv,
        HC_SESSION: `l${suffix}`,
        XDG_CONFIG_HOME: `${localDir}/c`,
        XDG_STATE_HOME: `${localDir}/s`,
      }
      const remoteEnv: Record<string, string | undefined> = {
        ...baseEnv,
        HC_SESSION: `r${suffix}`,
        XDG_CONFIG_HOME: `${remoteDir}/c`,
        XDG_STATE_HOME: `${remoteDir}/s`,
      }

      const driver = new HerdrHostDriver({ env: localEnv })

      try {
        // 1. Local hc terminal launch, list, read, send, label, and kill
        const localTerminal = await driver.createAgentTerminal(
          makeLaunchSpec({
            command: '/bin/sh',
            args: ['-c', 'echo "LOCAL_RUN=$SUPERSONIC_RUN_ID"; sleep 10'],
            cwd: '/tmp',
          }),
          { keep: false },
        )
        expect(localTerminal.address).toMatch(/^t\d+/)
        expect(localTerminal.runId).toBe('run-164')

        await new Promise((r) => setTimeout(r, 300))
        const listedLocal = await driver.listTerminals({
          labels: { 'supersonic.run_id': 'run-164' },
        })
        expect(listedLocal.some((t) => t.address === localTerminal.address)).toBe(true)

        const readLocal = await driver.readTerminal(localTerminal.address)
        expect(readLocal.text).toContain('LOCAL_RUN=run-164')

        const sendRes = await driver.sendToTerminal(localTerminal.address, 'echo ok')
        expect(sendRes.turn).toBeGreaterThanOrEqual(0)

        await driver.killTerminal(localTerminal.address)
        await driver.removeTerminal(localTerminal.address)

        // 2. Remote hc machine (--via pointing to isolated remote hc core, marked --temp)
        const viaCmd = `env HC_SESSION=r${suffix} XDG_CONFIG_HOME=${remoteDir}/c XDG_STATE_HOME=${remoteDir}/s sh -c`
        const machine = await driver.addMachine({ name: 'rbox', via: viaCmd, temporary: true })
        expect(machine.name).toBe('rbox')
        expect(machine.temporary).toBe(true)

        const machines = await driver.listMachines()
        const listedRbox = machines.find((m) => m.name === 'rbox')
        expect(listedRbox).toBeDefined()
        expect(listedRbox?.temporary).toBe(true)

        const remoteExec = await driver.execOnMachine(['echo', 'remote-hc-ok'], {
          machine: 'rbox',
        })
        expect(remoteExec.stdout.trim()).toBe('remote-hc-ok')

        const remoteTerminal = await driver.createAgentTerminal(
          makeLaunchSpec({
            command: '/bin/sh',
            args: ['-c', 'echo "REMOTE_RUN=$SUPERSONIC_RUN_ID"; sleep 10'],
            cwd: '/tmp',
          }),
          { machine: 'rbox', keep: false },
        )
        expect(remoteTerminal.address).toMatch(/^rbox\/t\d+/)
        expect(remoteTerminal.machine).toBe('rbox')

        await new Promise((r) => setTimeout(r, 300))
        const readRemote = await driver.readTerminal(remoteTerminal.address)
        expect(readRemote.text).toContain('REMOTE_RUN=run-164')

        await driver.killTerminal(remoteTerminal.address)
      } finally {
        spawnSync('hc', ['server', 'stop'], { env: localEnv, encoding: 'utf8' })
        spawnSync('hc', ['server', 'stop'], { env: remoteEnv, encoding: 'utf8' })
        rmSync(localDir, { recursive: true, force: true })
        rmSync(remoteDir, { recursive: true, force: true })
      }
    },
    20_000,
  )
})
