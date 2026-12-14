import { Service, type Context } from 'cordis'
import {
  currentPromptLocale,
  normalizePromptLocale,
  runWithPromptLocale,
  type PromptLocale,
} from '@biu/host-runtime/data-paths'
import { formatLiveUiContext, type LiveUiContext } from '@biu/types/session'

export { currentPromptLocale, normalizePromptLocale, runWithPromptLocale, type PromptLocale }

export interface AssemblePromptOptions {
  /** User UI locale or explicit reply-language preference (e.g. `'en-US'`, `'zh-CN'`). */
  locale?: string | null
}

type LiveUiContextWithLocale = LiveUiContext & { locale?: string | null }

/**
 * Build concise reply-language guidance so the Agent defaults to the user's UI language
 * when the user has not explicitly written in or requested another language.
 */
export function formatReplyLanguageHint(locale?: string | null): string {
  const normalized = normalizePromptLocale(locale)
  if (!normalized) return ''
  if (normalized === 'en-US') {
    return 'Reply language preference: The user\'s interface language is English (en-US). Always reply in English by default — including for language-neutral, symbolic, or ambiguous inputs (such as "???", punctuation, emojis, numbers, or code) — unless the user explicitly writes in or asks for another language.'
  }
  return '回复语言偏好：用户当前界面语言为简体中文（zh-CN）。当用户未明确使用或指定其他语言时（包括无明确语言特征的符号/标点/数字等输入），默认使用简体中文回复；若用户使用其他语言提问，请跟随用户的语言回复。'
}

export type PromptSectionSyncFn = (locale?: PromptLocale | null) => string
export type PromptSectionAsyncFn = (locale?: PromptLocale | null) => Promise<string> | string

export type PromptSectionSource =
  | string
  | PromptSectionSyncFn
  | {
      sync?: PromptSectionSyncFn
      async: PromptSectionAsyncFn
    }

type RegisteredSection = {
  sync?: PromptSectionSyncFn
  async?: PromptSectionAsyncFn
}

export class SystemPromptService extends Service {
  private sections = new Map<string, RegisteredSection>()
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

  register(id: string, source: PromptSectionSource) {
    const entry: RegisteredSection =
      typeof source === 'string'
        ? { sync: () => source, async: () => source }
        : typeof source === 'function'
          ? { sync: source, async: source }
          : { sync: source.sync, async: source.async }
    return this.ctx.effect(() => {
      this.sections.set(id, entry)
      return () => this.sections.delete(id)
    }, `systemPrompt.register ${id}`)
  }

  private resolveLocale(live?: LiveUiContext, options?: AssemblePromptOptions): PromptLocale | null {
    return (
      normalizePromptLocale(options?.locale) ??
      normalizePromptLocale((live as LiveUiContextWithLocale | undefined)?.locale) ??
      currentPromptLocale() ??
      this.defaultLocale
    )
  }

  private normalizeSectionText(id: string, raw: string, resolvedLocale: PromptLocale | null): string {
    const text = raw.trim()
    if (
      id === 'base' &&
      resolvedLocale === 'en-US' &&
      text === DEFAULT_BASE_PROMPT_ZH
    ) {
      return DEFAULT_BASE_PROMPT_EN
    }
    return text
  }

  private finalizeParts(parts: string[], live: LiveUiContext | undefined, resolvedLocale: PromptLocale | null): string {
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
    const ui = formatLiveUiContext(live, resolvedLocale)
    if (ui) parts.push(ui)
    return parts.join('\n')
  }

  assemble(live?: LiveUiContext, options?: AssemblePromptOptions) {
    const resolvedLocale = this.resolveLocale(live, options)
    const parts = runWithPromptLocale(resolvedLocale, () =>
      [...this.sections.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, entry]) => {
          if (!entry.sync) return ''
          return this.normalizeSectionText(id, entry.sync(resolvedLocale), resolvedLocale)
        })
        .filter(Boolean),
    )
    return this.finalizeParts(parts, live, resolvedLocale)
  }

  async assembleAsync(live?: LiveUiContext, options?: AssemblePromptOptions): Promise<string> {
    const resolvedLocale = this.resolveLocale(live, options)
    const parts = await runWithPromptLocale(resolvedLocale, async () => {
      const sorted = [...this.sections.entries()].sort(([a], [b]) => a.localeCompare(b))
      const out: string[] = []
      for (const [id, entry] of sorted) {
        const raw = entry.async
          ? await entry.async(resolvedLocale)
          : entry.sync
            ? entry.sync(resolvedLocale)
            : ''
        const text = this.normalizeSectionText(id, raw, resolvedLocale)
        if (text) out.push(text)
      }
      return out
    })
    return this.finalizeParts(parts, live, resolvedLocale)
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
