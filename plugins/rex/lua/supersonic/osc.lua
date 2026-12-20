--- OSC 7501 (Program Status Protocol) and OSC 7577 (Program Resume Protocol)
--- helpers for the Supersonic Rex plugin.

---@alias SupersonicProgramState "idle" | "working" | "blocked" | "done" | "error"

---@class Osc7501Message
---@field code integer
---@field state SupersonicProgramState
---@field reason? string
---@field task_key? string
---@field role? string
---@field run_id? string
---@field server? string
---@field session_id? string
---@field raw string

---@class Osc7577Message
---@field code integer
---@field resume_id? string
---@field command? string
---@field cwd? string
---@field task_key? string
---@field role? string
---@field run_id? string
---@field server? string
---@field session_id? string
---@field raw string

---@class Osc7501Meta
---@field reason? string
---@field task_key? string
---@field role? string
---@field run_id? string
---@field server? string
---@field session_id? string

---@class Osc7577Meta
---@field resume_id? string
---@field command? string
---@field cwd? string
---@field task_key? string
---@field role? string
---@field run_id? string
---@field server? string
---@field session_id? string

local M = {}

local ESC = "\27"
local BEL = "\7"
local ST = "\27\\"

local VALID_STATES = {
  idle = "idle",
  working = "working",
  running = "working",
  blocked = "blocked",
  waiting = "blocked",
  done = "done",
  completed = "done",
  error = "error",
  failed = "error",
}

---@param value string
---@return string
local function trim(value)
  return (value:gsub("^%s+", ""):gsub("%s+$", ""))
end

---@param raw string
---@return integer? code, string? body
function M.extract_osc(raw)
  if type(raw) ~= "string" then
    return nil, nil
  end

  local code_str, body = raw:match("^" .. ESC .. "%](%d+);(.-)" .. BEL .. "$")
  if not code_str then
    code_str, body = raw:match("^" .. ESC .. "%](%d+);(.-)" .. ESC .. "\\$")
  end
  if not code_str then
    return nil, nil
  end

  return tonumber(code_str), body
end

---@param body string
---@return table<string, string>
local function parse_kv(body)
  local fields = {}
  for segment in body:gmatch("[^;]+") do
    local k, v = segment:match("^([^=]+)=(.*)$")
    if k and v then
      fields[trim(k):lower()] = trim(v)
    end
  end
  return fields
end

---@param state string?
---@return SupersonicProgramState?
function M.normalize_state(state)
  if type(state) ~= "string" then
    return nil
  end
  return VALID_STATES[trim(state):lower()]
end

--- Parse an OSC 7501 payload or raw escape sequence.
--- Supports both simple payloads (`"blocked"`, `"\27]7501;working\7"`) and
--- structured key=value payloads (`"state=blocked;reason=permission;task=ENG-80;role=developer"`).
---@param input string
---@return Osc7501Message?
function M.parse_7501(input)
  if type(input) ~= "string" or input == "" then
    return nil
  end

  local body = input
  local code, extracted = M.extract_osc(input)
  if code ~= nil then
    if code ~= 7501 then
      return nil
    end
    body = extracted or ""
  end

  body = trim(body)
  if body == "" then
    return nil
  end

  local direct_state = M.normalize_state(body)
  if direct_state then
    return {
      code = 7501,
      state = direct_state,
      raw = input,
    }
  end

  local fields = parse_kv(body)
  local state_value = fields.state or fields.status
  if not state_value then
    -- Support leading bare state followed by `;key=value` pairs (e.g. "blocked;reason=approval")
    local first_segment = body:match("^([^;]+)")
    if first_segment and not first_segment:find("=", 1, true) then
      state_value = first_segment
    end
  end

  local normalized = M.normalize_state(state_value)
  if not normalized then
    return nil
  end

  return {
    code = 7501,
    state = normalized,
    reason = fields.reason or fields.message,
    task_key = fields.task or fields.task_key,
    role = fields.role,
    run_id = fields.run_id,
    server = fields.server or fields.host or fields.remote,
    session_id = fields.session_id or fields.session,
    raw = input,
  }
