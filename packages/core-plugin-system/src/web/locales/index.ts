import { createTranslator, isNamespaceLoaded, registerMessages, registerNamespace } from '@biu/public-i18n'
import { zhCN } from './zh-CN.ts'

export const PLUGINS_I18N_NS = 'plugins'

export function registerPluginsI18n(): void {
  if (!isNamespaceLoaded(PLUGINS_I18N_NS, 'zh-CN')) {
    registerMessages(PLUGINS_I18N_NS, 'zh-CN', zhCN)
  }
  registerNamespace(PLUGINS_I18N_NS, {
    'en-US': () => import('./en-US.ts'),
  })
}

registerPluginsI18n()

export const tPlugins = createTranslator(PLUGINS_I18N_NS)
