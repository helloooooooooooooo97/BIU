import type { CollectionUpdateOptions } from '@biu/type-file-system'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Service, type Context } from 'cordis'
import { BoundedMap } from '@biu/web-client/cache'
import {
  emptyActivationBundle,
  resolveAgentActivation,
  resolveViewerActivation,
  type EffectiveAgentActivation,
  type EffectiveViewerActivation,
} from '@biu/host-storage/activation'
import {
  currentAccountId,
  currentAgentId,
  currentPromptLocale,
  currentRequestWorkspaceId,
  normalizePromptLocale,
  runWithRequestWorkspace,
} from '@biu/host-runtime/data-paths'
import {
  bindObservability,
  getAccountPort,
  getBlobPort,
  getChatPort,
  getObservabilityPort,
  getSqlDriverPort,
  type AccountActorPort,
  type BlobStorePort,
} from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import {
  DEFAULT_SKILL_TEMPLATES,
  defaultSkillTemplateToRecord,
  getDefaultSkillTemplate,
} from './builtin-skills.ts'
import { skillsCollection } from './collection.ts'
import {
  LEGACY_MIGRATED,
  legacySkillImportsAsync,
  sanitizeSkillWorkspaceId,
  SkillsStore,
  workspaceSkillRoot,
  writeFileAtomicAsync,
  type SkillImportInput,
  type SkillRecord,
} from './store.ts'

export type SkillSummary = {
  id: string
  name: string
  description: string
  source: string
}

const MAX_WORKSPACE_STORES_CACHE = 256
const MAX_USER_ENABLED_CACHE = 512

function sanitizeAccountSegment(id: string): string {
  return id.trim().replace(/[^a-zA-Z0-9_-]/g, '')
}

export class SkillsService extends Service {
  private defaultStore: SkillsStore
  private workspaceStores = new BoundedMap<string, SkillsStore>(MAX_WORKSPACE_STORES_CACHE)
  private userEnabledCache = new BoundedMap<string, Map<string, boolean>>(MAX_USER_ENABLED_CACHE)
  private seededDefaults = new Set<string>()
  private seedPending = new Map<string, Promise<void>>()

  constructor(ctx: Context) {
    super(ctx, 'skills')
    this.defaultStore = new SkillsStore(undefined, undefined, {
      sql: () => getSqlDriverPort(this.ctx),
      blob: () => getBlobPort(this.ctx),
    })
    ctx.effect(() => {
      const offCreated = ctx.on('workspace/created', ({ workspaceId, ownerId }) => {
        const wsId = String(workspaceId ?? '').trim()
        if (!wsId) return
        void runWithRequestWorkspace(wsId, () =>
          this.ensureDefaultSkillsSeededAsync(wsId, ownerId, true),
        ).catch((error) => {
          this.ctx.logger('skills').warn('failed to seed default skills for new workspace', wsId, error)
        })
      })
      const offDeleted = ctx.on('workspace/deleted', ({ workspaceId }) => {
        const safe = String(workspaceId ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '')
        if (safe) {
          this.workspaceStores.delete(safe)
          this.seededDefaults.delete(safe)
          this.seedPending.delete(safe)
          for (const key of [...this.userEnabledCache.keys()]) {
            if (key.startsWith(`${safe}\0`)) this.userEnabledCache.delete(key)
          }
        }
      })
      const offRevoked = ctx.on('tenant/revoked', ({ accountId, workspaceId }) => {
        const safeAcc = sanitizeAccountSegment(String(accountId ?? ''))
        const safeWs = workspaceId ? sanitizeSkillWorkspaceId(String(workspaceId)) : ''
        for (const key of [...this.userEnabledCache.keys()]) {
          const [ws, acc] = key.split('\0')
          if (safeAcc && acc !== safeAcc) continue
          if (safeWs && ws !== safeWs) continue
          this.userEnabledCache.delete(key)
        }
      })
      return () => {
        offCreated()
        offDeleted()
        offRevoked()
        this.workspaceStores.clear()
        this.userEnabledCache.clear()
        this.seededDefaults.clear()
        this.seedPending.clear()
      }
    }, 'skills.workspace-cleanup')
    ctx.inject(['systemPrompt'], (inner) => {
      inner.systemPrompt.register('skills', {
        sync: (locale) => this.promptSection(locale),
        async: (locale) => this.promptSectionAsync(locale),
      })
    })
    ctx.inject(['database'], (inner) => {
      inner.database.register(skillsCollection(this))
    })

    bindObservability(ctx, 'skills.observability', (obs) => [
      obs.registerCacheStat('skills.workspaceStores', () => ({
        size: this.workspaceStores.size,
        maxSize: MAX_WORKSPACE_STORES_CACHE,
      })),
      obs.registerCacheStat('skills.userEnabledCache', () => ({
        size: this.userEnabledCache.size,
        maxSize: MAX_USER_ENABLED_CACHE,
      })),
    ])
  }

  private isIdTakenByOtherWorkspace(_id: string, _fallbackWorkspaceId: string): boolean {
    return false
  }

  private async isIdTakenByOtherWorkspaceAsync(id: string, fallbackWorkspaceId: string): Promise<boolean> {
    const wsId = currentRequestWorkspaceId().trim() || fallbackWorkspaceId
    if (!wsId) return false
    const store = getAccountPort(this.ctx)?.store
    return Boolean(await store?.isRecordTakenByOtherWorkspaceAsync?.(wsId, '/skills', id))
  }

  private canReuseSkillDraft(id: string, fallbackWorkspaceId: string): boolean {
    const wsId = currentRequestWorkspaceId().trim() || fallbackWorkspaceId
    const accountId = currentAccountId().trim()
    if (!wsId || !accountId) return true
    return this.isSkillOwner(id, wsId, accountId)
  }

  private async canReuseSkillDraftAsync(id: string, fallbackWorkspaceId: string): Promise<boolean> {
    const wsId = currentRequestWorkspaceId().trim() || fallbackWorkspaceId
    const accountId = currentAccountId().trim()
    if (!wsId || !accountId) return true
    return this.isSkillOwnerAsync(id, wsId, accountId)
  }

