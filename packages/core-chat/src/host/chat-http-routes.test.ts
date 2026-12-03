import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import type { BlobStorePort } from '@biu/host-plugin-loader/ports'
import * as sessionStore from '@biu/host-session-store'
import * as sessions from '@biu/host-sessions'
import { readArtifactFile } from '@biu/host-sessions/artifacts'
import * as tools from '@biu/host-tools'
import { registerChatHttpRoutes } from './chat-http-routes.ts'
import type { ChatService } from './index.ts'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

type RouteHandler = (route: {
  params: Record<string, string>
  query: URLSearchParams
  req: { headers: Record<string, string> }
  res: {
    headersSent: boolean
    statusCode: number
    headers: Record<string, string | number>
    body: Buffer | null
    writeHead: (status: number, headers: Record<string, string | number>) => void
    end: (data?: Buffer | string) => void
  }
  json: () => Promise<unknown>
  bytes: () => Promise<Buffer>
  send: (status: number, body: unknown) => void
}) => Promise<void> | void

function createMemoryBlobService(ctx: Context) {
  const store = new Map<string, Buffer>()
  const calls: Array<{ op: 'put' | 'get' | 'list'; key: string; rootDir?: string }> = []
  const fullKey = (key: string, rootDir?: string) => `${rootDir ?? ''}::${key}`

  class MemoryBlob extends Service implements BlobStorePort {
    readonly driver = 'memory-test'
    constructor(c: Context) {
      super(c, 'blob')
    }
    async put(key: string, data: Buffer | Uint8Array | string, opts?: { contentType?: string; rootDir?: string }) {
      const buf = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data)
      calls.push({ op: 'put', key, rootDir: opts?.rootDir })
      store.set(fullKey(key, opts?.rootDir), buf)
      return { key, size: buf.byteLength, contentType: opts?.contentType }
    }
    async get(key: string, opts?: { rootDir?: string }) {
      calls.push({ op: 'get', key, rootDir: opts?.rootDir })
      return store.get(fullKey(key, opts?.rootDir)) ?? null
    }
    async head() {
      return null
    }
    async delete() {
      return false
    }
    async list(prefix = '', opts?: { rootDir?: string }) {
      calls.push({ op: 'list', key: prefix, rootDir: opts?.rootDir })
      const scope = `${opts?.rootDir ?? ''}::`
      const out: string[] = []
      for (const k of store.keys()) {
        if (!k.startsWith(scope)) continue
        const rel = k.slice(scope.length)
        if (!prefix || rel.startsWith(prefix)) out.push(rel)
      }
      return out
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
  return { store, calls }
}

async function setupRoutesHarness() {
  const ctx = new Context()
  const routes = new Map<string, RouteHandler>()
  ctx.provide('http' as never)
  ctx.set('http' as never, {
    route(method: string, path: string, handler: RouteHandler) {
      routes.set(`${method} ${path}`, handler)
    },
  } as never)

  const sentMessages: Array<{ text: string; opts: unknown }> = []
  ctx.provide('agents' as never)
  ctx.set('agents' as never, {
    isBusy: () => false,
    listInbox: () => [],
    create: async (sessionId: string) => ({
      sessionId,
      send: async (text: string, opts: unknown) => {
        sentMessages.push({ text, opts })
        return { text: 'ok', steps: [] }
      },
      inject: () => {},
      flush: async () => ({ flushed: 0 }),
      cancel: () => {},
    }),
  } as never)

  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  const blob = createMemoryBlobService(ctx)

  const stubChat = {
    activateAccount: async () => {},
    patch: async () => ({}),
    publicView: () => ({}),
    resolveEffective: () => ({ defaults: {}, effective: {} }),
    contextWindowFor: () => '200k',
    testConnection: async () => ({ ok: true, endpointId: 'default' }),
    markEndpointReachable: async () => ({}),
    invalidateEndpoint: async () => ({}),
    complete: async () => ({ text: '' }),
  } as unknown as ChatService

  registerChatHttpRoutes(ctx, stubChat)

  async function invoke(
    method: string,
    pattern: string,
    opts: {
      params?: Record<string, string>
      query?: Record<string, string>
      headers?: Record<string, string>
      json?: unknown
      bytes?: Buffer
    } = {},
  ) {
    const handler = routes.get(`${method} ${pattern}`)
    assert.ok(handler, `route not registered: ${method} ${pattern}`)
    let status = 0
    let jsonBody: unknown = undefined
    const res = {
      headersSent: false,
      statusCode: 0,
      headers: {} as Record<string, string | number>,
      body: null as Buffer | null,
      writeHead(s: number, headers: Record<string, string | number>) {
        res.statusCode = s
        status = s
        res.headers = headers
      },
      end(data?: Buffer | string) {
        res.headersSent = true
        if (data !== undefined) {
          res.body = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data)
        }
      },
    }
    await handler({
      params: opts.params ?? {},
      query: new URLSearchParams(opts.query ?? {}),
      req: { headers: opts.headers ?? {} },
      res,
      json: async () => opts.json ?? {},
      bytes: async () => opts.bytes ?? Buffer.alloc(0),
      send: (s, body) => {
        status = s
        jsonBody = body
      },
    })
    return { status, json: jsonBody, binary: res.body, headers: res.headers }
  }

  return { ctx, blob, invoke, sentMessages }
}

