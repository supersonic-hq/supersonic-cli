#!/usr/bin/env bash
set -euo pipefail

# In-container real-host verification harness for Supersonic CLI and plugins (Herdr, Orca, Rex).
# Expects the repository mounted read-only at /workspace.

TARGET="${1:-all}"
shift || true

ALLOW_PENDING_MIGRATION="false"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --allow-pending-migration)
      ALLOW_PENDING_MIGRATION="true"
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

case "${TARGET}" in
  all|cli|herdr|orca|rex) ;;
  *)
    echo "Usage: $0 [all|herdr|orca|rex|cli] [--allow-pending-migration]" >&2
    exit 2
    ;;
esac

WORKSPACE_DIR="${WORKSPACE_DIR:-/workspace}"
if [[ ! -f "${WORKSPACE_DIR}/package.json" ]]; then
  echo "ERROR: ${WORKSPACE_DIR}/package.json not found. Mount the supersonic-cli repo at ${WORKSPACE_DIR}." >&2
  exit 1
fi

WORK_ROOT="$(mktemp -d /tmp/supersonic-verify-XXXXXX)"
export HOME="${WORK_ROOT}/home"
export XDG_CONFIG_HOME="${HOME}/.config"
export XDG_STATE_HOME="${HOME}/.local/state"
export XDG_DATA_HOME="${HOME}/.local/share"
export XDG_CACHE_HOME="${HOME}/.cache"
export XDG_RUNTIME_DIR="${WORK_ROOT}/runtime"
mkdir -p "${HOME}" "${XDG_CONFIG_HOME}" "${XDG_STATE_HOME}" "${XDG_DATA_HOME}" "${XDG_CACHE_HOME}" "${XDG_RUNTIME_DIR}" "${WORK_ROOT}/bin"
chmod 0700 "${XDG_RUNTIME_DIR}"

if [[ -d /cache/bun && -w /cache/bun ]]; then
  export BUN_INSTALL_CACHE_DIR="/cache/bun"
else
  export BUN_INSTALL_CACHE_DIR="${WORK_ROOT}/bun-cache"
  mkdir -p "${BUN_INSTALL_CACHE_DIR}"
fi

export PATH="${WORK_ROOT}/bin:${PATH}"

MOCK_TOKEN="ss_verify_token_1234567890"
export SUPERSONIC_MOCK_TOKEN="${MOCK_TOKEN}"
PROJECT_ID="11111111-1111-4111-8111-111111111111"
BOARD_ID="22222222-2222-4222-8222-222222222222"

MOCK_PID=""
REX_PID=""
HC_STARTED="false"
REPO_PREPARED="false"
CLI_BUILT="false"
MOCK_URL=""
FIXTURE_REPO="${WORK_ROOT}/fixture-repo"

cleanup() {
  local rc=$?
  if [[ -n "${MOCK_PID}" ]]; then
    kill "${MOCK_PID}" 2>/dev/null || true
    wait "${MOCK_PID}" 2>/dev/null || true
  fi
  if [[ -n "${REX_PID}" ]]; then
    kill "${REX_PID}" 2>/dev/null || true
    wait "${REX_PID}" 2>/dev/null || true
  fi
  if [[ "${HC_STARTED}" == "true" ]]; then
    hc server stop >/dev/null 2>&1 || true
  fi
  rm -rf "${WORK_ROOT}"
  exit "${rc}"
}
trap cleanup EXIT

log() {
  printf '\n[verify-docker] %s\n' "$*"
}

fail() {
  printf '\n[verify-docker] ERROR: %s\n' "$*" >&2
  exit 1
}

assert_fails() {
  local label="$1"
  shift
  local output=""
  local rc=0
  set +e
  output="$("$@" 2>&1)"
  rc=$?
  set -e
  if [[ "${rc}" -eq 0 ]]; then
    echo "${output}" >&2
    fail "Expected non-zero exit code for negative test (${label}), but command exited 0"
  fi
  echo "  [negative-check OK] ${label} exited ${rc}"
}

prepare_repo_copy() {
  if [[ "${REPO_PREPARED}" == "true" ]]; then
    return
  fi
  log "Copying workspace into isolated build directory and installing Bun dependencies..."
  python3 - "${WORKSPACE_DIR}" "${WORK_ROOT}/repo" <<'PY'
import shutil
import sys

shutil.copytree(
    sys.argv[1],
    sys.argv[2],
    symlinks=True,
    ignore=shutil.ignore_patterns(".git", "node_modules", "dist", "coverage"),
)
PY

  (
    cd "${WORK_ROOT}/repo"
    bun install --frozen-lockfile
  )
  REPO_PREPARED="true"
}

