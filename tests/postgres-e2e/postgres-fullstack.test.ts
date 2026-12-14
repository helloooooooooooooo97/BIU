// @vitest-environment node
import assert from 'node:assert/strict'
import { execFileSync, fork, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import { WebSocket } from 'ws'
import * as Y from 'yjs'
import { afterAll, beforeAll, describe, test } from 'vitest'
import { SqliteReadPool } from '@biu/host-drivers-local/sqlite-read-pool'
import { PostgresSqlDriver } from '@biu/host-drivers-cloud/pg-driver'
import { pgWorkspaceEventsSchemaName, pgWorkspaceSchemaName } from '@biu/host-drivers-cloud/pg-schema'
import { reconcileEditorDocIntoYDoc, yDocToEditorDoc } from '@biu/host-storage/yjs-doc-codec'
import type { EditorDoc } from '@biu/type-file-system/editor-doc'
import {
  YJS_WIRE_MSG,
  base64ToUint8,
  decodeYjsWireFrame,
  encodeYjsWireFrame,
  type YjsWireFrame,
} from '@biu/type-file-system/yjs-wire'

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const DOCKER_PATH_ENV = {
  ...process.env,
  // Append /usr/local/bin to the END of PATH so Node v22.18 stays first in PATH
  PATH: `${process.env.PATH ?? ''}:/usr/local/bin:/opt/homebrew/bin`,
}

function resolveDockerBin(): string | null {
  if (process.env.BIU_SKIP_DOCKER_E2E === '1') return null
  const candidates = ['/usr/local/bin/docker', 'docker']
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['info', '--format', '{{.ServerVersion}}'], {
        env: DOCKER_PATH_ENV,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5_000,
      })
      return bin
    } catch {
      /* try next */
    }
  }
  return null
}

const EXPLICIT_PG_URL = String(process.env.BIU_TEST_PG_URL ?? '').trim()
const EXPLICIT_REDIS_URL = String(process.env.BIU_TEST_REDIS_URL ?? '').trim()
const DOCKER_BIN = EXPLICIT_PG_URL && EXPLICIT_REDIS_URL ? null : resolveDockerBin()
const CAN_RUN_PG_E2E = Boolean(EXPLICIT_PG_URL || DOCKER_BIN)

function collectSqliteFilesRecursively(rootDir: string): string[] {
  const hits: string[] = []
  if (!existsSync(rootDir)) return hits
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        visit(full)
      } else if (/\.sqlite(?:-wal|-shm|-journal)?$/i.test(entry.name)) {
        hits.push(full)
      }
    }
  }
  visit(rootDir)
  return hits
}

async function waitForPostgres(pgUrl: string, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown
  while (Date.now() < deadline) {
    const pool = new Pool({ connectionString: pgUrl, max: 1, connectionTimeoutMillis: 2_000 })
    try {
      await pool.query('SELECT 1 AS ok')
      await pool.end()
      return
    } catch (err) {
      lastErr = err
      await pool.end().catch(() => undefined)
      await new Promise((r) => setTimeout(r, 250))
    }
  }
  throw new Error(`PostgreSQL did not become ready within ${timeoutMs}ms: ${String(lastErr)}`)
}

async function waitForRedis(redisUrl: string, timeoutMs = 20_000): Promise<void> {
  const parsed = new URL(redisUrl)
  const host = parsed.hostname || '127.0.0.1'
  const port = Number(parsed.port || 6379)
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown
  while (Date.now() < deadline) {
    try {
      await new Promise<void>((resolveOk, rejectErr) => {
        const sock = createConnection({ host, port }, () => {
          sock.write('*1\r\n$4\r\nPING\r\n')
        })
        sock.setTimeout(1_500)
        sock.on('data', (buf) => {
          const text = buf.toString('utf8')
          sock.destroy()
          if (text.includes('+PONG')) resolveOk()
          else rejectErr(new Error(`unexpected Redis reply: ${text}`))
        })
        sock.on('timeout', () => {
          sock.destroy()
          rejectErr(new Error('redis ping timeout'))
        })
        sock.on('error', (err) => {
          sock.destroy()
          rejectErr(err)
        })
      })
      return
    } catch (err) {
      lastErr = err
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  throw new Error(`Redis did not become ready within ${timeoutMs}ms: ${String(lastErr)}`)
}

function inspectMappedPort(dockerBin: string, containerId: string, containerPort: string): number {
  const raw = execFileSync(dockerBin, ['port', containerId, containerPort], {
    env: DOCKER_PATH_ENV,
    encoding: 'utf8',
    timeout: 5_000,
  }).trim()
  const firstLine = raw.split(/\r?\n/)[0] ?? ''
  const match = /:(\d+)\s*$/.exec(firstLine)
  if (!match?.[1]) {
    throw new Error(`Failed to parse mapped port for ${containerId} (${containerPort}): ${raw}`)
  }
  return Number(match[1])
}

interface SpawnedHost {
  child: ChildProcess
  port: number
  baseUrl: string
  logs: string[]
  stop: () => Promise<void>
}

async function spawnBiuHost(opts: {
  profile: 'cloud-api' | 'cloud-worker'
  biuHome: string
  pgUrl: string
  redisUrl: string
  extraEnv?: Record<string, string>
}): Promise<SpawnedHost> {
  const tsxCli = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
  const entry = join(REPO_ROOT, 'host', 'index.ts')
  const childEnv: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(childEnv)) {
    if (key === 'VITEST' || key.startsWith('VITEST_')) {
      delete childEnv[key]
    }
  }

  Object.assign(childEnv, {
    NODE_ENV: 'production',
    BIU_ONLINE: '1',
    BIU_PROFILE: opts.profile,
    BIU_DATABASE_URL: opts.pgUrl,
    BIU_REDIS_URL: opts.redisUrl,
    BIU_HOME: opts.biuHome,
    BIU_DATA_HOME: join(opts.biuHome, 'data'),
    BIU_PLUGIN_DIR: join(opts.biuHome, '.plugin'),
    BIU_PLUGIN_DEV_DIR: join(opts.biuHome, '.plugin-dev'),
    BIU_PLUGIN_VERSIONS_DIR: join(opts.biuHome, '.plugin-versions'),
    BIU_PLUGIN_STATE: join(opts.biuHome, '.plugin', 'store.json'),
    BIU_SKILL_ROOT: join(opts.biuHome, 'skills'),
    BIU_SKILLS_DIR: join(opts.biuHome, 'legacy-skills'),
    BIU_ALLOW_UNSAFE_SANDBOX: '1',
    BIU_SECRET_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    DEEPSEEK_API_KEY: '',
    OPENAI_API_KEY: '',
    ANTHROPIC_API_KEY: '',
    HTTP_HOST: '127.0.0.1',
    PORT: '0',
    SHARE_PORT: '0',
    ...opts.extraEnv,
  })

  const logs: string[] = []
  const child = fork(tsxCli, [entry], {
    cwd: REPO_ROOT,
    env: childEnv,
    execArgv: ['--preserve-symlinks'],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })

  child.stdout?.on('data', (chunk: Buffer) => {
    logs.push(`[${opts.profile}:out] ${chunk.toString('utf8').trimEnd()}`)
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    logs.push(`[${opts.profile}:err] ${chunk.toString('utf8').trimEnd()}`)
  })

  const port = await new Promise<number>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      rejectReady(
        new Error(
          `Timed out waiting for BIU host (${opts.profile}) IPC ready signal.\nRecent logs:\n${logs.slice(-40).join('\n')}`,
        ),
      )
    }, 35_000)

    const onMessage = (msg: unknown) => {
      if (msg && typeof msg === 'object' && (msg as { type?: unknown }).type === 'biu:host-ready') {
        clearTimeout(timer)
        cleanupListeners()
        resolveReady(Number((msg as { port?: unknown }).port ?? 0))
      }
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer)
      cleanupListeners()
      rejectReady(
        new Error(
          `BIU host (${opts.profile}) exited prematurely (code=${code}, signal=${signal}).\nLogs:\n${logs.join('\n')}`,
        ),
      )
    }
    const cleanupListeners = () => {
      child.off('message', onMessage)
      child.off('exit', onExit)
    }
    child.on('message', onMessage)
    child.on('exit', onExit)
  })

  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolveExit) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* ignore */
        }
        resolveExit()
      }, 8_000)
      child.once('exit', () => {
        clearTimeout(killTimer)
        resolveExit()
      })
      try {
        child.kill('SIGTERM')
      } catch {
        clearTimeout(killTimer)
        resolveExit()
      }
    })
  }

  return {
    child,
    port,
    baseUrl: port > 0 ? `http://127.0.0.1:${port}` : '',
    logs,
    stop,
  }
}

