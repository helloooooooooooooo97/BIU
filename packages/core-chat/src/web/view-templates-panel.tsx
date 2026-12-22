import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import {
  ArrowPathIcon,
  ClipboardDocumentListIcon,
  CommandLineIcon,
  CircleStackIcon,
  DocumentDuplicateIcon,
  LockClosedIcon,
  PlusIcon,
  SparklesIcon,
  Squares2X2Icon,
  TrashIcon,
} from '@heroicons/react/16/solid'
import { useI18n } from '@biu/public-i18n/react'
import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { runWithFinally } from '@biu/web-client/async-utils'
import type { SlotProps } from '@biu/web-slots'
import {
  BUILTIN_AGENT_TEMPLATE_AUTHOR_EN,
  BUILTIN_AGENT_TEMPLATE_AUTHOR_ZH,
  type AgentTemplate,
  type AgentTemplateBaseMode,
  type AgentTemplateProvider,
  type AgentTemplateRuntime,
} from '../shared/builtin-agent-templates.ts'
import { CHAT_I18N_NS } from './locales/index.ts'
import {
  canEditViewTemplates,
  consumePendingViewTemplateSelection,
  createNewCustomTemplateId,
  fetchCollectionViews,
  listViewAgentTemplates,
  parseViewTemplatesPaneId,
  pickTargetView,
  saveViewRecordTemplates,
  subscribeViewTemplateSelection,
  toStoredRecordTemplates,
  type ViewSummary,
} from './view-templates-api.ts'
import './view-templates.css'

interface ToolCatalogItem {
  name: string
  description: string
  origin?: 'core' | 'store'
}

interface ModelCatalogItem {
  id: string
  label?: string
  provider: string
  model: string
  endpointConfigured?: boolean
}

interface AcpPresetItem {
  id: string
  label?: string
  command: string
  args?: string[]
  available?: boolean
}

interface SkillOption {
  id: string
  title: string
  description: string
  builtin: boolean
}

interface TemplateDraft {
  id: string
  title: string
  emoji: string
  description: string
  baseMode: AgentTemplateBaseMode
  tools: string[]
  extraTools: string[]
  skills: string[]
  runtime: AgentTemplateRuntime
  provider: AgentTemplateProvider
  model: string
  acpCommand: string
  acpModel: string
  acpConfigOptions: string
  systemPrompt: string
}

function draftFromTemplate(tpl: AgentTemplate): TemplateDraft {
  return {
    id: tpl.id,
    title: tpl.title,
    emoji: tpl.emoji,
    description: tpl.description,
    baseMode: tpl.baseMode,
    tools: [...tpl.tools],
    extraTools: [...tpl.extraTools],
    skills: [...tpl.skills],
    runtime: tpl.runtime,
    provider: tpl.provider,
    model: tpl.model,
    acpCommand: tpl.acpCommand,
    acpModel: tpl.acpModel,
    acpConfigOptions: tpl.acpConfigOptions,
    systemPrompt: tpl.systemPrompt,
  }
}

function draftsEqual(a: TemplateDraft | null, b: TemplateDraft | null): boolean {
  if (!a || !b) return a === b
  return JSON.stringify(a) === JSON.stringify(b)
}

function builtinGlyph(id: string) {
  if (id === 'minimal') return <CommandLineIcon className="size-4" aria-hidden />
  if (id === 'file') return <CircleStackIcon className="size-4" aria-hidden />
  if (id === 'plan') return <ClipboardDocumentListIcon className="size-4" aria-hidden />
  return <Squares2X2Icon className="size-4" aria-hidden />
}

function validateAcpConfigJson(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return 'object'
    }
    return null
  } catch {
    return 'json'
  }
}

