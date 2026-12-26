import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'vitest'
import { Context } from 'cordis'
import * as tools from '@biu/host-tools'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import { runWithAgent } from '@biu/host-runtime/data-paths'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { DatabaseService } from '@biu/core-file-system/host'
import { BUILTIN_SKILLS, getBuiltinSkill, isBuiltinSkill } from './builtin-skills.ts'
import * as skillsPlugin from './index.ts'
import type { SkillsService } from './index.ts'

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'biu-builtin-skills-'))
  process.env.BIU_SKILL_ROOT = join(dir, 'skill')
  process.env.BIU_SKILLS_DIR = join(dir, 'legacy-skills')
  process.env.BIU_DATA_DIR = join(dir, 'data')
  process.env.BIU_HOME = dir
})

afterEach(() => {
  delete process.env.BIU_SKILL_ROOT
  delete process.env.BIU_SKILLS_DIR
  delete process.env.BIU_DATA_DIR
  delete process.env.BIU_HOME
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

describe('AC-10: builtin read-only skill biu-orchestrate', () => {
  test('exports BUILTIN_SKILLS and lookup helpers with complete orchestration conventions', () => {
    assert.ok(BUILTIN_SKILLS.length >= 1)
    assert.equal(isBuiltinSkill('biu-orchestrate'), true)
    assert.equal(isBuiltinSkill('non-existent'), false)

    const def = getBuiltinSkill('biu-orchestrate')
    assert.ok(def)
    assert.equal(def.id, 'biu-orchestrate')
    assert.equal(def.builtin, true)
    assert.equal(def.enabled, true)
    assert.equal(def.source, 'builtin')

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

  test('visible in /skills list, readable via skill_read and db.content, and protected against update/write/delete', async () => {
    const env = await bootWithDatabase()
    try {
      // Visible in SkillsService list / listAsync without any prior import
      const listSync = env.skills.list()
      assert.ok(listSync.some((s) => s.id === 'biu-orchestrate' && s.builtin === true && s.enabled === true))

      const listAsync = await env.skills.listAsync()
      assert.ok(listAsync.some((s) => s.id === 'biu-orchestrate' && s.builtin === true && s.enabled === true))

      // Visible in FSDB /skills list (`biu ls /skills`)
      const dbListed = await env.db.list('/skills')
      const row = dbListed.items.find((item) => item.id === 'biu-orchestrate') as Record<string, unknown> | undefined
      assert.ok(row)
      assert.equal(row.builtin, true)
      assert.equal(row.enabled, true)
      assert.equal(row.source, 'builtin')

      // Readable via FSDB `db.content('/skills/biu-orchestrate')` (`biu content /skills/biu-orchestrate`)
      const contentRes = await env.db.content('/skills/biu-orchestrate')
      assert.equal(contentRes.field, 'notes')
      assert.equal(typeof contentRes.value, 'string')
      assert.match(String(contentRes.value), /Worktree 隔离铁律/)
      assert.match(String(contentRes.value), /race\/<topic>\/<variant>/)
      assert.match(String(contentRes.value), /agent-state-notifier/)

      // Readable via `skill_read` tool and `skills.readAsync` / `skills.read`
      const toolRead = (await env.ctx.tools.invoke('skill_read', { id: 'biu-orchestrate' })) as {
        id: string
        body: string
        enabled: boolean
      }
      assert.equal(toolRead.id, 'biu-orchestrate')
      assert.equal(toolRead.enabled, true)
      assert.match(toolRead.body, /单人管 Git/)
      assert.equal(env.skills.read('biu-orchestrate').body, toolRead.body)

      // Update / setEnabled / remove rejected with 403 error
      await assert.rejects(
        () => env.skills.patchAsync('biu-orchestrate', { name: 'Hacked' }),
        (err: Error & { status?: number }) => err.status === 403 && /内置只读技能/.test(err.message),
      )
      assert.throws(
        () => env.skills.patch('biu-orchestrate', { description: 'Hacked' }),
        (err: Error & { status?: number }) => err.status === 403,
      )
      await assert.rejects(
        () => env.skills.setEnabledAsync('biu-orchestrate', false),
        (err: Error & { status?: number }) => err.status === 403,
      )
      await assert.rejects(
        () => env.skills.removeAsync('biu-orchestrate'),
        (err: Error & { status?: number }) => err.status === 403 && /内置只读技能/.test(err.message),
      )
      await assert.rejects(
        () => env.skills.createAsync({ id: 'biu-orchestrate', name: 'Shadow', description: 'nope' }),
        (err: Error & { status?: number }) => err.status === 403,
      )
      // Case-folded reserved ID is also rejected, and slugified name collision allocates a non-builtin ID
      await assert.rejects(
        () => env.skills.createAsync({ id: 'BIU-ORCHESTRATE', name: 'Shadow Upper', description: 'nope' }),
        (err: Error & { status?: number }) => err.status === 403,
      )
      const slugged = await env.skills.createAsync({ name: 'biu-orchestrate', description: 'custom guide' })
      assert.notEqual(slugged.id, 'biu-orchestrate')
      assert.equal((slugged as { builtin?: boolean }).builtin, undefined)
      // Client cannot spoof builtin: true via db.create
      await assert.rejects(
        () => env.db.create('/skills', [{ title: 'Spoof Skill', description: 'spoof', builtin: true }]),
        /field not writable: builtin/,
      )

      // FSDB update, writeContent, and purge remove also rejected, and content stays intact
      await assert.rejects(
        () => env.db.update('/skills/biu-orchestrate', { title: 'Tampered' }),
        (err: Error & { status?: number }) => err.status === 403,
      )
      await assert.rejects(
        () => env.db.writeContent('/skills/biu-orchestrate', 'tampered content'),
        (err: Error & { status?: number }) => err.status === 403,
      )
      const afterTamperAttempt = await env.db.content('/skills/biu-orchestrate')
      assert.match(String(afterTamperAttempt.value), /Worktree 隔离铁律/)
      assert.doesNotMatch(String(afterTamperAttempt.value), /tampered content/)

      await assert.rejects(
        () => env.db.remove('/skills', { ids: ['biu-orchestrate'], purge: true }),
        (err: Error & { status?: number }) => err.status === 403,
      )
    } finally {
      await env.dispose()
    }
  })
})

describe('AC-12: promptSection 1-line summary and template-bound skills[] auto-inclusion', () => {
  test('promptSectionAsync includes biu-orchestrate as 1-line summary only (never full body)', async () => {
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
