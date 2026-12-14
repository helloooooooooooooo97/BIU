/** @vitest-environment node */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Pool } from 'pg'
import { Context } from 'cordis'
import { afterEach, describe, test } from 'vitest'
import { DIAGNOSTICS_CONTRACTS } from '@biu/types/api-contracts'
import type { Method, RouteContext, RouteHandler, RouteOptions } from '@biu/types/http'
import { DATA_DIR_NAME, runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { SQLITE_DESKTOP_ONLY_ERROR } from '@biu/host-runtime/env'
import { setSqlObserver } from '@biu/host-storage/sql-observer'
import { PostgresSqlDriver } from '@biu/host-drivers-cloud/pg-driver'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import {
  MAX_EXPLAIN_SQL_LENGTH,
  ObservabilityService,
  SqlExplainNotFoundError,
  SqlExplainValidationError,
  classifyExplainDetail,
  executeExplainPlanAsync,
  executeSqliteExplainPlan,
  normalizeSqlFingerprint,
  parsePostgresExplainPlan,
  prepareReadOnlyExplainSql,
  registerObservabilityRoutes,
  type SqlExplainResult,
} from './index.ts'

const savedEnv = { ...process.env }
const tempDirs: string[] = []

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'biu-sql-explain-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  setSqlObserver(null)
  for (const key of [
    'BIU_HOME',
    'BIU_PROFILE',
    'BIU_ONLINE',
    'DATABASE_URL',
    'BIU_DATABASE_URL',
    'BIU_DEPLOYMENT_MODE',
  ]) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

type RegisteredRoute = {
  method: Method
  pattern: string
  handler: RouteHandler
  options?: RouteOptions
}

function createMockHttp() {
  const routes: RegisteredRoute[] = []
  const http = {
    route(method: Method, pattern: string, handler: RouteHandler, options?: RouteOptions) {
      routes.push({ method, pattern, handler, options })
    },
  }
  async function invoke(
    method: Method,
    rawPath: string,
    opts?: {
      headers?: Record<string, string>
      body?: unknown
      rawJsonError?: boolean
      accountId?: string
      workspaceId?: string
    },
  ) {
    const url = new URL(rawPath, 'http://localhost')
    const matched = routes.find((r) => r.method === method && r.pattern === url.pathname)
    assert.ok(matched, `No route matched ${method} ${rawPath}`)

    let statusCode = 200
    const resHeaders: Record<string, string> = {}
    let jsonBody: unknown = undefined

    const res = {
      setHeader(name: string, value: string) {
        resHeaders[name.toLowerCase()] = value
      },
      writeHead(status: number, headers?: Record<string, string>) {
        statusCode = status
        if (headers) {
          for (const [k, v] of Object.entries(headers)) resHeaders[k.toLowerCase()] = v
        }
      },
      end() {},
    } as unknown as ServerResponse

    const normalizedHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(opts?.headers ?? {})) {
      normalizedHeaders[k.toLowerCase()] = v
    }

    const routeCtx: RouteContext = {
      req: {
        method,
        url: rawPath,
        headers: normalizedHeaders,
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as IncomingMessage,
      res,
      params: {},
      query: url.searchParams,
      json: (async () => {
        if (opts?.rawJsonError) throw new SyntaxError('Unexpected token')
        return opts?.body
      }) as RouteContext['json'],
      bytes: async () => Buffer.from(JSON.stringify(opts?.body ?? '')),
      send(status: number, data: unknown) {
        statusCode = status
        jsonBody = data
      },
    }

    const exec = () => Promise.resolve(matched.handler(routeCtx))
    const withWs = () => (opts?.workspaceId ? runWithRequestWorkspace(opts.workspaceId, exec) : exec())
    await (opts?.accountId ? runWithAccount(opts.accountId, withWs) : withWs())

    return { status: statusCode, headers: resHeaders, json: jsonBody }
  }

  return { http, invoke }
}

describe('prepareReadOnlyExplainSql', () => {
  test('accepts SELECT and WITH ... SELECT, strips comments, trims single trailing semicolon, and hydrates fingerprint placeholders', () => {
    const fp = normalizeSqlFingerprint(
      "/* slow list */ SELECT id, title, updated_at, created_at, deleted_at FROM pages WHERE workspace_id = 'ws-1' AND id IN ('a', 'b', 'c') LIMIT 20 -- fetch page",
    )
    assert.equal(
      fp,
      'SELECT id, title, updated_at, created_at, deleted_at FROM pages WHERE workspace_id = ? AND id IN (?,...) LIMIT ?',
    )

    const prepared = prepareReadOnlyExplainSql(`${fp};`)
    assert.equal(prepared.ok, true)
    if (!prepared.ok) return
    assert.equal(
      prepared.normalizedSql,
      'SELECT id, title, updated_at, created_at, deleted_at FROM pages WHERE workspace_id = ? AND id IN (?,...) LIMIT ?',
    )
    assert.equal(
      prepared.preparedSql,
      'SELECT id, title, updated_at, created_at, deleted_at FROM pages WHERE workspace_id = NULL AND id IN (NULL) LIMIT NULL',
    )

    const cte = prepareReadOnlyExplainSql(`
      /* header comment */
      WITH recent_pages AS (
        SELECT id, title
        FROM pages
        WHERE workspace_id = $1
          AND actor_id = :actorId
          AND parent_id IN ($2, ...)
      )
      -- line comment with DELETE FROM pages; PRAGMA evil
      SELECT id, title FROM recent_pages WHERE title != '; DELETE FROM pages...' LIMIT ?1;
    `)
    assert.equal(cte.ok, true)
    if (!cte.ok) return
    assert.ok(cte.preparedSql.startsWith('WITH recent_pages AS'))
    assert.ok(cte.preparedSql.includes('workspace_id = NULL'))
    assert.ok(cte.preparedSql.includes('actor_id = NULL'))
    assert.ok(cte.preparedSql.includes('parent_id IN (NULL)'))
    assert.ok(cte.preparedSql.includes("title != '; DELETE FROM pages...'"))
    assert.ok(cte.preparedSql.endsWith('LIMIT NULL'))
  })

  test('strictly rejects non-SELECT, forbidden keywords, multi-statement queries, oversized inputs, and truncated ... fingerprints', () => {
    const rejectedCases: Array<{ sql: string; match: RegExp }> = [
      { sql: '', match: /required/i },
      { sql: '   /* only comment */ -- nothing\n ', match: /required/i },
      { sql: 'SELECT 1 FROM pages WHERE id = ' + 'a'.repeat(MAX_EXPLAIN_SQL_LENGTH), match: /maximum length/i },
      { sql: 'DELETE FROM pages WHERE id = ?', match: /SELECT|WITH/i },
      { sql: 'UPDATE pages SET title = ? WHERE id = ?', match: /SELECT|WITH/i },
      { sql: 'INSERT INTO pages(id, title) VALUES (?, ?)', match: /SELECT|WITH/i },
      { sql: 'REPLACE INTO pages(id, title) VALUES (?, ?)', match: /SELECT|WITH/i },
      { sql: 'PRAGMA table_info(pages)', match: /SELECT|WITH/i },
      { sql: 'VACUUM', match: /SELECT|WITH/i },
      { sql: "ATTACH DATABASE '/tmp/other.db' AS other", match: /SELECT|WITH/i },
      { sql: 'BEGIN IMMEDIATE', match: /SELECT|WITH/i },
      { sql: 'SELECT 1; DELETE FROM pages', match: /Multi-statement/i },
      { sql: 'SELECT 1; SELECT 2', match: /Multi-statement/i },
      { sql: 'SELECT 1;;', match: /Multi-statement/i },
      { sql: 'WITH evil AS (SELECT 1) DELETE FROM pages', match: /Forbidden SQL keyword "DELETE"/i },
      { sql: 'WITH evil AS (SELECT 1) UPDATE pages SET title = ?', match: /Forbidden SQL keyword "UPDATE"/i },
      { sql: "SELECT load_extension('/tmp/evil.so')", match: /Forbidden SQL keyword "LOAD_EXTENSION"/i },
      { sql: 'SELECT "load_extension"(\'/tmp/evil.so\')', match: /Forbidden SQL function "LOAD_EXTENSION"/i },
      { sql: "SELECT 'unterminated", match: /Unterminated string/i },
      { sql: '/* unterminated comment SELECT 1', match: /Unterminated block comment/i },
      {
        sql: 'SELECT id, title FROM pages WHERE workspace_id = ? AND parent_i...',
        match: /SQL fingerprint is truncated and cannot be explained directly/,
      },
      {
        sql: 'SELECT ... FROM pages',
        match: /SQL fingerprint is truncated and cannot be explained directly/,
      },
    ]

    for (const item of rejectedCases) {
      const res = prepareReadOnlyExplainSql(item.sql)
      assert.equal(res.ok, false, `Expected SQL to be rejected: ${item.sql}`)
      if (!res.ok) {
        assert.match(res.error, item.match, `Unexpected error "${res.error}" for SQL: ${item.sql}`)
      }
    }

    // Real >240-char query normalized by SqlProfiler gets trailing `...` and is cleanly rejected
    const longCols = Array.from({ length: 35 }, (_, idx) => `column_identifier_${idx}`).join(', ')
    const truncatedFp = normalizeSqlFingerprint(`SELECT ${longCols} FROM pages WHERE workspace_id = 'ws-1'`)
    assert.ok(truncatedFp.endsWith('...'))
    const truncRes = prepareReadOnlyExplainSql(truncatedFp)
    assert.deepEqual(truncRes, {
      ok: false,
      error: 'SQL fingerprint is truncated and cannot be explained directly',
    })
  })
})

describe('executeSqliteExplainPlan & classifyExplainDetail', () => {
  test('classifies SCAN, USING INDEX, PRIMARY KEY, and USE TEMP B-TREE accurately against a real read-only SQLite DB', () => {
    const home = makeTempHome()
    process.env.BIU_HOME = home

    // Before DB exists -> throws SqlExplainNotFoundError (404) and does NOT create any DB file
    assert.throws(
      () => executeSqliteExplainPlan('SELECT 1'),
      (err) => err instanceof SqlExplainNotFoundError,
    )

    // Initialize root biu.sqlite, workspace shard biu.sqlite, and workspace events.sqlite
    const rootDir = join(home, DATA_DIR_NAME)
    const wsDir = join(rootDir, 'workspaces', 'ws-alpha')
    mkdirSync(wsDir, { recursive: true })

    const rootDb = new DatabaseSync(join(rootDir, 'biu.sqlite'))
    rootDb.exec(`
      CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT NOT NULL);
      CREATE INDEX idx_accounts_email ON accounts(email);
    `)
    rootDb.close()

    const wsDb = new DatabaseSync(join(wsDir, 'biu.sqlite'))
    wsDb.exec(`
      CREATE TABLE pages (
        id INTEGER PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX idx_pages_ws_updated ON pages(workspace_id, updated_at);
    `)
    wsDb.close()

    const evDb = new DatabaseSync(join(wsDir, 'events.sqlite'))
    evDb.exec(`
      CREATE TABLE events (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        event_json TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
      );
    `)
    evDb.close()

    // Ensure explain execution does not emit self-noise to sqlite observer
    let observedCount = 0
    setSqlObserver(() => {
      observedCount += 1
    })

    // 1. Full table scan + temp B-tree sort on unindexed columns
    const fullScanPlan = executeSqliteExplainPlan(
      'SELECT id, body FROM pages WHERE body = ? ORDER BY title DESC',
      'ws-alpha',
    )
    assert.equal(fullScanPlan.summary.hasFullScan, true)
    assert.equal(fullScanPlan.summary.hasTempBTree, true)
    assert.equal(fullScanPlan.summary.indexCount, 0)
    assert.ok(fullScanPlan.steps.some((s) => s.isFullScan && !s.usesIndex))
    assert.ok(fullScanPlan.steps.some((s) => s.usesTempBTree))

    // 2. Index lookup + covering index / index order (no full scan, no temp B-tree)
    const indexedPlan = executeSqliteExplainPlan(
      'SELECT id, title FROM pages WHERE workspace_id = $1 AND updated_at > $2 ORDER BY updated_at DESC LIMIT $3',
      'ws-alpha',
    )
    assert.equal(indexedPlan.summary.hasFullScan, false)
    assert.equal(indexedPlan.summary.hasTempBTree, false)
    assert.ok(indexedPlan.summary.indexCount >= 1)
    assert.ok(indexedPlan.steps.some((s) => s.usesIndex && !s.isFullScan))

    // 3. INTEGER PRIMARY KEY + IN (?,...) fingerprint
    const pkPlan = executeSqliteExplainPlan('SELECT title FROM pages WHERE id IN (?,...)', 'ws-alpha')
    assert.equal(pkPlan.summary.hasFullScan, false)
    assert.ok(pkPlan.summary.indexCount >= 1)
    assert.equal(pkPlan.preparedSql, 'SELECT title FROM pages WHERE id IN (NULL)')

    // 4. Attached eventsdb.events read-only explain
    const eventsAttachedPlan = executeSqliteExplainPlan(
      'SELECT event_json FROM eventsdb.events WHERE session_id = ? AND seq > ? ORDER BY seq ASC',
      'ws-alpha',
    )
    assert.equal(eventsAttachedPlan.summary.hasFullScan, false)
    assert.ok(eventsAttachedPlan.summary.indexCount >= 1)

    // 5. Fallback to root control-plane biu.sqlite when querying control-plane `accounts` table with workspaceId set
    const controlPlanePlan = executeSqliteExplainPlan('SELECT id FROM accounts WHERE email = ?', 'ws-alpha')
    assert.equal(controlPlanePlan.summary.hasFullScan, false)
    assert.ok(controlPlanePlan.summary.indexCount >= 1)

    // 6. Constant query (`SELECT 1`) does not falsely report a full table scan
    const constPlan = executeSqliteExplainPlan('SELECT 1', 'ws-alpha')
    assert.equal(constPlan.summary.hasFullScan, false)

    // 7. Unknown table throws SqlExplainValidationError (mapped to HTTP 400)
    assert.throws(
      () => executeSqliteExplainPlan('SELECT * FROM nonexistent_table_xyz', 'ws-alpha'),
      (err) => err instanceof SqlExplainValidationError,
    )

    // Direct helper unit assertions
    assert.deepEqual(classifyExplainDetail('SCAN pages'), {
      isFullScan: true,
      usesIndex: false,
      usesTempBTree: false,
    })
    assert.deepEqual(classifyExplainDetail('SCAN pages USING COVERING INDEX idx_pages_ws_updated'), {
      isFullScan: false,
      usesIndex: true,
      usesTempBTree: false,
    })
    assert.deepEqual(classifyExplainDetail('SEARCH pages USING INTEGER PRIMARY KEY (rowid=?)'), {
      isFullScan: false,
      usesIndex: true,
      usesTempBTree: false,
    })
    assert.deepEqual(classifyExplainDetail('USE TEMP B-TREE FOR ORDER BY'), {
      isFullScan: false,
      usesIndex: false,
      usesTempBTree: true,
    })

    assert.equal(observedCount, 0)
  })

  test('executeSqliteExplainPlan throws SQLITE_DESKTOP_ONLY_ERROR in PostgreSQL or cloud deployment mode', () => {
    const home = makeTempHome()
    process.env.BIU_HOME = home
    const rootDir = join(home, DATA_DIR_NAME)
    mkdirSync(rootDir, { recursive: true })
    const rootDb = new DatabaseSync(join(rootDir, 'biu.sqlite'))
    rootDb.exec('CREATE TABLE pages (id TEXT PRIMARY KEY)')
    rootDb.close()

    process.env.DATABASE_URL = 'postgres://biu:biu@127.0.0.1:5432/biu'
    assert.throws(
      () => executeSqliteExplainPlan('SELECT id FROM pages'),
      (err: unknown) => err instanceof Error && err.message === SQLITE_DESKTOP_ONLY_ERROR,
    )
    delete process.env.DATABASE_URL

    process.env.BIU_DEPLOYMENT_MODE = 'cloud-monolith'
    assert.throws(
      () => executeSqliteExplainPlan('SELECT id FROM pages'),
      (err: unknown) => err instanceof Error && err.message === SQLITE_DESKTOP_ONLY_ERROR,
    )
    delete process.env.BIU_DEPLOYMENT_MODE

    process.env.BIU_PROFILE = 'cloud-api'
    assert.throws(
      () => executeSqliteExplainPlan('SELECT id FROM pages'),
      (err: unknown) => err instanceof Error && err.message === SQLITE_DESKTOP_ONLY_ERROR,
    )
  })
})

describe('POST /api/ops/sql/explain HTTP route & RBAC SuperAdmin guard', () => {
  test('enforces RBAC SuperAdmin auth, returns 404 before DB init, 400 on invalid/unsafe SQL, and 200 matching DIAGNOSTICS_CONTRACTS.explainSql', async () => {
    const home = makeTempHome()
    process.env.BIU_HOME = home
    delete process.env.BIU_PROFILE
    process.env.BIU_ONLINE = '1'

    const ctx = new Context()
    ctx.provide('account', {
      store: {
        accountByToken: (token: string) =>
          token === 'tok-admin' ? { id: 'acc-admin' } : token === 'tok-user' ? { id: 'acc-user' } : null,
        isSuperAdmin: (accountId: string) => accountId === 'acc-admin',
      },
    } as never)

    const obs = new ObservabilityService(ctx)
    const mock = createMockHttp()
    registerObservabilityRoutes(ctx, mock.http, obs)

    try {
      assert.equal(DIAGNOSTICS_CONTRACTS.explainSql.method, 'POST')
      assert.equal(DIAGNOSTICS_CONTRACTS.explainSql.path, '/api/ops/sql/explain')

      // 1. Anonymous denied (401)
      let res = await mock.invoke('POST', '/api/ops/sql/explain', {
        body: { sql: 'SELECT 1' },
      })
      assert.equal(res.status, 401)

      // 2. Non-superadmin user denied (403)
      res = await mock.invoke('POST', '/api/ops/sql/explain', {
        accountId: 'acc-user',
        body: { sql: 'SELECT 1' },
      })
      assert.equal(res.status, 403)

      // 3. SuperAdmin before DB initialized -> 404
      res = await mock.invoke('POST', '/api/ops/sql/explain', {
        accountId: 'acc-admin',
        body: { sql: 'SELECT 1' },
      })
      assert.equal(res.status, 404)

      // Create workspace shard DB
      const wsDir = join(home, DATA_DIR_NAME, 'workspaces', 'ws-prod')
      mkdirSync(wsDir, { recursive: true })
      const db = new DatabaseSync(join(wsDir, 'biu.sqlite'))
      db.exec(`
        CREATE TABLE pages (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL);
        CREATE INDEX idx_pages_ws ON pages(workspace_id);
      `)
      db.close()

      // 4. SuperAdmin invalid payloads & unsafe SQL -> 400
      res = await mock.invoke('POST', '/api/ops/sql/explain', {
        accountId: 'acc-admin',
        rawJsonError: true,
      })
      assert.equal(res.status, 400)

      res = await mock.invoke('POST', '/api/ops/sql/explain', {
        accountId: 'acc-admin',
        body: { sql: '   ' },
      })
      assert.equal(res.status, 400)

      for (const badSql of [
        'DELETE FROM pages',
        'PRAGMA journal_mode = WAL',
        'SELECT * FROM pages; DROP TABLE pages',
        'SELECT id, title FROM pages WHERE workspace_id = ? AND trun...',
      ]) {
        res = await mock.invoke('POST', '/api/ops/sql/explain', {
          accountId: 'acc-admin',
          headers: { 'x-biu-workspace-id': 'ws-prod' },
          body: { sql: badSql },
        })
        assert.equal(res.status, 400, `Expected 400 for ${badSql}`)
      }

      // 5. SuperAdmin valid fingerprint query via x-biu-workspace-id header -> 200
      res = await mock.invoke('POST', '/api/ops/sql/explain', {
        accountId: 'acc-admin',
        headers: { 'x-biu-workspace-id': 'ws-prod' },
        body: {
          sql: 'SELECT id, title FROM pages WHERE workspace_id = ? AND id IN (?,...) LIMIT ?',
        },
      })
      assert.equal(res.status, 200)
      assert.equal(res.headers['cache-control'], 'no-store')

      const parsed = DIAGNOSTICS_CONTRACTS.explainSql.response.parse(res.json) as SqlExplainResult
      assert.equal(
        parsed.normalizedSql,
        'SELECT id, title FROM pages WHERE workspace_id = ? AND id IN (?,...) LIMIT ?',
      )
      assert.equal(
        parsed.preparedSql,
        'SELECT id, title FROM pages WHERE workspace_id = NULL AND id IN (NULL) LIMIT NULL',
      )
      assert.ok(parsed.steps.length >= 1)
      assert.equal(parsed.summary.hasFullScan, false)
      assert.ok(parsed.summary.indexCount >= 1)

      // 6. Desktop mode allows local access without RBAC token
      process.env.BIU_PROFILE = 'desktop'
      res = await mock.invoke('POST', '/api/ops/sql/explain', {
        body: {
          sql: 'WITH p AS (SELECT id, title FROM pages WHERE title = $1) SELECT * FROM p',
          workspaceId: 'ws-prod',
        },
      })
      assert.equal(res.status, 200)
      const desktopPlan = res.json as SqlExplainResult
      assert.equal(desktopPlan.summary.hasFullScan, true)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

const DOCKER_ENV = {
  ...process.env,
  PATH: `${process.env.PATH ?? ''}:/usr/local/bin:/opt/homebrew/bin`,
}

function resolveDockerBin(): string | null {
  if (process.env.BIU_SKIP_DOCKER_E2E === '1') return null
  for (const bin of ['/usr/local/bin/docker', 'docker']) {
    try {
      execFileSync(bin, ['info', '--format', '{{.ServerVersion}}'], {
        env: DOCKER_ENV,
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

async function waitForPostgres(pgUrl: string, timeoutMs = 20_000): Promise<void> {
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
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  throw new Error(`PostgreSQL did not become ready within ${timeoutMs}ms: ${String(lastErr)}`)
}

describe('executeExplainPlanAsync & parsePostgresExplainPlan (SqlDriverPort)', () => {
  test('parsePostgresExplainPlan classifies Seq Scan, Index Scan, and Sort nodes accurately', () => {
    const steps = parsePostgresExplainPlan([
      {
        Plan: {
          'Node Type': 'Sort',
          'Sort Key': ['updated_at DESC'],
          Plans: [
            {
              'Node Type': 'Hash Join',
              'Join Type': 'Inner',
              Plans: [
                { 'Node Type': 'Seq Scan', 'Relation Name': 'pages', Alias: 'p' },
                { 'Node Type': 'Index Only Scan', 'Index Name': 'idx_meta_rec', 'Relation Name': 'record_meta' },
              ],
            },
          ],
        },
      },
    ])
    assert.equal(steps.length, 4)
    assert.equal(steps[0]!.parent, 0)
    assert.equal(steps[0]!.usesTempBTree, true)
    assert.match(steps[0]!.detail, /Sort.*updated_at DESC/)
    assert.equal(steps[2]!.isFullScan, true)
    assert.match(steps[2]!.detail, /Seq Scan on pages p/)
    assert.equal(steps[3]!.usesIndex, true)
    assert.match(steps[3]!.detail, /Index Only Scan using idx_meta_rec on record_meta/)
  })

  test('executeExplainPlanAsync works on SqliteAsyncDriver (EXPLAIN QUERY PLAN)', async () => {
    const home = makeTempHome()
    const driver = new SqliteAsyncDriver({ path: join(home, 'biu.sqlite') })
    try {
      const fullScan = await executeExplainPlanAsync(
        driver,
        'SELECT * FROM pages ORDER BY title DESC',
      )
      assert.equal(fullScan.summary.hasFullScan, true)
      assert.equal(fullScan.summary.hasTempBTree, true)

      const pkLookup = await executeExplainPlanAsync(driver, 'SELECT id, title FROM pages WHERE id = ?')
      assert.equal(pkLookup.summary.hasFullScan, false)
      assert.ok(pkLookup.summary.indexCount >= 1)
    } finally {
      await driver.close()
    }
  })

  const dockerBin = resolveDockerBin()

  test.skipIf(!dockerBin)(
    'executeExplainPlanAsync and POST /api/ops/sql/explain execute EXPLAIN (FORMAT JSON) natively on PostgreSQL 16',
    async () => {
      const containerId = execFileSync(
        dockerBin!,
        [
          'run',
          '-d',
          '--rm',
          '-e',
          'POSTGRES_USER=biu',
          '-e',
          'POSTGRES_PASSWORD=biu',
          '-e',
          'POSTGRES_DB=biu_explain_test',
          '-p',
          '127.0.0.1::5432',
          'postgres:16-alpine',
        ],
        { env: DOCKER_ENV, encoding: 'utf8', timeout: 20_000 },
      ).trim()
      try {
        const portOut = execFileSync(dockerBin!, ['port', containerId, '5432/tcp'], {
          env: DOCKER_ENV,
          encoding: 'utf8',
          timeout: 5_000,
        }).trim()
        const port = Number(/:(\d+)\s*$/.exec(portOut.split(/\r?\n/)[0] ?? '')?.[1] ?? 0)
        const pgUrl = `postgres://biu:biu@127.0.0.1:${port}/biu_explain_test`
        await waitForPostgres(pgUrl)

        const pgDriver = new PostgresSqlDriver(pgUrl, { max: 4 })
        try {
          const wsDriver = pgDriver.forWorkspace('ws-pg-exp')
          await wsDriver.execRaw(`
            CREATE TABLE IF NOT EXISTS explain_items (
              id TEXT PRIMARY KEY,
              tag TEXT NOT NULL,
              score BIGINT NOT NULL,
              padding TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS idx_explain_items_tag ON explain_items(tag);
          `)
          // Seed enough multi-page rows so PG cost-based planner picks Index Scan for PK lookup
          // and Seq Scan + Sort for unindexed ORDER BY score DESC
          const pad = 'x'.repeat(400)
          await wsDriver.execute(
            `INSERT INTO explain_items (id, tag, score, padding)
             SELECT 'item-' || g, 'tag-' || g, g, ?
             FROM generate_series(1, 500) AS g
             ON CONFLICT DO NOTHING`,
            [pad],
          )
          await wsDriver.execRaw('ANALYZE explain_items')

          const seqSortPlan = await executeExplainPlanAsync(
            pgDriver,
            'SELECT id, score FROM explain_items ORDER BY score DESC',
            'ws-pg-exp',
          )
          assert.equal(seqSortPlan.summary.hasFullScan, true)
          assert.equal(seqSortPlan.summary.hasTempBTree, true)
          assert.ok(seqSortPlan.steps.some((s) => s.detail.includes('Seq Scan')))
          assert.ok(seqSortPlan.steps.some((s) => s.detail.includes('Sort')))

          const idxPlan = await executeExplainPlanAsync(
            pgDriver,
            "SELECT id FROM explain_items WHERE id = 'item-1'",
            'ws-pg-exp',
          )
          assert.equal(idxPlan.summary.hasFullScan, false)
          assert.ok(idxPlan.summary.indexCount >= 1)

          // Verify HTTP route wires ObservabilityService -> SqlDriverPort (PostgreSQL) cleanly
          process.env.BIU_PROFILE = 'desktop'
          const ctx = new Context()
          ctx.provide('sqlDriver')
          ctx.set('sqlDriver', pgDriver)
          const obs = new ObservabilityService(ctx)
          const mock = createMockHttp()
          registerObservabilityRoutes(ctx, mock.http, obs)
          try {
            const res = await mock.invoke('POST', '/api/ops/sql/explain', {
              body: { sql: 'SELECT id, score FROM explain_items ORDER BY score DESC', workspaceId: 'ws-pg-exp' },
            })
            assert.equal(res.status, 200)
            const parsed = DIAGNOSTICS_CONTRACTS.explainSql.response.parse(res.json) as SqlExplainResult
            assert.equal(parsed.summary.hasFullScan, true)
            assert.equal(parsed.summary.hasTempBTree, true)
          } finally {
            await ctx.fiber.dispose()
          }
        } finally {
          await pgDriver.close()
        }
      } finally {
        try {
          execFileSync(dockerBin!, ['rm', '-f', containerId], { env: DOCKER_ENV, stdio: 'ignore', timeout: 10_000 })
        } catch {
          /* ignore */
        }
      }
    },
    60_000,
  )
})
