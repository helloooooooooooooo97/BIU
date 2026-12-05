import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import type { LlmClient, LlmMessage } from '@biu/host-llm'
import type { BlobStorePort } from '@biu/host-plugin-loader/ports'
import { artifactsDir } from '@biu/host-sessions/artifacts'
import type { ChannelAccessHelper } from './channel-access.ts'
import type { ChannelAttachmentStore } from './channel-attachments.ts'
import { ChannelAgentRunner } from './channel-agent-runner.ts'
import { ChannelDbHandle } from './channel-db.ts'
import type { ChannelMembersRepo } from './channel-members-repo.ts'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

test('ChannelAgentRunner passes BlobStorePort into liftToolImages for tool artifact hydration', async () => {
  const base = await mkdtemp(join(tmpdir(), 'biu-channel-runner-blob-'))
  const prevCwd = process.cwd()
  process.chdir(base)
  const dbHandle = new ChannelDbHandle(null)
  try {
    const ctx = new Context()
    const agentId = 'agent-blob-1'
    const expectedRoot = artifactsDir(agentId)
    const getCalls: Array<{ key: string; rootDir?: string }> = []

    class MemoryBlob extends Service implements BlobStorePort {
      readonly driver = 'memory-test'
      constructor(c: Context) {
        super(c, 'blob')
      }
      async put() {
        return { key: '', size: 0 }
      }
      async get(key: string, opts?: { rootDir?: string }) {
        getCalls.push({ key, rootDir: opts?.rootDir })
        if (key === 'chart.png' && opts?.rootDir === expectedRoot) return TINY_PNG
        return null
      }
      async head() {
        return null
      }
      async delete() {
        return false
      }
      async list() {
        return []
      }
      async putCas() {
        return { hash: '', name: '', size: 0 }
      }
      async getCas() {
        return null
      }
      signAssetTicket() {
        return { uid: '', ws: '', exp: 0, sig: '' }
      }
      verifyAssetTicket() {
        return null
      }
      resolveDownloadUrl(name: string) {
        return name
      }
    }
    new MemoryBlob(ctx)

    ctx.provide('tools' as never)
    ctx.set('tools' as never, {
      schemas: () => [],
      invoke: async () => ({ artifacts: [{ name: 'chart.png', mime: 'image/png' }] }),
    } as never)

    const db = dbHandle.db()
    const now = Date.now()
    db.prepare(
      `INSERT INTO channels (id, workspace_id, name, topic, kind, access_mode, created_by, created_at, updated_at)
       VALUES (?, ?, ?, '', 'text', 'workspace', 'local', ?, ?)`,
    ).run('ch-1', 'ws-1', 'general', now, now)

    const access = {
      ctx,
      agentMeta: () => ({ id: agentId, name: 'Bot', ownerAccountId: 'local', systemPrompt: '' }),
      accountLabel: () => 'User',
      webhookLabel: () => 'Webhook',
      buildRoomContext: () => ({ channelId: 'ch-1', workspaceId: 'ws-1', memberIds: [] }),
      buildAgentReadonlyProjection: async () => '',
      hasBroadcastSink: () => false,
      broadcastToAccounts: () => {},
    } as unknown as ChannelAccessHelper

    const attachments = {
      readUploadRaw: async () => null,
      extractToolChannelImageParts: async () => [],
    } as unknown as ChannelAttachmentStore

    const members = {
      listMembers: () => [],
    } as unknown as ChannelMembersRepo

    let llmStep = 0
    let secondCallMessages: LlmMessage[] = []
    let finishDone!: (err?: Error) => void
    const donePromise = new Promise<void>((resolve, reject) => {
      finishDone = (err) => (err ? reject(err) : resolve())
    })

    const llm: LlmClient = {
      async chat(messages) {
        llmStep += 1
        if (llmStep === 1) {
          return {
            content: 'running tool',
            toolCalls: [{ id: 'tc-1', name: 'bash', arguments: '{}' }],
          }
        }
        secondCallMessages = messages
        return { content: 'saw chart', toolCalls: [] }
      },
    }

    const runner = new ChannelAgentRunner(
      dbHandle,
      access,
      attachments,
      members,
      () => llm,
      {
        insertMessage: (input) => {
          if (input.senderType === 'system') {
            finishDone(new Error(`channel agent run failed: ${input.text}`))
          } else {
            finishDone()
          }
          return {
            id: 'msg-reply',
            channelId: input.channelId,
            seq: 2,
            senderType: input.senderType,
            senderId: input.senderId,
            senderName: 'Bot',
            text: input.text,
            attachments: [],
            mentions: [],
            replyToId: input.replyToId ?? '',
            traceId: input.traceId ?? '',
            ephemeralTo: input.ephemeralTo ?? '',
            createdAt: Date.now(),
          }
        },
        updateApprovalMessageStatus: () => {},
      },
    )

    const runId = runner.enqueueAgentRun({
      channelId: 'ch-1',
      workspaceId: 'ws-1',
      agentId,
      invokerId: 'local',
      originMessageId: 'msg-1',
      senderName: 'User',
      text: '@Bot show chart',
      hopCount: 0,
      visitedAgents: new Set(),
    })
    assert.ok(runId)
    await donePromise

    assert.ok(getCalls.some((c) => c.key === 'chart.png' && c.rootDir === expectedRoot))
    const toolMsg = secondCallMessages.find((m) => m.role === 'tool')
    assert.ok(Array.isArray(toolMsg?.content), 'tool message should contain lifted image_url from BlobStorePort')
    const imgPart = (toolMsg!.content as Array<{ type: string; image_url?: { url: string } }>).find(
      (p) => p.type === 'image_url',
    )
    assert.equal(imgPart?.image_url?.url, `data:image/png;base64,${TINY_PNG.toString('base64')}`)
  } finally {
    dbHandle.dispose()
    process.chdir(prevCwd)
    await rm(base, { recursive: true, force: true })
  }
})

