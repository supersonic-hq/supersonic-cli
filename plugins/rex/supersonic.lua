--- Root compatibility wrapper delegating to `lua/supersonic.lua`.

local source = debug.getinfo(1, "S").source
local dir = "."
if source:sub(1, 1) == "@" then
  local matched = source:sub(2):match("^(.*)[/\\][^/\\]+$")
  if matched and matched ~= "" then
    dir = matched
  end
end

local lua_path = dir .. "/lua/?.lua;" .. dir .. "/lua/?/init.lua"
if not package.path:find(lua_path, 1, true) then
  package.path = lua_path .. ";" .. package.path
end

return dofile(dir .. "/lua/supersonic.lua")