  private isCloudOrDistributed(): boolean {
    return getRuntimeCapabilities().isCloudMode || getBlobPort(this.ctx)?.isDistributed === true
  }

  private cloudBlobStore(): BlobStorePort | null {
    const blob = getBlobPort(this.ctx)
    if (!blob) return null
    if (getRuntimeCapabilities().isCloudMode || blob.isDistributed === true) return blob
    return null
  }

  private userEnabledBlobKey(wsId: string, accountId: string): string {
    return `skills/${wsId}/.user-enabled/${accountId}.json`
  }

  private storeForWorkspace(rawWorkspaceId: string): SkillsStore {
    const safe = sanitizeSkillWorkspaceId(rawWorkspaceId)
    let store = this.workspaceStores.get(safe)
    if (store) return store
    store = new SkillsStore(workspaceSkillRoot(safe), safe, {
      isIdTaken: (id) => this.isIdTakenByOtherWorkspace(id, rawWorkspaceId),
      isIdTakenAsync: (id) => this.isIdTakenByOtherWorkspaceAsync(id, rawWorkspaceId),
      canReuseDraft: (id) => this.canReuseSkillDraft(id, rawWorkspaceId),
      canReuseDraftAsync: (id) => this.canReuseSkillDraftAsync(id, rawWorkspaceId),
      sql: () => getSqlDriverPort(this.ctx),
      blob: () => getBlobPort(this.ctx),
    })
    this.workspaceStores.set(safe, store)
    return store
  }

  private activeStore(): SkillsStore | null {
    if (!getRuntimeCapabilities().isMultiTenant) return this.defaultStore
    const rawWorkspaceId = currentRequestWorkspaceId().trim()
    if (!rawWorkspaceId) return null
    return this.storeForWorkspace(rawWorkspaceId)
  }

  private seedKey(rawWorkspaceId: string): string {
    return rawWorkspaceId ? sanitizeSkillWorkspaceId(rawWorkspaceId) : '__default__'
  }

  private ensureDefaultSkillsSeededSync(): void {
    if (getRuntimeCapabilities().isMultiTenant || this.defaultStore.isCloudOrDistributed()) return
    const key = '__default__'
    if (this.seededDefaults.has(key)) return
    const seeded = this.defaultStore.readSeededDefaultsSync()
    let updated = false
    for (const tpl of DEFAULT_SKILL_TEMPLATES) {
      if (seeded.has(tpl.id)) continue
      if (!this.defaultStore.get(tpl.id)) {
        this.defaultStore.put(defaultSkillTemplateToRecord(tpl))
      }
      seeded.add(tpl.id)
      updated = true
    }
    if (updated) this.defaultStore.writeSeededDefaultsSync(seeded)
    this.seededDefaults.add(key)
  }

  private async ensureDefaultSkillsSeededAsync(
    workspaceIdHint?: string,
    ownerIdHint?: string,
    notifyChange = false,
  ): Promise<void> {
    const isMt = getRuntimeCapabilities().isMultiTenant
    const rawWsId = (workspaceIdHint ?? (isMt ? currentRequestWorkspaceId() : '')).trim()
    if (isMt && !rawWsId) return
    const key = this.seedKey(rawWsId)
    if (this.seededDefaults.has(key)) return
    const inflight = this.seedPending.get(key)
    if (inflight) return inflight
    const task = this.runSeedDefaultSkillsAsync(rawWsId, key, ownerIdHint, notifyChange).finally(() => {
      if (this.seedPending.get(key) === task) this.seedPending.delete(key)
    })
    this.seedPending.set(key, task)
    return task
  }

  private async runSeedDefaultSkillsAsync(
    rawWsId: string,
    key: string,
    ownerIdHint?: string,
    notifyChange = false,
  ): Promise<void> {
    const isMt = getRuntimeCapabilities().isMultiTenant
    const store = isMt ? this.storeForWorkspace(rawWsId) : this.defaultStore
    if (store.isCloudOrDistributed() && !store.isBlobBacked()) return
    const seeded = await store.readSeededDefaultsAsync()
    let markerDirty = false
    let createdAny = false
    for (const tpl of DEFAULT_SKILL_TEMPLATES) {
      if (seeded.has(tpl.id)) continue
      if (!(await store.hasRecordAsync(tpl.id))) {
        const now = Date.now()
        await store.putAsync(defaultSkillTemplateToRecord(tpl, now))
        createdAny = true
        if (isMt && rawWsId) {
          const accountStore = getAccountPort(this.ctx)?.store
          if (accountStore?.attachAsAsync) {
            const ownerId =
              ownerIdHint?.trim() ||
              (await accountStore.workspaceOwnerIdAsync?.(rawWsId))?.trim() ||
              currentAccountId().trim()
            if (ownerId) {
              await accountStore.attachAsAsync(
                rawWsId,
                '/skills',
                tpl.id,
                ownerId,
                {
                  accessMode: 'members',
                  memberDefaultRole: 'editor',
                },
                now,
              )
            }
          }
        }
      }
      seeded.add(tpl.id)
      markerDirty = true
    }
    if (markerDirty) await store.writeSeededDefaultsAsync(seeded)
    this.seededDefaults.add(key)
    if (createdAny && notifyChange) this.changed()
  }

  private requireStore(): SkillsStore {
    const store = this.activeStore()
    if (!store) throw new Error('云端模式缺少工作区上下文，拒绝访问技能仓库')
    return store
  }

  private changed() {
    this.ctx.emit('hub/change')
    try {
      this.ctx.emit('database/change')
    } catch {
      // File System 尚未挂载时不影响仓库本身。
    }
  }

