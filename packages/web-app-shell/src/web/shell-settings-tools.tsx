import { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import * as Select from '@radix-ui/react-select'
import './shell-settings-panes.css'
import './locales/index.ts'
import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import { overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { apiFetch, translateApiError } from '@biu/web-client/api-client'
import { getLocale, t as i18nT, type LocalePreference } from '@biu/public-i18n'
import { useI18n, useT } from '@biu/public-i18n/react'
import {
  ArrowPathIcon,
  CheckIcon,
  ChevronDownIcon,
  ClipboardDocumentIcon,
  EyeIcon,
  EyeSlashIcon,
} from '@heroicons/react/16/solid'
import { ConfirmDialog } from '@biu/biu-ui/confirm-dialog'
import { chromeIcon } from './chrome-icon.ts'
import { accountFetch, readAccountToken } from './shell-account-api.ts'

const LANGUAGE_OPTIONS: ReadonlyArray<{ id: LocalePreference; labelKey: string; descKey: string }> = [
  { id: 'system', labelKey: 'appearance.language.system', descKey: 'settings.language.option.systemDesc' },
  { id: 'zh-CN', labelKey: 'appearance.language.zhCN', descKey: 'settings.language.option.zhCNDesc' },
  { id: 'en-US', labelKey: 'appearance.language.enUS', descKey: 'settings.language.option.enUSDesc' },
]

export function ShellSettingsLanguage() {
  const { t, locale, preference, setPreference } = useI18n('shell')
  const [open, setOpen] = useState(false)
  const selected = LANGUAGE_OPTIONS.find((opt) => opt.id === preference) ?? LANGUAGE_OPTIONS[0]

  const pickLanguage = (next: LocalePreference) => {
    const applied = setPreference(next)
    if (typeof window !== 'undefined') {
      const biuLocale = (window as unknown as { biuLocale?: { setLocale?: (loc: string) => void } }).biuLocale
      biuLocale?.setLocale?.(applied || getLocale())
    }
  }

  return (
    <section className="settings-account" data-testid="settings-language">
      <header className="settings-account-head">
        <h3 className="settings-account-title">{t('settings.language.title')}</h3>
        <p className="settings-muted settings-account-lead">{t('settings.language.lead')}</p>
      </header>
      <div className="settings-account-row">
        <div className="settings-account-copy">
          <p className="settings-account-label">{t('appearance.language.label')}</p>
          <p className="settings-muted settings-account-hint">{t('appearance.language.hint')}</p>
        </div>
        <Select.Root
          open={open}
          onOpenChange={setOpen}
          value={preference}
          onValueChange={(next) => {
            if (next !== preference) pickLanguage(next as LocalePreference)
          }}
        >
          <Select.Trigger
            aria-label={t('appearance.language.ariaLabel')}
            data-testid="settings-language-select"
            className={`settings-select-trigger settings-language-select${open ? ' is-open' : ''}`}
          >
            <span className="settings-select-value">
              <Select.Value>{t(selected.labelKey)}</Select.Value>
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
              align="end"
              aria-label={t('appearance.language.ariaLabel')}
              className="settings-select-menu"
              style={{ minWidth: 232, zIndex: overlayZ(420) }}
            >
              <Select.Viewport>
                {LANGUAGE_OPTIONS.map((opt) => {
                  const active = opt.id === preference
                  return (
                    <Select.Item
                      key={opt.id}
                      value={opt.id}
                      data-testid={`settings-language-${opt.id}`}
                      className={`settings-select-option${active ? ' is-active' : ''}`}
                    >
                      <Select.ItemText asChild>
                        <span className="settings-select-option-copy">
                          <strong>{t(opt.labelKey)}</strong>
                          <small>{t(opt.descKey)}</small>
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
      </div>
      <div className="settings-account-row">
        <div className="settings-account-copy">
          <p className="settings-account-label">{t('settings.language.currentLabel')}</p>
          <p className="settings-muted settings-account-hint" data-testid="settings-language-active">
            {locale === 'en-US' ? t('settings.language.activeEnUS') : t('settings.language.activeZhCN')}
          </p>
        </div>
      </div>
    </section>
  )
}

const LazyAppearanceStudioSection = lazy(() =>
  import('./appearance-studio.tsx').then((m) => ({ default: m.AppearanceStudioSection })),
)

export function ShellSettingsAppearance() {
  return (
    <Suspense fallback={null}>
      <LazyAppearanceStudioSection />
    </Suspense>
  )
}

const KBD_LABEL: Record<string, string> = {
  cmd: '⌘',
  shift: '⇧',
  up: '↑',
  down: '↓',
  left: '←',
  right: '→',
  enter: 'Enter',
  tab: 'Tab',
  esc: 'Esc',
  delete: 'Delete',
  home: 'Home',
  end: 'End',
  backslash: '\\',
}

const KBD_PATH: Record<string, string> = {
  cmd: 'M6 6H4.25A1.75 1.75 0 1 1 6 4.25V6zm0 0h4m0 0h1.75A1.75 1.75 0 1 0 10 4.25V6m0 0v4m0 0h1.75A1.75 1.75 0 1 1 10 11.75V10m0 0H6m0 0H4.25A1.75 1.75 0 1 0 6 11.75V10m0 0V6',
  shift: 'M8 3.2 13.4 9H10.5v3.8H5.5V9H2.6z',
  up: 'M4 9.5 8 5.5l4 4',
  down: 'M4 6.5 8 10.5l4-4',
  left: 'M9.5 4 5.5 8l4 4',
  right: 'M6.5 4 10.5 8l-4 4',
  enter: 'M11.2 3.4v5.4H4.4m0 0 2.3-2.3M4.4 8.8l2.3 2.3',
  tab: 'M2.6 8h7.2m0 0-2.1-2.1M9.8 8 7.7 10.1M13.4 4.2v7.6',
  delete: 'M6.1 4.2h7.2v7.6H6.1L3.2 8zM8 6.5l3 3m0-3-3 3',
}

function SettingsKbdIcon({ name }: { name: string }) {
  const d = KBD_PATH[name]
  if (!d) return <>{KBD_LABEL[name] ?? name}</>
  return (
    <svg viewBox="0 0 16 16" aria-hidden>
      <path
        d={d}
        fill={name === 'shift' ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth={name === 'shift' ? 0 : 1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function SettingsKbd({ keys }: { keys: string[] }) {
  return (
    <span className="settings-kbd">
      {keys.map((key, index) =>
        key === '/' ? (
          <span key={`${key}-${index}`} className="settings-kbd-or">
            /
          </span>
        ) : (
          <kbd key={`${key}-${index}`} data-kbd={key} title={KBD_LABEL[key] ?? key}>
            <SettingsKbdIcon name={key} />
          </kbd>
        ),
      )}
    </span>
  )
}

export function ShellSettingsShortcuts() {
  const t = useT('shell')
  return (
    <section className="settings-account" data-testid="settings-shortcuts">
      <header className="settings-account-head">
        <h3 className="settings-account-title">{t('shortcuts.title')}</h3>
        <p className="settings-muted settings-account-lead">{t('shortcuts.lead')}</p>
      </header>
      <h4 className="settings-pane-subtitle">{t('shortcuts.global')}</h4>
      <ul className="settings-shortcut-list">
        <li>
          <span>{t('shortcuts.search')}</span>
          <SettingsKbd keys={['cmd', 'F', '/', 'cmd', 'shift', 'F']} />
        </li>
        <li>
          <span>{t('shortcuts.quickPick')}</span>
          <SettingsKbd keys={['cmd', '2']} />
        </li>
        <li>
          <span>{t('shortcuts.sendToSession')}</span>
          <SettingsKbd keys={['cmd', 'L']} />
        </li>
        <li>
          <span>{t('shortcuts.togglePanes')}</span>
          <SettingsKbd keys={['cmd', 'backslash']} />
        </li>
        <li>
          <span>{t('shortcuts.toggleUiAnnotator')}</span>
          <SettingsKbd keys={['cmd', 'shift', '.']} />
        </li>
      </ul>
      <h4 className="settings-pane-subtitle">{t('shortcuts.table')}</h4>
      <p className="settings-muted settings-pane-lead">{t('shortcuts.tableLead')}</p>
      <ul className="settings-shortcut-list">
        <li>
          <span>{t('shortcuts.moveCell')}</span>
          <SettingsKbd keys={['up', 'down', 'left', 'right']} />
        </li>
        <li>
          <span>{t('shortcuts.toggleSubRows')}</span>
          <SettingsKbd keys={['shift', 'right', '/', 'shift', 'left']} />
        </li>
        <li>
          <span>{t('shortcuts.nextPrevCell')}</span>
          <SettingsKbd keys={['tab', '/', 'shift', 'tab']} />
        </li>
        <li>
          <span>{t('shortcuts.rowStartEnd')}</span>
          <SettingsKbd keys={['home', '/', 'end']} />
        </li>
        <li>
          <span>{t('shortcuts.edit')}</span>
          <SettingsKbd keys={['enter']} />
        </li>
        <li>
          <span>{t('shortcuts.create')}</span>
          <SettingsKbd keys={['shift', 'enter']} />
        </li>
        <li>
          <span>{t('shortcuts.breadcrumbUp')}</span>
          <SettingsKbd keys={['cmd', 'left']} />
        </li>
        <li>
          <span>{t('shortcuts.openHere')}</span>
          <SettingsKbd keys={['cmd', 'enter']} />
        </li>
        <li>
          <span>{t('shortcuts.openRight')}</span>
          <SettingsKbd keys={['cmd', 'shift', 'enter']} />
        </li>
        <li>
          <span>{t('shortcuts.typeToEdit')}</span>
          <span className="settings-kbd">{t('shortcuts.typeToEditKey')}</span>
        </li>
        <li>
          <span>{t('shortcuts.clearCell')}</span>
          <SettingsKbd keys={['delete']} />
        </li>
        <li>
          <span>{t('shortcuts.enterActionCol')}</span>
          <SettingsKbd keys={['up', 'down', 'left', 'right']} />
        </li>
        <li>
          <span>{t('shortcuts.runActionCol')}</span>
          <SettingsKbd keys={['enter']} />
        </li>
        <li>
          <span>{t('shortcuts.exitEdit')}</span>
          <SettingsKbd keys={['esc']} />
        </li>
      </ul>
    </section>
  )
}

type McpHostInfo = {
  url: string
  localUrl?: string
  bind?: string
  token: string
  tools?: string[]
  clients?: Record<string, unknown>
  note?: string
  online?: boolean
  workspaceId?: string
  credentialId?: string
}

function mcpSnippet(info: McpHostInfo) {
  const headers: Record<string, string> = { Authorization: `Bearer ${info.token}` }
  if (!info.online && info.workspaceId) headers['x-biu-workspace-id'] = info.workspaceId
  return JSON.stringify({ mcpServers: { biu: { url: info.url, headers } } }, null, 2)
}

async function rotateMcpHostToken(
  info: McpHostInfo,
  allowedTools: string[],
): Promise<{ ok: true; nextInfo: McpHostInfo; online: boolean } | { ok: false; error: string }> {
  try {
    if (info.online) {
      const token = readAccountToken()
      if (info.credentialId) {
        const q = info.workspaceId ? `?workspaceId=${encodeURIComponent(info.workspaceId)}` : ''
        await accountFetch(token, `/api/account/mcp/credentials/${encodeURIComponent(info.credentialId)}${q}`, { method: 'DELETE' })
      }
      const created = await accountFetch(token, '/api/account/mcp/credentials', {
        method: 'POST',
        body: JSON.stringify({ workspaceId: info.workspaceId, expiresInHours: 24 * 90, allowedTools }),
      })
      return {
        ok: true,
        online: true,
        nextInfo: {
          ...info,
          token: String(created.token ?? ''),
          credentialId: String(created.id ?? ''),
        },
      }
    }
    const res = await apiFetch('/api/mcp/rotate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${info.token}` },
    })
    const data = (await res.json()) as McpHostInfo & { error?: string; code?: string }
    if (!res.ok) return { ok: false, error: translateApiError({ status: res.status, body: data }, i18nT('shell:mcp.rotateFailed')) }
    return {
      ok: true,
      online: false,
      nextInfo: {
        url: data.url,
        localUrl: data.localUrl ?? info.localUrl,
        bind: data.bind,
        token: data.token,
        tools: info.tools,
        clients: data.clients,
        note: info.note,
        workspaceId: data.workspaceId ?? info.workspaceId,
      },
    }
  } catch (err) {
    return { ok: false, error: translateApiError(err, i18nT('shell:mcp.rotateFailed')) }
  }
}

export function ShellSettingsMcp(_props?: { onLeave?: () => void }) {
  const { t, locale } = useI18n('shell')
  const [info, setInfo] = useState<McpHostInfo | null>(null)
  const [error, setError] = useState('')
  const [reveal, setReveal] = useState(false)
  const [copied, setCopied] = useState('')
  const [rotating, setRotating] = useState(false)
  const [confirmRotate, setConfirmRotate] = useState(false)
  const [allowedTools, setAllowedTools] = useState<string[]>([])
  const [credentials, setCredentials] = useState<Array<Record<string, unknown>>>([])
  const [auditEvents, setAuditEvents] = useState<Array<Record<string, unknown>>>([])

  const loadCredentialData = useCallback((workspaceId: string) => {
    const token = readAccountToken()
    void Promise.all([
      accountFetch(token, `/api/account/mcp/credentials?workspaceId=${encodeURIComponent(workspaceId)}`),
      accountFetch(token, `/api/account/mcp/audit?workspaceId=${encodeURIComponent(workspaceId)}`).catch(() => ({ events: [] })),
    ]).then(([credentialsBody, auditBody]) => {
      setCredentials((credentialsBody.credentials as Array<Record<string, unknown>>) ?? [])
      setAuditEvents((auditBody.events as Array<Record<string, unknown>>) ?? [])
    })
  }, [])

  const load = useCallback(() => {
    void apiFetch('/api/mcp/info')
      .then(async (res) => {
        const data = (await res.json()) as McpHostInfo & { error?: string; code?: string }
        if (!res.ok) throw new Error(translateApiError({ status: res.status, body: data }, t('mcp.loadFailed')))
        setInfo({
          url: data.url,
          localUrl: data.localUrl,
          bind: data.bind,
          token: data.token,
          tools: data.tools,
          clients: data.clients,
          note: data.note,
          online: data.online,
          workspaceId: data.workspaceId,
        })
        if (data.online) {
          setAllowedTools(data.tools ?? [])
        }
        if (data.online && data.workspaceId) loadCredentialData(data.workspaceId)
        setError('')
      })
      .catch((err) => setError(translateApiError(err, t('mcp.loadFailed'))))
  }, [loadCredentialData, t])

  useEffect(() => {
    load()
  }, [load])

  async function copy(key: string, text: string) {
    setError('')
    const ok = await copyTextToClipboard(text)
    if (ok) {
      setCopied(key)
      window.setTimeout(() => setCopied((prev) => (prev === key ? '' : prev)), 1600)
    } else {
      setError(t('mcp.copyFailed'))
    }
  }

  async function rotate() {
    if (!info || rotating) return
    setConfirmRotate(false)
    setRotating(true)
    const result = await rotateMcpHostToken(info, allowedTools)
    if (result.ok) {
      setInfo(result.nextInfo)
      if (result.online) {
        setReveal(true)
        loadCredentialData(String(info.workspaceId ?? ''))
      }
      setError('')
    } else {
      setError(result.error)
    }
    setRotating(false)
  }

  const tokenShown = info ? (reveal ? info.token : '•'.repeat(Math.min(28, info.token.length))) : ''

  return (
    <section className="settings-account settings-mcp" data-testid="settings-mcp">
      <header className="settings-account-head">
        <h3 className="settings-account-title">{t('mcp.title')}</h3>
        <p className="settings-muted settings-account-lead">
          {info?.online
            ? t('mcp.leadOnline')
            : t('mcp.leadLocal')}
        </p>
      </header>
      {error ? (
        <p className="settings-muted settings-mcp-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="settings-mcp-subtitle-row">
        <h4 className="settings-pane-subtitle">{t('mcp.connection')}</h4>
        <button
          type="button"
          className="settings-mcp-copy-config"
          disabled={!info?.token}
          data-testid="settings-mcp-copy-config"
          onClick={() => info && void copy('config', mcpSnippet(info))}
        >
          {copied === 'config' ? <CheckIcon className="size-3.5" /> : <ClipboardDocumentIcon className="size-3.5" />}
          <span>{copied === 'config' ? t('mcp.copied') : t('mcp.copyConfig')}</span>
        </button>
      </div>
      <div className="settings-mcp-fields">
        <label className="settings-mcp-field">
          <span>{info?.online ? t('mcp.cloudUrl') : t('mcp.lanUrl')}</span>
          <div className="settings-mcp-field-row">
            <input readOnly value={info?.url ?? ''} data-testid="settings-mcp-url" className="settings-mcp-input" />
            <button
              type="button"
              className="settings-mcp-icon-btn"
              disabled={!info?.token}
              data-testid="settings-mcp-copy-url"
              title={copied === 'url' ? t('mcp.copied') : t('mcp.copyUrl')}
              aria-label={copied === 'url' ? t('mcp.copied') : t('mcp.copyUrl')}
              onClick={() => info && void copy('url', info.url)}
            >
              {copied === 'url' ? <CheckIcon className="size-4" /> : <ClipboardDocumentIcon className="size-4" />}
            </button>
          </div>
        </label>
        {info?.localUrl && info.localUrl !== info.url ? (
          <label className="settings-mcp-field">
            <span>{t('mcp.localUrl')}</span>
            <div className="settings-mcp-field-row">
              <input readOnly value={info.localUrl} data-testid="settings-mcp-local-url" className="settings-mcp-input" />
            </div>
          </label>
        ) : null}
        <label className="settings-mcp-field">
          <span>{t('mcp.token')}</span>
          <div className="settings-mcp-field-row">
            <input
              readOnly
              value={tokenShown}
              data-testid="settings-mcp-token"
              className="settings-mcp-input"
              spellCheck={false}
            />
            <button
              type="button"
              className="settings-mcp-icon-btn"
              disabled={!info?.token}
              data-testid="settings-mcp-reveal"
              title={reveal ? t('mcp.hideToken') : t('mcp.showToken')}
              aria-label={reveal ? t('mcp.hideToken') : t('mcp.showToken')}
              onClick={() => setReveal((on) => !on)}
            >
              {reveal ? <EyeSlashIcon className="size-4" /> : <EyeIcon className="size-4" />}
            </button>
            <button
              type="button"
              className="settings-mcp-icon-btn"
              disabled={!info}
              data-testid="settings-mcp-copy-token"
              title={copied === 'token' ? t('mcp.copied') : t('mcp.copyToken')}
              aria-label={copied === 'token' ? t('mcp.copied') : t('mcp.copyToken')}
              onClick={() => info && void copy('token', info.token)}
            >
              {copied === 'token' ? <CheckIcon className="size-4" /> : <ClipboardDocumentIcon className="size-4" />}
            </button>
          </div>
        </label>
        <div className="settings-mcp-actions">
          <button
            type="button"
            className="settings-mcp-rotate"
            disabled={!info || rotating}
            data-testid="settings-mcp-rotate"
            onClick={() => setConfirmRotate(true)}
          >
            {rotating ? t('mcp.rotating') : info?.token ? t('mcp.rotateToken') : t('mcp.generateToken')}
          </button>
        </div>
      </div>
      {info?.online ? (
        <>
          <h4 className="settings-pane-subtitle">{t('mcp.allowedTools')}</h4>
          <div className="settings-mcp-grid" data-testid="settings-mcp-allowed-tools">
            {(info.tools ?? []).map((tool) => (
              <label key={tool} className="settings-mcp-card settings-mcp-tool-card">
                <input
                  type="checkbox"
                  checked={allowedTools.includes(tool)}
                  onChange={(event) =>
                    setAllowedTools((current) =>
                      event.target.checked ? [...new Set([...current, tool])] : current.filter((name) => name !== tool),
                    )
                  }
                />
                <code>{tool}</code>
              </label>
            ))}
          </div>
          <h4 className="settings-pane-subtitle">{t('mcp.credentials')}</h4>
          <div className="settings-mcp-fields" data-testid="settings-mcp-credentials">
            {credentials.map((credential) => (
              <div className="settings-mcp-field-row" key={String(credential.id)}>
                <code>{String(credential.id)}</code>
                <span className="settings-muted">
                  {credential.revoked_at
                    ? t('mcp.revoked')
                    : t('mcp.expiresAt', { time: new Date(Number(credential.expires_at)).toLocaleString(locale) })}
                </span>
                {!credential.revoked_at ? (
                  <button
                    type="button"
                    className="settings-mcp-rotate"
                    onClick={() => {
                      const q = info.workspaceId ? `?workspaceId=${encodeURIComponent(info.workspaceId)}` : ''
                      void accountFetch(readAccountToken(), `/api/account/mcp/credentials/${encodeURIComponent(String(credential.id))}${q}`, { method: 'DELETE' })
                        .then(() => loadCredentialData(String(info.workspaceId ?? '')))
                    }}
                  >
                    {t('mcp.revoke')}
                  </button>
                ) : null}
              </div>
            ))}
          </div>
          <h4 className="settings-pane-subtitle">{t('mcp.recentCalls')}</h4>
          <div className="settings-mcp-fields" data-testid="settings-mcp-audit">
            {auditEvents.map((event) => (
              <div className="settings-mcp-field-row" key={String(event.id)}>
                <code>{String(event.tool_name)}</code>
                <span className="settings-muted">{event.success ? t('mcp.success') : t('mcp.failure')}</span>
                <span className="settings-muted">{new Date(Number(event.created_at)).toLocaleString(locale)}</span>
              </div>
            ))}
          </div>
        </>
      ) : null}
      {confirmRotate ? (
        <ConfirmDialog
          title={info?.token ? t('mcp.rotateDialogTitle') : t('mcp.generateDialogTitle')}
          message={info?.token ? t('mcp.rotateDialogMsg') : t('mcp.generateDialogMsg')}
          confirmLabel={info?.token ? t('mcp.rotateConfirm') : t('mcp.generateConfirm')}
          danger
          testId="settings-mcp-rotate-dialog"
          onCancel={() => setConfirmRotate(false)}
          onConfirm={() => void rotate()}
        />
      ) : null}
    </section>
  )
}
