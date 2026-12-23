import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import * as tools from '@biu/host-tools'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import * as llm from '@biu/host-llm'
import * as agentLoop from '@biu/host-sessions/loop'
import * as agents from './index.ts'

test('send without api key still writes a durable turn', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })
  const agent = await ctx.agents.create()
  const turn = await agent.send('hello')
  assert.match(turn.text, /本地回声：hello/)
  const events = (await ctx.sessions.require(agent.agentId)).events.map((item) => item.type)
  assert.equal(events.includes('user/message'), true)
  assert.equal(events.includes('assistant/message'), true)
})

test('inject waits for the next wake and is logged first', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })
  const agent = await ctx.agents.create()
  agent.inject('note')
  await agent.send('go')
  const users = (await ctx.sessions.require(agent.agentId)).events.filter((item) => item.type === 'user/message')
  assert.deepEqual(users.map((item) => ('text' in item ? item.text : '')), ['note', 'go'])
  assert.equal(users[0] && 'kind' in users[0] ? users[0].kind : '', 'inject')
})

test('send wait:false returns immediately; isBusy clears when done', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })
  const agent = await ctx.agents.create()
  const pending = agent.send('async-hi', { wait: false })
  assert.equal(ctx.agents.isBusy(agent.agentId), true)
  const early = await pending
  assert.deepEqual(early, { text: '', steps: [] })
  // 等后台回合结束
  for (let i = 0; i < 50 && ctx.agents.isBusy(agent.agentId); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(ctx.agents.isBusy(agent.agentId), false)
  assert.equal(
    (await ctx.sessions.require(agent.agentId)).events.some(
      (event) => event.type === 'assistant/message',
    ),
    true,
  )
})

test('busy second send becomes inject alongside queued wake', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })
  const agent = await ctx.agents.create()

  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const originalCreate = ctx.agentLoop.create.bind(ctx.agentLoop)
  ctx.agentLoop.create = ((config, agentId, signal) => {
    const runner = originalCreate(config, agentId, signal)
    const originalRun = runner.run.bind(runner)
    runner.run = async (claimed) => {
      await gate
      return originalRun(claimed)
    }
    return runner
  }) as typeof ctx.agentLoop.create

  void agent.send('first', { wait: false })
  for (let i = 0; i < 20 && !ctx.agents.isBusy(agent.agentId); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(ctx.agents.isBusy(agent.agentId), true)

  await agent.send('follow-up wake', { wait: false })
  let inbox = ctx.agents.listInbox(agent.agentId)
  assert.equal(inbox.length, 1)
  assert.equal(inbox[0]?.kind, 'wake')
  assert.equal(inbox[0]?.text, 'follow-up wake')

  await agent.send('steer', { wait: false })
  inbox = ctx.agents.listInbox(agent.agentId)
  assert.equal(inbox.length, 2)
  assert.deepEqual(
    inbox.map((item) => item.kind),
    ['wake', 'inject'],
  )
  assert.equal(inbox[1]?.text, 'steer')

  release()
  for (let i = 0; i < 80 && ctx.agents.isBusy(agent.agentId); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(ctx.agents.listInbox(agent.agentId).length, 0)
  const users = (await ctx.sessions.require(agent.agentId)).events
    .filter((item) => item.type === 'user/message')
    .map((item) => ('text' in item ? item.text : ''))
  assert.ok(users.includes('first'))
  assert.ok(users.includes('steer'))
  assert.ok(users.includes('follow-up wake'))
})

test('flush aborts current turn and claims queued wake+inject', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })
  const agent = await ctx.agents.create()

  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let runs = 0
  const originalCreate = ctx.agentLoop.create.bind(ctx.agentLoop)
  ctx.agentLoop.create = ((config, agentId, signal) => {
    const runner = originalCreate(config, agentId, signal)
    const originalRun = runner.run.bind(runner)
    runner.run = async (claimed) => {
      runs += 1
      if (runs === 1) {
        await gate
        if (signal.aborted) throw new Error('cancelled')
      }
      return originalRun(claimed)
    }
    return runner
  }) as typeof ctx.agentLoop.create

  void agent.send('running-now', { wait: false })
  for (let i = 0; i < 20 && !ctx.agents.isBusy(agent.agentId); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  await agent.send('queued-wake', { wait: false })
  await agent.send('queued-inject', { wait: false })
  assert.equal(ctx.agents.listInbox(agent.agentId).length, 2)

  const flushPromise = agent.flush({ wait: false })
  // 让 abort 生效后再放行第一回合
  await new Promise((resolve) => setTimeout(resolve, 20))
  release()
  const flushed = await flushPromise
  assert.equal(flushed.flushed, true)

  for (let i = 0; i < 80 && ctx.agents.isBusy(agent.agentId); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(ctx.agents.listInbox(agent.agentId).length, 0)
  const users = (await ctx.sessions.require(agent.agentId)).events
    .filter((item) => item.type === 'user/message')
    .map((item) => ('text' in item ? item.text : ''))
  assert.ok(users.includes('queued-inject'))
  assert.ok(users.includes('queued-wake'))
})

