/** @vitest-environment node */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, test } from 'vitest'
import { Context } from 'cordis'
import {
  runWithAccount,
  runWithRequestWorkspace,
  runWithSession,
} from '@biu/host-runtime/data-paths'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import * as mcpPlugin from './index.ts'
import type { McpService } from './index.ts'

const PG_SYNC_DISABLED_ERROR =
  'SQLite sync database handle is not available in PostgreSQL mode; use SqlDriverPort async methods'

function syncForbidden(method: string): never {
  throw new Error(`${PG_SYNC_DISABLED_ERROR} (${method})`)
}

type ActivationRuleStub = {
  workspaceId: string
  resourceKind: 'skill' | 'mcp' | 'plugin'
  resourceId: string
  scopeKind: 'account' | 'workspace'
  accountId?: string | null
  enabled: boolean
  targetMode: 'all' | 'selected' | 'manual'
  agentIds: string[]
  updatedBy?: string
}

function createCloudPgSyncGuardAccount(options: {
  workspaceId: string
  accountId: string
  allowedServerIds: Set<string>
  owners: Map<string, string>
  memberAccounts?: Set<string>
  agentOwnerBySession?: Map<string, string>
}) {
  const counts = {
    syncCalls: 0,
    authorizeAsyncCalls: 0,
    currentActorAsyncCalls: 0,
    bundleForAsyncCalls: 0,
    setRuleAsyncCalls: 0,
    hasAnyEnabledRuleAsyncCalls: 0,
    isMemberAsyncCalls: 0,
  }
  const rules = new Map<string, ActivationRuleStub>()
  const members = options.memberAccounts ?? new Set([options.accountId])

  const account = {
    authorization: {
      currentActor() {
        counts.syncCalls += 1
        return syncForbidden('authorization.currentActor')
      },
      async currentActorAsync() {
        counts.currentActorAsyncCalls += 1
        return {
          type: 'account' as const,
          accountId: options.accountId,
          workspaceId: options.workspaceId,
        }
      },
      authorize() {
        counts.syncCalls += 1
        return syncForbidden('authorization.authorize')
      },
      async authorizeAsync(_actor: unknown, _action: string, resource: { recordId?: string }) {
        counts.authorizeAsyncCalls += 1
        const allowed = Boolean(resource.recordId && options.allowedServerIds.has(resource.recordId))
        return { allowed, reason: allowed ? 'allowed' : 'denied' }
      },
    },
    store: {
      activeWorkspaceId() {
        counts.syncCalls += 1
        return syncForbidden('store.activeWorkspaceId')
      },
      async activeWorkspaceIdAsync() {
        return options.workspaceId
      },
      accountActiveWorkspace() {
        counts.syncCalls += 1
        return syncForbidden('store.accountActiveWorkspace')
      },
      async accountActiveWorkspaceAsync() {
        return options.workspaceId
      },
      isMember() {
        counts.syncCalls += 1
        return syncForbidden('store.isMember')
      },
      async isMemberAsync(accountId: string, workspaceId: string) {
        counts.isMemberAsyncCalls += 1
        return workspaceId === options.workspaceId && members.has(accountId)
      },
      resolveMcpCredential() {
        counts.syncCalls += 1
        return syncForbidden('store.resolveMcpCredential')
      },
      async resolveMcpCredentialAsync() {
        return null
      },
      auditMcp() {
        counts.syncCalls += 1
        return syncForbidden('store.auditMcp')
      },
      async auditMcpAsync() {},
      activeLocalActor() {
        counts.syncCalls += 1
        return syncForbidden('store.activeLocalActor')
      },
      async activeLocalActorAsync() {
        return null
      },
      collectionRecordOwners() {
        counts.syncCalls += 1
        return syncForbidden('store.collectionRecordOwners')
      },
      async collectionRecordOwnersAsync() {
        return new Map(options.owners)
      },
      tenantForRecord() {
        counts.syncCalls += 1
        return syncForbidden('store.tenantForRecord')
      },
      async tenantForRecordAsync(_col: string, id: string) {
        const owner = options.agentOwnerBySession?.get(id) ?? options.accountId
        return { workspaceId: options.workspaceId, accountId: owner }
      },
      isRecordTakenByOtherWorkspace() {
        counts.syncCalls += 1
        return syncForbidden('store.isRecordTakenByOtherWorkspace')
      },
      async isRecordTakenByOtherWorkspaceAsync() {
        return false
      },
      activations: {
        bundleFor() {
          counts.syncCalls += 1
          return syncForbidden('activations.bundleFor')
        },
        async bundleForAsync(args: { workspaceId: string; resourceKind: string; resourceId: string; accountId: string }) {
          counts.bundleForAsyncCalls += 1
          const personalRule = rules.get(`${args.workspaceId}\0${args.resourceId}\0${args.accountId}`) ?? null
          return {
            workspaceRule: null,
            personalRule,
            agentOwnerRule: personalRule,
            agentRules: new Map<string, boolean>(),
          }
        },
        setRule() {
          counts.syncCalls += 1
          return syncForbidden('activations.setRule')
        },
        async setRuleAsync(rule: ActivationRuleStub) {
          counts.setRuleAsyncCalls += 1
          rules.set(`${rule.workspaceId}\0${rule.resourceId}\0${rule.accountId ?? ''}`, rule)
        },
        hasAnyEnabledRule() {
          counts.syncCalls += 1
          return syncForbidden('activations.hasAnyEnabledRule')
        },
        async hasAnyEnabledRuleAsync(workspaceId: string, _kind: string, resourceId: string) {
          counts.hasAnyEnabledRuleAsyncCalls += 1
          for (const [key, rule] of rules.entries()) {
            if (key.startsWith(`${workspaceId}\0${resourceId}\0`) && rule.enabled) return true
          }
          return false
        },
        deleteResource() {
          counts.syncCalls += 1
          return syncForbidden('activations.deleteResource')
        },
        async deleteResourceAsync(_kind: string, resourceId: string, workspaceId: string) {
          for (const key of [...rules.keys()]) {
            if (key.startsWith(`${workspaceId}\0${resourceId}\0`)) rules.delete(key)
          }
        },
      },
    },
  }

  return { account, counts, rules }
}

