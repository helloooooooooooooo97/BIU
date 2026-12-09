import './chat-dock.css'
import { useEffect, useState } from 'react'
import { onAppEvent } from '@biu/web-client/app-events'
import type { SlotProps } from '@biu/web-slots'
import { getChatConfig } from './chat-config.ts'
import { ModelConfigDialog } from './model-config-dialog.tsx'
import { useT } from '@biu/public-i18n/react'
import { CHAT_I18N_NS } from './locales/index.ts'

async function fetchChatConfigured(): Promise<boolean | null> {
  try {
    const data = await getChatConfig<{ configured?: boolean }>()
    return data == null ? null : Boolean(data.configured)
  } catch {
    return null
  }
}

/** 未配置 API Key 时在对话区提示，避免用户以为模型「没响应」。 */
export function ChatConfigBanner(_props: SlotProps) {
  const t = useT(CHAT_I18N_NS)
  const [configured, setConfigured] = useState<boolean | null>(null)
  const [configOpen, setConfigOpen] = useState(false)

  useEffect(() => {
    let cancelled = false
    async function load() {
      const next = await fetchChatConfigured()
      if (!cancelled) setConfigured(next)
    }
    void load()
    const off = onAppEvent('biu:chat-config-changed', load)
    return () => {
      cancelled = true
      off()
    }
  }, [])

  if (configured !== false) return null

  return (
    <>
      <div className="chat-config-banner" role="status">
        {t('configBanner.prefix')}
        <button
          type="button"
          className="chat-config-banner-action"
          onClick={() => setConfigOpen(true)}
        >
          {t('configBanner.action')}
        </button>
        {t('configBanner.suffix')}
      </div>
      <ModelConfigDialog open={configOpen} onClose={() => setConfigOpen(false)} />
    </>
  )
}
