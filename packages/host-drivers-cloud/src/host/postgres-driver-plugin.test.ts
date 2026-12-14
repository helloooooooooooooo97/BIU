import assert from 'node:assert/strict'
import { Context } from 'cordis'
import type { Pool, PoolClient, QueryResult } from 'pg'
import { test } from 'vitest'
import { getSqlDriverPort } from '@biu/host-runtime/ports'
import { DEFAULT_PG_POOL_MAX, PostgresSqlDriver } from './pg-driver.ts'
import * as postgresDriverPlugin from './postgres-driver-plugin.ts'

function createMockPgPool() {
  let endCalls = 0
  const runQuery = async (sql: string): Promise<QueryResult> => ({
    command: 'SELECT',
    rowCount: 1,
    oid: 0,
    fields: [],
    rows: sql.includes('SELECT 1') ? [{ ok: 1 }] : [],
  })
  const pool = {
    on: () => pool,
    query: (sql: string) => runQuery(sql),
    connect: async (): Promise<PoolClient> =>
      ({
        query: (sql: string) => runQuery(sql),
        release: () => undefined,
      }) as unknown as PoolClient,
    end: async () => {
      endCalls += 1
    },
  } as unknown as Pool
  return { pool, getEndCalls: () => endCalls }
}

test('@biu/host-drivers-cloud/postgres registers PostgresSqlDriver on ctx.sqlDriver and closes pool on dispose', async () => {
  const mock = createMockPgPool()
  const ctx = new Context()
  const fork = ctx.plugin(postgresDriverPlugin, {
    env: {
      BIU_ONLINE: '1',
      DATABASE_URL: 'postgres://biu:secret@127.0.0.1:5432/biu',
    },
    pgOptions: { pool: mock.pool, autoEnsureSchema: false },
  })
  await fork

  const port = getSqlDriverPort(ctx)
  assert.ok(port)
  assert.equal(port.driver, 'postgres')
  assert.equal(port.dialect, 'postgres')
  assert.equal(port.isDistributed, true)
  assert.equal((await port.healthCheck()).ok, true)

  await fork.dispose()
  assert.equal(mock.getEndCalls(), 1)
})

test('@biu/host-drivers-cloud/postgres refuses to boot without a valid PostgreSQL connection URL', () => {
  const badEnvs: NodeJS.ProcessEnv[] = [
    {},
    { BIU_ONLINE: '1' },
    { BIU_DATABASE_URL: 'sqlite:/data/biu.sqlite' },
    { DATABASE_URL: 'file:/tmp/biu.sqlite' },
  ]
  for (const env of badEnvs) {
    const ctx = new Context()
    assert.throws(
      () => new postgresDriverPlugin.PostgresDriverService(ctx, { env }),
      /Cloud deployments require PostgreSQL 16/,
    )
  }
})

test('@biu/host-drivers-cloud/postgres and PostgresSqlDriver default BIU_PG_POOL_MAX to 20 and honor env overrides', async () => {
  assert.equal(DEFAULT_PG_POOL_MAX, 20)
  assert.equal(postgresDriverPlugin.DEFAULT_PG_POOL_MAX, 20)

  const directDriver = new PostgresSqlDriver('postgres://biu:secret@127.0.0.1:5432/biu', {
    autoEnsureSchema: false,
  })
  const ctxDefault = new Context()
  const svcDefault = new postgresDriverPlugin.PostgresDriverService(ctxDefault, {
    env: { DATABASE_URL: 'postgres://biu:secret@127.0.0.1:5432/biu' },
    pgOptions: { autoEnsureSchema: false },
  })
  const ctxOverride = new Context()
  const svcOverride = new postgresDriverPlugin.PostgresDriverService(ctxOverride, {
    env: {
      DATABASE_URL: 'postgres://biu:secret@127.0.0.1:5432/biu',
      BIU_PG_POOL_MAX: '10',
    },
    pgOptions: { autoEnsureSchema: false },
  })

  try {
    const getPoolMax = (driver: unknown): number | undefined => {
      const inner = (driver as { inner?: unknown }).inner ?? driver
      const state = (inner as { state?: { pool?: { options?: { max?: number } } } }).state
      return state?.pool?.options?.max
    }
    assert.equal(getPoolMax(directDriver), 20)
    assert.equal(getPoolMax(svcDefault), 20)
    assert.equal(getPoolMax(svcOverride), 10)
  } finally {
    await directDriver.close()
    await svcDefault.close()
    await svcOverride.close()
  }
})
