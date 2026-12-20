# rex-supersonic

Official Supersonic Lua plugin for [Rex](https://github.com/superlogical/rex), mirrored from `supersonic-hq/supersonic-plugins` (`plugins/rex`) on release for `rex-plugin-registry` and `awesome-rex`.

## Supersonic's Three Pillars

1. **Web workspace (`https://gosupersonic.sh`)** — Manage projects, boards, and human-gated task approvals in the browser.
2. **Backend & MCP interface (`/mcp`)** — Authenticate once with `supersonic login` so the shared TUI cockpit (`supersonic tui`), opt-in queue runner (`supersonic runner`), and auto-wired MCP stdio bridge (`supersonic mcp`) connect securely.
3. **Official agent skills ([`supersonic-hq/supersonic-agent-skills`](https://github.com/supersonic-hq/supersonic-agent-skills))** — Install Supersonic's skills in your project so connected agents follow lease, checkpoint, and handoff discipline.

## Install in Rex

Install from `rex-plugin-registry` or clone `supersonic-hq/rex-supersonic` into your Rex plugins directory, then enable it in `~/.config/rex/init.lua`:

```lua
local supersonic = require("supersonic")

supersonic.setup({
  supersonic_bin = "supersonic",
  cockpit_placement = "split", -- "split" | "overlay" | "tab"
  in_place = false, -- defaults to CLI-managed Git worktrees (.supersonic/worktrees/<task-key>)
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

## Commands & Keybindings

| Command                          | Default Keybinding | Description                                                                         |
| -------------------------------- | ------------------ | ----------------------------------------------------------------------------------- |
| `supersonic.cockpit`             | `ctrl+alt+s`       | Open the shared `supersonic tui` cockpit in a split (or configured placement)       |
| `supersonic.cockpit` (`overlay`) | `ctrl+alt+o`       | Open `supersonic tui` in a floating overlay                                         |
| `supersonic.quick_launch`        | `ctrl+alt+l`       | Quick-launch a task into a CLI-managed Git worktree (or `--in-place`) via `rex run` |
| `supersonic.toggle_runner`       | `ctrl+alt+r`       | Toggle the opt-in autonomous queue runner (`supersonic runner`)                     |
| `supersonic.open_human_gates`    | `ctrl+alt+h`       | Open human-gated tasks in the Supersonic web app (no shell approval credentials)    |
| `supersonic.jump_blocked`        | `ctrl+alt+b`       | Focus the Rex pane of a blocked Supersonic agent                                    |
| `supersonic.resume_role`         | _(command)_        | Resume a role paused by the queue runner's safe-by-default policy                   |

## Remote `rex-server` over SSH & Tailscale

`rex-supersonic` supports macOS and iOS Rex clients attached to remote Linux, macOS, FreeBSD, or Windows `rex-server` hosts over SSH or Tailscale.

### 1. Authenticate Once on the Remote `rex-server`

Do **not** rely on ephemeral shell `export` variables (which drop across SSH disconnects and `session.restore`). Instead, authenticate once on the remote `rex-server` so credentials persist in `~/.config/supersonic/credentials.json`:

```bash
# On the remote rex-server over SSH or Tailscale
supersonic login
```

`supersonic login` automatically detects SSH and headless sessions, prints an OSC 8 clickable hyperlink + plain URL (with an `ssh -L` port-forward hint when using OAuth), or accepts a revocable API key for headless machines.

### 2. Configure Per-Host Binaries & Remote Paths in `~/.config/rex/init.lua`

```lua
local supersonic = require("supersonic")

supersonic.setup({
  supersonic_bin = "supersonic", -- local fallback
  remote_supersonic_bin = "/usr/local/bin/supersonic", -- default on remote rex-servers
  hosts = {
    ["devbox.tailnet.ts.net"] = {
      supersonic_bin = "/home/dev/.local/bin/supersonic",
      repo_root = "/srv/repos/my-app",
    },
  },
  -- Or map host -> binary path directly:
  host_bins = {
    ["linux-build.tailnet.ts.net"] = "/home/ci/.local/bin/supersonic",
  },
})
```

When Rex is attached to a remote `rex-server`, `supersonic.cockpit`, `supersonic.quick_launch`, `supersonic.toggle_runner`, and `supersonic.spawn_task` automatically resolve the per-host `supersonic` binary and pass `server`, `remote`, `session_id`, and the remote repository / worktree `cwd` through `rex.run(...)` so everything executes alongside the remote repository and Git worktrees.

### 3. Client-Side Browser Links & Headless Fallback

`supersonic.open_human_gates` always prefers client-side `rex.open_url(url)` so human-gated task approvals open in your local macOS or iOS browser even when the session runs on a remote headless Linux `rex-server`. If `rex.open_url` is unavailable on a headless client, the plugin emits an OSC 8 clickable hyperlink alongside the plain copyable URL instead of launching a remote browser.

### 4. Reconnect & Device Handoff Resilience

- **OSC 7501 (Program Status Protocol):** Parses `idle`, `working`, `blocked`, `done`, and `error` transitions (including optional `task`, `role`, `run_id`, `reason`, `server`, and `session_id` metadata) to update live pane/tab/global badges (`ENG-80 (developer) [blocked] | blocked:1 | human:2`).
- **OSC 7577 (Program Resume Protocol) & `session.restore` / `session.reconnect` / `session.attach`:** Captures per-pane resume tokens, worktree paths, and remote `server` / `session_id` context so pane-to-task bindings and paused-role targets survive SSH drops, Tailscale reconnects, and macOS ↔ iOS device handoffs.
- **Safe-by-default queue runner policy:** When a tracked agent reports `blocked`/`error` or exits without handing off, the plugin pauses that role, preserves the pane and dirty worktree, and raises an alert rather than looping retries or deleting uncommitted work.
