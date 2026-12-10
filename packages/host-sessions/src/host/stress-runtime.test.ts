import { afterEach, describe, expect, test } from 'vitest'
import { Context } from 'cordis'
import type { SessionRecord, SessionStore } from '@biu/types/session'
import * as tools from '@biu/host-tools'
import * as llm from '@biu/host-llm'
import { ObservabilityService } from '@biu/host-observability'
import * as systemPrompt from './agents/system-prompt.ts'
import * as sessions from './index.ts'
import * as agentLoop from './loop/index.ts'
import * as agents from './agents/index.ts'

function createMemorySessionStore(opts?: {
  onSave?: (record: SessionRecord) => void | Promise<void>
  loadDelayMs?: number
}): SessionStore {
  const map = new Map<string, SessionRecord>()
  return {
    async load(id) {
      if (opts?.loadDelayMs) await new Promise((r) => setTimeout(r, opts.loadDelayMs))
      const hit = map.get(id)
      return hit ? structuredClone(hit) : undefined
    },
    async save(record) {
      if (opts?.onSave) await opts.onSave(record)
      map.set(record.id, structuredClone(record))
    },
    async delete(id) {
      return map.delete(id)
    },
    async list() {
      return [...map.keys()]
    },
    async listSummaries() {
      return [...map.values()].map((r) => ({
        id: r.id,
        version: r.version,
        eventCount: r.events.length,
        title: r.config?.title ?? r.id,
        updatedAt: Date.now(),
      }))
    },
  }
}

const disposers: Array<() => Promise<unknown> | unknown> = []

afterEach(async () => {
  while (disposers.length) {
    const d = disposers.pop()!
    await Promise.resolve(d()).catch(() => undefined)
  }
})

async function setupRuntime(storeOpts?: Parameters<typeof createMemorySessionStore>[0]) {
  const ctx = new Context()
  const obs = new ObservabilityService(ctx)
  const store = createMemorySessionStore(storeOpts)
  ctx.provide('sessionStore', store)
  await ctx.plugin(tools)
  await ctx.plugin(llm)
  await ctx.plugin(systemPrompt)
  const sessionsFork = await ctx.plugin(sessions)
  const loopFork = await ctx.plugin(agentLoop)
  const agentsFork = await ctx.plugin(agents)
  disposers.push(
    () => agentsFork.dispose(),
    () => loopFork.dispose(),
    () => sessionsFork.dispose(),
  )
  return { ctx, obs, store, agentsFork, sessionsFork }
}

