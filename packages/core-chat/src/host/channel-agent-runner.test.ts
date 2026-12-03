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
