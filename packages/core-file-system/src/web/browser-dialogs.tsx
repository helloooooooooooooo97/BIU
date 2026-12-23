import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useLocale, useT } from '@biu/public-i18n/react'
import { FS_NAMESPACE } from './locales/index.ts'
import { localizeBuiltinActionLabel, localizeBuiltinFieldLabel } from '../shared/locales/index.ts'
import { CheckIcon, ChevronDownIcon, TagIcon } from '@heroicons/react/16/solid'
import { useFloatingPosition } from '@biu/biu-ui/floating-position'
import { HeadlessDismiss } from '@biu/biu-ui/headless-dismiss'
import { OVERLAY_Z, overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import type { CollectionActionInfo, DbRecord, FieldSpec } from '@biu/type-file-system'
import { AppDialog, CheckRow } from './controls.tsx'
import { TRASH_COLLECTION_PATH } from './database-path.ts'
import { tagChipLabel } from './tag-chip-helpers.tsx'
import { loadTags } from './tag-catalog.ts'

export type BrowserDialogState =
  | { kind: 'action'; row: DbRecord; action: CollectionActionInfo }
  | { kind: 'alert'; title: string; body: string }
  | { kind: 'delete-record'; row: DbRecord }
  | { kind: 'delete-records'; ids: string[] }
  | { kind: 'bulk-edit'; ids: string[] }
  | { kind: 'bulk-tag'; ids: string[] }
  | {
      kind: 'release-member-view'
      viewName: string
      action: 'unlock' | 'delete'
      grantCount: number
      resolve: (mode: 'freeze' | 'revoke' | null) => void
    }
  | {
      kind: 'detach-automation-view'
      viewName: string
      automations: Array<{ id: string; name: string }>
      resolve: (mode: 'snapshot' | 'pause' | null) => void
    }
  | null

function BulkFieldSelect({
  value,
  fields,
  onChange,
}: {
  value: string
  fields: Array<{ key: string; field: FieldSpec }>
  onChange: (next: string) => void
}) {
  const locale = useLocale()
  const t = useT(FS_NAMESPACE)
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const [triggerEl, setTriggerEl] = useState<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const current = fields.find((item) => item.key === value) ?? fields[0]
  const pos = useFloatingPosition(open ? triggerEl : null, menuRef, {
    enabled: open,
    placement: 'bottom-start',
    offset: 4,
    fallbackWidth: 220,
    fallbackHeight: Math.min(fields.length * 36 + 10, 260),
  })
  const setTriggerNode = (node: HTMLButtonElement | null) => {
    triggerRef.current = node
    setTriggerEl(node)
  }
  const portalRoot = typeof document !== 'undefined' ? overlayPortalRoot() : null
  return (
    <>
      <button
        ref={setTriggerNode}
        type="button"
        className={`fsdb-share-select-trigger${open ? ' is-open' : ''}`}
        aria-label={t('dialog.selectField')}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span>{current ? localizeBuiltinFieldLabel(current.key, current.field.label, locale) : t('dialog.selectField')}</span>
        <ChevronDownIcon aria-hidden className="fsdb-share-select-chevron size-3.5" />
      </button>
      {open && portalRoot
        ? createPortal(
            <HeadlessDismiss onDismiss={() => setOpen(false)} insideRef={triggerRef}>
              <div
                ref={menuRef}
                className="fsdb-share-select-menu"
                role="listbox"
                aria-label={t('dialog.selectField')}
                style={{
                  position: 'fixed',
                  top: pos.top,
                  left: pos.left,
                  minWidth: Math.max(200, pos.anchorWidth),
                  maxHeight: pos.maxHeight,
                  zIndex: overlayZ(OVERLAY_Z.menu),
                }}
              >
                {fields.map((item) => {
                  const selected = item.key === value
                  return (
                    <button
                      key={item.key}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`fsdb-share-select-option${selected ? ' is-selected' : ''}`}
                      onClick={() => {
                        onChange(item.key)
                        setOpen(false)
                      }}
                    >
                      <span className="fsdb-share-select-option-copy">
                        <strong>{localizeBuiltinFieldLabel(item.key, item.field.label, locale)}</strong>
                      </span>
                      {selected ? <CheckIcon aria-hidden className="fsdb-share-select-check size-3.5" /> : null}
                    </button>
                  )
                })}
              </div>
            </HeadlessDismiss>,
            portalRoot,
          )
        : null}
    </>
  )
}

