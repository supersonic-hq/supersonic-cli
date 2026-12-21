# Supersonic Herdr Mod

Pure `mod.json` command-palette launcher for [Supersonic](https://gosupersonic.sh) in [Herdr](https://herdr.dev) (`place: "none"`, zero JavaScript, zero custom sidebar).

## Palette Commands

- **Supersonic: Open TUI** — opens `supersonic tui` in a right split (`terminal.open`).
- **Supersonic: Open TUI Tab** — opens `supersonic tui` in a new tab (`tab.new`).
- **Supersonic: Open Web App** — opens the active Supersonic project/board in your browser (`supersonic open`).

## Install & Upgrade

```bash
supersonic setup herdr
```

Re-running `supersonic setup herdr` automatically prunes legacy `main.js` / `gpui-kit.d.ts` files and migrates legacy `keys.json` shortcuts from `mod.open:supersonic` to `terminal.open` (`Supersonic: Open TUI`).
