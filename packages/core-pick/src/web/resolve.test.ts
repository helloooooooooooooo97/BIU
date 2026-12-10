import { test } from 'vitest'
import assert from 'node:assert/strict'
import { pickSurfaceAtPoint, resolvePickFromNode, resolvePickAtPoint, resolvePickFromEvent, resolvePicksInRect, visiblePickBox, editorBlockElFromNode } from './resolve.ts'
import { formatPicks, parsePicks, splitPickStream, chipLabel, chipCaption, dedupePicks, textPickFromSelection, textPickFromPlain, filePickFromPath } from './types.ts'
import { bindEditorTextHost } from './editor-host.ts'

test('splitPickStream keeps text and chips in order', () => {
  const parts = splitPickStream('看 <pick kind="task" id="t1" label="写需求" /> 和 <pick kind="plugin" id="p1" label="Hello" /> 吧')
  assert.equal(parts.length, 5)
  assert.equal(parts[0]?.type, 'text')
  assert.equal(parts[1]?.type, 'pick')
  assert.equal(parts[1]?.type === 'pick' ? parts[1].ref.id : '', 't1')
  assert.equal(parts[3]?.type, 'pick')
  assert.equal(parts[3]?.type === 'pick' ? parts[3].ref.id : '', 'p1')
})

test('merges child action onto parent kind/id', () => {
  const card = document.createElement('div')
  card.setAttribute('data-biu-kind', 'task')
  card.setAttribute('data-biu-id', 't1')
  card.setAttribute('data-biu-label', '写需求')
  const btn = document.createElement('button')
  btn.setAttribute('data-biu-action', 'open')
  card.append(btn)
  document.body.append(card)
  const hit = resolvePickFromNode(btn, '/tasks')
  assert.ok(hit)
  assert.equal(hit.ref.kind, 'task')
  assert.equal(hit.ref.id, 't1')
  assert.equal(hit.ref.action, 'open')
  assert.equal(hit.ref.label, '写需求')
  assert.equal(chipLabel(hit.ref), '写需求 · open')
  card.remove()
})

test('ignored subtrees are not pickable', () => {
  const wrap = document.createElement('div')
  wrap.setAttribute('data-biu-ignore', '')
  const inner = document.createElement('div')
  inner.setAttribute('data-biu-kind', 'session')
  inner.setAttribute('data-biu-id', 's1')
  wrap.append(inner)
  document.body.append(wrap)
  assert.equal(resolvePickFromNode(inner, '/'), null)
  wrap.remove()
})

test('picking does not look through the chat overlay', () => {
  const behind = document.createElement('div')
  behind.setAttribute('data-biu-kind', 'page')
  behind.setAttribute('data-biu-id', 'p1')
  const panel = document.createElement('div')
  panel.setAttribute('data-testid', 'chat-overlay-panel')
  document.body.append(behind, panel)
  Object.defineProperty(document, 'elementsFromPoint', {
    configurable: true,
    value: () => [panel, behind],
  })
  assert.equal(resolvePickAtPoint(0, 0, '/pages'), null)
  behind.remove()
  panel.remove()
})

test('replies inside the chat overlay are pickable', () => {
  const behind = document.createElement('div')
  behind.setAttribute('data-biu-kind', 'page')
  behind.setAttribute('data-biu-id', 'p1')
  const panel = document.createElement('div')
  panel.setAttribute('data-testid', 'chat-overlay-panel')
  const reply = document.createElement('div')
  reply.setAttribute('data-biu-kind', 'reply')
  reply.setAttribute('data-biu-id', 'r1')
  panel.append(reply)
  document.body.append(behind, panel)
  Object.defineProperty(document, 'elementsFromPoint', {
    configurable: true,
    value: () => [reply, panel, behind],
  })
  const hit = resolvePickAtPoint(0, 0, '/pages')
  assert.equal(hit?.ref.kind, 'reply')
  assert.equal(hit?.ref.id, 'r1')
  behind.remove()
  panel.remove()
})

test('formatPicks emits JSON handles only', () => {
  const text = formatPicks([
    { kind: 'session', id: 'abc', label: '聊天', route: '/agents/abc' },
  ])
  assert.equal(text, '<pick>{"kind":"session","id":"abc","route":"/agents/abc","label":"聊天"}</pick>')
  assert.doesNotMatch(text, /class=|svg|html/i)
})

test('formatPicks keeps page title for the agent', () => {
  const text = formatPicks([
    {
      kind: 'text',
      id: 't1',
      label: '海报',
      title: '爱乐之城',
      route: '/database/pages/record/p002',
      path: '/pages/p002',
      start_line: 1,
      end_line: 1,
      text: '海报',
      selection: '海报',
    },
  ])
  const parsed = parsePicks(text)
  assert.equal(parsed.refs[0]?.title, '爱乐之城')
  assert.equal(parsed.refs[0]?.path, '/pages/p002')
  assert.equal(chipLabel(parsed.refs[0]!), '爱乐之城 (1)')
})

test('text pick without source lines shows character count', () => {
  const ref = textPickFromPlain('/s/abc', 'hello world this is a pasted blob')
  assert.ok(ref)
  assert.equal(chipCaption(ref).span, String(ref.selection?.length))
  assert.match(chipLabel(ref), /\(\d+\)$/)
  assert.equal(textPickFromPlain('/s/abc', '   '), null)
})

