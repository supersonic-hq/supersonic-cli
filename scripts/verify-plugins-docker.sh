#!/usr/bin/env bash
set -euo pipefail

# Host entrypoint for Dockerized real-host verification of Supersonic CLI and
# Herdr, Orca, and Rex plugins.
#
# Usage:
#   ./scripts/verify-plugins-docker.sh [all|herdr|orca|rex|cli] [options]
#
# Options:
#   --platform <linux/amd64|linux/arm64>  Target container platform (defaults to native)
#   --rebuild                             Force rebuild of the verification image (--no-cache)
#   --skip-build                          Skip docker build and use the existing tagged image
#   --allow-pending-migration             Allow legacy unmigrated manifests (used in CI staging)
#   -h, --help                            Show usage

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

TARGET="all"
PLATFORM="${DOCKER_PLATFORM:-}"
REBUILD="false"
SKIP_BUILD="false"
ALLOW_PENDING_MIGRATION="false"
IMAGE_TAG="${SUPERSONIC_VERIFY_IMAGE:-supersonic-plugins-verify:local}"
DOCKER_BIN="${DOCKER_BIN:-docker}"
BUN_CACHE_VOLUME="${SUPERSONIC_VERIFY_BUN_CACHE_VOLUME:-supersonic-plugins-verify-bun-cache}"

usage() {
  cat <<'EOF'
Usage: ./scripts/verify-plugins-docker.sh [all|herdr|orca|rex|cli] [options]

Targets:
  all    Run CLI, Herdr, Orca, and Rex real-host verification (default)
  cli    Build Linux supersonic binary and exercise login/status/tui/mcp/runner against mock /mcp
  herdr  Run real hc daemon + xvfb/Mesa herdr-app check on plugins/herdr/mods/*
  orca   Run upstream JSON Schema + real orca plugin validate/check/inspect + worker smoke test
  rex    Run real rex server start + rex do + rex.api.lua compatibility + LuaLS/luacheck/unit tests

Options:
  --platform <platform>       Container platform (e.g. linux/amd64, linux/arm64)
  --rebuild                   Rebuild the verification image with --no-cache
  --skip-build                Reuse existing image without invoking docker build
  --allow-pending-migration   Allow legacy unmigrated plugin manifests (default: strict)
  -h, --help                  Show this help message
EOF
}

if [[ $# -gt 0 ]]; then
  case "$1" in
    all|herdr|orca|rex|cli)
      TARGET="$1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
  esac
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --platform)
      [[ $# -ge 2 ]] || { echo "ERROR: --platform requires a value" >&2; exit 2; }
      PLATFORM="$2"
      shift 2
      ;;
    --platform=*)
      PLATFORM="${1#*=}"
      shift
      ;;
    --rebuild|--no-cache)
      REBUILD="true"
      shift
      ;;
    --skip-build)
      SKIP_BUILD="true"
      shift
      ;;
    --allow-pending-migration)
      ALLOW_PENDING_MIGRATION="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

DOCKER_ARGS=()
if [[ -n "${DOCKER_CONTEXT:-}" ]]; then
  DOCKER_ARGS+=(--context "${DOCKER_CONTEXT}")
fi

if ! command -v "${DOCKER_BIN}" >/dev/null 2>&1; then
  echo "ERROR: '${DOCKER_BIN}' not found on PATH. Install Docker to run real-host verification." >&2
  exit 1
fi

if ! "${DOCKER_BIN}" ${DOCKER_ARGS[@]+"${DOCKER_ARGS[@]}"} info >/dev/null 2>&1; then
  echo "ERROR: Docker daemon is not reachable (check Docker Desktop / Colima or set DOCKER_CONTEXT / DOCKER_HOST)." >&2
  exit 1
fi

if [[ "${SKIP_BUILD}" != "true" ]]; then
  BUILD_ARGS=(
    build
    -f "${REPO_ROOT}/docker/plugins-verify.Dockerfile"
    -t "${IMAGE_TAG}"
  )
  if [[ -n "${PLATFORM}" ]]; then
    BUILD_ARGS+=(--platform "${PLATFORM}")
  fi
  if [[ "${REBUILD}" == "true" ]]; then
    BUILD_ARGS+=(--no-cache)
  fi
  BUILD_ARGS+=("${REPO_ROOT}/docker")

  echo "[verify-plugins-docker] Ensuring real-host image '${IMAGE_TAG}'..."
  "${DOCKER_BIN}" ${DOCKER_ARGS[@]+"${DOCKER_ARGS[@]}"} "${BUILD_ARGS[@]}"
fi

RAND_SUFFIX="$(od -An -tx1 -N4 /dev/urandom | tr -d ' \n')"
CONTAINER_NAME="supersonic-plugins-verify-${TARGET}-$$-${RAND_SUFFIX}"

RUN_ARGS=(
  run
  --rm
  --init
  --name "${CONTAINER_NAME}"
  -v "${REPO_ROOT}:/workspace:ro"
  -v "${BUN_CACHE_VOLUME}:/cache/bun"
)
if [[ -n "${PLATFORM}" ]]; then
  RUN_ARGS+=(--platform "${PLATFORM}")
fi

CONTAINER_CMD=(bash /workspace/docker/verify-in-container.sh "${TARGET}")
if [[ "${ALLOW_PENDING_MIGRATION}" == "true" ]]; then
  CONTAINER_CMD+=(--allow-pending-migration)
fi

echo "[verify-plugins-docker] Running target '${TARGET}' in container '${CONTAINER_NAME}'..."
"${DOCKER_BIN}" ${DOCKER_ARGS[@]+"${DOCKER_ARGS[@]}"} "${RUN_ARGS[@]}" "${IMAGE_TAG}" "${CONTAINER_CMD[@]}"
