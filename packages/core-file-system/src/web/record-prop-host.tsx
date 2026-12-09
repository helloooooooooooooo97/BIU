import { apiFetch } from '@biu/web-client/api-client'
import { createExternalStore } from '@biu/web-client/external-store'
import React, { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import { createPortal } from 'react-dom'
import {
  fieldIsWritable,
  pruneSchemaValue,
  resolveSchemaFieldKey,
  sanitizeRecordPatch,
  type CollectionSchema,
  type DbRecord,
  type FieldSpec,
  emitFsdbChange,
} from '@biu/type-file-system'
import {
  DEFAULT_RECORD_PROP_VIEW_ID,
  SOURCE_RECORD_PROP_VIEW_ID,
  defaultPropSandboxSource,
  type RecordSandboxView,
} from '@biu/type-file-system/record-views'
import { RenderBoundary } from '@biu/biu-ui'
import { SidebarFold } from '@biu/biu-ui/sidebar-fold'
import { useT } from '@biu/public-i18n/react'
import type { FsPropertiesProps } from '@biu/type-file-system/ui'
import { withClientTabHeaders } from './db-client.ts'
import { FieldValuePop } from './field-value-pop.tsx'
import { FS_NAMESPACE } from './locales/index.ts'
import { loadTags } from './tag-catalog.ts'
import { recordResourcePath } from './cell-media.tsx'
import { useSyncRef } from './table-ref-helpers.ts'
import { bindSandboxPickPane, recordPropHostPickKey } from '@biu/web-sandbox/pick-pane'
import { loadSandboxComponent, SandboxPreview } from '@biu/web-sandbox/compile'
import { useCompiledHostSource } from '@biu/web-sandbox/compile-worker'
import { createBiuProxy, createRecordSandboxBiu } from './sandbox-biu.ts'
import {
  SandboxHostBar,
  SandboxSplitResize,
  SandboxToastBanner,
  splitPaneStyle,
  useDebouncedSandboxSource,
  useSandboxEscapeExpand,
  useSandboxToast,
  useScopedSandboxStyles,
  type HostTab,
} from './sandbox-host-shell.tsx'
import { writeRecordViewCatalog } from './record-sandboxes.ts'
import { loadRecordLayouts } from './record-layouts.ts'
import { getRecordViewCatalog, hydrateRecordViewCatalog } from './record-view-catalog.ts'
import { recordContentFallback } from './database-ui.ts'
import { useLiveDbRecord } from './live-db-record.ts'
import { recordPropSourceText, reviveJsonValue } from './record-prop-source.ts'
import { useEffectiveRecordDetailViews, useExternalDetailView } from './view-detail-template.tsx'
import { VIEWS_COLLECTION_PATH } from '../paths.ts'

const LazyHostSourceEditor = lazy(() =>
  import('./host-source-editor.tsx').then((m) => ({ default: m.HostSourceEditor })),
)

export { useLiveDbRecord, readDbRecord } from './live-db-record.ts'
export { recordPropSourceText, reviveJsonValue } from './record-prop-source.ts'

const PROP_FIELD_SKIP = new Set(['emoji', 'views', 'propViews', 'layouts', 'file', 'tablePath', 'sourceId'])

export function recordSandboxFields(schema?: CollectionSchema) {
  return Object.entries(schema?.fields ?? {})
    .filter(([key, field]) => !PROP_FIELD_SKIP.has(key) && key !== schema?.contentField && field.type !== 'file')
    .map(([key, field]) => ({
      key,
      type: field.type,
      label: field.label ?? key,
      writable: fieldIsWritable(field),
      spec: field,
    }))
}

export function SandboxHostField({
  name,
  record,
  schema,
  writable,
  collectionPath,
  onSet,
  missingTestId = 'record-prop-host-missing',
}: {
  name: string
  record: DbRecord
  schema?: CollectionSchema
  writable: boolean
  collectionPath: string
  onSet: (key: string, value: unknown) => void
  missingTestId?: string
}) {
  const t = useT(FS_NAMESPACE)
  const key = resolveSchemaFieldKey(schema, name)
  const field = schema?.fields?.[key] as FieldSpec | undefined
  if (!field) {
    return (
      <div className="page-host-missing" data-testid={missingTestId}>
        {t('sandbox.missingField', { key })}
      </div>
    )
  }
  return (
    <FieldValuePop
      record={record}
      fieldKey={key}
      field={{ ...field, writable: writable !== false && fieldIsWritable(field) }}
      value={record[key]}
      collectionPath={collectionPath}
      onSubmit={(next) => onSet(key, next)}
    />
  )
}

async function postSanitizedRecordPatch(
  collectionPath: string,
  recordId: string,
  schema: CollectionSchema | undefined,
  bag: Record<string, unknown>,
) {
  if (!schema) throw new Error('missing collection schema')
  const patch = sanitizeRecordPatch(schema, bag)
  const res = await apiFetch('/api/db/update', {
    method: 'POST',
    headers: withClientTabHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ path: `${collectionPath}/${recordId}`, content: patch }),
  })
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(data.error || res.statusText)
  }
  return patch
}

