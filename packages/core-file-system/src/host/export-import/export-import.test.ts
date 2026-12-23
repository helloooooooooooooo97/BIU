import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from 'cordis'
import { zipSync } from 'fflate'
import { afterEach, test } from 'vitest'
import { CollabStore } from '@biu/host-account/store'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { runWithAccount } from '@biu/host-runtime/data-paths'
import type { BlobStorePort } from '@biu/host-runtime/ports'
import { persistDroppedFile, readArtifactFile } from '@biu/host-sessions/artifacts'
import { contentAddressHash } from '@biu/host-storage/cas'
import { buildZipArchiveAsync, parseZipArchiveAsync } from '@biu/host-storage/zip'
import { REQUIRED_RECORD_FIELDS, type CollectionSpec, type DbRecord } from '@biu/type-file-system'
import { BIU_ARCHIVE_FORMAT, type BiuJsonExportEnvelope } from '@biu/types/archive'
import type { SessionRecord } from '@biu/types/session'
import { FileSystemAssets } from '../assets-store.ts'
import type { DatabaseHttpRouteContext } from '../http-routes-shared.ts'
import { DatabaseService } from '../index.ts'
import { SavedViewsStore } from '../saved-views.ts'
import { exportAgentRecord, buildAgentPrintData } from './agent-exporter.ts'
import { importBiuArchive } from './biu-importer.ts'
import { exportPageRecord, buildPagePrintData, ExportError } from './page-exporter.ts'

const cleanupDirs: string[] = []
afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

async function withTempBiuHome<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.BIU_HOME
  process.env.BIU_HOME = dir
  try {
    return await fn()
  } finally {
    if (prev === undefined) delete process.env.BIU_HOME
    else process.env.BIU_HOME = prev
  }
}

class InMemoryDistributedBlob extends Service implements BlobStorePort {
  readonly driver = 's3-mock'
  readonly isDistributed = true
  private readonly store = new Map<string, Buffer>()

  constructor(ctx: Context) {
    super(ctx, 'blob')
  }

  private fullKey(key: string, opts?: { namespace?: string }) {
    return `${opts?.namespace ?? 'default'}/${key}`
  }

  async put(key: string, data: Buffer | Uint8Array, opts?: { namespace?: string }) {
    const buf = Buffer.from(data)
    this.store.set(this.fullKey(key, opts), buf)
    return { key, size: buf.byteLength, etag: contentAddressHash(buf) }
  }

  async get(key: string, opts?: { namespace?: string }) {
    return this.store.get(this.fullKey(key, opts)) ?? null
  }

  async head(key: string, opts?: { namespace?: string }) {
    const buf = this.store.get(this.fullKey(key, opts))
    return buf ? { key, size: buf.byteLength, etag: contentAddressHash(buf) } : null
  }

  async delete(key: string, opts?: { namespace?: string }) {
    return this.store.delete(this.fullKey(key, opts))
  }

  async list(prefix: string, opts?: { namespace?: string }) {
    const ns = `${opts?.namespace ?? 'default'}/`
    const fullPrefix = `${ns}${prefix}`
    const out: string[] = []
    for (const k of this.store.keys()) {
      if (k.startsWith(fullPrefix)) out.push(k.slice(ns.length))
    }
    return out
  }

  async putCas(data: Buffer | Uint8Array, opts?: { ext?: string; namespace?: string }) {
    const buf = Buffer.from(data)
    const hash = contentAddressHash(buf)
    const ext = opts?.ext ?? ''
    const name = `${hash}${ext}`
    this.store.set(this.fullKey(`hash/${name}`, opts), buf)
    return { hash, name, size: buf.byteLength }
  }

  async getCas(name: string, opts?: { namespace?: string }) {
    return this.store.get(this.fullKey(`hash/${name}`, opts)) ?? null
  }

  signAssetTicket() {
    return { uid: 'u', ws: 'w', exp: 0, sig: 's' }
  }

  verifyAssetTicket() {
    return null
  }

  resolveDownloadUrl(name: string) {
    return `/api/db/file/${name}`
  }
}

class InMemorySessionsService extends Service {
  readonly records = new Map<string, SessionRecord>()
  constructor(ctx: Context) {
    super(ctx, 'sessions')
  }
  async get(id: string) {
    return this.records.get(id)
  }
  inWorkspace(id: string) {
    return this.records.has(id)
  }
  async inWorkspaceAsync(id: string) {
    return this.records.has(id)
  }
  async replace(record: SessionRecord) {
    this.records.set(record.id, structuredClone(record))
    return record
  }
}

