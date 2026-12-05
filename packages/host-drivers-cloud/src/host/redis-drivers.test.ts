import assert from 'node:assert/strict'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-plugin-loader/data-dir'
import { getAgentDispatchPort, getRealtimePort } from '@biu/host-plugin-loader/ports'
import {
  RedisReplyError,
  RedisRespClient,
  createRedisOptions,
  parseRedisUrl,
} from './redis-client.ts'
import * as redisRealtimePlugin from './redis-realtime.ts'
import * as redisDispatchPlugin from './redis-agent-dispatch.ts'

/** Minimal test-only RESP command reader for the local TCP mock Redis server. */
class MockRespReader {
  private buf: Buffer = Buffer.alloc(0)

  feed(chunk: Buffer): string[][] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    const commands: string[][] = []
    let offset = 0
    while (offset < this.buf.length) {
      const parsed = this.tryReadArray(offset)
      if (!parsed) break
      commands.push(parsed.args)
      offset = parsed.nextOffset
    }
    this.buf = offset > 0 ? this.buf.subarray(offset) : this.buf
    return commands
  }

  private tryReadArray(start: number): { args: string[]; nextOffset: number } | null {
    const headerEnd = this.buf.indexOf('\r\n', start, 'ascii')
    if (headerEnd === -1) return null
    if (this.buf[start] !== 0x2a) {
      // Inline command fallback
      const line = this.buf.toString('utf8', start, headerEnd).trim()
      return { args: line ? line.split(/\s+/) : [], nextOffset: headerEnd + 2 }
    }
    const count = Number(this.buf.toString('ascii', start + 1, headerEnd))
    let cursor = headerEnd + 2
    const args: string[] = []
    for (let i = 0; i < count; i += 1) {
      const lenEnd = this.buf.indexOf('\r\n', cursor, 'ascii')
      if (lenEnd === -1) return null
      const len = Number(this.buf.toString('ascii', cursor + 1, lenEnd))
      const dataStart = lenEnd + 2
      if (this.buf.length < dataStart + len + 2) return null
      args.push(this.buf.toString('utf8', dataStart, dataStart + len))
      cursor = dataStart + len + 2
    }
    return { args, nextOffset: cursor }
  }
}

function encodeSimpleString(s: string): Buffer {
  return Buffer.from(`+${s}\r\n`, 'utf8')
}

function encodeError(msg: string): Buffer {
  return Buffer.from(`-${msg}\r\n`, 'utf8')
}

function encodeInteger(n: number): Buffer {
  return Buffer.from(`:${Math.trunc(n)}\r\n`, 'utf8')
}

function encodeBulkString(s: string | null): Buffer {
  if (s === null) return Buffer.from('$-1\r\n', 'ascii')
  const buf = Buffer.from(s, 'utf8')
  return Buffer.concat([Buffer.from(`$${buf.length}\r\n`, 'ascii'), buf, Buffer.from('\r\n', 'ascii')])
}

function encodeArray(items: Buffer[] | null): Buffer {
  if (items === null) return Buffer.from('*-1\r\n', 'ascii')
  return Buffer.concat([Buffer.from(`*${items.length}\r\n`, 'ascii'), ...items])
}

interface MockRedisOptions {
  password?: string
  username?: string
  disableGetDel?: boolean
  fragmentWrites?: boolean
}

interface BlockingWaiter {
  key: string
  socket: net.Socket
  timer: ReturnType<typeof setTimeout>
  resolve: (value: string | null) => void
}

