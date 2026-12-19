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
import type { AgentRunOptions, ClaimedInput } from '@biu/types/agent-loop'

async function boot() {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })
  return ctx
}

interface RunRecord {
  claimed: ClaimedInput[]
  drained: ClaimedInput[][]
  aborted: boolean
}

/** 替换 runner：每次 run 记录 claimed，并按 script 决定回合怎么跑。 */
function stubRunner(
  ctx: Awaited<ReturnType<typeof boot>>,
  script: (run: RunRecord, opts: AgentRunOptions | undefined, signal: AbortSignal, index: number) => Promise<void>,
) {
  const runs: RunRecord[] = []
  ctx.agentLoop.create = ((_config: unknown, _agentId: string, signal: AbortSignal) => ({
    run: async (claimed: ClaimedInput[], opts?: AgentRunOptions) => {
      const record: RunRecord = { claimed, drained: [], aborted: false }
      runs.push(record)
      const wrapped: AgentRunOptions | undefined = opts && {
        drainMidTurn: () => {
          const items = opts.drainMidTurn?.() ?? []
          record.drained.push(items)
          return items
        },
      }
      try {
        await script(record, wrapped, signal, runs.length - 1)
      } catch (error) {
        record.aborted = signal.aborted
        throw error
      }
      return { text: 'ok', steps: [] }
    },
  })) as unknown as typeof ctx.agentLoop.create
  return runs
}

async function waitFor(cond: () => boolean, ms = 1500) {
  for (let i = 0; i < ms / 10 && !cond(); i += 1) await new Promise((r) => setTimeout(r, 10))
}

function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

test('claim keeps chronological order: inject before and after the wake stay in enqueue order', async () => {
  const ctx = await boot()
  const runs = stubRunner(ctx, async () => {})
  const agent = await ctx.agents.create()
  agent.inject('inject-1')
  // 先挂住：直接用 inbox 内部顺序验证，send 会 claim 一次
  await agent.send('wake-1')
  assert.deepEqual(
    runs[0]!.claimed.map((item) => `${item.kind}:${item.text}`),
    ['inject:inject-1', 'wake:wake-1'],
  )

  // 忙碌时：wake-2 先到，然后 inject-2 / steer-2（有 wake 排队时 steer 也并入该回合，保持时间顺序）
  const g = gate()
  const runs2 = stubRunner(ctx, async (_r, _o, _s, i) => {
    if (i === 0) await g.promise
  })
  void agent.send('busy', { wait: false })
  await waitFor(() => ctx.agents.isBusy(agent.agentId))
  await agent.send('wake-2', { wait: false })
  agent.inject('inject-2')
  agent.steer?.('steer-2')
  assert.deepEqual(
    ctx.agents.listInbox(agent.agentId).map((row) => row.kind),
    ['wake', 'inject', 'steer'],
  )
  g.release()
  await waitFor(() => runs2.length >= 2)
  assert.deepEqual(
    runs2[1]!.claimed.map((item) => `${item.kind}:${item.text}`),
    ['wake:wake-2', 'inject:inject-2', 'steer:steer-2'],
  )
})

test('claim leaves later wakes queued for the next turn', async () => {
  const ctx = await boot()
  const g = gate()
  const runs = stubRunner(ctx, async (_r, _o, _s, i) => {
    if (i === 0) await g.promise
  })
  const agent = await ctx.agents.create()
  void agent.send('w1', { wait: false })
  await waitFor(() => ctx.agents.isBusy(agent.agentId))
  await agent.send('w2', { wait: false })
  g.release()
  await waitFor(() => runs.length >= 2 && !ctx.agents.isBusy(agent.agentId))
  assert.deepEqual(runs.map((run) => run.claimed.map((item) => item.text)), [['w1'], ['w2']])
})