end

--- Encode an OSC 7501 Program Status sequence.
---@param state SupersonicProgramState
---@param meta? Osc7501Meta
---@return string
function M.encode_7501(state, meta)
  local normalized = M.normalize_state(state) or "idle"
  local parts = { "state=" .. normalized }
  if meta then
    if meta.task_key and meta.task_key ~= "" then
      parts[#parts + 1] = "task=" .. meta.task_key
    end
    if meta.role and meta.role ~= "" then
      parts[#parts + 1] = "role=" .. meta.role
    end
    if meta.run_id and meta.run_id ~= "" then
      parts[#parts + 1] = "run_id=" .. meta.run_id
    end
    if meta.reason and meta.reason ~= "" then
      parts[#parts + 1] = "reason=" .. meta.reason
    end
    if meta.server and meta.server ~= "" then
      parts[#parts + 1] = "server=" .. meta.server
    end
    if meta.session_id and meta.session_id ~= "" then
      parts[#parts + 1] = "session_id=" .. meta.session_id
    end
  end
  return ESC .. "]7501;" .. table.concat(parts, ";") .. BEL
end

--- Parse an OSC 7577 Program Resume payload or raw escape sequence.
---@param input string
---@return Osc7577Message?
function M.parse_7577(input)
  if type(input) ~= "string" or input == "" then
    return nil
  end

  local body = input
  local code, extracted = M.extract_osc(input)
  if code ~= nil then
    if code ~= 7577 then
      return nil
    end
    body = extracted or ""
  end

  body = trim(body)
  if body == "" then
    return nil
  end

  local fields = parse_kv(body)
  if not next(fields) then
    return {
      code = 7577,
      resume_id = body,
      raw = input,
    }
  end

  return {
    code = 7577,
    resume_id = fields.resume_id or fields.id or fields.token,
    command = fields.cmd or fields.command,
    cwd = fields.cwd,
    task_key = fields.task or fields.task_key,
    role = fields.role,
    run_id = fields.run_id,
    server = fields.server or fields.host or fields.remote,
    session_id = fields.session_id or fields.session,
    raw = input,
  }
end

--- Encode an OSC 7577 Program Resume sequence using ST terminator.
---@param meta Osc7577Meta
---@return string
function M.encode_7577(meta)
  local parts = {}
  if meta.resume_id and meta.resume_id ~= "" then
    parts[#parts + 1] = "resume_id=" .. meta.resume_id
  end
  if meta.task_key and meta.task_key ~= "" then
    parts[#parts + 1] = "task=" .. meta.task_key
  end
  if meta.role and meta.role ~= "" then
    parts[#parts + 1] = "role=" .. meta.role
  end
  if meta.run_id and meta.run_id ~= "" then
    parts[#parts + 1] = "run_id=" .. meta.run_id
  end
  if meta.cwd and meta.cwd ~= "" then
    parts[#parts + 1] = "cwd=" .. meta.cwd
  end
  if meta.command and meta.command ~= "" then
    parts[#parts + 1] = "cmd=" .. meta.command
  end
  if meta.server and meta.server ~= "" then
    parts[#parts + 1] = "server=" .. meta.server
  end
  if meta.session_id and meta.session_id ~= "" then
    parts[#parts + 1] = "session_id=" .. meta.session_id
  end
  return ESC .. "]7577;" .. table.concat(parts, ";") .. ST
end

--- Format an OSC 8 terminal hyperlink using ST terminator.
---@param url string
---@param label? string
---@return string
function M.encode_osc8(url, label)
  local text = (label and label ~= "") and label or url
  return ESC .. "]8;;" .. url .. ST .. text .. ESC .. "]8;;" .. ST
end

return M
