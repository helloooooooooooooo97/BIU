#!/bin/sh
set -eu

# ------------------------------------------------------------------------------
# Built-in container healthcheck mode:
#   /usr/local/bin/docker-entrypoint.sh --healthcheck
# ------------------------------------------------------------------------------
if [ "${1:-}" = "--healthcheck" ]; then
  PROFILE="${BIU_PROFILE:-cloud-api}"
  if [ "$PROFILE" = "cloud-worker" ]; then
    METRICS_PORT="${BIU_WORKER_METRICS_PORT:-9464}"
    if [ -n "$METRICS_PORT" ] && [ "$METRICS_PORT" != "0" ]; then
      exec curl -fsS --max-time 3 "http://127.0.0.1:${METRICS_PORT}/healthz" >/dev/null
    fi
    # Fallback process readiness probe when worker metrics HTTP listener is disabled
    for cmdline in /proc/[0-9]*/cmdline; do
      [ -r "$cmdline" ] || continue
      if tr '\0' ' ' <"$cmdline" 2>/dev/null | grep -q "pack-cloud-worker/host/index.mjs"; then
        exit 0
      fi
    done
    exit 1
  fi

  API_PORT="${PORT:-3141}"
  exec curl -fsS --max-time 3 "http://127.0.0.1:${API_PORT}/healthz" >/dev/null
fi

# Allow ad-hoc one-off commands (e.g. `docker run --rm biu node -v` or `sh`)
if [ "$#" -gt 0 ] && [ "${1#-}" = "$1" ]; then
  exec "$@"
fi

# ------------------------------------------------------------------------------
# Runtime environment defaults
# ------------------------------------------------------------------------------
export NODE_ENV="${NODE_ENV:-production}"
export BIU_ONLINE="${BIU_ONLINE:-1}"
export BIU_PROFILE="${BIU_PROFILE:-cloud-api}"
export BIU_HOME="${BIU_HOME:-/data}"
export HTTP_HOST="${HTTP_HOST:-0.0.0.0}"
export PORT="${PORT:-3141}"
export BIU_CONTAINER_SANDBOX="${BIU_CONTAINER_SANDBOX:-1}"

export BIU_PLUGIN_DIR="${BIU_PLUGIN_DIR:-${BIU_HOME}/.plugin}"
export BIU_PLUGIN_DEV_DIR="${BIU_PLUGIN_DEV_DIR:-${BIU_HOME}/.plugin-dev}"
export BIU_PLUGIN_VERSIONS_DIR="${BIU_PLUGIN_VERSIONS_DIR:-${BIU_HOME}/.plugin-versions}"
export CORDIS_WORKSPACE="${CORDIS_WORKSPACE:-${BIU_HOME}/workspace}"

# Ensure persistent directories exist under BIU_HOME (/data)
mkdir -p \
  "$BIU_HOME" \
  "$BIU_PLUGIN_DIR" \
  "$BIU_PLUGIN_DEV_DIR" \
  "$BIU_PLUGIN_VERSIONS_DIR" \
  "$CORDIS_WORKSPACE"

# Seed built-in .plugin-dev manifests/sources into persistent volume if missing
if [ -d /app/.plugin-dev ]; then
  for src_plugin in /app/.plugin-dev/*; do
    [ -d "$src_plugin" ] || continue
    plugin_name="$(basename "$src_plugin")"
    if [ ! -e "${BIU_PLUGIN_DEV_DIR}/${plugin_name}" ]; then
      cp -R "$src_plugin" "${BIU_PLUGIN_DEV_DIR}/${plugin_name}"
    fi
  done
fi

# Auto-generate and persist BIU_ASSET_SIGN_SECRET for zero-config single-container `docker run`
# (Multi-node Compose deployments should pass a shared BIU_ASSET_SIGN_SECRET explicitly.)
if [ -z "${BIU_ASSET_SIGN_SECRET:-}" ]; then
  SECRET_FILE="${BIU_HOME}/.asset-sign-secret"
  if [ -s "$SECRET_FILE" ]; then
    BIU_ASSET_SIGN_SECRET="$(tr -d '\r\n ' <"$SECRET_FILE")"
  else
    BIU_ASSET_SIGN_SECRET="$(node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))")"
    umask_prev="$(umask)"
    umask 077
    printf '%s\n' "$BIU_ASSET_SIGN_SECRET" >"$SECRET_FILE"
    umask "$umask_prev"
  fi
  export BIU_ASSET_SIGN_SECRET
fi

# Select target bundle by BIU_PROFILE
case "$BIU_PROFILE" in
  cloud-worker)
    export BIU_WORKER_METRICS_PORT="${BIU_WORKER_METRICS_PORT:-9464}"
    APP_WORKDIR="/app/pack-cloud-worker"
    APP_ENTRY="/app/pack-cloud-worker/host/index.mjs"
    ;;
  cloud-api|all)
    export BIU_PUBLIC_DIR="${BIU_PUBLIC_DIR:-/app/pack-cloud-api/dist}"
    APP_WORKDIR="/app/pack-cloud-api"
    APP_ENTRY="/app/pack-cloud-api/host/index.mjs"
    ;;
  *)
    echo "[docker-entrypoint] Unsupported BIU_PROFILE='${BIU_PROFILE}' (expected cloud-api, cloud-worker, or all)" >&2
    exit 1
    ;;
esac

# Fix volume ownership and drop root privileges to `node` (UID 1000) unless BIU_RUN_AS_ROOT=1
if [ "$(id -u)" = "0" ] && [ "${BIU_RUN_AS_ROOT:-0}" != "1" ]; then
  chown -R node:node "$BIU_HOME" 2>/dev/null || true
  cd "$APP_WORKDIR"
  exec gosu node node "$APP_ENTRY" "$@"
fi

cd "$APP_WORKDIR"
exec node "$APP_ENTRY" "$@"
