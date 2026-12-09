import { useState } from 'react'
import { useT } from '@biu/public-i18n/react'
import type { DbRecord, FieldSpec } from '@biu/type-file-system'
import { CellDateTime } from '@biu/biu-ui/db-ui'
import { CellPop, cellUsesPop } from './cell-pop.tsx'
import { CellPopDraft } from './cell-pop-draft.tsx'
import { ActionCell, BoolCell, DefaultCell } from './fsdb-cells.tsx'
import { adaptTagFieldValue, fieldHasValue, isRecordLinkField, resolveFieldType } from './fields.ts'
import { FS_NAMESPACE } from './locales/index.ts'
import { isViewCatalogField } from './view-catalog.ts'

const POP_HOST_IGNORE = '.fsdb-ref-chip, .biu-tag-wrap, .fsdb-boolbtn, .fsdb-thumb-btn, .fsdb-thumb, .biu-image, .fsdb-file-tools, .fsdb-action-btn, .db-datetime, .biu-calendar'

export function FieldValuePop({
  record,
  fieldKey,
  field,
  value,
  collectionPath,
  options = [],
  getOptions,
  records,
  labelField,
  onSubmit,
}: {
  record: DbRecord
  fieldKey: string
  field: FieldSpec
  value: unknown
  collectionPath: string
  options?: string[]
  getOptions?: () => string[]
  records?: DbRecord[]
  labelField?: string
  onSubmit: (raw: unknown) => void
}) {
  const t = useT(FS_NAMESPACE)
  const [hostEl, setHostEl] = useState<HTMLSpanElement | null>(null)
  const [open, setOpen] = useState(false)
  const draftOptions = open ? (options.length ? options : getOptions?.() ?? []) : options
  const kind = resolveFieldType(field)
  if (kind === 'action') {
    return <ActionCell field={field} fieldKey={fieldKey} />
  }
  const adapted = adaptTagFieldValue(field, value)
  if (kind === 'boolean') {
    if (adapted.incompatible) {
      return (
        <span className="fsdb-compat-inline">
          <DefaultCell field={field} fieldKey={fieldKey} record={record} collectionPath={collectionPath} value={value} />
          {field.writable ? <BoolCell on={false} writable onToggle={() => onSubmit(true)} /> : null}
        </span>
      )
    }
    const on = adapted.value === true || adapted.value === 'true'
    if (!field.writable) return <BoolCell on={on} />
    return <BoolCell on={on} writable onToggle={() => onSubmit(!on)} />
  }
  if (kind === 'datetime') {
    if (adapted.incompatible) {
      return (
        <span className="fsdb-compat-inline">
          <DefaultCell field={field} fieldKey={fieldKey} record={record} collectionPath={collectionPath} value={value} />
          {field.writable ? (
            <CellDateTime
              value={null}
              empty={t('field.reset')}
              writable
              onChange={(next) => {
                if (field.writable) onSubmit(next)
              }}
            />
          ) : null}
        </span>
      )
    }
    return (
      <CellDateTime
        value={adapted.value}
        empty={t('field.empty')}
        writable={Boolean(field.writable)}
        onChange={(next) => {
          if (field.writable) onSubmit(next)
        }}
      />
    )
  }
  const display =
    adapted.incompatible || fieldHasValue(field, adapted.value) || isViewCatalogField(fieldKey) ? (
    <DefaultCell
      field={field}
      fieldKey={fieldKey}
      record={record}
      records={records}
      collectionPath={collectionPath}
      labelField={labelField}
      value={value}
      onChange={field.writable && (kind === 'attachment' || kind === 'document') ? onSubmit : undefined}
    />
  ) : (
    <span className="fsdb-pop-empty">{t('field.empty')}</span>
  )
  if (!cellUsesPop(kind, field.writable)) return display
  return (
    <>
      <span
        ref={setHostEl}
        className="fsdb-pop-host"
        onClick={(event) => {
          if ((event.target as HTMLElement).closest(POP_HOST_IGNORE)) return
          setOpen(true)
        }}
      >
        {display}
      </span>
      {open ? (
        <CellPop
          open
          anchor={hostEl}
          className={`is-${kind}${isRecordLinkField(field, fieldKey) ? ' is-record-link' : ''}${isViewCatalogField(fieldKey) ? ' is-select is-view-catalog' : ''}`}
          onClose={() => setOpen(false)}
        >
          <CellPopDraft
            record={record}
            fieldKey={fieldKey}
            field={field}
            initial={value}
            options={draftOptions}
            collectionPath={collectionPath}
            seed={records}
            labelField={labelField}
            onClose={() => setOpen(false)}
            onSubmit={onSubmit}
          />
        </CellPop>
      ) : null}
    </>
  )
}
