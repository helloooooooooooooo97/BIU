import { useState } from 'react'
import { useT } from '@biu/public-i18n/react'
import { HeadlessPopover } from '@biu/biu-ui/headless-popover'
import type { FsCellProps } from '@biu/type-file-system/ui'
import { PLUGINS_I18N_NS } from './locales/index.ts'
import { ensurePluginVersionStyle, PluginVersionsPanel } from './plugin-versions-tab.tsx'

export function PluginVersionCell({ value, record }: FsCellProps) {
  const t = useT(PLUGINS_I18N_NS)
  ensurePluginVersionStyle()
  const pluginId = String(record?.id ?? '').trim()
  const codeVersion = String(value ?? record?.codeVersion ?? '').trim()
  const versionLabel = String(record?.versionLabel ?? '').trim()
  const latestVersion = String(record?.latestVersion ?? '').trim()
  const latestLabel = String(record?.latestVersionLabel ?? '').trim()
  const isDetached = record?.detached === true || record?.detached === 'true'
  const isBuiltin = record?.builtin === true || record?.builtin === 'true'
  const isTakedown = record?.takedown === true || record?.takedown === 'true'
  const isSandbox = record?.sandbox === true || record?.sandbox === 'true'
  const hasUpdate = Boolean(!isDetached && latestVersion && codeVersion && latestVersion !== codeVersion)

  const [open, setOpen] = useState(false)

  if (!pluginId || (!codeVersion && !isSandbox && !isTakedown)) {
    return <span style={{ color: 'var(--biu-color-text-subtle)', fontSize: 12 }}>—</span>
  }

  const shortHash = codeVersion ? codeVersion.slice(0, 7) : ''
  const pillText = isTakedown
    ? t('version.pill.takedown')
    : isDetached
      ? t('version.pill.detached', { label: versionLabel || shortHash })
      : hasUpdate
        ? t('version.pill.update', {
            label: versionLabel || shortHash,
            latest: latestLabel || latestVersion.slice(0, 7),
          })
        : versionLabel
          ? `${versionLabel} (${shortHash})`
          : shortHash || t('version.pill.sourceSnapshot')

  const pillClass = [
    'biu-pver-pill',
    isTakedown ? 'is-danger' : isDetached ? 'is-detached' : hasUpdate ? 'is-update' : '',
  ]
    .filter(Boolean)
    .join(' ')

  const trigger = (
    <button
      type="button"
      className={pillClass}
      data-plugin-version-trigger=""
      onClick={(event) => event.stopPropagation()}
    >
      {pillText}
    </button>
  )

  return (
    <HeadlessPopover
      open={open}
      onOpenChange={setOpen}
      trigger={trigger}
      align="start"
    >
      <PluginVersionsPanel
        pluginId={pluginId}
        isBuiltin={isBuiltin}
        active={open}
        variant="popover"
      />
    </HeadlessPopover>
  )
}