async function apiJson<T = Record<string, unknown>>(
  baseUrl: string,
  path: string,
  opts: {
    method?: string
    token?: string
    workspaceId?: string
    body?: unknown
    expectedStatus?: number | number[]
  } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    accept: 'application/json',
  }
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  if (opts.workspaceId) headers['x-biu-workspace-id'] = opts.workspaceId
  let payload: string | undefined
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json'
    payload = JSON.stringify(opts.body)
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: payload,
  })
  const text = await res.text()
  let data: unknown = {}
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = { raw: text }
    }
  }
  if (opts.expectedStatus !== undefined) {
    const allowed = Array.isArray(opts.expectedStatus) ? opts.expectedStatus : [opts.expectedStatus]
    assert.ok(
      allowed.includes(res.status),
      `Expected HTTP ${allowed.join('/')} for ${opts.method ?? 'GET'} ${path}, got ${res.status}: ${text}`,
    )
  }
  return { status: res.status, data: data as T }
}

class LiveYjsWsClient {
  readonly ws: WebSocket
  readonly received: YjsWireFrame[] = []
  private readonly waiters: Array<{
    predicate: (frame: YjsWireFrame) => boolean
    resolve: (frame: YjsWireFrame) => void
  }> = []

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.on('message', (raw: Buffer | ArrayBuffer | Buffer[]) => {
      const buf = Buffer.isBuffer(raw)
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : raw instanceof ArrayBuffer
          ? new Uint8Array(raw)
          : new Uint8Array(Buffer.concat(raw))
      const frame = decodeYjsWireFrame(buf)
      if (!frame) return
      this.received.push(frame)
      for (let i = 0; i < this.waiters.length; i += 1) {
        const w = this.waiters[i]!
        if (w.predicate(frame)) {
          this.waiters.splice(i, 1)
          w.resolve(frame)
          break
        }
      }
    })
  }

  static async connect(url: string): Promise<LiveYjsWsClient> {
    const ws = new WebSocket(url)
    const client = new LiveYjsWsClient(ws)
    await new Promise<void>((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => rejectOpen(new Error(`Timed out connecting WebSocket ${url}`)), 8_000)
      ws.once('open', () => {
        clearTimeout(timer)
        resolveOpen()
      })
      ws.once('error', (err) => {
        clearTimeout(timer)
        rejectOpen(err)
      })
    })
    return client
  }

  sendFrame(frame: YjsWireFrame): void {
    this.ws.send(encodeYjsWireFrame(frame))
  }

  waitForFrame(
    predicate: (frame: YjsWireFrame) => boolean,
    opts?: { fromIndex?: number; timeoutMs?: number },
  ): Promise<YjsWireFrame> {
    const startIdx = opts?.fromIndex ?? 0
    for (let i = startIdx; i < this.received.length; i += 1) {
      const existing = this.received[i]!
      if (predicate(existing)) return Promise.resolve(existing)
    }
    const timeoutMs = opts?.timeoutMs ?? 6_000
    return new Promise<YjsWireFrame>((resolveFrame, rejectFrame) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === wrapped)
        if (idx >= 0) this.waiters.splice(idx, 1)
        rejectFrame(
          new Error(`Timed out waiting for YjsWireFrame after ${timeoutMs}ms (received=${this.received.length})`),
        )
      }, timeoutMs)
      const wrapped = (frame: YjsWireFrame) => {
        clearTimeout(timer)
        resolveFrame(frame)
      }
      this.waiters.push({ predicate, resolve: wrapped })
    })
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return
    await new Promise<void>((resolveClose) => {
      const timer = setTimeout(resolveClose, 2_000)
      this.ws.once('close', () => {
        clearTimeout(timer)
        resolveClose()
      })
      try {
        this.ws.close()
      } catch {
        clearTimeout(timer)
        resolveClose()
      }
    })
  }
}

function extractCreatedId(payload: unknown): string {
  const rec = (payload ?? {}) as {
    items?: Array<{ value?: { id?: string }; id?: string }>
    value?: { id?: string }
    id?: string
  }
  const id = rec.items?.[0]?.value?.id ?? rec.items?.[0]?.id ?? rec.value?.id ?? rec.id ?? ''
  assert.ok(id, `Failed to extract created record id from payload: ${JSON.stringify(payload)}`)
  return id
}

function makeParagraphDoc(blocks: Array<{ id: string; text: string }>): EditorDoc {
  return {
    type: 'doc',
    content: blocks.map((b) => ({
      type: 'paragraph',
      attrs: { blockId: b.id },
      content: [{ type: 'text', text: b.text }],
    })),
  }
}