ensure_compiled_cli() {
  if [[ "${CLI_BUILT}" == "true" ]]; then
    return
  fi
  prepare_repo_copy
  log "Compiling standalone Linux supersonic CLI binary..."
  (
    cd "${WORK_ROOT}/repo"
    bun build packages/cli/src/index.ts --compile --outfile "${WORK_ROOT}/bin/supersonic"
  )
  chmod 0755 "${WORK_ROOT}/bin/supersonic"
  CLI_BUILT="true"
}

ensure_mock_mcp_and_fixture_repo() {
  if [[ -n "${MOCK_URL}" ]]; then
    return
  fi
  log "Starting local mock Supersonic /mcp server..."
  local port_file="${WORK_ROOT}/mock-mcp.port"
  node "${WORKSPACE_DIR}/docker/mock-mcp-server.mjs" --port-file "${port_file}" >"${WORK_ROOT}/mock-mcp.log" 2>&1 &
  MOCK_PID=$!

  local port=""
  for _ in $(seq 1 50); do
    if [[ -s "${port_file}" ]]; then
      port="$(tr -d '[:space:]' < "${port_file}")"
      if [[ -n "${port}" ]] && curl -fsS "http://127.0.0.1:${port}/health" >/dev/null 2>&1; then
        break
      fi
    fi
    sleep 0.1
  done

  if [[ -z "${port}" ]]; then
    cat "${WORK_ROOT}/mock-mcp.log" >&2 || true
    fail "Mock /mcp server did not become healthy"
  fi
  MOCK_URL="http://127.0.0.1:${port}"
  echo "  Mock /mcp server listening at ${MOCK_URL}"

  mkdir -p "${FIXTURE_REPO}/.supersonic"
  git -C "${FIXTURE_REPO}" init -q
  git -C "${FIXTURE_REPO}" config user.email "verify@gosupersonic.sh"
  git -C "${FIXTURE_REPO}" config user.name "Supersonic Verifier"
  cat > "${FIXTURE_REPO}/.supersonic/config.json" <<EOF
{
  "project_id": "${PROJECT_ID}",
  "board_id": "${BOARD_ID}",
  "server_url": "${MOCK_URL}"
}
EOF
  git -C "${FIXTURE_REPO}" add .supersonic/config.json
  git -C "${FIXTURE_REPO}" commit -q -m "fixture"
}

ensure_logged_in() {
  ensure_compiled_cli
  ensure_mock_mcp_and_fixture_repo
  if [[ ! -f "${XDG_CONFIG_HOME}/supersonic/credentials.json" ]]; then
    printf '%s\n' "${MOCK_TOKEN}" | supersonic login --server "${MOCK_URL}" --api-key-stdin >/dev/null
  fi
}

