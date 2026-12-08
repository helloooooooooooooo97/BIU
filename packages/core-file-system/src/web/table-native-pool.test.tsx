// @vitest-environment jsdom
import { StrictMode, createRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { DbRecord } from '@biu/type-file-system'
import { WindowedTable, type TableChromeBag, type TablePaintBag, type TablePaintNode } from './windowed-table.tsx'
import { createBrowserTablePaint, type BrowserTableColumn, type BrowserTablePaintDeps } from './browser-table-paint.tsx'
import {
  getNativeTitleHandler,
  NativeRowPool,
  type NativeCellDescribe,
  type NativePoolFrame,
} from './table-native-pool.ts'
import type { TableColumnSlice } from './table-window.ts'

const COLUMNS = [
  { key: 'title' },
  { key: 'status' },
  { key: 'priority' },
  { key: 'done' },
  { key: 'owner' },
  { key: 'category' },
  { key: 'points' },
  { key: 'sprint' },
  { key: 'createdAt' },
  { key: 'updatedAt' },
  { key: 'notes' },
  { key: 'actions' },
]

const COLUMN_WIDTHS: Record<string, number> = {
  title: 220,
  status: 110,
  priority: 90,
  done: 72,
  owner: 110,
  category: 110,
  points: 80,
  sprint: 100,
  createdAt: 130,
  updatedAt: 130,
  notes: 160,
  actions: 80,
}

function makeNodes(count: number): TablePaintNode[] {
  const statuses = ['进行中', '已完成', '待开始']
  const priorities = ['P0', 'P1', 'P2']
  return Array.from({ length: count }, (_, i) => {
    const row: DbRecord = {
      id: `r-${i}`,
      title: `Task item #${i}`,
      status: statuses[i % statuses.length],
      priority: priorities[i % priorities.length],
      done: i % 2 === 0,
      owner: `User ${i % 10}`,
      category: i % 3 === 0 ? '核心引擎' : '交互优化',
      points: (i % 13) + 1,
      sprint: `S${(i % 6) + 1}`,
      createdAt: `2026-11-${String((i % 28) + 1).padStart(2, '0')}`,
      updatedAt: `2026-11-${String((i % 28) + 1).padStart(2, '0')}`,
      notes: `Benchmark note for row ${i}`,
    }
    return {
      kind: 'row',
      key: `r-${i}`,
      keyPrefix: '',
      row,
      depth: 0,
      hasKids: false,
      kidCount: 0,
    }
  })
}

function makeDescribe(node: Extract<TablePaintNode, { kind: 'row' }>, colKey: string): NativeCellDescribe {
  const row = node.row
  if (colKey === 'title' || colKey === 'actions') {
    return { spec: { kind: 'portal' } }
  }
  if (colKey === 'done') {
    return { spec: { kind: 'bool', on: Boolean(row.done), writable: true } }
  }
  if (colKey === 'status' || colKey === 'priority') {
    const val = String(row[colKey] ?? '')
    return {
      spec: {
        kind: 'tags',
        items: val ? [{ id: val, label: val, tone: 'var(--biu-tag-blue)' }] : [],
      },
    }
  }
  return { spec: { kind: 'text', text: String(row[colKey] ?? '') } }
}

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    private cb: ResizeObserverCallback
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb
    }
    observe(target: Element) {
      this.cb(
        [
          {
            target,
            contentRect: { width: 1600, height: 600, top: 0, left: 0, bottom: 600, right: 1600, x: 0, y: 0, toJSON: () => ({}) },
            borderBoxSize: [{ inlineSize: 1600, blockSize: 600 }],
            contentBoxSize: [{ inlineSize: 1600, blockSize: 600 }],
          } as unknown as ResizeObserverEntry,
        ],
        this,
      )
    }
    unobserve() {}
    disconnect() {}
  }
}

const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
const origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains('fsdb-right-body') || this.classList.contains('tasks-table-wrap') ? 600 : 32
    },
  })
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1600 })
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 20000 })
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList.contains('fsdb-right-body') || this.classList.contains('tasks-table-wrap')) return 600
      if (this.tagName === 'THEAD') return 36
      return 32
    },
  })
})

