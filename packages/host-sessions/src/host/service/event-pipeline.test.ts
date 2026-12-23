/** @vitest-environment node */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { SESSION_FORMAT_VERSION, type SessionEvent, type SessionRecord } from '@biu/types/session'
import * as sessionStorePlugin from '../store/index.ts'
import { SessionEventPipeline } from './event-pipeline.ts'
import { SessionCacheStore } from './session-cache.ts'
import { SessionLifecycleController } from './session-lifecycle.ts'
import { SessionVisibilityController } from './workspace-visibility.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function createPipelineHarness(opts?: {
  batchMs?: number
  maxBatchEvents?: number
  partialCheckpointThresholdMs?: number
  partialCheckpointIntervalMs?: number
}) {
  const dir = mkdtempSync(join(tmpdir(), 'biu-event-pipeline-'))
  dirs.push(dir)
  const dbPath = join(dir, 'biu.sqlite')
  const ctx = new Context()
  await ctx.plugin(sessionStorePlugin, {
    driver: 'sqlite',
    sqlDriver: new SqliteAsyncDriver({ path: dbPath }),
    ownsSqlDriver: true,
  })
  let disposed = false
  let saveCount = 0
  const origSave = ctx.sessionStore.save.bind(ctx.sessionStore)
  ctx.sessionStore.save = async (rec: SessionRecord) => {
    saveCount += 1
    return origSave(rec)
  }

  const visibility = new SessionVisibilityController(ctx)
  let pipeline!: SessionEventPipeline
  const cacheStore = new SessionCacheStore({
    getSummaryScope: () => visibility.summaryCacheScopeKey(),
    isPinned: (id) => pipeline.hasPersistTimer(id),
    idleTtlMs: 0,
  })
  let lifecycle!: SessionLifecycleController
  pipeline = new SessionEventPipeline(
    ctx,
    cacheStore,
    {
      isDisposed: () => disposed,
      runWithObs: (_label, fn) => fn(),
      require: (id) => lifecycle.require(id),
      persist: (record) => lifecycle.persist(record),
    },
    opts,
  )
  lifecycle = new SessionLifecycleController(ctx, {
    cacheStore,
    eventPipeline: pipeline,
    visibility,
    healOpenTurnsOnLoad: async (r) => r,
  })

  const cleanup = async () => {
    disposed = true
    pipeline.flushAndDisposeTimers()
    await ctx.fiber.dispose()
  }

  return {
    ctx,
    dbPath,
    cacheStore,
    pipeline,
    lifecycle,
    getSaveCount: () => saveCount,
    resetSaveCount: () => {
      saveCount = 0
    },
    cleanup,
  }
}

test('partial tool/result skips SQL persistence (persistMode=none) while emitting WS deltas and checkpointing long-running streams', async () => {
  const h = await createPipelineHarness({
    batchMs: 50,
    partialCheckpointThresholdMs: 100,
    partialCheckpointIntervalMs: 50,
  })
  try {
    const rec = await h.lifecycle.create('s-partial')
    h.resetSaveCount()
    const emitted: SessionEvent[] = []
    h.ctx.on('agent/event', (payload: { agentId: string; event: SessionEvent }) => {
      emitted.push(payload.event)
    })

    // Rapid partial tool/result updates: ZERO SQLite writes!
    await h.pipeline.append(rec.id, { type: 'tool/result', id: 't1', name: 'bash', ok: true, detail: 'line1\n', partial: true })
    await h.pipeline.append(rec.id, { type: 'tool/result', id: 't1', name: 'bash', ok: true, detail: 'line1\nline2\n', partial: true })
    await new Promise((r) => setTimeout(r, 70))
    assert.equal(h.getSaveCount(), 0, 'short partial tool/result updates must execute 0 SQLite writes')
    assert.equal(emitted.length, 2)
    assert.equal((emitted[1] as { detailDelta?: string }).detailDelta, 'line2\n')

    // After thresholdMs (100ms), long-running partial stream triggers a crash checkpoint
    await new Promise((r) => setTimeout(r, 50))
    await h.pipeline.append(rec.id, {
      type: 'tool/result',
      id: 't1',
      name: 'bash',
      ok: true,
      detail: 'line1\nline2\nline3\n',
      partial: true,
    })
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(h.getSaveCount(), 1, 'long-running partial stream (>threshold) should trigger crash checkpoint')
  } finally {
    await h.cleanup()
  }
})

