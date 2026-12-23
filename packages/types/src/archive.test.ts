import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  BIU_ARCHIVE_FORMAT,
  BIU_ARCHIVE_SCHEMA_VERSION,
  biuArchiveManifestSchema,
  biuArchiveRecordSchema,
  checkBiuManifestCompatibility,
  exportRecordRequestSchema,
} from './archive.ts'

const VALID_SHA = 'a'.repeat(64)

test('validates biu manifest and preserves unknown forward-compatible fields via passthrough', () => {
  const parsed = biuArchiveManifestSchema.parse({
    format: BIU_ARCHIVE_FORMAT,
    schemaVersion: BIU_ARCHIVE_SCHEMA_VERSION,
    minReaderVersion: 1,
    kind: 'page',
    exportedAt: '2026-12-23T00:00:00.000Z',
    source: {
      collection: '/pages',
      recordId: 'pg_1',
      title: 'Test Page',
      extraSourceField: 'keep-me',
    },
    checksums: {
      recordSha256: VALID_SHA,
    },
    assets: [
      {
        archivePath: 'assets/pic-1.png',
        originalName: 'pic-1.png',
        originalUrl: '/api/db/file/pic-1.png',
        storageKind: 'cas-asset',
        mime: 'image/png',
        bytes: 123,
        sha256: VALID_SHA,
      },
    ],
    futureV2Hint: { nested: true },
  })
  assert.equal((parsed as Record<string, unknown>).futureV2Hint !== undefined, true)
  assert.deepEqual(checkBiuManifestCompatibility(parsed), { ok: true, kind: 'page' })
})

test('rejects nested asset paths, invalid sha256, incompatible schema versions, and unknown kinds', () => {
  const badAsset = biuArchiveManifestSchema.safeParse({
    format: BIU_ARCHIVE_FORMAT,
    schemaVersion: 1,
    minReaderVersion: 1,
    kind: 'page',
    exportedAt: '2026-12-23T00:00:00.000Z',
    source: { collection: '/pages', recordId: 'p1', title: 'x' },
    checksums: { recordSha256: VALID_SHA },
    assets: [
      {
        archivePath: 'assets/sub/pic.png',
        originalName: 'pic.png',
        originalUrl: '/api/db/file/pic.png',
        storageKind: 'cas-asset',
        mime: 'image/png',
        bytes: 10,
        sha256: VALID_SHA,
      },
    ],
  })
  assert.equal(badAsset.success, false)

  const badFormat = checkBiuManifestCompatibility({ format: 'other', minReaderVersion: 1, kind: 'page' })
  assert.equal(badFormat.ok, false)
  if (!badFormat.ok) {
    assert.equal(badFormat.status, 400)
    assert.equal(badFormat.code, 'INVALID_ARCHIVE_FORMAT')
  }

  const futureVer = checkBiuManifestCompatibility({ format: BIU_ARCHIVE_FORMAT, minReaderVersion: 2, kind: 'page' })
  assert.equal(futureVer.ok, false)
  if (!futureVer.ok) {
    assert.equal(futureVer.status, 422)
    assert.equal(futureVer.code, 'UNSUPPORTED_SCHEMA_VERSION')
  }

  const v2Bundle = checkBiuManifestCompatibility({ format: BIU_ARCHIVE_FORMAT, minReaderVersion: 1, kind: 'bundle' })
  assert.equal(v2Bundle.ok, false)
  if (!v2Bundle.ok) {
    assert.equal(v2Bundle.status, 422)
    assert.equal(v2Bundle.code, 'UNSUPPORTED_ARCHIVE_KIND')
  }
})

test('validates page and agent archive records and export requests', () => {
  const pageRec = biuArchiveRecordSchema.parse({
    kind: 'page',
    meta: { title: 'Doc', emoji: '📄' },
    content: { format: 'doc-v1', body: '# Hi', doc: { type: 'doc', content: [] } },
  })
  assert.equal(pageRec.kind, 'page')

  const agentRec = biuArchiveRecordSchema.parse({
    kind: 'agent',
    version: 1,
    meta: { title: 'Bot', config: { model: 'claude-sonnet-4' } },
    events: [{ seq: 0, ts: 1, type: 'session/open', version: 1 }],
  })
  assert.equal(agentRec.kind, 'agent')

  const req = exportRecordRequestSchema.parse({
    collection: '/agents',
    recordId: 'ag_1',
    format: 'biu',
    options: { includeRawToolOutput: false },
  })
  assert.equal(req.format, 'biu')

  assert.equal(
    exportRecordRequestSchema.safeParse({ collection: '/views', recordId: 'v1', format: 'biu' }).success,
    false,
  )
})
