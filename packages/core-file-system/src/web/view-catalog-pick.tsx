import { useState, useSyncExternalStore } from 'react'
import { Square2StackIcon } from '@heroicons/react/24/outline'
import { useT } from '@biu/public-i18n/react'
import type { DbRecord } from '@biu/type-file-system'
import { TrashGlyph } from '@biu/web-session-view/trash-glyph'
import { FS_NAMESPACE } from './locales/index.ts'
import {
  canCopyViewCatalogItem,
  copyViewCatalog,
  deleteViewCatalog,
  listViewCatalogOptions,
  selectViewCatalog,
  selectedViewCatalogId,
  subscribeViewCatalog,
} from './view-catalog.ts'
import {
  DbCommand,
  DbCommandEmpty,
  DbCommandInput,
  DbCommandItem,
  DbCommandList,
  ensureDbSearchStyle,
} from '@biu/biu-ui/db-search'
import { ViewCatalogGlyph } from './view-catalog-glyph.tsx'

export function ViewCatalogPickPanel({
  record,
  fieldKey,
  collectionPath,
  onPicked,
}: {
  record: DbRecord
  fieldKey: string
  collectionPath: string
  onPicked?: () => void
}) {
  const t = useT(FS_NAMESPACE)
  const catalogKey = useSyncExternalStore(
    (fn) => subscribeViewCatalog(collectionPath, fn),
    () =>
      `${selectedViewCatalogId(collectionPath, record, fieldKey)}\0${listViewCatalogOptions(collectionPath, record, fieldKey)
        .map((item) => `${item.id}:${item.name}`)
        .join('|')}`,
  )
  const [query, setQuery] = useState('')
  const options = catalogKey !== null ? listViewCatalogOptions(collectionPath, record, fieldKey) : []
  const selected = catalogKey !== null ? selectedViewCatalogId(collectionPath, record, fieldKey) : ''
  const q = query.trim().toLowerCase()
  const available = options.filter(
    (item) => !q || item.name.toLowerCase().includes(q) || item.id.toLowerCase().includes(q),
  )
  ensureDbSearchStyle()
  return (
    <DbCommand
      className="fsdb-viewcat-pick"
      label={t('view.catalog.searchLabel')}
      defaultValue={selected || undefined}
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter') {
          event.stopPropagation()
        }
      }}
    >
      <label className="db-search-field">
        <DbCommandInput
          value={query}
          autoFocus
          placeholder={t('view.catalog.searchLabel')}
          aria-label={t('view.catalog.searchLabel')}
          onValueChange={setQuery}
        />
      </label>
      <DbCommandList className="fsdb-viewcat-pick-list" label={t('view.catalog.listLabel')}>
        {!available.length ? (
          <DbCommandEmpty>
            <div className="db-search-empty">{t('flyout.empty')}</div>
          </DbCommandEmpty>
        ) : null}
        {available.map((item) => {
          const canCopy = canCopyViewCatalogItem(fieldKey, item)
          const canDelete = !item.builtin
          const pickItem = () => {
            selectViewCatalog(collectionPath, record, fieldKey, item.id)
            onPicked?.()
          }
          return (
            <DbCommandItem
              key={item.id}
              value={item.id}
              className={`fsdb-viewcat-pick-row${item.id === selected ? ' is-active' : ''}`}
              style={{ display: 'flex', flexDirection: 'row', flexWrap: 'nowrap', alignItems: 'center', width: '100%' }}
              onSelect={pickItem}
            >
              <button
                type="button"
                role="menuitemradio"
                aria-checked={item.id === selected}
                className="fsdb-viewcat-pick-main"
                style={{
                  display: 'flex',
                  flexDirection: 'row',
                  flexWrap: 'nowrap',
                  alignItems: 'center',
                  gap: 8,
                  flex: 1,
                  minWidth: 0,
                }}
                onClick={(event) => {
                  event.stopPropagation()
                  pickItem()
                }}
              >
                <ViewCatalogGlyph icon={item.icon} Icon={item.Icon} className="fsdb-viewcat-pick-ico" />
                <span className="fsdb-viewcat-pick-name">{item.name}</span>
              </button>
              {canCopy || canDelete ? (
                <span className="fsdb-viewcat-pick-actions" style={{ display: 'inline-flex', flexShrink: 0, marginLeft: 'auto' }}>
                  {canCopy ? (
                    <button
                      type="button"
                      className="tasks-viewdd-act"
                      title={t('view.catalog.copyTitle')}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        copyViewCatalog(collectionPath, record, fieldKey, item.id)
                      }}
                    >
                      <Square2StackIcon aria-hidden className="size-[14px]" />
                    </button>
                  ) : null}
                  {canDelete ? (
                    <button
                      type="button"
                      className="tasks-viewdd-act is-danger"
                      title={t('view.catalog.deleteTitle')}
                      aria-label={t('view.catalog.deleteAria', { name: item.name })}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        deleteViewCatalog(collectionPath, record, fieldKey, item.id)
                      }}
                    >
                      <TrashGlyph aria-hidden className="size-[14px]" />
                    </button>
                  ) : null}
                </span>
              ) : null}
            </DbCommandItem>
          )
        })}
      </DbCommandList>
    </DbCommand>
  )
}