test('write-behind micro-batcher coalesces turn events into one write, flushes at maxBatchEvents and crash-safety boundaries, and preserves read-after-write consistency', async () => {
  const h = await createPipelineHarness({ batchMs: 120, maxBatchEvents: 4 })
  try {
    const rec = await h.lifecycle.create('s-batch')
    h.resetSaveCount()

    // 1. Coalesce step/start + assistant/message + tool/call into 0 immediate saves, then flush on turn/end
    await h.pipeline.append(rec.id, { type: 'step/start', turn: 1, step: 0 })
    await h.pipeline.append(rec.id, { type: 'assistant/message', text: 'working' })
    await h.pipeline.append(rec.id, { type: 'tool/call', id: 'c1', name: 'read', arguments: '{}' })
    assert.equal(h.getSaveCount(), 0, 'batchable events must be buffered within batch window')
    assert.equal(h.pipeline.hasPendingWrites(rec.id), true)

    // Crash-safety boundary (turn/end) immediately flushes all 4 events in 1 single save
    await h.pipeline.append(rec.id, { type: 'turn/end', turn: 1, reason: 'complete' })
    assert.equal(h.getSaveCount(), 1, 'turn/end boundary must flush buffered events in 1 single save')
    assert.equal(h.pipeline.hasPendingWrites(rec.id), false)

    // 2. Max batch size (4 events) triggers immediate flush without waiting for timer
    h.resetSaveCount()
    await h.pipeline.append(rec.id, { type: 'step/start', turn: 2, step: 0 })
    await h.pipeline.append(rec.id, { type: 'tool/call', id: 'c2', name: 'read', arguments: '{}' })
    await h.pipeline.append(rec.id, { type: 'tool/result', id: 'c2', name: 'read', ok: true, detail: 'ok' })
    assert.equal(h.getSaveCount(), 0)
    await h.pipeline.append(rec.id, { type: 'step/end', turn: 2, step: 0 })
    assert.equal(h.getSaveCount(), 1, 'reaching maxBatchEvents must flush immediately')

    // 3. Read-after-write consistency: lifecycle.get() flushes buffered events before returning
    h.resetSaveCount()
    await h.pipeline.append(rec.id, { type: 'assistant/message', text: 'pending-read' })
    assert.equal(h.getSaveCount(), 0)
    const fetched = await h.lifecycle.get(rec.id)
    assert.equal(h.getSaveCount(), 1, 'lifecycle.get() must flush pending buffered events for read-after-write consistency')
    assert.equal(fetched?.events.at(-1)?.type, 'assistant/message')

    // Verify durable in SQLite
    const fromDisk = await h.ctx.sessionStore.load(rec.id)
    assert.equal(fromDisk?.events.at(-1)?.type, 'assistant/message')

    // 4. user/message boundary flushes immediately
    h.resetSaveCount()
    await h.pipeline.append(rec.id, { type: 'turn/start', turn: 3 })
    assert.equal(h.getSaveCount(), 0)
    await h.pipeline.append(rec.id, { type: 'user/message', text: 'next prompt', kind: 'wake' })
    assert.equal(h.getSaveCount(), 1, 'user/message must immediately flush turn/start + user/message together')
  } finally {
    await h.cleanup()
  }
})

test('BIU_SESSION_WRITE_BATCH_MS=0 rollback disables write-behind batching cleanly', async () => {
  const prev = process.env.BIU_SESSION_WRITE_BATCH_MS
  process.env.BIU_SESSION_WRITE_BATCH_MS = '0'
  const h = await createPipelineHarness()
  try {
    const rec = await h.lifecycle.create('s-rollback')
    h.resetSaveCount()
    await h.pipeline.append(rec.id, { type: 'step/start', turn: 1, step: 0 })
    await h.pipeline.append(rec.id, { type: 'assistant/message', text: 'sync' })
    assert.equal(h.getSaveCount(), 2, 'BIU_SESSION_WRITE_BATCH_MS=0 must persist immediately without batching')
  } finally {
    await h.cleanup()
    if (prev === undefined) delete process.env.BIU_SESSION_WRITE_BATCH_MS
    else process.env.BIU_SESSION_WRITE_BATCH_MS = prev
  }
})
