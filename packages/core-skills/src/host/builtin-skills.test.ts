import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'vitest'
import { Context, Service } from 'cordis'
import * as tools from '@biu/host-tools'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import { runWithAccount, runWithAgent, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { emitWorkspaceCreated } from '@biu/host-runtime/tenant-state'
import type { BlobStorePort } from '@biu/host-runtime/ports'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { CollabStore } from '@biu/host-account/store'
import { DatabaseService } from '@biu/core-file-system/host'
import {
  BUILTIN_SKILLS,
  DEFAULT_ORCHESTRATE_SKILL_ID,
  DEFAULT_SKILL_TEMPLATES,
  getDefaultSkillTemplate,
  isBuiltinSkill,
} from './builtin-skills.ts'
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

let dir = ''
const originalOnline = process.env.BIU_ONLINE

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'biu-default-skills-'))
  process.env.BIU_SKILL_ROOT = join(dir, 'skill')
  process.env.BIU_SKILLS_DIR = join(dir, 'legacy-skills')
  process.env.BIU_DATA_DIR = join(dir, 'data')
  process.env.BIU_HOME = dir
  delete process.env.BIU_ONLINE
})

afterEach(() => {
  delete process.env.BIU_SKILL_ROOT
  delete process.env.BIU_SKILLS_DIR
  delete process.env.BIU_DATA_DIR
  delete process.env.BIU_HOME
  if (originalOnline === undefined) delete process.env.BIU_ONLINE
  else process.env.BIU_ONLINE = originalOnline
  rmSync(dir, { recursive: true, force: true })
})

async function bootWithDatabase(opts?: {
  chatPort?: {
    resolveEffective?: (agentId?: string | null) => { effective: { skills?: string[] } }
    resolveEffectiveAsync?: (agentId?: string | null) => Promise<{ effective: { skills?: string[] } }>
  }
}) {
  const ctx = new Context()
  const sqlDriver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  ctx.provide('sqlDriver')
  ctx.set('sqlDriver', sqlDriver as never)
  ctx.provide('http')
  ctx.set('http', { route: () => {} } as never)
  if (opts?.chatPort) {
    ctx.provide('chat' as never)
    ctx.set('chat' as never, opts.chatPort as never)
  }
  const db = new DatabaseService(ctx)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(skillsPlugin)
  const skills = ctx.get('skills') as unknown as SkillsService
  return {
    ctx,
    db,
    skills,
    async dispose() {
      await ctx.fiber.dispose()
      await sqlDriver.close()
    },
  }
}