test('D4: unwinding cancelled drainAgentQueue never deletes a newer live queue state (single-active invariant)', async () => {
  const base = await mkdtemp(join(tmpdir(), 'biu-channel-runner-d4-'))
  const prevCwd = process.cwd()
  process.chdir(base)
  const dbHandle = new ChannelDbHandle(null)
  try {
    const ctx = new Context()
    ctx.provide('tools' as never)
    ctx.set('tools' as never, {
      schemas: () => [],
      invoke: async () => ({}),
    } as never)

    const db = dbHandle.db()
    const now = Date.now()
    db.prepare(
      `INSERT INTO channels (id, workspace_id, name, topic, kind, access_mode, created_by, created_at, updated_at)
       VALUES (?, ?, ?, '', 'text', 'workspace', 'local', ?, ?)`,
    ).run('ch-d4', 'ws-1', 'general', now, now)

    const access = {
      ctx,
      agentMeta: () => ({ id: 'agent-d4', name: 'Bot', ownerAccountId: 'local', systemPrompt: '' }),
      accountLabel: () => 'User',
      webhookLabel: () => 'Webhook',
      buildRoomContext: () => ({ channelId: 'ch-d4', workspaceId: 'ws-1', memberIds: [] }),
      buildAgentReadonlyProjection: async () => '',
      hasBroadcastSink: () => false,
      broadcastToAccounts: () => {},
    } as unknown as ChannelAccessHelper

    const attachments = {
      readUploadRaw: async () => null,
      extractToolChannelImageParts: async () => [],
    } as unknown as ChannelAttachmentStore

    const members = {
      listMembers: () => [],
    } as unknown as ChannelMembersRepo

    let callIndex = 0
    let activeNonCancelledCount = 0
    let maxConcurrentLive = 0
    let job1Started!: () => void
    const job1StartedPromise = new Promise<void>((r) => {
      job1Started = r
    })
    let releaseJob1!: () => void
    const releaseJob1Promise = new Promise<void>((r) => {
      releaseJob1 = r
    })
    let job2Started!: () => void
    const job2StartedPromise = new Promise<void>((r) => {
      job2Started = r
    })
    let releaseJob2!: () => void
    const releaseJob2Promise = new Promise<void>((r) => {
      releaseJob2 = r
    })
    let completedLiveReplies = 0
    let allDone!: () => void
    const allDonePromise = new Promise<void>((r) => {
      allDone = r
    })

    const llm: LlmClient = {
      async chat(_messages, _tools, _signal) {
        const idx = ++callIndex
        if (idx === 1) {
          job1Started()
          // Simulate slow cancellation unwind AFTER abortAgentQueue + job2 starts
          await releaseJob1Promise
          throw new Error('cancelled')
        }
        activeNonCancelledCount += 1
        maxConcurrentLive = Math.max(maxConcurrentLive, activeNonCancelledCount)
        try {
          if (idx === 2) {
            job2Started()
            await releaseJob2Promise
            return { content: 'reply-2', toolCalls: [] }
          }
          return { content: 'reply-3', toolCalls: [] }
        } finally {
          activeNonCancelledCount -= 1
        }
      },
    }

    const runner = new ChannelAgentRunner(
      dbHandle,
      access,
      attachments,
      members,
      () => llm,
      {
        insertMessage: (input) => {
          if (input.senderType === 'agent') {
            completedLiveReplies += 1
            if (completedLiveReplies === 2) allDone()
          }
          return {
            id: `msg-${Math.random()}`,
            channelId: input.channelId,
            seq: 1,
            senderType: input.senderType,
            senderId: input.senderId,
            senderName: 'Bot',
            text: input.text,
            attachments: [],
            mentions: [],
            replyToId: input.replyToId ?? '',
            traceId: input.traceId ?? '',
            ephemeralTo: input.ephemeralTo ?? '',
            createdAt: Date.now(),
          }
        },
        updateApprovalMessageStatus: () => {},
      },
    )

    // 1. Start job1 (drain1)
    runner.enqueueAgentRun({
      channelId: 'ch-d4',
      workspaceId: 'ws-1',
      agentId: 'agent-d4',
      invokerId: 'u1',
      originMessageId: 'm1',
      senderName: 'U1',
      text: 'first',
      hopCount: 0,
      visitedAgents: new Set(),
    })
    await job1StartedPromise

    // 2. Abort queue (deletes state1 from map) and enqueue job2 (creates state2 + drain2)
    runner.abortAgentQueue('ch-d4', 'agent-d4')
    runner.enqueueAgentRun({
      channelId: 'ch-d4',
      workspaceId: 'ws-1',
      agentId: 'agent-d4',
      invokerId: 'u2',
      originMessageId: 'm2',
      senderName: 'U2',
      text: 'second',
      hopCount: 0,
      visitedAgents: new Set(),
    })
    await job2StartedPromise

    // 3. Let cancelled drain1 unwind completely — must NOT delete live state2!
    releaseJob1()
    await new Promise((r) => setTimeout(r, 20))

    // 4. Enqueue job3 while job2 is still running — must queue into state2, NOT spawn concurrent drain3!
    runner.enqueueAgentRun({
      channelId: 'ch-d4',
      workspaceId: 'ws-1',
      agentId: 'agent-d4',
      invokerId: 'u3',
      originMessageId: 'm3',
      senderName: 'U3',
      text: 'third',
      hopCount: 0,
      visitedAgents: new Set(),
    })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(maxConcurrentLive, 1, 'drain2 and drain3 must never run concurrently')

    releaseJob2()
    await allDonePromise
    assert.equal(maxConcurrentLive, 1)
    assert.equal(completedLiveReplies, 2)
  } finally {
    dbHandle.dispose()
    process.chdir(prevCwd)
    await rm(base, { recursive: true, force: true })
  }
})
