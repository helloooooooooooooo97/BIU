import { memo, useSyncExternalStore } from 'react'
import { useT } from '@biu/public-i18n/react'
import {
  getChatOutlineFilter,
  setChatOutlineFilter,
  subscribeChatOutline,
  type ChatOutlineFilter,
} from './chat-outline.ts'
import { SESSION_VIEW_I18N_NS, ensureSessionViewLocales } from './locales/index.ts'

ensureSessionViewLocales()

export const ChatOutlineFilterFields = memo(function ChatOutlineFilterFields() {
  const t = useT(SESSION_VIEW_I18N_NS)
  const filter = useSyncExternalStore(subscribeChatOutline, getChatOutlineFilter, (): ChatOutlineFilter => 'user')
  return (
    <div className="scfg-row" data-testid="chat-outline-filter">
      <div className="scfg-row-copy">
        <span className="scfg-label">{t('outline.label')}</span>
        <span className="scfg-hint">{t('outline.hint')}</span>
      </div>
      <div className="settings-cloud-tabs" role="radiogroup" aria-label={t('outline.label')}>
        <button
          type="button"
          role="radio"
          aria-checked={filter === 'user'}
          className={`settings-cloud-tab${filter === 'user' ? ' is-active' : ''}`}
          onClick={() => setChatOutlineFilter('user')}
        >
          {t('outline.filterUser')}
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={filter === 'all'}
          className={`settings-cloud-tab${filter === 'all' ? ' is-active' : ''}`}
          onClick={() => setChatOutlineFilter('all')}
        >
          {t('outline.filterAll')}
        </button>
      </div>
    </div>
  )
})
