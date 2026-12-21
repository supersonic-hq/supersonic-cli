--- Unit tests for plugins/rex/lua/supersonic.lua

local source = debug.getinfo(1, "S").source
local test_dir = "."
if source:sub(1, 1) == "@" then
  test_dir = source:sub(2):match("^(.*)[/\\][^/\\]+$") or "."
end
package.path = test_dir .. "/../lua/?.lua;" .. test_dir .. "/../lua/?/init.lua;" .. package.path

local passed = 0
local failed = 0

local function test(name, fn)
  local ok, err = pcall(fn)
  if ok then
    passed = passed + 1
    print("PASS: " .. name)
  else
    failed = failed + 1
    print("FAIL: " .. name .. " -> " .. tostring(err))
  end
end

local function make_mock_rex(opts)
  opts = opts or {}
  local actions = {}
  local bindings = {}
  local calls = {}
  local logs = {}

  local records = {
    actions = actions,
    bindings = bindings,
    calls = calls,
    logs = logs,
  }
  local mock = {
    action = function(spec)
      actions[spec.name] = spec
    end,
    bind = function(key, action_name)
      bindings[key] = action_name
    end,
    log = function(level, message)
      logs[#logs + 1] = { level = level, message = message }
    end,
    layout = {
      block = function(spec)
        return { block = spec }
      end,
    },
    session = {
      view = function(args)
        calls[#calls + 1] = { method = "session.view", args = args }
        return opts.view or { windows = {} }
      end,
      focus_block = function(args)
        calls[#calls + 1] = { method = "session.focus_block", args = args }
        return { revision = 2 }, nil
      end,
      new_split = function(args)
        calls[#calls + 1] = { method = "session.new_split", args = args }
        return { block_ids = { "blk-split" }, revision = 3 }, nil
      end,
      new_layer = function(args)
        calls[#calls + 1] = { method = "session.new_layer", args = args }
        return { block_ids = { "blk-layer" }, layer_id = "layer-1", revision = 4 }, nil
      end,
    },
    exec = function(argv, exec_opts)
      calls[#calls + 1] = { method = "exec", argv = argv, opts = exec_opts }
      if opts.exec_handler then
        return opts.exec_handler(argv, exec_opts)
      end
      return { ok = true, code = 0, stdout = "", stderr = "" }
    end,
  }
  ---@cast mock rex
  return mock, records
end

local supersonic = require("supersonic")

test("setup registers only the three thin launcher actions and default keybindings", function()
  local mock, records = make_mock_rex()
  rex = mock

  local res = supersonic.setup()
  assert(type(res) == "table", "setup must return a table")
  assert(records.actions.supersonic_tui ~= nil, "missing supersonic_tui action")
  assert(records.actions.supersonic_tui_layer ~= nil, "missing supersonic_tui_layer action")
  assert(records.actions.supersonic_open_web ~= nil, "missing supersonic_open_web action")

  local count = 0
  for _ in pairs(records.actions) do
    count = count + 1
  end
  assert(count == 3, "expected exactly 3 actions, got " .. tostring(count))

  assert(records.bindings["ctrl+alt+s"] == "supersonic_tui")
  assert(records.bindings["ctrl+alt+o"] == "supersonic_tui_layer")
  assert(records.bindings["ctrl+alt+w"] == "supersonic_open_web")
end)

test("setup allows customizing and disabling keybindings with false", function()
  local mock, records = make_mock_rex()
  rex = mock

  supersonic.setup({
    keybindings = {
      tui = "cmd+shift+s",
      tui_layer = false,
      open_web = false,
    },
  })

  assert(records.bindings["cmd+shift+s"] == "supersonic_tui")
  assert(records.bindings["ctrl+alt+s"] == nil)
  assert(records.bindings["ctrl+alt+o"] == nil)
  assert(records.bindings["ctrl+alt+w"] == nil)
end)

test("supersonic_tui refocuses an existing Supersonic block instead of duplicating", function()
  local mock, records = make_mock_rex({
    view = {
      windows = {
        {
          window_id = "win-1",
          layers = {
            {
              blocks = {
                { block_id = "blk-shell", label = "zsh" },
                { block_id = "blk-tui", label = "Supersonic" },
              },
            },
          },
        },
      },
    },
  })
  rex = mock
  supersonic.setup()

  local result = records.actions.supersonic_tui.run({ session_id = "sess-1" }, {})
  assert(result.ok == true)
  assert(result.action == "focused")
  assert(result.block_id == "blk-tui")
  assert(records.calls[2].method == "session.focus_block")
  assert(records.calls[2].args.block_id == "blk-tui")
end)

test("supersonic_tui opens a split when no Supersonic block exists", function()
  local mock, records = make_mock_rex()
  rex = mock
  supersonic.setup({ supersonic_bin = "/usr/local/bin/supersonic" })

  local result = records.actions.supersonic_tui.run({ session_id = "sess-1" }, {})
  assert(result.ok == true)
  assert(result.action == "opened")
  assert(result.placement == "split")
  assert(records.calls[2].method == "session.new_split")
  assert(records.calls[2].args.layout.block.label == "Supersonic")
  assert(records.calls[2].args.layout.block.options.command[1] == "/usr/local/bin/supersonic")
  assert(records.calls[2].args.layout.block.options.command[2] == "tui")
end)

test("supersonic_tui_layer opens a floating layer", function()
  local mock, records = make_mock_rex()
  rex = mock
  supersonic.setup()

  local result = records.actions.supersonic_tui_layer.run({ session_id = "sess-1" }, {})
  assert(result.ok == true)
  assert(result.action == "opened")
  assert(result.placement == "layer")
  assert(records.calls[1].method == "session.new_layer")
end)

test("supersonic_open_web prints url and opens via rex open", function()
  local mock, records = make_mock_rex({
    exec_handler = function(argv)
      if argv[2] == "open" and argv[3] == "--print-url" then
        return { ok = true, code = 0, stdout = "https://gosupersonic.sh/projects/p1/boards/b1\n" }
      end
      if argv[1] == "rex" and argv[2] == "open" then
        return { ok = true, code = 0, stdout = "" }
      end
      return { ok = false, code = 1, stdout = "" }
    end,
  })
  rex = mock
  supersonic.setup()

  local result = records.actions.supersonic_open_web.run({}, {})
  assert(result.ok == true)
  assert(result.method == "rex_open")
  assert(result.url == "https://gosupersonic.sh/projects/p1/boards/b1")
end)

test("supersonic_open_web falls back to projects URL and OSC 8 when rex open fails", function()
  local mock, records = make_mock_rex({
    exec_handler = function()
      return { ok = false, code = 1, stdout = "", stderr = "unavailable" }
    end,
  })
  rex = mock
  supersonic.setup({ server_url = "https://gosupersonic.sh" })

  local result = records.actions.supersonic_open_web.run({}, {})
  assert(result.ok == false)
  assert(result.method == "osc8_fallback")
  assert(result.url == "https://gosupersonic.sh/projects")
  assert(type(result.fallback) == "string")
  assert(result.fallback:find("gosupersonic.sh/projects", 1, true) ~= nil)
  assert(#records.logs == 1)
end)

print(string.format("\nSummary: %d passed, %d failed", passed, failed))
if failed > 0 then
  os.exit(1)
end
