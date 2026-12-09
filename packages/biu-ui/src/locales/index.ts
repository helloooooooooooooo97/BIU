import { isNamespaceLoaded, registerMessages, registerNamespace } from '@biu/public-i18n'
import { zhCN } from './zh-CN.ts'

export const BIU_UI_I18N_NS = 'biuUi'

export function ensureBiuUiLocales(): void {
  if (!isNamespaceLoaded(BIU_UI_I18N_NS, 'zh-CN')) {
    registerMessages(BIU_UI_I18N_NS, 'zh-CN', zhCN)
  }
  registerNamespace(BIU_UI_I18N_NS, {
    'en-US': () => import('./en-US.ts'),
  })
}

ensureBiuUiLocales()
