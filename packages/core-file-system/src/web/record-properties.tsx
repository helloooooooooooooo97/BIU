import { lazy, Suspense, useEffect } from 'react'
import {
  DEFAULT_RECORD_PROP_VIEW_ID,
  SOURCE_RECORD_PROP_VIEW_ID,
  parseRecordSandboxes,
} from '@biu/type-file-system/record-views'
import { RenderBoundary } from '@biu/biu-ui'
import { SidebarFold } from '@biu/biu-ui/sidebar-fold'
import type { FsPropertiesProps } from '@biu/type-file-system/ui'
import { loadRecordLayouts, useActiveRecordLayout } from './record-layouts.ts'
import { hydrateRecordViewCatalog, useRecordViewCatalog } from './record-view-catalog.ts'
import { recordContentFallback } from './database-ui.ts'
import { useLiveDbRecord } from './live-db-record.ts'
import { recordPropSourceText } from './record-prop-source.ts'

const LazyHostSourceEditor = lazy(() =>
  import('./host-source-editor.tsx').then((m) => ({ default: m.HostSourceEditor })),
)
const LazyRecordPropHostView = lazy(() =>
  import('./record-prop-host.tsx').then((m) => ({ default: m.RecordPropHostView })),
)

/**
 * 轻量属性区容器：默认属性表零沙箱/零编译器/零 CodeMirror 依赖，
 * 仅在切到「源码」或自定义属性沙箱视图时按需加载重型分包。
 */
export function RecordProperties({ record, schema, collectionPath, writable, children }: FsPropertiesProps) {
  const path = String(collectionPath ?? '').trim()
  const [liveRecord] = useLiveDbRecord(path, record)
  const id = String(record.id ?? '').trim()
  const fallback = recordContentFallback(path)
  const layout = useActiveRecordLayout(path, id, fallback)
  const catalog = useRecordViewCatalog(path, id)
  const listed = catalog.propViews.length ? catalog.propViews : parseRecordSandboxes(liveRecord.propViews)
  const present = catalog.propViewId.trim() || layout.propViewId || DEFAULT_RECORD_PROP_VIEW_ID
  const sandbox = listed.find((item) => item.id === present)
  useEffect(() => {
    if (!path || !id) return
    hydrateRecordViewCatalog(path, id, liveRecord)
    void loadRecordLayouts(path, id, liveRecord.layouts, fallback)
  }, [path, id, liveRecord, fallback])
  const hidden = present === 'hidden'
  const body =
    present === SOURCE_RECORD_PROP_VIEW_ID ? (
      <Suspense fallback={null}>
        <LazyHostSourceEditor
          value={recordPropSourceText(liveRecord, schema)}
          language="json"
          writable={false}
          testId="record-prop-source"
        />
      </Suspense>
    ) : !path || !sandbox ? (
      children
    ) : (
      <RenderBoundary label={sandbox.name || sandbox.file || '属性沙盒'}>
        <Suspense fallback={null}>
          <LazyRecordPropHostView
            record={liveRecord}
            view={sandbox}
            schema={schema}
            collectionPath={path}
            writable={writable !== false}
          />
        </Suspense>
      </RenderBoundary>
    )
  return <SidebarFold open={!hidden}>{body}</SidebarFold>
}
