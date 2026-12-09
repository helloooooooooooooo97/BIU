import { createTranslator, isNamespaceLoaded, registerMessages, registerNamespace } from '@biu/public-i18n'
import { zhCN } from './zh-CN.ts'

export const NOTICES_I18N_NS = 'notices'

export function registerNoticesI18n(): void {
  if (!isNamespaceLoaded(NOTICES_I18N_NS, 'zh-CN')) {
    registerMessages(NOTICES_I18N_NS, 'zh-CN', zhCN)
  }
  registerNamespace(NOTICES_I18N_NS, {
    'en-US': () => import('./en-US.ts'),
  })
}

registerNoticesI18n()

export const tNotices = createTranslator(NOTICES_I18N_NS)
