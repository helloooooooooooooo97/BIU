import { createHash } from 'node:crypto'

const BASE64_AVATAR_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif|avif|svg\+xml));base64,([A-Za-z0-9+/=\s]+)$/i
const INLINE_AVATAR_URL_THRESHOLD = 256

export function hashAvatarDataUrl(raw: string): string {
  return createHash('sha256').update(raw).digest('hex').slice(0, 12)
}

/**
 * 将较大的 Base64 data URL 头像转为可长期缓存的 HTTP URL（/api/account/avatar/:id?ws=...&v=...），
 * 避免频道列表/消息/成员列表 JSON 重复内联几十 KB 的 Base64 头像字符串。
 */
export function toAccountAvatarUrl(rawAvatar: string, accountId: string, workspaceId?: string): string {
  const trimmed = String(rawAvatar ?? '').trim()
  const id = String(accountId ?? '').trim()
  if (!trimmed || !id || trimmed.length <= INLINE_AVATAR_URL_THRESHOLD) return trimmed
  if (!BASE64_AVATAR_RE.test(trimmed)) return trimmed
  const hash = hashAvatarDataUrl(trimmed)
  const ws = String(workspaceId ?? '').trim()
  const qs = ws ? `ws=${encodeURIComponent(ws)}&v=${hash}` : `v=${hash}`
  return `/api/account/avatar/${encodeURIComponent(id)}?${qs}`
}

export function decodeBase64AvatarDataUrl(
  rawAvatar: string,
): { contentType: string; body: Buffer; hash: string } | null {
  const trimmed = String(rawAvatar ?? '').trim()
  if (!trimmed) return null
  const match = BASE64_AVATAR_RE.exec(trimmed)
  if (!match) return null
  const mime = match[1]!.toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1]!.toLowerCase()
  const body = Buffer.from(match[2]!, 'base64')
  if (body.length === 0) return null
  return {
    contentType: mime,
    body,
    hash: hashAvatarDataUrl(trimmed),
  }
}
