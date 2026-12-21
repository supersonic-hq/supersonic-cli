# Supersonic

A right-hand sidebar panel (`mods/supersonic`) for `herdr-app` paired with `herdr-core` (`hc`) agent templates that provides **`Board` | `Docs` | `Calendar`** workspace tabs: tracks Supersonic CLI status, displays live **Board Tasks** (`Ready`, `In progress`, `In review`) and **Human Gates** via `supersonic tasks list --json`, browses read-only **Docs** with an indented page tree (`supersonic docs list --json`) and drill-down Markdown reader (`supersonic docs read <id> --json`), renders a day-grouped read-only **Calendar** agenda of upcoming events and `DUE` task deadlines (`supersonic tui --view calendar --once --json`), launches claimable tasks with one click, opens deep-links and human-gated approvals in the local desktop browser, lists live Supersonic-labeled terminals and Herdr agents sorted by urgency, opens the unified `supersonic tui` app, and jumps straight to blocked agents across local and remote `hc machine` spaces.

## What you see

- **Header (top):** Title ("Supersonic"), subtitle with the loaded board name, active space's machine (`This computer` or `space.machine`), and Git branch when present, plus a compact `Refresh` button.
- **Action row:** Three balanced buttons — `Open TUI` (primary solid fill, `flex_1`, opens `supersonic tui` in a right split targeting the active tab's view), `Web` (resolves the active workspace/view URL via `supersonic open [--documents|--calendar] --print-url` on `space.machine` and opens it locally on the desktop host), and `Blocked` (highlights with `theme().blocked` and shows the blocked count whenever an agent needs attention).
- **Workspace switcher:** Compact segmented bar (`Board` | `Docs` | `Calendar`) directly below the action row so each surface fits cleanly in Herdr's 320px vertical sidebar.
- **Board tab (`Operate` mode, scrollable body):**
  - **CLI Status card:** Shows the latest `supersonic status` summary (`Auth`, `Project`, and configured MCP client count — or error message bordered in `theme().blocked`) alongside the last refresh timestamp.
  - **Human Gates section (shown when human-gated tasks exist):** Highlighted in `theme().blocked` with a `Browser approval` label; each row shows task key, human assignee (`@handle` or `Any human`), stage name, truncated title, and a one-click `Open` button.
  - **Board Tasks section:** Shows the active board key and stage summary (`R`, `P`, `Rev`), interactive stage filter chips (`All`, `Ready`, `In progress`, `In review`, plus `Human Gates` when present), and up to 25 active task rows with semantic status dots, task key, stage/role/lease metadata, truncated title, and a contextual right-side button (`Launch`, `Open`, or `Focus`).
  - **Workers & Agents list:** Every live `hc` terminal carrying `supersonic.managed=true`, `supersonic.task_key`, or `supersonic.run_id` labels followed by remaining live `agents()`, ordered by urgency (`blocked` / `error` > `done` > `working` > `idle`), each showing its task/tab label, terminal address + role + short run ID, and a theme-colored status dot.
- **Docs tab (`Read` mode, scrollable body):**
  - **Page tree:** Indented nested page list ordered by `parent_id` and `position` with capped depth indentation for 320px legibility, child counts, and click-to-read drill-down.
  - **Document reader:** Sticky compact toolbar with `← Back`, `rev N` badge, and `Open in Web` (local-laptop `on: null`), followed by the document title and GPUI's native `TextView.markdown` renderer (`raw_html(false)`, `selectable(true)`) that routes clicked links through the local-client opener.
  - **States:** Purposeful loading, error (with `Retry`), and empty states.
- **Calendar tab (`Operate` mode, scrollable body):**
  - **Agenda header:** Live count (`Upcoming (N)` or `Agenda · All (N)`) and a `Show past (N)` / `Hide past` toggle chip.
  - **Day-grouped agenda:** Chronological local-day groups (`Today · ...`, `Tomorrow · ...`, etc.) distinguishing scheduled events (`theme().accent` dot + local time range + linked task/doc metadata) from task `DUE` deadlines (Attention Amber `DUE` badge + task key + status/role), each with a one-click local `Open` button.
  - **States:** Purposeful loading, error (with `Retry`), and empty states.

## How it behaves

- **Statuses:** `blocked` and `error` use `theme().blocked`, `working` uses `theme().working`, `done` uses `theme().done`, `idle` uses `theme().idle`, scheduled calendar events use `theme().accent`, and task `DUE` badges use Attention Amber (`theme().ansi3` with `#f59e0b` fallback).
- **Clicks:**
  - `Open TUI` runs `terminal.open` with `["supersonic", "tui"]` on Board, `["supersonic", "tui", "--view", "docs"]` (or `--doc <id>`) on Docs, and `["supersonic", "tui", "--view", "calendar"]` on Calendar (`place: "right"`).
  - `Web` (or `Supersonic: Open Web App`) runs `exec("supersonic", ["open", ... "--print-url"], { cwd, on: space?.machine, timeout: 10_000 })` to resolve the workspace URL on the active space's local or remote machine (falling back to `https://gosupersonic.sh/projects` with a warning toast if resolution fails), then opens the validated `http:`/`https:` URL locally on the desktop running `herdr-app` (`on: null`) — honoring local `~/.config/supersonic/config.json` `web_opener` when configured (for community Herdr browser mods or custom browsers) and otherwise using GPUI `Context.open_url` (with shell-free local OS opener fallback).
  - `Blocked` focuses the first blocked worker (`agent.focus` or `pane.focus`), or posts an info toast when none are blocked.
  - Clicking a page in **Docs** fetches `supersonic tui --view docs --doc <id> --once --json` on `space.machine` and renders the read-only Markdown reader; `← Back` returns to the tree; `Open in Web` (and Markdown links) open locally on the laptop (`on: null`).
  - Clicking `Open` on a **Calendar** event or `DUE` deadline (or clicking the row) opens its validated deep-link locally on the laptop (`on: null`).
  - `Open` on a human-gated task (or clicking a Human Gate / Board Task row) validates the `http://` / `https://` deep-link and routes through the same local-client opener (`on: null` local `web_opener` -> GPUI `Context.open_url` -> local OS opener), preserving the human-gate browser-approval security boundary even for remote `hc machine` spaces.
  - `Launch` on a claimable unleased `Ready` / `In review` task spawns an `hc` worker via `hc(["run", "--bg", "--json", "--keep", "--outlive-parent", ...])` targeting `space.machine` and `cwd`, attaching `supersonic.managed=true`, `supersonic.task_id`, `supersonic.task_key`, `supersonic.role`, and machine-local `herdr.space`, using `supersonic-reviewer` for `reviewer` tasks and `supersonic-dev` otherwise. If the template is unavailable, it falls back to opening a pre-targeted `supersonic tui --project <id> --board <id>` tab in the active space.
  - Clicking a stage filter chip filters the Board Tasks list in place.
  - Clicking any worker row (or a task row whose key matches a live worker) focuses its terminal.
- **Keys & commands:** `mod.json` sets `"focusable": true` and registers eight command-palette entries (`Supersonic: Toggle Panel` via `mod.open { "name": "supersonic" }`, `Supersonic: Open TUI`, `Supersonic: Open TUI Tab`, `Supersonic: Open Docs` via `supersonic.open_docs`, `Supersonic: Open Calendar` via `supersonic.open_calendar`, `Supersonic: Open Web App` via `supersonic.open_web`, `Supersonic: Refresh Status`, `Supersonic: Jump to Blocked Agent`). Herdr auto-docks the panel on first load; once closed or after switching layouts, toggle it with `Supersonic: Toggle Panel` in the palette, the default global shortcut (`cmd-shift-s` on macOS / `ctrl-shift-s` on Linux -> `mod.open:supersonic`, merged non-destructively into existing `~/.config/herdr-app/keys.json` by `supersonic setup herdr`), or `herdr-app do mod.open --name supersonic`. When focused, `1`/`2`/`3` switch between `Board`/`Docs`/`Calendar`, `Escape` or `Backspace` exits the Docs reader, `r` refreshes the active tab, `w` opens the Supersonic web app locally, and `b` jumps to the first blocked agent.
- **Polling:** Polls the active tab every 15 seconds via `exec("supersonic", ..., { cwd, on: space?.machine })`, automatically pausing while `window()?.visible === false`, resuming when visible again, and resetting/refreshing immediately when switching spaces.

## Built from

- `mods/supersonic/mod.json` (`place: "right"`, `size: 320`, `focusable: true`, `palette` entries)
- `mods/supersonic/main.js` using `gpui-kit` (`View`, `div`, `Context.open_url`), `gpui-base` (`TextView`, `v_flex`, `h_flex`), and `herdr` (`agents`, `checking`, `exec`, `focused`, `hc`, `home`, `nextCommand`, `notify`, `panes`, `readTextFile`, `run`, `spaces`, `terminals`, `theme`, `window`)
- `supersonic tasks list --json`, `supersonic docs list --json`, `supersonic docs read <id> --json`, and `supersonic tui --view calendar --once --json` machine-readable snapshots (clean JSON on `stdout`, zero ANSI codes or credentials)
- `templates/supersonic-dev.md` and `templates/supersonic-reviewer.md` for `~/.config/herdr-core/templates/` (`hc run --bg supersonic-dev "<task>"`)

## Watch out

- `init()` guards all `exec()` / `hc()` calls and background loops with `if (checking()) return;` so `herdr-app check` runs without spawning subprocesses or warnings.
- Requires the `supersonic` CLI binary on `PATH` (locally and on any remote `hc machine` where you inspect status, view live board/docs/calendar snapshots, or open `supersonic tui`).
- Remote space IDs carry a `<machine>/` prefix in `herdr-app`; `stripMachinePrefix()` removes it before writing `--label herdr.space=<id>` on the remote `hc` daemon.
- No `setTimeout`, DOM, or Node APIs are used in `main.js`.

## Done when

- `herdr-app check ~/.config/herdr-app/mods/supersonic` exits `0` with no errors or warnings.
- `tsc -p plugins/herdr/tsconfig.mod.json --noEmit` exits `0` against `gpui-kit.d.ts` / `herdr`.
- `hc templates --json` lists `supersonic-dev` and `supersonic-reviewer` once installed in `~/.config/herdr-core/templates/`.
- `supersonic tasks list --json`, `supersonic docs list --json`, `supersonic docs read <id> --json`, and `supersonic tui --view calendar --once --json` output valid JSON with zero ANSI escape sequences or credentials.
