import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { CollabError, CollabStore, registerBuiltinPluginLookup } from './store.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function store() {
  const dir = mkdtempSync(join(tmpdir(), 'biu-account-'))
  dirs.push(dir)
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  return new CollabStore(db)
}

test('builtin plugin records are not claimed by a workspace', () => {
  const stop = registerBuiltinPluginLookup((id) => id === 'page-sandbox')
  try {
    const collab = store()
    const ada = collab.register('Ada')
    const home = collab.createWorkspace(ada.id, 'A')
    const local = collab.createWorkspace(ada.id, 'B')
    runWithAccount(ada.id, () => {
      collab.attach(home.id, '/plugins', 'page-sandbox')
      collab.attach(local.id, '/plugins', 'page-sandbox')
    })
    assert.equal(collab.recordIds(home.id, '/plugins').has('page-sandbox'), false)
    assert.equal(collab.recordIds(local.id, '/plugins').has('page-sandbox'), false)
  } finally {
    stop()
  }
})

test('online mode denies record reads without an account context', () => {
  const previous = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  try {
    const collab = store()
    assert.equal(collab.canReadRecord('/pages', 'hidden'), false)
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
  }
})

test('an online instance seeds the env super admin with the default password', async () => {
  const previous = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  try {
    const collab = store()
    const admin = collab.login('97@biu.com', '123456')
    assert.equal(admin.email, '97@biu.com')
    assert.equal(admin.mustChangePassword, false)
    assert.equal(collab.isSuperAdmin(admin.id), true)
    await collab.changePasswordAsync(admin.id, '123456', 'new-secret', admin.token)
    assert.throws(() => collab.login('97@biu.com', '123456'), /密码不正确/)
    const db = (collab as unknown as { db: import('node:sqlite').DatabaseSync }).db
    const restarted = new CollabStore(db)
    assert.throws(() => restarted.login('97@biu.com', '123456'), /密码不正确/)
    assert.equal(restarted.login('97@biu.com', 'new-secret').id, admin.id)
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
  }
})

test('online startup adds the env super admin to a database that already has accounts', () => {
  const previous = process.env.BIU_ONLINE
  delete process.env.BIU_ONLINE
  try {
    const collab = store()
    const ada = collab.register('Ada')
    const db = (collab as unknown as { db: import('node:sqlite').DatabaseSync }).db
    process.env.BIU_ONLINE = '1'
    const online = new CollabStore(db)
    const admin = online.login('97@biu.com', '123456')
    assert.notEqual(admin.id, ada.id)
    assert.equal(online.isSuperAdmin(admin.id), true)
    assert.equal(online.isSuperAdmin(ada.id), false)
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
  }
})

test('owners and managers can rename a workspace but regular members cannot', () => {
  const collab = store()
  const ada = collab.register('Ada')
  const bob = collab.register('Bob')
  const cara = collab.register('Cara')
  const workspace = collab.createWorkspace(ada.id, 'Notes')
  collab.addMember(ada.id, workspace.id, bob.id)
  collab.addMember(ada.id, workspace.id, cara.id)
  collab.updateMemberRole(ada.id, workspace.id, bob.id, 'admin')

  assert.equal(collab.renameWorkspace(ada.id, workspace.id, '团队空间').name, '团队空间')
  assert.equal(collab.renameWorkspace(bob.id, workspace.id, '项目空间').name, '项目空间')
  assert.throws(() => collab.renameWorkspace(cara.id, workspace.id, '不能修改'), /管理员/)
  assert.throws(() => collab.renameWorkspace(ada.id, workspace.id, '  '), /不能为空/)
})

test('deleting a workspace requires its exact name and hard-deletes its data', () => {
  const collab = store()
  const ada = collab.register('Ada')
  const bob = collab.register('Bob')
  const workspace = collab.createWorkspace(ada.id, '本地空间')
  const other = collab.createWorkspace(ada.id, '留下')
  collab.addMember(ada.id, workspace.id, bob.id)
  collab.setActive(ada.id, workspace.id)
  const db = (collab as unknown as { db: import('node:sqlite').DatabaseSync }).db
  db.prepare('INSERT INTO pages (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run('page-1', '笔记', 1, 1)
  collab.attach(workspace.id, '/pages', 'page-1', 1)
  db.prepare(
    `INSERT INTO editor_content (collection, record_id, body, updated_at, version) VALUES ('/pages', 'page-1', '正文', 1, 1)`,
  ).run()

  assert.throws(() => collab.deleteWorkspace(bob.id, workspace.id, '本地空间'), /所有者/)
  assert.throws(() => collab.deleteWorkspace(ada.id, workspace.id, '本地'), /空间名称/)
  const deleted = collab.deleteWorkspace(ada.id, workspace.id, '本地空间')
  assert.equal(deleted.deleted, true)
  assert.equal(deleted.activeWorkspaceId, other.id)
  assert.equal(db.prepare('SELECT id FROM workspaces WHERE id = ?').get(workspace.id), undefined)
  assert.equal(db.prepare('SELECT id FROM pages WHERE id = ?').get('page-1'), undefined)
  assert.equal(db.prepare('SELECT body FROM editor_content WHERE record_id = ?').get('page-1'), undefined)
  assert.equal(
    (db.prepare('SELECT COUNT(*) AS n FROM workspace_members WHERE workspace_id = ?').get(workspace.id) as { n: number }).n,
    0,
  )
  assert.equal(collab.listWorkspaces(ada.id).some((row) => row.id === other.id), true)
})

test('plugin packages record without instance roles', () => {
  const previous = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  try {
    const collab = store()
    const ada = collab.register('Ada')
    const bob = collab.register('Bob')
    const workspace = collab.createWorkspace(ada.id, 'Notes')
    collab.addMember(ada.id, workspace.id, bob.id)
    runWithAccount(bob.id, () => runWithRequestWorkspace(workspace.id, () => collab.removePluginPackage(bob.id, 'brand')))
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
  }
})

test('each member loads plugins for themselves', () => {
  const collab = store()
  const ada = collab.register('Ada')
  const bob = collab.register('Bob')
  const cara = collab.register('Cara')
  const workspaceA = collab.createWorkspace(ada.id, 'A')
  const workspaceB = collab.createWorkspace(bob.id, 'B')
  collab.addMember(ada.id, workspaceA.id, bob.id)
  assert.equal(collab.canAccessPlugin(bob.id, workspaceA.id, 'page-sandbox'), false)
  collab.setPluginLoad(bob.id, workspaceA.id, 'page-sandbox', true)
  assert.equal(collab.canAccessPlugin(bob.id, workspaceA.id, 'page-sandbox'), true)
  assert.equal(collab.canAccessPlugin(ada.id, workspaceA.id, 'page-sandbox'), false)
  assert.equal(collab.canAccessPlugin(cara.id, workspaceA.id, 'page-sandbox'), false)
  assert.equal(collab.canAccessPlugin(bob.id, workspaceB.id, 'page-sandbox'), false)
  assert.deepEqual(collab.loadedPluginIds(), ['page-sandbox'])
  collab.forgetPluginLoads('page-sandbox')
  assert.deepEqual(collab.loadedPluginIds(), [])
  assert.equal(collab.canAccessPlugin(bob.id, workspaceA.id, 'page-sandbox'), false)
  collab.setPluginLoad(bob.id, workspaceA.id, 'page-sandbox', true)
  collab.setPluginLoad(bob.id, workspaceA.id, 'page-sandbox', false)
  assert.equal(collab.hasPluginLoad(bob.id, workspaceA.id, 'page-sandbox'), false)
})

test('presence drops a heartbeat older than the stale window', async () => {
  const collab = store()
  const ada = collab.register('Ada')
  const avatarDataUrl = 'data:image/png;base64,iVBORw0KGgo='
  await collab.saveAccountProfileAsync(ada.id, { avatar: avatarDataUrl })
  const workspace = collab.createWorkspace(ada.id, 'Notes')
  await collab.pulseAsync(ada.id, workspace.id, '/pages', 'p1', 10_000)
  const rows = await collab.presenceAsync(ada.id, workspace.id, 10_000)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.avatar, avatarDataUrl)
  assert.equal((await collab.presenceAsync(ada.id, workspace.id, 10_000 + 30_001)).length, 0)
})