function ReleaseMemberViewDialog({
  viewName,
  action,
  grantCount,
  onDone,
}: {
  viewName: string
  action: 'unlock' | 'delete'
  grantCount: number
  onDone: (mode: 'freeze' | 'revoke' | null) => void
}) {
  const t = useT(FS_NAMESPACE)
  const [mode, setMode] = useState<'freeze' | 'revoke'>('freeze')
  const verb = action === 'delete' ? t('browser.delete') : t('browser.unlock')
  return (
    <AppDialog
      title={t('dialog.releaseMemberViewTitle', { verb })}
      confirm={mode === 'freeze' ? t('dialog.releaseMemberViewFreezeConfirm', { verb }) : t('dialog.releaseMemberViewRevokeConfirm', { verb })}
      danger={mode === 'revoke' || action === 'delete'}
      onCancel={() => onDone(null)}
      onConfirm={() => onDone(mode)}
      body={
        <>
          <p>{t('dialog.releaseMemberViewDesc', { viewName, count: grantCount })}</p>
          <div className="fsdb-release-choices" role="radiogroup" aria-label={t('dialog.releaseMemberViewChoicesLabel')}>
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'freeze'}
              className={`fsdb-release-choice${mode === 'freeze' ? ' is-on' : ''}`}
              onClick={() => setMode('freeze')}
            >
              <strong>{t('dialog.releaseMemberViewFreezeTitle')}</strong>
              <span>{t('dialog.releaseMemberViewFreezeDesc', { count: grantCount, verb })}</span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'revoke'}
              className={`fsdb-release-choice${mode === 'revoke' ? ' is-on' : ''}`}
              onClick={() => setMode('revoke')}
            >
              <strong>{t('dialog.releaseMemberViewRevokeTitle')}</strong>
              <span>{t('dialog.releaseMemberViewRevokeDesc', { count: grantCount, verb })}</span>
            </button>
          </div>
        </>
      }
    />
  )
}

function DetachAutomationViewDialog({
  viewName,
  automations,
  onDone,
}: {
  viewName: string
  automations: Array<{ id: string; name: string }>
  onDone: (mode: 'snapshot' | 'pause' | null) => void
}) {
  const t = useT(FS_NAMESPACE)
  const [mode, setMode] = useState<'snapshot' | 'pause'>('snapshot')
  const names = automations.map((a) => a.name).join('、') || '-'
  return (
    <AppDialog
      title={t('automation.viewRef.deleteTitle')}
      confirm={
        mode === 'snapshot' ? t('automation.viewRef.deleteSnapshot') : t('automation.viewRef.deletePause')
      }
      danger={mode === 'pause'}
      onCancel={() => onDone(null)}
      onConfirm={() => onDone(mode)}
      body={
        <>
          <p>{t('automation.viewRef.deleteBody', { viewName, count: automations.length || 1, names })}</p>
          <div className="fsdb-release-choices" role="radiogroup">
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'snapshot'}
              className={`fsdb-release-choice${mode === 'snapshot' ? ' is-on' : ''}`}
              onClick={() => setMode('snapshot')}
            >
              <strong>{t('automation.viewRef.deleteSnapshot')}</strong>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'pause'}
              className={`fsdb-release-choice${mode === 'pause' ? ' is-on' : ''}`}
              onClick={() => setMode('pause')}
            >
              <strong>{t('automation.viewRef.deletePause')}</strong>
            </button>
          </div>
        </>
      }
    />
  )
}