  private canReadSkill(id: string): boolean {
    if (!getRuntimeCapabilities().isMultiTenant) return true
    const authz = getAccountPort(this.ctx)?.authorization
    const actor = authz?.currentActor?.()
    if (!authz?.authorize || !actor) return true
    return authz.authorize(actor, 'resource:read', {
      type: 'record',
      workspaceId: actor.workspaceId,
      collection: '/skills',
      recordId: id,
    }).allowed
  }

  private async canReadSkillAsync(id: string): Promise<boolean> {
    if (!getRuntimeCapabilities().isMultiTenant) return true
    const authz = getAccountPort(this.ctx)?.authorization as
      | (NonNullable<ReturnType<typeof getAccountPort>>['authorization'] & {
          currentActorAsync?: () => Promise<AccountActorPort | null>
          authorizeAsync?: (
            actor: AccountActorPort,
            action: string,
            target: unknown,
          ) => Promise<{ allowed: boolean }>
        })
      | undefined
    const actor =
      typeof authz?.currentActorAsync === 'function'
        ? await authz.currentActorAsync()
        : authz?.currentActor?.()
    if (!authz || !actor) return true
    if (typeof authz.authorizeAsync === 'function') {
      return (
        await authz.authorizeAsync(actor, 'resource:read', {
          type: 'record',
          workspaceId: actor.workspaceId,
          collection: '/skills',
          recordId: id,
        })
      ).allowed
    }
    if (!authz.authorize) return true
    return authz.authorize(actor, 'resource:read', {
      type: 'record',
      workspaceId: actor.workspaceId,
      collection: '/skills',
      recordId: id,
    }).allowed
  }

  private userEnabledScope(): {
    wsId: string
    accountId: string
    rawWorkspaceId: string
    rawAccountId: string
  } | null {
    if (!getRuntimeCapabilities().isMultiTenant) return null
    const rawWorkspaceId = currentRequestWorkspaceId().trim()
    const rawAccountId = currentAccountId().trim()
    const wsId = rawWorkspaceId ? sanitizeSkillWorkspaceId(rawWorkspaceId) : ''
    const accountId = rawAccountId ? sanitizeAccountSegment(rawAccountId) : ''
    if (!wsId || !accountId) return null
    return { wsId, accountId, rawWorkspaceId, rawAccountId }
  }

  private userEnabledFilePath(wsId: string, accountId: string): string {
    return join(workspaceSkillRoot(wsId), '.user-enabled', `${accountId}.json`)
  }