test('login accepts the password set at register and rejects the rest', async () => {
  const collab = store()
  const ada = collab.register('', Date.now(), 'secret1', 'Ada@Example.com')
  const signed = collab.login('ada@example.com', 'secret1')
  assert.equal(signed.id, ada.id)
  assert.equal(signed.email, 'ada@example.com')
  assert.notEqual(signed.token, ada.token)
  assert.equal(collab.accountByToken(signed.token)?.id, ada.id)
  const workspaceId = collab.enter(ada.id)
  assert.equal(collab.activeWorkspaceId(), workspaceId)
  assert.equal(collab.listWorkspaces(ada.id)[0]?.name, '我的工作区')
  assert.equal(collab.enter(ada.id), workspaceId)
  assert.doesNotThrow(async () => await collab.assertPasswordAsync(ada.id, 'secret1'))
  await assert.rejects(() => collab.assertPasswordAsync(ada.id, 'wrong'), /当前密码不对/)
  const saved = collab.saveWorkspaceProfile(ada.id, { name: '蓝团', avatar: '' })
  assert.equal(saved.name, '蓝团')
  assert.equal(saved.email, 'ada@example.com')
  const directoryEntry = collab.members(ada.id, workspaceId).find((row) => row.id === ada.id)
  assert.equal(directoryEntry?.name, '蓝团')
  assert.equal(directoryEntry?.display_name, '蓝团')
  const bob = collab.register('', Date.now(), 'secret1', 'bob@example.com')
  const bobWorkspace = collab.createWorkspace(bob.id, 'Bob')
  collab.setActive(bob.id, bobWorkspace.id)
  assert.equal(collab.saveWorkspaceProfile(bob.id, { name: '蓝团', avatar: '' }).name, '蓝团')
  collab.setActive(ada.id, workspaceId)
  assert.equal(collab.workspaceProfile(ada.id).name, '蓝团')
  const other = collab.createWorkspace(ada.id, '另一区')
  collab.setActive(ada.id, other.id)
  assert.equal(collab.workspaceProfile(ada.id).name, '')
  collab.setActive(ada.id, workspaceId)
  assert.equal(collab.workspaceProfile(ada.id).name, '蓝团')
  assert.throws(() => collab.login('ada@example.com', 'wrong'), /密码不正确/)
  assert.throws(() => collab.login('nobody@example.com', 'secret1'), /账号不存在/)
  assert.throws(() => collab.register('', Date.now(), 'secret2', 'ada@example.com'), CollabError)
  assert.throws(() => collab.register('', Date.now(), '123', 'short@example.com'), CollabError)
})

test('logged-in accounts only see records in their own workspace', () => {
  const collab = store()
  const ada = collab.register('', Date.now(), 'secret1', 'ada@example.com')
  const bob = collab.register('', Date.now(), 'secret1', 'bob@example.com')
  const adaWs = collab.enter(ada.id)
  const bobWs = collab.enter(bob.id)
  assert.notEqual(adaWs, bobWs)
  collab.attach(adaWs, '/pages', 'p-ada')
  collab.attach(bobWs, '/agents', 's-bob')
  const adaView = runWithAccount(ada.id, () => collab.membership())
  const bobView = runWithAccount(bob.id, () => collab.membership())
  assert.equal(adaView.strict, true)
  assert.equal(adaView.mine.has('/pages\tp-ada'), true)
  assert.equal(adaView.mine.has('/agents\ts-bob'), false)
  assert.equal(bobView.mine.has('/agents\ts-bob'), true)
  assert.equal(bobView.mine.has('/pages\tp-ada'), false)
  assert.equal(runWithAccount(ada.id, () => collab.activeWorkspaceId()), adaWs)
  assert.equal(runWithAccount(bob.id, () => collab.activeWorkspaceId()), bobWs)
})

test('a private record stays hidden until the owner shares it with a workspace member', () => {
  const collab = store()
  const ada = collab.register('', Date.now(), 'secret1', 'ada@example.com')
  const bob = collab.register('', Date.now(), 'secret1', 'bob@example.com')
  const workspaceId = collab.enter(ada.id)
  collab.addMemberByEmail(ada.id, workspaceId, 'bob@example.com')
  collab.setActive(bob.id, workspaceId)
  runWithAccount(ada.id, () => collab.attach(workspaceId, '/pages', 'secret'))
  assert.equal(runWithAccount(ada.id, () => collab.canReadRecord('/pages', 'secret')), true)
  assert.equal(runWithAccount(bob.id, () => collab.canReadRecord('/pages', 'secret')), false)
  const shared = runWithAccount(ada.id, () =>
    collab.shareWithEmail(ada.id, '/pages', 'secret', 'bob@example.com', 'editor', 'internal'),
  )
  assert.equal(shared.people.some((row) => row.email === 'bob@example.com'), true)
  assert.equal(runWithAccount(bob.id, () => collab.canReadRecord('/pages', 'secret')), true)
  assert.throws(() => runWithAccount(bob.id, () => collab.shareWithEmail(bob.id, '/pages', 'other', 'ada@example.com')), CollabError)
})

test('sharing with a registered outsider adds an external member limited to explicit grants', () => {
  const collab = store()
  const ada = collab.register('', Date.now(), 'secret1', 'external-ada@example.com')
  const bob = collab.register('', Date.now(), 'secret1', 'external-bob@example.com')
  const workspaceId = collab.enter(ada.id)
  collab.enter(bob.id)
  runWithAccount(ada.id, () => collab.attach(workspaceId, '/pages', 'private-external'))
  runWithAccount(ada.id, () =>
    collab.shareWithEmail(ada.id, '/pages', 'private-external', bob.email, 'editor'),
  )
  const external = collab.members(ada.id, workspaceId).find((row) => row.id === bob.id)
  assert.equal(external?.member_kind, 'external')
  collab.setActive(bob.id, workspaceId)
  assert.equal(runWithAccount(bob.id, () => collab.canReadRecord('/pages', 'private-external')), true)
})

test('collaborators move a record between personal, workspace, and shared scopes', () => {
  const collab = store()
  const ada = collab.register('', Date.now(), 'secret1', 'scope-ada@example.com')
  const bob = collab.register('', Date.now(), 'secret1', 'scope-bob@example.com')
  const cara = collab.register('', Date.now(), 'secret1', 'scope-cara@example.com')
  const workspaceId = collab.enter(ada.id)
  collab.enter(bob.id)
  collab.enter(cara.id)
  collab.addMemberByEmail(ada.id, workspaceId, bob.email)

  const asAda = <T>(op: () => T) =>
    runWithAccount(ada.id, () => runWithRequestWorkspace(workspaceId, op))
  asAda(() => collab.attach(workspaceId, '/pages', 'scope-page'))
  assert.equal(asAda(() => collab.recordAccess(ada.id, '/pages', 'scope-page')).scope, 'personal')
  assert.equal(asAda(() => collab.recordAccess(ada.id, '/data', 'pages::scope-page')).scope, 'personal')
  assert.throws(
    () => asAda(() => collab.shareWithEmail(ada.id, '/pages', 'scope-page', bob.email, 'editor', 'external')),
    /已经是内部空间成员/,
  )
  assert.throws(
    () => asAda(() => collab.shareWithEmail(ada.id, '/pages', 'scope-page', cara.email, 'editor', 'internal')),
    /必须先加入当前空间/,
  )

  const internalShared = asAda(() =>
    collab.shareWithEmail(ada.id, '/pages', 'scope-page', bob.email, 'editor', 'internal'),
  )
  // K+1 模型：个人表记录分享给空间内成员 -> shared（共享），不改变归属为空间表
  assert.equal(internalShared.scope, 'shared')
  assert.equal(internalShared.people.find((row) => row.id === bob.id)?.memberKind, 'member')

  const externalShared = asAda(() =>
    collab.shareWithEmail(ada.id, '/pages', 'scope-page', cara.email, 'viewer', 'external'),
  )
  // Notion 对齐三态：分享给外部协作者仍为 shared，外部标记通过 hasExternalCollaborator 正交表达
  assert.equal(externalShared.scope, 'shared')
  assert.equal(externalShared.hasExternalCollaborator, true)
  assert.equal(externalShared.people.find((row) => row.id === cara.id)?.memberKind, 'external')
  assert.deepEqual(collab.externallySharedRecords(ada.id, workspaceId), [
    { collection: '/pages', record_id: 'scope-page' },
  ])

  const backToInternalShared = asAda(() =>
    collab.revokeRecordGrant(ada.id, '/pages', 'scope-page', 'account', cara.id),
  )
  assert.equal(backToInternalShared.scope, 'shared')
  assert.equal(backToInternalShared.hasExternalCollaborator, false)
  assert.equal(collab.members(ada.id, workspaceId).some((row) => row.id === cara.id), false)

  const backToPersonal = asAda(() =>
    collab.revokeRecordGrant(ada.id, '/pages', 'scope-page', 'account', bob.id),
  )
  assert.equal(backToPersonal.scope, 'personal')
  assert.equal(backToPersonal.private, true)
})

