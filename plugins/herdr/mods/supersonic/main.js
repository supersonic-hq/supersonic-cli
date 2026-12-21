// @ts-check
import { View, div } from 'gpui-kit'
import { h_flex, v_flex } from 'gpui-base'
import {
  agents,
  checking,
  exec,
  focused,
  nextCommand,
  notify,
  panes,
  run,
  spaces,
  terminals,
  theme,
  window,
} from 'herdr'

/** @type {Record<string, number>} */
const STATUS_RANK = { blocked: 4, error: 4, done: 3, working: 2, idle: 1 }

/**
 * Format `supersonic status` stdout into a concise single-line summary for the CLI Status card.
 * Extracts `Auth:` and `Project:` plus a compact configured MCP client count so section headers
 * such as `MCP Clients:` never dangle at the end of the summary.
 * @param {string} stdout
 * @returns {string}
 */
export function formatCliStatus(stdout) {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  if (lines.length === 0) return 'Supersonic connected'

  let authLine = ''
  let projectLine = ''
  let inMcpSection = false
  let configuredClients = 0
  let totalClients = 0

  for (const line of lines) {
    if (!authLine && line.startsWith('Auth:')) {
      authLine = line
      inMcpSection = false
      continue
    }
    if (!projectLine && line.startsWith('Project:')) {
      projectLine = line
      inMcpSection = false
      continue
    }
    if (/^MCP Clients:?$/i.test(line)) {
      inMcpSection = true
      continue
    }
    if (inMcpSection) {
      if (line.startsWith('- ')) {
        totalClients += 1
        if (/:\s*configured\b/i.test(line)) {
          configuredClients += 1
        }
        continue
      }
      inMcpSection = false
    }
  }

  /** @type {string[]} */
  const parts = []
  if (authLine) parts.push(authLine)
  if (projectLine) parts.push(projectLine)
  if (totalClients > 0) {
    parts.push(`MCP: ${configuredClients}/${totalClients} configured`)
  }

  if (parts.length > 0) {
    return parts.join(' · ')
  }

  const fallback = lines.filter((line) => !line.endsWith(':')).slice(0, 2)
  return fallback.join(' · ') || 'Supersonic connected'
}

/**
 * Resolve the active folder for a space (first terminal's live cwd, else space.folder).
 * @param {import("herdr").SpaceInfo | undefined} space
 * @param {import("herdr").PaneInfo[]} allPanes
 * @returns {string | undefined}
 */
function activeSpaceFolder(space, allPanes) {
  if (!space) return undefined
  const tabIds = new Set(space.tabs.map((tab) => tab.id))
  const liveCwd = allPanes.find((pane) => tabIds.has(pane.tab) && pane.cwd)?.cwd
  return liveCwd || space.folder || undefined
}

/**
 * Coerce a theme color value to a `#...` hex literal accepted by GPUI style methods.
 * @param {string | undefined} value
 * @param {`#${string}`} [fallback]
 * @returns {`#${string}`}
 */
function hexColor(value, fallback = '#888888') {
  return value && value.startsWith('#') ? /** @type {`#${string}`} */ (value) : fallback
}

/**
 * Pick the theme color matching an agent/terminal status word.
 * @param {Record<string, string>} t
 * @param {string | null | undefined} status
 * @returns {`#${string}`}
 */
function statusColor(t, status) {
  if (status === 'blocked' || status === 'error') return hexColor(t.blocked, '#ef4444')
  if (status === 'working') return hexColor(t.working, '#3b82f6')
  if (status === 'done') return hexColor(t.done, '#22c55e')
  return hexColor(t.idle ?? t.dim, '#888888')
}

/**
 * Extract normalized Supersonic worker entries from live `hc` terminals and `agents()`.
 * @returns {Array<{
 *   address: string,
 *   label: string,
 *   status: string,
 *   detail: string,
 *   isAgent: boolean,
 *   focused: boolean,
 * }>}
 */
