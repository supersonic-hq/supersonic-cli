# orca-supersonic

Official Supersonic plugin for **Orca**, mirrored from [`supersonic-hq/supersonic-plugins`](https://github.com/supersonic-hq/supersonic-plugins) (`plugins/orca`) on release.

## Architecture

- **Manifest (`orca-plugin.json` v2):** Registers the sandboxed HTML/CSS/JS sidebar panel (`sidebar.html`) and the supervised background worker (`dist/worker.js`).
- **Supervised background worker (`dist/worker.js`):** Imports `@supersonic/core` so all Supersonic `/mcp` and SEP-3415 (`events/stream` + `events/poll`) traffic runs outside the webview (respecting `/mcp`'s `Origin` header check) and pushes typed state snapshots to the sidebar via `orca.api`.
- **Native Orca host integration:** Delegates per-task Git worktree isolation to Orca's native worktree API (`OrcaWorktreeProvider`) and subscribes to `worktree.created`, `worktree.removed`, and `agent.status.changed` events for live status and safe-by-default blocked/crash handling (preserving dirty worktrees and pausing the affected role without retry loops).
- **Human-gate security boundary:** Surfaces human-gated tasks with one-click browser deep-links to the Supersonic web app (`https://gosupersonic.sh`) rather than storing static human-approval credentials in agent environments.

## Getting Started (All Three Supersonic Pillars)

1. **Web workspace:** Manage projects, boards, and human-gated approvals at [gosupersonic.sh](https://gosupersonic.sh) and add `.supersonic.json` to your repository root.
2. **Single-login MCP access:** Run `supersonic login` once with the shared `supersonic` CLI so the Orca worker and auto-wired MCP clients (**Claude Code**, **Codex**, **Antigravity**, **Pi**, **OpenCode**, or custom **Standard MCP** templates) authenticate automatically.
3. **Official agent skills:** Install the [official Supersonic agent skills](https://github.com/supersonic-hq/supersonic-agent-skills) in your project so launched agents follow your board workflow and handoff conventions.

## Local Build

```bash
bun install --frozen-lockfile
bun run --cwd plugins/orca build
```