test('collection ownership reports Notion-aligned 3-state internal scopes plus orthogonal external collaborators', () => {
  const collab = store()
  const ada = collab.register('', Date.now(), 'secret1', 'own-ada@example.com')
  const bob = collab.register('', Date.now(), 'secret1', 'own-bob@example.com')
  const cara = collab.register('', Date.now(), 'secret1', 'own-cara@example.com')
  const workspaceId = collab.enter(ada.id)
  collab.enter(bob.id)
  collab.enter(cara.id)
  collab.addMemberByEmail(ada.id, workspaceId, bob.email)
  const asAda = <T>(op: () => T) => runWithAccount(ada.id, () => runWithRequestWorkspace(workspaceId, op))
  asAda(() => collab.attach(workspaceId, '/pages', 'only-ada'))
  asAda(() => collab.attach(workspaceId, '/pages', 'with-bob'))
  asAda(() => collab.attach(workspaceId, '/pages', 'with-cara'))
  asAda(() => collab.attach(workspaceId, '/pages', 'ws-doc', Date.now(), { accessMode: 'members' }))
  asAda(() => collab.attach(workspaceId, '/pages', 'ws-ext-doc', Date.now(), { accessMode: 'members' }))
  asAda(() => collab.shareWithEmail(ada.id, '/pages', 'with-bob', bob.email, 'viewer', 'internal'))
  asAda(() => collab.shareWithEmail(ada.id, '/pages', 'with-cara', cara.email, 'viewer', 'external'))
  asAda(() => collab.shareWithEmail(ada.id, '/pages', 'ws-ext-doc', cara.email, 'viewer', 'external'))
  const scopes = asAda(() => collab.collectionOwnership(workspaceId, '/pages'))
  const externalIds = asAda(() => collab.collectionExternalCollaborators(workspaceId, '/pages'))
  assert.equal(scopes.get('only-ada'), 'personal')
  assert.equal(scopes.get('with-bob'), 'shared')
  assert.equal(scopes.get('with-cara'), 'shared')
  assert.equal(scopes.get('ws-doc'), 'workspace')
  assert.equal(scopes.get('ws-ext-doc'), 'workspace')
  assert.equal(externalIds.has('with-cara'), true)
  assert.equal(externalIds.has('ws-ext-doc'), true)
  assert.equal(externalIds.has('with-bob'), false)
})

test('an account can join as a workspace member through a one-use invite link', async () => {
  const collab = store()
  const ada = collab.register('', Date.now(), 'secret1', 'invite-ada@example.com')
  const bob = collab.register('', Date.now(), 'secret1', 'invite-bob@example.com')
  const workspaceId = collab.enter(ada.id)
  collab.enter(bob.id)
  const invite = await collab.createWorkspaceInviteAsync(ada.id, workspaceId, 'viewer')
  const accepted = await collab.acceptWorkspaceInviteAsync(bob.id, invite.token)
  assert.equal(accepted.workspaceId, workspaceId)
  const member = collab.members(ada.id, workspaceId).find((row) => row.id === bob.id)
  assert.equal(member?.role, 'viewer')
  assert.equal(member?.member_kind, 'member')
  await assert.rejects(() => collab.acceptWorkspaceInviteAsync(bob.id, invite.token), /已过期或已使用/)
})

test('a temporary guest gets an expiring identity scoped to one record', async () => {
  const collab = store()
  const now = Date.now()
  const ada = collab.register('', now, 'secret1', 'guest-ada@example.com')
  const workspaceId = collab.enter(ada.id)
  runWithAccount(ada.id, () => {
    collab.attach(workspaceId, '/pages', 'guest-page')
    collab.attach(workspaceId, '/pages', 'other-page', now, {
      accessMode: 'members',
    })
  })
  const invite = await runWithAccount(ada.id, async () =>
    await collab.createGuestInviteAsync(ada.id, '/pages', 'guest-page', 'viewer', 1, now),
  )
  const guest = await collab.acceptGuestInviteAsync(invite.token, '小访客', now + 1)
  assert.equal(collab.accountByToken(guest.token)?.name, '小访客')
  assert.equal(collab.accountByToken(guest.token, invite.expiresAt + 1), null)
  const member = collab.members(ada.id, workspaceId).find((row) => row.id === guest.id)
  assert.equal(member?.member_kind, 'guest')
  assert.equal(runWithAccount(guest.id, () => collab.canReadRecord('/pages', 'guest-page')), true)
  assert.equal(runWithAccount(guest.id, () => collab.canReadRecord('/pages', 'other-page')), false)
  await assert.rejects(() => collab.acceptGuestInviteAsync(invite.token), /已过期或已使用/)
})

test('login sessions are hashed and can be revoked', async () => {
  const collab = store()
  const registered = collab.register('', Date.now(), 'secret1', 'ada@example.com')
  const previous = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  assert.equal(collab.accountByToken(registered.token), null)
  if (previous === undefined) delete process.env.BIU_ONLINE
  else process.env.BIU_ONLINE = previous
  const loggedIn = collab.login('ada@example.com', 'secret1')
  assert.equal(collab.accountByToken(loggedIn.token)?.id, loggedIn.id)
  const active = (await collab.listSessionsAsync(loggedIn.id)).find((row) => row.revoked_at == null)
  assert.ok(active?.expires_at && active.expires_at > Date.now())
  await collab.revokeSessionAsync(loggedIn.token)
  assert.equal(collab.accountByToken(loggedIn.token), null)
})

test('mcp credentials stay inside one workspace and die with membership', async () => {
  const collab = store()
  const ada = collab.register('', Date.now(), 'secret1', 'ada@example.com')
  const bob = collab.register('', Date.now(), 'secret1', 'bob@example.com')
  const spaceA = collab.createWorkspace(ada.id, 'A')
  const spaceB = collab.createWorkspace(bob.id, 'B')
  collab.addMemberByEmail(ada.id, spaceA.id, 'bob@example.com')
  collab.updateMemberRole(ada.id, spaceA.id, bob.id, 'viewer')
  const adaToken = await collab.issueMcpCredentialAsync(ada.id, spaceA.id, { allowedTools: ['db_list'] })
  const bobToken = await collab.issueMcpCredentialAsync(bob.id, spaceA.id)
  const issuedAt = Date.now()
  const shortLived = await collab.issueMcpCredentialAsync(ada.id, spaceA.id, { expiresAt: issuedAt + 1_000 }, issuedAt)
  assert.equal((await collab.resolveMcpCredentialAsync(adaToken.token))?.workspaceId, spaceA.id)
  assert.deepEqual((await collab.resolveMcpCredentialAsync(adaToken.token))?.allowedTools, ['db_list'])
  assert.ok(adaToken.expiresAt > Date.now())
  assert.equal((await collab.listMcpCredentialsAsync(ada.id, spaceA.id)).length, 2)
  await collab.auditMcpAsync((await collab.resolveMcpCredentialAsync(adaToken.token))!, 'db_list', true)
  assert.equal((await collab.listMcpAuditAsync(ada.id, spaceA.id))[0]?.tool_name, 'db_list')
  assert.equal((await collab.resolveMcpCredentialAsync(bobToken.token))?.role, 'viewer')
  assert.equal(await collab.resolveMcpCredentialAsync(shortLived.token, issuedAt + 1_001), null)
  await assert.rejects(() => collab.issueMcpCredentialAsync(ada.id, spaceB.id), CollabError)
  collab.removeMember(ada.id, spaceA.id, bob.id)
  assert.equal(await collab.resolveMcpCredentialAsync(bobToken.token), null)
  assert.equal((await collab.resolveMcpCredentialAsync(adaToken.token))?.accountId, ada.id)
  await collab.revokeMcpCredentialAsync(ada.id, adaToken.id)
  assert.equal(await collab.resolveMcpCredentialAsync(adaToken.token), null)
})

