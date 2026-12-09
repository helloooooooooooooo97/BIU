import { createTranslator, registerMessages, registerNamespace } from '@biu/public-i18n'
import { zhCN } from './zh-CN.ts'

export const CHAT_I18N_NS = 'chat'

registerMessages(CHAT_I18N_NS, 'zh-CN', zhCN)
registerNamespace(CHAT_I18N_NS, {
  'en-US': () => import('./en-US.ts'),
})

export const tChat = createTranslator(CHAT_I18N_NS)