export const ViewTemplatesPanel = memo(function ViewTemplatesPanel(props: SlotProps) {
  const { t, locale } = useI18n(CHAT_I18N_NS)
  const paneId = typeof props.paneId === 'string' ? props.paneId : 'view-templates'
  const parsedPane = useMemo(() => parseViewTemplatesPaneId(paneId), [paneId])
  const collectionPath = parsedPane.collectionPath
  const [selectedViewId, setSelectedViewId] = useState<string>(parsedPane.viewId)
  const [views, setViews] = useState<ViewSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [statusMsg, setStatusMsg] = useState('')

  const [toolCatalog, setToolCatalog] = useState<ToolCatalogItem[]>([])
  const [modelCatalog, setModelCatalog] = useState<ModelCatalogItem[]>([])
  const [acpPresets, setAcpPresets] = useState<AcpPresetItem[]>([])
  const [acpSupported, setAcpSupported] = useState(true)
  const [skillsCatalog, setSkillsCatalog] = useState<SkillOption[]>([])
  const [toolSearch, setToolSearch] = useState('')
  const [skillSearch, setSkillSearch] = useState('')

  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(() => {
    return consumePendingViewTemplateSelection(paneId) || 'standard'
  })
  const [draft, setDraft] = useState<TemplateDraft | null>(null)
  const [cleanDraft, setCleanDraft] = useState<TemplateDraft | null>(null)

  useEffect(() => {
    setSelectedViewId(parsedPane.viewId)
    const pending = consumePendingViewTemplateSelection(paneId)
    if (pending) setSelectedTemplateId(pending)
  }, [paneId, parsedPane.viewId])

  useEffect(() => {
    return subscribeViewTemplateSelection((targetPane, templateId) => {
      if (targetPane === paneId || targetPane === 'view-templates') {
        const consumed = consumePendingViewTemplateSelection(targetPane) || templateId
        if (consumed) {
          setSelectedTemplateId(consumed)
          setStatusMsg('')
          setError('')
        }
      }
    })
  }, [paneId])

  const loadViews = useCallback(async () => {
    setLoading(true)
    const list = await fetchCollectionViews(collectionPath)
    if (list) {
      setViews(list)
    }
    setLoading(false)
  }, [collectionPath])

  const loadCatalogs = useCallback(async () => {
    const [cfgRes, skillsRes, acpRes] = await Promise.all([
      apiFetch('/api/chat/config').catch(() => null),
      apiFetch('/api/db/list?path=/skills&includeSchema=0&limit=200').catch(() => null),
      apiFetch('/api/chat/acp/presets').catch(() => null),
    ])

    if (cfgRes?.ok) {
      const cfg = (await cfgRes.json().catch(() => null)) as {
        toolCatalog?: unknown[]
        modelCatalog?: unknown[]
      } | null
      if (Array.isArray(cfg?.toolCatalog)) {
        const items: ToolCatalogItem[] = []
        for (const raw of cfg.toolCatalog) {
          if (!raw || typeof raw !== 'object') continue
          const r = raw as Record<string, unknown>
          const name = String(r.name ?? '').trim()
          if (!name) continue
          items.push({
            name,
            description: String(r.description ?? '').trim(),
            origin: r.origin === 'store' ? 'store' : 'core',
          })
        }
        setToolCatalog(items)
      }
      if (Array.isArray(cfg?.modelCatalog)) {
        const models: ModelCatalogItem[] = []
        for (const raw of cfg.modelCatalog) {
          if (!raw || typeof raw !== 'object') continue
          const r = raw as Record<string, unknown>
          const model = String(r.model ?? '').trim()
          const provider = String(r.provider ?? '').trim()
          if (!model || !provider) continue
          models.push({
            id: String(r.id ?? `${provider}:${model}`),
            label: typeof r.label === 'string' ? r.label : undefined,
            provider,
            model,
            endpointConfigured: r.endpointConfigured !== false,
          })
        }
        setModelCatalog(models)
      }
    }

    if (skillsRes?.ok) {
      const body = (await skillsRes.json().catch(() => null)) as { items?: unknown[] } | null
      if (Array.isArray(body?.items)) {
        const out: SkillOption[] = []
        for (const raw of body.items) {
          if (!raw || typeof raw !== 'object') continue
          const outer = raw as Record<string, unknown>
          const rec =
            outer.value && typeof outer.value === 'object' && !Array.isArray(outer.value)
              ? (outer.value as Record<string, unknown>)
              : outer
          const id = String(rec.id ?? '').trim()
          if (!id) continue
          out.push({
            id,
            title: String(rec.title ?? rec.name ?? id).trim() || id,
            description: String(rec.description ?? '').trim(),
            builtin: Boolean(rec.builtin),
          })
        }
        setSkillsCatalog(out)
      }
    }

    if (acpRes?.ok) {
      const body = (await acpRes.json().catch(() => null)) as {
        supported?: boolean
        presets?: unknown[]
      } | null
      setAcpSupported(body?.supported !== false)
      if (Array.isArray(body?.presets)) {
        const out: AcpPresetItem[] = []
        for (const raw of body.presets) {
          if (!raw || typeof raw !== 'object') continue
          const r = raw as Record<string, unknown>
          const id = String(r.id ?? '').trim()
          const command = String(r.command ?? '').trim()
          if (!id || !command) continue
          out.push({
            id,
            label: typeof r.label === 'string' ? r.label : id,
            command,
            args: Array.isArray(r.args) ? r.args.map(String) : [],
            available: r.available !== false,
          })
        }
        setAcpPresets(out)
      }
    }
  }, [])

  useEffect(() => {
    void loadViews()
    void loadCatalogs()
  }, [loadViews, loadCatalogs])

  useEffect(() => {
    return onAppEvent('fsdb:change', (detail) => {
      const p = detail?.path
      if (!p || detail?.scope === 'views' || p === collectionPath || p === '/views') {
        void loadViews()
      }
      if (p === '/skills' || (p && p.startsWith('/skills/'))) {
        void loadCatalogs()
      }
    })
  }, [collectionPath, loadViews, loadCatalogs])

  const activeView = useMemo(
    () => pickTargetView(views, collectionPath, selectedViewId),
    [views, collectionPath, selectedViewId],
  )

  useEffect(() => {
    if (!activeView) return
    emitAppEvent('biu:inspector-caption', {
      id: paneId,
      label: t('viewTemplates.caption', { view: activeView.name }),
    })
  }, [activeView, paneId, t])

  const { builtins, custom, all } = useMemo(
    () => listViewAgentTemplates(activeView, locale),
    [activeView, locale],
  )

  const selectedTemplate = useMemo(
    () => all.find((item) => item.id === selectedTemplateId) ?? all[0] ?? null,
    [all, selectedTemplateId],
  )

  useEffect(() => {
    if (!selectedTemplate) {
      setDraft(null)
      setCleanDraft(null)
      return
    }
    const next = draftFromTemplate(selectedTemplate)
    setDraft(next)
    setCleanDraft(next)
  }, [selectedTemplate])

  const viewEditable = canEditViewTemplates(activeView)
  const isBuiltinSelected = Boolean(selectedTemplate?.builtin)
  const formReadOnly = isBuiltinSelected || !viewEditable
  const isDirty = !isBuiltinSelected && !draftsEqual(draft, cleanDraft)
  const officialAuthor = locale === 'en-US' ? BUILTIN_AGENT_TEMPLATE_AUTHOR_EN : BUILTIN_AGENT_TEMPLATE_AUTHOR_ZH

  const filteredTools = useMemo(() => {
    const known = new Map<string, ToolCatalogItem>()
    for (const item of toolCatalog) known.set(item.name, item)
    for (const extra of [...(draft?.tools ?? []), ...(draft?.extraTools ?? [])]) {
      if (!known.has(extra)) known.set(extra, { name: extra, description: '' })
    }
    const q = toolSearch.trim().toLowerCase()
    return [...known.values()].filter((item) => {
      if (!q) return true
      return item.name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q)
    })
  }, [toolCatalog, draft?.tools, draft?.extraTools, toolSearch])

  const filteredSkills = useMemo(() => {
    const known = new Map<string, SkillOption>()
    for (const item of skillsCatalog) known.set(item.id, item)
    for (const id of draft?.skills ?? []) {
      if (!known.has(id)) {
        known.set(id, { id, title: id, description: '', builtin: false })
      }
    }
    const q = skillSearch.trim().toLowerCase()
    return [...known.values()].filter((item) => {
      if (!q) return true
      return (
        item.id.toLowerCase().includes(q) ||
        item.title.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q)
      )
    })
  }, [skillsCatalog, draft?.skills, skillSearch])

  const providerModels = useMemo(() => {
    const prov = draft?.provider
    const list = prov ? modelCatalog.filter((m) => m.provider === prov) : modelCatalog
    const seen = new Set<string>()
    return list.filter((item) => {
      if (seen.has(item.model)) return false
      seen.add(item.model)
      return true
    })
  }, [modelCatalog, draft?.provider])

  const persistCustomList = useCallback(
    async (nextCustom: AgentTemplate[], selectId?: string, okMessage?: string) => {
      if (!activeView) return false
      setSaving(true)
      setError('')
      setStatusMsg('')
      let succeeded = false
      await runWithFinally(
        async () => {
          const stored = toStoredRecordTemplates(nextCustom)
          const res = await saveViewRecordTemplates(activeView.collectionPath, activeView.id, stored)
          if (!res.ok) {
            setError(res.error)
            return
          }
          if (res.views.length) setViews(res.views)
          else await loadViews()
          if (selectId) setSelectedTemplateId(selectId)
          if (okMessage) setStatusMsg(okMessage)
          succeeded = true
        },
        () => setSaving(false),
      )
      return succeeded
    },
    [activeView, loadViews],
  )

  async function handleCreateNew() {
    if (!activeView || !viewEditable || saving) return
    const now = Date.now()
    const newId = createNewCustomTemplateId()
    const created: AgentTemplate = {
      id: newId,
      viewId: activeView.id,
      viewName: activeView.name,
      title: t('viewTemplates.newDefaultTitle'),
      emoji: '✨',
      description: '',
      builtin: false,
      baseMode: 'standard',
      tools: [],
      extraTools: [],
      skills: [],
      runtime: '',
      provider: '',
      model: '',
      acpCommand: '',
      acpModel: '',
      acpConfigOptions: '',
      systemPrompt: '',
      createdAt: now,
      updatedAt: now,
    }
    await persistCustomList([...custom, created], newId, t('viewTemplates.statusCreated'))
  }

  async function handleDuplicate(source: AgentTemplate) {
    if (!activeView || !viewEditable || saving) return
    const now = Date.now()
    const newId = createNewCustomTemplateId()
    const copy: AgentTemplate = {
      ...source,
      id: newId,
      builtin: false,
      author: undefined,
      viewId: activeView.id,
      viewName: activeView.name,
      title: `${source.title} ${t('viewTemplates.copySuffix')}`.trim(),
      tools: [...source.tools],
      extraTools: [...source.extraTools],
      skills: [...source.skills],
      createdAt: now,
      updatedAt: now,
    }
    await persistCustomList([...custom, copy], newId, t('viewTemplates.statusDuplicated'))
  }

  async function handleSaveCurrent() {
    if (!activeView || !selectedTemplate || !draft || formReadOnly || saving) return
    const cleanTitle = draft.title.trim()
    if (!cleanTitle) {
      setError(t('viewTemplates.errTitleRequired'))
      return
    }
    if (draft.runtime === 'acp' && draft.acpConfigOptions.trim()) {
      const jsonErr = validateAcpConfigJson(draft.acpConfigOptions)
      if (jsonErr) {
        setError(t('viewTemplates.errInvalidAcpJson'))
        return
      }
    }
    const now = Date.now()
    const updated: AgentTemplate = {
      ...selectedTemplate,
      title: cleanTitle,
      emoji: draft.emoji.trim(),
      description: draft.description.trim(),
      baseMode: draft.baseMode,
      tools: [...draft.tools],
      extraTools: [...draft.extraTools],
      skills: [...draft.skills],
      runtime: draft.runtime,
      provider: draft.runtime === 'acp' ? '' : draft.provider,
      model: draft.runtime === 'acp' ? '' : draft.model.trim(),
      acpCommand: draft.runtime === 'native' ? '' : draft.acpCommand.trim(),
      acpModel: draft.runtime === 'native' ? '' : draft.acpModel.trim(),
      acpConfigOptions: draft.runtime === 'native' ? '' : draft.acpConfigOptions.trim(),
      systemPrompt: draft.systemPrompt,
      updatedAt: now,
    }
    const nextCustom = custom.map((item) => (item.id === updated.id ? updated : item))
    const ok = await persistCustomList(nextCustom, updated.id, t('viewTemplates.statusSaved'))
    if (ok) {
      const synced = draftFromTemplate(updated)
      setDraft(synced)
      setCleanDraft(synced)
    }
  }

  async function handleDeleteCurrent() {
    if (!activeView || !selectedTemplate || formReadOnly || saving) return
    const nextCustom = custom.filter((item) => item.id !== selectedTemplate.id)
    const fallbackId = nextCustom[0]?.id ?? builtins[0]?.id ?? 'standard'
    await persistCustomList(nextCustom, fallbackId, t('viewTemplates.statusDeleted'))
  }

  function toggleListValue(field: 'tools' | 'extraTools' | 'skills', value: string) {
    if (formReadOnly) return
    setDraft((prev) => {
      if (!prev) return prev
      const set = new Set(prev[field])
      if (set.has(value)) set.delete(value)
      else set.add(value)
      return { ...prev, [field]: [...set] }
    })
  }

  const viewPermBadge = !activeView ? null : activeView.locked ? (
    <span className="vt-perm-badge is-locked" data-testid="vt-view-perm-badge">
      <LockClosedIcon className="size-3" aria-hidden />
      <span>{t('viewTemplates.permLocked')}</span>
    </span>
  ) : viewEditable ? (
    <span className="vt-perm-badge is-editable" data-testid="vt-view-perm-badge">
      <span>{t('viewTemplates.permEditable')}</span>
    </span>
  ) : (
    <span className="vt-perm-badge is-readonly" data-testid="vt-view-perm-badge">
      <span>{t('viewTemplates.permReadOnly')}</span>
    </span>
  )

  const viewPathLabel = activeView
    ? `/views/${activeView.collectionPath.replace(/^\/+/, '')}::${activeView.id}`
    : `/views/${collectionPath.replace(/^\/+/, '')}::${selectedViewId}`

  return (
    <div className="vt-panel" data-testid="view-templates-panel">
      <header className="vt-topbar">
        <div className="vt-topbar-left">
          <span className="vt-topbar-title">{t('viewTemplates.tabLabel')}</span>
          {views.length > 1 ? (
            <select
              className="vt-view-select"
              data-testid="vt-view-switcher"
              aria-label={t('viewTemplates.viewSelectAria')}
              value={activeView?.id ?? selectedViewId}
              onChange={(event) => {
                setSelectedViewId(event.target.value)
                setStatusMsg('')
                setError('')
              }}
            >
              {views.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </select>
          ) : (
            <span className="vt-topbar-title" data-testid="vt-view-name">
              {activeView?.name ?? selectedViewId}
            </span>
          )}
          <span className="vt-view-path" data-testid="vt-view-path">
            {viewPathLabel}
          </span>
          {viewPermBadge}
        </div>
        <div className="vt-topbar-actions">
          <button
            type="button"
            className="vt-btn is-sm"
            data-testid="vt-refresh"
            disabled={loading || saving}
            onClick={() => {
              void loadViews()
              void loadCatalogs()
            }}
          >
            <ArrowPathIcon className="size-3.5" aria-hidden />
            <span>{t('viewTemplates.refresh')}</span>
          </button>
          <button
            type="button"
            className="vt-btn is-sm is-primary"
            data-testid="vt-create-new"
            disabled={!viewEditable || saving || loading}
            onClick={() => void handleCreateNew()}
          >
            <PlusIcon className="size-3.5" aria-hidden />
            <span>{t('viewTemplates.newTemplate')}</span>
          </button>
        </div>
      </header>

      <div className="vt-body">
        <aside className="vt-sidebar" aria-label={t('viewTemplates.listAria')}>
          {builtins.length > 0 ? (
            <div>
              <div className="vt-group-head">
                <span>{t('viewTemplates.groupBuiltin')}</span>
                <span>{builtins.length}</span>
              </div>
              <div className="vt-list" role="listbox" aria-label={t('viewTemplates.groupBuiltin')}>
                {builtins.map((tpl) => {
                  const selected = selectedTemplate?.id === tpl.id
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`vt-list-item${selected ? ' is-selected' : ''}`}
                      data-testid={`vt-list-item-${tpl.id}`}
                      onClick={() => {
                        setSelectedTemplateId(tpl.id)
                        setError('')
                        setStatusMsg('')
                      }}
                    >
                      <span className="vt-list-ico">{builtinGlyph(tpl.id)}</span>
                      <span className="vt-list-copy">
                        <span className="vt-list-title">{tpl.title}</span>
                        <span className="vt-list-meta">
                          <span className="vt-official-pill">{officialAuthor}</span>
                          <span>{tpl.baseMode}</span>
                        </span>
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}

          <div>
            <div className="vt-group-head">
              <span>{t('viewTemplates.groupCustom')}</span>
              <span>{custom.length}</span>
            </div>
            {custom.length === 0 ? (
              <div className="vt-empty-list" data-testid="vt-custom-empty">
                {t('viewTemplates.customEmpty')}
              </div>
            ) : (
              <div className="vt-list" role="listbox" aria-label={t('viewTemplates.groupCustom')}>
                {custom.map((tpl) => {
                  const selected = selectedTemplate?.id === tpl.id
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`vt-list-item${selected ? ' is-selected' : ''}`}
                      data-testid={`vt-list-item-${tpl.id}`}
                      onClick={() => {
                        setSelectedTemplateId(tpl.id)
                        setError('')
                        setStatusMsg('')
                      }}
                    >
                      <span className="vt-list-ico">
                        {tpl.emoji ? tpl.emoji : <SparklesIcon className="size-4" aria-hidden />}
                      </span>
                      <span className="vt-list-copy">
                        <span className="vt-list-title">{tpl.title}</span>
                        <span className="vt-list-meta">
                          <span>{tpl.baseMode}</span>
                          {tpl.skills.length > 0 ? <span>· {tpl.skills.length} skills</span> : null}
                        </span>
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        </aside>

        <main className="vt-editor">
          {loading && !selectedTemplate ? (
            <div className="vt-banner">{t('viewTemplates.loading')}</div>
          ) : !selectedTemplate || !draft ? (
            <div className="vt-banner">{t('viewTemplates.emptySelection')}</div>
          ) : (
            <>
              <div className="vt-editor-head">
                <div className="vt-editor-head-copy">
                  <div className="vt-editor-title-row">
                    <h2 className="vt-editor-title" data-testid="vt-editor-heading">
                      {draft.emoji ? `${draft.emoji} ` : ''}
                      {draft.title || selectedTemplate.title}
                    </h2>
                    {isBuiltinSelected ? (
                      <span className="vt-perm-badge is-builtin" data-testid="vt-template-status-badge">
                        {officialAuthor} · {t('viewTemplates.builtinReadOnlyBadge')}
                      </span>
                    ) : null}
                  </div>
                  <span className="vt-section-hint">
                    {t('viewTemplates.ownedByViewHint', { view: activeView?.name ?? selectedViewId })}
                  </span>
                </div>

                <div className="vt-editor-actions">
                  {isBuiltinSelected ? (
                    <button
                      type="button"
                      className="vt-btn is-primary"
                      data-testid="vt-duplicate-builtin"
                      disabled={!viewEditable || saving}
                      onClick={() => void handleDuplicate(selectedTemplate)}
                    >
                      <DocumentDuplicateIcon className="size-3.5" aria-hidden />
                      <span>{t('viewTemplates.duplicateToCustom')}</span>
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="vt-btn"
                        data-testid="vt-duplicate-custom"
                        disabled={!viewEditable || saving}
                        onClick={() => void handleDuplicate(selectedTemplate)}
                      >
                        <DocumentDuplicateIcon className="size-3.5" aria-hidden />
                        <span>{t('viewTemplates.duplicate')}</span>
                      </button>
                      <button
                        type="button"
                        className="vt-btn is-danger"
                        data-testid="vt-delete"
                        disabled={formReadOnly || saving}
                        onClick={() => void handleDeleteCurrent()}
                      >
                        <TrashIcon className="size-3.5" aria-hidden />
                        <span>{t('viewTemplates.delete')}</span>
                      </button>
                      <button
                        type="button"
                        className="vt-btn is-primary"
                        data-testid="vt-save"
                        disabled={formReadOnly || saving || !isDirty}
                        onClick={() => void handleSaveCurrent()}
                      >
                        <span>{saving ? t('viewTemplates.saving') : t('viewTemplates.save')}</span>
                      </button>
                    </>
                  )}
                </div>
              </div>

              {error ? (
                <div className="vt-banner is-error" role="alert" data-testid="vt-error">
                  {error}
                </div>
              ) : null}
              {statusMsg ? (
                <div className="vt-banner is-ok" role="status" data-testid="vt-status">
                  {statusMsg}
                </div>
              ) : null}

              {isBuiltinSelected ? (
                <div className="vt-banner" data-testid="vt-builtin-notice">
                  {t('viewTemplates.builtinNotice', { author: officialAuthor })}
                </div>
              ) : !viewEditable ? (
                <div className="vt-banner" data-testid="vt-readonly-notice">
                  {activeView?.locked
                    ? t('viewTemplates.lockedNotice')
                    : t('viewTemplates.readOnlyNotice')}
                </div>
              ) : null}

              {/* Basic info */}
              <section className="vt-section">
                <div className="vt-section-head">
                  <span className="vt-section-title">{t('viewTemplates.sectionBasic')}</span>
                </div>
                <div className="vt-grid-title">
                  <label className="vt-field">
                    <span className="vt-label">{t('viewTemplates.emojiLabel')}</span>
                    <input
                      type="text"
                      className="vt-input is-emoji"
                      data-testid="vt-field-emoji"
                      value={draft.emoji}
                      placeholder="✨"
                      maxLength={16}
                      disabled={formReadOnly}
                      onChange={(e) => setDraft({ ...draft, emoji: e.target.value })}
                    />
                  </label>
                  <label className="vt-field">
                    <span className="vt-label">{t('viewTemplates.titleLabel')}</span>
                    <input
                      type="text"
                      className="vt-input"
                      data-testid="vt-field-title"
                      value={draft.title}
                      placeholder={t('saveTemplate.namePlaceholder')}
                      maxLength={80}
                      disabled={formReadOnly}
                      onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                    />
                  </label>
                </div>
                <label className="vt-field">
                  <span className="vt-label">{t('viewTemplates.descLabel')}</span>
                  <input
                    type="text"
                    className="vt-input"
                    data-testid="vt-field-description"
                    value={draft.description}
                    placeholder={t('saveTemplate.descPlaceholder')}
                    maxLength={500}
                    disabled={formReadOnly}
                    onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                  />
                </label>
              </section>

              {/* Base mode & Execution engine */}
              <section className="vt-section">
                <div className="vt-section-head">
                  <span className="vt-section-title">{t('viewTemplates.sectionRuntime')}</span>
                </div>
                <div className="vt-grid-2">
                  <label className="vt-field">
                    <span className="vt-label">{t('viewTemplates.baseModeLabel')}</span>
                    <select
                      className="vt-select"
                      data-testid="vt-field-base-mode"
                      value={draft.baseMode}
                      disabled={formReadOnly}
                      onChange={(e) => setDraft({ ...draft, baseMode: e.target.value as AgentTemplateBaseMode })}
                    >
                      <option value="standard">{t('agentMode.standard')} (standard)</option>
                      <option value="file">{t('agentMode.file')} (file)</option>
                      <option value="minimal">{t('agentMode.minimal')} (minimal)</option>
                      <option value="plan">{t('agentMode.plan')} (plan)</option>
                    </select>
                    <span className="vt-section-hint">{t('viewTemplates.baseModeHint')}</span>
                  </label>

                  <label className="vt-field">
                    <span className="vt-label">{t('viewTemplates.runtimeLabel')}</span>
                    <select
                      className="vt-select"
                      data-testid="vt-field-runtime"
                      value={draft.runtime}
                      disabled={formReadOnly}
                      onChange={(e) => setDraft({ ...draft, runtime: e.target.value as AgentTemplateRuntime })}
                    >
                      <option value="">{t('viewTemplates.runtimeFollowDefault')}</option>
                      <option value="native">{t('viewTemplates.runtimeNative')}</option>
                      <option value="acp">{t('viewTemplates.runtimeAcp')}</option>
                    </select>
                    <span className="vt-section-hint">{t('viewTemplates.runtimeHint')}</span>
                  </label>
                </div>

                {draft.runtime === 'native' ? (
                  <div className="vt-grid-2" data-testid="vt-native-engine-fields">
                    <label className="vt-field">
                      <span className="vt-label">{t('viewTemplates.providerLabel')}</span>
                      <select
                        className="vt-select"
                        data-testid="vt-field-provider"
                        value={draft.provider}
                        disabled={formReadOnly}
                        onChange={(e) => setDraft({ ...draft, provider: e.target.value as AgentTemplateProvider })}
                      >
                        <option value="">{t('viewTemplates.followDefaultOption')}</option>
                        <option value="deepseek">DeepSeek</option>
                        <option value="openai">OpenAI</option>
                        <option value="anthropic">Anthropic</option>
                      </select>
                    </label>
                    <label className="vt-field">
                      <span className="vt-label">{t('viewTemplates.modelLabel')}</span>
                      <input
                        type="text"
                        className="vt-input"
                        list={`vt-model-list-${paneId}`}
                        data-testid="vt-field-model"
                        value={draft.model}
                        placeholder={t('viewTemplates.modelPlaceholder')}
                        disabled={formReadOnly}
                        onChange={(e) => setDraft({ ...draft, model: e.target.value })}
                      />
                      <datalist id={`vt-model-list-${paneId}`}>
                        {providerModels.map((m) => (
                          <option key={m.id} value={m.model}>
                            {m.label ? `${m.label} (${m.provider})` : m.provider}
                          </option>
                        ))}
                      </datalist>
                    </label>
                  </div>
                ) : null}

                {draft.runtime === 'acp' ? (
                  <div className="vt-checklist-wrap" data-testid="vt-acp-engine-fields">
                    {acpSupported && acpPresets.length > 0 ? (
                      <div className="vt-preset-chips">
                        {acpPresets.map((preset) => {
                          const cmdLine = [preset.command, ...(preset.args ?? [])].join(' ')
                          return (
                            <button
                              key={preset.id}
                              type="button"
                              className="vt-chip-btn"
                              data-testid={`vt-acp-preset-${preset.id}`}
                              disabled={formReadOnly}
                              onClick={() => setDraft({ ...draft, acpCommand: cmdLine })}
                            >
                              {preset.label || preset.id} ({cmdLine})
                            </button>
                          )
                        })}
                      </div>
                    ) : null}
                    <div className="vt-grid-2">
                      <label className="vt-field">
                        <span className="vt-label">{t('viewTemplates.acpCommandLabel')}</span>
                        <input
                          type="text"
                          className="vt-input"
                          data-testid="vt-field-acp-command"
                          value={draft.acpCommand}
                          placeholder="agy acp"
                          disabled={formReadOnly}
                          onChange={(e) => setDraft({ ...draft, acpCommand: e.target.value })}
                        />
                      </label>
                      <label className="vt-field">
                        <span className="vt-label">{t('viewTemplates.acpModelLabel')}</span>
                        <input
                          type="text"
                          className="vt-input"
                          data-testid="vt-field-acp-model"
                          value={draft.acpModel}
                          placeholder="gemini-helium"
                          disabled={formReadOnly}
                          onChange={(e) => setDraft({ ...draft, acpModel: e.target.value })}
                        />
                      </label>
                    </div>
                    <label className="vt-field">
                      <span className="vt-label">{t('viewTemplates.acpConfigOptionsLabel')}</span>
                      <textarea
                        className="vt-textarea is-compact"
                        data-testid="vt-field-acp-config-options"
                        value={draft.acpConfigOptions}
                        placeholder='{"thought_level":"high"}'
                        disabled={formReadOnly}
                        onChange={(e) => setDraft({ ...draft, acpConfigOptions: e.target.value })}
                      />
                    </label>
                  </div>
                ) : null}
              </section>

              {/* Tools multi-select */}
              <section className="vt-section">
                <div className="vt-section-head">
                  <span className="vt-section-title">
                    {t('viewTemplates.sectionTools')}
                  </span>
                  <input
                    type="search"
                    className="vt-input vt-search-input"
                    data-testid="vt-tool-search"
                    value={toolSearch}
                    placeholder={t('viewTemplates.toolSearchPlaceholder')}
                    onChange={(e) => setToolSearch(e.target.value)}
                  />
                </div>

                <div className="vt-checklist-wrap" data-testid="vt-tools-whitelist">
                  <div className="vt-checklist-bar">
                    <span className="vt-label">
                      {t('viewTemplates.toolsWhitelistLabel', { count: draft.tools.length })}
                    </span>
                    {!formReadOnly && draft.tools.length > 0 ? (
                      <button
                        type="button"
                        className="vt-chip-btn"
                        data-testid="vt-tools-whitelist-clear"
                        onClick={() => setDraft({ ...draft, tools: [] })}
                      >
                        {t('viewTemplates.clearSelection')}
                      </button>
                    ) : null}
                  </div>
                  <span className="vt-section-hint">{t('viewTemplates.toolsWhitelistHint')}</span>
                  <div className="vt-checklist">
                    {filteredTools.map((tool) => {
                      const checked = draft.tools.includes(tool.name)
                      return (
                        <label
                          key={`wl-${tool.name}`}
                          className={`vt-check-card${checked ? ' is-checked' : ''}${formReadOnly ? ' is-disabled' : ''}`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={formReadOnly}
                            data-testid={`vt-tool-whitelist-${tool.name}`}
                            onChange={() => toggleListValue('tools', tool.name)}
                          />
                          <span className="vt-check-copy">
                            <span className="vt-check-name">{tool.name}</span>
                            {tool.description ? <span className="vt-check-desc">{tool.description}</span> : null}
                          </span>
                        </label>
                      )
                    })}
                  </div>
                </div>

                <div className="vt-checklist-wrap" data-testid="vt-tools-extra">
                  <div className="vt-checklist-bar">
                    <span className="vt-label">
                      {t('viewTemplates.extraToolsLabel', { count: draft.extraTools.length })}
                    </span>
                    {!formReadOnly && draft.extraTools.length > 0 ? (
                      <button
                        type="button"
                        className="vt-chip-btn"
                        data-testid="vt-tools-extra-clear"
                        onClick={() => setDraft({ ...draft, extraTools: [] })}
                      >
                        {t('viewTemplates.clearSelection')}
                      </button>
                    ) : null}
                  </div>
                  <span className="vt-section-hint">{t('viewTemplates.extraToolsHint')}</span>
                  <div className="vt-checklist">
                    {filteredTools.map((tool) => {
                      const checked = draft.extraTools.includes(tool.name)
                      return (
                        <label
                          key={`ex-${tool.name}`}
                          className={`vt-check-card${checked ? ' is-checked' : ''}${formReadOnly ? ' is-disabled' : ''}`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={formReadOnly}
                            data-testid={`vt-tool-extra-${tool.name}`}
                            onChange={() => toggleListValue('extraTools', tool.name)}
                          />
                          <span className="vt-check-copy">
                            <span className="vt-check-name">{tool.name}</span>
                            {tool.description ? <span className="vt-check-desc">{tool.description}</span> : null}
                          </span>
                        </label>
                      )
                    })}
                  </div>
                </div>
              </section>

              {/* Skills multi-select */}
              <section className="vt-section" data-testid="vt-skills-section">
                <div className="vt-section-head">
                  <span className="vt-section-title">
                    {t('viewTemplates.sectionSkills', { count: draft.skills.length })}
                  </span>
                  <input
                    type="search"
                    className="vt-input vt-search-input"
                    data-testid="vt-skill-search"
                    value={skillSearch}
                    placeholder={t('viewTemplates.skillSearchPlaceholder')}
                    onChange={(e) => setSkillSearch(e.target.value)}
                  />
                </div>
                <span className="vt-section-hint">{t('viewTemplates.skillsHint')}</span>
                {filteredSkills.length === 0 ? (
                  <div className="vt-empty-list" data-testid="vt-skills-empty">
                    {t('viewTemplates.skillsEmpty')}
                  </div>
                ) : (
                  <div className="vt-checklist" data-testid="vt-skills-list">
                    {filteredSkills.map((skill) => {
                      const checked = draft.skills.includes(skill.id)
                      return (
                        <label
                          key={skill.id}
                          className={`vt-check-card${checked ? ' is-checked' : ''}${formReadOnly ? ' is-disabled' : ''}`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={formReadOnly}
                            data-testid={`vt-skill-option-${skill.id}`}
                            onChange={() => toggleListValue('skills', skill.id)}
                          />
                          <span className="vt-check-copy">
                            <span className="vt-check-name">
                              <span>{skill.title}</span>
                              {skill.builtin ? <span className="vt-official-pill">{officialAuthor}</span> : null}
                            </span>
                            <span className="vt-check-desc">
                              {skill.description || skill.id}
                            </span>
                          </span>
                        </label>
                      )
                    })}
                  </div>
                )}
              </section>

              {/* System prompt Markdown editor */}
              <section className="vt-section">
                <div className="vt-section-head">
                  <span className="vt-section-title">{t('viewTemplates.sectionSystemPrompt')}</span>
                  <span className="vt-section-hint">
                    {t('viewTemplates.promptChars', { count: draft.systemPrompt.length })}
                  </span>
                </div>
                <span className="vt-section-hint">{t('viewTemplates.systemPromptHint')}</span>
                <textarea
                  className="vt-textarea"
                  data-testid="vt-field-system-prompt"
                  value={draft.systemPrompt}
                  placeholder={t('viewTemplates.systemPromptPlaceholder')}
                  disabled={formReadOnly}
                  onChange={(e) => setDraft({ ...draft, systemPrompt: e.target.value })}
                />
              </section>
            </>
          )}
        </main>
      </div>
    </div>
  )
})
