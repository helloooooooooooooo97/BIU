import { LockClosedIcon, UserGroupIcon, UserIcon, UsersIcon } from '@heroicons/react/16/solid'
import type { SavedView, ViewShareScope } from './saved-view.ts'

export function viewScopeMeta(
  view: Pick<SavedView, 'shareScope' | 'locked' | 'ephemeral'>,
  opts?: { isMembersCollection?: boolean },
) {
  const scope: ViewShareScope = view.shareScope ?? 'workspace'
  const ScopeIcon = scope === 'personal' ? UserIcon : scope === 'shared' ? UsersIcon : UserGroupIcon
  const scopeLabel =
    scope === 'personal'
      ? '私人视图'
      : scope === 'shared'
        ? '共享视图'
        : '空间视图'
  const scopeDesc =
    scope === 'personal'
      ? '私人视图 · 仅自己可见'
      : scope === 'shared'
        ? '共享视图 · 指定成员可见'
        : '空间视图 · 全员可见'
  const lockSuffix = view.locked
    ? opts?.isMembersCollection
      ? ' · 动态成员组（管理员锁定）'
      : ' · 已锁定配置'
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
  const { scope, ScopeIcon, scopeLabel, title } = viewScopeMeta(view, { isMembersCollection })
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
