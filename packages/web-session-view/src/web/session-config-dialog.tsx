import { callApi, callApiResult } from '@biu/web-client/typed-api'
import { FSDB_CONTRACTS, SESSION_CONTRACTS, type ContractBody } from '@biu/types/api-contracts'
import './session-config.css'
import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { WrenchScrewdriverIcon, XMarkIcon } from '@heroicons/react/16/solid'
import { CellMulti } from '@biu/biu-ui/db-ui'
import { slugTagId } from '@biu/biu-ui/ui-utils'
import { t as translate } from '@biu/public-i18n'
import { useLocale, useT } from '@biu/public-i18n/react'
import { normalizeSchemaValue, type CollectionSchemaPack, type SchemaFieldValue } from '@biu/type-file-system'
import {
  bindSessionView,
  useSessionViewValue,
  type SessionViewService,
} from './index.ts'
import { ChatOutlineFilterFields } from './chat-outline-fields.tsx'
import { SESSION_VIEW_I18N_NS, ensureSessionViewLocales } from './locales/index.ts'

ensureSessionViewLocales()

type ToolSourceId = 'minimal' | 'db' | 'plugin' | 'store'
type AgentMode = 'standard' | 'file' | 'minimal'
type ChatProvider = 'deepseek' | 'openai'

interface InspectorTool {
  name: string
  description: string
  source: ToolSourceId
  active: boolean
  configurable: boolean
}

interface InspectorSource {
  id: ToolSourceId
  label: string
  description: string
}

interface SessionConfigFields {
  title?: string
  provider?: ChatProvider
  model?: string
  systemPrompt?: string
  agentMode?: AgentMode
  extraTools?: string[]
  tag?: SchemaFieldValue
  pinned?: boolean
  autoCompactInputTokens?: number
}

interface InspectorPayload {
  sessionId: string
  title?: string | null
  agentMode: AgentMode
  extraTools: string[]
  defaults?: SessionConfigFields & { agentMode: AgentMode; extraTools: string[]; provider: ChatProvider; model: string; systemPrompt: string }
  config?: SessionConfigFields | null
  effective?: SessionConfigFields & { agentMode: AgentMode; extraTools: string[]; provider: ChatProvider; model: string; systemPrompt: string }
  sources: InspectorSource[]
  tools: InspectorTool[]
  contextWindow?: '200k' | '1m'
  contextWindowTokens?: number
}