test('cross-workspace matrix denies strangers, viewers who write, and revoked sessions', async () => {
  const previous = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  try {
    const collab = store()
    const now = Date.now()
    const ada = collab.register('', now, 'secret1', 'ada@example.com')
    const bob = collab.register('', now, 'secret1', 'bob@example.com')
    const cara = collab.register('', now, 'secret1', 'cara@example.com')
    const spaceA = collab.createWorkspace(ada.id, 'A')
    const spaceB = collab.createWorkspace(bob.id, 'B')
    collab.addMemberByEmail(ada.id, spaceA.id, 'bob@example.com')
    collab.updateMemberRole(ada.id, spaceA.id, bob.id, 'viewer')
    runWithAccount(ada.id, () =>
      runWithRequestWorkspace(spaceA.id, () => {
        collab.attach(spaceA.id, '/pages', 'shared-page', now, { accessMode: 'members' })
        collab.attach(spaceA.id, '/agents', 'session-a', now)
      }),
    )
    assert.deepEqual(collab.tenantForRecord('/agents', 'session-a'), { workspaceId: spaceA.id, accountId: ada.id })
    const read = (accountId: string, workspaceId: string) =>
      runWithAccount(accountId, () => runWithRequestWorkspace(workspaceId, () => collab.canReadRecord('/pages', 'shared-page')))
    const update = (accountId: string, workspaceId: string) =>
      runWithAccount(accountId, () =>
        runWithRequestWorkspace(workspaceId, () =>
          collab.authorization.authorize(
            { type: 'account', accountId, workspaceId },
            'resource:update',
            { type: 'record', workspaceId, collection: '/pages', recordId: 'shared-page' },
          ).allowed,
        ),
      )
    assert.equal(collab.canReadRecord('/pages', 'shared-page'), false)
    assert.equal(read(ada.id, spaceA.id), true)
    assert.equal(update(ada.id, spaceA.id), true)
    assert.equal(read(bob.id, spaceA.id), true)
    assert.equal(update(bob.id, spaceA.id), false)
    assert.equal(read(bob.id, spaceB.id), false)
    assert.equal(read(cara.id, spaceA.id), false)
    const first = collab.openSession(ada.id, 'phone')
    const second = collab.openSession(ada.id, 'laptop', now - 1)
    assert.equal(collab.accountByToken(second.token), null)
    await collab.changePasswordAsync(ada.id, 'secret1', 'secret2', first.token)
    assert.equal(collab.accountByToken(first.token)?.id, ada.id)
    assert.throws(() => collab.login('ada@example.com', 'secret1'), CollabError)
    assert.equal(collab.login('ada@example.com', 'secret2').id, ada.id)
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
  }
})

test('authorization uses the member workspace selected by the current request', () => {
  const collab = store()
  const ada = collab.register('', Date.now(), 'secret1', 'request-ada@example.com')
  const active = collab.enter(ada.id)
  const requested = collab.createWorkspace(ada.id, 'Requested')
  collab.setActive(ada.id, active)

  const actor = runWithAccount(ada.id, () =>
    runWithRequestWorkspace(requested.id, () => collab.authorization.currentActor()),
  )
  assert.deepEqual(actor, { type: 'account', accountId: ada.id, workspaceId: requested.id })
  assert.equal(
    runWithAccount(ada.id, () =>
      runWithRequestWorkspace('ws_not_a_member', () => collab.authorization.currentActor()?.workspaceId),
    ),
    active,
  )
})

test('LAN visitors reuse the same localStorage device code as a guest member', () => {
  const collab = store()
  const ada = collab.register('', Date.now(), 'secret1', 'lan-ada@example.com')
  const workspace = collab.createWorkspace(ada.id, '本地空间')
  collab.setActive(ada.id, workspace.id)
  const first = collab.rememberLanMember(workspace.id, '11111111-2222-3333-4444-555555555555')
  const second = collab.rememberLanMember(workspace.id, '11111111-2222-3333-4444-555555555555')
  assert.equal(first?.id, second?.id)
  assert.equal(first?.name.startsWith('局域网 '), true)
  const other = collab.rememberLanMember(workspace.id, 'lanmwh8waaaaaaaa')
  const clash = collab.rememberLanMember(workspace.id, 'lanmwh8wbbbbbbbb')
  assert.notEqual(other?.name, clash?.name)
  assert.equal(collab.rememberLanMember(workspace.id, 'nope'), null)
  const listed = collab.members(ada.id, workspace.id)
  assert.equal(listed.some((row) => row.id === first?.id && row.member_kind === 'guest'), true)
  assert.equal(listed.some((row) => row.id === ada.id), true)
})

test('activeLocalActor tracks the latest logged-in account and workspacePerson respects request workspace', async () => {
  const collab = store()
  const ada = collab.register('Ada', 1000, 'secret1', 'local-ada@example.com')
  const adaWs = collab.createWorkspace(ada.id, 'Ada空间', 1001)
  const sharedWs = collab.createWorkspace(ada.id, '协作空间', 1002)
  const bob = collab.register('Bob', 1003, 'secret1', 'local-bob@example.com')
  const bobWs = collab.createWorkspace(bob.id, 'Bob空间', 1004)
  collab.setActive(ada.id, adaWs.id)
  collab.setActive(bob.id, bobWs.id)
  collab.addMember(ada.id, sharedWs.id, bob.id)
  runWithAccount(bob.id, () =>
    runWithRequestWorkspace(sharedWs.id, () => {
      collab.saveWorkspaceProfile(bob.id, { name: 'Bob(协作)' })
    }),
  )

  // Before any login, falls back to the active workspace owner
  assert.equal((await collab.activeLocalActorAsync())?.accountId, bob.id)

  // Login as Ada -> activeLocalActor resolves Ada
  const adaLogin = collab.login('local-ada@example.com', 'secret1')
  assert.equal((await collab.activeLocalActorAsync())?.accountId, ada.id)

  // Switch to Bob via login -> activeLocalActor resolves Bob
  const bobLogin = collab.login('local-bob@example.com', 'secret1')
  assert.equal((await collab.activeLocalActorAsync())?.accountId, bob.id)
  assert.equal((await collab.activeLocalActorAsync())?.workspaceId, bobWs.id)
  assert.equal((await collab.activeLocalActorAsync(sharedWs.id))?.workspaceId, sharedWs.id)

  // workspacePerson respects currentRequestWorkspaceId when actor is a member
  const inShared = runWithAccount(bob.id, () =>
    runWithRequestWorkspace(sharedWs.id, () => collab.workspacePerson(bob.id)),
  )
  assert.deepEqual(inShared, { accountId: bob.id, workspaceId: sharedWs.id, name: 'Bob(协作)' })

  // Revoking Bob's session falls back to Ada's live session
  await collab.revokeSessionAsync(bobLogin.token)
  assert.equal((await collab.activeLocalActorAsync())?.accountId, ada.id)
  await collab.revokeSessionAsync(adaLogin.token)
})

