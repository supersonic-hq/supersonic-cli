# Supersonic

A right-hand sidebar panel (`mods/supersonic`) for `herdr-app` paired with `herdr-core` (`hc`) agent templates that tracks Supersonic CLI status, lists live Supersonic-labeled terminals and Herdr agents sorted by urgency, opens the `supersonic tui` cockpit or `supersonic runner`, and jumps straight to blocked agents across local and remote `hc machine` spaces.

## What you see

- **Header (top):** Title ("Supersonic"), the active space's machine (`This computer` or `space.machine`) and Git branch when present, and a compact `Refresh` button.
- **Action row:** Three buttons — `Cockpit` (primary solid fill, opens `supersonic tui` in a right split), `Runner` (opens `supersonic runner` in a bottom split), and `Blocked` (highlights with `theme().blocked` and shows the blocked count whenever an agent needs attention).
- **CLI Status card:** Shows the latest `supersonic status` summary (`Auth`, `Project`, and configured MCP client count — or error message bordered in `theme().blocked`) alongside the last refresh timestamp.
- **Workers & Agents list (scrollable):** Every live `hc` terminal carrying `supersonic.managed=true`, `supersonic.task_key`, or `supersonic.run_id` labels followed by remaining live `agents()`, ordered by urgency (`blocked` / `error` > `done` > `working` > `idle`), each showing its task/tab label, terminal address + role + short run ID, and a theme-colored status dot.

## How it behaves

- **Statuses:** `blocked` and `error` use `theme().blocked`, `working` uses `theme().working`, `done` uses `theme().done`, and `idle` uses `theme().idle`.
- **Clicks:** Clicking `Cockpit` runs `terminal.open` with `["supersonic", "tui"]` (`place: "right"`). Clicking `Runner` runs `terminal.open` with `["supersonic", "runner"]` (`place: "down"`). Clicking `Blocked` focuses the first blocked worker (`agent.focus` or `pane.focus`), or posts an info toast when none are blocked. Clicking any worker row focuses its terminal.
- **Keys & commands:** `mod.json` sets `"focusable": true` and registers six command-palette entries (`Supersonic: Toggle Panel` via `mod.open { "name": "supersonic" }`, `Supersonic: Open Cockpit`, `Supersonic: Open Cockpit Tab`, `Supersonic: Start Queue Runner`, `Supersonic: Refresh Status`, `Supersonic: Jump to Blocked Agent`). Herdr auto-docks the panel on first load; once closed or after switching layouts, toggle it with `Supersonic: Toggle Panel` in the palette, the default global shortcut (`cmd-shift-s` on macOS / `ctrl-shift-s` on Linux -> `mod.open:supersonic`, merged non-destructively into existing `~/.config/herdr-app/keys.json` by `supersonic setup herdr`), or `herdr-app do mod.open --name supersonic`. When focused, `r` refreshes CLI status and `b` jumps to the first blocked agent.
- **Polling:** Polls `supersonic status` every 15 seconds via `exec("supersonic", ["status"], { cwd, on: space?.machine })`, automatically pausing while `window()?.visible === false` and resuming when visible again.

## Built from

- `mods/supersonic/mod.json` (`place: "right"`, `size: 320`, `focusable: true`, `palette` entries)
- `mods/supersonic/main.js` using `gpui-kit` (`View`, `div`), `gpui-base` (`v_flex`, `h_flex`), and `herdr` (`agents`, `checking`, `exec`, `focused`, `nextCommand`, `notify`, `panes`, `run`, `spaces`, `terminals`, `theme`, `window`)
- `templates/supersonic-dev.md` and `templates/supersonic-reviewer.md` for `~/.config/herdr-core/templates/` (`hc run --bg supersonic-dev "<task>"`)

## Watch out

- `init()` guards all `exec()` calls and background loops with `if (checking()) return;` so `herdr-app check` runs without spawning subprocesses or warnings.
- Requires the `supersonic` CLI binary on `PATH` (locally and on any remote `hc machine` where you inspect status or open `supersonic tui`).
- No `setTimeout`, DOM, or Node APIs are used in `main.js`.

## Done when

- `herdr-app check ~/.config/herdr-app/mods/supersonic` exits `0` with no errors or warnings.
- `tsc -p plugins/herdr/tsconfig.mod.json --noEmit` exits `0` against `gpui-kit.d.ts` / `herdr`.
- `hc templates --json` lists `supersonic-dev` and `supersonic-reviewer` once installed in `~/.config/herdr-core/templates/`.
