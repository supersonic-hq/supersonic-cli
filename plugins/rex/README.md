# Supersonic Rex Plugin

Thin Lua 5.1 command-palette launcher for [Supersonic](https://gosupersonic.sh) in [Rex](https://www.superlogical.com/rex).

## Actions & Default Keybindings

- `supersonic_tui` (`ctrl+alt+s`) — **Supersonic: Open TUI**: focuses an existing `"Supersonic"` block if open, otherwise opens `supersonic tui` in a split.
- `supersonic_tui_layer` (`ctrl+alt+o`) — **Supersonic: Open TUI (Layer)**: opens `supersonic tui` in a floating layer.
- `supersonic_open_web` (`ctrl+alt+w`) — **Supersonic: Open Web App**: resolves the project/board URL via `supersonic open --print-url` and opens it with `rex open` (with OSC 8 fallback).

All keybindings can be customized or disabled (`false`) in `~/.config/rex/init.lua`:

```lua
local supersonic = require("supersonic")
supersonic.setup({
  keybindings = {
    tui = "ctrl+alt+s",
    tui_layer = "ctrl+alt+o",
    open_web = "ctrl+alt+w",
  },
})
```

## Install & Upgrade

```bash
supersonic setup rex --write-init
```

Re-running `supersonic setup rex` automatically prunes the obsolete legacy `lua/supersonic/osc.lua` file.