function SessionTagPicker({
  value,
  disabled,
  onChange,
}: {
  value: unknown
  disabled?: boolean
  onChange: (next: SchemaFieldValue) => void
}) {
  const locale = useLocale()
  const t = useT(SESSION_VIEW_I18N_NS)
  const parsed = normalizeSchemaValue(value)
  const [catalog, setCatalog] = useState<CollectionSchemaPack[]>([])

  useEffect(() => {
    let cancelled = false
    void callApi(FSDB_CONTRACTS.getTags)
      .then((body) => {
        if (cancelled || !Array.isArray(body.tags)) return
        setCatalog(body.tags as CollectionSchemaPack[])
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  function applyTags(nextIds: string[]) {
    let packs = catalog
    const used = new Set(packs.map((tag) => tag.id))
    const resolved: string[] = []
    for (const item of nextIds) {
      if (used.has(item)) {
        resolved.push(item)
        continue
      }
      const hit = packs.find((tag) => tag.label === item)
      if (hit) {
        resolved.push(hit.id)
        continue
      }
      const id = slugTagId(item, used)
      packs = [...packs, { id, label: item, fields: [] }]
      used.add(id)
      resolved.push(id)
    }
    const apply = () => {
      const keep = new Set(resolved)
      const values: SchemaFieldValue['values'] = {}
      for (const id of resolved) values[id] = parsed.values[id] ?? {}
      for (const [id, bag] of Object.entries(parsed.values)) {
        if (keep.has(id)) values[id] = bag
      }
      onChange({ tags: resolved, values })
    }
    if (packs !== catalog) {
      void callApiResult(FSDB_CONTRACTS.saveTags, {
        body: { tags: packs },
        allowEmptyResponse: true,
      })
        .then((res) => {
          if (!res.ok) return
          setCatalog(packs)
          apply()
        })
        .catch(() => undefined)
      return
    }
    apply()
  }

  return (
    <div className={disabled ? 'pointer-events-none opacity-50' : undefined}>
      <CellMulti
        values={parsed.tags}
        options={catalog.map((tag) => ({ value: tag.id, label: tag.label }))}
        onChange={applyTags}
        multiple
        placeholder={t('config.tagPlaceholder')}
      />
    </div>
  )
}

export type SessionConfigDialogProps = {
  open: boolean
  onClose: () => void
  useSessionView: ReturnType<typeof bindSessionView>
  sessionView: SessionViewService
  capabilitiesSection?: ReactNode
}

async function fetchSessionInspectorPayload(
  sessionId: string,
): Promise<{ ok: true; body: InspectorPayload } | { ok: false; error: string }> {
  try {
    const res = await callApiResult(SESSION_CONTRACTS.inspector, {
      params: { id: sessionId },
    })
    if (!res.ok) return { ok: false, error: `Error: HTTP ${res.status}` }
    return { ok: true, body: res.data as unknown as InspectorPayload }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
}

async function patchSessionConfigRequest(
  sessionId: string,
  patch: ContractBody<typeof SESSION_CONTRACTS.updateConfig>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await callApiResult(SESSION_CONTRACTS.updateConfig, {
      params: { id: sessionId },
      body: patch,
      allowEmptyResponse: true,
    })
    if (!res.ok) {
      return {
        ok: false,
        error: translate('error.saveConfig', { status: res.status }, { ns: SESSION_VIEW_I18N_NS }),
      }
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
}

const DEFAULT_HOST_SYSTEM_PROMPT_ZH =
  '你是控制台里的助手。需要时调用当前已注册的 tools；插件卸载后对应 tool 会消失。回答简洁。'

function displaySystemPrompt(raw: string, localizedDefault: string): string {
  return raw === DEFAULT_HOST_SYSTEM_PROMPT_ZH ? localizedDefault : raw
}

export const SessionConfigDialog = memo(function SessionConfigDialog({
  open,
  onClose,
  useSessionView,
  sessionView,
  capabilitiesSection,
}: SessionConfigDialogProps) {
  const locale = useLocale()
  const t = useT(SESSION_VIEW_I18N_NS)
  const sessionId = useSessionViewValue(sessionView ?? useSessionView, (state) => state.sessionId)
  const [data, setData] = useState<InspectorPayload | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [promptDraft, setPromptDraft] = useState('')
  const [compactDraft, setCompactDraft] = useState('')
  const titleFocusedRef = useRef(false)
  const promptFocusedRef = useRef(false)
  const compactFocusedRef = useRef(false)
  const refreshInFlightRef = useRef(false)

  const refresh = useCallback(async () => {
    if (!sessionId || !open) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    if (refreshInFlightRef.current) return
    refreshInFlightRef.current = true
    const result = await fetchSessionInspectorPayload(sessionId)
    if (result.ok) {
      const body = result.body
      setData(body)
      if (!titleFocusedRef.current) setTitleDraft(body.config?.title ?? '')
      if (!promptFocusedRef.current) {
        const rawPrompt =
          typeof body.config?.systemPrompt === 'string'
            ? body.config.systemPrompt
            : (body.defaults?.systemPrompt ?? '')
        setPromptDraft(displaySystemPrompt(rawPrompt, translate('sessionView:config.defaultSystemPrompt')))
      }
      if (!compactFocusedRef.current) {
        const cap = body.contextWindowTokens && body.contextWindowTokens > 0 ? body.contextWindowTokens : 200_000
        const tokens = body.config?.autoCompactInputTokens
        setCompactDraft(String(tokens && tokens > 0 ? Math.min(tokens, cap) : cap))
      }
      setError('')
    } else {
      setError(result.error)
    }
    refreshInFlightRef.current = false
  }, [sessionId, open])

  // 打开时刷新一次，并在打开期间轮询保持同步（隐藏页签暂停定时器，切回可见时立即刷新并恢复轮询）
  useEffect(() => {
    if (!open || !sessionId) return
    let timer: number | null = null
    const stopPolling = () => {
      if (timer !== null) {
        window.clearInterval(timer)
        timer = null
      }
    }
    const startPolling = () => {
      if (timer !== null) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      timer = window.setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          stopPolling()
          return
        }
        void refresh()
      }, 5000)
    }
    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
      void refresh()
      startPolling()
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        stopPolling()
        return
      }
      if (document.visibilityState === 'visible') {
        void refresh()
        startPolling()
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      stopPolling()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [open, sessionId, refresh])

  async function patchSessionConfig(patch: ContractBody<typeof SESSION_CONTRACTS.updateConfig>) {
    if (!sessionId) return
    setBusy(true)
    setError('')
    const result = await patchSessionConfigRequest(sessionId, patch)
    if (result.ok) {
      await refresh()
      void sessionView.refreshSessions({ refresh: true })
    } else {
      setError(result.error)
    }
    setBusy(false)
  }

  function toggleExtra(name: string, checked: boolean) {
    const current = data?.effective?.extraTools ?? data?.extraTools ?? []
    const next = checked
      ? [...new Set([...current, name])]
      : current.filter((item) => item !== name)
    void patchSessionConfig({ extraTools: next, agentMode: 'minimal' })
  }

  if (!open) return null

  const defaults = data?.defaults
  const effective = data?.effective
  const tools = data?.tools ?? []
  const activeToolCount = tools.filter((tool) => tool.active).length
  const contextCap = data?.contextWindowTokens && data.contextWindowTokens > 0 ? data.contextWindowTokens : 200_000

  return (
    <div
      className="biu-float-overlay"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={t('config.dialogAria')}
      data-testid="session-config-dialog"
    >
      <div
        className="biu-float scfg-float"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="biu-float-head scfg-head">
          <h2 className="biu-float-title scfg-title">{t('config.title')}</h2>
          <button
            type="button"
            className="biu-float-close"
            title={t('config.close')}
            aria-label={t('config.close')}
            onClick={onClose}
          >
            <XMarkIcon className="size-4 shrink-0" />
          </button>
        </div>
        <div className="scfg-body">
          {error ? (
            <div className="scfg-error" role="alert">
              {error}
            </div>
          ) : null}
          {!sessionId ? (
            <div className="scfg-hint">{t('config.openSessionHint')}</div>
          ) : (
            <div className="scfg-sections">
              <div className="scfg-section">
                <label className="scfg-field">
                  <span className="scfg-label">{t('config.nameLabel')}</span>
                  <input
                    className="scfg-input"
                    value={titleDraft}
                    placeholder={defaults?.title || t('config.namePlaceholder')}
                    disabled={busy}
                    data-testid="config-session-title"
                    onChange={(event) => setTitleDraft(event.target.value)}
                    onFocus={() => {
                      titleFocusedRef.current = true
                    }}
                    onBlur={() => {
                      titleFocusedRef.current = false
                      const next = titleDraft.trim()
                      const prev = data?.config?.title ?? ''
                      if (next === prev) return
                      void patchSessionConfig({ title: next || null })
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter') return
                      event.preventDefault()
                      ;(event.target as HTMLInputElement).blur()
                    }}
                  />
                </label>

                <div className="scfg-field">
                  <span className="scfg-label">{t('config.tagLabel')}</span>
                  <div className="scfg-tag-box">
                    <SessionTagPicker
                      value={data?.config?.tag}
                      disabled={busy}
                      onChange={(tag) => void patchSessionConfig({ tag })}
                    />
                  </div>
                </div>

                <label className="scfg-field">
                  <span className="scfg-label">{t('config.systemPromptLabel')}</span>
                  <textarea
                    className="scfg-textarea"
                    value={promptDraft}
                    placeholder={t('config.systemPromptPlaceholder')}
                    disabled={busy}
                    data-testid="config-system-prompt"
                    onChange={(event) => setPromptDraft(event.target.value)}
                    onFocus={() => {
                      promptFocusedRef.current = true
                    }}
                    onBlur={() => {
                      promptFocusedRef.current = false
                      const rawPrev =
                        typeof data?.config?.systemPrompt === 'string'
                          ? data.config.systemPrompt
                          : (defaults?.systemPrompt ?? '')
                      const prevDisplay = displaySystemPrompt(rawPrev, t('config.defaultSystemPrompt'))
                      if (promptDraft === prevDisplay || promptDraft === rawPrev) return
                      void patchSessionConfig({ systemPrompt: promptDraft })
                    }}
                  />
                </label>
              </div>

              <div className="scfg-section">
                <ChatOutlineFilterFields />

                <label className="scfg-row">
                  <div className="scfg-row-copy">
                    <span className="scfg-label">{t('config.autoCompactLabel')}</span>
                    <span className="scfg-hint">
                      {t('config.autoCompactHint', { cap: contextCap.toLocaleString() })}
                    </span>
                  </div>
                  <input
                    className="scfg-input scfg-input-compact"
                    inputMode="numeric"
                    value={compactDraft}
                    disabled={busy}
                    data-testid="config-auto-compact"
                    onChange={(event) => setCompactDraft(event.target.value.replace(/[^\d]/g, ''))}
                    onFocus={() => {
                      compactFocusedRef.current = true
                    }}
                    onBlur={() => {
                      compactFocusedRef.current = false
                      const raw = compactDraft.trim() ? Number(compactDraft) : contextCap
                      const next = Number.isFinite(raw) ? Math.min(Math.max(1, Math.floor(raw)), contextCap) : contextCap
                      setCompactDraft(String(next))
                      const prev = data?.config?.autoCompactInputTokens
                      if (prev === next) return
                      void patchSessionConfig({ autoCompactInputTokens: next })
                    }}
                  />
                </label>
              </div>

              {capabilitiesSection ? (
                <div className="scfg-section" data-testid="config-capabilities-section">
                  {capabilitiesSection}
                </div>
              ) : null}

              {tools.length > 0 ? (
                <div className="scfg-section">
                  <div className="scfg-tools-head">
                    <span className="scfg-label">{t('config.toolsLabel')}</span>
                    <span className="scfg-hint">
                      {t('config.toolsAvailableCount', { active: activeToolCount, total: tools.length })}
                    </span>
                  </div>
                  <ul className="scfg-tools-list" data-testid="config-tools">
                    {tools.map((tool) => (
                      <li
                        key={tool.name}
                        className={`scfg-tool-row${tool.active ? ' is-active' : ''}`}
                        data-tool={tool.name}
                        title={tool.description || tool.name}
                      >
                        {tool.configurable ? (
                          <input
                            type="checkbox"
                            className="scfg-tool-check"
                            checked={(effective?.extraTools ?? data?.extraTools ?? []).includes(tool.name)}
                            disabled={busy}
                            aria-label={t('config.toolEnableAria', { name: tool.name })}
                            onChange={(event) => toggleExtra(tool.name, event.target.checked)}
                          />
                        ) : (
                          <span className="scfg-tool-icon" aria-hidden>
                            <WrenchScrewdriverIcon className="size-3.5" />
                          </span>
                        )}
                        <span className="scfg-tool-name">{tool.name}</span>
                        <span className={`scfg-tool-status${tool.active ? ' is-active' : ''}`}>
                          {tool.active ? t('config.toolActive') : t('config.toolInactive')}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  )
})
