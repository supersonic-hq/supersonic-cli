--- Official Supersonic Lua 5.1 plugin for Rex.
--- Uses only the real Rex Lua API (`destinio/rex-types`):
--- `rex.action`, `rex.bind`, `rex.mode`, `rex.invoke`, `rex.exec`,
--- `rex.session.*`, `rex.layout.*`, `rex.block.*`, `rex.client.*`,
--- `rex.host`, `rex.servers`, `rex.server`, `rex.call`, `rex.log`,
--- and `rex.on` (in `rex do` scripts via `attach_events`).

local osc = require("supersonic.osc")

---@alias SupersonicPlacement "split" | "layer" | "overlay" | "window" | "tab"

---@class SupersonicStatus
---@field task_key? string
---@field role? string
---@field state? SupersonicProgramState
---@field blocked_count? integer
---@field human_gated_count? integer
---@field runner_active? boolean
---@field paused_roles_count? integer

---@class SupersonicKeybindings
---@field cockpit? string | false
---@field cockpit_overlay? string | false
---@field docs? string | false
---@field calendar? string | false
---@field quick_launch? string | false
---@field toggle_runner? string | false
---@field open_human_gates? string | false
---@field open_web? string | false
---@field jump_blocked? string | false
---@field status? string | false

---@class SupersonicWebOpenerSpec
---@field command string
---@field args? string[]

---@alias SupersonicWebOpener string | string[] | SupersonicWebOpenerSpec | false
---@alias SupersonicPlatform "darwin" | "linux" | "win32" | "headless"
---@alias SupersonicWebView "default" | "projects" | "documents" | "calendar" | "activity"
---@alias SupersonicOpenMethod "web_opener" | "rex_open" | "system" | "osc8_fallback"
---@alias SupersonicOpenSource "supersonic_open" | "config_fallback" | "explicit"

---@class SupersonicOpenUrlOpts
---@field label? string
---@field external? boolean
---@field server? string
---@field timeout? number
---@field source? SupersonicOpenSource

---@class SupersonicOpenWebOpts
---@field server? string
---@field cwd? string
---@field task? string
---@field view? SupersonicWebView
---@field project_id? string
---@field board_id? string
---@field server_url? string
---@field external? boolean
---@field timeout? number

---@class SupersonicHumanGatesOpts
---@field server? string
---@field cwd? string
---@field server_url? string
---@field project_id? string
---@field board_id? string
---@field external? boolean
---@field timeout? number

---@class SupersonicStatusOpts
---@field server? string
---@field cwd? string
---@field timeout? number

---@class SupersonicStatusReport
---@field ok boolean
---@field server? string
---@field bin string
---@field cwd? string
---@field code? integer
---@field authenticated boolean
---@field project_configured boolean
---@field auth? string
---@field project? string
---@field workspace_summary? string
---@field hint? string
---@field error? string
---@field summary string

---@class SupersonicHostConfig
---@field supersonic_bin? string
---@field repo_root? string
---@field worktree_root? string
---@field cwd? string
---@field endpoint? string
---@field endpoints? string[]
---@field id? string
---@field icon? string

---@class SupersonicRemoteContext
---@field server? string
---@field session_id? string
---@field block_id? string
---@field cwd? string

---@class SupersonicConfig
---@field supersonic_bin? string
---@field remote_supersonic_bin? string
---@field host_bins? table<string, string>
---@field hosts? table<string, SupersonicHostConfig>
---@field server? string
---@field session_id? string
---@field cockpit_placement? SupersonicPlacement
---@field split_direction? "horizontal" | "vertical"
---@field split_side? "before" | "after"
---@field layer_bounds? number[]
---@field worktree_root? string
---@field repo_root? string
---@field in_place? boolean
---@field server_url? string
---@field project_id? string
---@field board_id? string
---@field default_agent? string
---@field browser_command? SupersonicWebOpener
---@field web_opener? SupersonicWebOpener
---@field rex_bin? string
---@field rex_open? boolean
---@field platform? SupersonicPlatform
---@field mode? string
---@field mode_exclusive? boolean
---@field keybindings? SupersonicKeybindings
---@field run_id_generator? fun(): string
---@field on_policy_event? fun(event: SupersonicPolicyEvent)

---@class SupersonicTaskSpec
---@field task_key string
---@field task_id? string
---@field role? string
---@field agent? string
---@field command? string[]
---@field run_id? string
---@field repo_root? string
---@field worktree_root? string
---@field cwd? string
---@field in_place? boolean
---@field placement? SupersonicPlacement
---@field direction? "horizontal" | "vertical"
---@field side? "before" | "after"
---@field anchor_id? string
---@field server? string
---@field session_id? string
---@field keep_open? boolean
---@field env? table<string, string>

---@class SupersonicBlockBinding
---@field block_id string
---@field window_id? string
---@field layer_id? string
---@field task_key string
---@field task_id? string
---@field role string
---@field run_id string
---@field worktree_path string
---@field in_place boolean
---@field state SupersonicProgramState
---@field reason? string
---@field resume_id? string
---@field resume_command? string
---@field server? string
---@field session_id? string

---@class SupersonicOpenResult
---@field opened boolean
---@field method SupersonicOpenMethod
---@field url string
---@field command? string
---@field args? string[]
---@field server? string
---@field source? SupersonicOpenSource
---@field fallback? string
---@field error? string

---@class SupersonicPausedRole
---@field role string
---@field block_id string
---@field task_key string
---@field task_id? string
---@field run_id string
---@field worktree_path string
---@field reason "blocked" | "error" | "crash_without_handoff" | "exit_without_handoff"
---@field detail? string
---@field preserve_block boolean
---@field preserve_worktree boolean

---@class SupersonicPolicyEvent
---@field action "pause_role" | "free_slot" | "resume_role" | "human_gate_alert"
---@field role? string
---@field block_id? string
---@field task_key? string
---@field run_id? string
---@field worktree_path? string
---@field reason? string
---@field preserve_block? boolean
---@field preserve_worktree? boolean
---@field cleanup_worktree_if_clean? boolean

---@class SupersonicState
---@field host? rex
---@field config SupersonicConfig
---@field remote_context SupersonicRemoteContext
---@field blocks table<string, SupersonicBlockBinding>
---@field paused_roles table<string, SupersonicPausedRole>
---@field runner_active boolean
---@field runner_block_id? string
---@field runner_server? string
---@field runner_session_id? string
---@field active_task_key? string
---@field active_role? string
---@field human_gated_count integer
---@field manual_blocked_count integer
---@field policy_events SupersonicPolicyEvent[]
---@field next_block_seq integer
---@field next_run_seq integer

local M = {}

M.version = "0.2.0"
M.osc = osc

local TERMINAL_FLAVOR = "com.superlogical.terminal.shell"
local TERMINAL_CREATOR = "com.superlogical.terminal"

---@type SupersonicKeybindings
M.DEFAULT_KEYBINDINGS = {
  cockpit = "ctrl+alt+s",
  cockpit_overlay = "ctrl+alt+o",
  docs = "ctrl+alt+d",
  calendar = "ctrl+alt+c",
  quick_launch = "ctrl+alt+l",
  toggle_runner = "ctrl+alt+r",
  open_human_gates = "ctrl+alt+h",
  open_web = "ctrl+alt+w",
  jump_blocked = "ctrl+alt+b",
  status = "ctrl+alt+i",
}

---@type SupersonicConfig
M.DEFAULT_CONFIG = {
  supersonic_bin = "supersonic",
  cockpit_placement = "split",
  split_direction = "horizontal",
  split_side = "after",
  layer_bounds = { 0.1, 0.1, 0.8, 0.8 },
  worktree_root = ".supersonic/worktrees",
  repo_root = ".",
  in_place = false,
  server_url = "https://gosupersonic.sh",
  default_agent = "claude",
}

---@return SupersonicState
local function create_initial_state()
  return {
    host = nil,
    config = {},
    remote_context = {},
    blocks = {},
    paused_roles = {},
    runner_active = false,
    runner_block_id = nil,
    runner_server = nil,
    runner_session_id = nil,
    active_task_key = nil,
    active_role = nil,
    human_gated_count = 0,
    manual_blocked_count = 0,
    policy_events = {},
    next_block_seq = 0,
    next_run_seq = 0,
  }
end

---@type SupersonicState
local state = create_initial_state()

---@param value? string
---@return string?
local function non_empty(value)
  if type(value) == "string" and value ~= "" then
    return value
  end
  return nil
end

---@param server? string
---@return SupersonicHostConfig?
local function get_host_config(server)
  if not server or server == "" or not state.config.hosts then
    return nil
  end
  return state.config.hosts[server]
end

---@param level rex.LogLevel
---@param message string
local function log_msg(level, message)
  if state.host and state.host.log then
    state.host.log(level, message)
  end
end

---@param ctx? SupersonicRemoteContext | rex.Ctx
---@return SupersonicRemoteContext
local function update_remote_context(ctx)
  if type(ctx) ~= "table" then
    return state.remote_context
  end

  local server = non_empty(ctx.server)
  if server then
    state.remote_context.server = server
  end

  local session_id = non_empty(ctx.session_id)
  if session_id then
    state.remote_context.session_id = session_id
  end

  local block_id = non_empty(ctx.block_id)
  if block_id then
    state.remote_context.block_id = block_id
  end

  if type(ctx.cwd) == "string" and ctx.cwd ~= "" then
    state.remote_context.cwd = ctx.cwd
  end

  return state.remote_context
end

--- Update the active remote `rex-server` / session context.
---@param ctx SupersonicRemoteContext
---@return SupersonicRemoteContext
function M.set_remote_context(ctx)
  return update_remote_context(ctx)
end

--- Resolve the active server/session context from explicit overrides, Rex action/event
--- `ctx`, tracked session state, and static plugin configuration.
---@param overrides? SupersonicRemoteContext | rex.Ctx
---@return SupersonicRemoteContext
function M.get_remote_context(overrides)
  local server = (overrides and non_empty(overrides.server))
    or non_empty(state.remote_context.server)
    or non_empty(state.config.server)
    or nil

  local host_cfg = get_host_config(server)

  local session_id = (overrides and non_empty(overrides.session_id))
    or non_empty(state.remote_context.session_id)
    or non_empty(state.config.session_id)
    or (state.host and non_empty(state.host.session_id))
    or nil

  local block_id = (overrides and non_empty(overrides.block_id))
    or non_empty(state.remote_context.block_id)
    or (state.host and non_empty(state.host.block_id))
    or nil

  local cwd = (overrides and non_empty(overrides.cwd))
    or (host_cfg and (non_empty(host_cfg.cwd) or non_empty(host_cfg.repo_root)))
    or non_empty(state.remote_context.cwd)
    or nil

  return {
    server = server,
    session_id = session_id,
    block_id = block_id,
    cwd = cwd,
  }
end

--- Return the `rex` or `rex.server(label)` API handle for a target server label.
---@param server? string
---@return rex | rex.Server
local function resolve_server_api(server)
  local host = assert(state.host, "supersonic.setup must be called first")
  local target_label = non_empty(server)
  if target_label and host.servers and host.server then
    local available = host.servers()
    if type(available) == "table" then
      for _, label in ipairs(available) do
        if label == target_label then
          return host.server(target_label)
        end
      end
    end
  end
  return host