function collectWorkers() {
  const agentList = agents()
  const agentByAddress = new Map(agentList.map((agent) => [agent.address, agent]))
  const currentFocus = focused()?.terminal ?? null
  /** @type {Array<{ address: string, label: string, status: string, detail: string, isAgent: boolean, focused: boolean }>} */
  const rows = []
  const seen = new Set()

  for (const terminal of terminals()) {
    if (terminal.state !== 'live') continue
    const address = typeof terminal.address === 'string' ? terminal.address : ''
    if (!address) continue
    /** @type {Record<string, string>} */
    const labels = terminal.labels && typeof terminal.labels === 'object' ? terminal.labels : {}
    const taskKey = labels['supersonic.task_key'] || labels['supersonic.task'] || ''
    const runId = labels['supersonic.run_id'] || ''
    const managed = labels['supersonic.managed'] === 'true' || Boolean(taskKey || runId)
    if (!managed) continue

    const linkedAgent = agentByAddress.get(address)
    const rawStatus =
      linkedAgent?.status ?? (typeof terminal.status === 'string' ? terminal.status : 'idle')
    const role = labels['supersonic.role'] || ''
    const detailParts = [address, role, runId ? `run:${runId.slice(0, 8)}` : ''].filter(Boolean)

    seen.add(address)
    rows.push({
      address,
      label: taskKey || String(terminal.name || linkedAgent?.tab_name || address),
      status: rawStatus || 'idle',
      detail: detailParts.join(' · '),
      isAgent: Boolean(linkedAgent),
      focused: currentFocus === address,
    })
  }

  for (const agent of agentList) {
    if (seen.has(agent.address)) continue
    rows.push({
      address: agent.address,
      label: agent.pane_name || agent.tab_name || agent.program.name || agent.address,
      status: agent.status,
      detail: `${agent.address} · ${agent.space_name}`,
      isAgent: true,
      focused: agent.focused || currentFocus === agent.address,
    })
  }

  rows.sort((a, b) => (STATUS_RANK[b.status] ?? 0) - (STATUS_RANK[a.status] ?? 0))
  return rows
}

export default class SupersonicMod extends View {
  /** @type {import("gpui-kit").FocusHandle | undefined} */
  handle = undefined
  cliStatus = 'Waiting for status check'
  cliError = ''
  lastCheckedAt = ''
  pollingPaused = false

  /**
   * @param {unknown} _props
   * @param {import("gpui-kit").Context} cx
   */
  init(_props, cx) {
    this.handle = cx.focus_handle()
    this.cliStatus = 'Waiting for status check'
    this.cliError = ''
    this.lastCheckedAt = ''
    this.pollingPaused = false

    if (checking()) return

    cx.spawn(async (spawnCx) => {
      for (;;) {
        const command = await nextCommand()
        if (command === 'focus') {
          this.handle?.focus()
        } else if (command === 'refresh') {
          this.refreshStatus(spawnCx)
        } else if (command === 'jump_blocked') {
          this.focusBlockedAgent()
        }
        spawnCx.notify()
      }
    })

    cx.timer.every(15_000, (timerCx) => {
      const win = window()
      if (win && !win.visible) {
        this.pollingPaused = true
        return
      }
      this.pollingPaused = false
      this.refreshStatus(timerCx)
    })

    this.refreshStatus(cx)
  }

  /**
   * Poll `supersonic status` in the active space's folder and machine.
   * @param {import("gpui-kit").Context} cx
   */
  refreshStatus(cx) {
    if (checking()) return
    const activeSpace = spaces().find((space) => space.active)
    const cwd = activeSpaceFolder(activeSpace, panes())
    const on = activeSpace?.machine ?? null

    cx.spawn(async (spawnCx) => {
      try {
        const result = await exec('supersonic', ['status'], {
          ...(cwd ? { cwd } : {}),
          on,
          timeout: 10_000,
        })
        if (result.code === 0) {
          this.cliStatus = formatCliStatus(result.stdout)
          this.cliError = ''
        } else {
          this.cliError = (result.stderr || result.stdout || 'supersonic status failed').trim()
        }
      } catch (err) {
        this.cliError = err instanceof Error ? err.message : 'Unable to run supersonic status'
      }
      this.lastCheckedAt = new Date().toLocaleTimeString()
      spawnCx.notify()
    })
  }

