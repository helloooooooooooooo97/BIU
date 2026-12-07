/**
 * 纯语法与安全检查工具（零 React / DOM 依赖），供主线程 sandbox-compile.ts 与
 * sandbox-compile.worker.ts 共享，避免把 React 打入 Web Worker 分包。
 */

const FORBIDDEN = /\bimport\s*\(|\brequire\s*\(/

export type HostSlot = 'Block' | 'Field' | 'Layout'

export function slotFilePath(slot: HostSlot): string {
  if (slot === 'Field') return 'record-prop-view.tsx'
  if (slot === 'Layout') return 'record-layout-view.tsx'
  return 'record-content-view.tsx'
}

/**
 * Strip JS/TS comments and string/template literals while preserving newlines
 * so lexical security checks do not false-positive on comments or UI text.
 */
export function stripCommentsAndStrings(source: string): string {
  let out = ''
  let i = 0
  const len = source.length
  while (i < len) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === '/' && next === '/') {
      i += 2
      while (i < len && source[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n'
        i += 1
      }
      i += 2
      out += ' '
      continue
    }
    if (ch === "'" || ch === '"') {
      const quote = ch
      i += 1
      out += ' '
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\') {
          i += 2
          continue
        }
        if (source[i] === '\n') out += '\n'
        i += 1
      }
      i += 1
      continue
    }
    if (ch === '`') {
      i += 1
      out += ' '
      while (i < len && source[i] !== '`') {
        if (source[i] === '\\') {
          i += 2
          continue
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          out += ' '
          i += 2
          let depth = 1
          while (i < len && depth > 0) {
            if (source[i] === '{') depth += 1
            else if (source[i] === '}') depth -= 1
            if (depth > 0) out += source[i]
            i += 1
          }
          out += ' '
          continue
        }
        if (source[i] === '\n') out += '\n'
        i += 1
      }
      i += 1
      continue
    }
    out += ch
    i += 1
  }
  return out
}

export function stripReactImports(source: string): string {
  return source
    .replace(/^\s*import\s+[\s\S]*?from\s+['"]react['"]\s*;?\s*$/gim, '')
    .replace(/^\s*import\s+React\s*;?\s*$/gim, '')
    .replace(/^\s*import\s+\*\s+as\s+React\s+from\s+['"]react['"]\s*;?\s*$/gim, '')
}

export function prepareSandboxJsx(source: string): string {
  return stripReactImports(source)
    .replace(/export\s+default\s+function\s+([A-Za-z_][\w]*)/g, 'const __Component = function $1')
    .replace(/export\s+default\s+/g, 'const __Component = ')
}

export function hasForbiddenModuleSyntax(source: string, checkTopLevelImport = false): boolean {
  const cleaned = stripCommentsAndStrings(source)
  if (FORBIDDEN.test(cleaned)) return true
  if (checkTopLevelImport && /^\s*import\b/m.test(cleaned)) return true
  return false
}
