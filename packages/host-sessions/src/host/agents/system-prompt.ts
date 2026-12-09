import { AsyncLocalStorage } from 'node:async_hooks'
import { Service, type Context } from 'cordis'
import { formatLiveUiContext, type LiveUiContext } from '@biu/types/session'

export type PromptLocale = 'zh-CN' | 'en-US'

export interface AssemblePromptOptions {
  /** User UI locale or explicit reply-language preference (e.g. `'en-US'`, `'zh-CN'`). */
  locale?: string | null
}

type LiveUiContextWithLocale = LiveUiContext & { locale?: string | null }

const promptLocaleStorage = new AsyncLocalStorage<PromptLocale>()

/**
 * Normalize a locale tag into a supported prompt locale (`'zh-CN' | 'en-US'`),
 * returning `null` when empty, `'system'`, or unrecognized.
 */
export function normalizePromptLocale(raw?: string | null): PromptLocale | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.trim().replace(/_/g, '-').toLowerCase()
  if (!cleaned || cleaned === 'system' || cleaned === '*') return null
  if (cleaned === 'zh' || cleaned.startsWith('zh-')) return 'zh-CN'
  if (cleaned === 'en' || cleaned.startsWith('en-')) return 'en-US'
  return null
}

/** Run `fn` with a scoped prompt locale (e.g. inherited from an HTTP request). */
export function runWithPromptLocale<T>(locale: string | null | undefined, fn: () => T): T {
  const normalized = normalizePromptLocale(locale)
  if (!normalized) return fn()
  return promptLocaleStorage.run(normalized, fn)
}

/** Read the active scoped prompt locale, if any. */
export function currentPromptLocale(): PromptLocale | undefined {
  return promptLocaleStorage.getStore()
}

/**
 * Build concise reply-language guidance so the Agent defaults to the user's UI language
 * when the user has not explicitly written in or requested another language.
 */
export function formatReplyLanguageHint(locale?: string | null): string {
  const normalized = normalizePromptLocale(locale)
  if (!normalized) return ''
  if (normalized === 'en-US') {
    return "Reply language preference: The user's interface language is English (en-US). Default to replying in English unless the user explicitly writes in or asks for another language."
  }
  return '回复语言偏好：用户当前界面语言为简体中文（zh-CN）。当用户未明确使用或指定其他语言时，默认使用简体中文回复；若用户使用其他语言提问，请跟随用户的语言回复。'
}

export class SystemPromptService extends Service {
  private sections = new Map<string, () => string>()
  private defaultLocale: PromptLocale | null = null

  constructor(ctx: Context) {
    super(ctx, 'systemPrompt')
  }

  setDefaultLocale(locale?: string | null) {
    this.defaultLocale = normalizePromptLocale(locale)
  }

  getDefaultLocale(): PromptLocale | null {
    return this.defaultLocale
  }

  register(id: string, source: string | (() => string)) {
    return this.ctx.effect(() => {
      this.sections.set(id, typeof source === 'string' ? () => source : source)
      return () => this.sections.delete(id)
    }, `systemPrompt.register ${id}`)
  }

  assemble(live?: LiveUiContext, options?: AssemblePromptOptions) {
    const resolvedLocale =
      normalizePromptLocale(options?.locale) ??
      normalizePromptLocale((live as LiveUiContextWithLocale | undefined)?.locale) ??
      currentPromptLocale() ??
      this.defaultLocale
    const parts = [...this.sections.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, source]) => {
        const text = source().trim()
        if (
          id === 'base' &&
          resolvedLocale === 'en-US' &&
          text === DEFAULT_BASE_PROMPT_ZH
        ) {
          return DEFAULT_BASE_PROMPT_EN
        }
        return text
      })
      .filter(Boolean)
    const tools = this.ctx.tools?.names() ?? []
    if (resolvedLocale === 'en-US') {
      parts.push(
        `Available tools change as plugins load or unload: ${tools.join(', ') || '(none)'}. Do not call tools that are not listed.`,
      )
    } else {
      parts.push(`可用工具会随插件装卸变化：${tools.join(', ') || '（无）'}。没有的工具不要调用。`)
    }
    const languageHint = formatReplyLanguageHint(resolvedLocale)
    if (languageHint) parts.push(languageHint)
    const ui = formatLiveUiContext(live)
    if (ui) parts.push(ui)
    return parts.join('\n')
  }
}

const DEFAULT_BASE_PROMPT_ZH = '你是控制台里的助手。优先调用已注册 tools 完成操作。回答简洁。'
const DEFAULT_BASE_PROMPT_EN =
  'You are an assistant in the BIU workspace. Prefer calling registered tools to complete tasks. Keep answers concise.'

export const name = 'system-prompt'
export const inject = ['tools']

export function apply(ctx: Context) {
  const prompt = new SystemPromptService(ctx)
  prompt.register('base', DEFAULT_BASE_PROMPT_ZH)
}
