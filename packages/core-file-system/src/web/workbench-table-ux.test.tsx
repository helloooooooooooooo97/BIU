import { afterEach, describe, expect, test } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { CrumbTrail } from './crumb-trail.tsx'
import { RecordOpenControls } from './browser-row-title.tsx'
import { DndGrip } from './dnd-grip.tsx'

afterEach(() => {
  cleanup()
})

describe('workbench table UX fixes', () => {
  test('CrumbTrail opens menu on click instead of pointerdown so tab dragging is not blocked', () => {
    const view = render(
      <CrumbTrail
        allowMenu
        lockRootCrumb
        onPick={() => undefined}
        crumbs={[
          {
            id: '/pages',
            kind: 'collection',
            label: '页面',
            target: { kind: 'collection', collection: '/pages' },
            choices: [{ id: '/pages', label: '页面', target: { kind: 'collection', collection: '/pages' } }],
          },
          {
            id: 'all',
            kind: 'view',
            label: '全部页面',
            target: { kind: 'view', collection: '/pages', viewId: 'all' },
            choices: [
              { id: 'all', label: '全部页面', target: { kind: 'view', collection: '/pages', viewId: 'all' } },
              { id: 'mine', label: '我的页面', target: { kind: 'view', collection: '/pages', viewId: 'mine' } },
            ],
          },
        ]}
      />,
    )

    const viewBtn = view.getByRole('button', { name: '全部页面' })
    const downEvent = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })
    viewBtn.dispatchEvent(downEvent)
    expect(downEvent.defaultPrevented).toBe(false)
    expect(document.querySelector('[data-fsdb-crumb-menu]')).toBeNull()

    fireEvent.click(viewBtn)
    expect(document.querySelector('[data-fsdb-crumb-menu]')).toBeTruthy()

    // Starting a tab drag immediately dismisses any open crumb dropdown
    act(() => {
      window.dispatchEvent(new Event('dragstart', { bubbles: true }))
    })
    expect(document.querySelector('[data-fsdb-crumb-menu]')).toBeNull()
  })

  test('RecordOpenControls labels match right-split and new-tab opening actions', () => {
    let splitCalls = 0
    let openCalls = 0
    const view = render(
      <RecordOpenControls
        row={{ id: 'p1', title: '1' }}
        pick={{}}
        onOpenSplit={() => {
          splitCalls += 1
        }}
        onOpenRow={() => {
          openCalls += 1
        }}
      />,
    )
    const splitBtn = view.getByTestId('record-title-split')
    const openBtn = view.getByTestId('record-title-open')
    expect(splitBtn.getAttribute('title')).toBe('在右侧分栏打开')
    expect(openBtn.getAttribute('title')).toBe('在新标签页打开')

    fireEvent.click(splitBtn)
    fireEvent.click(openBtn)
    expect(splitCalls).toBe(1)
    expect(openCalls).toBe(1)
  })

  test('DndGrip renders decorative 6-dot drag handle markup with aria-hidden', () => {
    const view = render(<DndGrip />)
    const dots = view.container.querySelector('.page-block-handle-dots.fsdb-dnd-grip-dots')
    expect(dots).toBeTruthy()
    expect(dots?.getAttribute('aria-hidden')).toBe('true')
    expect(dots?.tagName).toBe('SPAN')
  })
})
