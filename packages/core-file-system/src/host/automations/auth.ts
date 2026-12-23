import type { Context } from 'cordis'
import { currentAccountId } from '@biu/host-runtime/data-paths'
import { getAccountPort, type PermissionAction } from '@biu/host-runtime/ports'
import { resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import type { StoredAutomationRule } from './store.ts'

export type AutomationActor = {
  workspaceId: string
  accountId: string
  isAdmin: boolean
  isGuest: boolean
  isDevice: boolean
}

export async function resolveAutomationActorAsync(
  ctx: Context,
  activeDataLocation: () => 'device' | 'cloud' | string,
): Promise<AutomationActor> {
  const workspaceId = resolveScopedWorkspaceId(ctx)
  const accountId = currentAccountId()
  const isDevice = activeDataLocation() !== 'cloud'
  if (isDevice) {
    return { workspaceId, accountId: accountId || 'local', isAdmin: true, isGuest: false, isDevice: true }
  }
  const account = getAccountPort(ctx)
  if (!account?.store || !workspaceId) {
    return { workspaceId, accountId, isAdmin: true, isGuest: false, isDevice: false }
  }
  if (!accountId) {
    return { workspaceId, accountId: '', isAdmin: false, isGuest: true, isDevice: false }
  }
  const [ownerId, role, member] = await Promise.all([
    account.store.workspaceOwnerIdAsync?.(workspaceId) ?? Promise.resolve(null),
    account.store.memberRoleAsync?.(accountId, workspaceId) ?? Promise.resolve(null),
    account.store.memberByIdAsync?.(workspaceId, accountId) ?? Promise.resolve(null),
  ])
  const isGuest = !member || member.member_kind !== 'member'
  const isAdmin = !isGuest && (ownerId === accountId || role === 'owner' || role === 'admin')
  return { workspaceId, accountId, isAdmin, isGuest, isDevice: false }
}

function ruleOwnerAccountId(rule: Pick<StoredAutomationRule, 'createdBy'> | Record<string, unknown>): string {
  const raw = rule.createdBy
  if (typeof raw === 'string') return raw.trim()
  if (raw && typeof raw === 'object' && 'accountId' in raw) {
    return String((raw as { accountId?: unknown }).accountId ?? '').trim()
  }
  return ''
}

export function canSeeAutomationRule(
  rule: Pick<StoredAutomationRule, 'scope' | 'createdBy'> | Record<string, unknown>,
  actor: Pick<AutomationActor, 'accountId' | 'isAdmin' | 'isGuest'>,
): boolean {
  if (actor.isGuest) return false
  if (actor.isAdmin) return true
  if (rule.scope === 'workspace') return true
  const ownerId = ruleOwnerAccountId(rule)
  return ownerId === actor.accountId || ownerId === '' || actor.accountId === 'local'
}

export function canManageAutomationRule(
  rule: Pick<StoredAutomationRule, 'scope' | 'createdBy'> | Record<string, unknown>,
  actor: Pick<AutomationActor, 'accountId' | 'isAdmin' | 'isGuest'>,
): boolean {
  if (actor.isGuest) return false
  if (actor.isAdmin) return true
  if (rule.scope === 'workspace') return false
  const ownerId = ruleOwnerAccountId(rule)
  return ownerId === actor.accountId || ownerId === '' || actor.accountId === 'local'
}

export function canActOnAutomationRecord(
  action: PermissionAction,
  record: Record<string, unknown> | undefined | null,
  actor: Pick<AutomationActor, 'accountId' | 'isAdmin' | 'isGuest'>,
): boolean {
  if (action === 'resource:share' || action === 'resource:manage-permissions') {
    return false
  }
  if (actor.isGuest) return false
  if (!record) return action === 'resource:list' || action === 'resource:read'
  if (action === 'resource:read' || action === 'resource:list') {
    return canSeeAutomationRule(record, actor)
  }
  return canManageAutomationRule(record, actor)
}
