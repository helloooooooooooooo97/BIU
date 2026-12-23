import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import * as tools from '@biu/host-tools'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import * as llm from '@biu/host-llm'
import * as agentLoop from '@biu/host-sessions/loop'
import * as agents from '@biu/host-sessions/agents'
import * as subagents from '@biu/host-sessions/subagents'
import type { SubagentInfo } from './subagents.ts'

async function spine(config: Record<string, unknown> = {}, beforeSubagents?: (ctx: Context) => void) {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  beforeSubagents?.(ctx)
  const fork = await ctx.plugin(subagents, config)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })
  return Object.assign(ctx, { subagentsFork: fork as { dispose: () => unknown } })
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))

async function waitFor(check: () => boolean, label: string) {
  for (let i = 0; i < 100; i += 1) {
    if (check()) return
    await tick(10)
  }
  assert.fail(`timeout waiting for: ${label}`)
}

type Gate = { agentId: string; prompt: string; resolve: (text?: string) => void; reject: (e: Error) => void }

/** Child turns block until the test releases them. */
function gatedLoop(ctx: Context) {
  const gates: Gate[] = []
  ctx.agentLoop.setFactory((_cfg, agentId, signal) => ({
    run: (claimed) =>
      new Promise((resolve, reject) => {
        const prompt = claimed.map((item) => item.text).join('\n')
        gates.push({
          agentId,
          prompt,
          resolve: (text = `done:${prompt}`) => resolve({ text, steps: [{ name: 'step', ok: true, detail: '' }] }),
          reject,
        })
        signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
      }),
  }))
  return gates
}

test('sync spawn stays backwards compatible: result shape, disposal and slot release', async () => {
  const ctx = await spine()
  const result = (await ctx.tools.invoke('subagent_spawn', { prompt: 'hello' })) as {
    agentId: string
    text: string
    steps: unknown[]
    inherited: boolean
    role: string
  }
  assert.match(result.text, /hello/)
  assert.equal(result.inherited, false)
  assert.equal(result.role, 'general')
  assert.equal(ctx.agents.get(result.agentId), undefined)
  assert.equal(ctx.subagents.activeCount(), 0)
  // string form on the service still works
  const viaString = (await ctx.subagents.spawn('plain')) as { text: string }
  assert.match(viaString.text, /plain/)
})

test('background spawn returns immediately, tracks status and notifies the parent when done', async () => {
  const ctx = await spine()
  const gates = gatedLoop(ctx)
  const parent = await ctx.sessions.create()
  const parentHandle = await ctx.agents.create(parent.id)
  const sent: Array<{ text: string; opts?: { wait?: boolean } }> = []
  const originalSend = parentHandle.send.bind(parentHandle)
  parentHandle.send = async (text, opts) => {
    sent.push({ text, opts })
    return originalSend(text, opts)
  }

  const started = (await ctx.tools.invoke('subagent_spawn', {
    prompt: 'research',
    background: true,
    role: 'explore',
    parentAgentId: parent.id,
  })) as { agentId: string; status: string; role: string; inherited: boolean }
  assert.equal(started.status, 'running')
  assert.equal(started.role, 'explore')
  assert.equal(started.inherited, false)
  assert.equal(ctx.subagents.activeCount(), 1)
  assert.ok(ctx.agents.get(started.agentId), 'background child handle stays live')

  const running = (await ctx.tools.invoke('subagent_status', { agentId: started.agentId })) as SubagentInfo
  assert.equal(running.status, 'running')
  assert.equal(running.parentAgentId, parent.id)

  await waitFor(() => gates.length === 1, 'child turn start')
  gates[0]!.resolve('found it')
  await waitFor(() => sent.length === 1, 'parent notification')
  assert.match(sent[0]!.text, new RegExp(started.agentId))
  assert.match(sent[0]!.text, /found it/)
  assert.equal(sent[0]!.opts?.wait, false)

  const done = (await ctx.tools.invoke('subagent_status', { agentId: started.agentId })) as SubagentInfo
  assert.equal(done.status, 'idle')
  assert.equal(done.lastResult, 'found it')
  assert.equal(done.steps, 1)
  assert.equal(done.turns, 1)
  assert.equal(ctx.subagents.activeCount(), 0)
  assert.ok(ctx.agents.get(started.agentId), 'keepAlive child stays resumable')
})