test('steer while running is drained mid-turn without aborting the turn', async () => {
  const ctx = await boot()
  const g = gate()
  const runs = stubRunner(ctx, async (record, opts, signal) => {
    await g.promise
    // 步间：领走 steer
    const items = opts?.drainMidTurn?.() ?? []
    assert.equal(signal.aborted, false)
    assert.deepEqual(items.map((item) => item.text), ['change course'])
    assert.equal(record.claimed.length, 1)
  })
  const agent = await ctx.agents.create()
  void agent.send('long task', { wait: false })
  await waitFor(() => ctx.agents.isBusy(agent.agentId))
  const events: Array<Array<{ kind: string }>> = []
  const off = ctx.on('agent/inbox', (payload) => {
    if (payload.agentId === agent.agentId) events.push(payload.inbox)
  })
  agent.steer?.('change course')
  assert.deepEqual(ctx.agents.listInbox(agent.agentId).map((row) => row.kind), ['steer'])
  g.release()
  await waitFor(() => !ctx.agents.isBusy(agent.agentId))
  off()
  // 只有一个回合：steer 在回合内被领走，没有重启
  assert.equal(runs.length, 1)
  assert.deepEqual(runs[0]!.drained.map((items) => items.map((item) => item.text)), [['change course']])
  assert.equal(ctx.agents.listInbox(agent.agentId).length, 0)
  // 入队 emit 一次 steer，领走再 emit 一次空队列
  assert.deepEqual(events.at(-1), [])
  assert.ok(events.some((inbox) => inbox.some((row) => row.kind === 'steer')))
})

test('drainMidTurn takes injects only when no wake is queued, and is a no-op when empty', async () => {
  const ctx = await boot()
  const g1 = gate()
  const g2 = gate()
  let firstDrain: ClaimedInput[] = []
  let emptyDrain: ClaimedInput[] = [{ kind: 'wake', text: 'sentinel' }]
  let secondDrain: ClaimedInput[] = []
  const runs = stubRunner(ctx, async (_r, opts, _s, i) => {
    if (i !== 0) return
    await g1.promise
    firstDrain = opts?.drainMidTurn?.() ?? []
    emptyDrain = opts?.drainMidTurn?.() ?? []
    await g2.promise
    secondDrain = opts?.drainMidTurn?.() ?? []
  })
  const agent = await ctx.agents.create()
  void agent.send('t', { wait: false })
  await waitFor(() => ctx.agents.isBusy(agent.agentId))
  agent.inject('i-no-wake') // 无 wake 排队：回合中途可领
  agent.steer?.('s1')
  g1.release()
  await waitFor(() => emptyDrain.length === 0 && firstDrain.length > 0)
  assert.deepEqual(firstDrain.map((item) => item.text), ['i-no-wake', 's1'])
  assert.deepEqual(emptyDrain, [])

  // 现在排一条 wake：之后到的 inject 属于那条 wake，不能被抢走；steer 仍被领走
  await agent.send('queued-wake', { wait: false })
  agent.inject('i-with-wake')
  agent.steer?.('s2')
  g2.release()
  await waitFor(() => runs.length >= 2 && !ctx.agents.isBusy(agent.agentId))
  assert.deepEqual(secondDrain.map((item) => item.text), ['s2'])
  assert.deepEqual(
    runs[1]!.claimed.map((item) => `${item.kind}:${item.text}`),
    ['wake:queued-wake', 'inject:i-with-wake'],
  )
})

test('steer when idle falls back to starting a turn', async () => {
  const ctx = await boot()
  const runs = stubRunner(ctx, async () => {})
  const agent = await ctx.agents.create()
  assert.equal(typeof agent.steer, 'function')
  agent.steer!('hello from idle')
  await waitFor(() => runs.length >= 1 && !ctx.agents.isBusy(agent.agentId))
  assert.equal(runs.length, 1)
  assert.deepEqual(runs[0]!.claimed.map((item) => `${item.kind}:${item.text}`), ['wake:hello from idle'])
  assert.equal(ctx.agents.listInbox(agent.agentId).length, 0)
})