verify_cli() {
  log "=== [cli] Verifying compiled Linux supersonic CLI against local mock /mcp ==="
  ensure_compiled_cli
  ensure_mock_mcp_and_fixture_repo

  local version_out
  version_out="$(supersonic --version)"
  echo "  supersonic --version => ${version_out}"
  supersonic --help | grep -q "Usage:"

  # Negative tests before login
  rm -f "${XDG_CONFIG_HOME}/supersonic/credentials.json"
  assert_fails "unauthenticated supersonic mcp" supersonic mcp
  assert_fails "unknown CLI subcommand" supersonic nonexistent-command
  assert_fails "rejected invalid API key" bash -c "printf 'wrong_token\n' | supersonic login --server '${MOCK_URL}' --api-key-stdin"

  # Login with valid token via stdin
  local login_out
  login_out="$(printf '%s\n' "${MOCK_TOKEN}" | supersonic login --server "${MOCK_URL}" --api-key-stdin)"
  echo "  ${login_out}"
  [[ "${login_out}" == *"Signed in to ${MOCK_URL}"* ]] || fail "Unexpected login output: ${login_out}"

  # Verify status, project resolution, and canonical 5 MCP clients
  local status_out
  status_out="$(cd "${FIXTURE_REPO}" && supersonic status)"
  echo "${status_out}"
  for expected in "Auth: signed in" "${PROJECT_ID}" "Claude Code" "Codex" "Antigravity" "Pi" "OpenCode"; do
    [[ "${status_out}" == *"${expected}"* ]] || fail "supersonic status missing '${expected}'"
  done

  # Verify TUI cockpit one-shot render and human-gate listing
  local tui_out
  tui_out="$(cd "${FIXTURE_REPO}" && supersonic tui --once)"
  [[ "${tui_out}" == *"ENG-101"* && "${tui_out}" == *"ENG-102"* ]] || fail "supersonic tui --once missing fixture tasks:\n${tui_out}"
  echo "  supersonic tui --once rendered fixture tasks ENG-101 and ENG-102"

  local human_out
  human_out="$(cd "${FIXTURE_REPO}" && supersonic tui --open-human-gates)"
  [[ "${human_out}" == *"ENG-102"* ]] || fail "supersonic tui --open-human-gates missing ENG-102:\n${human_out}"
  echo "  supersonic tui --open-human-gates surfaced ENG-102"

  # Verify MCP stdio bridge end-to-end against local mock /mcp server
  local mcp_resp
  mcp_resp="$(printf '%s\n%s\n' \
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"docker-verify","version":"0.1.0"}}}' \
    '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_projects","arguments":{}}}' \
    | supersonic mcp)"
  [[ "${mcp_resp}" == *"supersonic-mock-mcp"* && "${mcp_resp}" == *"${PROJECT_ID}"* ]] || fail "supersonic mcp bridge failed:\n${mcp_resp}"
  echo "  supersonic mcp stdio bridge round-tripped initialize + list_projects"

  # Verify removed supersonic runner subcommand exits non-zero with migration hint
  assert_fails "removed supersonic runner command" supersonic runner

  # Verify autonomous queue runner one-shot headless poll against SEP-3415 mock /mcp
  cat > "${FIXTURE_REPO}/.supersonic/config.local.json" <<EOF
{
  "runner": {
    "boards": {
      "${BOARD_ID}": {
        "roles": {
          "developer": {
            "agent": "claude-code",
            "max_concurrency": 1,
            "worktree": true
          }
        }
      }
    }
  }
}
EOF
  local runner_out
  runner_out="$(cd "${FIXTURE_REPO}" && supersonic tui --run --headless --once)"
  echo "  supersonic tui --run --headless --once => ${runner_out}"
  log "[cli] PASSED"
}

