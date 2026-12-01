const ORDER_DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const BASE = ORDER_DIGITS.length
const MID_CHAR = ORDER_DIGITS[Math.floor(BASE / 2)]! // 'V'

function digitIndex(ch: string): number {
  const idx = ORDER_DIGITS.indexOf(ch)
  return idx >= 0 ? idx : 0
}

/** 严格按 ASCII 码点比较排序键（避免 localeCompare 破坏大小写顺序）。 */
export function compareOrderKeys(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

/** 规范化外部输入的排序键：剔除非法字符及尾随 '0'，保证任意两键之间永远可继续二分。 */
export function normalizeOrderKey(raw: unknown): string {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (ORDER_DIGITS.includes(ch)) out += ch
  }
  while (out.endsWith('0')) out = out.slice(0, -1)
  return out
}

function keyAfter(a: string): string {
  if (!a) return MID_CHAR
  for (let i = 0; i < a.length; i += 1) {
    const d = digitIndex(a[i]!)
    if (d < BASE - 1) {
      const next = d + 1 < BASE - 1 && i === 0 ? Math.min(BASE - 1, d + 1) : Math.floor((d + BASE) / 2)
      return a.slice(0, i) + ORDER_DIGITS[Math.max(d + 1, next)]!
    }
  }
  return `${a}${MID_CHAR}`
}

function keyBefore(b: string): string {
  if (!b) return MID_CHAR
  let i = 0
  while (i < b.length && b[i] === '0') i += 1
  if (i >= b.length) return MID_CHAR
  const db = digitIndex(b[i]!)
  if (db > 1) return b.slice(0, i) + ORDER_DIGITS[Math.floor(db / 2)]!
  return `${b.slice(0, i)}0${MID_CHAR}`
}

/**
 * 在两个排序键 a < b 之间生成新的分数索引键（Fractional Indexing）。
 * - 任一端为空表示插到最前或最后；
 * - 永远不生成尾随 '0'，保证后续可无限次继续插队。
 */
export function generateOrderKeyBetween(
  prev?: string | null,
  next?: string | null,
): string {
  const a = normalizeOrderKey(prev)
  const b = normalizeOrderKey(next)
  if (!a && !b) return MID_CHAR
  if (!a) return keyBefore(b)
  if (!b) return keyAfter(a)
  if (a >= b) {
    // 若历史数据出现重复或乱序键，退化为在 a 之后生成，交由调用方按需补齐
    return keyAfter(a)
  }

  let i = 0
  while (true) {
    const aEnded = i >= a.length
    const da = aEnded ? 0 : digitIndex(a[i]!)
    const db = i < b.length ? digitIndex(b[i]!) : BASE

    if (da === db) {
      i += 1
      continue
    }

    if (aEnded) {
      // a 是 b 的前缀，且当前位 db > 0
      if (db > 1) return b.slice(0, i) + ORDER_DIGITS[Math.floor(db / 2)]!
      return `${b.slice(0, i)}0${MID_CHAR}`
    }

    if (db - da > 1) {
      return a.slice(0, i) + ORDER_DIGITS[Math.floor((da + db) / 2)]!
    }

    // db === da + 1：保留 a[0..i]，后缀严格大于 a.slice(i + 1) 即同时满足 a < res < b
    return a.slice(0, i + 1) + keyAfter(a.slice(i + 1))
  }
}

/** 在 a < b 之间均衡生成 count 个严格递增的排序键（用于首次拖拽惰性补齐或批量移动）。 */
export function generateOrderKeysBetween(
  prev: string | null | undefined,
  next: string | null | undefined,
  count: number,
): string[] {
  if (count <= 0) return []
  if (count === 1) return [generateOrderKeyBetween(prev, next)]
  const a = normalizeOrderKey(prev)
  const b = normalizeOrderKey(next)
  if (!b) {
    const out: string[] = []
    let cur = a
    for (let i = 0; i < count; i += 1) {
      cur = generateOrderKeyBetween(cur, null)
      out.push(cur)
    }
    return out
  }
  const mid = Math.floor(count / 2)
  const pivot = generateOrderKeyBetween(a, b)
  return [
    ...generateOrderKeysBetween(a, pivot, mid),
    pivot,
    ...generateOrderKeysBetween(pivot, b, count - mid - 1),
  ]
}
