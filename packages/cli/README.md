# `@supersonic-hq/cli`

Official CLI, TUI task cockpit, local MCP stdio bridge, opt-in autonomous queue runner, and one-command plugin installer for **Herdr**, **Orca**, and **Rex**.

## Supersonic's Three Pillars

1. **Web workspace ([gosupersonic.sh](https://gosupersonic.sh))** — Manage projects, boards, and human-gated task approvals in the browser.
2. **Backend & MCP interface (`/mcp`)** — Authenticate once with `supersonic login` so the unified `supersonic tui` app (board, Workers tab, and autonomous queue runner) and the auto-wired `supersonic mcp` stdio bridge connect securely across **Claude Code**, **Codex**, **Antigravity**, **Pi**, **OpenCode**, **Grok CLI**, and **Standard MCP** clients.
3. **Official agent skills ([supersonic-hq/supersonic-agent-skills](https://github.com/supersonic-hq/supersonic-agent-skills))** — Install Supersonic's skills in your repository (`npx skills add supersonic-hq/supersonic-agent-skills`) so agents follow lease, checkpoint, and handoff discipline.

## Install

Requires Node.js `>= 20` (or Bun):

```bash
npm install -g @supersonic-hq/cli
# or run directly without global install:
npx @supersonic-hq/cli --help
```

## Quick Start

```bash
# 1. Authenticate once (auto-selects RFC 8628 device flow over SSH/headless)
supersonic login

# 2. Check auth, project config, and detected MCP clients
supersonic status

# 3. Install pre-built plugin assets for your multiplexer / IDE
supersonic setup herdr   # Installs GPUI mod + hc templates
supersonic setup orca    # Extracts pre-built Orca v2 plugin bundle
supersonic setup rex     # Installs Lua 5.1 modules + prints init.lua snippet

# Preview changes without writing files:
supersonic setup herdr --dry-run
```

## Commands

- `supersonic login` — Authenticate with Supersonic (OAuth browser loopback, RFC 8628 device flow, or `--api-key-stdin`).
- `supersonic open [task-key-or-id]` (alias: `supersonic web`) — Open the Supersonic web app for the current workspace's board, project, task, documents (`--documents`), calendar (`--calendar`), activity (`--activity`), or projects directory (`--projects`). Supports `--external` and `--print-url`, and honors `SUPERSONIC_WEB_OPENER`, Orca's embedded browser (`orca open-url`), Rex client open (`rex open`), SSH OSC 8 hyperlinks, and local system browsers.
- `supersonic setup <herdr|orca|rex>` — Install bundled, pre-built plugin assets (`--dry-run`, `--force`).
- `supersonic` / `supersonic tui` — Open the unified Supersonic TUI app with board stages, Workers tab, in-place role setup (`R` / `C`, saved sparsely to gitignored `.supersonic/config.local.json`), detached headless workers, and on-demand native interactive takeover (`a`) (`--run`, `--configure-runner`, `--once`, `--json`, `--open-human-gates`).
- `supersonic mcp` — Run the local MCP stdio bridge backed by stored credentials.
- `supersonic status` — Show authentication, `.supersonic/config.json` resolution, and detected MCP clients.
- `supersonic update` — Check for (`--check`) or install CLI updates (`--json` supported). Session-coordinated background OTA updates (`cli-ota`) run every 4h (plus 30m checks while `supersonic tui` is open; press `U` in the TUI to reload or update & reload). Disable automatic checks with `SUPERSONIC_NO_AUTO_UPDATE=1` or `CLI_OTA_DISABLE=1` (cache stored in `~/.cache/supersonic/`).

## License

MIT
