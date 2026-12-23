import { unwrapSqliteHandle } from './sqlite-pool.ts'
import { CREATE_CORE_DATA_SQL, CREATE_PARITY_TABLES_SQL } from './schema/core-tables.ts'
import { CREATE_ACCESS_REQUESTS_SQL, CREATE_COLLAB_SQL, CREATE_RESOURCE_ACTIVATIONS_SQL } from './schema/collab-tables.ts'
import {
  CREATE_EDITOR_SQL,
  CREATE_EDITOR_V2_SQL,
  CREATE_EDITOR_YJS_SQL,
  CREATE_PAGE_REVISIONS_SQL,
  dropLegacyEditorColumns,
  ensureEditorBlockStorageSchema,
} from './schema/editor-tables.ts'
import {
  CREATE_CHANNELS_SQL,
  ensureChannelMessagesFtsSchema,
  ensureChannelsSchema,
  invalidateChannelsSchemaCache,
} from './schema/channels-tables.ts'
import { CREATE_AUTOMATIONS_SQL } from './schema/automations-tables.ts'
import {
  CREATE_ACCOUNT_CHAT_CONFIGS_SQL,
  CREATE_AGENT_READ_CURSORS_SQL,
  CREATE_CONTENT_MENTIONS_SQL,
  CREATE_MCP_SERVERS_SQL,
  CREATE_NOTICES_AND_CONTENT_TURNS_SQL,
  CREATE_PLUGIN_PUBLIC_SQL,
  CREATE_PLUGIN_VERSION_STATE_SQL,
} from './schema/agents-and-misc.ts'
import {
  ensureConcurrencyPerfIndexes,
  ensurePagesPerfIndexes,
  ensureSharesSchema,
  rebuildPageBlockCollectionKeys,
} from './schema/indexes-and-patches.ts'
import { tableColumnNames, tableNames } from './schema/introspect.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

export const LATEST_BIU_SCHEMA = 84

export const CREATE_CORE_SQL = `${CREATE_CORE_DATA_SQL}\n${CREATE_COLLAB_SQL}`

export {
  CREATE_ACCESS_REQUESTS_SQL,
  CREATE_ACCOUNT_CHAT_CONFIGS_SQL,
  CREATE_AGENT_READ_CURSORS_SQL,
  CREATE_AUTOMATIONS_SQL,
  CREATE_CHANNELS_SQL,
  CREATE_CONTENT_MENTIONS_SQL,
  CREATE_EDITOR_V2_SQL,
  CREATE_EDITOR_YJS_SQL,
  CREATE_MCP_SERVERS_SQL,
  CREATE_NOTICES_AND_CONTENT_TURNS_SQL,
  CREATE_PAGE_REVISIONS_SQL,
  CREATE_PARITY_TABLES_SQL,
  CREATE_PLUGIN_PUBLIC_SQL,
  CREATE_PLUGIN_VERSION_STATE_SQL,
  CREATE_RESOURCE_ACTIVATIONS_SQL,
  dropLegacyEditorColumns,
  ensureChannelMessagesFtsSchema,
  ensureChannelsSchema,
  ensureConcurrencyPerfIndexes,
  ensureEditorBlockStorageSchema,
  ensurePagesPerfIndexes,
  ensureSharesSchema,
  invalidateChannelsSchemaCache,
  rebuildPageBlockCollectionKeys,
  tableColumnNames,
  tableNames,
}

const CREATE_LATEST_SQL = `${CREATE_CORE_SQL}\n${CREATE_EDITOR_SQL}\n${CREATE_EDITOR_V2_SQL}\n${CREATE_CHANNELS_SQL}\n${CREATE_AUTOMATIONS_SQL}\n${CREATE_ACCESS_REQUESTS_SQL}\n${CREATE_PAGE_REVISIONS_SQL}\n${CREATE_RESOURCE_ACTIVATIONS_SQL}\n${CREATE_PLUGIN_VERSION_STATE_SQL}\n${CREATE_PLUGIN_PUBLIC_SQL}\n${CREATE_NOTICES_AND_CONTENT_TURNS_SQL}\n${CREATE_CONTENT_MENTIONS_SQL}\n${CREATE_MCP_SERVERS_SQL}\n${CREATE_ACCOUNT_CHAT_CONFIGS_SQL}\n${CREATE_AGENT_READ_CURSORS_SQL}\n${CREATE_PARITY_TABLES_SQL}`

function applyLatestSchemaPatches(db: DatabaseSync) {
  rebuildPageBlockCollectionKeys(db)
  dropLegacyEditorColumns(db)
  ensurePagesPerfIndexes(db)
  ensureSharesSchema(db)
  ensureChannelsSchema(db)
  ensureConcurrencyPerfIndexes(db)
  ensureEditorBlockStorageSchema(db)
}

const ensuredAssetSchemaDbs = new WeakSet<DatabaseSync>()
const REQUIRED_ASSET_TABLES = ['attachments', 'banner_gallery', 'block_refs', 'content_refs', 'record_banners'] as const

export function markBiuAssetSchemaReady(db: DatabaseSync) {
  ensuredAssetSchemaDbs.add(db)
  const raw = unwrapSqliteHandle(db)
  if (raw !== db) ensuredAssetSchemaDbs.add(raw)
}

function isBiuAssetSchemaReady(db: DatabaseSync): boolean {
  if (ensuredAssetSchemaDbs.has(db)) return true
  const raw = unwrapSqliteHandle(db)
  return raw !== db && ensuredAssetSchemaDbs.has(raw)
}

export function hasRequiredAssetTables(db: DatabaseSync): boolean {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('attachments', 'banner_gallery', 'block_refs', 'content_refs', 'record_banners')`,
    )
    .all() as Array<{ name: string }>
  return rows.length === REQUIRED_ASSET_TABLES.length
}

export function createLatestSchema(db: DatabaseSync) {
  db.exec(CREATE_LATEST_SQL)
  applyLatestSchemaPatches(db)
  markBiuAssetSchemaReady(db)
}

/** Shared tables used by assets. Prefer migrateBiu(); kept for adopt paths that only need refs. */
export function ensureBiuAssetSchema(db: DatabaseSync) {
  if (isBiuAssetSchemaReady(db)) return
  if (!hasRequiredAssetTables(db)) {
    db.exec(CREATE_LATEST_SQL)
  }
  try {
    const cols = tableColumnNames(db, 'attachments')
    if (cols.length > 0 && !cols.includes('storage')) {
      db.exec(`ALTER TABLE attachments ADD COLUMN storage TEXT NOT NULL DEFAULT 'hash'`)
    }
    db.exec(`CREATE INDEX IF NOT EXISTS attachments_storage ON attachments(storage)`)
    const legacy = db
      .prepare(`SELECT 1 AS ok FROM attachments WHERE storage IN ('cas', '', 'doc') LIMIT 1`)
      .get() as { ok?: number } | undefined
    if (legacy) {
      db.exec(`UPDATE attachments SET storage = 'hash' WHERE storage IN ('cas', '')`)
      db.exec(`UPDATE attachments SET storage = 'name' WHERE storage = 'doc'`)
    }
    markBiuAssetSchemaReady(db)
  } catch {
    /* dummy sqlite */
  }
}
