import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'

// ============================================================================
// Pure HTTP Request IP Helper (Trusted-Proxy Aware)
// ============================================================================

function normalizeIp(raw: string | undefined): string {
  let ip = String(raw ?? '').trim().replace(/^\[|\]$/g, '').toLowerCase()
  const zoneIdx = ip.indexOf('%')
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx)
  if (ip.startsWith('::ffff:')) {
    const v4 = ip.slice('::ffff:'.length)
    if (isIP(v4) === 4) return v4
  }
  return ip
}

function parseIpv4Uint32(ip: string): number | null {
  if (isIP(ip) !== 4) return null
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return (((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0)
}

function expandIpv6BigInt(ip: string): bigint | null {
  if (isIP(ip) !== 6) return null
  let addr = ip.toLowerCase()
  const lastColon = addr.lastIndexOf(':')
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Uint32(addr.slice(lastColon + 1))
    if (v4 === null) return null
    const hi = ((v4 >>> 16) & 0xffff).toString(16)
    const lo = (v4 & 0xffff).toString(16)
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = addr.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - (left.length + right.length)
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null
  const full = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right]
  let value = 0n
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null
    value = (value << 16n) | BigInt(Number.parseInt(part, 16))
  }
  return value
}

function matchesTrustedEntry(ip: string, rawEntry: string): boolean {
  const entry = rawEntry.trim().toLowerCase()
  if (!entry) return false
  if (entry === '*') return true
  if (entry === 'loopback') {
    return ip === '::1' || matchesTrustedEntry(ip, '127.0.0.0/8')
  }
  const slash = entry.indexOf('/')
  if (slash < 0) {
    return ip === normalizeIp(entry)
  }
  const base = normalizeIp(entry.slice(0, slash))
  const prefixLen = Number(entry.slice(slash + 1))
  if (!Number.isInteger(prefixLen) || prefixLen < 0) return false
  const v4Ip = parseIpv4Uint32(ip)
  const v4Base = parseIpv4Uint32(base)
  if (v4Ip !== null && v4Base !== null && prefixLen <= 32) {
    const mask = prefixLen === 0 ? 0 : ((0xffffffff << (32 - prefixLen)) >>> 0)
    return (v4Ip & mask) === (v4Base & mask)
  }
  const v6Ip = expandIpv6BigInt(ip)
  const v6Base = expandIpv6BigInt(base)
  if (v6Ip !== null && v6Base !== null && prefixLen <= 128) {
    const shift = BigInt(128 - prefixLen)
    return (v6Ip >> shift) === (v6Base >> shift)
  }
  return false
}

function isTrustedProxy(ip: string, trustedEntries: string[]): boolean {
  if (!ip || trustedEntries.length === 0) return false
  return trustedEntries.some((entry) => matchesTrustedEntry(ip, entry))
}

export function clientIp(
  req: IncomingMessage,
  trustedProxiesRaw: string | undefined = process.env.BIU_TRUSTED_PROXIES,
): string {
  const socketIp = normalizeIp(req.socket?.remoteAddress)
  const trustedEntries = String(trustedProxiesRaw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (trustedEntries.length === 0 || !socketIp || !isTrustedProxy(socketIp, trustedEntries)) {
    return socketIp || 'unknown'
  }
  const rawXff = req.headers['x-forwarded-for']
  const xffText = Array.isArray(rawXff) ? rawXff.join(',') : String(rawXff ?? '')
  const hops = xffText
    .split(',')
    .map((hop) => normalizeIp(hop))
    .filter(Boolean)
  if (hops.length === 0) return socketIp
  for (let i = hops.length - 1; i >= 0; i -= 1) {
    const candidate = hops[i]!
    if (!isTrustedProxy(candidate, trustedEntries)) {
      return candidate
    }
  }
  return hops[0] || socketIp
}
