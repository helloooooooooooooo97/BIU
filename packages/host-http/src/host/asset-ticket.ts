import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { getHttpEnvConfig } from '@biu/host-runtime'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'

export const DEFAULT_ASSET_TICKET_TTL_MS = 15 * 60 * 1000
const MAX_ASSET_TICKET_TTL_MS = 60 * 60 * 1000

export type AssetTicket = {
  uid: string
  ws: string
  exp: number
  sig: string
  sid?: string
}

let fallbackProcessSecret: Buffer | null = null

function isTestRuntimeEnv(env: Record<string, string | undefined>): boolean {
  return Boolean(env.VITEST) || env.NODE_ENV === 'test'
}

export function assertAssetSignSecretConfigured(
  env: Record<string, string | undefined> = process.env,
  opts?: { hostMode?: 'cloud' | 'desktop' },
): string | null {
  const configured = getHttpEnvConfig(env).assetSignSecret
  if (configured) return configured
  const hostMode = opts?.hostMode ?? (getRuntimeCapabilities().isCloudMode ? 'cloud' : 'desktop')
  if (hostMode === 'cloud' && !isTestRuntimeEnv(env)) {
    throw new Error('BIU_ASSET_SIGN_SECRET is required in cloud mode')
  }
  return null
}

function signingSecret(env: Record<string, string | undefined> = process.env): Buffer {
  const configured = assertAssetSignSecretConfigured(env)
  if (configured) return Buffer.from(configured, 'utf8')
  if (!fallbackProcessSecret) fallbackProcessSecret = randomBytes(32)
  return fallbackProcessSecret
}

function computeSignature(uid: string, ws: string, exp: number): string {
  return createHmac('sha256', signingSecret())
    .update(`biu-asset-v1\n${uid}\n${ws}\n${exp}`)
    .digest('base64url')
}

function computeSessionSignature(uid: string, ws: string, exp: number, sid: string): string {
  return createHmac('sha256', signingSecret())
    .update(`biu-asset-v2\n${uid}\n${ws}\n${exp}\n${sid}`)
    .digest('base64url')
}

export function signAssetTicket(input: {
  accountId: string
  workspaceId: string
  sessionId?: string
  ttlMs?: number
  now?: number
}): AssetTicket {
  const uid = input.accountId.trim()
  const ws = input.workspaceId.trim()
  if (!uid || !ws) throw new Error('accountId and workspaceId are required to sign asset ticket')
  const now = input.now ?? Date.now()
  const ttl = Math.max(1_000, Math.min(input.ttlMs ?? DEFAULT_ASSET_TICKET_TTL_MS, MAX_ASSET_TICKET_TTL_MS))
  const exp = now + ttl
  const sid = String(input.sessionId ?? '').trim()
  if (sid) {
    const sidPart = Buffer.from(sid, 'utf8').toString('base64url')
    const mac = computeSessionSignature(uid, ws, exp, sid)
    return { uid, ws, exp, sig: `v2.${sidPart}.${mac}`, sid }
  }
  const sig = computeSignature(uid, ws, exp)
  return { uid, ws, exp, sig }
}

export function verifyAssetTicket(
  query: URLSearchParams,
  now = Date.now(),
): { accountId: string; workspaceId: string; sessionId?: string } | null {
  const uid = String(query.get('uid') ?? '').trim()
  const ws = String(query.get('ws') ?? '').trim()
  const expRaw = String(query.get('exp') ?? '').trim()
  const sig = String(query.get('sig') ?? '').trim()
  if (!uid || !ws || !expRaw || !sig) return null
  const exp = Number(expRaw)
  if (!Number.isFinite(exp) || exp <= now) return null
  if (sig.startsWith('v2.')) {
    const parts = sig.split('.')
    if (parts.length !== 3 || !parts[1] || !parts[2]) return null
    const sid = Buffer.from(parts[1], 'base64url').toString('utf8')
    if (!sid || Buffer.from(sid, 'utf8').toString('base64url') !== parts[1]) return null
    const querySid = String(query.get('sid') ?? '').trim()
    if (querySid && querySid !== sid) return null
    const expectedMac = computeSessionSignature(uid, ws, exp, sid)
    const a = Buffer.from(parts[2], 'utf8')
    const b = Buffer.from(expectedMac, 'utf8')
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null
    return { accountId: uid, workspaceId: ws, sessionId: sid }
  }
  const expected = computeSignature(uid, ws, exp)
  const a = Buffer.from(sig, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  return { accountId: uid, workspaceId: ws }
}

const AGENT_ARTIFACT_RE = /^\/api\/agents\/[^/]+\/artifacts\/[^/]+$/
const CHANNEL_UPLOAD_RE = /^\/api\/channels\/[^/]+\/uploads\/[^/]+$/

/**
 * Only read-only binary/media download routes accept short-lived HMAC asset tickets.
 * General API routes still require full Bearer / session authentication.
 */
export function isAssetTicketEligiblePath(method: string, pathname: string): boolean {
  if (method.toUpperCase() !== 'GET') return false
  return (
    pathname.startsWith('/api/db/file/') ||
    pathname.startsWith('/api/page/file/') ||
    pathname.startsWith('/api/doc/file/') ||
    AGENT_ARTIFACT_RE.test(pathname) ||
    CHANNEL_UPLOAD_RE.test(pathname)
  )
}
