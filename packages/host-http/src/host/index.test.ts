import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import { WebSocket } from 'ws'
import * as http from './index.ts'
import { deliverTenantEvent } from './index.ts'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'

async function freePort() {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        reject(new Error('no port'))
        return
      }
      const port = addr.port
      server.close((error) => (error ? reject(error) : resolve(port)))
    })
    server.on('error', reject)
  })
}

test('port zero reports the actual bound port', async () => {
  const base = await mkdtemp(join(tmpdir(), 'cordis-http-dynamic-'))
  const publicDir = join(base, 'public')
  await mkdir(publicDir, { recursive: true })
  await writeFile(join(publicDir, 'index.html'), '<html>dynamic</html>')
  const ctx = new Context()
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir, sharePort: 0 })
  try {
    const port = await ready
    assert.ok(port > 0)
    const response = await fetch(`http://127.0.0.1:${port}/`)
    assert.equal(response.status, 200)
    assert.match(await response.text(), /dynamic/)
  } finally {
    await fiber.dispose()
  }
})

test('missing hashed assets 404 instead of falling back to index html', async () => {
  const base = await mkdtemp(join(tmpdir(), 'cordis-http-asset-'))
  const publicDir = join(base, 'public')
  await mkdir(publicDir, { recursive: true })
  await writeFile(join(publicDir, 'index.html'), '<html>app</html>')
  const ctx = new Context()
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir, sharePort: 0 })
  try {
    const port = await ready
    const missing = await fetch(`http://127.0.0.1:${port}/assets/data-sidebar-missing.js`)
    assert.equal(missing.status, 404)
    assert.doesNotMatch(missing.headers.get('content-type') ?? '', /text\/html/)
    const page = await fetch(`http://127.0.0.1:${port}/plugins`)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /app/)
  } finally {
    await fiber.dispose()
  }
})

test('sharing can reuse the authenticated workstation listener', async () => {
  const previous = process.env.SHARE_PORT
  const port = await freePort()
  const ctx = new Context()
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port: actual }) => resolve(actual)))
  const shareReady = new Promise<number>((resolve) => ctx.on('http/share-ready', ({ port: actual }) => resolve(actual)))
  const fiber = await ctx.plugin(http, { port, host: '127.0.0.1', sharePort: port })
  try {
    const [actual, share] = await Promise.all([ready, shareReady])
    assert.equal(actual, port)
    assert.equal(share, port)
    assert.equal(process.env.SHARE_PORT, String(port))
  } finally {
    await fiber.dispose()
    if (previous === undefined) delete process.env.SHARE_PORT
    else process.env.SHARE_PORT = previous
  }
})

test('occupied requested port falls back when enabled', async () => {
  const blocker = createServer()
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject)
    blocker.listen(0, '127.0.0.1', () => resolve())
  })
  const address = blocker.address()
  assert.ok(address && typeof address !== 'string')
  const ctx = new Context()
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  const fiber = await ctx.plugin(http, {
    port: address.port,
    host: '127.0.0.1',
    fallbackPort: true,
    sharePort: 0,
  })
  try {
    const port = await ready
    assert.notEqual(port, address.port)
    assert.ok(port > 0)
  } finally {
    await fiber.dispose()
    await new Promise<void>((resolve, reject) => blocker.close((error) => (error ? reject(error) : resolve())))
  }
})

test('an occupied extra share port is not opened', async () => {
  const blocker = createServer()
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject)
    blocker.listen(0, '127.0.0.1', () => resolve())
  })
  const address = blocker.address()
  assert.ok(address && typeof address !== 'string')
  const ctx = new Context()
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  const fiber = await ctx.plugin(http, {
    port: 0,
    host: '127.0.0.1',
    fallbackPort: false,
    sharePort: address.port,
    shareHost: '127.0.0.1',
  })
  try {
    const port = await ready
    assert.notEqual(port, address.port)
    assert.ok(port > 0)
    const held = blocker.address()
    assert.ok(held && typeof held !== 'string' && held.port === address.port)
  } finally {
    await fiber.dispose()
    await new Promise<void>((resolve, reject) => blocker.close((error) => (error ? reject(error) : resolve())))
  }
})

