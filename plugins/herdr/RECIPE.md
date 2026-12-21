# Supersonic

Declarative `mod.json` command-palette launcher for [Supersonic](https://gosupersonic.sh) in Herdr.

## What you see

No docked panel or sidebar (`"place": "none"`). Opening the Herdr command palette exposes three entries under the **Supersonic** group:

- **Supersonic: Open TUI** — opens `supersonic tui` in a right split pane named `"Supersonic"`.
- **Supersonic: Open TUI Tab** — opens `supersonic tui` in a new tab named `"Supersonic"`.
- **Supersonic: Open Web App** — runs `supersonic open` in a right split pane to open the active project/board in the browser.

## Built from

- `mods/supersonic/mod.json` only (zero JavaScript, zero vendored type stubs).
- Uses Herdr's built-in `terminal.open` and `tab.new` commands.

## Done when

- `mod.json` validates against `HerdrModJsonSchema` with `"place": "none"` and all three palette entries.
- Running `supersonic setup herdr` installs `mods/supersonic/mod.json`, prunes any legacy `main.js` / `gpui-kit.d.ts`, and binds or migrates `keys.json` to `terminal.open` (`supersonic tui`).
