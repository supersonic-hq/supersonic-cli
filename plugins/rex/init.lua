--- Entry point for `supersonic-hq/rex-supersonic` (rex-plugin-registry / awesome-rex).
--- Ensures the plugin's `lua/` directory is on `package.path` before loading `supersonic`.

local source = debug.getinfo(1, "S").source
if source:sub(1, 1) == "@" then
  local dir = source:sub(2):match("^(.*)[/\\][^/\\]+$")
  if dir and dir ~= "" then
    local lua_path = dir .. "/lua/?.lua;" .. dir .. "/lua/?/init.lua"
    if not package.path:find(lua_path, 1, true) then
      package.path = lua_path .. ";" .. package.path
    end
  end
end

return require("supersonic")