async function startMockRedisServer(opts: MockRedisOptions = {}) {
  const kv = new Map<string, { value: string; expiresAt: number | null }>()
  const zsets = new Map<string, Array<{ score: number; member: string }>>()
  const lists = new Map<string, string[]>()
  const subscribers = new Map<string, Set<net.Socket>>()
  const blockingWaiters: BlockingWaiter[] = []
  const sockets = new Set<net.Socket>()
  let selectedDbs: number[] = []
  let authAttempts = 0

  const writeQueues = new Map<net.Socket, Buffer[]>()
  const draining = new Set<net.Socket>()

  const writeFrame = (sock: net.Socket, frame: Buffer) => {
    if (sock.destroyed) return
    if (!opts.fragmentWrites || frame.length <= 2) {
      sock.write(frame)
      return
    }
    // Queue per-socket fragmented 2-byte chunks sequentially so pipelined replies never interleave
    let queue = writeQueues.get(sock)
    if (!queue) {
      queue = []
      writeQueues.set(sock, queue)
    }
    for (let i = 0; i < frame.length; i += 2) {
      queue.push(frame.subarray(i, Math.min(i + 2, frame.length)))
    }
    if (draining.has(sock)) return
    draining.add(sock)
    const pump = () => {
      if (sock.destroyed) {
        draining.delete(sock)
        writeQueues.delete(sock)
        return
      }
      const next = queue!.shift()
      if (!next) {
        draining.delete(sock)
        return
      }
      sock.write(next)
      if (queue!.length > 0) setImmediate(pump)
      else draining.delete(sock)
    }
    pump()
  }

  const getKv = (key: string): string | null => {
    const entry = kv.get(key)
    if (!entry) return null
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      kv.delete(key)
      return null
    }
    return entry.value
  }

  const pushList = (key: string, value: string): number => {
    // Wake oldest blocked BRPOP waiter if one is listening on this key
    const waiterIdx = blockingWaiters.findIndex((w) => w.key === key && !w.socket.destroyed)
    if (waiterIdx !== -1) {
      const [waiter] = blockingWaiters.splice(waiterIdx, 1)
      clearTimeout(waiter!.timer)
      waiter!.resolve(value)
      return lists.get(key)?.length ?? 0
    }
    let arr = lists.get(key)
    if (!arr) {
      arr = []
      lists.set(key, arr)
    }
    arr.unshift(value)
    return arr.length
  }

  const server = net.createServer((socket) => {
    sockets.add(socket)
    const reader = new MockRespReader()
    let authed = !opts.password
    const sockChannels = new Set<string>()

    socket.on('close', () => {
      sockets.delete(socket)
      for (const ch of sockChannels) {
        subscribers.get(ch)?.delete(socket)
      }
      sockChannels.clear()
      for (let i = blockingWaiters.length - 1; i >= 0; i -= 1) {
        if (blockingWaiters[i]!.socket === socket) {
          clearTimeout(blockingWaiters[i]!.timer)
          blockingWaiters.splice(i, 1)
        }
      }
    })

    socket.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      const frames = reader.feed(buf)
      for (const args of frames) {
        if (args.length === 0) continue
        const cmd = args[0]!.toUpperCase()

        if (cmd === 'AUTH') {
          authAttempts += 1
          const providedUser = args.length >= 3 ? args[1] : undefined
          const providedPass = args.length >= 3 ? args[2] : args[1]
          if (opts.password && providedPass === opts.password && (!opts.username || providedUser === opts.username)) {
            authed = true
            writeFrame(socket, encodeSimpleString('OK'))
          } else {
            writeFrame(socket, encodeError('WRONGPASS invalid username-password pair'))
          }
          continue
        }

        if (!authed) {
          writeFrame(socket, encodeError('NOAUTH Authentication required'))
          continue
        }

        switch (cmd) {
          case 'PING': {
            if (sockChannels.size > 0) {
              writeFrame(socket, encodeArray([encodeBulkString('pong'), encodeBulkString('')]))
            } else {
              writeFrame(socket, encodeSimpleString('PONG'))
            }
            break
          }
          case 'SELECT': {
            selectedDbs.push(Number(args[1] ?? 0))
            writeFrame(socket, encodeSimpleString('OK'))
            break
          }
          case 'SET': {
            const key = args[1]!
            const val = args[2]!
            let nx = false
            let px: number | null = null
            for (let i = 3; i < args.length; i += 1) {
              const flag = args[i]!.toUpperCase()
              if (flag === 'NX') nx = true
              else if (flag === 'PX') {
                px = Number(args[i + 1])
                i += 1
              }
            }
            if (nx && getKv(key) !== null) {
              writeFrame(socket, encodeBulkString(null))
            } else {
              kv.set(key, { value: val, expiresAt: px !== null ? Date.now() + px : null })
              writeFrame(socket, encodeSimpleString('OK'))
            }
            break
          }
          case 'GET': {
            writeFrame(socket, encodeBulkString(getKv(args[1]!)))
            break
          }
          case 'DEL': {
            let removed = 0
            for (const k of args.slice(1)) {
              if (kv.delete(k)) removed += 1
            }
            writeFrame(socket, encodeInteger(removed))
            break
          }
          case 'GETDEL': {
            if (opts.disableGetDel) {
              writeFrame(socket, encodeError("ERR unknown command 'GETDEL'"))
            } else {
              const val = getKv(args[1]!)
              kv.delete(args[1]!)
              writeFrame(socket, encodeBulkString(val))
            }
            break
          }
          case 'SUBSCRIBE': {
            for (const ch of args.slice(1)) {
              sockChannels.add(ch)
              let set = subscribers.get(ch)
              if (!set) {
                set = new Set()
                subscribers.set(ch, set)
              }
              set.add(socket)
              writeFrame(
                socket,
                encodeArray([encodeBulkString('subscribe'), encodeBulkString(ch), encodeInteger(sockChannels.size)]),
              )
            }
            break
          }
          case 'UNSUBSCRIBE': {
            for (const ch of args.slice(1)) {
              sockChannels.delete(ch)
              subscribers.get(ch)?.delete(socket)
              writeFrame(
                socket,
                encodeArray([encodeBulkString('unsubscribe'), encodeBulkString(ch), encodeInteger(sockChannels.size)]),
              )
            }
            break
          }
          case 'PUBLISH': {
            const ch = args[1]!
            const payload = args[2]!
            const targets = subscribers.get(ch)
            let count = 0
            if (targets) {
              const msgFrame = encodeArray([
                encodeBulkString('message'),
                encodeBulkString(ch),
                encodeBulkString(payload),
              ])
              for (const target of [...targets]) {
                if (!target.destroyed) {
                  writeFrame(target, msgFrame)
                  count += 1
                }
              }
            }
            writeFrame(socket, encodeInteger(count))
            break
          }
          case 'LPUSH': {
            const len = pushList(args[1]!, args[2]!)
            writeFrame(socket, encodeInteger(len))
            break
          }
          case 'BRPOP': {
            const key = args[1]!
            const timeoutSec = Math.max(1, Number(args[2] ?? 1))
            const existing = lists.get(key)
            if (existing && existing.length > 0) {
              const item = existing.pop()!
              writeFrame(socket, encodeArray([encodeBulkString(key), encodeBulkString(item)]))
            } else {
              const waiter: BlockingWaiter = {
                key,
                socket,
                timer: setTimeout(() => {
                  const idx = blockingWaiters.indexOf(waiter)
                  if (idx !== -1) blockingWaiters.splice(idx, 1)
                  writeFrame(socket, encodeArray(null))
                }, timeoutSec * 1000),
                resolve: (item) => {
                  if (item === null) writeFrame(socket, encodeArray(null))
                  else writeFrame(socket, encodeArray([encodeBulkString(key), encodeBulkString(item)]))
                },
              }
              waiter.timer.unref?.()
              blockingWaiters.push(waiter)
            }
            break
          }
          case 'EVAL': {
            const script = args[1]!
            const numKeys = Number(args[2] ?? 0)
            const keys = args.slice(3, 3 + numKeys)
            const argv = args.slice(3 + numKeys)

            if (script.includes('ZREMRANGEBYSCORE')) {
              const key = keys[0]!
              const now = Number(argv[0])
              const windowMs = Number(argv[1])
              const limit = Number(argv[2])
              const member = argv[3]!
              const cutoff = now - windowMs
              const entries = (zsets.get(key) ?? []).filter((e) => e.score > cutoff)
              entries.sort((a, b) => a.score - b.score)
              if (entries.length >= limit) {
                zsets.set(key, entries)
                const oldest = entries[0]?.score ?? now
                const retryAfterSec = Math.max(1, Math.ceil(Math.max(1, oldest + windowMs - now) / 1000))
                writeFrame(socket, encodeArray([encodeInteger(0), encodeInteger(0), encodeInteger(retryAfterSec)]))
              } else {
                entries.push({ score: now, member })
                zsets.set(key, entries)
                writeFrame(
                  socket,
                  encodeArray([encodeInteger(1), encodeInteger(Math.max(0, limit - entries.length)), encodeInteger(0)]),
                )
              }
            } else if (script.includes("redis.call('GET', KEYS[1]) == ARGV[1]")) {
              const key = keys[0]!
              const owner = argv[0]!
              if (getKv(key) === owner) {
                kv.delete(key)
                writeFrame(socket, encodeInteger(1))
              } else {
                writeFrame(socket, encodeInteger(0))
              }
            } else if (script.includes("redis.call('GET', KEYS[1])")) {
              const key = keys[0]!
              const val = getKv(key)
              if (val !== null) kv.delete(key)
              writeFrame(socket, encodeBulkString(val))
            } else {
              writeFrame(socket, encodeError('ERR unsupported mock Lua script'))
            }
            break
          }
          default: {
            writeFrame(socket, encodeError(`ERR unknown command '${cmd}'`))
          }
        }
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    url: `redis://127.0.0.1:${port}`,
    get selectedDbs() {
      return selectedDbs
    },
    get authAttempts() {
      return authAttempts
    },
    dropAllConnections() {
      for (const s of [...sockets]) s.destroy()
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const w of blockingWaiters.splice(0)) clearTimeout(w.timer)
        for (const s of [...sockets]) s.destroy()
        server.close(() => resolve())
      }),
  }
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

