--- Thin command-palette launcher for Supersonic in Rex (Lua 5.1).
--- Exposes `supersonic_tui`, `supersonic_tui_layer`, and `supersonic_open_web`.

---@class SupersonicKeybindings
---@field tui? string | false
---@field tui_layer? string | false
---@field open_web? string | false

---@class SupersonicConfig
---@field supersonic_bin? string
---@field rex_bin? string
---@field split_direction? "horizontal" | "vertical"
---@field split_side? "before" | "after"
---@field layer_bounds? number[]
---@field server_url? string
---@field cwd? string
---@field keybindings? SupersonicKeybindings

local M = {}

M.BLOCK_LABEL = "Supersonic"
M.DEFAULT_SERVER_URL = "https://gosupersonic.sh"
M.DEFAULT_LAYER_BOUNDS = { 0.08, 0.08, 0.84, 0.84 }
M.DEFAULT_KEYBINDINGS = {
  tui = "ctrl+alt+s",
  tui_layer = "ctrl+alt+o",
  open_web = "ctrl+alt+w",
}

---@class SupersonicRuntimeState
---@field supersonic_bin string
---@field rex_bin string
---@field split_direction "horizontal" | "vertical"
---@field split_side "before" | "after"
---@field layer_bounds number[]
---@field server_url string
---@field cwd string | nil

---@type SupersonicRuntimeState
local state = {
  supersonic_bin = "supersonic",
  rex_bin = "rex",
  split_direction = "horizontal",
  split_side = "after",
  layer_bounds = M.DEFAULT_LAYER_BOUNDS,
  server_url = M.DEFAULT_SERVER_URL,
  cwd = nil,
}

---@param value string | nil
---@return string
local function trim(value)
  if type(value) ~= "string" then
    return ""
  end
  return (value:gsub("^%s+", ""):gsub("%s+$", ""))
end

---@param url string
---@return string
local function format_osc8(url)
  return "\27]8;;" .. url .. "\27\\" .. url .. "\27]8;;\27\\"
end

---@param session_id string | nil
---@return string | nil
function M.find_tui_block(session_id)
  if not (rex and rex.session and type(rex.session.view) == "function") then
    return nil
  end
  local view = rex.session.view(session_id and { session_id = session_id } or {})
  if type(view) ~= "table" or type(view.windows) ~= "table" then
    return nil
  end
  local target = M.BLOCK_LABEL:lower()
  for _, win in ipairs(view.windows) do
    for _, layer in ipairs(win.layers or {}) do
      for _, block in ipairs(layer.blocks or {}) do
        if type(block.label) == "string" and block.label:lower() == target and block.block_id then
          return block.block_id
        end
      end
    end
  end
  return nil
end

---@param ctx? rex.Ctx
---@param placement? "split" | "layer"
---@return table
function M.open_tui(ctx, placement)
  local mode = placement or "split"
  local session_id = ctx and ctx.session_id or nil

  if mode ~= "layer" then
    local existing_id = M.find_tui_block(session_id)
    if existing_id then
      local _, err = rex.session.focus_block({
        session_id = session_id,
        block_id = existing_id,
      })
      return { ok = err == nil, action = "focused", block_id = existing_id, err = err }
    end
  end

  local term_opts = { command = { state.supersonic_bin, "tui" } }
  if state.cwd then
    term_opts.cwd = state.cwd
  end
  local layout = rex.layout.block({
    flavor = "com.superlogical.terminal.shell",
    label = M.BLOCK_LABEL,
    options = term_opts,
  })

  local res, err
  if mode == "layer" then
    res, err = rex.session.new_layer({
      session_id = session_id,
      bounds = state.layer_bounds,
      focus = true,
      layout = layout,
    })
  else
    res, err = rex.session.new_split({
      session_id = session_id,
      direction = state.split_direction,
      side = state.split_side,
      focus = true,
      layout = layout,
    })
  end

  return { ok = res ~= nil, action = "opened", placement = mode, result = res, err = err }
end

---@param _ctx? rex.Ctx
---@return table
function M.open_web(_ctx)
  local exec_opts = state.cwd and { cwd = state.cwd } or nil
  local url = ""
  local print_res = rex.exec({ state.supersonic_bin, "open", "--print-url" }, exec_opts)
  if type(print_res) == "table" and print_res.ok then
    local candidate = trim(print_res.stdout)
    if candidate:match("^https?://") then
      url = candidate
    end
  end
  if url == "" then
    url = state.server_url:gsub("/+$", "") .. "/projects"
  end

  local open_res = rex.exec({ state.rex_bin, "open", url })
  if type(open_res) == "table" and open_res.ok then
    return { ok = true, method = "rex_open", url = url }
  end

  local osc8 = format_osc8(url)
  if rex and type(rex.log) == "function" then
    rex.log("info", "Open Supersonic Web App: " .. osc8)
  end
  return { ok = false, method = "osc8_fallback", url = url, fallback = osc8 }
end

---@param opts? SupersonicConfig
---@return table
function M.setup(opts)
  opts = opts or {}
  state.supersonic_bin = opts.supersonic_bin or "supersonic"
  state.rex_bin = opts.rex_bin or "rex"
  state.split_direction = opts.split_direction or "horizontal"
  state.split_side = opts.split_side or "after"
  state.layer_bounds = opts.layer_bounds or M.DEFAULT_LAYER_BOUNDS
  state.server_url = opts.server_url or M.DEFAULT_SERVER_URL
  state.cwd = opts.cwd

  local actions = {
    {
      name = "supersonic_tui",
      title = "Supersonic: Open TUI",
      keywords = "board tasks tui cockpit workers runner supersonic",
      run = function(ctx)
        return M.open_tui(ctx, "split")
      end,
    },
    {
      name = "supersonic_tui_layer",
      title = "Supersonic: Open TUI (Layer)",
      keywords = "board tasks tui layer overlay floating supersonic",
      run = function(ctx)
        return M.open_tui(ctx, "layer")
      end,
    },
    {
      name = "supersonic_open_web",
      title = "Supersonic: Open Web App",
      keywords = "web app browser board open link supersonic",
      run = function(ctx)
        return M.open_web(ctx)
      end,
    },
  }

  for _, spec in ipairs(actions) do
    rex.action({
      name = spec.name,
      title = spec.title,
      category = "Supersonic",
      keywords = spec.keywords,
      run = spec.run,
    })
  end

  local kb = opts.keybindings or {}
  local resolved_bindings = {}
  local key_map = {
    { key = "tui", action = "supersonic_tui" },
    { key = "tui_layer", action = "supersonic_tui_layer" },
    { key = "open_web", action = "supersonic_open_web" },
  }
  for _, entry in ipairs(key_map) do
    local binding = kb[entry.key]
    if binding == nil then
      binding = M.DEFAULT_KEYBINDINGS[entry.key]
    end
    if type(binding) == "string" and binding ~= "" then
      rex.bind(binding, entry.action)
      resolved_bindings[entry.key] = binding
    end
  end

  return {
    config = state,
    bindings = resolved_bindings,
  }
end

return M
