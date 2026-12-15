import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from 'cordis'
import { describe, it } from 'vitest'
import { CollabStore } from '@biu/host-account/store'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { runWithSession } from '@biu/host-sessions/scope'
import { ChannelService } from './channels.ts'
import { channelsCollection } from './channels-collection.ts'

async function createFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'biu-channels-col-'))
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  const sqlDriver = new SqliteAsyncDriver({ path: ':memory:', db, ownsDb: false })
  const store = new CollabStore(sqlDriver)
  const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
  const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
  const carol = await store.registerAsync('Carol', Date.now(), 'pass123456', 'carol@example.com')
  const ws = await store.createWorkspaceAsync(alice.id, 'Chat FS WS')
  await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')
  await store.addMemberByEmailAsync(alice.id, ws.id, 'carol@example.com')

  await runWithAccount(alice.id, () =>
    runWithRequestWorkspace(ws.id, () => store.attachAsync(ws.id, '/agents', 'ag-alice', Date.now(), { accessMode: 'private' })),
  )
  await runWithAccount(bob.id, () =>
    runWithRequestWorkspace(ws.id, () => store.attachAsync(ws.id, '/agents', 'ag-bob', Date.now(), { accessMode: 'private' })),
  )

  const agents = new Map([
    ['ag-alice', { id: 'ag-alice', title: '赤板灵' }],
    ['ag-bob', { id: 'ag-bob', title: '青拱星' }],
  ])

  const fakeCtx = {
    get: (key: string) => (key === 'account' ? { store } : undefined),
    sessions: {
      peekSummary: (id: string) => agents.get(id) ?? null,
    },
    tools: {
      schemas: () => [],
      invoke: async () => ({ ok: true }),
    },
    http: {
      broadcast: () => undefined,
      broadcastAccount: () => undefined,
    },
    effect: () => undefined,
  } as unknown as Context
  ;(fakeCtx as unknown as { account: { store: CollabStore } }).account = { store }

  let llmCalls = 0
  const service = new ChannelService(
    fakeCtx,
    () => ({
      chat: async () => {
        llmCalls += 1
        return { content: 'auto reply', toolCalls: [] }
      },
    }),
    { sqlDriver },
  )
  const collection = channelsCollection(service)

  const asUser = <T>(accountId: string, fn: () => T): T =>
    runWithAccount(accountId, () => runWithRequestWorkspace(ws.id, fn))

  return {
    alice,
    bob,
    carol,
    service,
    collection,
    asUser,
    getLlmCalls: () => llmCalls,
    cleanup: () => {
      service.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

describe('channelsCollection (/channels)', () => {
  it('lists and reads only channels visible to current actor, and sends messages attributed to both user and agent', async () => {
    const fx = await createFixture()
    try {
      const { alice, bob, carol, service, collection, asUser } = fx
      const created = await asUser(alice.id, () =>
        service.createChannel({
          name: '项目协作群',
          accessMode: 'private',
          memberAccountIds: [bob.id],
          agentIds: ['ag-alice'],
        }),
      )
      await asUser(bob.id, () => service.addMember(created.channel.id, 'agent', 'ag-bob'))
      const dm = await asUser(alice.id, () => service.openOrCreateDm(bob.id))

      // Alice & Bob 可见群聊、私聊及默认空间群；非群成员 Carol 仅可见默认空间群，看不到私有群聊与私聊
      const aliceList = await asUser(alice.id, () => collection.list())
      assert.equal(aliceList.length, 3)
      const carolList = await asUser(carol.id, () => collection.list())
      assert.equal(carolList.length, 1)
      assert.equal(carolList[0]?.title, '空间群')
      const carolRead = await asUser(carol.id, () => collection.get(created.channel.id))
      assert.equal(carolRead, null)

      // Agent 在 Alice 的会话上下文下调用 action=send 替 Alice 发消息
      const sendAction = collection.actions?.find((a) => a.id === 'send')
      assert.ok(sendAction && 'run' in sendAction && sendAction.run)
      const chRecord = (await asUser(alice.id, () => collection.get(created.channel.id)))!
      assert.ok(chRecord)

      const sendRes = (await asUser(alice.id, () =>
        runWithSession('ag-alice', () =>
          sendAction.run!(created.channel.id, chRecord, {
            text: '@青拱星 帮忙看一下今天的构建日志',
          }),
        ),
      )) as Record<string, unknown>

      assert.equal(sendRes.ok, true)
      assert.equal(sendRes.senderName, 'Alice')
      assert.equal(sendRes.viaAgentId, 'ag-alice')
      assert.equal(sendRes.viaAgentName, '赤板灵')

      // 验证落库消息同时携带用户身份（senderType=account, senderId=alice）与 Agent 身份（viaAgentId/Name），且不触发无限互唤
      const msgs = await asUser(bob.id, () => service.listMessages(created.channel.id))
      assert.equal(msgs.length, 1)
      assert.equal(msgs[0]?.senderType, 'account')
      assert.equal(msgs[0]?.senderId, alice.id)
      assert.equal(msgs[0]?.senderName, 'Alice')
      assert.equal(msgs[0]?.viaAgentId, 'ag-alice')
      assert.equal(msgs[0]?.viaAgentName, '赤板灵')
      assert.equal(fx.getLlmCalls(), 0)

      // db_read 正文 Markdown 包含成员、消息以及「由 Agent 赤板灵 代发」标记
      const refreshed = await asUser(bob.id, () => collection.get(created.channel.id))
      const content = String(refreshed?.content ?? '')
      assert.ok(content.includes('# 项目协作群（群聊）'))
      assert.ok(content.includes('由 Agent 赤板灵 代发'))
      assert.ok(content.includes('今天的构建日志'))

      // 私聊 DM 同样支持通过 /channels/<dmId> action=send 代发
      const dmRecord = (await asUser(alice.id, () => collection.get(dm.channel.id)))!
      const dmRes = (await asUser(alice.id, () =>
        runWithSession('ag-alice', () => sendAction.run!(dm.channel.id, dmRecord, { text: '私聊同步进度' })),
      )) as Record<string, unknown>
      assert.equal(dmRes.viaAgentId, 'ag-alice')
      assert.equal(dmRes.senderName, 'Alice')

      // action=search 与 action=messages 正常工作
      const searchAction = collection.actions?.find((a) => a.id === 'search')
      assert.ok(searchAction && 'run' in searchAction && searchAction.run)
      const searchRes = (await asUser(bob.id, () =>
        searchAction.run!(created.channel.id, chRecord, { q: '构建日志' }),
      )) as { total: number; hits: Array<{ text: string }> }
      assert.equal(searchRes.total, 1)
      assert.ok(searchRes.hits[0]?.text.includes('构建日志'))

      const messagesAction = collection.actions?.find((a) => a.id === 'messages')
      assert.ok(messagesAction && 'run' in messagesAction && messagesAction.run)
      const pageRes = (await asUser(bob.id, () =>
        messagesAction.run!(created.channel.id, chRecord, { limit: 10 }),
      )) as { messages: Array<{ viaAgentId?: string; senderName: string }> }
      assert.equal(pageRes.messages.length, 1)
      assert.equal(pageRes.messages[0]?.viaAgentId, 'ag-alice')

      // action=attachment 支持读取群内图片与文本附件，并严格校验群成员权限
      const attachmentAction = collection.actions?.find((a) => a.id === 'attachment')
      assert.ok(attachmentAction && 'run' in attachmentAction && attachmentAction.run)
      const tinyPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
      const imgAtt = await asUser(bob.id, () =>
        service.saveUpload(created.channel.id, { name: 'screenshot.png', mime: 'image/png', data: tinyPng }),
      )
      const txtAtt = await asUser(bob.id, () =>
        service.saveUpload(created.channel.id, {
          name: 'error.log',
          mime: 'text/plain',
          data: Buffer.from('TypeError: record not found\n', 'utf8'),
        }),
      )
      await asUser(bob.id, () =>
        service.sendMessage(created.channel.id, { text: '附上报错图和日志', attachments: [imgAtt, txtAtt] }),
      )

      const updatedDoc = await asUser(alice.id, () => collection.get(created.channel.id))
      assert.ok(String(updatedDoc?.content ?? '').includes(`screenshot.png (id=${imgAtt.id})`))

      const imgRes = (await asUser(alice.id, () =>
        attachmentAction.run!(created.channel.id, chRecord, { fileId: imgAtt.id }),
      )) as { ok: boolean; kind: string; mime: string; channelAttachment?: { channelId: string; fileId: string } }
      assert.equal(imgRes.ok, true)
      assert.equal(imgRes.kind, 'image')
      assert.equal(imgRes.mime, 'image/png')
      assert.deepEqual(imgRes.channelAttachment, { channelId: created.channel.id, fileId: imgAtt.id, mime: 'image/png' })

      const txtRes = (await asUser(alice.id, () =>
        attachmentAction.run!(created.channel.id, chRecord, { fileId: txtAtt.id }),
      )) as { ok: boolean; kind: string; text: string; truncated: boolean }
      assert.equal(txtRes.ok, true)
      assert.equal(txtRes.kind, 'text')
      assert.ok(txtRes.text.includes('TypeError: record not found'))
      assert.equal(txtRes.truncated, false)

      await assert.rejects(
        async () => await asUser(carol.id, () => attachmentAction.run!(created.channel.id, chRecord, { fileId: imgAtt.id })),
        /无权|permission|unknown channel/i,
      )

      // 空间默认群聊（空间群）默认包含全部空间成员，且不可删除、不可退出、不可隐藏、不可改为仅受邀成员、不可移除空间成员
      const wsDefault = (await asUser(alice.id, () => service.listChannels())).find((c) => c.isWorkspaceDefault)
      assert.ok(wsDefault)
      assert.equal(wsDefault.name, '空间群')
      assert.equal(wsDefault.accessMode, 'workspace')
      assert.equal(wsDefault.canChangeAccessMode, false)
      assert.equal(wsDefault.memberCount, 3)
      const wsDefaultMembers = await asUser(alice.id, () => service.listMembers(wsDefault.id))
      const wsMemberIds = wsDefaultMembers.filter((m) => m.memberType === 'account').map((m) => m.memberId)
      assert.equal(wsMemberIds.includes(alice.id), true)
      assert.equal(wsMemberIds.includes(bob.id), true)
      assert.equal(wsMemberIds.includes(carol.id), true)
      await assert.rejects(() => asUser(alice.id, () => service.removeMember(wsDefault.id, 'account', bob.id)), /空间群.*不可移除空间成员/)
      await assert.rejects(() => asUser(alice.id, () => service.deleteChannel(wsDefault.id)), /空间群.*不可解散或删除/)
      await assert.rejects(() => asUser(bob.id, () => service.leaveChannel(wsDefault.id)), /空间群.*不可退出/)
      await assert.rejects(() => asUser(alice.id, () => service.updatePreferences(wsDefault.id, { hidden: true })), /空间群.*不可隐藏/)
      await assert.rejects(() => asUser(alice.id, () => service.updateChannel(wsDefault.id, { accessMode: 'private' })), /空间群.*访问权限不可改为仅受邀成员/)
    } finally {
      fx.cleanup()
    }
  })
})
