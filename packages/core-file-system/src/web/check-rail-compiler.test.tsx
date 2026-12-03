// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { RowCheck } from './browser-row-controls.tsx'
import { WindowedTable, type TableCheckStore, type TablePaintNode } from './windowed-table.tsx'

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = StubResizeObserver
  }
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, value: 600 })
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 800 })
})

afterEach(() => {
  cleanup()
})

describe('WindowedTable CheckRail under React 19 Compiler', () => {
  test('re-renders checked row and header checkboxes immediately when stable checkStore version increments', () => {
    const nodes: TablePaintNode[] = [
      { kind: 'row', key: 'r-1', keyPrefix: '', depth: 0, hasKids: false, kidCount: 0, row: { id: 'r-1', values: { title: 'Row 1' } } as never },
      { kind: 'row', key: 'r-2', keyPrefix: '', depth: 0, hasKids: false, kidCount: 0, row: { id: 'r-2', values: { title: 'Row 2' } } as never },
      { kind: 'row', key: 'r-3', keyPrefix: '', depth: 0, hasKids: false, kidCount: 0, row: { id: 'r-3', values: { title: 'Row 3' } } as never },
    ]
    const columns = [{ key: 'title', label: 'Title' }]
    const allIds = ['r-1', 'r-2', 'r-3']

    function Harness() {
      const [pickedIds, setPickedIds] = useState<string[]>([])
      const pickedIdSet = useMemo(() => new Set(pickedIds), [pickedIds])
      const togglePicked = useCallback((ids: string[], on: boolean) => {
        setPickedIds((prev) => {
          const next = new Set(prev)
          for (const id of ids) {
            if (on) next.add(id)
            else next.delete(id)
          }
          return [...next]
        })
      }, [])

      const drawRef = useRef({
        renderHead: () => <RowCheck ids={allIds} pickedIdSet={pickedIdSet} onTogglePicked={togglePicked} />,
        renderRow: (id: string) => <RowCheck id={id} pickedIdSet={pickedIdSet} onTogglePicked={togglePicked} />,
        hasPicked: () => pickedIds.length > 0,
      })
      useLayoutEffect(() => {
        drawRef.current.renderHead = () => (
          <RowCheck ids={allIds} pickedIdSet={pickedIdSet} onTogglePicked={togglePicked} />
        )
        drawRef.current.renderRow = (id: string) => (
          <RowCheck id={id} pickedIdSet={pickedIdSet} onTogglePicked={togglePicked} />
        )
        drawRef.current.hasPicked = () => pickedIds.length > 0
      })

      const listenersRef = useRef(new Set<() => void>())
      const versionRef = useRef(0)
      const checkStore = useMemo<TableCheckStore>(
        () => ({
          subscribe: (listener) => {
            listenersRef.current.add(listener)
            return () => listenersRef.current.delete(listener)
          },
          getVersion: () => versionRef.current,
          hasPicked: () => drawRef.current.hasPicked(),
          renderHead: () => drawRef.current.renderHead(),
          renderRow: (id: string) => drawRef.current.renderRow(id),
        }),
        [],
      )

      useLayoutEffect(() => {
        versionRef.current += 1
        for (const listener of listenersRef.current) listener()
      }, [pickedIds])

      const renderCheckHead = useCallback(() => drawRef.current.renderHead(), [])
      const renderCheckRow = useCallback((id: string) => drawRef.current.renderRow(id), [])
      const paintCheckHover = useCallback(() => {}, [])
      const wrapRef = useRef<HTMLDivElement>(null)
      const tableRef = useRef<HTMLTableElement>(null)
      const stageRef = useRef<HTMLDivElement>(null)
      const checkStackRef = useRef<HTMLDivElement>(null)
      const checkHoverRef = useRef<string | 'head' | null>(null)
      const colWindowRef = useRef({ pin: 1, start: 1, end: 1, padLeft: 0, padRight: 0 })
      const chromeRef = useRef({
        paintHeadTh: () => <th key="title">Title</th>,
        onPointerDown: undefined,
        onPointerMove: undefined,
        onClick: () => {},
        onMouseOver: () => {},
        onContextMenu: undefined,
      })
      const paintRef = useRef({
        colSpan: 1,
        renderNode: (node: TablePaintNode) => (
          <tr key={node.key} data-record-id={node.kind === 'row' ? String(node.row.id) : undefined}>
            <td>{node.key}</td>
          </tr>
        ),
      })

      return (
        <div className="fsdb-right-body">
          <span data-testid="picked-count">{pickedIds.length}</span>
          <div className="tasks-table-wrap" ref={wrapRef}>
            <WindowedTable
              wrapRef={wrapRef}
              tableRef={tableRef}
              stageRef={stageRef}
              checkStackRef={checkStackRef}
              checkHoverRef={checkHoverRef}
              colWindowRef={colWindowRef}
              paintCheckHover={paintCheckHover}
              checkLayoutExtra=""
              nodes={nodes}
              columns={columns}
              columnWidths={{ title: 200 }}
              columnPinCount={1}
              wrapCells={false}
              truncateCells
              resizingCol={null}
              resetKey="test"
              chromeRef={chromeRef}
              paintRef={paintRef as never}
              error=""
              pickMode={false}
              activeRowId={null}
              renderCheckHead={renderCheckHead}
              renderCheckRow={renderCheckRow}
              checkStore={checkStore}
              forceLiveChecks
            />
          </div>
        </div>
      )
    }

    render(<Harness />)
    const checks = () => screen.getAllByTestId('fsdb-row-check')
    // Head + 3 rows
    expect(checks()).toHaveLength(4)
    expect(checks().every((btn) => btn.getAttribute('aria-pressed') === 'false')).toBe(true)

    // Click row 1 and row 2 checkboxes
    act(() => {
      fireEvent.click(checks()[1]!)
    })
    expect(screen.getByTestId('picked-count').textContent).toBe('1')
    expect(checks()[0]!.getAttribute('aria-pressed')).toBe('true')
    expect(checks()[1]!.getAttribute('aria-pressed')).toBe('true')
    expect(checks()[1]!.classList.contains('is-on')).toBe(true)
    expect(checks()[2]!.getAttribute('aria-pressed')).toBe('false')

    act(() => {
      fireEvent.click(checks()[2]!)
    })
    expect(screen.getByTestId('picked-count').textContent).toBe('2')
    expect(checks()[1]!.classList.contains('is-on')).toBe(true)
    expect(checks()[2]!.classList.contains('is-on')).toBe(true)
    expect(checks()[3]!.classList.contains('is-on')).toBe(false)
  })
})
