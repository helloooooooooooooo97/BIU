import { CREATE_CORE_SQL, tableColumnNames, tableNames } from '../biu-schema.ts'
import {
  addColumn,
  dropColumn,
  hasTable,
  remapCollectionPath,
  remapSessionsCollectionToAgents,
  renameColumn,
  renameSessionsTableToAgents,
  renameTable,
  type Migration,
} from './helpers.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

function rewriteFacetToken(value: string) {
  if (value === 'facet') return 'tag'
  if (value === 'facetId') return 'tagId'
  if (value.startsWith('facet::')) return `tag::${value.slice('facet::'.length)}`
  if (value === '/facets' || value.startsWith('/facets/')) return `/tags${value.slice('/facets'.length)}`
  return value
}

function rewriteFacetJson(value: unknown): unknown {
  if (typeof value === 'string') return rewriteFacetToken(value)
  if (Array.isArray(value)) return value.map(rewriteFacetJson)
  if (!value || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const nextKey = rewriteFacetToken(key)
    let next = rewriteFacetJson(item)
    if (nextKey === 'type' && (item === 'facet' || item === 'tag')) next = 'tag'
    out[nextKey] = next
  }
  return out
}

function migrateFacetNameToTag(db: DatabaseSync) {
  renameTable(db, 'facets', 'tags')
  renameTable(db, 'facet_stamps', 'tag_stamps')
  renameTable(db, 'facet_record_values', 'tag_record_values')
  renameColumn(db, 'tag_stamps', 'facet_id', 'tag_id')
  renameColumn(db, 'tag_record_values', 'facet_json', 'tag_json')
  renameColumn(db, 'tasks', 'facet_json', 'tag_json')
  db.exec('DROP INDEX IF EXISTS facets_label')
  db.exec('DROP INDEX IF EXISTS facet_stamps_facet')
  db.exec('DROP INDEX IF EXISTS facet_stamps_record')
  if (hasTable(db, 'tags')) db.exec('CREATE INDEX IF NOT EXISTS tags_label ON tags(label)')
  if (hasTable(db, 'tag_stamps')) {
    db.exec('CREATE INDEX IF NOT EXISTS tag_stamps_tag ON tag_stamps(tag_id)')
    db.exec('CREATE INDEX IF NOT EXISTS tag_stamps_record ON tag_stamps(collection, record_id)')
  }
  remapCollectionPath(db, '/facets', '/tags')
  if (hasTable(db, 'tags')) {
    const packs = db.prepare('SELECT id, fields_json FROM tags').all() as Array<{ id: string; fields_json: string }>
    const save = db.prepare('UPDATE tags SET fields_json = ? WHERE id = ?')
    for (const pack of packs) {
      try {
        const next = rewriteFacetJson(JSON.parse(pack.fields_json || '[]'))
        save.run(JSON.stringify(next), pack.id)
      } catch {
        /* keep */
      }
    }
  }
  if (hasTable(db, 'saved_views')) {
    const rows = db.prepare('SELECT collection, view_id, payload_json FROM saved_views').all() as Array<{
      collection: string
      view_id: string
      payload_json: string
    }>
    const save = db.prepare('UPDATE saved_views SET payload_json = ? WHERE collection = ? AND view_id = ?')
    for (const row of rows) {
      try {
        const next = JSON.stringify(rewriteFacetJson(JSON.parse(row.payload_json || '{}')))
        if (next !== row.payload_json) save.run(next, row.collection, row.view_id)
      } catch {
        /* keep */
      }
    }
  }
  if (hasTable(db, 'agents') && tableColumnNames(db, 'agents').includes('config_json')) {
    const rows = db.prepare('SELECT id, config_json FROM agents').all() as Array<{ id: string; config_json: string | null }>
    const save = db.prepare('UPDATE agents SET config_json = ? WHERE id = ?')
    for (const row of rows) {
      if (!row.config_json) continue
      try {
        const parsed = JSON.parse(row.config_json) as Record<string, unknown>
        if (!('facet' in parsed) && !JSON.stringify(parsed).includes('facet')) continue
        const next = rewriteFacetJson(parsed)
        save.run(JSON.stringify(next), row.id)
      } catch {
        /* keep */
      }
    }
  }
}

