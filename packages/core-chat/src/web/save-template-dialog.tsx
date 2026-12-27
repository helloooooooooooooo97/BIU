import './chat-dock.css'
import { memo, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { XMarkIcon } from '@heroicons/react/16/solid'
import { overlayPortalRoot } from '@biu/biu-ui'
import { formatAcpCommandLine, type SessionAcpConfig, type SessionRuntime } from '@biu/types/session'
import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent } from '@biu/web-client/app-events'
import { runWithFinally } from '@biu/web-client/async-utils'
import { useT } from '@biu/public-i18n/react'
import { CHAT_I18N_NS, tChat } from './locales/index.ts'
import { agentTemplateToViewTemplate, type AgentTemplateProvider, type AgentTemplateRuntime } from '../shared/builtin-agent-templates.ts'
import {
  DEFAULT_AGENTS_COLLECTION_PATH,
  DEFAULT_AGENTS_VIEW_ID,
  canEditViewTemplates,
  createNewCustomTemplateId,
  fetchCollectionViews,
  pickTargetView,
  saveViewRecordTemplates,
  type ViewSummary,
} from './view-templates-api.ts'

export type TemplateBaseMode = 'minimal' | 'file' | 'plan' | 'standard'

interface EffectiveSnapshot {
  title?: string
  baseMode: TemplateBaseMode
  systemPrompt: string
  tools: string[]
  extraTools: string[]
  skills: string[]
  runtime?: SessionRuntime
  provider?: string
  model?: string
  acpCommand?: string
  acpModel?: string
  acpConfigOptions?: string
}

interface InspectorSnapshotResponse {
  title?: string | null
  agentMode?: string
  extraTools?: unknown
  skills?: unknown
  toolsWhitelist?: unknown
  defaults?: {
    provider?: string
    model?: string
    systemPrompt?: string
    agentMode?: string
  } | null
  config?: {
    title?: string
    runtime?: SessionRuntime
    provider?: string
    model?: string
    systemPrompt?: string
    agentMode?: string
    extraTools?: unknown
    skills?: unknown
    tools?: unknown
    acp?: SessionAcpConfig
  } | null
  effective?: {
    runtime?: SessionRuntime
    provider?: string
    model?: string
    systemPrompt?: string
    agentMode?: string
    extraTools?: unknown
    skills?: unknown
    tools?: unknown
    acp?: SessionAcpConfig
  } | null
}

interface ChatConfigFallbackResponse {
  agentMode?: string
  provider?: string
  model?: string
}

export interface SaveTemplateDialogProps {
  open: boolean
  agentId: string | null
  defaultTitle?: string
  targetView?: Pick<ViewSummary, 'id' | 'name' | 'collectionPath' | 'locked' | 'viewRole'> | null
  onClose: () => void
  onSaved?: (created: { id: string; title: string; baseMode: TemplateBaseMode; viewId: string }) => void
}

function parseTemplateBaseMode(value: unknown): TemplateBaseMode {
  if (value === 'minimal' || value === 'file' || value === 'plan') return value
  return 'standard'
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.map((item) => String(item ?? '').trim()).filter(Boolean))]
}

