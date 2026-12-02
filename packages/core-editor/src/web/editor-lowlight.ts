import type { LanguageFn } from 'highlight.js'

type LowlightInstance = ReturnType<typeof import('./editor-lowlight-bundle.ts').createEditorLowlight>
type PendingReg =
  | { kind: 'lang'; name: string; grammar: LanguageFn }
  | { kind: 'alias'; name: string | Record<string, string | string[]>; alias?: string | string[] }

let inner: LowlightInstance | null = null
let loadPromise: Promise<LowlightInstance | null> | null = null
const readyListeners = new Set<() => void>()
const pendingRegs: PendingReg[] = []

function plainRoot(value: string) {
  return {
    type: 'root' as const,
    children: value ? [{ type: 'text' as const, value }] : [],
    data: { language: undefined, relevance: 0 },
  }
}

export function isEditorLowlightReady(): boolean {
  return inner !== null
}

export function onEditorLowlightReady(listener: () => void): () => void {
  readyListeners.add(listener)
  return () => {
    readyListeners.delete(listener)
  }
}

/** 仅当文档真正出现代码块时才按需加载 lowlight + highlight.js（~292 kB）与高亮样式，普通文档零开销。 */
export function ensureEditorLowlight(): Promise<LowlightInstance | null> {
  if (inner) return Promise.resolve(inner)
  if (!loadPromise) {
    loadPromise = import('./editor-lowlight-bundle.ts')
      .then((mod) => {
        const created = mod.createEditorLowlight()
        for (const item of pendingRegs.splice(0)) {
          if (item.kind === 'lang') created.register(item.name, item.grammar)
          else if (typeof item.name === 'string' && item.alias !== undefined) {
            created.registerAlias(item.name, item.alias)
          } else if (typeof item.name === 'object') {
            created.registerAlias(item.name)
          }
        }
        inner = created
        for (const fn of readyListeners) {
          try {
            fn()
          } catch {
            /* isolate subscriber errors */
          }
        }
        return created
      })
      .catch(() => {
        loadPromise = null
        return null
      })
  }
  return loadPromise
}

/**
 * 惰性代理 lowlight：
 * - 无代码块时不触发 292 kB 语法包加载；
 * - 首次遇到代码块时先返回纯文本 HAST（首帧 0 阻塞），同时异步加载语法包并通知编辑器重绘高亮装饰；
 * - 加载完成后仍做 `inner.registered(language)` 防护，防止未知语言抛错打挂页面。
 */
export const pageLowlight = {
  highlight(language: string, value: string, options?: { prefix?: string }) {
    if (!inner) {
      void ensureEditorLowlight()
      return plainRoot(value)
    }
    if (language && inner.registered(language)) return inner.highlight(language, value, options)
    return inner.highlightAuto(value, options)
  },
  highlightAuto(value: string, options?: { prefix?: string; subset?: readonly string[] | null }) {
    if (!inner) {
      void ensureEditorLowlight()
      return plainRoot(value)
    }
    return inner.highlightAuto(value, options)
  },
  listLanguages() {
    return inner ? inner.listLanguages() : []
  },
  register(name: string, grammar: LanguageFn) {
    if (inner) inner.register(name, grammar)
    else pendingRegs.push({ kind: 'lang', name, grammar })
  },
  registerAlias(name: string | Record<string, string | string[]>, alias?: string | string[]) {
    if (inner) {
      if (typeof name === 'string' && alias !== undefined) inner.registerAlias(name, alias)
      else if (typeof name === 'object') inner.registerAlias(name)
    } else {
      pendingRegs.push({ kind: 'alias', name, alias })
    }
  },
  registered(name: string) {
    return inner ? inner.registered(name) : false
  },
}