test('cancel unblocks a hung tool and clears busy', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })
  ctx.tools.register({
    name: 'hang',
    description: 'hang',
    parameters: { type: 'object', properties: {} },
    execute: () => new Promise(() => undefined),
  })
  const originalCreate = ctx.agentLoop.create.bind(ctx.agentLoop)
  ctx.agentLoop.create = ((config, agentId, signal) => {
    const runner = originalCreate(config, agentId, signal)
    runner.run = async () => {
      await ctx.tools.invoke('hang', {}, signal)
      return { text: 'nope', steps: [] }
    }
    return runner
  }) as typeof ctx.agentLoop.create

  const agent = await ctx.agents.create()
  void agent.send('go', { wait: false })
  for (let i = 0; i < 20 && !ctx.agents.isBusy(agent.agentId); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(ctx.agents.isBusy(agent.agentId), true)
  agent.cancel()
  for (let i = 0; i < 50 && ctx.agents.isBusy(agent.agentId); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(ctx.agents.isBusy(agent.agentId), false)
})

test('cancel does not auto-kick a follow-up wake that was queued while running', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })
  ctx.tools.register({
    name: 'hang',
    description: 'hang',
    parameters: { type: 'object', properties: {} },
    execute: () => new Promise(() => undefined),
  })
  let runs = 0
  const originalCreate = ctx.agentLoop.create.bind(ctx.agentLoop)
  ctx.agentLoop.create = ((config, agentId, signal) => {
    const runner = originalCreate(config, agentId, signal)
    runner.run = async () => {
      runs += 1
      await ctx.tools.invoke('hang', {}, signal)
      return { text: 'nope', steps: [] }
    }
    return runner
  }) as typeof ctx.agentLoop.create
  const agent = await ctx.agents.create()
  void agent.send('go', { wait: false })
  for (let i = 0; i < 20 && !ctx.agents.isBusy(agent.agentId); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  await agent.send('follow-up', { wait: false })
  assert.equal(ctx.agents.listInbox(agent.agentId).some((item) => item.kind === 'wake'), true)
  agent.cancel()
  for (let i = 0; i < 50 && ctx.agents.isBusy(agent.agentId); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(ctx.agents.isBusy(agent.agentId), false)
  assert.equal(runs, 1)
  assert.equal(ctx.agents.listInbox(agent.agentId).some((item) => item.text === 'follow-up'), true)
})

test('/goal wakes continuation until the goal is marked complete', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })
  const agent = await ctx.agents.create()
  let runs = 0
  const originalCreate = ctx.agentLoop.create.bind(ctx.agentLoop)
  ctx.agentLoop.create = ((config, agentId, signal) => {
    const runner = originalCreate(config, agentId, signal)
    runner.run = async () => {
      runs += 1
      if (runs >= 2) {
        const current = ctx.sessions.peek(agent.agentId)?.config?.goal
        if (current) {
          await ctx.sessions.patchConfig(agent.agentId, {
            goal: { ...current, status: 'achieved', summary: 'verified' },
          })
        }
        return { text: 'done', steps: [] }
      }
      return { text: 'working', steps: [] }
    }
    return runner
  }) as typeof ctx.agentLoop.create

  const turn = await agent.send('/goal 修好测试')
  assert.equal(turn.text, 'done')
  assert.equal(runs, 2)
  assert.equal(ctx.sessions.peek(agent.agentId)?.config?.goal?.status, 'achieved')
  assert.equal(ctx.sessions.peek(agent.agentId)?.config?.goal?.objective, '修好测试')
})