test('background failure marks the subagent failed, notifies the parent and frees slots', async () => {
  const ctx = await spine({ maxPerParent: 1 })
  const gates = gatedLoop(ctx)
  const parent = await ctx.sessions.create()
  const parentHandle = await ctx.agents.create(parent.id)
  const sent: string[] = []
  parentHandle.send = async (text) => {
    sent.push(text)
    return { text: '', steps: [] }
  }
  const started = (await ctx.subagents.spawn({
    prompt: 'boom',
    background: true,
    parentAgentId: parent.id,
  })) as { agentId: string }
  await waitFor(() => gates.length === 1, 'child turn start')
  await assert.rejects(
    () => ctx.subagents.spawn({ prompt: 'second', background: true, parentAgentId: parent.id }),
    /per-parent concurrency limit/,
  )
  gates[0]!.reject(new Error('model exploded'))
  await waitFor(() => sent.length === 1, 'failure notification')
  assert.match(sent[0]!, /failed/)
  assert.match(sent[0]!, /model exploded/)
  const info = ctx.subagents.status(started.agentId)
  assert.equal(info.status, 'failed')
  assert.equal(info.error, 'model exploded')
  assert.equal(ctx.subagents.activeCount(), 0)
  assert.equal(ctx.agents.get(started.agentId), undefined)
  // slot is free again
  const again = (await ctx.subagents.spawn({ prompt: 'third', background: true, parentAgentId: parent.id })) as {
    status: string
  }
  assert.equal(again.status, 'running')
})

test('subagent_send reuses the same child session for follow-ups (sync and background)', async () => {
  const ctx = await spine()
  const first = (await ctx.tools.invoke('subagent_spawn', { prompt: 'one', keepAlive: true })) as {
    agentId: string
    status: string
  }
  assert.equal(first.status, 'idle')
  assert.ok(ctx.agents.get(first.agentId), 'keepAlive handle survives a sync spawn')

  const second = (await ctx.tools.invoke('subagent_send', { agentId: first.agentId, prompt: 'two' })) as {
    agentId: string
    text: string
  }
  assert.equal(second.agentId, first.agentId)
  assert.match(second.text, /two/)
  const users = ctx.sessions
    .deriveMessages(first.agentId)
    .filter((item) => item.role === 'user')
    .map((item) => item.content)
  assert.deepEqual(users.filter((text) => text === 'one' || text === 'two'), ['one', 'two'])
  assert.equal(ctx.subagents.status(first.agentId).turns, 2)

  const gates = gatedLoop(ctx)
  const bg = (await ctx.tools.invoke('subagent_send', {
    agentId: first.agentId,
    prompt: 'three',
    background: true,
  })) as { status: string; agentId: string }
  assert.equal(bg.status, 'running')
  assert.equal(bg.agentId, first.agentId)
  assert.equal(ctx.subagents.activeCount(), 1)
  await waitFor(() => gates.length === 1, 'background follow-up start')
  gates[0]!.resolve('third done')
  await waitFor(() => ctx.subagents.status(first.agentId).status === 'idle', 'follow-up complete')
  assert.equal(ctx.subagents.status(first.agentId).lastResult, 'third done')
  assert.equal(ctx.subagents.activeCount(), 0)
})

test('subagent_send resumes a completed (disposed) subagent from its persisted session and rejects unknown ids', async () => {
  const ctx = await spine()
  const done = (await ctx.subagents.spawn({ prompt: 'first' })) as { agentId: string; status: string }
  assert.equal(done.status, 'completed')
  assert.equal(ctx.agents.get(done.agentId), undefined)
  const resumed = (await ctx.subagents.send(done.agentId, 'again')) as { agentId: string; text: string }
  assert.equal(resumed.agentId, done.agentId)
  assert.match(resumed.text, /again/)
  assert.equal(ctx.agents.get(done.agentId), undefined, 'non-keepAlive stays one-shot')
  await assert.rejects(() => ctx.tools.invoke('subagent_send', { agentId: 'nope', prompt: 'x' }), /unknown subagent/)
})

