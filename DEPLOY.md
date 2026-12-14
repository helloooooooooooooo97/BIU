# BIU 部署指南（Docker 一键部署与多架构模式）

BIU 采用清晰的存储边界架构：**云端部署强制使用 PostgreSQL 16（驱动位于 `@biu/host-drivers-cloud/postgres`，支持按工作区 Schema 隔离与高并发多副本）**，**本地桌面端（Electron）独占嵌入式 SQLite（`@biu/host-drivers-local/sqlite`）**。

云端可从 **双容器轻量云端版（Lite: BIU + PostgreSQL 16，无需 Redis/S3）** 无缝平滑演进到 **PostgreSQL 16 + Redis + S3 + 水平扩展 Worker 集群**，全程仅通过环境变量驱动，无需修改任何业务代码或 `cordis.plugins.json`。

---

## 目录

1. [架构模式总览与一键命令速查](#1-架构模式总览与一键命令速查)
2. [模式一：Docker Compose 云端标准版（PG + Redis + API + Worker）](#2-模式一docker-compose-云端标准版pg--redis--api--worker)
3. [模式二：Docker 双容器轻量云端版（Lite: BIU + PostgreSQL 16）](#3-模式二docker-双容器轻量云端版lite-biu--postgresql-16)
4. [模式三：Docker 云端完整对象存储版（PG + Redis + S3）](#4-模式三docker-云端完整对象存储版pg--redis--s3)
5. [模式四：连接外部托管云服务（RDS / ElastiCache / AWS S3 / R2 / OSS）](#5-模式四连接外部托管云服务rds--elasticache--aws-s3--r2--oss)
6. [模式五：宿主机裸机 / PM2 / Systemd 部署](#6-模式五宿主机裸机--pm2--systemd-部署)
7. [生产环境安全清单、健康检查与运维指南](#7-生产环境安全清单健康检查与运维指南)

---

## 1. 架构模式总览与一键命令速查

| 部署模式 | 数据库 | 实时总线 / 队列 | 文件与附件 (CAS) | Agent 执行方式 | 一键启动命令 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. 云端标准版（默认推荐）** | PostgreSQL 16 | Redis | 共享卷 `biu_blobs` | 独立 `biu-worker`（可水平扩容） | `./scripts/deploy.sh up` 或 `docker compose up -d` |
| **2. 轻量云端版 (Lite)** | PostgreSQL 16 | 进程内内存总线 | 本地卷 `/data` | 进程内直跑（`cloud-monolith`） | `./scripts/deploy.sh lite` 或 `docker compose -f docker-compose.lite.yml up -d` |
| **3. 云端完整对象存储版** | PostgreSQL 16 | Redis | S3 对象存储 | 独立 `biu-worker`（无状态可跨机扩容） | `./scripts/deploy.sh s3` |
| **4. 云端单进程版 (Monolith + Redis)** | PostgreSQL 16 | Redis | 共享卷 / S3 | `biu-api` 进程内合并消费 | `./scripts/deploy.sh monolith` |
| **5. 外部托管云设施版** | RDS / Supabase / Neon | ElastiCache / Upstash | AWS S3 / R2 / OSS / COS | `cloud-api` + `cloud-worker` | 配置 `.env` 后运行 `biu-api` + `biu-worker` |

> **存储引擎强约束**：云端模式（`BIU_ONLINE=1` / `BIU_PROFILE=cloud-api|cloud-worker`）启动时**强制校验** `BIU_DATABASE_URL`（或 `DATABASE_URL`）必须为有效的 `postgres://` / `postgresql://` 连接串，未配置时立即 Fail-Fast 退出；SQLite 仅限本地桌面端（`BIU_ONLINE=0` / Electron）使用。

### `scripts/deploy.sh` 常用运维命令

```bash
./scripts/deploy.sh up            # 一键构建并启动云端标准版（零手动 .env 配置）
./scripts/deploy.sh scale 4       # 将 Agent Worker 无缝水平扩容至 4 个副本
./scripts/deploy.sh s3            # 一键启动含自建 S3 对象存储的完整云端集群
./scripts/deploy.sh lite          # 一键启动轻量双容器版（BIU + PostgreSQL 16，无需 Redis/S3）
./scripts/deploy.sh monolith      # 一键启动 PostgreSQL + Redis + 单 biu-api 合并节点模式
./scripts/deploy.sh status        # 查看容器状态并探测 /healthz 拓扑信息
./scripts/deploy.sh logs biu-api  # 实时查看服务日志
./scripts/deploy.sh down          # 停止并移除容器（加 -v 可同时清理数据卷）
```

也可直接使用 `npm run docker:*` 快捷脚本（如 `npm run docker:up`、`npm run docker:lite`、`npm run docker:status`、`npm run docker:down`）。

---

## 2. 模式一：Docker Compose 云端标准版（PG + Redis + API + Worker）

**适用场景**：团队协作工作区、生产服务器部署、需要高并发多租户 Schema 隔离（每个工作区在 PostgreSQL 中拥有独立 `ws_<id>` Schema）与独立 Agent 沙箱执行节点。

### 零配置一键启动

无需提前创建 `.env`，直接执行：

```bash
docker compose up -d
# 或使用辅助脚本（自动等待健康检查通过）：
./scripts/deploy.sh up
```

启动后默认监听 `http://127.0.0.1:3141`：
- **`postgres`**（`postgres:16-alpine`）：持久化账号控制面与每工作区独立 Schema、Yjs 协同二进制快照（`BYTEA`）及事件流，数据保存在命名卷 `biu_pgdata`。
- **`redis`**（开启 AOF 持久化）：承载跨节点 WebSocket 广播、分布式滑动窗口限流、单次 WS 票据（`GETDEL`）以及 Agent 任务队列与会话取消信号，数据保存在命名卷 `biu_redisdata`。
- **`biu-api`**（`BIU_PROFILE=cloud-api`）：对外提供 Web 前端静态资源、HTTP REST API、MCP 接口与 `/ws` / `/ws/yjs` 实时连接。
- **`biu-worker`**（`BIU_PROFILE=cloud-worker`）：无 HTTP 对外端口的纯后台 Worker，通过 Redis `BRPOP` 消费 Agent 回合与工具沙箱任务。

### 水平扩展 `biu-worker`

当并发 Agent 任务较多时，可随时在线横向扩展 Worker 副本数，无需重启 `biu-api`：

```bash
docker compose up -d --scale biu-worker=3
# 或
./scripts/deploy.sh scale 3
```

### 生产环境自定义密钥（强烈建议）

正式对外服务前，复制环境变量模板并替换默认管理员口令与签名密钥：

```bash
cp .env.docker.example .env
# 生成两个 32 字节随机十六进制密钥填入 BIU_ASSET_SIGN_SECRET 和 BIU_SECRET_KEY：
openssl rand -hex 32
docker compose up -d
```

---

## 3. 模式二：Docker 双容器轻量云端版（Lite: BIU + PostgreSQL 16）

**适用场景**：个人云笔记/智能体服务器、2C4G 轻量 VPS、小团队私有化部署，仅需 2 个容器（`biu` + `postgres:16-alpine`），无需部署 Redis 或 S3。

### 一键启动

```bash
docker compose -f docker-compose.lite.yml up -d
# 或
./scripts/deploy.sh lite
```

> **特性说明**：
> - 运行 `BIU_DEPLOYMENT_MODE=cloud-monolith`，单节点同时承载 HTTP/WS API 与进程内 Agent 执行。
> - 结构化数据与 Yjs 协同快照全量存储在 PostgreSQL 16（卷 `biu_lite_pgdata`），附件 CAS 文件、插件与签名密钥持久化在 `/data`（卷 `biu_lite_data`），磁盘零 `.sqlite` 文件。
> - 自定义宿主机端口：`PORT=8080 docker compose -f docker-compose.lite.yml up -d`。

---

## 4. 模式三：Docker 云端完整对象存储版（PG + Redis + S3）

**适用场景**：本地/私有化机房模拟全无状态云原生架构，或者多台宿主机部署 `biu-api` / `biu-worker` 无法共享本地磁盘卷时，将所有附件与编辑器资源存入 S3 兼容对象存储。

### 一键启动（自动拉起 S3 服务并初始化 Bucket）

```bash
./scripts/deploy.sh s3
# 等价于：
BIU_S3_BUCKET=biu-assets docker compose --profile s3 up -d
```

该模式在标准云端栈基础上额外启动：
- **`minio`**（默认采用 Apache-2.0 开源兼容 S3 服务 `rustfs/rustfs:latest`，避免旧版 MinIO 社区镜像下架问题）：
  - S3 API 地址（容器内）：`http://minio:9000`（宿主机仅绑定回环地址 `127.0.0.1:9000`）
  - S3 Web 控制台：`http://127.0.0.1:9001`（默认账号 `biu_s3_admin` / 密码 `biu_s3_secret_key`，可在 `.env` 中通过 `S3_ROOT_USER` / `S3_ROOT_PASSWORD` 修改）
- **`minio-init`**：等待 S3 服务健康后幂等创建 `biu-assets` 存储桶。

---

## 5. 模式四：连接外部托管云服务（RDS / ElastiCache / AWS S3 / R2 / OSS）

当在 AWS ECS / EKS、Kubernetes、Fly.io、Render 或阿里云 ECS 上使用云厂商托管基础设施时，只需运行 `biu:latest` 镜像中的 `biu-api` 与 `biu-worker` 两个角色，无需启动 Compose 内置的 `postgres` / `redis` 容器。

### 关键环境变量配置示例

#### 1) 托管 PostgreSQL 16（AWS RDS / Supabase / Neon / 阿里云 RDS，由 `@biu/host-drivers-cloud/postgres` 驱动）
```bash
BIU_DATABASE_URL=postgres://biu_user:strong_pass@pg-prod.cluster-xxx.rds.amazonaws.com:5432/biu?sslmode=require
BIU_PG_POOL_MAX=20
```
*(注：也兼容标准 `DATABASE_URL` 别名；`BIU_PG_POOL_MAX` 默认为 `20`，横向扩容多个 `cloud-worker` 副本时可按需调低单 Worker 连接上限，例如 `docker-compose.yml` 中 `biu-worker` 示例值为 `10`。)*

#### 2) 托管 Redis（AWS ElastiCache / Upstash / 阿里云 Tair，支持 `rediss://` TLS）
```bash
BIU_REDIS_URL=rediss://:redis_token@prod-redis.cache.amazonaws.com:6379/0
BIU_REDIS_PREFIX=biu:
BIU_WORKER_CONCURRENCY=8
```
*(注：也兼容标准 `REDIS_URL` 别名。)*

#### 3) 托管对象存储（AWS S3 / Cloudflare R2 / 阿里云 OSS / 腾讯云 COS）

- **AWS S3**：
  ```bash
  BIU_S3_BUCKET=biu-prod-assets
  BIU_S3_REGION=us-west-2
  BIU_S3_ACCESS_KEY_ID=<AWS_AK>
  BIU_S3_SECRET_ACCESS_KEY=<AWS_SK>
  BIU_S3_FORCE_PATH_STYLE=false
  BIU_S3_PRESIGN_REDIRECT=1
  ```
- **Cloudflare R2**：
  ```bash
  BIU_S3_BUCKET=biu-prod-assets
  BIU_S3_ENDPOINT=https://<ACCOUNT_ID>.r2.cloudflarestorage.com
  BIU_S3_REGION=auto
  BIU_S3_ACCESS_KEY_ID=<R2_AK>
  BIU_S3_SECRET_ACCESS_KEY=<R2_SK>
  BIU_S3_FORCE_PATH_STYLE=true
  BIU_S3_PRESIGN_REDIRECT=1
  ```
- **阿里云 OSS / 腾讯云 COS**：
  ```bash
  BIU_S3_BUCKET=biu-prod-assets
  BIU_S3_ENDPOINT=https://oss-cn-hangzhou.aliyuncs.com
  BIU_S3_REGION=oss-cn-hangzhou
  BIU_S3_ACCESS_KEY_ID=<OSS_AK>
  BIU_S3_SECRET_ACCESS_KEY=<OSS_SK>
  BIU_S3_FORCE_PATH_STYLE=false
  ```

#### 4) 多副本共享密钥（所有 `cloud-api` 与 `cloud-worker` 节点必须一致！）
```bash
BIU_ASSET_SIGN_SECRET=<32字节以上随机高熵密钥>
BIU_SECRET_KEY=<32字节以上随机高熵主密钥，用于加解密用户模型 API Key>
```

### 启动仅含外部托管依赖的 API + Worker 容器

```bash
# API 节点（可部署多副本挂在负载均衡后）
docker run -d --name biu-api \
  --env-file .env \
  -e BIU_PROFILE=cloud-api \
  -p 3141:3141 \
  biu:latest

# Worker 节点（可按 CPU/负载弹性扩缩容）
docker run -d --name biu-worker-1 \
  --env-file .env \
  -e BIU_PROFILE=cloud-worker \
  biu:latest
```

---

## 6. 模式五：宿主机裸机 / PM2 / Systemd 部署

如果不使用 Docker，直接在 Linux / macOS 服务器上裸机运行：

### 环境要求
- **Node.js >= 22.5**（推荐使用 Node 22 LTS 或 Node 24）
- **PostgreSQL 16+**（云端必选）
- Linux 生产多租户环境建议安装 `bubblewrap`（Debian/Ubuntu：`sudo apt-get install -y bubblewrap util-linux`）以启用 OS 级命令执行沙箱。

### 构建与打包

```bash
# 1. 安装依赖
npm ci

# 2. 构建前端生产静态产物 (dist/) 并按角色打包云端后端
npm run build
npm run pack:cloud-api
npm run pack:cloud-worker
```

### 使用 PM2 守护运行

```bash
# 启动 API 服务（注意工作目录切至 pack-cloud-api 或设置 BIU_PUBLIC_DIR）
BIU_ONLINE=1 \
BIU_PROFILE=cloud-api \
PORT=3141 \
BIU_HOME=/var/lib/biu \
BIU_ASSET_SIGN_SECRET="your-32-byte-secret" \
BIU_SECRET_KEY="your-32-byte-master-key" \
BIU_DATABASE_URL="postgres://biu:pass@127.0.0.1:5432/biu" \
BIU_REDIS_URL="redis://127.0.0.1:6379/0" \
pm2 start pack-cloud-api/host/index.mjs --name biu-api --cwd ./pack-cloud-api

# 启动 2 个后台 Agent Worker 实例
BIU_ONLINE=1 \
BIU_PROFILE=cloud-worker \
BIU_HOME=/var/lib/biu \
BIU_ASSET_SIGN_SECRET="your-32-byte-secret" \
BIU_SECRET_KEY="your-32-byte-master-key" \
BIU_DATABASE_URL="postgres://biu:pass@127.0.0.1:5432/biu" \
BIU_REDIS_URL="redis://127.0.0.1:6379/0" \
pm2 start pack-cloud-worker/host/index.mjs --name biu-worker -i 2 --cwd ./pack-cloud-worker
```

### Nginx 反向代理参考配置（支持 WebSocket 与 Yjs 协同）

```nginx
server {
    listen 443 ssl http2;
    server_name biu.example.com;

    client_max_body_size 100m;

    location / {
        proxy_pass http://127.0.0.1:3141;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # WebSocket (/ws 与 /ws/yjs) 升级头
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

---

## 7. 生产环境安全清单、健康检查与运维指南

### 健康检查与状态自省（`/healthz`）

- **`biu-api` 健康探针**：`GET http://127.0.0.1:3141/healthz`
  返回当前节点的完整驱动矩阵与数据库连通延迟，例如：
  ```json
  {
    "ok": true,
    "draining": false,
    "profile": "cloud-api",
    "dialect": "postgres",
    "sql": { "dialect": "postgres", "ok": true, "latencyMs": 1 },
    "realtime": { "driver": "redis", "ok": true },
    "blob": { "driver": "local-fs" },
    "agentDispatch": { "driver": "redis" }
  }
  ```
- **`biu-worker` 健康探针**：容器内默认开启 `BIU_WORKER_METRICS_PORT=9464`，Docker `HEALTHCHECK` 自动探测 `http://127.0.0.1:9464/healthz`，确保无头 Worker 容器同样具备精确健康状态监控。
- **优雅停机（Graceful Shutdown）**：镜像内置 `tini` 作为 PID 1，并通过 `gosu` 以非 root 用户 `node`（UID 1000）运行进程。收到 `SIGTERM` 时，`biu-api` 先将状态置为 `draining: true`（可配 `BIU_DRAIN_DELAY_MS` 配合负载均衡摘流），排空活跃连接并安全关闭 PostgreSQL 连接池与 Redis 订阅后退出。

### 容器内沙箱隔离说明（`bubblewrap` 与 `BIU_CONTAINER_SANDBOX`）

镜像已预装 `bubblewrap`（`bwrap`）与 `util-linux`（`prlimit`）：
- 若宿主机/K8s 为容器开启了嵌套命名空间权限（如 `--cap-add SYS_ADMIN --security-opt seccomp=unconfined`），BIU 自动启用完整 `bwrap` PID/Net/Mount 命名空间隔离。
- 在标准非特权 Docker 默认 seccomp 策略下（禁止容器内 `unshare` 用户命名空间），镜像默认设置的 `BIU_CONTAINER_SANDBOX=1` 会自动切换为容器级沙箱保护（剥离宿主机敏感环境变量 + `prlimit`/`ulimit` 内存与进程数硬配额 + 工作区真实路径边界校验），开箱即用无需特权容器。

### 数据备份速查

- **云端标准版（PostgreSQL 16）**：
  ```bash
  docker compose exec -T postgres pg_dump -U biu -Fc biu > biu_$(date +%F).dump
  ```
- **轻量云端版（Lite: PostgreSQL 16 + 附件卷）**：
  ```bash
  docker compose -f docker-compose.lite.yml exec -T postgres pg_dump -U biu -Fc biu > biu_lite_$(date +%F).dump
  docker run --rm -v biu_lite_data:/data -v "$PWD":/backup node:22-bookworm-slim \
    tar -czf "/backup/biu_lite_assets_$(date +%F).tar.gz" -C /data .
  ```
