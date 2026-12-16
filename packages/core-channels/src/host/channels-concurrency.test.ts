import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it, vi } from 'vitest'
import { Context } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { ChannelDbHandle } from './channel-db.ts'
import { ChannelService } from './channels.ts'

function makeLargeWorkspaceFixture(memberCount: number) {
  const db = openAndMigrateBiu(':memory:')
  const nowSeed = Date.now()
  const members: Array<{ id: string; role: string; kind: string }> = []
  for (let i = 0; i < memberCount; i++) {
    const id = `acc-${String(i).padStart(3, '0')}`
    const role = i === 0 ? 'owner' : 'member'
    members.push({ id, role, kind: 'member' })
    db.prepare(
      `INSERT INTO workspace_members (workspace_id, account_id, role, created_at, member_kind) VALUES ('ws-1', ?, ?, ?, 'member')`,
    ).run(id, role, nowSeed)
  }
  // Add one external member who must NOT be auto-added to the workspace default channel
  db.prepare(
    `INSERT INTO workspace_members (workspace_id, account_id, role, created_at, member_kind) VALUES ('ws-1', 'acc-ext', 'member', ?, 'external')`,
  ).run(nowSeed)

  let storeMembersCalls = 0
  const broadcasts: Array<{ accountIds?: string[]; accountId?: string; type: string; payload: Record<string, unknown> }> = []
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()

  const ctx = {
    get: (key: string) => {
      if (key === 'account') {
        return {
          store: {
            isMemberAsync: async (accId: string, wsId: string) => wsId === 'ws-1' && (accId.startsWith('acc-') || accId === 'acc-new'),
            membersAsync: async () => {
              storeMembersCalls += 1
              return members.map((m) => ({ id: m.id, name: m.id, role: m.role, avatar: '' }))
            },
            authorization: {
              membershipAsync: async (accId: string) => (accId === 'acc-000' ? 'owner' : 'member'),
              membershipKindAsync: async (accId: string) => (accId === 'acc-ext' ? 'external' : 'member'),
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

  const sqlDriver = new SqliteAsyncDriver({ path: ':memory:', db, ownsDb: false })
  const svc = new ChannelService(
    ctx,
    () => ({ chat: async () => ({ content: '', toolCalls: [] }) }),
    { sqlDriver },
  )

  const emit = (event: string, payload: unknown) => {
    for (const fn of listeners.get(event) ?? []) fn(payload)
  }

  return {
    db,
    sqlDriver,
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

describe('core-channels concurrency & scale protections', () => {
  it('ensureWorkspaceDefaultChannel uses lightweight workspace_members query, caches sync, and re-syncs when membership changes', async () => {
    const { db, sqlDriver, svc, getStoreMembersCalls } = makeLargeWorkspaceFixture(60)
    try {
      const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace('ws-1', fn))

      const first = await asUser('acc-000', () => svc.listChannels())
      assert.equal(getStoreMembersCalls(), 0, 'must not call heavy store.members() when workspace_members table exists')
      assert.equal(first.length, 1)
      assert.equal(first[0]!.memberCount, 60, 'all 60 internal members synced, excluding external')

      // Instrument sqlDriver.execute/transaction to confirm steady-state listChannels() executes zero INSERT writes
      const origExecute = sqlDriver.execute.bind(sqlDriver)
      const origTx = sqlDriver.transaction.bind(sqlDriver)
      let insertWrites = 0
      sqlDriver.execute = (async (sql: string, params?: readonly unknown[]) => {
        if (/INSERT/i.test(sql)) insertWrites += 1
        return origExecute(sql, params)
      }) as typeof sqlDriver.execute
      sqlDriver.transaction = (async (fn) =>
        origTx(async (tx) => {
          const origTxExec = tx.execute.bind(tx)
          const wrappedTx = {
            ...tx,
            execute: async (sql: string, params?: readonly unknown[]) => {
              if (/INSERT/i.test(sql)) insertWrites += 1
              return origTxExec(sql, params)
            },
            executeNative: async (sql: string, params?: readonly unknown[]) => {
              if (/INSERT/i.test(sql)) insertWrites += 1
              return origTxExec(sql, params)
            },
          }
          return fn(wrappedTx)
        })) as typeof sqlDriver.transaction

      try {
        for (let i = 0; i < 10; i++) {
          const list = await asUser(`acc-00${i % 5}`, () => svc.listChannels())
          assert.equal(list.length, 1)
        }
        assert.equal(insertWrites, 0, 'cached default-channel sync must perform 0 INSERTs on steady-state reads')

        // Adding a new internal workspace member triggers a clean re-sync
        db.prepare(
          `INSERT INTO workspace_members (workspace_id, account_id, role, created_at, member_kind) VALUES ('ws-1', 'acc-new', 'member', ?, 'member')`,
        ).run(Date.now())
        const afterJoin = await asUser('acc-000', () => svc.listChannels())
        assert.equal(afterJoin[0]!.memberCount, 61)
        assert.equal(getStoreMembersCalls(), 0)
      } finally {
        sqlDriver.execute = origExecute
        sqlDriver.transaction = origTx
      }
    } finally {
      svc.dispose()
      db.close()
    }
  })

  it('wraps insertMessage (including @everyone thread follows) in a single transaction', async () => {
    const { db, sqlDriver, svc } = makeLargeWorkspaceFixture(50)
    try {
      const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace('ws-1', fn))
      const channels = await asUser('acc-000', () => svc.listChannels())
      const chId = channels[0]!.id
      const root = (await asUser('acc-000', () => svc.sendMessage(chId, { text: 'root post' }))).message

      let txCount = 0
      const origTx = sqlDriver.transaction.bind(sqlDriver)
      sqlDriver.transaction = (async (fn) => {
        txCount += 1
        return origTx(fn)
      }) as typeof sqlDriver.transaction

      try {
        const reply = (
          await asUser('acc-001', () =>
            svc.sendMessage(chId, {
              text: '@所有人 请查看',
              threadRootId: root.id,
              mentions: [{ kind: 'everyone', id: 'everyone', label: '所有人' }],
            }),
          )
        ).message
        assert.equal(reply.seq, root.seq + 1)
        assert.equal(txCount, 1)

        const followCount = (
          db
            .prepare(`SELECT COUNT(*) AS cnt FROM channel_thread_follows WHERE channel_id = ? AND root_message_id = ?`)
            .get(chId, root.id) as { cnt: number }
        ).cnt
        assert.equal(followCount, 50)
      } finally {
        sqlDriver.transaction = origTx
      }
    } finally {
      svc.dispose()
      db.close()
    }
  })

  it('coalesces and caps markRead and notifyTyping broadcasts in large channels to avoid O(N^2) storms', async () => {
    vi.useFakeTimers()
    const { db, svc, members, broadcasts } = makeLargeWorkspaceFixture(40)
    try {
      const asUser = <T>(acc: string, fn: () => T) => runWithAccount(acc, () => runWithRequestWorkspace('ws-1', fn))
      const chId = (await asUser('acc-000', () => svc.listChannels()))[0]!.id
      await asUser('acc-000', () => svc.sendMessage(chId, { text: 'announcement' }))
      broadcasts.length = 0

      // All 40 members mark read concurrently
      for (const m of members) {
        await asUser(m.id, () => svc.markRead(chId))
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
      await asUser('acc-001', () => svc.markRead(chId))
      vi.advanceTimersByTime(2000)
      assert.equal(broadcasts.filter((b) => b.type === 'channel/member-read').length, 0)

      // 20 concurrent typers in a 40-member channel are capped per window
      broadcasts.length = 0
      for (let i = 0; i < 20; i++) {
        await asUser(members[i]!.id, () => svc.notifyTyping(chId))
      }
      const typingEvents = broadcasts.filter((b) => b.type === 'channel/typing')
      assert.equal(typingEvents.length, 3, 'large channel caps typing broadcasts per window')

      // Same user rapid typing in a small channel is also throttled
      const small = await asUser('acc-000', () =>
        svc.createChannel({ name: 'Small', memberAccountIds: ['acc-001'] }),
      )
      broadcasts.length = 0
      await asUser('acc-000', () => svc.notifyTyping(small.channel.id))
      await asUser('acc-000', () => svc.notifyTyping(small.channel.id))
      assert.equal(broadcasts.filter((b) => b.type === 'channel/typing').length, 1)
      vi.advanceTimersByTime(2600)
      await asUser('acc-000', () => svc.notifyTyping(small.channel.id))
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

  it('ChannelDbHandle caches injected SqlDriverPort without reopening and requires an injected driver', async () => {
    const emptyHandle = new ChannelDbHandle(null)
    assert.throws(() => emptyHandle.driver(), /SqlDriverPort is required/)

    const tempHome = mkdtempSync(join(tmpdir(), 'biu-channel-db-cache-'))
    const sqlDriver = new SqliteAsyncDriver({ path: join(tempHome, '.biu', 'biu.sqlite') })
    const handle = new ChannelDbHandle(sqlDriver)
    try {
      const conn1 = handle.driver()
      const conn2 = handle.driver()
      assert.equal(conn1, conn2)
      assert.equal(conn1, sqlDriver)
    } finally {
      handle.dispose()
      await sqlDriver.close()
      rmSync(tempHome, { recursive: true, force: true })
    }
  })
})