test("role 'explore' / 'plan' put the child session into plan mode; 'general' / 'verify' do not", async () => {
  const ctx = await spine()
  const patches = new Map<string, Array<Record<string, unknown>>>()
  const original = ctx.sessions.patchConfig.bind(ctx.sessions)
  ctx.sessions.patchConfig = (async (id: string, patch: Record<string, unknown>) => {
    patches.set(id, [...(patches.get(id) ?? []), patch])
    return original(id, patch as never)
  }) as typeof ctx.sessions.patchConfig

  const explore = (await ctx.subagents.spawn({ prompt: 'look', role: 'explore' })) as { agentId: string; role: string }
  const plan = (await ctx.subagents.spawn({ prompt: 'plan', role: 'plan' })) as { agentId: string }
  const verify = (await ctx.subagents.spawn({ prompt: 'verify', role: 'verify' })) as { agentId: string }
  const general = (await ctx.subagents.spawn({ prompt: 'do' })) as { agentId: string }

  assert.equal(explore.role, 'explore')
  assert.equal(patches.get(explore.agentId)?.[0]?.agentMode, 'plan')
  assert.equal(patches.get(plan.agentId)?.[0]?.agentMode, 'plan')
  assert.equal(patches.get(verify.agentId), undefined)
  assert.equal(patches.get(general.agentId), undefined)
  // never left in a writable mode: either plan, or (if host doesn't know plan yet) the minimal fallback
  const mode = (await ctx.sessions.get(explore.agentId))?.config?.agentMode as string | undefined
  assert.ok(mode === 'plan' || mode === 'minimal', `unexpected mode ${String(mode)}`)
  assert.equal(ctx.subagents.status(verify.agentId).role, 'verify')
})

test('model override is persisted into the child session config', async () => {
  const ctx = await spine()
  const result = (await ctx.tools.invoke('subagent_spawn', {
    prompt: 'cheap',
    model: 'deepseek-chat-lite',
    role: 'explore',
  })) as { agentId: string }
  const record = await ctx.sessions.get(result.agentId)
  assert.equal(record?.config?.model, 'deepseek-chat-lite')
  assert.equal(ctx.subagents.status(result.agentId).model, 'deepseek-chat-lite')
})

test('subagent_list / subagent_status are read-only tools and list filters by parent', async () => {
  const annotations = new Map<string, { readOnly?: boolean } | undefined>()
  const ctx = await spine({}, (c) => {
    const register = c.tools.register.bind(c.tools)
    c.tools.register = ((tool: { name: string; annotations?: { readOnly?: boolean } }) => {
      annotations.set(tool.name, tool.annotations as { readOnly?: boolean } | undefined)
      return register(tool as never)
    }) as typeof c.tools.register
  })
  gatedLoop(ctx)
  for (const name of ['subagent_status', 'subagent_list']) {
    assert.equal(annotations.get(name)?.readOnly, true, `${name} readOnly`)
  }
  for (const name of ['subagent_spawn', 'subagent_send', 'subagent_kill']) {
    assert.notEqual(annotations.get(name)?.readOnly, true, `${name} must not be readOnly`)
  }
  const a = (await ctx.subagents.spawn({ prompt: 'a', background: true, parentAgentId: 'P1' })) as { agentId: string }
  const b = (await ctx.subagents.spawn({ prompt: 'b', background: true, parentAgentId: 'P2' })) as { agentId: string }
  const listP1 = (await ctx.tools.invoke('subagent_list', { parentAgentId: 'P1' })) as { subagents: SubagentInfo[] }
  assert.deepEqual(listP1.subagents.map((item) => item.agentId), [a.agentId])
  const all = ctx.subagents.list('P2')
  assert.deepEqual(all.map((item) => item.agentId), [b.agentId])
  assert.equal(all[0]!.status, 'running')
})

