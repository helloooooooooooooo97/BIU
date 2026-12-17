import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { describe, it } from 'vitest'
import { Context } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { CollabStore } from '@biu/host-account/store'
import { ChannelService } from './channels.ts'
import { buildChannelFtsMatchQuery } from './channel-types.ts'

async function makeSearchTestEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'biu-channels-fts5-'))
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  const sqlDriver = new SqliteAsyncDriver({ path: ':memory:', db, ownsDb: false })
  const store = new CollabStore(sqlDriver)
  const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
  const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
  const ws = await store.createWorkspaceAsync(alice.id, 'FTS5 Perf WS')
  await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')

  const fakeCtx = {
    get: (key: string) => (key === 'account' ? { store } : undefined),
    account: { store },
    sessions: { peekSummary: () => null },
    tools: { schemas: () => [], invoke: async () => ({ ok: true }) },
    http: { broadcast: () => undefined, broadcastAccount: () => undefined },
    effect: () => undefined,
  } as unknown as Context

  const service = new ChannelService(
    fakeCtx,
    () => ({ chat: async () => ({ content: 'ok', toolCalls: [] }) }),
    { sqlDriver },
  )

  const asUser = <T>(accountId: string, fn: () => T): T =>
    runWithAccount(accountId, () => runWithRequestWorkspace(ws.id, fn))

  return {
    dir,
    db,
    store,
    ws,
    alice,
    bob,
    service,
    asUser,
    cleanup: () => {
      service.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

describe('Channel Message FTS5 Trigram Search: Correctness, Sync Triggers & 10k Benchmark', () => {
  it('builds safe FTS5 trigram MATCH expressions with quote escaping and short-token fallback', () => {
    assert.equal(buildChannelFtsMatchQuery(''), null)
    assert.equal(buildChannelFtsMatchQuery('   '), null)
    assert.equal(buildChannelFtsMatchQuery('a'), null)
    assert.equal(buildChannelFtsMatchQuery('Q4'), null)
    assert.equal(buildChannelFtsMatchQuery('上线'), null)
    assert.equal(buildChannelFtsMatchQuery('架构设计 方案'), null)
    assert.equal(buildChannelFtsMatchQuery('foo\0bar'), null)

    assert.equal(buildChannelFtsMatchQuery('v2.1'), '"v2.1"')
    assert.equal(buildChannelFtsMatchQuery('上线检查'), '"上线检查"')
    assert.equal(buildChannelFtsMatchQuery('hello world'), '"hello" "world"')
    assert.equal(buildChannelFtsMatchQuery('say "hello"'), '"say" """hello"""')
    assert.equal(buildChannelFtsMatchQuery('NOT NEAR*'), '"NOT" "NEAR*"')
  })

  it('handles CJK/ASCII/attachment search, short-query fallback, edit/soft-delete/hard-delete trigger sync, and channel permissions', async () => {
    const env = await makeSearchTestEnv()
    try {
      const { db, alice, bob, service, asUser } = env

      const sharedCh = (
        await asUser(alice.id, () =>
          service.createChannel({ name: '研发主群', memberAccountIds: [bob.id] }),
        )
      ).channel
      const privateCh = (
        await asUser(alice.id, () =>
          service.createChannel({ name: 'Alice 私密频道' }),
        )
      ).channel

      // 1. Seed mixed messages (CJK, ASCII, quotes, attachments, short tokens, private channel)
      const mCjk = (
        await asUser(alice.id, () =>
          service.sendMessage(sharedCh.id, { text: '今天下午讨论分布式架构设计评审与灰度上线方案' }),
        )
      ).message
      const mAscii = (
        await asUser(bob.id, () =>
          service.sendMessage(sharedCh.id, { text: 'Deploy Pipeline v2.1-beta "zero-downtime" rollout ready' }),
        )
      ).message
      const mAttach = (
        await asUser(alice.id, () =>
          service.sendMessage(sharedCh.id, {
            text: '请查收最新文件',
            attachments: [
              {
                id: 'att-q4',
                name: 'quarterly-report-Q4-财务报表2026.pdf',
                mime: 'application/pdf',
                size: 4096,
                url: '/api/attachments/att-q4',
                kind: 'file',
              },
            ],
          }),
        )
      ).message
      const mShort = (
        await asUser(bob.id, () =>
          service.sendMessage(sharedCh.id, { text: 'OK 收到，Q4 目标明确' }),
        )
      ).message
      const mPrivate = (
        await asUser(alice.id, () =>
          service.sendMessage(privateCh.id, { text: '架构设计评审 绝密预算与 Deploy Pipeline 凭据' }),
        )
      ).message

      // 2. CJK 3+ char substring search via FTS5 + permission scoping
      const bobCjk = await asUser(bob.id, () => service.searchMessages({ q: '架构设计评审' }))
      assert.equal(bobCjk.length, 1)
      assert.equal(bobCjk[0]!.id, mCjk.id)
      assert.equal(bobCjk[0]!.channelId, sharedCh.id)
      assert.equal(bobCjk[0]!.channelName, '研发主群')

      const aliceCjk = await asUser(alice.id, () => service.searchMessages({ q: '架构设计评审' }))
      assert.equal(aliceCjk.length, 2)
      assert.deepEqual(
        new Set(aliceCjk.map((h) => h.id)),
        new Set([mCjk.id, mPrivate.id]),
      )

      // 3. ASCII case-insensitive + double-quote escaping + senderId/channelId filters
      const asciiHits = await asUser(bob.id, () => service.searchMessages({ q: 'DEPLOY PIPELINE' }))
      assert.equal(asciiHits.length, 1)
      assert.equal(asciiHits[0]!.id, mAscii.id)

      const quotedHits = await asUser(bob.id, () => service.searchMessages({ q: '"zero-downtime"' }))
      assert.equal(quotedHits.length, 1)
      assert.equal(quotedHits[0]!.id, mAscii.id)

      const senderFiltered = await asUser(alice.id, () =>
        service.searchMessages({ q: 'Deploy', senderId: bob.id }),
      )
      assert.equal(senderFiltered.length, 1)
      assert.equal(senderFiltered[0]!.id, mAscii.id)

      const channelFiltered = await asUser(alice.id, () =>
        service.searchMessages({ q: '架构设计评审', channelId: privateCh.id }),
      )
      assert.equal(channelFiltered.length, 1)
      assert.equal(channelFiltered[0]!.id, mPrivate.id)

      // 4. Attachment filename search (ASCII + CJK)
      const attAscii = await asUser(bob.id, () => service.searchMessages({ q: 'quarterly-report' }))
      assert.equal(attAscii.length, 1)
      assert.equal(attAscii[0]!.id, mAttach.id)

      const attCjk = await asUser(bob.id, () => service.searchMessages({ q: '财务报表2026' }))
      assert.equal(attCjk.length, 1)
      assert.equal(attCjk[0]!.id, mAttach.id)

      // 5. Short 1-2 char fallback (uses LIKE cleanly)
      const shortCjk = await asUser(bob.id, () => service.searchMessages({ q: '上线' }))
      assert.equal(shortCjk.length, 1)
      assert.equal(shortCjk[0]!.id, mCjk.id)

      const shortAscii = await asUser(bob.id, () => service.searchMessages({ q: 'Q4' }))
      assert.deepEqual(
        new Set(shortAscii.map((h) => h.id)),
        new Set([mAttach.id, mShort.id]),
      )

      // 6. Message edit trigger sync (old phrase removed, new phrase indexed immediately)
      await asUser(bob.id, () =>
        service.editMessage(sharedCh.id, mAscii.id, 'Updated Canary Release v3.0-rc1 ready'),
      )
      assert.equal((await asUser(bob.id, () => service.searchMessages({ q: 'v2.1-beta' }))).length, 0)
      const editedHits = await asUser(bob.id, () => service.searchMessages({ q: 'v3.0-rc1' }))
      assert.equal(editedHits.length, 1)
      assert.equal(editedHits[0]!.id, mAscii.id)

      // 7. Soft-delete via recallMessage removes message from search
      await asUser(alice.id, () => service.recallMessage(sharedCh.id, mCjk.id))
      assert.equal((await asUser(bob.id, () => service.searchMessages({ q: '架构设计评审' }))).length, 0)

      // 8. Soft-delete via direct deleted_at update (without clearing text) also excluded
      db.prepare(`UPDATE channel_messages SET deleted_at = ? WHERE id = ?`).run(Date.now(), mAttach.id)
      assert.equal((await asUser(bob.id, () => service.searchMessages({ q: 'quarterly-report' }))).length, 0)

      // 9. Hard-delete trigger sync keeps FTS5 consistent
      db.prepare(`DELETE FROM channel_messages WHERE id = ?`).run(mAscii.id)
      assert.equal((await asUser(bob.id, () => service.searchMessages({ q: 'v3.0-rc1' }))).length, 0)

      // 10. FTS5 external-content integrity-check passes after inserts + updates + recalls + deletes
      db.prepare(`INSERT INTO channel_messages_fts(channel_messages_fts) VALUES('integrity-check')`).run()

      // 11. Graceful LIKE fallback when channel_messages_fts is unavailable
      db.exec(`
        DROP TRIGGER IF EXISTS channel_messages_fts_ai;
        DROP TRIGGER IF EXISTS channel_messages_fts_ad;
        DROP TRIGGER IF EXISTS channel_messages_fts_au;
        DROP TABLE IF EXISTS channel_messages_fts;
      `)
      const fallbackHits = await asUser(alice.id, () => service.searchMessages({ q: '架构设计评审' }))
      assert.equal(fallbackHits.length, 1)
      assert.equal(fallbackHits[0]!.id, mPrivate.id)
    } finally {
      env.cleanup()
    }
  })

  it('backfills pre-existing messages idempotently when opening a legacy DB without channel_messages_fts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-fts5-backfill-'))
    const dbPath = join(dir, 'biu.sqlite')
    const legacyDb = openAndMigrateBiu(dbPath)
    let aliceId = ''
    let wsId = ''
    try {
      const legacyStore = new CollabStore(new SqliteAsyncDriver({ path: ':memory:', db: legacyDb, ownsDb: false }))
      const alice = await legacyStore.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
      const ws = await legacyStore.createWorkspaceAsync(alice.id, 'Backfill WS')
      aliceId = alice.id
      wsId = ws.id
      const now = Date.now()
      // Simulate pre-v81 legacy DB: drop FTS5 table + triggers before inserting pre-existing rows, and rewind user_version to 80
      legacyDb.exec(`
        DROP TRIGGER IF EXISTS channel_messages_fts_ai;
        DROP TRIGGER IF EXISTS channel_messages_fts_ad;
        DROP TRIGGER IF EXISTS channel_messages_fts_au;
        DROP TABLE IF EXISTS channel_messages_fts;
        PRAGMA user_version = 80;
      `)
      legacyDb.prepare(
        `INSERT INTO channels (id, workspace_id, kind, dm_key, name, topic, access_mode, created_by, created_at, updated_at)
         VALUES ('ch-legacy', ?, 'channel', '', 'Legacy Chat', '', 'workspace', ?, ?, ?)`,
      ).run(ws.id, alice.id, now, now)
      legacyDb.prepare(
        `INSERT INTO channel_messages (id, channel_id, seq, sender_type, sender_id, text, attachments_json, created_at)
         VALUES ('msg-legacy-1', 'ch-legacy', 1, 'account', ?, '历史存量数据迁移回填验证', '[]', ?)`,
      ).run(alice.id, now)
      legacyDb.prepare(
        `INSERT INTO channel_messages (id, channel_id, seq, sender_type, sender_id, text, attachments_json, created_at)
         VALUES ('msg-legacy-2', 'ch-legacy', 2, 'account', ?, 'legacy-backfill-attachment-test', ?, ?)`,
      ).run(alice.id, JSON.stringify([{ id: 'a1', name: 'architecture-spec-v9.pdf', mime: 'application/pdf', size: 100, url: '/u', kind: 'file' }]), now + 1)

      // Ensure channel_messages_fts does NOT exist yet before driver migration runs
      assert.equal(
        legacyDb.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'channel_messages_fts'`).get(),
        undefined,
      )
    } finally {
      legacyDb.close()
    }

    // Reopening via driver migration (v80 -> v81) creates channel_messages_fts + triggers and backfills legacy rows
    const db = openAndMigrateBiu(dbPath)
    try {
      const store = new CollabStore(new SqliteAsyncDriver({ path: ':memory:', db, ownsDb: false }))
      const fakeCtx = {
        get: (key: string) => (key === 'account' ? { store } : undefined),
        account: { store },
        sessions: { peekSummary: () => null },
        tools: { schemas: () => [], invoke: async () => ({ ok: true }) },
        http: { broadcast: () => undefined, broadcastAccount: () => undefined },
        effect: () => undefined,
      } as unknown as Context

      const sqlDriver1 = new SqliteAsyncDriver({ path: ':memory:', db, ownsDb: false })
      const service1 = new ChannelService(
        fakeCtx,
        () => ({ chat: async () => ({ content: 'ok', toolCalls: [] }) }),
        { sqlDriver: sqlDriver1 },
      )
      try {
        const hitsCjk = await runWithAccount(aliceId, () =>
          runWithRequestWorkspace(wsId, () => service1.searchMessages({ q: '迁移回填验证' })),
        )
        assert.equal(hitsCjk.length, 1)
        assert.equal(hitsCjk[0]!.id, 'msg-legacy-1')

        const hitsAtt = await runWithAccount(aliceId, () =>
          runWithRequestWorkspace(wsId, () => service1.searchMessages({ q: 'architecture-spec-v9' })),
        )
        assert.equal(hitsAtt.length, 1)
        assert.equal(hitsAtt[0]!.id, 'msg-legacy-2')
      } finally {
        service1.dispose()
      }

      // Opening a second ChannelService on the same DB must be idempotent (no duplicate FTS entries)
      const sqlDriver2 = new SqliteAsyncDriver({ path: ':memory:', db, ownsDb: false })
      const service2 = new ChannelService(
        fakeCtx,
        () => ({ chat: async () => ({ content: 'ok', toolCalls: [] }) }),
        { sqlDriver: sqlDriver2 },
      )
      try {
        const hitsAgain = await runWithAccount(aliceId, () =>
          runWithRequestWorkspace(wsId, () => service2.searchMessages({ q: '迁移回填验证' })),
        )
        assert.equal(hitsAgain.length, 1)
        db.prepare(`INSERT INTO channel_messages_fts(channel_messages_fts) VALUES('integrity-check')`).run()
      } finally {
        service2.dispose()
      }
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('benchmarks 10,000 channel messages: FTS5 trigram vastly outperforms legacy LIKE full-table scan on ASCII & CJK', async () => {
    const env = await makeSearchTestEnv()
    try {
      const { db, alice, bob, service, asUser } = env
      const ch = (
        await asUser(alice.id, () =>
          service.createChannel({ name: '10k Perf Channel', memberAccountIds: [bob.id] }),
        )
      ).channel

      // Trigger schema + FTS5 creation once before bulk seed
      await asUser(alice.id, () => service.listMessages(ch.id, alice.id, 1))

      const TOTAL = 10_000
      const baseTs = 1_700_000_000_000
      const fillerEn = [
        'Weekly sprint retrospective discussing database throughput and frontend rendering latency improvements across modules.',
        'Investigating telemetry spikes during peak traffic window and adjusting worker pool concurrency parameters.',
        'Updated CI pipeline caching strategy to reduce build times and stabilize integration test execution.',
        'Reviewing pull request feedback for storage serialization and incremental synchronization protocol.',
      ]
      const fillerZh = [
        '本周迭代回顾：讨论数据库吞吐优化、缓存命中率提升以及前端列表虚拟滚动渲染性能改进方案。',
        '排查高峰期链路延迟波动，调整异步任务队列并发上限并补充关键指标监控告警规则。',
        '同步客户端离线草稿持久化机制与多标签页状态一致性验收结论，准备进入灰度发布阶段。',
        '梳理跨团队协作接口变更清单，补充回归测试用例并确认下周全量上线时间窗口。',
      ]

      const insertStmt = db.prepare(
        `INSERT INTO channel_messages (
          id, channel_id, seq, sender_type, sender_id, reply_to_id, thread_root_id,
          text, mentions_json, attachments_json, trace_id, ephemeral_to, meta_json,
          pinned_at, pinned_by, edited_at, deleted_at, created_at
        ) VALUES (?, ?, ?, 'account', ?, '', '', ?, '[]', ?, '', '', '{}', 0, '', 0, 0, ?)`,
      )

      db.exec('BEGIN IMMEDIATE')
      try {
        for (let i = 1; i <= TOTAL; i += 1) {
          const sender = i % 2 === 0 ? alice.id : bob.id
          let text = `${fillerEn[i % fillerEn.length]} ${fillerZh[i % fillerZh.length]} [batch-${i}]`
          let attachmentsJson = '[]'
          if (i % 100 === 0) {
            attachmentsJson = JSON.stringify([
              {
                id: `att-${i}`,
                name: `report-segment-${i}.pdf`,
                mime: 'application/pdf',
                size: 1024 * (i % 50),
                url: `/api/attachments/att-${i}`,
                kind: 'file',
              },
            ])
          }
          // Plant rare needles in 5 specific messages out of 10,000
          if (i === 1234 || i === 3456 || i === 5678 || i === 7890 || i === 9999) {
            text = `Urgent incident #${i}: QuantumHyperdriveCompiler failover verified | 量子超引擎核心调度模块热修复完成`
            attachmentsJson = JSON.stringify([
              {
                id: `att-needle-${i}`,
                name: `hyperdrive-postmortem-${i}.pdf`,
                mime: 'application/pdf',
                size: 8192,
                url: `/api/attachments/att-needle-${i}`,
                kind: 'file',
              },
            ])
          }
          insertStmt.run(`m-${i}`, ch.id, i, sender, text, attachmentsJson, baseTs + i * 1000)
        }
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }

      // Verify EXPLAIN QUERY PLAN uses FTS5 virtual table + integer PK lookup (no full table SCAN)
      const ftsPlan = (
        db
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT m.*
             FROM channel_messages_fts fts
             CROSS JOIN channel_messages m ON m.rowid = fts.rowid
             WHERE channel_messages_fts MATCH ?
               AND m.channel_id IN (?)
               AND m.ephemeral_to = ''
               AND m.deleted_at = 0
             ORDER BY m.created_at DESC, m.seq DESC
             LIMIT 20`,
          )
          .all('"QuantumHyperdriveCompiler"', ch.id) as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join(' | ')
      assert.match(ftsPlan, /VIRTUAL TABLE INDEX/i)
      assert.match(ftsPlan, /SEARCH m USING INTEGER PRIMARY KEY/i)

      const runLegacyLikeSql = (query: string) => {
        const pat = `%${query.replace(/[%_\\]/g, '\\$&')}%`
        return db
          .prepare(
            `SELECT m.* FROM channel_messages m
             WHERE m.channel_id IN (?)
               AND m.ephemeral_to = ''
               AND m.deleted_at = 0
               AND (
                 m.text LIKE ? ESCAPE '\\'
                 OR (m.attachments_json != '' AND m.attachments_json != '[]' AND m.attachments_json LIKE ? ESCAPE '\\')
               )
             ORDER BY m.created_at DESC, m.seq DESC
             LIMIT 20`,
          )
          .all(ch.id, pat, pat) as Array<{ id: string }>
      }

      const runFtsSql = (query: string) => {
        const matchExpr = buildChannelFtsMatchQuery(query)!
        return db
          .prepare(
            `SELECT m.*
             FROM channel_messages_fts fts
             CROSS JOIN channel_messages m ON m.rowid = fts.rowid
             WHERE channel_messages_fts MATCH ?
               AND m.channel_id IN (?)
               AND m.ephemeral_to = ''
               AND m.deleted_at = 0
             ORDER BY m.created_at DESC, m.seq DESC
             LIMIT 20`,
          )
          .all(matchExpr, ch.id) as Array<{ id: string }>
      }

      const asciiQuery = 'QuantumHyperdriveCompiler'
      const cjkQuery = '量子超引擎核心调度'
      const attQuery = 'hyperdrive-postmortem'

      // Verify exact result parity & ordering (DESC by created_at/seq)
      const expectedIds = ['m-9999', 'm-7890', 'm-5678', 'm-3456', 'm-1234']
      assert.deepEqual(
        (await asUser(alice.id, () => service.searchMessages({ q: asciiQuery }))).map((h) => h.id),
        expectedIds,
      )
      assert.deepEqual(
        (await asUser(alice.id, () => service.searchMessages({ q: cjkQuery }))).map((h) => h.id),
        expectedIds,
      )
      assert.deepEqual(
        (await asUser(alice.id, () => service.searchMessages({ q: attQuery }))).map((h) => h.id),
        expectedIds,
      )
      assert.deepEqual(
        runLegacyLikeSql(asciiQuery).map((r) => r.id),
        expectedIds,
      )
      assert.deepEqual(
        runLegacyLikeSql(cjkQuery).map((r) => r.id),
        expectedIds,
      )

      // Warm up SQLite page caches, prepared statements, and end-to-end service paths
      for (let w = 0; w < 3; w += 1) {
        runFtsSql(asciiQuery)
        runFtsSql(cjkQuery)
        runLegacyLikeSql(asciiQuery)
        runLegacyLikeSql(cjkQuery)
        await asUser(alice.id, () => service.searchMessages({ q: asciiQuery }))
        await asUser(alice.id, () => service.searchMessages({ q: cjkQuery }))
      }

      const ROUNDS = 5
      const ITERATIONS = 6

      const median = (values: number[]) => {
        const sorted = [...values].sort((a, b) => a - b)
        const mid = Math.floor(sorted.length / 2)
        return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
      }

      const measureBatch = (fn: () => void) => {
        const t0 = performance.now()
        for (let k = 0; k < ITERATIONS; k += 1) fn()
        return (performance.now() - t0) / ITERATIONS
      }

      const measureBatchAsync = async (fn: () => Promise<unknown>) => {
        const t0 = performance.now()
        for (let k = 0; k < ITERATIONS; k += 1) await fn()
        return (performance.now() - t0) / ITERATIONS
      }

      // Interleave rounds across LIKE / FTS5 / end-to-end service and take the median across
      // rounds so transient GC pauses or OS scheduler preemption under parallel vitest load
      // cannot skew a single measurement.
      const asciiLikeSamples: number[] = []
      const asciiFtsSamples: number[] = []
      const cjkLikeSamples: number[] = []
      const cjkFtsSamples: number[] = []
      const serviceAsciiSamples: number[] = []
      const serviceCjkSamples: number[] = []

      for (let round = 0; round < ROUNDS; round += 1) {
        asciiLikeSamples.push(measureBatch(() => runLegacyLikeSql(asciiQuery)))
        asciiFtsSamples.push(measureBatch(() => runFtsSql(asciiQuery)))
        serviceAsciiSamples.push(
          await measureBatchAsync(() => asUser(alice.id, () => service.searchMessages({ q: asciiQuery }))),
        )
        cjkLikeSamples.push(measureBatch(() => runLegacyLikeSql(cjkQuery)))
        cjkFtsSamples.push(measureBatch(() => runFtsSql(cjkQuery)))
        serviceCjkSamples.push(
          await measureBatchAsync(() => asUser(alice.id, () => service.searchMessages({ q: cjkQuery }))),
        )
      }

      const asciiLikeMs = median(asciiLikeSamples)
      const asciiFtsMs = median(asciiFtsSamples)
      const cjkLikeMs = median(cjkLikeSamples)
      const cjkFtsMs = median(cjkFtsSamples)
      const serviceAsciiMs = median(serviceAsciiSamples)
      const serviceCjkMs = median(serviceCjkSamples)

      const asciiSpeedup = asciiLikeMs / Math.max(asciiFtsMs, 0.001)
      const cjkSpeedup = cjkLikeMs / Math.max(cjkFtsMs, 0.001)

      console.info(
        `[FTS5 10k benchmark] ASCII (median of ${ROUNDS}x${ITERATIONS}): FTS5=${asciiFtsMs.toFixed(3)}ms vs LIKE=${asciiLikeMs.toFixed(3)}ms (${asciiSpeedup.toFixed(1)}x) | ` +
          `CJK: FTS5=${cjkFtsMs.toFixed(3)}ms vs LIKE=${cjkLikeMs.toFixed(3)}ms (${cjkSpeedup.toFixed(1)}x) | ` +
          `End-to-end service.searchMessages: ASCII=${serviceAsciiMs.toFixed(3)}ms, CJK=${serviceCjkMs.toFixed(3)}ms`,
      )

      assert.ok(
        asciiFtsMs < asciiLikeMs / 5,
        `expected ASCII FTS5 (${asciiFtsMs.toFixed(3)}ms) to be >5x faster than LIKE (${asciiLikeMs.toFixed(3)}ms)`,
      )
      assert.ok(
        cjkFtsMs < cjkLikeMs / 5,
        `expected CJK FTS5 (${cjkFtsMs.toFixed(3)}ms) to be >5x faster than LIKE (${cjkLikeMs.toFixed(3)}ms)`,
      )
      assert.ok(
        serviceAsciiMs < asciiLikeMs,
        `expected end-to-end ASCII searchMessages (${serviceAsciiMs.toFixed(3)}ms) < LIKE SQL (${asciiLikeMs.toFixed(3)}ms)`,
      )
      assert.ok(
        serviceCjkMs < cjkLikeMs,
        `expected end-to-end CJK searchMessages (${serviceCjkMs.toFixed(3)}ms) < LIKE SQL (${cjkLikeMs.toFixed(3)}ms)`,
      )
    } finally {
      env.cleanup()
    }
  }, 30_000)
})
