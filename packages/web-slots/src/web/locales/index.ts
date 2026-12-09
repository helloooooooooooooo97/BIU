import { registerMessages, registerNamespace } from '@biu/public-i18n'
import zhCN from './zh-CN.ts'

export const SLOTS_I18N_NAMESPACE = 'slots'

let registered = false

export function registerSlotsLocales(): void {
  if (registered) return
  registered = true
  registerMessages(SLOTS_I18N_NAMESPACE, 'zh-CN', zhCN)
  registerNamespace(SLOTS_I18N_NAMESPACE, {
    'en-US': () => import('./en-US.ts'),
  })
}

registerSlotsLocales()
