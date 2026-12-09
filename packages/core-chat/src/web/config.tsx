/**
 * Models 设置 UI（对齐 LobeChat / Open WebUI）
 *
 * 交互：
 * 1. 左侧选 Provider（官方置顶；已接入的第三方；+ 添加）
 * 2. 右侧只编辑当前 Provider：Key / Base URL / 模型列表 / 设为默认
 * 3. 一处保存，不再拆成三块互相抢焦点
 */
import { callApiResult } from '@biu/web-client/typed-api'
import { CONFIG_CONTRACTS, type ContractBody } from '@biu/types/api-contracts'
import { emitAppEvent } from '@biu/web-client/app-events'
import { runWithFinally } from '@biu/web-client/async-utils'
import { useEffect, useMemo, useRef, useState } from 'react'
import { CheckIcon, ChevronDownIcon, ArrowPathIcon, PlusIcon, MagnifyingGlassIcon, SignalSlashIcon, XMarkIcon } from '@heroicons/react/16/solid'
import { HeadlessDismiss } from '@biu/biu-ui'
import { TrashGlyph } from '@biu/web-session-view/trash-glyph'
import { useLocale, useT } from '@biu/public-i18n/react'
import {
  localizeEndpointLabel,
  localizeEndpointNote,
  localizeEndpointPlaceholder,
  localizeModelLabel,
  localizeModelNote,
} from '../shared/model-catalog.ts'
import { getChatConfig, seedChatConfig } from './chat-config.ts'
import { CHAT_I18N_NS } from './locales/index.ts'

type ChatProvider = 'deepseek' | 'openai' | 'anthropic'

interface ModelDef {
  id: string
  label: string
  provider: ChatProvider
  endpointId: string
  model: string
  note?: string
  builtin?: boolean
}

interface EndpointView {
  id: string
  label: string
  group: string
  protocol: string
  provider: ChatProvider
  baseUrl: string
  defaultBaseUrl: string
  configured: boolean
  hint: string
  placeholder: string
  note?: string
  builtin: boolean
}

interface ProviderView {
  label: string
  configured: boolean
  hint: string
}

interface ChatPublicConfig {
  endpointId?: string
  provider: ChatProvider
  model: string
  configured: boolean
  hint: string
  baseUrl?: string
  providers?: Record<string, ProviderView>
  endpoints?: EndpointView[]
  modelCatalog?: ModelDef[]
  acceptsApiKeys?: boolean
  secretsLocalOnly?: boolean
}

const OFFICIAL_IDS = ['deepseek', 'anthropic', 'openai'] as const
type OfficialId = (typeof OFFICIAL_IDS)[number]

const OFFICIAL_META: Record<OfficialId, { label: string; placeholder: string }> = {
  deepseek: { label: 'DeepSeek', placeholder: 'sk-…' },
  anthropic: { label: 'Claude', placeholder: 'sk-ant-…' },
  openai: { label: 'OpenAI', placeholder: 'sk-…' },
}

function isOfficial(id: string): id is OfficialId {
  return (OFFICIAL_IDS as readonly string[]).includes(id)
}

const inputCls = [
  'w-full rounded-lg px-2.5 py-[7px] text-[length:var(--biu-font-size-3)] text-(--biu-color-text)',
  'border border-(--biu-color-border) bg-(--biu-color-bg-input) outline-none',
  'placeholder:text-(--biu-color-text-placeholder) focus:border-(--biu-color-text)',
].join(' ')

async function postChatConfigTest(payload: ContractBody<typeof CONFIG_CONTRACTS.testChatConfig>): Promise<
  | {
      ok: true
      status: number
      data: { ok?: boolean; detail?: string; latencyMs?: number; config?: ChatPublicConfig }
    }
  | { ok: false; error: string }