const RESERVED_FACET_FIELD_NAMES = new Set(
  [
    'id',
    'title',
    'createdAt',
    'updatedAt',
    'content',
    'emoji',
    'parentId',
    'dependsOn',
    'createdBy',
    'updatedBy',
    'facet',
    'tags',
    '标题',
    '创建时间',
    '更新时间',
    '内容',
    '图标',
    '标签',
    '父级',
    '依赖',
    '创建人',
    '编辑人',
  ].map((name) => name.toLowerCase()),
)

function isMigratableFacetFieldName(name: string) {
  const next = name.trim()
  if (!next || next.length > 64) return false
  if (next.includes('::') || /[/\\]/.test(next) || /[\u0000-\u001f]/.test(next)) return false
  return !RESERVED_FACET_FIELD_NAMES.has(next.toLowerCase())
}

function migrateFacetFieldIdentity(db: DatabaseSync) {
  const names = tableNames(db)
  const packTable = names.includes('facets') ? 'facets' : names.includes('tags') ? 'tags' : ''
  if (!packTable) return
  const remaps = new Map<string, Map<string, string>>()
  const packs = db.prepare(`SELECT id, fields_json FROM ${packTable}`).all() as Array<{ id: string; fields_json: string }>
  const save = db.prepare(`UPDATE ${packTable} SET fields_json = ? WHERE id = ?`)
  for (const pack of packs) {
    let listed: unknown = []
    try {
      listed = JSON.parse(pack.fields_json || '[]')
    } catch {
      continue
    }
    if (!Array.isArray(listed)) continue
    const fields: unknown[] = []
    const seen = new Set<string>()
    const map = new Map<string, string>()
    for (const item of listed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const row = item as Record<string, unknown>
      const oldKey = String(row.key ?? '').trim()
      const label = String(row.label ?? '').trim()
      const want = [label, oldKey].find((name) => isMigratableFacetFieldName(name)) ?? ''
      if (!want) continue
      const taken = seen.has(want.toLowerCase())
      const dest = taken ? [...map.values()].find((name) => name.toLowerCase() === want.toLowerCase()) ?? want : want
      if (!taken) {
        seen.add(want.toLowerCase())
        const next: Record<string, unknown> = { key: dest, type: row.type }
        if (row.writable === false) next.writable = false
        if (Array.isArray(row.enum)) next.enum = row.enum
        if (row.enumLabels && typeof row.enumLabels === 'object') next.enumLabels = row.enumLabels
        fields.push(next)
      }
      if (oldKey && oldKey !== dest) map.set(oldKey, dest)
    }
    save.run(JSON.stringify(fields), pack.id)
    if (map.size) remaps.set(pack.id, map)
  }
  if (!remaps.size) return
  const valueTable = names.includes('facet_record_values') ? 'facet_record_values' : names.includes('tag_record_values') ? 'tag_record_values' : ''
  const valueCol = valueTable === 'tag_record_values' ? 'tag_json' : 'facet_json'
  if (valueTable) {
    const rows = db.prepare(`SELECT collection, record_id, ${valueCol} AS facet_json FROM ${valueTable}`).all() as Array<{
      collection: string
      record_id: string
      facet_json: string
    }>
    const put = db.prepare(`UPDATE ${valueTable} SET ${valueCol} = ? WHERE collection = ? AND record_id = ?`)
    for (const row of rows) {
      let parsed: unknown
      try {
        parsed = JSON.parse(row.facet_json || '{}')
      } catch {
        continue
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const rec = parsed as { tags?: unknown; values?: unknown }
      if (!rec.values || typeof rec.values !== 'object' || Array.isArray(rec.values)) continue
      let changed = false
      const values: Record<string, Record<string, unknown>> = {}
      for (const [packId, bag] of Object.entries(rec.values as Record<string, unknown>)) {
        if (!bag || typeof bag !== 'object' || Array.isArray(bag)) {
          values[packId] = bag as Record<string, unknown>
          continue
        }
        const map = remaps.get(packId)
        if (!map) {
          values[packId] = bag as Record<string, unknown>
          continue
        }
        const next: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(bag as Record<string, unknown>)) {
          const dest = map.get(key) ?? key
          if (dest !== key) changed = true
          if (dest in next && (next[dest] != null && next[dest] !== '')) continue
          next[dest] = value
        }
        values[packId] = next
      }
      if (changed) put.run(JSON.stringify({ ...rec, values }), row.collection, row.record_id)
    }
  }
  if (!tableNames(db).includes('saved_views')) return
  const views = db.prepare('SELECT collection, view_id, payload_json FROM saved_views').all() as Array<{
    collection: string
    view_id: string
    payload_json: string
  }>
  const saveView = db.prepare('UPDATE saved_views SET payload_json = ? WHERE collection = ? AND view_id = ?')
  const rewrite = (value: unknown): unknown => {
    if (typeof value === 'string') {
      const prefix = value.startsWith('tag::') ? 'tag::' : value.startsWith('facet::') ? 'facet::' : ''
      if (!prefix) return value
      const rest = value.slice(prefix.length)
      const split = rest.indexOf('::')
      if (split <= 0) return value
      const packId = rest.slice(0, split)
      const fieldKey = rest.slice(split + 2)
      const dest = remaps.get(packId)?.get(fieldKey)
      return dest ? `${prefix}${packId}::${dest}` : value
    }
    if (Array.isArray(value)) return value.map(rewrite)
    if (!value || typeof value !== 'object') return value
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[String(rewrite(key))] = rewrite(item)
    }
    return out
  }
  for (const row of views) {
    let parsed: unknown
    try {
      parsed = JSON.parse(row.payload_json || '{}')
    } catch {
      continue
    }
    const next = rewrite(parsed)
    const encoded = JSON.stringify(next)
    if (encoded !== row.payload_json) saveView.run(encoded, row.collection, row.view_id)
  }
}

