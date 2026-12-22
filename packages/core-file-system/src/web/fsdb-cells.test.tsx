import { test } from 'vitest'
import assert from 'node:assert/strict'
import { render } from '@testing-library/react'
import { ActionCell, actionIcon, DefaultCell, fieldDraftValue } from './fsdb-cells.tsx'
import { tagTone } from '@biu/biu-ui/tag-chip'
import { AGENT_ACTIVITY_STATE_TONES } from './fields.ts'

test('Skill sync actions use distinct directional icons', () => {
  const pull = render(actionIcon('sync-from-directory'))
  const push = render(actionIcon('sync-to-directory'))
  const fallback = render(actionIcon('unknown-action'))
  assert.notEqual(pull.container.innerHTML, push.container.innerHTML)
  assert.notEqual(pull.container.innerHTML, fallback.container.innerHTML)
  assert.notEqual(push.container.innerHTML, fallback.container.innerHTML)
})

test('rename action uses the sparkles icon', () => {
  const rename = render(actionIcon('rename'))
  const edit = render(actionIcon('edit'))
  const bolt = render(actionIcon('unknown-action'))
  assert.notEqual(rename.container.innerHTML, edit.container.innerHTML)
  assert.notEqual(rename.container.innerHTML, bolt.container.innerHTML)
})

test('chat action uses the chat bubble icon', () => {
  const chat = render(actionIcon('chat'))
  const report = render(actionIcon('report'))
  const bolt = render(actionIcon('unknown-action'))
  assert.equal(chat.container.innerHTML, report.container.innerHTML)
  assert.notEqual(chat.container.innerHTML, bolt.container.innerHTML)
})

test('add-child action uses the plus icon', () => {
  const add = render(actionIcon('add-child'))
  const bolt = render(actionIcon('unknown-action'))
  assert.notEqual(add.container.innerHTML, bolt.container.innerHTML)
})

test('enable and disable actions use play and stop glyphs', () => {
  const on = render(actionIcon('enable'))
  const off = render(actionIcon('disable'))
  const play = render(actionIcon('play'))
  const stop = render(actionIcon('stop'))
  const bolt = render(actionIcon('unknown-action'))
  assert.equal(on.container.innerHTML, play.container.innerHTML)
  assert.equal(off.container.innerHTML, stop.container.innerHTML)
  assert.notEqual(on.container.innerHTML, off.container.innerHTML)
  assert.notEqual(on.container.innerHTML, bolt.container.innerHTML)
  assert.notEqual(off.container.innerHTML, bolt.container.innerHTML)
})

test('attachment cells render a file link, not a broken image', () => {
  const { container } = render(
    <DefaultCell field={{ type: 'attachment' }} value={{ name: 'notes.pdf', href: 'https://cdn.example/notes.pdf' }} />,
  )
  assert.equal(container.querySelector('img'), null)
  assert.ok(container.querySelector('.fsdb-file.is-chip'))
  const name = container.querySelector('.fsdb-file-name')
  assert.equal(name?.textContent, 'notes.pdf')
  assert.ok(container.querySelector('svg[data-slot="icon"]'))
  const download = container.querySelector('a.fsdb-file-dl') as HTMLAnchorElement
  assert.equal(download?.href, 'https://cdn.example/notes.pdf')
  assert.equal(download?.getAttribute('download'), 'notes.pdf')
  assert.equal(container.querySelector('[data-testid="fsdb-file-remove"]'), null)
})

test('db attachment downloads keep the original filename', () => {
  const hashed = `${'ab'.repeat(32)}.md`
  const { container } = render(
    <DefaultCell field={{ type: 'attachment' }} value={{ name: '规划.md', href: `/api/db/file/${hashed}` }} />,
  )
  const download = container.querySelector('a.fsdb-file-dl') as HTMLAnchorElement
  assert.match(download?.getAttribute('href') ?? '', /download=%E8%A7%84%E5%88%92\.md/)
  assert.equal(download?.getAttribute('download'), '规划.md')
})

