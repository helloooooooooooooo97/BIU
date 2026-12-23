import {
  CREATE_ACCESS_REQUESTS_SQL,
  CREATE_ACCOUNT_CHAT_CONFIGS_SQL,
  CREATE_AGENT_READ_CURSORS_SQL,
  CREATE_AUTOMATIONS_SQL,
  CREATE_CONTENT_MENTIONS_SQL,
  CREATE_EDITOR_YJS_SQL,
  CREATE_MCP_SERVERS_SQL,
  CREATE_NOTICES_AND_CONTENT_TURNS_SQL,
  CREATE_PAGE_REVISIONS_SQL,
  CREATE_PARITY_TABLES_SQL,
  CREATE_PLUGIN_PUBLIC_SQL,
  CREATE_PLUGIN_VERSION_STATE_SQL,
  CREATE_RESOURCE_ACTIVATIONS_SQL,
  ensureChannelsSchema,
  ensureConcurrencyPerfIndexes,
  ensureEditorBlockStorageSchema,
  ensurePagesPerfIndexes,
  ensureSharesSchema,
  tableColumnNames,
} from '../biu-schema.ts'
import { backfillContentMentions } from '../legacy-content-migrate.ts'
import { dropColumn, hasTable, type Migration } from './helpers.ts'

export const MIGRATIONS_V61_LATEST: Migration[] = [
  { version: 61, module: 'authz', name: 'single_table_static_authz_and_member_views', up: (db) => {
    const roleRank: Record<string, number> = { viewer: 1, commenter: 2, editor: 3, manager: 4, owner: 5 }
    const now = Date.now()

    // 1. 将遗留 workspace_groups 迁移：
    //    - kind = 'dynamic' -> 转为 /workspace-members 管理员锁定视图，record_grants 改为 subject_type = 'member_view'
    //    - kind = 'static'  -> 将关联的 record_grants 展开为成员个人 account 授权，防止升级丢权
    if (hasTable(db, 'workspace_groups')) {
      const groupCols = tableColumnNames(db, 'workspace_groups')
      const hasKind = groupCols.includes('kind')
      const hasFilter = groupCols.includes('filter_tree_json')
      const groups = db
        .prepare(
          `SELECT id, workspace_id, name, created_by, created_at${hasKind ? ', kind' : ''}${hasFilter ? ', filter_tree_json' : ''}
           FROM workspace_groups`,
        )
        .all() as Array<{
        id: string
        workspace_id: string
        name: string
        created_by: string
        created_at: number
        kind?: string
        filter_tree_json?: string | null
      }>

      const hasSavedViews = hasTable(db, 'saved_views')
      const hasRecordGrants = hasTable(db, 'record_grants')
      const hasGroupMembers = hasTable(db, 'workspace_group_members')

      for (const grp of groups) {
        const isDynamic = grp.kind === 'dynamic'
        if (isDynamic && hasSavedViews) {
          const viewId = `mv_${grp.id}`
          let filterTree: unknown = undefined
          if (grp.filter_tree_json) {
            try {
              filterTree = JSON.parse(grp.filter_tree_json)
            } catch {
              filterTree = undefined
            }
          }
          const payload: Record<string, unknown> = {
            id: viewId,
            name: grp.name || '成员分组',
            scope: 'workspace',
            protection: 'locked',
            createdBy: grp.created_by,
            createdAt: grp.created_at || now,
            ...(filterTree ? { filterTree } : {}),
          }
          db.prepare(
            `INSERT OR IGNORE INTO saved_views (workspace_id, collection, view_id, payload_json, updated_at)
             VALUES (?, '/workspace-members', ?, ?, ?)`,
          ).run(grp.workspace_id, viewId, JSON.stringify(payload), now)

          if (hasRecordGrants) {
            const groupGrants = db
              .prepare(
                `SELECT collection, record_id, role, granted_by, created_at
                 FROM record_grants
                 WHERE workspace_id = ? AND subject_type = 'group' AND subject_id = ?`,
              )
              .all(grp.workspace_id, grp.id) as Array<{
              collection: string
              record_id: string
              role: string
              granted_by: string
              created_at: number
            }>
            for (const g of groupGrants) {
              const existing = db
                .prepare(
                  `SELECT role FROM record_grants
                   WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
                )
                .get(grp.workspace_id, g.collection, g.record_id, viewId) as { role: string } | undefined
              if (!existing) {
                db.prepare(
                  `INSERT INTO record_grants (workspace_id, collection, record_id, subject_type, subject_id, role, granted_by, created_at)
                   VALUES (?, ?, ?, 'member_view', ?, ?, ?, ?)`,
                ).run(grp.workspace_id, g.collection, g.record_id, viewId, g.role, g.granted_by, g.created_at)
              } else if ((roleRank[g.role] ?? 0) > (roleRank[existing.role] ?? 0)) {
                db.prepare(
                  `UPDATE record_grants SET role = ?
                   WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
                ).run(g.role, grp.workspace_id, g.collection, g.record_id, viewId)
              }
            }
          }
        } else if (!isDynamic && hasRecordGrants && hasGroupMembers) {
          const members = db
            .prepare('SELECT account_id FROM workspace_group_members WHERE group_id = ?')
            .all(grp.id) as Array<{ account_id: string }>
          const groupGrants = db
            .prepare(
              `SELECT collection, record_id, role, granted_by, created_at
               FROM record_grants
               WHERE workspace_id = ? AND subject_type = 'group' AND subject_id = ?`,
            )
            .all(grp.workspace_id, grp.id) as Array<{
            collection: string
            record_id: string
            role: string
            granted_by: string
            created_at: number
          }>
          for (const g of groupGrants) {
            for (const m of members) {
              const existing = db
                .prepare(
                  `SELECT role FROM record_grants
                   WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'account' AND subject_id = ?`,
                )
                .get(grp.workspace_id, g.collection, g.record_id, m.account_id) as { role: string } | undefined
              if (!existing) {
                db.prepare(
                  `INSERT INTO record_grants (workspace_id, collection, record_id, subject_type, subject_id, role, granted_by, created_at)
                   VALUES (?, ?, ?, 'account', ?, ?, ?, ?)`,
                ).run(grp.workspace_id, g.collection, g.record_id, m.account_id, g.role, g.granted_by, g.created_at)
              } else if ((roleRank[g.role] ?? 0) > (roleRank[existing.role] ?? 0)) {
                db.prepare(
                  `UPDATE record_grants SET role = ?
                   WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'account' AND subject_id = ?`,
                ).run(g.role, grp.workspace_id, g.collection, g.record_id, m.account_id)
              }
            }
          }
        }
      }
    }

    if (hasTable(db, 'record_grants')) {
      db.exec(`DELETE FROM record_grants WHERE subject_type = 'group'`)
    }
    if (hasTable(db, 'plugin_assignments')) {
      db.exec(`DELETE FROM plugin_assignments WHERE subject_type = 'group'`)
    }

    // 2. resource_policies 归一化：废除 restricted 与 owner_table 逻辑分表，回归 Notion 三态 access_mode（private / members / inherit）
    if (hasTable(db, 'resource_policies')) {
      db.exec(`UPDATE resource_policies SET access_mode = 'private' WHERE access_mode = 'restricted'`)
      db.exec(`DROP INDEX IF EXISTS resource_policies_owner_table`)
    }

    // 3. saved_views 清理 K+1 专属 ownerTable 强绑定与他人个人表默认视图
    if (hasTable(db, 'saved_views')) {
      const rows = db
        .prepare('SELECT workspace_id, collection, view_id, payload_json FROM saved_views')
        .all() as Array<{ workspace_id: string; collection: string; view_id: string; payload_json: string }>
      const saveStmt = db.prepare(
        'UPDATE saved_views SET payload_json = ? WHERE workspace_id = ? AND collection = ? AND view_id = ?',
      )
      const delStmt = db.prepare(
        'DELETE FROM saved_views WHERE workspace_id = ? AND collection = ? AND view_id = ?',
      )
      for (const row of rows) {
        if (row.collection === '/data') continue
        if (row.view_id.startsWith('default:account:') || row.view_id.startsWith('default:shared:')) {
          delStmt.run(row.workspace_id, row.collection, row.view_id)
          continue
        }
        try {
          const parsed = JSON.parse(row.payload_json) as Record<string, unknown>
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
          let changed = false
          if ('ownerTable' in parsed) {
            delete parsed.ownerTable
            changed = true
          }
          if (parsed.filters && typeof parsed.filters === 'object' && !Array.isArray(parsed.filters)) {
            const filters = { ...(parsed.filters as Record<string, unknown>) }
            if ('$ownerTable' in filters) {
              delete filters.$ownerTable
              parsed.filters = filters
              changed = true
            }
          }
          if (changed) {
            saveStmt.run(JSON.stringify(parsed), row.workspace_id, row.collection, row.view_id)
          }
        } catch {
          /* skip malformed payload */
        }
      }
    }

    // 4. 下线数据侧动态规则表与成员组表
    db.exec('DROP TABLE IF EXISTS access_rule_grants')
    db.exec('DROP TABLE IF EXISTS access_rules')
    db.exec('DROP TABLE IF EXISTS workspace_group_members')
    db.exec('DROP TABLE IF EXISTS workspace_groups')
    ensurePagesPerfIndexes(db)
  } },
  { version: 62, module: 'core', name: 'unify_views_record_permissions_and_remove_builtin', up(db) {
    const now = Date.now()
    if (!hasTable(db, 'saved_views')) return

    const svCols = tableColumnNames(db, 'saved_views')
    if (!svCols.includes('revision')) {
      db.exec('ALTER TABLE saved_views ADD COLUMN revision INTEGER NOT NULL DEFAULT 1')
    }

    const wsOwners = new Map<string, string>()
    if (hasTable(db, 'workspaces')) {
      const wsRows = db.prepare('SELECT id, owner_id FROM workspaces').all() as Array<{ id: string; owner_id: string }>
      for (const ws of wsRows) {
        if (ws.id && ws.owner_id) wsOwners.set(ws.id, ws.owner_id)
      }
    }

    const hasOwnersTable = hasTable(db, 'record_owners')
    const hasPoliciesTable = hasTable(db, 'resource_policies')
    const hasGrantsTable = hasTable(db, 'record_grants')
    const policyCols = hasPoliciesTable ? tableColumnNames(db, 'resource_policies') : []
    const hasInheritParent = policyCols.includes('inherit_parent')

    const insertOwnerStmt = hasOwnersTable
      ? db.prepare(
          `INSERT INTO record_owners (workspace_id, collection, record_id, owner_id, version, updated_at)
           VALUES (?, '/views', ?, ?, 0, ?)
           ON CONFLICT(workspace_id, collection, record_id) DO NOTHING`,
        )
      : null
    const insertPolicyStmt = hasPoliciesTable
      ? hasInheritParent
        ? db.prepare(
            `INSERT INTO resource_policies
              (workspace_id, collection, record_id, owner_account_id, access_mode, member_default_role,
               parent_collection, parent_record_id, created_by, created_at, inherit_parent)
             VALUES (?, '/views', ?, ?, ?, ?, '', '', ?, ?, 0)
             ON CONFLICT(workspace_id, collection, record_id) DO NOTHING`,
          )
        : db.prepare(
            `INSERT INTO resource_policies
              (workspace_id, collection, record_id, owner_account_id, access_mode, member_default_role,
               parent_collection, parent_record_id, created_by, created_at)
             VALUES (?, '/views', ?, ?, ?, ?, '', '', ?, ?)
             ON CONFLICT(workspace_id, collection, record_id) DO NOTHING`,
          )
      : null
    const insertOwnerGrantStmt = hasGrantsTable
      ? db.prepare(
          `INSERT INTO record_grants
            (workspace_id, collection, record_id, subject_type, subject_id, role, granted_by, created_at)
           VALUES (?, '/views', ?, 'account', ?, 'owner', ?, ?)
           ON CONFLICT(workspace_id, collection, record_id, subject_type, subject_id) DO NOTHING`,
        )
      : null

    const ensureViewPolicy = (
      workspaceId: string,
      collection: string,
      viewId: string,
      ownerId: string,
      accessMode: 'private' | 'members',
      memberDefaultRole: 'viewer' | 'editor',
    ) => {
      if (!workspaceId || !ownerId) return
      const tableName = collection.replace(/^\/+/, '')
      if (!tableName || !viewId) return
      const recordId = `${tableName}::${viewId}`
      insertOwnerStmt?.run(workspaceId, recordId, ownerId, now)
      insertPolicyStmt?.run(workspaceId, recordId, ownerId, accessMode, memberDefaultRole, ownerId, now)
      insertOwnerGrantStmt?.run(workspaceId, recordId, ownerId, ownerId, now)
    }

    const hasCustomViewConfig = (parsed: Record<string, unknown>) => {
      if (typeof parsed.query === 'string' && parsed.query.trim()) return true
      if (typeof parsed.mode === 'string' && parsed.mode && parsed.mode !== 'table') return true
      if (Array.isArray(parsed.columns) && parsed.columns.length > 0) return true
      if (parsed.filters && typeof parsed.filters === 'object' && !Array.isArray(parsed.filters)) {
        if (Object.keys(parsed.filters as Record<string, unknown>).length > 0) return true
      }
      if (parsed.filterTree && typeof parsed.filterTree === 'object' && !Array.isArray(parsed.filterTree)) {
        const children = (parsed.filterTree as { children?: unknown[] }).children
        if (Array.isArray(children) && children.length > 0) return true
      }
      return false
    }

    const rows = db
      .prepare('SELECT workspace_id, collection, view_id, payload_json, updated_at FROM saved_views')
      .all() as Array<{
      workspace_id: string
      collection: string
      view_id: string
      payload_json: string
      updated_at: number
    }>

    const delStmt = db.prepare('DELETE FROM saved_views WHERE workspace_id = ? AND collection = ? AND view_id = ?')
    const upsertStmt = db.prepare(
      `INSERT INTO saved_views (workspace_id, collection, view_id, payload_json, updated_at, revision)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, collection, view_id) DO UPDATE SET
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at,
         revision = excluded.revision`,
    )

    // 先按 (workspace_id, collection) 分组，合并 builtin-all:*::user:* 历史分身
    const builtinAllGroups = new Map<
      string,
      Array<{
        workspaceId: string
        collection: string
        storageViewId: string
        userId: string
        parsed: Record<string, unknown>
        updatedAt: number
      }>
    >()

    const existingIdsByBucket = new Map<string, Set<string>>()
    for (const row of rows) {
      const bKey = `${row.workspace_id}\t${row.collection}`
      const set = existingIdsByBucket.get(bKey) ?? new Set<string>()
      set.add(row.view_id)
      existingIdsByBucket.set(bKey, set)
    }

    for (const row of rows) {
      let parsed: Record<string, unknown> | null = null
      try {
        const raw = JSON.parse(row.payload_json) as unknown
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsed = raw as Record<string, unknown>
      } catch {
        parsed = null
      }
      if (!parsed) continue

      const rawViewId = String(row.view_id ?? '')
      const payloadId = String(parsed.id ?? rawViewId).trim()
      const userCut = rawViewId.indexOf('::user:')
      const baseId = userCut >= 0 ? rawViewId.slice(0, userCut) : payloadId
      const shadowUser = userCut >= 0 ? rawViewId.slice(userCut + '::user:'.length) : String(parsed.createdBy ?? '').trim()

      // 历史 builtin-all:* 分身归组处理
      if (baseId.startsWith('builtin-all:')) {
        const bKey = `${row.workspace_id}\t${row.collection}`
        const list = builtinAllGroups.get(bKey) ?? []
        list.push({
          workspaceId: row.workspace_id,
          collection: row.collection,
          storageViewId: rawViewId,
          userId: shadowUser,
          parsed,
          updatedAt: Number(row.updated_at) || now,
        })
        builtinAllGroups.set(bKey, list)
        continue
      }

      // 废弃的 builtin: 跨表聚合分身直接清理
      if (baseId.startsWith('builtin:') && !baseId.startsWith('builtin-member:')) {
        delStmt.run(row.workspace_id, row.collection, rawViewId)
        continue
      }

      // 历史 builtin-member:* 转为普通默认锁定成员视图（member / external / guest）
      let nextViewId = baseId
      let forceMemberSeed = false
      if (baseId.startsWith('builtin-member:')) {
        nextViewId = baseId.slice('builtin-member:'.length) || baseId
        forceMemberSeed = true
        if (hasGrantsTable && nextViewId !== baseId) {
          db.prepare(
            `UPDATE OR IGNORE record_grants
             SET subject_id = ?
             WHERE workspace_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
          ).run(nextViewId, row.workspace_id, baseId)
          db.prepare(
            `DELETE FROM record_grants
             WHERE workspace_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
          ).run(row.workspace_id, baseId)
        }
      }

      const oldProtection = String(parsed.protection ?? '')
      const oldScope = String(parsed.scope ?? '')
      const isPersonal = !forceMemberSeed && (oldProtection === 'personal' || oldScope === 'personal')
      const isLocked = forceMemberSeed || oldProtection === 'locked' || parsed.locked === true
      const accessMode: 'private' | 'members' = isPersonal ? 'private' : 'members'
      const memberDefaultRole: 'viewer' | 'editor' = isPersonal || isLocked ? 'viewer' : 'editor'
      const ownerId = String(parsed.createdBy ?? '').trim() || wsOwners.get(row.workspace_id) || ''
      const rev = Math.max(1, Number(parsed.revision) || 1)

      const cleaned: Record<string, unknown> = { ...parsed, id: nextViewId, locked: isLocked, revision: rev }
      delete cleaned.protection
      delete cleaned.scope
      delete cleaned.builtin
      delete cleaned.ownerTable
      if (ownerId && !cleaned.createdBy) cleaned.createdBy = ownerId

      if (rawViewId !== nextViewId) {
        delStmt.run(row.workspace_id, row.collection, rawViewId)
      }
      upsertStmt.run(row.workspace_id, row.collection, nextViewId, JSON.stringify(cleaned), Number(row.updated_at) || now, rev)
      ensureViewPolicy(row.workspace_id, row.collection, nextViewId, ownerId, accessMode, memberDefaultRole)
    }

    for (const [bKey, entries] of builtinAllGroups) {
      const [workspaceId, collection] = bKey.split('\t')
      const wsOwner = wsOwners.get(workspaceId) || ''
      const usedIds = existingIdsByBucket.get(bKey) ?? new Set<string>()
      const primary =
        entries.find((e) => wsOwner && e.userId === wsOwner) ??
        entries.find((e) => !e.storageViewId.includes('::user:')) ??
        entries[0]

      for (const entry of entries) {
        delStmt.run(entry.workspaceId, entry.collection, entry.storageViewId)
      }

      if (primary) {
        const targetId = usedIds.has('all') ? `all-${primary.updatedAt.toString(36)}` : 'all'
        usedIds.add(targetId)
        const ownerId = wsOwner || primary.userId || ''
        const rev = Math.max(1, Number(primary.parsed.revision) || 1)
        const cleaned: Record<string, unknown> = {
          ...primary.parsed,
          id: targetId,
          locked: false,
          revision: rev,
          ...(ownerId ? { createdBy: ownerId } : {}),
        }
        delete cleaned.protection
        delete cleaned.scope
        delete cleaned.builtin
        delete cleaned.ownerTable
        upsertStmt.run(workspaceId, collection, targetId, JSON.stringify(cleaned), primary.updatedAt, rev)
        ensureViewPolicy(workspaceId, collection, targetId, ownerId, 'members', 'editor')
      }

      for (const entry of entries) {
        if (entry === primary) continue
        if (!entry.userId || !hasCustomViewConfig(entry.parsed)) continue
        const personalId = `personal-${entry.userId.slice(0, 8)}`
        if (usedIds.has(personalId)) continue
        usedIds.add(personalId)
        const rev = Math.max(1, Number(entry.parsed.revision) || 1)
        const cleaned: Record<string, unknown> = {
          ...entry.parsed,
          id: personalId,
          locked: false,
          revision: rev,
          createdBy: entry.userId,
        }
        delete cleaned.protection
        delete cleaned.scope
        delete cleaned.builtin
        delete cleaned.ownerTable
        upsertStmt.run(workspaceId, collection, personalId, JSON.stringify(cleaned), entry.updatedAt, rev)
        ensureViewPolicy(workspaceId, collection, personalId, entry.userId, 'private', 'viewer')
      }
    }
  } },
  { version: 63, module: 'authz', name: 'retire_record_owners_and_cleanup_legacy_policy_columns', up(db) {
    if (hasTable(db, 'resource_policies')) {
      const rpCols = tableColumnNames(db, 'resource_policies')
      if (rpCols.includes('inherit_parent')) {
        db.exec(
          `UPDATE resource_policies
           SET access_mode = 'inherit'
           WHERE access_mode != 'inherit' AND inherit_parent = 1 AND parent_record_id != ''`,
        )
        dropColumn(db, 'resource_policies', 'inherit_parent')
      }
      if (rpCols.includes('owner_table')) {
        dropColumn(db, 'resource_policies', 'owner_table')
      }
    }
    if (hasTable(db, 'record_owners')) {
      if (hasTable(db, 'resource_policies')) {
        db.exec(
          `INSERT OR IGNORE INTO resource_policies
            (workspace_id, collection, record_id, owner_account_id, access_mode, member_default_role,
             parent_collection, parent_record_id, created_by, created_at)
           SELECT workspace_id, collection, record_id, owner_id, 'members', 'editor', '', '', owner_id, updated_at
           FROM record_owners`,
        )
      }
      if (hasTable(db, 'record_grants')) {
        db.exec(
          `INSERT OR IGNORE INTO record_grants
            (workspace_id, collection, record_id, subject_type, subject_id, role, effect, granted_by, created_at)
           SELECT workspace_id, collection, record_id, 'account', owner_id, 'owner', 'allow', owner_id, updated_at
           FROM record_owners
           WHERE owner_id != ''`,
        )
      }
      db.exec('DROP TABLE IF EXISTS record_owners')
    }
  } },
  { version: 64, module: 'core-chat', name: 'slack_group_channels', up(db) {
    ensureChannelsSchema(db)
  } },
  { version: 65, module: 'host-account', name: 'access_requests', up(db) {
    db.exec(CREATE_ACCESS_REQUESTS_SQL)
  } },
  { version: 66, module: 'core-file-system', name: 'page_revisions', up(db) {
    db.exec(CREATE_PAGE_REVISIONS_SQL)
  } },
  { version: 67, module: 'host-account', name: 'resource_activations', up(db) {
    db.exec(CREATE_RESOURCE_ACTIVATIONS_SQL)
  } },
  { version: 68, module: 'host-account', name: 'plugin.immutable-versions-and-user-installs', up(db) {
    db.exec(CREATE_PLUGIN_VERSION_STATE_SQL)
  } },
  { version: 69, module: 'host-account', name: 'plugin.public-submissions-and-releases', up(db) {
    db.exec(CREATE_PLUGIN_PUBLIC_SQL)
  } },
  { version: 70, module: 'core', name: 'concurrency_perf_indexes', up: (db) => {
    ensureConcurrencyPerfIndexes(db)
  } },
  { version: 71, module: 'core-editor', name: 'editor_blocks_ast_and_comments_sqlite', up: (db) => {
    ensureEditorBlockStorageSchema(db)
  } },
  { version: 72, module: 'core', name: 'cleanup_dead_tables_and_plugin_loads', up: (db) => {
    if (hasTable(db, 'plugin_loads') && hasTable(db, 'resource_activations')) {
      db.exec(`
        INSERT OR IGNORE INTO resource_activations
          (workspace_id, resource_kind, resource_id, scope_kind, account_id, agent_id, enabled, target_mode, agent_ids_json, updated_by, updated_at)
        SELECT
          workspace_id, 'plugin', plugin_id, 'account', account_id, '', 1, 'all', '[]', account_id, loaded_at
        FROM plugin_loads;
      `)
    }
    db.exec(`
      DROP TABLE IF EXISTS saved_view_tombstones;
      DROP TABLE IF EXISTS sync_ops;
      DROP TABLE IF EXISTS plugin_packages;
      DROP TABLE IF EXISTS plugin_audit_log;
      DROP TABLE IF EXISTS plugin_loads;
    `)
  } },
  { version: 73, module: 'core', name: 'concurrency_perf_indexes_v2', up: (db) => {
    ensureConcurrencyPerfIndexes(db)
  } },
  { version: 74, module: 'core', name: 'notices_and_content_turns_sqlite', up: (db) => {
    db.exec(CREATE_NOTICES_AND_CONTENT_TURNS_SQL)
  } },
  { version: 75, module: 'core', name: 'content_mentions_index', up: (db) => {
    db.exec(CREATE_CONTENT_MENTIONS_SQL)
    backfillContentMentions(db)
  } },
  { version: 76, module: 'core', name: 'concurrency_perf_indexes_v3', up: (db) => {
    ensureConcurrencyPerfIndexes(db)
  } },
  { version: 77, module: 'core', name: 'editor_yjs_tables', up: (db) => {
    db.exec(CREATE_EDITOR_YJS_SQL)
  } },
  { version: 78, module: 'core', name: 'mcp_servers_tables', up: (db) => {
    db.exec(CREATE_MCP_SERVERS_SQL)
  } },
  { version: 79, module: 'core-chat', name: 'account_chat_configs_table', up: (db) => {
    db.exec(CREATE_ACCOUNT_CHAT_CONFIGS_SQL)
  } },
  { version: 80, module: 'core', name: 'pg_sqlite_schema_parity_tables', up: (db) => {
    db.exec(CREATE_PARITY_TABLES_SQL)
    if (hasTable(db, 'agents')) {
      const cols = tableColumnNames(db, 'agents')
      if (!cols.includes('last_message_at')) {
        db.exec('ALTER TABLE agents ADD COLUMN last_message_at INTEGER NOT NULL DEFAULT 0')
      }
      if (!cols.includes('first_event_at')) {
        db.exec('ALTER TABLE agents ADD COLUMN first_event_at INTEGER NOT NULL DEFAULT 0')
      }
      db.exec('CREATE INDEX IF NOT EXISTS agents_last_message_at ON agents(last_message_at DESC, updated_at DESC)')
    }
  } },
  { version: 81, module: 'core', name: 'driver_owned_shares_comments_and_channel_fts', up: (db) => {
    ensureSharesSchema(db)
    ensureEditorBlockStorageSchema(db)
    ensureChannelsSchema(db)
  } },
  { version: 82, module: 'core', name: 'rename_agent_session_id_columns', up: (db) => {
    for (const tbl of ['content_turns', 'page_revisions', 'session_execution_leases'] as const) {
      if (!hasTable(db, tbl)) continue
      const cols = tableColumnNames(db, tbl)
      if (cols.includes('session_id') && !cols.includes('agent_id')) {
        db.exec(`ALTER TABLE ${tbl} RENAME COLUMN session_id TO agent_id`)
      }
    }
    if (hasTable(db, 'content_turns')) {
      db.exec(`
        DROP INDEX IF EXISTS idx_content_turns_session;
        CREATE INDEX IF NOT EXISTS idx_content_turns_agent ON content_turns(agent_id, created_at DESC);
      `)
    }

    const rewritePersonSessionId = (
      value: unknown,
      strictPersonContext: boolean,
    ): { value: unknown; changed: boolean } => {
      if (Array.isArray(value)) {
        let changed = false
        const next = value.map((item) => {
          const res = rewritePersonSessionId(item, strictPersonContext)
          if (res.changed) changed = true
          return res.value
        })
        return { value: changed ? next : value, changed }
      }
      if (!value || typeof value !== 'object') {
        return { value, changed: false }
      }
      const obj = value as Record<string, unknown>
      const isPersonObj =
        typeof obj.sessionId === 'string' &&
        (strictPersonContext ||
          obj.kind === 'agent' ||
          obj.kind === 'user' ||
          obj.kind === 'system' ||
          (typeof obj.name === 'string' && ('kind' in obj || 'mascot' in obj || 'accountId' in obj)))
      let changed = false
      const out: Record<string, unknown> = {}
      for (const [key, val] of Object.entries(obj)) {
        if (key === 'sessionId' && isPersonObj) {
          if (out.agentId === undefined && obj.agentId === undefined) {
            out.agentId = val
          }
          changed = true
          continue
        }
        const res = rewritePersonSessionId(val, false)
        if (res.changed) changed = true
        out[key] = res.value
      }
      return { value: changed ? out : value, changed }
    }

    const jsonTargets: ReadonlyArray<{ table: string; column: string; strictPersonContext: boolean }> = [
      { table: 'record_meta', column: 'created_by_json', strictPersonContext: true },
      { table: 'record_meta', column: 'updated_by_json', strictPersonContext: true },
      { table: 'tasks', column: 'creator_json', strictPersonContext: true },
      { table: 'tasks', column: 'assignee_json', strictPersonContext: true },
      { table: 'tag_record_values', column: 'tag_json', strictPersonContext: false },
      { table: 'tag_attr_index', column: 'val_text', strictPersonContext: false },
      { table: 'page_revisions', column: 'fields_json', strictPersonContext: false },
      { table: 'page_revisions', column: 'changes_json', strictPersonContext: false },
    ]

    for (const { table, column, strictPersonContext } of jsonTargets) {
      if (!hasTable(db, table)) continue
      if (!tableColumnNames(db, table).includes(column)) continue
      const rows = db
        .prepare(`SELECT rowid AS _rid, ${column} AS _val FROM ${table} WHERE ${column} LIKE '%"sessionId"%'`)
        .all() as Array<{ _rid: number; _val: string | null }>
      if (rows.length === 0) continue
      const updateStmt = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`)
      for (const row of rows) {
        if (typeof row._val !== 'string' || !row._val) continue
        try {
          const parsed = JSON.parse(row._val) as unknown
          const res = rewritePersonSessionId(parsed, strictPersonContext)
          if (res.changed) {
            updateStmt.run(JSON.stringify(res.value), row._rid)
          }
        } catch {
          /* preserve non-JSON text values untouched */
        }
      }
    }
  } },
  { version: 83, module: 'sessions', name: 'agent_read_cursors_table', up: (db) => {
    db.exec(CREATE_AGENT_READ_CURSORS_SQL)
  } },
  { version: 84, module: 'file-system', name: 'automations_and_webhooks_tables', up: (db) => {
    db.exec(CREATE_AUTOMATIONS_SQL)
  } },
]