end

--- Resolve the `supersonic` binary path for the active or target `rex-server`.
---@param overrides? SupersonicRemoteContext | rex.Ctx
---@return string
function M.resolve_supersonic_bin(overrides)
  local ctx = M.get_remote_context(overrides)
  local server = ctx.server
  local host_cfg = get_host_config(server)
  if host_cfg and non_empty(host_cfg.supersonic_bin) then
    return host_cfg.supersonic_bin
  end
  if server and state.config.host_bins and non_empty(state.config.host_bins[server]) then
    return state.config.host_bins[server]
  end
  if server ~= nil and non_empty(state.config.remote_supersonic_bin) then
    return state.config.remote_supersonic_bin
  end
  return non_empty(state.config.supersonic_bin) or "supersonic"
end

---@param value string
---@return string
local function slugify_task_key(value)
  local lowered = value:lower()
  local cleaned = lowered:gsub("[^a-z0-9%-_]+", "-"):gsub("^%-+", ""):gsub("%-+$", "")
  if cleaned == "" then
    return "task"
  end
  return cleaned
end

---@param base string
---@param suffix string
---@return string
local function join_path(base, suffix)
  if base == "" or base == "." then
    return suffix
  end
  local trimmed = base:gsub("/+$", "")
  return trimmed .. "/" .. suffix
end

