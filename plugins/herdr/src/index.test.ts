import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { HERDR_MOD_DIR, loadBundledHerdrModManifest, loadBundledHerdrTemplates } from './index'

interface MockSpace {
  id: string
  active: boolean
  folder: string
  machine: string | null
  branch: string | null
  tabs: Array<{ id: string }>
}

interface MockPane {
  tab: string
  cwd: string | null
}

const herdrState = {
  checking: true,
  window: null as { visible: boolean; platform?: 'macos' | 'linux' | 'windows' } | null,
  home: '/Users/laptop',
  spaces: [] as MockSpace[],
  panes: [] as MockPane[],
  execCalls: [] as Array<{ command: string; args: string[]; options: unknown }>,
  readTextFileCalls: [] as Array<{ path: string; options: unknown }>,
  hcCalls: [] as string[][],
  runCalls: [] as Array<{ name: string; args: unknown }>,
  notifyCalls: [] as Array<Record<string, unknown>>,
  nextCommands: [] as string[],
  execImpl: async (_command: string, _args?: string[], _options?: unknown) => ({
    code: 0,
    stdout: '',
    stderr: '',
  }),
  readTextFileImpl: async (_path: string, _options?: unknown): Promise<string | null> => null,
  hcImpl: async (_args: string[]) => ({
    code: 0,
    stdout: '',
    stderr: '',
  }),
}

function createFluentElement(): Record<string, unknown> {
  const proxy: Record<string, unknown> = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') return undefined
        if (prop === 'when') {
          return (cond: boolean, fn: (el: unknown) => unknown) => (cond ? fn(proxy) : proxy)
        }
        return () => proxy
      },
    },
  )
  return proxy
}

vi.mock('gpui-kit', () => ({
  View: class MockView {
    render(): null {
      return null
    }
  },
  div: () => createFluentElement(),
}))

vi.mock('gpui-base', () => ({
  h_flex: () => createFluentElement(),
  v_flex: () => createFluentElement(),
}))

vi.mock('herdr', () => ({
  agents: () => [],
  checking: () => herdrState.checking,
  exec: async (command: string, args: string[] = [], options?: unknown) => {
    herdrState.execCalls.push({ command, args, options })
    return herdrState.execImpl(command, args, options)
  },
  focused: () => null,
  hc: async (args: string[]) => {
    herdrState.hcCalls.push(args)
    return herdrState.hcImpl(args)
  },
  home: () => herdrState.home,
  nextCommand: () => {
    const next = herdrState.nextCommands.shift()
    if (next !== undefined) {
      return Promise.resolve(next)
    }
    return new Promise<string>(() => {})
  },
  notify: (payload: Record<string, unknown>) => {
    herdrState.notifyCalls.push(payload)
    return 'toast-1'
  },
  panes: () => herdrState.panes,
  readTextFile: async (path: string, options?: unknown) => {
    herdrState.readTextFileCalls.push({ path, options })
    return herdrState.readTextFileImpl(path, options)
  },
  run: (name: string, args?: unknown) => {
    herdrState.runCalls.push({ name, args })
    return null
  },
  spaces: () => herdrState.spaces,
  terminals: () => [],
  theme: () => ({}),
  window: () => herdrState.window,
}))

interface BoardTaskFixture {
  id: string
  key: string
  title: string
  status: string
  stage_kind: string | null
  role: string | null
  assignee_kind: string | null
  assignee_handle: string | null
  leased: boolean
  human_gated: boolean
  claimable: boolean
  url: string
  human_gate_url: string | null
}