test('extra ws path does not abort the hub /ws handshake', async () => {
  const base = await mkdtemp(join(tmpdir(), 'cordis-http-ws-'))
  const publicDir = join(base, 'public')
  await mkdir(publicDir, { recursive: true })
  await writeFile(join(publicDir, 'index.html'), '<html></html>')
  const port = await freePort()
  const ctx = new Context()
  const ready = new Promise<void>((resolve) => {
    ctx.on('http/ready', () => resolve())
  })
  const fiber = await ctx.plugin(http, { port, host: '127.0.0.1', publicDir })
  await ready
  try {
    ctx.http.ws('/ws/plugin-extra', (socket) => {
      socket.send('pty')
    })

    const hub = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
      ws.on('message', (raw) => {
        resolve(String(raw))
        ws.close()
      })
      ws.on('error', reject)
    })
    assert.match(hub, /"type":"hello"/)

    const extra = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/plugin-extra`)
      ws.on('message', (raw) => {
        resolve(String(raw))
        ws.close()
      })
      ws.on('error', reject)
    })
    assert.equal(extra, 'pty')
  } finally {
    await fiber.dispose()
  }
})

test('share routes stay on the workstation port', async () => {
  const base = await mkdtemp(join(tmpdir(), 'cordis-http-share-'))
  const publicDir = join(base, 'public')
  await mkdir(publicDir, { recursive: true })
  await writeFile(join(publicDir, 'index.html'), '<html>app</html>')
  const port = await freePort()
  const unused = await freePort()
  const ctx = new Context()
  const ready = new Promise<void>((resolve) => {
    ctx.on('http/ready', () => resolve())
  })
  const fiber = await ctx.plugin(http, { port, host: '127.0.0.1', publicDir, sharePort: unused, shareHost: '127.0.0.1' })
  await ready
  ctx.http.route('GET', '/api/db/list', (route) => {
    route.send(200, { leaked: true })
  })
  ctx.http.route('GET', '/api/share/:token', (route) => {
    route.send(200, { token: route.params.token })
  })
  try {
    const share = await fetch(`http://127.0.0.1:${port}/api/share/abc`)
    assert.equal(share.status, 200)
    assert.equal((await share.json()).token, 'abc')
    const local = await fetch(`http://127.0.0.1:${port}/api/db/list`)
    assert.equal(local.status, 200)
    const extra = await fetch(`http://127.0.0.1:${unused}/api/share/abc`).catch((error: Error) => error)
    assert.ok(extra instanceof Error)
  } finally {
    await fiber.dispose()
  }
})

test('workspace sockets only receive their own tenant events', () => {
  const ada = { workspaceId: 'ws_a', accountId: 'ada' }
  assert.equal(deliverTenantEvent(ada, 'database', { workspaceId: 'ws_a' }), true)
  assert.equal(deliverTenantEvent(ada, 'database', { workspaceId: 'ws_a', accountId: 'bob' }), true)
  assert.equal(deliverTenantEvent(ada, 'database', { workspaceId: 'ws_b' }), false)
  assert.equal(deliverTenantEvent(ada, 'session', { workspaceId: 'ws_a', accountId: 'bob' }), false)
  assert.equal(deliverTenantEvent(ada, 'session', { workspaceId: 'ws_a', accountId: 'ada' }), true)
  assert.equal(deliverTenantEvent(ada, 'session'), false)
  assert.equal(deliverTenantEvent({}, 'database', { workspaceId: 'ws_b' }), true)
  assert.equal(deliverTenantEvent(ada, 'clock', { workspaceId: 'ws_b' }), true)
})