test('chip caption keeps line span off the truncated preview', () => {
  const raw =
    '<pick>{"kind":"text","id":"4b33982e","route":"/s/b3b1d688-1e8b-45b1-ac56-b8747a14e842","path":"/pages/p004","start_line":1,"end_line":12,"text":"的的的\\n\\n我爱你\\n完成滕王阁序  \\n我爱你，谢谢  \\n我爱你  \\n我爱你 forever  \\n你好吗？？？  \\n我喜欢呢？？？  \\n非常好  \\n你好  \\n继续加","selection":"的的的\\n我爱你\\n完成滕王阁序我爱你，谢谢我爱你我爱你 forever你好吗？？？我喜欢呢？？？非常好你好继续加"}</pick>'
  const parsed = parsePicks(raw)
  const ref = parsed.refs[0]
  assert.ok(ref)
  assert.equal(ref.start_line, 1)
  assert.equal(ref.end_line, 12)
  const { name, span } = chipCaption(ref)
  assert.equal(span, '1-12')
  assert.ok(name.length <= 25)
  assert.match(chipLabel(ref), /\(1-12\)$/)
})

test('sandbox inner chip does not show the fence line span', () => {
  assert.deepEqual(
    chipCaption({
      kind: 'sandbox',
      id: 'sandbox:0-x:0/0',
      label: '能做什么',
      route: '/p/p002',
      title: '能力边界',
      path: '/pages/p002',
      start_line: 14,
      end_line: 80,
      selection: '能做什么，不能做什么',
      element: '<h1>能做什么，不能做什么</h1>',
    }),
    { name: '能做什么', span: '' },
  )
})

test('html pick chip uses the inner node label, not the page title', () => {
  assert.equal(
    chipLabel({
      kind: 'html',
      id: 'html:0-d981a47f:0/0/2',
      label: '从民歌运动到流媒体时代 · 半世纪的声音地图',
      route: '/p/p002',
      title: '华语流行简史',
      path: '/pages/p002',
    }),
    '从民歌运动到流媒体时代 · 半世纪的声音地图',
  )
})

test('file pick chips show the filename and send the absolute path', () => {
  const ref = filePickFromPath('/Users/ada/reports/Q3.pdf')
  assert.ok(ref)
  assert.equal(ref.kind, 'file')
  assert.equal(ref.path, '/Users/ada/reports/Q3.pdf')
  assert.equal(chipLabel(ref), 'Q3.pdf')
  const win = filePickFromPath('C:\\Users\\ada\\notes.txt')
  assert.ok(win)
  assert.equal(win.path, 'C:\\Users\\ada\\notes.txt')
  assert.equal(chipLabel(win), 'notes.txt')
  const packed = formatPicks([ref])
  assert.match(packed, /"kind":"file"/)
  assert.match(packed, /"path":"\/Users\/ada\/reports\/Q3\.pdf"/)
  const parsed = parsePicks(packed)
  assert.equal(parsed.refs[0]?.kind, 'file')
  assert.equal(parsed.refs[0]?.path, '/Users/ada/reports/Q3.pdf')
})

test('chip label puts line span in parentheses after the name', () => {
  assert.equal(
    chipLabel({
      kind: 'page',
      id: 'p1',
      label: '说明',
      route: '/',
      path: '/docs/README.md',
      start_line: 9,
      end_line: 10,
    }),
    'README.md (9-10)',
  )
  assert.equal(
    chipLabel({
      kind: 'page',
      id: 'p1',
      label: '说明',
      route: '/',
      path: '/docs/README.md',
      start_line: 9,
      end_line: 9,
    }),
    'README.md (9)',
  )
})

test('JSON pick keeps line numbers when text contains quotes and >', () => {
  const text = formatPicks([
    {
      kind: 'text',
      id: 'q1',
      label: 'x',
      route: '/s/a',
      path: '/pages/p000',
      start_line: 4,
      end_line: 6,
      text: '甲 > 乙 "丙"',
      selection: '乙 "丙"',
    },
  ])
  const parsed = parsePicks(text)
  assert.equal(parsed.refs[0]?.start_line, 4)
  assert.equal(parsed.refs[0]?.end_line, 6)
  assert.equal(parsed.refs[0]?.text, '甲 > 乙 "丙"')
  assert.equal(parsed.refs[0]?.selection, '乙 "丙"')
})

test('text pick round-trips markdown source line numbers', () => {
  const text = formatPicks([
    {
      kind: 'text',
      id: 'a1',
      label: '第一段',
      route: '/pages/home',
      path: '/pages/home',
      start_line: 5,
      end_line: 6,
      text: '第一段\n\nUNIQUESEL',
      selection: 'UNIQUESEL',
    },
  ])
  assert.match(text, /"path":"\/pages\/home"/)
  assert.match(text, /"start_line":5/)
  assert.match(text, /"end_line":6/)
  assert.match(text, /"text":"第一段\\n\\nUNIQUESEL"/)
  assert.match(text, /"selection":"UNIQUESEL"/)
  assert.doesNotMatch(text, /"label"/)
  const parsed = parsePicks(text)
  assert.equal(parsed.refs[0]?.start_line, 5)
  assert.equal(parsed.refs[0]?.end_line, 6)
  assert.equal(parsed.refs[0]?.text, '第一段\n\nUNIQUESEL')
  assert.equal(parsed.refs[0]?.selection, 'UNIQUESEL')
  assert.equal(parsed.refs[0]?.path, '/pages/home')
  assert.equal(chipLabel({
    kind: 'text',
    id: 'a1',
    label: '整行',
    route: '/',
    text: '勃，三尺微命，一介书生。',
    selection: '三尺微命',
    start_line: 11,
    path: '/pages/p000',
  }), '三尺微命 (11)')
})

test('caret pick round-trips insert offset in the markdown line', () => {
  const insert = '前 **粗体**'.length
  const text = formatPicks([
    {
      kind: 'text',
      id: 'c1',
      label: 'L1:4',
      route: '/s/abc',
      path: '/pages/p000',
      start_line: 1,
      end_line: 1,
      text: '前 **粗体** 后',
      insert,
    },
  ])
  assert.match(text, new RegExp(`"insert":${insert}`))
  assert.doesNotMatch(text, /"selection"/)
  const parsed = parsePicks(text)
  assert.equal(parsed.refs[0]?.insert, insert)
  assert.equal(parsed.refs[0]?.text, '前 **粗体** 后')
  assert.equal(chipLabel(parsed.refs[0]!), '前 **粗体** 后 (1)')
})

