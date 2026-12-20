# Supersonic Plugin for Orca (`plugins/orca`)

Official Supersonic plugin for **Orca**, developed in [`supersonic-hq/supersonic-plugins`](https://github.com/supersonic-hq/supersonic-plugins) (`plugins/orca`) against Orca's v2 plugin manifest schema and trusted-worker Host API (`stablyai/orca` @ `792687b82184aa97f2b55ad7f63d5025ff852097`).

## Architecture

- **Manifest (`orca-plugin.json`, `manifestVersion: 2`):** Uses `execution: "trusted-worker"`, `pluginApi: 1`, `engines: { "orca": ">=1.4.259" }`, `main: "worker/main.mjs"`, a sandboxed HTML sidebar panel (`contributes.panels`, `entry: "sidebar.html"`, `ui: "html"`), command palette commands (`contributes.commands`), declared plugin settings (`contributes.settings`), real event subscriptions (`workspace.created`, `workspace.removed`, `workspace.changed`, `agent.status.changed`), and explicit capability declarations (`workspace:read`, `workspace:write`, `workspace:create`, `agent:read`, `agent:launch`, `notifications:show`, `storage:own`, `settings:own`). Omits the deprecated `publisher` field and uses id `"supersonic"`.
- **Trusted worker (`worker/main.mjs` -> `dist/worker.mjs`):** Exports `export default async function activate(orca)` and `export async function deactivate()` typed against Orca's official `orca/worker` and `orca/host` `.d.ts` definitions. Handles panel requests with `orca.panels.handle(...)`, pushes live updates with `orca.panels.post(...)`, reads settings with `orca.settings`, persists queue-runner state with `orca.storage`, and runs all Supersonic `/mcp` and SEP-3415 (`events/stream` + `events/poll`) traffic outside the panel frame.
- **Native Orca workspaces & agents:** Lists and opens workspaces via `workspace.list`, `workspace.readContext`, `project.list`, and `workspace.open`; creates per-task Git worktree workspaces (local or SSH) via `workspace.create`; launches coding agents via `agent.launch`; and reacts to `workspace.created`, `workspace.removed`, `workspace.changed`, and `agent.status.changed` (pausing affected roles and preserving workspaces when an agent becomes `blocked`, `waiting`, or fails).
- **Human-gate security boundary:** Human-gated tasks open in your default browser directly from a panel click via `window.orca.shell.openExternal(url)` (with user activation) rather than storing static human-approval credentials in agent environments.

## Getting Started (All Three Supersonic Pillars)

1. **Web workspace:** Manage projects, boards, and human-gated approvals at [gosupersonic.sh](https://gosupersonic.sh) and add `.supersonic.json` to your repository root (or configure **Project ID override** in Orca Settings → Plugins → Supersonic for remote/SSH workspaces).
2. **Single-login MCP access:** Build or run the `supersonic` CLI from [`supersonic-hq/supersonic-plugins`](https://github.com/supersonic-hq/supersonic-plugins) and run `supersonic login` once so the Orca worker and your connected MCP clients (**Claude Code**, **Codex**, **Antigravity**, **Pi**, **OpenCode**, or **Standard MCP**) authenticate automatically.
3. **Official agent skills:** Install the [official Supersonic agent skills](https://github.com/supersonic-hq/supersonic-agent-skills) (`npx skills add supersonic-hq/supersonic-agent-skills`) in project scope so launched agents follow your board workflow and handoff conventions.

## Local Build & Load in Orca

```bash
git clone https://github.com/supersonic-hq/supersonic-plugins.git
cd supersonic-plugins
bun install --frozen-lockfile
bun run --cwd plugins/orca build
```

Then validate and load `plugins/orca` in Orca desktop:

- **Via Orca UI:** **Settings → Plugins → Turn on plugins → Development folders…** → select `plugins/orca`, then review and approve its capabilities.
- **Via Orca CLI (when `orca` is installed):**
  ```bash
  orca plugin validate plugins/orca
  orca plugin dev load plugins/orca
  ```

## SSH & Remote Workspaces

Orca runs trusted-worker code on the desktop machine even when a workspace lives on an SSH (`ssh:…`) or runtime (`runtime:…`) host:

- **Project configuration on remote hosts:** Because the desktop worker cannot read remote `.supersonic.json` files via local `fs`, set **Project ID override** (and optional **Board ID override**) under **Orca Settings → Plugins → Supersonic**.
- **Native remote worktrees and launches:** `workspace.create` and `agent.launch` run through Orca's host API using the remote project's `projectId` and `hostId`.
- **Local browser approvals:** Clicking **Review** or **Open web** on a human-gated task invokes `window.orca.shell.openExternal(url)` on your desktop while remote agents execute on the SSH host.
