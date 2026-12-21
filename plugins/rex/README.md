# Supersonic Rex Plugin (`plugins/rex`)

Official Supersonic Lua 5.1 plugin for Rex (`~/.config/rex/init.lua`), typed against the upstream [`destinio/rex-types`](https://github.com/destinio/rex-types) contract (pinned to commit `377a6893cda7fb446d187744c5031860ca734059`).

## Supersonic's Three Pillars

1. **Web workspace (`https://gosupersonic.sh`)** — Manage projects, boards, and human-gated task approvals in the browser.
2. **Backend & MCP interface (`/mcp`)** — Authenticate once with `supersonic login` so the unified TUI app (`supersonic tui` / `supersonic tui --run`) and auto-wired MCP stdio bridge (`supersonic mcp`) connect securely.
3. **Official agent skills ([`supersonic-hq/supersonic-agent-skills`](https://github.com/supersonic-hq/supersonic-agent-skills))** — Install Supersonic's skills in your project (`npx skills add supersonic-hq/supersonic-agent-skills`, choosing project scope so isolated Git worktrees inherit them) so connected agents follow lease, checkpoint, and handoff discipline.

## Quick Start (`@supersonic-hq/cli`)

Install `@supersonic-hq/cli` globally with npm or Bun, run `supersonic setup rex`, sign in once, and verify your setup:

```bash
# Install with npm or Bun
npm i -g @supersonic-hq/cli
# or: bun add -g @supersonic-hq/cli

# Install Lua 5.1 modules to ~/.config/rex/plugins/supersonic/lua and run host/Lua checks
supersonic setup rex

# Optional: safely append a marker-delimited Supersonic block to ~/.config/rex/init.lua
supersonic setup rex --write-init

# Authenticate once (use --device over SSH or on a remote rex-server)
supersonic login

# Verify auth, .supersonic.json, and MCP client detection
supersonic status
```

`supersonic setup rex`:

- Installs `supersonic.lua` and `supersonic/osc.lua` to `~/.config/rex/plugins/supersonic/lua` without modifying `~/.config/rex/init.lua` unless `--write-init` is passed.
- Runs host verification checks when available (`rex version`, `rex config check` when `init.lua` exists, and a Lua `require("supersonic")` load check via `lua5.4`, `lua`, or `luajit`), skipping gracefully when not on `PATH`. Honors `REX_CONFIG` if set.
- Supports `--dry-run` to preview file copies, `init.lua` wiring, and checks without modifying disk, and `--force` to overwrite modified files or a modified marker-delimited block in `init.lua`.

Install the official agent skills from your repository root:

```bash
npx skills add supersonic-hq/supersonic-agent-skills
```

## Configure `~/.config/rex/init.lua`

If you did not pass `--write-init`, prepend `~/.config/rex/plugins/supersonic/lua` to `package.path` and enable the plugin in `~/.config/rex/init.lua`:

```lua
package.path = os.getenv("HOME")
  .. "/.config/rex/plugins/supersonic/lua/?.lua;"
  .. os.getenv("HOME")
  .. "/.config/rex/plugins/supersonic/lua/?/init.lua;"
  .. package.path

local supersonic = require("supersonic")

supersonic.setup({
  supersonic_bin = "supersonic",
  cockpit_placement = "split", -- "split" | "layer" | "window"
  in_place = false, -- defaults to CLI-managed Git worktrees (.supersonic/worktrees/<task-key>)
  -- Optional: bind under a Rex key mode (binds keys as "supersonic/<key>")
  -- mode = "supersonic",
  -- mode_exclusive = true,
  keybindings = {
    cockpit = "ctrl+alt+s",
    cockpit_overlay = "ctrl+alt+o",
    docs = "ctrl+alt+d",
    calendar = "ctrl+alt+c",
    quick_launch = "ctrl+alt+l",
    toggle_runner = "ctrl+alt+r",
    open_human_gates = "ctrl+alt+h",
    open_web = "ctrl+alt+w",
    jump_blocked = "ctrl+alt+b",
    status = "ctrl+alt+i",
  },
})
```

Set any keybinding to `false` to disable its default shortcut while keeping the action registered in Rex's command palette and `rex do`.

## Actions & Keybindings

All actions are registered via `rex.action` (visible in Rex's command palette and runnable via `rex do <name>`) and bound via `rex.bind(key, action, args)`:

| Action                        | Default Keybinding | Rex API Used                                                              | Description                                                                              |
| ----------------------------- | ------------------ | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `supersonic_cockpit`          | `ctrl+alt+s`       | `rex.session.new_split` / `new_layer` / `new_window` + `rex.layout.block` | Open the unified `supersonic tui` app (pass `{ run = true }` for `--run`)                |
| `supersonic_cockpit` (layer)  | `ctrl+alt+o`       | `rex.session.new_layer` + `rex.layout.block`                              | Open `supersonic tui` in a floating layer (`{ placement = "layer" }`)                    |
| `supersonic_docs`             | `ctrl+alt+d`       | `rex.session.new_split` / `new_layer` / `new_window` + `rex.layout.block` | Open the read-only Docs view (`supersonic tui --view docs`, optional `{ doc = "<id>" }`) |
| `supersonic_calendar`         | `ctrl+alt+c`       | `rex.session.new_split` / `new_layer` / `new_window` + `rex.layout.block` | Open the read-only Calendar view (`supersonic tui --view calendar`)                      |
| `supersonic_quick_launch`     | `ctrl+alt+l`       | `rex.session.new_split` / `new_layer` + `rex.layout.block`                | Launch a task into a CLI-managed Git worktree (or interactive picker)                    |
| `supersonic_toggle_runner`    | `ctrl+alt+r`       | `rex.session.new_split` / `rex.call("block.close", ...)`                  | Start or stop the unified TUI with runner ON (`supersonic tui --run`)                    |
| `supersonic_open_human_gates` | `ctrl+alt+h`       | `rex.exec` / `rex.log` (OSC 8 fallback)                                   | Open human-gated tasks in the browser via unified opener (no shell approval credentials) |
| `supersonic_open_web`         | `ctrl+alt+w`       | `rex.exec` (`supersonic open --print-url`, `rex open`) / `rex.log`        | Open the active workspace's Supersonic web app (pinned board, project, task, or view)    |
| `supersonic_jump_blocked`     | `ctrl+alt+b`       | `rex.session.focus_block` / `rex.session.list_blocks` + `rex.block.call`  | Focus the Rex terminal block of a blocked Supersonic agent                               |
| `supersonic_status`           | `ctrl+alt+i`       | `rex.exec` + `rex.log`                                                    | Check local or remote `supersonic status` and log auth/project/binary diagnostics        |
| `supersonic_resume_role`      | _(palette / CLI)_  | State update + policy callback                                            | Resume a role paused by the queue runner's safe-by-default policy                        |

### Live Status & Diagnostics (`supersonic_status`)

Trigger `supersonic_status` (`ctrl+alt+i`, Command Palette **Supersonic: Check Status**, or `rex do supersonic_status`) to run `<supersonic_bin> status` via `rex.exec` (never `os.execute` or `io.popen`) and log concise diagnostics via `rex.log`:

- Reports sign-in state, `.supersonic.json` resolution, and active workspace summary (runner/blocked/paused counts).
- Targets per-host remote binaries (`hosts[server].supersonic_bin`, `host_bins[server]`, or `remote_supersonic_bin`) and repository roots when invoked with `{ server = "<label>" }` or a configured default `server`.
- Surfaces actionable hints when the CLI is missing on `PATH`, not signed in (`supersonic login --device` on remote `rex-server`), or missing `.supersonic.json`, while redacting raw credentials.

## Remote `rex-server` Hosts

`plugins/rex` uses Rex's native `rex.host`, `rex.servers()`, and `rex.server(label)` APIs to target remote `rex-server` instances over SSH or Tailscale.

1. Authenticate once on the remote host (`supersonic login --device`) so credentials persist with `0600` permissions in `~/.config/supersonic/credentials.json` rather than ephemeral shell exports.
2. Configure per-host binaries, endpoints, and repository roots in `~/.config/rex/init.lua`:

```lua
local supersonic = require("supersonic")

supersonic.setup({
  supersonic_bin = "supersonic",
  remote_supersonic_bin = "/usr/local/bin/supersonic",
  hosts = {
    devbox = {
      endpoint = "ssh://dev@devbox.tailnet.ts.net",
      supersonic_bin = "/home/dev/.local/bin/supersonic",
      repo_root = "/srv/repos/my-app",
    },
  },
  -- Or map server label -> binary path directly:
  host_bins = {
    ["linux-build"] = "/home/ci/.local/bin/supersonic",
  },
})
```

When an action targets a remote server label present in `rex.servers()`, terminal block spawns (`new_split`, `new_layer`, `new_window`), label updates (`set_block_label`), focus jumps (`focus_block`), and runner stops (`call("block.close", ...)`) route through `rex.server(label)`.

## Script-Mode Event Watching (`rex do`)

In Rex, `rex.on` is _script only_ (`rex do <script>.lua`); calling `rex.on` in `~/.config/rex/init.lua` warns and does nothing. `supersonic.setup()` therefore never calls `rex.on`.

To react to live OSC 7501 `terminal.program_status_changed`, `terminal.child_exited`, `block_closed`, and `client_connection_changed` events, attach handlers from a `rex do` script:

```lua
local supersonic = require("supersonic")
supersonic.setup({ repo_root = "/path/to/repo" })
supersonic.attach_events()
```

When a tracked agent reports `blocked` or `error` (or exits without handing off), the plugin updates the block label via `rex.session.set_block_label`, pauses that role, preserves the block and worktree, and logs a warning via `rex.log`.

## Browser Deep-Links & Headless Fallback

Both `supersonic_open_web` (`ctrl+alt+w`, Command Palette **Supersonic: Open in Web**, or `rex do supersonic_open_web`) and `supersonic_open_human_gates` (`ctrl+alt+h`) share the unified client-side URL opener via `rex.exec` (never `os.execute` or `io.popen`).

- **Workspace URL resolution:** `supersonic_open_web` resolves the active workspace's Supersonic web URL via `<supersonic_bin> open --print-url` (honoring per-host `hosts[server].supersonic_bin`, `host_bins[server]`, `remote_supersonic_bin`, and `repo_root` on remote `rex-server` targets, and falling back cleanly to `https://gosupersonic.sh/projects`).
- **Opener priority order:**
  1. Custom `web_opener` or `browser_command` (supports a string command template with optional `{url}`, a `{ command, args }` table, or a `string[]` argv list—e.g. `web_opener = { "rexweb", "{url}" }`—unless `external = true`). Set `browser_command = false` or `web_opener = false` on headless machines to force OSC 8 fallback.
  2. `rex open <url>` (verified against upstream `rex 1.1.0-preview.1`) so URLs opened from a remote `rex-server` launch in the browser on your connected Rex client machine.
  3. Local desktop OS browser (`open` on macOS, `xdg-open` on Linux, `rundll32.exe url.dll,FileProtocolHandler` on Windows) via `rex.exec` (skipped on remote `rex-server` / SSH / headless sessions).
  4. OSC 8 clickable hyperlink alongside the plain copyable URL logged via `rex.log`.
- **URL security invariant:** Only validated `http://` and `https://` URLs without control characters, embedded credentials, or sensitive credential query/fragment parameters are opened; browser authentication stays strictly in your web session.

## Development / Install from Source

If you are developing `plugins/rex` locally from [`supersonic-hq/supersonic-plugins`](https://github.com/supersonic-hq/supersonic-plugins):

```bash
git clone https://github.com/supersonic-hq/supersonic-plugins.git
cd supersonic-plugins
bun install --frozen-lockfile
bun run build:cli
# Copy or symlink ./dist/supersonic to a directory on your PATH (e.g. ~/.local/bin/supersonic)
```

Copy `plugins/rex/lua` into `~/.config/rex/plugins/supersonic/lua` (or point `package.path` at your checkout), then run the Rex verification suite:

```bash
bun run lua:format:check
bun run lua:lint
bun run lua:typecheck
bun run lua:test
bun run verify:docker:rex
```
