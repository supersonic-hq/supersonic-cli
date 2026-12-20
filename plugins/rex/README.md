# Supersonic Rex Plugin (`plugins/rex`)

Official Supersonic Lua 5.1 plugin for Rex (`~/.config/rex/init.lua`), typed against the upstream [`destinio/rex-types`](https://github.com/destinio/rex-types) contract (pinned to commit `377a6893cda7fb446d187744c5031860ca734059`).

## Supersonic's Three Pillars

1. **Web workspace (`https://gosupersonic.sh`)** — Manage projects, boards, and human-gated task approvals in the browser.
2. **Backend & MCP interface (`/mcp`)** — Authenticate once with `supersonic login` so the shared TUI cockpit (`supersonic tui`), opt-in queue runner (`supersonic runner`), and auto-wired MCP stdio bridge (`supersonic mcp`) connect securely.
3. **Official agent skills ([`supersonic-hq/supersonic-agent-skills`](https://github.com/supersonic-hq/supersonic-agent-skills))** — Install Supersonic's skills in your project so connected agents follow lease, checkpoint, and handoff discipline.

## Prerequisites

1. Build the `supersonic` CLI from [`supersonic-hq/supersonic-plugins`](https://github.com/supersonic-hq/supersonic-plugins) and place it on your `PATH`:

```bash
git clone https://github.com/supersonic-hq/supersonic-plugins.git
cd supersonic-plugins
bun install --frozen-lockfile
bun run build:cli
# Copy or symlink ./dist/supersonic to a directory on your PATH (e.g. ~/.local/bin/supersonic)
```

2. Authenticate once with `supersonic login`.

## Install in `~/.config/rex/init.lua`

Clone `supersonic-hq/supersonic-plugins` (or copy `plugins/rex`) to a local directory such as `~/.config/rex/plugins/supersonic`, then load and configure it in `~/.config/rex/init.lua`:

```lua
package.path = os.getenv("HOME")
  .. "/.config/rex/plugins/supersonic/lua/?.lua;"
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
    quick_launch = "ctrl+alt+l",
    toggle_runner = "ctrl+alt+r",
    open_human_gates = "ctrl+alt+h",
    jump_blocked = "ctrl+alt+b",
  },
})
```

## Actions & Keybindings

All actions are registered via `rex.action` (visible in Rex's command palette and runnable via `rex do <name>`) and bound via `rex.bind(key, action, args)`:

| Action                        | Default Keybinding | Rex API Used                                                              | Description                                                                 |
| ----------------------------- | ------------------ | ------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `supersonic_cockpit`          | `ctrl+alt+s`       | `rex.session.new_split` / `new_layer` / `new_window` + `rex.layout.block` | Open the shared `supersonic tui` cockpit                                    |
| `supersonic_cockpit` (layer)  | `ctrl+alt+o`       | `rex.session.new_layer` + `rex.layout.block`                              | Open `supersonic tui` in a floating layer (`{ placement = "layer" }`)       |
| `supersonic_quick_launch`     | `ctrl+alt+l`       | `rex.session.new_split` / `new_layer` + `rex.layout.block`                | Launch a task into a CLI-managed Git worktree (or interactive picker)       |
| `supersonic_toggle_runner`    | `ctrl+alt+r`       | `rex.session.new_split` / `rex.call("block.close", ...)`                  | Start or stop the opt-in autonomous queue runner (`supersonic runner`)      |
| `supersonic_open_human_gates` | `ctrl+alt+h`       | `rex.exec` / `rex.log` (OSC 8 fallback)                                   | Open human-gated tasks in the local browser (no shell approval credentials) |
| `supersonic_jump_blocked`     | `ctrl+alt+b`       | `rex.session.focus_block` / `rex.session.list_blocks` + `rex.block.call`  | Focus the Rex terminal block of a blocked Supersonic agent                  |
| `supersonic_resume_role`      | _(palette / CLI)_  | State update + policy callback                                            | Resume a role paused by the queue runner's safe-by-default policy           |

## Remote `rex-server` Hosts

`plugins/rex` uses Rex's native `rex.host`, `rex.servers()`, and `rex.server(label)` APIs to target remote `rex-server` instances over SSH or Tailscale.

1. Authenticate once on the remote host (`supersonic login`) so credentials persist in `~/.config/supersonic/credentials.json` rather than ephemeral shell exports.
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

`supersonic_open_human_gates` runs the configured local browser command (default `{ "open" }`, override with `browser_command = { "xdg-open" }` on Linux or `browser_command = false` on headless machines) via `rex.exec` (never `os.execute` or `io.popen`). If `rex.exec` fails or `browser_command` is disabled, it logs an OSC 8 clickable hyperlink alongside the plain URL via `rex.log`.
