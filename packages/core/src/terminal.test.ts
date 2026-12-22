import { describe, expect, it } from 'vitest'
import {
  detectTerminalEnvironment,
  emitOsc52Clipboard,
  emitOsc7501,
  encodeOsc52Clipboard,
  encodeOsc7501,
  encodeOscWindowTitle,
  formatOsc8Hyperlink,
  formatSshPortForwardHint,
  formatTerminalLinkLine,
  isHerdrTerminalSession,
  isSshSession,
} from './terminal'

describe('terminal environment detection', () => {
  it('detects SSH sessions via SSH_CONNECTION, SSH_TTY, or SSH_CLIENT', () => {
    expect(isSshSession({ SSH_CONNECTION: '10.0.0.1 54321 10.0.0.2 22' })).toBe(true)
    expect(isSshSession({ SSH_TTY: '/dev/pts/1' })).toBe(true)
    expect(isSshSession({ SSH_CLIENT: '10.0.0.1 54321 22' })).toBe(true)
    expect(isSshSession({ SSH_CONNECTION: '   ' })).toBe(false)
    expect(isSshSession({})).toBe(false)

    const env = detectTerminalEnvironment({
      env: { SSH_TTY: '/dev/pts/0', DISPLAY: ':0' },
      platform: 'linux',
    })
    expect(env).toEqual({
      isSsh: true,
      isHeadless: true,
      canOpenLocalBrowser: false,
      reason: 'ssh',
    })
  })

  it('detects headless Linux when DISPLAY and WAYLAND_DISPLAY are missing', () => {
    expect(detectTerminalEnvironment({ env: {}, platform: 'linux' })).toEqual({
      isSsh: false,
      isHeadless: true,
      canOpenLocalBrowser: false,
      reason: 'no_display',
    })

    expect(detectTerminalEnvironment({ env: { DISPLAY: ':0' }, platform: 'linux' })).toEqual({
      isSsh: false,
      isHeadless: false,
      canOpenLocalBrowser: true,
    })

    expect(
      detectTerminalEnvironment({ env: { WAYLAND_DISPLAY: 'wayland-0' }, platform: 'linux' }),
    ).toEqual({
      isSsh: false,
      isHeadless: false,
      canOpenLocalBrowser: true,
    })
  })

  it('treats local macOS and Windows sessions without SSH as GUI-capable', () => {
    expect(detectTerminalEnvironment({ env: {}, platform: 'darwin' })).toEqual({
      isSsh: false,
      isHeadless: false,
      canOpenLocalBrowser: true,
    })
    expect(detectTerminalEnvironment({ env: {}, platform: 'win32' })).toEqual({
      isSsh: false,
      isHeadless: false,
      canOpenLocalBrowser: true,
    })
  })

  it('detects remote Herdr (hc) sessions without local herdr-app GUI and honors SUPERSONIC_REMOTE override', () => {
    expect(isHerdrTerminalSession({ HC_TERMINAL_SOCKET: '/tmp/default.sock' })).toBe(true)
    expect(isHerdrTerminalSession({ HC_TERMINAL_ID: 'term-1' })).toBe(true)
    expect(isHerdrTerminalSession({})).toBe(false)

    // Remote Mac mini running hc daemon without local herdr-app GUI
    expect(
      detectTerminalEnvironment({
        env: { HC_TERMINAL_SOCKET: '/Users/kelly/.local/state/herdr-core/default/default.sock' },
        platform: 'darwin',
        isLocalHerdrGuiRunning: () => false,
      }),
    ).toEqual({
      isSsh: false,
      isHeadless: true,
      canOpenLocalBrowser: false,
      reason: 'remote_herdr',
    })

    // Local macOS running hc inside local herdr-app GUI
    expect(
      detectTerminalEnvironment({
        env: { HC_TERMINAL_ID: 'term-42' },
        platform: 'darwin',
        isLocalHerdrGuiRunning: () => true,
      }),
    ).toEqual({
      isSsh: false,
      isHeadless: false,
      canOpenLocalBrowser: true,
    })

    // Explicit SUPERSONIC_REMOTE=1 forces remote even on local darwin
    expect(
      detectTerminalEnvironment({
        env: { SUPERSONIC_REMOTE: '1' },
        platform: 'darwin',
      }),
    ).toEqual({
      isSsh: false,
      isHeadless: true,
      canOpenLocalBrowser: false,
      reason: 'remote_env',
    })

    // Explicit SUPERSONIC_REMOTE=0 overrides remote Herdr detection
    expect(
      detectTerminalEnvironment({
        env: { HC_TERMINAL_SOCKET: '/tmp/default.sock', SUPERSONIC_REMOTE: '0' },
        platform: 'darwin',
        isLocalHerdrGuiRunning: () => false,
      }),
    ).toEqual({
      isSsh: false,
      isHeadless: false,
      canOpenLocalBrowser: true,
    })
  })
})

