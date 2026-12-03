import type { CSSProperties } from 'react'
import { ArrowTopRightOnSquareIcon } from '@heroicons/react/16/solid'
import { ActivationScopeCell } from '@biu/biu-ui/activation-scope-cell'
import { actionTone } from '@biu/biu-ui/tag-chip'
import type { DbRecord } from '@biu/type-file-system'
import type { CollectionChrome, FsActionProps, FsCellProps } from '@biu/type-file-system/ui'
import { isTabPluginRow, requestOpenPluginTab } from './page-block-plugin.ts'
import { PluginVersionCell } from './plugin-version-cell.tsx'

function PluginTitle({ record, label }: { record: DbRecord; label: string }) {
  const enabled =
    record.running === true ||
    record.running === 'true' ||
    record.enabled === true ||
    record.enabled === 'true'
  const detached = record.detached === true || record.detached === 'true'
  const publicPlugin = (record.publicPlugin === true || record.publicPlugin === 'true') && record.builtin !== true
  const takedown = record.takedown === true || record.takedown === 'true'
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5" data-plugin-enabled={enabled ? '' : undefined}>
      <span className="truncate font-medium">{label}</span>
      {publicPlugin ? (
        <span
          style={{
            fontSize: 10.5,
            padding: '0 5px',
            borderRadius: 999,
            border: 'var(--biu-stroke-width) solid var(--biu-color-emphasis-border)',
            background: 'var(--biu-color-emphasis-muted)',
            color: 'var(--biu-color-emphasis)',
            flexShrink: 0,
          }}
        >
          公共
        </span>
      ) : null}
      {detached ? (
        <span
          style={{
            fontSize: 10.5,
            padding: '0 5px',
            borderRadius: 999,
            border: 'var(--biu-stroke-width) dashed var(--biu-color-border)',
            color: 'var(--biu-color-text-subtle)',
            flexShrink: 0,
          }}
        >
          独立快照
        </span>
      ) : null}
      {takedown ? (
        <span
          style={{
            fontSize: 10.5,
            padding: '0 5px',
            borderRadius: 999,
            border: 'var(--biu-stroke-width) solid var(--biu-color-danger)',
            color: 'var(--biu-color-danger)',
            flexShrink: 0,
          }}
        >
          已下架
        </span>
      ) : null}
    </span>
  )
}

function PluginActivationCell({ value, record }: FsCellProps) {
  const installed = record?.installed === true || record?.installed === 'true'
  if (!installed) {
    return <span style={{ color: 'var(--biu-color-text-subtle)', fontSize: 12 }}>未安装</span>
  }
  return (
    <ActivationScopeCell
      kind="plugin"
      resourceId={String(record?.id ?? '')}
      summary={String(value ?? '')}
    />
  )
}

function PluginActivationAction({ action, record, busy, renderDefault }: FsActionProps) {
  const installed = record?.installed === true || record?.installed === 'true'
  if ((action.id === 'start' || action.id === 'stop') && installed) {
    const canOpenTab =
      action.id === 'stop' &&
      record != null &&
      isTabPluginRow(record as Record<string, unknown>)
    return (
      <>
        {canOpenTab ? (
          <button
            type="button"
            className="fsdb-action-btn"
            style={{ '--biu-tag': actionTone('start') } as CSSProperties}
            disabled={busy}
            data-testid={`plugin-open-tab-${String(record.id ?? '')}`}
            onClick={(event) => {
              event.stopPropagation()
              requestOpenPluginTab(String(record.id ?? ''))
            }}
          >
            <ArrowTopRightOnSquareIcon aria-hidden className="size-[14px]" />
            <span>打开</span>
          </button>
        ) : null}
        <span className="fsdb-action-split">
          {renderDefault?.()}
          <ActivationScopeCell
            kind="plugin"
            resourceId={String(record?.id ?? '')}
            summary={String(record?.activationScope ?? '')}
            disabled={busy}
            variant="shield"
            tone={actionTone(action.id, action.tone)}
            align="start"
          />
        </span>
      </>
    )
  }
  return renderDefault?.() ?? null
}

function PluginEmptyActions({ record }: { record: DbRecord; place: 'row' | 'detail' }) {
  const installed = record.installed === true || record.installed === 'true'
  if (installed) return null
  const isBuiltin = record.builtin === true || record.builtin === 'true'
  return (
    <span
      data-testid="plugin-uninstalled-hint"
      style={{
        fontSize: 12,
        color: 'var(--biu-color-text-subtle)',
        whiteSpace: 'nowrap',
      }}
    >
      {isBuiltin ? '未安装（需超管安装）' : '未安装'}
    </span>
  )
}

export const pluginsChrome: CollectionChrome = {
  Title: PluginTitle,
  Action: PluginActivationAction,
  EmptyActions: PluginEmptyActions,
  cells: {
    activationScope: PluginActivationCell,
    codeVersion: PluginVersionCell,
  },
}