test('subagent_kill cancels a running background subagent and releases its slots', async () => {
  const ctx = await spine({ maxPerParent: 1, maxGlobal: 1 })
  const gates = gatedLoop(ctx)
  const started = (await ctx.subagents.spawn({
    prompt: 'long',
    background: true,
    parentAgentId: 'P',
  })) as { agentId: string }
  await waitFor(() => gates.length === 1, 'child start')
  await assert.rejects(
    () => ctx.subagents.spawn({ prompt: 'x', background: true, parentAgentId: 'P' }),
    /concurrency limit/,
  )
  const killed = (await ctx.tools.invoke('subagent_kill', { agentId: started.agentId })) as SubagentInfo
  assert.equal(killed.status, 'killed')
  assert.equal(ctx.subagents.activeCount(), 0)
  assert.equal(ctx.agents.get(started.agentId), undefined)
  await tick(30)
  assert.equal(ctx.subagents.status(started.agentId).status, 'killed', 'late turn settle does not resurrect it')
  await assert.rejects(() => ctx.subagents.send(started.agentId, 'more'), /killed/)
  // slot reusable
  const next = (await ctx.subagents.spawn({ prompt: 'y', background: true, parentAgentId: 'P' })) as {
    status: string
  }
  assert.equal(next.status, 'running')
})

test('killing an idle keepAlive subagent disposes its handle without touching slot counts', async () => {
  const ctx = await spine({ maxGlobal: 2 })
  const idle = (await ctx.subagents.spawn({ prompt: 'q', keepAlive: true, parentAgentId: 'P' })) as {
    agentId: string
  }
  assert.equal(ctx.subagents.activeCount(), 0)
  assert.ok(ctx.agents.get(idle.agentId))
  ctx.subagents.kill(idle.agentId)
  assert.equal(ctx.agents.get(idle.agentId), undefined)
  assert.equal(ctx.subagents.activeCount(), 0)
  assert.equal(ctx.subagents.status(idle.agentId).status, 'killed')
})

test('background subagent survives parent Turn-1 abort and is stopped by subagent_kill, parent dispose, or session delete', async () => {
  const ctx = await spine()
  const gates = gatedLoop(ctx)
  const parent = await ctx.sessions.create()
  const parentHandle = await ctx.agents.create(parent.id)
  const notifications: string[] = []
  parentHandle.send = async (text) => {
    notifications.push(text)
    return { text: '', steps: [] }
  }

  // 1) Parent Turn-1 AbortSignal (e.g. parent flush) must NOT kill a running background subagent
  const turn1Abort = new AbortController()
  const survivor = (await ctx.tools.invoke(
    'subagent_spawn',
    { prompt: 'bg-survive', background: true, parentAgentId: parent.id },
    turn1Abort.signal,
  )) as { agentId: string }
  await waitFor(() => gates.length === 1, 'survivor start')
  turn1Abort.abort()
  await tick(30)
  assert.equal(ctx.subagents.status(survivor.agentId).status, 'running')
  assert.equal(ctx.subagents.activeCount(), 1)
  gates[0]!.resolve('still alive')
  await waitFor(() => notifications.length === 1, 'survivor notification')
  assert.equal(ctx.subagents.status(survivor.agentId).status, 'idle')
  assert.match(notifications[0]!, /still alive/)

  // 2) Parent handle.dispose() cascades to kill both running and idle keepAlive children
  const bgRunning = (await ctx.subagents.spawn({
    prompt: 'bg-dispose',
    background: true,
    parentAgentId: parent.id,
  })) as { agentId: string }
  await waitFor(() => gates.length === 2, 'bgRunning start')
  assert.ok(ctx.agents.get(survivor.agentId), 'idle keepAlive child handle still live before parent dispose')
  assert.ok(ctx.agents.get(bgRunning.agentId), 'running child handle live before parent dispose')

  parentHandle.dispose()
  await waitFor(() => ctx.subagents.status(bgRunning.agentId).status === 'killed', 'cascade kill running child')
  assert.equal(ctx.subagents.status(survivor.agentId).status, 'killed')
  assert.equal(ctx.subagents.activeCount(), 0)
  assert.equal(ctx.agents.get(bgRunning.agentId), undefined)
  assert.equal(ctx.agents.get(survivor.agentId), undefined)

  // 3) Direct ctx.sessions.delete(parentId) also cascades even without calling parentHandle.dispose()
  const parent2 = await ctx.sessions.create()
  const bgDelete = (await ctx.subagents.spawn({
    prompt: 'bg-delete',
    background: true,
    parentAgentId: parent2.id,
  })) as { agentId: string }
  await waitFor(() => gates.length === 3, 'bgDelete start')
  await ctx.sessions.delete(parent2.id)
  assert.equal(ctx.subagents.status(bgDelete.agentId).status, 'killed')
  assert.equal(ctx.subagents.activeCount(), 0)
  assert.equal(ctx.agents.get(bgDelete.agentId), undefined)
})

