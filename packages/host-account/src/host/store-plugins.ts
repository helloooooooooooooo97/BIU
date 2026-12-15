import { HOT_CACHE_MAX_ENTRIES, setBounded, type CacheStatsSnapshot, type StoreCore } from './store-core.ts'
import { CollabError, id } from './store-types.ts'

export type PluginTakedownInfo = {
  pluginId: string
  reason: string
  byAccountId: string
  createdAt: number
}

export type UserPluginInstallInfo = {
  pluginId: string
  versionHash: string
  versionLabel: string
  manifest: Record<string, unknown>
  enabled: boolean
  installedAt: number
  updatedAt: number
}

export type PublicPluginReleaseInfo = {
  pluginId: string
  versionHash: string
  versionLabel: string
  authorAccountId: string
  authorName: string
  manifest: Record<string, unknown>
  approvedBy: string
  approvedAt: number
}

type PublicSubmissionRow = {
  id: string
  plugin_id: string
  version_hash: string
  version_label: string
  workspace_id: string
  submitted_by: string
  submitter_name: string
  note: string
  status: string
  promote_builtin: number
  reviewed_by: string
  review_note: string
  manifest_json: string
  created_at: number
  reviewed_at: number
}

export class PluginStore {
  private takedownCache: Map<string, PluginTakedownInfo> | null = null
  private takedownCacheHits = 0
  private takedownCacheMisses = 0

  private userInstallsByTenantCache = new Map<string, Map<string, UserPluginInstallInfo>>()
  private userInstallsCacheHits = 0
  private userInstallsCacheMisses = 0

  private publicReleasesAll: PublicPluginReleaseInfo[] | null = null
  private publicReleasesByPlugin: Map<string, PublicPluginReleaseInfo[]> | null = null
  private publicReleasesComplete = false
  private publicReleasesPerPluginFallback = new Map<string, PublicPluginReleaseInfo[]>()
  private publicReleasesCacheHits = 0
  private publicReleasesCacheMisses = 0

  constructor(private readonly core: StoreCore) {}


  private get sql() {
    return this.core.sql
  }

  private get activations() {
    this.core.activations.setSqlDriver(this.sql)
    return this.core.activations
  }

  getPluginTakedownCacheStats(): CacheStatsSnapshot {
    return {
      size: this.takedownCache?.size ?? 0,
      maxSize: HOT_CACHE_MAX_ENTRIES,
      hits: this.takedownCacheHits,
      misses: this.takedownCacheMisses,
    }
  }

  getPluginReleaseCacheStats(): CacheStatsSnapshot {
    const size = this.publicReleasesComplete
      ? (this.publicReleasesAll?.length ?? 0)
      : this.publicReleasesPerPluginFallback.size
    return {
      size,
      maxSize: HOT_CACHE_MAX_ENTRIES,
      hits: this.publicReleasesCacheHits,
      misses: this.publicReleasesCacheMisses,
    }
  }

  getPluginUserInstallCacheStats(): CacheStatsSnapshot {
    return {
      size: this.userInstallsByTenantCache.size,
      maxSize: HOT_CACHE_MAX_ENTRIES,
      hits: this.userInstallsCacheHits,
      misses: this.userInstallsCacheMisses,
    }
  }

  invalidateTakedownCache(): void {
    this.takedownCache = null
  }

  invalidatePublicReleasesCache(): void {
    this.publicReleasesAll = null
    this.publicReleasesByPlugin = null
    this.publicReleasesComplete = false
    this.publicReleasesPerPluginFallback.clear()
  }

  invalidateUserInstallsCache(workspaceId?: string, accountId?: string): void {
    const ws = String(workspaceId ?? '').trim()
    if (!ws) {
      this.userInstallsByTenantCache.clear()
      return
    }
    const acc = String(accountId ?? '').trim()
    if (acc) {
      this.userInstallsByTenantCache.delete(`${ws}\0${acc}`)
      return
    }
    const prefix = `${ws}\0`
    for (const key of this.userInstallsByTenantCache.keys()) {
      if (key.startsWith(prefix)) this.userInstallsByTenantCache.delete(key)
    }
  }

  invalidateAllCaches(): void {
    this.invalidateTakedownCache()
    this.invalidatePublicReleasesCache()
    this.invalidateUserInstallsCache()
  }