  focusBlockedAgent() {
    const blocked = collectWorkers().find(
      (worker) => worker.status === 'blocked' || worker.status === 'error',
    )
    if (!blocked) {
      notify({
        title: 'Supersonic',
        body: 'No blocked agents right now.',
        level: 'info',
      })
      return
    }
    if (blocked.isAgent) {
      run('agent.focus', { terminal: blocked.address })
    } else {
      run('pane.focus', { terminal: blocked.address })
    }
  }

  /**
   * @param {'right' | 'down' | 'tab'} place
   * @param {string[]} argv
   * @param {string} name
   */
  openSupersonicTerminal(place, argv, name) {
    const activeSpace = spaces().find((space) => space.active)
    const folder = activeSpaceFolder(activeSpace, panes())
    if (place === 'tab') {
      run('tab.new', {
        name,
        argv,
        ...(folder ? { folder } : {}),
      })
      return
    }
    run('terminal.open', {
      place,
      name,
      argv,
      ...(folder ? { folder } : {}),
    })
  }

  /**
   * @param {import("gpui-kit").Context} cx
   */
  render(cx) {
    const win = window()
    if (!checking() && this.pollingPaused && (!win || win.visible)) {
      this.pollingPaused = false
      this.refreshStatus(cx)
    }

    const t = theme()
    const activeSpace = spaces().find((space) => space.active)
    const workers = collectWorkers()
    const blockedCount = workers.filter(
      (worker) => worker.status === 'blocked' || worker.status === 'error',
    ).length
    const machineLabel = activeSpace?.machine ?? 'This computer'

    const c = {
      surface: hexColor(t.surface, '#18181b'),
      foreground: hexColor(t.foreground, '#f4f4f5'),
      muted: hexColor(t.muted, '#a1a1aa'),
      dim: hexColor(t.dim, '#71717a'),
      raised: hexColor(t.raised, '#27272a'),
      hover: hexColor(t.hover, '#3f3f46'),
      border: hexColor(t.border, '#3f3f46'),
      chrome: hexColor(t.chrome, '#202024'),
      selected: hexColor(t.selected, '#27272a'),
      accent: hexColor(t.accent, '#3b82f6'),
      solid: hexColor(t.solid, '#f4f4f5'),
      solid_foreground: hexColor(t.solid_foreground, '#18181b'),
      blocked: hexColor(t.blocked, '#ef4444'),
    }

    const root = v_flex()
      .id('supersonic-root')
      .when(Boolean(this.handle), (el) => (this.handle ? el.track_focus(this.handle) : el))
      .size_full()
    return root
      .bg(c.surface)
      .p(12)
      .gap(10)
      .text_size(12.5)
      .text_color(c.foreground)
      .on_key_down((event, keyCx) => {
        if (event.key === 'r') {
          this.refreshStatus(keyCx)
        } else if (event.key === 'b') {
          this.focusBlockedAgent()
        }
      })
      .child(
        h_flex()
          .justify_between()
          .items_center()
          .child(
            v_flex()
              .gap(2)
              .child(div().font_semibold().text_size(13.5).child('Supersonic'))
              .child(
                div()
                  .text_size(11)
                  .text_color(c.muted)
                  .child(
                    activeSpace?.branch ? `${machineLabel} · ${activeSpace.branch}` : machineLabel,
                  ),
              ),
          )
          .child(
            div()
              .id('supersonic-refresh')
              .px(8)
              .py(4)
              .rounded(5)
              .bg(c.raised)
              .border(1)
              .border_color(c.border)
              .text_size(11)
              .text_color(c.muted)
              .hover((style) => style.bg(c.hover).text_color(c.foreground))
              .on_click((_event, clickCx) => this.refreshStatus(clickCx))
              .child('Refresh'),
          ),
      )
      .child(
        h_flex()
          .gap(6)
          .child(
            div()
              .id('supersonic-open-cockpit')
              .flex_1()
              .px(8)
              .py(6)
              .rounded(6)
              .bg(c.solid)
              .text_color(c.solid_foreground)
              .font_semibold()
              .text_size(11.5)
              .on_click(() =>
                this.openSupersonicTerminal('right', ['supersonic', 'tui'], 'Supersonic'),
              )
              .child('Cockpit'),
          )
          .child(
            div()
              .id('supersonic-open-runner')
              .flex_1()
              .px(8)
              .py(6)
              .rounded(6)
              .bg(c.raised)
              .border(1)
              .border_color(c.border)
              .text_size(11.5)
              .hover((style) => style.bg(c.hover))
              .on_click(() =>
                this.openSupersonicTerminal('down', ['supersonic', 'runner'], 'Supersonic Runner'),
              )
              .child('Runner'),
          )
          .child(
            div()
              .id('supersonic-focus-blocked')
              .px(8)
              .py(6)
              .rounded(6)
              .bg(blockedCount > 0 ? c.blocked : c.raised)
              .border(1)
              .border_color(blockedCount > 0 ? c.blocked : c.border)
              .text_size(11.5)
              .text_color(blockedCount > 0 ? c.solid_foreground : c.muted)
              .on_click(() => this.focusBlockedAgent())
              .child(blockedCount > 0 ? `Blocked (${blockedCount})` : 'Blocked'),
          ),
      )
      .child(
        v_flex()
          .p(8)
          .gap(4)
          .rounded(6)
          .bg(c.chrome)
          .border(1)
          .border_color(this.cliError ? c.blocked : c.border)
          .child(
            h_flex()
              .justify_between()
              .items_center()
              .child(div().text_size(11).font_semibold().text_color(c.muted).child('CLI Status'))
              .when(Boolean(this.lastCheckedAt), (el) =>
                el.child(div().text_size(10.5).text_color(c.dim).child(this.lastCheckedAt)),
              ),
          )
          .child(
            div()
              .text_size(11.5)
              .text_color(this.cliError ? c.blocked : c.foreground)
              .child(this.cliError || this.cliStatus),
          ),
      )
      .child(
        v_flex()
          .flex_1()
          .gap(6)
          .overflow_y_scrollbar()
          .child(
            div()
              .text_size(11)
              .font_semibold()
              .text_color(c.muted)
              .child(`Workers & Agents (${workers.length})`),
          )
          .when(workers.length === 0, (el) =>
            el.child(
              div()
                .p(8)
                .rounded(6)
                .bg(c.chrome)
                .text_size(11.5)
                .text_color(c.dim)
                .child('No active agents yet. Open Cockpit or launch an hc template.'),
            ),
          )
          .children(
            workers.map((worker) =>
              h_flex()
                .id(`worker-${worker.address}`)
                .p(8)
                .gap(8)
                .items_center()
                .justify_between()
                .rounded(6)
                .bg(worker.focused ? c.selected : c.chrome)
                .border(1)
                .border_color(worker.focused ? c.accent : c.border)
                .hover((style) => style.bg(c.hover))
                .on_click(() =>
                  run(worker.isAgent ? 'agent.focus' : 'pane.focus', {
                    terminal: worker.address,
                  }),
                )
                .child(
                  v_flex()
                    .flex_1()
                    .gap(2)
                    .child(div().font_semibold().text_size(12).truncate().child(worker.label))
                    .child(div().text_size(10.5).text_color(c.dim).truncate().child(worker.detail)),
                )
                .child(
                  h_flex()
                    .gap(5)
                    .items_center()
                    .child(div().size(7).rounded(4).bg(statusColor(t, worker.status)))
                    .child(
                      div()
                        .text_size(10.5)
                        .text_color(statusColor(t, worker.status))
                        .child(worker.status),
                    ),
                ),
            ),
          ),
      )
  }
}