test('subagents.send on a running subagent steers mid-turn without slot escape or double notifyParent', async () => {
  const ctx = await spine({ maxPerParent: 1, maxGlobal: 1 })
  const parent = await ctx.sessions.create()
  const parentHandle = await ctx.agents.create(parent.id)
  const notifications: string[] = []
  parentHandle.send = async (text) => {
    notifications.push(text)
    return { text: '', steps: [] }
  }

  let runCount = 0
  let releaseStep1!: () => void
  const step1Gate = new Promise<void>((r) => {
    releaseStep1 = r
  })
  let drainedTexts: string[] = []
  ctx.agentLoop.setFactory(() => ({
    run: async (claimed, opts) => {
      runCount += 1
      await step1Gate
      drainedTexts = (opts?.drainMidTurn?.() ?? []).map((item) => `${item.kind}:${item.text}`)
      return { text: `steered:${claimed[0]?.text}|${drainedTexts.join(',')}`, steps: [{ name: 's', ok: true, detail: '' }] }
    },
  }))

  const bg = (await ctx.subagents.spawn({
    prompt: 'initial',
    background: true,
    parentAgentId: parent.id,
  })) as { agentId: string }
  await waitFor(() => runCount === 1, 'child run started')

  const queued = (await ctx.subagents.send(bg.agentId, 'adjust course')) as { status: string; queued?: boolean }
  assert.equal(queued.status, 'running')
  assert.equal(queued.queued, true)
  assert.equal(ctx.subagents.activeCount(), 1)
  assert.deepEqual(ctx.agents.listInbox(bg.agentId).map((row) => row.kind), ['steer'])

  releaseStep1()
  await waitFor(() => notifications.length === 1, 'parent notified once')
  await tick(30)
  assert.equal(runCount, 1, 'must NOT start a second untracked turn after finishTurn')
  assert.deepEqual(drainedTexts, ['steer:adjust course'])
  assert.equal(notifications.length, 1)
  assert.match(notifications[0]!, /steer:adjust course/)
  assert.equal(ctx.subagents.activeCount(), 0)
  assert.equal(ctx.subagents.status(bg.agentId).status, 'idle')
})

