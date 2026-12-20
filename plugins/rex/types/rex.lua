---@meta

---@class RexCommandSpec
---@field name string
---@field description string
---@field handler fun(args?: string[])

---@class RexApi
---@field register_command fun(spec: RexCommandSpec)
---@field on fun(event: string, callback: fun(payload: table))
---@field run fun(command: string[])
---@field set_status fun(key: string, value: string)

---@type RexApi
rex = {}
