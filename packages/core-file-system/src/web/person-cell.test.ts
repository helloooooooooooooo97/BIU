/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, test, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import { getInspectorDbPath, resetInspectorDbPathMemory } from './inspector-db-route.ts'
import { PersonFace, PersonPickPanel, personInspectTarget } from './person-cell.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

test('person inspect target opens agents on sessions and users on members', () => {
  assert.deepEqual(personInspectTarget({ kind: 'agent', name: '甲', sessionId: 'sess-a' }), {
    collection: '/agents',
    recordId: 'sess-a',
  })
  assert.deepEqual(personInspectTarget({ kind: 'user', name: 'Ada', accountId: 'acc-1' }), {
    collection: '/workspace-members',
    recordId: 'acc-1',
  })
  assert.equal(personInspectTarget({ kind: 'user', name: '用户' }), null)
  assert.equal(personInspectTarget({ kind: 'system', name: '系统' }), null)
  assert.equal(personInspectTarget({ kind: 'agent', name: '无名' }), null)
})

test('person pick list caps at ten visible rows', () => {
  const css = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
  assert.match(css, /\.fsdb-person-options\{[^}]*max-height:calc\(10 \* 28px \+ 9 \* 2px\)/)
  assert.match(css, /\.fsdb-person-options\{[^}]*overflow:auto/)
  assert.match(css, /\.fsdb-person-option\{[^}]*min-height:28px/)
  assert.match(css, /\.fsdb-person-avatar\{[^}]*color:var\(--biu-color-icon-fixed\)/)
})

test('person pick panel searches workspace members and agents without synthetic system/user entries', async () => {
  const fetched: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    fetched.push(url)
    if (url.includes('workspace-members')) {
      return new Response(
        JSON.stringify({ items: [{ id: 'acc-1', title: 'Ada', email: 'ada@example.com' }], total: 1 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('agents')) {
      return new Response(
        JSON.stringify({ items: [{ id: 'sess-1', title: '策划助手' }], total: 1 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ items: [], total: 0 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  const view = render(
    createElement(PersonPickPanel, {
      value: null,
      onChange: () => undefined,
    }),
  )
  const searchInput = view.container.querySelector<HTMLInputElement>('input[placeholder="搜索成员或代理"]')
  assert.ok(searchInput, 'expected search input for members and agents')

  await waitFor(() => {
    assert.match(view.container.textContent ?? '', /Ada/)
    assert.match(view.container.textContent ?? '', /策划助手/)
  })
  assert.equal(fetched.some((u) => u.includes('workspace-members')), true)
  assert.equal(fetched.some((u) => u.includes('agents')), true)

  const optionTexts = Array.from(view.container.querySelectorAll('.fsdb-person-option')).map((el) => el.textContent?.trim())
  assert.equal(optionTexts.includes('系统'), false)
  assert.equal(optionTexts.includes('用户'), false)

  // Second mount within TTL reuses cached member & agent lists without refetching
  const countAfterFirst = fetched.length
  cleanup()
  const second = render(
    createElement(PersonPickPanel, {
      value: null,
      onChange: () => undefined,
    }),
  )
  await waitFor(() => {
    assert.match(second.container.textContent ?? '', /策划助手/)
  })
  assert.equal(fetched.length, countAfterFirst)
})

test('table person cells render stamped name and mascot without fetching sessions', () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
  const view = render(
    createElement(PersonFace, {
      value: {
        kind: 'agent',
        name: '小助手',
        sessionId: 'sess-stamped',
        mascot: { shape: 'blob', color: 'blue', eye: 0 },
      },
    }),
  )
  assert.equal(fetchSpy.mock.calls.length, 0)
  const btn = view.container.querySelector<HTMLButtonElement>('button.fsdb-person')
  assert.ok(btn)
  assert.match(btn.getAttribute('title') ?? '', /在右侧打开/)
  assert.match(btn.textContent ?? '', /小助手/)
  assert.ok(view.container.querySelector('.sidebar-mascot'))
  assert.equal(view.container.querySelector('.fsdb-person-dot'), null)
  assert.equal(view.container.querySelector('.sidebar-mascot-status'), null)
})

test('clicking a member opens its record in the right inspector before any external profile link', async () => {
  localStorage.clear()
  resetInspectorDbPathMemory()
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  let bubbled = 0, opened = 0
  const open = () => { opened++ }
  window.addEventListener('biu:inspector-open', open)
  try {
    await act(async () => {
      root.render(createElement('div', { onClick: () => { bubbled++ } }, createElement(PersonFace, { value: { kind: 'user', name: '成员', accountId: 'member-account', url: 'https://example.com/profile' } })))
    })
    const button = container.querySelector<HTMLButtonElement>('button.fsdb-person')
    assert.ok(button, 'known workspace members are inspector buttons')
    assert.equal(container.querySelector('a'), null)
    await act(async () => { button.click() })
    assert.match(getInspectorDbPath('database:/workspace-members'), /\/workspace-members\/(?:view\/[^/]+\/)?record\/member-account$/)
    assert.equal(opened, 1)
    assert.equal(bubbled, 0, 'member clicks do not open the surrounding cell editor')
  } finally {
    await act(async () => root.unmount())
    container.remove()
    window.removeEventListener('biu:inspector-open', open)
    localStorage.clear()
    resetInspectorDbPathMemory()
  }
})

test('user person cells render AiAvatar mesh instead of silhouette icon when no custom photo is set', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(createElement(PersonFace, { value: { kind: 'user', name: '97', accountId: 'acc_97' } }))
    })
    const aiAvatar = container.querySelector('svg[data-ai-avatar="mesh"]')
    assert.ok(aiAvatar, 'user without custom photo renders multi-color AiAvatar')
    assert.equal(container.querySelector('.fsdb-person-avatar'), null)

    await act(async () => {
      root.render(createElement(PersonFace, { value: { kind: 'system', name: '系统' } }))
    })
    assert.ok(container.querySelector('.fsdb-person-avatar'), 'system keeps system chip avatar')

    await act(async () => {
      root.render(
        createElement(PersonFace, {
          value: { kind: 'user', name: 'BIU官方', url: 'https://github.com/helloooooooooooooo97/biu' },
        }),
      )
    })
    const officialAvatar = container.querySelector('svg[data-biu-official-avatar="brand-mark"]')
    assert.ok(officialAvatar, 'BIU官方 renders the official BIU team brand mark avatar')
    assert.equal(container.querySelector('svg[data-ai-avatar="mesh"]'), null)
    assert.ok(officialAvatar.querySelector('circle[fill="#ffffff"]'), 'official avatar keeps white circle backdrop matching blog byline')
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})