function extractParagraphTexts(doc: EditorDoc): string[] {
  return (doc.content ?? []).map((node) =>
    (node.content ?? []).map((child) => (typeof child.text === 'string' ? child.text : '')).join(''),
  )
}

const describePgE2E = CAN_RUN_PG_E2E ? describe : describe.skip

describePgE2E('Real PostgreSQL 16 + Real Redis Full-Stack E2E Verification', () => {
  let pgContainerId = ''
  let redisContainerId = ''
  let pgUrl = EXPLICIT_PG_URL
  let redisUrl = EXPLICIT_REDIS_URL
  let biuHome = ''
  let pgPool: Pool | null = null
  let apiHost: SpawnedHost | null = null
  let workerHost: SpawnedHost | null = null

  // Shared state across ordered full-stack E2E workflow steps
  let aliceToken = ''
  let aliceId = ''
  let bobToken = ''
  let wsA = ''
  let wsB = ''
  let collabPage1 = ''
  let collabPage2 = ''

  const removeDockerContainersSync = () => {
    if (!DOCKER_BIN) return
    for (const cid of [pgContainerId, redisContainerId]) {
      if (!cid) continue
      try {
        execFileSync(DOCKER_BIN, ['rm', '-f', cid], {
          env: DOCKER_PATH_ENV,
          stdio: 'ignore',
          timeout: 8_000,
        })
      } catch {
        /* ignore */
      }
    }
    pgContainerId = ''
    redisContainerId = ''
  }

  beforeAll(async () => {
    biuHome = mkdtempSync(join(tmpdir(), 'biu-pg16-fullstack-e2e-'))
    process.once('exit', removeDockerContainersSync)

    if (!pgUrl && DOCKER_BIN) {
      pgContainerId = execFileSync(
        DOCKER_BIN,
        [
          'run',
          '-d',
          '--rm',
          '-e',
          'POSTGRES_USER=biu',
          '-e',
          'POSTGRES_PASSWORD=biu_e2e_secret',
          '-e',
          'POSTGRES_DB=biu_fullstack_e2e',
          '-p',
          '127.0.0.1::5432',
          'postgres:16-alpine',
        ],
        { env: DOCKER_PATH_ENV, encoding: 'utf8', timeout: 20_000 },
      ).trim()
      const pgPort = inspectMappedPort(DOCKER_BIN, pgContainerId, '5432/tcp')
      pgUrl = `postgres://biu:biu_e2e_secret@127.0.0.1:${pgPort}/biu_fullstack_e2e`
    }

    if (!redisUrl && DOCKER_BIN) {
      redisContainerId = execFileSync(
        DOCKER_BIN,
        ['run', '-d', '--rm', '-p', '127.0.0.1::6379', 'redis:latest'],
        { env: DOCKER_PATH_ENV, encoding: 'utf8', timeout: 20_000 },
      ).trim()
      const redisPort = inspectMappedPort(DOCKER_BIN, redisContainerId, '6379/tcp')
      redisUrl = `redis://127.0.0.1:${redisPort}`
    }

    await waitForPostgres(pgUrl)
    if (redisUrl) {
      await waitForRedis(redisUrl)
    }
    pgPool = new Pool({ connectionString: pgUrl, max: 4 })

    // Boot distributed cloud-api (+ headless cloud-worker when Redis is active) sharing real PostgreSQL 16
    apiHost = await spawnBiuHost({
      profile: 'cloud-api',
      biuHome,
      pgUrl,
      redisUrl,
    })
    if (redisUrl) {
      workerHost = await spawnBiuHost({
        profile: 'cloud-worker',
        biuHome,
        pgUrl,
        redisUrl,
      })
    }
  }, 90_000)

  afterAll(async () => {
    await workerHost?.stop().catch(() => undefined)
    await apiHost?.stop().catch(() => undefined)
    await pgPool?.end().catch(() => undefined)
    removeDockerContainersSync()
    if (biuHome) {
      rmSync(biuHome, { recursive: true, force: true })
    }
  }, 45_000)

  test('f) Health & readiness endpoints report postgres dialect and healthy SQL/Redis status', async () => {
    assert.ok(apiHost, 'cloud-api host must be running')

    const health = await apiJson<Record<string, unknown>>(apiHost.baseUrl, '/healthz', {
      expectedStatus: 200,
    })
    assert.equal(health.data.ok, true)
    assert.equal(health.data.draining, false)
    assert.equal(health.data.profile, 'cloud-api')

    const sqlInfo = (health.data.sql ?? (health.data.checks as Record<string, unknown> | undefined)?.sql) as
      | Record<string, unknown>
      | undefined
    const reportedDialect = health.data.dialect ?? sqlInfo?.dialect
    assert.equal(
      reportedDialect,
      'postgres',
      `Expected /healthz to report dialect="postgres", got: ${JSON.stringify(health.data)}`,
    )
    assert.equal(sqlInfo?.dialect, 'postgres')
    assert.equal(sqlInfo?.ok, true)

    const realtimeInfo = health.data.realtime as Record<string, unknown> | undefined
    const agentDispatchInfo = health.data.agentDispatch as Record<string, unknown> | undefined
    if (redisUrl) {
      assert.equal(health.data.topology, 'cloud-split')
      assert.equal(realtimeInfo?.driver, 'redis')
      assert.equal(realtimeInfo?.ok, true)
      assert.equal(agentDispatchInfo?.driver, 'redis')
    }

    const ready = await apiJson<Record<string, unknown>>(apiHost.baseUrl, '/readyz', {
      expectedStatus: 200,
    })
    assert.equal(ready.data.ok, true)
    assert.equal(ready.data.ready, true)
    const readyChecks = ready.data.checks as { sql?: { ok?: boolean; dialect?: string } } | undefined
    assert.equal(readyChecks?.sql?.ok, true)
    assert.equal(readyChecks?.sql?.dialect, 'postgres')
  })

  test('b) Auth & Multi-Workspace PostgreSQL Schema Isolation (pg_namespace + zero cross-tenant leakage)', async () => {
    assert.ok(apiHost && pgPool)

    const regAlice = await apiJson<{ id: string; token: string; workspaceId: string }>(
      apiHost.baseUrl,
      '/api/account/register',
      {
        body: { email: 'alice@pg-e2e.biu.local', password: 'AliceStrongPassword!1', name: 'Alice' },
        expectedStatus: 201,
      },
    )
    aliceId = regAlice.data.id
    aliceToken = regAlice.data.token
    assert.ok(aliceId && aliceToken)

    const regBob = await apiJson<{ id: string; token: string; workspaceId: string }>(
      apiHost.baseUrl,
      '/api/account/register',
      {
        body: { email: 'bob@pg-e2e.biu.local', password: 'BobStrongPassword!2', name: 'Bob' },
        expectedStatus: 201,
      },
    )
    bobToken = regBob.data.token
    assert.ok(regBob.data.id && bobToken)

    // Create dedicated workspaces wsA (Alice) and wsB (Bob)
    const createdWsA = await apiJson<{ id: string; name: string }>(apiHost.baseUrl, '/api/account/workspaces', {
      token: aliceToken,
      body: { name: 'wsA' },
      expectedStatus: 201,
    })
    wsA = createdWsA.data.id
    assert.ok(wsA)

    const createdWsB = await apiJson<{ id: string; name: string }>(apiHost.baseUrl, '/api/account/workspaces', {
      token: bobToken,
      body: { name: 'wsB' },
      expectedStatus: 201,
    })
    wsB = createdWsB.data.id
    assert.ok(wsB)
    assert.notEqual(wsA, wsB)

    // Define tag schemas in wsA and wsB with identical label & fields; verify control-plane RBAC blocks
    // cross-workspace tag ID collision (`tag-10`) while allowing per-workspace tag creation (`tag-10-wsb`).
    const tagFields = [
      { key: '类型', label: '类型', type: 'select', enum: ['功能需求', '缺陷修复', '功能优化', '重构'] },
      { key: '模块', label: '模块', type: 'multi-select', enum: ['pg', 'redis', 'docker', 'yjs'] },
      { key: '+', label: '+', type: 'number' },
      { key: '-', label: '-', type: 'number' },
      { key: '提交时间', label: '提交时间', type: 'datetime' },
    ]

    await apiJson(apiHost.baseUrl, '/api/db/tags', {
      token: aliceToken,
      workspaceId: wsA,
      body: { tags: [{ id: 'tag-10', label: '代码提交', fields: tagFields }] },
      expectedStatus: 200,
    })
    // Attempting to claim wsA's tag ID 'tag-10' in wsB must be rejected by cross-workspace ownership guard
    await apiJson(apiHost.baseUrl, '/api/db/tags', {
      token: bobToken,
      workspaceId: wsB,
      body: { tags: [{ id: 'tag-10', label: '代码提交', fields: tagFields }] },
      expectedStatus: [400, 409],
    })
    await apiJson(apiHost.baseUrl, '/api/db/tags', {
      token: bobToken,
      workspaceId: wsB,
      body: { tags: [{ id: 'tag-10-wsb', label: '代码提交', fields: tagFields }] },
      expectedStatus: 200,
    })

    const pageA = await apiJson(apiHost.baseUrl, '/api/db/create', {
      token: aliceToken,
      workspaceId: wsA,
      body: {
        path: '/pages',
        scope: 'workspace',
        content: {
          title: 'Identical Tenant Title',
          tag: {
            tags: ['tag-10'],
            values: { 'tag-10': { 类型: '功能需求', 模块: ['pg', 'redis'], '+': 111, '-': 11, 提交时间: 1735689600000 } },
          },
        },
      },
      expectedStatus: 200,
    })
    const pageAId = extractCreatedId(pageA.data)

    const pageB = await apiJson(apiHost.baseUrl, '/api/db/create', {
      token: bobToken,
      workspaceId: wsB,
      body: {
        path: '/pages',
        scope: 'workspace',
        content: {
          title: 'Identical Tenant Title',
          tag: {
            tags: ['tag-10-wsb'],
            values: { 'tag-10-wsb': { 类型: '缺陷修复', 模块: ['docker'], '+': 999, '-': 99, 提交时间: 1735776000000 } },
          },
        },
      },
      expectedStatus: 200,
    })
    const pageBId = extractCreatedId(pageB.data)

    // Query pg_namespace directly in PostgreSQL to verify dedicated per-workspace schemas exist
    const nsRes = await pgPool.query<{ nspname: string }>(
      `SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema' ORDER BY nspname`,
    )
    const schemas = nsRes.rows.map((r) => r.nspname)
    const expectedWsASchema = pgWorkspaceSchemaName(wsA)
    const expectedWsBSchema = pgWorkspaceSchemaName(wsB)
    const wsASchema = schemas.find((s) => s === expectedWsASchema)
    const wsBSchema = schemas.find((s) => s === expectedWsBSchema)
    assert.ok(
      wsASchema && wsBSchema && wsASchema !== wsBSchema,
      `Expected distinct PostgreSQL schemas ${expectedWsASchema} (${wsA}) and ${expectedWsBSchema} (${wsB}), found schemas: ${JSON.stringify(schemas)}`,
    )

    // Verify physical table isolation across workspace schemas in PostgreSQL
    const rowsInA = await pgPool.query<{ id: string; title: string }>(
      `SELECT id, title FROM "${wsASchema}".pages WHERE title = $1`,
      ['Identical Tenant Title'],
    )
    const rowsInB = await pgPool.query<{ id: string; title: string }>(
      `SELECT id, title FROM "${wsBSchema}".pages WHERE title = $1`,
      ['Identical Tenant Title'],
    )
    assert.deepEqual(rowsInA.rows.map((r) => r.id), [pageAId])
    assert.deepEqual(rowsInB.rows.map((r) => r.id), [pageBId])

    // Verify HTTP API strict tenant isolation (no cross-workspace leakage + 403 on cross-tenant access)
    const listA = await apiJson<{ items: Array<{ id: string; title: string }> }>(
      apiHost.baseUrl,
      '/api/db/list?path=/pages',
      { token: aliceToken, workspaceId: wsA, expectedStatus: 200 },
    )
    assert.equal(listA.data.items.some((item) => item.id === pageAId), true)
    assert.equal(listA.data.items.some((item) => item.id === pageBId), false)

    const crossDenied = await apiJson(apiHost.baseUrl, '/api/db/list?path=/pages', {
      token: aliceToken,
      workspaceId: wsB,
      expectedStatus: 403,
    })
    assert.equal((crossDenied.data as { code?: string }).code, 'WORKSPACE_ACCESS_DENIED')

    // Clean up initial isolation test page in wsA so test (c) starts with a clean deterministic /pages set in wsA
    await apiJson(apiHost.baseUrl, '/api/db/delete', {
      token: aliceToken,
      workspaceId: wsA,
      body: { path: '/pages', ids: [pageAId], purge: true },
      expectedStatus: 200,
    })
  })

  test('c) Pages CRUD, tag-10 attributes, COLLATE NOCASE, json_each, tag_group_values groupPage, and hard SqliteReadPool cloud guard', async () => {
    assert.ok(apiHost)

    // Create 4 pages with mixed-case titles (specifically testing case-insensitive COLLATE NOCASE ordering:
    // 'Alpha Spec' < 'beta worker' < 'Gamma Deploy')
    const pAlpha = await apiJson(apiHost.baseUrl, '/api/db/create', {
      token: aliceToken,
      workspaceId: wsA,
      body: {
        path: '/pages',
        scope: 'workspace',
        content: {
          title: 'Alpha Spec',
          tag: {
            tags: ['tag-10'],
            values: { 'tag-10': { 类型: '功能需求', 模块: ['pg', 'redis'], '+': 350, '-': 20, 提交时间: 1735800000000 } },
          },
        },
      },
      expectedStatus: 200,
    })
    const idAlpha = extractCreatedId(pAlpha.data)

    const pBeta = await apiJson(apiHost.baseUrl, '/api/db/create', {
      token: aliceToken,
      workspaceId: wsA,
      body: {
        path: '/pages',
        scope: 'workspace',
        content: {
          title: 'beta worker',
          tag: {
            tags: ['tag-10'],
            values: { 'tag-10': { 类型: '功能需求', 模块: ['pg', 'yjs'], '+': 820, '-': 45, 提交时间: 1735810000000 } },
          },
        },
      },
      expectedStatus: 200,
    })
    const idBeta = extractCreatedId(pBeta.data)

    const pGamma = await apiJson(apiHost.baseUrl, '/api/db/create', {
      token: aliceToken,
      workspaceId: wsA,
      body: {
        path: '/pages',
        scope: 'workspace',
        content: {
          title: 'Gamma Deploy',
          tag: {
            tags: ['tag-10'],
            values: { 'tag-10': { 类型: '功能优化', 模块: ['docker'], '+': 120, '-': 10, 提交时间: 1735820000000 } },
          },
        },
      },
      expectedStatus: 200,
    })
    const idGamma = extractCreatedId(pGamma.data)

    const pScratch = await apiJson(apiHost.baseUrl, '/api/db/create', {
      token: aliceToken,
      workspaceId: wsA,
      body: {
        path: '/pages',
        scope: 'workspace',
        content: { title: 'Scratch To Delete' },
      },
      expectedStatus: 200,
    })
    const idScratch = extractCreatedId(pScratch.data)

    // Exercise read + update + soft-delete
    const readBeta = await apiJson<{ value?: { id: string; title: string }; record?: { id: string; title: string }; title?: string }>(
      apiHost.baseUrl,
      `/api/db/read?path=${encodeURIComponent(`/pages/${idBeta}`)}`,
      { token: aliceToken, workspaceId: wsA, expectedStatus: 200 },
    )
    assert.equal(readBeta.data.value?.title ?? readBeta.data.record?.title ?? readBeta.data.title, 'beta worker')

    await apiJson(apiHost.baseUrl, '/api/db/update', {
      token: aliceToken,
      workspaceId: wsA,
      body: {
        path: `/pages/${idAlpha}`,
        content: {
          emoji: '🐘',
          tag: {
            tags: ['tag-10'],
            values: { 'tag-10': { 类型: '功能需求', 模块: ['pg', 'redis'], '+': 450, '-': 25, 提交时间: 1735800000000 } },
          },
        },
      },
      expectedStatus: 200,
    })

    await apiJson(apiHost.baseUrl, '/api/db/delete', {
      token: aliceToken,
      workspaceId: wsA,
      body: { path: '/pages', ids: [idScratch] },
      expectedStatus: 200,
    })

    // 1. Sort by title ASC -> exercises `p.title COLLATE NOCASE ASC`
    const sortedByTitle = await apiJson<{ items: Array<{ id: string; title: string }>; total: number }>(
      apiHost.baseUrl,
      '/api/db/list?path=/pages&sort=title&dir=asc',
      { token: aliceToken, workspaceId: wsA, expectedStatus: 200 },
    )
    assert.equal(sortedByTitle.data.total, 3)
    assert.deepEqual(
      sortedByTitle.data.items.map((r) => r.title),
      ['Alpha Spec', 'beta worker', 'Gamma Deploy'],
    )

    // 2. Filter by tag-10 select attribute + sort by numeric `tag::tag-10::+` DESC
    const filterSelect = encodeURIComponent(JSON.stringify({ 'tag::tag-10::类型': '功能需求' }))
    const sortPlus = encodeURIComponent('tag::tag-10::+')
    const filteredNumericSorted = await apiJson<{ items: Array<{ id: string }>; total: number }>(
      apiHost.baseUrl,
      `/api/db/list?path=/pages&filter=${filterSelect}&sort=${sortPlus}&dir=desc`,
      { token: aliceToken, workspaceId: wsA, expectedStatus: 200 },
    )
    assert.equal(filteredNumericSorted.data.total, 2)
    assert.deepEqual(filteredNumericSorted.data.items.map((r) => r.id), [idBeta, idAlpha])

    // 3. Group-By on single-select (`queryPagesGroupPage`) AND multi-select (`tag_group_values` + `json_each`)
    const groupsSelect = await apiJson<{ groups: Array<{ key: string; total: number }> | null }>(
      apiHost.baseUrl,
      `/api/db/groups?path=/pages&field=${encodeURIComponent('tag::tag-10::类型')}`,
      { token: aliceToken, workspaceId: wsA, expectedStatus: 200 },
    )
    assert.ok(Array.isArray(groupsSelect.data.groups), `Expected groups array, got ${JSON.stringify(groupsSelect.data)}`)
    const selectMap = new Map(groupsSelect.data.groups!.map((g) => [g.key, g.total]))
    assert.equal(selectMap.get('功能需求'), 2)
    assert.equal(selectMap.get('功能优化'), 1)

    const groupsMulti = await apiJson<{ groups: Array<{ key: string; total: number }> | null }>(
      apiHost.baseUrl,
      `/api/db/groups?path=/pages&field=${encodeURIComponent('tag::tag-10::模块')}`,
      { token: aliceToken, workspaceId: wsA, expectedStatus: 200 },
    )
    assert.ok(Array.isArray(groupsMulti.data.groups), `Expected multi-select groups, got ${JSON.stringify(groupsMulti.data)}`)
    const multiMap = new Map(groupsMulti.data.groups!.map((g) => [g.key, g.total]))
    assert.equal(multiMap.get('pg'), 2)
    assert.equal(multiMap.get('redis'), 1)
    assert.equal(multiMap.get('yjs'), 1)
    assert.equal(multiMap.get('docker'), 1)

    // Filter by multi-select value (pushes down via materialized `tag_group_values`)
    const filterMulti = encodeURIComponent(JSON.stringify({ 'tag::tag-10::模块': 'pg' }))
    const listMulti = await apiJson<{ items: Array<{ id: string }>; total: number }>(
      apiHost.baseUrl,
      `/api/db/list?path=/pages&filter=${filterMulti}&sort=title&dir=asc`,
      { token: aliceToken, workspaceId: wsA, expectedStatus: 200 },
    )
    assert.equal(listMulti.data.total, 2)
    assert.deepEqual(listMulti.data.items.map((r) => r.id), [idAlpha, idBeta])

    // 4. Verify hard Cloud-PG-Only separation: SqliteReadPool refuses cloud mode,
    // while native async PostgresSqlDriver executes workspace queries directly against PG 16.
    const prevDbUrl = process.env.BIU_DATABASE_URL
    const prevOnline = process.env.BIU_ONLINE
    process.env.BIU_DATABASE_URL = pgUrl
    process.env.BIU_ONLINE = '1'
    try {
      assert.throws(
        () => new SqliteReadPool({ minThreads: 1, maxThreads: 2 }),
        /SQLite|PostgreSQL|cloud/i,
        'SqliteReadPool must refuse instantiation in cloud/PostgreSQL mode',
      )
    } finally {
      if (prevDbUrl === undefined) delete process.env.BIU_DATABASE_URL
      else process.env.BIU_DATABASE_URL = prevDbUrl
      if (prevOnline === undefined) delete process.env.BIU_ONLINE
      else process.env.BIU_ONLINE = prevOnline
    }

    const pgDriver = new PostgresSqlDriver(pgUrl, { max: 4 })
    try {
      const wsDriver = pgDriver.forWorkspace(wsA)
      const rows = await wsDriver.query<{ id: string; title: string }>(
        `SELECT id, title FROM pages WHERE id = ANY($1::text[]) ORDER BY lower(title) ASC`,
        [[idGamma, idBeta, idAlpha]],
      )
      assert.deepEqual(
        rows.map((r) => r.title),
        ['Alpha Spec', 'beta worker', 'Gamma Deploy'],
      )

      const one = await wsDriver.queryOne<{ cnt: number | string }>(
        `SELECT COUNT(*) AS cnt FROM tag_group_values WHERE collection = '/pages' AND field = $1 AND value = $2`,
        ['tag::tag-10::模块', 'pg'],
      )
      assert.equal(Number(one?.cnt ?? 0), 2)
    } finally {
      await pgDriver.close()
    }

    collabPage1 = idAlpha
    collabPage2 = idBeta
  })

  test('d) Editor Content & multiplexed /ws/yjs binary (BYTEA) collaboration survive cold process eviction/reload', async () => {
    assert.ok(apiHost && pgPool && collabPage1 && collabPage2)

    // 1. Seed structured EditorDoc + Markdown on two pages via POST /api/db/content
    const seedDoc1 = makeParagraphDoc([
      { id: 'blk_pg_01', text: 'Initial Postgres Paragraph 1' },
      { id: 'blk_pg_02', text: 'Initial Postgres Paragraph 2' },
    ])
    const seedDoc2 = makeParagraphDoc([{ id: 'blk_pg_20', text: 'Second Multiplexed Page' }])

    await apiJson(apiHost.baseUrl, '/api/db/content', {
      token: aliceToken,
      workspaceId: wsA,
      body: {
        path: `/pages/${collabPage1}`,
        value: 'Initial Postgres Paragraph 1\n\nInitial Postgres Paragraph 2',
        doc: seedDoc1,
      },
      expectedStatus: 200,
    })
    await apiJson(apiHost.baseUrl, '/api/db/content', {
      token: aliceToken,
      workspaceId: wsA,
      body: {
        path: `/pages/${collabPage2}`,
        value: 'Second Multiplexed Page',
        doc: seedDoc2,
      },
      expectedStatus: 200,
    })

    // 2. Open two real multiplexed `/ws/yjs` WebSocket clients against cloud-api
    const wsUrl = `ws://127.0.0.1:${apiHost.port}/ws/yjs?token=${encodeURIComponent(aliceToken)}&workspaceId=${encodeURIComponent(wsA)}`
    const client1 = await LiveYjsWsClient.connect(wsUrl)
    const client2 = await LiveYjsWsClient.connect(wsUrl)
    const ydoc1A = new Y.Doc({ gc: true })
    const ydoc1B = new Y.Doc({ gc: true })
    const ydoc2A = new Y.Doc({ gc: true })

    try {
      const docPath1 = `/pages/${collabPage1}`
      const docPath2 = `/pages/${collabPage2}`

      client1.sendFrame({
        type: YJS_WIRE_MSG.SUBSCRIBE,
        docPath: docPath1,
        stateVector: Y.encodeStateVector(ydoc1A),
      })
      client1.sendFrame({
        type: YJS_WIRE_MSG.SUBSCRIBE,
        docPath: docPath2,
        stateVector: Y.encodeStateVector(ydoc1B),
      })
      client2.sendFrame({
        type: YJS_WIRE_MSG.SUBSCRIBE,
        docPath: docPath1,
        stateVector: Y.encodeStateVector(ydoc2A),
      })

      const sub1A = (await client1.waitForFrame(
        (f) => f.type === YJS_WIRE_MSG.SUBSCRIBED && f.docPath === docPath1,
      )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SUBSCRIBED }>
      const sub1B = (await client1.waitForFrame(
        (f) => f.type === YJS_WIRE_MSG.SUBSCRIBED && f.docPath === docPath2,
      )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SUBSCRIBED }>
      const sub2A = (await client2.waitForFrame(
        (f) => f.type === YJS_WIRE_MSG.SUBSCRIBED && f.docPath === docPath1,
      )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SUBSCRIBED }>

      assert.equal(sub1A.writable, true)
      assert.equal(sub1B.writable, true)
      Y.applyUpdate(ydoc1A, sub1A.diffUpdate)
      Y.applyUpdate(ydoc1B, sub1B.diffUpdate)
      Y.applyUpdate(ydoc2A, sub2A.diffUpdate)

      assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(ydoc1A)), [
        'Initial Postgres Paragraph 1',
        'Initial Postgres Paragraph 2',
      ])
      assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(ydoc1B)), ['Second Multiplexed Page'])

      // Apply collaborative Yjs update from client1 -> verify SYNC_ACK + live relay to client2
      const edit1 = reconcileEditorDocIntoYDoc(
        ydoc1A,
        makeParagraphDoc([
          { id: 'blk_pg_01', text: 'Edited via Yjs BYTEA Client 1' },
          { id: 'blk_pg_02', text: 'Initial Postgres Paragraph 2' },
        ]),
        'local',
      )
      assert.ok(edit1.changed && edit1.update && edit1.update.byteLength > 0)

      const c1Idx = client1.received.length
      const c2Idx = client2.received.length
      client1.sendFrame({
        type: YJS_WIRE_MSG.SYNC_UPDATE,
        docPath: docPath1,
        update: edit1.update,
      })

      const ack1 = (await client1.waitForFrame(
        (f) => f.type === YJS_WIRE_MSG.SYNC_ACK && f.docPath === docPath1,
        { fromIndex: c1Idx },
      )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SYNC_ACK }>
      assert.ok(ack1.headSeq >= 1)

      const relayTo2 = (await client2.waitForFrame(
        (f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE && f.docPath === docPath1,
        { fromIndex: c2Idx },
      )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SYNC_UPDATE }>
      Y.applyUpdate(ydoc2A, relayTo2.update)

      // Apply second collaborative edit from client2 back to client1
      const edit2 = reconcileEditorDocIntoYDoc(
        ydoc2A,
        makeParagraphDoc([
          { id: 'blk_pg_01', text: 'Edited via Yjs BYTEA Client 1' },
          { id: 'blk_pg_02', text: 'Co-Edited by Client 2 on Postgres 16' },
          { id: 'blk_pg_03', text: 'Appended Paragraph 3 Surviving Eviction' },
        ]),
        'local',
      )
      assert.ok(edit2.changed && edit2.update && edit2.update.byteLength > 0)

      const c1Idx2 = client1.received.length
      const c2Idx2 = client2.received.length
      client2.sendFrame({
        type: YJS_WIRE_MSG.SYNC_UPDATE,
        docPath: docPath1,
        update: edit2.update,
      })

      await client2.waitForFrame(
        (f) => f.type === YJS_WIRE_MSG.SYNC_ACK && f.docPath === docPath1,
        { fromIndex: c2Idx2 },
      )
      const relayTo1 = (await client1.waitForFrame(
        (f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE && f.docPath === docPath1,
        { fromIndex: c1Idx2 },
      )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SYNC_UPDATE }>
      Y.applyUpdate(ydoc1A, relayTo1.update)

      assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(ydoc1A)), [
        'Edited via Yjs BYTEA Client 1',
        'Co-Edited by Client 2 on Postgres 16',
        'Appended Paragraph 3 Surviving Eviction',
      ])

      // Allow debounced room projection to flush to editor_content / editor_blocks
      await new Promise((r) => setTimeout(r, 500))
    } finally {
      ydoc1A.destroy()
      ydoc1B.destroy()
      ydoc2A.destroy()
      await client1.close()
      await client2.close()
    }

    // 3. Query PostgreSQL directly to assert BYTEA persistence in editor_yjs_snapshots & editor_yjs_updates
    const wsASchema = pgWorkspaceSchemaName(wsA)

    const snapRows = await pgPool.query<{
      bytes: number
      col_type: string
      head_seq: string | number
    }>(
      `SELECT octet_length(snapshot_blob) AS bytes, pg_typeof(snapshot_blob)::text AS col_type, head_seq
       FROM "${wsASchema}".editor_yjs_snapshots
       WHERE collection = '/pages' AND record_id = $1`,
      [collabPage1],
    )
    assert.equal(snapRows.rows.length, 1, 'Expected editor_yjs_snapshots row in Postgres')
    assert.equal(snapRows.rows[0]!.col_type, 'bytea')
    assert.ok(Number(snapRows.rows[0]!.bytes) > 0, 'Expected non-empty BYTEA snapshot_blob')

    const updateRows = await pgPool.query<{
      doc_seq: string | number
      bytes: number
      col_type: string
    }>(
      `SELECT doc_seq, octet_length(update_blob) AS bytes, pg_typeof(update_blob)::text AS col_type
       FROM "${wsASchema}".editor_yjs_updates
       WHERE collection = '/pages' AND record_id = $1
       ORDER BY doc_seq ASC`,
      [collabPage1],
    )
    assert.ok(updateRows.rows.length >= 2, `Expected >=2 editor_yjs_updates rows, got ${updateRows.rows.length}`)
    for (const row of updateRows.rows) {
      assert.equal(row.col_type, 'bytea')
      assert.ok(Number(row.bytes) > 0)
    }

    // 4. Restart cloud-api process completely (cold room eviction!) and reload Yjs + EditorDoc from PostgreSQL
    await apiHost.stop()
    apiHost = await spawnBiuHost({
      profile: 'cloud-api',
      biuHome,
      pgUrl,
      redisUrl,
    })

    const contentAfterReload = await apiJson<{
      value: string
      doc: EditorDoc
      yjsSnapshot?: string
      yjsHeadSeq?: number
    }>(
      apiHost.baseUrl,
      `/api/db/content?path=${encodeURIComponent(`/pages/${collabPage1}`)}&includeYjs=1`,
      { token: aliceToken, workspaceId: wsA, expectedStatus: 200 },
    )
    assert.deepEqual(extractParagraphTexts(contentAfterReload.data.doc), [
      'Edited via Yjs BYTEA Client 1',
      'Co-Edited by Client 2 on Postgres 16',
      'Appended Paragraph 3 Surviving Eviction',
    ])
    assert.ok(contentAfterReload.data.yjsSnapshot, 'Expected base64 yjsSnapshot from includeYjs=1')
    assert.ok(Number(contentAfterReload.data.yjsHeadSeq) >= 2)

    const verifySnapDoc = new Y.Doc({ gc: true })
    const wsClientReloaded = await LiveYjsWsClient.connect(
      `ws://127.0.0.1:${apiHost.port}/ws/yjs?token=${encodeURIComponent(aliceToken)}&workspaceId=${encodeURIComponent(wsA)}`,
    )
    const wsReloadDoc = new Y.Doc({ gc: true })
    try {
      const snapBytes = base64ToUint8(contentAfterReload.data.yjsSnapshot!)
      assert.ok(snapBytes && snapBytes.byteLength > 0, 'Expected valid base64 Yjs snapshot bytes')
      Y.applyUpdate(verifySnapDoc, snapBytes)
      assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(verifySnapDoc)), [
        'Edited via Yjs BYTEA Client 1',
        'Co-Edited by Client 2 on Postgres 16',
        'Appended Paragraph 3 Surviving Eviction',
      ])

      wsClientReloaded.sendFrame({
        type: YJS_WIRE_MSG.SUBSCRIBE,
        docPath: `/pages/${collabPage1}`,
        stateVector: Y.encodeStateVector(wsReloadDoc),
      })
      const subReloaded = (await wsClientReloaded.waitForFrame(
        (f) => f.type === YJS_WIRE_MSG.SUBSCRIBED && f.docPath === `/pages/${collabPage1}`,
      )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SUBSCRIBED }>
      Y.applyUpdate(wsReloadDoc, subReloaded.diffUpdate)
      assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(wsReloadDoc)), [
        'Edited via Yjs BYTEA Client 1',
        'Co-Edited by Client 2 on Postgres 16',
        'Appended Paragraph 3 Surviving Eviction',
      ])
    } finally {
      verifySnapDoc.destroy()
      wsReloadDoc.destroy()
      await wsClientReloaded.close()
    }
  })

  test('e) Channels (messages & reactions) and /agents sessions (distributed Redis worker -> Postgres events schema)', async () => {
    assert.ok(apiHost && pgPool)

    // 1. Create channel, post messages, toggle reactions, and read back
    const createdCh = await apiJson<{ channel?: { id: string; name: string }; id?: string }>(
      apiHost.baseUrl,
      '/api/channels',
      {
        token: aliceToken,
        workspaceId: wsA,
        body: { name: 'pg-release-room', topic: 'PostgreSQL 16 + Redis E2E' },
        expectedStatus: 200,
      },
    )
    const channelId = createdCh.data.channel?.id ?? createdCh.data.id
    assert.ok(channelId, `Expected channel id, got ${JSON.stringify(createdCh.data)}`)

    const msg1Res = await apiJson<{ message?: { id: string; seq: number; text: string }; id?: string }>(
      apiHost.baseUrl,
      `/api/channels/${encodeURIComponent(channelId)}/messages`,
      {
        token: aliceToken,
        workspaceId: wsA,
        body: { text: 'First message persisted in PostgreSQL channel_messages!' },
        expectedStatus: 200,
      },
    )
    const msg1Id = msg1Res.data.message?.id ?? msg1Res.data.id
    assert.ok(msg1Id, `Expected message id, got ${JSON.stringify(msg1Res.data)}`)

    await apiJson(
      apiHost.baseUrl,
      `/api/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(msg1Id)}/reactions`,
      {
        token: aliceToken,
        workspaceId: wsA,
        body: { emoji: '🚀' },
        expectedStatus: 200,
      },
    )

    const detail = await apiJson<{
      channel: { id: string; name: string }
      messages: Array<{
        id: string
        text: string
        reactions?: Array<{ emoji: string; count?: number; accountIds?: string[] }>
      }>
    }>(apiHost.baseUrl, `/api/channels/${encodeURIComponent(channelId)}`, {
      token: aliceToken,
      workspaceId: wsA,
      expectedStatus: 200,
    })
    assert.equal(detail.data.channel.name, 'pg-release-room')
    const foundMsg = detail.data.messages.find((m) => m.id === msg1Id)
    assert.ok(foundMsg, 'Expected posted channel message in channel detail')
    assert.equal(foundMsg.text, 'First message persisted in PostgreSQL channel_messages!')
    assert.equal(
      foundMsg.reactions?.some((r) => r.emoji === '🚀'),
      true,
      `Expected 🚀 reaction on message, got ${JSON.stringify(foundMsg.reactions)}`,
    )

    // Also exercise channel search fallback (non-FTS5 LIKE/ILIKE query in PostgreSQL)
    const searchHits = await apiJson<{ hits: Array<{ messageId?: string; id?: string; text?: string }> }>(
      apiHost.baseUrl,
      `/api/channels/search?q=${encodeURIComponent('PostgreSQL')}&channelId=${encodeURIComponent(channelId)}`,
      { token: aliceToken, workspaceId: wsA, expectedStatus: 200 },
    )
    assert.ok(searchHits.data.hits.length >= 1, 'Expected channel search hit on PostgreSQL')

    // 2. Create an /agents session, execute a turn via Redis dispatch -> cloud-worker -> Postgres events schema
    const createdSession = await apiJson<{ id: string; version: number }>(apiHost.baseUrl, '/api/agents', {
      token: aliceToken,
      workspaceId: wsA,
      body: { title: 'Postgres Events Verification Agent' },
      expectedStatus: 201,
    })
    const sessionId = createdSession.data.id
    assert.ok(sessionId)

    const promptText = 'Hello Postgres events schema!'
    const turnRes = await apiJson<{ sessionId: string; text: string }>(
      apiHost.baseUrl,
      `/api/agents/${encodeURIComponent(sessionId)}/messages`,
      {
        token: aliceToken,
        workspaceId: wsA,
        body: { text: promptText, wait: true },
        expectedStatus: 200,
      },
    )
    assert.equal(turnRes.data.sessionId, sessionId)
    assert.match(turnRes.data.text, /Hello Postgres events schema!/)

    const sessionPayload = await apiJson<{
      id: string
      totalEvents: number
      events: Array<{ seq: number; type: string; text?: string }>
    }>(apiHost.baseUrl, `/api/agents/${encodeURIComponent(sessionId)}?turns=all`, {
      token: aliceToken,
      workspaceId: wsA,
      expectedStatus: 200,
    })
    assert.equal(sessionPayload.data.id, sessionId)
    assert.ok(sessionPayload.data.events.some((e) => e.type === 'turn/start'))
    assert.ok(sessionPayload.data.events.some((e) => e.type === 'user/message' && e.text === promptText))
    assert.ok(
      sessionPayload.data.events.some(
        (e) => e.type === 'assistant/message' && String(e.text ?? '').includes(promptText),
      ),
    )
    assert.ok(sessionPayload.data.events.some((e) => e.type === 'turn/end'))

    // Verify incremental delta read (`afterSeq=0`)
    const deltaPayload = await apiJson<{
      incremental: boolean
      events: Array<{ seq: number; type: string }>
    }>(apiHost.baseUrl, `/api/agents/${encodeURIComponent(sessionId)}?afterSeq=0`, {
      token: aliceToken,
      workspaceId: wsA,
      expectedStatus: 200,
    })
    assert.equal(deltaPayload.data.incremental, true)
    assert.ok(deltaPayload.data.events.length >= 2)

    // Verify directly in PostgreSQL that events landed in the dedicated workspace events schema
    const wsAEventsSchema = pgWorkspaceEventsSchemaName(wsA)
    const wsEventsCntRes = await pgPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM "${wsAEventsSchema}".events WHERE session_id = $1`,
      [sessionId],
    )
    const foundEventsInPg = Number(wsEventsCntRes.rows[0]?.cnt ?? 0)
    assert.ok(
      foundEventsInPg >= 4,
      `Expected >=4 persisted session events in "${wsAEventsSchema}".events, found ${foundEventsInPg}`,
    )
  })

  test('a) Zero SQLite files exist anywhere under BIU_HOME after full multi-workspace cloud workload', () => {
    const sqliteFiles = collectSqliteFilesRecursively(biuHome)
    assert.deepEqual(
      sqliteFiles,
      [],
      `Expected ZERO .sqlite files under BIU_HOME (${biuHome}), but found:\n${sqliteFiles.join('\n')}`,
    )
  })
})
