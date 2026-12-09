import {
  createTranslator,
  ensureNamespaceLoaded,
  getLocale,
  registerMessages,
  registerNamespace,
  type Locale,
} from '@biu/public-i18n'
import '../../shared/locales/index.ts'
import { fsZhCN } from './zh-CN.ts'

export const FS_NAMESPACE = 'fs'

registerMessages(FS_NAMESPACE, 'zh-CN', fsZhCN)
registerNamespace(
  FS_NAMESPACE,
  {
    'en-US': () => import('./en-US.ts'),
  },
  { eager: true },
)

export const fsT = createTranslator(FS_NAMESPACE)

export function ensureFsLocaleLoaded(locale: Locale = getLocale()): Promise<boolean> {
  return ensureNamespaceLoaded(FS_NAMESPACE, locale)
}
