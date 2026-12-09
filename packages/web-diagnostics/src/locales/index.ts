import { isNamespaceLoaded, registerMessages, registerNamespace } from '@biu/public-i18n'
import { zhCN } from './zh-CN.ts'

export const DIAGNOSTICS_I18N_NS = 'diagnostics'

export function ensureDiagnosticsLocales(): void {
  if (!isNamespaceLoaded(DIAGNOSTICS_I18N_NS, 'zh-CN')) {
    registerMessages(DIAGNOSTICS_I18N_NS, 'zh-CN', zhCN)
  }
  registerNamespace(DIAGNOSTICS_I18N_NS, {
    'en-US': () => import('./en-US.ts'),
  })
}

ensureDiagnosticsLocales()
