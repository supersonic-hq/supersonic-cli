# supersonic-cli

Shared `supersonic` CLI, TUI cockpit, autonomous queue runner, and official host plugins for **Herdr**, **Orca**, and **Rex**.

Supersonic has three product pillars:

1. **Web app:** Manage projects, boards, documents, and human-gated approvals at [gosupersonic.sh](https://gosupersonic.sh).
2. **Backend & MCP (`/mcp`):** Remote MCP endpoint with SEP-3415 MCP Events (`events/list`, `events/poll`, `events/stream`, `events/subscribe`, `events/unsubscribe`).
3. **Official agent skills:** Install the [supersonic-agent-skills](https://github.com/supersonic-hq/supersonic-agent-skills) workflow so connected agents follow Supersonic's claim/checkpoint/handoff lifecycle.

## Install the `supersonic` CLI

Install `@supersonic-hq/cli` globally with npm or Bun (requires Node.js `>= 20` or Bun):

```bash
npm install -g @supersonic-hq/cli
# or:
bun add -g @supersonic-hq/cli

supersonic --version
```

Or build the standalone compiled binary from source using the pinned Bun runtime in `.tool-versions` (`bun 1.4.5`):

```bash
git clone https://github.com/supersonic-hq/supersonic-cli.git
cd supersonic-cli
bun install --frozen-lockfile
bun run build:cli
install -m 755 dist/supersonic ~/.local/bin/supersonic
supersonic --version
```

Make sure `~/.local/bin` is on your `PATH`, then sign in and check your setup:

```bash
# Interactive browser OAuth (or automatically switches to RFC 8628 device flow over SSH/headless)
supersonic login

# Or authenticate explicitly with device code flow or an API key
supersonic login --device
supersonic login --api-key-stdin < ~/.supersonic-api-key

# Configure coding agents (claude-code, codex, antigravity, pi, opencode, grok), Remote HTTP MCP, and official skills
supersonic agent setup

# Inspect auth, .supersonic/config.json project config, and detected MCP clients
supersonic status

# Open the live task cockpit
supersonic tui

# Start the autonomous queue runner immediately
supersonic tui --run

# Check for or install CLI updates
supersonic update --check
supersonic update
```

### Configuration, Credentials & Cache Layout

- `~/.config/supersonic/credentials.json` (`0600`): Multi-server authentication credentials keyed by normalized `server_url` (logging into localhost or staging never overwrites a `https://gosupersonic.sh` login).
- `~/.cache/supersonic/` (or `$SUPERSONIC_CACHE_DIR` / `$XDG_CACHE_HOME/supersonic`): Auto-update cache (`cli-ota/` session leases & `result.json`, plus `update-state.json` for skills drift).
- `<repo>/.supersonic/.gitignore` (committed): Ignores `config.local.json`, `runs/`, and `worktrees/`.
- `<repo>/.supersonic/config.json` (committed): Shared team project config (`project_id`, optional `board_id`, `worktree_bootstrap`, `server_url`, plus optional team defaults for `default_agent`, `custom_templates`, and `runner`).
- `<repo>/.supersonic/config.local.json` (gitignored): Personal/machine overrides merged on top of `.supersonic/config.json` (written sparsely by the TUI `C` runner setup wizard).
- `<repo>/.supersonic/runs/` (gitignored): Detached worker logs, auto-pruned to the 50 most recent logs and 7 days max age.
- Machine-wide overrides via environment variables: `SUPERSONIC_THEME` (`auto`/`dark`/`light`), `SUPERSONIC_NO_AUTO_UPDATE=1`, `CLI_OTA_DISABLE=1`, `SUPERSONIC_WEB_OPENER`.

### Automatic Updates & Opt-Out

Every `supersonic` invocation enters `cli-ota` `autoUpdate()` before command dispatch to register an active session under `~/.cache/supersonic/cli-ota/`. Interactive invocations schedule background checks at most once every 4 hours, and long-running `supersonic tui` sessions re-check every 30 minutes while open:

- **Standalone binaries:** A session-coordinated `cli-ota` background worker downloads the latest release, verifies `SHA256SUMS.txt` and its pinned Ed25519 signature (`SHA256SUMS.txt.sig`), smoke-checks the staged executable with `--version`, waits for active sessions to exit, keeps a `<binaryPath>.ota.bak` backup, and atomically replaces the binary in place. Launches during the final commit window exit cleanly (`CLI_OTA_BUSY`) asking you to retry.
- **Global npm / Bun / pnpm installs:** Verified global installs opt into `cli-ota` `allowPackageManager: true` to run the pinned global package-manager upgrade once active sessions exit; unrecognized or third-party installs (e.g., Homebrew, Nix, mise/asdf shims, project-local `node_modules`) are classified as `unknown` and never auto-updated.
- **Long-running sessions (`supersonic tui`, `supersonic tui --run`):** Show passive update notices (`↑ vX.Y.Z ready · U reload` when already installed, or `↑ vX.Y.Z · U update` when available while open) and never auto-restart mid-session. Press `U` in the TUI to reload immediately (or apply and reload) while leaving detached headless runner workers running.
- **Machine-mode & opt-out:** Quiet and machine invocations (`supersonic mcp`, `supersonic update`, `--json`, `--help`, `--version`, `CI=1`, `CLI_OTA_DISABLE=1`, `SUPERSONIC_NO_AUTO_UPDATE=1`, non-TTY shells) still register their session lease with `enabled: false` without scheduling new update work (manual `supersonic update` always works).

## Workspace Layout

- `packages/core` (`@supersonic/core`) — Shared configuration schemas, OAuth/API-key auth, MCP HTTP + SEP-3415 client (with graceful polling fallback), worktree manager, TUI state/renderer, queue runner, upstream manifest/mod validators (with vendored `orca-plugin.v2.schema.json`), and MSW test harness.
- `packages/cli` (`@supersonic/cli`) — Standalone `supersonic` CLI entrypoint compiled via `bun build --compile`.
- `plugins/herdr` (`@supersonic/plugin-herdr`) — Herdr `herdr-app` mod and `hc` (`herdr-core`) adapter (mirrored to `supersonic-hq/herdr-supersonic` with topic `herdr-mod` on release).
- `plugins/orca` (`@supersonic/plugin-orca`) — Orca format-2 plugin (`orca-plugin.json`) and trusted worker/panel adapter (mirrored to `supersonic-hq/orca-supersonic` with topic `orca-plugin` on release).
- `plugins/rex` (`@supersonic/plugin-rex`) — Rex Lua 5.1 plugin module, vendored `destinio/rex-types`, and Lua unit tests (mirrored to `supersonic-hq/rex-supersonic` with topic `rex-plugin` on release).

## Development & Verification

Use the pinned runtimes in `.tool-versions` (`bun 1.4.5`, `nodejs 26.13.1`):

```bash
bun install --frozen-lockfile
bun run format:check
bun run lint
bun run test:lint
bun run typecheck
bun run test:coverage
bun run smoke:cli
```

### Lua checks (Rex plugin)

```bash
bun run lua:format:check
bun run lua:lint
bun run lua:typecheck
bun run lua:test
```

### Real-host Docker verification (CLI, Herdr, Orca, Rex)

Verify the compiled Linux `supersonic` binary and all three plugins against pinned, SHA-256-verified upstream Linux host binaries (`herdr-app` + `hc`, `orca`, `rex`, plus `xvfb` + Mesa Lavapipe Vulkan and a local mock `/mcp` server — no production credentials needed) on `linux/amd64` or `linux/arm64`:

```bash
# Run all real-host checks (CLI + Herdr + Orca + Rex)
bun run verify:docker

# Or run a single target quickly (cached Docker layers + Bun cache volume)
bun run verify:docker:cli
bun run verify:docker:herdr
bun run verify:docker:orca
bun run verify:docker:rex

# Direct script usage (supports --platform, --rebuild, --skip-build)
./scripts/verify-plugins-docker.sh [all|herdr|orca|rex|cli]
```

## Automated Releases

Merges to `main` are released automatically by [`.github/workflows/release.yml`](./.github/workflows/release.yml) once the `CI` workflow succeeds:

1. `prepare-release` computes the next semver version from conventional commits since the latest `v*` tag (`BREAKING CHANGE` / `!:` → major, `feat:` → minor, `fix:` / other releasable changes → patch, never lower than `packages/cli/package.json`), skips docs-only or `chore(release):` / `[skip ci]` commits, checks tag and npm idempotency, syncs all workspace/plugin manifests via `bun run tools/release-version.ts sync <version>`, and pushes `chore(release): vX.Y.Z [skip ci]` + tag `vX.Y.Z` to `main`.
2. Downstream jobs run in the same workflow on the bumped `release_sha`: `build-binaries` → `publish-release` → `mirror-plugins` + `publish-npm` (using npm OIDC Trusted Publishing bound to `.github/workflows/release.yml`).
3. Manual `v*` tag pushes and `workflow_dispatch` runs continue to work directly.

> **Branch protection / rulesets note:** `main` currently has no branch protection or repository rulesets enabled, so `github-actions[bot]` can push the release bump commit and tag with `GITHUB_TOKEN`. If a branch protection rule or repository ruleset is added to `main` later, grant `github-actions[bot]` (or a dedicated release GitHub App) bypass permission for pushing release commits and `v*` tags.
