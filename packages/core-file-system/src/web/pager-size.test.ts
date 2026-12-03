import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'

import { readBrowserModuleSource } from './browser-test-sources.ts'

const pager = readFileSync(resolve(import.meta.dirname, './pager-size.tsx'), 'utf8')
const browser = readBrowserModuleSource()

test('page-size menu is a local control, not CollectionBrowser state', () => {
  assert.match(browser, /<PagerSizeControl/)
  assert.match(browser, /onChange=\{changePageSize\}/)
  assert.match(browser, /function changePageSize/)
  assert.match(browser, /pendingPathQueryRef\.current = \{ \.\.\.pendingPathQueryRef\.current, pageSize: size \}/)
  assert.match(browser, /patchActiveView\(\{ pageSize: size \}\)/)
  assert.match(browser, /const reqPageSize = pageSize/)
  assert.match(browser, /if \(pending\) pending\.pageSize = reqPageSize/)
  assert.match(browser, /if \(routeRecordId\) return/)
  assert.doesNotMatch(browser, /pending\?\.pageSize \?\? pageSize/)
  assert.doesNotMatch(browser, /pageSizeOpen/)
  assert.doesNotMatch(browser, /toggleMenu\('pageSize'\)/)
  assert.doesNotMatch(browser, /pageSizeMenuPos/)
  assert.match(pager, /HeadlessPopover/)
  assert.match(pager, /if \(next !== pageSize\) onChange\(next\)/)
})

test('pager next is disabled on the last page', () => {
  const css = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
  assert.match(browser, /aria-label="下一页"/)
  assert.match(
    browser,
    /disabled=\{total <= 0 \|\| \(page \+ 1\) \* pageSize >= total\}/,
  )
  assert.match(css, /\.fsdb-page \.tasks-icon-btn:hover:not\(:disabled\)/)
  assert.match(css, /\.fsdb-pager \.tasks-icon-btn:disabled\{[^}]*opacity:\.4/)
  assert.match(css, /\.fsdb-detail-float-btn:disabled\{[^}]*opacity:\.35/)
})

test('RecordFloatNav resolves portal host when canPrev/canNext becomes active', () => {
  const detail = readFileSync(resolve(import.meta.dirname, './record-detail.tsx'), 'utf8')
  assert.match(detail, /const active = Boolean\(canPrev \|\| canNext\)/)
  assert.match(detail, /\[active\]\)/)
})
