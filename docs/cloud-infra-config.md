# BIU Cloud Infrastructure Configuration Guide

BIU runs **zero-config single-node by default** (SQLite + in-memory realtime bus + local filesystem blob store + in-process agent dispatch). As your deployment grows, you can progressively enable Redis, S3/OSS object storage, PostgreSQL, and split `cloud-api` + `cloud-worker` topologies purely via environment variables—no code changes or `cordis.plugins.json` edits required.

The PostgreSQL 16 cloud SQL driver lives in `@biu/host-drivers-cloud/postgres` (backed by `pg`), while the Redis and S3 cloud drivers (`@biu/host-drivers-cloud/redis`, `@biu/host-drivers-cloud/agent-dispatch`, `@biu/host-drivers-cloud/s3`) have **zero external npm dependencies** (pure Node.js `node:net`, `node:tls`, `node:crypto`, and native `fetch`).

---

## 1. Progressive Architecture Matrix

| Deployment Tier | Database | Realtime / Rate-Limit / Locks | Blob / CAS Assets | Agent Execution | Required Env Vars |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Tier 0: Single-Node (Default)** | Local SQLite (`@biu/host-drivers-local/sqlite`) | `@biu/host-drivers-local/realtime` (In-memory) | `@biu/host-drivers-local/blob` (Local FS) | `@biu/host-drivers-local/agent-dispatch` (In-process) | None |
| **Tier 1: Single-Node + Object Storage** | Local SQLite (`@biu/host-drivers-local/sqlite`) | In-memory | `@biu/host-drivers-cloud/s3` (S3/OSS/R2/MinIO) | In-process | `BIU_S3_BUCKET` + credentials |
| **Tier 2: Multi-Node Shared Bus** | PostgreSQL 16 (`@biu/host-drivers-cloud/postgres`, `BIU_DATABASE_URL`) | `@biu/host-drivers-cloud/redis` (Redis Pub/Sub + Lua) | `@biu/host-drivers-cloud/s3` | Local fallback or Worker | `BIU_REDIS_URL`, `BIU_S3_BUCKET`, `BIU_DATABASE_URL` |
| **Tier 3: Split `cloud-api` + `cloud-worker`** | PostgreSQL 16 (`@biu/host-drivers-cloud/postgres`, `BIU_DATABASE_URL`) | `@biu/host-drivers-cloud/redis` | `@biu/host-drivers-cloud/s3` | `@biu/host-drivers-cloud/agent-dispatch` (`cloud-api` → Redis queue → `cloud-worker`) | Same + `BIU_PROFILE=cloud-api` / `cloud-worker` |

### Automatic Env-Driven Driver Switching

At host startup, `resolveConfiguredHostEntries` in `host/boot-plugins.ts` inspects `process.env` before importing driver modules:

- **Cloud mode (`BIU_ONLINE=1` / `cloud-api` / `cloud-worker`) or `BIU_DATABASE_URL=postgres://...`** → swaps:
  - `driver-sql` → `@biu/host-drivers-cloud/postgres`
- **`BIU_REDIS_URL` set** → transparently swaps:
  - `driver-realtime` → `@biu/host-drivers-cloud/redis`
  - `driver-agent-dispatch` → `@biu/host-drivers-cloud/agent-dispatch`
- **`BIU_S3_BUCKET` set** → transparently swaps:
  - `driver-blob` → `@biu/host-drivers-cloud/s3`
- **Desktop / local mode with none set** → keeps `@biu/host-drivers-local/*` untouched.

---

## 2. Redis Realtime & Distributed Agent Dispatch

Setting `BIU_REDIS_URL` activates both `RedisRealtimeDriver` and `RedisAgentDispatchDriver` over native TCP/TLS (`redis://` and `rediss://`).

| Variable | Default | Description |
| :--- | :--- | :--- |
| `BIU_REDIS_URL` | *(unset)* | Redis connection URL, e.g. `redis://:pass@127.0.0.1:6379/0` or `rediss://user:pass@redis.internal:6379/0`. |
| `BIU_REDIS_PREFIX` | `biu:` | Key & Pub/Sub channel namespace prefix. |
| `BIU_WORKER_CONCURRENCY` | `8` | Max concurrent agent turns executed per `cloud-worker` process. |
| `BIU_AGENT_WORKER` | `0` | Force-enable the worker consumer loop outside `BIU_PROFILE=cloud-worker` (set `1` for combined single-node Redis setups). |
| `BIU_DISPATCH_TIMEOUT_MS` | `600000` | Maximum time (ms) `cloud-api` waits for a dispatched turn reply (default 10 minutes). |
| `BIU_AGENT_LOCAL_FALLBACK` | `0` | When `1` and worker mode is disabled, fall back to local in-process `agents` execution if available. |

