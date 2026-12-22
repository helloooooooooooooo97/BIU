import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { apply } from './notices-service.ts'
import type { AgentStateNotifySnapshot } from './agent-state-notifier.ts'

async function flushAsync() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
  }
  await new Promise((resolve) => setTimeout(resolve, 10))
}

function createHarness() {
  const ctx = new Context()
  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  const accountEvents: Array<{ accountId: string; type: string; payload: Record<string, unknown> }> = []
  const workspaceBroadcasts: Array<{ type: string; payload: Record<string, unknown>; workspaceId?: string; accountId?: string }> = []
  const titles = new Map<string, string>()

  class HttpStub extends Service {
    constructor(c: Context) {
      super(c, 'http')
    }
    route() {}
    broadcastAccount(accountId: string, type: string, payload: Record<string, unknown>) {
      accountEvents.push({ accountId, type, payload })
    }
    broadcast(type: string, payload: Record<string, unknown>, workspaceId?: string, accountId?: string) {
      workspaceBroadcasts.push({ type, payload, workspaceId, accountId })
    }
  }

  class SessionsStub extends Service {
    constructor(c: Context) {
      super(c, 'sessions')
    }
    peekSummary(id: string) {
      const title = titles.get(id)
      return title ? { title } : undefined
    }
  }

  ctx.provide('sqlDriver')
  ctx.set('sqlDriver', driver as never)
  new HttpStub(ctx)
  new SessionsStub(ctx)

    let fiber: { dispose?: () => Promise<void> | void } | undefined
    return {
    ctx,
    driver,
    titles,
    accountEvents,
    workspaceBroadcasts,
    emitState(snapshot: AgentStateNotifySnapshot) {
      ;(ctx.emit as (name: string, payload: unknown) => void)('agent/state', snapshot)
    },
    async start() {
      fiber = (await ctx.plugin({ apply })) as unknown as { dispose?: () => Promise<void> | void }
      const svc = ctx.get('notices')
      assert.ok(svc)
      return svc
    },
    async disposePlugin() {
      await fiber?.dispose?.()
    },
    async close() {
      await driver.close()
    },
  }
}

test('emits notices and toasts for working -> waiting, working -> error, and working -> idle (>=10s)', async () => {
  const h = createHarness()
  h.titles.set('agent-1', '研发助手')
  h.titles.set('agent-2', '终端助手')
  try {
    const svc = await h.start()

    await runWithAccount('acct-alice', () =>
      runWithRequestWorkspace('ws-1', async () => {
        // working -> waiting (approval)
        h.emitState({ agentId: 'agent-1', revision: 2, state: 'working', updatedAt: 1_000 })
        h.emitState({
          agentId: 'agent-1',
          revision: 3,
          state: 'waiting',
          waitingCount: 2,
          waitingSource: 'approval',
          updatedAt: 2_500,
        })
        await flushAsync()

        // waiting -> working -> idle (total 12s >= 10s, duration preserved across approval pause)
        h.emitState({ agentId: 'agent-1', revision: 4, state: 'working', updatedAt: 5_000 })
        h.emitState({
          agentId: 'agent-1',
          revision: 5,
          state: 'idle',
          lastTurnEndedAt: 13_000,
          lastTurnEndReason: 'complete',
          lastCompletedRevision: 5,
          updatedAt: 13_000,
        })
        await flushAsync()

        // working -> error (even if duration < 10s)
        h.emitState({ agentId: 'agent-1', revision: 6, state: 'working', updatedAt: 20_000 })
        h.emitState({
          agentId: 'agent-1',
          revision: 7,
          state: 'error',
          errorReason: 'rate_limit',
          lastCompletedRevision: 7,
          updatedAt: 21_000,
        })
        await flushAsync()

        // working -> waiting (terminal-prompt)
        h.emitState({ agentId: 'agent-2', revision: 2, state: 'working', updatedAt: 1_000 })
        h.emitState({
          agentId: 'agent-2',
          revision: 3,
          state: 'waiting',
          waitingCount: 1,
          waitingSource: 'terminal-prompt',
          updatedAt: 2_000,
        })
        await flushAsync()

        const rows = await svc.store.listAsync()
        assert.equal(rows.length, 4)

        const byTitle = new Map(rows.map((r) => [r.title, r]))
        assert.equal(byTitle.get('研发助手 需要审批')?.kind, 'approval')
        assert.equal(byTitle.get('研发助手 需要审批')?.level, 'warning')
        assert.equal(byTitle.get('研发助手 需要审批')?.href, '/agents/agent-1')
        assert.match(byTitle.get('研发助手 需要审批')?.body ?? '', /2 项操作/)

        assert.equal(byTitle.get('研发助手 已完成')?.kind, 'session')
        assert.equal(byTitle.get('研发助手 已完成')?.level, 'success')
        assert.equal(byTitle.get('研发助手 已完成')?.href, '/agents/agent-1')
        assert.equal(byTitle.get('研发助手 已完成')?.body, '耗时 12s')

        assert.equal(byTitle.get('研发助手 执行出错')?.kind, 'session')
        assert.equal(byTitle.get('研发助手 执行出错')?.level, 'error')
        assert.equal(byTitle.get('研发助手 执行出错')?.body, 'rate_limit')
        assert.equal(byTitle.get('研发助手 执行出错')?.href, '/agents/agent-1')

        assert.equal(byTitle.get('终端助手 等待输入')?.kind, 'session')
        assert.equal(byTitle.get('终端助手 等待输入')?.level, 'warning')
        assert.equal(byTitle.get('终端助手 等待输入')?.href, '/agents/agent-2')

        const toasts = h.accountEvents.filter((e) => e.type === 'ui/toast')
        assert.equal(toasts.length, 4)
        for (const evt of toasts) {
          assert.equal(evt.payload.silentIfFocused, true)
          assert.ok(evt.payload.agentId === 'agent-1' || evt.payload.agentId === 'agent-2')
        }
        assert.equal(toasts[0]?.payload.level, 'warning')
        assert.equal(toasts[1]?.payload.level, 'success')
        assert.equal(toasts[2]?.payload.level, 'error')
        assert.equal(toasts[3]?.payload.level, 'warning')
      }),
    )
  } finally {
    await h.close()
  }
})

