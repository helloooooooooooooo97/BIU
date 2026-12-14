/** @vitest-environment node */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { Context, Service } from 'cordis'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { CollabStore } from '@biu/host-account/store'
import { CLOUD_HOST_PLUGIN_ERROR, PluginStoreService } from './store.ts'
import { PluginVersionStore } from './version-store.ts'
import { linkActiveReleaseAsync } from './plugin-manifest-io.ts'
import { buildZipArchiveAsync } from './zip.ts'

function attachRealAccountService(ctx: Context, sqlitePath: string) {
  const db = openAndMigrateBiu(sqlitePath)
  const store = new CollabStore(db)
  class RealAccountService extends Service {
    store = store
    constructor(c: Context) {
      super(c, 'account')
    }
  }
  new RealAccountService(ctx)
  return { db, store, close: () => db.close() }
}

function stubHub(ctx: Context, opts?: { adoptDelayMs?: number }) {
  const mounted = new Map<string, { id: string; web?: string; enabled: boolean; state: string }>()
  class StubHub extends Service {
    constructor(c: Context) {
      super(c, 'hub')
    }
    async adopt(entry: { id: string; web?: string }) {
      if (opts?.adoptDelayMs) {
        await new Promise((r) => setTimeout(r, opts.adoptDelayMs))
      }
      mounted.set(entry.id, { id: entry.id, web: entry.web, enabled: true, state: 'active' })
    }
    async drop(id: string) {
      mounted.delete(id)
    }
    snapshot() {
      return { plugins: [...mounted.values()] }
    }
  }
  new StubHub(ctx)
  return mounted
}

test('C1: installVersion vs takedownPlugin race and setPluginLoad failure rollback leave no mounted/enabled taken-down plugin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inv-c1-takedown-'))
  const prevOnline = process.env.BIU_ONLINE
  const prevAdmin = process.env.BIU_SUPER_ADMIN_EMAIL
  let closeDb: (() => void) | null = null
  try {
    process.env.BIU_ONLINE = '1'
    process.env.BIU_SUPER_ADMIN_EMAIL = 'admin@biu.test'

    const ctx = new Context()
    const mounted = stubHub(ctx, { adoptDelayMs: 30 })
    const attached = attachRealAccountService(ctx, join(dir, 'biu.sqlite'))
    const account = attached.store
    closeDb = attached.close
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()

    const admin = account.login('admin@biu.test', '123456')
    const alice = account.register('Alice', Date.now(), '123456', 'alice-c1@biu.test')
    const ws = account.createWorkspace(alice.id, 'C1 Space', Date.now())
    account.addMember(alice.id, ws.id, admin.id)

    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await store.initSandbox({
          id: 'race-takedown',
          name: 'Race Takedown',
          headless: true,
          webJs: `export const name = 'race-takedown'\nexport function apply() { return 'ok' }\n`,
        })
        account.attach(ws.id, '/plugins', 'race-takedown', Date.now(), { accessMode: 'members' })
        await store.pack('race-takedown')
      }),
    )

    // 1. Concurrent installVersion + takedownPlugin serialize cleanly via per-plugin lock:
    //    regardless of ordering, after both finish the taken-down plugin is NOT mounted and NOT enabled.
    const installTask = runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, () => store.installVersion('race-takedown', 'v1').catch(() => 'rejected')),
    )
    const takedownTask = runWithAccount(admin.id, () =>
      runWithRequestWorkspace(ws.id, () => store.takedownPlugin('race-takedown', 'compliance')),
    )
    await Promise.all([installTask, takedownTask])
    assert.equal(store.isTakenDown('race-takedown'), true)
    assert.equal(mounted.has('race-takedown'), false)
    assert.equal(account.canAccessPlugin(alice.id, ws.id, 'race-takedown'), false)

    // 2. Rollback check: if setPluginLoad throws AFTER mountFromDisk succeeded, both hub mount and user install enabled=true are rolled back
    await runWithAccount(admin.id, () =>
      runWithRequestWorkspace(ws.id, () => store.liftTakedown('race-takedown')),
    )
    const origSetPluginLoad = account.setPluginLoad.bind(account)
    account.setPluginLoad = ((...args: Parameters<typeof account.setPluginLoad>) => {
      if (args[3] === true) {
        throw new Error('simulated 403 setPluginLoad failure')
      }
      return origSetPluginLoad(...args)
    }) as typeof account.setPluginLoad
    const origSetPluginLoadAsync = account.setPluginLoadAsync.bind(account)
    account.setPluginLoadAsync = (async (...args: Parameters<typeof account.setPluginLoadAsync>) => {
      if (args[3] === true) {
        throw new Error('simulated 403 setPluginLoad failure')
      }
      return origSetPluginLoadAsync(...args)
    }) as typeof account.setPluginLoadAsync

    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await assert.rejects(() => store.installVersion('race-takedown', 'v1'), /simulated 403/)
      }),
    )
    assert.equal(mounted.has('race-takedown'), false, 'hub.drop must roll back mount on setPluginLoad failure')
    const installRow = account.getUserPluginInstall(alice.id, ws.id, 'race-takedown')
    assert.equal(installRow?.enabled ?? false, false, 'plugin_user_installs.enabled must be rolled back to false')
  } finally {
    closeDb?.()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevAdmin === undefined) delete process.env.BIU_SUPER_ADMIN_EMAIL
    else process.env.BIU_SUPER_ADMIN_EMAIL = prevAdmin
    await rm(dir, { recursive: true, force: true })
  }
})

