import { createTranslator, isNamespaceLoaded, registerMessages, registerNamespace } from '@biu/public-i18n'
import { zhCN } from './zh-CN.ts'

export const SANDBOX_I18N_NS = 'sandbox'

export function registerSandboxI18n(): void {
  if (!isNamespaceLoaded(SANDBOX_I18N_NS, 'zh-CN')) {
    registerMessages(SANDBOX_I18N_NS, 'zh-CN', zhCN)
  }
  registerNamespace(SANDBOX_I18N_NS, {
    'en-US': () => import('./en-US.ts'),
  })
}

registerSandboxI18n()

export const tSandbox = createTranslator(SANDBOX_I18N_NS)
