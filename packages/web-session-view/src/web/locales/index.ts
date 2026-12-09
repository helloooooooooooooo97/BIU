import { isNamespaceLoaded, registerMessages, registerNamespace } from '@biu/public-i18n'
import { zhCN } from './zh-CN.ts'

export const SESSION_VIEW_I18N_NS = 'sessionView'

export function ensureSessionViewLocales(): void {
  if (!isNamespaceLoaded(SESSION_VIEW_I18N_NS, 'zh-CN')) {
    registerMessages(SESSION_VIEW_I18N_NS, 'zh-CN', zhCN)
  }
  registerNamespace(SESSION_VIEW_I18N_NS, {
    'en-US': () => import('./en-US.ts'),
  })
}

ensureSessionViewLocales()