test('chat-http-routes routes dropped files, artifact downloads, pasted images, and request image lifting through BlobStorePort', async () => {
  const base = await mkdtemp(join(tmpdir(), 'biu-chat-routes-blob-'))
  const prevCwd = process.cwd()
  process.chdir(base)
  try {
    const { ctx, blob, invoke } = await setupRoutesHarness()
    const record = await ctx.sessions.create()

    // 1. POST /api/agents/:id/artifacts -> persistDroppedFile -> blob.put
    const upload = await invoke('POST', '/api/agents/:id/artifacts', {
      params: { id: record.id },
      query: { name: 'drop.png' },
      headers: { 'content-type': 'image/png' },
      bytes: TINY_PNG,
    })
    assert.equal(upload.status, 200)
    assert.ok(blob.calls.some((c) => c.op === 'put' && c.key === 'drop.png'))
    assert.equal(await readArtifactFile(record.id, 'drop.png', base), null)

    // 2. GET /api/agents/:id/artifacts/:name -> readArtifactFile -> blob.get
    const download = await invoke('GET', '/api/agents/:id/artifacts/:name', {
      params: { id: record.id, name: 'drop.png' },
    })
    assert.equal(download.status, 200)
    assert.deepEqual(download.binary, TINY_PNG)
    assert.ok(blob.calls.some((c) => c.op === 'get' && c.key === 'drop.png'))

    // 3. POST /api/agents/:id/messages with pasted image -> persistPastedImages -> blob.put
    const dataUrl = `data:image/png;base64,${TINY_PNG.toString('base64')}`
    const msgRes = await invoke('POST', '/api/agents/:id/messages', {
      params: { id: record.id },
      json: {
        text: 'look',
        images: [{ name: 'clip.png', mime: 'image/png', url: dataUrl }],
      },
    })
    assert.equal(msgRes.status, 200)
    assert.ok(blob.calls.some((c) => c.op === 'put' && c.key === 'clip.png'))
    assert.equal(await readArtifactFile(record.id, 'clip.png', base), null)

    // 4. GET /api/agents/:id/events/:seq/request -> liftToolImages -> blob.get
    await ctx.sessions.append(record.id, { type: 'user/message', text: 'check', kind: 'wake' })
    await ctx.sessions.append(record.id, {
      type: 'assistant/message',
      text: '',
      tool_calls: [{ id: 'tc1', name: 'bash', arguments: '{}' }],
    })
    await ctx.sessions.append(record.id, {
      type: 'tool/result',
      id: 'tc1',
      name: 'bash',
      ok: true,
      detail: JSON.stringify({ artifacts: [{ name: 'drop.png', mime: 'image/png' }] }),
    })
    const finalEvt = await ctx.sessions.append(record.id, {
      type: 'assistant/message',
      text: 'done',
    })

    const getCallsBefore = blob.calls.filter((c) => c.op === 'get' && c.key === 'drop.png').length
    const reqRes = await invoke('GET', '/api/agents/:id/events/:seq/request', {
      params: { id: record.id, seq: String(finalEvt.seq) },
    })
    assert.equal(reqRes.status, 200)
    const getCallsAfter = blob.calls.filter((c) => c.op === 'get' && c.key === 'drop.png').length
    assert.equal(getCallsAfter, getCallsBefore + 1)

    const payload = reqRes.json as { messages: Array<{ role: string; content: unknown }> }
    const toolMsg = payload.messages.find((m) => m.role === 'tool')
    assert.ok(Array.isArray(toolMsg?.content), 'tool message should be lifted with image_url from BlobStorePort')
    const imgPart = (toolMsg!.content as Array<{ type: string; image_url?: { url: string } }>).find(
      (p) => p.type === 'image_url',
    )
    assert.equal(imgPart?.image_url?.url, dataUrl)
  } finally {
    process.chdir(prevCwd)
    await rm(base, { recursive: true, force: true })
  }
})