test('text pick with > in source still round-trips as a chip handle', () => {
  const text = formatPicks([
    {
      kind: 'text',
      id: 'gt1',
      label: 'x',
      route: '/s/abc',
      path: '/pages/p000',
      start_line: 3,
      end_line: 5,
      text: '千里逢迎，高朋满座。>\n层峦耸翠',
      selection: '高朋满座',
    },
  ])
  assert.match(text, /"text":"千里逢迎，高朋满座。>\\n层峦耸翠"/)
  const parsed = parsePicks(text)
  assert.equal(parsed.refs.length, 1)
  assert.equal(parsed.refs[0]?.text, '千里逢迎，高朋满座。>\n层峦耸翠')
  assert.equal(parsed.rest, '')
  const parts = splitPickStream(text)
  assert.equal(parts.length, 1)
  assert.equal(parts[0]?.type, 'pick')
})

test('legacy unescaped > inside text attr still parses', () => {
  const raw = '<pick kind="text" id="x" route="/s/a" path="/pages/p000" start_line="3" end_line="5" text="甲 > 乙" />'
  const parsed = parsePicks(raw)
  assert.equal(parsed.refs.length, 1)
  assert.equal(parsed.refs[0]?.text, '甲 > 乙')
})

test('pick text with highlight HTML still becomes one chip', () => {
  const raw =
    '<pick kind="text" id="3c6fe4e9" route="/s/abc" path="/pages/p000" start_line="7" end_line="9" text="**<mark data-color=&quot;color-mix(in srgb, #c4554d 22%, transparent)&quot;>遥襟甫畅</mark>高而北辰远。**" selection="遥襟甫畅" />'
  const parsed = parsePicks(raw)
  assert.equal(parsed.refs.length, 1)
  assert.equal(parsed.refs[0]?.id, '3c6fe4e9')
  assert.match(parsed.refs[0]?.text ?? '', /遥襟甫畅/)
  assert.equal(parsed.refs[0]?.selection, '遥襟甫畅')
  assert.equal(parsed.rest, '')
  const parts = splitPickStream(raw)
  assert.equal(parts[0]?.type, 'pick')
})

test('selected body text becomes a text pick', () => {
  const fake = {
    isCollapsed: false,
    rangeCount: 1,
    toString: () => '  这段正文  ',
  }
  const ref = textPickFromSelection('/s/abc', fake)
  assert.ok(ref)
  assert.equal(ref.kind, 'text')
  assert.equal(ref.label, '这段正文')
  assert.equal(ref.route, '/s/abc')
  assert.equal(textPickFromSelection('/', { isCollapsed: true, rangeCount: 1, toString: () => 'x' }), null)
})

test('parsePicks recovers chips that markdown would strip', () => {
  const raw = '<pick kind="task" id="t1" action="open" route="/tasks" label="写需求" />\n看这个'
  const parsed = parsePicks(raw)
  assert.equal(parsed.refs.length, 1)
  assert.equal(parsed.refs[0]?.kind, 'task')
  assert.equal(parsed.refs[0]?.id, 't1')
  assert.equal(parsed.refs[0]?.action, 'open')
  assert.equal(parsed.refs[0]?.label, '写需求')
  assert.equal(parsed.rest, '看这个')
})

function stubBox(el: HTMLElement, left: number, top: number, width: number, height: number) {
  el.getBoundingClientRect = () =>
    ({
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
      x: left,
      y: top,
      toJSON() {
        return {}
      },
    }) as DOMRect
}

test('marquee selects every kind+id object inside the rect', () => {
  const a = document.createElement('div')
  a.setAttribute('data-biu-kind', 'task')
  a.setAttribute('data-biu-id', 't1')
  a.setAttribute('data-biu-label', '甲')
  const b = document.createElement('div')
  b.setAttribute('data-biu-kind', 'task')
  b.setAttribute('data-biu-id', 't2')
  b.setAttribute('data-biu-label', '乙')
  const outside = document.createElement('div')
  outside.setAttribute('data-biu-kind', 'task')
  outside.setAttribute('data-biu-id', 't3')
  document.body.append(a, b, outside)
  stubBox(a, 10, 10, 40, 20)
  stubBox(b, 60, 12, 40, 20)
  stubBox(outside, 200, 10, 40, 20)
  const hits = resolvePicksInRect({ left: 0, top: 0, width: 120, height: 40 }, '/tasks')
  assert.deepEqual(
    hits.map((item) => item.ref.id).sort(),
    ['t1', 't2'],
  )
  a.remove()
  b.remove()
  outside.remove()
})

test('marquee skips ignored subtrees and inner action buttons', () => {
  const card = document.createElement('div')
  card.setAttribute('data-biu-kind', 'task')
  card.setAttribute('data-biu-id', 't1')
  const btn = document.createElement('button')
  btn.setAttribute('data-biu-action', 'open')
  card.append(btn)
  const ignored = document.createElement('div')
  ignored.setAttribute('data-biu-ignore', '')
  const inner = document.createElement('div')
  inner.setAttribute('data-biu-kind', 'session')
  inner.setAttribute('data-biu-id', 's1')
  ignored.append(inner)
  document.body.append(card, ignored)
  stubBox(card, 0, 0, 80, 40)
  stubBox(btn, 4, 4, 20, 12)
  stubBox(inner, 10, 10, 20, 20)
  const hits = resolvePicksInRect({ left: 0, top: 0, width: 100, height: 50 }, '/')
  assert.equal(hits.length, 1)
  assert.equal(hits[0]?.ref.kind, 'task')
  assert.equal(hits[0]?.ref.action, undefined)
  card.remove()
  ignored.remove()
})

