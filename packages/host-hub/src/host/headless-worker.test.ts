import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'vitest'
import { Context, Service } from 'cordis'
import * as tools from '@biu/host-tools'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import * as llm from '@biu/host-llm'
import * as agentLoop from '@biu/host-sessions/loop'
import * as agents from '@biu/host-sessions/agents'
import * as hubPlugin from './index.ts'
import * as fileSystemPlugin from '@biu/core-file-system/host'
import * as chatPlugin from '@biu/core-chat/host'
import * as channelsPlugin from '@biu/core-channels/host'
import * as editorPlugin from '@biu/core-editor/host'
import * as pluginSystemPlugin from '@biu/core-plugin-system/host'
import * as skillsPlugin from '@biu/core-skills'
import * as mascotPlugin from '@biu/public-mascot/host-easter-egg'

const ENV_KEYS = [
  'BIU_DATA_HOME',
  'BIU_SKILL_ROOT',
  'BIU_SKILLS_DIR',
  'BIU_PLUGIN_DIR',
  'BIU_PLUGIN_DEV_DIR',
  'BIU_PLUGIN_VERSIONS_DIR',
  'BIU_PLUGIN_STATE',
] as const

let tempDir = ''
let savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'biu-headless-worker-'))
  savedEnv = {}
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  process.env.BIU_DATA_HOME = join(tempDir, 'data')
  process.env.BIU_SKILL_ROOT = join(tempDir, 'skills')
  process.env.BIU_SKILLS_DIR = join(tempDir, 'legacy-skills')
  process.env.BIU_PLUGIN_DIR = join(tempDir, 'plugins')
  process.env.BIU_PLUGIN_DEV_DIR = join(tempDir, 'plugin-dev')
  process.env.BIU_PLUGIN_VERSIONS_DIR = join(tempDir, 'plugin-versions')
  process.env.BIU_PLUGIN_STATE = join(tempDir, 'plugins', 'store.json')
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  rmSync(tempDir, { recursive: true, force: true })
})

class FakeRealtime extends Service {
  published: Array<{ channel: string; payload: unknown }> = []

  constructor(ctx: Context) {
    super(ctx, 'realtime' as never)
  }

  publish(channel: string, payload: unknown) {
    this.published.push({ channel, payload })
  }
}

class FakeHttp extends Service {
  routes = new Map<string, (route: unknown) => unknown>()
  broadcasts: Array<{ type: string; payload: unknown; workspaceId?: string; accountId?: string }> = []

  constructor(ctx: Context) {
    super(ctx, 'http')
  }

  route(method: string, path: string, handler: (route: unknown) => unknown) {
    const key = `${method} ${path}`
    this.routes.set(key, handler)
    return () => {
      if (this.routes.get(key) === handler) this.routes.delete(key)
    }
  }

  broadcast(type: string, payload: unknown, workspaceId?: string, accountId?: string) {
    this.broadcasts.push({ type, payload, workspaceId, accountId })
  }

  broadcastAccount() {}
}

test('domain plugins do not declare hard http inject at top level', () => {
  const plugins = [
    ['host-hub', hubPlugin.inject],
    ['core-file-system', fileSystemPlugin.inject],
    ['core-chat', chatPlugin.inject],
    ['core-channels', channelsPlugin.inject],
    ['core-editor', editorPlugin.inject],
    ['core-plugin-system', pluginSystemPlugin.inject],
    ['core-skills', skillsPlugin.inject],
    ['public-mascot/host-easter-egg', mascotPlugin.inject],
  ] as const

  for (const [label, deps] of plugins) {
    assert.ok(!(deps as readonly string[]).includes('http'), `${label} must not require http in top-level inject`)
  }
})