export const MIGRATIONS_V31_V55: Migration[] = [
  { version: 31, module: 'host-account', name: 'account.sessions-and-mcp', up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS auth_sessions (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        device_name TEXT NOT NULL DEFAULT '',
        expires_at INTEGER,
        revoked_at INTEGER,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS auth_sessions_account ON auth_sessions(account_id, revoked_at);
      CREATE TABLE IF NOT EXISTS mcp_credentials (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        account_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        allowed_tools TEXT NOT NULL DEFAULT '',
        expires_at INTEGER,
        revoked_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mcp_credentials_member ON mcp_credentials(account_id, workspace_id);
    `)
  } },
  { version: 32, module: 'host-account', name: 'account.mcp-audit', up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        credential_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        success INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mcp_audit_workspace ON mcp_audit_log(workspace_id, created_at);
    `)
  } },
  { version: 33, module: 'host-account', name: 'instance.roles-and-plugin-access', up: (db) => {
    // These tables are part of CREATE_CORE_SQL so fresh databases and upgraded
    // databases always receive exactly the same contract.
    db.exec(CREATE_CORE_SQL)
  } },
  { version: 34, module: 'host-account', name: 'account.force-initial-password-change', up: (db) => {
    addColumn(db, 'accounts', 'must_change_password', 'must_change_password INTEGER NOT NULL DEFAULT 0')
  } },
  { version: 35, module: 'host-account', name: 'access.view-collaborators', up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS view_grants (
        workspace_id TEXT NOT NULL,
        collection TEXT NOT NULL,
        view_id TEXT NOT NULL,
        subject_type TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        role TEXT NOT NULL,
        granted_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, collection, view_id, subject_type, subject_id)
      );
      CREATE INDEX IF NOT EXISTS view_grants_subject
        ON view_grants(workspace_id, subject_type, subject_id);
    `)
    addColumn(db, 'workspace_invites', 'view_id', "view_id TEXT NOT NULL DEFAULT ''")
  } },
  { version: 36, module: 'host-account', name: 'plugin.per-user-load', up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_loads (
        workspace_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        loaded_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, account_id, plugin_id)
      );
      CREATE INDEX IF NOT EXISTS plugin_loads_plugin ON plugin_loads(plugin_id);
    `)
  } },
  { version: 37, module: 'host-account', name: 'drop.instance.roles', up: (db) => {
    db.exec(`
      DROP INDEX IF EXISTS instance_role_members_account;
      DROP INDEX IF EXISTS instance_role_permissions_permission;
      DROP TABLE IF EXISTS instance_role_members;
      DROP TABLE IF EXISTS instance_role_permissions;
      DROP TABLE IF EXISTS instance_roles;
    `)
  } },
  { version: 38, module: 'host-account', name: 'local-cloud.identity-boundary', up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS cloud_connections (
        local_account_id TEXT PRIMARY KEY,
        origin TEXT NOT NULL,
        remote_account_id TEXT NOT NULL,
        remote_name TEXT NOT NULL DEFAULT '',
        remote_email TEXT NOT NULL DEFAULT '',
        token TEXT NOT NULL,
        connected_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspace_place (
        workspace_id TEXT PRIMARY KEY,
        place TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS workspace_place_place ON workspace_place(place);
      CREATE TABLE IF NOT EXISTS session_execution_leases (
        session_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        lease_id TEXT NOT NULL UNIQUE,
        executor_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS session_execution_leases_expiry ON session_execution_leases(expires_at);
    `)
  } },
  { version: 39, module: 'host-account', name: 'account.password-recall', up: (db) => {
    addColumn(db, 'accounts', 'password_recall', `password_recall TEXT NOT NULL DEFAULT ''`)
  } },
  { version: 40, module: 'host-account', name: 'cloud.many-accounts', up: (db) => {
    db.exec(`
      CREATE TABLE cloud_connections_v40 (
        local_account_id TEXT NOT NULL,
        origin TEXT NOT NULL,
        remote_account_id TEXT NOT NULL,
        remote_name TEXT NOT NULL DEFAULT '',
        remote_email TEXT NOT NULL DEFAULT '',
        token TEXT NOT NULL,
        connected_at INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (local_account_id, origin, remote_account_id)
      );
      INSERT INTO cloud_connections_v40
        (local_account_id, origin, remote_account_id, remote_name, remote_email, token, connected_at, active)
      SELECT local_account_id, origin, remote_account_id, remote_name, remote_email, token, connected_at, 1
      FROM cloud_connections;
      DROP TABLE cloud_connections;
      ALTER TABLE cloud_connections_v40 RENAME TO cloud_connections;
      CREATE INDEX IF NOT EXISTS cloud_connections_active ON cloud_connections(local_account_id, active);
    `)
  } },
  { version: 41, module: 'host-sessions', name: 'collection.sessions-to-agents', up: (db) => {
    remapSessionsCollectionToAgents(db)
  } },
  { version: 42, module: 'host-sessions', name: 'table.sessions-to-agents', up: (db) => {
    renameSessionsTableToAgents(db)
  } },
  { version: 43, module: 'core-file-system', name: 'facet.field.identity', up: (db) => {
    migrateFacetFieldIdentity(db)
  } },
  { version: 44, module: 'core-file-system', name: 'facet-to-tag', up: (db) => {
    migrateFacetNameToTag(db)
  } },
  { version: 45, module: 'core-file-system', name: 'tag.views', up: (db) => {
    addColumn(db, 'tags', 'views_json', `views_json TEXT NOT NULL DEFAULT '[]'`)
    db.exec(`
      CREATE TABLE IF NOT EXISTS tag_docs (
        name TEXT PRIMARY KEY,
        tag_id TEXT NOT NULL,
        body TEXT NOT NULL,
        etag TEXT NOT NULL,
        mime TEXT NOT NULL DEFAULT 'text/plain; charset=utf-8'
      );
      CREATE INDEX IF NOT EXISTS tag_docs_tag ON tag_docs(tag_id);
    `)
  } },
  { version: 46, module: 'host-account', name: 'drop.resource-ownership', up: (db) => {
    dropColumn(db, 'resource_policies', 'ownership')
  } },
  { version: 47, module: 'core-page', name: 'page.views', up: (db) => {
    addColumn(db, 'pages', 'views_json', `views_json TEXT NOT NULL DEFAULT '[]'`)
    addColumn(db, 'pages', 'prop_views_json', `prop_views_json TEXT NOT NULL DEFAULT '[]'`)
    addColumn(db, 'pages', 'layouts_json', `layouts_json TEXT NOT NULL DEFAULT '[]'`)
  } },
  { version: 48, module: 'core-file-system', name: 'record.views', up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS record_views (
        collection TEXT NOT NULL,
        record_id TEXT NOT NULL,
        views_json TEXT NOT NULL DEFAULT '[]',
        prop_views_json TEXT NOT NULL DEFAULT '[]',
        layouts_json TEXT NOT NULL DEFAULT '[]',
        PRIMARY KEY (collection, record_id)
      )
    `)
    dropColumn(db, 'pages', 'views_json')
    dropColumn(db, 'pages', 'prop_views_json')
    dropColumn(db, 'pages', 'layouts_json')
    dropColumn(db, 'tags', 'views_json')
    dropColumn(db, 'tags', 'prop_views_json')
  } },
  { version: 49, module: 'core-file-system', name: 'drop.tag-docs', up: (db) => {
    if (hasTable(db, 'tag_docs')) db.exec('DROP TABLE tag_docs')
  } },
  { version: 50, module: 'host-account', name: 'account.avatar', up: (db) => {
    addColumn(db, 'accounts', 'avatar', `avatar TEXT NOT NULL DEFAULT ''`)
  } },
  { version: 51, module: 'core-file-system', name: 'saved-views.workspace-isolation', up: (db) => {
    if (hasTable(db, 'saved_views') && !tableColumnNames(db, 'saved_views').includes('workspace_id')) {
      db.exec(`
        CREATE TABLE saved_views_v51 (
          workspace_id TEXT NOT NULL DEFAULT '',
          collection TEXT NOT NULL,
          view_id TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (workspace_id, collection, view_id)
        );
        INSERT INTO saved_views_v51 (workspace_id, collection, view_id, payload_json, updated_at)
        SELECT '', collection, view_id, payload_json, updated_at FROM saved_views;
        DROP TABLE saved_views;
        ALTER TABLE saved_views_v51 RENAME TO saved_views;
      `)
    }
    if (hasTable(db, 'saved_view_tombstones') && !tableColumnNames(db, 'saved_view_tombstones').includes('workspace_id')) {
      db.exec(`
        CREATE TABLE saved_view_tombstones_v51 (
          workspace_id TEXT NOT NULL DEFAULT '',
          collection TEXT NOT NULL,
          view_id TEXT NOT NULL,
          deleted_at INTEGER NOT NULL,
          PRIMARY KEY (workspace_id, collection, view_id)
        );
        INSERT INTO saved_view_tombstones_v51 (workspace_id, collection, view_id, deleted_at)
        SELECT '', collection, view_id, deleted_at FROM saved_view_tombstones;
        DROP TABLE saved_view_tombstones;
        ALTER TABLE saved_view_tombstones_v51 RENAME TO saved_view_tombstones;
      `)
    }
  } },
  { version: 52, module: 'host-account', name: 'grants.effect', up: (db) => {
    addColumn(db, 'record_grants', 'effect', `effect TEXT NOT NULL DEFAULT 'allow'`)
    addColumn(db, 'view_grants', 'effect', `effect TEXT NOT NULL DEFAULT 'allow'`)
  } },
  { version: 53, module: 'host-account', name: 'view-grants.columns', up: (db) => {
    addColumn(db, 'view_grants', 'readable_columns', `readable_columns TEXT`)
    addColumn(db, 'view_grants', 'writable_columns', `writable_columns TEXT`)
    addColumn(db, 'view_grants', 'denied_columns', `denied_columns TEXT`)
  } },
  { version: 54, module: 'host-account', name: 'actor-scopes', up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS actor_scopes (
        workspace_id TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        issuer_id TEXT NOT NULL,
        allowed_collections TEXT,
        allowed_views TEXT,
        max_role TEXT NOT NULL DEFAULT 'editor',
        expires_at INTEGER,
        revoked_at INTEGER,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, actor_type, actor_id)
      );
      CREATE INDEX IF NOT EXISTS actor_scopes_issuer
        ON actor_scopes(workspace_id, issuer_id);
    `)
  } },
  { version: 55, module: 'host-account', name: 'view-grants.pk-granted-by', up: (db) => {
    if (!hasTable(db, 'view_grants')) return
    db.exec(`
      CREATE TABLE view_grants_v55 (
        workspace_id TEXT NOT NULL,
        collection TEXT NOT NULL,
        view_id TEXT NOT NULL,
        subject_type TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        role TEXT NOT NULL,
        effect TEXT NOT NULL DEFAULT 'allow',
        readable_columns TEXT,
        writable_columns TEXT,
        denied_columns TEXT,
        granted_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, collection, view_id, subject_type, subject_id, granted_by)
      );
      INSERT OR REPLACE INTO view_grants_v55
        (workspace_id, collection, view_id, subject_type, subject_id, role, effect, readable_columns, writable_columns, denied_columns, granted_by, created_at)
      SELECT workspace_id, collection, view_id, subject_type, subject_id, role,
             COALESCE(effect, 'allow'), readable_columns, writable_columns, denied_columns,
             COALESCE(granted_by, ''), created_at
      FROM view_grants;
      DROP TABLE view_grants;
      ALTER TABLE view_grants_v55 RENAME TO view_grants;
      CREATE INDEX IF NOT EXISTS view_grants_subject
        ON view_grants(workspace_id, subject_type, subject_id);
    `)
  } },
]