afterEach(() => {
  cleanup()
  if (origClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
  if (origClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
  if (origScrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollHeight)
  if (origOffsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetHeight)
})

describe('NativeRowPool unit tests', () => {

  it('recycles 100% of <tr> and <td> slots during steady-state scrolling with zero DOM creations', () => {
    const table = document.createElement('table')
    const tbody = document.createElement('tbody')
    table.appendChild(tbody)
    document.body.appendChild(table)

    const pool = new NativeRowPool(tbody)
    const cols = ['title', 'status', 'done', 'notes']

    const buildFrame = (start: number, count: number): NativePoolFrame => ({
      pinCount: 1,
      padLeft: 0,
      padRight: 0,
      visibleColKeys: cols,
      rows: Array.from({ length: count }, (_, idx) => {
        const i = start + idx
        return {
          key: `row-${i}`,
          index: i,
          top: i * 32,
          recordId: `row-${i}`,
          active: i === 2,
          delayMs: 0,
          cells: [
            { colKey: 'title', stamp: `p-${i}`, describe: { spec: { kind: 'portal' } } },
            {
              colKey: 'status',
              stamp: `g-${i}`,
              describe: { spec: { kind: 'tags', items: [{ id: 'ok', label: `S${i}`, tone: '#3b82f6' }] } },
            },
            { colKey: 'done', stamp: `b-${i % 2}`, describe: { spec: { kind: 'bool', on: i % 2 === 0, writable: true } } },
            { colKey: 'notes', stamp: `t-${i}`, describe: { spec: { kind: 'text', text: `Note ${i}` } } },
          ],
        }
      }),
    })

    // Initial mount: 20 rows
    const portals0 = pool.sync(buildFrame(0, 20))
    expect(pool.stats.rowsCreated).toBe(20)
    expect(pool.stats.cellsCreated).toBe(80)
    expect(portals0).toHaveLength(20)
    expect(tbody.querySelectorAll('tr').length).toBe(20)
    expect(tbody.querySelector('button.fsdb-boolbtn[data-native-bool="1"]')).not.toBeNull()
    expect(tbody.querySelector('.biu-tags .biu-tag .biu-tag-label')?.textContent).toBe('S0')

    // Reset stats and scroll 10 steps (moving 5 rows per step = 50 row transitions)
    pool.resetStats()
    for (let step = 1; step <= 10; step += 1) {
      const portals = pool.sync(buildFrame(step * 5, 20))
      expect(portals).toHaveLength(20)
    }

    expect(pool.stats.rowsCreated).toBe(0)
    expect(pool.stats.cellsCreated).toBe(0)
    expect(pool.stats.rowsRecycled).toBe(50)
    expect(pool.stats.nativeCellsPainted).toBeGreaterThan(0)
    expect(tbody.querySelectorAll('tr').length).toBe(20)

    pool.destroy()
    table.remove()
  })

  it('never moves still-visible <td> nodes when the horizontal column window shifts', () => {
    const table = document.createElement('table')
    const tbody = document.createElement('tbody')
    table.appendChild(tbody)
    document.body.appendChild(table)

    const pool = new NativeRowPool(tbody)
    const makeFrame = (cols: string[], padLeft: number, padRight: number): NativePoolFrame => ({
      pinCount: 1,
      padLeft,
      padRight,
      visibleColKeys: cols,
      rows: [
        {
          key: 'r-0',
          index: 0,
          top: 0,
          recordId: 'r-0',
          active: false,
          delayMs: 0,
          cells: cols.map((colKey) => ({
            colKey,
            stamp: `t:${colKey}`,
            describe: { spec: { kind: 'text', text: colKey } },
          })),
        },
      ],
    })

    // Initial column slice: [A(pin), B, C, D, E]
    pool.sync(makeFrame(['A', 'B', 'C', 'D', 'E'], 0, 200))
    const tr = tbody.querySelector('tr')!
    const movedNodes: Element[] = []
    const origInsertBefore = tr.insertBefore.bind(tr)
    vi.spyOn(tr, 'insertBefore').mockImplementation(((node: Node, child: Node | null) => {
      if (node instanceof Element) movedNodes.push(node)
      return origInsertBefore(node, child)
    }) as typeof tr.insertBefore)

    // Scroll right: B leaves, padLeft becomes 120, F enters; A, C, D, E stay visible!
    pool.sync(makeFrame(['A', 'C', 'D', 'E', 'F'], 120, 100))

    // Only the newly entering column F should be inserted; A, C, D, E must NEVER be moved!
    expect(movedNodes.map((el) => el.getAttribute('data-col-key'))).toEqual(['F'])

    pool.destroy()
    table.remove()
  })

  it('delegates writable native boolean clicks to onNativeBoolToggle without bubbling to table click', () => {
    const nodes = makeNodes(10)
    const toggled: Array<{ rowId: string; colKey: string }> = []
    const tableClicks = vi.fn()
    const wrapRef = createRef<HTMLDivElement>()
    const tableRef = createRef<HTMLTableElement>()
    const stageRef = createRef<HTMLDivElement>()
    const checkStackRef = createRef<HTMLDivElement>()
    const checkHoverRef = { current: null as string | 'head' | null }
    const colWindowRef = { current: { pin: 1, start: 1, end: COLUMNS.length, padLeft: 0, padRight: 0 } as TableColumnSlice }

    const paintRef = {
      current: {
        colSpan: COLUMNS.length + 1,
        error: '',
        renderNode: () => null,
        describeNativeCell: makeDescribe,
        renderPortalCellContent: (node, colKey) =>
          colKey === 'title' ? <span className="portal-title">{String(node.row.title)}</span> : <button type="button">Act</button>,
        onNativeBoolToggle: (rowId, colKey) => toggled.push({ rowId, colKey }),
      } as TablePaintBag,
    }
    const chromeRef = {
      current: {
        paintHeadTh: (col) => <th key={col.key}>{col.key}</th>,
        onPointerDown: undefined,
        onPointerMove: undefined,
        onClick: tableClicks,
        onMouseOver: undefined,
      } as TableChromeBag,
    }

    const { container } = render(
      <StrictMode>
        <div ref={wrapRef} className="tasks-table-wrap" style={{ height: 480, overflow: 'auto' }}>
          <WindowedTable
            columns={COLUMNS}
            columnWidths={COLUMN_WIDTHS}
            columnPinCount={1}
            wrapCells={false}
            truncateCells={false}
            resizingCol={null}
            nodes={nodes}
            error=""
            pickMode={false}
            resetKey="native-click"
            forceLiveChecks={false}
            checkLayoutExtra=""
            paintRef={paintRef}
            chromeRef={chromeRef}
            colWindowRef={colWindowRef}
            tableRef={tableRef}
            wrapRef={wrapRef}
            stageRef={stageRef}
            checkStackRef={checkStackRef}
            checkHoverRef={checkHoverRef}
            paintCheckHover={() => {}}
            renderCheckHead={() => null}
            renderCheckRow={() => null}
            activeRowId={null}
          />
        </div>
      </StrictMode>,
    )

    // Verify portal cells mounted inside pooled <td>s
    const titlePortals = container.querySelectorAll('tbody.fsdb-grid-body .portal-title')
    expect(titlePortals.length).toBeGreaterThan(0)
    expect(titlePortals[0]?.textContent).toBe('Task item #0')

    // Click native writable boolean button
    const boolBtn = container.querySelector('tbody.fsdb-grid-body button.fsdb-boolbtn[data-native-bool="1"]') as HTMLButtonElement | null
    expect(boolBtn).not.toBeNull()
    fireEvent.click(boolBtn!)

    expect(toggled).toEqual([{ rowId: 'r-0', colKey: 'done' }])
    expect(tableClicks).not.toHaveBeenCalled()
  })

  it('safely switches a cell from portal to native and back without removeChild NotFoundError', () => {
    const nodes = makeNodes(5)
    let statusAsPortal = true
    const wrapRef = createRef<HTMLDivElement>()
    const tableRef = createRef<HTMLTableElement>()
    const stageRef = createRef<HTMLDivElement>()
    const checkStackRef = createRef<HTMLDivElement>()
    const checkHoverRef = { current: null as string | 'head' | null }
    const colWindowRef = { current: { pin: 1, start: 1, end: COLUMNS.length, padLeft: 0, padRight: 0 } as TableColumnSlice }

    const paintRef = {
      current: {
        colSpan: COLUMNS.length + 1,
        error: '',
        renderNode: () => null,
        describeNativeCell: (node, colKey) =>
          colKey === 'status' && statusAsPortal ? { spec: { kind: 'portal' } } : makeDescribe(node, colKey),
        renderPortalCellContent: (node, colKey) =>
          colKey === 'status' ? (
            <span className="fsdb-cell sandbox-status">{String(node.row.status)}</span>
          ) : colKey === 'title' ? (
            <span className="portal-title">{String(node.row.title)}</span>
          ) : (
            <button type="button">Act</button>
          ),
      } as TablePaintBag,
    }
    const chromeRef = {
      current: {
        paintHeadTh: (col) => <th key={col.key}>{col.key}</th>,
        onPointerDown: undefined,
        onPointerMove: undefined,
        onClick: () => {},
        onMouseOver: undefined,
      } as TableChromeBag,
    }

    const renderTree = (stamp: string) => (
      <div ref={wrapRef} className="tasks-table-wrap" style={{ height: 480, overflow: 'auto' }}>
        <WindowedTable
          columns={COLUMNS}
          columnWidths={COLUMN_WIDTHS}
          columnPinCount={1}
          wrapCells={false}
          truncateCells={false}
          resizingCol={null}
          nodes={nodes}
          error=""
          pickMode={false}
          resetKey="portal-native-switch"
          forceLiveChecks={false}
          checkLayoutExtra=""
          paintRef={paintRef}
          chromeRef={chromeRef}
          colWindowRef={colWindowRef}
          tableRef={tableRef}
          wrapRef={wrapRef}
          stageRef={stageRef}
          checkStackRef={checkStackRef}
          checkHoverRef={checkHoverRef}
          paintCheckHover={() => {}}
          renderCheckHead={() => null}
          renderCheckRow={() => null}
          activeRowId={null}
          cellViewStamp={stamp}
        />
      </div>
    )

    const { container, rerender } = render(renderTree('v1'))
    expect(container.querySelectorAll('.sandbox-status').length).toBeGreaterThan(0)

    // Switch status column from portal -> native (previously threw NotFoundError: removeChild)
    statusAsPortal = false
    rerender(renderTree('v2'))
    expect(container.querySelectorAll('.sandbox-status').length).toBe(0)
    expect(container.querySelectorAll('td[data-col-key="status"] .biu-tags').length).toBeGreaterThan(0)

    // Switch back native -> portal
    statusAsPortal = true
    rerender(renderTree('v3'))
    expect(container.querySelectorAll('.sandbox-status').length).toBeGreaterThan(0)
  })
})

describe('Before vs After benchmark: React TableBody vs NativeRowPool + Portal Hybrid', () => {
  function runScrollBenchmark(mode: 'before-react' | 'after-native-pool') {
    const nodes = makeNodes(500)
    const wrapRef = createRef<HTMLDivElement>()
    const tableRef = createRef<HTMLTableElement>()
    const stageRef = createRef<HTMLDivElement>()
    const checkStackRef = createRef<HTMLDivElement>()
    const checkHoverRef = { current: null as string | 'head' | null }
    const colWindowRef = { current: { pin: 1, start: 1, end: COLUMNS.length, padLeft: 0, padRight: 0 } as TableColumnSlice }

    const poolHolder: { current: NativeRowPool | null } = { current: null }
    let reactCellCommits = 0
    let counting = false

    const paintBag: TablePaintBag = {
      colSpan: COLUMNS.length + 1,
      error: '',
      renderNode: () => null,
      renderRow: (node, cells) =>
        node.kind === 'row' ? (
          <tr key={node.key} data-record-id={node.row.id} data-row-key={node.key}>
            {cells}
          </tr>
        ) : null,
      renderCell: (node, colKey) => {
        if (node.kind !== 'row') return null
        if (counting) reactCellCommits += 1
        return (
          <td key={colKey} data-col-key={colKey}>
            <span className="fsdb-cell">{String(node.row[colKey] ?? '')}</span>
          </td>
        )
      },
      ...(mode === 'after-native-pool'
        ? {
            describeNativeCell: makeDescribe,
            renderPortalCellContent: (node: Extract<TablePaintNode, { kind: 'row' }>, colKey: string) => {
              if (counting) reactCellCommits += 1
              return colKey === 'title' ? (
                <span className="portal-title">{String(node.row.title)}</span>
              ) : (
                <button type="button" className="portal-act">
                  Act
                </button>
              )
            },
            onPoolReady: (pool: NativeRowPool | null) => {
              poolHolder.current = pool
            },
          }
        : {}),
    }

    const paintRef = { current: paintBag }
    const chromeRef = {
      current: {
        paintHeadTh: (col) => <th key={col.key}>{col.key}</th>,
        onPointerDown: undefined,
        onPointerMove: undefined,
        onClick: () => {},
        onMouseOver: undefined,
      } as TableChromeBag,
    }

    const view = render(
      <div className="fsdb-right-body" style={{ height: 600, width: 1600, overflow: 'auto' }}>
        <div ref={wrapRef} className="tasks-table-wrap" style={{ width: 1600, overflowX: 'auto' }}>
          <WindowedTable
            columns={COLUMNS}
            columnWidths={COLUMN_WIDTHS}
            columnPinCount={1}
            wrapCells={false}
            truncateCells={false}
            resizingCol={null}
            nodes={nodes}
            error=""
            pickMode={false}
            resetKey={`bench-${mode}`}
            forceLiveChecks={false}
            checkLayoutExtra=""
            paintRef={paintRef}
            chromeRef={chromeRef}
            colWindowRef={colWindowRef}
            tableRef={tableRef}
            wrapRef={wrapRef}
            stageRef={stageRef}
            checkStackRef={checkStackRef}
            checkHoverRef={checkHoverRef}
            paintCheckHover={() => {}}
            renderCheckHead={() => null}
            renderCheckRow={() => null}
            activeRowId={null}
          />
        </div>
      </div>,
    )

    const page = view.container.querySelector<HTMLElement>('.fsdb-right-body')!
    expect(page).not.toBeNull()

    // Warm up 2 scroll steps so initial pool reaches steady-state capacity (viewport + lead/trail buffer)
    for (let w = 1; w <= 2; w += 1) {
      act(() => {
        page.scrollTop = w * 192
        page.dispatchEvent(new Event('scroll'))
      })
    }

    // Instrument document.createElement for steady-state scroll measurement
    let steadyTrCreated = 0
    let steadyTdCreated = 0
    const origCreateElement = document.createElement.bind(document)
    const createSpy = vi.spyOn(document, 'createElement').mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
      const lower = tagName.toLowerCase()
      if (lower === 'tr') steadyTrCreated += 1
      else if (lower === 'td') steadyTdCreated += 1
      return origCreateElement(tagName, options)
    }) as typeof document.createElement)

    poolHolder.current?.resetStats()
    counting = true
    const steps = 30
    const t0 = performance.now()
    for (let s = 3; s < 3 + steps; s += 1) {
      act(() => {
        page.scrollTop = s * 192
        page.dispatchEvent(new Event('scroll'))
      })
    }
    const elapsedMs = performance.now() - t0
    counting = false
    createSpy.mockRestore()

    const poolStats = poolHolder.current
      ? { ...poolHolder.current.stats }
      : { rowsCreated: 0, rowsRecycled: 0, cellsCreated: 0, cellsRecycled: 0, nativeCellsPainted: 0, portalCellsMounted: 0 }

    cleanup()
    return {
      mode,
      steps,
      steadyTrCreated,
      steadyTdCreated,
      reactCellCommits,
      elapsedMs: Number(elapsedMs.toFixed(2)),
      avgMsPerStep: Number((elapsedMs / steps).toFixed(2)),
      poolStats,
    }
  }

  it('proves 0 steady-state <tr>/<td> DOM creations and >=75% fewer React cell renders vs pure React TableBody', () => {
    const before = runScrollBenchmark('before-react')
    const after = runScrollBenchmark('after-native-pool')

    console.info('[Table NativePool Benchmark]', JSON.stringify({ before, after }, null, 2))

    // Before (pure React TableBody) creates fresh <tr> and <td> nodes on every scroll step
    expect(before.steadyTrCreated).toBeGreaterThan(100)
    expect(before.steadyTdCreated).toBeGreaterThan(1000)

    // After (NativeRowPool + Portal hybrid) creates ZERO <tr> and ZERO <td> nodes during steady-state scroll
    expect(after.steadyTrCreated).toBe(0)
    expect(after.steadyTdCreated).toBe(0)
    expect(after.poolStats.rowsCreated).toBe(0)
    expect(after.poolStats.cellsCreated).toBe(0)
    expect(after.poolStats.rowsRecycled).toBeGreaterThan(100)

    // React cell renders drop by >=75% (only 2 portal cols vs 12 React cols = ~83% drop)
    expect(after.reactCellCommits).toBeLessThan(before.reactCellCommits * 0.25)
  })

  it('invalidates only actions portal cells when actionStamp transitions busy -> idle so buttons never stick disabled', () => {
    const nodes = makeNodes(3)
    const tableRef = { current: null as HTMLTableElement | null }
    const wrapRef = { current: null as HTMLDivElement | null }
    const stageRef = { current: null as HTMLDivElement | null }
    const checkStackRef = { current: null as HTMLDivElement | null }
    const checkHoverRef = { current: null as string | 'head' | null }
    const colWindowRef = { current: { pin: 1, start: 1, end: COLUMNS.length, padLeft: 0, padRight: 0 } }
    let titleRenders = 0
    let actionBusy = true

    const paintBag: TablePaintBag = {
      colSpan: COLUMNS.length + 1,
      error: '',
      renderNode: () => null,
      describeNativeCell: makeDescribe,
      renderPortalCellContent: (node, colKey) => {
        if (colKey === 'title') {
          titleRenders += 1
          return <span className="portal-title">{String(node.row.title)}</span>
        }
        return (
          <button type="button" className="portal-act" disabled={actionBusy}>
            {actionBusy ? '运行中' : '运行'}
          </button>
        )
      },
    }
    const paintRef = { current: paintBag }
    const chromeRef = {
      current: {
        paintHeadTh: (col) => <th key={col.key}>{col.key}</th>,
        onPointerDown: undefined,
        onPointerMove: undefined,
        onClick: () => {},
        onMouseOver: undefined,
      } as TableChromeBag,
    }

    const renderTable = (actionStamp: string) => (
      <div className="fsdb-right-body" style={{ height: 400, width: 1200, overflow: 'auto' }}>
        <div ref={wrapRef} className="tasks-table-wrap" style={{ width: 1200, overflowX: 'auto' }}>
          <WindowedTable
            columns={COLUMNS}
            columnWidths={COLUMN_WIDTHS}
            columnPinCount={1}
            wrapCells={false}
            truncateCells={false}
            resizingCol={null}
            nodes={nodes}
            error=""
            pickMode={false}
            resetKey="action-stamp-test"
            forceLiveChecks={false}
            checkLayoutExtra=""
            paintRef={paintRef}
            chromeRef={chromeRef}
            colWindowRef={colWindowRef}
            tableRef={tableRef}
            wrapRef={wrapRef}
            stageRef={stageRef}
            checkStackRef={checkStackRef}
            checkHoverRef={checkHoverRef}
            paintCheckHover={() => {}}
            renderCheckHead={() => null}
            renderCheckRow={() => null}
            activeRowId={null}
            actionStamp={actionStamp}
          />
        </div>
      </div>
    )

    const view = render(renderTable('1:rec-0:pack'))
    const buttonsWhileBusy = [...view.container.querySelectorAll<HTMLButtonElement>('button.portal-act')]
    expect(buttonsWhileBusy.length).toBeGreaterThan(0)
    expect(buttonsWhileBusy.every((btn) => btn.disabled)).toBe(true)

    const titleRendersBeforeIdle = titleRenders
    actionBusy = false
    view.rerender(renderTable(''))

    const buttonsAfterIdle = [...view.container.querySelectorAll<HTMLButtonElement>('button.portal-act')]
    expect(buttonsAfterIdle.length).toBe(buttonsWhileBusy.length)
    expect(buttonsAfterIdle.every((btn) => !btn.disabled)).toBe(true)
    expect(buttonsAfterIdle.every((btn) => btn.textContent === '运行')).toBe(true)
    // Title portals must remain cached and NOT re-render when only actionStamp changes
    expect(titleRenders).toBe(titleRendersBeforeIdle)
  })

  it('renders standard title cells natively with 0 React portals, delegated actions, and 0 scroll-tick portal churn', () => {
    const nodes = makeNodes(120)
    const actions: Array<{ rowId: string; action: string }> = []
    const tableClicks = vi.fn()
    const poolHolder: { current: NativeRowPool | null } = { current: null }
    const wrapRef = createRef<HTMLDivElement>()
    const tableRef = createRef<HTMLTableElement>()
    const stageRef = createRef<HTMLDivElement>()
    const checkStackRef = createRef<HTMLDivElement>()
    const checkHoverRef = { current: null as string | 'head' | null }
    const colsNoActions = COLUMNS.filter((c) => c.key !== 'actions')
    const colWindowRef = {
      current: { pin: 1, start: 1, end: colsNoActions.length, padLeft: 0, padRight: 0 } as TableColumnSlice,
    }
    let portalRenders = 0

    const paintRef = {
      current: {
        colSpan: colsNoActions.length + 1,
        error: '',
        renderNode: () => null,
        describeNativeCell: (node: Extract<TablePaintNode, { kind: 'row' }>, colKey: string): NativeCellDescribe => {
          if (colKey === 'title') {
            return {
              spec: {
                kind: 'title',
                label: String(node.row.title ?? ''),
                emoji: node.row.id === 'r-0' ? '🚀' : undefined,
                iconKind: 'document',
                active: node.row.id === 'r-0',
                treeOn: true,
                depth: node.row.id === 'r-1' ? 1 : 0,
                hasKids: node.row.id === 'r-0',
                collapsed: true,
                shareScope: node.row.id === 'r-0' ? { tone: 'shared', text: '共享', tip: '分享范围：共享' } : undefined,
                shareRole: node.row.id === 'r-0' ? { tone: 'edit', text: '编辑', tip: '我的权限：编辑' } : undefined,
              },
            }
          }
          return makeDescribe(node, colKey)
        },
        renderPortalCellContent: () => {
          portalRenders += 1
          return <span className="unexpected-portal" />
        },
        onNativeTitleAction: (rowId, action) => actions.push({ rowId, action }),
        onPoolReady: (pool) => {
          poolHolder.current = pool
        },
      } as TablePaintBag,
    }
    const chromeRef = {
      current: {
        paintHeadTh: (col) => <th key={col.key}>{col.key}</th>,
        onPointerDown: undefined,
        onPointerMove: undefined,
        onClick: tableClicks,
        onMouseOver: undefined,
      } as TableChromeBag,
    }

    const view = render(
      <div className="fsdb-right-body" style={{ height: 600, width: 1600, overflow: 'auto' }}>
        <div ref={wrapRef} className="tasks-table-wrap" style={{ width: 1600, overflowX: 'auto' }}>
          <WindowedTable
            columns={colsNoActions}
            columnWidths={COLUMN_WIDTHS}
            columnPinCount={1}
            wrapCells={false}
            truncateCells={false}
            resizingCol={null}
            nodes={nodes}
            error=""
            pickMode={false}
            resetKey="native-title-zero-portal"
            forceLiveChecks={false}
            checkLayoutExtra=""
            paintRef={paintRef}
            chromeRef={chromeRef}
            colWindowRef={colWindowRef}
            tableRef={tableRef}
            wrapRef={wrapRef}
            stageRef={stageRef}
            checkStackRef={checkStackRef}
            checkHoverRef={checkHoverRef}
            paintCheckHover={() => {}}
            renderCheckHead={() => null}
            renderCheckRow={() => null}
            activeRowId={null}
          />
        </div>
      </div>,
    )

    // Verify 0 React Portals mounted and native title DOM structure is complete
    expect(portalRenders).toBe(0)
    expect(poolHolder.current?.stats.portalCellsMounted).toBe(0)
    const firstRow = view.container.querySelector('tbody.fsdb-grid-body tr[data-record-id="r-0"]')!
    expect(firstRow).not.toBeNull()
    expect(firstRow.querySelector('.fsdb-title-text')?.textContent).toBe('Task item #0')
    expect(firstRow.querySelector('.fsdb-record-emoji')?.textContent).toBe('🚀')
    expect(firstRow.querySelector('[data-testid="fsdb-title-scope-icon"]')?.getAttribute('data-scope')).toBe('shared')
    expect(firstRow.querySelector('[data-testid="fsdb-title-role-icon"]')?.getAttribute('data-role')).toBe('edit')

    // Click delegated native title buttons: split, open, tree-toggle
    fireEvent.click(firstRow.querySelector('[data-testid="record-title-split"]')!)
    fireEvent.click(firstRow.querySelector('[data-testid="record-title-open"]')!)
    fireEvent.click(firstRow.querySelector('button.tasks-tree-toggle')!)
    expect(actions).toEqual([
      { rowId: 'r-0', action: 'split' },
      { rowId: 'r-0', action: 'open' },
      { rowId: 'r-0', action: 'tree-toggle' },
    ])
    expect(tableClicks).not.toHaveBeenCalled()

    // Scroll 15 ticks and assert ZERO portals mounted and ZERO React portal renders
    const page = view.container.querySelector<HTMLElement>('.fsdb-right-body')!
    poolHolder.current?.resetStats()
    for (let s = 1; s <= 15; s += 1) {
      act(() => {
        page.scrollTop = s * 160
        page.dispatchEvent(new Event('scroll'))
      })
    }
    expect(portalRenders).toBe(0)
    expect(poolHolder.current?.stats.portalCellsMounted).toBe(0)
    expect(poolHolder.current?.stats.rowsRecycled).toBeGreaterThan(0)
  })

  it('TableCheckRail computes slot coordinates from virtualizer metrics with zero tr.offsetHeight/offsetTop reflow reads', () => {
    const nodes = makeNodes(40)
    const wrapRef = createRef<HTMLDivElement>()
    const tableRef = createRef<HTMLTableElement>()
    const stageRef = createRef<HTMLDivElement>()
    const checkStackRef = createRef<HTMLDivElement>()
    const checkHoverRef = { current: null as string | 'head' | null }
    const colWindowRef = { current: { pin: 1, start: 1, end: 4, padLeft: 0, padRight: 0 } as TableColumnSlice }
    const paintRef = {
      current: {
        colSpan: 5,
        error: '',
        renderNode: () => null,
        describeNativeCell: (node: Extract<TablePaintNode, { kind: 'row' }>, colKey: string): NativeCellDescribe =>
          colKey === 'title'
            ? {
                spec: {
                  kind: 'title',
                  label: String(node.row.title ?? ''),
                  iconKind: 'document',
                  active: false,
                  treeOn: false,
                  depth: 0,
                  hasKids: false,
                  collapsed: true,
                },
              }
            : makeDescribe(node, colKey),
        renderPortalCellContent: () => null,
      } as TablePaintBag,
    }
    const chromeRef = {
      current: {
        paintHeadTh: (col) => <th key={col.key}>{col.key}</th>,
        onPointerDown: undefined,
        onPointerMove: undefined,
        onClick: () => {},
        onMouseOver: undefined,
      } as TableChromeBag,
    }

    let trOffsetReads = 0
    Object.defineProperty(HTMLTableRowElement.prototype, 'offsetHeight', {
      configurable: true,
      get() {
        trOffsetReads += 1
        return 32
      },
    })
    Object.defineProperty(HTMLTableRowElement.prototype, 'offsetTop', {
      configurable: true,
      get() {
        trOffsetReads += 1
        return 0
      },
    })

    try {
      const view = render(
        <div className="fsdb-right-body" style={{ height: 600, width: 1200, overflow: 'auto' }}>
          <div ref={wrapRef} className="tasks-table-wrap" style={{ width: 1200, overflowX: 'auto' }}>
            <WindowedTable
              columns={COLUMNS.slice(0, 4)}
              columnWidths={COLUMN_WIDTHS}
              columnPinCount={1}
              wrapCells={false}
              truncateCells={false}
              resizingCol={null}
              nodes={nodes}
              error=""
              pickMode={false}
              resetKey="zero-reflow-check-rail"
              forceLiveChecks
              checkLayoutExtra=""
              paintRef={paintRef}
              chromeRef={chromeRef}
              colWindowRef={colWindowRef}
              tableRef={tableRef}
              wrapRef={wrapRef}
              stageRef={stageRef}
              checkStackRef={checkStackRef}
              checkHoverRef={checkHoverRef}
              paintCheckHover={() => {}}
              renderCheckHead={() => <span data-testid="chk-head" />}
              renderCheckRow={(id) => <span data-testid={`chk-${id}`} />}
              activeRowId={null}
            />
          </div>
        </div>,
      )

      const page = view.container.querySelector<HTMLElement>('.fsdb-right-body')!
      act(() => {
        page.scrollTop = 320
        page.dispatchEvent(new Event('scroll'))
      })

      expect(trOffsetReads).toBe(0)
      const railSlots = view.container.querySelectorAll('[data-testid="fsdb-check-rail"] .fsdb-check-slot')
      expect(railSlots.length).toBeGreaterThan(5)
    } finally {
      delete (HTMLTableRowElement.prototype as { offsetHeight?: number }).offsetHeight
      delete (HTMLTableRowElement.prototype as { offsetTop?: number }).offsetTop
    }
  })

  it('createBrowserTablePaint emits native title spec by default and falls back to portal when custom chrome.Title is active', () => {
    const titleCol = { key: 'title', kind: 'string' as const, field: { type: 'string' as const, label: '标题', writable: true } }
    const schema = { labelField: 'title', fields: { title: titleCol.field } }
    const rowNode: Extract<TablePaintNode, { kind: 'row' }> = {
      kind: 'row',
      key: 'p1',
      keyPrefix: '',
      row: { id: 'p1', title: 'Hello Native', emoji: '📝', shareScope: '空间', shareRole: '编辑' },
      depth: 0,
      hasKids: false,
      kidCount: 0,
    }
    const baseDeps = {
      collectionPath: '/pages',
      activeViewId: 'all',
      detailId: null,
      mode: 'table' as const,
      sheet: false,
      embed: false,
      schema,
      columns: [titleCol],
      columnsByKey: new Map([['title', titleCol]]),
      tableIcons: { byPath: new Map(), byLabel: new Map() },
      groupBy: '',
      collapsedGroups: {},
      setCollapsedGroups: () => {},
      collapsed: {},
      setCollapsed: () => {},
      treeOn: false,
      canCreate: true,
      creatingGroup: null,
      freezeTitle: false,
      pinOffsets: new Map(),
      queryFields: new Set<string>(),
      resizingCol: null,
      columnSummaries: {},
      columnViews: {},
      openColMenuKey: null,
      pageSize: 20,
      error: '',
      setGroupPages: () => {},
      changePageSize: () => {},
      tableHoldRef: { current: null },
      cellPickRef: { current: null },
      cellRangeSetRef: { current: new Set<string>() },
      colWindowRef: { current: { pin: 1, start: 1, end: 1, padLeft: 0, padRight: 0 } },
      tablePaintRef: { current: { colSpan: 2, error: '', renderNode: () => null } as TablePaintBag },
      listReadySent: { current: true },
      captureTableFoldSnapshot: () => {},
      groupCreateSeed: () => null,
      createInGroup: async () => {},
      startColResize: () => {},
      renderCell: () => null,
      cellValueText: () => '',
      cellPickOf: () => ({}),
      cellFieldWritable: () => true,
      recordPick: () => ({}),
      renderRecordActions: () => null,
      openRow: () => {},
      openRowSplit: () => {},
      writePatch: async () => {},
      items: [rowNode.row],
      loadTreeKids: async () => {},
      flattenRows: (rows: DbRecord[]) => rows.map((row) => ({ row, depth: 0, hasKids: false, kidCount: 0 })),
    } as unknown as BrowserTablePaintDeps

    const defaultPaint = createBrowserTablePaint(baseDeps)
    const nativeDesc = defaultPaint.describeNativeCell(rowNode, 'title')
    expect(nativeDesc?.spec.kind).toBe('title')
    if (nativeDesc?.spec.kind === 'title') {
      expect(nativeDesc.spec.label).toBe('Hello Native')
      expect(nativeDesc.spec.emoji).toBe('📝')
      expect(nativeDesc.spec.shareScope?.tone).toBe('workspace')
      expect(nativeDesc.spec.shareRole?.tone).toBe('edit')
    }

    const customPaint = createBrowserTablePaint({
      ...baseDeps,
      chrome: { Title: ({ label }: { label: string }) => <span>{label}</span> },
    })
    const portalDesc = customPaint.describeNativeCell(rowNode, 'title')
    expect(portalDesc?.spec.kind).toBe('portal')
  })

  it('dispatches native title open/split/tree-toggle/emoji and bool toggle for expanded tree child rows not in top-level items', () => {
    const titleCol: BrowserTableColumn = {
      key: 'title',
      kind: 'string',
      field: { type: 'string', label: '标题', writable: true },
    }
    const doneCol: BrowserTableColumn = {
      key: 'done',
      kind: 'boolean',
      field: { type: 'boolean', label: '完成', writable: true },
    }
    const schema = { labelField: 'title', fields: { title: titleCol.field, done: doneCol.field } }
    const parentRow: DbRecord = { id: 'root-1', title: '123·需求池塘', done: false }
    const childRow: DbRecord = { id: 'child-1', parentId: 'root-1', title: '子页面 A', done: false }
    const nodes: TablePaintNode[] = [
      { kind: 'row', key: 'personal:root-1', keyPrefix: 'personal:', row: parentRow, depth: 0, hasKids: true, kidCount: 1, fold: false, treeOn: true },
      { kind: 'row', key: 'personal:child-1', keyPrefix: 'personal:', row: childRow, depth: 1, hasKids: true, kidCount: 1, fold: true, treeOn: true },
    ]
    const opened: DbRecord[] = []
    const splitOpened: DbRecord[] = []
    const loadedKids: string[] = []
    const patched: Array<{ row: DbRecord; patch: Record<string, unknown> }> = []
    const boolWrites: Array<{ row: DbRecord; key: string; value: unknown }> = []
    let collapsedState: Record<string, boolean> = { 'root-1': false }

    const paint = createBrowserTablePaint({
      collectionPath: '/pages',
      activeViewId: 'all',
      detailId: null,
      mode: 'table',
      sheet: false,
      embed: false,
      schema,
      columns: [titleCol, doneCol],
      columnsByKey: new Map<string, BrowserTableColumn>([
        ['title', titleCol],
        ['done', doneCol],
      ]),
      tableIcons: { byPath: new Map(), byLabel: new Map() },
      groupBy: 'shareScope',
      collapsedGroups: {},
      setCollapsedGroups: () => {},
      collapsed: collapsedState,
      setCollapsed: (next: Record<string, boolean> | ((prev: Record<string, boolean>) => Record<string, boolean>)) => {
        collapsedState = typeof next === 'function' ? next(collapsedState) : next
      },
      treeOn: true,
      canCreate: true,
      creatingGroup: null,
      freezeTitle: false,
      pinOffsets: new Map(),
      queryFields: new Set<string>(),
      resizingCol: null,
      columnSummaries: {},
      columnViews: {},
      openColMenuKey: null,
      pageSize: 20,
      error: '',
      setGroupPages: () => {},
      changePageSize: () => {},
      tableHoldRef: { current: null },
      cellPickRef: { current: null },
      cellRangeSetRef: { current: new Set<string>() },
      colWindowRef: { current: { pin: 1, start: 1, end: 2, padLeft: 0, padRight: 0 } },
      tablePaintRef: { current: { colSpan: 3, error: '', renderNode: () => null } as TablePaintBag },
      listReadySent: { current: true },
      captureTableFoldSnapshot: () => {},
      groupCreateSeed: () => null,
      createInGroup: async () => {},
      startColResize: () => {},
      renderCell: () => null,
      cellValueText: () => '',
      cellPickOf: () => ({}),
      cellFieldWritable: () => true,
      recordPick: () => ({}),
      renderRecordActions: () => null,
      openRow: (row: DbRecord) => opened.push(row),
      openRowSplit: (row: DbRecord) => splitOpened.push(row),
      writePatch: async (row: DbRecord, patch: Record<string, unknown>) => {
        patched.push({ row, patch })
      },
      writeCellValue: (row: DbRecord, key: string, _field: unknown, value: unknown) => {
        boolWrites.push({ row, key, value })
      },
      // Tree mode: top-level items only holds root rows; child rows live in treeKidsByParent / tablePaintNodes
      items: [parentRow],
      findPaintedRow: (id: string) => {
        const hit = nodes.find((node) => node.kind === 'row' && String(node.row.id) === id)
        return hit?.kind === 'row' ? hit.row : undefined
      },
      loadTreeKids: async (id: string) => {
        loadedKids.push(id)
      },
      flattenRows: (rows: DbRecord[]) => rows.map((row) => ({ row, depth: 0, hasKids: false, kidCount: 0 })),
    } as unknown as BrowserTablePaintDeps)

    const wrapRef = createRef<HTMLDivElement>()
    const stageRef = createRef<HTMLDivElement>()
    const tableRef = createRef<HTMLTableElement>()
    const checkStackRef = createRef<HTMLDivElement>()
    const checkHoverRef = { current: null as string | null }
    const colWindowRef = { current: { pin: 1, start: 1, end: 2, padLeft: 0, padRight: 0 } as TableColumnSlice }
    const paintRef = {
      current: {
        colSpan: 3,
        error: '',
        renderNode: () => null,
        describeNativeCell: paint.describeNativeCell,
        renderPortalCellContent: paint.renderPortalCellContent,
        onNativeBoolToggle: paint.onNativeBoolToggle,
      } as TablePaintBag,
    }
    const chromeRef = {
      current: {
        paintHeadTh: (col) => <th key={col.key}>{col.key}</th>,
        onPointerDown: undefined,
        onPointerMove: undefined,
        onClick: () => {},
        onMouseOver: undefined,
      } as TableChromeBag,
    }

    const { container } = render(
      <div className="fsdb-right-body" style={{ height: 600, width: 1200, overflow: 'auto' }}>
        <div ref={wrapRef} className="tasks-table-wrap" style={{ width: 1200, overflowX: 'auto' }}>
          <WindowedTable
            columns={[{ key: 'title' }, { key: 'done' }]}
            columnWidths={{ title: 260, done: 80 }}
            columnPinCount={1}
            wrapCells={false}
            truncateCells={false}
            resizingCol={null}
            nodes={nodes}
            error=""
            pickMode={false}
            resetKey="tree-child-open"
            forceLiveChecks={false}
            checkLayoutExtra=""
            paintRef={paintRef}
            chromeRef={chromeRef}
            colWindowRef={colWindowRef}
            tableRef={tableRef}
            wrapRef={wrapRef}
            stageRef={stageRef}
            checkStackRef={checkStackRef}
            checkHoverRef={checkHoverRef}
            paintCheckHover={() => {}}
            renderCheckHead={() => null}
            renderCheckRow={() => null}
            activeRowId={null}
          />
        </div>
      </div>,
    )

    const childTr = container.querySelector<HTMLTableRowElement>('tbody.fsdb-grid-body tr[data-record-id="child-1"]')!
    expect(childTr).toBeTruthy()

    fireEvent.click(childTr.querySelector('[data-testid="record-title-split"]')!)
    fireEvent.click(childTr.querySelector('[data-testid="record-title-open"]')!)
    fireEvent.click(childTr.querySelector('button.tasks-tree-toggle')!)
    fireEvent.click(childTr.querySelector('button.fsdb-boolbtn[data-native-bool="1"]')!)
    getNativeTitleHandler(paint.describeNativeCell)?.('child-1', 'emoji', { emoji: '🔥' })

    expect(splitOpened).toEqual([childRow])
    expect(opened).toEqual([childRow])
    expect(collapsedState['child-1']).toBe(false)
    expect(loadedKids).toEqual(['child-1'])
    expect(boolWrites).toEqual([{ row: childRow, key: 'done', value: true }])
    expect(patched).toEqual([{ row: childRow, patch: { emoji: '🔥' } }])
  })
})