test('RedisRespClient handles fragmented TCP chunks, multibyte UTF-8, nulls, errors, and TLS option mapping', async () => {
  const server = await startMockRedisServer({ fragmentWrites: true })
  cleanups.push(() => server.close())

  const client = new RedisRespClient({
    url: server.url,
    keepAliveIntervalMs: 0,
  })
  cleanups.push(() => client.close())

  const utf8 = '你好 BIU 🚀'
  assert.equal(await client.command(['SET', 'utf8-key', utf8]), 'OK')
  assert.equal(await client.command(['GET', 'utf8-key']), utf8)
  assert.equal(await client.command(['GET', 'missing-key']), null)
  assert.equal(await client.command(['DEL', 'utf8-key']), 1)
  await assert.rejects(() => client.command(['NO_SUCH_CMD']), RedisReplyError)

  const tlsOpts = createRedisOptions({ url: 'rediss://alice:p%40ss@cache.internal:6379/3?rejectUnauthorized=false' })
  assert.equal(tlsOpts.host, 'cache.internal')
  assert.equal(tlsOpts.port, 6379)
  assert.equal(tlsOpts.username, 'alice')
  assert.equal(tlsOpts.password, 'p@ss')
  assert.equal(tlsOpts.db, 3)
  assert.deepEqual(tlsOpts.tls, { rejectUnauthorized: false, servername: 'cache.internal' })
})

