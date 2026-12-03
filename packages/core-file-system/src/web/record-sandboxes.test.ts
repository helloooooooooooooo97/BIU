import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import {
  applyRecordViewAssetChanged,
  peekRecordViewFile,
  putRecordViewFile,
  readRecordViewFile,
  RecordViewFileConflictError,
  rememberRecordViewFile,
  resetRecordViewFileState,
} from './record-sandboxes.ts'

afterEach(() => {
  applyRecordViewAssetChanged({ name: 'prop-view-note-a.jsx', etag: 'other' })
  vi.unstubAllGlobals()
  resetRecordViewFileState()
})

test('sandbox files read and write via the shared /api/db/file route across collections', async () => {
  const urls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input))
      return new Response('export default function App(){return null}', {
        status: 200,
        headers: { etag: '"e1"' },
      })
    }),
  )

  await readRecordViewFile('/pages', 'p1', 'view-a.jsx', '')
  await putRecordViewFile('/tags', 't1', 'prop-a.jsx', 'export default () => null', 'text/plain; charset=utf-8')
  await readRecordViewFile('/notes', 'n1', 'view-n.jsx', '')

  assert.equal(urls.length, 3)
  for (const url of urls) {
    assert.match(url, /\/api\/db\/file/)
    assert.doesNotMatch(url, /\/api\/tag\/file/)
    assert.doesNotMatch(url, /\/api\/page\/file/)
  }
})

test('agent asset-changed drops cached property sandbox jsx', () => {
  rememberRecordViewFile('/notes', 'n1', 'prop-view-note-a.jsx', 'old', 'etag-1')
  assert.equal(peekRecordViewFile('/notes', 'n1', 'prop-view-note-a.jsx'), 'old')
  assert.equal(
    applyRecordViewAssetChanged({ name: 'prop-view-note-a.jsx', etag: 'etag-2' }),
    true,
  )
  assert.equal(peekRecordViewFile('/notes', 'n1', 'prop-view-note-a.jsx'), undefined)
})

test('same etag from local put does not drop the cache', () => {
  rememberRecordViewFile('/notes', 'n1', 'prop-view-note-a.jsx', 'local', 'etag-1')
  assert.equal(
    applyRecordViewAssetChanged({ name: 'prop-view-note-a.jsx', etag: 'etag-1' }),
    false,
  )
  assert.equal(peekRecordViewFile('/notes', 'n1', 'prop-view-note-a.jsx'), 'local')
})

test('file cache evicts oldest entries beyond LRU limit', () => {
  resetRecordViewFileState()
  for (let i = 0; i < 205; i += 1) {
    rememberRecordViewFile('/notes', `n${i}`, `view-${i}.jsx`, `code-${i}`)
  }
  assert.equal(peekRecordViewFile('/notes', 'n0', 'view-0.jsx'), undefined)
  assert.equal(peekRecordViewFile('/notes', 'n204', 'view-204.jsx'), 'code-204')
  resetRecordViewFileState()
})

test('putRecordViewFile throws RecordViewFileConflictError when onConflict is throw', async () => {
  resetRecordViewFileState()
  rememberRecordViewFile('/notes', 'n1', 'data.json', '{"a":1}', 'etag-old')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('conflict', { status: 409, headers: { etag: '"etag-new"' } })),
  )
  await assert.rejects(
    () => putRecordViewFile('/notes', 'n1', 'data.json', '{"a":2}', 'application/json', { onConflict: 'throw' }),
    (err: unknown) => err instanceof RecordViewFileConflictError && err.status === 409 && err.etag === 'etag-new',
  )
})
