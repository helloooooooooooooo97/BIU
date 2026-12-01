/**
 * 纯静态 web 插件契约校验（不执行租户代码，适用于多租户云端 pack / repack）。
 * 在打包阶段拦截最常见的静默渲染失败：缺 inject、registerBlock 写错 type/render、缺 plugin、猜错 View props。
 */

export type WebContractSource = {
  path: string
  code: string
}

export type WebContractReport = {
  exports: string[]
  inject: string[]
  blocks: string[]
  warnings: string[]
}

type Token =
  | { kind: 'ident'; value: string }
  | { kind: 'string'; value: string }
  | { kind: 'punct'; value: string }

const REGEX_PREV_PUNCT = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '=>'])
const REGEX_PREV_IDENT = new Set(['return', 'case', 'throw', 'typeof', 'void', 'in', 'of', 'new', 'delete'])

function isIdentStart(ch: string) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$'
}

function isIdentPart(ch: string) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9')
}

function canStartRegex(prev: Token | undefined) {
  if (!prev) return true
  if (prev.kind === 'punct') return REGEX_PREV_PUNCT.has(prev.value)
  if (prev.kind === 'ident') return REGEX_PREV_IDENT.has(prev.value)
  return false
}

function tokenizeJs(code: string): Token[] {
  const out: Token[] = []
  let i = 0
  const n = code.length
  // 跟踪模板字符串 `${ ... }` 嵌套的大括号深度
  const templateBraceStack: number[] = []

  const readQuoted = (quote: string) => {
    let val = ''
    i += 1
    while (i < n) {
      const ch = code[i]!
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === quote) {
        i += 1
        break
      }
      val += ch
      i += 1
    }
    return val
  }

  const readTemplateChunk = (isStart: boolean) => {
    let val = ''
    let hasExpr = !isStart
    i += 1
    while (i < n) {
      const ch = code[i]!
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '$' && code[i + 1] === '{') {
        hasExpr = true
        i += 2
        templateBraceStack.push(0)
        return
      }
      if (ch === '`') {
        i += 1
        if (!hasExpr) out.push({ kind: 'string', value: val })
        else out.push({ kind: 'string', value: '' })
        return
      }
      val += ch
      i += 1
    }
  }

  while (i < n) {
    const ch = code[i]!
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1
      continue
    }
    if (ch === '/' && code[i + 1] === '/') {
      i += 2
      while (i < n && code[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    if (ch === "'" || ch === '"') {
      out.push({ kind: 'string', value: readQuoted(ch) })
      continue
    }
    if (ch === '`') {
      readTemplateChunk(true)
      continue
    }
    if (ch === '/' && canStartRegex(out[out.length - 1])) {
      i += 1
      let inClass = false
      while (i < n) {
        const c = code[i]!
        if (c === '\\') {
          i += 2
          continue
        }
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) {
          i += 1
          while (i < n && isIdentStart(code[i]!)) i += 1
          break
        } else if (c === '\n') {
          break
        }
        i += 1
      }
      out.push({ kind: 'punct', value: '/re/' })
      continue
    }
    if (ch === '{' && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1]! += 1
      out.push({ kind: 'punct', value: '{' })
      i += 1
      continue
    }
    if (ch === '}' && templateBraceStack.length > 0) {
      const depth = templateBraceStack[templateBraceStack.length - 1]!
      if (depth === 0) {
        templateBraceStack.pop()
        readTemplateChunk(false)
        continue
      }
      templateBraceStack[templateBraceStack.length - 1]! = depth - 1
      out.push({ kind: 'punct', value: '}' })
      i += 1
      continue
    }
    if (isIdentStart(ch)) {
      let end = i + 1
      while (end < n && isIdentPart(code[end]!)) end += 1
      out.push({ kind: 'ident', value: code.slice(i, end) })
      i = end
      continue
    }
    if (ch >= '0' && ch <= '9') {
      let end = i + 1
      while (end < n && (isIdentPart(code[end]!) || code[end] === '.')) end += 1
      out.push({ kind: 'punct', value: '0' })
      i = end
      continue
    }
    if (ch === '?' && code[i + 1] === '.') {
      out.push({ kind: 'punct', value: '?.' })
      i += 2
      continue
    }
    if (ch === '=' && code[i + 1] === '>') {
      out.push({ kind: 'punct', value: '=>' })
      i += 2
      continue
    }
    if (ch === '.' && code[i + 1] === '.' && code[i + 2] === '.') {
      out.push({ kind: 'punct', value: '...' })
      i += 3
      continue
    }
    out.push({ kind: 'punct', value: ch })
    i += 1
  }
  return out
}

