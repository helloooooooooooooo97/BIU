import { ChatBubbleLeftEllipsisIcon, EyeIcon, PencilSquareIcon, ShieldCheckIcon, UserGroupIcon, UserIcon, UsersIcon } from '@heroicons/react/24/outline'
import { useT } from '@biu/public-i18n/react'
import { normalizeAuthzRole, normalizeAuthzScope, type AuthzShareScope } from '../shared/authz-labels.ts'
import { FS_NAMESPACE, fsT } from './locales/index.ts'

function resolveScopeKey(scope: string): AuthzShareScope {
  const normalized = normalizeAuthzScope(scope)
  if (normalized) return normalized
  const lower = scope.trim().toLowerCase()
  if (lower === 'shared') return 'shared'
  if (lower === 'workspace') return 'workspace'
  return 'personal'
}

export function scopeText(scope: string) {
  return fsT(`share.scope.${resolveScopeKey(scope)}`)
}

export function scopeTone(scope: string) {
  return resolveScopeKey(scope)
}

export function ScopeIcon({ scope, className = 'size-[14px]' }: { scope: string; className?: string }) {
  const tone = resolveScopeKey(scope)
  if (tone === 'shared') return <UsersIcon aria-hidden className={className} />
  if (tone === 'workspace') return <UserGroupIcon aria-hidden className={className} />
  return <UserIcon aria-hidden className={className} />
}

export function ScopeMark({ scope }: { scope: string }) {
  const t = useT(FS_NAMESPACE)
  const tone = resolveScopeKey(scope)
  return (
    <>
      <ScopeIcon scope={tone} />
      {t(`share.scope.${tone}`)}
    </>
  )
}

/** 胶囊占位。点开后再拉归属链路。 */
export function ShareScopeLabel({ label }: { label: string }) {
  return (
    <span className={`fsdb-scope-tag is-${scopeTone(label)}`}>
      <ScopeMark scope={label} />
    </span>
  )
}

type AccessTone = 'manage' | 'edit' | 'comment' | 'read'

function resolveAccessTone(role: string): AccessTone {
  const normalized = normalizeAuthzRole(role)
  if (normalized === 'owner' || normalized === 'manager') return 'manage'
  if (normalized === 'editor') return 'edit'
  if (normalized === 'commenter') return 'comment'
  if (normalized === 'viewer') return 'read'
  const lower = role.trim().toLowerCase()
  if (lower === 'manage' || lower === 'admin') return 'manage'
  if (lower === 'edit') return 'edit'
  if (lower === 'comment') return 'comment'
  return 'read'
}

export function accessText(role: string) {
  return fsT(`share.access.${resolveAccessTone(role)}`)
}

export function accessTone(text: string): AccessTone {
  return resolveAccessTone(text)
}

export function AccessIcon({ role, className = 'size-[14px]' }: { role: string; className?: string }) {
  const tone = resolveAccessTone(role)
  if (tone === 'manage') return <ShieldCheckIcon aria-hidden className={className} />
  if (tone === 'edit') return <PencilSquareIcon aria-hidden className={className} />
  if (tone === 'comment') return <ChatBubbleLeftEllipsisIcon aria-hidden className={className} />
  return <EyeIcon aria-hidden className={className} />
}

export function AccessMark({ role }: { role: string }) {
  const t = useT(FS_NAMESPACE)
  const tone = resolveAccessTone(role)
  return (
    <>
      <AccessIcon role={tone} />
      {t(`share.access.${tone}`)}
    </>
  )
}

/** 胶囊占位。点开后再拉权限链路。 */
export function ShareRoleLabel({ label }: { label: string }) {
  return (
    <span className={`fsdb-scope-tag is-${accessTone(label)}`} data-testid="fsdb-role-tag">
      <AccessMark role={label} />
    </span>
  )
}
