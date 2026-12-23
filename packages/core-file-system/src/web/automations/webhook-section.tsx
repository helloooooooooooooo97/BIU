import { useState } from 'react'
import { ChevronDownIcon, ChevronUpIcon, PlusIcon, XMarkIcon } from '@heroicons/react/16/solid'
import { useT } from '@biu/public-i18n/react'
import type {
  AutomationTrigger,
  AutomationWebhookInfoView,
  WebhookAuthMode,
  WebhookIngestMode,
  WebhookSignaturePreset,
} from '@biu/type-file-system'
import { FS_NAMESPACE } from '../locales/index.ts'

type WebhookTrigger = Extract<AutomationTrigger, { type: 'webhook.received' }>

export function WebhookSection({
  trigger,
  webhook,
  ruleId,
  onChange,
  onRotate,
  onSimulatedTest,
}: {
  trigger: WebhookTrigger
  webhook?: AutomationWebhookInfoView
  ruleId?: string
  onChange: (next: WebhookTrigger) => void
  onRotate?: () => Promise<void>
  onSimulatedTest?: (samplePayload: Record<string, unknown>) => Promise<void>
}) {
  const t = useT(FS_NAMESPACE)
  const [copiedKey, setCopiedKey] = useState<'url' | 'secret' | null>(null)
  const [showCurl, setShowCurl] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [testing, setTesting] = useState(false)

  const origin = typeof window !== 'undefined' ? window.location.origin : ''
  const fullUrl = webhook?.url ? `${origin}${webhook.url}` : ''

  const mappingEntries = Object.entries(trigger.fieldMapping ?? {})

  const copyText = async (text: string, which: 'url' | 'secret') => {
    if (!text) return
    try {
      await navigator.clipboard?.writeText(text)
    } catch {
      /* ignore clipboard fallback */
    }
    setCopiedKey(which)
    window.setTimeout(() => setCopiedKey((prev) => (prev === which ? null : prev)), 1500)
  }

  const updateMapping = (entries: Array<[string, string]>) => {
    const next: Record<string, string> = {}
    for (const [k, v] of entries) {
      if (k.trim()) next[k.trim()] = v
    }
    onChange({ ...trigger, fieldMapping: Object.keys(next).length ? next : undefined })
  }

  const curlSnippet = fullUrl
    ? [
        `curl -X POST "${fullUrl}" \\`,
        `  -H "Content-Type: application/json" \\`,
        ...(trigger.authMode === 'bearer_header'
          ? [`  -H "${trigger.headerName || 'X-Webhook-Secret'}: <YOUR_SECRET>" \\`]
          : []),
        ...(trigger.authMode === 'hmac_sha256'
          ? [`  -H "X-BIU-Timestamp: $(date +%s)" \\`, `  -H "X-BIU-Signature-256: sha256=<HMAC_HEX>" \\`]
          : []),
        `  -d '{"title":"External alert","status":"open"}'`,
      ].join('\n')
    : ''

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {webhook && fullUrl ? (
        <div className="fsdb-auto-field">
          <span className="fsdb-auto-label">{t('automation.webhook.urlLabel')}</span>
          <div className="fsdb-auto-row">
            <input
              type="text"
              readOnly
              className="fsdb-auto-input fsdb-auto-mono"
              value={fullUrl}
              data-testid="fsdb-auto-webhook-url"
            />
            <button
              type="button"
              className="fsdb-auto-btn"
              onClick={() => void copyText(fullUrl, 'url')}
            >
              {copiedKey === 'url' ? t('automation.webhook.copied') : t('automation.webhook.copy')}
            </button>
          </div>
          {webhook.secretPreview ? (
            <div className="fsdb-auto-row" style={{ marginTop: 4 }}>
              <span className="fsdb-auto-label" style={{ flex: 'none' }}>
                {t('automation.webhook.secretLabel')}:
              </span>
              <code className="fsdb-auto-mono" style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {webhook.secretPreview}
              </code>
              {!webhook.secretPreview.startsWith('••••') ? (
                <button
                  type="button"
                  className="fsdb-auto-btn"
                  onClick={() => void copyText(webhook.secretPreview!, 'secret')}
                >
                  {copiedKey === 'secret' ? t('automation.webhook.copied') : t('automation.webhook.copy')}
                </button>
              ) : null}
              {onRotate ? (
                <button
                  type="button"
                  className="fsdb-auto-btn"
                  disabled={rotating}
                  data-testid="fsdb-auto-webhook-rotate"
                  onClick={async () => {
                    if (typeof window !== 'undefined' && !window.confirm(t('automation.webhook.rotateConfirm'))) return
                    setRotating(true)
                    try {
                      await onRotate()
                    } finally {
                      setRotating(false)
                    }
                  }}
                >
                  {t('automation.webhook.rotate')}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="fsdb-auto-banner is-warn">{t('automation.webhook.saveToGenerate')}</div>
      )}

      <div className="fsdb-auto-row">
        <label className="fsdb-auto-field">
          <span className="fsdb-auto-label">{t('automation.webhook.authMode')}</span>
          <select
            className="fsdb-auto-select"
            value={trigger.authMode ?? 'token_only'}
            onChange={(e) => onChange({ ...trigger, authMode: e.target.value as WebhookAuthMode })}
          >
            <option value="token_only">{t('automation.webhook.authTokenOnly')}</option>
            <option value="hmac_sha256">{t('automation.webhook.authHmac')}</option>
            <option value="bearer_header">{t('automation.webhook.authBearer')}</option>
          </select>
        </label>

        {trigger.authMode === 'hmac_sha256' ? (
          <label className="fsdb-auto-field">
            <span className="fsdb-auto-label">{t('automation.webhook.preset')}</span>
            <select
              className="fsdb-auto-select"
              value={trigger.signaturePreset ?? 'biu'}
              onChange={(e) => onChange({ ...trigger, signaturePreset: e.target.value as WebhookSignaturePreset })}
            >
              <option value="biu">BIU (X-BIU-Signature-256)</option>
              <option value="github">GitHub (X-Hub-Signature-256)</option>
              <option value="feishu">Feishu / Lark</option>
              <option value="custom">Custom HMAC</option>
            </select>
          </label>
        ) : null}

        {trigger.authMode === 'bearer_header' ? (
          <label className="fsdb-auto-field">
            <span className="fsdb-auto-label">Header</span>
            <input
              type="text"
              className="fsdb-auto-input fsdb-auto-mono"
              value={trigger.headerName ?? 'X-Webhook-Secret'}
              onChange={(e) => onChange({ ...trigger, headerName: e.target.value })}
            />
          </label>
        ) : null}
      </div>

      <div className="fsdb-auto-row">
        <label className="fsdb-auto-field">
          <span className="fsdb-auto-label">{t('automation.webhook.ingestMode')}</span>
          <select
            className="fsdb-auto-select"
            value={trigger.ingestMode ?? 'passthrough'}
            onChange={(e) => onChange({ ...trigger, ingestMode: e.target.value as WebhookIngestMode })}
          >
            <option value="passthrough">{t('automation.webhook.ingestPassthrough')}</option>
            <option value="create_record">{t('automation.webhook.ingestCreate')}</option>
            <option value="upsert_record">{t('automation.webhook.ingestUpsert')}</option>
          </select>
        </label>

        {trigger.ingestMode === 'upsert_record' ? (
          <label className="fsdb-auto-field">
            <span className="fsdb-auto-label">{t('automation.webhook.upsertKey')}</span>
            <input
              type="text"
              className="fsdb-auto-input fsdb-auto-mono"
              placeholder="title / tag::github::issueNumber"
              value={trigger.upsertKeyField ?? ''}
              onChange={(e) => onChange({ ...trigger, upsertKeyField: e.target.value })}
            />
          </label>
        ) : null}
      </div>

      {trigger.ingestMode === 'create_record' || trigger.ingestMode === 'upsert_record' ? (
        <div className="fsdb-auto-field">
          <div className="fsdb-auto-row" style={{ justifyContent: 'space-between' }}>
            <span className="fsdb-auto-label">{t('automation.webhook.fieldMapping')}</span>
            <button
              type="button"
              className="fsdb-auto-btn"
              onClick={() => updateMapping([...mappingEntries, ['title', '{{webhook.body.title}}']])}
            >
              <PlusIcon aria-hidden className="size-3.5" />
              <span>{t('automation.editor.addField')}</span>
            </button>
          </div>
          {mappingEntries.map(([fieldKey, tplVal], idx) => (
            <div key={idx} className="fsdb-auto-row">
              <input
                type="text"
                className="fsdb-auto-input fsdb-auto-mono"
                placeholder="title"
                value={fieldKey}
                onChange={(e) => {
                  const copy = [...mappingEntries]
                  copy[idx] = [e.target.value, tplVal]
                  updateMapping(copy)
                }}
              />
              <input
                type="text"
                className="fsdb-auto-input fsdb-auto-mono"
                placeholder="{{webhook.body.title}}"
                value={tplVal}
                onChange={(e) => {
                  const copy = [...mappingEntries]
                  copy[idx] = [fieldKey, e.target.value]
                  updateMapping(copy)
                }}
              />
              <button
                type="button"
                className="fsdb-auto-btn is-icon is-danger"
                aria-label="Remove field"
                onClick={() => updateMapping(mappingEntries.filter((_, i) => i !== idx))}
              >
                <XMarkIcon aria-hidden className="size-3.5" />
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {fullUrl ? (
        <div className="fsdb-auto-row is-between">
          <button type="button" className="fsdb-auto-btn" onClick={() => setShowCurl((v) => !v)}>
            <span>{t('automation.webhook.curlTitle')}</span>
            {showCurl ? <ChevronUpIcon aria-hidden className="size-3.5" /> : <ChevronDownIcon aria-hidden className="size-3.5" />}
          </button>
          {ruleId && onSimulatedTest ? (
            <button
              type="button"
              className="fsdb-auto-btn"
              disabled={testing}
              onClick={async () => {
                setTesting(true)
                try {
                  await onSimulatedTest({ title: 'Simulated Webhook Event', status: 'open' })
                } finally {
                  setTesting(false)
                }
              }}
            >
              {t('automation.webhook.simTest')}
            </button>
          ) : null}
        </div>
      ) : null}

      {showCurl && curlSnippet ? <pre className="fsdb-auto-pre">{curlSnippet}</pre> : null}
    </div>
  )
}