test('writable attachment cells can delete the file', () => {
  let next: unknown = null
  const { container } = render(
    <DefaultCell
      field={{ type: 'attachment', writable: true }}
      value={{ name: 'notes.pdf', href: 'https://cdn.example/notes.pdf' }}
      onChange={(value) => {
        next = value
      }}
    />,
  )
  const remove = container.querySelector('[data-testid="fsdb-file-remove"]') as HTMLButtonElement
  assert.equal(Boolean(remove), true)
  remove.click()
  assert.equal(next, '')
})

test('attachment cells can show more than one file', () => {
  const { container } = render(
    <DefaultCell
      field={{ type: 'attachment' }}
      value={[
        { name: 'a.pdf', href: 'https://cdn.example/a.pdf' },
        { name: 'b.pdf', href: 'https://cdn.example/b.pdf' },
      ]}
    />,
  )
  assert.equal(container.querySelectorAll('.fsdb-file-name').length, 2)
  assert.equal(container.querySelectorAll('a.fsdb-file-dl').length, 2)
})

test('image cells still render a thumbnail', () => {
  const { container } = render(<DefaultCell field={{ type: 'image' }} value="/page-covers/blue.png" />)
  const img = container.querySelector('img') as HTMLImageElement
  assert.equal(Boolean(img?.src.endsWith('/page-covers/blue.png')), true)
  assert.equal(img?.getAttribute('width'), '28')
  assert.equal(img?.getAttribute('height'), '18')
})

test('image cells can show more than one thumbnail', () => {
  const { container } = render(
    <DefaultCell field={{ type: 'image' }} value={['/page-covers/blue.png', '/page-covers/red.png']} />,
  )
  assert.equal(container.querySelectorAll('img').length, 2)
})

test('url cells open in a new tab instead of downloading', () => {
  const { container } = render(<DefaultCell field={{ type: 'url' }} value="https://example.com/page" />)
  assert.equal(container.querySelector('.fsdb-file-dl'), null)
  const open = container.querySelector('a.fsdb-file-open') as HTMLAnchorElement
  assert.equal(open?.href, 'https://example.com/page')
  assert.equal(open?.target, '_blank')
  assert.equal(open?.rel.includes('noopener'), true)
  assert.equal(open?.getAttribute('download'), null)
  assert.equal(container.querySelector('.fsdb-file-name')?.textContent, 'https://example.com/page')
})

test('plain table cells skip tag chips and person faces', () => {
  const select = render(<DefaultCell field={{ type: 'select', enum: ['open', 'done'] }} value="open" plain />)
  assert.equal(select.container.querySelector('.biu-tag'), null)
  assert.equal(select.container.querySelector('.fsdb-select-text')?.textContent, 'open')
  const person = render(<DefaultCell field={{ type: 'person' }} value={{ kind: 'user', name: 'Ada' }} plain />)
  assert.equal(person.container.querySelector('.fsdb-person-list'), null)
  assert.equal(person.container.querySelector('.fsdb-person-text')?.textContent, 'Ada')
})

test('document cells use the document chip icon', () => {
  const { container } = render(
    <DefaultCell field={{ type: 'document' }} value={{ name: '稿.md', href: '/api/db/file/doc-1-稿.md' }} />,
  )
  assert.ok(container.querySelector('.fsdb-file.is-chip'))
  assert.equal(container.querySelector('.fsdb-file-name')?.textContent, '稿.md')
})

test('empty cells render no placeholder copy', () => {
  const text = render(<DefaultCell field={{ type: 'string' }} value="" />)
  assert.equal(text.container.textContent, '')
  const select = render(<DefaultCell field={{ type: 'select' }} value="" />)
  assert.equal(select.container.textContent, '')
  const file = render(<DefaultCell field={{ type: 'attachment' }} value="" />)
  assert.equal(file.container.textContent, '')
  const number = render(<DefaultCell field={{ type: 'number' }} value={0} />)
  assert.equal(number.container.textContent, '')
  const href = render(<DefaultCell field={{ type: 'url' }} value="" />)
  assert.equal(href.container.textContent, '')
  const emptyFile = render(<DefaultCell field={{ type: 'attachment' }} value={{}} />)
  assert.equal(emptyFile.container.textContent, '')
})

