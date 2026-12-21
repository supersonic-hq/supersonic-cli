# Supersonic for Herdr (`herdr-app` mod + `hc` templates & driver)

Official Supersonic integration for [Herdr](https://herdr.dev/) (`herdr-app` desktop UI + `hc` / `herdr-core` persistent terminal daemon), developed in `supersonic-hq/supersonic-plugins` (`plugins/herdr`).

## Supersonic's Three Pillars

1. **Web workspace (`https://gosupersonic.sh`)** — Manage projects, boards, and human-gated task approvals in the browser.
2. **Backend & MCP interface (`/mcp`)** — Authenticate once with `supersonic login` so the unified `supersonic tui` app (with built-in queue runner and Workers tab) and the auto-wired `supersonic mcp` stdio bridge connect securely.
3. **Official agent skills ([`supersonic-hq/supersonic-agent-skills`](https://github.com/supersonic-hq/supersonic-agent-skills))** — Install Supersonic's skills in your repository so launched workers follow lease, checkpoint, and handoff discipline.

## Prerequisites & Install

### 1. Build and install the `supersonic` CLI binary

Clone `supersonic-hq/supersonic-plugins` and compile the standalone `supersonic` CLI with Bun (`>= 1.4.5`):

```bash
git clone https://github.com/supersonic-hq/supersonic-plugins.git
cd supersonic-plugins
bun install --frozen-lockfile
bun run build:cli
install -m 755 dist/supersonic ~/.local/bin/supersonic
supersonic --version
```

### 2. Install the `herdr-app` mod, `hc` templates, and toggle shortcut

Run `supersonic setup herdr` to copy the GPUI mod into `~/.config/herdr-app/mods/supersonic`, copy the `hc` templates into `~/.config/herdr-core/templates/`, merge the default toggle shortcut (`Cmd+Shift+S` on macOS / `Ctrl+Shift+S` on Linux -> `"mod.open:supersonic"`) into an existing `~/.config/herdr-app/keys.json` without overwriting user bindings, and run `herdr-app check` + `hc templates`:

```bash
supersonic setup herdr
# Preview without modifying files:
supersonic setup herdr --dry-run
```

Or copy directly from a source checkout and validate manually:

```bash
mkdir -p ~/.config/herdr-app/mods ~/.config/herdr-core/templates
cp -R plugins/herdr/mods/supersonic ~/.config/herdr-app/mods/supersonic
cp plugins/herdr/templates/supersonic-dev.md ~/.config/herdr-core/templates/
cp plugins/herdr/templates/supersonic-reviewer.md ~/.config/herdr-core/templates/

herdr-app check ~/.config/herdr-app/mods/supersonic
hc templates
```

### 3. Authenticate once and install official agent skills

```bash
supersonic login
supersonic status
npx skills add supersonic-hq/supersonic-agent-skills
```

## What's Included

### `herdr-app` GPUI Mod (`mods/supersonic/`)

- **`mod.json`:** Docks on the right (`place: "right"`, `size: 320`, `focusable: true`) and registers eight command-palette entries using real `herdr-app` commands (`mod.open`, `terminal.open`, `tab.new`, `supersonic.open_docs`, `supersonic.open_calendar`, `supersonic.open_web`, `supersonic.refresh`, `supersonic.jump_blocked`), including **`Supersonic: Toggle Panel`** (`command: "mod.open"`, `args: { "name": "supersonic" }`), **`Supersonic: Open TUI`**, **`Supersonic: Open Docs`**, **`Supersonic: Open Calendar`**, and **`Supersonic: Open Web App`** (`command: "supersonic.open_web"`).
- **Docking & toggling the panel:**
  - The first time `herdr-app` sees `~/.config/herdr-app/mods/supersonic/`, it auto-docks the panel on the right. After closing it or switching layouts, reopen or toggle it anytime via:
    - **Keyboard shortcut:** `Cmd+Shift+S` on macOS (`"cmd-shift-s": "mod.open:supersonic"`) or `Ctrl+Shift+S` on Linux (`"ctrl-shift-s": "mod.open:supersonic"`) under `"global"` in `~/.config/herdr-app/keys.json`. `supersonic setup herdr` merges this automatically when `keys.json` already exists, `mod.open:supersonic` is not yet bound, and the chord is free (it never creates a partial `keys.json` or overwrites existing bindings).
    - **Command palette (`Cmd+Shift+P` / `Ctrl+Shift+P`):** `Supersonic: Toggle Panel`, `Supersonic: Open Docs`, or `Supersonic: Open Calendar`
    - **CLI fallback:** `herdr-app do mod.open --name supersonic`
- **`main.js`:** Native GPUI JavaScript panel using `gpui-kit`, `gpui-base` (including native `TextView.markdown`), and `herdr` (type-checked against verbatim `gpui-kit.d.ts` / `herdr` declarations and verified with `herdr-app check`):
  - Shows the active board name, space machine (`This computer` or `space.machine`), and Git branch.
  - Opens the unified `supersonic tui` app (`Open TUI`, targeting the active tab's view), the Supersonic web app (`Web` / `Supersonic: Open Web App`), or jumps to blocked agents (`Blocked`) directly from the clean 3-button action bar.
  - Provides a compact **`Board` | `Docs` | `Calendar`** segmented switcher (`1` / `2` / `3` when focused):
    - **Board:** Polls `supersonic status` and `supersonic tui --once --json` via `exec("supersonic", ..., { cwd, on: space?.machine })`, surfaces **Human Gates** with one-click local **Open**, renders filterable **Board Tasks** with one-click **Launch** (`hc run --bg ...`), and lists live Supersonic-labeled terminals and Herdr `agents()` sorted by urgency.
    - **Docs (read-only):** Fetches the indented nested page tree via `exec("supersonic", ["tui", "--view", "docs", "--once", "--json"], { cwd, on: space?.machine })` and drills down into any page via `--doc <id>` with a `← Back` button, `rev N` badge, native GPUI `TextView.markdown` rendering (`raw_html(false)`, `selectable(true)`), and local-laptop **Open in Web** (`on: null`).
    - **Calendar (read-only):** Fetches upcoming events and task deadlines via `exec("supersonic", ["tui", "--view", "calendar", "--once", "--json"], { cwd, on: space?.machine })`, rendering a day-grouped agenda that distinguishes scheduled events (local time + accent dot) from task `DUE` deadlines (Attention Amber badge + key), with a `Show past` toggle and one-click local **Open** (`on: null`) per item.
  - Resolves workspace URLs on `space.machine` via `exec("supersonic", ["open", ... "--print-url"], { cwd, on: space?.machine })` (falling back gracefully to `https://gosupersonic.sh/projects` with a toast if resolution fails), then opens validated `http:`/`https:` URLs **locally on the desktop host** (`on: null`) — honoring optional `web_opener` in local `~/.config/supersonic/config.json` (e.g. for community browser mods such as `herdr-web-browser`) or falling back to GPUI `Context.open_url` / local OS browser opener.
  - Pauses polling automatically when `window()?.visible === false` and resets/refreshes immediately when switching spaces.

### `herdr-core` (`hc`) Templates (`templates/`)

- **`templates/supersonic-dev.md`** and **`templates/supersonic-reviewer.md`:** Ready-to-run `hc` templates for `~/.config/herdr-core/templates/`. Customize the `command:` frontmatter field for **Claude Code** (`claude`), **Codex** (`codex --no-daemon`), **Antigravity** (`agy`), **Pi** (`pi`), or **OpenCode** (`opencode`).
- Launch workers locally or on any remote `hc machine`:

```bash
hc run --bg --cwd /path/to/repo supersonic-dev "Claim and implement the next Ready developer task"
hc run --bg --on vps --cwd /srv/repo supersonic-reviewer "Review the next Ready reviewer task"
hc ls
hc read <terminal>
hc send <terminal> "Continue with the updated spec"
```

### TypeScript Host Adapter (`src/`)

`HerdrHostDriver` targets the real `hc` and `herdr-app` CLIs (detecting `HC_TERMINAL_SOCKET`, `HC_SOCKET`, `HC_SESSION`, `HC_TERMINAL_ID`, and `HERDR_APP_HOME`):

- Launches isolated per-task agent terminals via `hc run --bg --json [--on <machine>] --keep --outlive-parent --label supersonic.managed=true --label supersonic.run_id=<runId> ...` and optional `herdr.space` / `herdr.tab` labels (stripping remote `<machine>/` prefixes automatically).
- Tracks live terminal and OSC 7501 agent status (`idle`, `working`, `done`, `blocked`, `error`) via `hc ls --json` and `hc get <address> --json`, integrating with `AutonomousQueueRunner` so blocked or crashed agents pause the affected role without deleting dirty Git worktrees.
- Focuses blocked agents in `herdr-app` via `herdr-app do agent.focus --terminal <address>` (with `pane.focus` fallback).

## Remote SSH & Multi-Machine Workflows

### 1. Local Herdr controlling remote machines (`hc machine`)

Add SSH or custom-transport (`--via`) hosts once in `herdr-core`:

```bash
hc machine add vps
# Or with a custom transport (Fly, Tailscale, custom SSH options):
hc machine add --name fly-dev --via 'fly ssh console -a my-app --pty=false -C'
hc machine ls
```

Then run workspaces, `supersonic` commands, and agent templates on that machine:

```bash
herdr-app do space.new --name "remote api" --machine vps --folder /srv/api
hc run --bg --on vps --cwd /srv/api supersonic-dev "Implement ENG-164"
hc exec --on vps --cwd /srv/api supersonic status
hc exec --on vps --cwd /srv/api supersonic tui --once --json
```

When you click **Web**, invoke **`Supersonic: Open Web App`**, or click **Open** on a human-gated or board task in the Herdr sidebar, workspace URL resolution runs on the active space's remote machine (`supersonic open --print-url`) while the browser opens **locally on your laptop** (`on: null`), honoring any local `~/.config/supersonic/config.json` `web_opener` override (such as a community Herdr browser mod) before falling back to GPUI's `Context.open_url` / local OS browser.

To route Supersonic web links through a custom browser or community Herdr browser mod CLI on your local machine, set `web_opener` in `~/.config/supersonic/config.json`:

```json
{
  "web_opener": {
    "command": "open",
    "args": ["-a", "Firefox", "{url}"]
  }
}
```

Or use a command template string (for example, `"my-browser-opener --open {url}"`). If `{url}` is omitted, the validated URL is appended as the final argument without invoking a shell.

### 2. Plain-SSH fallback (`standalone-ssh` mode)

When `supersonic` runs directly inside a plain SSH session (`SSH_CONNECTION`, `SSH_TTY`, or `SSH_CLIENT`) on a remote host where `hc` is not active (`HC_TERMINAL_SOCKET` / `HC_SOCKET` / `HC_SESSION` unset):

- `HerdrHostDriver` enters `standalone-ssh` mode cleanly, emits `OSC 7501` status sequences (`idle`, `working`, `done`, `blocked`, `error`), and prints clickable `OSC 8` hyperlinks + plain URLs for human-gated tasks.
- Authenticate on the remote host with `supersonic login` (auto-selects headless OAuth device flow, or pass `--api-key-stdin` / `--loopback --callback-port 8765`).