test('saveAccountProfile updates custom account name and avatar independently of email', async () => {
  const collab = store()
  const ada = collab.register('', 1000, 'secret1', 'ada@example.com')
  assert.equal(ada.name, 'ada@example.com')
  assert.equal(ada.avatar, '')

  const session = collab.login('ada@example.com', 'secret1')
  const updated = await collab.saveAccountProfileAsync(ada.id, {
    name: 'Ada Lovelace',
    avatar: 'data:image/png;base64,iVBORw0KGgo=',
  })
  assert.equal(updated.name, 'Ada Lovelace')
  assert.equal(updated.email, 'ada@example.com')
  assert.equal(updated.avatar, 'data:image/png;base64,iVBORw0KGgo=')

  const fetched = collab.accountByToken(session.token)
  assert.equal(fetched?.name, 'Ada Lovelace')
  assert.equal(fetched?.avatar, 'data:image/png;base64,iVBORw0KGgo=')

  const resetAvatar = await collab.saveAccountProfileAsync(ada.id, { avatar: '' })
  assert.equal(resetAvatar.avatar, '')
  assert.equal(resetAvatar.name, 'Ada Lovelace')

  await assert.rejects(() => collab.saveAccountProfileAsync(ada.id, { name: '   ' }), /账号名不能为空/)
  await assert.rejects(() => collab.saveAccountProfileAsync(ada.id, { avatar: 'https://evil.example/a.png' }), /头像格式不对/)
})

test('workspacePrefs isolates starredViews, starredRecords, pinnedAgents, and theme/accent/pagePrefs by (workspaceId, accountId)', async () => {
  const collab = store()
  const ada = collab.register('Ada', 1000, 'secret1', 'ada-prefs@example.com')
  const bob = collab.register('Bob', 1001, 'secret1', 'bob-prefs@example.com')
  const ws1 = collab.createWorkspace(ada.id, 'WS1', 1002)
  const ws2 = collab.createWorkspace(ada.id, 'WS2', 1003)
  collab.addMemberByEmail(ada.id, ws1.id, bob.email)
  collab.setActive(ada.id, ws1.id)
  collab.setActive(bob.id, ws1.id)

  // Ada stars a view, pins an agent, and sets dark/purple theme in ws1
  collab.saveWorkspacePrefs(
    ada.id,
    {
      starredViews: [{ path: '/pages', viewId: 'v1', name: '重要页面' }],
      starredRecords: [{ path: '/pages', recordId: 'p1', label: '首页' }],
      theme: 'dark',
      accent: 'purple',
      pagePrefs: { wide: true },
      viewOrder: { '/pages': ['v2', 'v1', 'v2'] },
    },
    ws1.id,
  )
  await collab.setAgentPinnedAsync(ada.id, 'agent_1', true, ws1.id)

  // Bob in the SAME workspace ws1 sees completely empty prefs (isolated per account)
  const bobWs1 = collab.workspacePrefs(bob.id, ws1.id)
  assert.deepEqual(bobWs1.starredViews, [])
  assert.deepEqual(bobWs1.starredRecords, [])
  assert.deepEqual(bobWs1.pinnedAgents, [])
  assert.equal(bobWs1.theme, undefined)
  assert.equal(bobWs1.accent, undefined)
  assert.deepEqual(bobWs1.viewOrder, {})

  // Ada in a DIFFERENT workspace ws2 sees completely empty prefs (isolated per workspace)
  const adaWs2 = collab.workspacePrefs(ada.id, ws2.id)
  assert.deepEqual(adaWs2.starredViews, [])
  assert.deepEqual(adaWs2.pinnedAgents, [])
  assert.equal(adaWs2.theme, undefined)
  assert.deepEqual(adaWs2.viewOrder, {})

  // Ada in ws1 still has all saved prefs and can unpin agent_1
  const adaWs1 = collab.workspacePrefs(ada.id, ws1.id)
  assert.equal(adaWs1.starredViews.length, 1)
  assert.equal(adaWs1.starredViews[0]?.viewId, 'v1')
  assert.deepEqual(adaWs1.pinnedAgents, ['agent_1'])
  assert.equal(adaWs1.theme, 'dark')
  assert.equal(adaWs1.accent, 'purple')
  assert.equal(adaWs1.pagePrefs?.wide, true)
  assert.deepEqual(adaWs1.viewOrder, { '/pages': ['v2', 'v1'] })

  // Updating another collection path merges viewOrder without clobbering '/pages'
  collab.saveWorkspacePrefs(ada.id, { viewOrder: { '/tasks': ['t2', 't1'] } }, ws1.id)
  assert.deepEqual(collab.workspacePrefs(ada.id, ws1.id).viewOrder, {
    '/pages': ['v2', 'v1'],
    '/tasks': ['t2', 't1'],
  })

  await collab.setAgentPinnedAsync(ada.id, 'agent_1', false, ws1.id)
  assert.deepEqual(collab.workspacePrefs(ada.id, ws1.id).pinnedAgents, [])
})

test('single workspace identity: nickname and avatar stay isolated per workspace without duplicate account fallback', async () => {
  const collab = store()
  const ada = collab.register('GlobalAda', Date.now(), 'secret1', 'single-ada@example.com')
  const bob = collab.register('GlobalBob', Date.now(), 'secret1', 'single-bob@example.com')
  await collab.saveAccountProfileAsync(ada.id, { avatar: 'data:image/png;base64,legacyGlobalAvatar' })
  const ws1 = collab.createWorkspace(ada.id, 'Space 1')
  const ws2 = collab.createWorkspace(ada.id, 'Space 2')
  collab.addMemberByEmail(ada.id, ws1.id, bob.email)

  collab.setActive(ada.id, ws1.id)
  collab.saveWorkspaceProfile(ada.id, {
    name: 'Space1Ada',
    avatar: 'data:image/png;base64,ws1Avatar',
  })
  collab.setActive(ada.id, ws2.id)
  collab.saveWorkspaceProfile(ada.id, {
    name: 'Space2Ada',
    avatar: 'data:image/png;base64,ws2Avatar',
  })

  // Clearing ws1 avatar must NOT clear ws2 avatar or revive legacy global avatar
  collab.setActive(ada.id, ws1.id)
  collab.saveWorkspaceProfile(ada.id, { avatar: '' })
  const ws1Member = collab.members(ada.id, ws1.id).find((m) => m.id === ada.id)
  assert.equal(ws1Member?.name, 'Space1Ada')
  assert.equal(ws1Member?.display_name, 'Space1Ada')
  assert.equal(ws1Member?.avatar, '')

  const ws2Member = collab.members(ada.id, ws2.id).find((m) => m.id === ada.id)
  assert.equal(ws2Member?.name, 'Space2Ada')
  assert.equal(ws2Member?.avatar, 'data:image/png;base64,ws2Avatar')

  // Presence reflects workspace nickname (never '未设置' or stale account name)
  await collab.pulseAsync(bob.id, ws1.id, '/pages', 'p1')
  const present = await collab.presenceAsync(ada.id, ws1.id)
  assert.equal(present.find((p) => p.accountId === bob.id)?.name, 'GlobalBob')
  assert.equal(collab.memberById(ws1.id, ada.id)?.name, 'Space1Ada')
})

test('collectionOwnership and collectionExternalCollaborators propagate inherited ancestor grants to child and grandchild records', () => {
  const collab = store()
  const ada = collab.register('Ada', Date.now(), 'secret1', 'inh-ada@example.com')
  const bob = collab.register('Bob', Date.now(), 'secret1', 'inh-bob@example.com')
  const ext = collab.register('Ext', Date.now(), 'secret1', 'inh-ext@example.com')
  const ws = collab.createWorkspace(ada.id, 'Inherit Space')
  collab.addMemberByEmail(ada.id, ws.id, bob.email)
  collab.setActive(ada.id, ws.id)

  // Parent is private, shared with internal member Bob -> 'shared'
  collab.attachAs(ws.id, '/pages', 'parent', ada.id, { accessMode: 'private' })
  collab.attachAs(ws.id, '/pages', 'child', ada.id, { accessMode: 'inherit', parentCollection: '/pages', parentRecordId: 'parent' })
  collab.attachAs(ws.id, '/pages', 'grandchild', ada.id, { accessMode: 'inherit', parentCollection: '/pages', parentRecordId: 'child' })
  collab.attachAs(ws.id, '/pages', 'detached', ada.id, { accessMode: 'private', parentCollection: '/pages', parentRecordId: 'parent' })

  // Before sharing parent, all are 'personal'
  const before = collab.collectionOwnership(ws.id, '/pages')
  assert.equal(before.get('parent'), 'personal')
  assert.equal(before.get('child'), 'personal')
  assert.equal(before.get('grandchild'), 'personal')
  assert.equal(before.get('detached'), 'personal')

  // Share parent with Bob -> parent, child, grandchild MUST all resolve to 'shared'; detached stays 'personal'
  collab.shareWithEmail(ada.id, '/pages', 'parent', bob.email, 'editor', 'internal')
  const afterShare = collab.collectionOwnership(ws.id, '/pages')
  assert.equal(afterShare.get('parent'), 'shared')
  assert.equal(afterShare.get('child'), 'shared')
  assert.equal(afterShare.get('grandchild'), 'shared')
  assert.equal(afterShare.get('detached'), 'personal')

  // Share parent with external collaborator -> child & grandchild inherit hasExternal too; detached does not
  collab.shareWithEmail(ada.id, '/pages', 'parent', ext.email, 'viewer', 'external')
  const externals = collab.collectionExternalCollaborators(ws.id, '/pages')
  assert.equal(externals.has('parent'), true)
  assert.equal(externals.has('child'), true)
  assert.equal(externals.has('grandchild'), true)
  assert.equal(externals.has('detached'), false)

  // Switching parent to 'members' upgrades parent, child, grandchild to 'workspace'; detached stays 'personal'
  collab.setRecordAccessMode(ada.id, '/pages', 'parent', 'members', 'editor')
  const afterMembers = collab.collectionOwnership(ws.id, '/pages')
  assert.equal(afterMembers.get('parent'), 'workspace')
  assert.equal(afterMembers.get('child'), 'workspace')
  assert.equal(afterMembers.get('grandchild'), 'workspace')
  assert.equal(afterMembers.get('detached'), 'personal')
})

