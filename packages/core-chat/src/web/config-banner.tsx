import './chat-dock.css'
import { useEffect, useState } from 'react'
import { onAppEvent } from '@biu/web-client/app-events'
import type { SlotProps } from '@biu/web-slots'
import { getChatConfig } from './chat-config.ts'
import { ModelConfigDialog } from './model-config-dialog.tsx'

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
        尚未配置 API KEY：消息会本地回声，不会调用模型。
        <button
          type="button"
          className="chat-config-banner-action"
          onClick={() => setConfigOpen(true)}
        >
          点击配置模型的API KEY
        </button>
        。
      </div>
      <ModelConfigDialog open={configOpen} onClose={() => setConfigOpen(false)} />
    </>
  )
}
