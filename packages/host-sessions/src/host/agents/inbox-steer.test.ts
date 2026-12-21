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

test('evictIdle and trimIdleToCapacity mark evicted LiveAgent disposed and call disposeAcpSession', async () => {
  const prev = process.env.BIU_AGENT_MAX_LIVES
  process.env.BIU_AGENT_MAX_LIVES = '2'
  try {
    const ctx = await boot()
    const disposedAcp: string[] = []
    const origDisposeAcp = ctx.acpRuntime.disposeSession.bind(ctx.acpRuntime)
    ctx.acpRuntime.disposeSession = (id: string) => {
      disposedAcp.push(id)
      return origDisposeAcp(id)
    }

    const a1 = await ctx.agents.create('evict-cap-1')
    const a2 = await ctx.agents.create('evict-cap-2')
    // Capacity trim evicts oldest idle (a1)
    const a3 = await ctx.agents.create('evict-cap-3')
    assert.equal(ctx.agents.get(a1.agentId), undefined)
    assert.ok(disposedAcp.includes('evict-cap-1'), 'trimIdleToCapacity must dispose ACP session')
    await assert.rejects(() => a1.send('stale'), /agent disposed/)

    // evictIdle also marks disposed and disposes ACP session
    assert.equal(ctx.agents.evictIdle(Date.now() + 10 * 60 * 60_000, 1), 2)
    assert.ok(disposedAcp.includes('evict-cap-2'))
    assert.ok(disposedAcp.includes('evict-cap-3'))
    await assert.rejects(() => a2.send('stale-2'), /agent disposed/)
    await assert.rejects(() => a3.send('stale-3'), /agent disposed/)
  } finally {
    if (prev === undefined) delete process.env.BIU_AGENT_MAX_LIVES
    else process.env.BIU_AGENT_MAX_LIVES = prev
  }
})

test('flush clears restartWhenIdle before aborting so .finally() cannot race and start a spurious turn', async () => {
  const ctx = await boot()
  const g1 = gate()
  const g2 = gate()
  const runs: Array<{ text: string; aborted: boolean }> = []
  ctx.agentLoop.create = ((_cfg: unknown, _id: string, signal: AbortSignal) => ({
    run: async (claimed: ClaimedInput[]) => {
      const idx = runs.length
      const entry = { text: claimed.map((c) => c.text).join('+'), aborted: false }
      runs.push(entry)
      if (idx === 0) {
        await g1.promise
        entry.aborted = signal.aborted
        if (signal.aborted) throw new Error('cancelled')
      } else if (idx === 1) {
        await g2.promise
      }
      return { text: `reply:${entry.text}`, steps: [] }
    },
  })) as unknown as typeof ctx.agentLoop.create

  const agent = await ctx.agents.create()
  void agent.send('turn-1', { wait: false })
  await waitFor(() => ctx.agents.isBusy(agent.agentId))

  // Queue a wake while busy -> sets restartWhenIdle = true
  await agent.send('turn-2', { wait: false })

  // flush({ wait: true }) must abort turn-1, NOT let .finally() race-start turn-2, and wait until turn-2 finishes
  let flushDone = false
  const flushPromise = agent.flush({ wait: true }).then((res) => {
    flushDone = true
    return res
  })
  await new Promise((r) => setTimeout(r, 15))
  g1.release()
  await waitFor(() => runs.length === 2)
  assert.equal(flushDone, false, 'flush({ wait: true }) must still be waiting while turn-2 is in progress')
  g2.release()
  const res = await flushPromise
  assert.equal(res.flushed, true)
  assert.equal(runs.length, 2, 'must not spawn a spurious extra turn')
  assert.equal(runs[0]!.aborted, true)
  assert.equal(runs[1]!.text, 'turn-2')
  assert.equal(ctx.agents.isBusy(agent.agentId), false)
})