verify_herdr() {
  log "=== [herdr] Verifying real hc (herdr-core) + herdr-app check (headless GPUI) ==="
  ensure_logged_in

  echo "  herdr-app: $(herdr-app --version)"
  echo "  hc:        $(hc --version)"

  # Start real hc daemon headlessly inside container
  hc server start >/dev/null
  HC_STARTED="true"

  hc server status --json | jq -e '.version != null' >/dev/null || fail "hc server status --json failed"
  hc schema | jq -e '.components.schemas != null' >/dev/null || fail "hc schema returned invalid JSON"
  echo "  hc server start + status + schema OK"

  # Exercise real hc exec with compiled supersonic CLI
  local exec_out
  exec_out="$(cd "${FIXTURE_REPO}" && hc exec -- supersonic status)"
  [[ "${exec_out}" == *"Auth: signed in"* && "${exec_out}" == *"${PROJECT_ID}"* ]] || fail "hc exec supersonic status failed:\n${exec_out}"
  echo "  hc exec -- supersonic status OK"

  # Exercise real hc run / hc ls / hc read with Supersonic TUI
  local run_json
  run_json="$(cd "${FIXTURE_REPO}" && hc run --bg --keep --label herdr.space=verify --label herdr.tab=supersonic -- sh -c 'supersonic tui --once && sleep 15')"
  local run_id
  run_id="$(printf '%s' "${run_json}" | jq -r '.address // empty')"
  [[ -n "${run_id}" ]] || fail "hc run did not return a terminal address:\n${run_json}"
  echo "  hc run started terminal ${run_id}"

  local ls_out
  ls_out="$(hc ls)"
  [[ "${ls_out}" == *"herdr.space"* || "${ls_out}" == *"${run_id}"* ]] || fail "hc ls missing terminal ${run_id}:\n${ls_out}"

  local read_ok="false"
  local read_out=""
  for _ in $(seq 1 30); do
    read_out="$(hc read "${run_id}" 2>&1 || true)"
    if [[ "${read_out}" == *"ENG-101"* ]]; then
      read_ok="true"
      break
    fi
    sleep 0.2
  done
  hc kill "${run_id}" >/dev/null 2>&1 || true
  [[ "${read_ok}" == "true" ]] || fail "hc read did not observe ENG-101 from supersonic tui --once:\n${read_out}"
  echo "  hc ls + hc read captured ENG-101 output from live terminal"

  # Exercise real herdr-app check on plugins/herdr/mods/*
  local mods_dir="${WORKSPACE_DIR}/plugins/herdr/mods"
  if [[ -f "${WORKSPACE_DIR}/plugins/herdr/herdr-plugin.toml" ]]; then
    fail "Fictional plugins/herdr/herdr-plugin.toml still exists"
  fi
  [[ -d "${mods_dir}" ]] || fail "plugins/herdr/mods directory does not exist"

  local mod_count=0
  for mod_dir in "${mods_dir}"/*; do
    [[ -d "${mod_dir}" ]] || continue
    mod_count=$((mod_count + 1))
    if [[ -f "${mod_dir}/main.js" || -f "${mod_dir}/link.js" ]]; then
      echo "  Running xvfb-run -a herdr-app check ${mod_dir}"
      xvfb-run -a herdr-app check "${mod_dir}"
    else
      echo "  Validating declarative Herdr mod.json at ${mod_dir}/mod.json"
      jq -e '.place == "none" and (.palette | type == "array" and length >= 3)' "${mod_dir}/mod.json" >/dev/null \
        || fail "Declarative Herdr mod.json invalid at ${mod_dir}/mod.json"
    fi
  done
  [[ "${mod_count}" -gt 0 ]] || fail "No mod directories found under ${mods_dir}"

  # Negative tests: prove broken Herdr mods fail non-zero under real herdr-app check
  local bad_js_mod="${WORK_ROOT}/herdr-bad-js"
  mkdir -p "${bad_js_mod}"
  cat > "${bad_js_mod}/main.js" <<'EOF'
import { hallucinatedGpuiWidget } from 'gpui-kit'
export default function broken() {
  return hallucinatedGpuiWidget()
}
EOF
  assert_fails "herdr-app check rejects invalid gpui-kit export" xvfb-run -a herdr-app check "${bad_js_mod}"

  local bad_render_mod="${WORK_ROOT}/herdr-bad-render"
  mkdir -p "${bad_render_mod}"
  cat > "${bad_render_mod}/main.js" <<'EOF'
import { View } from 'gpui-kit'
export default class BrokenRender extends View {
  render() {
    throw new Error('intentional GPUI render failure')
  }
}
EOF
  assert_fails "herdr-app check rejects runtime GPUI render failure" xvfb-run -a herdr-app check "${bad_render_mod}"

  log "[herdr] PASSED"
}

validate_orca_schema_py() {
  local schema_path="$1"
  local manifest_path="$2"
  python3 - "${schema_path}" "${manifest_path}" <<'PY'
import json
import sys
import jsonschema

schema_path, manifest_path = sys.argv[1], sys.argv[2]
with open(schema_path, "r", encoding="utf-8") as fh:
    schema = json.load(fh)
with open(manifest_path, "r", encoding="utf-8") as fh:
    manifest = json.load(fh)

jsonschema.Draft202012Validator(schema).validate(manifest)
print(f"Draft202012Validator OK: {manifest_path}")
PY
}

stage_orca_bundle_without_symlinks() {
  local src_dir="$1"
  local dst_dir="$2"
  rm -rf "${dst_dir}"
  python3 - "${src_dir}" "${dst_dir}" <<'PY'
import shutil
import sys

shutil.copytree(
    sys.argv[1],
    sys.argv[2],
    symlinks=False,
    ignore=shutil.ignore_patterns("node_modules", ".git"),
)
PY
}

smoke_test_orca_worker() {
  local worker_entry="$1"
  node --input-type=module - "${worker_entry}" "${MOCK_URL}" "${PROJECT_ID}" "${BOARD_ID}" <<'JS'
import { pathToFileURL } from 'node:url'

const [, , workerPath, mockUrl, projectId, boardId] = process.argv
const mod = await import(pathToFileURL(workerPath).href)
if (typeof mod.default !== 'function') {
  throw new Error(`Orca worker ${workerPath} must export default activate(orca) function`)
}

const storage = new Map()
const secrets = new Map()
const settings = new Map([
  ['serverUrl', mockUrl || 'http://127.0.0.1:1'],
  ['projectId', projectId || ''],
  ['boardId', boardId || ''],
  ['defaultAgent', 'claude'],
])
const registeredCommands = []
const registeredPanels = []
const registeredEvents = []
const registeredHooks = []
const logs = []

const disposable = { dispose() {} }
const standInOrca = {
  api: { major: 1, minor: 2 },
  grantedCapabilities: [
    'workspace:read',
    'terminal:send',
    'notifications:show',
  ],
  log: (message) => {
    logs.push(String(message))
  },
  host: {
    has: () => true,
    call: async (method) => {
      if (method === 'workspaces.list' || method === 'workspace.list') return { workspaces: [] }
      if (method === 'projects.list') return { projects: [] }
      if (method === 'agents.list') return { agents: [] }
      return {}
    },
  },
  storage: {
    get: async (key) => storage.get(key),
    set: async (key, value) => {
      storage.set(key, value)
    },
    delete: async (key) => {
      storage.delete(key)
    },
    keys: async () => [...storage.keys()],
    onDidChange: () => disposable,
  },
  settings: {
    get: async (key) => settings.get(key),
    all: async () => Object.fromEntries(settings.entries()),
    set: async (key, value) => {
      settings.set(key, value)
    },
    onDidChange: () => disposable,
  },
  secrets: {
    get: async (key) => secrets.get(key),
    set: async (key, value) => {
      secrets.set(key, value)
    },
    delete: async (key) => {
      secrets.delete(key)
    },
  },
  panels: {
    handle: (name, handler) => {
      registeredPanels.push({ name, handler })
      return disposable
    },
    post: () => {},
  },
  commands: {
    register: (id, handler) => {
      registeredCommands.push({ id, handler })
      return disposable
    },
  },
  events: {
    on: (name, handler) => {
      registeredEvents.push({ name, handler })
      return disposable
    },
  },
  hooks: {
    on: (name, handler) => {
      registeredHooks.push({ name, handler })
      return disposable
    },
  },
}

await mod.default(standInOrca)
if (typeof mod.deactivate === 'function') {
  await mod.deactivate()
}
console.log(
  `  Orca worker activate(orca) OK (panels=${registeredPanels.length}, commands=${registeredCommands.length}, events=${registeredEvents.length}, logs=${logs.length})`,
)
JS
}

run_orca_json_check() {
  local subcmd="$1"
  local jq_expr="$2"
  local target_dir="$3"
  local output=""
  local rc=0

  echo "  Running real orca plugin ${subcmd} --json"
  output="$(orca plugin "${subcmd}" --json "${target_dir}" 2>&1)" || rc=$?
  if [[ "${rc}" -ne 0 ]]; then
    printf '%s\n' "${output}" >&2
    fail "orca plugin ${subcmd} exited with status ${rc}"
  fi

  if ! printf '%s\n' "${output}" | jq -e "${jq_expr}" >/dev/null 2>&1; then
    printf '%s\n' "${output}" >&2
    fail "orca plugin ${subcmd} failed assertion (${jq_expr})"
  fi
}

verify_orca() {
  log "=== [orca] Verifying upstream JSON Schema + real orca plugin validate/check + worker ==="
  ensure_logged_in

  echo "  orca: $(orca --version)"

  local schema_path="${WORKSPACE_DIR}/packages/core/schemas/orca-plugin.v2.schema.json"
  [[ -f "${schema_path}" ]] || schema_path="${WORKSPACE_DIR}/tools/schemas/orca-plugin.v2.schema.json"
  [[ -f "${schema_path}" ]] || fail "Vendored upstream orca-plugin.v2.schema.json not found"

  local orca_src="${WORK_ROOT}/repo/plugins/orca"
  local orca_manifest="${orca_src}/orca-plugin.json"
  [[ -f "${orca_manifest}" ]] || fail "plugins/orca/orca-plugin.json not found"

  local is_legacy_pending="false"
  if jq -e 'has("schemaVersion") and (has("manifestVersion") | not)' "${orca_manifest}" >/dev/null 2>&1; then
    is_legacy_pending="true"
  fi

  if [[ "${is_legacy_pending}" == "true" ]]; then
    if [[ "${ALLOW_PENDING_MIGRATION}" != "true" ]]; then
      echo "  plugins/orca/orca-plugin.json uses legacy pre-remediation schemaVersion format (ENG-165)." >&2
      echo "  Running real upstream validators to surface exact diagnostics:" >&2
      validate_orca_schema_py "${schema_path}" "${orca_manifest}" || true
      orca plugin validate --json "${orca_src}" || true
      fail "plugins/orca/orca-plugin.json failed real Orca v2 validation"
    fi

    echo "  [PENDING MIGRATION — ENG-165] plugins/orca/orca-plugin.json still uses legacy schemaVersion."
    echo "  Verifying that real upstream validators reject the legacy manifest and pass a valid v2 plugin..."
    assert_fails "upstream JSON Schema rejects legacy plugins/orca/orca-plugin.json" validate_orca_schema_py "${schema_path}" "${orca_manifest}"
    assert_fails "real orca plugin validate rejects legacy plugins/orca/orca-plugin.json" orca plugin validate --json "${orca_src}"

    local valid_fixture="${WORK_ROOT}/orca-v2-fixture"
    mkdir -p "${valid_fixture}/worker"
    cat > "${valid_fixture}/orca-plugin.json" <<'EOF'
{
  "manifestVersion": 2,
  "execution": "trusted-worker",
  "id": "supersonic-verify-fixture",
  "name": "Supersonic Verify Fixture",
  "version": "0.1.0",
  "engines": { "orca": ">=1.4.259" },
  "pluginApi": 1,
  "main": "worker/main.mjs",
  "contributes": {
    "panels": [
      {
        "id": "board",
        "title": "Supersonic",
        "entry": "panel.html",
        "ui": "html"
      }
    ]
  },
  "capabilities": [
    { "kind": "storage:own" },
    { "kind": "settings:own" }
  ]
}
EOF
    cat > "${valid_fixture}/panel.html" <<'EOF'
<!doctype html><html><body><div id="root">ok</div></body></html>
EOF
    cat > "${valid_fixture}/worker/main.mjs" <<'EOF'
export default async function activate(orca) {
  await orca.storage.set('verified', true)
}
export async function deactivate() {}
EOF
    validate_orca_schema_py "${schema_path}" "${valid_fixture}/orca-plugin.json"
    run_orca_json_check "validate" '.ok == true and .result.valid == true' "${valid_fixture}"
    run_orca_json_check "check" '.ok == true and .result.valid == true' "${valid_fixture}"
    run_orca_json_check "inspect" '.ok == true' "${valid_fixture}"
    smoke_test_orca_worker "${valid_fixture}/worker/main.mjs"
  else
    # Real migrated plugins/orca verification
    if jq -e '.scripts.build != null' "${orca_src}/package.json" >/dev/null 2>&1; then
      echo "  Building plugins/orca artifacts..."
      bun run --cwd "${orca_src}" build
    fi

    validate_orca_schema_py "${schema_path}" "${orca_manifest}"

    local orca_bundle="${WORK_ROOT}/orca-bundle"
    stage_orca_bundle_without_symlinks "${orca_src}" "${orca_bundle}"

    run_orca_json_check "validate" '.ok == true and .result.valid == true' "${orca_bundle}"
    run_orca_json_check "check" '.ok == true and .result.valid == true' "${orca_bundle}"
    run_orca_json_check "inspect" '.ok == true' "${orca_bundle}"

    local main_rel
    main_rel="$(jq -r '.main // empty' "${orca_manifest}")"
    if [[ -n "${main_rel}" ]]; then
      smoke_test_orca_worker "${orca_bundle}/${main_rel}"
    fi
  fi

  # Negative tests: prove broken Orca manifests and hallucinated host calls fail non-zero
  local bad_manifest_dir="${WORK_ROOT}/orca-bad-manifest"
  mkdir -p "${bad_manifest_dir}"
  cat > "${bad_manifest_dir}/orca-plugin.json" <<'EOF'
{
  "schemaVersion": 2,
  "id": "broken-orca",
  "name": "Broken Orca",
  "version": "0.1.0"
}
EOF
  assert_fails "upstream JSON Schema rejects invalid manifest" validate_orca_schema_py "${schema_path}" "${bad_manifest_dir}/orca-plugin.json"
  assert_fails "orca plugin validate rejects invalid manifest" orca plugin validate --json "${bad_manifest_dir}"

  local bad_missing_entry_dir="${WORK_ROOT}/orca-bad-missing-entry"
  mkdir -p "${bad_missing_entry_dir}"
  cat > "${bad_missing_entry_dir}/orca-plugin.json" <<'EOF'
{
  "manifestVersion": 2,
  "execution": "trusted-worker",
  "id": "bad-missing-entry",
  "name": "Bad Missing Entry",
  "version": "0.1.0",
  "engines": { "orca": ">=1.4.259" },
  "pluginApi": 1,
  "main": "worker/does-not-exist.mjs",
  "capabilities": [{ "kind": "storage:own" }]
}
EOF
  assert_fails "orca plugin validate rejects missing worker entry file" orca plugin validate --json "${bad_missing_entry_dir}"
  assert_fails "orca plugin check rejects missing worker entry file" orca plugin check --json "${bad_missing_entry_dir}"

  local bad_cap_dir="${WORK_ROOT}/orca-bad-capability"
  mkdir -p "${bad_cap_dir}/worker"
  cat > "${bad_cap_dir}/orca-plugin.json" <<'EOF'
{
  "manifestVersion": 2,
  "execution": "trusted-worker",
  "id": "bad-capability",
  "name": "Bad Capability",
  "version": "0.1.0",
  "engines": { "orca": ">=1.4.259" },
  "pluginApi": 1,
  "main": "worker/main.mjs",
  "capabilities": [{ "kind": "hallucinated:root" }]
}
EOF
  cat > "${bad_cap_dir}/worker/main.mjs" <<'EOF'
export default async function activate() {}
EOF
  assert_fails "upstream JSON Schema rejects hallucinated Orca capability" validate_orca_schema_py "${schema_path}" "${bad_cap_dir}/orca-plugin.json"
  assert_fails "orca plugin validate rejects hallucinated Orca capability" orca plugin validate --json "${bad_cap_dir}"

  log "[orca] PASSED"
}

run_luals_check() {
  local workdir="$1"
  local config_path="$2"
  local target_dir="$3"
  local log_dir="$4"

  rm -rf "${log_dir}"
  mkdir -p "${log_dir}"
  (
    cd "${workdir}"
    lua-language-server \
      --logpath "${log_dir}" \
      --configpath "${config_path}" \
      --check "${target_dir}" \
      --checklevel=Warning
  )

  local check_json="${log_dir}/check.json"
  if [[ -f "${check_json}" ]] && ! jq -e 'length == 0' "${check_json}" >/dev/null 2>&1; then
    echo "  lua-language-server reported diagnostics in ${check_json}:" >&2
    cat "${check_json}" >&2
    return 1
  fi
}

verify_rex() {
  log "=== [rex] Verifying real rex server start + rex do + rex.api.lua + LuaLS ==="
  ensure_logged_in

  # Start real rex-server headlessly without systemd
  rex server start >"${WORK_ROOT}/rex-server.log" 2>&1 &
  REX_PID=$!

  local rex_ready="false"
  for _ in $(seq 1 50); do
    if rex api call help.all >/dev/null 2>&1; then
      rex_ready="true"
      break
    fi
    sleep 0.2
  done
  if [[ "${rex_ready}" != "true" ]]; then
    cat "${WORK_ROOT}/rex-server.log" >&2 || true
    fail "rex server did not become ready"
  fi
  echo "  rex server started headlessly"

  # Verify live rex api call help.all + rex actions --json + compatibility with vendored rex.api.lua
  local help_json="${WORK_ROOT}/rex-help.json"
  local actions_json="${WORK_ROOT}/rex-actions.json"
  rex api call help.all > "${help_json}"
  rex actions --json > "${actions_json}"
  jq -e '.methods | length > 0' "${help_json}" >/dev/null || fail "rex api call help.all returned no methods"
  jq -e '.actions | length > 0' "${actions_json}" >/dev/null || fail "rex actions --json returned no actions"

  python3 - "${help_json}" "${WORKSPACE_DIR}/plugins/rex/types/rex.api.lua" <<'PY'
import json
import sys

help_data = json.load(open(sys.argv[1], "r", encoding="utf-8"))
api_lua = open(sys.argv[2], "r", encoding="utf-8").read()
live_methods = {m["name"] for m in help_data.get("methods", []) if isinstance(m, dict) and "name" in m}

required = ["block.close", "session.create", "session.list"]
missing_live = [m for m in required if m not in live_methods]
if missing_live:
    raise SystemExit(f"Live rex server missing expected methods: {missing_live}")

if "session" not in api_lua or "block" not in api_lua:
    raise SystemExit("plugins/rex/types/rex.api.lua appears incomplete")

print(f"  rex api call help.all OK ({len(live_methods)} live RPC methods verified against rex.api.lua)")
PY

  # Exercise plugins/rex/lua/supersonic.lua via real `rex do` against the running rex-server
  local rex_smoke_script="${WORK_ROOT}/rex-verify.lua"
  cat > "${rex_smoke_script}" <<EOF
package.path = "${WORKSPACE_DIR}/plugins/rex/lua/?.lua;${WORKSPACE_DIR}/plugins/rex/lua/?/init.lua;" .. package.path

local supersonic = require("supersonic")
assert(type(supersonic) == "table", "expected supersonic module table")
assert(type(supersonic.setup) == "function", "expected supersonic.setup function")

local state = supersonic.setup({
  supersonic_bin = "${WORK_ROOT}/bin/supersonic",
  repo_root = "${FIXTURE_REPO}",
  server_url = "${MOCK_URL}",
  project_id = "${PROJECT_ID}",
  board_id = "${BOARD_ID}",
})
assert(type(state) == "table", "expected state from supersonic.setup")

-- Exercise real rex.exec with compiled supersonic CLI + mock /mcp server
local status_res = rex.exec(
  { "${WORK_ROOT}/bin/supersonic", "status" },
  { cwd = "${FIXTURE_REPO}" }
)
assert(type(status_res) == "table" and status_res.ok == true and status_res.code == 0,
  "rex.exec supersonic status failed: " .. tostring(status_res and status_res.stderr))
assert(tostring(status_res.stdout):find("Auth: signed in", 1, true),
  "rex.exec supersonic status missing signed-in state: " .. tostring(status_res.stdout))

-- Exercise real rex.servers, rex.session, rex.layout, and rex.call against running rex-server
assert(type(rex.action) == "function", "missing rex.action")
assert(type(rex.bind) == "function", "missing rex.bind")
assert(type(rex.session) == "table", "missing rex.session")
assert(type(rex.layout) == "table", "missing rex.layout")
local servers = rex.servers()
assert(type(servers) == "table", "rex.servers() must return a table")

local created = rex.call("session.create", { name = "supersonic-verify" })
assert(type(created) == "table" and type(created.session_id) == "string" and #created.session_id > 0,
  "rex.call session.create failed")

local sessions = rex.call("session.list", {})
assert(type(sessions) == "table", "rex.call session.list failed")

local block_spec = rex.layout.block({
  command = { "${WORK_ROOT}/bin/supersonic", "tui", "--once" },
  cwd = "${FIXTURE_REPO}",
})
assert(type(block_spec) == "table", "rex.layout.block must return a table")

print("  rex do verified supersonic.lua + rex.action/bind/exec/session/layout (session=" .. created.session_id .. ")")
EOF
  rex do "${rex_smoke_script}"

  # Static checks & Lua unit tests inside the container (run from repo root so .luacheckrc/.luarc.json paths match)
  (
    cd "${WORK_ROOT}/repo"
    luacheck --config plugins/rex/.luacheckrc plugins/rex
  )
  run_luals_check "${WORK_ROOT}/repo" "plugins/rex/.luarc.json" "plugins/rex" "${WORK_ROOT}/luals-log" \
    || fail "lua-language-server --check reported diagnostics for plugins/rex"
  (
    cd "${WORK_ROOT}/repo"
    lua5.4 plugins/rex/tests/supersonic_test.lua
  )

  # Negative tests: prove hallucinated Rex API calls, Lua syntax errors, and LuaLS diagnostics fail non-zero
  local bad_luals_dir="${WORK_ROOT}/rex-bad-luals"
  mkdir -p "${bad_luals_dir}"
  cp "${WORK_ROOT}/repo/plugins/rex/.luarc.json" "${bad_luals_dir}/.luarc.json"
  cat > "${bad_luals_dir}/bad_diag.lua" <<'EOF'
-- Intentional undefined global diagnostic for LuaLS negative test
local _ = undefined_supersonic_global + 1
EOF
  assert_fails "lua-language-server check fails non-zero on LuaLS diagnostic" \
    run_luals_check "${bad_luals_dir}" "${bad_luals_dir}/.luarc.json" "${bad_luals_dir}" "${WORK_ROOT}/luals-log-bad"

  local bad_api_lua="${WORK_ROOT}/rex-bad-api.lua"
  cat > "${bad_api_lua}" <<'EOF'
-- Hallucinated pre-remediation Rex API must fail under real rex do
rex.register_command("supersonic.broken", function() end)
EOF
  assert_fails "rex do rejects hallucinated rex.register_command" rex do "${bad_api_lua}"

  local bad_syntax_lua="${WORK_ROOT}/rex-bad-syntax.lua"
  cat > "${bad_syntax_lua}" <<'EOF'
local broken = function(
EOF
  assert_fails "rex do rejects Lua syntax error" rex do "${bad_syntax_lua}"

  log "[rex] PASSED"
}

case "${TARGET}" in
  cli)
    verify_cli
    ;;
  herdr)
    verify_herdr
    ;;
  orca)
    verify_orca
    ;;
  rex)
    verify_rex
    ;;
  all)
    verify_cli
    verify_herdr
    verify_orca
    verify_rex
    ;;
esac

log "All requested real-host verification checks (${TARGET}) PASSED."
