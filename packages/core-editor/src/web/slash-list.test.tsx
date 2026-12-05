import { createRef } from 'react'
import { act, render } from '@testing-library/react'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { PAGE_EDITOR_STYLE } from './style.ts'
import { scrollMenuChild, SlashList } from './slash-list.tsx'
import { SLASH_ITEMS } from './slash.ts'

test('scrollMenuChild only moves the menu scrollTop', () => {
  const list = document.createElement('div')
  const item = document.createElement('button')
  Object.defineProperty(list, 'clientHeight', { value: 80 })
  Object.defineProperty(list, 'scrollTop', { value: 0, writable: true })
  Object.defineProperty(item, 'offsetTop', { value: 200 })
  Object.defineProperty(item, 'offsetHeight', { value: 46 })
  scrollMenuChild(list, item)
  assert.equal(list.scrollTop, 166)
})

test('slash list keeps overflow-y auto', () => {
  const style = document.createElement('style')
  // jsdom's CSSOM parser does not understand CSS `@layer` wrappers; unwrap outer `@layer components { ... }` for computed-style checks.
  style.textContent = PAGE_EDITOR_STYLE.replace(/^\s*@layer\s+[\w-]+\s*\{([\s\S]*)\}\s*$/, '$1')
  document.head.appendChild(style)
  const ref = createRef<{ onKeyDown: (props: { event: KeyboardEvent }) => boolean }>()
  const { container } = render(<SlashList ref={ref} items={SLASH_ITEMS} command={() => undefined} />)
  const list = container.querySelector('.page-slash-list') as HTMLDivElement
  act(() => {
    ref.current?.onKeyDown({ event: new KeyboardEvent('keydown', { key: 'ArrowDown' }) })
  })
  assert.equal(getComputedStyle(list).overflowY, 'auto')
  assert.equal(getComputedStyle(container.querySelector('.page-slash') as HTMLDivElement).position, 'fixed')
  assert.equal(getComputedStyle(container.querySelector('.page-slash') as HTMLDivElement).zIndex, 'var(--biu-z-toast)')
  assert.equal(getComputedStyle(container.querySelector('.page-slash-icon') as HTMLElement).width, '18px')
  assert.match(container.innerHTML, /关闭菜单/)
  assert.match(container.innerHTML, /基础模块/)
  assert.match(PAGE_EDITOR_STYLE, /\.page-editor \.tiptap \.is-empty::before\{[^}]*color:var\(--biu-color-text-placeholder\)/)
  assert.doesNotMatch(PAGE_EDITOR_STYLE, /html:not\(\.dark\) \.page-editor \.tiptap \.is-empty::before/)
  assert.match(PAGE_EDITOR_STYLE, /\.page-slash\{[^}]*border:var\(--biu-stroke-width\) solid/)
  assert.match(PAGE_EDITOR_STYLE, /\.page-slash-item\{[^}]*border:var\(--biu-stroke-width\) solid transparent/)
  assert.doesNotMatch(PAGE_EDITOR_STYLE, /width:46px/)
  assert.doesNotMatch(PAGE_EDITOR_STYLE, /\.page-slash\{[^}]*0 0 0 1px/)
  style.remove()
})

test('enter runs the visually active item after groups reorder results', () => {
  const ref = createRef<{ onKeyDown: (props: { event: KeyboardEvent }) => boolean }>()
  const base = SLASH_ITEMS[0]!
  const picked: string[] = []
  const items = [
    { ...base, id: 'browser', label: '浏览器', blockType: 'browser', blockTypeLabel: '浏览器' },
    { ...base, id: 'websql', label: 'WebSQL', blockType: 'basic', blockTypeLabel: '基础模块' },
  ]
  const { container } = render(
    <SlashList ref={ref} items={items} command={(item) => picked.push(item.id)} />,
  )
  assert.equal(container.querySelector('.page-slash-item.is-active')?.textContent?.trim(), '+WebSQL')
  act(() => {
    ref.current?.onKeyDown({ event: new KeyboardEvent('keydown', { key: 'Enter' }) })
  })
  assert.deepEqual(picked, ['websql'])
})

test('failed slash item shows a plugin log link that does not insert', () => {
  const ref = createRef<{ onKeyDown: (props: { event: KeyboardEvent }) => boolean }>()
  const base = SLASH_ITEMS[0]!
  const picked: string[] = []
  const paths: string[] = []
  const original = window.history.pushState.bind(window.history)
  window.history.pushState = ((...args: Parameters<History['pushState']>) => {
    paths.push(String(args[2] ?? ''))
    return original(...args)
  }) as History['pushState']
  try {
    const { container } = render(
      <SlashList
        ref={ref}
        items={[
          {
            ...base,
            id: 'page-toc',
            label: '目录',
            status: 'failed',
            pluginHref: '/database/plugins/record/page-toc',
            command: () => undefined,
          },
        ]}
        command={(item) => picked.push(item.id)}
      />,
    )
    assert.match(container.textContent ?? '', /启动失败/)
    const link = container.querySelector('[data-testid="page-slash-plugin-link"]') as HTMLElement
    assert.equal(link.textContent, '去插件页看日志')
    link.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    assert.deepEqual(picked, [])
    assert.equal(paths.at(-1), '/database/plugins/record/page-toc')
  } finally {
    window.history.pushState = original
  }
})

test('slash list renders 16x16 svg icons for built-in and block items', () => {
  const base = SLASH_ITEMS[0]!
  const ids = [
    'bullet',
    'ordered',
    'quote',
    'code',
    'divider',
    'image',
    'slide',
    'table',
    'database',
    'excalidraw',
    'html',
    'video',
    'browser',
    'run',
    'sandbox',
  ]
  const items = ids.map((id) => ({
    ...base,
    id,
    label: id,
    blockType: 'basic',
    blockTypeLabel: '基础模块',
  }))
  const { container } = render(<SlashList items={items} command={() => undefined} />)
  const icons = Array.from(container.querySelectorAll('.page-slash-icon'))
  assert.equal(icons.length, ids.length)
  for (let i = 0; i < ids.length; i += 1) {
    const svg = icons[i]?.querySelector('svg')
    assert.ok(svg, `slash icon for ${ids[i]} should render an svg`)
    assert.equal(svg.getAttribute('viewBox'), '0 0 16 16', `slash icon for ${ids[i]} should use 16x16 viewBox`)
  }
})