  private parseManifestJson(raw: string): Record<string, unknown> {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      /* ignore malformed snapshot */
    }
    return {}
  }

  private cloneInstall(entry: UserPluginInstallInfo): UserPluginInstallInfo {
    return { ...entry, manifest: { ...entry.manifest } }
  }

  private cloneRelease(entry: PublicPluginReleaseInfo): PublicPluginReleaseInfo {
    return { ...entry, manifest: { ...entry.manifest } }
  }

  private mapPublicSubmission(row: PublicSubmissionRow) {
    let manifest: Record<string, unknown> = {}
    try {
      const parsed = JSON.parse(row.manifest_json)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) manifest = parsed as Record<string, unknown>
    } catch {
      /* ignore */
    }
    return {
      id: row.id,
      pluginId: row.plugin_id,
      versionHash: row.version_hash,
      versionLabel: row.version_label,
      workspaceId: row.workspace_id,
      submittedBy: row.submitted_by,
      submitterName: row.submitter_name,
      note: row.note,
      status: row.status as 'pending' | 'approved' | 'rejected' | 'revoked',
      promoteBuiltin: Number(row.promote_builtin) !== 0,
      reviewedBy: row.reviewed_by,
      reviewNote: row.review_note,
      manifest,
      createdAt: Number(row.created_at) || 0,
      reviewedAt: Number(row.reviewed_at) || 0,
    }
  }

  private mapPublicReleaseRow(row: {
    plugin_id: string
    version_hash: string
    version_label: string
    author_account_id: string
    author_name: string
    manifest_json: string
    approved_by: string
    approved_at: number
  }): PublicPluginReleaseInfo {
    return {
      pluginId: row.plugin_id,
      versionHash: row.version_hash,
      versionLabel: row.version_label,
      authorAccountId: row.author_account_id,
      authorName: row.author_name,
      manifest: this.parseManifestJson(row.manifest_json),
      approvedBy: row.approved_by,
      approvedAt: Number(row.approved_at) || 0,
    }
  }

  private async ensureTakedownCacheAsync(): Promise<Map<string, PluginTakedownInfo> | null> {
    if (this.takedownCache !== null) {
      this.takedownCacheHits += 1
      return this.takedownCache
    }
    this.takedownCacheMisses += 1
    try {
      const rows = await this.sql.query<{
        plugin_id: string
        reason: string
        by_account_id: string
        created_at: number
      }>('SELECT plugin_id, reason, by_account_id, created_at FROM plugin_takedowns')
      const map = new Map<string, PluginTakedownInfo>()
      for (const row of rows) {
        map.set(row.plugin_id, {
          pluginId: row.plugin_id,
          reason: row.reason,
          byAccountId: row.by_account_id,
          createdAt: Number(row.created_at) || 0,
        })
      }
      this.takedownCache = map
      return map
    } catch {
      return null
    }
  }

  async isPluginTakenDownAsync(pluginId: string): Promise<boolean> {
    const cleanId = pluginId.trim()
    if (!cleanId) return false
    const map = await this.ensureTakedownCacheAsync()
    return map ? map.has(cleanId) : false
  }

  private async ensureTenantUserInstallsAsync(
    accountId: string,
    workspaceId: string,
  ): Promise<Map<string, UserPluginInstallInfo> | null> {
    const cleanAcc = accountId.trim()
    const cleanWs = workspaceId.trim()
    if (!cleanAcc || !cleanWs) return null
    const key = `${cleanWs}\0${cleanAcc}`
    const cached = this.userInstallsByTenantCache.get(key)
    if (cached !== undefined) {
      this.userInstallsCacheHits += 1
      return cached
    }
    this.userInstallsCacheMisses += 1
    try {
      const rows = await this.sql.query<{
        plugin_id: string
        version_hash: string
        version_label: string
        manifest_json: string
        enabled: number
        installed_at: number
        updated_at: number
      }>(
        `SELECT plugin_id, version_hash, version_label, manifest_json, enabled, installed_at, updated_at
         FROM plugin_user_installs
         WHERE workspace_id = ? AND account_id = ?
         ORDER BY plugin_id`,
        [cleanWs, cleanAcc],
      )
      const map = new Map<string, UserPluginInstallInfo>()
      for (const row of rows) {
        map.set(row.plugin_id, {
          pluginId: row.plugin_id,
          versionHash: row.version_hash,
          versionLabel: row.version_label,
          manifest: this.parseManifestJson(row.manifest_json),
          enabled: Number(row.enabled) !== 0,
          installedAt: Number(row.installed_at) || 0,
          updatedAt: Number(row.updated_at) || 0,
        })
      }
      setBounded(this.userInstallsByTenantCache, key, map, HOT_CACHE_MAX_ENTRIES)
      return map
    } catch {
      return null
    }
  }

  async canAccessPluginAsync(accountId: string, workspaceId: string, pluginId: string): Promise<boolean> {
    const cleanId = pluginId.trim()
    if (!accountId || !workspaceId || !cleanId || !(await this.core.isMemberAsync(accountId, workspaceId))) {
      return false
    }
    if (await this.isPluginTakenDownAsync(cleanId)) return false
    const bundle = await this.activations.bundleForAsync({
      workspaceId,
      resourceKind: 'plugin',
      resourceId: cleanId,
      accountId,
    })
    if (bundle.personalRule) return bundle.personalRule.enabled
    const install = (await this.ensureTenantUserInstallsAsync(accountId, workspaceId))?.get(cleanId)
    return Boolean(install?.enabled)
  }

  hasPluginLoadAsync(accountId: string, workspaceId: string, pluginId: string): Promise<boolean> {
    return this.canAccessPluginAsync(accountId, workspaceId, pluginId)
  }

  async listUserPluginInstallsAsync(accountId: string, workspaceId: string): Promise<UserPluginInstallInfo[]> {
    if (!accountId || !workspaceId) return []
    const map = await this.ensureTenantUserInstallsAsync(accountId, workspaceId)
    if (!map) return []
    const out: UserPluginInstallInfo[] = []
    for (const entry of map.values()) {
      if (!(await this.isPluginTakenDownAsync(entry.pluginId))) {
        out.push(this.cloneInstall(entry))
      }
    }
    return out
  }

  async hasUserPluginInstallAsync(accountId: string, workspaceId: string, pluginId: string): Promise<boolean> {
    const cleanId = pluginId.trim()
    if (!accountId || !workspaceId || !cleanId) return false
    if (await this.isPluginTakenDownAsync(cleanId)) return false
    const map = await this.ensureTenantUserInstallsAsync(accountId, workspaceId)
    return Boolean(map?.has(cleanId))
  }

  async pinnedPluginVersionAsync(accountId: string, workspaceId: string, pluginId: string): Promise<string | null> {
    const cleanId = pluginId.trim()
    if (!accountId || !workspaceId || !cleanId) return null
    if (await this.isPluginTakenDownAsync(cleanId)) return null
    const install = (await this.ensureTenantUserInstallsAsync(accountId, workspaceId))?.get(cleanId)
    if (!install || !install.versionHash) return null
    return install.versionHash
  }

  async pluginLoadsForAsync(accountId: string, workspaceId: string): Promise<string[]> {
    if (!accountId || !workspaceId) return []
    const out = new Set<string>()
    for (const install of await this.listUserPluginInstallsAsync(accountId, workspaceId)) {
      if (install.enabled) out.add(install.pluginId)
      else out.delete(install.pluginId)
    }
    const bundles = await this.activations.bundlesForKindAsync({
      workspaceId,
      resourceKind: 'plugin',
      accountId,
    })
    for (const [pluginId, bundle] of bundles.entries()) {
      if (await this.isPluginTakenDownAsync(pluginId)) {
        out.delete(pluginId)
        continue
      }
      if (bundle.personalRule) {
        if (bundle.personalRule.enabled) out.add(pluginId)
        else out.delete(pluginId)
      }
    }
    return [...out].sort()
  }

  async forgetPluginLoadsAsync(pluginId: string, workspaceId?: string): Promise<void> {
    const cleanId = pluginId.trim()
    if (!cleanId) return
    const cleanWs = String(workspaceId ?? '').trim()
    if (cleanWs) {
      await this.activations.deleteResourceForWorkspaceAsync(cleanWs, 'plugin', cleanId)
    } else {
      await this.activations.deleteResourceAsync('plugin', cleanId)
    }
  }

  async setUserPluginInstallEnabledAsync(
    accountId: string,
    workspaceId: string,
    pluginId: string,
    enabled: boolean,
    now = Date.now(),
  ): Promise<void> {
    const cleanId = pluginId.trim()
    if (!accountId || !workspaceId || !cleanId) return
    try {
      await this.sql.execute(
        `UPDATE plugin_user_installs
         SET enabled = ?, updated_at = ?
         WHERE workspace_id = ? AND account_id = ? AND plugin_id = ?`,
        [enabled ? 1 : 0, now, workspaceId, accountId, cleanId],
      )
    } catch {
      /* ignore if table absent */
    }
    this.invalidateUserInstallsCache(workspaceId, accountId)
  }

  async setPluginLoadAsync(
    accountId: string,
    workspaceId: string,
    pluginId: string,
    loaded: boolean,
    now = Date.now(),
  ): Promise<void> {
    await this.core.requireMemberAsync(accountId, workspaceId)
    const cleanId = pluginId.trim()
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(cleanId)) throw new CollabError('插件 ID 不合法', 400)
    if (loaded && (await this.isPluginTakenDownAsync(cleanId))) {
      throw new CollabError('该插件已被超级管理员合规下架', 403)
    }
    await this.setUserPluginInstallEnabledAsync(accountId, workspaceId, cleanId, loaded, now)
    await this.activations.setRuleAsync({
      workspaceId,
      resourceKind: 'plugin',
      resourceId: cleanId,
      scopeKind: 'account',
      accountId,
      enabled: loaded,
      updatedBy: accountId,
      now,
    })
  }

  async setPluginTakedownAsync(
    pluginId: string,
    active: boolean,
    opts?: { reason?: string; byAccountId?: string; now?: number },
  ): Promise<void> {
    const cleanId = pluginId.trim()
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(cleanId)) throw new CollabError('插件 ID 不合法', 400)
    const now = opts?.now ?? Date.now()
    const by = String(opts?.byAccountId ?? '').trim()
    const reason = String(opts?.reason ?? '').trim()
    await this.sql.transaction(async (tx) => {
      if (active) {
        await tx.execute(
          `INSERT INTO plugin_takedowns (plugin_id, reason, by_account_id, created_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(plugin_id) DO UPDATE SET
             reason = excluded.reason,
             by_account_id = excluded.by_account_id,
             created_at = excluded.created_at`,
          [cleanId, reason, by, now],
        )
        try {
          await tx.execute('UPDATE plugin_user_installs SET enabled = 0, updated_at = ? WHERE plugin_id = ?', [
            now,
            cleanId,
          ])
        } catch {
          /* table may not exist in older isolated test db */
        }
        await tx.execute(`DELETE FROM resource_activations WHERE resource_kind = 'plugin' AND resource_id = ?`, [
          cleanId,
        ])
      } else {
        await tx.execute('DELETE FROM plugin_takedowns WHERE plugin_id = ?', [cleanId])
      }
    })
    if (active) {
      this.invalidateUserInstallsCache()
    }
    if (this.takedownCache !== null) {
      if (active) {
        this.takedownCache.set(cleanId, {
          pluginId: cleanId,
          reason,
          byAccountId: by,
          createdAt: now,
        })
      } else {
        this.takedownCache.delete(cleanId)
      }
    }
  }

  async ensurePluginOwnerAssignmentsAsync(pluginId: string, now = Date.now()): Promise<number> {
    const existing = await this.sql.queryOne<{ ok?: number }>(
      'SELECT 1 AS ok FROM plugin_assignments WHERE plugin_id = ? LIMIT 1',
      [pluginId],
    )
    if (existing) return 0
    const inserted = await this.sql.execute(
      `INSERT INTO plugin_assignments
        (workspace_id, plugin_id, plugin_version, subject_type, subject_id, created_by, created_at)
       SELECT w.id, ?, '', 'account', w.owner_id, w.owner_id, ?
       FROM workspaces w
       ON CONFLICT DO NOTHING`,
      [pluginId, now],
    )
    return Number(inserted.changes)
  }

  private async ensurePublicReleasesLoadedAsync(): Promise<boolean> {
    if (this.publicReleasesByPlugin !== null) return true
    this.publicReleasesCacheMisses += 1
    try {
      const rows = await this.sql.query<{
        plugin_id: string
        version_hash: string
        version_label: string
        author_account_id: string
        author_name: string
        manifest_json: string
        approved_by: string
        approved_at: number
      }>(
        `SELECT plugin_id, version_hash, version_label, author_account_id, author_name, manifest_json, approved_by, approved_at
         FROM plugin_public_releases
         ORDER BY approved_at DESC
         LIMIT ?`,
        [HOT_CACHE_MAX_ENTRIES + 1],
      )
      if (rows.length <= HOT_CACHE_MAX_ENTRIES) {
        const byPlugin = new Map<string, PublicPluginReleaseInfo[]>()
        const all: PublicPluginReleaseInfo[] = []
        for (const row of rows) {
          const item = this.mapPublicReleaseRow(row)
          all.push(item)
          let list = byPlugin.get(item.pluginId)
          if (!list) {
            list = []
            byPlugin.set(item.pluginId, list)
          }
          list.push(item)
        }
        this.publicReleasesByPlugin = byPlugin
        this.publicReleasesAll = all
        this.publicReleasesComplete = true
      } else {
        this.publicReleasesByPlugin = new Map()
        this.publicReleasesAll = null
        this.publicReleasesComplete = false
      }
      return true
    } catch {
      return false
    }
  }

  private async getRawPublicReleasesForPluginAsync(cleanId: string): Promise<PublicPluginReleaseInfo[]> {
    const wasLoaded = this.publicReleasesByPlugin !== null
    if (!(await this.ensurePublicReleasesLoadedAsync())) return []
    if (this.publicReleasesComplete) {
      if (wasLoaded) this.publicReleasesCacheHits += 1
      return this.publicReleasesByPlugin!.get(cleanId) ?? []
    }
    const fallbackHit = this.publicReleasesPerPluginFallback.get(cleanId)
    if (fallbackHit !== undefined) {
      this.publicReleasesCacheHits += 1
      return fallbackHit
    }
    if (wasLoaded) this.publicReleasesCacheMisses += 1
    try {
      const rows = await this.sql.query<{
        plugin_id: string
        version_hash: string
        version_label: string
        author_account_id: string
        author_name: string
        manifest_json: string
        approved_by: string
        approved_at: number
      }>(
        `SELECT plugin_id, version_hash, version_label, author_account_id, author_name, manifest_json, approved_by, approved_at
         FROM plugin_public_releases WHERE plugin_id = ? ORDER BY approved_at DESC`,
        [cleanId],
      )
      const list = rows.map((row) => this.mapPublicReleaseRow(row))
      setBounded(this.publicReleasesPerPluginFallback, cleanId, list, HOT_CACHE_MAX_ENTRIES)
      return list
    } catch {
      return []
    }
  }

  async isPublicPluginAsync(pluginId: string): Promise<boolean> {
    const cleanId = pluginId.trim()
    if (!cleanId || (await this.isPluginTakenDownAsync(cleanId))) return false
    return (await this.getRawPublicReleasesForPluginAsync(cleanId)).length > 0
  }

  async removeUserPluginInstallAsync(accountId: string, workspaceId: string, pluginId: string): Promise<void> {
    await this.core.requireMemberAsync(accountId, workspaceId)
    const cleanId = pluginId.trim()
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(cleanId)) throw new CollabError('插件 ID 不合法', 400)
    try {
      await this.sql.execute(
        'DELETE FROM plugin_user_installs WHERE workspace_id = ? AND account_id = ? AND plugin_id = ?',
        [workspaceId, accountId, cleanId],
      )
    } catch {
      /* ignore */
    }
    this.invalidateUserInstallsCache(workspaceId, accountId)
  }

  async getPluginTakedownAsync(pluginId: string): Promise<PluginTakedownInfo | null> {
    const cleanId = pluginId.trim()
    if (!cleanId) return null
    const map = await this.ensureTakedownCacheAsync()
    const entry = map?.get(cleanId)
    return entry ? { ...entry } : null
  }

  async getUserPluginInstallAsync(
    accountId: string,
    workspaceId: string,
    pluginId: string,
  ): Promise<UserPluginInstallInfo | null> {
    const cleanId = pluginId.trim()
    if (!accountId || !workspaceId || !cleanId) return null
    const map = await this.ensureTenantUserInstallsAsync(accountId, workspaceId)
    const entry = map?.get(cleanId)
    return entry ? this.cloneInstall(entry) : null
  }

  async setUserPluginInstallAsync(
    accountId: string,
    workspaceId: string,
    pluginId: string,
    input: {
      versionHash: string
      versionLabel?: string
      manifest?: unknown
      enabled?: boolean
    },
    now = Date.now(),
  ): Promise<void> {
    await this.core.requireMemberAsync(accountId, workspaceId)
    const cleanId = pluginId.trim()
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(cleanId)) throw new CollabError('插件 ID 不合法', 400)
    const hash = String(input.versionHash ?? '').trim()
    if (!hash) throw new CollabError('插件版本哈希不能为空', 400)
    const label = String(input.versionLabel ?? '').trim()
    const enabled = input.enabled !== false ? 1 : 0
    await this.sql.execute(
      `INSERT INTO plugin_user_installs
        (workspace_id, account_id, plugin_id, version_hash, version_label, manifest_json, enabled, installed_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, account_id, plugin_id) DO UPDATE SET
         version_hash = excluded.version_hash,
         version_label = excluded.version_label,
         manifest_json = excluded.manifest_json,
         enabled = excluded.enabled,
         updated_at = excluded.updated_at`,
      [workspaceId, accountId, cleanId, hash, label, JSON.stringify(input.manifest ?? {}), enabled, now, now],
    )
    this.invalidateUserInstallsCache(workspaceId, accountId)
  }

  async hasAnyUserPluginInstallAsync(pluginId: string, onlyEnabled = false): Promise<boolean> {
    const cleanId = pluginId.trim()
    if (!cleanId || (await this.isPluginTakenDownAsync(cleanId))) return false
    try {
      const sql = onlyEnabled
        ? 'SELECT 1 AS ok FROM plugin_user_installs WHERE plugin_id = ? AND enabled = 1 LIMIT 1'
        : 'SELECT 1 AS ok FROM plugin_user_installs WHERE plugin_id = ? LIMIT 1'
      const row = await this.sql.queryOne<{ ok?: number }>(sql, [cleanId])
      return Boolean(row)
    } catch {
      return false
    }
  }

  async anyActiveUserPluginVersionAsync(pluginId: string): Promise<string | null> {
    const cleanId = pluginId.trim()
    if (!cleanId || (await this.isPluginTakenDownAsync(cleanId))) return null
    try {
      const row = await this.sql.queryOne<{ version_hash?: string }>(
        `SELECT version_hash FROM plugin_user_installs
         WHERE plugin_id = ? AND enabled = 1
         ORDER BY updated_at DESC LIMIT 1`,
        [cleanId],
      )
      return row?.version_hash || null
    } catch {
      return null
    }
  }

  async submitPublicPluginAsync(
    input: {
      pluginId: string
      versionHash: string
      versionLabel?: string
      workspaceId?: string
      submittedBy: string
      note?: string
      manifest?: unknown
    },
    now = Date.now(),
  ) {
    const pluginId = input.pluginId.trim()
    const versionHash = input.versionHash.trim().toLowerCase()
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(pluginId)) throw new CollabError('插件 ID 不合法', 400)
    if (!/^[0-9a-f]{6,64}$/.test(versionHash)) throw new CollabError('插件版本哈希不合法', 400)
    if (await this.isPluginTakenDownAsync(pluginId)) {
      throw new CollabError('该插件已被合规下架，无法提交公开审核', 403)
    }
    if (await this.isPublicPluginReleaseAsync(pluginId, versionHash)) {
      throw new CollabError('该版本已审核通过并公开，无需重复提交', 409)
    }
    const acc = await this.sql.queryOne<{ name?: string; email?: string }>(
      'SELECT name, email FROM accounts WHERE id = ?',
      [input.submittedBy],
    )
    const submitterName = String(acc?.name || acc?.email || input.submittedBy).trim()
    const note = String(input.note ?? '').trim()
    const existingPending = await this.sql.queryOne<{ id?: string }>(
      `SELECT id FROM plugin_public_submissions
       WHERE plugin_id = ? AND version_hash = ? AND status = 'pending'
       LIMIT 1`,
      [pluginId, versionHash],
    )
    if (existingPending?.id) {
      await this.sql.execute(
        `UPDATE plugin_public_submissions
         SET note = ?, version_label = ?, manifest_json = ?, created_at = ?
         WHERE id = ?`,
        [
          note,
          String(input.versionLabel ?? '').trim(),
          JSON.stringify(input.manifest ?? {}),
          now,
          existingPending.id,
        ],
      )
      return (await this.getPublicPluginSubmissionAsync(existingPending.id))!
    }
    const subId = id('psub')
    await this.sql.execute(
      `INSERT INTO plugin_public_submissions
        (id, plugin_id, version_hash, version_label, workspace_id, submitted_by, submitter_name,
         note, status, promote_builtin, reviewed_by, review_note, manifest_json, created_at, reviewed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, '', '', ?, ?, 0)`,
      [
        subId,
        pluginId,
        versionHash,
        String(input.versionLabel ?? '').trim(),
        String(input.workspaceId ?? '').trim(),
        input.submittedBy,
        submitterName,
        note,
        JSON.stringify(input.manifest ?? {}),
        now,
      ],
    )
    return (await this.getPublicPluginSubmissionAsync(subId))!
  }

  async getPublicPluginSubmissionAsync(submissionId: string) {
    if (!submissionId) return null
    try {
      const row = await this.sql.queryOne<PublicSubmissionRow>(
        'SELECT * FROM plugin_public_submissions WHERE id = ?',
        [submissionId],
      )
      return row ? this.mapPublicSubmission(row) : null
    } catch {
      return null
    }
  }

  async listPublicPluginSubmissionsAsync(opts?: { status?: string; pluginId?: string; submittedBy?: string }) {
    try {
      const conds: string[] = []
      const params: unknown[] = []
      if (opts?.status) {
        conds.push('status = ?')
        params.push(opts.status)
      }
      if (opts?.pluginId) {
        conds.push('plugin_id = ?')
        params.push(opts.pluginId)
      }
      if (opts?.submittedBy) {
        conds.push('submitted_by = ?')
        params.push(opts.submittedBy)
      }
      const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
      const rows = await this.sql.query<PublicSubmissionRow>(
        `SELECT * FROM plugin_public_submissions ${where} ORDER BY created_at DESC LIMIT 200`,
        params,
      )
      return rows.map((row) => this.mapPublicSubmission(row))
    } catch {
      return []
    }
  }

  async reviewPublicPluginSubmissionAsync(
    submissionId: string,
    decision: {
      approve: boolean
      promoteBuiltin?: boolean
      reviewNote?: string
      reviewerId: string
    },
    now = Date.now(),
  ) {
    const sub = await this.getPublicPluginSubmissionAsync(submissionId)
    if (!sub) throw new CollabError('未找到对应的插件投稿单', 404)
    const reviewerId = String(decision.reviewerId ?? '').trim()
    const reviewNote = String(decision.reviewNote ?? '').trim()
    const promoteBuiltin = Boolean(decision.approve && decision.promoteBuiltin)
    const nextStatus = decision.approve ? 'approved' : 'rejected'
    await this.sql.transaction(async (tx) => {
      await tx.execute(
        `UPDATE plugin_public_submissions
         SET status = ?, promote_builtin = ?, reviewed_by = ?, review_note = ?, reviewed_at = ?
         WHERE id = ?`,
        [nextStatus, promoteBuiltin ? 1 : 0, reviewerId, reviewNote, now, sub.id],
      )
      if (decision.approve) {
        await tx.execute(
          `INSERT INTO plugin_public_releases
            (plugin_id, version_hash, version_label, author_account_id, author_name, manifest_json, approved_by, approved_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(plugin_id, version_hash) DO UPDATE SET
             version_label = excluded.version_label,
             author_account_id = excluded.author_account_id,
             author_name = excluded.author_name,
             manifest_json = excluded.manifest_json,
             approved_by = excluded.approved_by,
             approved_at = excluded.approved_at`,
          [
            sub.pluginId,
            sub.versionHash,
            sub.versionLabel,
            sub.submittedBy,
            sub.submitterName,
            JSON.stringify(sub.manifest ?? {}),
            reviewerId,
            now,
          ],
        )
      }
    })
    if (decision.approve) {
      this.invalidatePublicReleasesCache()
    }
    return (await this.getPublicPluginSubmissionAsync(sub.id))!
  }

  async listPublicPluginReleasesAsync(
    pluginId?: string,
    opts?: { includeTakenDown?: boolean },
  ): Promise<PublicPluginReleaseInfo[]> {
    const includeTakenDown = opts?.includeTakenDown === true
    if (pluginId !== undefined) {
      const cleanId = pluginId.trim()
      if (!cleanId || (!includeTakenDown && (await this.isPluginTakenDownAsync(cleanId)))) return []
      return (await this.getRawPublicReleasesForPluginAsync(cleanId)).map((item) => this.cloneRelease(item))
    }
    const wasLoaded = this.publicReleasesByPlugin !== null
    if ((await this.ensurePublicReleasesLoadedAsync()) && this.publicReleasesComplete && this.publicReleasesAll) {
      if (wasLoaded) this.publicReleasesCacheHits += 1
      const takedowns = includeTakenDown ? null : await this.ensureTakedownCacheAsync()
      const items = includeTakenDown
        ? this.publicReleasesAll
        : this.publicReleasesAll.filter((item) => !takedowns?.has(item.pluginId))
      return items.map((item) => this.cloneRelease(item))
    }
    if (wasLoaded) this.publicReleasesCacheMisses += 1
    try {
      const rows = await this.sql.query<{
        plugin_id: string
        version_hash: string
        version_label: string
        author_account_id: string
        author_name: string
        manifest_json: string
        approved_by: string
        approved_at: number
      }>(
        `SELECT plugin_id, version_hash, version_label, author_account_id, author_name, manifest_json, approved_by, approved_at
         FROM plugin_public_releases ORDER BY approved_at DESC`,
      )
      const takedowns = includeTakenDown ? null : await this.ensureTakedownCacheAsync()
      const filtered = includeTakenDown ? rows : rows.filter((row) => !takedowns?.has(row.plugin_id))
      return filtered.map((row) => this.mapPublicReleaseRow(row))
    } catch {
      return []
    }
  }

  async isPublicPluginReleaseAsync(pluginId: string, versionHash: string): Promise<boolean> {
    const cleanId = pluginId.trim()
    const hash = versionHash.trim().toLowerCase()
    if (!cleanId || !hash || (await this.isPluginTakenDownAsync(cleanId))) return false
    return (await this.getRawPublicReleasesForPluginAsync(cleanId)).some(
      (item) => item.versionHash.toLowerCase() === hash,
    )
  }

  async revokePublicPluginAsync(pluginId: string, versionHash?: string, actorId = '', now = Date.now()): Promise<void> {
    const cleanId = pluginId.trim()
    const hash = String(versionHash ?? '').trim().toLowerCase()
    if (!cleanId) return
    await this.sql.transaction(async (tx) => {
      if (hash) {
        await tx.execute('DELETE FROM plugin_public_releases WHERE plugin_id = ? AND version_hash = ?', [cleanId, hash])
        await tx.execute(
          `UPDATE plugin_public_submissions
           SET status = 'revoked', reviewed_by = ?, reviewed_at = ?
           WHERE plugin_id = ? AND version_hash = ? AND status = 'approved'`,
          [actorId, now, cleanId, hash],
        )
      } else {
        await tx.execute('DELETE FROM plugin_public_releases WHERE plugin_id = ?', [cleanId])
        await tx.execute(
          `UPDATE plugin_public_submissions
           SET status = 'revoked', reviewed_by = ?, reviewed_at = ?
           WHERE plugin_id = ? AND status = 'approved'`,
          [actorId, now, cleanId],
        )
      }
    })
    this.invalidatePublicReleasesCache()
  }

  async loadedPluginIdsAsync(): Promise<string[]> {
    const out = new Set<string>()
    try {
      const installRows = await this.sql.query<{ plugin_id: string }>(
        'SELECT DISTINCT plugin_id FROM plugin_user_installs WHERE enabled = 1',
      )
      for (const r of installRows) out.add(r.plugin_id)
    } catch {
      /* table not yet migrated in isolated test db */
    }
    try {
      const personalRows = await this.sql.query<{ resource_id: string }>(
        `SELECT DISTINCT resource_id FROM resource_activations
         WHERE resource_kind = 'plugin' AND scope_kind = 'account' AND enabled = 1`,
      )
      for (const r of personalRows) out.add(r.resource_id)
    } catch {
      /* table not yet migrated in isolated test db */
    }
    const takedowns = await this.ensureTakedownCacheAsync()
    return [...out].filter((pid) => !takedowns?.has(pid)).sort()
  }

  async removePluginPackageAsync(_actorId: string, pluginId: string, workspaceId?: string): Promise<void> {
    const cleanWs = String(workspaceId ?? '').trim()
    await this.sql.transaction(async (tx) => {
      if (cleanWs) {
        await tx.execute('DELETE FROM plugin_assignments WHERE workspace_id = ? AND plugin_id = ?', [cleanWs, pluginId])
        await tx.execute('DELETE FROM plugin_workspace_config WHERE workspace_id = ? AND plugin_id = ?', [cleanWs, pluginId])
        await tx.execute('DELETE FROM plugin_account_config WHERE workspace_id = ? AND plugin_id = ?', [cleanWs, pluginId])
      } else {
        await tx.execute('DELETE FROM plugin_assignments WHERE plugin_id = ?', [pluginId])
        await tx.execute('DELETE FROM plugin_workspace_config WHERE plugin_id = ?', [pluginId])
        await tx.execute('DELETE FROM plugin_account_config WHERE plugin_id = ?', [pluginId])
      }
    })
  }
}
