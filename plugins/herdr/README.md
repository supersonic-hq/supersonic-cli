# herdr-supersonic

Official Supersonic plugin for [Herdr](https://github.com/herdr-dev/herdr), mirrored from `supersonic-hq/supersonic-plugins` (`plugins/herdr`) on release with the `herdr-plugin` repository topic.

## Supersonic's Three Pillars

1. **Web workspace (`https://gosupersonic.sh`)** — Manage projects, boards, and human-gated task approvals in the browser.
2. **Backend & MCP interface (`/mcp`)** — Authenticate once with `supersonic login` so the TUI cockpit, queue runner, and auto-wired MCP stdio bridge (`supersonic mcp`) connect securely.
3. **Official agent skills ([`supersonic-hq/supersonic-agent-skills`](https://github.com/supersonic-hq/supersonic-agent-skills))** — Install Supersonic's skills in your project so connected agents follow lease, checkpoint, and handoff discipline.

## Install in Herdr

```bash
herdr plugin install supersonic-hq/herdr-supersonic
```

For local plugin development from a checkout of `supersonic-hq/supersonic-plugins`:

```bash
cd plugins/herdr
herdr plugin link .
```

## Manifest Capabilities (`herdr-plugin.toml`)

- **Panes (`[[panes]]`):** Declares the shared `supersonic tui` cockpit in `split`, `tab`, and `popup` placements.
- **Actions (`[[actions]]`):**
  - `Open Cockpit` (`supersonic-open-cockpit`)
  - `Quick Launch Task` (`supersonic-quick-launch`)
  - `Toggle Queue Runner` (`supersonic-toggle-runner`)
  - `Open Human Gates in Browser` (`supersonic-open-human-gates`)
  - `Jump to Blocked Agent` (`supersonic-jump-blocked`)
- **Startup (`[[startup]]`):** Restores active Supersonic pane bindings and opt-in queue runner state on Herdr session restore.

## Host Driver & Safety Policy

The TypeScript adapter in `src/` communicates with Herdr via the Herdr Unix socket API (`$HERDR_SOCKET_PATH`) or `$HERDR_BIN_PATH` CLI:

- Creates per-task agent panes with isolated `SUPERSONIC_RUN_ID` values.
- Ingests Herdr agent states (`working`, `blocked`, `idle`, `done`) into the cockpit overlay and `AutonomousQueueRunner` safety policy.
- Preserves panes and dirty Git worktrees when an agent reports `blocked` or exits without handoff.
- Opens browser deep-links for human-gated tasks instead of storing static approval credentials in shell environments.

## Remote SSH & Multi-Machine Support

`herdr-supersonic` supports both multi-machine Herdr sessions and plain SSH panes:

### 1. Local Herdr controlling a remote SSH host (`herdr --remote` / `herdr machine` / `--via`)

When Herdr runs locally and targets a remote machine (`HERDR_MACHINE`, `HERDR_REMOTE_HOST`, `HERDR_VIA`, or `HerdrHostDriver` `machine` / `remoteHost` / `via` options):

- `pane.create` socket payloads include `machine`, `remoteHost`, and `via` fields, and `herdr plugin pane open` receives `--machine` and `--via` flags so `.supersonic.json`, Git worktrees, and agent spawns execute on the remote SSH machine rather than your local laptop.
- `Open Human Gates in Browser` (`supersonic-open-human-gates`) still opens deep links in your local desktop browser when triggered from the local Herdr UI.

### 2. Plain SSH pane fallback (no `HERDR_SOCKET_PATH` or `HERDR_BIN_PATH`)

When `supersonic` runs directly inside a plain SSH session (`SSH_CONNECTION`, `SSH_TTY`, or `SSH_CLIENT`) on a remote server where neither `HERDR_SOCKET_PATH` nor `HERDR_BIN_PATH` is available:

- `HerdrHostDriver` automatically enters `standalone-ssh` mode instead of throwing `Herdr runtime not detected`.
- Cockpit, runner, and agent spawns fall back cleanly to standalone execution on the remote host while emitting `OSC 7501` status sequences (`working`, `blocked`, `idle`, `done`) so your local Herdr sidebar continues tracking agent status.
- `Open Human Gates in Browser` falls back to clickable `OSC 8` hyperlinks and plain printed URLs when running on a headless remote host.

### Troubleshooting Remote SSH

- **Authentication over SSH:** Run `supersonic login` on the remote host — it automatically selects the headless OAuth device flow (or pass `--api-key` / `--loopback` with SSH port forwarding).
- **Remote machine targeting not applied:** Verify `HERDR_MACHINE`, `HERDR_REMOTE_HOST`, or `HERDR_VIA` is exported in the local Herdr session, or pass `machine` / `via` explicitly to `HerdrHostDriver` / `executeHerdrAction`.
- **Sidebar status not updating in plain SSH:** Ensure your remote multiplexer (such as `tmux` or `screen`) passes `OSC 7501` and `OSC 8` escape sequences through to Herdr.
