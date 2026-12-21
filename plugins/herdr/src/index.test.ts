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
  window: null as { visible: boolean } | null,
  spaces: [] as MockSpace[],
  panes: [] as MockPane[],
  execCalls: [] as Array<{ command: string; args: string[]; options: unknown }>,
  hcCalls: [] as string[][],
  runCalls: [] as Array<{ name: string; args: unknown }>,
  notifyCalls: [] as Array<Record<string, unknown>>,
  execImpl: async (_command: string, _args?: string[], _options?: unknown) => ({
    code: 0,
    stdout: '',
    stderr: '',
  }),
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
  nextCommand: () => new Promise<string>(() => {}),
  notify: (payload: Record<string, unknown>) => {
    herdrState.notifyCalls.push(payload)
    return 'toast-1'
  },
  panes: () => herdrState.panes,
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
    pollingPaused: boolean
    init(props: unknown, cx: MockContext): void
    refreshStatus(cx: MockContext): void
    openTaskInBrowser(task: BoardTaskFixture, cx: MockContext): void
    launchBoardTask(task: BoardTaskFixture, cx: MockContext): void
    render(cx: MockContext): unknown
  }
  formatCliStatus: (stdout: string) => string
  stripMachinePrefix: (id: string) => string
  isSafeHttpUrl: (value: string | null | undefined) => boolean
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

function createMockContext(): {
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
  herdrState.spaces = []
  herdrState.panes = []
  herdrState.execCalls = []
  herdrState.hcCalls = []
  herdrState.runCalls = []
  herdrState.notifyCalls = []
  herdrState.execImpl = async () => ({ code: 0, stdout: '', stderr: '' })
  herdrState.hcImpl = async () => ({ code: 0, stdout: '', stderr: '' })
})

describe('@supersonic/plugin-herdr entrypoint', () => {
  it('loads and validates the bundled herdr-app mod.json and hc templates', () => {
    const manifest = loadBundledHerdrModManifest()
    expect(manifest.place).toBe('right')
    expect(manifest.title).toBe('Supersonic')
    expect(manifest.focusable).toBe(true)
    expect(manifest.palette?.length).toBeGreaterThanOrEqual(6)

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

    const mainJsPath = resolve(HERDR_MOD_DIR, 'main.js')
    expect(existsSync(mainJsPath)).toBe(true)
    const mainSource = readFileSync(mainJsPath, 'utf8')
    expect(mainSource).toContain("from 'gpui-kit'")
    expect(mainSource).toContain("from 'herdr'")
    expect(mainSource).not.toContain('herdr-plugin.toml')
    expect(mainSource).not.toContain('HERDR_SOCKET_PATH')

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
    mod.launchBoardTask(gateTask, harness.cx)
    expect(herdrState.hcCalls).toHaveLength(0)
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
})