test('/goal pause does not start an agent turn', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })
  const agent = await ctx.agents.create()
  await ctx.sessions.patchConfig(agent.agentId, {
    goal: { id: 'goal-x', objective: '修好测试', status: 'pursuing', turns: 0 },
  })
  const turn = await agent.send('/goal pause')
  assert.match(turn.text, /已暂停/)
  assert.equal(ctx.sessions.peek(agent.agentId)?.config?.goal?.status, 'paused')
  assert.equal(
    (await ctx.sessions.require(agent.agentId)).events.some((item) => item.type === 'turn/start'),
    false,
  )
})

test('controlGoal pause cancels the live turn so Goal cannot keep going', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })
  ctx.tools.register({
    name: 'hang',
    description: 'hang',
    parameters: { type: 'object', properties: {} },
    execute: () => new Promise(() => undefined),
  })
  const originalCreate = ctx.agentLoop.create.bind(ctx.agentLoop)
  ctx.agentLoop.create = ((config, agentId, signal) => {
    const runner = originalCreate(config, agentId, signal)
    runner.run = async () => {
      await ctx.tools.invoke('hang', {}, signal)
      return { text: 'nope', steps: [] }
    }
    return runner
  }) as typeof ctx.agentLoop.create
  const agent = await ctx.agents.create()
  await ctx.sessions.patchConfig(agent.agentId, {
    goal: { id: 'goal-x', objective: '修好测试', status: 'pursuing', turns: 0 },
  })
  void agent.send('go', { wait: false })
  for (let i = 0; i < 20 && !ctx.agents.isBusy(agent.agentId); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(ctx.agents.isBusy(agent.agentId), true)
  const result = await ctx.agents.controlGoal(agent.agentId, 'pause')
  assert.equal(result.goal?.status, 'paused')
  for (let i = 0; i < 50 && ctx.agents.isBusy(agent.agentId); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(ctx.agents.isBusy(agent.agentId), false)
})

test('controlGoal pause aborts the live turn before patchConfig returns', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })
  ctx.tools.register({
    name: 'hang',
    description: 'hang',
    parameters: { type: 'object', properties: {} },
    execute: () => new Promise(() => undefined),
  })
  const originalCreate = ctx.agentLoop.create.bind(ctx.agentLoop)
  ctx.agentLoop.create = ((config, agentId, signal) => {
    const runner = originalCreate(config, agentId, signal)
    runner.run = async () => {
      await ctx.tools.invoke('hang', {}, signal)
      return { text: 'nope', steps: [] }
    }
    return runner
  }) as typeof ctx.agentLoop.create
  const originalPatch = ctx.sessions.patchConfig.bind(ctx.sessions)
  let patchDone = false
  ctx.sessions.patchConfig = (async (id: string, patch: Parameters<typeof originalPatch>[1]) => {
    await new Promise((resolve) => setTimeout(resolve, 200))
    patchDone = true
    return originalPatch(id, patch)
  }) as typeof ctx.sessions.patchConfig
  const agent = await ctx.agents.create()
  await originalPatch(agent.agentId, {
    goal: { id: 'goal-x', objective: '修好测试', status: 'pursuing', turns: 0 },
  })
  void agent.send('go', { wait: false })
  for (let i = 0; i < 20 && !ctx.agents.isBusy(agent.agentId); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(ctx.agents.isBusy(agent.agentId), true)
  const paused = ctx.agents.controlGoal(agent.agentId, 'pause')
  for (let i = 0; i < 30 && ctx.agents.isBusy(agent.agentId); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(ctx.agents.isBusy(agent.agentId), false)
  assert.equal(patchDone, false)
  await paused
  assert.equal(patchDone, true)
})

test('controlGoal resume kicks again after a cancelled turn finishes draining', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })
  let runs = 0
  const originalCreate = ctx.agentLoop.create.bind(ctx.agentLoop)
  ctx.agentLoop.create = ((config, agentId, signal) => {
    const runner = originalCreate(config, agentId, signal)
    runner.run = async () => {
      runs += 1
      if (runs === 1) {
        await new Promise<void>((_resolve, reject) => {
          const fail = () => setTimeout(() => reject(new Error('cancelled')), 60)
          if (signal.aborted) fail()
          else signal.addEventListener('abort', fail, { once: true })
        })
      }
      return { text: 'resumed', steps: [] }
    }
    return runner
  }) as typeof ctx.agentLoop.create
  const agent = await ctx.agents.create()
  await ctx.sessions.patchConfig(agent.agentId, {
    goal: { id: 'goal-x', objective: '修好测试', status: 'paused', turns: 0 },
  })
  void agent.send('go', { wait: false })
  for (let i = 0; i < 20 && !ctx.agents.isBusy(agent.agentId); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(ctx.agents.isBusy(agent.agentId), true)
  agent.cancel()
  const result = await ctx.agents.controlGoal(agent.agentId, 'resume')
  assert.equal(result.goal?.status, 'pursuing')
  for (let i = 0; i < 40 && runs < 2; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(runs >= 2, true)
})

