import { test } from 'vitest'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { noticeBodyText, noticeFiles, noticesChrome, parseAccessRequestNotice, parseNoticeTextSegments } from './chrome.tsx'

test('notice detail cards read the content list, not the summary', () => {
  assert.deepEqual(
    noticeFiles([
      { name: 'cover.png', href: '/api/db/file/cover.png', image: true },
      { name: 'notes.pdf', href: '/api/db/file/notes.pdf', image: false },
      { name: '', href: '/api/db/file/skip' },
    ]),
    [
      { name: 'cover.png', href: '/api/db/file/cover.png', image: true },
      { name: 'notes.pdf', href: '/api/db/file/notes.pdf', image: false },
    ],
  )
  assert.deepEqual(noticeFiles('页面和记录都不再用到下面这些文件。'), [])
})

test('noticeBodyText and parseNoticeTextSegments handle plain text, URLs, markdown links, and unsafe schemes', () => {
  assert.equal(noticeBodyText({ id: 'n1', body: '正文内容' }, null), '正文内容')
  assert.equal(noticeBodyText({ id: 'n1', body: '' }, '来自 content 的正文'), '来自 content 的正文')
  assert.equal(noticeBodyText({ id: 'n1', body: '   ' }, ''), '')

  const segments = parseNoticeTextSegments(
    '已合并（https://github.com/org/repo/pull/3008，见 [文档](/pages/p1) 与 [坏链](javascript:alert(1))）。',
  )
  assert.deepEqual(segments, [
    { kind: 'text', text: '已合并（' },
    { kind: 'link', text: 'https://github.com/org/repo/pull/3008', href: 'https://github.com/org/repo/pull/3008', external: true },
    { kind: 'text', text: '，见 ' },
    { kind: 'link', text: '文档', href: '/pages/p1', external: false },
    { kind: 'text', text: ' 与 [坏链](javascript:alert(1))）。' },
  ])
})

test('noticesChrome.Content renders body text for plain notices and body + files for attachment notices', () => {
  const Content = noticesChrome.Content!
  const textHtml = renderToStaticMarkup(
    createElement(Content, {
      record: { id: 'n-text', body: '第一行\n详见 https://github.com/org/repo/pull/3008。' },
      field: 'content',
      spec: { type: 'file', label: '内容' },
      schema: {
        labelField: 'title',
        fields: {
          title: { type: 'string' },
          body: { type: 'string' },
          content: { type: 'file' },
          createdAt: { type: 'datetime', label: '创建时间' },
          updatedAt: { type: 'datetime', label: '更新时间' },
        },
      },
      value: null,
      writable: false,
      onChange: () => {},
    }),
  )
  assert.match(textHtml, /data-testid="notice-body"/)
  assert.match(textHtml, /第一行\n详见 /)
  assert.match(textHtml, /href="https:\/\/github\.com\/org\/repo\/pull\/3008"/)
  assert.match(textHtml, /target="_blank"/)

  const combinedHtml = renderToStaticMarkup(
    createElement(Content, {
      record: { id: 'n-files', body: '以下附件已闲置。' },
      field: 'content',
      spec: { type: 'file', label: '内容' },
      schema: {
        labelField: 'title',
        fields: {
          title: { type: 'string' },
          body: { type: 'string' },
          content: { type: 'file' },
          createdAt: { type: 'datetime', label: '创建时间' },
          updatedAt: { type: 'datetime', label: '更新时间' },
        },
      },
      value: [{ name: 'orphan.png', href: '/api/db/file/orphan.png', image: true }],
      writable: false,
      onChange: () => {},
    }),
  )
  assert.match(combinedHtml, /data-testid="notice-body"/)
  assert.match(combinedHtml, /以下附件已闲置。/)
  assert.match(combinedHtml, /data-testid="notice-files"/)
  assert.match(combinedHtml, /orphan\.png/)
})

test('parseAccessRequestNotice parses structured approval payloads and ignores unrelated values', () => {
  assert.equal(parseAccessRequestNotice(null), null)
  assert.equal(parseAccessRequestNotice([]), null)
  assert.equal(parseAccessRequestNotice({ type: 'other' }), null)
  const parsed = parseAccessRequestNotice({
    type: 'access-request',
    requestId: 'areq_1',
    collection: '/pages',
    recordId: 'doc-1',
    recordTitle: '设计文档',
    requesterId: 'acc_2',
    requesterName: 'Bob',
    requesterEmail: 'bob@example.com',
    requestedRole: 'editor',
    note: '需要补充接口',
    status: 'pending',
  })
  assert.deepEqual(parsed, {
    type: 'access-request',
    requestId: 'areq_1',
    collection: '/pages',
    recordId: 'doc-1',
    recordTitle: '设计文档',
    requesterId: 'acc_2',
    requesterName: 'Bob',
    requesterEmail: 'bob@example.com',
    requesterMemberKind: 'member',
    requestedRole: 'editor',
    note: '需要补充接口',
    status: 'pending',
  })
})
