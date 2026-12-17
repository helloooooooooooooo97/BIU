import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import { Context } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from './index.ts'
import { deriveMessages } from './index.ts'
import { clearToolImageCache, liftToolImages, toolImageCacheStats } from './tool-images.ts'
import type { LlmMessage } from '@biu/host-llm'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

describe('SessionsService incremental deriveMessages, appendBatch, getEventsAfter & blob image cache', () => {
  test('incremental deriveMessages matches full projection across system/prompt, tool_calls, out-of-order tool/result, and compact', async () => {
    const ctx = new Context()
    await ctx.plugin(sessionStore, { driver: 'memory' })
    await ctx.plugin(sessions)
    try {
      const rec = await ctx.sessions.create()
      await ctx.sessions.append(rec.id, { type: 'system/prompt', text: 'SYS_1' })
      await ctx.sessions.append(rec.id, { type: 'user/message', text: 'hello', kind: 'wake' })
      assert.deepEqual(ctx.sessions.deriveMessages(rec.id), deriveMessages(rec.events))

      // Assistant with 2 tool calls (mid-turn non-clean tail)
      await ctx.sessions.append(rec.id, {
        type: 'assistant/message',
        text: 'running tools',
        tool_calls: [
          { id: 'c1', name: 'read', arguments: '{}' },
          { id: 'c2', name: 'grep', arguments: '{}' },
        ],
      })
      assert.deepEqual(ctx.sessions.deriveMessages(rec.id), deriveMessages(rec.events))

      // Out-of-order c2 arrives before c1 -> incremental state machine must emit c1 then c2 once c1 arrives
      await ctx.sessions.append(rec.id, { type: 'tool/result', id: 'c2', name: 'grep', ok: true, detail: 'res-2' })
      assert.deepEqual(ctx.sessions.deriveMessages(rec.id), deriveMessages(rec.events))

      await ctx.sessions.append(rec.id, { type: 'tool/result', id: 'c1', name: 'read', ok: true, detail: 'res-1' })
      const afterTools = ctx.sessions.deriveMessages(rec.id)
      assert.deepEqual(afterTools, deriveMessages(rec.events))
      assert.equal(afterTools.at(-2)?.role, 'tool')
      assert.equal((afterTools.at(-2) as { tool_call_id?: string }).tool_call_id, 'c1')
      assert.equal((afterTools.at(-1) as { tool_call_id?: string }).tool_call_id, 'c2')

      // Updated system prompt in turn 2
      await ctx.sessions.append(rec.id, { type: 'system/prompt', text: 'SYS_2' })
      const afterSys = ctx.sessions.deriveMessages(rec.id)
      assert.equal(afterSys[0]?.content, 'SYS_2')
      assert.deepEqual(afterSys, deriveMessages(rec.events))

      // Compact point resets history incrementally
      await ctx.sessions.appendBatch(rec.id, [
        { type: 'tool/call', id: 'cmp-1', name: 'context_compact_submit', arguments: JSON.stringify({ text: 'summary' }) },
        { type: 'tool/result', id: 'cmp-1', name: 'context_compact_submit', ok: true, detail: 'ok' },
      ])
      assert.deepEqual(ctx.sessions.deriveMessages(rec.id), deriveMessages(rec.events))
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('appendBatch persists multiple events in one single store.save() and getEventsAfter serves SQLite deltas', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-sess-batch-'))
    const ctx = new Context()
    try {
      await ctx.plugin(sessionStore, {
        driver: 'sqlite',
        sqlDriver: new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') }),
        ownsSqlDriver: true,
      })
      await ctx.plugin(sessions)

      const rec = await ctx.sessions.create()
      let saveCalls = 0
      const origSave = ctx.sessionStore.save.bind(ctx.sessionStore)
      ctx.sessionStore.save = async (r) => {
        saveCalls += 1
        return origSave(r)
      }

      await ctx.sessions.appendBatch(rec.id, [
        {
          type: 'assistant/message',
          text: 'calling tools',
          tool_calls: [
            { id: 't1', name: 'read', arguments: '{"p":"a"}' },
            { id: 't2', name: 'read', arguments: '{"p":"b"}' },
          ],
        },
        { type: 'tool/call', id: 't1', name: 'read', arguments: '{"p":"a"}' },
        { type: 'tool/call', id: 't2', name: 'read', arguments: '{"p":"b"}' },
        { type: 'tool/result', id: 't1', name: 'read', ok: true, detail: 'A' },
        { type: 'tool/result', id: 't2', name: 'read', ok: true, detail: 'B' },
      ])
      assert.equal(saveCalls, 1, 'appendBatch must persist all 5 events in a single save() call')

      // Incremental read from memory cache
      const warmDelta = await ctx.sessions.getEventsAfter(rec.id, 3)
      assert.ok(warmDelta)
      assert.deepEqual(
        warmDelta.events.map((e) => e.seq),
        [4, 5],
      )

      // Evict memory cache -> incremental read directly from SQLite via loadEventsAfter without full load()
      let fullLoads = 0
      const origLoad = ctx.sessionStore.load.bind(ctx.sessionStore)
      ctx.sessionStore.load = async (id) => {
        fullLoads += 1
        return origLoad(id)
      }
      ;(ctx.sessions as unknown as { deleteCache: (id: string) => void }).deleteCache(rec.id)
      const coldDelta = await ctx.sessions.getEventsAfter(rec.id, 3)
      assert.ok(coldDelta)
      assert.equal(fullLoads, 0, 'cold getEventsAfter must use SQLite loadEventsAfter without full load()')
      assert.deepEqual(
        coldDelta.events.map((e) => e.seq),
        [4, 5],
      )
      assert.equal(coldDelta.totalEvents, 6)
      assert.equal(coldDelta.latestSeq, 5)
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('liftToolImages caches BlobStorePort CAS images in bounded LRUCache across LLM steps', async () => {
    clearToolImageCache()
    let getCasCalls = 0
    const casName = `${'b'.repeat(64)}.png`
    const blob: import('@biu/host-runtime/ports').BlobStorePort = {
      driver: 'test-blob',
      async put() {
        return { key: '', size: 0 }
      },
      async get() {
        return null
      },
      async head() {
        return null
      },
      async delete() {
        return false
      },
      async list() {
        return []
      },
      async putCas() {
        return { hash: 'b'.repeat(64), name: casName, size: TINY_PNG.length }
      },
      async getCas(name) {
        getCasCalls += 1
        return name === casName ? TINY_PNG : null
      },
      signAssetTicket: () => ({ uid: 'u', ws: 'w', exp: 0, sig: 's' }),
      verifyAssetTicket: () => null,
      resolveDownloadUrl: (n) => `/api/db/file/${n}`,
    }

    const messages: LlmMessage[] = [
      { role: 'tool', tool_call_id: '1', content: JSON.stringify({ name: casName, mime: 'image/png' }) },
    ]
    await liftToolImages(messages, 'sess-cas-lru', { blob })
    await liftToolImages(messages, 'sess-cas-lru', { blob })
    await liftToolImages(messages, 'sess-cas-lru', { blob })

    assert.equal(getCasCalls, 1, 'CAS blob should be read once and served from LRUCache on subsequent steps')
    const stats = toolImageCacheStats()
    assert.equal(stats.misses, 1)
    assert.equal(stats.hits, 2)
  })

  test('deriveMessages projects user/message liveContext for both text-only and multimodal messages', async () => {
    const ctx = new Context()
    await ctx.plugin(sessionStore, { driver: 'memory' })
    await ctx.plugin(sessions)
    try {
      const rec = await ctx.sessions.create()
      await ctx.sessions.append(rec.id, { type: 'system/prompt', text: 'STATIC_SYS' })
      await ctx.sessions.append(rec.id, {
        type: 'user/message',
        text: 'hello',
        kind: 'wake',
        liveContext: 'Current UI\n- Route: /database/pages',
      })
      await ctx.sessions.append(rec.id, { type: 'assistant/message', text: 'hi' })
      await ctx.sessions.append(rec.id, {
        type: 'user/message',
        text: 'check image',
        kind: 'wake',
        images: [{ name: 'shot.png', mime: 'image/png', url: 'data:image/png;base64,abc' }],
        liveContext: 'Current UI\n- Route: /database/tasks',
      })

      const derived = ctx.sessions.deriveMessages(rec.id)
      assert.deepEqual(derived, deriveMessages(rec.events))
      assert.equal(derived[0]?.content, 'STATIC_SYS')
      assert.equal(derived[1]?.content, 'hello\n\nCurrent UI\n- Route: /database/pages')
      assert.deepEqual(derived[3]?.content, [
        { type: 'text', text: 'check image' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
        { type: 'text', text: 'Current UI\n- Route: /database/tasks' },
      ])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
