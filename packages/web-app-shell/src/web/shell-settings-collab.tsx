import { useCallback, useEffect, useRef, useState } from 'react'
import * as Select from '@radix-ui/react-select'
import './shell-settings-panes.css'
import './locales/index.ts'
import { translateApiError } from '@biu/web-client/api-client'
import { readStorageString } from '@biu/web-client/client-storage'
import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import { t as i18nT } from '@biu/public-i18n'
import { useT } from '@biu/public-i18n/react'
import { emitAppEvent, onAppEvents } from '@biu/web-client/app-events'
import { resetWorkspaceClientCaches } from '@biu/web-client/cache'
import { overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { CameraIcon, CheckIcon, ChevronDownIcon, ClipboardDocumentIcon, XMarkIcon } from '@heroicons/react/24/outline'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import {
  DEFAULT_WORKSPACE_AVATAR_PRESET_ID,
  WORKSPACE_AVATAR_PRESETS,
  WorkspaceAvatar,
  buildWorkspaceAvatarDataUrl,
  detectWorkspaceAvatarPreset,
} from '@biu/biu-ui/workspace-avatar'
import { TagChip } from '@biu/biu-ui/tag-chip'
import { ConfirmDialog } from '@biu/biu-ui/confirm-dialog'
import {
  defaultWorkspacePermissionPolicy,
  type WorkspacePermissionPolicy,
} from '@biu/types/workspace-permissions'
import { chromeIcon } from './chrome-icon.ts'
import { clearWorkspaceId, writeWorkspaceId } from './tenant-fetch.ts'
import {
  ACCOUNT_KEY,
  accountFetch,
  canManageWorkspaceRole,
  isAuthFailure,
  readAvatarFile,
  workspaceRoleLabel,
  writeAccountToken,
  type CollabMember,
  type CollabPresence,
  type CollabWorkspace,
} from './shell-account-api.ts'

type SettingsSelectOption<T extends string = string> = {
  value: T
  label: string
  description?: string
}

function SettingsSelect<T extends string>({
  value,
  options,
  ariaLabel,
  className = '',
  menuMinWidth = 200,
  testId,
  onChange,
}: {
  value: T
  options: ReadonlyArray<SettingsSelectOption<T>>
  ariaLabel: string
  className?: string
  menuMinWidth?: number
  testId?: string
  onChange: (next: T) => void
}) {
  const [open, setOpen] = useState(false)
  const selected = options.find((item) => item.value === value) ?? options[0]

  return (
    <Select.Root
      open={open}
      onOpenChange={setOpen}
      value={value}
      onValueChange={(next) => {
        if (next !== value) onChange(next as T)
      }}
    >
      <Select.Trigger
        aria-label={ariaLabel}
        data-testid={testId}
        className={`settings-select-trigger${open ? ' is-open' : ''}${className ? ` ${className}` : ''}`}
      >
        <span className="settings-select-value">
          <Select.Value>{selected?.label ?? value}</Select.Value>
        </span>
        <Select.Icon asChild>
          <ChevronDownIcon aria-hidden className="settings-select-chevron size-3.5" />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal container={overlayPortalRoot() ?? undefined}>
        <Select.Content
          position="popper"
          sideOffset={4}
          collisionPadding={8}
          aria-label={ariaLabel}
          className="settings-select-menu"
          style={{ minWidth: menuMinWidth, zIndex: overlayZ(420) }}
        >
          <Select.Viewport>
            {options.map((opt) => {
              const active = opt.value === value
              return (
                <Select.Item
                  key={opt.value}
                  value={opt.value}
                  className={`settings-select-option${active ? ' is-active' : ''}`}
                >
                  <Select.ItemText asChild>
                    <span className="settings-select-option-copy">
                      <strong>{opt.label}</strong>
                      {opt.description ? <small>{opt.description}</small> : null}
                    </span>
                  </Select.ItemText>
                  <Select.ItemIndicator asChild>
                    <CheckIcon aria-hidden className="settings-select-check size-3.5" />
                  </Select.ItemIndicator>
                </Select.Item>
              )
            })}
          </Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  )
}

async function fetchCollabWorkspaces(token: string): Promise<
  | { ok: true; rows: CollabWorkspace[]; nextWorkspaceId: string; nextWorkspaceName: string }
  | { ok: false; authFailure: boolean; error: string }
> {
  try {
    const listed = (await accountFetch(token, '/api/account/workspaces')) as { workspaces?: CollabWorkspace[] }
    const active = (await accountFetch(token, '/api/account/active')) as { workspaceId?: string }
    const rows = listed.workspaces ?? []
    const nextWorkspaceId = String(active.workspaceId || rows[0]?.id || '')
    const nextWorkspaceName = rows.find((row) => row.id === nextWorkspaceId)?.name ?? ''
    return { ok: true, rows, nextWorkspaceId, nextWorkspaceName }
  } catch (err) {
    return {
      ok: false,
      authFailure: isAuthFailure(err),
      error: translateApiError(err, i18nT('shell:collab.error.loadAccount')),
    }
  }
}

export function ShellSettingsCollab({ panel = 'members' }: { panel?: 'workspace' | 'members' }) {
  const t = useT('shell')
  const memberRoleOptions: ReadonlyArray<SettingsSelectOption<'owner' | 'admin' | 'member' | 'viewer'>> = [
    { value: 'owner', label: t('collab.role.owner'), description: t('collab.role.ownerDesc') },
    { value: 'admin', label: t('collab.role.admin'), description: t('collab.role.adminDesc') },
    { value: 'member', label: t('collab.role.member'), description: t('collab.role.memberDesc') },
    { value: 'viewer', label: t('collab.role.viewer'), description: t('collab.role.viewerDesc') },
  ]
  const inviteRoleOptions: ReadonlyArray<SettingsSelectOption<'viewer' | 'member'>> = [
    { value: 'member', label: t('collab.role.member'), description: t('collab.role.memberDesc') },
    { value: 'viewer', label: t('collab.role.viewer'), description: t('collab.role.viewerDesc') },
  ]
  const [token, setToken] = useState(() => readStorageString(ACCOUNT_KEY) ?? '')
  const [workspaces, setWorkspaces] = useState<CollabWorkspace[]>([])
  const [workspaceId, setWorkspaceId] = useState('')
  const [workspaceName, setWorkspaceName] = useState('')
  const [members, setMembers] = useState<CollabMember[]>([])
  const [inviteId, setInviteId] = useState('')
  const [inviteRole, setInviteRole] = useState<'member' | 'viewer'>('viewer')
  const [workspaceInviteUrl, setWorkspaceInviteUrl] = useState('')
  const [inviteCopied, setInviteCopied] = useState(false)
  const [presence, setPresence] = useState<CollabPresence[]>([])
  const [pendingRemove, setPendingRemove] = useState<CollabMember | null>(null)
  const [pendingTransferOwner, setPendingTransferOwner] = useState<CollabMember | null>(null)
  const [transferConfirmName, setTransferConfirmName] = useState('')
  const [deleteName, setDeleteName] = useState('')
  const [error, setError] = useState('')

  const remember = (next: string) => {
    setToken(next)
    writeAccountToken(next)
  }

  const loadWorkspace = useCallback(async (current: string, id: string) => {
    if (!current || !id) {
      setMembers([])
      setPresence([])
      return
    }
    const listed = await accountFetch(current, `/api/account/workspaces/${id}/members`) as { members?: CollabMember[] }
    setMembers(listed.members ?? [])
    const here = (await accountFetch(current, '/api/account/presence', {
      method: 'POST',
      body: JSON.stringify({ workspaceId: id }),
    })) as { presence?: CollabPresence[] }
    setPresence(here.presence ?? [])
  }, [])

  useEffect(() => {
    if (!token) {
      setWorkspaces([])
      return
    }
    let gone = false
    void fetchCollabWorkspaces(token).then((result) => {
      if (gone) return
      if (result.ok) {
        setWorkspaces(result.rows)
        setWorkspaceId(result.nextWorkspaceId)
        setWorkspaceName(result.nextWorkspaceName)
        setDeleteName('')
        setError('')
      } else {
        if (result.authFailure) remember('')
        setError(result.error)
      }
    })
    return () => {
      gone = true
    }
  }, [token])

  useEffect(() => {
    if (panel !== 'members' || !token || !workspaceId) return
    const sync = () => {
      void loadWorkspace(token, workspaceId).catch((err) => {
        setError(translateApiError(err, t('collab.error.loadWorkspace')))
      })
    }
    sync()
    return onAppEvents(['biu:workspace-profile', 'biu:account-token'], sync)
  }, [panel, token, workspaceId, loadWorkspace, t])

  const currentWorkspace = workspaces.find((row) => row.id === workspaceId)
  const workspaceRole = currentWorkspace?.role
  const savedWorkspaceName = currentWorkspace?.name ?? ''
  const currentWorkspaceAvatar = currentWorkspace?.avatar?.trim() ?? ''
  const activeWorkspaceAvatarPreset = currentWorkspaceAvatar
    ? detectWorkspaceAvatarPreset(currentWorkspaceAvatar)
    : DEFAULT_WORKSPACE_AVATAR_PRESET_ID
  const workspaceAvatarFileRef = useRef<HTMLInputElement | null>(null)
  const [savingWorkspaceAvatar, setSavingWorkspaceAvatar] = useState(false)
  const saveWorkspaceAvatar = (avatar: string) => {
    if (!token || !workspaceId || !canManage) return
    setSavingWorkspaceAvatar(true)
    void accountFetch(token, `/api/account/workspaces/${workspaceId}`, {
      method: 'PATCH',
      body: JSON.stringify({ avatar }),
    })
      .then((body) => {
        const updated = body as CollabWorkspace
        setWorkspaces((rows) => rows.map((row) => (row.id === updated.id ? { ...row, ...updated } : row)))
        setError('')
        emitAppEvent('biu:workspace-meta', {
          workspaceId: updated.id,
          name: updated.name,
          avatar: updated.avatar ?? '',
        })
      })
      .catch((err) => setError(translateApiError(err, t('collab.error.saveAvatar'))))
      .finally(() => setSavingWorkspaceAvatar(false))
  }
  const canManage = canManageWorkspaceRole(workspaceRole)
  const canDeleteWorkspace = workspaceRole === 'owner'
  const canChangeRoles = workspaceRole === 'owner'
  const removePendingMember = () => {
    if (!pendingRemove) return
    const accountId = pendingRemove.id
    setPendingRemove(null)
    void accountFetch(token, `/api/account/workspaces/${workspaceId}/members/${accountId}`, {
      method: 'DELETE',
    })
      .then((body) => {
        setMembers(((body as { members?: CollabMember[] }).members) ?? [])
        setError('')
      })
      .catch((err) => setError(translateApiError(err, t('collab.error.removeMember'))))
  }

  return (
    <section className="settings-account" data-testid="settings-collab">
      <header className="settings-account-head">
        <h3 className="settings-account-title">{panel === 'workspace' ? t('collab.workspace.title') : t('collab.members.title')}</h3>
        <p className="settings-muted settings-account-lead">
          {panel === 'workspace'
            ? t('collab.workspace.lead')
            : t('collab.members.lead')}
        </p>
      </header>
      {error ? <p className="settings-account-error" data-testid="settings-collab-error">{error}</p> : null}
      {panel === 'workspace' ? (
      <>
      <div className="settings-account-row">
        <div className="settings-account-copy">
          <span className="settings-account-label">{t('collab.workspace.avatar')}</span>
          <p className="settings-muted settings-account-hint">
            {canManage ? t('collab.workspace.avatarHintManage') : t('collab.workspace.avatarHintReadonly')}
          </p>
        </div>
        <div className="settings-account-photo is-compact">
          <button
            type="button"
            className="settings-account-avatar is-compact"
            data-testid="settings-workspace-avatar"
            title={canManage ? t('collab.workspace.changeAvatar') : t('collab.workspace.avatar')}
            aria-label={t('collab.workspace.changeAvatar')}
            disabled={!canManage || savingWorkspaceAvatar}
            onClick={() => workspaceAvatarFileRef.current?.click()}
          >
            {currentWorkspaceAvatar ? (
              <img src={currentWorkspaceAvatar} alt="" />
            ) : (
              <WorkspaceAvatar
                className="settings-account-ai-avatar"
                data-testid="settings-workspace-default-avatar"
              />
            )}
            {canManage ? (
              <span className="settings-account-avatar-veil" aria-hidden>
                <CameraIcon className="size-4" />
              </span>
            ) : null}
          </button>
          {canManage && currentWorkspaceAvatar ? (
            <button
              type="button"
              className="settings-account-clear"
              data-testid="settings-workspace-reset-avatar"
              disabled={savingWorkspaceAvatar}
              onClick={() => saveWorkspaceAvatar('')}
            >
              {t('collab.workspace.resetDefault')}
            </button>
          ) : null}
          <input
            ref={workspaceAvatarFileRef}
            type="file"
            accept="image/*"
            hidden
            data-testid="settings-workspace-avatar-file"
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (!file) return
              void readAvatarFile(file)
                .then((dataUrl) => saveWorkspaceAvatar(dataUrl))
                .catch((err) => setError(err instanceof Error ? err.message : t('collab.error.readAvatar')))
            }}
          />
        </div>
      </div>
      <div className="settings-account-row is-stacked settings-avatar-studio" data-testid="settings-workspace-avatar-studio">
        <div className="settings-avatar-group">
          <div className="settings-avatar-group-head">
            <span className="settings-account-label">{t('collab.workspace.presetAvatars')}</span>
          </div>
          <div className="settings-avatar-swatches" role="group" aria-label={t('collab.workspace.presetAvatarsAria')}>
            {WORKSPACE_AVATAR_PRESETS.map((preset) => {
              const previewUrl = buildWorkspaceAvatarDataUrl(preset.id)
              const isSelected = activeWorkspaceAvatarPreset === preset.id
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`settings-avatar-swatch${isSelected ? ' is-on' : ''}`}
                  data-testid={`settings-workspace-avatar-preset-${preset.id}`}
                  title={preset.label}
                  aria-label={t('collab.workspace.selectPresetAvatar', { label: preset.label })}
                  aria-pressed={isSelected}
                  disabled={!canManage || savingWorkspaceAvatar}
                  onClick={() =>
                    saveWorkspaceAvatar(
                      preset.id === DEFAULT_WORKSPACE_AVATAR_PRESET_ID ? '' : previewUrl,
                    )
                  }
                >
                  <img src={previewUrl} alt="" />
                </button>
              )
            })}
          </div>
        </div>
      </div>
      <form
        className="settings-account-row"
        onSubmit={(event) => {
          event.preventDefault()
          if (!token || !workspaceId || !canManage || !workspaceName.trim()) return
          void accountFetch(token, `/api/account/workspaces/${workspaceId}`, {
            method: 'PATCH',
            body: JSON.stringify({ name: workspaceName }),
          })
            .then((body) => {
              const updated = body as CollabWorkspace
              setWorkspaces((rows) => rows.map((row) => row.id === updated.id ? updated : row))
              setError('')
              emitAppEvent('biu:workspace-meta', {
                workspaceId: updated.id,
                name: updated.name,
                avatar: updated.avatar ?? '',
              })
            })
            .catch((err) => setError(translateApiError(err, t('collab.error.saveFailed'))))
        }}
      >
        <div className="settings-account-copy">
          <label className="settings-account-label" htmlFor="settings-collab-workspace">{t('collab.workspace.name')}</label>
          <p className="settings-muted settings-account-hint" data-testid="settings-current-workspace">
            {canManage ? t('collab.workspace.nameHintManage') : t('collab.workspace.nameHintReadonly')}
          </p>
        </div>
        <div className="settings-account-actions">
          <input
            id="settings-collab-workspace"
            className="settings-account-input"
            value={workspaceName}
            maxLength={40}
            placeholder={t('collab.workspace.namePlaceholder')}
            data-testid="settings-collab-workspace"
            disabled={!canManage}
            onChange={(event) => setWorkspaceName(event.target.value)}
          />
          <button
            type="submit"
            className="settings-account-action"
            disabled={!token || !workspaceId || !canManage || !workspaceName.trim()}
            data-testid="settings-collab-save"
          >
            {t('collab.workspace.save')}
          </button>
        </div>
      </form>
      {canDeleteWorkspace ? (
      <form
        className="settings-account-row"
        onSubmit={(event) => {
          event.preventDefault()
          if (!token || !workspaceId || deleteName !== savedWorkspaceName) return
          void accountFetch(token, `/api/account/workspaces/${workspaceId}`, {
            method: 'DELETE',
            body: JSON.stringify({ name: deleteName }),
          })
            .then((body) => {
              const nextId = String((body as { activeWorkspaceId?: string }).activeWorkspaceId ?? '')
              setWorkspaces((rows) => {
                const remaining = rows.filter((row) => row.id !== workspaceId)
                setWorkspaceName(remaining.find((row) => row.id === nextId)?.name ?? '')
                return remaining
              })
              setWorkspaceId(nextId)
              if (nextId) writeWorkspaceId(nextId)
              else clearWorkspaceId()
              resetWorkspaceClientCaches()
              setDeleteName('')
              setError('')
              emitAppEvent('biu:account-token', undefined)
              window.location.assign('/')
            })
            .catch((err) => setError(translateApiError(err, t('collab.error.deleteWorkspace'))))
        }}
      >
        <div className="settings-account-copy">
          <label className="settings-account-label" htmlFor="settings-workspace-delete-name">{t('collab.workspace.deleteTitle')}</label>
          <p className="settings-muted settings-account-hint">
            {t('collab.workspace.deleteHint', { name: savedWorkspaceName })}
          </p>
        </div>
        <div className="settings-account-actions">
          <input
            id="settings-workspace-delete-name"
            className="settings-account-input"
            value={deleteName}
            maxLength={40}
            placeholder={t('collab.workspace.deletePlaceholder')}
            data-testid="settings-workspace-delete-name"
            onChange={(event) => setDeleteName(event.target.value)}
          />
          <button
            type="submit"
            className="settings-account-action is-danger"
            disabled={!token || !workspaceId || deleteName !== savedWorkspaceName}
            data-testid="settings-workspace-delete"
          >
            {t('collab.workspace.deleteAction')}
          </button>
        </div>
      </form>
      ) : null}
      </>
      ) : null}
      {panel === 'members' ? (
      <>
      <div className="settings-account-row settings-members-section">
        <div className="settings-account-copy">
          <div className="settings-member-section-head">
            <label className="settings-account-label" htmlFor="settings-collab-invite">{t('collab.members.sectionTitle')}</label>
            {members.length ? <span className="settings-member-count">{members.length}</span> : null}
          </div>
          <p className="settings-muted settings-account-hint">
            {t('collab.members.sectionHint')}
          </p>
          <ul className="settings-account-people settings-member-list" data-testid="settings-collab-members">
            {members.length ? members.map((row) => (
              <li key={row.id} className="settings-member-row">
                <span className="settings-member-person">
                  <span className="settings-member-avatar" aria-hidden>
                    {row.avatar ? (
                      <img src={row.avatar} alt="" />
                    ) : (
                      <AiAvatar seed={row.id || row.name || row.email || 'biu-ai'} />
                    )}
                  </span>
                  <span className="settings-member-identity">
                    <strong title={row.name || row.email}>{row.name || row.email || t('collab.members.unnamed')}</strong>
                    {row.email && row.email !== row.name ? <small title={row.email}>{row.email}</small> : null}
                  </span>
                </span>
                <span className="settings-member-controls">
                  {canChangeRoles && row.role !== 'owner' ? (
                  <SettingsSelect
                    className="settings-member-role"
                    ariaLabel={t('collab.members.changeRoleAria', { name: row.name || row.email || '' })}
                    testId={`settings-member-role-${row.id}`}
                    value={row.role === 'admin' || row.role === 'viewer' ? row.role : 'member'}
                    options={memberRoleOptions}
                    menuMinWidth={210}
                    onChange={(nextRole) => {
                      if (nextRole === 'owner') {
                        setPendingTransferOwner(row)
                        setTransferConfirmName('')
                        return
                      }
                      void accountFetch(token, `/api/account/workspaces/${workspaceId}/members/${row.id}`, {
                        method: 'PATCH',
                        body: JSON.stringify({ role: nextRole }),
                      })
                        .then((body) => {
                          setMembers(((body as { members?: CollabMember[] }).members) ?? [])
                          setError('')
                        })
                        .catch((err) => setError(translateApiError(err, t('collab.error.changeRole'))))
                    }}
                  />
                  ) : (
                    <span className="settings-member-role-label">
                      {workspaceRoleLabel(row.role)}
                    </span>
                  )}
                  {canManage && row.role !== 'owner' && (workspaceRole === 'owner' || row.role === 'member' || row.role === 'viewer') ? (
                  <button
                    type="button"
                    className="settings-account-clear settings-member-remove"
                    onClick={() => setPendingRemove(row)}
                  >
                    {t('collab.members.remove')}
                  </button>
                  ) : null}
                </span>
              </li>
            )) : <li className="settings-muted settings-member-empty">{t('collab.members.empty')}</li>}
          </ul>
        </div>
        {canManage ? (
          <div className="settings-member-invite">
            <form
              className="settings-member-invite-block"
              onSubmit={(event) => {
                event.preventDefault()
                if (!token || !workspaceId || !inviteId.trim()) return
                void accountFetch(token, `/api/account/workspaces/${workspaceId}/members`, {
                  method: 'POST',
                  body: JSON.stringify({ email: inviteId.trim() }),
                })
                  .then((body) => {
                    setMembers(((body as { members?: CollabMember[] }).members) ?? [])
                    setInviteId('')
                    setError('')
                  })
                  .catch((err) => setError(translateApiError(err, t('collab.error.invite'))))
              }}
            >
              <div className="settings-member-invite-copy">
                <p className="settings-account-label">{t('collab.members.inviteTitle')}</p>
                <p className="settings-muted settings-account-hint">{t('collab.members.inviteHint')}</p>
              </div>
              <div className="settings-member-invite-row">
                <input
                  id="settings-collab-invite"
                  className="settings-account-input"
                  value={inviteId}
                  placeholder={t('collab.members.invitePlaceholder')}
                  type="email"
                  data-testid="settings-collab-invite"
                  onChange={(event) => setInviteId(event.target.value)}
                />
                <button type="submit" className="settings-account-action" disabled={!token || !workspaceId || !inviteId.trim()}>
                  {t('collab.members.inviteAction')}
                </button>
              </div>
            </form>
            <div className="settings-member-invite-block">
              <div className="settings-member-invite-copy">
                <p className="settings-account-label">{t('collab.members.inviteLinkTitle')}</p>
                <p className="settings-muted settings-account-hint">{t('collab.members.inviteLinkHint')}</p>
              </div>
              <div className="settings-member-invite-row is-link-row">
                <SettingsSelect
                  className="settings-invite-role"
                  ariaLabel={t('collab.members.inviteLinkRoleAria')}
                  testId="settings-invite-role"
                  value={inviteRole}
                  options={inviteRoleOptions}
                  menuMinWidth={190}
                  onChange={(next) => setInviteRole(next)}
                />
                <button
                  type="button"
                  className="settings-account-action"
                  data-testid="settings-collab-invite-link"
                  onClick={() => {
                    void accountFetch(token, `/api/account/workspaces/${workspaceId}/invites`, {
                      method: 'POST',
                      body: JSON.stringify({ role: inviteRole, expiresInHours: 168 }),
                    })
                      .then(async (body) => {
                        const url =
                          typeof body.url === 'string' && body.url.trim()
                            ? body.url.trim()
                            : new URL(String(body.path ?? '/'), window.location.origin).toString()
                        setWorkspaceInviteUrl(url)
                        const copiedOk = await copyTextToClipboard(url)
                        if (copiedOk) {
                          setInviteCopied(true)
                          window.setTimeout(() => setInviteCopied(false), 1800)
                        }
                        setError('')
                      })
                      .catch((err) => setError(translateApiError(err, t('collab.error.inviteLink'))))
                  }}
                >
                  {inviteCopied ? t('collab.members.inviteLinkCopied') : t('collab.members.inviteLinkGenerate')}
                </button>
              </div>
              {workspaceInviteUrl ? (
                <div className="settings-member-invite-url-row">
                  <input
                    className="settings-account-input settings-member-invite-url"
                    aria-label={t('collab.members.inviteLinkUrlAria')}
                    readOnly
                    value={workspaceInviteUrl}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                  <button
                    type="button"
                    className="settings-account-action"
                    onClick={() => {
                      void copyTextToClipboard(workspaceInviteUrl).then((ok) => {
                        if (!ok) return
                        setInviteCopied(true)
                        window.setTimeout(() => setInviteCopied(false), 1800)
                      })
                    }}
                  >
                    {inviteCopied ? <CheckIcon aria-hidden className="size-3.5" /> : <ClipboardDocumentIcon aria-hidden className="size-3.5" />}
                    <span>{inviteCopied ? t('collab.members.copied') : t('collab.members.copy')}</span>
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
      <div className="settings-account-row">
        <div className="settings-account-copy">
          <div className="settings-member-section-head">
            <p className="settings-account-label">{t('collab.members.presenceTitle')}</p>
            {presence.length ? <span className="settings-member-count">{presence.length}</span> : null}
          </div>
          <ul className="settings-account-people settings-presence-list" data-testid="settings-collab-presence">
            {presence.length ? presence.map((row) => {
              const member = members.find((m) => m.id === row.accountId)
              const displayName = member?.name || row.name
              return (
                <li key={row.accountId} className="settings-presence-pill">
                  <span className="settings-presence-dot" aria-hidden />
                  <span className="settings-presence-avatar" aria-hidden>
                    {member?.avatar ? (
                      <img src={member.avatar} alt="" />
                    ) : (
                      <AiAvatar seed={row.accountId || displayName || 'biu-ai'} />
                    )}
                  </span>
                  <span className="settings-presence-name">{displayName}</span>
                  {row.collection && row.recordId ? (
                    <span className="settings-presence-path">{row.collection}/{row.recordId}</span>
                  ) : null}
                </li>
              )
            }) : <li className="settings-muted">{t('collab.members.presenceEmpty')}</li>}
          </ul>
        </div>
      </div>
      </>
      ) : null}
      {pendingRemove ? (
        <ConfirmDialog
          title={t('collab.members.removeDialogTitle')}
          message={t('collab.members.removeDialogMsg', { name: pendingRemove.name || pendingRemove.email || t('collab.members.memberFallback') })}
          confirmLabel={t('collab.members.removeDialogConfirm')}
          danger
          testId="settings-member-remove-dialog"
          onCancel={() => setPendingRemove(null)}
          onConfirm={removePendingMember}
        />
      ) : null}
      {pendingTransferOwner ? (
        <ConfirmDialog
          title={t('collab.members.transferDialogTitle')}
          message={(
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <p style={{ margin: 0 }}>
                {t('collab.members.transferDialogMsgPrefix', {
                  workspace: savedWorkspaceName,
                  member: pendingTransferOwner.name || pendingTransferOwner.email || t('collab.members.memberFallback'),
                })}
                <strong>{t('collab.members.transferDialogIrreversible')}</strong>
                {t('collab.members.transferDialogMsgSuffix')}
              </p>
              <input
                type="text"
                className="settings-account-input"
                value={transferConfirmName}
                placeholder={t('collab.members.transferDialogPlaceholder', { workspace: savedWorkspaceName })}
                aria-label={t('collab.members.transferDialogAria')}
                data-testid="settings-member-transfer-owner-input"
                onChange={(event) => setTransferConfirmName(event.target.value)}
              />
            </div>
          )}
          confirmLabel={t('collab.members.transferDialogConfirm')}
          danger
          confirmDisabled={!savedWorkspaceName || transferConfirmName.trim() !== savedWorkspaceName}
          testId="settings-member-transfer-owner-dialog"
          onCancel={() => {
            setPendingTransferOwner(null)
            setTransferConfirmName('')
          }}
          onConfirm={() => {
            if (!savedWorkspaceName || transferConfirmName.trim() !== savedWorkspaceName) return
            const target = pendingTransferOwner
            setPendingTransferOwner(null)
            setTransferConfirmName('')
            void accountFetch(token, `/api/account/workspaces/${workspaceId}/members/${target.id}`, {
              method: 'PATCH',
              body: JSON.stringify({ role: 'owner' }),
            })
              .then((body) => {
                setMembers(((body as { members?: CollabMember[] }).members) ?? [])
                setWorkspaces((rows) => rows.map((workspace) =>
                  workspace.id === workspaceId ? { ...workspace, role: 'admin' } : workspace,
                ))
                setError('')
              })
              .catch((err) => setError(translateApiError(err, t('collab.error.transferOwner'))))
          }}
        />
      ) : null}
    </section>
  )
}

export function ShellSettingsWorkspace() {
  return <ShellSettingsCollab panel="workspace" />
}

export function ShellSettingsMembers() {
  return <ShellSettingsCollab panel="members" />
}

async function fetchWorkspacePermissionsData(token: string): Promise<
  | {
      ok: true
      activeId: string
      workspaceName: string
      workspaceLocation: 'device' | 'cloud'
      policy?: WorkspacePermissionPolicy
      canEdit: boolean
    }
  | { ok: false; error: string }
> {
  try {
    const [listed, active] = await Promise.all([
      accountFetch(token, '/api/account/workspaces') as Promise<{ workspaces?: CollabWorkspace[] }>,
      accountFetch(token, '/api/account/active') as Promise<{ workspaceId?: string }>,
    ])
    const rows = listed.workspaces ?? []
    const activeId = String(active.workspaceId || rows[0]?.id || '')
    const current = rows.find((item) => item.id === activeId)
    const workspaceName = current?.name ?? ''
    const workspaceLocation: 'device' | 'cloud' = current?.location === 'cloud' ? 'cloud' : 'device'
    if (!activeId) {
      return { ok: true, activeId: '', workspaceName, workspaceLocation, canEdit: false }
    }
    const res = (await accountFetch(token, `/api/account/workspaces/${encodeURIComponent(activeId)}/permissions`)) as {
      policy?: WorkspacePermissionPolicy
      canEdit?: boolean
    }
    return {
      ok: true,
      activeId,
      workspaceName,
      workspaceLocation,
      policy: res.policy,
      canEdit: Boolean(res.canEdit),
    }
  } catch (err) {
    return { ok: false, error: translateApiError(err, i18nT('shell:collab.error.loadPermissions')) }
  }
}

async function patchWorkspacePermissionsData(
  token: string,
  workspaceId: string,
  patch: Record<string, unknown>,
): Promise<{ ok: true; policy?: WorkspacePermissionPolicy } | { ok: false; error: string }> {
  try {
    const res = (await accountFetch(token, `/api/account/workspaces/${encodeURIComponent(workspaceId)}/permissions`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    })) as { policy?: WorkspacePermissionPolicy; canEdit?: boolean }
    return { ok: true, policy: res.policy }
  } catch (err) {
    return { ok: false, error: translateApiError(err, i18nT('shell:collab.error.updatePermissions')) }
  }
}

export function ShellSettingsPermissions() {
  const t = useT('shell')
  const permissionCollections: ReadonlyArray<{ path: string; label: string; desc: string }> = [
    { path: '/pages', label: t('collab.permissions.col.pages.label'), desc: t('collab.permissions.col.pages.desc') },
    { path: '/agents', label: t('collab.permissions.col.agents.label'), desc: t('collab.permissions.col.agents.desc') },
    { path: '/tags', label: t('collab.permissions.col.tags.label'), desc: t('collab.permissions.col.tags.desc') },
    { path: '/plugins', label: t('collab.permissions.col.plugins.label'), desc: t('collab.permissions.col.plugins.desc') },
    { path: '/skills', label: t('collab.permissions.col.skills.label'), desc: t('collab.permissions.col.skills.desc') },
    { path: '/mcp', label: t('collab.permissions.col.mcp.label'), desc: t('collab.permissions.col.mcp.desc') },
  ]
  const [token] = useState(() => readStorageString(ACCOUNT_KEY) ?? '')
  const [workspaceId, setWorkspaceId] = useState('')
  const [workspaceName, setWorkspaceName] = useState('')
  const [workspaceLocation, setWorkspaceLocation] = useState<'device' | 'cloud'>('device')
  const [policy, setPolicy] = useState<WorkspacePermissionPolicy>(() => defaultWorkspacePermissionPolicy())
  const [canEdit, setCanEdit] = useState(false)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!token) {
      setLoading(false)
      return
    }
    let gone = false
    setLoading(true)
    void fetchWorkspacePermissionsData(token).then((result) => {
      if (gone) return
      if (result.ok) {
        setWorkspaceId(result.activeId)
        setWorkspaceName(result.workspaceName)
        setWorkspaceLocation(result.workspaceLocation)
        if (result.policy) setPolicy(result.policy)
        setCanEdit(result.canEdit)
        setError('')
      } else {
        setError(result.error)
      }
      setLoading(false)
    })
    return () => {
      gone = true
    }
  }, [token])

  const patchPolicy = async (patch: Record<string, unknown>, message = t('collab.permissions.saved')) => {
    if (!token || !workspaceId || !canEdit || saving) return
    setSaving(true)
    setError('')
    setNotice('')
    const result = await patchWorkspacePermissionsData(token, workspaceId, patch)
    if (result.ok) {
      if (result.policy) setPolicy(result.policy)
      setNotice(message)
    } else {
      setError(result.error)
    }
    setSaving(false)
  }

  const renderSwitch = (
    checked: boolean,
    label: string,
    testId: string,
    onToggle: (next: boolean) => void,
    disabled = false,
  ) => (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-testid={testId}
      disabled={disabled || !canEdit || saving}
      onClick={() => onToggle(!checked)}
      style={{
        width: 34,
        height: 20,
        borderRadius: 999,
        padding: 2,
        border: '1px solid var(--biu-color-border)',
        background: checked ? 'var(--biu-color-emphasis)' : 'var(--biu-color-surface-raised)',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: checked ? 'flex-end' : 'flex-start',
        cursor: disabled || !canEdit || saving ? 'not-allowed' : 'pointer',
        opacity: disabled || !canEdit ? 0.5 : 1,
        flexShrink: 0,
      }}
    >
      <span
        style={{
          width: 14,
          height: 14,
          borderRadius: '50%',
          background: '#fff',
          display: 'block',
        }}
      />
    </button>
  )

  return (
    <section className="settings-account" data-testid="settings-permissions-pane">
      <h3 className="settings-account-title">{t('collab.permissions.title')}</h3>
      <p className="settings-muted" style={{ marginTop: -4, marginBottom: 14 }}>
        {t('collab.permissions.lead', {
          workspacePart: workspaceName ? t('collab.permissions.leadWorkspacePart', { name: workspaceName }) : '',
          deviceNote: workspaceLocation === 'device' ? t('collab.permissions.leadDeviceNote') : '',
        })}
      </p>
      {error ? <p className="settings-error" role="alert">{error}</p> : null}
      {notice ? <p className="settings-muted" style={{ color: 'var(--biu-color-emphasis)' }}>{notice}</p> : null}
      {!loading && !canEdit && workspaceLocation === 'cloud' ? (
        <p className="settings-muted" style={{ marginBottom: 12 }}>
          {t('collab.permissions.readonlyNote')}
        </p>
      ) : null}

      <div className="settings-card" style={{ display: 'flex', flexDirection: 'column', gap: 14, marginBottom: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <div>
            <div style={{ fontWeight: 600, fontSize: 13 }}>{t('collab.permissions.globalTitle')}</div>
            <div className="settings-muted" style={{ fontSize: 12, marginTop: 2 }}>
              {t('collab.permissions.globalDesc')}
            </div>
          </div>
          {renderSwitch(
            policy.allowExternalShare,
            t('collab.permissions.globalAria'),
            'settings-perm-allow-external',
            (next) => void patchPolicy({ allowExternalShare: next }, next ? t('collab.permissions.globalEnabled') : t('collab.permissions.globalDisabled')),
          )}
        </div>
      </div>

      <h4 style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>{t('collab.permissions.byCollection')}</h4>
      <div className="settings-card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {permissionCollections.map((item, idx) => {
          const colPolicy = policy.collections[item.path] ?? { allowExternalShare: true }
          const externalEffective = policy.allowExternalShare && colPolicy.allowExternalShare
          return (
            <div
              key={item.path}
              data-testid={`settings-perm-col-${item.path.replace(/^\//, '')}`}
              style={{
                borderTop: idx === 0 ? 'none' : '1px solid var(--biu-color-border)',
                paddingTop: idx === 0 ? 0 : 12,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <div>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{item.label}</div>
                  <div className="settings-muted" style={{ fontSize: 12, marginTop: 2 }}>{item.desc}</div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className="settings-muted" style={{ fontSize: 12 }}>{t('collab.permissions.externalShare')}</span>
                  {renderSwitch(
                    externalEffective,
                    t('collab.permissions.colExternalAria', { label: item.label }),
                    `settings-perm-ext-${item.path.replace(/^\//, '')}`,
                    (next) =>
                      void patchPolicy(
                        { collections: { [item.path]: { allowExternalShare: next } } },
                        next
                          ? t('collab.permissions.colExternalEnabled', { label: item.label })
                          : t('collab.permissions.colExternalDisabled', { label: item.label }),
                      ),
                    !policy.allowExternalShare,
                  )}
                </div>
              </div>
              {item.path === '/agents' ? (
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: 16,
                    paddingLeft: 12,
                    borderLeft: '2px solid var(--biu-color-border)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className="settings-muted" style={{ fontSize: 12 }}>{t('collab.permissions.agentsAllowEdit')}</span>
                    {renderSwitch(
                      colPolicy.allowEditShare !== false,
                      t('collab.permissions.agentsAllowEditAria'),
                      'settings-perm-agents-edit',
                      (next) =>
                        void patchPolicy(
                          { collections: { '/agents': { allowEditShare: next } } },
                          next ? t('collab.permissions.agentsEditEnabled') : t('collab.permissions.agentsEditDisabled'),
                        ),
                    )}
                  </div>
                </div>
              ) : null}
            </div>
          )
        })}
      </div>
    </section>
  )
}