test('marquee in the inspector does not take center-pane rows at the same height', () => {
  const center = document.createElement('div')
  center.style.overflow = 'hidden'
  const row = document.createElement('div')
  row.setAttribute('data-biu-kind', 'task')
  row.setAttribute('data-biu-id', 'center-row')
  center.append(row)
  const inspector = document.createElement('div')
  inspector.setAttribute('data-biu-kind', 'task')
  inspector.setAttribute('data-biu-id', 'inspector-row')
  document.body.append(center, inspector)
  stubBox(center, 80, 0, 120, 80)
  stubBox(row, 80, 10, 400, 20)
  stubBox(inspector, 220, 10, 80, 20)
  const hits = resolvePicksInRect({ left: 220, top: 8, width: 60, height: 24 }, '/tasks')
  assert.deepEqual(
    hits.map((item) => item.ref.id),
    ['inspector-row'],
  )
  const vis = visiblePickBox(row)
  assert.ok(vis)
  assert.equal(vis.left, 80)
  assert.equal(vis.width, 120)
  center.remove()
  inspector.remove()
})

test('clicking over the inspector does not pick overflowing center chat', () => {
  const inspector = document.createElement('aside')
  inspector.setAttribute('data-testid', 'session-inspector')
  const chrome = document.createElement('div')
  inspector.append(chrome)
  const chat = document.createElement('div')
  chat.setAttribute('data-biu-kind', 'message')
  chat.setAttribute('data-biu-id', 'm1')
  document.body.append(inspector, chat)
  stubBox(inspector, 220, 0, 200, 400)
  stubBox(chrome, 220, 0, 200, 400)
  stubBox(chat, 0, 10, 480, 40)
  Object.defineProperty(document, 'elementsFromPoint', {
    configurable: true,
    value: () => [chat],
  })
  assert.equal(pickSurfaceAtPoint(240, 20), inspector)
  assert.equal(resolvePickAtPoint(240, 20, '/s/abc'), null)
  inspector.remove()
  chat.remove()
})

test('clicking the inspector table does not pick chat stacked underneath', () => {
  const inspector = document.createElement('aside')
  inspector.setAttribute('data-testid', 'session-inspector')
  const pane = document.createElement('div')
  pane.className = 'inspector-stage-pane is-active'
  const row = document.createElement('tr')
  row.setAttribute('data-biu-kind', 'task')
  row.setAttribute('data-biu-id', 't-row')
  pane.append(row)
  inspector.append(pane)
  const chat = document.createElement('div')
  chat.setAttribute('data-biu-kind', 'message')
  chat.setAttribute('data-biu-id', 'm1')
  document.body.append(inspector, chat)
  stubBox(row, 220, 10, 80, 20)
  stubBox(chat, 0, 10, 400, 20)
  Object.defineProperty(document, 'elementsFromPoint', {
    configurable: true,
    value: () => [chat, row],
  })
  const hit = resolvePickAtPoint(240, 16, '/tasks')
  assert.equal(hit?.ref.kind, 'task')
  assert.equal(hit?.ref.id, 't-row')
  inspector.remove()
  chat.remove()
})

test('inactive inspector trajectory pane is not pickable', () => {
  const inspector = document.createElement('aside')
  inspector.setAttribute('data-testid', 'session-inspector')
  const hidden = document.createElement('div')
  hidden.className = 'inspector-stage-pane'
  const msg = document.createElement('div')
  msg.setAttribute('data-biu-kind', 'message')
  msg.setAttribute('data-biu-id', 'ghost')
  hidden.append(msg)
  inspector.append(hidden)
  document.body.append(inspector)
  stubBox(msg, 220, 10, 80, 40)
  Object.defineProperty(document, 'elementsFromPoint', {
    configurable: true,
    value: () => [msg],
  })
  assert.equal(resolvePickAtPoint(240, 20, '/s/abc'), null)
  inspector.remove()
})

test('marquee scoped to inspector skips center chat', () => {
  const inspector = document.createElement('aside')
  inspector.setAttribute('data-testid', 'session-inspector')
  const row = document.createElement('div')
  row.setAttribute('data-biu-kind', 'task')
  row.setAttribute('data-biu-id', 't-row')
  inspector.append(row)
  const chat = document.createElement('div')
  chat.setAttribute('data-biu-kind', 'message')
  chat.setAttribute('data-biu-id', 'm1')
  document.body.append(inspector, chat)
  stubBox(row, 220, 10, 80, 20)
  stubBox(chat, 220, 10, 80, 20)
  const hits = resolvePicksInRect({ left: 220, top: 8, width: 60, height: 24 }, '/tasks', inspector)
  assert.deepEqual(
    hits.map((item) => item.ref.id),
    ['t-row'],
  )
  inspector.remove()
  chat.remove()
})