type ParsedObjProp = {
  stringValue?: string
  identValue?: string
  valueStart?: number
}

type ParsedObjectLiteral = {
  props: Map<string, ParsedObjProp>
  hasSpread: boolean
  endIndex: number
}

function isPunct(t: Token | undefined, value: string) {
  return t?.kind === 'punct' && t.value === value
}

function isIdent(t: Token | undefined, value?: string) {
  return t?.kind === 'ident' && (value === undefined || t.value === value)
}

function findMatchingEnd(tokens: Token[], start: number, open: string, close: string): number {
  let depth = 0
  for (let i = start; i < tokens.length; i += 1) {
    if (isPunct(tokens[i], open)) depth += 1
    else if (isPunct(tokens[i], close)) {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return tokens.length - 1
}

function parseObjectLiteral(tokens: Token[], openIndex: number): ParsedObjectLiteral | null {
  if (!isPunct(tokens[openIndex], '{')) return null
  const props = new Map<string, ParsedObjProp>()
  let hasSpread = false
  let i = openIndex + 1
  while (i < tokens.length && !isPunct(tokens[i], '}')) {
    if (isPunct(tokens[i], ',')) {
      i += 1
      continue
    }
    if (isPunct(tokens[i], '...')) {
      hasSpread = true
      i = skipToNextProp(tokens, i + 1)
      continue
    }
    const keyTok = tokens[i]
    if (!keyTok) break
    let keyName: string | null = null
    if (keyTok.kind === 'ident' || keyTok.kind === 'string') {
      keyName = keyTok.value
      i += 1
    } else if (isPunct(keyTok, '[')) {
      i = findMatchingEnd(tokens, i, '[', ']') + 1
    } else {
      i = skipToNextProp(tokens, i + 1)
      continue
    }
    if (isPunct(tokens[i], ':')) {
      const valTok = tokens[i + 1]
      const afterVal = tokens[i + 2]
      const isSimpleEnd = !afterVal || isPunct(afterVal, ',') || isPunct(afterVal, '}')
      const isSimpleString = valTok?.kind === 'string' && isSimpleEnd
      const isSimpleIdent = valTok?.kind === 'ident' && isSimpleEnd
      if (keyName) {
        props.set(keyName, {
          ...(isSimpleString ? { stringValue: valTok.value } : {}),
          ...(isSimpleIdent ? { identValue: valTok.value } : {}),
          valueStart: i + 1,
        })
      }
      i = skipToNextProp(tokens, i + 1)
    } else if (isPunct(tokens[i], '(')) {
      // 方法简写 View(props) { ... }
      if (keyName) props.set(keyName, { valueStart: i })
      i = skipToNextProp(tokens, i)
    } else if (isPunct(tokens[i], ',') || isPunct(tokens[i], '}')) {
      // 属性简写 { kind, plugin, View }
      if (keyName) props.set(keyName, { identValue: keyName })
    } else {
      i = skipToNextProp(tokens, i)
    }
  }
  return { props, hasSpread, endIndex: i }
}

function skipToNextProp(tokens: Token[], start: number): number {
  let brace = 0
  let paren = 0
  let bracket = 0
  let i = start
  while (i < tokens.length) {
    const t = tokens[i]!
    if (t.kind === 'punct') {
      if (t.value === '{') brace += 1
      else if (t.value === '}') {
        if (brace === 0 && paren === 0 && bracket === 0) return i
        brace -= 1
      } else if (t.value === '(') paren += 1
      else if (t.value === ')') paren = Math.max(0, paren - 1)
      else if (t.value === '[') bracket += 1
      else if (t.value === ']') bracket = Math.max(0, bracket - 1)
      else if (t.value === ',' && brace === 0 && paren === 0 && bracket === 0) return i + 1
    }
    i += 1
  }
  return i
}

function splitCallArgs(tokens: Token[], openParenIndex: number): number[] {
  const starts: number[] = []
  let i = openParenIndex + 1
  if (i >= tokens.length || isPunct(tokens[i], ')')) return starts
  starts.push(i)
  let brace = 0
  let paren = 0
  let bracket = 0
  while (i < tokens.length) {
    const t = tokens[i]!
    if (t.kind === 'punct') {
      if (t.value === '{') brace += 1
      else if (t.value === '}') brace = Math.max(0, brace - 1)
      else if (t.value === '[') bracket += 1
      else if (t.value === ']') bracket = Math.max(0, bracket - 1)
      else if (t.value === '(') paren += 1
      else if (t.value === ')') {
        if (paren === 0 && brace === 0 && bracket === 0) break
        paren = Math.max(0, paren - 1)
      } else if (t.value === ',' && brace === 0 && paren === 0 && bracket === 0) {
        if (i + 1 < tokens.length && !isPunct(tokens[i + 1], ')')) starts.push(i + 1)
      }
    }
    i += 1
  }
  return starts
}

function extractInjectServices(tokens: Token[], exportedNames: Set<string>): string[] {
  const services = new Set<string>()
  if (!exportedNames.has('inject')) return []
  for (let i = 0; i < tokens.length; i += 1) {
    if (!isIdent(tokens[i], 'inject')) continue
    const prev = tokens[i - 1]
    if (!isIdent(prev, 'const') && !isIdent(prev, 'let') && !isIdent(prev, 'var')) continue
    // 跳过可选的 TypeScript 类型注解，找到 `=`
    let eq = i + 1
    while (eq < tokens.length && !isPunct(tokens[eq], '=') && !isPunct(tokens[eq], ';')) {
      if (isPunct(tokens[eq], '{')) eq = findMatchingEnd(tokens, eq, '{', '}')
      else if (isPunct(tokens[eq], '[')) eq = findMatchingEnd(tokens, eq, '[', ']')
      else if (isPunct(tokens[eq], '(')) eq = findMatchingEnd(tokens, eq, '(', ')')
      eq += 1
    }
    if (!isPunct(tokens[eq], '=')) continue
    const rhs = tokens[eq + 1]
    if (isPunct(rhs, '[')) {
      const end = findMatchingEnd(tokens, eq + 1, '[', ']')
      for (let j = eq + 2; j < end; j += 1) {
        if (tokens[j]?.kind === 'string' && tokens[j]!.value.trim()) {
          services.add(tokens[j]!.value.trim())
        }
      }
    } else if (isPunct(rhs, '{')) {
      const obj = parseObjectLiteral(tokens, eq + 1)
      if (obj) {
        for (const [key, prop] of obj.props.entries()) {
          if (key === 'required' || key === 'optional') {
            const arrStart = prop.valueStart
            if (arrStart !== undefined && isPunct(tokens[arrStart], '[')) {
              const end = findMatchingEnd(tokens, arrStart, '[', ']')
              for (let j = arrStart + 1; j < end; j += 1) {
                if (tokens[j]?.kind === 'string' && tokens[j]!.value.trim()) {
                  services.add(tokens[j]!.value.trim())
                }
              }
            }
            continue
          }
          services.add(key)
        }
      }
    }
  }
  return [...services]
}

function hasDotChain(tokens: Token[], idx: number, left: string, right: string) {
  return (
    isIdent(tokens[idx], left) &&
    (isPunct(tokens[idx + 1], '.') || isPunct(tokens[idx + 1], '?.')) &&
    isIdent(tokens[idx + 2], right)
  )
}

function hasBadPropsInRange(tokens: Token[], start: number, end: number) {
  for (let i = start; i <= end && i < tokens.length; i += 1) {
    if (
      hasDotChain(tokens, i, 'props', 'config') ||
      hasDotChain(tokens, i, 'props', 'block') ||
      hasDotChain(tokens, i, 'props', 'updateData') ||
      hasDotChain(tokens, i, 'props', 'onDataChange')
    ) {
      return true
    }
  }
  return false
}

function findNamedFunctionRanges(tokens: Token[], names: Set<string>): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  if (names.size === 0) return ranges
  for (let i = 0; i < tokens.length; i += 1) {
    // function MyView(...) { ... }
    if (isIdent(tokens[i], 'function') && tokens[i + 1]?.kind === 'ident' && names.has(tokens[i + 1]!.value)) {
      let j = i + 2
      while (j < tokens.length && !isPunct(tokens[j], '{')) {
        if (isPunct(tokens[j], '(')) j = findMatchingEnd(tokens, j, '(', ')')
        j += 1
      }
      if (isPunct(tokens[j], '{')) {
        const end = findMatchingEnd(tokens, j, '{', '}')
        ranges.push([i, end])
      }
      continue
    }
    // const MyView = (...) => { ... } / const MyView = function(...) { ... }
    if (
      (isIdent(tokens[i], 'const') || isIdent(tokens[i], 'let') || isIdent(tokens[i], 'var')) &&
      tokens[i + 1]?.kind === 'ident' &&
      names.has(tokens[i + 1]!.value)
    ) {
      let eq = i + 2
      while (eq < tokens.length && !isPunct(tokens[eq], '=') && !isPunct(tokens[eq], ';')) {
        if (isPunct(tokens[eq], '{')) eq = findMatchingEnd(tokens, eq, '{', '}')
        else if (isPunct(tokens[eq], '(')) eq = findMatchingEnd(tokens, eq, '(', ')')
        eq += 1
      }
      if (!isPunct(tokens[eq], '=')) continue
      let j = eq + 1
      while (j < tokens.length && !isPunct(tokens[j], '{') && !isPunct(tokens[j], ';')) {
        if (isPunct(tokens[j], '(')) j = findMatchingEnd(tokens, j, '(', ')')
        j += 1
      }
      if (isPunct(tokens[j], '{')) {
        const end = findMatchingEnd(tokens, j, '{', '}')
        ranges.push([i, end])
      }
    }
  }
  return ranges
}

export function verifyWebPluginContract(input: {
  id: string
  headless?: boolean
  exports: string[]
  sources: WebContractSource[]
}): WebContractReport {
  const exportedSet = new Set(input.exports)
  const injectSet = new Set<string>()
  const usedServices = new Set<string>()
  const blocks: string[] = []
  const errors: string[] = []
  const warnings: string[] = []
  const blockViewNames = new Set<string>()
  let hasAnonymousBlockView = false
  let hasBadBlockProps = false
  const tokenizedSources: Array<{ tokens: Token[] }> = []

  for (const src of input.sources) {
    const tokens = tokenizeJs(src.code)
    tokenizedSources.push({ tokens })
    for (const svc of extractInjectServices(tokens, exportedSet)) injectSet.add(svc)

    for (let i = 0; i < tokens.length; i += 1) {
      // 1. blockEditor.registerBlock({ ... })
      if (hasDotChain(tokens, i, 'blockEditor', 'registerBlock') && isPunct(tokens[i + 3], '(')) {
        usedServices.add('blockEditor')
        const args = splitCallArgs(tokens, i + 3)
        if (args[0] !== undefined) {
          const obj = parseObjectLiteral(tokens, args[0])
          if (obj) {
            const kindProp = obj.props.get('kind')
            if (kindProp?.stringValue) blocks.push(kindProp.stringValue)
            const viewProp = obj.props.get('View') ?? obj.props.get('render') ?? obj.props.get('component') ?? obj.props.get('Component')
            if (viewProp?.identValue) {
              blockViewNames.add(viewProp.identValue)
            } else if (viewProp?.valueStart !== undefined) {
              const propEnd = skipToNextProp(tokens, viewProp.valueStart)
              if (hasBadPropsInRange(tokens, viewProp.valueStart, propEnd)) hasBadBlockProps = true
              else hasAnonymousBlockView = true
            } else {
              hasAnonymousBlockView = true
            }
            if (!obj.hasSpread) {
              if (!obj.props.has('kind')) {
                if (obj.props.has('type')) {
                  errors.push('registerBlock({ ... }) 缺少必填字段 kind（检测到误写了 type，请改为 kind）')
                } else {
                  errors.push('registerBlock({ ... }) 缺少必填字段 kind')
                }
              }
              if (!obj.props.has('View')) {
                const wrong = ['render', 'component', 'Component'].find((k) => obj.props.has(k))
                if (wrong) {
                  errors.push(`registerBlock({ ... }) 缺少必填字段 View（检测到误写了 ${wrong}，请改为大写 View）`)
                } else {
                  errors.push(
                    'registerBlock({ ... }) 缺少必填字段 View（须传入 React 组件函数，接收 { data, update, writable, selected }）',
                  )
                }
              }
              if (!obj.props.has('plugin')) {
                errors.push(`registerBlock({ ... }) 缺少必填字段 plugin（须与插件 id "${input.id}" 相同）`)
              } else {
                const plugVal = obj.props.get('plugin')?.stringValue
                if (plugVal !== undefined && plugVal !== input.id) {
                  errors.push(`registerBlock({ ... }) 的 plugin 为 "${plugVal}"，必须与插件 id "${input.id}" 相同`)
                }
              }
              if (!obj.props.has('assets')) {
                warnings.push(
                  `registerBlock("${kindProp?.stringValue ?? '?'}") 未声明 assets（无附件字段时建议显式写 assets: []）`,
                )
              }
            }
          }
        }
        continue
      }

      // 2. databaseUi.registerView(path, { ... }) / registerRowView(path, { ... })
      if (hasDotChain(tokens, i, 'databaseUi', 'registerView') && isPunct(tokens[i + 3], '(')) {
        usedServices.add('databaseUi')
        const args = splitCallArgs(tokens, i + 3)
        if (args[1] !== undefined) {
          const obj = parseObjectLiteral(tokens, args[1])
          if (obj && !obj.hasSpread) {
            if (!obj.props.has('View')) {
              const wrong = ['render', 'component', 'Component'].find((k) => obj.props.has(k))
              errors.push(
                wrong
                  ? `databaseUi.registerView 缺少必填字段 View（检测到误写了 ${wrong}，请改为大写 View）`
                  : 'databaseUi.registerView 缺少必填字段 View',
              )
            }
            if (!obj.props.has('plugin')) {
              errors.push(`databaseUi.registerView 缺少必填字段 plugin（须与插件 id "${input.id}" 相同）`)
            }
          }
        }
        continue
      }

      if (hasDotChain(tokens, i, 'databaseUi', 'registerRowView') && isPunct(tokens[i + 3], '(')) {
        usedServices.add('databaseUi')
        const args = splitCallArgs(tokens, i + 3)
        if (args[1] !== undefined) {
          const obj = parseObjectLiteral(tokens, args[1])
          if (obj && !obj.hasSpread) {
            if (!obj.props.has('Row')) {
              const wrong = ['render', 'View', 'component', 'Component'].find((k) => obj.props.has(k))
              errors.push(
                wrong
                  ? `databaseUi.registerRowView 缺少必填字段 Row（检测到误写了 ${wrong}，请改为大写 Row）`
                  : 'databaseUi.registerRowView 缺少必填字段 Row',
              )
            }
            if (!obj.props.has('plugin')) {
              errors.push(`databaseUi.registerRowView 缺少必填字段 plugin（须与插件 id "${input.id}" 相同）`)
            }
          }
        }
        continue
      }

      // 3. slots.place(...)
      if (hasDotChain(tokens, i, 'slots', 'place') && isPunct(tokens[i + 3], '(')) {
        usedServices.add('slots')
        continue
      }
    }
  }

  // 4. 仅针对页面块 View 组件检查 props.block / props.config / props.updateData / props.onDataChange 误写，
  // 避免误伤内部子组件合法的 props.config。
  if (usedServices.has('blockEditor') && !hasBadBlockProps) {
    let matchedNamed = false
    for (const { tokens } of tokenizedSources) {
      const ranges = findNamedFunctionRanges(tokens, blockViewNames)
      for (const [start, end] of ranges) {
        matchedNamed = true
        if (hasBadPropsInRange(tokens, start, end)) {
          hasBadBlockProps = true
          break
        }
      }
      if (hasBadBlockProps) break
    }
    if (!hasBadBlockProps && !matchedNamed && hasAnonymousBlockView) {
      for (const { tokens } of tokenizedSources) {
        if (hasBadPropsInRange(tokens, 0, tokens.length - 1)) {
          hasBadBlockProps = true
          break
        }
      }
    }
  }

  const missingInject = [...usedServices].filter((svc) => !injectSet.has(svc))
  if (missingInject.length > 0) {
    const wanted = [...new Set([...injectSet, ...usedServices])]
    errors.push(
      `web 插件调用了 ${missingInject.join('、')}，但未导出 export const inject = [${wanted.map((s) => `'${s}'`).join(', ')}]（Cordis 不会等待服务就绪，可能导致浏览器端静默跳过注册）`,
    )
  }

  if (usedServices.has('blockEditor') && hasBadBlockProps) {
    errors.push(
      '页面块 View 组件收到的 props 是 { data, update, writable, selected }，不存在 props.block / props.config / props.updateData / props.onDataChange；请直接从 props.data 读取围栏 JSON 字段，并通过 props.update(patch) 写回块数据',
    )
  }

  if (usedServices.size > 0 && !exportedSet.has('apply')) {
    errors.push('web 插件缺少具名导出 export function apply(ctx)')
  } else if (!exportedSet.has('apply')) {
    warnings.push('web 入口未导出具名 apply(ctx)，浏览器挂载插件时需要 export function apply(ctx)')
  }

  if (errors.length > 0) {
    const unique = [...new Set(errors)]
    throw new Error(`web 插件契约校验失败（未写入 .plugin/${input.id}）：\n- ${unique.join('\n- ')}`)
  }

  return {
    exports: [...input.exports].sort(),
    inject: [...injectSet].sort(),
    blocks: [...new Set(blocks)],
    warnings: [...new Set(warnings)],
  }
}
