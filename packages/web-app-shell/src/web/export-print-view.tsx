import { useEffect, useMemo, useRef, useState } from 'react'
import DOMPurify from 'dompurify'
import hljs from 'highlight.js'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import { Marked } from 'marked'
import { apiFetch } from '@biu/web-client/api-client'
import type { BiuAgentArchiveRecord, BiuPageArchiveRecord, ExportPrintPayload } from '@biu/types/archive'
import './export-print.css'

declare global {
  interface Window {
    __BIU_PRINT_READY__?: boolean
    __BIU_PRINT_ERROR__?: string
  }
}

const printMarked = new Marked({
  gfm: true,
  breaks: false,
  async: false,
  renderer: {
    code({ text, lang }: { text: string; lang?: string }) {
      const language = lang?.trim() && hljs.getLanguage(lang.trim()) ? lang.trim() : ''
      const highlighted = language
        ? hljs.highlight(text, { language, ignoreIllegals: true }).value
        : escapeHtml(text)
      return `<pre><code class="hljs${language ? ` language-${escapeHtml(language)}` : ''}">${highlighted}</code></pre>`
    },
  },
})

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Render block ($$...$$) and inline ($...$) LaTeX math into vector HTML before Markdown parsing. */
function renderMathPlaceholders(markdown: string): { text: string; blocks: Map<string, string> } {
  const blocks = new Map<string, string>()
  let idx = 0
  const stash = (latex: string, displayMode: boolean) => {
    const token = `BIUMATHPLACEHOLDER${idx++}END`
    try {
      const html = katex.renderToString(latex.trim(), { displayMode, throwOnError: false })
      blocks.set(token, html)
    } catch {
      blocks.set(token, `<code>${escapeHtml(latex)}</code>`)
    }
    return token
  }

  // Protect fenced code blocks from math replacement
  const codeStash = new Map<string, string>()
  let codeIdx = 0
  let text = markdown.replace(/(^|\n)(```|~~~)[\s\S]*?\n\2(?=\n|$)/g, (m) => {
    const key = `BIUCODEPLACEHOLDER${codeIdx++}END`
    codeStash.set(key, m)
    return key
  })

  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_m, expr: string) => `\n\n${stash(expr, true)}\n\n`)
  text = text.replace(/(?<!\$)\$(?!\$)([^$\n]+?)(?<!\$)\$(?!\$)/g, (_m, expr: string) => stash(expr, false))

  for (const [key, raw] of codeStash) {
    text = text.split(key).join(raw)
  }
  return { text, blocks }
}

export function renderSanitizedPrintHtml(markdown: string): string {
  const { text, blocks } = renderMathPlaceholders(String(markdown ?? ''))
  let html = String(printMarked.parse(text) ?? '')
  for (const [token, mathHtml] of blocks) {
    html = html.split(token).join(mathHtml)
  }
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true, mathMl: true, svg: true },
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'textarea', 'select'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'onblur'],
  })
}

function SanitizedMarkdown({ source }: { source: string }) {
  const html = useMemo(() => renderSanitizedPrintHtml(source), [source])
  return <div className="biu-print-markdown" dangerouslySetInnerHTML={{ __html: html }} />
}

function PagePrintBody({ record, exportedAt }: { record: BiuPageArchiveRecord; exportedAt: string }) {
  const banner =
    record.meta.banner && typeof record.meta.banner === 'object'
      ? (record.meta.banner as { kind?: string; src?: string; url?: string })
      : null
  const coverSrc =
    banner && (banner.kind === 'image' || banner.kind === 'photo')
      ? String(banner.src || banner.url || '')
      : ''

  return (
    <article className="biu-print-root" data-testid="biu-export-print-page">
      {coverSrc ? <img className="biu-print-cover" src={coverSrc} alt={record.meta.title} /> : null}
      <header className="biu-print-header">
        <div className="biu-print-title-row">
          {record.meta.emoji ? <span className="biu-print-emoji">{record.meta.emoji}</span> : null}
          <h1 className="biu-print-title">{record.meta.title}</h1>
        </div>
        <div className="biu-print-meta">
          <span>{new Date(exportedAt).toLocaleString()}</span>
          {Array.isArray(record.meta.tags)
            ? record.meta.tags.map((tag) => (
                <span key={tag} className="biu-print-badge">
                  {tag}
                </span>
              ))
            : null}
        </div>
      </header>
      <SanitizedMarkdown source={record.content.body ?? ''} />
    </article>
  )
}

function AgentPrintBody({
  record,
  exportedAt,
  redacted,
}: {
  record: BiuAgentArchiveRecord
  exportedAt: string
  redacted: boolean
}) {
  const cfg = (record.meta.config ?? {}) as Record<string, unknown>
  const events = record.events ?? []
  const toolCallsById = new Map<string, { name: string; arguments: string }>()
  for (const ev of events) {
    if (ev.type === 'tool/call' && typeof ev.id === 'string') {
      toolCallsById.set(ev.id, {
        name: String(ev.name ?? 'tool'),
        arguments: String(ev.arguments ?? ''),
      })
    }
  }

  return (
    <article className="biu-print-root" data-testid="biu-export-print-agent">
      <header className="biu-print-header">
        <div className="biu-print-title-row">
          {typeof cfg.emoji === 'string' && cfg.emoji ? (
            <span className="biu-print-emoji">{cfg.emoji}</span>
          ) : null}
          <h1 className="biu-print-title">{record.meta.title}</h1>
        </div>
        <div className="biu-print-meta">
          <span>{new Date(exportedAt).toLocaleString()}</span>
          {typeof cfg.model === 'string' && cfg.model ? (
            <span className="biu-print-badge">{cfg.model}</span>
          ) : null}
          {record.meta.projectHint?.name ? (
            <span className="biu-print-badge">
              {record.meta.projectHint.name}
              {record.meta.projectHint.branch ? ` (${record.meta.projectHint.branch})` : ''}
            </span>
          ) : null}
          {redacted ? <span className="biu-print-badge">Sanitized</span> : null}
        </div>
      </header>

      <div className="biu-print-turns">
        {events.map((ev, idx) => {
          const type = String(ev.type ?? '')
          if (type === 'user/message') {
            const text = String(ev.text ?? '').trim()
            const images = Array.isArray(ev.images)
              ? (ev.images as Array<{ name?: string; url?: string }>)
              : []
            return (
              <section key={idx} className="biu-print-msg is-user">
                <div className="biu-print-msg-role">User</div>
                {text ? <SanitizedMarkdown source={text} /> : null}
                {images.length > 0 ? (
                  <div className="biu-print-msg-images">
                    {images.map((img, i) =>
                      img.url ? <img key={i} src={img.url} alt={img.name || 'image'} /> : null,
                    )}
                  </div>
                ) : null}
              </section>
            )
          }

          if (type === 'assistant/message') {
            const text = String(ev.text ?? '').trim()
            if (!text) return null
            return (
              <section key={idx} className="biu-print-msg is-assistant">
                <div className="biu-print-msg-role">Assistant</div>
                <SanitizedMarkdown source={text} />
              </section>
            )
          }

          if (type === 'tool/result') {
            const id = String(ev.id ?? '')
            const name = String(ev.name ?? toolCallsById.get(id)?.name ?? 'tool')
            const ok = ev.ok !== false
            const callArgs = id ? toolCallsById.get(id)?.arguments : ''
            const detail = String(ev.detail ?? '').trim()
            return (
              <section key={idx} className="biu-print-tool-card">
                <div className="biu-print-tool-head">
                  <span>Tool: {name}</span>
                  <span className={`biu-print-tool-status ${ok ? 'is-ok' : 'is-err'}`}>
                    {ok ? 'OK' : 'ERROR'}
                  </span>
                </div>
                {callArgs ? <pre className="biu-print-tool-pre">{callArgs}</pre> : null}
                {detail ? <pre className="biu-print-tool-pre">{detail}</pre> : null}
              </section>
            )
          }

          return null
        })}
      </div>
    </article>
  )
}

async function waitForPrintAssets(container: HTMLElement | null): Promise<void> {
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    await document.fonts.ready.catch(() => undefined)
  }
  if (!container) return
  const imgs = Array.from(container.querySelectorAll('img'))
  await Promise.all(
    imgs.map(async (img) => {
      if (img.complete) {
        if (typeof img.decode === 'function') {
          await img.decode().catch(() => undefined)
        }
        return
      }
      await new Promise<void>((resolve) => {
        const done = () => resolve()
        img.addEventListener('load', done, { once: true })
        img.addEventListener('error', done, { once: true })
        window.setTimeout(done, 8000)
      })
      if (typeof img.decode === 'function') {
        await img.decode().catch(() => undefined)
      }
    }),
  )
}

export function ExportPrintView() {
  const containerRef = useRef<HTMLDivElement>(null)
  const [payload, setPayload] = useState<ExportPrintPayload | null>(null)
  const [error, setError] = useState('')

  const params = useMemo(() => new URLSearchParams(window.location.search), [])
  const collection = params.get('collection')
  const recordId = params.get('id')?.trim() ?? ''
  const includeRawToolOutput = params.get('includeRawToolOutput') === '1'
  const autoprint = params.get('autoprint') === '1'

  useEffect(() => {
    document.documentElement.classList.add('biu-export-print-page')
    return () => {
      document.documentElement.classList.remove('biu-export-print-page')
    }
  }, [])

  useEffect(() => {
    window.__BIU_PRINT_READY__ = false
    window.__BIU_PRINT_ERROR__ = ''
    if ((collection !== '/pages' && collection !== '/agents') || !recordId) {
      const msg = 'Invalid export print parameters'
      setError(msg)
      window.__BIU_PRINT_ERROR__ = msg
      return
    }
    let cancelled = false
    void apiFetch('/api/db/export/print-data', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ collection, recordId, includeRawToolOutput }),
    })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as ExportPrintPayload & { error?: string }
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
        if (!cancelled) {
          document.title = body.title || 'BIU Export'
          setPayload(body)
        }
      })
      .catch((err) => {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : String(err)
          setError(msg)
          window.__BIU_PRINT_ERROR__ = msg
        }
      })
    return () => {
      cancelled = true
    }
  }, [collection, recordId, includeRawToolOutput])

  useEffect(() => {
    if (!payload) return
    let cancelled = false
    void waitForPrintAssets(containerRef.current).then(() => {
      if (cancelled) return
      window.__BIU_PRINT_READY__ = true
      if (autoprint) {
        window.setTimeout(() => {
          if (!cancelled) window.print()
        }, 60)
      }
    })
    return () => {
      cancelled = true
    }
  }, [payload, autoprint])

  if (error) {
    return (
      <div className="biu-print-status is-error" role="alert">
        {error}
      </div>
    )
  }

  if (!payload) {
    return <div className="biu-print-status">Loading export preview…</div>
  }

  return (
    <div ref={containerRef}>
      {payload.record.kind === 'page' ? (
        <PagePrintBody record={payload.record} exportedAt={payload.exportedAt} />
      ) : (
        <AgentPrintBody record={payload.record} exportedAt={payload.exportedAt} redacted={payload.redacted} />
      )}
    </div>
  )
}
