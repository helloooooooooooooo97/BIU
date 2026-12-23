import {
  applyHostAgentState,
  switchAgentEngine,
  type HostAgentStateSnapshot,
  type SwitchEngineRequest,
} from '@biu/web-client/agent-status'
import { callApi, callApiResult } from '@biu/web-client/typed-api'
import { CONFIG_CONTRACTS, FSDB_CONTRACTS, SESSION_CONTRACTS, type ContractBody } from '@biu/types/api-contracts'
import { formatAcpCommandLine, localizeSessionMascotTitle, parseAcpCommandLine, type SessionAcpConfig, type SessionRuntime } from '@biu/types/session'
import './session-config.css'
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react'
import {
  AdjustmentsHorizontalIcon,
  Bars3BottomLeftIcon,
  BookmarkSquareIcon,
  MagnifyingGlassIcon,
  PuzzlePieceIcon,
  WrenchScrewdriverIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import { CellMulti } from '@biu/biu-ui/db-ui'
import { AcpCliIcon } from '@biu/biu-ui/acp-cli-icon'
import { slugTagId } from '@biu/biu-ui/ui-utils'
import { t as translate } from '@biu/public-i18n'
import { useLocale, useT } from '@biu/public-i18n/react'
import { normalizeSchemaValue, type CollectionSchemaPack, type SchemaFieldValue } from '@biu/type-file-system'
import {
  bindSessionView,
  useSessionViewValue,
  type SessionViewService,
} from './index.ts'
import { patchSessionConfigApi } from './session-http-api.ts'
import { ChatOutlineFilterFields } from './chat-outline-fields.tsx'
import { SESSION_VIEW_I18N_NS, ensureSessionViewLocales } from './locales/index.ts'

ensureSessionViewLocales()

type ToolSourceId = 'minimal' | 'db' | 'plugin' | 'store'
type AgentMode = 'standard' | 'plan' | 'file' | 'minimal'
type ChatProvider = 'deepseek' | 'openai'
type AgentSettingsTab = 'general' | 'context' | 'capabilities' | 'tools'

interface InspectorTool {
  name: string
  description: string
  source: ToolSourceId
  active: boolean
  configurable: boolean
}

interface SessionConfigFields {
  title?: string
  runtime?: SessionRuntime
  acp?: SessionAcpConfig
  provider?: ChatProvider
  model?: string
  systemPrompt?: string
  agentMode?: AgentMode
  extraTools?: string[]
  tag?: SchemaFieldValue
  pinned?: boolean
  autoCompactInputTokens?: number
}

interface AcpPresetOption {
  id: string
  label: string
  shortLabel?: string
  command: string
  args: string[]
  commandLine: string
  note: string
  available: boolean
  installed?: boolean
  authenticated?: boolean
  status?: 'ready' | 'unauthenticated' | 'not_installed'
  authStatus?: 'ready' | 'unauthenticated' | 'not_installed'
  installedNative?: boolean
  viaNpx?: boolean
  installCommand?: string
  resolvedPath?: string
}

interface InspectorPayload {
  agentId: string
  title?: string | null
  agentMode: AgentMode
  extraTools: string[]
  defaults?: SessionConfigFields & { agentMode: AgentMode; extraTools: string[]; provider: ChatProvider; model: string; systemPrompt: string }
  config?: SessionConfigFields | null
  effective?: SessionConfigFields & { agentMode: AgentMode; extraTools: string[]; provider: ChatProvider; model: string; systemPrompt: string }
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
  /** Optional target agent id; defaults to the active session agentId when omitted. */
  agentId?: string | null
  capabilitiesSection?: ReactNode
  onSaveAsTemplate?: (agentId: string) => void
}

async function fetchSessionInspectorPayload(
  agentId: string,
): Promise<{ ok: true; body: InspectorPayload } | { ok: false; error: string }> {
  try {
    const res = await callApiResult(SESSION_CONTRACTS.inspector, {
      params: { id: agentId },
    })
    if (!res.ok) return { ok: false, error: `Error: HTTP ${res.status}` }
    const raw = res.data as unknown as InspectorPayload & { agentState?: HostAgentStateSnapshot }
    if (raw.agentState) applyHostAgentState(raw.agentState)
    return { ok: true, body: { ...raw, agentId: raw.agentId ?? agentId } }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
}

async function runSessionConfigPatch(
  agentId: string,
  patch: ContractBody<typeof SESSION_CONTRACTS.updateConfig>,
  refresh: () => Promise<void>,
  sessionView: SessionViewService,
): Promise<string | null> {
  try {
    await patchSessionConfigApi(agentId, patch)
    await refresh()
    void sessionView.refreshSessions({ refresh: true })
    return null
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

async function runAcpProbe(
  commandLine: string,
  cwd?: string,
): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await callApiResult(CONFIG_CONTRACTS.testAcp, {
      body: {
        commandLine,
        ...(cwd ? { cwd } : {}),
      },
    })
    if (res.ok && res.data?.ok) {
      return { ok: true, detail: res.data.detail || 'ACP 握手成功' }
    }
    const bodyDetail =
      !res.ok && typeof res.body?.detail === 'string' ? res.body.detail : undefined
    const detail = (res.ok ? res.data?.detail : bodyDetail || res.error) || `HTTP ${res.status}`
    return { ok: false, detail }
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) }
  }
}

