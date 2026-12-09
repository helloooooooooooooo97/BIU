import { createTranslator, isNamespaceLoaded, registerMessages, registerNamespace } from '@biu/public-i18n'
import { zhCN } from './zh-CN.ts'

export const EDITOR_I18N_NS = 'editor'

export function registerEditorI18n(): void {
  if (!isNamespaceLoaded(EDITOR_I18N_NS, 'zh-CN')) {
    registerMessages(EDITOR_I18N_NS, 'zh-CN', zhCN)
  }
  registerNamespace(EDITOR_I18N_NS, {
    'en-US': () => import('./en-US.ts'),
  })
}

registerEditorI18n()

export const tEditor = createTranslator(EDITOR_I18N_NS)