interface SupersonicModModule {
  default: new () => {
    cliStatus: string
    cliError: string
    boardSnapshot: {
      project: { id: string; source: string }
      board: { id: string; name: string; key: string }
      tasks: BoardTaskFixture[]
    } | null
    boardError: string
    openingWeb: boolean
    pollingPaused: boolean
    init(props: unknown, cx: MockContext): void
    refreshStatus(cx: MockContext): void
    openUrlLocally(url: string, cx: MockContext): Promise<boolean>
    openWebApp(cx: MockContext): void
    openTaskInBrowser(task: BoardTaskFixture, cx: MockContext): void
    launchBoardTask(task: BoardTaskFixture, cx: MockContext): void
    render(cx: MockContext): unknown
  }
  FALLBACK_WEB_URL: string
  formatCliStatus: (stdout: string) => string
  stripMachinePrefix: (id: string) => string
  isSafeHttpUrl: (value: string | null | undefined) => boolean
  parsePrintedWebUrl: (stdout: string) => string | null
  parseCommandTemplate: (template: string) => string[] | null
  localSupersonicConfigPath: (homeDir: string | null | undefined) => string | null
  resolveLocalWebOpenerSpec: (
    rawConfigJson: string | null | undefined,
    url: string,
  ) => { command: string; args: string[] } | null
  systemBrowserCommandForPlatform: (
    url: string,
    platform: string | null | undefined,
  ) => { command: string; args: string[] } | null
  parseBoardSnapshotJson: (
    stdout: string,
  ) =>
    | { ok: true; snapshot: { board: { name: string; key: string }; tasks: BoardTaskFixture[] } }
    | { ok: false; error: string }
  summarizeBoardTasks: (snapshot: unknown) => {
    humanGates: BoardTaskFixture[]
    ready: BoardTaskFixture[]
    inProgress: BoardTaskFixture[]
    inReview: BoardTaskFixture[]
    active: BoardTaskFixture[]
    counts: {
      total: number
      active: number
      ready: number
      inProgress: number
      inReview: number
      humanGates: number
    }
  }
  isLaunchableTask: (task: BoardTaskFixture) => boolean
  buildTaskLaunchHcArgs: (
    task: BoardTaskFixture,
    context: {
      machine?: string | null
      cwd?: string
      spaceId?: string
      projectId?: string
      boardId?: string
    },
  ) => string[] | null
  parseHcRunAddress: (stdout: string) => string | null
}

interface MockContext {
  focus_handle: () => { focus: () => void }
  spawn: (fn: (cx: MockContext) => Promise<void>) => void
  timer: { every: (ms: number, fn: (cx: MockContext) => void) => void }
  notify: () => void
  open_url: (url: string) => void
  stop_propagation: () => void
}

function isSupersonicModModule(value: unknown): value is SupersonicModModule {
  return (
    typeof value === 'object' &&
    value !== null &&
    'default' in value &&
    typeof value.default === 'function' &&
    'formatCliStatus' in value &&
    typeof value.formatCliStatus === 'function' &&
    'stripMachinePrefix' in value &&
    typeof value.stripMachinePrefix === 'function' &&
    'isSafeHttpUrl' in value &&
    typeof value.isSafeHttpUrl === 'function' &&
    'FALLBACK_WEB_URL' in value &&
    typeof value.FALLBACK_WEB_URL === 'string' &&
    'parsePrintedWebUrl' in value &&
    typeof value.parsePrintedWebUrl === 'function' &&
    'parseCommandTemplate' in value &&
    typeof value.parseCommandTemplate === 'function' &&
    'localSupersonicConfigPath' in value &&
    typeof value.localSupersonicConfigPath === 'function' &&
    'resolveLocalWebOpenerSpec' in value &&
    typeof value.resolveLocalWebOpenerSpec === 'function' &&
    'systemBrowserCommandForPlatform' in value &&
    typeof value.systemBrowserCommandForPlatform === 'function' &&
    'parseBoardSnapshotJson' in value &&
    typeof value.parseBoardSnapshotJson === 'function' &&
    'summarizeBoardTasks' in value &&
    typeof value.summarizeBoardTasks === 'function' &&
    'isLaunchableTask' in value &&
    typeof value.isLaunchableTask === 'function' &&
    'buildTaskLaunchHcArgs' in value &&
    typeof value.buildTaskLaunchHcArgs === 'function' &&
    'parseHcRunAddress' in value &&
    typeof value.parseHcRunAddress === 'function'
  )
}

async function loadHerdrModModule(): Promise<SupersonicModModule> {
  const modUrl = pathToFileURL(resolve(HERDR_MOD_DIR, 'main.js')).href
  const loaded: unknown = await import(modUrl)
  if (!isSupersonicModModule(loaded)) {
    throw new Error('Expected SupersonicMod exports from plugins/herdr/mods/supersonic/main.js')
  }
  return loaded
}

function createMockContext(options: { openUrlThrows?: boolean } = {}): {
  cx: MockContext
  openedUrls: string[]
  timers: Array<(cx: MockContext) => void>
  pendingTasks: Array<Promise<void>>
  notifyCount: () => number
} {
  const openedUrls: string[] = []
  const timers: Array<(cx: MockContext) => void> = []
  const pendingTasks: Array<Promise<void>> = []
  let notifications = 0

  const cx: MockContext = {
    focus_handle: () => ({ focus: () => {} }),
    spawn: (fn) => {
      pendingTasks.push(fn(cx))
    },
    timer: {
      every: (_ms, fn) => {
        timers.push(fn)
      },
    },
    notify: () => {
      notifications += 1
    },
    open_url: (url) => {
      if (options.openUrlThrows) {
        throw new Error('GPUI open_url unavailable')
      }
      openedUrls.push(url)
    },
    stop_propagation: () => {},
  }

  return {
    cx,
    openedUrls,
    timers,
    pendingTasks,
    notifyCount: () => notifications,
  }
}

