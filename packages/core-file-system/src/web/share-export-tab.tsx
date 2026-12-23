import { useState } from 'react'
import { ArrowDownTrayIcon, CheckIcon, ShieldCheckIcon } from '@heroicons/react/16/solid'
import { useT } from '@biu/public-i18n/react'
import { apiFetch } from '@biu/web-client/api-client'
import type { ExportMetaHeader } from '@biu/types/archive'
import { FS_NAMESPACE } from './locales/index.ts'
import type { ShareTarget } from './share-popover.tsx'

export type ExportFormatOption = 'biu' | 'markdown' | 'json' | 'pdf'

declare global {
  interface Window {
    biuExport?: {
      available?: boolean
      printToPdf?: (opts: {
        urlPath: string
        title?: string
      }) => Promise<{ ok: boolean; canceled?: boolean; filePath?: string; error?: string }>
    }
  }
}

function parseFilenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback
  const star = /filename\*=UTF-8''([^;\r\n]+)/i.exec(header)
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim())
    } catch {
      /* ignore */
    }
  }
  const plain = /filename="([^"]+)"/i.exec(header)
  if (plain?.[1]) return plain[1]
  return fallback
}

function parseExportMetaHeader(header: string | null): ExportMetaHeader | null {
  if (!header) return null
  try {
    return JSON.parse(decodeURIComponent(header)) as ExportMetaHeader
  } catch {
    return null
  }
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  window.setTimeout(() => {
    link.remove()
    URL.revokeObjectURL(url)
  }, 1500)
}

async function runWebPrintFallback(urlPath: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const iframe = document.createElement('iframe')
    iframe.style.position = 'fixed'
    iframe.style.width = '0'
    iframe.style.height = '0'
    iframe.style.border = '0'
    iframe.style.visibility = 'hidden'
    iframe.setAttribute('aria-hidden', 'true')
    iframe.src = urlPath

    let settled = false
    let pollTimer = 0
    let cleanupTimer = 0

    const cleanup = () => {
      window.clearInterval(pollTimer)
      window.clearTimeout(cleanupTimer)
      iframe.remove()
    }
    const done = (err?: Error) => {
      if (settled) return
      settled = true
      if (err) {
        cleanup()
        reject(err)
      } else {
        resolve()
      }
    }

    const startTime = Date.now()
    iframe.addEventListener('error', () => done(new Error('failed to load print preview')), { once: true })
    iframe.addEventListener(
      'load',
      () => {
        const cw = iframe.contentWindow as
          | (Window & { __BIU_PRINT_READY__?: boolean; __BIU_PRINT_ERROR__?: string })
          | null
        if (!cw) {
          done(new Error('unable to access print frame'))
          return
        }
        const checkReady = () => {
          if (settled) return
          if (cw.__BIU_PRINT_ERROR__) {
            done(new Error(cw.__BIU_PRINT_ERROR__))
            return
          }
          if (cw.__BIU_PRINT_READY__ === true || Date.now() - startTime > 15_000) {
            window.clearInterval(pollTimer)
            cw.addEventListener('afterprint', cleanup, { once: true })
            cleanupTimer = window.setTimeout(cleanup, 60_000)
            try {
              cw.focus()
              cw.print()
              done()
            } catch (err) {
              done(err instanceof Error ? err : new Error(String(err)))
            }
          }
        }
        pollTimer = window.setInterval(checkReady, 120)
        checkReady()
      },
      { once: true },
    )

    document.body.appendChild(iframe)
  })
}

