// @vitest-environment node
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { Context } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { ObservabilityService } from '@biu/host-observability'
import { ChannelService } from './channels.ts'
import { resolveMentionedAgents } from './channel-types.ts'
import type { ChannelAsyncOps } from './channel-async-ops.ts'
import type { ChannelRow } from './channel-types.ts'

describe('core-channels stress, SQL chunking, leak & observability hardening', () => {
  test('600-viewer summary fan-out avoids SQLite variable overflow and stays fast', async () => {
    const db = openAndMigrateBiu(':memory:')
    const sqlDriver = new SqliteAsyncDriver({ path: ':memory:', db, ownsDb: false })
    const ctx = new Context()
    const obs = new ObservabilityService(ctx, { autoInstallFetch: false })
    const service = new ChannelService(ctx, () => ({
      chat: async () => ({ content: 'ok', toolCalls: [] }),
    }), { sqlDriver })

    try {
      const detail = await service.createChannel({ name: 'Big Org Channel', accessMode: 'workspace' })
      const channelId = detail.channel.id

      const viewerIds: string[] = []
      db.exec('BEGIN IMMEDIATE')
      const insAcc = db.prepare(
        `INSERT INTO accounts (id, name, token, password_hash, created_at, email, avatar)
         VALUES (?, ?, ?, '', ?, ?, '')`,
      )
      const insMem = db.prepare(
        `INSERT OR IGNORE INTO channel_members (channel_id, member_type, member_id, role, added_by, added_at)
         VALUES (?, 'account', ?, 'member', 'local', ?)`,
      )
      const now = Date.now()
      for (let i = 0; i < 600; i += 1) {
        const accId = `acc_viewer_${i}`
        viewerIds.push(accId)
        insAcc.run(accId, `Member ${i}`, `tok_${i}`, now, `m${i}@example.com`)
        insMem.run(channelId, accId, now + i)
      }
      db.exec('COMMIT')

      await service.sendMessage(channelId, { text: 'Hello everyone!' })
      const chRow = db.prepare('SELECT * FROM channels WHERE id = ?').get(channelId) as ChannelRow
      const asyncOps = (service as unknown as { asyncOps: ChannelAsyncOps }).asyncOps

      const t0 = performance.now()
      const map = await asyncOps.buildChannelSummariesForViewersAsync(chRow, viewerIds)
      const elapsedMs = performance.now() - t0

      assert.equal(map.size, 600)
      assert.ok(elapsedMs < 1_000, `600-viewer summary fan-out should stay fast, took ${elapsedMs.toFixed(1)}ms`)

      // Observability hooks wired
      const diag = obs.getDiagnostics('15m')
      const prom = await obs.renderPrometheusMetrics()
      assert.match(prom, /biu_channels_activeRuns\s+\d+/)
      assert.match(prom, /biu_channels_runLookupSize\s+\d+/)
      const cacheNames = new Set(diag.caches.map((c) => c.name))
      assert.ok(cacheNames.has('channels.memUploads'))
      assert.ok(cacheNames.has('channels.typingByActor'))
    } finally {
      service.dispose()
      db.close()
    }
  })

  test('resolveMentionedAgents short-circuits O(1) for non-@ messages in large channels', () => {
    const humans = Array.from({ length: 500 }, (_, i) => ({ id: `u_${i}`, name: `Member ${i}` }))
    const agents = Array.from({ length: 30 }, (_, i) => ({ id: `a_${i}`, name: `Agent ${i}` }))

    const t0 = performance.now()
    for (let i = 0; i < 500; i += 1) {
      const res = resolveMentionedAgents(`plain message ${i} without mentions`, [], agents, humans)
      assert.equal(res.agentIds.length, 0)
      assert.equal(res.mentions.length, 0)
    }
    const elapsedMs = performance.now() - t0
    assert.ok(elapsedMs < 50, `500 non-@ messages across 530 members should take <50ms, took ${elapsedMs.toFixed(2)}ms`)

    // Mention parsing still works accurately when '@' is present
    const hit = resolveMentionedAgents('Hey @Agent 12 and @Member 42 please check', [], agents, humans)
    assert.deepEqual(hit.agentIds, ['a_12'])
    assert.ok(hit.mentions.some((m) => m.kind === 'account' && m.id === 'u_42'))
  })

  test('abortAgentQueue cleans up runLookup entries and ChannelAttachmentStore bounds memUploads', async () => {
    const sqlDriver = new SqliteAsyncDriver({ path: ':memory:' })
    const ctx = new Context()
    const service = new ChannelService(
      ctx,
      () => ({
        chat: async (_msgs, _tools, signal) =>
          await new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          }),
      }),
      { sqlDriver },
    )

    try {
      const detail = await service.createChannel({ name: 'Abort Queue Test' })
      const channelId = detail.channel.id
      await service.addMember(channelId, 'agent', 'agent_slow')

      const runner = (service as unknown as {
        runner: {
          enqueueAgentRunAsync: (opts: {
            channelId: string
            workspaceId: string
            agentId: string
            invokerId: string
            originMessageId: string
            senderName: string
            text: string
            hopCount: number
            visitedAgents: Set<string>
          }) => Promise<string | null>
          abortAgentQueue: (ch: string, ag: string) => void
          getQueueStats: () => { activeRuns: number; queuedRuns: number; runLookupSize: number }
        }
      }).runner

      await runner.enqueueAgentRunAsync({
        channelId,
        workspaceId: '',
        agentId: 'agent_slow',
        invokerId: 'u1',
        originMessageId: 'm1',
        senderName: 'U1',
        text: 'first',
        hopCount: 0,
        visitedAgents: new Set(),
      })
      await runner.enqueueAgentRunAsync({
        channelId,
        workspaceId: '',
        agentId: 'agent_slow',
        invokerId: 'u2',
        originMessageId: 'm2',
        senderName: 'U2',
        text: 'second queued',
        hopCount: 0,
        visitedAgents: new Set(),
      })
      assert.equal(runner.getQueueStats().runLookupSize, 2)

      runner.abortAgentQueue(channelId, 'agent_slow')
      assert.equal(runner.getQueueStats().runLookupSize, 0, 'aborted active & queued runs must be evicted from runLookup')
      assert.equal(runner.getQueueStats().queuedRuns, 0)

      // Memory upload store stays bounded at 128 entries
      for (let i = 0; i < 140; i += 1) {
        await service.saveUpload(channelId, {
          name: `file-${i}.txt`,
          mime: 'text/plain',
          data: new Uint8Array(64),
        })
      }
      const attachments = (service as unknown as { attachments: { getMemUploadCacheStats: () => { size: number; maxSize: number } } }).attachments
      assert.ok(attachments.getMemUploadCacheStats().size <= 128)
    } finally {
      service.dispose()
      await sqlDriver.close()
    }
  })
})
