import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import * as agents from '@biu/host-sessions/agents'
import * as agentLoop from '@biu/host-sessions/loop'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import { sessionsCollection } from '@biu/host-sessions'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import * as tools from '@biu/host-tools'
import type { HostAgentStateSnapshot, SessionEvent } from '@biu/types/session'
import { registerChatHttpRoutes } from './chat-http-routes.ts'
import { ChatService } from './index.ts'
import {
  attachPipelineHandoffWatcher,
  buildHandoffPacket,
  extractLastAssistantReply,
  isHandoffUpstreamErrorReply,
  triggerAgentHandoff,
} from './pipeline-handoff.ts'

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

async function createPipelineHarness() {
  const dir = await mkdtemp(join(tmpdir(), 'biu-pipeline-test-'))
  const wtA = join(dir, 'wt-a')
  const wtB = join(dir, 'wt-b')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(wtA, { recursive: true })
  await mkdir(wtB, { recursive: true })

  const ctx = new Context()
  const routes = new Map<string, (route: any) => Promise<void> | void>()
  ctx.provide('http' as never, {
    route(method: string, path: string, handler: (route: any) => Promise<void> | void) {
      routes.set(`${method.toUpperCase()} ${path}`, handler)
    },
  } as never)
  ctx.provide('hub' as never, { emit() {} } as never)
  ctx.provide('llm' as never, { async stream() { throw new Error('no llm') } } as never)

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
    dir,
    wtA,
    wtB,
    callRoute,
    async dispose() {
      await (ctx as { fiber?: { dispose?: () => Promise<void> | void } }).fiber?.dispose?.()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

test('extractLastAssistantReply returns only the last formal assistant reply with truncation protection', () => {
  const events: SessionEvent[] = [
    { seq: 0, ts: 1, type: 'user/message', text: 'old user message that must not leak', kind: 'wake' },
    { seq: 1, ts: 2, type: 'assistant/message', text: 'first reply' },
    { seq: 2, ts: 3, type: 'tool/call', id: 't1', name: 'bash', arguments: '{"cmd":"ls"}' },
    { seq: 3, ts: 4, type: 'tool/result', id: 't1', name: 'bash', ok: true, detail: 'huge tool output' },
    { seq: 4, ts: 5, type: 'assistant/message', text: 'final formal answer' },
    { seq: 5, ts: 6, type: 'turn/end', turn: 1, reason: 'complete' },
  ]
  assert.equal(extractLastAssistantReply(events), 'final formal answer')

  const longEvents: SessionEvent[] = [
    { seq: 0, ts: 1, type: 'assistant/message', text: 'x'.repeat(200) },
  ]
  const truncated = extractLastAssistantReply(longEvents, 50)
  assert.ok(truncated.startsWith('x'.repeat(50)))
  assert.ok(truncated.includes('truncated from 200 chars'))

  const packet = buildHandoffPacket({
    upstreams: [{ agentId: 'a1', title: '编码棒', reply: '实现了接口' }],
    gitSummary: 'git status --short:\nM src/app.ts',
    taskPrompt: '请补充单元测试',
  })
  assert.ok(packet.includes('[Pipeline Handoff]'))
  assert.ok(packet.includes('编码棒 (a1)'))
  assert.ok(packet.includes('实现了接口'))
  assert.ok(packet.includes('M src/app.ts'))
  assert.ok(packet.includes('请补充单元测试'))
  assert.equal(packet.includes('old user message'), false)
})

test('attachPipelineHandoffWatcher triggers ONLY on working->idle complete, respects manual vs auto, ignores cross-worktree, handles fan-in, and is idempotent', async () => {
  const h = await createPipelineHarness()
  try {
    // Create agents in wtA: a1 -> bAuto (auto), a1 -> bManual (manual default), (a1, a2) -> cFanIn (auto)
    const a1 = await h.ctx.sessions.create('a1', { title: '编码 A1' })
    await h.ctx.sessions.setProject('a1', { path: h.wtA })
    await h.ctx.sessions.append('a1', { type: 'user/message', text: 'secret full chat history', kind: 'wake' })
    await h.ctx.sessions.append('a1', { type: 'assistant/message', text: 'A1 最终交付摘要' })
    await h.ctx.sessions.append('a1', { type: 'turn/end', turn: 1, reason: 'complete' })

    const a2 = await h.ctx.sessions.create('a2', { title: '编码 A2' })
    await h.ctx.sessions.setProject('a2', { path: h.wtA })
    await h.ctx.sessions.append('a2', { type: 'assistant/message', text: 'A2 最终交付摘要' })

    const bAuto = await h.ctx.sessions.create('b-auto', {
      title: '自动评审',
      config: { dependsOn: ['a1'], handoffMode: 'auto', pipelinePrompt: '自动做 Code Review' },
    })
    await h.ctx.sessions.setProject(bAuto.id, { path: h.wtA })

    const bManual = await h.ctx.sessions.create('b-manual', {
      title: '手动发布',
      config: { dependsOn: ['a1'], pipelinePrompt: '确认后发布' },
    })
    await h.ctx.sessions.setProject(bManual.id, { path: h.wtA })

    const cFanIn = await h.ctx.sessions.create('c-fanin', {
      title: '汇合验收',
      config: { dependsOn: ['a1', 'a2'], handoffMode: 'auto', pipelinePrompt: '合并验收 A1+A2' },
    })
    await h.ctx.sessions.setProject(cFanIn.id, { path: h.wtA })

    // Cross-worktree agent in wtB depending on a1 -> MUST be ignored!
    const crossWt = await h.ctx.sessions.create('cross-wt', {
      title: '跨目录代理',
      config: { dependsOn: ['a1'], handoffMode: 'auto', pipelinePrompt: '不应被触发' },
    })
    await h.ctx.sessions.setProject(crossWt.id, { path: h.wtB })

    const sentCalls: Array<{ agentId: string; text: string; sender?: unknown }> = []
    const manualNotices: Array<{ upstreamId: string; downstreamId: string }> = []

    const watcher = attachPipelineHandoffWatcher(h.ctx, {
      gitSummaryLoader: async () => 'git status --short:\nM foo.ts',
      sendToAgent: async (agentId, text, opts) => {
        sentCalls.push({ agentId, text, sender: opts.sender })
      },
      notifyManualReady: async (payload) => {
        manualNotices.push({ upstreamId: payload.upstreamId, downstreamId: payload.downstreamId })
      },
      now: () => 1_700_000_000_000,
    })

    const emitState = (snap: HostAgentStateSnapshot) => {
      ;(h.ctx.emit as (ev: string, payload: unknown) => void)('agent/state', snap)
    }

    // 1. Startup baseline hydration snapshot (even if idle+complete) must NOT trigger
    emitState(makeStateSnap('a1', 1, 'idle', { lastTurnEndReason: 'complete' }))
    await watcher.whenIdle()
    assert.equal(sentCalls.length, 0)
    assert.equal(manualNotices.length, 0)

    // 2. working -> error / cancelled / waiting must NOT trigger
    emitState(makeStateSnap('a1', 2, 'working'))
    emitState(makeStateSnap('a1', 3, 'waiting', { waitingCount: 1 }))
    emitState(makeStateSnap('a1', 4, 'working'))
    emitState(makeStateSnap('a1', 5, 'error', { lastTurnEndReason: 'error' }))
    emitState(makeStateSnap('a1', 6, 'working'))
    emitState(makeStateSnap('a1', 7, 'idle', { lastTurnEndReason: 'cancelled' }))
    await watcher.whenIdle()
    assert.equal(sentCalls.length, 0)
    assert.equal(manualNotices.length, 0)

    // 3. working -> idle with lastTurnEndReason === 'complete'
    emitState(makeStateSnap('a1', 8, 'working'))
    emitState(makeStateSnap('a1', 9, 'idle', { lastTurnEndReason: 'complete', lastTurnEndedAt: 100 }))
    await watcher.whenIdle()

    // b-auto triggered with compact packet (NO full chat history leak!)
    assert.equal(sentCalls.length, 1)
    assert.equal(sentCalls[0]!.agentId, 'b-auto')
    assert.ok(sentCalls[0]!.text.includes('A1 最终交付摘要'))
    assert.ok(sentCalls[0]!.text.includes('M foo.ts'))
    assert.ok(sentCalls[0]!.text.includes('自动做 Code Review'))
    assert.equal(sentCalls[0]!.text.includes('secret full chat history'), false)

    // b-manual got notification instead of auto-sending tokens
    assert.deepEqual(manualNotices, [{ upstreamId: 'a1', downstreamId: 'b-manual' }])

    // cross-wt was NOT triggered; c-fanin waiting for a2 was NOT triggered yet
    assert.equal(sentCalls.some((c) => c.agentId === 'cross-wt'), false)
    assert.equal(sentCalls.some((c) => c.agentId === 'c-fanin'), false)

    // 4. Idempotency: a1 finishes a second turn -> neither b-auto nor b-manual triggers again!
    emitState(makeStateSnap('a1', 10, 'working'))
    emitState(makeStateSnap('a1', 11, 'idle', { lastTurnEndReason: 'complete', lastTurnEndedAt: 200 }))
    await watcher.whenIdle()
    assert.equal(sentCalls.length, 1)
    assert.equal(manualNotices.length, 1)

    // 5. Now a2 completes -> c-fanin has BOTH prerequisites complete and triggers once with both replies!
    await h.ctx.sessions.append('a2', { type: 'turn/end', turn: 1, reason: 'complete' })
    emitState(makeStateSnap('a2', 10, 'working'))
    emitState(makeStateSnap('a2', 11, 'idle', { lastTurnEndReason: 'complete', lastTurnEndedAt: 300 }))
    await watcher.whenIdle()

    assert.equal(sentCalls.length, 2)
    assert.equal(sentCalls[1]!.agentId, 'c-fanin')
    assert.ok(sentCalls[1]!.text.includes('A1 最终交付摘要'))
    assert.ok(sentCalls[1]!.text.includes('A2 最终交付摘要'))
    assert.ok(sentCalls[1]!.text.includes('合并验收 A1+A2'))

    // Persisted handoffTriggeredFrom records both upstream IDs on c-fanin
    const cRec = await h.ctx.sessions.get('c-fanin')
    assert.ok(cRec?.config?.handoffTriggeredFrom?.a1)
    assert.ok(cRec?.config?.handoffTriggeredFrom?.a2)

    watcher.dispose()
  } finally {
    await h.dispose()
  }
})

test('HTTP routes validate DAG cycles, return pipeline summary, and gate manual handoff on prerequisites', async () => {
  const h = await createPipelineHarness()
  try {
    const r1 = await h.callRoute('POST', '/api/agents', {
      body: { id: 'node-1', title: '第一步', projectPath: h.wtA },
    })
    assert.equal(r1.status, 201)

    const r2 = await h.callRoute('POST', '/api/agents', {
      body: {
        id: 'node-2',
        title: '第二步',
        projectPath: h.wtA,
        dependsOn: ['node-1'],
        pipelinePrompt: '做代码审查',
        handoffMode: 'manual',
      },
    })
    assert.equal(r2.status, 201)
    assert.deepEqual(r2.body.config?.dependsOn, ['node-1'])

    // Cycle rejection via PATCH /api/agents/:id/config (node-1 -> node-2 -> node-1)
    const cyc = await h.callRoute('PATCH', '/api/agents/:id/config', {
      params: { id: 'node-1' },
      body: { dependsOn: ['node-2'] },
    })
    assert.equal(cyc.status, 400)
    assert.equal(cyc.body.code, 'PIPELINE_CYCLE')

    // Self-loop rejection
    const selfCyc = await h.callRoute('PATCH', '/api/agents/:id/config', {
      params: { id: 'node-1' },
      body: { dependsOn: ['node-1'] },
    })
    assert.equal(selfCyc.status, 400)
    assert.equal(selfCyc.body.code, 'PIPELINE_CYCLE')

    // Cycle rejection via /agents collection update
    const col = sessionsCollection({
      listSummaries: () => h.ctx.sessions.listSummaries(),
      peekSummary: (id) => h.ctx.sessions.peekSummary(id),
      rename: (id, title) => h.ctx.sessions.rename(id, title),
      patchConfig: (id, patch) => h.ctx.sessions.patchConfig(id, patch),
      delete: (id) => h.ctx.sessions.delete(id),
    })
    await assert.rejects(
      async () => {
        await col.update!('node-1', { dependsOn: ['node-2'] })
      },
      /依赖环路/,
    )

    // GET /api/agents/:id/pipeline returns layered DAG with blocked status before node-1 completes
    const pipeBefore = await h.callRoute('GET', '/api/agents/:id/pipeline', {
      params: { id: 'node-1' },
    })
    assert.equal(pipeBefore.status, 200)
    assert.equal(pipeBefore.body.totalCount, 2)
    assert.equal(pipeBefore.body.completedCount, 0)
    assert.equal(pipeBefore.body.nodes[1].blocked, true)

    // POST /api/agents/:id/handoff rejects with 409 when upstream is incomplete
    const blockedRes = await h.callRoute('POST', '/api/agents/:id/handoff', {
      params: { id: 'node-2' },
      body: {},
    })
    assert.equal(blockedRes.status, 409)
    assert.equal(blockedRes.body.code, 'PIPELINE_BLOCKED')

    // Complete node-1 -> manual triggerAgentHandoff succeeds and sends compact packet
    await h.ctx.sessions.append('node-1', { type: 'assistant/message', text: '第一步产出' })
    await h.ctx.sessions.append('node-1', { type: 'turn/end', turn: 1, reason: 'complete' })

    const dispatched: Array<{ id: string; text: string }> = []
    const triggered = await triggerAgentHandoff(h.ctx, 'node-2', {
      gitSummaryLoader: async () => '',
      sendToAgent: async (id, text) => {
        dispatched.push({ id, text })
      },
    })
    assert.equal(triggered.ok, true)
    assert.equal(dispatched.length, 1)
    assert.equal(dispatched[0]!.id, 'node-2')
    assert.ok(dispatched[0]!.text.includes('第一步产出'))
    assert.ok(dispatched[0]!.text.includes('做代码审查'))
  } finally {
    await h.dispose()
  }
})

test('auto-handoff skips upstream soft-error ACP replies (e.g. "⚠ failed to construct executor:") while leaving manual handoff available', async () => {
  assert.equal(isHandoffUpstreamErrorReply('⚠ failed to construct executor: dial tcp 127.0.0.1:0'), true)
  assert.equal(isHandoffUpstreamErrorReply('⚠️ failed to construct executor: timeout'), true)
  assert.equal(isHandoffUpstreamErrorReply('ACP 执行失败：process exited with code 1'), true)
  assert.equal(isHandoffUpstreamErrorReply('已完成任务，并排查了 failed to construct executor 问题'), false)
  assert.equal(isHandoffUpstreamErrorReply('⚠ 注意：请先备份配置再执行'), false)

  const h = await createPipelineHarness()
  try {
    await h.ctx.sessions.create('up-err', { title: '报错上游' })
    await h.ctx.sessions.setProject('up-err', { path: h.wtA })
    await h.ctx.sessions.append('up-err', {
      type: 'assistant/message',
      text: '⚠ failed to construct executor: upstream ACP process crashed',
    })
    await h.ctx.sessions.append('up-err', { type: 'turn/end', turn: 1, reason: 'complete' })

    await h.ctx.sessions.create('up-ok', { title: '正常上游' })
    await h.ctx.sessions.setProject('up-ok', { path: h.wtA })
    await h.ctx.sessions.append('up-ok', { type: 'assistant/message', text: '正常交付结果' })
    await h.ctx.sessions.append('up-ok', { type: 'turn/end', turn: 1, reason: 'complete' })

    await h.ctx.sessions.create('down-auto', {
      title: '自动下游',
      config: { dependsOn: ['up-err'], handoffMode: 'auto', pipelinePrompt: '继续处理' },
    })
    await h.ctx.sessions.setProject('down-auto', { path: h.wtA })

    await h.ctx.sessions.create('down-fanin', {
      title: '汇合下游',
      config: { dependsOn: ['up-err', 'up-ok'], handoffMode: 'auto', pipelinePrompt: '汇合验收' },
    })
    await h.ctx.sessions.setProject('down-fanin', { path: h.wtA })

    const sentCalls: Array<{ agentId: string; text: string }> = []
    const manualNotices: Array<{ upstreamId: string; downstreamId: string }> = []
    const watcher = attachPipelineHandoffWatcher(h.ctx, {
      gitSummaryLoader: async () => '',
      sendToAgent: async (agentId, text) => {
        sentCalls.push({ agentId, text })
      },
      notifyManualReady: async (payload) => {
        manualNotices.push({ upstreamId: payload.upstreamId, downstreamId: payload.downstreamId })
      },
    })

    const emitState = (snap: HostAgentStateSnapshot) => {
      ;(h.ctx.emit as (ev: string, payload: unknown) => void)('agent/state', snap)
    }

    // up-err emits working -> idle with reason="complete", but its reply is an ACP executor error -> MUST NOT trigger!
    emitState(makeStateSnap('up-err', 1, 'working'))
    emitState(makeStateSnap('up-err', 2, 'idle', { lastTurnEndReason: 'complete', lastTurnEndedAt: 100 }))
    await watcher.whenIdle()
    assert.equal(sentCalls.length, 0)
    assert.equal(manualNotices.length, 0)

    // up-ok completes cleanly -> down-fanin still depends on up-err (whose last reply is an error) -> MUST NOT auto-trigger!
    emitState(makeStateSnap('up-ok', 1, 'working'))
    emitState(makeStateSnap('up-ok', 2, 'idle', { lastTurnEndReason: 'complete', lastTurnEndedAt: 200 }))
    await watcher.whenIdle()
    assert.equal(sentCalls.length, 0)

    // Verify handoffTriggeredFrom was NOT polluted so a subsequent valid retry can still auto-trigger
    const downRec = await h.ctx.sessions.get('down-auto')
    assert.equal(downRec?.config?.handoffTriggeredFrom, undefined)

    // Manual override via triggerAgentHandoff remains available if user explicitly decides to start
    const manualStart = await triggerAgentHandoff(h.ctx, 'down-auto', {
      gitSummaryLoader: async () => '',
      sendToAgent: async (agentId, text) => {
        sentCalls.push({ agentId, text })
      },
    })
    assert.equal(manualStart.ok, true)
    assert.equal(sentCalls.length, 1)
    assert.equal(sentCalls[0]!.agentId, 'down-auto')

    watcher.dispose()
  } finally {
    await h.dispose()
  }
})
