import { apiFetch } from '@biu/web-client/api-client'
import { memo, useEffect, useRef, useState } from 'react'
import { SparklesIcon } from '@heroicons/react/16/solid'
import { useI18n, useT } from '@biu/public-i18n/react'
import { localizeSessionMascotTitle } from '@biu/types/session'
import { bindSessionView, useSessionViewValue, type SessionViewService } from '@biu/web-session-view'
import './locales/index.ts'
import { ShareButton } from './data-bridge.ts'

async function requestModelSessionRename(
  sessionId: string,
  sessionView: SessionViewService,
  onNamed: (next: string) => void,
  onSettled: () => void,
) {
  try {
    const res = await apiFetch('/api/db/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: `/agents/${sessionId}`, action: 'rename' }),
    })
    const body = (await res.json().catch(() => ({}))) as { title?: string; error?: string }
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
    const next = String(body.title ?? '').trim()
    if (next) {
      onNamed(next)
      await sessionView.setSessionTitle(sessionId, next)
    } else {
      await sessionView.refreshSessions({ refresh: true })
    }
  } catch {
    await sessionView.refreshSessions({ refresh: true }).catch(() => undefined)
  } finally {
    onSettled()
  }
}

export const ChatSessionTitle = memo(function ChatSessionTitle({
  useSessionView,
  sessionView,
}: {
  useSessionView: ReturnType<typeof bindSessionView>
  sessionView: SessionViewService
}) {
  const { t, locale } = useI18n('shell')
  const sessionSource = sessionView ?? useSessionView
  const sessionId = useSessionViewValue(sessionSource, (state) => state.sessionId)
  const activeSession = useSessionViewValue(sessionSource, (state) => {
    const id = state.sessionId
    if (!id) return undefined
    return state.sessions.find((item) => item.id === id)
  })
  const title = activeSession
    ? localizeSessionMascotTitle(activeSession.title, activeSession.mascot, locale) || activeSession.title || ''
    : ''
  const [draft, setDraft] = useState(title)
  const [editing, setEditing] = useState(false)
  const [naming, setNaming] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!editing) setDraft(title)
  }, [sessionId, title, editing])

  function commit() {
    if (!sessionId) return
    setEditing(false)
    const next = draft.trim()
    if (next === title.trim()) {
      setDraft(title)
      return
    }
    void sessionView.setSessionTitle(sessionId, next).catch(() => {
      setDraft(title)
    })
  }

  async function nameWithModel() {
    if (!sessionId || naming) return
    setNaming(true)
    await requestModelSessionRename(
      sessionId,
      sessionView,
      (next) => {
        setDraft(next)
        setEditing(false)
      },
      () => setNaming(false),
    )
  }

  if (!sessionId) return null

  const unnamed = t('sessionTitle.unnamed')
  return (
    <div className="chat-view-session-title-wrap">
      <button
        type="button"
        className="chat-view-session-title-magic"
        aria-label={t('sessionTitle.nameAria')}
        title={t('sessionTitle.nameTitle')}
        disabled={naming}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => void nameWithModel()}
      >
        <SparklesIcon aria-hidden className="size-[14px]" />
      </button>
      <input
        ref={inputRef}
        className={`chat-view-session-title${editing ? ' is-editing' : ''}`}
        value={draft}
        placeholder={unnamed}
        aria-label={t('sessionTitle.label')}
        data-testid="chat-session-title"
        title={title || t('sessionTitle.label')}
        disabled={naming}
        size={Math.max(4, (editing ? draft : title || unnamed).length)}
        onFocus={() => {
          setEditing(true)
          requestAnimationFrame(() => inputRef.current?.select())
        }}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            setDraft(title)
            setEditing(false)
            inputRef.current?.blur()
            return
          }
          if (event.key !== 'Enter') return
          event.preventDefault()
          inputRef.current?.blur()
        }}
      />
    </div>
  )
})

export const ChatSessionShare = memo(function ChatSessionShare({
  useSessionView,
  localOnly,
}: {
  useSessionView: ReturnType<typeof bindSessionView>
  localOnly: boolean
}) {
  const t = useT('shell')
  const sessionId = useSessionViewValue(useSessionView, (state) => state.sessionId)
  const title = useSessionViewValue(useSessionView, (state) => {
    const id = state.sessionId
    if (!id) return ''
    return state.sessions.find((item) => item.id === id)?.title ?? ''
  })
  if (!sessionId) return null
  return (
    <ShareButton
      localOnly={localOnly}
      target={{
        kind: 'record',
        collection: '/agents',
        recordId: sessionId,
        title: title.trim() || t('sessionTitle.unnamed'),
      }}
    />
  )
})
