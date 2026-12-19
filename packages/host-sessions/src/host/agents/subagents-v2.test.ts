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

test('parent abort signal cascades to background subagents', async () => {
  const ctx = await spine()
  const gates = gatedLoop(ctx)
  const parentAbort = new AbortController()
  const started = (await ctx.tools.invoke(
    'subagent_spawn',
    { prompt: 'bg', background: true },
    parentAbort.signal,
  )) as { agentId: string }
  await waitFor(() => gates.length === 1, 'child start')
  parentAbort.abort()
  await waitFor(() => ctx.subagents.status(started.agentId).status === 'killed', 'cascade kill')
  assert.equal(ctx.subagents.activeCount(), 0)
  assert.equal(ctx.agents.get(started.agentId), undefined)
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
