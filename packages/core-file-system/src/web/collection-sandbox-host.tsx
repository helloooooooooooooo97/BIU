import React, { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import { createPortal } from 'react-dom'
import { RenderBoundary } from '@biu/biu-ui'
import { useT } from '@biu/public-i18n/react'
import { apiFetch } from '@biu/web-client/api-client'
import { emitFsdbChange, type CollectionSchema, type DbRecord, type FieldSpec, type FieldType } from '@biu/type-file-system'
import { defaultTableSandboxCode, type TableSandboxItem } from '../shared/table-sandbox-model.ts'
import { withClientTabHeaders } from './db-client.ts'
import { FS_NAMESPACE } from './locales/index.ts'
import { createBiuProxy } from './sandbox-biu.ts'
import { loadSandboxComponent, SandboxPreview } from '@biu/web-sandbox/compile'
import { useCompiledHostSource } from '@biu/web-sandbox/compile-worker'
import {
  SandboxHostBar,
  SandboxSplitResize,
  SandboxToastBanner,
  splitPaneStyle,
  useSandboxEscapeExpand,
  useSandboxToast,
  useScopedSandboxStyles,
  type HostTab,
} from './sandbox-host-shell.tsx'

const LazyHostSourceEditor = lazy(() =>
  import('./host-source-editor.tsx').then((m) => ({ default: m.HostSourceEditor })),
)

export type CollectionSandboxColumn = {
  key: string
  kind: FieldType
  field: FieldSpec
}

export function CollectionSandboxHost({
  view,
  collectionPath,
  title,
  rows,
  total,
  schema,
  columns,
  canCreate,
  readOnly = false,
  onOpenRow,
  onOpenRowSplit,
  onCreateRecord,
  onRequestDeleteRecord,
  onPatchView,
  onReload,
}: {
  view: TableSandboxItem
  collectionPath: string
  title: string
  rows: DbRecord[]
  total: number
  schema?: CollectionSchema
  columns: CollectionSandboxColumn[]
  canCreate: boolean
  readOnly?: boolean
  onOpenRow: (row: DbRecord) => void
  onOpenRowSplit: (row: DbRecord) => void
  onCreateRecord: () => Promise<void> | void
  onRequestDeleteRecord?: (row: DbRecord) => void
  onPatchView: (next: TableSandboxItem) => void
  onReload?: () => Promise<void> | void
}) {
  const t = useT(FS_NAMESPACE)
  const [tab, setTab] = useState<HostTab>('preview')
  const [expanded, setExpanded] = useState(false)
  const [splitWidth, setSplitWidth] = useState(0)
  const initialSource = view.code || defaultTableSandboxCode(title)
  const [source, setSource] = useState(initialSource)
  const [compiledSource, setCompiledSource] = useState(initialSource)
  const [dataState, setDataState] = useState<Record<string, unknown>>(() => view.data ?? {})
  const previewRef = useRef<HTMLDivElement>(null)
  const splitPaneRef = useRef<HTMLDivElement>(null)
  const compileTimerRef = useRef<number | null>(null)
  const saveTimerRef = useRef<number | null>(null)
  const viewRef = useRef(view)
  const rowsRef = useRef(rows)
  const { toast, showToast } = useSandboxToast()

  useEffect(() => {
    if (compileTimerRef.current != null) {
      window.clearTimeout(compileTimerRef.current)
      compileTimerRef.current = null
    }
    const next = view.code || defaultTableSandboxCode(title)
    setSource(next)
    setCompiledSource(next)
    setDataState(view.data ?? {})
  }, [view.id, title])

  useEffect(() => () => {
    if (compileTimerRef.current != null) window.clearTimeout(compileTimerRef.current)
    if (saveTimerRef.current != null) window.clearTimeout(saveTimerRef.current)
  }, [])

  useSandboxEscapeExpand(expanded, setExpanded)
  useScopedSandboxStyles(previewRef, tab !== 'code')

  const commitSource = useCallback(
    (nextCode: string) => {
      setSource(nextCode)
      if (compileTimerRef.current != null) window.clearTimeout(compileTimerRef.current)
      compileTimerRef.current = window.setTimeout(() => {
        compileTimerRef.current = null
        setCompiledSource(nextCode)
      }, 150)
      if (readOnly) return
      if (saveTimerRef.current != null) window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null
        onPatchView({ ...viewRef.current, code: nextCode })
      }, 360)
    },
    [onPatchView, readOnly],
  )

  const compiled = useCompiledHostSource(compiledSource, 'Block')

  const resolveRow = useCallback((rowOrId: DbRecord | string) => {
    if (typeof rowOrId === 'string') {
      return rowsRef.current.find((item) => String(item.id) === rowOrId) ?? ({ id: rowOrId } as DbRecord)
    }
    return rowOrId
  }, [])

  const [biuHolder] = useState(() => {
    const bag: { biu: Record<string, unknown> } = { biu: {} }
    return {
      setBiu(next: Record<string, unknown>) {
        bag.biu = next
      },
      proxy: createBiuProxy({ current: bag }),
    }
  })
  const biuProxy = biuHolder.proxy

  const biuRaw = useMemo(() => {
    const colInfo = columns.map((col) => ({
      key: col.key,
      label: String(col.field.label ?? col.key),
      type: col.kind,
      writable: Boolean(col.field.writable),
      spec: col.field,
    }))
    return {
      rows,
      total,
      columns: colInfo,
      schema,
      path: collectionPath,
      title,
      canCreate,
      data: dataState,
      setData(next: Record<string, unknown> | ((prev: Record<string, unknown>) => Record<string, unknown>)) {
        setDataState((prev) => {
          const resolved = typeof next === 'function' ? next(prev) : next
          if (!readOnly) onPatchView({ ...viewRef.current, data: resolved })
          return resolved
        })
      },
      open(rowOrId: DbRecord | string) {
        onOpenRow(resolveRow(rowOrId))
      },
      openSplit(rowOrId: DbRecord | string) {
        onOpenRowSplit(resolveRow(rowOrId))
      },
      async create() {
        await Promise.resolve(onCreateRecord())
      },
      async update(rowOrId: DbRecord | string, patch: Record<string, unknown>) {
        const target = resolveRow(rowOrId)
        const id = String(target.id ?? '').trim()
        if (!id) return
        const targetPath = `${collectionPath.replace(/\/+$/, '')}/${id}`
        const res = await apiFetch('/api/db/update', {
          method: 'POST',
          headers: withClientTabHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ path: targetPath, content: patch }),
        })
        if (!res.ok) throw new Error(`update failed (${res.status})`)
        emitFsdbChange({ scope: 'content', path: targetPath })
        await Promise.resolve(onReload?.())
      },
      delete(rowOrId: DbRecord | string) {
        onRequestDeleteRecord?.(resolveRow(rowOrId))
      },
      toast: showToast,
    }
  }, [
    canCreate,
    collectionPath,
    columns,
    dataState,
    onCreateRecord,
    onOpenRow,
    onOpenRowSplit,
    onPatchView,
    onReload,
    onRequestDeleteRecord,
    readOnly,
    resolveRow,
    rows,
    schema,
    showToast,
    title,
    total,
  ])
  useLayoutEffect(() => {
    viewRef.current = view
    rowsRef.current = rows
    biuHolder.setBiu(biuRaw)
  })

  const revision = useMemo(
    () => `${rows.length}:${total}:${rows.map((r) => `${r.id}:${String(r.updatedAt ?? '')}:${String(r.title ?? '')}`).join('|')}:${JSON.stringify(dataState)}`,
    [dataState, rows, total],
  )

  const loadPreview = useCallback((): ComponentType => {
    if (!compiled.ok) throw new Error(compiled.error)
    return loadSandboxComponent(compiled, {
      React,
      biu: biuProxy,
      getPreview: () => previewRef.current,
    }) as ComponentType
  }, [biuProxy, compiled])

  const previewNode = (
    <div className="fsdb-collection-sandbox-preview" ref={previewRef}>
      {compiled.ok ? (
        <RenderBoundary key={compiled.code}>
          <SandboxPreview
            code={compiled.code}
            load={loadPreview}
            errorTestId="collection-sandbox-error"
            revision={revision}
          />
        </RenderBoundary>
      ) : (
        <div className="page-host-error" data-testid="collection-sandbox-error">
          {compiled.error}
        </div>
      )}
    </div>
  )

  const editorNode = (
    <div className="fsdb-collection-sandbox-editor">
      <Suspense fallback={<div className="page-source" data-testid="collection-sandbox-editor" />}>
        <LazyHostSourceEditor
          value={source}
          writable={!readOnly}
          onChange={commitSource}
          testId="collection-sandbox-editor"
        />
      </Suspense>
    </div>
  )

  const content = (
    <div
      className={`fsdb-collection-sandbox${expanded ? ' is-expanded' : ''}${tab === 'split' ? ' is-split' : ''}`}
      data-testid="collection-sandbox-host"
    >
      <SandboxHostBar
        tab={tab}
        onTab={setTab}
        ro={readOnly}
        expanded={expanded}
        onExpand={() => setExpanded((prev) => !prev)}
        title={view.name}
        onTitle={(nextName) => {
          const trimmed = nextName.trim()
          if (!trimmed || trimmed === view.name) return
          onPatchView({ ...viewRef.current, name: trimmed })
        }}
        testIdPrefix="collection-sandbox"
        kindLabel={t('sandbox.kind.collection')}
      />
      <SandboxToastBanner toast={toast} testId="collection-sandbox-toast" />
      <div className={`fsdb-collection-sandbox-stage${tab === 'split' ? ' is-split' : ''}`}>
        {tab === 'preview' ? previewNode : null}
        {tab === 'code' ? editorNode : null}
        {tab === 'split' ? (
          <>
            <div className="fsdb-collection-sandbox-pane" ref={splitPaneRef} style={splitPaneStyle(splitWidth)}>
              {previewNode}
            </div>
            <SandboxSplitResize paneRef={splitPaneRef} onWidth={setSplitWidth} testId="collection-sandbox-split-resize" />
            <div className="fsdb-collection-sandbox-pane is-code">{editorNode}</div>
          </>
        ) : null}
      </div>
    </div>
  )

  if (expanded && typeof document !== 'undefined') {
    return createPortal(<div className="page-block-expand-backdrop">{content}</div>, document.body)
  }
  return content
}