  private parseUserEnabledJson(rawText: string): Map<string, boolean> {
    const map = new Map<string, boolean>()
    const raw = JSON.parse(rawText) as Record<string, unknown>
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'boolean') map.set(k, v)
      }
    }
    return map
  }

  private loadUserEnabledMap(wsId: string, accountId: string): Map<string, boolean> {
    const key = `${wsId}\0${accountId}`
    const hit = this.userEnabledCache.get(key)
    if (hit) return hit
    const map = new Map<string, boolean>()
    this.userEnabledCache.set(key, map)
    return map
  }

  private async loadUserEnabledMapAsync(wsId: string, accountId: string): Promise<Map<string, boolean>> {
    const key = `${wsId}\0${accountId}`
    const blob = this.cloudBlobStore()
    if (blob) {
      let map = new Map<string, boolean>()
      try {
        const raw = await blob.get(this.userEnabledBlobKey(wsId, accountId))
        if (raw) map = this.parseUserEnabledJson(raw.toString('utf8'))
      } catch {
        /* 忽略损坏或尚未初始化的个人开关文件 */
      }
      this.userEnabledCache.set(key, map)
      return map
    }
    if (this.isCloudOrDistributed()) {
      const empty = new Map<string, boolean>()
      this.userEnabledCache.set(key, empty)
      return empty
    }
    const hit = this.userEnabledCache.get(key)
    if (hit) return hit
    let map = new Map<string, boolean>()
    try {
      map = this.parseUserEnabledJson(await readFile(this.userEnabledFilePath(wsId, accountId), 'utf8'))
    } catch {
      /* 忽略损坏或尚未初始化的个人开关文件 */
    }
    this.userEnabledCache.set(key, map)
    return map
  }

  private writeUserEnabled(_wsId: string, _accountId: string, _skillId: string, _enabled: boolean): never {
    if (this.isCloudOrDistributed()) {
      throw new Error(
        'Sync writeUserEnabled is forbidden in cloud/distributed mode; use async methods with BlobStorePort',
      )
    }
    throw new Error('Sync writeUserEnabled is forbidden; use async methods instead')
  }

  private async writeUserEnabledAsync(wsId: string, accountId: string, skillId: string, enabled: boolean) {
    const map = await this.loadUserEnabledMapAsync(wsId, accountId)
    map.set(skillId, enabled)
    const serialized = JSON.stringify(Object.fromEntries(map), null, 2)
    const blob = this.cloudBlobStore()
    if (blob) {
      await blob.put(this.userEnabledBlobKey(wsId, accountId), serialized, {
        contentType: 'application/json; charset=utf-8',
      })
      return
    }
    if (this.isCloudOrDistributed()) {
      throw new Error('BlobStorePort is required to persist skill user-enabled state in cloud/distributed mode')
    }
    const dir = join(workspaceSkillRoot(wsId), '.user-enabled')
    await mkdir(dir, { recursive: true })
    await writeFileAtomicAsync(this.userEnabledFilePath(wsId, accountId), serialized)
  }

  private isSkillOwner(_id: string, _workspaceId: string, _accountId: string): boolean {
    return true
  }

  private async isSkillOwnerAsync(id: string, workspaceId: string, accountId: string): Promise<boolean> {
    const store = getAccountPort(this.ctx)?.store
    const owners = await store?.collectionRecordOwnersAsync?.(workspaceId, '/skills')
    if (!owners) return true
    const ownerId = owners.get(id)
    if (!ownerId) return false
    return ownerId === accountId
  }

  private legacyEnabledForViewer(skill: SkillRecord): boolean {
    const scope = this.userEnabledScope()
    if (!scope) return skill.enabled
    const map = this.loadUserEnabledMap(scope.wsId, scope.accountId)
    if (map.has(skill.id)) return map.get(skill.id)!
    if (this.isSkillOwner(skill.id, scope.rawWorkspaceId, scope.rawAccountId)) {
      return skill.enabled
    }
    return false
  }

  private async legacyEnabledForViewerAsync(skill: SkillRecord): Promise<boolean> {
    const scope = this.userEnabledScope()
    if (!scope) return skill.enabled
    const map = await this.loadUserEnabledMapAsync(scope.wsId, scope.accountId)
    if (map.has(skill.id)) return map.get(skill.id)!
    if (await this.isSkillOwnerAsync(skill.id, scope.rawWorkspaceId, scope.rawAccountId)) {
      return skill.enabled
    }
    return false
  }

  private activationContext() {
    const account = getAccountPort(this.ctx)?.store
    const activations = account?.activations
    if (!activations) return null
    const workspaceId =
      currentRequestWorkspaceId().trim() || String(account?.peekActiveWorkspaceId?.() ?? '').trim() || 'default'
    const accountId = currentAccountId().trim() || 'local'
    return { account, activations, workspaceId, accountId }
  }

  private async activationContextAsync() {
    const account = getAccountPort(this.ctx)?.store
    const activations = account?.activations
    if (!activations) return null
    const workspaceId =
      currentRequestWorkspaceId().trim() ||
      String((await account?.activeWorkspaceIdAsync?.()) ?? '').trim() ||
      'default'
    const accountId = currentAccountId().trim() || 'local'
    return { account, activations, workspaceId, accountId }
  }

  resolveSkillViewerActivation(skill: SkillRecord): EffectiveViewerActivation {
    const legacy = this.legacyEnabledForViewer(skill)
    return resolveViewerActivation('skill', emptyActivationBundle(), legacy)
  }

  async resolveSkillViewerActivationAsync(skill: SkillRecord): Promise<EffectiveViewerActivation> {
    const legacy = await this.legacyEnabledForViewerAsync(skill)
    const ctx = await this.activationContextAsync()
    if (!ctx) {
      return resolveViewerActivation('skill', emptyActivationBundle(), legacy)
    }
    const bundle =
      (await ctx.activations.bundleForAsync?.({
        workspaceId: ctx.workspaceId,
        resourceKind: 'skill',
        resourceId: skill.id,
        accountId: ctx.accountId,
      })) ?? emptyActivationBundle()
    return resolveViewerActivation('skill', bundle, legacy)
  }

  resolveSkillAgentActivation(skill: SkillRecord, agentId: string): EffectiveAgentActivation {
    const legacy = this.legacyEnabledForViewer(skill)
    return resolveAgentActivation('skill', emptyActivationBundle(), {
      agentId,
      usePersonalOverride: true,
      legacyEnabled: legacy,
    })
  }

  async resolveSkillAgentActivationAsync(skill: SkillRecord, agentId: string): Promise<EffectiveAgentActivation> {
    const legacy = await this.legacyEnabledForViewerAsync(skill)
    const ctx = await this.activationContextAsync()
    if (!ctx) {
      return resolveAgentActivation('skill', emptyActivationBundle(), {
        agentId,
        usePersonalOverride: true,
        legacyEnabled: legacy,
      })
    }
    const tenant = await ctx.account?.tenantForRecordAsync?.('/agents', agentId)
    const agentOwner = tenant?.accountId?.trim() || ctx.accountId
    const usePersonalOverride = ctx.accountId === 'local' || ctx.accountId === agentOwner
    const bundle =
      (await ctx.activations.bundleForAsync?.({
        workspaceId: ctx.workspaceId,
        resourceKind: 'skill',
        resourceId: skill.id,
        accountId: ctx.accountId,
        agentOwnerAccountId: agentOwner,
      })) ?? emptyActivationBundle()
    return resolveAgentActivation('skill', bundle, {
      agentId,
      usePersonalOverride,
      legacyEnabled: legacy,
    })
  }

  private withAccountEnabled(
    skill: SkillRecord & { builtin?: boolean },
  ): SkillRecord & { activationScope?: string; builtin?: boolean } {
    const view = this.resolveSkillViewerActivation(skill)
    return { ...skill, enabled: view.enabled, activationScope: view.summary }
  }

  private async withAccountEnabledAsync(
    skill: SkillRecord & { builtin?: boolean },
  ): Promise<SkillRecord & { activationScope?: string; builtin?: boolean }> {
    const view = await this.resolveSkillViewerActivationAsync(skill)
    return { ...skill, enabled: view.enabled, activationScope: view.summary }
  }

  private resolveTemplateSkillIdsSync(agentId: string | undefined): Set<string> {
    if (!agentId) return new Set()
    try {
      const chat = getChatPort(this.ctx) as
        | {
            resolveEffective?: (agentId?: string | null) => { effective?: { skills?: readonly string[] } } | undefined
          }
        | undefined
      const ids = chat?.resolveEffective?.(agentId)?.effective?.skills
      if (!Array.isArray(ids)) return new Set()
      return new Set(ids.map((id) => String(id ?? '').trim()).filter(Boolean))
    } catch {
      return new Set()
    }
  }

  private async resolveTemplateSkillIdsAsync(agentId: string | undefined): Promise<Set<string>> {
    if (!agentId) return new Set()
    try {
      const chat = getChatPort(this.ctx) as
        | {
            resolveEffective?: (agentId?: string | null) => { effective?: { skills?: readonly string[] } } | undefined
            resolveEffectiveAsync?: (
              agentId?: string | null,
            ) => Promise<{ effective?: { skills?: readonly string[] } } | undefined>
          }
        | undefined
      const resolved =
        typeof chat?.resolveEffectiveAsync === 'function'
          ? await chat.resolveEffectiveAsync(agentId)
          : chat?.resolveEffective?.(agentId)
      const ids = resolved?.effective?.skills
      if (!Array.isArray(ids)) return new Set()
      return new Set(ids.map((id) => String(id ?? '').trim()).filter(Boolean))
    } catch {
      return new Set()
    }
  }

  private async primeUserEnabledScopeAsync() {
    const scope = this.userEnabledScope()
    if (scope) await this.loadUserEnabledMapAsync(scope.wsId, scope.accountId)
  }

  list(): Array<SkillRecord & { activationScope?: string; builtin?: boolean }> {
    const store = this.activeStore()
    if (!store) return []
    this.ensureDefaultSkillsSeededSync()
    return store.list().map((skill) => this.withAccountEnabled(skill))
  }

  async listAsync(): Promise<Array<SkillRecord & { activationScope?: string; builtin?: boolean }>> {
    await this.primeUserEnabledScopeAsync()
    const store = this.activeStore()
    if (!store) return []
    await this.ensureDefaultSkillsSeededAsync()
    const raw = await store.listAsync()
    return Promise.all(raw.map((skill) => this.withAccountEnabledAsync(skill)))
  }

  listEnabled() {
    const store = this.activeStore()
    if (!store) return []
    this.ensureDefaultSkillsSeededSync()
    const agentId = currentAgentId()
    const templateSkillIds = this.resolveTemplateSkillIdsSync(agentId)
    const raw = store.list()
    return raw
      .filter((skill) => {
        if (!this.canReadSkill(skill.id)) return false
        if (templateSkillIds.has(skill.id)) return true
        if (!skill.description.trim()) return false
        if (agentId) return this.resolveSkillAgentActivation(skill, agentId).autoInject
        return this.resolveSkillViewerActivation(skill).enabled
      })
      .map((skill) => this.withAccountEnabled(skill))
  }

  async listEnabledAsync() {
    await this.primeUserEnabledScopeAsync()
    const store = this.activeStore()
    if (!store) return []
    await this.ensureDefaultSkillsSeededAsync()
    const agentId = currentAgentId()
    const templateSkillIds = await this.resolveTemplateSkillIdsAsync(agentId)
    const raw = await store.listAsync()
    const out: Array<SkillRecord & { activationScope?: string; builtin?: boolean }> = []
    for (const skill of raw) {
      if (!(await this.canReadSkillAsync(skill.id))) continue
      if (templateSkillIds.has(skill.id)) {
        out.push(await this.withAccountEnabledAsync(skill))
        continue
      }
      if (!skill.description.trim()) continue
      const allowed = agentId
        ? (await this.resolveSkillAgentActivationAsync(skill, agentId)).autoInject
        : (await this.resolveSkillViewerActivationAsync(skill)).enabled
      if (allowed) out.push(await this.withAccountEnabledAsync(skill))
    }
    return out
  }

  summaries(): SkillSummary[] {
    return this.listEnabled().map((skill) => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      source: skill.source,
    }))
  }

  async summariesAsync(): Promise<SkillSummary[]> {
    return (await this.listEnabledAsync()).map((skill) => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      source: skill.source,
    }))
  }

  recordOrNull(id: string) {
    const store = this.activeStore()
    if (!store) return null
    this.ensureDefaultSkillsSeededSync()
    const skill = store.get(id) ?? null
    return skill ? this.withAccountEnabled(skill) : null
  }

  async recordOrNullAsync(id: string) {
    await this.primeUserEnabledScopeAsync()
    const store = this.activeStore()
    if (!store) return null
    await this.ensureDefaultSkillsSeededAsync()
    const skill = (await store.getAsync(id)) ?? null
    return skill ? this.withAccountEnabledAsync(skill) : null
  }

  /** 只读派生：这条技能目录里已落盘的文件（相对路径，已排序）。 */
  filesOf(_id: string): string[] {
    throw new Error('Sync filesOf is unsupported; use filesOfAsync')
  }

  async filesOfAsync(id: string): Promise<string[]> {
    try {
      return (await this.activeStore()?.listFilesAsync(id)) ?? []
    } catch {
      return []
    }
  }

  /** 读技能目录里一个文件的文本。相对路径已做越界校验。 */
  fileText(_id: string, _path: string): string {
    throw new Error('Sync fileText is unsupported; use fileTextAsync')
  }

  async fileTextAsync(id: string, path: string): Promise<string> {
    if (!(await this.canReadSkillAsync(id))) throw new Error(`permission denied: skill ${id}`)
    return (await this.requireStore().readFileAsync(id, path)).text
  }

  async fileBytesAsync(id: string, path: string): Promise<Buffer> {
    if (!(await this.canReadSkillAsync(id))) throw new Error(`permission denied: skill ${id}`)
    return (await this.requireStore().readFileBytesAsync(id, path)).bytes
  }

  record(id: string) {
    const store = this.requireStore()
    this.ensureDefaultSkillsSeededSync()
    const skill = store.get(id)
    if (!skill) throw new Error(`unknown skill: ${id}`)
    return this.withAccountEnabled(skill)
  }

  read(id: string) {
    if (!this.canReadSkill(id)) throw new Error(`permission denied: skill ${id}`)
    const store = this.requireStore()
    this.ensureDefaultSkillsSeededSync()
    const raw = store.get(id)
    if (!raw) throw new Error(`unknown skill: ${id}`)
    return this.formatReadSkill(id, raw)
  }

  async readAsync(id: string) {
    if (!(await this.canReadSkillAsync(id))) throw new Error(`permission denied: skill ${id}`)
    await this.primeUserEnabledScopeAsync()
    const store = this.requireStore()
    await this.ensureDefaultSkillsSeededAsync()
    const raw = await store.getAsync(id)
    if (!raw) throw new Error(`unknown skill: ${id}`)
    return this.formatReadSkillAsync(id, raw)
  }

  private formatReadSkill(id: string, raw: SkillRecord) {
    const agentId = currentAgentId()
    if (agentId) {
      const act = this.resolveSkillAgentActivation(raw, agentId)
      if (act.reason === 'agent-off') {
        throw new Error(`技能 ${id} 已在当前代理中停用`)
      }
    }
    const skill = this.withAccountEnabled(raw)
    return {
      id: skill.id,
      name: skill.name,
      description: skill.description,
      source: skill.source,
      enabled: skill.enabled,
      body: skill.notes,
    }
  }

  private async formatReadSkillAsync(id: string, raw: SkillRecord) {
    const agentId = currentAgentId()
    if (agentId) {
      const act = await this.resolveSkillAgentActivationAsync(raw, agentId)
      if (act.reason === 'agent-off') {
        throw new Error(`技能 ${id} 已在当前代理中停用`)
      }
    }
    const skill = await this.withAccountEnabledAsync(raw)
    return {
      id: skill.id,
      name: skill.name,
      description: skill.description,
      source: skill.source,
      enabled: skill.enabled,
      body: skill.notes,
    }
  }

  create(input: Parameters<SkillsStore['create']>[0]) {
    const created = this.requireStore().create(input)
    const scope = this.userEnabledScope()
    if (scope) this.writeUserEnabled(scope.wsId, scope.accountId, created.id, created.enabled)
    this.changed()
    return this.withAccountEnabled(created)
  }

  async createAsync(input: Parameters<SkillsStore['create']>[0]) {
    const created = await this.requireStore().createAsync(input)
    const scope = this.userEnabledScope()
    if (scope) await this.writeUserEnabledAsync(scope.wsId, scope.accountId, created.id, created.enabled)
    this.changed()
    return this.withAccountEnabledAsync(created)
  }

  import(input: SkillImportInput) {
    return this.importAsync(input)
  }

  async importAsync(input: SkillImportInput) {
    const created = await this.requireStore().importAsync(input)
    const scope = this.userEnabledScope()
    if (scope) await this.writeUserEnabledAsync(scope.wsId, scope.accountId, created.id, created.enabled)
    this.changed()
    return this.withAccountEnabledAsync(created)
  }

  async migrateLegacyDirectories(): Promise<number> {
    if (getRuntimeCapabilities().isMultiTenant || this.isCloudOrDistributed()) return 0
    let migrated = 0
    for (const entry of await legacySkillImportsAsync()) {
      if (entry.input) {
        const id = String(entry.input.id || '')
        if (!(id && (await this.defaultStore.getAsync(id)))) {
          try {
            await this.defaultStore.importAsync(entry.input)
            migrated += 1
          } catch {
            // 已存在或目录不合法就跳过。
          }
        }
      }
      await mkdir(entry.folder, { recursive: true })
      const marker = join(entry.folder, LEGACY_MIGRATED)
      try {
        await access(marker)
      } catch {
        await writeFile(marker, '')
      }
    }
    if (migrated) this.changed()
    return migrated
  }

  patch(id: string, patch: { name?: unknown; description?: unknown; source?: unknown; enabled?: unknown; notes?: unknown; tags?: unknown; emoji?: unknown }, options?: CollectionUpdateOptions) {
    const scope = this.userEnabledScope()
    if (scope && patch.enabled !== undefined) {
      const existing = this.requireStore().get(id)
      if (!existing) throw new Error(`unknown skill: ${id}`)
      return this.writeUserEnabled(scope.wsId, scope.accountId, id, patch.enabled !== false)
    }
    const next = this.requireStore().patch(id, patch, options)
    this.changed()
    return this.withAccountEnabled(next)
  }

  async patchAsync(id: string, patch: { name?: unknown; description?: unknown; source?: unknown; enabled?: unknown; notes?: unknown; tags?: unknown; emoji?: unknown }, options?: CollectionUpdateOptions) {
    const scope = this.userEnabledScope()
    if (scope && patch.enabled !== undefined) {
      const { enabled, ...sharedPatch } = patch
      const existing = await this.requireStore().getAsync(id)
      if (!existing) throw new Error(`unknown skill: ${id}`)
      await this.writeUserEnabledAsync(scope.wsId, scope.accountId, id, enabled !== false)
      const next = Object.keys(sharedPatch).length
        ? await this.requireStore().patchAsync(id, sharedPatch, options)
        : existing
      this.changed()
      return this.withAccountEnabledAsync(next)
    }
    const next = await this.requireStore().patchAsync(id, patch, options)
    this.changed()
    return this.withAccountEnabledAsync(next)
  }

  setEnabled(id: string, enabled: boolean) {
    const scope = this.userEnabledScope()
    const actCtx = this.activationContext()
    if (scope) {
      if (!this.canReadSkill(id)) throw new Error(`permission denied: skill ${id}`)
      const existing = this.requireStore().get(id)
      if (!existing) throw new Error(`unknown skill: ${id}`)
      return this.writeUserEnabled(scope.wsId, scope.accountId, id, enabled)
    }
    this.syncPersonalActivationRule(actCtx, id, enabled, true)
    return this.patch(id, { enabled })
  }

  async setEnabledAsync(id: string, enabled: boolean) {
    const scope = this.userEnabledScope()
    const actCtx = await this.activationContextAsync()
    if (scope) {
      if (!(await this.canReadSkillAsync(id))) throw new Error(`permission denied: skill ${id}`)
      const existing = await this.requireStore().getAsync(id)
      if (!existing) throw new Error(`unknown skill: ${id}`)
      await this.writeUserEnabledAsync(scope.wsId, scope.accountId, id, enabled)
      await this.syncPersonalActivationRuleAsync(actCtx, id, enabled, false)
      this.changed()
      return this.withAccountEnabledAsync(existing)
    }
    await this.syncPersonalActivationRuleAsync(actCtx, id, enabled, true)
    return this.patchAsync(id, { enabled })
  }

  private syncPersonalActivationRule(
    _actCtx: ReturnType<SkillsService['activationContext']>,
    _id: string,
    _enabled: boolean,
    _onlyIfPersonalRuleExists: boolean,
  ) {
    // Sync path is desktop/in-memory only; persisted activation rules run via syncPersonalActivationRuleAsync.
  }

  private async syncPersonalActivationRuleAsync(
    actCtx: Awaited<ReturnType<SkillsService['activationContextAsync']>>,
    id: string,
    enabled: boolean,
    onlyIfPersonalRuleExists: boolean,
  ) {
    if (!actCtx) return
    const current =
      (await actCtx.activations.bundleForAsync?.({
        workspaceId: actCtx.workspaceId,
        resourceKind: 'skill',
        resourceId: id,
        accountId: actCtx.accountId,
      })) ?? emptyActivationBundle()
    if (onlyIfPersonalRuleExists && !current.personalRule) return
    await actCtx.activations.setRuleAsync?.({
      workspaceId: actCtx.workspaceId,
      resourceKind: 'skill' as const,
      resourceId: id,
      scopeKind: 'account' as const,
      accountId: actCtx.accountId,
      enabled,
      targetMode: current.personalRule?.targetMode ?? ('all' as const),
      agentIds: current.personalRule?.agentIds ?? [],
      updatedBy: actCtx.accountId,
    })
  }

  private async afterRemoveAsync(id: string) {
    const ws = currentRequestWorkspaceId().trim()
    const safeWs = ws ? sanitizeSkillWorkspaceId(ws) : ''
    if (safeWs) {
      for (const [key, map] of this.userEnabledCache) {
        if (key.startsWith(`${safeWs}\0`)) map.delete(id)
      }
    }
    const actCtx = await this.activationContextAsync()
    if (actCtx) {
      await actCtx.activations.deleteResourceAsync?.('skill', id, actCtx.workspaceId)
    }
    this.changed()
  }

  remove(id: string) {
    return this.removeAsync(id)
  }

  async removeAsync(id: string) {
    const removed = await this.requireStore().removeAsync(id)
    if (removed) await this.afterRemoveAsync(id)
    return removed
  }

  private formatPromptSection(skills: SkillRecord[], manual: SkillRecord[], locale?: string | null): string {
    const isEn = (normalizePromptLocale(locale) ?? currentPromptLocale()) === 'en-US'
    const howto = isEn
      ? [
          'Install skills from GitHub: use db_create /skills with files[] as {path, from} to copy the whole package (from must be inside workspace or /tmp); do not paste full scripts into content.',
          'Write plain text instructions in notes only. Use bash to read/write extra files directly under .biu/skill/<id>/; persisted files are listed in the record fileList field.',
          'Set source to the upstream URL (repository or specific markdown file) for attribution.',
        ]
      : [
          '从 GitHub 安装技能：db_create /skills，files[] 用 {path, from} 拷整包（from 限工作区或 /tmp），不要把脚本全文塞进 content。',
          '纯正文只写 notes。额外文件用 bash 直接读写技能目录 .biu/skill/<id>/；已落盘的文件见记录的 fileList 字段。',
          'source 写上游 URL（仓库或具体 md），版权可追溯。',
        ]
    const lines = skills.map((skill) => {
      const tpl = getDefaultSkillTemplate(skill.id)
      const displayName = isEn && tpl?.nameEn && skill.name === tpl.name ? tpl.nameEn : skill.name
      const displayDesc =
        (isEn && tpl?.descriptionEn && skill.description === tpl.description
          ? tpl.descriptionEn
          : skill.description
        ).trim() || displayName
      if (isEn) {
        const src = skill.source ? ` (source: ${skill.source})` : ''
        return `- ${skill.id} (${displayName}): ${displayDesc}${src}`
      }
      const src = skill.source ? ` 来源 ${skill.source}` : ''
      return `- ${skill.id}（${displayName}）：${displayDesc}${src}`
    })
    const manualLine = manual.length
      ? [
          isEn
            ? `Manual-only skills (read with skill_read only when explicitly requested by the user): ${manual.map((s) => `${s.id} (${s.name})`).join(', ')}`
            : `仅手动触发技能（被用户明确点名时才用 skill_read 读取）：${manual.map((s) => `${s.id}（${s.name}）`).join('、')}`,
        ]
      : []
    return [
      '<available_skills>',
      ...howto,
      ...(skills.length
        ? [
            isEn
              ? 'These skills are stored in /skills; only summaries are listed here. Call skill_read or db_content /skills/<id> when relevant.'
              : '这些技能存在 /skills，这里只列摘要。相关时 skill_read 或 db_content /skills/<id>。',
            ...lines,
          ]
        : [
            isEn
              ? 'No skills in /skills are currently auto-enabled for this agent.'
              : '/skills 目前没有对当前代理自动启用的技能。',
          ]),
      ...manualLine,
      '</available_skills>',
    ].join('\n')
  }

  promptSection(locale?: string | null) {
    const store = this.activeStore()
    if (store) this.ensureDefaultSkillsSeededSync()
    const agentId = currentAgentId()
    const templateSkillIds = this.resolveTemplateSkillIdsSync(agentId)
    const raw = store ? store.list() : []
    const skills: SkillRecord[] = []
    const manual: SkillRecord[] = []
    for (const skill of raw) {
      if (!this.canReadSkill(skill.id)) continue
      if (templateSkillIds.has(skill.id)) {
        skills.push(skill)
        continue
      }
      if (!skill.description.trim()) continue
      if (agentId) {
        const act = this.resolveSkillAgentActivation(skill, agentId)
        if (act.autoInject) skills.push(skill)
        else if (act.active) manual.push(skill)
      } else if (this.resolveSkillViewerActivation(skill).enabled) {
        skills.push(skill)
      }
    }
    return this.formatPromptSection(skills, manual, locale)
  }

  async promptSectionAsync(locale?: string | null): Promise<string> {
    await this.primeUserEnabledScopeAsync()
    const store = this.activeStore()
    if (store) await this.ensureDefaultSkillsSeededAsync()
    const agentId = currentAgentId()
    const templateSkillIds = await this.resolveTemplateSkillIdsAsync(agentId)
    const raw = store ? await store.listAsync() : []
    const skills: SkillRecord[] = []
    const manual: SkillRecord[] = []
    for (const skill of raw) {
      if (!(await this.canReadSkillAsync(skill.id))) continue
      if (templateSkillIds.has(skill.id)) {
        skills.push(skill)
        continue
      }
      if (!skill.description.trim()) continue
      if (agentId) {
        const act = await this.resolveSkillAgentActivationAsync(skill, agentId)
        if (act.autoInject) skills.push(skill)
        else if (act.active) manual.push(skill)
      } else if ((await this.resolveSkillViewerActivationAsync(skill)).enabled) {
        skills.push(skill)
      }
    }
    return this.formatPromptSection(skills, manual, locale)
  }
}

