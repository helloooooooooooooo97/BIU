import { useEffect, useRef, useState } from 'react'
import './shell-settings-panes.css'
import './locales/index.ts'
import { apiFetch } from '@biu/web-client/api-client'
import { buildContractPath, callApiResult } from '@biu/web-client/typed-api'
import { getLocale, t as i18nT, type Locale } from '@biu/public-i18n'
import { useI18n } from '@biu/public-i18n/react'
import { PLUGIN_CONTRACTS } from '@biu/types/api-contracts'
import { ensureStyleTag } from '@biu/biu-ui/style-tag'

export interface PublicSubmissionDto {
  id: string
  pluginId: string
  versionHash: string
  versionLabel: string
  workspaceId: string
  submittedBy: string
  submitterName: string
  note: string
  status: 'pending' | 'approved' | 'rejected' | 'revoked'
  promoteBuiltin: boolean
  reviewedBy: string
  reviewNote: string
  manifest: Record<string, unknown>
  createdAt: number
  reviewedAt: number
}

export interface PublicPluginAdminItem {
  pluginId: string
  name: string
  blurb: string
  authorName: string
  builtin: boolean
  takedown: { active: boolean; reason: string; by: string; at: number } | null
  versions: Array<{
    versionHash: string
    versionLabel: string
    approvedBy: string
    approvedAt: number
  }>
}

interface AdminPublicPluginsResponse {
  submissions: PublicSubmissionDto[]
  publicPlugins: PublicPluginAdminItem[]
}

const STYLE_ID = 'biu-settings-public-plugins-style'
const STYLE_CSS = `
.biu-pub-root{display:flex;flex-direction:column;gap:14px;color:var(--biu-color-text);font-size:12.5px}
.biu-pub-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.biu-pub-tabs{display:inline-flex;gap:6px;flex-wrap:wrap}
.biu-pub-tab{padding:5px 11px;border-radius:8px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:transparent;color:var(--biu-color-text-muted);font:inherit;font-size:12px;cursor:pointer}
.biu-pub-tab.is-active{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted);color:var(--biu-color-emphasis);font-weight:600}
.biu-pub-list{display:flex;flex-direction:column;gap:10px}
.biu-pub-card{display:flex;flex-direction:column;gap:8px;padding:12px;border-radius:10px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-surface,transparent)}
.biu-pub-row{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.biu-pub-badges{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.biu-pub-tag{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:11px;border:var(--biu-stroke-width) solid var(--biu-color-border);color:var(--biu-color-text-muted)}
.biu-pub-tag.is-accent{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted);color:var(--biu-color-emphasis);font-weight:600}
.biu-pub-tag.is-danger{border-color:var(--biu-color-danger);color:var(--biu-color-danger)}
.biu-pub-code{font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-size:11px;color:var(--biu-color-text-subtle)}
.biu-pub-meta{font-size:11.5px;color:var(--biu-color-text-subtle);display:flex;gap:10px;flex-wrap:wrap}
.biu-pub-note{margin:0;padding:6px 8px;border-radius:7px;background:var(--biu-color-bg-hover);font-size:12px;line-height:1.45}
.biu-pub-actions{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.biu-pub-btn{padding:5px 10px;border-radius:7px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:transparent;color:var(--biu-color-text);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.biu-pub-btn:hover:not(:disabled){background:var(--biu-color-bg-hover)}
.biu-pub-btn.is-primary{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted);color:var(--biu-color-emphasis);font-weight:600}
.biu-pub-btn.is-danger{border-color:var(--biu-color-danger);color:var(--biu-color-danger)}
.biu-pub-btn:disabled{opacity:.45;cursor:not-allowed}
.biu-pub-input{width:100%;box-sizing:border-box;padding:6px 9px;border-radius:7px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg-input,transparent);color:var(--biu-color-text);font:inherit;font-size:12px;outline:none}
.biu-pub-empty{padding:24px 12px;text-align:center;color:var(--biu-color-text-subtle);border:var(--biu-stroke-width) dashed var(--biu-color-border);border-radius:10px}
.biu-pub-error{margin:0;color:var(--biu-color-danger);font-size:12px}
.biu-pub-msg{margin:0;color:var(--biu-color-emphasis);font-size:12px}
`