beforeEach(() => {
  herdrState.checking = true
  herdrState.window = null
  herdrState.home = '/Users/laptop'
  herdrState.spaces = []
  herdrState.panes = []
  herdrState.execCalls = []
  herdrState.readTextFileCalls = []
  herdrState.hcCalls = []
  herdrState.runCalls = []
  herdrState.notifyCalls = []
  herdrState.nextCommands = []
  herdrState.execImpl = async () => ({ code: 0, stdout: '', stderr: '' })
  herdrState.readTextFileImpl = async () => null
  herdrState.hcImpl = async () => ({ code: 0, stdout: '', stderr: '' })
})

describe('@supersonic/plugin-herdr entrypoint', () => {
  it('loads and validates the bundled herdr-app mod.json and hc templates', () => {
    const manifest = loadBundledHerdrModManifest()
    expect(manifest.place).toBe('right')
    expect(manifest.title).toBe('Supersonic')
    expect(manifest.focusable).toBe(true)
    expect(manifest.palette?.length).toBe(6)
    expect(
      manifest.palette?.some((entry) => entry.title === 'Supersonic: Start Queue Runner'),
    ).toBe(false)
    expect(manifest.palette?.some((entry) => entry.title === 'Supersonic: Open TUI')).toBe(true)

    const toggleEntry = manifest.palette?.find(
      (entry) => entry.title === 'Supersonic: Toggle Panel',
    )
    expect(toggleEntry).toEqual({
      title: 'Supersonic: Toggle Panel',
      command: 'mod.open',
      args: { name: 'supersonic' },
      group: 'Supersonic',
      words: 'panel sidebar mod open toggle supersonic',
    })

    const openWebEntry = manifest.palette?.find(
      (entry) => entry.title === 'Supersonic: Open Web App',
    )
    expect(openWebEntry).toEqual({
      title: 'Supersonic: Open Web App',
      command: 'supersonic.open_web',
      group: 'Supersonic',
      words: 'web app browser board open link',
    })

    const mainJsPath = resolve(HERDR_MOD_DIR, 'main.js')
    expect(existsSync(mainJsPath)).toBe(true)
    const mainSource = readFileSync(mainJsPath, 'utf8')
    expect(mainSource).toContain("from 'gpui-kit'")
    expect(mainSource).toContain("from 'herdr'")
    expect(mainSource).not.toContain('herdr-plugin.toml')
    expect(mainSource).not.toContain('HERDR_SOCKET_PATH')
    expect(mainSource).not.toContain('supersonic-open-runner')
    expect(mainSource).toContain('supersonic-open-tui')

    const templates = loadBundledHerdrTemplates()
    expect(templates.map((t) => t.name)).toEqual(['supersonic-dev', 'supersonic-reviewer'])
  })

  it('formats CLI Status cleanly without trailing MCP Clients header artifacts', async () => {
    const { formatCliStatus } = await loadHerdrModModule()

    const fullStatus = [
      'Auth: signed in (oauth, https://gosupersonic.sh, sup_abc...1234)',
      'Project: 1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7 (board c4a60829-f2ef-41bc-a26e-80e4ba66c873) [.supersonic.json]',
      'MCP Clients:',
      '  - Claude Code: configured (/Users/dev/.claude.json)',
      '  - Codex: not configured (auto-bridge ready)',
      '  - Antigravity: configured (/Users/dev/.gemini/antigravity/mcp_config.json)',
      '  - Pi: not configured (auto-bridge ready)',
      '  - OpenCode: not configured (auto-bridge ready)',
      '',
    ].join('\n')

    const formatted = formatCliStatus(fullStatus)
    expect(formatted).toBe(
      'Auth: signed in (oauth, https://gosupersonic.sh, sup_abc...1234) · Project: 1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7 (board c4a60829-f2ef-41bc-a26e-80e4ba66c873) [.supersonic.json] · MCP: 2/5 configured',
    )
    expect(formatted).not.toContain('MCP Clients:')

    const bareHeaderStatus = [
      'Auth: not signed in (run "supersonic login")',
      'Project: no .supersonic.json found',
      'MCP Clients:',
    ].join('\n')
    const bareFormatted = formatCliStatus(bareHeaderStatus)
    expect(bareFormatted).toBe(
      'Auth: not signed in (run "supersonic login") · Project: no .supersonic.json found',
    )
    expect(bareFormatted).not.toContain('MCP Clients:')

    expect(formatCliStatus('   \n\n  ')).toBe('Supersonic connected')
    expect(formatCliStatus('Header Only:\n')).toBe('Supersonic connected')
    expect(formatCliStatus('Connected to local daemon\nHealthy\n')).toBe(
      'Connected to local daemon · Healthy',
    )
  })

  it('parses and summarizes board snapshots, task launchability, and hc run arguments', async () => {
    const {
      parseBoardSnapshotJson,
      summarizeBoardTasks,
      isLaunchableTask,
      buildTaskLaunchHcArgs,
      isSafeHttpUrl,
      stripMachinePrefix,
      parseHcRunAddress,
    } = await loadHerdrModModule()

    expect(stripMachinePrefix('vps/s-12')).toBe('s-12')
    expect(stripMachinePrefix('s-local')).toBe('s-local')
    expect(isSafeHttpUrl('https://gosupersonic.sh/projects/p1/tasks/t1')).toBe(true)
    expect(isSafeHttpUrl('http://127.0.0.1:4000/projects/p1/tasks/t1')).toBe(true)
    expect(isSafeHttpUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeHttpUrl('file:///etc/passwd')).toBe(false)
    expect(parseHcRunAddress('{"address":"vps/t9"}\n')).toBe('vps/t9')
    expect(parseHcRunAddress('not-json')).toBeNull()

    expect(parseBoardSnapshotJson('').ok).toBe(false)
    expect(parseBoardSnapshotJson('not json').ok).toBe(false)
    expect(parseBoardSnapshotJson('{"board":{}}').ok).toBe(false)

    const samplePayload = JSON.stringify({
      schema_version: 1,
      server_url: 'https://gosupersonic.sh',
      auth: { signed_in: true, kind: 'oauth', server_url: 'https://gosupersonic.sh' },
      project: { id: 'proj-1', source: 'file' },
      board: {
        id: 'board-1',
        name: 'Engineering',
        key: 'ENG',
        roles: ['developer', 'reviewer'],
        stage_order: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'],
        statuses: {
          Backlog: { kind: 'waiting', role: null },
          Ready: { kind: 'claimable', role: null },
          'In progress': { kind: 'working', role: null },
          'In review': { kind: 'claimable', role: 'reviewer' },
          Done: { kind: 'completed', role: null },
        },
      },
      tasks: [
        {
          id: 't-ready',
          key: 'ENG-10',
          title: 'Build sidebar parity',
          status: 'Ready',
          stage_kind: 'claimable',
          role: 'developer',
          assignee_kind: 'role',
          assignee_handle: null,
          leased: false,
          human_gated: false,
          claimable: true,
          url: 'https://gosupersonic.sh/projects/proj-1/tasks/t-ready',
          human_gate_url: null,
        },
        {
          id: 't-progress',
          key: 'ENG-11',
          title: 'Currently running task',
          status: 'In progress',
          stage_kind: 'working',
          role: 'developer',
          assignee_kind: 'role',
          assignee_handle: null,
          leased: true,
          human_gated: false,
          claimable: false,
          url: 'https://gosupersonic.sh/projects/proj-1/tasks/t-progress',
          human_gate_url: null,
        },
        {
          id: 't-review',
          key: 'ENG-12',
          title: 'Review PR #22',
          status: 'In review',
          stage_kind: 'claimable',
          role: 'reviewer',
          assignee_kind: 'role',
          assignee_handle: null,
          leased: false,
          human_gated: false,
          claimable: true,
          url: 'https://gosupersonic.sh/projects/proj-1/tasks/t-review',
          human_gate_url: null,
        },
        {
          id: 't-gate',
          key: 'ENG-13',
          title: 'Approve production deploy',
          status: 'Ready',
          stage_kind: 'claimable',
          role: null,
          assignee_kind: 'human',
          assignee_handle: 'victor',
          leased: false,
          human_gated: true,
          claimable: false,
          url: 'https://gosupersonic.sh/projects/proj-1/tasks/t-gate',
          human_gate_url: 'https://gosupersonic.sh/projects/proj-1/tasks/t-gate',
        },
        {
          id: 't-done',
          key: 'ENG-1',
          title: 'Completed task',
          status: 'Done',
          stage_kind: 'completed',
          role: 'developer',
          assignee_kind: 'role',
          assignee_handle: null,
          leased: false,
          human_gated: false,
          claimable: false,
          url: 'https://gosupersonic.sh/projects/proj-1/tasks/t-done',
          human_gate_url: null,
        },
      ],
    })

    const parsed = parseBoardSnapshotJson(samplePayload)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    const summary = summarizeBoardTasks(parsed.snapshot)
    expect(summary.counts).toEqual({
      total: 5,
      active: 4,
      ready: 1,
      inProgress: 1,
      inReview: 1,
      humanGates: 1,
    })

    const readyTask = summary.ready[0]!
    const progressTask = summary.inProgress[0]!
    const reviewTask = summary.inReview[0]!
    const gateTask = summary.humanGates[0]!

    expect(isLaunchableTask(readyTask)).toBe(true)
    expect(isLaunchableTask(reviewTask)).toBe(true)
    expect(isLaunchableTask(progressTask)).toBe(false)
    expect(isLaunchableTask(gateTask)).toBe(false)

    // Human-gated tasks must never generate hc launch args
    expect(
      buildTaskLaunchHcArgs(gateTask, {
        machine: 'vps',
        cwd: '/srv/repo',
        spaceId: 'vps/s-1',
        projectId: 'proj-1',
        boardId: 'board-1',
      }),
    ).toBeNull()

    const devArgs = buildTaskLaunchHcArgs(readyTask, {
      machine: 'vps',
      cwd: '/srv/repo',
      spaceId: 'vps/s-1',
      projectId: 'proj-1',
      boardId: 'board-1',
    })
    expect(devArgs).not.toBeNull()
    expect(devArgs).toContain('--on')
    expect(devArgs).toContain('vps')
    expect(devArgs).toContain('--cwd')
    expect(devArgs).toContain('/srv/repo')
    expect(devArgs).toContain('herdr.space=s-1')
    expect(devArgs).toContain('supersonic.task_key=ENG-10')
    expect(devArgs).toContain('supersonic-dev')

    const reviewArgs = buildTaskLaunchHcArgs(reviewTask, {
      machine: null,
      cwd: '/Users/dev/repo',
      spaceId: 's-local',
      projectId: 'proj-1',
      boardId: 'board-1',
    })
    expect(reviewArgs).not.toBeNull()
    expect(reviewArgs).not.toContain('--on')
    expect(reviewArgs).toContain('supersonic-reviewer')
  })

  it('polls board snapshots with visibility pause, launches claimable tasks, and opens human gates in local browser', async () => {
    const { default: SupersonicMod } = await loadHerdrModModule()

    herdrState.checking = false
    herdrState.window = { visible: true }
    herdrState.spaces = [
      {
        id: 'vps/s-remote',
        active: true,
        folder: '/srv/app',
        machine: 'vps',
        branch: 'main',
        tabs: [{ id: 'vps/t-1' }],
      },
    ]
    herdrState.panes = [{ tab: 'vps/t-1', cwd: '/srv/app/repo' }]

    const snapshotJson = JSON.stringify({
      schema_version: 1,
      server_url: 'https://gosupersonic.sh',
      auth: { signed_in: true, kind: 'oauth', server_url: 'https://gosupersonic.sh' },
      project: { id: 'proj-1', source: 'file' },
      board: {
        id: 'board-1',
        name: 'Engineering',
        key: 'ENG',
        roles: ['developer', 'reviewer'],
        stage_order: ['Ready', 'In progress', 'In review'],
        statuses: {
          Ready: { kind: 'claimable', role: null },
          'In progress': { kind: 'working', role: null },
          'In review': { kind: 'claimable', role: 'reviewer' },
        },
      },
      tasks: [
        {
          id: 't-ready',
          key: 'ENG-20',
          title: 'Implement feature',
          status: 'Ready',
          stage_kind: 'claimable',
          role: 'developer',
          assignee_kind: 'role',
          assignee_handle: null,
          leased: false,
          human_gated: false,
          claimable: true,
          url: 'https://gosupersonic.sh/projects/proj-1/tasks/t-ready',
          human_gate_url: null,
        },
        {
          id: 't-gate',
          key: 'ENG-21',
          title: 'Sign off release',
          status: 'Ready',
          stage_kind: 'claimable',
          role: null,
          assignee_kind: 'human',
          assignee_handle: 'victor',
          leased: false,
          human_gated: true,
          claimable: false,
          url: 'https://gosupersonic.sh/projects/proj-1/tasks/t-gate',
          human_gate_url: 'https://gosupersonic.sh/projects/proj-1/tasks/t-gate',
        },
      ],
    })

    herdrState.execImpl = async (_command, args = []) => {
      if (args[0] === 'status') {
        return {
          code: 0,
          stdout: 'Auth: signed in (oauth, https://gosupersonic.sh, sup_abc...1234)\n',
          stderr: '',
        }
      }
      if (args[0] === 'tui' && args.includes('--json')) {
        return { code: 0, stdout: snapshotJson, stderr: '' }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
    herdrState.hcImpl = async () => ({ code: 0, stdout: '{"address":"vps/t8"}\n', stderr: '' })

    const harness = createMockContext()
    const mod = new SupersonicMod()
    mod.init({}, harness.cx)

    // Drain initial refresh spawn (skipping the never-resolving nextCommand loop at index 0)
    await harness.pendingTasks[1]

    expect(herdrState.execCalls).toHaveLength(2)
    expect(herdrState.execCalls[0]).toEqual({
      command: 'supersonic',
      args: ['status'],
      options: { cwd: '/srv/app/repo', on: 'vps', timeout: 10_000 },
    })
    expect(herdrState.execCalls[1]).toEqual({
      command: 'supersonic',
      args: ['tui', '--once', '--json'],
      options: { cwd: '/srv/app/repo', on: 'vps', timeout: 10_000 },
    })
    expect(mod.boardSnapshot?.board.name).toBe('Engineering')
    expect(mod.boardSnapshot?.tasks).toHaveLength(2)

    // Visibility pause: timer tick while hidden must NOT poll
    herdrState.window = { visible: false }
    harness.timers[0]!(harness.cx)
    expect(mod.pollingPaused).toBe(true)
    expect(herdrState.execCalls).toHaveLength(2)

    // Resuming visibility triggers refresh on render
    herdrState.window = { visible: true }
    mod.render(harness.cx)
    await harness.pendingTasks[harness.pendingTasks.length - 1]
    expect(mod.pollingPaused).toBe(false)
    expect(herdrState.execCalls).toHaveLength(4)

    // Human-gated task opens in local browser and never spawns hc
    const gateTask = mod.boardSnapshot!.tasks[1]!
    const beforeGateOpen = harness.pendingTasks.length
    mod.launchBoardTask(gateTask, harness.cx)
    await harness.pendingTasks[beforeGateOpen]
    expect(herdrState.hcCalls).toHaveLength(0)
    expect(herdrState.readTextFileCalls).toContainEqual({
      path: '/Users/laptop/.config/supersonic/config.json',
      options: { on: null },
    })
    expect(harness.openedUrls).toEqual(['https://gosupersonic.sh/projects/proj-1/tasks/t-gate'])

    // Claimable Ready task launches via hc on remote machine 'vps'
    const readyTask = mod.boardSnapshot!.tasks[0]!
    const prevTasksCount = harness.pendingTasks.length
    mod.launchBoardTask(readyTask, harness.cx)
    await harness.pendingTasks[prevTasksCount]
    expect(herdrState.hcCalls).toHaveLength(1)
    expect(herdrState.hcCalls[0]).toContain('--on')
    expect(herdrState.hcCalls[0]).toContain('vps')
    expect(herdrState.hcCalls[0]).toContain('herdr.space=s-remote')
    expect(herdrState.notifyCalls.some((n) => String(n['body']).includes('ENG-20'))).toBe(true)

    // Fallback to pre-targeted Cockpit tab when hc returns non-zero
    herdrState.hcImpl = async () => ({
      code: 1,
      stdout: '',
      stderr: 'template supersonic-dev not found',
    })
    const beforeFallback = harness.pendingTasks.length
    mod.launchBoardTask(readyTask, harness.cx)
    await harness.pendingTasks[beforeFallback]
    expect(herdrState.runCalls).toContainEqual({
      name: 'tab.new',
      args: {
        name: 'ENG-20',
        space: 'vps/s-remote',
        folder: '/srv/app/repo',
        argv: ['supersonic', 'tui', '--project', 'proj-1', '--board', 'board-1'],
      },
    })
  })

  it('validates safe HTTP(S) URLs, printed URL output, local web_opener configs, and platform browser commands', async () => {
    const {
      isSafeHttpUrl,
      parsePrintedWebUrl,
      parseCommandTemplate,
      localSupersonicConfigPath,
      resolveLocalWebOpenerSpec,
      systemBrowserCommandForPlatform,
    } = await loadHerdrModModule()

    expect(isSafeHttpUrl('https://gosupersonic.sh/projects/p1/boards/b1')).toBe(true)
    expect(isSafeHttpUrl('https://user:pass@gosupersonic.sh/projects')).toBe(false)
    expect(isSafeHttpUrl('https://gosupersonic.sh/projects?token=secret')).toBe(false)
    expect(isSafeHttpUrl('https://gosupersonic.sh/projects?api_key=abc')).toBe(false)
    expect(isSafeHttpUrl('https://gosupersonic.sh/projects#access_token=abc')).toBe(false)
    expect(isSafeHttpUrl('https://gosupersonic.sh/projects\nwhoami')).toBe(false)
    expect(isSafeHttpUrl('https://gosupersonic.sh/projects with space')).toBe(false)

    expect(parsePrintedWebUrl('https://gosupersonic.sh/projects/p1/boards/b1\n')).toBe(
      'https://gosupersonic.sh/projects/p1/boards/b1',
    )
    expect(parsePrintedWebUrl('https://gosupersonic.sh/projects?token=leak\n')).toBeNull()
    expect(parsePrintedWebUrl('javascript:alert(1)\n')).toBeNull()
    expect(parsePrintedWebUrl('   \n')).toBeNull()

    expect(parseCommandTemplate('open -a "Arc Browser" {url}')).toEqual([
      'open',
      '-a',
      'Arc Browser',
      '{url}',
    ])
    expect(parseCommandTemplate("my-opener --url '{url}'")).toEqual(['my-opener', '--url', '{url}'])
    expect(parseCommandTemplate('unterminated "quote')).toBeNull()

    expect(localSupersonicConfigPath('/Users/alice/')).toBe(
      '/Users/alice/.config/supersonic/config.json',
    )
    expect(localSupersonicConfigPath('C:\\Users\\alice\\')).toBe(
      'C:\\Users\\alice\\.config\\supersonic\\config.json',
    )
    expect(localSupersonicConfigPath('')).toBeNull()

    expect(
      resolveLocalWebOpenerSpec(
        JSON.stringify({ web_opener: 'open -a "Arc Browser" {url}' }),
        'https://gosupersonic.sh/projects/p1',
      ),
    ).toEqual({
      command: 'open',
      args: ['-a', 'Arc Browser', 'https://gosupersonic.sh/projects/p1'],
    })

    expect(
      resolveLocalWebOpenerSpec(
        JSON.stringify({ web_opener: { command: 'my-browser-mod', args: ['--open'] } }),
        'https://gosupersonic.sh/projects/p1',
      ),
    ).toEqual({
      command: 'my-browser-mod',
      args: ['--open', 'https://gosupersonic.sh/projects/p1'],
    })

    expect(
      resolveLocalWebOpenerSpec(
        JSON.stringify({ web_opener: '{url} --flag' }),
        'https://gosupersonic.sh/projects/p1',
      ),
    ).toBeNull()
    expect(
      resolveLocalWebOpenerSpec(
        JSON.stringify({ web_opener: 'open' }),
        'https://gosupersonic.sh/projects?token=bad',
      ),
    ).toBeNull()

    expect(systemBrowserCommandForPlatform('https://gosupersonic.sh/projects', 'macos')).toEqual({
      command: 'open',
      args: ['https://gosupersonic.sh/projects'],
    })
    expect(systemBrowserCommandForPlatform('https://gosupersonic.sh/projects', 'linux')).toEqual({
      command: 'xdg-open',
      args: ['https://gosupersonic.sh/projects'],
    })
    expect(systemBrowserCommandForPlatform('https://gosupersonic.sh/projects', 'windows')).toEqual({
      command: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', 'https://gosupersonic.sh/projects'],
    })
  })

  it('resolves Open Web App on remote space.machine and opens locally via web_opener or GPUI/OS browser', async () => {
    const { default: SupersonicMod, FALLBACK_WEB_URL } = await loadHerdrModModule()

    herdrState.checking = false
    herdrState.window = { visible: true, platform: 'macos' }
    herdrState.home = '/Users/laptop'
    herdrState.spaces = [
      {
        id: 'kellys-mac-mini/s-1',
        active: true,
        folder: '/Users/dev/supersonic',
        machine: 'kellys-mac-mini',
        branch: 'main',
        tabs: [{ id: 'kellys-mac-mini/t-1' }],
      },
    ]
    herdrState.panes = [{ tab: 'kellys-mac-mini/t-1', cwd: '/Users/dev/supersonic' }]

    // 1. Remote URL resolution + local web_opener configured in ~/.config/supersonic/config.json
    herdrState.readTextFileImpl = async () =>
      JSON.stringify({
        web_opener: { command: 'herdr-browser-cli', args: ['--open', '{url}'] },
      })
    herdrState.execImpl = async (command, args = []) => {
      if (command === 'supersonic' && args[0] === 'open') {
        return {
          code: 0,
          stdout: 'https://gosupersonic.sh/projects/proj-remote/boards/board-remote\n',
          stderr: '',
        }
      }
      if (command === 'herdr-browser-cli') {
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    }

    const harness = createMockContext()
    const mod = new SupersonicMod()
    mod.openWebApp(harness.cx)
    expect(mod.openingWeb).toBe(true)
    await harness.pendingTasks[0]
    expect(mod.openingWeb).toBe(false)

    expect(herdrState.execCalls[0]).toEqual({
      command: 'supersonic',
      args: ['open', '--print-url'],
      options: { cwd: '/Users/dev/supersonic', on: 'kellys-mac-mini', timeout: 10_000 },
    })
    expect(herdrState.readTextFileCalls[0]).toEqual({
      path: '/Users/laptop/.config/supersonic/config.json',
      options: { on: null },
    })
    expect(herdrState.execCalls[1]).toEqual({
      command: 'herdr-browser-cli',
      args: ['--open', 'https://gosupersonic.sh/projects/proj-remote/boards/board-remote'],
      options: { on: null, timeout: 10_000 },
    })
    expect(harness.openedUrls).toEqual([])

    // 2. Inline task / human-gate browser open routes through the same local web_opener (on: null)
    const beforeTaskOpen = harness.pendingTasks.length
    mod.openTaskInBrowser(
      {
        id: 't-gate-2',
        key: 'ENG-206',
        title: 'Approve PR',
        status: 'Human review',
        stage_kind: 'human',
        role: null,
        assignee_kind: 'human',
        assignee_handle: 'victor',
        leased: false,
        human_gated: true,
        claimable: false,
        url: 'https://gosupersonic.sh/projects/proj-remote/tasks/t-gate-2',
        human_gate_url: 'https://gosupersonic.sh/projects/proj-remote/tasks/t-gate-2',
      },
      harness.cx,
    )
    await harness.pendingTasks[beforeTaskOpen]
    expect(herdrState.execCalls[2]).toEqual({
      command: 'herdr-browser-cli',
      args: ['--open', 'https://gosupersonic.sh/projects/proj-remote/tasks/t-gate-2'],
      options: { on: null, timeout: 10_000 },
    })

    // 3. Resolution failure falls back gracefully to FALLBACK_WEB_URL with warning toast
    herdrState.readTextFileImpl = async () => null
    herdrState.execImpl = async (command, args = []) => {
      if (command === 'supersonic' && args[0] === 'open') {
        return { code: 1, stdout: '', stderr: 'supersonic: command not found' }
      }
      return { code: 0, stdout: '', stderr: '' }
    }
    const beforeFallback = harness.pendingTasks.length
    mod.openWebApp(harness.cx)
    await harness.pendingTasks[beforeFallback]
    expect(harness.openedUrls).toEqual([FALLBACK_WEB_URL])
    expect(
      herdrState.notifyCalls.some(
        (n) =>
          n['level'] === 'warning' &&
          String(n['body']).includes(FALLBACK_WEB_URL) &&
          String(n['body']).includes('command not found'),
      ),
    ).toBe(true)

    // 4. When local web_opener exits non-zero, falls back to GPUI cx.open_url with a warning toast
    herdrState.readTextFileImpl = async () =>
      JSON.stringify({ web_opener: 'broken-opener --url {url}' })
    herdrState.execCalls = []
    herdrState.notifyCalls = []
    herdrState.execImpl = async (command, args = []) => {
      if (command === 'supersonic' && args[0] === 'open') {
        return { code: 0, stdout: 'https://gosupersonic.sh/projects/p-fallback\n', stderr: '' }
      }
      if (command === 'broken-opener') {
        return { code: 127, stdout: '', stderr: 'broken-opener: not found' }
      }
      return { code: 0, stdout: '', stderr: '' }
    }
    const openerFailHarness = createMockContext()
    mod.openWebApp(openerFailHarness.cx)
    await openerFailHarness.pendingTasks[0]
    expect(openerFailHarness.openedUrls).toEqual(['https://gosupersonic.sh/projects/p-fallback'])
    expect(
      herdrState.notifyCalls.some(
        (n) =>
          n['level'] === 'warning' &&
          String(n['body']).includes('broken-opener: not found') &&
          String(n['body']).includes('system browser'),
      ),
    ).toBe(true)

    // 5. When cx.open_url throws, falls back to shell-free local OS opener (on: null)
    herdrState.readTextFileImpl = async () => null
    const osFallbackHarness = createMockContext({ openUrlThrows: true })
    herdrState.execCalls = []
    herdrState.execImpl = async (command, args = []) => {
      if (command === 'supersonic' && args[0] === 'open') {
        return { code: 0, stdout: 'https://gosupersonic.sh/projects/p-os\n', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    }
    mod.openWebApp(osFallbackHarness.cx)
    await osFallbackHarness.pendingTasks[0]
    expect(herdrState.execCalls[1]).toEqual({
      command: 'open',
      args: ['https://gosupersonic.sh/projects/p-os'],
      options: { on: null, timeout: 10_000 },
    })

    // 6. Palette command `supersonic.open_web` delivers `open_web` to nextCommand()
    herdrState.nextCommands = ['open_web']
    herdrState.execCalls = []
    const cmdHarness = createMockContext()
    const cmdMod = new SupersonicMod()
    cmdMod.init({}, cmdHarness.cx)
    // Wait for initial refresh + nextCommand('open_web') + spawned openWebApp
    await new Promise((resolveWait) => setTimeout(resolveWait, 20))
    expect(
      herdrState.execCalls.some(
        (call) =>
          call.command === 'supersonic' &&
          call.args[0] === 'open' &&
          call.args[1] === '--print-url',
      ),
    ).toBe(true)
    expect(cmdHarness.openedUrls).toContain('https://gosupersonic.sh/projects/p-os')
  })
})
