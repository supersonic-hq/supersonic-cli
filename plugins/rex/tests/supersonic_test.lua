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

local function create_mock_rex(opts)
  local ctx = {
    commands = {},
    bindings = {},
    events = {},
    runs = {},
    statuses = {},
    pane_statuses = {},
    tab_statuses = {},
    notifications = {},
    focused_panes = {},
    opened_urls = {},
    written_outputs = {},
    active_context = opts and opts.active_context or nil,
    pane_counter = 0,
  }

  ---@type RexApi
  local mock = {
    register_command = function(spec)
      ctx.commands[spec.name] = spec
    end,
    bind = function(key, action, bind_opts)
      ctx.bindings[key] = { key = key, action = action, opts = bind_opts }
    end,
    on = function(event, cb)
      ctx.events[event] = cb
    end,
    run = function(cmd, run_opts)
      ctx.pane_counter = ctx.pane_counter + 1
      local pane_id = (run_opts and run_opts.pane_id)
        or string.format("rex-pane-%d", ctx.pane_counter)
      local tab_id = (run_opts and run_opts.tab_id) or "tab-1"
      ctx.runs[#ctx.runs + 1] = {
        cmd = table.concat(cmd, " "),
        argv = cmd,
        opts = run_opts,
        pane_id = pane_id,
      }
      return {
        id = pane_id,
        tab_id = tab_id,
        server = run_opts and run_opts.server or nil,
        remote = run_opts and run_opts.remote or nil,
        session_id = run_opts and run_opts.session_id or nil,
      }
    end,
    set_status = function(key, value)
      ctx.statuses[key] = value
    end,
    set_pane_status = function(pane_id, value)
      ctx.pane_statuses[pane_id] = value
    end,
    set_tab_status = function(tab_id, value)
      ctx.tab_statuses[tab_id] = value
    end,
    notify = function(level, message)
      ctx.notifications[#ctx.notifications + 1] = { level = level, message = message }
    end,
    focus_pane = function(pane_id)
      ctx.focused_panes[#ctx.focused_panes + 1] = pane_id
    end,
    open_url = function(url)
      if opts and opts.open_url_fails then
        return false
      end
      ctx.opened_urls[#ctx.opened_urls + 1] = url
      return true
    end,
    write_output = function(text)
      ctx.written_outputs[#ctx.written_outputs + 1] = text
    end,
    get_active_context = function()
      return ctx.active_context
    end,
  }

  if opts and opts.disable_open_url then
    mock.open_url = nil
  end

  return mock, ctx
end

-- 1. Status badge formatting
assert_eq(
  supersonic.format_status({ task_key = "ENG-132", blocked_count = 1, human_gated_count = 2 }),
  "ENG-132 | blocked:1 | human:2",
  "formats full status badge (backward-compatible)"
)
assert_eq(
  supersonic.format_status({
    task_key = "ENG-80",
    role = "developer",
    blocked_count = 1,
    human_gated_count = 3,
    runner_active = true,
  }),
  "ENG-80 (developer) | blocked:1 | human:3 | runner:on",
  "formats status badge with role and runner indicator"
)
assert_eq(supersonic.format_status({}), "", "formats empty status badge")

-- 2. OSC 7501 & OSC 7577 encoding and parsing
do
  local seq = osc.encode_7501("blocked", {
    task_key = "ENG-80",
    role = "developer",
    run_id = "run-1",
    reason = "permission",
  })
  local parsed = assert(osc.parse_7501(seq), "parses encoded OSC 7501 BEL sequence")
  assert_eq(parsed.state, "blocked", "OSC 7501 state")
  assert_eq(parsed.task_key, "ENG-80", "OSC 7501 task_key")
  assert_eq(parsed.role, "developer", "OSC 7501 role")
  assert_eq(parsed.run_id, "run-1", "OSC 7501 run_id")
  assert_eq(parsed.reason, "permission", "OSC 7501 reason")

  local simple_st =
    assert(osc.parse_7501("\27]7501;working\27\\"), "parses simple OSC 7501 ST sequence")
  assert_eq(simple_st.state, "working", "simple OSC 7501 ST state")

  local bare_kv =
    assert(osc.parse_7501("blocked;reason=approval"), "parses leading bare state with metadata")
  assert_eq(bare_kv.state, "blocked", "bare state normalized")
  assert_eq(bare_kv.reason, "approval", "bare state reason")

  local wrong_code = osc.parse_7501("\27]7577;resume_id=abc\7")
  assert_eq(wrong_code, nil, "parse_7501 rejects non-7501 OSC code")

  local seq_7577 = osc.encode_7577({
    resume_id = "res-42",
    task_key = "ENG-80",
    role = "reviewer",
    run_id = "run-42",
    cwd = "/repo/.supersonic/worktrees/eng-80",
    command = "claude",
  })
  local parsed_7577 = assert(osc.parse_7577(seq_7577), "parses encoded OSC 7577 ST sequence")
  assert_eq(parsed_7577.resume_id, "res-42", "OSC 7577 resume_id")
  assert_eq(parsed_7577.task_key, "ENG-80", "OSC 7577 task_key")
  assert_eq(parsed_7577.role, "reviewer", "OSC 7577 role")
  assert_eq(parsed_7577.run_id, "run-42", "OSC 7577 run_id")
  assert_eq(parsed_7577.cwd, "/repo/.supersonic/worktrees/eng-80", "OSC 7577 cwd")
  assert_eq(parsed_7577.command, "claude", "OSC 7577 command")
end

-- 3. Legacy setup(api) compatibility
do
  local mock, ctx = create_mock_rex()
  supersonic.setup(mock)

  assert_true(ctx.commands["supersonic.cockpit"] ~= nil, "registers cockpit command")
  ctx.commands["supersonic.cockpit"].handler()
  assert_eq(ctx.runs[1].cmd, "supersonic tui", "cockpit command launches supersonic tui")
  assert_eq(ctx.runs[1].opts.placement, "split", "cockpit defaults to split placement")

  assert_true(ctx.events["supersonic.status"] ~= nil, "registers status event hook")
  ctx.events["supersonic.status"]({ task_key = "ENG-132", human_gated_count = 1 })
  assert_eq(ctx.statuses["supersonic"], "ENG-132 | human:1", "status hook updates host status")
end

-- 4. Full setup(opts, api): keybindings, commands, cockpit overlay, runner toggle, human gates
do
  local mock, ctx = create_mock_rex()
  local policy_log = {}
  local run_counter = 0

  supersonic.setup({
    supersonic_bin = "/usr/local/bin/supersonic",
    cockpit_placement = "overlay",
    repo_root = "/workspace/app",
    project_id = "proj-1",
    board_id = "board-1",
    keybindings = {
      cockpit = "ctrl+s",
      toggle_runner = false,
    },
    run_id_generator = function()
      run_counter = run_counter + 1
      return "run-uuid-" .. tostring(run_counter)
    end,
    on_policy_event = function(ev)
      policy_log[#policy_log + 1] = ev
    end,
  }, mock)

  assert_eq(
    ctx.bindings["ctrl+s"].action,
    "supersonic.cockpit",
    "applies custom cockpit keybinding"
  )
  assert_eq(
    ctx.bindings["ctrl+alt+o"].action,
    "supersonic.cockpit",
    "binds overlay cockpit keybinding"
  )
  assert_eq(ctx.bindings["ctrl+alt+r"], nil, "allows disabling a keybinding")
  assert_eq(
    ctx.bindings["ctrl+alt+h"].action,
    "supersonic.open_human_gates",
    "retains default human gates keybinding"
  )

  -- Cockpit command uses configured overlay placement
  ctx.commands["supersonic.cockpit"].handler()
  assert_eq(ctx.runs[1].cmd, "/usr/local/bin/supersonic tui", "uses configured supersonic_bin")
  assert_eq(ctx.runs[1].opts.placement, "overlay", "uses configured overlay placement")

  -- Toggle runner ON and OFF
  ctx.commands["supersonic.toggle_runner"].handler()
  assert_eq(supersonic.get_state().runner_active, true, "runner toggled on")
  assert_eq(ctx.runs[2].cmd, "/usr/local/bin/supersonic runner", "launches supersonic runner")
  assert_eq(ctx.statuses["supersonic"], "runner:on", "shows runner:on in status badge")

  ctx.commands["supersonic.toggle_runner"].handler()
  assert_eq(supersonic.get_state().runner_active, false, "runner toggled off")

  -- Open human gates opens browser deep-link (no shell approval credentials)
  ctx.commands["supersonic.open_human_gates"].handler()
  assert_eq(
    ctx.opened_urls[1],
    "https://gosupersonic.sh/projects/proj-1/boards/board-1?filter=human_gated",
    "opens browser deep-link for human-gated tasks"
  )

  -- 5. Spawning agents via `rex run` into CLI-managed worktrees vs in-place opt-out
  local wt_binding = supersonic.spawn_task({
    task_key = "ENG-80",
    task_id = "task-80",
    role = "developer",
    agent = "codex",
    tab_id = "tab-dev",
  })
  local spawn_call = ctx.runs[#ctx.runs]
  assert_eq(
    wt_binding.worktree_path,
    "/workspace/app/.supersonic/worktrees/eng-80",
    "defaults to CLI-managed Git worktree"
  )
  assert_eq(wt_binding.in_place, false, "in_place defaults to false")
  assert_eq(wt_binding.run_id, "run-uuid-1", "assigns per-pane run_id")
  assert_eq(spawn_call.opts.cwd, "/workspace/app/.supersonic/worktrees/eng-80", "sets rex run cwd")
  assert_eq(spawn_call.opts.env["SUPERSONIC_RUN_ID"], "run-uuid-1", "sets SUPERSONIC_RUN_ID")
  assert_eq(spawn_call.opts.env["SUPERSONIC_TASK_KEY"], "ENG-80", "sets SUPERSONIC_TASK_KEY")
  assert_eq(spawn_call.opts.env["SUPERSONIC_ROLE"], "developer", "sets SUPERSONIC_ROLE")
  assert_eq(spawn_call.opts.env["SUPERSONIC_WORKTREE_MODE"], "worktree", "marks worktree mode")
  assert_eq(ctx.pane_statuses[wt_binding.pane_id], "ENG-80 (developer)", "updates pane badge")
  assert_eq(ctx.tab_statuses["tab-dev"], "ENG-80 (developer)", "updates tab badge")

  -- In-place opt-out via quick_launch command
  ctx.commands["supersonic.quick_launch"].handler({ "ENG-81", "reviewer", "--in-place" })
  local in_place_call = ctx.runs[#ctx.runs]
  assert_eq(in_place_call.opts.cwd, "/workspace/app", "in-place opt-out runs in repo root")
  assert_eq(in_place_call.opts.env["SUPERSONIC_RUN_ID"], "run-uuid-2", "distinct per-pane run_id")
  assert_eq(in_place_call.opts.env["SUPERSONIC_WORKTREE_MODE"], "in-place", "marks in-place mode")

  -- 6. OSC 7501 blocked transition -> badge update + queue runner safe-by-default pause
  ctx.events["pane.osc"]({
    pane_id = wt_binding.pane_id,
    data = osc.encode_7501("blocked", { reason = "needs_permission" }),
  })
  assert_eq(
    ctx.pane_statuses[wt_binding.pane_id],
    "ENG-80 (developer) [blocked]",
    "pane badge shows blocked indicator"
  )
  local paused_dev = supersonic.get_state().paused_roles["developer"]
  assert_true(paused_dev ~= nil, "pauses developer role on OSC 7501 blocked")
  assert_eq(paused_dev.reason, "blocked", "records blocked pause reason")
  assert_eq(paused_dev.preserve_pane, true, "preserves blocked pane")
  assert_eq(paused_dev.preserve_worktree, true, "preserves dirty worktree")
  assert_eq(policy_log[#policy_log].action, "pause_role", "emits pause_role policy event")

  -- Jump to blocked agent focuses blocked pane
  ctx.commands["supersonic.jump_blocked"].handler()
  assert_eq(ctx.focused_panes[1], wt_binding.pane_id, "jump_blocked focuses blocked agent pane")

  -- Resume paused role
  ctx.commands["supersonic.resume_role"].handler({ "developer" })
  assert_eq(supersonic.get_state().paused_roles["developer"], nil, "resume_role clears pause")
  assert_eq(policy_log[#policy_log].action, "resume_role", "emits resume_role policy event")

  -- 7. Safe-by-default exit policy: crash without handoff vs clean handoff exit
  ctx.events["pane.exit"]({
    pane_id = wt_binding.pane_id,
    exit_code = 1,
    handed_off = false,
  })
  assert_eq(
    supersonic.get_state().paused_roles["developer"].reason,
    "crash_without_handoff",
    "pauses role on non-zero exit without handoff"
  )

  -- Clean handoff + exit 0 on reviewer pane frees slot
  local rev_pane_id = in_place_call.pane_id
  ctx.events["pane.exit"]({
    pane_id = rev_pane_id,
    exit_code = 0,
    handed_off = true,
  })
  assert_eq(supersonic.get_state().panes[rev_pane_id], nil, "removes completed pane binding")
  assert_eq(policy_log[#policy_log].action, "free_slot", "emits free_slot on clean handoff")
  assert_eq(
    policy_log[#policy_log].cleanup_worktree_if_clean,
    false,
    "does not remove repo root for in-place task"
  )

  -- 8. OSC 7577 resume metadata & session.restore
  local res_binding = supersonic.spawn_task({
    task_key = "ENG-90",
    role = "developer",
    pane_id = "pane-90",
  })
  ctx.events["pane.osc"]({
    pane_id = res_binding.pane_id,
    data = osc.encode_7577({
      resume_id = "rex-resume-90",
      task_key = "ENG-90",
      role = "developer",
      run_id = res_binding.run_id,
      cwd = res_binding.worktree_path,
      command = "claude --resume",
    }),
  })
  assert_eq(
    supersonic.get_state().panes["pane-90"].resume_id,
    "rex-resume-90",
    "stores OSC 7577 resume_id on pane binding"
  )

  -- Simulate session.restore on fresh setup
  local mock2, ctx2 = create_mock_rex()
  supersonic.setup({}, mock2)
  ctx2.events["session.restore"]({
    panes = {
      {
        pane_id = "pane-restored-1",
        tab_id = "tab-restored",
        osc_7577 = osc.encode_7577({
          resume_id = "rex-resume-90",
          task_key = "ENG-90",
          role = "developer",
          run_id = "run-90",
          cwd = "/workspace/app/.supersonic/worktrees/eng-90",
        }),
      },
    },
  })
  assert_eq(
    ctx2.pane_statuses["pane-restored-1"],
    "ENG-90 (developer)",
    "restores pane status badge from OSC 7577 on session.restore"
  )

  -- 9. SEP-3415 human-gated event increments human count and alerts
  ctx2.events["supersonic.event"]({
    event = "task.human_gated",
    task_key = "ENG-99",
  })
  assert_eq(supersonic.get_state().human_gated_count, 1, "increments human_gated_count")
  assert_true(
    ctx2.statuses["supersonic"]:find("human:1", 1, true) ~= nil,
    "global badge surfaces human-gated count"
  )
end

-- 10. Remote rex-server over SSH & Tailscale: binary resolution, remote execution,
--     client-side open_url + OSC 8 headless fallback, and reconnect / handoff resilience
do
  local mock, ctx = create_mock_rex({
    active_context = {
      server = "devbox.tailnet.ts.net",
      remote = true,
      session_id = "rex-sess-tailscale-1",
      cwd = "/srv/repos/supersonic",
    },
  })

  supersonic.setup({
    supersonic_bin = "/opt/homebrew/bin/supersonic",
    remote_supersonic_bin = "/usr/local/bin/supersonic-remote",
    host_bins = {
      ["linux-build.tailnet.ts.net"] = "/home/ci/.local/bin/supersonic",
    },
    hosts = {
      ["devbox.tailnet.ts.net"] = {
        supersonic_bin = "/home/dev/.local/bin/supersonic",
        repo_root = "/srv/repos/supersonic",
      },
    },
    project_id = "proj-remote",
    board_id = "board-remote",
  }, mock)

  assert_eq(
    supersonic.resolve_supersonic_bin(),
    "/home/dev/.local/bin/supersonic",
    "resolves per-host supersonic binary from hosts table"
  )
  assert_eq(
    supersonic.resolve_supersonic_bin({ server = "linux-build.tailnet.ts.net" }),
    "/home/ci/.local/bin/supersonic",
    "resolves per-host supersonic binary from host_bins map"
  )
  assert_eq(
    supersonic.resolve_supersonic_bin({ server = "other-box.tailnet.ts.net" }),
    "/usr/local/bin/supersonic-remote",
    "falls back to remote_supersonic_bin for unmapped remote servers"
  )

  -- Remote cockpit, quick_launch, toggle_runner, and spawn_task target remote rex-server
  ctx.commands["supersonic.cockpit"].handler()
  local cockpit_run = ctx.runs[#ctx.runs]
  assert_eq(
    cockpit_run.cmd,
    "/home/dev/.local/bin/supersonic tui",
    "remote cockpit runs per-host supersonic binary"
  )
  assert_eq(cockpit_run.opts.server, "devbox.tailnet.ts.net", "remote cockpit passes server")
  assert_eq(cockpit_run.opts.remote, true, "remote cockpit passes remote=true")
  assert_eq(
    cockpit_run.opts.session_id,
    "rex-sess-tailscale-1",
    "remote cockpit passes session_id"
  )
  assert_eq(cockpit_run.opts.cwd, "/srv/repos/supersonic", "remote cockpit passes remote cwd")

  ctx.commands["supersonic.quick_launch"].handler()
  local ql_run = ctx.runs[#ctx.runs]
  assert_eq(
    ql_run.cmd,
    "/home/dev/.local/bin/supersonic tui --quick-launch",
    "remote quick_launch runs per-host supersonic binary"
  )
  assert_eq(ql_run.opts.server, "devbox.tailnet.ts.net", "remote quick_launch passes server")
  assert_eq(ql_run.opts.cwd, "/srv/repos/supersonic", "remote quick_launch passes remote cwd")

  ctx.commands["supersonic.toggle_runner"].handler()
  local runner_run = ctx.runs[#ctx.runs]
  assert_eq(
    runner_run.cmd,
    "/home/dev/.local/bin/supersonic runner",
    "remote toggle_runner runs per-host supersonic binary"
  )
  assert_eq(runner_run.opts.server, "devbox.tailnet.ts.net", "remote runner passes server")
  assert_eq(runner_run.opts.remote, true, "remote runner passes remote=true")
  assert_eq(runner_run.opts.cwd, "/srv/repos/supersonic", "remote runner passes remote cwd")

  local remote_binding = supersonic.spawn_task({
    task_key = "ENG-161",
    role = "developer",
    pane_id = "remote-pane-1",
    run_id = "run-remote-161",
  })
  local spawn_run = ctx.runs[#ctx.runs]
  assert_eq(
    spawn_run.argv[1],
    "/home/dev/.local/bin/supersonic",
    "remote spawn_task uses per-host supersonic binary"
  )
  assert_eq(spawn_run.opts.server, "devbox.tailnet.ts.net", "remote spawn_task passes server")
  assert_eq(spawn_run.opts.remote, true, "remote spawn_task passes remote=true")
  assert_eq(
    spawn_run.opts.session_id,
    "rex-sess-tailscale-1",
    "remote spawn_task passes session_id"
  )
  assert_eq(
    spawn_run.opts.cwd,
    "/srv/repos/supersonic/.supersonic/worktrees/eng-161",
    "remote spawn_task targets remote Git worktree path"
  )
  assert_eq(
    spawn_run.opts.env["SUPERSONIC_API_KEY"],
    nil,
    "does not inject ephemeral shell credential env vars"
  )
  assert_eq(
    remote_binding.server,
    "devbox.tailnet.ts.net",
    "records remote server on pane binding"
  )
  assert_eq(
    remote_binding.session_id,
    "rex-sess-tailscale-1",
    "records remote session_id on pane binding"
  )

  -- Client-side open_url is preferred even on remote headless Linux rex-server
  local runs_before_open = #ctx.runs
  ctx.commands["supersonic.open_human_gates"].handler()
  assert_eq(
    ctx.opened_urls[1],
    "https://gosupersonic.sh/projects/proj-remote/boards/board-remote?filter=human_gated",
    "remote session still opens human gates via local client host.open_url"
  )
  assert_eq(#ctx.runs, runs_before_open, "does not spawn remote command when open_url works")

  -- Headless fallback when host.open_url is unavailable emits OSC 8 + plain printable URL
  local headless_mock, headless_ctx = create_mock_rex({ disable_open_url = true })
  supersonic.setup({
    server = "devbox.tailnet.ts.net",
    project_id = "proj-remote",
    board_id = "board-remote",
  }, headless_mock)
  local open_res = supersonic.open_human_gates()
  assert_eq(open_res.opened, false, "headless fallback reports opened=false")
  assert_eq(open_res.method, "osc8_fallback", "headless fallback uses osc8_fallback")
  assert_eq(#headless_ctx.runs, 0, "headless fallback does not invoke remote host.run")
  assert_eq(#headless_ctx.written_outputs, 1, "headless fallback writes OSC 8 link to output")
  assert_true(
    headless_ctx.written_outputs[1]:find("\27]8;;https://gosupersonic.sh/", 1, true) ~= nil,
    "headless fallback output contains OSC 8 hyperlink sequence"
  )
  assert_true(
    headless_ctx.written_outputs[1]:find(
      "https://gosupersonic.sh/projects/proj-remote/boards/board-remote?filter=human_gated",
      1,
      true
    ) ~= nil,
    "headless fallback output contains plain printable URL"
  )
  assert_true(
    #headless_ctx.notifications >= 1
      and headless_ctx.notifications[1].message:find("filter=human_gated", 1, true) ~= nil,
    "headless fallback notifies with printable URL"
  )

  -- Headless fallback also triggers if host.open_url returns false
  local failing_mock, failing_ctx = create_mock_rex({ open_url_fails = true })
  supersonic.setup({ project_id = "proj-remote" }, failing_mock)
  local fail_res = supersonic.open_human_gates()
  assert_eq(fail_res.method, "osc8_fallback", "falls back to OSC 8 when open_url returns false")
  assert_eq(#failing_ctx.written_outputs, 1, "writes OSC 8 link when open_url returns false")

  -- OSC 7501 & OSC 7577 preserve remote server/session_id across SSH drops & macOS <-> iOS handoff
  local osc_7501_remote = osc.encode_7501("blocked", {
    task_key = "ENG-161",
    role = "developer",
    run_id = "run-remote-161",
    reason = "ssh_approval",
    server = "devbox.tailnet.ts.net",
    session_id = "rex-sess-tailscale-1",
  })
  local parsed_7501_remote = assert(osc.parse_7501(osc_7501_remote), "parses remote OSC 7501")
  assert_eq(parsed_7501_remote.server, "devbox.tailnet.ts.net", "OSC 7501 preserves server")
  assert_eq(
    parsed_7501_remote.session_id,
    "rex-sess-tailscale-1",
    "OSC 7501 preserves session_id"
  )

  local osc_7577_remote = osc.encode_7577({
    resume_id = "res-remote-161",
    task_key = "ENG-161",
    role = "developer",
    run_id = "run-remote-161",
    cwd = "/srv/repos/supersonic/.supersonic/worktrees/eng-161",
    command = "claude --resume",
    server = "devbox.tailnet.ts.net",
    session_id = "rex-sess-tailscale-1",
  })
  local parsed_7577_remote = assert(osc.parse_7577(osc_7577_remote), "parses remote OSC 7577")
  assert_eq(parsed_7577_remote.server, "devbox.tailnet.ts.net", "OSC 7577 preserves server")
  assert_eq(
    parsed_7577_remote.session_id,
    "rex-sess-tailscale-1",
    "OSC 7577 preserves session_id"
  )

  -- Simulate iOS client attaching to the remote Tailscale rex-server after macOS disconnect
  local ios_mock, ios_ctx = create_mock_rex()
  supersonic.setup({}, ios_mock)
  ios_ctx.events["session.restore"]({
    server = "devbox.tailnet.ts.net",
    remote = true,
    session_id = "rex-sess-tailscale-1",
    panes = {
      {
        pane_id = "ios-pane-1",
        tab_id = "ios-tab-1",
        osc_7577 = osc_7577_remote,
        osc_7501 = osc_7501_remote,
      },
    },
  })
  local restored_binding = supersonic.get_state().panes["ios-pane-1"]
  assert_true(restored_binding ~= nil, "restores pane binding on iOS handoff")
  assert_eq(restored_binding.server, "devbox.tailnet.ts.net", "preserves server on restore")
  assert_eq(restored_binding.remote, true, "preserves remote flag on restore")
  assert_eq(
    restored_binding.session_id,
    "rex-sess-tailscale-1",
    "preserves session_id on restore"
  )
  assert_eq(restored_binding.state, "blocked", "restores blocked state from OSC 7501")
  assert_eq(
    restored_binding.worktree_path,
    "/srv/repos/supersonic/.supersonic/worktrees/eng-161",
    "preserves remote worktree path on restore"
  )
  assert_eq(
    ios_ctx.pane_statuses["ios-pane-1"],
    "ENG-161 (developer) [blocked]",
    "restores blocked pane badge on iOS handoff"
  )

  -- Simulate Tailscale reconnect where Rex assigns a new pane_id for the same resume_id
  ios_ctx.events["pane.osc"]({
    pane_id = "ios-pane-1",
    data = osc_7501_remote,
  })
  assert_eq(
    supersonic.get_state().paused_roles["developer"].pane_id,
    "ios-pane-1",
    "paused role tracks initial pane_id"
  )
  ios_ctx.events["session.reconnect"]({
    server = "devbox.tailnet.ts.net",
    session_id = "rex-sess-tailscale-2",
    panes = {
      {
        pane_id = "ios-pane-reconnected-2",
        resume_id = "res-remote-161",
      },
    },
  })
  assert_eq(supersonic.get_state().panes["ios-pane-1"], nil, "clears stale pane_id on remap")
  local remapped = supersonic.get_state().panes["ios-pane-reconnected-2"]
  assert_true(remapped ~= nil, "rebinds pane by resume_id across reconnect")
  assert_eq(remapped.task_key, "ENG-161", "preserves task_key across pane_id remap")
  assert_eq(remapped.session_id, "rex-sess-tailscale-2", "updates session_id on reconnect")
  assert_eq(
    supersonic.get_state().paused_roles["developer"].pane_id,
    "ios-pane-reconnected-2",
    "updates paused role pane_id on reconnect remap"
  )
  ios_ctx.commands["supersonic.jump_blocked"].handler()
  assert_eq(
    ios_ctx.focused_panes[1],
    "ios-pane-reconnected-2",
    "jump_blocked focuses remapped pane after reconnect"
  )
end

-- 11. Entrypoint compatibility (`init.lua` and root `supersonic.lua`)
do
  local from_init = dofile("plugins/rex/init.lua")
  assert_eq(from_init.version, "0.1.0", "init.lua exports supersonic module")
  local from_root = dofile("plugins/rex/supersonic.lua")
  assert_eq(from_root.version, "0.1.0", "root supersonic.lua exports supersonic module")
end

print(string.format("Lua tests passed: %d assertions across supersonic.lua & osc.lua", passed))