test('marquee on table cells keeps the cells not the parent row', () => {
  const table = document.createElement('table')
  const row = document.createElement('tr')
  row.setAttribute('data-biu-kind', 'task')
  row.setAttribute('data-biu-id', 't1')
  row.setAttribute('data-biu-label', '写需求')
  row.setAttribute('data-biu-path', '/tasks/t1')
  const status = document.createElement('td')
  status.setAttribute('data-biu-kind', 'task')
  status.setAttribute('data-biu-id', 't1:status')
  status.setAttribute('data-biu-label', '状态')
  status.setAttribute('data-biu-path', '/tasks/t1')
  status.setAttribute('data-biu-title', '写需求')
  status.setAttribute('data-biu-field', 'status')
  status.setAttribute('data-biu-type', 'select')
  status.setAttribute('data-biu-text', '进行中')
  const title = document.createElement('td')
  title.setAttribute('data-biu-kind', 'task')
  title.setAttribute('data-biu-id', 't1:title')
  title.setAttribute('data-biu-label', '标题')
  title.setAttribute('data-biu-path', '/tasks/t1')
  title.setAttribute('data-biu-field', 'title')
  title.setAttribute('data-biu-text', '写需求')
  const other = document.createElement('td')
  other.setAttribute('data-biu-kind', 'task')
  other.setAttribute('data-biu-id', 't1:assignee')
  other.setAttribute('data-biu-field', 'assignee')
  row.append(title, status, other)
  table.append(row)
  document.body.append(table)
  stubBox(row, 0, 0, 300, 24)
  stubBox(title, 0, 0, 100, 24)
  stubBox(status, 100, 0, 100, 24)
  stubBox(other, 200, 0, 100, 24)
  const hits = resolvePicksInRect({ left: 120, top: 2, width: 40, height: 16 }, '/tasks')
  assert.equal(hits.length, 1)
  assert.equal(hits[0]?.ref.id, 't1:status')
  assert.equal(hits[0]?.ref.field, 'status')
  assert.equal(hits[0]?.ref.type, 'select')
  assert.equal(hits[0]?.ref.path, '/tasks/t1')
  assert.equal(hits[0]?.ref.text, '进行中')
  assert.equal(chipCaption(hits[0]!.ref).name, '写需求 · 状态')
  const packed = formatPicks([hits[0]!.ref])
  assert.match(packed, /"field":"status"/)
  assert.match(packed, /"type":"select"/)
  assert.match(packed, /"path":"\/tasks\/t1"/)
  table.remove()
})

test('clicking a cell reads field path and value from the td', () => {
  const row = document.createElement('tr')
  row.setAttribute('data-biu-kind', 'task')
  row.setAttribute('data-biu-id', 't1')
  const cell = document.createElement('td')
  cell.setAttribute('data-biu-kind', 'task')
  cell.setAttribute('data-biu-id', 't1:dueAt')
  cell.setAttribute('data-biu-field', 'dueAt')
  cell.setAttribute('data-biu-type', 'datetime')
  cell.setAttribute('data-biu-path', '/tasks/t1')
  cell.setAttribute('data-biu-text', '2026/09/21 00:00')
  cell.setAttribute('data-biu-label', '截止')
  const inner = document.createElement('span')
  inner.textContent = '2026/09/21 00:00'
  cell.append(inner)
  row.append(cell)
  document.body.append(row)
  const hit = resolvePickFromNode(inner, '/tasks')
  assert.ok(hit)
  assert.equal(hit.ref.field, 'dueAt')
  assert.equal(hit.ref.type, 'datetime')
  assert.equal(hit.ref.path, '/tasks/t1')
  assert.equal(hit.ref.id, 't1:dueAt')
  row.remove()
})

test('dedupePicks keeps one chip per kind+id', () => {
  const refs = dedupePicks([
    { kind: 'task', id: 't1', label: '甲', route: '/tasks' },
    { kind: 'task', id: 't1', label: '甲', action: 'open', route: '/tasks' },
    { kind: 'task', id: 't2', label: '乙', route: '/tasks' },
  ])
  assert.equal(refs.length, 2)
  assert.equal(refs[0]?.id, 't1')
  assert.equal(refs[0]?.action, 'open')
  assert.equal(refs[1]?.id, 't2')
})

test('editor paragraphs headings lists and plugin shells are pickable', () => {
  const root = document.createElement('div')
  root.className = 'tiptap'
  const p = document.createElement('p')
  p.textContent = '一段正文'
  const h2 = document.createElement('h2')
  h2.textContent = '小标题'
  const li = document.createElement('li')
  const inner = document.createElement('p')
  inner.textContent = '列表项'
  li.append(inner)
  const ul = document.createElement('ul')
  ul.append(li)
  const img = document.createElement('img')
  img.src = '/api/db/file/cover.png'
  img.alt = '封面'
  const table = document.createElement('table')
  const row = document.createElement('tr')
  const cell = document.createElement('td')
  cell.textContent = '格'
  row.append(cell)
  table.append(row)
  const block = document.createElement('div')
  block.className = 'page-block'
  block.setAttribute('data-page-block', 'sandbox')
  block.setAttribute('data-biu-kind', 'plugin')
  block.setAttribute('data-biu-id', 'page-sandbox:html')
  block.setAttribute('data-biu-label', 'HTML')
  root.append(p, h2, ul, img, table, block)
  document.body.append(root)
  stubBox(p, 0, 0, 100, 20)
  stubBox(h2, 0, 24, 100, 20)
  stubBox(li, 0, 48, 100, 20)
  stubBox(inner, 0, 48, 100, 20)
  stubBox(img, 0, 72, 100, 20)
  stubBox(table, 0, 96, 100, 20)
  stubBox(cell, 0, 96, 100, 20)
  stubBox(block, 0, 120, 100, 40)
  const fromImg = resolvePickFromNode(img, '/pages/p1')
  assert.equal(fromImg?.ref.kind, 'block')
  const fromTable = resolvePickFromNode(cell, '/pages/p1')
  assert.equal(fromTable?.el.tagName, 'TABLE')
  const fromP = resolvePickFromNode(p, '/pages/p1')
  assert.equal(fromP?.ref.kind, 'block')
  assert.equal(fromP?.ref.label, '一段正文')
  assert.equal(editorBlockElFromNode(inner), li)
  const fromLi = resolvePickFromNode(inner, '/pages/p1')
  assert.equal(fromLi?.ref.kind, 'block')
  assert.equal(fromLi?.ref.label, '列表项')
  const fromPlugin = resolvePickFromNode(block, '/pages/p1')
  assert.equal(fromPlugin?.ref.kind, 'plugin')
  assert.equal(fromPlugin?.ref.id, 'page-sandbox:html')
  const hits = resolvePicksInRect({ left: 0, top: 0, width: 120, height: 180 }, '/pages/p1', root)
  const kinds = hits.map((item) => item.ref.kind).sort()
  assert.ok(kinds.includes('block'))
  assert.ok(kinds.includes('plugin'))
  root.remove()
})