export function BrowserDialogs({
  dlg,
  setDlg,
  collectionPath,
  labelOf,
  bulkFields,
  bulkEditKey,
  setBulkEditKey,
  bulkEditRaw,
  setBulkEditRaw,
  bulkTagIds,
  setBulkTagIds,
  onDeleteRecord,
  onDeleteRecords,
  onBulkEdit,
  onBulkTag,
  onExecuteAction,
}: {
  dlg: BrowserDialogState
  setDlg: (next: BrowserDialogState) => void
  collectionPath: string
  labelOf: (row: DbRecord) => string
  bulkFields: Array<{ key: string; field: FieldSpec }>
  bulkEditKey: string
  setBulkEditKey: (next: string) => void
  bulkEditRaw: string
  setBulkEditRaw: (next: string) => void
  bulkTagIds: string[]
  setBulkTagIds: (updater: (prev: string[]) => string[]) => void
  onDeleteRecord: (row: DbRecord) => void
  onDeleteRecords: (ids: string[]) => void
  onBulkEdit: (ids: string[], key: string, raw: string) => void
  onBulkTag: (ids: string[], tags: string[]) => void
  onExecuteAction: (row: DbRecord, action: CollectionActionInfo) => void
}) {
  const t = useT(FS_NAMESPACE)
  if (!dlg) return null
  if (dlg.kind === 'delete-record') {
    return (
      <AppDialog
        title={t('dialog.deleteRecordTitle')}
        confirm={t('browser.delete')}
        danger
        onCancel={() => setDlg(null)}
        onConfirm={() => {
          const { row } = dlg
          setDlg(null)
          onDeleteRecord(row)
        }}
        body={<p>{t('dialog.deleteRecordBody', { title: labelOf(dlg.row) })}</p>}
      />
    )
  }
  if (dlg.kind === 'delete-records') {
    return (
      <AppDialog
        title={t('dialog.deleteRecordTitle')}
        confirm={t('browser.delete')}
        danger
        onCancel={() => setDlg(null)}
        onConfirm={() => {
          const { ids } = dlg
          setDlg(null)
          onDeleteRecords(ids)
        }}
        body={
          <p>
            {collectionPath === TRASH_COLLECTION_PATH
              ? t('dialog.deleteRecordsPermanentBody', { count: dlg.ids.length })
              : t('dialog.deleteRecordsTrashBody', { count: dlg.ids.length })}
          </p>
        }
      />
    )
  }
  if (dlg.kind === 'bulk-edit') {
    return (
      <AppDialog
        title={t('dialog.bulkEditTitle', { count: dlg.ids.length })}
        confirm={t('dialog.bulkEditConfirm')}
        disabled={!bulkEditKey}
        onCancel={() => setDlg(null)}
        onConfirm={() => {
          const { ids } = dlg
          const key = bulkEditKey
          const raw = bulkEditRaw
          setDlg(null)
          onBulkEdit(ids, key, raw)
        }}
        body={
          <div className="fsdb-bulk-form">
            <label className="fsdb-bulk-label">
              {t('dialog.field')}
              <BulkFieldSelect value={bulkEditKey} fields={bulkFields} onChange={setBulkEditKey} />
            </label>
            <label className="fsdb-bulk-label">
              {t('dialog.value')}
              <input
                className="fsdb-dlg-input"
                value={bulkEditRaw}
                placeholder={t('dialog.bulkEditPlaceholder')}
                onChange={(event) => setBulkEditRaw(event.target.value)}
              />
            </label>
          </div>
        }
      />
    )
  }
  if (dlg.kind === 'bulk-tag') {
    const tags = loadTags()
    return (
      <AppDialog
        title={t('dialog.bulkTagTitle', { count: dlg.ids.length })}
        confirm={t('dialog.bulkTagConfirm')}
        disabled={!bulkTagIds.length}
        onCancel={() => setDlg(null)}
        onConfirm={() => {
          const { ids } = dlg
          const selectedTags = bulkTagIds
          setDlg(null)
          onBulkTag(ids, selectedTags)
        }}
        body={
          tags.length ? (
            <div className="fsdb-bulk-form">
              {tags.map((pack) => {
                const on = bulkTagIds.includes(pack.id)
                return (
                  <CheckRow
                    key={pack.id}
                    label={tagChipLabel(pack)}
                    icon={<TagIcon aria-hidden className="size-[14px]" />}
                    on={on}
                    onToggle={() =>
                      setBulkTagIds((prev) => (on ? prev.filter((id) => id !== pack.id) : [...prev, pack.id]))
                    }
                  />
                )
              })}
            </div>
          ) : (
            <p>{t('dialog.bulkTagEmpty')}</p>
          )
        }
      />
    )
  }
  if (dlg.kind === 'action') {
    const actionLabel = localizeBuiltinActionLabel(dlg.action.id, dlg.action.label)
    return (
      <AppDialog
        title={actionLabel}
        confirm={actionLabel}
        danger={dlg.action.tone === 'danger'}
        onCancel={() => setDlg(null)}
        onConfirm={() => {
          const { row, action } = dlg
          setDlg(null)
          onExecuteAction(row, action)
        }}
        body={<p>{dlg.action.confirm}</p>}
      />
    )
  }
  if (dlg.kind === 'alert') {
    return (
      <AppDialog
        title={dlg.title}
        confirm={t('browser.gotIt')}
        hideCancel
        onCancel={() => setDlg(null)}
        onConfirm={() => setDlg(null)}
        body={<p>{dlg.body}</p>}
      />
    )
  }
  if (dlg.kind === 'release-member-view') {
    return (
      <ReleaseMemberViewDialog
        viewName={dlg.viewName}
        action={dlg.action}
        grantCount={dlg.grantCount}
        onDone={(mode) => {
          const done = dlg.resolve
          setDlg(null)
          done(mode)
        }}
      />
    )
  }
  if (dlg.kind === 'detach-automation-view') {
    return (
      <DetachAutomationViewDialog
        viewName={dlg.viewName}
        automations={dlg.automations}
        onDone={(mode) => {
          const done = dlg.resolve
          setDlg(null)
          done(mode)
        }}
      />
    )
  }
  return null
}