test('online HTTP and WebSocket enforce account and workspace boundaries', async () => {
  const previous = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  const base = await mkdtemp(join(tmpdir(), 'cordis-http-tenant-'))
  const publicDir = join(base, 'public')
  await mkdir(publicDir, { recursive: true })
  await writeFile(join(publicDir, 'index.html'), '<html></html>')
  const memberships = new Set(['ada:ws-a', 'bob:ws-b'])
  const validTokens = new Set(['ada-token', 'bob-token'])
  const ctx = new Context()
  class FakeAccount extends Service {
    store = {
      accountByTokenAsync: async (token: string) =>
        validTokens.has(token) ? token === 'ada-token' ? { id: 'ada' } : { id: 'bob' } : null,
      isMemberAsync: async (accountId: string, workspaceId: string) => memberships.has(`${accountId}:${workspaceId}`),
      activeWorkspaceIdAsync: async () => (currentAccountId() === 'ada' ? 'ws-a' : null),
      tenantForRecordAsync: async (_collection: string, recordId: string) =>
        recordId === 'session-a' ? { workspaceId: 'ws-a', accountId: 'ada' } : null,
    }
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(FakeAccount)
  const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir, sharePort: 0 })
  const port = await ready
  ctx.http.route('GET', '/api/db/list', (route) => route.send(200, { ok: true }))
  ctx.http.route('GET', '/api/account/me', (route) => route.send(200, { id: 'ada' }))
  ctx.http.ws('/ws/plugin-extra', (socket) => socket.send('secured'))
  try {
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/db/list`)).status, 401)
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/db/list`, { headers: { Authorization: 'Bearer ada-token' } })).status, 200)
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/db/list`, { headers: { Authorization: 'Bearer bob-token' } })).status, 400)
    assert.equal(
      (
        await fetch(`http://127.0.0.1:${port}/api/db/list`, {
          headers: { Authorization: 'Bearer ada-token', 'X-Biu-Workspace-Id': 'ws-b' },
        })
      )      .status,
      403,
    )
    assert.equal(
      (
        await fetch(`http://127.0.0.1:${port}/api/account/me`, {
          headers: { Authorization: 'Bearer ada-token', 'X-Biu-Workspace-Id': 'ws-missing' },
        })
      ).status,
      200,
    )
    assert.equal(
      (
        await fetch(`http://127.0.0.1:${port}/api/db/list`, {
          headers: { Authorization: 'Bearer ada-token', 'X-Biu-Workspace-Id': 'ws-a' },
        })
      ).status,
      200,
    )
    const unauthenticatedWs = await new Promise<number>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/plugin-extra`)
      socket.once('close', (code) => resolve(code))
    })
    assert.equal(unauthenticatedWs, 4401)
    const securedWs = await new Promise<string>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/plugin-extra?workspaceId=ws-a`, {
        headers: { Cookie: 'biu_account=ada-token' },
      })
      socket.once('message', (raw) => {
        resolve(String(raw))
        socket.close()
      })
      socket.once('error', reject)
    })
    assert.equal(securedWs, 'secured')
    const previewWs = await new Promise<number>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/plugin-extra?landingPreview=1&workspaceId=ws-a`, {
        headers: { Cookie: 'biu_account=ada-token' },
      })
      socket.once('close', (code) => resolve(code))
    })
    assert.equal(previewWs, 4401)
    const legacyWs = await new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?workspaceId=ws-a`, {
        headers: { Cookie: 'biu_legacy_account=ada-token' },
      })
      socket.once('message', () => resolve(socket))
      socket.once('error', reject)
    })
    legacyWs.close()

    const connect = (token: string, workspaceId: string) =>
      new Promise<WebSocket>((resolve, reject) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?workspaceId=${workspaceId}`, {
          headers: { Cookie: `biu_account=${token}` },
        })
        socket.once('message', () => resolve(socket))
        socket.once('error', reject)
      })
    const [ada, bob] = await Promise.all([connect('ada-token', 'ws-a'), connect('bob-token', 'ws-b')])
    const inferredSessionMessage = new Promise<string>((resolve) => ada.once('message', (raw) => resolve(String(raw))))
    ctx.http.broadcast('session', { agentId: 'session-a', event: { type: 'done' } })
    assert.match(await inferredSessionMessage, /"agentId":"session-a"/)
    const inferredAgentMessage = new Promise<string>((resolve) => ada.once('message', (raw) => resolve(String(raw))))
    ctx.http.broadcast('agent', { agentId: 'session-a', status: 'running' })
    assert.match(await inferredAgentMessage, /"running"/)
    const inferredInboxMessage = new Promise<string>((resolve) => ada.once('message', (raw) => resolve(String(raw))))
    ctx.http.broadcast('inbox', { agentId: 'session-a', inbox: [] })
    assert.match(await inferredInboxMessage, /"inbox"/)
    const inferredApprovalMessage = new Promise<string>((resolve) => ada.once('message', (raw) => resolve(String(raw))))
    ctx.http.broadcast('approval', { agentId: 'session-a', pending: true })
    assert.match(await inferredApprovalMessage, /"agentId":"session-a"/)
    const adaMessage = new Promise<string>((resolve) => ada.once('message', (raw) => resolve(String(raw))))
    let bobReceived = false
    bob.once('message', () => {
      bobReceived = true
    })
    ctx.http.broadcast('database', { changed: true }, 'ws-a')
    assert.match(await adaMessage, /"changed":true/)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(bobReceived, false)
    const bobAccountMessage = new Promise<string>((resolve) => bob.once('message', (raw) => resolve(String(raw))))
    ctx.http.broadcastAccount('bob', 'inbox', { accountOnly: true })
    assert.match(await bobAccountMessage, /"accountOnly":true/)
    const bobClosed = new Promise<number>((resolve) => bob.once('close', (code) => resolve(code)))
    validTokens.delete('bob-token')
    ctx.http.disconnectRevokedSessions('bob')
    assert.equal(await bobClosed, 4401)
    const closed = new Promise<number>((resolve) => ada.once('close', (code) => resolve(code)))
    memberships.delete('ada:ws-a')
    ctx.http.disconnectTenant('ada', 'ws-a')
    assert.equal(await closed, 4403)
  } finally {
    await fiber.dispose()
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
  }
})

test('local HTTP uses the active workspace when the header is missing', async () => {
  const previous = process.env.BIU_ONLINE
  delete process.env.BIU_ONLINE
  const base = await mkdtemp(join(tmpdir(), 'cordis-http-local-ws-'))
  const publicDir = join(base, 'public')
  await mkdir(publicDir, { recursive: true })
  await writeFile(join(publicDir, 'index.html'), '<html></html>')
  const ctx = new Context()
  class FakeAccount extends Service {
    store = {
      accountByTokenAsync: async (token: string) => (token === 'ada-token' ? { id: 'ada' } : null),
      isMemberAsync: async (accountId: string, workspaceId: string) => accountId === 'ada' && workspaceId === 'ws-local',
      activeWorkspaceIdAsync: async () => (currentAccountId() === 'ada' ? 'ws-local' : null),
    }
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(FakeAccount)
  const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir, sharePort: 0 })
  const port = await ready
  ctx.http.route('GET', '/api/db/workspace', (route) => {
    route.send(200, { workspaceId: currentRequestWorkspaceId() })
  })
  try {
    const missing = await fetch(`http://127.0.0.1:${port}/api/db/workspace`, {
      headers: { Authorization: 'Bearer ada-token' },
    })
    assert.equal(missing.status, 200)
    assert.equal((await missing.json()).workspaceId, 'ws-local')
    const src = readFileSync(join(import.meta.dirname, 'http-router.ts'), 'utf8')
    assert.doesNotMatch(src, /if \(!isOnlineRuntime\(\) \|\| !accountId\) return ''/)
    assert.match(src, /hasAccountSystem &&[\s\S]*!requestedWorkspace/)
  } finally {
    await fiber.dispose()
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
  }
})