test('dropInbox and patchInbox edit queued wakes before they are claimed', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })
  ctx.tools.register({
    name: 'hang',
    description: 'hang',
    parameters: { type: 'object', properties: {} },
    execute: () => new Promise(() => undefined),
  })
  const originalCreate = ctx.agentLoop.create.bind(ctx.agentLoop)
  ctx.agentLoop.create = ((config, agentId, signal) => {
    const runner = originalCreate(config, agentId, signal)
    runner.run = async () => {
      await ctx.tools.invoke('hang', {}, signal)
      return { text: 'nope', steps: [] }
    }
    return runner
  }) as typeof ctx.agentLoop.create

  const agent = await ctx.agents.create()
  void agent.send('go', { wait: false })
  for (let i = 0; i < 20 && !ctx.agents.isBusy(agent.agentId); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  await agent.send('挺好的', { wait: false })
  const queued = ctx.agents.listInbox(agent.agentId)
  assert.equal(queued.length, 1)
  const id = queued[0]!.id
  assert.equal(ctx.agents.patchInbox(agent.agentId, id, '改一下'), true)
  assert.equal(ctx.agents.listInbox(agent.agentId)[0]?.text, '改一下')
  assert.equal(ctx.agents.patchInbox(agent.agentId, id, '   '), false)
  assert.equal(ctx.agents.dropInbox(agent.agentId, id), true)
  assert.equal(ctx.agents.listInbox(agent.agentId).length, 0)
  assert.equal(ctx.agents.dropInbox(agent.agentId, id), false)
  agent.cancel()
})

test('propagates parentTraceId & clientRoute to async agent:turn traces and reports live hotWorkspaces activeAgents', async () => {
  const { ObservabilityService } = await import('@biu/host-observability')
  const { runWithRequestWorkspace } = await import('@biu/host-runtime/data-paths')
  const ctx = new Context()
  const obs = new ObservabilityService(ctx)
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })

  let releaseTurn!: () => void
  const turnStarted = new Promise<void>((resolve) => {
    const originalCreate = ctx.agentLoop.create.bind(ctx.agentLoop)
    ctx.agentLoop.create = ((config, agentId, signal) => {
      const runner = originalCreate(config, agentId, signal)
      runner.run = async () => {
        obs.recordLlmMetric({ totalMs: 25, provider: 'deepseek', model: 'deepseek-chat', inputTokens: 40, outputTokens: 12 })
        resolve()
        await new Promise<void>((r) => {
          releaseTurn = r
        })
        return { text: 'traced-done', steps: [] }
      }
      return runner
    }) as typeof ctx.agentLoop.create
  })

  try {
    const agent = await runWithRequestWorkspace('ws-live-agent', () => ctx.agents.create())

    // Trigger async background turn (wait: false) inside an HTTP request trace
    await obs.runWithTrace(
      {
        method: 'POST',
        pattern: '/api/agents/:id/send',
        workspaceId: 'ws-live-agent',
        traceId: 'http-parent-req-1',
        parentTraceId: 'nav-front-99',
        clientRoute: '/w/:id/chat',
        kind: 'http',
      },
      async () => {
        await runWithRequestWorkspace('ws-live-agent', () => agent.send('hello trace', { wait: false }))
        obs.recordHttpFinish({
          method: 'POST',
          pattern: '/api/agents/:id/send',
          status: 200,
          totalMs: 14,
          workspaceId: 'ws-live-agent',
        })
      },
    )

    await turnStarted
    // While turn is running, hotWorkspaces must report live activeAgents = 1
    const midSnap = obs.getDiagnostics('15m')
    const hotMid = midSnap.hotWorkspaces.find((w) => w.workspaceId === 'ws-live-agent')
    assert.ok(hotMid)
    assert.equal(hotMid.activeAgents, 1)

    releaseTurn()
    for (let i = 0; i < 40 && ctx.agents.isBusy(agent.agentId); i += 1) {
      await new Promise((r) => setTimeout(r, 10))
    }

    const endSnap = obs.getDiagnostics('15m')
    const hotEnd = endSnap.hotWorkspaces.find((w) => w.workspaceId === 'ws-live-agent')
    assert.equal(hotEnd?.activeAgents, 0)

    const agentTrace = endSnap.recentTraces?.find((t) => t.kind === 'agent' && t.pattern === 'agent:turn')
    assert.ok(agentTrace, 'expected child agent:turn trace in recentTraces')
    assert.equal(agentTrace.parentTraceId, 'http-parent-req-1')
    assert.equal(agentTrace.clientRoute, '/w/:id/chat')
    assert.equal(agentTrace.workspaceId, 'ws-live-agent')
    assert.ok(agentTrace.spans?.some((s) => s.kind === 'llm' && s.name === 'deepseek/deepseek-chat'))

    // Related traces lookup from nav-front-99 finds both HTTP parent and 2nd-hop async agent:turn child
    const related = obs.getRelatedTraces('nav-front-99')
    assert.ok(related.some((t) => t.traceId === 'http-parent-req-1'))
    assert.ok(related.some((t) => t.traceId === agentTrace.traceId))
  } finally {
    await ctx.fiber.dispose()
  }
})