test('suppresses short working -> idle turns (<10s), startup hydration states, and duplicates', async () => {
  const h = createHarness()
  h.titles.set('agent-hydrated', '历史代理')
  h.titles.set('agent-fast', '秒回代理')
  try {
    const svc = await h.start()

    await runWithAccount('acct-alice', () =>
      runWithRequestWorkspace('ws-1', async () => {
        // First seen historical waiting/error/idle states must NEVER notify on startup/hydration.
        h.emitState({
          agentId: 'agent-hydrated',
          revision: 10,
          state: 'waiting',
          waitingCount: 1,
          waitingSource: 'approval',
          updatedAt: 1_000,
        })
        h.emitState({
          agentId: 'agent-hydrated-err',
          revision: 11,
          state: 'error',
          errorReason: 'host-restart',
          lastCompletedRevision: 11,
          updatedAt: 1_000,
        })
        // waiting -> idle directly is NOT a working -> idle edge.
        h.emitState({
          agentId: 'agent-hydrated',
          revision: 12,
          state: 'idle',
          lastTurnEndedAt: 20_000,
          lastTurnEndReason: 'complete',
          lastCompletedRevision: 12,
          updatedAt: 20_000,
        })
        await flushAsync()

        // Short turn (< 10s) must be suppressed.
        h.emitState({ agentId: 'agent-fast', revision: 2, state: 'working', updatedAt: 1_000 })
        h.emitState({
          agentId: 'agent-fast',
          revision: 3,
          state: 'idle',
          lastTurnEndedAt: 9_999,
          lastTurnEndReason: 'complete',
          lastCompletedRevision: 3,
          updatedAt: 9_999,
        })
        await flushAsync()

        assert.equal((await svc.store.listAsync()).length, 0)
        assert.equal(h.accountEvents.filter((e) => e.type === 'ui/toast').length, 0)

        // Exact 10s turn fires once; duplicate lastCompletedRevision and stale revision are dropped.
        h.emitState({ agentId: 'agent-fast', revision: 4, state: 'working', updatedAt: 20_000 })
        h.emitState({
          agentId: 'agent-fast',
          revision: 5,
          state: 'idle',
          lastTurnEndedAt: 30_000,
          lastTurnEndReason: 'complete',
          lastCompletedRevision: 5,
          updatedAt: 30_000,
        })
        // Stale revision replay
        h.emitState({
          agentId: 'agent-fast',
          revision: 5,
          state: 'idle',
          lastTurnEndedAt: 30_000,
          lastCompletedRevision: 5,
          updatedAt: 30_000,
        })
        // Same lastCompletedRevision re-emitted after another working blip
        h.emitState({ agentId: 'agent-fast', revision: 6, state: 'working', updatedAt: 40_000 })
        h.emitState({
          agentId: 'agent-fast',
          revision: 7,
          state: 'idle',
          lastTurnEndedAt: 55_000,
          lastTurnEndReason: 'complete',
          lastCompletedRevision: 5,
          updatedAt: 55_000,
        })
        await flushAsync()

        const rows = await svc.store.listAsync()
        assert.equal(rows.length, 1)
        assert.equal(rows[0]?.title, '秒回代理 已完成')
        assert.equal(h.accountEvents.filter((e) => e.type === 'ui/toast').length, 1)
      }),
    )
  } finally {
    await h.close()
  }
})