test('steer that arrives after the last step is promoted and starts a follow-up turn', async () => {
  const ctx = await boot()
  const g = gate()
  const runs = stubRunner(ctx, async (_r, _opts, _s, i) => {
    // 第一回合从不调用 drainMidTurn（模拟 steer 到得太晚）
    if (i === 0) await g.promise
  })
  const agent = await ctx.agents.create()
  void agent.send('first', { wait: false })
  await waitFor(() => ctx.agents.isBusy(agent.agentId))
  agent.steer?.('late steer')
  g.release()
  await waitFor(() => runs.length >= 2 && !ctx.agents.isBusy(agent.agentId))
  assert.equal(runs.length, 2)
  assert.deepEqual(runs[1]!.claimed.map((item) => item.text), ['late steer'])
  assert.equal(ctx.agents.listInbox(agent.agentId).length, 0)
})

test('cancel does not resurrect stranded steer items', async () => {
  const ctx = await boot()
  const g = gate()
  const runs = stubRunner(ctx, async (_r, _o, signal) => {
    await g.promise
    if (signal.aborted) throw new Error('cancelled')
  })
  const agent = await ctx.agents.create()
  void agent.send('first', { wait: false })
  await waitFor(() => ctx.agents.isBusy(agent.agentId))
  agent.steer?.('after-cancel')
  agent.cancel()
  g.release()
  await waitFor(() => !ctx.agents.isBusy(agent.agentId))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(runs.length, 1)
  assert.equal(ctx.agents.isBusy(agent.agentId), false)
})

test('flush promotes inject/steer-only queues instead of no-op', async () => {
  const ctx = await boot()
  const runs = stubRunner(ctx, async () => {})
  const agent = await ctx.agents.create()
  assert.deepEqual(await agent.flush({ wait: true }), { flushed: false })

  agent.inject('only-inject')
  assert.deepEqual(ctx.agents.listInbox(agent.agentId).map((row) => row.kind), ['inject'])
  const result = await agent.flush({ wait: true })
  assert.equal(result.flushed, true)
  assert.equal(runs.length, 1)
  assert.deepEqual(runs[0]!.claimed.map((item) => `${item.kind}:${item.text}`), ['wake:only-inject'])
  assert.equal(ctx.agents.listInbox(agent.agentId).length, 0)
})

test('flush on a running agent with only a steer queued aborts and claims it', async () => {
  const ctx = await boot()
  const g = gate()
  const runs = stubRunner(ctx, async (_r, _o, signal, i) => {
    if (i === 0) {
      await g.promise
      if (signal.aborted) throw new Error('cancelled')
    }
  })
  const agent = await ctx.agents.create()
  void agent.send('running', { wait: false })
  await waitFor(() => ctx.agents.isBusy(agent.agentId))
  agent.steer?.('interrupt me')
  agent.inject('extra')
  const flushing = agent.flush({ wait: false })
  await new Promise((r) => setTimeout(r, 20))
  g.release()
  assert.equal((await flushing).flushed, true)
  await waitFor(() => runs.length >= 2 && !ctx.agents.isBusy(agent.agentId))
  assert.deepEqual(runs[1]!.claimed.map((item) => `${item.kind}:${item.text}`), ['wake:interrupt me', 'inject:extra'])
})

test('evictIdle never drops agents with pending inbox, and listInbox does not allocate LiveAgent', async () => {
  const ctx = await boot()
  stubRunner(ctx, async () => {})
  assert.deepEqual(ctx.agents.listInbox('never-created'), [])
  assert.equal(ctx.agents.get('never-created'), undefined)

  const agent = await ctx.agents.create('pending-1')
  agent.inject('keep me')
  assert.equal(ctx.agents.evictIdle(Date.now() + 10 * 60 * 60_000, 1), 0)
  assert.deepEqual(ctx.agents.listInbox('pending-1').map((row) => row.text), ['keep me'])
  agent.dispose()
  assert.deepEqual(ctx.agents.listInbox('pending-1'), [])
  assert.equal(ctx.agents.get('pending-1'), undefined)
})