test('late steer on a running non-keepAlive subagent preserves message, concurrency slot, and recursion depth', async () => {
  const ctx = await spine({ maxDepth: 1, maxPerParent: 1, maxGlobal: 1 })
  let runIdx = 0
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((r) => {
    releaseFirst = r
  })
  let depthBlockedOnSecond = false
  let activeCountDuringSecond = -1
  const seenPrompts: string[] = []

  ctx.agentLoop.setFactory(() => ({
    run: async (claimed) => {
      runIdx += 1
      const text = claimed.map((c) => c.text).join('+')
      seenPrompts.push(text)
      if (runIdx === 1) {
        // Deliberately do NOT call drainMidTurn so the steer arrives after the last step
        await firstGate
        return { text: 'part-1', steps: [{ name: 's1', ok: true, detail: '' }] }
      }
      activeCountDuringSecond = ctx.subagents.activeCount()
      try {
        await ctx.subagents.spawn({ prompt: 'nested-forbidden', parentAgentId: 'P' })
      } catch (err) {
        if (/recursion depth limit exceeded/i.test(String(err))) depthBlockedOnSecond = true
      }
      return { text: `part-2:${text}`, steps: [{ name: 's2', ok: true, detail: '' }] }
    },
  }))

  // Sync non-keepAlive subagent
  const spawnPromise = ctx.subagents.spawn({
    prompt: 'first',
    keepAlive: false,
    parentAgentId: 'P',
  }) as Promise<{ agentId: string; text: string; steps: unknown[]; status: string }>
  await waitFor(() => runIdx === 1, 'first turn started')
  const childId = ctx.subagents.list('P')[0]!.agentId

  // Send follow-up while running (accepted as queued)
  const sent = await ctx.subagents.send(childId, 'follow-up-steer')
  assert.equal((sent as { queued?: boolean }).queued, true)

  releaseFirst()
  const final = await spawnPromise
  assert.deepEqual(seenPrompts, ['first', 'follow-up-steer'])
  assert.equal(activeCountDuringSecond, 1, 'slot must remain held during promoted follow-up turn')
  assert.equal(depthBlockedOnSecond, true, 'subagentDepthStorage must remain enforced during promoted follow-up turn')
  assert.equal(final.text, 'part-2:follow-up-steer')
  assert.equal(final.steps.length, 2)
  assert.equal(final.status, 'completed')
  assert.equal(ctx.subagents.activeCount(), 0)
  assert.equal(ctx.agents.get(childId), undefined, 'non-keepAlive handle disposed only after steered turn finishes')
})

test('subagents.send abort window across await agents.create cleans up handle and slot', async () => {
  const ctx = await spine({ maxPerParent: 1, maxGlobal: 1 })
  const completed = (await ctx.subagents.spawn({ prompt: 'done', parentAgentId: 'P' })) as { agentId: string }
  assert.equal(ctx.agents.get(completed.agentId), undefined)

  // Delay agents.create so AbortSignal fires while create() is in flight
  let releaseCreate!: () => void
  const createGate = new Promise<void>((r) => {
    releaseCreate = r
  })
  const origCreate = ctx.agents.create.bind(ctx.agents)
  let createdCalled = false
  ctx.agents.create = (async (id?: string) => {
    createdCalled = true
    await createGate
    return origCreate(id)
  }) as typeof ctx.agents.create

  const ac = new AbortController()
  const pending = ctx.subagents.send(completed.agentId, 'resume', { signal: ac.signal })
  await waitFor(() => createdCalled, 'agents.create invoked')
  ac.abort()
  releaseCreate()

  await assert.rejects(() => pending, /cancelled/)
  assert.equal(ctx.subagents.activeCount(), 0, 'slot released after abort during agents.create')
  assert.equal(ctx.agents.get(completed.agentId), undefined, 'created handle disposed after abort')
  assert.equal(ctx.subagents.status(completed.agentId).status, 'killed')
})

test('sync keepAlive subagent detaches Turn-1 AbortSignal after Turn 1 finishes', async () => {
  const ctx = await spine()
  const turn1Abort = new AbortController()
  const res = (await ctx.subagents.spawn({
    prompt: 'first',
    keepAlive: true,
    signal: turn1Abort.signal,
  })) as { agentId: string; status: string }
  assert.equal(res.status, 'idle')
  assert.ok(ctx.agents.get(res.agentId))

  // Aborting Turn-1 signal after Turn 1 already finished must NOT kill the idle keepAlive subagent
  turn1Abort.abort()
  await tick(20)
  assert.equal(ctx.subagents.status(res.agentId).status, 'idle')
  assert.ok(ctx.agents.get(res.agentId))
})

