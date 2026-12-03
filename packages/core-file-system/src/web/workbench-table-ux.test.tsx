import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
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

  test('DndGrip renders the editor 6-dot drag handle style and styles reserve left/right gutter width', () => {
    const view = render(<DndGrip />)
    const dots = view.container.querySelector('.page-block-handle-dots.fsdb-dnd-grip-dots')
    expect(dots).toBeTruthy()

    const fsdbCss = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
    const appCss =
      readFileSync(resolve(import.meta.dirname, '../../../../web/style.css'), 'utf8') +
      readFileSync(resolve(import.meta.dirname, '../../../web-app-shell/src/web/workbench.css'), 'utf8')
    const toolbarSrc = readFileSync(resolve(import.meta.dirname, './browser-toolbar.tsx'), 'utf8')
    const paneMenuSrc = readFileSync(resolve(import.meta.dirname, './pane-more-menu.tsx'), 'utf8')

    // Minimum side gutter width reserved for multi-select, drag handle, and prev/next page buttons
    expect(fsdbCss).toContain('--fsdb-check-gutter:48px')
    expect(fsdbCss).toContain('--fsdb-side-min:52px')
    expect(fsdbCss).toContain('padding-left:max(var(--biu-pad-page),var(--fsdb-side-min))')
    expect(fsdbCss).toContain('padding-right:max(var(--biu-pad-page),var(--fsdb-side-min))')
    expect(appCss).toContain('--biu-pad-page: clamp(52px, calc((100cqi - 640px) / 2), 80px);')
    expect(appCss).toMatch(/\.inspector-split-leaf\s*\{[^}]*container-name:\s*inspector-pane/s)

    // Table drag button uses the editor grip dimensions and hover surface, and is hidden when unavailable
    const browserSrc = readFileSync(resolve(import.meta.dirname, './browser.tsx'), 'utf8')
    const rowReorderSrc = readFileSync(resolve(import.meta.dirname, './use-browser-row-reorder.tsx'), 'utf8')
    expect(fsdbCss).toContain('.fsdb-dnd-grip-dots{display:block;width:10px;height:16px')
    expect(fsdbCss).toMatch(/\.fsdb-row-drag\{[^}]*width:22px;height:var\(--biu-size-control-md\)[^}]*border-radius:6px/)
    expect(fsdbCss).toMatch(/\.fsdb-row-drag:hover,\.fsdb-row-drag:focus-visible\{background:var\(--biu-color-bg-hover\);color:var\(--biu-color-icon-active\)\}/)
    expect(fsdbCss).not.toContain('.fsdb-row-drag.is-disabled')
    expect(browserSrc).not.toContain('fsdb-row-drag is-disabled')
    expect(rowReorderSrc).not.toContain('fsdb-row-drag is-disabled')
    expect(rowReorderSrc).toContain('!hasStaticSource')
    expect(rowReorderSrc).toContain('schema?.records?.update !== false')

    // View favorite star button removed from frontend toolbar and menu
    expect(toolbarSrc).not.toContain('ViewPaneMenu')
    expect(paneMenuSrc).not.toContain('fsdb-view-star')
  })
})
