import { isPostgresHandle } from '../sqlite-pool.ts'
import { hasTable, tableColumnNames } from './introspect.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

/** Recreate page-block tables with collection in the primary key. Idempotent. */
export function rebuildPageBlockCollectionKeys(db: DatabaseSync) {
  if (!hasTable(db, 'page_block_index')) {
    db.exec(`
      CREATE TABLE page_block_index (
        collection TEXT NOT NULL,
        page_id TEXT NOT NULL,
        block_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        plugin TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        page_title TEXT NOT NULL DEFAULT '',
        data_json TEXT NOT NULL,
        page_created_at INTEGER NOT NULL DEFAULT 0,
        page_updated_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (collection, page_id, block_id)
      );
      CREATE INDEX IF NOT EXISTS page_block_index_page ON page_block_index(collection, page_id);
    `)
  } else if (!tableColumnNames(db, 'page_block_index').includes('collection')) {
    db.exec('DROP INDEX IF EXISTS page_block_index_page')
    db.exec(`
      CREATE TABLE page_block_index_new (
        collection TEXT NOT NULL,
        page_id TEXT NOT NULL,
        block_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        plugin TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        page_title TEXT NOT NULL DEFAULT '',
        data_json TEXT NOT NULL,
        page_created_at INTEGER NOT NULL DEFAULT 0,
        page_updated_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (collection, page_id, block_id)
      );
      INSERT INTO page_block_index_new (
        collection, page_id, block_id, kind, plugin, title, page_title, data_json, page_created_at, page_updated_at
      )
      SELECT '/pages', page_id, block_id, kind, plugin, title, page_title, data_json, page_created_at, page_updated_at
      FROM page_block_index;
      DROP TABLE page_block_index;
      ALTER TABLE page_block_index_new RENAME TO page_block_index;
      CREATE INDEX IF NOT EXISTS page_block_index_page ON page_block_index(collection, page_id);
    `)
  }
  if (!hasTable(db, 'page_block_cover')) {
    db.exec(`
      CREATE TABLE page_block_cover (
        collection TEXT NOT NULL,
        page_id TEXT NOT NULL,
        page_updated_at INTEGER NOT NULL,
        PRIMARY KEY (collection, page_id)
      );
    `)
  } else if (!tableColumnNames(db, 'page_block_cover').includes('collection')) {
    db.exec(`
      CREATE TABLE page_block_cover_new (
        collection TEXT NOT NULL,
        page_id TEXT NOT NULL,
        page_updated_at INTEGER NOT NULL,
        PRIMARY KEY (collection, page_id)
      );
      INSERT INTO page_block_cover_new (collection, page_id, page_updated_at)
      SELECT '/pages', page_id, page_updated_at FROM page_block_cover;
      DROP TABLE page_block_cover;
      ALTER TABLE page_block_cover_new RENAME TO page_block_cover;
    `)
  }
}

