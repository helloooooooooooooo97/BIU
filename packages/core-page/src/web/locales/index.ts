import { createTranslator, isNamespaceLoaded, registerMessages, registerNamespace } from '@biu/public-i18n'
import { zhCN } from './zh-CN.ts'

export const PAGE_I18N_NS = 'page'

export function registerPageI18n(): void {
  if (!isNamespaceLoaded(PAGE_I18N_NS, 'zh-CN')) {
    registerMessages(PAGE_I18N_NS, 'zh-CN', zhCN)
  }
  registerNamespace(PAGE_I18N_NS, {
    'en-US': () => import('./en-US.ts'),
  })
}

registerPageI18n()

export const tPage = createTranslator(PAGE_I18N_NS)
