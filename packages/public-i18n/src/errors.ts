import enUS from './locales/en-US.ts'
import zhCN from './locales/zh-CN.ts'
import { hasMessage, registerSyncNamespace, t } from './store.ts'
import { ERRORS_NAMESPACE, type Locale, type TranslateParams } from './types.ts'

export const COMMON_ERRORS_ZH_CN = zhCN
export const COMMON_ERRORS_EN_US = enUS

export type CommonErrorCode = keyof typeof zhCN

export const COMMON_ERROR_CODES = Object.freeze(
  Object.keys(zhCN).reduce(
    (acc, key) => {
      acc[key as CommonErrorCode] = key as CommonErrorCode
      return acc
    },
    {} as Record<CommonErrorCode, CommonErrorCode>,
  ),
)

/**
 * Register the built-in `errors` namespace synchronously in both `zh-CN` and `en-US`.
 */
export function registerCommonErrors(): void {
  registerSyncNamespace(ERRORS_NAMESPACE, {
    'zh-CN': COMMON_ERRORS_ZH_CN,
    'en-US': COMMON_ERRORS_EN_US,
  })
}

/**
 * Translate a machine-readable API error code (e.g. `FORBIDDEN`, `WORKSPACE_NOT_FOUND`)
 * via the `errors` namespace, falling back to `fallback` (or the code itself) when unknown.
 */
export function translateErrorCode(
  code: string | undefined | null,
  fallback?: string,
  params?: TranslateParams,
  locale?: Locale,
): string {
  const normalized = typeof code === 'string' ? code.trim() : ''
  if (normalized) {
    const fullKey = `${ERRORS_NAMESPACE}:${normalized}`
    if (hasMessage(fullKey, { locale })) {
      return t(fullKey, params, { locale })
    }
  }
  if (fallback) return fallback
  if (normalized) return normalized
  return t(`${ERRORS_NAMESPACE}:UNKNOWN_ERROR`, params, { locale })
}
