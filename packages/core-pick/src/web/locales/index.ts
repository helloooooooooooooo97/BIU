import { createTranslator, isNamespaceLoaded, registerMessages, registerNamespace } from '@biu/public-i18n'
import { zhCN } from './zh-CN.ts'

export const PICK_I18N_NS = 'pick'

export function registerPickI18n(): void {
  if (!isNamespaceLoaded(PICK_I18N_NS, 'zh-CN')) {
    registerMessages(PICK_I18N_NS, 'zh-CN', zhCN)
  }
  registerNamespace(PICK_I18N_NS, {
    'en-US': () => import('./en-US.ts'),
  })
}

registerPickI18n()

export const tPick = createTranslator(PICK_I18N_NS)