test('table image cells render native thumbnails without antd wrappers and plain ref cells defer missing fetches', async () => {
  const { container } = render(<DefaultCell field={{ type: 'image' }} value="/page-covers/blue.png" plain />)
  assert.ok(container.querySelector('img[src="/page-covers/blue.png"]'))
  assert.equal(container.querySelector('.ant-image'), null)
  assert.equal(container.querySelector('.fsdb-lightbox'), null)

  let fetchCalls = 0
  const prevFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    fetchCalls += 1
    return new Response(JSON.stringify({ value: { id: 'p-missing', title: 'Remote' } }), { status: 200 })
  }) as typeof fetch
  try {
    render(
      <DefaultCell
        field={{ type: 'ref', collection: '/pages' }}
        value="p-missing"
        collectionPath="/editor-blocks"
        plain
      />,
    )
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(fetchCalls, 0, 'plain table ref cells must defer missing peer fetches')
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('fieldDraftValue preserves Unix ms timestamp for datetime fields so CellDateTime parses it', () => {
  assert.equal(fieldDraftValue({ type: 'datetime' }, 1795156084000), '1795156084000')
  assert.equal(fieldDraftValue({ type: 'datetime' }, null), '')
  assert.equal(fieldDraftValue({ type: 'datetime' }, '2026-11-20 10:57:14'), '2026-11-20 10:57:14')
})

test('ActionCell renders semantic-toned pill button, stops propagation, and maps danger actions to red tone', () => {
  let ran = 0
  let parentClicks = 0
  const { container, rerender } = render(
    <div onClick={() => { parentClicks += 1 }}>
      <ActionCell
        field={{ type: 'action', label: '添加', action: 'add-child' }}
        fieldKey="add"
        onRun={() => {
          ran += 1
        }}
      />
    </div>,
  )
  const btn = container.querySelector('button.fsdb-action-btn') as HTMLButtonElement
  assert.ok(btn)
  assert.equal(btn.style.getPropertyValue('--biu-tag'), 'var(--biu-color-ink-blue)')
  assert.ok(btn.querySelector('svg'))
  assert.equal(btn.querySelector('span')?.textContent, '添加')
  btn.click()
  assert.equal(ran, 1)
  assert.equal(parentClicks, 0)

  rerender(
    <div onClick={() => { parentClicks += 1 }}>
      <ActionCell
        field={{ type: 'action', label: '删除', action: 'delete' }}
        fieldKey="delete"
      />
    </div>,
  )
  const dangerBtn = container.querySelector('button.fsdb-action-btn') as HTMLButtonElement
  assert.equal(dangerBtn.style.getPropertyValue('--biu-tag'), 'var(--biu-color-ink-red)')
  assert.equal(dangerBtn.getAttribute('aria-label'), '删除')
  dangerBtn.click()
  assert.equal(ran, 1)
})

test('activityState select chips use semantic status tokens while ordinary select columns keep hash tagTone', () => {
  const activityField = {
    type: 'select' as const,
    label: '状态',
    enum: ['waiting', 'working', 'error', 'review', 'idle'],
  }
  for (const state of activityField.enum) {
    const { container, unmount } = render(<DefaultCell field={activityField} value={state} />)
    const chip = container.querySelector('.biu-tag') as HTMLElement | null
    assert.ok(chip, `expected chip for ${state}`)
    assert.equal(
      chip.style.getPropertyValue('--biu-tag'),
      AGENT_ACTIVITY_STATE_TONES[state as keyof typeof AGENT_ACTIVITY_STATE_TONES],
    )
    unmount()
  }

  const customField = {
    type: 'select' as const,
    label: '优先级',
    enum: ['high', 'medium', 'low'],
  }
  const { container } = render(<DefaultCell field={customField} value="high" />)
  const customChip = container.querySelector('.biu-tag') as HTMLElement | null
  assert.ok(customChip)
  assert.equal(customChip.style.getPropertyValue('--biu-tag'), tagTone('high'))
})
