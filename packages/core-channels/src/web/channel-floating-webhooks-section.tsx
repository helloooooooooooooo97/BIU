import { useCallback, useEffect, useState } from 'react'
import {
  ArrowPathIcon,
  BoltIcon,
  CheckIcon,
  DocumentDuplicateIcon,
  PaperAirplaneIcon,
  PlusIcon,
} from '@heroicons/react/24/outline'
import { useLocale, useT } from '@biu/public-i18n/react'
import type { ChannelMemberView, ChannelWebhookView } from '../shared/channel-types.ts'
import {
  createWebhookAction,
  deleteWebhookAction,
  resolveWebhookFullUrl,
  rotateWebhookAction,
  testWebhookAction,
  toggleWebhookEnabledAction,
  updateWebhookAgentAction,
} from './channel-floating-manage-actions.ts'
import { loadChannelWebhooks } from './channel-store.ts'
import { CHANNELS_I18N_NS } from './locales/index.ts'

export function ChannelFloatingWebhooksSection({
  channelId,
  agentMembers,
  onError,
  onNotice,
}: {
  channelId: string
  agentMembers: ChannelMemberView[]
  onError: (msg: string) => void
  onNotice: (msg: string) => void
}) {
  const t = useT(CHANNELS_I18N_NS)
  const locale = useLocale()
  const [webhooks, setWebhooks] = useState<ChannelWebhookView[]>([])
  const [webhooksLoading, setWebhooksLoading] = useState(false)
  const [addWebhookOpen, setAddWebhookOpen] = useState(false)
  const [newWebhookName, setNewWebhookName] = useState('')
  const [newWebhookAgentId, setNewWebhookAgentId] = useState('')
  const [creatingWebhook, setCreatingWebhook] = useState(false)
  const [busyWebhookId, setBusyWebhookId] = useState<string | null>(null)
  const [copiedWebhookKey, setCopiedWebhookKey] = useState<string | null>(null)

  useEffect(() => {
    setWebhooks([])
    setAddWebhookOpen(false)
    setNewWebhookName('')
    setNewWebhookAgentId('')
    if (!channelId) return
    let cancelled = false
    setWebhooksLoading(true)
    void loadChannelWebhooks(channelId)
      .then((list) => {
        if (!cancelled) setWebhooks(list)
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setWebhooksLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [channelId])

  const copyWebhookText = useCallback((key: string, text: string) => {
    void navigator.clipboard?.writeText(text)
    setCopiedWebhookKey(key)
    window.setTimeout(() => {
      setCopiedWebhookKey((cur) => (cur === key ? null : cur))
    }, 1500)
  }, [])

  const handleCreateWebhook = () => {
    const cleanName = newWebhookName.trim()
    if (!channelId || !cleanName || creatingWebhook) return
    void createWebhookAction({
      channelId,
      name: cleanName,
      autoTriggerAgentId: newWebhookAgentId,
      onStart: () => {
        setCreatingWebhook(true)
        onError('')
      },
      onCreated: (created) => {
        setWebhooks((prev) => [created, ...prev])
        setNewWebhookName('')
        setNewWebhookAgentId('')
        setAddWebhookOpen(false)
        onNotice(t('webhooks.createdNotice', { name: created.name }))
      },
      onError,
      onFinish: () => setCreatingWebhook(false),
    })
  }

  const handleToggleWebhookEnabled = (wh: ChannelWebhookView) => {
    if (!channelId || busyWebhookId) return
    void toggleWebhookEnabledAction({
      channelId,
      webhook: wh,
      onStart: () => {
        setBusyWebhookId(wh.id)
        onError('')
      },
      onUpdated: (updated) => {
        setWebhooks((prev) => prev.map((item) => (item.id === wh.id ? updated : item)))
      },
      onError,
      onFinish: () => setBusyWebhookId(null),
    })
  }

  const handleUpdateWebhookAgent = (wh: ChannelWebhookView, agentId: string) => {
    if (!channelId || busyWebhookId) return
    void updateWebhookAgentAction({
      channelId,
      webhook: wh,
      agentId,
      onStart: () => {
        setBusyWebhookId(wh.id)
        onError('')
      },
      onUpdated: (updated) => {
        setWebhooks((prev) => prev.map((item) => (item.id === wh.id ? updated : item)))
      },
      onError,
      onFinish: () => setBusyWebhookId(null),
    })
  }

  const handleRotateWebhook = (wh: ChannelWebhookView) => {
    if (!channelId || busyWebhookId) return
    void rotateWebhookAction({
      channelId,
      webhook: wh,
      onStart: () => {
        setBusyWebhookId(wh.id)
        onError('')
      },
      onUpdated: (updated) => {
        setWebhooks((prev) => prev.map((item) => (item.id === wh.id ? updated : item)))
      },
      onNotice,
      onError,
      onFinish: () => setBusyWebhookId(null),
    })
  }

  const handleTestWebhook = (wh: ChannelWebhookView) => {
    if (!channelId || busyWebhookId) return
    void testWebhookAction({
      channelId,
      webhook: wh,
      onStart: () => {
        setBusyWebhookId(wh.id)
        onError('')
      },
      onNotice,
      onError,
      onFinish: () => setBusyWebhookId(null),
    })
  }

  const handleDeleteWebhook = (wh: ChannelWebhookView) => {
    if (!channelId || busyWebhookId) return
    void deleteWebhookAction({
      channelId,
      webhook: wh,
      onStart: () => {
        setBusyWebhookId(wh.id)
        onError('')
      },
      onDeleted: (webhookId) => {
        setWebhooks((prev) => prev.filter((item) => item.id !== webhookId))
      },
      onError,
      onFinish: () => setBusyWebhookId(null),
    })
  }

  return (
    <div className="space-y-1.5" data-testid="channel-webhooks-section">
      <div className="flex items-center justify-between px-1">
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-(--biu-color-text-subtle)">
          <BoltIcon className="size-3 text-amber-400" />
          <span>{t('webhooks.heading', { count: webhooks.length })}</span>
        </span>
        <button
          type="button"
          data-testid="channel-open-add-webhook"
          className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border-0 px-2 text-[11px] font-medium transition-colors ${
            addWebhookOpen
              ? 'bg-(--biu-color-bg-muted) text-(--biu-color-text)'
              : 'bg-transparent text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-popover-hover) hover:text-(--biu-color-text)'
          }`}
          onClick={() => setAddWebhookOpen((v) => !v)}
        >
          <PlusIcon className="size-3 shrink-0" />
          <span>{addWebhookOpen ? t('common.collapse') : t('webhooks.newBtn')}</span>
        </button>
      </div>

      {addWebhookOpen ? (
        <div
          className="space-y-2 rounded-[10px] bg-(--biu-color-bg-muted)/50 p-2.5"
          data-testid="channel-add-webhook-panel"
        >
          <input
            type="text"
            value={newWebhookName}
            onChange={(e) => setNewWebhookName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                handleCreateWebhook()
              }
            }}
            placeholder={t('webhooks.namePlaceholder')}
            data-testid="channel-webhook-name-input"
            className="h-7 w-full rounded-[7px] border-0 bg-(--biu-color-bg-popover) px-2 text-[11.5px] text-(--biu-color-text) outline-none placeholder:text-(--biu-color-text-subtle)"
          />
          {agentMembers.length > 0 ? (
            <label className="flex items-center justify-between gap-2 text-[11px] text-(--biu-color-text-subtle)">
              <span className="shrink-0">{t('webhooks.autoTriggerAgent')}</span>
              <select
                value={newWebhookAgentId}
                onChange={(e) => setNewWebhookAgentId(e.target.value)}
                data-testid="channel-webhook-agent-select"
                className="h-6 min-w-0 flex-1 rounded-[6px] border-0 bg-(--biu-color-bg-popover) px-1.5 text-[11px] text-(--biu-color-text) outline-none"
              >
                <option value="">{t('webhooks.autoTriggerNonePushOnly')}</option>
                {agentMembers.map((ag) => (
                  <option key={ag.memberId} value={ag.memberId}>
                    @{ag.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              className="h-6 cursor-pointer rounded-[6px] border-0 bg-transparent px-2 text-[11px] text-(--biu-color-text-muted) hover:text-(--biu-color-text)"
              onClick={() => setAddWebhookOpen(false)}
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              disabled={!newWebhookName.trim() || creatingWebhook}
              data-testid="channel-create-webhook-submit"
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[6px] border-0 bg-(--biu-color-text) px-2.5 text-[11px] font-medium text-(--biu-color-bg) transition-opacity hover:opacity-90 disabled:opacity-45"
              onClick={handleCreateWebhook}
            >
              <span>{creatingWebhook ? t('webhooks.creating') : t('webhooks.createSubmit')}</span>
            </button>
          </div>
        </div>
      ) : null}

      {webhooksLoading ? (
        <div className="px-1 text-[11px] text-(--biu-color-text-subtle)">{t('webhooks.loading')}</div>
      ) : webhooks.length === 0 ? (
        <div className="px-1 text-[11px] leading-relaxed text-(--biu-color-text-subtle)">
          {t('webhooks.emptyHint')}
        </div>
      ) : (
        <div className="space-y-1.5">
          {webhooks.map((wh) => {
            const fullUrl = resolveWebhookFullUrl(wh.url)
            const isBusy = busyWebhookId === wh.id
            const urlCopied = copiedWebhookKey === `url:${wh.id}`
            const curlCopied = copiedWebhookKey === `curl:${wh.id}`
            const curlTitle = t('webhooks.curlSampleTitle', { name: wh.name })
            const curlSnippet = fullUrl
              ? `curl -X POST '${fullUrl}' -H 'Content-Type: application/json' -d '{"title":"${curlTitle}","text":"Hello BIU!"}'`
              : ''
            return (
              <div
                key={wh.id}
                data-testid={`channel-webhook-row-${wh.id}`}
                className="space-y-1.5 rounded-[10px] bg-(--biu-color-bg-muted)/40 px-2.5 py-2"
              >
                <div className="flex items-center gap-1.5">
                  <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-amber-500/18 text-amber-400">
                    <BoltIcon className="size-2.5" />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-(--biu-color-text)">
                    {wh.name}
                  </span>
                  {wh.canManage ? (
                    <>
                      <button
                        type="button"
                        disabled={isBusy}
                        data-testid={`channel-webhook-toggle-${wh.id}`}
                        className={`h-5 cursor-pointer rounded-full border-0 px-1.5 text-[10px] font-medium transition-colors disabled:opacity-50 ${
                          wh.enabled
                            ? 'bg-emerald-500/15 text-emerald-400 hover:bg-emerald-500/25'
                            : 'bg-(--biu-color-bg-elevated) text-(--biu-color-text-subtle) hover:text-(--biu-color-text)'
                        }`}
                        onClick={() => handleToggleWebhookEnabled(wh)}
                      >
                        {wh.enabled ? t('webhooks.enabled') : t('webhooks.disabled')}
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        data-testid={`channel-webhook-delete-${wh.id}`}
                        className="cursor-pointer border-0 bg-transparent p-0 text-[10.5px] text-(--biu-color-danger) opacity-80 hover:opacity-100 disabled:opacity-40"
                        onClick={() => handleDeleteWebhook(wh)}
                      >
                        {t('common.delete')}
                      </button>
                    </>
                  ) : (
                    <span className="text-[10px] text-(--biu-color-text-subtle)">
                      {wh.enabled ? t('webhooks.enabled') : t('webhooks.disabled')}
                    </span>
                  )}
                </div>

                {wh.canManage && fullUrl ? (
                  <>
                    <div className="flex items-center gap-1 rounded-[7px] bg-(--biu-color-bg-popover)/80 px-2 py-1">
                      <code
                        className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-(--biu-color-text-muted)"
                        title={fullUrl}
                        data-testid={`channel-webhook-url-${wh.id}`}
                      >
                        {fullUrl}
                      </code>
                      <button
                        type="button"
                        data-testid={`channel-webhook-copy-${wh.id}`}
                        className="inline-flex h-5 shrink-0 cursor-pointer items-center gap-0.5 rounded border-0 bg-(--biu-color-bg-elevated) px-1.5 text-[10px] font-medium text-(--biu-color-text-muted) hover:text-(--biu-color-text)"
                        onClick={() => copyWebhookText(`url:${wh.id}`, fullUrl)}
                      >
                        {urlCopied ? <CheckIcon className="size-2.5 text-emerald-400" /> : <DocumentDuplicateIcon className="size-2.5" />}
                        <span>{urlCopied ? t('common.copied') : t('common.copy')}</span>
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={isBusy}
                        data-testid={`channel-webhook-curl-${wh.id}`}
                        className="inline-flex h-5 cursor-pointer items-center gap-1 rounded-[5px] border-0 bg-(--biu-color-bg-elevated) px-1.5 text-[10.5px] text-(--biu-color-text-muted) hover:text-(--biu-color-text) disabled:opacity-50"
                        onClick={() => copyWebhookText(`curl:${wh.id}`, curlSnippet)}
                      >
                        <span>{curlCopied ? t('webhooks.copiedCurl') : t('webhooks.copyCurl')}</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy || !wh.enabled}
                        data-testid={`channel-webhook-test-${wh.id}`}
                        className="inline-flex h-5 cursor-pointer items-center gap-1 rounded-[5px] border-0 bg-(--biu-color-bg-elevated) px-1.5 text-[10.5px] text-(--biu-color-text-muted) hover:text-(--biu-color-text) disabled:opacity-45"
                        onClick={() => handleTestWebhook(wh)}
                      >
                        <PaperAirplaneIcon className="size-2.5" />
                        <span>{t('webhooks.sendTest')}</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        data-testid={`channel-webhook-rotate-${wh.id}`}
                        className="inline-flex h-5 cursor-pointer items-center gap-1 rounded-[5px] border-0 bg-transparent px-1 text-[10.5px] text-(--biu-color-text-subtle) hover:text-(--biu-color-text) disabled:opacity-45"
                        onClick={() => handleRotateWebhook(wh)}
                      >
                        <ArrowPathIcon className="size-2.5" />
                        <span>{t('webhooks.rotateSecret')}</span>
                      </button>
                    </div>

                    {agentMembers.length > 0 ? (
                      <div className="flex items-center justify-between gap-2 pt-0.5 text-[10.5px] text-(--biu-color-text-subtle)">
                        <span className="shrink-0">{t('webhooks.autoTriggerShort')}</span>
                        <select
                          disabled={isBusy}
                          value={wh.autoTriggerAgentId ?? ''}
                          onChange={(e) => handleUpdateWebhookAgent(wh, e.target.value)}
                          data-testid={`channel-webhook-agent-${wh.id}`}
                          className="h-5 min-w-0 flex-1 rounded-[5px] border-0 bg-(--biu-color-bg-popover)/80 px-1.5 text-[10.5px] text-(--biu-color-text) outline-none disabled:opacity-50"
                        >
                          <option value="">{t('webhooks.autoTriggerNone')}</option>
                          {agentMembers.map((ag) => (
                            <option key={ag.memberId} value={ag.memberId}>
                              @{ag.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    ) : null}
                  </>
                ) : null}

                <div className="flex items-center justify-between text-[10px] text-(--biu-color-text-subtle)">
                  <span>{t('webhooks.createdBy', { name: wh.createdByName || t('common.member') })}</span>
                  <span>
                    {wh.lastUsedAt > 0
                      ? t('webhooks.lastUsed', {
                          time: new Date(wh.lastUsedAt).toLocaleTimeString(locale, {
                            hour: '2-digit',
                            minute: '2-digit',
                          }),
                        })
                      : t('webhooks.neverUsed')}
                  </span>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