test('all domain plugins activate cleanly in a headless cloud-worker Context without http and attach routes when http arrives', async () => {
  const ctx = new Context()
  const realtime = new FakeRealtime(ctx)
  const fibers: Array<{ dispose: () => Promise<void> | void }> = []
  const mount = async (plugin: unknown, config?: unknown) => {
    const fiber = ctx.plugin(plugin as never, config as never)
    fibers.push(fiber)
    await fiber
    return fiber
  }

  try {
    await mount(tools)
    await mount(systemPrompt)
    await mount(sessionStore, { driver: 'memory' })
    await mount(sessions)
    await mount(llm)
    await mount(agentLoop)
    await mount(agents)

    // Mount hub with NO http service registered: hub.mountEnabled() loads and activates
    // all enabled plugins from cordis.plugins.json (core-file-system, core-chat,
    // core-editor, core-plugin-system, skills, mascot-easter-egg, core-page, etc.)!
    await mount(hubPlugin)

    // Verify all domain services are active without http.
    assert.ok(ctx.get('hub'), 'hub service should be active without http')
    assert.ok(ctx.get('database'), 'database service should be active without http')
    assert.ok(ctx.get('chat'), 'chat service should be active without http')
    assert.ok(ctx.get('pluginStore'), 'pluginStore service should be active without http')
    assert.ok(ctx.get('skills'), 'skills service should be active without http')
    assert.equal(ctx.get('http'), undefined, 'http service must remain absent in headless worker')

    // Verify core tools registered cleanly without http.
    const toolNames = new Set(ctx.tools.names())
    assert.ok(toolNames.has('db_list'), 'database tools should register without http')
    assert.ok(toolNames.has('sandbox_compile'), 'editor tools should register without http')
    assert.ok(toolNames.has('skill_list'), 'skills tools should register without http')
    assert.ok(toolNames.has('skill_read'), 'skills tools should register without http')
    assert.ok(toolNames.has('mascot_dance'), 'mascot_dance tool should register without http')

    // Verify collections registered cleanly without http.
    const db = ctx.get('database') as fileSystemPlugin.DatabaseService
    const collectionPaths = new Set(db.collectionsList().map((c) => c.path))
    assert.ok(collectionPaths.has('/data'))
    assert.ok(collectionPaths.has('/views'))
    assert.ok(collectionPaths.has('/tags'))
    assert.ok(collectionPaths.has('/trash'))
    assert.ok(collectionPaths.has('/comments'))
    assert.ok(collectionPaths.has('/plugins'))
    assert.ok(collectionPaths.has('/skills'))
    assert.ok(collectionPaths.has('/channels'))

    // Verify realtime broadcast fallbacks when http is absent.
    assert.ok(
      realtime.published.some(
        (msg) =>
          msg.channel === 'biu:ws:broadcast' &&
          (msg.payload as { type?: string })?.type === 'plugins/changed',
      ),
      'hub should fall back to realtime biu:ws:broadcast when http is absent',
    )

    db.notifyContent('/pages/test-doc')
    assert.ok(
      realtime.published.some(
        (msg) =>
          msg.channel === 'biu:ws:broadcast' &&
          (msg.payload as { type?: string; payload?: { kind?: string; path?: string } })?.type === 'database' &&
          (msg.payload as { payload?: { kind?: string; path?: string } })?.payload?.path === '/pages/test-doc',
      ),
      'database notifyContent should fall back to realtime biu:ws:broadcast when http is absent',
    )

    await ctx.tools.invoke('mascot_dance', { durationMs: 2500, shape: 'heart' })
    assert.ok(
      realtime.published.some(
        (msg) =>
          msg.channel === 'biu:ws:broadcast' &&
          (msg.payload as { type?: string; payload?: { shape?: string } })?.type === 'mascot' &&
          (msg.payload as { payload?: { shape?: string } })?.payload?.shape === 'heart',
      ),
      'mascot_dance should fall back to realtime biu:ws:broadcast when http is absent',
    )

    // Verify HTTP routes attach automatically if http is mounted later.
    const httpHolder: { current: FakeHttp | null } = { current: null }
    await mount((c: Context) => {
      httpHolder.current = new FakeHttp(c)
    })
    await new Promise((resolve) => setTimeout(resolve, 20))

    const http = httpHolder.current
    assert.ok(http, 'http service should be mounted')
    assert.ok(http.routes.has('GET /api/snapshot'), 'hub snapshot route should attach on http')
    assert.ok(http.routes.has('GET /api/db/list'), 'database routes should attach on http')
    assert.ok(http.routes.has('GET /api/content-turns/file'), 'content-turns route should attach on http')
    assert.ok(http.routes.has('GET /api/chat/config'), 'chat routes should attach on http')
    assert.ok(http.routes.has('GET /api/agents/:id/inspector'), 'chat inspector route should attach on http')
    assert.ok(http.routes.has('GET /api/channels'), 'channel routes should attach on http')
    assert.ok(http.routes.has('POST /api/page-sandbox/compile'), 'editor routes should attach on http')
    assert.ok(http.routes.has('GET /api/plugins/catalog'), 'plugin-store routes should attach on http')
    assert.ok(http.routes.has('POST /api/skills/import'), 'skills routes should attach on http')
    assert.ok(http.routes.has('GET /api/skills/file'), 'skills file route should attach on http')
  } finally {
    for (const fiber of fibers.reverse()) {
      await fiber.dispose()
    }
  }
})