> {
  try {
    const res = await callApiResult(CONFIG_CONTRACTS.testChatConfig, { body: payload })
    if (!res.ok && res.body.code === 'INVALID_JSON_RESPONSE') {
      return { ok: false, error: res.error }
    }
    const data = (res.ok ? res.data : res.body) as {
      ok?: boolean
      detail?: string
      latencyMs?: number
      config?: ChatPublicConfig
    }
    return { ok: true, status: res.status, data }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
}

export function ChatConfig(props?: { onClose?: () => void }) {
  const t = useT(CHAT_I18N_NS)
  const locale = useLocale()
  const [activeId, setActiveId] = useState('deepseek')
  const [defaultEndpointId, setDefaultEndpointId] = useState('deepseek')
  const [defaultModel, setDefaultModel] = useState('deepseek-v4-flash')
  const [endpoints, setEndpoints] = useState<EndpointView[]>([])
  const [modelCatalog, setModelCatalog] = useState<ModelDef[]>([])
  const [providers, setProviders] = useState<Record<string, ProviderView> | null>(null)
  const [secretsLocalOnly, setSecretsLocalOnly] = useState(true)

  const [keyDraft, setKeyDraft] = useState('')
  const [urlDraft, setUrlDraft] = useState('')
  const [newModelName, setNewModelName] = useState('')
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testHint, setTestHint] = useState('')

  const [adding, setAdding] = useState(false)
  const [presetId, setPresetId] = useState('')
  const [newLabel, setNewLabel] = useState('')
  const [newUrl, setNewUrl] = useState('')
  const [newKey, setNewKey] = useState('')
  const [newProtocol, setNewProtocol] = useState<'openai-compat' | 'anthropic'>('openai-compat')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerQuery, setPickerQuery] = useState('')
  const pickerRef = useRef<HTMLDivElement>(null)
  const pickerInputRef = useRef<HTMLInputElement>(null)

  const active = endpoints.find((e) => e.id === activeId)
  const activeModels = useMemo(
    () => modelCatalog.filter((m) => m.endpointId === activeId),
    [modelCatalog, activeId],
  )
  const isDefaultProvider = defaultEndpointId === activeId
  const configured = active?.configured ?? providers?.[activeId]?.configured ?? false

  const officialList = useMemo(() => {
    return OFFICIAL_IDS.map((id) => {
      const found = endpoints.find((e) => e.id === id)
      if (found) return found
      return {
        id,
        label: OFFICIAL_META[id].label,
        group: 'official',
        protocol: id === 'anthropic' ? 'anthropic' : 'openai-compat',
        provider: id,
        baseUrl: '',
        defaultBaseUrl: '',
        configured: Boolean(providers?.[id]?.configured),
        hint: providers?.[id]?.hint ?? '',
        placeholder: OFFICIAL_META[id].placeholder,
        note: t('config.group.official'),
        builtin: true,
      } satisfies EndpointView
    })
  }, [endpoints, providers, t])

  /** 已接入的第三方：配过 Key，或自定义，或当前默认 */
  const connectedThird = useMemo(
    () =>
      endpoints.filter(
        (e) =>
          !isOfficial(e.id) &&
          (e.configured || e.group === 'custom' || e.id === defaultEndpointId || e.id === activeId),
      ),
    [endpoints, defaultEndpointId, activeId],
  )

  const presets = useMemo(
    () =>
      endpoints.filter(
        (e) =>
          !isOfficial(e.id) &&
          !connectedThird.some((c) => c.id === e.id) &&
          (e.group === 'relay' || e.group === 'local' || e.group === 'official'),
      ),
    [endpoints, connectedThird],
  )

  const selectedPreset = useMemo(
    () => (presetId ? presets.find((e) => e.id === presetId) ?? endpoints.find((e) => e.id === presetId) : null),
    [presetId, presets, endpoints],
  )

  const filteredPresets = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase()
    if (!q) return presets
    return presets.filter((e) => {
      const label = localizeEndpointLabel(e, locale).toLowerCase()
      const note = localizeEndpointNote(e, locale).toLowerCase()
      return (
        label.includes(q) ||
        e.label.toLowerCase().includes(q) ||
        e.id.toLowerCase().includes(q) ||
        note.includes(q) ||
        (e.note || '').toLowerCase().includes(q) ||
        (e.defaultBaseUrl || e.baseUrl || '').toLowerCase().includes(q)
      )
    })
  }, [presets, pickerQuery, locale])

  const presetGroups = useMemo(() => {
    const order = ['relay', 'local', 'official', 'custom'] as const
    const labels: Record<string, string> = {
      relay: t('config.group.relay'),
      local: t('config.group.local'),
      official: t('config.group.vendor'),
      custom: t('config.group.other'),
    }
    const map = new Map<string, EndpointView[]>()
    for (const ep of filteredPresets) {
      const g = ep.group || 'custom'
      if (!map.has(g)) map.set(g, [])
      map.get(g)!.push(ep)
    }
    return order
      .filter((g) => map.has(g))
      .map((g) => ({ id: g, label: labels[g] || g, items: map.get(g)! }))
  }, [filteredPresets, t])

  const canCreateFromQuery = useMemo(() => {
    const q = pickerQuery.trim()
    if (!q) return false
    const exact = presets.some((e) => e.label.toLowerCase() === q.toLowerCase() || e.id === q)
    return !exact
  }, [pickerQuery, presets])

  function resetAddForm() {
    setPresetId('')
    setNewLabel('')
    setNewUrl('')
    setNewKey('')
    setNewProtocol('openai-compat')
    setPickerQuery('')
    setPickerOpen(false)
  }

  function pickPreset(ep: EndpointView) {
    setPresetId(ep.id)
    setNewLabel('')
    setNewUrl(ep.defaultBaseUrl || ep.baseUrl || '')
    setPickerQuery('')
    setPickerOpen(false)
    setError('')
  }

  function createCustom(name: string) {
    const label = name.trim()
    if (!label) return
    setPresetId('')
    setNewLabel(label)
    setNewUrl('')
    setPickerQuery('')
    setPickerOpen(false)
    setError('')
  }

  function clearConnectionPick() {
    setPresetId('')
    setNewLabel('')
    setNewUrl('')
    setPickerQuery('')
    setPickerOpen(true)
    requestAnimationFrame(() => pickerInputRef.current?.focus())
  }

  function applyPublic(data: ChatPublicConfig, preferActive?: string) {
    const eps = Array.isArray(data.endpoints) ? data.endpoints : []
    setEndpoints(eps)
    const cats = Array.isArray(data.modelCatalog) ? data.modelCatalog : []
    setModelCatalog(cats)
    if (data.providers) setProviders(data.providers)
    setSecretsLocalOnly(data.secretsLocalOnly !== false)

    const eid = preferActive || data.endpointId || data.provider || 'deepseek'
    setDefaultEndpointId(data.endpointId || data.provider || eid)
    setDefaultModel(data.model)
    setActiveId(eid)

    const ep = eps.find((e) => e.id === eid)
    setUrlDraft(ep?.baseUrl ?? data.baseUrl ?? '')
    setKeyDraft('')
    seedChatConfig(data as unknown as Record<string, unknown>)
    // 通知 Composer 等刷新模型目录
    emitAppEvent('biu:chat-config-changed', undefined)
  }

  function selectProvider(id: string) {
    setActiveId(id)
    setAdding(false)
    setError('')
    setStatus('')
    setTestHint('')
    setKeyDraft('')
    setNewModelName('')
    const ep = endpoints.find((e) => e.id === id)
    setUrlDraft(ep?.baseUrl ?? '')
  }

  useEffect(() => {
    void getChatConfig<ChatPublicConfig>()
      .then((data) => {
        if (data) applyPublic(data)
        else setError(t('config.errLoadFailed'))
      })
      .catch(() => setError(t('config.errLoadFailed')))
  }, [])

  async function saveCurrent(opts?: { makeDefault?: boolean; model?: string }) {
    if (!active) return
    setSaving(true)
    setError('')
    setStatus('')
    await runWithFinally(
      async () => {
        const body: ContractBody<typeof CONFIG_CONTRACTS.updateChatConfig> = {}
        const nextModel = opts?.model ?? (isDefaultProvider ? defaultModel : activeModels[0]?.model)
        if (opts?.makeDefault || isDefaultProvider) {
          body.endpointId = activeId
          if (nextModel) body.model = nextModel
        }
        if (keyDraft.trim()) body.setApiKey = { [activeId]: keyDraft.trim() }
        if (!isOfficial(activeId)) {
          const base = urlDraft.trim()
          if (base && base !== active.defaultBaseUrl) body.setBaseUrl = { [activeId]: base }
          else if (base === active.defaultBaseUrl && active.baseUrl !== active.defaultBaseUrl) {
            body.setBaseUrl = { [activeId]: null }
          }
        }
        // 至少要有可写内容，或设为默认
        if (
          !body.endpointId &&
          !body.setApiKey &&
          !body.setBaseUrl &&
          !opts?.makeDefault
        ) {
          // 仅切换默认模型（当前已是默认入口）
          if (isDefaultProvider && opts?.model) {
            body.endpointId = activeId
            body.model = opts.model
          } else {
            setStatus(t('config.statusNoChanges'))
            return
          }
        }

        const res = await callApiResult(CONFIG_CONTRACTS.updateChatConfig, { body })
        if (!res.ok) {
          setError(t('config.errSaveFailed', { status: res.status }))
          return
        }
        applyPublic(res.data as unknown as ChatPublicConfig, activeId)
        setStatus(opts?.makeDefault ? t('config.statusSavedDefault') : t('config.statusSaved'))
      },
      () => setSaving(false),
    )
  }

  async function pickDefaultModel(m: ModelDef) {
    setDefaultModel(m.model)
    setSaving(true)
    setError('')
    await runWithFinally(
      async () => {
        const body: ContractBody<typeof CONFIG_CONTRACTS.updateChatConfig> = {
          endpointId: activeId,
          model: m.model,
        }
        if (keyDraft.trim()) body.setApiKey = { [activeId]: keyDraft.trim() }
        if (!isOfficial(activeId) && urlDraft.trim()) {
          body.setBaseUrl = { [activeId]: urlDraft.trim() }
        }
        const res = await callApiResult(CONFIG_CONTRACTS.updateChatConfig, { body })
        if (!res.ok) {
          setError(t('config.errSaveFailed', { status: res.status }))
          return
        }
        applyPublic(res.data as unknown as ChatPublicConfig, activeId)
        setStatus(t('config.statusDefaultModel', { label: localizeModelLabel(m, locale) }))
      },
      () => setSaving(false),
    )
  }

  async function onTestConnection() {
    if (!active || testing) return
    setTesting(true)
    setTestHint('')
    setError('')
    await runWithFinally(
      async () => {
        const result = await postChatConfigTest({
          endpointId: activeId,
          ...(keyDraft.trim() ? { apiKey: keyDraft.trim() } : {}),
          ...(!isOfficial(activeId) && urlDraft.trim() ? { baseUrl: urlDraft.trim() } : {}),
          ...(isDefaultProvider && defaultModel ? { model: defaultModel } : {}),
          ...(!isDefaultProvider && activeModels[0]?.model ? { model: activeModels[0].model } : {}),
        })
        if (!result.ok) {
          setError(result.error)
          return
        }
        const { data, status: httpStatus } = result
        // 失败：服务端拉黑入口（绿点变灰、下拉不可选）；成功：解除拉黑并可写入草稿 Key
        if (data.config) applyPublic(data.config, activeId)
        if (data.ok) {
          setKeyDraft('')
          setTestHint(data.detail || t('config.statusConnected'))
          setStatus(t('config.statusConnectionOk'))
        } else {
          setTestHint('')
          setError(data.detail || t('config.errConnectFailed', { status: httpStatus }))
        }
      },
      () => setTesting(false),
    )
  }

  async function onAddModel() {
    const name = newModelName.trim()
    if (!name) {
      setError(t('config.errModelIdRequired'))
      return
    }
    setError('')
    const res = await callApiResult(CONFIG_CONTRACTS.updateChatConfig, {
      body: { addModel: { endpointId: activeId, model: name, label: name } },
    })
    if (!res.ok) {
      setError(t('config.errAddFailed', { status: res.status }))
      return
    }
    applyPublic(res.data as unknown as ChatPublicConfig, activeId)
    setNewModelName('')
    setStatus(t('config.statusAddedModel', { name }))
  }

  async function onRemoveModel(id: string) {
    const res = await callApiResult(CONFIG_CONTRACTS.updateChatConfig, {
      body: { removeCustomModel: id },
    })
    if (!res.ok) {
      setError(t('config.errRemoveModelFailed', { status: res.status }))
      return
    }
    applyPublic(res.data as unknown as ChatPublicConfig, activeId)
    setStatus(t('config.statusRemovedModel'))
  }

  async function onAddConnection() {
    const fromPreset = presetId ? endpoints.find((e) => e.id === presetId) : null
    const label = newLabel.trim() || fromPreset?.label || ''
    const baseUrl = newUrl.trim() || fromPreset?.defaultBaseUrl || fromPreset?.baseUrl || ''
    if (!label || !baseUrl) {
      setError(t('config.errPresetOrUrlRequired'))
      return
    }
    setError('')

    if (fromPreset && !newLabel.trim()) {
      const body: ContractBody<typeof CONFIG_CONTRACTS.updateChatConfig> = { endpointId: fromPreset.id }
      if (newKey.trim()) body.setApiKey = { [fromPreset.id]: newKey.trim() }
      else if (fromPreset.group === 'local') body.setApiKey = { [fromPreset.id]: 'local' }
      if (newUrl.trim() && newUrl.trim() !== fromPreset.defaultBaseUrl) {
        body.setBaseUrl = { [fromPreset.id]: newUrl.trim() }
      }
      const first = modelCatalog.find((m) => m.endpointId === fromPreset.id)
      if (first) body.model = first.model
      const res = await callApiResult(CONFIG_CONTRACTS.updateChatConfig, { body })
      if (!res.ok) {
        setError(t('config.errConnectHttpFailed', { status: res.status }))
        return
      }
      applyPublic(res.data as unknown as ChatPublicConfig, fromPreset.id)
    } else {
      const res = await callApiResult(CONFIG_CONTRACTS.updateChatConfig, {
        body: {
          addEndpoint: { label, baseUrl, protocol: newProtocol },
        },
      })
      if (!res.ok) {
        setError(t('config.errAddFailed', { status: res.status }))
        return
      }
      let data = res.data as unknown as ChatPublicConfig
      const newId = data.endpointId
      if (newKey.trim() && newId) {
        const res2 = await callApiResult(CONFIG_CONTRACTS.updateChatConfig, {
          body: { setApiKey: { [newId]: newKey.trim() }, endpointId: newId },
        })
        if (res2.ok) data = res2.data as unknown as ChatPublicConfig
      }
      applyPublic(data, newId)
    }

    setAdding(false)
    resetAddForm()
    setStatus(t('config.statusConnectedAdded'))
  }

  async function onRemoveConnection(id: string) {
    if (isOfficial(id)) return
    setError('')
    const res = await callApiResult(CONFIG_CONTRACTS.updateChatConfig, {
      body: { removeCustomEndpoint: id },
    })
    if (!res.ok) {
      setError(t('config.errDeleteFailed', { status: res.status }))
      return
    }
    applyPublic(res.data as unknown as ChatPublicConfig, 'deepseek')
    setAdding(false)
    setStatus(t('config.statusDeletedConnection'))
  }

  /** 凡能「添加」进列表的第三方连接，都可删除（含预设接入与自定义）。 */
  function canRemoveConnection(ep: EndpointView | undefined): boolean {
    return Boolean(ep && !isOfficial(ep.id))
  }

  function providerRow(ep: EndpointView, opts?: { removable?: boolean }) {
    const activeRow = ep.id === activeId && !adding
    const isDef = ep.id === defaultEndpointId
    const ok = ep.configured || providers?.[ep.id]?.configured
    const removable = opts?.removable ?? canRemoveConnection(ep)
    const displayLabel = localizeEndpointLabel(ep, locale)
    return (
      <div
        key={ep.id}
        className={`group flex w-full items-center gap-0.5 pr-1 ${
          activeRow
            ? 'bg-(--biu-color-text-soft) text-(--biu-color-text)'
            : 'text-(--biu-color-text) hover:bg-(--biu-color-bg-hover)'
        }`}
      >
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 px-3 py-[8px] text-left text-[length:var(--biu-font-size-2)] transition-colors"
          onClick={() => selectProvider(ep.id)}
        >
          <span
            className={`size-1.5 shrink-0 rounded-full ${
              ok ? 'bg-(--biu-color-ok)' : 'bg-(--biu-color-text-subtle) opacity-35'
            }`}
          />
          <span className="min-w-0 flex-1 truncate font-medium">{displayLabel}</span>
          {isDef ? (
            <span className="shrink-0 text-[9px] font-semibold tracking-wide opacity-70">{t('config.defaultTag')}</span>
          ) : null}
          {activeRow && !removable ? <CheckIcon className="size-3 shrink-0 opacity-80" /> : null}
        </button>
        {removable ? (
          <button
            type="button"
            className={`grid size-7 shrink-0 place-items-center rounded-md text-(--biu-color-text-subtle) transition-opacity hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-danger,var(--biu-color-danger)) ${
              activeRow ? 'opacity-100' : 'opacity-50 group-hover:opacity-100 focus:opacity-100'
            }`}
            title={t('config.deleteConnection')}
            aria-label={t('config.deleteNamed', { name: displayLabel })}
            onClick={(e) => {
              e.stopPropagation()
              void onRemoveConnection(ep.id)
            }}
          >
            <TrashGlyph className="size-3" />
          </button>
        ) : null}
      </div>
    )
  }

  const asDialog = Boolean(props?.onClose)

  return (
    <div
      className={
        asDialog
          ? 'biu-float h-[min(72vh,640px)] w-[min(720px,calc(100vw-32px))]'
          : 'flex h-full min-h-[460px] flex-col overflow-hidden rounded-xl border border-(--biu-color-border)'
      }
      data-testid="assistant-config"
      role={asDialog ? 'dialog' : undefined}
      aria-modal={asDialog ? true : undefined}
      aria-label={asDialog ? t('config.title') : undefined}
      onClick={asDialog ? (e) => e.stopPropagation() : undefined}
    >
      <div className="biu-float-head">
        <h2 className="biu-float-title">{t('config.title')}</h2>
        {asDialog ? (
          <button
            type="button"
            className="biu-float-close"
            title={t('config.close')}
            aria-label={t('config.close')}
            onClick={props?.onClose}
          >
            <XMarkIcon className="size-4 shrink-0" />
          </button>
        ) : (
          <span className="text-[length:var(--biu-font-size-1)] text-(--biu-color-text-subtle)">{t('config.subtitle')}</span>
        )}
      </div>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* 左：Provider 列表 */}
        <aside className="flex w-[200px] shrink-0 flex-col border-r border-(--biu-color-border-strong)">
          <div className="min-h-0 flex-1 overflow-y-auto py-1">
            <div className="px-3 pt-2 pb-1 text-[10px] font-semibold tracking-wide text-(--biu-color-text-subtle) uppercase">
              {t('config.group.official')}
            </div>
            {officialList.map((ep) => providerRow(ep, { removable: false }))}

            {connectedThird.length > 0 ? (
              <>
                <div className="px-3 pt-3 pb-1 text-[10px] font-semibold tracking-wide text-(--biu-color-text-subtle) uppercase">
                  {t('config.group.thirdParty')}
                </div>
                {connectedThird.map((ep) => providerRow(ep, { removable: true }))}
              </>
            ) : null}
          </div>

          <div className="border-t border-(--biu-color-border) p-2">
            <button
              type="button"
              className={`flex w-full items-center justify-center gap-1 rounded-lg px-2.5 py-[7px] text-[length:var(--biu-font-size-2)] font-medium transition-colors ${
                adding
                  ? 'bg-(--biu-color-text-soft) text-(--biu-color-text)'
                  : 'text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)'
              }`}
              onClick={() => {
                setAdding(true)
                resetAddForm()
                setError('')
                setStatus('')
                setPickerOpen(true)
                requestAnimationFrame(() => pickerInputRef.current?.focus())
              }}
            >
              <PlusIcon className="size-3.5" />
              {t('config.addConnection')}
            </button>
          </div>
        </aside>

        {/* 右：详情 */}
        <div className="flex min-w-0 flex-1 flex-col">
          {adding ? (
            <>
              <div className="border-b border-(--biu-color-border) px-4 py-3">
                <h3 className="text-[14px] font-semibold text-(--biu-color-text)">{t('config.addConnection')}</h3>
                <p className="mt-0.5 text-[length:var(--biu-font-size-1)] text-(--biu-color-text-subtle)">
                  {t('config.addConnectionSubtitle')}
                </p>
              </div>
              <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-3 py-2">
                {/* Notion 风格属性行：连接选择 */}
                <div className="flex items-start gap-3 rounded-md px-2 py-2 hover:bg-(--biu-color-bg-hover)">
                  <div className="w-18 shrink-0 pt-[7px] text-[length:var(--biu-font-size-2)] text-(--biu-color-text-subtle)">{t('config.field.connection')}</div>
                  <div className="relative min-w-0 flex-1" ref={pickerRef}>
                    {!pickerOpen && (selectedPreset || newLabel.trim()) ? (
                      <button
                        type="button"
                        className="flex w-full items-center gap-2 rounded-md border border-transparent px-2 py-[6px] text-left transition-colors hover:border-(--biu-color-border) hover:bg-(--biu-color-bg-faint)"
                        onClick={() => {
                          setPickerOpen(true)
                          setPickerQuery((selectedPreset ? localizeEndpointLabel(selectedPreset, locale) : '') || newLabel || '')
                          requestAnimationFrame(() => {
                            pickerInputRef.current?.focus()
                            pickerInputRef.current?.select()
                          })
                        }}
                      >
                        <span className="min-w-0 flex-1 truncate text-[length:var(--biu-font-size-3)] text-(--biu-color-text)">
                          {selectedPreset ? localizeEndpointLabel(selectedPreset, locale) : newLabel.trim()}
                        </span>
                        {!selectedPreset ? (
                          <span className="shrink-0 rounded-sm bg-(--biu-color-bg-faint) px-1.5 py-0.5 text-[10px] text-(--biu-color-text-subtle)">
                            {t('config.customBadge')}
                          </span>
                        ) : null}
                        <span
                          role="button"
                          tabIndex={0}
                          className="grid size-5 shrink-0 place-items-center rounded-sm text-(--biu-color-text-subtle) hover:bg-(--biu-color-bg-hover-strong) hover:text-(--biu-color-text)"
                          aria-label={t('config.clear')}
                          onClick={(e) => {
                            e.stopPropagation()
                            clearConnectionPick()
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              e.stopPropagation()
                              clearConnectionPick()
                            }
                          }}
                        >
                          <XMarkIcon className="size-3" />
                        </span>
                      </button>
                    ) : (
                      <div
                        className={`flex items-center gap-1.5 rounded-md border px-2 py-[5px] transition-colors ${
                          pickerOpen
                            ? 'border-(--biu-color-text-subtle) bg-(--biu-color-bg-input) shadow-[0_0_0_1px_var(--biu-color-border)]'
                            : 'border-(--biu-color-border) bg-(--biu-color-bg-input) hover:border-(--biu-color-text-subtle)'
                        }`}
                      >
                        <MagnifyingGlassIcon className="size-3.5 shrink-0 text-(--biu-color-text-subtle)" />
                        <input
                          ref={pickerInputRef}
                          className="min-w-0 flex-1 bg-transparent text-[length:var(--biu-font-size-3)] text-(--biu-color-text) outline-none placeholder:text-(--biu-color-text-placeholder)"
                          placeholder={t('config.searchOrCreatePlaceholder')}
                          value={pickerQuery}
                          onChange={(e) => {
                            setPickerQuery(e.target.value)
                            setPickerOpen(true)
                          }}
                          onFocus={() => setPickerOpen(true)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              if (filteredPresets.length === 1) {
                                pickPreset(filteredPresets[0]!)
                              } else if (canCreateFromQuery) {
                                createCustom(pickerQuery)
                              }
                            }
                          }}
                          aria-label={t('config.searchOrCreateAria')}
                          aria-expanded={pickerOpen}
                          aria-controls="connection-picker-menu"
                        />
                        <ChevronDownIcon
                          className={`size-3.5 shrink-0 text-(--biu-color-text-subtle) transition-transform ${
                            pickerOpen ? 'rotate-180' : ''
                          }`}
                        />
                      </div>
                    )}

                    {pickerOpen ? (
                      <HeadlessDismiss onDismiss={() => setPickerOpen(false)} insideRef={pickerRef}>
                      <div
                        id="connection-picker-menu"
                        role="listbox"
                        className="absolute z-20 mt-1 max-h-[280px] w-full overflow-y-auto rounded-lg border border-(--biu-color-border) bg-(--biu-color-surface) py-1 shadow-(--biu-shadow-md)"
                      >
                        {presetGroups.length ? (
                          presetGroups.map((group) => (
                            <div key={group.id} className="py-1">
                              <div className="px-2.5 py-1 text-[10px] font-medium tracking-wide text-(--biu-color-text-subtle)">
                                {group.label}
                              </div>
                              {group.items.map((ep) => {
                                const active = ep.id === presetId
                                return (
                                  <button
                                    key={ep.id}
                                    type="button"
                                    role="option"
                                    aria-selected={active}
                                    className={`flex w-full items-center gap-2 px-2.5 py-[7px] text-left transition-colors ${
                                      active
                                        ? 'bg-(--biu-color-bg-hover-strong)'
                                        : 'hover:bg-(--biu-color-bg-hover)'
                                    }`}
                                    onClick={() => pickPreset(ep)}
                                  >
                                    <span className="min-w-0 flex-1">
                                      <span className="block truncate text-[length:var(--biu-font-size-3)] text-(--biu-color-text)">
                                        {localizeEndpointLabel(ep, locale)}
                                      </span>
                                      <span className="block truncate font-mono text-[10px] text-(--biu-color-text-subtle)">
                                        {localizeEndpointNote(ep, locale) || ep.defaultBaseUrl || ep.baseUrl}
                                      </span>
                                    </span>
                                  </button>
                                )
                              })}
                            </div>
                          ))
                        ) : !canCreateFromQuery ? (
                          <div className="px-3 py-4 text-center text-[length:var(--biu-font-size-2)] text-(--biu-color-text-subtle)">
                            {t('config.noMatchingPresets')}
                          </div>
                        ) : null}

                        {canCreateFromQuery ? (
                          <>
                            {presetGroups.length ? (
                              <div className="mx-2 my-1 border-t border-(--biu-color-border)" />
                            ) : null}
                            <button
                              type="button"
                              role="option"
                              className="flex w-full items-center gap-2 px-2.5 py-[8px] text-left hover:bg-(--biu-color-bg-hover)"
                              onClick={() => createCustom(pickerQuery)}
                            >
                              <span className="grid size-5 shrink-0 place-items-center rounded-sm bg-(--biu-color-bg-faint) text-(--biu-color-text-muted)">
                                <PlusIcon className="size-3" />
                              </span>
                              <span className="min-w-0 text-[length:var(--biu-font-size-3)] text-(--biu-color-text)">
                                {t('config.createPrefix')}
                                <span className="font-medium">{pickerQuery.trim()}</span>
                                {t('config.createSuffix')}
                              </span>
                            </button>
                          </>
                        ) : null}

                        {!pickerQuery.trim() && presets.length > 0 ? (
                          <>
                            <div className="mx-2 my-1 border-t border-(--biu-color-border)" />
                            <button
                              type="button"
                              className="flex w-full items-center gap-2 px-2.5 py-[8px] text-left hover:bg-(--biu-color-bg-hover)"
                              onClick={() => {
                                setPickerOpen(false)
                                setPresetId('')
                                setNewLabel('')
                                setNewUrl('')
                              }}
                            >
                              <span className="grid size-5 shrink-0 place-items-center rounded-sm bg-(--biu-color-bg-faint) text-(--biu-color-text-muted)">
                                <PlusIcon className="size-3" />
                              </span>
                              <span className="text-[length:var(--biu-font-size-3)] text-(--biu-color-text-muted)">{t('config.customBaseUrl')}</span>
                            </button>
                          </>
                        ) : null}
                      </div>
                      </HeadlessDismiss>
                    ) : null}
                  </div>
                </div>

                {!selectedPreset ? (
                  <div className="flex items-center gap-3 rounded-md px-2 py-2 hover:bg-(--biu-color-bg-hover)">
                    <div className="w-18 shrink-0 text-[length:var(--biu-font-size-2)] text-(--biu-color-text-subtle)">{t('config.field.name')}</div>
                    <input
                      className="min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-2 py-[6px] text-[length:var(--biu-font-size-3)] text-(--biu-color-text) outline-none placeholder:text-(--biu-color-text-placeholder) hover:border-(--biu-color-border) focus:border-(--biu-color-text-subtle) focus:bg-(--biu-color-bg-input)"
                      placeholder="My OneAPI"
                      value={newLabel}
                      onChange={(e) => setNewLabel(e.target.value)}
                    />
                  </div>
                ) : null}

                {!selectedPreset ? (
                  <div className="flex items-center gap-3 rounded-md px-2 py-2 hover:bg-(--biu-color-bg-hover)">
                    <div className="w-18 shrink-0 text-[length:var(--biu-font-size-2)] text-(--biu-color-text-subtle)">{t('config.field.protocol')}</div>
                    <div className="flex gap-1">
                      {(
                        [
                          { id: 'openai-compat' as const, label: t('config.protocol.openaiCompat') },
                          { id: 'anthropic' as const, label: 'Anthropic' },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          className={`rounded-md px-2.5 py-[5px] text-[length:var(--biu-font-size-2)] transition-colors ${
                            newProtocol === opt.id
                              ? 'bg-(--biu-color-bg-hover-strong) text-(--biu-color-text)'
                              : 'text-(--biu-color-text-subtle) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text-muted)'
                          }`}
                          onClick={() => setNewProtocol(opt.id)}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}

                <div className="flex items-center gap-3 rounded-md px-2 py-2 hover:bg-(--biu-color-bg-hover)">
                  <div className="w-18 shrink-0 text-[length:var(--biu-font-size-2)] text-(--biu-color-text-subtle)">Base URL</div>
                  <input
                    className="min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-2 py-[6px] font-mono text-[length:var(--biu-font-size-2)] text-(--biu-color-text) outline-none placeholder:font-sans placeholder:text-(--biu-color-text-placeholder) hover:border-(--biu-color-border) focus:border-(--biu-color-text-subtle) focus:bg-(--biu-color-bg-input)"
                    placeholder="https://api.example.com/v1"
                    value={newUrl}
                    onChange={(e) => setNewUrl(e.target.value)}
                  />
                </div>

                <div className="flex items-center gap-3 rounded-md px-2 py-2 hover:bg-(--biu-color-bg-hover)">
                  <div className="w-18 shrink-0 text-[length:var(--biu-font-size-2)] text-(--biu-color-text-subtle)">API Key</div>
                  <input
                    className="min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-2 py-[6px] text-[length:var(--biu-font-size-3)] text-(--biu-color-text) outline-none placeholder:text-(--biu-color-text-placeholder) hover:border-(--biu-color-border) focus:border-(--biu-color-text-subtle) focus:bg-(--biu-color-bg-input)"
                    type="password"
                    autoComplete="off"
                    placeholder={t('config.apiKeyOptionalPlaceholder')}
                    value={newKey}
                    onChange={(e) => setNewKey(e.target.value)}
                  />
                </div>
              </div>
              <div className="flex items-center justify-end gap-2 border-t border-(--biu-color-border) px-4 py-2.5">
                {error ? (
                  <span className="mr-auto text-[length:var(--biu-font-size-1)] text-(--biu-color-danger,var(--biu-color-danger))">{error}</span>
                ) : null}
                <button
                  type="button"
                  className="rounded-md px-3 py-[6px] text-[length:var(--biu-font-size-2)] text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover)"
                  onClick={() => {
                    setAdding(false)
                    resetAddForm()
                  }}
                >
                  {t('config.cancel')}
                </button>
                <button
                  type="button"
                  className="rounded-md px-3.5 py-[7px] text-[length:var(--biu-font-size-3)] font-medium text-(--biu-color-bg)"
                  style={{ background: 'var(--biu-color-text)' }}
                  onClick={() => void onAddConnection()}
                >
                  {t('config.connect')}
                </button>
              </div>
            </>
          ) : active ? (
            <>
              <div className="flex items-start justify-between gap-3 border-b border-(--biu-color-border) px-4 py-3">
                <div className="min-w-0">
                  <h3 className="truncate text-[14px] font-semibold text-(--biu-color-text)">
                    {isOfficial(active.id) ? OFFICIAL_META[active.id].label : localizeEndpointLabel(active, locale)}
                  </h3>
                  <p className="mt-0.5 truncate text-[length:var(--biu-font-size-1)] text-(--biu-color-text-subtle)">
                    {localizeEndpointNote(active, locale) || active.baseUrl}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span
                    className={`rounded-md px-2 py-0.5 text-[10px] font-medium ${
                      configured
                        ? 'bg-(color-mix(in_srgb,var(--biu-color-ok)_16%,transparent)) text-(--biu-color-ok)'
                        : 'bg-(--biu-color-bg-hover) text-(--biu-color-text-subtle)'
                    }`}
                  >
                    {configured ? t('config.configured') : t('config.unconfigured')}
                  </span>
                  {isDefaultProvider ? (
                    <span className="rounded-md bg-(--biu-color-text-soft) px-2 py-0.5 text-[10px] font-medium text-(--biu-color-text)">
                      {t('config.currentDefault')}
                    </span>
                  ) : null}
                </div>
              </div>

              <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-3">
                <label className="flex flex-col gap-1.5">
                  <span className="flex items-center justify-between text-[length:var(--biu-font-size-1)] font-semibold text-(--biu-color-text-subtle)">
                    <span>API Key</span>
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[length:var(--biu-font-size-1)] font-medium text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text) disabled:opacity-50"
                      title={t('config.testConnection')}
                      aria-label={t('config.testConnection')}
                      data-testid="test-connection"
                      disabled={testing}
                      onClick={() => void onTestConnection()}
                    >
                      {testing ? (
                        <ArrowPathIcon className="size-3.5 animate-spin" />
                      ) : (
                        <SignalSlashIcon className="size-3.5" />
                      )}
                      {testing ? t('config.testing') : t('config.testConnection')}
                    </button>
                  </span>
                  <input
                    className={inputCls}
                    type="password"
                    autoComplete="off"
                    data-testid={isOfficial(active.id) ? `key-${active.id}` : 'key-third'}
                    placeholder={
                      configured
                        ? t('config.keyConfiguredPlaceholder', { hint: active.hint || localizeEndpointPlaceholder(active, locale) })
                        : isOfficial(active.id)
                          ? OFFICIAL_META[active.id].placeholder
                          : localizeEndpointPlaceholder(active, locale)
                    }
                    value={keyDraft}
                    onChange={(e) => setKeyDraft(e.target.value)}
                  />
                  {testHint ? (
                    <span className="text-[length:var(--biu-font-size-1)] text-(--biu-color-ok)">{testHint}</span>
                  ) : null}
                  {!secretsLocalOnly ? (
                    <span className="text-[length:var(--biu-font-size-1)] text-(--biu-color-text-subtle)">
                      {t('config.cloudEncryptedHint')}
                    </span>
                  ) : null}
                </label>

                {!isOfficial(active.id) ? (
                  <label className="flex flex-col gap-1.5">
                    <span className="text-[length:var(--biu-font-size-1)] font-semibold text-(--biu-color-text-subtle)">Base URL</span>
                    <input
                      className={inputCls}
                      type="url"
                      data-testid="base-url"
                      value={urlDraft}
                      placeholder={active.defaultBaseUrl}
                      onChange={(e) => setUrlDraft(e.target.value)}
                    />
                  </label>
                ) : (
                  <p className="text-[length:var(--biu-font-size-1)] text-(--biu-color-text-subtle)">
                    {t('config.officialUrlPrefix')}<span className="font-mono text-[10px]">{active.defaultBaseUrl}</span>
                  </p>
                )}

                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[length:var(--biu-font-size-1)] font-semibold text-(--biu-color-text-subtle)">
                      {t('config.modelsLabel')}
                      <span className="ml-1 font-normal">· {activeModels.length}</span>
                    </span>
                    <span className="text-[10px] text-(--biu-color-text-subtle)">{t('config.clickToSetDefault')}</span>
                  </div>

                  {activeModels.length ? (
                    <ul className="flex max-h-[220px] flex-col gap-0.5 overflow-y-auto rounded-lg border border-(--biu-color-border) p-1">
                      {activeModels.map((m) => {
                        const selected = isDefaultProvider && m.model === defaultModel
                        const modelLabel = localizeModelLabel(m, locale)
                        const modelNote = localizeModelNote(m.note, locale)
                        return (
                          <li key={m.id}>
                            <button
                              type="button"
                              data-testid={selected ? 'model-active' : undefined}
                              className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
                                selected
                                  ? 'bg-(--biu-color-text-soft) text-(--biu-color-text)'
                                  : 'text-(--biu-color-text) hover:bg-(--biu-color-bg-hover)'
                              }`}
                              onClick={() => void pickDefaultModel(m)}
                            >
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-[length:var(--biu-font-size-2)] font-medium">{modelLabel}</span>
                                <span className="block truncate font-mono text-[10px] opacity-55">
                                  {m.model}
                                  {modelNote ? ` · ${modelNote}` : ''}
                                </span>
                              </span>
                              {m.builtin === false ? (
                                <span
                                  role="button"
                                  tabIndex={0}
                                  className="grid size-6 shrink-0 place-items-center rounded-md text-(--biu-color-text-subtle) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-danger,var(--biu-color-danger))"
                                  title={t('config.deleteModel')}
                                  aria-label={t('config.deleteNamed', { name: modelLabel })}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    void onRemoveModel(m.id)
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                      e.preventDefault()
                                      e.stopPropagation()
                                      void onRemoveModel(m.id)
                                    }
                                  }}
                                >
                                  <TrashGlyph className="size-3" />
                                </span>
                              ) : null}
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                  ) : (
                    <p className="text-[length:var(--biu-font-size-1)] text-(--biu-color-text-subtle)">{t('config.noModelsHint')}</p>
                  )}

                  <div className="flex gap-2">
                    <input
                      className={inputCls}
                      placeholder={t('config.addModelPlaceholder')}
                      value={newModelName}
                      onChange={(e) => setNewModelName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          void onAddModel()
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-(--biu-color-border) px-2.5 py-[6px] text-[length:var(--biu-font-size-2)] text-(--biu-color-text) hover:bg-(--biu-color-bg-hover)"
                      onClick={() => void onAddModel()}
                    >
                      <PlusIcon className="size-3.5" />
                      {t('config.add')}
                    </button>
                  </div>
                </div>

                {canRemoveConnection(active) ? (
                  <button
                    type="button"
                    className="inline-flex self-start items-center gap-1 text-[length:var(--biu-font-size-1)] text-(--biu-color-danger,var(--biu-color-danger)) hover:underline"
                    onClick={() => void onRemoveConnection(active.id)}
                  >
                    <TrashGlyph className="size-3" />
                    {t('config.deleteThisConnection')}
                  </button>
                ) : null}
              </div>

              <div className="flex items-center justify-end gap-2 border-t border-(--biu-color-border) px-4 py-2.5">
                {status ? <span className="mr-auto text-[length:var(--biu-font-size-1)] text-(--biu-color-ok)">{status}</span> : null}
                {error ? (
                  <span className="mr-auto text-[length:var(--biu-font-size-1)] text-(--biu-color-danger,var(--biu-color-danger))">{error}</span>
                ) : null}
                {!isDefaultProvider ? (
                  <button
                    type="button"
                    className="rounded-lg border border-(--biu-color-border) px-3 py-[6px] text-[length:var(--biu-font-size-2)] text-(--biu-color-text) hover:bg-(--biu-color-bg-hover)"
                    disabled={saving}
                    onClick={() => void saveCurrent({ makeDefault: true })}
                  >
                    {t('config.setAsDefault')}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="rounded-lg px-3.5 py-[7px] text-[length:var(--biu-font-size-3)] font-medium text-(--biu-color-bg) transition-opacity hover:opacity-90 disabled:opacity-50"
                  style={{ background: 'var(--biu-color-text)' }}
                  disabled={saving}
                  onClick={() => void saveCurrent()}
                >
                  {saving ? t('config.saving') : t('config.save')}
                </button>
              </div>
            </>
          ) : (
            <div className="grid flex-1 place-items-center text-[length:var(--biu-font-size-2)] text-(--biu-color-text-subtle)">
              {t('config.selectProviderHint')}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
