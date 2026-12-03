import assert from 'node:assert/strict'
import { test } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { AttachmentList, AttachmentMark } from './attachment-list.tsx'

test('attachment list renders one downloadable row per file with path metadata when provided', () => {
  const html = renderToStaticMarkup(
    <AttachmentList
      items={[
        { name: 'capture.mjs', path: 'scripts/capture.mjs', href: '/api/skills/file?id=a&path=scripts%2Fcapture.mjs' },
        { name: 'DESIGN.md', href: '/api/skills/file?id=a&path=DESIGN.md' },
      ]}
    />,
  )
  assert.equal((html.match(/biu-attachment"/g) ?? []).length, 2)
  assert.match(html, /下载 capture\.mjs/)
  assert.match(html, /download="capture\.mjs"/)
  assert.match(html, /scripts\/capture\.mjs/)
  assert.match(html, /download="DESIGN\.md"/)
})

test('attachment mark carries inline paperclip and download SVGs with aria-label', () => {
  const html = renderToStaticMarkup(
    <AttachmentMark name="a.py" href="/api/skills/file?id=a&path=a.py" />,
  )
  assert.match(html, /biu-attachment-icon/)
  assert.equal((html.match(/<svg/g) ?? []).length, 2)
  assert.match(html, /biu-attachment-btn/)
  assert.match(html, /aria-label="下载 a\.py"/)
})

test('empty list renders nothing', () => {
  assert.equal(renderToStaticMarkup(<AttachmentList items={[]} />), '')
})