test('html surface pick carries page path and markdown lines like a block', () => {
  const root = document.createElement('div')
  root.className = 'tiptap'
  const block = document.createElement('div')
  block.className = 'page-block'
  block.setAttribute('data-page-block', 'sandbox')
  block.setAttribute('data-page-block-plugin', 'page-sandbox')
  block.setAttribute('data-biu-plugin', 'page-sandbox')
  const card = document.createElement('div')
  card.setAttribute('data-biu-kind', 'html')
  card.setAttribute('data-biu-id', 'html:0-abcd:0/1')
  card.setAttribute('data-biu-label', '静态富排版')
  card.textContent = '静态富排版，不跑脚本'
  block.append(card)
  root.append(block)
  document.body.append(root)
  bindEditorTextHost(root, {
    path: '/pages/p002',
    locusFromSelection: () => null,
    locusFromElement: (el) =>
      el === block || block.contains(el)
        ? { start_line: 14, end_line: 22, text: ':::html\n<div>静态富排版</div>\n:::' }
        : null,
  })
  const hit = resolvePickFromNode(card, '/s/abc')
  assert.ok(hit)
  assert.equal(hit.ref.kind, 'html')
  assert.equal(hit.ref.id, 'html:0-abcd:0/1')
  assert.equal(hit.ref.path, '/pages/p002')
  assert.equal(hit.ref.start_line, undefined)
  assert.equal(hit.ref.end_line, undefined)
  assert.equal(hit.ref.text, undefined)
  assert.equal(hit.ref.selection, '静态富排版，不跑脚本')
  assert.equal(hit.ref.plugin, 'page-sandbox')
  assert.match(hit.ref.element ?? '', /静态富排版，不跑脚本/)
  assert.doesNotMatch(hit.ref.element ?? '', /data-biu-kind/)
  assert.equal(chipCaption(hit.ref).span, '')
  const packed = formatPicks([hit.ref])
  assert.match(packed, /"plugin":"page-sandbox"/)
  assert.match(packed, /"path":"\/pages\/p002"/)
  assert.match(packed, /"element":/)
  assert.doesNotMatch(packed, /start_line/)
  assert.doesNotMatch(packed, /:::html/)
  assert.doesNotMatch(packed, /"text":/)
  bindEditorTextHost(root, null)
  root.remove()
})

test('pick reaches stamped nodes inside an open sandbox shadow', () => {
  const root = document.createElement('div')
  root.className = 'tiptap'
  const block = document.createElement('div')
  block.className = 'page-block'
  block.setAttribute('data-page-block', 'sandbox')
  block.setAttribute('data-page-block-plugin', 'page-sandbox')
  block.setAttribute('data-biu-plugin', 'page-sandbox')
  const host = document.createElement('div')
  host.setAttribute('data-sandbox', '')
  block.append(host)
  root.append(block)
  document.body.append(root)
  const shadow = host.attachShadow({ mode: 'open' })
  const inner = document.createElement('button')
  inner.textContent = '点过 0 次'
  inner.setAttribute('data-sandbox-pick', '')
  inner.setAttribute('data-biu-kind', 'sandbox')
  inner.setAttribute('data-biu-id', 'sandbox:0-x:0/1')
  inner.setAttribute('data-biu-label', '点过 0 次')
  inner.setAttribute('data-biu-plugin', 'page-sandbox')
  shadow.append(inner)
  stubBox(inner, 10, 10, 80, 20)
  stubBox(host, 0, 0, 100, 80)
  stubBox(block, 0, 0, 100, 80)
  bindEditorTextHost(root, {
    path: '/pages/p002',
    locusFromSelection: () => null,
    locusFromElement: (el) =>
      el === block || block.contains(el) || host.contains(el) || inner === el
        ? { start_line: 3, end_line: 8, text: ':::editorBlock\nexport default function App() {}\n:::' }
        : null,
  })
  const hit = resolvePickFromNode(inner, '/s/abc')
  assert.ok(hit)
  assert.equal(hit.ref.kind, 'sandbox')
  assert.equal(hit.ref.id, 'sandbox:0-x:0/1')
  assert.equal(hit.ref.plugin, 'page-sandbox')
  assert.equal(hit.ref.path, '/pages/p002')
  assert.equal(hit.ref.start_line, undefined)
  assert.equal(hit.ref.selection, '点过 0 次')
  assert.equal(hit.ref.text, undefined)
  assert.equal(chipCaption(hit.ref).span, '')
  assert.doesNotMatch(formatPicks([hit.ref]), /:::editorBlock|start_line/)
  const boxed = resolvePicksInRect({ left: 8, top: 8, width: 40, height: 20 }, '/s/abc', root)
  assert.equal(boxed.some((item) => item.ref.id === 'sandbox:0-x:0/1'), true)
  host.setAttribute('data-biu-kind', 'plugin')
  host.setAttribute('data-biu-id', 'page-sandbox:0/0')
  Object.defineProperty(document, 'elementsFromPoint', {
    configurable: true,
    value: () => [host, block, root],
  })
  const at = resolvePickAtPoint(20, 15, '/s/abc')
  assert.ok(at)
  assert.equal(at.ref.kind, 'sandbox')
  assert.equal(at.ref.id, 'sandbox:0-x:0/1')
  bindEditorTextHost(root, null)
  root.remove()
})