describe('core-mcp Cloud PG async RBAC (no sync authz/DB calls)', () => {
  const tempDirs: string[] = []
  const origEnv = {
    BIU_ONLINE: process.env.BIU_ONLINE,
    BIU_HOME: process.env.BIU_HOME,
    BIU_DATA_DIR: process.env.BIU_DATA_DIR,
    BIU_MCP_CONFIG: process.env.BIU_MCP_CONFIG,
  }

  afterEach(() => {
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  afterAll(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  test('listToolsAsync, listVisibleServersAsync, setEnabled, disconnect, and /api/mcp/info succeed without touching sync authz', async () => {
    const root = mkdtempSync(join(tmpdir(), 'biu-mcp-pg-rbac-'))
    tempDirs.push(root)
    process.env.BIU_ONLINE = '1'
    process.env.BIU_HOME = root
    process.env.BIU_DATA_DIR = join(root, '.biu')
    delete process.env.BIU_MCP_CONFIG

    const sqlDriver = new SqliteAsyncDriver({ path: join(root, '.biu', 'biu.sqlite') })
    const wsId = 'ws-mcp-cloud-1'
    const accId = 'acc-alice'
    const sessionId = 'sess-mcp-1'

    const { account, counts } = createCloudPgSyncGuardAccount({
      workspaceId: wsId,
      accountId: accId,
      allowedServerIds: new Set(['allowed-srv']),
      owners: new Map([
        ['allowed-srv', accId],
        ['private-srv', 'acc-bob'],
      ]),
      agentOwnerBySession: new Map([[sessionId, accId]]),
    })

    const routes = new Map<string, (route: unknown) => unknown>()
    const ctx = new Context()
    ctx.provide('tools')
    ctx.set('tools', { register: () => {}, schemas: () => [] } as never)
    ctx.provide('database')
    ctx.set('database', { register: () => {} } as never)
    ctx.provide('http')
    ctx.set('http', {
      config: { host: '127.0.0.1', port: 3111, shareHost: '0.0.0.0', sharePort: 0 },
      route: (method: string, path: string, handler: (route: unknown) => unknown) => {
        routes.set(`${method} ${path}`, handler)
      },
    } as never)
    ctx.provide('sqlDriver')
    ctx.set('sqlDriver', sqlDriver)
    ctx.provide('account' as never)
    ctx.set('account' as never, account as never)

    const fork = ctx.plugin(mcpPlugin)
    await fork
    const mcp = ctx.get('mcp') as unknown as McpService

    try {
      await runWithRequestWorkspace(wsId, () =>
        runWithAccount(accId, async () => {
          // Seed two HTTP servers (disabled so upsert does not dial the network)
          await mcp.upsert({
            id: 'allowed-srv',
            transport: 'http',
            url: 'https://allowed.example.invalid/mcp',
            enabled: false,
          })
          await mcp.upsert({
            id: 'private-srv',
            transport: 'http',
            url: 'https://private.example.invalid/mcp',
            enabled: false,
          })

          // Toggle allowed-srv off via setEnabled(false) -> disconnect() -> verify async row return
          const afterDisable = await mcp.setEnabled('allowed-srv', false)
          assert.equal(afterDisable.id, 'allowed-srv')
          assert.equal(afterDisable.enabled, false)

          // Private server cannot be toggled by non-reader
          await assert.rejects(
            () => mcp.setEnabled('private-srv', true),
            /permission denied: mcp server is private \(private-srv\)/,
          )

          // Populate mock discovered tools directly on internal states (after disconnect) to verify tool visibility filtering
          const states = (mcp as unknown as { servers: Map<string, { tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> }> }).servers
          states.get('allowed-srv')!.tools = [
            { name: 'allowed_ping', description: 'ping', inputSchema: { type: 'object', properties: {} } },
          ]
          states.get('private-srv')!.tools = [
            { name: 'secret_tool', description: 'secret', inputSchema: { type: 'object', properties: {} } },
          ]

          // Manually activate allowed-srv in rules without dialing an unreachable URL
          await account.store.activations.setRuleAsync({
            workspaceId: wsId,
            resourceKind: 'mcp',
            resourceId: 'allowed-srv',
            scopeKind: 'account',
            accountId: accId,
            enabled: true,
            targetMode: 'all',
            agentIds: [],
            updatedBy: accId,
          })

          // 1. listVisibleServersAsync (viewer mode & session mode) omits private-srv
          const visibleViewer = await mcp.listVisibleServersAsync()
          assert.deepEqual(
            visibleViewer.map((r) => r.id),
            ['allowed-srv', 'echo'],
          )
          const visibleSession = await runWithSession(sessionId, () => mcp.listVisibleServersAsync())
          assert.deepEqual(
            visibleSession.map((r) => r.id),
            ['allowed-srv', 'echo'],
          )

          // 2. listToolsAsync (viewer mode & session mode) returns echo + allowed-srv tools, never private-srv
          const toolsViewer = await mcp.listToolsAsync()
          assert.deepEqual(
            toolsViewer.map((t) => `${t.server}/${t.name}`).sort(),
            ['allowed-srv/allowed_ping', 'echo/mcp_echo'],
          )
          const toolsSession = await runWithSession(sessionId, () => mcp.listToolsAsync())
          assert.deepEqual(
            toolsSession.map((t) => `${t.server}/${t.name}`).sort(),
            ['allowed-srv/allowed_ping', 'echo/mcp_echo'],
          )
          const deniedDirectTools = await mcp.listToolsAsync('private-srv')
          assert.deepEqual(deniedDirectTools, [])

          // 3. GET /api/mcp/info in cloud mode uses isMemberAsync without calling sync isMember
          const infoHandler = routes.get('GET /api/mcp/info')
          assert.ok(infoHandler, 'GET /api/mcp/info route should be registered')
          let sentStatus = 0
          let sentBody: unknown = null
          await infoHandler({
            req: { headers: {}, socket: { remoteAddress: '10.0.0.5' } },
            res: { getHeader: () => undefined, setHeader: () => {} },
            send: (status: number, body: unknown) => {
              sentStatus = status
              sentBody = body
            },
          })
          assert.equal(sentStatus, 200)
          assert.equal((sentBody as { workspaceId?: string }).workspaceId, wsId)

          // 4. Clean up via remove (async)
          await mcp.remove('allowed-srv')
          await mcp.remove('private-srv')

          assert.equal(counts.syncCalls, 0, 'sync authz/store/activation methods must never be called')
          assert.ok(counts.authorizeAsyncCalls > 0, 'authorizeAsync must be invoked')
          assert.ok(counts.currentActorAsyncCalls > 0, 'currentActorAsync must be invoked')
          assert.ok(counts.bundleForAsyncCalls > 0, 'bundleForAsync must be invoked')
          assert.ok(counts.setRuleAsyncCalls > 0, 'setRuleAsync must be invoked')
          assert.ok(counts.isMemberAsyncCalls > 0, 'isMemberAsync must be invoked')
        }),
      )
    } finally {
      await fork.dispose()
      await sqlDriver.close()
    }
  })
})