test('does not emit duplicate approval notices when waitingCount increases while already waiting', async () => {
  const h = createHarness()
  h.titles.set('agent-approval', '审批代理')
  try {
    const svc = await h.start()

    await runWithAccount('acct-alice', () =>
      runWithRequestWorkspace('ws-1', async () => {
        h.emitState({ agentId: 'agent-approval', revision: 2, state: 'working', updatedAt: 1_000 })
        h.emitState({
          agentId: 'agent-approval',
          revision: 3,
          state: 'waiting',
          waitingCount: 1,
          waitingSource: 'approval',
          updatedAt: 2_000,
        })
        h.emitState({
          agentId: 'agent-approval',
          revision: 4,
          state: 'waiting',
          waitingCount: 2,
          waitingSource: 'approval',
          updatedAt: 2_500,
        })
        await flushAsync()

        assert.equal((await svc.store.listAsync()).length, 1)
        assert.equal(h.accountEvents.filter((e) => e.type === 'ui/toast').length, 1)
      }),
    )
  } finally {
    await h.close()
  }
})

test('cleans up tracked agent on session/deleted and stops notifying after dispose', async () => {
  const h = createHarness()
  h.titles.set('agent-del', '临时代理')
  try {
    const svc = await h.start()

    await runWithAccount('acct-alice', () =>
      runWithRequestWorkspace('ws-1', async () => {
        h.emitState({ agentId: 'agent-del', revision: 2, state: 'working', updatedAt: 1_000 })
        ;(h.ctx.emit as (name: string, payload: unknown) => void)('session/deleted', { agentId: 'agent-del' })
        // Next state is treated as a fresh baseline, so no notification fires.
        h.emitState({
          agentId: 'agent-del',
          revision: 3,
          state: 'error',
          errorReason: 'deleted',
          updatedAt: 2_000,
        })
        await flushAsync()
        assert.equal((await svc.store.listAsync()).length, 0)
        assert.equal(h.accountEvents.filter((e) => e.type === 'ui/toast').length, 0)

        // Disposing plugin stops listener cleanly.
        await h.disposePlugin()
        h.emitState({ agentId: 'agent-after', revision: 2, state: 'working', updatedAt: 1_000 })
        h.emitState({ agentId: 'agent-after', revision: 3, state: 'error', errorReason: 'boom', updatedAt: 2_000 })
        await flushAsync()
        assert.equal(h.accountEvents.filter((e) => e.type === 'ui/toast').length, 0)
      }),
    )
  } finally {
    await h.close()
  }
})

test('suppresses notices and toasts when a turn ends due to user cancellation or abort', async () => {
  const h = createHarness()
  h.titles.set('agent-cancel', '取消测试代理')
  try {
    const svc = await h.start()

    await runWithAccount('acct-alice', () =>
      runWithRequestWorkspace('ws-1', async () => {
        // 1. working -> idle with cancelled after >=10s must NOT emit complete notice/toast
        h.emitState({ agentId: 'agent-cancel', revision: 2, state: 'working', updatedAt: 1_000 })
        h.emitState({
          agentId: 'agent-cancel',
          revision: 3,
          state: 'idle',
          lastTurnEndedAt: 25_000,
          lastTurnEndReason: 'cancelled',
          lastCompletedRevision: 3,
          updatedAt: 25_000,
        })
        await flushAsync()

        // 2. working -> idle with aborted after >=10s must NOT emit complete notice/toast
        h.emitState({ agentId: 'agent-cancel', revision: 4, state: 'working', updatedAt: 30_000 })
        h.emitState({
          agentId: 'agent-cancel',
          revision: 5,
          state: 'idle',
          lastTurnEndedAt: 50_000,
          lastTurnEndReason: 'aborted',
          lastCompletedRevision: 5,
          updatedAt: 50_000,
        })
        await flushAsync()

        // 3. defensive: working -> error carrying cancelled errorReason must NOT emit error notice/toast
        h.emitState({ agentId: 'agent-cancel', revision: 6, state: 'working', updatedAt: 60_000 })
        h.emitState({
          agentId: 'agent-cancel',
          revision: 7,
          state: 'error',
          errorReason: 'cancelled',
          lastTurnEndReason: 'cancelled',
          lastCompletedRevision: 7,
          updatedAt: 62_000,
        })
        await flushAsync()

        assert.equal((await svc.store.listAsync()).length, 0)
        assert.equal(h.accountEvents.filter((e) => e.type === 'ui/toast').length, 0)

        // 4. Real error reasons (timeout / failed / error / rate_limit) still emit error notice + toast
        h.emitState({ agentId: 'agent-cancel', revision: 8, state: 'working', updatedAt: 70_000 })
        h.emitState({
          agentId: 'agent-cancel',
          revision: 9,
          state: 'error',
          errorReason: 'timeout',
          lastTurnEndReason: 'timeout',
          lastCompletedRevision: 9,
          updatedAt: 72_000,
        })
        await flushAsync()

        const rows = await svc.store.listAsync()
        assert.equal(rows.length, 1)
        assert.equal(rows[0]?.title, '取消测试代理 执行出错')
        assert.equal(rows[0]?.body, 'timeout')
        assert.equal(rows[0]?.level, 'error')
        const toasts = h.accountEvents.filter((e) => e.type === 'ui/toast')
        assert.equal(toasts.length, 1)
        assert.equal(toasts[0]?.payload.level, 'error')
      }),
    )
  } finally {
    await h.close()
  }
})