async function fetchEffectiveSnapshot(agentId: string | null): Promise<EffectiveSnapshot> {
  if (agentId) {
    try {
      const res = await apiFetch(`/api/agents/${encodeURIComponent(agentId)}/inspector`)
      if (res.ok) {
        const body = (await res.json()) as InspectorSnapshotResponse
        const eff = body.effective ?? undefined
        const cfg = body.config ?? undefined
        const defs = body.defaults ?? undefined
        const acp = eff?.acp ?? cfg?.acp
        const acpCommand = formatAcpCommandLine(acp) || undefined
        const acpModel = typeof acp?.model === 'string' && acp.model.trim() ? acp.model.trim() : undefined
        const acpConfigOptions =
          acp?.configOptions && Object.keys(acp.configOptions).length > 0
            ? JSON.stringify(acp.configOptions)
            : undefined
        const runtime = eff?.runtime ?? cfg?.runtime
        const provider = eff?.provider ?? cfg?.provider ?? defs?.provider
        const model = eff?.model ?? cfg?.model ?? defs?.model
        const systemPrompt =
          typeof eff?.systemPrompt === 'string'
            ? eff.systemPrompt
            : typeof cfg?.systemPrompt === 'string'
              ? cfg.systemPrompt
              : typeof defs?.systemPrompt === 'string'
                ? defs.systemPrompt
                : ''
        return {
          title: (typeof cfg?.title === 'string' && cfg.title.trim()) || (typeof body.title === 'string' && body.title.trim()) || undefined,
          baseMode: parseTemplateBaseMode(eff?.agentMode ?? cfg?.agentMode ?? body.agentMode ?? defs?.agentMode),
          systemPrompt,
          tools: toStringArray(body.toolsWhitelist ?? eff?.tools ?? cfg?.tools),
          extraTools: toStringArray(eff?.extraTools ?? cfg?.extraTools ?? body.extraTools),
          skills: toStringArray(body.skills ?? eff?.skills ?? cfg?.skills),
          ...(runtime ? { runtime } : {}),
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
          ...(acpCommand ? { acpCommand } : {}),
          ...(acpModel ? { acpModel } : {}),
          ...(acpConfigOptions ? { acpConfigOptions } : {}),
        }
      }
    } catch {
      /* fallback to chat config */
    }
  }

  try {
    const res = await apiFetch('/api/chat/config')
    if (res.ok) {
      const cfg = (await res.json()) as ChatConfigFallbackResponse
      return {
        baseMode: parseTemplateBaseMode(cfg.agentMode),
        systemPrompt: '',
        tools: [],
        extraTools: [],
        skills: [],
        ...(cfg.provider || cfg.model ? { runtime: 'native' as const } : {}),
        ...(cfg.provider ? { provider: cfg.provider } : {}),
        ...(cfg.model ? { model: cfg.model } : {}),
      }
    }
  } catch {
    /* ignore */
  }

  return {
    baseMode: 'standard',
    systemPrompt: '',
    tools: [],
    extraTools: [],
    skills: [],
  }
}

const DEFAULT_SNAPSHOT: EffectiveSnapshot = {
  baseMode: 'standard',
  systemPrompt: '',
  tools: [],
  extraTools: [],
  skills: [],
}