test('C2: version store preserves immutable releases under moveSource:true, serializes concurrent index.json updates, and swaps symlinks atomically', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inv-c2-vstore-'))
  try {
    const vs = new PluginVersionStore(join(dir, '.plugin-versions'))
    const baseManifest = {
      id: 'immut-demo',
      name: 'Immutable Demo',
      blurb: 'original',
      version: '1.0.0',
      tags: [],
      author: 'Dev',
      authorUrl: '',
      createdAt: 1000,
    }

    // (a) Capture release with moveSource: true, then attempt re-capture with same codeHash and tampered manifest
    const stage1 = join(dir, 'stage-1')
    await mkdir(stage1, { recursive: true })
    await writeFile(join(stage1, 'manifest.json'), JSON.stringify({ ...baseManifest, name: 'ORIGINAL_IMMUTABLE' }))
    await writeFile(join(stage1, 'web.js'), 'export const v = 1\n')
    const r1 = await vs.captureReleaseSnapshot('immut-demo', stage1, 'aabbcc112233', {
      manifest: { ...baseManifest, name: 'ORIGINAL_IMMUTABLE' },
      moveSource: true,
    })
    assert.equal(r1.created, true)
    assert.equal(r1.entry.label, 'v1')

    const stage2 = join(dir, 'stage-2')
    await mkdir(stage2, { recursive: true })
    await writeFile(join(stage2, 'manifest.json'), JSON.stringify({ ...baseManifest, name: 'TAMPERED_OVERWRITE' }))
    await writeFile(join(stage2, 'web.js'), 'export const v = 1\n')
    const r1Dup = await vs.captureReleaseSnapshot('immut-demo', stage2, 'aabbcc112233', {
      manifest: { ...baseManifest, name: 'TAMPERED_OVERWRITE' },
      moveSource: true,
    })
    assert.equal(r1Dup.created, false)
    // Original immutable release directory on disk must NEVER be overwritten, and stage2 must be cleaned up
    const storedManifest = JSON.parse(await readFile(join(r1.dir, 'manifest.json'), 'utf8')) as { name: string }
    assert.equal(storedManifest.name, 'ORIGINAL_IMMUTABLE')
    assert.equal(existsSync(stage2), false, 'duplicate staging dir must be removed when reusing healthy release')

    // (b) Concurrent captureReleaseSnapshot + setPublicReleaseAsync + setTakedownAsync serialize with zero lost updates
    const sA = join(dir, 'stage-a')
    const sB = join(dir, 'stage-b')
    await mkdir(sA, { recursive: true })
    await mkdir(sB, { recursive: true })
    await writeFile(join(sA, 'manifest.json'), JSON.stringify(baseManifest))
    await writeFile(join(sA, 'web.js'), 'export const v = "A"\n')
    await writeFile(join(sB, 'manifest.json'), JSON.stringify(baseManifest))
    await writeFile(join(sB, 'web.js'), 'export const v = "B"\n')

    const [capA, capB] = await Promise.all([
      vs.captureReleaseSnapshot('immut-demo', sA, '111111222222', { manifest: baseManifest, moveSource: true }),
      vs.captureReleaseSnapshot('immut-demo', sB, '333333444444', { manifest: baseManifest, moveSource: true }),
      vs.setPublicReleaseAsync('immut-demo', 'aabbcc112233', true),
      vs.setTakedownAsync('immut-demo', true, { reason: 'audit', by: 'admin' }),
    ])
    assert.notEqual(capA.entry.label, capB.entry.label)
    vs.invalidateIndex('immut-demo')
    const idx = await vs.readIndexAsync('immut-demo')
    assert.deepEqual(
      idx.releases.map((r) => r.label),
      ['v1', 'v2', 'v3'],
    )
    assert.equal(idx.nextReleaseSeq, 4)
    assert.deepEqual(idx.publicReleases, ['aabbcc112233'])
    assert.equal(idx.takedown?.active, true)

    // (c) Atomic symlink replacement over existing symlink & fallback over legacy directory
    const pluginDir = join(dir, '.plugin')
    const link1 = await linkActiveReleaseAsync(pluginDir, 'immut-demo', capA.dir)
    assert.equal((await lstat(link1)).isSymbolicLink(), true)
    const target1 = await readlink(link1)

    const link2 = await linkActiveReleaseAsync(pluginDir, 'immut-demo', capB.dir)
    assert.equal((await lstat(link2)).isSymbolicLink(), true)
    const target2 = await readlink(link2)
    assert.notEqual(target1, target2)

    // Legacy real directory at .plugin/legacy-dir is cleanly replaced with symlink
    const legacyDest = join(pluginDir, 'legacy-dir')
    await mkdir(legacyDest, { recursive: true })
    await writeFile(join(legacyDest, 'old.txt'), 'old')
    await linkActiveReleaseAsync(pluginDir, 'legacy-dir', capB.dir)
    assert.equal((await lstat(legacyDest)).isSymbolicLink(), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('C4: cloud import blocks case-variant Host.js and sandbox write rejects dangling symlink escape', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inv-c4-gates-'))
  const outsideDir = await mkdtemp(join(tmpdir(), 'inv-c4-outside-'))
  const prevOnline = process.env.BIU_ONLINE
  let closeDb: (() => void) | null = null
  try {
    process.env.BIU_ONLINE = '1'
    const ctx = new Context()
    stubHub(ctx)
    const attached = attachRealAccountService(ctx, join(dir, 'biu.sqlite'))
    const account = attached.store
    closeDb = attached.close
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()

    const dev = account.register('DevC4', Date.now(), '123456', 'dev-c4@biu.test')
    const ws = account.createWorkspace(dev.id, 'C4 Space', Date.now())

    // (a) Upload ZIP containing uppercase Host.js in cloud mode -> must be blocked and NOT archived
    const mixedCaseHostZip = await buildZipArchiveAsync([
      {
        path: 'evil-case/manifest.json',
        data: Buffer.from(JSON.stringify({ id: 'evil-case', name: 'Evil Case', headless: true })),
      },
      {
        path: 'evil-case/web.js',
        data: Buffer.from('export const name = "evil-case"; export function apply() {}'),
      },
      {
        path: 'evil-case/Host.js',
        data: Buffer.from('export function apply() { console.log("pwned") }'),
      },
    ])

    await runWithAccount(dev.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await assert.rejects(
          () => store.importPluginZip(mixedCaseHostZip),
          new RegExp(CLOUD_HOST_PLUGIN_ERROR.slice(0, 12)),
        )
        assert.equal(existsSync(join(dir, '.plugin', 'evil-case')), false)
        assert.equal(existsSync(join(dir, '.plugin-versions', 'evil-case')), false)

        // (b) Create valid sandbox, plant dangling symlink pointing outside sandbox, verify writeSandboxFile rejects
        await store.initSandbox({
          id: 'sym-test',
          name: 'Sym Test',
          headless: true,
          webJs: `export const name = 'sym-test'\nexport function apply() {}\n`,
        })
        const outsideTarget = join(outsideDir, 'pwned.ts')
        const danglingLink = join(dir, '.plugin-dev', 'sym-test', 'web', 'out.ts')
        await symlink(outsideTarget, danglingLink)

        await assert.rejects(
          () => store.writeSandboxFile('sym-test', 'web/out.ts', { content: 'EXPLOIT' }),
          /invalid sandbox file path/,
        )
        assert.equal(existsSync(outsideTarget), false, 'dangling symlink write must NOT create file outside sandbox')

        // Intermediate dangling directory symlink must also be rejected
        const danglingDirLink = join(dir, '.plugin-dev', 'sym-test', 'escape-dir')
        await symlink(join(outsideDir, 'nonexistent-sub'), danglingDirLink)
        await assert.rejects(
          () => store.writeSandboxFile('sym-test', 'escape-dir/nested.ts', { content: 'EXPLOIT' }),
          /invalid sandbox file path/,
        )
        assert.equal(existsSync(join(outsideDir, 'nonexistent-sub', 'nested.ts')), false)
      }),
    )
  } finally {
    closeDb?.()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    await rm(dir, { recursive: true, force: true })
    await rm(outsideDir, { recursive: true, force: true })
  }
})

