import { useEffect, useRef, useState } from 'react'
import { apiFetch } from '@biu/biu-ui/api-client'
import { HeadlessPopover } from '@biu/biu-ui/headless-popover'
import type { FsCellProps } from '@biu/type-file-system/ui'

interface ReleaseDto {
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

interface SourceDto {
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

interface TakedownDto {
  active: boolean
  reason: string
  by: string
  at: number
}

interface PluginVersionsResponse {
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

function ensureStyle() {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = `
.biu-pver-pill{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:2px 8px;border-radius:999px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:transparent;color:var(--biu-color-text-muted);font:inherit;font-size:11.5px;line-height:1.4;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;transition:background .12s ease,border-color .12s ease,color .12s ease}
.biu-pver-pill:hover{background:var(--biu-color-bg-hover);color:var(--biu-color-text)}
.biu-pver-pill.is-update{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted);color:var(--biu-color-emphasis)}
.biu-pver-pill.is-detached{border-style:dashed;color:var(--biu-color-text)}
.biu-pver-pill.is-danger{border-color:var(--biu-color-danger);color:var(--biu-color-danger)}
.biu-pver-pop{width:348px;max-height:min(76vh,480px);overflow:auto;padding:10px;border:var(--biu-stroke-width) solid var(--biu-color-border-popover,var(--biu-color-border));border-radius:var(--biu-radius-popover,12px);background:var(--biu-color-bg-popover,var(--biu-color-surface));box-shadow:var(--biu-shadow-popover);color:var(--biu-color-text);font-size:12px;display:flex;flex-direction:column;gap:10px}
.biu-pver-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.biu-pver-title{font-size:12px;font-weight:600;color:var(--biu-color-text)}
.biu-pver-tabs{display:inline-flex;gap:4px}
.biu-pver-tab{padding:3px 8px;border-radius:7px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:transparent;color:var(--biu-color-text-muted);font:inherit;font-size:11px;cursor:pointer}
.biu-pver-tab.is-active{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted);color:var(--biu-color-emphasis);font-weight:600}
.biu-pver-banner{padding:7px 9px;border-radius:8px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg-hover);font-size:11px;line-height:1.45;display:flex;flex-direction:column;gap:6px}
.biu-pver-banner.is-danger{border-color:var(--biu-color-danger);color:var(--biu-color-danger)}
.biu-pver-list{display:flex;flex-direction:column;gap:6px}
.biu-pver-item{display:flex;flex-direction:column;gap:5px;padding:7px 8px;border-radius:8px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:transparent}
.biu-pver-item.is-current{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted)}
.biu-pver-row{display:flex;align-items:center;justify-content:space-between;gap:6px}
.biu-pver-badges{display:inline-flex;align-items:center;gap:4px;min-width:0;flex-wrap:wrap}
.biu-pver-tag{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-size:10.5px;border:var(--biu-stroke-width) solid var(--biu-color-border);color:var(--biu-color-text-muted)}
.biu-pver-tag.is-accent{border-color:var(--biu-color-emphasis-border);color:var(--biu-color-emphasis);font-weight:600}
.biu-pver-meta{font-size:10.5px;color:var(--biu-color-text-subtle);display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.biu-pver-code{font-family:var(--biu-font-mono,ui-monospace,SFMono-Regular,monospace);font-size:10.5px}
.biu-pver-actions{display:inline-flex;align-items:center;gap:4px;flex-shrink:0}
.biu-pver-btn{padding:3px 7px;border-radius:6px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:transparent;color:var(--biu-color-text);font:inherit;font-size:11px;cursor:pointer;white-space:nowrap}
.biu-pver-btn:hover:not(:disabled){background:var(--biu-color-bg-hover)}
.biu-pver-btn.is-primary{border-color:var(--biu-color-emphasis-border);color:var(--biu-color-emphasis);font-weight:600}
.biu-pver-btn.is-danger{border-color:var(--biu-color-danger);color:var(--biu-color-danger)}
.biu-pver-btn:disabled{opacity:.45;cursor:not-allowed}
.biu-pver-input{width:100%;box-sizing:border-box;padding:5px 8px;border-radius:7px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg-input,transparent);color:var(--biu-color-text);font:inherit;font-size:11.5px;outline:none}
.biu-pver-foot{padding-top:6px;border-top:var(--biu-stroke-width) solid var(--biu-color-border);display:flex;flex-direction:column;gap:6px}
.biu-pver-hint{margin:0;font-size:11px;color:var(--biu-color-text-subtle);line-height:1.45}
.biu-pver-error{margin:0;font-size:11px;color:var(--biu-color-danger)}
`
  document.head.appendChild(style)
}

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatTime(ts: number) {
  if (!Number.isFinite(ts) || ts <= 0) return ''
  try {
    return new Date(ts).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return ''
  }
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
      reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'))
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

export function PluginVersionCell({ value, record }: FsCellProps) {
  ensureStyle()
  const pluginId = String(record?.id ?? '').trim()
  const codeVersion = String(value ?? record?.codeVersion ?? '').trim()
  const versionLabel = String(record?.versionLabel ?? '').trim()
  const latestVersion = String(record?.latestVersion ?? '').trim()
  const latestLabel = String(record?.latestVersionLabel ?? '').trim()
  const isDetached = record?.detached === true || record?.detached === 'true'
  const isBuiltin = record?.builtin === true || record?.builtin === 'true'
  const isTakedown = record?.takedown === true || record?.takedown === 'true'
  const isSandbox = record?.sandbox === true || record?.sandbox === 'true'
  const hasUpdate = Boolean(!isDetached && latestVersion && codeVersion && latestVersion !== codeVersion)

  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'releases' | 'sources'>('releases')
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

  const loadVersions = async () => {
    if (!pluginId) return
    setLoading(true)
    setError('')
    const result = await fetchPluginVersionsData(pluginId)
    if (result.ok) {
      setData(result.data)
      if (result.data.releases.length === 0 && result.data.sources.length > 0) setTab('sources')
    } else {
      setError(result.error)
    }
    setLoading(false)
  }

  useEffect(() => {
    if (open) void loadVersions()
  }, [open, pluginId])

  if (!pluginId || (!codeVersion && !isSandbox && !isTakedown)) {
    return <span style={{ color: 'var(--biu-color-text-subtle)', fontSize: 12 }}>—</span>
  }

  const shortHash = codeVersion ? codeVersion.slice(0, 7) : ''
  const pillText = isTakedown
    ? '已合规下架'
    : isDetached
      ? `${versionLabel || shortHash} · 独立快照`
      : hasUpdate
        ? `${versionLabel || shortHash} · 新版 ${latestLabel || latestVersion.slice(0, 7)}`
        : versionLabel
          ? `${versionLabel} (${shortHash})`
          : shortHash || '源码快照'

  const pillClass = [
    'biu-pver-pill',
    isTakedown ? 'is-danger' : isDetached ? 'is-detached' : hasUpdate ? 'is-update' : '',
  ]
    .filter(Boolean)
    .join(' ')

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
    if (!file) return
    setBusyKey('upload-zip')
    setError('')
    setNotice('')
    const result = await uploadPluginVersionZipFile(pluginId, file)
    if (result.ok) {
      setNotice(`已上传导入 ${result.versionLabel || ''}`)
      await loadVersions()
    } else {
      setError(result.error)
    }
    setBusyKey('')
    if (uploadInputRef.current) uploadInputRef.current.value = ''
  }

  const downloadVersion = async (release: ReleaseDto) => {
    const key = `dl:${release.codeHash}`
    setBusyKey(key)
    setError('')
    const result = await downloadPluginReleaseZip(pluginId, release)
    if (!result.ok) setError(result.error)
    setBusyKey('')
  }

  const trigger = (
    <button
      type="button"
      className={pillClass}
      data-plugin-version-trigger=""
      onClick={(event) => event.stopPropagation()}
    >
      {pillText}
    </button>
  )

  return (
    <HeadlessPopover
      open={open}
      onOpenChange={setOpen}
      trigger={trigger}
      align="start"
    >
      <div className="biu-pver-pop" onClick={(event) => event.stopPropagation()}>
        <div className="biu-pver-head">
          <span className="biu-pver-title">版本与快照</span>
          {data?.canManageSource && data.sources.length > 0 ? (
            <div className="biu-pver-tabs">
              <button
                type="button"
                className={`biu-pver-tab${tab === 'releases' ? ' is-active' : ''}`}
                onClick={() => setTab('releases')}
              >
                发布 ({data.releases.length})
              </button>
              <button
                type="button"
                className={`biu-pver-tab${tab === 'sources' ? ' is-active' : ''}`}
                onClick={() => setTab('sources')}
              >
                源码 ({data.sources.length})
              </button>
            </div>
          ) : null}
        </div>

        {loading && !data ? <p className="biu-pver-hint">正在读取版本快照…</p> : null}
        {error ? <p className="biu-pver-error">{error}</p> : null}
        {notice ? <p className="biu-pver-hint" style={{ color: 'var(--biu-color-emphasis)' }}>{notice}</p> : null}

        {data?.takedown?.active ? (
          <div className="biu-pver-banner is-danger">
            <span>
              该插件已被超级管理员合规强制下架
              {data.takedown.reason ? `：${data.takedown.reason}` : ''}
            </span>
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
                  解除合规下架
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {data?.detached ? (
          <div className="biu-pver-banner">
            <span>
              你当前运行在独立锁定的不可变快照上（原插件已移除或收回分享权限），仍可正常运行或下载导出。
            </span>
            <div>
              <button
                type="button"
                className="biu-pver-btn is-danger"
                disabled={Boolean(busyKey)}
                onClick={() =>
                  void postAction('uninstall-mine', `/api/plugin-store/${encodeURIComponent(pluginId)}/uninstall-mine`)
                }
              >
                移除我的副本
              </button>
            </div>
          </div>
        ) : null}

        {data && tab === 'releases' ? (
          data.releases.length === 0 ? (
            <p className="biu-pver-hint">暂无已打包版本；打包后会自动按内容哈希归档不可变版本。</p>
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
                        {isPinned ? <span className="biu-pver-tag is-accent">当前锁定</span> : null}
                        {isLatest && !data.detached ? <span className="biu-pver-tag">最新</span> : null}
                        {rel.isPublic ? <span className="biu-pver-tag is-accent">公共</span> : null}
                        {!rel.isPublic && rel.submissionStatus === 'pending' ? (
                          <span className="biu-pver-tag">审核中</span>
                        ) : null}
                        {!rel.isPublic && rel.submissionStatus === 'rejected' ? (
                          <span className="biu-pver-tag" style={{ color: 'var(--biu-color-danger)' }}>
                            已驳回
                          </span>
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
                          {isPinned ? '已安装' : busyKey === `install:${rel.codeHash}` ? '切换中…' : '安装此版'}
                        </button>
                        <button
                          type="button"
                          className="biu-pver-btn"
                          disabled={Boolean(busyKey) || (Boolean(data.takedown?.active) && !data.isSuperAdmin)}
                          onClick={() => void downloadVersion(rel)}
                        >
                          {busyKey === `dl:${rel.codeHash}` ? '打包…' : '下载'}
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
                            {rel.submissionStatus === 'pending' ? '更新投稿' : '投稿公共'}
                          </button>
                        ) : null}
                      </div>
                    </div>
                    {rel.reviewNote && rel.submissionStatus === 'rejected' ? (
                      <p className="biu-pver-error">驳回原因：{rel.reviewNote}</p>
                    ) : null}
                    {submittingHash === rel.codeHash ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        <input
                          className="biu-pver-input"
                          placeholder="给超级管理员看的更新说明（可选）"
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
                            取消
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
                                `已将 ${rel.label} 提交给超级管理员审核`,
                              )
                              setSubmittingHash('')
                              setSubmitNote('')
                            }}
                          >
                            提交审核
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
        ) : null}

        {data && tab === 'sources' && data.canManageSource ? (
          data.sources.length === 0 ? (
            <p className="biu-pver-hint">暂无源码快照。</p>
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
                        回溯源码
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
                        回溯并打包
                      </button>
                    </div>
                  </div>
                  <div className="biu-pver-meta">
                    <span>{src.fileCount} 个文件</span>
                    <span>{formatBytes(src.bytes)}</span>
                    {src.createdAt ? <span>{formatTime(src.createdAt)}</span> : null}
                  </div>
                </div>
              ))}
            </div>
          )
        ) : null}

