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

  private get db() {
    return this.core.db
  }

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

  private ensureTakedownCache(): Map<string, PluginTakedownInfo> | null {
    if (this.takedownCache !== null) {
      this.takedownCacheHits += 1
      return this.takedownCache
    }
    this.takedownCacheMisses += 1
    try {
      const rows = this.db
        .prepare('SELECT plugin_id, reason, by_account_id, created_at FROM plugin_takedowns')
        .all() as Array<{ plugin_id: string; reason: string; by_account_id: string; created_at: number }>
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

  isPluginTakenDown(pluginId: string): boolean {
    const cleanId = pluginId.trim()
    if (!cleanId) return false
    const map = this.ensureTakedownCache()
    return map ? map.has(cleanId) : false
  }

  getPluginTakedown(pluginId: string): PluginTakedownInfo | null {
    const cleanId = pluginId.trim()
    if (!cleanId) return null
    const map = this.ensureTakedownCache()
    const entry = map?.get(cleanId)
    return entry ? { ...entry } : null
  }

  setPluginTakedown(
    pluginId: string,
    active: boolean,
    opts?: { reason?: string; byAccountId?: string; now?: number },
  ) {
    const cleanId = pluginId.trim()
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(cleanId)) throw new CollabError('插件 ID 不合法', 400)
    const now = opts?.now ?? Date.now()
    const by = String(opts?.byAccountId ?? '').trim()
    const reason = String(opts?.reason ?? '').trim()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (active) {
        this.db
          .prepare(
            `INSERT INTO plugin_takedowns (plugin_id, reason, by_account_id, created_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(plugin_id) DO UPDATE SET
               reason = excluded.reason,
               by_account_id = excluded.by_account_id,
               created_at = excluded.created_at`,
          )
          .run(cleanId, reason, by, now)
        try {
          this.db.prepare('UPDATE plugin_user_installs SET enabled = 0, updated_at = ? WHERE plugin_id = ?').run(now, cleanId)
        } catch {
          /* table may not exist in older isolated test db */
        }
        this.core.activations.deleteResource('plugin', cleanId)
      } else {
        this.db.prepare('DELETE FROM plugin_takedowns WHERE plugin_id = ?').run(cleanId)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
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

  private ensureTenantUserInstalls(
    accountId: string,
    workspaceId: string,
  ): Map<string, UserPluginInstallInfo> | null {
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
      const rows = this.db
        .prepare(
          `SELECT plugin_id, version_hash, version_label, manifest_json, enabled, installed_at, updated_at
           FROM plugin_user_installs
           WHERE workspace_id = ? AND account_id = ?
           ORDER BY plugin_id`,
        )
        .all(cleanWs, cleanAcc) as Array<{
        plugin_id: string
        version_hash: string
        version_label: string
        manifest_json: string
        enabled: number
        installed_at: number
        updated_at: number
      }>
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

  getUserPluginInstall(
    accountId: string,
    workspaceId: string,
    pluginId: string,
  ): UserPluginInstallInfo | null {
    const cleanId = pluginId.trim()
    if (!accountId || !workspaceId || !cleanId) return null
    const map = this.ensureTenantUserInstalls(accountId, workspaceId)
    const entry = map?.get(cleanId)
    return entry ? this.cloneInstall(entry) : null
  }

  listUserPluginInstalls(accountId: string, workspaceId: string): UserPluginInstallInfo[] {
    if (!accountId || !workspaceId) return []
    const map = this.ensureTenantUserInstalls(accountId, workspaceId)
    if (!map) return []
    const out: UserPluginInstallInfo[] = []
    for (const entry of map.values()) {
      if (!this.isPluginTakenDown(entry.pluginId)) {
        out.push(this.cloneInstall(entry))
      }
    }
    return out
  }

  hasUserPluginInstall(accountId: string, workspaceId: string, pluginId: string): boolean {
    const cleanId = pluginId.trim()
    if (!accountId || !workspaceId || !cleanId) return false
    if (this.isPluginTakenDown(cleanId)) return false
    const map = this.ensureTenantUserInstalls(accountId, workspaceId)
    return Boolean(map?.has(cleanId))
  }

  pinnedPluginVersion(accountId: string, workspaceId: string, pluginId: string): string | null {
    const cleanId = pluginId.trim()
    if (!accountId || !workspaceId || !cleanId) return null
    if (this.isPluginTakenDown(cleanId)) return null
    const install = this.ensureTenantUserInstalls(accountId, workspaceId)?.get(cleanId)
    if (!install || !install.versionHash) return null
    return install.versionHash
  }

  setUserPluginInstall(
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
  ) {
    this.core.requireMember(accountId, workspaceId)
    const cleanId = pluginId.trim()
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(cleanId)) throw new CollabError('插件 ID 不合法', 400)
    const hash = String(input.versionHash ?? '').trim()
    if (!hash) throw new CollabError('插件版本哈希不能为空', 400)
    const label = String(input.versionLabel ?? '').trim()
    const enabled = input.enabled !== false ? 1 : 0
    this.db
      .prepare(
        `INSERT INTO plugin_user_installs
          (workspace_id, account_id, plugin_id, version_hash, version_label, manifest_json, enabled, installed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, account_id, plugin_id) DO UPDATE SET
           version_hash = excluded.version_hash,
           version_label = excluded.version_label,
           manifest_json = excluded.manifest_json,
           enabled = excluded.enabled,
           updated_at = excluded.updated_at`,
      )
      .run(workspaceId, accountId, cleanId, hash, label, JSON.stringify(input.manifest ?? {}), enabled, now, now)
    this.invalidateUserInstallsCache(workspaceId, accountId)
  }

  setUserPluginInstallEnabled(
    accountId: string,
    workspaceId: string,
    pluginId: string,
    enabled: boolean,
    now = Date.now(),
  ) {
    const cleanId = pluginId.trim()
    if (!accountId || !workspaceId || !cleanId) return
    try {
      this.db
        .prepare(
          `UPDATE plugin_user_installs
           SET enabled = ?, updated_at = ?
           WHERE workspace_id = ? AND account_id = ? AND plugin_id = ?`,
        )
        .run(enabled ? 1 : 0, now, workspaceId, accountId, cleanId)
    } catch {
      /* ignore if table absent */
    }
    this.invalidateUserInstallsCache(workspaceId, accountId)
  }

  removeUserPluginInstall(accountId: string, workspaceId: string, pluginId: string) {
    this.core.requireMember(accountId, workspaceId)
    const cleanId = pluginId.trim()
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(cleanId)) throw new CollabError('插件 ID 不合法', 400)
    try {
      this.db
        .prepare('DELETE FROM plugin_user_installs WHERE workspace_id = ? AND account_id = ? AND plugin_id = ?')
        .run(workspaceId, accountId, cleanId)
    } catch {
      /* ignore */
    }
    this.invalidateUserInstallsCache(workspaceId, accountId)
    this.setPluginLoad(accountId, workspaceId, cleanId, false)
  }

  hasAnyUserPluginInstall(pluginId: string, onlyEnabled = false): boolean {
    const cleanId = pluginId.trim()
    if (!cleanId || this.isPluginTakenDown(cleanId)) return false
    try {
      const sql = onlyEnabled
        ? 'SELECT 1 AS ok FROM plugin_user_installs WHERE plugin_id = ? AND enabled = 1 LIMIT 1'
        : 'SELECT 1 AS ok FROM plugin_user_installs WHERE plugin_id = ? LIMIT 1'
      const row = this.db.prepare(sql).get(cleanId) as { ok?: number } | undefined
      return Boolean(row)
    } catch {
      return false
    }
  }

  anyActiveUserPluginVersion(pluginId: string): string | null {
    const cleanId = pluginId.trim()
    if (!cleanId || this.isPluginTakenDown(cleanId)) return null
    try {
      const row = this.db
        .prepare(
          `SELECT version_hash FROM plugin_user_installs
           WHERE plugin_id = ? AND enabled = 1
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(cleanId) as { version_hash?: string } | undefined
      return row?.version_hash || null
    } catch {
      return null
    }
  }

  submitPublicPlugin(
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
    if (this.isPluginTakenDown(pluginId)) throw new CollabError('该插件已被合规下架，无法提交公开审核', 403)
    if (this.isPublicPluginRelease(pluginId, versionHash)) {
      throw new CollabError('该版本已审核通过并公开，无需重复提交', 409)
    }
    const acc = this.db
      .prepare('SELECT name, email FROM accounts WHERE id = ?')
      .get(input.submittedBy) as { name?: string; email?: string } | undefined
    const submitterName = String(acc?.name || acc?.email || input.submittedBy).trim()
    const note = String(input.note ?? '').trim()
    const existingPending = this.db
      .prepare(
        `SELECT id FROM plugin_public_submissions
         WHERE plugin_id = ? AND version_hash = ? AND status = 'pending'
         LIMIT 1`,
      )
      .get(pluginId, versionHash) as { id?: string } | undefined
    if (existingPending?.id) {
      this.db
        .prepare(
          `UPDATE plugin_public_submissions
           SET note = ?, version_label = ?, manifest_json = ?, created_at = ?
           WHERE id = ?`,
        )
        .run(
          note,
          String(input.versionLabel ?? '').trim(),
          JSON.stringify(input.manifest ?? {}),
          now,
          existingPending.id,
        )
      return this.getPublicPluginSubmission(existingPending.id)!
    }
    const subId = id('psub')
    this.db
      .prepare(
        `INSERT INTO plugin_public_submissions
          (id, plugin_id, version_hash, version_label, workspace_id, submitted_by, submitter_name,
           note, status, promote_builtin, reviewed_by, review_note, manifest_json, created_at, reviewed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, '', '', ?, ?, 0)`,
      )
      .run(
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
      )
    return this.getPublicPluginSubmission(subId)!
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

  getPublicPluginSubmission(submissionId: string) {
    if (!submissionId) return null
    try {
      const row = this.db
        .prepare('SELECT * FROM plugin_public_submissions WHERE id = ?')
        .get(submissionId) as PublicSubmissionRow | undefined
      return row ? this.mapPublicSubmission(row) : null
    } catch {
      return null
    }
  }

  listPublicPluginSubmissions(opts?: { status?: string; pluginId?: string; submittedBy?: string }) {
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
      const rows = this.db
        .prepare(`SELECT * FROM plugin_public_submissions ${where} ORDER BY created_at DESC LIMIT 200`)
        .all(...(params as string[])) as PublicSubmissionRow[]
      return rows.map((row) => this.mapPublicSubmission(row))
    } catch {
      return []
    }
  }

  reviewPublicPluginSubmission(
    submissionId: string,
    decision: {
      approve: boolean
      promoteBuiltin?: boolean
      reviewNote?: string
      reviewerId: string
    },
    now = Date.now(),
  ) {
    const sub = this.getPublicPluginSubmission(submissionId)
    if (!sub) throw new CollabError('未找到对应的插件投稿单', 404)
    const reviewerId = String(decision.reviewerId ?? '').trim()
    const reviewNote = String(decision.reviewNote ?? '').trim()
    const promoteBuiltin = Boolean(decision.approve && decision.promoteBuiltin)
    const nextStatus = decision.approve ? 'approved' : 'rejected'
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          `UPDATE plugin_public_submissions
           SET status = ?, promote_builtin = ?, reviewed_by = ?, review_note = ?, reviewed_at = ?
           WHERE id = ?`,
        )
        .run(nextStatus, promoteBuiltin ? 1 : 0, reviewerId, reviewNote, now, sub.id)
      if (decision.approve) {
        this.db
          .prepare(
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
          )
          .run(
            sub.pluginId,
            sub.versionHash,
            sub.versionLabel,
            sub.submittedBy,
            sub.submitterName,
            JSON.stringify(sub.manifest ?? {}),
            reviewerId,
            now,
          )
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    if (decision.approve) {
      this.invalidatePublicReleasesCache()
    }
    return this.getPublicPluginSubmission(sub.id)!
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

  private ensurePublicReleasesLoaded(): boolean {
    if (this.publicReleasesByPlugin !== null) {
      return true
    }
    this.publicReleasesCacheMisses += 1
    try {
      const rows = this.db
        .prepare(
          `SELECT plugin_id, version_hash, version_label, author_account_id, author_name, manifest_json, approved_by, approved_at
           FROM plugin_public_releases
           ORDER BY approved_at DESC
           LIMIT ?`,
        )
        .all(HOT_CACHE_MAX_ENTRIES + 1) as Array<{
        plugin_id: string
        version_hash: string
        version_label: string
        author_account_id: string
        author_name: string
        manifest_json: string
        approved_by: string
        approved_at: number
      }>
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

  private getRawPublicReleasesForPlugin(cleanId: string): PublicPluginReleaseInfo[] {
    const wasLoaded = this.publicReleasesByPlugin !== null
    if (!this.ensurePublicReleasesLoaded()) return []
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
      const rows = this.db
        .prepare(
          `SELECT plugin_id, version_hash, version_label, author_account_id, author_name, manifest_json, approved_by, approved_at
           FROM plugin_public_releases WHERE plugin_id = ? ORDER BY approved_at DESC`,
        )
        .all(cleanId) as Array<{
        plugin_id: string
        version_hash: string
        version_label: string
        author_account_id: string
        author_name: string
        manifest_json: string
        approved_by: string
        approved_at: number
      }>
      const list = rows.map((row) => this.mapPublicReleaseRow(row))
      setBounded(this.publicReleasesPerPluginFallback, cleanId, list, HOT_CACHE_MAX_ENTRIES)
      return list
    } catch {
      return []
    }
  }

  listPublicPluginReleases(
    pluginId?: string,
    opts?: { includeTakenDown?: boolean },
  ): PublicPluginReleaseInfo[] {
    const includeTakenDown = opts?.includeTakenDown === true
    if (pluginId !== undefined) {
      const cleanId = pluginId.trim()
      if (!cleanId || (!includeTakenDown && this.isPluginTakenDown(cleanId))) return []
      return this.getRawPublicReleasesForPlugin(cleanId).map((item) => this.cloneRelease(item))
    }
    const wasLoaded = this.publicReleasesByPlugin !== null
    if (this.ensurePublicReleasesLoaded() && this.publicReleasesComplete && this.publicReleasesAll) {
      if (wasLoaded) this.publicReleasesCacheHits += 1
      const items = includeTakenDown
        ? this.publicReleasesAll
        : this.publicReleasesAll.filter((item) => !this.isPluginTakenDown(item.pluginId))
      return items.map((item) => this.cloneRelease(item))
    }
    if (wasLoaded) this.publicReleasesCacheMisses += 1
    try {
      const rows = this.db
        .prepare(
          `SELECT plugin_id, version_hash, version_label, author_account_id, author_name, manifest_json, approved_by, approved_at
           FROM plugin_public_releases ORDER BY approved_at DESC`,
        )
        .all() as Array<{
        plugin_id: string
        version_hash: string
        version_label: string
        author_account_id: string
        author_name: string
        manifest_json: string
        approved_by: string
        approved_at: number
      }>
      const filtered = includeTakenDown ? rows : rows.filter((row) => !this.isPluginTakenDown(row.plugin_id))
      return filtered.map((row) => this.mapPublicReleaseRow(row))
    } catch {
      return []
    }
  }

  isPublicPlugin(pluginId: string): boolean {
    const cleanId = pluginId.trim()
    if (!cleanId || this.isPluginTakenDown(cleanId)) return false
    return this.getRawPublicReleasesForPlugin(cleanId).length > 0
  }

  isPublicPluginRelease(pluginId: string, versionHash: string): boolean {
    const cleanId = pluginId.trim()
    const hash = versionHash.trim().toLowerCase()
    if (!cleanId || !hash || this.isPluginTakenDown(cleanId)) return false
    return this.getRawPublicReleasesForPlugin(cleanId).some((item) => item.versionHash.toLowerCase() === hash)
  }

  revokePublicPlugin(pluginId: string, versionHash?: string, actorId = '', now = Date.now()) {
    const cleanId = pluginId.trim()
    const hash = String(versionHash ?? '').trim().toLowerCase()
    if (!cleanId) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (hash) {
        this.db.prepare('DELETE FROM plugin_public_releases WHERE plugin_id = ? AND version_hash = ?').run(cleanId, hash)
        this.db
          .prepare(
            `UPDATE plugin_public_submissions
             SET status = 'revoked', reviewed_by = ?, reviewed_at = ?
             WHERE plugin_id = ? AND version_hash = ? AND status = 'approved'`,
          )
          .run(actorId, now, cleanId, hash)
      } else {
        this.db.prepare('DELETE FROM plugin_public_releases WHERE plugin_id = ?').run(cleanId)
        this.db
          .prepare(
            `UPDATE plugin_public_submissions
             SET status = 'revoked', reviewed_by = ?, reviewed_at = ?
             WHERE plugin_id = ? AND status = 'approved'`,
          )
          .run(actorId, now, cleanId)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.invalidatePublicReleasesCache()
  }

  canAccessPlugin(accountId: string, workspaceId: string, pluginId: string) {
    const cleanId = pluginId.trim()
    if (!accountId || !workspaceId || !cleanId || !this.core.isMember(accountId, workspaceId)) return false
    if (this.isPluginTakenDown(cleanId)) return false
    const bundle = this.core.activations.bundleFor({
      workspaceId,
      resourceKind: 'plugin',
      resourceId: cleanId,
      accountId,
    })
    if (bundle.personalRule) return bundle.personalRule.enabled
    const install = this.ensureTenantUserInstalls(accountId, workspaceId)?.get(cleanId)
    return Boolean(install?.enabled)
  }

  hasPluginLoad(accountId: string, workspaceId: string, pluginId: string) {
    return this.canAccessPlugin(accountId, workspaceId, pluginId)
  }

  pluginLoadsFor(accountId: string, workspaceId: string) {
    if (!accountId || !workspaceId) return []
    const out = new Set<string>()
    for (const install of this.listUserPluginInstalls(accountId, workspaceId)) {
      if (install.enabled) out.add(install.pluginId)
      else out.delete(install.pluginId)
    }
    const bundles = this.core.activations.bundlesForKind({ workspaceId, resourceKind: 'plugin', accountId })
    for (const [pluginId, bundle] of bundles.entries()) {
      if (this.isPluginTakenDown(pluginId)) {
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

  /**
   * 开发者卸载发布槽位时，保留已锁定独立版本的用户安装记录，
   * 仅清理指定工作区（传入 workspaceId 时）或未锁定版本的运行态与默认激活（合规强制下架才清空全部运行态）。
   */
  forgetPluginLoads(pluginId: string, workspaceId?: string) {
    const cleanId = pluginId.trim()
    if (!cleanId) return
    const cleanWs = String(workspaceId ?? '').trim()
    if (cleanWs) {
      this.core.activations.deleteResourceForWorkspace(cleanWs, 'plugin', cleanId)
    } else {
      this.core.activations.deleteResource('plugin', cleanId)
    }
  }

  loadedPluginIds() {
    const out = new Set<string>()
    try {
      const installRows = this.db
        .prepare('SELECT DISTINCT plugin_id FROM plugin_user_installs WHERE enabled = 1')
        .all() as Array<{ plugin_id: string }>
      for (const r of installRows) out.add(r.plugin_id)
    } catch {
      /* table not yet migrated in isolated test db */
    }
    try {
      const personalRows = this.db
        .prepare(
          `SELECT DISTINCT resource_id FROM resource_activations
           WHERE resource_kind = 'plugin' AND scope_kind = 'account' AND enabled = 1`,
        )
        .all() as Array<{ resource_id: string }>
      for (const r of personalRows) out.add(r.resource_id)
    } catch {
      /* table not yet migrated in isolated test db */
    }
    return [...out].filter((pid) => !this.isPluginTakenDown(pid)).sort()
  }

  setPluginLoad(accountId: string, workspaceId: string, pluginId: string, loaded: boolean, now = Date.now()) {
    this.core.requireMember(accountId, workspaceId)
    const cleanId = pluginId.trim()
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(cleanId)) throw new CollabError('插件 ID 不合法', 400)
    if (loaded && this.isPluginTakenDown(cleanId)) {
      throw new CollabError('该插件已被超级管理员合规下架', 403)
    }
    this.setUserPluginInstallEnabled(accountId, workspaceId, cleanId, loaded, now)
    this.core.activations.setRule({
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

  ensurePluginOwnerAssignments(pluginId: string, now = Date.now()) {
    const existing = this.db
      .prepare('SELECT 1 AS ok FROM plugin_assignments WHERE plugin_id = ? LIMIT 1')
      .get(pluginId)
    if (existing) return 0
    const inserted = this.db
      .prepare(
        `INSERT INTO plugin_assignments
          (workspace_id, plugin_id, plugin_version, subject_type, subject_id, created_by, created_at)
         SELECT w.id, ?, '', 'account', w.owner_id, w.owner_id, ?
         FROM workspaces w
         ON CONFLICT DO NOTHING`,
      )
      .run(pluginId, now)
    return Number(inserted.changes)
  }

  removePluginPackage(_actorId: string, pluginId: string, workspaceId?: string) {
    const cleanWs = String(workspaceId ?? '').trim()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (cleanWs) {
        this.db.prepare('DELETE FROM plugin_assignments WHERE workspace_id = ? AND plugin_id = ?').run(cleanWs, pluginId)
        this.db.prepare('DELETE FROM plugin_workspace_config WHERE workspace_id = ? AND plugin_id = ?').run(cleanWs, pluginId)
        this.db.prepare('DELETE FROM plugin_account_config WHERE workspace_id = ? AND plugin_id = ?').run(cleanWs, pluginId)
      } else {
        this.db.prepare('DELETE FROM plugin_assignments WHERE plugin_id = ?').run(pluginId)
        this.db.prepare('DELETE FROM plugin_workspace_config WHERE plugin_id = ?').run(pluginId)
        this.db.prepare('DELETE FROM plugin_account_config WHERE plugin_id = ?').run(pluginId)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  // ---------------------------------------------------------------------------
  // Native Async SqlDriverPort Plugin Hot Paths (ZERO Atomics.wait)
  // ---------------------------------------------------------------------------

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
}
