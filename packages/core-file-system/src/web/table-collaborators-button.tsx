import { useMemo, useState } from 'react'
import { useT } from '@biu/public-i18n/react'
import { ShieldCheckIcon } from '@heroicons/react/24/outline'
import { DATA_COLLECTION_PATH, isIndexCollection, WORKSPACE_MEMBERS_COLLECTION_PATH } from '../paths.ts'
import { BatchShareDialog } from './batch-share-dialog.tsx'
import type { SavedView } from './saved-view.ts'
import { FS_NAMESPACE } from './locales/index.ts'

export function TableCollaboratorsButton({
  collectionPath,
  activeView,
  localOnly,
}: {
  collectionPath: string
  activeView?: SavedView
  viewerAccountId?: string
  localOnly?: boolean
}) {
  const t = useT(FS_NAMESPACE)
  const [open, setOpen] = useState(false)

  const disabledCollection =
    !collectionPath ||
    collectionPath === '/' ||
    collectionPath === DATA_COLLECTION_PATH ||
    collectionPath === WORKSPACE_MEMBERS_COLLECTION_PATH ||
    isIndexCollection(collectionPath)

  const viewFilter = useMemo(() => {
    if (!activeView) return undefined
    const out: Record<string, unknown> = {}
    if (activeView.filters && typeof activeView.filters === 'object') {
      Object.assign(out, activeView.filters)
    }
    if (activeView.filterTree) {
      out.$tree = activeView.filterTree
    }
    return Object.keys(out).length ? out : undefined
  }, [activeView])

  if (localOnly || disabledCollection) return null

  return (
    <>
      <button
        type="button"
        className="tasks-refresh tasks-rbar-btn fsdb-collab-btn"
        data-testid="fsdb-table-collaborators-btn"
        aria-label={t('toolbar.batchPermissions')}
        title={t('toolbar.batchPermissionsAllTip')}
        onClick={() => setOpen(true)}
      >
        <ShieldCheckIcon aria-hidden className="size-[15px]" />
      </button>
      <BatchShareDialog
        open={open}
        target={{
          collectionPath,
          viewId: activeView?.id,
          viewName: activeView?.name,
          filter: viewFilter,
          q: activeView?.query || undefined,
        }}
        onClose={() => setOpen(false)}
      />
    </>
  )
}
