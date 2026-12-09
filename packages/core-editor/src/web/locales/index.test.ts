/** @vitest-environment jsdom */
import { createElement } from 'react'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { act, cleanup, render } from '@testing-library/react'
import { ensureLocaleLoaded, setLocalePreference } from '@biu/public-i18n'
import { zhCN } from './zh-CN.ts'
import { enUS } from './en-US.ts'
import { EDITOR_I18N_NS, registerEditorI18n, tEditor } from './index.ts'
import { kindLabel } from '../block-kind-label.ts'
import { INK_TONES, WASH_TONES } from '../color-swatches.ts'
import { EDITOR_CONTENT_VIEWS, EDITOR_DETAIL_TOOLS } from '../editor-content-views.ts'
import { MENTION_SCOPES } from '../mention-ref.ts'
import { SLASH_ITEMS } from '../slash-catalog.ts'
import { SLIDE_LAYOUT_PRESETS } from '../slide-md.ts'
import { RecordEditorFailed } from '../record-editor-chrome.tsx'

afterEach(() => {
  cleanup()
  setLocalePreference('zh-CN')
})

test('editor locales have 100% identical keys and placeholder variables', () => {
  const zhKeys = Object.keys(zhCN).sort()
  const enKeys = Object.keys(enUS).sort()
  assert.deepEqual(zhKeys, enKeys)
  for (const key of zhKeys) {
    const zhVars = [...zhCN[key as keyof typeof zhCN].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
    const enVars = [...enUS[key as keyof typeof enUS].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
    assert.deepEqual(enVars, zhVars, `Placeholder mismatch for key "${key}"`)
  }
})

test('editor helpers and React views switch reactively between zh-CN and en-US', async () => {
  registerEditorI18n()
  setLocalePreference('zh-CN')
  assert.equal(EDITOR_I18N_NS, 'editor')
  assert.equal(tEditor('view.doc'), '文档')
  assert.equal(kindLabel('paragraph'), '段落')
  assert.equal(INK_TONES[0]?.label, '默认')
  assert.equal(WASH_TONES[0]?.label, '灰')
  assert.equal(EDITOR_CONTENT_VIEWS[0]?.label, '文档')
  assert.equal(EDITOR_DETAIL_TOOLS.filterAllLabel, '全部类型')
  assert.equal(MENTION_SCOPES[0]?.label, '页面')
  assert.equal(SLASH_ITEMS[0]?.label, '文本')
  assert.equal(SLIDE_LAYOUT_PRESETS[0]?.label, '标题')

  const view = render(createElement(RecordEditorFailed, { onRetry: () => undefined }))
  assert.equal(view.getByText('正文加载失败').textContent, '正文加载失败')

  await act(async () => {
    setLocalePreference('en-US')
    await ensureLocaleLoaded('en-US')
  })

  assert.equal(tEditor('view.doc'), 'Document')
  assert.equal(kindLabel('paragraph'), 'Paragraph')
  assert.equal(INK_TONES[0]?.label, 'Default')
  assert.equal(WASH_TONES[0]?.label, 'Gray')
  assert.equal(EDITOR_CONTENT_VIEWS[0]?.label, 'Document')
  assert.equal(EDITOR_DETAIL_TOOLS.filterAllLabel, 'All types')
  assert.equal(MENTION_SCOPES[0]?.label, 'Pages')
  assert.equal(SLASH_ITEMS[0]?.label, 'Text')
  assert.equal(SLIDE_LAYOUT_PRESETS[0]?.label, 'Title')
  assert.equal(view.getByText('Failed to load document').textContent, 'Failed to load document')
})