test('prune evicts long-idle keepAlive subagents by TTL and enforces maxTracked cap without touching running ones', async () => {
  const ctx = await spine({ keepAliveIdleTtlMs: 1_000, maxTracked: 3 })
  const gates = gatedLoop(ctx)

  const s1 = (await ctx.subagents.spawn({ prompt: 'a', background: true, parentAgentId: 'P' })) as { agentId: string }
  const s2 = (await ctx.subagents.spawn({ prompt: 'b', background: true, parentAgentId: 'P' })) as { agentId: string }
  const s3 = (await ctx.subagents.spawn({ prompt: 'c', background: true, parentAgentId: 'P' })) as { agentId: string }
  await waitFor(() => gates.length === 3, 'all 3 running')

  // Complete s1 and s2; keep s3 running
  gates[0]!.resolve('r1')
  await waitFor(() => ctx.subagents.status(s1.agentId).status === 'idle', 's1 idle')
  await tick(15)
  gates[1]!.resolve('r2')
  await waitFor(() => ctx.subagents.status(s2.agentId).status === 'idle', 's2 idle')

  // TTL eviction disposes idle keepAlive handles and keeps running s3 alive
  const evictedByTtl = ctx.subagents.prune(Date.now() + 5_000, 1_000)
  assert.equal(evictedByTtl, 2)
  assert.equal(ctx.agents.get(s1.agentId), undefined)
  assert.equal(ctx.agents.get(s2.agentId), undefined)
  assert.equal(ctx.subagents.status(s1.agentId).status, 'completed')
  assert.equal(ctx.subagents.status(s2.agentId).status, 'completed')
  assert.ok(ctx.agents.get(s3.agentId), 'running subagent must never be evicted')
  assert.equal(ctx.subagents.status(s3.agentId).status, 'running')

  // TTL-evicted subagent (s2) is still resumable from disk
  const resumed = (await ctx.subagents.send(s2.agentId, 'wake-again', { background: true })) as { status: string }
  assert.equal(resumed.status, 'running')
  await waitFor(() => gates.length === 4, 'resumed s2 running')
  gates[3]!.resolve('r2-again')
  await waitFor(() => ctx.subagents.status(s2.agentId).status === 'idle', 'resumed s2 idle')

  // Exceeding maxTracked=3 evicts oldest non-running record (s1) and then oldest idle keepAlive with handle when needed
  const s4 = (await ctx.subagents.spawn({ prompt: 'd', background: true, parentAgentId: 'P' })) as { agentId: string }
  await waitFor(() => gates.length === 5, 's4 running')
  gates[4]!.resolve('r4')
  await waitFor(() => ctx.subagents.list('P').length <= 3, 'maxTracked enforced')
  assert.equal(ctx.subagents.status(s3.agentId).status, 'running', 'running s3 never evicted by cap')

  // Spawn s5 so 3 idle keepAlive + 1 running -> cap=3 must evict oldest idle keepAlive AND dispose its handle
  const s5 = (await ctx.subagents.spawn({ prompt: 'e', background: true, parentAgentId: 'P' })) as { agentId: string }
  await waitFor(() => gates.length === 6, 's5 running')
  gates[5]!.resolve('r5')
  await waitFor(() => ctx.subagents.list('P').length <= 3 && ctx.agents.get(s2.agentId) === undefined, 'oldest idle keepAlive evicted')
  assert.equal(ctx.subagents.status(s3.agentId).status, 'running', 'running s3 still untouched')

  gates[2]!.resolve('r3')
  await waitFor(() => ctx.subagents.activeCount() === 0, 'all done')
})

test('subagents.send transparently recreates handle if AgentsService.evictIdle evicted a keepAlive child', async () => {
  const ctx = await spine()
  const child = (await ctx.subagents.spawn({ prompt: 'hello', keepAlive: true })) as { agentId: string }
  assert.ok(ctx.agents.get(child.agentId))

  // Simulate AgentsService idle sweep evicting the child LiveAgent
  assert.equal(ctx.agents.evictIdle(Date.now() + 10 * 60 * 60_000, 1), 1)
  assert.equal(ctx.agents.get(child.agentId), undefined)

  // subagents.send should transparently recreate the handle instead of failing with 'agent disposed'
  const follow = (await ctx.subagents.send(child.agentId, 'still there?')) as { text: string }
  assert.match(follow.text, /still there\?/)
})