test('host prefers dist after vite build unless BIU_PUBLIC_DIR is set', () => {
  const src = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8')
  assert.match(src, /BIU_PUBLIC_DIR/)
  assert.match(src, /existsSync\(join\(dist, 'index.html'\)\)/)
})

test('index html is painted with the profile theme', () => {
  const src = readFileSync(join(import.meta.dirname, 'http-static.ts'), 'utf8')
  assert.match(src, /paintDocumentTheme/)
  assert.match(src, /profilePath\(\)/)
  assert.match(http.paintDocumentTheme('<html class="light" data-theme-source="static"><meta name="color-scheme" content="light">', 'dark'), /class="dark" data-theme-source="server"/)
})

test('direct cloud transport: /api/asset-ticket authorizes GET /api/db/file/* and custom ctx.http.ws binds tenant scope', async () => {
  const previous = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  const base = await mkdtemp(join(tmpdir(), 'cordis-http-direct-cloud-'))
  const publicDir = join(base, 'public')
  await mkdir(publicDir, { recursive: true })
  await writeFile(join(publicDir, 'index.html'), '<html></html>')

  const ctx = new Context()
  const port = await freePort()
  const fiber = ctx.plugin(http, { port, host: '127.0.0.1', publicDir, fallbackPort: false })
  try {
    await new Promise<void>((resolve) => {
      const dispose = ctx.on('http/ready', () => {
        dispose()
        resolve()
      })
    })
    class StubAccount extends Service {
      store = {
        accountByTokenAsync: async (t: string) => (t === 'cloud-token' ? { id: 'acc-cloud' } : null),
        isMemberAsync: async (acc: string, ws: string) => acc === 'acc-cloud' && ws === 'ws-cloud',
        activeWorkspaceIdAsync: async () => 'ws-cloud',
      }
      constructor(c: Context) {
        super(c, 'account')
      }
    }
    ctx.plugin(StubAccount)

    let seenAssetActor = ''
    let seenAssetWs = ''
    ctx.http.route('GET', '/api/db/file/:name', (route) => {
      seenAssetActor = currentAccountId()
      seenAssetWs = currentRequestWorkspaceId()
      route.send(200, { ok: true, name: route.params.name })
    })

    let seenCustomWsActor = ''
    let seenCustomWsWorkspace = ''
    ctx.http.ws('/ws/custom', (socket) => {
      seenCustomWsActor = currentAccountId()
      seenCustomWsWorkspace = currentRequestWorkspaceId()
      socket.send(JSON.stringify({ actor: seenCustomWsActor, workspaceId: seenCustomWsWorkspace }))
    })

    // 1. Unauthenticated asset request rejected
    const unauth = await fetch(`http://127.0.0.1:${port}/api/db/file/pic.png`)
    assert.equal(unauth.status, 401)

    // 2. Mint short-lived asset ticket and load asset directly without Authorization header
    const ticketRes = await fetch(`http://127.0.0.1:${port}/api/asset-ticket`, {
      headers: { Authorization: 'Bearer cloud-token', 'X-Biu-Workspace-Id': 'ws-cloud' },
    })
    assert.equal(ticketRes.status, 200)
    const ticket = (await ticketRes.json()) as { uid: string; ws: string; exp: number; sig: string }
    const fileRes = await fetch(
      `http://127.0.0.1:${port}/api/db/file/pic.png?uid=${ticket.uid}&ws=${ticket.ws}&exp=${ticket.exp}&sig=${ticket.sig}`,
    )
    assert.equal(fileRes.status, 200)
    assert.equal(seenAssetActor, 'acc-cloud')
    assert.equal(seenAssetWs, 'ws-cloud')

    // 3. Custom WS route binds authenticated tenant AsyncLocalStorage directly via ?token=&workspaceId=
    const wsClient = new WebSocket(`ws://127.0.0.1:${port}/ws/custom?workspaceId=ws-cloud&token=cloud-token`)
    const msg = await new Promise<{ actor: string; workspaceId: string }>((resolve, reject) => {
      wsClient.once('message', (raw) => resolve(JSON.parse(String(raw))))
      wsClient.once('error', reject)
    })
    assert.deepEqual(msg, { actor: 'acc-cloud', workspaceId: 'ws-cloud' })
    wsClient.close()
  } finally {
    await fiber.dispose()
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
  }
})

