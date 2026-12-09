import { registerMessages, registerNamespace } from '@biu/public-i18n'
import zhCN from './zh-CN.ts'

export const SHELL_I18N_NAMESPACE = 'shell'

let registered = false

export function registerShellLocales(): void {
  if (registered) return
  registered = true
  registerMessages(SHELL_I18N_NAMESPACE, 'zh-CN', zhCN)
  registerNamespace(SHELL_I18N_NAMESPACE, {
    'en-US': () => import('./en-US.ts'),
  })
}

registerShellLocales()
