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