export function ensurePagesPerfIndexes(db: DatabaseSync) {
  if (hasTable(db, 'pages')) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS pages_updated_at ON pages(updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS pages_created_at ON pages(created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS pages_title ON pages(title COLLATE NOCASE, id);
      CREATE INDEX IF NOT EXISTS pages_parent_id ON pages(parent_id);
      CREATE INDEX IF NOT EXISTS pages_parent_updated ON pages(parent_id, updated_at DESC, id DESC);
    `)
    if (!isPostgresHandle(db)) {
      const ftsRow = db
        .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'pages_fts' LIMIT 1`)
        .get() as { sql?: string } | undefined
      const ftsSql = String(ftsRow?.sql ?? '')
      const hasTrigramBodyFts = Boolean(ftsRow && /\btrigram\b/i.test(ftsSql) && /\bbody\b/i.test(ftsSql))
      const hasEditorContentTable = hasTable(db, 'editor_content')
      try {
        if (!hasTrigramBodyFts) {
          db.exec(`
            DROP TRIGGER IF EXISTS pages_fts_ai;
            DROP TRIGGER IF EXISTS pages_fts_ad;
            DROP TRIGGER IF EXISTS pages_fts_au;
            DROP TRIGGER IF EXISTS pages_fts_ec_ai;
            DROP TRIGGER IF EXISTS pages_fts_ec_au;
            DROP TRIGGER IF EXISTS pages_fts_ec_ad;
            DROP TABLE IF EXISTS pages_fts;
          `)
        }
        db.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
            id UNINDEXED,
            title,
            body,
            tokenize='trigram'
          );
        `)
        if (hasEditorContentTable) {
          db.exec(`
            CREATE TRIGGER IF NOT EXISTS pages_fts_ai AFTER INSERT ON pages BEGIN
              INSERT INTO pages_fts(id, title, body)
              VALUES (
                new.id,
                new.title,
                COALESCE((SELECT substr(body, 1, 8000) FROM editor_content WHERE collection = '/pages' AND record_id = new.id), '')
              );
            END;
            CREATE TRIGGER IF NOT EXISTS pages_fts_ad AFTER DELETE ON pages BEGIN
              DELETE FROM pages_fts WHERE id = old.id;
            END;
            CREATE TRIGGER IF NOT EXISTS pages_fts_au AFTER UPDATE OF title ON pages BEGIN
              DELETE FROM pages_fts WHERE id = old.id;
              INSERT INTO pages_fts(id, title, body)
              VALUES (
                new.id,
                new.title,
                COALESCE((SELECT substr(body, 1, 8000) FROM editor_content WHERE collection = '/pages' AND record_id = new.id), '')
              );
            END;
            CREATE TRIGGER IF NOT EXISTS pages_fts_ec_ai AFTER INSERT ON editor_content
            WHEN new.collection = '/pages' BEGIN
              DELETE FROM pages_fts WHERE id = new.record_id;
              INSERT INTO pages_fts(id, title, body)
              SELECT id, title, substr(new.body, 1, 8000) FROM pages WHERE id = new.record_id;
            END;
            CREATE TRIGGER IF NOT EXISTS pages_fts_ec_au AFTER UPDATE OF body ON editor_content
            WHEN new.collection = '/pages' BEGIN
              DELETE FROM pages_fts WHERE id = new.record_id;
              INSERT INTO pages_fts(id, title, body)
              SELECT id, title, substr(new.body, 1, 8000) FROM pages WHERE id = new.record_id;
            END;
            CREATE TRIGGER IF NOT EXISTS pages_fts_ec_ad AFTER DELETE ON editor_content
            WHEN old.collection = '/pages' BEGIN
              DELETE FROM pages_fts WHERE id = old.record_id;
              INSERT INTO pages_fts(id, title, body)
              SELECT id, title, '' FROM pages WHERE id = old.record_id;
            END;
          `)
        } else {
          db.exec(`
            CREATE TRIGGER IF NOT EXISTS pages_fts_ai AFTER INSERT ON pages BEGIN
              INSERT INTO pages_fts(id, title, body) VALUES (new.id, new.title, '');
            END;
            CREATE TRIGGER IF NOT EXISTS pages_fts_ad AFTER DELETE ON pages BEGIN
              DELETE FROM pages_fts WHERE id = old.id;
            END;
            CREATE TRIGGER IF NOT EXISTS pages_fts_au AFTER UPDATE OF title ON pages BEGIN
              DELETE FROM pages_fts WHERE id = old.id;
              INSERT INTO pages_fts(id, title, body) VALUES (new.id, new.title, '');
            END;
          `)
        }
        if (!hasTrigramBodyFts) {
          const hasPages = db.prepare('SELECT 1 FROM pages LIMIT 1').get()
          if (hasPages) {
            if (hasEditorContentTable) {
              db.exec(`
                INSERT INTO pages_fts(id, title, body)
                SELECT p.id, p.title, COALESCE(substr(ec.body, 1, 8000), '')
                FROM pages p
                LEFT JOIN editor_content ec ON ec.collection = '/pages' AND ec.record_id = p.id
              `)
            } else {
              db.exec(`INSERT INTO pages_fts(id, title, body) SELECT id, title, '' FROM pages`)
            }
          }
        }
      } catch {
        /* FTS5 unavailable in custom SQLite build */
      }
    }
  }
  if (hasTable(db, 'record_meta')) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS record_meta_deleted ON record_meta(collection, deleted_at);
      CREATE INDEX IF NOT EXISTS record_meta_deleted_cover ON record_meta(collection, deleted_at, record_id);
      CREATE INDEX IF NOT EXISTS record_meta_deleted_lookup ON record_meta(collection, record_id) WHERE deleted_at IS NOT NULL;
    `)
  }
  if (hasTable(db, 'agents')) {
    db.exec(`CREATE INDEX IF NOT EXISTS agents_updated_at ON agents(updated_at DESC, id DESC);`)
  }
  if (hasTable(db, 'page_block_index') && tableColumnNames(db, 'page_block_index').includes('collection')) {
    db.exec(`CREATE INDEX IF NOT EXISTS page_block_index_updated ON page_block_index(page_updated_at DESC, collection, page_id, block_id);`)
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS tag_attr_index (
      collection TEXT NOT NULL,
      pack_id TEXT NOT NULL,
      field_key TEXT NOT NULL,
      record_id TEXT NOT NULL,
      val_text TEXT NOT NULL DEFAULT '',
      val_num REAL,
      PRIMARY KEY (collection, pack_id, field_key, record_id)
    );
    CREATE INDEX IF NOT EXISTS tag_attr_text ON tag_attr_index(collection, pack_id, field_key, val_text, record_id);
    CREATE INDEX IF NOT EXISTS tag_attr_num ON tag_attr_index(collection, pack_id, field_key, val_num, record_id);
    CREATE INDEX IF NOT EXISTS tag_attr_pack_field_val ON tag_attr_index(pack_id, field_key, val_text);
  `)
}

/** 幂等补齐多用户并发场景高频查询所需二级索引。 */
export function ensureConcurrencyPerfIndexes(db: DatabaseSync) {
  if (hasTable(db, 'attachments')) {
    const cols = tableColumnNames(db, 'attachments')
    if (cols.includes('storage')) {
      db.exec(`CREATE INDEX IF NOT EXISTS attachments_storage ON attachments(storage);`)
    }
  }
  if (hasTable(db, 'access_requests')) {
    db.exec(`CREATE INDEX IF NOT EXISTS access_requests_workspace_status ON access_requests(workspace_id, status, created_at DESC);`)
  }
  if (hasTable(db, 'resource_policies')) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS resource_policies_lookup ON resource_policies(collection, record_id);
      CREATE INDEX IF NOT EXISTS resource_policies_parent_record ON resource_policies(workspace_id, parent_record_id);
      CREATE INDEX IF NOT EXISTS resource_policies_owner ON resource_policies(workspace_id, owner_account_id);
    `)
  }
  if (hasTable(db, 'resource_activations')) {
    db.exec(`CREATE INDEX IF NOT EXISTS resource_activations_account ON resource_activations(workspace_id, resource_kind, account_id);`)
  }
  if (hasTable(db, 'content_refs')) {
    db.exec(`CREATE INDEX IF NOT EXISTS content_refs_name ON content_refs(name);`)
  }
  if (hasTable(db, 'block_refs')) {
    db.exec(`CREATE INDEX IF NOT EXISTS block_refs_name ON block_refs(name);`)
  }
  if (hasTable(db, 'tag_attr_index')) {
    db.exec(`CREATE INDEX IF NOT EXISTS tag_attr_index_record ON tag_attr_index(collection, record_id);`)
  }
  if (hasTable(db, 'record_meta')) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS record_meta_deleted_at ON record_meta(deleted_at DESC) WHERE deleted_at > 0;
      CREATE INDEX IF NOT EXISTS record_meta_deleted_cover ON record_meta(collection, deleted_at, record_id);
      CREATE INDEX IF NOT EXISTS record_meta_deleted_lookup ON record_meta(collection, record_id) WHERE deleted_at IS NOT NULL;
    `)
  }
  if (hasTable(db, 'editor_content')) {
    db.exec(`CREATE INDEX IF NOT EXISTS editor_content_col_updated ON editor_content(collection, updated_at);`)
  }
  if (hasTable(db, 'page_block_cover')) {
    db.exec(`CREATE INDEX IF NOT EXISTS page_block_cover_updated ON page_block_cover(page_updated_at);`)
  }
  if (hasTable(db, 'shares')) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS shares_record_lookup ON shares(kind, collection, record_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS shares_workspace_creator ON shares(workspace_id, created_by);
    `)
  }
  if (hasTable(db, 'record_grants')) {
    db.exec(`CREATE INDEX IF NOT EXISTS record_grants_ws_col_subj ON record_grants(workspace_id, collection, subject_type);`)
  }
}

