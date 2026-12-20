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

## SSH Relay Remote Worktrees

`orca-supersonic` supports **Orca SSH Relay** workspaces, including cross-OS setups (such as macOS or Windows Orca desktop connected to a Linux SSH host):

- **Verbatim remote path preservation:** Remote/SSH workspaces (detected via Orca host metadata, SSH URI schemes, or cross-OS POSIX paths on Windows) never pass remote paths through local `path.resolve()`. Remote paths are preserved verbatim across `worktrees.list`, `worktrees.create`, `worktrees.isClean`, `worktrees.remove`, and `worktrees.focus`.
- **Remote `.supersonic.json` resolution:** The worker reads `.supersonic.json` through Orca's workspace/host API (`orca.workspace.readFile` / `orca.readFile`) so remote SSH repositories resolve `project_id` and `board_id` without requiring a local clone on your desktop. Local `fs` lookup is used only for local workspaces.
- **Remote agent MCP authentication:** When launching an agent on a remote SSH worktree, the worker does not assume your desktop's `supersonic` binary or `~/.config/supersonic/credentials.json` exists on the SSH host. It prefers direct remote **Streamable HTTP** (`https://gosupersonic.sh/mcp`) via Orca's host MCP manager / encrypted keychain, or falls back to a remote-installed `supersonic` CLI (`supersonic login` on the SSH host). If neither is configured, the worker surfaces an actionable alert and status message instead of failing silently.
- **Local desktop human-gate approvals:** Human-gated tasks continue to open in your local desktop browser via `orca.openExternal(url)` while remote agents execute over SSH.

## Local Build

```bash
bun install --frozen-lockfile
bun run --cwd plugins/orca build
```