test('subagents.send steering a running ACP subagent waits for flushed steered turn before releasing slot or tearing down', async () => {
  const ctx = await spine({ maxPerParent: 1, maxGlobal: 1 })
  let runIdx = 0
  let releaseTurn1!: () => void
  let releaseTurn2!: () => void
  const turn1Gate = new Promise<void>((r) => {
    releaseTurn1 = r
  })
  const turn2Gate = new Promise<void>((r) => {
    releaseTurn2 = r
  })
  let activeDuringTurn2 = -1

  ctx.agentLoop.setFactory((_cfg, _id, signal) => ({
    run: async (claimed) => {
      const idx = ++runIdx
      const text = claimed.map((c) => c.text).join('+')
      if (idx === 1) {
        signal.addEventListener('abort', () => releaseTurn1(), { once: true })
        await turn1Gate
        if (signal.aborted) throw new Error('cancelled')
        return { text: 'turn-1', steps: [] }
      }
      activeDuringTurn2 = ctx.subagents.activeCount()
      await turn2Gate
      return { text: `acp-steered:${text}`, steps: [{ name: 'acp', ok: true, detail: '' }] }
    },
  }))

  const spawnPromise = ctx.subagents.spawn({
    prompt: 'acp-initial',
    keepAlive: false,
    parentAgentId: 'P',
  }) as Promise<{ agentId: string; text: string; status: string }>
  await waitFor(() => runIdx === 1, 'acp turn 1 started')
  const childId = ctx.subagents.list('P')[0]!.agentId
  await ctx.sessions.patchConfig(childId, { runtime: 'acp', acp: { command: 'fake-acp' } })

  // Steering a running ACP subagent triggers internal flush; slot & handle must remain live until Turn 2 completes
  const queued = (await ctx.subagents.send(childId, 'acp-correction')) as { queued?: boolean }
  assert.equal(queued.queued, true)
  await waitFor(() => runIdx === 2, 'acp steered turn 2 started')
  assert.equal(activeDuringTurn2, 1, 'slot must stay held during ACP flushed steer turn')
  assert.ok(ctx.agents.get(childId), 'non-keepAlive handle must not be torn down mid-ACP-steer')

  releaseTurn2()
  const final = await spawnPromise
  assert.equal(final.text, 'acp-steered:acp-correction')
  assert.equal(final.status, 'completed')
  assert.equal(ctx.subagents.activeCount(), 0)
  assert.equal(ctx.agents.get(childId), undefined)
})

test('disposing the subagents service kills every managed child and frees slots', async () => {
  const ctx = await spine()
  const gates = gatedLoop(ctx)
  const bg = (await ctx.subagents.spawn({ prompt: 'bg', background: true })) as { agentId: string }
  const idle = (await ctx.subagents.spawn({ prompt: 'x', background: true })) as { agentId: string }
  await waitFor(() => gates.length === 2, 'children start')
  gates[1]!.resolve('quick')
  await waitFor(() => ctx.subagents.status(idle.agentId).status === 'idle', 'second child idle')
  assert.ok(ctx.agents.get(bg.agentId))
  assert.ok(ctx.agents.get(idle.agentId))
  const svc = ctx.subagents
  await ctx.subagentsFork.dispose()
  assert.equal(ctx.agents.get(bg.agentId), undefined)
  assert.equal(ctx.agents.get(idle.agentId), undefined)
  assert.equal(svc.activeCount(), 0)
})

test('subagent_spawn persists spawnedBy and spawnDepth for both fresh and inherited children', async () => {
  const ctx = await spine()
  const parent = await ctx.sessions.create('sub-parent', { title: 'Parent' })

  const fresh = (await ctx.subagents.spawn({
    prompt: 'fresh-work',
    parentAgentId: parent.id,
  })) as { agentId: string }
  const freshRec = await ctx.sessions.get(fresh.agentId)
  assert.equal(freshRec?.config?.spawnedBy, parent.id)
  assert.equal(freshRec?.config?.spawnDepth, 1)

  const inherited = (await ctx.subagents.spawn({
    prompt: 'inherit-work',
    parentAgentId: parent.id,
    inherit: true,
  })) as { agentId: string }
  const inheritedRec = await ctx.sessions.get(inherited.agentId)
  assert.equal(inheritedRec?.config?.spawnedBy, parent.id)
  assert.equal(inheritedRec?.config?.spawnDepth, 1)
})
