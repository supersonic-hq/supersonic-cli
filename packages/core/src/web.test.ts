import { describe, expect, it } from 'vitest'
import {
  activityWebUrl,
  boardWebUrl,
  buildWebAppUrl,
  calendarEventWebUrl,
  calendarWebUrl,
  defaultWebOpenerCommandRunner,
  documentWebUrl,
  documentsWebUrl,
  isOrcaTerminal,
  isRexTerminal,
  openWebUrl,
  parseCommandTemplate,
  projectWebUrl,
  projectsWebUrl,
  resolveWebOpenerCommand,
  systemBrowserCommandForPlatform,
  taskWebUrl,
  validateSafeWebUrl,
  type WebOpenerCommandRunner,
} from './web'

const SERVER = 'https://gosupersonic.sh'
const PROJECT_ID = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
const BOARD_ID = 'c4a60829-f2ef-41bc-a26e-80e4ba66c873'
const TASK_ID = '2182c266-29f5-4cb9-b38b-372ddba96c0c'

describe('web URL builders and security invariants', () => {
  it('builds deterministic live Supersonic web routes', () => {
    expect(projectsWebUrl()).toBe(`${SERVER}/projects`)
    expect(projectsWebUrl('https://custom.supersonic.test/')).toBe(
      'https://custom.supersonic.test/projects',
    )
    expect(projectWebUrl(SERVER, PROJECT_ID)).toBe(`${SERVER}/projects/${PROJECT_ID}`)
    expect(boardWebUrl(SERVER, PROJECT_ID, BOARD_ID)).toBe(
      `${SERVER}/projects/${PROJECT_ID}/boards/${BOARD_ID}`,
    )
    expect(taskWebUrl(SERVER, PROJECT_ID, TASK_ID)).toBe(
      `${SERVER}/projects/${PROJECT_ID}/tasks/${TASK_ID}`,
    )
    expect(documentsWebUrl(SERVER, PROJECT_ID)).toBe(`${SERVER}/projects/${PROJECT_ID}/documents`)
    expect(documentWebUrl(SERVER, PROJECT_ID, 'doc-1')).toBe(
      `${SERVER}/projects/${PROJECT_ID}/documents/doc-1`,
    )
    expect(calendarWebUrl(SERVER, PROJECT_ID)).toBe(`${SERVER}/projects/${PROJECT_ID}/calendar`)
    expect(calendarEventWebUrl(SERVER, PROJECT_ID, 'ev-1')).toBe(
      `${SERVER}/projects/${PROJECT_ID}/calendar/ev-1`,
    )
    expect(activityWebUrl(SERVER, PROJECT_ID)).toBe(`${SERVER}/projects/${PROJECT_ID}/activity`)
  })

  it('encodes path segments and resolves default hierarchy board -> project -> /projects', () => {
    expect(taskWebUrl('https://gosupersonic.sh/', 'p/1', 't 2')).toBe(
      'https://gosupersonic.sh/projects/p%2F1/tasks/t%202',
    )
    expect(buildWebAppUrl({ serverUrl: SERVER, projectId: PROJECT_ID, boardId: BOARD_ID })).toBe(
      `${SERVER}/projects/${PROJECT_ID}/boards/${BOARD_ID}`,
    )
    expect(buildWebAppUrl({ serverUrl: SERVER, projectId: PROJECT_ID })).toBe(
      `${SERVER}/projects/${PROJECT_ID}`,
    )
    expect(buildWebAppUrl({ serverUrl: SERVER })).toBe(`${SERVER}/projects`)
    expect(
      buildWebAppUrl({
        serverUrl: SERVER,
        projectId: PROJECT_ID,
        boardId: BOARD_ID,
        view: 'projects',
      }),
    ).toBe(`${SERVER}/projects`)
    expect(buildWebAppUrl({ serverUrl: SERVER, projectId: PROJECT_ID, taskId: TASK_ID })).toBe(
      `${SERVER}/projects/${PROJECT_ID}/tasks/${TASK_ID}`,
    )
    expect(buildWebAppUrl({ serverUrl: SERVER, projectId: PROJECT_ID, view: 'documents' })).toBe(
      `${SERVER}/projects/${PROJECT_ID}/documents`,
    )
    expect(buildWebAppUrl({ serverUrl: SERVER, projectId: PROJECT_ID, view: 'calendar' })).toBe(
      `${SERVER}/projects/${PROJECT_ID}/calendar`,
    )
    expect(buildWebAppUrl({ serverUrl: SERVER, projectId: PROJECT_ID, view: 'activity' })).toBe(
      `${SERVER}/projects/${PROJECT_ID}/activity`,
    )
  })

  it('throws clear errors when required IDs are missing for scoped views', () => {
    expect(() => buildWebAppUrl({ view: 'task', taskId: TASK_ID })).toThrow(/projectId/)
    expect(() => buildWebAppUrl({ view: 'task', projectId: PROJECT_ID })).toThrow(/taskId/)
    expect(() => buildWebAppUrl({ view: 'documents' })).toThrow(/projectId/)
    expect(() => buildWebAppUrl({ view: 'calendar' })).toThrow(/projectId/)
    expect(() => buildWebAppUrl({ view: 'activity' })).toThrow(/projectId/)
    expect(() => projectWebUrl(SERVER, '   ')).toThrow(/projectId/)
  })

  it('enforces http/https schemes and blocks credentials, secrets, and control characters', () => {
    expect(validateSafeWebUrl('http://127.0.0.1:4000/projects')).toBe(
      'http://127.0.0.1:4000/projects',
    )
    expect(validateSafeWebUrl('https://gosupersonic.sh/projects?view=board')).toBe(
      'https://gosupersonic.sh/projects?view=board',
    )

    expect(() => validateSafeWebUrl('')).toThrow(/Invalid web URL/)
    expect(() => validateSafeWebUrl('not-a-url')).toThrow(/Invalid web URL/)
    expect(() => validateSafeWebUrl('javascript:alert(1)')).toThrow(/only http: and https:/)
    expect(() => validateSafeWebUrl('file:///etc/passwd')).toThrow(/only http: and https:/)
    expect(() => validateSafeWebUrl('https://user:pass@gosupersonic.sh/projects')).toThrow(
      /embedded credentials/,
    )
    expect(() =>
      validateSafeWebUrl('https://gosupersonic.sh/projects?access_token=secret123'),
    ).toThrow(/sensitive credential/)
    expect(() =>
      validateSafeWebUrl('https://gosupersonic.sh/projects?api_key=sup_live_123'),
    ).toThrow(/sensitive credential/)
    expect(() =>
      validateSafeWebUrl('https://gosupersonic.sh/projects?approval_secret=abc'),
    ).toThrow(/sensitive credential/)
    expect(() => validateSafeWebUrl('https://gosupersonic.sh/projects#token=leak')).toThrow(
      /sensitive credential/,
    )
    expect(() => validateSafeWebUrl('https://gosupersonic.sh/projects\nmalicious')).toThrow(
      /control characters/,
    )
    expect(() => validateSafeWebUrl('https://gosupersonic.sh/projects\u009bmalicious')).toThrow(
      /control characters/,
    )
  })

  it('canonicalizes URLs to percent-encode raw spaces and quotes', () => {
    expect(validateSafeWebUrl('https://gosupersonic.sh/projects/foo bar')).toBe(
      'https://gosupersonic.sh/projects/foo%20bar',
    )
    expect(validateSafeWebUrl('https://gosupersonic.sh/projects/"&calc')).toBe(
      'https://gosupersonic.sh/projects/%22&calc',
    )
    expect(validateSafeWebUrl('https://gosupersonic.sh/projects?q=a "b" c&x=1')).toBe(
      'https://gosupersonic.sh/projects?q=a%20%22b%22%20c&x=1',
    )
  })

  it('handles malformed percent-encoding in URL fragments without throwing URIError', () => {
    expect(validateSafeWebUrl('https://gosupersonic.sh/projects#%ZZ=1')).toBe(
      'https://gosupersonic.sh/projects#%ZZ=1',
    )
    expect(() =>
      validateSafeWebUrl('https://gosupersonic.sh/projects#%ZZ=1&access_token=abc'),
    ).toThrow(/sensitive credential/)
    expect(() => validateSafeWebUrl('https://gosupersonic.sh/projects#access%5Ftoken=abc')).toThrow(
      /sensitive credential/,
    )
  })

  it('rejects base serverUrl values containing query strings or fragments and strips trailing slashes', () => {
    expect(projectsWebUrl('https://custom.supersonic.test///')).toBe(
      'https://custom.supersonic.test/projects',
    )
    expect(projectsWebUrl('https://custom.supersonic.test/subpath///')).toBe(
      'https://custom.supersonic.test/subpath/projects',
    )

    expect(() => projectsWebUrl('https://gosupersonic.sh/?foo=bar')).toThrow(
      /must not include a query string or fragment/,
    )
    expect(() => projectsWebUrl('https://gosupersonic.sh/#frag')).toThrow(
      /must not include a query string or fragment/,
    )
    expect(() => projectsWebUrl('https://gosupersonic.sh/?')).toThrow(
      /must not include a query string or fragment/,
    )
    expect(() => projectsWebUrl('https://gosupersonic.sh/#')).toThrow(
      /must not include a query string or fragment/,
    )
    expect(() =>
      buildWebAppUrl({ serverUrl: 'https://gosupersonic.sh/?foo=bar', projectId: PROJECT_ID }),
    ).toThrow(/must not include a query string or fragment/)
  })
})