---@param argv string[]
---@param env? table<string, string>
---@return string[]
local function wrap_command_with_env(argv, env)
  if not env or next(env) == nil then
    local copy = {}
    for i, item in ipairs(argv) do
      copy[i] = item
    end
    return copy
  end

  local keys = {}
  for k in pairs(env) do
    keys[#keys + 1] = k
  end
  table.sort(keys)

  local wrapped = { "env" }
  for _, k in ipairs(keys) do
    wrapped[#wrapped + 1] = string.format("%s=%s", k, env[k])
  end
  for _, item in ipairs(argv) do
    wrapped[#wrapped + 1] = item
  end
  return wrapped
end

---@return integer
local function count_blocked_blocks()
  local count = 0
  for _, binding in pairs(state.blocks) do
    if binding.state == "blocked" or binding.state == "error" then
      count = count + 1
    end
  end
  return count
end

---@return integer
local function count_paused_roles()
  local count = 0
  for _ in pairs(state.paused_roles) do
    count = count + 1
  end
  return count
end

---@param event SupersonicPolicyEvent
local function emit_policy_event(event)
  state.policy_events[#state.policy_events + 1] = event
  if state.config.on_policy_event then
    state.config.on_policy_event(event)
  end
end

---@param binding SupersonicBlockBinding
---@return string
function M.format_block_badge(binding)
  local label = binding.task_key
  if binding.role and binding.role ~= "" then
    label = string.format("%s (%s)", label, binding.role)
  end
  if binding.state == "blocked" then
    return label .. " [blocked]"
  end
  if binding.state == "error" then
    return label .. " [error]"
  end
  if binding.state == "done" then
    return label .. " [done]"
  end
  return label
end

---@param status SupersonicStatus
---@return string
function M.format_status(status)
  local parts = {}
  if status.task_key and status.task_key ~= "" then
    if status.role and status.role ~= "" then
      parts[#parts + 1] = string.format("%s (%s)", status.task_key, status.role)
    else
      parts[#parts + 1] = status.task_key
    end
  end
  if status.state == "blocked" or status.state == "error" then
    parts[#parts + 1] = "[" .. status.state .. "]"
  end
  if status.blocked_count and status.blocked_count > 0 then
    parts[#parts + 1] = string.format("blocked:%d", status.blocked_count)
  end
  if status.human_gated_count and status.human_gated_count > 0 then
    parts[#parts + 1] = string.format("human:%d", status.human_gated_count)
  end
  if status.paused_roles_count and status.paused_roles_count > 0 then
    parts[#parts + 1] = string.format("paused:%d", status.paused_roles_count)
  elseif status.runner_active then
    parts[#parts + 1] = "runner:on"
  end
  return table.concat(parts, " | ")
end

--- Build a summary string for the current Supersonic workspace status.
---@return string
function M.get_status_summary()
  local blocked_count = math.max(count_blocked_blocks(), state.manual_blocked_count)
  return M.format_status({
    task_key = state.active_task_key,
    role = state.active_role,
    blocked_count = blocked_count,
    human_gated_count = state.human_gated_count,
    runner_active = state.runner_active,
    paused_roles_count = count_paused_roles(),
  })
end

---@param binding? SupersonicBlockBinding
local function refresh_block_label(binding)
  if not binding or not state.host then
    return
  end
  local target = resolve_server_api(binding.server)
  if target.session and target.session.set_block_label then
    target.session.set_block_label({
      block_id = binding.block_id,
      label = M.format_block_badge(binding),
      session_id = binding.session_id,
    })
  end
end

--- Compute the CLI-managed Git worktree path for a task, or repo root when in_place is true.
---@param task_key string
---@param opts? { repo_root?: string, worktree_root?: string, in_place?: boolean }
---@return string
function M.build_worktree_path(task_key, opts)
  local repo_root = (opts and opts.repo_root) or state.config.repo_root or "."
  local in_place = false
  if opts and opts.in_place ~= nil then
    in_place = opts.in_place
  elseif state.config.in_place ~= nil then
    in_place = state.config.in_place
  end

  if in_place then
    return repo_root
  end

  local worktree_root = (opts and opts.worktree_root)
    or state.config.worktree_root
    or ".supersonic/worktrees"
  local slug = slugify_task_key(task_key)
  return join_path(join_path(repo_root, worktree_root), slug)
end

local FORBIDDEN_CREDENTIAL_PARAMS = {
  token = true,
  access_token = true,
  refresh_token = true,
  id_token = true,
  api_key = true,
  apikey = true,
  key = true,
  secret = true,
  client_secret = true,
  approval_secret = true,
  authorization = true,
  auth = true,
  password = true,
  passwd = true,
  bearer = true,
}

local VALID_WEB_VIEWS = {
  documents = "--documents",
  calendar = "--calendar",
  activity = "--activity",
  projects = "--projects",
}

local URL_PLACEHOLDER = "{url}"

---@param text? string
---@return string
local function sanitize_diagnostic_text(text)
  if type(text) ~= "string" or text == "" then
    return ""
  end
  local cleaned = text:gsub("\27%[[0-9;]*[A-Za-z]", "")
  cleaned = cleaned:gsub("[Bb]earer%s+[%w%._%-]+", "Bearer [redacted]")
  cleaned = cleaned:gsub("([sS][uU][pP]_[A-Za-z0-9_%-]+)", function(tok)
    if #tok >= 16 then
      return "[redacted]"
    end
    return tok
  end)
  cleaned = cleaned:gsub("([sS][sS]_[A-Za-z0-9_%-]+)", function(tok)
    if #tok >= 16 then
      return "[redacted]"
    end
    return tok
  end)
  cleaned = cleaned:gsub("([sS][kK]_[A-Za-z0-9_%-]+)", function(tok)
    if #tok >= 16 then
      return "[redacted]"
    end
    return tok
  end)
  cleaned = cleaned:gsub("([Aa]ccess_[Tt]oken[\"']?%s*[:=]%s*[\"']?)([^%s\"',}]+)", "%1[redacted]")
  cleaned = cleaned:gsub("([Aa]pi_[Kk]ey[\"']?%s*[:=]%s*[\"']?)([^%s\"',}]+)", "%1[redacted]")
  return cleaned
end

---@param value string
---@return string
local function trim_text(value)
  return (value:gsub("^%s+", ""):gsub("%s+$", ""))
end

---@param text? string
---@return string?
local function first_non_empty_line(text)
  local sanitized = sanitize_diagnostic_text(text)
  for line in sanitized:gmatch("[^\r\n]+") do
    local trimmed = trim_text(line)
    if trimmed ~= "" then
      return trimmed
    end
  end
  return nil
end

---@param text? string
---@return string?
local function first_raw_non_empty_line(text)
  if type(text) ~= "string" or text == "" then
    return nil
  end
  for line in text:gmatch("[^\r\n]+") do
    local trimmed = (line:gsub("^[ \t]+", ""):gsub("[ \t]+$", ""))
    if trimmed ~= "" then
      return trimmed
    end
  end
  return nil
end

---@param value? string
---@return SupersonicWebView?
local function normalize_web_view(value)
  if
    value == "default"
    or value == "projects"
    or value == "documents"
    or value == "calendar"
    or value == "activity"
  then
    return value
  end
  return nil
end

---@param value string
---@return string
local function safe_percent_decode(value)
  return (
    value:gsub("%%(%x%x)", function(hex)
      local byte = tonumber(hex, 16)
      if byte then
        return string.char(byte)
      end
      return "%" .. hex
    end)
  )
end

---@param value string
---@return string
local function url_encode_segment(value)
  return (
    value:gsub("([^A-Za-z0-9%-_%.~])", function(ch)
      return string.format("%%%02X", string.byte(ch))
    end)
  )
end

---@param query? string
---@return string?
local function find_forbidden_query_param(query)
  if type(query) ~= "string" or query == "" then
    return nil
  end
  for part in query:gmatch("[^&]+") do
    local raw_key = part:match("^([^=]+)=") or part
    local decoded = trim_text(safe_percent_decode(raw_key)):lower()
    if FORBIDDEN_CREDENTIAL_PARAMS[decoded] then
      return decoded
    end
  end
  return nil
end

---@param fragment? string
---@return string?
local function find_forbidden_fragment_param(fragment)
  if type(fragment) ~= "string" or fragment == "" then
    return nil
  end
  for part in fragment:gmatch("[^&]+") do
    local raw_key = part:match("^([^=]+)=")
    if raw_key and raw_key ~= "" then
      local decoded = trim_text(safe_percent_decode(raw_key)):lower()
      if FORBIDDEN_CREDENTIAL_PARAMS[decoded] then
        return decoded
      end
    end
  end
  return nil
end

--- Validate an `http://` or `https://` web URL, rejecting control characters,
--- unencoded whitespace/delimiters, embedded credentials, and sensitive
--- credential query/fragment parameters.
---@param raw_url any
---@return string? safe_url
---@return string? err
function M.validate_web_url(raw_url)
  if type(raw_url) ~= "string" then
    return nil, "Invalid web URL: expected a string."
  end

  local trimmed = trim_text(raw_url)
  if trimmed == "" then
    return nil, "Invalid web URL: empty URL."
  end

  for i = 1, #trimmed do
    local b = string.byte(trimmed, i)
    if b and (b < 0x20 or b == 0x7f) then
      return nil, "Invalid web URL: contains control characters."
    end
    if b and (b == 0x20 or b == 0x22 or b == 0x3c or b == 0x3e) then
      return nil, "Invalid web URL: contains unencoded whitespace or unsafe delimiters."
    end
  end

  -- Reject UTF-8 C1 control characters (U+0080..U+009F => 0xC2 0x80..0x9F)
  if trimmed:find("\194[\128-\159]") then
    return nil, "Invalid web URL: contains C1 control characters."
  end

  local scheme, rest = trimmed:match("^([A-Za-z][A-Za-z0-9%+%-%.]*)://(.+)$")
  if not scheme or not rest then
    return nil, "Invalid web URL: missing http:// or https:// scheme."
  end

  local lower_scheme = scheme:lower()
  if lower_scheme ~= "http" and lower_scheme ~= "https" then
    return nil,
      string.format(
        'Unsupported web URL scheme "%s:": only http: and https: are allowed.',
        lower_scheme
      )
  end

  local authority, remainder = rest:match("^([^/%?#]+)(.*)$")
  if not authority or authority == "" then
    return nil, "Invalid web URL: missing host."
  end

  if authority:find("@", 1, true) then
    return nil, "Refusing to open web URL containing embedded credentials."
  end

  if authority:sub(1, 1) == "[" and not authority:find("]", 2, true) then
    return nil, "Invalid web URL: malformed IPv6 host."
  end

  local host_part = authority:match("^([^:]+)")
  if not host_part or host_part == "" then
    return nil, "Invalid web URL: missing host."
  end

  local before_hash, fragment = remainder:match("^([^#]*)#(.*)$")
  if not before_hash then
    before_hash = remainder
    fragment = nil
  end
  local _, query = before_hash:match("^([^%?]*)%?(.*)$")

  local bad_query = find_forbidden_query_param(query)
  if bad_query then
    return nil,
      string.format(
        'Refusing to open web URL containing sensitive credential query parameter "%s".',
        bad_query
      )
  end

  local bad_fragment = find_forbidden_fragment_param(fragment)
  if bad_fragment then
    return nil,
      string.format(
        'Refusing to open web URL containing sensitive credential fragment parameter "%s".',
        bad_fragment
      )
  end

  return lower_scheme .. "://" .. rest, nil
end

---@param raw_url? string
---@return string
local function normalize_base_server_url(raw_url)
  local candidate = non_empty(raw_url) or "https://gosupersonic.sh"
  local safe = M.validate_web_url(candidate)
  if not safe or safe:find("?", 1, true) or safe:find("#", 1, true) then
    return "https://gosupersonic.sh"
  end
  return (safe:gsub("/+$", ""))
end

---@param value? string
---@return boolean
local function is_safe_cli_arg(value)
  if type(value) ~= "string" or value == "" then
    return false
  end
  if value:sub(1, 1) == "-" then
    return false
  end
  for i = 1, #value do
    local b = string.byte(value, i)
    if b and (b < 0x20 or b == 0x7f) then
      return false
    end
  end
  return true
end

--- Tokenize a command template string into argv tokens without invoking a shell.
---@param template string
---@return string[]? tokens
---@return string? err
local function parse_command_template(template)
  local tokens = {}
  local current = {}
  local in_token = false
  local quote = nil
  local i = 1
  local len = #template

  while i <= len do
    local ch = template:sub(i, i)

    if quote == "'" then
      if ch == "'" then
        quote = nil
      else
        current[#current + 1] = ch
      end
      in_token = true
    elseif quote == '"' then
      if ch == '"' then
        quote = nil
      elseif ch == "\\" and i + 1 <= len then
        local next_ch = template:sub(i + 1, i + 1)
        if next_ch == '"' or next_ch == "\\" then
          current[#current + 1] = next_ch
          i = i + 1
        else
          current[#current + 1] = ch
        end
      else
        current[#current + 1] = ch
      end
      in_token = true
    elseif ch == " " or ch == "\t" or ch == "\n" or ch == "\r" then
      if in_token then
        tokens[#tokens + 1] = table.concat(current)
        current = {}
        in_token = false
      end
    elseif ch == "'" or ch == '"' then
      quote = ch
      in_token = true
    elseif ch == "\\" and i + 1 <= len then
      current[#current + 1] = template:sub(i + 1, i + 1)
      i = i + 1
      in_token = true
    else
      current[#current + 1] = ch
      in_token = true
    end

    i = i + 1
  end

  if quote ~= nil then
    return nil, "Unterminated quote in web_opener command template."
  end

  if in_token then
    tokens[#tokens + 1] = table.concat(current)
  end

  return tokens, nil
end

---@param opener_cfg SupersonicWebOpener
---@param safe_url string
---@return string[]? argv
---@return string? err
local function resolve_opener_argv(opener_cfg, safe_url)
  if opener_cfg == false then
    return nil, "browser opener disabled"
  end

  local command = nil
  ---@type string[]
  local raw_args = {}

  if type(opener_cfg) == "string" then
    local tokens, parse_err = parse_command_template(opener_cfg)
    if not tokens then
      return nil, parse_err
    end
    command = tokens[1] and trim_text(tokens[1]) or ""
    for idx = 2, #tokens do
      raw_args[#raw_args + 1] = tokens[idx]
    end
  elseif type(opener_cfg) == "table" then
    ---@cast opener_cfg table
    if type(opener_cfg.command) == "string" then
      command = trim_text(opener_cfg.command)
      if type(opener_cfg.args) == "table" then
        for _, item in ipairs(opener_cfg.args) do
          raw_args[#raw_args + 1] = tostring(item)
        end
      end
    elseif #opener_cfg > 0 then
      command = trim_text(tostring(opener_cfg[1]))
      for idx = 2, #opener_cfg do
        raw_args[#raw_args + 1] = tostring(opener_cfg[idx])
      end
    end
  end

  if not command or command == "" then
    return nil, "Configured browser opener command cannot be empty."
  end

  if command:find(URL_PLACEHOLDER, 1, true) then
    return nil, "Configured browser opener executable must not contain {url}."
  end

  local argv = { command }
  local replaced = false
  for _, arg in ipairs(raw_args) do
    if arg:find(URL_PLACEHOLDER, 1, true) then
      replaced = true
      local substituted = arg:gsub("{url}", function()
        return safe_url
      end)
      argv[#argv + 1] = substituted
    else
      argv[#argv + 1] = arg
    end
  end

  if not replaced then
    argv[#argv + 1] = safe_url
  end

  return argv, nil
end

---@return SupersonicPlatform
local function detect_platform()
  if type(package.config) == "string" and package.config:sub(1, 1) == "\\" then
    return "win32"
  end
  local ostype = os.getenv("OSTYPE")
  if type(ostype) == "string" then
    local lowered = ostype:lower()
    if lowered:find("darwin", 1, true) then
      return "darwin"
    end
    if lowered:find("linux", 1, true) then
      return "linux"
    end
  end
  local plist = io.open("/System/Library/CoreServices/SystemVersion.plist", "r")
  if plist then
    plist:close()
    return "darwin"
  end
  return "linux"
end

---@return boolean
local function is_ssh_environment()
  return non_empty(os.getenv("SSH_CONNECTION")) ~= nil
    or non_empty(os.getenv("SSH_CLIENT")) ~= nil
    or non_empty(os.getenv("SSH_TTY")) ~= nil
end

---@return boolean
local function has_linux_display()
  return non_empty(os.getenv("DISPLAY")) ~= nil or non_empty(os.getenv("WAYLAND_DISPLAY")) ~= nil
end

---@param safe_url string
---@param remote_ctx? SupersonicRemoteContext
---@return string[]?
local function resolve_system_browser_command(safe_url, remote_ctx)
  local explicit_platform = non_empty(state.config.platform)
  if explicit_platform == "headless" then
    return nil
  end

  if not explicit_platform then
    if remote_ctx and remote_ctx.server ~= nil then
      return nil
    end
    if is_ssh_environment() then
      return nil
    end
  end

  local platform = explicit_platform or detect_platform()
  if platform == "darwin" then
    return { "open", safe_url }
  end
  if platform == "win32" then
    return { "rundll32.exe", "url.dll,FileProtocolHandler", safe_url }
  end
  if platform == "linux" then
    if not explicit_platform and not has_linux_display() then
      return nil
    end
    return { "xdg-open", safe_url }
  end
  return nil
end

---@param argv string[]
---@return string[]
local function slice_tail(argv)
  local tail = {}
  for i = 2, #argv do
    tail[#tail + 1] = argv[i]
  end
  return tail
end

---@param label string
---@param result? rex.ExecResult
---@param err? string
---@return string
local function describe_exec_failure(label, result, err)
  if err and err ~= "" then
    return string.format("%s failed (%s)", label, first_non_empty_line(err) or "exec error")
  end
  if result and result.timed_out then
    return string.format("%s timed out", label)
  end
  if result then
    local detail = first_non_empty_line(result.stderr)
    if detail then
      return string.format("%s exited %s (%s)", label, tostring(result.code), detail)
    end
    return string.format("%s exited %s", label, tostring(result.code))
  end
  return string.format("%s failed", label)
end

---@param opts? SupersonicOpenWebOpts
---@return string
local function build_web_fallback_url(opts)
  local base = normalize_base_server_url(
    (opts and non_empty(opts.server_url)) or non_empty(state.config.server_url)
  )
  local explicit_project = opts and non_empty(opts.project_id) or nil
  local project_id = explicit_project or non_empty(state.config.project_id)
  local board_id = (opts and non_empty(opts.board_id))
    or (not explicit_project and non_empty(state.config.board_id))
    or nil
  local view = opts and non_empty(opts.view) or "default"

  local candidate = base .. "/projects"
  if view ~= "projects" and project_id then
    local encoded_project = url_encode_segment(project_id)
    if view == "documents" or view == "calendar" or view == "activity" then
      candidate = string.format("%s/projects/%s/%s", base, encoded_project, view)
    elseif board_id then
      candidate = string.format(
        "%s/projects/%s/boards/%s",
        base,
        encoded_project,
        url_encode_segment(board_id)
      )
    else
      candidate = string.format("%s/projects/%s", base, encoded_project)
    end
  end

  local safe = M.validate_web_url(candidate)
  return safe or "https://gosupersonic.sh/projects"
end

--- Build a browser deep-link to human-gated tasks (never using shell-stored approval credentials).
---@param opts? { server_url?: string, project_id?: string, board_id?: string }
---@return string
function M.build_human_gates_url(opts)
  local base = normalize_base_server_url(
    (opts and non_empty(opts.server_url)) or non_empty(state.config.server_url)
  )
  local project_id = (opts and non_empty(opts.project_id)) or non_empty(state.config.project_id)
  local board_id = (opts and non_empty(opts.board_id)) or non_empty(state.config.board_id)

  if project_id and board_id then
    return string.format(
      "%s/projects/%s/boards/%s?filter=human_gated",
      base,
      url_encode_segment(project_id),
      url_encode_segment(board_id)
    )
  end
  if project_id then
    return string.format("%s/projects/%s?filter=human_gated", base, url_encode_segment(project_id))
  end
  return base .. "/?filter=human_gated"
end

--- Format a headless browser fallback line containing both an OSC 8 hyperlink and plain URL.
---@param url string
---@param label? string
---@return string
function M.format_browser_fallback(url, label)
  local text = non_empty(label) or "Open Supersonic human gates"
  return string.format("%s (%s)", osc.encode_osc8(url, text), url)
end

--- Unified client-side URL opener shared by `supersonic_open_web` and
--- `supersonic_open_human_gates`.
--- Priority order:
--- 1. Configured custom `web_opener` / `browser_command` (unless `external = true`;
---    setting either to `false` forces headless OSC 8 fallback).
--- 2. `rex open <url>` (verified against upstream `rex 1.1.0-preview.1`) so remote
---    `rex-server` sessions open on the connected Rex client machine.
--- 3. Local desktop OS browser (`open` on macOS, `xdg-open` on Linux, `rundll32.exe`
---    on Windows) via `rex.exec` (skipped on remote `rex-server` / SSH / headless).
--- 4. Clickable OSC 8 hyperlink + plain copyable URL logged via `rex.log`.
---@param url string
---@param opts? SupersonicOpenUrlOpts
---@return SupersonicOpenResult
function M.open_url(url, opts)
  local host = assert(state.host, "supersonic.setup must be called before open_url")
  local safe_url, url_err = M.validate_web_url(url)
  if not safe_url then
    local reason = url_err or "Invalid web URL."
    log_msg("error", "Supersonic refused to open unsafe URL: " .. reason)
    return {
      opened = false,
      method = "osc8_fallback",
      url = "",
      error = reason,
    }
  end

  local label = (opts and non_empty(opts.label)) or "Open Supersonic in browser"
  local external = opts and opts.external == true or false
  local timeout = (opts and opts.timeout) or 5
  local source = (opts and opts.source) or "explicit"
  local remote_ctx = M.get_remote_context({
    server = opts and non_empty(opts.server) or nil,
  })

  local opener_disabled = state.config.web_opener == false or state.config.browser_command == false
  local failures = {}

  if not opener_disabled and host.exec then
    -- 1. User-configured web_opener / browser_command (e.g. rexweb)
    local configured_opener = state.config.web_opener
    if configured_opener == nil then
      configured_opener = state.config.browser_command
    end

    if not external and configured_opener ~= nil then
      local argv, argv_err = resolve_opener_argv(configured_opener, safe_url)
      if argv then
        local result, err = host.exec(argv, { stdout = false, stderr = false, timeout = timeout })
        if result and result.ok then
          return {
            opened = true,
            method = "web_opener",
            url = safe_url,
            command = argv[1],
            args = slice_tail(argv),
            server = remote_ctx.server,
            source = source,
          }
        end
        local opener_label = "web_opener (" .. argv[1] .. ")"
        failures[#failures + 1] = describe_exec_failure(opener_label, result, err)
      else
        failures[#failures + 1] = argv_err or "invalid web_opener"
      end
    end

    -- 2. Rex client-side URL opener (`rex open <url>`)
    if state.config.rex_open ~= false then
      local rex_bin = non_empty(state.config.rex_bin) or "rex"
      local rex_argv = { rex_bin, "open", safe_url }
      local result, err = host.exec(rex_argv, { stdout = false, stderr = false, timeout = timeout })
      if result and result.ok then
        return {
          opened = true,
          method = "rex_open",
          url = safe_url,
          command = rex_bin,
          args = { "open", safe_url },
          server = remote_ctx.server,
          source = source,
        }
      end
      failures[#failures + 1] = describe_exec_failure(rex_bin .. " open", result, err)
    end

    -- 3. Local desktop OS browser via rex.exec (never os.execute / io.popen)
    local sys_argv = resolve_system_browser_command(safe_url, remote_ctx)
    if sys_argv then
      local result, err = host.exec(sys_argv, { stdout = false, stderr = false, timeout = timeout })
      if result and result.ok then
        return {
          opened = true,
          method = "system",
          url = safe_url,
          command = sys_argv[1],
          args = slice_tail(sys_argv),
          server = remote_ctx.server,
          source = source,
        }
      end
      failures[#failures + 1] =
        describe_exec_failure("system browser (" .. sys_argv[1] .. ")", result, err)
    end
  end

  -- 4. Headless / fallback: OSC 8 clickable hyperlink + plain URL via rex.log
  local fallback = M.format_browser_fallback(safe_url, label)
  log_msg("info", label .. ": " .. fallback)
  return {
    opened = false,
    method = "osc8_fallback",
    url = safe_url,
    server = remote_ctx.server,
    source = source,
    fallback = fallback,
    error = #failures > 0 and table.concat(failures, "; ") or nil,
  }
end

--- Resolve the active workspace's Supersonic web URL via `<supersonic_bin> open --print-url`
--- (respecting per-host `hosts`/`host_bins`/`remote_supersonic_bin` and `repo_root` on
--- remote `rex-server` targets), falling back cleanly to `https://gosupersonic.sh/projects`
--- (or configured `server_url` / `project_id` / `board_id`).
---@param opts? SupersonicOpenWebOpts
---@param action_ctx? rex.Ctx
---@return string url
---@return SupersonicOpenSource source
---@return SupersonicRemoteContext remote_ctx
---@return string? resolve_err
function M.resolve_web_url(opts, action_ctx)
  local host = assert(state.host, "supersonic.setup must be called before resolve_web_url")
  local remote_ctx = M.get_remote_context({
    server = (opts and non_empty(opts.server)) or (action_ctx and action_ctx.server) or nil,
    session_id = action_ctx and action_ctx.session_id or nil,
    block_id = action_ctx and action_ctx.block_id or nil,
    cwd = opts and non_empty(opts.cwd) or nil,
  })
  local bin = M.resolve_supersonic_bin(remote_ctx)
  local cwd = remote_ctx.cwd or (state.config.repo_root ~= "." and state.config.repo_root or nil)

  local resolve_err = nil
  if host.exec then
    local argv = { bin, "open", "--print-url" }
    local task = opts and non_empty(opts.task) or nil
    local view = opts and non_empty(opts.view) or nil

    if task then
      if is_safe_cli_arg(task) then
        argv[#argv + 1] = task
      else
        resolve_err = "Invalid task argument."
      end
    elseif view and VALID_WEB_VIEWS[view] then
      argv[#argv + 1] = VALID_WEB_VIEWS[view]
    end

    local project_id = opts and non_empty(opts.project_id) or nil
    if project_id and is_safe_cli_arg(project_id) then
      argv[#argv + 1] = "--project"
      argv[#argv + 1] = project_id
    end

    local board_id = opts and non_empty(opts.board_id) or nil
    if board_id and is_safe_cli_arg(board_id) then
      argv[#argv + 1] = "--board"
      argv[#argv + 1] = board_id
    end

    local server_url = opts and non_empty(opts.server_url) or nil
    if server_url and is_safe_cli_arg(server_url) then
      argv[#argv + 1] = "--server"
      argv[#argv + 1] = server_url
    end

    if not resolve_err then
      local result, err = host.exec(argv, {
        cwd = cwd,
        timeout = (opts and opts.timeout) or 10,
      })
      if result and result.ok and not result.timed_out then
        local candidate = first_raw_non_empty_line(result.stdout)
        local safe_url, url_err = M.validate_web_url(candidate)
        if safe_url then
          return safe_url, "supersonic_open", remote_ctx, nil
        end
        resolve_err = url_err or "supersonic open --print-url returned an invalid URL"
        log_msg(
          "warn",
          string.format(
            "Supersonic ignored unsafe URL from %s open --print-url (%s); using fallback.",
            bin,
            resolve_err
          )
        )
      else
        resolve_err = describe_exec_failure(bin .. " open --print-url", result, err)
      end
    end
  else
    resolve_err = "rex.exec is unavailable in this Rex context."
  end

  local fallback_url = build_web_fallback_url(opts)
  return fallback_url, "config_fallback", remote_ctx, resolve_err
end

--- Open the active workspace's Supersonic web app (pinned board, project, task, or view)
--- via `<supersonic_bin> open --print-url` and the unified client-side URL opener.
---@param opts? SupersonicOpenWebOpts
---@param action_ctx? rex.Ctx
---@return SupersonicOpenResult
function M.open_web(opts, action_ctx)
  assert(state.host, "supersonic.setup must be called before open_web")
  local url, source, remote_ctx = M.resolve_web_url(opts, action_ctx)
  return M.open_url(url, {
    label = "Open Supersonic in browser",
    external = opts and opts.external == true or false,
    server = remote_ctx.server,
    timeout = opts and opts.timeout or nil,
    source = source,
  })
end

--- Open human-gated Supersonic tasks in the browser via the unified client-side opener
--- (never `os.execute`/`io.popen` and never using shell-stored approval credentials).
---@param opts? SupersonicHumanGatesOpts
---@param action_ctx? rex.Ctx
---@return SupersonicOpenResult
function M.open_human_gates(opts, action_ctx)
  assert(state.host, "supersonic.setup must be called before open_human_gates")
  local remote_ctx = M.get_remote_context({
    server = (opts and non_empty(opts.server)) or (action_ctx and action_ctx.server) or nil,
    session_id = action_ctx and action_ctx.session_id or nil,
    block_id = action_ctx and action_ctx.block_id or nil,
    cwd = opts and non_empty(opts.cwd) or nil,
  })

  local has_explicit_target = (opts and (non_empty(opts.project_id) or non_empty(opts.board_id)))
    or non_empty(state.config.project_id) ~= nil

  local url = M.build_human_gates_url(opts)
  ---@type SupersonicOpenSource
  local source = "explicit"

  if not has_explicit_target then
    local resolved_url, resolved_source = M.resolve_web_url({
      server = remote_ctx.server,
      cwd = remote_ctx.cwd,
      server_url = opts and non_empty(opts.server_url) or nil,
      timeout = opts and opts.timeout or nil,
    }, action_ctx)
    if resolved_source == "supersonic_open" and resolved_url:match("/projects/[^/%?#]+") then
      local sep = resolved_url:find("?", 1, true) and "&" or "?"
      url = resolved_url .. sep .. "filter=human_gated"
      source = "supersonic_open"
    end
  end

  return M.open_url(url, {
    label = "Open Supersonic human gates",
    external = opts and opts.external == true or false,
    server = remote_ctx.server,
    timeout = opts and opts.timeout or nil,
    source = source,
  })
end

--- Run a one-shot `supersonic` CLI command via `rex.exec` (never `io.popen` / `os.execute`).
---@param cli_args string[]
---@param opts? rex.ExecOpts
---@param remote_ctx? SupersonicRemoteContext | rex.Ctx
---@return rex.ExecResult|nil result
---@return string|nil err
function M.run_cli(cli_args, opts, remote_ctx)
  local host = assert(state.host, "supersonic.setup must be called before run_cli")
  local bin = M.resolve_supersonic_bin(remote_ctx)
  local argv = { bin }
  for _, arg in ipairs(cli_args) do
    argv[#argv + 1] = arg
  end
  return host.exec(argv, opts)
end

---@class SupersonicListTasksOpts
---@field stage? string
---@field role? string
---@field assignee? string
---@field project_id? string
---@field board_id? string
---@field server_url? string
---@field server? string
---@field cwd? string
---@field timeout? number

--- Query board tasks as structured JSON via `<supersonic_bin> tasks list --json`.
---@param opts? SupersonicListTasksOpts
---@param action_ctx? rex.Ctx
---@return rex.ExecResult|nil result
---@return string|nil err
function M.list_tasks(opts, action_ctx)
  local remote_ctx = M.get_remote_context({
    server = (opts and non_empty(opts.server)) or (action_ctx and action_ctx.server) or nil,
    session_id = action_ctx and action_ctx.session_id or nil,
    block_id = action_ctx and action_ctx.block_id or nil,
    cwd = opts and non_empty(opts.cwd) or nil,
  })
  local cli_args = { "tasks", "list", "--json" }
  if opts and non_empty(opts.stage) then
    cli_args[#cli_args + 1] = "--stage"
    cli_args[#cli_args + 1] = opts.stage
  end
  if opts and non_empty(opts.role) then
    cli_args[#cli_args + 1] = "--role"
    cli_args[#cli_args + 1] = opts.role
  end
  if opts and non_empty(opts.assignee) then
    cli_args[#cli_args + 1] = "--assignee"
    cli_args[#cli_args + 1] = opts.assignee
  end
  if opts and non_empty(opts.project_id) then
    cli_args[#cli_args + 1] = "--project"
    cli_args[#cli_args + 1] = opts.project_id
  end
  if opts and non_empty(opts.board_id) then
    cli_args[#cli_args + 1] = "--board"
    cli_args[#cli_args + 1] = opts.board_id
  end
  if opts and non_empty(opts.server_url) then
    cli_args[#cli_args + 1] = "--server"
    cli_args[#cli_args + 1] = opts.server_url
  end
  return M.run_cli(cli_args, {
    cwd = remote_ctx.cwd,
    timeout = (opts and opts.timeout) or 10,
  }, remote_ctx)
end

---@param text? string
---@param code? integer
---@return boolean
local function is_missing_binary_error(text, code)
  if code == 127 then
    return true
  end
  if type(text) ~= "string" then
    return false
  end
  local lowered = text:lower()
  return lowered:find("enoent", 1, true) ~= nil
    or lowered:find("no such file", 1, true) ~= nil
    or lowered:find("not found", 1, true) ~= nil
    or lowered:find("cannot find", 1, true) ~= nil
end

---@param server? string
---@return string
local function build_missing_bin_hint(server)
  if server then
    return string.format(
      "Install @supersonic-hq/cli on host %q or set hosts[%q].supersonic_bin / host_bins.",
      server,
      server
    )
  end
  return "Install @supersonic-hq/cli (npm i -g @supersonic-hq/cli) or set supersonic_bin."
end

---@param stdout? string
---@return string? auth_line, string? project_line, boolean authenticated, boolean project_configured
local function parse_status_output(stdout)
  local sanitized = sanitize_diagnostic_text(stdout)
  local auth_line = nil
  local project_line = nil

  for line in sanitized:gmatch("[^\r\n]+") do
    local trimmed = trim_text(line)
    local auth_val = trimmed:match("^Auth:%s*(.+)$")
    if auth_val and not auth_line then
      auth_line = auth_val
    end
    local project_val = trimmed:match("^Project:%s*(.+)$")
    if project_val and not project_line then
      project_line = project_val
    end
  end

  local authenticated = false
  if auth_line then
    local lowered = auth_line:lower()
    authenticated = lowered:find("signed in", 1, true) ~= nil
      and lowered:find("not signed in", 1, true) == nil
  end

  local project_configured = false
  if project_line then
    local lowered = project_line:lower()
    project_configured = lowered:find("no .supersonic.json", 1, true) == nil
  end

  return auth_line, project_line, authenticated, project_configured
end

--- Run `<supersonic_bin> status` via `rex.exec` (never `os.execute`/`io.popen`),
--- parse auth/project/binary health, and log concise actionable diagnostics via `rex.log`.
---@param opts? SupersonicStatusOpts
---@param action_ctx? rex.Ctx
---@return SupersonicStatusReport
function M.check_status(opts, action_ctx)
  local host = assert(state.host, "supersonic.setup must be called before check_status")
  local remote_ctx = M.get_remote_context({
    server = (opts and non_empty(opts.server)) or (action_ctx and action_ctx.server) or nil,
    session_id = action_ctx and action_ctx.session_id or nil,
    block_id = action_ctx and action_ctx.block_id or nil,
    cwd = opts and non_empty(opts.cwd) or nil,
  })
  local bin = M.resolve_supersonic_bin(remote_ctx)
  local cwd = remote_ctx.cwd or (state.config.repo_root ~= "." and state.config.repo_root or nil)
  local target_label = remote_ctx.server and ("host " .. remote_ctx.server) or "local"

  if not host.exec then
    local err_msg = "rex.exec is unavailable in this Rex context."
    local summary = string.format("Supersonic status (%s, %s): %s", target_label, bin, err_msg)
    log_msg("error", summary)
    return {
      ok = false,
      server = remote_ctx.server,
      bin = bin,
      cwd = cwd,
      authenticated = false,
      project_configured = false,
      error = err_msg,
      summary = summary,
    }
  end

  ---@type rex.ExecOpts
  local exec_opts = {
    cwd = cwd,
    timeout = (opts and opts.timeout) or 10,
  }
  local result, exec_err = host.exec({ bin, "status" }, exec_opts)

  if not result then
    local safe_err = first_non_empty_line(exec_err) or "failed to execute supersonic status"
    local hint = is_missing_binary_error(safe_err, nil)
        and build_missing_bin_hint(remote_ctx.server)
      or nil
    local summary = string.format(
      "Supersonic status (%s, %s): failed (%s)%s",
      target_label,
      bin,
      safe_err,
      hint and (" — " .. hint) or ""
    )
    log_msg("error", summary)
    return {
      ok = false,
      server = remote_ctx.server,
      bin = bin,
      cwd = cwd,
      authenticated = false,
      project_configured = false,
      error = safe_err,
      hint = hint,
      summary = summary,
    }
  end

  if result.timed_out then
    local err_msg = "timed out running supersonic status"
    local summary = string.format("Supersonic status (%s, %s): %s.", target_label, bin, err_msg)
    log_msg("error", summary)
    return {
      ok = false,
      server = remote_ctx.server,
      bin = bin,
      cwd = cwd,
      code = result.code,
      authenticated = false,
      project_configured = false,
      error = err_msg,
      summary = summary,
    }
  end

  if not result.ok then
    local detail = first_non_empty_line(result.stderr)
      or first_non_empty_line(result.stdout)
      or ("exit code " .. tostring(result.code))
    local hint = is_missing_binary_error(detail, result.code)
        and build_missing_bin_hint(remote_ctx.server)
      or nil
    local summary = string.format(
      "Supersonic status (%s, %s): exit %s (%s)%s",
      target_label,
      bin,
      tostring(result.code),
      detail,
      hint and (" — " .. hint) or ""
    )
    log_msg("error", summary)
    return {
      ok = false,
      server = remote_ctx.server,
      bin = bin,
      cwd = cwd,
      code = result.code,
      authenticated = false,
      project_configured = false,
      error = detail,
      hint = hint,
      summary = summary,
    }
  end

  local auth_line, project_line, authenticated, project_configured =
    parse_status_output(result.stdout)
  local workspace_summary = non_empty(M.get_status_summary())

  local hints = {}
  if not authenticated then
    if remote_ctx.server then
      hints[#hints + 1] = string.format(
        'Run "supersonic login --device" on host %q (SSH/remote rex-server).',
        remote_ctx.server
      )
    else
      hints[#hints + 1] = 'Run "supersonic login" (or "supersonic login --device" over SSH).'
    end
  end
  if not project_configured then
    hints[#hints + 1] =
      "Add .supersonic.json at your repository root (or set repo_root in ~/.config/rex/init.lua)."
  end
  local hint = #hints > 0 and table.concat(hints, " ") or nil

  local parts = {
    string.format("Supersonic status (%s, %s)", target_label, bin),
  }
  if auth_line then
    parts[#parts + 1] = "Auth: " .. auth_line
  else
    parts[#parts + 1] = "Auth: unknown"
  end
  if project_line then
    parts[#parts + 1] = "Project: " .. project_line
  else
    parts[#parts + 1] = "Project: unknown"
  end
  if workspace_summary then
    parts[#parts + 1] = "Workspace: " .. workspace_summary
  end
  if hint then
    parts[#parts + 1] = "Hint: " .. hint
  end

  local summary = table.concat(parts, " | ")
  local level = (authenticated and project_configured) and "info" or "warn"
  log_msg(level, summary)

  return {
    ok = true,
    server = remote_ctx.server,
    bin = bin,
    cwd = cwd,
    code = result.code,
    authenticated = authenticated,
    project_configured = project_configured,
    auth = auth_line,
    project = project_line,
    workspace_summary = workspace_summary,
    hint = hint,
    summary = summary,
  }
end

--- Invoke a Rex action by name via `rex.invoke`.
---@param name rex.Action
---@param args? table
---@return any result
---@return string|nil err
function M.invoke(name, args)
  local host = assert(state.host, "supersonic.setup must be called before invoke")
  return host.invoke(name, args)
end

--- Generate a unique per-block `SUPERSONIC_RUN_ID`.
---@return string
function M.generate_run_id()
  if state.config.run_id_generator then
    return state.config.run_id_generator()
  end
  state.next_run_seq = state.next_run_seq + 1
  return string.format("rex-run-%d-%06d", os.time(), state.next_run_seq)
end

---@class SupersonicSpawnTerminalOpts
---@field command string[]
---@field label string
---@field cwd? string
---@field placement? SupersonicPlacement
---@field direction? "horizontal" | "vertical"
---@field side? "before" | "after"
---@field anchor_id? string
---@field server? string
---@field session_id? string
---@field keep_open? boolean

---@param opts SupersonicSpawnTerminalOpts
---@return string? block_id, string? window_id, string? layer_id, string? err
local function spawn_terminal_block(opts)
  local host = assert(state.host, "supersonic.setup must be called before spawning blocks")
  local target = resolve_server_api(opts.server)

  ---@type rex.TerminalOptions
  local term_opts = {
    command = opts.command,
    shell = "none",
    cwd = opts.cwd,
  }
  if opts.keep_open then
    term_opts.exit = { on_completion = false }
  end

  local node = host.layout.block({
    flavor = TERMINAL_FLAVOR,
    label = opts.label,
    options = term_opts,
  })

  local placement = opts.placement or state.config.cockpit_placement or "split"

  if placement == "layer" or placement == "overlay" then
    local res, err = target.session.new_layer({
      bounds = state.config.layer_bounds or { 0.1, 0.1, 0.8, 0.8 },
      focus = true,
      layout = node,
      session_id = opts.session_id,
    })
    if not res then
      return nil, nil, nil, err
    end
    local block_id = res.block_ids and res.block_ids[1] or nil
    return block_id, nil, res.layer_id, nil
  end

  if placement == "window" or placement == "tab" then
    local res, err = target.session.new_window({
      window_label = opts.label,
      focus = true,
      layout = node,
      session_id = opts.session_id,
    })
    if not res then
      return nil, nil, nil, err
    end
    local block_id = res.block_ids and res.block_ids[1] or nil
    return block_id, res.window_id, nil, nil
  end

  local res, err = target.session.new_split({
    direction = opts.direction or state.config.split_direction or "horizontal",
    side = opts.side or state.config.split_side or "after",
    focus = true,
    layout = node,
    session_id = opts.session_id,
    anchor_id = opts.anchor_id,
  })
  if not res then
    return nil, nil, nil, err
  end
  local block_id = res.block_ids and res.block_ids[1] or nil
  return block_id, nil, nil, nil
end

--- Spawn a connected agent for a task in a Rex terminal block (`new_split`, `new_layer`,
--- or `new_window` with `rex.layout.block`) targeting a CLI-managed Git worktree
--- (or in-place when `in_place = true`) with a dedicated per-block `SUPERSONIC_RUN_ID`.
---@param task_spec SupersonicTaskSpec
---@param action_ctx? rex.Ctx
---@return SupersonicBlockBinding?, string?
function M.spawn_task(task_spec, action_ctx)
  assert(state.host, "supersonic.setup must be called before spawn_task")
  local task_key = assert(task_spec.task_key, "task_spec.task_key is required")
  local role = task_spec.role or "developer"
  local run_id = task_spec.run_id or M.generate_run_id()

  local in_place = false
  if task_spec.in_place ~= nil then
    in_place = task_spec.in_place
  elseif state.config.in_place ~= nil then
    in_place = state.config.in_place
  end

  local ctx = M.get_remote_context({
    server = task_spec.server or (action_ctx and action_ctx.server) or nil,
    session_id = task_spec.session_id or (action_ctx and action_ctx.session_id) or nil,
    block_id = action_ctx and action_ctx.block_id or nil,
    cwd = task_spec.cwd,
  })
  local host_cfg = get_host_config(ctx.server)

  local repo_root = non_empty(task_spec.repo_root)
    or (host_cfg and (non_empty(host_cfg.repo_root) or non_empty(host_cfg.cwd)))
    or (ctx.server ~= nil and non_empty(ctx.cwd))
    or state.config.repo_root
    or "."
  local worktree_root = non_empty(task_spec.worktree_root)
    or (host_cfg and non_empty(host_cfg.worktree_root))
    or state.config.worktree_root

  local worktree_path = M.build_worktree_path(task_key, {
    repo_root = repo_root,
    worktree_root = worktree_root,
    in_place = in_place == true,
  })

  local bin = M.resolve_supersonic_bin(ctx)
  local base_cmd = task_spec.command
  if not base_cmd then
    base_cmd = { bin, "tui", "--quick-launch", "--task", task_key, "--role", role }
    if task_spec.agent and task_spec.agent ~= "" then
      base_cmd[#base_cmd + 1] = "--agent"
      base_cmd[#base_cmd + 1] = task_spec.agent
    elseif state.config.default_agent and state.config.default_agent ~= "" then
      base_cmd[#base_cmd + 1] = "--agent"
      base_cmd[#base_cmd + 1] = state.config.default_agent
    end
    if in_place then
      base_cmd[#base_cmd + 1] = "--in-place"
    end
  end

  -- Rely on persistent `~/.config/supersonic/credentials.json` on the host rather than
  -- ephemeral shell credential exports. Pass only non-secret task metadata via `env`.
  ---@type table<string, string>
  local env = {}
  if task_spec.env then
    for k, v in pairs(task_spec.env) do
      env[k] = v
    end
  end
  env["SUPERSONIC_RUN_ID"] = run_id
  env["SUPERSONIC_TASK_KEY"] = task_key
  env["SUPERSONIC_ROLE"] = role
  env["SUPERSONIC_WORKTREE_MODE"] = in_place and "in-place" or "worktree"
  if task_spec.task_id and task_spec.task_id ~= "" then
    env["SUPERSONIC_TASK_ID"] = task_spec.task_id
  end

  local command = wrap_command_with_env(base_cmd, env)
  local label = string.format("%s (%s)", task_key, role)
  local cwd = non_empty(task_spec.cwd) or worktree_path

  local block_id, window_id, layer_id, err = spawn_terminal_block({
    command = command,
    label = label,
    cwd = cwd,
    placement = task_spec.placement or "split",
    direction = task_spec.direction,
    side = task_spec.side,
    anchor_id = task_spec.anchor_id,
    server = ctx.server,
    session_id = ctx.session_id,
    keep_open = task_spec.keep_open ~= false,
  })
  if err then
    log_msg("error", "Supersonic failed to spawn task " .. task_key .. ": " .. err)
    return nil, err
  end

  if not block_id then
    state.next_block_seq = state.next_block_seq + 1
    block_id = string.format("block-%d", state.next_block_seq)
  end

  ---@type SupersonicBlockBinding
  local binding = {
    block_id = block_id,
    window_id = window_id,
    layer_id = layer_id,
    task_key = task_key,
    task_id = task_spec.task_id,
    role = role,
    run_id = run_id,
    worktree_path = worktree_path,
    in_place = in_place == true,
    state = "working",
    server = ctx.server,
    session_id = ctx.session_id,
  }

  state.blocks[block_id] = binding
  state.active_task_key = task_key
  state.active_role = role
  refresh_block_label(binding)
  return binding, nil
end

---@param binding SupersonicBlockBinding
---@param reason "blocked" | "error" | "crash_without_handoff" | "exit_without_handoff"
---@param detail? string
local function pause_role_for_binding(binding, reason, detail)
  ---@type SupersonicPausedRole
  local paused = {
    role = binding.role,
    block_id = binding.block_id,
    task_key = binding.task_key,
    task_id = binding.task_id,
    run_id = binding.run_id,
    worktree_path = binding.worktree_path,
    reason = reason,
    detail = detail,
    preserve_block = true,
    preserve_worktree = true,
  }
  state.paused_roles[binding.role] = paused

  emit_policy_event({
    action = "pause_role",
    role = binding.role,
    block_id = binding.block_id,
    task_key = binding.task_key,
    run_id = binding.run_id,
    worktree_path = binding.worktree_path,
    reason = reason,
    preserve_block = true,
    preserve_worktree = true,
  })

  local suffix = detail and detail ~= "" and (" (" .. detail .. ")") or ""
  log_msg(
    "warn",
    string.format(
      "Supersonic paused role %s for %s: %s%s. Block and worktree preserved at %s.",
      binding.role,
      binding.task_key,
      reason,
      suffix,
      binding.worktree_path
    )
  )
end

---@class SupersonicBlockStateMeta
---@field reason? string
---@field task_key? string
---@field role? string
---@field run_id? string
---@field server? string
---@field session_id? string
---@field worktree_path? string

---@param block_id string
---@param new_state SupersonicProgramState
---@param meta? SupersonicBlockStateMeta
---@return SupersonicBlockBinding?
function M.apply_block_state(block_id, new_state, meta)
  local binding = state.blocks[block_id]
  if not binding then
    if not (meta and meta.task_key and meta.task_key ~= "") then
      return nil
    end
    local ctx = M.get_remote_context({
      server = meta.server,
      session_id = meta.session_id,
    })
    binding = {
      block_id = block_id,
      task_key = meta.task_key,
      role = meta.role or "developer",
      run_id = meta.run_id or M.generate_run_id(),
      worktree_path = non_empty(meta.worktree_path) or M.build_worktree_path(meta.task_key),
      in_place = state.config.in_place == true,
      state = new_state,
      server = ctx.server,
      session_id = ctx.session_id,
    }
    state.blocks[block_id] = binding
  else
    if meta and meta.task_key and meta.task_key ~= "" then
      binding.task_key = meta.task_key
    end
    if meta and meta.role and meta.role ~= "" then
      binding.role = meta.role
    end
    if meta and meta.run_id and meta.run_id ~= "" then
      binding.run_id = meta.run_id
    end
    if meta and non_empty(meta.worktree_path) then
      binding.worktree_path = meta.worktree_path
    end
    if meta and non_empty(meta.server) then
      binding.server = meta.server
    end
    if meta and non_empty(meta.session_id) then
      binding.session_id = meta.session_id
    end
  end

  binding.state = new_state
  binding.reason = meta and meta.reason or nil
  state.active_task_key = binding.task_key
  state.active_role = binding.role

  if new_state == "blocked" or new_state == "error" then
    local pause_reason = new_state == "error" and "error" or "blocked"
    pause_role_for_binding(binding, pause_reason, binding.reason)
  end

  refresh_block_label(binding)
  return binding
end

--- Handle a real Rex `terminal.program_status_changed` event (OSC 7501).
---@param ctx rex.Ctx
---@param ev rex.event.terminal_program_status_changed
---@return boolean handled
function M.handle_program_status_changed(ctx, ev)
  if type(ctx) ~= "table" or type(ev) ~= "table" then
    return false
  end
  local block_id = non_empty(ctx.block_id)
  if not block_id then
    return false
  end
  local record = ev.record
  if type(record) ~= "table" then
    return false
  end

  local normalized = osc.normalize_state(record.state)
  if not normalized then
    return false
  end

  update_remote_context(ctx)

  local reason = non_empty(record.msg) or non_empty(record.kind) or non_empty(ev.reason)
  local task_key = non_empty(record.title)
  M.apply_block_state(block_id, normalized, {
    reason = reason,
    task_key = task_key,
    server = ctx.server,
    session_id = ctx.session_id,
  })
  return true
end

--- Handle a real Rex `terminal.child_exited` event with the safe-by-default queue runner policy.
---@param ctx rex.Ctx
---@param ev rex.event.terminal_child_exited
---@param handed_off? boolean
---@return boolean handled
function M.handle_child_exited(ctx, ev, handed_off)
  if type(ctx) ~= "table" or type(ev) ~= "table" then
    return false
  end
  local block_id = non_empty(ctx.block_id)
  if not block_id then
    return false
  end

  if state.runner_block_id == block_id then
    state.runner_active = false
    state.runner_block_id = nil
    state.runner_server = nil
    state.runner_session_id = nil
    return true
  end

  local binding = state.blocks[block_id]
  if not binding then
    return false
  end

  local crashed = ev.exit_code ~= nil and ev.exit_code ~= 0
  if handed_off == true and not crashed then
    binding.state = "done"
    state.blocks[block_id] = nil
    emit_policy_event({
      action = "free_slot",
      role = binding.role,
      block_id = binding.block_id,
      task_key = binding.task_key,
      run_id = binding.run_id,
      worktree_path = binding.worktree_path,
      cleanup_worktree_if_clean = not binding.in_place,
    })
    return true
  end

  local reason = crashed and "crash_without_handoff" or "exit_without_handoff"
  binding.state = crashed and "error" or "blocked"
  pause_role_for_binding(binding, reason, ev.error)
  refresh_block_label(binding)
  return true
end

--- Handle a real Rex `block_closed` event.
---@param ctx rex.Ctx
---@param ev rex.event.block_closed
---@return boolean handled
function M.handle_block_closed(ctx, ev)
  if type(ev) ~= "table" or not non_empty(ev.block_id) then
    return false
  end
  local merged_ctx = {
    block_id = ev.block_id,
    session_id = ctx and ctx.session_id or nil,
    server = ctx and ctx.server or nil,
  }
  return M.handle_child_exited(merged_ctx, { exit_code = 0 }, false)
end

--- Handle a real Rex `client_connection_changed` event (reconnect / device handoff).
---@param ctx rex.Ctx
---@param ev rex.event.client_connection_changed
---@return boolean handled
function M.handle_connection_changed(ctx, ev)
  if type(ev) ~= "table" then
    return false
  end
  update_remote_context(ctx)
  if ev.connection_state == "restored" then
    for _, binding in pairs(state.blocks) do
      refresh_block_label(binding)
    end
  end
  return true
end

--- Focus the Rex block of a blocked Supersonic agent via `session.focus_block`.
--- Checks tracked bindings first, then falls back to inspecting live terminal blocks
--- via `session.list_blocks` and `block.call("com.superlogical.terminal", "program_status")`.
---@param action_ctx? rex.Ctx
---@return string? focused_block_id
function M.jump_blocked(action_ctx)
  local host = assert(state.host, "supersonic.setup must be called before jump_blocked")
  local ctx = M.get_remote_context(action_ctx)

  for _, binding in pairs(state.blocks) do
    if binding.state == "blocked" or binding.state == "error" then
      local target = resolve_server_api(binding.server or ctx.server)
      target.session.focus_block({
        block_id = binding.block_id,
        session_id = binding.session_id or ctx.session_id,
      })
      return binding.block_id
    end
  end

  -- Fallback: inspect live terminal blocks for OSC 7501 `blocked`/`error` program status
  local target = resolve_server_api(ctx.server)
  if target.session and target.session.list_blocks and target.block and target.block.call then
    local listed = target.session.list_blocks({ session_id = ctx.session_id })
    if listed and type(listed.blocks) == "table" then
      for _, blk in ipairs(listed.blocks) do
        if blk.block_id and blk.creator_name == TERMINAL_CREATOR then
          local status_res = target.block.call(TERMINAL_CREATOR, "program_status", {
            block_id = blk.block_id,
            session_id = ctx.session_id,
          })
          if status_res and type(status_res.records) == "table" then
            for _, rec in ipairs(status_res.records) do
              if rec.state == "blocked" or rec.state == "error" then
                target.session.focus_block({
                  block_id = blk.block_id,
                  session_id = ctx.session_id,
                })
                return blk.block_id
              end
            end
          end
        end
      end
    end
  end

  if host.log then
    host.log("info", "No blocked Supersonic agents.")
  end
  return nil
end

--- Clear a paused role after human inspection so the queue runner may resume claiming work.
---@param role string
---@return boolean
function M.resume_role(role)
  if not state.paused_roles[role] then
    return false
  end
  state.paused_roles[role] = nil
  emit_policy_event({
    action = "resume_role",
    role = role,
  })
  return true
end

--- Queue entering the configured Rex key mode via `rex.client.queue("client.mode.enter", ...)`.
---@param once? boolean
---@return boolean
function M.enter_mode(once)
  local host = assert(state.host, "supersonic.setup must be called before enter_mode")
  if not state.config.mode or not host.client or not host.client.queue then
    return false
  end
  host.client.queue("client.mode.enter", {
    name = state.config.mode,
    once = once == true,
  })
  return true
end

--- Attach real Rex event listeners (`rex.on`).
--- NOTE: In Rex, `rex.on` is *script only* (`rex do <script>.lua`); calling `rex.on`
--- inside `~/.config/rex/init.lua` warns and does nothing, so `setup()` intentionally
--- does NOT call `rex.on`. Call `attach_events()` from a `rex do` watcher script.
---@param host? rex
function M.attach_events(host)
  local api = host or state.host or rex
  assert(api and api.on, "rex.on is required (call attach_events from a `rex do` script)")

  api.on("terminal.program_status_changed", function(ctx, ev)
    M.handle_program_status_changed(ctx, ev)
  end)

  api.on("terminal.child_exited", function(ctx, ev)
    M.handle_child_exited(ctx, ev)
  end)

  api.on("block_closed", function(ctx, ev)
    M.handle_block_closed(ctx, ev)
  end)

  api.on("client_connection_changed", function(ctx, ev)
    M.handle_connection_changed(ctx, ev)
  end)
end

--- Return the current plugin state (for inspection and testing).
---@return SupersonicState
function M.get_state()
  return state
end

---@param key string
---@return string
local function qualify_key(key)
  local mode = non_empty(state.config.mode)
  if mode and not key:find("/", 1, true) then
    return mode .. "/" .. key
  end
  return key
end

---@param raw_opts? SupersonicConfig
---@return SupersonicConfig
local function merge_config(raw_opts)
  ---@type SupersonicConfig
  local merged = {
    supersonic_bin = M.DEFAULT_CONFIG.supersonic_bin,
    cockpit_placement = M.DEFAULT_CONFIG.cockpit_placement,
    split_direction = M.DEFAULT_CONFIG.split_direction,
    split_side = M.DEFAULT_CONFIG.split_side,
    layer_bounds = { 0.1, 0.1, 0.8, 0.8 },
    worktree_root = M.DEFAULT_CONFIG.worktree_root,
    repo_root = M.DEFAULT_CONFIG.repo_root,
    in_place = M.DEFAULT_CONFIG.in_place,
    server_url = M.DEFAULT_CONFIG.server_url,
    default_agent = M.DEFAULT_CONFIG.default_agent,
    keybindings = {
      cockpit = M.DEFAULT_KEYBINDINGS.cockpit,
      cockpit_overlay = M.DEFAULT_KEYBINDINGS.cockpit_overlay,
      docs = M.DEFAULT_KEYBINDINGS.docs,
      calendar = M.DEFAULT_KEYBINDINGS.calendar,
      quick_launch = M.DEFAULT_KEYBINDINGS.quick_launch,
      toggle_runner = M.DEFAULT_KEYBINDINGS.toggle_runner,
      open_human_gates = M.DEFAULT_KEYBINDINGS.open_human_gates,
      open_web = M.DEFAULT_KEYBINDINGS.open_web,
      jump_blocked = M.DEFAULT_KEYBINDINGS.jump_blocked,
      status = M.DEFAULT_KEYBINDINGS.status,
    },
  }

  if not raw_opts then
    return merged
  end

  if raw_opts.supersonic_bin then
    merged.supersonic_bin = raw_opts.supersonic_bin
  end
  if raw_opts.remote_supersonic_bin then
    merged.remote_supersonic_bin = raw_opts.remote_supersonic_bin
  end
  if raw_opts.host_bins then
    local bins = {}
    for host_name, bin_path in pairs(raw_opts.host_bins) do
      bins[host_name] = bin_path
    end
    merged.host_bins = bins
  end
  if raw_opts.hosts then
    local hosts = {}
    for host_name, host_cfg in pairs(raw_opts.hosts) do
      hosts[host_name] = {
        supersonic_bin = host_cfg.supersonic_bin,
        repo_root = host_cfg.repo_root,
        worktree_root = host_cfg.worktree_root,
        cwd = host_cfg.cwd,
        endpoint = host_cfg.endpoint,
        endpoints = host_cfg.endpoints,
        id = host_cfg.id,
        icon = host_cfg.icon,
      }
    end
    merged.hosts = hosts
  end
  if raw_opts.server then
    merged.server = raw_opts.server
  end
  if raw_opts.session_id then
    merged.session_id = raw_opts.session_id
  end
  if raw_opts.cockpit_placement then
    merged.cockpit_placement = raw_opts.cockpit_placement
  end
  if raw_opts.split_direction then
    merged.split_direction = raw_opts.split_direction
  end
  if raw_opts.split_side then
    merged.split_side = raw_opts.split_side
  end
  if raw_opts.layer_bounds then
    merged.layer_bounds = raw_opts.layer_bounds
  end
  if raw_opts.worktree_root then
    merged.worktree_root = raw_opts.worktree_root
  end
  if raw_opts.repo_root then
    merged.repo_root = raw_opts.repo_root
  end
  if raw_opts.in_place ~= nil then
    merged.in_place = raw_opts.in_place
  end
  if raw_opts.server_url then
    merged.server_url = raw_opts.server_url
  end
  if raw_opts.project_id then
    merged.project_id = raw_opts.project_id
  end
  if raw_opts.board_id then
    merged.board_id = raw_opts.board_id
  end
  if raw_opts.default_agent then
    merged.default_agent = raw_opts.default_agent
  end
  if raw_opts.browser_command ~= nil then
    merged.browser_command = raw_opts.browser_command
  end
  if raw_opts.web_opener ~= nil then
    merged.web_opener = raw_opts.web_opener
  end
  if raw_opts.rex_bin then
    merged.rex_bin = raw_opts.rex_bin
  end
  if raw_opts.rex_open ~= nil then
    merged.rex_open = raw_opts.rex_open
  end
  if raw_opts.platform then
    merged.platform = raw_opts.platform
  end
  if raw_opts.mode then
    merged.mode = raw_opts.mode
  end
  if raw_opts.mode_exclusive ~= nil then
    merged.mode_exclusive = raw_opts.mode_exclusive
  end
  if raw_opts.run_id_generator then
    merged.run_id_generator = raw_opts.run_id_generator
  end
  if raw_opts.on_policy_event then
    merged.on_policy_event = raw_opts.on_policy_event
  end
  if raw_opts.keybindings then
    for k, v in pairs(raw_opts.keybindings) do
      merged.keybindings[k] = v
    end
  end

  return merged
end

--- Initialize the Supersonic plugin in `~/.config/rex/init.lua`.
--- Registers real Rex actions (`rex.action`), optional remote hosts (`rex.host`),
--- optional key mode (`rex.mode`), and keybindings (`rex.bind`).
---@param opts? SupersonicConfig
---@param api? rex
---@return SupersonicState
function M.setup(opts, api)
  local host = api or rex
  state = create_initial_state()
  state.host = host
  state.config = merge_config(opts)
  update_remote_context({
    server = state.config.server,
    session_id = state.config.session_id,
  })

  -- Register any remote Rex hosts that declare endpoints
  if host.host and state.config.hosts then
    local host_names = {}
    for label in pairs(state.config.hosts) do
      host_names[#host_names + 1] = label
    end
    table.sort(host_names)
    for _, label in ipairs(host_names) do
      local cfg = state.config.hosts[label]
      if cfg.endpoint or cfg.endpoints then
        host.host({
          label = label,
          endpoint = cfg.endpoint,
          endpoints = cfg.endpoints,
          id = cfg.id,
          icon = cfg.icon,
        })
      end
    end
  end

  -- 1. Open unified `supersonic tui` app in split / layer / window
  ---@param ctx? rex.Ctx
  ---@param args? table
  ---@param extra_args string[]
  ---@param label string
  ---@return { block_id: string }?
  local function open_tui_block(ctx, args, extra_args, label)
    local placement = (args and non_empty(args.placement))
      or state.config.cockpit_placement
      or "split"
    ---@cast placement SupersonicPlacement
    local remote_ctx = M.get_remote_context({
      server = (args and non_empty(args.server)) or (ctx and ctx.server) or nil,
      session_id = ctx and ctx.session_id or nil,
    })
    local bin = M.resolve_supersonic_bin(remote_ctx)
    local cwd = remote_ctx.cwd or (state.config.repo_root ~= "." and state.config.repo_root or nil)
    local cmd = { bin, "tui" }
    for _, flag in ipairs(extra_args) do
      cmd[#cmd + 1] = flag
    end
    local block_id, _, _, err = spawn_terminal_block({
      command = cmd,
      label = label,
      cwd = cwd,
      placement = placement,
      server = remote_ctx.server,
      session_id = remote_ctx.session_id,
    })
    if err then
      log_msg("error", "Failed to open " .. label .. ": " .. err)
      return nil
    end
    return { block_id = block_id }
  end

  host.action({
    name = "supersonic_cockpit",
    title = "Supersonic: Open TUI",
    description = "Open the unified Supersonic TUI app in a split, floating layer, or window",
    category = "Supersonic",
    keywords = "supersonic tui board cockpit workers runner",
    args = {
      placement = "string?",
      server = "string?",
      run = "boolean?",
    },
    run = function(ctx, args)
      local extra = {}
      if args and args.run == true then
        extra[#extra + 1] = "--run"
      end
      return open_tui_block(ctx, args, extra, "Supersonic TUI")
    end,
  })

  -- 1b. Open read-only Docs view (`supersonic tui --view docs`)
  host.action({
    name = "supersonic_docs",
    title = "Supersonic: Open Docs",
    description = "Open the read-only Supersonic Docs view in a split, floating layer, or window",
    category = "Supersonic",
    keywords = "supersonic tui docs documents pages markdown",
    args = {
      placement = "string?",
      server = "string?",
      doc = "string?",
    },
    run = function(ctx, args)
      local extra = { "--view", "docs" }
      local doc_id = args and non_empty(args.doc)
      if doc_id then
        extra[#extra + 1] = "--doc"
        extra[#extra + 1] = doc_id
      end
      return open_tui_block(ctx, args, extra, "Supersonic Docs")
    end,
  })

  -- 1c. Open read-only Calendar view (`supersonic tui --view calendar`)
  host.action({
    name = "supersonic_calendar",
    title = "Supersonic: Open Calendar",
    description = "Open the read-only Supersonic Calendar view in a split, layer, or window",
    category = "Supersonic",
    keywords = "supersonic tui calendar events schedule deadlines",
    args = {
      placement = "string?",
      server = "string?",
    },
    run = function(ctx, args)
      return open_tui_block(ctx, args, { "--view", "calendar" }, "Supersonic Calendar")
    end,
  })

  -- 2. Quick-launch a task (direct worktree spawn or interactive TUI picker)
  host.action({
    name = "supersonic_quick_launch",
    title = "Supersonic: Quick Launch Task",
    description = "Launch a Supersonic task into a CLI-managed Git worktree or interactive picker",
    category = "Supersonic",
    keywords = "supersonic task launch worktree agent",
    args = {
      task_key = "string?",
      role = "string?",
      agent = "string?",
      in_place = "boolean?",
      server = "string?",
    },
    run = function(ctx, args)
      if args and non_empty(args.task_key) then
        local binding = M.spawn_task({
          task_key = args.task_key,
          role = non_empty(args.role) or "developer",
          agent = non_empty(args.agent),
          in_place = args.in_place,
          server = non_empty(args.server),
        }, ctx)
        return binding
      end

      local remote_ctx = M.get_remote_context({
        server = (args and non_empty(args.server)) or (ctx and ctx.server) or nil,
        session_id = ctx and ctx.session_id or nil,
      })
      local bin = M.resolve_supersonic_bin(remote_ctx)
      local cwd = remote_ctx.cwd
        or (state.config.repo_root ~= "." and state.config.repo_root or nil)
      local block_id, _, _, err = spawn_terminal_block({
        command = { bin, "tui", "--quick-launch" },
        label = "Supersonic Quick Launch",
        cwd = cwd,
        placement = "layer",
        server = remote_ctx.server,
        session_id = remote_ctx.session_id,
      })
      if err then
        log_msg("error", "Failed to open Supersonic quick launch: " .. err)
        return nil
      end
      return { block_id = block_id }
    end,
  })

  -- 3. Toggle the unified Supersonic TUI with autonomous queue runner enabled (`supersonic tui --run`)
  host.action({
    name = "supersonic_toggle_runner",
    title = "Supersonic: Toggle Queue Runner",
    description = "Start or stop the unified Supersonic TUI with the autonomous queue runner enabled",
    category = "Supersonic",
    keywords = "supersonic tui runner queue autonomous workers",
    args = {
      server = "string?",
    },
    run = function(ctx, args)
      if state.runner_active then
        if state.runner_block_id then
          local target = resolve_server_api(state.runner_server)
          if target.call then
            local close_session = state.runner_session_id or (ctx and ctx.session_id) or ""
            target.call("block.close", {
              block_id = state.runner_block_id,
              session_id = close_session,
            })
          end
        end
        state.runner_active = false
        state.runner_block_id = nil
        state.runner_server = nil
        state.runner_session_id = nil
        log_msg("info", "Supersonic autonomous queue runner stopped.")
        return { runner_active = false }
      end

      local remote_ctx = M.get_remote_context({
        server = (args and non_empty(args.server)) or (ctx and ctx.server) or nil,
        session_id = ctx and ctx.session_id or nil,
      })
      local bin = M.resolve_supersonic_bin(remote_ctx)
      local cwd = remote_ctx.cwd
        or (state.config.repo_root ~= "." and state.config.repo_root or nil)
      local block_id, _, _, err = spawn_terminal_block({
        command = { bin, "tui", "--run" },
        label = "Supersonic TUI",
        cwd = cwd,
        placement = state.config.cockpit_placement or "split",
        server = remote_ctx.server,
        session_id = remote_ctx.session_id,
      })
      if err then
        log_msg("error", "Failed to start Supersonic TUI runner: " .. err)
        return nil
      end
      state.runner_active = true
      state.runner_block_id = block_id
      state.runner_server = remote_ctx.server
      state.runner_session_id = remote_ctx.session_id
      return { runner_active = true, block_id = block_id }
    end,
  })

  -- 4. Open human-gated tasks in the browser (human-gate security boundary preserved)
  host.action({
    name = "supersonic_open_human_gates",
    title = "Supersonic: Open Human Gates",
    description = "Open human-gated Supersonic tasks in the browser for approval",
    category = "Supersonic",
    keywords = "supersonic human gate approval browser",
    args = {
      server = "string?",
      cwd = "string?",
      project_id = "string?",
      board_id = "string?",
      server_url = "string?",
      external = "boolean?",
    },
    run = function(ctx, args)
      return M.open_human_gates({
        server = args and non_empty(args.server) or nil,
        cwd = args and non_empty(args.cwd) or nil,
        project_id = args and non_empty(args.project_id) or nil,
        board_id = args and non_empty(args.board_id) or nil,
        server_url = args and non_empty(args.server_url) or nil,
        external = args and args.external == true or nil,
      }, ctx)
    end,
  })

  -- 4b. Open the active workspace's Supersonic web app (board, project, task, or view)
  host.action({
    name = "supersonic_open_web",
    title = "Supersonic: Open in Web",
    description = "Open the Supersonic web app for the active workspace, board, or task",
    category = "Supersonic",
    keywords = "supersonic web open browser board project url",
    args = {
      server = "string?",
      cwd = "string?",
      task = "string?",
      view = "string?",
      project_id = "string?",
      board_id = "string?",
      server_url = "string?",
      external = "boolean?",
    },
    run = function(ctx, args)
      return M.open_web({
        server = args and non_empty(args.server) or nil,
        cwd = args and non_empty(args.cwd) or nil,
        task = args and non_empty(args.task) or nil,
        view = normalize_web_view(args and non_empty(args.view) or nil),
        project_id = args and non_empty(args.project_id) or nil,
        board_id = args and non_empty(args.board_id) or nil,
        server_url = args and non_empty(args.server_url) or nil,
        external = args and args.external == true or nil,
      }, ctx)
    end,
  })

  -- 5. Jump to / focus a blocked agent block
  host.action({
    name = "supersonic_jump_blocked",
    title = "Supersonic: Jump to Blocked Agent",
    description = "Focus the Rex block of a blocked Supersonic agent",
    category = "Supersonic",
    keywords = "supersonic blocked focus agent",
    run = function(ctx)
      local block_id = M.jump_blocked(ctx)
      return { block_id = block_id }
    end,
  })

  -- 6. Resume a role paused by the queue runner's safe-by-default policy
  host.action({
    name = "supersonic_resume_role",
    title = "Supersonic: Resume Paused Role",
    description = "Resume a Supersonic role paused after a blocked or exited agent",
    category = "Supersonic",
    keywords = "supersonic resume paused role",
    args = {
      role = "string",
    },
    run = function(_, args)
      local role = args and non_empty(args.role)
      if role then
        return { resumed = M.resume_role(role), role = role }
      end
      return { resumed = false }
    end,
  })

  -- 7. Check local or remote `supersonic status` diagnostics via `rex.exec` + `rex.log`
  host.action({
    name = "supersonic_status",
    title = "Supersonic: Check Status",
    description = "Run supersonic status via rex.exec and log auth, project, and binary diagnostics",
    category = "Supersonic",
    keywords = "supersonic status auth diagnostics health doctor",
    args = {
      server = "string?",
      cwd = "string?",
    },
    run = function(ctx, args)
      return M.check_status({
        server = args and non_empty(args.server) or nil,
        cwd = args and non_empty(args.cwd) or nil,
      }, ctx)
    end,
  })

  -- Declare optional Rex key mode when configured
  if non_empty(state.config.mode) and host.mode then
    host.mode(state.config.mode, {
      exclusive = state.config.mode_exclusive == true,
    })
  end

  -- Register keybindings using real `rex.bind(key, action, args)` with `"mode/key"` strings
  local kb = state.config.keybindings
  if host.bind and kb then
    if type(kb.cockpit) == "string" then
      host.bind(qualify_key(kb.cockpit), "supersonic_cockpit")
    end
    if type(kb.cockpit_overlay) == "string" then
      host.bind(qualify_key(kb.cockpit_overlay), "supersonic_cockpit", { placement = "layer" })
    end
    if type(kb.docs) == "string" then
      host.bind(qualify_key(kb.docs), "supersonic_docs")
    end
    if type(kb.calendar) == "string" then
      host.bind(qualify_key(kb.calendar), "supersonic_calendar")
    end
    if type(kb.quick_launch) == "string" then
      host.bind(qualify_key(kb.quick_launch), "supersonic_quick_launch")
    end
    if type(kb.toggle_runner) == "string" then
      host.bind(qualify_key(kb.toggle_runner), "supersonic_toggle_runner")
    end
    if type(kb.open_human_gates) == "string" then
      host.bind(qualify_key(kb.open_human_gates), "supersonic_open_human_gates")
    end
    if type(kb.open_web) == "string" then
      host.bind(qualify_key(kb.open_web), "supersonic_open_web")
    end
    if type(kb.jump_blocked) == "string" then
      host.bind(qualify_key(kb.jump_blocked), "supersonic_jump_blocked")
    end
    if type(kb.status) == "string" then
      host.bind(qualify_key(kb.status), "supersonic_status")
    end
  end

  return state
end

return M
