import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArchiveBoxIcon,
  ArrowDownTrayIcon,
  ArrowPathIcon,
  ArrowUpTrayIcon,
  ArrowUturnLeftIcon,
  CheckIcon,
  ClockIcon,
  CodeBracketIcon,
  ExclamationTriangleIcon,
  GlobeAltIcon,
  ShieldExclamationIcon,
  TrashIcon,
} from '@heroicons/react/16/solid'
import { formatDateTimeIntl } from '@biu/public-i18n'
import { useT } from '@biu/public-i18n/react'
import { apiFetch } from '@biu/web-client/api-client'
import { ensureStyleTag } from '@biu/biu-ui/style-tag'
import type { FsDetailTabProps } from '@biu/type-file-system/ui'
import { PLUGINS_I18N_NS, tPlugins } from './locales/index.ts'

export interface ReleaseDto {
  seq: number
  label: string
  codeHash: string
  sourceHash?: string
  createdAt: number
  actorId?: string
  hasWeb: boolean
  hasHost: boolean
  bytes: number
  name: string
  blurb: string
  isPublic?: boolean
  submissionStatus?: 'pending' | 'approved' | 'rejected' | 'revoked'
  reviewNote?: string
}

export interface SourceDto {
  seq: number
  label: string
  sourceHash: string
  createdAt: number
  actorId?: string
  fileCount: number
  bytes: number
  files: string[]
  note?: string
}

export interface TakedownDto {
  active: boolean
  reason: string
  by: string
  at: number
}

export interface PluginVersionsResponse {
  pluginId: string
  latestVersion: string | null
  latestLabel: string | null
  installedVersion: string | null
  installedLabel: string | null
  detached: boolean
  publicPlugin?: boolean
  canManageSource: boolean
  isSuperAdmin: boolean
  takedown: TakedownDto | null
  releases: ReleaseDto[]
  sources: SourceDto[]
}

