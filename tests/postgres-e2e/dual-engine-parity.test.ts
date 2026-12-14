// @vitest-environment node
import assert from 'node:assert/strict'
import { execFileSync, fork, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import { WebSocket } from 'ws'
import * as Y from 'yjs'
import { afterAll, beforeAll, describe, test } from 'vitest'
import { writeEditorContentAsync } from '@biu/host-storage/editor-content'
import { PostgresSqlDriver } from '@biu/host-drivers-cloud/pg-driver'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { reconcileEditorDocIntoYDoc, yDocToEditorDoc } from '@biu/host-storage/yjs-doc-codec'
import {
  appendYjsUpdateAsync,
  ensureYjsGenesisAsync,
  loadYjsDocStateAsync,
} from '@biu/host-storage/yjs-storage'
import type { EditorDoc } from '@biu/type-file-system/editor-doc'
import {
  YJS_WIRE_MSG,
  base64ToUint8,
  decodeYjsWireFrame,
  encodeYjsWireFrame,
  type YjsWireFrame,
} from '@biu/type-file-system/yjs-wire'

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const QA_HOST_LAUNCHER = resolve(fileURLToPath(new URL('./qa-host-launcher.ts', import.meta.url)))
const DOCKER_PATH_ENV = {
  ...process.env,
  // Put /usr/local/bin at the END so Node v22.18 stays first in PATH
  PATH: `${process.env.PATH ?? ''}:/usr/local/bin:/opt/homebrew/bin`,
}

function resolveDockerBin(): string | null {
  if (process.env.BIU_SKIP_DOCKER_E2E === '1') return null
  for (const bin of ['/usr/local/bin/docker', 'docker']) {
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
const CAN_RUN_PG = Boolean(EXPLICIT_PG_URL || DOCKER_BIN)

function collectSqliteFilesRecursively(rootDir: string): string[] {
  const hits: string[] = []
  if (!existsSync(rootDir)) return hits
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (/\.sqlite(?:-wal|-shm|-journal)?$/i.test(entry.name)) hits.push(full)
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

interface SpawnedQaHost {
  child: ChildProcess
  port: number
  baseUrl: string
  logs: string[]
  stop: () => Promise<void>
}

function buildQaHostEnv(opts: {
  online: '0' | '1'
  profile: 'desktop' | 'all' | 'cloud-api' | 'cloud-worker'
  biuHome: string
  pgUrl?: string
  redisUrl?: string
  extraEnv?: Record<string, string>
}): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(childEnv)) {
    if (key === 'VITEST' || key.startsWith('VITEST_')) {
      delete childEnv[key]
    }
  }
  delete childEnv.BIU_DATABASE_URL
  delete childEnv.DATABASE_URL
  delete childEnv.BIU_REDIS_URL
  delete childEnv.REDIS_URL
  delete childEnv.BIU_DEPLOYMENT_MODE

  Object.assign(childEnv, {
    NODE_ENV: 'production',
    BIU_ONLINE: opts.online,
    BIU_PROFILE: opts.profile,
    ...(opts.pgUrl ? { BIU_DATABASE_URL: opts.pgUrl } : {}),
    ...(opts.redisUrl ? { BIU_REDIS_URL: opts.redisUrl } : {}),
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
  return childEnv
}

async function spawnQaBiuHost(opts: {
  online: '0' | '1'
  profile: 'desktop' | 'all' | 'cloud-api' | 'cloud-worker'
  biuHome: string
  pgUrl?: string
  redisUrl?: string
  extraEnv?: Record<string, string>
}): Promise<SpawnedQaHost> {
  const tsxCli = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
  const childEnv = buildQaHostEnv(opts)

  const logs: string[] = []
  const child = fork(tsxCli, [QA_HOST_LAUNCHER], {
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
          `Timed out waiting for BIU QA host (${opts.profile}) IPC ready.\nRecent logs:\n${logs.slice(-40).join('\n')}`,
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
          `BIU QA host (${opts.profile}) exited prematurely (code=${code}, signal=${signal}).\nLogs:\n${logs.join('\n')}`,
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
  const headers: Record<string, string> = { accept: 'application/json' }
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

interface ParityEngineResult {
  dialect: 'sqlite' | 'postgres'
  topology: string
  healthOk: boolean
  readyOk: boolean
  // Auth & multi-workspace isolation
  badLoginStatus: number
  badLoginCode: string | null
  meEmail: string
  workspaceNames: string[]
  crossTenantStatus: number
  crossTenantCode: string | null
  crossTagStatus: number
  tenantIsolationPass: boolean
  // Pages + Tags + Groups
  sortedTitles: string[]
  filteredNumericTitles: string[]
  selectGroups: Record<string, number>
  multiSelectGroups: Record<string, number>
  multiFilteredTitles: string[]
  // Editor content + Yjs
  editorContentTexts: string[]
  yjsAfterReloadTexts: string[]
  yjsWsReloadTexts: string[]
  // Channels + Notices + Agent sessions
  channelName: string
  channelMessageTexts: string[]
  channelReactionEmojis: string[]
  channelSearchHitCount: number
  noticesListStatus: number
  noticesReadAllStatus: number
  noticesClearStatus: number
  sessionReplyContainsPrompt: boolean
  sessionEventTypes: string[]
  sessionDeltaIncremental: boolean
  // Cold paths (Stage 2 migrated)
  activationEnabled: boolean
  activationPersistedAfterRestart: boolean
  skillTitle: string
  skillContentPersistedAfterRestart: string
  mcpServerPresentBeforeRestart: boolean
  mcpServerPersistedAfterRestart: boolean
  mcpServerUrlAfterRestart: string
  assetGcPreviewOk: boolean
  assetGcRunOk: boolean
  assetGcCandidatesOk: boolean
  sqlExplainOk: boolean
  sqlExplainHasPlan: boolean
  sqliteFilesFound: string[]
}

async function runFullParityWorkload(opts: {
  engine: 'sqlite' | 'postgres'
  pgUrl?: string
  redisUrl?: string
}): Promise<ParityEngineResult> {
  const biuHome = mkdtempSync(join(tmpdir(), `biu-parity-${opts.engine}-`))
  const isCloud = opts.engine === 'postgres'
  const extraEnv: Record<string, string> = {
    BIU_SUPER_ADMIN_EMAIL: 'ops-admin@parity.biu.local',
    BIU_SUPER_ADMIN_PASSWORD: 'OpsAdminStrongPassword!9',
  }
  let apiHost: SpawnedQaHost | null = null
  let workerHost: SpawnedQaHost | null = null

  try {
    apiHost = await spawnQaBiuHost({
      online: isCloud ? '1' : '0',
      profile: isCloud ? 'cloud-api' : 'desktop',
      biuHome,
      pgUrl: opts.pgUrl,
      redisUrl: opts.redisUrl,
      extraEnv,
    })
    if (isCloud && opts.redisUrl) {
      workerHost = await spawnQaBiuHost({
        online: '1',
        profile: 'cloud-worker',
        biuHome,
        pgUrl: opts.pgUrl,
        redisUrl: opts.redisUrl,
        extraEnv,
      })
    }

    // Phase 1: Health & readiness
    const h = await apiJson<Record<string, unknown>>(apiHost.baseUrl, '/healthz', { expectedStatus: 200 })
    const sqlInfo = (h.data.sql ?? (h.data.checks as Record<string, unknown> | undefined)?.sql) as
      | Record<string, unknown>
      | undefined
    assert.equal(h.data.dialect ?? sqlInfo?.dialect, opts.engine)
    const topology = String(h.data.topology ?? '')
    assert.equal(topology, isCloud ? 'cloud-split' : 'desktop')
    const r = await apiJson<Record<string, unknown>>(apiHost.baseUrl, '/readyz', { expectedStatus: 200 })
    const healthOk = Boolean(h.data.ok)
    const readyOk = Boolean(r.data.ok && r.data.ready)

    // Phase 2: Auth (register, login, bad password, me) + multi-workspace isolation
    const regAlice = await apiJson<{ id: string; token: string }>(apiHost.baseUrl, '/api/account/register', {
      body: { email: 'alice@parity.biu.local', password: 'AliceStrongPassword!1', name: 'Alice' },
      expectedStatus: 201,
    })
    const regBob = await apiJson<{ id: string; token: string }>(apiHost.baseUrl, '/api/account/register', {
      body: { email: 'bob@parity.biu.local', password: 'BobStrongPassword!2', name: 'Bob' },
      expectedStatus: 201,
    })

    const loginAlice = await apiJson<{ token: string }>(apiHost.baseUrl, '/api/account/login', {
      body: { email: 'alice@parity.biu.local', password: 'AliceStrongPassword!1' },
      expectedStatus: 200,
    })
    const aliceToken = loginAlice.data.token || regAlice.data.token
    const bobToken = regBob.data.token

    const badLogin = await apiJson<{ code?: string }>(apiHost.baseUrl, '/api/account/login', {
      body: { email: 'alice@parity.biu.local', password: 'WrongPassword!' },
      expectedStatus: 401,
    })

    const meRes = await apiJson<{ email?: string; account?: { email?: string } }>(
      apiHost.baseUrl,
      '/api/account/me',
      { token: aliceToken, expectedStatus: 200 },
    )
    const meEmail = meRes.data.email ?? meRes.data.account?.email ?? ''

    const createdWsA = await apiJson<{ id: string; name: string }>(apiHost.baseUrl, '/api/account/workspaces', {
      token: aliceToken,
      body: { name: 'wsA-parity' },
      expectedStatus: 201,
    })
    const createdWsB = await apiJson<{ id: string; name: string }>(apiHost.baseUrl, '/api/account/workspaces', {
      token: bobToken,
      body: { name: 'wsB-parity' },
      expectedStatus: 201,
    })
    const wsA = createdWsA.data.id
    const wsB = createdWsB.data.id

    const wsList = await apiJson<{ workspaces?: Array<{ name: string }> } | Array<{ name: string }>>(
      apiHost.baseUrl,
      '/api/account/workspaces',
      { token: aliceToken, expectedStatus: 200 },
    )
    const rawWsArr = Array.isArray(wsList.data) ? wsList.data : (wsList.data.workspaces ?? [])
    const workspaceNames = rawWsArr.map((w) => w.name).sort()

    const crossDenied = await apiJson<{ code?: string }>(apiHost.baseUrl, '/api/db/list?path=/pages', {
      token: aliceToken,
      workspaceId: wsB,
      expectedStatus: 403,
    })

    const reqAuth = { token: aliceToken, workspaceId: wsA }

    // Phase 3: Pages CRUD, tags, isolation, sorting, filtering, groupPage
    const tagFields = [
      { key: '类型', label: '类型', type: 'select', enum: ['功能需求', '缺陷修复', '功能优化', '重构'] },
      { key: '模块', label: '模块', type: 'multi-select', enum: ['pg', 'redis', 'docker', 'yjs'] },
      { key: '+', label: '+', type: 'number' },
      { key: '-', label: '-', type: 'number' },
      { key: '提交时间', label: '提交时间', type: 'datetime' },
    ]

    await apiJson(apiHost.baseUrl, '/api/db/tags', {
      ...reqAuth,
      body: { tags: [{ id: 'tag-10', label: '代码提交', fields: tagFields }] },
      expectedStatus: 200,
    })

    const crossTag = await apiJson(apiHost.baseUrl, '/api/db/tags', {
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

    const pageIsoA = await apiJson(apiHost.baseUrl, '/api/db/create', {
      ...reqAuth,
      body: { path: '/pages', scope: 'workspace', content: { title: 'Tenant Isolation Page' } },
      expectedStatus: 200,
    })
    const idIsoA = extractCreatedId(pageIsoA.data)
    const pageIsoB = await apiJson(apiHost.baseUrl, '/api/db/create', {
      token: bobToken,
      workspaceId: wsB,
      body: { path: '/pages', scope: 'workspace', content: { title: 'Tenant Isolation Page' } },
      expectedStatus: 200,
    })
    const idIsoB = extractCreatedId(pageIsoB.data)

    const listIsoA = await apiJson<{ items: Array<{ id: string }> }>(
      apiHost.baseUrl,
      '/api/db/list?path=/pages',
      { ...reqAuth, expectedStatus: 200 },
    )
    const tenantIsolationPass =
      listIsoA.data.items.some((r) => r.id === idIsoA) && !listIsoA.data.items.some((r) => r.id === idIsoB)

    await apiJson(apiHost.baseUrl, '/api/db/delete', {
      ...reqAuth,
      body: { path: '/pages', ids: [idIsoA], purge: true },
      expectedStatus: 200,
    })

    const pAlpha = await apiJson(apiHost.baseUrl, '/api/db/create', {
      ...reqAuth,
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
      ...reqAuth,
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
      ...reqAuth,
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
    extractCreatedId(pGamma.data)

    const pScratch = await apiJson(apiHost.baseUrl, '/api/db/create', {
      ...reqAuth,
      body: { path: '/pages', scope: 'workspace', content: { title: 'Scratch Delete' } },
      expectedStatus: 200,
    })
    const idScratch = extractCreatedId(pScratch.data)

    await apiJson(apiHost.baseUrl, `/api/db/read?path=${encodeURIComponent(`/pages/${idBeta}`)}`, {
      ...reqAuth,
      expectedStatus: 200,
    })

    await apiJson(apiHost.baseUrl, '/api/db/update', {
      ...reqAuth,
      body: {
        path: `/pages/${idAlpha}`,
        content: {
          emoji: '⚡',
          tag: {
            tags: ['tag-10'],
            values: { 'tag-10': { 类型: '功能需求', 模块: ['pg', 'redis'], '+': 450, '-': 25, 提交时间: 1735800000000 } },
          },
        },
      },
      expectedStatus: 200,
    })

    await apiJson(apiHost.baseUrl, '/api/db/delete', {
      ...reqAuth,
      body: { path: '/pages', ids: [idScratch] },
      expectedStatus: 200,
    })

    const sortedByTitle = await apiJson<{ items: Array<{ id: string; title: string }> }>(
      apiHost.baseUrl,
      '/api/db/list?path=/pages&sort=title&dir=asc',
      { ...reqAuth, expectedStatus: 200 },
    )

    const filterSelect = encodeURIComponent(JSON.stringify({ 'tag::tag-10::类型': '功能需求' }))
    const sortPlus = encodeURIComponent('tag::tag-10::+')
    const filteredNumeric = await apiJson<{ items: Array<{ id: string; title: string }> }>(
      apiHost.baseUrl,
      `/api/db/list?path=/pages&filter=${filterSelect}&sort=${sortPlus}&dir=desc`,
      { ...reqAuth, expectedStatus: 200 },
    )

    const groupsSelect = await apiJson<{ groups: Array<{ key: string; total: number }> }>(
      apiHost.baseUrl,
      `/api/db/groups?path=/pages&field=${encodeURIComponent('tag::tag-10::类型')}`,
      { ...reqAuth, expectedStatus: 200 },
    )
    const selectGroups = Object.fromEntries(
      (groupsSelect.data.groups ?? []).map((g) => [g.key, g.total]).sort(([a], [b]) => a.localeCompare(b)),
    )

    const groupsMulti = await apiJson<{ groups: Array<{ key: string; total: number }> }>(
      apiHost.baseUrl,
      `/api/db/groups?path=/pages&field=${encodeURIComponent('tag::tag-10::模块')}`,
      { ...reqAuth, expectedStatus: 200 },
    )
    const multiSelectGroups = Object.fromEntries(
      (groupsMulti.data.groups ?? []).map((g) => [g.key, g.total]).sort(([a], [b]) => a.localeCompare(b)),
    )

    const filterMulti = encodeURIComponent(JSON.stringify({ 'tag::tag-10::模块': 'pg' }))
    const listMulti = await apiJson<{ items: Array<{ title: string }> }>(
      apiHost.baseUrl,
      `/api/db/list?path=/pages&filter=${filterMulti}&sort=title&dir=asc`,
      { ...reqAuth, expectedStatus: 200 },
    )

    // Phase 4: db_content write/read (blocks + refs + mentions)
    const seedDoc1 = makeParagraphDoc([
      { id: 'blk_parity_01', text: `Dual-Engine Paragraph 1 referencing /pages/${idBeta}` },
      { id: 'blk_parity_02', text: 'Dual-Engine Paragraph 2 mentioning @alice' },
    ])
    const seedDoc2 = makeParagraphDoc([{ id: 'blk_parity_20', text: 'Second Multiplexed Parity Page' }])

    await apiJson(apiHost.baseUrl, '/api/db/content', {
      ...reqAuth,
      body: {
        path: `/pages/${idAlpha}`,
        value: `Dual-Engine Paragraph 1 referencing /pages/${idBeta}\n\nDual-Engine Paragraph 2 mentioning @alice`,
        doc: seedDoc1,
      },
      expectedStatus: 200,
    })
    await apiJson(apiHost.baseUrl, '/api/db/content', {
      ...reqAuth,
      body: {
        path: `/pages/${idBeta}`,
        value: 'Second Multiplexed Parity Page',
        doc: seedDoc2,
      },
      expectedStatus: 200,
    })

    const readBack = await apiJson<{ doc: EditorDoc }>(
      apiHost.baseUrl,
      `/api/db/content?path=${encodeURIComponent(`/pages/${idAlpha}`)}`,
      { ...reqAuth, expectedStatus: 200 },
    )
    const editorContentTexts = extractParagraphTexts(readBack.data.doc).map((line) =>
      line.replaceAll(idBeta, '<BETA_ID>'),
    )

    // Phase 5: Multiplexed /ws/yjs collab update
    const wsQuery = new URLSearchParams()
    if (aliceToken) wsQuery.set('token', aliceToken)
    if (wsA) wsQuery.set('workspaceId', wsA)
    const buildYjsWsUrl = (port: number) =>
      `ws://127.0.0.1:${port}/ws/yjs${wsQuery.toString() ? `?${wsQuery.toString()}` : ''}`

    const docPath1 = `/pages/${idAlpha}`
    const docPath2 = `/pages/${idBeta}`
    {
      const wsUrl = buildYjsWsUrl(apiHost.port)
      const client1 = await LiveYjsWsClient.connect(wsUrl)
      const client2 = await LiveYjsWsClient.connect(wsUrl)
      const ydoc1A = new Y.Doc({ gc: true })
      const ydoc1B = new Y.Doc({ gc: true })
      const ydoc2A = new Y.Doc({ gc: true })

      try {
        client1.sendFrame({ type: YJS_WIRE_MSG.SUBSCRIBE, docPath: docPath1, stateVector: Y.encodeStateVector(ydoc1A) })
        client1.sendFrame({ type: YJS_WIRE_MSG.SUBSCRIBE, docPath: docPath2, stateVector: Y.encodeStateVector(ydoc1B) })
        client2.sendFrame({ type: YJS_WIRE_MSG.SUBSCRIBE, docPath: docPath1, stateVector: Y.encodeStateVector(ydoc2A) })

        const sub1A = (await client1.waitForFrame(
          (f) => f.type === YJS_WIRE_MSG.SUBSCRIBED && f.docPath === docPath1,
        )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SUBSCRIBED }>
        const sub1B = (await client1.waitForFrame(
          (f) => f.type === YJS_WIRE_MSG.SUBSCRIBED && f.docPath === docPath2,
        )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SUBSCRIBED }>
        const sub2A = (await client2.waitForFrame(
          (f) => f.type === YJS_WIRE_MSG.SUBSCRIBED && f.docPath === docPath1,
        )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SUBSCRIBED }>

        Y.applyUpdate(ydoc1A, sub1A.diffUpdate)
        Y.applyUpdate(ydoc1B, sub1B.diffUpdate)
        Y.applyUpdate(ydoc2A, sub2A.diffUpdate)

        const edit1 = reconcileEditorDocIntoYDoc(
          ydoc1A,
          makeParagraphDoc([
            { id: 'blk_parity_01', text: 'Collab Edit From Client 1' },
            { id: 'blk_parity_02', text: 'Dual-Engine Paragraph 2 mentioning @alice' },
          ]),
          'local',
        )
        assert.ok(edit1.changed && edit1.update)
        const c1Idx = client1.received.length
        const c2Idx = client2.received.length
        client1.sendFrame({ type: YJS_WIRE_MSG.SYNC_UPDATE, docPath: docPath1, update: edit1.update })
        await client1.waitForFrame((f) => f.type === YJS_WIRE_MSG.SYNC_ACK && f.docPath === docPath1, {
          fromIndex: c1Idx,
        })
        const relayTo2 = (await client2.waitForFrame(
          (f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE && f.docPath === docPath1,
          { fromIndex: c2Idx },
        )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SYNC_UPDATE }>
        Y.applyUpdate(ydoc2A, relayTo2.update)

        const edit2 = reconcileEditorDocIntoYDoc(
          ydoc2A,
          makeParagraphDoc([
            { id: 'blk_parity_01', text: 'Collab Edit From Client 1' },
            { id: 'blk_parity_02', text: 'Co-Edited By Client 2' },
            { id: 'blk_parity_03', text: 'Third Paragraph Persisted Across Cold Restart' },
          ]),
          'local',
        )
        assert.ok(edit2.changed && edit2.update)
        const c1Idx2 = client1.received.length
        const c2Idx2 = client2.received.length
        client2.sendFrame({ type: YJS_WIRE_MSG.SYNC_UPDATE, docPath: docPath1, update: edit2.update })
        await client2.waitForFrame((f) => f.type === YJS_WIRE_MSG.SYNC_ACK && f.docPath === docPath1, {
          fromIndex: c2Idx2,
        })
        const relayTo1 = (await client1.waitForFrame(
          (f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE && f.docPath === docPath1,
          { fromIndex: c1Idx2 },
        )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SYNC_UPDATE }>
        Y.applyUpdate(ydoc1A, relayTo1.update)

        await new Promise((r) => setTimeout(r, 500))
      } finally {
        ydoc1A.destroy()
        ydoc1B.destroy()
        ydoc2A.destroy()
        await client1.close()
        await client2.close()
      }
    }

    // Phase 9a (Cold Path — Activations): set rule before restart
    await apiJson(apiHost.baseUrl, '/api/activations/set', {
      ...reqAuth,
      body: {
        resourceKind: 'mcp',
        resourceId: 'echo',
        scopeKind: 'account',
        enabled: true,
        targetMode: 'all',
      },
      expectedStatus: 200,
    })
    const actBefore = await apiJson<{
      effective?: { enabled?: boolean; targetMode?: string }
    }>(apiHost.baseUrl, '/api/activations/resource?kind=mcp&id=echo', {
      ...reqAuth,
      expectedStatus: 200,
    })
    const activationEnabled = Boolean(actBefore.data.effective?.enabled)

    // Phase 10a (Cold Path — Skills): create skill & write content before restart
    const createdSkill = await apiJson(apiHost.baseUrl, '/api/db/create', {
      ...reqAuth,
      body: {
        path: '/skills',
        scope: 'workspace',
        content: {
          title: 'QA Parity Skill',
          description: 'Dual-engine cold path skill verification',
        },
      },
      expectedStatus: 200,
    })
    const skillId = extractCreatedId(createdSkill.data)
    const skillMarkdown = '# QA Parity Skill\n\nPersisted across cold restart on both SQLite and PostgreSQL 16.'
    await apiJson(apiHost.baseUrl, '/api/db/content', {
      ...reqAuth,
      body: {
        path: `/skills/${skillId}`,
        value: skillMarkdown,
      },
      expectedStatus: 200,
    })

    // Phase 11a (Cold Path — MCP config persistence): create MCP server config before restart
    const createdMcp = await apiJson(apiHost.baseUrl, '/api/db/create', {
      ...reqAuth,
      body: {
        path: '/mcp',
        scope: 'workspace',
        content: {
          title: 'qa-parity-mcp',
          transport: 'http',
          url: 'https://qa-parity.example.invalid/mcp',
          enabled: false,
        },
      },
      expectedStatus: 200,
    })
    const mcpId = extractCreatedId(createdMcp.data)
    const mcpListBefore = await apiJson<{ items: Array<{ id: string; title?: string; url?: string }> }>(
      apiHost.baseUrl,
      '/api/db/list?path=/mcp',
      { ...reqAuth, expectedStatus: 200 },
    )
    const mcpServerPresentBeforeRestart = mcpListBefore.data.items.some(
      (item) => item.id === mcpId || item.title === 'qa-parity-mcp',
    )

    // Cold restart API host and verify Yjs + Activations + Skills + MCP survive cold process restart
    await apiHost.stop()
    apiHost = await spawnQaBiuHost({
      online: isCloud ? '1' : '0',
      profile: isCloud ? 'cloud-api' : 'desktop',
      biuHome,
      pgUrl: opts.pgUrl,
      redisUrl: opts.redisUrl,
      extraEnv,
    })

    // Verify Yjs cold reload
    const contentAfterReload = await apiJson<{ doc: EditorDoc; yjsSnapshot?: string }>(
      apiHost.baseUrl,
      `/api/db/content?path=${encodeURIComponent(docPath1)}&includeYjs=1`,
      { ...reqAuth, expectedStatus: 200 },
    )
    assert.ok(contentAfterReload.data.yjsSnapshot)
    const snapBytes = base64ToUint8(contentAfterReload.data.yjsSnapshot!)
    assert.ok(snapBytes && snapBytes.byteLength > 0)

    let yjsWsReloadTexts: string[] = []
    {
      const wsClientReloaded = await LiveYjsWsClient.connect(buildYjsWsUrl(apiHost.port))
      const wsReloadDoc = new Y.Doc({ gc: true })
      try {
        wsClientReloaded.sendFrame({
          type: YJS_WIRE_MSG.SUBSCRIBE,
          docPath: docPath1,
          stateVector: Y.encodeStateVector(wsReloadDoc),
        })
        const subReloaded = (await wsClientReloaded.waitForFrame(
          (f) => f.type === YJS_WIRE_MSG.SUBSCRIBED && f.docPath === docPath1,
        )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SUBSCRIBED }>
        Y.applyUpdate(wsReloadDoc, subReloaded.diffUpdate)
        yjsWsReloadTexts = extractParagraphTexts(yDocToEditorDoc(wsReloadDoc))
      } finally {
        wsReloadDoc.destroy()
        await wsClientReloaded.close()
      }
    }
    const yjsAfterReloadTexts = extractParagraphTexts(contentAfterReload.data.doc)

    // Phase 9b (Cold Path — Activations after cold restart)
    const actAfter = await apiJson<{
      effective?: { enabled?: boolean; targetMode?: string }
    }>(apiHost.baseUrl, '/api/activations/resource?kind=mcp&id=echo', {
      ...reqAuth,
      expectedStatus: 200,
    })
    const activationPersistedAfterRestart = Boolean(actAfter.data.effective?.enabled)

    // Phase 10b (Cold Path — Skills after cold restart)
    const skillReadAfter = await apiJson<{ value?: { title?: string }; title?: string }>(
      apiHost.baseUrl,
      `/api/db/read?path=${encodeURIComponent(`/skills/${skillId}`)}`,
      { ...reqAuth, expectedStatus: 200 },
    )
    const skillContentAfter = await apiJson<{ value?: string }>(
      apiHost.baseUrl,
      `/api/db/content?path=${encodeURIComponent(`/skills/${skillId}`)}`,
      { ...reqAuth, expectedStatus: 200 },
    )
    const skillTitle = String(skillReadAfter.data.value?.title ?? skillReadAfter.data.title ?? '')
    const skillContentPersistedAfterRestart = String(skillContentAfter.data.value ?? '').trim()

    // Phase 11b (Cold Path — MCP config persistence after cold restart)
    const mcpListAfter = await apiJson<{ items: Array<{ id: string; title?: string; url?: string }> }>(
      apiHost.baseUrl,
      '/api/db/list?path=/mcp',
      { ...reqAuth, expectedStatus: 200 },
    )
    const foundMcpAfter = mcpListAfter.data.items.find(
      (item) => item.id === mcpId || item.title === 'qa-parity-mcp',
    )
    const mcpServerPersistedAfterRestart = Boolean(foundMcpAfter)
    const mcpServerUrlAfterRestart = String(foundMcpAfter?.url ?? '')

    // Phase 6: Channels, messages, reactions, search
    const createdCh = await apiJson<{ channel?: { id: string; name: string }; id?: string }>(
      apiHost.baseUrl,
      '/api/channels',
      {
        ...reqAuth,
        body: { name: 'dual-engine-room', topic: 'Parity QA' },
        expectedStatus: 200,
      },
    )
    const channelId = createdCh.data.channel?.id ?? createdCh.data.id ?? ''
    assert.ok(channelId)

    const msg1 = await apiJson<{ message?: { id: string }; id?: string }>(
      apiHost.baseUrl,
      `/api/channels/${encodeURIComponent(channelId)}/messages`,
      {
        ...reqAuth,
        body: { text: 'Parity message one with rocket keyword!' },
        expectedStatus: 200,
      },
    )
    const msg1Id = msg1.data.message?.id ?? msg1.data.id ?? ''
    assert.ok(msg1Id)

    await apiJson(apiHost.baseUrl, `/api/channels/${encodeURIComponent(channelId)}/messages`, {
      ...reqAuth,
      body: { text: 'Parity message two in order.' },
      expectedStatus: 200,
    })

    await apiJson(
      apiHost.baseUrl,
      `/api/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(msg1Id)}/reactions`,
      {
        ...reqAuth,
        body: { emoji: '🚀' },
        expectedStatus: 200,
      },
    )

    const detail = await apiJson<{
      channel: { name: string }
      messages: Array<{ id: string; text: string; reactions?: Array<{ emoji: string }> }>
    }>(apiHost.baseUrl, `/api/channels/${encodeURIComponent(channelId)}`, {
      ...reqAuth,
      expectedStatus: 200,
    })

    const search = await apiJson<{ hits: Array<unknown> }>(
      apiHost.baseUrl,
      `/api/channels/search?q=${encodeURIComponent('rocket')}&channelId=${encodeURIComponent(channelId)}`,
      { ...reqAuth, expectedStatus: 200 },
    )
    const msg1Detail = detail.data.messages.find((m) => m.id === msg1Id)

    // Phase 7: Notices
    const noticesList = await apiJson(apiHost.baseUrl, '/api/db/list?path=/notices', {
      ...reqAuth,
      expectedStatus: 200,
    })
    const noticesReadAll = await apiJson(apiHost.baseUrl, '/api/db/notices/read-all', {
      method: 'POST',
      ...reqAuth,
      expectedStatus: 200,
    })
    const noticesClear = await apiJson(apiHost.baseUrl, '/api/db/notices/clear', {
      method: 'POST',
      ...reqAuth,
      expectedStatus: 200,
    })

    // Phase 8: Agent Sessions & Events
    const createdSession = await apiJson<{ id: string }>(apiHost.baseUrl, '/api/agents', {
      ...reqAuth,
      body: { title: 'Dual Engine Parity Agent' },
      expectedStatus: 201,
    })
    const sessionId = createdSession.data.id
    const promptText = 'Parity echo check!'
    const turn = await apiJson<{ text: string }>(
      apiHost.baseUrl,
      `/api/agents/${encodeURIComponent(sessionId)}/messages`,
      {
        ...reqAuth,
        body: { text: promptText, wait: true },
        expectedStatus: 200,
      },
    )
    const full = await apiJson<{ events: Array<{ type: string }> }>(
      apiHost.baseUrl,
      `/api/agents/${encodeURIComponent(sessionId)}?turns=all`,
      { ...reqAuth, expectedStatus: 200 },
    )
    const delta = await apiJson<{ incremental: boolean; events: Array<{ type: string }> }>(
      apiHost.baseUrl,
      `/api/agents/${encodeURIComponent(sessionId)}?afterSeq=0`,
      { ...reqAuth, expectedStatus: 200 },
    )

    // Phase 12 (Cold Path — Asset GC): preview, run, candidates via /api/db/action on /trash/status
    const gcPreview = await apiJson<Record<string, unknown>>(apiHost.baseUrl, '/api/db/action', {
      ...reqAuth,
      body: { path: '/trash/status', action: 'preview' },
      expectedStatus: 200,
    })
    const gcRun = await apiJson<Record<string, unknown>>(apiHost.baseUrl, '/api/db/action', {
      ...reqAuth,
      body: { path: '/trash/status', action: 'run' },
      expectedStatus: 200,
    })
    const gcCandidates = await apiJson<Record<string, unknown>>(apiHost.baseUrl, '/api/db/action', {
      ...reqAuth,
      body: { path: '/trash/status', action: 'candidates' },
      expectedStatus: 200,
    })
    const assetGcPreviewOk = gcPreview.status === 200 && gcPreview.data !== null
    const assetGcRunOk = gcRun.status === 200 && gcRun.data !== null
    const assetGcCandidatesOk = gcCandidates.status === 200 && gcCandidates.data !== null

    // Phase 13 (Cold Path — SQL Explain): EXPLAIN QUERY PLAN (SQLite) vs EXPLAIN (FORMAT JSON) (PG 16)
    let explainToken = aliceToken
    if (isCloud) {
      const adminLogin = await apiJson<{ token: string }>(apiHost.baseUrl, '/api/account/login', {
        body: { email: 'ops-admin@parity.biu.local', password: 'OpsAdminStrongPassword!9' },
        expectedStatus: 200,
      })
      explainToken = adminLogin.data.token
      assert.ok(explainToken, 'Expected SuperAdmin login token for /api/ops/sql/explain')
    }
    const explainRes = await apiJson<{
      normalizedSql?: string
      preparedSql?: string
      steps?: Array<{ detail?: string }>
      summary?: { hasFullScan?: boolean; hasTempBTree?: boolean; indexCount?: number }
    }>(apiHost.baseUrl, '/api/ops/sql/explain', {
      token: explainToken,
      workspaceId: wsA,
      body: {
        sql: 'SELECT id, title FROM pages ORDER BY title ASC LIMIT 10',
        workspaceId: wsA,
      },
      expectedStatus: 200,
    })
    const sqlExplainOk = explainRes.status === 200
    const sqlExplainHasPlan =
      Array.isArray(explainRes.data.steps) &&
      explainRes.data.steps.length > 0 &&
      typeof explainRes.data.summary?.indexCount === 'number'

    const sqliteFilesFound = collectSqliteFilesRecursively(biuHome)

    return {
      dialect: opts.engine,
      topology,
      healthOk,
      readyOk,
      badLoginStatus: badLogin.status,
      badLoginCode: badLogin.data.code ?? null,
      meEmail,
      workspaceNames,
      crossTenantStatus: crossDenied.status,
      crossTenantCode: crossDenied.data.code ?? null,
      crossTagStatus: crossTag.status,
      tenantIsolationPass,
      sortedTitles: sortedByTitle.data.items.map((r) => r.title),
      filteredNumericTitles: filteredNumeric.data.items.map((r) => r.title),
      selectGroups,
      multiSelectGroups,
      multiFilteredTitles: listMulti.data.items.map((r) => r.title),
      editorContentTexts,
      yjsAfterReloadTexts,
      yjsWsReloadTexts,
      channelName: detail.data.channel.name,
      channelMessageTexts: detail.data.messages.map((m) => m.text),
      channelReactionEmojis: (msg1Detail?.reactions ?? []).map((r) => r.emoji).sort(),
      channelSearchHitCount: search.data.hits.length,
      noticesListStatus: noticesList.status,
      noticesReadAllStatus: noticesReadAll.status,
      noticesClearStatus: noticesClear.status,
      sessionReplyContainsPrompt: String(turn.data.text ?? '').includes(promptText),
      sessionEventTypes: full.data.events.map((e) => e.type),
      sessionDeltaIncremental: Boolean(delta.data.incremental && delta.data.events.length >= 2),
      activationEnabled,
      activationPersistedAfterRestart,
      skillTitle,
      skillContentPersistedAfterRestart,
      mcpServerPresentBeforeRestart,
      mcpServerPersistedAfterRestart,
      mcpServerUrlAfterRestart,
      assetGcPreviewOk,
      assetGcRunOk,
      assetGcCandidatesOk,
      sqlExplainOk,
      sqlExplainHasPlan,
      sqliteFilesFound,
    }
  } finally {
    await workerHost?.stop().catch(() => undefined)
    await apiHost?.stop().catch(() => undefined)
    rmSync(biuHome, { recursive: true, force: true })
  }
}

function percentile(samples: number[], p: number): number {
  if (samples.length === 0) return 0
  const sorted = [...samples].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]!
}

function normalizeForParityComparison(r: ParityEngineResult) {
  return {
    healthOk: r.healthOk,
    readyOk: r.readyOk,
    badLoginStatus: r.badLoginStatus,
    badLoginCode: r.badLoginCode,
    meEmail: r.meEmail,
    workspaceNames: r.workspaceNames,
    crossTenantStatus: r.crossTenantStatus,
    crossTenantCode: r.crossTenantCode,
    crossTagStatus: r.crossTagStatus,
    tenantIsolationPass: r.tenantIsolationPass,
    sortedTitles: r.sortedTitles,
    filteredNumericTitles: r.filteredNumericTitles,
    selectGroups: r.selectGroups,
    multiSelectGroups: r.multiSelectGroups,
    multiFilteredTitles: r.multiFilteredTitles,
    editorContentTexts: r.editorContentTexts,
    yjsAfterReloadTexts: r.yjsAfterReloadTexts,
    yjsWsReloadTexts: r.yjsWsReloadTexts,
    channelName: r.channelName,
    channelMessageTexts: r.channelMessageTexts,
    channelReactionEmojis: r.channelReactionEmojis,
    channelSearchHitCount: r.channelSearchHitCount,
    noticesListStatus: r.noticesListStatus,
    noticesReadAllStatus: r.noticesReadAllStatus,
    noticesClearStatus: r.noticesClearStatus,
    sessionReplyContainsPrompt: r.sessionReplyContainsPrompt,
    sessionEventTypes: r.sessionEventTypes,
    sessionDeltaIncremental: r.sessionDeltaIncremental,
    activationEnabled: r.activationEnabled,
    activationPersistedAfterRestart: r.activationPersistedAfterRestart,
    skillTitle: r.skillTitle,
    skillContentPersistedAfterRestart: r.skillContentPersistedAfterRestart,
    mcpServerPresentBeforeRestart: r.mcpServerPresentBeforeRestart,
    mcpServerPersistedAfterRestart: r.mcpServerPersistedAfterRestart,
    mcpServerUrlAfterRestart: r.mcpServerUrlAfterRestart,
    assetGcPreviewOk: r.assetGcPreviewOk,
    assetGcRunOk: r.assetGcRunOk,
    assetGcCandidatesOk: r.assetGcCandidatesOk,
    sqlExplainOk: r.sqlExplainOk,
    sqlExplainHasPlan: r.sqlExplainHasPlan,
  }
}

const describeDualEngine = CAN_RUN_PG ? describe : describe.skip

describeDualEngine(
  'Hard Cloud-PG-Only / Local-SQLite-Only Separation, Dual-Engine Parity & Performance Verification',
  () => {
    let pgContainerId = ''
    let redisContainerId = ''
    let pgUrl = EXPLICIT_PG_URL
    let redisUrl = EXPLICIT_REDIS_URL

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
            'POSTGRES_PASSWORD=biu_parity_secret',
            '-e',
            'POSTGRES_DB=biu_dual_parity',
            '-p',
            '127.0.0.1::5432',
            'postgres:16-alpine',
          ],
          { env: DOCKER_PATH_ENV, encoding: 'utf8', timeout: 20_000 },
        ).trim()
        const pgPort = inspectMappedPort(DOCKER_BIN, pgContainerId, '5432/tcp')
        pgUrl = `postgres://biu:biu_parity_secret@127.0.0.1:${pgPort}/biu_dual_parity`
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
      if (redisUrl) await waitForRedis(redisUrl)
    }, 90_000)

    afterAll(() => {
      removeDockerContainersSync()
    }, 30_000)

    test(
      'Gate 1: BIU_ONLINE=1 without DATABASE_URL fails fast at boot with PostgreSQL-required error (refuses SQLite)',
      async () => {
        const tmpHome = mkdtempSync(join(tmpdir(), 'biu-cloud-no-pg-'))
        try {
          const tsxCli = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
          const entry = join(REPO_ROOT, 'host', 'index.ts')
          const childEnv = buildQaHostEnv({
            online: '1',
            profile: 'cloud-api',
            biuHome: tmpHome,
          })
          const logs: string[] = []
          const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }>(
            (resolveExit, rejectExit) => {
              const child = fork(tsxCli, [entry], {
                cwd: REPO_ROOT,
                env: childEnv,
                execArgv: ['--preserve-symlinks'],
                stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
              })
              const timer = setTimeout(() => {
                try {
                  child.kill('SIGKILL')
                } catch {
                  /* ignore */
                }
                rejectExit(new Error(`BIU_ONLINE=1 without DATABASE_URL did not fail fast.\nLogs:\n${logs.join('\n')}`))
              }, 20_000)
              child.stdout?.on('data', (chunk: Buffer) => logs.push(chunk.toString('utf8')))
              child.stderr?.on('data', (chunk: Buffer) => logs.push(chunk.toString('utf8')))
              child.on('exit', (code, signal) => {
                clearTimeout(timer)
                resolveExit({ code, signal, output: logs.join('') })
              })
            },
          )

          assert.notEqual(
            result.code,
            0,
            `Expected non-zero exit code for BIU_ONLINE=1 without DATABASE_URL, got 0.\nOutput:\n${result.output}`,
          )
          assert.match(
            result.output,
            /PostgreSQL|DATABASE_URL|SQLite is local desktop-only/i,
            `Expected clear PostgreSQL-required error message, got:\n${result.output}`,
          )
          assert.deepEqual(
            collectSqliteFilesRecursively(tmpHome),
            [],
            'Failed cloud boot without DATABASE_URL must create ZERO .sqlite files',
          )
        } finally {
          rmSync(tmpHome, { recursive: true, force: true })
        }
      },
      30_000,
    )

    test(
      'Gate 2: 100% Dual-Engine E2E Parity (Desktop BIU_ONLINE=0 SQLite vs Cloud BIU_ONLINE=1 PG 16 + Redis) + Cold Paths + Zero SQLite Files in Cloud',
      async () => {
        const sqliteResult = await runFullParityWorkload({ engine: 'sqlite' })
        const postgresResult = await runFullParityWorkload({
          engine: 'postgres',
          pgUrl,
          redisUrl,
        })

        // Core + Cold Paths 100% parity across Desktop SQLite and Cloud PG 16
        assert.deepEqual(
          normalizeForParityComparison(postgresResult),
          normalizeForParityComparison(sqliteResult),
          'Cloud PG 16 and Desktop SQLite must return identical normalized E2E parity results (core + cold paths)',
        )

        // Confirm all 5 cold paths actually succeeded (not vacuously false on both sides)
        assert.equal(postgresResult.activationEnabled, true)
        assert.equal(postgresResult.activationPersistedAfterRestart, true)
        assert.equal(postgresResult.skillTitle, 'QA Parity Skill')
        assert.match(postgresResult.skillContentPersistedAfterRestart, /Persisted across cold restart/)
        assert.equal(postgresResult.mcpServerPresentBeforeRestart, true)
        assert.equal(postgresResult.mcpServerPersistedAfterRestart, true)
        assert.equal(postgresResult.mcpServerUrlAfterRestart, 'https://qa-parity.example.invalid/mcp')
        assert.equal(postgresResult.assetGcPreviewOk, true)
        assert.equal(postgresResult.assetGcRunOk, true)
        assert.equal(postgresResult.assetGcCandidatesOk, true)
        assert.equal(postgresResult.sqlExplainOk, true)
        assert.equal(postgresResult.sqlExplainHasPlan, true)
        assert.equal(postgresResult.badLoginStatus, 401)
        assert.equal(postgresResult.meEmail, 'alice@parity.biu.local')
        assert.equal(postgresResult.crossTenantStatus, 403)
        assert.equal(postgresResult.crossTenantCode, 'WORKSPACE_ACCESS_DENIED')
        assert.equal(postgresResult.tenantIsolationPass, true)

        // Gate 1: Zero .sqlite / -wal / -shm files anywhere under BIU_HOME in Cloud PG 16 mode
        assert.deepEqual(
          postgresResult.sqliteFilesFound,
          [],
          `Expected ZERO .sqlite files in Cloud PG 16 mode, found: ${postgresResult.sqliteFilesFound.join(', ')}`,
        )
        // Desktop SQLite mode must have created SQLite files under BIU_HOME
        assert.ok(
          sqliteResult.sqliteFilesFound.length > 0,
          'Expected Desktop BIU_ONLINE=0 mode to persist data in SQLite files under BIU_HOME',
        )
      },
      240_000,
    )

    test(
      'Gate 3: Native Async PG 16 Write Latency (P50 < 6ms), Yjs Latency (P50 < 15ms) & 64-Concurrent JOIN Reads (> 500 QPS)',
      async () => {
        const benchTmp = mkdtempSync(join(tmpdir(), 'biu-bench-sqlite-'))
        const pgDriver = new PostgresSqlDriver(pgUrl, { max: 32 })
        const sqliteDriver = new SqliteAsyncDriver({ path: join(benchTmp, 'biu.sqlite') })

        try {
          const wsId = `bench-${Date.now()}`
          const pgWs = pgDriver.forWorkspace(wsId)
          const sqWs = sqliteDriver.forWorkspace(wsId)

          // Build realistic 20-block structured doc with refs & mentions
          const blocks = Array.from({ length: 20 }, (_, i) => ({
            id: `blk_bench_${String(i).padStart(2, '0')}`,
            text: `Block ${i}: referencing /pages/target-${i % 5} and mentioning @member-${i % 4} with rich dual-engine content.`,
          }))
          const benchDoc = makeParagraphDoc(blocks)
          const benchMarkdown = blocks.map((b) => b.text).join('\n\n')

          const runWriteBench = async (wsDriver: typeof pgWs) => {
            for (let i = 0; i < 3; i += 1) {
              await writeEditorContentAsync(wsDriver, '/pages', `warmup-${i}`, benchMarkdown, { doc: benchDoc })
            }
            const samples: number[] = []
            for (let i = 0; i < 30; i += 1) {
              const t0 = performance.now()
              await writeEditorContentAsync(wsDriver, '/pages', `bench-doc-${i}`, benchMarkdown, { doc: benchDoc })
              samples.push(performance.now() - t0)
            }
            return {
              p50: Number(percentile(samples, 50).toFixed(2)),
              p95: Number(percentile(samples, 95).toFixed(2)),
              mean: Number((samples.reduce((a, b) => a + b, 0) / samples.length).toFixed(2)),
            }
          }

          const runYjsBench = async (wsDriver: typeof pgWs) => {
            const ydoc = new Y.Doc({ gc: true })
            reconcileEditorDocIntoYDoc(ydoc, benchDoc, 'local')
            const edit = reconcileEditorDocIntoYDoc(
              ydoc,
              makeParagraphDoc([...blocks, { id: 'blk_bench_20', text: 'Appended Yjs update block' }]),
              'local',
            )
            const updateBytes = edit.update!
            ydoc.destroy()

            for (let i = 0; i < 2; i += 1) {
              const id = `yjs-warm-${i}`
              await ensureYjsGenesisAsync(wsDriver, '/pages', id, { initialDoc: benchDoc })
              await appendYjsUpdateAsync(wsDriver, '/pages', id, updateBytes, 'bench')
              await loadYjsDocStateAsync(wsDriver, '/pages', id)
            }

            const samples: number[] = []
            for (let i = 0; i < 20; i += 1) {
              const id = `yjs-bench-${i}`
              const t0 = performance.now()
              await ensureYjsGenesisAsync(wsDriver, '/pages', id, { initialDoc: benchDoc })
              await appendYjsUpdateAsync(wsDriver, '/pages', id, updateBytes, 'bench')
              await loadYjsDocStateAsync(wsDriver, '/pages', id)
              samples.push(performance.now() - t0)
            }
            return {
              p50: Number(percentile(samples, 50).toFixed(2)),
              p95: Number(percentile(samples, 95).toFixed(2)),
              mean: Number((samples.reduce((a, b) => a + b, 0) / samples.length).toFixed(2)),
            }
          }

          const sqWrite = await runWriteBench(sqWs)
          const pgWrite = await runWriteBench(pgWs)
          const sqYjs = await runYjsBench(sqWs)
          const pgYjs = await runYjsBench(pgWs)

          // Seed 100 rows for 64-concurrent JOIN read throughput test on PG 16
          for (let i = 0; i < 100; i += 1) {
            const id = `join-page-${i}`
            await pgWs.execute(
              `INSERT INTO pages (id, title, created_at, updated_at) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`,
              [id, `Join Page ${i}`, 1735800000000 + i, 1735800000000 + i],
            )
            await pgWs.execute(
              `INSERT INTO tag_group_values (collection, record_id, field, value) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
              ['/pages', id, 'tag::tag-10::模块', i % 2 === 0 ? 'pg' : 'redis'],
            )
          }

          const totalJoinQueries = 320
          const concurrency = 64
          const joinSql = `
            SELECT p.id, p.title, g.value
            FROM pages p
            INNER JOIN tag_group_values g ON g.collection = '/pages' AND g.record_id = p.id
            LEFT JOIN record_meta rm ON rm.collection = '/pages' AND rm.record_id = p.id
            WHERE g.field = $1 AND g.value = $2 AND rm.deleted_at IS NULL
            ORDER BY lower(p.title) ASC
            LIMIT 25
          `
          let nextIdx = 0
          const joinLatencies: number[] = []
          const tJoinStart = performance.now()
          await Promise.all(
            Array.from({ length: concurrency }, async () => {
              while (nextIdx < totalJoinQueries) {
                const myIdx = nextIdx++
                const t0 = performance.now()
                const rows = await pgWs.query(joinSql, ['tag::tag-10::模块', myIdx % 2 === 0 ? 'pg' : 'redis'])
                joinLatencies.push(performance.now() - t0)
                assert.equal(rows.length, 25)
              }
            }),
          )
          const joinElapsedSec = (performance.now() - tJoinStart) / 1000
          const joinQps = totalJoinQueries / joinElapsedSec

          console.log(
            JSON.stringify(
              {
                benchmark: 'dual-engine-gate-3',
                writeEditorContentAsync: { sqlite: sqWrite, postgres: pgWrite },
                yjsGenesisAppendReload: { sqlite: sqYjs, postgres: pgYjs },
                pg64ConcurrentJoinReads: {
                  qps: Math.round(joinQps),
                  p50Ms: Number(percentile(joinLatencies, 50).toFixed(2)),
                  p95Ms: Number(percentile(joinLatencies, 95).toFixed(2)),
                },
              },
              null,
              2,
            ),
          )

          assert.ok(
            pgWrite.p50 < 6,
            `Expected PG writeEditorContentAsync P50 < 6ms, got ${pgWrite.p50.toFixed(2)}ms`,
          )
          assert.ok(
            pgYjs.p50 < 15,
            `Expected PG Yjs genesis+append+reload P50 < 15ms, got ${pgYjs.p50.toFixed(2)}ms`,
          )
          assert.ok(joinQps > 500, `Expected PG 64-concurrent JOIN reads > 500 QPS, got ${Math.round(joinQps)} QPS`)
        } finally {
          await pgDriver.close().catch(() => undefined)
          await sqliteDriver.close().catch(() => undefined)
          rmSync(benchTmp, { recursive: true, force: true })
        }
      },
      120_000,
    )
  },
)
