--- Official Supersonic Lua plugin adapter for Rex.
--- Bridges Rex commands, keybindings, `rex run` worktree spawns, and
--- OSC 7501 / OSC 7577 status/resume protocols with the shared `supersonic` CLI.

local osc = require("supersonic.osc")

---@class SupersonicStatus
---@field task_key? string
---@field role? string
---@field state? RexOsc7501State
---@field blocked_count? integer
---@field human_gated_count? integer
---@field runner_active? boolean
---@field paused_roles_count? integer

---@class SupersonicKeybindings
---@field cockpit? string | false
---@field cockpit_overlay? string | false
---@field quick_launch? string | false
---@field toggle_runner? string | false
---@field open_human_gates? string | false
---@field jump_blocked? string | false

---@class SupersonicHostConfig
---@field supersonic_bin? string
---@field repo_root? string
---@field worktree_root? string
---@field cwd? string
---@field remote? string | boolean

---@class SupersonicConfig
---@field supersonic_bin? string
---@field remote_supersonic_bin? string
---@field host_bins? table<string, string>
---@field hosts? table<string, SupersonicHostConfig>
---@field server? string
---@field remote? string | boolean
---@field session_id? string
---@field cockpit_placement? RexPlacement
---@field worktree_root? string
---@field repo_root? string
---@field in_place? boolean
---@field server_url? string
---@field project_id? string
---@field board_id? string
---@field default_agent? string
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
---@field placement? RexPlacement
---@field pane_id? string
---@field tab_id? string
---@field server? string
---@field remote? string | boolean
---@field session_id? string
---@field env? table<string, string>

---@class SupersonicPaneBinding
---@field pane_id string
---@field tab_id? string
---@field task_key string
---@field task_id? string
---@field role string
---@field run_id string
---@field worktree_path string
---@field in_place boolean
---@field state RexOsc7501State
---@field reason? string
---@field resume_id? string
---@field resume_command? string
---@field server? string
---@field remote? string | boolean
---@field session_id? string

---@class SupersonicOpenResult
---@field opened boolean
---@field method "host.open_url" | "osc8_fallback"
---@field url string
---@field fallback? string

---@class SupersonicPausedRole
---@field role string
---@field pane_id string
---@field task_key string
---@field task_id? string
---@field run_id string
---@field worktree_path string
---@field reason "blocked" | "error" | "crash_without_handoff" | "exit_without_handoff"
---@field detail? string
---@field preserve_pane boolean
---@field preserve_worktree boolean

---@class SupersonicPolicyEvent
---@field action "pause_role" | "free_slot" | "resume_role" | "human_gate_alert"
---@field role? string
---@field pane_id? string
---@field task_key? string
---@field run_id? string
---@field worktree_path? string
---@field reason? string
---@field preserve_pane? boolean
---@field preserve_worktree? boolean
---@field cleanup_worktree_if_clean? boolean

---@class SupersonicState
---@field host? RexApi
---@field config SupersonicConfig
---@field remote_context RexRemoteContext
---@field panes table<string, SupersonicPaneBinding>
---@field paused_roles table<string, SupersonicPausedRole>
---@field runner_active boolean
---@field runner_pane_id? string
---@field active_task_key? string
---@field active_role? string
---@field human_gated_count integer
---@field manual_blocked_count integer
---@field policy_events SupersonicPolicyEvent[]
---@field next_pane_seq integer
---@field next_run_seq integer

local M = {}

M.version = "0.1.0"
M.osc = osc

---@type SupersonicKeybindings
M.DEFAULT_KEYBINDINGS = {
  cockpit = "ctrl+alt+s",
  cockpit_overlay = "ctrl+alt+o",
  quick_launch = "ctrl+alt+l",
  toggle_runner = "ctrl+alt+r",
  open_human_gates = "ctrl+alt+h",
  jump_blocked = "ctrl+alt+b",
}