function ensureStyle() {
  ensureStyleTag(STYLE_ID, STYLE_CSS)
}

function formatTime(ts: number, locale: Locale = getLocale()) {
  if (!Number.isFinite(ts) || ts <= 0) return ''
  try {
    return new Date(ts).toLocaleString(locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return ''
  }
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const str = String(reader.result ?? '')
      const comma = str.indexOf(',')
      resolve(comma >= 0 ? str.slice(comma + 1) : str)
    }
    reader.onerror = () => reject(reader.error ?? new Error(i18nT('shell:publicPlugins.readFileFailed')))
    reader.readAsDataURL(file)
  })
}

async function fetchAdminPublicPluginsData(): Promise<
  { ok: true; data: AdminPublicPluginsResponse } | { ok: false; error: string }
> {
  try {
    const res = await callApiResult(PLUGIN_CONTRACTS.listAdminPublicPlugins)
    if (!res.ok) {
      const errMsg = typeof res.body.error === 'string' && res.body.error ? res.body.error : `HTTP ${res.status}`
      return { ok: false, error: errMsg }
    }
    return {
      ok: true,
      data: {
        submissions: Array.isArray(res.data.submissions) ? (res.data.submissions as PublicSubmissionDto[]) : [],
        publicPlugins: Array.isArray(res.data.publicPlugins) ? (res.data.publicPlugins as PublicPluginAdminItem[]) : [],
      },
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function postPublicSubmissionReview(
  subId: string,
  opts: { approve: boolean; promoteBuiltin?: boolean; reviewNote?: string },
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await callApiResult(PLUGIN_CONTRACTS.reviewPublicSubmission, {
      params: { submissionId: subId },
      body: opts,
      allowEmptyResponse: true,
    })
    if (!res.ok) {
      const errMsg = typeof res.body.error === 'string' && res.body.error ? res.body.error : `HTTP ${res.status}`
      return { ok: false, error: errMsg }
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function postRevokePublicPlugin(
  pluginId: string,
  versionHash?: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await callApiResult(PLUGIN_CONTRACTS.revokePublicPlugin, {
      params: { id: pluginId },
      body: versionHash ? { version: versionHash } : {},
      allowEmptyResponse: true,
    })
    if (!res.ok) {
      const errMsg = typeof res.body.error === 'string' && res.body.error ? res.body.error : `HTTP ${res.status}`
      return { ok: false, error: errMsg }
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function downloadPublicPluginZipFile(
  pluginId: string,
  versionHash: string,
  versionLabel: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await apiFetch(
      buildContractPath(PLUGIN_CONTRACTS.download.path, { id: pluginId }, { v: versionHash }),
      { method: PLUGIN_CONTRACTS.download.method },
    )
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string }
      return { ok: false, error: body.error || `HTTP ${res.status}` }
    }
    const blob = await res.blob()
    const objectUrl = URL.createObjectURL(blob)
    try {
      const a = document.createElement('a')
      a.href = objectUrl
      a.download = `${pluginId}-${versionLabel || 'pkg'}-${versionHash}.zip`
      document.body.appendChild(a)
      a.click()
      a.remove()
    } finally {
      URL.revokeObjectURL(objectUrl)
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function uploadPublicPluginZipFile(
  file: File,
): Promise<{ ok: true; id?: string; versionLabel?: string } | { ok: false; error: string }> {
  try {
    const base64 = await fileToBase64(file)
    const res = await callApiResult(PLUGIN_CONTRACTS.uploadZip, {
      body: { base64, submitPublic: true, note: i18nT('shell:publicPlugins.uploadNote', { name: file.name }) },
      allowEmptyResponse: true,
    })
    if (!res.ok) {
      const errMsg = typeof res.body.error === 'string' && res.body.error ? res.body.error : `HTTP ${res.status}`
      return { ok: false, error: errMsg }
    }
    return { ok: true, id: res.data.id, versionLabel: res.data.versionLabel }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function importPublicPluginGitHub(
  rawUrl: string,
  sha256: string,
): Promise<{ ok: true; id?: string; versionLabel?: string } | { ok: false; error: string }> {
  try {
    const res = await callApiResult(PLUGIN_CONTRACTS.importGithub, {
      body: {
        url: rawUrl,
        ...(sha256 ? { sha256 } : {}),
        submitPublic: true,
        note: i18nT('shell:publicPlugins.githubNote', { url: rawUrl }),
      },
      allowEmptyResponse: true,
    })
    if (!res.ok) {
      const errMsg = typeof res.body.error === 'string' && res.body.error ? res.body.error : `HTTP ${res.status}`
      return { ok: false, error: errMsg }
    }
    return { ok: true, id: res.data.id, versionLabel: res.data.versionLabel }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function ShellSettingsPublicPlugins() {
  ensureStyle()
  const { t, locale } = useI18n('shell')
  const statusLabels: Record<PublicSubmissionDto['status'], string> = {
    pending: t('publicPlugins.status.pending'),
    approved: t('publicPlugins.status.approved'),
    rejected: t('publicPlugins.status.rejected'),
    revoked: t('publicPlugins.status.revoked'),
  }
  const [tab, setTab] = useState<'pending' | 'public' | 'all'>('pending')
  const [loading, setLoading] = useState(true)
  const [busyKey, setBusyKey] = useState('')
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [data, setData] = useState<AdminPublicPluginsResponse>({ submissions: [], publicPlugins: [] })
  const [rejectingId, setRejectingId] = useState('')
  const [rejectNote, setRejectNote] = useState('')
  const [githubOpen, setGithubOpen] = useState(false)
  const [githubUrl, setGithubUrl] = useState('')
  const [githubSha256, setGithubSha256] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)

  const reload = async () => {
    setLoading(true)
    setError('')
    const result = await fetchAdminPublicPluginsData()
    if (result.ok) setData(result.data)
    else setError(result.error)
    setLoading(false)
  }

  useEffect(() => {
    void reload()
  }, [])

  const review = async (sub: PublicSubmissionDto, opts: { approve: boolean; promoteBuiltin?: boolean; reviewNote?: string }) => {
    const key = `review:${sub.id}`
    setBusyKey(key)
    setError('')
    setMessage('')
    const result = await postPublicSubmissionReview(sub.id, opts)
    if (result.ok) {
      setRejectingId('')
      setRejectNote('')
      const version = sub.versionLabel || sub.versionHash
      setMessage(
        opts.approve
          ? opts.promoteBuiltin
            ? t('publicPlugins.approvedBuiltin', { pluginId: sub.pluginId, version })
            : t('publicPlugins.approvedPublic', { pluginId: sub.pluginId, version })
          : t('publicPlugins.rejected', { pluginId: sub.pluginId, version }),
      )
      await reload()
    } else {
      setError(result.error)
    }
    setBusyKey('')
  }

  const revoke = async (pluginId: string, versionHash?: string) => {
    const key = `revoke:${pluginId}:${versionHash ?? '*'}`
    setBusyKey(key)
    setError('')
    setMessage('')
    const result = await postRevokePublicPlugin(pluginId, versionHash)
    if (result.ok) {
      setMessage(t('publicPlugins.revokedMsg', { target: `${pluginId}${versionHash ? `@${versionHash}` : ''}` }))
      await reload()
    } else {
      setError(result.error)
    }
    setBusyKey('')
  }

  const downloadZip = async (pluginId: string, versionHash: string, versionLabel: string) => {
    const key = `dl:${pluginId}:${versionHash}`
    setBusyKey(key)
    setError('')
    const result = await downloadPublicPluginZipFile(pluginId, versionHash, versionLabel)
    if (!result.ok) setError(result.error)
    setBusyKey('')
  }

  const onUploadZip = async (file: File | undefined) => {
    if (!file) return
    setBusyKey('upload')
    setError('')
    setMessage('')
    const result = await uploadPublicPluginZipFile(file)
    if (result.ok) {
      setMessage(t('publicPlugins.uploadedMsg', { id: result.id ?? '', version: result.versionLabel || '' }))
      setTab('pending')
      await reload()
    } else {
      setError(result.error)
    }
    setBusyKey('')
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  const onImportGitHub = async () => {
    const raw = githubUrl.trim()
    if (!raw) return
    setBusyKey('github')
    setError('')
    setMessage('')
    const result = await importPublicPluginGitHub(raw, githubSha256.trim())
    if (result.ok) {
      setGithubUrl('')
      setGithubSha256('')
      setGithubOpen(false)
      setMessage(t('publicPlugins.githubImportedMsg', { id: result.id ?? '', version: result.versionLabel || '' }))
      setTab('pending')
      await reload()
    } else {
      setError(result.error)
    }
    setBusyKey('')
  }

  const pendingList = data.submissions.filter((s) => s.status === 'pending')
  const shownSubmissions = tab === 'pending' ? pendingList : data.submissions

  return (
    <div className="biu-pub-root" data-settings-public-plugins="">
      <div className="biu-pub-head">
        <div>
          <h3 className="settings-account-title">{t('publicPlugins.title')}</h3>
          <p className="settings-account-lead">
            {t('publicPlugins.lead')}
          </p>
        </div>
        <div className="biu-pub-actions">
          <input
            ref={fileInputRef}
            type="file"
            accept=".zip,application/zip"
            style={{ display: 'none' }}
            onChange={(event) => void onUploadZip(event.target.files?.[0])}
          />
          <button
            type="button"
            className="biu-pub-btn is-primary"
            disabled={Boolean(busyKey)}
            onClick={() => fileInputRef.current?.click()}
          >
            {busyKey === 'upload' ? t('publicPlugins.uploading') : t('publicPlugins.uploadZip')}
          </button>
          <button
            type="button"
            className="biu-pub-btn"
            disabled={Boolean(busyKey)}
            onClick={() => setGithubOpen((v) => !v)}
          >
            {t('publicPlugins.importGithub')}
          </button>
          <button type="button" className="biu-pub-btn" disabled={loading} onClick={() => void reload()}>
            {t('publicPlugins.refresh')}
          </button>
        </div>
      </div>

      {githubOpen ? (
        <div className="biu-pub-card" data-public-github-import="">
          <div className="biu-pub-meta">{t('publicPlugins.githubHint')}</div>
          <input
            className="biu-pub-input"
            data-testid="public-plugins-github-url"
            placeholder={t('publicPlugins.githubUrlPlaceholder')}
            value={githubUrl}
            onChange={(event) => setGithubUrl(event.target.value)}
          />
          <input
            className="biu-pub-input"
            data-testid="public-plugins-github-sha256"
            placeholder={t('publicPlugins.githubShaPlaceholder')}
            value={githubSha256}
            onChange={(event) => setGithubSha256(event.target.value)}
          />
          <div className="biu-pub-actions">
            <button
              type="button"
              className="biu-pub-btn"
              onClick={() => {
                setGithubOpen(false)
                setGithubUrl('')
                setGithubSha256('')
              }}
            >
              {t('publicPlugins.cancel')}
            </button>
            <button
              type="button"
              data-testid="public-plugins-github-submit"
              className="biu-pub-btn is-primary"
              disabled={Boolean(busyKey) || !githubUrl.trim()}
              onClick={() => void onImportGitHub()}
            >
              {busyKey === 'github' ? t('publicPlugins.pulling') : t('publicPlugins.pullAndSubmit')}
            </button>
          </div>
        </div>
      ) : null}

      <div className="biu-pub-tabs">
        <button
          type="button"
          className={`biu-pub-tab${tab === 'pending' ? ' is-active' : ''}`}
          onClick={() => setTab('pending')}
        >
          {t('publicPlugins.tabPending', { count: pendingList.length })}
        </button>
        <button
          type="button"
          className={`biu-pub-tab${tab === 'public' ? ' is-active' : ''}`}
          onClick={() => setTab('public')}
        >
          {t('publicPlugins.tabPublic', { count: data.publicPlugins.length })}
        </button>
        <button
          type="button"
          className={`biu-pub-tab${tab === 'all' ? ' is-active' : ''}`}
          onClick={() => setTab('all')}
        >
          {t('publicPlugins.tabAll', { count: data.submissions.length })}
        </button>
      </div>

      {error ? <p className="biu-pub-error">{error}</p> : null}
      {message ? <p className="biu-pub-msg">{message}</p> : null}

      {loading && data.submissions.length === 0 && data.publicPlugins.length === 0 ? (
        <div className="biu-pub-empty">{t('publicPlugins.loading')}</div>
      ) : null}

      {tab === 'public' ? (
        data.publicPlugins.length === 0 ? (
          <div className="biu-pub-empty">{t('publicPlugins.emptyPublic')}</div>
        ) : (
          <div className="biu-pub-list">
            {data.publicPlugins.map((item) => (
              <div key={item.pluginId} className="biu-pub-card" data-public-plugin-card={item.pluginId}>
                <div className="biu-pub-row">
                  <div className="biu-pub-badges">
                    <strong>{item.name}</strong>
                    <span className="biu-pub-code">{item.pluginId}</span>
                    {item.builtin ? (
                      <span className="biu-pub-tag is-accent">{t('publicPlugins.badgeBuiltin')}</span>
                    ) : (
                      <span className="biu-pub-tag is-accent">{t('publicPlugins.badgePublic')}</span>
                    )}
                    {item.takedown?.active ? <span className="biu-pub-tag is-danger">{t('publicPlugins.badgeTakedown')}</span> : null}
                  </div>
                  <div className="biu-pub-actions">
                    <button
                      type="button"
                      className="biu-pub-btn is-danger"
                      disabled={Boolean(busyKey)}
                      onClick={() => void revoke(item.pluginId)}
                    >
                      {t('publicPlugins.revokeAll')}
                    </button>
                  </div>
                </div>
                {item.blurb ? <p className="biu-pub-note">{item.blurb}</p> : null}
                <div className="biu-pub-meta">
                  {item.authorName ? <span>{t('publicPlugins.author', { name: item.authorName })}</span> : null}
                  <span>{t('publicPlugins.publicVersions', { count: item.versions.length })}</span>
                </div>
                <div className="biu-pub-list">
                  {item.versions.map((ver) => (
                    <div key={ver.versionHash} className="biu-pub-row">
                      <div className="biu-pub-badges">
                        <span className="biu-pub-tag is-accent">{ver.versionLabel || 'v1'}</span>
                        <span className="biu-pub-code">{ver.versionHash}</span>
                        <span className="biu-pub-meta">{formatTime(ver.approvedAt, locale)}</span>
                      </div>
                      <div className="biu-pub-actions">
                        <button
                          type="button"
                          className="biu-pub-btn"
                          disabled={Boolean(busyKey)}
                          onClick={() => void downloadZip(item.pluginId, ver.versionHash, ver.versionLabel)}
                        >
                          {t('publicPlugins.download')}
                        </button>
                        <button
                          type="button"
                          className="biu-pub-btn"
                          disabled={Boolean(busyKey)}
                          onClick={() => void revoke(item.pluginId, ver.versionHash)}
                        >
                          {t('publicPlugins.revokeVersion')}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )
      ) : shownSubmissions.length === 0 ? (
        <div className="biu-pub-empty">{tab === 'pending' ? t('publicPlugins.emptyPending') : t('publicPlugins.emptyAll')}</div>
      ) : (
        <div className="biu-pub-list">
          {shownSubmissions.map((sub) => {
            const title = String(sub.manifest?.name || sub.pluginId)
            const blurb = String(sub.manifest?.blurb || '')
            const isPending = sub.status === 'pending'
            return (
              <div key={sub.id} className="biu-pub-card" data-public-submission-card={sub.id}>
                <div className="biu-pub-row">
                  <div className="biu-pub-badges">
                    <strong>{title}</strong>
                    <span className="biu-pub-code">{sub.pluginId}</span>
                    <span className="biu-pub-tag is-accent">{sub.versionLabel || 'v1'}</span>
                    <span className="biu-pub-code">{sub.versionHash}</span>
                    <span
                      className={`biu-pub-tag${sub.status === 'approved' ? ' is-accent' : sub.status === 'rejected' ? ' is-danger' : ''}`}
                    >
                      {statusLabels[sub.status]}
                      {sub.promoteBuiltin ? t('publicPlugins.promotedBuiltin') : ''}
                    </span>
                  </div>
                  <div className="biu-pub-actions">
                    <button
                      type="button"
                      className="biu-pub-btn"
                      disabled={Boolean(busyKey)}
                      onClick={() => void downloadZip(sub.pluginId, sub.versionHash, sub.versionLabel)}
                    >
                      {t('publicPlugins.downloadPackage')}
                    </button>
                  </div>
                </div>
                {blurb ? <div className="biu-pub-meta">{blurb}</div> : null}
                <div className="biu-pub-meta">
                  <span>{t('publicPlugins.submitter', { name: sub.submitterName || sub.submittedBy })}</span>
                  {sub.createdAt ? <span>{t('publicPlugins.submittedAt', { time: formatTime(sub.createdAt, locale) })}</span> : null}
                </div>
                {sub.note ? <p className="biu-pub-note">{t('publicPlugins.submissionNote', { note: sub.note })}</p> : null}
                {sub.reviewNote ? <p className="biu-pub-note">{t('publicPlugins.reviewNote', { note: sub.reviewNote })}</p> : null}
                {isPending ? (
                  rejectingId === sub.id ? (
                    <div className="biu-pub-list">
                      <input
                        className="biu-pub-input"
                        placeholder={t('publicPlugins.rejectPlaceholder')}
                        value={rejectNote}
                        onChange={(event) => setRejectNote(event.target.value)}
                      />
                      <div className="biu-pub-actions">
                        <button
                          type="button"
                          className="biu-pub-btn"
                          onClick={() => {
                            setRejectingId('')
                            setRejectNote('')
                          }}
                        >
                          {t('publicPlugins.cancel')}
                        </button>
                        <button
                          type="button"
                          className="biu-pub-btn is-danger"
                          disabled={Boolean(busyKey)}
                          onClick={() => void review(sub, { approve: false, reviewNote: rejectNote.trim() })}
                        >
                          {t('publicPlugins.confirmReject')}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="biu-pub-actions">
                      <button
                        type="button"
                        className="biu-pub-btn is-primary"
                        disabled={Boolean(busyKey)}
                        onClick={() => void review(sub, { approve: true, promoteBuiltin: false })}
                      >
                        {t('publicPlugins.approvePublic')}
                      </button>
                      <button
                        type="button"
                        className="biu-pub-btn"
                        disabled={Boolean(busyKey)}
                        onClick={() => void review(sub, { approve: true, promoteBuiltin: true })}
                      >
                        {t('publicPlugins.approveBuiltin')}
                      </button>
                      <button
                        type="button"
                        className="biu-pub-btn is-danger"
                        disabled={Boolean(busyKey)}
                        onClick={() => {
                          setRejectingId(sub.id)
                          setRejectNote('')
                        }}
                      >
                        {t('publicPlugins.reject')}
                      </button>
                    </div>
                  )
                ) : null}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