test('shared cloud agent broadcasts session events to authorized collaborators but not unauthorized members', async () => {
  const previous = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  const base = await mkdtemp(join(tmpdir(), 'cordis-http-shared-session-'))
  const publicDir = join(base, 'public')
  await mkdir(publicDir, { recursive: true })
  await writeFile(join(publicDir, 'index.html'), '<html></html>')
  const ctx = new Context()
  class SharedAccount extends Service {
    store = {
      accountByTokenAsync: async (t: string) =>
        t === 'owner-tok' ? { id: 'owner' } : t === 'collab-tok' ? { id: 'collab' } : t === 'other-tok' ? { id: 'other' } : null,
      isMemberAsync: async (_acc: string, ws: string) => ws === 'ws-shared',
      activeWorkspaceIdAsync: async () => 'ws-shared',
      tenantForRecordAsync: async (_col: string, id: string) => (id === 's-shared' ? { workspaceId: 'ws-shared', accountId: 'owner' } : null),
      canReadRecordAsync: async (_col: string, id: string) => {
        const caller = currentAccountId()
        return id === 's-shared' && (caller === 'owner' || caller === 'collab')
      },
    }
    constructor(c: Context) {
      super(c, 'account')
    }
  }
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(SharedAccount)
  const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir, sharePort: 0 })
  const port = await ready
  try {
    const connect = (token: string) =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?workspaceId=ws-shared`, {
          headers: { Authorization: `Bearer ${token}` },
        })
        ws.once('message', () => resolve(ws))
        ws.once('error', reject)
      })
    const [ownerWs, collabWs, otherWs] = await Promise.all([connect('owner-tok'), connect('collab-tok'), connect('other-tok')])
    const ownerGot = new Promise<string>((resolve) => ownerWs.once('message', (raw) => resolve(String(raw))))
    const collabGot = new Promise<string>((resolve) => collabWs.once('message', (raw) => resolve(String(raw))))
    let otherReceived = false
    otherWs.once('message', () => {
      otherReceived = true
    })
    ctx.http.broadcast('session', { agentId: 's-shared', event: { type: 'assistant/chunk', seq: 5, text: 'hi' } })
    assert.match(await ownerGot, /"agentId":"s-shared"/)
    assert.match(await collabGot, /"agentId":"s-shared"/)
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(otherReceived, false)
    ownerWs.close()
    collabWs.close()
    otherWs.close()
  } finally {
    await fiber.dispose()
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
  }
})

test('unmatched GET /api/* returns 404 directly without proxying to SHARE_PROXY_UI', async () => {
  const previousProxy = process.env.SHARE_PROXY_UI
  let upstreamHits = 0
  const upstream = createServer((_req, res) => {
    upstreamHits += 1
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html>vite</html>')
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()))
  const upstreamAddr = upstream.address()
  const upstreamPort = typeof upstreamAddr === 'object' && upstreamAddr ? upstreamAddr.port : 0
  process.env.SHARE_PROXY_UI = `http://127.0.0.1:${upstreamPort}`

  const base = await mkdtemp(join(tmpdir(), 'cordis-http-api-404-'))
  const publicDir = join(base, 'public')
  await mkdir(publicDir, { recursive: true })
  const ctx = new Context()
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir, sharePort: 0 })
  try {
    const port = await ready
    const missingApi = await fetch(`http://127.0.0.1:${port}/api/account/members`)
    assert.equal(missingApi.status, 404)
    assert.equal(upstreamHits, 0)
    const body = (await missingApi.json()) as { error?: string }
    assert.match(body.error ?? '', /not found/)
  } finally {
    await fiber.dispose()
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
    if (previousProxy === undefined) delete process.env.SHARE_PROXY_UI
    else process.env.SHARE_PROXY_UI = previousProxy
  }
})

