import { isNamespaceLoaded, registerMessages, registerNamespace } from '@biu/public-i18n'
import { zhCN } from './zh-CN.ts'

export const MASCOT_I18N_NS = 'mascot'

export function ensureMascotLocales(): void {
  if (!isNamespaceLoaded(MASCOT_I18N_NS, 'zh-CN')) {
    registerMessages(MASCOT_I18N_NS, 'zh-CN', zhCN)
  }
  registerNamespace(MASCOT_I18N_NS, {
    'en-US': () => import('./en-US.ts'),
  })
}

ensureMascotLocales()
