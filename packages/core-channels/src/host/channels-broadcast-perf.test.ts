import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { ChannelAccessHelper } from './channel-access.ts'
import { ChannelAgentRunner } from './channel-agent-runner.ts'
import { ChannelAsyncOps } from './channel-async-ops.ts'
import { ChannelAttachmentStore } from './channel-attachments.ts'
import { ChannelDbHandle } from './channel-db.ts'
import type { ChannelRow, QueuedJob } from './channel-types.ts'

test('core-chat batched per-viewer broadcasts preserve viewer semantics and skip offline members', async () => {
  const db = openAndMigrateBiu(':memory:')
  const nowSeed = Date.now()
  for (const [id, role] of [
    ['acc-owner', 'owner'],
    ['acc-online', 'member'],
    ['acc-offline', 'member'],
  ] as const) {
    db.prepare(
      `INSERT INTO workspace_members (workspace_id, account_id, role, created_at, member_kind) VALUES ('ws-1', ?, ?, ?, 'member')`,
    ).run(id, role, nowSeed)
  }

  const onlineSet = new Set(['acc-owner', 'acc-online'])
  const sentAccount: Array<{ accountId: string; type: string; payload: Record<string, unknown> }> = []
  const sentBatched: Array<{ accountIds: string[]; type: string; payload: Record<string, unknown> }> = []

  const ctx = new Context()
  ctx.provide('account')
  ctx.set('account', {
    store: {
      isMemberAsync: async () => true,
      membersAsync: async () => [
        { id: 'acc-owner', name: 'Owner', role: 'owner', avatar: '' },
        { id: 'acc-online', name: 'Online', role: 'member', avatar: '' },
        { id: 'acc-offline', name: 'Offline', role: 'member', avatar: '' },
      ],
      authorization: {
        membershipAsync: async (accId: string) => (accId === 'acc-owner' ? 'owner' : 'member'),
        membershipKindAsync: async () => 'member',
      },
    },
  } as never)
  ctx.provide('http')
  ctx.set('http', {
    filterReachableAccounts: (ids: Iterable<string>) => [...new Set([...ids].filter((id) => onlineSet.has(id)))],
    broadcast: () => {},
    broadcastAccount: (accountId: string, type: string, payload: Record<string, unknown>) => {
      sentAccount.push({ accountId, type, payload })
    },
    broadcastAccounts: (accountIds: Iterable<string>, type: string, payload: Record<string, unknown>) => {
      sentBatched.push({ accountIds: [...accountIds], type, payload })
    },
  } as never)

  const sqlDriver = new SqliteAsyncDriver({ path: ':memory:', db, ownsDb: false })
  const dbHandle = new ChannelDbHandle(sqlDriver, { override: true })
  await dbHandle.ensureReady(dbHandle.driver())
  const access = new ChannelAccessHelper(ctx, dbHandle)
  const attachments = new ChannelAttachmentStore(() => true)
  let asyncOps!: ChannelAsyncOps
  const runner = new ChannelAgentRunner(
    dbHandle,
    access,
    attachments,
    () => ({ chat: async () => ({ content: '', toolCalls: [] }) }),
    {
      insertMessage: async () => {
        throw new Error('unexpected insertMessage')
      },
      updateApprovalMessageStatus: async () => {},
      listMembers: (channelId, viewerAccountId, workspaceId) =>
        asyncOps.listMembersAsync(channelId, viewerAccountId, workspaceId),
      channelHumanAccountIds: (channelId, workspaceId, isWorkspaceChannel) =>
        asyncOps.channelHumanAccountIdsAsync(channelId, workspaceId, isWorkspaceChannel),
      buildRoomContext: (channelId, workspaceId) => asyncOps.buildRoomContextAsync(channelId, workspaceId),
    },
  )
  asyncOps = new ChannelAsyncOps(dbHandle, access, runner, {
    maybeScheduleAutoName: () => {},
    abortChannelQueues: () => {},
    abortAgentQueue: () => {},
    onChannelDeletedCleanup: () => {},
  })

  const now = Date.now()
  db.prepare(
    `INSERT INTO channels (id, workspace_id, kind, dm_key, name, topic, access_mode, config_json, created_by, created_at, updated_at)
     VALUES ('ch-1', 'ws-1', 'channel', '', '全员群', '', 'workspace', '{}', 'acc-owner', ?, ?)`,
  ).run(now, now)
  db.prepare(
    `INSERT INTO channel_members (channel_id, member_type, member_id, role, added_by, added_at, last_read_seq)
     VALUES ('ch-1', 'account', 'acc-owner', 'owner', 'acc-owner', ?, 1),
            ('ch-1', 'account', 'acc-online', 'member', 'acc-owner', ?, 0),
            ('ch-1', 'account', 'acc-offline', 'member', 'acc-owner', ?, 0)`,
  ).run(now, now, now)
  db.prepare(
    `INSERT INTO channel_messages (id, channel_id, seq, sender_type, sender_id, text, mentions_json, attachments_json, meta_json, reply_to_id, thread_root_id, trace_id, ephemeral_to, created_at, edited_at, deleted_at)
     VALUES ('m1', 'ch-1', 1, 'account', 'acc-owner', 'root', '[]', '[]', '{}', '', '', '', '', ?, 0, 0),
            ('m2', 'ch-1', 2, 'account', 'acc-owner', 'ping @Online', '[{"kind":"account","id":"acc-online","label":"Online"}]', '[]', '{}', '', '', '', '', ?, 0, 0),
            ('r1', 'ch-1', 3, 'account', 'acc-online', 'thread reply', '[]', '[]', '{}', 'm1', 'm1', '', '', ?, 0, 0)`,
  ).run(now, now + 1, now + 2)

  const chRow = db.prepare(`SELECT * FROM channels WHERE id = 'ch-1'`).get() as ChannelRow

  // 1. broadcastChannelSummaryPerViewerAsync
  await asyncOps.broadcastChannelSummaryPerViewerAsync(chRow)
  assert.equal(sentAccount.length, 2, 'only online accounts receive summary updates')
  const ownerSummary = sentAccount.find((e) => e.accountId === 'acc-owner')?.payload.channel as Record<string, unknown>
  const onlineSummary = sentAccount.find((e) => e.accountId === 'acc-online')?.payload.channel as Record<string, unknown>
  assert.equal(ownerSummary.canManage, true)
  assert.equal(ownerSummary.unreadCount, 0)
  assert.equal(onlineSummary.canManage, false)
  assert.equal(onlineSummary.unreadCount, 2)
  assert.equal(onlineSummary.mentionCount, 1)
  assert.equal((onlineSummary.threads as Array<{ rootId: string }>).length, 1)
  assert.equal((ownerSummary.threads as Array<{ rootId: string }>).length, 1)

  // 2. listMembersAsync per-viewer isOwn semantics
  const ownerMembers = await asyncOps.listMembersAsync('ch-1', 'acc-owner', 'ws-1')
  const onlineMembers = await asyncOps.listMembersAsync('ch-1', 'acc-online', 'ws-1')
  assert.equal(ownerMembers.find((m) => m.memberId === 'acc-owner')?.isOwn, true)
  assert.equal(ownerMembers.find((m) => m.memberId === 'acc-online')?.isOwn, false)
  assert.equal(onlineMembers.find((m) => m.memberId === 'acc-online')?.isOwn, true)
  assert.equal(onlineMembers.find((m) => m.memberId === 'acc-owner')?.isOwn, false)

  // 3. broadcastActivitiesAsync groups by canCancel signature and batches broadcasts
  const activeJob: QueuedJob = {
    runId: 'run-1',
    channelId: 'ch-1',
    workspaceId: 'ws-1',
    agentId: 'agent-1',
    agentOwnerId: 'acc-owner',
    invokerId: 'acc-owner',
    originMessageId: 'm1',
    hopCount: 0,
    visitedAgents: new Set(),
    messages: [{ id: 'm1', senderName: 'Owner', text: 'root' }],
    abort: new AbortController(),
  }
  runner.queues.set('ch-1\0agent-1', {
    active: activeJob,
    queue: [],
    status: 'running',
    stepLabel: '正在思考…',
    events: [],
  })
  sentBatched.length = 0
  await runner.broadcastActivitiesAsync('ch-1', 'ws-1')
  assert.equal(sentBatched.length, 2, 'two distinct canCancel groups: owner(true) and member(false)')
  const ownerAct = sentBatched.find((b) => b.accountIds.includes('acc-owner'))?.payload.activities as Array<{
    canCancel: boolean
  }>
  const memberAct = sentBatched.find((b) => b.accountIds.includes('acc-online'))?.payload.activities as Array<{
    canCancel: boolean
  }>
  assert.equal(ownerAct[0]?.canCancel, true)
  assert.equal(memberAct[0]?.canCancel, false)
  assert.equal(
    sentBatched.some((b) => b.accountIds.includes('acc-offline')),
    false,
    'offline accounts are excluded',
  )

  runner.dispose()
  dbHandle.dispose()
  db.close()
})