describe('host-sessions & agents runtime stress/chaos', () => {
  test('handle.dispose() mid-turn with queued wake NEVER resurrects a zombie agent loop', async () => {
    const { ctx } = await setupRuntime()
    let startedTurns = 0
    let releaseFirstTurn!: () => void
    const firstStarted = new Promise<void>((r) => {
      ctx.agentLoop.setFactory((_cfg, _sid, signal) => ({
        async run() {
          startedTurns += 1
          if (startedTurns === 1) r()
          await new Promise<void>((resolve) => {
            releaseFirstTurn = resolve
            signal.addEventListener('abort', () => setTimeout(resolve, 20), { once: true })
          })
          if (signal.aborted) throw new Error('cancelled')
          return { text: 'ok', steps: [] }
        },
      }))
    })

    const handle = await ctx.agents.create()
    void handle.send('first turn', { wait: false })
    await firstStarted

    // Queue a second wake while running -> sets restartWhenIdle = true
    await handle.send('queued wake that must not run', { wait: false })
    expect(ctx.agents.inboxPending(handle.sessionId)).toBe(1)

    // Dispose mid-turn!
    handle.dispose()
    releaseFirstTurn?.()
    await new Promise((r) => setTimeout(r, 80))

    expect(startedTurns).toBe(1)
    expect(ctx.agents.get(handle.sessionId)).toBeUndefined()
    expect(ctx.agents.isBusy(handle.sessionId)).toBe(false)
    expect(ctx.agents.inboxPending(handle.sessionId)).toBe(0)
  })

  test('20 concurrent agents.create(sameId) coalesce onto one LiveAgent (no duplicate loops)', async () => {
    const { ctx } = await setupRuntime({ loadDelayMs: 15 })
    const rec = await ctx.sessions.create('shared-race-session')
    // Evict from memory cache to force async store.load() overlap
    const handles = await Promise.all(Array.from({ length: 20 }, () => ctx.agents.create(rec.id)))
    const first = handles[0]
    for (const h of handles) {
      expect(h).toBe(first)
    }
  })

  test('disposing AgentsService aborts all running agents immediately', async () => {
    const { ctx, agentsFork } = await setupRuntime()
    const aborted: boolean[] = []
    let readyCount = 0
    let allReady!: () => void
    const readyPromise = new Promise<void>((r) => {
      allReady = r
    })

    ctx.agentLoop.setFactory((_cfg, _sid, signal) => ({
      async run() {
        const idx = aborted.length
        aborted.push(false)
        readyCount += 1
        if (readyCount === 3) allReady()
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              aborted[idx] = true
              resolve()
            },
            { once: true },
          )
        })
        throw new Error('cancelled')
      },
    }))

    const h1 = await ctx.agents.create()
    const h2 = await ctx.agents.create()
    const h3 = await ctx.agents.create()
    void h1.send('a', { wait: false })
    void h2.send('b', { wait: false })
    void h3.send('c', { wait: false })
    await readyPromise

    await agentsFork.dispose()
    expect(aborted).toEqual([true, true, true])
  })

  test('zero unhandled rejections when session is deleted mid-stream/mid-tool-progress and persist timer fails', async () => {
    const rejections: unknown[] = []
    const onRejection = (reason: unknown) => {
      rejections.push(reason)
    }
    process.on('unhandledRejection', onRejection)

    let failSaves = false
    try {
      const { ctx } = await setupRuntime({
        onSave: () => {
          if (failSaves) throw new Error('disk full / db closed')
        },
      })

      ctx.tools.register({
        name: 'streaming_tool',
        description: 'emits progress while session gets deleted',
        parameters: { type: 'object', properties: {} },
        execute: async () => {
          ctx.tools.report('progress-1')
          await new Promise((r) => setTimeout(r, 60))
          ctx.tools.report('progress-2')
          return 'finished'
        },
      })

      // 1. Trigger scheduled persist failure (tool/call uses persistMode='schedule')
      const s1 = await ctx.sessions.create('persist-fail-test')
      await ctx.sessions.append(s1.id, { type: 'tool/call', id: 'c1', name: 'streaming_tool', arguments: '{}' })
      failSaves = true
      await new Promise((r) => setTimeout(r, 140))
      failSaves = false

      // 2. Delete session mid-stream while chunkFlush and partial tool progress run
      const s2 = await ctx.sessions.create('delete-mid-stream')
      let step = 0
      const loop = new agentLoop.AgentLoop(
        ctx,
        {
          async chat(_msgs, _tools, _signal, options) {
            step += 1
            if (step === 1) {
              await options?.onDelta?.('hello ')
              await options?.onDelta?.('world')
              // Delete session while chunk timer is pending!
              await ctx.sessions.delete(s2.id)
              await new Promise((r) => setTimeout(r, 70))
              return {
                content: 'calling tool',
                toolCalls: [{ id: 'tc1', name: 'streaming_tool', arguments: '{}' }],
              }
            }
            return { content: 'done', toolCalls: [] }
          },
        },
        s2.id,
        new AbortController().signal,
      )
      await loop.run([{ kind: 'wake', text: 'go' }]).catch(() => undefined)
      await new Promise((r) => setTimeout(r, 120))

      expect(rejections).toEqual([])
    } finally {
      process.off('unhandledRejection', onRejection)
    }
  })

  test('bounds huge tool results without stalling event loop and rejects malformed non-object tool args cleanly', async () => {
    const { ctx, obs } = await setupRuntime()
    ctx.tools.register({
      name: 'giant_result_tool',
      description: 'returns massive nested object',
      parameters: { type: 'object', properties: { x: { type: 'string' } } },
      execute: () => {
        const big: Record<string, string> = {}
        for (let i = 0; i < 50_000; i++) {
          big[`key_${i}`] = 'V'.repeat(200)
        }
        return big
      },
    })

    const rec = await ctx.sessions.create('giant-tool-test')
    let callNum = 0
    const loop = new agentLoop.AgentLoop(
      ctx,
      {
        async chat() {
          callNum += 1
          if (callNum === 1) {
            return {
              content: '',
              toolCalls: [
                { id: 'c-big', name: 'giant_result_tool', arguments: '{}' },
                { id: 'c-null', name: 'giant_result_tool', arguments: 'null' },
                { id: 'c-arr', name: 'giant_result_tool', arguments: '[1,2,3]' },
              ],
            }
          }
          return { content: 'all handled', toolCalls: [] }
        },
      },
      rec.id,
      new AbortController().signal,
    )

    const t0 = performance.now()
    const turn = await loop.run([{ kind: 'wake', text: 'run giant tool' }])
    const elapsedMs = performance.now() - t0

    expect(turn.text).toBe('all handled')
    expect(turn.steps).toHaveLength(3)
    expect(turn.steps[0]!.ok).toBe(true)
    expect(turn.steps[0]!.detail.length).toBeLessThanOrEqual(agentLoop.MAX_TOOL_RESULT_CHARS + 200)
    expect(turn.steps[1]!.ok).toBe(false)
    expect(turn.steps[1]!.detail).toMatch(/expected JSON object/i)
    expect(turn.steps[2]!.ok).toBe(false)
    expect(turn.steps[2]!.detail).toMatch(/expected JSON object/i)
    // Bounded stringify should finish well under 500ms even for 50k keys (~10MB raw)
    expect(elapsedMs).toBeLessThan(500)

    // Verify observability gauge includes persistTimers & derivedCacheSize
    const prom = await obs.renderPrometheusMetrics()
    expect(prom).toContain('persistTimers')
    expect(prom).toContain('derivedCacheSize')
  })
})
