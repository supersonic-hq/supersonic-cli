package.path = "plugins/rex/lua/?.lua;plugins/rex/?.lua;" .. package.path

local supersonic = require("supersonic")
local osc = require("supersonic.osc")

local passed = 0

local function assert_eq(actual, expected, label)
  if actual ~= expected then
    error(string.format("%s: expected %q, got %q", label, tostring(expected), tostring(actual)))
  end
  passed = passed + 1
end

local function assert_true(cond, label)
  if not cond then
    error(string.format("%s: expected truthy value", label))
  end
  passed = passed + 1
end

local function create_server_surface(records, server_label)
  local function next_block_id()
    records.block_counter = records.block_counter + 1
    local prefix = server_label and (server_label .. "-block-") or "block-"
    return prefix .. tostring(records.block_counter)
  end

  local session_api = {
    new_split = function(args)
      local block_id = next_block_id()
      records.splits[#records.splits + 1] = {
        server = server_label,
        args = args,
        block_id = block_id,
      }
      return { block_ids = { block_id }, revision = #records.splits }, nil
    end,
    new_layer = function(args)
      local block_id = next_block_id()
      local layer_id = "layer-" .. tostring(#records.layers + 1)
      records.layers[#records.layers + 1] = {
        server = server_label,
        args = args,
        block_id = block_id,
        layer_id = layer_id,
      }
      return { block_ids = { block_id }, layer_id = layer_id, revision = #records.layers }, nil
    end,
    new_window = function(args)
      local block_id = next_block_id()
      local window_id = "window-" .. tostring(#records.windows + 1)
      records.windows[#records.windows + 1] = {
        server = server_label,
        args = args,
        block_id = block_id,
        window_id = window_id,
      }
      return { block_ids = { block_id }, window_id = window_id, revision = #records.windows }, nil
    end,
    set_block_label = function(args)
      records.block_labels[args.block_id] = args.label
      records.label_calls[#records.label_calls + 1] = {
        server = server_label,
        args = args,
      }
      return { revision = #records.label_calls }, nil
    end,
    focus_block = function(args)
      records.focused_blocks[#records.focused_blocks + 1] = {
        server = server_label,
        block_id = args.block_id,
        session_id = args.session_id,
      }
      return { revision = #records.focused_blocks }, nil
    end,
    list_blocks = function(args)
      records.list_block_calls[#records.list_block_calls + 1] = {
        server = server_label,
        args = args,
      }
      return { blocks = records.live_blocks }, nil
    end,
  }

  local block_api = {
    call = function(creator, method, args)
      records.block_calls[#records.block_calls + 1] = {
        server = server_label,
        creator = creator,
        method = method,
        args = args,
      }
      if creator == "com.superlogical.terminal" and method == "program_status" then
        local block_id = args and args.block_id
        local block_records = block_id and records.live_program_status[block_id] or {}
        return { records = block_records }, nil
      end
      return {}, nil
    end,
  }

  local function call_api(method, args)
    records.calls[#records.calls + 1] = {
      server = server_label,
      method = method,
      args = args,
    }
    if method == "block.close" then
      return { block_id = args.block_id, revision = #records.calls }, nil
    end
    return {}, nil
  end

  return {
    session = session_api,
    block = block_api,
    call = call_api,
  }
end

---@class MockRexOpts
---@field exec_ok? boolean
---@field exec_handler? fun(argv: string[], opts?: rex.ExecOpts): rex.ExecResult|nil, string|nil
---@field servers? string[]
---@field live_blocks? table[]
---@field live_program_status? table<string, table[]>

---@param opts? MockRexOpts
local function create_mock_rex(opts)
  local records = {
    actions = {},
    bindings = {},
    modes = {},
    hosts = {},
    events = {},
    splits = {},
    layers = {},
    windows = {},
    block_labels = {},
    label_calls = {},
    focused_blocks = {},
    list_block_calls = {},
    block_calls = {},
    calls = {},
    execs = {},
    invokes = {},
    client_queue = {},
    logs = {},
    block_counter = 0,
    servers = opts and opts.servers or {},
    live_blocks = opts and opts.live_blocks or {},
    live_program_status = opts and opts.live_program_status or {},
  }

  local local_surface = create_server_surface(records, nil)
  local remote_surfaces = {}
  for _, label in ipairs(records.servers) do
    remote_surfaces[label] = create_server_surface(records, label)
  end

  local exec_api = setmetatable({
    start = function(argv, exec_opts)
      records.execs[#records.execs + 1] = { argv = argv, opts = exec_opts, async = true }
      return { pid = 4242 }, nil
    end,
  }, {
    __call = function(_, argv, exec_opts)
      records.execs[#records.execs + 1] = { argv = argv, opts = exec_opts, async = false }
      if opts and opts.exec_handler then
        return opts.exec_handler(argv, exec_opts)
      end
      local ok = not (opts and opts.exec_ok == false)
      return {
        code = ok and 0 or 1,
        signal = nil,
        stdout = ok and "ok\n" or "",
        stderr = ok and "" or "failed\n",
        timed_out = false,
        ok = ok,
      },
        nil
    end,
  })

  local mock = {
    action = function(spec)
      records.actions[spec.name] = spec
    end,
    bind = function(key, action_name, args)
      records.bindings[key] = { key = key, action = action_name, args = args }
    end,
    mode = function(name, mode_opts)
      records.modes[name] = mode_opts or {}
    end,
    host = function(host_spec)
      records.hosts[host_spec.label] = host_spec
    end,
    servers = function()
      return records.servers
    end,
    server = function(label)
      local srv = remote_surfaces[label]
      if not srv then
        error("unknown server: " .. tostring(label))
      end
      return srv
    end,
    invoke = function(name, args)
      records.invokes[#records.invokes + 1] = { name = name, args = args }
      local spec = records.actions[name]
      if spec then
        return spec.run({ origin = "cli" }, args or {}), nil
      end
      return nil, "unknown action"
    end,
    on = function(event, fn)
      records.events[event] = fn
    end,
    log = function(level, message)
      records.logs[#records.logs + 1] = { level = level, message = message }
    end,
    layout = {
      block = function(spec)
        return { block = spec }
      end,
      horizontal = function(ratio, a, b)
        return { split = { direction = "horizontal", ratio = ratio, before = a, after = b } }
      end,
      vertical = function(ratio, a, b)
        return { split = { direction = "vertical", ratio = ratio, before = a, after = b } }
      end,
    },
    client = {
      queue = function(name, args)
        records.client_queue[#records.client_queue + 1] = { name = name, args = args }
      end,
    },
    exec = exec_api,
    session = local_surface.session,
    block = local_surface.block,
    call = local_surface.call,
  }

  ---@cast mock rex
  return mock, records
end

-- 1. Status badge formatting & OSC 7501/7577/8 helpers
assert_eq(
  supersonic.format_status({ task_key = "ENG-166", blocked_count = 1, human_gated_count = 2 }),
  "ENG-166 | blocked:1 | human:2",
  "formats full status badge"
)
assert_eq(
  supersonic.format_status({
    task_key = "ENG-166",
    role = "developer",
    blocked_count = 1,
    human_gated_count = 3,
    runner_active = true,
  }),
  "ENG-166 (developer) | blocked:1 | human:3 | runner:on",
  "formats status badge with role and runner indicator"
)
assert_eq(supersonic.format_status({}), "", "formats empty status badge")

do
  local seq = osc.encode_7501("blocked", {
    task_key = "ENG-166",
    role = "developer",
    run_id = "run-1",
    reason = "permission",
  })
  local parsed = assert(osc.parse_7501(seq), "parses encoded OSC 7501 BEL sequence")
  assert_eq(parsed.state, "blocked", "OSC 7501 state")
  assert_eq(parsed.task_key, "ENG-166", "OSC 7501 task_key")
  assert_eq(parsed.role, "developer", "OSC 7501 role")
  assert_eq(parsed.run_id, "run-1", "OSC 7501 run_id")
  assert_eq(parsed.reason, "permission", "OSC 7501 reason")

  local seq_7577 = osc.encode_7577({
    resume_id = "res-42",
    task_key = "ENG-166",
    role = "reviewer",
    run_id = "run-42",
    cwd = "/repo/.supersonic/worktrees/eng-166",
    command = "claude",
  })
  local parsed_7577 = assert(osc.parse_7577(seq_7577), "parses encoded OSC 7577 ST sequence")
  assert_eq(parsed_7577.resume_id, "res-42", "OSC 7577 resume_id")
  assert_eq(parsed_7577.cwd, "/repo/.supersonic/worktrees/eng-166", "OSC 7577 cwd")
end

-- 2. Setup with real rex.action, rex.mode, rex.bind ("mode/key"), and NO rex.on in config
do
  local mock, rec = create_mock_rex()
  local policy_log = {}
  local run_counter = 0

  supersonic.setup({
    supersonic_bin = "/usr/local/bin/supersonic",
    cockpit_placement = "split",
    repo_root = "/workspace/app",
    project_id = "proj-1",
    board_id = "board-1",
    mode = "supersonic",
    mode_exclusive = true,
    keybindings = {
      cockpit = "c",
      cockpit_overlay = "o",
      quick_launch = "l",
      toggle_runner = false,
      open_human_gates = "h",
      jump_blocked = "b",
    },
    run_id_generator = function()
      run_counter = run_counter + 1
      return "run-uuid-" .. tostring(run_counter)
    end,
    on_policy_event = function(ev)
      policy_log[#policy_log + 1] = ev
    end,
  }, mock)

  -- setup() must NOT call rex.on (script-only in real Rex)
  assert_eq(next(rec.events), nil, "setup does not call script-only rex.on")

  -- Mode declared and bindings use "mode/key" string syntax
  assert_true(rec.modes["supersonic"] ~= nil, "declares Rex key mode")
  assert_eq(rec.modes["supersonic"].exclusive, true, "sets mode exclusive option")
  assert_eq(rec.bindings["supersonic/c"].action, "supersonic_cockpit", "binds mode/key for cockpit")
  assert_eq(
    rec.bindings["supersonic/o"].args.placement,
    "layer",
    "passes action args table directly as 3rd arg to rex.bind"
  )
  assert_eq(rec.bindings["supersonic/r"], nil, "allows disabling a keybinding with false")

  -- Actions follow Rex naming (lowercase letters, digits, underscores) and have title + run
  assert_true(rec.actions["supersonic_cockpit"] ~= nil, "registers supersonic_cockpit action")
  assert_eq(rec.actions["supersonic_cockpit"].title, "Supersonic: Open Cockpit", "sets title")
  assert_true(rec.actions["supersonic_status"] ~= nil, "registers supersonic_status action")
  assert_eq(rec.actions["supersonic_status"].title, "Supersonic: Check Status", "sets status title")
  assert_eq(
    rec.bindings["supersonic/ctrl+alt+i"].action,
    "supersonic_status",
    "binds default status keybinding under mode"
  )

  -- Client mode enter uses rex.client.queue("client.mode.enter", ...)
  assert_eq(supersonic.enter_mode(true), true, "enter_mode returns true")
  assert_eq(rec.client_queue[1].name, "client.mode.enter", "queues client.mode.enter")
  assert_eq(rec.client_queue[1].args.name, "supersonic", "passes mode name to client.queue")

  -- Cockpit split spawn via rex.session.new_split + rex.layout.block
  rec.actions["supersonic_cockpit"].run({ session_id = "sess-1" }, {})
  assert_eq(#rec.splits, 1, "spawns cockpit in a split")
  assert_eq(
    rec.splits[1].args.layout.block.flavor,
    "com.superlogical.terminal.shell",
    "uses real terminal shell flavor"
  )
  assert_eq(rec.splits[1].args.layout.block.options.shell, "none", "sets shell = none")
  assert_eq(
    table.concat(rec.splits[1].args.layout.block.options.command, " "),
    "/usr/local/bin/supersonic tui",
    "runs configured supersonic tui command"
  )

  -- Cockpit floating layer spawn via rex.session.new_layer
  rec.actions["supersonic_cockpit"].run({ session_id = "sess-1" }, { placement = "layer" })
  assert_eq(#rec.layers, 1, "spawns overlay cockpit in a floating layer")

  -- Cockpit window spawn via rex.session.new_window
  rec.actions["supersonic_cockpit"].run({ session_id = "sess-1" }, { placement = "window" })
  assert_eq(#rec.windows, 1, "spawns cockpit in a new window")

  -- Toggle runner ON (new_split) and OFF (rex.call("block.close", ...))
  local on_res = rec.actions["supersonic_toggle_runner"].run({ session_id = "sess-1" }, {})
  assert_eq(on_res.runner_active, true, "runner toggled on")
  assert_eq(supersonic.get_state().runner_active, true, "state tracks runner_active")
  local runner_block_id = on_res.block_id

  local off_res = rec.actions["supersonic_toggle_runner"].run({ session_id = "sess-1" }, {})
  assert_eq(off_res.runner_active, false, "runner toggled off")
  assert_eq(rec.calls[1].method, "block.close", "closes runner block via rex.call('block.close')")
  assert_eq(rec.calls[1].args.block_id, runner_block_id, "closes the exact runner block_id")

  -- Open human gates uses rex.exec (never os.execute/io.popen)
  local open_res = rec.actions["supersonic_open_human_gates"].run({}, {})
  assert_eq(open_res.opened, true, "opens human gates via rex.exec")
  assert_eq(open_res.method, "rex.exec", "reports rex.exec method")
  assert_eq(rec.execs[1].argv[1], "open", "invokes default browser command via rex.exec")
  assert_eq(
    rec.execs[1].argv[2],
    "https://gosupersonic.sh/projects/proj-1/boards/board-1?filter=human_gated",
    "passes human-gated deep-link URL"
  )

  -- Spawn task into CLI-managed Git worktree with deterministic env wrapper
  local wt_binding = assert(
    supersonic.spawn_task({
      task_key = "ENG-166",
      task_id = "task-166",
      role = "developer",
      agent = "codex",
    }, { session_id = "sess-1" }),
    "spawns task block"
  )
  assert_eq(
    wt_binding.worktree_path,
    "/workspace/app/.supersonic/worktrees/eng-166",
    "defaults to CLI-managed Git worktree"
  )
  local spawn_cmd = table.concat(rec.splits[#rec.splits].args.layout.block.options.command, " ")
  assert_true(spawn_cmd:find("SUPERSONIC_RUN_ID=run-uuid-1", 1, true) ~= nil, "sets RUN_ID")
  assert_true(spawn_cmd:find("SUPERSONIC_TASK_KEY=ENG-166", 1, true) ~= nil, "sets TASK_KEY")
  assert_true(spawn_cmd:find("SUPERSONIC_ROLE=developer", 1, true) ~= nil, "sets ROLE")
  assert_true(
    spawn_cmd:find("SUPERSONIC_WORKTREE_MODE=worktree", 1, true) ~= nil,
    "sets worktree mode"
  )
  assert_eq(
    rec.block_labels[wt_binding.block_id],
    "ENG-166 (developer)",
    "sets block label via rex.session.set_block_label"
  )

  -- Quick-launch in-place opt-out
  local ip_binding = rec.actions["supersonic_quick_launch"].run(
    { session_id = "sess-1" },
    { task_key = "ENG-167", role = "reviewer", in_place = true }
  )
  assert_eq(ip_binding.worktree_path, "/workspace/app", "in_place targets repo root")

  -- 3. Script-only events via attach_events() (`rex.on`)
  supersonic.attach_events(mock)
  assert_true(
    rec.events["terminal.program_status_changed"] ~= nil,
    "registers real terminal.program_status_changed event"
  )
  assert_true(
    rec.events["terminal.child_exited"] ~= nil,
    "registers real terminal.child_exited event"
  )
  assert_true(rec.events["block_closed"] ~= nil, "registers real block_closed event")
  assert_true(
    rec.events["client_connection_changed"] ~= nil,
    "registers real client_connection_changed event"
  )

  -- Real Rex terminal.program_status_changed (OSC 7501 blocked)
  rec.events["terminal.program_status_changed"]({
    block_id = wt_binding.block_id,
    session_id = "sess-1",
  }, {
    id = "root",
    reason = "osc_7501",
    record = {
      state = "blocked",
      kind = "permission",
      msg = "Needs approval",
    },
  })
  assert_eq(
    rec.block_labels[wt_binding.block_id],
    "ENG-166 (developer) [blocked]",
    "updates block label to show [blocked]"
  )
  assert_true(
    supersonic.get_state().paused_roles["developer"] ~= nil,
    "pauses developer role on blocked program status"
  )
  assert_eq(policy_log[#policy_log].action, "pause_role", "emits pause_role policy event")

  -- Jump to blocked agent focuses block via rex.session.focus_block
  local jump_res = rec.actions["supersonic_jump_blocked"].run({ session_id = "sess-1" }, {})
  assert_eq(jump_res.block_id, wt_binding.block_id, "jump_blocked returns blocked block_id")
  assert_eq(
    rec.focused_blocks[1].block_id,
    wt_binding.block_id,
    "focuses blocked block via rex.session.focus_block"
  )

  -- Resume paused role via rex.invoke
  local resume_res = supersonic.invoke("supersonic_resume_role", { role = "developer" })
  assert_eq(resume_res.resumed, true, "resumes paused developer role via rex.invoke")
  assert_eq(supersonic.get_state().paused_roles["developer"], nil, "clears paused role")

  -- terminal.child_exited with non-zero exit pauses role; clean handoff frees slot
  rec.events["terminal.child_exited"](
    { block_id = wt_binding.block_id, session_id = "sess-1" },
    { exit_code = 1, error = "exit status 1" }
  )
  assert_eq(
    supersonic.get_state().paused_roles["developer"].reason,
    "crash_without_handoff",
    "pauses role on non-zero child_exited"
  )

  supersonic.handle_child_exited(
    { block_id = ip_binding.block_id, session_id = "sess-1" },
    { exit_code = 0 },
    true
  )
  assert_eq(supersonic.get_state().blocks[ip_binding.block_id], nil, "frees completed block")
  assert_eq(policy_log[#policy_log].action, "free_slot", "emits free_slot on clean handoff")

  -- client_connection_changed restored refreshes block labels
  local labels_before = #rec.label_calls
  rec.events["client_connection_changed"](
    { session_id = "sess-1" },
    { client_id = "c-1", principal = {}, connection_state = "restored" }
  )
  assert_true(#rec.label_calls > labels_before, "refreshes block labels on reconnect restore")

  -- run_cli executes supersonic via rex.exec
  local cli_res = supersonic.run_cli({ "--version" })
  assert_true(cli_res ~= nil and cli_res.ok, "run_cli executes via rex.exec")
  assert_eq(rec.execs[#rec.execs].argv[1], "/usr/local/bin/supersonic", "run_cli uses bin")
  assert_eq(rec.execs[#rec.execs].argv[2], "--version", "run_cli passes args")
end

-- 4. Headless browser fallback when rex.exec fails or browser_command = false
do
  local mock, rec = create_mock_rex({ exec_ok = false })
  supersonic.setup({
    project_id = "proj-headless",
    board_id = "board-headless",
  }, mock)

  local open_res = supersonic.open_human_gates()
  assert_eq(open_res.opened, false, "reports opened=false when rex.exec fails")
  assert_eq(open_res.method, "osc8_fallback", "falls back to OSC 8 + plain URL")
  assert_true(
    rec.logs[#rec.logs].message:find("\27]8;;https://gosupersonic.sh/", 1, true) ~= nil,
    "logs OSC 8 hyperlink via rex.log"
  )
  assert_true(
    rec.logs[#rec.logs].message:find("filter=human_gated", 1, true) ~= nil,
    "logs plain copyable URL via rex.log"
  )
end

-- 5. Remote rex-server routing via rex.host, rex.servers(), and rex.server(label)
do
  local mock, rec = create_mock_rex({
    servers = { "devbox" },
    live_blocks = {
      { block_id = "live-running-1", creator_name = "com.superlogical.terminal" },
      { block_id = "live-blocked-1", creator_name = "com.superlogical.terminal" },
    },
    live_program_status = {
      ["live-running-1"] = {
        { state = "running", kind = "task", msg = "Building" },
      },
      ["live-blocked-1"] = {
        { state = "blocked", kind = "question", msg = "Confirm deploy?" },
      },
    },
  })

  supersonic.setup({
    supersonic_bin = "/opt/homebrew/bin/supersonic",
    remote_supersonic_bin = "/usr/local/bin/supersonic-remote",
    server = "devbox",
    session_id = "remote-sess-1",
    hosts = {
      devbox = {
        endpoint = "ssh://dev@devbox.tailnet.ts.net",
        supersonic_bin = "/home/dev/.local/bin/supersonic",
        repo_root = "/srv/repos/supersonic",
      },
    },
  }, mock)

  assert_true(rec.hosts["devbox"] ~= nil, "registers remote host via rex.host")
  assert_eq(
    rec.hosts["devbox"].endpoint,
    "ssh://dev@devbox.tailnet.ts.net",
    "passes endpoint to rex.host"
  )
  assert_eq(
    supersonic.resolve_supersonic_bin(),
    "/home/dev/.local/bin/supersonic",
    "resolves per-host supersonic binary"
  )

  -- Remote cockpit routes through rex.server("devbox").session.new_split
  rec.actions["supersonic_cockpit"].run({}, {})
  assert_eq(rec.splits[1].server, "devbox", "routes cockpit split through rex.server('devbox')")
  assert_eq(
    rec.splits[1].args.layout.block.options.cwd,
    "/srv/repos/supersonic",
    "uses remote host repo_root as cwd"
  )
  assert_eq(
    table.concat(rec.splits[1].args.layout.block.options.command, " "),
    "/home/dev/.local/bin/supersonic tui",
    "runs per-host remote supersonic binary"
  )

  -- Fallback jump_blocked inspects live blocks via session.list_blocks + block.call
  local found = supersonic.jump_blocked()
  assert_eq(found, "live-blocked-1", "finds live blocked block via terminal.program_status")
  assert_eq(#rec.block_calls, 2, "queries program_status per live terminal block until blocked")
  assert_eq(
    rec.block_calls[1].server,
    "devbox",
    "routes first program_status call to remote server"
  )
  assert_eq(
    rec.block_calls[1].args.block_id,
    "live-running-1",
    "passes first block_id to block.call program_status"
  )
  assert_eq(
    rec.block_calls[1].args.session_id,
    "remote-sess-1",
    "passes session_id to first block.call program_status"
  )
  assert_eq(
    rec.block_calls[2].server,
    "devbox",
    "routes second program_status call to remote server"
  )
  assert_eq(
    rec.block_calls[2].args.block_id,
    "live-blocked-1",
    "passes blocked block_id to block.call program_status"
  )
  assert_eq(
    rec.block_calls[2].args.session_id,
    "remote-sess-1",
    "passes session_id to blocked block.call program_status"
  )
  assert_eq(rec.focused_blocks[1].server, "devbox", "focuses live blocked block on remote server")
end

-- 6. Entrypoint compatibility (`init.lua` and root `supersonic.lua`)
do
  local from_init = dofile("plugins/rex/init.lua")
  assert_eq(from_init.version, "0.2.0", "init.lua exports supersonic module")
  local from_root = dofile("plugins/rex/supersonic.lua")
  assert_eq(from_root.version, "0.2.0", "root supersonic.lua exports supersonic module")
end

-- 7. supersonic_status action & diagnostics (local, unauth, missing binary, redaction, remote host)
do
  -- Verify default keybindings have zero collisions
  local seen_keys = {}
  for name, chord in pairs(supersonic.DEFAULT_KEYBINDINGS) do
    assert_true(type(chord) == "string", "default keybinding is string: " .. name)
    assert_eq(seen_keys[chord], nil, "no default keybinding collision for " .. chord)
    seen_keys[chord] = name
  end
  assert_eq(supersonic.DEFAULT_KEYBINDINGS.status, "ctrl+alt+i", "default status keybinding")

  -- 7a. Healthy signed-in local status
  local mock_ok, rec_ok = create_mock_rex({
    exec_handler = function()
      return {
        code = 0,
        signal = nil,
        stdout = table.concat({
          "Auth: signed in (oauth, https://gosupersonic.sh, sup_…cdef)",
          "Project: proj-1 (board board-1) [file]",
          "MCP Clients:",
          "  - Claude Code: configured (/home/user/.claude.json)",
        }, "\n") .. "\n",
        stderr = "",
        timed_out = false,
        ok = true,
      },
        nil
    end,
  })

  supersonic.setup({
    supersonic_bin = "/usr/local/bin/supersonic",
    repo_root = "/workspace/app",
  }, mock_ok)

  assert_eq(
    rec_ok.bindings["ctrl+alt+i"].action,
    "supersonic_status",
    "binds default ctrl+alt+i to supersonic_status"
  )

  local report = rec_ok.actions["supersonic_status"].run({}, {})
  assert_eq(report.ok, true, "healthy status reports ok=true")
  assert_eq(report.authenticated, true, "parses authenticated=true")
  assert_eq(report.project_configured, true, "parses project_configured=true")
  assert_eq(report.bin, "/usr/local/bin/supersonic", "reports resolved local bin")
  assert_eq(report.cwd, "/workspace/app", "passes repo_root as cwd")
  assert_eq(rec_ok.execs[1].argv[1], "/usr/local/bin/supersonic", "executes configured bin")
  assert_eq(rec_ok.execs[1].argv[2], "status", "executes status subcommand")
  assert_eq(rec_ok.execs[1].opts.cwd, "/workspace/app", "executes with repo_root cwd")
  assert_eq(rec_ok.logs[#rec_ok.logs].level, "info", "logs healthy status at info level")
  assert_true(
    rec_ok.logs[#rec_ok.logs].message:find("sup_…cdef", 1, true) ~= nil,
    "preserves redacted token preview in status log"
  )

  -- 7b. Unauthenticated + missing .supersonic.json logs actionable warnings & redacts raw secrets
  local mock_warn, rec_warn = create_mock_rex({
    exec_handler = function()
      return {
        code = 0,
        signal = nil,
        stdout = table.concat({
          'Auth: not signed in (run "supersonic login") Bearer secret_token_1234567890',
          "Project: no .supersonic.json found sup_1234567890abcdef123456",
        }, "\n") .. "\n",
        stderr = "",
        timed_out = false,
        ok = true,
      },
        nil
    end,
  })

  supersonic.setup({
    supersonic_bin = "supersonic",
    keybindings = { status = false },
  }, mock_warn)
  assert_eq(rec_warn.bindings["ctrl+alt+i"], nil, "allows disabling status keybinding with false")

  local warn_report = rec_warn.actions["supersonic_status"].run({}, {})
  assert_eq(warn_report.ok, true, "unauthenticated status exits 0 with structured diagnostics")
  assert_eq(warn_report.authenticated, false, "detects not signed in")
  assert_eq(warn_report.project_configured, false, "detects missing .supersonic.json")
  assert_eq(rec_warn.logs[#rec_warn.logs].level, "warn", "logs missing auth/project at warn level")
  assert_true(
    warn_report.hint ~= nil and warn_report.hint:find("supersonic login", 1, true) ~= nil,
    "includes supersonic login hint"
  )
  assert_true(
    warn_report.hint ~= nil and warn_report.hint:find(".supersonic.json", 1, true) ~= nil,
    "includes .supersonic.json hint"
  )
  assert_eq(
    rec_warn.logs[#rec_warn.logs].message:find("secret_token_1234567890", 1, true),
    nil,
    "redacts Bearer tokens from status logs"
  )
  assert_eq(
    rec_warn.logs[#rec_warn.logs].message:find("sup_1234567890abcdef123456", 1, true),
    nil,
    "redacts raw sup_ tokens from status logs"
  )

  -- 7c. Remote host binary resolution + missing binary actionable error + timeout handling
  local mock_remote, rec_remote = create_mock_rex({
    servers = { "devbox" },
    exec_handler = function(argv)
      if argv[1] == "/home/dev/.local/bin/supersonic" then
        return nil, "ENOENT: no such file or directory"
      end
      return {
        code = -1,
        signal = "SIGTERM",
        stdout = "",
        stderr = "",
        timed_out = true,
        ok = false,
      },
        nil
    end,
  })

  supersonic.setup({
    supersonic_bin = "/opt/homebrew/bin/supersonic",
    remote_supersonic_bin = "/usr/local/bin/supersonic-remote",
    hosts = {
      devbox = {
        supersonic_bin = "/home/dev/.local/bin/supersonic",
        repo_root = "/srv/repos/app",
      },
    },
    host_bins = {
      ["linux-build"] = "/home/ci/.local/bin/supersonic",
    },
  }, mock_remote)

  local missing_res = rec_remote.actions["supersonic_status"].run({}, { server = "devbox" })
  assert_eq(missing_res.ok, false, "missing remote binary returns ok=false")
  assert_eq(missing_res.server, "devbox", "reports target remote server")
  assert_eq(missing_res.bin, "/home/dev/.local/bin/supersonic", "resolves per-host binary")
  assert_eq(rec_remote.execs[1].opts.cwd, "/srv/repos/app", "uses remote host repo_root as cwd")
  assert_eq(rec_remote.logs[#rec_remote.logs].level, "error", "logs missing binary at error level")
  assert_true(
    missing_res.hint ~= nil and missing_res.hint:find("devbox", 1, true) ~= nil,
    "missing remote binary hint names target host"
  )

  local timeout_res = rec_remote.actions["supersonic_status"].run({}, { server = "linux-build" })
  assert_eq(timeout_res.ok, false, "timed out status returns ok=false")
  assert_eq(timeout_res.bin, "/home/ci/.local/bin/supersonic", "resolves host_bins entry")
  assert_true(
    timeout_res.error ~= nil and timeout_res.error:find("timed out", 1, true) ~= nil,
    "reports timeout error"
  )
end

print(string.format("Lua tests passed: %d assertions across supersonic.lua & osc.lua", passed))
