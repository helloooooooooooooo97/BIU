import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from 'cordis'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessionsPlugin from '@biu/host-sessions'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { DatabaseService } from './index.ts'
import { AgentDbCompact } from './agent-payload.ts'

test('DatabaseService db_create/db_update/db_read/db_list/db_stat on /agents preserves acpModel and acpConfigOptions objects end-to-end', async () => {
  const ctx = new Context()
  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  const db = new DatabaseService(ctx).setSqlDriver(driver, { ownsDriver: true })
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessionsPlugin)

  const compact = new AgentDbCompact()
  try {
    // 1. db_stat /agents exposes writable acpModel, acpConfigOptions, and updated blurb
    const stat = await db.stat('/agents')
    assert.equal(stat.kind, 'collection')
    assert.equal(stat.schema.fields.acpModel?.writable, true)
    assert.equal(stat.schema.fields.acpConfigOptions?.writable, true)
    const compactStat = compact.query(stat) as {
      blurb?: string
      schema?: { fields?: Record<string, { type?: string; example?: unknown; writable?: boolean }> }
    }
    assert.match(compactStat.blurb ?? '', /acpConfigOptions/)
    assert.match(compactStat.blurb ?? '', /\{"model":"gemini-helium","thought_level":"high"\}/)
    assert.deepEqual(compactStat.schema?.fields?.acpConfigOptions?.example, {
      model: 'gemini-helium',
      thought_level: 'high',
    })
    assert.notEqual(compactStat.schema?.fields?.acpModel?.writable, false)
    assert.notEqual(compactStat.schema?.fields?.acpConfigOptions?.writable, false)

    // 2. db_create /agents passing plain object acpConfigOptions
    const created = await db.create('/agents', [
      {
        id: 'mcp-agy-1',
        title: 'Helium Worker',
        runtime: 'acp',
        acpCommand: 'agy acp',
        acpConfigOptions: { model: 'gemini-helium', thought_level: 'high' },
      },
    ])
    assert.equal(created.kind, 'created')
    const createdVal = created.items[0]?.value
    assert.equal(createdVal?.runtime, 'acp')
    assert.equal(createdVal?.acpCommand, 'agy acp')
    assert.equal(createdVal?.acpModel, 'gemini-helium')
    assert.deepEqual(createdVal?.acpConfigOptions, { model: 'gemini-helium', thought_level: 'high' })

    // 3. db_read & db_list via AgentDbCompact return acpConfigOptions as object (not stringified)
    const read1 = compact.query(await db.read('/agents/mcp-agy-1')) as {
      value?: Record<string, unknown>
    }
    assert.equal(read1.value?.acpModel, 'gemini-helium')
    assert.deepEqual(read1.value?.acpConfigOptions, { model: 'gemini-helium', thought_level: 'high' })
    assert.equal(typeof read1.value?.acpConfigOptions, 'object')

    const listed = compact.query(await db.list('/agents')) as {
      columns?: string[]
      rows?: unknown[][]
    }
    const optsCol = listed.columns?.indexOf('acpConfigOptions') ?? -1
    assert.ok(optsCol >= 0)
    const row = listed.rows?.find((r) => r[0] === 'mcp-agy-1')
    assert.deepEqual(row?.[optsCol], { model: 'gemini-helium', thought_level: 'high' })

    // 4. db_update merging acpConfigOptions, deleting one key via null, and clearing all via null
    await db.update('/agents/mcp-agy-1', { acpConfigOptions: { thought_level: 'medium' } })
    const read2 = await db.read('/agents/mcp-agy-1')
    assert.equal(read2.kind, 'record')
    assert.deepEqual(read2.value.acpConfigOptions, { model: 'gemini-helium', thought_level: 'medium' })

    await db.update('/agents/mcp-agy-1', { acpConfigOptions: { thought_level: null } })
    const read3 = await db.read('/agents/mcp-agy-1')
    assert.equal(read3.kind, 'record')
    assert.deepEqual(read3.value.acpConfigOptions, { model: 'gemini-helium' })

    await db.update('/agents/mcp-agy-1', { acpConfigOptions: null })
    const read4 = await db.read('/agents/mcp-agy-1')
    assert.equal(read4.kind, 'record')
    assert.equal(read4.value.acpConfigOptions, undefined)
    assert.equal(read4.value.acpCommand, 'agy acp')

    // 5. Invalid acpConfigOptions rejected cleanly through DatabaseService
    await assert.rejects(
      () => db.update('/agents/mcp-agy-1', { acpConfigOptions: ['bad'] }),
      /invalid acpConfigOptions/,
    )
    await assert.rejects(
      () => db.update('/agents/mcp-agy-1', { acpConfigOptions: { model: 123 } }),
      /invalid acpConfigOptions\.model/,
    )
  } finally {
    await ctx.fiber.dispose()
  }
})