test('concurrent wait:true send() callers receive their real turn results instead of empty turns', async () => {
  const ctx = await boot()
  const g1 = gate()
  const g2 = gate()
  let callIndex = 0
  ctx.agentLoop.create = (() => ({
    run: async (claimed: ClaimedInput[]) => {
      const idx = callIndex++
      const joined = claimed.map((c) => `${c.kind}:${c.text}`).join('|')
      if (idx === 0) await g1.promise
      else await g2.promise
      return { text: `result(${joined})`, steps: [{ name: `step-${idx}`, ok: true, detail: '' }] }
    },
  })) as unknown as typeof ctx.agentLoop.create

  const agent = await ctx.agents.create()
  const p1 = agent.send('first', { wait: true })
  await waitFor(() => ctx.agents.isBusy(agent.agentId))

  // Two concurrent wait:true callers while Turn 1 is running:
  // p2 queues as wake, p3 coalesces as inject into Turn 2
  const p2 = agent.send('second', { wait: true })
  const p3 = agent.send('third', { wait: true })

  let p2Settled = false
  let p3Settled = false
  void p2.then(() => {
    p2Settled = true
  })
  void p3.then(() => {
    p3Settled = true
  })

  await new Promise((r) => setTimeout(r, 20))
  assert.equal(p2Settled, false, 'p2 must not resolve prematurely while Turn 1 is running')
  assert.equal(p3Settled, false, 'p3 must not resolve prematurely with empty turn')

  g1.release()
  const r1 = await p1
  assert.equal(r1.text, 'result(wake:first)')
  assert.equal(p2Settled, false, 'p2 must still wait while Turn 2 is running')
  assert.equal(p3Settled, false, 'p3 must still wait while Turn 2 is running')

  g2.release()
  const [r2, r3] = await Promise.all([p2, p3])
  assert.equal(r2.text, 'result(wake:second|inject:third)')
  assert.equal(r3.text, 'result(wake:second|inject:third)')
  assert.equal(r2.steps.length, 1)
  assert.equal(r3.steps.length, 1)
  assert.equal(ctx.agents.isBusy(agent.agentId), false)
})

test('stranded inject-only items at end of turn are promoted cleanly and do not stall an active Goal', async () => {
  const ctx = await boot()
  const g1 = gate()
  const seen: string[][] = []
  let runs = 0
  ctx.agentLoop.create = ((_cfg: unknown, agentId: string) => ({
    run: async (claimed: ClaimedInput[]) => {
      runs += 1
      seen.push(claimed.map((c) => c.text))
      if (runs === 1) {
        // Never calls drainMidTurn -> inject arriving mid-turn is left in inbox at end of Turn 1
        await g1.promise
        return { text: 'turn-1', steps: [] }
      }
      if (runs === 3) {
        const goal = ctx.sessions.peek(agentId)?.config?.goal
        if (goal) {
          await ctx.sessions.patchConfig(agentId, { goal: { ...goal, status: 'achieved', summary: 'all green' } })
        }
        return { text: 'goal-done', steps: [] }
      }
      return { text: `turn-${runs}`, steps: [] }
    },
  })) as unknown as typeof ctx.agentLoop.create

  const agent = await ctx.agents.create()
  const goalTurn = agent.send('/goal finish work', { wait: true })
  await waitFor(() => ctx.agents.isBusy(agent.agentId))

  // Inject arrives mid-turn (no wake queued); Turn 1 does not drainMidTurn
  agent.inject('important hint')
  g1.release()

  const finalTurn = await goalTurn
  assert.equal(finalTurn.text, 'goal-done')
  assert.equal(runs, 3)
  assert.equal(seen[0]![0], '/goal finish work')
  assert.equal(seen[1]![0], 'important hint')
  assert.match(seen[2]![0]!, /goal 续跑/)
  assert.equal(ctx.agents.listInbox(agent.agentId).length, 0)
  assert.equal(ctx.sessions.peek(agent.agentId)?.config?.goal?.status, 'achieved')
})

