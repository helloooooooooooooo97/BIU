/** @vitest-environment node */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, test } from 'vitest'
import { Context } from 'cordis'
import type { BlobStorePort } from '@biu/host-runtime/ports'
import {
  runWithAccount,
  runWithAgent,
  runWithRequestWorkspace,
} from '@biu/host-runtime/data-paths'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import * as systemPromptPlugin from '@biu/host-sessions/system-prompt'
import * as skillsPlugin from './index.ts'
import type { SkillsService } from './index.ts'

const PG_SYNC_DISABLED_ERROR =
  'SQLite sync database handle is not available in PostgreSQL mode; use SqlDriverPort async methods'

function syncForbidden(method: string): never {
  throw new Error(`${PG_SYNC_DISABLED_ERROR} (${method})`)
}

function createMemoryS3BlobStore(): BlobStorePort & { objects: Map<string, Buffer> } {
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
  allowedSkillIds: Set<string>
  owners: Map<string, string>
  agentOwnerById?: Map<string, string>
  initialRules?: Map<string, ActivationRuleStub>
}) {
  const counts = {
    syncCalls: 0,
    authorizeAsyncCalls: 0,
    currentActorAsyncCalls: 0,
    bundleForAsyncCalls: 0,
    setRuleAsyncCalls: 0,
  }
  const rules = options.initialRules ?? new Map<string, ActivationRuleStub>()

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
        const allowed = Boolean(resource.recordId && options.allowedSkillIds.has(resource.recordId))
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
        const owner = options.agentOwnerById?.get(id) ?? options.accountId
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

describe('core-skills Cloud PG async RBAC (no sync authz/DB calls)', () => {
  const tempDirs: string[] = []
  const origEnv = {
    BIU_ONLINE: process.env.BIU_ONLINE,
    BIU_DATA_DIR: process.env.BIU_DATA_DIR,
    BIU_SKILL_ROOT: process.env.BIU_SKILL_ROOT,
    BIU_HOME: process.env.BIU_HOME,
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

  test('promptSectionAsync, systemPrompt.assembleAsync, listEnabledAsync, readAsync, fileTextAsync, and setEnabledAsync succeed without touching sync authz', async () => {
    const root = mkdtempSync(join(tmpdir(), 'biu-skills-pg-rbac-'))
    tempDirs.push(root)
    process.env.BIU_ONLINE = '1'
    process.env.BIU_HOME = root
    process.env.BIU_DATA_DIR = join(root, '.biu')
    delete process.env.BIU_SKILL_ROOT

    const sqlDriver = new SqliteAsyncDriver({ path: join(root, '.biu', 'biu.sqlite') })
    const blobStore = createMemoryS3BlobStore()
    const wsId = 'ws-cloud-1'
    const accId = 'acc-alice'
    const agentId = 'sess-1'

    const initialRules = new Map<string, ActivationRuleStub>([
      [
        `${wsId}\0manual-skill\0${accId}`,
        {
          workspaceId: wsId,
          resourceKind: 'skill',
          resourceId: 'manual-skill',
          scopeKind: 'account',
          accountId: accId,
          enabled: true,
          targetMode: 'manual',
          agentIds: [],
          updatedBy: accId,
        },
      ],
    ])

    const { account, counts } = createCloudPgSyncGuardAccount({
      workspaceId: wsId,
      accountId: accId,
      allowedSkillIds: new Set(['allowed-skill', 'manual-skill']),
      owners: new Map([
        ['allowed-skill', accId],
        ['manual-skill', accId],
        ['private-skill', 'acc-bob'],
      ]),
      agentOwnerById: new Map([[agentId, accId]]),
      initialRules,
    })

    const ctx = new Context()
    ctx.provide('tools')
    ctx.set('tools', { register: () => {}, names: () => ['skill_read'] } as never)
    ctx.provide('database')
    ctx.set('database', { register: () => {} } as never)
    ctx.provide('http')
    ctx.set('http', { route: () => {} } as never)
    ctx.provide('sqlDriver')
    ctx.set('sqlDriver', sqlDriver)
    ctx.provide('blob' as never)
    ctx.set('blob' as never, blobStore as never)
    ctx.provide('account' as never)
    ctx.set('account' as never, account as never)

    const spFork = ctx.plugin(systemPromptPlugin)
    await spFork
    const skillsFork = ctx.plugin(skillsPlugin)
    await skillsFork
    const skills = ctx.get('skills') as unknown as SkillsService

    try {
      await runWithRequestWorkspace(wsId, () =>
        runWithAccount(accId, async () => {
          await skills.importAsync({
            id: 'allowed-skill',
            name: 'Allowed Skill',
            description: 'Use for allowed tasks',
            source: 'https://example.invalid/allowed',
            enabled: true,
            files: [
              { path: 'SKILL.md', content: '# Allowed\nFull allowed body.' },
              { path: 'helper.txt', content: 'hello-from-s3-blob' },
            ],
          })
          await skills.importAsync({
            id: 'manual-skill',
            name: 'Manual Skill',
            description: 'Only when explicitly requested',
            enabled: true,
            files: [{ path: 'SKILL.md', content: '# Manual\nManual body.' }],
          })
          await skills.importAsync({
            id: 'private-skill',
            name: 'Private Skill',
            description: 'Secret skill owned by Bob',
            enabled: true,
            files: [
              { path: 'SKILL.md', content: '# Secret\nShould never leak.' },
              { path: 'secret.txt', content: 'top-secret' },
            ],
          })

          // 1. listEnabledAsync filters out unauthorized skill (built-in biu-orchestrate remains available)
          const enabled = await skills.listEnabledAsync()
          assert.deepEqual(
            enabled.filter((s) => !s.builtin).map((s) => s.id).sort(),
            ['allowed-skill', 'manual-skill'],
          )

          // 2. promptSectionAsync in agent mode separates auto-inject vs manual-only & omits private skill
          const sectionEn = await runWithAgent(agentId, () => skills.promptSectionAsync('en-US'))
          assert.match(sectionEn, /allowed-skill \(Allowed Skill\)/)
          assert.match(sectionEn, /Manual-only skills.*manual-skill \(Manual Skill\)/)
          assert.doesNotMatch(sectionEn, /private-skill/)

          // 3. systemPrompt.assembleAsync invokes promptSectionAsync end-to-end without sync authz
          const assembled = await runWithAgent(agentId, () =>
            ctx.systemPrompt.assembleAsync(undefined, { locale: 'en-US' }),
          )
          assert.match(assembled, /<available_skills>/)
          assert.match(assembled, /allowed-skill \(Allowed Skill\)/)
          assert.doesNotMatch(assembled, /private-skill/)

          // 4. readAsync allows readable skill and denies private skill
          const readOk = await skills.readAsync('allowed-skill')
          assert.equal(readOk.id, 'allowed-skill')
          assert.match(readOk.body, /Full allowed body/)
          await assert.rejects(() => skills.readAsync('private-skill'), /permission denied: skill private-skill/)

          // 5. fileTextAsync allows readable skill file and denies private skill file
          const fileContent = await skills.fileTextAsync('allowed-skill', 'helper.txt')
          assert.equal(fileContent, 'hello-from-s3-blob')
          await assert.rejects(
            () => skills.fileTextAsync('private-skill', 'secret.txt'),
            /permission denied: skill private-skill/,
          )

          // 6. setEnabledAsync works for readable skill and denies private skill
          const disabled = await skills.setEnabledAsync('allowed-skill', false)
          assert.equal(disabled.enabled, false)
          const enabledAfterDisable = await skills.listEnabledAsync()
          assert.equal(
            enabledAfterDisable.some((s) => s.id === 'allowed-skill'),
            false,
          )
          const reEnabled = await skills.setEnabledAsync('allowed-skill', true)
          assert.equal(reEnabled.enabled, true)
          await assert.rejects(
            () => skills.setEnabledAsync('private-skill', false),
            /permission denied: skill private-skill/,
          )

          assert.equal(counts.syncCalls, 0, 'sync authz/store/activation methods must never be called')
          assert.ok(counts.authorizeAsyncCalls > 0, 'authorizeAsync must be invoked')
          assert.ok(counts.currentActorAsyncCalls > 0, 'currentActorAsync must be invoked')
          assert.ok(counts.bundleForAsyncCalls > 0, 'bundleForAsync must be invoked')
          assert.ok(counts.setRuleAsyncCalls > 0, 'setRuleAsync must be invoked')
        }),
      )
    } finally {
      await skillsFork.dispose()
      await spFork.dispose()
      await sqlDriver.close()
    }
  })
})
