# Supersonic Orca Plugin

Thin command-palette launcher for [Supersonic](https://gosupersonic.sh) in [Orca](https://github.com/stablyai/orca) (manifest format 2, zero settings, no custom sidebar).

## Commands

- **Supersonic: Open TUI** (`supersonic.openTui`): Refocuses an existing `"Supersonic"` terminal pane in the active workspace, or opens a new terminal running `supersonic tui`.
- **Supersonic: Open Web App** (`supersonic.openWeb`): Opens the active project/board (resolved from local `.supersonic/config.json` + `.supersonic/config.local.json`, falling back to `https://gosupersonic.sh/projects` on SSH/unmapped workspaces) in Orca's embedded browser via `orca open-url`.

## Install & Upgrade

```bash
supersonic setup orca --load
```

Re-running `supersonic setup orca` automatically prunes obsolete legacy sidebar files (`sidebar.html`, `sidebar.css`, `dist/sidebar.js`).
