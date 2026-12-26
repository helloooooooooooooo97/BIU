import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context, Service } from 'cordis'
import type { BlobStorePort } from '@biu/host-runtime/ports'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { CollabStore } from '@biu/host-account/store'
import { DatabaseService } from '@biu/core-file-system/host'
import { assertSkillSourcePathAsync } from './store.ts'
import * as skillsPlugin from './index.ts'
import type { SkillsService } from './index.ts'

function createMemoryBlobStore(): BlobStorePort & { objects: Map<string, Buffer> } {
  const objects = new Map<string, Buffer>()
  return {
    driver: 's3',
    isDistributed: true,
    objects,
    async put(key, data) {
      const buf = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data)
      objects.set(key, buf)
      return { key, size: buf.length, updatedAt: Date.now() }
    },
    async get(key) {
      const buf = objects.get(key)
      return buf ? Buffer.from(buf) : null
    },
    async head(key) {
      const buf = objects.get(key)
      return buf ? { key, size: buf.length, updatedAt: Date.now() } : null
    },
    async delete(key) {
      return objects.delete(key)
    },
    async list(prefix = '') {
      const out: string[] = []
      for (const k of objects.keys()) {
        if (!prefix || k.startsWith(prefix)) out.push(k)
      }
      return out.sort()
    },
    async putCas() {
      throw new Error('not implemented in mock')
    },
    async getCas() {
      return null
    },
    signAssetTicket() {
      return { uid: '', ws: '', exp: 0, sig: '' }
    },
    verifyAssetTicket() {
      return null
    },
    resolveDownloadUrl(name) {
      return `/api/db/file/${name}`
    },
  }
}

const originalOnline = process.env.BIU_ONLINE
const originalSkillRoot = process.env.BIU_SKILL_ROOT
const originalDataDir = process.env.BIU_DATA_DIR
const tempDirs: string[] = []

