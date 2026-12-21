# Supersonic Plugin for Orca (`plugins/orca`)

Official Supersonic plugin for **Orca**, developed in [`supersonic-hq/supersonic-plugins`](https://github.com/supersonic-hq/supersonic-plugins) (`plugins/orca`) against Orca's v2 plugin manifest schema and trusted-worker Host API (`stablyai/orca` @ `792687b82184aa97f2b55ad7f63d5025ff852097` / `v1.4.316`).

## Install, Authenticate & Load in Orca

Install `@supersonic-hq/cli` globally with npm or Bun, extract the pre-built Orca v2 plugin bundle with `supersonic setup orca`, sign in once, and load it in Orca (see also the [Orca guide on gosupersonic.sh](https://gosupersonic.sh/docs/orca)):

```bash
# With npm
npm install -g @supersonic-hq/cli
# Or with Bun
bun add -g @supersonic-hq/cli

# Extract the pre-built Orca plugin bundle and run `orca plugin validate` + `orca plugin check`
supersonic setup orca
# Or also invoke `orca plugin dev load` automatically when the `orca` CLI is on PATH:
supersonic setup orca --load

# Sign in once (use `supersonic login --device` over SSH / headless shells)
supersonic login
supersonic status
```

`supersonic setup orca` extracts `orca-plugin.json`, `worker/main.mjs`, `dist/worker.mjs`, `dist/sidebar.js`, `sidebar.html`, and `sidebar.css` to `~/.local/share/supersonic/plugins/orca` (supporting `--dry-run`, `--force`, and `--load`).

Load `~/.local/share/supersonic/plugins/orca` in Orca:

- **Via Orca UI:** **Settings → Plugins → Turn on plugins → Development folders…** → select `~/.local/share/supersonic/plugins/orca`, then review and approve its declared capabilities.
- **Via Orca CLI (when `orca` is installed):**
  ```bash
  orca plugin validate ~/.local/share/supersonic/plugins/orca
  orca plugin check ~/.local/share/supersonic/plugins/orca
  orca plugin dev load ~/.local/share/supersonic/plugins/orca
  ```
  On first load, Orca prints the plugin's declared capabilities and the exact `--approve <fingerprint>` command so you can review and approve them explicitly.

## Getting Started (All Three Supersonic Pillars)

1. **Web workspace:** Manage projects, boards, and human-gated approvals at [gosupersonic.sh](https://gosupersonic.sh) and commit a non-secret `.supersonic.json` at your repository root (or configure **Project ID override** and optional **Board ID override** in **Orca Settings → Plugins → Supersonic** for remote/SSH workspaces).
2. **Single-login MCP access:** Run `supersonic login` once (or `supersonic login --device` over SSH) so the Orca trusted worker and your connected MCP clients (**Claude Code**, **Codex**, **Antigravity**, **Pi**, **OpenCode**, and **Standard MCP (OAuth)**) authenticate automatically.
3. **Official agent skills:** Install the [official Supersonic agent skills](https://github.com/supersonic-hq/supersonic-agent-skills) in project scope from your repository root so every Orca worktree inherits them:
   ```bash
   npx skills add supersonic-hq/supersonic-agent-skills
   ```

## Sidebar Views (`Board | Docs | Calendar`)

The sandboxed HTML sidebar panel (`sidebar.html`) provides three top-level segmented tabs that adapt automatically to Orca's light and dark themes (`window.orca.on('theme', ...)`):

- **Board:** Live task queue with stage filters, autonomous queue runner toggle, active Orca workspaces, blocked-agent alerts, and human-gated approval links.
- **Docs (read-only):** Collapsible nested project page tree with quick title filtering and a drill-down Markdown reader (`rev N` badge, **Back**, and **Open in Web**). All rendered Markdown is strictly sanitized (zero raw HTML or unsafe URL schemes) and updates automatically on SEP-3415 `document.updated` events.
- **Calendar (read-only):** Day-grouped chronological agenda combining project events (`list_events`) and board task deadlines (`due_date`), showing upcoming items first with a **Show past** toggle, distinct `Event` vs `DUE` / `OVERDUE` badges, in-sidebar cross-tab jumps to linked docs and tasks, and **Open in Web** links. Updates automatically on SEP-3415 `calendar.event_changed` and `board.updated` events.

## Command Palette Actions

The plugin registers seven command-palette actions in `orca-plugin.json`:

- `supersonic.refreshBoard` (**Supersonic: Refresh Board**) — refreshes the active board snapshot and reconnects if credentials or settings were updated.
- `supersonic.toggleRunner` (**Supersonic: Toggle Queue Runner**) — enables or pauses the opt-in autonomous queue runner (persisted in `orca.storage`).
- `supersonic.jumpBlocked` (**Supersonic: Jump to Blocked Agent**) — opens/focuses the Orca workspace of the first blocked, waiting, or failed Supersonic agent via `workspace.open` (or shows a desktop notification when none need attention).
- `supersonic.openHumanGates` (**Supersonic: Open Human Gates**) — highlights pending human-gated tasks in the Supersonic sidebar and posts a desktop notification listing them so you can click **Review** to open the task deep-link.
- `supersonic.openWeb` (**Supersonic: Open Web App**) — opens the active Supersonic board (falling back to `/projects/<project_id>` → `/projects`) using your `openWebIn` setting (default: Orca's native embedded Chromium browser via `orca open-url --url <url> [--worktree <selector>]`, or a custom `web_opener` in `~/.config/supersonic/config.json`, falling back to a desktop notification when embedded opening is unavailable or `openWebIn` is set to `external`).
- `supersonic.openDocs` (**Supersonic: Open Docs**) — switches the Supersonic sidebar to the **Docs** tab and refreshes the project page tree.
- `supersonic.openCalendar` (**Supersonic: Open Calendar**) — switches the Supersonic sidebar to the **Calendar** tab and refreshes project calendar events.

## Open Web & Embedded Browser Setting (`openWebIn`)

The sidebar header includes an **Open Web** button, and both **Open Web** and task / human-gate **Review** / **Open web** buttons share the `openWebIn` setting under **Orca Settings → Plugins → Supersonic**:

- **`embedded` (default — "Orca embedded browser"):** asks the trusted worker to open the validated URL in a custom `web_opener` (when configured in `~/.config/supersonic/config.json`) or Orca's native embedded Chromium browser (`orca open-url --url <url> [--worktree <selector>]`). If `orca open-url` is unavailable or fails, panel clicks automatically fall back to `window.orca.shell.openExternal(url)` while preserving user activation.
- **`external` ("System browser"):** opens panel links directly in your default system browser via `window.orca.shell.openExternal(url)`.

Authentication stays strictly inside Orca's embedded browser or your system browser session: zero credentials are ever embedded in URLs, and the sidebar never embeds `gosupersonic.sh` inside an `<iframe>` (`X-Frame-Options: SAMEORIGIN`, `SameSite=Strict`).

## Architecture

- **Manifest (`orca-plugin.json`, `manifestVersion: 2`):** Uses `execution: "trusted-worker"`, `pluginApi: 1`, `engines: { "orca": ">=1.4.259" }`, `main: "worker/main.mjs"`, a sandboxed HTML sidebar panel (`contributes.panels`, `entry: "sidebar.html"`, `ui: "html"`), command palette commands (`contributes.commands`), declared plugin settings (`contributes.settings`), real event subscriptions (`workspace.created`, `workspace.removed`, `workspace.changed`, `agent.status.changed`), and explicit capability declarations (`workspace:read`, `workspace:write`, `workspace:create`, `agent:read`, `agent:launch`, `notifications:show`, `storage:own`, `settings:own`). Omits the deprecated `publisher` field and uses id `"supersonic"`.
- **Trusted worker (`worker/main.mjs` -> `dist/worker.mjs`):** Exports `export default async function activate(orca)` and `export async function deactivate()` typed against Orca's official `orca/worker` and `orca/host` `.d.ts` definitions. Handles panel requests with `orca.panels.handle(...)`, pushes live updates with `orca.panels.post(...)`, reads settings with `orca.settings`, persists queue-runner state with `orca.storage`, and runs all Supersonic `/mcp` and SEP-3415 (`events/stream` + `events/poll`) traffic outside the panel frame.
- **Native Orca workspaces & agents:** Lists and opens workspaces via `workspace.list`, `workspace.readContext`, `project.list`, and `workspace.open`; creates per-task Git worktree workspaces (local or SSH) via `workspace.create`; launches coding agents via `agent.launch`; and reacts to `workspace.created`, `workspace.removed`, `workspace.changed`, and `agent.status.changed` (pausing affected roles and preserving workspaces when an agent becomes `blocked`, `waiting`, or fails).
- **Human-gate security boundary:** Human-gated tasks open in Orca's native embedded Chromium browser (`orca open-url`) or your system browser (`window.orca.shell.openExternal(url)` with user activation) without embedding `gosupersonic.sh` in an `<iframe>` or storing static human-approval credentials in agent environments.

## SSH & Remote Workspaces

Orca runs trusted-worker code on the desktop machine even when a workspace lives on an SSH (`ssh:…`) or runtime (`runtime:…`) host:

- **Project configuration on remote hosts:** Because the desktop worker cannot read remote `.supersonic.json` files via local `fs`, set **Project ID override** (and optional **Board ID override**) under **Orca Settings → Plugins → Supersonic**.
- **Remote agent authentication:** Sign in on the remote SSH host with `supersonic login --device` (or a revocable API key).
- **Native remote worktrees and launches:** `workspace.create` and `agent.launch` run through Orca's host API using the remote project's `projectId` and `hostId`.
- **Local browser approvals:** Clicking **Open Web**, **Review**, or **Open web** opens Supersonic in Orca's embedded browser (`orca open-url`) or falls back cleanly to `window.orca.shell.openExternal(url)` on your desktop while remote agents execute on the SSH host.

## Build from Source (Development)

When developing `plugins/orca` locally from a checkout of [`supersonic-hq/supersonic-plugins`](https://github.com/supersonic-hq/supersonic-plugins):

```bash
git clone https://github.com/supersonic-hq/supersonic-plugins.git
cd supersonic-plugins
bun install --frozen-lockfile
bun run --cwd plugins/orca build
orca plugin validate plugins/orca
orca plugin check plugins/orca
orca plugin dev load plugins/orca
```
