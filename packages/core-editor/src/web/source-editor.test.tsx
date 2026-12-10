import { createRef } from 'react'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { cleanup, render, waitFor } from '@testing-library/react'
import { SourceEditor, type SourceEditorHandle } from './source-editor.tsx'

afterEach(() => {
  cleanup()
})

test('source editor mounts a CodeMirror view for markdown with line numbers and page-source-editor class', async () => {
  const { container } = render(<SourceEditor value={'# Hello\n\nbody'} writable onChange={() => undefined} />)
  await waitFor(() => {
    assert.ok(container.querySelector('.cm-editor'))
  })
  assert.ok(container.querySelector('[data-testid="page-source-editor"]'))
  assert.ok(container.querySelector('.page-source'))
  assert.match(container.textContent ?? '', /Hello/)
  assert.ok(container.querySelector('.cm-lineNumbers'))
})

test('source editor mounts javascript highlighting for jsx', async () => {
  const { container } = render(
    <SourceEditor
      language="javascript"
      value={'export default function App(){return <div>hi</div>}'}
      writable
      onChange={() => undefined}
    />,
  )
  await waitFor(() => {
    assert.ok(container.querySelector('.cm-editor'))
  })
  assert.match(container.textContent ?? '', /export default function App/)
  assert.ok(container.querySelector('.cm-lineNumbers'))
})

test('source editor mounts json language mode and respects read-only state', async () => {
  const { container } = render(
    <SourceEditor language="json" value={'{"title":"demo","count":3}'} writable={false} onChange={() => undefined} />,
  )
  await waitFor(() => {
    assert.ok(container.querySelector('.cm-editor'))
  })
  assert.match(container.textContent ?? '', /"title":"demo"/)
  const content = container.querySelector('.cm-content')
  assert.equal(content?.getAttribute('contenteditable'), 'false')
})

test('source editor reports an empty caret at the start of the document', async () => {
  const ref = createRef<SourceEditorHandle>()
  render(<SourceEditor ref={ref} value={'# Hello\n\nbody'} writable onChange={() => undefined} />)
  await waitFor(() => {
    assert.ok(ref.current)
  })
  assert.equal(ref.current?.isAtStart(), true)
})

test('source editor maps a clicked line to a pick locus', async () => {
  const ref = createRef<SourceEditorHandle>()
  const { container } = render(
    <SourceEditor
      ref={ref}
      language="javascript"
      value={'const a = 1\nconst b = 2\n'}
      writable
      pickHost={{ path: '/pages/home', name: 'view-home-site1.jsx', title: '官网' }}
      onChange={() => undefined}
    />,
  )
  await waitFor(() => {
    assert.ok(container.querySelector('.cm-line'))
  })
  const lines = [...container.querySelectorAll('.cm-line')]
  const second = lines[1]
  assert.ok(second)
  const locus = ref.current?.locusFromElement(second)
  assert.ok(locus)
  assert.equal(locus.start_line, 2)
  assert.equal(locus.end_line, 2)
  assert.match(locus.text, /const b = 2/)
})

test('read-only source editor syncs external value updates without ever firing onChange', async () => {
  let changes = 0
  const { container, rerender } = render(
    <SourceEditor
      value={'# First'}
      writable={false}
      onChange={() => {
        changes += 1
      }}
    />,
  )
  await waitFor(() => {
    assert.match(container.textContent ?? '', /# First/)
  })
  assert.equal(container.querySelector('.cm-content')?.getAttribute('contenteditable'), 'false')
  rerender(
    <SourceEditor
      value={'# Updated'}
      writable={false}
      onChange={() => {
        changes += 1
      }}
    />,
  )
  await waitFor(() => {
    assert.match(container.textContent ?? '', /# Updated/)
  })
  await new Promise((resolve) => setTimeout(resolve, 450))
  assert.equal(changes, 0)
})