### Capabilities Provided by Redis Drivers
- **Cross-node WebSocket fan-out** (`PUBLISH` / `SUBSCRIBE`) with origin `nodeId` echo suppression and automatic reconnect + channel re-subscription.
- **Single-use WebSocket tickets** (`SET PX` + atomic `GETDEL`, with automatic Lua fallback for Redis < 6.2).
- **Cluster-wide sliding-window rate limiting** via an atomic Lua sorted-set script (`ZREMRANGEBYSCORE` + `ZCARD` + `ZADD` + `PEXPIRE`).
- **Ephemeral KV & distributed locks** (`SET NX PX` + owner-checked Lua `DEL`).
- **Distributed agent turns & cancellation**: `cloud-api` enqueues jobs (`LPUSH`) and awaits replies on `biu:dispatch:reply:<jobId>`; `cloud-worker` consumes jobs (`BRPOP`) with a per-session distributed lock and listens to `biu:dispatch:cancel` to abort running turns on whichever worker owns the session.

---

## 3. S3-Compatible Object Storage (AWS S3 / MinIO / Aliyun OSS / Tencent COS / Cloudflare R2)

Setting `BIU_S3_BUCKET` activates `S3BlobDriver`, which signs every request with native `node:crypto` AWS Signature V4 (`AWS4-HMAC-SHA256`), performs SHA-256 CAS deduplication via `HEAD` before `PUT`, paginates `ListObjectsV2`, and retries transient `429`/`5xx` responses with jittered backoff.

| Variable | Default | Description |
| :--- | :--- | :--- |
| `BIU_S3_BUCKET` | *(unset)* | Target bucket name. Setting this enables `S3BlobDriver`. |
| `BIU_S3_ENDPOINT` | *(AWS S3 default)* | Custom S3-compatible endpoint URL (e.g. `http://127.0.0.1:9000`, `https://oss-cn-hangzhou.aliyuncs.com`, `https://<acct>.r2.cloudflarestorage.com`). |
| `BIU_S3_REGION` | `us-east-1` | Region for SigV4 credential scope (for R2 use `auto`; for OSS use e.g. `oss-cn-hangzhou`). |
| `BIU_S3_ACCESS_KEY_ID` | *(required)* | Access key ID. |
| `BIU_S3_SECRET_ACCESS_KEY` | *(required)* | Secret access key. |
| `BIU_S3_PREFIX` | `biu/` | Key prefix inside the bucket. |
| `BIU_S3_FORCE_PATH_STYLE` | `true` if custom endpoint, else `false` | Use `/<bucket>/<key>` path-style URLs (recommended for MinIO and local mocks; set `false` for virtual-hosted OSS/COS/S3). |
| `BIU_S3_PRESIGN_REDIRECT` | `0` | When `1`, `resolveDownloadUrl` returns a SigV4 presigned `GET` URL instead of `/api/db/file/...`. |
| `BIU_S3_PRESIGN_TTL_SEC` | `300` | Presigned URL validity in seconds (1–604800). |
| `BIU_S3_PUBLIC_URL` | *(unset)* | Optional CDN or public custom domain base URL (used when `BIU_S3_PRESIGN_REDIRECT=0`). |
| `BIU_ASSET_SIGN_SECRET` | *(ephemeral random)* | **Important in multi-node deployments**: set a shared 32+ char secret across all API nodes so `/api/db/file/...` signed tickets verify on any replica. |

### Provider Quick Examples

**MinIO (local / self-hosted):**
```bash
BIU_S3_BUCKET=biu-assets
BIU_S3_ENDPOINT=http://minio.internal:9000
BIU_S3_REGION=us-east-1
BIU_S3_ACCESS_KEY_ID=minioadmin
BIU_S3_SECRET_ACCESS_KEY=minioadmin
BIU_S3_FORCE_PATH_STYLE=true
```

**Aliyun OSS / Tencent COS (virtual-hosted style):**
```bash
BIU_S3_BUCKET=my-biu-bucket
BIU_S3_ENDPOINT=https://oss-cn-hangzhou.aliyuncs.com
BIU_S3_REGION=oss-cn-hangzhou
BIU_S3_ACCESS_KEY_ID=<ak>
BIU_S3_SECRET_ACCESS_KEY=<sk>
BIU_S3_FORCE_PATH_STYLE=false
```

**Cloudflare R2:**
```bash
BIU_S3_BUCKET=biu-assets
BIU_S3_ENDPOINT=https://<account_id>.r2.cloudflarestorage.com
BIU_S3_REGION=auto
BIU_S3_ACCESS_KEY_ID=<r2_access_key>
BIU_S3_SECRET_ACCESS_KEY=<r2_secret_key>
BIU_S3_FORCE_PATH_STYLE=true
BIU_S3_PRESIGN_REDIRECT=1
```

---

## 4. PostgreSQL, Plugin Isolation, Sandbox Quotas & Observability