/** 幂等补齐 `shares` 新增列及 6 列租户隔离唯一索引 `shares_target`。 */
export function ensureSharesSchema(db: DatabaseSync) {
  if (!hasTable(db, 'shares')) return
  const cols = new Set(tableColumnNames(db, 'shares'))
  if (!cols.has('share_plugins')) db.exec('ALTER TABLE shares ADD COLUMN share_plugins INTEGER NOT NULL DEFAULT 0')
  if (!cols.has('allow_copy')) db.exec('ALTER TABLE shares ADD COLUMN allow_copy INTEGER NOT NULL DEFAULT 1')
  if (!cols.has('workspace_id')) db.exec(`ALTER TABLE shares ADD COLUMN workspace_id TEXT NOT NULL DEFAULT ''`)
  if (!cols.has('created_by')) db.exec(`ALTER TABLE shares ADD COLUMN created_by TEXT NOT NULL DEFAULT ''`)
  if (!cols.has('rule_id')) db.exec(`ALTER TABLE shares ADD COLUMN rule_id TEXT NOT NULL DEFAULT ''`)
  if (!isPostgresHandle(db)) {
    const idxCols = (db.prepare(`PRAGMA index_info('shares_target')`).all() as Array<{ name: string }>).map(
      (col) => col.name,
    )
    const idxNames = new Set(idxCols)
    if (idxNames.size === 0 || !idxNames.has('workspace_id') || !idxNames.has('rule_id')) {
      db.exec('DROP INDEX IF EXISTS shares_target')
      db.exec(
        'CREATE UNIQUE INDEX IF NOT EXISTS shares_target ON shares(workspace_id, kind, collection, view_id, record_id, rule_id)',
      )
    }
  }
}