describe('Default seeded skill biu-orchestrate (editable & deletable workspace record)', () => {
  test('exports DEFAULT_SKILL_TEMPLATES and no read-only builtin skills', () => {
    assert.equal(BUILTIN_SKILLS.length, 0)
    assert.equal(isBuiltinSkill('biu-orchestrate'), false)
    assert.ok(DEFAULT_SKILL_TEMPLATES.length >= 1)

    const def = getDefaultSkillTemplate(DEFAULT_ORCHESTRATE_SKILL_ID)
    assert.ok(def)
    assert.equal(def.id, 'biu-orchestrate')
    assert.equal(def.source, '')
    assert.deepEqual(def.tags, ['orchestration'])

    // Must cover all 9 conventions from Section 5.1
    const body = def.notes
    assert.match(body, /适用时机/)
    assert.match(body, /\.worktrees\/<branch>/)
    assert.match(body, /origin\/main/)
    assert.match(body, /biu spawn/)
    assert.match(body, /biu send/)
    assert.match(body, /biu action \/agents\/<id> progress --set afterSeq=<seq>/)
    assert.match(body, /inspect/)
    assert.match(body, /cancel/)
    assert.match(body, /biu rm \/agents\/<id>/)
    assert.match(body, /--purge/)
    assert.match(body, /--wait/)
    assert.match(body, /biu agents --json/)
    assert.match(body, /race\/<topic>\/<variant>/)
    assert.match(body, /--race/)
    assert.match(body, /dependsOn/)
    assert.match(body, /handoffMode/)
    assert.match(body, /pipelinePrompt/)
    assert.match(body, /同 worktree 铁律/)
    assert.match(body, /pipelineTitle/)
    assert.match(body, /--pipeline-title/)
    assert.match(body, /--depends-on/)
    assert.match(body, /--handoff-mode/)
    assert.match(body, /单人管 Git/)
    assert.match(body, /biu notify/)
    assert.match(body, /agent-state-notifier/)
    assert.match(body, /防套娃/)
    assert.match(body, /3 层/)
  })

  test('seeds biu-orchestrate once as a plain skill, supports edit/disable/delete, and does not resurrect after restart', async () => {
    const env = await bootWithDatabase()
    try {
      // Seeded automatically on first listAsync
      const listAsync = await env.skills.listAsync()
      const seeded = listAsync.find((s) => s.id === 'biu-orchestrate')
      assert.ok(seeded)
      assert.equal(seeded.enabled, true)
      assert.equal(seeded.source, '')
      assert.equal(seeded.builtin, undefined)

      // Visible in FSDB /skills list (`biu ls /skills`) as non-builtin
      const dbListed = await env.db.list('/skills')
      const row = dbListed.items.find((item) => item.id === 'biu-orchestrate') as Record<string, unknown> | undefined
      assert.ok(row)
      assert.equal(row.builtin, false)
      assert.equal(row.enabled, true)
      assert.equal(row.source, '')

      // Readable via FSDB `db.content('/skills/biu-orchestrate')` (`biu content /skills/biu-orchestrate`)
      const contentRes = await env.db.content('/skills/biu-orchestrate')
      assert.equal(contentRes.field, 'notes')
      assert.equal(typeof contentRes.value, 'string')
      assert.match(String(contentRes.value), /Worktree 隔离铁律/)
      assert.match(String(contentRes.value), /race\/<topic>\/<variant>/)
      assert.match(String(contentRes.value), /agent-state-notifier/)

      // Readable via `skill_read` tool and `skills.read`
      const toolRead = (await env.ctx.tools.invoke('skill_read', { id: 'biu-orchestrate' })) as {
        id: string
        body: string
        enabled: boolean
      }
      assert.equal(toolRead.id, 'biu-orchestrate')
      assert.equal(toolRead.enabled, true)
      assert.match(toolRead.body, /单人管 Git/)
      assert.equal(env.skills.read('biu-orchestrate').body, toolRead.body)

      // Client still cannot spoof builtin: true via db.create
      await assert.rejects(
        () => env.db.create('/skills', [{ title: 'Spoof Skill', description: 'spoof', builtin: true }]),
        /field not writable: builtin/,
      )

      // Editable via FSDB update & writeContent
      await env.db.update('/skills/biu-orchestrate', { title: '团队编排手册', description: '团队自定义说明' })
      await env.db.writeContent('/skills/biu-orchestrate', '# 团队自定义正文\n保留我。')
      const editedContent = await env.db.content('/skills/biu-orchestrate')
      assert.equal(String(editedContent.value), '# 团队自定义正文\n保留我。')

      // Can be disabled and re-enabled
      await env.skills.setEnabledAsync('biu-orchestrate', false)
      assert.equal((await env.skills.recordOrNullAsync('biu-orchestrate'))?.enabled, false)
      await env.skills.setEnabledAsync('biu-orchestrate', true)
      assert.equal((await env.skills.recordOrNullAsync('biu-orchestrate'))?.enabled, true)

      // User edits survive restart (seed marker prevents overwriting)
    } finally {
      await env.dispose()
    }

    const env2 = await bootWithDatabase()
    try {
      const afterRestart = await env2.skills.recordOrNullAsync('biu-orchestrate')
      assert.ok(afterRestart)
      assert.equal(afterRestart.name, '团队编排手册')
      assert.equal(afterRestart.notes, '# 团队自定义正文\n保留我。')

      // Delete (purge) succeeds cleanly
      await env2.db.remove('/skills', { ids: ['biu-orchestrate'], purge: true })
      assert.equal((await env2.skills.listAsync()).some((s) => s.id === 'biu-orchestrate'), false)
      assert.equal(await env2.skills.recordOrNullAsync('biu-orchestrate'), null)
      assert.equal(env2.skills.list().some((s) => s.id === 'biu-orchestrate'), false)
    } finally {
      await env2.dispose()
    }

    // Restart after delete: biu-orchestrate MUST NOT resurrect
    const env3 = await bootWithDatabase()
    try {
      assert.equal((await env3.skills.listAsync()).some((s) => s.id === 'biu-orchestrate'), false)
      assert.equal(env3.skills.list().some((s) => s.id === 'biu-orchestrate'), false)
      assert.equal(await env3.skills.recordOrNullAsync('biu-orchestrate'), null)
      await assert.rejects(() => env3.skills.readAsync('biu-orchestrate'), /unknown skill/)
      const dbAfterRestart = await env3.db.list('/skills')
      assert.equal(dbAfterRestart.items.some((item) => item.id === 'biu-orchestrate'), false)
    } finally {
      await env3.dispose()
    }
  })

  test('new workspaces in cloud multi-tenant mode each get their own editable/deletable biu-orchestrate on workspace/created', async () => {
    process.env.BIU_ONLINE = '1'
    const blob = createMemoryBlobStore()
    const sqlDriver = new SqliteAsyncDriver({ path: join(dir, 'cloud.sqlite') })
    const collab = new CollabStore(sqlDriver)
    const ctx = new Context()
    ctx.provide('sqlDriver')
    ctx.set('sqlDriver', sqlDriver as never)
    ctx.provide('blob' as never)
    ctx.set('blob' as never, blob as never)
    ctx.provide('tools')
    ctx.set('tools', { register: () => {} } as never)
    ctx.provide('http')
    ctx.set('http', { route: () => {} } as never)
    class AccountBridge extends Service {
      store = collab
      authorization = collab.authorization
      workspaceLocation = () => 'cloud' as const
      constructor(inner: Context) {
        super(inner, 'account')
      }
    }
    await ctx.plugin(AccountBridge)
    const db = new DatabaseService(ctx)
    await ctx.plugin(skillsPlugin)
    const skills = ctx.get('skills') as unknown as SkillsService

    try {
      const ada = await collab.registerAsync('', Date.now(), 'secret1', 'seed-ada@example.com')
      const bob = await collab.registerAsync('', Date.now(), 'secret1', 'seed-bob@example.com')
      const wsA = await collab.createWorkspaceAsync(ada.id, 'Seed WS A')
      emitWorkspaceCreated(ctx, { workspaceId: wsA.id, ownerId: ada.id })
      const wsB = await collab.createWorkspaceAsync(bob.id, 'Seed WS B')
      emitWorkspaceCreated(ctx, { workspaceId: wsB.id, ownerId: bob.id })

      const asCtx = <T>(workspaceId: string, accountId: string, fn: () => T) =>
        runWithRequestWorkspace(workspaceId, () => runWithAccount(accountId, fn))

      // Both workspaces receive their own independent biu-orchestrate
      await asCtx(wsA.id, ada.id, async () => {
        const listed = await db.list('/skills')
        const row = listed.items.find((item) => item.id === 'biu-orchestrate') as Record<string, unknown> | undefined
        assert.ok(row)
        assert.equal(row.builtin, false)
        await db.writeContent('/skills/biu-orchestrate', 'WS A custom orchestration')
      })

      await asCtx(wsB.id, bob.id, async () => {
        const read = await skills.readAsync('biu-orchestrate')
        assert.match(read.body, /Worktree 隔离铁律/)
        assert.doesNotMatch(read.body, /WS A custom/)
        // Deleting in wsB works and does not affect wsA
        await db.remove('/skills', { ids: ['biu-orchestrate'], purge: true })
        assert.equal((await skills.listAsync()).some((s) => s.id === 'biu-orchestrate'), false)
      })

      // wsA still keeps its customized copy
      await asCtx(wsA.id, ada.id, async () => {
        const content = await db.content('/skills/biu-orchestrate')
        assert.equal(String(content.value), 'WS A custom orchestration')
      })

      // Re-mount a fresh SkillsService against the same blob/SQL (simulated pod restart)
      const ctx2 = new Context()
      ctx2.provide('sqlDriver')
      ctx2.set('sqlDriver', sqlDriver as never)
      ctx2.provide('blob' as never)
      ctx2.set('blob' as never, blob as never)
      ctx2.provide('tools')
      ctx2.set('tools', { register: () => {} } as never)
      ctx2.provide('http')
      ctx2.set('http', { route: () => {} } as never)
      await ctx2.plugin(AccountBridge)
      new DatabaseService(ctx2)
      await ctx2.plugin(skillsPlugin)
      const skills2 = ctx2.get('skills') as unknown as SkillsService
      try {
        await asCtx(wsB.id, bob.id, async () => {
          assert.equal((await skills2.listAsync()).some((s) => s.id === 'biu-orchestrate'), false)
        })
        await asCtx(wsA.id, ada.id, async () => {
          assert.equal((await skills2.readAsync('biu-orchestrate')).body, 'WS A custom orchestration')
        })
      } finally {
        await ctx2.fiber.dispose()
      }

      assert.equal(existsSync(join(dir, 'skill')), false, 'cloud mode must not create local skill directory')
    } finally {
      await ctx.fiber.dispose()
      await sqlDriver.close()
    }
  })
})

