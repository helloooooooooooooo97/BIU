// @vitest-environment jsdom
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ColumnHeaderMenu } from './column-header-menu.tsx'

describe('ColumnHeaderMenu', () => {
  it('invokes sort, filter, group, and hide actions inside the HeadlessPopover menu', async () => {
    const th = document.createElement('th')
    document.body.appendChild(th)
    const onSort = vi.fn()
    const onFilter = vi.fn()
    const onGroup = vi.fn()
    const onHide = vi.fn()

    const { unmount } = render(
      <ColumnHeaderMenu
        target={{
          col: { key: 'status', field: { type: 'string', label: '状态' }, kind: 'string' },
          rect: th.getBoundingClientRect(),
          anchorEl: th,
          mode: 'header',
        }}
        collectionPath="/pages"
        activeViewId="v1"
        tagCatalog={[]}
        isTitle={false}
        canHide
        canSort
        canFilter
        canGroup
        activeSortDir={null}
        activeGrouped={false}
        isFrozenEdge={false}
        summaryOp="none"
        onClose={vi.fn()}
        onFilter={onFilter}
        onSort={onSort}
        onGroup={onGroup}
        onSummary={vi.fn()}
        onChangeColumnView={vi.fn()}
        onToggleFreeze={vi.fn()}
        onHide={onHide}
      />,
    )

    try {
      let menu: HTMLElement | null = null
      await waitFor(() => {
        menu = document.querySelector('.biu-headless-pop [data-testid="fsdb-col-header-menu"]')
        expect(menu).not.toBeNull()
      })
      expect(menu!.classList.contains('fsdb-col-menu')).toBe(true)

      const findBtn = (label: RegExp) =>
        Array.from(menu!.querySelectorAll('button')).find((b) => label.test(b.textContent ?? ''))
      const ascBtn = findBtn(/升序/)
      const filterBtn = findBtn(/筛选/)
      const groupBtn = findBtn(/分组/)
      const hideBtn = findBtn(/隐藏/)
      expect(ascBtn).toBeTruthy()
      expect(filterBtn).toBeTruthy()
      expect(groupBtn).toBeTruthy()
      expect(hideBtn).toBeTruthy()

      fireEvent.click(ascBtn!)
      fireEvent.click(filterBtn!)
      fireEvent.click(groupBtn!)
      fireEvent.click(hideBtn!)

      expect(onSort).toHaveBeenCalledTimes(1)
      expect(onFilter).toHaveBeenCalledTimes(1)
      expect(onGroup).toHaveBeenCalledTimes(1)
      expect(onHide).toHaveBeenCalledTimes(1)
    } finally {
      unmount()
      th.remove()
    }
  })

  it('mounts inside HeadlessPopover (.biu-headless-pop) and hands off anchor to pinned header when docked', async () => {
    const main = document.createElement('div')
    main.className = 'fsdb-main'
    const pinnedHost = document.createElement('div')
    pinnedHost.className = 'fsdb-pinned-head-host'
    const table = document.createElement('table')
    table.className = 'tasks-table'
    const thead = document.createElement('thead')
    const tr = document.createElement('tr')
    const th = document.createElement('th')
    th.dataset.colKey = 'status'
    tr.appendChild(th)
    thead.appendChild(tr)
    table.appendChild(thead)
    main.appendChild(pinnedHost)
    main.appendChild(table)
    document.body.appendChild(main)

    const onClose = vi.fn()
    const { unmount } = render(
      <ColumnHeaderMenu
        target={{
          col: { key: 'status', field: { type: 'string', label: '状态' }, kind: 'string' },
          rect: th.getBoundingClientRect(),
          anchorEl: th,
          mode: 'header',
        }}
        collectionPath="/pages"
        activeViewId="v1"
        tagCatalog={[]}
        isTitle={false}
        canHide
        canSort
        canFilter
        canGroup
        activeSortDir={null}
        activeGrouped={false}
        isFrozenEdge={false}
        summaryOp="none"
        onClose={onClose}
        onFilter={vi.fn()}
        onSort={vi.fn()}
        onGroup={vi.fn()}
        onSummary={vi.fn()}
        onChangeColumnView={vi.fn()}
        onToggleFreeze={vi.fn()}
        onHide={vi.fn()}
      />,
    )

    try {
      await waitFor(() => {
        const pop = document.querySelector('.biu-headless-pop')
        expect(pop).not.toBeNull()
        expect(pop?.querySelector('[data-testid="fsdb-col-header-menu"]')).not.toBeNull()
      })

      // Simulate scrolling down so pinned-table-head mounts a docked header
      const pinnedViewport = document.createElement('div')
      pinnedViewport.className = 'fsdb-pinned-head-viewport'
      const pinnedTh = document.createElement('th')
      pinnedTh.dataset.colKey = 'status'
      pinnedViewport.appendChild(pinnedTh)

      await act(async () => {
        pinnedHost.appendChild(pinnedViewport)
        await Promise.resolve()
      })

      // Menu stays open inside the unified HeadlessPopover without closing
      expect(onClose).not.toHaveBeenCalled()
      expect(document.querySelector('.biu-headless-pop [data-testid="fsdb-col-header-menu"]')).not.toBeNull()
    } finally {
      unmount()
      main.remove()
    }
  })
})