| Category | Variable | Default | Description |
| :--- | :--- | :--- | :--- |
| **PostgreSQL** | `BIU_DATABASE_URL` | *(unset → desktop SQLite)* | Shared PostgreSQL 16 connection URI (`@biu/host-drivers-cloud/postgres`). Required in cloud deployments. |
| **PostgreSQL** | `BIU_PG_POOL_MAX` | `20` | Max PostgreSQL connection pool size per node (`cloud-worker` Compose replicas override to `10` as a per-worker sizing example). |
| **Plugin Isolation** | `BIU_PLUGIN_ISOLATION` | `off` | Third-party plugin isolation mode (`off` / `worker`). |
| **Plugin Isolation** | `BIU_PLUGIN_WORKER_MAX_HEAP_MB` | `256` | V8 old-generation heap cap (MB) per isolated plugin worker. |
| **Sandbox Quotas** | `BIU_SANDBOX_MAX_MEM_MB` | `1024` | Memory limit (MB) enforced on sandboxed command executions. |
| **Sandbox Quotas** | `BIU_SANDBOX_MAX_PROCS` | `64` | Maximum concurrent processes/threads per sandbox execution. |
| **Observability** | `BIU_METRICS_TOKEN` | *(unset)* | Bearer token protecting Prometheus `/metrics` scraping endpoint. |
| **Observability** | `BIU_WORKER_METRICS_PORT` | *(unset)* | Optional dedicated HTTP port (e.g. `9102`) for `cloud-worker` replicas (where the main HTTP server is unmounted) to expose `/metrics` and `/healthz`. |
| **Observability** | `BIU_WORKER_METRICS_HOST` | `127.0.0.1` | Bind host for the standalone `cloud-worker` metrics listener (`0.0.0.0` inside Kubernetes pods when protected by `BIU_METRICS_TOKEN`). |
| **Observability** | `BIU_LOG_FORMAT` | `text` | Structured log output format (`text` for dev, `json` for log aggregators). |

---

## 5. Multi-Node `cloud-api` + `cloud-worker` Deployment

In production cloud clusters, run stateless HTTP/WebSocket API replicas (`BIU_PROFILE=cloud-api`) behind a load balancer and scale agent execution workers (`BIU_PROFILE=cloud-worker`) independently:

```text
                ┌──────────────────────────┐
                │   Load Balancer / CDN    │
                └──────────┬───────────────┘
             ┌─────────────┴─────────────┐
             ▼                           ▼
   ┌──────────────────┐        ┌──────────────────┐
   │  cloud-api #1    │        │  cloud-api #2    │
   │  (HTTP + WS)     │        │  (HTTP + WS)     │
   └────────┬─────────┘        └─────────┬────────┘
            │    Redis Pub/Sub + Queue   │
            └─────────────┬──────────────┘
                          ▼
              ┌───────────────────────┐
              │    Redis + S3 + PG    │
              └───────────┬───────────┘
             ┌────────────┴────────────┐
             ▼                         ▼
   ┌──────────────────┐      ┌──────────────────┐
   │ cloud-worker #1  │      │ cloud-worker #2  │
   │ (Agent + Tools)  │      │ (Agent + Tools)  │
   └──────────────────┘      └──────────────────┘
```

### API Replica (`npm run start:cloud-api`)
```bash
BIU_ONLINE=1
BIU_PROFILE=cloud-api
PORT=3141
HTTP_HOST=0.0.0.0
BIU_REDIS_URL=rediss://:secret@redis.internal:6379/0
BIU_S3_BUCKET=biu-prod-assets
BIU_S3_REGION=us-east-1
BIU_S3_ACCESS_KEY_ID=<ak>
BIU_S3_SECRET_ACCESS_KEY=<sk>
BIU_ASSET_SIGN_SECRET=<shared-32-byte-secret>
BIU_DATABASE_URL=postgres://biu:pass@pg.internal:5432/biu
BIU_METRICS_TOKEN=<prometheus-scrape-token>
BIU_LOG_FORMAT=json
```

### Worker Replica (`npm run start:cloud-worker`)
```bash
BIU_ONLINE=1
BIU_PROFILE=cloud-worker
BIU_REDIS_URL=rediss://:secret@redis.internal:6379/0
BIU_WORKER_CONCURRENCY=8
BIU_S3_BUCKET=biu-prod-assets
BIU_S3_REGION=us-east-1
BIU_S3_ACCESS_KEY_ID=<ak>
BIU_S3_SECRET_ACCESS_KEY=<sk>
BIU_DATABASE_URL=postgres://biu:pass@pg.internal:5432/biu
BIU_SANDBOX_MAX_MEM_MB=1024
BIU_SANDBOX_MAX_PROCS=64
BIU_WORKER_METRICS_PORT=9102
BIU_METRICS_TOKEN=<prometheus-scrape-token>
BIU_LOG_FORMAT=json
```

Both profiles honor `SIGTERM`/`SIGINT` graceful shutdown (`BIU_SHUTDOWN_TIMEOUT_MS`, default 10s), draining HTTP/WS connections and closing Redis sockets cleanly before exit.