---@type SupersonicConfig
M.DEFAULT_CONFIG = {
  supersonic_bin = "supersonic",
  cockpit_placement = "split",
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
    panes = {},
    paused_roles = {},
    runner_active = false,
    runner_pane_id = nil,
    active_task_key = nil,
    active_role = nil,
    human_gated_count = 0,
    manual_blocked_count = 0,
    policy_events = {},
    next_pane_seq = 0,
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

---@param ctx? table
---@return RexRemoteContext
local function update_remote_context(ctx)
  if type(ctx) ~= "table" then
    return state.remote_context
  end

  local server = non_empty(ctx.server) or non_empty(ctx.host)
  if not server and type(ctx.remote) == "string" then
    server = non_empty(ctx.remote)
  end
  if server then
    state.remote_context.server = server
  end

  if ctx.remote ~= nil then
    state.remote_context.remote = ctx.remote
  elseif server and state.remote_context.remote == nil then
    state.remote_context.remote = true
  end

  local session_id = non_empty(ctx.session_id) or non_empty(ctx.session)
  if session_id then
    state.remote_context.session_id = session_id
  end

  local cwd = non_empty(ctx.cwd)
  if cwd then
    state.remote_context.cwd = cwd
  end

  return state.remote_context
end

--- Update the active remote `rex-server` / session context (e.g. over SSH or Tailscale).
---@param ctx RexRemoteContext
---@return RexRemoteContext
function M.set_remote_context(ctx)
  return update_remote_context(ctx)
end

--- Resolve the active remote `rex-server` context from explicit overrides, live host context,
--- tracked session state, and static plugin configuration.
---@param overrides? RexRemoteContext
---@return RexRemoteContext
function M.get_remote_context(overrides)
  local live = nil
  if state.host and state.host.get_active_context then
    live = state.host.get_active_context()
  end

  local server = (overrides and (non_empty(overrides.server) or non_empty(overrides.host)))
    or (overrides and type(overrides.remote) == "string" and non_empty(overrides.remote))
    or (live and (non_empty(live.server) or non_empty(live.host)))
    or (live and type(live.remote) == "string" and non_empty(live.remote))
    or non_empty(state.remote_context.server)
    or non_empty(state.config.server)
    or (type(state.config.remote) == "string" and non_empty(state.config.remote))
    or nil

  local host_cfg = get_host_config(server)

  ---@type string | boolean | nil
  local remote = nil
  if overrides and overrides.remote ~= nil then
    remote = overrides.remote
  elseif live and live.remote ~= nil then
    remote = live.remote
  elseif state.remote_context.remote ~= nil then
    remote = state.remote_context.remote
  elseif host_cfg and host_cfg.remote ~= nil then
    remote = host_cfg.remote
  elseif state.config.remote ~= nil then
    remote = state.config.remote
  elseif server ~= nil then
    remote = true
  end

  local session_id = (overrides and non_empty(overrides.session_id))
    or (live and non_empty(live.session_id))
    or non_empty(state.remote_context.session_id)
    or non_empty(state.config.session_id)
    or nil

  local cwd = (overrides and non_empty(overrides.cwd))
    or (live and non_empty(live.cwd))
    or (host_cfg and (non_empty(host_cfg.cwd) or non_empty(host_cfg.repo_root)))
    or non_empty(state.remote_context.cwd)
    or nil

  return {
    server = server,
    remote = remote,
    session_id = session_id,
    cwd = cwd,
  }
end

--- Resolve the `supersonic` binary path for the active or target remote `rex-server`.
---@param overrides? RexRemoteContext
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
  if (server ~= nil or ctx.remote) and non_empty(state.config.remote_supersonic_bin) then
    return state.config.remote_supersonic_bin
  end
  return non_empty(state.config.supersonic_bin) or "supersonic"
end

---@param base_opts RexRunOpts
---@param overrides? RexRemoteContext
---@return RexRunOpts, RexRemoteContext
local function build_run_opts(base_opts, overrides)
  local ctx = M.get_remote_context(overrides)
  ---@type RexRunOpts
  local opts = {
    cwd = base_opts.cwd,
    env = base_opts.env,
    placement = base_opts.placement,
    title = base_opts.title,
    direction = base_opts.direction,
    pane_id = base_opts.pane_id,
    tab_id = base_opts.tab_id,
    resume_id = base_opts.resume_id,
  }

  if not opts.cwd then
    local repo_root = state.config.repo_root
    if ctx.cwd then
      opts.cwd = ctx.cwd
    elseif repo_root and repo_root ~= "" and repo_root ~= "." then
      opts.cwd = repo_root
    end
  end
  if ctx.server then
    opts.server = ctx.server
  end
  if ctx.remote ~= nil then
    opts.remote = ctx.remote
  end
  if ctx.session_id then
    opts.session_id = ctx.session_id
  end

  return opts, ctx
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

---@return integer
local function count_blocked_panes()
  local count = 0
  for _, binding in pairs(state.panes) do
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

---@param level RexNotifyLevel
---@param message string
local function notify(level, message)
  if state.host and state.host.notify then
    state.host.notify(level, message)
  end
end

---@param binding SupersonicPaneBinding
---@return string
function M.format_pane_badge(binding)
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

---@param binding? SupersonicPaneBinding
local function refresh_statuses(binding)
  local host = state.host
  if not host then
    return
  end

  if binding then
    local badge = M.format_pane_badge(binding)
    if host.set_pane_status then
      host.set_pane_status(binding.pane_id, badge)
    end
    if binding.tab_id and host.set_tab_status then
      host.set_tab_status(binding.tab_id, badge)
    end
  end

  local blocked_count = math.max(count_blocked_panes(), state.manual_blocked_count)
  local global_badge = M.format_status({
    task_key = state.active_task_key,
    role = state.active_role,
    blocked_count = blocked_count,
    human_gated_count = state.human_gated_count,
    runner_active = state.runner_active,
    paused_roles_count = count_paused_roles(),
  })
  host.set_status("supersonic", global_badge)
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

--- Build a browser deep-link to human-gated tasks (never using shell-stored approval credentials).
---@param opts? { server_url?: string, project_id?: string, board_id?: string }
---@return string
function M.build_human_gates_url(opts)
  local base = (opts and opts.server_url) or state.config.server_url or "https://gosupersonic.sh"
  base = base:gsub("/+$", "")
  local project_id = (opts and opts.project_id) or state.config.project_id
  local board_id = (opts and opts.board_id) or state.config.board_id

  if project_id and project_id ~= "" and board_id and board_id ~= "" then
    return string.format("%s/projects/%s/boards/%s?filter=human_gated", base, project_id, board_id)
  end
  if project_id and project_id ~= "" then
    return string.format("%s/projects/%s?filter=human_gated", base, project_id)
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

--- Open human-gated Supersonic tasks in the local client browser via `host.open_url(url)`,
--- falling back to an OSC 8 hyperlink + printable URL when `host.open_url` is unavailable.
---@param opts? { server_url?: string, project_id?: string, board_id?: string }
---@return SupersonicOpenResult
function M.open_human_gates(opts)
  local host = assert(state.host, "supersonic.setup must be called before open_human_gates")
  local url = M.build_human_gates_url(opts)

  if host.open_url then
    local ok, result = pcall(host.open_url, url)
    if ok and result ~= false then
      return {
        opened = true,
        method = "host.open_url",
        url = url,
      }
    end
  end

  local fallback = M.format_browser_fallback(url, "Open Supersonic human gates")
  if host.write_output then
    host.write_output(fallback .. "\n")
  end
  notify("info", "Open Supersonic human gates in your browser: " .. fallback)
  return {
    opened = false,
    method = "osc8_fallback",
    url = url,
    fallback = fallback,
  }
end

--- Generate a unique per-pane `SUPERSONIC_RUN_ID`.
---@return string
function M.generate_run_id()
  if state.config.run_id_generator then
    return state.config.run_id_generator()
  end
  state.next_run_seq = state.next_run_seq + 1
  return string.format("rex-run-%d-%06d", os.time(), state.next_run_seq)
end

--- Spawn a connected agent for a task via `rex run` into a CLI-managed Git worktree
--- (or in-place when `in_place = true`) with a dedicated per-pane `SUPERSONIC_RUN_ID`.
---@param task_spec SupersonicTaskSpec
---@return SupersonicPaneBinding
function M.spawn_task(task_spec)
  local host = assert(state.host, "supersonic.setup must be called before spawn_task")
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
    server = task_spec.server,
    remote = task_spec.remote,
    session_id = task_spec.session_id,
    cwd = task_spec.cwd,
  })
  local host_cfg = get_host_config(ctx.server)

  local repo_root = non_empty(task_spec.repo_root)
    or (host_cfg and (non_empty(host_cfg.repo_root) or non_empty(host_cfg.cwd)))
    or ((ctx.server ~= nil or ctx.remote) and non_empty(ctx.cwd))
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
  local cmd = task_spec.command
  if not cmd then
    cmd = { bin, "tui", "--quick-launch", "--task", task_key, "--role", role }
    if task_spec.agent and task_spec.agent ~= "" then
      cmd[#cmd + 1] = "--agent"
      cmd[#cmd + 1] = task_spec.agent
    elseif state.config.default_agent and state.config.default_agent ~= "" then
      cmd[#cmd + 1] = "--agent"
      cmd[#cmd + 1] = state.config.default_agent
    end
    if in_place then
      cmd[#cmd + 1] = "--in-place"
    end
  end

  -- Rely on persistent remote `~/.config/supersonic/credentials.json` rather than ephemeral
  -- shell credential exports that drop across SSH reconnects or `session.restore`.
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

  local run_opts = build_run_opts({
    cwd = non_empty(task_spec.cwd) or worktree_path,
    env = env,
    placement = task_spec.placement or "split",
    title = string.format("%s (%s)", task_key, role),
    pane_id = task_spec.pane_id,
    tab_id = task_spec.tab_id,
  }, ctx)

  local handle = host.run(cmd, run_opts)

  local pane_id = task_spec.pane_id or (handle and handle.id)
  if not pane_id then
    state.next_pane_seq = state.next_pane_seq + 1
    pane_id = string.format("pane-%d", state.next_pane_seq)
  end

  local bound_server = (handle and non_empty(handle.server)) or ctx.server
  ---@type string | boolean | nil
  local bound_remote = ctx.remote
  if handle and handle.remote ~= nil then
    bound_remote = handle.remote
  end
  local bound_session_id = (handle and non_empty(handle.session_id)) or ctx.session_id

  ---@type SupersonicPaneBinding
  local binding = {
    pane_id = pane_id,
    tab_id = task_spec.tab_id or (handle and handle.tab_id),
    task_key = task_key,
    task_id = task_spec.task_id,
    role = role,
    run_id = run_id,
    worktree_path = worktree_path,
    in_place = in_place == true,
    state = "working",
    server = bound_server,
    remote = bound_remote,
    session_id = bound_session_id,
  }

  state.panes[pane_id] = binding
  state.active_task_key = task_key
  state.active_role = role
  refresh_statuses(binding)
  return binding
end

---@param binding SupersonicPaneBinding
---@param reason "blocked" | "error" | "crash_without_handoff" | "exit_without_handoff"
---@param detail? string
local function pause_role_for_binding(binding, reason, detail)
  ---@type SupersonicPausedRole
  local paused = {
    role = binding.role,
    pane_id = binding.pane_id,
    task_key = binding.task_key,
    task_id = binding.task_id,
    run_id = binding.run_id,
    worktree_path = binding.worktree_path,
    reason = reason,
    detail = detail,
    preserve_pane = true,
    preserve_worktree = true,
  }
  state.paused_roles[binding.role] = paused

  emit_policy_event({
    action = "pause_role",
    role = binding.role,
    pane_id = binding.pane_id,
    task_key = binding.task_key,
    run_id = binding.run_id,
    worktree_path = binding.worktree_path,
    reason = reason,
    preserve_pane = true,
    preserve_worktree = true,
  })

  local suffix = detail and detail ~= "" and (" (" .. detail .. ")") or ""
  notify(
    "warn",
    string.format(
      "Supersonic paused role %s for %s: %s%s. Pane and worktree preserved at %s.",
      binding.role,
      binding.task_key,
      reason,
      suffix,
      binding.worktree_path
    )
  )
end

---@class SupersonicPaneStateMeta
---@field reason? string
---@field task_key? string
---@field role? string
---@field run_id? string
---@field tab_id? string
---@field server? string
---@field remote? string | boolean
---@field session_id? string
---@field worktree_path? string

---@param pane_id string
---@param new_state RexOsc7501State
---@param meta? SupersonicPaneStateMeta
---@return SupersonicPaneBinding?
function M.apply_pane_state(pane_id, new_state, meta)
  local binding = state.panes[pane_id]
  if not binding then
    if not (meta and meta.task_key and meta.task_key ~= "") then
      return nil
    end
    local ctx = M.get_remote_context({
      server = meta.server,
      remote = meta.remote,
      session_id = meta.session_id,
    })
    binding = {
      pane_id = pane_id,
      tab_id = meta.tab_id,
      task_key = meta.task_key,
      role = meta.role or "developer",
      run_id = meta.run_id or M.generate_run_id(),
      worktree_path = non_empty(meta.worktree_path) or M.build_worktree_path(meta.task_key),
      in_place = state.config.in_place == true,
      state = new_state,
      server = ctx.server,
      remote = ctx.remote,
      session_id = ctx.session_id,
    }
    state.panes[pane_id] = binding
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
    if meta and meta.tab_id and meta.tab_id ~= "" then
      binding.tab_id = meta.tab_id
    end
    if meta and non_empty(meta.worktree_path) then
      binding.worktree_path = meta.worktree_path
    end
    if meta and non_empty(meta.server) then
      binding.server = meta.server
    end
    if meta and meta.remote ~= nil then
      binding.remote = meta.remote
    elseif binding.server and binding.remote == nil then
      binding.remote = true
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

  refresh_statuses(binding)
  return binding
end

--- Handle Rex `pane.osc` events for OSC 7501 (Program Status) and OSC 7577 (Program Resume).
---@param payload table
---@return boolean handled
function M.handle_osc(payload)
  if type(payload) ~= "table" then
    return false
  end

  local pane_id = payload.pane_id
  if type(pane_id) ~= "string" or pane_id == "" then
    return false
  end

  local code = payload.code
  local data = payload.data or payload.sequence or payload.raw
  if type(data) ~= "string" then
    return false
  end

  if code == nil then
    local extracted_code = osc.extract_osc(data)
    code = extracted_code
  end

  local payload_server = non_empty(payload.server) or non_empty(payload.host)
  local payload_session_id = non_empty(payload.session_id) or non_empty(payload.session)

  if code == 7501 then
    local msg = osc.parse_7501(data)
    if not msg then
      return false
    end
    local server = non_empty(msg.server) or payload_server
    local session_id = non_empty(msg.session_id) or payload_session_id
    if server or session_id or payload.remote ~= nil then
      update_remote_context({
        server = server,
        remote = payload.remote,
        session_id = session_id,
      })
    end
    M.apply_pane_state(pane_id, msg.state, {
      reason = msg.reason,
      task_key = msg.task_key,
      role = msg.role,
      run_id = msg.run_id,
      tab_id = payload.tab_id,
      server = server,
      remote = payload.remote,
      session_id = session_id,
    })
    return true
  end

  if code == 7577 then
    local msg = osc.parse_7577(data)
    if not msg then
      return false
    end
    local server = non_empty(msg.server) or payload_server
    local session_id = non_empty(msg.session_id) or payload_session_id
    if server or session_id or payload.remote ~= nil then
      update_remote_context({
        server = server,
        remote = payload.remote,
        session_id = session_id,
      })
    end
    local ctx = M.get_remote_context({
      server = server,
      remote = payload.remote,
      session_id = session_id,
    })
    local binding = state.panes[pane_id]
    if not binding and msg.task_key and msg.task_key ~= "" then
      binding = {
        pane_id = pane_id,
        tab_id = payload.tab_id,
        task_key = msg.task_key,
        role = msg.role or "developer",
        run_id = msg.run_id or M.generate_run_id(),
        worktree_path = msg.cwd or M.build_worktree_path(msg.task_key),
        in_place = state.config.in_place == true,
        state = "idle",
        server = ctx.server,
        remote = ctx.remote,
        session_id = ctx.session_id,
      }
      state.panes[pane_id] = binding
    end
    if binding then
      binding.resume_id = msg.resume_id or binding.resume_id
      binding.resume_command = msg.command or binding.resume_command
      if msg.cwd and msg.cwd ~= "" then
        binding.worktree_path = msg.cwd
      end
      if msg.run_id and msg.run_id ~= "" then
        binding.run_id = msg.run_id
      end
      if non_empty(payload.tab_id) then
        binding.tab_id = payload.tab_id
      end
      if server then
        binding.server = server
      elseif not binding.server and ctx.server then
        binding.server = ctx.server
      end
      if payload.remote ~= nil then
        binding.remote = payload.remote
      elseif binding.server and binding.remote == nil then
        binding.remote = true
      end
      if session_id then
        binding.session_id = session_id
      elseif not binding.session_id and ctx.session_id then
        binding.session_id = ctx.session_id
      end
      refresh_statuses(binding)
    end
    return true
  end

  return false
end

--- Handle structured Rex `pane.status` events.
---@param payload table
---@return boolean
function M.handle_pane_status(payload)
  if type(payload) ~= "table" or type(payload.pane_id) ~= "string" then
    return false
  end
  local normalized = osc.normalize_state(payload.state or payload.status)
  if not normalized then
    return false
  end
  local server = non_empty(payload.server) or non_empty(payload.host)
  local session_id = non_empty(payload.session_id) or non_empty(payload.session)
  if server or session_id or payload.remote ~= nil then
    update_remote_context({
      server = server,
      remote = payload.remote,
      session_id = session_id,
    })
  end
  M.apply_pane_state(payload.pane_id, normalized, {
    reason = payload.reason,
    task_key = payload.task_key,
    role = payload.role,
    run_id = payload.run_id,
    tab_id = payload.tab_id,
    server = server,
    remote = payload.remote,
    session_id = session_id,
  })
  return true
end

--- Handle Rex `pane.exit` / `pane.closed` events with the queue runner's safe-by-default policy.
---@param payload table
---@return boolean
function M.handle_pane_exit(payload)
  if type(payload) ~= "table" or type(payload.pane_id) ~= "string" then
    return false
  end

  local pane_id = payload.pane_id
  if state.runner_pane_id == pane_id then
    state.runner_active = false
    state.runner_pane_id = nil
    refresh_statuses()
    return true
  end

  local binding = state.panes[pane_id]
  if not binding then
    return false
  end

  local exit_code = payload.exit_code
  local handed_off = payload.handed_off == true
  local crashed = exit_code ~= nil and exit_code ~= 0

  if handed_off and not crashed then
    binding.state = "done"
    state.panes[pane_id] = nil
    emit_policy_event({
      action = "free_slot",
      role = binding.role,
      pane_id = binding.pane_id,
      task_key = binding.task_key,
      run_id = binding.run_id,
      worktree_path = binding.worktree_path,
      cleanup_worktree_if_clean = not binding.in_place,
    })
    refresh_statuses()
    return true
  end

  local reason = crashed and "crash_without_handoff" or "exit_without_handoff"
  binding.state = crashed and "error" or "blocked"
  pause_role_for_binding(binding, reason, payload.reason)
  refresh_statuses(binding)
  return true
end

---@param pane_id string
---@param resume_id? string
---@param run_id? string
---@return SupersonicPaneBinding?, string?
local function find_existing_binding(pane_id, resume_id, run_id)
  if state.panes[pane_id] then
    return state.panes[pane_id], pane_id
  end
  if resume_id and resume_id ~= "" then
    for existing_id, existing in pairs(state.panes) do
      if existing.resume_id == resume_id then
        return existing, existing_id
      end
    end
  end
  if run_id and run_id ~= "" then
    for existing_id, existing in pairs(state.panes) do
      if existing.run_id == run_id then
        return existing, existing_id
      end
    end
  end
  return nil, nil
end

--- Handle Rex `session.restore` / `session.reconnect` / `session.attach` events,
--- preserving remote `rex-server` / session IDs and pane-to-task bindings across
--- SSH drops, Tailscale reconnects, and macOS <-> iOS device handoffs.
---@param payload table
---@return integer restored_count
function M.handle_session_restore(payload)
  if type(payload) ~= "table" then
    return 0
  end

  update_remote_context(payload)

  if non_empty(payload.runner_pane_id) then
    state.runner_active = true
    state.runner_pane_id = payload.runner_pane_id
  end

  if type(payload.panes) ~= "table" then
    refresh_statuses()
    return 0
  end

  local payload_server = non_empty(payload.server) or non_empty(payload.host)
  local payload_session_id = non_empty(payload.session_id) or non_empty(payload.session)

  local restored = 0
  for _, entry in ipairs(payload.panes) do
    if type(entry) == "table" and type(entry.pane_id) == "string" then
      if entry.is_runner == true then
        state.runner_active = true
        state.runner_pane_id = entry.pane_id
      end

      local parsed_7577 = nil
      if type(entry.osc_7577) == "string" then
        parsed_7577 = osc.parse_7577(entry.osc_7577)
      end

      local parsed_7501 = nil
      if type(entry.osc_7501) == "string" then
        parsed_7501 = osc.parse_7501(entry.osc_7501)
      end

      local candidate_resume_id = non_empty(entry.resume_id)
        or (parsed_7577 and non_empty(parsed_7577.resume_id))
      local candidate_run_id = non_empty(entry.run_id)
        or (parsed_7577 and non_empty(parsed_7577.run_id))
        or (parsed_7501 and non_empty(parsed_7501.run_id))

      local existing, old_pane_id =
        find_existing_binding(entry.pane_id, candidate_resume_id, candidate_run_id)

      local task_key = non_empty(entry.task_key)
        or (parsed_7577 and non_empty(parsed_7577.task_key))
        or (parsed_7501 and non_empty(parsed_7501.task_key))
        or (existing and existing.task_key)

      if task_key and task_key ~= "" then
        local role = non_empty(entry.role)
          or (parsed_7577 and non_empty(parsed_7577.role))
          or (parsed_7501 and non_empty(parsed_7501.role))
          or (existing and existing.role)
          or "developer"

        local run_id = candidate_run_id or (existing and existing.run_id) or M.generate_run_id()

        local worktree_path = non_empty(entry.worktree_path)
          or non_empty(entry.cwd)
          or (parsed_7577 and non_empty(parsed_7577.cwd))
          or (existing and existing.worktree_path)
          or M.build_worktree_path(task_key)

        local in_place = false
        if entry.in_place ~= nil then
          in_place = entry.in_place == true
        elseif existing then
          in_place = existing.in_place
        end

        local pane_state = osc.normalize_state(entry.state)
          or (parsed_7501 and parsed_7501.state)
          or (existing and existing.state)
          or "idle"

        local server = non_empty(entry.server)
          or non_empty(entry.host)
          or (parsed_7577 and non_empty(parsed_7577.server))
          or (parsed_7501 and non_empty(parsed_7501.server))
          or payload_server
          or (existing and existing.server)
          or state.remote_context.server

        ---@type string | boolean | nil
        local remote = nil
        if entry.remote ~= nil then
          remote = entry.remote
        elseif payload.remote ~= nil then
          remote = payload.remote
        elseif existing and existing.remote ~= nil then
          remote = existing.remote
        elseif state.remote_context.remote ~= nil then
          remote = state.remote_context.remote
        elseif server then
          remote = true
        end

        local session_id = non_empty(entry.session_id)
          or non_empty(entry.session)
          or (parsed_7577 and non_empty(parsed_7577.session_id))
          or (parsed_7501 and non_empty(parsed_7501.session_id))
          or payload_session_id
          or (existing and existing.session_id)
          or state.remote_context.session_id

        if old_pane_id and old_pane_id ~= entry.pane_id then
          state.panes[old_pane_id] = nil
          for _, paused in pairs(state.paused_roles) do
            if paused.pane_id == old_pane_id then
              paused.pane_id = entry.pane_id
            end
          end
        end

        ---@type SupersonicPaneBinding
        local binding = {
          pane_id = entry.pane_id,
          tab_id = non_empty(entry.tab_id) or (existing and existing.tab_id),
          task_key = task_key,
          task_id = non_empty(entry.task_id) or (existing and existing.task_id),
          role = role,
          run_id = run_id,
          worktree_path = worktree_path,
          in_place = in_place,
          state = pane_state,
          reason = non_empty(entry.reason)
            or (parsed_7501 and parsed_7501.reason)
            or (existing and existing.reason),
          resume_id = candidate_resume_id or (existing and existing.resume_id),
          resume_command = non_empty(entry.resume_command) or (parsed_7577 and non_empty(
            parsed_7577.command
          )) or (existing and existing.resume_command),
          server = server,
          remote = remote,
          session_id = session_id,
        }
        state.panes[entry.pane_id] = binding
        state.active_task_key = binding.task_key
        state.active_role = binding.role
        refresh_statuses(binding)
        restored = restored + 1
      end
    end
  end

  if restored == 0 then
    refresh_statuses()
  end

  return restored
end

--- Handle `supersonic.status` events updating global task/blocked/human-gated badges.
---@param payload SupersonicStatus
function M.handle_supersonic_status(payload)
  if type(payload) ~= "table" then
    return
  end
  if payload.task_key ~= nil then
    state.active_task_key = payload.task_key
  end
  if payload.role ~= nil then
    state.active_role = payload.role
  end
  if payload.human_gated_count ~= nil then
    state.human_gated_count = payload.human_gated_count
  end
  if payload.blocked_count ~= nil then
    state.manual_blocked_count = payload.blocked_count
  end
  if payload.runner_active ~= nil then
    state.runner_active = payload.runner_active
  end
  refresh_statuses()
end

--- Handle bridged SEP-3415 `supersonic.event` payloads (e.g. `task.human_gated`).
---@param payload table
function M.handle_supersonic_event(payload)
  if type(payload) ~= "table" then
    return
  end
  local event_name = payload.event
  if event_name == "task.human_gated" then
    state.human_gated_count = state.human_gated_count + 1
    local task_key = payload.task_key or (payload.payload and payload.payload.task_key) or "task"
    emit_policy_event({
      action = "human_gate_alert",
      task_key = task_key,
    })
    notify(
      "info",
      string.format("Supersonic human-gated task awaiting browser approval: %s", task_key)
    )
    refresh_statuses()
  end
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
  refresh_statuses()
  return true
end

--- Return the current plugin state (for inspection and testing).
---@return SupersonicState
function M.get_state()
  return state
end

---@param raw_opts? SupersonicConfig
---@return SupersonicConfig
local function merge_config(raw_opts)
  ---@type SupersonicConfig
  local merged = {
    supersonic_bin = M.DEFAULT_CONFIG.supersonic_bin,
    cockpit_placement = M.DEFAULT_CONFIG.cockpit_placement,
    worktree_root = M.DEFAULT_CONFIG.worktree_root,
    repo_root = M.DEFAULT_CONFIG.repo_root,
    in_place = M.DEFAULT_CONFIG.in_place,
    server_url = M.DEFAULT_CONFIG.server_url,
    default_agent = M.DEFAULT_CONFIG.default_agent,
    keybindings = {
      cockpit = M.DEFAULT_KEYBINDINGS.cockpit,
      cockpit_overlay = M.DEFAULT_KEYBINDINGS.cockpit_overlay,
      quick_launch = M.DEFAULT_KEYBINDINGS.quick_launch,
      toggle_runner = M.DEFAULT_KEYBINDINGS.toggle_runner,
      open_human_gates = M.DEFAULT_KEYBINDINGS.open_human_gates,
      jump_blocked = M.DEFAULT_KEYBINDINGS.jump_blocked,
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
        remote = host_cfg.remote,
      }
    end
    merged.hosts = hosts
  end
  if raw_opts.server then
    merged.server = raw_opts.server
  end
  if raw_opts.remote ~= nil then
    merged.remote = raw_opts.remote
  end
  if raw_opts.session_id then
    merged.session_id = raw_opts.session_id
  end
  if raw_opts.cockpit_placement then
    merged.cockpit_placement = raw_opts.cockpit_placement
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

--- Initialize the Supersonic plugin in Rex.
--- Accepts either `setup(api)` (legacy/test shorthand) or `setup(opts, api)`.
---@param opts_or_api? SupersonicConfig | RexApi
---@param api? RexApi
---@return SupersonicState
function M.setup(opts_or_api, api)
  local opts = nil
  local host = api
  if opts_or_api ~= nil and type(opts_or_api.register_command) == "function" then
    ---@cast opts_or_api RexApi
    host = opts_or_api
  else
    ---@cast opts_or_api SupersonicConfig?
    opts = opts_or_api
  end

  host = host or rex
  state = create_initial_state()
  state.host = host
  state.config = merge_config(opts)
  update_remote_context({
    server = state.config.server,
    remote = state.config.remote,
    session_id = state.config.session_id,
  })

  -- 1. Open shared `supersonic tui` cockpit in split / overlay / tab
  host.register_command({
    name = "supersonic.cockpit",
    description = "Open the Supersonic TUI cockpit in a split or overlay",
    handler = function(args)
      local placement = (args and args[1]) or state.config.cockpit_placement or "split"
      ---@cast placement RexPlacement
      local run_opts, ctx = build_run_opts({
        placement = placement,
        title = "Supersonic Cockpit",
      })
      local bin = M.resolve_supersonic_bin(ctx)
      host.run({ bin, "tui" }, run_opts)
    end,
  })

  -- 2. Quick-launch a task (either direct worktree spawn or interactive TUI picker)
  host.register_command({
    name = "supersonic.quick_launch",
    description = "Quick-launch a Supersonic task into a CLI-managed Git worktree",
    handler = function(args)
      if args and args[1] and args[1] ~= "" then
        local task_key = args[1]
        local role = args[2] or "developer"
        local in_place = args[3] == "--in-place"
        M.spawn_task({
          task_key = task_key,
          role = role,
          in_place = in_place == true,
        })
        return
      end
      local run_opts, ctx = build_run_opts({
        placement = "overlay",
        title = "Supersonic Quick Launch",
      })
      local bin = M.resolve_supersonic_bin(ctx)
      host.run({ bin, "tui", "--quick-launch" }, run_opts)
    end,
  })

  -- 3. Toggle the opt-in autonomous queue runner
  host.register_command({
    name = "supersonic.toggle_runner",
    description = "Toggle the opt-in Supersonic autonomous queue runner",
    handler = function()
      if state.runner_active then
        state.runner_active = false
        state.runner_pane_id = nil
        notify("info", "Supersonic autonomous queue runner stopped.")
        refresh_statuses()
        return
      end

      local run_opts, ctx = build_run_opts({
        placement = "split",
        title = "Supersonic Queue Runner",
      })
      local bin = M.resolve_supersonic_bin(ctx)
      local handle = host.run({ bin, "runner" }, run_opts)
      state.runner_active = true
      state.runner_pane_id = handle and handle.id or "runner"
      refresh_statuses()
    end,
  })

  -- 4. Open human-gated tasks in the local client browser (human-gate security boundary preserved)
  host.register_command({
    name = "supersonic.open_human_gates",
    description = "Open human-gated Supersonic tasks in the browser for approval",
    handler = function()
      M.open_human_gates()
    end,
  })

  -- 5. Jump to / focus a blocked agent pane
  host.register_command({
    name = "supersonic.jump_blocked",
    description = "Focus the Rex pane of a blocked Supersonic agent",
    handler = function()
      for _, binding in pairs(state.panes) do
        if binding.state == "blocked" or binding.state == "error" then
          if host.focus_pane then
            host.focus_pane(binding.pane_id)
          end
          return
        end
      end
      notify("info", "No blocked Supersonic agents.")
    end,
  })

  -- 6. Resume a role paused by the queue runner's safe-by-default policy
  host.register_command({
    name = "supersonic.resume_role",
    description = "Resume a Supersonic role paused after a blocked or exited agent",
    handler = function(args)
      local role = args and args[1]
      if role and role ~= "" then
        M.resume_role(role)
      end
    end,
  })

  -- Register configurable keybindings when host.bind is available
  local kb = state.config.keybindings
  if host.bind and kb then
    if type(kb.cockpit) == "string" then
      host.bind(kb.cockpit, "supersonic.cockpit")
    end
    if type(kb.cockpit_overlay) == "string" then
      host.bind(kb.cockpit_overlay, "supersonic.cockpit", { args = { "overlay" } })
    end
    if type(kb.quick_launch) == "string" then
      host.bind(kb.quick_launch, "supersonic.quick_launch")
    end
    if type(kb.toggle_runner) == "string" then
      host.bind(kb.toggle_runner, "supersonic.toggle_runner")
    end
    if type(kb.open_human_gates) == "string" then
      host.bind(kb.open_human_gates, "supersonic.open_human_gates")
    end
    if type(kb.jump_blocked) == "string" then
      host.bind(kb.jump_blocked, "supersonic.jump_blocked")
    end
  end

  -- Register Rex event hooks & OSC 7501 / 7577 listeners
  host.on("pane.osc", function(payload)
    M.handle_osc(payload)
  end)

  host.on("pane.status", function(payload)
    M.handle_pane_status(payload)
  end)

  host.on("pane.exit", function(payload)
    M.handle_pane_exit(payload)
  end)

  host.on("pane.closed", function(payload)
    M.handle_pane_exit(payload)
  end)

  host.on("session.restore", function(payload)
    M.handle_session_restore(payload)
  end)

  host.on("session.reconnect", function(payload)
    M.handle_session_restore(payload)
  end)

  host.on("session.attach", function(payload)
    M.handle_session_restore(payload)
  end)

  host.on("supersonic.status", function(payload)
    M.handle_supersonic_status(payload)
  end)

  host.on("supersonic.event", function(payload)
    M.handle_supersonic_event(payload)
  end)

  return state
end

return M
