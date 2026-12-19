import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { ArrowsRightLeftIcon, PlusIcon, ViewColumnsIcon } from '@heroicons/react/24/outline'
import { useT } from '@biu/public-i18n/react'
import type { NodeViewProps } from '@tiptap/react'
import { NodeViewContent, NodeViewWrapper } from '@tiptap/react'
import { EDITOR_I18N_NS } from './locales/index.ts'
import {
  MAX_COLUMNS,
  MIN_COLUMN_RATIO,
  MIN_COLUMNS,
  columnsRatiosEqual,
  normalizeColumnRatios,
} from './columns-md.ts'

function hold(event: ReactMouseEvent) {
  event.preventDefault()
}

export function ColumnsView({ node, editor, getPos, updateAttributes }: NodeViewProps) {
  const t = useT(EDITOR_I18N_NS)
  const count = Math.max(MIN_COLUMNS, Math.min(MAX_COLUMNS, node.childCount || MIN_COLUMNS))
  const savedRatios = normalizeColumnRatios(node.attrs.ratios, count)
  const [liveRatios, setLiveRatios] = useState<number[] | null>(null)
  const [draggingIndex, setDraggingIndex] = useState<number | null>(null)
  const [inside, setInside] = useState(false)
  const gridRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{
    index: number
    startX: number
    gridWidth: number
    startRatios: number[]
    latest: number[]
  } | null>(null)

  const ratios = liveRatios && liveRatios.length === count ? liveRatios : savedRatios

  useEffect(() => {
    const sync = () => {
      const pos = getPos()
      if (typeof pos !== 'number') {
        setInside(false)
        return
      }
      const { from, to } = editor.state.selection
      const end = pos + node.nodeSize
      setInside(from >= pos && to <= end)
    }
    sync()
    editor.on('selectionUpdate', sync)
    return () => {
      editor.off('selectionUpdate', sync)
    }
  }, [editor, getPos, node.nodeSize])

  const templateColumns = ratios.map((r) => `minmax(0, ${r}fr)`).join(' ')
  const totalWeight = ratios.reduce((acc, v) => acc + v, 0) || count
  const dividers: Array<{ index: number; leftPct: number }> = []
  let accWeight = 0
  for (let i = 0; i < ratios.length - 1; i += 1) {
    accWeight += ratios[i]!
    dividers.push({ index: i, leftPct: (accWeight / totalWeight) * 100 })
  }

  const onDividerPointerDown = (index: number, event: ReactPointerEvent<HTMLDivElement>) => {
    if (!editor.isEditable) return
    const grid = gridRef.current
    if (!grid) return
    event.preventDefault()
    event.stopPropagation()
    const rect = grid.getBoundingClientRect()
    const gridWidth = Math.max(1, rect.width)
    const startRatios = [...ratios]
    dragRef.current = {
      index,
      startX: event.clientX,
      gridWidth,
      startRatios,
      latest: startRatios,
    }
    setDraggingIndex(index)
    setLiveRatios(startRatios)
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }

  const onDividerPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag) return
    const deltaPx = event.clientX - drag.startX
    const total = drag.startRatios.reduce((a, b) => a + b, 0) || count
    const deltaRatio = (deltaPx / drag.gridWidth) * total
    const leftStart = drag.startRatios[drag.index]!
    const rightStart = drag.startRatios[drag.index + 1]!
    const pairTotal = leftStart + rightStart
    const minVal = Math.min(MIN_COLUMN_RATIO, pairTotal / 3)
    const nextLeft = Math.max(minVal, Math.min(pairTotal - minVal, leftStart + deltaRatio))
    const nextRight = pairTotal - nextLeft
    const next = [...drag.startRatios]
    next[drag.index] = Math.round(nextLeft * 100) / 100
    next[drag.index + 1] = Math.round(nextRight * 100) / 100
    drag.latest = next
    setLiveRatios(next)
  }

  const finishDrag = () => {
    const drag = dragRef.current
    if (!drag) return
    dragRef.current = null
    setDraggingIndex(null)
    const committed = normalizeColumnRatios(drag.latest, count)
    setLiveRatios(null)
    updateAttributes({ ratios: committed })
  }

  const resetEqualWidths = () => {
    if (!editor.isEditable) return
    updateAttributes({ ratios: Array(count).fill(1) })
  }

  const setCount = (nextCount: number) => {
    if (!editor.isEditable) return
    const pos = getPos()
    editor.commands.setColumnsCount(nextCount, typeof pos === 'number' ? pos : undefined)
  }

  const unwrap = () => {
    if (!editor.isEditable) return
    const pos = getPos()
    editor.commands.unwrapColumns(typeof pos === 'number' ? pos : undefined)
  }

  const isUnequal = !columnsRatiosEqual(ratios)

  return (
    <NodeViewWrapper
      className={`page-columns${inside ? ' is-inside' : ''}${draggingIndex !== null ? ' is-resizing' : ''}`}
      data-columns=""
      data-column-count={String(count)}
      data-testid="page-columns"
    >
      {editor.isEditable ? (
        <div
          className="page-columns-bar"
          contentEditable={false}
          data-biu-ignore
          onMouseDown={hold}
        >
          <span className="page-columns-bar-icon" aria-hidden>
            <ViewColumnsIcon className="size-3.5" />
          </span>
          {[2, 3, 4].map((n) => (
            <button
              key={n}
              type="button"
              className={`page-columns-bar-btn${count === n ? ' is-on' : ''}`}
              title={t('columns.setCount', { count: n })}
              aria-label={t('columns.setCount', { count: n })}
              data-testid={`columns-count-${n}`}
              onClick={() => setCount(n)}
            >
              {n}
            </button>
          ))}
          {count < MAX_COLUMNS ? (
            <button
              type="button"
              className="page-columns-bar-btn"
              title={t('columns.addColumn')}
              aria-label={t('columns.addColumn')}
              data-testid="columns-add"
              onClick={() => setCount(count + 1)}
            >
              <PlusIcon aria-hidden className="size-3" />
            </button>
          ) : null}
          {isUnequal ? (
            <button
              type="button"
              className="page-columns-bar-btn"
              title={t('columns.equalWidths')}
              aria-label={t('columns.equalWidths')}
              data-testid="columns-reset-widths"
              onClick={resetEqualWidths}
            >
              <ArrowsRightLeftIcon aria-hidden className="size-3" />
            </button>
          ) : null}
          <button
            type="button"
            className="page-columns-bar-btn is-text"
            title={t('columns.unwrap')}
            aria-label={t('columns.unwrap')}
            data-testid="columns-unwrap"
            onClick={unwrap}
          >
            {t('columns.unwrapShort')}
          </button>
        </div>
      ) : null}

      <div ref={gridRef} className="page-columns-stage">
        <NodeViewContent
          className="page-columns-grid"
          style={{ gridTemplateColumns: templateColumns }}
        />
        {editor.isEditable
          ? dividers.map((divider) => (
              <div
                key={divider.index}
                role="separator"
                aria-orientation="vertical"
                aria-label={t('columns.resizeAria')}
                title={t('columns.resizeHint')}
                data-testid={`columns-divider-${divider.index}`}
                className={`page-columns-divider${draggingIndex === divider.index ? ' is-active' : ''}`}
                style={{ left: `${divider.leftPct}%` }}
                contentEditable={false}
                data-biu-ignore
                onPointerDown={(event) => onDividerPointerDown(divider.index, event)}
                onPointerMove={onDividerPointerMove}
                onPointerUp={finishDrag}
                onPointerCancel={finishDrag}
                onDoubleClick={resetEqualWidths}
              />
            ))
          : null}
      </div>
    </NodeViewWrapper>
  )
}
