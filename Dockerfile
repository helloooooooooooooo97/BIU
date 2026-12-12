# ==============================================================================
# Stage 1: Builder — install dependencies, build Web SPA, and pack cloud bundles
# ==============================================================================
FROM node:22-bookworm-slim AS builder

WORKDIR /build

ENV CI=true \
    ELECTRON_SKIP_BINARY_DOWNLOAD=1

# Install workspace dependencies first for optimal layer caching
COPY package.json package-lock.json cordis.plugins.json ./
COPY electron/host-runtime/package.json ./electron/host-runtime/package.json
COPY scripts/link-cordis-plugins.mjs ./scripts/link-cordis-plugins.mjs
COPY packages ./packages

RUN npm ci --no-audit --no-fund

# Copy remaining application source (web/, host/, public/, .plugin-dev/, etc.)
COPY . .

# Build Vite frontend dist/ and esbuild cloud bundles (cloud-api + cloud-worker)
RUN npm run build \
  && node scripts/cloud-pack.mjs --profile=cloud-api \
  && node scripts/cloud-pack.mjs --profile=cloud-worker \
  && node -e ' \
       const { readFileSync, writeFileSync } = require("node:fs"); \
       const banner = "import { createRequire as __biuCreateRequire } from \"node:module\"; const require = __biuCreateRequire(import.meta.url);\n"; \
       for (const f of ["pack-cloud-api/host/index.mjs", "pack-cloud-worker/host/index.mjs"]) { \
         const src = readFileSync(f, "utf8"); \
         if (!src.startsWith("import { createRequire as __biuCreateRequire }")) writeFileSync(f, banner + src); \
       } \
     ' \
  && for f in packages/host-storage/src/host/*.mjs; do \
       [ -f "$f" ] || continue; \
       base="$(basename "$f")"; \
       [ -f "pack-cloud-api/host/$base" ] || cp "$f" "pack-cloud-api/host/$base"; \
       [ -f "pack-cloud-worker/host/$base" ] || cp "$f" "pack-cloud-worker/host/$base"; \
     done

# Stage minimal production runtime node_modules (host-runtime externals + cloud drivers)
RUN node -e ' \
  const { execFileSync } = require("node:child_process"); \
  const { cpSync, existsSync, mkdirSync, readFileSync, rmSync } = require("node:fs"); \
  const { join, relative } = require("node:path"); \
  const runtimeDeps = Object.keys(JSON.parse(readFileSync("electron/host-runtime/package.json", "utf8")).dependencies || {}); \
  const extraDeps = ["pg", "piscina", "ioredis", "@aws-sdk/client-s3", "aws4"]; \
  const roots = [...new Set([...runtimeDeps, ...extraDeps])]; \
  const ids = roots.map((n) => `#${n}`).join(","); \
  const selector = `:is(${ids}), :is(${ids}) *`; \
  const nodes = JSON.parse(execFileSync("npm", ["query", selector, "--json"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })); \
  const locations = [...new Set(nodes.map((n) => n.location))] \
    .filter((loc) => loc && loc.startsWith("node_modules/")) \
    .sort((a, b) => a.length - b.length); \
  mkdirSync("/runtime/node_modules", { recursive: true }); \
  const copied = []; \
  for (const loc of locations) { \
    if (copied.some((p) => loc.startsWith(p + "/"))) continue; \
    cpSync(loc, join("/runtime", loc), { recursive: true }); \
    copied.push(loc); \
  } \
  if (existsSync(".plugin-dev")) { \
    cpSync(".plugin-dev", "/runtime/.plugin-dev", { \
      recursive: true, \
      filter: (src) => !relative(".plugin-dev", src).split(/[\\/]/).includes("node_modules"), \
    }); \
  } else { \
    mkdirSync("/runtime/.plugin-dev", { recursive: true }); \
  } \
  if (existsSync("plugins-registry.json")) { \
    cpSync("plugins-registry.json", "/runtime/plugins-registry.json"); \
  } \
  console.log("[docker-stage] staged", copied.length, "runtime packages into /runtime/node_modules"); \
'

# ==============================================================================
# Stage 2: Production Runtime — lean Node 22 + bubblewrap + tini + curl + gosu
# ==============================================================================
FROM node:22-bookworm-slim AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
       bubblewrap \
       ca-certificates \
       curl \
       gosu \
       tini \
       util-linux \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy packed cloud-api & cloud-worker artifacts and minimal runtime node_modules
COPY --from=builder --chown=node:node /runtime/node_modules /app/node_modules
COPY --from=builder --chown=node:node /runtime/.plugin-dev /app/.plugin-dev
COPY --from=builder --chown=node:node /build/plugins-registry.json /app/plugins-registry.json
COPY --from=builder --chown=node:node /build/pack-cloud-api /app/pack-cloud-api
COPY --from=builder --chown=node:node /build/pack-cloud-worker /app/pack-cloud-worker

COPY scripts/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh \
  && mkdir -p /data \
  && chown -R node:node /data /app

ENV NODE_ENV=production \
    BIU_ONLINE=1 \
    BIU_PROFILE=cloud-api \
    BIU_HOME=/data \
    BIU_CONTAINER_SANDBOX=1 \
    HTTP_HOST=0.0.0.0 \
    PORT=3141

VOLUME ["/data"]

EXPOSE 3141

HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=5 \
  CMD ["/usr/local/bin/docker-entrypoint.sh", "--healthcheck"]

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
