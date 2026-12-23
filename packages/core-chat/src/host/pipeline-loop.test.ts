import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import * as agents from '@biu/host-sessions/agents'
import * as agentLoop from '@biu/host-sessions/loop'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import * as tools from '@biu/host-tools'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import type { HostAgentStateSnapshot, PipelineLoopIterationRecord } from '@biu/types/session'
import { registerChatHttpRoutes } from './chat-http-routes.ts'
import { ChatService } from './index.ts'
import { buildPipelineDagSummary } from './pipeline-handoff.ts'
import {
  LOOP_CUMULATIVE_LEDGER_MAX_CHARS,
  attachPipelineLoopWatcher,
  buildCumulativeLedger,
  continuePipelineLoop,
  enablePipelineLoop,
  reconcileRunningLoopsAsync,
  stopPipelineLoop,
} from './pipeline-loop.ts'
import { PipelineLoopStore, pipelineLoopStorageKey } from './pipeline-loop-store.ts'

function makeStateSnap(
  agentId: string,
  revision: number,
  state: HostAgentStateSnapshot['state'],
  extra: Partial<HostAgentStateSnapshot> = {},
): HostAgentStateSnapshot {
  return {
    agentId,
    revision,
    state,
    engine: { kind: 'native' },
    updatedAt: Date.now(),
    ...extra,
  }
}

/** Minimal SQLite-compatible in-memory SqlDriverPort backing `collab_state` for restart persistence tests. */
function createMockCollabSqlDriver() {
  const table = new Map<string, string>()
  const driver = {
    dialect: 'sqlite',
    async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      if (sql.includes('WHERE key LIKE')) {
        const pattern = String(params[0] ?? '')
        const prefix = pattern.replace(/%$/, '').replace(/\\([%_\\])/g, '$1')
        const rows: Array<{ key: string; value: string }> = []
        for (const [key, value] of table.entries()) {
          if (key.startsWith(prefix)) rows.push({ key, value })
        }
        return rows as unknown as T[]
      }
      if (sql.includes('WHERE key =')) {
        const key = String(params[0] ?? '')
        const val = table.get(key)
        return (val !== undefined ? [{ key, value: val }] : []) as unknown as T[]
      }
      return []
    },
    async queryOne<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T | null> {
      const rows = await driver.query<T>(sql, params)
      return rows[0] ?? null
    },
    async execute(sql: string, params: readonly unknown[] = []) {
      if (sql.startsWith('INSERT INTO collab_state')) {
        table.set(String(params[0] ?? ''), String(params[1] ?? ''))
        return { changes: 1 }
      }
      if (sql.startsWith('DELETE FROM collab_state WHERE key =')) {
        const deleted = table.delete(String(params[0] ?? '')) ? 1 : 0
        return { changes: deleted }
      }
      if (sql.startsWith('DELETE FROM collab_state WHERE key LIKE')) {
        const pattern = String(params[0] ?? '')
        const prefix = pattern.replace(/%$/, '').replace(/\\([%_\\])/g, '$1')
        let changes = 0
        for (const key of [...table.keys()]) {
          if (key.startsWith(prefix)) {
            table.delete(key)
            changes += 1
          }
        }
        return { changes }
      }
      return { changes: 0 }
    },
    async transaction<T>(fn: (tx: SqlDriverPort) => Promise<T>) {
      return fn(driver)
    },
    async close() {},
  } as unknown as SqlDriverPort
  return { driver, table }
}

