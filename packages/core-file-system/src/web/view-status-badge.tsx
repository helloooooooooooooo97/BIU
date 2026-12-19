import { LockClosedIcon, UserGroupIcon, UserIcon, UsersIcon } from '@heroicons/react/24/outline'
import type { TranslateFn } from '@biu/public-i18n'
import { useT } from '@biu/public-i18n/react'
import { FS_NAMESPACE, fsT } from './locales/index.ts'
import type { SavedView, ViewShareScope } from './saved-view.ts'

export function viewScopeMeta(
  view: Pick<SavedView, 'shareScope' | 'locked' | 'ephemeral'>,
  opts?: { isMembersCollection?: boolean; t?: TranslateFn },
) {
  const t = opts?.t ?? fsT
  const scope: ViewShareScope = view.shareScope ?? 'workspace'
  const ScopeIcon = scope === 'personal' ? UserIcon : scope === 'shared' ? UsersIcon : UserGroupIcon
  const scopeLabel =
    scope === 'personal'
      ? t('view.scope.personal')
      : scope === 'shared'
        ? t('view.scope.shared')
        : t('view.scope.workspace')
  const scopeDesc =
    scope === 'personal'
      ? t('view.scope.personalDesc')
      : scope === 'shared'
        ? t('view.scope.sharedDesc')
        : t('view.scope.workspaceDesc')
  const lockSuffix = view.locked
    ? opts?.isMembersCollection
      ? t('view.scope.lockMembersSuffix')
      : t('view.scope.lockSuffix')
    : ''
  return {
    scope,
    ScopeIcon,
    scopeLabel,
    title: `${scopeDesc}${lockSuffix}`,
  }
}

export function ViewStatusBadge({
  view,
  isCloud = true,
  isMembersCollection = false,
  className,
}: {
  view: Pick<SavedView, 'shareScope' | 'locked' | 'ephemeral'>
  isCloud?: boolean
  isMembersCollection?: boolean
  className?: string
}) {
  const t = useT(FS_NAMESPACE)
  const { scope, ScopeIcon, scopeLabel, title } = viewScopeMeta(view, { isMembersCollection, t })
  if (!isCloud && !view.locked) return null
  return (
    <span
      className={['tasks-viewdd-protection', `is-${scope}`, view.locked ? 'is-locked' : '', className].filter(Boolean).join(' ')}
      data-testid="fsdb-view-tab-status"
      data-scope={scope}
      data-locked={view.locked ? '1' : '0'}
      title={title}
      aria-label={scopeLabel}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
    >
      {view.locked ? (
        <LockClosedIcon aria-hidden className="size-[14px]" style={{ color: 'var(--biu-color-emphasis)' }} />
      ) : null}
      {isCloud ? <ScopeIcon aria-hidden className="size-[14px]" /> : null}
    </span>
  )
}
