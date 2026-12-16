import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import type { LlmClient, LlmMessage } from '@biu/host-llm'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import type { BlobStorePort } from '@biu/host-runtime/ports'
import { artifactsDir } from '@biu/host-sessions/artifacts'
import type { ChannelAccessHelper } from './channel-access.ts'
import type { ChannelAttachmentStore } from './channel-attachments.ts'
import { ChannelAgentRunner } from './channel-agent-runner.ts'
import { ChannelDbHandle } from './channel-db.ts'
import { ChannelService } from './channels.ts'
import { MAX_TOOL_DETAIL_CHARS, serializeToolDetailBounded } from './channel-types.ts'
import { runWithToolOrigin, ToolsService } from '@biu/host-tools'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

test('ChannelAgentRunner passes BlobStorePort into liftToolImages for tool artifact hydration', async () => {
  const base = await mkdtemp(join(tmpdir(), 'biu-channel-runner-blob-'))
  const prevCwd = process.cwd()
  process.chdir(base)
  const sqlDriver = new SqliteAsyncDriver({ path: ':memory:' })
  const dbHandle = new ChannelDbHandle(sqlDriver)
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

    const driver = dbHandle.driver('ws-1')
    await dbHandle.ensureReady(driver)
    const now = Date.now()
    await driver.execute(
      `INSERT INTO channels (id, workspace_id, name, topic, kind, access_mode, created_by, created_at, updated_at)
       VALUES (?, ?, ?, '', 'text', 'workspace', 'local', ?, ?)`,
      ['ch-1', 'ws-1', 'general', now, now],
    )

    const access = {
      ctx,
      agentMetaAsync: async () => ({ id: agentId, name: 'Bot', ownerAccountId: 'local', systemPrompt: '' }),
      accountLabelAsync: async () => 'User',
      webhookLabel: () => 'Webhook',
      buildAgentReadonlyProjection: async () => '',
      hasBroadcastSink: () => false,
      broadcastToAccounts: () => {},
    } as unknown as ChannelAccessHelper

    const attachments = {
      readUpload: async () => null,
      extractToolChannelImageParts: async () => [],
    } as unknown as ChannelAttachmentStore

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
      () => llm,
      {
        insertMessage: async (input) => {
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
        updateApprovalMessageStatus: async () => {},
        listMembers: async () => [],
        channelHumanAccountIds: async () => [],
        buildRoomContext: async () => ({
          channelId: 'ch-1',
          denyPersonal: true,
          hasExternalMember: false,
          audienceAccountIds: [],
        }),
      },
    )

    const runId = await runner.enqueueAgentRunAsync({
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
    await sqlDriver.close()
    process.chdir(prevCwd)
    await rm(base, { recursive: true, force: true })
  }
})

test('D4: unwinding cancelled drainAgentQueue never deletes a newer live queue state (single-active invariant)', async () => {
  const base = await mkdtemp(join(tmpdir(), 'biu-channel-runner-d4-'))
  const prevCwd = process.cwd()
  process.chdir(base)
  const sqlDriver = new SqliteAsyncDriver({ path: ':memory:' })
  const dbHandle = new ChannelDbHandle(sqlDriver)
  try {
    const ctx = new Context()
    ctx.provide('tools' as never)
    ctx.set('tools' as never, {
      schemas: () => [],
      invoke: async () => ({}),
    } as never)

    const driver = dbHandle.driver('ws-1')
    await dbHandle.ensureReady(driver)
    const now = Date.now()
    await driver.execute(
      `INSERT INTO channels (id, workspace_id, name, topic, kind, access_mode, created_by, created_at, updated_at)
       VALUES (?, ?, ?, '', 'text', 'workspace', 'local', ?, ?)`,
      ['ch-d4', 'ws-1', 'general', now, now],
    )

    const access = {
      ctx,
      agentMetaAsync: async () => ({ id: 'agent-d4', name: 'Bot', ownerAccountId: 'local', systemPrompt: '' }),
      accountLabelAsync: async () => 'User',
      webhookLabel: () => 'Webhook',
      buildAgentReadonlyProjection: async () => '',
      hasBroadcastSink: () => false,
      broadcastToAccounts: () => {},
    } as unknown as ChannelAccessHelper

    const attachments = {
      readUpload: async () => null,
      extractToolChannelImageParts: async () => [],
    } as unknown as ChannelAttachmentStore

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
      () => llm,
      {
        insertMessage: async (input) => {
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
        updateApprovalMessageStatus: async () => {},
        listMembers: async () => [],
        channelHumanAccountIds: async () => [],
        buildRoomContext: async () => ({
          channelId: 'ch-d4',
          denyPersonal: true,
          hasExternalMember: false,
          audienceAccountIds: [],
        }),
      },
    )

    // 1. Start job1 (drain1)
    await runner.enqueueAgentRunAsync({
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
    await runner.enqueueAgentRunAsync({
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
    await runner.enqueueAgentRunAsync({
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
    await sqlDriver.close()
    process.chdir(prevCwd)
    await rm(base, { recursive: true, force: true })
  }
})

test('ChannelAgentRunner aligns tool policy with AgentLoop (minimal strips store tools, file clears extras, omitted session mode falls back to ChatConfig)', async () => {
  const base = await mkdtemp(join(tmpdir(), 'biu-channel-runner-policy-'))
  const prevCwd = process.cwd()
  process.chdir(base)
  const sqlDriver = new SqliteAsyncDriver({ path: ':memory:' })
  const dbHandle = new ChannelDbHandle(sqlDriver)
  try {
    const ctx = new Context()
    const tools = new ToolsService(ctx)
    tools.register({ name: 'bash', description: 'bash', parameters: { type: 'object', properties: {} }, execute: () => 'ok' })
    tools.register({ name: 'db_list', description: 'db_list', parameters: { type: 'object', properties: {} }, execute: () => 'ok' })
    tools.register({ name: 'core_extra', description: 'core_extra', parameters: { type: 'object', properties: {} }, execute: () => 'ok' })
    runWithToolOrigin('store', () => {
      tools.register({ name: 'store_extra', description: 'store_extra', parameters: { type: 'object', properties: {} }, execute: () => 'ok' })
    })

    const sessionConfigs = new Map<string, { agentMode?: 'minimal' | 'file' | 'standard'; extraTools?: string[] }>([
      ['agent-min', { agentMode: 'minimal', extraTools: ['core_extra', 'store_extra'] }],
      ['agent-file', { agentMode: 'file', extraTools: ['core_extra', 'bash'] }],
      ['agent-inherit', {}],
    ])
    let globalDefault: { agentMode: 'minimal' | 'file' | 'standard'; extraTools: string[] } = {
      agentMode: 'minimal',
      extraTools: ['core_extra', 'store_extra'],
    }

    ctx.provide('sessions' as never)
    ctx.set('sessions' as never, {
      peekSummary: (id: string) => ({ id, title: id, config: sessionConfigs.get(id) ?? {} }),
    } as never)
    ctx.provide('chat' as never)
    ctx.set('chat' as never, {
      resolveEffective: (id?: string | null) => {
        const sc = (id ? sessionConfigs.get(id) : undefined) ?? {}
        return {
          effective: {
            agentMode: sc.agentMode ?? globalDefault.agentMode,
            extraTools: sc.extraTools ?? globalDefault.extraTools,
          },
        }
      },
    } as never)

    const driver = dbHandle.driver('ws-1')
    await dbHandle.ensureReady(driver)
    const now = Date.now()
    await driver.execute(
      `INSERT INTO channels (id, workspace_id, name, topic, kind, access_mode, created_by, created_at, updated_at)
       VALUES (?, ?, ?, '', 'channel', 'workspace', 'local', ?, ?)`,
      ['ch-pol', 'ws-1', 'general', now, now],
    )

    const access = {
      ctx,
      agentMetaAsync: async (id: string) => ({ id, name: id, ownerAccountId: 'local', systemPrompt: '' }),
      accountLabelAsync: async () => 'User',
      webhookLabel: () => 'Webhook',
      buildAgentReadonlyProjection: async () => '',
      hasBroadcastSink: () => false,
      broadcastToAccounts: () => {},
    } as unknown as ChannelAccessHelper

    const attachments = {
      readUpload: async () => null,
      extractToolChannelImageParts: async () => [],
    } as unknown as ChannelAttachmentStore

    const runAndCaptureTools = async (agentId: string): Promise<string[]> => {
      let seenToolNames: string[] = []
      let done!: () => void
      const donePromise = new Promise<void>((resolve) => {
        done = resolve
      })
      const runner = new ChannelAgentRunner(
        dbHandle,
        access,
        attachments,
        () => ({
          async chat(_msgs, schemas) {
            seenToolNames = ((schemas ?? []) as Array<{ function: { name: string } }>)
              .map((s) => s.function.name)
              .sort()
            return { content: 'done', toolCalls: [] }
          },
        }),
        {
          insertMessage: async (input) => {
            done()
            return {
              id: `msg-${agentId}`,
              channelId: input.channelId,
              seq: 1,
              senderType: input.senderType,
              senderId: input.senderId,
              senderName: agentId,
              text: input.text,
              mentions: [],
              replyToId: input.replyToId ?? '',
              traceId: input.traceId ?? '',
              ephemeralTo: input.ephemeralTo ?? '',
              createdAt: Date.now(),
            }
          },
          updateApprovalMessageStatus: async () => {},
          listMembers: async () => [],
          channelHumanAccountIds: async () => [],
          buildRoomContext: async () => ({
            channelId: 'ch-pol',
            denyPersonal: true,
            hasExternalMember: false,
            audienceAccountIds: [],
          }),
        },
      )
      await runner.enqueueAgentRunAsync({
        channelId: 'ch-pol',
        workspaceId: 'ws-1',
        agentId,
        invokerId: 'local',
        originMessageId: 'm1',
        senderName: 'User',
        text: 'hello',
        hopCount: 0,
        visitedAgents: new Set(),
      })
      await donePromise
      runner.dispose()
      return seenToolNames
    }

    // 1. minimal mode keeps minimal + core extraTools, strips store extraTools
    const minTools = await runAndCaptureTools('agent-min')
    assert.deepEqual(minTools, ['bash', 'core_extra'])

    // 2. file mode exposes only FILE_TOOL_NAMES and clears extraTools
    const fileTools = await runAndCaptureTools('agent-file')
    assert.deepEqual(fileTools, ['db_list'])

    // 3. omitted session agentMode falls back to global ChatConfig defaults (and still strips store tools in minimal)
    const inheritedMin = await runAndCaptureTools('agent-inherit')
    assert.deepEqual(inheritedMin, ['bash', 'core_extra'])

    globalDefault = { agentMode: 'file', extraTools: ['core_extra'] }
    const inheritedFile = await runAndCaptureTools('agent-inherit')
    assert.deepEqual(inheritedFile, ['db_list'])
  } finally {
    dbHandle.dispose()
    await sqlDriver.close()
    process.chdir(prevCwd)
    await rm(base, { recursive: true, force: true })
  }
})

test('ChannelService.dispose tears down wireApprovals listeners and ctx.inject fiber', async () => {
  const ctx = new Context()
  let notifySubscribers = 0
  let decideSubscribers = 0

  ctx.provide('approvals' as never)
  ctx.set('approvals' as never, {
    onNotify: () => {
      notifySubscribers += 1
      return () => {
        notifySubscribers -= 1
      }
    },
    onDecide: () => {
      decideSubscribers += 1
      return () => {
        decideSubscribers -= 1
      }
    },
  } as never)

  const svc = new ChannelService(ctx, () => ({
    chat: async () => ({ content: '', toolCalls: [] }),
  }))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(notifySubscribers, 1)
  assert.equal(decideSubscribers, 1)

  svc.dispose()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(notifySubscribers, 0, 'onNotify listener must be unsubscribed on ChannelService.dispose')
  assert.equal(decideSubscribers, 0, 'onDecide listener must be unsubscribed on ChannelService.dispose')
})

test('serializeToolDetailBounded bounds huge strings, arrays, objects, and circular references without full serialization', () => {
  const hugePayload: Record<string, unknown> = {
    bigText: 'A'.repeat(2_000_000),
    manyItems: Array.from({ length: 50_000 }, (_, i) => `item-${i}`),
    binary: new Uint8Array(1024),
  }
  hugePayload.self = hugePayload

  const serialized = serializeToolDetailBounded(hugePayload)
  assert.ok(serialized.length <= MAX_TOOL_DETAIL_CHARS + 120)
  assert.ok(serialized.includes('bigText'))
})