test('account control routes recover from stale x-biu-workspace-id while tenant routes still 403', async () => {
  const base = await mkdtemp(join(tmpdir(), 'cordis-http-stale-ws-'))
  const publicDir = join(base, 'public')
  await mkdir(publicDir, { recursive: true })
  await writeFile(join(publicDir, 'index.html'), '<html></html>')
  const ctx = new Context()
  class FakeAccount extends Service {
    store = {
      accountByTokenAsync: async (token: string) => (token === 'ada-token' ? { id: 'ada' } : null),
      isMemberAsync: async (accountId: string, workspaceId: string) =>
        accountId === 'ada' && (workspaceId === 'ws-a' || workspaceId === 'ws-b'),
      activeWorkspaceIdAsync: async () => currentRequestWorkspaceId() || 'ws-b',
    }
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(FakeAccount)
  const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir, sharePort: 0 })
  const port = await ready
  ctx.http.route('GET', '/api/account/active', (route) => {
    route.send(200, { workspaceId: currentRequestWorkspaceId() || 'ws-b' })
  })
  ctx.http.route('GET', '/api/db/records', (route) => {
    route.send(200, { workspaceId: currentRequestWorkspaceId() })
  })
  try {
    // 1. 合法标签页头按各自空间隔离返回
    const tabA = await fetch(`http://127.0.0.1:${port}/api/account/active`, {
      headers: { Authorization: 'Bearer ada-token', 'x-biu-workspace-id': 'ws-a' },
    })
    assert.equal(tabA.status, 200)
    assert.equal((await tabA.json()).workspaceId, 'ws-a')

    // 2. 失效/被移除的旧空间头：账号控制接口自动清空无效头并回退默认空间
    const staleActive = await fetch(`http://127.0.0.1:${port}/api/account/active`, {
      headers: { Authorization: 'Bearer ada-token', 'x-biu-workspace-id': 'ws-deleted' },
    })
    assert.equal(staleActive.status, 200)
    assert.equal((await staleActive.json()).workspaceId, 'ws-b')

    // 3. 租户业务数据接口仍严格拒绝非成员空间头（403）
    const staleDb = await fetch(`http://127.0.0.1:${port}/api/db/records`, {
      headers: { Authorization: 'Bearer ada-token', 'x-biu-workspace-id': 'ws-deleted' },
    })
    assert.equal(staleDb.status, 403)
  } finally {
    await fiber.dispose()
  }
})

