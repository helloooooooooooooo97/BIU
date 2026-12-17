/** @vitest-environment node */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { afterAll, afterEach, describe, test } from 'vitest'
import { Context } from 'cordis'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { PostgresSqlDriver } from '@biu/host-drivers-cloud/pg-driver'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import * as mcpPlugin from './index.ts'
import type { McpService } from './index.ts'
import { readMcpConfig, readMcpConfigAsync, writeMcpConfig, writeMcpConfigAsync } from './config.ts'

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

async function createMcpPod(sqlDriver?: SqlDriverPort): Promise<{ mcp: McpService; dispose: () => Promise<void> }> {
  const ctx = new Context()
  ctx.provide('tools')
  ctx.set('tools', { register: () => {} } as never)
  ctx.provide('database')
  ctx.set('database', { register: () => {} } as never)
  if (sqlDriver) {
    ctx.provide('sqlDriver')
    ctx.set('sqlDriver', sqlDriver)
  }
  const fork = ctx.plugin(mcpPlugin)
  await fork
  return {
    mcp: ctx.get('mcp') as unknown as McpService,
    dispose: async () => {
      await fork.dispose()
    },
  }
}

describe('core-mcp cloud SQL persistence & desktop JSON compatibility', () => {
  const tempDirs: string[] = []
  let containerId = ''
  const dockerBin = resolveDockerBin()
  const origEnv = {
    BIU_ONLINE: process.env.BIU_ONLINE,
    BIU_HOME: process.env.BIU_HOME,
    BIU_DATA_DIR: process.env.BIU_DATA_DIR,
    BIU_MCP_CONFIG: process.env.BIU_MCP_CONFIG,
  }

  afterEach(() => {
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  afterAll(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    if (containerId && dockerBin) {
      try {
        execFileSync(dockerBin, ['rm', '-f', containerId], { env: DOCKER_ENV, stdio: 'ignore', timeout: 10_000 })
      } catch {
        /* ignore */
      }
      containerId = ''
    }
  })

  test('desktop mode persists MCP configs in local mcp.json alongside SqliteAsyncDriver', async () => {
    const root = mkdtempSync(join(tmpdir(), 'biu-mcp-desktop-'))
    tempDirs.push(root)
    delete process.env.BIU_ONLINE
    process.env.BIU_HOME = root
    process.env.BIU_DATA_DIR = join(root, '.biu')
    process.env.BIU_MCP_CONFIG = join(root, '.biu', 'mcp.json')

    const sqliteDriver = new SqliteAsyncDriver({ path: join(root, '.biu', 'biu.sqlite') })
    const pod = await createMcpPod(sqliteDriver)
    try {
      await pod.mcp.upsert({
        id: 'local-remote',
        transport: 'http',
        url: 'https://example.invalid/mcp',
        headers: { Authorization: 'Bearer desktop-tok' },
        enabled: false,
      })
      assert.equal(existsSync(join(root, '.biu', 'mcp.json')), true)
      const listed = await pod.mcp.listServersAsync()
      assert.ok(listed.some((s) => s.id === 'local-remote' && s.url === 'https://example.invalid/mcp'))
      await pod.mcp.remove('local-remote')
    } finally {
      await pod.dispose()
      await sqliteDriver.close()
    }
  })

  test('cloud mode without SqlDriverPort never reads/writes local mcp.json or .user-enabled files on Pod disk', async () => {
    const root = mkdtempSync(join(tmpdir(), 'biu-mcp-cloud-no-sql-'))
    tempDirs.push(root)
    process.env.BIU_ONLINE = '1'
    process.env.BIU_HOME = root
    process.env.BIU_DATA_DIR = join(root, '.biu')
    delete process.env.BIU_MCP_CONFIG

    assert.deepEqual(readMcpConfig(join(root, '.biu', 'mcp.json')), [])
    assert.deepEqual(await readMcpConfigAsync(join(root, '.biu', 'mcp.json')), [])
    assert.throws(
      () => writeMcpConfig([], join(root, '.biu', 'mcp.json')),
      /Local mcp\.json disk persistence is forbidden in cloud mode/,
    )
    await assert.rejects(
      () => writeMcpConfigAsync([], join(root, '.biu', 'mcp.json')),
      /Local mcp\.json disk persistence is forbidden in cloud mode/,
    )

    const pod = await createMcpPod(undefined)
    try {
      await runWithRequestWorkspace('ws-cloud-nosql', () =>
        runWithAccount('acc-alice', async () => {
          await pod.mcp.restore()
          await pod.mcp.upsert({
            id: 'mem-http',
            transport: 'http',
            url: 'https://mem.example.invalid/mcp',
            enabled: false,
          })
          await pod.mcp.setEnabled('mem-http', false)
          await pod.mcp.setToolFilterAsync('mem-http', { allow: ['ping'], deny: [] })
          const listed = await pod.mcp.listServersAsync()
          assert.equal(listed.some((s) => s.id === 'mem-http'), true)
          await pod.mcp.remove('mem-http')
        }),
      )
      assert.deepEqual(readdirSync(root), [], 'cloud mode without SqlDriverPort must create ZERO local files or dirs')
    } finally {
      await pod.dispose()
    }
  })

  test.skipIf(!dockerBin)(
    'cloud mode shares per-workspace MCP server configs across replicas via PostgreSQL 16 with ZERO local JSON files',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'biu-mcp-cloud-pg-'))
      tempDirs.push(root)
      process.env.BIU_ONLINE = '1'
      process.env.BIU_HOME = root
      process.env.BIU_DATA_DIR = join(root, '.biu')
      delete process.env.BIU_MCP_CONFIG

      containerId = execFileSync(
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
          'POSTGRES_DB=biu_mcp_cloud_test',
          '-p',
          '127.0.0.1::5432',
          'postgres:16-alpine',
        ],
        { env: DOCKER_ENV, encoding: 'utf8', timeout: 20_000 },
      ).trim()
      const portOut = execFileSync(dockerBin!, ['port', containerId, '5432/tcp'], {
        env: DOCKER_ENV,
        encoding: 'utf8',
        timeout: 5_000,
      }).trim()
      const port = Number(/:(\d+)\s*$/.exec(portOut.split(/\r?\n/)[0] ?? '')?.[1] ?? 0)
      const pgUrl = `postgres://biu:biu@127.0.0.1:${port}/biu_mcp_cloud_test`
      await waitForPostgres(pgUrl)

      const pgDriver = new PostgresSqlDriver(pgUrl, { max: 6 })
      const podA = await createMcpPod(pgDriver)
      const podB = await createMcpPod(pgDriver)
      try {
        // Pod A creates an HTTP MCP server in ws-cloud-a and an SSE server in ws-cloud-b
        await runWithRequestWorkspace('ws-cloud-a', () =>
          runWithAccount('acc-alice', async () => {
            await podA.mcp.upsert({
              id: 'docs-http',
              transport: 'http',
              url: 'https://mcp-a.example.invalid/rpc',
              headers: { 'X-Api-Key': 'secret-a' },
              enabled: false,
            })
            await podA.mcp.setToolFilterAsync('docs-http', { allow: ['search_*'], deny: ['search_admin'] })
          }),
        )
        await runWithRequestWorkspace('ws-cloud-b', () =>
          runWithAccount('acc-bob', async () => {
            await podA.mcp.upsert({
              id: 'events-sse',
              transport: 'sse',
              url: 'https://mcp-b.example.invalid/sse',
              enabled: false,
            })
          }),
        )

        // ZERO local JSON files or directories created!
        assert.deepEqual(readdirSync(root), [], 'cloud mode must NOT write local mcp.json or .user-enabled files')

        // Pod B (completely separate replica) sees ws-cloud-a's config & tool filters, isolated from ws-cloud-b
        await runWithRequestWorkspace('ws-cloud-a', () =>
          runWithAccount('acc-alice', async () => {
            const listA = await podB.mcp.listServersAsync()
            assert.equal(listA.some((s) => s.id === 'docs-http'), true)
            assert.equal(listA.some((s) => s.id === 'events-sse'), false)
            const cfg = await podB.mcp.configOfAsync('docs-http')
            assert.equal(cfg.transport, 'http')
            assert.equal(cfg.url, 'https://mcp-a.example.invalid/rpc')
            assert.deepEqual(cfg.headers, { 'X-Api-Key': 'secret-a' })
            assert.deepEqual(cfg.tools, { allow: ['search_*'], deny: ['search_admin'] })

            // Rename on Pod B -> Pod A immediately sees renamed config via SQL
            await podB.mcp.rename('docs-http', 'docs-http-v2')
          }),
        )

        await runWithRequestWorkspace('ws-cloud-a', () =>
          runWithAccount('acc-alice', async () => {
            const listOnA = await podA.mcp.listServersAsync()
            assert.equal(listOnA.some((s) => s.id === 'docs-http'), false)
            assert.equal(listOnA.some((s) => s.id === 'docs-http-v2'), true)
            await podA.mcp.remove('docs-http-v2')
          }),
        )

        // Pod B sees removal immediately
        await runWithRequestWorkspace('ws-cloud-a', () =>
          runWithAccount('acc-alice', async () => {
            const afterDel = await podB.mcp.listServersAsync()
            assert.equal(afterDel.some((s) => s.id === 'docs-http-v2'), false)
          }),
        )

        // Still ZERO local files!
        assert.deepEqual(readdirSync(root), [])
      } finally {
        await podA.dispose()
        await podB.dispose()
        await pgDriver.close()
      }
    },
    60_000,
  )
})
