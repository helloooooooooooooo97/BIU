import type { ComponentType } from 'react'
import { CodeBracketIcon, EyeSlashIcon, TableCellsIcon } from '@heroicons/react/24/outline'
import {
  DEFAULT_RECORD_PROP_VIEW_ID,
  HIDDEN_CONTENT_VIEW_ID,
  SOURCE_RECORD_PROP_VIEW_ID,
} from '@biu/type-file-system/record-views'
import type { useEffectiveRecordDetailViews } from '@biu/core-file-system/view-detail-template'
import { SandboxKindIcon } from '@biu/web-sandbox/kind-icon'
import { tEditor } from '../locales/index.ts'

export type DetailSettingsTab = 'view' | 'columns' | 'filter' | 'sort'

export type EffectiveDetailViews = ReturnType<typeof useEffectiveRecordDetailViews>

export type DetailLayoutItem = EffectiveDetailViews['layouts'][number]

export type DetailContentModeItem = {
  id: string
  label: string
  Icon?: ComponentType<{ className?: string }>
}

export const HIDDEN_MODE: DetailContentModeItem = {
  id: HIDDEN_CONTENT_VIEW_ID,
  get label() {
    return tEditor('view.hidden')
  },
  Icon: EyeSlashIcon,
}

export function propPresentIcon(propViewId: string) {
  if (propViewId === HIDDEN_CONTENT_VIEW_ID) return EyeSlashIcon
  if (propViewId === SOURCE_RECORD_PROP_VIEW_ID) return CodeBracketIcon
  if (propViewId === DEFAULT_RECORD_PROP_VIEW_ID) return TableCellsIcon
  return SandboxKindIcon
}

export async function runSettled(task: () => Promise<unknown>, onSettled: () => void) {
  try {
    await task()
  } catch {
    /* ignore */
  } finally {
    onSettled()
  }
}

export async function runWithMinDuration(task: () => Promise<unknown>, minMs: number, onSettled: () => void) {
  const started = Date.now()
  try {
    await task()
  } finally {
    const wait = Math.max(0, minMs - (Date.now() - started))
    if (wait) await new Promise((resolve) => window.setTimeout(resolve, wait))
    onSettled()
  }
}

export function DetailBarRow({
  label,
  on,
  onToggle,
  switchControl = false,
}: {
  label: string
  on: boolean
  onToggle: () => void
  switchControl?: boolean
}) {
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={on}
      className={`fsdb-checkrow fsdb-tool-row${on ? ' is-on' : ''}${switchControl ? ' is-switch' : ''}`}
      onClick={onToggle}
    >
      <span className="fsdb-checkrow-label">{label}</span>
      {switchControl ? (
        <span className="fsdb-checkrow-right">
          <span className={`fsdb-group-switch${on ? ' is-on' : ''}`} aria-hidden>
            <span className="fsdb-group-switch-thumb" />
          </span>
        </span>
      ) : null}
    </button>
  )
}

export function ExternalViewBadge({
  title,
  label,
  maxWidth,
  testId,
}: {
  title: string
  label: string
  maxWidth: number
  testId?: string
}) {
  return (
    <span
      data-testid={testId}
      title={title}
      style={{
        fontSize: 10,
        padding: '0 5px',
        borderRadius: 4,
        background: 'var(--bg-subtle, rgba(127,127,127,0.14))',
        color: 'var(--text-muted, #9aa0a6)',
        flexShrink: 0,
        maxWidth,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      }}
    >
      {label}
    </span>
  )
}