test('CORS preflight allows X-Biu-Client-Id and X-Lan-Member for cross-origin cloud writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'biu-http-cors-client-id-'))
  await writeFile(join(dir, 'index.html'), '<html></html>')
  const ctx = new Context()
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: dir })
  const port = await ready
  try {
    const preflight = await fetch(`http://127.0.0.1:${port}/api/db/create`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://127.0.0.1:3151',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization, content-type, x-biu-client-id, x-biu-workspace-id',
      },
    })
    assert.equal(preflight.status, 204)
    const allowHeaders = (preflight.headers.get('access-control-allow-headers') ?? '').toLowerCase()
    assert.ok(allowHeaders.includes('x-biu-client-id'), `expected x-biu-client-id in ${allowHeaders}`)
    assert.ok(allowHeaders.includes('x-lan-member'), `expected x-lan-member in ${allowHeaders}`)
    assert.ok(allowHeaders.includes('x-biu-workspace-id'), `expected x-biu-workspace-id in ${allowHeaders}`)
  } finally {
    await fiber.dispose()
  }
})

test('A7: session-bound asset tickets are immediately rejected after session revocation and unbound v1 tickets are rejected when session store exists', async () => {
  const { signAssetTicket } = await import('./asset-ticket.ts')
  const previous = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  const base = await mkdtemp(join(tmpdir(), 'cordis-http-asset-revoke-'))
  const publicDir = join(base, 'public')
  await mkdir(publicDir, { recursive: true })
  await writeFile(join(publicDir, 'index.html'), '<html></html>')

  const ctx = new Context()
  const port = await freePort()
  const fiber = ctx.plugin(http, { port, host: '127.0.0.1', publicDir, fallbackPort: false })
  try {
    await new Promise<void>((resolve) => {
      const dispose = ctx.on('http/ready', () => {
        dispose()
        resolve()
      })
    })
    const activeSessions = new Set<string>(['ses-alice-1'])
    class SessionAwareAccount extends Service {
      store = {
        accountByTokenAsync: async (t: string) =>
          t === 'alice-session-token' && activeSessions.has('ses-alice-1') ? { id: 'acc-alice' } : null,
        sessionIdByTokenAsync: async (t: string) =>
          t === 'alice-session-token' && activeSessions.has('ses-alice-1') ? 'ses-alice-1' : null,
        isSessionActiveAsync: async (acc: string, sid: string) => acc === 'acc-alice' && activeSessions.has(sid),
        isMemberAsync: async (acc: string, ws: string) => acc === 'acc-alice' && ws === 'ws-alice',
        activeWorkspaceIdAsync: async () => 'ws-alice',
      }
      constructor(c: Context) {
        super(c, 'account')
      }
    }
    ctx.plugin(SessionAwareAccount)
    ctx.http.route('GET', '/api/db/file/:name', (route) => {
      route.send(200, { ok: true, name: route.params.name, actor: currentAccountId() })
    })

    // 1. Mint asset ticket while session is active -> works on GET /api/db/file/*
    const ticketRes = await fetch(`http://127.0.0.1:${port}/api/asset-ticket`, {
      headers: { Authorization: 'Bearer alice-session-token', 'X-Biu-Workspace-Id': 'ws-alice' },
    })
    assert.equal(ticketRes.status, 200)
    const ticket = (await ticketRes.json()) as { uid: string; ws: string; exp: number; sig: string; sid?: string }
    assert.equal(ticket.sid, 'ses-alice-1')
    const url = `http://127.0.0.1:${port}/api/db/file/secret.png?uid=${ticket.uid}&ws=${ticket.ws}&exp=${ticket.exp}&sig=${ticket.sig}`
    const okRes = await fetch(url)
    assert.equal(okRes.status, 200)

    // 2. Revoke the session (logout / password change) -> still-unexpired asset ticket MUST immediately return 401
    activeSessions.delete('ses-alice-1')
    const revokedRes = await fetch(url)
    assert.equal(revokedRes.status, 401)

    // 3. Unbound legacy v1 ticket (without sessionId) is also rejected when session store enforces isSessionActive
    const unbound = signAssetTicket({ accountId: 'acc-alice', workspaceId: 'ws-alice' })
    const unboundRes = await fetch(
      `http://127.0.0.1:${port}/api/db/file/secret.png?uid=${unbound.uid}&ws=${unbound.ws}&exp=${unbound.exp}&sig=${unbound.sig}`,
    )
    assert.equal(unboundRes.status, 401)
  } finally {
    await fiber.dispose()
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
  }
})

