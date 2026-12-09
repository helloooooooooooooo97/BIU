import { memo, useEffect, useMemo } from 'react'
import {
  CheckCircleIcon,
  ShieldCheckIcon,
  StopCircleIcon,
  WrenchScrewdriverIcon,
  XCircleIcon,
} from '@heroicons/react/16/solid'
import { useT } from '@biu/public-i18n/react'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import {
  cancelChannelRun,
  decideChannelApproval,
  loadChannelRun,
  useChannelStore,
} from './channel-store.ts'
import { CHANNELS_I18N_NS } from './locales/index.ts'

const ROLE_BADGE_KEY: Record<'owner' | 'invoker' | 'member', string> = {
  owner: 'inspector.roleOwner',
  invoker: 'inspector.roleInvoker',
  member: 'inspector.roleMember',
}

export interface ChannelRunInspectorProps {
  channelId?: string
  runId?: string
}

export const ChannelRunInspector = memo(function ChannelRunInspector(props: ChannelRunInspectorProps) {
  const t = useT(CHANNELS_I18N_NS)
  const storeInspected = useChannelStore((s) => s.inspected)
  const targetChannelId = props.channelId || storeInspected?.channelId || ''
  const targetRunId = props.runId || storeInspected?.runId || ''
  const run = useChannelStore((s) => (targetRunId ? s.runs[targetRunId] : undefined))

  useEffect(() => {
    if (!targetChannelId || !targetRunId) return
    void loadChannelRun(targetChannelId, targetRunId)
  }, [targetChannelId, targetRunId])

  const mergedStream = useMemo(() => {
    if (!run) return { thinking: '', text: '' }
    let thinking = ''
    let text = ''
    for (const ev of run.events) {
      if (ev.kind === 'thinking' && ev.text) thinking += ev.text
      else if (ev.kind === 'delta' && ev.text) text += ev.text
    }
    return { thinking, text }
  }, [run])

  if (!targetChannelId || !targetRunId) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-[13px] text-(--biu-color-text-subtle)" data-testid="channel-run-inspector-empty">
        {t('inspector.empty')}
      </div>
    )
  }

  if (!run) {
    return (
      <div className="p-4 text-[13px] text-(--biu-color-text-subtle)" data-testid="channel-run-inspector-loading">
        {t('inspector.loading')}
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3 text-[13px]" data-testid="channel-run-inspector">
      <div className="flex items-center gap-2.5 rounded-[var(--biu-radius-lg)] bg-(--biu-color-bg-subtle) p-3">
        <SidebarMascot
          size={26}
          sessionId={run.agentId}
          identity={resolveSessionMascot(run.agentId, run.agentMascot)}
          busy={run.status === 'running' || run.status === 'queued'}
          animate={false}
          title=""
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate font-semibold text-(--biu-color-text)">{run.agentName}</span>
            <span className="shrink-0 whitespace-nowrap rounded bg-(--biu-color-bg-muted) px-1.5 py-0.5 text-[10.5px] text-(--biu-color-text-muted)">
              {t(ROLE_BADGE_KEY[run.viewerRole])}
            </span>
          </div>
          <div className="mt-0.5 truncate text-[11.5px] text-(--biu-color-text-subtle)">
            {t('inspector.metaLine', {
              invoker: run.invokerName,
              owner: run.agentOwnerName,
              status: run.status,
            })}
          </div>
        </div>
        {run.canCancel ? (
          <button
            type="button"
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border-0 bg-(--biu-color-wash-rose) px-2 py-1 text-[11.5px] text-(--biu-color-danger) hover:opacity-90"
            onClick={() => void cancelChannelRun(run.channelId, run.id)}
          >
            <StopCircleIcon className="size-3.5" />
            {t('inspector.stop')}
          </button>
        ) : null}
      </div>

      {mergedStream.thinking ? (
        <details open className="rounded-[var(--biu-radius-lg)] bg-(--biu-color-bg-subtle) p-3">
          <summary className="cursor-pointer select-none text-[11.5px] font-medium text-(--biu-color-text-subtle)">
            {t('inspector.thinking')}
          </summary>
          <pre className="mt-2 whitespace-pre-wrap font-sans text-[12px] leading-relaxed text-(--biu-color-text-muted)">
            {mergedStream.thinking}
          </pre>
        </details>
      ) : null}

      {mergedStream.text ? (
        <div className="rounded-[var(--biu-radius-lg)] bg-(--biu-color-bg-subtle) p-3">
          <div className="mb-1.5 text-[11.5px] font-medium text-(--biu-color-text-subtle)">{t('inspector.liveOutput')}</div>
          <pre className="whitespace-pre-wrap font-sans text-[12.5px] leading-relaxed text-(--biu-color-text)">
            {mergedStream.text}
          </pre>
        </div>
      ) : null}

      <div className="space-y-1.5">
        {run.events
          .filter((ev) => ev.kind !== 'delta' && ev.kind !== 'thinking')
          .map((ev, idx) => (
            <div
              key={`${ev.ts}-${idx}`}
              className="rounded-[var(--biu-radius-md)] bg-(--biu-color-bg-subtle) px-3 py-2 text-[12px]"
            >
              {ev.kind === 'tool_call' ? (
                <details>
                  <summary className="flex cursor-pointer items-center gap-1.5 font-medium text-(--biu-color-text)">
                    <WrenchScrewdriverIcon className="size-3.5 shrink-0 opacity-75" />
                    <span className="truncate font-mono">{ev.toolName}</span>
                  </summary>
                  {ev.args ? (
                    <pre className="mt-2 max-h-36 overflow-auto rounded bg-(--biu-color-bg-code) p-2 font-mono text-[11px] text-(--biu-color-text-muted)">
                      {JSON.stringify(ev.args, null, 2)}
                    </pre>
                  ) : null}
                </details>
              ) : ev.kind === 'tool_result' ? (
                <details>
                  <summary className="flex cursor-pointer items-center gap-1.5 font-medium text-(--biu-color-text)">
                    {ev.ok ? (
                      <CheckCircleIcon className="size-3.5 shrink-0 text-emerald-500" />
                    ) : (
                      <XCircleIcon className="size-3.5 shrink-0 text-(--biu-color-danger)" />
                    )}
                    <span className="truncate font-mono">{ev.toolName}</span>
                  </summary>
                  {ev.detail ? (
                    <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-(--biu-color-bg-code) p-2 font-mono text-[11px] text-(--biu-color-text-muted)">
                      {ev.detail}
                    </pre>
                  ) : null}
                </details>
              ) : ev.kind === 'approval' ? (
                <div className="flex flex-wrap items-center gap-2">
                  <ShieldCheckIcon className="size-4 shrink-0 text-amber-400" />
                  <span>{ev.text}</span>
                  {run.viewerRole === 'owner' && ev.approvalId && run.status === 'waiting_approval' ? (
                    <div className="ml-auto flex gap-1.5">
                      <button
                        type="button"
                        className="cursor-pointer rounded border-0 bg-emerald-600 px-2 py-0.5 text-[11px] text-white"
                        onClick={() => void decideChannelApproval(ev.approvalId!, true)}
                      >
                        {t('inspector.approve')}
                      </button>
                      <button
                        type="button"
                        className="cursor-pointer rounded border-0 bg-(--biu-color-bg-muted) px-2 py-0.5 text-[11px] text-(--biu-color-text)"
                        onClick={() => void decideChannelApproval(ev.approvalId!, false)}
                      >
                        {t('message.deny')}
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="text-(--biu-color-text-muted)">{ev.text || ev.kind}</div>
              )}
            </div>
          ))}
      </div>

      {run.error ? (
        <div className="rounded-[var(--biu-radius-md)] bg-(--biu-color-wash-rose) px-3 py-2 text-[12px] text-(--biu-color-danger)">
          {run.error}
        </div>
      ) : null}
    </div>
  )
})
