/** 列类型：登记时声明，Core-File System 按类型渲染。string[] 视为 multi-select。 */
export type FieldType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'select'
  | 'multi-select'
  | 'datetime'
  | 'url'
  | 'image'
  | 'attachment'
  | 'document'
  | 'file'
  | 'string[]'
  | 'tag'
  | 'action'
  | 'person'
  | 'ref'
  | 'multi-ref'

export type FieldSpec = {
  type: FieldType
  label?: string
  writable?: boolean
  sortable?: boolean
  format?: 'datetime' | 'url' | 'image' | 'attachment' | 'document' | 'file'
  /** select / multi-select 的选项 */
  enum?: string[]
  /** enum 存储值对应的展示文案；未配置时直接显示存储值。 */
  enumLabels?: Record<string, string>
  /** 给 Agent / db_stat：这个字段怎么写。不进单元格 UI。 */
  description?: string
  /** 给 Agent / db_stat：写入时该传的形状示例（数组、JSON 字符串等）。 */
  example?: unknown
  /** action 字段绑定的动作 id，缺省为字段 key */
  action?: string
  /** 由 list/get 计算写入记录，不能 PATCH。例如任务消耗。 */
  computed?: boolean
  /** person：创建人一人；编辑人可多人。 */
  multiple?: boolean
  /** ref / multi-ref 指向的表路径，缺省为本表。 */
  collection?: string
}

export type AttachmentValue = { name: string; href: string; bytes?: number }

export type PersonKind = 'user' | 'agent' | 'system'

export type PersonValue = {
  kind: PersonKind
  name: string
  accountId?: string
  sessionId?: string
  url?: string
  avatar?: string
  mascot?: { shape: string; color: string; eye?: number }
}

function personMascot(raw: unknown): PersonValue['mascot'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as { shape?: unknown; color?: unknown; eye?: unknown }
  if (typeof rec.shape !== 'string' || typeof rec.color !== 'string') return undefined
  return {
    shape: rec.shape,
    color: rec.color,
    ...(typeof rec.eye === 'number' ? { eye: rec.eye } : {}),
  }
}

export function asPerson(value: unknown): PersonValue | null {
  if (value == null || value === '') return null
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return null
    if (text === 'user' || text === '用户') return { kind: 'user', name: '用户' }
    if (text === 'system' || text === '系统') return { kind: 'system', name: '系统' }
    return { kind: 'agent', name: text, sessionId: text }
  }
  if (typeof value !== 'object' || Array.isArray(value)) return null
  const rec = value as Record<string, unknown>
  const accountId = String(rec.accountId ?? '').trim()
  const sessionId = String(rec.sessionId ?? rec.id ?? '').trim()
  const kind: PersonKind =
    rec.kind === 'system' || rec.kind === 'agent' || rec.kind === 'user'
      ? rec.kind
      : sessionId
        ? 'agent'
        : 'user'
  const name =
    String(rec.name ?? rec.title ?? '').trim() ||
    (kind === 'system' ? '系统' : kind === 'user' ? '用户' : sessionId.slice(0, 8) || '')
  if (!name && !sessionId) return null
  const mascot = personMascot(rec.mascot)
  const url = typeof rec.url === 'string' && /^https?:\/\//.test(rec.url.trim()) ? rec.url.trim() : ''
  return {
    kind,
    name: name || 'Agent',
    ...(accountId ? { accountId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(url ? { url } : {}),
    ...(mascot ? { mascot } : {}),
  }
}

export function personKey(person: PersonValue | null | undefined): string {
  if (!person) return ''
  if (person.kind === 'user') return person.accountId ? `user:${person.accountId}` : 'user'
  if (person.kind === 'system') return 'system'
  return person.sessionId || person.name
}

export function asPersonList(value: unknown): PersonValue[] {
  if (value == null || value === '') return []
  if (Array.isArray(value)) {
    const out: PersonValue[] = []
    const seen = new Set<string>()
    for (const item of value) {
      const person = asPerson(item)
      const key = personKey(person)
      if (!person || !key || seen.has(key)) continue
      seen.add(key)
      out.push(person)
    }
    return out
  }
  const one = asPerson(value)
  return one ? [one] : []
}

export function appendPerson(existing: unknown, actor: PersonValue | null | undefined): PersonValue[] {
  const next = asPersonList(existing)
  if (!actor) return next
  const key = personKey(actor)
  if (!key) return next
  const idx = next.findIndex((item) => personKey(item) === key)
  if (idx < 0) next.push(actor)
  else next[idx] = actor
  return next
}

function hrefFromRecord(value: Record<string, unknown>) {
  return value.href ?? value.url ?? value.src
}

/** http(s) 链接；对象取 href / url。其它协议（javascript: 等）一律空。 */
export function asHttpHref(value: unknown): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return asHttpHref(hrefFromRecord(value as Record<string, unknown>))
  }
  const text = String(value ?? '').trim()
  return /^https?:\/\//i.test(text) ? text : ''
}