test('sandbox inner pick does not send the whole fence as text', () => {
  const root = document.createElement('div')
  root.className = 'tiptap'
  const block = document.createElement('div')
  block.className = 'page-block'
  block.setAttribute('data-page-block', 'sandbox')
  const host = document.createElement('div')
  host.setAttribute('data-sandbox', '')
  block.append(host)
  root.append(block)
  document.body.append(root)
  const shadow = host.attachShadow({ mode: 'open' })
  const inner = document.createElement('h1')
  inner.textContent = '能做什么，不能做什么'
  inner.setAttribute('data-sandbox-pick', '')
  inner.setAttribute('data-biu-kind', 'sandbox')
  inner.setAttribute('data-biu-id', 'sandbox:0-x:0/0')
  inner.setAttribute('data-biu-label', '能做什么')
  shadow.append(inner)
  const fence = ':::editorBlock {kind=sandbox}\nexport default function App(){return <h1>能做什么，不能做什么</h1>}\n:::'
  bindEditorTextHost(root, {
    path: '/pages/p002',
    locusFromSelection: () => null,
    locusFromElement: (el) =>
      el === block || block.contains(el)
        ? { start_line: 1, end_line: 4, text: fence, selection: fence }
        : null,
  })
  const hit = resolvePickFromNode(inner, '/s/abc')
  assert.ok(hit)
  assert.equal(hit.ref.kind, 'sandbox')
  assert.equal(hit.ref.id, 'sandbox:0-x:0/0')
  assert.equal(hit.ref.text, undefined)
  assert.equal(hit.ref.start_line, undefined)
  assert.equal(hit.ref.selection, '能做什么，不能做什么')
  assert.notEqual(hit.ref.selection, fence)
  assert.equal(chipCaption(hit.ref).name, '能做什么')
  assert.equal(chipCaption(hit.ref).span, '')
  const packed = formatPicks([hit.ref])
  assert.match(packed, /"selection":"能做什么，不能做什么"/)
  assert.doesNotMatch(packed, /:::editorBlock/)
  assert.doesNotMatch(packed, /"text":/)
  assert.doesNotMatch(packed, /start_line/)
  bindEditorTextHost(root, null)
  root.remove()
})

test('html block pick names the inner node even when the host is the plugin shell', () => {
  const root = document.createElement('div')
  root.className = 'tiptap'
  const block = document.createElement('div')
  block.className = 'page-block'
  block.setAttribute('data-page-block', 'sandbox')
  block.setAttribute('data-biu-kind', 'plugin')
  block.setAttribute('data-biu-id', 'page-sandbox:html')
  block.setAttribute('data-biu-label', 'HTML')
  const title = document.createElement('div')
  title.textContent = '达米恩·查泽雷'
  block.append(title)
  root.append(block)
  document.body.append(root)
  const hit = resolvePickFromNode(title, '/pages/p1')
  assert.ok(hit)
  assert.match(hit.ref.element ?? '', /达米恩·查泽雷/)
  assert.doesNotMatch(hit.ref.element ?? '', /data-biu-kind="plugin"/)
  root.remove()
})

test('page-host source lines keep sandbox locus instead of inner html', () => {
  const pane = document.createElement('div')
  pane.className = 'page-host-code-pane'
  pane.setAttribute('data-testid', 'page-host-code')
  pane.setAttribute('data-biu-kind', 'sandbox')
  pane.setAttribute('data-biu-id', 'sandbox:page-host-home-site1:source')
  pane.setAttribute('data-biu-label', '官网')
  const source = document.createElement('div')
  source.className = 'page-source'
  const line = document.createElement('div')
  line.className = 'cm-line'
  line.textContent = 'export default function App() {}'
  source.append(line)
  pane.append(source)
  document.body.append(pane)
  bindEditorTextHost(source, {
    path: '/pages/home',
    name: 'view-home-site1.jsx',
    title: '官网',
    locusFromSelection: () => null,
    locusFromElement: (el) =>
      el === line || line.contains(el)
        ? { start_line: 4, end_line: 4, text: 'export default function App() {}' }
        : null,
  })
  stubBox(line, 10, 40, 240, 18)
  stubBox(pane, 0, 0, 400, 200)
  const hit = resolvePickFromNode(line, '/pages/home')
  assert.ok(hit)
  assert.equal(hit.el, line)
  assert.equal(hit.ref.kind, 'sandbox')
  assert.equal(hit.ref.start_line, 4)
  assert.equal(hit.ref.end_line, 4)
  assert.equal(hit.ref.text, 'export default function App() {}')
  assert.equal(hit.ref.path, '/pages/home')
  assert.equal(hit.ref.name, 'view-home-site1.jsx')
  assert.equal(hit.ref.element, undefined)
  assert.match(formatPicks([hit.ref]), /"name":"view-home-site1.jsx"/)
  bindEditorTextHost(source, null)
  pane.remove()
})

