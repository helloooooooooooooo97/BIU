import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { CheckIcon, ChevronDownIcon, XMarkIcon } from '@heroicons/react/16/solid'
import { useI18n } from '@biu/public-i18n/react'
import {
  isPipelineNodeCompleted,
  localizeSessionMascotTitle,
  type PipelineHandoffMode,
} from '@biu/types/session'
import { apiFetch } from '@biu/web-client/api-client'
import { runWithFinally } from '@biu/web-client/async-utils'
import { getAgentStatusesSnapshot } from '@biu/web-client/agent-status'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { bindSessionView, useSessionViewValue, type SessionViewService } from '@biu/web-session-view'
import type { SlotProps } from '@biu/web-slots'
import { CHAT_I18N_NS } from './locales/index.ts'
import './pipeline-dag.css'

interface ModelOption {
  value: string
  label: string
  kind: 'default' | 'native' | 'acp'
  provider?: 'deepseek' | 'openai' | 'anthropic'
  model?: string
  acp?: { preset: string; command: string; args?: string[] }
}

interface ChatConfigDto {
  modelCatalog?: Array<{
    id: string
    label: string
    provider: 'deepseek' | 'openai' | 'anthropic'
    model: string
    endpointConfigured?: boolean
  }>
}

interface AcpPresetsDto {
  supported?: boolean
  presets?: Array<{
    id: string
    label: string
    command: string
    args?: string[]
    available?: boolean
  }>
}