describe('SSH hints, OSC 52 clipboard, OSC 8 hyperlinks, and OSC 7501 status sequences', () => {
  it('encodes and emits OSC 52 clipboard writes', () => {
    const url = 'https://gosupersonic.sh/projects/p-1/tasks/t-1'
    const expected = `\u001b]52;c;${Buffer.from(url, 'utf8').toString('base64')}\u0007`
    expect(encodeOsc52Clipboard(url)).toBe(expected)

    const writes: string[] = []
    const seq = emitOsc52Clipboard(
      {
        write: (chunk) => {
          writes.push(chunk)
        },
      },
      url,
    )
    expect(seq).toBe(expected)
    expect(writes).toEqual([expected])
  })
  it('formats exact SSH loopback forwarding hints', () => {
    expect(formatSshPortForwardHint(43123)).toBe(
      'ssh -L 127.0.0.1:43123:127.0.0.1:43123 <remote-host>',
    )
    expect(formatSshPortForwardHint(8765, 'dev@box.internal')).toBe(
      'ssh -L 127.0.0.1:8765:127.0.0.1:8765 dev@box.internal',
    )
  })

  it('formats OSC 8 clickable hyperlinks and terminal link lines', () => {
    const url = 'https://gosupersonic.sh/projects/p-1/tasks/t-1'
    expect(formatOsc8Hyperlink(url)).toBe(`\u001b]8;;${url}\u001b\\${url}\u001b]8;;\u001b\\`)
    expect(formatTerminalLinkLine(url)).toBe(`\u001b]8;;${url}\u001b\\${url}\u001b]8;;\u001b\\`)
    expect(formatTerminalLinkLine(url, 'ENG-1')).toBe(
      `\u001b]8;;${url}\u001b\\ENG-1\u001b]8;;\u001b\\ (${url})`,
    )
  })

  it('encodes and emits standard OSC 7501 sequences with sanitized metadata', () => {
    expect(encodeOsc7501('idle')).toBe('\u001b]7501;state=idle\u0007')
    expect(
      encodeOsc7501('working', {
        taskKey: 'ENG-158',
        role: 'developer',
        runId: 'run-42',
        reason: 'claimed;started\nnow',
      }),
    ).toBe(
      '\u001b]7501;state=working;task=ENG-158;role=developer;run_id=run-42;reason=claimed started now\u0007',
    )

    const chunks: string[] = []
    const seq = emitOsc7501(
      {
        write: (chunk) => {
          chunks.push(chunk)
        },
      },
      'blocked',
      { taskKey: 'ENG-2', reason: 'human_gated' },
    )
    expect(seq).toBe('\u001b]7501;state=blocked;task=ENG-2;reason=human_gated\u0007')
    expect(chunks).toEqual([seq])
  })

  it('encodes sanitized OSC 0/2 window title sequences', () => {
    expect(encodeOscWindowTitle('Supersonic · Engineering\n')).toBe(
      '\u001b]0;Supersonic · Engineering\u0007\u001b]2;Supersonic · Engineering\u0007',
    )
  })
})