export const name = 'skills'
export const inject = ['tools', 'database']

export function apply(ctx: Context) {
  const skills = new SkillsService(ctx)

  ctx.tools.register({
    name: 'skill_list',
    description: '列出 /skills。默认只列已启用项；all=true 包含停用项。',
    parameters: {
      type: 'object',
      properties: { all: { type: 'boolean' } },
    },
    execution: 'parallel',
    execute: async (args) =>
      (args.all === true ? await skills.listAsync() : await skills.summariesAsync()).map((skill) => ({
        id: skill.id,
        name: skill.name,
        description: skill.description,
        source: skill.source,
        enabled: 'enabled' in skill ? skill.enabled : true,
      })),
  })

  ctx.tools.register({
    name: 'skill_read',
    description: '读取一个 Skill 的正文。和 db_content /skills/<id> 相同。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
    execution: 'parallel',
    execute: async (args) => skills.readAsync(String(args.id)),
  })

  ctx.inject(['http'], (httpCtx) => {
    httpCtx.http.route('POST', '/api/skills/import', async (route) => {
      if (getRuntimeCapabilities().isMultiTenant && !currentRequestWorkspaceId().trim()) {
        route.send(403, { error: '云端模式缺少工作区上下文，拒绝导入技能' })
        return
      }
      try {
        const body = (await route.json()) as Partial<SkillImportInput>
        if (!Array.isArray(body.files) || !body.files.length) {
          route.send(400, { error: 'files are required' })
          return
        }
        const created = await skills.importAsync({
          id: body.id,
          name: body.name,
          description: body.description,
          source: body.source,
          tags: body.tags,
          emoji: body.emoji,
          enabled: body.enabled,
          files: body.files,
        })
        route.send(201, { ok: true, id: created.id })
      } catch (error) {
        route.send(400, { error: String(error instanceof Error ? error.message : error) })
      }
    })

    // 技能目录里的文件下载。浏览器拿不到磁盘，只能走 HTTP。
    // 路径走 query（路由编译器只支持 :name，不吃斜杠），安全性由 store.readFile 的相对路径校验兜住。
    httpCtx.http.route('GET', '/api/skills/file', async (route) => {
      if (getRuntimeCapabilities().isMultiTenant && !currentRequestWorkspaceId().trim()) {
        route.send(403, { error: '云端模式缺少工作区上下文，拒绝读取技能文件' })
        return
      }
      try {
        const id = String(route.query?.get('id') ?? '').trim()
        const path = String(route.query?.get('path') ?? '').trim()
        if (!id || !path) {
          route.send(400, { error: 'id and path are required' })
          return
        }
        const file = await skills.fileBytesAsync(id, path)
        const name = path.split('/').pop() ?? path
        route.res.writeHead(200, {
          'content-type': skillFileMime(name),
          'content-disposition': `attachment; filename="${encodeURIComponent(name)}"`,
          'cache-control': 'no-store',
        })
        route.res.end(file)
      } catch (error) {
        route.send(404, { error: String(error instanceof Error ? error.message : error) })
      }
    })
  })

  const migrationTimer = setTimeout(() => {
    const runBoot = () =>
      void skills
        .migrateLegacyDirectories()
        .then((migrated) => {
          if (migrated) ctx.logger('skills').info(`migrated ${migrated} legacy skill directories`)
          if (!getRuntimeCapabilities().isMultiTenant) return skills.listAsync().then(() => undefined)
        })
        .catch((error) => {
          ctx.logger('skills').error(error)
        })
    const obs = getObservabilityPort(ctx)
    if (obs?.runWithObsContext) obs.runWithObsContext('boot:skills', runBoot)
    else runBoot()
  }, 0)
  migrationTimer.unref?.()
  ctx.effect(() => () => clearTimeout(migrationTimer))
}