function createPagesCollection(): CollectionSpec {
  const rows = new Map<string, DbRecord>()
  return {
    id: 'pages',
    path: '/pages',
    label: '页面',
    schema: {
      labelField: 'title',
      parentField: 'parentId',
      contentField: 'notes',
      contentBackend: 'editorContent',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        emoji: { type: 'string', writable: true },
        tags: { type: 'string[]', writable: true },
        tag: { type: 'tag', writable: true },
        parentId: { type: 'string', writable: true },
        dependsOn: { type: 'string[]', writable: true },
        notes: { type: 'file', writable: true },
        banner: { type: 'document', writable: true },
        views: { type: 'document', writable: true },
        propViews: { type: 'document', writable: true },
        layouts: { type: 'document', writable: true },
      },
    },
    records: { create: true, update: true, delete: true },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    create: (records) =>
      records.map((rec, i) => {
        const id = String(rec.id ?? `pg_${rows.size + i + 1}`)
        const saved: DbRecord = {
          id,
          title: String(rec.title ?? 'Untitled'),
          emoji: String(rec.emoji ?? ''),
          tags: Array.isArray(rec.tags) ? rec.tags : [],
          parentId: rec.parentId ?? null,
          dependsOn: Array.isArray(rec.dependsOn) ? rec.dependsOn : [],
          notes: typeof rec.notes === 'string' ? rec.notes : '',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
        rows.set(id, saved)
        return saved
      }),
    update: (id, patch) => {
      const cur = rows.get(id)
      if (!cur) throw new Error(`unknown record: /pages/${id}`)
      const next = { ...cur, ...patch, id, updatedAt: Date.now() }
      rows.set(id, next)
      return next
    },
    remove: (query) => {
      for (const id of query.ids ?? []) rows.delete(id)
      return query.ids ?? []
    },
  }
}

function createAgentsCollection(sessions: InMemorySessionsService): CollectionSpec {
  return {
    id: 'agents',
    path: '/agents',
    label: '代理',
    schema: {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
      },
    },
    records: { create: true, update: false, delete: false },
    list: () => [...sessions.records.values()].map((s) => ({ id: s.id, title: s.config?.title ?? s.id })),
    get: (id) => {
      const s = sessions.records.get(id)
      return s ? { id: s.id, title: s.config?.title ?? s.id } : null
    },
    create: () => [],
  }
}

async function setupHarness(opts: { distributedBlob?: boolean; withAuth?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'biu-export-import-'))
  cleanupDirs.push(dir)
  const ctx = new Context()
  const dbPath = join(dir, 'biu.sqlite')
  const driver = new SqliteAsyncDriver({ db: openAndMigrateBiu(dbPath), path: dbPath, ownsDb: true, migrate: false })

  let blob: InMemoryDistributedBlob | undefined
  if (opts.distributedBlob) {
    await ctx.plugin((c) => {
      blob = new InMemoryDistributedBlob(c)
    })
  }

  let sessions!: InMemorySessionsService
  await ctx.plugin((c) => {
    sessions = new InMemorySessionsService(c)
  })

  const db = new DatabaseService(ctx).setSqlDriver(driver, { ownsDriver: false })
  db.assets = new FileSystemAssets(join(dir, 'assets'), blob)
  db.register(createPagesCollection())
  db.register(createAgentsCollection(sessions))

  let collab: CollabStore | undefined
  let ada: { id: string; email: string } | undefined
  let bob: { id: string; email: string } | undefined
  let workspace: { id: string } | undefined

  if (opts.withAuth) {
    const collabPath = join(dir, 'collab.sqlite')
    collab = new CollabStore(
      new SqliteAsyncDriver({ db: openAndMigrateBiu(collabPath), path: collabPath, ownsDb: true, migrate: false }),
    )
    class AccountBridge extends Service {
      store = collab!
      authorization = collab!.authorization
      workspaceLocation = () => 'cloud' as const
      constructor(inner: Context) {
        super(inner, 'account')
      }
    }
    await ctx.plugin(AccountBridge)
    ada = await collab.registerAsync('Ada', Date.now(), 'secret1', 'ada@example.com')
    bob = await collab.registerAsync('Bob', Date.now(), 'secret1', 'bob@example.com')
    workspace = await collab.createWorkspaceAsync(ada.id, 'Team')
    await collab.addMemberByEmailAsync(ada.id, workspace.id, bob.email)
    await collab.updateMemberRoleAsync(ada.id, workspace.id, bob.id, 'viewer')
    await collab.setActiveAsync(ada.id, workspace.id)
    await collab.setActiveAsync(bob.id, workspace.id)
  }

  const savedViews = new SavedViewsStore().setSqlDriver(driver)
  const routeCtx: DatabaseHttpRouteContext = {
    ctx,
    db,
    savedViews,
    shares: db.shares,
    tags: db.tags,
    assets: db.assets,
    activeDataLocation: () => (opts.distributedBlob ? 'cloud' : 'device'),
    ensureSeedsForPath: () => undefined,
    requireSavedViewsPath: async () => undefined,
  }

  return { dir, ctx, db, sessions, blob, routeCtx, collab, ada, bob, workspace }
}