export function ShareExportTab({ target }: { target: ShareTarget }) {
  const t = useT(FS_NAMESPACE)
  const [format, setFormat] = useState<ExportFormatOption>('biu')
  const [textOnly, setTextOnly] = useState(false)
  const [embedAssetsBase64, setEmbedAssetsBase64] = useState(false)
  const [includeRawToolOutput, setIncludeRawToolOutput] = useState(false)
  const [busy, setBusy] = useState(false)
  const [doneText, setDoneText] = useState('')
  const [error, setError] = useState('')

  const isAgent = target.collection === '/agents'

  const formats: ReadonlyArray<{
    id: ExportFormatOption
    label: string
    badge?: string
    desc: string
  }> = [
    {
      id: 'biu',
      label: t('share.export.format.biu.label'),
      badge: t('share.export.format.biu.badge'),
      desc: t('share.export.format.biu.desc'),
    },
    {
      id: 'markdown',
      label: t('share.export.format.markdown.label'),
      desc: t('share.export.format.markdown.desc'),
    },
    {
      id: 'json',
      label: t('share.export.format.json.label'),
      desc: t('share.export.format.json.desc'),
    },
    {
      id: 'pdf',
      label: t('share.export.format.pdf.label'),
      desc: t('share.export.format.pdf.desc'),
    },
  ]

  const actionLabel =
    format === 'biu'
      ? t('share.export.action.biu')
      : format === 'markdown'
        ? t('share.export.action.markdown')
        : format === 'json'
          ? t('share.export.action.json')
          : t('share.export.action.pdf')

  async function handleExport() {
    if (busy) return
    setBusy(true)
    setError('')
    setDoneText('')
    try {
      if (format === 'pdf') {
        const qs = new URLSearchParams({
          collection: target.collection,
          id: target.recordId,
          ...(isAgent && includeRawToolOutput ? { includeRawToolOutput: '1' } : {}),
        })
        const urlPath = `/export-print?${qs.toString()}`
        if (window.biuExport?.available && typeof window.biuExport.printToPdf === 'function') {
          const result = await window.biuExport.printToPdf({ urlPath, title: target.title })
          if (result.canceled) return
          if (!result.ok) {
            throw new Error(result.error || t('share.export.failed'))
          }
          setDoneText(t('share.export.done'))
          window.setTimeout(() => setDoneText(''), 2500)
          return
        }
        await runWebPrintFallback(urlPath)
        setDoneText(t('share.export.done'))
        window.setTimeout(() => setDoneText(''), 2500)
        return
      }

      const res = await apiFetch('/api/db/export', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          collection: target.collection,
          recordId: target.recordId,
          format,
          options: {
            ...(format === 'markdown' ? { textOnly } : {}),
            ...(format === 'json' ? { embedAssetsBase64 } : {}),
            ...(isAgent ? { includeRawToolOutput } : {}),
          },
        }),
      })

      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string }
        throw new Error(body.error || t('share.export.failed'))
      }

      const blob = await res.blob()
      const meta = parseExportMetaHeader(res.headers.get('x-biu-export-meta'))
      const fallbackExt = format === 'biu' ? '.biu' : format === 'json' ? '.json' : '.md'
      const filename =
        meta?.filename ||
        parseFilenameFromDisposition(res.headers.get('content-disposition'), `${target.recordId}${fallbackExt}`)
      triggerBrowserDownload(blob, filename)

      const summary =
        meta && meta.assetCount > 0
          ? t('share.export.doneWithAssets', { count: meta.assetCount })
          : t('share.export.done')
      setDoneText(summary)
      window.setTimeout(() => setDoneText(''), 2500)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('share.export.failed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="fsdb-export-section" data-testid="fsdb-share-export-panel">
      <div className="fsdb-export-formats" role="radiogroup" aria-label={t('share.export.formatAria')}>
        {formats.map((item) => {
          const selected = format === item.id
          return (
            <button
              key={item.id}
              type="button"
              role="radio"
              aria-checked={selected}
              className={`fsdb-export-format-card${selected ? ' is-selected' : ''}`}
              data-testid={`fsdb-export-format-${item.id}`}
              onClick={() => {
                setFormat(item.id)
                setError('')
                setDoneText('')
              }}
            >
              <span className="fsdb-export-format-head">
                <strong>{item.label}</strong>
                {item.badge ? <em className="fsdb-export-badge">{item.badge}</em> : null}
              </span>
              <span className="fsdb-export-format-desc">{item.desc}</span>
            </button>
          )
        })}
      </div>

      {format === 'markdown' ? (
        <label className="fsdb-export-option" data-testid="fsdb-export-opt-text-only">
          <input
            type="checkbox"
            checked={textOnly}
            onChange={(event) => setTextOnly(event.currentTarget.checked)}
          />
          <span>
            <strong>{t('share.export.option.textOnly')}</strong>
            <em>{t('share.export.option.textOnlyHint')}</em>
          </span>
        </label>
      ) : null}

      {format === 'json' ? (
        <label className="fsdb-export-option" data-testid="fsdb-export-opt-embed-base64">
          <input
            type="checkbox"
            checked={embedAssetsBase64}
            onChange={(event) => setEmbedAssetsBase64(event.currentTarget.checked)}
          />
          <span>
            <strong>{t('share.export.option.embedBase64')}</strong>
            <em>{t('share.export.option.embedBase64Hint')}</em>
          </span>
        </label>
      ) : null}

      {isAgent ? (
        <>
          <div className="fsdb-export-security-note" data-testid="fsdb-export-agent-security-note">
            <ShieldCheckIcon aria-hidden className="size-4 shrink-0" />
            <span>{t('share.export.agentSecurityNotice')}</span>
          </div>
          <label className="fsdb-export-option" data-testid="fsdb-export-opt-raw-tools">
            <input
              type="checkbox"
              checked={includeRawToolOutput}
              onChange={(event) => setIncludeRawToolOutput(event.currentTarget.checked)}
            />
            <span>
              <strong>{t('share.export.option.includeRawToolOutput')}</strong>
              <em>{t('share.export.option.includeRawToolOutputHint')}</em>
            </span>
          </label>
        </>
      ) : null}

      <div className="fsdb-export-actions">
        <button
          type="button"
          className="fsdb-share-publish fsdb-export-submit"
          disabled={busy}
          data-testid="fsdb-export-submit"
          onClick={() => void handleExport()}
        >
          {doneText ? <CheckIcon aria-hidden className="size-4" /> : <ArrowDownTrayIcon aria-hidden className="size-4" />}
          <span>{busy ? t('share.export.exporting') : doneText || actionLabel}</span>
        </button>
      </div>

      {error ? (
        <p className="fsdb-share-error" role="alert" data-testid="fsdb-export-error">
          {error}
        </p>
      ) : null}
    </section>
  )
}
