---@class SupersonicStatus
---@field task_key? string
---@field blocked_count? integer
---@field human_gated_count? integer

local M = {}

M.version = "0.1.0"

---@param status SupersonicStatus
---@return string
function M.format_status(status)
  local parts = {}
  if status.task_key and status.task_key ~= "" then
    parts[#parts + 1] = status.task_key
  end
  if status.blocked_count and status.blocked_count > 0 then
    parts[#parts + 1] = string.format("blocked:%d", status.blocked_count)
  end
  if status.human_gated_count and status.human_gated_count > 0 then
    parts[#parts + 1] = string.format("human:%d", status.human_gated_count)
  end
  return table.concat(parts, " | ")
end

---@param api? RexApi
function M.setup(api)
  local host = api or rex
  host.register_command({
    name = "supersonic.cockpit",
    description = "Open the Supersonic TUI cockpit",
    handler = function()
      host.run({ "supersonic", "tui" })
    end,
  })

  host.on("supersonic.status", function(payload)
    host.set_status("supersonic", M.format_status(payload))
  end)
end

return M