test('pick reaches stamped nodes inside a light-DOM page-host sandbox', () => {
  const shell = document.createElement('div')
  shell.className = 'page-editor is-host'
  const host = document.createElement('div')
  host.setAttribute('data-sandbox', '')
  host.setAttribute('data-testid', 'page-host-preview')
  host.setAttribute('data-biu-path', '/pages/home')
  host.setAttribute('data-biu-name', 'view-home-site1.jsx')
  const inner = document.createElement('button')
  inner.textContent = '表格'
  inner.setAttribute('data-sandbox-pick', '')
  inner.setAttribute('data-biu-kind', 'sandbox')
  inner.setAttribute('data-biu-id', 'sandbox:page-host-home-site1:0/1')
  inner.setAttribute('data-biu-label', '表格')
  inner.setAttribute('data-biu-path', '/pages/home')
  inner.setAttribute('data-biu-name', 'view-home-site1.jsx')
  host.append(inner)
  shell.append(host)
  document.body.append(shell)
  stubBox(inner, 10, 10, 80, 20)
  stubBox(host, 0, 0, 200, 160)
  const fromNode = resolvePickFromNode(inner, '/pages/home')
  assert.ok(fromNode)
  assert.equal(fromNode.ref.kind, 'sandbox')
  assert.equal(fromNode.ref.id, 'sandbox:page-host-home-site1:0/1')
  assert.equal(fromNode.ref.path, '/pages/home')
  assert.equal(fromNode.ref.name, 'view-home-site1.jsx')
  Object.defineProperty(document, 'elementsFromPoint', {
    configurable: true,
    value: () => [inner, host, shell],
  })
  const at = resolvePickAtPoint(20, 15, '/pages/home')
  assert.ok(at)
  assert.equal(at.ref.kind, 'sandbox')
  assert.equal(at.ref.id, 'sandbox:page-host-home-site1:0/1')
  const event = {
    clientX: 20,
    clientY: 15,
    composedPath: () => [inner, host, shell, document.body],
  } as unknown as PointerEvent
  const fromEvent = resolvePickFromEvent(event, '/pages/home')
  assert.ok(fromEvent)
  assert.equal(fromEvent.ref.kind, 'sandbox')
  assert.equal(fromEvent.ref.id, 'sandbox:page-host-home-site1:0/1')
  shell.remove()
})

test('sandbox pick walks composed path and prefers inner sandbox stamps', async () => {
  const { readFile } = await import('node:fs/promises')
  const { resolve } = await import('node:path')
  const resolveSrc = await readFile(resolve(import.meta.dirname, './resolve.ts'), 'utf8')
  const overlaySrc = await readFile(resolve(import.meta.dirname, './overlay.tsx'), 'utf8')
  assert.match(resolveSrc, /function refineSandboxPick/)
  assert.match(resolveSrc, /function sandboxInnerAtPoint/)
  assert.match(resolveSrc, /function sandboxInnerFromEvent/)
  assert.match(resolveSrc, /function resolvePickFromEvent/)
  assert.match(resolveSrc, /document\.querySelectorAll\('\[data-sandbox\]'\)/)
  assert.match(resolveSrc, /host\.shadowRoot\.querySelectorAll/)
  assert.match(resolveSrc, /refineSandboxPick\(resolvePickFromNode/)
  assert.match(overlaySrc, /pathHasEditor/)
  assert.match(overlaySrc, /composedPath\(\)/)
  assert.match(overlaySrc, /resolvePickFromEvent/)
})

test('block_id and parent_block_id roundtrip through formatPicks, parsePicks, attrs, dedupePicks, and omit when undefined', async () => {
  const { pickChipAttrs, pickRefFromAttrs, withPickLocus } = await import('./types.ts')
  const ref = withPickLocus(
    {
      kind: 'text',
      id: 'initial',
      label: 'Cell A',
      title: 'Specs',
      route: '/database/pages/record/p1',
      path: '/pages/p1',
    },
    {
      start_line: 7,
      end_line: 7,
      text: '| Cell A | Cell B |',
      selection: 'Cell A',
      block_id: 'para1111',
      parent_block_id: 'cell1111',
    },
  )
  assert.equal(ref.block_id, 'para1111')
  assert.equal(ref.parent_block_id, 'cell1111')

  const serialized = formatPicks([ref])
  assert.match(serialized, /"block_id":"para1111"/)
  assert.match(serialized, /"parent_block_id":"cell1111"/)
  assert.match(serialized, /"start_line":7/)

  const parsed = parsePicks(serialized)
  assert.equal(parsed.refs.length, 1)
  assert.equal(parsed.refs[0]?.block_id, 'para1111')
  assert.equal(parsed.refs[0]?.parent_block_id, 'cell1111')
  assert.equal(parsed.refs[0]?.start_line, 7)

  const fromAttrs = pickRefFromAttrs(pickChipAttrs(ref))
  assert.equal(fromAttrs?.block_id, 'para1111')
  assert.equal(fromAttrs?.parent_block_id, 'cell1111')

  // Same line and identical text in two different blocks produce distinct pick IDs
  const sibling = withPickLocus(
    {
      kind: 'text',
      id: 'initial2',
      label: 'Cell A',
      title: 'Specs',
      route: '/database/pages/record/p1',
      path: '/pages/p1',
    },
    {
      start_line: 7,
      end_line: 7,
      text: '| Cell A | Cell B |',
      selection: 'Cell A',
      block_id: 'para2222',
      parent_block_id: 'cell2222',
    },
  )
  assert.notEqual(ref.id, sibling.id)
  assert.equal(dedupePicks([ref, sibling]).length, 2)

  // dedupePicks preserves block IDs on partial follow-up and clears stale parent_block_id when updated to a top-level block
  const preserved = dedupePicks([ref, { kind: 'text', id: ref.id, label: 'Cell A', route: ref.route }])
  assert.equal(preserved[0]?.block_id, 'para1111')
  assert.equal(preserved[0]?.parent_block_id, 'cell1111')
  const updatedTop = dedupePicks([
    ref,
    { kind: 'text', id: ref.id, label: 'Cell A', route: ref.route, block_id: 'top99999' },
  ])
  assert.equal(updatedTop[0]?.block_id, 'top99999')
  assert.equal(updatedTop[0]?.parent_block_id, undefined)

  // Omitted from <pick> JSON when undefined
  const plain = formatPicks([
    {
      kind: 'text',
      id: 'plain1',
      label: 'hello',
      route: '/pages/p1',
      path: '/pages/p1',
      start_line: 1,
      end_line: 1,
      text: 'hello',
      selection: 'hello',
    },
  ])
  assert.doesNotMatch(plain, /block_id|parent_block_id/)
})
