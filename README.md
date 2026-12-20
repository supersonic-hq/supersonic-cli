# supersonic-plugins

Supersonic CLI, TUI cockpit, autonomous queue runner, and official plugins for **Herdr**, **Orca**, and **Rex**.

## Workspace Layout

- `packages/core` (`@supersonic/core`) — Shared configuration schemas, MCP HTTP/SEP-3415 client primitives, manifest validators, and shared MSW test harness.
- `packages/cli` (`@supersonic/cli`) — Standalone `supersonic` CLI entrypoint compiled via `bun build --compile`.
- `plugins/herdr` (`@supersonic/plugin-herdr`) — Real `herdr-app` GPUI mod (`mods/supersonic/`), `herdr-core` (`hc`) agent templates (`templates/`), and `hc`/`herdr-app` host adapter.
- `plugins/orca` (`@supersonic/plugin-orca`) — Orca v2 plugin manifest (`orca-plugin.json`), sidebar UI, and worker adapter (mirrored to `supersonic-hq/orca-supersonic` on release).
- `plugins/rex` (`@supersonic/plugin-rex`) — Rex Lua plugin (`supersonic.lua`), `rex-types` annotations, and Lua unit tests (mirrored to `supersonic-hq/rex-supersonic` on release).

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
