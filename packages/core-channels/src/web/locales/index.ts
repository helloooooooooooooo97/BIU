import { createTranslator, registerMessages, registerNamespace } from '@biu/public-i18n'
import { zhCN } from './zh-CN.ts'

export const CHANNELS_I18N_NS = 'channels'

registerMessages(CHANNELS_I18N_NS, 'zh-CN', zhCN)
registerNamespace(CHANNELS_I18N_NS, {
  'en-US': () => import('./en-US.ts'),
})

export const tChannels = createTranslator(CHANNELS_I18N_NS)
