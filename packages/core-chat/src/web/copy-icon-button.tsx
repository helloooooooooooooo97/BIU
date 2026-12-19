import { useState } from 'react'
import { CheckIcon, Square2StackIcon } from '@heroicons/react/24/outline'
import { useT } from '@biu/public-i18n/react'
import { copyText } from './copy-text.ts'
import { CHAT_I18N_NS } from './locales/index.ts'

export function CopyIconButton({
  text,
  className,
  label,
}: {
  text: string
  className?: string
  label?: string
}) {
  const t = useT(CHAT_I18N_NS)
  const [copied, setCopied] = useState(false)
  const title = copied ? t('copy.copied') : (label ?? t('copy.copy'))
  return (
    <button
      type="button"
      className={`${className ?? ''}${copied ? ' is-done' : ''}`.trim()}
      title={title}
      aria-label={title}
      data-testid="chat-code-copy"
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        if (!text.trim()) return
        void copyText(text).then((ok) => {
          if (!ok) return
          setCopied(true)
          window.setTimeout(() => setCopied(false), 1400)
        })
      }}
    >
      {copied ? <CheckIcon aria-hidden className="size-3.5" /> : <Square2StackIcon aria-hidden className="size-3.5" />}
    </button>
  )
}
