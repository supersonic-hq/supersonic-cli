import { describe, expect, it } from 'vitest'
import {
  HERDR_AGENT_STATES,
  HERDR_PLACES,
  hasHerdrCoreRuntime,
  hasRemoteTarget,
  isPlainSshFallback,
  normalizeHcTerminal,
  normalizeHerdrAgentState,
  resolveHerdrEnvironment,
  resolveHerdrRemoteTarget,
  resolveHerdrRuntimeMode,
  splitTerminalAddress,
  stripMachinePrefix,
} from './protocol'

describe('Herdr protocol schemas and environment resolution', () => {
  it('resolves real hc and herdr-app environment variables and runtime modes', () => {
    const hcEnv = resolveHerdrEnvironment({
      HOME: '/Users/alice',
      HC_TERMINAL_SOCKET: '/Users/alice/.local/state/herdr-core/default/default.sock',
      HC_TERMINAL_ID: 't7',
      HERDR_APP_HOME: '/Users/alice/.config/herdr-app',
    })
    expect(hcEnv.hcTerminalSocket).toBe('/Users/alice/.local/state/herdr-core/default/default.sock')
    expect(hcEnv.hcTerminalId).toBe('t7')
    expect(hcEnv.herdrAppSocket).toBe('/Users/alice/.config/herdr-app/herdr-app.sock')
    expect(hasHerdrCoreRuntime(hcEnv)).toBe(true)
    expect(isPlainSshFallback(hcEnv)).toBe(false)
    expect(resolveHerdrRuntimeMode(hcEnv)).toBe('hc')

    const sshOnly = resolveHerdrEnvironment({
      HOME: '/home/dev',
      SSH_CONNECTION: '10.0.0.1 55555 10.0.0.2 22',
    })
    expect(hasHerdrCoreRuntime(sshOnly)).toBe(false)
    expect(isPlainSshFallback(sshOnly)).toBe(true)
    expect(resolveHerdrRuntimeMode(sshOnly)).toBe('standalone-ssh')

    const unavailable = resolveHerdrEnvironment({ HOME: '/home/dev' })
    expect(resolveHerdrRuntimeMode(unavailable)).toBe('unavailable')
  })

  it('resolves remote hc machine targeting and address prefixes', () => {
    const env = resolveHerdrEnvironment({ HOME: '/Users/alice' })
    expect(hasRemoteTarget(resolveHerdrRemoteTarget(env))).toBe(false)
    expect(resolveHerdrRemoteTarget(env, { machine: 'vps' })).toEqual({ machine: 'vps' })
    expect(hasRemoteTarget({ machine: 'vps' })).toBe(true)

    expect(splitTerminalAddress('t7')).toEqual({ localId: 't7' })
    expect(splitTerminalAddress('vps/t12')).toEqual({ machine: 'vps', localId: 't12' })
    expect(stripMachinePrefix('vps/sp-1')).toBe('sp-1')
    expect(stripMachinePrefix('sp-1')).toBe('sp-1')
  })

  it('normalizes both hc ls compact terminals and hc get full terminals', () => {
    const fromLs = normalizeHcTerminal({
      address: 'vps/t4',
      agent: 'claude',
      cwd: '/srv/repo',
      state: 'live',
      status: 'blocked',
      turn: 3,
      where: 'repo / 1',
    })
    expect(fromLs.machine).toBe('vps')
    expect(fromLs.localId).toBe('t4')
    expect(fromLs.status).toBe('blocked')
    expect(fromLs.reportedStatus).toBe('blocked')

    const fromGet = normalizeHcTerminal({
      address: 't9',
      cwd: '/Users/alice/repo',
      state: 'live',
      status: { state: 'working', app: 'claude-code', msg: 'Running tests' },
      labels: {
        'supersonic.managed': 'true',
        'supersonic.run_id': 'run-123',
        'supersonic.task_id': 'task-1',
        'supersonic.task_key': 'ENG-164',
        'supersonic.role': 'developer',
      },
      status_ms: 1797779092220,
    })
    expect(fromGet.status).toBe('working')
    expect(fromGet.statusApp).toBe('claude-code')
    expect(fromGet.statusMessage).toBe('Running tests')
    expect(fromGet.runId).toBe('run-123')
    expect(fromGet.taskKey).toBe('ENG-164')
    expect(fromGet.role).toBe('developer')

    const finishedOk = normalizeHcTerminal({
      address: 't10',
      cwd: '/tmp',
      state: 'finished',
      exit_code: 0,
      signal: null,
    })
    expect(finishedOk.status).toBe('done')

    const finishedFailed = normalizeHcTerminal({
      address: 't11',
      cwd: '/tmp',
      state: 'finished',
      exit_code: 1,
      signal: null,
    })
    expect(finishedFailed.status).toBe('blocked')
  })

  it('validates real OSC 7501 agent states and herdr-app places', () => {
    expect(HERDR_AGENT_STATES).toEqual(['idle', 'working', 'done', 'blocked', 'error'])
    expect(HERDR_PLACES).toEqual(['tab', 'right', 'down'])
    expect(normalizeHerdrAgentState(' WORKING ')).toBe('working')
    expect(normalizeHerdrAgentState('error')).toBe('error')
    expect(() => normalizeHerdrAgentState('unknown')).toThrow(/Unsupported Herdr agent state/)
  })
})
