import { useCallback, useEffect, useRef, useState } from 'react'
import { readStorageString } from '@biu/biu-ui/client-storage'
import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import { emitAppEvent, onAppEvents } from '@biu/biu-ui/app-events'
import { resetWorkspaceClientCaches } from '@biu/biu-ui/cache'
import { CameraIcon, CheckIcon, ChevronDownIcon, ClipboardDocumentIcon, XMarkIcon } from '@heroicons/react/16/solid'
import { AnchorMenu } from '@biu/biu-ui/anchor-menu'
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
  const [triggerEl, setTriggerEl] = useState<HTMLButtonElement | null>(null)
  const selected = options.find((item) => item.value === value) ?? options[0]

  return (
    <>
      <button
        ref={setTriggerEl}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-testid={testId}
        className={`settings-select-trigger${open ? ' is-open' : ''}${className ? ` ${className}` : ''}`}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="settings-select-value">{selected?.label ?? value}</span>
        <ChevronDownIcon aria-hidden className="settings-select-chevron size-3.5" />
      </button>
      {open ? (
        <AnchorMenu
          anchor={triggerEl}
          onClose={() => setOpen(false)}
          className="settings-select-menu"
          role="listbox"
          aria-label={ariaLabel}
          minWidth={menuMinWidth}
          zIndex={420}
        >
          {options.map((opt) => {
            const active = opt.value === value
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={active}
                className={`settings-select-option${active ? ' is-active' : ''}`}
                onClick={() => {
                  setOpen(false)
                  if (opt.value !== value) onChange(opt.value)
                }}
              >
                <span className="settings-select-option-copy">
                  <strong>{opt.label}</strong>
                  {opt.description ? <small>{opt.description}</small> : null}
                </span>
                {active ? <CheckIcon aria-hidden className="settings-select-check size-3.5" /> : null}
              </button>
            )
          })}
        </AnchorMenu>
      ) : null}
    </>
  )
}

const MEMBER_ROLE_OPTIONS: ReadonlyArray<SettingsSelectOption<'owner' | 'admin' | 'member' | 'viewer'>> = [
  { value: 'owner', label: '所有者', description: '转让空间所有权' },
  { value: 'admin', label: '管理员', description: '管理成员、设置与空间规则' },
  { value: 'member', label: '成员', description: '空间成员' },
  { value: 'viewer', label: '访客', description: '访客' },
]

const INVITE_ROLE_OPTIONS: ReadonlyArray<SettingsSelectOption<'viewer' | 'member'>> = [
  { value: 'member', label: '成员', description: '空间成员' },
  { value: 'viewer', label: '访客', description: '访客' },
]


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
      error: err instanceof Error ? err.message : '无法读取账号',
    }
  }
}