test('parseRedisUrl parses redis://, rediss://, auth credentials, and DB index', () => {
  assert.deepEqual(parseRedisUrl('redis://127.0.0.1:6380/2'), {
    host: '127.0.0.1',
    port: 6380,
    tls: false,
    rejectUnauthorized: true,
    username: undefined,
    password: undefined,
    db: 2,
  })
  assert.deepEqual(parseRedisUrl('rediss://alice:p%40ss@cache.internal:6379/3?rejectUnauthorized=false'), {
    host: 'cache.internal',
    port: 6379,
    tls: true,
    rejectUnauthorized: false,
    username: 'alice',
    password: 'p@ss',
    db: 3,
  })
  assert.throws(() => parseRedisUrl('http://localhost:6379'), /Unsupported Redis protocol/)
})

test('RedisRespClient supports AUTH, SELECT, pipelining, fragmented TCP reads, and auto-reconnect', async () => {
  const server = await startMockRedisServer({
    username: 'svc',
    password: 'secret!',
    fragmentWrites: true,
  })
  cleanups.push(() => server.close())

  const client = new RedisRespClient({
    url: `redis://svc:secret%21@127.0.0.1:${server.port}/4`,
    reconnectBaseDelayMs: 25,
    keepAliveIntervalMs: 0,
  })
  cleanups.push(() => client.close())

  // Pipelined commands executed after AUTH + SELECT handshake
  const [setRes, getRes, pingRes] = await Promise.all([
    client.command(['SET', 'greet', '你好世界']),
    client.command(['GET', 'greet']),
    client.command(['PING']),
  ])
  assert.equal(setRes, 'OK')
  assert.equal(getRes, '你好世界')
  assert.equal(pingRes, 'PONG')
  assert.equal(server.authAttempts, 1)
  assert.deepEqual(server.selectedDbs, [4])

  // Error reply rejects with RedisReplyError
  await assert.rejects(() => client.command(['NO_SUCH_CMD']), RedisReplyError)

  // Drop connection and verify automatic reconnect succeeds on next command
  server.dropAllConnections()
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(await client.command(['GET', 'greet']), '你好世界')
  assert.ok(server.authAttempts >= 2)
})