test('recordAccess, collectionInheritedSources, and collectInheritingDescendants follow Notion additive inheritance and strict detach isolation', async () => {
  const collab = store()
  const ada = collab.register('Ada', Date.now(), 'secret1', 'tree-ada@example.com')
  const bob = collab.register('Bob', Date.now(), 'secret1', 'tree-bob@example.com')
  const carol = collab.register('Carol', Date.now(), 'secret1', 'tree-carol@example.com')
  const ext = collab.register('Ext', Date.now(), 'secret1', 'tree-ext@example.com')
  const ws = collab.createWorkspace(ada.id, 'Tree Notion Space')
  collab.addMemberByEmail(ada.id, ws.id, bob.email)
  collab.addMemberByEmail(ada.id, ws.id, carol.email)
  collab.setActive(ada.id, ws.id)

  collab.attachAs(ws.id, '/pages', 'root', ada.id, { accessMode: 'private' })
  collab.attachAs(ws.id, '/pages', 'child-inh', ada.id, { accessMode: 'inherit', parentCollection: '/pages', parentRecordId: 'root' })
  collab.attachAs(ws.id, '/pages', 'grand-inh', ada.id, { accessMode: 'inherit', parentCollection: '/pages', parentRecordId: 'child-inh' })
  collab.attachAs(ws.id, '/pages', 'child-det', ada.id, { accessMode: 'private', parentCollection: '/pages', parentRecordId: 'root' })
  collab.attachAs(ws.id, '/pages', 'grand-under-det', ada.id, { accessMode: 'inherit', parentCollection: '/pages', parentRecordId: 'child-det' })

  // 1. Share root with Bob & Ext -> child-inh's recordAccess merges scope='shared' & hasExternalCollaborator=true
  collab.shareWithEmail(ada.id, '/pages', 'root', bob.email, 'viewer', 'internal')
  collab.shareWithEmail(ada.id, '/pages', 'root', ext.email, 'viewer', 'external')

  const childAccess = collab.recordAccess(ada.id, '/pages', 'child-inh')
  assert.equal(childAccess.scope, 'shared')
  assert.equal(childAccess.private, false)
  assert.equal(childAccess.hasExternalCollaborator, true)
  assert.equal(childAccess.inheritance.mode, 'inherit')
  assert.equal(childAccess.inheritance.ancestors.length, 1)

  // 2. Adding a direct collaborator Carol on child-inh MUST keep inheritance enabled (Notion additive model)
  collab.shareWithEmail(ada.id, '/pages', 'child-inh', carol.email, 'editor', 'internal')
  const afterAdditive = collab.recordAccess(ada.id, '/pages', 'child-inh')
  assert.equal(afterAdditive.inheritance.mode, 'inherit')
  assert.equal(afterAdditive.accessMode, 'inherit')
  assert.equal(afterAdditive.scope, 'shared')
  assert.equal(afterAdditive.people.some((p) => p.id === carol.id), true)

  // 3. Public share source inheritance: root is published -> child-inh & grand-inh inherit; child-det & grand-under-det do NOT
  const directPublic = new Set<string>(['/pages\troot'])
  const sources = collab.collectionInheritedSources(ws.id, '/pages', directPublic)
  assert.deepEqual(sources.get('child-inh'), { collection: '/pages', recordId: 'root' })
  assert.deepEqual(sources.get('grand-inh'), { collection: '/pages', recordId: 'root' })
  assert.equal(sources.has('root'), false)
  assert.equal(sources.has('child-det'), false)
  assert.equal(sources.has('grand-under-det'), false)

  // 4. collectInheritingDescendants strictly truncates at detached child-det
  const descendants = collab.collectInheritingDescendants(ws.id, '/pages', 'root')
  assert.deepEqual(
    descendants.map((d) => d.recordId).sort(),
    ['child-inh', 'grand-inh'],
  )

  // 5. Turning OFF inheritance on child-inh drops inherited Bob/Ext & public share while preserving direct grant Carol
  await collab.setRecordInheritanceAsync(ada.id, '/pages', 'child-inh', 'custom')
  const detachedChildAccess = collab.recordAccess(ada.id, '/pages', 'child-inh')
  assert.equal(detachedChildAccess.inheritance.mode, 'custom')
  assert.equal(detachedChildAccess.scope, 'shared') // still has direct grant Carol
  assert.equal(detachedChildAccess.hasExternalCollaborator, false) // no longer inherits Ext
  assert.equal(detachedChildAccess.people.some((p) => p.id === carol.id), true)
  assert.deepEqual(
    collab.collectInheritingDescendants(ws.id, '/pages', 'root').map((d) => d.recordId),
    [],
  )

  // 6. /data composite recordId ('pages::child-inh') resolves cleanly in shareWithEmail and setRecordInheritance
  await collab.setRecordInheritanceAsync(ada.id, '/data', 'pages::child-inh', 'inherit')
  assert.equal(collab.recordAccess(ada.id, '/pages', 'child-inh').inheritance.mode, 'inherit')
  collab.shareWithEmail(ada.id, '/data', 'pages::child-inh', bob.email, 'commenter', 'internal')
  assert.equal(
    collab.recordAccess(ada.id, '/pages', 'child-inh').people.find((p) => p.id === bob.id)?.role,
    'commenter',
  )
})

