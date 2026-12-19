import { useEffect, useMemo, type MouseEvent } from 'react'
import { useT } from '@biu/public-i18n/react'
import { onAppEvent } from '@biu/web-client/app-events'
import {
  ensureShellAccountStore,
  refreshShellAccountStore,
  useShellAccountStore,
} from '@biu/web-app-shell/account-api'
import { ChatCount } from '@biu/biu-ui/chat-count'
import { LockClosedIcon, UserGroupIcon, UserIcon, UsersIcon } from '@heroicons/react/24/outline'
import type { CollectionInfo } from '@biu/type-file-system'
import { collectionNoun } from '../../catalog-views.ts'
import { WORKSPACE_MEMBERS_COLLECTION_PATH, normalizeCollectionPath } from '../../paths.ts'
import { useViewerIdentity } from '../authz-api.ts'
import { paintCollectionViews } from '../collection-nav.ts'
import { sortDataCollections } from '../database-path.ts'
import { FS_NAMESPACE } from '../locales/index.ts'
import { TableGlyph } from '../nav-glyphs.tsx'
import { canDeleteSavedView, canRemoveCollectionView, type SavedView } from '../saved-view.ts'
import { loadActiveViewId } from '../view-storage.ts'
import type { CloudCreatorContext } from './preview-cache.ts'

export function SectionHead({
  label,
  count,
  open,
  onToggle,
  title,
  testId,
}: {
  label: string
  count: number
  open?: boolean
  onToggle?: () => void
  title?: string
  testId?: string
}) {
  return (
    <div className="sidebar-section-head min-w-0">
      <div className="flex min-h-8 min-w-0 flex-1 items-center">
        {onToggle ? (
          <button
            type="button"
            className="flex h-full min-w-0 flex-1 items-center gap-2 text-left text-[12px] font-bold tracking-wider"
            aria-expanded={open}
            title={title}
            data-testid={testId}
            onClick={onToggle}
          >
            <span className="min-w-0 flex-1 truncate tracking-normal">{label}</span>
          </button>
        ) : (
          <span
            className="flex h-full min-w-0 flex-1 items-center gap-2 text-left text-[12px] font-bold tracking-wider"
            title={title}
          >
            <span className="min-w-0 flex-1 truncate tracking-normal">{label}</span>
          </span>
        )}
      </div>
      <ChatCount count={count} />
    </div>
  )
}

export function DataIconRail({
  tables,
  collectionPath,
  onOpenTable,
}: {
  tables: CollectionInfo[]
  collectionPath: string
  onOpenTable?: (path: string, viewId?: string) => void
}) {
  const t = useT(FS_NAMESPACE)
  const visible = useMemo(() => {
    const shown = tables.filter((table) => table.view?.sidebar !== false)
    const { user, public: publicTables, system } = sortDataCollections(shown)
    return [...user, ...publicTables, ...system]
  }, [tables])
  return (
    <nav className="fsdb-icon-rail" aria-label={t('browser.data')} data-testid="data-icon-rail">
      {visible.map((table) => {
        const name = collectionNoun(table)
        const active = table.path === collectionPath
        return (
          <button
            key={table.path}
            type="button"
            className={`fsdb-icon-rail-btn${active ? ' is-active' : ''}`}
            title={name}
            aria-label={name}
            data-dock-tip={name}
            data-dock-tip-at="e"
            aria-current={active ? 'page' : undefined}
            onClick={() => {
              const listed = paintCollectionViews(table.path, tables)
              onOpenTable?.(table.path, loadActiveViewId(table.path, listed) ?? listed[0]?.id)
            }}
          >
            <TableGlyph icon={table.view?.icon} />
          </button>
        )
      })}
    </nav>
  )
}

/** 高亮行的留白、计数和图标使用标题按钮的操作；独立按钮仍处理自己的点击。 */
export function onSidebarRowClick(event: MouseEvent<HTMLElement>) {
  const hit = event.target
  if (event.defaultPrevented || !(hit instanceof Element) || !event.currentTarget.contains(hit)) return
  if (hit.closest('button, a, input, textarea, select, [contenteditable], [role="button"], [role="menuitem"]')) return
  event.currentTarget.querySelector<HTMLButtonElement>('button.min-w-0.flex-1')?.click()
}

export function useCloudCreatorContext(): CloudCreatorContext {
  const viewer = useViewerIdentity()
  const workspaces = useShellAccountStore((s) => s.workspaces)
  const activeWorkspaceId = useShellAccountStore((s) => s.activeWorkspaceId)
  const meOnline = useShellAccountStore((s) => s.me?.online === true)

  useEffect(() => {
    void ensureShellAccountStore()
    return onAppEvent('biu:account-token', () => {
      void refreshShellAccountStore({ fresh: true })
    })
  }, [])

  const current = workspaces.find((w) => w.id === activeWorkspaceId)
  return {
    isCloud: viewer.hostOnline || meOnline || current?.location === 'cloud',
    myAccountId: viewer.accountId,
  }
}

export function makeViewRowDelete(
  path: string,
  view: SavedView,
  listed: SavedView[],
  onDeleteView: (view: SavedView, path?: string) => void,
): (() => void) | undefined {
  if (view.ephemeral || !canDeleteSavedView(view) || !canRemoveCollectionView(listed, view)) return undefined
  return () => onDeleteView(view, path)
}

export function ViewStatusIcons({
  view,
  tablePath,
  isCloudSpace,
  myAccountId,
  membersById,
}: {
  view: SavedView
  tablePath: string
  isCloudSpace: boolean
  myAccountId: string
  membersById: ReadonlyMap<string, { name?: string }>
}) {
  const t = useT(FS_NAMESPACE)
  if (!isCloudSpace && !view.locked) return null
  const scope = view.shareScope ?? 'workspace'
  const isMembersCol = normalizeCollectionPath(tablePath) === WORKSPACE_MEMBERS_COLLECTION_PATH
  const creatorId = view.createdBy?.trim()
  const sharedByOther = Boolean(scope === 'shared' && creatorId && myAccountId && creatorId !== myAccountId)
  const creatorName = sharedByOther ? (membersById.get(creatorId!)?.name || creatorId!.slice(0, 8)) : ''
  const baseTip =
    scope === 'personal'
      ? t('sidebar.viewPersonalTip')
      : scope === 'shared'
        ? sharedByOther
          ? t('sidebar.viewSharedByTip', { name: creatorName })
          : t('sidebar.viewSharedTip')
        : t('sidebar.viewWorkspaceTip')
  const lockTip = view.locked
    ? isMembersCol
      ? t('sidebar.viewLockedMembersSuffix')
      : t('sidebar.viewLockedSuffix')
    : ''
  const fullTip = `${baseTip}${lockTip}`
  const ScopeIcon = scope === 'personal' ? UserIcon : scope === 'shared' ? UsersIcon : UserGroupIcon
  return (
    <span
      className="sidebar-view-status inline-flex shrink-0 items-center text-(--biu-color-text-muted)"
      data-testid="sidebar-view-status"
      data-scope={scope}
      data-locked={view.locked ? '1' : '0'}
      title={fullTip}
      aria-label={fullTip}
    >
      {view.locked ? (
        <span className="inline-grid size-6 shrink-0 place-items-center" aria-hidden>
          <LockClosedIcon aria-hidden className="size-4 shrink-0" />
        </span>
      ) : null}
      {isCloudSpace ? (
        <span className="inline-grid size-6 shrink-0 place-items-center" aria-hidden>
          <ScopeIcon aria-hidden className="size-4 shrink-0" />
        </span>
      ) : null}
    </span>
  )
}
