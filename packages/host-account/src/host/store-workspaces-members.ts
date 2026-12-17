import type { SqlTx } from '@biu/host-runtime/ports'
import type { WorkspaceRole } from './authorization.ts'
import type { StoreCore } from './store-core.ts'
import type { Workspace } from './store-types.ts'
import * as invites from './store-workspaces-members/invites.ts'
import * as members from './store-workspaces-members/members.ts'
import * as profilesAndPrefs from './store-workspaces-members/profiles-and-prefs.ts'
import type { WorkspaceMemberDeps, WorkspacePrefsPatch } from './store-workspaces-members/types.ts'
import * as workspaceLifecycle from './store-workspaces-members/workspace-lifecycle.ts'

export type { WorkspaceMemberDeps } from './store-workspaces-members/types.ts'

export class WorkspaceMemberStore {
  constructor(
    private readonly core: StoreCore,
    private readonly deps: WorkspaceMemberDeps,
  ) {}

  createWorkspaceAsync(ownerId: string, name: string, now = Date.now(), externalTx?: SqlTx): Promise<Workspace> {
    return workspaceLifecycle.createWorkspaceAsync(this.core, ownerId, name, now, externalTx)
  }

  updateWorkspaceAsync(
    actorId: string,
    workspaceId: string,
    patch: { name?: string; avatar?: string },
  ): Promise<Workspace> {
    return workspaceLifecycle.updateWorkspaceAsync(this.core, actorId, workspaceId, patch)
  }

  deleteWorkspaceAsync(actorId: string, workspaceId: string, confirmName: string) {
    return workspaceLifecycle.deleteWorkspaceAsync(this.core, actorId, workspaceId, confirmName)
  }

  addMemberAsync(actorId: string, workspaceId: string, accountId: string, now = Date.now()) {
    return members.addMemberAsync(this.core, this.deps, actorId, workspaceId, accountId, now)
  }

  addMemberByEmailAsync(actorId: string, workspaceId: string, email: string, now = Date.now()) {
    return members.addMemberByEmailAsync(this.core, this.deps, actorId, workspaceId, email, now)
  }

  createWorkspaceInviteAsync(
    actorId: string,
    workspaceId: string,
    role: 'member' | 'viewer' = 'viewer',
    expiresInHours = 168,
    now = Date.now(),
  ) {
    return invites.createWorkspaceInviteAsync(this.core, actorId, workspaceId, role, expiresInHours, now)
  }

  acceptWorkspaceInviteAsync(actorId: string, token: string, now = Date.now()) {
    return invites.acceptWorkspaceInviteAsync(this.core, actorId, token, now)
  }

  createGuestInviteAsync(
    actorId: string,
    collection: string,
    recordId: string,
    resourceRole: 'viewer' | 'editor' = 'viewer',
    expiresInHours = 24,
    now = Date.now(),
    viewId = '',
  ) {
    return invites.createGuestInviteAsync(
      this.core,
      actorId,
      collection,
      recordId,
      resourceRole,
      expiresInHours,
      now,
      viewId,
    )
  }

  acceptGuestInviteAsync(token: string, displayName = '', now = Date.now()) {
    return invites.acceptGuestInviteAsync(this.core, token, displayName, now)
  }

  membersAsync(actorId: string, workspaceId: string, now = Date.now()) {
    return members.membersAsync(this.core, this.deps, actorId, workspaceId, now)
  }

  memberProfileAsync(actorId: string, workspaceId: string, memberId: string, now = Date.now()) {
    return members.memberProfileAsync(this.core, this.deps, actorId, workspaceId, memberId, now)
  }

  currentMembersAsync() {
    return members.currentMembersAsync(this.core, this.deps)
  }

  cleanupMemberChannelsAsync(workspaceId: string, accountId: string, transferTo?: string): Promise<string[]> {
    return members.cleanupMemberChannelsAsync(this.core, workspaceId, accountId, transferTo)
  }

  removeMemberAsync(
    actorId: string,
    workspaceId: string,
    accountId: string,
    options: { transferToAccountId?: string; transferAccessRules?: boolean } = {},
  ) {
    return members.removeMemberAsync(this.core, this.deps, actorId, workspaceId, accountId, options)
  }

  updateMemberRoleAsync(actorId: string, workspaceId: string, accountId: string, role: WorkspaceRole) {
    return members.updateMemberRoleAsync(this.core, this.deps, actorId, workspaceId, accountId, role)
  }

  workspaceOwnerIdAsync(workspaceId: string): Promise<string | null> {
    return workspaceLifecycle.workspaceOwnerIdAsync(this.core, workspaceId)
  }

  workspaceProfileAsync(actorId: string) {
    return profilesAndPrefs.workspaceProfileAsync(this.core, actorId)
  }

  workspacePersonAsync(
    actorId: string,
  ): Promise<{ accountId: string; workspaceId: string; name: string; avatar?: string } | null> {
    return profilesAndPrefs.workspacePersonAsync(this.core, actorId)
  }

  publicMemberProfileAsync(
    workspaceId: string,
    accountId: string,
  ): Promise<{ accountId: string; name: string; avatar: string } | null> {
    return profilesAndPrefs.publicMemberProfileAsync(this.core, workspaceId, accountId)
  }

  saveWorkspaceProfileAsync(actorId: string, patch: { name?: string; avatar?: string }) {
    return profilesAndPrefs.saveWorkspaceProfileAsync(this.core, actorId, patch)
  }

  workspacePrefsAsync(actorId: string, requestedWorkspaceId = '') {
    return profilesAndPrefs.workspacePrefsAsync(this.core, actorId, requestedWorkspaceId)
  }

  saveWorkspacePrefsAsync(actorId: string, patch: WorkspacePrefsPatch, requestedWorkspaceId = '') {
    return profilesAndPrefs.saveWorkspacePrefsAsync(this.core, actorId, patch, requestedWorkspaceId)
  }

  setAgentPinnedAsync(actorId: string, agentId: string, pinned: boolean, requestedWorkspaceId = '') {
    return profilesAndPrefs.setAgentPinnedAsync(this.core, actorId, agentId, pinned, requestedWorkspaceId)
  }

  listWorkspacesAsync(accountId: string): Promise<Workspace[]> {
    return workspaceLifecycle.listWorkspacesAsync(this.core, accountId)
  }

  canManageWorkspaceActivationAsync(accountId: string, workspaceId: string): Promise<boolean> {
    return workspaceLifecycle.canManageWorkspaceActivationAsync(this.core, accountId, workspaceId)
  }

  cleanupExternalMembershipAsync(workspaceId: string, accountId: string, tx?: SqlTx): Promise<void> {
    return members.cleanupExternalMembershipAsync(this.core, this.deps, workspaceId, accountId, tx)
  }

  renameWorkspaceAsync(actorId: string, workspaceId: string, name: string): Promise<Workspace> {
    return workspaceLifecycle.renameWorkspaceAsync(this.core, actorId, workspaceId, name)
  }

  rememberLanMemberAsync(workspaceId: string, deviceCode: string, now = Date.now()) {
    return invites.rememberLanMemberAsync(this.core, workspaceId, deviceCode, now)
  }

  upsertPulledWorkspaceAsync(
    input: {
      accountId: string
      id: string
      name: string
      avatar?: string
      ownerId?: string
      role?: string
      createdAt?: number
    },
    tx?: SqlTx,
  ): Promise<boolean> {
    return workspaceLifecycle.upsertPulledWorkspaceAsync(this.core, input, tx)
  }
}