async function createLoopHarness(sqlDriver?: SqlDriverPort) {
  const dir = await mkdtemp(join(tmpdir(), 'biu-loop-test-'))
  const wtPipe = join(dir, 'pipeline-dag-loop')
  await mkdir(wtPipe, { recursive: true })

  const ctx = new Context()
  const routes = new Map<string, (route: any) => Promise<void> | void>()
  ctx.provide('http' as never, {
    route(method: string, path: string, handler: (route: any) => Promise<void> | void) {
      routes.set(`${method.toUpperCase()} ${path}`, handler)
    },
  } as never)
  ctx.provide('hub' as never, { emit() {} } as never)
  ctx.provide('llm' as never, { async stream() { throw new Error('no llm') } } as never)
  if (sqlDriver) {
    ctx.provide('sqlDriver' as never, sqlDriver as never)
  }

  await ctx.plugin(sessionStore, { driver: 'memory' } as never)
  await ctx.plugin(sessions)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(tools)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)

  const chat = new ChatService(ctx)
  registerChatHttpRoutes(ctx, chat)

  const callRoute = async (
    method: string,
    path: string,
    opts?: { params?: Record<string, string>; body?: unknown; query?: Record<string, string> },
  ) => {
    const handler = routes.get(`${method.toUpperCase()} ${path}`)
    assert.ok(handler, `missing route ${method} ${path}`)
    let status = 200
    let body: unknown
    await handler({
      params: opts?.params ?? {},
      query: new URLSearchParams(opts?.query ?? {}),
      req: { headers: {} },
      async json() {
        return opts?.body ?? {}
      },
      send(s: number, b: unknown) {
        status = s
        body = b
      },
    })
    return { status, body: body as Record<string, any> }
  }

  return {
    ctx,
    chat,
    dir,
    wtPipe,
    callRoute,
    async dispose() {
      await (ctx as { fiber?: { dispose?: () => Promise<void> | void } }).fiber?.dispose?.()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

async function seedTwoNodePipeline(
  ctx: Context,
  wtPath: string,
  opts?: { branch?: string; acpRemote?: boolean },
) {
  await ctx.sessions.create('n1', {
    title: '架构规划',
    config: {
      title: '架构规划',
      ...(opts?.acpRemote
        ? {
            runtime: 'acp',
            acp: {
              preset: 'agy',
              command: 'agy',
              args: ['acp'],
              model: 'gemini-pro',
              remoteSessionId: 'remote-old-1',
              syncedEventSeq: 42,
            },
            acpRemoteSessions: { 'agy acp': { sessionId: 'remote-old-1', syncedEventSeq: 42 } },
          }
        : {}),
    },
  })
  await ctx.sessions.setProject('n1', { path: wtPath, create: false })
  await ctx.sessions.append('n1', { type: 'user/message', text: '持续优化性能并补齐测试', kind: 'wake' })

  await ctx.sessions.create('n2', {
    title: '编码验证',
    config: {
      title: '编码验证',
      dependsOn: ['n1'],
      pipelinePrompt: '按架构方案落地编码并跑测试',
      handoffMode: 'auto',
    },
  })
  await ctx.sessions.setProject('n2', { path: wtPath, create: false })

  if (opts?.branch) {
    // Attach branch onto the in-memory session records for branch-prefix checks
    for (const id of ['n1', 'n2']) {
      const rec = await ctx.sessions.get(id)
      if (rec?.project) {
        rec.project.branch = opts.branch
        rec.project.isWorktree = true
        rec.project.repoRoot = join(wtPath, '..')
      }
      const sum = ctx.sessions.peekSummary?.(id)
      if (sum?.project) {
        sum.project.branch = opts.branch
        sum.project.isWorktree = true
        sum.project.repoRoot = join(wtPath, '..')
      }
    }
  }
}

test('pipeline loop allows any branch (pipeline/, feat/*, race/*), keeps DAG acyclic across clones, resets context, and stores authoritative state by worktreeKey', async () => {
  const { driver, table } = createMockCollabSqlDriver()
  const h = await createLoopHarness(driver)
  try {
    // 1. Ordinary feat/* and race/* branches with same-worktree dependsOn are allowed to enable Loop
    await seedTwoNodePipeline(h.ctx, h.wtPipe, { branch: 'race/ui/neon', acpRemote: true })
    const raceRun = await enablePipelineLoop(
      h.ctx,
      h.chat.pipelineLoopStore,
      'n1',
      { maxIterations: 2, loopMode: 'manual' },
      { gitFingerprintLoader: async () => 'fp-race', gitSummaryLoader: async () => '' },
    )
    assert.equal(raceRun.status, 'running')
    assert.equal(raceRun.title, 'race/ui/neon')

    // Stop the race loop and clear round-1 pointers before verifying auto multi-round lifecycle on pipeline/dag-loop
    await stopPipelineLoop(h.ctx, h.chat.pipelineLoopStore, raceRun.loopRunId)
    for (const id of ['n1', 'n2']) {
      await h.ctx.sessions.patchConfig(id, { loopRunId: undefined, loopIteration: undefined })
      const rec = await h.ctx.sessions.get(id)
      if (rec?.project) rec.project.branch = 'pipeline/dag-loop'
      const sum = h.ctx.sessions.peekSummary?.(id)
      if (sum?.project) sum.project.branch = 'pipeline/dag-loop'
    }

    // Existing cycle validation remains strictly enforced
    const cycleRes = await h.callRoute('PATCH', '/api/agents/:id/config', {
      params: { id: 'n1' },
      body: { dependsOn: ['n2'] },
    })
    assert.equal(cycleRes.status, 400)
    assert.equal(cycleRes.body.code, 'PIPELINE_CYCLE')

    // Enable loop in auto mode (max 2 iterations)
    let fpSeq = 0
    const sentPackets: Array<{ agentId: string; text: string }> = []
    const runtimeOpts = {
      gitFingerprintLoader: async () => `fp-${++fpSeq}`,
      gitSummaryLoader: async () => 'git status --short:\nM src/app.ts',
      sendToAgent: async (agentId: string, text: string) => {
        sentPackets.push({ agentId, text })
      },
    }

    const run = await enablePipelineLoop(
      h.ctx,
      h.chat.pipelineLoopStore,
      'n1',
      { maxIterations: 2, loopMode: 'auto' },
      runtimeOpts,
    )
    assert.equal(run.status, 'running')
    assert.equal(run.currentIteration, 1)
    assert.equal(run.title, 'pipeline/dag-loop')
    assert.equal(run.seedPrompt, '持续优化性能并补齐测试')

    // Verify authoritative collab_state key is keyed strictly by (workspaceId, worktreeKey)
    const expectedKey = pipelineLoopStorageKey(run.workspaceId, run.worktreeKey)
    assert.ok(table.has(expectedKey), `collab_state must contain key ${expectedKey}`)
    assert.equal(table.size, 1)

    // Round 1 sessions carry only lightweight trace pointers
    const n1After = await h.ctx.sessions.get('n1')
    assert.equal(n1After?.config?.loopRunId, run.loopRunId)
    assert.equal(n1After?.config?.loopIteration, 1)

    const emitState = (snap: HostAgentStateSnapshot) => {
      ;(h.ctx.emit as (ev: string, payload: unknown) => void)('agent/state', snap)
    }
    const watcher = attachPipelineLoopWatcher(h.ctx, h.chat.pipelineLoopStore, runtimeOpts)
    try {
      // Complete round 1 nodes n1 and n2
      await h.ctx.sessions.append('n1', { type: 'assistant/message', text: '规划完毕' })
      await h.ctx.sessions.append('n1', { type: 'turn/end', turn: 1, reason: 'complete' })
      await h.ctx.sessions.append('n2', {
        type: 'assistant/message',
        text: '编码并跑通单测\n[LOOP_LEDGER]\n- 完成了核心重构\n- 下轮继续补边界测试\n[/LOOP_LEDGER]',
      })
      await h.ctx.sessions.append('n2', { type: 'turn/end', turn: 1, reason: 'complete' })

      // Baseline + transition for n2
      emitState(makeStateSnap('n2', 10, 'working'))
      emitState(makeStateSnap('n2', 11, 'idle', { lastTurnEndReason: 'complete' }))
      await watcher.whenIdle()

      // Auto mode cloned round 2 and dispatched seed prompt + round 1 ledger to entry node
      const afterR2 = await h.chat.pipelineLoopStore.getAsync(run.loopRunId)
      assert.ok(afterR2)
      assert.equal(afterR2.currentIteration, 2)
      assert.equal(afterR2.status, 'running')
      assert.equal(afterR2.iterations.length, 2)
      const iter2 = afterR2.iterations[1]!
      assert.equal(iter2.nodeIds.length, 2)
      const [r2n1, r2n2] = iter2.nodeIds
      assert.notEqual(r2n1, 'n1')
      assert.notEqual(r2n2, 'n2')

      // Cloned nodes reset conversation context & strip ACP remoteSessionId, while keeping worktree & acyclic intra-round deps
      const recR2N1 = await h.ctx.sessions.get(r2n1!)
      const recR2N2 = await h.ctx.sessions.get(r2n2!)
      assert.equal(
        recR2N1?.events.filter((e) => e.type !== 'session/open').length,
        0,
        'cloned round 2 node must reset conversation history (only session/open)',
      )
      assert.equal(
        recR2N1?.project?.path,
        n1After?.project?.path,
        'cloned node preserves same worktree path',
      )
      assert.equal(recR2N1?.config?.acp?.remoteSessionId, undefined, 'ACP remoteSessionId must be stripped')
      assert.equal(recR2N1?.config?.acp?.syncedEventSeq, undefined, 'ACP syncedEventSeq must be stripped')
      assert.equal(recR2N1?.config?.acpRemoteSessions, undefined, 'acpRemoteSessions must be stripped')
      assert.equal(recR2N1?.config?.acp?.model, 'gemini-pro', 'ACP model config preserved')
      assert.equal(recR2N1?.config?.dependsOn, undefined, 'round 2 entry must NOT depend on round 1')
      assert.deepEqual(recR2N2?.config?.dependsOn, [r2n1], 'round 2 downstream depends strictly on round 2 entry')
      assert.equal(recR2N2?.config?.loopRunId, run.loopRunId)
      assert.equal(recR2N2?.config?.loopIteration, 2)

      // Old round 1 sessions remain untouched
      const oldN1 = await h.ctx.sessions.get('n1')
      assert.ok((oldN1?.events.length ?? 0) >= 2)

      // Entry dispatch packet contains seedPrompt + round 1 ledger
      assert.equal(sentPackets.length, 1)
      assert.equal(sentPackets[0]!.agentId, r2n1)
      assert.ok(sentPackets[0]!.text.includes('[Pipeline Loop · 第 2/2 轮]'))
      assert.ok(sentPackets[0]!.text.includes('持续优化性能并补齐测试'))
      assert.ok(sentPackets[0]!.text.includes('完成了核心重构'))

      // Complete round 2 -> hits maxIterations (2) -> completed(max_iterations)
      await h.ctx.sessions.append(r2n1!, { type: 'assistant/message', text: '第2轮规划' })
      await h.ctx.sessions.append(r2n1!, { type: 'turn/end', turn: 1, reason: 'complete' })
      await h.ctx.sessions.append(r2n2!, { type: 'assistant/message', text: '第2轮完成' })
      await h.ctx.sessions.append(r2n2!, { type: 'turn/end', turn: 1, reason: 'complete' })

      emitState(makeStateSnap(r2n2!, 10, 'working'))
      emitState(makeStateSnap(r2n2!, 11, 'idle', { lastTurnEndReason: 'complete' }))
      await watcher.whenIdle()

      const finished = await h.chat.pipelineLoopStore.getAsync(run.loopRunId)
      assert.equal(finished?.status, 'completed')
      assert.equal(finished?.stopReason, 'max_iterations')
      assert.equal(finished?.iterations.length, 2)

      // buildPipelineDagSummary supports switching between iteration 1 and 2
      const dag1 = await buildPipelineDagSummary(h.ctx, r2n1!, {
        loopStore: h.chat.pipelineLoopStore,
        iteration: 1,
      })
      assert.equal(dag1?.loop?.viewedIteration, 1)
      assert.deepEqual(dag1?.nodes.map((n) => n.id), ['n1', 'n2'])
    } finally {
      watcher.dispose()
    }
  } finally {
    await h.dispose()
  }
})

test('pipeline loop supports manual pause/continue, converged signal, no_changes early stop, circuit breakers, user_stopped priority, and concurrent fan-out idempotency', async () => {
  const h = await createLoopHarness()
  try {
    await seedTwoNodePipeline(h.ctx, h.wtPipe, { branch: 'pipeline/manual-check' })
    let fp = 'fp-a'
    const notices: Array<{ status: string; stopReason?: string }> = []
    const cancelledIds: string[] = []
    const sent: string[] = []
    const opts = {
      gitFingerprintLoader: async () => fp,
      gitSummaryLoader: async () => '',
      sendToAgent: async (id: string) => {
        sent.push(id)
      },
      cancelAgent: (id: string) => {
        cancelledIds.push(id)
      },
      notifyLoopEvent: (p: { status: string; stopReason?: string }) => {
        notices.push({ status: p.status, stopReason: p.stopReason })
      },
    }

    // 1. Manual mode pauses after round 1 and resumes on continuePipelineLoop
    const run = await enablePipelineLoop(
      h.ctx,
      h.chat.pipelineLoopStore,
      'n1',
      { maxIterations: 5, loopMode: 'manual' },
      opts,
    )
    const emitState = (snap: HostAgentStateSnapshot) => {
      ;(h.ctx.emit as (ev: string, payload: unknown) => void)('agent/state', snap)
    }
    const watcher = attachPipelineLoopWatcher(h.ctx, h.chat.pipelineLoopStore, opts)
    try {
      fp = 'fp-b' // simulate code changed during round 1
      await h.ctx.sessions.append('n1', { type: 'assistant/message', text: 'done 1' })
      await h.ctx.sessions.append('n1', { type: 'turn/end', turn: 1, reason: 'complete' })
      await h.ctx.sessions.append('n2', { type: 'assistant/message', text: 'done 2' })
      await h.ctx.sessions.append('n2', { type: 'turn/end', turn: 1, reason: 'complete' })

      emitState(makeStateSnap('n2', 10, 'working'))
      emitState(makeStateSnap('n2', 11, 'idle', { lastTurnEndReason: 'complete' }))
      await watcher.whenIdle()

      const paused = await h.chat.pipelineLoopStore.getAsync(run.loopRunId)
      assert.equal(paused?.status, 'paused_manual')
      assert.equal(notices.at(-1)?.status, 'paused_manual')

      // Manual continue launches round 2
      const resumed = await continuePipelineLoop(h.ctx, h.chat.pipelineLoopStore, run.loopRunId, {}, opts)
      assert.equal(resumed.status, 'running')
      assert.equal(resumed.currentIteration, 2)
      assert.equal(sent.length, 1)

      // 2. User stop sets user_stopped BEFORE cancelling active agents
      const stopped = await stopPipelineLoop(h.ctx, h.chat.pipelineLoopStore, run.loopRunId, opts)
      assert.equal(stopped.status, 'stopped')
      assert.equal(stopped.stopReason, 'user_stopped')
      assert.equal(cancelledIds.length, 2)

      // Subsequent cancelled event from cancelled agent must NOT overwrite user_stopped
      const r2n1 = resumed.iterations[1]!.nodeIds[0]!
      emitState(makeStateSnap(r2n1, 10, 'working'))
      emitState(makeStateSnap(r2n1, 11, 'idle', { lastTurnEndReason: 'cancelled' }))
      await watcher.whenIdle()
      const stillUserStopped = await h.chat.pipelineLoopStore.getAsync(run.loopRunId)
      assert.equal(stillUserStopped?.stopReason, 'user_stopped')

      // 3. Continue from stopped -> round 3 emits [LOOP_CONVERGED] -> early stops with converged
      const r3 = await continuePipelineLoop(h.ctx, h.chat.pipelineLoopStore, run.loopRunId, {}, opts)
      const [r3n1, r3n2] = r3.iterations[2]!.nodeIds
      fp = 'fp-c'
      await h.ctx.sessions.append(r3n1!, { type: 'assistant/message', text: 'ok' })
      await h.ctx.sessions.append(r3n1!, { type: 'turn/end', turn: 1, reason: 'complete' })
      await h.ctx.sessions.append(r3n2!, { type: 'assistant/message', text: '全部验收通过 [LOOP_CONVERGED]' })
      await h.ctx.sessions.append(r3n2!, { type: 'turn/end', turn: 1, reason: 'complete' })

      emitState(makeStateSnap(r3n2!, 10, 'working'))
      emitState(makeStateSnap(r3n2!, 11, 'idle', { lastTurnEndReason: 'complete' }))
      await watcher.whenIdle()

      const converged = await h.chat.pipelineLoopStore.getAsync(run.loopRunId)
      assert.equal(converged?.status, 'completed')
      assert.equal(converged?.stopReason, 'converged')
    } finally {
      watcher.dispose()
    }
  } finally {
    await h.dispose()
  }
})

test('pipeline loop circuit-breaks on node error, stops on no_changes, deduplicates concurrent multi-leaf completions, and bounds cumulative ledger', async () => {
  // Cumulative ledger cap test across 8 verbose iterations
  const manyIters: PipelineLoopIterationRecord[] = Array.from({ length: 8 }, (_, idx) => ({
    iteration: idx + 1,
    status: 'completed',
    rootAgentId: `r${idx + 1}`,
    nodeIds: [`r${idx + 1}`],
    slotToAgentId: { s1: `r${idx + 1}` },
    startedAt: idx + 1,
    endedAt: idx + 2,
    ledgerSummary: `轮次 ${idx + 1} 改动详情：${'A'.repeat(1150)}`,
  }))
  const ledger = buildCumulativeLedger(manyIters)
  assert.ok(ledger.length <= LOOP_CUMULATIVE_LEDGER_MAX_CHARS, `ledger len ${ledger.length} must be <= ${LOOP_CUMULATIVE_LEDGER_MAX_CHARS}`)
  assert.ok(ledger.includes('第 8 轮'))
  assert.ok(ledger.includes('第 7 轮'))

  // Concurrent fan-out leaves + no_changes + node error
  const h = await createLoopHarness()
  try {
    await h.ctx.sessions.create('root', { title: '入口' })
    await h.ctx.sessions.setProject('root', { path: h.wtPipe, create: false })
    await h.ctx.sessions.append('root', { type: 'user/message', text: '并行迭代', kind: 'wake' })
    await h.ctx.sessions.create('leaf1', { title: '分支1', config: { dependsOn: ['root'] } })
    await h.ctx.sessions.setProject('leaf1', { path: h.wtPipe, create: false })
    await h.ctx.sessions.create('leaf2', { title: '分支2', config: { dependsOn: ['root'] } })
    await h.ctx.sessions.setProject('leaf2', { path: h.wtPipe, create: false })

    let fpCount = 0
    const sent: string[] = []
    const opts = {
      gitFingerprintLoader: async () => `fp-${++fpCount}`,
      gitSummaryLoader: async () => '',
      sendToAgent: async (id: string) => {
        sent.push(id)
      },
    }

    const run = await enablePipelineLoop(
      h.ctx,
      h.chat.pipelineLoopStore,
      'root',
      { maxIterations: 4, loopMode: 'auto' },
      opts,
    )
    const emitState = (snap: HostAgentStateSnapshot) => {
      ;(h.ctx.emit as (ev: string, payload: unknown) => void)('agent/state', snap)
    }
    const watcher = attachPipelineLoopWatcher(h.ctx, h.chat.pipelineLoopStore, opts)
    try {
      for (const id of ['root', 'leaf1', 'leaf2']) {
        await h.ctx.sessions.append(id, { type: 'assistant/message', text: `${id} done` })
        await h.ctx.sessions.append(id, { type: 'turn/end', turn: 1, reason: 'complete' })
      }
      // Baseline both leaves, then fire completion concurrently
      emitState(makeStateSnap('leaf1', 10, 'working'))
      emitState(makeStateSnap('leaf2', 10, 'working'))
      emitState(makeStateSnap('leaf1', 11, 'idle', { lastTurnEndReason: 'complete' }))
      emitState(makeStateSnap('leaf2', 11, 'idle', { lastTurnEndReason: 'complete' }))
      await watcher.whenIdle()

      const afterConcurrent = await h.chat.pipelineLoopStore.getAsync(run.loopRunId)
      assert.equal(afterConcurrent?.currentIteration, 2, 'concurrent multi-leaf completion must clone round 2 exactly once')
      assert.equal(sent.length, 1)

      // Trigger error on round 2 -> immediate node_error circuit breaker
      const r2Leaf = afterConcurrent!.iterations[1]!.nodeIds[1]!
      emitState(makeStateSnap(r2Leaf, 10, 'working'))
      emitState(makeStateSnap(r2Leaf, 11, 'error', { errorReason: 'llm-error' }))
      await watcher.whenIdle()

      const errored = await h.chat.pipelineLoopStore.getAsync(run.loopRunId)
      assert.equal(errored?.status, 'stopped')
      assert.equal(errored?.stopReason, 'node_error')
    } finally {
      watcher.dispose()
    }
  } finally {
    await h.dispose()
  }
})

test('pipeline loop persists across Host restart and fail-closed stops abandoned host-restart nodes on reconcile', async () => {
  const { driver } = createMockCollabSqlDriver()
  const h = await createLoopHarness(driver)
  try {
    await seedTwoNodePipeline(h.ctx, h.wtPipe, { branch: 'pipeline/restart-check' })
    const run = await enablePipelineLoop(
      h.ctx,
      h.chat.pipelineLoopStore,
      'n1',
      { maxIterations: 3, loopMode: 'manual' },
      { gitFingerprintLoader: async () => 'same-fp', gitSummaryLoader: async () => '' },
    )

    // Simulate Host crash mid-turn leaving n2 with host-restart reason
    await h.ctx.sessions.append('n2', { type: 'turn/end', turn: 1, reason: 'host-restart' })

    // Recreate a brand-new PipelineLoopStore attached to the SAME SQL driver (simulating Host restart)
    const freshStore = new PipelineLoopStore(driver)
    const hydrated = await freshStore.hydrateAsync()
    assert.equal(hydrated.length, 1)
    assert.equal(hydrated[0]!.loopRunId, run.loopRunId)

    const reconciled = await reconcileRunningLoopsAsync(h.ctx, freshStore, {
      gitFingerprintLoader: async () => 'same-fp',
      gitSummaryLoader: async () => '',
    })
    assert.equal(reconciled.length, 1)
    assert.equal(reconciled[0]!.status, 'stopped')
    assert.equal(reconciled[0]!.stopReason, 'node_error')
    freshStore.dispose()
  } finally {
    await h.dispose()
  }
})

test('pipeline loop stops early on no_changes when git fingerprint is unchanged, skips no_changes for non-git dir, and stops on soft engine error reply', async () => {
  // 1. Unchanged git fingerprint -> completed(no_changes)
  const h1 = await createLoopHarness()
  try {
    await seedTwoNodePipeline(h1.ctx, h1.wtPipe, { branch: 'pipeline/no-change' })
    const emitState = (snap: HostAgentStateSnapshot) => {
      ;(h1.ctx.emit as (ev: string, payload: unknown) => void)('agent/state', snap)
    }
    const opts = {
      gitFingerprintLoader: async () => 'identical-sha256',
      gitSummaryLoader: async () => '',
      sendToAgent: async () => undefined,
    }
    const run = await enablePipelineLoop(
      h1.ctx,
      h1.chat.pipelineLoopStore,
      'n1',
      { maxIterations: 4, loopMode: 'auto', stopOnNoChange: true },
      opts,
    )
    const watcher = attachPipelineLoopWatcher(h1.ctx, h1.chat.pipelineLoopStore, opts)
    try {
      await h1.ctx.sessions.append('n1', { type: 'assistant/message', text: 'checked' })
      await h1.ctx.sessions.append('n1', { type: 'turn/end', turn: 1, reason: 'complete' })
      await h1.ctx.sessions.append('n2', { type: 'assistant/message', text: 'no changes needed' })
      await h1.ctx.sessions.append('n2', { type: 'turn/end', turn: 1, reason: 'complete' })
      emitState(makeStateSnap('n2', 10, 'working'))
      emitState(makeStateSnap('n2', 11, 'idle', { lastTurnEndReason: 'complete' }))
      await watcher.whenIdle()

      const done = await h1.chat.pipelineLoopStore.getAsync(run.loopRunId)
      assert.equal(done?.status, 'completed')
      assert.equal(done?.stopReason, 'no_changes')
      assert.equal(done?.iterations[0]?.noCodeChange, true)
    } finally {
      watcher.dispose()
    }
  } finally {
    await h1.dispose()
  }

  // 2. Non-git directory (fingerprint === undefined) does NOT falsely trigger no_changes, and soft error reply triggers node_error
  const h2 = await createLoopHarness()
  try {
    await seedTwoNodePipeline(h2.ctx, h2.wtPipe, { branch: 'pipeline/soft-err' })
    const emitState = (snap: HostAgentStateSnapshot) => {
      ;(h2.ctx.emit as (ev: string, payload: unknown) => void)('agent/state', snap)
    }
    const opts = {
      gitFingerprintLoader: async () => undefined,
      gitSummaryLoader: async () => '',
      sendToAgent: async () => undefined,
    }
    const run = await enablePipelineLoop(
      h2.ctx,
      h2.chat.pipelineLoopStore,
      'n1',
      { maxIterations: 3, loopMode: 'auto', stopOnNoChange: true },
      opts,
    )
    const watcher = attachPipelineLoopWatcher(h2.ctx, h2.chat.pipelineLoopStore, opts)
    try {
      await h2.ctx.sessions.append('n1', { type: 'assistant/message', text: 'ok' })
      await h2.ctx.sessions.append('n1', { type: 'turn/end', turn: 1, reason: 'complete' })
      await h2.ctx.sessions.append('n2', { type: 'assistant/message', text: 'round 1 ok' })
      await h2.ctx.sessions.append('n2', { type: 'turn/end', turn: 1, reason: 'complete' })
      emitState(makeStateSnap('n2', 10, 'working'))
      emitState(makeStateSnap('n2', 11, 'idle', { lastTurnEndReason: 'complete' }))
      await watcher.whenIdle()

      const r2 = await h2.chat.pipelineLoopStore.getAsync(run.loopRunId)
      assert.equal(r2?.currentIteration, 2, 'undefined git fingerprint must not falsely stop loop')

      // Round 2 emits ACP soft error banner alongside turn/end complete -> circuit-breaks as node_error
      const [r2n1, r2n2] = r2!.iterations[1]!.nodeIds
      await h2.ctx.sessions.append(r2n1!, { type: 'assistant/message', text: 'ok' })
      await h2.ctx.sessions.append(r2n1!, { type: 'turn/end', turn: 1, reason: 'complete' })
      await h2.ctx.sessions.append(r2n2!, { type: 'assistant/message', text: '⚠ failed to construct executor: broken' })
      await h2.ctx.sessions.append(r2n2!, { type: 'turn/end', turn: 1, reason: 'complete' })
      emitState(makeStateSnap(r2n2!, 10, 'working'))
      emitState(makeStateSnap(r2n2!, 11, 'idle', { lastTurnEndReason: 'complete' }))
      await watcher.whenIdle()

      const stopped = await h2.chat.pipelineLoopStore.getAsync(run.loopRunId)
      assert.equal(stopped?.status, 'stopped')
      assert.equal(stopped?.stopReason, 'node_error')
    } finally {
      watcher.dispose()
    }
  } finally {
    await h2.dispose()
  }
})
