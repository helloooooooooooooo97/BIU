import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'vitest'
import { resolveSafePrintUrl, sanitizePdfFilename } from './export-pdf-guard.ts'

test('S9: resolveSafePrintUrl allows only same-origin /export-print routes for /pages and /agents', () => {
  const origin = 'http://127.0.0.1:5173/pages/p1'

  assert.equal(
    resolveSafePrintUrl('/export-print?collection=%2Fpages&id=pg_123', origin),
    'http://127.0.0.1:5173/export-print?collection=%2Fpages&id=pg_123',
  )
  assert.equal(
    resolveSafePrintUrl('/export-print?collection=%2Fagents&id=ag_9&includeRawToolOutput=1', origin),
    'http://127.0.0.1:5173/export-print?collection=%2Fagents&id=ag_9&includeRawToolOutput=1',
  )

  // Reject arbitrary external URLs, file://, protocol-relative, traversal, non-export routes, invalid collections
  for (const bad of [
    'file:///etc/passwd',
    'https://evil.example/export-print?collection=%2Fpages&id=1',
    '//evil.example/export-print?collection=%2Fpages&id=1',
    'javascript:alert(1)',
    '/export-print/../api/db/list?collection=%2Fpages&id=1',
    '/api/db/list?collection=%2Fpages&id=1',
    '/export-print?collection=%2Fviews&id=1',
    '/export-print?collection=%2Fpages&id=../../etc',
    '/export-print?collection=%2Fpages&id=',
    '/export-print\nhttps://evil.example',
    '',
    null,
  ]) {
    assert.equal(resolveSafePrintUrl(bad, origin), null, `expected rejected URL: ${String(bad)}`)
  }
})

test('sanitizePdfFilename normalizes titles and appends .pdf extension', () => {
  assert.equal(sanitizePdfFilename('产品规划: V1/2026'), '产品规划- V1-2026.pdf')
  assert.equal(sanitizePdfFilename('report.pdf'), 'report.pdf')
  assert.equal(sanitizePdfFilename(''), 'export.pdf')
})

test('T7 static verification: export print & share export code has zero html2canvas / html-to-image usage', () => {
  const files = [
    resolve(import.meta.dirname, '../packages/web-app-shell/src/web/export-print-view.tsx'),
    resolve(import.meta.dirname, '../packages/core-file-system/src/web/share-export-tab.tsx'),
    resolve(import.meta.dirname, './main.ts'),
  ]
  for (const file of files) {
    const src = readFileSync(file, 'utf8')
    assert.doesNotMatch(src, /html2canvas|html-to-image/i, `unexpected raster screenshot import in ${file}`)
  }
})