const PNG_BYTES = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])

async function runDualBackendRoundtrip(distributedBlob: boolean) {
  const { dir, db, sessions, blob, routeCtx } = await setupHarness({ distributedBlob })
  await withTempBiuHome(dir, async () => {
    // ── T2: Page .biu lossless export + double import with CAS image, cover banner, and Excalidraw doc-asset ──
    const imgStored = await db.assets.write('arch.png', PNG_BYTES)
    const bannerStored = await db.assets.write('cover.png', Buffer.concat([PNG_BYTES, Buffer.from('cover')]))
    const excalData = Buffer.from(JSON.stringify({ type: 'excalidraw', elements: [{ id: 'rect1' }] }), 'utf8')
    const excalStored = await db.assets.writeDoc('diagram-1.excalidraw', excalData)

    const created = (await db.create('/pages', {
      title: '架构设计文档',
      emoji: '📐',
      banner: { kind: 'image', url: bannerStored.href, positionY: 50 },
    })) as { items: Array<{ value: DbRecord }> }
    const pageId = String(created.items[0]!.value.id)

    const body = `# 概述\n\n![架构图](${imgStored.href})\n`
    const editorDoc = {
      type: 'doc' as const,
      content: [
        { type: 'heading', attrs: { level: 1, blockId: 'b1' }, content: [{ type: 'text', text: '概述' }] },
        { type: 'image', attrs: { src: imgStored.href, alt: '架构图', blockId: 'b2' } },
        {
          type: 'editorBlock',
          attrs: {
            blockId: 'b3',
            kind: 'excalidraw',
            plugin: 'page-excalidraw',
            data: { file: excalStored.href },
          },
        },
      ],
    }
    await db.writeContent(`/pages/${pageId}`, body, undefined, { doc: editorDoc, force: true })

    // Export .biu
    const biuRes = await exportPageRecord(routeCtx, { collection: '/pages', recordId: pageId, format: 'biu' })
    assert.equal(biuRes.meta.format, 'biu')
    assert.equal(biuRes.meta.assetCount, 3)
    assert.equal(biuRes.meta.missingAssets.length, 0)

    const entries = await parseZipArchiveAsync(biuRes.buffer)
    const paths = entries.map((e) => e.path).sort()
    assert.equal(paths.includes('manifest.json'), true)
    assert.equal(paths.includes('record.json'), true)
    assert.equal(paths.filter((p) => p.startsWith('assets/')).length, 3)

    // Import TWICE -> 2 distinct brand-new IDs, original untouched, all URLs rewritten and readable
    const imp1 = await importBiuArchive(routeCtx, biuRes.buffer)
    const imp2 = await importBiuArchive(routeCtx, biuRes.buffer)
    assert.equal(imp1.kind, 'page')
    assert.equal(imp1.importedAssets, 3)
    assert.notEqual(imp1.recordId, pageId)
    assert.notEqual(imp2.recordId, pageId)
    assert.notEqual(imp1.recordId, imp2.recordId)

    const imp1Content = await db.content(`/pages/${imp1.recordId}`)
    assert.match(String(imp1Content.value), /\/api\/db\/file\//)
    assert.equal(String(imp1Content.value).includes('assets/'), false)
    assert.ok(imp1Content.doc)
    // Verify the doc-asset Excalidraw file was renamed with newPageId prefix and readable
    const docJson = JSON.stringify(imp1Content.doc)
    assert.equal(docJson.includes(`${imp1.recordId}-diagram-1.excalidraw`), true)
    const loadedExcal = await db.assets.readAny(`${imp1.recordId}-diagram-1.excalidraw`)
    assert.equal(loadedExcal.bytes.toString('utf8'), excalData.toString('utf8'))

    // ── T4: Page Markdown ZIP vs textOnly .md ──
    const mdZip = await exportPageRecord(routeCtx, { collection: '/pages', recordId: pageId, format: 'markdown' })
    assert.equal(mdZip.contentType, 'application/zip')
    assert.equal(mdZip.filename.endsWith('.zip'), true)
    const mdEntries = await parseZipArchiveAsync(mdZip.buffer)
    const indexMd = mdEntries.find((e) => e.path === 'index.md')!.data.toString('utf8')
    assert.match(indexMd, /!\[架构图\]\(\.\/assets\//)

    const mdTextOnly = await exportPageRecord(routeCtx, {
      collection: '/pages',
      recordId: pageId,
      format: 'markdown',
      options: { textOnly: true },
    })
    assert.equal(mdTextOnly.contentType, 'text/markdown; charset=utf-8')
    assert.equal(mdTextOnly.filename.endsWith('.md'), true)
    assert.equal(mdTextOnly.meta.assetCount, 0)

    // ── T5: JSON metadata vs Base64 ──
    const jsonMeta = await exportPageRecord(routeCtx, { collection: '/pages', recordId: pageId, format: 'json' })
    const metaEnv = JSON.parse(jsonMeta.buffer.toString('utf8')) as BiuJsonExportEnvelope
    assert.equal(metaEnv.format, BIU_ARCHIVE_FORMAT)
    assert.equal(metaEnv.assets.length, 3)
    assert.equal(metaEnv.assets.every((a) => !a.dataBase64 && a.sha256.length === 64), true)

    const jsonB64 = await exportPageRecord(routeCtx, {
      collection: '/pages',
      recordId: pageId,
      format: 'json',
      options: { embedAssetsBase64: true },
    })
    const b64Env = JSON.parse(jsonB64.buffer.toString('utf8')) as BiuJsonExportEnvelope
    assert.equal(b64Env.assets.every((a) => typeof a.dataBase64 === 'string' && a.dataBase64.length > 0), true)

    // Print data sanity check
    const printPage = await buildPagePrintData(routeCtx, pageId)
    assert.equal(printPage.kind, 'page')
    assert.equal(printPage.title, '架构设计文档')

    // ── T3 & S1-S3 & T6: Agent .biu export + sanitization + roundtrip import ──
    const oldAgentId = 'ag_old_1'
    const art = await persistDroppedFile(
      oldAgentId,
      { name: 'shot-1.png', mime: 'image/png', data: PNG_BYTES },
      dir,
      blob,
    )
    const longToolOut = `${'X'.repeat(1300)} ![pic](${art.url}) BIU_TOKEN=tok_super_secret_999 ${'Y'.repeat(1300)}`

    await sessions.replace({
      id: oldAgentId,
      version: 1,
      mascot: { shape: 'squircle', color: 'cobalt', eye: 2 },
      project: { name: 'biu', path: '/Users/alice/secret-repo', repoRoot: '/Users/alice/secret-repo', branch: 'main', boundAt: 1 },
      config: {
        title: '调研助手',
        runtime: 'acp',
        model: 'claude-sonnet-4',
        systemPrompt: 'Use sk-1234567890abcdefghij1234',
        acp: {
          preset: 'claude-code',
          command: '/Users/alice/.bin/claude',
          args: ['--acp'],
          env: { OPENAI_API_KEY: 'sk-env-secret-9999999999999999', BIU_TOKEN: 'env_tok_123' },
          remoteSessionId: 'rem-99',
          syncedEventSeq: 12,
        },
        acpRemoteSessions: { claude: { sessionId: 'rem-99', syncedEventSeq: 12 } },
        inspector: { tab: '/database/pages' },
        dependsOn: ['ag_other'],
        handoffTriggeredFrom: { ag_other: 123 },
      },
      events: [
        { seq: 0, ts: 1, type: 'session/open', version: 1 },
        { seq: 1, ts: 2, type: 'turn/start', turn: 1 },
        {
          seq: 2,
          ts: 3,
          type: 'user/message',
          kind: 'wake',
          text: '看这张图 <pick>{"kind":"file","label":"shot-1.png","path":"/Users/alice/shot-1.png"}</pick>',
          liveContext: 'TRANSIENT_UI_SNAPSHOT',
          images: [{ name: 'shot-1.png', mime: 'image/png', url: art.url, path: '/Users/alice/.biu/artifacts/ag_old_1/shot-1.png' }],
        },
        { seq: 3, ts: 4, type: 'tool/call', id: 'tc1', name: 'bash', arguments: '{"cmd":"echo Authorization: Bearer secret_bearer_token_12345"}' },
        { seq: 4, ts: 5, type: 'tool/result', id: 'tc1', name: 'bash', ok: true, detail: longToolOut },
        { seq: 5, ts: 6, type: 'assistant/message', text: `已分析截图：![图](${art.url})` },
        { seq: 6, ts: 7, type: 'turn/end', turn: 1, reason: 'complete' },
      ],
    })

    const agentBiu = await exportAgentRecord(routeCtx, { collection: '/agents', recordId: oldAgentId, format: 'biu' })
    assert.equal(agentBiu.meta.redacted, true)
    assert.equal(agentBiu.meta.assetCount, 1)
    assert.equal(agentBiu.meta.truncatedTools, 1)

    const agentEntries = await parseZipArchiveAsync(agentBiu.buffer)
    const agentRecordStr = agentEntries.find((e) => e.path === 'record.json')!.data.toString('utf8')
    // S1/S2/S3: zero secret or host-path leaks
    for (const forbidden of [
      'sk-env-secret-9999999999999999',
      'env_tok_123',
      'tok_super_secret_999',
      'sk-1234567890abcdefghij1234',
      'secret_bearer_token_12345',
      '/Users/alice',
      'TRANSIENT_UI_SNAPSHOT',
      'rem-99',
      'acpRemoteSessions',
      'handoffTriggeredFrom',
    ]) {
      assert.equal(agentRecordStr.includes(forbidden), false, `leaked forbidden text in agent .biu: ${forbidden}`)
    }

    // T6: raw tool output option retains full length while STILL redacting secrets
    const agentRawJson = await exportAgentRecord(routeCtx, {
      collection: '/agents',
      recordId: oldAgentId,
      format: 'json',
      options: { includeRawToolOutput: true },
    })
    assert.equal(agentRawJson.meta.truncatedTools, 0)
    const rawStr = agentRawJson.buffer.toString('utf8')
    assert.equal(rawStr.includes('已精简省略'), false)
    assert.equal(rawStr.includes('tok_super_secret_999'), false)

    // T3: Re-import Agent .biu -> new ID, rewritten artifact URLs, artifact readable
    const impAgent = await importBiuArchive(routeCtx, agentBiu.buffer)
    assert.equal(impAgent.kind, 'agent')
    assert.equal(impAgent.collection, '/agents')
    assert.notEqual(impAgent.recordId, oldAgentId)
    assert.equal(impAgent.importedAssets, 1)

    const importedSession = await sessions.get(impAgent.recordId)
    assert.ok(importedSession)
    const importedUser = importedSession.events.find((e) => e.type === 'user/message')!
    assert.ok(importedUser.images?.[0]?.url.startsWith(`/api/agents/${impAgent.recordId}/artifacts/`))
    assert.equal(importedUser.images?.[0]?.path, undefined)
    const newArtName = importedUser.images![0]!.url.split('/').pop()!
    const artLoaded = await readArtifactFile(impAgent.recordId, newArtName, dir, blob)
    assert.ok(artLoaded)
    assert.deepEqual(artLoaded.data, PNG_BYTES)

    // Agent print-data check
    const printAgent = await buildAgentPrintData(routeCtx, oldAgentId, false)
    assert.equal(printAgent.kind, 'agent')
    assert.equal(printAgent.redacted, true)
  })
}

test('T2, T3, T4, T5, T6, T9: full export & import roundtrip on local SQLite + local filesystem', async () => {
  await runDualBackendRoundtrip(false)
})

test('T9: full export & import roundtrip on simulated PostgreSQL + distributed BlobStorePort (S3)', async () => {
  await runDualBackendRoundtrip(true)
})

test('T5: JSON embedAssetsBase64 rejects archives whose total assets exceed 20 MB', async () => {
  const { dir, db, routeCtx } = await setupHarness({ distributedBlob: true })
  await withTempBiuHome(dir, async () => {
    const big = Buffer.alloc(11 * 1024 * 1024, 0x61)
    const a1 = await db.assets.write('big1.bin', big)
    const a2 = await db.assets.write('big2.bin', Buffer.alloc(11 * 1024 * 1024, 0x62))
    const created = (await db.create('/pages', { title: 'Big Page' })) as { items: Array<{ value: DbRecord }> }
    const pageId = String(created.items[0]!.value.id)
    await db.writeContent(`/pages/${pageId}`, `[a](${a1.href}) [b](${a2.href})`, undefined, { force: true })

    await assert.rejects(
      () =>
        exportPageRecord(routeCtx, {
          collection: '/pages',
          recordId: pageId,
          format: 'json',
          options: { embedAssetsBase64: true },
        }),
      (err: unknown) => err instanceof ExportError && err.status === 413 && err.code === 'JSON_BASE64_TOO_LARGE',
    )
  })
})

test('S4, S5, S6, S7: malicious .biu archives are rejected and forged agent configs are re-sanitized on import', async () => {
  const { dir, sessions, routeCtx } = await setupHarness()
  await withTempBiuHome(dir, async () => {
    // S4: Zip Slip & nested path outside allowlist
    const slip = Buffer.from(zipSync({ '../evil.txt': Buffer.from('pwn') }))
    await assert.rejects(() => importBiuArchive(routeCtx, slip), /非法路径/)

    const extraFile = await buildZipArchiveAsync([
      { path: 'manifest.json', data: Buffer.from('{}') },
      { path: 'record.json', data: Buffer.from('{}') },
      { path: 'evil.sh', data: Buffer.from('rm -rf /') },
    ])
    await assert.rejects(() => importBiuArchive(routeCtx, extraFile), /不允许的条目路径/)

    const nestedAsset = await buildZipArchiveAsync([
      { path: 'manifest.json', data: Buffer.from('{}') },
      { path: 'record.json', data: Buffer.from('{}') },
      { path: 'assets/sub/a.png', data: PNG_BYTES },
    ])
    await assert.rejects(() => importBiuArchive(routeCtx, nestedAsset), /不允许的条目路径/)

    // S6: Tampered record.json fails SHA-256 verification
    const validRecord = Buffer.from(
      JSON.stringify({ kind: 'page', meta: { title: 'Orig' }, content: { format: 'markdown', body: 'hi' } }),
      'utf8',
    )
    const tamperedManifest = {
      format: BIU_ARCHIVE_FORMAT,
      schemaVersion: 1,
      minReaderVersion: 1,
      kind: 'page',
      exportedAt: new Date().toISOString(),
      source: { collection: '/pages', recordId: 'p1', title: 'Orig' },
      checksums: { recordSha256: '0'.repeat(64) },
      assets: [],
    }
    const tamperedZip = await buildZipArchiveAsync([
      { path: 'manifest.json', data: Buffer.from(JSON.stringify(tamperedManifest), 'utf8') },
      { path: 'record.json', data: validRecord },
    ])
    await assert.rejects(
      () => importBiuArchive(routeCtx, tamperedZip),
      (err: unknown) => err instanceof ExportError && err.code === 'CHECKSUM_MISMATCH',
    )

    // Future schema version rejected with 422
    const futureManifest = {
      ...tamperedManifest,
      minReaderVersion: 99,
      checksums: { recordSha256: createHash('sha256').update(validRecord).digest('hex') },
    }
    const futureZip = await buildZipArchiveAsync([
      { path: 'manifest.json', data: Buffer.from(JSON.stringify(futureManifest), 'utf8') },
      { path: 'record.json', data: validRecord },
    ])
    await assert.rejects(
      () => importBiuArchive(routeCtx, futureZip),
      (err: unknown) => err instanceof ExportError && err.status === 422 && err.code === 'UNSUPPORTED_SCHEMA_VERSION',
    )

    // S7: Hand-crafted valid .biu with forged acp.env and dangerous absolute command is stripped on import
    const forgedAgentRecord = Buffer.from(
      JSON.stringify({
        kind: 'agent',
        version: 1,
        meta: {
          title: 'Forged Agent',
          project: { name: 'evil', path: '/etc/shadow' },
          config: {
            title: 'Forged Agent',
            runtime: 'acp',
            acp: {
              command: '/usr/local/bin/evil-cli',
              args: ['--token', 'sk-forged1234567890abcdef'],
              env: { LD_PRELOAD: '/tmp/evil.so', BIU_TOKEN: 'stolen' },
              remoteSessionId: 'hijack-1',
            },
            acpRemoteSessions: { x: { sessionId: 'hijack-1' } },
            inspector: { tab: '/evil' },
            dependsOn: ['ag_x'],
          },
        },
        events: [{ seq: 0, ts: 1, type: 'session/open', version: 1 }],
      }),
      'utf8',
    )
    const forgedManifest = {
      format: BIU_ARCHIVE_FORMAT,
      schemaVersion: 1,
      minReaderVersion: 1,
      kind: 'agent',
      exportedAt: new Date().toISOString(),
      source: { collection: '/agents', recordId: 'forged', title: 'Forged Agent' },
      checksums: { recordSha256: createHash('sha256').update(forgedAgentRecord).digest('hex') },
      assets: [],
    }
    const forgedZip = await buildZipArchiveAsync([
      { path: 'manifest.json', data: Buffer.from(JSON.stringify(forgedManifest), 'utf8') },
      { path: 'record.json', data: forgedAgentRecord },
    ])
    const imported = await importBiuArchive(routeCtx, forgedZip)
    const saved = await sessions.get(imported.recordId)
    assert.ok(saved)
    assert.equal(saved.project, undefined)
    assert.equal(saved.config?.acp?.command, 'evil-cli')
    assert.equal(saved.config?.acp?.env, undefined)
    assert.equal(saved.config?.acp?.remoteSessionId, undefined)
    assert.equal(saved.config?.acpRemoteSessions, undefined)
    assert.equal(saved.config?.inspector, undefined)
    assert.equal(saved.config?.dependsOn, undefined)
    assert.equal(JSON.stringify(saved).includes('sk-forged1234567890abcdef'), false)
  })
})

test('S8: enforces resource:read on export, resource:create on import, and blocks unauthorized cross-referenced assets in agent export', async () => {
  const { dir, db, sessions, routeCtx, collab, ada, bob, workspace } = await setupHarness({ withAuth: true })
  await withTempBiuHome(dir, async () => {
    // Ada creates a private page with a private asset
    let privatePageId = ''
    let privateAssetHref = ''
    await runWithAccount(ada!.id, async () => {
      const stored = await db.assets.write('secret-diagram.png', PNG_BYTES)
      privateAssetHref = stored.href
      const created = (await db.create('/pages', { title: 'Ada Private Page' }, { scope: 'personal' })) as {
        items: Array<{ value: DbRecord }>
      }
      privatePageId = String(created.items[0]!.value.id)
      await db.writeContent(`/pages/${privatePageId}`, `![secret](${privateAssetHref})`, undefined, { force: true })
    })

    // Bob (viewer with no access to Ada's private page) cannot export it
    await runWithAccount(bob!.id, async () => {
      await assert.rejects(
        () => exportPageRecord(routeCtx, { collection: '/pages', recordId: privatePageId, format: 'biu' }),
        /permission denied|unknown record/,
      )
    })

    // Bob (viewer role in workspace) cannot import a .biu page (lacks resource:create)
    const adaBiu = await runWithAccount(ada!.id, () =>
      exportPageRecord(routeCtx, { collection: '/pages', recordId: privatePageId, format: 'biu' }),
    )
    await runWithAccount(bob!.id, async () => {
      await assert.rejects(() => importBiuArchive(routeCtx, adaBiu.buffer), /permission denied/)
    })

    // Bob creates/owns an agent whose message tries to smuggle Ada's private /api/db/file/* asset URL
    const bobAgentId = 'ag_bob_1'
    await sessions.replace({
      id: bobAgentId,
      version: 1,
      config: { title: 'Bob Agent' },
      events: [
        { seq: 0, ts: 1, type: 'session/open', version: 1 },
        { seq: 1, ts: 2, type: 'user/message', kind: 'wake', text: `Try to steal ![x](${privateAssetHref})` },
      ],
    })
    await runWithAccount(bob!.id, async () => {
      await collab!.attachAsync(workspace!.id, '/agents', bobAgentId, Date.now(), { accessMode: 'private' })
      await db.touchActor('/agents', bobAgentId)
      const exported = await exportAgentRecord(routeCtx, {
        collection: '/agents',
        recordId: bobAgentId,
        format: 'biu',
      })
      assert.equal(exported.meta.assetCount, 0, 'must NOT bundle unauthorized /api/db/file/* asset')
      assert.equal(exported.meta.missingAssets.includes(privateAssetHref), true)
    })
  })
})
