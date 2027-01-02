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
- `~/.cache/supersonic/` (or `$SUPERSONIC_CACHE_DIR` / `$XDG_CACHE_HOME/supersonic`): Auto-update cache (`update-state.json` and `update.lock`).
- `<repo>/.supersonic/.gitignore` (committed): Ignores `config.local.json`, `runs/`, and `worktrees/`.
- `<repo>/.supersonic/config.json` (committed): Shared team project config (`project_id`, optional `board_id`, `worktree_bootstrap`, `server_url`, plus optional team defaults for `default_agent`, `custom_templates`, and `runner`).
- `<repo>/.supersonic/config.local.json` (gitignored): Personal/machine overrides merged on top of `.supersonic/config.json` (written sparsely by the TUI `C` runner setup wizard).
- `<repo>/.supersonic/runs/` (gitignored): Detached worker logs, auto-pruned to the 50 most recent logs and 7 days max age.
- Machine-wide overrides via environment variables: `SUPERSONIC_THEME` (`auto`/`dark`/`light`), `SUPERSONIC_NO_AUTO_UPDATE=1`, `SUPERSONIC_WEB_OPENER`.

### Automatic Updates & Opt-Out

Interactive `supersonic` invocations check for updates at most once every 4 hours (cached in `~/.cache/supersonic/update-state.json`), and long-running `supersonic tui` sessions re-check every 30 minutes while open:

- **Standalone binaries:** Spawn a detached background worker (via `cli-ota`) that verifies `SHA256SUMS.txt` and atomically swaps the binary in place for the next launch, falling back to a passive update notice if the install directory is unwritable or a leftover `.ota.tmp` file exists.
- **Global npm / Bun / pnpm installs:** Verified global installs run the pinned package-manager upgrade command in the background and stage the new version for the next launch (falling back to a passive `supersonic update` notice on failure or permission errors); unrecognized or third-party installs (e.g., Homebrew, Nix, project-local `node_modules`) are never auto-updated.
- **Long-running sessions (`supersonic tui`, `supersonic tui --run`):** Show passive update notices (`↑ vX.Y.Z ready · U reload`) and never auto-restart mid-session. Press `U` in the TUI to reload cleanly into the staged update while leaving detached headless runner workers running.
- **Machine-mode & opt-out:** Automatic checks are always skipped on `supersonic mcp`, `--json` output, `CI=1`/`true`, non-TTY shells, local dev checkouts, `npx`/`bunx` runs, and unrecognized install channels. Disable automatic checks explicitly with `SUPERSONIC_NO_AUTO_UPDATE=1` (manual `supersonic update` always works).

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
