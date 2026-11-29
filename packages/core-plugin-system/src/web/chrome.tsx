import { ActivationScopeCell } from '@biu/biu-ui/activation-scope-cell'
import type { DbRecord } from '@biu/type-file-system'
import type { CollectionChrome, FsCellProps } from '@biu/type-file-system/ui'

function PluginTitle({ record, label }: { record: DbRecord; label: string }) {
  const enabled =
    record.running === true ||
    record.running === 'true' ||
    record.enabled === true ||
    record.enabled === 'true'
  return (
    <span className="inline-flex min-w-0 items-center" data-plugin-enabled={enabled ? '' : undefined}>
      <span className="truncate font-medium">{label}</span>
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

export const pluginsChrome: CollectionChrome = {
  Title: PluginTitle,
  cells: {
    activationScope: PluginActivationCell,
  },
}