export function RecordPropHostView({
  record,
  view,
  schema,
  collectionPath,
  writable = true,
}: {
  record: DbRecord
  view: RecordSandboxView
  schema?: CollectionSchema
  collectionPath: string
  writable?: boolean
}) {
  const t = useT(FS_NAMESPACE)
  const recordId = String(record.id ?? '').trim()
  const recordPath = recordResourcePath(collectionPath, recordId)
  const externalView = useExternalDetailView()
  const isViewTemplate = view.source === 'view' && Boolean(view.ownerPath)
  const fileCollectionPath = isViewTemplate ? VIEWS_COLLECTION_PATH : collectionPath
  const fileRecordId =
    isViewTemplate && view.ownerPath?.startsWith(`${VIEWS_COLLECTION_PATH}/`)
      ? view.ownerPath.slice(`${VIEWS_COLLECTION_PATH}/`.length)
      : recordId
  const pickPath = isViewTemplate && view.ownerPath ? view.ownerPath : recordPath
  const codeWritable = isViewTemplate ? Boolean(externalView?.canEdit) : writable
  const fallback = useMemo(() => defaultPropSandboxSource(String(record.title ?? '')), [record.title])
  const { source, compiledSource, onSourceChange } = useDebouncedSandboxSource({
    collectionPath: fileCollectionPath,
    recordId: fileRecordId,
    file: view.file,
    fallback,
    writable: codeWritable,
  })
  const [tab, setTab] = useState<HostTab>('preview')
  const [expanded, setExpanded] = useState(false)
  const [previewWidth, setPreviewWidth] = useState(0)
  const [live, setLive] = useLiveDbRecord(collectionPath, record)
  const [patchError, setPatchError] = useState('')
  const { toast, showToast } = useSandboxToast()
  const showPreview = tab !== 'code'
  const showCode = tab !== 'preview'
  const hostRef = useRef<HTMLDivElement | null>(null)
  const previewRef = useRef<HTMLDivElement | null>(null)
  const fields = useMemo(() => recordSandboxFields(schema), [schema])

  const [recordStore] = useState(() => createExternalStore<DbRecord>(live))
  const [liveBox] = useState(() => ({ current: live }))
  useSyncRef(liveBox, live)
  useEffect(() => {
    recordStore.set(live)
  }, [live, recordStore])
  const subscribeRecord = useCallback((fn: () => void) => recordStore.subscribe(fn), [recordStore])
  const getLiveRecord = useCallback(() => liveBox.current, [liveBox])

  const writeRecord = useCallback(
    async (bag: Record<string, unknown>) => {
      try {
        const patch = await postSanitizedRecordPatch(collectionPath, recordId, schema, bag)
        setLive((prev) => ({ ...prev, ...patch }))
        setPatchError('')
        emitFsdbChange({ scope: 'content', path: `${collectionPath}/${recordId}` })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        setPatchError(message)
        throw error
      }
    },
    [collectionPath, recordId, schema, setLive],
  )

  const compiled = useCompiledHostSource(compiledSource, 'Field')
  const biu = useMemo(
    () =>
      createRecordSandboxBiu({
        collectionPath,
        recordId,
        live,
        fields,
        dataFile: view.dataFile,
        writeRecord,
        subscribeRecord,
        getLiveRecord,
        onToast: showToast,
      }),
    [collectionPath, fields, getLiveRecord, live, recordId, showToast, subscribeRecord, view.dataFile, writeRecord],
  )

  const Field = useCallback(
    (props: { name?: string }) => (
      <SandboxHostField
        name={String(props.name ?? '')}
        record={live}
        schema={schema}
        writable={writable}
        collectionPath={collectionPath}
        onSet={(key, value) => {
          void writeRecord({ [key]: value })
        }}
      />
    ),
    [collectionPath, live, schema, writable, writeRecord],
  )

  useSandboxEscapeExpand(expanded, setExpanded)
  useScopedSandboxStyles(previewRef, showPreview)

  const envRef = useRef({ Field, biu })
  useSyncRef(envRef, { Field, biu })

  const propSandboxLabel = t('sandbox.kind.prop')
  const viewTitle = view.name || propSandboxLabel

  useLayoutEffect(() => {
    if (!showPreview) return
    return bindSandboxPickPane(previewRef.current, recordPropHostPickKey(collectionPath, recordId, view.id), {
      path: pickPath,
      name: view.file,
      title: viewTitle,
    })
  }, [showPreview, collectionPath, recordId, pickPath, view.id, view.file, viewTitle, compiled, expanded])

  const renameView = useCallback(
    (next: string) => {
      const nextName = next.trim()
      if (!nextName || nextName === view.name) return
      if (isViewTemplate && externalView?.canEdit && externalView.patchView) {
        const nextPropViews = externalView.detailPropViews.map(({ source: _s, ownerPath: _o, ...item }) =>
          item.id === view.id ? { ...item, name: nextName } : item,
        )
        const nextLayouts = externalView.detailLayouts.map(({ source: _s, ...item }) =>
          item.propViewId === view.id && item.name === view.name ? { ...item, name: nextName } : item,
        )
        externalView.patchView({ detailPropViews: nextPropViews, detailLayouts: nextLayouts })
        return
      }
      const listed = getRecordViewCatalog(collectionPath, recordId).propViews.map((item) =>
        item.id === view.id ? { ...item, name: nextName } : item,
      )
      void writeRecordViewCatalog(collectionPath, recordId, 'propViews', listed)
    },
    [collectionPath, externalView, isViewTemplate, recordId, view.id, view.name],
  )

  const card = (
    <div
      ref={hostRef}
      className={`page-host-view page-prop-host${expanded ? ' is-expanded' : ''}`}
      data-testid="record-prop-host"
      data-page-host-expanded={expanded ? '1' : undefined}
    >
      <SandboxHostBar
        tab={tab}
        onTab={setTab}
        ro={!codeWritable}
        expanded={expanded}
        onExpand={() => setExpanded((open) => !open)}
        title={viewTitle}
        onTitle={renameView}
        testIdPrefix="record-prop-host"
        kindLabel={isViewTemplate ? t('sandbox.kind.viewPropTemplate') : propSandboxLabel}
      />
      <SandboxToastBanner toast={toast} testId="record-prop-host-toast" />
      <div className="page-host-stage">
        {showPreview ? (
          <div
            ref={previewRef}
            className="page-host-preview-pane"
            style={splitPaneStyle(showCode ? previewWidth : 0)}
            data-testid="record-prop-host-preview"
            data-sandbox=""
            data-page-path={recordPath}
            data-biu-path={pickPath}
            data-biu-name={view.file}
            data-biu-title={viewTitle}
          >
            {compiled.ok ? (
              <>
                <RenderBoundary key={compiled.code} label={view.name || view.file || propSandboxLabel}>
                  <SandboxPreview
                    code={compiled.code}
                    revision={`${live.updatedAt ?? ''}:${JSON.stringify(live.tag ?? '')}`}
                    errorTestId="record-prop-host-error"
                    load={() => {
                      const FieldProxy = (props: { name?: string }) => envRef.current.Field(props)
                      const biuProxy = createBiuProxy(envRef)
                      return loadSandboxComponent(compiled, {
                        React,
                        Field: FieldProxy,
                        biu: biuProxy,
                        getPreview: () => previewRef.current,
                      }) as ComponentType
                    }}
                  />
                </RenderBoundary>
                {patchError ? (
                  <div className="page-host-error" data-testid="record-prop-host-patch-error">
                    {t('sandbox.writeFailed', { error: patchError })}
                  </div>
                ) : null}
              </>
            ) : (
              <div className="page-host-error" data-testid="record-prop-host-error">
                {compiled.error || t('sandbox.compile.cannotRender')}
              </div>
            )}
            {showCode ? <SandboxSplitResize paneRef={previewRef} onWidth={setPreviewWidth} testId="record-prop-host-split-resize" /> : null}
          </div>
        ) : null}
        {showCode ? (
          <div
            className={`page-host-code-pane${showPreview ? ' is-split' : ''}`}
            data-testid="record-prop-host-code"
            data-biu-kind="sandbox"
            data-biu-id={`sandbox:${recordPropHostPickKey(collectionPath, recordId, view.id)}:code`}
            data-biu-path={pickPath}
            data-biu-name={view.file}
            data-biu-title={viewTitle}
            data-biu-label={viewTitle}
          >
            <Suspense fallback={<div className="page-source" data-testid="page-source-editor" />}>
              <LazyHostSourceEditor
                value={source}
                language="javascript"
                writable={codeWritable}
                pickHost={{
                  path: isViewTemplate && view.ownerPath ? view.ownerPath : recordPath,
                  name: view.file,
                  title: viewTitle,
                }}
                onChange={onSourceChange}
              />
            </Suspense>
            <div className="page-host-compile" data-testid="record-prop-host-compile" data-ok={compiled.ok && !patchError ? '1' : '0'}>
              {compiled.ok
                ? patchError
                  ? t('sandbox.writeFailed', { error: patchError })
                  : t('sandbox.compile.ok')
                : t('sandbox.compile.failed', { error: compiled.error })}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )

  return expanded ? createPortal(card, document.body) : card
}

export function RecordProperties({ record, schema, collectionPath, writable, children }: FsPropertiesProps) {
  const t = useT(FS_NAMESPACE)
  const path = String(collectionPath ?? '').trim()
  const [liveRecord] = useLiveDbRecord(path, record)
  const id = String(record.id ?? '').trim()
  const fallback = recordContentFallback(path)
  const effective = useEffectiveRecordDetailViews(path, liveRecord, fallback)
  const present = effective.propViewId || DEFAULT_RECORD_PROP_VIEW_ID
  const sandbox = effective.propViews.find((item) => item.id === present)
  useEffect(() => {
    if (!path || !id) return
    hydrateRecordViewCatalog(path, id, liveRecord)
    void loadRecordLayouts(path, id, liveRecord.layouts, fallback)
  }, [path, id, liveRecord, fallback])
  const hidden = present === 'hidden'
  const body =
    present === SOURCE_RECORD_PROP_VIEW_ID ? (
      <Suspense fallback={<div className="page-source" data-testid="record-prop-source" data-readonly="1" />}>
        <LazyHostSourceEditor value={recordPropSourceText(liveRecord, schema)} language="json" writable={false} testId="record-prop-source" />
      </Suspense>
    ) : !path || !sandbox ? (
      children
    ) : (
      <RenderBoundary label={sandbox.name || sandbox.file || t('sandbox.kind.prop')}>
        <RecordPropHostView
          record={liveRecord}
          view={sandbox}
          schema={schema}
          collectionPath={path}
          writable={writable !== false}
        />
      </RenderBoundary>
    )
  return <SidebarFold open={!hidden}>{body}</SidebarFold>
}