describe('AC-12: promptSection 1-line summary and template-bound skills[] auto-inclusion', () => {
  test('promptSectionAsync includes biu-orchestrate as 1-line summary only, and honors user edits in en-US', async () => {
    const env = await bootWithDatabase()
    try {
      const zhPrompt = await env.skills.promptSectionAsync('zh-CN')
      assert.match(zhPrompt, /<available_skills>/)
      assert.match(zhPrompt, /- biu-orchestrate（BIU 多代理编排指南）：/)
      // Full markdown sections must NOT be dumped into system prompt
      assert.doesNotMatch(zhPrompt, /## 2\. Worktree 隔离铁律/)
      assert.doesNotMatch(zhPrompt, /agent-state-notifier/)

      const enPrompt = await env.skills.promptSectionAsync('en-US')
      assert.match(enPrompt, /- biu-orchestrate \(BIU Multi-Agent Orchestration Guide\):/)
      assert.doesNotMatch(enPrompt, /[\u4e00-\u9fff]/)
      assert.doesNotMatch(enPrompt, /Worktree/)

      // Editing title/description overrides the default English template label
      await env.skills.patchAsync('biu-orchestrate', {
        name: 'Custom Team Guide',
        description: 'Custom team orchestration rules',
      })
      const editedEn = await env.skills.promptSectionAsync('en-US')
      assert.match(editedEn, /- biu-orchestrate \(Custom Team Guide\): Custom team orchestration rules/)
    } finally {
      await env.dispose()
    }
  })

  test('promptSectionAsync & promptSection force-include agent template skills[] even when globally disabled', async () => {
    const env = await bootWithDatabase({
      chatPort: {
        resolveEffective(agentId) {
          return {
            effective: {
              skills: agentId === 'agent-with-template' ? ['my-disabled-skill'] : [],
            },
          }
        },
        async resolveEffectiveAsync(agentId) {
          return {
            effective: {
              skills: agentId === 'agent-with-template' ? ['my-disabled-skill'] : [],
            },
          }
        },
      },
    })
    try {
      await env.skills.createAsync({
        id: 'my-disabled-skill',
        name: 'My Review Skill',
        description: 'Run custom security & style checklist',
        enabled: false,
        notes: 'SECRET_TEMPLATE_SKILL_BODY_SHOULD_NOT_APPEAR_IN_PROMPT',
      })

      // Without matching template skills, disabled skill is NOT in <available_skills>
      const otherPrompt = await runWithAgent('agent-without-template', () =>
        env.skills.promptSectionAsync('en-US'),
      )
      assert.doesNotMatch(otherPrompt, /my-disabled-skill/)

      // With template binding `skills: ['my-disabled-skill']`, it IS force-included as a summary (not full body)
      const boundPromptAsync = await runWithAgent('agent-with-template', () =>
        env.skills.promptSectionAsync('en-US'),
      )
      assert.match(boundPromptAsync, /- my-disabled-skill \(My Review Skill\): Run custom security & style checklist/)
      assert.doesNotMatch(boundPromptAsync, /SECRET_TEMPLATE_SKILL_BODY_SHOULD_NOT_APPEAR_IN_PROMPT/)

      // Sync promptSection also honors template skills[]
      const boundPromptSync = runWithAgent('agent-with-template', () =>
        env.skills.promptSection('zh-CN'),
      )
      assert.match(boundPromptSync, /- my-disabled-skill（My Review Skill）：Run custom security & style checklist/)
      assert.doesNotMatch(boundPromptSync, /SECRET_TEMPLATE_SKILL_BODY_SHOULD_NOT_APPEAR_IN_PROMPT/)
    } finally {
      await env.dispose()
    }
  })
})
