import { createHash } from 'node:crypto'
import { tableColumnNames } from '../biu-schema.ts'
import { addColumn, hasTable, type Migration } from './helpers.ts'

export const MIGRATIONS_V56_V60: Migration[] = [
  { version: 56, module: 'core-file-system', name: 'shares.workspace-and-creator', up: (db) => {
    addColumn(db, 'shares', 'workspace_id', `workspace_id TEXT NOT NULL DEFAULT ''`)
    addColumn(db, 'shares', 'created_by', `created_by TEXT NOT NULL DEFAULT ''`)
  } },
  { version: 57, module: 'host-account', name: 'access-rules.decouple-from-views', up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS access_rules (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        collection TEXT NOT NULL,
        name TEXT NOT NULL,
        created_by TEXT NOT NULL,
        filter_tree_json TEXT NOT NULL,
        columns_json TEXT,
        display_snapshot_json TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS access_rules_ws_col
        ON access_rules(workspace_id, collection, enabled);
      CREATE INDEX IF NOT EXISTS access_rules_owner
        ON access_rules(workspace_id, created_by);
      CREATE TABLE IF NOT EXISTS access_rule_grants (
        id TEXT PRIMARY KEY,
        rule_id TEXT NOT NULL REFERENCES access_rules(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL,
        subject_type TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(rule_id, subject_type, subject_id)
      );
      CREATE INDEX IF NOT EXISTS access_rule_grants_subject
        ON access_rule_grants(workspace_id, subject_type, subject_id);
    `)
    if (hasTable(db, 'shares')) {
      addColumn(db, 'shares', 'rule_id', `rule_id TEXT NOT NULL DEFAULT ''`)
      db.exec('DROP INDEX IF EXISTS shares_target')
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS shares_target ON shares(kind, collection, view_id, record_id, rule_id)')
    }

    const shortHash = (input: string) => createHash('sha256').update(input).digest('hex').slice(0, 16)
    const parseViewPayload = (workspaceId: string, collection: string, viewId: string): Record<string, unknown> | null => {
      if (!hasTable(db, 'saved_views')) return null
      const row = (
        db
          .prepare('SELECT payload_json FROM saved_views WHERE workspace_id = ? AND collection = ? AND view_id = ?')
          .get(workspaceId, collection, viewId) ??
        db
          .prepare(`SELECT payload_json FROM saved_views WHERE workspace_id = '' AND collection = ? AND view_id = ?`)
          .get(collection, viewId)
      ) as { payload_json?: string } | undefined
      if (!row?.payload_json) return null
      try {
        const parsed = JSON.parse(row.payload_json)
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
      } catch {
        return null
      }
    }
    const extractFilterTreeJson = (payload: Record<string, unknown> | null): string => {
      if (payload?.filterTree && typeof payload.filterTree === 'object') {
        return JSON.stringify(payload.filterTree)
      }
      if (Array.isArray(payload?.filters) && payload.filters.length > 0) {
        return JSON.stringify({ op: 'and', rules: payload.filters })
      }
      return JSON.stringify({ op: 'and', rules: [] })
    }
    const extractColumnsJson = (payload: Record<string, unknown> | null, fallbackReadable?: string | null): string | null => {
      if (Array.isArray(payload?.columns) && payload.columns.length > 0) {
        const cols = payload.columns.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
        if (cols.length > 0) return JSON.stringify(cols)
      }
      if (fallbackReadable) {
        try {
          const parsed = JSON.parse(fallbackReadable)
          if (Array.isArray(parsed) && parsed.length > 0) return JSON.stringify(parsed)
        } catch {
          /* ignore */
        }
      }
      return null
    }
    const extractDisplaySnapshotJson = (payload: Record<string, unknown> | null): string | null => {
      if (!payload) return null
      const snap: Record<string, unknown> = {}
      if (typeof payload.mode === 'string') snap.mode = payload.mode
      if (Array.isArray(payload.sorts) && payload.sorts.length > 0) snap.sorts = payload.sorts
      if (typeof payload.groupBy === 'string' && payload.groupBy) snap.groupBy = payload.groupBy
      if (payload.groupConfig && typeof payload.groupConfig === 'object') snap.groupConfig = payload.groupConfig
      return Object.keys(snap).length > 0 ? JSON.stringify(snap) : null
    }

    const migratedRuleIdByKey = new Map<string, string>()

    // 1. 将现有 view_grants 按 (workspace_id, collection, view_id, granted_by) 迁移为独立 access_rules + access_rule_grants
    if (hasTable(db, 'view_grants')) {
      const rows = db
        .prepare(
          `SELECT workspace_id, collection, view_id, subject_type, subject_id, role, readable_columns, granted_by, created_at
           FROM view_grants
           ORDER BY created_at ASC`,
        )
        .all() as Array<{
        workspace_id: string
        collection: string
        view_id: string
        subject_type: string
        subject_id: string
        role: string
        readable_columns: string | null
        granted_by: string
        created_at: number
      }>
      const now = Date.now()
      const insertRule = db.prepare(
        `INSERT OR IGNORE INTO access_rules
           (id, workspace_id, collection, name, created_by, filter_tree_json, columns_json, display_snapshot_json, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      const insertGrant = db.prepare(
        `INSERT OR IGNORE INTO access_rule_grants
           (id, rule_id, workspace_id, subject_type, subject_id, role, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const row of rows) {
        if (!row.granted_by) continue
        const groupKey = `${row.workspace_id}\0${row.collection}\0${row.view_id}\0${row.granted_by}`
        let ruleId = migratedRuleIdByKey.get(groupKey)
        if (!ruleId) {
          ruleId = `rule_mig_${shortHash(groupKey)}`
          migratedRuleIdByKey.set(groupKey, ruleId)
          const payload = parseViewPayload(row.workspace_id, row.collection, row.view_id)
          const baseName = typeof payload?.name === 'string' && payload.name.trim() ? payload.name.trim() : row.view_id
          const ts = Number(row.created_at) || now
          insertRule.run(
            ruleId,
            row.workspace_id,
            row.collection,
            baseName,
            row.granted_by,
            extractFilterTreeJson(payload),
            extractColumnsJson(payload, row.readable_columns),
            extractDisplaySnapshotJson(payload),
            ts,
            ts,
          )
        }
        const grantId = `rg_mig_${shortHash(`${ruleId}\0${row.subject_type}\0${row.subject_id}`)}`
        insertGrant.run(
          grantId,
          ruleId,
          row.workspace_id,
          row.subject_type,
          row.subject_id,
          row.role,
          Number(row.created_at) || now,
        )
      }
    }

    // 2. 将 saved_views 中的 scope = 'shared' 归一为 'personal'（视图纯展示，只保留 personal / workspace 两态）
    if (hasTable(db, 'saved_views')) {
      const sharedViews = db
        .prepare(`SELECT workspace_id, collection, view_id, payload_json FROM saved_views WHERE payload_json LIKE '%"shared"%'`)
        .all() as Array<{ workspace_id: string; collection: string; view_id: string; payload_json: string }>
      const updateView = db.prepare(
        'UPDATE saved_views SET payload_json = ? WHERE workspace_id = ? AND collection = ? AND view_id = ?',
      )
      for (const view of sharedViews) {
        try {
          const parsed = JSON.parse(view.payload_json) as Record<string, unknown>
          if (parsed && typeof parsed === 'object' && parsed.scope === 'shared') {
            parsed.scope = 'personal'
            updateView.run(JSON.stringify(parsed), view.workspace_id, view.collection, view.view_id)
          }
        } catch {
          /* ignore malformed payload */
        }
      }
    }

    // 3. 将 shares 中 kind = 'view' 的公开外链迁到独立 access_rule（保留原 token 不失效）
    if (hasTable(db, 'shares')) {
      const viewShares = db
        .prepare(
          `SELECT token, collection, view_id, workspace_id, created_by, created_at
           FROM shares
           WHERE kind = 'view' AND view_id != ''`,
        )
        .all() as Array<{
        token: string
        collection: string
        view_id: string
        workspace_id: string
        created_by: string
        created_at: number
      }>
      const now = Date.now()
      const insertRule = db.prepare(
        `INSERT OR IGNORE INTO access_rules
           (id, workspace_id, collection, name, created_by, filter_tree_json, columns_json, display_snapshot_json, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      const updateShare = db.prepare(
        `UPDATE shares SET kind = 'rule', rule_id = ?, view_id = '' WHERE token = ?`,
      )
      for (const share of viewShares) {
        const payload = parseViewPayload(share.workspace_id, share.collection, share.view_id)
        const owner = share.created_by || (typeof payload?.createdBy === 'string' ? payload.createdBy : '')
        const groupKey = `${share.workspace_id}\0${share.collection}\0${share.view_id}\0${owner}`
        let ruleId = migratedRuleIdByKey.get(groupKey)
        if (!ruleId) {
          ruleId = `rule_share_${shortHash(`${share.token}\0${groupKey}`)}`
          migratedRuleIdByKey.set(groupKey, ruleId)
          const baseName = typeof payload?.name === 'string' && payload.name.trim() ? payload.name.trim() : share.view_id
          const ts = Number(share.created_at) || now
          insertRule.run(
            ruleId,
            share.workspace_id,
            share.collection,
            baseName,
            owner,
            extractFilterTreeJson(payload),
            extractColumnsJson(payload),
            extractDisplaySnapshotJson(payload),
            ts,
            ts,
          )
        }
        updateShare.run(ruleId, share.token)
      }
    }
  } },
  { version: 58, module: 'host-account', name: 'dynamic-groups-and-view-policies', up: (db) => {
    const shortHash = (input: string) => createHash('sha256').update(input).digest('hex').slice(0, 16)
    const now = Date.now()

    // 1. 扩展 workspace_groups 支持动态成员组（kind = 'static' | 'dynamic'，filter_tree_json）
    if (hasTable(db, 'workspace_groups')) {
      addColumn(db, 'workspace_groups', 'kind', `kind TEXT NOT NULL DEFAULT 'static'`)
      addColumn(db, 'workspace_groups', 'filter_tree_json', `filter_tree_json TEXT`)
      addColumn(db, 'workspace_groups', 'updated_at', `updated_at INTEGER NOT NULL DEFAULT 0`)
    }

    const BUILTIN_MEMBER_VIEW_PRESETS: Record<string, { name: string; filterTree: Record<string, unknown> }> = {
      'builtin-member:member': {
        name: '空间成员',
        filterTree: { op: 'and', children: [{ field: 'membershipKind', op: 'eq', value: 'member' }] },
      },
      'builtin-member:external': {
        name: '外部成员',
        filterTree: { op: 'and', children: [{ field: 'membershipKind', op: 'eq', value: 'external' }] },
      },
      'builtin-member:guest': {
        name: '临时访客',
        filterTree: { op: 'and', children: [{ field: 'membershipKind', op: 'eq', value: 'guest' }] },
      },
    }

    const findWorkspaceOwner = (workspaceId: string): string => {
      if (!hasTable(db, 'workspace_members')) return ''
      const owner = db
        .prepare(
          `SELECT account_id FROM workspace_members
           WHERE workspace_id = ?
           ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, created_at ASC
           LIMIT 1`,
        )
        .get(workspaceId) as { account_id?: string } | undefined
      return owner?.account_id ?? ''
    }

    const parseMemberViewSnapshot = (workspaceId: string, viewId: string): { name: string; filterTreeJson: string; createdBy: string } => {
      if (hasTable(db, 'saved_views')) {
        const row = (
          db
            .prepare(`SELECT payload_json FROM saved_views WHERE workspace_id = ? AND collection = '/workspace-members' AND view_id = ?`)
            .get(workspaceId, viewId) ??
          db
            .prepare(`SELECT payload_json FROM saved_views WHERE workspace_id = '' AND collection = '/workspace-members' AND view_id = ?`)
            .get(viewId)
        ) as { payload_json?: string } | undefined
        if (row?.payload_json) {
          try {
            const parsed = JSON.parse(row.payload_json) as Record<string, unknown>
            const name = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : viewId
            const createdBy = typeof parsed.createdBy === 'string' ? parsed.createdBy : ''
            if (parsed.filterTree && typeof parsed.filterTree === 'object') {
              return { name, filterTreeJson: JSON.stringify(parsed.filterTree), createdBy }
            }
            if (parsed.filters && typeof parsed.filters === 'object' && !Array.isArray(parsed.filters)) {
              const children = Object.entries(parsed.filters as Record<string, unknown>)
                .filter(([, val]) => String(val ?? '').trim().length > 0)
                .map(([field, val]) => ({ field, op: 'eq', value: String(val).trim() }))
              return { name, filterTreeJson: JSON.stringify({ op: 'and', children }), createdBy }
            }
            return { name, filterTreeJson: JSON.stringify({ op: 'and', children: [] }), createdBy }
          } catch {
            /* fallback to preset */
          }
        }
      }
      const preset = BUILTIN_MEMBER_VIEW_PRESETS[viewId]
      if (preset) {
        return { name: preset.name, filterTreeJson: JSON.stringify(preset.filterTree), createdBy: '' }
      }
      return { name: viewId, filterTreeJson: JSON.stringify({ op: 'and', children: [] }), createdBy: '' }
    }

    const ROLE_RANK: Record<string, number> = { viewer: 1, commenter: 2, editor: 3, manager: 4, owner: 5 }
    const migratedGroupByKey = new Map<string, string>()

    const ensureDynamicGroupForMemberView = (workspaceId: string, viewId: string): string => {
      const key = `${workspaceId}\0${viewId}`
      const hit = migratedGroupByKey.get(key)
      if (hit) return hit
      const groupId = `grp_mig_${shortHash(key)}`
      migratedGroupByKey.set(key, groupId)
      if (hasTable(db, 'workspace_groups')) {
        const snap = parseMemberViewSnapshot(workspaceId, viewId)
        const createdBy = snap.createdBy || findWorkspaceOwner(workspaceId)
        db.prepare(
          `INSERT OR IGNORE INTO workspace_groups
             (id, workspace_id, name, kind, filter_tree_json, created_by, created_at, updated_at)
           VALUES (?, ?, ?, 'dynamic', ?, ?, ?, ?)`,
        ).run(groupId, workspaceId, snap.name, snap.filterTreeJson, createdBy, now, now)
      }
      return groupId
    }

    // 2. 将 record_grants 中的 subject_type = 'member_view' 迁移为动态组 subject_type = 'group'
    if (hasTable(db, 'record_grants')) {
      const rows = db
        .prepare(
          `SELECT workspace_id, collection, record_id, subject_id, role, effect, granted_by, created_at
           FROM record_grants
           WHERE subject_type = 'member_view'`,
        )
        .all() as Array<{
        workspace_id: string
        collection: string
        record_id: string
        subject_id: string
        role: string
        effect: string
        granted_by: string
        created_at: number
      }>
      for (const row of rows) {
        const groupId = ensureDynamicGroupForMemberView(row.workspace_id, row.subject_id)
        const existing = db
          .prepare(
            `SELECT role FROM record_grants
             WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'group' AND subject_id = ?`,
          )
          .get(row.workspace_id, row.collection, row.record_id, groupId) as { role?: string } | undefined
        if (!existing) {
          db.prepare(
            `INSERT INTO record_grants
               (workspace_id, collection, record_id, subject_type, subject_id, role, effect, granted_by, created_at)
             VALUES (?, ?, ?, 'group', ?, ?, ?, ?, ?)`,
          ).run(row.workspace_id, row.collection, row.record_id, groupId, row.role, row.effect || 'allow', row.granted_by, row.created_at)
        } else if ((ROLE_RANK[row.role] ?? 0) > (ROLE_RANK[existing.role ?? ''] ?? 0)) {
          db.prepare(
            `UPDATE record_grants SET role = ?
             WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'group' AND subject_id = ?`,
          ).run(row.role, row.workspace_id, row.collection, row.record_id, groupId)
        }
        db.prepare(
          `DELETE FROM record_grants
           WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
        ).run(row.workspace_id, row.collection, row.record_id, row.subject_id)
      }
    }

    // 3. 将 access_rule_grants 中的 subject_type = 'member_view' 迁移为动态组 subject_type = 'group'
    if (hasTable(db, 'access_rule_grants')) {
      const rows = db
        .prepare(
          `SELECT id, rule_id, workspace_id, subject_id, role, created_at
           FROM access_rule_grants
           WHERE subject_type = 'member_view'`,
        )
        .all() as Array<{
        id: string
        rule_id: string
        workspace_id: string
        subject_id: string
        role: string
        created_at: number
      }>
      for (const row of rows) {
        const groupId = ensureDynamicGroupForMemberView(row.workspace_id, row.subject_id)
        const existing = db
          .prepare(
            `SELECT id, role FROM access_rule_grants
             WHERE rule_id = ? AND subject_type = 'group' AND subject_id = ?`,
          )
          .get(row.rule_id, groupId) as { id?: string; role?: string } | undefined
        if (!existing) {
          db.prepare(
            `UPDATE access_rule_grants SET subject_type = 'group', subject_id = ? WHERE id = ?`,
          ).run(groupId, row.id)
        } else {
          if (existing.id && (ROLE_RANK[row.role] ?? 0) > (ROLE_RANK[existing.role ?? ''] ?? 0)) {
            db.prepare(`UPDATE access_rule_grants SET role = ? WHERE id = ?`).run(row.role, existing.id)
          }
          db.prepare(`DELETE FROM access_rule_grants WHERE id = ?`).run(row.id)
        }
      }
    }

    // 4. 为存量缺失 resource_policies 的 saved_views 补齐策略行，使 /views 100% 走通用记录 RBAC
    if (hasTable(db, 'saved_views') && hasTable(db, 'resource_policies')) {
      const views = db
        .prepare(`SELECT workspace_id, collection, view_id, payload_json, updated_at FROM saved_views WHERE workspace_id != ''`)
        .all() as Array<{
        workspace_id: string
        collection: string
        view_id: string
        payload_json: string
        updated_at: number
      }>
      const insertPolicy = db.prepare(
        `INSERT OR IGNORE INTO resource_policies
           (workspace_id, collection, record_id, owner_account_id, access_mode,
            member_default_role, parent_collection, parent_record_id, created_by, created_at)
         VALUES (?, '/views', ?, ?, ?, 'viewer', '', '', ?, ?)`,
      )
      const insertOwnerGrant = db.prepare(
        `INSERT OR IGNORE INTO record_grants
           (workspace_id, collection, record_id, subject_type, subject_id, role, effect, granted_by, created_at)
         VALUES (?, '/views', ?, 'account', ?, 'owner', 'allow', ?, ?)`,
      )
      for (const view of views) {
        let parsed: Record<string, unknown> | null = null
        try {
          parsed = JSON.parse(view.payload_json) as Record<string, unknown>
        } catch {
          parsed = null
        }
        const cleanCol = view.collection.trim().replace(/^\/+/, '')
        const recordId = `${cleanCol}::${view.view_id}`
        const owner =
          (typeof parsed?.createdBy === 'string' && parsed.createdBy.trim()) ||
          findWorkspaceOwner(view.workspace_id)
        if (!owner) continue
        const scope = parsed?.scope === 'personal' ? 'personal' : 'workspace'
        const accessMode = scope === 'personal' ? 'private' : 'members'
        const ts = Number(view.updated_at) || now
        insertPolicy.run(view.workspace_id, recordId, owner, accessMode, owner, ts)
        if (hasTable(db, 'record_grants')) {
          insertOwnerGrant.run(view.workspace_id, recordId, owner, owner, ts)
        }
      }
    }
  } },
  { version: 59, module: 'authz', name: 'k_plus_1_owner_table_and_view_protection', up: (db) => {
    // 1. resource_policies 增加 owner_table 与 inherit_parent，并按既有 access_mode / 父子链回填
    if (hasTable(db, 'resource_policies')) {
      const cols = tableColumnNames(db, 'resource_policies')
      if (!cols.includes('owner_table')) {
        db.exec(`ALTER TABLE resource_policies ADD COLUMN owner_table TEXT NOT NULL DEFAULT ''`)
      }
      if (!cols.includes('inherit_parent')) {
        db.exec(`ALTER TABLE resource_policies ADD COLUMN inherit_parent INTEGER NOT NULL DEFAULT 0`)
      }
      db.exec(
        `CREATE INDEX IF NOT EXISTS resource_policies_owner_table
         ON resource_policies(workspace_id, collection, owner_table)`,
      )
      const rows = db
        .prepare(
          `SELECT workspace_id, collection, record_id, owner_account_id, access_mode, parent_collection, parent_record_id, owner_table
           FROM resource_policies`,
        )
        .all() as Array<{
        workspace_id: string
        collection: string
        record_id: string
        owner_account_id: string
        access_mode: string
        parent_collection: string
        parent_record_id: string
        owner_table: string
      }>
      const byKey = new Map<string, (typeof rows)[number]>()
      for (const row of rows) {
        byKey.set(`${row.workspace_id}\t${row.collection}\t${row.record_id}`, row)
      }
      const resolveOwnerTable = (row: (typeof rows)[number]): string => {
        if (row.owner_table) return row.owner_table
        let cursor: (typeof rows)[number] | undefined = row
        const visited = new Set<string>()
        let depth = 0
        while (cursor && cursor.access_mode === 'inherit' && cursor.parent_record_id && depth < 64) {
          const k = `${cursor.workspace_id}\t${cursor.collection}\t${cursor.record_id}`
          if (visited.has(k)) break
          visited.add(k)
          const parentCol = cursor.parent_collection || cursor.collection
          const parent = byKey.get(`${cursor.workspace_id}\t${parentCol}\t${cursor.parent_record_id}`)
          if (!parent) break
          cursor = parent
          depth += 1
        }
        if (cursor?.access_mode === 'members') return 'workspace'
        const ownerId = (cursor?.owner_account_id || row.owner_account_id || '').trim()
        return ownerId ? `account:${ownerId}` : 'workspace'
      }
      const updatePolicy = db.prepare(
        `UPDATE resource_policies
         SET owner_table = ?, inherit_parent = ?
         WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
      )
      for (const row of rows) {
        const ownerTable = resolveOwnerTable(row)
        const inheritParent = row.access_mode === 'inherit' && Boolean(row.parent_record_id) ? 1 : 0
        updatePolicy.run(ownerTable, inheritParent, row.workspace_id, row.collection, row.record_id)
      }
    }

    // 2. access_rules 增加 owner_table，存量保守归属创建者个人表避免静默扩权
    if (hasTable(db, 'access_rules')) {
      const cols = tableColumnNames(db, 'access_rules')
      if (!cols.includes('owner_table')) {
        db.exec(`ALTER TABLE access_rules ADD COLUMN owner_table TEXT NOT NULL DEFAULT ''`)
      }
      db.exec(
        `CREATE INDEX IF NOT EXISTS access_rules_ws_col_table
         ON access_rules(workspace_id, collection, owner_table, enabled)`,
      )
      db.exec(
        `UPDATE access_rules
         SET owner_table = CASE
           WHEN created_by != '' THEN 'account:' || created_by
           ELSE 'workspace'
         END
         WHERE owner_table = ''`,
      )
    }

    // 3. saved_views 补齐三态保护字段 protection ('public' | 'locked' | 'personal') 与 ownerTable
    if (hasTable(db, 'saved_views')) {
      const views = db
        .prepare(`SELECT workspace_id, collection, view_id, payload_json FROM saved_views`)
        .all() as Array<{ workspace_id: string; collection: string; view_id: string; payload_json: string }>
      const saveView = db.prepare(
        `UPDATE saved_views SET payload_json = ? WHERE workspace_id = ? AND collection = ? AND view_id = ?`,
      )
      for (const row of views) {
        try {
          const parsed = JSON.parse(row.payload_json) as Record<string, unknown>
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
          let changed = false
          const scope = parsed.scope === 'personal' ? 'personal' : 'workspace'
          if (parsed.protection !== 'public' && parsed.protection !== 'locked' && parsed.protection !== 'personal') {
            parsed.protection = scope === 'personal' ? 'personal' : 'locked'
            changed = true
          }
          if (typeof parsed.ownerTable !== 'string' || !parsed.ownerTable) {
            const createdBy = typeof parsed.createdBy === 'string' ? parsed.createdBy.trim() : ''
            parsed.ownerTable = scope === 'personal' && createdBy ? `account:${createdBy}` : 'workspace'
            changed = true
          }
          if (changed) {
            saveView.run(JSON.stringify(parsed), row.workspace_id, row.collection, row.view_id)
          }
        } catch {
          /* skip malformed payload */
        }
      }
    }

    // 4. 彻底清理已下线的 view_grants 死表与 /views 历史记录级 ACL 行
    db.exec('DROP TABLE IF EXISTS view_grants')
    if (hasTable(db, 'record_grants')) {
      db.exec(`DELETE FROM record_grants WHERE collection = '/views'`)
    }
    if (hasTable(db, 'resource_policies')) {
      db.exec(`DELETE FROM resource_policies WHERE collection = '/views'`)
    }
  } },
  { version: 60, module: 'host-account', name: 'workspace-members.single-identity', up: (db) => {
    if (!hasTable(db, 'workspace_members') || !hasTable(db, 'accounts')) return
    const memberCols = tableColumnNames(db, 'workspace_members')
    const accountCols = tableColumnNames(db, 'accounts')
    if (memberCols.includes('avatar') && accountCols.includes('avatar')) {
      // 将历史全局头像一次性平滑迁入尚未自定义头像的空间成员行，之后空间内头像完全以 workspace_members.avatar 为准
      db.exec(
        `UPDATE workspace_members
         SET avatar = COALESCE((SELECT a.avatar FROM accounts a WHERE a.id = workspace_members.account_id), '')
         WHERE COALESCE(avatar, '') = ''
           AND EXISTS (
             SELECT 1 FROM accounts a
             WHERE a.id = workspace_members.account_id AND COALESCE(a.avatar, '') != ''
           )`,
      )
      db.exec(
        `UPDATE accounts
         SET avatar = ''
         WHERE COALESCE(avatar, '') != ''
           AND EXISTS (SELECT 1 FROM workspace_members m WHERE m.account_id = accounts.id)`,
      )
    }
  } },
]