        {data && data.installedVersion && !data.detached && !data.takedown?.active ? (
          <div className="biu-pver-foot">
            <div className="biu-pver-row">
              <span className="biu-pver-hint">当前已锁定独立版本，不受作者后续改版影响</span>
              <button
                type="button"
                className="biu-pver-btn"
                disabled={Boolean(busyKey)}
                onClick={() =>
                  void postAction('uninstall-mine', `/api/plugin-store/${encodeURIComponent(pluginId)}/uninstall-mine`)
                }
              >
                移除我的副本
              </button>
            </div>
          </div>
        ) : null}

        {data?.canManageSource && !data.takedown?.active ? (
          <div className="biu-pver-foot">
            <div className="biu-pver-row">
              <span className="biu-pver-hint">导入离线 .zip 插件包为新版本</span>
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
                {busyKey === 'upload-zip' ? '导入中…' : '上传 .zip'}
              </button>
            </div>
          </div>
        ) : null}

        {data?.isSuperAdmin && !data.takedown?.active ? (
          <div className="biu-pver-foot">
            {!takedownOpen ? (
              <div className="biu-pver-row">
                <span className="biu-pver-hint">超管合规兜底</span>
                <button
                  type="button"
                  className="biu-pver-btn is-danger"
                  onClick={() => setTakedownOpen(true)}
                >
                  合规强制下架
                </button>
              </div>
            ) : (
              <>
                <input
                  className="biu-pver-input"
                  placeholder="输入下架原因（如：违规/安全风险）"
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
                    取消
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
                    确认强制下架
                  </button>
                </div>
              </>
            )}
          </div>
        ) : null}
      </div>
    </HeadlessPopover>
  )
}