const EMPTY_TOOLS: InspectorTool[] = []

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
  agentId: agentIdProp,
  capabilitiesSection,
  onSaveAsTemplate,
}: SessionConfigDialogProps) {
  const locale = useLocale()
  const t = useT(SESSION_VIEW_I18N_NS)
  const headingId = useId()
  const activeAgentId = useSessionViewValue(sessionView ?? useSessionView, (state) => state.agentId)
  const agentId = agentIdProp !== undefined ? agentIdProp : activeAgentId
  const activeSession = useSessionViewValue(sessionView ?? useSessionView, (state) =>
    agentId ? state.sessions.find((item) => item.id === agentId) ?? null : null,
  )
  const [activeTab, setActiveTab] = useState<AgentSettingsTab>('general')
  const [toolQuery, setToolQuery] = useState('')
  const [toolFilter, setToolFilter] = useState<'all' | 'active'>('all')
  const [data, setData] = useState<InspectorPayload | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [promptDraft, setPromptDraft] = useState('')
  const [compactDraft, setCompactDraft] = useState('')
  const [acpSupported, setAcpSupported] = useState(false)
  const [acpPresets, setAcpPresets] = useState<AcpPresetOption[]>([])
  const [acpCommandDraft, setAcpCommandDraft] = useState('')
  const [acpProbeBusy, setAcpProbeBusy] = useState(false)
  const [acpProbeResult, setAcpProbeResult] = useState<{ ok: boolean; detail: string } | null>(null)
  const [clearContextBusy, setClearContextBusy] = useState(false)
  const [clearContextDone, setClearContextDone] = useState(false)
  const titleFocusedRef = useRef(false)
  const promptFocusedRef = useRef(false)
  const compactFocusedRef = useRef(false)
  const acpCommandFocusedRef = useRef(false)
  const refreshInFlightRef = useRef(false)
  const refreshAgentRef = useRef<string | null>(agentId)

  useEffect(() => {
    refreshAgentRef.current = agentId
    refreshInFlightRef.current = false
    setData(null)
    setError('')
    setTitleDraft('')
    setPromptDraft('')
    setCompactDraft('')
    setAcpCommandDraft('')
    setAcpProbeResult(null)
    setClearContextDone(false)
  }, [agentId, open])

  const refresh = useCallback(async () => {
    if (!agentId || !open) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    if (refreshInFlightRef.current) return
    refreshInFlightRef.current = true
    const reqAgentId = agentId
    const result = await fetchSessionInspectorPayload(reqAgentId)
    if (refreshAgentRef.current !== reqAgentId) {
      refreshInFlightRef.current = false
      return
    }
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
      if (!acpCommandFocusedRef.current) {
        setAcpCommandDraft(formatAcpCommandLine(body.config?.acp ?? body.effective?.acp))
      }
      setError('')
    } else {
      setError(result.error)
    }
    refreshInFlightRef.current = false
  }, [agentId, open])

  // Close on Escape key
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    void callApiResult(CONFIG_CONTRACTS.getAcpPresets)
      .then((res) => {
        if (cancelled || !res.ok || !res.data || typeof res.data.supported !== 'boolean') return
        setAcpSupported(res.data.supported)
        setAcpPresets(Array.isArray(res.data.presets) ? (res.data.presets as AcpPresetOption[]) : [])
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [open])

  // 打开时刷新一次，并在打开期间轮询保持同步（隐藏页签暂停定时器，切回可见时立即刷新并恢复轮询）
  useEffect(() => {
    if (!open || !agentId) return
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
  }, [open, agentId, refresh])

  const tools = data?.tools ?? EMPTY_TOOLS
  const activeToolCount = tools.filter((tool) => tool.active).length
  const filteredTools = useMemo(() => {
    const q = toolQuery.trim().toLowerCase()
    return tools.filter((tool) => {
      if (toolFilter === 'active' && !tool.active) return false
      if (!q) return true
      return tool.name.toLowerCase().includes(q) || (tool.description ?? '').toLowerCase().includes(q)
    })
  }, [toolFilter, toolQuery, tools])

  async function patchSessionConfig(patch: ContractBody<typeof SESSION_CONTRACTS.updateConfig>) {
    if (!agentId) return
    setBusy(true)
    setError('')
    const errMessage = await runSessionConfigPatch(agentId, patch, refresh, sessionView)
    if (errMessage !== null) setError(errMessage)
    setBusy(false)
  }

  async function runEngineSwitch(req: SwitchEngineRequest) {
    if (!agentId) return
    setBusy(true)
    setError('')
    try {
      await switchAgentEngine(agentId, req)
      await refresh()
      void sessionView.refreshSessions({ refresh: true })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  function toggleExtra(name: string, checked: boolean) {
    const current = data?.effective?.extraTools ?? data?.extraTools ?? []
    const next = checked
      ? [...new Set([...current, name])]
      : current.filter((item) => item !== name)
    void patchSessionConfig({ extraTools: next, agentMode: 'minimal' })
  }

  async function handleTestAcp() {
    const defaultPreset = acpPresets.find((item) => item.available) ?? acpPresets[0]
    const commandLine = acpCommandDraft.trim() || defaultPreset?.commandLine || 'gemini --acp'
    setAcpProbeBusy(true)
    setAcpProbeResult(null)
    const result = await runAcpProbe(commandLine, activeSession?.project?.path)
    setAcpProbeResult(result)
    setAcpProbeBusy(false)
  }

  async function handleClearContext() {
    if (!agentId) return
    setClearContextBusy(true)
    setClearContextDone(false)
    setError('')
    try {
      const res = await callApiResult(FSDB_CONTRACTS.action, {
        body: { path: `/agents/${agentId}`, action: 'clear' },
      })
      if (!res.ok) {
        setError(res.error || `Error: HTTP ${res.status}`)
        return
      }
      setClearContextDone(true)
      await refresh()
      void sessionView.refreshSessions({ refresh: true })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setClearContextBusy(false)
    }
  }

  if (!open) return null

  const defaults = data?.defaults
  const effective = data?.effective
  const currentRuntime: SessionRuntime = (data?.config?.runtime ?? effective?.runtime) === 'acp' ? 'acp' : 'native'
  const showAcpSection = acpSupported || currentRuntime === 'acp'
  const isEn = locale === 'en-US'
  const contextCap = data?.contextWindowTokens && data.contextWindowTokens > 0 ? data.contextWindowTokens : 200_000
  const effectiveTab: AgentSettingsTab =
    activeTab === 'capabilities' && !capabilitiesSection ? 'general' : activeTab

  const rawAgentTitle = activeSession?.title || data?.title || defaults?.title || ''
  const displayAgentTitle =
    (rawAgentTitle ? localizeSessionMascotTitle(rawAgentTitle, activeSession?.mascot, locale) || rawAgentTitle : '') ||
    t('config.namePlaceholder')

  type NavItem = {
    key: AgentSettingsTab
    label: string
    Icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>
    badge?: string
  }
  const navGroups: Array<{ heading: string; items: NavItem[] }> = [
    {
      heading: t('config.nav.group.agent'),
      items: [
        { key: 'general', label: t('config.nav.general'), Icon: AdjustmentsHorizontalIcon },
        { key: 'context', label: t('config.nav.context'), Icon: Bars3BottomLeftIcon },
      ],
    },
    {
      heading: t('config.nav.group.extensions'),
      items: [
        ...(capabilitiesSection
          ? [{ key: 'capabilities' as const, label: t('config.nav.capabilities'), Icon: PuzzlePieceIcon }]
          : []),
        {
          key: 'tools',
          label: t('config.nav.tools'),
          Icon: WrenchScrewdriverIcon,
          ...(tools.length > 0 ? { badge: `${activeToolCount}/${tools.length}` } : {}),
        },
      ],
    },
  ]

  const paneTitle =
    effectiveTab === 'general'
      ? t('config.nav.general')
      : effectiveTab === 'context'
        ? t('config.nav.context')
        : effectiveTab === 'capabilities'
          ? t('config.nav.capabilities')
          : t('config.nav.tools')

  const paneLead =
    effectiveTab === 'general'
      ? t('config.pane.general.lead')
      : effectiveTab === 'context'
        ? t('config.pane.context.lead')
        : effectiveTab === 'capabilities'
          ? t('config.pane.capabilities.lead')
          : t('config.pane.tools.lead')

  return (
    <div
      className="biu-float-overlay"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby={headingId}
      data-testid="session-config-dialog"
    >
      <div
        className="biu-float scfg-float"
        onClick={(event) => event.stopPropagation()}
      >
        <nav className="scfg-rail" aria-label={t('config.navAria')}>
          <div className="scfg-rail-header">
            <h2 id={headingId} className="scfg-title">
              {t('config.title')}
            </h2>
            {agentId ? (
              <p className="scfg-agent-subtitle" title={displayAgentTitle}>
                {displayAgentTitle}
              </p>
            ) : null}
          </div>
          {navGroups.map((group) => (
            <div key={group.heading} className="scfg-rail-group">
              <div className="scfg-rail-heading">{group.heading}</div>
              <ul className="scfg-rail-list">
                {group.items.map((item) => {
                  const selected = effectiveTab === item.key
                  return (
                    <li key={item.key}>
                      <button
                        type="button"
                        className={`scfg-nav-btn${selected ? ' is-on' : ''}`}
                        aria-current={selected ? 'page' : undefined}
                        data-testid={`config-nav-${item.key}`}
                        onClick={() => setActiveTab(item.key)}
                      >
                        <item.Icon className="size-4 shrink-0" aria-hidden />
                        <span className="scfg-nav-label">{item.label}</span>
                        {item.badge ? <span className="scfg-nav-badge">{item.badge}</span> : null}
                      </button>
                    </li>
                  )
                })}
              </ul>
            </div>
          ))}
        </nav>

        <div className="scfg-body">
          <button
            type="button"
            className="biu-float-close scfg-close"
            title={t('config.close')}
            aria-label={t('config.close')}
            onClick={onClose}
          >
            <XMarkIcon className="size-4 shrink-0" />
          </button>

          <div className="scfg-pane">
            <div className="scfg-pane-inner">
              <header className="scfg-pane-head">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="scfg-pane-title">{paneTitle}</h3>
                    <p className="scfg-pane-lead">{paneLead}</p>
                  </div>
                  {effectiveTab === 'general' && agentId ? (
                    <button
                      type="button"
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-2.5 py-1.5 text-xs font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-hover) disabled:opacity-50"
                      disabled={busy}
                      data-testid="config-save-as-template"
                      onClick={() => {
                        if (onSaveAsTemplate) {
                          onSaveAsTemplate(agentId)
                        } else if (typeof window !== 'undefined') {
                          window.dispatchEvent(
                            new CustomEvent('biu:open-save-template-dialog', {
                              cancelable: true,
                              detail: { agentId, defaultTitle: displayAgentTitle },
                            }),
                          )
                        }
                        onClose()
                      }}
                    >
                      <BookmarkSquareIcon className="size-3.5 shrink-0" aria-hidden />
                      <span>{isEn ? 'Save as template' : '另存为模板'}</span>
                    </button>
                  ) : null}
                </div>
              </header>

              {error ? (
                <div className="scfg-error" role="alert">
                  {error}
                </div>
              ) : null}

              {!agentId ? (
                <div className="scfg-hint">{t('config.openSessionHint')}</div>
              ) : effectiveTab === 'general' ? (
                <div className="scfg-sections">
                  <div className="scfg-section">
                    <label className="scfg-field">
                      <span className="scfg-label">{t('config.nameLabel')}</span>
                      <input
                        className="scfg-input"
                        value={titleDraft}
                        placeholder={displayAgentTitle || t('config.namePlaceholder')}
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
                  </div>

                  {showAcpSection ? (
                    <div className="scfg-section" data-testid="config-runtime-section">
                      <div className="scfg-field">
                        <span className="scfg-label">{isEn ? 'Execution Runtime' : '执行引擎（Runtime）'}</span>
                        <span className="scfg-hint">
                          {isEn
                            ? 'Run via BIU native LLM loop or drive a local ACP CLI agent (e.g. gemini --acp, agy acp) over stdio. New agents inherit the last configured runtime and model.'
                            : '使用 BIU 原生对话引擎，或通过 ACP 协议驱动本机 CLI（如 gemini --acp / agy acp）。新加代理默认沿用上次配置的引擎和模型。'}
                        </span>
                        <div className="flex flex-wrap gap-2 pt-1">
                          <button
                            type="button"
                            disabled={busy}
                            data-testid="config-runtime-native"
                            className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                              currentRuntime === 'native'
                                ? 'border-(--biu-color-accent) bg-(--biu-color-accent-soft) text-(--biu-color-accent)'
                                : 'border-(--biu-color-border) text-(--biu-color-text-secondary) hover:bg-(--biu-color-hover)'
                            }`}
                            onClick={() => {
                              setAcpProbeResult(null)
                              void runEngineSwitch({ kind: 'native' })
                            }}
                          >
                            {isEn ? 'BIU Native' : 'BIU 原生引擎'}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            data-testid="config-runtime-acp"
                            className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                              currentRuntime === 'acp'
                                ? 'border-(--biu-color-accent) bg-(--biu-color-accent-soft) text-(--biu-color-accent)'
                                : 'border-(--biu-color-border) text-(--biu-color-text-secondary) hover:bg-(--biu-color-hover)'
                            }`}
                            onClick={() => {
                              const defaultPreset = acpPresets.find((item) => item.available) ?? acpPresets[0]
                              const nextCmd = acpCommandDraft.trim() || defaultPreset?.commandLine || 'gemini --acp'
                              setAcpCommandDraft(nextCmd)
                              const parsed = parseAcpCommandLine(nextCmd)
                              if (!parsed) return
                              void runEngineSwitch({
                                kind: 'acp',
                                acp: {
                                  ...(defaultPreset && nextCmd === defaultPreset.commandLine
                                    ? { preset: defaultPreset.id }
                                    : {}),
                                  command: parsed.command,
                                  args: parsed.args,
                                },
                              })
                            }}
                          >
                            {isEn ? 'Local ACP CLI' : '本地 ACP CLI'}
                          </button>
                        </div>
                      </div>

                      {currentRuntime === 'acp' ? (
                        <div className="scfg-field">
                          {acpPresets.length > 0 ? (
                            <div className="flex flex-wrap gap-1.5 pb-1">
                              {acpPresets.map((preset) => {
                                const active = acpCommandDraft.trim() === preset.commandLine
                                return (
                                  <button
                                    key={preset.id}
                                    type="button"
                                    disabled={busy}
                                    title={preset.note}
                                    data-testid={`config-acp-preset-${preset.id}`}
                                    className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors ${
                                      active
                                        ? 'border-(--biu-color-accent) bg-(--biu-color-accent-soft) text-(--biu-color-accent)'
                                        : 'border-(--biu-color-border) text-(--biu-color-text-secondary) hover:bg-(--biu-color-hover)'
                                    }`}
                                    onClick={() => {
                                      setAcpCommandDraft(preset.commandLine)
                                      setAcpProbeResult(null)
                                      void runEngineSwitch({
                                        kind: 'acp',
                                        acp: {
                                          preset: preset.id,
                                          command: preset.command,
                                          args: preset.args,
                                        },
                                      })
                                    }}
                                  >
                                    <AcpCliIcon preset={preset.id} command={preset.command} size={14} />
                                    <span>{preset.label}</span>
                                    <span
                                      className={`inline-block size-1.5 rounded-full ${
                                        (preset.status ?? preset.authStatus) === 'unauthenticated'
                                          ? 'bg-amber-500'
                                          : preset.installedNative
                                            ? 'bg-emerald-500'
                                            : preset.available
                                              ? 'bg-blue-500'
                                              : 'bg-zinc-400'
                                      }`}
                                    />
                                  </button>
                                )
                              })}
                            </div>
                          ) : null}

                          <span className="scfg-label">{isEn ? 'ACP Command' : 'ACP 启动命令'}</span>
                          <div className="flex items-center gap-2">
                            <input
                              className="scfg-input flex-1 font-mono text-xs"
                              value={acpCommandDraft}
                              placeholder="gemini --acp"
                              disabled={busy}
                              data-testid="config-acp-command"
                              onChange={(event) => setAcpCommandDraft(event.target.value)}
                              onFocus={() => {
                                acpCommandFocusedRef.current = true
                              }}
                              onBlur={() => {
                                acpCommandFocusedRef.current = false
                                const next = acpCommandDraft.trim()
                                const prev = formatAcpCommandLine(data?.config?.acp)
                                if (!next || next === prev) return
                                const parsed = parseAcpCommandLine(next)
                                if (!parsed) return
                                void runEngineSwitch({
                                  kind: 'acp',
                                  acp: { command: parsed.command, args: parsed.args },
                                })
                              }}
                              onKeyDown={(event) => {
                                if (event.key !== 'Enter') return
                                event.preventDefault()
                                ;(event.target as HTMLInputElement).blur()
                              }}
                            />
                            <button
                              type="button"
                              disabled={busy || acpProbeBusy}
                              data-testid="config-acp-test"
                              className="shrink-0 rounded-md border border-(--biu-color-border) px-2.5 py-1.5 text-xs font-medium text-(--biu-color-text) hover:bg-(--biu-color-hover) disabled:opacity-50"
                              onClick={() => void handleTestAcp()}
                            >
                              {acpProbeBusy
                                ? isEn
                                  ? 'Testing…'
                                  : '测试中…'
                                : isEn
                                  ? 'Test ACP'
                                  : '测试握手'}
                            </button>
                          </div>
                          {acpProbeResult ? (
                            <div
                              data-testid="config-acp-probe-result"
                              className={`mt-1.5 text-xs ${acpProbeResult.ok ? 'text-emerald-500' : 'text-rose-500'}`}
                            >
                              {acpProbeResult.detail}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  <div className="scfg-section">
                    <label className="scfg-field">
                      <span className="scfg-label">{t('config.systemPromptLabel')}</span>
                      <span className="scfg-hint">{t('config.systemPromptHint')}</span>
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
                </div>
              ) : effectiveTab === 'context' ? (
                <div className="scfg-sections">
                  <div className="scfg-section">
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

                    <div className="scfg-row">
                      <div className="scfg-row-copy">
                        <span className="scfg-label">{t('config.clearContextLabel')}</span>
                        <span className="scfg-hint">{t('config.clearContextHint')}</span>
                      </div>
                      <button
                        type="button"
                        disabled={busy || clearContextBusy}
                        data-testid="config-clear-context"
                        className="shrink-0 rounded-md border border-(--biu-color-border) px-2.5 py-1.5 text-xs font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-hover) disabled:opacity-50"
                        onClick={() => void handleClearContext()}
                      >
                        {clearContextDone ? t('config.clearContextDone') : t('config.clearContextButton')}
                      </button>
                    </div>
                  </div>

                  <div className="scfg-section">
                    <ChatOutlineFilterFields />
                  </div>
                </div>
              ) : effectiveTab === 'capabilities' && capabilitiesSection ? (
                <div className="scfg-sections">
                  <div className="scfg-section" data-testid="config-capabilities-section">
                    {capabilitiesSection}
                  </div>
                </div>
              ) : (
                <div className="scfg-sections">
                  <div className="scfg-section">
                    <div className="scfg-tools-head">
                      <span className="scfg-label">{t('config.toolsLabel')}</span>
                      <span className="scfg-hint">
                        {t('config.toolsAvailableCount', { active: activeToolCount, total: tools.length })}
                      </span>
                    </div>

                    {tools.length > 0 ? (
                      <>
                        <div className="scfg-tools-toolbar">
                          <div className="scfg-tools-search">
                            <MagnifyingGlassIcon className="scfg-tools-search-icon size-3.5" aria-hidden />
                            <input
                              type="search"
                              className="scfg-input"
                              value={toolQuery}
                              placeholder={t('config.toolsSearchPlaceholder')}
                              aria-label={t('config.toolsSearchPlaceholder')}
                              data-testid="config-tools-search"
                              onChange={(event) => setToolQuery(event.target.value)}
                            />
                          </div>
                          <div className="scfg-tools-filter" role="group">
                            <button
                              type="button"
                              className={`scfg-tools-filter-btn${toolFilter === 'all' ? ' is-active' : ''}`}
                              aria-pressed={toolFilter === 'all'}
                              onClick={() => setToolFilter('all')}
                            >
                              {t('config.toolsFilterAll')}
                            </button>
                            <button
                              type="button"
                              className={`scfg-tools-filter-btn${toolFilter === 'active' ? ' is-active' : ''}`}
                              aria-pressed={toolFilter === 'active'}
                              onClick={() => setToolFilter('active')}
                            >
                              {t('config.toolsFilterActive')}
                            </button>
                          </div>
                        </div>

                        {filteredTools.length > 0 ? (
                          <ul className="scfg-tools-list" data-testid="config-tools">
                            {filteredTools.map((tool) => (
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
                                <span className="scfg-tool-copy">
                                  <span className="scfg-tool-name">{tool.name}</span>
                                  {tool.description ? <span className="scfg-tool-desc">{tool.description}</span> : null}
                                </span>
                                <span className={`scfg-tool-status${tool.active ? ' is-active' : ''}`}>
                                  {tool.active ? t('config.toolActive') : t('config.toolInactive')}
                                </span>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <div className="scfg-hint">{t('config.toolsNoMatch')}</div>
                        )}
                      </>
                    ) : (
                      <div className="scfg-hint">{t('config.toolsEmpty')}</div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
})
