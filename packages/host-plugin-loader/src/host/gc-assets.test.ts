import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdirSync, utimesSync, writeFileSync, existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openAndMigrateBiu } from './biu-migrate.ts'
import { listCasAssetFiles, listDocAssetFiles } from './adopt-cas-assets.ts'
import { hashedAssetName, hashedAssetRel } from './asset-cas.ts'
import { ASSET_GC_CANDIDATE_MS, ASSET_GC_GRACE_MS, gcCasAssets, liveAssetNames, previewGcCasAssets } from './gc-assets.ts'
import { writeEditorContent } from './editor-content.ts'

test('orphan files wait out the candidate window even after grace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-g12-'))
  const assetsDir = join(root, 'assets')
  const nameDir = join(assetsDir, 'name')
  mkdirSync(nameDir, { recursive: true })
  mkdirSync(join(assetsDir, 'hash'), { recursive: true })
  writeFileSync(join(nameDir, 'orphan.json'), '{}')
  const stale = Date.now() / 1000 - 2 * 24 * 60 * 60
  utimesSync(join(nameDir, 'orphan.json'), stale, stale)
  const db = openAndMigrateBiu(join(root, 'biu.sqlite'))
  const now = Date.now()
  await gcCasAssets({ db, assetsDir, now, fuseMin: 99 })
  assert.equal(existsSync(join(nameDir, 'orphan.json')), true)
  const first = (
    db.prepare('SELECT first_seen FROM gc_candidates WHERE name = ?').get('orphan.json') as { first_seen: number }
  ).first_seen
  await gcCasAssets({ db, assetsDir, now: first + ASSET_GC_CANDIDATE_MS - 1000, fuseMin: 99 })
  assert.equal(existsSync(join(nameDir, 'orphan.json')), true)
  await gcCasAssets({ db, assetsDir, now: first + ASSET_GC_CANDIDATE_MS + 1, fuseMin: 99 })
  assert.equal(existsSync(join(nameDir, 'orphan.json')), false)
  db.close()
})

test('html fence images stay live from editor body without htmlFieldAssets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gc-g10-'))
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  writeEditorContent(
    db,
    '/pages',
    'p1',
    `:::editorBlock {kind=sandbox plugin=page-sandbox id=ab12cd34}
<img src="/api/db/file/hero.png">
:::
`,
  )
  assert.equal(liveAssetNames(db).has('hero.png'), true)
  db.close()
})

test('preview does not delete orphans', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-preview-'))
  const assetsDir = join(root, 'assets')
  const nameDir = join(assetsDir, 'name')
  mkdirSync(nameDir, { recursive: true })
  mkdirSync(join(assetsDir, 'hash'), { recursive: true })
  writeFileSync(join(nameDir, 'orphan.json'), '{}')
  const stale = Date.now() / 1000 - 2 * 24 * 60 * 60
  utimesSync(join(nameDir, 'orphan.json'), stale, stale)
  const db = openAndMigrateBiu(join(root, 'biu.sqlite'))
  const now = Date.now()
  await gcCasAssets({ db, assetsDir, now, fuseMin: 99 })
  const preview = previewGcCasAssets({ db, assetsDir, now: now + ASSET_GC_CANDIDATE_MS + 1, fuseMin: 99 })
  assert.equal(preview.doomed.includes('orphan.json'), true)
  assert.equal(existsSync(join(nameDir, 'orphan.json')), true)
  db.close()
})

test('gcCasAssets batches gc_candidates writes in transactions and list*AssetFiles returns single-stat size/mtime', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-tx-'))
  const assetsDir = join(root, 'assets')
  const nameDir = join(assetsDir, 'name')
  const hashDir = join(assetsDir, 'hash')
  mkdirSync(nameDir, { recursive: true })
  mkdirSync(hashDir, { recursive: true })

  const casPayload = Buffer.from('cas-orphan-bytes')
  const casName = hashedAssetName(casPayload, 'orphan.bin')
  const casPath = join(hashDir, hashedAssetRel(casName))
  mkdirSync(join(casPath, '..'), { recursive: true })
  writeFileSync(casPath, casPayload)
  writeFileSync(join(nameDir, 'live.json'), '{"live":1}')
  for (let i = 0; i < 5; i += 1) {
    const f = join(nameDir, `orphan-${i}.json`)
    writeFileSync(f, `{"i":${i}}`)
    const stale = Date.now() / 1000 - 2 * 24 * 60 * 60
    utimesSync(f, stale, stale)
  }

  const casListed = listCasAssetFiles(hashDir)
  assert.equal(casListed.length, 1)
  assert.equal(casListed[0]!.size, casPayload.length)
  assert.ok(casListed[0]!.mtimeMs > 0)

  const docListed = listDocAssetFiles(nameDir)
  assert.equal(docListed.length, 6)
  assert.ok(docListed.every((f) => f.size > 0 && f.mtimeMs > 0))

  const rawDb = openAndMigrateBiu(join(root, 'biu.sqlite'))
  writeEditorContent(rawDb, '/pages', 'p-live', '[live](/api/db/file/live.json)')
  const execLog: string[] = []
  let candidateDeleteRuns = 0
  const trackedDb = new Proxy(rawDb, {
    get(target, prop, receiver) {
      if (prop === 'exec') {
        return (sql: string) => {
          execLog.push(sql)
          return target.exec(sql)
        }
      }
      if (prop === 'prepare') {
        return (sql: string) => {
          const stmt = target.prepare(sql)
          if (sql.includes('DELETE FROM gc_candidates')) {
            return new Proxy(stmt, {
              get(sTarget, sProp, sReceiver) {
                if (sProp === 'run') {
                  return (...args: unknown[]) => {
                    candidateDeleteRuns += 1
                    return sTarget.run(...(args as Parameters<typeof sTarget.run>))
                  }
                }
                const val = Reflect.get(sTarget, sProp, sReceiver)
                return typeof val === 'function' ? val.bind(sTarget) : val
              },
            })
          }
          return stmt
        }
      }
      const val = Reflect.get(target, prop, receiver)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })

  try {
    const now = Date.now()
    await gcCasAssets({ db: trackedDb, assetsDir, now, fuseMin: 99 })
    assert.ok(execLog.includes('BEGIN IMMEDIATE'), 'gc_candidates writes must be wrapped in BEGIN IMMEDIATE')
    assert.ok(execLog.includes('COMMIT'), 'gc_candidates transaction must commit')
    assert.equal(candidateDeleteRuns, 0, 'live files not in gc_candidates must not issue DELETE writes')
  } finally {
    rawDb.close()
  }
})