async function submitHandoffCreate(input: {
  sourceAgentId: string
  projectPath?: string
  title: string
  prompt: string
  handoffMode: PipelineHandoffMode
  picked?: ModelOption
  startNow: boolean
  createError: (status: number) => string
  startError: (status: number) => string
}): Promise<{ ok: boolean; createdId?: string; error?: string; refreshOnly?: boolean }> {
  try {
    const body: Record<string, unknown> = {
      dependsOn: [input.sourceAgentId],
      handoffMode: input.handoffMode,
      ...(input.title.trim() ? { title: input.title.trim() } : {}),
      ...(input.prompt.trim() ? { pipelinePrompt: input.prompt.trim() } : {}),
      ...(input.projectPath ? { projectPath: input.projectPath, createProject: false } : {}),
    }
    if (input.picked?.kind === 'acp' && input.picked.acp) {
      body.runtime = 'acp'
      body.acp = input.picked.acp
    } else if (input.picked?.kind === 'native' && input.picked.provider && input.picked.model) {
      body.runtime = 'native'
      body.provider = input.picked.provider
      body.model = input.picked.model
    }

    const res = await apiFetch('/api/agents', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const created = (await res.json().catch(() => null)) as { id?: string; error?: string } | null
    if (!res.ok || !created?.id) {
      return { ok: false, error: created?.error || input.createError(res.status) }
    }

    if (input.startNow) {
      const startRes = await apiFetch(`/api/agents/${encodeURIComponent(created.id)}/handoff`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input.prompt.trim() ? { prompt: input.prompt.trim() } : {}),
      })
      if (!startRes.ok) {
        const errBody = (await startRes.json().catch(() => null)) as { error?: string } | null
        return {
          ok: false,
          createdId: created.id,
          refreshOnly: true,
          error: errBody?.error || input.startError(startRes.status),
        }
      }
    }
    return { ok: true, createdId: created.id }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export const HandoffCreateDialogHost = memo(function HandoffCreateDialogHost(props: SlotProps) {
  const { t, locale } = useI18n(CHAT_I18N_NS)
  const sessionView = props.sessionView as SessionViewService | undefined
  const sessionSource = sessionView ?? (props.useSessionView as ReturnType<typeof bindSessionView>)
  const sessions = useSessionViewValue(sessionSource, (state) => state.sessions)

  const [sourceAgentId, setSourceAgentId] = useState<string | null>(null)
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [handoffMode, setHandoffMode] = useState<PipelineHandoffMode>('manual')
  const [selectedModel, setSelectedModel] = useState('default')
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  const [startNow, setStartNow] = useState(false)
  const [modelOptions, setModelOptions] = useState<ModelOption[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const modelPickerRef = useRef<HTMLDivElement | null>(null)

  const sourceSession = useMemo(
    () => (sourceAgentId ? sessions.find((s) => s.id === sourceAgentId) : undefined),
    [sessions, sourceAgentId],
  )

  const sourceCompleted = useMemo(() => {
    if (!sourceAgentId) return false
    const snap = getAgentStatusesSnapshot().get(sourceAgentId)
    const state = snap?.state ?? sourceSession?.agentState?.state ?? 'idle'
    const reason =
      snap?.lastTurnEndReason ??
      sourceSession?.agentState?.lastTurnEndReason ??
      sourceSession?.lastTurnEndReason
    return isPipelineNodeCompleted({ state, lastTurnEndReason: reason })
  }, [sourceAgentId, sourceSession])

  useEffect(() => {
    return onAppEvent('biu:open-handoff-dialog', (detail) => {
      const srcId = detail?.sourceAgentId?.trim()
      if (!srcId) return
      setSourceAgentId(srcId)
      setTitle('')
      setPrompt('')
      setHandoffMode('manual')
      setSelectedModel('default')
      setModelMenuOpen(false)
      setError(null)
      const snap = getAgentStatusesSnapshot().get(srcId)
      const item = sessionView?.get().sessions.find((s) => s.id === srcId)
      const done = isPipelineNodeCompleted({
        state: snap?.state ?? item?.agentState?.state ?? 'idle',
        lastTurnEndReason: snap?.lastTurnEndReason ?? item?.agentState?.lastTurnEndReason ?? item?.lastTurnEndReason,
      })
      setStartNow(done)
    })
  }, [sessionView])

  useEffect(() => {
    if (!sourceAgentId) return
    let cancelled = false
    void Promise.all([
      apiFetch('/api/chat/config')
        .then((r) => (r.ok ? (r.json() as Promise<ChatConfigDto>) : null))
        .catch(() => null),
      apiFetch('/api/chat/acp/presets')
        .then((r) => (r.ok ? (r.json() as Promise<AcpPresetsDto>) : null))
        .catch(() => null),
    ]).then(([cfg, acpRes]) => {
      if (cancelled) return
      const opts: ModelOption[] = [
        { value: 'default', label: t('handoff.modelDefault'), kind: 'default' },
      ]
      for (const preset of acpRes?.presets ?? []) {
        if (!preset.available) continue
        opts.push({
          value: `acp:${preset.id}`,
          label: `${preset.label} (ACP)`,
          kind: 'acp',
          acp: {
            preset: preset.id,
            command: preset.command,
            ...(preset.args?.length ? { args: preset.args } : {}),
          },
        })
      }
      for (const item of cfg?.modelCatalog ?? []) {
        if (item.endpointConfigured === false) continue
        opts.push({
          value: `native:${item.provider}:${item.model}`,
          label: `${item.label} (${item.provider})`,
          kind: 'native',
          provider: item.provider,
          model: item.model,
        })
      }
      setModelOptions(opts)
    })
    return () => {
      cancelled = true
    }
  }, [sourceAgentId, t])

  useEffect(() => {
    if (!modelMenuOpen) return
    const handlePointerDown = (event: MouseEvent) => {
      const root = modelPickerRef.current
      if (root && event.target instanceof Node && !root.contains(event.target)) {
        setModelMenuOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setModelMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [modelMenuOpen])

  if (!sourceAgentId) return null

  const resolvedModelOptions: ModelOption[] = modelOptions.length
    ? modelOptions
    : [{ value: 'default', label: t('handoff.modelDefault'), kind: 'default' }]
  const activeModelOption =
    resolvedModelOptions.find((opt) => opt.value === selectedModel) ?? resolvedModelOptions[0]!

  const sourceTitle = sourceSession
    ? localizeSessionMascotTitle(sourceSession.title, sourceSession.mascot, locale) || sourceSession.title
    : sourceAgentId

  const close = () => {
    if (submitting) return
    setModelMenuOpen(false)
    setSourceAgentId(null)
  }

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (submitting || !sourceAgentId) return
    setSubmitting(true)
    setError(null)
    await runWithFinally(
      async () => {
        const res = await submitHandoffCreate({
          sourceAgentId,
          projectPath: sourceSession?.project?.path,
          title,
          prompt,
          handoffMode,
          picked: modelOptions.find((opt) => opt.value === selectedModel),
          startNow: startNow && sourceCompleted,
          createError: (status) => t('handoff.createFailed', { status }),
          startError: (status) => t('pipeline.startFailed', { status }),
        })
        if (!res.ok) {
          setError(res.error ?? t('handoff.createFailed', { status: 500 }))
          if (res.refreshOnly) await sessionView?.refreshSessions?.({ refresh: true })
          return
        }
        await sessionView?.refreshSessions?.({ refresh: true })
        const openRoot = sourceAgentId
        setSourceAgentId(null)
        emitAppEvent('biu:open-pipeline-tab', {
          rootAgentId: openRoot,
          title: sourceTitle,
        })
      },
      () => setSubmitting(false),
    )
  }

  return (
    <div
      className="biu-float-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t('handoff.dialogTitle')}
      data-testid="handoff-create-dialog"
      onClick={(event) => {
        if (event.target === event.currentTarget) close()
      }}
    >
      <form className="biu-float handoff-dialog" onSubmit={(event) => void handleSubmit(event)}>
        <div className="biu-float-head">
          <h3 className="biu-float-title">
            {t('handoff.dialogTitleWithSource', { source: sourceTitle })}
          </h3>
          <button
            type="button"
            className="biu-float-close"
            aria-label={t('config.close')}
            onClick={close}
          >
            <XMarkIcon className="size-4" aria-hidden />
          </button>
        </div>

        <div className="handoff-dialog-body">
          {error ? (
            <div className="pipeline-dag-error" role="alert" style={{ borderRadius: 6 }}>
              {error}
            </div>
          ) : null}

          <label className="handoff-field">
            <span className="handoff-field-label">{t('handoff.titleLabel')}</span>
            <input
              type="text"
              className="handoff-input"
              data-testid="handoff-title-input"
              value={title}
              placeholder={t('handoff.titlePlaceholder')}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>

          <div className="handoff-field">
            <span className="handoff-field-label" id="handoff-model-label">
              {t('handoff.modelLabel')}
            </span>
            <div className="handoff-select-wrap" ref={modelPickerRef}>
              <button
                type="button"
                role="combobox"
                aria-labelledby="handoff-model-label"
                aria-haspopup="listbox"
                aria-expanded={modelMenuOpen}
                className={`handoff-select-trigger${modelMenuOpen ? ' is-open' : ''}`}
                data-testid="handoff-model-select"
                onClick={() => setModelMenuOpen((open) => !open)}
              >
                <span className="handoff-select-value">{activeModelOption.label}</span>
                <ChevronDownIcon
                  className={`handoff-select-chevron${modelMenuOpen ? ' is-open' : ''}`}
                  aria-hidden
                />
              </button>
              {modelMenuOpen ? (
                <div
                  className="handoff-select-menu"
                  role="listbox"
                  aria-labelledby="handoff-model-label"
                  data-testid="handoff-model-menu"
                >
                  {resolvedModelOptions.map((opt) => {
                    const isSelected = opt.value === activeModelOption.value
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        className={`handoff-select-option${isSelected ? ' is-selected' : ''}`}
                        data-testid={`handoff-model-option-${opt.value}`}
                        onClick={() => {
                          setSelectedModel(opt.value)
                          setModelMenuOpen(false)
                        }}
                      >
                        <span className="handoff-select-option-label">{opt.label}</span>
                        {isSelected ? <CheckIcon className="handoff-select-check" aria-hidden /> : null}
                      </button>
                    )
                  })}
                </div>
              ) : null}
            </div>
          </div>

          <label className="handoff-field">
            <span className="handoff-field-label">{t('handoff.promptLabel')}</span>
            <textarea
              className="handoff-textarea"
              data-testid="handoff-prompt-input"
              value={prompt}
              placeholder={t('handoff.promptPlaceholder')}
              onChange={(event) => setPrompt(event.target.value)}
            />
          </label>

          <div className="handoff-field">
            <span className="handoff-field-label">{t('handoff.modeLabel')}</span>
            <div className="handoff-mode-group" role="radiogroup" aria-label={t('handoff.modeLabel')}>
              <button
                type="button"
                role="radio"
                aria-checked={handoffMode === 'manual'}
                className={`handoff-mode-option${handoffMode === 'manual' ? ' is-active' : ''}`}
                data-testid="handoff-mode-manual"
                onClick={() => setHandoffMode('manual')}
              >
                <span className="handoff-mode-option-title">{t('pipeline.mode.manual')}</span>
                <span className="handoff-mode-option-desc">{t('handoff.modeManualDesc')}</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={handoffMode === 'auto'}
                className={`handoff-mode-option${handoffMode === 'auto' ? ' is-active' : ''}`}
                data-testid="handoff-mode-auto"
                onClick={() => setHandoffMode('auto')}
              >
                <span className="handoff-mode-option-title">{t('pipeline.mode.auto')}</span>
                <span className="handoff-mode-option-desc">{t('handoff.modeAutoDesc')}</span>
              </button>
            </div>
          </div>

          {sourceCompleted ? (
            <label className="handoff-check-row">
              <input
                type="checkbox"
                checked={startNow}
                data-testid="handoff-start-now"
                onChange={(event) => setStartNow(event.target.checked)}
              />
              <span>{t('handoff.startNowLabel')}</span>
            </label>
          ) : null}
        </div>

        <div className="handoff-dialog-foot">
          <button type="button" className="pipeline-dag-btn" disabled={submitting} onClick={close}>
            {t('config.cancel')}
          </button>
          <button
            type="submit"
            className="pipeline-dag-btn is-primary"
            data-testid="handoff-submit-btn"
            disabled={submitting}
          >
            {submitting
              ? t('handoff.creating')
              : startNow && sourceCompleted
                ? t('handoff.createAndStart')
                : t('handoff.create')}
          </button>
        </div>
      </form>
    </div>
  )
})
