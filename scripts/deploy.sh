#!/usr/bin/env bash
set -euo pipefail

# Ensure standard Docker binary locations (e.g. OrbStack / Docker Desktop / Linux) are on PATH
export PATH="${PATH}:/usr/local/bin"

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if ! command -v docker >/dev/null 2>&1; then
  echo "[biu-deploy] Error: 'docker' command not found in PATH." >&2
  exit 1
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "[biu-deploy] Error: 'docker compose' plugin is required (Docker Compose v2+)." >&2
  exit 1
fi

HOST_PORT="${BIU_HOST_PORT:-${PORT:-3141}}"

print_usage() {
  cat <<'EOF'
BIU One-Click Docker & Multi-Mode Deployment CLI

Usage:
  ./scripts/deploy.sh <command> [options]

Commands:
  up [--no-build]          Start default Cloud Stack (PostgreSQL 16 + Redis + biu-api + biu-worker)
  s3 [--no-build]          Start full S3 Cloud Stack (PostgreSQL 16 + Redis + S3 Storage + biu-api + biu-worker)
  standalone [--no-build]  Start single-container Standalone Mode (Embedded SQLite + Local Disk CAS)
  monolith [--no-build]    Start Cloud Monolith Mode (PostgreSQL 16 + Redis + single biu-api, 0 separate workers)
  scale <n>                Horizontally scale biu-worker replicas to <n>
  down [-v|--volumes]      Stop and remove running BIU containers (pass -v to also remove data volumes)
  logs [service...]        Tail container logs (auto-detects cloud or standalone stack)
  status                   Show container status and probe /healthz endpoint
  build                    Build production BIU Docker image
  help                     Show this help message

Examples:
  ./scripts/deploy.sh up
  ./scripts/deploy.sh scale 4
  ./scripts/deploy.sh s3
  ./scripts/deploy.sh standalone
  ./scripts/deploy.sh status
  ./scripts/deploy.sh down
EOF
}

is_standalone_running() {
  local ids
  ids="$(docker compose -f docker-compose.standalone.yml ps -q 2>/dev/null || true)"
  [ -n "$ids" ]
}

is_cloud_running() {
  local ids
  ids="$(docker compose --profile s3 ps -q 2>/dev/null || true)"
  [ -n "$ids" ]
}

wait_for_health() {
  local port="$1"
  local max_wait="${2:-60}"
  local elapsed=0
  printf "[biu-deploy] Waiting for BIU API on http://127.0.0.1:%s/healthz " "$port"
  while [ "$elapsed" -lt "$max_wait" ]; do
    if curl -fsS --max-time 2 "http://127.0.0.1:${port}/healthz" >/dev/null 2>&1; then
      printf " ready!\n"
      curl -fsS --max-time 3 "http://127.0.0.1:${port}/healthz" || true
      printf "\n"
      return 0
    fi
    printf "."
    sleep 2
    elapsed=$((elapsed + 2))
  done
  printf "\n[biu-deploy] Warning: /healthz did not respond within %ss. Check './scripts/deploy.sh logs'.\n" "$max_wait" >&2
  return 0
}

resolve_build_flag() {
  if [ "${1:-}" = "--no-build" ] || [ "${BIU_NO_BUILD:-0}" = "1" ]; then
    echo ""
  else
    echo "--build"
  fi
}

CMD="${1:-up}"
shift || true

