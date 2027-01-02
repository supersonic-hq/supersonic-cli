# Supersonic CLI

This monorepo contains the shared `supersonic` CLI/engine and official host plugins for **Herdr**, **Orca**, and **Rex**.

## Product Pillars & Terminology

Supersonic has three product pillars:

1. The web app (`https://gosupersonic.sh`) where people manage projects and approve human-gated tasks.
2. The backend and MCP interface (`/mcp`, including SEP-3415 MCP Events) through which agents and plugins access projects.
3. The [official agent skills](https://github.com/supersonic-hq/supersonic-agent-skills) that teach agents how to work in them.

Follow Supersonic domain terminology consistently:

- **Agent** / **connected agent** / **MCP client** (never _harness_).
- **API key**, **Task**, **Claim**, **Lease**, **Checkpoint**, **Handoff**, **Human-gated**, **Role-locked stage**.
- **Officially supported MCP clients** (canonical order): **Claude Code**, **Codex**, **Antigravity**, **Pi**, **OpenCode**, and **Grok CLI** (plus **Standard MCP** custom templates).
- **Human-gate security boundary:** Never store static human-approval credentials in shell environments. Surface human-gated tasks and open browser deep-links to the web app instead.

## Third-Party & Plugin Integrations

Before designing, implementing, reviewing, or documenting any plugin or third-party host integration, verify against the **upstream official docs and primary contracts** (official JSON schemas, vendored `.d.ts`/`.lua` type definitions, upstream reference examples, or live installed CLI `--help` output) and pin those primary sources in the brief and task. Never build from web-search summaries or memory, never hand-author fake upstream type stubs or mirror manifest validators that produce false-green CI, and never publish install commands, repositories, or release binaries in public docs until those artifacts exist and are verified live.

Pinned host contracts:

- **Herdr (`herdr-app` + `hc` / `herdr-core`, topic `herdr-mod`):** Installed `~/.config/herdr-app/{AGENTS.md,herdr.d.ts,gpui-kit.d.ts}`, `hc --help`, `herdr-app check <mod folder>`. Real mods live under `mods/<name>/` (`main.js`, optional `mod.json`, plus `RECIPE.md` + `preview.png` for `herdr.dev/mods`). There is no `herdr-plugin.toml`.
- **Orca (`orca-plugin.json` format 2, topic `orca-plugin`):** Vendored upstream `stablyai/orca@792687b82184aa97f2b55ad7f63d5025ff852097` [`packages/core/schemas/orca-plugin.v2.schema.json`](./packages/core/schemas/orca-plugin.v2.schema.json) (`manifestVersion: 2`, `execution: "trusted-worker"`, `engines.orca`, `main`, `contributes`, `capabilities`) and `orca plugin validate`.
- **Rex (Lua 5.1, topic `rex-plugin`):** Vendored `destinio/rex-types@377a6893cda7fb446d187744c5031860ca734059` (`types/rex.lua`, `types/rex.api.lua`) and the official Rex Lua API reference.

## Engineering Standards

- **Pinned runtimes & lockfiles:** Use `.tool-versions` (`bun 1.4.5`, `nodejs 26.13.1`), Bun workspaces, and `bun install --frozen-lockfile`.
- **TypeScript:** Strict mode via `@tsconfig/strictest`, `verbatimModuleSyntax`, `tsc --noEmit`, type-aware `oxlint --type-aware --deny-warnings`, and `oxfmt --check`.
- **Max file size (1,200 LOC):** Authored non-test source files under `packages/`, `plugins/`, `scripts/`, `tools/`, and `docker/` must stay at or below **1,200 physical lines**, enforced by `bun run lint:loc` (`scripts/check-file-loc.mjs`, wired into `bun run lint`) with no inline disable comments or permanent exemptions. Existing oversized files are locked in `scripts/file-loc-baseline.json` under a strict ratchet; whenever a baselined file shrinks, drops to `<= 1,200` lines, or is removed, run `bun run lint:loc:tighten` and commit the updated baseline.
- **Tests & coverage:** Every source file under `packages/*/src` and `plugins/*/src` must have a sibling `*.test.ts(x)` file (enforced by `foundation/sibling-test`). Maintain `>= 80%` line coverage under Vitest (`@vitest/coverage-v8`).
- **HTTP, `/mcp` & SEP-3415 network testing (strict MSW):** Simulate **all** HTTP, `/mcp`, and SEP-3415 SSE/poll network interactions strictly with **Mock Service Worker (MSW)** (`packages/core/src/testing/msw.ts`). Exercise the real `McpClient`, `subscribeSep3415Events`, and HTTP client functions end-to-end; never stub `fetch`, `McpClient`, or client methods.
- **Stateful lifecycle testing:** Any change to `runner.ts`, `runner-state.ts`, leases, handoffs, blockers, prerequisites, or sync state machines **must** include stateful MSW lifecycle tests using the in-memory `FakeBoard` harness (`packages/core/src/testing/fake-board.ts`)—not flat static mocks—covering multi-step transitions, delayed worker exits, and SEP-3415 `task.claimable` delivery.
- **Manifests & host contracts:** Validate migrated Herdr mods and Orca v2 manifests against real upstream contracts via `bun run validate:manifests` (`--strict` fails if any plugin is still pending migration). Never add fictional host schemas to `packages/core/src/manifests.ts`.
- **Real-host Docker verification:** Run `bun run verify:docker` (or `verify:docker:herdr`, `verify:docker:orca`, `verify:docker:rex`, `verify:docker:cli`, or `./scripts/verify-plugins-docker.sh [all|herdr|orca|rex|cli]`) to verify plugins and the compiled Linux `supersonic` binary inside `docker/plugins-verify.Dockerfile` against real pinned upstream Linux binaries (`herdr-app check` + `hc`, `orca plugin validate`/`check` + upstream JSON Schema, `rex server start` + `rex do` + `rex.api.lua`) and a local mock `/mcp` server.
- **Lua (Rex adapter):** Format with `stylua --check plugins/rex`, lint with `luacheck plugins/rex`, typecheck with `lua-language-server` using real vendored `destinio/rex-types`, and cover real `rex` API hooks with Lua unit tests.
- **Binaries & release mirrors:** Verify `bun build --compile` via `bun run smoke:cli`. Release tags (`v*`) publish standalone binaries to GitHub Releases and mirror thin repositories (`herdr-supersonic` with topic `herdr-mod`, `orca-supersonic` with topic `orca-plugin`, `rex-supersonic` with topic `rex-plugin`). Only document release download URLs or mirror repos in public docs after they are published and verified live.

## TUI (`@earendil-works/pi-tui`)

All interactive TUI work in `packages/core` and `packages/cli` uses **`@earendil-works/pi-tui`** (MIT, pure ESM TypeScript, `engines.node: ">=22.19.0"`):

- **Primary contract:** Always inspect the installed `packages/core/node_modules/@earendil-works/pi-tui/dist/*.d.ts` and `README.md` before designing or editing TUI components — never assume APIs from memory.
- **Renderer & lifecycle:** Use `TuiAltScreen` + `ProcessTerminal` (or `StreamTerminal` for custom/test streams) for CSI 2026 synchronized output (`\x1b[?2026h`…`\x1b[?2026l`) and differential row updates. Never emit full-screen `\x1b[2J` wipes on redraws. Use `tui.stop({ preserveScreen: true })` when suspending for interactive prompts (such as the inline runner wizard) or exiting cleanly.
- **Components & caching:** Compose small `Component`s (`render(width): readonly string[]` + `invalidate()`) with `(state, width)` line caching so containers reuse unchanged child outputs by reference. Every rendered line must stay within `width` visible columns.
- **Built-in primitives first:** Prefer `@earendil-works/pi-tui` primitives (`Markdown`, `ScrollView`, `SelectList`, `Input`, `VStack`/`HStack`/`Box`, `visibleWidth`, `truncateToWidth`, `wrapTextWithAnsi`) over custom ANSI/string width math.
- **Focus & keybindings:** Route keyboard input via `tui.setFocus(...)` and centralized `matchesKey` / `Key` / `decodePrintableKey` tables (supporting both Kitty keyboard protocol and legacy VT sequences).
- **Testing & debugging:** Test components deterministically via `render(width)` across `60`, `90`, and `140` columns plus `NO_COLOR` (`color: 'none'`). Set `PI_TUI_WRITE_LOG=/path/to/tui.log` to inspect raw ANSI output streams during debugging.