describe('host terminal detection and web_opener command templates', () => {
  it('detects Orca and Rex terminal environments from verified upstream env signals', () => {
    expect(isOrcaTerminal({})).toBe(false)
    expect(isOrcaTerminal({ TERM_PROGRAM: 'Orca' })).toBe(true)
    expect(isOrcaTerminal({ TERM_PROGRAM: 'orca' })).toBe(true)
    expect(isOrcaTerminal({ ORCA_TAB_ID: 'tab-1' })).toBe(true)
    expect(isOrcaTerminal({ ORCA_PANE_KEY: 'pane-1' })).toBe(true)
    expect(isOrcaTerminal({ ORCA_WORKTREE_ID: 'wt-1' })).toBe(true)

    expect(isRexTerminal({})).toBe(false)
    expect(isRexTerminal({ TERM_PROGRAM: 'rex' })).toBe(true)
    expect(isRexTerminal({ TERM: 'xterm-rex' })).toBe(true)
    expect(isRexTerminal({ REX_BLOCK: 'blk-1' })).toBe(true)
    expect(isRexTerminal({ REX_SESSION: 'ses-1' })).toBe(true)
    expect(isRexTerminal({ REX_CLIENT: 'cli-1' })).toBe(true)
    expect(isRexTerminal({ REX_SERVER: 'unix:///tmp/rex.sock' })).toBe(true)
    expect(isRexTerminal({ BROWSER: 'rex-open' })).toBe(true)
    expect(isRexTerminal({ BROWSER: '/usr/local/bin/rex-open' })).toBe(true)
    expect(isRexTerminal({ BROWSER: 'firefox' })).toBe(false)
  })

  it('parses string and object web_opener configs safely without shell execution', () => {
    const url = `${SERVER}/projects/${PROJECT_ID}`

    expect(parseCommandTemplate(`"my browser" --flag 'a b' c\\ d`)).toEqual([
      'my browser',
      '--flag',
      'a b',
      'c d',
    ])
    expect(() => parseCommandTemplate('"unterminated')).toThrow(/Unterminated quote/)

    expect(resolveWebOpenerCommand('herdr-web-browser {url}', url)).toEqual({
      command: 'herdr-web-browser',
      args: [url],
    })
    expect(resolveWebOpenerCommand('rexweb --tab={url} --focus', url)).toEqual({
      command: 'rexweb',
      args: [`--tab=${url}`, '--focus'],
    })
    expect(resolveWebOpenerCommand('herdr-web-browser --new-pane', url)).toEqual({
      command: 'herdr-web-browser',
      args: ['--new-pane', url],
    })
    expect(
      resolveWebOpenerCommand({ command: 'custom-open', args: ['--open', '{url}'] }, url),
    ).toEqual({
      command: 'custom-open',
      args: ['--open', url],
    })
    expect(resolveWebOpenerCommand({ command: 'custom-open', args: ['--bg'] }, url)).toEqual({
      command: 'custom-open',
      args: ['--bg', url],
    })
    expect(resolveWebOpenerCommand('opener --arg "; rm -rf /"', url)).toEqual({
      command: 'opener',
      args: ['--arg', '; rm -rf /', url],
    })
    expect(() => resolveWebOpenerCommand('   ', url)).toThrow(/cannot be empty/)
    expect(() => resolveWebOpenerCommand('{url} --bad', url)).toThrow(/must not contain/)
  })

  it('selects platform-appropriate system browser commands and prevents Windows shell injection', () => {
    const url = `${SERVER}/projects`
    expect(systemBrowserCommandForPlatform(url, 'darwin')).toEqual({
      command: 'open',
      args: [url],
    })
    expect(systemBrowserCommandForPlatform(url, 'linux')).toEqual({
      command: 'xdg-open',
      args: [url],
    })
    expect(systemBrowserCommandForPlatform(url, 'win32')).toEqual({
      command: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', url],
    })

    // Windows opener uses shell-free rundll32.exe (never cmd.exe) and canonicalizes raw spaces/quotes
    const adversarialCases: Array<{ input: string; expectedUrl: string }> = [
      {
        input: 'https://gosupersonic.sh/projects?a=1&b=2',
        expectedUrl: 'https://gosupersonic.sh/projects?a=1&b=2',
      },
      {
        input: 'https://gosupersonic.sh/projects?a=1|calc.exe',
        expectedUrl: 'https://gosupersonic.sh/projects?a=1|calc.exe',
      },
      {
        input: 'https://gosupersonic.sh/projects/"&calc.exe',
        expectedUrl: 'https://gosupersonic.sh/projects/%22&calc.exe',
      },
      {
        input: 'https://gosupersonic.sh/projects/foo bar',
        expectedUrl: 'https://gosupersonic.sh/projects/foo%20bar',
      },
      {
        input: 'https://gosupersonic.sh/projects?env=%COMSPEC%',
        expectedUrl: 'https://gosupersonic.sh/projects?env=%COMSPEC%',
      },
    ]

    for (const { input, expectedUrl } of adversarialCases) {
      const spec = systemBrowserCommandForPlatform(input, 'win32')
      expect(spec.command).toBe('rundll32.exe')
      expect(spec.args).toEqual(['url.dll,FileProtocolHandler', expectedUrl])
      expect(spec.args[1]).not.toMatch(/[\s"<>]/)
    }
  })
})

describe('openWebUrl priority chain and fallbacks', () => {
  const url = `${SERVER}/projects/${PROJECT_ID}/boards/${BOARD_ID}`

  it('handles --print-url first without spawning any opener (non-TTY plain URL vs TTY OSC 8)', async () => {
    const calls: Array<{ command: string; args: readonly string[] }> = []
    const runCommand: WebOpenerCommandRunner = async (command, args) => {
      calls.push({ command, args })
      return { exitCode: 0 }
    }

    const nonTty = await openWebUrl(url, {
      env: { TERM_PROGRAM: 'Orca' },
      isTty: false,
      webOpener: 'herdr-web-browser {url}',
      printUrlOnly: true,
      runCommand,
    })
    expect(nonTty).toEqual({
      url,
      method: 'print_url',
      opened: false,
      output: url,
    })
    expect(calls).toEqual([])

    const ttyNoLabel = await openWebUrl(url, {
      isTty: true,
      printUrlOnly: true,
      runCommand,
    })
    expect(ttyNoLabel.method).toBe('print_url')
    expect(ttyNoLabel.opened).toBe(false)
    expect(ttyNoLabel.output).toBe(`\u001b]8;;${url}\u001b\\${url}\u001b]8;;\u001b\\`)

    const ttyWithLabel = await openWebUrl(url, {
      isTty: true,
      label: 'ENG-205',
      printUrlOnly: true,
      runCommand,
    })
    expect(ttyWithLabel.output).toBe(`\u001b]8;;${url}\u001b\\ENG-205\u001b]8;;\u001b\\ (${url})`)
  })

  it('prefers web_opener over Orca, Rex, and system browser unless external is true', async () => {
    const calls: Array<{ command: string; args: readonly string[] }> = []
    const runCommand: WebOpenerCommandRunner = async (command, args) => {
      calls.push({ command, args })
      return { exitCode: 0 }
    }

    const res = await openWebUrl(url, {
      env: { TERM_PROGRAM: 'Orca', REX_BLOCK: 'b-1' },
      platform: 'darwin',
      webOpener: { command: 'herdr-web-browser', args: ['--url', '{url}'] },
      runCommand,
    })
    expect(res.method).toBe('web_opener')
    expect(res.opened).toBe(true)
    expect(res.output).toContain(url)
    expect(calls).toEqual([{ command: 'herdr-web-browser', args: ['--url', url] }])

    // external: true bypasses web_opener and Orca, reaches Rex client open
    calls.length = 0
    const extRes = await openWebUrl(url, {
      env: { TERM_PROGRAM: 'Orca', REX_BLOCK: 'b-1' },
      platform: 'darwin',
      webOpener: 'herdr-web-browser {url}',
      external: true,
      runCommand,
    })
    expect(extRes.method).toBe('rex')
    expect(extRes.opened).toBe(true)
    expect(calls).toEqual([{ command: 'rex', args: ['open', url] }])
  })

  it('invokes verified `orca open-url --url <url>` inside Orca and falls back cleanly on error', async () => {
    const calls: Array<{ command: string; args: readonly string[] }> = []
    const successRunner: WebOpenerCommandRunner = async (command, args) => {
      calls.push({ command, args })
      return { exitCode: 0 }
    }

    const orcaRes = await openWebUrl(url, {
      env: { ORCA_TAB_ID: 'tab-42' },
      platform: 'darwin',
      runCommand: successRunner,
    })
    expect(orcaRes.method).toBe('orca')
    expect(orcaRes.opened).toBe(true)
    expect(orcaRes.output).toContain(url)
    expect(calls).toEqual([{ command: 'orca', args: ['open-url', '--url', url] }])

    // Fallback when web_opener and orca both fail on local macOS -> system `open`
    calls.length = 0
    const fallbackRunner: WebOpenerCommandRunner = async (command, args) => {
      calls.push({ command, args })
      if (command === 'broken-opener') {
        return { exitCode: null, error: 'ENOENT' }
      }
      if (command === 'orca') {
        return { exitCode: 1 }
      }
      return { exitCode: 0 }
    }

    const fallbackRes = await openWebUrl(url, {
      env: { TERM_PROGRAM: 'Orca' },
      platform: 'darwin',
      webOpener: 'broken-opener {url}',
      runCommand: fallbackRunner,
    })
    expect(fallbackRes.method).toBe('system')
    expect(fallbackRes.opened).toBe(true)
    expect(fallbackRes.output).toBe(`Opened ${url}`)
    expect(calls).toEqual([
      { command: 'broken-opener', args: [url] },
      { command: 'orca', args: ['open-url', '--url', url] },
      { command: 'open', args: [url] },
    ])
  })

  it('invokes verified `rex open <url>` inside Rex (including over SSH) and falls back to SSH OSC 8 on failure', async () => {
    const calls: Array<{ command: string; args: readonly string[] }> = []
    const rexRes = await openWebUrl(url, {
      env: { SSH_CONNECTION: '10.0.0.1 50000 10.0.0.2 22', REX_BLOCK: 'blk-9' },
      platform: 'linux',
      runCommand: async (command, args) => {
        calls.push({ command, args })
        return { exitCode: 0 }
      },
    })
    expect(rexRes.method).toBe('rex')
    expect(rexRes.opened).toBe(true)
    expect(rexRes.output).toContain(url)
    expect(calls).toEqual([{ command: 'rex', args: ['open', url] }])

    // When rex open fails over SSH -> OSC 8 fallback, never spawns local xdg-open
    calls.length = 0
    const sshFallback = await openWebUrl(url, {
      env: { SSH_CONNECTION: '10.0.0.1 50000 10.0.0.2 22', BROWSER: 'rex-open' },
      platform: 'linux',
      label: 'ENG-205',
      runCommand: async (command, args) => {
        calls.push({ command, args })
        return { exitCode: 1 }
      },
    })
    expect(sshFallback.method).toBe('osc8_fallback')
    expect(sshFallback.opened).toBe(false)
    expect(sshFallback.output).toContain(`\u001b]8;;${url}\u001b\\ENG-205\u001b]8;;\u001b\\`)
    expect(sshFallback.output).toContain(url)
    expect(sshFallback.fallbackReason).toContain('rex open exited with code 1')
    expect(calls).toEqual([{ command: 'rex', args: ['open', url] }])
  })

  it('emits OSC 8 fallback over SSH/headless without spawning a browser, and handles openSystemBrowser errors', async () => {
    const sshRes = await openWebUrl(url, {
      env: { SSH_TTY: '/dev/pts/1' },
      platform: 'linux',
      openSystemBrowser: () => {
        throw new Error('must not open browser over SSH')
      },
    })
    expect(sshRes.method).toBe('osc8_fallback')
    expect(sshRes.opened).toBe(false)
    expect(sshRes.output).toContain(`\u001b]8;;${url}\u001b\\${url}\u001b]8;;\u001b\\`)

    const failedSysCallback = await openWebUrl(url, {
      env: {},
      platform: 'darwin',
      openSystemBrowser: () => {
        throw new Error('browser unavailable')
      },
    })
    expect(failedSysCallback.method).toBe('osc8_fallback')
    expect(failedSysCallback.opened).toBe(false)
    expect(failedSysCallback.fallbackReason).toContain('browser unavailable')

    const failedSysCmd = await openWebUrl(url, {
      env: { DISPLAY: ':0' },
      platform: 'linux',
      runCommand: async () => ({ exitCode: 127 }),
    })
    expect(failedSysCmd.method).toBe('osc8_fallback')
    expect(failedSysCmd.opened).toBe(false)
    expect(failedSysCmd.fallbackReason).toContain('xdg-open')
  })

  it('runs defaultWebOpenerCommandRunner safely for success, non-zero exit, and missing binary', async () => {
    const ok = await defaultWebOpenerCommandRunner(process.execPath, ['-e', 'process.exit(0)'], {
      env: process.env,
    })
    expect(ok).toEqual({ exitCode: 0 })

    const nonZero = await defaultWebOpenerCommandRunner(
      process.execPath,
      ['-e', 'process.exit(7)'],
      { env: process.env },
    )
    expect(nonZero).toEqual({ exitCode: 7 })

    const missing = await defaultWebOpenerCommandRunner(
      'supersonic-nonexistent-opener-binary-xyz',
      [url],
      { env: process.env },
    )
    expect(missing.exitCode).toBeNull()
    expect(missing.error).toBeTruthy()
  })

  it('emits OSC 52 clipboard write + OSC 8 link on remote Herdr (hc) and SSH without invoking local browser', async () => {
    const oscWrites: string[] = []
    let openerInvoked = false
    const result = await openWebUrl(url, {
      env: { HC_TERMINAL_SOCKET: '/Users/kelly/.local/state/herdr-core/default/default.sock' },
      platform: 'darwin',
      environment: {
        isSsh: false,
        isHeadless: true,
        canOpenLocalBrowser: false,
        reason: 'remote_herdr',
      },
      isTty: true,
      label: 'ENG-214',
      oscOutput: {
        write: (chunk) => {
          oscWrites.push(chunk)
        },
      },
      runCommand: async () => {
        openerInvoked = true
        return { exitCode: 0 }
      },
      openSystemBrowser: () => {
        openerInvoked = true
      },
    })

    expect(openerInvoked).toBe(false)
    expect(result.method).toBe('osc8_fallback')
    expect(result.opened).toBe(false)
    expect(result.copiedToClipboard).toBe(true)
    const expectedOsc52 = `\u001b]52;c;${Buffer.from(url, 'utf8').toString('base64')}\u0007`
    expect(result.osc52).toBe(expectedOsc52)
    expect(oscWrites).toEqual([expectedOsc52])
    expect(result.output).toContain(`\u001b]8;;${url}\u001b\\ENG-214\u001b]8;;\u001b\\`)
  })
})