case "$CMD" in
  up)
    BUILD_FLAG="$(resolve_build_flag "${1:-}")"
    echo "[biu-deploy] Starting Cloud Stack (PostgreSQL 16 + Redis + biu-api + biu-worker)..."
    # shellcheck disable=SC2086
    docker compose up -d $BUILD_FLAG postgres redis biu-api biu-worker
    wait_for_health "$HOST_PORT"
    ;;

  s3)
    BUILD_FLAG="$(resolve_build_flag "${1:-}")"
    export BIU_S3_BUCKET="${BIU_S3_BUCKET:-biu-assets}"
    echo "[biu-deploy] Starting Full S3 Cloud Stack (bucket=${BIU_S3_BUCKET})..."
    # shellcheck disable=SC2086
    docker compose --profile s3 up -d $BUILD_FLAG
    wait_for_health "$HOST_PORT"
    echo "[biu-deploy] S3 API: http://127.0.0.1:${S3_API_PORT:-9000} | S3 Console: http://127.0.0.1:${S3_CONSOLE_PORT:-9001}"
    ;;

  standalone)
    BUILD_FLAG="$(resolve_build_flag "${1:-}")"
    echo "[biu-deploy] Starting Single-Container Standalone Mode (SQLite + Local Disk)..."
    # shellcheck disable=SC2086
    docker compose -f docker-compose.standalone.yml up -d $BUILD_FLAG
    wait_for_health "$HOST_PORT"
    ;;

  monolith)
    BUILD_FLAG="$(resolve_build_flag "${1:-}")"
    export BIU_DEPLOYMENT_MODE="${BIU_DEPLOYMENT_MODE:-cloud-monolith}"
    export BIU_AGENT_WORKER="${BIU_AGENT_WORKER:-1}"
    export BIU_AGENT_LOCAL_FALLBACK="${BIU_AGENT_LOCAL_FALLBACK:-1}"
    echo "[biu-deploy] Starting Cloud Monolith Mode (PostgreSQL 16 + Redis + single biu-api, 0 workers)..."
    # shellcheck disable=SC2086
    docker compose up -d $BUILD_FLAG --scale biu-worker=0 postgres redis biu-api
    wait_for_health "$HOST_PORT"
    ;;

  scale)
    COUNT="${1:-}"
    if ! [[ "$COUNT" =~ ^[0-9]+$ ]]; then
      echo "[biu-deploy] Error: usage: ./scripts/deploy.sh scale <non-negative-integer>" >&2
      exit 1
    fi
    echo "[biu-deploy] Scaling biu-worker replicas to ${COUNT}..."
    docker compose up -d --no-recreate --scale "biu-worker=${COUNT}" biu-worker
    docker compose ps
    ;;

  down)
    echo "[biu-deploy] Stopping BIU deployment stacks..."
    if is_cloud_running; then
      docker compose --profile s3 down --remove-orphans "$@"
    fi
    if is_standalone_running; then
      docker compose -f docker-compose.standalone.yml down --remove-orphans "$@"
    fi
    # Ensure clean teardown even when containers are in exited state
    docker compose --profile s3 down --remove-orphans "$@" >/dev/null 2>&1 || true
    docker compose -f docker-compose.standalone.yml down --remove-orphans "$@" >/dev/null 2>&1 || true
    echo "[biu-deploy] All stacks stopped."
    ;;

  logs)
    if is_standalone_running && ! is_cloud_running; then
      exec docker compose -f docker-compose.standalone.yml logs -f "$@"
    else
      exec docker compose --profile s3 logs -f "$@"
    fi
    ;;

  status)
    echo "=== Cloud Stack (docker-compose.yml) ==="
    docker compose --profile s3 ps
    if is_standalone_running; then
      echo ""
      echo "=== Standalone Stack (docker-compose.standalone.yml) ==="
      docker compose -f docker-compose.standalone.yml ps
    fi
    echo ""
    echo "=== Live Health Probe (http://127.0.0.1:${HOST_PORT}/healthz) ==="
    if curl -fsS --max-time 3 "http://127.0.0.1:${HOST_PORT}/healthz"; then
      printf "\n"
    else
      echo "(not reachable on port ${HOST_PORT})"
    fi
    ;;

  build)
    echo "[biu-deploy] Building production Docker image (${BIU_IMAGE:-biu:latest})..."
    docker compose build "$@"
    ;;

  help|--help|-h)
    print_usage
    ;;

  *)
    echo "[biu-deploy] Unknown command: ${CMD}" >&2
    print_usage >&2
    exit 1
    ;;
esac