test('setRecordAccessMode and batchUpdateRecordPermissions protect the last live workspace view even with orphan ghost policies', () => {
  const collab = store()
  const ada = collab.register('Ada', Date.now(), 'secret1', 'ws-view-guard@example.com')
  const ws = collab.createWorkspace(ada.id, 'Acme')
  collab.setActive(ada.id, ws.id)

  const db = (collab as unknown as { db: import('node:sqlite').DatabaseSync }).db
  const insertSavedView = (viewId: string) => {
    db.prepare(
      `INSERT INTO saved_views (workspace_id, collection, view_id, payload_json, updated_at, revision)
       VALUES (?, '/pages', ?, ?, ?, 1)`,
    ).run(ws.id, viewId, JSON.stringify({ id: viewId, name: viewId, mode: 'table' }), Date.now())
  }

  // 1. 模拟历史已删除视图残留的幽灵策略行（仅在 resource_policies 中为 members，不在 saved_views 中）
  collab.attachAs(ws.id, '/views', 'pages::builtin-all:/pages', ada.id, {
    accessMode: 'members',
    memberDefaultRole: 'viewer',
  })

  // 2. 当前 saved_views 中只有 1 个有效空间视图 v_ws_1 和 1 个私人视图 v_priv_1
  insertSavedView('v_ws_1')
  insertSavedView('v_priv_1')
  collab.attachAs(ws.id, '/views', 'pages::v_ws_1', ada.id, { accessMode: 'members', memberDefaultRole: 'editor' })
  collab.attachAs(ws.id, '/views', 'pages::v_priv_1', ada.id, { accessMode: 'private', memberDefaultRole: 'viewer' })

  // 3. 不能把唯一有效的空间视图切回 private（哪怕存在幽灵策略行）
  assert.throws(
    () => collab.setRecordAccessMode(ada.id, '/views', 'pages::v_ws_1', 'private'),
    /至少保留一个空间视图/,
  )

  // 4. 批量将两个有效空间视图同时切为 private 时，最多只转换 1 个，最后一个被保留
  insertSavedView('v_ws_2')
  collab.attachAs(ws.id, '/views', 'pages::v_ws_2', ada.id, { accessMode: 'members', memberDefaultRole: 'editor' })
  const batchRes = collab.batchUpdateRecordPermissions(ada.id, {
    collection: '/views',
    recordIds: ['pages::v_ws_1', 'pages::v_ws_2'],
    mode: 'access_mode',
    accessMode: 'private',
  })
  assert.equal(batchRes.updatedCount, 1)
  assert.equal(batchRes.skippedCount, 1)
  const remainingScopes = collab.collectionOwnership(ws.id, '/views')
  const liveWorkspaceCount = ['pages::v_ws_1', 'pages::v_ws_2'].filter((id) => remainingScopes.get(id) === 'workspace').length
  assert.equal(liveWorkspaceCount, 1)
})

test('accountByToken throttles and batches last_seen_at writes across 60s window', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-auth-throttle-'))
  dirs.push(dir)
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  const collab = new CollabStore(db)
  const ada = collab.register('Ada', Date.now(), 'secret123', 'ada@example.com')
  const logged = collab.login('ada@example.com', 'secret123', 'test-device')

  const readLastSeen = () =>
    Number(
      (
        db.prepare('SELECT last_seen_at FROM auth_sessions WHERE account_id = ? ORDER BY created_at DESC LIMIT 1').get(ada.id) as
          | { last_seen_at?: number }
          | undefined
      )?.last_seen_at ?? 0,
    )

  const t0 = readLastSeen()
  assert.ok(t0 > 0)
  assert.equal(collab.accountByToken(logged.token, t0 + 1_000)?.id, ada.id)
  assert.equal(collab.flushLastSeenUpdates(), 0)
  assert.equal(readLastSeen(), t0)

  assert.equal(collab.accountByToken(logged.token, t0 + 30_000)?.id, ada.id)
  assert.equal(collab.flushLastSeenUpdates(), 0)
  assert.equal(readLastSeen(), t0)

  // Crossing 60s queues update in memory without immediate sync SQLite write on read path
  assert.equal(collab.accountByToken(logged.token, t0 + 60_000)?.id, ada.id)
  assert.equal(readLastSeen(), t0)

  // Flushing persists all coalesced last_seen_at updates in a single transaction
  assert.equal(collab.flushLastSeenUpdates(), 1)
  assert.equal(readLastSeen(), t0 + 60_000)
})

test('A2: workspace owner transfer rejects external/guest members and guards owner against cleanupExternalMembership & addMember downgrade', () => {
  const collab = store()
  const ada = collab.register('Ada', Date.now(), 'secret1', 'a2-ada@example.com')
  const bob = collab.register('Bob', Date.now(), 'secret1', 'a2-bob@example.com')
  const cara = collab.register('Cara', Date.now(), 'secret1', 'a2-cara@example.com')
  const ws = collab.createWorkspace(ada.id, 'Owner Invariant Space')
  collab.setActive(ada.id, ws.id)
  collab.attachAs(ws.id, '/pages', 'p1', ada.id, { accessMode: 'private' })

  // Share p1 externally with Bob -> workspace_members gets (ws, bob, role='member', member_kind='external')
  collab.shareWithEmail(ada.id, '/pages', 'p1', bob.email, 'viewer', 'external')
  const db = (collab as unknown as { db: import('node:sqlite').DatabaseSync }).db
  const bobRow = db
    .prepare('SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?')
    .get(ws.id, bob.id) as { role: string; member_kind: string }
  assert.deepEqual({ ...bobRow }, { role: 'member', member_kind: 'external' })

  // 1. Transferring ownership to an external collaborator MUST be rejected
  assert.throws(() => collab.updateMemberRole(ada.id, ws.id, bob.id, 'owner'), /正式成员/)
  assert.equal(collab.workspaceOwnerId(ws.id), ada.id)

  // 2. Even if legacy/corrupted data had an external owner row, cleanupExternalMembership & addMember NEVER delete or downgrade role='owner'
  collab.addMember(ada.id, ws.id, cara.id)
  collab.updateMemberRole(ada.id, ws.id, cara.id, 'admin')
  db.prepare(`UPDATE workspace_members SET member_kind = 'external' WHERE workspace_id = ? AND account_id = ?`).run(
    ws.id,
    ada.id,
  )
  ;(collab as unknown as { workspaces: { cleanupExternalMembership: (w: string, a: string) => void } }).workspaces.cleanupExternalMembership(
    ws.id,
    ada.id,
  )
  const afterCleanup = db
    .prepare('SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?')
    .get(ws.id, ada.id) as { role: string; member_kind: string } | undefined
  assert.equal(afterCleanup?.role, 'owner')

  collab.addMember(cara.id, ws.id, ada.id)
  const afterAddMember = db
    .prepare('SELECT role, member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?')
    .get(ws.id, ada.id) as { role: string; member_kind: string }
  assert.deepEqual({ ...afterAddMember }, { role: 'owner', member_kind: 'member' })

  // 3. Transferring ownership to full member Cara succeeds and keeps single owner with member_kind='member'
  collab.updateMemberRole(ada.id, ws.id, cara.id, 'owner')
  const owners = db
    .prepare(`SELECT account_id, member_kind FROM workspace_members WHERE workspace_id = ? AND role = 'owner'`)
    .all(ws.id) as Array<{ account_id: string; member_kind: string }>
  assert.deepEqual(
    owners.map((r) => ({ ...r })),
    [{ account_id: cara.id, member_kind: 'member' }],
  )
  assert.equal(collab.workspaceOwnerId(ws.id), cara.id)
})

test('A5-ACL: recordAccess filters out unreadable private ancestors so collaborators/emails are never leaked', () => {
  const collab = store()
  const alice = collab.register('Alice', Date.now(), 'secret1', 'a5-alice@example.com')
  const bob = collab.register('Bob', Date.now(), 'secret1', 'a5-bob@example.com')
  const carol = collab.register('Carol', Date.now(), 'secret1', 'a5-carol@example.com')
  const ws = collab.createWorkspace(alice.id, 'Ancestor Privacy Space')
  collab.addMemberByEmail(alice.id, ws.id, bob.email)
  collab.addMemberByEmail(alice.id, ws.id, carol.email)
  collab.setActive(alice.id, ws.id)

  // Alice owns private p_secret shared only with Carol
  collab.attachAs(ws.id, '/pages', 'p_secret', alice.id, { accessMode: 'private' })
  collab.shareWithEmail(alice.id, '/pages', 'p_secret', carol.email, 'viewer', 'internal')

  // Bob has a child record whose parent points to p_secret
  collab.attachAs(ws.id, '/pages', 'c_bob', bob.id, {
    accessMode: 'inherit',
    parentCollection: '/pages',
    parentRecordId: 'p_secret',
  })

  // Bob cannot read p_secret -> recordAccess MUST NOT expose p_secret's owner, Carol's email, or access rows
  const bobAccess = collab.recordAccess(bob.id, '/pages', 'c_bob')
  assert.deepEqual(bobAccess.inheritance.ancestors, [])
  assert.equal(JSON.stringify(bobAccess).includes('a5-carol@example.com'), false)

  // Alice CAN read p_secret (and inherits access to c_bob) -> sees p_secret in ancestors
  const aliceAccess = collab.recordAccess(alice.id, '/pages', 'c_bob')
  assert.equal(aliceAccess.inheritance.ancestors.length, 1)
  assert.equal(aliceAccess.inheritance.ancestors[0]?.recordId, 'p_secret')
  assert.equal(aliceAccess.inheritance.ancestors[0]?.people.some((p) => p.email === 'a5-carol@example.com'), true)
})

