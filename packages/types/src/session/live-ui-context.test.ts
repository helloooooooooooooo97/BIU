import { test } from 'vitest'
import assert from 'node:assert/strict'
import { formatLiveUiContext, sanitizeLiveUiContext } from './live-ui-context.ts'

test('sanitizeLiveUiContext drops empty and clips', () => {
  assert.equal(sanitizeLiveUiContext(null), undefined)
  assert.equal(sanitizeLiveUiContext({}), undefined)
  const live = sanitizeLiveUiContext({
    agentId: ' s1 ',
    sessionTitle: '爱乐之城',
    route: '/database/pages/record/p002',
    inspectorTab: 'database:/pages',
    inspectorTabLabel: '页面',
    focusPath: '/pages/p002',
    focusTitle: '爱乐之城',
    caretLine: 12,
    caretInsert: 4,
    junk: true,
  })
  assert.deepEqual(live, {
    agentId: 's1',
    sessionTitle: '爱乐之城',
    route: '/database/pages/record/p002',
    inspectorTab: 'database:/pages',
    inspectorTabLabel: '页面',
    focusPath: '/pages/p002',
    focusTitle: '爱乐之城',
    caretLine: 12,
    caretInsert: 4,
  })
})

test('formatLiveUiContext is a short labeled block', () => {
  const text = formatLiveUiContext({
    agentId: 's1',
    sessionTitle: '配图',
    route: '/database/pages/record/p002',
    inspectorTabLabel: '页面',
    inspectorTab: 'database:/pages',
    focusPath: '/pages/p002',
    focusTitle: '爱乐之城',
    caretLine: 3,
    caretInsert: 0,
  })
  assert.match(text, /当前界面/)
  assert.match(text, /主代理：配图 id=s1/)
  assert.match(text, /路由：\/database\/pages\/record\/p002/)
  assert.match(text, /右侧栏：页面 \(database:\/pages\)/)
  assert.match(text, /焦点记录：爱乐之城 \/pages\/p002/)
  assert.match(text, /光标：第 3 行，插入点 0/)
  assert.equal(formatLiveUiContext({}), '')
})

test('formatLiveUiContext renders English labels when locale is en-US', () => {
  const text = formatLiveUiContext(
    {
      agentId: 's1',
      sessionTitle: 'Design Review',
      route: '/database/pages/record/p002',
      inspectorTabLabel: 'Pages',
      inspectorTab: 'database:/pages',
      focusPath: '/pages/p002',
      focusTitle: 'Roadmap',
      caretLine: 3,
      caretInsert: 5,
    },
    'en-US',
  )
  assert.match(text, /^Current UI/)
  assert.match(text, /- Primary agent: Design Review id=s1/)
  assert.match(text, /- Route: \/database\/pages\/record\/p002/)
  assert.match(text, /- Right panel: Pages \(database:\/pages\)/)
  assert.match(text, /- Focused record: Roadmap \/pages\/p002/)
  assert.match(text, /- Caret: line 3, offset 5/)
  assert.doesNotMatch(text, /当前界面|主代理|路由|右侧栏|焦点记录|光标/)
})

test('sanitizeLiveUiContext and formatLiveUiContext preserve workbench fields and omit clientId from prompt text', () => {
  const sanitized = sanitizeLiveUiContext({
    clientId: 'tab-uuid-1',
    workbenchMode: 'independent',
    workbenchId: 'coding',
    workbenchOpen: true,
    workbenchSummary: '2 panes: [left* active="/pages/p1"] | [right active="terminal"]',
  })
  assert.deepEqual(sanitized, {
    clientId: 'tab-uuid-1',
    workbenchMode: 'independent',
    workbenchId: 'coding',
    workbenchOpen: true,
    workbenchSummary: '2 panes: [left* active="/pages/p1"] | [right active="terminal"]',
  })

  // clientId alone produces empty formatted text
  assert.equal(formatLiveUiContext({ clientId: 'tab-uuid-1' }), '')

  const zhText = formatLiveUiContext(sanitized)
  assert.match(zhText, /- 工作台：独立模式 id=coding 已展开/)
  assert.match(zhText, /- 工作台布局：2 panes: \[left\* active="\/pages\/p1"\] \| \[right active="terminal"\]/)
  assert.doesNotMatch(zhText, /tab-uuid-1/)

  const enText = formatLiveUiContext(sanitized, 'en-US')
  assert.match(enText, /- Workbench: independent id=coding open/)
  assert.match(enText, /- Workbench layout: 2 panes: \[left\* active="\/pages\/p1"\] \| \[right active="terminal"\]/)
  assert.doesNotMatch(enText, /tab-uuid-1/)
})
