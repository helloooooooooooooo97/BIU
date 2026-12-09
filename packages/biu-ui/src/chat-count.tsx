import { useT } from '@biu/public-i18n/react'
import { BIU_UI_I18N_NS, ensureBiuUiLocales } from './locales/index.ts'

ensureBiuUiLocales()

export function ChatCount({
  count,
  title,
  className,
}: {
  count: number | undefined
  title?: string
  className?: string
}) {
  const t = useT(BIU_UI_I18N_NS)
  if (count == null) return null
  return (
    <span className={`sidebar-chat-count${className ? ` ${className}` : ''}`} title={title ?? t('chatCount.title', { count })}>
      <span className="sidebar-chat-count-num">{count}</span>
    </span>
  )
}
