// @vitest-environment node
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { BiuClient, EventStream, type WsFrame } from './client.ts'

interface Harness {
  server: Server
  wss: WebSocketServer
  sockets: WebSocket[]
  url: string
  /** Close code to use for the next connections instead of sending hello. */
  rejectWith?: number
  connections: number
}

const harnesses: Harness[] = []
const streams: EventStream[] = []

async function startServer(): Promise<Harness> {
  const server = createServer()
  const wss = new WebSocketServer({ server, path: '/ws' })
  const h: Harness = { server, wss, sockets: [], url: '', connections: 0 }
  wss.on('connection', (ws) => {
    h.connections++
    h.sockets.push(ws)
    if (h.rejectWith) {
      ws.close(h.rejectWith, 'nope')
      return
    }
    ws.send(JSON.stringify({ type: 'hello', payload: { workspaceId: 'w1', seq: h.connections } }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  h.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  harnesses.push(h)
  return h
}

function newStream(h: Harness) {
  const stream = new EventStream(new BiuClient({ host: h.url }))
  streams.push(stream)
  const frames: WsFrame[] = []
  stream.on((frame) => frames.push(frame))
  return { stream, frames }
}

async function waitFor(predicate: () => boolean, ms = 5_000) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error('waitFor timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

afterEach(async () => {
  for (const stream of streams.splice(0)) stream.close()
  for (const h of harnesses.splice(0)) {
    for (const ws of h.wss.clients) ws.terminate()
    await new Promise<void>((resolve) => h.server.close(() => resolve()))
  }
})

describe('EventStream auto-reconnect', () => {
  it('reconnects with backoff after a dropped socket and resumes frames', async () => {
    const h = await startServer()
    const { stream, frames } = newStream(h)
    const hello = await stream.connect({ autoReconnect: true, baseDelayMs: 20, maxDelayMs: 100 })
    expect(hello.seq).toBe(1)

    h.sockets[0]!.terminate()
    await waitFor(() => frames.some((f) => f.type === 'ws/reconnected'))

    const reconnecting = frames.find((f) => f.type === 'ws/reconnecting')
    expect(reconnecting?.payload).toMatchObject({ attempt: 1, delayMs: 20 })
    expect(typeof (reconnecting?.payload as { code: number }).code).toBe('number')
    const reconnected = frames.find((f) => f.type === 'ws/reconnected')
    expect(reconnected?.payload).toMatchObject({ attempt: 1, hello: { workspaceId: 'w1', seq: 2 } })
    expect(frames.some((f) => f.type === 'ws/closed')).toBe(false)

    h.sockets[1]!.send(JSON.stringify({ type: 'agent/event', payload: { n: 1 } }))
    await waitFor(() => frames.some((f) => f.type === 'agent/event'))
    expect(stream.isOpen).toBe(true)
  })

  it('backs off exponentially across failed attempts then gives up after maxRetries', async () => {
    const h = await startServer()
    const { stream, frames } = newStream(h)
    await stream.connect({ autoReconnect: true, baseDelayMs: 10, maxDelayMs: 25, maxRetries: 3 })
    h.server.close()
    for (const ws of h.wss.clients) ws.terminate()
    await waitFor(() => frames.some((f) => f.type === 'ws/closed'))
    const delays = frames.filter((f) => f.type === 'ws/reconnecting').map((f) => (f.payload as { delayMs: number }).delayMs)
    expect(delays).toEqual([10, 20, 25])
    expect(frames.at(-1)?.type).toBe('ws/closed')
  })

  it.each([4401, 4403])('does not retry on close code %i', async (code) => {
    const h = await startServer()
    const { stream, frames } = newStream(h)
    await stream.connect({ autoReconnect: true, baseDelayMs: 10 })
    h.sockets[0]!.close(code, 'denied')
    await waitFor(() => frames.some((f) => f.type === 'ws/closed'))
    expect(frames.find((f) => f.type === 'ws/closed')?.payload).toMatchObject({ code, reason: 'denied' })
    await new Promise((r) => setTimeout(r, 80))
    expect(frames.some((f) => f.type === 'ws/reconnecting')).toBe(false)
    expect(h.connections).toBe(1)
  })

  it('stops retrying when a reconnect handshake is rejected with 4401', async () => {
    const h = await startServer()
    const { stream, frames } = newStream(h)
    await stream.connect({ autoReconnect: true, baseDelayMs: 10 })
    h.rejectWith = 4401
    h.sockets[0]!.terminate()
    await waitFor(() => frames.some((f) => f.type === 'ws/closed'))
    expect(frames.find((f) => f.type === 'ws/closed')?.payload).toMatchObject({ code: 4401 })
    expect(frames.filter((f) => f.type === 'ws/reconnecting')).toHaveLength(1)
  })

  it('close() during backoff cancels the pending reconnect', async () => {
    const h = await startServer()
    const { stream, frames } = newStream(h)
    await stream.connect({ autoReconnect: true, baseDelayMs: 200 })
    h.sockets[0]!.terminate()
    await waitFor(() => frames.some((f) => f.type === 'ws/reconnecting'))
    stream.close()
    await new Promise((r) => setTimeout(r, 350))
    expect(h.connections).toBe(1)
    expect(frames.some((f) => f.type === 'ws/reconnected' || f.type === 'ws/closed')).toBe(false)
  })

  it('stays off by default: an unexpected close emits ws/closed only', async () => {
    const h = await startServer()
    const { stream, frames } = newStream(h)
    await stream.connect(2_000)
    h.sockets[0]!.terminate()
    await waitFor(() => frames.some((f) => f.type === 'ws/closed'))
    await new Promise((r) => setTimeout(r, 50))
    expect(frames.some((f) => f.type === 'ws/reconnecting')).toBe(false)
    expect(h.connections).toBe(1)
  })
})