const STYLE_ID = 'biu-plugin-version-style'
const STYLE_CSS = `
.biu-pver-pill{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:2px 8px;border-radius:999px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:transparent;color:var(--biu-color-text-muted);font:inherit;font-size:11.5px;line-height:1.4;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;transition:background .12s ease,border-color .12s ease,color .12s ease}
.biu-pver-pill:hover{background:var(--biu-color-bg-hover);color:var(--biu-color-text)}
.biu-pver-pill.is-update{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted);color:var(--biu-color-emphasis)}
.biu-pver-pill.is-detached{border-style:dashed;color:var(--biu-color-text)}
.biu-pver-pill.is-danger{border-color:var(--biu-color-danger);color:var(--biu-color-danger)}
.biu-pver-pop{width:348px;max-height:min(76vh,480px);overflow:auto;padding:10px;border:var(--biu-stroke-width) solid var(--biu-color-border-popover,var(--biu-color-border));border-radius:var(--biu-radius-popover,12px);background:var(--biu-color-bg-popover,var(--biu-color-surface));box-shadow:var(--biu-shadow-popover);color:var(--biu-color-text);font-size:12px;display:flex;flex-direction:column;gap:10px}
.biu-pver-panel{width:100%;display:flex;flex-direction:column;gap:16px;color:var(--biu-color-text);font-size:13px}
.biu-pver-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.biu-pver-panel-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.biu-pver-title{font-size:12px;font-weight:600;color:var(--biu-color-text)}
.biu-pver-panel-title{display:inline-flex;align-items:center;gap:7px;font-size:14px;font-weight:600;color:var(--biu-color-text)}
.biu-pver-section{display:flex;flex-direction:column;gap:8px}
.biu-pver-section-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.biu-pver-section-title{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;color:var(--biu-color-text-muted)}
.biu-pver-section-count{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 6px;border-radius:999px;background:var(--biu-color-bg-hover);color:var(--biu-color-text-subtle);font-size:11px;font-weight:600}
.biu-pver-tabs{display:inline-flex;gap:4px}
.biu-pver-tab{padding:3px 8px;border-radius:7px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:transparent;color:var(--biu-color-text-muted);font:inherit;font-size:11px;cursor:pointer}
.biu-pver-tab.is-active{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted);color:var(--biu-color-emphasis);font-weight:600}
.biu-pver-banner{padding:7px 9px;border-radius:8px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg-hover);font-size:11px;line-height:1.45;display:flex;flex-direction:column;gap:6px}
.biu-pver-banner.is-danger{border-color:var(--biu-color-danger);color:var(--biu-color-danger)}
.biu-pver-banner-row{display:flex;align-items:flex-start;gap:7px}
.biu-pver-list{display:flex;flex-direction:column;gap:6px}
.biu-pver-item{display:flex;flex-direction:column;gap:5px;padding:7px 8px;border-radius:8px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:transparent}
.biu-pver-item.is-current{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted)}
.biu-pver-row{display:flex;align-items:center;justify-content:space-between;gap:6px}
.biu-pver-badges{display:inline-flex;align-items:center;gap:4px;min-width:0;flex-wrap:wrap}
.biu-pver-tag{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-size:10.5px;border:var(--biu-stroke-width) solid var(--biu-color-border);color:var(--biu-color-text-muted)}
.biu-pver-tag.is-accent{border-color:var(--biu-color-emphasis-border);color:var(--biu-color-emphasis);font-weight:600}
.biu-pver-tag.is-danger{border-color:var(--biu-color-danger);color:var(--biu-color-danger)}
.biu-pver-meta{font-size:10.5px;color:var(--biu-color-text-subtle);display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.biu-pver-code{font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-size:10.5px}
.biu-pver-actions{display:inline-flex;align-items:center;gap:4px;flex-shrink:0}
.biu-pver-btn{display:inline-flex;align-items:center;gap:4px;padding:3px 7px;border-radius:6px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:transparent;color:var(--biu-color-text);font:inherit;font-size:11px;cursor:pointer;white-space:nowrap;transition:background .12s ease,border-color .12s ease}
.biu-pver-btn:hover:not(:disabled){background:var(--biu-color-bg-hover)}
.biu-pver-btn.is-primary{border-color:var(--biu-color-emphasis-border);color:var(--biu-color-emphasis);font-weight:600}
.biu-pver-btn.is-danger{border-color:var(--biu-color-danger);color:var(--biu-color-danger)}
.biu-pver-btn:disabled{opacity:.45;cursor:not-allowed}
.biu-pver-input{width:100%;box-sizing:border-box;padding:5px 8px;border-radius:7px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg-input,transparent);color:var(--biu-color-text);font:inherit;font-size:11.5px;outline:none}
.biu-pver-foot{padding-top:6px;border-top:var(--biu-stroke-width) solid var(--biu-color-border);display:flex;flex-direction:column;gap:6px}
.biu-pver-hint{margin:0;font-size:11px;color:var(--biu-color-text-subtle);line-height:1.45}
.biu-pver-error{margin:0;font-size:11px;color:var(--biu-color-danger)}
.biu-pver-icon{width:14px;height:14px;flex-shrink:0}
.biu-pver-panel .biu-pver-banner{padding:10px 14px;border-radius:10px;font-size:12.5px;gap:8px}
.biu-pver-panel .biu-pver-list{gap:8px}
.biu-pver-panel .biu-pver-item{padding:12px 14px;border-radius:10px;gap:8px;background:var(--biu-color-surface,transparent);transition:border-color .12s ease,background .12s ease}
.biu-pver-panel .biu-pver-item:hover{border-color:var(--biu-color-border-strong,var(--biu-color-border))}
.biu-pver-panel .biu-pver-item.is-current{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted)}
.biu-pver-panel .biu-pver-row{gap:10px;flex-wrap:wrap}
.biu-pver-panel .biu-pver-badges{gap:6px}
.biu-pver-panel .biu-pver-tag{padding:2px 8px;font-size:11.5px}
.biu-pver-panel .biu-pver-code{font-size:11.5px;color:var(--biu-color-text-subtle)}
.biu-pver-panel .biu-pver-meta{font-size:12px;gap:12px}
.biu-pver-panel .biu-pver-actions{gap:6px;flex-wrap:wrap}
.biu-pver-panel .biu-pver-btn{padding:5px 10px;border-radius:7px;font-size:12px;gap:5px}
.biu-pver-panel .biu-pver-input{padding:7px 10px;border-radius:8px;font-size:12.5px}
.biu-pver-panel .biu-pver-hint{font-size:12.5px}
.biu-pver-panel .biu-pver-error{font-size:12.5px}
.biu-pver-panel .biu-pver-empty{margin:0;padding:14px;border-radius:10px;border:var(--biu-stroke-width) dashed var(--biu-color-border);color:var(--biu-color-text-subtle);font-size:12.5px;line-height:1.5}
.biu-pver-panel .biu-pver-manage{display:flex;flex-direction:column;gap:8px}
.biu-pver-panel .biu-pver-foot{padding:11px 14px;border:var(--biu-stroke-width) solid var(--biu-color-border);border-radius:10px;background:var(--biu-color-surface,transparent)}
`