export function ShellSettingsCollab({ panel = 'members' }: { panel?: 'workspace' | 'members' }) {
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
        setError(err instanceof Error ? err.message : '无法读取工作区')
      })
    }
    sync()
    return onAppEvents(['biu:workspace-profile', 'biu:account-token'], sync)
  }, [panel, token, workspaceId, loadWorkspace])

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
      .catch((err) => setError(err instanceof Error ? err.message : '保存空间头像失败'))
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
      .catch((err) => setError(err instanceof Error ? err.message : '移除成员失败'))
  }

  return (
    <section className="settings-account" data-testid="settings-collab">
      <header className="settings-account-head">
        <h3 className="settings-account-title">{panel === 'workspace' ? '空间设置' : '成员设置'}</h3>
        <p className="settings-muted settings-account-lead">
          {panel === 'workspace'
            ? '设置当前选中的空间。空间切换和新建空间请使用左上角菜单。'
            : '管理当前空间的成员角色、邀请方式与在线状态。'}
        </p>
      </header>
      {error ? <p className="settings-account-error" data-testid="settings-collab-error">{error}</p> : null}
      {panel === 'workspace' ? (
      <>
      <div className="settings-account-row">
        <div className="settings-account-copy">
          <span className="settings-account-label">空间头像</span>
          <p className="settings-muted settings-account-hint">
            {canManage ? '设置当前空间的头像，将展示在侧边栏与空间数据入口。' : '只有空间所有者或管理员可以修改空间头像。'}
          </p>
        </div>
        <div className="settings-account-photo is-compact">
          <button
            type="button"
            className="settings-account-avatar is-compact"
            data-testid="settings-workspace-avatar"
            title={canManage ? '更换空间头像' : '空间头像'}
            aria-label="更换空间头像"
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
              恢复默认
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
                .catch((err) => setError(err instanceof Error ? err.message : '无法读取头像图片'))
            }}
          />
        </div>
      </div>
      <div className="settings-account-row is-stacked settings-avatar-studio" data-testid="settings-workspace-avatar-studio">
        <div className="settings-avatar-group">
          <div className="settings-avatar-group-head">
            <span className="settings-account-label">预设头像</span>
          </div>
          <div className="settings-avatar-swatches" role="group" aria-label="空间预设头像">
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
                  aria-label={`选择${preset.label}空间头像`}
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
            .catch((err) => setError(err instanceof Error ? err.message : '保存失败'))
        }}
      >
        <div className="settings-account-copy">
          <label className="settings-account-label" htmlFor="settings-collab-workspace">空间名称</label>
          <p className="settings-muted settings-account-hint" data-testid="settings-current-workspace">
            {canManage ? '修改当前选中空间的名称。' : '只有空间所有者或管理员可以修改名称。'}
          </p>
        </div>
        <div className="settings-account-actions">
          <input
            id="settings-collab-workspace"
            className="settings-account-input"
            value={workspaceName}
            maxLength={40}
            placeholder="空间名称"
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
            保存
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
            .catch((err) => setError(err instanceof Error ? err.message : '删除空间失败'))
        }}
      >
        <div className="settings-account-copy">
          <label className="settings-account-label" htmlFor="settings-workspace-delete-name">删除空间</label>
          <p className="settings-muted settings-account-hint">
            删除后无法恢复。请重新输入空间名称「{savedWorkspaceName}」确认。该空间下的页面、任务、代理和其他数据会永久删除。
          </p>
        </div>
        <div className="settings-account-actions">
          <input
            id="settings-workspace-delete-name"
            className="settings-account-input"
            value={deleteName}
            maxLength={40}
            placeholder="输入空间名称"
            data-testid="settings-workspace-delete-name"
            onChange={(event) => setDeleteName(event.target.value)}
          />
          <button
            type="submit"
            className="settings-account-action is-danger"
            disabled={!token || !workspaceId || deleteName !== savedWorkspaceName}
            data-testid="settings-workspace-delete"
          >
            删除空间
          </button>
        </div>
      </form>
      ) : null}
      </>
      ) : null}
      {panel === 'members' ? (
      <>
      <form
        className="settings-account-row settings-members-section"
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
            .catch((err) => setError(err instanceof Error ? err.message : '邀请失败'))
        }}
      >
        <div className="settings-account-copy">
          <div className="settings-member-section-head">
            <label className="settings-account-label" htmlFor="settings-collab-invite">空间成员</label>
            {members.length ? <span className="settings-member-count">{members.length}</span> : null}
          </div>
          <p className="settings-muted settings-account-hint">
            所有者管理管理员；管理员可以邀请和移除普通成员。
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
                    <strong title={row.name || row.email}>{row.name || row.email || '未命名成员'}</strong>
                    {row.email && row.email !== row.name ? <small title={row.email}>{row.email}</small> : null}
                  </span>
                </span>
                <span className="settings-member-controls">
                  {canChangeRoles && row.role !== 'owner' ? (
                  <SettingsSelect
                    className="settings-member-role"
                    ariaLabel={`修改 ${row.name || row.email} 的角色`}
                    testId={`settings-member-role-${row.id}`}
                    value={row.role === 'admin' || row.role === 'viewer' ? row.role : 'member'}
                    options={MEMBER_ROLE_OPTIONS}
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
                        .catch((err) => setError(err instanceof Error ? err.message : '修改角色失败'))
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
                    移除
                  </button>
                  ) : null}
                </span>
              </li>
            )) : <li className="settings-muted settings-member-empty">当前空间还没有其他成员。</li>}
          </ul>
        </div>
        {canManage ? (
          <div className="settings-member-invite">
            <div className="settings-member-invite-block">
              <div className="settings-member-invite-copy">
                <p className="settings-account-label">邀请成员</p>
                <p className="settings-muted settings-account-hint">通过登录邮箱直接将已有账号加入空间。</p>
              </div>
              <div className="settings-member-invite-row">
                <input
                  id="settings-collab-invite"
                  className="settings-account-input"
                  value={inviteId}
                  placeholder="成员的登录邮箱"
                  type="email"
                  data-testid="settings-collab-invite"
                  onChange={(event) => setInviteId(event.target.value)}
                />
                <button type="submit" className="settings-account-action" disabled={!token || !workspaceId || !inviteId.trim()}>
                  邀请
                </button>
              </div>
            </div>
            <div className="settings-member-invite-block">
              <div className="settings-member-invite-copy">
                <p className="settings-account-label">邀请链接</p>
                <p className="settings-muted settings-account-hint">选择默认权限并生成 7 天有效的加入链接。</p>
              </div>
              <div className="settings-member-invite-row is-link-row">
                <SettingsSelect
                  className="settings-invite-role"
                  ariaLabel="邀请链接角色"
                  testId="settings-invite-role"
                  value={inviteRole}
                  options={INVITE_ROLE_OPTIONS}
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
                      .catch((err) => setError(err instanceof Error ? err.message : '生成邀请链接失败'))
                  }}
                >
                  {inviteCopied ? '已复制链接' : '生成链接'}
                </button>
              </div>
              {workspaceInviteUrl ? (
                <div className="settings-member-invite-url-row">
                  <input
                    className="settings-account-input settings-member-invite-url"
                    aria-label="空间邀请链接"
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
                    <span>{inviteCopied ? '已复制' : '复制'}</span>
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </form>
      <div className="settings-account-row">
        <div className="settings-account-copy">
          <div className="settings-member-section-head">
            <p className="settings-account-label">正在看</p>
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
            }) : <li className="settings-muted">打开工作区后，30 秒内有心跳的人会出现在这里。</li>}
          </ul>
        </div>
      </div>
      </>
      ) : null}
      {pendingRemove ? (
        <ConfirmDialog
          title="移除空间成员"
          message={<>确定将“{pendingRemove.name || pendingRemove.email || '该成员'}”移出当前空间吗？移除后，对方将无法继续访问空间数据。</>}
          confirmLabel="移除成员"
          danger
          testId="settings-member-remove-dialog"
          onCancel={() => setPendingRemove(null)}
          onConfirm={removePendingMember}
        />
      ) : null}
      {pendingTransferOwner ? (
        <ConfirmDialog
          title="移交空间所有者"
          message={(
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <p style={{ margin: 0 }}>
                确定将空间「{savedWorkspaceName}」的所有者移交给「{pendingTransferOwner.name || pendingTransferOwner.email || '该成员'}」吗？移交后你将降级为管理员，且<strong>此操作不可撤回</strong>。
              </p>
              <input
                type="text"
                className="settings-account-input"
                value={transferConfirmName}
                placeholder={`请输入空间名称「${savedWorkspaceName}」以确认`}
                aria-label="输入空间名称以确认移交"
                data-testid="settings-member-transfer-owner-input"
                onChange={(event) => setTransferConfirmName(event.target.value)}
              />
            </div>
          )}
          confirmLabel="确认移交"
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
              .catch((err) => setError(err instanceof Error ? err.message : '移交所有者失败'))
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

type WorkspaceCollectionPermission = {
  allowExternalShare: boolean
  allowEditShare?: boolean
}

type WorkspacePermissionPolicyState = {
  allowExternalShare: boolean
  collections: Record<string, WorkspaceCollectionPermission>
}

const WORKSPACE_PERMISSION_COLLECTIONS: ReadonlyArray<{
  path: string
  label: string
  desc: string
}> = [
  { path: '/pages', label: '页面', desc: '文档、知识库与页面内容' },
  { path: '/agents', label: '代理', desc: '可查看=看记录+Fork · 可编辑=改名与配置（不可对话） · 仅创建者本人可直接对话执行' },
  { path: '/tags', label: '标签', desc: '全局标签定义、属性结构与三视图模板' },
  { path: '/plugins', label: '插件', desc: '扩展插件与能力包' },
  { path: '/skills', label: '技能', desc: '可复用的提示与技能定义' },
  { path: '/mcp', label: 'MCP', desc: '外部工具服务连接配置' },
]

function defaultClientWorkspacePolicy(): WorkspacePermissionPolicyState {
  return {
    allowExternalShare: true,
    collections: {
      '/pages': { allowExternalShare: true },
      '/agents': { allowExternalShare: true, allowEditShare: true },
      '/tags': { allowExternalShare: true },
      '/plugins': { allowExternalShare: true },
      '/skills': { allowExternalShare: true },
      '/mcp': { allowExternalShare: true },
    },
  }
}

async function fetchWorkspacePermissionsData(token: string): Promise<
  | {
      ok: true
      activeId: string
      workspaceName: string
      workspaceLocation: 'device' | 'cloud'
      policy?: WorkspacePermissionPolicyState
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
      policy?: WorkspacePermissionPolicyState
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
    return { ok: false, error: err instanceof Error ? err.message : '读取空间权限设置失败' }
  }
}

async function patchWorkspacePermissionsData(
  token: string,
  workspaceId: string,
  patch: Record<string, unknown>,
): Promise<{ ok: true; policy?: WorkspacePermissionPolicyState } | { ok: false; error: string }> {
  try {
    const res = (await accountFetch(token, `/api/account/workspaces/${encodeURIComponent(workspaceId)}/permissions`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    })) as { policy?: WorkspacePermissionPolicyState; canEdit?: boolean }
    return { ok: true, policy: res.policy }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '更新权限设置失败' }
  }
}