test('steerInbox promotes a queued wake item into mid-turn steer without aborting the running turn', async () => {
  const ctx = await boot()
  const step1 = gate()
  let drainedMidTurn: string[] = []
  let wasAborted = false
  stubRunner(ctx, async (_claimed, opts, signal, i) => {
    if (i === 0) {
      await step1.promise
      wasAborted = signal.aborted
      drainedMidTurn = (opts?.drainMidTurn?.() ?? []).map((item) => `${item.kind}:${item.text}`)
    }
  })

  const agent = await ctx.agents.create()
  void agent.send('first-turn', { wait: false })
  await waitFor(() => ctx.agents.isBusy(agent.agentId))

  // Default send while busy queues as wake (stays queued, not drained mid-turn)
  await agent.send('queued-msg', { wait: false })
  const rows = ctx.agents.listInbox(agent.agentId)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.kind, 'wake')

  // Clicking send on that queued row promotes it to steer without aborting
  assert.equal(ctx.agents.steerInbox(agent.agentId, rows[0]!.id), true)
  assert.equal(ctx.agents.listInbox(agent.agentId)[0]!.kind, 'steer')

  step1.release()
  await waitFor(() => !ctx.agents.isBusy(agent.agentId))
  assert.equal(wasAborted, false, 'steerInbox must NOT abort the running turn')
  assert.deepEqual(drainedMidTurn, ['steer:queued-msg'])
  assert.equal(ctx.agents.listInbox(agent.agentId).length, 0)
})

test('steerInbox promoted from queued wake still runs follow-up turn if turn ends without draining mid-turn', async () => {
  const ctx = await boot()
  const step1 = gate()
  const runs = stubRunner(ctx, async (_claimed, _opts, _signal, i) => {
    if (i === 0) await step1.promise
    // Intentionally never calls drainMidTurn (e.g. last step or turn ending right away)
  })

  const agent = await ctx.agents.create()
  void agent.send('first-turn', { wait: false })
  await waitFor(() => ctx.agents.isBusy(agent.agentId))

  // Queuing a wake while busy sets restartWhenIdle = true
  await agent.send('queued-msg', { wait: false })
  const rows = ctx.agents.listInbox(agent.agentId)
  assert.equal(rows[0]!.kind, 'wake')

  // Promoting wake -> steer must NOT deadlock when turn 1 finishes with restartWhenIdle = true
  assert.equal(ctx.agents.steerInbox(agent.agentId, rows[0]!.id), true)
  assert.equal(ctx.agents.listInbox(agent.agentId)[0]!.kind, 'steer')

  step1.release()
  await waitFor(() => runs.length === 2 && !ctx.agents.isBusy(agent.agentId))
  assert.deepEqual(
    runs[1]!.claimed.map((item) => item.text),
    ['queued-msg'],
  )
  assert.equal(ctx.agents.listInbox(agent.agentId).length, 0)
})

test('clicking steerInbox a second time on an already-steering item interrupts and flushes immediately', async () => {
  const ctx = await boot()
  const step1 = gate()
  let aborted = false
  const runs = stubRunner(ctx, async (_claimed, _opts, signal, i) => {
    if (i === 0) {
      signal.addEventListener('abort', () => {
        aborted = true
        step1.release()
      })
      await step1.promise
    }
  })

  const agent = await ctx.agents.create()
  void agent.send('long-running', { wait: false })
  await waitFor(() => ctx.agents.isBusy(agent.agentId))

  await agent.send('urgent-msg', { wait: false })
  const row = ctx.agents.listInbox(agent.agentId)[0]!

  // 1st steer promotes wake -> steer without aborting
  assert.equal(ctx.agents.steerInbox(agent.agentId, row.id), true)
  assert.equal(aborted, false)
  assert.equal(ctx.agents.listInbox(agent.agentId)[0]!.kind, 'steer')

  // 2nd steer on already-steering item force-flushes immediately
  assert.equal(ctx.agents.steerInbox(agent.agentId, row.id), true)
  await waitFor(() => runs.length === 2 && !ctx.agents.isBusy(agent.agentId))
  assert.equal(aborted, true)
  assert.deepEqual(
    runs[1]!.claimed.map((item) => item.text),
    ['urgent-msg'],
  )
  assert.equal(ctx.agents.listInbox(agent.agentId).length, 0)
})