export function ensurePluginVersionStyle() {
  ensureStyleTag(STYLE_ID, STYLE_CSS)
}

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatTime(ts: number) {
  if (!Number.isFinite(ts) || ts <= 0) return ''
  return formatDateTimeIntl(ts, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

async function fetchPluginVersionsData(
  pluginId: string,
): Promise<{ ok: true; data: PluginVersionsResponse } | { ok: false; error: string }> {
  try {
    const res = await apiFetch(`/api/plugin-store/${encodeURIComponent(pluginId)}/versions`)
    const body = (await res.json().catch(() => ({}))) as PluginVersionsResponse & { error?: string }
    if (!res.ok) return { ok: false, error: body.error || `HTTP ${res.status}` }
    return { ok: true, data: body }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function postPluginVersionAction(
  url: string,
  payload?: Record<string, unknown>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await apiFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
    })
    const body = (await res.json().catch(() => ({}))) as { error?: string }
    if (!res.ok) return { ok: false, error: body.error || `HTTP ${res.status}` }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function uploadPluginVersionZipFile(
  pluginId: string,
  file: File,
): Promise<{ ok: true; versionLabel?: string } | { ok: false; error: string }> {
  try {
    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => {
        const str = String(reader.result ?? '')
        const comma = str.indexOf(',')
        resolve(comma >= 0 ? str.slice(comma + 1) : str)
      }
      reader.onerror = () => reject(reader.error ?? new Error(tPlugins('version.error.readFileFailed')))
      reader.readAsDataURL(file)
    })
    const res = await apiFetch('/api/plugin-store/upload-zip', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ base64, pluginId }),
    })
    const body = (await res.json().catch(() => ({}))) as { versionLabel?: string; error?: string }
    if (!res.ok) return { ok: false, error: body.error || `HTTP ${res.status}` }
    return { ok: true, versionLabel: body.versionLabel }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function downloadPluginReleaseZip(
  pluginId: string,
  release: ReleaseDto,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await apiFetch(
      `/api/plugin-store/${encodeURIComponent(pluginId)}/download?v=${encodeURIComponent(release.codeHash)}`,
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
      a.download = `${pluginId}-${release.label}-${release.codeHash}.zip`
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

export interface PluginVersionsPanelProps {
  pluginId: string
  isBuiltin?: boolean
  active: boolean
  variant?: 'popover' | 'tab'
}

export function PluginVersionsPanel({
  pluginId,
  isBuiltin = false,
  active,
  variant = 'tab',
}: PluginVersionsPanelProps) {
  const t = useT(PLUGINS_I18N_NS)
  ensurePluginVersionStyle()
  const isTab = variant === 'tab'

  const [subTab, setSubTab] = useState<'releases' | 'sources'>('releases')
  const [loading, setLoading] = useState(false)
  const [busyKey, setBusyKey] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [data, setData] = useState<PluginVersionsResponse | null>(null)
  const [takedownOpen, setTakedownOpen] = useState(false)
  const [takedownReason, setTakedownReason] = useState('')
  const [submittingHash, setSubmittingHash] = useState('')
  const [submitNote, setSubmitNote] = useState('')
  const uploadInputRef = useRef<HTMLInputElement>(null)
  const loadTokenRef = useRef(0)

  const loadVersions = useCallback(async () => {
    if (!pluginId) return
    const token = ++loadTokenRef.current
    setLoading(true)
    setError('')
    const result = await fetchPluginVersionsData(pluginId)
    if (loadTokenRef.current !== token) return
    if (result.ok) {
      setData(result.data)
      if (result.data.releases.length === 0 && result.data.sources.length > 0) {
        setSubTab('sources')
      }
    } else {
      setError(result.error)
    }
    setLoading(false)
  }, [pluginId])

  useEffect(() => {
    setData(null)
    setError('')
    setNotice('')
    setSubTab('releases')
    setSubmittingHash('')
    setSubmitNote('')
    setTakedownOpen(false)
    setTakedownReason('')
  }, [pluginId])

  useEffect(() => {
    if (!active || !pluginId) return
    void loadVersions()
  }, [active, pluginId, loadVersions])

  const postAction = async (key: string, url: string, payload?: Record<string, unknown>, okMsg?: string) => {
    setBusyKey(key)
    setError('')
    setNotice('')
    const result = await postPluginVersionAction(url, payload)
    if (result.ok) {
      if (okMsg) setNotice(okMsg)
      await loadVersions()
    } else {
      setError(result.error)
    }
    setBusyKey('')
  }

  const uploadZip = async (file: File | undefined) => {
    if (!file || !pluginId) return
    setBusyKey('upload-zip')
    setError('')
    setNotice('')
    const result = await uploadPluginVersionZipFile(pluginId, file)
    if (result.ok) {
      setNotice(t('version.notice.uploaded', { label: result.versionLabel || '' }).trim())
      await loadVersions()
    } else {
      setError(result.error)
    }
    setBusyKey('')
    if (uploadInputRef.current) uploadInputRef.current.value = ''
  }

  const downloadVersion = async (release: ReleaseDto) => {
    if (!pluginId) return
    const key = `dl:${release.codeHash}`
    setBusyKey(key)
    setError('')
    const result = await downloadPluginReleaseZip(pluginId, release)
    if (!result.ok) setError(result.error)
    setBusyKey('')
  }

  const showReleases = Boolean(data && (isTab || subTab === 'releases'))
  const showSources = Boolean(data && data.canManageSource && (isTab || subTab === 'sources'))
  const showPinnedRemove = Boolean(data && data.installedVersion && !data.detached && !data.takedown?.active)
  const showUploadZip = Boolean(data?.canManageSource && !data.takedown?.active)
  const showAdminTakedown = Boolean(data?.isSuperAdmin && !data.takedown?.active)
  const hasManageControls = showPinnedRemove || showUploadZip || showAdminTakedown

  const releasesContent = data ? (
    data.releases.length === 0 ? (
      <p className={isTab ? 'biu-pver-empty' : 'biu-pver-hint'}>{t('version.releases.empty')}</p>
    ) : (
      <div className="biu-pver-list">
        {data.releases.map((rel) => {
          const isPinned = data.installedVersion === rel.codeHash
          const isLatest = data.latestVersion === rel.codeHash
          return (
            <div
              key={rel.codeHash}
              className={`biu-pver-item${isPinned ? ' is-current' : ''}`}
              data-plugin-release={rel.label}
            >
              <div className="biu-pver-row">
                <div className="biu-pver-badges">
                  <span className="biu-pver-tag is-accent">{rel.label}</span>
                  <span className="biu-pver-code">{rel.codeHash}</span>
                  {isPinned ? <span className="biu-pver-tag is-accent">{t('version.badge.pinned')}</span> : null}
                  {isLatest && !data.detached ? <span className="biu-pver-tag">{t('version.badge.latest')}</span> : null}
                  {rel.isPublic ? <span className="biu-pver-tag is-accent">{t('badge.public')}</span> : null}
                  {!rel.isPublic && rel.submissionStatus === 'pending' ? (
                    <span className="biu-pver-tag">{t('version.badge.pending')}</span>
                  ) : null}
                  {!rel.isPublic && rel.submissionStatus === 'rejected' ? (
                    <span className="biu-pver-tag is-danger">{t('version.badge.rejected')}</span>
                  ) : null}
                </div>
                <div className="biu-pver-actions">
                  <button
                    type="button"
                    className={`biu-pver-btn${!isPinned ? ' is-primary' : ''}`}
                    disabled={isPinned || Boolean(busyKey) || Boolean(data.takedown?.active)}
                    onClick={() =>
                      void postAction(
                        `install:${rel.codeHash}`,
                        `/api/plugin-store/${encodeURIComponent(pluginId)}/install-version`,
                        { version: rel.codeHash },
                      )
                    }
                  >
                    {isTab ? (
                      isPinned ? (
                        <CheckIcon aria-hidden className="biu-pver-icon" />
                      ) : (
                        <ArrowPathIcon aria-hidden className="biu-pver-icon" />
                      )
                    ) : null}
                    {isPinned
                      ? t('version.action.installed')
                      : busyKey === `install:${rel.codeHash}`
                        ? t('version.action.switching')
                        : t('version.action.installThis')}
                  </button>
                  <button
                    type="button"
                    className="biu-pver-btn"
                    disabled={Boolean(busyKey) || (Boolean(data.takedown?.active) && !data.isSuperAdmin)}
                    onClick={() => void downloadVersion(rel)}
                  >
                    {isTab ? <ArrowDownTrayIcon aria-hidden className="biu-pver-icon" /> : null}
                    {busyKey === `dl:${rel.codeHash}` ? t('version.action.packing') : t('version.action.download')}
                  </button>
                  {data.canManageSource && !isBuiltin && !rel.isPublic && !data.takedown?.active ? (
                    <button
                      type="button"
                      className="biu-pver-btn"
                      disabled={Boolean(busyKey)}
                      onClick={() => {
                        setSubmittingHash(submittingHash === rel.codeHash ? '' : rel.codeHash)
                        setSubmitNote('')
                      }}
                    >
                      {isTab ? <GlobeAltIcon aria-hidden className="biu-pver-icon" /> : null}
                      {rel.submissionStatus === 'pending'
                        ? t('version.action.updateSubmission')
                        : t('version.action.submitPublic')}
                    </button>
                  ) : null}
                </div>
              </div>
              {rel.reviewNote && rel.submissionStatus === 'rejected' ? (
                <p className="biu-pver-error">{t('version.rejectReason', { reason: rel.reviewNote })}</p>
              ) : null}
              {submittingHash === rel.codeHash ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <input
                    className="biu-pver-input"
                    placeholder={t('version.submitNotePlaceholder')}
                    value={submitNote}
                    onChange={(event) => setSubmitNote(event.target.value)}
                  />
                  <div className="biu-pver-row">
                    <button
                      type="button"
                      className="biu-pver-btn"
                      onClick={() => {
                        setSubmittingHash('')
                        setSubmitNote('')
                      }}
                    >
                      {t('version.action.cancel')}
                    </button>
                    <button
                      type="button"
                      className="biu-pver-btn is-primary"
                      disabled={Boolean(busyKey)}
                      onClick={async () => {
                        await postAction(
                          `submit:${rel.codeHash}`,
                          `/api/plugin-store/${encodeURIComponent(pluginId)}/submit-public`,
                          { version: rel.codeHash, note: submitNote.trim() },
                          t('version.notice.submitted', { label: rel.label }),
                        )
                        setSubmittingHash('')
                        setSubmitNote('')
                      }}
                    >
                      {t('version.action.submitReview')}
                    </button>
                  </div>
                </div>
              ) : null}
              <div className="biu-pver-meta">
                <span>{formatBytes(rel.bytes)}</span>
                {rel.createdAt ? <span>{formatTime(rel.createdAt)}</span> : null}
              </div>
            </div>
          )
        })}
      </div>
    )
  ) : null

  const sourcesContent = data ? (
    data.sources.length === 0 ? (
      <p className={isTab ? 'biu-pver-empty' : 'biu-pver-hint'}>{t('version.sources.empty')}</p>
    ) : (
      <div className="biu-pver-list">
        {data.sources.map((src) => (
          <div key={src.sourceHash} className="biu-pver-item" data-plugin-source={src.label}>
            <div className="biu-pver-row">
              <div className="biu-pver-badges">
                <span className="biu-pver-tag is-accent">{src.label}</span>
                <span className="biu-pver-code">{src.sourceHash.slice(0, 10)}</span>
                {src.note ? <span className="biu-pver-tag">{src.note}</span> : null}
              </div>
              <div className="biu-pver-actions">
                <button
                  type="button"
                  className="biu-pver-btn"
                  disabled={Boolean(busyKey)}
                  onClick={() =>
                    void postAction(
                      `rb:${src.sourceHash}`,
                      `/api/plugin-store/${encodeURIComponent(pluginId)}/rollback-source`,
                      { ref: src.sourceHash, repack: false },
                    )
                  }
                >
                  {isTab ? <ArrowUturnLeftIcon aria-hidden className="biu-pver-icon" /> : null}
                  {t('version.action.rollbackSource')}
                </button>
                <button
                  type="button"
                  className="biu-pver-btn is-primary"
                  disabled={Boolean(busyKey)}
                  onClick={() =>
                    void postAction(
                      `rbp:${src.sourceHash}`,
                      `/api/plugin-store/${encodeURIComponent(pluginId)}/rollback-source`,
                      { ref: src.sourceHash, repack: true },
                    )
                  }
                >
                  {isTab ? <ArchiveBoxIcon aria-hidden className="biu-pver-icon" /> : null}
                  {t('version.action.rollbackAndPack')}
                </button>
              </div>
            </div>
            <div className="biu-pver-meta">
              <span>{t('version.source.fileCount', { count: src.fileCount })}</span>
              <span>{formatBytes(src.bytes)}</span>
              {src.createdAt ? <span>{formatTime(src.createdAt)}</span> : null}
            </div>
          </div>
        ))}
      </div>
    )
  ) : null

  const manageControls = (
    <>
      {showPinnedRemove ? (
        <div className="biu-pver-foot">
          <div className="biu-pver-row">
            <span className="biu-pver-hint">{t('version.pinnedHint')}</span>
            <button
              type="button"
              className="biu-pver-btn"
              disabled={Boolean(busyKey)}
              onClick={() =>
                void postAction('uninstall-mine', `/api/plugin-store/${encodeURIComponent(pluginId)}/uninstall-mine`)
              }
            >
              {isTab ? <TrashIcon aria-hidden className="biu-pver-icon" /> : null}
              {t('version.action.removeCopy')}
            </button>
          </div>
        </div>
      ) : null}

      {showUploadZip ? (
        <div className="biu-pver-foot">
          <div className="biu-pver-row">
            <span className="biu-pver-hint">{t('version.uploadZipHint')}</span>
            <input
              ref={uploadInputRef}
              type="file"
              accept=".zip,application/zip"
              style={{ display: 'none' }}
              onChange={(event) => void uploadZip(event.target.files?.[0])}
            />
            <button
              type="button"
              className="biu-pver-btn"
              disabled={Boolean(busyKey)}
              onClick={() => uploadInputRef.current?.click()}
            >
              {isTab ? <ArrowUpTrayIcon aria-hidden className="biu-pver-icon" /> : null}
              {busyKey === 'upload-zip' ? t('version.action.importing') : t('version.action.uploadZip')}
            </button>
          </div>
        </div>
      ) : null}

      {showAdminTakedown ? (
        <div className="biu-pver-foot">
          {!takedownOpen ? (
            <div className="biu-pver-row">
              <span className="biu-pver-hint">{t('version.takedown.adminFallback')}</span>
              <button
                type="button"
                className="biu-pver-btn is-danger"
                onClick={() => setTakedownOpen(true)}
              >
                {isTab ? <ShieldExclamationIcon aria-hidden className="biu-pver-icon" /> : null}
                {t('version.takedown.trigger')}
              </button>
            </div>
          ) : (
            <>
              <input
                className="biu-pver-input"
                placeholder={t('version.takedown.reasonPlaceholder')}
                value={takedownReason}
                onChange={(event) => setTakedownReason(event.target.value)}
              />
              <div className="biu-pver-row">
                <button
                  type="button"
                  className="biu-pver-btn"
                  onClick={() => {
                    setTakedownOpen(false)
                    setTakedownReason('')
                  }}
                >
                  {t('version.action.cancel')}
                </button>
                <button
                  type="button"
                  className="biu-pver-btn is-danger"
                  disabled={Boolean(busyKey)}
                  onClick={async () => {
                    await postAction('takedown', `/api/plugin-store/${encodeURIComponent(pluginId)}/takedown`, {
                      active: true,
                      reason: takedownReason.trim(),
                    })
                    setTakedownOpen(false)
                    setTakedownReason('')
                  }}
                >
                  {t('version.takedown.confirm')}
                </button>
              </div>
            </>
          )}
        </div>
      ) : null}
    </>
  )

  return (
    <div
      className={isTab ? 'biu-pver-panel' : 'biu-pver-pop'}
      data-testid={isTab ? 'plugin-versions-tab-panel' : undefined}
      onClick={isTab ? undefined : (event) => event.stopPropagation()}
    >
      {isTab ? (
        <div className="biu-pver-panel-head">
          <span className="biu-pver-panel-title">
            <ClockIcon aria-hidden className="biu-pver-icon" />
            <span>{t('version.title')}</span>
          </span>
          <button
            type="button"
            className="biu-pver-btn"
            disabled={loading || Boolean(busyKey) || !pluginId}
            onClick={() => void loadVersions()}
          >
            <ArrowPathIcon aria-hidden className="biu-pver-icon" />
            <span>{t('version.action.refresh')}</span>
          </button>
        </div>
      ) : (
        <div className="biu-pver-head">
          <span className="biu-pver-title">{t('version.title')}</span>
          {data?.canManageSource && data.sources.length > 0 ? (
            <div className="biu-pver-tabs">
              <button
                type="button"
                className={`biu-pver-tab${subTab === 'releases' ? ' is-active' : ''}`}
                onClick={() => setSubTab('releases')}
              >
                {t('version.tab.releases', { count: data.releases.length })}
              </button>
              <button
                type="button"
                className={`biu-pver-tab${subTab === 'sources' ? ' is-active' : ''}`}
                onClick={() => setSubTab('sources')}
              >
                {t('version.tab.sources', { count: data.sources.length })}
              </button>
            </div>
          ) : null}
        </div>
      )}

      {loading && !data ? <p className="biu-pver-hint">{t('version.loading')}</p> : null}
      {error ? <p className="biu-pver-error">{error}</p> : null}
      {notice ? (
        <p className="biu-pver-hint" style={{ color: 'var(--biu-color-emphasis)' }}>
          {notice}
        </p>
      ) : null}

      {data?.takedown?.active ? (
        <div className="biu-pver-banner is-danger" data-testid="plugin-versions-takedown-banner">
          <div className="biu-pver-banner-row">
            {isTab ? <ExclamationTriangleIcon aria-hidden className="biu-pver-icon" /> : null}
            <span>
              {data.takedown.reason
                ? t('version.takedown.bannerReason', { reason: data.takedown.reason })
                : t('version.takedown.banner')}
            </span>
          </div>
          {data.isSuperAdmin ? (
            <div>
              <button
                type="button"
                className="biu-pver-btn"
                disabled={Boolean(busyKey)}
                onClick={() =>
                  void postAction('lift', `/api/plugin-store/${encodeURIComponent(pluginId)}/takedown`, {
                    active: false,
                  })
                }
              >
                {t('version.takedown.lift')}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {data?.detached ? (
        <div className="biu-pver-banner" data-testid="plugin-versions-detached-banner">
          <div className="biu-pver-banner-row">
            {isTab ? <ExclamationTriangleIcon aria-hidden className="biu-pver-icon" /> : null}
            <span>{t('version.detached.banner')}</span>
          </div>
          <div>
            <button
              type="button"
              className="biu-pver-btn is-danger"
              disabled={Boolean(busyKey)}
              onClick={() =>
                void postAction('uninstall-mine', `/api/plugin-store/${encodeURIComponent(pluginId)}/uninstall-mine`)
              }
            >
              {isTab ? <TrashIcon aria-hidden className="biu-pver-icon" /> : null}
              {t('version.action.removeCopy')}
            </button>
          </div>
        </div>
      ) : null}

      {showReleases ? (
        isTab ? (
          <section className="biu-pver-section" data-testid="plugin-versions-releases">
            <div className="biu-pver-section-head">
              <span className="biu-pver-section-title">
                <ArchiveBoxIcon aria-hidden className="biu-pver-icon" />
                <span>{t('version.section.releases')}</span>
                <span className="biu-pver-section-count">{data?.releases.length ?? 0}</span>
              </span>
            </div>
            {releasesContent}
          </section>
        ) : (
          releasesContent
        )
      ) : null}

      {showSources ? (
        isTab ? (
          <section className="biu-pver-section" data-testid="plugin-versions-sources">
            <div className="biu-pver-section-head">
              <span className="biu-pver-section-title">
                <CodeBracketIcon aria-hidden className="biu-pver-icon" />
                <span>{t('version.section.sources')}</span>
                <span className="biu-pver-section-count">{data?.sources.length ?? 0}</span>
              </span>
            </div>
            {sourcesContent}
          </section>
        ) : (
          sourcesContent
        )
      ) : null}

      {hasManageControls ? (
        isTab ? (
          <section className="biu-pver-section" data-testid="plugin-versions-manage">
            <div className="biu-pver-section-head">
              <span className="biu-pver-section-title">{t('version.section.manage')}</span>
            </div>
            <div className="biu-pver-manage">{manageControls}</div>
          </section>
        ) : (
          manageControls
        )
      ) : null}
    </div>
  )
}

export function PluginVersionsTabPanel({ record, active }: FsDetailTabProps) {
  const pluginId = String(record?.id ?? '').trim()
  const isBuiltin = record?.builtin === true || record?.builtin === 'true'
  if (!pluginId) return null
  return <PluginVersionsPanel pluginId={pluginId} isBuiltin={isBuiltin} active={active} variant="tab" />
}
