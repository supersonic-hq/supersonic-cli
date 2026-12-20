package.path = "plugins/rex/?.lua;" .. package.path

local supersonic = require("supersonic")

local function assert_eq(actual, expected, label)
  if actual ~= expected then
    error(string.format("%s: expected %q, got %q", label, tostring(expected), tostring(actual)))
  end
end

-- Test status formatting
assert_eq(
  supersonic.format_status({ task_key = "ENG-132", blocked_count = 1, human_gated_count = 2 }),
  "ENG-132 | blocked:1 | human:2",
  "formats full status badge"
)
assert_eq(supersonic.format_status({}), "", "formats empty status badge")

-- Test setup registers command and status event hook
local registered_commands = {}
local registered_events = {}
local executed = {}
local statuses = {}

local mock_rex = {
  register_command = function(spec)
    registered_commands[spec.name] = spec
  end,
  on = function(event, cb)
    registered_events[event] = cb
  end,
  run = function(cmd)
    executed[#executed + 1] = table.concat(cmd, " ")
  end,
  set_status = function(key, value)
    statuses[key] = value
  end,
}

supersonic.setup(mock_rex)

assert(registered_commands["supersonic.cockpit"] ~= nil, "registers cockpit command")
registered_commands["supersonic.cockpit"].handler()
assert_eq(executed[1], "supersonic tui", "cockpit command launches supersonic tui")

assert(registered_events["supersonic.status"] ~= nil, "registers status event hook")
registered_events["supersonic.status"]({ task_key = "ENG-132", human_gated_count = 1 })
assert_eq(statuses["supersonic"], "ENG-132 | human:1", "status hook updates host status")

print("Lua tests passed: supersonic.lua")