test('agent.send preserves persisted vision artifact image URLs on user/message and rejects invalid ones', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })

  try {
    const agent = await ctx.agents.create()
    await agent.send('看看这张图', {
      images: [
        {
          name: 'image-1.png',
          mime: 'image/png',
          url: `/api/agents/${agent.agentId}/artifacts/image-1.png`,
          path: `/tmp/.biu/artifacts/${agent.agentId}/image-1.png`,
        },
        {
          name: 'logo.svg',
          mime: 'image/png',
          url: `/api/agents/${agent.agentId}/artifacts/logo.svg`,
        },
        {
          name: 'evil.png',
          mime: 'image/png',
          url: `/api/agents/${agent.agentId}/artifacts/..%2Fsecret.png`,
        },
        {
          name: 'remote.png',
          mime: 'image/png',
          url: 'https://example.com/remote.png',
        },
      ],
    })

    const rec = await ctx.sessions.require(agent.agentId)
    const userMsg = rec.events.find((ev) => ev.type === 'user/message')
    assert.ok(userMsg && userMsg.type === 'user/message')
    assert.equal(userMsg.images?.length, 1)
    assert.equal(userMsg.images?.[0]?.name, 'image-1.png')
    assert.equal(userMsg.images?.[0]?.url, `/api/agents/${agent.agentId}/artifacts/image-1.png`)
    assert.equal(userMsg.images?.[0]?.path, `/tmp/.biu/artifacts/${agent.agentId}/image-1.png`)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('AgentsService routes send/inject/steer/flush/cancel through registered terminal-cli AgentRuntimeAdapter', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })

  const delivered: Array<{ agentId: string; text: string; kind: string; wait: boolean }> = []
  const cancelled: string[] = []
  let takenOverId = ''
  const unregister = ctx.agents.registerRuntimeAdapter({
    kind: 'terminal-cli',
    capabilities: {
      supportsMidTurnSteer: false,
      supportsGoalAutoContinue: false,
      supportsCloudDistributed: false,
      supportsPrePostStepHooks: false,
      supportsLiveUiContext: false,
      ownsExternalQueue: true,
    },
    owns: (agentId) => agentId === takenOverId,
    dispatch: async (agentId, input) => {
      delivered.push({ agentId, text: input.text, kind: input.kind, wait: input.wait })
      return { text: `cli-echo:${input.text}`, steps: [] }
    },
    steer: (agentId, input) => {
      delivered.push({ agentId, text: input.text, kind: input.kind, wait: input.wait })
    },
    cancel: async (agentId) => {
      cancelled.push(agentId)
      return true
    },
    release: async () => {},
  })

  try {
    const agent = await ctx.agents.create()
    takenOverId = agent.agentId
    assert.equal(ctx.agents.resolveAdapter(agent.agentId).kind, 'terminal-cli')

    // send() routes to terminal-cli adapter and never runs native/ACP agentLoop
    const res = await agent.send('你好外部 CLI')
    assert.equal(res.text, 'cli-echo:你好外部 CLI')
    assert.equal(delivered.length, 1)
    assert.deepEqual(delivered[0], { agentId: agent.agentId, text: '你好外部 CLI', kind: 'wake', wait: true })

    // inject() / steer() / flush() also route through the adapter
    agent.inject('后台补充')
    agent.steer?.('紧急提醒')
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(delivered.length, 3)
    assert.deepEqual(delivered[1], { agentId: agent.agentId, text: '后台补充', kind: 'inject', wait: false })
    assert.deepEqual(delivered[2], { agentId: agent.agentId, text: '紧急提醒', kind: 'steer', wait: false })

    // cancel() delegates to adapter.cancel()
    agent.cancel()
    assert.deepEqual(cancelled, [agent.agentId])
    assert.equal(await ctx.agents.cancelAgent(agent.agentId), true)
    assert.equal(cancelled.length, 2)

    const flushRes = await agent.flush()
    assert.equal(flushRes.flushed, false)
    assert.equal(delivered.length, 3)

    // No native/ACP turn events were written while terminal-cli adapter owned the agent
    const rec = await ctx.sessions.require(agent.agentId)
    assert.equal(rec.events.filter((ev) => ev.type === 'user/message').length, 0)

    // Once adapter is unregistered, send() resumes native execution normally
    unregister()
    assert.equal(ctx.agents.resolveAdapter(agent.agentId).kind, 'native')
    const nativeTurn = await agent.send('回到原生')
    assert.match(nativeTurn.text, /本地回声：回到原生/)
  } finally {
    unregister()
    await ctx.fiber.dispose()
  }
})