test('RedisRealtimeDriver supports cross-node pub/sub fan-out with echo suppression, Lua rate limits, WS tickets (GETDEL + Lua fallback), ephemeral KV, and locks', async () => {
  const server = await startMockRedisServer()
  cleanups.push(() => server.close())

  const ctxA = new Context()
  const ctxB = new Context()
  await ctxA.plugin(redisRealtimePlugin, { url: server.url, prefix: 'test:', nodeId: 'node-a', keepAliveIntervalMs: 0 })
  await ctxB.plugin(redisRealtimePlugin, { url: server.url, prefix: 'test:', nodeId: 'node-b', keepAliveIntervalMs: 0 })
  cleanups.push(() => ctxA.fiber.dispose())
  cleanups.push(() => ctxB.fiber.dispose())

  const rtA = getRealtimePort(ctxA) as unknown as redisRealtimePlugin.RedisRealtimeDriver
  const rtB = getRealtimePort(ctxB) as unknown as redisRealtimePlugin.RedisRealtimeDriver
  assert.equal(rtA.driver, 'redis')
  assert.equal(rtA.isDistributed, true)

  // Cross-node pub/sub + echo suppression
  const receivedA: unknown[] = []
  const receivedB: unknown[] = []
  const unsubA = rtA.subscribe('biu:ws:broadcast', (msg) => receivedA.push(msg))
  const unsubB = rtB.subscribe('biu:ws:broadcast', (msg) => receivedB.push(msg))
  await Promise.all([rtA.waitUntilSubscribed('biu:ws:broadcast'), rtB.waitUntilSubscribed('biu:ws:broadcast')])

  await rtA.publish('biu:ws:broadcast', { kind: 'ping', seq: 1 })
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(receivedA.length, 1, 'origin node must deliver locally once without echoing its own Redis message')
  assert.equal(receivedB.length, 1, 'peer node must receive cross-node message')
  assert.equal((receivedB[0] as { originNodeId?: string }).originNodeId, 'node-a')

  unsubB()
  await new Promise((r) => setTimeout(r, 20))
  await rtA.publish('biu:ws:broadcast', { kind: 'ping', seq: 2 })
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(receivedA.length, 2)
  assert.equal(receivedB.length, 1, 'unsubscribed peer must stop receiving messages')
  unsubA()

  // Cross-node single-use WS ticket
  const now = Date.now()
  const issued = await rtA.issueWsTicket({
    accountId: 'acc-1',
    workspaceId: 'ws-1',
    sessionToken: 'tok-1',
    ttlMs: 15_000,
    now,
  })
  const consumed = await rtB.consumeWsTicket(issued.ticket, now + 500)
  assert.deepEqual(consumed, { accountId: 'acc-1', workspaceId: 'ws-1', sessionToken: 'tok-1', exp: now + 15_000 })
  assert.equal(await rtA.consumeWsTicket(issued.ticket, now + 500), null, 'ticket must be single-use across nodes')

  // Multi-node global sliding-window rate limit
  const r1 = await rtA.checkRateLimit('auth:10.0.0.1', { windowMs: 60_000, maxAttempts: 2, now })
  const r2 = await rtB.checkRateLimit('auth:10.0.0.1', { windowMs: 60_000, maxAttempts: 2, now: now + 100 })
  const r3 = await rtA.checkRateLimit('auth:10.0.0.1', { windowMs: 60_000, maxAttempts: 2, now: now + 200 })
  assert.deepEqual(r1, { allowed: true, remaining: 1, retryAfterSec: 0 })
  assert.deepEqual(r2, { allowed: true, remaining: 0, retryAfterSec: 0 })
  assert.equal(r3.allowed, false)
  assert.ok(r3.retryAfterSec >= 1)

  // Ephemeral KV across nodes
  await rtA.setEphemeral('presence:u1', 'online', 5_000)
  assert.equal(await rtB.getEphemeral('presence:u1'), 'online')
  await rtB.deleteEphemeral('presence:u1')
  assert.equal(await rtA.getEphemeral('presence:u1'), null)

  // Distributed owner-checked locks
  assert.equal(await rtA.acquireLock('doc:1', 'owner-a', 5_000), true)
  assert.equal(await rtB.acquireLock('doc:1', 'owner-b', 5_000), false)
  assert.equal(await rtB.releaseLock('doc:1', 'owner-b'), false)
  assert.equal(await rtA.releaseLock('doc:1', 'owner-a'), true)
  assert.equal(await rtB.acquireLock('doc:1', 'owner-b', 5_000), true)

  // Verify Redis <6.2 GETDEL Lua fallback
  const legacyServer = await startMockRedisServer({ disableGetDel: true })
  cleanups.push(() => legacyServer.close())
  const ctxLegacy = new Context()
  await ctxLegacy.plugin(redisRealtimePlugin, { url: legacyServer.url, keepAliveIntervalMs: 0 })
  cleanups.push(() => ctxLegacy.fiber.dispose())
  const rtLegacy = getRealtimePort(ctxLegacy)!
  const tLegacy = await rtLegacy.issueWsTicket({
    accountId: 'acc-legacy',
    workspaceId: 'ws-legacy',
    sessionToken: 'tok-legacy',
    ttlMs: 10_000,
    now,
  })
  assert.equal((await rtLegacy.consumeWsTicket(tLegacy.ticket, now + 100))?.accountId, 'acc-legacy')
  assert.equal(await rtLegacy.consumeWsTicket(tLegacy.ticket, now + 100), null)
})

