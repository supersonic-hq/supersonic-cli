# Supersonic Plugins

This monorepo contains the shared `supersonic` CLI/engine and official host plugins for **Herdr**, **Orca**, and **Rex**.

## Product Pillars & Terminology

Supersonic has three product pillars:

1. The web app (`https://gosupersonic.sh`) where people manage projects and approve human-gated tasks.
2. The backend and MCP interface (`/mcp`, including SEP-3415 MCP Events) through which agents and plugins access projects.
3. The [official agent skills](https://github.com/supersonic-hq/supersonic-agent-skills) that teach agents how to work in them.

Follow Supersonic domain terminology consistently:

- **Agent** / **connected agent** / **MCP client** (never _harness_).
- **API key**, **Task**, **Claim**, **Lease**, **Checkpoint**, **Handoff**, **Human-gated**, **Role-locked stage**.
- **Officially supported MCP clients** (canonical order): **Claude Code**, **Codex**, **Antigravity**, **Pi**, and **OpenCode** (plus **Standard MCP** custom templates).
- **Human-gate security boundary:** Never store static human-approval credentials in shell environments. Surface human-gated tasks and open browser deep-links to the web app instead.

## Engineering Standards

- **Pinned runtimes & lockfiles:** Use `.tool-versions` (`bun 1.4.5`, `nodejs 26.13.1`), Bun workspaces, and `bun install --frozen-lockfile`.
- **TypeScript:** Strict mode via `@tsconfig/strictest`, `verbatimModuleSyntax`, `tsc --noEmit`, type-aware `oxlint --type-aware --deny-warnings`, and `oxfmt --check`.
- **Tests & coverage:** Every source file under `packages/*/src` and `plugins/*/src` must have a sibling `*.test.ts(x)` file (enforced by `foundation/sibling-test`). Maintain `>= 80%` line coverage under Vitest (`@vitest/coverage-v8`).
- **HTTP & MCP testing:** Simulate HTTP and `/mcp` interactions strictly with **Mock Service Worker (MSW)** (`packages/core/src/testing/msw.ts`). Exercise real client functions and hooks; do not stub client methods.
- **Contracts & manifests:** Keep `plugins/herdr/mods/supersonic/` (`mod.json`, `main.js` checked against `types/gpui-kit.d.ts` and `herdr-app check`), `plugins/herdr/templates/*.md`, and `plugins/orca/orca-plugin.json` valid against `bun run validate:manifests` and `bun run typecheck`.
- **Lua (Rex adapter):** Format with `stylua --check plugins/rex`, lint with `luacheck plugins/rex`, typecheck with `lua-language-server` using `plugins/rex/types/rex.lua`, and cover command/status/event hooks with Lua unit tests.
- **Binaries & release mirrors:** Verify `bun build --compile` via `bun run smoke:cli`. Release tags (`v*`) publish standalone binaries and mirror thin root-manifest repositories (`herdr-supersonic`, `orca-supersonic`, `rex-supersonic`).