test('handle.steer and steerInbox on ACP runtime flush immediately even when session record is uncached', async () => {
  const ctx = await boot()
  const agent = await ctx.agents.create()
  await ctx.sessions.patchConfig(agent.agentId, { runtime: 'acp', acp: { command: 'fake-acp' } })

  // Evict from sessions cache so sessions.peek(agentId) returns undefined!
  ctx.sessions.invalidateCache(agent.agentId)
  assert.equal(ctx.sessions.peek(agent.agentId), undefined)

  const g1 = gate()
  let aborted1 = false
  const runs = stubRunner(ctx, async (_rec, _opts, signal, i) => {
    if (i === 0) {
      signal.addEventListener('abort', () => {
        aborted1 = true
        g1.release()
      })
      await g1.promise
      if (signal.aborted) throw new Error('cancelled')
    }
  })

  // Start Turn 1, then invalidate cache again to test uncached peek() mid-turn
  void agent.send('acp-turn-1', { wait: false })
  await waitFor(() => ctx.agents.isBusy(agent.agentId))
  ctx.sessions.invalidateCache(agent.agentId)

  // Calling handle.steer() on an ACP session must abort & flush immediately instead of stalling mid-turn
  agent.steer!('acp-urgent-steer')
  await waitFor(() => runs.length >= 2 && !ctx.agents.isBusy(agent.agentId))
  assert.equal(aborted1, true, 'handle.steer on ACP must abort current turn and flush immediately')
  assert.deepEqual(runs[1]!.claimed.map((c) => c.text), ['acp-urgent-steer'])
  assert.equal(ctx.agents.listInbox(agent.agentId).length, 0)

  // Also verify steerInbox() on uncached ACP session flushes on first call
  const g2 = gate()
  let aborted2 = false
  const runs2 = stubRunner(ctx, async (_rec, _opts, signal, i) => {
    if (i === 0) {
      signal.addEventListener('abort', () => {
        aborted2 = true
        g2.release()
      })
      await g2.promise
      if (signal.aborted) throw new Error('cancelled')
    }
  })
  void agent.send('acp-turn-2', { wait: false })
  await waitFor(() => ctx.agents.isBusy(agent.agentId))
  await agent.send('acp-queued', { wait: false })
  const row = ctx.agents.listInbox(agent.agentId)[0]!
  ctx.sessions.invalidateCache(agent.agentId)
  assert.equal(ctx.agents.steerInbox(agent.agentId, row.id), true)
  await waitFor(() => runs2.length >= 2 && !ctx.agents.isBusy(agent.agentId))
  assert.equal(aborted2, true, 'steerInbox on uncached ACP session must flush immediately')
  assert.deepEqual(runs2[1]!.claimed.map((c) => c.text), ['acp-queued'])
})

test('concurrent handle.flush() calls are guarded against re-entrancy and do not double-abort the next turn', async () => {
  const ctx = await boot()
  const g1 = gate()
  const g2 = gate()
  const runs: Array<{ text: string; aborted: boolean }> = []
  ctx.agentLoop.create = ((_cfg: unknown, _id: string, signal: AbortSignal) => ({
    run: async (claimed: ClaimedInput[]) => {
      const idx = runs.length
      const entry = { text: claimed.map((c) => c.text).join('+'), aborted: false }
      runs.push(entry)
      if (idx === 0) {
        await g1.promise
        entry.aborted = signal.aborted
        if (signal.aborted) throw new Error('cancelled')
      } else if (idx === 1) {
        signal.addEventListener('abort', () => {
          entry.aborted = true
          g2.release()
        })
        await g2.promise
        if (signal.aborted) throw new Error('cancelled')
      }
      return { text: `reply:${entry.text}`, steps: [] }
    },
  })) as unknown as typeof ctx.agentLoop.create

  const agent = await ctx.agents.create()
  void agent.send('turn-1', { wait: false })
  await waitFor(() => ctx.agents.isBusy(agent.agentId))

  await agent.send('wake-a', { wait: false })
  // 模拟连续两次重入 flush（例如回车抖动 / 并发 steer + flush）
  const f1 = agent.flush({ wait: false })
  const f2 = agent.flush({ wait: false })
  const f3 = agent.flush({ wait: true })

  // 先放开正在取消中的 Turn 1
  g1.release()
  const [r1, r2] = await Promise.all([f1, f2])
  assert.equal(r1.flushed, true)
  assert.equal(r2.flushed, false, 're-entrant flush must be ignored while first flush is in progress')

  await waitFor(() => runs.length === 2)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(runs[0]!.aborted, true)
  assert.equal(runs[1]!.text, 'wake-a')
  assert.equal(runs[1]!.aborted, false, 'Turn 2 must NOT be aborted by re-entrant flush')

  g2.release()
  const r3 = await f3
  assert.equal(r3.flushed, false)
  await waitFor(() => !ctx.agents.isBusy(agent.agentId))
  assert.equal(runs.length, 2)
  assert.equal(runs[1]!.aborted, false)
})
