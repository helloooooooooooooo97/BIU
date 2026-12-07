import { apiFetch } from '@biu/web-client/api-client'
import { BoundedMap, registerWorkspaceCache } from '@biu/web-client/cache'
import { isStorageAvailable, readAccountToken } from '@biu/web-client/storage'
import type { ChannelDetailPayload, ChannelSummary } from '../shared/channel-types.ts'

const SEED_MAX_AGE_MS = 15_000
const MAX_SEEDED_DETAILS = 8

type SeedEntry<T> = {
  promise: Promise<T>
  createdAt: number
}

let channelsListSeed: SeedEntry<ChannelSummary[] | null> | null = null
const channelDetailSeeds = new BoundedMap<string, SeedEntry<ChannelDetailPayload | null>>(MAX_SEEDED_DETAILS)

export function resetChannelSeed() {
  channelsListSeed = null
  channelDetailSeeds.clear()
}

registerWorkspaceCache('core-chat-channel-seed', resetChannelSeed)

export function clearSeededChannelsList() {
  channelsListSeed = null
}

export function clearSeededChannelDetail(channelId: string) {
  channelDetailSeeds.delete(channelId)
}

export function consumeSeededChannelsList(): Promise<ChannelSummary[] | null> | null {
  const entry = channelsListSeed
  channelsListSeed = null
  if (!entry || Date.now() - entry.createdAt > SEED_MAX_AGE_MS) return null
  return entry.promise
}

export function consumeSeededChannelDetail(channelId: string): Promise<ChannelDetailPayload | null> | null {
  if (!channelId) return null
  const entry = channelDetailSeeds.get(channelId)
  channelDetailSeeds.delete(channelId)
  if (!entry || Date.now() - entry.createdAt > SEED_MAX_AGE_MS) return null
  return entry.promise
}

function seedChannelsListFetch() {
  const now = Date.now()
  if (channelsListSeed && now - channelsListSeed.createdAt <= SEED_MAX_AGE_MS) return
  const promise = apiFetch('/api/channels')
    .then(async (res) => {
      if (!res.ok) return null
      const body = (await res.json()) as { channels?: ChannelSummary[] }
      return Array.isArray(body.channels) ? body.channels : []
    })
    .catch(() => null)
  channelsListSeed = { promise, createdAt: now }
}

function seedChannelDetailFetch(channelId: string) {
  const now = Date.now()
  const existing = channelDetailSeeds.get(channelId)
  if (existing && now - existing.createdAt <= SEED_MAX_AGE_MS) return
  const promise = apiFetch(`/api/channels/${encodeURIComponent(channelId)}`)
    .then(async (res) => {
      if (!res.ok) return null
      return (await res.json()) as ChannelDetailPayload
    })
    .catch(() => null)
  channelDetailSeeds.set(channelId, { promise, createdAt: now })
}

function canSeedChannels(): boolean {
  if (typeof window === 'undefined') return false
  if (new URLSearchParams(window.location?.search ?? '').get('landingPreview') === '1') return false
  if (!isStorageAvailable('local')) return true
  return Boolean(readAccountToken())
}

/** 入口在插件图加载前提前发起频道列表与目标频道详情请求，消除冷启动串行瀑布；未登录官网页直接跳过避免 401。 */
export function seedChannelFetches(pathname?: string) {
  if (!canSeedChannels()) return
  seedChannelsListFetch()
  const path = pathname ?? window.location?.pathname ?? ''
  const match = /^\/channels\/([^/?#]+)/.exec(path)
  if (match?.[1]) {
    try {
      const id = decodeURIComponent(match[1]).trim()
      if (id) seedChannelDetailFetch(id)
    } catch {
      /* ignore malformed uri */
    }
  }
}
