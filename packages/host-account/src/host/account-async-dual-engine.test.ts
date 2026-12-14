// @vitest-environment node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Pool } from 'pg'
import { afterAll, describe, test } from 'vitest'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { PostgresSqlDriver } from '@biu/host-drivers-cloud/pg-driver'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { CollabStore } from './store.ts'

const DOCKER_ENV = {
  ...process.env,
  PATH: `${process.env.PATH ?? ''}:/usr/local/bin:/opt/homebrew/bin`,
}

function resolveDockerBin(): string | null {
  if (process.env.BIU_SKIP_DOCKER_E2E === '1') return null
  for (const bin of ['/usr/local/bin/docker', 'docker']) {
    try {
      execFileSync(bin, ['info', '--format', '{{.ServerVersion}}'], {
        env: DOCKER_ENV,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5_000,
      })
      return bin
    } catch {
      /* try next */
    }
  }
  return null
}

async function waitForPostgres(pgUrl: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown
  while (Date.now() < deadline) {
    const pool = new Pool({ connectionString: pgUrl, max: 1, connectionTimeoutMillis: 2_000 })
    try {
      await pool.query('SELECT 1 AS ok')
      await pool.end()
      return
    } catch (err) {
      lastErr = err
      await pool.end().catch(() => undefined)
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  throw new Error(`PostgreSQL did not become ready within ${timeoutMs}ms: ${String(lastErr)}`)
}

async function runFullAccountAsyncWorkload(store: CollabStore, assertZeroSyncDb?: () => void) {
  await store.ensureReadyAsync()

  // 1. Register + login + token auth + session management + password change
  const alice = await store.registerAsync('Alice', Date.now(), 'alicePass123', 'alice@dual.test')
  const bob = await store.registerAsync('Bob', Date.now(), 'bobPass123', 'bob@dual.test')
  const carol = await store.registerAsync('Carol', Date.now(), 'carolPass123', 'carol@dual.test')

  const aliceLogin = await store.loginAsync('alice@dual.test', 'alicePass123', 'DualEngineBrowser')
  assert.equal(aliceLogin.id, alice.id)
  assert.ok(aliceLogin.token)

  const resolved = await store.accountByTokenAsync(aliceLogin.token)
  assert.equal(resolved?.id, alice.id)
  const sid = await store.sessionIdByTokenAsync(aliceLogin.token)
  assert.ok(sid)
  assert.equal(await store.isSessionActiveAsync(alice.id, sid!), true)

  const sessions = await store.listSessionsAsync(alice.id)
  assert.ok(sessions.length >= 1)

  const bobLogin = await store.loginAsync('bob@dual.test', 'bobPass123', 'BobAgent')
  assert.equal((await store.accountByTokenAsync(bobLogin.token))?.id, bob.id)

  await store.changePasswordAsync(bob.id, 'bobPass123', 'bobNewPass456', bobLogin.token)
  assert.equal((await store.accountByTokenAsync(bobLogin.token))?.id, bob.id)

  // 2. Workspaces, permissions, members, invites
  const ws = await store.createWorkspaceAsync(alice.id, 'Dual Engine Team')
  await store.setActiveAsync(alice.id, ws.id)
  assert.equal(await store.accountActiveWorkspaceAsync(alice.id), ws.id)
  assert.equal(await store.isMemberAsync(alice.id, ws.id), true)
  assert.equal(await store.memberRoleAsync(alice.id, ws.id), 'owner')

  const updatedWs = await store.updateWorkspaceAsync(alice.id, ws.id, { name: 'Dual Engine Renamed' })
  assert.equal(updatedWs.name, 'Dual Engine Renamed')

  const perms = await store.updateWorkspacePermissionsAsync(alice.id, ws.id, {
    allowExternalShare: true,
    allowAgentEditShare: true,
  })
  assert.equal(perms.canEdit, true)

  const membersAfterAdd = await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@dual.test')
  assert.equal(membersAfterAdd.length, 2)
  assert.equal(await store.isMemberAsync(bob.id, ws.id), true)

  // Invite Carol via workspace invite
  const wsInvite = await store.createWorkspaceInviteAsync(alice.id, ws.id, 'member', 24)
  const accepted = await store.acceptWorkspaceInviteAsync(carol.id, wsInvite.token)
  assert.equal(accepted.workspaceId, ws.id)
  assert.equal(await store.memberRoleAsync(carol.id, ws.id), 'member')

  // Role promotion & profile
  await store.updateMemberRoleAsync(alice.id, ws.id, bob.id, 'admin')
  assert.equal(await store.memberRoleAsync(bob.id, ws.id), 'admin')

  const profile = await runWithAccount(alice.id, () =>
    runWithRequestWorkspace(ws.id, () => store.saveWorkspaceProfileAsync(alice.id, { name: 'Alice Nick' })),
  )
  assert.equal(profile.name, 'Alice Nick')

  // 3. RBAC record policies, grants, actor scopes, access requests
  await runWithAccount(alice.id, () =>
    runWithRequestWorkspace(ws.id, async () => {
      await store.attachAsync(ws.id, '/pages', 'pg_dual_1')
      assert.equal(await store.canReadRecordAsync('/pages', 'pg_dual_1', undefined, alice.id), true)
      assert.equal(await store.canReadRecordAsync('/pages', 'pg_dual_1', undefined, carol.id), false)

      // Share with Carol
      await store.shareWithAccountAsync(alice.id, '/pages', 'pg_dual_1', carol.id, 'editor')
      assert.equal(await store.canReadRecordAsync('/pages', 'pg_dual_1', undefined, carol.id), true)

      const access = await store.recordAccessAsync(alice.id, '/pages', 'pg_dual_1')
      assert.equal(access.scope, 'shared')
      assert.ok(access.people.some((p) => p.id === carol.id && p.role === 'editor'))

      // Switch to members mode & back
      const asMembers = await store.setRecordAccessModeAsync(alice.id, '/pages', 'pg_dual_1', 'members', 'viewer')
      assert.equal(asMembers.accessMode, 'members')
      await store.setRecordAccessModeAsync(alice.id, '/pages', 'pg_dual_1', 'private')

      // Revoke Carol, then Carol files an access request and Alice approves it
      await store.revokeRecordGrantAsync(alice.id, '/pages', 'pg_dual_1', 'account', carol.id)
      assert.equal(await store.canReadRecordAsync('/pages', 'pg_dual_1', undefined, carol.id), false)

      const createdReq = await store.createAccessRequestAsync(carol.id, '/pages', 'pg_dual_1', 'editor', 'need edit')
      assert.equal(createdReq.delivered, true)
      assert.ok(createdReq.request?.id)

      const inbox = await store.listAccessRequestsAsync(alice.id, { scope: 'inbox', status: 'pending' })
      assert.equal(inbox.length, 1)
      assert.equal(inbox[0]!.id, createdReq.request!.id)

      const decided = await store.decideAccessRequestAsync(alice.id, createdReq.request!.id, 'approve', {
        grantedRole: 'viewer',
        decisionNote: 'ok viewer',
      })
      assert.equal(decided.request.status, 'approved')
      assert.equal(decided.request.grantedRole, 'viewer')
      assert.equal(await store.canReadRecordAsync('/pages', 'pg_dual_1', undefined, carol.id), true)

      // Actor scope CRUD + delegated authorization check
      await store.authorization.setActorScopeAsync(ws.id, 'agent', 'ag_1', alice.id, {
        allowedCollections: ['/pages'],
        maxRole: 'viewer',
      })
      const loadedScope = await store.authorization.getActorScopeAsync(ws.id, 'agent', 'ag_1')
      assert.deepEqual(loadedScope?.allowedCollections, ['/pages'])
      const readDecision = await store.authorization.authorizeAsync(
        { type: 'agent', accountId: alice.id, delegatedBy: alice.id, workspaceId: ws.id, sessionId: 'ag_1' },
        'resource:read',
        { type: 'record', workspaceId: ws.id, collection: '/pages', recordId: 'pg_dual_1' },
      )
      assert.equal(readDecision.allowed, true)
      const updateDecision = await store.authorization.authorizeAsync(
        { type: 'agent', accountId: alice.id, delegatedBy: alice.id, workspaceId: ws.id, sessionId: 'ag_1' },
        'resource:update',
        { type: 'record', workspaceId: ws.id, collection: '/pages', recordId: 'pg_dual_1' },
      )
      assert.equal(updateDecision.allowed, false)
      await store.authorization.revokeActorScopeAsync(ws.id, 'agent', 'ag_1')

      // Guest invite
      const guestInv = await store.createGuestInviteAsync(alice.id, '/pages', 'pg_dual_1', 'viewer', 12)
      const guest = await store.acceptGuestInviteAsync(guestInv.token, 'Guest One')
      assert.equal((await store.accountByTokenAsync(guest.token))?.id, guest.id)
      assert.equal(await store.canReadRecordAsync('/pages', 'pg_dual_1', undefined, guest.id), true)

      // Policy graph async helpers + workspacePersonAsync + runBatchAsync
      await store.authorization.runBatchAsync(async () => {
        await store.attachAsync(ws.id, '/pages', 'pg_dual_2', Date.now(), { accessMode: 'members' })
        await store.attachAsync(ws.id, '/pages', 'pg_dual_3', Date.now(), {
          accessMode: 'inherit',
          parentCollection: '/pages',
          parentRecordId: 'pg_dual_1',
        })
      })
      const ownership = await store.collectionOwnershipAsync(ws.id, '/pages')
      assert.equal(ownership.get('pg_dual_1'), 'shared')
      assert.equal(ownership.get('pg_dual_2'), 'workspace')
      assert.equal(ownership.get('pg_dual_3'), 'shared')
      const extCollabs = await store.collectionExternalCollaboratorsAsync(ws.id, '/pages')
      assert.equal(extCollabs.has('pg_dual_1'), true)
      assert.equal(extCollabs.has('pg_dual_3'), true)
      assert.equal(extCollabs.has('pg_dual_2'), false)
      const person = await store.workspacePersonAsync(alice.id)
      assert.equal(person?.accountId, alice.id)
      assert.equal(person?.name, 'Alice Nick')

      // Plugin load + access check + native async ResourceActivationStore CRUD
      await store.setPluginLoadAsync(alice.id, ws.id, 'demo-plugin', true)
      assert.equal(await store.canAccessPluginAsync(alice.id, ws.id, 'demo-plugin'), true)
      await store.setPluginLoadAsync(alice.id, ws.id, 'demo-plugin', false)
      assert.equal(await store.canAccessPluginAsync(alice.id, ws.id, 'demo-plugin'), false)

      store.activations.setSqlDriver(store.sql)
      await store.activations.setRuleAsync({
        workspaceId: ws.id,
        resourceKind: 'skill',
        resourceId: 'deploy-skill',
        scopeKind: 'account',
        accountId: alice.id,
        enabled: true,
        targetMode: 'selected',
        agentIds: ['ag_1'],
        updatedBy: alice.id,
      })
      const actBundle = await store.activations.bundleForAsync({
        workspaceId: ws.id,
        resourceKind: 'skill',
        resourceId: 'deploy-skill',
        accountId: alice.id,
      })
      assert.equal(actBundle.personalRule?.enabled, true)
      assert.deepEqual(actBundle.personalRule?.agentIds, ['ag_1'])
      const kindBundles = await store.activations.bundlesForKindAsync({
        workspaceId: ws.id,
        resourceKind: 'skill',
        accountId: alice.id,
      })
      assert.equal(kindBundles.get('deploy-skill')?.personalRule?.enabled, true)
      assert.equal(await store.activations.hasAnyEnabledRuleAsync(ws.id, 'skill', 'deploy-skill'), true)
      assert.equal(await store.activations.hasAnyEnabledRuleAcrossWorkspacesAsync('skill', 'deploy-skill'), true)
      await store.activations.clearRuleAsync({
        workspaceId: ws.id,
        resourceKind: 'skill',
        resourceId: 'deploy-skill',
        scopeKind: 'account',
        accountId: alice.id,
      })
      assert.equal(await store.activations.hasAnyEnabledRuleAsync(ws.id, 'skill', 'deploy-skill'), false)

      // Presence + prefs + MCP credentials + activity flush
      await store.pulseAsync(alice.id, ws.id, '/pages', 'pg_dual_1')
      const presence = await store.presenceAsync(alice.id, ws.id)
      assert.equal(presence.length, 1)
      await store.saveWorkspacePrefsAsync(alice.id, { pinnedAgents: ['ag_1'] }, ws.id)
      const prefs = await store.workspacePrefsAsync(alice.id, ws.id)
      assert.deepEqual(prefs.pinnedAgents, ['ag_1'])

      const mcp = await store.issueMcpCredentialAsync(alice.id, ws.id, { allowedTools: ['db_list'] })
      const resolvedMcp = await store.resolveMcpCredentialAsync(mcp.token)
      assert.equal(resolvedMcp?.workspaceId, ws.id)
      await store.auditMcpAsync(resolvedMcp!, 'db_list', true)
      await store.revokeMcpCredentialAsync(alice.id, mcp.id)
      assert.equal(await store.resolveMcpCredentialAsync(mcp.token), null)
    }),
  )

  // Remove member + flush activity/last-seen + delete workspace (drops shard/schema cleanly)
  const removed = await store.removeMemberAsync(alice.id, ws.id, carol.id)
  assert.equal(removed.id, carol.id)
  assert.equal(await store.isMemberAsync(carol.id, ws.id), false)

  await store.flushLastSeenUpdatesAsync()
  await store.flushActivityLogAsync()

  const deleted = await store.deleteWorkspaceAsync(alice.id, ws.id, 'Dual Engine Renamed')
  assert.equal(deleted.deleted, true)
  assert.equal(await store.isMemberAsync(alice.id, ws.id), false)

  // Logout
  await store.revokeSessionAsync(aliceLogin.token)
  assert.equal(await store.accountByTokenAsync(aliceLogin.token), null)

  if (assertZeroSyncDb) {
    assertZeroSyncDb()
  }
}

describe('host-account native async SqlDriverPort dual-engine parity', () => {
  const tempDirs: string[] = []
  let dockerContainerId = ''
  const dockerBin = resolveDockerBin()

  afterAll(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    if (dockerContainerId && dockerBin) {
      try {
        execFileSync(dockerBin, ['rm', '-f', dockerContainerId], {
          env: DOCKER_ENV,
          stdio: 'ignore',
          timeout: 10_000,
        })
      } catch {
        /* ignore cleanup errors */
      }
      dockerContainerId = ''
    }
  })

  test('executes full auth/workspace/member/RBAC/access-request lifecycle via SqliteAsyncDriver', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-acc-sqlite-async-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'biu.sqlite')
    const rawDb = openAndMigrateBiu(dbPath)
    const driver: SqlDriverPort = new SqliteAsyncDriver({ path: dbPath })
    const store = new CollabStore(rawDb, driver)
    try {
      await runFullAccountAsyncWorkload(store)
    } finally {
      await driver.close()
      rawDb.close()
    }
  })

  test.skipIf(!dockerBin)(
    'executes identical lifecycle natively on PostgreSQL 16 via PostgresSqlDriver with ZERO Atomics.wait',
    async () => {
      const containerId = execFileSync(
        dockerBin!,
        [
          'run',
          '-d',
          '--rm',
          '-e',
          'POSTGRES_USER=biu',
          '-e',
          'POSTGRES_PASSWORD=biu',
          '-e',
          'POSTGRES_DB=biu_account_test',
          '-p',
          '127.0.0.1::5432',
          'postgres:16-alpine',
        ],
        { env: DOCKER_ENV, encoding: 'utf8', timeout: 20_000 },
      ).trim()
      dockerContainerId = containerId
      const portOut = execFileSync(dockerBin!, ['port', containerId, '5432/tcp'], {
        env: DOCKER_ENV,
        encoding: 'utf8',
        timeout: 5_000,
      }).trim()
      const port = Number(/:(\d+)\s*$/.exec(portOut.split(/\r?\n/)[0] ?? '')?.[1] ?? 0)
      assert.ok(port > 0, `expected mapped PG port, got: ${portOut}`)

      const pgUrl = `postgres://biu:biu@127.0.0.1:${port}/biu_account_test`
      await waitForPostgres(pgUrl)

      const pgDriver = new PostgresSqlDriver(pgUrl, { max: 8 })
      // Wrap a dummy in-memory SQLite handle so any accidental sync DatabaseSync call fails the test!
      const rawDummyDb = new DatabaseSync(':memory:')
      let syncDbCalls = 0
      const trackedDummyDb = new Proxy(rawDummyDb, {
        get(target, prop, receiver) {
          if (prop === 'prepare' || prop === 'exec') {
            return (...args: unknown[]) => {
              syncDbCalls += 1
              throw new Error(`unexpected sync DatabaseSync.${String(prop)} call in PostgresSqlDriver mode: ${String(args[0] ?? '')}`)
            }
          }
          const val = Reflect.get(target, prop, receiver)
          return typeof val === 'function' ? val.bind(target) : val
        },
      })
      try {
        await pgDriver.queryOne('SELECT 1 AS ok')
        const store = new CollabStore(trackedDummyDb, pgDriver)
        await runFullAccountAsyncWorkload(store, () => {
          assert.equal(syncDbCalls, 0, 'expected ZERO sync DatabaseSync calls during async PG workload')
        })
      } finally {
        await pgDriver.close()
        rawDummyDb.close()
      }
    },
    60_000,
  )
})
