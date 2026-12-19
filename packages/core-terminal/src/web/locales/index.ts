import { createTranslator, registerMessages, registerNamespace } from '@biu/public-i18n'
import { zhCN } from './zh-CN.ts'

export const TERMINAL_I18N_NS = 'terminal'

registerMessages(TERMINAL_I18N_NS, 'zh-CN', zhCN)
registerNamespace(TERMINAL_I18N_NS, {
  'en-US': () => import('./en-US.ts'),
})

export const tTerminal = createTranslator(TERMINAL_I18N_NS)