export {
  BUILTIN_SKILLS,
  DEFAULT_ORCHESTRATE_SKILL_ID,
  DEFAULT_SKILL_TEMPLATES,
  getBuiltinSkill,
  getDefaultSkillTemplate,
  isBuiltinSkill,
  type BuiltinSkillDef,
  type DefaultSkillTemplate,
} from './builtin-skills.ts'
export type { SkillImportFile, SkillImportInput, SkillRecord } from './store.ts'
export { skillRoot } from './store.ts'

/** 技能文件下载用的 content-type。技能包以脚本和文本为主，够用即可。 */
function skillFileMime(name: string) {
  const ext = name.toLowerCase().slice(name.lastIndexOf('.'))
  if (ext === '.md' || ext === '.txt') return 'text/plain; charset=utf-8'
  if (ext === '.json') return 'application/json; charset=utf-8'
  if (ext === '.html') return 'text/html; charset=utf-8'
  if (ext === '.css') return 'text/css; charset=utf-8'
  if (ext === '.js' || ext === '.mjs') return 'text/javascript; charset=utf-8'
  if (ext === '.py') return 'text/x-python; charset=utf-8'
  if (ext === '.sh') return 'text/x-shellscript; charset=utf-8'
  if (ext === '.yml' || ext === '.yaml') return 'text/yaml; charset=utf-8'
  if (ext === '.svg') return 'image/svg+xml'
  if (ext === '.png') return 'image/png'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  return 'application/octet-stream'
}
