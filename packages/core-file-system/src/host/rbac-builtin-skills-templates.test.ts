import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { Context, Service } from 'cordis'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount } from '@biu/host-runtime/data-paths'
import { CollabStore } from '@biu/host-account/store'
import { recordBuiltinValues, type CollectionSpec, type DbRecord } from '@biu/type-file-system'
import { DatabaseService } from './index.ts'

const OFFICIAL_AUTHOR = {
  kind: 'user',
  name: 'BIU官方',
  url: 'https://github.com/helloooooooooooooo97/biu',
}

const BUILTIN_TEMPLATE_IDS = ['minimal', 'file', 'standard', 'plan'] as const

const originalOnline = process.env.BIU_ONLINE
const tempDirs: string[] = []

afterEach(() => {
  if (originalOnline === undefined) delete process.env.BIU_ONLINE
  else process.env.BIU_ONLINE = originalOnline
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function createMockSkillsCollection(): CollectionSpec {
  const builtinRow: DbRecord = {
    id: 'biu-orchestrate',
    title: 'BIU 多代理编排指南',
    description: '多代理并行开发与编排规范',
    builtin: true,
    enabled: true,
    source: 'builtin',
    notes: '# BIU 多代理编排指南（biu-orchestrate）\n\n## Worktree 隔离铁律',
    ...recordBuiltinValues({ createdAt: 1, updatedAt: 1 }),
  }
  const customRows = new Map<string, DbRecord>()
  let seq = 0

  return {
    id: 'skills',
    path: '/skills',
    label: '技能',
    records: { create: true, update: true, delete: true, allocateId: false },
    schema: {
      builtins: ['appearance', 'tag', 'order', 'audit', 'recordViews'],
      contentField: 'notes',
      contentBackend: 'editorContent',
      columns: ['title', 'description', 'source', 'enabled'],
      fields: {
        title: { type: 'string', label: '名字', writable: true },
        description: { type: 'string', label: '何时使用', writable: true },
        enabled: { type: 'boolean', label: '已启用', writable: true },
        builtin: { type: 'boolean', label: '内置', writable: false },
        source: { type: 'url', label: '来源', writable: true },
        notes: { type: 'file', label: '正文', writable: true },
      },
    },
    list: async () => [builtinRow, ...customRows.values()],
    get: async (id) => (id === 'biu-orchestrate' ? builtinRow : (customRows.get(id) ?? null)),
    create: async (rows) => {
      const out: DbRecord[] = []
      for (const fields of rows) {
        seq += 1
        const id = typeof fields.id === 'string' && fields.id.trim() ? fields.id.trim() : `skill-${seq}`
        const rec: DbRecord = {
          id,
          title: String(fields.title ?? '自定义技能'),
          description: String(fields.description ?? ''),
          builtin: false,
          enabled: fields.enabled !== false,
          source: String(fields.source ?? ''),
          notes: String(fields.notes ?? ''),
          ...recordBuiltinValues({ createdAt: Date.now(), updatedAt: Date.now() }),
        }
        customRows.set(id, rec)
        out.push(rec)
      }
      return out
    },
    update: async (id, patch) => {
      const current = customRows.get(id)
      if (!current) throw new Error(`unknown skill: ${id}`)
      const next: DbRecord = { ...current, ...patch, id, builtin: false }
      customRows.set(id, next)
      return next
    },
    remove: async (query) => {
      const ids = (query.ids ?? []).map(String)
      for (const id of ids) customRows.delete(id)
      return ids
    },
    actions: [
      {
        id: 'disable',
        label: '停用',
        when: { enabled: true, builtin: false },
        requiredAction: 'resource:read',
        run: async (id) => {
          const cur = customRows.get(id)
          if (!cur) throw new Error(`unknown skill: ${id}`)
          cur.enabled = false
          return cur
        },
      },
      {
        id: 'delete',
        label: '删除',
        when: { builtin: false },
        requiredAction: 'resource:delete',
      },
    ],
  }
}

function createMockAgentTemplatesCollection(): CollectionSpec {
  const builtins = new Map<string, DbRecord>(
    BUILTIN_TEMPLATE_IDS.map((id) => [
      id,
      {
        id,
        title: `内置模板 ${id}`,
        description: `Built-in ${id}`,
        builtin: true,
        baseMode: id,
        systemPrompt: `Built-in prompt for ${id}`,
        ...recordBuiltinValues({ createdAt: 0, updatedAt: 0 }),
      },
    ]),
  )
  const customRows = new Map<string, DbRecord>()
  let seq = 0

  return {
    id: 'agent-templates',
    path: '/agent-templates',
    label: '代理模板',
    records: { create: true, update: true, delete: true, allocateId: false },
    schema: {
      builtins: ['appearance', 'audit'],
      contentField: 'systemPrompt',
      contentBackend: 'file',
      columns: ['title', 'baseMode', 'builtin', 'description'],
      fields: {
        title: { type: 'string', label: '名称', writable: true },
        description: { type: 'string', label: '简介', writable: true },
        builtin: { type: 'boolean', label: '内置', writable: false },
        baseMode: { type: 'select', label: '底座模式', enum: ['standard', 'file', 'minimal', 'plan'], writable: true },
        systemPrompt: { type: 'file', label: '系统提示词', writable: true },
      },
    },
    list: async () => [...builtins.values(), ...customRows.values()],
    get: async (id) => builtins.get(id) ?? customRows.get(id) ?? null,
    create: async (rows) => {
      const out: DbRecord[] = []
      for (const fields of rows) {
        seq += 1
        const id = typeof fields.id === 'string' && fields.id.trim() ? fields.id.trim() : `tpl_${seq}`
        const rec: DbRecord = {
          id,
          title: String(fields.title ?? '自定义模板'),
          description: String(fields.description ?? ''),
          builtin: false,
          baseMode: String(fields.baseMode ?? 'standard'),
          systemPrompt: String(fields.systemPrompt ?? ''),
          ...recordBuiltinValues({ createdAt: Date.now(), updatedAt: Date.now() }),
        }
        customRows.set(id, rec)
        out.push(rec)
      }
      return out
    },
    update: async (id, patch) => {
      const current = customRows.get(id)
      if (!current) throw new Error(`unknown template: ${id}`)
      const next: DbRecord = { ...current, ...patch, id, builtin: false }
      customRows.set(id, next)
      return next
    },
    remove: async (query) => {
      const ids = (query.ids ?? []).map(String)
      for (const id of ids) customRows.delete(id)
      return ids
    },
    actions: [
      {
        id: 'duplicate',
        label: '复制为自定义模板',
        requiredAction: 'resource:read',
        run: async (id, _record, args) => {
          const src = builtins.get(id) ?? customRows.get(id)
          if (!src) throw new Error(`unknown template: ${id}`)
          seq += 1
          const copyId = `tpl_dup_${seq}`
          const title = typeof args?.title === 'string' && args.title.trim() ? args.title.trim() : `${src.title} 副本`
          const copy: DbRecord = {
            id: copyId,
            title,
            description: String(src.description ?? ''),
            builtin: false,
            baseMode: String(src.baseMode ?? 'standard'),
            systemPrompt: String(src.systemPrompt ?? ''),
            ...recordBuiltinValues({ createdAt: Date.now(), updatedAt: Date.now() }),
          }
          customRows.set(copyId, copy)
          return { ok: true, id: copyId, path: `/agent-templates/${copyId}`, title }
        },
      },
      {
        id: 'delete',
        label: '删除',
        when: { builtin: false },
        requiredAction: 'resource:delete',
      },
    ],
  }
}

function createMockPluginsCollection(): CollectionSpec {
  const rows = new Map<string, DbRecord>([
    [
      'builtin-plug',
      {
        id: 'builtin-plug',
        title: '官方内置插件',
        builtin: true,
        ...recordBuiltinValues({ createdAt: 1, updatedAt: 1 }),
      },
    ],
  ])
  return {
    id: 'plugins',
    path: '/plugins',
    label: '插件',
    records: { create: false, update: true, delete: true },
    schema: {
      builtins: ['appearance', 'audit'],
      fields: {
        title: { type: 'string', label: '名称', writable: true },
        builtin: { type: 'boolean', label: '内置', writable: false },
      },
    },
    list: async () => [...rows.values()],
    get: async (id) => rows.get(id) ?? null,
    update: async (id, patch) => {
      const current = rows.get(id)
      if (!current) throw new Error(`unknown plugin: ${id}`)
      const next: DbRecord = { ...current, ...patch, id }
      rows.set(id, next)
      return next
    },
    remove: async (query) => {
      const ids = (query.ids ?? []).map(String)
      for (const id of ids) rows.delete(id)
      return ids
    },
    actions: [
      {
        id: 'sandbox',
        label: '沙箱',
        allowMissing: true,
        run: async (id) => {
          const rec: DbRecord = {
            id,
            title: id,
            builtin: false,
            ...recordBuiltinValues({ createdAt: Date.now(), updatedAt: Date.now() }),
          }
          rows.set(id, rec)
          return rec
        },
      },
    ],
  }
}

async function setupRbacEnv() {
  process.env.BIU_ONLINE = '1'
  const dir = mkdtempSync(join(tmpdir(), 'biu-rbac-builtin-'))
  tempDirs.push(dir)

  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  db.register(createMockSkillsCollection())
  db.register(createMockAgentTemplatesCollection())
  db.register(createMockPluginsCollection())

  const collabPath = join(dir, 'biu.sqlite')
  const collab = new CollabStore(
    new SqliteAsyncDriver({ db: openAndMigrateBiu(collabPath), path: collabPath, ownsDb: false, migrate: false }),
  )

  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)

  const ada = await collab.registerAsync('Ada', Date.now(), 'secret1', 'ada@example.com')
  const bob = await collab.registerAsync('Bob', Date.now(), 'secret1', 'bob@example.com')
  const workspace = await collab.createWorkspaceAsync(ada.id, 'Team')
  await collab.addMemberByEmailAsync(ada.id, workspace.id, bob.email)
  await collab.setActiveAsync(ada.id, workspace.id)
  await collab.setActiveAsync(bob.id, workspace.id)

  return {
    db,
    collab,
    workspace,
    ada,
    bob,
    dispose: async () => {
      await ctx.fiber.dispose()
    },
  }
}

describe('RBAC global read-only semantics for built-in skills and agent templates', () => {
  test('ordinary member without ownership can list/read/content built-in skills and templates with BIU官方 attribution', async () => {
    const env = await setupRbacEnv()
    try {
      // Ada creates private custom records that Bob must NOT see
      await runWithAccount(env.ada.id, () =>
        env.db.create('/skills', [{ id: 'ada-private-skill', title: 'Ada 私有技能' }], { scope: 'personal' }),
      )
      await runWithAccount(env.ada.id, () =>
        env.db.create('/agent-templates', [{ id: 'ada-private-tpl', title: 'Ada 私有模板' }], { scope: 'personal' }),
      )

      // 1. Bob lists /skills -> sees biu-orchestrate only, with BIU官方 attribution & read-only share metadata
      const skillList = (await runWithAccount(env.bob.id, () => env.db.list('/skills'))) as {
        items: Array<Record<string, unknown>>
      }
      assert.deepEqual(
        skillList.items.map((r) => r.id),
        ['biu-orchestrate'],
      )
      const builtinSkillRow = skillList.items[0]!
      assert.deepEqual(builtinSkillRow.createdBy, OFFICIAL_AUTHOR)
      assert.deepEqual(builtinSkillRow.updatedBy, [OFFICIAL_AUTHOR])
      assert.equal(builtinSkillRow.shareScope, '共享')
      assert.equal(builtinSkillRow.shareRole, '查看')

      // Bob reads /skills/biu-orchestrate and its content body
      const skillRead = (await runWithAccount(env.bob.id, () => env.db.read('/skills/biu-orchestrate'))) as {
        kind: string
        value: Record<string, unknown>
      }
      assert.equal(skillRead.kind, 'record')
      assert.deepEqual(skillRead.value.createdBy, OFFICIAL_AUTHOR)
      assert.deepEqual(skillRead.value.updatedBy, [OFFICIAL_AUTHOR])

      const skillBody = await runWithAccount(env.bob.id, () => env.db.content('/skills/biu-orchestrate'))
      assert.equal(skillBody.field, 'notes')
      assert.match(String(skillBody.value), /Worktree 隔离铁律/)

      // Private skill stays hidden from Bob
      await assert.rejects(() => runWithAccount(env.bob.id, () => env.db.read('/skills/ada-private-skill')), /unknown record/)

      // 2. Bob lists /agent-templates -> sees all 4 built-in templates only, with BIU官方 attribution
      const tplList = (await runWithAccount(env.bob.id, () => env.db.list('/agent-templates'))) as {
        items: Array<Record<string, unknown>>
      }
      assert.deepEqual(
        tplList.items.map((r) => r.id).sort(),
        [...BUILTIN_TEMPLATE_IDS].sort(),
      )
      for (const row of tplList.items) {
        assert.deepEqual(row.createdBy, OFFICIAL_AUTHOR)
        assert.deepEqual(row.updatedBy, [OFFICIAL_AUTHOR])
        assert.equal(row.shareScope, '共享')
        assert.equal(row.shareRole, '查看')
      }

      for (const id of BUILTIN_TEMPLATE_IDS) {
        const readRes = (await runWithAccount(env.bob.id, () => env.db.read(`/agent-templates/${id}`))) as {
          kind: string
          value: Record<string, unknown>
        }
        assert.equal(readRes.kind, 'record')
        assert.equal(readRes.value.id, id)
        assert.deepEqual(readRes.value.createdBy, OFFICIAL_AUTHOR)
        assert.deepEqual(readRes.value.updatedBy, [OFFICIAL_AUTHOR])
      }

      // Scope partitioning matches built-in plugins (shared only)
      const sharedSkills = (await runWithAccount(env.bob.id, () =>
        env.db.list('/skills', { $scope: 'shared' }),
      )) as { items: Array<Record<string, unknown>> }
      assert.deepEqual(sharedSkills.items.map((r) => r.id), ['biu-orchestrate'])
      const personalSkills = (await runWithAccount(env.bob.id, () =>
        env.db.list('/skills', { $scope: 'personal' }),
      )) as { items: Array<Record<string, unknown>> }
      assert.deepEqual(personalSkills.items, [])
    } finally {
      await env.dispose()
    }
  })

  test('ordinary member and workspace owner cannot update, writeContent, or delete built-in skills or templates', async () => {
    const env = await setupRbacEnv()
    try {
      const expect403 = (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.equal((err as Error & { status?: number }).status, 403)
        return true
      }

      for (const actorId of [env.bob.id, env.ada.id]) {
        await assert.rejects(
          () => runWithAccount(actorId, () => env.db.update('/skills/biu-orchestrate', { title: 'Tampered' })),
          expect403,
        )
        await assert.rejects(
          () => runWithAccount(actorId, () => env.db.update('/skills/biu-orchestrate', { enabled: false })),
          expect403,
        )
        await assert.rejects(
          () => runWithAccount(actorId, () => env.db.writeContent('/skills/biu-orchestrate', 'hacked body')),
          expect403,
        )
        await assert.rejects(
          () => runWithAccount(actorId, () => env.db.remove('/skills/biu-orchestrate')),
          expect403,
        )
        await assert.rejects(
          () => runWithAccount(actorId, () => env.db.remove('/skills', { ids: ['biu-orchestrate'], purge: true })),
          expect403,
        )
        await assert.rejects(
          () => runWithAccount(actorId, () => env.db.action('/skills/biu-orchestrate', 'delete')),
          expect403,
        )
        await assert.rejects(
          () => runWithAccount(actorId, () => env.db.action('/skills/biu-orchestrate', 'disable')),
          /action not available/,
        )

        await assert.rejects(
          () => runWithAccount(actorId, () => env.db.update('/agent-templates/standard', { title: 'Tampered' })),
          expect403,
        )
        await assert.rejects(
          () => runWithAccount(actorId, () => env.db.writeContent('/agent-templates/standard', 'hacked prompt')),
          expect403,
        )
        await assert.rejects(
          () => runWithAccount(actorId, () => env.db.remove('/agent-templates/standard')),
          expect403,
        )
        await assert.rejects(
          () => runWithAccount(actorId, () => env.db.remove('/agent-templates', { ids: ['minimal'], purge: true })),
          expect403,
        )
        await assert.rejects(
          () => runWithAccount(actorId, () => env.db.action('/agent-templates/plan', 'delete')),
          expect403,
        )
      }

      // Content remains untouched and nothing entered trash
      const body = await runWithAccount(env.bob.id, () => env.db.content('/skills/biu-orchestrate'))
      assert.match(String(body.value), /Worktree 隔离铁律/)
      assert.doesNotMatch(String(body.value), /hacked body/)

      // Even if a stale deleted_at marker exists in record_meta, built-in records never appear in /trash
      await env.db.tags.markDeletedAsync('/skills', 'biu-orchestrate')
      await env.db.tags.markDeletedAsync('/agent-templates', 'standard')
      const trash = await runWithAccount(env.bob.id, () => env.db.listTrash())
      assert.equal(trash.items.some((item) => item.id === 'biu-orchestrate' || item.id === 'standard'), false)
      const listedSkills = (await runWithAccount(env.bob.id, () => env.db.list('/skills'))) as {
        items: Array<Record<string, unknown>>
      }
      assert.equal(listedSkills.items.some((r) => r.id === 'biu-orchestrate'), true)
    } finally {
      await env.dispose()
    }
  })

  test('ordinary member can duplicate a built-in template into an editable personal custom template', async () => {
    const env = await setupRbacEnv()
    try {
      const actionRes = (await runWithAccount(env.bob.id, () =>
        env.db.action('/agent-templates/standard', 'duplicate', { title: 'Bob 定制模板' }),
      )) as { kind: string; result?: { ok: boolean; id: string; path: string; title: string } }
      assert.equal(actionRes.kind, 'record')
      assert.equal(actionRes.result?.ok, true)
      const copyId = String(actionRes.result?.id ?? '')
      assert.ok(copyId.startsWith('tpl_dup_'))

      // Bob owns the duplicated template: can list, read, update, writeContent, and delete it
      const bobRead = (await runWithAccount(env.bob.id, () => env.db.read(`/agent-templates/${copyId}`))) as {
        kind: string
        value: Record<string, unknown>
      }
      assert.equal(bobRead.value.title, 'Bob 定制模板')
      assert.equal(bobRead.value.builtin, false)
      assert.equal((bobRead.value.createdBy as { name?: string })?.name, 'Bob')

      const updated = await runWithAccount(env.bob.id, () =>
        env.db.update(`/agent-templates/${copyId}`, { title: 'Bob 定制模板 v2' }),
      )
      assert.equal(updated.value.title, 'Bob 定制模板 v2')

      // Ada cannot see Bob's private duplicated copy
      await assert.rejects(() => runWithAccount(env.ada.id, () => env.db.read(`/agent-templates/${copyId}`)), /unknown record/)

      // Generic db.duplicate also works on built-in templates
      const genericDup = await runWithAccount(env.bob.id, () =>
        env.db.duplicate('/agent-templates/minimal', { scope: 'personal', title: 'Bob 极简副本' }),
      )
      assert.equal(genericDup.kind, 'duplicated')
      assert.equal(genericDup.value.title, 'Bob 极简副本')
      assert.equal(genericDup.value.builtin, false)

      const removed = await runWithAccount(env.bob.id, () => env.db.remove(`/agent-templates/${copyId}`))
      assert.deepEqual(removed.ids, [copyId])
    } finally {
      await env.dispose()
    }
  })

  test('non-builtin records cannot spoof builtin: true, and built-in plugins keep original RBAC behavior', async () => {
    const env = await setupRbacEnv()
    try {
      // Attempt to spoof builtin: true via db.create or db.update -> rejected by writable: false
      await assert.rejects(
        () =>
          runWithAccount(env.ada.id, () =>
            env.db.create('/skills', [{ id: 'spoof-skill', title: 'Spoof', builtin: true }], { scope: 'personal' }),
          ),
        /field not writable: builtin/,
      )
      await assert.rejects(
        () =>
          runWithAccount(env.ada.id, () =>
            env.db.create('/agent-templates', [{ id: 'spoof-tpl', title: 'Spoof Tpl', builtin: true }], {
              scope: 'personal',
            }),
          ),
        /field not writable: builtin/,
      )
      // Legitimate private custom records stay builtin: false and cannot be promoted to builtin: true
      const createdSkill = await runWithAccount(env.ada.id, () =>
        env.db.create('/skills', [{ id: 'ada-legit-skill', title: 'Legit Skill' }], { scope: 'personal' }),
      )
      assert.equal(createdSkill.items[0]?.value.builtin, false)
      await assert.rejects(
        () => runWithAccount(env.ada.id, () => env.db.update('/skills/ada-legit-skill', { builtin: true })),
        /field not writable: builtin/,
      )
      await assert.rejects(() => runWithAccount(env.bob.id, () => env.db.read('/skills/ada-legit-skill')), /unknown record/)

      const createdTpl = await runWithAccount(env.ada.id, () =>
        env.db.create('/agent-templates', [{ id: 'ada-legit-tpl', title: 'Legit Tpl' }], { scope: 'personal' }),
      )
      assert.equal(createdTpl.items[0]?.value.builtin, false)
      await assert.rejects(
        () => runWithAccount(env.ada.id, () => env.db.update('/agent-templates/ada-legit-tpl', { builtin: true })),
        /field not writable: builtin/,
      )
      await assert.rejects(() => runWithAccount(env.bob.id, () => env.db.read('/agent-templates/ada-legit-tpl')), /unknown record/)

      // Built-in plugin non-regression: visible with BIU官方 attribution, member cannot update, private plugin isolated
      await runWithAccount(env.ada.id, () => env.db.action('/plugins/ada-private-plug', 'sandbox'))
      const bobPlugins = (await runWithAccount(env.bob.id, () => env.db.list('/plugins'))) as {
        items: Array<Record<string, unknown>>
      }
      assert.deepEqual(bobPlugins.items.map((r) => r.id), ['builtin-plug'])
      assert.deepEqual(bobPlugins.items[0]?.createdBy, OFFICIAL_AUTHOR)
      assert.deepEqual(bobPlugins.items[0]?.updatedBy, [OFFICIAL_AUTHOR])
      assert.equal(bobPlugins.items[0]?.shareScope, '共享')
      assert.equal(bobPlugins.items[0]?.shareRole, '查看')

      await assert.rejects(
        () => runWithAccount(env.bob.id, () => env.db.update('/plugins/builtin-plug', { title: 'Hacked' })),
        /permission denied: INSUFFICIENT_PERMISSION/,
      )
    } finally {
      await env.dispose()
    }
  })
})