afterEach(() => {
  if (originalOnline === undefined) delete process.env.BIU_ONLINE
  else process.env.BIU_ONLINE = originalOnline
  if (originalSkillRoot === undefined) delete process.env.BIU_SKILL_ROOT
  else process.env.BIU_SKILL_ROOT = originalSkillRoot
  if (originalDataDir === undefined) delete process.env.BIU_DATA_DIR
  else process.env.BIU_DATA_DIR = originalDataDir
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

type RouteHandler = (route: {
  query?: URLSearchParams
  json: () => Promise<unknown>
  send: (status: number, body: unknown) => void
  res: { writeHead: (status: number, headers: Record<string, string>) => void; end: (body: string) => void }
}) => Promise<void> | void

test('core-skills isolates skills, promptSection, and HTTP endpoints per workspace in cloud RBAC mode', async () => {
  const root = mkdtempSync(join(tmpdir(), 'biu-skills-tenant-'))
  tempDirs.push(root)
  process.env.BIU_ONLINE = '1'
  process.env.BIU_DATA_DIR = root
  process.env.BIU_SKILL_ROOT = join(root, 'skill')

  const routes = new Map<string, RouteHandler>()
  const blob = createMemoryBlobStore()
  const ctx = new Context()
  ctx.provide('tools')
  ctx.set('tools', { register: () => {} } as never)
  ctx.provide('database')
  ctx.set('database', { register: () => {} } as never)
  ctx.provide('blob' as never)
  ctx.set('blob' as never, blob as never)
  ctx.provide('http')
  ctx.set('http', {
    route(method: string, path: string, handler: RouteHandler) {
      routes.set(`${method} ${path}`, handler)
    },
  } as never)

  await ctx.plugin(skillsPlugin)
  const skills = ctx.get('skills') as unknown as SkillsService
  assert.ok(skills)

  // Workspace A imports a skill with an extra file (via BlobStorePort — zero local Pod disk writes)
  await runWithRequestWorkspace('ws-alpha', () =>
    skills.importAsync({
      id: 'alpha-secret',
      name: 'Alpha Skill',
      description: 'INJECT_ALPHA_ONLY',
      files: [
        { path: 'SKILL.md', content: '---\nname: Alpha Skill\ndescription: INJECT_ALPHA_ONLY\n---\nSecret body A' },
        { path: 'script.sh', content: 'echo alpha-secret' },
      ],
    }),
  )
  assert.deepEqual(readdirSync(root), [], 'cloud mode must create ZERO local files under skill root')

  // Workspace B must not see Workspace A's skill in list, promptSection, read, or fileText
  await runWithRequestWorkspace('ws-beta', async () => {
    assert.deepEqual((await skills.listAsync()).filter((s) => s.id !== 'biu-orchestrate'), [])
    assert.doesNotMatch(await skills.promptSectionAsync(), /INJECT_ALPHA_ONLY/)
    await assert.rejects(() => skills.readAsync('alpha-secret'), /unknown skill/)
    await assert.rejects(() => skills.fileTextAsync('alpha-secret', 'script.sh'), /unknown skill/)
  })

  // Workspace A sees its own skill
  await runWithRequestWorkspace('ws-alpha', async () => {
    assert.equal((await skills.listAsync()).filter((s) => s.id !== 'biu-orchestrate').length, 1)
    assert.match(await skills.promptSectionAsync(), /INJECT_ALPHA_ONLY/)
    assert.equal(await skills.fileTextAsync('alpha-secret', 'script.sh'), 'echo alpha-secret')
  })

  // Missing workspace context fails closed
  assert.deepEqual(await skills.listAsync(), [])
  assert.doesNotMatch(await skills.promptSectionAsync(), /INJECT_ALPHA_ONLY/)
  await assert.rejects(() => skills.createAsync({ name: 'orphan', description: 'nope' }), /缺少工作区上下文/)

  // HTTP routes reject missing workspace context with 403
  const importRoute = routes.get('POST /api/skills/import')!
  const fileRoute = routes.get('GET /api/skills/file')!
  let importStatus = 0
  await importRoute({
    json: async () => ({ files: [{ path: 'SKILL.md', content: 'hi' }] }),
    send(s) {
      importStatus = s
    },
    res: { writeHead() {}, end() {} },
  })
  assert.equal(importStatus, 403)

  let fileStatus = 0
  await fileRoute({
    query: new URLSearchParams({ id: 'alpha-secret', path: 'script.sh' }),
    json: async () => ({}),
    send(s) {
      fileStatus = s
    },
    res: { writeHead() {}, end() {} },
  })
  assert.equal(fileStatus, 403)

  // Workspace B requesting Workspace A's file via HTTP -> 404
  let crossFileStatus = 0
  await runWithRequestWorkspace('ws-beta', async () => {
    await fileRoute({
      query: new URLSearchParams({ id: 'alpha-secret', path: 'script.sh' }),
      json: async () => ({}),
      send(s) {
        crossFileStatus = s
      },
      res: { writeHead() {}, end() {} },
    })
  })
  assert.equal(crossFileStatus, 404)

  // Cloud mode refuses host filesystem `from` paths
  const hostFile = join(root, 'secret.txt')
  writeFileSync(hostFile, 'top-secret')
  await assert.rejects(() => assertSkillSourcePathAsync(hostFile), /不允许通过宿主机路径/)
})

test('core-skills isolates enabled/disabled state per account within the same workspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'biu-skills-per-account-'))
  tempDirs.push(root)
  process.env.BIU_ONLINE = '1'
  process.env.BIU_DATA_DIR = root
  process.env.BIU_SKILL_ROOT = join(root, 'skill')

  const owners = new Map<string, string>()
  const readableBy = new Map<string, Set<string>>()

  const ctx = new Context()
  const blob = createMemoryBlobStore()
  ctx.provide('tools')
  ctx.set('tools', { register: () => {} } as never)
  ctx.provide('database')
  ctx.set('database', { register: () => {} } as never)
  ctx.provide('blob' as never)
  ctx.set('blob' as never, blob as never)
  ctx.provide('http')
  ctx.set('http', { route: () => {} } as never)
  ctx.provide('account' as never)
  ctx.set('account' as never, {
    store: {
      collectionRecordOwners: (_ws: string, col: string) => (col === '/skills' ? owners : new Map()),
      collectionRecordOwnersAsync: async (_ws: string, col: string) => (col === '/skills' ? owners : new Map()),
    },
    authorization: {
      currentActor: () => null,
      authorize: (
        actor: { accountId: string },
        _action: string,
        resource: { collection: string; recordId: string },
      ) => ({
        allowed:
          owners.get(resource.recordId) === actor.accountId ||
          Boolean(readableBy.get(resource.recordId)?.has(actor.accountId)),
      }),
    },
  } as never)

  await ctx.plugin(skillsPlugin)
  const skills = ctx.get('skills') as unknown as SkillsService
  const auth = (ctx.get('account' as never) as unknown as { authorization: { currentActor: () => unknown } }).authorization
  const asUser = <T>(accountId: string, fn: () => T) => {
    auth.currentActor = () => ({ accountId, workspaceId: 'ws-team' })
    return runWithRequestWorkspace('ws-team', () => runWithAccount(accountId, fn))
  }

  // Ada creates a skill (enabled by default for Ada)
  const created = await asUser('acc-ada', () =>
    skills.createAsync({
      id: 'shared-review',
      name: 'Code Review',
      description: 'REVIEW_SKILL_MARKER',
      notes: 'Review checklist',
    }),
  )
  owners.set(created.id, 'acc-ada')
  readableBy.set(created.id, new Set(['acc-bob']))

  // Ada sees it enabled and in her prompt
  await asUser('acc-ada', async () => {
    assert.equal((await skills.recordOrNullAsync(created.id))?.enabled, true)
    assert.match(await skills.promptSectionAsync(), /REVIEW_SKILL_MARKER/)
  })

  // Bob can see the shared skill, but it defaults to disabled for Bob (no prompt pollution)
  await asUser('acc-bob', async () => {
    assert.equal((await skills.listAsync()).filter((s) => s.id !== 'biu-orchestrate').length, 1)
    assert.equal((await skills.recordOrNullAsync(created.id))?.enabled, false)
    assert.doesNotMatch(await skills.promptSectionAsync(), /REVIEW_SKILL_MARKER/)
  })

  // Bob enables it for himself -> Bob sees enabled=true; Ada is unaffected
  await asUser('acc-bob', async () => {
    await skills.setEnabledAsync(created.id, true)
    assert.equal((await skills.recordOrNullAsync(created.id))?.enabled, true)
    assert.match(await skills.promptSectionAsync(), /REVIEW_SKILL_MARKER/)
  })

  // Ada disables it for herself -> Ada sees enabled=false, while Bob STILL sees enabled=true
  await asUser('acc-ada', async () => {
    await skills.setEnabledAsync(created.id, false)
    assert.equal((await skills.recordOrNullAsync(created.id))?.enabled, false)
    assert.doesNotMatch(await skills.promptSectionAsync(), /REVIEW_SKILL_MARKER/)
  })
  await asUser('acc-bob', async () => {
    assert.equal((await skills.recordOrNullAsync(created.id))?.enabled, true)
    assert.match(await skills.promptSectionAsync(), /REVIEW_SKILL_MARKER/)
  })

  // Non-authorized user Carol cannot toggle enabled
  await asUser('acc-carol', async () => {
    await assert.rejects(() => skills.setEnabledAsync(created.id, true), /permission denied/)
  })

  // ZERO local disk files created in cloud mode!
  assert.deepEqual(readdirSync(root), [], 'cloud per-account enabled state must not write local files')
})

test('core-skills allocates globally unique ids across workspaces and recovers from legacy orphan new-skill.md', async () => {
  const root = mkdtempSync(join(tmpdir(), 'biu-skills-multi-ws-'))
  tempDirs.push(root)
  process.env.BIU_ONLINE = '1'
  process.env.BIU_DATA_DIR = root
  process.env.BIU_SKILL_ROOT = join(root, 'skill')

  const ctx = new Context()
  const blob = createMemoryBlobStore()
  const sqlDriver = new SqliteAsyncDriver({ path: join(root, 'biu.sqlite') })
  ctx.provide('sqlDriver')
  ctx.set('sqlDriver', sqlDriver as never)
  ctx.provide('blob' as never)
  ctx.set('blob' as never, blob as never)
  ctx.provide('tools')
  ctx.set('tools', { register: () => {} } as never)
  ctx.provide('http')
  ctx.set('http', { route: () => {} } as never)

  const db = new DatabaseService(ctx)
  const collab = new CollabStore(sqlDriver)
  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)
  await ctx.plugin(skillsPlugin)

  try {
    const ada = await collab.registerAsync('', Date.now(), 'secret1', 'skill-ada@example.com')
    const bob = await collab.registerAsync('', Date.now(), 'secret1', 'skill-bob@example.com')
    const carol = await collab.registerAsync('', Date.now(), 'secret1', 'skill-carol@example.com')
    const wsA = await collab.createWorkspaceAsync(ada.id, 'Skill WS A')
    const wsB = await collab.createWorkspaceAsync(bob.id, 'Skill WS B')
    await collab.addMemberByEmailAsync(ada.id, wsA.id, carol.email)
    await collab.setActiveAsync(ada.id, wsA.id)
    await collab.setActiveAsync(carol.id, wsA.id)
    await collab.setActiveAsync(bob.id, wsB.id)

    const asCtx = <T>(workspaceId: string, accountId: string, fn: () => T) =>
      runWithRequestWorkspace(workspaceId, () => runWithAccount(accountId, fn))

    // 1. Pre-seed legacy collision: wsA owns /skills/new-skill and wsB has an orphan unattached new-skill.md in blob store
    await asCtx(wsA.id, ada.id, () =>
      collab.attachAsync(wsA.id, '/skills', 'new-skill', Date.now(), { accessMode: 'private' }),
    )
    await blob.put(
      `skills/${wsB.id}/new-skill.md`,
      '---\nname: 新技能\ndescription: ""\nenabled: false\n---\n\n',
    )

    // 2. Bob in wsB clicks 新建 -> skips orphan new-skill.md and succeeds without 409
    const bobCreated = await asCtx(wsB.id, bob.id, () => db.create('/skills', [{}]))
    const bobId = String(bobCreated.items[0]!.value.id)
    assert.match(bobId, /^new-skill-[0-9a-f]{8}$/)

    // 3. Ada in wsA clicks 新建 -> gets her own draft id; clicking again reuses her draft
    const adaFirst = await asCtx(wsA.id, ada.id, () => db.create('/skills', [{}]))
    const adaId = String(adaFirst.items[0]!.value.id)
    assert.match(adaId, /^new-skill-[0-9a-f]{8}$/)
    assert.notEqual(adaId, bobId)

    const adaSecond = await asCtx(wsA.id, ada.id, () => db.create('/skills', [{}]))
    assert.equal(String(adaSecond.items[0]!.value.id), adaId)

    // 4. Carol in the SAME workspace wsA clicks 新建 -> gets a distinct draft id (does not hijack Ada's private draft)
    const carolFirst = await asCtx(wsA.id, carol.id, () => db.create('/skills', [{}]))
    const carolId = String(carolFirst.items[0]!.value.id)
    assert.match(carolId, /^new-skill-[0-9a-f]{8}$/)
    assert.notEqual(carolId, adaId)

    // 5. Same explicit title/slug across two workspaces disambiguates cleanly instead of failing with 409
    const wsANamed = await asCtx(wsA.id, ada.id, () =>
      db.create('/skills', [{ title: 'PDF Helper', description: 'Workspace A helper' }]),
    )
    assert.equal(String(wsANamed.items[0]!.value.id), 'pdf-helper')

    const wsBNamed = await asCtx(wsB.id, bob.id, () =>
      db.create('/skills', [{ title: 'PDF Helper', description: 'Workspace B helper' }]),
    )
    const wsBNamedId = String(wsBNamed.items[0]!.value.id)
    assert.match(wsBNamedId, /^pdf-helper-[0-9a-f]{8}$/)
  } finally {
    await sqlDriver.close()
  }
})