export const SaveTemplateDialog = memo(function SaveTemplateDialog({
  open,
  agentId,
  defaultTitle,
  targetView,
  onClose,
  onSaved,
}: SaveTemplateDialogProps) {
  const t = useT(CHAT_I18N_NS)
  const headingId = useId()
  const [title, setTitle] = useState('')
  const [emoji, setEmoji] = useState('')
  const [description, setDescription] = useState('')
  const [includeEngine, setIncludeEngine] = useState(false)
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [snapshot, setSnapshot] = useState<EffectiveSnapshot>(DEFAULT_SNAPSHOT)
  const titleEditedRef = useRef(false)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    titleEditedRef.current = false
    const initialTitle = defaultTitle?.trim() || tChat('saveTemplate.defaultName')
    setTitle(initialTitle)
    setEmoji('')
    setDescription('')
    setIncludeEngine(false)
    setError('')
    setLoading(true)
    setSnapshot(DEFAULT_SNAPSHOT)

    void fetchEffectiveSnapshot(agentId).then((snap) => {
      if (cancelled) return
      setSnapshot(snap)
      if (!titleEditedRef.current && snap.title) {
        setTitle(snap.title)
      }
      setLoading(false)
    })

    return () => {
      cancelled = true
    }
  }, [open, agentId, defaultTitle])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !submitting) {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, submitting, onClose])

  if (!open) return null

  const baseModeLabel =
    snapshot.baseMode === 'minimal'
      ? t('agentMode.minimal')
      : snapshot.baseMode === 'file'
        ? t('agentMode.file')
        : snapshot.baseMode === 'plan'
          ? t('agentMode.plan')
          : t('agentMode.standard')

  const engineSummary =
    snapshot.runtime === 'acp'
      ? [snapshot.acpCommand || 'ACP', snapshot.acpModel].filter(Boolean).join(' · ')
      : [snapshot.provider, snapshot.model].filter(Boolean).join(' / ') || (snapshot.runtime ?? '')

  async function handleSave(openDetails: boolean) {
    if (submitting) return
    const cleanTitle = title.trim()
    if (!cleanTitle) {
      setError(t('saveTemplate.errNameRequired'))
      return
    }
    setSubmitting(true)
    setError('')
    await runWithFinally(
      async () => {
        const cleanEmoji = emoji.trim()
        const cleanDesc = description.trim()
        const collectionPath = targetView?.collectionPath || DEFAULT_AGENTS_COLLECTION_PATH
        const preferredViewId = targetView?.id || DEFAULT_AGENTS_VIEW_ID
        try {
          const views = await fetchCollectionViews(collectionPath)
          const resolvedView = views ? pickTargetView(views, collectionPath, preferredViewId) : null
          const viewId = resolvedView?.id ?? preferredViewId
          const viewName = resolvedView?.name ?? targetView?.name ?? viewId
          if (resolvedView && !canEditViewTemplates(resolvedView)) {
            setError(t('saveTemplate.errViewReadOnly'))
            return
          }
          const now = Date.now()
          const createdId = createNewCustomTemplateId()
          const runtime: AgentTemplateRuntime =
            includeEngine && (snapshot.runtime === 'native' || snapshot.runtime === 'acp')
              ? snapshot.runtime
              : ''
          const provider: AgentTemplateProvider =
            includeEngine &&
            (snapshot.provider === 'deepseek' || snapshot.provider === 'openai' || snapshot.provider === 'anthropic')
              ? snapshot.provider
              : ''
          const newViewTemplate = agentTemplateToViewTemplate({
            id: createdId,
            title: cleanTitle,
            emoji: cleanEmoji,
            description: cleanDesc,
            builtin: false,
            baseMode: snapshot.baseMode,
            tools: snapshot.tools,
            extraTools: snapshot.extraTools,
            skills: snapshot.skills,
            runtime,
            provider,
            model: includeEngine ? (snapshot.model ?? '') : '',
            acpCommand: includeEngine ? (snapshot.acpCommand ?? '') : '',
            acpModel: includeEngine ? (snapshot.acpModel ?? '') : '',
            acpConfigOptions: includeEngine ? (snapshot.acpConfigOptions ?? '') : '',
            systemPrompt: snapshot.systemPrompt,
            createdAt: now,
            updatedAt: now,
          })
          const existingTemplates = resolvedView?.recordTemplates ?? []
          const saved = await saveViewRecordTemplates(collectionPath, viewId, [
            ...existingTemplates,
            newViewTemplate,
          ])
          if (!saved.ok) {
            setError(saved.error || t('saveTemplate.errCreateFailed', { status: saved.status }))
            return
          }
          onSaved?.({ id: createdId, title: cleanTitle, baseMode: snapshot.baseMode, viewId })
          onClose()
          if (openDetails) {
            emitAppEvent('biu:open-view-templates', {
              collectionPath,
              viewId,
              viewName,
              templateId: createdId,
            })
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        }
      },
      () => setSubmitting(false),
    )
  }

  const content = (
    <div
      className="biu-float-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby={headingId}
      data-testid="save-template-dialog"
      onClick={(event) => {
        if (event.target === event.currentTarget && !submitting) onClose()
      }}
    >
      <form
        className="biu-float tpl-save-dialog"
        onSubmit={(event) => {
          event.preventDefault()
          void handleSave(false)
        }}
      >
        <div className="biu-float-head">
          <div className="tpl-save-head-copy">
            <h3 id={headingId} className="biu-float-title">
              {t('saveTemplate.title')}
            </h3>
            <p className="tpl-save-subtitle">
              {targetView?.name
                ? t('saveTemplate.targetViewHint', { view: targetView.name })
                : t('saveTemplate.subtitle')}
            </p>
          </div>
          <button
            type="button"
            className="biu-float-close"
            aria-label={t('config.close')}
            disabled={submitting}
            onClick={onClose}
          >
            <XMarkIcon className="size-4" aria-hidden />
          </button>
        </div>

        <div className="tpl-save-body">
          {error ? (
            <div className="tpl-save-error" role="alert" data-testid="save-template-error">
              {error}
            </div>
          ) : null}

          <div className="tpl-save-row">
            <label className="tpl-save-field tpl-save-emoji-field">
              <span className="tpl-save-label">{t('saveTemplate.emojiLabel')}</span>
              <input
                type="text"
                className="tpl-save-input is-emoji"
                data-testid="save-template-emoji"
                value={emoji}
                placeholder="✨"
                maxLength={8}
                disabled={submitting}
                onChange={(event) => setEmoji(event.target.value)}
              />
            </label>
            <label className="tpl-save-field">
              <span className="tpl-save-label">{t('saveTemplate.nameLabel')}</span>
              <input
                type="text"
                className="tpl-save-input"
                data-testid="save-template-name"
                value={title}
                placeholder={t('saveTemplate.namePlaceholder')}
                disabled={submitting}
                autoFocus
                onChange={(event) => {
                  titleEditedRef.current = true
                  setTitle(event.target.value)
                }}
              />
            </label>
          </div>

          <label className="tpl-save-field">
            <span className="tpl-save-label">{t('saveTemplate.descLabel')}</span>
            <input
              type="text"
              className="tpl-save-input"
              data-testid="save-template-description"
              value={description}
              placeholder={t('saveTemplate.descPlaceholder')}
              disabled={submitting}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>

          <label className="tpl-save-check">
            <input
              type="checkbox"
              checked={includeEngine}
              disabled={submitting}
              data-testid="save-template-include-engine"
              onChange={(event) => setIncludeEngine(event.target.checked)}
            />
            <span className="tpl-save-check-copy">
              <span className="tpl-save-check-title">{t('saveTemplate.includeEngine')}</span>
              <span className="tpl-save-check-hint">{t('saveTemplate.includeEngineHint')}</span>
            </span>
          </label>

          <div className="tpl-save-preview" data-testid="save-template-preview">
            <div className="tpl-save-preview-head">{t('saveTemplate.previewLabel')}</div>
            {loading ? (
              <div className="tpl-save-check-hint">{t('saveTemplate.loading')}</div>
            ) : (
              <div className="tpl-save-preview-grid">
                <div className="tpl-save-preview-item">
                  <span className="tpl-save-preview-key">{t('saveTemplate.previewBaseMode')}</span>
                  <span className="tpl-save-preview-val">{baseModeLabel}</span>
                </div>
                <div className="tpl-save-preview-item">
                  <span className="tpl-save-preview-key">{t('saveTemplate.previewTools')}</span>
                  <span className="tpl-save-preview-val">
                    {snapshot.tools.length > 0
                      ? t('saveTemplate.previewToolsCount', { count: snapshot.tools.length })
                      : t('saveTemplate.previewToolsAll')}
                  </span>
                </div>
                {snapshot.extraTools.length > 0 ? (
                  <div className="tpl-save-preview-item">
                    <span className="tpl-save-preview-key">{t('saveTemplate.previewExtraTools')}</span>
                    <span className="tpl-save-preview-val">
                      {t('saveTemplate.previewToolsCount', { count: snapshot.extraTools.length })}
                    </span>
                  </div>
                ) : null}
                <div className="tpl-save-preview-item">
                  <span className="tpl-save-preview-key">{t('saveTemplate.previewSkills')}</span>
                  <span className="tpl-save-preview-val">
                    {snapshot.skills.length > 0
                      ? t('saveTemplate.previewSkillsCount', { count: snapshot.skills.length })
                      : t('saveTemplate.previewSkillsAll')}
                  </span>
                </div>
                <div className="tpl-save-preview-item">
                  <span className="tpl-save-preview-key">{t('saveTemplate.previewPrompt')}</span>
                  <span className="tpl-save-preview-val">
                    {snapshot.systemPrompt.trim().length > 0
                      ? t('saveTemplate.previewPromptChars', { count: snapshot.systemPrompt.trim().length })
                      : t('saveTemplate.previewPromptDefault')}
                  </span>
                </div>
                {includeEngine && engineSummary ? (
                  <div className="tpl-save-preview-item is-wide">
                    <span className="tpl-save-preview-key">{t('saveTemplate.previewEngine')}</span>
                    <span className="tpl-save-preview-val" title={engineSummary}>
                      {engineSummary}
                    </span>
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </div>

        <div className="tpl-save-foot">
          <button
            type="button"
            className="tpl-save-btn"
            disabled={submitting}
            data-testid="save-template-cancel"
            onClick={onClose}
          >
            {t('config.cancel')}
          </button>
          <button
            type="button"
            className="tpl-save-btn is-secondary"
            disabled={submitting || loading}
            data-testid="save-template-save-and-open"
            onClick={() => void handleSave(true)}
          >
            {t('saveTemplate.saveAndOpen')}
          </button>
          <button
            type="submit"
            className="tpl-save-btn is-primary"
            disabled={submitting || loading}
            data-testid="save-template-submit"
          >
            {submitting ? t('saveTemplate.saving') : t('saveTemplate.save')}
          </button>
        </div>
      </form>
    </div>
  )

  if (typeof document === 'undefined') return content
  return createPortal(content, overlayPortalRoot() ?? document.body)
})