test('A7: CollabStore.sessionIdByToken and isSessionActive reflect logout, revokeSession, and password change immediately', async () => {
  const collab = store()
  const alice = collab.register('Alice', Date.now(), 'old-secret-1', 'a7-alice@example.com')
  const ses1 = collab.login('a7-alice@example.com', 'old-secret-1', 'laptop')
  const ses2 = collab.login('a7-alice@example.com', 'old-secret-1', 'phone')

  const sid1 = collab.sessionIdByToken(ses1.token)
  const sid2 = collab.sessionIdByToken(ses2.token)
  assert.ok(sid1)
  assert.ok(sid2)
  assert.notEqual(sid1, sid2)
  assert.equal(collab.isSessionActive(alice.id, sid1), true)
  assert.equal(collab.isSessionActive(alice.id, sid2), true)

  // Logging out ses1 immediately invalidates sid1 while keeping sid2 active
  await collab.revokeSessionAsync(ses1.token)
  assert.equal(collab.sessionIdByToken(ses1.token), null)
  assert.equal(collab.isSessionActive(alice.id, sid1), false)
  assert.equal(collab.isSessionActive(alice.id, sid2), true)

  // Changing password from a new session revokes ses2 immediately
  const ses3 = collab.login('a7-alice@example.com', 'old-secret-1', 'tablet')
  const sid3 = collab.sessionIdByToken(ses3.token)
  assert.ok(sid3)
  await collab.changePasswordAsync(alice.id, 'old-secret-1', 'new-secret-2', ses3.token)
  assert.equal(collab.isSessionActive(alice.id, sid2), false)
  assert.equal(collab.isSessionActive(alice.id, sid3), true)
})

test('R2 authz hardening: shareWithAccount enforces allowExternalShare, listPublicPluginReleases supports includeTakenDown, guest editor works on /pages, removeMember scopes leases to workspace', async () => {
  const db = openAndMigrateBiu(':memory:')
  const collab = new CollabStore(db)
  try {
    const ada = collab.register('Ada', 100, 'secret1', 'r2-ada@example.com')
    const ext = collab.register('Ext', 101, 'secret1', 'r2-ext@example.com')
    const bob = collab.register('Bob', 102, 'secret1', 'r2-bob@example.com')
    const wsA = collab.createWorkspace(ada.id, 'WS A', 103)
    const wsB = collab.createWorkspace(ada.id, 'WS B', 104)
    collab.addMemberByEmail(ada.id, wsA.id, ext.email)
    collab.addMemberByEmail(ada.id, wsA.id, bob.email)
    collab.addMemberByEmail(ada.id, wsB.id, bob.email)
    db.prepare(`UPDATE workspace_members SET member_kind = 'external' WHERE workspace_id = ? AND account_id = ?`).run(
      wsA.id,
      ext.id,
    )

    const asAdaWsA = <T>(fn: () => T) => runWithAccount(ada.id, () => runWithRequestWorkspace(wsA.id, fn))
    const asAdaWsB = <T>(fn: () => T) => runWithAccount(ada.id, () => runWithRequestWorkspace(wsB.id, fn))

    asAdaWsA(() => {
      collab.attach(wsA.id, '/pages', 'doc-ext', 110, { accessMode: 'private' })
      collab.attach(wsA.id, '/pages', 'doc-guest-edit', 111, { accessMode: 'private' })
      collab.attach(wsA.id, '/agents', 'ag-ws-a', 112, { accessMode: 'private' })
    })
    asAdaWsB(() => {
      collab.attach(wsB.id, '/agents', 'ag-ws-b', 113, { accessMode: 'private' })
    })

    // 1. shareWithAccount enforces allowExternalShare for external collaborators
    await collab.updateWorkspacePermissionsAsync(ada.id, wsA.id, { collections: { '/pages': { allowExternalShare: false } } })
    assert.throws(
      () => asAdaWsA(() => collab.shareWithAccount(ada.id, '/pages', 'doc-ext', ext.id, 'viewer')),
      /关闭该数据类型的外部分享/,
    )

    // Re-enable external share to test guest editor invites
    await collab.updateWorkspacePermissionsAsync(ada.id, wsA.id, { collections: { '/pages': { allowExternalShare: true } } })
    const pageGuestInv = await asAdaWsA(async () => await collab.createGuestInviteAsync(ada.id, ' /pages ', ' doc-guest-edit ', 'editor', 1, 200))
    assert.equal(pageGuestInv.collection, '/pages')
    assert.equal(pageGuestInv.recordId, 'doc-guest-edit')
    assert.equal(pageGuestInv.role, 'editor')
    const pageGuest = await collab.acceptGuestInviteAsync(pageGuestInv.token, 'Guest Editor', 201)
    assert.equal(
      collab.authorization.authorize(
        { type: 'account', accountId: pageGuest.id, workspaceId: wsA.id },
        'resource:update',
        { type: 'record', workspaceId: wsA.id, collection: '/pages', recordId: 'doc-guest-edit' },
      ).allowed,
      true,
      'guest with explicit editor grant on /pages must be allowed to edit',
    )

    // Guest invite on /agents must persist effectiveResourceRole = 'viewer' and block editing
    const agentGuestInv = await asAdaWsA(async () => await collab.createGuestInviteAsync(ada.id, '/agents', 'ag-ws-a', 'editor', 1, 202))
    assert.equal(agentGuestInv.role, 'viewer')
    const agentGuest = await collab.acceptGuestInviteAsync(agentGuestInv.token, 'Guest Agent Viewer', 203)
    assert.equal(
      collab.authorization.authorize(
        { type: 'account', accountId: agentGuest.id, workspaceId: wsA.id },
        'resource:update',
        { type: 'record', workspaceId: wsA.id, collection: '/agents', recordId: 'ag-ws-a' },
      ).allowed,
      false,
      'guest on /agents must stay capped at viewer',
    )

    // 2. listPublicPluginReleases(pluginId?, { includeTakenDown: true }) exposes taken-down plugins for SuperAdmin
    const sub = collab.submitPublicPlugin({
      pluginId: 'r2-pub-plug',
      versionHash: 'a'.repeat(64),
      versionLabel: '1.0.0',
      workspaceId: wsA.id,
      submittedBy: ada.id,
      manifest: { id: 'r2-pub-plug', name: 'R2 Plug' },
    })
    collab.reviewPublicPluginSubmission(sub.id, { approve: true, reviewerId: ada.id })
    assert.equal(collab.listPublicPluginReleases().some((r) => r.pluginId === 'r2-pub-plug'), true)
    collab.setPluginTakedown('r2-pub-plug', true, { byAccountId: ada.id, reason: 'test takedown' })
    assert.equal(collab.listPublicPluginReleases().some((r) => r.pluginId === 'r2-pub-plug'), false)
    assert.equal(collab.listPublicPluginReleases('r2-pub-plug').length, 0)
    assert.equal(
      collab.listPublicPluginReleases(undefined, { includeTakenDown: true }).some((r) => r.pluginId === 'r2-pub-plug'),
      true,
    )
    assert.equal(collab.listPublicPluginReleases('r2-pub-plug', { includeTakenDown: true }).length, 1)

    // 3. removeMember deletes session_execution_leases ONLY for workspace sessions, preserving leases in other workspaces
    db.prepare(
      `INSERT INTO session_execution_leases (session_id, account_id, lease_id, executor_id, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('ag-ws-a', bob.id, 'lease-a', 'exec-1', 999_999, 100)
    db.prepare(
      `INSERT INTO session_execution_leases (session_id, account_id, lease_id, executor_id, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('ag-ws-b', bob.id, 'lease-b', 'exec-1', 999_999, 100)

    collab.removeMember(ada.id, wsA.id, bob.id)
    const remainingLeases = (
      db.prepare('SELECT session_id FROM session_execution_leases WHERE account_id = ?').all(bob.id) as Array<{
        session_id: string
      }>
    ).map((r) => r.session_id)
    assert.deepEqual(remainingLeases, ['ag-ws-b'])
  } finally {
    db.close()
  }
})