const SAME_ORIGIN_IMAGE = /^\/(?!\/)[^\s]*\.(?:png|jpe?g|gif|webp|svg|avif|bmp)(?:[?#][^\s]*)?$/i

/** 图片地址：http(s)、data:image，或同源相对路径（如 /page-covers/red.svg）。数组取第一张。 */
export function asImageSrc(value: unknown): string {
  if (Array.isArray(value)) return asImageSrc(value[0])
  if (value && typeof value === 'object') {
    return asImageSrc(hrefFromRecord(value as Record<string, unknown>))
  }
  const text = String(value ?? '').trim()
  if (/^https?:\/\//i.test(text)) return text
  if (/^data:image\//i.test(text)) return text
  if (SAME_ORIGIN_IMAGE.test(text)) return text
  return ''
}

/** 图片字段可存多张；单字符串仍当一张。非法地址丢掉。 */
export function asImageSrcList(value: unknown): string[] {
  if (value == null || value === '') return []
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (Array.isArray(parsed)) return asImageSrcList(parsed)
      } catch {
        /* one path */
      }
    }
  }
  if (Array.isArray(value)) {
    const out: string[] = []
    for (const item of value) {
      const src = asImageSrc(item)
      if (src) out.push(src)
    }
    return out
  }
  const src = asImageSrc(value)
  return src ? [src] : []
}

function asLocalHref(text: string) {
  const value = text.trim()
  if (/^https?:\/\//i.test(value)) return value
  if (/^\/(?!\/)[^\s]+$/.test(value)) return value
  if (/^(?:(?:\.page|\.biu\/page)\/)?assets\/[^\s/]+$/.test(value)) return value
  return ''
}

export function asAttachment(value: unknown): AttachmentValue | null {
  if (value == null || value === '') return null
  if (Array.isArray(value)) return asAttachment(value[0])
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>
    const href = asLocalHref(String(rec.href ?? rec.url ?? ''))
    if (!href) return null
    const name = String(rec.name ?? rec.filename ?? '').trim()
    const bytes = Number(rec.bytes)
    return {
      name: name || href.split('/').filter(Boolean).pop() || href,
      href,
      ...(Number.isFinite(bytes) && bytes > 0 ? { bytes } : {}),
    }
  }
  const href = asLocalHref(String(value ?? ''))
  if (!href) return null
  return { name: href.split('/').filter(Boolean).pop() || href, href }
}

/** 附件字段可存多个；单对象仍当一个。非法地址丢掉。 */
export function asAttachmentList(value: unknown): AttachmentValue[] {
  if (value == null || value === '') return []
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (Array.isArray(parsed)) return asAttachmentList(parsed)
      } catch {
        /* one path */
      }
    }
    const one = asAttachment(trimmed)
    return one ? [one] : []
  }
  if (Array.isArray(value)) {
    const out: AttachmentValue[] = []
    for (const item of value) {
      const file = asAttachment(item)
      if (file) out.push(file)
    }
    return out
  }
  const one = asAttachment(value)
  return one ? [one] : []
}

export function commitAttachments(list: AttachmentValue[]): unknown {
  if (!list.length) return ''
  if (list.length === 1) return list[0]
  return list
}
