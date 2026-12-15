import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { Context } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { ensureChannelsSchema } from '@biu/host-drivers-local/sqlite-raw'
import { runWithAccount, runWithActorContext, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { CollabStore } from '@biu/host-account/store'
import {
  ChannelService,
  MAX_CHANNEL_HANDOFF_HOPS,
  buildReadonlySessionContextSummary,
  redactChannelRunEvents,
  registerChannelRoutes,
  resolveMentionedAgents,
  type ChannelLlmResolver,
} from './channels.ts'
import { buildDefaultChannelName } from '../shared/channel-types.ts'
import { inject as coreChannelsInject } from './index.ts'

function wrapSqliteDriver(db: ReturnType<typeof openAndMigrateBiu>) {
  return new SqliteAsyncDriver({ path: ':memory:', db, ownsDb: false })
}

function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 2500): Promise<void> {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        if (await check()) return resolve()
      } catch (err) {
        return reject(err)
      }
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor timed out'))
      setTimeout(() => {
        void tick()
      }, 15)
    }
    void tick()
  })
}

async function makeFakeEnv(opts?: {
  agents?: Array<{ id: string; title: string; ownerAccountId: string; systemPrompt?: string }>
  llm?: ChannelLlmResolver
  invokeTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>
}) {
  const dir = mkdtempSync(join(tmpdir(), 'biu-channels-test-'))
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  const sqlDriver = wrapSqliteDriver(db)
  const store = new CollabStore(sqlDriver)
  const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
  const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
  const carol = await store.registerAsync('Carol', Date.now(), 'pass123456', 'carol@example.com')
  const ws = await store.createWorkspaceAsync(alice.id, 'Slack WS')
  await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')
  await store.addMemberByEmailAsync(alice.id, ws.id, 'carol@example.com')

  const agentMap = new Map<string, { id: string; title: string; ownerAccountId: string; systemPrompt?: string }>()
  for (const a of opts?.agents ?? []) {
    agentMap.set(a.id, a)
    await runWithAccount(a.ownerAccountId, () =>
      runWithRequestWorkspace(ws.id, () => store.attachAsync(ws.id, '/agents', a.id, Date.now(), { accessMode: 'private' })),
    )
  }

  const broadcasts: Array<{ accountId: string; type: string; payload: unknown }> = []
  const approvalListeners = new Set<(p: any) => void>()

  const fakeCtx = {
    get: (key: string) => {
      if (key === 'approvals') {
        return {
          onNotify: (fn: (p: any) => void) => {
            approvalListeners.add(fn)
            return () => approvalListeners.delete(fn)
          },
          onDecide: () => () => undefined,
        }
      }
      if (key === 'account') {
        return { store }
      }
      return undefined
    },
    sessions: {
      peekSummary: (id: string) => {
        const a = agentMap.get(id)
        if (!a) return null
        return {
          id: a.id,
          title: a.title,
          config: { systemPrompt: a.systemPrompt ?? '' },
        }
      },
    },
    tools: {
      schemas: () => [],
      invoke: async (name: string, args: Record<string, unknown>) => {
        if (opts?.invokeTool) return opts.invokeTool(name, args)
        return { ok: true, name, args }
      },
    },
    http: {
      broadcast: (type: string, payload: unknown, _ws?: string, acc?: string) => {
        broadcasts.push({ accountId: acc ?? '', type, payload })
      },
      broadcastAccount: (accountId: string, type: string, payload: unknown) => {
        broadcasts.push({ accountId, type, payload })
      },
    },
    effect: () => undefined,
  } as unknown as Context

  // 挂上 account port（供 getAccountPort 使用）
  ;(fakeCtx as any).account = { store }

  const defaultLlm: ChannelLlmResolver =
    opts?.llm ??
    ((agentId) => ({
      chat: async () => ({
        content: `reply from ${agentId}`,
        toolCalls: [],
      }),
    }))

  const service = new ChannelService(fakeCtx, defaultLlm, { sqlDriver })
  const asUser = <T>(accountId: string, fn: () => T): T =>
    runWithAccount(accountId, () => runWithRequestWorkspace(ws.id, fn))

  return {
    dir,
    db,
    store,
    ws,
    alice,
    bob,
    carol,
    service,
    broadcasts,
    emitApproval: (payload: any) => {
      for (const fn of approvalListeners) fn(payload)
    },
    asUser,
    cleanup: () => {
      service.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

describe('Slack-style Group Channels: RBAC, Mention Dispatch, Per-Invoker Queue, Handoff, DM', () => {
  it('enforces RoomFloor + Owner/Invoker intersection in AuthorizationService', async () => {
    const env = await makeFakeEnv()
    try {
      const { store, ws, alice, bob, asUser } = env
      const auth = store.authorization

      // Alice 创建一篇私人文档 & 一篇空间文档
      await asUser(alice.id, async () => {
        await store.attachAsync(ws.id, '/pages', 'alice-private', Date.now(), { accessMode: 'private' })
        await store.attachAsync(ws.id, '/pages', 'ws-doc', Date.now(), { accessMode: 'members', memberDefaultRole: 'viewer' })
      })

      const roomCtx = {
        channelId: 'ch-1',
        denyPersonal: true,
        hasExternalMember: false,
        audienceAccountIds: [alice.id, bob.id],
      }

      // 1. Bob @ Alice 的 Agent 读 Alice 私人文档 → 必须拒绝
      const bobReadPrivate = await asUser(alice.id, () =>
        runWithActorContext(
          { type: 'agent', actorId: 'agent-a', delegatedBy: alice.id, invokerId: bob.id, roomContext: roomCtx },
          async () => auth.authorizeAsync(await auth.currentActorAsync(), 'resource:read', { type: 'record', workspaceId: ws.id, collection: '/pages', recordId: 'alice-private' }),
        ),
      )
      assert.equal(bobReadPrivate.allowed, false)

      // 2. 即使 Alice 自己在群里 @ 自己的 Agent 读私人文档 → 受 RoomFloor 拦截，防私密文档吐到群里
      const aliceReadPrivateInRoom = await asUser(alice.id, () =>
        runWithActorContext(
          { type: 'agent', actorId: 'agent-a', delegatedBy: alice.id, invokerId: alice.id, roomContext: roomCtx },
          async () => auth.authorizeAsync(await auth.currentActorAsync(), 'resource:read', { type: 'record', workspaceId: ws.id, collection: '/pages', recordId: 'alice-private' }),
        ),
      )
      assert.equal(aliceReadPrivateInRoom.allowed, false)

      // 3. 空间文档在内部群里允许读，但 Bob 只有 viewer 角色，因此 Bob @ Alice 的 Agent 写空间文档 → 拒绝
      const bobReadWs = await asUser(alice.id, () =>
        runWithActorContext(
          { type: 'agent', actorId: 'agent-a', delegatedBy: alice.id, invokerId: bob.id, roomContext: roomCtx },
          async () => auth.authorizeAsync(await auth.currentActorAsync(), 'resource:read', { type: 'record', workspaceId: ws.id, collection: '/pages', recordId: 'ws-doc' }),
        ),
      )
      assert.equal(bobReadWs.allowed, true)

      const bobUpdateWs = await asUser(alice.id, () =>
        runWithActorContext(
          { type: 'agent', actorId: 'agent-a', delegatedBy: alice.id, invokerId: bob.id, roomContext: roomCtx },
          async () => auth.authorizeAsync(await auth.currentActorAsync(), 'resource:update', { type: 'record', workspaceId: ws.id, collection: '/pages', recordId: 'ws-doc' }),
        ),
      )
      assert.equal(bobUpdateWs.allowed, false)
    } finally {
      env.cleanup()
    }
  })

  it('parses @Agent and @所有人 strictly and blocks pulling others private agents', async () => {
    const env = await makeFakeEnv({
      agents: [
        { id: 'ag-1', title: '研发助手', ownerAccountId: '' },
        { id: 'ag-2', title: '产品助手', ownerAccountId: '' },
      ],
    })
    // Re-run with actual alice/bob IDs
    env.cleanup()

    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-strict-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Strict WS')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')
    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, () => store.attachAsync(ws.id, '/agents', 'ag-alice', Date.now(), { accessMode: 'private' })),
    )
    await runWithAccount(bob.id, () =>
      runWithRequestWorkspace(ws.id, () => store.attachAsync(ws.id, '/agents', 'ag-bob', Date.now(), { accessMode: 'private' })),
    )

    const fakeCtx = {
      get: () => undefined,
      account: { store },
      sessions: {
        peekSummary: (id: string) =>
          id === 'ag-alice'
            ? { id, title: '研发助手', config: {} }
            : id === 'ag-bob'
              ? { id, title: '产品助手', config: {} }
              : null,
      },
      tools: { schemas: () => [], invoke: async () => ({ ok: true }) },
      http: { broadcast: () => undefined, broadcastAccount: () => undefined },
      effect: () => undefined,
    } as unknown as Context

    const calls: string[] = []
    const svc = new ChannelService(
      fakeCtx,
      (agentId) => ({
        chat: async () => {
          calls.push(agentId)
          return { content: `${agentId} 已收到`, toolCalls: [] }
        },
      }),
      { sqlDriver: wrapSqliteDriver(db) },
    )
    const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace(ws.id, fn))

    try {
      const created = await asUser(alice.id, () =>
        svc.createChannel({ name: '研发群', memberAccountIds: [bob.id], agentIds: ['ag-alice'] }),
      )

      // Bob 不能把 Alice 的 Agent 拉进群，也不能替 Alice 拉；但 Bob 可以拉自己的 ag-bob
      await assert.rejects(() => asUser(bob.id, () => svc.addMember(created.channel.id, 'agent', 'ag-alice')), /只能将自己创建的 Agent/)
      await asUser(bob.id, () => svc.addMember(created.channel.id, 'agent', 'ag-bob'))

      // 无 @ 的普通人类消息：Agent 严格保持静默
      const plain = await asUser(bob.id, () => svc.sendMessage(created.channel.id, { text: '大家好，今天发布顺利吗？' }))
      assert.equal(plain.triggeredRunIds.length, 0)
      assert.equal(calls.length, 0)

      // 显式 @研发助手：只唤醒 ag-alice
      const single = await asUser(bob.id, () => svc.sendMessage(created.channel.id, { text: '@研发助手 帮我看下 PR' }))
      assert.equal(single.triggeredRunIds.length, 1)
      await waitFor(() => calls.length === 1)
      assert.deepEqual(calls, ['ag-alice'])

      // @所有人：同时唤醒两个群内 Agent
      const all = await asUser(alice.id, () => svc.sendMessage(created.channel.id, { text: '@所有人 同步一下进展' }))
      assert.equal(all.triggeredRunIds.length, 2)
      await waitFor(() => calls.length === 3)
      assert.equal(calls.includes('ag-bob'), true)
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('isolates per-invoker turns, supports controlled handoff up to maxHops, and enforces cancel + trace redaction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-queue-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
    const carol = await store.registerAsync('Carol', Date.now(), 'pass123456', 'carol@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Queue WS')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'carol@example.com')
    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await store.attachAsync(ws.id, '/agents', 'ag-research', Date.now(), { accessMode: 'private' })
        await store.attachAsync(ws.id, '/agents', 'ag-writer', Date.now(), { accessMode: 'private' })
      }),
    )

    const fakeCtx = {
      get: () => undefined,
      account: { store },
      sessions: {
        peekSummary: (id: string) =>
          id === 'ag-research'
            ? { id, title: '研究员', config: {} }
            : id === 'ag-writer'
              ? { id, title: '撰稿人', config: {} }
              : null,
      },
      tools: {
        schemas: () => [],
        invoke: async () => 'secret-internal-result',
      },
      http: { broadcast: () => undefined, broadcastAccount: () => undefined },
      effect: () => undefined,
    } as unknown as Context

    const runRecords: Array<{ agentId: string; invokerId: string }> = []
    let releaseFirst: (() => void) | null = null
    let firstStarted = false

    const svc = new ChannelService(
      fakeCtx,
      (agentId, _owner, invoker) => ({
        chat: async (_msgs, _tools, signal, opts) => {
          runRecords.push({ agentId, invokerId: invoker })
          if (agentId === 'ag-research' && !firstStarted) {
            firstStarted = true
            await new Promise<void>((resolve) => {
              releaseFirst = resolve
              signal?.addEventListener('abort', () => resolve(), { once: true })
            })
            if (signal?.aborted) throw new Error('cancelled')
            await opts?.onReasoningDelta?.('internal thought')
            await opts?.onDelta?.('调研完成，请 @撰稿人 整理成文')
            return { content: '调研完成，请 @撰稿人 整理成文', toolCalls: [] }
          }
          // 撰稿人尝试反 @ 研究员（应被 visitedAgents 防环拦截，不会死循环）
          return { content: '成稿完毕 @研究员', toolCalls: [] }
        },
      }),
      { sqlDriver: wrapSqliteDriver(db) },
    )
    const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace(ws.id, fn))

    try {
      const ch = await asUser(alice.id, () =>
        svc.createChannel({
          name: '内容协作群',
          memberAccountIds: [bob.id, carol.id],
          agentIds: ['ag-research', 'ag-writer'],
        }),
      )

      // Bob 先 @研究员（卡在第一个 Turn）
      const bobSend = await asUser(bob.id, () => svc.sendMessage(ch.channel.id, { text: '@研究员 调研一下方案' }))
      await waitFor(() => firstStarted)

      // Carol 无权取消 Bob 触发的 Turn
      await assert.rejects(
        () => asUser(carol.id, () => svc.cancelRun(ch.channel.id, bobSend.triggeredRunIds[0]!)),
        /permission denied/,
      )

      // 期间 Bob 再连发一条 @研究员（同人 → 合并进同一排队槽? 此时 Bob 第一条已在跑，新一条进队列）
      const bobFollow1 = await asUser(bob.id, () => svc.sendMessage(ch.channel.id, { text: '@研究员 补充条件 1' }))
      const bobFollow2 = await asUser(bob.id, () => svc.sendMessage(ch.channel.id, { text: '@研究员 补充条件 2' }))
      // 同人连续排队合并为同一个 runId
      assert.equal(bobFollow1.triggeredRunIds[0], bobFollow2.triggeredRunIds[0])

      // Carol 也 @研究员（不同人 → 绝不合并，必须分配独立 runId！）
      const carolSend = await asUser(carol.id, () => svc.sendMessage(ch.channel.id, { text: '@研究员 帮我也查一个' }))
      assert.notEqual(carolSend.triggeredRunIds[0], bobFollow1.triggeredRunIds[0])

      // 放行第一轮 → 触发受控 Handoff 到 @撰稿人（且透传 invokerId = bob.id，不会反 @ 死循环）
      releaseFirst!()
      await waitFor(() => runRecords.filter((r) => r.agentId === 'ag-writer').length >= 1)
      await waitFor(() => runRecords.filter((r) => r.agentId === 'ag-research').length === 3)

      const writerRun = runRecords.find((r) => r.agentId === 'ag-writer')
      assert.equal(writerRun?.invokerId, bob.id, 'handoff must propagate original human invokerId')

      // 验证不同角色读取 run detail 的脱敏级别
      const firstRunId = bobSend.triggeredRunIds[0]!
      const ownerView = await asUser(alice.id, () => svc.getRunDetail(ch.channel.id, firstRunId))
      const invokerView = await asUser(bob.id, () => svc.getRunDetail(ch.channel.id, firstRunId))
      const memberView = await asUser(carol.id, () => svc.getRunDetail(ch.channel.id, firstRunId))
      assert.equal(ownerView.viewerRole, 'owner')
      assert.equal(ownerView.events.some((e) => e.kind === 'thinking'), true)
      assert.equal(invokerView.viewerRole, 'invoker')
      assert.equal(invokerView.events.some((e) => e.kind === 'thinking'), false)
      assert.equal(memberView.viewerRole, 'member')
      assert.equal(memberView.events.some((e) => e.kind === 'delta'), false)
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reuses 1v1 human DM rooms and hides DMs from third parties', async () => {
    const env = await makeFakeEnv()
    try {
      const { alice, bob, carol, service, asUser } = env
      const dm1 = await asUser(alice.id, () => service.openOrCreateDm(bob.id))
      const dm2 = await asUser(bob.id, () => service.openOrCreateDm(alice.id))
      assert.equal(dm1.channel.id, dm2.channel.id)
      assert.equal(dm1.channel.kind, 'dm')
      assert.equal(dm1.channel.name, 'Bob')
      assert.equal(dm2.channel.name, 'Alice')

      // Carol 无权访问 Alice 和 Bob 的私聊
      await assert.rejects(() => asUser(carol.id, () => service.getChannelDetail(dm1.channel.id)), /unknown channel/)
    } finally {
      env.cleanup()
    }
  })

  it('resolveMentionedAgents and redactChannelRunEvents pure helpers behave strictly', () => {
    const agents = [
      { id: 'a1', name: '代码审查' },
      { id: 'a2', name: '发布助手' },
    ]
    assert.deepEqual(resolveMentionedAgents('普通聊天没有艾特', [], agents).agentIds, [])
    assert.deepEqual(resolveMentionedAgents('@代码审查 看看这个 diff', [], agents).agentIds, ['a1'])
    assert.deepEqual(resolveMentionedAgents('@所有人 开会了', [], agents).agentIds, ['a1', 'a2'])
    assert.equal(MAX_CHANNEL_HANDOFF_HOPS, 3)

    const sample = [
      { ts: 1, kind: 'thinking' as const, text: 'secret thought' },
      { ts: 2, kind: 'tool_call' as const, toolName: 'db_list', args: { secret: '123' } },
      { ts: 3, kind: 'tool_result' as const, toolName: 'db_list', ok: true, detail: 'raw secret rows' },
      { ts: 4, kind: 'done' as const, text: 'ok' },
    ]
    const invokerRedacted = redactChannelRunEvents(sample, 'invoker')
    assert.equal(invokerRedacted.some((e) => e.kind === 'thinking'), false)
    assert.equal(invokerRedacted.find((e) => e.kind === 'tool_call')?.args, undefined)
    const memberRedacted = redactChannelRunEvents(sample, 'member')
    assert.equal(memberRedacted.every((e) => e.kind === 'status' || e.kind === 'done'), true)
  })

  it('declares llm in core-channels inject and invokes ctx.get("llm").forConfig without Cordis inject error', async () => {
    assert.equal(Array.isArray(coreChannelsInject) && coreChannelsInject.includes('llm'), true, 'core-channels host inject must declare llm')

    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-cordis-'))
    const prevDataHome = process.env.BIU_DATA_HOME
    process.env.BIU_DATA_HOME = dir
    const ctx = new Context()
    const llmCalls: Array<{ apiKey?: string; model?: string }> = []
    const routes = new Map<string, (route: any) => any>()

    ctx.provide('llm', {
      forConfig: (cfg: { apiKey?: string; model?: string }) => {
        llmCalls.push({ apiKey: cfg.apiKey, model: cfg.model })
        return {
          chat: async () => ({ content: '来自真实 llm.forConfig 的回复', toolCalls: [] }),
        }
      },
    })
    ctx.provide('http', {
      route: (method: string, path: string, handler: (route: any) => any) => {
        routes.set(`${method} ${path}`, handler)
      },
      broadcast: () => undefined,
      broadcastAccount: () => undefined,
    })
    ctx.provide('sessions', {
      peekSummary: (id: string) =>
        id === 'ag-real'
          ? { id, title: '青拱星', mascot: { shape: 'drop', color: '#2dd4bf' }, config: {} }
          : null,
    })
    ctx.provide('tools', {
      schemas: () => [],
      invoke: async () => ({ ok: true }),
    })
    const sqlDriver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
    ctx.provide('sqlDriver', sqlDriver)

    // 使用一个未在 Cordis 上声明 inject=['llm'] 的子上下文，验证 registerChannelRoutes 通过 ctx.get('llm') 绝不抛 cannot get property "llm" without inject
    const holder: { service: ChannelService | null } = { service: null }
    const fork = ctx.plugin({
      name: 'test-channel-host',
      inject: ['http', 'sessions', 'tools'],
      apply(subCtx) {
        holder.service = registerChannelRoutes(subCtx, () => ({
          provider: 'deepseek',
          apiKey: 'sk-test-123456',
          model: 'deepseek-chat',
        }))
      },
    })

    try {
      await waitFor(() => holder.service !== null)
      const created = await holder.service!.createChannel({ name: '研发', agentIds: ['ag-real'] })
      const sent = await holder.service!.sendMessage(created.channel.id, { text: '@青拱星 你好' })
      assert.equal(sent.triggeredRunIds.length, 1)

      await waitFor(async () => {
        const msgs = await holder.service!.listMessages(created.channel.id)
        return msgs.some((m) => m.senderType === 'agent' && m.text.includes('来自真实 llm.forConfig 的回复'))
      })
      assert.equal(llmCalls.length, 1)
      assert.equal(llmCalls[0]?.apiKey, 'sk-test-123456')
    } finally {
      holder.service?.dispose()
      await fork.dispose()
      await sqlDriver.close()
      if (prevDataHome === undefined) delete process.env.BIU_DATA_HOME
      else process.env.BIU_DATA_HOME = prevDataHome
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('propagates workspace member avatars consistently across DM, members, messages, and agent mascot on system errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-avatar-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Avatar WS')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')

    const aliceAvatar = 'data:image/svg+xml;utf8,alice-volcanic-avatar'
    const bobAvatar = 'data:image/svg+xml;utf8,bob-silver-avatar'
    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await store.saveWorkspaceProfileAsync(alice.id, { name: 'lulu@qq.com', avatar: aliceAvatar })
        await store.attachAsync(ws.id, '/agents', 'ag-fail', Date.now(), { accessMode: 'private' })
      }),
    )
    await runWithAccount(bob.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await store.saveWorkspaceProfileAsync(bob.id, { name: '97', avatar: bobAvatar })
      }),
    )

    const fakeCtx = {
      get: (key: string) => (key === 'account' ? { store } : undefined),
      account: { store },
      sessions: {
        peekSummary: (id: string) =>
          id === 'ag-fail'
            ? { id, title: '青拱星', mascot: { shape: 'capsule', color: '#14b8a6' }, config: {} }
            : null,
      },
      tools: { schemas: () => [], invoke: async () => ({ ok: true }) },
      http: { broadcast: () => undefined, broadcastAccount: () => undefined },
      effect: () => undefined,
    } as unknown as Context

    const svc = new ChannelService(
      fakeCtx,
      () => ({
        chat: async () => {
          throw new Error('upstream boom')
        },
      }),
      { sqlDriver: wrapSqliteDriver(db) },
    )
    const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace(ws.id, fn))

    try {
      // workspacePerson 本身必须返回空间头像
      assert.equal((await asUser(alice.id, () => store.workspacePersonAsync(alice.id)))?.avatar, aliceAvatar)
      assert.equal((await asUser(bob.id, () => store.workspacePersonAsync(bob.id)))?.avatar, bobAvatar)

      // 1v1 DM 的 peerAvatar、成员列表头像、消息发送者头像必须全部与空间头像一致
      const dm = await asUser(alice.id, () => svc.openOrCreateDm(bob.id))
      assert.equal(dm.channel.peerAvatar, bobAvatar)
      assert.equal(dm.members.find((m) => m.memberId === alice.id)?.avatar, aliceAvatar)
      assert.equal(dm.members.find((m) => m.memberId === bob.id)?.avatar, bobAvatar)

      const sentDm = await asUser(alice.id, () => svc.sendMessage(dm.channel.id, { text: '你好 97' }))
      assert.equal(sentDm.message.senderAvatar, aliceAvatar)

      // Agent 执行报错的 system ephemeral 消息必须带上 Agent 的 mascot，不能掉成人类默认头像
      const ch = await asUser(alice.id, () => svc.createChannel({ name: '研发', agentIds: ['ag-fail'] }))
      await asUser(alice.id, () => svc.sendMessage(ch.channel.id, { text: '@青拱星 测试报错' }))
      await waitFor(async () => {
        const msgs = await asUser(alice.id, () => svc.listMessages(ch.channel.id))
        return msgs.some((m) => m.senderType === 'system' && m.text.includes('upstream boom'))
      })
      const sysErr = (await asUser(alice.id, () => svc.listMessages(ch.channel.id))).find((m) => m.senderType === 'system')
      assert.deepEqual(sysErr?.senderMascot, { shape: 'capsule', color: '#14b8a6' })
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('defaults channel name to human-first member concatenation and auto-names from conversation content', async () => {
    assert.equal(
      buildDefaultChannelName(['lulu', '97'], ['赤板灵', '紫晶美']),
      'lulu、97、赤板灵、紫晶美',
    )
    assert.equal(
      buildDefaultChannelName(['lulu', '97', 'Bob'], ['赤板灵', '紫晶美']),
      'lulu、97、Bob、赤板灵 等5位',
    )

    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-autoname-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Naming WS')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')
    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await store.attachAsync(ws.id, '/agents', 'ag-red', Date.now(), { accessMode: 'private' })
      }),
    )

    const fakeCtx = {
      get: (key: string) => (key === 'account' ? { store } : undefined),
      account: { store },
      sessions: {
        peekSummary: (id: string) => (id === 'ag-red' ? { id, title: '赤板灵', config: {} } : null),
      },
      tools: { schemas: () => [], invoke: async () => ({ ok: true }) },
      http: { broadcast: () => undefined, broadcastAccount: () => undefined },
      effect: () => undefined,
    } as unknown as Context

    const svc = new ChannelService(
      fakeCtx,
      () => ({
        chat: async () => ({ content: '支付接口排查', toolCalls: [] }),
      }),
      { sqlDriver: wrapSqliteDriver(db) },
    )
    const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace(ws.id, fn))

    try {
      // 不传 name 时，默认按「人类成员优先在前 + Agent」拼接
      const created = await asUser(alice.id, () =>
        svc.createChannel({ memberAccountIds: [bob.id], agentIds: ['ag-red'] }),
      )
      assert.equal(created.channel.name, 'Alice、Bob、赤板灵')

      // 发两条消息后，默认名聊天自动根据内容取名
      await asUser(alice.id, () => svc.sendMessage(created.channel.id, { text: '支付回调今天偶尔 502' }))
      await asUser(bob.id, () => svc.sendMessage(created.channel.id, { text: '我查下网关日志定位一下' }))

      await waitFor(async () => (await asUser(alice.id, async () => (await svc.getChannelDetail(created.channel.id)).channel.name)) === '支付接口排查')

      // 手动命名的聊天不会被自动覆盖
      const manual = await asUser(alice.id, () =>
        svc.createChannel({ name: '固定群名', memberAccountIds: [bob.id] }),
      )
      await asUser(alice.id, () => svc.sendMessage(manual.channel.id, { text: '第一条' }))
      await asUser(bob.id, () => svc.sendMessage(manual.channel.id, { text: '第二条' }))
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(await asUser(alice.id, async () => (await svc.getChannelDetail(manual.channel.id)).channel.name), '固定群名')

      // 但主动触发 autoNameChannel 仍可根据内容生成标题
      const renamed = await asUser(alice.id, () => svc.autoNameChannel(manual.channel.id))
      assert.equal(renamed.name, '支付接口排查')
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('prunes soft-deleted and hard-deleted agents from channel_members while preserving message history', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-prune-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Prune WS')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')

    const agents = new Map<string, { id: string; title: string }>([
      ['ag-soft', { id: 'ag-soft', title: '软删助手' }],
      ['ag-hard', { id: 'ag-hard', title: '硬删助手' }],
      ['ag-keep', { id: 'ag-keep', title: '留存助手' }],
    ])
    for (const id of agents.keys()) {
      await runWithAccount(alice.id, () =>
        runWithRequestWorkspace(ws.id, () => store.attachAsync(ws.id, '/agents', id, Date.now(), { accessMode: 'private' })),
      )
    }

    const dbChangeListeners = new Set<() => void>()
    const broadcasts: Array<{ type: string; payload: unknown }> = []
    const httpMock = {
      broadcastAccount: (_acc: string, type: string, payload: unknown) => {
        broadcasts.push({ type, payload })
      },
      broadcast: (type: string, payload: unknown) => {
        broadcasts.push({ type, payload })
      },
    }
    const fakeCtx = {
      get: (key: string) => (key === 'account' ? { store } : undefined),
      on: (event: string, fn: () => void) => {
        if (event === 'database/change') {
          dbChangeListeners.add(fn)
          return () => dbChangeListeners.delete(fn)
        }
        return () => undefined
      },
      sessions: {
        peekSummary: (id: string) => {
          const item = agents.get(id)
          return item ? { id: item.id, title: item.title, config: { systemPrompt: '' } } : null
        },
      },
      http: httpMock,
      effect: () => undefined,
    } as unknown as Context

    const svc = new ChannelService(
      fakeCtx,
      () => ({ chat: async () => ({ content: '收到，历史消息应保留', toolCalls: [] }) }),
      { sqlDriver: wrapSqliteDriver(db) },
    )
    const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace(ws.id, fn))

    try {
      const created = await asUser(alice.id, () =>
        svc.createChannel({
          name: '清理测试群',
          memberAccountIds: [bob.id],
          agentIds: ['ag-soft', 'ag-hard', 'ag-keep'],
        }),
      )
      // 让 ag-soft 发一条历史消息
      await asUser(alice.id, () =>
        svc.sendMessage(created.channel.id, {
          text: '@软删助手 说句话',
          mentions: [{ kind: 'agent', id: 'ag-soft', label: '软删助手' }],
        }),
      )
      await waitFor(async () =>
        await asUser(alice.id, async () =>
          (await svc.getChannelDetail(created.channel.id)).messages.some((m) => m.senderType === 'agent' && m.senderId === 'ag-soft'),
        ),
      )

      // 1. 软删除 ag-soft（移入回收站）并触发 database/change
      db.prepare(`INSERT INTO record_meta (collection, record_id, deleted_at) VALUES ('/agents', ?, ?)`).run('ag-soft', Date.now())
      broadcasts.length = 0
      for (const fn of dbChangeListeners) fn()
      await waitFor(() => broadcasts.some((b) => b.type === 'channel/members'))

      const afterSoft = await asUser(alice.id, () => svc.getChannelDetail(created.channel.id))
      const softAgentIds = afterSoft.members.filter((m) => m.memberType === 'agent').map((m) => m.memberId)
      assert.deepEqual(softAgentIds.sort(), ['ag-hard', 'ag-keep'])
      assert.ok(broadcasts.some((b) => b.type === 'channel/members'))
      assert.ok(afterSoft.messages.some((m) => m.senderType === 'agent' && m.senderId === 'ag-soft'))

      // 2. 硬删除 ag-hard（session 被彻底移除），读取成员列表时自动兜底清理
      agents.delete('ag-hard')
      const afterHard = await asUser(alice.id, () => svc.getChannelDetail(created.channel.id))
      const hardAgentIds = afterHard.members.filter((m) => m.memberType === 'agent').map((m) => m.memberId)
      assert.deepEqual(hardAgentIds, ['ag-keep'])
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('projects 1v1 project & work summary read-only into channel, tags owner vs member, blocks non-owner mode/sync, and never pollutes 1v1', async () => {
    const summaryText = buildReadonlySessionContextSummary({
      project: { name: 'hello', path: '/workspace/hello' },
      goal: { objective: '定位支付 502', status: 'pursuing' },
      events: [
        { type: 'user/message', text: '排查一下支付回调为什么偶发 502' },
        { type: 'assistant/message', text: '已定位到上游网关超时配置偏短，需调高至 30s。' },
      ],
    })
    assert.ok(summaryText.includes('绑定项目：hello · /workspace/hello'))
    assert.ok(summaryText.includes('已定位到上游网关超时配置偏短'))

    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-projection-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Proj WS')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')
    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await store.attachAsync(ws.id, '/agents', 'ag-diag', Date.now(), { accessMode: 'private' })
      }),
    )

    const appendedTo1v1: Array<{ id: string; body: { type: string; text: string; kind?: string } }> = []
    const capturedPrompts: Array<{ system: string; users: string[] }> = []

    const fakeCtx = {
      get: (key: string) => (key === 'account' ? { store } : undefined),
      account: { store },
      sessions: {
        peekSummary: (id: string) =>
          id === 'ag-diag'
            ? { id, title: '项目问题诊断', project: { name: 'hello', path: '/workspace/hello' }, config: {} }
            : null,
        require: async (id: string) => {
          if (id !== 'ag-diag') throw new Error('not found')
          return {
            id,
            title: '项目问题诊断',
            project: { name: 'hello', path: '/workspace/hello' },
            events: [
              { type: 'user/message', text: '排查支付 502 根因' },
              { type: 'assistant/message', text: '确认是连接池耗尽导致的 502。' },
            ],
          }
        },
        append: async (id: string, body: { type: string; text: string; kind?: string }) => {
          appendedTo1v1.push({ id, body })
        },
      },
      tools: { schemas: () => [], invoke: async () => ({ ok: true }) },
      http: { broadcast: () => undefined, broadcastAccount: () => undefined },
      effect: () => undefined,
    } as unknown as Context

    const svc = new ChannelService(
      fakeCtx,
      () => ({
        chat: async (messages) => {
          const system = String(messages.find((m) => m.role === 'system')?.content ?? '')
          const users = messages.filter((m) => m.role === 'user').map((m) => String(m.content ?? ''))
          capturedPrompts.push({ system, users })
          return { content: '结论：连接池耗尽导致 502，已同步方案。', toolCalls: [] }
        },
      }),
      { sqlDriver: wrapSqliteDriver(db) },
    )
    const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace(ws.id, fn))

    try {
      // 默认创建为 summary（单向只读投影）
      const ch = await asUser(alice.id, () =>
        svc.createChannel({ name: '排障群', memberAccountIds: [bob.id], agentIds: ['ag-diag'] }),
      )
      assert.equal(ch.members.find((m) => m.memberId === 'ag-diag')?.contextMode, 'summary')

      // Bob（非归属人）在群里 @ Alice 的 Agent
      await asUser(bob.id, () => svc.sendMessage(ch.channel.id, { text: '@项目问题诊断 同步一下刚才排查的结论' }))
      await waitFor(() => capturedPrompts.length === 1)

      // 1. 系统提示词单向投影了项目和 1v1 摘要 + 防干扰护栏
      assert.ok(capturedPrompts[0]!.system.includes('【主工作台只读背景'))
      assert.ok(capturedPrompts[0]!.system.includes('绑定项目：hello · /workspace/hello'))
      assert.ok(capturedPrompts[0]!.system.includes('确认是连接池耗尽导致的 502'))
      assert.ok(capturedPrompts[0]!.system.includes('非归属人无权通过群聊指令修改'))
      // 2. 消息明确区分归属人 vs 群成员
      assert.ok(capturedPrompts[0]!.users.some((u) => u.includes('[Bob · 群成员]:')))
      // 3. 严格单向只读：群聊对话绝对不会自动写回 1v1
      assert.equal(appendedTo1v1.length, 0)

      // 4. 非归属人（Bob）不能切换 Alice 的 Agent 的上下文模式，也不能向其 1v1 同步写回
      await assert.rejects(
        () => asUser(bob.id, () => svc.updateAgentContextMode(ch.channel.id, 'ag-diag', 'isolated')),
        /permission denied/,
      )
      await assert.rejects(
        () => asUser(bob.id, () => svc.syncChannelToAgent(ch.channel.id, 'ag-diag')),
        /permission denied/,
      )

      // 5. 归属人（Alice）切换为 isolated（仅群聊隔离）后，再次 @ 不再注入 1v1 背景
      const updatedMembers = await asUser(alice.id, () => svc.updateAgentContextMode(ch.channel.id, 'ag-diag', 'isolated'))
      assert.equal(updatedMembers.find((m) => m.memberId === 'ag-diag')?.contextMode, 'isolated')

      await asUser(alice.id, () => svc.sendMessage(ch.channel.id, { text: '@项目问题诊断 现在呢？' }))
      await waitFor(() => capturedPrompts.length === 2)
      assert.equal(capturedPrompts[1]!.system.includes('【主工作台只读背景'), false)
      assert.ok(capturedPrompts[1]!.users.some((u) => u.includes('[Alice · 归属人]:')))
      assert.equal(appendedTo1v1.length, 0)

      // 6. 归属人（Alice）手动同步某条群聊结论回 1v1 主工作台 → 成功写入
      const agentReplyMsg = (await asUser(alice.id, () => svc.listMessages(ch.channel.id))).find((m) => m.senderType === 'agent')
      assert.ok(agentReplyMsg)
      const syncRes = await asUser(alice.id, () => svc.syncChannelToAgent(ch.channel.id, 'ag-diag', agentReplyMsg.id))
      assert.equal(syncRes.ok, true)
      assert.equal(appendedTo1v1.length, 1)
      assert.equal(appendedTo1v1[0]!.id, 'ag-diag')
      assert.ok(appendedTo1v1[0]!.body.text.includes('来自聊天「#排障群」的同步结论'))
      assert.ok(appendedTo1v1[0]!.body.text.includes('连接池耗尽导致 502'))
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports unread/read cursors, @mention notices, attachments, edit/recall permissions, and cursor pagination', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-p0-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
    const carol = await store.registerAsync('Carol', Date.now(), 'pass123456', 'carol@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'P0 WS')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'carol@example.com')

    const pushedNotices: Array<Record<string, unknown>> = []
    const readNoticeSources: string[] = []
    const fakeCtx = {
      get: (key: string) => {
        if (key === 'account') return { store }
        if (key === 'notices') {
          return {
            push: (input: Record<string, unknown>) => {
              pushedNotices.push(input)
              return input
            },
            markSourceRead: (sourceKey: string) => {
              readNoticeSources.push(sourceKey)
              return 1
            },
          }
        }
        return undefined
      },
      account: { store },
      sessions: { peekSummary: () => null },
      tools: { schemas: () => [], invoke: async () => ({ ok: true }) },
      http: { broadcast: () => undefined, broadcastAccount: () => undefined },
      effect: () => undefined,
    } as unknown as Context

    const svc = new ChannelService(
      fakeCtx,
      () => ({ chat: async () => ({ content: 'ok', toolCalls: [] }) }),
      { sqlDriver: wrapSqliteDriver(db) },
    )
    const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace(ws.id, fn))

    try {
      const created = await asUser(alice.id, () =>
        svc.createChannel({ name: '研发协作', memberAccountIds: [bob.id, carol.id] }),
      )
      const chId = created.channel.id

      // 1. Alice 发消息 @Bob，Bob 收到未读数 + @提及数 + 通知中心推送
      const m1 = (await asUser(alice.id, () => svc.sendMessage(chId, { text: '你好 @Bob 请看下报错' }))).message
      const m2 = (await asUser(alice.id, () => svc.sendMessage(chId, { text: '第二条跟进消息' }))).message

      assert.equal(pushedNotices.length, 1)
      assert.equal(pushedNotices[0]!.accountId, bob.id)
      assert.ok(String(pushedNotices[0]!.href).includes(`/channels/${chId}?msg=${m1.id}`))

      const bobListBefore = await asUser(bob.id, () => svc.listChannels())
      assert.equal(bobListBefore[0]!.unreadCount, 2)
      assert.equal(bobListBefore[0]!.mentionCount, 1)

      const detailBeforeRead = await asUser(alice.id, () => svc.getChannelDetail(chId))
      assert.equal(detailBeforeRead.members.find((m) => m.memberId === alice.id)?.lastReadSeq, m2.seq)
      assert.equal(detailBeforeRead.members.find((m) => m.memberId === bob.id)?.lastReadSeq, 0)
      assert.equal(detailBeforeRead.members.find((m) => m.memberId === carol.id)?.lastReadSeq, 0)

      // Bob 标记已读 → 未读清零并同步清除通知，同时更新群成员已读游标
      const marked = await asUser(bob.id, () => svc.markRead(chId))
      assert.equal(marked.lastReadSeq, m2.seq)
      assert.ok(readNoticeSources.includes(`channel-mention:${chId}`))
      const bobListAfter = await asUser(bob.id, () => svc.listChannels())
      assert.equal(bobListAfter[0]!.unreadCount, 0)
      assert.equal(bobListAfter[0]!.mentionCount, 0)
      const detailAfterRead = await asUser(alice.id, () => svc.getChannelDetail(chId))
      assert.equal(detailAfterRead.members.find((m) => m.memberId === bob.id)?.lastReadSeq, m2.seq)
      assert.equal(detailAfterRead.members.find((m) => m.memberId === carol.id)?.lastReadSeq, 0)

      // 2. 上传图片附件并发送纯附件消息
      const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
      const att = await asUser(bob.id, () => svc.saveUpload(chId, { name: 'error.png', mime: 'image/png', data: pngBytes }))
      assert.equal(att.kind, 'image')
      assert.equal(att.size, pngBytes.byteLength)
      const loadedAtt = await asUser(alice.id, () => svc.readUpload(chId, att.id))
      assert.ok(loadedAtt)
      assert.equal(loadedAtt.mime, 'image/png')

      const m3 = (await asUser(bob.id, () => svc.sendMessage(chId, { text: '', attachments: [att] }))).message
      assert.equal(m3.attachments?.length, 1)
      assert.equal(m3.attachments?.[0]!.name, 'error.png')

      // 3. 消息编辑与撤回权限
      await assert.rejects(() => asUser(alice.id, () => svc.editMessage(chId, m3.id, '篡改')), /permission denied/)
      const edited = await asUser(alice.id, () => svc.editMessage(chId, m1.id, '你好 @Bob 已补充日志'))
      assert.equal(edited.text, '你好 @Bob 已补充日志')
      assert.ok((edited.editedAt ?? 0) > 0)

      // 普通成员 Carol 不能撤回 Bob 的消息，但群主 Alice 可以，发送者 Bob 也可以
      await assert.rejects(() => asUser(carol.id, () => svc.recallMessage(chId, m3.id)), /permission denied/)
      const recalled = await asUser(bob.id, () => svc.recallMessage(chId, m3.id))
      assert.equal(recalled.text, '')
      assert.ok((recalled.deletedAt ?? 0) > 0)
      assert.equal(recalled.attachments, undefined)
      await assert.rejects(() => asUser(bob.id, () => svc.editMessage(chId, m3.id, '再改')), /已撤回/)

      // 4. 游标分页（beforeSeq）
      const m4 = (await asUser(alice.id, () => svc.sendMessage(chId, { text: '第四条' }))).message
      const page1 = await asUser(alice.id, () => svc.listMessagesPage(chId, alice.id, 2))
      assert.equal(page1.messages.length, 2)
      assert.equal(page1.hasMore, true)
      assert.equal(page1.messages[1]!.id, m4.id)

      const page2 = await asUser(alice.id, () => svc.listMessagesPage(chId, alice.id, 2, page1.messages[0]!.seq))
      assert.equal(page2.messages.length, 2)
      assert.equal(page2.hasMore, false)
      assert.equal(page2.messages[0]!.id, m1.id)
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports emoji reactions, pin/save messages, cross-channel search, preferences (pin/mute), typing broadcast, and leaving channels', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-p1-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'P1 WS')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')

    const broadcasts: Array<{ type: string; payload: unknown }> = []
    const fakeCtx = {
      get: (key: string) => (key === 'account' ? { store } : undefined),
      account: { store },
      sessions: { peekSummary: () => null },
      tools: { schemas: () => [], invoke: async () => ({ ok: true }) },
      http: {
        broadcast: (type: string, payload: unknown) => broadcasts.push({ type, payload }),
        broadcastAccount: (_acc: string, type: string, payload: unknown) => broadcasts.push({ type, payload }),
      },
      effect: () => undefined,
    } as unknown as Context

    const svc = new ChannelService(
      fakeCtx,
      () => ({ chat: async () => ({ content: 'ok', toolCalls: [] }) }),
      { sqlDriver: wrapSqliteDriver(db) },
    )
    const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace(ws.id, fn))

    try {
      const ch = await asUser(alice.id, () => svc.createChannel({ name: '发布群', memberAccountIds: [bob.id] }))
      const chId = ch.channel.id
      const ch2 = await asUser(alice.id, () => svc.createChannel({ name: '私密群' })) // Bob 不在内

      const m1 = (await asUser(alice.id, () => svc.sendMessage(chId, { text: '版本 v2.1 上线检查清单' }))).message
      await asUser(alice.id, () => svc.sendMessage(ch2.channel.id, { text: '版本 v2.1 内部机密密码' }))

      // 1. Emoji Reactions 累加与切换
      const r1 = await asUser(alice.id, () => svc.toggleReaction(chId, m1.id, '👍'))
      assert.equal(r1.reactions.length, 1)
      assert.equal(r1.reactions[0]!.count, 1)
      const r2 = await asUser(bob.id, () => svc.toggleReaction(chId, m1.id, '👍'))
      assert.equal(r2.reactions[0]!.count, 2)
      assert.equal(r2.reactions[0]!.reactedByMe, true)
      const r3 = await asUser(bob.id, () => svc.toggleReaction(chId, m1.id, '👍'))
      assert.equal(r3.reactions[0]!.count, 1)

      // 2. 置顶消息与个人收藏
      const pinned = await asUser(bob.id, () => svc.togglePinMessage(chId, m1.id))
      assert.ok((pinned.pinnedAt ?? 0) > 0)
      assert.equal((await asUser(alice.id, () => svc.listPinnedMessages(chId))).length, 1)

      const saved = await asUser(bob.id, () => svc.toggleSaveMessage(chId, m1.id))
      assert.equal(saved.saved, true)
      assert.equal((await asUser(bob.id, () => svc.listSavedMessages())).length, 1)
      assert.equal((await asUser(alice.id, () => svc.listSavedMessages())).length, 0)

      // 3. 跨聊天搜索（权限隔离：Bob 搜不到不在其中的私密群消息）
      const bobHits = await asUser(bob.id, () => svc.searchMessages({ q: 'v2.1' }))
      assert.equal(bobHits.length, 1)
      assert.equal(bobHits[0]!.channelId, chId)
      const aliceHits = await asUser(alice.id, () => svc.searchMessages({ q: 'v2.1' }))
      assert.equal(aliceHits.length, 2)

      // 4. 偏好设置（置顶聊天、免打扰）与正在输入广播
      const pref = await asUser(bob.id, () => svc.updatePreferences(chId, { pinned: true, muted: true }))
      assert.equal(pref.pinned, true)
      assert.equal(pref.muted, true)

      broadcasts.length = 0
      await asUser(alice.id, () => svc.notifyTyping(chId))
      assert.ok(broadcasts.some((b) => b.type === 'channel/typing'))

      // 5. 退群：群主不能退群，普通成员 Bob 可以主动退群
      await assert.rejects(() => asUser(alice.id, () => svc.leaveChannel(chId)), /群主不能直接退群/)
      const left = await asUser(bob.id, () => svc.leaveChannel(chId))
      assert.equal(left.ok, true)
      assert.equal((await asUser(bob.id, () => svc.listChannels())).some((c) => c.id === chId), false)
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports Slack Threads (isolated from main feed, thread-focused Agent context) and AI channel summarization', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-p2-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'P2 WS')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')
    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await store.attachAsync(ws.id, '/agents', 'ag-thread', Date.now(), { accessMode: 'private' })
      }),
    )

    const capturedThreadPrompts: Array<{ system: string; users: string[] }> = []
    const fakeCtx = {
      get: (key: string) => (key === 'account' ? { store } : undefined),
      account: { store },
      sessions: {
        peekSummary: (id: string) => (id === 'ag-thread' ? { id, title: '架构助手', config: {} } : null),
      },
      tools: { schemas: () => [], invoke: async () => ({ ok: true }) },
      http: { broadcast: () => undefined, broadcastAccount: () => undefined },
      effect: () => undefined,
    } as unknown as Context

    const svc = new ChannelService(
      fakeCtx,
      () => ({
        chat: async (messages) => {
          const system = String(messages.find((m) => m.role === 'system')?.content ?? '')
          const users = messages.filter((m) => m.role === 'user').map((m) => String(m.content ?? ''))
          if (system.includes('聊天总结助手')) {
            return { content: '1. 核心结论：数据库分库方案已定。\n2. 待办：Bob 本周五完成压测。', toolCalls: [] }
          }
          capturedThreadPrompts.push({ system, users })
          return { content: '话题内回复：建议使用读写分离 + 连接池限流。', toolCalls: [] }
        },
      }),
      { sqlDriver: wrapSqliteDriver(db) },
    )
    const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace(ws.id, fn))

    try {
      const ch = await asUser(alice.id, () =>
        svc.createChannel({ name: '架构群', memberAccountIds: [bob.id], agentIds: ['ag-thread'] }),
      )
      const chId = ch.channel.id

      // 主聊天流两条独立消息
      const rootMsg = (await asUser(alice.id, () => svc.sendMessage(chId, { text: '讨论一下数据库分库方案' }))).message
      await asUser(bob.id, () => svc.sendMessage(chId, { text: '无关闲聊：中午吃什么？' }))

      // 在 rootMsg 下发起 Thread 回复并 @架构助手
      const tReply = (await asUser(bob.id, () =>
        svc.sendMessage(chId, { text: '@架构助手 读写分离怎么设计？', threadRootId: rootMsg.id }),
      )).message
      assert.equal(tReply.threadRootId, rootMsg.id)

      await waitFor(() => capturedThreadPrompts.length === 1)
      await waitFor(async () => (await asUser(alice.id, async () => (await svc.getThread(chId, rootMsg.id)).replies.length)) === 2)

      // 1. Thread 回复不会污染主信息流，但主信息流的 rootMsg 带上了 threadSummary
      const mainMessages = await asUser(alice.id, () => svc.listMessages(chId))
      assert.equal(mainMessages.length, 2)
      const hydratedRoot = mainMessages.find((m) => m.id === rootMsg.id)!
      assert.equal(hydratedRoot.threadSummary?.replyCount, 2)
      assert.ok(hydratedRoot.threadSummary?.participantNames.includes('Bob'))
      assert.ok(hydratedRoot.threadSummary?.participantNames.includes('架构助手'))

      // 2. Thread 内 @Agent 只聚焦根消息与串内回复，不包含主群无关闲聊，且回复直接落在同一个 Thread 里
      assert.ok(capturedThreadPrompts[0]!.system.includes('讨论串（Thread）'))
      assert.ok(capturedThreadPrompts[0]!.users.some((u) => u.includes('数据库分库方案')))
      assert.equal(capturedThreadPrompts[0]!.users.some((u) => u.includes('中午吃什么')), false)

      const thread = await asUser(alice.id, () => svc.getThread(chId, rootMsg.id))
      assert.equal(thread.replies.length, 2)
      assert.equal(thread.replies[1]!.senderType, 'agent')
      assert.equal(thread.replies[1]!.threadRootId, rootMsg.id)

      // 2.5 侧边栏摘要自动附带活跃子讨论串列表（供左侧展开/收起二级节点）
      const listed = await asUser(alice.id, () => svc.listChannels())
      const summaryThreads = listed.find((c) => c.id === chId)?.threads ?? []
      assert.equal(summaryThreads.length, 1)
      assert.equal(summaryThreads[0]!.rootId, rootMsg.id)
      assert.equal(summaryThreads[0]!.replyCount, 2)
      assert.ok(summaryThreads[0]!.title.includes('数据库分库方案'))

      // 3. AI 总结聊天要点
      const summarized = await asUser(alice.id, () => svc.summarizeChannel(chId))
      assert.ok(summarized.messageCount >= 4)
      assert.ok(summarized.summary.includes('数据库分库方案'))
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('upgrades legacy channel tables missing thread_root_id and new columns before creating indexes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-legacy-upgrade-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    // 模拟旧版存量数据库：channel_messages 缺少 thread_root_id/attachments_json/pinned_at 等新列
    db.exec(`
      DROP TABLE IF EXISTS channel_message_reactions;
      DROP TABLE IF EXISTS channel_saved_messages;
      DROP TABLE IF EXISTS channel_messages;
      DROP TABLE IF EXISTS channel_members;
      DROP TABLE IF EXISTS channels;
      CREATE TABLE channels (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        topic TEXT NOT NULL DEFAULT '',
        access_mode TEXT NOT NULL DEFAULT 'private',
        created_by TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE channel_members (
        channel_id TEXT NOT NULL,
        member_type TEXT NOT NULL,
        member_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        added_by TEXT NOT NULL DEFAULT '',
        added_at INTEGER NOT NULL,
        PRIMARY KEY (channel_id, member_type, member_id)
      );
      CREATE TABLE channel_messages (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        sender_type TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        reply_to_id TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL DEFAULT '',
        mentions_json TEXT NOT NULL DEFAULT '[]',
        trace_id TEXT NOT NULL DEFAULT '',
        ephemeral_to TEXT NOT NULL DEFAULT '',
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
    `)
    ensureChannelsSchema(db)
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Legacy WS')
    const fakeCtx = {
      get: (key: string) => (key === 'account' ? { store } : undefined),
      account: { store },
      sessions: { peekSummary: () => null },
      tools: { schemas: () => [], invoke: async () => ({ ok: true }) },
      http: { broadcast: () => undefined, broadcastAccount: () => undefined },
      effect: () => undefined,
    } as unknown as Context
    const svc = new ChannelService(
      fakeCtx,
      () => ({ chat: async () => ({ content: 'ok', toolCalls: [] }) }),
      { sqlDriver: wrapSqliteDriver(db) },
    )
    const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace(ws.id, fn))
    try {
      const created = await asUser(alice.id, () => svc.createChannel({ name: '升级后的新聊天' }))
      assert.equal(created.channel.name, '升级后的新聊天')
      const m1 = (await asUser(alice.id, () => svc.sendMessage(created.channel.id, { text: '首条消息' }))).message
      const reply = (await asUser(alice.id, () =>
        svc.sendMessage(created.channel.id, { text: '讨论串回复', threadRootId: m1.id }),
      )).message
      assert.equal(reply.threadRootId, m1.id)
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports personal channel hide/auto-unhide, per-user thread follow/unfollow, auto-follow rules, and recall cleanup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-follow-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
    const carol = await store.registerAsync('Carol', Date.now(), 'pass123456', 'carol@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Follow WS')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'carol@example.com')

    const fakeCtx = {
      get: (key: string) => (key === 'account' ? { store } : undefined),
      account: { store },
      sessions: { peekSummary: () => null },
      tools: { schemas: () => [], invoke: async () => ({ ok: true }) },
      http: { broadcast: () => undefined, broadcastAccount: () => undefined },
      effect: () => undefined,
    } as unknown as Context

    const svc = new ChannelService(
      fakeCtx,
      () => ({ chat: async () => ({ content: 'ok', toolCalls: [] }) }),
      { sqlDriver: wrapSqliteDriver(db) },
    )
    const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace(ws.id, fn))

    try {
      // 1. 1v1 私聊隐藏仅影响自己，不影响对方；对方发新消息或重新打开私聊自动浮现
      const dm = await asUser(alice.id, () => svc.openOrCreateDm(bob.id))
      await asUser(alice.id, () => svc.sendMessage(dm.channel.id, { text: '先同步个事' }))
      const hiddenDm = await asUser(alice.id, () => svc.updatePreferences(dm.channel.id, { hidden: true }))
      assert.equal(hiddenDm.hidden, true)
      assert.equal((await asUser(alice.id, () => svc.listChannels())).some((c) => c.id === dm.channel.id), false)
      assert.equal((await asUser(bob.id, () => svc.listChannels())).some((c) => c.id === dm.channel.id), true)

      // 对方发新消息后自动浮现回 Alice 的侧边栏，且历史消息完整保留
      await asUser(bob.id, () => svc.sendMessage(dm.channel.id, { text: '收到啦' }))
      assert.equal((await asUser(alice.id, () => svc.listChannels())).some((c) => c.id === dm.channel.id), true)
      assert.equal((await asUser(alice.id, () => svc.listMessages(dm.channel.id))).length, 2)

      // 再次隐藏后通过 openOrCreateDm 重开也能自动浮现
      await asUser(alice.id, () => svc.updatePreferences(dm.channel.id, { hidden: true }))
      assert.equal((await asUser(alice.id, () => svc.listChannels())).some((c) => c.id === dm.channel.id), false)
      await asUser(alice.id, () => svc.openOrCreateDm(bob.id))
      assert.equal((await asUser(alice.id, () => svc.listChannels())).some((c) => c.id === dm.channel.id), true)

      // 2. 多人聊天子讨论串：只有已 Follow 的用户才在侧边栏展示
      const ch = await asUser(alice.id, () =>
        svc.createChannel({ name: '产品评审', memberAccountIds: [bob.id, carol.id] }),
      )
      const chId = ch.channel.id
      const rootMsg = (await asUser(alice.id, () => svc.sendMessage(chId, { text: '讨论一下侧边栏交互' }))).message
      const r1 = (await asUser(bob.id, () => svc.sendMessage(chId, { text: '我建议按 Follow 展示', threadRootId: rootMsg.id }))).message

      // Alice（根消息作者）与 Bob（回复者）自动 Follow，Carol（未参与）不显示
      assert.equal(await asUser(alice.id, async () => (await svc.listChannels()).find((c) => c.id === chId)?.threads?.length ?? 0), 1)
      assert.equal(await asUser(bob.id, async () => (await svc.listChannels()).find((c) => c.id === chId)?.threads?.length ?? 0), 1)
      assert.equal(await asUser(carol.id, async () => (await svc.listChannels()).find((c) => c.id === chId)?.threads?.length ?? 0), 0)
      assert.equal(await asUser(carol.id, async () => (await svc.getThread(chId, rootMsg.id)).following), false)

      // Alice 手动取消关注 → 从 Alice 侧栏消失；Bob 再发普通回复不会打扰重新拉回
      const unfollowed = await asUser(alice.id, () => svc.setThreadFollow(chId, rootMsg.id, false))
      assert.equal(unfollowed.following, false)
      assert.equal(await asUser(alice.id, async () => (await svc.listChannels()).find((c) => c.id === chId)?.threads?.length ?? 0), 0)
      const r2 = (await asUser(bob.id, () => svc.sendMessage(chId, { text: '再补充一点细节', threadRootId: rootMsg.id }))).message
      assert.equal(await asUser(alice.id, async () => (await svc.listChannels()).find((c) => c.id === chId)?.threads?.length ?? 0), 0)

      // Bob 在串内显式 @Alice → 重新自动 Follow，避免漏掉呼唤
      const r3 = (await asUser(bob.id, () =>
        svc.sendMessage(chId, {
          text: '@Alice 看下这个方案',
          threadRootId: rootMsg.id,
          mentions: [{ kind: 'account', id: alice.id, label: 'Alice' }],
        }),
      )).message
      assert.equal(await asUser(alice.id, async () => (await svc.listChannels()).find((c) => c.id === chId)?.threads?.length ?? 0), 1)

      // Carol 主动点击关注 → 立刻出现在 Carol 侧栏
      await asUser(carol.id, () => svc.setThreadFollow(chId, rootMsg.id, true))
      assert.equal(await asUser(carol.id, async () => (await svc.listChannels()).find((c) => c.id === chId)?.threads?.length ?? 0), 1)

      // 撤回串内全部回复 → 有效回复归零，自动从所有人侧栏消失
      await asUser(bob.id, () => svc.recallMessage(chId, r1.id))
      await asUser(bob.id, () => svc.recallMessage(chId, r2.id))
      await asUser(bob.id, () => svc.recallMessage(chId, r3.id))
      assert.equal(await asUser(alice.id, async () => (await svc.listChannels()).find((c) => c.id === chId)?.threads?.length ?? 0), 0)
      assert.equal(await asUser(carol.id, async () => (await svc.listChannels()).find((c) => c.id === chId)?.threads?.length ?? 0), 0)

      // 3. 1v1 私聊禁止硬加第 3 位人类成员；群内普通成员也能拉入其他空间成员
      await assert.rejects(() => asUser(alice.id, () => svc.addMember(dm.channel.id, 'account', carol.id)), /1v1 私聊不支持添加新成员/)
      const soloCh = await asUser(alice.id, () => svc.createChannel({ name: '邀请测试群', memberAccountIds: [bob.id] }))
      const invitedMembers = await asUser(bob.id, () => svc.addMember(soloCh.channel.id, 'account', carol.id))
      assert.equal(invitedMembers.some((m) => m.memberType === 'account' && m.memberId === carol.id), true)
      assert.equal((await asUser(carol.id, () => svc.listChannels())).some((c) => c.id === soloCh.channel.id), true)
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports incoming channel webhooks: CRUD, token rotation, payload formats, auto-trigger agent, and permissions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-ch-wh-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
    const carol = await store.registerAsync('Carol', Date.now(), 'pass123456', 'carol@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Webhook WS')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'carol@example.com')

    const sessionsMap = new Map<string, { id: string; title: string; createdBy: string }>([
      ['ag-ops', { id: 'ag-ops', title: '运维助手', createdBy: alice.id }],
    ])
    const llmCalls: Array<{ agentId: string; userText: string }> = []
    const fakeCtx = {
      get: (key: string) => (key === 'account' ? { store } : undefined),
      account: { store },
      sessions: {
        peekSummary: (id: string) => {
          const s = sessionsMap.get(id)
          return s ? { id: s.id, title: s.title, createdBy: s.createdBy } : null
        },
        get: (id: string) => {
          const s = sessionsMap.get(id)
          return s ? { id: s.id, title: s.title, createdBy: s.createdBy, events: [] } : null
        },
      },
      tools: { schemas: () => [], invoke: async () => ({ ok: true }) },
      http: { broadcast: () => undefined, broadcastAccount: () => undefined },
      effect: () => undefined,
    } as unknown as Context

    const svc = new ChannelService(
      fakeCtx,
      (agentId) => ({
        chat: async (messages) => {
          const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? ''
          llmCalls.push({ agentId, userText: String(lastUser) })
          return { content: '已收到告警，正在排查根因。', toolCalls: [] }
        },
      }),
      { sqlDriver: wrapSqliteDriver(db) },
    )
    const asUser = <T,>(uid: string, fn: () => T) => runWithAccount(uid, () => runWithRequestWorkspace(ws.id, fn))

    try {
      const dm = await asUser(alice.id, () => svc.openOrCreateDm(bob.id))
      await assert.rejects(() => asUser(alice.id, () => svc.createWebhook(dm.channel.id, { name: 'GitHub' })), /私聊暂不支持创建 Webhook/)

      const created = await asUser(alice.id, () =>
        svc.createChannel({ name: '监控告警群', memberAccountIds: [bob.id, carol.id], agentIds: ['ag-ops'] }),
      )
      const chId = created.channel.id

      // 1. Bob（普通成员）创建自己的 Webhook，仅 Bob 与群主 Alice 可见密钥，Carol（非管理员）仅透明可见名称且无密钥
      const wh = await asUser(bob.id, () => svc.createWebhook(chId, { name: 'Sentry 告警', autoTriggerAgentId: 'ag-ops' }))
      assert.equal(wh.name, 'Sentry 告警')
      assert.equal(wh.enabled, true)
      assert.ok(wh.token.startsWith('wh_'))
      assert.ok(wh.url.includes(wh.token))
      assert.equal(wh.autoTriggerAgentId, 'ag-ops')
      assert.equal(wh.canManage, true)

      const carolView = (await asUser(carol.id, () => svc.listWebhooks(chId)))[0]!
      assert.equal(carolView.name, 'Sentry 告警')
      assert.equal(carolView.canManage, false)
      assert.equal(carolView.token, '')
      assert.equal(carolView.url, '')
      await assert.rejects(() => asUser(carol.id, () => svc.deleteWebhook(chId, wh.id)), /permission denied/)

      const aliceView = (await asUser(alice.id, () => svc.listWebhooks(chId)))[0]!
      assert.equal(aliceView.canManage, true)
      assert.equal(aliceView.token, wh.token)

      // Webhook 不进入群成员列表（不可被 @）
      const members = await asUser(alice.id, () => svc.listMembers(chId))
      assert.equal(members.some((m) => m.memberId === wh.id), false)

      // 2. 免登录通过公开 token 推送消息（兼容 Slack text / Discord content + username / title）
      const delivered = await svc.receiveWebhookByToken(wh.token, {
        title: 'API 502 突增',
        content: '边缘节点响应超时',
        username: 'Sentry Prod',
      })
      assert.equal(delivered.ok, true)
      assert.equal(delivered.message.senderType, 'webhook')
      assert.equal(delivered.message.senderName, 'Sentry Prod')
      assert.ok(delivered.message.text.includes('**API 502 突增**'))
      assert.ok(delivered.message.text.includes('边缘节点响应超时'))
      assert.equal(delivered.triggeredRunIds.length, 1)

      // 等待自动唤醒的 Agent 跑完并写回消息
      const deadline = Date.now() + 3000
      while (Date.now() < deadline && llmCalls.length === 0) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(llmCalls.length, 1)
      assert.equal(llmCalls[0]!.agentId, 'ag-ops')
      assert.ok(llmCalls[0]!.userText.includes('Webhook · Sentry Prod'))

      // lastUsedAt 已更新，且支持原始 JSON 载荷兜底
      assert.ok((await asUser(bob.id, () => svc.listWebhooks(chId)))[0]!.lastUsedAt > 0)
      const rawDelivered = await svc.receiveWebhookByToken(wh.token, { rawBody: { event: 'deploy.succeeded', env: 'prod' } })
      assert.ok(rawDelivered.message.text.includes('deploy.succeeded'))

      // 3. 一键测试推送
      const tested = await asUser(bob.id, () => svc.testWebhook(chId, wh.id))
      assert.equal(tested.message.senderType, 'webhook')
      assert.ok(tested.message.text.includes('连通性测试'))

      // 4. 停用后拒收；重新启用并重置密钥后旧密钥失效、新密钥可用
      await asUser(alice.id, () => svc.updateWebhook(chId, wh.id, { enabled: false }))
      await assert.rejects(() => svc.receiveWebhookByToken(wh.token, { text: 'should fail' }), /已停用/)
      await asUser(alice.id, () => svc.updateWebhook(chId, wh.id, { enabled: true }))
      const rotated = await asUser(alice.id, () => svc.rotateWebhookToken(chId, wh.id))
      assert.notEqual(rotated.token, wh.token)
      await assert.rejects(() => svc.receiveWebhookByToken(wh.token, { text: 'old token' }), /无效的 Webhook/)
      const afterRotate = await svc.receiveWebhookByToken(rotated.token, { text: '新密钥可用' })
      assert.equal(afterRotate.message.text, '新密钥可用')

      // 5. 移除被绑定的 Agent 自动清理 autoTriggerAgentId；删除 Webhook 后失效
      await asUser(alice.id, () => svc.removeMember(chId, 'agent', 'ag-ops'))
      assert.equal((await asUser(alice.id, () => svc.listWebhooks(chId)))[0]!.autoTriggerAgentId, undefined)
      await asUser(bob.id, () => svc.deleteWebhook(chId, wh.id))
      assert.equal((await asUser(alice.id, () => svc.listWebhooks(chId))).length, 0)
      await assert.rejects(() => svc.receiveWebhookByToken(rotated.token, { text: 'deleted' }), /无效的 Webhook/)
      await new Promise((r) => setTimeout(r, 30))
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports announcement mode permissions (admin-only top-level posts, member thread replies) and forum mode posts/status/agent-in-thread', async () => {
    const llmCalls: Array<{ agentId: string; userText: string }> = []
    const env = await makeFakeEnv({
      agents: [{ id: 'ag-helper', title: '架构助手', ownerAccountId: '' }],
      llm: (agentId) => ({
        chat: async (messages) => {
          const userText = messages.filter((m) => m.role === 'user').map((m) => String(m.content)).join('\n')
          llmCalls.push({ agentId, userText })
          return { content: '我已在帖子讨论串内回复', toolCalls: [] }
        },
      }),
    })
    const { alice, bob, carol, ws, store, service: svc, asUser } = env
    await asUser(alice.id, () => store.attachAsync(ws.id, '/agents', 'ag-helper', Date.now(), { accessMode: 'private' }))
    ;(svc as any).ctx.sessions = {
      peekSummary: (id: string) =>
        id === 'ag-helper' ? { id: 'ag-helper', title: '架构助手', config: { systemPrompt: '' } } : null,
    }

    try {
      // 1. 公告频道：群主可发顶层公告，普通成员禁止发顶层消息，但允许在公告下发 Thread 回复与表情回应
      const ann = await asUser(alice.id, () =>
        svc.createChannel({
          name: '产品发版公告',
          kind: 'announcement',
          accessMode: 'workspace',
          memberAccountIds: [bob.id, carol.id],
        }),
      )
      assert.equal(ann.channel.kind, 'announcement')
      assert.equal(ann.channel.canPost, true)

      const bobAnnDetail = await asUser(bob.id, () => svc.getChannelDetail(ann.channel.id))
      assert.equal(bobAnnDetail.channel.kind, 'announcement')
      assert.equal(bobAnnDetail.channel.canPost, false)

      const annPost = await asUser(alice.id, () => svc.sendMessage(ann.channel.id, { text: 'v2.5 正式发布！' }))
      assert.equal(annPost.message.text, 'v2.5 正式发布！')

      await assert.rejects(
        () => asUser(bob.id, () => svc.sendMessage(ann.channel.id, { text: '普通成员尝试直接发公告' })),
        /permission denied.*公告频道仅群主或管理员可发布公告/,
      )

      const bobReply = await asUser(bob.id, () =>
        svc.sendMessage(ann.channel.id, {
          text: '收到，请问移动端什么时候同步？',
          threadRootId: annPost.message.id,
        }),
      )
      assert.equal(bobReply.message.threadRootId, annPost.message.id)
      const reaction = await asUser(bob.id, () => svc.toggleReaction(ann.channel.id, annPost.message.id, '🎉'))
      assert.equal(reaction.reactions[0]?.emoji, '🎉')

      // 2. 论坛频道：发帖写入结构化标题/标签/状态；发帖时 @Agent 自动把回复落入该帖子讨论串，不生成新帖子
      const forum = await asUser(alice.id, () =>
        svc.createChannel({
          name: '技术方案讨论',
          kind: 'forum',
          accessMode: 'workspace',
          forumTags: ['架构', '性能'],
          memberAccountIds: [bob.id, carol.id],
          agentIds: ['ag-helper'],
        }),
      )
      assert.equal(forum.channel.kind, 'forum')
      assert.deepEqual(forum.channel.forumTags, ['架构', '性能'])

      const createdPost = await asUser(bob.id, () =>
        svc.sendMessage(forum.channel.id, {
          postTitle: '首屏加载耗时优化方案',
          postTags: ['性能', '架构'],
          text: '建议做按需拆包， @架构助手 怎么看？',
        }),
      )
      assert.equal(createdPost.message.meta?.postTitle, '首屏加载耗时优化方案')
      assert.deepEqual(createdPost.message.meta?.postTags, ['性能', '架构'])
      assert.equal(createdPost.message.meta?.postStatus, 'open')
      assert.equal(createdPost.triggeredRunIds.length, 1)

      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        const th = await asUser(bob.id, () => svc.getThread(forum.channel.id, createdPost.message.id))
        if (th.replies.length > 0) break
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(llmCalls.length, 1)
      assert.ok(llmCalls[0]!.userText.includes('【帖子：首屏加载耗时优化方案】'))

      // 顶层帖子依然只有 1 篇，Agent 回复落在帖子 Thread 下
      const forumTopMsgs = await asUser(bob.id, () => svc.listMessages(forum.channel.id))
      assert.equal(forumTopMsgs.length, 1)
      assert.equal(forumTopMsgs[0]!.threadSummary?.replyCount, 1)
      const threadPayload = await asUser(bob.id, () => svc.getThread(forum.channel.id, createdPost.message.id))
      assert.equal(threadPayload.replies[0]?.senderType, 'agent')
      assert.equal(threadPayload.replies[0]?.threadRootId, createdPost.message.id)

      // 侧边栏子讨论串优先展示帖子标题
      const bobSummary = (await asUser(bob.id, () => svc.getChannelDetail(forum.channel.id))).channel
      assert.equal(bobSummary.threads?.[0]?.title, '首屏加载耗时优化方案')

      // 3. 帖子状态更新与权限控制：非作者普通成员不可改，作者/管理员可标为已解决/关闭；关闭后禁止新回复
      await assert.rejects(
        () => asUser(carol.id, () => svc.updateForumPost(forum.channel.id, createdPost.message.id, { postStatus: 'resolved' })),
        /permission denied/,
      )
      const resolvedPost = await asUser(bob.id, () =>
        svc.updateForumPost(forum.channel.id, createdPost.message.id, { postStatus: 'resolved', postTags: ['性能'] }),
      )
      assert.equal(resolvedPost.meta?.postStatus, 'resolved')
      assert.deepEqual(resolvedPost.meta?.postTags, ['性能'])

      const closedPost = await asUser(alice.id, () =>
        svc.updateForumPost(forum.channel.id, createdPost.message.id, { postStatus: 'closed' }),
      )
      assert.equal(closedPost.meta?.postStatus, 'closed')
      await assert.rejects(
        () =>
          asUser(bob.id, () =>
            svc.sendMessage(forum.channel.id, { text: '已关闭后尝试回复', threadRootId: createdPost.message.id }),
          ),
        /已关闭/,
      )

      // 4. 群主可在不同频道模式间无缝切换（底层数据保留），但私聊不支持切换
      const switched = await asUser(alice.id, () => svc.updateChannel(ann.channel.id, { kind: 'forum' }))
      assert.equal(switched.kind, 'forum')
      const dm = await asUser(alice.id, () => svc.openOrCreateDm(bob.id))
      await assert.rejects(() => asUser(alice.id, () => svc.updateChannel(dm.channel.id, { kind: 'announcement' })), /私聊不支持切换/)
    } finally {
      env.cleanup()
    }
  })

  it('batch-imports members and own agents statically via addMembers, skipping existing and forbidden entries with a single broadcast', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-batch-add-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
    const carol = await store.registerAsync('Carol', Date.now(), 'pass123456', 'carol@example.com')
    const outsider = await store.registerAsync('Outsider', Date.now(), 'pass123456', 'outsider@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Batch WS')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'carol@example.com')

    const agents = new Map([
      ['ag-a1', { id: 'ag-a1', title: 'Alice研究', ownerAccountId: alice.id }],
      ['ag-a2', { id: 'ag-a2', title: 'Alice写作', ownerAccountId: alice.id }],
      ['ag-bob', { id: 'ag-bob', title: 'Bob私人助手', ownerAccountId: bob.id }],
    ])
    for (const a of agents.values()) {
      await runWithAccount(a.ownerAccountId, () =>
        runWithRequestWorkspace(ws.id, () => store.attachAsync(ws.id, '/agents', a.id, Date.now(), { accessMode: 'private' })),
      )
    }

    const broadcasts: Array<{ accountId: string; type: string; payload: unknown }> = []
    const sessionsStub = {
      peekSummary: (id: string) => {
        const hit = agents.get(id)
        return hit ? { id: hit.id, title: hit.title, config: {} } : null
      },
    }
    const httpStub = {
      broadcast: (type: string, payload: unknown) => broadcasts.push({ accountId: '*', type, payload }),
      broadcastAccount: (accountId: string, type: string, payload: unknown) =>
        broadcasts.push({ accountId, type, payload }),
    }
    const fakeCtx = {
      get: (key: string) => {
        if (key === 'account') return { store }
        if (key === 'sessions') return sessionsStub
        if (key === 'http') return httpStub
        return undefined
      },
      account: { store },
      sessions: sessionsStub,
      tools: { schemas: () => [], invoke: async () => ({ ok: true }) },
      http: httpStub,
      effect: () => undefined,
    } as unknown as Context

    const svc = new ChannelService(fakeCtx, () => ({ chat: async () => ({ content: '', toolCalls: [] }) }), { sqlDriver: wrapSqliteDriver(db) })
    const asUser = <T,>(uid: string, fn: () => T) => runWithAccount(uid, () => runWithRequestWorkspace(ws.id, fn))

    try {
      const created = await asUser(alice.id, () =>
        svc.createChannel({ name: '批量导入测试群', memberAccountIds: [bob.id], agentIds: ['ag-a1'] }),
      )
      const chId = created.channel.id
      broadcasts.length = 0

      // 批量静态导入人类成员：bob 已在群内跳过，outsider 非本空间成员跳过，carol 正常导入
      const humanRes = await asUser(alice.id, () =>
        svc.addMembers(chId, 'account', [bob.id, carol.id, carol.id, outsider.id]),
      )
      assert.deepEqual(humanRes.addedIds, [carol.id])
      assert.deepEqual(humanRes.skippedExistingIds, [bob.id])
      assert.deepEqual(humanRes.skippedForbiddenIds, [outsider.id])
      const humanBroadcastAccounts = new Set(
        broadcasts.filter((b) => b.type === 'channel/members').map((b) => b.accountId),
      )
      assert.equal(humanBroadcastAccounts.size, 3)
      assert.equal(broadcasts.filter((b) => b.type === 'channel/members').length, 3)

      // 批量静态导入 Agent：ag-a1 已在群内跳过，ag-bob 他人归属跳过，ag-a2 正常导入
      broadcasts.length = 0
      const agentRes = await asUser(alice.id, () =>
        svc.addMembers(chId, 'agent', ['ag-a1', 'ag-a2', 'ag-bob']),
      )
      assert.deepEqual(agentRes.addedIds, ['ag-a2'])
      assert.deepEqual(agentRes.skippedExistingIds, ['ag-a1'])
      assert.deepEqual(agentRes.skippedForbiddenIds, ['ag-bob'])
      assert.ok(agentRes.members.some((m) => m.memberType === 'agent' && m.memberId === 'ag-a2'))
      assert.equal(agentRes.members.some((m) => m.memberType === 'agent' && m.memberId === 'ag-bob'), false)

      // 1v1 私聊拒绝批量导入人类成员
      const dm = await asUser(alice.id, () => svc.openOrCreateDm(bob.id))
      await assert.rejects(() => asUser(alice.id, () => svc.addMembers(dm.channel.id, 'account', [carol.id])), /1v1 私聊/)
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('aligns channel shareScope (personal/shared/workspace), external/guest isolation, private-channel admin boundary, and viewer read-only rules with AuthorizationService', async () => {
    const env = await makeFakeEnv({
      agents: [{ id: 'ag-solo', title: '个人助手', ownerAccountId: '' }],
    })
    const { alice, bob, carol, ws, store, db, service: svc, asUser } = env
    await asUser(alice.id, () => store.attachAsync(ws.id, '/agents', 'ag-solo', Date.now(), { accessMode: 'private' }))
    const ext = await store.registerAsync('ExtUser', Date.now(), 'pass123456', 'ext@example.com')
    const guest = await store.registerAsync('GuestUser', Date.now(), 'pass123456', 'guest@example.com')
    const viewer = await store.registerAsync('ViewerUser', Date.now(), 'pass123456', 'viewer@example.com')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'ext@example.com')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'guest@example.com')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'viewer@example.com')
    db.prepare(`UPDATE workspace_members SET member_kind = 'external' WHERE workspace_id = ? AND account_id = ?`).run(ws.id, ext.id)
    db.prepare(`UPDATE workspace_members SET member_kind = 'guest' WHERE workspace_id = ? AND account_id = ?`).run(ws.id, guest.id)
    db.prepare(`UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = ? AND account_id = ?`).run(ws.id, viewer.id)

    try {
      // 1. shareScope 自动计算：仅自己+自己 Agent -> personal；拉入他人 -> shared；移出他人 -> 回到 personal；切换空间全员 -> workspace
      const solo = await asUser(alice.id, () =>
        svc.createChannel({ name: '我的多Agent工作群', accessMode: 'private', agentIds: ['ag-solo'] }),
      )
      assert.equal(solo.channel.shareScope, 'personal')
      assert.equal(solo.channel.canChangeAccessMode, true)

      await asUser(alice.id, () => svc.addMember(solo.channel.id, 'account', bob.id))
      assert.equal((await asUser(alice.id, () => svc.getChannelDetail(solo.channel.id))).channel.shareScope, 'shared')

      await asUser(alice.id, () => svc.removeMember(solo.channel.id, 'account', bob.id))
      assert.equal((await asUser(alice.id, () => svc.getChannelDetail(solo.channel.id))).channel.shareScope, 'personal')

      const wsWide = await asUser(alice.id, () => svc.updateChannel(solo.channel.id, { accessMode: 'workspace' }))
      assert.equal(wsWide.shareScope, 'workspace')

      // 2. 空间全员频道严格仅对内部成员可见：carol(member) 可见，ext(external) 与 guest(guest) 不可见，除非显式受邀
      assert.ok((await asUser(carol.id, () => svc.listChannels())).some((c) => c.id === solo.channel.id))
      assert.equal((await asUser(ext.id, () => svc.listChannels())).some((c) => c.id === solo.channel.id), false)
      assert.equal((await asUser(guest.id, () => svc.listChannels())).some((c) => c.id === solo.channel.id), false)
      await assert.rejects(() => asUser(ext.id, () => svc.getChannelDetail(solo.channel.id)), /unknown channel/)

      // 外部协作者与访客不得创建或切换为「空间全员」
      await assert.rejects(
        () => asUser(ext.id, () => svc.createChannel({ name: '外部试图公开', accessMode: 'workspace' })),
        /permission denied.*内部成员/,
      )
      const extPrivate = await asUser(ext.id, () => svc.createChannel({ name: '外部定向群', accessMode: 'private' }))
      assert.equal(extPrivate.channel.canChangeAccessMode, false)
      await assert.rejects(
        () => asUser(ext.id, () => svc.updateChannel(extPrivate.channel.id, { accessMode: 'workspace' })),
        /permission denied.*内部成员/,
      )

      // 显式邀请外部协作者进入空间频道后，外部协作者可见并可参与
      await asUser(alice.id, () => svc.addMember(solo.channel.id, 'account', ext.id))
      assert.ok((await asUser(ext.id, () => svc.listChannels())).some((c) => c.id === solo.channel.id))

      // 3. 非空间全员（仅受邀）频道不让空间管理员越权接管；切换为空间全员后空间管理员才继承管理权
      const bobShared = await asUser(bob.id, () =>
        svc.createChannel({ name: 'Bob 的定向群', accessMode: 'private', memberAccountIds: [alice.id] }),
      )
      assert.equal(bobShared.channel.shareScope, 'shared')
      const aliceInBobShared = await asUser(alice.id, () => svc.getChannelDetail(bobShared.channel.id))
      assert.equal(aliceInBobShared.channel.canManage, false)
      assert.equal(aliceInBobShared.canManageMembers, false)
      await assert.rejects(
        () => asUser(alice.id, () => svc.updateChannel(bobShared.channel.id, { name: '强行改名' })),
        /permission denied/,
      )

      await asUser(bob.id, () => svc.updateChannel(bobShared.channel.id, { accessMode: 'workspace' }))
      const aliceAfterWs = await asUser(alice.id, () => svc.getChannelDetail(bobShared.channel.id))
      assert.equal(aliceAfterWs.channel.canManage, true)

      // 4. 空间只读角色（viewer / guest）不可新建频道、不可发言，但可读取可见频道
      await assert.rejects(() => asUser(viewer.id, () => svc.createChannel({ name: 'viewer尝试建群' })), /permission denied.*只读/)
      await assert.rejects(() => asUser(guest.id, () => svc.createChannel({ name: 'guest尝试建群' })), /permission denied.*只读/)
      const viewerDetail = await asUser(viewer.id, () => svc.getChannelDetail(solo.channel.id))
      assert.equal(viewerDetail.channel.canPost, false)
      await assert.rejects(
        () => asUser(viewer.id, () => svc.sendMessage(solo.channel.id, { text: 'viewer 发言' })),
        /permission denied.*只读/,
      )
      await asUser(alice.id, () => svc.addMember(solo.channel.id, 'account', guest.id))
      assert.equal((await asUser(guest.id, () => svc.getChannelDetail(solo.channel.id))).channel.canPost, false)
      await assert.rejects(
        () => asUser(guest.id, () => svc.sendMessage(solo.channel.id, { text: 'guest 发言' })),
        /permission denied.*只读/,
      )
    } finally {
      env.cleanup()
    }
  })

  it('dynamically syncs record_grants bound to a channel when members join, leave, are removed, or channel is disbanded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-dyn-authz-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
    const carol = await store.registerAsync('Carol', Date.now(), 'pass123456', 'carol@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Dyn Authz WS')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'carol@example.com')

    const fakeCtx = {
      get: (key: string) => (key === 'account' ? { store } : undefined),
      account: { store },
      sessions: { peekSummary: () => null },
      tools: { schemas: () => [], invoke: async () => ({ ok: true }) },
      http: { broadcast: () => undefined, broadcastAccount: () => undefined },
      effect: () => undefined,
    } as unknown as Context

    const svc = new ChannelService(
      fakeCtx,
      () => ({ chat: async () => ({ content: 'ok', toolCalls: [] }) }),
      { sqlDriver: wrapSqliteDriver(db) },
    )
    const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace(ws.id, fn))

    try {
      const grp = await asUser(alice.id, () => svc.createChannel({ name: '产品核心群', memberAccountIds: [bob.id] }))
      const chId = grp.channel.id
      const resRef = { type: 'record' as const, workspaceId: ws.id, collection: '/pages', recordId: 'p-secret' }
      await store.authorization.attachAsync({ type: 'account', accountId: alice.id, workspaceId: ws.id }, resRef, { accessMode: 'private' })

      // 批量授权给该聊天组
      const res = await asUser(alice.id, () =>
        store.batchUpdateRecordPermissionsAsync(alice.id, {
          collection: '/pages',
          recordIds: ['p-secret'],
          mode: 'grant',
          role: 'editor',
          subjects: [{ subjectType: 'channel', subjectId: chId }],
        }),
      )
      assert.equal(res.updatedCount, 1)

      // Bob 在群内 → 立刻拥有编辑权；Carol 不在群内 → 无权
      const bobRead1 = await store.authorization.authorizeAsync({ type: 'account', accountId: bob.id, workspaceId: ws.id }, 'resource:update', resRef)
      assert.equal(bobRead1.allowed, true)
      if (bobRead1.allowed) assert.equal(bobRead1.source, 'channel-grant')
      assert.equal(
        (await store.authorization.authorizeAsync({ type: 'account', accountId: carol.id, workspaceId: ws.id }, 'resource:read', resRef)).allowed,
        false,
      )

      // Bob 主动退群 → 权限立即失效
      await asUser(bob.id, () => svc.leaveChannel(chId))
      assert.equal(
        (await store.authorization.authorizeAsync({ type: 'account', accountId: bob.id, workspaceId: ws.id }, 'resource:read', resRef)).allowed,
        false,
      )

      // Carol 入群 → 立刻获得权限；被移出群 → 权限立即失效
      await asUser(alice.id, () => svc.addMember(chId, 'account', carol.id))
      assert.equal(
        (await store.authorization.authorizeAsync({ type: 'account', accountId: carol.id, workspaceId: ws.id }, 'resource:update', resRef)).allowed,
        true,
      )
      await asUser(alice.id, () => svc.removeMember(chId, 'account', carol.id))
      assert.equal(
        (await store.authorization.authorizeAsync({ type: 'account', accountId: carol.id, workspaceId: ws.id }, 'resource:read', resRef)).allowed,
        false,
      )

      // 群解散 → 动态授权记录一并清理
      await asUser(alice.id, () => svc.deleteChannel(chId))
      const leftover = db
        .prepare(`SELECT COUNT(*) AS cnt FROM record_grants WHERE subject_type = 'channel' AND subject_id = ?`)
        .get(chId) as { cnt: number }
      assert.equal(leftover.cnt, 0)
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('includes up to 3 stacked participant previews (other humans + agents) on group summaries and omits them on DM', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-participants-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice-p@example.com')
    const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob-p@example.com')
    const carol = await store.registerAsync('Carol', Date.now(), 'pass123456', 'carol-p@example.com')
    const dave = await store.registerAsync('Dave', Date.now(), 'pass123456', 'dave-p@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Participants WS')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'bob-p@example.com')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'carol-p@example.com')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'dave-p@example.com')

    const fakeCtx = {
      get: (key: string) => (key === 'account' ? { store } : undefined),
      account: { store },
      sessions: {
        peekSummary: (id: string) =>
          id === 'agent-alpha'
            ? { id, title: '研发助手', mascot: { palette: 2, variant: 1 } }
            : null,
      },
      tools: { schemas: () => [], invoke: async () => ({ ok: true }) },
      http: { broadcast: () => undefined, broadcastAccount: () => undefined },
      effect: () => undefined,
    } as unknown as Context

    const svc = new ChannelService(
      fakeCtx,
      () => ({ chat: async () => ({ content: 'ok', toolCalls: [] }) }),
      { sqlDriver: wrapSqliteDriver(db) },
    )
    const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace(ws.id, fn))

    try {
      // 4 humans + 1 agent -> Alice sees [Bob, Carol, agent-alpha] (2 other humans + 1 agent, capped at 3)
      const grp = await asUser(alice.id, () =>
        svc.createChannel({
          name: '项目大群',
          memberAccountIds: [bob.id, carol.id, dave.id],
          agentIds: ['agent-alpha'],
        }),
      )
      const listed = await asUser(alice.id, () => svc.listChannels())
      const grpSummary = listed.find((c) => c.id === grp.channel.id)
      assert.ok(grpSummary?.participants)
      assert.equal(grpSummary.participants.length, 3)
      assert.deepEqual(
        grpSummary.participants.map((p) => `${p.memberType}:${p.memberId}`),
        [`account:${bob.id}`, `account:${carol.id}`, 'agent:agent-alpha'],
      )
      assert.equal(grpSummary.participants[2]?.name, '研发助手')

      // DM omits participants preview (left icon is already peer avatar)
      const dm = await asUser(alice.id, () => svc.openOrCreateDm(bob.id))
      const dmSummary = (await asUser(alice.id, () => svc.listChannels())).find((c) => c.id === dm.channel.id)
      assert.equal(dmSummary?.participants, undefined)
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('passes channel image attachments as multimodal image_url blocks, lifts tool channelAttachment images, and falls back for text-only models', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-ch-vision-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Vision WS')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')
    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, () => store.attachAsync(ws.id, '/agents', 'ag-vision', Date.now(), { accessMode: 'private' })),
    )

    const tinyPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])
    const expectedDataUrl = `data:image/png;base64,${tinyPng.toString('base64')}`

    const capturedCalls: Array<Array<{ role: string; content?: unknown }>> = []
    let mode: 'vision' | 'reject-vision' | 'tool-image' = 'vision'
    let toolFileId = ''
    let targetChannelId = ''

    const fakeCtx = {
      get: (key: string) => (key === 'account' ? { store } : undefined),
      sessions: {
        peekSummary: (id: string) => (id === 'ag-vision' ? { id, title: '视觉助手' } : null),
      },
      tools: {
        schemas: () => [{ type: 'function', function: { name: 'db_action', parameters: { type: 'object', properties: {} } } }],
        invoke: async () => ({
          ok: true,
          path: `/channels/${targetChannelId}`,
          result: {
            ok: true,
            channelId: targetChannelId,
            fileId: toolFileId,
            name: 'tool-shot.png',
            mime: 'image/png',
            kind: 'image',
            channelAttachment: { channelId: targetChannelId, fileId: toolFileId, mime: 'image/png' },
          },
        }),
      },
      http: {
        broadcast: () => undefined,
        broadcastAccount: () => undefined,
      },
      effect: () => undefined,
    } as unknown as Context
    ;(fakeCtx as unknown as { account: { store: CollabStore } }).account = { store }

    const svc = new ChannelService(
      fakeCtx,
      () => ({
        chat: async (messages) => {
          capturedCalls.push(messages.map((m) => ({ role: m.role, content: m.content })))
          if (mode === 'reject-vision' && capturedCalls.length === 1) {
            throw new Error('400 unsupported image_url: this model does not support vision')
          }
          if (mode === 'tool-image' && capturedCalls.length === 1) {
            return {
              content: '',
              toolCalls: [{ id: 'tc-1', name: 'db_action', arguments: '{}' }],
            }
          }
          return { content: '看到了截图里的报错', toolCalls: [] }
        },
      }),
      { sqlDriver: wrapSqliteDriver(db) },
    )
    const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace(ws.id, fn))

    try {
      const ch = await asUser(alice.id, () =>
        svc.createChannel({
          name: '排查群',
          memberAccountIds: [bob.id],
          agentIds: ['ag-vision'],
        }),
      )
      targetChannelId = ch.channel.id

      // 1. Bob 上传截图并在群里 @视觉助手 -> 模型直接收到多模态 image_url
      const att = await asUser(bob.id, () => svc.saveUpload(ch.channel.id, { name: 'error.png', mime: 'image/png', data: tinyPng }))
      toolFileId = att.id
      const sent1 = await asUser(bob.id, () =>
        svc.sendMessage(ch.channel.id, {
          text: '@视觉助手 帮我看下这张报错截图',
          attachments: [att],
        }),
      )
      await waitFor(async () => (await asUser(alice.id, () => svc.getRunDetail(ch.channel.id, sent1.triggeredRunIds[0]!)))?.status === 'done')

      assert.equal(capturedCalls.length, 1)
      const userWithImg = capturedCalls[0]!.find((m) => m.role === 'user' && Array.isArray(m.content))
      assert.ok(userWithImg, 'expected multimodal user message containing image_url')
      const parts = userWithImg.content as Array<{ type: string; text?: string; image_url?: { url: string } }>
      assert.equal(parts[0]?.type, 'text')
      assert.ok(parts[0]?.text?.includes(`id=${att.id}`))
      assert.equal(parts[1]?.type, 'image_url')
      assert.equal(parts[1]?.image_url?.url, expectedDataUrl)

      // 2. 纯文本模型拒收 image_url 时自动剥离图片降级重试并成功回复
      capturedCalls.length = 0
      mode = 'reject-vision'
      const sent2 = await asUser(alice.id, () =>
        svc.sendMessage(ch.channel.id, { text: '@视觉助手 再确认下' }),
      )
      await waitFor(async () => (await asUser(alice.id, () => svc.getRunDetail(ch.channel.id, sent2.triggeredRunIds[0]!)))?.status === 'done')
      assert.equal(capturedCalls.length, 2)
      assert.equal(capturedCalls[0]!.some((m) => Array.isArray(m.content)), true)
      assert.equal(capturedCalls[1]!.some((m) => Array.isArray(m.content)), false)

      // 3. 工具返回 channelAttachment 时，tool 消息在群聊循环里同样自动提升为 image_url
      capturedCalls.length = 0
      mode = 'tool-image'
      const sent3 = await asUser(alice.id, () =>
        svc.sendMessage(ch.channel.id, { text: '@视觉助手 调用工具读附件' }),
      )
      await waitFor(async () => (await asUser(alice.id, () => svc.getRunDetail(ch.channel.id, sent3.triggeredRunIds[0]!)))?.status === 'done')
      assert.equal(capturedCalls.length, 2)
      const toolMsg = capturedCalls[1]!.find((m) => m.role === 'tool')
      assert.ok(toolMsg && Array.isArray(toolMsg.content), 'expected tool message to lift channelAttachment image')
      const toolParts = toolMsg.content as Array<{ type: string; image_url?: { url: string } }>
      assert.equal(toolParts[1]?.type, 'image_url')
      assert.equal(toolParts[1]?.image_url?.url, expectedDataUrl)
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('removes departed workspace members from group channels immediately and heals legacy orphaned rows while preserving history and DM peers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-removed-member-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
    const carol = await store.registerAsync('Carol', Date.now(), 'pass123456', 'carol@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Member Cleanup WS')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'carol@example.com')

    const revokedListeners = new Set<(payload: { accountId: string; workspaceId?: string; affectedChannelIds?: string[] }) => void>()
    const broadcasts: Array<{ accountId: string; type: string; payload: any }> = []
    const fakeCtx = {
      get: (key: string) => (key === 'account' ? { store } : undefined),
      on: (event: string, fn: (payload: any) => void) => {
        if (event === 'tenant/revoked') {
          revokedListeners.add(fn)
          return () => revokedListeners.delete(fn)
        }
        return () => undefined
      },
      http: {
        broadcast: (type: string, payload: unknown, _ws?: string, acc?: string) => {
          broadcasts.push({ accountId: acc ?? '', type, payload })
        },
        broadcastAccount: (accountId: string, type: string, payload: unknown) => {
          broadcasts.push({ accountId, type, payload })
        },
      },
      effect: () => undefined,
    } as unknown as Context
    ;(fakeCtx as any).account = { store }

    const svc = new ChannelService(
      fakeCtx,
      () => ({ chat: async () => ({ content: 'ok', toolCalls: [] }) }),
      { sqlDriver: wrapSqliteDriver(db) },
    )
    const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace(ws.id, fn))

    try {
      // 创建一个群聊（Bob、Carol 都在）+ 一个由 Carol 创建的群聊 + 一个 Alice-Bob 私聊
      const group = await asUser(alice.id, () =>
        svc.createChannel({ name: '研发群', memberAccountIds: [bob.id, carol.id] }),
      )
      const carolOwnedGroup = await asUser(carol.id, () =>
        svc.createChannel({ name: 'Carol 建的群', memberAccountIds: [alice.id] }),
      )
      const dm = await asUser(alice.id, () => svc.openOrCreateDm(bob.id))

      await asUser(bob.id, () => svc.sendMessage(group.channel.id, { text: 'Bob 的历史消息' }))
      await asUser(carol.id, () => svc.sendMessage(carolOwnedGroup.channel.id, { text: 'Carol 的历史消息' }))

      // 1. 仅账号注销（无 workspaceId 且仍是空间成员）不应将用户踢出群聊
      broadcasts.length = 0
      for (const fn of revokedListeners) fn({ accountId: bob.id })
      assert.ok(
        (await asUser(alice.id, () => svc.listMembers(group.channel.id))).some((m) => m.memberId === bob.id),
        'logout revocation should keep active workspace member in group',
      )

      // 2. 通过 CollabStore.removeMemberAsync 移除 Bob，立即清理群聊成员并触发实时广播
      broadcasts.length = 0
      const removed = await store.removeMemberAsync(alice.id, ws.id, bob.id)
      assert.deepEqual(removed.removedChannelIds, [group.channel.id])
      for (const fn of revokedListeners) {
        fn({ accountId: bob.id, workspaceId: ws.id, affectedChannelIds: removed.removedChannelIds })
      }
      await waitFor(
        () =>
          broadcasts.some((b) => b.accountId === alice.id && b.type === 'channel/members' && b.payload?.channelId === group.channel.id) &&
          broadcasts.some((b) => b.accountId === bob.id && b.type === 'channel/deleted' && b.payload?.id === group.channel.id),
      )

      const afterBobRemoved = await asUser(alice.id, () => svc.getChannelDetail(group.channel.id))
      assert.deepEqual(
        afterBobRemoved.members.filter((m) => m.memberType === 'account').map((m) => m.memberId).sort(),
        [alice.id, carol.id].sort(),
      )
      assert.equal(afterBobRemoved.channel.memberCount, 2)
      assert.ok(afterBobRemoved.messages.some((m) => m.senderId === bob.id && m.text === 'Bob 的历史消息'))
      assert.equal(await store.authorization.matchesChannelAsync(ws.id, group.channel.id, bob.id), false)
      assert.ok(
        broadcasts.some((b) => b.accountId === alice.id && b.type === 'channel/members' && b.payload?.channelId === group.channel.id),
      )
      assert.ok(
        broadcasts.some((b) => b.accountId === bob.id && b.type === 'channel/deleted' && b.payload?.id === group.channel.id),
      )

      // 被移除的 Bob 不可再读群聊或私聊，但 Alice 侧私聊仍保留 Bob 作为 peer
      await assert.rejects(() => asUser(bob.id, () => svc.getChannelDetail(group.channel.id)), /unknown channel/)
      await assert.rejects(() => asUser(bob.id, () => svc.getChannelDetail(dm.channel.id)), /unknown channel/)
      const aliceDm = await asUser(alice.id, () => svc.getChannelDetail(dm.channel.id))
      assert.equal(aliceDm.channel.peerAccountId, bob.id)

      // 3. 模拟存量脏数据：Carol 已被移出 workspace_members，但历史遗留仍留在 channel_members 中（且为群主）
      db.prepare(`DELETE FROM workspace_members WHERE workspace_id = ? AND account_id = ?`).run(ws.id, carol.id)
      broadcasts.length = 0

      // 仅调用 listChannels() 就应自动兜底清理整个空间的存量残留，并完成群主移交
      const summaries = await asUser(alice.id, () => svc.listChannels())
      const groupSummary = summaries.find((c) => c.id === group.channel.id)
      const carolGroupSummary = summaries.find((c) => c.id === carolOwnedGroup.channel.id)
      assert.equal(groupSummary?.memberCount, 1)
      assert.equal(carolGroupSummary?.memberCount, 1)
      assert.equal(carolGroupSummary?.createdBy, alice.id)

      const healedDetail = await asUser(alice.id, () => svc.getChannelDetail(carolOwnedGroup.channel.id))
      assert.deepEqual(
        healedDetail.members.filter((m) => m.memberType === 'account').map((m) => ({ id: m.memberId, role: m.role })),
        [{ id: alice.id, role: 'owner' }],
      )
      assert.ok(healedDetail.messages.some((m) => m.senderId === carol.id && m.text === 'Carol 的历史消息'))
      assert.ok(
        broadcasts.some((b) => b.accountId === alice.id && b.type === 'channel/members' && b.payload?.channelId === carolOwnedGroup.channel.id),
      )
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('sendMessage inside an active channel agent run propagates hopCount and stops A->B->A loops', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-hop-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Hop WS')
    const asAlice = <T>(fn: () => T) => runWithAccount(alice.id, () => runWithRequestWorkspace(ws.id, fn))
    await asAlice(async () => {
      await store.attachAsync(ws.id, '/agents', 'ag-a', Date.now(), { accessMode: 'private' })
      await store.attachAsync(ws.id, '/agents', 'ag-b', Date.now(), { accessMode: 'private' })
    })

    let svc!: ChannelService
    let channelId = ''
    let agentRunCount = 0
    const fakeCtx = {
      get: (key: string) => (key === 'account' ? { store } : undefined),
      account: { store },
      sessions: {
        peekSummary: (id: string) =>
          id === 'ag-a'
            ? { id, title: 'AgentA', config: {} }
            : id === 'ag-b'
              ? { id, title: 'AgentB', config: {} }
              : null,
        require: async (id: string) => ({ id, title: id === 'ag-a' ? 'AgentA' : 'AgentB', events: [] }),
      },
      tools: {
        schemas: () => [
          {
            type: 'function',
            function: {
              name: 'bounce_channel',
              description: 'bounce',
              parameters: { type: 'object', properties: { text: { type: 'string' } } },
            },
          },
        ],
        invoke: async (_name: string, args: Record<string, unknown>) => {
          await svc.sendMessage(channelId, { text: String(args.text ?? '') })
          return { ok: true }
        },
      },
      http: { broadcast: () => undefined, broadcastAccount: () => undefined },
      effect: () => undefined,
    } as unknown as Context

    let stepCalls = 0
    svc = new ChannelService(
      fakeCtx,
      () => ({
        chat: async (messages) => {
          const hasToolResult = messages.some((m) => m.role === 'tool')
          if (hasToolResult) return { content: 'forwarded', toolCalls: [] }
          agentRunCount += 1
          stepCalls += 1
          const target = agentRunCount % 2 === 1 ? '@AgentB bounce' : '@AgentA bounce'
          return {
            content: '',
            toolCalls: [{ id: `tc-${stepCalls}`, name: 'bounce_channel', arguments: JSON.stringify({ text: target }) }],
          }
        },
      }),
      { sqlDriver: wrapSqliteDriver(db) },
    )

    try {
      const ch = await asAlice(() => svc.createChannel({ name: '互跳群', agentIds: ['ag-a', 'ag-b'] }))
      channelId = ch.channel.id
      await asAlice(() => svc.sendMessage(channelId, { text: '@AgentA start' }))
      await waitFor(() => agentRunCount >= 2, 2000)
      await new Promise((r) => setTimeout(r, 150))
      assert.equal(agentRunCount, 2)
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('excludes achieved session goals from buildReadonlySessionContextSummary while preserving active goals', () => {
    const pursuingSummary = buildReadonlySessionContextSummary({
      project: { name: 'cordis-web', path: '/repo' },
      goal: { objective: '完成频道类型安全改造', status: 'pursuing' },
    })
    assert.ok(pursuingSummary.includes('当前工作目标：完成频道类型安全改造'))

    const pausedSummary = buildReadonlySessionContextSummary({
      goal: { objective: '排查慢查询', status: 'paused' },
    })
    assert.ok(pausedSummary.includes('当前工作目标：排查慢查询'))

    const achievedSummary = buildReadonlySessionContextSummary({
      project: { name: 'cordis-web', path: '/repo' },
      goal: { objective: '已归档的历史目标', status: 'achieved' },
    })
    assert.ok(achievedSummary.includes('绑定项目：cordis-web · /repo'))
    assert.equal(achievedSummary.includes('当前工作目标'), false)
    assert.equal(achievedSummary.includes('已归档的历史目标'), false)
  })

  it('batch-hydrates listSavedMessages and searchMessages across group and DM channels without N+1 SQL storms', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-channels-batch-hydrate-'))
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
    const store = new CollabStore(wrapSqliteDriver(db))
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Batch WS')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')

    let prepareCount = 0
    const trackedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return (sql: string) => {
            prepareCount += 1
            return target.prepare(sql)
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })

    const fakeCtx = {
      get: (key: string) => (key === 'account' ? { store } : undefined),
      account: { store },
      http: { broadcast: () => undefined, broadcastAccount: () => undefined },
    } as unknown as Context
    const svc = new ChannelService(
      fakeCtx,
      () => ({ chat: async () => ({ content: '', toolCalls: [] }) }),
      { sqlDriver: wrapSqliteDriver(trackedDb) },
    )
    const asUser = <T>(uid: string, fn: () => T): T =>
      runWithAccount(uid, () => runWithRequestWorkspace(ws.id, fn))

    try {
      const chA = await asUser(alice.id, () => svc.createChannel({ name: '研发频道', memberAccountIds: [bob.id] }))
      const chB = await asUser(alice.id, () => svc.createChannel({ name: '运维频道', memberAccountIds: [bob.id] }))
      const dm = await asUser(alice.id, () => svc.openOrCreateDm(bob.id))

      for (let i = 0; i < 15; i += 1) {
        const target = i % 3 === 0 ? chA.channel.id : i % 3 === 1 ? chB.channel.id : dm.channel.id
        const sent = await asUser(bob.id, () => svc.sendMessage(target, { text: `batch-needle-${i} payload` }))
        await asUser(alice.id, () => svc.toggleReaction(target, sent.message.id, '👍'))
        await asUser(alice.id, () => svc.toggleSaveMessage(target, sent.message.id))
      }

      prepareCount = 0
      const saved = await asUser(alice.id, () => svc.listSavedMessages())
      assert.equal(saved.length, 15)
      assert.ok(prepareCount <= 15, `expected bounded SQL queries for 15 saved messages, got ${prepareCount}`)
      assert.ok(saved.some((s) => s.channelName === '研发频道'))
      assert.ok(saved.some((s) => s.channelName === '运维频道'))
      assert.ok(saved.some((s) => s.channelName === 'Bob'))
      assert.equal(saved[0]?.message.reactions?.[0]?.emoji, '👍')
      assert.equal(saved[0]?.message.savedByMe, true)

      prepareCount = 0
      const hits = await asUser(alice.id, () => svc.searchMessages({ q: 'batch-needle', limit: 20 }))
      assert.equal(hits.length, 15)
      assert.ok(prepareCount <= 15, `expected bounded SQL queries for 15 search hits, got ${prepareCount}`)
      assert.ok(hits.some((h) => h.channelName === 'Bob' && h.channelKind === 'dm'))
    } finally {
      svc.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
