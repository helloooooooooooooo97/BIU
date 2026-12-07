import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, it, vi } from 'vitest'
import { Context } from 'cordis'
import { openAndMigrateBiu } from '@biu/host-storage/migrate'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import * as tools from '@biu/host-tools'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import * as llm from '@biu/host-llm'
import * as agentLoop from '@biu/host-sessions/loop'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import * as agents from '@biu/host-sessions/agents'
import { ChannelDbHandle } from './channel-db.ts'
import { ChannelService } from './channels.ts'
import { ChatService } from './index.ts'

const require = createRequire(import.meta.url)
const { DatabaseSync: SqliteDatabase } = require('node:sqlite') as { DatabaseSync: typeof DatabaseSync }

function makeLargeWorkspaceFixture(memberCount: number) {
  const db = new SqliteDatabase(':memory:')
  db.exec(`CREATE TABLE workspace_members (workspace_id TEXT, account_id TEXT, role TEXT, member_kind TEXT)`)
  const members: Array<{ id: string; role: string; kind: string }> = []
  for (let i = 0; i < memberCount; i++) {
    const id = `acc-${String(i).padStart(3, '0')}`
    const role = i === 0 ? 'owner' : 'member'
    members.push({ id, role, kind: 'member' })
    db.prepare(`INSERT INTO workspace_members VALUES ('ws-1', ?, ?, 'member')`).run(id, role)
  }
  // Add one external member who must NOT be auto-added to the workspace default channel
  db.prepare(`INSERT INTO workspace_members VALUES ('ws-1', 'acc-ext', 'member', 'external')`).run()

  let storeMembersCalls = 0
  const broadcasts: Array<{ accountIds?: string[]; accountId?: string; type: string; payload: Record<string, unknown> }> = []
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()

  const ctx = {
    get: (key: string) => {
      if (key === 'account') {
        return {
          store: {
            isMember: (accId: string, wsId: string) => wsId === 'ws-1' && (accId.startsWith('acc-') || accId === 'acc-new'),
            members: () => {
              storeMembersCalls += 1
              return members.map((m) => ({ id: m.id, name: m.id, role: m.role, avatar: '' }))
            },
            authorization: {
              membership: (accId: string) => (accId === 'acc-000' ? 'owner' : 'member'),
              membershipKind: (accId: string) => (accId === 'acc-ext' ? 'external' : 'member'),
            },
          },
        }
      }
      if (key === 'http') {
        return {
          broadcast: (type: string, payload: Record<string, unknown>) => broadcasts.push({ type, payload }),
          broadcastAccount: (accountId: string, type: string, payload: Record<string, unknown>) =>
            broadcasts.push({ accountId, type, payload }),
          broadcastAccounts: (accountIds: Iterable<string>, type: string, payload: Record<string, unknown>) =>
            broadcasts.push({ accountIds: [...accountIds], type, payload }),
        }
      }
      return undefined
    },
    on: (event: string, fn: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {
        const cur = listeners.get(event) ?? []
        listeners.set(
          event,
          cur.filter((item) => item !== fn),
        )
      }
    },
    sessions: { peekSummary: () => null },
    tools: { schemas: () => [], invoke: async () => ({ ok: true }) },
  } as unknown as Context

  const svc = new ChannelService(
    ctx,
    () => ({ chat: async () => ({ content: '', toolCalls: [] }) }),
    { db },
  )

  const emit = (event: string, payload: unknown) => {
    for (const fn of listeners.get(event) ?? []) fn(payload)
  }

  return {
    db,
    svc,
    members,
    broadcasts,
    emit,
    getStoreMembersCalls: () => storeMembersCalls,
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('core-chat concurrency & scale protections', () => {
  it('ensureWorkspaceDefaultChannel uses lightweight workspace_members query, caches sync, and re-syncs when membership changes', () => {
    const { db, svc, getStoreMembersCalls } = makeLargeWorkspaceFixture(60)
    try {
      const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace('ws-1', fn))

      const first = asUser('acc-000', () => svc.listChannels())
      assert.equal(getStoreMembersCalls(), 0, 'must not call heavy store.members() when workspace_members table exists')
      assert.equal(first.length, 1)
      assert.equal(first[0]!.memberCount, 60, 'all 60 internal members synced, excluding external')

      // Instrument db.prepare to confirm steady-state listChannels() executes zero INSERT writes
      const origPrepare = db.prepare.bind(db)
      let insertWrites = 0
      db.prepare = ((sql: string) => {
        if (/INSERT/i.test(sql)) insertWrites += 1
        return origPrepare(sql)
      }) as typeof db.prepare

      try {
        for (let i = 0; i < 10; i++) {
          const list = asUser(`acc-00${i % 5}`, () => svc.listChannels())
          assert.equal(list.length, 1)
        }
        assert.equal(insertWrites, 0, 'cached default-channel sync must perform 0 INSERTs on steady-state reads')

        // Adding a new internal workspace member triggers a clean re-sync
        db.prepare(`INSERT INTO workspace_members VALUES ('ws-1', 'acc-new', 'member', 'member')`).run()
        const afterJoin = asUser('acc-000', () => svc.listChannels())
        assert.equal(afterJoin[0]!.memberCount, 61)
        assert.equal(getStoreMembersCalls(), 0)
      } finally {
        db.prepare = origPrepare
      }
    } finally {
      svc.dispose()
      db.close()
    }
  })

  it('wraps insertMessage (including @everyone thread follows) in a single BEGIN IMMEDIATE transaction', () => {
    const { db, svc } = makeLargeWorkspaceFixture(50)
    try {
      const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace('ws-1', fn))
      const channels = asUser('acc-000', () => svc.listChannels())
      const chId = channels[0]!.id
      const root = asUser('acc-000', () => svc.sendMessage(chId, { text: 'root post' })).message

      const execSql: string[] = []
      const origExec = db.exec.bind(db)
      db.exec = ((sql: string) => {
        execSql.push(sql)
        return origExec(sql)
      }) as typeof db.exec

      try {
        const reply = asUser('acc-001', () =>
          svc.sendMessage(chId, {
            text: '@所有人 请查看',
            threadRootId: root.id,
            mentions: [{ kind: 'everyone', id: 'everyone', label: '所有人' }],
          }),
        ).message
        assert.equal(reply.seq, root.seq + 1)
        assert.deepEqual(execSql, ['BEGIN IMMEDIATE', 'COMMIT'])

        const followCount = (
          db
            .prepare(`SELECT COUNT(*) AS cnt FROM channel_thread_follows WHERE channel_id = ? AND root_message_id = ?`)
            .get(chId, root.id) as { cnt: number }
        ).cnt
        assert.equal(followCount, 50)
      } finally {
        db.exec = origExec
      }
    } finally {
      svc.dispose()
      db.close()
    }
  })

  it('coalesces and caps markRead and notifyTyping broadcasts in large channels to avoid O(N^2) storms', () => {
    vi.useFakeTimers()
    const { db, svc, members, broadcasts } = makeLargeWorkspaceFixture(40)
    try {
      const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace('ws-1', fn))
      const chId = asUser('acc-000', () => svc.listChannels())[0]!.id
      asUser('acc-000', () => svc.sendMessage(chId, { text: 'announcement' }))
      broadcasts.length = 0

      // All 40 members mark read concurrently
      for (const m of members) {
        asUser(m.id, () => svc.markRead(chId))
      }
      const personalReads = broadcasts.filter((b) => b.type === 'channel/read')
      assert.equal(personalReads.length, 40, 'every reader gets immediate personal channel/read')
      const immediateMemberReads = broadcasts.filter((b) => b.type === 'channel/member-read')
      assert.equal(immediateMemberReads.length, 0, 'large channel defers member-read broadcasts for coalescing')

      // Advance timers to flush coalesced batch -> strictly capped (not 40 broadcasts!)
      vi.advanceTimersByTime(1600)
      const flushedMemberReads = broadcasts.filter((b) => b.type === 'channel/member-read')
      assert.ok(flushedMemberReads.length > 0 && flushedMemberReads.length <= 3, `expected 1..3 coalesced broadcasts, got ${flushedMemberReads.length}`)

      // Calling markRead again with unchanged seq emits no further member-read
      broadcasts.length = 0
      asUser('acc-001', () => svc.markRead(chId))
      vi.advanceTimersByTime(2000)
      assert.equal(broadcasts.filter((b) => b.type === 'channel/member-read').length, 0)

      // 20 concurrent typers in a 40-member channel are capped per window
      broadcasts.length = 0
      for (let i = 0; i < 20; i++) {
        asUser(members[i]!.id, () => svc.notifyTyping(chId))
      }
      const typingEvents = broadcasts.filter((b) => b.type === 'channel/typing')
      assert.equal(typingEvents.length, 3, 'large channel caps typing broadcasts per window')

      // Same user rapid typing in a small channel is also throttled
      const small = asUser('acc-000', () =>
        svc.createChannel({ name: 'Small', memberAccountIds: ['acc-001'] }),
      )
      broadcasts.length = 0
      asUser('acc-000', () => svc.notifyTyping(small.channel.id))
      asUser('acc-000', () => svc.notifyTyping(small.channel.id))
      assert.equal(broadcasts.filter((b) => b.type === 'channel/typing').length, 1)
      vi.advanceTimersByTime(2600)
      asUser('acc-000', () => svc.notifyTyping(small.channel.id))
      assert.equal(broadcasts.filter((b) => b.type === 'channel/typing').length, 2)
    } finally {
      svc.dispose()
      db.close()
    }
  })

  it('bounds autoNamedAttempted set size and cleans up on dispose', () => {
    const { db, svc } = makeLargeWorkspaceFixture(2)
    try {
      const internal = svc as unknown as {
        autoNamedAttempted: Set<string>
        rememberAutoNamed: (id: string) => void
      }
      for (let i = 0; i < 4200; i++) {
        internal.rememberAutoNamed(`ch-${i}`)
      }
      assert.equal(internal.autoNamedAttempted.size, 4096)
      assert.equal(internal.autoNamedAttempted.has('ch-0'), false)
      assert.equal(internal.autoNamedAttempted.has('ch-4199'), true)
      svc.dispose()
      assert.equal(internal.autoNamedAttempted.size, 0)
    } finally {
      db.close()
    }
  })

  it('ChatService does not mutate global ctx.tools mode in RBAC multi-tenant mode and isolates publicView tools per actor', async () => {
    const prevOnline = process.env.BIU_ONLINE
    const prevHome = process.env.BIU_HOME
    const tempHome = mkdtempSync(join(tmpdir(), 'biu-chat-tools-rbac-'))
    process.env.BIU_ONLINE = '1'
    process.env.BIU_HOME = tempHome
    try {
      const ctx = new Context()
      await ctx.plugin(sessionStore, { driver: 'memory' })
      await ctx.plugin(sessions)
      await ctx.plugin(tools)
      await ctx.plugin(systemPrompt)
      await ctx.plugin(llm)
      await ctx.plugin(agentLoop)
      await ctx.plugin(agents)

      ctx.tools.register({
        name: 'bash',
        description: 'shell',
        parameters: { type: 'object', properties: {} },
        execute: async () => 'ok',
      })
      ctx.tools.register({
        name: 'db_list',
        description: 'list db',
        parameters: { type: 'object', properties: {} },
        execute: async () => 'ok',
      })
      ctx.tools.register({
        name: 'custom_search',
        description: 'search',
        parameters: { type: 'object', properties: {} },
        execute: async () => 'ok',
      })

      let setModeCalls = 0
      let setExtrasCalls = 0
      const origSetMode = ctx.tools.setMode.bind(ctx.tools)
      const origSetExtras = ctx.tools.setPinnedExtras.bind(ctx.tools)
      ctx.tools.setMode = ((m) => {
        setModeCalls += 1
        return origSetMode(m)
      }) as typeof ctx.tools.setMode
      ctx.tools.setPinnedExtras = ((n) => {
        setExtrasCalls += 1
        return origSetExtras(n)
      }) as typeof ctx.tools.setPinnedExtras

      const chat = new ChatService(ctx)

      await runWithAccount('acct-alice', async () => {
        await chat.activateAccount()
        await chat.patch({ agentMode: 'minimal', extraTools: ['custom_search'] })
      })
      await runWithAccount('acct-bob', async () => {
        await chat.activateAccount()
        await chat.patch({ agentMode: 'file', extraTools: [] })
      })

      assert.equal(setModeCalls, 0, 'RBAC mode must not mutate shared ctx.tools.setMode')
      assert.equal(setExtrasCalls, 0, 'RBAC mode must not mutate shared ctx.tools.setPinnedExtras')

      const aliceTools = runWithAccount('acct-alice', () => chat.publicView().tools)
      const bobTools = runWithAccount('acct-bob', () => chat.publicView().tools)
      assert.equal(aliceTools.includes('bash'), true)
      assert.equal(aliceTools.includes('custom_search'), true)
      assert.equal(aliceTools.includes('db_list'), false)
      assert.deepEqual(bobTools, ['db_list'])
    } finally {
      if (prevOnline === undefined) delete process.env.BIU_ONLINE
      else process.env.BIU_ONLINE = prevOnline
      if (prevHome === undefined) delete process.env.BIU_HOME
      else process.env.BIU_HOME = prevHome
      rmSync(tempHome, { recursive: true, force: true })
    }
  })

  it('ChannelDbHandle caches SQLite connection on production hot path without reopening', () => {
    const prevHome = process.env.BIU_HOME
    const prevVitest = process.env.VITEST
    const tempHome = mkdtempSync(join(tmpdir(), 'biu-channel-db-cache-'))
    process.env.BIU_HOME = tempHome
    // Seed sqlite file
    openAndMigrateBiu(join(tempHome, '.biu', 'biu.sqlite')).close()
    delete process.env.VITEST
    const handle = new ChannelDbHandle(null)
    try {
      const conn1 = handle.db()
      const conn2 = handle.db()
      assert.equal(conn1, conn2)
    } finally {
      handle.dispose()
      if (prevVitest === undefined) delete process.env.VITEST
      else process.env.VITEST = prevVitest
      if (prevHome === undefined) delete process.env.BIU_HOME
      else process.env.BIU_HOME = prevHome
      rmSync(tempHome, { recursive: true, force: true })
    }
  })
})