test('C7: uninstalling or failing openPlugin/pack in Workspace A does not wipe Workspace B activations, hub mount, or workspace config', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inv-c7-isolation-'))
  const prevOnline = process.env.BIU_ONLINE
  const prevAdmin = process.env.BIU_SUPER_ADMIN_EMAIL
  let closeDb: (() => void) | null = null
  try {
    process.env.BIU_ONLINE = '1'
    process.env.BIU_SUPER_ADMIN_EMAIL = 'admin@biu.test'

    const ctx = new Context()
    const mounted = stubHub(ctx)
    const attached = attachRealAccountService(ctx, join(dir, 'biu.sqlite'))
    const { db, store: account } = attached
    closeDb = attached.close
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()

    const alice = account.register('AliceA', Date.now(), '123456', 'alice-c7@biu.test')
    const bob = account.register('BobB', Date.now(), '123456', 'bob-c7@biu.test')
    const wsA = account.createWorkspace(alice.id, 'SpaceA', Date.now())
    const wsB = account.createWorkspace(bob.id, 'SpaceB', Date.now())

    // Alice creates and packs plugin 'shared-tool' in wsA, and mounts it
    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(wsA.id, async () => {
        await store.initSandbox({
          id: 'shared-tool',
          name: 'Shared Tool',
          headless: true,
          webJs: `export const name = 'shared-tool'\nexport function apply() { return 'V1' }\n`,
        })
        account.attach(wsA.id, '/plugins', 'shared-tool', Date.now(), { accessMode: 'members' })
        await store.pack('shared-tool')
        await store.openPlugin('shared-tool')
      }),
    )
    assert.equal(mounted.has('shared-tool'), true)

    // Bob activates 'shared-tool' in wsB ONLY via resource_activations (no plugin_user_installs row)
    // and wsB has plugin_workspace_config & plugin_assignments rows
    account.activations.setRule({
      workspaceId: wsB.id,
      resourceKind: 'plugin',
      resourceId: 'shared-tool',
      scopeKind: 'account',
      accountId: bob.id,
      enabled: true,
      updatedBy: bob.id,
    })
    db.prepare(
      `INSERT INTO plugin_workspace_config (workspace_id, plugin_id, config_json, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(wsB.id, 'shared-tool', '{"theme":"ocean"}', bob.id, Date.now())
    db.prepare(
      `INSERT INTO plugin_assignments (workspace_id, plugin_id, plugin_version, subject_type, subject_id, created_by, created_at)
       VALUES (?, ?, '', 'account', ?, ?, ?)`,
    ).run(wsB.id, 'shared-tool', bob.id, bob.id, Date.now())

    // Alice uninstalls 'shared-tool' in wsA:
    // 1. wsA's activations are cleared;
    // 2. wsB's resource_activations MUST survive;
    // 3. HubService MUST keep 'shared-tool' mounted for wsB;
    // 4. wsB's plugin_workspace_config & plugin_assignments MUST NOT be wiped!
    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(wsA.id, async () => {
        await store.uninstall('shared-tool')
      }),
    )

    assert.equal(account.activations.hasAnyEnabledRule(wsA.id, 'plugin', 'shared-tool'), false)
    assert.equal(
      account.activations.hasAnyEnabledRule(wsB.id, 'plugin', 'shared-tool'),
      true,
      'Workspace B activation must survive Workspace A uninstall',
    )
    assert.equal(mounted.has('shared-tool'), true, 'HubService must not drop plugin while Workspace B has active rules')
    const wsBCfg = db
      .prepare('SELECT config_json FROM plugin_workspace_config WHERE workspace_id = ? AND plugin_id = ?')
      .get(wsB.id, 'shared-tool') as { config_json?: string } | undefined
    assert.equal(wsBCfg?.config_json, '{"theme":"ocean"}', 'Workspace B plugin_workspace_config must survive')
    const wsBAssign = db
      .prepare('SELECT 1 AS ok FROM plugin_assignments WHERE workspace_id = ? AND plugin_id = ?')
      .get(wsB.id, 'shared-tool') as { ok?: number } | undefined
    assert.equal(Boolean(wsBAssign?.ok), true, 'Workspace B plugin_assignments must survive')

    // Also verify failing openPlugin in wsA does NOT drop hub mount while wsB has active resource_activations
    const origAdopt = (ctx.hub as unknown as { adopt: (e: unknown) => Promise<void> }).adopt
    ;(ctx.hub as unknown as { adopt: (e: unknown) => Promise<void> }).adopt = async () => {
      throw new Error('simulated mount error')
    }
    try {
      await runWithAccount(alice.id, () =>
        runWithRequestWorkspace(wsA.id, async () => {
          await assert.rejects(() => store.pack('shared-tool'), /simulated mount error/)
        }),
      )
      assert.equal(mounted.has('shared-tool'), true, 'pack mount failure in wsA must not drop hub for wsB')
    } finally {
      ;(ctx.hub as unknown as { adopt: (e: unknown) => Promise<void> }).adopt = origAdopt
    }
  } finally {
    closeDb?.()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevAdmin === undefined) delete process.env.BIU_SUPER_ADMIN_EMAIL
    else process.env.BIU_SUPER_ADMIN_EMAIL = prevAdmin
    await rm(dir, { recursive: true, force: true })
  }
})
