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

## OSC 7501 & OSC 7577 Integration

- **OSC 7501 (Program Status Protocol):** Parses `idle`, `working`, `blocked`, `done`, and `error` transitions (including optional `task`, `role`, `run_id`, and `reason` metadata) to update live pane/tab/global badges (`ENG-80 (developer) [blocked] | blocked:1 | human:2`).
- **OSC 7577 (Program Resume Protocol):** Captures per-pane resume tokens and worktree paths so `session.restore` re-binds Supersonic panes and status badges after Rex restarts.
- **Safe-by-default queue runner policy:** When a tracked agent reports `blocked`/`error` or exits without handing off, the plugin pauses that role, preserves the pane and dirty worktree, and raises an alert rather than looping retries or deleting uncommitted work.