test('cookie-authenticated GET agent artifacts honor ?workspaceId and signed ticket workspace when account activeWorkspace differs', async () => {
  const base = await mkdtemp(join(tmpdir(), 'cordis-http-artifact-ws-'))
  const publicDir = join(base, 'public')
  await mkdir(publicDir, { recursive: true })
  await writeFile(join(publicDir, 'index.html'), '<html></html>')

  const ctx = new Context()
  const port = await freePort()
  const fiber = ctx.plugin(http, { port, host: '127.0.0.1', publicDir, fallbackPort: false })
  try {
    await new Promise<void>((resolve) => {
      const dispose = ctx.on('http/ready', () => {
        dispose()
        resolve()
      })
    })
    class MultiWsAccount extends Service {
      store = {
        accountByTokenAsync: async (t: string) => (t === 'tok-local' ? { id: 'acc-1' } : null),
        isMemberAsync: async (acc: string, ws: string) => acc === 'acc-1' && (ws === 'ws-local' || ws === 'ws-cloud'),
        activeWorkspaceIdAsync: async () => 'ws-cloud',
      }
      constructor(c: Context) {
        super(c, 'account')
      }
    }
    ctx.plugin(MultiWsAccount)
    ctx.http.route('GET', '/api/agents/:id/artifacts/:name', (route) => {
      route.send(200, { id: route.params.id, name: route.params.name, ws: currentRequestWorkspaceId() })
    })
    ctx.http.route('GET', '/api/agents', (route) => {
      route.send(200, { ws: currentRequestWorkspaceId() })
    })

    // 1. Cookie + ?workspaceId=ws-local resolves to ws-local instead of falling back to activeWorkspaceId (ws-cloud)
    const queryRes = await fetch(
      `http://127.0.0.1:${port}/api/agents/ag-1/artifacts/image-3.png?workspaceId=ws-local`,
      { headers: { Cookie: 'biu_account=tok-local' } },
    )
    assert.equal(queryRes.status, 200)
    assert.deepEqual(await queryRes.json(), { id: 'ag-1', name: 'image-3.png', ws: 'ws-local' })

    // 2. Non-member ?workspaceId is still rejected with 403
    const deniedRes = await fetch(
      `http://127.0.0.1:${port}/api/agents/ag-1/artifacts/image-3.png?workspaceId=ws-other`,
      { headers: { Cookie: 'biu_account=tok-local' } },
    )
    assert.equal(deniedRes.status, 403)

    // 3. Signed asset ticket workspace is honored even when biu_account cookie is also sent
    const ticketRes = await fetch(`http://127.0.0.1:${port}/api/asset-ticket`, {
      headers: { Authorization: 'Bearer tok-local', 'X-Biu-Workspace-Id': 'ws-local' },
    })
    assert.equal(ticketRes.status, 200)
    const ticket = (await ticketRes.json()) as { uid: string; ws: string; exp: number; sig: string }
    const signedWithCookie = await fetch(
      `http://127.0.0.1:${port}/api/agents/ag-1/artifacts/image-3.png?uid=${ticket.uid}&ws=${ticket.ws}&exp=${ticket.exp}&sig=${ticket.sig}`,
      { headers: { Cookie: 'biu_account=tok-local' } },
    )
    assert.equal(signedWithCookie.status, 200)
    assert.deepEqual(await signedWithCookie.json(), { id: 'ag-1', name: 'image-3.png', ws: 'ws-local' })

    // 4. Non-asset API routes do NOT accept ?workspaceId= query override
    const listRes = await fetch(`http://127.0.0.1:${port}/api/agents?workspaceId=ws-local`, {
      headers: { Cookie: 'biu_account=tok-local' },
    })
    assert.equal(listRes.status, 200)
    assert.deepEqual(await listRes.json(), { ws: 'ws-cloud' })
  } finally {
    await fiber.dispose()
  }
})