test('AgentsService /clear and /compact slash commands append system/compact and reset ACP remote session state', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })
  const disposed: string[] = []
  const acpRuntime = ctx.get('acpRuntime' as never) as unknown as { disposeSession: (id: string) => boolean }
  const origDispose = acpRuntime.disposeSession.bind(acpRuntime)
  acpRuntime.disposeSession = (id: string) => {
    disposed.push(id)
    return origDispose(id)
  }

  try {
    const agent = await ctx.agents.create()
    await ctx.sessions.patchConfig(agent.agentId, {
      runtime: 'acp',
      acp: {
        preset: 'gemini',
        command: 'gemini',
        args: ['--acp'],
        remoteSessionId: 'remote-1',
        syncedEventSeq: 4,
      },
      acpRemoteSessions: {
        'gemini --acp': { sessionId: 'remote-1', syncedEventSeq: 4 },
      },
    })
    await ctx.sessions.append(agent.agentId, { type: 'user/message', text: 'Working on auth flow', kind: 'wake' })
    await ctx.sessions.append(agent.agentId, { type: 'assistant/message', text: 'Updated login handler' })

    // /compact -> writes user/message + system/compact(summary), clears remoteSessionId & disposes ACP
    disposed.length = 0
    const compactTurn = await agent.send('/compact')
    assert.equal(compactTurn.text, '已压缩上下文。')
    assert.ok(disposed.includes(agent.agentId))
    const afterCompact = await ctx.sessions.require(agent.agentId)
    const compactEv = afterCompact.events.at(-1)
    assert.equal(compactEv?.type, 'system/compact')
    assert.ok(compactEv?.type === 'system/compact' && compactEv.text.includes('Working on auth flow'))
    assert.equal(afterCompact.config?.acp?.remoteSessionId, undefined)
    assert.equal(afterCompact.config?.acp?.syncedEventSeq, undefined)
    assert.equal(afterCompact.config?.acpRemoteSessions, undefined)

    // Re-seed remote session and run /clear -> writes empty system/compact & resets ACP
    await ctx.sessions.patchConfig(agent.agentId, {
      acp: {
        preset: 'gemini',
        command: 'gemini',
        args: ['--acp'],
        remoteSessionId: 'remote-2',
        syncedEventSeq: 9,
      },
    })
    disposed.length = 0
    const clearTurn = await agent.send('/clear')
    assert.equal(clearTurn.text, '已清空上下文。')
    assert.ok(disposed.includes(agent.agentId))
    const afterClear = await ctx.sessions.require(agent.agentId)
    const clearEv = afterClear.events.at(-1)
    assert.equal(clearEv?.type, 'system/compact')
    assert.equal(clearEv?.type === 'system/compact' ? clearEv.text : null, '')
    assert.equal(afterClear.config?.acp?.remoteSessionId, undefined)
    assert.equal(afterClear.config?.acp?.syncedEventSeq, undefined)
    assert.equal(afterClear.config?.acpRemoteSessions, undefined)
  } finally {
    await ctx.fiber.dispose()
  }
})