export function ShellSettingsPermissions() {
  const [token] = useState(() => readStorageString(ACCOUNT_KEY) ?? '')
  const [workspaceId, setWorkspaceId] = useState('')
  const [workspaceName, setWorkspaceName] = useState('')
  const [workspaceLocation, setWorkspaceLocation] = useState<'device' | 'cloud'>('device')
  const [policy, setPolicy] = useState<WorkspacePermissionPolicyState>(() => defaultClientWorkspacePolicy())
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

  const patchPolicy = async (patch: Record<string, unknown>, message = '已保存权限设置') => {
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
      <h3 className="settings-account-title">空间权限</h3>
      <p className="settings-muted" style={{ marginTop: -4, marginBottom: 14 }}>
        统一控制当前工作区{workspaceName ? `「${workspaceName}」` : ''}内各类型数据的外部分享与高风险权限开关。
        {workspaceLocation === 'device' ? '（本机空间无多成员协作，以下策略在云端空间生效。）' : ''}
      </p>
      {error ? <p className="settings-error" role="alert">{error}</p> : null}
      {notice ? <p className="settings-muted" style={{ color: 'var(--biu-color-emphasis)' }}>{notice}</p> : null}
      {!loading && !canEdit && workspaceLocation === 'cloud' ? (
        <p className="settings-muted" style={{ marginBottom: 12 }}>
          当前账号非空间管理员，仅可查看以下权限配置。
        </p>
      ) : null}

      <div className="settings-card" style={{ display: 'flex', flexDirection: 'column', gap: 14, marginBottom: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <div>
            <div style={{ fontWeight: 600, fontSize: 13 }}>允许分享到外部（全局总开关）</div>
            <div className="settings-muted" style={{ fontSize: 12, marginTop: 2 }}>
              关闭后，空间内所有数据类型均不可创建公开外链、邀请外部协作者或生成临时访客链接。
            </div>
          </div>
          {renderSwitch(
            policy.allowExternalShare,
            '允许分享到外部',
            'settings-perm-allow-external',
            (next) => void patchPolicy({ allowExternalShare: next }, next ? '已开启空间外部分享' : '已关闭空间外部分享'),
          )}
        </div>
      </div>

      <h4 style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>按数据类型详细权限</h4>
      <div className="settings-card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {WORKSPACE_PERMISSION_COLLECTIONS.map((item, idx) => {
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
                  <span className="settings-muted" style={{ fontSize: 12 }}>外部分享</span>
                  {renderSwitch(
                    externalEffective,
                    `${item.label}允许外部分享`,
                    `settings-perm-ext-${item.path.replace(/^\//, '')}`,
                    (next) =>
                      void patchPolicy(
                        { collections: { [item.path]: { allowExternalShare: next } } },
                        `已${next ? '开启' : '关闭'}「${item.label}」外部分享`,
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
                    <span className="settings-muted" style={{ fontSize: 12 }}>允许分享为可编辑（改名/改配置，不可对话）</span>
                    {renderSwitch(
                      colPolicy.allowEditShare !== false,
                      '代理允许分享为可编辑',
                      'settings-perm-agents-edit',
                      (next) =>
                        void patchPolicy(
                          { collections: { '/agents': { allowEditShare: next } } },
                          `已${next ? '开启' : '关闭'}代理可编辑分享`,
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
