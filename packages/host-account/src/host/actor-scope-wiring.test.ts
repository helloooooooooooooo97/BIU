import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount, runWithActorContext, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { CollabStore } from './store.ts'

describe('Production Agent & MCP actor scope wiring via AsyncLocalStorage', () => {
  it('attenuates currentActorAsync() for agent and mcp contexts using stored actor_scopes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-actor-scope-'))
    const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
    try {
      const store = new CollabStore(driver)
      const owner = await store.registerAsync('Owner', Date.now(), 'pass123456', 'owner@example.com')
      const ws = await store.createWorkspaceAsync(owner.id, 'Team WS')
      await store.attachAsync(ws.id, '/pages', 'p1', Date.now(), { accessMode: 'members', memberDefaultRole: 'editor' })
      await store.attachAsync(ws.id, '/secrets', 's1', Date.now(), { accessMode: 'members', memberDefaultRole: 'editor' })

      const auth = store.authorization

      // 1. Normal account request: owner has full update access to both /pages and /secrets
      await runWithAccount(owner.id, () =>
        runWithRequestWorkspace(ws.id, async () => {
          const acc = await auth.currentActorAsync()
          assert.equal(acc?.type, 'account')
          assert.equal(
            (await auth.authorizeAsync(acc, 'resource:update', { type: 'record', workspaceId: ws.id, collection: '/pages', recordId: 'p1' })).allowed,
            true,
          )
          assert.equal(
            (await auth.authorizeAsync(acc, 'resource:read', { type: 'record', workspaceId: ws.id, collection: '/secrets', recordId: 's1' })).allowed,
            true,
          )
        }),
      )

      // 2. Configure agent scope: maxRole=viewer, allowedCollections=['/pages']
      await auth.setActorScopeAsync(ws.id, 'agent', 'sess-1', owner.id, {
        maxRole: 'viewer',
        allowedCollections: ['/pages'],
      })

      await runWithAccount(owner.id, () =>
        runWithRequestWorkspace(ws.id, () =>
          runWithActorContext(
            { type: 'agent', actorId: 'sess-1', delegatedBy: owner.id, invokerId: owner.id },
            async () => {
              const agent = await auth.currentActorAsync()
              assert.equal(agent?.type, 'agent')
              assert.equal(
                (await auth.authorizeAsync(agent, 'resource:read', { type: 'record', workspaceId: ws.id, collection: '/pages', recordId: 'p1' })).allowed,
                true,
              )
              assert.equal(
                (await auth.authorizeAsync(agent, 'resource:update', { type: 'record', workspaceId: ws.id, collection: '/pages', recordId: 'p1' })).allowed,
                false,
              )
              assert.equal(
                (await auth.authorizeAsync(agent, 'resource:read', { type: 'record', workspaceId: ws.id, collection: '/secrets', recordId: 's1' })).allowed,
                false,
              )
            },
          ),
        ),
      )

      // 3. Configure MCP scope and verify attenuation + immediate revocation
      await auth.setActorScopeAsync(ws.id, 'mcp', 'cred-1', owner.id, {
        maxRole: 'viewer',
        allowedCollections: ['/pages'],
      })

      await runWithAccount(owner.id, () =>
        runWithRequestWorkspace(ws.id, () =>
          runWithActorContext(
            { type: 'mcp', actorId: 'cred-1', delegatedBy: owner.id, invokerId: owner.id },
            async () => {
              const mcp = await auth.currentActorAsync()
              assert.equal(mcp?.type, 'mcp')
              assert.equal(
                (await auth.authorizeAsync(mcp, 'resource:read', { type: 'record', workspaceId: ws.id, collection: '/pages', recordId: 'p1' })).allowed,
                true,
              )
              assert.equal(
                (await auth.authorizeAsync(mcp, 'resource:update', { type: 'record', workspaceId: ws.id, collection: '/pages', recordId: 'p1' })).allowed,
                false,
              )
            },
          ),
        ),
      )

      await auth.revokeActorScopeAsync(ws.id, 'mcp', 'cred-1')
      await runWithAccount(owner.id, () =>
        runWithRequestWorkspace(ws.id, () =>
          runWithActorContext(
            { type: 'mcp', actorId: 'cred-1', delegatedBy: owner.id, invokerId: owner.id },
            async () => {
              const mcp = await auth.currentActorAsync()
              assert.equal(
                (await auth.authorizeAsync(mcp, 'resource:read', { type: 'record', workspaceId: ws.id, collection: '/pages', recordId: 'p1' })).allowed,
                false,
              )
            },
          ),
        ),
      )
    } finally {
      await driver.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