test('RedisAgentDispatchDriver orchestrates cloud-api <-> cloud-worker execution, tenant scope, error propagation, and cross-node cancel', async () => {
  const server = await startMockRedisServer()
  cleanups.push(() => server.close())

  // API node (producer, workerEnabled: false)
  const apiCtx = new Context()
  await apiCtx.plugin(redisDispatchPlugin, {
    url: server.url,
    prefix: 'cluster:',
    workerEnabled: false,
    dispatchTimeoutMs: 5_000,
    keepAliveIntervalMs: 0,
  })
  cleanups.push(() => apiCtx.fiber.dispose())

  // Worker node (consumer, workerEnabled: true) with mock agents port
  const workerCtx = new Context()
  const observed: Array<{ sessionId: string; prompt: string; accountId: string; workspaceId: string }> = []
  let cancelCalledFor: string | null = null
  let resolveSlowTurn!: (v: { text: string; steps: unknown[] }) => void
  let slowTurnStarted!: () => void
  const slowTurnStartedPromise = new Promise<void>((r) => {
    slowTurnStarted = r
  })

  const handles = new Map<string, {
    sessionId: string
    send: (prompt: string) => Promise<{ text: string; steps: unknown[] }>
    cancel: () => void
  }>()

  workerCtx.provide('agents' as never, {
    get: (id: string) => handles.get(id),
    create: async (id = 'auto') => {
      const handle = {
        sessionId: id,
        send: async (prompt: string) => {
          observed.push({
            sessionId: id,
            prompt,
            accountId: currentAccountId(),
            workspaceId: currentRequestWorkspaceId(),
          })
          if (prompt === 'fail-now') {
            throw new Error('simulated worker llm failure')
          }
          if (prompt === 'slow-turn') {
            slowTurnStarted()
            return await new Promise<{ text: string; steps: unknown[] }>((resolve) => {
              resolveSlowTurn = resolve
            })
          }
          return { text: `worker-reply:${prompt}`, steps: [{ n: 1 }, { n: 2 }] }
        },
        cancel: () => {
          cancelCalledFor = id
          resolveSlowTurn?.({ text: 'cancelled', steps: [] })
        },
      }
      handles.set(id, handle)
      return handle
    },
  } as never)

  await workerCtx.plugin(redisDispatchPlugin, {
    url: server.url,
    prefix: 'cluster:',
    workerEnabled: true,
    workerConcurrency: 4,
    brpopTimeoutSec: 1,
    keepAliveIntervalMs: 0,
  })
  cleanups.push(() => workerCtx.fiber.dispose())

  const apiDispatch = getAgentDispatchPort(apiCtx) as unknown as redisDispatchPlugin.RedisAgentDispatchDriver
  const workerDispatch = getAgentDispatchPort(workerCtx) as unknown as redisDispatchPlugin.RedisAgentDispatchDriver
  assert.equal(apiDispatch.driver, 'redis')
  assert.equal(apiDispatch.isDistributed, true)
  await workerDispatch.waitUntilWorkerReady()

  // Happy path cloud-api -> cloud-worker turn with tenant AsyncLocalStorage propagation
  const res = await apiDispatch.dispatchSessionTurn({
    sessionId: 'sess-101',
    prompt: 'hello worker',
    accountId: 'acc-42',
    workspaceId: 'ws-99',
  })
  assert.deepEqual(res, { text: 'worker-reply:hello worker', sessionId: 'sess-101', steps: 2 })
  assert.deepEqual(observed[0], {
    sessionId: 'sess-101',
    prompt: 'hello worker',
    accountId: 'acc-42',
    workspaceId: 'ws-99',
  })

  // Worker error propagation
  await assert.rejects(
    () => apiDispatch.dispatchSessionTurn({ sessionId: 'sess-101', prompt: 'fail-now' }),
    /simulated worker llm failure/,
  )

  // Cross-node cancel flow
  const slowPending = apiDispatch.dispatchSessionTurn({ sessionId: 'sess-cancel', prompt: 'slow-turn' })
  await slowTurnStartedPromise
  assert.equal(await apiDispatch.cancelSessionTurn('sess-cancel'), true)
  const slowResult = await slowPending
  assert.equal(cancelCalledFor, 'sess-cancel')
  assert.equal(slowResult.text, 'cancelled')
})

test('RedisAgentDispatchDriver supports localFallback when worker is disabled and local agents exist', async () => {
  const server = await startMockRedisServer()
  cleanups.push(() => server.close())

  const ctx = new Context()
  ctx.provide('agents' as never, {
    get: () => undefined,
    create: async (id = 's') => ({
      sessionId: id,
      send: async (prompt: string) => ({ text: `local:${prompt}`, steps: [1] }),
    }),
  } as never)

  await ctx.plugin(redisDispatchPlugin, {
    url: server.url,
    workerEnabled: false,
    localFallback: true,
    keepAliveIntervalMs: 0,
  })
  cleanups.push(() => ctx.fiber.dispose())

  const dispatch = getAgentDispatchPort(ctx)!
  const res = await dispatch.dispatchSessionTurn({ sessionId: 'sess-local', prompt: 'hi' })
  assert.deepEqual(res, { text: 'local:hi', sessionId: 'sess-local', steps: 1 })
})
