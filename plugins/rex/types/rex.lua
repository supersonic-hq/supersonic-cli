---@meta

---@alias RexPlacement "split" | "overlay" | "tab" | "window"
---@alias RexNotifyLevel "info" | "warn" | "error"
---@alias RexOsc7501State "idle" | "working" | "blocked" | "done" | "error"

---@class RexCommandSpec
---@field name string
---@field description string
---@field handler fun(args?: string[])

---@class RexKeybindOpts
---@field mode? string
---@field args? string[]
---@field direction? string

---@class RexRemoteContext
---@field server? string
---@field host? string
---@field remote? string | boolean
---@field session_id? string
---@field cwd? string

---@class RexRunOpts
---@field cwd? string
---@field env? table<string, string>
---@field placement? RexPlacement
---@field title? string
---@field direction? string
---@field pane_id? string
---@field tab_id? string
---@field resume_id? string
---@field server? string
---@field remote? string | boolean
---@field session_id? string

---@class RexPaneHandle
---@field id string
---@field tab_id? string
---@field title? string
---@field cwd? string
---@field pid? integer
---@field server? string
---@field remote? string | boolean
---@field session_id? string

---@class RexApi
---@field open_url? fun(url: string): boolean?
---@field get_active_context? fun(): RexRemoteContext?
---@field write_output? fun(text: string)
rex = {}

---@param spec RexCommandSpec
function rex.register_command(spec) end

---@param key string
---@param action string
---@param opts? RexKeybindOpts
function rex.bind(key, action, opts) end

---@param event string
---@param callback fun(payload: table)
function rex.on(event, callback) end

---@param command string[]
---@param opts? RexRunOpts
---@return RexPaneHandle?
function rex.run(command, opts) end

---@param key string
---@param value string
function rex.set_status(key, value) end

---@param pane_id string
---@param value string
function rex.set_pane_status(pane_id, value) end

---@param tab_id string
---@param value string
function rex.set_tab_status(tab_id, value) end

---@param level RexNotifyLevel
---@param message string
function rex.notify(level, message) end

---@param pane_id string
function rex.focus_pane(pane_id) end
