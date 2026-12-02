import { useVirtualizer } from '@tanstack/react-virtual'
import { useEffect, useRef, useState } from 'react'
import type { CollectionSchema, DbRecord, FieldSpec } from '@biu/type-file-system'
import type { CollectionRowViewType } from '@biu/type-file-system/ui'

export const ROWS_VIEW_VIRTUAL_THRESHOLD = 60

export type BoundRowField = {
  key: string
  spec?: FieldSpec
  value: unknown
  label: string
}

export function bindRowFields(
  record: DbRecord,
  schema: CollectionSchema | undefined,
  columns: string[],
): BoundRowField[] {
  const keys = columns.map((key) => String(key ?? '').trim()).filter(Boolean)
  return keys.map((key) => {
    const spec = schema?.fields[key]
    return {
      key,
      spec,
      value: record[key],
      label: String(spec?.label ?? key),
    }
  })
}

function findScrollParent(node: HTMLElement | null): HTMLElement | null {
  for (let cur = node?.parentElement ?? null; cur; cur = cur.parentElement) {
    if (cur.classList.contains('fsdb-right-body')) return cur
    if (typeof getComputedStyle === 'function') {
      const ov = getComputedStyle(cur).overflowY
      if (ov === 'auto' || ov === 'scroll') return cur
    }
  }
  return null
}

export function CollectionRowsShell({
  rows,
  schema,
  columns,
  onOpen,
  Row,
  forceVirtualize = false,
}: {
  rows: DbRecord[]
  schema?: CollectionSchema
  columns: string[]
  onOpen: (row: DbRecord) => void
  Row: CollectionRowViewType['Row']
  /** 仅用于测试在 jsdom 无真实视口高度时强制验证虚拟化路径。 */
  forceVirtualize?: boolean
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null)

  useEffect(() => {
    setScrollEl(findScrollParent(hostRef.current) ?? hostRef.current)
  }, [rows.length])

  const hasViewport = Boolean(forceVirtualize || (scrollEl && scrollEl.clientHeight > 0))
  const virtualize = hasViewport && rows.length >= ROWS_VIEW_VIRTUAL_THRESHOLD

  const virtualizer = useVirtualizer({
    count: virtualize ? rows.length : 0,
    getScrollElement: () => scrollEl ?? hostRef.current,
    getItemKey: (index) => rows[index]?.id ?? index,
    estimateSize: () => 72,
    overscan: 8,
    enabled: virtualize,
  })

  if (!rows.length) return <p className="fsdb-empty">暂无记录</p>

  if (!virtualize) {
    return (
      <div ref={hostRef} className="fsdb-rows-view" data-testid="fsdb-rows-view" data-rows-virtual="0">
        {rows.map((row) => (
          <div key={row.id} className="fsdb-rows-view-item">
            <Row record={row} fields={bindRowFields(row, schema, columns)} onOpen={() => onOpen(row)} />
          </div>
        ))}
      </div>
    )
  }

  const virtualItems = virtualizer.getVirtualItems()
  return (
    <div ref={hostRef} className="fsdb-rows-view" data-testid="fsdb-rows-view" data-rows-virtual="1">
      <div style={{ height: `${virtualizer.getTotalSize()}px`, width: '100%', position: 'relative' }}>
        {virtualItems.map((vItem) => {
          const row = rows[vItem.index]
          if (!row) return null
          return (
            <div
              key={vItem.key}
              data-index={vItem.index}
              ref={virtualizer.measureElement}
              className="fsdb-rows-view-item"
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${vItem.start}px)`,
              }}
            >
              <Row record={row} fields={bindRowFields(row, schema, columns)} onOpen={() => onOpen(row)} />
            </div>
          )
        })}
      </div>
    </div>
  )
}
